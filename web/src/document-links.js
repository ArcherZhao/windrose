const markdownFile = /\.(?:md|markdown)$/iu;

export function isMarkdownPath(path) {
  return markdownFile.test(path);
}

function decode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/** GitHub's heading id: lower case, punctuation removed, spaces as hyphens. */
export function headingSlug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "").replace(/ /g, "-");
}

/**
 * Resolves a link in the project document `from`; null for a document outside the project.
 * Returns null for an external address, { path, hash } for a readable document
 * and { unavailable } with the full path for anything else.
 */
export function resolveDocumentLink(from, href) {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(href)) return null;
  const mark = href.indexOf("#");
  const hash = mark < 0 ? "" : decode(href.slice(mark + 1));
  const target = decode((mark < 0 ? href : href.slice(0, mark)).replace(/\?.*$/u, ""));
  if (!target) return { path: from, hash };
  if (from === null) return { unavailable: target };
  // Like GitHub, a leading slash means the top of the project.
  const parts = target.startsWith("/") ? [] : from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (!part || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (!parts.length) return { unavailable: target };
    else parts.pop();
  }
  const path = parts.join("/");
  return markdownFile.test(path) ? { path, hash } : { unavailable: path || target };
}

/** Shows front matter as a code block. Markdown would turn it into a rule and a heading. */
export function readableMarkdown(text) {
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(text);
  return match ? `~~~~yaml\n${match[1]}\n~~~~\n\n${text.slice(match[0].length)}` : text;
}

function textOf(node) {
  return node.type === "text" ? node.value : (node.children ?? []).map(textOf).join("");
}

/** Rehype plugin: gives headings ids and marks project links, before unsafe addresses are blocked. */
export function documentAnchors({ prefix, from }) {
  return tree => {
    const seen = new Map();
    (function visit(node) {
      const { properties } = node;
      if (/^h[1-6]$/u.test(node.tagName ?? "") && !String(properties.id ?? "").includes("footnote-label")) {
        const slug = headingSlug(textOf(node));
        const count = seen.get(slug) ?? 0;
        seen.set(slug, count + 1);
        properties.id = prefix + (count ? `${slug}-${count}` : slug);
      }
      if (node.tagName === "a" && typeof properties.href === "string" && properties.dataFootnoteRef == null &&
          properties.dataFootnoteBackref == null) {
        const link = resolveDocumentLink(from, properties.href);
        if (link) {
          properties.dataDocumentLink = JSON.stringify(link);
          properties.href = "#";
        }
      }
      for (const child of node.children ?? []) visit(child);
    })(tree);
  };
}
