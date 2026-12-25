import { reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";
import { liveStates } from "./task-status.js";
import { overviewAccessLost as isWorkstationAccessLost } from "./workspace-overview.js";
import { nextSidebarRequest, stampSidebarTasks } from "./sidebar-task-order.js";
import { readTaskToolIndex } from "./task-tool-index.js";
import { uuidPattern } from "./workspace-navigation.jsx";

export function isMissingTask(error) {
  return error.status === 404 && error.fromApi && error.errorCode === "TASK_NOT_FOUND";
}

export function taskDetailPath(id, compact, anchor) {
  const path = `/api/tasks/${encodeURIComponent(id)}`;
  if (!compact) return path;
  const query = new URLSearchParams({ view: "compact" });
  const target = /^(?:assignment|result)-(.+)$/.exec(anchor ?? "")?.[1];
  if (target && uuidPattern.test(target)) query.set("anchorId", target);
  return `${path}?${query}`;
}

export function taskBodyPath(id, assignmentIds) {
  return `/api/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ view: "bodies", ids: assignmentIds.join(",") })}`;
}

export function activeAnchor() {
  try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
}

export function startBootstrapPolling({
  client, connectionBlocked, overviewActive, overviewAccessLost, setOverviewQueueReady, setBootstrap,
  setConnectionError, setNeedsLogin, followOverviewQueue, visible,
}) {
  const {
    pollWhileVisible, isLoginError,
  } = client;
  setOverviewQueueReady(false);
  if (connectionBlocked || (overviewActive && overviewAccessLost)) return;
  return pollWhileVisible(async (read, signal) => {
    try {
      const order = nextSidebarRequest();
      const data = await read("/api/bootstrap");
      if (signal.aborted) return;
      client.taskStatuses.observe(data.queue?.snapshotAt);
      setBootstrap(previous => ({ ...data, tasks: stampSidebarTasks(data.tasks ?? [], order),
        taskToolIndex: readTaskToolIndex(data.tools, previous?.taskToolIndex) }));
      setConnectionError(null);
      if (followOverviewQueue) setOverviewQueueReady(true);
      if (!visible && !followOverviewQueue) return;
      const active = data.queue.occupants.length > 0 || (data.queue.queuedCount > 0 && !data.queue.needsCheckCount);
      return active ? 3500 : 12000;
    } catch (error) {
      if (signal.aborted) return;
      if (followOverviewQueue) setOverviewQueueReady(false);
      if (isLoginError(error)) setNeedsLogin(true);
      else setConnectionError(error);
      return visible || followOverviewQueue ? 4500 : undefined;
    }
  });
}

export function startTaskUpdates({
  client, acceptedTitle, bootstrap, bootstrapReady, clearMissingTask, clearWorkstationReads, connectionBlocked,
  currentTaskId, feedbackStore, forkRefreshRequest, pendingFeedback, preserveReading,
  setConnectionError, setNeedsLogin, setTask, setTaskError, taskDetailRevision, taskId, visible, wakeTaskPoll,
}) {
  const {
    api, getPollAfter, isLoginError, workstation,
  } = client;
  if (!taskId || !bootstrapReady || connectionBlocked || !visible) return;
  let version;
  let resumeRevision;
  let readDetailRevision;
  let detailLoaded = false;
  let detailInFlight = false;
  let detailQueued = false;
  let detailController;
  let detailRetryTimer;
  let detailRetryPending = false;
  let detailRetryDelay = 2000;
  let feedback = new Map();
  let streamController;
  let streamRetryTimer;
  let streamRetryDelay = 2000;
  let consecutivePatchMismatches = 0;
  let streamUnavailable = false;
  let everConnected = false;
  let announcedRevision;
  let disposed = false;

  function keepRunning(snapshot, assignments) {
    const running = assignments.filter(item => liveStates.has(item.state));
    return new Map(running.flatMap(({ assignmentId }) => {
      const entry = snapshot.get(assignmentId);
      return entry?.taskId === taskId ? [[assignmentId, entry]] : [];
    }));
  }
  function publishFeedback(snapshot) {
    const pending = pendingFeedback.current;
    if (pending?.data.taskId === taskId) {
      for (const [id, entry] of snapshot) {
        if ((pending.snapshot.get(id)?.revision ?? -1) <= entry.revision) pending.snapshot.set(id, entry);
      }
    } else feedbackStore.publish(snapshot, true);
  }
  function publishDetail(data, snapshot) {
    const savedTitle = acceptedTitle.current;
    if (savedTitle?.taskId === data.taskId) {
      if (data.taskRevision < savedTitle.taskRevision) return;
      acceptedTitle.current = null;
    }
    preserveReading();
    const pending = pendingFeedback.current;
    pendingFeedback.current = { data, snapshot: pending?.data.taskId === taskId ? pending.snapshot : new Map() };
    publishFeedback(snapshot);
    setTask({ data, forkRefreshRequest });
  }
  function markFeedbackStale() {
    if ([...feedback.values()].some(entry => !entry.stale)) {
      feedback = new Map([...feedback].map(([id, entry]) => [id, entry.stale ? entry : { ...entry, stale: true }]));
      publishFeedback(feedback);
    }
  }
  function applyAccountAlerts(accountAlerts) {
    const nextAlerts = accountAlerts && typeof accountAlerts === "object" &&
      Object.keys(accountAlerts).length ? accountAlerts : undefined;
    const serialized = JSON.stringify(nextAlerts ?? {});
    setTask(current => {
      if (current?.data?.taskId !== taskId) return current;
      if (JSON.stringify(current.data.accountAlerts ?? {}) === serialized) return current;
      return { ...current, data: { ...current.data, accountAlerts: nextAlerts } };
    });
  }
  function stopStream() {
    clearTimeout(streamRetryTimer);
    streamController?.abort();
    streamController = undefined;
    streamUnavailable = true;
  }
  function handleFatalError(error) {
    if (isWorkstationAccessLost(error)) {
      stopStream();
      clearTimeout(detailRetryTimer);
      clearWorkstationReads();
      if (isLoginError(error)) setNeedsLogin(true);
      else setConnectionError(error);
      return true;
    }
    if (isMissingTask(error)) {
      stopStream();
      clearTimeout(detailRetryTimer);
      clearMissingTask(taskId, error.message);
      return true;
    }
    return false;
  }

  async function loadDetail() {
    if (disposed || document.hidden) return;
    if (detailInFlight) {
      detailQueued = true;
      return;
    }
    clearTimeout(detailRetryTimer);
    detailRetryPending = false;
    const hold = (getPollAfter?.() ?? 0) - Date.now();
    if (hold > 0) {
      detailRetryPending = true;
      detailRetryTimer = setTimeout(() => {
        detailRetryPending = false;
        void loadDetail();
      }, hold);
      return;
    }
    detailInFlight = true;
    detailQueued = false;
    const detailRevision = taskDetailRevision.current;
    const controller = new AbortController();
    detailController = controller;
    const superseded = () => disposed || controller.signal.aborted || currentTaskId.current !== taskId;
    try {
      const data = await api(taskDetailPath(taskId, bootstrap?.taskDetailCompact === true, activeAnchor()), {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      });
      if (superseded() || document.hidden) return;
      feedback = keepRunning(feedback, data.assignments);
      publishDetail(data, feedback);
      version = data.version;
      resumeRevision = data.resumeRevision;
      readDetailRevision = detailRevision;
      detailLoaded = true;
      detailRetryDelay = 2000;
      if (!streamUnavailable) setTaskError(null);
      if (detailRevision !== taskDetailRevision.current ||
          (announcedRevision && (announcedRevision.version !== version || announcedRevision.resumeRevision !== resumeRevision))) {
        detailQueued = true;
      }
    } catch (error) {
      if (superseded()) return;
      if (handleFatalError(error)) return;
      setTaskError({ taskId, message: error.message });
      if (!(error.status === 404 && (!workstation.targetBinding || error.fromApi))) {
        const retryAfter = error.retryAfter ? error.retryAfter - Date.now() : 0;
        const delay = Math.min(2147483647, Math.max(detailRetryDelay, retryAfter));
        detailRetryDelay = Math.min(30000, detailRetryDelay * 2);
        detailRetryPending = true;
        detailRetryTimer = setTimeout(() => {
          detailRetryPending = false;
          void loadDetail();
        }, delay);
      }
    } finally {
      if (detailController === controller) detailController = undefined;
      detailInFlight = false;
      if (detailQueued && !disposed && !document.hidden) {
        detailQueued = false;
        void loadDetail();
      }
    }
  }

  async function streamTask() {
    clearTimeout(streamRetryTimer);
    if (disposed || streamUnavailable) return;
    if (document.hidden) {
      streamController?.abort();
      streamController = undefined;
      return;
    }
    if (streamController) return;
    const controller = new AbortController();
    streamController = controller;
    const connectedAt = Date.now();
    let retryAfter = 0;
    let gotFirstFrame = false;
    let patchMismatch = false;
    const reconnecting = everConnected;
    try {
      const { readTaskEventStream } = await import("./task-event-stream.js");
      if (controller.signal.aborted) return;
      await readTaskEventStream(workstation, taskId, {
        signal: controller.signal,
        onSnapshot(snapshot) {
          if (controller.signal.aborted || currentTaskId.current !== taskId) return;
          const isFirstFrame = !gotFirstFrame;
          gotFirstFrame = true;
          everConnected = true;
          streamRetryDelay = 2000;
          const next = reconcileTaskDispatchFeedback(feedback, taskId, snapshot.liveAssignments, snapshot.terminalAssignments);
          consecutivePatchMismatches = 0;
          const terminals = snapshot.terminalAssignments ?? [];
          publishFeedback(next);
          feedback = terminals.length
            ? new Map(snapshot.liveAssignments.map(entry => [entry.assignmentId, next.get(entry.assignmentId)]))
            : next;
          applyAccountAlerts(snapshot.accountAlerts);
          const versionChanged = snapshot.version !== announcedRevision?.version ||
            snapshot.resumeRevision !== announcedRevision?.resumeRevision;
          if (versionChanged) {
            announcedRevision = { version: snapshot.version, resumeRevision: snapshot.resumeRevision };
          }
          if (isFirstFrame && reconnecting) {
            void loadDetail();
          } else if (versionChanged && version !== undefined &&
              (snapshot.version !== version || snapshot.resumeRevision !== resumeRevision)) {
            void loadDetail();
          }
        },
      });
    } catch (error) {
      if (!controller.signal.aborted && !disposed) {
        if (error?.name === "PartsPatchMismatchError") {
          patchMismatch = true;
          consecutivePatchMismatches += 1;
        } else if (handleFatalError(error)) {
          return;
        } else if (error.status === 404) {
          streamUnavailable = true;
          setTaskError({ taskId, message: "该工作机不支持实时更新，请升级" });
          return;
        } else if ([410, 501].includes(error.status)) {
          streamUnavailable = true;
          setTaskError({ taskId, message: error.message });
          return;
        } else {
          retryAfter = error.retryAfter ?? 0;
          markFeedbackStale();
        }
      }
    } finally {
      if (streamController === controller) {
        streamController = undefined;
        if (!disposed && !controller.signal.aborted) {
          if (!patchMismatch) markFeedbackStale();
          if (!streamUnavailable && !document.hidden) {
            if (patchMismatch && consecutivePatchMismatches === 1) {
              streamRetryTimer = setTimeout(() => void streamTask(), 100);
            } else {
              if (!patchMismatch && Date.now() - connectedAt >= 35000) streamRetryDelay = 2000;
              const retryDelay = Math.min(2147483647, Math.max(streamRetryDelay, retryAfter - Date.now()));
              streamRetryTimer = setTimeout(() => void streamTask(), retryDelay);
              streamRetryDelay = Math.min(30000, streamRetryDelay * 2);
            }
          }
        }
      }
    }
  }

  function wake(options) {
    if (disposed) return;
    if (options?.reconnect) {
      streamUnavailable = false;
      streamRetryDelay = 2000;
      consecutivePatchMismatches = 0;
      detailRetryDelay = 2000;
      clearTimeout(streamRetryTimer);
      streamController?.abort();
      streamController = undefined;
      void streamTask();
    }
    void loadDetail();
  }

  function onVisibilityOrOnline() {
    if (disposed) return;
    void streamTask();
    const versionBehind = Boolean(announcedRevision && version !== undefined &&
      (announcedRevision.version !== version || announcedRevision.resumeRevision !== resumeRevision));
    if (!document.hidden && (!detailLoaded || detailRetryPending || versionBehind || taskDetailRevision.current !== readDetailRevision)) {
      void loadDetail();
    }
  }

  if (wakeTaskPoll) wakeTaskPoll.current = wake;
  document.addEventListener("visibilitychange", onVisibilityOrOnline);
  window.addEventListener("online", onVisibilityOrOnline);
  void loadDetail();
  void streamTask();
  return () => {
    disposed = true;
    clearTimeout(streamRetryTimer);
    clearTimeout(detailRetryTimer);
    streamController?.abort();
    detailController?.abort();
    if (wakeTaskPoll?.current === wake) wakeTaskPoll.current = null;
    document.removeEventListener("visibilitychange", onVisibilityOrOnline);
    window.removeEventListener("online", onVisibilityOrOnline);
  };
}
