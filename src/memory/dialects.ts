import type { MemoryItem } from "./types.ts";

const labels: Record<string, [string, string]> = {
  USER: ["user_rules", "个人铁律"],
  CONVENTIONS: ["project_conventions", "项目公约"],
  REPO_AGENTS: ["repo_agents", "代码仓 AGENTS.md"],
  GLOSSARY: ["glossary", "个人术语"],
  task_state: ["task_state", "近期任务状态"],
  skill: ["active_skills", "匹配技能"],
  intention: ["active_intentions", "前瞻意图"],
};

export type ContextSection = { item: MemoryItem; body: string };

function xml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderContextSection(item: MemoryItem, toolId: string) {
  const [tag, label] = labels[item.staticName ?? item.kind] ?? ["relevant_decisions", "相关记忆"];
  const references = item.kind !== "task_state" && item.evidenceRefs.length
    ? `\n证据：${item.evidenceRefs.join("，")}` : "";
  // Tool output and external excerpts are contextual data even when explicitly pinned.
  const provenance = item.trust === "tool_output" || item.trust === "external_web"
    ? `来源：${item.trust === "tool_output" ? "工具报告" : "外部网页"}（仅供参考）\n` : "";
  const text = `${item.staticName || item.kind === "task_state" ? "" : item.title + "\n"}${provenance}${item.body.trim()}${references}`;
  return toolId === "codex" ? `<${tag}>\n${xml(text)}\n</${tag}>` : `## ${label}\n\n${text}`;
}

export function assembleSections(toolId: string, delta: boolean, sections: ContextSection[], prompt: string) {
  if (!sections.length) return prompt;
  const context = sections.map(section => section.body).join("\n\n");
  if (delta) return `[增量上下文更新]\n${context}\n\n${prompt}`;
  return toolId === "codex" ? `${context}\n\n<instruction>\n${prompt}\n</instruction>` : `${context}\n\n${prompt}`;
}
