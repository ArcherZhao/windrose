import type { Stats } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function inside(root: string, filename: string) {
  const subpath = relative(root, filename);
  return subpath !== ".." && !subpath.startsWith(".." + sep) && !isAbsolute(subpath);
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function optional<T>(read: Promise<T>) {
  return read.catch((error): undefined => {
    if (!missing(error)) throw error;
  });
}

const sameFile = (a: Stats | undefined, b: Stats) => a?.dev === b.dev && a.ino === b.ino;

async function hasHardLink(dir: string, candidate: Stats): Promise<boolean> {
  for (const name of await optional(readdir(dir)) ?? []) {
    const path = join(dir, name);
    const entry = await optional(lstat(path));
    if (sameFile(entry, candidate)) return true;
    if (entry?.isDirectory() && entry.dev === candidate.dev && await hasHardLink(path, candidate)) return true;
  }
  return false;
}

export async function isRemotePrivateFile(filename: string, directory: string | undefined, files: string[], info?: Stats) {
  const path = resolve(filename);
  if (directory && inside(directory, path) || files.includes(path)) return true;
  if (!directory && !files.length) return false;
  const candidate = info ?? await optional(stat(path));
  if (!candidate) return false;
  for (const file of files) {
    if (sameFile(await optional(stat(file)), candidate)) return true;
  }
  if (!directory) return false;
  const protectedRoot = await optional(realpath(directory));
  if (!protectedRoot) return false;
  const canonical = await optional(realpath(path));
  if (!canonical) return false;
  if (inside(protectedRoot, canonical)) return true;
  const root = await optional(stat(protectedRoot));
  if (!root?.isDirectory()) return false;
  for (let ancestor = dirname(canonical); ; ancestor = dirname(ancestor)) {
    // macOS volumes can have case-insensitive aliases for a private directory.
    if (sameFile(await optional(stat(ancestor)), root)) return true;
    if (dirname(ancestor) === ancestor) break;
  }
  return candidate.nlink > 1 && candidate.dev === root.dev && await hasHardLink(protectedRoot, candidate);
}
