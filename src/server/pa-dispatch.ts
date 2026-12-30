import { draftTaskAction, confirmTaskAction, type CommittedEffect, type TaskActionHost } from "./pa-task-action.ts";
import { assertPaContinuation, readPaContinuation } from "./pa-continuation.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { allowedModeValues } from "../tools/session-settings.ts";
import type { MemoryService } from "../memory/service.ts";
import { createPaExecutionSnapshot, type PaExecutionSnapshot } from "./pa-execution.ts";
import { projectDirectoryBinding, type ProjectCatalog } from "./project-management.ts";
import type { ServiceConfig, Tool } from "./service-config.ts";
import type { Store } from "./store.ts";
import { check, digest, PaRecords } from "./storage/pa.ts";
import { text } from "./request-input.ts";
import { RequestError } from "./request-error.ts";

export type PaHost = TaskActionHost & {
  store: Store;
  config: ServiceConfig;
  projects: ProjectCatalog;
  requireTool: (id: string) => Tool;
  approvalEnabled: () => boolean;
  memory?: MemoryService;
  /** Follows the remote write setting too: a message does not record where it was sent from. */
  memoryWritable?: boolean;
  schedule: () => void;
  wakePush?: () => void;
  /** Only execution metadata crosses this boundary. null means excluded, undefined means unknown. */
  progress?: (
    assignmentId: string,
  ) => { executionId: string; lastProgressAt: number; waiting: boolean } | null | undefined;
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
export class PaDispatch extends PaRecords {
  host: PaHost;
  constructor(host: PaHost, recipient: string) {
    super(host.store.memoryWriteDatabase(), recipient);
    this.host = host;
    host.store.paMigrationBlocked = this.blocked.length > 0;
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
  prepare(raw: Record<string, any>, mandateId?: string) {
    const { store, projects, requireTool, approvalEnabled, config } = this.host;
    check(
      (mandateId || (!raw.taskId && !raw.assignmentId)) && !raw.sessionId && !raw.resumeFromAssignmentId,
      "新派发不能指定已有会话",
    );
    const project = projects.requireActive(text(raw.projectId, "projectId", 128));
    const kind = project.kind ?? "project";
    check(!raw.kind || raw.kind === kind, "项目类型变化");
    const tool = requireTool(text(raw.tool, "tool", 128));
    const continuation =
      mandateId && raw.assignmentId
        ? readPaContinuation(this, store, project, tool, raw.taskId, raw.assignmentId)
        : undefined;
    const mode = raw.mode == null ? undefined : text(raw.mode, "mode", 128);
    check(raw.strictReadOnly === undefined || typeof raw.strictReadOnly === "boolean", "只读设置无效", 400);
    const settings = store.resolveAssignmentSettings(
      project.id,
      tool.id,
      {
        ...(mode ? { sessionOptions: { mode } } : {}),
        ...(mandateId
          ? { composerSettings: true as const, modelId: raw.modelId, reasoningEffort: raw.reasoningEffort }
          : {}),
      },
      {
        defaultTimeoutMs: config.timeoutMs,
        resume: Boolean(continuation),
      },
    );
    const payload = {
      ...(mandateId && raw.taskId ? { taskId: raw.taskId, assignmentId: raw.assignmentId } : {}),
      kind,
      projectId: project.id,
      tool: tool.id,
      mode,
      instruction: text(raw.instruction, "instruction"),
      ...(mandateId ? { modelId: raw.modelId, reasoningEffort: raw.reasoningEffort } : {}),
      strictReadOnly: raw.strictReadOnly === true,
    };
    try {
      const snapshot = createPaExecutionSnapshot({
        continuation,
        workstationUuid: store.memoryIdentity().workstationUuid,
        project,
        tool,
        settings,
        strictReadOnly: payload.strictReadOnly,
        approvalEnabled: approvalEnabled(),
        allowPersistentToolApprovals: config.allowPersistentToolApprovals,
      });
      return { payload, snapshot, settings };
    } catch (error) {
      throw new RequestError(409, error instanceof Error ? error.message : "无法核验执行范围");
    }
  }
  draft(inputId: string, raw: Record<string, any>, mandateId: string | null = null) {
    const { payload, snapshot } = this.prepare(raw, mandateId ?? undefined);
    const id = randomUUID();
    const hash = digest([id, payload, snapshot]);
    this.run(
      `INSERT INTO pa_actions(mandateId,id,inputId,payload,snapshot,digest,status)
      VALUES(?,?,?,?,?,?,'pending')`,
      mandateId,
      id,
      inputId,
      JSON.stringify(payload),
      JSON.stringify(snapshot),
      hash,
    );
    return { actionId: id, digest: hash };
  }
  // Only PA dispatches exclude each other. Manual dispatches, including forks, may share a directory with PA at
  // any time, so they never hold back a PA confirmation.
  conflicts(snapshot: PaExecutionSnapshot, self = "") {
    const rows = this.all(
      `SELECT a.id,a.task_id AS taskId,a.pa_action_id,a.pa_execution_snapshot,p.id AS registered,p.snapshot,
        p.taskId AS registeredTask
      FROM assignments a LEFT JOIN pa_actions p ON p.assignmentId=a.id
      WHERE a.state IN ('queued','starting','running','needs_check') AND a.id<>?`,
      self,
    );
    return rows
      .filter((row) => {
        if (!(row.pa_action_id || row.registered || row.pa_execution_snapshot)) return false;
        try {
          const occupied = JSON.parse(row.snapshot) as PaExecutionSnapshot;
          const current = (directory: { cwd: string; identity: string }) => {
            const binding = projectDirectoryBinding(directory.cwd);
            return binding?.cwd === directory.cwd && binding.identity === directory.identity;
          };
          return (
            !row.registered ||
            row.registered !== row.pa_action_id ||
            row.snapshot !== row.pa_execution_snapshot ||
            row.registeredTask !== row.taskId ||
            ![occupied.workspace.primary, ...occupied.workspace.additional].every(current) ||
            overlaps(snapshot, occupied)
          );
        } catch {
          return true;
        }
      })
      .map((row) => ({ taskId: row.taskId, assignmentId: row.id }));
  }
  conflict(snapshot: PaExecutionSnapshot, self = "") {
    return this.conflicts(snapshot, self).length > 0;
  }
  validateAssignment(assignment: string, action: string) {
    const row = this.get(
      `SELECT p.*,a.pa_execution_snapshot AS stored,a.instruction,a.tool_id,t.project_id
      FROM pa_actions p JOIN assignments a ON a.id=p.assignmentId AND a.task_id=p.taskId
      JOIN tasks t ON t.id=p.taskId AND t.lifecycle='active'
      WHERE p.id=? AND p.assignmentId=? AND p.status='accepted' AND a.pa_action_id=p.id`,
      action,
      assignment,
    );
    check(row && row.stored === row.snapshot, "PA 派发关联已失效");
    const payload = JSON.parse(row.payload);
    const snapshot = JSON.parse(row.snapshot);
    if (snapshot.continuation)
      assertPaContinuation(
        this,
        this.host.store,
        this.host.projects.requireActive(row.project_id),
        this.host.requireTool(row.tool_id),
        snapshot.continuation,
        assignment,
      );
    check(
      row.instruction === payload.instruction &&
        row.tool_id === payload.tool &&
        row.project_id === payload.projectId &&
        row.digest === digest([action, payload, snapshot]) &&
        !this.conflict(snapshot, assignment),
      "PA 执行范围或目录占用已变化",
    );
  }
  draftTaskAction(inputId: string, args: Record<string, any>) {
    return draftTaskAction(this, inputId, args);
  }
  action(
    id: string,
    command: Record<string, any>,
    preview: boolean,
    effects: CommittedEffect[] = [],
  ): Record<string, any> {
    const a = this.get("SELECT * FROM pa_actions WHERE id=?", id);
    check(a && a.digest === command.digest, "派发草稿已变化，请刷新");
    const original = JSON.parse(a.payload);
    if (!preview && a.status === "accepted" && command.decision === "confirm")
      return original.operation ? JSON.parse(a.snapshot) : { taskId: a.taskId, assignmentId: a.assignmentId };
    check(a.status === "pending");
    if (preview) {
      this.run("UPDATE pa_actions SET status='obsolete' WHERE id=?", id);
      if (original.operation) {
        check(["continue", "append"].includes(original.operation), "此操作不可修改");
        return this.draftTaskAction(a.inputId, {
          operation: original.operation,
          taskId: original.taskId,
          assignmentId: original.assignmentId,
          instruction: command.payload?.instruction,
        });
      }
      return this.draft(a.inputId, { ...JSON.parse(a.payload), ...command.payload });
    }
    if (command.decision === "reject") {
      this.run("UPDATE pa_actions SET status='rejected' WHERE id=?", id);
      return { actionId: id };
    }
    check(command.decision === "confirm", "请明确确认或拒绝", 400);
    if (original.operation) return confirmTaskAction(this, a, effects);
    const { payload, snapshot, settings } = this.prepare(original, a.mandateId);
    check(a.digest === digest([id, payload, snapshot]), "执行设置变化，请重新预览");
    check(!this.conflict(snapshot), "目录正在使用或需要核对，请在空闲后重新确认");
    const { store, config } = this.host;
    const resume = snapshot.continuation
      ? {
          sessionId: null,
          resumeFromAssignmentId: snapshot.continuation.assignmentId,
          ...sessionScopes(this.host.projects.requireActive(payload.projectId), this.host.requireTool(payload.tool)),
        }
      : undefined;
    const submitted = new Date().toISOString();
    const { taskId, assignmentId } = payload.taskId
      ? store.enqueue(
          payload.taskId,
          payload.tool,
          payload.instruction,
          null,
          resume,
          settings,
          config.timeoutMs,
          undefined,
          undefined,
          { clientSubmittedAt: submitted, automaticPa: !!a.mandateId },
        )
      : store.createTask(
          payload.projectId,
          payload.tool,
          payload.instruction,
          undefined,
          settings,
          config.timeoutMs,
          undefined,
          undefined,
          undefined,
          undefined,
          submitted,
        );
    store.markPaAssignment(assignmentId, id, snapshot);

    this.run("UPDATE pa_actions SET status='accepted',taskId=?,assignmentId=? WHERE id=?", taskId, assignmentId, id);
    return { taskId, assignmentId };
  }
}
