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
  if (sameAssignment && sameActivity && !previous.stale && previous.revision === live.revision &&
    previous.stage === live.stage && previous.startedAt === live.startedAt && previous.truncated === live.truncated &&
    previous.stopRequested === live.stopRequested &&
    clockDrift < 2000) return previous;

  return {
    ...live,
    taskId,
    stale: false,
    preview: live.preview ?? (sameAssignment ? previous.preview : ""),
    elapsedMs,
    receivedAt,
  };
}
