import { statSync } from "node:fs";
import { listMemoryFiles, memoryPath, readMemoryFile } from "./fs-store.ts";
import { clipText, isTopicName, parseTopic } from "./markdown-store.ts";
import { estimateTokens } from "./tokenizer.ts";

export const indexTokenLimit = 2_000;
// Enough for the 30 topics a project may hold, each with a 40-character summary.
const topicReserve = 1_550;
const summaryLimit = 40;
const pointLimit = 80;

export function listTopics(root: string, projectKey: string) {
  const base = `projects/${projectKey}`;
  return listMemoryFiles(root, `${base}/topics`).map(file => `topics/${file}`).filter(isTopicName).map(name => {
    const content = readMemoryFile(root, `${base}/${name}`)?.content ?? "";
    const modified = statSync(memoryPath(root, `${base}/${name}`)).mtime.toISOString();
    const { title, summary, updated } = parseTopic(content);
    return { name, title, summary, updated: updated ?? modified.slice(0, 10), modified };
  }).sort((a, b) => b.updated.localeCompare(a.updated) || b.modified.localeCompare(a.modified) || a.name.localeCompare(b.name));
}

function keyPoints(content: string | undefined) {
  return (content ?? "").split("\n").filter(line => /^(?:##+\s+|[-*]\s+)\S/u.test(line))
    .map(line => /^#/u.test(line) ? `- **${clipText(line.replace(/^#+\s+/u, ""), pointLimit)}**`
      : `- ${clipText(line.replace(/^[-*]\s+/u, ""), pointLimit)}`);
}

function takeLines(lines: string[], budget: number) {
  const taken: string[] = [];
  let used = 0;
  for (const line of lines) {
    const tokens = estimateTokens(line + "\n");
    if (used + tokens > budget) break;
    used += tokens;
    taken.push(line);
  }
  return { taken, used, omitted: lines.length - taken.length };
}

export function buildProjectIndex(root: string, projectKey: string) {
  const base = `projects/${projectKey}`;
  const topics = listTopics(root, projectKey)
    .map(({ name, summary, title }) => `- ${name}：${clipText(summary ?? title ?? "（无摘要）", summaryLimit)}`);
  const points = [["近期主线", "active-threads.md"], ["暗坑与项目约定", "gotchas.md"]].map(([label, name]) =>
    ({ label, name, lines: keyPoints(readMemoryFile(root, `${base}/${name}`)?.content) })).filter(section => section.lines.length);
  if (!topics.length && !points.length) return "";
  const header = "# 项目记忆索引\n";
  // Headings and omission notes also count toward the limit.
  let remaining = indexTokenLimit - estimateTokens(header) - 120;
  const topicCost = topics.reduce((sum, line) => sum + estimateTokens(line + "\n"), 0);
  let pointBudget = remaining - Math.min(topicCost, topicReserve);
  const sections: string[] = [];
  for (const [i, { label, name, lines }] of points.entries()) {
    // The last section can use everything an earlier one left over.
    const { taken, used, omitted } = takeLines(lines, i === points.length - 1 ? pointBudget : Math.floor(pointBudget * 0.6));
    pointBudget -= used;
    remaining -= used;
    sections.push([`## ${label}（${name}）`, ...taken, ...(omitted ? [`- 另有 ${omitted} 条，见 ${name}`] : [])].join("\n"));
  }
  if (topics.length) {
    const { taken, omitted } = takeLines(topics, remaining);
    sections.push(["## 主题", ...taken,
      ...(omitted ? [`另有 ${omitted} 篇主题未列出，可用 memory_search 检索`] : [])].join("\n"));
  }
  return `${header}\n${sections.join("\n\n")}\n`;
}
