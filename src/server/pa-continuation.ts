import { sessionScopes } from "./dispatch-session.ts";
import { paContinuationRewound, paContinuationUnverified, type PaContinuation } from "./pa-execution.ts";
import { assignmentStatus } from "./pa-results.ts";
import type { RegisteredProject } from "./project-management.ts";
import type { Tool } from "./service-config.ts";
import { check, digest, type PaRecords } from "./storage/pa.ts";
import type { Store } from "./store.ts";

export function recordPaSessionRewind(store: Store, assignmentId: string, actionId: string) {
  const result = store.memoryWriteDatabase().prepare(
    "UPDATE pa_actions SET sessionRewound=1 WHERE id=? AND assignmentId=?",
  ).run(actionId, assignmentId);
  if (result.changes !== 1) throw new Error("无法保存原会话回退记录");
}

/** A locally created PA session can be resumed using its last settled local
 * assignment, even when ACP offers no externally verifiable end position. */
export function readPaContinuation(records: PaRecords, store: Store,
  mandate: { id: string; scope: string }, project: RegisteredProject, tool: Tool,
  taskId: string, assignmentId: string, self = ""): PaContinuation {
  const scopes = sessionScopes(project, tool);
  const source = records.get(`
    SELECT a.rowid AS ordinal,a.state,s.session_id AS sessionId,s.scope AS sessionScope,r.id AS resultId
    FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId AND g.active=1 AND g.recipient=?
    JOIN tasks t ON t.id=l.taskId AND t.lifecycle='active' AND t.project_id=?
    JOIN assignments a ON a.id=l.assignmentId AND a.task_id=t.id AND a.tool_id=?
    JOIN assignment_sessions s ON s.assignment_id=a.id
    JOIN results r ON r.assignment_id=a.id
    WHERE l.mandateId=? AND l.scope=? AND l.taskId=? AND l.assignmentId=?
      AND a.state='succeeded' AND s.session_id IS NOT NULL AND s.session_id<>''
      AND NOT EXISTS (SELECT 1 FROM assignment_reviews review WHERE review.assignment_id=a.id)
  `, records.recipient, project.id, tool.id, mandate.id, mandate.scope, taskId, assignmentId);
  check(source && [scopes.scope, ...scopes.previousScopes].includes(source.sessionScope), paContinuationUnverified);
  const status = assignmentStatus(records, assignmentId);
  check(status?.sessionReleased && status.background !== "unknown" && status.background !== "pending",
    "原派发后台尚未核对，请先确认实际停止后再续聊");
  // Establish that this is the original PA-created session of this mandate.
  // A manual A2 can become the next source after explicit association, but
  // merely attaching a manual session to a task cannot establish ownership.
  check(store.hasLocallyStartedSession(taskId, tool.id, source.sessionId, assignmentId, scopes) &&
    records.get(`
      SELECT 1 FROM pa_actions p JOIN assignments a ON a.id=p.assignmentId AND a.task_id=p.taskId
      JOIN assignment_sessions s ON s.assignment_id=a.id
      WHERE p.mandateId=? AND p.taskId=? AND a.pa_action_id=p.id AND a.tool_id=?
        AND a.state='succeeded' AND a.rowid<=? AND s.session_id=? AND s.requested_session_id IS NULL
        AND s.scope IN (SELECT value FROM json_each(?))
    `, mandate.id, taskId, tool.id, source.ordinal, source.sessionId, JSON.stringify([scopes.scope, ...scopes.previousScopes])),
    "只能续聊本委托创建的 PA 专用会话");

  const expectedTaskVersion = store.resumeVersion(taskId);
  if (!self) {
    check(store.recentResumeMatches(taskId, expectedTaskVersion, tool.id, assignmentId, () => scopes),
      paContinuationUnverified);
  } else {
    const claimed = records.get(`
      SELECT a.state,a.prompt_sent_at,a.prompt_accepted_at,a.execution_session_id,s.requested_session_id,
        s.resume_from_assignment_id,s.fork_from_assignment_id,s.scope
      FROM assignments a JOIN assignment_sessions s ON s.assignment_id=a.id
      WHERE a.id=? AND a.task_id=? AND a.tool_id=?
    `, self, taskId, tool.id);
    check(claimed && ["queued", "starting", "running"].includes(claimed.state) &&
      !claimed.prompt_sent_at && !claimed.prompt_accepted_at && !claimed.fork_from_assignment_id &&
      claimed.requested_session_id === source.sessionId && claimed.resume_from_assignment_id === assignmentId &&
      claimed.scope === scopes.scope && (!claimed.execution_session_id || claimed.execution_session_id === source.sessionId),
      paContinuationUnverified);
  }
  // The scheduler serializes native session IDs per tool, even across projects
  // and scope migrations. Detect all known writers, plus newer ordinary rounds
  // of the same task, with the exact source assignment as the history boundary.
  const history = records.all(`
    SELECT a.id,a.rowid AS ordinal,a.task_id,a.state,a.started_at,a.cancelled_at,
      a.prompt_sent_at,a.prompt_accepted_at,a.prompt_session_id,a.execution_session_id,
      s.session_id,s.requested_session_id,s.resume_from_assignment_id,s.scope,f.branch_session_id,
      r.id AS resultId,m.failure_stage,c.prompt_attempted,
      EXISTS (SELECT 1 FROM pa_actions p WHERE p.assignmentId=a.id AND p.sessionRewound=1) AS knownRewind
    FROM assignments a LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
    LEFT JOIN session_forks f ON f.source_assignment_id=s.fork_from_assignment_id
    LEFT JOIN results r ON r.assignment_id=a.id LEFT JOIN assignment_metrics m ON m.assignment_id=a.id
    LEFT JOIN assignment_execution_checkpoints c ON c.assignment_id=a.id
    WHERE a.id<>? AND (
      (a.task_id=? AND a.rowid>=? AND NOT EXISTS (SELECT 1 FROM assignment_reviews review WHERE review.assignment_id=a.id)) OR
      (a.tool_id=? AND (s.session_id=? OR s.requested_session_id=? OR a.execution_session_id=? OR f.branch_session_id=?)))
    ORDER BY a.rowid
  `, self, taskId, source.ordinal, tool.id, source.sessionId, source.sessionId, source.sessionId, source.sessionId);
  for (const row of history) {
    if (row.ordinal >= source.ordinal) check(!row.knownRewind, paContinuationRewound);
    if (row.id === assignmentId) continue;
    check(!["queued", "starting", "running", "needs_check"].includes(row.state),
      "同一会话已有未结算派发，请先核对后再续聊");
    if (row.ordinal <= source.ordinal) continue;
    const beforePrompt = !row.resultId && !row.prompt_sent_at && !row.prompt_accepted_at && !row.prompt_session_id &&
      !row.prompt_attempted && (
        (row.state === "interrupted" && !row.started_at && !!row.cancelled_at) ||
        (row.state === "failed" && ["starting", "creating_session", "resuming_session", "configuring_session"].includes(row.failure_stage))
      );
    check(beforePrompt, "已有更新轮次或可能改变会话的派发，请核对并纳入最新一轮");
  }
  return {
    taskId, assignmentId, resultId: source.resultId, sessionId: source.sessionId,
    sessionScope: source.sessionScope, expectedTaskVersion, historyVersion: digest(history),
  };
}

export function assertPaContinuation(records: PaRecords, store: Store,
  mandate: { id: string; scope: string }, project: RegisteredProject, tool: Tool,
  frozen: PaContinuation, self?: string) {
  const current = readPaContinuation(records, store, mandate, project, tool, frozen.taskId, frozen.assignmentId, self);
  // Our own queue insertion and execution bookkeeping can advance the task
  // version. From admission onward, compare the actual session history instead.
  check(JSON.stringify({ ...current, expectedTaskVersion: self ? frozen.expectedTaskVersion : current.expectedTaskVersion }) ===
    JSON.stringify(frozen), paContinuationUnverified);
}
