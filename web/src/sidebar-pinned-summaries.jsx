import { useLayoutEffect, useRef, useState } from "react";
import { activeSidebarObservation, compareSidebarObservations, nextSidebarRequest, sidebarObservation } from "./sidebar-task-order.js";
import { uuidPattern } from "./workspace-navigation.jsx";
import { createOverviewReadQueue } from "./workspace-overview.js";

const batchSize = 50;
const refreshDelay = 12000;

function fromOverview(item) {
  return {
    ...item,
    latestAssignmentId: item.assignmentId,
    latestToolId: item.toolId,
    latestState: item.state,
    latestFinishedAt: item.updatedAt,
  };
}

function parseBatch(data, ids) {
  if (!Array.isArray(data?.tasks)) return null;
  const requested = new Set(ids);
  const consume = id => requested.delete(id);
  const tasks = new Map();
  for (const item of data.tasks) {
    if (!item || typeof item.objective !== "string" || typeof item.projectId !== "string" || !consume(item.taskId)) return null;
    tasks.set(item.taskId, item);
  }
  const states = {};
  for (const name of ["archivedTaskIds", "deletedTaskIds"]) {
    const values = data[name] ?? [];
    if (!Array.isArray(values) || !values.every(consume)) return null;
    states[name] = values;
  }
  const revisions = data.taskRevisions;
  if (revisions !== undefined && (!revisions || typeof revisions !== "object" || Array.isArray(revisions) ||
    !Object.entries(revisions).every(([id, revision]) => ids.includes(id) && !requested.has(id) &&
      Number.isSafeInteger(revision) && revision >= 0))) return null;
  for (const [id, entry] of tasks) {
    const revision = revisions?.[id];
    if (revision !== undefined && entry.taskRevision !== undefined && revision !== entry.taskRevision) return null;
  }
  return { tasks, revisions, ...states };
}

function invalidAccess(error) {
  return [401, 403, 404].includes(error.status) ||
    ["TARGET_BINDING_CHANGED", "WORKSTATION_IDENTITY_CHANGED", "ECS_AUTH_REQUIRED"].includes(error.errorCode);
}

function applySidebarResult(job, ids, result, order, lifecycle, onLifecycle) {
  const archived = new Set(result.archivedTaskIds);
  const deleted = new Set(result.deletedTaskIds);
  const facts = [];
  for (const id of ids) {
    const entry = result.tasks.get(id);
    const current = job.tasks.get(id);
    const fact = lifecycle.getFacts(job.uuid)?.get(id);
    if (entry) {
      const observation = sidebarObservation("active", entry.taskRevision ?? result.revisions?.[id], order, entry);
      const compared = compareSidebarObservations(observation, current);
      if (compared < 0 || (fact && compareSidebarObservations(observation, fact) < 0)) continue;
      // A matching auxiliary revision confirms the richer main-list presentation.
      job.tasks.set(id, { ...(compared === 0 ? current : observation), stale: false });
      facts.push([id, observation]);
    } else if (archived.has(id) || deleted.has(id)) {
      const state = deleted.has(id) ? "deleted" : "archived";
      const observation = sidebarObservation(state, result.revisions?.[id], order);
      if (compareSidebarObservations(observation, current) < 0 || (fact && compareSidebarObservations(observation, fact) < 0)) continue;
      job.tasks.delete(id);
      facts.push([id, observation]);
    } else {
      if (current?.revision !== undefined) markStale(job, [id]);
      else if (current && current.order <= order) job.tasks.delete(id);
    }
  }
  if (facts.length) onLifecycle(job.key, job.uuid, facts);
}

function rememberRecent(job, target, pinsChanged, lifecycle, onLifecycle) {
  if (job.snapshot === target.snapshot && !pinsChanged) return false;
  job.snapshot = target.snapshot;
  const recent = new Map();
  for (const item of target.recentTasks ?? []) {
    if (recent.has(item.taskId)) continue;
    recent.set(item.taskId, target.overview ? fromOverview(item) : item);
  }
  const facts = [];
  const lifecycleFacts = lifecycle.getFacts(job.uuid);
  let changed = false;
  for (const [id, entry] of recent) {
    const fact = lifecycleFacts?.get(id);
    const observation = activeSidebarObservation(entry);
    if (fact && compareSidebarObservations(observation, fact) < 0) continue;
    if (fact || job.ids.has(id)) facts.push([id, observation]);
    if (!job.ids.has(id)) continue;
    const cached = job.tasks.get(id);
    const compared = compareSidebarObservations(observation, cached);
    if (compared < 0) continue;
    const stale = compared === 0 ? cached.stale : true;
    if (cached?.entry === entry && cached.stale === stale) continue;
    job.tasks.set(id, { ...observation, stale });
    changed = true;
  }
  if (facts.length) onLifecycle(job.key, job.uuid, facts);
  return changed;
}

function markStale(job, ids) {
  for (const id of ids) {
    const record = job.tasks.get(id);
    if (record && !record.stale) job.tasks.set(id, { ...record, stale: true });
  }
}

function stop(job) {
  clearTimeout(job.timer);
  job.controller?.abort();
}

export function usePinnedTaskSummaries({ targets, taskPins, lifecycle }) {
  const jobs = useRef(new Map());
  const [summaries, setSummaries] = useState(() => new Map());
  const [readQueue] = useState(() => createOverviewReadQueue({ spacing: 0, concurrency: 2 }));
  const lifecycleRef = useRef(lifecycle);
  lifecycleRef.current = lifecycle;

  function publish(job) {
    const snapshot = { uuid: job.uuid, tasks: new Map(job.tasks) };
    setSummaries(previous => new Map(previous).set(job.key, snapshot));
  }

  useLayoutEffect(() => {
    function wake() {
      if (document.hidden) return;
      for (const job of jobs.current.values()) job.wake?.();
    }
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
      for (const job of jobs.current.values()) stop(job);
      jobs.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    const wanted = new Map();
    for (const target of targets) {
      if (!uuidPattern.test(target.uuid)) continue;
      const facts = lifecycle.getFacts(target.uuid);
      const ids = (taskPins.byWorkstation.get(target.key) ?? "").split(",")
        .filter(id => id && facts?.get(id)?.lifecycle !== "deleted").join(",");
      wanted.set(target.key, { ...target, ids });
    }
    const removed = [];
    for (const [key, job] of jobs.current) {
      if (wanted.get(key)?.uuid === job.uuid) continue;
      stop(job);
      jobs.current.delete(key);
      removed.push(key);
    }
    if (removed.length) setSummaries(previous => new Map([...previous].filter(([key]) => !removed.includes(key))));

    for (const target of wanted.values()) {
      const signature = target.ids.split(",").sort().join(",");
      let job = jobs.current.get(target.key);
      if (!job) {
        job = { key: target.key, uuid: target.uuid, tasks: new Map(), paused: Boolean(target.paused),
          lifecycleEvent: target.lifecycleEvent, retryAt: 0 };
        jobs.current.set(target.key, job);
      }
      const pinsChanged = job.signature !== signature;
      if (pinsChanged) {
        job.signature = signature;
        job.ids = new Set(signature ? signature.split(",") : []);
        for (const id of job.tasks.keys()) if (!job.ids.has(id)) job.tasks.delete(id);
      }
      const retryBinding = job.bindingChanged && job.snapshot !== target.snapshot;
      const recentChanged = rememberRecent(job, target, pinsChanged, lifecycle, lifecycle.record);
      const event = target.lifecycleEvent;
      const lifecycleChanged = event !== job.lifecycleEvent && job.ids.has(event?.taskId);
      job.lifecycleEvent = event;
      const pauseChanged = job.paused !== Boolean(target.paused);
      job.paused = Boolean(target.paused);
      if (job.paused) markStale(job, job.ids);
      if (pinsChanged || recentChanged || lifecycleChanged || pauseChanged) publish(job);
      if (!pinsChanged && !lifecycleChanged && !retryBinding && !pauseChanged) continue;

      stop(job);
      job.wake = undefined;
      if (job.paused || !job.ids.size) continue;
      job.bindingChanged = false;
      const controller = new AbortController();
      job.controller = controller;
      const signal = controller.signal;
      const ids = [...job.ids];
      let inFlight = false;
      let wakePending = false;
      function schedule(delay = 0) {
        clearTimeout(job.timer);
        if (signal.aborted || document.hidden) return;
        const wait = Math.max(delay, job.retryAt - Date.now());
        if (wait > 0) job.timer = setTimeout(() => void poll(), wait);
        else void poll();
      }
      async function poll() {
        if (signal.aborted || document.hidden) return;
        inFlight = true;
        try {
          for (let start = 0; start < ids.length; start += batchSize) {
            const batch = ids.slice(start, start + batchSize);
            try {
              const query = new URLSearchParams({ ids: batch.join(",") });
              // Limit auxiliary requests on the shared browser origin, with cooldowns scoped to each target.
              const { data, error, order } = await readQueue(() => {
                const order = nextSidebarRequest();
                return target.read(`/api/tasks/sidebar?${query}`, {
                  headers: { "X-Windrose-Expected-Workstation": job.uuid }, signal,
                }).then(data => ({ data, order }), error => ({ error }));
              }, signal);
              if (signal.aborted) return;
              if (error) throw error;
              if (typeof data?.workstationUuid === "string" && data.workstationUuid !== job.uuid) {
                job.tasks.clear();
                publish(job);
                break;
              }
              const result = data?.workstationUuid === job.uuid && parseBatch(data, batch);
              if (!result) throw new Error("工作机返回了无效的置顶任务摘要。");
              const access = lifecycleRef.current;
              applySidebarResult(job, batch, result, order, access, access.record);
              publish(job);
            } catch (error) {
              if (signal.aborted) return;
              if (invalidAccess(error)) {
                job.tasks.clear();
                publish(job);
                if (error.errorCode === "TARGET_BINDING_CHANGED") {
                  job.bindingChanged = true;
                  controller.abort();
                }
                break;
              }
              if (error.status === 429) {
                job.retryAt = error.retryAfter ?? Date.now() + 4500;
                markStale(job, ids.slice(start));
                publish(job);
                break;
              }
              markStale(job, batch);
              publish(job);
            }
          }
        } finally {
          inFlight = false;
          if (!signal.aborted) schedule(wakePending ? 0 : refreshDelay);
          wakePending = false;
        }
      }
      job.wake = () => {
        if (inFlight) wakePending = true;
        else schedule();
      };
      schedule();
    }
  });

  return summaries;
}
