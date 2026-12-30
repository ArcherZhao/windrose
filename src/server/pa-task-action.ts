import { randomUUID } from "node:crypto";
import { sessionScopes } from "./dispatch-session.ts";
import type { PaDispatch } from "./pa-dispatch.ts";
import { check, digest } from "./storage/pa.ts";
import { text } from "./request-input.ts";
import { RequestError } from "./request-error.ts";

type Row = Record<string, any>;
export type CommittedEffect = (body: Row) => void;
type Receipt = { status: number; body: Row };
export type TaskActionHost = {
  stopAssignment?: (id: string) => Receipt & { afterCommit?: () => void };
  appendAssignment?: (queued: string, running: string, requestId: string) => Receipt;
  notifyTask?: (taskId: string) => void;
};
export function appendKey(id: string) {
  return "pa-append-" + id;
}

function taskAction(pa: PaDispatch, args: Row) {
  const operation = text(args.operation, "操作", 16);
  check(["continue", "append", "cancel", "stop"].includes(operation), "不支持的任务操作", 400);
  const taskId = text(args.taskId, "taskId", 128),
    assignmentId = text(args.assignmentId, "assignmentId", 128);
  const source = pa.get(
    `SELECT a.state,a.tool_id AS tool,substr(a.instruction,1,240) AS sourceInstruction,
   t.project_id AS projectId,coalesce(t.title,substr(t.objective,1,100)) AS taskTitle,
   coalesce(s.session_id,a.execution_session_id) AS sessionId,
   EXISTS(SELECT 1 FROM assignment_reviews WHERE assignment_id=a.id) AS review
   FROM assignments a JOIN tasks t ON t.id=a.task_id LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
   WHERE t.id=? AND a.id=? AND t.lifecycle='active' AND a.settlement_kind IS NOT 'moved_to_append'`,
    taskId,
    assignmentId,
  );
  check(source, "指定的任务或轮次已不可用");
  const { tool, sourceInstruction, projectId, taskTitle, sessionId, state } = source;
  const target = { operation, taskId, assignmentId, tool, sourceInstruction, projectId, taskTitle };
  if (operation === "cancel" || operation === "stop") {
    check(
      operation === "cancel" ? state === "queued" : ["starting", "running", "needs_check"].includes(state),
      operation === "cancel" ? "该轮已离开队列" : "该轮当前不在执行中",
    );
    return target;
  }
  check(
    !source.review && sessionId && (state === "running" || (operation === "continue" && state === "succeeded")),
    "请选择可续接的会话轮次",
  );
  const project = pa.host.projects.requireActive(projectId);
  const scopes = sessionScopes(project, pa.host.requireTool(tool));
  const instruction = text(args.instruction, "指令");
  if (operation === "append") check(!instruction.trimStart().startsWith("/"), "立即追加仅支持普通文字");
  return { ...target, sessionId, scope: scopes.scope, instruction };
}

export function draftTaskAction(pa: PaDispatch, inputId: string, args: Row) {
  check(
    Object.keys(args).every((k) => ["operation", "taskId", "assignmentId", "instruction"].includes(k)),
    "只能指定任务和目标轮次",
    400,
  );
  const payload = taskAction(pa, args);
  const id = randomUUID();
  const hash = digest([id, payload]);
  pa.run(
    "INSERT INTO pa_actions(id,inputId,payload,snapshot,digest,status) VALUES(?,?,?,'{}',?,'pending')",
    id,
    inputId,
    JSON.stringify(payload),
    hash,
  );
  return { actionId: id, digest: hash };
}

// The entry reserved for append must remain an ordinary manual queue entry.
// Never put its ID (or a manual stop target) into pa_actions.assignmentId.
export function confirmTaskAction(pa: PaDispatch, a: Row, effects: CommittedEffect[]) {
  const payload = JSON.parse(a.payload);
  check(digest([a.id, taskAction(pa, payload)]) === a.digest, "操作目标已变化，请重新核对");
  const { operation, taskId, assignmentId, instruction, tool } = payload;
  const { store, config } = pa.host;
  const result: Row = { operation, taskId, assignmentId };
  if (operation === "cancel") store.cancelQueued(assignmentId);
  else if (operation === "stop") {
    check(pa.host.stopAssignment, "停止执行暂不可用");
    const receipt = pa.host.stopAssignment(assignmentId);
    if (receipt.afterCommit) effects.push(receipt.afterCommit);
  } else {
    const project = pa.host.projects.requireActive(store.writableTask(taskId).projectId);
    const scopes = sessionScopes(project, pa.host.requireTool(tool));
    const queued = store.enqueue(
      taskId,
      tool,
      instruction,
      null,
      { sessionId: null, resumeFromAssignmentId: assignmentId, ...scopes },
      undefined,
      config.timeoutMs,
      undefined,
      undefined,
      { clientSubmittedAt: new Date().toISOString() },
    );
    result.assignmentId = queued.assignmentId;
    if (operation === "append") {
      result.runningAssignmentId = assignmentId;
      effects.push((body) => {
        try {
          check(pa.host.appendAssignment, "工具暂不支持追加");
          const receipt = pa.host.appendAssignment(queued.assignmentId, assignmentId, appendKey(a.id));
          body.outcome = receipt.body.outcome;
        } catch (error) {
          body.warning =
            (error instanceof RequestError ? error.message : "追加未完成") + "，指令已排队，请在任务中核对。";
        }
      });
    }
  }
  pa.run(
    "UPDATE pa_actions SET status='accepted',taskId=?,snapshot=? WHERE id=?",
    taskId,
    JSON.stringify(result),
    a.id,
  );
  return result;
}

export function taskActionReceipt(pa: PaDispatch, id: string, body: Row) {
  if (body.operation !== "append") return body;
  const receipt = pa.host.store.receipt("owner", appendKey(id));
  const outcome = receipt?.body.outcome ?? body.outcome;
  const warning =
    outcome === "rejected"
      ? "追加被拒，指令保留在队列中。"
      : outcome === "unknown"
        ? "追加结果未知，请核对当前轮次。"
        : outcome
          ? undefined
          : (body.warning ?? "未确认追加，指令已排队，请在任务中核对。");
  return { ...body, outcome, warning };
}
