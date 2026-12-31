import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { RequestError } from "./request-error.ts";
import type { Store } from "./store.ts";
import { HistoryReader } from "./task-history-reader.ts";
import { dispatchHistoryTurn, readHistoryQuery, searchHistory, taskStatusAssignment } from "./task-history.ts";

type Args = Record<string, unknown>;
type Params = Record<string, SQLInputValue>;
type CursorItem = { cursor: string };
const pageBytes = 16 * 1024;
const readers = new WeakMap<Store, HistoryReader>();
const states = new Set(["queued", "starting", "running", "needs_check", "succeeded", "failed", "interrupted", "cancelled"]);

function optionalText(value: unknown, label: string, maximum = 128): string | undefined {
  if (value === undefined) return;
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || value.length > maximum) {
    throw new RequestError(400, `${label}无效`);
  }
  return value;
}

function requiredText(value: unknown, label: string, maximum?: number) {
  const result = optionalText(value, label, maximum);
  if (result === undefined) throw new RequestError(400, `缺少${label}`);
  return result;
}

function limitOf(value: unknown) {
  if (value === undefined) return 20;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 30) {
    throw new RequestError(400, "分页条数须在 1 至 30 之间");
  }
  return value;
}

function dateOf(value: unknown, label: string) {
  const date = optionalText(value, label, 32);
  if (date === undefined) return;
  const localDay = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const timestamp = new Date(localDay ? date + "T00:00:00" : date);
  if (Number.isNaN(timestamp.valueOf()) ||
      (localDay ? new Date(date).toISOString().slice(0, 10) !== date : !/T.*(?:Z|[+-]\d\d:\d\d)$/.test(date))) {
    throw new RequestError(400, `${label}须为 ISO 时间或本地日期`);
  }
  return timestamp.toISOString();
}

function filters(args: Args) {
  const projectId = optionalText(args.projectId, "项目");
  const tool = optionalText(args.tool, "工具");
  const state = optionalText(args.state, "状态");
  if (state && !states.has(state)) throw new RequestError(400, "派发状态无效");
  const from = dateOf(args.from, "开始时间");
  const to = dateOf(args.to, "结束时间");
  if (from && to && from >= to) throw new RequestError(400, "结束时间须晚于开始时间");
  return { projectId, tool, state, from, to };
}

function encodeCursor(value: string[]) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

const cursorHint = "首次查询请省略 cursor，翻页只使用同一查询返回的 nextCursor";
function cursorOf(input: unknown, size: number) {
  const inputText = optionalText(input, "游标", 1024);
  if (inputText === undefined) return;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(inputText)) throw new Error();
    const cursor: unknown = JSON.parse(Buffer.from(inputText, "base64url").toString("utf8"));
    if (Array.isArray(cursor) && cursor.length === size && cursor.every(item => typeof item === "string")) {
      return cursor as string[];
    }
  } catch {
    // The cursor is untrusted tool input.
  }
  throw new RequestError(400, `游标无效。${cursorHint}`);
}

function boundedPage<T extends CursorItem, H extends Args>(
  rows: T[], limit: number, maxBytes: number, header: H, hasMore = false,
) {
  const page: H & { items: T[]; nextCursor?: string } = { ...header, items: [] };
  for (const item of rows.slice(0, limit)) {
    page.items.push(item);
    page.nextCursor = item.cursor;
    if (Buffer.byteLength(JSON.stringify(page)) > maxBytes) {
      page.items.pop();
      break;
    }
  }
  if ((!page.items.length && rows.length) || Buffer.byteLength(JSON.stringify({ ...header, items: [] })) > maxBytes) throw new RequestError(400, "单项任务读取结果超过上限");
  page.nextCursor = hasMore || page.items.length < rows.length ? page.items.at(-1)?.cursor : undefined;
  return page;
}

function taskLink(taskId: string, assignmentId?: string, resultId?: string | null) {
  const anchor = resultId ? `#result-${encodeURIComponent(resultId)}`
    : assignmentId ? `#assignment-${encodeURIComponent(assignmentId)}` : "";
  return `?task=${encodeURIComponent(taskId)}${anchor}`;
}

const taskJoin = `FROM tasks t LEFT JOIN assignments latest ON latest.rowid = ${taskStatusAssignment}`;
const latestState = "CASE WHEN latest.cancelled_at IS NOT NULL THEN 'cancelled' ELSE latest.state END";
const dispatchState = "CASE WHEN a.cancelled_at IS NOT NULL THEN 'cancelled' ELSE a.state END";
const recentActivity = `max(t.created_at, coalesce((
  SELECT max(max(coalesce(m.finished_at,''), coalesce(a.client_submitted_at,''),
    coalesce(a.started_at,''), coalesce(a.cancelled_at,''), coalesce(a.prompt_sent_at,'')))
  FROM assignments a LEFT JOIN assignment_metrics m ON m.assignment_id=a.id
  WHERE a.task_id=t.id AND ${dispatchHistoryTurn("a.")}
), ''))`;

function listTasks(db: DatabaseSync, args: Args, maxBytes: number) {
  const { projectId, tool, state, from, to } = filters(args);
  const limit = limitOf(args.limit);
  const cursor = cursorOf(args.cursor, 2);
  const clauses = ["t.lifecycle<>'deleted'"];
  const params: Params = {};
  if (projectId) {
    clauses.push("t.project_id=$projectId");
    params.$projectId = projectId;
  }
  if (tool) {
    clauses.push(`EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=t.id AND a.tool_id=$tool AND ${dispatchHistoryTurn("a.")})`);
    params.$tool = tool;
  }
  if (state) {
    clauses.push(`${latestState}=$state`);
    params.$state = state;
  }
  if (from) {
    clauses.push("t.created_at >= $from");
    params.$from = from;
  }
  if (to) {
    clauses.push("t.created_at < $to");
    params.$to = to;
  }
  const where = clauses.join(" AND ");
  const total = Number(db.prepare(`SELECT count(*) AS total ${taskJoin} WHERE ${where}`).get(params)?.total);
  const rows = db.prepare(`
    SELECT * FROM (
      SELECT t.id AS taskId, t.project_id AS projectId, t.lifecycle,
        substr(t.title,1,160) AS title, substr(t.objective,1,160) AS objective,
        t.created_at AS createdAt, ${recentActivity} AS activityAt,
        latest.id AS assignmentId, latest.tool_id AS toolId, ${latestState} AS state
      ${taskJoin} WHERE ${where}
    ) ${cursor ? "WHERE (activityAt,taskId)<($time,$id)" : ""}
    ORDER BY activityAt DESC,taskId DESC LIMIT $limit
  `).all({ ...params, ...cursor && { $time: cursor[0], $id: cursor[1] }, $limit: limit + 1 }) as Array<{
    taskId: string; assignmentId: string | null; activityAt: string;
  }>;
  return boundedPage(rows.map(row => ({
    ...row, cursor: encodeCursor([row.activityAt, row.taskId]), link: taskLink(row.taskId, row.assignmentId ?? undefined),
  })), limit, maxBytes, { total });
}

function taskStats(db: DatabaseSync, args: Args, maxBytes: number) {
  const { projectId, tool, state, from, to } = filters(args);
  const groupBy = optionalText(args.groupBy, "分组");
  const groups = ["project", "tool", "state", "date"];
  if (groupBy && !groups.includes(groupBy)) throw new RequestError(400, "统计分组无效");
  const limit = limitOf(args.limit);
  const cursor = cursorOf(args.cursor, 2);
  const params: Params = {};
  const taskClauses = ["t.lifecycle<>'deleted'"];
  const dispatchClauses = ["t.lifecycle<>'deleted'", dispatchHistoryTurn("a.")];
  if (projectId) {
    taskClauses.push("t.project_id=$projectId");
    dispatchClauses.push("t.project_id=$projectId");
    params.$projectId = projectId;
  }
  if (tool) {
    taskClauses.push(`EXISTS (SELECT 1 FROM assignments af WHERE af.task_id=t.id AND af.tool_id=$tool AND ${dispatchHistoryTurn("af.")})`);
    dispatchClauses.push("a.tool_id=$tool");
    params.$tool = tool;
  }
  if (state) {
    taskClauses.push(`${latestState}=$state`);
    dispatchClauses.push(`${dispatchState}=$state`);
    params.$state = state;
  }
  if (from) {
    taskClauses.push("t.created_at >= $from");
    dispatchClauses.push("a.client_submitted_at >= $from");
    params.$from = from;
  }
  if (to) {
    taskClauses.push("t.created_at < $to");
    dispatchClauses.push("a.client_submitted_at < $to");
    params.$to = to;
  }
  const keys = {
    project: ["t.project_id", "t.project_id"],
    tool: ["tools.tool_id", "a.tool_id"],
    state: [latestState, dispatchState],
    date: ["date(t.created_at,'localtime')", "date(a.client_submitted_at,'localtime')"],
  };
  const [taskKey, dispatchKey] = groupBy ? keys[groupBy as keyof typeof keys] : ["''", "''"];
  // A task involving multiple execution tools contributes once to each relevant tool group.
  const toolJoin = groupBy === "tool"
    ? `LEFT JOIN (SELECT DISTINCT task_id,tool_id FROM assignments af WHERE ${dispatchHistoryTurn("af.")}
        ${tool ? "AND af.tool_id=$tool" : ""}) tools ON tools.task_id=t.id`
    : "";
  const taskWhere = taskClauses.join(" AND ");
  const dispatchWhere = dispatchClauses.join(" AND ");
  const counts = db.prepare(`
    SELECT (SELECT count(*) ${taskJoin} WHERE ${taskWhere}) AS taskCount,
      (SELECT count(*) FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE ${dispatchWhere}) AS dispatchCount
  `).get(params);
  if (!groupBy) {
    if (Buffer.byteLength(JSON.stringify(counts)) > maxBytes) throw new RequestError(400, "任务统计超过结果上限");
    return counts;
  }
  const rows = db.prepare(`
    WITH counts AS (
      SELECT ${taskKey} AS key, count(*) AS taskCount, 0 AS dispatchCount
      ${taskJoin} ${toolJoin} WHERE ${taskWhere} GROUP BY key
      UNION ALL
      SELECT ${dispatchKey} AS key, 0 AS taskCount, count(*) AS dispatchCount
      FROM assignments a JOIN tasks t ON t.id=a.task_id WHERE ${dispatchWhere} GROUP BY key
    )
    SELECT key, sum(taskCount) AS taskCount, sum(dispatchCount) AS dispatchCount
    FROM counts ${cursor ? "WHERE (key IS NULL, coalesce(key,'')) > ($missing,$key)" : ""}
    GROUP BY key ORDER BY key IS NULL,key LIMIT $limit
  `).all({ ...params, ...cursor && { $missing: Number(cursor[0]), $key: cursor[1] }, $limit: limit + 1 });
  return boundedPage(rows.map(row => ({
    ...row, cursor: encodeCursor([row.key === null ? "1" : "0", String(row.key ?? "")]),
  })), limit, maxBytes, { ...counts, groupBy });
}

async function searchTasks(store: Store, db: DatabaseSync, args: Args, maxBytes: number) {
  const keyword = requiredText(args.query, "搜索词", 256);
  const { projectId, tool, state, from, to } = filters(args);
  const limit = limitOf(args.limit);
  const input = readHistoryQuery({ query: keyword, projectId, toolId: tool, status: state,
    createdFrom: from, createdBefore: to, cursor: args.cursor });
  if (!input) throw new RequestError(400, args.cursor === undefined ? "历史搜索参数无效" : `历史搜索参数无效。${cursorHint}`);
  let reader = readers.get(store);
  if (!reader) {
    const main = db.prepare("PRAGMA database_list").all().find(row => row.name === "main")?.file;
    if (typeof main === "string" && main) {
      reader = new HistoryReader(main);
      readers.set(store, reader);
    }
  }
  const query = { ...input, lifecycle: "visible" as const };
  const pending = reader ? reader.search(query) : searchHistory(db, query);
  if (!pending) throw new RequestError(409, "PA 历史搜索忙，请稍后重试");
  const page = await pending;
  return boundedPage(page.items.map(item => ({
    ...item,
    title: item.title?.slice(0, 160) ?? null,
    cursor: Buffer.from(JSON.stringify({ createdAt: item.createdAt, taskId: item.taskId })).toString("base64url"),
    link: taskLink(item.taskId, item.hit?.assignmentId, item.hit?.resultId),
  })), limit, maxBytes, {}, !!page.nextCursor);
}

function readTask(db: DatabaseSync, args: Args, maxBytes: number) {
  const taskId = requiredText(args.taskId, "任务");
  const limit = limitOf(args.limit);
  const cursor = cursorOf(args.cursor, 2);
  if (cursor && (cursor[0] !== taskId || !/^\d+$/.test(cursor[1]) || !Number.isSafeInteger(Number(cursor[1])))) {
    throw new RequestError(400, `任务轮次游标无效。${cursorHint}`);
  }
  const task = db.prepare(`SELECT id AS taskId, project_id AS projectId, lifecycle, created_at AS createdAt,
      substr(title,1,160) AS title, substr(objective,1,160) AS objective
    FROM tasks WHERE id=? AND lifecycle<>'deleted'`).get(taskId);
  if (!task) throw new RequestError(400, "任务不存在或已删除");
  const where = `a.task_id=$taskId AND ${dispatchHistoryTurn("a.")}`;
  const total = Number(db.prepare(`SELECT count(*) AS total FROM assignments a WHERE ${where}`).get({ $taskId: taskId })?.total);
  const rows = db.prepare(`
    SELECT a.rowid AS ordinal, a.id AS assignmentId, a.tool_id AS toolId,
      ${dispatchState} AS state, a.client_submitted_at AS submittedAt, a.started_at AS startedAt,
      a.execution_session_id AS sessionId, r.id AS resultId,
      substr(a.instruction,1,180) AS instruction, substr(r.text,1,180) AS result,
      substr(a.error,1,100) AS error
    FROM assignments a LEFT JOIN results r ON r.assignment_id=a.id
    WHERE ${where} ${cursor ? "AND a.rowid<$ordinal" : ""}
    ORDER BY a.rowid DESC LIMIT $limit
  `).all({ $taskId: taskId, ...cursor && { $ordinal: Number(cursor[1]) }, $limit: limit + 1 }) as Array<{
    ordinal: number; assignmentId: string; resultId: string | null;
  }>;
  const header = { ...task, link: taskLink(taskId), total };
  // Include task metadata in the same byte budget as the page.
  return boundedPage(rows.map(({ ordinal, ...row }) => ({
    ...row, cursor: encodeCursor([taskId, String(ordinal)]), link: taskLink(taskId, row.assignmentId, row.resultId),
  })), limit, maxBytes, header);
}

const sections = ["instruction", "result", "supplement", "error"] as const;

function readTurn(db: DatabaseSync, args: Args, maxBytes: number) {
  const taskId = requiredText(args.taskId, "任务");
  const assignmentId = requiredText(args.assignmentId, "派发");
  const sectionArg = optionalText(args.section, "区段");
  if (sectionArg && !sections.includes(sectionArg as typeof sections[number])) throw new RequestError(400, "派发区段无效");
  const cursor = cursorOf(args.cursor, 3);
  if (cursor && (cursor[0] !== assignmentId || (sectionArg && cursor[1] !== sectionArg) ||
      !sections.includes(cursor[1] as typeof sections[number]) ||
      !/^\d+$/.test(cursor[2]) || !Number.isSafeInteger(Number(cursor[2])))) throw new RequestError(400, `派发选段游标无效。${cursorHint}`);
  const row = db.prepare(`
    SELECT a.id AS assignmentId, r.id AS resultId, a.tool_id AS toolId, ${dispatchState} AS state,
      a.instruction, r.text AS result, a.error,
      (SELECT child.value->>'text' FROM json_each(m.process_feedback,'$.subagents') child
        WHERE s.session_id<>'' AND child.value->>'sessionId'=s.session_id
          AND child.value->>'parentId'=s.session_id AND length(child.value->>'text')>0
        LIMIT 1) AS supplement
    FROM assignments a JOIN tasks t ON t.id=a.task_id AND t.lifecycle<>'deleted'
    LEFT JOIN results r ON r.assignment_id=a.id
    LEFT JOIN assignment_metrics m ON m.assignment_id=a.id
    LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
    WHERE a.task_id=? AND a.id=? AND ${dispatchHistoryTurn("a.")}
  `).get(taskId, assignmentId);
  if (!row) throw new RequestError(400, "派发不存在或已删除");
  const available = sections.filter(name => typeof row[name] === "string" && row[name] !== "");
  const section = (sectionArg ?? cursor?.[1] ?? (available.includes("result") ? "result" : "instruction")) as typeof sections[number];
  const body = row[section];
  const start = cursor ? Number(cursor[2]) : 0;
  if (typeof body !== "string" || start > body.length ||
      (start && /[\uD800-\uDBFF]/.test(body[start - 1]) && /[\uDC00-\uDFFF]/.test(body[start] ?? ""))) {
    throw new RequestError(400, "派发选段不存在");
  }
  const resultId = typeof row.resultId === "string" ? row.resultId : null;
  const header = { taskId, assignmentId, resultId, toolId: row.toolId, state: row.state,
    sections: available, section, link: taskLink(taskId, assignmentId, section === "result" ? resultId : null) };
  // Bound the JSON representation, including escapes, and keep UTF-16 surrogate pairs intact.
  let low = start;
  let high = Math.min(body.length, start + maxBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const page = { ...header, content: body.slice(start, middle), nextCursor: encodeCursor([assignmentId, section, String(middle)]) };
    if (Buffer.byteLength(JSON.stringify(page)) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  const end = low < body.length && /[\uD800-\uDBFF]/.test(body[low - 1] ?? "") ? low - 1 : low;
  const page = { ...header, content: body.slice(start, end),
    nextCursor: end < body.length ? encodeCursor([assignmentId, section, String(end)]) : undefined };
  if ((end === start && end < body.length) || Buffer.byteLength(JSON.stringify(page)) > maxBytes) {
    throw new RequestError(400, "派发选段超过结果上限");
  }
  return page;
}

export async function readPaTask(store: Store, name: string, args: Args, maxBytes = pageBytes) {
  maxBytes = Math.min(pageBytes, Math.floor(maxBytes));
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) throw new RequestError(400, "任务读取结果额度不足");
  const db = store.memoryWriteDatabase();
  switch (name) {
    case "listTasks": return listTasks(db, args, maxBytes);
    case "taskStats": return taskStats(db, args, maxBytes);
    case "searchTasks": return searchTasks(store, db, args, maxBytes);
    case "readTask": return readTask(db, args, maxBytes);
    case "readTurn": return readTurn(db, args, maxBytes);
    default: throw new RequestError(400, "未知 PA 任务读取工具");
  }
}

export async function closePaTaskReader(store: Store) {
  const reader = readers.get(store);
  readers.delete(store);
  await reader?.close();
}
