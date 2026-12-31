import { filterPrivateEnvironment } from "../tools/tool-environment.ts";
import { createHash } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, statSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathInside, type EffectiveMemoryConfig } from "./config.ts";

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

function gitInvocation(root: string, args: string[], maxBuffer: number, ceiling?: string) {
  const environment = Object.fromEntries(Object.entries(filterPrivateEnvironment()).filter(([key]) => !key.startsWith("GIT_")));
  const command = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "core.untrackedCache=false", "-c", "core.preloadIndex=false", "-C", root, ...args];
  return { command, options: {
    env: { ...environment, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1",
      ...(ceiling ? { GIT_CEILING_DIRECTORIES: ceiling } : {}) },
    timeout: 3_000, maxBuffer, windowsHide: true,
  } };
}

const outputLimit = 1024 * 1024;
const memoryGitPaths = ["--", "system/", "projects/"];

export type GitResult = { status: number | null; stdout: string; stderr: string; error?: Error };

/** `ceiling` stops repository discovery below that directory. */
export function readGit(root: string, args: string[], ceiling?: string): GitResult {
  const { command, options } = gitInvocation(root, args, outputLimit, ceiling);
  return spawnSync("git", command, { ...options, encoding: "utf8" });
}

export function readGitAsync(root: string, args: string[], ceiling?: string): Promise<GitResult> {
  const { command, options } = gitInvocation(root, args, outputLimit, ceiling);
  return new Promise(resolve => execFile("git", command, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
    // A numeric code is Git's own exit status. Timeouts, signals and spawn failures stay errors.
    const exited = typeof error?.code === "number";
    resolve({ status: error ? exited ? Number(error.code) : null : 0, stdout, stderr, ...(error && !exited ? { error } : {}) });
  }));
}

/** Read-only status for a memory root the user keeps in Git. Windrose never commits to it. */
export async function readMemoryGit(root: string) {
  const worktree = await readGitAsync(root, ["rev-parse", "--show-toplevel"]);
  if (worktree.status !== 0 || worktree.error || canonicalPath(worktree.stdout.replace(/\r?\n$/u, "")) !== memoryRootPath(root)) {
    return { available: false, status: "", log: "" };
  }
  const output = async (args: string[]) => {
    const result = await readGitAsync(root, [...args, ...memoryGitPaths]);
    return result.status === 0 && !result.error ? result.stdout.trimEnd() : "";
  };
  // Commit subjects are free text and may quote unrelated work.
  return { available: true, status: await output(["status", "--short", "--untracked-files=all"]),
    log: await output(["log", "-n", "20", "--format=%h %as"]) };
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
  }
  if (!linked || !collected || !hardLinks) return false;
  hardLinks.set(linked.dev, collected);
  return collected.has(linked.ino);
}
