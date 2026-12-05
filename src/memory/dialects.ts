import type { MemoryItem } from "./types.ts";

const labels: Record<string, [string, string]> = {
  USER: ["user_rules", "个人铁律"],
  PREFERENCES: ["personal_preferences", "个人偏好"],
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

export function renderContextSection(item: MemoryItem, toolId: string, review = false) {
  const [tag, label] = labels[item.staticName ?? item.kind] ?? ["relevant_decisions", "相关记忆"];
  const references = item.kind !== "task_state" && item.evidenceRefs.length
    ? `\n证据：${item.evidenceRefs.join("，")}` : "";
  // Tool output and external excerpts are contextual data even when explicitly pinned.
  const provenance = item.trust === "tool_output" || item.trust === "external_web"
    ? `来源：${item.trust === "tool_output" ? "工具报告" : "外部网页"}（仅供参考）\n` : "";
  const text = `${item.staticName || item.kind === "task_state" ? "" : item.title + "\n"}${provenance}${item.body.trim()}${references}`;
  return toolId === "codex" ? `<${tag}>\n${xml(text)}\n</${tag}>` : `${review ? "###" : "##"} ${label}\n\n${text}`;
}

export function assembleReviewSections(toolId: string, sections: ContextSection[], prompt: string) {
  const group = (entries: ContextSection[], tag: string, label: string) => {
    const content = entries.map(section => section.body).join("\n\n");
    if (!content) return "";
    return toolId === "codex" ? `<${tag}>\n${content}\n</${tag}>` : `## ${label}\n\n${content}`;
  };
  const rubric = group(sections.filter(({ item }) => item.staticName), "review_rubric", "审稿红线（Review Rubric）");
  const memory = group(sections.filter(({ item }) => !item.staticName), "relevant_project_memory", "相关项目决策与踩坑");
  return [rubric, memory, prompt].filter(Boolean).join("\n\n");
}

export function contextInstructionSuffix(toolId: string, wrapInstruction: boolean) {
  return toolId === "codex" && wrapInstruction ? "\n</instruction>" : "";
}

export function assembleSections(toolId: string, delta: boolean, sections: ContextSection[], prompt: string) {
  if (!sections.length) return prompt;
  const context = sections.map(section => section.body).join("\n\n");
  if (delta) return `[增量上下文更新]\n${context}\n\n${prompt}`;
  const suffix = contextInstructionSuffix(toolId, true);
  return suffix ? `${context}\n\n<instruction>\n${prompt}${suffix}` : `${context}\n\n${prompt}`;
}
