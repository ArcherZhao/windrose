import { liveStates } from "./task-status.js";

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

export function pendingTaskApproval(feedbackByAssignment, taskId, assignments, now = performance.now()) {
  let nearest;
  let count = 0;
  for (const { assignmentId, state } of assignments) {
    const feedback = feedbackByAssignment.get(assignmentId);
    if (!liveStates.has(state) || feedback?.taskId !== taskId || feedback.stale || feedback.stopRequested) continue;
    const deadlineFor = expiresAt => feedback.receivedAt + (Date.parse(expiresAt) - Date.parse(feedback.serverTime));
    const detail = feedback.approvals ?? (feedback.approval ? [feedback.approval] : []);
    const pending = detail.length
      ? detail.map(({ expiresAt, requestId }) => ({ count: 1, expiresAt, requestId }))
      : feedback.approvalPending ? [feedback.approvalPending] : [];
    for (const item of pending) {
      const deadline = deadlineFor(item.expiresAt);
      if (!(deadline > now)) continue;
      count += item.count;
      if (!nearest || deadline < nearest.deadline) nearest = { assignmentId, expiresAt: item.expiresAt, deadline,
        ...(item.requestId ? { requestId: item.requestId } : {}),
        ...(item.locator ? { locator: item.locator } : {}) };
    }
  }
  return nearest && { ...nearest, count };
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
    activity?.at === priorActivity?.at;
  const telemetry = reconcileTelemetry(sameAssignment ? previous.telemetry : undefined, live.telemetry);
  const sameParts = live.partsRevision === undefined || live.partsRevision === previous?.partsRevision;
  const approval = currentApproval(live.approval);
  const approvalPending = currentApprovalPending(live.approvalPending);
  const elicitation = currentElicitation(live.elicitation);
  const approvals = Array.isArray(live.approvals) ? live.approvals.map(currentApproval).filter(Boolean) : undefined;
  const elicitations = Array.isArray(live.elicitations) ? live.elicitations.map(currentElicitation).filter(Boolean) : undefined;
  const sameTreeRevision = sameAssignment && Number.isSafeInteger(live.subagentsRevision) &&
    live.subagentsRevision === previous.subagentsRevision;
  const subagents = live.subagents === undefined && sameTreeRevision && Array.isArray(previous.subagents)
    ? previous.subagents : live.subagents;
  // Old servers send full trees. Compare in place without allocating JSON strings.
  const sameTree = equalValue(previous?.subagents, subagents);
  if (sameAssignment && sameActivity && telemetry === previous.telemetry && !previous.stale && previous.revision === live.revision &&
    previous.stage === live.stage && previous.startedAt === live.startedAt && previous.truncated === live.truncated &&
    previous.stopRequested === live.stopRequested && previous.activitiesTruncated === live.activitiesTruncated &&
    previous.canSteer === live.canSteer && previous.acpVersion === live.acpVersion &&
    previous.promptStatus === live.promptStatus && previous.promptState === live.promptState && previous.parentDelivered === live.parentDelivered &&
    previous.backgroundCount === live.backgroundCount && previous.backgroundTimedOut === live.backgroundTimedOut &&
    previous.promptAcceptedAt === live.promptAcceptedAt &&
    equalValue(previous.approval, approval) && equalValue(previous.approvalPending, approvalPending) &&
    previous.elicitation?.requestId === elicitation?.requestId &&
    equalValue(previous.approvals, approvals) && equalValue(previous.elicitations, elicitations) &&
    sameTree && previous.subagentsRevision === live.subagentsRevision &&
    sameParts && (live.parts === undefined || previous.parts !== undefined) &&
    clockDrift < 2000) return previous;

  return {
    ...live,
    approval,
    approvalPending,
    elicitation,
    approvals, elicitations, subagents,
    ...(telemetry ? { telemetry } : {}),
    taskId,
    stale: false,
    preview: live.preview ?? (sameAssignment ? previous.preview : ""),
    parts: live.parts ?? (sameAssignment ? previous.parts : undefined),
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
