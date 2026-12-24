import React, { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { liveStates, statusNames } from "./task-status.js";
import { taskBodyPath } from "./workstation-task-reads.js";

// A detail replacement can render before the reader has reconciled its old requests.
function useBody(index, item) {
  const { reader, scope, version } = index;
  const id = item?.bodiesLoaded === false ? item.assignmentId : undefined;
  const subscribe = useCallback(listener => id ? reader.subscribe(id, listener) : () => {}, [reader, id]);
  const entry = useSyncExternalStore(subscribe, () => id && reader.get(id));
  if (!entry || entry.scope !== scope || entry.state !== item.state ||
      entry.resultId !== item.result?.resultId || item.state !== "succeeded" && entry.version !== version) return;
  return entry;
}

export function useBodyEntry(index, entry) {
  const cached = useBody(index, entry?.item);
  return useMemo(() => cached?.body
    ? { ...entry, item: { ...entry.item, ...cached.body, bodiesLoaded: true } }
    : entry, [entry, cached]);
}

export function useBodyResult(index, resultId) {
  const result = index.results.get(resultId);
  const item = index.assignmentsById.get(result?.assignmentId)?.item;
  const cached = useBody(index, item);
  return useMemo(() => !result || !cached ? result : {
    ...result, ...cached.body?.result, bodyError: cached.error, deliveryEvidence: cached.body?.deliveryEvidence,
  }, [result, cached]);
}

function LoadedMessage({ index, item, label, render, bodyRead }) {
  const source = useBodyResult(index, item.sourceResultId);
  const reviewSource = useBodyEntry(index, index.assignmentsById.get(item.review?.sourceAssignmentId));
  return render({ item, label, source, reviewSource, bodyRead });
}

export function TaskMessage({ index, entry, render, load, Item }) {
  const { item, label } = entry;
  const cached = useBody(index, item);
  const loaded = useMemo(() => cached?.body ? { ...item, ...cached.body, bodiesLoaded: true } : item, [item, cached]);
  const missing = loaded.bodiesLoaded === false;
  const { error, pending } = cached ?? {};
  const bodyRead = missing && <>
    {error && <p role="status">{error}</p>}
    <button type="button" className="quiet" id={item.result && error ? `result-${item.result.resultId}` : undefined}
      data-result-pending={Boolean(item.result && !error) || undefined}
      disabled={pending} onClick={() => load(item.assignmentId, true)}>
      {label} · {statusNames[item.cancelledAt ? "cancelled" : item.state] ?? item.state} · {pending ? "正在读取正文…" : error ? "重试读取正文" : "读取本轮正文"}
    </button>
  </>;
  if (!missing || liveStates.has(item.state))
    return <Item messageId={`assignment-${item.assignmentId}`}>
      <LoadedMessage index={index} item={loaded} label={label} render={render} bodyRead={bodyRead}/>
    </Item>;
  return <article className="assignment" id={`assignment-${item.assignmentId}`}
    data-assignment={item.assignmentId} data-inline-review={item.review ? "" : undefined} data-body-missing="" data-body-pending={!error || undefined}>
    {bodyRead}
  </article>;
}

// Only predict immediate neighbours. A large recent reply or a slow connection
// makes waiting for a combined payload more expensive than a second request.
function adjacent(projection, id, allow) {
  if (!allow || !id) return [];
  const entries = projection.entriesFor(id);
  const at = entries.findIndex(entry => entry.item.assignmentId === id);
  return [entries[at - 1], entries[at + 1]].flatMap(entry =>
    entry?.item.bodiesLoaded === false ? [entry.item.assignmentId] : []);
}

export function useMessageReads({ index, task, projection, reading, workspaceScroll, visible, api, handleBodyError,
  refresh, workstationContent, composerResultId, evidenceAssignment, feedbackStore }) {
  const { reader, scope, assignmentsById, results, version } = index;
  const { selectedId, visit, position, takenOver } = reading;
  const entries = projection.entriesFor(selectedId);
  const [sources, setSources] = useState(() => new Map());
  const [manual, setManual] = useState(null);
  const active = Boolean(visible && task?.view === "compact");
  const anchorId = position?.id?.slice("assignment-".length);
  const focusOwner = position?.owner?.slice("assignment-".length);
  const target = anchorId && projection.groupFor(anchorId) === projection.groupFor(selectedId) ? anchorId : selectedId;
  const combine = useMemo(() => {
    const connection = navigator.connection;
    return !connection?.saveData && (!connection?.effectiveType || connection.effectiveType === "4g") &&
      task?.assignments.slice(-24).every(item => (item.result?.text?.length ?? 0) < 4096);
  }, [task?.assignments]);

  const prime = useCallback(anchor => {
    if (!active) return;
    const id = anchor.startsWith("result-") ? results.get(anchor.slice(7))?.assignmentId :
      anchor.startsWith("assignment-") ? anchor.slice(11) : undefined;
    if (assignmentsById.get(id)?.item.bodiesLoaded === false && !reader.get(id)?.body)
      reader.prime([id], adjacent(projection, id, combine));
  }, [active, assignmentsById, results, projection, combine, reader]);

  const observeSource = useCallback((ownerId, sourceId) => {
    setSources(previous => new Map(previous).set(ownerId, sourceId));
    return () => setSources(previous => {
      if (previous.get(ownerId) !== sourceId) return previous;
      const next = new Map(previous);
      next.delete(ownerId);
      return next;
    });
  }, []);
  const loadSource = useCallback((id, retry) => {
    if (!id || !active) return;
    if (retry) reader.retry(id);
    setManual(current => {
      const ids = current?.visit === visit ? current.ids : [];
      return ids.includes(id) ? current : { visit, ids: [...ids, id] };
    });
  }, [reader, visit, active]);
  const required = useMemo(() => {
    const ids = [target, focusOwner, selectedId, evidenceAssignment, results.get(composerResultId)?.assignmentId];
    if (manual?.visit === visit) ids.push(...manual.ids);
    for (const { item } of entries) {
      if (liveStates.has(item.state)) ids.push(item.assignmentId);
      if (sources.has(item.assignmentId)) ids.push(sources.get(item.assignmentId));
    }
    return ids.filter(id => id && assignmentsById.get(id)?.item.bodiesLoaded === false);
  }, [entries, target, focusOwner, selectedId, evidenceAssignment, composerResultId, results, manual, visit, sources, assignmentsById]);

  const observed = useRef(null);
  useLayoutEffect(() => () => reader.clear(), [reader]);
  useLayoutEffect(() => {
    reader.configure({ taskId: task?.taskId, scope, version, assignmentsById, active,
      async read(ids, signal) {
        try {
          return await api(taskBodyPath(task.taskId, ids), { signal });
        } catch (error) {
          // Revocation clears the reader and aborts this signal before the
          // batch can schedule a retry or invalidate the current detail.
          if (!signal.aborted) handleBodyError(error);
          throw error;
        }
      },
      refresh, preserve: reading.preserve,
      onArchivedChildren: feedbackStore.reconcileArchivedChildren });
  });
  useLayoutEffect(() => {
    if (!active) {
      observed.current = null;
      return;
    }
    const root = workspaceScroll.current;
    const previous = observed.current;
    const initial = assignmentsById.get(target)?.item.bodiesLoaded === false && !reader.get(target)?.body
      ? adjacent(projection, target, combine) : [];
    // Replacing a detail or expanding a source must not cancel visible reads
    // in the interval before the replacement observer reports its first frame.
    if (previous?.visit === visit && previous.target === target && previous.root === root)
      reader.demand([...required, ...previous.shown], previous.margin);
    else {
      observed.current = null;
      reader.demand(required, initial);
    }
    if (!root) return;

    // Wait for the destination to settle before looking at the viewport. Otherwise
    // the previous scroll offset can start reads at the opposite end of the list.
    let observer, visibleObserver, disposed = false;
    const nearby = new Map();
    function observe() {
      if (disposed || observer) return;
      const card = document.getElementById("assignment-" + target);
      if (!takenOver && card?.hasAttribute("data-body-pending")) return;
      waiting.disconnect();
      function classify(changes) {
        if (disposed) return;
        let changed = !changes.length;
        for (const change of changes) {
          const id = change.target.dataset.assignment;
          if (change.isIntersecting) {
            nearby.set(id, change.target);
            visibleObserver.observe(change.target);
            changed = true;
          } else if (nearby.delete(id)) {
            visibleObserver.unobserve(change.target);
            changed = true;
          }
        }
        if (!changed) return;
        const bounds = root.getBoundingClientRect();
        const shown = [], margin = [];
        for (const [id, element] of nearby) {
          if (!element.isConnected) continue;
          const rect = element.getBoundingClientRect();
          (rect.bottom > bounds.top && rect.top < bounds.bottom ? shown : margin).push(id);
        }
        observed.current = { visit, target, root, shown, margin };
        reader.demand([...required, ...shown], margin);
      }
      // Crossing the real viewport edge need not cross the prefetch boundary.
      // Only the outer observer owns membership. Drain its pending entries
      // before reclassifying so both edges of a scroll share one batch.
      observer = new IntersectionObserver(classify, { root, rootMargin: "64px 0px" });
      visibleObserver = new IntersectionObserver(() => classify(observer.takeRecords()), { root });
      for (const el of root.querySelectorAll("[data-body-missing]")) observer.observe(el);
    }
    const waiting = new MutationObserver(observe);
    waiting.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-body-pending"] });
    observe();
    return () => {
      disposed = true;
      waiting.disconnect();
      observer?.disconnect();
      visibleObserver?.disconnect();
    };
  }, [reader, active, visit, takenOver, target, required, projection, assignmentsById, combine, workstationContent, workspaceScroll]);
  return { prime, observeSource, loadSource };
}

// Delegate only from committed event handlers, never from render.
export function useNavigationHandler(callback) {
  const current = useRef(callback);
  useLayoutEffect(() => { current.current = callback; });
  return useCallback((...args) => current.current(...args), []);
}
