import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { browsableProjectFileName, isProjectFileReferencePath } from "../project-file-references.ts";
import { RequestError } from "./request-error.ts";

const resultLimit = 30;
const scanLimit = 2_000;
const scanTimeMs = 500;
type Entry = { path: string; kind: "file" | "directory" };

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
  const entries: Entry[] = [];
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
        if ((!entry.isFile() && !entry.isDirectory()) || !entry.name.toLowerCase().includes(pattern) ||
            !isProjectFileReferencePath(path)) continue;
        entries.push({ path, kind: entry.isDirectory() ? "directory" : "file" });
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
