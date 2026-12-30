import { liveStates } from "./task-status.js";
import { feedbackOperation, feedbackRequests, operationDeadline, childWorkEnded, operationNeedsCheck } from "./dispatch-feedback-operations.js";

const stageLabels = {
  starting: "启动工具",
  creating_session: "准备新会话",
  resuming_session: "恢复会话",
  running: "执行中",
  finishing: "正在收尾",
};

export function dispatchStageLabel(feedback) {
  if (feedback.stopRequested) return "正在停止";
  if (feedback.backgroundTimedOut) return "后台等待超时，正在停止";
  if (feedback.parentDelivered) {
    if (feedback.backgroundCount > 0) return `父答复已交付 · ${feedback.backgroundCount} 项后台工作运行中`;
    const childActive = feedback.subagents?.some(child => !isFollowup(child) && (child.state === "running" || child.state === "requires_action"));
    return childActive ? "父答复已交付 · 子 Agent 仍在运行" : "父答复已交付 · 等待工具收尾";
  }
  if (feedback.acpVersion === 2 && feedback.stage === "running") {
    if (feedback.promptState === "requires_action") return "等待操作";
    if (feedback.promptState === "running") return "执行中";
    if (feedback.promptState === "unknown") return "运行状态未知";
    if (feedback.promptStatus === "rejected") return "正在收尾";
    if (feedback.promptStatus === "inserted") return "等待执行";
    return "等待插入确认";
  }
  return stageLabels[feedback.stage] ?? "执行中";
}

// How Windrose stopped the background work a delivered dispatch waited for. A normal finish has no line.
export function backgroundOutcomeText(background) {
  if (background?.outcome === "stopped") return "已手动停止后台工作";
  if (background?.outcome !== "timeout") return null;
  const ms = background.limitMs;
  if (!Number.isSafeInteger(ms) || ms < 1) return "后台工作等待超出上限，已停止";
  const limit = ms % 60_000 === 0 ? `${ms / 60_000} 分钟` : `${Math.ceil(ms / 1000)} 秒`;
  return `后台工作等待超过 ${limit}，已停止`;
}

// A follow-up is the root session's own turn after delivery, so it has no separate session.
export const isFollowup = child => typeof child.sessionId === "string" && child.sessionId === child.parentId;

function reconcileTelemetry(previous, telemetry) {
  if (!previous || !telemetry) return telemetry;
  const { context, sessionSettings } = telemetry;
  const priorContext = previous.context;
  const priorSettings = previous.sessionSettings;
  if (telemetry.contextInvalidated === previous.contextInvalidated &&
      context?.used === priorContext?.used && context?.size === priorContext?.size &&
      sessionSettings?.modelId === priorSettings?.modelId &&
      sessionSettings?.reasoningEffort === priorSettings?.reasoningEffort &&
      sessionSettings?.fastMode === priorSettings?.fastMode &&
      sessionSettings?.mode === priorSettings?.mode && sessionSettings?.source === priorSettings?.source) {
    return previous;
  }
  return telemetry;
}

function currentApproval(value) {
  if (!value || typeof value.requestId !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return;
  const hasCommand = typeof value.command === "string" && typeof value.cwd === "string";
  const hasOptions = Array.isArray(value.options) && value.options.length > 0;
  return hasCommand || hasOptions ? value : undefined;
}

function currentApprovalPending(value) {
  if (!value || !Number.isSafeInteger(value.count) || value.count < 1 ||
    typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return;
  return { count: value.count, expiresAt: value.expiresAt,
    ...(typeof value.locator === "string" ? { locator: value.locator } : {}) };
}

function hasTimedRequests(value) {
  return value.approval || value.approvalPending || value.approvals?.length ||
    value.elicitation || value.elicitations?.length;
}

export function hasPendingTaskFeedback(value) {
  return Boolean(value && (hasTimedRequests(value) || value.subagents?.some(child =>
    child.cancelUnconfirmed && !childWorkEnded(child) || child.parentNotification === "unknown")));
}

// Only deadline, request and control changes can affect the task reminder.
export function samePendingTaskFeedback(previous, next) {
  return previous === next || Boolean(previous && next &&
    previous.taskId === next.taskId && previous.stale === next.stale && previous.stopRequested === next.stopRequested &&
    (!hasTimedRequests(next) || next.receivedAt - previous.receivedAt === Date.parse(next.serverTime) - Date.parse(previous.serverTime)) &&
    equalValue(previous.approval, next.approval) && equalValue(previous.approvalPending, next.approvalPending) &&
    equalValue(previous.approvals, next.approvals) && equalValue(previous.elicitation, next.elicitation) &&
    equalValue(previous.elicitations, next.elicitations) && equalValue(previous.subagents, next.subagents));
}

const taskActionIndexes = new WeakMap();

// Assignments are an immutable detail snapshot. Keep their original turn order
// and membership when feedback or operation deadlines change independently.
export function taskActionIndex(assignments) {
  let index = taskActionIndexes.get(assignments);
  if (!index) {
    const actionable = [];
    const turnNumbers = new Map();
    assignments.forEach((item, turn) => {
      turnNumbers.set(item.assignmentId, turn + 1);
      const state = item.state;
      if (liveStates.has(state) || state === "needs_check") actionable.push(item);
    });
    index = { actionable, turnNumbers };
    taskActionIndexes.set(assignments, index);
  }
  return index;
}

// Complete details take precedence over summaries, and expired locators are never reused.
export function pendingTaskActions(feedbackByAssignment, taskId, assignments, operations = new Map(),
  { now = performance.now(), summaryOnly = false, active = true } = {}) {
  const { actionable, turnNumbers } = taskActionIndex(assignments);
  const actions = [];
  for (const { assignmentId, state } of actionable) {
    const feedback = feedbackByAssignment.get(assignmentId);
    if (state === "needs_check") actions.push({ assignmentId, kind: "needs_check", count: 1 });
    if (!liveStates.has(state) || feedback?.taskId !== taskId) continue;
    const checking = !active || feedback.stale || feedback.stopRequested;
    const details = summaryOnly ? [] : feedbackRequests(feedback, "approval");
    const approvals = details.length ? details.map(item => ({ ...item, count: 1 })) :
      feedback.approvalPending ? [feedback.approvalPending] : [];
    const requests = [...approvals.map(item => ({ ...item, kind: "approval" })),
      ...feedbackRequests(feedback, "elicitation").map(item => ({ ...item, kind: "elicitation", count: 1 }))];
    for (const item of requests) {
      const deadline = operationDeadline(feedback, item);
      if (!(deadline > now)) continue;
      const { generation } = feedbackOperation(feedback, item.kind, item);
      actions.push({ assignmentId, kind: checking ? "needs_check" : item.kind,
        requestId: item.requestId, childKey: item.childKey, generation, childTitle: item.childTitle, count: item.count,
        deadline, expiresAt: item.expiresAt, locator: item.locator, originalKind: item.kind });
    }
    for (const child of feedback.subagents ?? []) {
      const addControl = originalKind => actions.push({ assignmentId, kind: "needs_check", originalKind,
        childKey: child.childKey, generation: child.generation, childTitle: child.title, count: 1 });
      if (child.cancelUnconfirmed && !childWorkEnded(child)) addControl("cancel");
      if (child.parentNotification === "unknown") addControl("notify");
    }
  }
  for (const entry of operations.values()) {
    if (entry.taskId !== taskId || entry.deadline <= now || !operationNeedsCheck(entry)) continue;
    // Uncertain operations can still refer to a terminal dispatch.
    if (!turnNumbers.has(entry.assignmentId)) continue;
    const index = actions.findIndex(item => item.assignmentId === entry.assignmentId &&
      item.originalKind === entry.kind && item.requestId === entry.requestId &&
      item.childKey === entry.childKey && item.generation === entry.generation);
    if (index >= 0) actions[index] = { ...actions[index], kind: "needs_check", originalKind: entry.kind };
    else actions.push({ assignmentId: entry.assignmentId, kind: "needs_check", count: 1,
      requestId: entry.requestId, childKey: entry.childKey, generation: entry.generation, originalKind: entry.kind });
  }
  if (actions.length < 2) return actions;
  return actions.sort((a, b) => (a.deadline ?? Infinity) - (b.deadline ?? Infinity) ||
    turnNumbers.get(a.assignmentId) - turnNumbers.get(b.assignmentId));
}

export function approvalLinkState(link, taskId, workstationUuid, assignments) {
  if (!link) return { status: "none" };
  if (link.invalid || link.taskId !== taskId ||
      (link.workstationUuid && workstationUuid && link.workstationUuid !== workstationUuid)) return { status: "invalid" };
  if ((link.workstationUuid && !workstationUuid) || !assignments) return { status: "loading" };
  const assignment = assignments.find(item => item.assignmentId === link.assignmentId);
  if (!assignment || !liveStates.has(assignment.state)) return { status: "ended" };
  return { status: "selected", assignmentId: link.assignmentId, requestId: link.requestId };
}

function currentElicitation(value) {
  return value && typeof value.requestId === "string" && typeof value.message === "string" &&
    Array.isArray(value.fields) && Number.isFinite(Date.parse(value.expiresAt)) ? value : undefined;
}

function equalValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalValue(left[key], right[key]));
}

export class PartsPatchMismatchError extends Error {
  constructor(assignmentId, expected, received) {
    super(`派发 ${assignmentId} 的片段补丁基准不匹配（期望 ${expected}，收到 ${received}）`);
    this.name = "PartsPatchMismatchError";
  }
}

function applyPartsPatch(previous, sameAssignment, live) {
  const { partsPatch } = live;
  if (live.parts !== undefined) return live.parts;
  if (partsPatch !== undefined) {
    if (!sameAssignment || !Array.isArray(previous.parts) || previous.partsRevision !== partsPatch.base) {
      throw new PartsPatchMismatchError(live.assignmentId, sameAssignment ? previous?.partsRevision : undefined, partsPatch.base);
    }
    const next = previous.parts.slice(0, partsPatch.length);
    for (const { index, part } of partsPatch.upserts) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= partsPatch.length) {
        throw new PartsPatchMismatchError(live.assignmentId, previous.partsRevision, partsPatch.base);
      }
      next[index] = part;
    }
    next.length = partsPatch.length;
    for (let i = 0; i < next.length; i++) {
      if (next[i] === undefined) {
        throw new PartsPatchMismatchError(live.assignmentId, previous.partsRevision, partsPatch.base);
      }
    }
    return next;
  }
  if (sameAssignment) {
    if (live.partsRevision !== undefined && previous.partsRevision !== undefined &&
        live.partsRevision !== previous.partsRevision) {
      throw new PartsPatchMismatchError(live.assignmentId, previous.partsRevision, live.partsRevision);
    }
    return previous.parts;
  }
  return undefined;
}

export function reconcileDispatchFeedback(previous, taskId, live) {
  if (!live) return null;
  const sameAssignment = previous?.taskId === taskId && previous.assignmentId === live.assignmentId;
  if (sameAssignment && previous.revision > live.revision) return previous;
  const receivedAt = performance.now();
  const elapsedMs = Date.parse(live.serverTime) - Date.parse(live.startedAt);
  const clockDrift = sameAssignment
    ? Math.abs(elapsedMs - (previous.elapsedMs + receivedAt - previous.receivedAt)) : Infinity;
  const activity = live.activity;
  const priorActivity = previous?.activity;
  const sameActivity = activity?.kind === priorActivity?.kind && activity?.status === priorActivity?.status &&
    activity?.at === priorActivity?.at && activity?.title === priorActivity?.title;
  const telemetry = reconcileTelemetry(sameAssignment ? previous.telemetry : undefined, live.telemetry);
  const parts = applyPartsPatch(previous, sameAssignment, live);
  const sameParts = live.partsPatch === undefined &&
    (live.partsRevision === undefined || live.partsRevision === previous?.partsRevision);
  const approval = currentApproval(live.approval);
  const approvalPending = currentApprovalPending(live.approvalPending);
  const elicitation = currentElicitation(live.elicitation);
  const approvals = Array.isArray(live.approvals) ? live.approvals.map(currentApproval).filter(Boolean) : undefined;
  const elicitations = Array.isArray(live.elicitations) ? live.elicitations.map(currentElicitation).filter(Boolean) : undefined;
  // Expiry is a local monotonic deadline derived from the workstation clock.
  // Even a small calibration can expire or extend a pending request. The
  // coarser elapsed-time tolerance is safe only when there are no deadlines.
  const hasDeadline = approval || approvalPending || elicitation || approvals?.length || elicitations?.length;
  const sameDeadlineClock = !hasDeadline || sameAssignment &&
    receivedAt - previous.receivedAt === Date.parse(live.serverTime) - Date.parse(previous.serverTime);
  const sameTreeRevision = sameAssignment && Number.isSafeInteger(live.subagentsRevision) &&
    live.subagentsRevision === previous.subagentsRevision;
  const subagents = live.subagents === undefined && sameTreeRevision && Array.isArray(previous.subagents)
    ? previous.subagents : live.subagents;
  // A new revision or a fresh stream carries the full tree. Compare in place without allocating JSON strings.
  const sameTree = equalValue(previous?.subagents, subagents);
  if (sameAssignment && sameActivity && telemetry === previous.telemetry && !previous.stale && previous.revision === live.revision &&
    previous.stage === live.stage && previous.startedAt === live.startedAt && previous.truncated === live.truncated &&
    previous.stopRequested === live.stopRequested && previous.activitiesTruncated === live.activitiesTruncated &&
    previous.steersTruncated === live.steersTruncated &&
    previous.canSteer === live.canSteer && previous.steerSupported === live.steerSupported && previous.acpVersion === live.acpVersion &&
    previous.promptStatus === live.promptStatus && previous.promptState === live.promptState && previous.parentDelivered === live.parentDelivered &&
    previous.backgroundCount === live.backgroundCount && previous.backgroundTimedOut === live.backgroundTimedOut &&
    previous.promptAcceptedAt === live.promptAcceptedAt &&
    equalValue(previous.approval, approval) && equalValue(previous.approvalPending, approvalPending) &&
    equalValue(previous.elicitation, elicitation) &&
    equalValue(previous.approvals, approvals) && equalValue(previous.elicitations, elicitations) &&
    sameTree && previous.subagentsRevision === live.subagentsRevision &&
    sameParts && (live.parts === undefined || previous.parts !== undefined) &&
    sameDeadlineClock && clockDrift < 2000) return previous;

  const { partsPatch: _partsPatch, ...rest } = live;
  return {
    ...rest,
    approval,
    approvalPending,
    elicitation,
    approvals, elicitations, subagents,
    ...(telemetry ? { telemetry } : {}),
    taskId,
    stale: false,
    parts,
    elapsedMs,
    receivedAt,
  };
}

export function reconcileTaskDispatchFeedback(previous, taskId, liveAssignments, terminalAssignments = []) {
  const next = new Map();
  for (const live of [...liveAssignments, ...terminalAssignments]) {
    next.set(live.assignmentId, reconcileDispatchFeedback(next.get(live.assignmentId) ?? previous.get(live.assignmentId), taskId, live));
  }
  return next;
}
