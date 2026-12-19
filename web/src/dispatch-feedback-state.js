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

function currentElicitation(value) {
  return value && typeof value.requestId === "string" && typeof value.message === "string" &&
    Array.isArray(value.fields) && Number.isFinite(Date.parse(value.expiresAt)) ? value : undefined;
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
  const elicitation = currentElicitation(live.elicitation);
  if (sameAssignment && sameActivity && telemetry === previous.telemetry && !previous.stale && previous.revision === live.revision &&
    previous.stage === live.stage && previous.startedAt === live.startedAt && previous.truncated === live.truncated &&
    previous.stopRequested === live.stopRequested && previous.activitiesTruncated === live.activitiesTruncated &&
    previous.canSteer === live.canSteer &&
    previous.approval?.requestId === approval?.requestId &&
    previous.elicitation?.requestId === elicitation?.requestId &&
    sameParts && (live.parts === undefined || previous.parts !== undefined) &&
    clockDrift < 2000) return previous;

  return {
    ...live,
    approval,
    elicitation,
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
