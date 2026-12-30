import type { Tool } from "@earendil-works/pi-ai";

const text = (maxLength = 256) => ({ type: "string", minLength: 1, maxLength });
const choice = (values: string[]) => ({ type: "string", enum: values });
const page = { cursor: text(1024), limit: { type: "integer", minimum: 1, maximum: 30 } };
const filters = { projectId: text(), tool: text(), state: text(), from: text(), to: text() };

export type PaMemoryAccess = "read" | "write";
type Field = { type: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; enum?: string[] };
const definitions: Record<string, {
  description: string; properties: Record<string, Field>; required?: string[]; proposal?: boolean;
  /** Needs memory access of at least this level. */
  memory?: PaMemoryAccess;
}> = {
  listTargets: { description: "分页列出可派发的目标", properties: page },
  listTasks: { description: "按最近活动分页列出任务，from 和 to 接受 ISO 时间或工作机本地日期", properties: { ...filters, ...page } },
  taskStats: { description: "统计任务数与派发数。from 和 to 接受 ISO 时间或工作机本地日期", properties: { ...filters, ...page, groupBy: choice(["project", "tool", "state", "date"]) } },
  searchTasks: { description: "搜索任务标题、指令与答复，含归档任务", properties: { ...filters, ...page, query: text() }, required: ["query"] },
  readTask: { description: "分页读取任务及其各轮", properties: { ...page, taskId: text() }, required: ["taskId"] },
  readTurn: { description: "分页读取一轮的指令、答复、后台补充或错误", properties: { cursor: text(1024), taskId: text(), assignmentId: text(), section: choice(["instruction", "result", "supplement", "error"]) }, required: ["taskId", "assignmentId"] },
  memoryRead: {
    description: "读取一篇长期记忆，可并发读取多篇。path 为 USER.md、observed-preferences.md，或项目的 INDEX.md、active-threads.md、gotchas.md、topics/<slug>.md（须同时提供 projectId）。内容未完时用 nextCursor 续读",
    properties: { projectId: text(), path: text(), cursor: text(32) }, required: ["path"], memory: "read",
  },
  memorySearch: {
    description: "按关键词检索全局记忆和项目记忆，不填 projectId 时检索全部项目",
    properties: { query: text(), projectId: text() }, required: ["query"], memory: "read",
  },
  memoryNote: {
    description: "仅在用户明确要求记住或忘掉某事时使用。scope=preference 是跨项目通用的习惯；scope=project 须提供 projectId，target 默认 gotchas.md（项目约定），也可为 active-threads.md 或 topics/<slug>.md。用户未说明范围且只涉及当前项目时用 project。forget 时 content 为要删除条目的原文",
    properties: { scope: choice(["preference", "project"]), action: choice(["remember", "forget"]), content: text(1000),
      projectId: text(), target: text() },
    required: ["scope", "action", "content"], memory: "write",
  },
  proposeDispatch: {
    description: "拟议新建派发，仅保存待用户确认的草稿",
    properties: {
      kind: choice(["project", "assistant"]), projectId: text(), tool: text(), instruction: text(8192),
      mode: text(), strictReadOnly: { type: "boolean" },
    },
    required: ["kind", "projectId", "tool", "instruction"], proposal: true,
  },

};

export function isPaMemoryTool(name: string): boolean {
  return Object.hasOwn(definitions, name) && definitions[name].memory !== undefined;
}

function available(name: string, access?: PaMemoryAccess): boolean {
  const { memory } = definitions[name];
  return !memory || memory === access || access === "write";
}

export function isPaProposal(name: string): boolean {
  return Object.hasOwn(definitions, name) && definitions[name].proposal === true;
}

/** Validate raw JSON without the library's optional schema coercions. */
export function validatePaToolArgs(name: string, args: unknown, access?: PaMemoryAccess): Record<string, unknown> {
  if (!Object.hasOwn(definitions, name) || !available(name, access)) throw new Error("PA 工具名不在允许列表");
  const definition = definitions[name];
  const invalid = () => new Error("PA 工具参数无效");
  if (!args || typeof args !== "object" || Array.isArray(args)) throw invalid();
  const record = args as Record<string, unknown>;
  if (definition.required?.some(key => !Object.hasOwn(record, key))) throw invalid();
  for (const [key, value] of Object.entries(record)) {
    if (!Object.hasOwn(definition.properties, key)) throw invalid();
    const field = definition.properties[key];
    if (field.type === "string") {
      if (typeof value !== "string" || !value.trim() || value.length > (field.maxLength ?? 256)
        || (field.enum && !field.enum.includes(value))) throw invalid();
    } else if (field.type === "integer") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < field.minimum! || value > field.maximum!) throw invalid();
    } else if (field.type === "boolean") {
      if (typeof value !== "boolean") throw invalid();
    } else throw invalid();
  }
  return record;
}

/** The declared tools for one model request. */
export function makePaTools(access?: PaMemoryAccess): Tool[] {
  return Object.entries(definitions).filter(([name]) => available(name, access)).map(([name, definition]) => ({
    name,
    description: definition.description,
    parameters: {
      type: "object",
      properties: definition.properties,
      required: definition.required ?? [],
      additionalProperties: false,
    },
  }));
}
