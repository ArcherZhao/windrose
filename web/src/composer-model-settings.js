import { latestSessionTelemetry } from "../../src/session-telemetry.ts";
import { expectedWorkstationHeader } from "./memory-client.js";

export const extraOptionLabels = { "fast-mode": "速度档", mode: "权限模式", collaboration_mode: "协作模式" };

export function optionAllows(option, value) {
  return option?.choices.some(choice => choice.value === value) ?? false;
}

export function normalizeSpeedChoice(option, value) {
  if (value === "on" && !optionAllows(option, "on") && optionAllows(option, "fast")) return "fast";
  return value;
}

export function fallbackSpeedLabel(value) {
  if (value === "fast" || value === "on") return "快速";
  if (value === "ultrafast") return "极速";
  if (value === "off") return "普通";
  return value;
}

export function unavailableDispatchSettings(settings, catalog, modelEvidence) {
  return {
    model: Boolean(settings.modelId && modelEvidence && !optionAllows(modelEvidence.model, settings.modelId)),
    reasoning: Boolean(settings.reasoningEffort && catalog && !optionAllows(catalog.reasoning, settings.reasoningEffort)),
    extras: catalog ? settings.extras.filter(([id, value]) =>
      !optionAllows(catalog.extras?.find(option => option.id === id), value)).map(([id]) => id) : [],
  };
}

const catalogTtlMs = 30_000;
const catalogLimit = 24;
// The workstation rejects reads beyond its concurrent probe limit. Those reads are retried, not reported.
const busyRetryDelaysMs = [800, 1600, 3200];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function latestCatalogEntry(left, right) {
  if (!left?.data) return right?.data ? right : undefined;
  if (!right?.data) return left;
  const difference = Number.isFinite(left.checkedAt) && Number.isFinite(right.checkedAt)
    ? left.checkedAt - right.checkedAt : 0;
  return (difference || left.order - right.order) >= 0 ? left : right;
}

export function createModelCatalogs() {
  const entries = new Map();
  const listeners = new Set();
  let generation = 0;
  let requestOrder = 0;
  const publish = () => { for (const listener of listeners) listener(); };
  const keyFor = (workstationUuid, query) => JSON.stringify([workstationUuid, query]);

  function load(api, workstationUuid, group, query, { refresh = false, recoverWith } = {}) {
    const key = keyFor(workstationUuid, query);
    const current = entries.get(key);
    if (current?.pending && (!refresh || current.refresh)) return current.pending;
    if (!refresh && current?.expiresAt > Date.now()) return Promise.resolve(current.data);
    const entry = { workstationUuid, group, data: current?.data, checkedAt: current?.checkedAt, order: current?.order,
      expiresAt: current?.expiresAt, refresh };
    const order = ++requestOrder;
    const path = `/api/tool-options?${query}${refresh ? "&refresh=1" : ""}`;
    function finish(next) {
      if (entries.get(key) !== entry) return;
      entries.delete(key);
      entries.set(key, { workstationUuid, group, ...next });
      const completed = [...entries].filter(([, item]) => !item.pending);
      for (const [key] of completed.slice(0, Math.max(0, completed.length - catalogLimit))) entries.delete(key);
      publish();
    }
    const options = workstationUuid ? { headers: { [expectedWorkstationHeader]: workstationUuid } } : undefined;
    async function request(attempt = 0) {
      try {
        return await api(path, options);
      } catch (error) {
        const delay = busyRetryDelaysMs[attempt];
        if (error.errorCode !== "TOOL_OPTIONS_BUSY" || delay === undefined) throw error;
        await wait(delay);
        if (entries.get(key) !== entry) throw error;
        return request(attempt + 1);
      }
    }
    entry.pending = request().then(response => {
      const { catalogCheckedAt, ...settings } = response;
      const data = Object.hasOwn(response, "catalogCheckedAt") ? settings : response;
      const catalog = entry.data && JSON.stringify(entry.data) === JSON.stringify(data) ? entry.data : data;
      const observed = { data: catalog, checkedAt: catalogCheckedAt, order, expiresAt: Date.now() + catalogTtlMs };
      const { data: latestData, checkedAt, order: latestOrder, expiresAt } = latestCatalogEntry(entry, observed);
      finish({ data: latestData, checkedAt, order: latestOrder, expiresAt });
      return latestData;
    }, async error => {
      if (error.errorCode === "WORKSTATION_IDENTITY_CHANGED" && entries.get(key) === entry) {
        for (const [otherKey, other] of entries) {
          if (otherKey !== key && other.workstationUuid === workstationUuid) entries.delete(otherKey);
        }
        finish({ error });
        throw error;
      }
      if (error.status === 422 && recoverWith && entries.get(key) === entry) {
        try {
          await load(api, workstationUuid, group, recoverWith, { refresh: true });
        } catch (recoveryError) {
          if (recoveryError.errorCode === "WORKSTATION_IDENTITY_CHANGED") throw recoveryError;
          // A failed recovery cannot confirm that a model is unavailable.
        }
      }
      finish({ data: entry.data, error, checkedAt: entry.checkedAt, order: entry.order });
      throw error;
    });
    entries.set(key, entry);
    publish();
    return entry.pending;
  }

  return {
    get: (workstationUuid, query) => entries.get(keyFor(workstationUuid, query)),
    getGeneration: () => generation,
    getModelEvidence(workstationUuid, group) {
      let latest;
      for (const entry of entries.values()) {
        if (entry.workstationUuid === workstationUuid && entry.group === group) latest = latestCatalogEntry(latest, entry);
      }
      return latest;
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
