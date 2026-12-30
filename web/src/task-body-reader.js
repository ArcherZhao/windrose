import { readBodyBatch } from "./task-body-batch.js";

const bodyFields = ["instruction", "instructionParts", "fileReferenceBinding", "error", "result",
  "deliveryEvidence", "processFeedback", "unknownAppendText", "externalHandoff"];

// Compact indexes own routing identities. The reader owns only per-dispatch body snapshots
// and the requests that supply them. A consumer may leave a batch while other consumers keep it alive.
export function createBodyReader() {
  let config;
  let demand = new Map();
  const entries = new Map();
  const prefetchErrors = new Set();
  const inFlight = new Map();
  const listeners = new Map();
  const historyListeners = new Set();
  let historyRevision = 0;

  const itemFor = id => config?.assignmentsById.get(id)?.item;
  function identity(id) {
    const item = itemFor(id);
    if (!item) return;
    return { id, scope: config.scope, taskId: config.taskId, version: config.version,
      state: item.state, resultId: item.result?.resultId };
  }

  function valid(id, value) {
    const current = identity(id);
    return Boolean(current && value && value.scope === current.scope &&
      value.taskId === current.taskId && value.state === current.state &&
      value.resultId === current.resultId && (current.state === "succeeded" || value.version === current.version));
  }

  function get(id) {
    const value = entries.get(id);
    return valid(id, value) ? value : undefined;
  }

  function replace(changes) {
    const changedIds = [];
    let historyChanged = false;
    for (const [id, next] of changes) {
      const previous = entries.get(id);
      if (previous === next) continue;
      if (next) entries.set(id, next);
      else entries.delete(id);
      changedIds.push(id);
      const before = previous?.body?.processFeedback?.subagents;
      const after = next?.body?.processFeedback?.subagents;
      if (before !== after && JSON.stringify(before) !== JSON.stringify(after)) historyChanged = true;
    }
    for (const id of changedIds) for (const notify of listeners.get(id) ?? []) notify();
    if (historyChanged) {
      historyRevision++;
      for (const notify of historyListeners) notify();
    }
  }

  function snapshot(id) {
    return { ...identity(id), pending: true };
  }

  function needsBody(id) {
    return itemFor(id)?.bodiesLoaded === false && !get(id)?.body;
  }

  function owns(batch, target) {
    return inFlight.get(target.id) === batch && valid(target.id, target);
  }

  function stillNeeded(batch, target) {
    return owns(batch, target) && config?.active && demand.has(target.id) && needsBody(target.id);
  }

  function cancelUnused() {
    const batches = new Set(inFlight.values());
    for (const batch of batches) {
      if (!batch.targets.some(target => stillNeeded(batch, target))) {
        batch.controller.abort();
        for (const { id } of batch.targets) if (inFlight.get(id) === batch) inFlight.delete(id);
      } else {
        // Other IDs in the HTTP batch can still be consumed if demand returns before completion.
        for (const target of batch.targets) {
          if (!valid(target.id, target) && inFlight.get(target.id) === batch) inFlight.delete(target.id);
        }
      }
    }
  }

  // Only a new detail or access change can invalidate a cached body. Viewport
  // changes need to retire pending entries from the preceding demand only.
  function reconcilePending(checkIds = []) {
    const changes = new Map();
    for (const id of checkIds) {
      const value = entries.get(id);
      if (!value) continue;
      if (!valid(id, value) || value.pending && (!config?.active || !demand.has(id) || !needsBody(id))) {
        changes.set(id, undefined);
        prefetchErrors.delete(id);
      }
    }
    if (config?.active) for (const [id, required] of demand) {
      if (!needsBody(id)) continue;
      const value = get(id);
      if (!value || required && prefetchErrors.has(id)) {
        prefetchErrors.delete(id);
        changes.set(id, snapshot(id));
      }
    }
    replace(changes);
  }

  function pump(preferred) {
    if (!config?.active) return;
    const candidates = [...demand].filter(([id]) => (!preferred || preferred.has(id)) &&
      needsBody(id) && !get(id)?.error && !inFlight.has(id));
    if (!candidates.length) return;
    // A newly required target can bypass a batch that's still serving another consumer.
    // Neighbors alone wait for that batch so viewport changes can coalesce.
    if (inFlight.size && !candidates.some(([, required]) => required)) return;
    const targets = candidates.slice(0, 24).map(([id, required]) => ({ ...identity(id), required }));
    const controller = new AbortController();
    const batch = { targets, controller };
    for (const { id } of targets) inFlight.set(id, batch);

    const { read, taskId, version } = config;
    void readBodyBatch({
      read, taskId, version, signal: controller.signal,
      refresh: () => { if (targets.some(target => stillNeeded(batch, target))) config.refresh?.(); },
      stillNeeded: target => stillNeeded(batch, target),
    }, targets).then(results => {
      if (controller.signal.aborted) return;
      const returned = new Map(results);
      const changes = new Map();
      for (const target of targets) {
        const { id, required } = target;
        if (!owns(batch, target)) continue;
        const result = returned.get(id);
        if (!stillNeeded(batch, target) || !result) continue;
        if (result.error && !required) {
          // A failed speculative read leaves an explicit visit its normal attempt.
          if (demand.get(id)) continue;
          prefetchErrors.add(id);
        }
        changes.set(id, { ...result, scope: target.scope });
      }
      if ([...changes.values()].some(value => value.body)) config.preserve?.();
      for (const { id } of targets) if (inFlight.get(id) === batch) inFlight.delete(id);
      replace(changes);
      for (const [id, value] of changes) {
        const children = value.body?.processFeedback?.subagents;
        if (children?.length && valid(id, value)) config.onArchivedChildren?.(value.taskId, id, children);
      }
      reconcilePending();
      pump();
    });
  }

  function requests(requiredIds, nearbyIds) {
    const next = new Map();
    for (const id of requiredIds) next.set(id, true);
    for (const id of nearbyIds) if (!next.has(id)) next.set(id, false);
    return next;
  }

  function updateDemand(next, preferred) {
    const previous = demand;
    demand = next;
    cancelUnused();
    reconcilePending(previous.keys());
    pump(preferred);
  }

  function clear() {
    for (const batch of new Set(inFlight.values())) batch.controller.abort();
    inFlight.clear();
    demand.clear();
    prefetchErrors.clear();
    config = undefined;
    replace([...entries.keys()].map(id => [id, undefined]));
  }

  return {
    configure(next) {
      if (config && (config.scope !== next.scope || config.taskId !== next.taskId)) clear();
      const indexChanged = config?.assignmentsById !== next.assignmentsById;
      const activityChanged = config?.active !== next.active;
      const versionChanged = config?.version !== next.version;
      config = next;
      if (!indexChanged && !activityChanged && !versionChanged) return;
      cancelUnused();
      if (next.active && (indexChanged || activityChanged)) {
        const changes = [];
        // A detail response may contain a body that a later compact response omits.
        // Save only body fields so newer routing metadata is always authoritative.
        for (const [id, { item }] of next.assignmentsById) {
          if (item.bodiesLoaded !== true) continue;
          const body = { assignmentId: id };
          for (const field of bodyFields) if (Object.hasOwn(item, field)) body[field] = item[field];
          const previous = get(id);
          if (!previous?.body || JSON.stringify(previous.body) !== JSON.stringify(body)) {
            prefetchErrors.delete(id);
            changes.push([id, { ...identity(id), body }]);
          }
        }
        replace(changes);
      }
      reconcilePending(entries.keys());
    },
    demand(requiredIds, nearbyIds = []) {
      updateDemand(requests(requiredIds, nearbyIds));
    },
    prime(requiredIds, nearbyIds = []) {
      // Navigation runs before the next view commits. Carry its new priorities
      // forward while the current view's consumers are still mounted.
      const next = requests(requiredIds, nearbyIds);
      const preferred = new Set(next.keys());
      for (const [id, required] of demand) if (required || !next.has(id)) next.set(id, required);
      updateDemand(new Map([...next].sort((a, b) => Number(b[1]) - Number(a[1]))), preferred);
    },
    retry(id) {
      if (!config?.active || !needsBody(id) || inFlight.has(id)) return;
      prefetchErrors.delete(id);
      replace([[id, undefined]]);
      const next = new Map([[id, true], ...demand]);
      next.set(id, true);
      updateDemand(next);
    },
    clear,
    get,
    subscribe(id, listener) {
      let set = listeners.get(id);
      if (!set) listeners.set(id, set = new Set());
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size && listeners.get(id) === set) listeners.delete(id);
      };
    },
    subscribeHistory(listener) {
      historyListeners.add(listener);
      return () => historyListeners.delete(listener);
    },
    historyVersion: () => historyRevision,
  };
}
