import { filterPrivateEnvironment } from "../tools/tool-environment.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DeliveryEvidence, DiffCandidates } from "../tools/delivery-evidence.ts";
import { workspaceFileLocation, workspacePathLabel, workspacePathLocation, workspacePathPrefix } from "../tools/workspace-paths.ts";
import { defaultReviewDiffByteLimit } from "./service-config.ts";

const pathLimit = 256;
const metadataLimit = 1024 * 1024;
const filePrefixLimit = 8192;
const fingerprintByteLimit = 128 * 1024 * 1024;
/** Wall-clock budget for a Git command without a deadline, and for a multi-repo read. Mutable only so tests on a loaded machine are not cut short. */
export const gitReadBudget = { timeMs: 3000 };
const lockfiles = new Set(["pnpm-lock.yaml", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock",
  "bun.lock", "bun.lockb", "Cargo.lock", "uv.lock", "poetry.lock", "composer.lock", "Gemfile.lock"]);

type GitOutput = { bytes: Buffer; truncated: boolean; succeeded: boolean; timedOut?: boolean; exitCode?: number };
export type Worktree = { root: string; prefix: string; filters: string[]; externalFilters: Set<string>; head: string | null; deadline?: number };
type ChangedPath = { status: string; path: string };
export type PrivatePathCheck = (filename: string, metadata?: Stats, memoryHardLinks?: Map<number, Set<number>>) => Promise<boolean>;
export type ReviewEvidence = {
  evidenceKind: "git" | "tool_reported" | "text_only";
  diffTruncated: boolean;
  changedFiles: string[];
  diff: string;
  toolReportedDiff?: string;
  sourceResult: string;
  deliveryEvidence?: DeliveryEvidence;
  summary: string;
};
type RootFingerprint = { hash: string; paths: Record<string, string> };
export type WorktreeFingerprint = RootFingerprint & { roots?: ReadonlyMap<string, RootFingerprint> };

export function git(cwd: string, args: string[], limit: number, config: string[] = [],
  deadline = Date.now() + gitReadBudget.timeMs): Promise<GitOutput> {
  const timeout = deadline - Date.now();
  if (timeout <= 0) return Promise.resolve({ bytes: Buffer.alloc(0), truncated: false, succeeded: false, timedOut: true });
  const env = Object.fromEntries(Object.entries(filterPrivateEnvironment()).filter(([key]) => !key.startsWith("GIT_")));
  return new Promise(resolveOutput => {
    const child = spawn("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
      "-c", "core.untrackedCache=false", "-c", "core.preloadIndex=false", ...config, "-C", cwd, ...args], {
      env: { ...env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1" },
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeout);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const take = chunk.subarray(0, limit - size);
      chunks.push(take);
      size += take.length;
      if (chunk.length !== take.length) {
        truncated = true;
        child.kill("SIGKILL");
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolveOutput({ bytes: Buffer.alloc(0), truncated: false, succeeded: false });
    });
    child.on("close", code => {
      clearTimeout(timer);
      resolveOutput({ bytes: Buffer.concat(chunks, size), truncated, succeeded: !timedOut && code === 0, timedOut,
        exitCode: timedOut || truncated ? undefined : code ?? undefined });
    });
  });
}

async function readWorktree(cwd: string, deadline?: number): Promise<Worktree | null> {
  const tree = await openWorktree(cwd, deadline);
  return "root" in tree ? tree : null;
}

/** Opens the Git worktree containing `cwd`, or tells a timeout from any other failure. */
export async function openWorktree(cwd: string, deadline?: number): Promise<Worktree | { timedOut: boolean }> {
  const root = await realpath(cwd);
  const top = await git(root, ["rev-parse", "--show-toplevel"], metadataLimit, [], deadline);
  if (!top.succeeded) return { timedOut: top.timedOut === true };
  const repo = await realpath(top.bytes.toString("utf8").replace(/\r?\n$/u, ""));
  const subtree = relative(repo, root);
  if (subtree === ".." || subtree.startsWith(`..${sep}`) || isAbsolute(subtree)) return { timedOut: false };
  const prefix = subtree ? subtree.split(sep).join("/") + "/" : "";
  const [revision, configured] = await Promise.all([
    git(root, ["rev-parse", "--verify", "HEAD"], 128, [], deadline),
    git(root, ["config", "-z", "--get-regexp", "^filter\\..*\\.(clean|process|required)$"], metadataLimit, [], deadline),
  ]);
  // git config exits 1 when there are no matching keys.
  if (!configured.succeeded && configured.exitCode !== 1) return { timedOut: configured.timedOut === true };
  // Diff and status may run worktree clean filters. Disable configured executable filters.
  const filters: string[] = [];
  const externalFilters = new Set<string>();
  for (const entry of configured.bytes.toString("utf8").split("\0")) {
    if (!entry) continue;
    const newline = entry.indexOf("\n");
    const key = newline >= 0 ? entry.slice(0, newline) : entry;
    filters.push("-c", key.endsWith(".required") ? `${key}=false` : `${key}=`);
    const driver = /^filter\.(.*)\.(?:clean|process)$/u.exec(key)?.[1];
    if (driver && newline >= 0 && entry.slice(newline + 1)) externalFilters.add(driver);
  }
  const head = revision.succeeded ? revision.bytes.toString("utf8").trim() : null;
  return { root, prefix, filters, externalFilters, head, deadline };
}

async function readStatus({ root, prefix, filters, deadline }: Worktree) {
  const result = await git(root, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignore-submodules=dirty", "--", "."],
    metadataLimit, filters, deadline);
  if (!result.succeeded && !result.truncated) return null;
  const entries = result.bytes.toString("utf8").split("\0");
  entries.pop();
  // Porcelain uses repository-relative paths even when its pathspec is project-relative.
  const changes = entries.map(entry => ({ status: entry.slice(0, 2), path: entry.slice(3) }))
    .filter(change => change.path.startsWith(prefix) && change.path.length > prefix.length)
    .map(change => ({ ...change, path: change.path.slice(prefix.length) }));
  return { changes, truncated: result.truncated };
}

export const readOnlyDiffOptions = ["--relative", "--no-ext-diff", "--no-textconv", "--no-renames",
  "--ignore-submodules=dirty", "--submodule=short"];

export function exactGitPath(path: string) {
  // Escaping the first character forces Git's glob matcher to match the whole path.
  // A plain literal pathspec also selects descendant files when a file becomes a directory.
  return ":(glob)" + path.replace(/^[^/]|[*?[\]\\]/gu, "\\$&");
}

function lockfile(path: string) {
  return lockfiles.has(path.split("/").at(-1)!);
}

async function externalFilterPaths(tree: Worktree, changes: ChangedPath[]) {
  const paths = changes.filter(({ status }) => status !== "??").map(({ path }) => path);
  const filtered = await readFilteredPaths(tree, paths);
  // Without an answer, a review treats every path as unverified.
  return filtered instanceof Set ? filtered : new Set(paths);
}

/** Finds the paths with an external filter, or tells a timeout from any other failure. */
export async function readFilteredPaths(tree: Worktree, paths: string[]): Promise<Set<string> | { timedOut: boolean }> {
  if (!tree.externalFilters.size || !paths.length) return new Set<string>();
  const attributes = await git(tree.root, ["check-attr", "-z", "filter", "--", ...paths], metadataLimit, tree.filters, tree.deadline);
  if (!attributes.succeeded) return { timedOut: attributes.timedOut === true };
  const fields = attributes.bytes.toString("utf8").split("\0");
  return new Set(paths.filter((_, index) => tree.externalFilters.has(fields[index * 3 + 2])));
}

function diffSelections(tree: Worktree, changes: ChangedPath[], unverified: Set<string>) {
  const verified = changes.filter(({ path }) => !unverified.has(path));
  const staged = tree.head ? changes.filter(({ path, status }) => unverified.has(path) && status[0] !== " ")
    : changes;
  const worktree = [tree.head ? "HEAD" : null, verified] as const;
  const index = ["--cached", staged] as const;
  return tree.head ? [worktree, index] : [index, worktree];
}

async function lockfileStats(tree: Worktree, changes: ChangedPath[], unverified: Set<string>) {
  const paths = changes.filter(change => change.status !== "??" && lockfile(change.path));
  const stats = new Map<string, string>();
  for (const [ref, selected] of diffSelections(tree, paths, unverified)) {
    if (!selected.length) continue;
    const result = await git(tree.root, ["diff", ...(ref ? [ref] : []), "--numstat", "-z", ...readOnlyDiffOptions,
      "--", ...selected.map(({ path }) => exactGitPath(path))], metadataLimit, tree.filters, tree.deadline);
    if (!result.succeeded) continue;
    for (const line of result.bytes.toString("utf8").split("\0")) {
      const row = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/u.exec(line);
      if (!row) continue;
      const [, added, removed, path] = row;
      const prefix = ref === "--cached" ? "暂存区 " : ref ? "" : "工作区 ";
      const summary = added === "-" ? "二进制" : `+${added} -${removed}`;
      stats.set(path, [stats.get(path), prefix + summary].filter(Boolean).join("，"));
    }
  }
  return stats;
}

function safePrefix(bytes: Buffer, truncated: boolean) {
  if (!truncated) return bytes.toString("utf8");
  const newline = bytes.lastIndexOf(10);
  return newline === -1 ? "" : bytes.subarray(0, newline + 1).toString("utf8");
}

function deadlineReached(deadline?: number) {
  return deadline !== undefined && Date.now() >= deadline;
}

async function safeFilename(root: string, path: string) {
  const local = projectRelativePath(root, path);
  if (!local) return null;
  const filename = resolve(root, local);
  const parent = dirname(filename);
  return await realpath(parent) === parent ? filename : null;
}

export function projectRelativePath(root: string, path: string) {
  const local = relative(root, resolve(root, path));
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return null;
  return local.split(sep).join("/");
}

function reviewPathFilter(projectCwd: string, isPrivatePath?: PrivatePathCheck, memoryHardLinks = new Map<number, Set<number>>()) {
  const root = resolve(projectCwd);
  const realRoot = realpath(root).catch(() => root);
  const checked = new Map<string, Promise<boolean>>();
  const omitted = new Set<string>();
  const permitted = async (local: string, canonicalRoot: string) => {
    if (!isPrivatePath) return true;
    try {
      const filename = resolve(root, local);
      if (await isPrivatePath(filename, undefined, memoryHardLinks)) return false;
      const canonicalFilename = resolve(canonicalRoot, local);
      return filename === canonicalFilename || !(await isPrivatePath(canonicalFilename, undefined, memoryHardLinks));
    } catch {
      return false;
    }
  };
  return {
    async allowed(path: string) {
      const canonicalRoot = await realRoot;
      const local = projectRelativePath(root, path) ?? projectRelativePath(canonicalRoot, path);
      if (local) {
        if (!checked.has(local)) checked.set(local, permitted(local, canonicalRoot));
        if (await checked.get(local)) return true;
      }
      omitted.add(local ?? path);
      return false;
    },
    get omittedCount() { return omitted.size; },
  };
}

async function reviewWorkspace(projectCwd: string, additionalDirectories: readonly string[], isPrivatePath?: PrivatePathCheck) {
  const primary = await realpath(projectCwd).catch(() => resolve(projectCwd));
  const extras = additionalDirectories.map(path => resolve(path));
  const roots = new Set([primary, ...extras]);
  const multiRoot = roots.size > 1;
  const memoryHardLinks = new Map<number, Set<number>>();
  const filters = new Map<string, ReturnType<typeof reviewPathFilter>>();
  const filter = (root: string) => {
    let current = filters.get(root);
    if (!current) {
      current = reviewPathFilter(root === primary ? projectCwd : root, isPrivatePath, memoryHardLinks);
      filters.set(root, current);
    }
    return current;
  };
  const unlocated = new Set<string>();
  return {
    primary, roots, multiRoot,
    label: (root: string, path: string) => workspacePathLabel(root, path, primary),
    owns(root: string, path: string) {
      // Overlapping roots report a file once, under its most specific workspace directory.
      const owner = multiRoot ? workspaceFileLocation(resolve(root, path), roots) : undefined;
      return !owner || owner.root === root;
    },
    allows: (root: string, path: string) => filter(root).allowed(path),
    async verifyReportedPath(value: string) {
      let location = !multiRoot && !value.startsWith("@workspace/")
        ? { root: primary, relativePath: value } : workspacePathLocation(primary, extras, value);
      if (!location && isAbsolute(value)) {
        const local = projectRelativePath(resolve(projectCwd), value);
        if (local) location = workspacePathLocation(primary, extras, resolve(primary, local));
      }
      if (!location) {
        unlocated.add(value);
        return;
      }
      const { root, relativePath } = location;
      if (!(await filter(root).allowed(relativePath))) return;
      return { root, path: multiRoot ? workspacePathLabel(root, relativePath, primary) : value };
    },
    omittedSummary() {
      const count = [...filters.values()].reduce((sum, entry) => sum + entry.omittedCount, unlocated.size);
      return count ? `已省略 ${count} 个私有或无法核验的文件。` : "";
    },
  };
}

export async function untrackedPrefix(root: string, path: string, limit: number, prefixLimit = filePrefixLimit) {
  try {
    const filename = await safeFilename(root, path);
    if (!filename || !(await lstat(filename)).isFile()) return null;
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile()) return null;
      const bytes = Buffer.alloc(Math.min(limit, prefixLimit, stat.size));
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const prefix = bytes.subarray(0, bytesRead);
      if (prefix.includes(0)) return null;
      const truncated = bytesRead < stat.size;
      // Streaming decode keeps an incomplete suffix out of the returned text, yet rejects actual invalid UTF-8.
      const decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(prefix, { stream: truncated });
      return { bytes: prefix.subarray(0, Buffer.byteLength(decoded)), truncated };
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

type ReviewWorkspace = Awaited<ReturnType<typeof reviewWorkspace>>;

async function captureGitEvidence(root: string, workspace: ReviewWorkspace, pathBudget: number, diffByteLimit: number, deadline?: number) {
  try {
    const tree = await readWorktree(root, deadline);
    const status = tree && await readStatus(tree);
    if (!tree || !status) return null;
    const label = (path: string) => workspace.label(root, path);
    let considered = 0;
    let pathsTruncated = status.truncated;
    const changes: ChangedPath[] = [];
    for (const change of status.changes) {
      if (deadlineReached(deadline)) break;
      if (!workspace.owns(root, change.path)) continue;
      if (considered === pathBudget) {
        pathsTruncated = true;
        break;
      }
      considered++;
      if (await workspace.allows(root, change.path)) changes.push(change);
    }
    const changedFiles = changes.map(change => label(change.path));
    let diff = "";
    let remaining = diffByteLimit;
    const filteredPaths = await externalFilterPaths(tree, changes);
    const unverified = new Set(changes.filter(({ status, path }) => status[1] !== " " && filteredPaths.has(path))
      .map(({ path }) => path));
    let diffTruncated = pathsTruncated || unverified.size > 0 || deadlineReached(deadline);
    const add = (bytes: Buffer, truncated: boolean) => {
      const clipped = truncated || bytes.length > remaining;
      const prefix = safePrefix(bytes.subarray(0, remaining), clipped);
      diff += prefix;
      remaining -= Buffer.byteLength(prefix);
      diffTruncated ||= clipped;
    };
    const tracked = changes.filter(change => change.status !== "??" && !lockfile(change.path));
    const prefixes = root === workspace.primary ? [] : [
      `--src-prefix=a/${workspacePathPrefix(root)}`, `--dst-prefix=b/${workspacePathPrefix(root)}`,
    ];
    for (const [ref, selected] of diffSelections(tree, tracked, filteredPaths)) {
      if (!selected.length) continue;
      if (!remaining || deadlineReached(deadline)) {
        diffTruncated = true;
        break;
      }
      const result = await git(tree.root, ["diff", ...(ref ? [ref] : []), "--unified=3", "--no-color", ...readOnlyDiffOptions,
        ...prefixes, "--", ...selected.map(change => exactGitPath(change.path))], remaining, tree.filters, deadline);
      if (!result.succeeded && !result.truncated && deadline === undefined) return null;
      add(result.bytes, result.truncated || !result.succeeded);
      if (!result.succeeded) break;
    }
    for (const { status, path } of changes) {
      if (status !== "??" || lockfile(path)) continue;
      const header = Buffer.from(`\n[新文件] ${JSON.stringify(label(path))}\n`);
      if (remaining <= header.length || deadlineReached(deadline)) {
        diffTruncated = true;
        break;
      }
      const content = await untrackedPrefix(tree.root, path, remaining - header.length);
      if (content) add(Buffer.concat([header, content.bytes]), content.truncated);
    }
    const stats = await lockfileStats(tree, changes, filteredPaths);
    const summary = changes.map(({ status, path }) => [status, JSON.stringify(label(path)), stats.get(path),
      unverified.has(path) ? "工作区差异依赖外部 Git 过滤器，无法核验" : ""].filter(Boolean).join(" "));
    return { changedFiles, diff, diffTruncated, considered, pathsTruncated, summary };
  } catch {
    // An unavailable Git worktree can use tool-reported evidence.
    return null;
  }
}

export async function captureReviewEvidence(projectCwd: string, sourceResult: string, diffCandidates: DiffCandidates | undefined,
  deliveryEvidence: DeliveryEvidence | null | undefined, diffByteLimit = defaultReviewDiffByteLimit,
  isPrivatePath?: PrivatePathCheck, additionalDirectories: readonly string[] = []): Promise<ReviewEvidence> {
  const workspace = await reviewWorkspace(projectCwd, additionalDirectories, isPrivatePath);
  const deadline = workspace.multiRoot ? Date.now() + gitReadBudget.timeMs : undefined;
  const files: string[] = [];
  for (const path of deliveryEvidence?.files ?? []) {
    const location = await workspace.verifyReportedPath(path);
    if (location) files.push(location.path);
  }
  const base = { sourceResult, ...(deliveryEvidence ? { deliveryEvidence: { ...deliveryEvidence, files } } : {}) };
  const gitRoots = new Set<string>();
  const changedFiles = new Set<string>();
  const rows: string[] = [];
  let diff = "";
  let diffTruncated = false;
  let pathsTruncated = false;
  let pathBudget = pathLimit;
  for (const root of workspace.roots) {
    if (deadlineReached(deadline)) break;
    const separator = diff && !diff.endsWith("\n") ? "\n" : "";
    const remaining = Math.max(0, diffByteLimit - Buffer.byteLength(diff) - separator.length);
    const evidence = await captureGitEvidence(root, workspace, pathBudget, remaining, deadline);
    if (!evidence) continue;
    gitRoots.add(root);
    for (const path of evidence.changedFiles) changedFiles.add(path);
    if (evidence.diff) diff += separator + evidence.diff;
    diffTruncated ||= evidence.diffTruncated;
    pathsTruncated ||= evidence.pathsTruncated;
    pathBudget -= evidence.considered;
    rows.push(...evidence.summary);
  }

  const reported: string[] = [];
  if (gitRoots.size < workspace.roots.size) {
    for (const { path, text } of diffCandidates?.candidates ?? []) {
      const location = await workspace.verifyReportedPath(path);
      if (!location || gitRoots.has(location.root)) continue;
      if (!changedFiles.has(location.path) && changedFiles.size >= pathLimit) {
        pathsTruncated = true;
        continue;
      }
      changedFiles.add(location.path);
      reported.push(`${JSON.stringify(location.path)}\n${text}\n`);
    }
  }
  const remaining = diffByteLimit - Buffer.byteLength(diff);
  const reportedBytes = Buffer.from(reported.join("\n"));
  const reportedClipped = reportedBytes.length > remaining;
  const reportedDiff = safePrefix(reportedBytes.subarray(0, remaining), reportedClipped);
  const unavailable = workspace.multiRoot ? workspace.roots.size - gitRoots.size : 0;
  diffTruncated ||= pathsTruncated || reportedClipped || Boolean(reported.length && diffCandidates?.truncated) ||
    Boolean(unavailable && deadlineReached(deadline));
  const omitted = workspace.omittedSummary();

  if (gitRoots.size) {
    const summary = rows.length || diffTruncated || omitted || unavailable
      ? ["工作区变更摘要（状态、路径与锁文件统计）", ...rows,
        pathsTruncated ? `路径列表最多展示 ${pathLimit} 项。` : "",
        unavailable ? `${unavailable} 个工作目录的 Git 改动无法核验。` : "", omitted].filter(Boolean).join("\n")
      : "当前 Git 工作区无未提交改动（审稿聚焦于方案/正文与上下文）。";
    return { ...base, evidenceKind: "git", diffTruncated, changedFiles: [...changedFiles], diff, summary,
      ...(reportedDiff ? { toolReportedDiff: reportedDiff } : {}) };
  }
  return { ...base, evidenceKind: reported.length ? "tool_reported" : "text_only", diffTruncated,
    changedFiles: [...changedFiles], diff: reportedDiff, summary: omitted };
}

async function checkedOutGitlink(filename: string, deadline: number) {
  const top = await git(filename, ["rev-parse", "--show-toplevel"], metadataLimit, [], deadline);
  if (!top.succeeded || await realpath(top.bytes.toString("utf8").replace(/\r?\n$/u, "")) !== filename) return null;
  const revision = await git(filename, ["rev-parse", "--verify", "HEAD"], 128, [], deadline);
  return revision.succeeded ? revision.bytes.toString("utf8").trim() : null;
}

async function fileFingerprint(root: string, change: ChangedPath, consume: (size: number) => void, deadline: number) {
  try {
    const filename = await safeFilename(root, change.path);
    if (!filename) return null;
    const stat = await lstat(filename, { bigint: true });
    if (stat.isSymbolicLink()) return ["symlink", await readlink(filename)];
    if (stat.isDirectory()) return ["directory", await checkedOutGitlink(filename, deadline)];
    if (!stat.isFile()) return ["special", stat.mode.toString()];
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await file.stat({ bigint: true });
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error("工作区文件已替换");
      const hash = createHash("sha256");
      for await (const chunk of file.createReadStream({ autoClose: false })) {
        consume(chunk.length);
        hash.update(chunk);
      }
      const after = await file.stat({ bigint: true });
      if (opened.mtimeNs !== after.mtimeNs || opened.ctimeNs !== after.ctimeNs) throw new Error("工作区文件仍在变动");
      return [stat.mode.toString(), hash.digest("hex"), ...(change.status === "??" ? [stat.size.toString(), stat.mtimeNs.toString()] : [])];
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function projectRevision(tree: Worktree) {
  if (!tree.head || !tree.prefix) return tree.head;
  // A commit elsewhere in the repository leaves this project's tree unchanged.
  const scoped = await git(tree.root, ["rev-parse", "--verify", `${tree.head}:${tree.prefix.slice(0, -1)}`], 128, [], tree.deadline);
  return scoped.succeeded ? scoped.bytes.toString("utf8").trim() : null;
}

async function captureRootFingerprint(root: string, workspace: ReviewWorkspace, budget: { consumed: number; deadline?: number }):
  Promise<RootFingerprint | null> {
  try {
    const tree = await readWorktree(root, budget.deadline);
    if (!tree) return null;
    const [status, staged, revision] = await Promise.all([
      readStatus(tree),
      git(tree.root, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames",
        ...readOnlyDiffOptions, "--", "."], metadataLimit, tree.filters, budget.deadline),
      projectRevision(tree),
    ]);
    if (!status || status.truncated || !staged.succeeded) return null;
    const records = staged.bytes.toString("utf8").split("\0");
    const stagedPaths = new Map<string, string>();
    for (let i = 0; i + 1 < records.length; i += 2) stagedPaths.set(records[i + 1], records[i]);
    const paths: Record<string, string> = Object.create(null);
    const deadline = budget.deadline ?? Date.now() + gitReadBudget.timeMs;
    for (const change of status.changes) {
      if (Date.now() >= deadline) return null;
      if (!workspace.owns(root, change.path) || !(await workspace.allows(root, change.path))) continue;
      const file = await fileFingerprint(tree.root, change, size => {
        budget.consumed += size;
        if (budget.consumed > fingerprintByteLimit || Date.now() >= deadline) throw new Error("工作区指纹超出预算");
      }, deadline);
      if (Date.now() > deadline) return null;
      paths[workspace.label(root, change.path)] = createHash("sha256")
        .update(JSON.stringify([change.status, stagedPaths.get(change.path), file])).digest("hex");
    }
    const hash = createHash("sha256").update(JSON.stringify([revision, Object.entries(paths)])).digest("hex");
    return { hash, paths };
  } catch {
    return null;
  }
}

export async function captureWorktreeFingerprint(projectCwd: string, isPrivatePath?: PrivatePathCheck,
  additionalDirectories: readonly string[] = []): Promise<WorktreeFingerprint | null> {
  const workspace = await reviewWorkspace(projectCwd, additionalDirectories, isPrivatePath);
  const budget = { consumed: 0, deadline: workspace.multiRoot ? Date.now() + gitReadBudget.timeMs : undefined };
  if (!workspace.multiRoot) return captureRootFingerprint(workspace.primary, workspace, budget);
  const roots = new Map<string, RootFingerprint>();
  const paths: Record<string, string> = Object.create(null);
  for (const root of workspace.roots) {
    if (deadlineReached(budget.deadline)) break;
    const fingerprint = await captureRootFingerprint(root, workspace, budget);
    if (!fingerprint) continue;
    roots.set(root, fingerprint);
    Object.assign(paths, fingerprint.paths);
  }
  if (!roots.size) return null;
  const hash = createHash("sha256").update(JSON.stringify([...roots].map(([root, fingerprint]) => [root, fingerprint.hash]))).digest("hex");
  return { hash, paths, roots };
}

function comparableFingerprints(before: WorktreeFingerprint, after: WorktreeFingerprint): [RootFingerprint, RootFingerprint][] {
  if (!before.roots || !after.roots) return [[before, after]];
  const pairs: [RootFingerprint, RootFingerprint][] = [];
  for (const [root, previous] of before.roots) {
    const current = after.roots.get(root);
    if (current) pairs.push([previous, current]);
  }
  return pairs;
}

export function worktreeFingerprintChanged(before: WorktreeFingerprint, after: WorktreeFingerprint) {
  return comparableFingerprints(before, after).some(([previous, current]) => previous.hash !== current.hash);
}

export function changedFingerprintPaths(before: WorktreeFingerprint, after: WorktreeFingerprint) {
  return comparableFingerprints(before, after).flatMap(([previous, current]) =>
    [...new Set([...Object.keys(previous.paths), ...Object.keys(current.paths)])]
      .filter(path => previous.paths[path] !== current.paths[path])).slice(0, pathLimit);
}
