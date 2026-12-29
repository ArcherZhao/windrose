import { readMemoryFile } from "./fs-store.ts";
import { listTopics } from "./index-builder.ts";
import { clipText, memoryPathForName } from "./markdown-store.ts";
import { cjkTerms, codeTerms } from "./tokenizer.ts";

export type MemoryDocument = { path: string; content: string };
export type MemoryHit = { path: string; title: string; snippet: string };

export function readMemoryDocuments(root: string, projectKey?: string, includeSystem = true): MemoryDocument[] {
  const names = [...(includeSystem ? ["USER.md", "observed-preferences.md"] : []),
    ...(projectKey ? ["active-threads.md", "gotchas.md", ...listTopics(root, projectKey).map(topic => topic.name)] : [])];
  return names.flatMap(path => {
    const content = readMemoryFile(root, memoryPathForName(path, projectKey)!)?.content;
    return content?.trim() ? [{ path, content }] : [];
  });
}

function terms(text: string) {
  return new Set([...codeTerms(text), ...cjkTerms(text)].filter(term => [...term].length > 1));
}

export function searchMemory<T extends MemoryDocument>(documents: T[], query: string, limit = 5): (T & MemoryHit)[] {
  const wanted = [...terms(query)];
  if (!wanted.length) return [];
  const count = (text: string) => {
    const present = terms(text);
    return wanted.filter(term => present.has(term)).length;
  };
  return documents.flatMap(document => {
    const title = /^#\s+(.+?)\s*$/mu.exec(document.content)?.[1] ?? document.path;
    const score = count(document.content) + 2 * count(`${title} ${document.path}`);
    if (!score) return [];
    let best = { hits: 0, line: "" };
    for (const line of document.content.split("\n")) {
      const hits = count(line);
      if (hits > best.hits) best = { hits, line: line.trim() };
    }
    return [{ score, hit: { ...document, title, snippet: clipText(best.line || title, 300) } }];
  }).sort((a, b) => b.score - a.score || a.hit.path.localeCompare(b.hit.path)).slice(0, limit).map(({ hit }) => hit);
}
