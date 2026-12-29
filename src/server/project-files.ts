import { lstat, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { browsableProjectFileName, isProjectFileReferencePath } from "../project-file-references.ts";
import { RequestError } from "./request-error.ts";

const resultLimit = 30;
const directoryLimit = 1_000;
const scanLimit = 2_000;
const scanTimeMs = 500;
// Text typed after a mention also reaches the lookup, so an overlong name is only a miss.
const emptyResultCodes = new Set<string | undefined>(["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]);
type Entry = { path: string; kind: "file" | "directory" };

async function scanDirectory(directory: string, prefix: string, fragment: string, accepts: (path: string) => boolean,
  start: number, signal: AbortSignal, rank?: (entry: Entry) => number, limit = resultLimit) {
  const entries: Entry[] = [];
  const handle = await opendir(directory);
  const pattern = fragment.toLowerCase();
  let scanned = 0;
  let exhausted = false;
  try {
    while (scanned < scanLimit && performance.now() - start < scanTimeMs) {
      signal.throwIfAborted();
      const entry = await handle.read();
      if (!entry) { exhausted = true; break; }
      scanned++;
      const path = prefix + entry.name;
      if ((!entry.isFile() && !entry.isDirectory()) || !entry.name.toLowerCase().includes(pattern) || !accepts(path)) continue;
      entries.push({ path, kind: entry.isDirectory() ? "directory" : "file" });
    }
  } finally {
    await handle.close();
  }
  signal.throwIfAborted();
  entries.sort((a, b) => (rank ? rank(a) - rank(b) : 0) || a.path.localeCompare(b.path));
  return { entries: entries.slice(0, limit), truncated: !exhausted || entries.length > limit };
}

export function isWorkstationFileQuery(query: unknown): query is string {
  return process.platform !== "win32" && typeof query === "string" && /^(?:~?\/)/u.test(query);
}

/** Lists names outside the project. The page inserts the chosen absolute path as plain text. */
export async function completeWorkstationFiles(query: string, signal: AbortSignal) {
  const accepts = (path: string) => !/[\\\u0000-\u001f\u007f]/u.test(path) && path.isWellFormed();
  if (query.length > 1024 || !accepts(query)) throw new RequestError(400, "文件路径无效");
  const start = performance.now();
  const path = query.startsWith("~/") ? homedir() + query.slice(1) : query;
  const slash = path.lastIndexOf("/");
  const fragment = path.slice(slash + 1);
  try {
    signal.throwIfAborted();
    const directory = await realpath(path.slice(0, slash + 1));
    if (fragment && fragment !== "." && fragment !== "..") {
      const exact = await realpath(join(directory, fragment)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (exact && accepts(exact)) {
        const info = await stat(exact);
        signal.throwIfAborted();
        if (info.isFile() || info.isDirectory()) {
          return { entries: [{ path: exact, kind: info.isDirectory() ? "directory" : "file" }] satisfies Entry[], truncated: false };
        }
      }
    }
    // Home directories hold enough dotfiles to fill the result limit, so list them last unless asked for.
    const hiddenRank = ({ path }: Entry) => Number(basename(path).startsWith(".") !== fragment.startsWith("."));
    return await scanDirectory(directory, directory === "/" ? "/" : directory + "/", fragment, accepts, start, signal, hiddenRank);
  } catch (error) {
    if (signal.aborted) throw error;
    const { code } = error as NodeJS.ErrnoException;
    if (emptyResultCodes.has(code)) return { entries: [], truncated: false };
    if (code === "EACCES" || code === "EPERM") throw new RequestError(400, "工作机无权访问此目录");
    throw error;
  }
}

/** Resolves a path inside the project that passes through no symbolic link. An empty path is the project itself. */
export async function resolveProjectPath(cwd: string, path: string) {
  if (path && !isProjectFileReferencePath(path)) throw new RequestError(400, "请输入项目内的相对路径");
  const root = await realpath(cwd).catch(() => { throw new RequestError(409, "项目目录不可用"); });
  const target = join(root, path);
  const real = await realpath(target).catch(() => { throw new RequestError(404, "文件或目录已不存在"); });
  if (real !== target) throw new RequestError(403, "不能经过符号链接查看文件");
  return { root, target };
}

/** Lists one directory of the project, directories first. */
export async function listProjectDirectory(directory: string, path: string, signal: AbortSignal) {
  try {
    return await scanDirectory(directory, path ? path + "/" : "", "", isProjectFileReferencePath, performance.now(), signal,
      ({ kind }) => Number(kind === "file"), directoryLimit);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOTDIR") throw new RequestError(400, "这不是目录");
    if (code === "ENOENT") throw new RequestError(404, "文件或目录已不存在");
    if (code === "EACCES" || code === "EPERM") throw new RequestError(400, "无法访问此目录");
    throw error;
  }
}

export async function completeProjectFiles(cwd: string, query: unknown, signal: AbortSignal) {
  if (typeof query !== "string" || query.length > 1024 || /[\\\u0000-\u001f\u007f]/u.test(query)) {
    throw new RequestError(400, "请输入项目内的相对路径");
  }
  const parts = query.replace(/^\.\//u, "").split("/");
  const fragment = parts.pop()!;
  if (query.startsWith("/") || /^[a-z]:/iu.test(query) || fragment === "." || fragment === ".." ||
      parts.some(part => !browsableProjectFileName(part))) {
    throw new RequestError(400, "请输入项目内的相对路径");
  }
  const start = performance.now();
  const prefix = parts.length === 0 ? "" : `${parts.join("/")}/`;
  try {
    signal.throwIfAborted();
    const root = await realpath(cwd);
    const directory = join(root, ...parts);
    if (await realpath(directory) !== directory) throw new RequestError(400, "目录须在项目内且不能经过符号链接");
    if (fragment && isProjectFileReferencePath(prefix + fragment)) {
      const candidate = join(directory, fragment);
      const exact = await lstat(candidate, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (exact?.isFile() || exact?.isDirectory()) {
        const canonical = await realpath(candidate);
        const path = prefix + basename(canonical);
        if (dirname(canonical) !== directory || !isProjectFileReferencePath(path)) {
          throw new RequestError(400, "项目文件已变更，请重新选择");
        }
        const verifyPaths = canonical === candidate ? [candidate] : [candidate, canonical];
        const current = await Promise.all(verifyPaths.map(path => lstat(path, { bigint: true })));
        if (current.some(item => item.isSymbolicLink() || item.dev !== exact.dev || item.ino !== exact.ino ||
          item.birthtimeNs !== exact.birthtimeNs) || await realpath(directory) !== directory) {
          throw new RequestError(400, "项目文件或目录已变更，请重新选择");
        }
        signal.throwIfAborted();
        return { entries: [{ path, kind: exact.isDirectory() ? "directory" : "file" }], truncated: false };
      }
    }

    signal.throwIfAborted();
    const result = await scanDirectory(directory, prefix, fragment, isProjectFileReferencePath, start, signal);
    if (await realpath(directory) !== directory) throw new RequestError(400, "目录已变更，请重新选择");
    return result;
  } catch (error) {
    if (signal.aborted || error instanceof RequestError) throw error;
    const { code } = error as NodeJS.ErrnoException;
    if (emptyResultCodes.has(code)) return { entries: [], truncated: false };
    if (code === "EACCES" || code === "EPERM") throw new RequestError(400, "无法访问项目目录");
    throw error;
  }
}
