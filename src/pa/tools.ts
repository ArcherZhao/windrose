import type { Tool } from "@earendil-works/pi-ai";

const text = (maxLength = 256) => ({ type: "string", minLength: 1, maxLength });
const choice = (values: string[]) => ({ type: "string", enum: values });
const taskCursor = { ...text(1024), description: "首次查询省略 cursor。翻页只原样传入同一工具、同一查询返回的 nextCursor，未返回则已读完。" };
const page = { cursor: taskCursor, limit: { type: "integer", minimum: 1, maximum: 30 } };
const filters = { projectId: text(), tool: text(), state: text(), from: text(), to: text() };

export type PaMemoryAccess = "read" | "write";
type Field = {
  type: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  enum?: string[];
  items?: Field;
  minItems?: number;
  maxItems?: number;
  properties?: Record<string, Field>;
  required?: string[];
  additionalProperties?: boolean;
};
const object = (properties: Record<string, Field>, required: string[]): Field =>
  ({ type: "object", properties, required, additionalProperties: false });
const array = (items: Field, minItems: number, maxItems?: number): Field => ({ type: "array", items, minItems, maxItems });
const taskTarget = object({ taskId: text(), assignmentId: text() }, ["taskId"]);
const mandateGoal = { goal: text(8192), criteria: array(text(1024), 1, 10) };

const definitions: Record<string, {
  description: string; properties: Record<string, Field>; required?: string[]; proposal?: boolean;
  /** Needs memory access of at least this level. */
  memory?: PaMemoryAccess;
}> = {
  listTargets: { description: "分页列出可派发的目标。首次不传 cursor，后续仅用返回的 nextCursor", properties: { ...page, cursor: text(1024) } },
  listTasks: { description: "按最近活动分页列出任务，from 和 to 接受 ISO 时间或工作机本地日期", properties: { ...filters, ...page } },
  taskStats: { description: "统计任务数与派发数。from 和 to 接受 ISO 时间或工作机本地日期", properties: { ...filters, ...page, groupBy: choice(["project", "tool", "state", "date"]) } },
  searchTasks: { description: "搜索任务标题、指令与答复，含归档任务", properties: { ...filters, ...page, query: text() }, required: ["query"] },
  readTask: { description: "分页读取任务及其各轮", properties: { ...page, taskId: text() }, required: ["taskId"] },
  readTurn: { description: "分页读取一轮的状态、指令、答复、后台补充或错误。已有引用时直接传 taskId 和 assignmentId，默认优先读答复", properties: { cursor: taskCursor, taskId: text(), assignmentId: text(), section: choice(["instruction", "result", "supplement", "error"]) }, required: ["taskId", "assignmentId"] },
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
  proposeTaskAction: {
    description: "为已有任务保存待确认操作草稿。continue 为续聊，append 为追加到当前轮，cancel 为取消排队，stop 为停止执行。需使用真实任务和轮次 ID。续聊、追加须提供 instruction。",
    properties: {
      operation: choice(["continue", "append", "cancel", "stop"]),
      taskId: text(), assignmentId: text(), instruction: text(8192),
    },
    required: ["operation", "taskId", "assignmentId"], proposal: true,
  },
  proposeMandate: {
    description: "起草长期委托，用户一次确认后才能自动派发或补派。新建任务时 targets 传空数组，已有任务逐个指定要续接的轮次。自动派发默认 3 轮，0 轮只跟进",
    properties: {
      ...mandateGoal, projectId: text(), tool: text(), mode: text(), modelId: text(), reasoningEffort: text(),
      rounds: { type: "integer", minimum: 0, maximum: 10 }, targets: array(taskTarget, 0),
    },
    required: ["goal", "criteria", "projectId", "tool", "targets"], proposal: true,
  },
  watchTask: {
    description: "只跟进已有任务，结束后按原指令验收，不自动补派",
    properties: { ...mandateGoal, targets: array(taskTarget, 1) },
    required: ["goal", "criteria", "targets"], proposal: true,
  },
  decide: {
    description: "提交委托验收。逐条提交给定的验收条件编号 criterionId。pass 须引用对应轮次答复原文。缺少关键信息时 ask。dispatch 必填 instruction 且可选 taskId。ask 必填 question。done 只传 verdicts 和 next",
    properties: {
      verdicts: array(object({
        criterionId: { type: "integer", minimum: 1, maximum: 10 }, status: choice(["pass", "fail", "missing"]), assignmentId: text(), quote: text(4096),
      }, ["criterionId", "status"]), 1, 10),
      next: choice(["done", "dispatch", "ask"]), instruction: text(8192), taskId: text(), question: text(4096),
    },
    required: ["verdicts", "next"], proposal: true,
  },
};

export function isPaMemoryTool(name: string): boolean {
  return Object.hasOwn(definitions, name) && definitions[name].memory !== undefined;
}

function available(name: string, access?: PaMemoryAccess, evaluation = false): boolean {
  if (evaluation) return name === "readTurn" || name === "decide";
  if (name === "decide") return false;
  const { memory } = definitions[name];
  return !memory || memory === access || access === "write";
}

export function isPaProposal(name: string): boolean {
  return Object.hasOwn(definitions, name) && definitions[name].proposal === true;
}

function validField(value: unknown, field: Field): boolean {
  switch (field.type) {
    case "string":
      return typeof value === "string" && !!value.trim() && value.isWellFormed() &&
        value.length <= (field.maxLength ?? 256) && (!field.enum || field.enum.includes(value));
    case "integer":
      return typeof value === "number" && Number.isInteger(value) && value >= field.minimum! && value <= field.maximum!;
    case "boolean": return typeof value === "boolean";
    case "array":
      return Array.isArray(value) && value.length >= field.minItems! && (field.maxItems === undefined || value.length <= field.maxItems) &&
        value.every(item => validField(item, field.items!));
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      return !field.required?.some(key => !Object.hasOwn(value, key)) && Object.entries(value).every(([key, item]) =>
        Object.hasOwn(field.properties!, key) && validField(item, field.properties![key]));
    }
    default: return false;
  }
}

function omitEmptyDecisionFields(value: unknown, fields: string[]): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) =>
    !fields.includes(key) || (item !== null && !(typeof item === "string" && !item.trim()))));
}

/** Validate raw JSON without the library's optional schema coercions. */
export function validatePaToolArgs(name: string, args: unknown, access?: PaMemoryAccess, evaluation = false): Record<string, unknown> {
  if (!Object.hasOwn(definitions, name) || !available(name, access, evaluation)) throw new Error("PA 工具名不在允许列表");
  const { properties, required } = definitions[name];
  // Only task queries use opaque encoded cursors. Project IDs and memory offsets have other semantics.
  if (properties.cursor === taskCursor && args && typeof args === "object" && !Array.isArray(args)) {
    const { cursor, ...rest } = args as Record<string, unknown>;
    if (cursor === null || cursor === 0 || (typeof cursor === "string" && ["", "0", "null"].includes(cursor.trim()))) {
      args = rest;
    }
  }
  if (name === "decide") {
    // Providers may encode omitted optional text fields as null or empty strings.
    args = omitEmptyDecisionFields(args, ["instruction", "taskId", "question"]);
    const decision = args as Record<string, unknown> | null;
    if (Array.isArray(decision?.verdicts)) {
      args = { ...decision, verdicts: decision.verdicts.map(item => omitEmptyDecisionFields(item, ["assignmentId", "quote"])) };
    }
  }
  if (!validField(args, object(properties, required ?? []))) throw new Error("PA 工具参数无效");
  const record = args as Record<string, unknown>;
  if (name === "proposeTaskAction" && (record.operation === "continue" || record.operation === "append") && !record.instruction) {
    throw new Error("续聊或追加须提供 instruction");
  }
  return record;
}

/** The declared tools for one model request. */
export function makePaTools(access?: PaMemoryAccess, evaluation = false): Tool[] {
  return Object.entries(definitions).filter(([name]) => available(name, access, evaluation)).map(([name, definition]) => ({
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
