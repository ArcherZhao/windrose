import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { assistantProjectId } from "../assistant-id.ts";
import type { CompiledContext, ContextHistory, ContextManifest, ContextMode, MemoryIdentity, MemoryTask,
  ProjectIdentity } from "../memory/types.ts";
import type { TasteTurn } from "../memory/trajectory-taste.ts";
import { requestDigest } from "./command-digest.ts";
import { formatHandoffPrompt, handoffMaterialByteLimit, handoffMaterialText, handoffPromptByteLimit,
  handoffSourceText, isValidSourceRange, formatExternalHandoffPrompt, normalizeExternalHandoff, type ExternalHandoff, type SourceRange } from "../handoff.ts";
import type { FileReferenceInput } from "../project-file-references.ts";
import { latestSessionTelemetry } from "../session-telemetry.ts";
import type { MessageBoundary, SessionCursorUpdate, SessionForkPoint } from "../tools/adapter.ts";
import type { DeliveryEvidence, DiffCandidates } from "../tools/delivery-evidence.ts";
import { observeProcessGroup, type ManagedProcess } from "../tools/managed-execution.ts";
import type { DispatchSettings } from "../tools/session-settings.ts";
import type { ToolTelemetry } from "../tools/telemetry.ts";
import type { ToolFailureStage } from "../tools/tool-failure.ts";
import { hasProcessContent, type ProcessFeedback, type ProcessPart } from "./process-feedback.ts";
import type { PaExecutionSnapshot } from "./pa-execution.ts";
import type { InputImageMimeType } from "./input-image.ts";
import { PushStore } from "./push-store.ts";
import { RequestError } from "./request-error.ts";
import { dispatchOccupancySessionId, dispatchOccupants, dispatchSessionId, dispatchSessionJoins } from "./storage/dispatch-session-sql.ts";
import { assistantProjectIdOccupied, initializeSchema, paOriginPredicate, writeTransaction } from "./storage/sqlite.ts";
import { taskIsBusy, WorkspaceQueries, type OverviewQuery } from "./storage/workspace-queries.ts";
import { activeAssignmentStates, dispatchHistoryTurn, searchHistory, taskStatusAssignment, type HistoryQuery } from "./task-history.ts";

export { RequestError } from "./request-error.ts";
export { readOverviewQuery } from "./storage/workspace-queries.ts";

type Task = { taskId: string; projectId: string; objective: string; createdAt: string };
type TaskLifecycle = "active" | "archived" | "deleted";
export type TaskLifecycleAction = "archive" | "unarchive" | "delete";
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
  externalHandoff?: string | null;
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
  forkCursorId?: string;
  scope: string;
  previousScopes?: readonly string[];
};
type AssignmentSession = {
  requestedSessionId: string | null;
  resumeFromAssignmentId: string | null;
  forkFromAssignmentId: string | null;
  forkDeliveredFromAssignmentId: string | null;
  forkCursorId: string | null;
  scope: string;
  steerWorkspace: string | null;
};
type SessionScopes = Pick<ResumeTarget, "scope" | "previousScopes">;
type ForkMemoryCutoff = { resultCutoff: number; attemptCutoff: number; assignmentBefore: number; resultAssignmentBefore?: number };

function parseForkPoints(json: string | null | undefined): SessionForkPoint[] | undefined {
  return json ? JSON.parse(json) as SessionForkPoint[] : undefined;
}

function allSessionScopes({ scope, previousScopes }: SessionScopes) {
  return previousScopes?.length ? [...new Set([scope, ...previousScopes])] : [scope];
}
type ResumeAccess = (toolId: string) => SessionScopes | undefined;
type SessionAssignment = Pick<Assignment, "state" | "toolId"> & { sessionId: string | null; sessionScope: string | null };
// An older worker only knows the ordinary session scope and must reject queued forks before starting ACP.
export function forkSessionScope(scope: string) {
  return `fork:${scope}`;
}
export const lingeringDeliveryMessage = "本轮已交付；工具启动的后台进程仍在运行，同一会话的后续消息会等它们退出";
export const forkUnknownMessage = "分叉结果未确认。请核对工具会话列表后再选择会话续聊";
export const forkRejectedMessage = "工具已拒绝此分叉位置，未创建分支。请取回草稿后重新选择位置。";
type Result = { resultId: string; text: string; messageBoundaries?: MessageBoundary[] };
type ResultProjection = Omit<Result, "text"> & { text?: string };
type BodyRow = {
  assignmentId: string; instruction: string; error: string | null; resultId: string | null;
  resultText: string | null; resultMessageBoundaries: string | null; deliveryEvidence: string | null; fileReferenceInput: string | null;
  processFeedbackJson: string | null;
  unknownAppendText: string | null;
  externalHandoffJson: string | null;
};
function parseFileReferenceInput(value?: string | null): FileReferenceInput | undefined {
  if (!value) return;
  const { instructionParts, fileReferenceBinding } = JSON.parse(value) as FileReferenceInput;
  return { instructionParts, fileReferenceBinding };
}
type ExecutionCheckpoint = {
  stage?: ToolFailureStage; promptAttempted?: true; stopReason?: string; executionToken?: string;
  rootIdentity?: ManagedProcess;
};

export type CheckedExecution = {
  assignmentId: string; taskId: string; pid: number | null; executionToken: string | null;
  rootIdentity?: ManagedProcess | null; observedProcesses?: readonly ManagedProcess[];
  stopRequested: number;
};

function assignmentResult(resultId: string | null, text: string | null, boundaries: string | null): Result | null;
function assignmentResult(resultId: string | null, text?: string | null, boundaries?: string | null): ResultProjection | null;
function assignmentResult(resultId: string | null, text?: string | null, boundaries?: string | null): ResultProjection | null {
  if (resultId === null) return null;
  return text === undefined || text === null ? { resultId } : {
    resultId, text, ...(boundaries ? { messageBoundaries: JSON.parse(boundaries) as MessageBoundary[] } : {}),
  };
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
type AppendOutcome = "accepted" | "rejected" | "unknown";
type SegmentRow = {
  id: string; toolId: string; active: number; instruction: string; reviewSourceId: string | null;
  forkRootId: string | null; sessionId: string | null; paLinked: number;
  resultId: string | null; sourceResultId: string | null; materialSourceResultId: string | null;
  startedAt: string | null; finishedAt: string | null; answer: string | null;
};
export type OrganizeCandidate = ReturnType<Store["organizeCandidates"]>[number];
type ImageSummary = { name: string; mimeType: InputImageMimeType; byteLength: number };
export type ToolPreferences = Pick<DispatchSettings, "modelId" | "reasoningEffort"> & { timeoutMs?: number };
export type ProjectDirectoryBinding = import("../tools/directory-binding.ts").DirectoryBinding;
export type ReviewWorkspace = { primary: ProjectDirectoryBinding; additional: ProjectDirectoryBinding[] };
export type ProjectRegistration = {
  id: string; name: string | null; cwd: string | null; archived: number; directoryIdentity: string | null;
  deleted?: true;
  volumeUuid?: string;
  additionalDirectoryBindings?: ProjectDirectoryBinding[];
};
type ProjectRegistrationRow = Pick<ProjectRegistration, "id" | "name" | "cwd" | "archived"> & {
  directory_identity: string | null; volume_uuid?: string | null; additional_directories?: string | null; deleted?: number;
};

function projectRegistrationFromRow({ id, name, cwd, archived, directory_identity, volume_uuid, additional_directories, deleted }: ProjectRegistrationRow): ProjectRegistration {
  return {
    id, name, cwd, archived, directoryIdentity: directory_identity,
    ...(deleted ? { deleted: true } : {}),
    ...(volume_uuid ? { volumeUuid: volume_uuid } : {}),
    ...(additional_directories ? { additionalDirectoryBindings: JSON.parse(additional_directories) as ProjectDirectoryBinding[] } : {}),
  };
}

export function readProjectRegistrations(db: DatabaseSync) {
  const rows = db.prepare("SELECT * FROM project_registrations ORDER BY rowid").all() as ProjectRegistrationRow[];
  return rows.map(projectRegistrationFromRow);
}
type AssignmentOptions = DispatchSettings & { timeoutMs?: number; collectDiffs?: boolean };
export type HandoffMaterialSelection = {
  text?: string;
  candidateIds?: string[];
  includeTests?: true;
  inherit?: true;
  reuseFromAssignmentId?: string;
};
type HandoffMaterial = { text: string; sourceResultId: string };
type PromptInput = Pick<Assignment, "taskId" | "instruction" | "sourceResultId" | "sourceStart" | "sourceEnd" |
  "materialText" | "materialSourceResultId" | "externalHandoff">;
type FrozenDispatchDraft = { mode: ContextMode; prompt: string; taskId?: string; hasMaterial: boolean; history?: ContextHistory[] };
export type FreezeContext = (draft: FrozenDispatchDraft) => CompiledContext;
export type ReviewSelection = Pick<DispatchSettings, "modelId" | "reasoningEffort" | "sessionOptions"> & { toolId: string };
export type AssignmentVerdict = "accepted" | "revised" | "rejected" | "review_dismissed";
type ReviewConclusion = "PASS" | "CONCERNS" | "BLOCK";
type ReviewCompletion = { postFingerprint?: string; mutatedPaths?: string[]; parsedVerdict?: ReviewConclusion | null };
type ReviewSource = Pick<Task, "taskId" | "projectId" | "objective"> & {
  sourceAssignmentId: string; sourceResultId: string; sourceInstruction: string; toolId: string; text: string;
};
type ReviewDraft = {
  toolId: string; settings?: DispatchSettings; timeoutMs?: number; instruction: string; compiled: CompiledContext;
  evidenceKind: "git" | "tool_reported" | "text_only";
  diffTruncated: boolean; changedFiles: string[]; workspace?: ReviewWorkspace;
};
/** A destination for a new cursor fork: an active task in the same project, or a new one. */
export type ForkTarget = { taskId: string } | { new: { title?: string } };
export type MoveTarget = { taskId: string; expectedTaskVersion: string } | { new: { title?: string } };
type EnqueueOptions = {
  automaticPa?:boolean;
  collectDiffs?: boolean; material?: HandoffMaterialSelection; freezeContext?: FreezeContext; newTask?: boolean;
  review?: true; fileReferenceInput?: FileReferenceInput;
  clientSubmittedAt?: string; externalHandoff?: ExternalHandoff;
  revision?: { revisionOfReviewId: string; revisionQuoteRange?: SourceRange };
  target?: ForkTarget;
};

export function sameMemoryProjectIdentity(left: ProjectIdentity, right: ProjectIdentity | undefined) {
  if (!right || left.key !== right.key) return false;
  const a = left.metadata;
  const b = right.metadata;
  if (a.kind === "shared") return b.kind === "shared" && a.memoryKey === b.memoryKey;
  if (a.kind === "git") return b.kind === "git" && a.canonicalOriginUrl === b.canonicalOriginUrl;
  return b.kind === "local" && a.projectId === b.projectId && a.workstationUuid === b.workstationUuid;
}

const TASK_FIELDS = "id AS taskId, project_id AS projectId, objective, created_at AS createdAt";
const ASSIGNMENT_STATE = `a.id AS assignmentId, a.state, a.pid,
  a.started_at AS startedAt, a.cancelled_at AS cancelledAt, a.resolution, r.id AS resultId`;
// The original text stays on the reserved queue row. Only the owning turn's
// body exposes it, using the same receipt after a restart or on another device.
const unknownAppendText = `(SELECT q.instruction FROM command_receipts c
  JOIN assignments q ON q.id = json_extract(c.body, '$.queuedAssignmentId')
  WHERE json_extract(c.body, '$.outcome') = 'unknown' AND json_extract(c.body, '$.queuedAssignmentId') IS NOT NULL
    AND CAST(json_extract(c.body, '$.assignmentId') AS TEXT) = a.id AND q.settlement_kind = 'moved_to_append')`;
const assignmentBodyColumns = `${unknownAppendText} AS unknownAppendText, a.instruction, a.file_reference_input AS fileReferenceInput, a.error, a.external_handoff AS externalHandoffJson,
  r.text AS resultText, b.boundaries AS resultMessageBoundaries, m.process_feedback AS processFeedbackJson`;
const assignmentBodyJoins = `LEFT JOIN results r ON r.assignment_id = a.id
  LEFT JOIN result_message_boundaries b ON b.result_id = r.id`;
const ordinaryAssignment = "NOT EXISTS (SELECT 1 FROM assignment_reviews review WHERE review.assignment_id = a.id)";
// A running turn may seed a queued follow-up before delivery. Never use a requested
// session or an unconfirmed fork parent as proof that the tool opened it.
const runningSession = "CASE WHEN a.state = 'running' AND s.fork_from_assignment_id IS NULL THEN a.execution_session_id END";
const resumeSession = `CASE WHEN a.state = 'succeeded' THEN s.session_id ELSE ${runningSession} END`;
// The native session a turn belongs to, as shown by its session tab. Requires dispatchSessionJoins.
const conversationSessionColumn = `CASE WHEN s.fork_from_assignment_id IS NOT NULL THEN coalesce(s.session_id,
    CASE WHEN a.execution_session_id = f.branch_session_id OR a.state IN (${activeAssignmentStates})
      THEN f.branch_session_id END)
  ELSE coalesce(s.session_id, a.execution_session_id, s.requested_session_id) END`;
// The task holding a referenced turn, when that turn now lives in another task (it was moved, or
// this turn was forked here from it). Each reference kind reports its own.
type SourceTask = { taskId: string; title: string };
const sourceTaskColumn = (reference: string) => `(SELECT json_object('taskId', origin.id,
    'title', coalesce(origin.title, substr(origin.objective, 1, 160)))
  FROM assignments reference JOIN tasks origin ON origin.id = reference.task_id
  WHERE reference.id = ${reference} AND reference.task_id <> a.task_id AND origin.lifecycle <> 'deleted')`;
export const taskBodiesLimit = 24;
const taskBodyBudget = 256 * 1024;
const materialCandidateLifetimeMs = 7 * 24 * 60 * 60_000;
const materialCandidateGroupLimit = 128;
const materialCandidateFragmentLimit = 16;
const imageStorageLimit = 32 * 1024 * 1024;
const imageUploadTtlMs = 24 * 60 * 60 * 1000;

function canResumeSession({ state, toolId, sessionId }: Omit<SessionAssignment, "sessionScope">,
  sessionScope: string | null, resumeAccess?: ResumeAccess) {
  const access = (state === "succeeded" || state === "running") && sessionId && sessionScope ? resumeAccess?.(toolId) : undefined;
  return Boolean(access && (sessionScope === access.scope || access.previousScopes?.includes(sessionScope!)));
}

function splitProcessFeedback(processFeedback?: ProcessFeedback) {
  if (!processFeedback) return { feedbackJson: null, partsJson: null };
  const { parts, ...rest } = processFeedback;
  const hasProcess = parts !== undefined ? hasProcessContent(processFeedback) : Boolean(processFeedback.hasProcess);
  const meta: ProcessFeedback = { ...rest, hasProcess, partsVersion: randomUUID() };
  return { feedbackJson: JSON.stringify(meta), partsJson: JSON.stringify(parts ?? []) };
}

function taskVersionToken(taskId: string, revision: number) {
  return createHash("sha256").update(JSON.stringify([taskId, revision])).digest("hex");
}

type SettlementDetails = {
  telemetry?: ToolTelemetry;
  /** Null records that the project could not be verified. */
  projectIdentity?: ProjectIdentity | null;
  review?: ReviewCompletion;
  processFeedback?: ProcessFeedback;
};
type DeliveryDetails = SettlementDetails & {
  deliveryEvidence?: DeliveryEvidence;
  messageBoundaries?: MessageBoundary[];
  diffCandidates?: DiffCandidates;
  recordDeliveryProject?: boolean;
  lingeringProcesses?: readonly ManagedProcess[];
  cursor?: SessionCursorUpdate;
  forkPoints?: readonly SessionForkPoint[];
  keepActive?: boolean;
};
type FailureDetails = SettlementDetails & {
  failureStage?: ToolFailureStage;
  completedState?: "failed" | "interrupted";
  resumeConflict?: boolean;
  resultUnknown?: boolean;
  descendantIdentities?: readonly ManagedProcess[];
  timedOut?: boolean;
};

export class Store {
  private readonly db: DatabaseSync;
  private readonly insertImageBlob: StatementSync;
  private readonly selectImageBlob: StatementSync;
  readonly push: PushStore;
  private readonly workspaceQueries: WorkspaceQueries;

  constructor(path: string, pushEnabled = true, preservePushEvents = false) {
    this.db = new DatabaseSync(path);
    try {
      initializeSchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.workspaceQueries = new WorkspaceQueries(this.db);
    this.push = new PushStore(this.db, pushEnabled, preservePushEvents);
    this.db.exec("PRAGMA busy_timeout = 50");
    // Reuse these statements so SQLite retains at most one copy of a BLOB binding.
    this.insertImageBlob = this.db.prepare("INSERT INTO input_image_blobs (image_id, data) VALUES (?, ?)");
    this.selectImageBlob = this.db.prepare(`SELECT i.mime_type AS mimeType, b.data FROM input_images i
      LEFT JOIN input_image_blobs b ON b.image_id = i.id WHERE i.assignment_id = ?`);
  }

  close() { this.db.close(); }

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
    return writeTransaction(this.db, () => {
      const prior = this.commandReplay(actor, requestId, target, input);
      if (prior) return prior;
      const result = action();
      this.db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?, ?)")
        .run(actor, requestId, requestDigest(target, input), result.status, JSON.stringify(result.body));
      return result;
    });
  }

  commandReplay(actor: string, requestId: string, target: string, input: object) {
    const prior = this.receipt(actor, requestId);
    if (prior && prior.digest !== requestDigest(target, input)) throw new RequestError(409, "请求标识已用于不同操作");
    return prior;
  }

  beginQueuedAppend(actor: string, requestId: string, target: string, queuedAssignmentId: string,
    taskId: string, runningAssignmentId: string) {
    let instruction: string | undefined;
    const receipt = this.command(actor, requestId, target, { runningAssignmentId }, () => {
      const queued = this.db.prepare(`
        SELECT a.instruction, (
          a.file_reference_input IS NOT NULL OR a.source_result_id IS NOT NULL OR a.external_handoff IS NOT NULL
          OR a.material_text IS NOT NULL OR a.material_source_result_id IS NOT NULL OR s.fork_from_assignment_id IS NOT NULL
          OR a.revision_of_review_id IS NOT NULL OR NOT (${ordinaryAssignment}) OR (${this.paOriginPredicate("a")})
          OR EXISTS (SELECT 1 FROM input_images WHERE assignment_id = a.id)
        ) AS hasExtras
        FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
        JOIN assignments running ON running.id = ? AND running.task_id = a.task_id AND running.tool_id = a.tool_id
          AND running.state = 'running' AND running.execution_session_id = s.requested_session_id
        JOIN tasks t ON t.id = a.task_id AND t.lifecycle = 'active'
        WHERE a.id = ? AND a.task_id = ? AND a.state = 'queued'
      `).get(runningAssignmentId, queuedAssignmentId, taskId) as { instruction: string; hasExtras: number } | undefined;
      if (!queued) throw new RequestError(409, "该消息已离开队列，或与正在运行的会话不同", "QUEUED_APPEND_TARGET_CHANGED");
      if (queued.hasExtras || queued.instruction.trimStart().startsWith("/")) {
        throw new RequestError(400, "立即追加仅支持普通纯文字指令", "QUEUED_APPEND_REQUIRES_TEXT");
      }
      // Reserve the queue entry before touching the transport. A lost reply must
      // never make the same instruction eligible for normal dispatch again.
      this.db.prepare(`UPDATE assignments SET state = 'interrupted', settlement_kind = 'moved_to_append'
        WHERE id = ?`).run(queuedAssignmentId);
      instruction = queued.instruction;
      return this.appendPending(taskId, runningAssignmentId, queuedAssignmentId);
    });
    return { receipt, instruction };
  }

  private appendPending(taskId: string, assignmentId: string, queuedAssignmentId: string): Receipt {
    this.db.prepare(`INSERT INTO assignment_metrics (assignment_id, process_feedback)
      VALUES (?, '{"appendUncertain":true}')
      ON CONFLICT(assignment_id) DO UPDATE SET
        process_feedback = json_set(coalesce(assignment_metrics.process_feedback, '{}'), '$.appendUncertain', json('true'))`)
      .run(assignmentId);
    return { status: 202, body: { outcome: "pending", taskId, assignmentId, queuedAssignmentId } };
  }

  finishAppend(actor: string, requestId: string, outcome: AppendOutcome): Receipt {
    return writeTransaction(this.db, () => {
      const prior = this.receipt(actor, requestId);
      if (!prior) throw new Error("未登记补充指令回执");
      const { assignmentId, taskId, queuedAssignmentId } = prior.body;
      if (prior.status !== 202 || prior.body.outcome !== "pending") return prior;
      if (typeof assignmentId !== "string" || typeof taskId !== "string") throw new Error("补充指令回执缺少派发信息");
      const receipt = { status: 200, body: { ...prior.body, outcome } };
      this.db.prepare("UPDATE command_receipts SET status = ?, body = ? WHERE actor = ? AND request_id = ?")
        .run(receipt.status, JSON.stringify(receipt.body), actor, requestId);
      // Receipt changes alone do not trigger task revision updates.
      if (outcome === "unknown") this.advanceTaskRevision(taskId);
      // An insertion confirmation may arrive before we can tell which turn handled it.
      if (outcome === "rejected") {
        if (typeof queuedAssignmentId === "string") {
          this.db.prepare(`UPDATE assignments SET state = 'queued', settlement_kind = NULL
            WHERE id = ? AND state = 'interrupted' AND settlement_kind = 'moved_to_append'`).run(queuedAssignmentId);
        }
        this.db.prepare(`UPDATE assignment_metrics
          SET process_feedback = nullif(json_remove(process_feedback, '$.appendUncertain'), '{}')
          WHERE assignment_id = ?`).run(assignmentId);
      }
      return receipt;
    });
  }

  memoryWriteDatabase() { return this.db; }

  memoryIdentity() {
    return this.db.prepare(`SELECT workstation_uuid AS workstationUuid, db_uuid AS dbUuid
      FROM workstation_identity WHERE singleton = 1`).get() as MemoryIdentity;
  }

  memoryTask(taskId: string): MemoryTask | null {
    const ownTransaction = !this.db.isTransaction;
    if (ownTransaction) this.db.exec("BEGIN");
    try {
      const task = this.db.prepare(`SELECT ${TASK_FIELDS} FROM tasks WHERE id = ? AND lifecycle <> 'deleted'`).get(taskId) as Task | undefined;
      if (!task) return null;
      const rows = this.db.prepare(`SELECT a.id AS assignmentId, a.tool_id AS toolId, a.state, a.instruction, a.error,
        a.cancelled_at AS cancelledAt, a.resolution, a.started_at AS startedAt, m.finished_at AS finishedAt,
        m.failure_stage AS failureStage, m.delivery_evidence AS deliveryEvidence,
        CASE WHEN p.assignment_id IS NOT NULL THEN p.project_identity
          WHEN rp.result_id IS NOT NULL THEN json_object('key', rp.project_key, 'metadata', json(rp.project_metadata))
          WHEN c.prompt_attempted_at IS NOT NULL AND a.state <> 'succeeded' THEN c.project_identity
        END AS projectIdentity,
        (SELECT workstation_uuid FROM workstation_evidence_origins WHERE last_assignment_rowid >= a.rowid
          ORDER BY last_assignment_rowid, rowid LIMIT 1) AS sourceWorkstationUuid
      FROM assignments a LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      LEFT JOIN assignment_memory_projects p ON p.assignment_id = a.id
      LEFT JOIN assignment_contexts c ON c.assignment_id = a.id
      LEFT JOIN results r ON r.assignment_id = a.id
      LEFT JOIN result_memory_projects rp ON rp.result_id = r.id
      WHERE a.task_id = ? AND ${dispatchHistoryTurn("a.")} ORDER BY a.rowid`).all(taskId) as unknown as
        (Omit<MemoryTask["assignments"][number], "deliveryEvidence" | "projectIdentity"> & {
          deliveryEvidence: string | null; projectIdentity: string | null;
        })[];
      return { task, assignments: rows.map(({ sourceWorkstationUuid, deliveryEvidence, projectIdentity, ...row }) => ({
        ...row, ...(sourceWorkstationUuid ? { sourceWorkstationUuid } : {}),
        deliveryEvidence: deliveryEvidence ? JSON.parse(deliveryEvidence) as DeliveryEvidence : null,
        ...(projectIdentity ? { projectIdentity: JSON.parse(projectIdentity) as ProjectIdentity } : {}),
      })) };
    } finally {
      if (ownTransaction) this.db.exec("ROLLBACK");
    }
  }

  /** The task an assignment currently belongs to, after any session moves. */
  assignmentTaskId(assignmentId: string) {
    const row = this.db.prepare(`SELECT a.task_id AS taskId FROM assignments a JOIN tasks t ON t.id = a.task_id
      WHERE a.id = ? AND t.lifecycle <> 'deleted'`).get(assignmentId);
    return row ? String(row.taskId) : undefined;
  }

  memoryCursor(projectKey: string) {
    return this.db.prepare(`SELECT last_result_rowid AS lastResult, last_verdict_at AS lastVerdictAt
      FROM memory_consolidate_cursor WHERE project_key = ?`).get(projectKey) as { lastResult: number; lastVerdictAt: string } | undefined
      ?? { lastResult: 0, lastVerdictAt: "" };
  }

  advanceMemoryCursor(projectKey: string, lastResult: number, lastVerdictAt: string) {
    this.db.prepare(`INSERT INTO memory_consolidate_cursor VALUES (?, ?, ?, ?)
      ON CONFLICT(project_key) DO UPDATE SET last_result_rowid = excluded.last_result_rowid,
        last_verdict_at = excluded.last_verdict_at, updated_at = excluded.updated_at`)
      .run(projectKey, lastResult, lastVerdictAt, new Date().toISOString());
  }

  /** Project keys with results or verdicts past their cursor, least recently consolidated first. */
  memoryPendingProjects() {
    return this.db.prepare(`SELECT p.project_key AS projectKey FROM result_memory_projects p JOIN results r ON r.id = p.result_id
      LEFT JOIN memory_consolidate_cursor c ON c.project_key = p.project_key
      LEFT JOIN assignment_verdicts v ON v.assignment_id = r.assignment_id
      WHERE r.rowid > coalesce((SELECT max(last_result_rowid) FROM workstation_evidence_origins), 0)
        AND (r.rowid > coalesce(c.last_result_rowid, 0) OR v.updated_at > coalesce(c.last_verdict_at, ''))
      GROUP BY p.project_key ORDER BY coalesce(c.updated_at, ''), min(r.rowid)`).all().map(row => String(row.projectKey));
  }

  /** Results completed after the cursor, and verdicts not yet read on results already consumed. */
  memorySignals(projectKey: string, lastResult: number, lastVerdictAt: string, limit: number) {
    const select = `SELECT r.rowid AS revision, r.id AS resultId, a.id AS assignmentId, a.rowid AS assignmentRowid,
        a.task_id AS taskId, t.project_id AS projectId, t.title, t.objective, t.lifecycle, a.state,
        substr(r.text, 1, 3000) AS text, p.project_metadata AS metadata, ar.parsed_verdict AS reviewVerdict,
        ar.assignment_id IS NOT NULL AS isReview, v.verdict, v.reason_tags AS reasonTags, v.note, v.updated_at AS verdictAt
      FROM result_memory_projects p JOIN results r ON r.id = p.result_id JOIN assignments a ON a.id = r.assignment_id
      JOIN tasks t ON t.id = a.task_id LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id
      LEFT JOIN assignment_verdicts v ON v.assignment_id = a.id
      WHERE p.project_key = ? AND r.rowid > coalesce((SELECT max(last_result_rowid) FROM workstation_evidence_origins), 0)`;
    type Row = {
      revision: number; resultId: string; assignmentId: string; assignmentRowid: number; taskId: string; projectId: string;
      title: string | null; objective: string; lifecycle: string; state: string; text: string; metadata: string;
      reviewVerdict: string | null; isReview: number; verdict: string | null; reasonTags: string | null; note: string | null;
      verdictAt: string | null;
    };
    return {
      results: this.db.prepare(`${select} AND r.rowid > ? ORDER BY r.rowid LIMIT ?`).all(projectKey, lastResult, limit) as unknown as Row[],
      verdicts: this.db.prepare(`${select} AND r.rowid <= ? AND v.updated_at > ? ORDER BY v.updated_at LIMIT ?`)
        .all(projectKey, lastResult, lastVerdictAt, limit) as unknown as Row[],
    };
  }

  /**
   * Sent turns of a task that belong to `project`, for extracting what the user wrote. Failed, interrupted and cancelled
   * turns are included because their instructions are often corrections. PA-written instructions are left empty.
   */
  memoryTaskTurns(taskId: string, project: ProjectIdentity): (TasteTurn & { answered: boolean; followUp: boolean })[] {
    const rows = this.db.prepare(`SELECT a.id, a.rowid, a.instruction, a.source_result_id AS sourceResultId,
        s.resume_from_assignment_id AS resumeFromId, ar.source_assignment_id AS reviewSourceId, ar.parsed_verdict AS parsedVerdict,
        r.id AS resultId, CASE WHEN ar.assignment_id IS NOT NULL THEN substr(r.text, 1, 64000) END AS resultText,
        (${paOriginPredicate(this.db, "a")}) AS fromPa,
        CASE WHEN p.assignment_id IS NOT NULL THEN p.project_identity
          WHEN rp.result_id IS NOT NULL THEN json_object('key', rp.project_key, 'metadata', json(rp.project_metadata))
          ELSE c.project_identity END AS projectIdentity
      FROM assignments a LEFT JOIN assignment_contexts c ON c.assignment_id = a.id
      LEFT JOIN assignment_memory_projects p ON p.assignment_id = a.id
      LEFT JOIN assignment_sessions s ON s.assignment_id = a.id
      LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id
      LEFT JOIN results r ON r.assignment_id = a.id
      LEFT JOIN result_memory_projects rp ON rp.result_id = r.id
      WHERE a.task_id = ? AND a.rowid > coalesce((SELECT max(last_assignment_rowid) FROM workstation_evidence_origins), 0)
        AND a.state IN ('succeeded', 'failed', 'interrupted') AND a.prompt_rejected_code IS NULL
        AND (a.state = 'succeeded' OR a.prompt_sent_at IS NOT NULL OR a.prompt_accepted_at IS NOT NULL OR c.delivered_at IS NOT NULL)
      ORDER BY a.rowid`).all(taskId) as unknown as {
        id: string; rowid: number; instruction: string; sourceResultId: string | null; resumeFromId: string | null;
        reviewSourceId: string | null; parsedVerdict: string | null; resultId: string | null; resultText: string | null;
        fromPa: number; projectIdentity: string | null;
      }[];
    const first = rows.find(row => !row.reviewSourceId);
    return rows.filter(row => row.projectIdentity && sameMemoryProjectIdentity(JSON.parse(row.projectIdentity) as ProjectIdentity, project))
      .map(row => ({ id: row.id, rowid: row.rowid, instruction: row.fromPa ? "" : row.instruction,
        answered: row.resultId !== null, followUp: row !== first,
        ...(row.resultId ? { resultId: row.resultId } : {}), ...(row.resultText ? { resultText: row.resultText } : {}),
        ...(row.sourceResultId ? { sourceResultId: row.sourceResultId } : {}), ...(row.resumeFromId ? { resumeFromId: row.resumeFromId } : {}),
        ...(row.reviewSourceId ? { review: { sourceId: row.reviewSourceId, ...(row.parsedVerdict ? { parsedVerdict: row.parsedVerdict } : {}) } } : {}),
      }));
  }

  memoryResult(resultId: string) {
    return this.db.prepare(`SELECT r.text AS text, a.id AS assignmentId, a.task_id AS taskId, t.project_id AS projectId,
        p.project_key AS projectKey, p.project_metadata AS projectMetadata,
        coalesce((SELECT workstation_uuid FROM workstation_evidence_origins WHERE last_result_rowid >= r.rowid
          ORDER BY last_result_rowid, rowid LIMIT 1), (SELECT workstation_uuid FROM workstation_identity)) AS workstationUuid
      FROM results r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN result_memory_projects p ON p.result_id = r.id
      WHERE r.id = ? AND t.lifecycle <> 'deleted' AND a.state = 'succeeded'`).get(resultId) as {
        text: string; assignmentId: string; taskId: string; workstationUuid: string;
        projectId: string; projectKey: string | null; projectMetadata: string | null;
      } | undefined;
  }

  /** Resolves evidence by assignment ID alone. A reference's task ID can predate a session move. */
  memoryAssignment(assignmentId: string) {
    return this.db.prepare(`SELECT a.task_id AS taskId, a.instruction, a.state, a.error, r.text AS resultText,
        coalesce((SELECT workstation_uuid FROM workstation_evidence_origins WHERE last_assignment_rowid >= a.rowid
          ORDER BY last_assignment_rowid, rowid LIMIT 1), (SELECT workstation_uuid FROM workstation_identity)) AS workstationUuid
      FROM assignments a JOIN tasks t ON t.id = a.task_id LEFT JOIN results r ON r.assignment_id = a.id
      WHERE a.id = ? AND t.lifecycle <> 'deleted'`).get(assignmentId) as
      { taskId: string; instruction: string; state: string; error: string | null; resultText: string | null;
        workstationUuid: string } | undefined;
  }

  projectRegistrations() {
    return readProjectRegistrations(this.db);
  }

  assistantWorkspace() {
    const row = this.db.prepare(`SELECT cwd, directory_identity AS identity, project_id AS projectId, volume_uuid AS volumeUuid
      FROM assistant_workspace WHERE singleton = 1`).get() as {
      cwd: string | null; identity: string | null; projectId: string; volumeUuid: string | null;
    } | undefined;
    if (!row) return;
    const { volumeUuid, ...binding } = row;
    return { ...binding, ...(volumeUuid ? { volumeUuid } : {}) };
  }

  initializeAssistantWorkspace(projectId: string): boolean {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.initializeAssistantWorkspace(projectId));
    const existing = this.assistantWorkspace();
    if (existing) return existing.projectId === projectId;
    if (assistantProjectIdOccupied(this.db, projectId)) return false;
    this.db.prepare("INSERT INTO assistant_workspace (singleton, project_id) VALUES (1, ?)").run(projectId);
    return true;
  }

  bindAssistantWorkspace(binding: ProjectDirectoryBinding): ReturnType<Store["assistantWorkspace"]> {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.bindAssistantWorkspace(binding));
    this.db.prepare(`UPDATE assistant_workspace SET cwd = ?, directory_identity = ?, volume_uuid = ?
      WHERE singleton = 1 AND cwd IS NULL AND directory_identity IS NULL`).run(binding.cwd, binding.identity, binding.volumeUuid ?? null);
    return this.assistantWorkspace();
  }

  confirmAssistantDirectory(cwd: string, directoryIdentity: string, previousIdentity: string,
    volume?: { previous?: string; current?: string }): boolean {
    if (!this.db.isTransaction) {
      return writeTransaction(this.db, () => this.confirmAssistantDirectory(cwd, directoryIdentity, previousIdentity, volume));
    }
    const result = this.db.prepare(`UPDATE assistant_workspace SET directory_identity = ?, volume_uuid = ?
      WHERE singleton = 1 AND project_id = ? AND cwd = ? AND directory_identity = ? AND volume_uuid IS ?`)
      .run(directoryIdentity, volume?.current ?? null, assistantProjectId, cwd, previousIdentity, volume?.previous ?? null);
    return result.changes === 1;
  }

  projectRegistration(id: string) {
    const row = this.db.prepare("SELECT * FROM project_registrations WHERE id = ?").get(id) as ProjectRegistrationRow | undefined;
    return row && projectRegistrationFromRow(row);
  }

  deletedProjectNames() {
    const rows = this.db.prepare(`SELECT p.id, p.name, EXISTS (
      SELECT 1 FROM tasks t WHERE t.project_id = p.id AND t.lifecycle <> 'deleted'
    ) AS hasHistory FROM project_registrations p WHERE p.deleted = 1 AND p.name IS NOT NULL ORDER BY p.rowid`)
      .all() as { id: string; name: string; hasHistory: number }[];
    return rows.map(({ id, name, hasHistory }) => ({ id, name, deleted: true,
      ...(hasHistory ? {} : { hasHistory: false }),
    }));
  }

  markProjectDeleted(id: string) {
    this.db.prepare("UPDATE project_registrations SET deleted = 1 WHERE id = ?").run(id);
  }

  addProjectRegistration(id: string, name: string, cwd: string, directoryIdentity: string,
    directories: ProjectDirectoryBinding[] = [], volumeUuid?: string) {
    this.db.prepare(`INSERT INTO project_registrations (id, name, cwd, directory_identity, additional_directories, volume_uuid)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, name, cwd, directoryIdentity, directories.length ? JSON.stringify(directories) : null,
      volumeUuid ?? null);
  }

  replaceProjectAdditionalDirectories(id: string, previous: ProjectDirectoryBinding[], next: ProjectDirectoryBinding[]) {
    const result = this.db.prepare(`UPDATE project_registrations SET additional_directories = ?
      WHERE id = ? AND deleted = 0 AND cwd IS NOT NULL AND additional_directories IS ?`)
      .run(next.length ? JSON.stringify(next) : null, id, previous.length ? JSON.stringify(previous) : null);
    return result.changes === 1;
  }

  confirmProjectDirectory(id: string, directoryIdentity: string, previousIdentity: string | null,
    volume?: { previous?: string; current?: string }) {
    const result = this.db.prepare(`UPDATE project_registrations SET directory_identity = ?, volume_uuid = ?
      WHERE id = ? AND deleted = 0 AND cwd IS NOT NULL AND directory_identity IS ? AND volume_uuid IS ?`)
      .run(directoryIdentity, volume?.current ?? null, id, previousIdentity, volume?.previous ?? null);
    return result.changes === 1;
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
    const stored = writeTransaction(this.db, () => {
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

  assignmentFileReferences(id: string) {
    const value = this.db.prepare("SELECT file_reference_input AS input FROM assignments WHERE id = ?").get(id)?.input;
    return typeof value === "string" ? parseFileReferenceInput(value) : undefined;
  }

  private releaseImage(id: string) {
    this.db.prepare(`DELETE FROM input_image_blobs
      WHERE image_id = (SELECT id FROM input_images WHERE assignment_id = ?)`).run(id);
  }

  searchHistory(query: HistoryQuery) { return searchHistory(this.db, query); }

  recentTasks() {
    return this.sidebarTaskRows().map(({ lifecycle: _lifecycle, canArchive, ...task }) => ({
      ...task, canArchive: Boolean(canArchive),
    }));
  }

  sidebarTasks(taskIds: readonly string[]) {
    const tasks = [];
    const archivedTaskIds: string[] = [];
    const deletedTaskIds: string[] = [];
    const taskRevisions: Record<string, number> = Object.create(null);
    for (const { lifecycle, canArchive, ...task } of this.sidebarTaskRows(taskIds)) {
      taskRevisions[task.taskId] = task.taskRevision;
      if (lifecycle === "archived") archivedTaskIds.push(task.taskId);
      else if (lifecycle === "deleted") deletedTaskIds.push(task.taskId);
      else tasks.push({ ...task, canArchive: Boolean(canArchive) });
    }
    return { tasks, archivedTaskIds, deletedTaskIds, taskRevisions };
  }

  private sidebarTaskRows(taskIds?: readonly string[]) {
    // A task's last message is its newest reply, or the newest instruction still waiting for one.
    // Leaving the queue is not a message, so the start time only stands in for a missing send time.
    // Cancelled queue entries left the conversation.
    const order = taskIds ? "t.rowid DESC" : `coalesce((
        SELECT max(coalesce(lm.finished_at, la.client_submitted_at, la.started_at))
        FROM assignments la LEFT JOIN assignment_metrics lm ON lm.assignment_id = la.id
        WHERE la.task_id = t.id AND la.cancelled_at IS NULL
      ), t.created_at) DESC, t.rowid DESC`;
    const scope = taskIds ? `t.id IN (${taskIds.map(() => "?").join(", ")})` : "t.lifecycle = 'active'";
    return this.db.prepare(`
      SELECT t.id AS taskId, t.lifecycle, t.project_id AS projectId, t.title, substr(t.objective, 1, 160) AS objective,
        t.created_at AS createdAt, coalesce(v.revision, 0) AS taskRevision,
        a.id AS latestAssignmentId, a.tool_id AS latestToolId, a.state AS latestState,
        a.cancelled_at AS latestCancelledAt, m.finished_at AS latestFinishedAt,
        CASE WHEN t.lifecycle = 'active' THEN NOT (${taskIsBusy}) ELSE 0 END AS canArchive
      FROM tasks t
      LEFT JOIN task_revisions v ON v.task_id = t.id
      LEFT JOIN assignments a ON t.lifecycle = 'active' AND a.rowid = ${taskStatusAssignment}
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE ${scope}
      ORDER BY ${order}
    `).all(...(taskIds ?? [])) as (Task & {
      title: string | null; lifecycle: TaskLifecycle; taskRevision: number; latestAssignmentId: string | null; latestToolId: string | null; latestState: string | null;
      latestCancelledAt: string | null; latestFinishedAt: string | null; canArchive: number;
    })[];
  }

  queueSummary() { return this.workspaceQueries.queueSummary(); }

  hasQueuedDispatches() {
    return Boolean(this.db.prepare("SELECT 1 FROM assignments WHERE state = 'queued' LIMIT 1").get());
  }

  queueNeedsCheck(after = 0) { return this.workspaceQueries.queueNeedsCheck(after); }

  queueSessionState(toolId: string, sessionId: string, includeQueued = false) {
    return this.workspaceQueries.queueSessionState(toolId, sessionId, includeQueued);
  }

  overview(query: OverviewQuery, recoverableProjectIds: string[]) {
    return this.workspaceQueries.overview(query, recoverableProjectIds);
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
      WHERE a.tool_id = ? AND ${dispatchHistoryTurn("a.")} ${condition}
    `).get(...params);
    const recent = this.db.prepare(`
      SELECT a.id AS assignmentId, a.task_id AS taskId, a.state, a.error, a.started_at AS startedAt,
        a.cancelled_at AS cancelledAt,
        substr(t.objective, 1, 160) AS objective, t.title, t.project_id AS projectId,
        m.finished_at AS finishedAt, m.telemetry, o.model_id AS modelId,
        o.reasoning_effort AS reasoningEffort, o.session_options AS sessionOptions
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      LEFT JOIN assignment_options o ON o.assignment_id = a.id
      WHERE a.tool_id = ? AND t.lifecycle = 'active' AND ${dispatchHistoryTurn("a.")} ${condition}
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

  resolveAssignmentSettings(projectId: string, toolId: string, settings?: DispatchSettings,
    { resume = false, review = false, defaultTimeoutMs }: { resume?: boolean; review?: boolean; defaultTimeoutMs?: number } = {}) {
    const defaults = review ? undefined : this.toolPreferences(projectId, toolId);
    const composerSettings = settings?.composerSettings === true;
    const modelId = settings?.modelId ?? (resume || composerSettings ? undefined : defaults?.modelId);
    const reasoningEffort = settings?.reasoningEffort ??
      (!resume && !composerSettings && modelId === defaults?.modelId ? defaults?.reasoningEffort : undefined);
    const timeoutMs = defaults?.timeoutMs ?? defaultTimeoutMs;
    return { ...settings, modelId, reasoningEffort, timeoutMs };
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

  composerDefaults(projectId: string, toolId: string) {
    const recent = this.db.prepare(`SELECT settings FROM recent_composer_settings
      WHERE project_id = ? AND tool_id = ?`).get(projectId, toolId);
    if (recent) return { settings: JSON.parse(String(recent.settings)), source: "recent" };
    const { modelId, reasoningEffort } = this.toolPreferences(projectId, toolId);
    return { settings: { modelId, reasoningEffort }, source: modelId || reasoningEffort ? "project" : "tool" };
  }

  task(taskId: string) {
    const row = this.db.prepare(`SELECT ${TASK_FIELDS}, title, lifecycle FROM tasks WHERE id = ? AND lifecycle <> 'deleted'`).get(taskId);
    if (!row) throw new RequestError(404, "找不到任务", "TASK_NOT_FOUND");
    return row as Task & { title: string | null; lifecycle: "active" | "archived" };
  }

  private taskCanArchive(taskId: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND NOT (${taskIsBusy})`).get(taskId));
  }

  changeTaskLifecycle(taskId: string, action: TaskLifecycleAction): { taskId: string; lifecycle: TaskLifecycle; taskRevision: number } {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.changeTaskLifecycle(taskId, action));
    const { lifecycle } = this.task(taskId);
    if (action === "archive") {
      if (lifecycle !== "active") throw new RequestError(409, "任务已归档", "TASK_ARCHIVED");
      if (!this.taskCanArchive(taskId)) {
        throw new RequestError(409, "任务有未结束的派发，请处理后再归档", "TASK_BUSY");
      }
    } else if (lifecycle !== "archived") {
      throw new RequestError(409, "此操作仅适用于已归档任务", "TASK_NOT_ARCHIVED");
    }
    const next: TaskLifecycle = action === "archive" ? "archived" : action === "delete" ? "deleted" : "active";
    this.db.prepare("UPDATE tasks SET lifecycle = ? WHERE id = ?").run(next, taskId);
    if (next === "deleted") this.push.discardTask(taskId);
    return { taskId, lifecycle: next, taskRevision: this.advanceTaskRevision(taskId) };
  }

  /**
   * Moves session segments to another task of the same project. A segment is every turn of one native session
   * in this task, or one finished turn without a session (`assignment:<id>`). Reviews and verdicts follow
   * the turns they review. `"all"` moves every segment and archives the emptied task.
   */
  moveSessions(sourceTaskId: string, sessionKeys: readonly string[] | "all", target: MoveTarget, expectedTaskVersion: string): {
    taskId: string; targetTaskId: string; assignmentIds: string[]; sourceEmpty: boolean; archived?: true;
  } {
    if (!this.db.isTransaction) {
      return writeTransaction(this.db, () => this.moveSessions(sourceTaskId, sessionKeys, target, expectedTaskVersion));
    }
    const source = this.writableTask(sourceTaskId);
    if (this.resumeVersion(sourceTaskId) !== expectedTaskVersion) {
      throw new RequestError(409, "任务已更新，请刷新后再移动", "TASK_VERSION_CHANGED");
    }
    if ("taskId" in target) {
      if (target.taskId === sourceTaskId) throw new RequestError(400, "目标任务不能是当前任务");
      if (this.writableTask(target.taskId).projectId !== source.projectId) {
        throw new RequestError(400, "只能移到同一项目的任务");
      }
      if (this.resumeVersion(target.taskId) !== target.expectedTaskVersion) {
        throw new RequestError(409, "目标任务已更新，请刷新后再移动", "TASK_VERSION_CHANGED");
      }
    }
    const { rows, segmentOf } = this.sessionSegments(sourceTaskId);
    const selected = new Set(sessionKeys === "all" ? segmentOf.values() : sessionKeys);
    const known = new Set(segmentOf.values());
    if ([...selected].some(key => !known.has(key))) {
      throw new RequestError(409, "要移动的会话已不在此任务中，请刷新后重试", "SESSION_MOVE_STALE");
    }
    const moved = rows.filter(row => selected.has(segmentOf.get(row.id)!));
    const reasons = this.moveRejections(rows, moved);
    if (reasons.size) throw new RequestError(409, [...reasons].join("；"), "SESSION_MOVE_REJECTED");
    const targetTaskId = "taskId" in target ? target.taskId
      : this.insertTask(source.projectId, moved[0]?.instruction ?? source.objective, target.new.title);
    const assignmentIds = moved.map(row => row.id);
    // Triggers advance only the new owner's revision.
    this.db.prepare("UPDATE assignments SET task_id = ? WHERE id IN (SELECT value FROM json_each(?))")
      .run(targetTaskId, JSON.stringify(assignmentIds));
    this.advanceTaskRevision(sourceTaskId);
    this.refreshLatestDelivery(sourceTaskId);
    this.refreshLatestDelivery(targetTaskId);
    const merge = sessionKeys === "all";
    if (merge) this.changeTaskLifecycle(sourceTaskId, "archive");
    return { taskId: sourceTaskId, targetTaskId, assignmentIds, sourceEmpty: moved.length === rows.length,
      ...(merge ? { archived: true as const } : {}) };
  }

  /** Every turn of a task with its segment key: one per native session, or `assignment:<id>` for a turn without one. */
  private sessionSegments(taskId: string) {
    const rows = this.db.prepare(`SELECT a.id, a.tool_id AS toolId, a.state IN (${activeAssignmentStates}) AS active, a.instruction,
        ar.source_assignment_id AS reviewSourceId, s.fork_from_assignment_id AS forkRootId,
        ${conversationSessionColumn} AS sessionId, (${paOriginPredicate(this.db, "a", { anyLink: true })}) AS paLinked,
        r.id AS resultId, a.source_result_id AS sourceResultId, a.material_source_result_id AS materialSourceResultId,
        a.started_at AS startedAt, m.finished_at AS finishedAt, substr(r.text, 1, 300) AS answer
      FROM assignments a ${dispatchSessionJoins} LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id
      LEFT JOIN results r ON r.assignment_id = a.id LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? ORDER BY a.rowid`).all(taskId) as SegmentRow[];
    const segmentOf = new Map<string, string>();
    for (const row of rows) {
      if (!row.reviewSourceId) segmentOf.set(row.id, row.sessionId === null ? `assignment:${row.id}` : JSON.stringify([row.toolId, row.sessionId]));
    }
    for (const row of rows) {
      if (row.reviewSourceId) segmentOf.set(row.id, segmentOf.get(row.reviewSourceId) ?? `assignment:${row.id}`);
    }
    return { rows, segmentOf };
  }

  /** The reasons moving `moved` out of a task whose turns are `rows` is refused. */
  private moveRejections(rows: SegmentRow[], moved: SegmentRow[]) {
    const movedIds = new Set(moved.map(row => row.id));
    const reasons = new Set<string>();
    for (const row of moved) {
      if (row.active) reasons.add("会话进行中，结束后再移动");
      if (row.paLinked) reasons.add("这是个人助理委托的会话，暂不支持移动");
    }
    // A pending handoff verifies its source result in its own task when the prompt is built at launch.
    const movedResults = new Set(moved.flatMap(row => row.resultId ? [row.resultId] : []));
    if (rows.some(row => row.active && !movedIds.has(row.id) &&
        [row.sourceResultId, row.materialSourceResultId].some(id => id && movedResults.has(id)))) {
      reasons.add("有未结束的交接引用这些会话的答复，结束后再移动");
    }
    // session_forks is keyed by the fork root. Keep retries of a failed fork in the root's task.
    const roots = new Set(rows.map(row => row.id));
    if (rows.some(row => row.forkRootId && row.forkRootId !== row.id && roots.has(row.forkRootId) &&
        movedIds.has(row.id) !== movedIds.has(row.forkRootId))) {
      reasons.add("分叉重试与原失败派发需要一起移动");
    }
    return reasons;
  }

  /**
   * Bounded material for PA session organizing: the project's active tasks with activity since `since`, newest first,
   * and the segments of each that can move on their own. Tasks with PA-delegated turns are left out. A task is mergeable when all of its segments can move together.
   */
  organizeCandidates(projectId: string, since: string, limit = 30) {
    const tasks = this.db.prepare(`SELECT t.id AS taskId, t.title, t.objective,
        max(t.created_at, coalesce(max(a.started_at), ''), coalesce(max(m.finished_at), '')) AS activeAt
      FROM tasks t LEFT JOIN assignments a ON a.task_id = t.id LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE t.project_id = ? AND t.lifecycle = 'active' GROUP BY t.id HAVING activeAt >= ?
      ORDER BY activeAt DESC, t.rowid DESC LIMIT ?`).all(projectId, since, limit) as {
        taskId: string; title: string | null; objective: string; activeAt: string;
      }[];
    const ownerOf = this.db.prepare("SELECT task_id AS taskId FROM assignments WHERE id = ?");
    return tasks.flatMap(task => {
      const { rows, segmentOf } = this.sessionSegments(task.taskId);
      // A task holding PA-delegated turns carries PA material in its objective too. Leave it out entirely.
      if (rows.some(row => row.paLinked)) return [];
      const groups = new Map<string, SegmentRow[]>();
      for (const row of rows) {
        const key = segmentOf.get(row.id)!;
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
      }
      const segments = [...groups].map(([key, members]) => {
        const turns = members.filter(row => !row.reviewSourceId);
        const first = turns[0] ?? members[0];
        const answered = turns.filter(row => row.answer !== null).at(-1);
        const times = members.flatMap(row => [row.startedAt, row.finishedAt]).filter((value): value is string => Boolean(value)).sort();
        const forkRoot = first.forkRootId && first.forkRootId !== first.id ? first.forkRootId : undefined;
        const forkKey = forkRoot && segmentOf.get(forkRoot);
        const forkTask = forkRoot && !forkKey ? (ownerOf.get(forkRoot) as { taskId: string } | undefined)?.taskId : undefined;
        return { key, toolId: first.toolId, firstInstruction: first.instruction.slice(0, 200), lastAnswer: answered?.answer ?? null,
          firstAt: times[0] ?? null, lastAt: times.at(-1) ?? null,
          ...(forkKey && forkKey !== key ? { forkFromKey: forkKey } : {}), ...(forkTask ? { forkFromTaskId: forkTask } : {}),
          movable: !this.moveRejections(rows, members).size };
      });
      return [{ taskId: task.taskId, title: task.title, objective: task.objective.slice(0, 200), version: this.resumeVersion(task.taskId),
        mergeable: rows.length > 0 && !this.moveRejections(rows, rows).size,
        segments }];
    });
  }

  /** Mirrors the overview_record_delivery_by_completion trigger for a task whose turns changed owner. */
  private refreshLatestDelivery(taskId: string) {
    this.db.prepare("DELETE FROM overview_latest_deliveries WHERE task_id = ?").run(taskId);
    this.db.prepare(`INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
      SELECT t.id, a.id, coalesce(m.finished_at, a.started_at, t.created_at), a.rowid
      FROM tasks t JOIN assignments a ON a.task_id = t.id JOIN results r ON r.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE t.id = ? AND a.state = 'succeeded'
      ORDER BY coalesce(m.finished_at, a.started_at, t.created_at) DESC, a.rowid DESC LIMIT 1`).run(taskId);
  }

  private advanceTaskRevision(taskId: string) {
    const { revision } = this.db.prepare(`INSERT INTO task_revisions (task_id, revision) VALUES (?, 1)
      ON CONFLICT(task_id) DO UPDATE SET revision = revision + 1
      RETURNING revision`).get(taskId) as { revision: number };
    return revision;
  }

  renameTask(taskId: string, title: string, expectedTitle: string | null): {
    taskId: string; title: string; taskRevision: number; version: string;
  } {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.renameTask(taskId, title, expectedTitle));
    const current = this.writableTask(taskId).title;
    if (current !== title && current !== expectedTitle) {
      throw new RequestError(409, "任务标题已变化，请刷新后再编辑", "TASK_TITLE_CHANGED");
    }
    let taskRevision: number;
    if (current !== title) {
      this.db.prepare("UPDATE tasks SET title = ?, title_revision = title_revision + 1 WHERE id = ?").run(title, taskId);
      taskRevision = this.advanceTaskRevision(taskId);
    } else taskRevision = this.taskRevision(taskId);
    return { taskId, title, taskRevision, version: taskVersionToken(taskId, taskRevision) };
  }

  /** Applies an adapter-reported title only when the task still has no manual title. */
  setAutoTaskTitle(taskId: string, title: string): boolean {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.setAutoTaskTitle(taskId, title));
    const trimmed = title.trim().replace(/\s+/g, " ").slice(0, 160);
    if (!trimmed) return false;
    const row = this.db.prepare("SELECT title, title_revision AS titleRevision, lifecycle FROM tasks WHERE id = ?")
      .get(taskId) as { title: string | null; titleRevision: number; lifecycle: string } | undefined;
    if (!row || row.lifecycle !== "active" || row.title !== null || row.titleRevision !== 0) return false;
    this.db.prepare("UPDATE tasks SET title = ?, title_revision = title_revision + 1 WHERE id = ?").run(trimmed, taskId);
    this.advanceTaskRevision(taskId);
    return true;
  }

  writableTask(taskId: string) {
    const task = this.task(taskId);
    if (task.lifecycle === "archived") throw new RequestError(409, "任务已归档，请恢复后再操作", "TASK_ARCHIVED");
    return task;
  }

  private readTaskBodies(taskId: string, ids: string[], explicit: boolean) {
    const bodies = new Map<string, Partial<FileReferenceInput> & { assignmentId: string; instruction: string; error: string | null;
      result: Result | null; deliveryEvidence: DeliveryEvidence | null; unknownAppendText?: string; processFeedback?: ProcessFeedback; externalHandoff?: ExternalHandoff }>();
    if (!ids.length) return bodies;
    const sizes = this.db.prepare(`SELECT a.id AS id,
        octet_length(a.instruction) + coalesce(octet_length(a.file_reference_input), 0) + coalesce(octet_length(a.error), 0) +
        coalesce(octet_length(r.text), 0) + coalesce(octet_length(b.boundaries), 0) +
        coalesce(octet_length(m.delivery_evidence), 0) + coalesce(octet_length(m.process_feedback), 0) +
        coalesce(octet_length(a.external_handoff), 0) + coalesce(octet_length(${unknownAppendText}), 0) AS bytes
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
      const { assignmentId, instruction, fileReferenceInput, error, resultId, resultText, resultMessageBoundaries, deliveryEvidence,
        processFeedbackJson, unknownAppendText, externalHandoffJson } = read.get(taskId, id) as BodyRow;
      const body = { assignmentId, instruction, error, result: assignmentResult(resultId, resultText, resultMessageBoundaries),
        ...parseFileReferenceInput(fileReferenceInput),
        deliveryEvidence: deliveryEvidence === null ? null : JSON.parse(deliveryEvidence) as DeliveryEvidence,
        ...(unknownAppendText ? { unknownAppendText } : {}),
        ...(processFeedbackJson ? { processFeedback: JSON.parse(processFeedbackJson) as ProcessFeedback } : {}),
        ...(externalHandoffJson ? { externalHandoff: JSON.parse(externalHandoffJson) as ExternalHandoff } : {}) };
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

  processParts(taskId: string, assignmentId: string) {
    this.task(taskId);
    const row = this.db.prepare(`SELECT m.process_parts AS processPartsJson, m.process_feedback AS processFeedbackJson
      FROM assignments a LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.id = ?`).get(taskId, assignmentId) as
      { processPartsJson: string | null; processFeedbackJson: string | null } | undefined;
    if (!row) throw new RequestError(404, "找不到对应的派发记录");
    const meta = row.processFeedbackJson ? JSON.parse(row.processFeedbackJson) as ProcessFeedback : undefined;
    const parts = row.processPartsJson ? JSON.parse(row.processPartsJson) as ProcessPart[] : [];
    return {
      parts,
      ...(typeof meta?.partsVersion === "string" ? { partsVersion: meta.partsVersion } : {}),
    };
  }

  taskDetail(taskId: string, forkAccess?: ResumeAccess, resumeAccess?: ResumeAccess,
    compact?: { anchorId?: string; includeBodies?: boolean }) {
    this.db.exec("BEGIN");
    try {
      const task = this.task(taskId);
      const paOrigin = this.paOriginPredicate("a");
      const assignments = this.db.prepare(`
        SELECT ${ASSIGNMENT_STATE}, a.task_id AS taskId, a.tool_id AS toolId,
          ${compact ? "" : `${assignmentBodyColumns},`}
          a.source_result_id AS sourceResultId, a.source_start AS sourceStart, a.source_end AS sourceEnd,
          a.revision_of_review_id AS revisionOfReviewId, a.revision_quote_kind AS revisionQuoteKind,
          a.revision_quote_start AS revisionQuoteStart, a.revision_quote_end AS revisionQuoteEnd,
          ${runningSession} AS runningSessionId, s.session_id AS sessionId, s.scope AS sessionScope, s.resume_from_assignment_id AS resumeFromAssignmentId,
          CASE WHEN a.state IN (${activeAssignmentStates})
            OR (a.cancelled_at IS NOT NULL AND a.started_at IS NULL AND s.fork_from_assignment_id IS NULL)
            THEN ${dispatchSessionId} END AS targetSessionId,
          ${conversationSessionColumn} AS conversationSessionId,
          ${sourceTaskColumn("coalesce(CASE WHEN s.fork_cursor_id IS NOT NULL THEN s.fork_delivered_from_assignment_id END, s.fork_from_assignment_id)")} AS forkSourceTaskJson,
          ${sourceTaskColumn("(SELECT assignment_id FROM results WHERE id = a.source_result_id)")} AS handoffSourceTaskJson,
          ${sourceTaskColumn("a.revision_of_review_id")} AS revisionSourceTaskJson,
          s.fork_from_assignment_id AS forkFromAssignmentId,
          s.fork_delivered_from_assignment_id AS forkDeliveredFromAssignmentId,
          s.fork_points AS forkPointsJson,
          s.cursor_position AS cursorPosition,
          s.cursor_id AS cursorId,
          s.fork_cursor_id AS forkCursorId,
          a.state IN (${activeAssignmentStates}) AND s.fork_from_assignment_id IS NOT NULL
            AND f.branch_session_id IS NULL AS sessionTargetUnconfirmed,
          s.requested_session_id IS NOT NULL AS resumed,
          o.model_id AS modelId, o.reasoning_effort AS reasoningEffort, o.session_options AS sessionOptions,
          o.composer_settings AS composerSettings,
          o.timeout_ms AS timeoutMs, a.client_submitted_at AS clientSubmittedAt, a.prompt_sent_at AS promptSentAt,
          (${paOrigin}) AS paOriginated,
          a.settlement_kind AS settlementKind,
          a.acp_version AS acpVersion, a.prompt_session_id AS promptSessionId,
          a.prompt_message_id AS promptMessageId, a.prompt_accepted_at AS promptAcceptedAt,
          a.prompt_rejected_code AS promptRejectedCode, a.prompt_rejected_reason AS promptRejectedReason,
          m.finished_at AS finishedAt, m.telemetry,
          ${compact ? "NULL" : "m.delivery_evidence"} AS deliveryEvidence,
          m.failure_stage AS failureStage, m.resume_conflict AS resumeConflict,
          i.name AS imageName, i.mime_type AS imageMimeType, i.byte_length AS imageByteLength,
          a.material_source_result_id IS NOT NULL AS hasMaterial,
          a.external_handoff IS NOT NULL AS hasExternalHandoff,
          EXISTS (SELECT 1 FROM assignment_contexts WHERE assignment_id = a.id) AS hasContext,
          CASE WHEN ar.assignment_id IS NOT NULL THEN json_object(
            'sourceAssignmentId', ar.source_assignment_id, 'sourceResultId', ar.source_result_id,
            'evidenceKind', ar.evidence_kind, 'diffTruncated', json(
              CASE WHEN ar.diff_truncated THEN 'true' ELSE 'false' END), 'changedFiles', json(coalesce(ar.changed_files, '[]')),
            'worktreeMutated', json(CASE WHEN ar.worktree_mutated THEN 'true' ELSE 'false' END),
            'mutatedFiles', json(coalesce(ar.mutated_paths, '[]')), 'parsedVerdict', ar.parsed_verdict
          ) END AS reviewJson,
          CASE WHEN av.assignment_id IS NOT NULL THEN json_object(
            'verdict', av.verdict, 'reasonTags', json(av.reason_tags), 'note', av.note, 'updatedAt', av.updated_at
          ) END AS verdictJson,
          c.updated_at AS checkpointUpdatedAt, c.stage AS checkpointStage, c.prompt_attempted AS checkpointPromptAttempted,
          c.stop_reason AS checkpointStopReason
        FROM assignments a ${compact ? "LEFT JOIN results r ON r.assignment_id = a.id" : assignmentBodyJoins}
        ${dispatchSessionJoins}
        LEFT JOIN assignment_options o ON o.assignment_id = a.id
        LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
        LEFT JOIN input_images i ON i.assignment_id = a.id
        LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id = a.id AND a.state = 'needs_check'
        LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id
        LEFT JOIN assignment_verdicts av ON av.assignment_id = a.id
        WHERE a.task_id = ? AND ${dispatchHistoryTurn("a.")} ORDER BY a.rowid
      `).all(taskId) as (Omit<Assignment, "instruction" | "error"> &
        Partial<Omit<BodyRow, "assignmentId" | "resultId">> & {
        resultId: string | null; runningSessionId: string | null; sessionId: string | null; sessionScope: string | null; forkSourceTaskJson: string | null; handoffSourceTaskJson: string | null; revisionSourceTaskJson: string | null;
        revisionOfReviewId: string | null; revisionQuoteKind: "full" | "source" | null;
        revisionQuoteStart: number | null; revisionQuoteEnd: number | null;
        targetSessionId: string | null; conversationSessionId: string | null;
        resumeFromAssignmentId: string | null; forkFromAssignmentId: string | null;
        cursorId: string | null; forkCursorId: string | null; cursorPosition: string | null; forkPointsJson: string | null;
        forkDeliveredFromAssignmentId: string | null;
        resumed: 0 | 1; sessionTargetUnconfirmed: 0 | 1;
        modelId: string | null; reasoningEffort: string | null; sessionOptions: string | null; composerSettings: 0 | 1 | null;
        timeoutMs: number | null; clientSubmittedAt: string | null; promptSentAt: string | null;
        paOriginated: 0 | 1; settlementKind: string | null;
        acpVersion: 1 | 2 | null; promptSessionId: string | null; promptMessageId: string | null;
        promptAcceptedAt: string | null; promptRejectedCode: number | null; promptRejectedReason: string | null;
        finishedAt: string | null; telemetry: string | null; deliveryEvidence: string | null;
        failureStage: ToolFailureStage | null; resumeConflict: 0 | 1 | null;
        imageName: string | null; imageMimeType: ImageSummary["mimeType"] | null; imageByteLength: number | null;
        hasMaterial: 0 | 1; hasContext: 0 | 1; hasExternalHandoff: 0 | 1;
        reviewJson: string | null; verdictJson: string | null;
        checkpointUpdatedAt: string | null; checkpointStage: ToolFailureStage | null; checkpointPromptAttempted: 1 | null;
        checkpointStopReason: string | null;
      })[];
      const includeBodies = compact && compact.includeBodies !== false;
      const anchor = includeBodies && compact.anchorId && assignments.find(({ assignmentId, resultId }) =>
        assignmentId === compact.anchorId || resultId === compact.anchorId);
      const bodyIds = includeBodies ? assignments.slice(-taskBodiesLimit).reverse().map(({ assignmentId }) => assignmentId) : [];
      if (anchor) {
        const index = bodyIds.indexOf(anchor.assignmentId);
        if (index >= 0) bodyIds.splice(index, 1);
        bodyIds.unshift(anchor.assignmentId);
        if (bodyIds.length > taskBodiesLimit) bodyIds.pop();
      }
      const bodies = includeBodies ? this.readTaskBodies(taskId, bodyIds, false) : undefined;
      const { revision: taskRevision, resumeRevision } = this.taskVersionNumbers(taskId);
      // Queued turns show the same session blocker as the overview.
      const blockers = this.workspaceQueries.queuedOccupancy(assignments.filter(item => item.state === "queued").map(item => item.assignmentId));
      return {
        ...task, canArchive: task.lifecycle === "active" && this.taskCanArchive(taskId),
        taskRevision, version: taskVersionToken(taskId, taskRevision),
        resumeVersion: taskVersionToken(taskId, resumeRevision), ...(compact ? { view: "compact" as const } : {}),
        assignments: assignments.map(({ resultId, resultText, resultMessageBoundaries, conversationSessionId, fileReferenceInput,
          resumed, sessionTargetUnconfirmed, telemetry, sessionOptions, composerSettings, deliveryEvidence, processFeedbackJson, unknownAppendText: storedAppendText,
          imageName, imageMimeType, imageByteLength, sourceStart, sourceEnd, hasMaterial, hasContext, hasExternalHandoff, externalHandoffJson,
          failureStage, resumeConflict, forkFromAssignmentId, forkDeliveredFromAssignmentId, cursorId, forkCursorId, cursorPosition, forkPointsJson,
          runningSessionId, sessionScope, checkpointUpdatedAt, checkpointStage,
          checkpointPromptAttempted, checkpointStopReason, reviewJson, verdictJson,
          revisionOfReviewId, revisionQuoteKind, revisionQuoteStart, revisionQuoteEnd,
          acpVersion, promptSessionId, promptMessageId, promptAcceptedAt, promptRejectedCode, promptRejectedReason,
          paOriginated, settlementKind, forkSourceTaskJson, handoffSourceTaskJson, revisionSourceTaskJson, ...item }, index) => {
          const toolFork = task.lifecycle === "active" && (item.state === "failed" || item.state === "interrupted")
            ? forkAccess?.(item.toolId) : undefined;
          const recovery = toolFork
            ? this.forkRecovery(taskId, item.toolId, item.assignmentId, toolFork) : undefined;
          const forkPoints = parseForkPoints(forkPointsJson);
          const canCursorFork = Boolean(
            task.lifecycle === "active" && !reviewJson && item.state === "succeeded" &&
            (forkPoints === undefined ? cursorId : forkPoints.some(point => point.canFork)) &&
            canResumeSession(item, sessionScope, forkAccess),
          );
          const status = recovery?.attempt?.cursorRejected ? "rejected" as const : recovery?.attempt
            ? recovery.attempt.branchSessionId ? "created" as const : !recovery.active ? "unknown" as const : undefined
            : undefined;
          const body = bodies?.get(item.assignmentId);
          const unknownAppendText = body?.unknownAppendText ?? storedAppendText;
          const processFeedback = body?.processFeedback ?? (processFeedbackJson ? JSON.parse(processFeedbackJson) as ProcessFeedback : undefined);
          const sourceTasks = Object.fromEntries(Object.entries({ fork: forkSourceTaskJson, handoff: handoffSourceTaskJson,
            revision: revisionSourceTaskJson }).flatMap(([kind, json]) => json ? [[kind, JSON.parse(json) as SourceTask]] : []));
          return {
            ...item, paOriginated: Boolean(paOriginated), settlementKind,
            ...(Object.keys(sourceTasks).length ? { sourceTasks } : {}),
            ...(hasContext ? { hasContext: true } : {}), ...blockers.get(item.assignmentId),
            ...(revisionOfReviewId ? { revisionOfReviewId, revisionQuoteKind,
              ...(revisionQuoteStart !== null && revisionQuoteEnd !== null
                ? { revisionQuoteRange: { start: revisionQuoteStart, end: revisionQuoteEnd } } : {}) } : {}),
            ...(acpVersion ? { acpVersion } : {}),
            ...(promptSessionId !== null ? { promptSessionId } : {}),
            ...(promptMessageId !== null ? { promptMessageId } : {}),
            ...(promptAcceptedAt !== null ? { promptAcceptedAt } : {}),
            ...(promptRejectedCode !== null ? { promptRejectedCode, promptRejectedReason } : {}),
            ...(cursorId ? { cursorId } : {}),
            ...(cursorPosition ? { cursorPosition } : {}),
            ...(forkPoints !== undefined ? { forkPoints: canCursorFork ? forkPoints : forkPoints.map(point => ({ ...point, canFork: false })) } : {}),
            ...(forkCursorId && forkDeliveredFromAssignmentId ? { forkDeliveredFromAssignmentId } : {}),
            ...(forkCursorId ? { forkCursorId } : {}),
            ...(canCursorFork ? { canCursorFork: true } : {}),
            ...(compact ? { turn: index + 1, bodiesLoaded: body !== undefined } : {}),
            ...(body ? { instruction: body.instruction, error: body.error } : {}),
            ...(unknownAppendText ? { unknownAppendText } : {}),
            ...(body?.instructionParts ? { instructionParts: body.instructionParts, fileReferenceBinding: body.fileReferenceBinding }
              : parseFileReferenceInput(fileReferenceInput)),
            conversationKey: conversationSessionId === null ? null : JSON.stringify([item.toolId, conversationSessionId]),
            canResume: task.lifecycle === "active" && !reviewJson && item.state === "succeeded" && canResumeSession(item, sessionScope, resumeAccess),
            ...(runningSessionId && task.lifecycle === "active" && !reviewJson &&
              canResumeSession({ ...item, sessionId: runningSessionId }, sessionScope, resumeAccess) ? { canQueueResume: true } : {}),
            ...(reviewJson ? { review: JSON.parse(reviewJson) } : {}),
            ...(verdictJson ? { verdict: JSON.parse(verdictJson) } : {}),
            ...(sessionTargetUnconfirmed ? { sessionTargetUnconfirmed: true } : {}),
            sourceRange: sourceStart !== null && sourceEnd !== null ? { start: sourceStart, end: sourceEnd } : null,
            resumed: Boolean(resumed),
            telemetry: telemetry === null ? null : JSON.parse(telemetry) as ToolTelemetry,
            deliveryEvidence: body ? body.deliveryEvidence : deliveryEvidence === null ? null : JSON.parse(deliveryEvidence) as DeliveryEvidence,
            ...(processFeedback ? { processFeedback } : {}),
            ...(hasExternalHandoff ? { hasExternalHandoff: true } : {}),
            ...(body?.externalHandoff ? { externalHandoff: body.externalHandoff } : externalHandoffJson ?
              { externalHandoff: JSON.parse(externalHandoffJson) as ExternalHandoff } : {}),
            sessionOptions: sessionOptions === null ? null : JSON.parse(sessionOptions) as Record<string, string>,
            ...(composerSettings ? { composerSettings: true } : {}),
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
            ...(recovery && !recovery.active && status !== "unknown" && status !== "rejected" ? {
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
    return taskVersionToken(taskId, this.taskRevision(taskId));
  }

  resumeVersion(taskId: string) {
    return taskVersionToken(taskId, this.taskVersionNumbers(taskId).resumeRevision);
  }

  private taskVersionNumbers(taskId: string) {
    const row = this.db.prepare(`SELECT coalesce(v.revision, 0) AS revision, t.title_revision AS titleRevision
      FROM tasks t LEFT JOIN task_revisions v ON v.task_id = t.id WHERE t.id = ?`).get(taskId);
    const revision = Number(row?.revision ?? 0);
    return { revision, resumeRevision: revision - Number(row?.titleRevision ?? 0) };
  }

  private taskRevision(taskId: string) {
    const row = this.db.prepare("SELECT revision FROM task_revisions WHERE task_id = ?").get(taskId);
    return Number(row?.revision ?? 0);
  }

  taskStatus(taskId: string) {
    const row = this.db.prepare(`
      SELECT t.project_id AS projectId, coalesce(v.revision, 0) AS revision, t.title_revision AS titleRevision,
        EXISTS(SELECT 1 FROM assignments WHERE task_id = t.id AND state IN (${activeAssignmentStates})) AS active
      FROM tasks t LEFT JOIN task_revisions v ON v.task_id = t.id WHERE t.id = ? AND t.lifecycle <> 'deleted'
    `).get(taskId);
    if (!row) throw new RequestError(404, "找不到任务", "TASK_NOT_FOUND");
    return { projectId: String(row.projectId), version: taskVersionToken(taskId, Number(row.revision)),
      resumeVersion: taskVersionToken(taskId, Number(row.revision) - Number(row.titleRevision)), active: Boolean(row.active) };
  }

  /** What a move or merge submits. The write transaction checks all of it again. */
  taskVersions(taskIds: readonly string[]) {
    return taskIds.map(taskId => {
      const row = this.db.prepare("SELECT project_id AS projectId, lifecycle FROM tasks WHERE id = ? AND lifecycle <> 'deleted'").get(taskId);
      if (!row) throw new RequestError(404, "找不到任务", "TASK_NOT_FOUND");
      return { taskId, projectId: String(row.projectId), lifecycle: String(row.lifecycle), resumeVersion: this.resumeVersion(taskId) };
    });
  }

  taskToolIds(taskId: string) {
    return this.db.prepare("SELECT DISTINCT tool_id AS toolId FROM assignments WHERE task_id = ?").all(taskId)
      .map(row => String(row.toolId));
  }

  hasResumeCandidate(taskId: string, toolId: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.tool_id = ? AND ${resumeSession} IS NOT NULL
        AND ${ordinaryAssignment} LIMIT 1
    `).get(taskId, toolId));
  }

  recentResumeMatches(taskId: string, expectedVersion: string, toolId: string, assignmentId: string,
    resumeAccess: ResumeAccess) {
    if (this.resumeVersion(taskId) !== expectedVersion) return false;
    const sessionFields = `a.state, a.tool_id AS toolId, ${resumeSession} AS sessionId, s.scope AS sessionScope`;
    const source = this.db.prepare(`
      SELECT ${sessionFields} FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.id = ? AND ${ordinaryAssignment}
    `);
    const picked = source.get(taskId, assignmentId) as SessionAssignment | undefined;
    if (!picked || picked.toolId !== toolId || !canResumeSession(picked, picked.sessionScope, resumeAccess)) return false;
    let latestOrdinal = 0;
    for (const row of this.db.prepare(`
      SELECT ${sessionFields}, a.rowid AS ordinal FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND ${resumeSession} IS NOT NULL
        AND ${ordinaryAssignment} ORDER BY a.rowid DESC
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
        AND ${ordinaryAssignment}
        AND (a.tool_id <> ? OR ${dispatchSessionId} IS NOT ?
          OR (s.fork_from_assignment_id IS NOT NULL AND f.branch_session_id IS NULL))
      LIMIT 1
    `).get(taskId, latestOrdinal, toolId, picked.sessionId);
    return !unresolved;
  }

  material(taskId: string, assignmentId: string) {
    return this.db.prepare(`SELECT material_text AS text, material_source_result_id AS sourceResultId
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      WHERE a.task_id = ? AND a.id = ? AND t.lifecycle <> 'deleted'
        AND material_text IS NOT NULL AND material_source_result_id IS NOT NULL
    `).get(taskId, assignmentId) as HandoffMaterial | undefined;
  }

  sourceAssignment(taskId: string, resultId: string) {
    return this.db.prepare(`SELECT a.id AS assignmentId, m.delivery_evidence AS deliveryEvidence
      FROM results r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND r.id = ? AND t.lifecycle <> 'deleted' AND a.state = 'succeeded'
    `).get(taskId, resultId) as { assignmentId: string; deliveryEvidence: string | null } | undefined;
  }

  /** Delivered text for artifact lookup. No state filter: background work keeps a delivered dispatch running. */
  artifactResult(taskId: string, resultId: string) {
    return this.db.prepare(`SELECT t.project_id AS projectId, r.text, m.finished_at AS finishedAt,
        m.process_feedback AS processFeedback
      FROM results r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND r.id = ? AND t.lifecycle <> 'deleted'
    `).get(taskId, resultId) as { projectId: string; text: string; finishedAt: string | null;
      processFeedback: string | null } | undefined;
  }

  reviewSource(taskId: string, sourceAssignmentId: string) {
    this.writableTask(taskId);
    const row = this.db.prepare(`SELECT a.id AS sourceAssignmentId, a.tool_id AS toolId, a.state,
      a.instruction AS sourceInstruction, t.id AS taskId, t.project_id AS projectId, t.objective,
      r.id AS sourceResultId, r.text, m.delivery_evidence AS deliveryEvidence,
      m.process_feedback AS processFeedback, ar.assignment_id AS reviewId
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      LEFT JOIN results r ON r.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id
      WHERE t.id = ? AND a.id = ?`).get(taskId, sourceAssignmentId) as
      (ReviewSource & { state: string; deliveryEvidence: string | null; processFeedback: string | null; reviewId: string | null }) | undefined;
    if (!row) throw new RequestError(404, "找不到派发");
    const { state, reviewId, deliveryEvidence, processFeedback, ...source } = row;
    if (state !== "succeeded" || !source.sourceResultId || reviewId) {
      throw new RequestError(409, "仅可对已成功交付的普通派发发起独立审稿");
    }
    const feedback = processFeedback ? JSON.parse(processFeedback) as ProcessFeedback : undefined;
    const hasUnreviewedFollowup = feedback?.appendUncertain === true ||
      Boolean(feedback?.subagents?.some(child => typeof child.sessionId === "string" &&
        child.sessionId === child.parentId && (child.text || child.activities?.length)));
    return { ...source, hasUnreviewedFollowup, deliveryEvidence: deliveryEvidence ? JSON.parse(deliveryEvidence) as DeliveryEvidence : undefined,
      diffCandidates: this.materialCandidates(taskId, source.sourceResultId) };
  }

  enqueueReview(source: Pick<ReviewSource, "taskId" | "sourceAssignmentId" | "sourceResultId">, draft: ReviewDraft) {
    const action = () => {
      const { taskId, sourceAssignmentId, sourceResultId } = source;
      const current = this.reviewSource(taskId, sourceAssignmentId);
      if (current.sourceResultId !== sourceResultId) throw new RequestError(409, "审稿来源结果已变化");
      const { assignmentId } = this.enqueue(taskId, draft.toolId, draft.instruction, sourceResultId, undefined,
        draft.settings, draft.timeoutMs, undefined, undefined, { freezeContext: () => draft.compiled, review: true });
      this.db.prepare(`INSERT INTO assignment_reviews
        (assignment_id, source_assignment_id, source_result_id, evidence_kind, diff_truncated, changed_files,
          workspace)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(assignmentId, sourceAssignmentId, sourceResultId,
        draft.evidenceKind, Number(draft.diffTruncated), JSON.stringify(draft.changedFiles),
        draft.workspace ? JSON.stringify(draft.workspace) : null);
      return { taskId, assignmentId };
    };
    return this.db.isTransaction ? action() : writeTransaction(this.db, action);
  }

  reviewWorkspace(id: string): ReviewWorkspace | null | undefined {
    const review = this.db.prepare("SELECT workspace FROM assignment_reviews WHERE assignment_id = ?").get(id) as
      { workspace: string | null } | undefined;
    if (review) return review.workspace ? JSON.parse(review.workspace) as ReviewWorkspace : null;
  }

  recordReviewStart(id: string, fingerprint: string) {
    this.db.prepare("UPDATE assignment_reviews SET pre_worktree_fingerprint = ? WHERE assignment_id = ?")
      .run(fingerprint, id);
  }

  private recordReviewCompletion(id: string, review?: ReviewCompletion) {
    if (!review) return;
    const { postFingerprint, mutatedPaths, parsedVerdict } = review;
    this.db.prepare(`UPDATE assignment_reviews SET post_worktree_fingerprint = ?, mutated_paths = ?,
      worktree_mutated = CASE WHEN pre_worktree_fingerprint IS NOT NULL AND pre_worktree_fingerprint <> ? THEN 1 ELSE 0 END,
      parsed_verdict = ? WHERE assignment_id = ?`).run(postFingerprint ?? null,
      mutatedPaths ? JSON.stringify(mutatedPaths) : null, postFingerprint ?? null, parsedVerdict ?? null, id);
  }

  saveVerdict(taskId: string, assignmentId: string, verdict: AssignmentVerdict, reasonTags: string[] = [],
    note?: string, reasonOnly = false): {
    taskId: string; assignmentId: string; verdict: AssignmentVerdict; reasonTags: string[];
    note: string | null; updatedAt: string; reviewAssignmentId?: string;
  } {
    if (!this.db.isTransaction) {
      return writeTransaction(this.db, () => this.saveVerdict(taskId, assignmentId, verdict, reasonTags, note, reasonOnly));
    }
    this.writableTask(taskId);
    const row = this.db.prepare(`SELECT a.state, ar.source_assignment_id AS sourceAssignmentId FROM assignments a
      LEFT JOIN assignment_reviews ar ON ar.assignment_id = a.id WHERE a.id = ? AND a.task_id = ?`).get(assignmentId, taskId) as
      { state: string; sourceAssignmentId: string | null } | undefined;
    if (!row) throw new RequestError(404, "找不到派发");
    if (row.state !== "succeeded") throw new RequestError(409, "仅可裁决已成功交付的派发");
    const eligible = row.sourceAssignmentId
      ? verdict === "review_dismissed" || (verdict === "revised" && !reasonOnly)
      : (verdict === "accepted" || (verdict === "revised" && reasonOnly)) && this.db.prepare(`SELECT 1
          FROM assignment_reviews ar JOIN assignments a ON a.id = ar.assignment_id
          WHERE ar.source_assignment_id = ? AND a.task_id = ? AND a.state = 'succeeded' LIMIT 1`).get(assignmentId, taskId);
    if (!eligible) throw new RequestError(409, "仅支持已完成独立审稿的裁决", "REVIEW_VERDICT_REQUIRED");
    const fromReview = verdict === "revised" && row.sourceAssignmentId;
    const verdictAssignmentId = fromReview || assignmentId;
    const previous = this.db.prepare(`SELECT verdict, reason_tags AS reasonTags, note, updated_at AS updatedAt
      FROM assignment_verdicts WHERE assignment_id = ?`).get(verdictAssignmentId) as
      { verdict: AssignmentVerdict; reasonTags: string; note: string | null; updatedAt: string } | undefined;
    const receipt = { taskId, assignmentId: verdictAssignmentId, verdict,
      ...(fromReview ? { reviewAssignmentId: assignmentId } : {}) };
    if (reasonOnly) {
      if (previous?.verdict !== verdict) throw new RequestError(409, "裁决已变化，请重新打开理由编辑框", "VERDICT_CHANGED");
    } else if (previous?.verdict === verdict) {
      // A repeated verdict can arrive from a view that predates a reason-only save.
      return { ...receipt, reasonTags: JSON.parse(previous.reasonTags) as string[],
        note: previous.note, updatedAt: previous.updatedAt };
    }
    // The client orders confirmed verdicts by updatedAt. Advance it for every
    // write to this assignment, even within one millisecond or after clock rollback.
    const now = Date.now();
    const updatedAt = new Date(previous ? Math.max(now, Date.parse(previous.updatedAt) + 1) : now).toISOString();
    this.db.prepare(`INSERT INTO assignment_verdicts (assignment_id, verdict, reason_tags, note, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (assignment_id) DO UPDATE SET verdict = excluded.verdict,
      reason_tags = excluded.reason_tags, note = excluded.note, updated_at = excluded.updated_at`)
      .run(verdictAssignmentId, verdict, JSON.stringify(reasonTags), note ?? null, updatedAt);
    return { ...receipt, reasonTags, note: note ?? null, updatedAt };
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

  sessionPreview(projectId: string, toolId: string, scope: string, sessionId: string, previousScopes?: readonly string[]) {
    const limit = 4096;
    const scopes = JSON.stringify(allSessionScopes({ scope, previousScopes }));
    const row = this.db.prepare(`
      SELECT substr(CAST(r.text AS BLOB), 1, ?) AS bytes, a.task_id AS taskId, a.id AS assignmentId, m.finished_at AS finishedAt
      FROM assignment_sessions s JOIN assignments a ON s.assignment_id = a.id
      JOIN tasks t ON t.id = a.task_id JOIN results r ON r.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE t.project_id = ? AND t.lifecycle <> 'deleted' AND a.tool_id = ?
        AND s.scope IN (SELECT value FROM json_each(?))
        AND s.session_id = ? AND a.state = 'succeeded'
      ORDER BY COALESCE(m.finished_at, a.started_at) DESC, a.rowid DESC LIMIT 1
    `).get((limit + 1) * 4, projectId, toolId, scopes, sessionId) as
      { bytes: Uint8Array; taskId: string; assignmentId: string; finishedAt: string | null } | undefined;
    if (!row) return null;
    const { bytes, ...source } = row;
    const characters = Array.from(Buffer.from(bytes).toString("utf8"));
    return { ...source, text: characters.slice(0, limit).join(""), truncated: characters.length > limit };
  }

  hasDeliveredProjectSession(projectId: string, toolId: string, sessionId: string, scopes: SessionScopes): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM assignment_sessions s JOIN assignments a ON a.id = s.assignment_id
      JOIN tasks t ON t.id = a.task_id
      WHERE t.project_id = ? AND t.lifecycle <> 'deleted' AND a.tool_id = ? AND a.state = 'succeeded'
        AND s.session_id = ? AND s.scope IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(projectId, toolId, sessionId, JSON.stringify(allSessionScopes(scopes))));
  }

  sessionTelemetry(projectId: string, toolId: string, scope: string, sessionId: string, previousScopes?: readonly string[]) {
    const ordinary = allSessionScopes({ scope, previousScopes });
    const scopes = JSON.stringify(ordinary);
    const allScopes = JSON.stringify([...ordinary, ...ordinary.map(forkSessionScope)]);
    const rows = this.db.prepare(`
      WITH executions AS (
        SELECT a.id, a.rowid AS ordinal, a.started_at, 0 AS resolvedWithoutResult
        FROM assignment_sessions s JOIN assignments a ON s.assignment_id = a.id
        JOIN tasks t ON t.id = a.task_id
        WHERE t.project_id = $project AND a.tool_id = $tool AND a.state = 'succeeded'
          AND s.session_id = $session AND s.scope IN (SELECT value FROM json_each($scopes))
        UNION ALL
        SELECT a.id, a.rowid AS ordinal, a.started_at, a.resolution IS NOT NULL
        FROM assignments a JOIN tasks t ON t.id = a.task_id
        JOIN assignment_sessions s ON s.assignment_id = a.id
        WHERE t.project_id = $project AND a.tool_id = $tool AND a.state IN ('failed', 'interrupted')
          AND a.execution_session_id = $session
          AND s.scope IN (SELECT value FROM json_each($allScopes))
      )
      SELECT m.telemetry, e.resolvedWithoutResult AS unobserved,
        COALESCE(m.finished_at, e.started_at) AS finishedAt
      FROM executions e LEFT JOIN assignment_metrics m ON m.assignment_id = e.id
      WHERE unobserved OR json_type(m.telemetry, '$.context') = 'object'
        OR json_type(m.telemetry, '$.sessionSettings') = 'object' OR json_extract(m.telemetry, '$.contextInvalidated') = 1
      ORDER BY finishedAt DESC, e.ordinal DESC
    `).iterate({ $project: projectId, $tool: toolId, $session: sessionId, $scopes: scopes, $allScopes: allScopes });
    let finishedAt: string | null = null;
    let modelId = null as string | null;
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
        WHERE id = ? AND task_id = ? AND source_result_id = ?
          AND (state IN ('failed', 'needs_check') OR (state = 'interrupted' AND resolution IS NOT NULL AND cancelled_at IS NULL)
            OR (state = 'interrupted' AND cancelled_at IS NOT NULL AND started_at IS NULL))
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
    settings?: DispatchSettings, defaultTimeoutMs?: number, imageId?: string, collectDiffs?: boolean, freezeContext?: FreezeContext,
    fileReferenceInput?: FileReferenceInput, clientSubmittedAt?: string, externalHandoff?: ExternalHandoff): ReturnType<Store["enqueue"]> {
    if (!this.db.isTransaction) {
      return writeTransaction(this.db, () => this.createTask(projectId, toolId, instruction, resume, settings,
        defaultTimeoutMs, imageId, collectDiffs, freezeContext, fileReferenceInput, clientSubmittedAt, externalHandoff));
    }
    const taskId = this.insertTask(projectId, instruction);
    return this.enqueue(taskId, toolId, instruction, null, resume, settings, defaultTimeoutMs, imageId, undefined,
      { collectDiffs, freezeContext, newTask: true, fileReferenceInput, clientSubmittedAt, externalHandoff });
  }

  private insertTask(projectId: string, objective: string, title?: string) {
    const taskId = randomUUID();
    this.db.prepare("INSERT INTO tasks (id, project_id, objective, created_at, title) VALUES (?, ?, ?, ?, ?)")
      .run(taskId, projectId, objective, new Date().toISOString(), title ?? null);
    return taskId;
  }

  previewDispatch(task: string | { projectId: string }, toolId: string, instruction: string, sourceResultId: string | null,
    resume: ResumeTarget | undefined, settings: DispatchSettings | undefined, sourceRange: SourceRange | undefined,
    options: EnqueueOptions & { freezeContext: FreezeContext }) {
    const details = typeof task === "string" ? this.writableTask(task) :
      { taskId: "", projectId: task.projectId, objective: instruction, createdAt: "" };
    return this.prepareDispatch(details, toolId, instruction, sourceResultId, resume, settings, sourceRange,
      { ...options, newTask: typeof task !== "string" }).compiled!;
  }

  private prepareDispatch({ taskId, projectId, objective }: Task, toolId: string, instruction: string,
    sourceResultId: string | null, resume: ResumeTarget | undefined, settings: DispatchSettings | undefined,
    sourceRange: SourceRange | undefined, options?: EnqueueOptions) {
    let material: HandoffMaterial | undefined;
    let externalHandoff: ExternalHandoff | undefined;
    if (options?.externalHandoff !== undefined) {
      if (!options.newTask || sourceResultId || resume || sourceRange || options.material) {
        throw new RequestError(400, "跨机材料仅用于目标工作机的新任务");
      }
      try {
        externalHandoff = normalizeExternalHandoff(options.externalHandoff);
        if (!instruction.trim() || instruction.length > 64_000 ||
            Buffer.byteLength(formatExternalHandoffPrompt(instruction, externalHandoff)) > handoffPromptByteLimit) {
          throw new Error("交接正文超出长度限制");
        }
      } catch (error) {
        throw new RequestError(400, error instanceof Error ? error.message : "跨机交接材料无效");
      }
    }
    if (sourceRange && (!sourceResultId || resume)) {
      throw new RequestError(400, "选段需要来源结果，并使用新会话交接");
    }
    if (options?.material && (!sourceResultId || resume)) throw new RequestError(400, "固定材料需要来源结果与新会话交接");
    let sourceText: string | undefined;
    if (sourceResultId) {
      const row = this.db.prepare(`
        SELECT ${sourceRange || options?.material ? "r.text" : "1"} FROM results r JOIN assignments a ON a.id = r.assignment_id
        WHERE r.id = ? AND a.task_id = ? AND a.state = 'succeeded'
      `).get(sourceResultId, taskId);
      if (!row) {
        if (options?.material?.candidateIds?.length) throw new RequestError(404, "找不到可引用的来源结果");
        throw new RequestError(400, "来源结果必须是本任务已发布的成功答复");
      }
      if (sourceRange || options?.material) sourceText = String(row.text);
      if (sourceRange && !isValidSourceRange(sourceText!, sourceRange)) {
        throw new RequestError(400, "选段范围无效，请重新选择来源文字");
      }
      if (options?.material) {
        material = this.freezeMaterial(taskId, sourceResultId, sourceRange, options.material);
        if (Buffer.byteLength(material.text) > handoffMaterialByteLimit) {
          throw new RequestError(400, "固定材料超出 32 KiB，请缩小选择范围");
        }
        const prompt = formatHandoffPrompt(objective, handoffSourceText(sourceText!, sourceRange), instruction, material.text);
        if (Buffer.byteLength(prompt) > handoffPromptByteLimit) {
          throw new RequestError(400, "交接正文超出 128 KiB，请缩小引用范围");
        }
      }
    }
    let requestedSessionId = resume?.sessionId;
    if (resume?.resumeFromAssignmentId) {
      const scopes = JSON.stringify(allSessionScopes(resume));
      const row = this.db.prepare(`
        SELECT ${resumeSession} AS sessionId FROM assignments a
        JOIN assignment_sessions s ON s.assignment_id = a.id
        WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ?
          AND s.scope IN (SELECT value FROM json_each(?))
          AND ${resumeSession} IS NOT NULL AND ${ordinaryAssignment}
      `).get(resume.resumeFromAssignmentId, taskId, toolId, scopes);
      if (!row) throw new RequestError(400, "续聊来源必须是本任务同一工具已建立的可恢复会话");
      requestedSessionId = String(row.sessionId);
    }
    let revisionQuoteKind: "full" | "source" | undefined;
    if (options?.revision) {
      const { revisionOfReviewId, revisionQuoteRange } = options.revision;
      // The same-task handoff already validates the source result and range.
      // Compare the review text only for a literal quote in a resumed session.
      const quotedReview = resume && revisionQuoteRange && isValidSourceRange(instruction, revisionQuoteRange)
        ? instruction.slice(revisionQuoteRange.start, revisionQuoteRange.end) : undefined;
      const reviewed = this.db.prepare(`
        SELECT review_result.id AS resultId, ${quotedReview !== undefined ? "review_result.text AS text," : ""}
          original.id AS originalId, original.tool_id AS toolId, original_session.session_id AS sessionId
        FROM assignment_reviews ar
        JOIN assignments review ON review.id = ar.assignment_id AND review.task_id = ?
        JOIN results review_result ON review_result.assignment_id = review.id
        JOIN assignments original ON original.id = ar.source_assignment_id AND original.task_id = review.task_id
        JOIN results original_result ON original_result.id = ar.source_result_id AND original_result.assignment_id = original.id
        LEFT JOIN assignment_sessions original_session ON original_session.assignment_id = original.id
        WHERE review.id = ? AND review.state = 'succeeded' AND original.state = 'succeeded'
      `).get(taskId, revisionOfReviewId) as { resultId: string; text?: string; originalId: string; toolId: string; sessionId: string | null } | undefined;
      if (!reviewed || options.review || options.newTask || options.externalHandoff || resume?.forkFromAssignmentId ||
        (resume ? resume.resumeFromAssignmentId !== reviewed.originalId || reviewed.toolId !== toolId ||
          !reviewed.sessionId || requestedSessionId !== reviewed.sessionId
          : sourceResultId !== reviewed.resultId)) {
        throw new RequestError(400, "审稿修订来源无效，请核对原交付或移除审稿关联", "REVISION_SOURCE_INVALID");
      }
      const complete = resume
        ? quotedReview !== undefined && quotedReview === reviewed.text
        : !sourceRange || sourceRange.start === 0 && sourceRange.end === sourceText!.length;
      revisionQuoteKind = complete ? "full" : "source";
    }
    let forkRootId: string | null = null;
    let forkDeliveredFromId: string | null = null;
    let forkCursorId: string | null = null;
    let existingBranchId: string | null = null;
    let memoryCutoff: ForkMemoryCutoff | undefined;
    if (resume?.forkFromAssignmentId) {
      if (resume.forkCursorId) {
        const cursorSource = this.cursorForkSource(taskId, toolId, resume.forkFromAssignmentId, resume.forkCursorId, resume);
        if (!cursorSource) throw new RequestError(400, "定点分叉来源必须是本任务同一工具带有匹配游标的已交付会话");
        requestedSessionId = cursorSource.parentSessionId;
        forkDeliveredFromId = cursorSource.cutoffAssignmentId;
        forkCursorId = resume.forkCursorId;
        memoryCutoff = this.forkMemoryCutoff(cursorSource.cutoffAssignmentId, cursorSource.cursorPosition);
      } else {
        const recovery = this.forkRecovery(taskId, toolId, resume.forkFromAssignmentId, resume);
        if (!recovery) throw new RequestError(400, "分叉来源必须是本任务同一工具恢复失败的会话或其已保存分支");
        if (recovery.active) throw new RequestError(409, "该会话已有分叉派发在排队、执行或待核对", "FORK_REJECTED");
        if (recovery.attempt?.cursorRejected) throw new RequestError(409, forkRejectedMessage, "FORK_REJECTED");
        if (recovery.attempt && !recovery.attempt.branchSessionId) throw new RequestError(409, forkUnknownMessage, "FORK_REJECTED");
        requestedSessionId = recovery.parentSessionId;
        forkRootId = recovery.rootId;
        forkDeliveredFromId = recovery.deliveredFromId;
        forkCursorId = recovery.forkCursorId;
        existingBranchId = recovery.attempt?.branchSessionId ?? null;
        if (recovery.forkCursorId && recovery.deliveredFromId && !existingBranchId) {
          memoryCutoff = recovery.memoryCutoff ?? this.forkMemoryCutoff(recovery.deliveredFromId, recovery.cursorPosition);
        }
      }
    }
    if (settings?.expectedSessionModelId) {
      const target = (forkRootId || forkCursorId) ? existingBranchId : requestedSessionId;
      if (!resume || !target || settings.modelId || (!settings.reasoningEffort && !settings.sessionOptions)) {
        throw new RequestError(400, "只有沿用已有会话模型并指定档位时才可核对会话模型");
      }
      const state = this.queueSessionState(toolId, target, true);
      const model = state ? undefined : this.sessionTelemetry(
        projectId, toolId, resume.scope, target, resume.previousScopes,
      ).modelId;
      if (model !== settings.expectedSessionModelId) {
        throw new RequestError(409, state ? "当前会话仍有派发，请等它结束后核对设置。"
          : "会话模型已变更或无法确认，请重新核对档位。", "SESSION_SETTINGS_CHANGED");
      }
    }
    let compiled: CompiledContext | undefined;
    if (options?.freezeContext) {
      const mode = options.review ? "review" : (forkRootId || forkCursorId) ? "fork" : requestedSessionId ? "resume" : sourceResultId || externalHandoff ? "handoff" : "new";
      const prompt = requestedSessionId || options.review ? instruction : this.promptWithSource({ taskId, instruction, sourceResultId,
        sourceStart: sourceRange?.start ?? null, sourceEnd: sourceRange?.end ?? null,
        materialText: material?.text ?? null, materialSourceResultId: material?.sourceResultId ?? null,
        externalHandoff: externalHandoff ? JSON.stringify(externalHandoff) : null }, objective, sourceText);
      const history = resume && requestedSessionId
        ? this.memorySessionHistory(projectId, toolId, resume, existingBranchId ?? requestedSessionId, memoryCutoff) : undefined;
      compiled = options.freezeContext({ mode, prompt, taskId: options.newTask ? undefined : taskId,
        hasMaterial: Boolean(material || externalHandoff), history });
    }
    return { material, externalHandoff, requestedSessionId, forkRootId, forkDeliveredFromId, forkCursorId, memoryCutoff, compiled, revisionQuoteKind };
  }

  onManualTurn?: (taskId:string)=>void;
  enqueue(taskId: string, toolId: string, instruction: string, sourceResultId: string | null,
    resume?: ResumeTarget, settings?: DispatchSettings, defaultTimeoutMs?: number, imageId?: string,
    sourceRange?: SourceRange, options?: EnqueueOptions) {
    const task = this.writableTask(taskId);
    const { projectId } = task;
    if (options?.target && !(resume?.forkFromAssignmentId && resume.forkCursorId)) {
      throw new RequestError(400, "只有定点分叉可以选择目标任务");
    }
    const { material, externalHandoff, requestedSessionId, forkRootId, forkDeliveredFromId, forkCursorId, memoryCutoff, compiled, revisionQuoteKind } =
      this.prepareDispatch(task, toolId, instruction, sourceResultId, resume, settings, sourceRange, options);
    // A cursor fork roots at its own assignment, so the new branch can start in another task.
    // Sources were verified in the route's task above.
    const destinationId = options?.target ? this.forkDestination(task, options.target, instruction) : taskId;
    const assignmentId = randomUUID();
    const resolvedForkRootId = forkRootId ?? (forkCursorId ? assignmentId : null);
    this.db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, file_reference_input, source_result_id, source_start, source_end,
        material_text, material_source_result_id, external_handoff, state, client_submitted_at,
        revision_of_review_id, revision_quote_kind, revision_quote_start, revision_quote_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
    `).run(assignmentId, destinationId, toolId, instruction, options?.fileReferenceInput ? JSON.stringify(options.fileReferenceInput) : null,
      sourceResultId, sourceRange?.start ?? null, sourceRange?.end ?? null,
      material?.text ?? null, material?.sourceResultId ?? null, externalHandoff ? JSON.stringify(externalHandoff) : null,
      options?.clientSubmittedAt ?? null, options?.revision?.revisionOfReviewId ?? null, revisionQuoteKind ?? null,
      options?.revision?.revisionQuoteRange?.start ?? null, options?.revision?.revisionQuoteRange?.end ?? null);
    if (compiled) this.db.prepare(`INSERT INTO assignment_contexts
      (assignment_id, compiled_prompt, preview_digest, manifest, project_identity)
      VALUES (?, ?, ?, ?, ?)`).run(assignmentId, compiled.compiledPrompt, compiled.previewDigest, JSON.stringify(compiled.manifest),
      compiled.projectProof ? JSON.stringify(compiled.projectProof) : null);
    if (imageId) this.bindImage(imageId, projectId, assignmentId);
    if (resume && requestedSessionId) {
      this.db.prepare(`
        INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id, resume_from_assignment_id,
          fork_from_assignment_id, fork_delivered_from_assignment_id, fork_cursor_id, fork_memory_cutoff)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(assignmentId, resolvedForkRootId ? forkSessionScope(resume.scope) : resume.scope,
        requestedSessionId, resolvedForkRootId ? null : resume.resumeFromAssignmentId, resolvedForkRootId,
        forkDeliveredFromId, forkCursorId, memoryCutoff ? JSON.stringify(memoryCutoff) : null);
    }
    const { modelId, reasoningEffort, timeoutMs, composerSettings } = this.resolveAssignmentSettings(projectId, toolId, settings,
      { resume: Boolean(resume), review: Boolean(options?.review), defaultTimeoutMs });
    if (modelId || reasoningEffort || timeoutMs || settings?.sessionOptions || composerSettings || options?.collectDiffs || options?.review) {
      this.db.prepare(`
        INSERT INTO assignment_options (assignment_id, model_id, reasoning_effort, timeout_ms, session_options, collect_diffs, composer_settings)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        assignmentId, modelId ?? null, reasoningEffort ?? null, timeoutMs ?? null,
        settings?.sessionOptions ? JSON.stringify(settings.sessionOptions) : null,
        options?.collectDiffs ? 1 : 0,
        composerSettings ? 1 : 0,
      );
    }
    if(!options?.automaticPa)this.onManualTurn?.(destinationId);
    return { taskId: destinationId, assignmentId };
  }

  private forkDestination(source: Task, target: ForkTarget, objective: string) {
    if ("new" in target) return this.insertTask(source.projectId, objective, target.new.title);
    if (target.taskId === source.taskId) return source.taskId;
    const destination = this.writableTask(target.taskId);
    if (destination.projectId !== source.projectId) throw new RequestError(400, "只能分叉到同一项目的任务");
    return destination.taskId;
  }

  private memorySessionHistory(
    projectId: string,
    toolId: string,
    scopeSet: SessionScopes,
    sessionId: string,
    initialCutoff?: ForkMemoryCutoff,
  ) {
    const ordinary = allSessionScopes(scopeSet);
    const scopes = JSON.stringify([...ordinary, ...ordinary.map(forkSessionScope)]);
    const context = this.db.prepare(`WITH observed AS (
      SELECT json_extract(c.manifest, '$.included') AS included,
        c.delivered_at IS NOT NULL AND r.rowid <= ? AND a.rowid < ? AS delivered,
        c.prompt_attempted_at AS attempted_at, c.prompt_attempt_order AS attempt_order,
        a.rowid AS assignment_order FROM assignment_contexts c
      JOIN assignments a ON a.id = c.assignment_id JOIN tasks t ON t.id = a.task_id
      JOIN assignment_sessions s ON s.assignment_id = a.id
      LEFT JOIN results r ON r.assignment_id = a.id
      WHERE t.project_id = ? AND a.tool_id = ? AND s.scope IN (SELECT value FROM json_each(?))
        AND coalesce(s.session_id, a.execution_session_id,
          CASE WHEN s.fork_from_assignment_id IS NULL THEN s.requested_session_id END) = ?
        AND a.rowid < ?
      )
      SELECT included, NOT coalesce(delivered, 0) AS uncertain FROM observed
      WHERE delivered OR (attempt_order <= ? AND (? IS NULL OR attempted_at < ?))
      ORDER BY assignment_order`);
    const ancestor = this.db.prepare(`SELECT s.requested_session_id AS parentId, a.rowid AS forkRowid, a.started_at AS startedAt,
        f.inherited_result_rowid AS resultCutoff, f.inherited_prompt_attempt_order AS attemptCutoff,
        s.fork_memory_cutoff AS memoryCutoff,
        CASE WHEN s.fork_cursor_id IS NOT NULL AND cutoff_a.rowid IS NOT NULL THEN
          CASE WHEN cutoff_s.cursor_position = 'before' THEN cutoff_a.rowid ELSE cutoff_a.rowid + 1 END
        END AS cursorAssignmentBefore
      FROM session_forks f JOIN assignments a ON a.id = f.attempted_assignment_id
      JOIN assignment_sessions s ON s.assignment_id = a.id JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignments cutoff_a ON cutoff_a.id = s.fork_delivered_from_assignment_id
      LEFT JOIN assignment_sessions cutoff_s ON cutoff_s.assignment_id = s.fork_delivered_from_assignment_id
      WHERE t.project_id = ? AND a.tool_id = ? AND s.scope IN (SELECT value FROM json_each(?)) AND f.branch_session_id = ?
      ORDER BY a.rowid DESC LIMIT 1`);
    let history: ContextHistory[] = [];
    const visited = new Set<string>();
    let current: string | null = sessionId;
    let assignmentBefore = initialCutoff ? initialCutoff.assignmentBefore : Number.MAX_SAFE_INTEGER;
    let resultAssignmentBefore = initialCutoff?.resultAssignmentBefore ?? assignmentBefore;
    let resultThrough = initialCutoff ? initialCutoff.resultCutoff : Number.MAX_SAFE_INTEGER;
    let attemptThrough = initialCutoff ? initialCutoff.attemptCutoff : Number.MAX_SAFE_INTEGER;
    let attemptBefore: string | null = null;
    while (current && !visited.has(current)) {
      const observed = context.all(resultThrough, resultAssignmentBefore, projectId, toolId, scopes, current,
        assignmentBefore, attemptThrough, attemptBefore, attemptBefore);
      // Ancestors are visited after their forks but mounted their context earlier.
      history = [...observed.flatMap(row => typeof row.included === "string"
        ? [{ included: JSON.parse(row.included) as ContextHistory["included"], uncertain: Boolean(row.uncertain) }] : []), ...history];
      visited.add(current);
      const parent = ancestor.get(projectId, toolId, scopes, current) as
        { parentId: string | null; forkRowid: number; resultCutoff: number | null;
          attemptCutoff: number | null; startedAt: string | null; cursorAssignmentBefore: number | null; memoryCutoff: string | null } | undefined;
      if (!parent) break;
      if (parent.memoryCutoff) {
        const cutoff = JSON.parse(parent.memoryCutoff) as ForkMemoryCutoff;
        assignmentBefore = Math.min(assignmentBefore, cutoff.assignmentBefore);
        resultAssignmentBefore = Math.min(resultAssignmentBefore, cutoff.resultAssignmentBefore ?? cutoff.assignmentBefore);
      } else if (parent.cursorAssignmentBefore !== null) {
        assignmentBefore = Math.min(assignmentBefore, parent.cursorAssignmentBefore);
        resultAssignmentBefore = Math.min(resultAssignmentBefore, parent.cursorAssignmentBefore);
      }
      // Old forks did not record their delivery watermark. The queued fork row is a conservative fallback.
      if (parent.resultCutoff === null) {
        assignmentBefore = Math.min(assignmentBefore, parent.forkRowid);
        resultAssignmentBefore = Math.min(resultAssignmentBefore, parent.forkRowid);
      }
      else resultThrough = Math.min(resultThrough, parent.resultCutoff);
      if (parent.attemptCutoff !== null) attemptThrough = Math.min(attemptThrough, parent.attemptCutoff);
      // For forks created before attempt watermarks, only attempts persisted before starting the fork are provable.
      else if (!parent.startedAt) attemptThrough = 0;
      else if (!attemptBefore || parent.startedAt < attemptBefore) attemptBefore = parent.startedAt;
      current = parent.parentId;
    }
    return history;
  }

  frozenContextForExecution(assignmentId: string) {
    const row = this.db.prepare(`SELECT compiled_prompt AS compiledPrompt, project_identity AS projectIdentity,
      json_extract(manifest, '$.mode') AS mode,
      json_extract(manifest, '$.memoryMcp') AS memoryMcp, json_array_length(manifest, '$.included') AS includedCount,
      CASE WHEN project_identity IS NULL THEN EXISTS (
        SELECT 1 FROM json_each(manifest, '$.included') i WHERE json_extract(i.value, '$.scope') LIKE 'project:%'
      ) ELSE 0 END AS unverifiedProjectMemory
      FROM assignment_contexts WHERE assignment_id = ?`).get(assignmentId) as
      { compiledPrompt: string; projectIdentity: string | null; unverifiedProjectMemory: number;
        mode: ContextMode; memoryMcp: number | null; includedCount: number } | undefined;
    if (!row) return;
    return { compiledPrompt: row.compiledPrompt, mode: row.mode, memoryMcp: row.memoryMcp === 1, includedCount: row.includedCount,
      unverifiedProjectMemory: Boolean(row.unverifiedProjectMemory),
      projectProof: row.projectIdentity ? JSON.parse(row.projectIdentity) as ProjectIdentity : undefined };
  }

  assignmentContext(taskId: string, assignmentId: string) {
    const row = this.db.prepare(`SELECT c.compiled_prompt AS compiledPrompt, c.preview_digest AS previewDigest,
        c.manifest, c.prompt_attempted_at AS promptAttemptedAt, c.delivered_at AS deliveredAt,
        a.state, a.cancelled_at AS cancelledAt, m.failure_stage AS failureStage
      FROM assignment_contexts c JOIN assignments a ON a.id = c.assignment_id
      JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.id = ? AND t.lifecycle <> 'deleted'`)
      .get(taskId, assignmentId) as { compiledPrompt: string; previewDigest: string; manifest: string; promptAttemptedAt: string | null;
        deliveredAt: string | null; state: string; cancelledAt: string | null; failureStage: string | null } | undefined;
    if (!row) return;
    const { state, cancelledAt, failureStage, manifest, ...snapshot } = row;
    const beforeSend = state === "queued" || state === "starting" || cancelledAt !== null ||
      (failureStage !== null && ["starting", "creating_session", "resuming_session", "configuring_session"].includes(failureStage));
    const sendStatus = row.deliveredAt ? "delivered" : row.promptAttemptedAt ? "attempted" : beforeSend ? "frozen" : "unknown";
    return { assignmentId, ...snapshot, manifest: JSON.parse(manifest) as ContextManifest, sendStatus };
  }

  assignmentSettings(id: string): AssignmentOptions | undefined {
    const row = this.db.prepare(`
      SELECT model_id AS modelId, reasoning_effort AS reasoningEffort, timeout_ms AS timeoutMs,
        session_options AS sessionOptions, collect_diffs AS collectDiffs, composer_settings AS composerSettings
      FROM assignment_options WHERE assignment_id = ?
    `).get(id) as {
      modelId: string | null; reasoningEffort: string | null; timeoutMs: number | null; sessionOptions: string | null;
      collectDiffs: 0 | 1; composerSettings: 0 | 1;
    } | undefined;
    return row && {
      modelId: row.modelId ?? undefined, reasoningEffort: row.reasoningEffort ?? undefined,
      timeoutMs: row.timeoutMs ?? undefined,
      sessionOptions: row.sessionOptions === null ? undefined : JSON.parse(row.sessionOptions),
      ...(row.collectDiffs ? { collectDiffs: true } : {}),
      ...(row.composerSettings ? { composerSettings: true } : {}),
    };
  }

  assignmentSession(id: string) {
    return this.db.prepare(`
      SELECT scope, requested_session_id AS requestedSessionId,
        resume_from_assignment_id AS resumeFromAssignmentId, fork_from_assignment_id AS forkFromAssignmentId,
        fork_delivered_from_assignment_id AS forkDeliveredFromAssignmentId,
        fork_cursor_id AS forkCursorId,
        steer_workspace AS steerWorkspace
      FROM assignment_sessions WHERE assignment_id = ?
    `).get(id) as AssignmentSession | undefined;
  }

  hasDeliveredResumeSession(taskId: string, toolId: string, sessionId: string, scopes: SessionScopes) {
    return Boolean(this.db.prepare(`SELECT 1 FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.task_id = ? AND a.tool_id = ? AND s.session_id = ? AND a.state = 'succeeded'
        AND s.scope IN (SELECT value FROM json_each(?)) AND ${ordinaryAssignment}
      LIMIT 1`).get(taskId, toolId, sessionId, JSON.stringify(allSessionScopes(scopes))));
  }

  verifyForkHistorySource(projectId: string, taskId: string, assignmentId: string, toolId: string,
    sessionId: string, scopes: SessionScopes) {
    if (this.task(taskId).projectId !== projectId) throw new RequestError(409, "分叉来源项目已变化");
    const row = this.db.prepare(`SELECT 1 FROM assignments a
      JOIN assignment_sessions s ON s.assignment_id = a.id JOIN results r ON r.assignment_id = a.id
      WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ? AND s.session_id = ? AND a.state = 'succeeded'
        AND s.scope IN (SELECT value FROM json_each(?)) AND ${ordinaryAssignment}`)
      .get(assignmentId, taskId, toolId, sessionId, JSON.stringify(allSessionScopes(scopes)));
    if (!row) throw new RequestError(409, "无法核对该轮的历史归属");
  }

  /** Locally delivered history belonging to the selected native parent session. */
  private forkHistoryAssignments(taskId: string, toolId: string, sessionId: string, scopeSet: SessionScopes) {
    this.task(taskId);
    const rows = this.db.prepare(`SELECT a.id AS assignmentId, a.prompt_message_id AS promptMessageId,
      s.cursor_id AS cursorId, s.fork_points AS forkPointsJson, b.boundaries AS messageBoundariesJson
      FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      JOIN results r ON r.assignment_id = a.id
      LEFT JOIN result_message_boundaries b ON b.result_id = r.id
      WHERE a.task_id = ? AND a.tool_id = ? AND s.session_id = ? AND a.state = 'succeeded'
        AND s.scope IN (SELECT value FROM json_each(?)) AND ${ordinaryAssignment}
      ORDER BY a.rowid`)
      .all(taskId, toolId, sessionId, JSON.stringify(allSessionScopes(scopeSet))) as {
      assignmentId: string; promptMessageId: string | null; cursorId: string | null;
      forkPointsJson: string | null; messageBoundariesJson: string | null;
    }[];
    return rows.map(({ forkPointsJson, messageBoundariesJson, ...row }) => ({
      ...row, forkPoints: parseForkPoints(forkPointsJson),
      messageBoundaries: messageBoundariesJson ? JSON.parse(messageBoundariesJson) as MessageBoundary[] : [],
    }));
  }

  recordForkPoints(assignmentId: string, sessionId: string, updates: readonly SessionForkPoint[], { replace = false } = {}) {
    const row = this.db.prepare(`SELECT s.fork_points AS forkPointsJson
      FROM assignment_sessions s JOIN assignments a ON a.id = s.assignment_id JOIN tasks t ON t.id = a.task_id
      WHERE s.assignment_id = ? AND coalesce(s.session_id, a.execution_session_id) = ? AND t.lifecycle <> 'deleted'
        AND ${ordinaryAssignment}`).get(assignmentId, sessionId) as { forkPointsJson: string | null } | undefined;
    if (!row) throw new RequestError(404, "找不到可记录游标的会话派发");
    if (!replace && !updates.length) return;
    const points = new Map<string, SessionForkPoint>(
      (replace ? [] : parseForkPoints(row.forkPointsJson) ?? []).map(point => [point.cursorId, point]));
    for (const point of updates) {
      const previous = points.get(point.cursorId);
      // Ordinary updates cannot move a cursor. Full replay can assign a new anchor after rebuilding.
      if (previous && (previous.anchor.type !== point.anchor.type ||
          previous.anchor.position !== point.anchor.position ||
          previous.anchor.messageId !== point.anchor.messageId || previous.anchor.toolCallId !== point.anchor.toolCallId ||
          previous.anchor.compactionId !== point.anchor.compactionId || previous.boundary !== point.boundary)) continue;
      points.set(point.cursorId, point);
    }
    const json = JSON.stringify([...points.values()]);
    if (row.forkPointsJson !== json) {
      this.db.prepare("UPDATE assignment_sessions SET fork_points = ? WHERE assignment_id = ?").run(json, assignmentId);
    }
  }

  /** Reconcile only points owned by a known assignment. Read-only adapters may omit
   * valid cursors, so only an authoritative full replay replaces the entire set. */
  reconcileForkHistory(taskId: string, toolId: string, sessionId: string, scopes: SessionScopes,
    points: readonly SessionForkPoint[], replace: boolean, requested?: string) {
    return writeTransaction(this.db, () => {
      const rows = this.forkHistoryAssignments(taskId, toolId, sessionId, scopes);
      if (requested && !rows.some(row => row.assignmentId === requested)) {
        throw new RequestError(409, "无法核对该轮的历史归属");
      }
      const index = new Map<string, typeof rows[number] | null>();
      function associate(key: string, row: typeof rows[number]) {
        index.set(key, index.has(key) && index.get(key) !== row ? null : row);
      }
      const knownBoundaries = new Map<string, SessionForkPoint["boundary"]>();
      for (const row of rows) {
        if (row.cursorId) associate("cursor:" + row.cursorId, row);
        if (row.promptMessageId) associate("user:" + row.promptMessageId, row);
        for (const p of row.forkPoints ?? []) {
          associate("cursor:" + p.cursorId, row);
          knownBoundaries.set(p.cursorId, p.boundary);
        }
        for (const message of row.messageBoundaries) associate(message.id, row);
      }
      const mapped = new Map<string, SessionForkPoint[]>();
      for (const point of points) {
        const { cursorId, anchor } = point;
        const owner = index.get("cursor:" + cursorId);
        const entity = anchor.messageId && (anchor.type === "agent_message" || anchor.type === "user_message")
          ? index.get((anchor.type === "user_message" ? "user:" : "acp:") + anchor.messageId) : undefined;
        if (owner === null || entity === null || (owner && entity && owner !== entity)) continue;
        const row = owner ?? entity;
        if (!row || (requested && requested !== row.assignmentId)) continue;
        let boundary = knownBoundaries.get(cursorId);
        if (!boundary) {
          if (anchor.type === "user_message") boundary = anchor.position === "before" ? "before" : "during";
          else if (anchor.type === "agent_message") {
            const last = row.messageBoundaries.at(-1);
            // validMessageBoundaries verifies full UTF-16 coverage on insertion.
            boundary = last?.id === "acp:" + anchor.messageId &&
              anchor.position === "after" ? "after" : "during";
          } else continue;
        }
        const list = mapped.get(row.assignmentId) ?? [];
        list.push({ ...point, boundary });
        mapped.set(row.assignmentId, list);
      }
      for (const row of rows) {
        if (!requested || row.assignmentId === requested) {
          this.recordForkPoints(row.assignmentId, sessionId, mapped.get(row.assignmentId) ?? [], { replace });
        }
      }
      if (!requested) return [];
      const saved = this.db.prepare("SELECT fork_points AS points FROM assignment_sessions WHERE assignment_id = ?")
        .get(requested) as { points: string | null };
      return parseForkPoints(saved.points)?.filter(point => point.canFork) ?? [];
    });
  }

  revokeSessionCursor(taskId: string, toolId: string, sessionId: string, scopes: SessionScopes, cursorId: string) {
    const rows = this.db.prepare(`SELECT s.assignment_id AS id FROM assignment_sessions s
      JOIN assignments a ON a.id = s.assignment_id WHERE a.task_id = ? AND a.tool_id = ? AND s.session_id = ?
      AND s.scope IN (SELECT value FROM json_each(?)) AND (s.cursor_id = ? OR
        EXISTS (SELECT 1 FROM json_each(s.fork_points) WHERE json_extract(value, '$.cursorId') = ?))`)
      .all(taskId, toolId, sessionId, JSON.stringify(allSessionScopes(scopes)), cursorId, cursorId);
    for (const row of rows) this.invalidateForkPoint(String(row.id), cursorId);
  }

  /** An explicit cursor rejection is conclusive, unlike a lost fork response. */
  rejectForkCursor(assignmentId: string) {
    writeTransaction(this.db, () => {
      const session = this.assignmentSession(assignmentId);
      if (!session?.forkFromAssignmentId || !session.forkDeliveredFromAssignmentId || !session.forkCursorId) {
        throw new Error("无法核对分叉位置");
      }
      const rejected = this.db.prepare(`UPDATE session_forks SET cursor_rejected = 1
        WHERE source_assignment_id = ? AND attempted_assignment_id = ? AND branch_session_id IS NULL`)
        .run(session.forkFromAssignmentId, assignmentId);
      if (!rejected.changes) throw new Error(forkUnknownMessage);
      this.invalidateForkPoint(session.forkDeliveredFromAssignmentId, session.forkCursorId);
    });
  }

  invalidateForkPoint(assignmentId: string, cursorId: string): boolean {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.invalidateForkPoint(assignmentId, cursorId));
    const row = this.db.prepare(`SELECT cursor_id AS legacyCursorId, fork_points AS forkPointsJson
      FROM assignment_sessions WHERE assignment_id = ?`).get(assignmentId) as {
      legacyCursorId: string | null; forkPointsJson: string | null;
    } | undefined;
    if (!row) return false;
    const points = parseForkPoints(row.forkPointsJson);
    const point = points?.find(point => point.cursorId === cursorId);
    const legacy = row.legacyCursorId === cursorId;
    if (!point?.canFork && !legacy) return false;
    if (point) point.canFork = false;
    this.db.prepare(`UPDATE assignment_sessions SET fork_points = ?,
      cursor_id = CASE WHEN cursor_id = ? THEN NULL ELSE cursor_id END
      WHERE assignment_id = ?`).run(points !== undefined ? JSON.stringify(points) : null, cursorId, assignmentId);
    return true;
  }

  private cursorForkSource(taskId: string, toolId: string, sourceId: string, cursorId: string, scopeSet: SessionScopes) {
    const ordinaryScopes = JSON.stringify(allSessionScopes(scopeSet));
    const row = this.db.prepare(`
      SELECT s.session_id AS parentSessionId, s.cursor_position AS cursorPosition, s.cursor_id AS legacyCursorId, s.fork_points AS forkPointsJson
      FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ? AND a.state = 'succeeded'
        AND s.scope IN (SELECT value FROM json_each(?))
        AND s.session_id IS NOT NULL AND ${ordinaryAssignment}
    `).get(sourceId, taskId, toolId, ordinaryScopes) as {
      parentSessionId: string; cursorPosition: string | null; legacyCursorId: string | null; forkPointsJson: string | null;
    } | undefined;
    if (!row) return;
    const points = parseForkPoints(row.forkPointsJson);
    const point = points?.find(point => point.cursorId === cursorId && point.canFork);
    if (!point && (points !== undefined || row.legacyCursorId !== cursorId)) return;
    return {
      parentSessionId: row.parentSessionId,
      cutoffAssignmentId: sourceId,
      cursorPosition: point?.boundary ?? (row.cursorPosition === "before" ? "before" as const : "after" as const),
    };
  }

  private forkMemoryCutoff(cutoffAssignmentId: string, position: "before" | "during" | "after"): ForkMemoryCutoff {
    const row = this.db.prepare("SELECT rowid FROM assignments WHERE id = ?").get(cutoffAssignmentId) as { rowid: number } | undefined;
    if (!row) return { resultCutoff: 0, attemptCutoff: 0, assignmentBefore: 0 };
    const assignmentBefore = position === "before" ? row.rowid : row.rowid + 1;
    const resultAssignmentBefore = position === "after" ? row.rowid + 1 : row.rowid;
    const resultRow = this.db.prepare(`
      SELECT coalesce(max(r.rowid), 0) AS maxRowid FROM results r
      JOIN assignments a ON a.id = r.assignment_id WHERE a.rowid < ?
    `).get(resultAssignmentBefore) as { maxRowid: number };
    const attemptRow = this.db.prepare(`
      SELECT coalesce(max(c.prompt_attempt_order), 0) AS maxOrder FROM assignment_contexts c
      JOIN assignments a ON a.id = c.assignment_id WHERE a.rowid < ?
    `).get(assignmentBefore) as { maxOrder: number };
    return {
      resultCutoff: Number(resultRow.maxRowid),
      attemptCutoff: Number(attemptRow.maxOrder),
      assignmentBefore, resultAssignmentBefore,
    };
  }

  private forkRecovery(taskId: string, toolId: string, sourceId: string, scopeSet: SessionScopes) {
    const ordinary = allSessionScopes(scopeSet);
    const ordinaryScopes = JSON.stringify(ordinary);
    const forkScopes = JSON.stringify(ordinary.map(forkSessionScope));
    const candidate = this.db.prepare(`
      SELECT s.requested_session_id AS parentSessionId, s.fork_from_assignment_id AS rootId,
        s.fork_cursor_id AS forkCursorId, s.fork_memory_cutoff AS memoryCutoffJson, (
        SELECT delivered.id FROM assignments delivered
        JOIN assignment_sessions prior ON prior.assignment_id = delivered.id
        WHERE delivered.id = CASE WHEN s.fork_from_assignment_id IS NULL THEN s.resume_from_assignment_id
          ELSE s.fork_delivered_from_assignment_id END AND delivered.state = 'succeeded'
          AND (delivered.task_id = a.task_id OR (s.fork_cursor_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM tasks WHERE id = delivered.task_id AND lifecycle <> 'deleted')))
          AND delivered.tool_id = a.tool_id
          AND prior.scope IN (SELECT value FROM json_each(?)) AND prior.session_id = s.requested_session_id
      ) AS deliveredFromId, (
        SELECT prior.cursor_position FROM assignment_sessions prior
        WHERE prior.assignment_id = s.fork_delivered_from_assignment_id
      ) AS cursorPosition
      FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      LEFT JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.id = ? AND a.task_id = ? AND a.tool_id = ?
        AND ((s.fork_from_assignment_id IS NULL AND s.scope IN (SELECT value FROM json_each(?)))
          OR (s.fork_from_assignment_id IS NOT NULL AND s.scope IN (SELECT value FROM json_each(?))))
        AND s.requested_session_id IS NOT NULL AND a.cancelled_at IS NULL
        AND ((a.state = 'failed' AND m.failure_stage = 'resuming_session')
          OR (a.state IN ('failed', 'interrupted') AND s.fork_from_assignment_id IS NOT NULL))
    `).get(ordinaryScopes, sourceId, taskId, toolId, ordinaryScopes, forkScopes) as {
      parentSessionId: string; rootId: string | null; forkCursorId: string | null;
      deliveredFromId: string | null; cursorPosition: string | null; memoryCutoffJson: string | null;
    } | undefined;
    if (!candidate) return;

    // Only a failed fork dispatch reuses its linked root. A normal resume failure is scoped to the session it requested.
    const parentSessionId = candidate.parentSessionId;
    const first = candidate.rootId ? undefined : this.db.prepare(`
      SELECT a.id AS rootId FROM assignments a JOIN assignment_sessions s ON s.assignment_id = a.id
      JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.task_id = ? AND a.tool_id = ? AND s.scope IN (SELECT value FROM json_each(?)) AND s.requested_session_id = ?
        AND s.fork_from_assignment_id IS NULL AND a.state = 'failed' AND m.failure_stage = 'resuming_session'
      ORDER BY a.rowid LIMIT 1
    `).get(taskId, toolId, ordinaryScopes, parentSessionId) as { rootId: string } | undefined;
    const rootId = candidate.rootId ?? first?.rootId ?? sourceId;
    const active = Boolean(this.db.prepare(`
      SELECT 1 FROM assignment_sessions s JOIN assignments a ON a.id = s.assignment_id
      WHERE s.fork_from_assignment_id = ? AND a.state IN ('queued', 'starting', 'running', 'needs_check')
    `).get(rootId));
    return {
      rootId, parentSessionId, deliveredFromId: candidate.deliveredFromId,
      forkCursorId: candidate.forkCursorId,
      cursorPosition: candidate.cursorPosition === "before" ? "before" as const : "after" as const,
      memoryCutoff: candidate.memoryCutoffJson ? JSON.parse(candidate.memoryCutoffJson) as ForkMemoryCutoff : undefined,
      attempt: this.forkAttempt(rootId), active,
    };
  }

  forkAttempt(rootId: string) {
    return this.db.prepare(`
      SELECT attempted_assignment_id AS attemptedAssignmentId, branch_session_id AS branchSessionId, cursor_rejected AS cursorRejected
      FROM session_forks WHERE source_assignment_id = ?
    `).get(rootId) as { attemptedAssignmentId: string; branchSessionId: string | null; cursorRejected: number } | undefined;
  }

  beginFork(rootId: string, assignmentId: string) {
    const sessionRow = this.db.prepare(`
      SELECT fork_cursor_id AS forkCursorId, fork_delivered_from_assignment_id AS cutoffId, fork_memory_cutoff AS memoryCutoffJson
      FROM assignment_sessions WHERE assignment_id = ?
    `).get(assignmentId) as { forkCursorId: string | null; cutoffId: string | null; memoryCutoffJson: string | null } | undefined;
    let result: { changes: number | bigint };
    if (sessionRow?.forkCursorId && sessionRow.cutoffId) {
      const source = this.db.prepare("SELECT cursor_position AS cursorPosition FROM assignment_sessions WHERE assignment_id = ?")
        .get(sessionRow.cutoffId) as { cursorPosition: string | null } | undefined;
      const cutoff = sessionRow.memoryCutoffJson ? JSON.parse(sessionRow.memoryCutoffJson) as ForkMemoryCutoff :
        this.forkMemoryCutoff(sessionRow.cutoffId, source?.cursorPosition === "before" ? "before" : "after");
      result = this.db.prepare(`
        INSERT INTO session_forks (source_assignment_id, attempted_assignment_id, inherited_result_rowid,
          inherited_prompt_attempt_order)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(source_assignment_id) DO NOTHING
      `).run(rootId, assignmentId, cutoff.resultCutoff, cutoff.attemptCutoff);
    } else {
      result = this.db.prepare(`
        INSERT INTO session_forks (source_assignment_id, attempted_assignment_id, inherited_result_rowid,
          inherited_prompt_attempt_order)
        VALUES (?, ?, (SELECT coalesce(max(rowid), 0) FROM results),
          (SELECT coalesce(max(prompt_attempt_order), 0) FROM assignment_contexts))
        ON CONFLICT(source_assignment_id) DO NOTHING
      `).run(rootId, assignmentId);
    }
    if (!result.changes) throw new Error(forkUnknownMessage);
  }

  recordFork(rootId: string, assignmentId: string, branchSessionId: string) {
    writeTransaction(this.db, () => {
      this.assignExecutionSession(assignmentId, branchSessionId);
      const result = this.db.prepare(`
        UPDATE session_forks SET branch_session_id = ?
        WHERE source_assignment_id = ? AND attempted_assignment_id = ? AND branch_session_id IS NULL AND cursor_rejected = 0
      `).run(branchSessionId, rootId, assignmentId);
      if (!result.changes) throw new Error(forkUnknownMessage);
    });
  }

  hasLocallyStartedSession(taskId: string, toolId: string, sessionId: string, sourceId: string,
    scopeSet: SessionScopes) {
    // Delivery promotes a confirmed fork to the ordinary scope, keeping its parent ID and fork receipt.
    const scopes = JSON.stringify(allSessionScopes(scopeSet));
    return Boolean(this.db.prepare(`
      WITH RECURSIVE ancestry(id) AS (
        SELECT ?
        UNION ALL
        SELECT s.resume_from_assignment_id FROM ancestry
        JOIN assignment_sessions s ON s.assignment_id = ancestry.id
        JOIN assignments current ON current.id = s.assignment_id
        JOIN assignments prior ON prior.id = s.resume_from_assignment_id AND prior.rowid < current.rowid
        WHERE s.session_id = ? AND s.requested_session_id = s.session_id
          AND s.fork_from_assignment_id IS NULL AND s.scope IN (SELECT value FROM json_each(?)) AND current.state = 'succeeded'
          AND current.task_id = ? AND current.tool_id = ?
      )
      SELECT 1 FROM ancestry JOIN assignment_sessions s ON s.assignment_id = ancestry.id
      JOIN assignments a ON a.id = s.assignment_id
      WHERE s.session_id = ? AND s.scope IN (SELECT value FROM json_each(?))
        AND ((s.fork_from_assignment_id IS NULL AND s.requested_session_id IS NULL)
          OR (s.requested_session_id <> s.session_id AND EXISTS (
            SELECT 1 FROM session_forks f WHERE f.source_assignment_id = s.fork_from_assignment_id
              AND f.branch_session_id = s.session_id AND f.cursor_rejected = 0
          )))
        AND a.task_id = ? AND a.tool_id = ? AND a.state = 'succeeded'
      LIMIT 1
    `).get(sourceId, sessionId, scopes, taskId, toolId,
      sessionId, scopes, taskId, toolId));
  }

  hasPendingAssignmentsForTool(toolId: string) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM assignments
      WHERE tool_id = ? AND state IN ('queued', 'starting', 'running', 'needs_check')
      LIMIT 1
    `).get(toolId));
  }

  markPaAssignment(assignmentId: string, actionId: string, snapshot: PaExecutionSnapshot) {
    if (!this.db.isTransaction) throw new Error("PA 派发标记必须在确认事务中保存");
    const result = this.db.prepare(`UPDATE assignments SET pa_action_id = ?, pa_execution_snapshot = ?
      WHERE id = ? AND state = 'queued' AND pa_action_id IS NULL AND pa_execution_snapshot IS NULL`)
      .run(actionId, JSON.stringify(snapshot), assignmentId);
    if (result.changes !== 1) throw new Error("无法登记 PA 派发");
  }

  paAssignment(assignmentId: string) {
    const row = this.db.prepare(`SELECT pa_action_id AS actionId, pa_execution_snapshot AS snapshot
      FROM assignments WHERE id = ?`).get(assignmentId);
    if (!row || row.actionId === null && row.snapshot === null && !this.isPaOriginated(assignmentId)) return;
    if (typeof row.actionId !== "string" || !row.actionId || typeof row.snapshot !== "string") {
      throw new Error("PA 派发快照或关联缺失，请核对");
    }
    return { actionId: row.actionId, snapshot: JSON.parse(row.snapshot) as PaExecutionSnapshot };
  }

  private paOriginPredicate(alias: "a") {
    return paOriginPredicate(this.db, alias);
  }

  isPaOriginated(assignmentId: string) {
    // The origin is immutable. Do not depend on the active grant or parse
    // the execution snapshot to decide whether background retention is allowed.
    return Boolean(this.db.prepare(`SELECT 1 FROM assignments a WHERE a.id=? AND (${this.paOriginPredicate("a")})`).get(assignmentId));
  }

  // A pending PA migration must leave its old queue available for manual cancellation.
  paMigrationBlocked = false;

  claim(trackLaunch = false, validatePaAssignment?: (assignmentId: string, actionId: string) => void,
    blockedToolIds: readonly string[] = []) {
    // Pick the oldest eligible row and reserve its session in the same write transaction.
    // Tools under an auth operation are skipped until it settles.
    const blocked = blockedToolIds.length > 0;
    const skipPa = this.paMigrationBlocked ? ` AND NOT (${this.paOriginPredicate("a")})` : "";
    return writeTransaction(this.db, () => {
      for (;;) {
        const sql = `
        WITH occupant AS MATERIALIZED (${dispatchOccupants}), candidate AS MATERIALIZED (
          SELECT a.rowid AS ordinal, ${dispatchOccupancySessionId} AS session_id
          FROM assignments a ${dispatchSessionJoins}
          WHERE a.state = 'queued'${skipPa}${blocked ? " AND a.tool_id NOT IN (SELECT value FROM json_each(?))" : ""} AND NOT EXISTS (
            SELECT 1 FROM occupant WHERE tool_id = a.tool_id AND session_id = ${dispatchOccupancySessionId}
          )
          ORDER BY a.rowid LIMIT 1
        )
        UPDATE assignments SET state = 'starting', started_at = ?,
          execution_session_id = (SELECT session_id FROM candidate)
        WHERE rowid = (SELECT ordinal FROM candidate)
        RETURNING id AS assignmentId, task_id AS taskId, tool_id AS toolId, instruction,
          source_result_id AS sourceResultId, state, error, pid, started_at AS startedAt, resolution,
          cancelled_at AS cancelledAt, source_start AS sourceStart, source_end AS sourceEnd,
          material_text AS materialText, material_source_result_id AS materialSourceResultId, external_handoff AS externalHandoff
        `;
        const now = new Date().toISOString();
        const assignment = (blocked ? this.db.prepare(sql).get(JSON.stringify(blockedToolIds), now)
          : this.db.prepare(sql).get(now)) as Assignment | undefined;
        if (assignment) {
          let pa: ReturnType<Store["paAssignment"]>;
          try {
            pa = this.paAssignment(assignment.assignmentId);
          } catch {
            this.db.prepare("UPDATE assignments SET state = 'needs_check', error = ? WHERE id = ?")
              .run("PA 派发未启动，快照或关联无法核验", assignment.assignmentId);
            continue;
          }
          if (pa) {
            try {
              if (!validatePaAssignment) throw new Error("PA 执行校验不可用");
              validatePaAssignment(assignment.assignmentId, pa.actionId);
            } catch {
              // The launcher has not received this assignment. A denied launch
              // can settle safely without a second write or a process cleanup.
              this.finishMetrics(assignment.assignmentId, new Date().toISOString(), undefined, undefined, "starting");
              this.db.prepare("UPDATE assignments SET state = 'failed', error = ? WHERE id = ?")
                .run("PA 派发未启动，执行授权无法核验，请重新预览", assignment.assignmentId);
              this.releaseImage(assignment.assignmentId);
              continue;
            }
          }
        }
        if (assignment && trackLaunch) {
          this.db.prepare(`INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, launch_pending)
            VALUES (?, ?, 1)`).run(assignment.assignmentId, new Date().toISOString());
        }
        return assignment;
      }
    });
  }

  setExecutionSession(id: string, sessionId: string, scope: string) {
    writeTransaction(this.db, () => {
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

  setPid(id: string, pid: number, rootIdentity?: ManagedProcess): void {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.setPid(id, pid, rootIdentity));
    this.db.prepare(`UPDATE assignment_execution_checkpoints SET root_identity = NULL, observed_processes = NULL
      WHERE assignment_id = ? AND EXISTS (
        SELECT 1 FROM assignments WHERE id = ? AND state = 'starting' AND pid IS NOT NULL
      )`).run(id, id);
    this.db.prepare("UPDATE assignments SET pid = ? WHERE id = ? AND state = 'starting'").run(pid, id);
    if (rootIdentity) this.recordExecutionCheckpoint(id, { rootIdentity });
  }

  setRunning(id: string) {
    this.db.prepare("UPDATE assignments SET state = 'running' WHERE id = ? AND state = 'starting'").run(id);
  }

  recordExecutionCheckpoint(id: string, checkpoint: ExecutionCheckpoint) {
    const { stage, promptAttempted, stopReason, executionToken, rootIdentity } = checkpoint;
    this.db.prepare(`INSERT INTO assignment_execution_checkpoints
      (assignment_id, updated_at, stage, prompt_attempted, stop_reason, execution_token, root_identity)
      SELECT id, ?, ?, ?, ?, ?, ? FROM assignments WHERE id = ? AND state IN ('starting', 'running')
      ON CONFLICT(assignment_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        stage = coalesce(excluded.stage, stage),
        prompt_attempted = coalesce(excluded.prompt_attempted, prompt_attempted),
        stop_reason = coalesce(excluded.stop_reason, stop_reason),
        execution_token = coalesce(excluded.execution_token, execution_token),
        root_identity = coalesce(excluded.root_identity, root_identity),
        launch_pending = CASE WHEN excluded.execution_token IS NOT NULL THEN 0 ELSE launch_pending END
    `).run(new Date().toISOString(), stage ?? null, promptAttempted ? 1 : null, stopReason ?? null, executionToken ?? null,
      rootIdentity ? JSON.stringify(rootIdentity) : null, id);
  }

  recordAssignmentMemoryProject(id: string, identity: ProjectIdentity | null) {
    const proof = identity && JSON.stringify({ key: identity.key, metadata: identity.metadata });
    this.db.prepare(`INSERT INTO assignment_memory_projects (assignment_id, project_identity)
      SELECT id, ? FROM assignments WHERE id = ? AND state IN ('starting', 'running')
      ON CONFLICT (assignment_id) DO UPDATE SET project_identity = excluded.project_identity
      WHERE assignment_memory_projects.project_identity IS NOT excluded.project_identity`).run(proof, id);
  }

  recordAcpVersion(id: string, version: 1 | 2) {
    this.db.prepare("UPDATE assignments SET acp_version = ? WHERE id = ? AND state IN ('starting','running')").run(version, id);
  }

  recordPromptAttempt(id: string, projectIdentity?: ProjectIdentity | null, sessionId?: string, verify?:()=>void) {
    writeTransaction(this.db, () => {
      verify?.();
      if (projectIdentity !== undefined) this.recordAssignmentMemoryProject(id, projectIdentity);
      this.recordExecutionCheckpoint(id, { stage: "running", promptAttempted: true });
      if (sessionId !== undefined) {
        this.db.prepare("UPDATE assignments SET prompt_session_id = ? WHERE id = ? AND acp_version = 2 AND prompt_session_id IS NULL").run(sessionId, id);
      }
      this.db.prepare(`UPDATE assignment_contexts SET prompt_attempted_at = ?,
          prompt_attempt_order = (SELECT coalesce(max(prompt_attempt_order), 0) + 1 FROM assignment_contexts)
        WHERE assignment_id = ? AND prompt_attempted_at IS NULL
          AND EXISTS (SELECT 1 FROM assignments WHERE id = ? AND state IN ('starting', 'running'))`)
        .run(new Date().toISOString(), id, id);
    });
  }

  recordPromptAccepted(id: string, messageId: string, acceptedAt = new Date().toISOString()) {
    this.db.prepare(`UPDATE assignments SET prompt_message_id = ?, prompt_accepted_at = ?
      WHERE id = ? AND acp_version = 2 AND prompt_session_id IS NOT NULL
        AND prompt_accepted_at IS NULL AND prompt_rejected_code IS NULL`).run(messageId, acceptedAt, id);
  }

  recordPromptRejected(id: string, code: number, reason: string) {
    this.db.prepare(`UPDATE assignments SET prompt_rejected_code = ?, prompt_rejected_reason = ?
      WHERE id = ? AND acp_version = 2 AND prompt_session_id IS NOT NULL
        AND prompt_accepted_at IS NULL AND prompt_rejected_code IS NULL`).run(code, reason.slice(0, 4096), id);
  }

  recordPromptSent(id: string, observed?: ToolTelemetry["sessionSettings"]) {
    writeTransaction(this.db, () => {
      const sent = this.db.prepare("UPDATE assignments SET prompt_sent_at = ? WHERE id = ? AND prompt_sent_at IS NULL")
        .run(new Date().toISOString(), id);
      if (!sent.changes || observed?.source !== "ACP") return;
      const { modelId, reasoningEffort, fastMode } = observed;
      if (!modelId && !reasoningEffort && !fastMode) return;
      this.db.prepare(`INSERT INTO recent_composer_settings (project_id, tool_id, settings)
        SELECT t.project_id, a.tool_id, ? FROM assignments a JOIN tasks t ON t.id = a.task_id
        WHERE a.id = ? AND ${ordinaryAssignment}
        ON CONFLICT (project_id, tool_id) DO UPDATE SET settings = excluded.settings`)
        .run(JSON.stringify({ modelId, reasoningEffort, fastMode }), id);
    });
  }

  prompt(assignment: PromptInput, objective: string) {
    return this.promptWithSource(assignment, objective);
  }

  private promptWithSource(assignment: PromptInput, objective: string, sourceText?: string) {
    const hasRange = assignment.sourceStart !== null || assignment.sourceEnd !== null;
    const { materialText, materialSourceResultId } = assignment;
    if (assignment.externalHandoff) {
      if (materialText || materialSourceResultId || assignment.sourceResultId || hasRange) throw new Error("跨机材料与原任务交接冲突");
      const material = normalizeExternalHandoff(JSON.parse(assignment.externalHandoff));
      const prompt = formatExternalHandoffPrompt(assignment.instruction, material);
      if (Buffer.byteLength(prompt) > handoffPromptByteLimit) throw new Error("交接正文超出 128 KiB");
      return prompt;
    }

    if ((materialText !== null || materialSourceResultId !== null) &&
      (!materialText || !materialSourceResultId || !assignment.sourceResultId ||
        Buffer.byteLength(materialText) > handoffMaterialByteLimit || !this.sourceAssignment(assignment.taskId, materialSourceResultId))) {
      throw new Error("固定材料不可用");
    }
    if (assignment.sourceResultId || hasRange) {
      if (!assignment.sourceResultId) throw new Error("交接来源结果不可用");
      let text = sourceText;
      if (text === undefined) {
        const result = this.db.prepare("SELECT text FROM results WHERE id = ?").get(assignment.sourceResultId);
        if (!result) throw new Error("交接来源结果不可用");
        text = String(result.text);
      }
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
    deliveryEvidence?: DeliveryEvidence, failureStage?: ToolFailureStage, resumeConflict = false, processFeedback?: ProcessFeedback) {
    if (!finishedAt && !telemetry && !failureStage && !processFeedback) return;
    const { feedbackJson, partsJson } = splitProcessFeedback(processFeedback);
    this.db.prepare(`INSERT INTO assignment_metrics (assignment_id, finished_at, telemetry, delivery_evidence, failure_stage, resume_conflict,
      process_feedback, process_parts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(assignment_id) DO UPDATE SET
        finished_at = coalesce(assignment_metrics.finished_at, excluded.finished_at),
        telemetry = coalesce(excluded.telemetry, assignment_metrics.telemetry),
        delivery_evidence = coalesce(excluded.delivery_evidence, assignment_metrics.delivery_evidence),
        failure_stage = excluded.failure_stage,
        resume_conflict = excluded.resume_conflict,
        process_feedback = coalesce(excluded.process_feedback, assignment_metrics.process_feedback),
        process_parts = coalesce(excluded.process_parts, assignment_metrics.process_parts)`)
      .run(id, finishedAt, telemetry ? JSON.stringify(telemetry) : null, deliveryEvidence ? JSON.stringify(deliveryEvidence) : null,
        failureStage ?? null, resumeConflict ? 1 : 0, feedbackJson, partsJson);
  }

  succeed(id: string, text: string, session?: { id: string; scope: string }, {
    telemetry, deliveryEvidence, messageBoundaries, diffCandidates, projectIdentity, recordDeliveryProject = true,
    review, processFeedback, lingeringProcesses, cursor, forkPoints, keepActive = false,
  }: DeliveryDetails = {}) {
    return writeTransaction(this.db, () => {
      // Delivery has its own boundary; duplicate delivery callbacks cannot release the execution.
      if (this.hasDeliveredResult(id)) return;
      if (projectIdentity !== undefined) this.recordAssignmentMemoryProject(id, projectIdentity);
      const resultId = randomUUID();
      this.db.prepare("INSERT INTO results VALUES (?, ?, ?)").run(resultId, id, text);
      if (projectIdentity && recordDeliveryProject) {
        this.db.prepare("INSERT INTO result_memory_projects (result_id, project_key, project_metadata) VALUES (?, ?, ?)")
          .run(resultId, projectIdentity.key, JSON.stringify(projectIdentity.metadata));
      }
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
          INSERT INTO assignment_sessions (assignment_id, scope, session_id, cursor_id, cursor_position)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (assignment_id) DO UPDATE SET session_id = excluded.session_id,
            cursor_id = coalesce(excluded.cursor_id, assignment_sessions.cursor_id),
            cursor_position = coalesce(excluded.cursor_position, assignment_sessions.cursor_position),
            scope = CASE WHEN assignment_sessions.fork_from_assignment_id IS NOT NULL THEN excluded.scope
              ELSE assignment_sessions.scope END
        `).run(id, session.scope, session.id, cursor?.cursorId ?? null, cursor?.position ?? null);
      }
      if (session && forkPoints !== undefined &&
          !this.db.prepare("SELECT 1 FROM assignment_reviews WHERE assignment_id = ?").get(id)) {
        this.recordForkPoints(id, session.id, forkPoints, { replace: true });
      }
      const deliveredAt = new Date().toISOString();
      this.finishMetrics(id, deliveredAt, telemetry, deliveryEvidence, undefined, false, processFeedback);
      this.recordReviewCompletion(id, review);
      this.db.prepare("UPDATE assignment_contexts SET delivered_at = ? WHERE assignment_id = ? AND delivered_at IS NULL")
        .run(deliveredAt, id);
      if (keepActive && !lingeringProcesses) return;
      if (lingeringProcesses) {
        // Delivered, but processes it started may still write: keep the session occupied until
        // they exit or the operator releases it. Settles as succeeded (finishCheckedExecution).
        this.db.prepare("UPDATE assignments SET state = 'needs_check', error = ? WHERE id = ?").run(lingeringDeliveryMessage, id);
        const checkpoint = this.db.prepare("SELECT execution_token AS executionToken FROM assignment_execution_checkpoints WHERE assignment_id = ?")
          .get(id) as { executionToken: string | null } | undefined;
        if (checkpoint) this.replaceExecutionProcesses(id, checkpoint.executionToken, "needs_check", lingeringProcesses);
        return;
      }
      this.db.prepare("UPDATE assignments SET state = 'succeeded' WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
      this.releaseImage(id);
    });
  }

  saveProcessFeedback(id: string, processFeedback: ProcessFeedback | undefined) {
    const { feedbackJson, partsJson } = splitProcessFeedback(processFeedback);
    this.db.prepare(`INSERT INTO assignment_metrics (assignment_id, process_feedback, process_parts) VALUES (?, ?, ?)
      ON CONFLICT(assignment_id) DO UPDATE SET
        process_feedback = excluded.process_feedback,
        process_parts = excluded.process_parts`)
      .run(id, feedbackJson, partsJson);
  }

  /** Preserve why the service interrupted background work before signalling its tool. */
  markShutdownInterrupted(id: string) {
    this.db.prepare(`UPDATE assignments SET settlement_kind='shutdown_interrupted'
      WHERE id=? AND state IN ('starting','running','needs_check') AND settlement_kind IS NULL`).run(id);
  }

  finishDeliveredExecution(id: string, processFeedback?: ProcessFeedback, lingeringProcesses?: readonly ManagedProcess[],
    unconfirmed = false, note?: string): void {
    if (!this.db.isTransaction) {
      return writeTransaction(this.db, () => this.finishDeliveredExecution(id, processFeedback, lingeringProcesses, unconfirmed, note));
    }
    if (!this.hasDeliveredResult(id)) throw new Error("尚未保存父答复");
    const current = this.db.prepare("SELECT state FROM assignments WHERE id = ?").get(id);
    if (!current || current.state === "succeeded") return;
    if (processFeedback) this.saveProcessFeedback(id, processFeedback);
    if (lingeringProcesses !== undefined || unconfirmed) {
      this.db.prepare("UPDATE assignments SET state = 'needs_check', error = ? WHERE id = ?").run(note ?? lingeringDeliveryMessage, id);
      const checkpoint = this.db.prepare("SELECT execution_token AS executionToken FROM assignment_execution_checkpoints WHERE assignment_id = ?")
        .get(id) as { executionToken: string | null } | undefined;
      if (checkpoint && lingeringProcesses !== undefined) this.replaceExecutionProcesses(id, checkpoint.executionToken, "needs_check", lingeringProcesses);
      return;
    }
    this.db.prepare("UPDATE assignments SET state = 'succeeded', error = NULL WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
    this.releaseImage(id);
  }

  fail(id: string, error: string, unconfirmed: boolean, {
    telemetry, failureStage, completedState = "failed", resumeConflict = false, projectIdentity,
    review, processFeedback, resultUnknown = false, descendantIdentities, timedOut = false,
  }: FailureDetails = {}) {
    writeTransaction(this.db, () => {
      // The adapter's own write may have failed. Recovery only keeps stopping with a saved intent.
      if (unconfirmed && timedOut) this.recordTimeoutStop(id);
      if (this.hasDeliveredResult(id)) {
        this.finishDeliveredExecution(id, processFeedback, unconfirmed ? descendantIdentities : undefined, unconfirmed, error);
        return;
      }
      if (projectIdentity !== undefined) this.recordAssignmentMemoryProject(id, projectIdentity);
      this.finishMetrics(id, unconfirmed ? null : new Date().toISOString(), telemetry, undefined, failureStage, resumeConflict, processFeedback);
      this.recordReviewCompletion(id, review);
      // Empty resolution marks a machine settlement. Historical resolutions contain the operator's note.
      this.db.prepare("UPDATE assignments SET state = ?, error = ?, resolution = ? WHERE id = ?")
        .run(unconfirmed ? "needs_check" : completedState, error, resultUnknown ? "" : null, id);
      if (unconfirmed && descendantIdentities !== undefined) {
        const checkpoint = this.db.prepare("SELECT execution_token AS executionToken FROM assignment_execution_checkpoints WHERE assignment_id = ?")
          .get(id) as { executionToken: string | null } | undefined;
        if (checkpoint) this.replaceExecutionProcesses(id, checkpoint.executionToken, "needs_check", descendantIdentities);
      }
      if (!unconfirmed) {
        this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
        this.releaseImage(id);
      }
    });
  }

  private requeueRecoveredAutomatic(assignmentId: string) {
    const row = this.db.prepare(`UPDATE assignments SET state='queued', error=NULL, pid=NULL, started_at=NULL,
      execution_session_id=NULL, acp_version=NULL, resolution=NULL, settlement_kind=NULL
      WHERE id=? AND state='needs_check' AND settlement_kind='pa_recovering_unsent'
      RETURNING task_id AS taskId`).get(assignmentId);
    if (!row) return;
    this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id=?").run(assignmentId);
    return { taskId: String(row.taskId), assignmentId };
  }

  private recoverUnsentAutomatic(assignmentId: string) {
    const row = this.db.prepare(`
      SELECT a.task_id AS taskId, p.status AS actionStatus, p.sessionRewound, m.status AS mandateStatus,
        t.lifecycle, c.stop_requested AS stopRequested
      FROM assignments a JOIN pa_actions p ON p.id=a.pa_action_id AND p.assignmentId=a.id AND p.taskId=a.task_id
      JOIN pa_mandates m ON m.id=p.mandateId JOIN tasks t ON t.id=a.task_id
      JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
      WHERE a.id=? AND a.state='needs_check' AND a.settlement_kind='pa_recovering_unsent'
        AND a.pa_execution_snapshot=p.snapshot AND coalesce(c.prompt_attempted,0)=0
        AND a.prompt_sent_at IS NULL AND a.prompt_session_id IS NULL AND a.prompt_accepted_at IS NULL
        AND a.prompt_rejected_code IS NULL AND NOT EXISTS (SELECT 1 FROM results WHERE assignment_id=a.id)
    `).get(assignmentId);
    if (!row) return;
    if (row.actionStatus === "accepted" && row.mandateStatus === "active" &&
        row.lifecycle === "active" && !row.stopRequested && !row.sessionRewound) {
      return this.requeueRecoveredAutomatic(assignmentId);
    }
    const cancelled = row.actionStatus === "obsolete" || row.stopRequested === 1;
    this.db.prepare(`UPDATE assignments SET state=?, error=?, pid=NULL, settlement_kind=NULL
      WHERE id=?`).run(cancelled ? "interrupted" : "failed",
        cancelled ? "自动派发已撤销，未发送指令" : "自动派发不再有效，未发送指令", assignmentId);
    this.finishMetrics(assignmentId, new Date().toISOString());
    this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id=?").run(assignmentId);
    this.releaseImage(assignmentId);
    return { taskId: String(row.taskId), assignmentId };
  }

  private prepareAutomaticRecovery() {
    if (this.paMigrationBlocked || !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pa_actions'").get()) return;
    const rows = this.db.prepare(`
      SELECT a.id, a.state, a.pid, c.execution_token AS token, c.launch_pending AS launchPending,
        (coalesce(c.prompt_attempted,0)<>0 OR a.prompt_sent_at IS NOT NULL OR
          a.prompt_session_id IS NOT NULL OR a.prompt_accepted_at IS NOT NULL) AS attempted
      FROM assignments a JOIN pa_actions p ON p.id=a.pa_action_id AND p.assignmentId=a.id AND p.taskId=a.task_id
      JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
      WHERE p.mandateId IS NOT NULL AND a.state IN ('starting','running')
        AND a.pa_execution_snapshot=p.snapshot AND a.prompt_rejected_code IS NULL
        AND NOT EXISTS (SELECT 1 FROM results WHERE assignment_id=a.id)
    `).all();
    for (const row of rows) {
      this.db.prepare("UPDATE assignments SET state='needs_check', settlement_kind=?, error=? WHERE id=?")
        .run(row.attempted ? "pa_recovering_attempted" : "pa_recovering_unsent",
          row.token ? "服务中断，工作机正在检查旧执行是否停止" : "服务中断，暂无法确认旧执行是否停止", row.id);
      // A claim without an execution token has not reached process launch.
      if (!row.attempted && row.state === "starting" && row.launchPending === 1 && row.token === null && row.pid === null) {
        this.recoverUnsentAutomatic(String(row.id));
      }
    }
  }

  recover() {
    writeTransaction(this.db, () => {
      this.db.prepare(`UPDATE command_receipts SET status = 200, body = json_set(body, '$.outcome', 'unknown')
        WHERE status = 202 AND json_extract(body, '$.outcome') = 'pending'`).run();
      this.prepareAutomaticRecovery();
      const unlaunched = this.db.prepare(`
        UPDATE assignments SET state = CASE WHEN EXISTS (
          SELECT 1 FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id AND stop_requested = 1
        ) THEN 'interrupted' ELSE 'failed' END, error = '工作机在启动工具前中断'
        WHERE state = 'starting' AND EXISTS (
          SELECT 1 FROM assignment_execution_checkpoints
          WHERE assignment_id = assignments.id AND launch_pending = 1 AND execution_token IS NULL
        )
        RETURNING id
      `).all() as { id: string }[];
      for (const { id } of unlaunched) {
        this.finishMetrics(id, new Date().toISOString(), undefined, undefined, "starting");
        this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(id);
        this.releaseImage(id);
      }
      this.db.prepare(`UPDATE assignments SET settlement_kind='shutdown_interrupted'
        WHERE state IN ('starting','running') AND settlement_kind IS NULL
          AND EXISTS (SELECT 1 FROM results WHERE assignment_id=assignments.id)
          AND NOT EXISTS (SELECT 1 FROM assignment_execution_checkpoints
            WHERE assignment_id=assignments.id AND stop_requested<>0)`).run();
      this.db.prepare(`
        UPDATE assignments SET state = 'needs_check', error = CASE WHEN EXISTS (
          SELECT 1 FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id AND execution_token IS NOT NULL
        ) THEN '服务中断，工作机正在检查旧执行是否停止' ELSE '服务中断，暂无法确认旧执行是否停止' END
        WHERE state IN ('starting','running')
      `).run();
      this.discardExpiredImages(Date.now());
      this.pruneMaterialCandidates();
    });
  }

  hasAssignment(id: string) {
    return Boolean(this.db.prepare(`SELECT 1 FROM assignments a JOIN tasks t ON t.id = a.task_id
      WHERE a.id = ? AND t.lifecycle <> 'deleted'`).get(id));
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
    const row = this.db.prepare(`SELECT a.task_id AS taskId, a.cancelled_at AS cancelledAt
      FROM assignments a JOIN tasks t ON t.id = a.task_id WHERE a.id = ? AND t.lifecycle <> 'deleted'`).get(id);
    if (!row) throw new RequestError(404, "找不到派发");
    if (row.cancelledAt) return { taskId: row.taskId, assignmentId: id, cancelledAt: row.cancelledAt };
    throw new RequestError(409, "派发已离开队列，无法取消排队");
  }

  checkedExecutions(id?: string): CheckedExecution[] {
    const rows = this.db.prepare(`SELECT a.id AS assignmentId, a.task_id AS taskId, a.pid, c.execution_token AS executionToken,
      c.root_identity AS rootIdentity, c.observed_processes AS observedProcesses,
      COALESCE(c.stop_requested, 0) AS stopRequested
      FROM assignments a JOIN tasks t ON t.id = a.task_id
      LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id = a.id
      WHERE a.state = 'needs_check' AND (t.lifecycle <> 'deleted' OR (${this.paOriginPredicate("a")}))
        AND ${id === undefined ? "c.execution_token IS NOT NULL AND (a.settlement_kind IS NOT 'pa_prompt_unknown' OR c.stop_requested<>0)" : "a.id = ?"}`)
      .all(...(id === undefined ? [] : [id])) as (Omit<CheckedExecution, "rootIdentity" | "observedProcesses"> & {
        rootIdentity: string | null; observedProcesses: string | null;
      })[];
    return rows.map(row => ({ ...row,
      rootIdentity: row.rootIdentity ? JSON.parse(row.rootIdentity) : null,
      observedProcesses: row.observedProcesses ? JSON.parse(row.observedProcesses) : [] }));
  }

  /** Local operator recovery of PA occupancy in an already deleted task.
   * Deliberately do not project instructions, result text, or other task metadata.
   */
  deletedPaChecks() {
    const rows = this.db.prepare(`SELECT a.task_id AS taskId,a.id AS assignmentId,a.settlement_kind AS settlementKind,
      c.execution_token IS NOT NULL AS canRequestStop
      FROM assignments a JOIN tasks t ON t.id=a.task_id
      LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
      WHERE t.lifecycle='deleted' AND a.state='needs_check' AND (${this.paOriginPredicate("a")})
      ORDER BY a.rowid`).all() as { taskId: string; assignmentId: string; settlementKind: string | null; canRequestStop: number }[];
    return rows.map(row => ({ ...row, canRequestStop: Boolean(row.canRequestStop) }));
  }

  replaceExecutionProcesses(assignmentId: string, executionToken: string | null, phase: "active" | "needs_check", observed: readonly ManagedProcess[]) {
    const states = phase === "active" ? "'starting', 'running'" : "'needs_check'";
    const updated = this.db.prepare(`UPDATE assignment_execution_checkpoints SET observed_processes = ?
      WHERE assignment_id = ? AND execution_token IS ? AND EXISTS (
        SELECT 1 FROM assignments a WHERE a.id = assignment_execution_checkpoints.assignment_id AND a.state IN (${states})
      )`).run(JSON.stringify(observed), assignmentId, executionToken);
    // Records from before execution checkpoints keep only a PID. Their evidence still needs a row.
    if (!updated.changes && executionToken === null && phase === "needs_check" && this.db.prepare(`
      INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, observed_processes)
      SELECT id, ?, ? FROM assignments WHERE id = ? AND state = 'needs_check'
      ON CONFLICT(assignment_id) DO NOTHING`).run(new Date().toISOString(), JSON.stringify(observed), assignmentId).changes) return;
    if (!updated.changes) throw new Error("派发的进程核对阶段或执行标识已变化");
  }

  finishRecoveredExecution(execution: Pick<CheckedExecution, "assignmentId" | "executionToken">) {
    return writeTransaction(this.db, () => {
      const { assignmentId, executionToken } = execution;
      const row = this.db.prepare(`
        SELECT a.task_id AS taskId, a.settlement_kind AS kind, c.stop_requested AS stopRequested,
          r.id AS resultId, a.prompt_rejected_code AS rejected
        FROM assignments a JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
        LEFT JOIN results r ON r.assignment_id=a.id
        WHERE a.id=? AND a.state='needs_check' AND c.execution_token IS ?
      `).get(assignmentId, executionToken);
      if (!row) return;
      if (row.kind === "pa_recovering_unsent" && !this.paMigrationBlocked) {
        const settled = this.recoverUnsentAutomatic(assignmentId);
        if (settled) return settled;
      }
      if (row.kind === "pa_recovering_attempted" && !row.stopRequested && !row.resultId && row.rejected === null) {
        // Both process checks passed. The durable write attempt still needs the operator's review.
        this.db.prepare(`UPDATE assignments SET settlement_kind='pa_prompt_unknown',pid=NULL,error=? WHERE id=?`)
          .run("旧执行已停止，指令发送结果未知，请核对", assignmentId);
        return { taskId: String(row.taskId), assignmentId };
      }
      return this.finishCheckedExecution(execution);
    });
  }

  finishCheckedExecution({ assignmentId, executionToken }: Pick<CheckedExecution, "assignmentId" | "executionToken">, confirmedNote?: string, keepRunning = false): { taskId: string; assignmentId: string } | undefined {
    if (!this.db.isTransaction) return writeTransaction(this.db, () => this.finishCheckedExecution({ assignmentId, executionToken }, confirmedNote, keepRunning));
    if (keepRunning && this.isPaOriginated(assignmentId)) throw new RequestError(409, "PA 派发须确认后台实际停止后才能释放会话");
    if (keepRunning && !this.hasDeliveredResult(assignmentId)) throw new RequestError(409, "只有已交付的派发可以保留后台进程");
    const stopRequested = this.db.prepare("SELECT stop_requested FROM assignment_execution_checkpoints WHERE assignment_id=?").get(assignmentId)?.stop_requested;
    const interrupted = this.db.prepare("SELECT settlement_kind FROM assignments WHERE id=?").get(assignmentId)?.settlement_kind === "shutdown_interrupted";
    const settlementKind = keepRunning ? "background_retained" : interrupted ? "shutdown_interrupted" :
      confirmedNote !== undefined ? "manual_stop" :
      stopRequested === 2 ? "automatic_timeout" : stopRequested ? "automatic_stop" : "automatic_check";
    // A turn that delivered before its background processes were confirmed stopped keeps its result.
    const row = this.db.prepare(`UPDATE assignments SET state = CASE
          WHEN EXISTS (SELECT 1 FROM results WHERE assignment_id = assignments.id) THEN 'succeeded'
          WHEN EXISTS (
            SELECT 1 FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id AND stop_requested = 1
          ) THEN 'interrupted' ELSE 'failed' END, resolution = ?, settlement_kind = ?,
        error = CASE WHEN EXISTS (SELECT 1 FROM results WHERE assignment_id = assignments.id) THEN NULL
          WHEN acp_version = 2 AND EXISTS (
            SELECT 1 FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id AND stop_requested = 1
          ) THEN '已手动停止执行'
          WHEN acp_version = 2 AND prompt_rejected_code IS NOT NULL THEN
            printf('工具拒绝指令（%d）：%s', prompt_rejected_code, coalesce(prompt_rejected_reason, ''))
          WHEN acp_version = 2 AND prompt_accepted_at IS NOT NULL AND (
            SELECT stop_reason FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id
          ) IN ('end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal', 'error') THEN
            printf('旧执行已停止，指令已加入会话，工具已结束（%s），未保存交付结果',
              (SELECT stop_reason FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id))
          WHEN acp_version = 2 AND prompt_accepted_at IS NOT NULL THEN '旧执行已停止，指令已加入会话，运行结果未知'
          WHEN acp_version = 2 AND prompt_session_id IS NULL AND prompt_sent_at IS NULL AND EXISTS (
            SELECT 1 FROM assignment_execution_checkpoints WHERE assignment_id = assignments.id AND coalesce(prompt_attempted, 0) = 0
          ) THEN '旧执行已停止，尚未发送指令'
          WHEN acp_version = 2 THEN '旧执行已停止，指令是否加入会话未知'
          ELSE '旧执行已停止，本轮结果未知' END
        WHERE id = ? AND state = 'needs_check' AND (? IS NOT NULL OR ? IS NOT NULL) AND
          (SELECT execution_token FROM assignment_execution_checkpoints WHERE assignment_id = ?) IS ?
        RETURNING task_id AS taskId`).get(confirmedNote ?? "", settlementKind, assignmentId, executionToken, confirmedNote ?? null,
        assignmentId, executionToken);
    if (!row) return;
    this.db.prepare(`INSERT INTO assignment_metrics (assignment_id, finished_at) VALUES (?, ?)
        ON CONFLICT(assignment_id) DO UPDATE SET finished_at = coalesce(finished_at, excluded.finished_at)`)
        .run(assignmentId, new Date().toISOString());
    this.db.prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(assignmentId);
    this.releaseImage(assignmentId);
    return { taskId: String(row.taskId), assignmentId };
  }

  hasDeliveredResult(assignmentId: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM results WHERE assignment_id = ?").get(assignmentId));
  }

  reportCheckedExecutionError(assignmentId: string, error: string) {
    return this.db.prepare("UPDATE assignments SET error = ? WHERE id = ? AND state = 'needs_check' AND error IS NOT ?")
      .run(error, assignmentId, error).changes > 0;
  }

  recordLiveStop(assignmentId: string) {
    this.db.prepare(`INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, stop_requested)
      SELECT id, ?, 1 FROM assignments WHERE id = ? AND state IN ('starting', 'running')
      ON CONFLICT(assignment_id) DO UPDATE SET stop_requested = 1`).run(new Date().toISOString(), assignmentId);
  }

  /** Stop intent from a timeout: 2 settles as failed. A manual stop (1) takes precedence. */
  recordTimeoutStop(assignmentId: string) {
    this.db.prepare(`INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, stop_requested)
      SELECT id, ?, 2 FROM assignments WHERE id = ? AND state IN ('starting', 'running')
      ON CONFLICT(assignment_id) DO UPDATE SET stop_requested = CASE WHEN stop_requested = 1 THEN 1 ELSE 2 END`)
      .run(new Date().toISOString(), assignmentId);
  }

  requestCheckedExecutionStop(assignmentId: string) {
    const execution = this.checkedExecutions(assignmentId)[0];
    if (!execution) {
      const stopped = this.db.prepare(`SELECT a.task_id AS taskId FROM assignments a JOIN tasks t ON t.id = a.task_id
        WHERE a.id = ? AND a.state IN ('failed', 'interrupted') AND a.resolution IS NOT NULL
          AND a.cancelled_at IS NULL AND t.lifecycle <> 'deleted'`).get(assignmentId);
      if (stopped) return { status: 200, body: { taskId: String(stopped.taskId), assignmentId } };
      if (!this.hasAssignment(assignmentId)) throw new RequestError(404, "找不到派发");
      throw new RequestError(409, "派发当前未执行，无法停止");
    }
    if (!execution.executionToken) throw new RequestError(409, "旧执行没有可验证的进程归属，可以取回派发草稿");
    this.db.prepare("UPDATE assignment_execution_checkpoints SET stop_requested = 1 WHERE assignment_id = ?").run(assignmentId);
    return { status: 202, body: { taskId: execution.taskId, assignmentId } };
  }
}
