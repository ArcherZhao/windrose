import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { RequestError } from "./request-error.ts";

const ignored = new Set([".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage", ".next", ".venv"]);
const resultLimit = 30;
const scanLimit = 2_000;
const scanTimeMs = 500;
type Entry = { path: string; kind: "file" | "directory" };

function allowedName(name: string) {
  return name !== "." && name !== ".." && !ignored.has(name.toLowerCase()) && !/[\\\u0000-\u001f\u007f]/u.test(name);
}

export async function completeProjectFiles(cwd: string, query: unknown, signal: AbortSignal) {
  if (typeof query !== "string" || query.length > 1024 || /[\\\u0000-\u001f\u007f]/u.test(query)) {
    throw new RequestError(400, "请输入项目内的相对路径");
  }
  const parts = query.replace(/^\.\//u, "").split("/");
  const fragment = parts.pop()!;
  if (query.startsWith("/") || /^[a-z]:/iu.test(query) || fragment === "." || fragment === ".." ||
      parts.some(part => !part || !allowedName(part))) {
    throw new RequestError(400, "请输入项目内的相对路径");
  }
  const start = performance.now();
  const entries: Entry[] = [];
  const prefix = parts.length === 0 ? "" : `${parts.join("/")}/`;
  try {
    signal.throwIfAborted();
    const root = await realpath(cwd);
    const directory = join(root, ...parts);
    if (await realpath(directory) !== directory) throw new RequestError(400, "目录须在项目内且不能经过符号链接");
    if (fragment && allowedName(fragment)) {
      const exact = await lstat(join(directory, fragment)).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (exact?.isFile() || exact?.isDirectory()) {
        signal.throwIfAborted();
        if (await realpath(directory) !== directory) throw new RequestError(400, "目录已变更，请重新选择");
        return { entries: [{ path: prefix + fragment, kind: exact.isDirectory() ? "directory" : "file" }], truncated: false };
      }
    }

    signal.throwIfAborted();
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
        if ((!entry.isFile() && !entry.isDirectory()) || !allowedName(entry.name) ||
            !entry.name.toLowerCase().includes(pattern)) continue;
        entries.push({ path: prefix + entry.name, kind: entry.isDirectory() ? "directory" : "file" });
      }
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    if (await realpath(directory) !== directory) throw new RequestError(400, "目录已变更，请重新选择");
    entries.sort((a, b) => a.path.localeCompare(b.path));
    return { entries: entries.slice(0, resultLimit), truncated: !exhausted || entries.length > resultLimit };
  } catch (error) {
    if (signal.aborted || error instanceof RequestError) throw error;
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return { entries: [], truncated: false };
    if (code === "EACCES" || code === "EPERM") throw new RequestError(400, "无法访问项目目录");
    throw error;
  }
}
