import { latestSessionTelemetry } from "../../src/session-telemetry.ts";

export const extraOptionLabels = { "fast-mode": "速度档", collaboration_mode: "协作模式" };

const catalogTtlMs = 30_000;
const catalogLimit = 24;

export function createModelCatalogs() {
  const entries = new Map();
  const listeners = new Set();
  let generation = 0;
  const publish = () => { for (const listener of listeners) listener(); };

  function load(api, group, query, background) {
    const current = entries.get(query);
    if (current?.expiresAt > Date.now()) return Promise.resolve(current.data);
    if (current?.pending) {
      if (background || !current.background) return current.pending;
      const startedIn = generation;
      return current.pending.catch(error => {
        if (error.status !== 409 || startedIn !== generation) throw error;
        return load(api, group, query, false);
      });
    }
    const entry = { group, data: current?.data, background };
    const path = `/api/tool-options?${query}${background ? "&prefetch=1" : ""}`;
    function finish(next) {
      if (entries.get(query) !== entry) return;
      entries.delete(query);
      entries.set(query, { group, ...next });
      const completed = [...entries].filter(([, item]) => !item.pending);
      for (const [key] of completed.slice(0, Math.max(0, completed.length - catalogLimit))) entries.delete(key);
      publish();
    }
    entry.pending = api(path).then(data => {
      finish({ data, expiresAt: Date.now() + catalogTtlMs });
      return data;
    }, error => {
      finish({ data: entry.data, error });
      throw error;
    });
    entries.set(query, entry);
    publish();
    return entry.pending;
  }

  return {
    get: query => entries.get(query),
    getGeneration: () => generation,
    getModels(group) {
      let models = null;
      for (const entry of entries.values()) {
        if (entry.group === group && entry.expiresAt > Date.now() && entry.data?.model) models = entry.data.model;
      }
      return models;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() {
      entries.clear();
      generation++;
      publish();
    },
    load,
  };
}

export function savedComposerTelemetry(assignments, toolId, sessionId) {
  if (!sessionId) return null;
  let finishedAt;
  let modelId;
  function* samples() {
    for (let index = assignments.length - 1; index >= 0; index--) {
      const item = assignments[index];
      if (item.toolId !== toolId || item.sessionId !== sessionId || item.cancelledAt || item.canResume === false ||
          (!item.telemetry?.sessionSettings && !item.telemetry?.context && !item.telemetry?.contextInvalidated)) continue;
      if (modelId === undefined) {
        finishedAt = item.finishedAt ?? item.startedAt;
        const settings = item.telemetry.sessionSettings;
        modelId = settings?.source === "ACP" ? settings.modelId ?? null : null;
      }
      yield item.telemetry;
    }
  }
  const telemetry = latestSessionTelemetry(samples());
  return telemetry ? { telemetry, finishedAt, modelId } : null;
}

export function liveComposerTelemetry(store, taskId, assignmentId) {
  const feedback = assignmentId && store.getSnapshot().get(assignmentId);
  return feedback?.taskId === taskId && !feedback?.stale ? feedback?.telemetry ?? null : null;
}
