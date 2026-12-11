import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../request-error.ts";
import { activeAssignmentStates } from "../task-history.ts";
import { dispatchSessionId, dispatchSessionJoins, indexedExecutionOccupants, indexedSessionOccupants,
  legacyOccupantCondition, occupiedAssignmentStates } from "./dispatch-session-sql.ts";

const hasActiveAssignment = (taskId: string) => `EXISTS (
  SELECT 1 FROM assignments WHERE task_id = ${taskId} AND state IN (${activeAssignmentStates})
)`;

export const taskIsBusy = `${hasActiveAssignment("t.id")} OR EXISTS (
  SELECT 1 FROM assignments a JOIN assignment_review_plans p ON p.source_assignment_id = a.id
  WHERE a.task_id = t.id AND p.status = 'pending_enqueue'
)`;

const QUEUE_FIELDS = `a.id AS assignmentId, a.task_id AS taskId, t.project_id AS projectId,
  a.tool_id AS toolId, a.state, a.started_at AS startedAt, substr(a.instruction, 1, 120) AS instruction`;
type QueueEntry = {
  assignmentId: string; taskId: string; projectId: string; toolId: string; state: string;
  startedAt: string | null; instruction: string;
};
type ActiveSessionOccupant = { taskId: string; assignmentId: string; state: "starting" | "running" };
type QueueOccupancy = {
  blockerTaskId?: string; blockerAssignmentId?: string; activeSessionOccupant?: ActiveSessionOccupant;
};
const queuePageSize = 12;

const overviewSections = ["attention", "active", "delivered"] as const;
type OverviewSection = typeof overviewSections[number];
type OverviewCursor = { priority: number; time: string; order: number };
export type OverviewQuery = { section?: OverviewSection; cursor?: OverviewCursor };
type OverviewItem = QueueOccupancy & {
  assignmentId: string; taskId: string; toolId: string; state: string; projectId: string; objective: string;
  updatedAt: string; resultId?: string; queuePosition?: number; canArchive: boolean; taskRevision: number;
};
type OverviewPage = { items: OverviewItem[]; nextCursor: string | null };
type OverviewRow = Omit<OverviewItem, "resultId" | "queuePosition" | "canArchive" | "taskRevision" | keyof QueueOccupancy> & {
  resultId: string | null; queuePosition: number | null;
  priority: number; sortTime: string; sortOrder: number;
};
const overviewPageSize = 30;

export function readOverviewQuery({ section, cursor }: Record<string, unknown>): OverviewQuery {
  if (section !== undefined && !overviewSections.some(value => value === section)) {
    throw new RequestError(400, "无效的总览分组");
  }
  const group = section as OverviewSection | undefined;
  if (cursor === undefined) return { section: group };
  if (group && typeof cursor === "string" && cursor.length <= 240 && /^[A-Za-z0-9_-]+$/.test(cursor)) {
    try {
      const position: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
      if (Array.isArray(position) && position.length === 4) {
        const [savedGroup, priority, time, order] = position;
        if (savedGroup === group && (priority === 0 || priority === 1) && typeof time === "string" &&
            time.length <= 48 && Number.isSafeInteger(order)) {
          return { section: group, cursor: { priority, time, order } };
        }
      }
    } catch {
      // Malformed cursor from the client.
    }
  }
  throw new RequestError(400, "无效的总览分页游标");
}

const overviewCandidates: Record<Exclude<OverviewSection, "delivered">, string> = {
  attention: `
    SELECT min(o.ordinal) AS ordinal, 0 AS priority, NULL AS queuePosition FROM occupant o
    WHERE o.state = 'needs_check' GROUP BY o.task_id
    UNION ALL SELECT f.ordinal, 1, NULL FROM failures f
  `,
  active: `
    SELECT min(o.ordinal) AS ordinal, 0 AS priority, NULL AS queuePosition FROM occupant o
    WHERE o.state <> 'needs_check'
      AND NOT EXISTS (SELECT 1 FROM occupant blocked WHERE blocked.task_id = o.task_id AND blocked.state = 'needs_check')
      AND NOT EXISTS (SELECT 1 FROM failures f WHERE f.task_id = o.task_id)
    GROUP BY o.task_id
    UNION ALL
    SELECT q.ordinal, 1, q.queuePosition FROM queued q
    WHERE q.ordinal = q.firstForTask
      AND NOT EXISTS (SELECT 1 FROM occupant o WHERE o.task_id = q.task_id)
      AND NOT EXISTS (SELECT 1 FROM failures f WHERE f.task_id = q.task_id)
  `,
};

export class WorkspaceQueries {
  private readonly db: DatabaseSync;
  private readonly overviewInstance = randomUUID();

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  queueSummary() {
    this.db.exec("BEGIN");
    try {
      const occupants = this.db.prepare(`
        SELECT ${QUEUE_FIELDS}
        FROM assignments a JOIN tasks t ON t.id = a.task_id
        WHERE a.state IN ('starting', 'running') ORDER BY a.rowid
      `).all() as QueueEntry[];
      const { count: needsCheckCount } = this.db.prepare(
        "SELECT count(*) AS count FROM assignments WHERE state = 'needs_check'"
      ).get() as { count: number };
      const needsCheck = this.queueNeedsCheck();
      const { count: queuedCount } = this.db.prepare(
        "SELECT count(*) AS count FROM assignments WHERE state = 'queued'"
      ).get() as { count: number };
      const rows = queuedCount ? this.db.prepare(`
        SELECT ${QUEUE_FIELDS}
        FROM assignments a JOIN tasks t ON t.id = a.task_id
        WHERE a.state = 'queued' ORDER BY a.rowid LIMIT ?
      `).all(queuePageSize) as QueueEntry[] : [];
      const blockers = this.queuedOccupancy(rows.map(item => item.assignmentId));
      const head = rows.map(item => ({ ...item, ...blockers.get(item.assignmentId) }));
      return { occupants, needsCheckCount, needsCheck, queuedCount, head, snapshotAt: new Date().toISOString() };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private queuedOccupancy(assignmentIds: string[]) {
    const occupancy = new Map<string, QueueOccupancy>();
    if (!assignmentIds.length) return occupancy;
    // Resolve legacy session IDs once per page, with tools from this read transaction.
    const rows = this.db.prepare(`
      WITH queued AS MATERIALIZED (
        SELECT a.id, a.tool_id, ${dispatchSessionId} AS session_id
        FROM json_each(?) requested CROSS JOIN assignments a ON a.id = requested.value
        ${dispatchSessionJoins}
        WHERE ${dispatchSessionId} IS NOT NULL
      ), legacy AS MATERIALIZED (
        SELECT a.rowid AS ordinal, a.state, a.tool_id, ${dispatchSessionId} AS session_id
        FROM (SELECT DISTINCT tool_id FROM queued) tools
        CROSS JOIN assignments a ON a.tool_id = tools.tool_id
        ${dispatchSessionJoins}
        WHERE ${legacyOccupantCondition}
      )
      SELECT q.id AS queuedId, o.task_id AS taskId, o.id AS assignmentId, o.state
      FROM queued q JOIN assignments o ON o.rowid = (
        SELECT ordinal FROM (
          ${indexedExecutionOccupants("q.tool_id", "q.session_id")}
          UNION ALL SELECT ordinal, state FROM legacy WHERE tool_id = q.tool_id AND session_id = q.session_id
        )
        ORDER BY (state = 'needs_check') DESC, ordinal LIMIT 1
      )
    `).all(JSON.stringify(assignmentIds)) as (Omit<ActiveSessionOccupant, "state"> & {
      queuedId: string; state: ActiveSessionOccupant["state"] | "needs_check";
    })[];
    for (const { queuedId, taskId, assignmentId, state } of rows) {
      occupancy.set(queuedId, state === "needs_check" ? { blockerTaskId: taskId, blockerAssignmentId: assignmentId }
        : { activeSessionOccupant: { taskId, assignmentId, state } });
    }
    return occupancy;
  }

  queueNeedsCheck(after = 0) {
    const rows = this.db.prepare(`
      SELECT ${QUEUE_FIELDS}, a.rowid AS ordinal
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      WHERE a.state = 'needs_check' AND a.rowid > ? ORDER BY a.rowid LIMIT ?
    `).all(after, queuePageSize + 1) as (QueueEntry & { ordinal: number })[];
    const items = rows.slice(0, queuePageSize).map(({ ordinal, ...entry }) => entry);
    return { items, nextCursor: rows.length > queuePageSize ? rows[queuePageSize - 1]!.ordinal : null };
  }

  queueSessionState(toolId: string, sessionId: string, includeQueued = false) {
    const row = this.db.prepare(`
      SELECT state FROM (${indexedSessionOccupants("$tool", "$session")})
      ORDER BY (state = 'needs_check') DESC, ordinal LIMIT 1
    `).get({ $tool: toolId, $session: sessionId });
    if (row) return row.state as "starting" | "running" | "needs_check";
    if (includeQueued && this.db.prepare(`
      SELECT 1 FROM assignments a ${dispatchSessionJoins}
      WHERE a.state = 'queued' AND a.tool_id = ? AND ${dispatchSessionId} = ? LIMIT 1
    `).get(toolId, sessionId)) return "queued" as const;
  }

  overview(query: OverviewQuery, recoverableProjectIds: string[]) {
    this.db.exec("BEGIN");
    try {
      const { count: queuedCount, needsCheckCount, changes, dataVersion } = this.db.prepare(`
        SELECT count(*) AS count, total_changes() AS changes,
          (SELECT count(*) FROM assignments WHERE state = 'needs_check') AS needsCheckCount,
          (SELECT data_version FROM pragma_data_version) AS dataVersion
        FROM assignments WHERE state = 'queued'
      `).get() as { count: number; needsCheckCount: number; changes: number; dataVersion: number };
      const snapshotAt = new Date().toISOString();
      const sections: Partial<Record<OverviewSection, OverviewPage>> = {};
      const projects = JSON.stringify(recoverableProjectIds);
      const projectRevision = createHash("sha256").update(projects).digest("base64url");
      const snapshotRevision = `${this.overviewInstance}:${changes}:${dataVersion}:${projectRevision}`;
      // Start from the pending-plan index. A task can have many historical assignments and no pending review.
      const pendingReviews = new Set((this.db.prepare(`
        SELECT a.task_id AS taskId FROM assignment_review_plans p
        CROSS JOIN assignments a ON a.id = p.source_assignment_id
        WHERE p.status = 'pending_enqueue'
      `).all() as { taskId: string }[]).map(row => row.taskId));
      for (const section of query.section ? [query.section] : overviewSections) {
        sections[section] = this.overviewPage(section, projects, pendingReviews, query.cursor);
      }
      return { snapshotAt, snapshotRevision, queuedCount, needsCheckCount, sections };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private overviewPage(section: OverviewSection, projects: string, pendingReviews: Set<string>, cursor?: OverviewCursor): OverviewPage {
    const rows = section === "delivered" ? this.recentDeliveries(projects, cursor) : this.db.prepare(`
      WITH occupant AS MATERIALIZED (
        SELECT rowid AS ordinal, state, task_id FROM assignments WHERE state IN (${occupiedAssignmentStates})
      ), failures AS MATERIALIZED (
        SELECT a.rowid AS ordinal, a.task_id FROM assignments a JOIN tasks t ON t.id = a.task_id
        WHERE a.state = 'failed'
          AND t.project_id IN (SELECT value FROM json_each($projects))
          AND a.rowid = (SELECT latest.rowid FROM assignments latest
            WHERE latest.task_id = a.task_id ORDER BY latest.rowid DESC LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM occupant o WHERE o.state = 'needs_check' AND o.task_id = a.task_id)
      ), queued AS (
        SELECT rowid AS ordinal, task_id, row_number() OVER (ORDER BY rowid) AS queuePosition,
          min(rowid) OVER (PARTITION BY task_id) AS firstForTask
        FROM assignments WHERE state = 'queued'
      ), candidates AS (${overviewCandidates[section]}), ordered AS (
        SELECT t.id AS taskId, a.id AS assignmentId, t.project_id AS projectId, a.tool_id AS toolId,
          substr(t.objective, 1, 160) AS objective, a.state,
          coalesce(m.finished_at, a.started_at, t.created_at) AS updatedAt, r.id AS resultId,
          c.priority, c.queuePosition,
          CASE WHEN c.queuePosition IS NULL THEN coalesce(m.finished_at, a.started_at, t.created_at) ELSE '' END AS sortTime,
          CASE WHEN c.queuePosition IS NULL THEN -a.rowid ELSE a.rowid END AS sortOrder
        FROM candidates c JOIN assignments a ON a.rowid = c.ordinal JOIN tasks t ON t.id = a.task_id
        LEFT JOIN results r ON r.assignment_id = a.id
        LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
        WHERE t.lifecycle = 'active'
      )
      SELECT * FROM ordered
      WHERE $priority IS NULL OR priority > $priority
        OR (priority = $priority AND (sortTime < $time OR (sortTime = $time AND sortOrder > $order)))
      ORDER BY priority, sortTime DESC, sortOrder
      LIMIT $limit
    `).all({
      $projects: projects, $priority: cursor?.priority ?? null, $time: cursor?.time ?? null,
      $order: cursor?.order ?? null, $limit: overviewPageSize + 1,
    }) as OverviewRow[];
    const last = rows.length > overviewPageSize ? rows[overviewPageSize - 1] : undefined;
    const page = rows.slice(0, overviewPageSize);
    const taskMetadata = this.db.prepare(`
      SELECT ids.value AS taskId, coalesce(v.revision, 0) AS taskRevision, ${hasActiveAssignment("ids.value")} AS active
      FROM json_each(?) ids LEFT JOIN task_revisions v ON v.task_id = ids.value
    `).all(JSON.stringify(page.map(row => row.taskId))) as { taskId: string; taskRevision: number; active: number }[];
    const metadataByTask = new Map(taskMetadata.map(row => [row.taskId, row]));
    const blockers = this.queuedOccupancy(page.filter(row => row.queuePosition !== null).map(row => row.assignmentId));
    return {
      items: page.map(row => {
        const { priority, sortTime, sortOrder, resultId, queuePosition, ...item } = row;
        const metadata = metadataByTask.get(item.taskId)!;
        return { ...item, taskRevision: metadata.taskRevision, canArchive: !metadata.active && !pendingReviews.has(item.taskId),
          ...(resultId && { resultId }),
          ...(queuePosition !== null && { queuePosition }),
          ...blockers.get(item.assignmentId),
        };
      }),
      nextCursor: last
        ? Buffer.from(JSON.stringify([section, last.priority, last.sortTime, last.sortOrder])).toString("base64url")
        : null,
    };
  }

  private recentDeliveries(projects: string, cursor?: OverviewCursor) {
    if (cursor && cursor.priority !== 0) return [];
    const rows = this.db.prepare(`
      SELECT d.task_id AS taskId, a.id AS assignmentId, t.project_id AS projectId, a.tool_id AS toolId,
        substr(t.objective, 1, 160) AS objective, a.state, d.delivered_at AS updatedAt, r.id AS resultId,
        0 AS priority, NULL AS queuePosition,
        d.delivered_at AS sortTime, -d.assignment_order AS sortOrder
      FROM overview_latest_deliveries d
      CROSS JOIN assignments a ON a.id = d.assignment_id
      CROSS JOIN tasks t ON t.id = d.task_id
      CROSS JOIN results r ON r.assignment_id = a.id
      WHERE t.lifecycle = 'active'
        AND NOT EXISTS (SELECT 1 FROM assignments o WHERE o.state IN ('starting', 'running', 'needs_check')
        AND o.task_id = d.task_id)
        AND NOT EXISTS (SELECT 1 FROM assignments q WHERE q.task_id = d.task_id AND q.state = 'queued')
        AND NOT EXISTS (SELECT 1 FROM assignments failure WHERE failure.state = 'failed'
          AND t.project_id IN (SELECT value FROM json_each($projects)) AND failure.rowid = (
            SELECT latest.rowid FROM assignments latest WHERE latest.task_id = d.task_id ORDER BY latest.rowid DESC LIMIT 1
          ))
        ${cursor ? "AND (d.delivered_at, d.assignment_order) < ($time, $order)" : ""}
      ORDER BY d.delivered_at DESC, d.assignment_order DESC
      LIMIT $limit
    `).all({
      $projects: projects, $limit: overviewPageSize + 1,
      ...(cursor ? { $time: cursor.time, $order: -cursor.order } : {}),
    }) as OverviewRow[];
    return rows;
  }
}
