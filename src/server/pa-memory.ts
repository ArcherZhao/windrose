import { isTopicName, normalizeTopic, observedLineLimit, parseTopic, topicLimit } from "../memory/markdown-store.ts";
import type { MemoryService } from "../memory/service.ts";
import type { MemoryProject } from "../memory/types.ts";
import { RequestError } from "./request-error.ts";

type Args = Record<string, unknown>;
const observedName = "observed-preferences.md";
const threadsName = "active-threads.md";
const gotchasName = "gotchas.md";
const conventions = "## 项目约定";
const headings: Record<string, string> = {
  [observedName]: "# 观察到的偏好", [threadsName]: "# 近期主线", [gotchasName]: "# 暗坑与项目约定",
};

/** `projects` contains only those the current turn may read. */
export function paMemoryContext(memory: MemoryService, projects: MemoryProject[]) {
  const read = (name: string, project?: MemoryProject) => {
    try { return memory.readNamed(name, project)?.content.trim() || undefined; } catch (error) {
      // An unverified project has no readable memory, which must not stop the conversation.
      if (error instanceof RequestError) return;
      throw error;
    }
  };
  return {
    userRules: read("USER.md"), observedPreferences: read(observedName),
    projects: projects.flatMap(project => {
      const index = read("INDEX.md", project);
      return index ? [{ projectId: project.id, index, activeThreads: read(threadsName, project) }] : [];
    }),
  };
}

function readPage(memory: MemoryService, args: Args, project: MemoryProject | undefined, pageChars: number) {
  const name = String(args.path);
  const file = memory.readNamed(name, project);
  if (!file) return { found: false };
  const cursor = String(args.cursor ?? "0");
  const start = Number(cursor);
  const { content } = file;
  if (!/^\d+$/.test(cursor) || start > content.length || /[\uDC00-\uDFFF]/.test(content[start] ?? "")) {
    return { found: false, reason: "cursor 无效，请使用上次返回的 nextCursor" };
  }
  let end = Math.min(start + pageChars, content.length);
  if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])) end--;
  return { reference: `memory:${project?.id ?? "global"}/${name}`, section: name, text: content.slice(start, end),
    cursor, nextCursor: end < content.length ? String(end) : undefined };
}

function addLine(name: string, content: string, line: string) {
  const text = content.trim() || headings[name];
  if (name !== gotchasName) return `${text}${content.trim() ? "\n" : "\n\n"}${line}\n`;
  const lines = text.split("\n");
  const start = lines.findIndex(item => item.trim() === conventions);
  if (start < 0) return `${text}\n\n${conventions}\n\n${line}\n`;
  let end = lines.findIndex((item, i) => i > start && /^##?\s/u.test(item));
  if (end < 0) end = lines.length;
  while (!lines[end - 1].trim()) end--;
  lines.splice(end, 0, ...(end === start + 1 ? ["", line] : [line]));
  return `${lines.join("\n")}\n`;
}

/** Removes the one entry that matches, together with its indented continuation lines. */
function removeLine(content: string, wanted: string) {
  const lines = content.split("\n");
  const entry = (line: string) => line.replace(/^\s*[-*]\s+/u, "").trim();
  const matches = lines.flatMap((line, i) => /^\s*[#>]/u.test(line) || !line.includes(wanted) ? [] : [i]);
  const exact = matches.filter(i => entry(lines[i]) === wanted);
  const [start] = exact.length ? exact : matches;
  if (start === undefined || (!exact.length && matches.length > 1)) return { candidates: matches.slice(0, 5).map(i => entry(lines[i])) };
  const indent = /^\s*/u.exec(lines[start])![0].length;
  let end = start + 1;
  while (end < lines.length && lines[end].trim() && /^\s*/u.exec(lines[end])![0].length > indent) end++;
  lines.splice(start, end - start);
  return { content: `${lines.join("\n").trim()}\n` };
}

function note(memory: MemoryService, args: Args, project: MemoryProject | undefined) {
  const preference = args.scope === "preference";
  const name = preference ? observedName : String(args.target ?? gotchasName);
  if (!preference && !project) return { saved: false, reason: "请提供已授权项目的 projectId" };
  if (!preference && name !== threadsName && name !== gotchasName && !isTopicName(name)) {
    return { saved: false, reason: "target 只能是 gotchas.md、active-threads.md 或 topics/<slug>.md。USER.md 只能由用户本人编辑" };
  }
  const scope = preference ? undefined : project;
  const file = memory.readNamed(name, scope);
  const before = file?.content ?? "";
  const text = String(args.content).replace(/\s+/gu, " ").replace(/^[-*]\s+/u, "").trim();
  const date = new Date().toISOString().slice(0, 10);
  let content: string;
  if (args.action === "forget") {
    const removed = removeLine(before, text);
    if (removed.content === undefined) {
      return { saved: false, candidates: removed.candidates,
        reason: removed.candidates.length ? "有多条匹配，请传入要删除条目的完整原文" : "没有匹配条目，请先用 memoryRead 核对原文" };
    }
    content = removed.content;
  } else {
    // An interrupted turn is replayed, so the same note must not be added twice.
    if (before.includes(text)) return { saved: true, path: name, unchanged: true };
    if (preference && before.split("\n").filter(line => line.trim()).length >= observedLineLimit) {
      return { saved: false, reason: `全局偏好已达 ${observedLineLimit} 行上限，请用户先整理` };
    }
    if (isTopicName(name)) {
      if (!file && memory.files(project).files.filter(item => isTopicName(item.name)).length >= topicLimit) {
        return { saved: false, reason: `主题已达 ${topicLimit} 篇上限，请写入已有主题` };
      }
      content = normalizeTopic(`${before.trim()}\n- ${text}`, parseTopic(before).title ?? name.slice("topics/".length, -3), date);
    } else {
      content = addLine(name, before, `- ${text}（${preference ? "用户明确要求，最近 " : ""}${date}）`);
    }
  }
  const { changeId } = memory.saveFile({ path: memory.pathFor(name, scope), content, expectedEtag: file?.etag ?? null, actor: "pa",
    summary: `${args.action === "forget" ? "忘记" : "记住"}：${[...text].slice(0, 80).join("")}` }, scope);
  return { saved: true, path: name, changeId };
}

/** Recoverable problems are returned to the model instead of ending the conversation turn. */
export function runPaMemoryTool(memory: MemoryService, name: string, args: Args, options: {
  projects: MemoryProject[]; pageChars: number;
}): Record<string, unknown> {
  const failed = name === "memoryNote" ? { saved: false } : { found: false };
  const project = options.projects.find(item => item.id === args.projectId);
  if (args.projectId !== undefined && !project) return { ...failed, reason: "该项目不在本次授权的记忆范围内" };
  try {
    if (name === "memoryRead") return readPage(memory, args, project, options.pageChars);
    if (name === "memoryNote") return note(memory, args, project);
    return { hits: memory.search(String(args.query), project ? [project] : options.projects) };
  } catch (error) {
    if (error instanceof RequestError) return { ...failed, reason: error.message };
    throw error;
  }
}
