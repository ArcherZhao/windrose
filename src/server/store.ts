import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { formatHandoffPrompt, handoffMaterialByteLimit, handoffMaterialText, handoffPromptByteLimit,
  handoffSourceText, isValidSourceRange, type SourceRange } from "../handoff.ts";
import { latestSessionTelemetry } from "../session-telemetry.ts";
import type { DispatchSettings } from "../tools/session-settings.ts";
import type { ToolFailureStage } from "../tools/adapter.ts";
import type { ToolTelemetry } from "../tools/telemetry.ts";
import type { DeliveryEvidence, DiffCandidates } from "../tools/delivery-evidence.ts";
import type { InputImageMimeType } from "./input-image.ts";
import { PushStore } from "./push-store.ts";
import { activeAssignmentStates, searchHistory, taskStatusAssignment, type HistoryQuery } from "./task-history.ts";
import type { MessageBoundary } from "../tools/adapter.ts";

export class RequestError extends Error {
  readonly status: number;
  readonly errorCode?: string;

  constructor(status: number, message: string, errorCode?: string) {
    super(message);
    this.status = status;
    this.errorCode = errorCode;
  }
}

type Task = { taskId: string; projectId: string; objective: string; createdAt: string };
type Assignment = {
  assignmentId: string;
  taskId: string;
  toolId: string;
  instruction: string;
  sourceResultId: string | null;
  sourceStart: number | null;
  sourceEnd: number | null;
  materialText: string | null;
  materialSourceResultId: string | null;
  state: string;
  error: string | null;
  pid: number | null;
  startedAt: string | null;
  cancelledAt: string | null;
  resolution: string | null;
};
type ResumeTarget = {
  sessionId: string | null;
  resumeFromAssignmentId: string | null;
  forkFromAssignmentId?: string;
  scope: string;
  previousScope?: string;
};
type AssignmentSession = {
  requestedSessionId: string | null;
  resumeFromAssignmentId: string | null;
  forkFromAssignmentId: string | null;
  forkDeliveredFromAssignmentId: string | null;
  scope: string;
};
type SessionScopes = Pick<ResumeTarget, "scope" | "previousScope">;
type ResumeAccess = (toolId: string) => SessionScopes | undefined;
type SessionAssignment = Pick<Assignment, "state" | "toolId"> & { sessionId: string | null; sessionScope: string | null };
// An older worker only knows the ordinary session scope and must reject queued forks before starting ACP.
export function forkSessionScope(scope: string) {
  return `fork:${scope}`;
}
export const forkUnknownMessage = "分叉结果未确认。请核对工具会话列表后再选择会话续聊";
type Result = { resultId: string; text: string; messageBoundaries?: MessageBoundary[] };
type ResultProjection = Omit<Result, "text"> & { text?: string };
type BodyRow = {
  assignmentId: string; instruction: string; error: string | null; resultId: string | null;
  resultText: string | null; resultMessageBoundaries: string | null; deliveryEvidence: string | null;
};
type ExecutionCheckpoint = {
  stage?: ToolFailureStage; promptAttempted?: true; stopReason?: string;
};

function assignmentResult(resultId: string | null, text: string | null, boundaries: string | null): Result | null;
function assignmentResult(resultId: string | null, text?: string | null, boundaries?: string | null): ResultProjection | null;
function assignmentResult(resultId: string | null, text?: string | null, boundaries?: string | null): ResultProjection | null {
  if (resultId === null) return null;
  return text === undefined || text === null ? { resultId } : {
    resultId, text, ...(boundaries ? { messageBoundaries: JSON.parse(boundaries) as MessageBoundary[] } : {}),
  };
}

function observeProcessGroup(pid: number | null) {
  if (pid === null || !Number.isInteger(pid) || pid <= 1) return "unknown";
  try {
    process.kill(-pid, 0);
    return "exists";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "missing" : "unknown";
  }
}

function validMessageBoundaries(text: string, boundaries?: MessageBoundary[]) {
  if (!boundaries?.length || boundaries.length > 128) return false;
  const ids = new Set<string>();
  let end = 0;
  for (const boundary of boundaries) {
    if (!boundary.id || boundary.id.length > 132 || ids.has(boundary.id) || boundary.start !== end ||
        !Number.isSafeInteger(boundary.end) || boundary.end <= end || boundary.end > text.length) return false;
    const nextUnit = text.charCodeAt(boundary.end);
    const previousUnit = text.charCodeAt(boundary.end - 1);
    if (previousUnit >= 0xd800 && previousUnit <= 0xdbff && nextUnit >= 0xdc00 && nextUnit <= 0xdfff) return false;
    ids.add(boundary.id);
    end = boundary.end;
  }
  return end === text.length;
}
type Receipt = { status: number; body: Record<string, unknown> };
type ImageSummary = { name: string; mimeType: InputImageMimeType; byteLength: number };
export type ToolPreferences = Pick<DispatchSettings, "modelId" | "reasoningEffort"> & { timeoutMs?: number };
type ProjectRegistration = {
  id: string; name: string | null; cwd: string | null; archived: number; directoryIdentity: string | null;
};
type AssignmentOptions = DispatchSettings & { timeoutMs?: number; collectDiffs?: boolean };
export type HandoffMaterialSelection = {
  text?: string;
  candidateIds?: string[];
  includeTests?: true;
  inherit?: true;
  reuseFromAssignmentId?: string;
};
type HandoffMaterial = { text: string; sourceResultId: string };

const TASK_FIELDS = "id AS taskId, project_id AS projectId, objective, created_at AS createdAt";
const ASSIGNMENT_STATE = `a.id AS assignmentId, a.state, a.pid,
  a.started_at AS startedAt, a.cancelled_at AS cancelledAt, a.resolution, r.id AS resultId`;
const assignmentBodyColumns = "a.instruction, a.error, r.text AS resultText, b.boundaries AS resultMessageBoundaries";
const assignmentBodyJoins = `LEFT JOIN results r ON r.assignment_id = a.id
  LEFT JOIN result_message_boundaries b ON b.result_id = r.id`;
export const taskBodiesLimit = 24;
const taskBodyBudget = 256 * 1024;
const materialCandidateLifetimeMs = 7 * 24 * 60 * 60_000;
const materialCandidateGroupLimit = 128;
const materialCandidateFragmentLimit = 16;
const QUEUE_FIELDS = `a.id AS assignmentId, a.task_id AS taskId, t.project_id AS projectId,
  a.tool_id AS toolId, a.state, a.started_at AS startedAt, substr(a.instruction, 1, 120) AS instruction`;
type QueueEntry = Pick<Assignment, "assignmentId" | "taskId" | "toolId" | "state" | "startedAt" | "instruction"> &
  { projectId: string };
type ActiveSessionOccupant = { taskId: string; assignmentId: string; state: "starting" | "running" };
type QueueOccupancy = {
  blockerTaskId?: string; blockerAssignmentId?: string; activeSessionOccupant?: ActiveSessionOccupant;
};
const queuePageSize = 12;
const dispatchSessionJoins = `LEFT JOIN assignment_sessions s ON s.assignment_id = a.id
  LEFT JOIN session_forks f ON f.source_assignment_id = s.fork_from_assignment_id`;
// Use the native session ID across projects and launch scope migrations. A fork targets its parent until a branch exists.
const dispatchSessionId = "coalesce(a.execution_session_id, f.branch_session_id, s.requested_session_id)";
const occupiedAssignmentStates = "'starting', 'running', 'needs_check'";
const dispatchOccupants = `SELECT a.rowid AS ordinal, a.id, a.task_id, a.state, a.tool_id,
  ${dispatchSessionId} AS session_id
  FROM assignments a ${dispatchSessionJoins}
  WHERE a.state IN (${occupiedAssignmentStates})`;
const indexedExecutionOccupants = (tool: string, session: string) => `SELECT a.rowid AS ordinal, a.state
  FROM assignments a WHERE a.state IN (${occupiedAssignmentStates})
    AND a.tool_id = ${tool} AND a.execution_session_id = ${session}`;
const legacyOccupantCondition = `a.state IN (${occupiedAssignmentStates}) AND a.execution_session_id IS NULL`;
const indexedSessionOccupants = (tool: string, session: string) => `${indexedExecutionOccupants(tool, session)}
  UNION ALL
  SELECT a.rowid, a.state
  FROM assignments a ${dispatchSessionJoins}
  WHERE ${legacyOccupantCondition} AND a.tool_id = ${tool} AND ${dispatchSessionId} = ${session}`;
const overviewSections = ["attention", "active", "delivered"] as const;
type OverviewSection = typeof overviewSections[number];
type OverviewCursor = { priority: number; time: string; order: number };
type OverviewQuery = { section?: OverviewSection; cursor?: OverviewCursor };
type OverviewItem = Pick<Assignment, "assignmentId" | "taskId" | "toolId" | "state"> &
  Pick<Task, "projectId" | "objective"> & QueueOccupancy & {
    updatedAt: string; resultId?: string; queuePosition?: number;
  };
type OverviewPage = { items: OverviewItem[]; nextCursor: string | null };
type OverviewRow = Omit<OverviewItem, "resultId" | "queuePosition" | keyof QueueOccupancy> & {
  resultId: string | null; queuePosition: number | null;
  priority: number; sortTime: string; sortOrder: number;
};
const overviewPageSize = 30;
const imageStorageLimit = 32 * 1024 * 1024;
const imageUploadTtlMs = 24 * 60 * 60 * 1000;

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

const createProjectRegistrations = `
  CREATE TABLE IF NOT EXISTS project_registrations (
    id TEXT PRIMARY KEY,
    name TEXT,
    cwd TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    directory_identity TEXT,
    CHECK (cwd IS NULL OR name IS NOT NULL)
  );
`;

function canResumeSession({ state, toolId, sessionId }: Omit<SessionAssignment, "sessionScope">,
  sessionScope: string | null, resumeAccess?: ResumeAccess) {
  const access = state === "succeeded" && sessionId && sessionScope ? resumeAccess?.(toolId) : undefined;
  return Boolean(access && (sessionScope === access.scope || sessionScope === access.previousScope));
}

function taskVersionToken(taskId: string, revision: number) {
  return createHash("sha256").update(JSON.stringify([taskId, revision])).digest("hex");
}

export class Store {
  private readonly db: DatabaseSync;
  private readonly insertImageBlob: StatementSync;
  private readonly selectImageBlob: StatementSync;
  readonly push: PushStore;
  private readonly overviewInstance = randomUUID();

  constructor(path: string, pushEnabled = true) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, objective TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS tasks_project_id ON tasks(project_id, id);
      CREATE INDEX IF NOT EXISTS tasks_created_id ON tasks(created_at, id);
      CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id),
        tool_id TEXT NOT NULL, instruction TEXT NOT NULL,
        source_result_id TEXT REFERENCES results(id),
        source_start INTEGER, source_end INTEGER,
        material_text TEXT, material_source_result_id TEXT REFERENCES results(id),
        state TEXT NOT NULL CHECK (state IN (
          'queued', 'starting', 'running', 'succeeded', 'failed', 'needs_check', 'interrupted'
        )),
        error TEXT, pid INTEGER, started_at TEXT, resolution TEXT, cancelled_at TEXT, execution_session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS results (
        id TEXT PRIMARY KEY, assignment_id TEXT NOT NULL UNIQUE REFERENCES assignments(id),
        text TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS result_message_boundaries (
        result_id TEXT PRIMARY KEY REFERENCES results(id) ON DELETE CASCADE,
        boundaries TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS result_handoff_candidates (
        result_id TEXT PRIMARY KEY REFERENCES results(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS result_handoff_candidates_expiration ON result_handoff_candidates(expires_at);
      CREATE TABLE IF NOT EXISTS assignment_execution_checkpoints (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        stage TEXT,
        prompt_attempted INTEGER,
        stop_reason TEXT
      );
      CREATE INDEX IF NOT EXISTS assignments_task ON assignments(task_id);
      CREATE INDEX IF NOT EXISTS assignments_task_active ON assignments(task_id)
        WHERE state IN (${activeAssignmentStates});
      CREATE INDEX IF NOT EXISTS assignments_task_delivered_tool ON assignments(task_id, tool_id)
        WHERE state = 'succeeded';
      CREATE INDEX IF NOT EXISTS assignments_queue ON assignments(state) WHERE state = 'queued';
      CREATE INDEX IF NOT EXISTS assignments_needs_check ON assignments(state) WHERE state = 'needs_check';
      CREATE INDEX IF NOT EXISTS assignments_executing ON assignments(state) WHERE state IN ('starting', 'running');
      CREATE INDEX IF NOT EXISTS assignments_failures ON assignments(state) WHERE state = 'failed';
      CREATE INDEX IF NOT EXISTS assignments_tool ON assignments(tool_id);
      CREATE TABLE IF NOT EXISTS command_receipts (
        actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
        status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (actor, request_id)
      );
      CREATE TABLE IF NOT EXISTS assignment_sessions (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
        scope TEXT NOT NULL,
        requested_session_id TEXT,
        resume_from_assignment_id TEXT REFERENCES assignments(id),
        fork_from_assignment_id TEXT REFERENCES assignments(id),
        fork_delivered_from_assignment_id TEXT REFERENCES assignments(id),
        session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS assignment_sessions_lookup ON assignment_sessions(session_id, scope)
        WHERE session_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS session_forks (
        source_assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
        attempted_assignment_id TEXT NOT NULL REFERENCES assignments(id),
        branch_session_id TEXT
      );
      CREATE TABLE IF NOT EXISTS assignment_options (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
        model_id TEXT,
        reasoning_effort TEXT,
        timeout_ms INTEGER,
        session_options TEXT,
        collect_diffs INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS assignment_metrics (
        assignment_id TEXT PRIMARY KEY REFERENCES assignments(id),
        finished_at TEXT,
        telemetry TEXT,
        delivery_evidence TEXT,
        failure_stage TEXT,
        resume_conflict INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tool_preferences (
        project_id TEXT NOT NULL,
        tool_id TEXT NOT NULL,
        model_id TEXT,
        reasoning_effort TEXT,
        timeout_ms INTEGER,
        PRIMARY KEY (project_id, tool_id)
      );
      ${createProjectRegistrations}
      CREATE TABLE IF NOT EXISTS input_images (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
        name TEXT NOT NULL, mime_type TEXT NOT NULL, byte_length INTEGER NOT NULL,
        expires_at INTEGER NOT NULL, assignment_id TEXT UNIQUE REFERENCES assignments(id)
      );
      CREATE TABLE IF NOT EXISTS input_image_blobs (
        image_id TEXT PRIMARY KEY REFERENCES input_images(id) ON DELETE CASCADE, data BLOB NOT NULL
      );
      CREATE INDEX IF NOT EXISTS input_images_expiration ON input_images(expires_at)
        WHERE assignment_id IS NULL;
    `);
    this.transaction(() => {
      this.db.exec(`CREATE TABLE IF NOT EXISTS task_revisions (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL
      )`);
      // Keep the version in the same transaction even for changes from another connection.
      for (const table of ["assignments", "assignment_sessions", "results"]) {
        for (const [operation, row] of [["INSERT", "NEW"], ["UPDATE", "NEW"], ["DELETE", "OLD"]]) {
          const task = table === "assignments" ? `${row}.task_id`
            : `(SELECT task_id FROM assignments WHERE id = ${row}.assignment_id)`;
          this.db.exec(`CREATE TRIGGER IF NOT EXISTS task_revision_${table}_${operation}
            AFTER ${operation} ON ${table}
            BEGIN
              INSERT INTO task_revisions (task_id, revision) SELECT id, 1 FROM tasks WHERE id = ${task}
              ON CONFLICT(task_id) DO UPDATE SET revision = task_revisions.revision + 1;
            END`);
        }
      }
      const metrics = this.db.prepare("PRAGMA table_info(assignment_metrics)").all();
      if (!metrics.some(column => column.name === "delivery_evidence")) {
        this.db.exec("ALTER TABLE assignment_metrics ADD COLUMN delivery_evidence TEXT");
      }
      if (!metrics.some(column => column.name === "failure_stage")) {
        this.db.exec("ALTER TABLE assignment_metrics ADD COLUMN failure_stage TEXT");
      }
      if (!metrics.some(column => column.name === "resume_conflict")) {
        this.db.exec("ALTER TABLE assignment_metrics ADD COLUMN resume_conflict INTEGER NOT NULL DEFAULT 0");
      }
      const sessions = this.db.prepare("PRAGMA table_info(assignment_sessions)").all();
      if (!sessions.some(column => column.name === "fork_from_assignment_id")) {
        this.db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_from_assignment_id TEXT REFERENCES assignments(id)");
      }
      if (!sessions.some(column => column.name === "fork_delivered_from_assignment_id")) {
        this.db.exec("ALTER TABLE assignment_sessions ADD COLUMN fork_delivered_from_assignment_id TEXT REFERENCES assignments(id)");
      }
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS assignment_sessions_fork_source ON assignment_sessions(fork_from_assignment_id)
          WHERE fork_from_assignment_id IS NOT NULL;
      `);
      const columns = this.db.prepare("PRAGMA table_info(assignment_options)").all();
      if (!columns.some(column => column.name === "timeout_ms")) {
        this.db.exec("ALTER TABLE assignment_options ADD COLUMN timeout_ms INTEGER");
      }
      if (!columns.some(column => column.name === "session_options")) {
        this.db.exec("ALTER TABLE assignment_options ADD COLUMN session_options TEXT");
      }
      if (!columns.some(column => column.name === "collect_diffs")) {
        this.db.exec("ALTER TABLE assignment_options ADD COLUMN collect_diffs INTEGER NOT NULL DEFAULT 0");
      }
      const assignments = this.db.prepare("PRAGMA table_info(assignments)").all();
      if (!assignments.some(column => column.name === "execution_session_id")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN execution_session_id TEXT");
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS assignments_execution_session ON assignments(tool_id, execution_session_id)
        WHERE state IN (${occupiedAssignmentStates});
        CREATE INDEX IF NOT EXISTS assignments_failed_execution_session ON assignments(tool_id, execution_session_id)
        WHERE state IN ('failed', 'interrupted') AND execution_session_id IS NOT NULL;
        DROP INDEX IF EXISTS assignments_dispatch_occupants`);
      this.db.exec("DROP INDEX IF EXISTS one_workstation_slot");
      if (!assignments.some(column => column.name === "cancelled_at")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN cancelled_at TEXT");
      }
      if (!assignments.some(column => column.name === "source_start")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN source_start INTEGER");
      }
      if (!assignments.some(column => column.name === "source_end")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN source_end INTEGER");
      }
      if (!assignments.some(column => column.name === "material_text")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN material_text TEXT");
      }
      if (!assignments.some(column => column.name === "material_source_result_id")) {
        this.db.exec("ALTER TABLE assignments ADD COLUMN material_source_result_id TEXT REFERENCES results(id)");
      }
      const registrations = this.db.prepare("PRAGMA table_info(project_registrations)").all();
      if (!registrations.some(column => column.name === "directory_identity")) {
        this.db.exec(`
          ALTER TABLE project_registrations RENAME TO old_project_registrations;
          ${createProjectRegistrations}
          INSERT INTO project_registrations (rowid, id, name, cwd, archived)
            SELECT rowid, id, name, cwd, archived FROM old_project_registrations ORDER BY rowid;
          DROP TABLE old_project_registrations;
        `);
      }
      if (!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'overview_record_delivery_by_completion'").get()) {
        // Results and metrics are written before the successful state, in the same transaction.
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS overview_latest_deliveries (
            task_id TEXT PRIMARY KEY REFERENCES tasks(id),
            assignment_id TEXT NOT NULL REFERENCES assignments(id),
            delivered_at TEXT NOT NULL,
            assignment_order INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS overview_delivery_order ON overview_latest_deliveries(delivered_at DESC, assignment_order DESC);
          DROP TRIGGER IF EXISTS overview_record_delivery;
          DELETE FROM overview_latest_deliveries;
          INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
          SELECT t.id, a.id, coalesce(m.finished_at, a.started_at, t.created_at), a.rowid
          FROM tasks t JOIN assignments a ON a.rowid = (
            SELECT latest.rowid FROM assignments latest JOIN results r ON r.assignment_id = latest.id
            JOIN tasks owner ON owner.id = latest.task_id
            LEFT JOIN assignment_metrics metrics ON metrics.assignment_id = latest.id
            WHERE latest.task_id = t.id AND latest.state = 'succeeded'
            ORDER BY coalesce(metrics.finished_at, latest.started_at, owner.created_at) DESC, latest.rowid DESC LIMIT 1
          )
          LEFT JOIN assignment_metrics m ON m.assignment_id = a.id;

          CREATE TRIGGER overview_record_delivery_by_completion AFTER UPDATE OF state ON assignments
          WHEN NEW.state = 'succeeded' AND OLD.state <> 'succeeded'
          BEGIN
            INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
            SELECT t.id, NEW.id, coalesce(m.finished_at, NEW.started_at, t.created_at), NEW.rowid
            FROM tasks t JOIN results r ON r.assignment_id = NEW.id
            LEFT JOIN assignment_metrics m ON m.assignment_id = NEW.id
            WHERE t.id = NEW.task_id
            ON CONFLICT (task_id) DO UPDATE SET assignment_id = excluded.assignment_id,
              delivered_at = excluded.delivered_at, assignment_order = excluded.assignment_order
            WHERE (excluded.delivered_at, excluded.assignment_order) >
              (overview_latest_deliveries.delivered_at, overview_latest_deliveries.assignment_order);
          END;
        `);
      }
    });
    this.push = new PushStore(this.db, pushEnabled);
    this.db.exec("PRAGMA busy_timeout = 50");
    // Reuse these statements so SQLite retains at most one copy of a BLOB binding.
    this.insertImageBlob = this.db.prepare("INSERT INTO input_image_blobs (image_id, data) VALUES (?, ?)");
    this.selectImageBlob = this.db.prepare(`SELECT i.mime_type AS mimeType, b.data FROM input_images i
      LEFT JOIN input_image_blobs b ON b.image_id = i.id WHERE i.assignment_id = ?`);
  }

  close() { this.db.close(); }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  receipt(actor: string, requestId: string) {
    const row = this.db.prepare(
      "SELECT digest, status, body FROM command_receipts WHERE actor = ? AND request_id = ?"
    ).get(actor, requestId);
    return row && {
      digest: String(row.digest), status: Number(row.status),
      body: JSON.parse(String(row.body)) as Record<string, unknown>,
    };
  }

  command(actor: string, requestId: string, target: string, input: object, action: () => Receipt) {
    const digest = createHash("sha256").update(JSON.stringify(["POST", target, input])).digest("hex");
    return this.transaction(() => {
      const prior = this.receipt(actor, requestId);
      if (prior) {
        if (prior.digest !== digest) throw new RequestError(409, "请求标识已用于不同操作");
        return prior;
      }
      const result = action();
      this.db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?, ?)")
        .run(actor, requestId, digest, result.status, JSON.stringify(result.body));
      return result;
    });
  }

  projectRegistrations() {
    return this.db.prepare(`SELECT id, name, cwd, archived, directory_identity AS directoryIdentity
      FROM project_registrations ORDER BY rowid`).all() as ProjectRegistration[];
  }

  addProjectRegistration(id: string, name: string, cwd: string, directoryIdentity: string) {
    this.db.prepare("INSERT INTO project_registrations (id, name, cwd, directory_identity) VALUES (?, ?, ?, ?)")
      .run(id, name, cwd, directoryIdentity);
  }

  confirmProjectDirectory(id: string, directoryIdentity: string) {
    this.db.prepare("UPDATE project_registrations SET directory_identity = ? WHERE id = ? AND directory_identity IS NULL")
      .run(directoryIdentity, id);
  }

  renameProjectRegistration(id: string, name: string) {
    this.db.prepare(`INSERT INTO project_registrations (id, name) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name`).run(id, name);
  }

  setProjectArchived(id: string, archived: boolean) {
    if (archived && this.db.prepare(`
      SELECT 1 FROM assignments a JOIN tasks t ON t.id = a.task_id
      WHERE t.project_id = ? AND a.state IN ('queued', 'starting', 'running', 'needs_check')
      LIMIT 1
    `).get(id)) {
      throw new RequestError(409, "项目有排队、运行或待核对的派发，处理完成后再归档", "PROJECT_BUSY");
    }
    this.db.prepare(`INSERT INTO project_registrations (id, archived) VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET archived = excluded.archived`).run(id, Number(archived));
  }

  private discardExpiredImages(now: number) {
    this.db.prepare(`DELETE FROM input_images WHERE id IN (
      SELECT id FROM input_images WHERE assignment_id IS NULL AND expires_at <= ? ORDER BY expires_at LIMIT 4
    )`).run(now);
  }

  uploadImage(projectId: string, name: string, mimeType: InputImageMimeType, data: Uint8Array) {
    const now = Date.now();
    const imageId = randomUUID();
    const byteLength = data.byteLength;
    const stored = this.transaction(() => {
      this.discardExpiredImages(now);
      const used = this.db.prepare(`SELECT COALESCE(SUM(i.byte_length), 0) AS used
        FROM input_image_blobs b CROSS JOIN input_images i ON i.id = b.image_id`).get();
      if (Number(used?.used) + byteLength > imageStorageLimit) return false;
      this.db.prepare(`INSERT INTO input_images (id, project_id, name, mime_type, byte_length, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(imageId, projectId, name, mimeType, byteLength, now + imageUploadTtlMs);
      this.insertImageBlob.run(imageId, data);
      return true;
    });
    if (!stored) throw new RequestError(409, "工作机的截图暂存空间已满，请等待现有派发结束后重试");
    return { imageId, name, mimeType, byteLength };
  }

  private bindImage(imageId: string, projectId: string, assignmentId: string) {
    const result = this.db.prepare(`UPDATE input_images SET assignment_id = ?
      WHERE id = ? AND project_id = ? AND expires_at > ? AND assignment_id IS NULL
        AND EXISTS (SELECT 1 FROM input_image_blobs WHERE image_id = input_images.id)`)
      .run(assignmentId, imageId, projectId, Date.now());
    if (!result.changes) throw new RequestError(422, "截图已使用、过期或不属于当前项目，请重新附图",
      "INPUT_IMAGE_UNAVAILABLE");
  }

  assignmentImage(id: string) {
    const row = this.selectImageBlob.get(id) as { mimeType: InputImageMimeType; data: Uint8Array | null } | undefined;
    if (!row) return;
    if (!row.data) throw new Error("本次派发的截图数据不可用");
    return { mimeType: row.mimeType, data: row.data };
  }

  private releaseImage(id: string) {
    this.db.prepare(`DELETE FROM input_image_blobs
      WHERE image_id = (SELECT id FROM input_images WHERE assignment_id = ?)`).run(id);
  }

  searchHistory(query: HistoryQuery) { return searchHistory(this.db, query); }

  recentTasks() {
    return this.db.prepare(`
      SELECT t.id AS taskId, t.project_id AS projectId, substr(t.objective, 1, 160) AS objective,
        t.created_at AS createdAt, a.id AS latestAssignmentId, a.tool_id AS latestToolId, a.state AS latestState,
        a.cancelled_at AS latestCancelledAt, m.finished_at AS latestFinishedAt
      FROM tasks t
      LEFT JOIN assignments a ON a.rowid = ${taskStatusAssignment}
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      ORDER BY t.rowid DESC LIMIT 50
    `).all() as (Task & {
      latestAssignmentId: string | null; latestToolId: string | null; latestState: string | null;
      latestCancelledAt: string | null; latestFinishedAt: string | null;
    })[];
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
      const { count: queuedCount, changes, dataVersion } = this.db.prepare(`
        SELECT count(*) AS count, total_changes() AS changes,
          (SELECT data_version FROM pragma_data_version) AS dataVersion
        FROM assignments WHERE state = 'queued'
      `).get() as { count: number; changes: number; dataVersion: number };
      const snapshotAt = new Date().toISOString();
      const sections: Partial<Record<OverviewSection, OverviewPage>> = {};
      const projects = JSON.stringify(recoverableProjectIds);
      const projectRevision = createHash("sha256").update(projects).digest("base64url");
      const snapshotRevision = `${this.overviewInstance}:${changes}:${dataVersion}:${projectRevision}`;
      for (const section of query.section ? [query.section] : overviewSections) {
        sections[section] = this.overviewPage(section, projects, query.cursor);
      }
      return { snapshotAt, snapshotRevision, queuedCount, sections };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private overviewPage(section: OverviewSection, projects: string, cursor?: OverviewCursor): OverviewPage {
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
    const blockers = this.queuedOccupancy(page.filter(row => row.queuePosition !== null).map(row => row.assignmentId));
    return {
      items: page.map(row => {
        const { priority, sortTime, sortOrder, resultId, queuePosition, ...item } = row;
        return { ...item,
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
      WHERE NOT EXISTS (SELECT 1 FROM assignments o WHERE o.state IN ('starting', 'running', 'needs_check')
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

  toolActivity(toolId: string, projectId?: string) {
    const condition = projectId === undefined ? "" : "AND t.project_id = ?";
    const params = projectId === undefined ? [toolId] : [toolId, projectId];
    // Start with the project's tasks so the aggregate doesn't scan every assignment for this tool.
    const activitySource = projectId === undefined
      ? "assignments a JOIN tasks t ON t.id = a.task_id"
      : "tasks t CROSS JOIN assignments a INDEXED BY assignments_task ON a.task_id = t.id";
    const activity = this.db.prepare(`
      SELECT count(*) AS total,
        count(*) FILTER (WHERE a.state = 'queued') AS queued,
        count(*) FILTER (WHERE a.state IN ('starting', 'running')) AS running,
        count(*) FILTER (WHERE a.state = 'succeeded') AS succeeded,
        count(*) FILTER (WHERE a.state = 'failed') AS failed,
        count(*) FILTER (WHERE a.state = 'needs_check') AS needsCheck,
        count(*) FILTER (WHERE a.state = 'interrupted' AND a.cancelled_at IS NULL) AS interrupted,
        count(*) FILTER (WHERE a.cancelled_at IS NOT NULL) AS cancelled
      FROM ${activitySource}
      WHERE a.tool_id = ? ${condition}
    `).get(...params);
    const recent = this.db.prepare(`
      SELECT a.id AS assignmentId, a.task_id AS taskId, a.state, a.error, a.started_at AS startedAt,
        a.cancelled_at AS cancelledAt,
        substr(t.objective, 1, 160) AS objective, t.project_id AS projectId,
        m.finished_at AS finishedAt, m.telemetry, o.model_id AS modelId,
        o.reasoning_effort AS reasoningEffort, o.session_options AS sessionOptions
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      LEFT JOIN assignment_options o ON o.assignment_id = a.id
      WHERE a.tool_id = ? ${condition}
      ORDER BY a.rowid DESC LIMIT 20
    `).all(...params).map(({ telemetry, sessionOptions, ...row }) => ({
      ...row,
      telemetry: telemetry === null ? null : JSON.parse(String(telemetry)) as ToolTelemetry,
      sessionOptions: sessionOptions === null ? null : JSON.parse(String(sessionOptions)) as Record<string, string>,
    }));
    return { activity, recent };
  }

  toolPreferences(projectId: string, toolId: string): ToolPreferences {
    const row = this.db.prepare(`
      SELECT model_id AS modelId, reasoning_effort AS reasoningEffort, timeout_ms AS timeoutMs
      FROM tool_preferences WHERE project_id = ? AND tool_id = ?
    `).get(projectId, toolId) as ToolPreferences | undefined;
    return {
      modelId: row?.modelId ?? undefined,
      reasoningEffort: row?.reasoningEffort ?? undefined,
      timeoutMs: row?.timeoutMs ?? undefined,
    };
  }

  saveToolPreferences(projectId: string, toolId: string, preferences: ToolPreferences) {
    this.db.prepare(`
      INSERT INTO tool_preferences (project_id, tool_id, model_id, reasoning_effort, timeout_ms)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, tool_id) DO UPDATE SET model_id = excluded.model_id,
        reasoning_effort = excluded.reasoning_effort, timeout_ms = excluded.timeout_ms
    `).run(projectId, toolId, preferences.modelId ?? null, preferences.reasoningEffort ?? null, preferences.timeoutMs ?? null);
    return preferences;
  }

  task(taskId: string) {
    const row = this.db.prepare(`SELECT ${TASK_FIELDS} FROM tasks WHERE id = ?`).get(taskId);
    if (!row) throw new RequestError(404, "找不到任务");
    return row as Task;
  }

  private readTaskBodies(taskId: string, ids: string[], explicit: boolean) {
    const bodies = new Map<string, { assignmentId: string; instruction: string; error: string | null;
      result: Result | null; deliveryEvidence: DeliveryEvidence | null }>();
    if (!ids.length) return bodies;
    const sizes = this.db.prepare(`SELECT a.id AS id,
        octet_length(a.instruction) + coalesce(octet_length(a.error), 0) +
        coalesce(octet_length(r.text), 0) + coalesce(octet_length(b.boundaries), 0) +
        coalesce(octet_length(m.delivery_evidence), 0) AS bytes
      FROM assignments a ${assignmentBodyJoins}
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.id IN (${ids.map(() => "?").join(",")})`)
      .all(taskId, ...ids) as { id: string; bytes: number }[];
    const sizesById = new Map(sizes.map(({ id, bytes }) => [id, bytes]));
    const read = this.db.prepare(`SELECT a.id AS assignmentId, r.id AS resultId, ${assignmentBodyColumns},
      m.delivery_evidence AS deliveryEvidence
      FROM assignments a ${assignmentBodyJoins} LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.id = ?`);
    let remaining = taskBodyBudget;
    for (const id of ids) {
      const bytes = sizesById.get(id);
      if (bytes === undefined) continue;
      // Large single turns stay accessible through an explicit body request.
      const firstExplicit = explicit && !bodies.size;
      if (bytes > remaining && !firstExplicit) {
        if (explicit) break;
        continue;
      }
      const { assignmentId, instruction, error, resultId, resultText, resultMessageBoundaries, deliveryEvidence } =
        read.get(taskId, id) as BodyRow;
      const body = { assignmentId, instruction, error, result: assignmentResult(resultId, resultText, resultMessageBoundaries),
        deliveryEvidence: deliveryEvidence === null ? null : JSON.parse(deliveryEvidence) as DeliveryEvidence };
      const encodedSize = bytes > remaining ? bytes : Buffer.byteLength(JSON.stringify(body)) + 1;
      if (encodedSize > remaining && !firstExplicit) {
        if (explicit) break;
        continue;
      }
      bodies.set(id, body);
      remaining -= encodedSize;
      if (remaining <= 0) break;
    }
    return bodies;
  }

  taskBodies(taskId: string, ids: string[]) {
    this.db.exec("BEGIN");
    try {
      const { version } = this.taskStatus(taskId);
      const idsToRead = [...new Set(ids)].slice(0, taskBodiesLimit);
      return { version, bodies: [...this.readTaskBodies(taskId, idsToRead, true).values()] };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  taskDetail(taskId: string, forkAccess?: SessionScopes & { toolId: string }, resumeAccess?: ResumeAccess,
    compact?: { anchorId?: string }) {
    this.db.exec("BEGIN");
    try {
      const task = this.task(taskId);
      const assignments = this.db.prepare(`
        SELECT ${ASSIGNMENT_STATE}, a.task_id AS taskId, a.tool_id AS toolId,
          ${compact ? "" : `${assignmentBodyColumns},`}
          a.source_result_id AS sourceResultId, a.source_start AS sourceStart, a.source_end AS sourceEnd,
          s.session_id AS sessionId, s.scope AS sessionScope, s.resume_from_assignment_id AS resumeFromAssignmentId,
          CASE WHEN a.state IN (${activeAssignmentStates}) THEN ${dispatchSessionId} END AS targetSessionId,
          CASE WHEN s.fork_from_assignment_id IS NOT NULL THEN coalesce(s.session_id,
            CASE WHEN a.execution_session_id = f.branch_session_id OR a.state IN (${activeAssignmentStates})
              THEN f.branch_session_id END)
            ELSE coalesce(s.session_id, a.execution_session_id, s.requested_session_id) END AS conversationSessionId,
          s.fork_from_assignment_id AS forkFromAssignmentId,
          a.state IN (${activeAssignmentStates}) AND s.fork_from_assignment_id IS NOT NULL
            AND f.branch_session_id IS NULL AS sessionTargetUnconfirmed,
          s.requested_session_id IS NOT NULL AS resumed,
          o.model_id AS modelId, o.reasoning_effort AS reasoningEffort, o.session_options AS sessionOptions,
          o.timeout_ms AS timeoutMs, m.finished_at AS finishedAt, m.telemetry,
          ${compact ? "NULL" : "m.delivery_evidence"} AS deliveryEvidence,
          m.failure_stage AS failureStage, m.resume_conflict AS resumeConflict,
          i.name AS imageName, i.mime_type AS imageMimeType, i.byte_length AS imageByteLength,
          a.material_source_result_id IS NOT NULL AS hasMaterial,
          c.updated_at AS checkpointUpdatedAt, c.stage AS checkpointStage, c.prompt_attempted AS checkpointPromptAttempted,
          c.stop_reason AS checkpointStopReason
        FROM assignments a ${compact ? "LEFT JOIN results r ON r.assignment_id = a.id" : assignmentBodyJoins}
        ${dispatchSessionJoins}
        LEFT JOIN assignment_options o ON o.assignment_id = a.id
        LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
        LEFT JOIN input_images i ON i.assignment_id = a.id
        LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id = a.id AND a.state = 'needs_check'
        WHERE a.task_id = ? ORDER BY a.rowid
      `).all(taskId) as (Omit<Assignment, "instruction" | "error"> &
        Partial<Omit<BodyRow, "assignmentId" | "resultId">> & {
        resultId: string | null; sessionId: string | null; sessionScope: string | null;
        targetSessionId: string | null; conversationSessionId: string | null;
        resumeFromAssignmentId: string | null; forkFromAssignmentId: string | null;
        resumed: 0 | 1; sessionTargetUnconfirmed: 0 | 1;
        modelId: string | null; reasoningEffort: string | null; sessionOptions: string | null;
        timeoutMs: number | null; finishedAt: string | null; telemetry: string | null; deliveryEvidence: string | null;
        failureStage: ToolFailureStage | null; resumeConflict: 0 | 1 | null;
        imageName: string | null; imageMimeType: ImageSummary["mimeType"] | null; imageByteLength: number | null;
        hasMaterial: 0 | 1;
        checkpointUpdatedAt: string | null; checkpointStage: ToolFailureStage | null; checkpointPromptAttempted: 1 | null;
        checkpointStopReason: string | null;
      })[];
      const anchor = compact?.anchorId && assignments.find(({ assignmentId, resultId }) =>
        assignmentId === compact.anchorId || resultId === compact.anchorId);
      const bodyIds = compact ? assignments.slice(-taskBodiesLimit).reverse().map(({ assignmentId }) => assignmentId) : [];
      if (anchor) {
        const index = bodyIds.indexOf(anchor.assignmentId);
        if (index >= 0) bodyIds.splice(index, 1);
        bodyIds.unshift(anchor.assignmentId);
        if (bodyIds.length > taskBodiesLimit) bodyIds.pop();
      }
      const bodies = compact ? this.readTaskBodies(taskId, bodyIds, false) : undefined;
      return {
        ...task, version: this.taskVersion(taskId), ...(compact ? { view: "compact" as const } : {}),
        assignments: assignments.map(({ resultId, resultText, resultMessageBoundaries, conversationSessionId,
          resumed, sessionTargetUnconfirmed, telemetry, sessionOptions, deliveryEvidence,
          imageName, imageMimeType, imageByteLength, sourceStart, sourceEnd, hasMaterial,
          failureStage, resumeConflict, forkFromAssignmentId, sessionScope, checkpointUpdatedAt, checkpointStage,
          checkpointPromptAttempted, checkpointStopReason, ...item }, index) => {
          const recovery = forkAccess?.toolId === item.toolId && (item.state === "failed" || item.state === "interrupted")
            ? this.forkRecovery(taskId, item.toolId, item.assignmentId, forkAccess) : undefined;
          const status = recovery?.attempt
            ? recovery.attempt.branchSessionId ? "created" as const : !recovery.active ? "unknown" as const : undefined
            : undefined;
          const body = bodies?.get(item.assignmentId);
          return {
            ...item,
            ...(compact ? { turn: index + 1, bodiesLoaded: body !== undefined } : {}),
            ...(body ? { instruction: body.instruction, error: body.error } : {}),
            conversationKey: conversationSessionId === null ? null : JSON.stringify([item.toolId, conversationSessionId]),
            canResume: canResumeSession(item, sessionScope, resumeAccess),
            ...(sessionTargetUnconfirmed ? { sessionTargetUnconfirmed: true } : {}),
            sourceRange: sourceStart !== null && sourceEnd !== null ? { start: sourceStart, end: sourceEnd } : null,
            resumed: Boolean(resumed),
            telemetry: telemetry === null ? null : JSON.parse(telemetry) as ToolTelemetry,
            deliveryEvidence: body ? body.deliveryEvidence : deliveryEvidence === null ? null : JSON.parse(deliveryEvidence) as DeliveryEvidence,
            sessionOptions: sessionOptions === null ? null : JSON.parse(sessionOptions) as Record<string, string>,
            result: body ? body.result : assignmentResult(resultId, resultText, resultMessageBoundaries),
            image: imageName === null ? null : { name: imageName, mimeType: imageMimeType, byteLength: imageByteLength },
            ...(hasMaterial ? { hasMaterial: true } : {}),
            ...(failureStage ? { failureStage } : {}),
            ...(checkpointUpdatedAt ? { executionCheckpoint: {
              updatedAt: checkpointUpdatedAt, stage: checkpointStage, promptAttempted: checkpointPromptAttempted ? true : null,
              stopReason: checkpointStopReason, pid: item.pid, processGroupStatus: observeProcessGroup(item.pid),
            } } : {}),
            ...(resumeConflict ? { resumeConflict: true } : {}),
            ...(forkFromAssignmentId ? { forkFromAssignmentId } : {}),
            ...(status ? { forkStatus: status } : {}),
            ...(recovery && !recovery.active && status !== "unknown" ? {
              canFork: true,
              forkTargetSessionId: recovery.attempt?.branchSessionId ?? recovery.parentSessionId,
            } : {}),
          };
        }),
      };
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  taskVersion(taskId: string) {
    const row = this.db.prepare("SELECT revision FROM task_revisions WHERE task_id = ?").get(taskId);
    return taskVersionToken(taskId, Number(row?.revision ?? 0));
  }

  taskStatus(taskId: string) {
    const row = this.db.prepare(`
      SELECT t.project_id AS projectId, coalesce(v.revision, 0) AS revision,
        EXISTS(SELECT 1 FROM assignments WHERE task_id = t.id AND state IN (${activeAssignmentStates})) AS active
      FROM tasks t LEFT JOIN task_revisions v ON v.task_id = t.id WHERE t.id = ?
    `).get(taskId);
    if (!row) throw new RequestError(404, "找不到任务");
    return { projectId: String(row.projectId), version: taskVersionToken(taskId, Number(row.revision)), active: Boolean(row.active) };
  }

  hasDeliveredSession(taskId: string, toolId: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.tool_id = ? AND a.state = 'succeeded' AND s.session_id IS NOT NULL LIMIT 1
    `).get(taskId, toolId));
  }

  recentResumeMatches(taskId: string, expectedVersion: string, toolId: string, assignmentId: string,
    resumeAccess: ResumeAccess) {
    if (this.taskVersion(taskId) !== expectedVersion) return false;
    const sessionFields = "a.state, a.tool_id AS toolId, s.session_id AS sessionId, s.scope AS sessionScope";
    const source = this.db.prepare(`
      SELECT ${sessionFields} FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.id = ?
    `);
    const picked = source.get(taskId, assignmentId) as SessionAssignment | undefined;
    if (!picked || picked.toolId !== toolId || !canResumeSession(picked, picked.sessionScope, resumeAccess)) return false;
    let latestOrdinal = 0;
    for (const row of this.db.prepare(`
      SELECT ${sessionFields}, a.rowid AS ordinal FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.state = 'succeeded' AND s.session_id IS NOT NULL ORDER BY a.rowid DESC
    `).iterate(taskId)) {
      const item = row as SessionAssignment & { ordinal: number };
      if (canResumeSession(item, item.sessionScope, resumeAccess)) {
        if (item.toolId !== toolId || item.sessionId !== picked.sessionId) return false;
        latestOrdinal = item.ordinal;
        break;
      }
    }
    const unresolved = this.db.prepare(`
      SELECT 1
      FROM assignments a ${dispatchSessionJoins}
      WHERE a.task_id = ? AND a.rowid > ? AND a.state IN (${activeAssignmentStates})
        AND (a.tool_id <> ? OR ${dispatchSessionId} IS NOT ?
          OR (s.fork_from_assignment_id IS NOT NULL AND f.branch_session_id IS NULL))
      LIMIT 1
    `).get(taskId, latestOrdinal, toolId, picked.sessionId);
    return !unresolved;
  }

  material(taskId: string, assignmentId: string) {
    return this.db.prepare(`SELECT material_text AS text, material_source_result_id AS sourceResultId
      FROM assignments WHERE task_id = ? AND id = ?
        AND material_text IS NOT NULL AND material_source_result_id IS NOT NULL
    `).get(taskId, assignmentId) as HandoffMaterial | undefined;
  }

  sourceAssignment(taskId: string, resultId: string) {
    return this.db.prepare(`SELECT a.id AS assignmentId, m.delivery_evidence AS deliveryEvidence
      FROM results r JOIN assignments a ON a.id = r.assignment_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND r.id = ? AND a.state = 'succeeded'
    `).get(taskId, resultId) as { assignmentId: string; deliveryEvidence: string | null } | undefined;
  }

  materialCandidates(taskId: string, resultId: string) {
    const row = this.db.prepare(`SELECT c.payload, c.expires_at AS expiresAt
      FROM result_handoff_candidates c JOIN results r ON r.id = c.result_id
      JOIN assignments a ON a.id = r.assignment_id
      WHERE a.task_id = ? AND a.state = 'succeeded' AND c.result_id = ? AND c.expires_at > ?
    `).get(taskId, resultId, Date.now()) as { payload: string; expiresAt: number } | undefined;
    if (!row) return undefined;
    return { ...JSON.parse(row.payload) as DiffCandidates, expiresAt: new Date(row.expiresAt).toISOString() };
  }

  pruneMaterialCandidates(now = Date.now()) {
    this.db.prepare("DELETE FROM result_handoff_candidates WHERE expires_at <= ?").run(now);
  }

  private saveMaterialCandidates(resultId: string, diff: DiffCandidates) {
    const candidates: DiffCandidates["candidates"] = [];
    let bytes = 0;
    for (const candidate of diff.candidates) {
      const size = Buffer.byteLength(candidate.path) + Buffer.byteLength(candidate.text);
      if (candidates.length === materialCandidateFragmentLimit || bytes + size > handoffMaterialByteLimit) break;
      candidates.push(candidate);
      bytes += size;
    }
    const truncated = diff.truncated || candidates.length !== diff.candidates.length;
    if (!candidates.length && !truncated) return;
    const now = Date.now();
    this.pruneMaterialCandidates(now);
    this.db.prepare("INSERT INTO result_handoff_candidates VALUES (?, ?, ?)")
      .run(resultId, now + materialCandidateLifetimeMs, JSON.stringify({ candidates, truncated }));
    this.db.prepare(`DELETE FROM result_handoff_candidates WHERE rowid IN (
      SELECT rowid FROM result_handoff_candidates ORDER BY expires_at DESC, rowid DESC LIMIT -1 OFFSET ?
    )`).run(materialCandidateGroupLimit);
  }

  sessionPreview(projectId: string, toolId: string, scope: string, sessionId: string, previousScope?: string) {
    const limit = 4096;
    const row = this.db.prepare(`
      SELECT substr(CAST(r.text AS BLOB), 1, ?) AS bytes, a.task_id AS taskId, a.id AS assignmentId, m.finished_at AS finishedAt
      FROM assignment_sessions s JOIN assignments a ON s.assignment_id = a.id
      JOIN tasks t ON t.id = a.task_id JOIN results r ON r.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE t.project_id = ? AND a.tool_id = ? AND s.scope IN (?, ?) AND s.session_id = ? AND a.state = 'succeeded'
      ORDER BY COALESCE(m.finished_at, a.started_at) DESC, a.rowid DESC LIMIT 1
    `).get((limit + 1) * 4, projectId, toolId, scope, previousScope ?? null, sessionId) as
      { bytes: Uint8Array; taskId: string; assignmentId: string; finishedAt: string | null } | undefined;
    if (!row) return null;
    const { bytes, ...source } = row;
    const characters = Array.from(Buffer.from(bytes).toString("utf8"));
    return { ...source, text: characters.slice(0, limit).join(""), truncated: characters.length > limit };
  }

  sessionTelemetry(projectId: string, toolId: string, scope: string, sessionId: string, previousScope?: string) {
    const rows = this.db.prepare(`
      WITH executions AS (
        SELECT a.id, a.rowid AS ordinal, a.started_at, 0 AS manuallyResolved
        FROM assignment_sessions s JOIN assignments a ON s.assignment_id = a.id
        JOIN tasks t ON t.id = a.task_id
        WHERE t.project_id = $project AND a.tool_id = $tool AND a.state = 'succeeded'
          AND s.session_id = $session AND s.scope IN ($scope, $previous)
        UNION ALL
        SELECT a.id, a.rowid AS ordinal, a.started_at, a.resolution IS NOT NULL
        FROM assignments a JOIN tasks t ON t.id = a.task_id
        JOIN assignment_sessions s ON s.assignment_id = a.id
        WHERE t.project_id = $project AND a.tool_id = $tool AND a.state IN ('failed', 'interrupted')
          AND a.execution_session_id = $session
          AND s.scope IN ($scope, $previous, $fork, $previousFork)
      )
      SELECT m.telemetry, (e.manuallyResolved AND m.finished_at IS NULL) AS unobserved,
        COALESCE(m.finished_at, e.started_at) AS finishedAt
      FROM executions e LEFT JOIN assignment_metrics m ON m.assignment_id = e.id
      WHERE unobserved OR json_type(m.telemetry, '$.context') = 'object'
        OR json_type(m.telemetry, '$.sessionSettings') = 'object' OR json_extract(m.telemetry, '$.contextInvalidated') = 1
      ORDER BY finishedAt DESC, e.ordinal DESC
    `).iterate({ $project: projectId, $tool: toolId, $session: sessionId, $scope: scope, $previous: previousScope ?? null,
      $fork: forkSessionScope(scope), $previousFork: previousScope ? forkSessionScope(previousScope) : null });
    let finishedAt: string | null = null;
    let modelId: string | null = null;
    let newest = true;
    function* samples() {
      for (const row of rows) {
        const sample: ToolTelemetry = row.unobserved
          ? { contextInvalidated: true } : JSON.parse(String(row.telemetry)) as ToolTelemetry;
        if (newest) {
          newest = false;
          finishedAt = typeof row.finishedAt === "string" ? row.finishedAt : null;
          modelId = sample.sessionSettings?.source === "ACP" ? sample.sessionSettings.modelId ?? null : null;
        }
        yield sample;
      }
    }
    const telemetry = latestSessionTelemetry(samples());
    return { telemetry, finishedAt, modelId };
  }

  private freezeMaterial(taskId: string, sourceResultId: string, sourceRange: SourceRange | undefined,
    selection: HandoffMaterialSelection): HandoffMaterial {
    const source = this.sourceAssignment(taskId, sourceResultId);
    if (!source) throw new RequestError(400, "来源结果必须是本任务已发布的成功答复");
    if (selection.inherit || selection.reuseFromAssignmentId) {
      const reuse = selection.reuseFromAssignmentId;
      const assignmentId = reuse ?? source.assignmentId;
      if (reuse && !this.db.prepare(`SELECT 1 FROM assignments
        WHERE id = ? AND task_id = ? AND state = 'failed' AND source_result_id = ?
          AND source_start IS ? AND source_end IS ?
      `).get(reuse, taskId, sourceResultId, sourceRange?.start ?? null, sourceRange?.end ?? null)) {
        throw new RequestError(400, "失败派发的材料与当前交接来源不一致");
      }
      const saved = this.material(taskId, assignmentId);
      if (!saved || !this.sourceAssignment(taskId, saved.sourceResultId)) {
        throw new RequestError(400, "原固定材料不可用，请重新选择");
      }
      return saved;
    }
    const candidates = selection.candidateIds?.length ? this.materialCandidates(taskId, sourceResultId) : undefined;
    const selected = (selection.candidateIds ?? []).map(id => {
      const candidate = candidates?.candidates.find(item => item.id === id);
      if (!candidate) throw new RequestError(400, "工具差异片段已失效，请重新选择或手动补充");
      return candidate;
    });
    const evidence: DeliveryEvidence | undefined = selection.includeTests && source.deliveryEvidence
      ? JSON.parse(source.deliveryEvidence) : undefined;
    if (selection.includeTests && !evidence?.tests.length) throw new RequestError(400, "来源没有可引用的测试证据");
    const materialText = handoffMaterialText(selection.text, selected, evidence?.tests ?? [],
      Boolean((selected.length && candidates?.truncated) || evidence?.truncated));
    if (!materialText) throw new RequestError(400, "请选择要固定的交接材料");
    return { text: materialText, sourceResultId };
  }

  createTask(projectId: string, toolId: string, instruction: string, resume?: ResumeTarget,
    settings?: DispatchSettings, defaultTimeoutMs?: number, imageId?: string, collectDiffs?: boolean) {
    const taskId = randomUUID();
    this.db.prepare("INSERT INTO tasks VALUES (?, ?, ?, ?)")
      .run(taskId, projectId, instruction, new Date().toISOString());
    return this.enqueue(taskId, toolId, instruction, null, resume, settings, defaultTimeoutMs, imageId, undefined, { collectDiffs });
  }

  enqueue(taskId: string, toolId: string, instruction: string, sourceResultId: string | null,
    resume?: ResumeTarget, settings?: DispatchSettings, defaultTimeoutMs?: number, imageId?: string,
    sourceRange?: SourceRange, options?: { collectDiffs?: boolean; material?: HandoffMaterialSelection }) {
    const { projectId, objective } = this.task(taskId);
    let material: HandoffMaterial | undefined;
    if (sourceRange && (!sourceResultId || resume)) {
      throw new RequestError(400, "选段需要来源结果，并使用新会话交接");
    }
    if (options?.material && (!sourceResultId || resume)) throw new RequestError(400, "固定材料需要来源结果与新会话交接");
    if (sourceResultId) {
      const row = this.db.prepare(`
        SELECT ${sourceRange || options?.material ? "r.text" : "1"} FROM results r JOIN assignments a ON a.id = r.assignment_id
        WHERE r.id = ? AND a.task_id = ? AND a.state = 'succeeded'
      `).get(sourceResultId, taskId);
      if (!row) {
        if (options?.material?.candidateIds?.length) throw new RequestError(404, "找不到可引用的来源结果");
        throw new RequestError(400, "来源结果必须是本任务已发布的成功答复");
      }
      if (sourceRange && !isValidSourceRange(String(row.text), sourceRange)) {
        throw new RequestError(400, "选段范围无效，请重新选择来源文字");
      }
      if (options?.material) {
        material = this.freezeMaterial(taskId, sourceResultId, sourceRange, options.material);
        if (Buffer.byteLength(material.text) > handoffMaterialByteLimit) {
          throw new RequestError(400, "固定材料超出 32 KiB，请缩小选择范围");
        }
        const prompt = formatHandoffPrompt(objective, handoffSourceText(String(row.text), sourceRange), instruction, material.text);
        if (Buffer.byteLength(prompt) > handoffPromptByteLimit) {
          throw new RequestError(400, "交接正文超出 128 KiB，请缩小引用范围");
        }
      }
    }
    let requestedSessionId = resume?.sessionId;
    if (resume?.resumeFromAssignmentId) {
      const row = this.db.prepare(`
        SELECT s.session_id AS sessionId FROM assignments a
        JOIN assignment_sessions s ON s.assignment_id = a.id
        WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ?
          AND a.state = 'succeeded' AND s.scope IN (?, ?) AND s.session_id IS NOT NULL
      `).get(resume.resumeFromAssignmentId, taskId, toolId, resume.scope, resume.previousScope ?? null);
      if (!row) throw new RequestError(400, "续聊来源必须是本任务同一工具已交付的可恢复会话");
      requestedSessionId = String(row.sessionId);
    }
    let forkRootId: string | null = null;
    let forkDeliveredFromId: string | null = null;
    let existingBranchId: string | null = null;
    if (resume?.forkFromAssignmentId) {
      const recovery = this.forkRecovery(taskId, toolId, resume.forkFromAssignmentId, resume);
      if (!recovery) throw new RequestError(400, "分叉来源必须是本任务同一工具恢复失败的会话或其已保存分支");
      if (recovery.active) throw new RequestError(409, "该会话已有分叉派发在排队、执行或待核对", "FORK_REJECTED");
      if (recovery.attempt && !recovery.attempt.branchSessionId) throw new RequestError(409, forkUnknownMessage, "FORK_REJECTED");
      requestedSessionId = recovery.parentSessionId;
      forkRootId = recovery.rootId;
      forkDeliveredFromId = recovery.deliveredFromId;
      existingBranchId = recovery.attempt?.branchSessionId ?? null;
    }
    if (settings?.expectedSessionModelId) {
      const target = forkRootId ? existingBranchId : requestedSessionId;
      if (!resume || !target || settings.modelId || (!settings.reasoningEffort && !settings.sessionOptions)) {
        throw new RequestError(400, "只有沿用已有会话模型并指定档位时才可核对会话模型");
      }
      const state = this.queueSessionState(toolId, target, true);
      const model = state ? undefined : this.sessionTelemetry(projectId, toolId, resume.scope, target, resume.previousScope)
        .modelId;
      if (model !== settings.expectedSessionModelId) {
        throw new RequestError(409, state ? "当前会话仍有派发，请等它结束后核对设置。"
          : "会话模型已变更或无法确认，请重新核对档位。", "SESSION_SETTINGS_CHANGED");
      }
    }
    const assignmentId = randomUUID();
    this.db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, source_result_id, source_start, source_end,
        material_text, material_source_result_id, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued')
    `).run(assignmentId, taskId, toolId, instruction, sourceResultId, sourceRange?.start ?? null, sourceRange?.end ?? null,
      material?.text ?? null, material?.sourceResultId ?? null);
    if (imageId) this.bindImage(imageId, projectId, assignmentId);
    if (resume && requestedSessionId) {
      this.db.prepare(`
        INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id, resume_from_assignment_id,
          fork_from_assignment_id, fork_delivered_from_assignment_id)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(assignmentId, forkRootId ? forkSessionScope(resume.scope) : resume.scope,
        requestedSessionId, forkRootId ? null : resume.resumeFromAssignmentId, forkRootId, forkDeliveredFromId);
    }
    const defaults = this.toolPreferences(projectId, toolId);
    const modelId = settings?.modelId ?? (resume ? undefined : defaults.modelId);
    const reasoningEffort = settings?.reasoningEffort ??
      (!resume && modelId === defaults.modelId ? defaults.reasoningEffort : undefined);
    const timeoutMs = defaults.timeoutMs ?? defaultTimeoutMs;
    if (modelId || reasoningEffort || timeoutMs || settings?.sessionOptions || options?.collectDiffs) {
      this.db.prepare(`
        INSERT INTO assignment_options (assignment_id, model_id, reasoning_effort, timeout_ms, session_options, collect_diffs)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        assignmentId, modelId ?? null, reasoningEffort ?? null, timeoutMs ?? null,
        settings?.sessionOptions ? JSON.stringify(settings.sessionOptions) : null,
        options?.collectDiffs ? 1 : 0,
      );
    }
    return { taskId, assignmentId };
  }

  assignmentSettings(id: string): AssignmentOptions | undefined {
    const row = this.db.prepare(`
      SELECT model_id AS modelId, reasoning_effort AS reasoningEffort, timeout_ms AS timeoutMs,
        session_options AS sessionOptions, collect_diffs AS collectDiffs
      FROM assignment_options WHERE assignment_id = ?
    `).get(id) as {
      modelId: string | null; reasoningEffort: string | null; timeoutMs: number | null; sessionOptions: string | null;
      collectDiffs: 0 | 1;
    } | undefined;
    return row && {
      modelId: row.modelId ?? undefined, reasoningEffort: row.reasoningEffort ?? undefined,
      timeoutMs: row.timeoutMs ?? undefined,
      sessionOptions: row.sessionOptions === null ? undefined : JSON.parse(row.sessionOptions),
      ...(row.collectDiffs ? { collectDiffs: true } : {}),
    };
  }

  assignmentSession(id: string) {
    return this.db.prepare(`
      SELECT scope, requested_session_id AS requestedSessionId,
        resume_from_assignment_id AS resumeFromAssignmentId, fork_from_assignment_id AS forkFromAssignmentId,
        fork_delivered_from_assignment_id AS forkDeliveredFromAssignmentId
      FROM assignment_sessions WHERE assignment_id = ?
    `).get(id) as AssignmentSession | undefined;
  }

  private forkRecovery(taskId: string, toolId: string, sourceId: string, { scope, previousScope }: SessionScopes) {
    const candidate = this.db.prepare(`
      SELECT s.requested_session_id AS parentSessionId, s.fork_from_assignment_id AS rootId, (
        SELECT delivered.id FROM assignments delivered
        JOIN assignment_sessions prior ON prior.assignment_id = delivered.id
        WHERE delivered.id = CASE WHEN s.fork_from_assignment_id IS NULL THEN s.resume_from_assignment_id
          ELSE s.fork_delivered_from_assignment_id END AND delivered.state = 'succeeded'
          AND delivered.task_id = a.task_id AND delivered.tool_id = a.tool_id
          AND prior.scope IN (?, ?) AND prior.session_id = s.requested_session_id
      ) AS deliveredFromId
      FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ?
        AND ((s.fork_from_assignment_id IS NULL AND s.scope IN (?, ?))
          OR (s.fork_from_assignment_id IS NOT NULL AND s.scope IN (?, ?)))
        AND s.requested_session_id IS NOT NULL AND a.cancelled_at IS NULL
        AND ((a.state = 'failed' AND m.failure_stage = 'resuming_session')
          OR (a.state IN ('failed', 'interrupted') AND s.fork_from_assignment_id IS NOT NULL))
    `).get(scope, previousScope ?? null, sourceId, taskId, toolId, scope, previousScope ?? null,
      forkSessionScope(scope), previousScope ? forkSessionScope(previousScope) : null) as {
      parentSessionId: string; rootId: string | null; deliveredFromId: string | null;
    } | undefined;
    if (!candidate) return;

    // Only a failed fork dispatch reuses its linked root. A normal resume failure is scoped to the session it requested.
    const parentSessionId = candidate.parentSessionId;
    const first = candidate.rootId ? undefined : this.db.prepare(`
      SELECT a.id AS rootId FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.tool_id = ? AND s.scope IN (?, ?) AND s.requested_session_id = ?
        AND s.fork_from_assignment_id IS NULL AND a.state = 'failed' AND m.failure_stage = 'resuming_session'
      ORDER BY a.rowid LIMIT 1
    `).get(taskId, toolId, scope, previousScope ?? null, parentSessionId) as { rootId: string } | undefined;
    const rootId = candidate.rootId ?? first?.rootId ?? sourceId;
    const active = Boolean(this.db.prepare(`
      SELECT 1 FROM assignment_sessions s JOIN assignments a ON a.id = s.assignment_id
      WHERE s.fork_from_assignment_id = ? AND a.state IN ('queued', 'starting', 'running', 'needs_check')
    `).get(rootId));
    return { rootId, parentSessionId, deliveredFromId: candidate.deliveredFromId, attempt: this.forkAttempt(rootId), active };
  }

  forkAttempt(rootId: string) {
    return this.db.prepare(`
      SELECT attempted_assignment_id AS attemptedAssignmentId, branch_session_id AS branchSessionId
      FROM session_forks WHERE source_assignment_id = ?
    `).get(rootId) as { attemptedAssignmentId: string; branchSessionId: string | null } | undefined;
  }

  beginFork(rootId: string, assignmentId: string) {
    const result = this.db.prepare(`
      INSERT INTO session_forks (source_assignment_id, attempted_assignment_id) VALUES (?, ?)
      ON CONFLICT(source_assignment_id) DO NOTHING
    `).run(rootId, assignmentId);
    if (!result.changes) throw new Error(forkUnknownMessage);
  }

  recordFork(rootId: string, assignmentId: string, branchSessionId: string) {
    this.transaction(() => {
      this.assignExecutionSession(assignmentId, branchSessionId);
      const result = this.db.prepare(`
        UPDATE session_forks SET branch_session_id = ?
        WHERE source_assignment_id = ? AND attempted_assignment_id = ? AND branch_session_id IS NULL
      `).run(branchSessionId, rootId, assignmentId);
      if (!result.changes) throw new Error(forkUnknownMessage);
    });
  }

  hasLocallyStartedSession(taskId: string, toolId: string, sessionId: string, sourceId: string,
    { scope, previousScope }: { scope: string; previousScope?: string }) {
    return Boolean(this.db.prepare(`
      WITH RECURSIVE ancestry(id) AS (
        SELECT ?
        UNION ALL
        SELECT s.resume_from_assignment_id FROM ancestry
        JOIN assignment_sessions s ON s.assignment_id = ancestry.id
        JOIN assignments current ON current.id = s.assignment_id
        JOIN assignments prior ON prior.id = s.resume_from_assignment_id AND prior.rowid < current.rowid
        WHERE s.session_id = ? AND s.scope IN (?, ?) AND current.state = 'succeeded'
          AND current.task_id = ? AND current.tool_id = ?
      )
      SELECT 1 FROM ancestry JOIN assignment_sessions s ON s.assignment_id = ancestry.id
      JOIN assignments a ON a.id = s.assignment_id
      WHERE s.session_id = ? AND s.scope IN (?, ?) AND s.requested_session_id IS NULL
        AND a.task_id = ? AND a.tool_id = ? AND a.state = 'succeeded'
      LIMIT 1
    `).get(sourceId, sessionId, scope, previousScope ?? null, taskId, toolId,
      sessionId, scope, previousScope ?? null, taskId, toolId));
  }

  claim() {
    // Pick the oldest eligible row and reserve its session in the same write transaction.
    return this.transaction(() => this.db.prepare(`
      WITH occupant AS MATERIALIZED (${dispatchOccupants}), candidate AS MATERIALIZED (
        SELECT a.rowid AS ordinal, ${dispatchSessionId} AS session_id
        FROM assignments a ${dispatchSessionJoins}
        WHERE a.state = 'queued' AND NOT EXISTS (
          SELECT 1 FROM occupant WHERE tool_id = a.tool_id AND session_id = ${dispatchSessionId}
        )
        ORDER BY a.rowid LIMIT 1
      )
      UPDATE assignments SET state = 'starting', started_at = ?,
        execution_session_id = (SELECT session_id FROM candidate)
      WHERE rowid = (SELECT ordinal FROM candidate)
      RETURNING id AS assignmentId, task_id AS taskId, tool_id AS toolId, instruction,
        source_result_id AS sourceResultId, state, error, pid, started_at AS startedAt, resolution,
        cancelled_at AS cancelledAt, source_start AS sourceStart, source_end AS sourceEnd,
        material_text AS materialText, material_source_result_id AS materialSourceResultId
    `).get(new Date().toISOString()) as Assignment | undefined);
  }

  setExecutionSession(id: string, sessionId: string, scope: string) {
    this.transaction(() => {
      this.assignExecutionSession(id, sessionId);
      this.db.prepare(`INSERT INTO assignment_sessions (assignment_id, scope) VALUES (?, ?)
        ON CONFLICT (assignment_id) DO NOTHING`).run(id, scope);
    });
  }

  private assignExecutionSession(id: string, sessionId: string) {
    const assignment = this.db.prepare(`
      SELECT tool_id AS toolId, execution_session_id AS sessionId FROM assignments WHERE id = ? AND state = 'starting'
    `).get(id);
    if (!assignment) throw new Error("派发已不在启动状态");
    if (assignment.sessionId === sessionId) return;
    if (this.db.prepare(`
      SELECT 1 FROM (${dispatchOccupants}) WHERE id <> ? AND tool_id = ? AND session_id = ?
    `).get(id, assignment.toolId, sessionId)) {
      throw new Error("该会话已有派发在执行或待核对");
    }
    this.db.prepare("UPDATE assignments SET execution_session_id = ? WHERE id = ?").run(sessionId, id);
  }

  setPid(id: string, pid: number) {
    this.db.prepare("UPDATE assignments SET pid = ? WHERE id = ? AND state = 'starting'").run(pid, id);
  }

  setRunning(id: string) {
    this.db.prepare("UPDATE assignments SET state = 'running' WHERE id = ? AND state = 'starting'").run(id);
  }

  recordExecutionCheckpoint(id: string, checkpoint: ExecutionCheckpoint) {
    const { stage, promptAttempted, stopReason } = checkpoint;
    this.db.prepare(`INSERT INTO assignment_execution_checkpoints
      (assignment_id, updated_at, stage, prompt_attempted, stop_reason)
      SELECT id, ?, ?, ?, ? FROM assignments WHERE id = ? AND state IN ('starting', 'running')
      ON CONFLICT(assignment_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        stage = coalesce(excluded.stage, stage),
        prompt_attempted = coalesce(excluded.prompt_attempted, prompt_attempted),
        stop_reason = coalesce(excluded.stop_reason, stop_reason)
    `).run(new Date().toISOString(), stage ?? null, promptAttempted ? 1 : null, stopReason ?? null, id);
  }

  prompt(assignment: Assignment, objective: string) {
    const hasRange = assignment.sourceStart !== null || assignment.sourceEnd !== null;
    const { materialText, materialSourceResultId } = assignment;
    if ((materialText !== null || materialSourceResultId !== null) &&
      (!materialText || !materialSourceResultId || !assignment.sourceResultId ||
        Buffer.byteLength(materialText) > handoffMaterialByteLimit || !this.sourceAssignment(assignment.taskId, materialSourceResultId))) {
      throw new Error("固定材料不可用");
    }
    if (assignment.sourceResultId || hasRange) {
      if (!assignment.sourceResultId) throw new Error("交接来源结果不可用");
      const result = this.db.prepare("SELECT text FROM results WHERE id = ?").get(assignment.sourceResultId);
      if (!result) throw new Error("交接来源结果不可用");
      let text = String(result.text);
      if (hasRange) {
        const range: unknown = { start: assignment.sourceStart, end: assignment.sourceEnd };
        if (!isValidSourceRange(text, range)) throw new Error("交接选段范围不可用");
        text = handoffSourceText(text, range);
      }
      const prompt = formatHandoffPrompt(objective, text, assignment.instruction, materialText ?? undefined);
      if (materialText && Buffer.byteLength(prompt) > handoffPromptByteLimit) throw new Error("交接正文超出 128 KiB");
      return prompt;
    }
    if (objective === assignment.instruction) return assignment.instruction;
    return `原始目标\n${objective}\n\n本次指令\n${assignment.instruction}`;
  }

  private finishMetrics(id: string, finishedAt: string | null, telemetry?: ToolTelemetry,
    deliveryEvidence?: DeliveryEvidence, failureStage?: ToolFailureStage, resumeConflict = false) {
    if (!finishedAt && !telemetry && !failureStage) return;
    this.db.prepare(`INSERT INTO assignment_metrics (assignment_id, finished_at, telemetry, delivery_evidence, failure_stage, resume_conflict)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, finishedAt, telemetry ? JSON.stringify(telemetry) : null, deliveryEvidence ? JSON.stringify(deliveryEvidence) : null,
        failureStage ?? null, resumeConflict ? 1 : 0);
  }

  succeed(id: string, text: string, session?: { id: string; scope: string }, telemetry?: ToolTelemetry,
    deliveryEvidence?: DeliveryEvidence, messageBoundaries?: MessageBoundary[], diffCandidates?: DiffCandidates) {
    this.transaction(() => {
      const resultId = randomUUID();
      this.db.prepare("INSERT INTO results VALUES (?, ?, ?)").run(resultId, id, text);
      if (messageBoundaries && validMessageBoundaries(text, messageBoundaries)) {
        this.db.prepare("INSERT INTO result_message_boundaries VALUES (?, ?)").run(resultId, JSON.stringify(messageBoundaries));
      }
      if (diffCandidates && this.db.prepare(`SELECT 1 FROM assignments a
        JOIN assignment_options o ON o.assignment_id = a.id
        WHERE a.id = ? AND a.tool_id = 'codex' AND o.collect_diffs = 1
      `).get(id)) {
        this.saveMaterialCandidates(resultId, diffCandidates);
      }
      if (session) {
        this.db.prepare(`
          INSERT INTO assignment_sessions (assignment_id, scope, session_id)
          VALUES (?, ?, ?)
          ON CONFLICT (assignment_id) DO UPDATE SET session_id = excluded.session_id,
            scope = CASE WHEN assignment_sessions.fork_from_assignment_id IS NOT NULL THEN excluded.scope
              ELSE assignment_sessions.scope END
        `).run(id, session.scope, session.id);
      }
      this.finishMetrics(id, new Date().toISOString(), telemetry, deliveryEvidence);
      this.db.prepare("UPDATE assignments SET state = 'succeeded' WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
      this.releaseImage(id);
    });
  }

  fail(id: string, error: string, unconfirmed: boolean, telemetry?: ToolTelemetry, failureStage?: ToolFailureStage,
    completedState: "failed" | "interrupted" = "failed", resumeConflict = false) {
    this.transaction(() => {
      this.finishMetrics(id, unconfirmed ? null : new Date().toISOString(), telemetry, undefined, failureStage, resumeConflict);
      this.db.prepare("UPDATE assignments SET state = ?, error = ? WHERE id = ?")
        .run(unconfirmed ? "needs_check" : completedState, error, id);
      if (!unconfirmed) {
        this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
        this.releaseImage(id);
      }
    });
  }

  recover() {
    this.transaction(() => {
      this.db.prepare(`
        UPDATE assignments SET state = 'needs_check', error = '服务中断，请先核对旧执行是否停止'
        WHERE state IN ('starting','running')
      `).run();
      this.discardExpiredImages(Date.now());
      this.pruneMaterialCandidates();
    });
  }

  hasAssignment(id: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM assignments WHERE id = ?").get(id));
  }

  cancelQueued(id: string) {
    const cancelledAt = new Date().toISOString();
    const updated = this.db.prepare(`
      UPDATE assignments SET state = 'interrupted', cancelled_at = ?
      WHERE id = ? AND state = 'queued'
      RETURNING task_id AS taskId
    `).get(cancelledAt, id);
    if (updated) {
      this.releaseImage(id);
      return { taskId: updated.taskId, assignmentId: id, cancelledAt };
    }
    const row = this.db.prepare("SELECT task_id AS taskId, cancelled_at AS cancelledAt FROM assignments WHERE id = ?").get(id);
    if (!row) throw new RequestError(404, "找不到派发");
    if (row.cancelledAt) return { taskId: row.taskId, assignmentId: id, cancelledAt: row.cancelledAt };
    throw new RequestError(409, "派发已离开队列，无法取消排队");
  }

  resolve(id: string, note: string) {
    const row = this.db.prepare("SELECT task_id AS taskId, state, pid FROM assignments WHERE id = ?").get(id);
    if (!row) throw new RequestError(404, "找不到派发");
    if (row.state !== "needs_check") throw new RequestError(409, "仅可处理待核对派发");
    if (typeof row.pid === "number") {
      const status = observeProcessGroup(row.pid);
      if (status === "exists") throw new RequestError(409, "派发的进程组仍存在，请在工作机确认停止");
      if (status === "unknown") throw new RequestError(409, "无法确认派发的进程组已停止");
    }
    this.db.prepare("UPDATE assignments SET state = 'interrupted', resolution = ? WHERE id = ?").run(note, id);
    this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
    this.releaseImage(id);
    return { taskId: row.taskId, assignmentId: id };
  }
}
