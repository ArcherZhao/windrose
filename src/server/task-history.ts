import type { DatabaseSync, SQLInputValue } from "node:sqlite";

const pageSize = 30;
const objectiveSize = 160;
const snippetSize = 240;
const leftContext = 56;
const states = new Set(["queued", "starting", "running", "needs_check", "succeeded", "failed", "interrupted", "cancelled"]);

export const activeAssignmentStates = "'queued', 'starting', 'running', 'needs_check'";
export const dispatchHistoryTurn = (prefix = "") => `${prefix}settlement_kind IS NOT 'moved_to_append'`;
export const taskStatusAssignment = `coalesce((
  SELECT rowid FROM assignments WHERE task_id = t.id AND state IN (${activeAssignmentStates})
  ORDER BY CASE state WHEN 'needs_check' THEN 1 WHEN 'queued' THEN 2 ELSE 0 END, rowid DESC LIMIT 1
), (
  -- Cancelled queue entries left the conversation; they speak for the task only when nothing else is there.
  SELECT rowid FROM assignments WHERE task_id = t.id AND cancelled_at IS NULL AND ${dispatchHistoryTurn()} ORDER BY rowid DESC LIMIT 1
), (
  SELECT rowid FROM assignments WHERE task_id = t.id AND ${dispatchHistoryTurn()} ORDER BY rowid DESC LIMIT 1
))`;

type Cursor = { createdAt: string; taskId: string };
type Kind = "title" | "objective" | "instruction" | "error" | "result";
export type HistoryQuery = {
  query: string;
  lifecycle?: "active" | "archived" | "visible";
  projectId?: string;
  toolId?: string;
  status?: string;
  createdFrom?: string;
  createdBefore?: string;
  cursor?: Cursor;
};
type Summary = Cursor & {
  lifecycle?: "active" | "archived";
  projectId: string;
  objective: string;
  title: string | null;
  latestToolId: string | null;
  latestState: string | null;
  latestCancelledAt: string | null;
};
type Snippet = {
  kind: Kind; assignmentId: string; toolId: string; turn: number; resultId: string | null;
  before: string; match: string; after: string; leading: boolean; trailing: boolean;
};
type AssignmentSource = { ordinal: number; assignmentId: string; toolId: string };
type AssignmentPositions = AssignmentSource & {
  resultId: string | null; resultAt: number | null; errorAt: number | null; instructionAt: number;
};
type MatchSource = AssignmentSource & { kind: Kind; resultId: string | null; at: number };
type SnippetRow = Pick<Snippet, "before" | "match" | "after"> & {
  leading: 0 | 1; trailing: 0 | 1; original: string | null;
};
export type HistoryPage = { items: (Summary & { hit: Snippet | null })[]; nextCursor: string | null };

function canonicalDate(value: string) {
  const timestamp = Date.parse(value);
  return value.length === 24 && Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

function optionalString(value: unknown, limit: number): value is string | null | undefined {
  return value == null || (typeof value === "string" && value.length <= limit && !!value.trim());
}

export function readHistoryQuery(input: Record<string, unknown>): HistoryQuery | null {
  const { query, lifecycle, projectId, toolId, status, createdFrom, createdBefore, cursor } = input;
  if (typeof query !== "string" || query.length > 512 * 1024 ||
      (lifecycle !== undefined && lifecycle !== "active" && lifecycle !== "archived") ||
      !optionalString(projectId, 128) || !optionalString(toolId, 128) ||
      (status != null && (typeof status !== "string" || !states.has(status))) ||
      (createdFrom != null && (typeof createdFrom !== "string" || !canonicalDate(createdFrom))) ||
      (createdBefore != null && (typeof createdBefore !== "string" || !canonicalDate(createdBefore))) ||
      (typeof createdFrom === "string" && typeof createdBefore === "string" && createdFrom >= createdBefore)) return null;
  const keyword = query.trim();
  if (keyword.length > 256 || [...keyword].length > 128 || !keyword.isWellFormed()) return null;
  let position: Cursor | undefined;
  if (cursor != null) {
    if (typeof cursor !== "string" || cursor.length > 240 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
    try {
      const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (!parsed || typeof parsed.createdAt !== "string" || !canonicalDate(parsed.createdAt) ||
          typeof parsed.taskId !== "string" || !parsed.taskId || parsed.taskId.length > 128) return null;
      position = { createdAt: parsed.createdAt, taskId: parsed.taskId };
    } catch {
      return null;
    }
  }
  return {
    query: keyword, lifecycle, projectId: projectId ?? undefined, toolId: toolId ?? undefined,
    status: status ?? undefined, createdFrom: createdFrom ?? undefined,
    createdBefore: createdBefore ?? undefined, cursor: position,
  };
}

function matchAt(column: string) {
  return `instr(lower(${column}), lower($query))`;
}

const matchingAssignment = `(${matchAt("a.instruction")} > 0 OR ${matchAt("a.error")} > 0 OR ${matchAt("r.text")} > 0)`;

function prepareSnippet(db: DatabaseSync, includeCancelled: boolean) {
  const cancelled = includeCancelled ? "" : "AND cancelled_at IS NULL";
  const cancelledAssignment = includeCancelled ? "" : "AND a.cancelled_at IS NULL";
  const taskPosition = db.prepare(`SELECT ${matchAt("title")} AS titleAt, ${matchAt("objective")} AS objectiveAt
    FROM tasks WHERE id = $taskId`);
  const firstAssignment = db.prepare(`
    SELECT rowid AS ordinal, id AS assignmentId, tool_id AS toolId
    FROM assignments WHERE task_id = ? ${cancelled} AND ${dispatchHistoryTurn()} ORDER BY rowid LIMIT 1
  `);
  // Iterate position metadata in index order so a winning row stops the scan immediately.
  const positions = db.prepare(`
    SELECT a.rowid AS ordinal, a.id AS assignmentId, a.tool_id AS toolId, r.id AS resultId,
      ${matchAt("r.text")} AS resultAt, ${matchAt("a.error")} AS errorAt,
      ${matchAt("a.instruction")} AS instructionAt
    FROM assignments a LEFT JOIN results r ON r.assignment_id = a.id
    WHERE a.task_id = $taskId ${cancelledAssignment} AND ${dispatchHistoryTurn("a.")} ORDER BY a.rowid DESC
  `);
  function locate(taskId: string, query: string): MatchSource | undefined {
    const positionsInTask = taskPosition.get({ $taskId: taskId, $query: query });
    const titleAt = Number(positionsInTask?.titleAt);
    const at = titleAt || Number(positionsInTask?.objectiveAt);
    if (at > 0) {
      const assignment = firstAssignment.get(taskId) as AssignmentSource | undefined;
      return assignment && { ...assignment, kind: titleAt ? "title" : "objective", resultId: null, at };
    }
    for (const row of positions.iterate({ $taskId: taskId, $query: query }) as Iterable<AssignmentPositions>) {
      const { resultAt, errorAt, instructionAt, resultId, ...assignment } = row;
      if (resultAt) return { ...assignment, kind: "result", resultId, at: resultAt };
      if (errorAt) return { ...assignment, kind: "error", resultId: null, at: errorAt };
      if (instructionAt) return { ...assignment, kind: "instruction", resultId: null, at: instructionAt };
    }
  }

  const turn = db.prepare(`SELECT count(*) AS turn FROM assignments WHERE task_id = ? AND rowid <= ? AND ${dispatchHistoryTurn()}`);
  const clip = db.prepare(`
    WITH source AS MATERIALIZED (
      SELECT CASE $kind WHEN 'title' THEN t.title WHEN 'objective' THEN t.objective WHEN 'result' THEN r.text
        WHEN 'error' THEN a.error ELSE a.instruction END AS original
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      LEFT JOIN results r ON r.assignment_id = a.id AND $kind = 'result'
      WHERE a.rowid = $ordinal
    )
    SELECT CASE WHEN instr(original, char(0)) > 0 THEN original END AS original,
      substr(original, $at - $leftSize, $leftSize) AS before,
      substr(original, $at, $length) AS match,
      substr(original, $at + $length, $rightSize) AS after,
      $at - 1 > $leftSize AS leading,
      length(original) >= $at + $length + $rightSize AS trailing
    FROM source
  `);
  return (taskId: string, query: string, matchLength: number): Snippet | null => {
    const source = locate(taskId, query);
    if (!source) return null;
    const { ordinal, at, ...metadata } = source;
    const leftSize = Math.min(at - 1, leftContext);
    const row = clip.get({
      $kind: metadata.kind, $ordinal: ordinal, $at: at, $leftSize: leftSize,
      $length: matchLength, $rightSize: snippetSize - 2 - leftSize - matchLength,
    }) as SnippetRow;
    const { original, before, match, after, leading, trailing } = row;
    return {
      ...metadata, turn: Number(turn.get(taskId, ordinal)?.turn),
      ...(original === null
        ? { before, match, after, leading: !!leading, trailing: !!trailing }
        : fallbackSnippet(original, at, matchLength)),
    };
  };
}

function fallbackSnippet(text: string, at: number, matchLength: number) {
  const leftSize = Math.min(at - 1, leftContext);
  const start = at - leftSize;
  const end = start + snippetSize - 2;
  let codeUnit = 0;
  let position = 1;
  let beforeAt = 0;
  let matchAt = 0;
  let afterAt = 0;
  for (const char of text) {
    if (position === end) break;
    if (position === start) beforeAt = codeUnit;
    if (position === at) matchAt = codeUnit;
    if (position === at + matchLength) afterAt = codeUnit;
    codeUnit += char.length;
    position++;
  }
  if (position <= at + matchLength) afterAt = codeUnit;
  return {
    before: text.slice(beforeAt, matchAt), match: text.slice(matchAt, afterAt),
    after: text.slice(afterAt, codeUnit), leading: start > 1, trailing: codeUnit < text.length,
  };
}

export function searchHistory(db: DatabaseSync, input: HistoryQuery): HistoryPage {
  const { query, lifecycle = "active", projectId, toolId, status, createdFrom, createdBefore, cursor } = input;
  const clauses = [lifecycle === "visible" ? "t.lifecycle <> 'deleted'" : "t.lifecycle = $lifecycle"];
  const params: Record<string, SQLInputValue> = lifecycle === "visible" ? {} : { $lifecycle: lifecycle };
  if (projectId !== undefined) {
    clauses.push("t.project_id = $projectId");
    params.$projectId = projectId;
  }
  if (toolId !== undefined) {
    // Keep the tool filter a per-task probe before evaluating result text in creation order.
    const realTurn = lifecycle === "visible" ? `AND ${dispatchHistoryTurn()}` : "";
    clauses.push(`EXISTS (SELECT 1 FROM assignments INDEXED BY assignments_task
      WHERE task_id = t.id AND tool_id = $toolId ${realTurn} LIMIT 1)`);
    params.$toolId = toolId;
  }
  if (status !== undefined) {
    if (status === "cancelled") clauses.push("latest.cancelled_at IS NOT NULL");
    else {
      clauses.push("latest.state = $status AND latest.cancelled_at IS NULL");
      params.$status = status;
    }
  }
  if (createdFrom !== undefined) {
    clauses.push("t.created_at >= $createdFrom");
    params.$createdFrom = createdFrom;
  }
  if (createdBefore !== undefined) {
    clauses.push("t.created_at < $createdBefore");
    params.$createdBefore = createdBefore;
  }
  if (cursor) {
    clauses.push("(t.created_at, t.id) < ($cursorTime, $cursorId)");
    params.$cursorTime = cursor.createdAt;
    params.$cursorId = cursor.taskId;
  }
  if (query) {
    clauses.push(`(${matchAt("t.title")} > 0 OR ${matchAt("t.objective")} > 0 OR EXISTS (
      SELECT 1 FROM assignments a LEFT JOIN results r ON r.assignment_id = a.id
      WHERE a.task_id = t.id ${lifecycle === "visible" ? "" : "AND a.cancelled_at IS NULL"}
        AND ${dispatchHistoryTurn("a.")} AND ${matchingAssignment}
    ))`);
    params.$query = query;
  }
  db.exec("BEGIN");
  try {
    const summaries = db.prepare(`
      SELECT t.id AS taskId, t.project_id AS projectId, ${lifecycle === "visible" ? "t.lifecycle," : ""} t.title, substr(CAST(t.objective AS BLOB), 1, ${objectiveSize * 4}) AS objective,
        t.created_at AS createdAt, latest.tool_id AS latestToolId, latest.state AS latestState,
        latest.cancelled_at AS latestCancelledAt
      FROM tasks t
      LEFT JOIN assignments latest ON latest.rowid = ${taskStatusAssignment}
      WHERE ${clauses.join(" AND ")}
      ORDER BY t.created_at DESC, t.id DESC LIMIT ${pageSize + 1}
    `).all(params) as (Omit<Summary, "objective"> & { objective: Uint8Array })[];
    const last = summaries[pageSize - 1];
    const nextCursor = summaries.length > pageSize
      ? Buffer.from(JSON.stringify({ createdAt: last.createdAt, taskId: last.taskId })).toString("base64url")
      : null;
    const snippet = query && summaries.length ? prepareSnippet(db, lifecycle === "visible") : null;
    const matchLength = [...query].length;
    const items = summaries.slice(0, pageSize).map(summary => ({
      ...summary,
      // A bounded UTF-8 prefix handles NUL and astral text without fetching the full objective.
      objective: [...Buffer.from(summary.objective).toString("utf8")].slice(0, objectiveSize).join(""),
      hit: snippet?.(summary.taskId, query, matchLength) ?? null,
    }));
    return { items, nextCursor };
  } finally {
    db.exec("ROLLBACK");
  }
}
