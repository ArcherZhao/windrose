export type SectionKind = "user" | "observed" | "index" | "gotchas" | "repo_agents" | "task_state";
export type ContextSection = { kind: SectionKind; body: string };

const labels: Record<SectionKind, [string, string]> = {
  user: ["user_rules", "个人铁律"],
  observed: ["observed_preferences", "观察到的协作偏好"],
  index: ["project_memory_index", "项目记忆索引"],
  gotchas: ["project_gotchas", "项目暗坑与约定"],
  repo_agents: ["repo_agents", "代码仓 AGENTS.md"],
  task_state: ["task_state", "近期任务状态"],
};

export const generatedNotice = "（后台归纳，仅供参考，以用户指令和 USER.md 为准）";
export const memoryToolsHint = "如需了解索引中某主题的详细背景或检索更多项目记忆，可调用 windrose-memory MCP 的 memory_read / memory_search。";
const generated = new Set<SectionKind>(["observed", "index", "gotchas"]);

function xml(text: string) {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderContextSection(kind: SectionKind, content: string, toolId: string, review = false) {
  const [tag, label] = labels[kind];
  const provenance = generated.has(kind) ? `${generatedNotice}\n` : kind === "task_state" ? "来源：工具报告（仅供参考）\n" : "";
  const text = provenance + content.trim();
  return toolId === "codex" ? `<${tag}>\n${xml(text)}\n</${tag}>` : `${review ? "###" : "##"} ${label}\n\n${text}`;
}

export function assembleReviewSections(toolId: string, sections: ContextSection[], prompt: string) {
  if (!sections.length) return prompt;
  const content = sections.map(section => section.body).join("\n\n");
  const rubric = toolId === "codex" ? `<review_rubric>\n${content}\n</review_rubric>` : `## 审稿红线（Review Rubric）\n\n${content}`;
  return `${rubric}\n\n${prompt}`;
}

export function contextInstructionSuffix(toolId: string, wrapInstruction: boolean) {
  return toolId === "codex" && wrapInstruction ? "\n</instruction>" : "";
}

export function assembleSections(toolId: string, delta: boolean, sections: ContextSection[], prompt: string) {
  if (!sections.length) return prompt;
  const context = sections.map(section => section.body).join("\n\n");
  if (delta) return `[增量上下文更新：以下版本取代本会话此前挂载的同名内容]\n${context}\n\n${prompt}`;
  const suffix = contextInstructionSuffix(toolId, true);
  return suffix ? `${context}\n\n<instruction>\n${prompt}${suffix}` : `${context}\n\n${prompt}`;
}
