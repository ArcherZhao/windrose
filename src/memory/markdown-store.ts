import { isProjectKey } from "./project-key.ts";

export const userRulesPath = "system/USER.md";
export const observedPreferencesPath = "system/observed-preferences.md";
export const topicLimit = 30;
export const observedLineLimit = 40;

export type MemoryFileKind = "user" | "observed" | "index" | "threads" | "gotchas" | "topic";
export type MemoryLocation = { kind: MemoryFileKind; name: string; projectKey?: string };

const projectFiles: Record<string, MemoryFileKind> = {
  "INDEX.md": "index", "active-threads.md": "threads", "gotchas.md": "gotchas",
};
const topicFile = /^topics\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\.md$/u;

export function isTopicName(name: string) {
  return topicFile.test(name);
}

/** Names are what readers and models see: files under system/ or the current project, without the project key. */
export function memoryLocation(path: string): MemoryLocation | undefined {
  if (path === userRulesPath) return { kind: "user", name: "USER.md" };
  if (path === observedPreferencesPath) return { kind: "observed", name: "observed-preferences.md" };
  const [, projectKey, name] = /^projects\/([^/]+)\/(.+)$/u.exec(path) ?? [];
  if (!projectKey || !isProjectKey(projectKey)) return;
  if (Object.hasOwn(projectFiles, name)) return { kind: projectFiles[name], name, projectKey };
  if (isTopicName(name)) return { kind: "topic", name, projectKey };
}

export function memoryPathForName(name: string, projectKey?: string) {
  const path = name === "USER.md" || name === "observed-preferences.md" ? `system/${name}` :
    projectKey ? `projects/${projectKey}/${name}` : undefined;
  return path && memoryLocation(path) ? path : undefined;
}

const summaryLine = /^>\s*摘要[：:]\s*(.*?)\s*(?:（更新[：:]\s*(\d{4}-\d{2}-\d{2})\s*）)?\s*$/mu;

export function parseTopic(content: string) {
  const [, summary, updated] = summaryLine.exec(content) ?? [];
  return { title: /^#\s+(.+?)\s*$/mu.exec(content)?.[1], summary: summary || undefined, updated };
}

/** The index depends on these two header lines, so generated topics always get them. */
export function normalizeTopic(content: string, fallbackTitle: string, date: string) {
  const { title, summary } = parseTopic(content);
  const body = content.replace(/^#\s+.+$/mu, "").replace(summaryLine, "").trim();
  const text = summary ?? body.split("\n").map(line => line.replace(/^[#>\-*\s]+/u, "").trim()).find(Boolean) ?? "";
  return `# ${title ?? fallbackTitle}\n> 摘要：${clipText(text, 40)}（更新：${date}）\n\n${body}\n`;
}

export function clipText(text: string, limit: number) {
  const chars = [...text];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text;
}

export function evidenceAssignmentRef(workstationUuid: string, taskId: string, assignmentId: string) {
  return `wr://${workstationUuid}/task/${encodeURIComponent(taskId)}/assignment/${encodeURIComponent(assignmentId)}`;
}

export const userRulesTemplate = `# 个人铁律

<!-- 每次派发和审稿都会带上本文件。只有你能修改它，后台整编和个人助理不会写入。例如：
- 拒绝过度设计：不为极小概率的故障加状态机或兼容层。
- 改动保持最小，先复用现有代码。
-->
`;
