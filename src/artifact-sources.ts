import { fromMarkdown } from "mdast-util-from-markdown";
import type { Nodes } from "mdast";

export type ArtifactKind = "image" | "markdown" | "text" | "html" | "other";
/** A path-shaped reference found in Markdown: `source` is the mdast value, `path` drops the location suffix. */
export type ArtifactSource = { source: string; path: string; kind: ArtifactKind };

export const artifactListLimit = 32;

const extensionKinds = new Map<string, ArtifactKind>([
  ...["png", "jpg", "jpeg", "gif", "webp", "svg"].map(extension => [extension, "image"] as const),
  ...["md", "markdown"].map(extension => [extension, "markdown"] as const),
  ...["html", "htm"].map(extension => [extension, "html"] as const),
  ...["txt", "log", "json", "jsonl", "csv", "tsv", "yaml", "yml", "toml", "xml", "ini", "diff", "patch",
    "js", "mjs", "cjs", "jsx", "ts", "tsx", "css", "py", "sh", "go", "rs", "java", "sql"]
    .map(extension => [extension, "text"] as const),
]);
const previewKinds = new Set<ArtifactKind>(["image", "markdown", "html"]);
const location = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/u;
const scheme = /^[a-z][a-z\d+.-]*:/iu;
const extension = /\.([a-z\d]{1,10})$/iu;
const control = /[\p{Cc}]/u;

export function artifactKind(path: string): ArtifactKind {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const match = extension.exec(name);
  return match && match.index > 0 ? extensionKinds.get(match[1].toLowerCase()) ?? "other" : "other";
}

// Decode a file URL without node:url so the browser can share this module.
function fileUrlPath(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return; }
  if (url.protocol !== "file:" || (url.host !== "" && url.host !== "localhost") || url.search || url.hash) return;
  if (/%2f/iu.test(url.pathname)) return;
  try { return decodeURIComponent(url.pathname); } catch { return; }
}

function artifactPath(value: string, inline: boolean) {
  if (!value || value.length > 4096 || control.test(value)) return;
  if (/^file:/iu.test(value)) {
    const path = fileUrlPath(value.replace(location, ""));
    return path && !control.test(path) && !path.endsWith("/") ? path : undefined;
  }
  if (scheme.test(value) || value.startsWith("//") || value.includes("\\")) return;
  let path = value.replace(location, "");
  // Link destinations may percent-encode spaces and non-ASCII names.
  if (!inline && path.includes("%")) {
    if (/%2f/iu.test(path)) return;
    try { path = decodeURIComponent(path); } catch { return; }
  }
  if (!path || path.endsWith("/") || control.test(path)) return;
  if (path.startsWith("/") || path.startsWith("~/") || path.startsWith("./") || path.startsWith("../")) return path;
  if (path.includes("/") && artifactKind(path) !== "other") return path;
}

function candidate(source: string, inline: boolean): ArtifactSource | undefined {
  // Inline code is mostly commands and code locations; keep only previewable files without spaces.
  if (inline && /\s/u.test(source)) return;
  const path = artifactPath(source, inline);
  if (!path) return;
  const kind = artifactKind(path);
  if (inline && !previewKinds.has(kind)) return;
  return { source, path, kind };
}

/** Collect link, image, definition and inline-code paths in document order, unique by source. */
export function artifactSources(markdown: string) {
  const found = new Map<string, ArtifactSource>();
  const visit = (node: Nodes) => {
    let item: ArtifactSource | undefined;
    if (node.type === "link" || node.type === "image" || node.type === "definition") item = candidate(node.url, false);
    else if (node.type === "inlineCode") item = candidate(node.value, true);
    if (item && !found.has(item.source)) found.set(item.source, item);
    if ("children" in node) for (const child of node.children) visit(child);
  };
  visit(fromMarkdown(markdown));
  return [...found.values()];
}
