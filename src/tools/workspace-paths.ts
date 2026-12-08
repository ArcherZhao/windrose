import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";

const workspaceMarker = "@workspace/";
const workspaceLabelPrefix = /^@workspace\/[^/]+-[a-f0-9]{12}\//u;

export function workspacePathPrefix(root: string) {
  const name = basename(root).replace(/[\p{Cc}\\]/gu, "_");
  const id = createHash("sha256").update(root).digest("hex").slice(0, 12);
  return `${workspaceMarker}${name}-${id}/`;
}

export function workspacePathLabel(root: string, relativePath: string, primaryRoot: string) {
  if (root !== primaryRoot) return workspacePathPrefix(root) + relativePath;
  return workspaceLabelPrefix.test(relativePath) ? "./" + relativePath : relativePath;
}

export function workspaceFileLocation(filename: string, roots: ReadonlySet<string>) {
  // Nested roots use the closest configured directory, independent of list order.
  for (let root = filename; ; root = dirname(root)) {
    if (roots.has(root)) {
      const path = relative(root, filename);
      return path ? { root, relativePath: path.split(sep).join("/") } : undefined;
    }
    if (root === dirname(root)) return;
  }
}

export function workspacePathLocation(primaryRoot: string, additionalDirectories: readonly string[], value: string) {
  const labelPrefix = workspaceLabelPrefix.exec(value)?.[0];
  if (labelPrefix) {
    const root = additionalDirectories.find(directory => workspacePathPrefix(directory) === labelPrefix);
    if (!root) return;
    const path = relative(root, resolve(root, value.slice(labelPrefix.length)));
    if (path && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)) {
      return { root, relativePath: path.split(sep).join("/") };
    }
    return;
  }
  const roots = new Set([primaryRoot, ...additionalDirectories]);
  return workspaceFileLocation(resolve(primaryRoot, value), roots);
}
