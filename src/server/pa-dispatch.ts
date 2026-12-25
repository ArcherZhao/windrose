import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { allowedModeValues } from "../tools/session-settings.ts";
import { createPaExecutionSnapshot, type PaExecutionSnapshot } from "./pa-execution.ts";
import { readPaContinuation, assertPaContinuation } from "./pa-continuation.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { actionDigest, assertActionEvidence, currentAcceptanceAction, type PaActionEvidence } from "./pa-evidence.ts";
import { projectDirectoryBinding, type ProjectCatalog } from "./project-management.ts";
import type { ServiceConfig, Tool } from "./service-config.ts";
import type { Store } from "./store.ts";
import { check, PaRecords } from "./storage/pa.ts";
import { text } from "./request-input.ts";
import { RequestError } from "./request-error.ts";

export type PaHost = {
  store: Store;
  config: ServiceConfig;
  projects: ProjectCatalog;
  requireTool: (id: string) => Tool;
  approvalEnabled: () => boolean;
  schedule: () => void;
  /** Only execution metadata crosses this boundary. null means excluded, undefined means unknown. */
  progress?: (assignmentId: string) => { executionId: string; lastProgressAt: number; waiting: boolean } | null | undefined;
  now?: () => number;
  queueAttention?: (batchId: string, resolve: () => { taskId: string; assignmentId: string } | undefined) => void;
  log?: { warn: (message: string) => void };
};

function contains(a: string, b: string) {
  const sub = relative(a, b);
  return !isAbsolute(sub) && sub !== ".." && !sub.startsWith(".." + sep);
}
export function overlaps(a: PaExecutionSnapshot, b: PaExecutionSnapshot) {
  if (a.readOnly && b.readOnly) return false;
  const dirs = (s: PaExecutionSnapshot) => [s.workspace.primary, ...s.workspace.additional];
  return dirs(a).some((x) =>
    dirs(b).some((y) => x.identity === y.identity || contains(x.cwd, y.cwd) || contains(y.cwd, x.cwd)),
  );
}
function resultGrant(value: unknown = "status") {
  check(value === "status" || value === "first" || value === "full", "无效的结果授权", 400);
  return value;
}
export class PaDispatch extends PaRecords {
  host: PaHost;
  constructor(host: PaHost, recipient: string) {
    super(host.store.memoryWriteDatabase(), recipient);
    this.host = host;
  }
  targets() {
    return this.host.projects
      .listDispatchTargets()
      .filter((p) => !p.archived)
      .map((p) => ({ projectId: p.id, name: p.name, kind: p.kind ?? "project" }));
  }
  tools() {
    return this.host.config.tools.map((t) => ({
      id: t.id,
      modes: allowedModeValues(undefined, t.id, this.host.approvalEnabled()),
      defaultMode: t.defaultMode,
    }));
  }
  prepare(raw: Record<string, any>, mandate: Record<string, any>) {
    const { store, projects, requireTool, approvalEnabled, config } = this.host;
    check(raw && !Object.hasOwn(raw, "sessionId") && !Object.hasOwn(raw, "resumeFromAssignmentId"), "不能指定外部会话");
    const extending = Object.hasOwn(raw, "taskId") || Object.hasOwn(raw, "assignmentId");
    let source: Record<string, any> | undefined;
    if (extending) {
      const taskId = text(raw.taskId, "taskId", 128), assignmentId = text(raw.assignmentId, "assignmentId", 128);
      source = this.get(`SELECT t.project_id AS projectId,a.tool_id AS tool FROM pa_task_links l
        JOIN tasks t ON t.id=l.taskId AND t.lifecycle='active'
        JOIN assignments a ON a.id=l.assignmentId AND a.task_id=t.id
        WHERE l.mandateId=? AND l.scope=? AND l.taskId=? AND l.assignmentId=?`,
        mandate.id, mandate.scope, taskId, assignmentId);
      check(source, "续聊来源必须是本委托已关联的派发");
    }
    const project = projects.requireActive(source?.projectId ?? text(raw.projectId, "projectId", 128));
    const kind = project.kind ?? "project";
    check((source ? (raw.kind === undefined || raw.kind === kind) : raw.kind === kind) &&
      (raw.projectId === undefined || project.id === raw.projectId), "目标类型或身份已变化");
    const tool = requireTool(source?.tool ?? text(raw.tool, "tool", 128));
    check(raw.tool === undefined || raw.tool === tool.id, "续聊工具身份已变化");
    const continuation = source && readPaContinuation(this, store, { id: mandate.id, scope: mandate.scope },
      project, tool, raw.taskId, raw.assignmentId);
    const mode = raw.mode == null ? undefined : text(raw.mode, "mode", 128);
    check(raw.strictReadOnly === undefined || typeof raw.strictReadOnly === "boolean", "只读设置无效", 400);
    const settings = store.resolveAssignmentSettings(project.id, tool.id, mode ? { sessionOptions: { mode } } : {}, {
      defaultTimeoutMs: config.timeoutMs, resume: Boolean(continuation),
    });
    const payload = {
      kind,
      projectId: project.id,
      tool: tool.id,
      mode,
      instruction: text(raw.instruction, "instruction"),
      resultGrant: resultGrant(raw.resultGrant ?? "first"),
      strictReadOnly: raw.strictReadOnly === true,
      ...(continuation ? { taskId: continuation.taskId, assignmentId: continuation.assignmentId } : {}),
    };
    try {
      const snapshot = createPaExecutionSnapshot({
        workstationUuid: store.memoryIdentity().workstationUuid,
        project,
        tool,
        settings,
        strictReadOnly: payload.strictReadOnly,
        approvalEnabled: approvalEnabled(),
        allowPersistentToolApprovals: config.allowPersistentToolApprovals,
        continuation,
      });
      const resume = continuation ? { sessionId: null, resumeFromAssignmentId: continuation.assignmentId,
        ...sessionScopes(project, tool) } : undefined;
      return { payload, snapshot, settings, resume };
    } catch (error) {
      throw new RequestError(409, error instanceof Error ? error.message : "无法核验执行范围");
    }
  }
  draft(m: Record<string, any>, input: string, raw: Record<string, any>, evidence: PaActionEvidence = []) {
    assertActionEvidence(this, m.scope, evidence);
    const { payload, snapshot } = this.prepare(raw, m);
    const id = randomUUID();
    const hash = actionDigest(id, m.id, m.revision, m.scope, payload, snapshot, this.recipient, evidence);
    // A new draft supersedes earlier pending drafts and unresolved directory conflicts.
    this.run("UPDATE pa_actions SET status='obsolete' WHERE mandateId=? AND status IN ('pending','conflict')", m.id);
    this.run(
      `INSERT INTO pa_actions(id,mandateId,revision,scope,inputId,payload,snapshot,digest,evidence,status)
      VALUES(?,?,?,?,?,?,?,?,?,'pending')`,
      id,
      m.id,
      m.revision,
      m.scope,
      input,
      JSON.stringify(payload),
      JSON.stringify(snapshot),
      hash,
      JSON.stringify(evidence),
    );
    return { actionId: id, digest: hash };
  }
  conflicts(snapshot: PaExecutionSnapshot, self = "", manual = true) {
    const rows = this.all(
      `SELECT a.id,a.task_id AS taskId,a.pa_action_id,a.pa_execution_snapshot,t.project_id,p.id AS registered,p.snapshot,
        EXISTS (SELECT 1 FROM pa_task_links l WHERE l.assignmentId=a.id AND l.actionId IS NOT NULL) AS linked,
        EXISTS (SELECT 1 FROM pa_task_links l WHERE l.assignmentId=a.id AND l.taskId=a.task_id
          AND l.actionId=p.id AND l.mandateId=p.mandateId) AS linkMatches
      FROM assignments a JOIN tasks t ON t.id=a.task_id LEFT JOIN pa_actions p ON p.assignmentId=a.id
      WHERE a.state IN ('queued','starting','running','needs_check') AND a.id<>?`,
      self,
    );
    return rows.filter((row) => {
      if (row.pa_action_id || row.registered || row.pa_execution_snapshot || row.linked) {
        try {
          const occupied = JSON.parse(row.snapshot) as PaExecutionSnapshot;
          const current = (directory: { cwd: string; identity: string }) => {
            const binding = projectDirectoryBinding(directory.cwd);
            return binding?.cwd === directory.cwd && binding.identity === directory.identity;
          };
          return !row.registered || row.registered !== row.pa_action_id ||
            row.snapshot !== row.pa_execution_snapshot || !row.linkMatches ||
            ![occupied.workspace.primary, ...occupied.workspace.additional].every(current) ||
            overlaps(snapshot, occupied);
        } catch {
          return true;
        }
      }
      if (!manual) return false;
      const project = this.host.projects.listDispatchTargets().find((p) => p.id === row.project_id);
      if (!project) return false;
      const dirs = [snapshot.workspace.primary, ...snapshot.workspace.additional];
      return [project.cwd, ...(project.additionalDirectories ?? [])].some((path) => {
        const binding = projectDirectoryBinding(path);
        const actual = binding?.cwd ?? path;
        return dirs.some(
          (dir) => dir.identity === binding?.identity || contains(dir.cwd, actual) || contains(actual, dir.cwd),
        );
      });
    }).map(row => ({
      taskId: row.taskId,
      assignmentId: row.id,
      kind: row.pa_action_id || row.registered || row.pa_execution_snapshot || row.linked ? "pa" : "manual",
    }));
  }
  conflict(snapshot: PaExecutionSnapshot, self = "", manual = true) {
    return this.conflicts(snapshot, self, manual).length > 0;
  }
  validateAssignment(assignment: string, action: string) {
    const row = this.get(
      `SELECT p.*,a.pa_execution_snapshot AS stored,a.instruction,a.tool_id,t.project_id
      FROM pa_actions p JOIN pa_task_links l ON l.actionId=p.id AND l.assignmentId=p.assignmentId
      JOIN assignments a ON a.id=p.assignmentId AND a.task_id=p.taskId
      JOIN tasks t ON t.id=p.taskId AND t.lifecycle='active'
      WHERE p.id=? AND p.assignmentId=? AND p.status='accepted' AND l.mandateId=p.mandateId AND l.scope=p.scope AND l.taskId=p.taskId AND a.pa_action_id=p.id`,
      action,
      assignment,
    );
    check(row && row.stored === row.snapshot && this.valid(row.scope), "PA 关联或授权已失效");
    const payload = JSON.parse(row.payload);
    const snapshot = JSON.parse(row.snapshot);
    const evidence: PaActionEvidence = JSON.parse(row.evidence);
    // Evidence was verified when the user confirmed. Later changes to it
    // (task deleted, result reads stopped, scope narrowed) do not block the
    // confirmed dispatch from starting (plan §5.0).
    check(
      row.instruction === payload.instruction &&
        row.tool_id === payload.tool &&
        row.project_id === payload.projectId &&
        row.digest === actionDigest(action, row.mandateId, row.revision, row.scope, payload, snapshot, this.recipient, evidence) &&
        !this.conflict(snapshot, assignment, false),
      "PA 执行范围或目录占用已变化",
    );
    if (snapshot.continuation) {
      check(payload.taskId === row.taskId && payload.taskId === snapshot.continuation.taskId &&
        payload.assignmentId === snapshot.continuation.assignmentId, "续聊来源关联已变化");
      assertPaContinuation(this, this.host.store, { id: row.mandateId, scope: row.scope },
        this.host.projects.requireActive(row.project_id), this.host.requireTool(row.tool_id), snapshot.continuation, assignment);
    }
  }
  link(m: Record<string, any>, taskId: string, assignmentId: string, level: unknown, action: string | null = null, acceptance?: string) {
    const grant = resultGrant(level);
    const condition = acceptance == null || acceptance === "" ? null : text(acceptance, "验收条件", 16000).trim();
    const row = this.get(
      `SELECT t.project_id,a.rowid AS ordinal FROM assignments a JOIN tasks t ON t.id=a.task_id
      WHERE a.id=? AND t.id=? AND t.lifecycle='active'`,
      assignmentId,
      taskId,
    );
    check(
      row &&
        (action ||
          this.get(
            `SELECT 1 FROM pa_task_links l JOIN pa_actions p ON p.id=l.actionId
              JOIN assignments a ON a.id=p.assignmentId AND a.task_id=l.taskId
              WHERE l.mandateId=? AND l.taskId=? AND a.rowid<=?`,
            m.id,
            taskId,
            row.ordinal,
          )),
      "只能关联本委托创建的任务中的指定派发",
    );
    this.host.projects.requireActive(row.project_id);
    const existing = this.get(
      `SELECT l.*,g.active FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId
      WHERE mandateId=? AND assignmentId=?`,
      m.id,
      assignmentId,
    );
    if (existing && existing.scope === m.scope && existing.active) {
      // Narrowing to status stops later result reads without touching what
      // PA already said about earlier results.
      if (grant === "status" && existing.resultGrant !== "status") {
        this.run(`UPDATE pa_task_links SET resultGrant='status',acceptance=NULL,acceptanceRevision=NULL,acceptanceActionId=NULL
          WHERE grantId=?`, existing.grantId);
        return { taskId, assignmentId, grantId: existing.grantId, resultGrant: "status" };
      }
      check(existing.resultGrant === grant, "请先撤回已有结果授权");
      check(!condition || (existing.acceptance === condition && existing.acceptanceRevision === m.goalRevision),
        "已有跟进关系，请先撤回对应结果授权再修改验收条件");
      return { taskId, assignmentId, grantId: existing.grantId };
    }
    let acceptanceActionId: string | null = null;
    if (!action && grant !== "status" && !condition) {
      const applicable = currentAcceptanceAction(this, m, taskId, assignmentId);
      check(applicable && this.valid(m.scope), "原验收条件已失效，请填写本次跟进的验收条件");
      acceptanceActionId = applicable.id;
    }
    const grantId = this.grant(m.scope, grant);
    this.run(
      `INSERT INTO pa_task_links(mandateId,scope,taskId,assignmentId,actionId,grantId,resultGrant,acceptance,acceptanceRevision,acceptanceActionId)
      VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(mandateId,assignmentId) DO UPDATE SET scope=excluded.scope,
      grantId=excluded.grantId,resultGrant=excluded.resultGrant,settledKey=NULL,
      acceptance=excluded.acceptance,acceptanceRevision=excluded.acceptanceRevision,acceptanceActionId=excluded.acceptanceActionId`,
      m.id,
      m.scope,
      taskId,
      assignmentId,
      action,
      grantId,
      grant,
      condition,
      condition || acceptanceActionId ? m.goalRevision : null,
      acceptanceActionId,
    );
    this.source(m.scope, grantId, assignmentId, assignmentId, grant, taskId);
    return { taskId, assignmentId, grantId };
  }
  action(id: string, command: Record<string, any>, preview: boolean) {
    const a = this.get("SELECT * FROM pa_actions WHERE id=?", id);
    check(a, "行动不存在", 404);
    if (!preview && a.status === "accepted" && command.digest === a.digest && command.decision === "confirm") {
      return { taskId: a.taskId, assignmentId: a.assignmentId };
    }
    const m = this.mandate(a.mandateId, command.revision);
    check(m.status === "active" && m.scope === a.scope && this.valid(a.scope) && m.revision === command.revision);
    const evidence: PaActionEvidence = JSON.parse(a.evidence);
    if (preview) {
      assertActionEvidence(this, a.scope, evidence);
      check(["pending", "obsolete", "conflict"].includes(a.status));
      const competing = this.get("SELECT 1 FROM pa_actions WHERE mandateId=? AND status='pending' AND id<>?", m.id, id);
      check(!competing || command.replacePending === true, "已有新草稿，请确认是否替换当前草稿");
      const raw = JSON.parse(a.payload);
      const next = { ...raw, ...command.payload };
      check(
        next.projectId === raw.projectId && next.kind === raw.kind && next.tool === raw.tool &&
          next.taskId === raw.taskId && next.assignmentId === raw.assignmentId,
        "更换目标、工具或续聊来源请重新提出要求",
      );
      check(
        !this.get(
          "SELECT 1 FROM pa_events WHERE mandateId=? AND status IN ('running','pending') AND type='input'",
          m.id,
        ),
        "请等待当前输入处理结束",
      );
      return this.draft(this.revise(m.id, m.revision), a.inputId, next, evidence);
    }
    check(a.status === "pending" && a.digest === command.digest && a.revision === m.revision);
    if (command.decision === "reject") {
      this.run("UPDATE pa_actions SET status='rejected' WHERE id=?", id);
      return { actionId: id };
    }
    check(command.decision === "confirm", "请明确确认或拒绝", 400);
    assertActionEvidence(this, a.scope, evidence);
    const { payload, snapshot, settings, resume } = this.prepare(JSON.parse(a.payload), m);
    check(
      a.digest === actionDigest(id, m.id, m.revision, m.scope, payload, snapshot, this.recipient, evidence),
      "执行设置变化，请重新预览",
    );
    const conflicts = this.conflicts(snapshot);
    if (conflicts.length) {
      this.run("UPDATE pa_actions SET status='conflict' WHERE id=?", id);
      return { error: "目录正在使用或需要核对，请在空闲后重新预览", actionId: id, conflicts };
    }
    const { store, config } = this.host;
    const { taskId, assignmentId } = resume && snapshot.continuation
      ? store.enqueue(snapshot.continuation.taskId, payload.tool, payload.instruction, null, resume, settings, config.timeoutMs)
      : store.createTask(
      payload.projectId,
      payload.tool,
      payload.instruction,
      undefined,
      settings,
      config.timeoutMs,
    );
    store.markPaAssignment(assignmentId, id, snapshot);
    this.run(`UPDATE pa_actions SET status='accepted',taskId=?,assignmentId=?,
      confirmedThroughEvent=(SELECT max(rowid) FROM pa_events WHERE scope=pa_actions.scope) WHERE id=?`, taskId, assignmentId, id);
    return this.link(m, taskId, assignmentId, payload.resultGrant, id);
  }
}
