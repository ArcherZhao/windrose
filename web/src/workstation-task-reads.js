import { reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";
import { liveStates } from "./task-status.js";
import { overviewAccessLost as isWorkstationAccessLost } from "./workspace-overview.js";
import { nextSidebarRequest, stampSidebarTasks } from "./sidebar-task-order.js";
import { uuidPattern } from "./workspace-navigation.jsx";

export function taskDetailPath(id, compact, anchor) {
  const path = `/api/tasks/${encodeURIComponent(id)}`;
  if (!compact) return path;
  const query = new URLSearchParams({ view: "compact" });
  const target = /^(?:assignment|result)-(.+)$/.exec(anchor ?? "")?.[1];
  if (target && uuidPattern.test(target)) query.set("anchorId", target);
  return `${path}?${query}`;
}

export function taskBodyPath(id, assignmentId) {
  return `/api/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ view: "bodies", ids: assignmentId })}`;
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
      setBootstrap({ ...data, tasks: stampSidebarTasks(data.tasks ?? [], order) });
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

export async function readHistoryBody({ api, controller, taskId, task, wakeTaskPoll }, target) {
  let content;
  try {
    const response = await api(taskBodyPath(taskId, target.id), { signal: controller.signal });
    if (response.version && response.version !== task.version && target.state !== "succeeded") {
      wakeTaskPoll.current?.();
      return null;
    }
    const body = response.bodies?.find(item => item.assignmentId === target.id);
    content = body ? { body } : { error: "工作机未返回派发正文。" };
  } catch (error) {
    content = { error: error.message };
  }
  return [target.id, { ...content, taskId, state: target.state, resultId: target.resultId }];
}

export function startTaskUpdates({
  client, acceptedTitle, bootstrap, bootstrapReady, clearMissingTask, clearWorkstationReads, connectionBlocked,
  currentTaskId, feedbackStore, forkRefreshRequest, pendingFeedback, readingAnchor, scrolledTaskId,
  setConnectionError, setNeedsLogin, setTask, setTaskError, taskDetailRevision, taskId, visible, wakeTaskPoll,
  workspaceScroll,
}) {
  const {
    isLoginError, pollWhileVisible, workstation,
  } = client;
  if (!taskId || !bootstrapReady || connectionBlocked || !visible) return;
  let version;
  let resumeRevision;
  let readDetailRevision;
  let active = false;
  let feedback = new Map();
  let streamController;
  let streamRetryTimer;
  let streamRetryDelay = 2000;
  let streamUnavailable = false;
  let announcedRevision;
  let streaming = false;
  let disposed = false;
  const path = `/api/tasks/${encodeURIComponent(taskId)}`;
  const readDetail = read => read(taskDetailPath(taskId, bootstrap?.taskDetailCompact === true, activeAnchor()));
  const pollFast = ({ state }) => liveStates.has(state) || state === "queued";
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
    const viewport = workspaceScroll.current;
    const atBottom = viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 48;
    if (viewport && scrolledTaskId.current === taskId && !atBottom) {
      const top = viewport.getBoundingClientRect().top;
      for (const turn of viewport.querySelectorAll("article[data-assignment]")) {
        const column = turn.closest(".parallel-conversation");
        if (column) {
          const scroller = column.parentElement.getBoundingClientRect();
          const bounds = column.getBoundingClientRect();
          if (bounds.right <= scroller.left || bounds.left >= scroller.right) continue;
        }
        const bounds = turn.getBoundingClientRect();
        if (bounds.bottom <= top) continue;
        readingAnchor.current = { taskId, id: turn.id, offset: bounds.top - top };
        break;
      }
    }
    const pending = pendingFeedback.current;
    pendingFeedback.current = { data, snapshot: pending?.data.taskId === taskId ? pending.snapshot : new Map() };
    publishFeedback(snapshot);
    setTask({ data, forkRefreshRequest });
  }
  async function streamTask() {
    clearTimeout(streamRetryTimer);
    if (disposed || streamUnavailable || bootstrap?.taskEvents !== true ||
        new URLSearchParams(location.search).get("live") === "poll") return;
    if (document.hidden) {
      streamController?.abort();
      streamController = undefined;
      streaming = false;
      return;
    }
    if (streamController) return;
    const controller = new AbortController();
    streamController = controller;
    const connectedAt = Date.now();
    let retryAfter = 0;
    try {
      const { readTaskEventStream } = await import("./task-event-stream.js");
      if (controller.signal.aborted) return;
      await readTaskEventStream(workstation, taskId, { signal: controller.signal, onSnapshot(snapshot) {
        if (controller.signal.aborted || currentTaskId.current !== taskId) return;
        streaming = true;
        const next = reconcileTaskDispatchFeedback(feedback, taskId, snapshot.liveAssignments, snapshot.terminalAssignments);
        const terminals = snapshot.terminalAssignments ?? [];
        publishFeedback(next);
        feedback = terminals.length ? new Map(snapshot.liveAssignments.map(entry => [entry.assignmentId, next.get(entry.assignmentId)])) : next;
        if (snapshot.version !== announcedRevision?.version || snapshot.resumeRevision !== announcedRevision?.resumeRevision) {
          announcedRevision = { version: snapshot.version, resumeRevision: snapshot.resumeRevision };
          if (snapshot.version !== version || snapshot.resumeRevision !== resumeRevision) wakeTaskPoll.current?.();
        }
      } });
    } catch (error) {
      if (!controller.signal.aborted) {
        streamUnavailable = [401, 403, 404, 410, 501].includes(error.status);
        retryAfter = error.retryAfter ?? 0;
      }
    } finally {
      if (streamController === controller) {
        streamController = undefined;
        streaming = false;
        if (!disposed && !controller.signal.aborted) {
          wakeTaskPoll.current?.();
          if (!streamUnavailable && !document.hidden) {
            if (Date.now() - connectedAt >= 35000) streamRetryDelay = 2000;
            const retryDelay = Math.min(2147483647, Math.max(streamRetryDelay, retryAfter - Date.now()));
            streamRetryTimer = setTimeout(streamTask, retryDelay);
            streamRetryDelay = Math.min(30000, streamRetryDelay * 2);
          }
        }
      }
    }
  }
  const stopPolling = pollWhileVisible(async (read, signal) => {
    const detailRevision = taskDetailRevision.current;
    const superseded = () => signal.aborted || currentTaskId.current !== taskId || detailRevision !== taskDetailRevision.current;
    try {
      if (version === undefined || detailRevision !== readDetailRevision) {
        const data = await readDetail(read);
        if (superseded() || document.hidden) return 2500;
        const running = data.assignments.some(item => liveStates.has(item.state));
        feedback = keepRunning(feedback, data.assignments);
        publishDetail(data, feedback);
        version = data.version;
        resumeRevision = data.resumeRevision;
        readDetailRevision = detailRevision;
        setTaskError(null);
        active = data.assignments.some(pollFast);
        if (!running && !streaming) return active ? 2500 : 12000;
      }
      const query = new URLSearchParams();
      const revisions = [];
      const partsRevisions = [];
      const subagentsRevisions = [];
      for (const entry of feedback.values()) {
        revisions.push([entry.assignmentId, entry.revision]);
        if (Number.isSafeInteger(entry.partsRevision) && Array.isArray(entry.parts)) {
          partsRevisions.push([entry.assignmentId, entry.partsRevision]);
        }
        if (Number.isSafeInteger(entry.subagentsRevision) && Array.isArray(entry.subagents)) {
          subagentsRevisions.push([entry.assignmentId, entry.subagentsRevision]);
        }
      }
      if (revisions.length) query.set("liveRevisions", JSON.stringify(Object.fromEntries(revisions)));
      query.set("liveParts", JSON.stringify(Object.fromEntries(partsRevisions)));
      if (subagentsRevisions.length) query.set("liveSubagents", JSON.stringify(Object.fromEntries(subagentsRevisions)));
      const status = await read(`${path}/status?${query}`);
      if (superseded() || document.hidden) return 2500;
      let next = streaming ? feedback : reconcileTaskDispatchFeedback(feedback, taskId, status.liveAssignments);
      if (status.version !== version || status.resumeRevision !== resumeRevision) {
        const data = await readDetail(read);
        if (superseded() || document.hidden) return 2500;
        next = keepRunning(streaming ? feedback : next, data.assignments);
        // Publish the snapshot after the new persisted cards commit, so a terminal result
        // replaces the preview without briefly clearing the active card's body.
        publishDetail(data, next);
        version = data.version;
        resumeRevision = data.resumeRevision;
        active = data.assignments.some(pollFast);
      } else {
        publishFeedback(next);
        const nextAlerts = status.accountAlerts && typeof status.accountAlerts === "object" &&
          Object.keys(status.accountAlerts).length ? status.accountAlerts : undefined;
        const serialized = JSON.stringify(nextAlerts ?? {});
        setTask(current => {
          if (current?.data?.taskId !== taskId) return current;
          if (JSON.stringify(current.data.accountAlerts ?? {}) === serialized) return current;
          return { ...current, data: { ...current.data, accountAlerts: nextAlerts } };
        });
      }
      feedback = next;
      setTaskError(null);
      return streaming ? 12000 : next.size ? 1000 : active ? 2500 : 12000;
    } catch (error) {
      if (superseded()) return;
      if ([...feedback.values()].some(entry => !entry.stale)) {
        feedback = new Map([...feedback].map(([id, entry]) => [id, entry.stale ? entry : { ...entry, stale: true }]));
        publishFeedback(feedback);
      }
      if (isWorkstationAccessLost(error)) {
        clearWorkstationReads();
        if (isLoginError(error)) setNeedsLogin(true);
        else setConnectionError(error);
      } else if (error.status === 404 && error.fromApi && error.errorCode === "TASK_NOT_FOUND") {
        clearMissingTask(taskId, error.message);
        streamController?.abort();
        clearTimeout(streamRetryTimer);
        streamUnavailable = true;
        return;
      } else setTaskError({ taskId, message: error.message });
      return error.status === 404 && (!workstation.targetBinding || error.fromApi) ? undefined : 4500;
    }
  }, wakeTaskPoll);
  document.addEventListener("visibilitychange", streamTask);
  window.addEventListener("online", streamTask);
  void streamTask();
  return () => {
    disposed = true;
    clearTimeout(streamRetryTimer);
    streamController?.abort();
    document.removeEventListener("visibilitychange", streamTask);
    window.removeEventListener("online", streamTask);
    stopPolling();
  };
}
