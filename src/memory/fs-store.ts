import { filterPrivateEnvironment } from "../tools/tool-environment.ts";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { formatPatch, structuredPatch } from "diff";
import { pathInside, sqliteSidecars, type EffectiveMemoryConfig } from "./config.ts";

export function contentHash(content: string | Uint8Array) {
  return createHash("sha256").update(content).digest("hex");
}

export function canonicalPath(filename: string): string {
  try { return realpathSync.native(filename); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(filename) === filename) throw error;
    // A dangling symlink must remain visible to lstat at the original spelling.
    return join(canonicalPath(dirname(filename)), basename(filename));
  }
}

export function memoryRootPath(root: string) {
  const path = canonicalPath(resolve(root));
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (metadata && !metadata.isDirectory()) throw new Error("记忆根目录不可用");
  return path;
}

function relativeMemoryParts(path: string) {
  const parts = path.split("/");
  if (isAbsolute(path) || /[\\:\u0000-\u001f\u007f]/u.test(path) ||
      parts.some(part => !part || part === "." || part === "..")) throw new Error("记忆文件路径无效");
  return parts;
}

export function memoryPath(root: string, path: string) {
  const parts = relativeMemoryParts(path);
  let filename = memoryRootPath(root);
  for (const [i, part] of parts.entries()) {
    filename = join(filename, part);
    const metadata = lstatSync(filename, { throwIfNoEntry: false });
    if (metadata && (metadata.isSymbolicLink() || (i < parts.length - 1 && !metadata.isDirectory()))) {
      throw new Error("记忆文件路径包含不安全的目录或链接");
    }
  }
  return filename;
}

function readCheckedFile(filename: string, maxBytes: number, read: (handle: number, size: number) => Buffer) {
  const metadata = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (!metadata) return;
  if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > maxBytes) {
    throw new Error("记忆文件不是受支持的常规文件或超出大小限制");
  }
  const handle = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(handle, { bigint: true });
    if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.nlink !== 1n || opened.size > maxBytes) {
      throw new Error("读取期间记忆文件已变更");
    }
    const bytes = read(handle, Number(opened.size));
    const after = fstatSync(handle, { bigint: true });
    if (opened.ctimeNs !== after.ctimeNs || opened.mtimeNs !== after.mtimeNs || opened.size !== after.size ||
        bytes.length > maxBytes || after.nlink !== 1n) throw new Error("读取期间记忆文件已变更");
    return { bytes, after };
  } finally {
    closeSync(handle);
  }
}

function decodeMemoryFile(bytes: Buffer) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function readMemoryBytes(handle: number, size: number, reserveBytes?: (size: number) => void) {
  reserveBytes?.(size);
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < bytes.length;) {
    const count = readSync(handle, bytes, offset, bytes.length - offset, null);
    if (!count) throw new Error("读取期间记忆文件已变更");
    offset += count;
  }
  return bytes;
}

function readRegularFile(filename: string, path: string, maxBytes: number, reserveBytes?: (size: number) => void) {
  const read = readCheckedFile(filename, maxBytes, (handle, size) => readMemoryBytes(handle, size, reserveBytes));
  if (!read) return;
  const { bytes, after } = read;
  return { path, content: decodeMemoryFile(bytes), etag: contentHash(bytes), dev: String(after.dev), ino: String(after.ino),
    ctimeNs: String(after.ctimeNs), mtimeNs: String(after.mtimeNs), size: Number(after.size),
    executable: Boolean(after.mode & 0o100n) };
}

export const memoryReadByteLimit = 2 * 1024 * 1024;

export function readMemoryFile(root: string, path: string, maxBytes = memoryReadByteLimit, reserveBytes?: (size: number) => void) {
  return readRegularFile(memoryPath(root, path), path, maxBytes, reserveBytes);
}

export function unchangedMemoryFile(root: string, path: string, prior: NonNullable<ReturnType<typeof readMemoryFile>>) {
  const status = lstatSync(memoryPath(root, path), { bigint: true, throwIfNoEntry: false });
  return Boolean(status?.isFile() && status.nlink === 1n && status.dev.toString() === prior.dev && status.ino.toString() === prior.ino &&
    status.ctimeNs.toString() === prior.ctimeNs && status.mtimeNs.toString() === prior.mtimeNs && Number(status.size) === prior.size);
}

export function readMemoryMarkdownHeader(root: string, path: string, reserveBytes?: (size: number) => void) {
  const read = readCheckedFile(memoryPath(root, path), memoryReadByteLimit, (handle, size) => {
    const chunks: Buffer[] = [];
    let bytes = Buffer.alloc(0);
    let opened: number | undefined;
    for (let chunkSize = 4096; bytes.length < size; chunkSize *= 2) {
      const chunk = readMemoryBytes(handle, Math.min(chunkSize, size - bytes.length), reserveBytes);
      chunks.push(chunk);
      bytes = Buffer.concat(chunks, bytes.length + chunk.length);
      const text = bytes.toString("latin1");
      if (opened === undefined) {
        if (text.length >= 6 && !/^(?:\xef\xbb\xbf)?---/u.test(text)) return Buffer.alloc(0);
        const opening = /^(?:\xef\xbb\xbf)?---[ \t]*\r?\n/u.exec(text);
        if (!opening) {
          if (!/^(?:\xef\xbb\xbf)?---[ \t]*\r?$/u.test(text)) return Buffer.alloc(0);
          continue;
        }
        opened = opening[0].length;
      }
      // Scan ASCII delimiters before decoding to avoid decoding the body or a partial UTF-8 character.
      const close = /(?:^|[\r\n]|\xe2\x80[\xa8\xa9])---[ \t]*\r?(?=[\r\n]|\xe2\x80[\xa8\xa9]|$)/u.exec(text.slice(opened));
      if (close) {
        const end = opened + close.index + close[0].length;
        if (end < bytes.length || bytes.length === size) return bytes.subarray(0, end);
      }
    }
    if (opened !== undefined) throw new Error("Markdown Frontmatter 缺少闭合分隔符");
    return Buffer.alloc(0);
  });
  return read && decodeMemoryFile(read.bytes);
}

export function listMemoryDirectories(root: string, path: string) {
  return memoryDirectoryEntries(root, path).filter(entry => entry.isDirectory()).map(entry => entry.name);
}

export function listMemoryFiles(root: string, path: string) {
  return memoryDirectoryEntries(root, path).filter(entry => entry.isFile()).map(entry => entry.name);
}

function memoryDirectoryEntries(root: string, path: string) {
  const filename = memoryPath(root, path);
  const metadata = lstatSync(filename, { throwIfNoEntry: false });
  if (!metadata) return [];
  if (!metadata.isDirectory()) throw new Error("记忆目录无效");
  return readdirSync(filename, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

function gitInvocation(root: string, args: string[], maxBuffer: number) {
  const environment = Object.fromEntries(Object.entries(filterPrivateEnvironment()).filter(([key]) => !key.startsWith("GIT_")));
  const command = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "core.untrackedCache=false", "-c", "core.preloadIndex=false", "-C", root, ...args];
  return { command, options: {
    env: { ...environment, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" },
    timeout: 3_000, maxBuffer, windowsHide: true,
  } };
}

const diffLimit = 1024 * 1024;
const snapshotFileLimit = memoryReadByteLimit;
const snapshotTotalLimit = 8 * diffLimit;
const diffPathLimit = 128;
/** Wall-clock budget for building one Git diff. Mutable only so tests on a loaded machine are not cut short. */
export const gitDiffBudget = { timeMs: 250 };
const memoryGitPaths = ["--", "system/", "projects/", "skills/", "intentions/", "l0/", "inbox/"];
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export function readGit(root: string, args: string[]) {
  const { command, options } = gitInvocation(root, args, diffLimit);
  return spawnSync("git", command, { ...options, encoding: "utf8" });
}

type BlobRef = { mode: string; oid: string };
type GitFileVersion = { mode: string; content: string };
type GitSnapshot = (path: string) => GitFileVersion | undefined;
type CanReadGitVersion = (path: string, version: GitFileVersion, snapshot: GitSnapshot) => boolean;

class GitSnapshotLimit extends Error {}

function captureSnapshot(read: GitSnapshot, budget: { remaining: number }): GitSnapshot {
  const captured = new Map<string, GitFileVersion | Error | undefined>();
  return path => {
    if (!captured.has(path)) {
      try {
        if (budget.remaining < 0) throw new GitSnapshotLimit();
        const version = read(path);
        if (version) {
          budget.remaining -= Buffer.byteLength(version.content);
          if (budget.remaining < 0) throw new GitSnapshotLimit();
        }
        captured.set(path, version);
      } catch (error) {
        captured.set(path, error instanceof Error ? error : new Error("无法捕获 Git 文件版本"));
      }
    }
    const entry = captured.get(path);
    if (entry instanceof Error) throw entry;
    return entry;
  };
}

function treeEntries(root: string, head: string | null) {
  // Both commands give immutable object IDs. A later index update must not swap bytes after validation.
  const entries = readGit(root, head ? ["ls-tree", "-rz", "--full-tree", head, ...memoryGitPaths]
    : ["ls-files", "--stage", "-z", ...memoryGitPaths]);
  if (entries.status !== 0 || entries.error) throw new Error("无法枚举 Git 文件版本");
  const result = new Map<string, BlobRef>();
  const format = head ? /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/u : /^(\d+) ([0-9a-f]+) ([0-3])\t([\s\S]+)$/u;
  for (const entry of entries.stdout.split("\0").filter(Boolean)) {
    const row = format.exec(entry);
    if (!row || !objectId.test(row[2])) throw new Error("Git 文件版本无法核对");
    const [, mode, oid] = row;
    const path = row.at(-1)!;
    result.set(path, { mode: (!head && row[3] !== "0") || result.has(path) ? "unmerged" : mode, oid });
  }
  return result;
}

function blobSnapshot(root: string, entries: Map<string, BlobRef>): GitSnapshot {
  return path => {
    const blob = entries.get(path);
    if (!blob) return undefined;
    if (!/^(?:100644|100755)$/u.test(blob.mode)) throw new Error("不支持的 Git 文件类型");
    const { command, options } = gitInvocation(root, ["cat-file", "blob", blob.oid], snapshotFileLimit);
    const result = spawnSync("git", command, options);
    if (result.status !== 0 || result.error) throw new Error("无法读取 Git 文件版本");
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdout);
    return { mode: blob.mode, content };
  };
}

function readWorktreeFileMode(root: string) {
  const result = readGit(root, ["config", "--type=bool", "--get", "core.filemode"]);
  if (result.error || (result.status !== 0 && result.status !== 1)) throw new Error("无法核对 Git 文件模式规则");
  return result.stdout.trim() !== "false";
}

function worktreeSnapshot(root: string, staged: Map<string, BlobRef>, trustFileMode: boolean): GitSnapshot {
  return path => {
    const file = readMemoryFile(root, path);
    if (!file) return undefined;
    const diskMode = file.executable ? "100755" : "100644";
    return { mode: trustFileMode ? diskMode : staged.get(path)?.mode ?? diskMode, content: file.content };
  };
}

function readHead(root: string) {
  const head = readGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  const oid = head.stdout.trim();
  if (head.status === 0 && !head.error && objectId.test(oid)) return oid;
  if (head.status === 1 && !head.error) {
    const symbolic = readGit(root, ["symbolic-ref", "--quiet", "HEAD"]);
    const ref = symbolic.stdout.trim();
    if (symbolic.status === 0 && !symbolic.error && ref.startsWith("refs/heads/")) {
      const existing = readGit(root, ["show-ref", "--verify", "--quiet", ref]);
      if (existing.status === 1 && !existing.error) return null;
    }
  }
  throw new Error("无法核对 Git HEAD");
}

type GitLineEndingRule = "text" | "auto";

function worktreeLineEndingRules(root: string, paths: string[], warnings: Set<string>) {
  const rules = new Map<string, GitLineEndingRule>();
  if (!paths.length) return rules;
  const entries = readGit(root, ["--literal-pathspecs", "ls-files", "--eol", "-z", "--", ...paths.slice(0, diffPathLimit)]);
  if (entries.status !== 0 || entries.error) {
    warnings.add("无法核对工作区换行规则，Git 差异保留原始换行。");
    return rules;
  }
  let autoCrlf: boolean | undefined;
  for (const entry of entries.stdout.split("\0")) {
    const row = /^i\/(\S*) +w\/\S* +attr\/([^\t]*)\t([\s\S]+)$/u.exec(entry);
    if (!row) continue;
    const [, indexed, attributeField, path] = row;
    const attributes = attributeField.trim();
    if (/^text(?: |$)/u.test(attributes)) {
      rules.set(path, "text");
      continue;
    }
    // Automatic conversion leaves paths already committed with CRLF untouched.
    if ((indexed !== "lf" && indexed !== "none") || attributes === "-text") continue;
    if (!attributes && autoCrlf === undefined) {
      const config = readGit(root, ["config", "--get", "core.autocrlf"]);
      autoCrlf = config.status === 0 && !config.error && /^(?:true|yes|on|1|input)$/iu.test(config.stdout.trim());
    }
    if (/^text=auto(?: |$)/u.test(attributes) || (!attributes && autoCrlf)) rules.set(path, "auto");
  }
  return rules;
}

function filteredGitDiff(paths: string[], previous: GitSnapshot, current: GitSnapshot,
  canRead: CanReadGitVersion, warnings: Set<string>, maxOutput: number, lineEndingRules?: Map<string, GitLineEndingRule>) {
  if (!paths.length) return "";
  const deadline = Date.now() + gitDiffBudget.timeMs;
  const patches: string[] = [];
  let failure: string | undefined;
  let remaining = maxOutput;
  if (paths.length > diffPathLimit) warnings.add(`Git 差异已截断：仅检查前 ${diffPathLimit} 个变更路径。`);
  for (const path of paths.slice(0, diffPathLimit)) {
    if (remaining <= 0 || Date.now() >= deadline) {
      failure = remaining <= 0 ? "输出上限" : "读取时间上限";
      break;
    }
    let left: GitFileVersion | undefined, right: GitFileVersion | undefined;
    try {
      relativeMemoryParts(path);
      left = previous(path);
      right = current(path);
      if ((left !== undefined && !canRead(path, left, previous)) || (right !== undefined && !canRead(path, right, current))) {
        throw new Error("Git 文件作用域无法核对");
      }
    } catch (error) {
      if (error instanceof GitSnapshotLimit) { failure = "文件内容总量上限"; break; }
      warnings.add("已隐藏身份或内容无法核对的 Git 文件差异。");
      continue;
    }
    // Compare only the authorized bytes. Apply Git's text conversion after validating the original.
    const leftText = left?.content;
    let rightText = right?.content;
    const lineEndings = lineEndingRules?.get(path);
    const normalize = lineEndings === "text" || (lineEndings === "auto" && !leftText?.includes("\r\n"));
    if (normalize && rightText !== undefined && !rightText.includes("\0")) {
      rightText = rightText.replace(/\r\n/gu, "\n");
    }
    const contentChanged = leftText !== rightText;
    const modeChanged = left?.mode !== right?.mode;
    if (!contentChanged && !modeChanged) continue;
    const patch = structuredPatch(left ? "a/" + path : "/dev/null",
      right ? "b/" + path : "/dev/null", contentChanged ? leftText ?? "" : "", contentChanged ? rightText ?? "" : "", "", "",
      { timeout: Math.max(1, deadline - Date.now()), maxEditLength: 16_384 });
    if (!patch) {
      warnings.add("部分 Git 差异超过计算上限，已隐藏这些文件的差异。");
      continue;
    }
    const output = formatPatch({ ...patch, isGit: true, isCreate: !left, isDelete: !right,
      ...(modeChanged ? { oldMode: left?.mode, newMode: right?.mode } : {}) });
    const length = Buffer.byteLength(output);
    patches.push(length > remaining ? gitOutputPrefix(output, remaining) : output);
    remaining -= length;
    if (remaining < 0) { failure = "输出上限"; break; }
  }
  if (failure) warnings.add(`Git 差异已达${failure}，仅显示已核对的前缀。`);
  return patches.join("");
}

function gitOutputPrefix(output: string, maxBytes = diffLimit) {
  return new TextDecoder().decode(Buffer.from(output, "utf8").subarray(0, maxBytes), { stream: true });
}

export function readMemoryGit(root: string, canRead: CanReadGitVersion) {
  const worktree = readGit(root, ["rev-parse", "--show-toplevel"]);
  const warnings = new Set<string>();
  const available = worktree.status === 0 && !worktree.error && canonicalPath(worktree.stdout.replace(/\r?\n$/u, "")) === memoryRootPath(root);
  if (!available) {
    if (worktree.error) warnings.add("无法读取 Git 工作区。");
    return { available, status: "", diff: "", log: "", warnings: [...warnings] };
  }
  const output = (result: ReturnType<typeof readGit>, label: string) => {
    if (result.status === 0 && !result.error) return result.stdout.trimEnd();
    if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") {
      warnings.add(`${label}已达输出上限，下方仅显示已读取的前缀。`);
      return gitOutputPrefix(result.stdout).trimEnd();
    }
    warnings.add(`${label}读取失败或超时。`);
    return "";
  };
  const status = output(readGit(root, ["status", "--short", "--untracked-files=all", ...memoryGitPaths]), "Git 状态");
  let diff = "", log = "";
  try {
    const head = readHead(root);
    const headFiles = head ? treeEntries(root, head) : new Map<string, BlobRef>();
    const staged = treeEntries(root, null);
    const budget = { remaining: snapshotTotalLimit };
    const headSnapshot = captureSnapshot(blobSnapshot(root, headFiles), budget);
    const stageSnapshot = captureSnapshot(blobSnapshot(root, staged), budget);
    const stagePaths = [...new Set([...headFiles.keys(), ...staged.keys()])].filter(path =>
      headFiles.get(path)?.oid !== staged.get(path)?.oid || headFiles.get(path)?.mode !== staged.get(path)?.mode);
    const worktreeDiff = readGit(root, ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", ...memoryGitPaths]);
    if (worktreeDiff.status !== 0 || worktreeDiff.error) throw new Error("无法枚举工作区差异");
    const workPaths = [...new Set(worktreeDiff.stdout.split("\0").filter(Boolean))];
    const stagedDiff = filteredGitDiff(stagePaths, headSnapshot, stageSnapshot, canRead, warnings, diffLimit - 32);
    const remaining = diffLimit - Buffer.byteLength(stagedDiff) - 32;
    diff = stagedDiff ? `已暂存\n${stagedDiff}` : "";
    if (workPaths.length) {
      const workSnapshot = captureSnapshot(worktreeSnapshot(root, staged, readWorktreeFileMode(root)), budget);
      const unstagedDiff = filteredGitDiff(workPaths, stageSnapshot, workSnapshot,
        canRead, warnings, remaining, worktreeLineEndingRules(root, workPaths, warnings));
      if (unstagedDiff) diff += `${diff ? "\n" : ""}未暂存\n${unstagedDiff}`;
    }
    // Free-text commit subjects may quote content from unregistered projects. Keep only structured commit metadata.
    if (head) log = output(readGit(root, ["log", "-n", "20", "--format=%h %as", head, ...memoryGitPaths]), "Git 日志");
  } catch { warnings.add("无法核对全部 Git 差异，仅展示已核对的内容。"); }
  return { available, status, diff, log, warnings: [...warnings] };
}

export function indexTempPrefix(databasePath: string) {
  return "." + basename(databasePath) + ".windrose-index-";
}

function databasePrivateFiles(path: string) {
  return path === ":memory:" ? [] : [...sqliteSidecars.map(suffix => path + suffix),
    ...sqliteSidecars.map(suffix => path + ".lock" + suffix)];
}

function visitInodes(root: string, device: number, visit: (inode: Stats) => boolean): boolean {
  const stack = [root];
  const seen = new Set<number>();
  while (stack.length) {
    const path = stack.pop()!;
    const metadata = lstatSync(path, { throwIfNoEntry: false });
    if (!metadata || metadata.isSymbolicLink() || metadata.dev !== device) continue;
    if (visit(metadata)) return true;
    if (!metadata.isDirectory() || seen.has(metadata.ino)) continue;
    seen.add(metadata.ino);
    for (const entry of readdirSync(path)) stack.push(join(path, entry));
  }
  return false;
}

export function isMemoryPrivateFile(configs: EffectiveMemoryConfig[], filename: string, info?: Stats, hardLinks?: Map<number, Set<number>>) {
  const candidate = resolve(filename);
  const realCandidate = canonicalPath(candidate);
  const metadata = info ?? statSync(candidate, { throwIfNoEntry: false });
  const spellings = [candidate, realCandidate];
  const linked = metadata && metadata.nlink > 1 ? metadata : undefined;
  const cached = linked && hardLinks?.get(linked.dev);
  if (linked && cached?.has(linked.ino)) return true;
  const collected = linked && hardLinks && !cached ? new Set<number>() : undefined;
  // A capture can reuse every protected inode on this device. Static requests still short-circuit.
  function inspect(entry: Stats) {
    if (collected) {
      if (entry.nlink > 1) collected.add(entry.ino);
      return false;
    }
    return entry.ino === linked?.ino;
  }
  for (const config of configs) {
    for (const root of [config.root, config.backupsPath]) {
      const realRoot = canonicalPath(root);
      if (spellings.some(path => pathInside(root, path) || pathInside(realRoot, path))) return true;
      if (linked && !cached && visitInodes(realRoot, linked.dev, inspect)) return true;
    }
    for (const path of databasePrivateFiles(config.indexDatabasePath)) {
      if (spellings.includes(path) || spellings.includes(canonicalPath(path))) return true;
      if (!linked || cached) continue;
      const indexStat = statSync(path, { throwIfNoEntry: false });
      if (indexStat?.dev === linked.dev && inspect(indexStat)) return true;
    }
    if (config.indexDatabasePath === ":memory:") continue;
    for (const parent of new Set([dirname(config.indexDatabasePath), canonicalPath(dirname(config.indexDatabasePath))])) {
      const prefix = indexTempPrefix(config.indexDatabasePath);
      if (spellings.some(path => relative(parent, path).split(sep)[0].startsWith(prefix))) return true;
      if (!linked || cached) continue;
      if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) continue;
      for (const entry of readdirSync(parent)) {
        if (entry.startsWith(prefix) && visitInodes(join(parent, entry), linked.dev, inspect)) return true;
      }
    }
  }
  if (!linked || !collected || !hardLinks) return false;
  hardLinks.set(linked.dev, collected);
  return collected.has(linked.ino);
}
