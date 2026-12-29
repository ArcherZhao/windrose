import type { AgentTool } from "@earendil-works/pi-agent-core";

const text = (maxLength = 256) => ({ type: "string", minLength: 1, maxLength });
const choice = (values: string[]) => ({ type: "string", enum: values });
const page = { cursor: text(512), limit: { type: "integer", minimum: 1, maximum: 50 } };
const grant = choice(["status", "first", "full"]);

export type PaMemoryAccess = "read" | "write";
type Field = { type: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; enum?: string[] };
const definitions: Record<string, {
  description: string; properties: Record<string, Field>; required?: string[]; proposal?: boolean;
  /** Needs memory access of at least this level. */
  memory?: PaMemoryAccess;
}> = {
  listTargets: { description: "分页列出获准的目标", properties: page },
  listTasks: { description: "分页列出获准的任务", properties: page },
  listPending: { description: "分页列出获准的待办", properties: page },
  getTask: { description: "读取获准任务状态", properties: { taskId: text() }, required: ["taskId"] },
  getResult: { description: "读取获准派发的有界结果", properties: { taskId: text(), assignmentId: text() }, required: ["taskId", "assignmentId"] },
  readResultSection: {
    description: "用宿主签发的引用回读获准结果选段",
    properties: { reference: text(1024), section: text(), cursor: text(512) }, required: ["reference"],
  },
  getMandate: { description: "读取当前获准委托", properties: { mandateId: text() } },
  memoryRead: {
    description: "读取一篇长期记忆，可并发读取多篇。path 为 USER.md、observed-preferences.md，或项目的 INDEX.md、active-threads.md、gotchas.md、topics/<slug>.md（须同时提供 projectId）。内容未完时用 nextCursor 续读",
    properties: { projectId: text(), path: text(), cursor: text(32) }, required: ["path"], memory: "read",
  },
  memorySearch: {
    description: "按关键词检索全局记忆和获准项目的记忆，不填 projectId 时检索全部获准项目",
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
      mode: text(), resultGrant: grant, strictReadOnly: { type: "boolean" },
    },
    required: ["kind", "projectId", "tool", "instruction"], proposal: true,
  },
  proposeContinuation: {
    description: "拟议在已关联派发的原会话内补充指令，仅保存待确认草稿",
    properties: {
      taskId: text(), assignmentId: text(), instruction: text(8192),
      resultGrant: grant, strictReadOnly: { type: "boolean" },
    },
    required: ["taskId", "assignmentId", "instruction"], proposal: true,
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

/** The only tool surface exposed to the model. A proposal never dispatches work.
 * Memory tools exist only when the host grants that access. */
export function makePaTools(execute: (
  name: string, id: string, args: Record<string, unknown>, signal?: AbortSignal,
) => Promise<{ content: { type: "text"; text: string }[]; details: undefined; isError?: boolean }>, access?: PaMemoryAccess): AgentTool[] {
  return Object.entries(definitions).filter(([name]) => available(name, access)).map(([name, definition]) => ({
    name,
    label: name,
    description: definition.description,
    parameters: {
      type: "object",
      properties: definition.properties,
      required: definition.required ?? [],
      additionalProperties: false,
    },
    executionMode: definition.proposal || definition.memory === "write" ? "sequential" : "parallel",
    execute: (id, args, signal) => execute(name, id, validatePaToolArgs(name, args, access), signal),
  }));
}
