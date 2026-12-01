function reconcileTelemetry(previous, telemetry) {
  if (!previous || !telemetry) return telemetry;
  const { context, sessionSettings } = telemetry;
  const priorContext = previous.context;
  const priorSettings = previous.sessionSettings;
  if (telemetry.contextInvalidated === previous.contextInvalidated &&
      context?.used === priorContext?.used && context?.size === priorContext?.size &&
      sessionSettings?.modelId === priorSettings?.modelId &&
      sessionSettings?.reasoningEffort === priorSettings?.reasoningEffort &&
      sessionSettings?.fastMode === priorSettings?.fastMode && sessionSettings?.source === priorSettings?.source) {
    return previous;
  }
  return telemetry;
}

export function reconcileDispatchFeedback(previous, taskId, live) {
  if (!live) return null;
  const sameAssignment = previous?.taskId === taskId && previous.assignmentId === live.assignmentId;
  const receivedAt = performance.now();
  const elapsedMs = Date.parse(live.serverTime) - Date.parse(live.startedAt);
  const clockDrift = sameAssignment
    ? Math.abs(elapsedMs - (previous.elapsedMs + receivedAt - previous.receivedAt)) : Infinity;
  const activity = live.activity;
  const priorActivity = previous?.activity;
  const sameActivity = activity?.kind === priorActivity?.kind && activity?.status === priorActivity?.status &&
    activity?.at === priorActivity?.at;
  const telemetry = reconcileTelemetry(sameAssignment ? previous.telemetry : undefined, live.telemetry);
  if (sameAssignment && sameActivity && telemetry === previous.telemetry && !previous.stale && previous.revision === live.revision &&
    previous.stage === live.stage && previous.startedAt === live.startedAt && previous.truncated === live.truncated &&
    previous.stopRequested === live.stopRequested &&
    clockDrift < 2000) return previous;

  return {
    ...live,
    ...(telemetry ? { telemetry } : {}),
    taskId,
    stale: false,
    preview: live.preview ?? (sameAssignment ? previous.preview : ""),
    elapsedMs,
    receivedAt,
  };
}

export function reconcileTaskDispatchFeedback(previous, taskId, liveAssignments) {
  return new Map(liveAssignments.map(live => [live.assignmentId,
    reconcileDispatchFeedback(previous.get(live.assignmentId), taskId, live)]));
}
