import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { inside } from "./artifacts.ts";
import { projectChangedFilePath, projectChangesPath } from "./project-changes-routes.ts";
import { projectAvailability, type ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import { exactGitPath, git, openWorktree, projectRelativePath, readFilteredPaths, readOnlyDiffOptions, untrackedPrefix,
  type Worktree } from "./worktree-snapshot.ts";

const fileLimit = 1000;
const metadataLimit = 4 * 1024 * 1024;
const contentLimit = 512 * 1024;
/** Wall-clock budget of one request, below the page's 15 second limit. Mutable only for tests. */
export const projectChangesBudget = { timeMs: 10_000 };

type HardLinks = Map<number, Set<number>>;
type Privacy = {
  isPrivateFile: (filename: string, info?: Stats, hardLinks?: HardLinks) => Promise<boolean>;
  isPrivateLocation: (realPath: string, roots: string[]) => Promise<boolean>;
};
type Base = "head" | "main";
type Root = {
  path: string; kind: "project" | "worktree" | "additional"; available: boolean;
  branch: string | null; head: string | null; main: boolean;
};
type WorktreeEntry = { path: string; branch: string | null; head: string | null; bare: boolean };
type Change = {
  path: string; status: string; untracked: boolean; added: number | null; removed: number | null;
  binary: boolean; unverified: boolean;
};
type Workspace = { roots: Root[]; hidden: Set<string>; repository?: { tree: Worktree; commonDir: string; main: WorktreeEntry } };

/** Read failures whose message the page shows, although they are server errors. */
export function isProjectChangesFailure(errorCode: string | undefined) {
  return errorCode === "PROJECT_CHANGES_TIMEOUT" || errorCode === "PROJECT_CHANGES_UNAVAILABLE";
}

function unreadable(timedOut: boolean | undefined) {
  return timedOut ? new RequestError(503, "读取 Git 改动超时，请稍后重试", "PROJECT_CHANGES_TIMEOUT")
    : new RequestError(503, "无法读取 Git 仓库，请在工作机上检查该目录", "PROJECT_CHANGES_UNAVAILABLE");
}

async function readGit(cwd: string, args: string[], deadline: number, filters: string[] = []) {
  const result = await git(cwd, args, metadataLimit, filters, deadline);
  if (result.timedOut || (!result.succeeded && !result.truncated)) throw unreadable(result.timedOut);
  return { text: result.bytes.toString("utf8"), truncated: result.truncated };
}

// Git exits with the same code outside a repository and in a broken one.
async function insideRepository(directory: string) {
  for (let current = directory; ; current = dirname(current)) {
    if (await lstat(join(current, ".git")).catch(() => undefined)) return true;
    if (dirname(current) === current) return false;
  }
}

async function requireWorktree(directory: string, deadline: number) {
  const tree = await openWorktree(directory, deadline).catch(() => ({ timedOut: false }));
  if (!("root" in tree)) throw unreadable(tree.timedOut);
  return tree;
}

async function requireFilteredPaths(tree: Worktree, paths: string[]) {
  const filtered = await readFilteredPaths(tree, paths);
  if (!(filtered instanceof Set)) throw unreadable(filtered.timedOut);
  return filtered;
}

async function commonDirectory(cwd: string, deadline: number) {
  const { text } = await readGit(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], deadline);
  return realpath(text.replace(/\r?\n$/u, ""));
}

function parseWorktrees(text: string): WorktreeEntry[] {
  return text.split("\0\0").filter(Boolean).map(block => {
    const fields = new Map(block.split("\0").map(line => {
      const space = line.indexOf(" ");
      return space < 0 ? [line, ""] : [line.slice(0, space), line.slice(space + 1)];
    }));
    const head = fields.get("HEAD");
    return { path: fields.get("worktree") ?? "", bare: fields.has("bare"),
      branch: fields.get("branch")?.replace(/^refs\/heads\//u, "") ?? null,
      head: head && !/^0+$/u.test(head) ? head : null };
  });
}

async function listRoots(cwd: string, additional: readonly string[], allowOutside: boolean, deadline: number): Promise<Workspace> {
  const project = await realpath(cwd).catch(() => { throw new RequestError(409, "项目目录不可用"); });
  const extras = await Promise.all(additional.map(async path => {
    const real = await realpath(path).catch(() => undefined);
    return { path: real ?? resolve(path), available: real !== undefined };
  }));
  const own: Root = { path: project, kind: "project", available: true, branch: null, head: null, main: true };
  const roots = [own];
  const hidden = new Set<string>();
  const workspace: Workspace = { roots, hidden };
  if (await insideRepository(project)) {
    // A busy machine can take a second per Git process, so independent reads run together.
    const [tree, commonDir, { text }] = await Promise.all([requireWorktree(project, deadline), commonDirectory(project, deadline),
      readGit(project, ["worktree", "list", "--porcelain", "-z"], deadline)]);
    const entries = parseWorktrees(text);
    workspace.repository = { tree, commonDir, main: entries[0] };
    own.head = tree.head;
    for (const [index, entry] of entries.entries()) {
      if (entry.bare) continue;
      const directory = join(entry.path, tree.prefix);
      // In a submodule or with a separate git dir, the main entry is the git dir and not a directory to show.
      // It still names the branch of the main directory; a linked worktree is matched by its own entry below.
      if (index === 0 && await realpath(entry.path).catch(() => undefined) === commonDir) {
        own.branch = entry.branch;
        continue;
      }
      const marked = await lstat(join(entry.path, ".git")).catch(() => undefined);
      const real = marked && await realpath(directory).catch(() => undefined);
      if (real === project) {
        Object.assign(own, { branch: entry.branch, main: index === 0 });
        continue;
      }
      const path = real ?? resolve(directory);
      if (!allowOutside && !inside(project, path) && !extras.some(extra => extra.path === path)) {
        hidden.add(path);
        continue;
      }
      roots.push({ path, kind: "worktree", available: real !== undefined, branch: entry.branch, head: entry.head, main: index === 0 });
    }
  }
  for (const { path, available } of extras) {
    if (roots.some(root => root.path === path)) continue;
    roots.push({ path, kind: "additional", available, branch: null, head: null, main: true });
  }
  return workspace;
}

function selectRoot({ roots, hidden }: Workspace, requested: string | undefined) {
  if (requested === undefined) return roots[0];
  if (hidden.has(requested)) {
    throw new RequestError(403, "此入口不能查看项目目录外的工作树", "PROJECT_MANAGEMENT_DISABLED");
  }
  const root = roots.find(item => item.path === requested);
  if (!root?.available) throw new RequestError(404, "所选目录已不存在", "PROJECT_CHANGES_ROOT_MISSING");
  return root;
}

/** Opens the selected directory and works out the commits it may be compared with. */
async function openRoot(root: Root, { repository }: Workspace, deadline: number) {
  const main = repository?.main;
  const [tree, commonDir] = root.kind === "project" && repository ? [repository.tree, repository.commonDir]
    : await Promise.all([requireWorktree(root.path, deadline), commonDirectory(root.path, deadline)]);
  // Worktree metadata can be edited. The directory must name the same repository in turn.
  if (root.kind === "worktree" && (tree.prefix !== repository?.tree.prefix || commonDir !== repository.commonDir)) throw unreadable(false);
  if (!tree.head) {
    // An unborn branch has no commit; a slow lookup must not pass for one.
    const head = await git(tree.root, ["rev-parse", "--verify", "HEAD"], 128, [], deadline);
    if (head.timedOut) throw unreadable(true);
    if (head.succeeded) tree.head = head.bytes.toString("utf8").trim();
  }
  const head = tree.head ?? (await readGit(tree.root, ["hash-object", "-t", "tree", "--stdin"], deadline)).text.trim();
  let fork: string | undefined;
  if (!root.main && tree.head && main?.head && !main.bare) {
    const base = await git(tree.root, ["merge-base", "HEAD", main.head], 128, [], deadline);
    if (base.succeeded) fork = base.bytes.toString("utf8").trim();
    // Exit code 1 means the histories share no commit.
    else if (base.exitCode !== 1) throw unreadable(base.timedOut);
  }
  return { tree, head, fork };
}

function parseDiffSummary(text: string) {
  const changes = new Map<string, Change>();
  const fields = text.split("\0");
  fields.pop();
  for (let index = 0; index < fields.length; index++) {
    const raw = /^:\d+ \d+ \S+ \S+ ([A-Z])/u.exec(fields[index]);
    if (raw) {
      const path = fields[++index];
      if (path === undefined) break;
      const status = changes.get(path)?.status === "U" ? "U" : raw[1];
      changes.set(path, { path, status, untracked: false, added: null, removed: null, binary: false, unverified: false });
      continue;
    }
    const counts = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/u.exec(fields[index]);
    const change = counts && changes.get(counts[3]);
    if (!change) continue;
    if (counts[1] === "-") change.binary = true;
    else {
      change.added = Number(counts[1]);
      change.removed = Number(counts[2]);
    }
  }
  return changes;
}

async function canonicalPath(filename: string): Promise<string> {
  // A deleted file can also have lost its directories.
  for (let current = dirname(filename), rest = basename(filename); ; rest = join(basename(current), rest), current = dirname(current)) {
    const real = await realpath(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (real) return join(real, rest);
  }
}

async function isPrivateChange(root: string, path: string, { isPrivateFile, isPrivateLocation }: Privacy, hardLinks: HardLinks) {
  try {
    const filename = await canonicalPath(resolve(root, path));
    const info = await lstat(filename).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    // Links are never followed, so only their own location counts.
    return await isPrivateFile(filename, info?.isFile() ? info : undefined, hardLinks) || await isPrivateLocation(filename, [root]);
  } catch {
    return true;
  }
}

async function collectChanges(tree: Worktree, base: string, roots: Root[], privacy: Privacy, deadline: number) {
  const [diff, others] = await Promise.all([
    readGit(tree.root, ["diff", base, "--raw", "--numstat", "-z", ...readOnlyDiffOptions, "--", "."], deadline, tree.filters),
    readGit(tree.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", "."], deadline, tree.filters),
  ]);
  const changes = parseDiffSummary(diff.text);
  const untracked = others.text.split("\0");
  untracked.pop();
  for (const path of untracked) {
    // Listed worktrees have their own entry in the picker.
    if (changes.has(path) || (path.endsWith("/") && roots.some(root => root.path === resolve(tree.root, path)))) continue;
    changes.set(path, { path, status: "A", untracked: true, added: null, removed: null, binary: false, unverified: false });
  }
  const sorted = [...changes.values()].sort((a, b) => a.path < b.path ? -1 : 1);
  const listed = sorted.slice(0, fileLimit);
  const hardLinks: HardLinks = new Map();
  const files: Change[] = [];
  for (const change of listed) {
    if (Date.now() >= deadline) throw unreadable(true);
    if (!await isPrivateChange(tree.root, change.path, privacy, hardLinks)) files.push(change);
  }
  const filtered = await requireFilteredPaths(tree, files.filter(file => !file.untracked).map(({ path }) => path));
  for (const file of files) {
    // Without its filter, such a file does not compare with what Git stores.
    if (!file.untracked && filtered.has(file.path)) Object.assign(file, { unverified: true, added: null, removed: null });
  }
  return { files, omitted: listed.length - files.length,
    truncated: diff.truncated || others.truncated || sorted.length > listed.length };
}

const notice = (text: string) => ({ kind: "notice" as const, text });
const tooLarge = notice("差异超过 512 KB，请在工作机上查看。");
const notText = notice("二进制或非 UTF-8 文件，不显示内容。");

async function readChange(tree: Worktree, base: string, path: string, deadline: number) {
  const diff = await git(tree.root, ["diff", base, "--unified=3", "--no-color", ...readOnlyDiffOptions, "--", exactGitPath(path)],
    contentLimit, tree.filters, deadline);
  if (diff.timedOut || (!diff.succeeded && !diff.truncated)) throw unreadable(diff.timedOut);
  if (diff.bytes.length) {
    if ((await requireFilteredPaths(tree, [path])).size) {
      return notice("该文件依赖外部 Git 过滤器（如 Git LFS），无法核验差异。");
    }
    // A cut patch cannot be parsed, so it is never sent.
    if (diff.truncated) return tooLarge;
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(diff.bytes); }
    catch { return notText; }
    if (/^Binary files .* differ$/mu.test(text.split("\n@@ ", 1)[0])) return notText;
    return { kind: "patch" as const, text };
  }
  const { text } = await readGit(tree.root, ["ls-files", "--others", "--exclude-standard", "-z", "--", exactGitPath(path)], deadline);
  if (text !== path + "\0") throw new RequestError(404, "该文件已没有改动，请刷新列表", "PROJECT_CHANGES_FILE_MISSING");
  const info = await lstat(resolve(tree.root, path)).catch(() => undefined);
  if (info?.isSymbolicLink()) return notice("符号链接，不显示目标内容。");
  if (!info?.isFile()) return notice("不是普通文件，不显示内容。");
  if (info.size > contentLimit) return tooLarge;
  const content = await untrackedPrefix(tree.root, path, contentLimit, contentLimit);
  if (!content) return notText;
  return content.truncated ? tooLarge : { kind: "added" as const, text: content.bytes.toString("utf8") };
}

export function registerProjectChangeRoutes(app: FastifyInstance, { projects, requireTrustedRead, canReadOutsideProject, ...privacy }: Privacy & {
  projects: ProjectCatalog;
  requireTrustedRead: (request: FastifyRequest) => void;
  canReadOutsideProject: (request: FastifyRequest) => boolean;
}) {
  type ChangesRequest = FastifyRequest<{ Params: { id: string }; Querystring: Record<string, unknown> }>;

  function parameter(request: ChangesRequest, name: string) {
    const value = request.query[name];
    if (value === undefined) return;
    if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) {
      throw new RequestError(400, `无效的参数：${name}`);
    }
    return value;
  }

  async function open(request: ChangesRequest, deadline: number) {
    const project = projects.requireActive(request.params.id);
    if (project.source === "assistant") throw new RequestError(404, "个人助理没有 Git 改动");
    if (projectAvailability(project, projects.platform).directoryUnavailable) throw new RequestError(409, "项目目录不可用");
    const workspace = await listRoots(project.cwd, project.additionalDirectories ?? [], canReadOutsideProject(request), deadline);
    return { workspace, root: selectRoot(workspace, parameter(request, "root")) };
  }

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(projectChangesPath, async (request, reply) => {
    requireTrustedRead(request);
    reply.header("Cache-Control", "no-store");
    const requested = parameter(request, "base");
    if (requested !== undefined && requested !== "head" && requested !== "main") throw new RequestError(400, "无效的参数：base");
    const deadline = Date.now() + projectChangesBudget.timeMs;
    const { workspace, root } = await open(request, deadline);
    const { roots, hidden, repository } = workspace;
    const listing = { roots, hiddenWorktrees: hidden.size, root: root.path };
    if (!await insideRepository(root.path)) return { ...listing, selected: null };
    const { tree, head, fork } = await openRoot(root, workspace, deadline);
    const base: Base = fork && (requested ?? (root.kind === "worktree" ? "main" : "head")) === "main" ? "main" : "head";
    const baseCommit = base === "main" ? fork! : head;
    return { ...listing, selected: {
      base, baseCommit, mainLabel: fork ? repository!.main.branch ?? repository!.main.head!.slice(0, 7) : null,
      // Lets the page offer the other comparison when everything is committed.
      ahead: fork !== undefined && fork !== head,
      ...await collectChanges(tree, baseCommit, roots, privacy, deadline),
    } };
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(projectChangedFilePath, async (request, reply) => {
    requireTrustedRead(request);
    reply.header("Cache-Control", "no-store");
    const path = parameter(request, "path");
    const baseCommit = parameter(request, "baseCommit");
    if (!path || !baseCommit) throw new RequestError(400, "请提供文件路径和对比基准");
    const deadline = Date.now() + projectChangesBudget.timeMs;
    const { workspace, root } = await open(request, deadline);
    if (projectRelativePath(root.path, path) !== path) throw new RequestError(400, "无效的参数：path");
    const { tree, head, fork } = await openRoot(root, workspace, deadline);
    if (baseCommit !== head && baseCommit !== fork) {
      throw new RequestError(409, "对比基准已变化，请刷新列表", "PROJECT_CHANGES_STALE");
    }
    if (await isPrivateChange(tree.root, path, privacy, new Map())) throw new RequestError(403, "文件不在可查看范围");
    return readChange(tree, baseCommit, path, deadline);
  });
}
