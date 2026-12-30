import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Pin from "lucide-react/icons/pin";
import { notifyError } from "./components/ui/toast.jsx";
import { uuidPattern } from "./workspace-navigation.jsx";

const legacyKey = "windrose.sidebar-task-pins";
const pinPrefix = "windrose.sidebar-task-pin.v2.";
const deletedPrefix = "windrose.sidebar-task-deleted.v1.";
const pinIdPattern = /^(.*\.)task-pin\.([a-f0-9-]+)$/;

// One-time conversion of the original single-array format. Its order becomes small ranks, so these pins stay
// below every timestamp-ranked record. The array is removed only after each pin has its own record.
function migrateLegacyPins() {
  try {
    const storage = window.localStorage;
    const value = storage.getItem(legacyKey);
    if (value === null) return;
    let saved;
    try { saved = JSON.parse(value); } catch {}
    const ids = Array.isArray(saved) ? [...new Set(saved.filter(id => typeof id === "string"))] : [];
    // An existing record is newer than the array. A "-" record marks a pin the user already removed.
    ids.forEach((id, index) => {
      if (storage.getItem(pinPrefix + id) === null) storage.setItem(pinPrefix + id, String(ids.length - index));
    });
    storage.removeItem(legacyKey);
    for (const id of ids) if (storage.getItem(pinPrefix + id) === "-") storage.removeItem(pinPrefix + id);
  } catch {
    // The array stays in place, so the next page load tries again.
  }
}

function readSavedPins() {
  try {
    const storage = window.localStorage;
    const pins = new Map();
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(pinPrefix)) continue;
      const id = key.slice(pinPrefix.length);
      const stored = storage.getItem(key);
      if (typeof stored === "string" && /^[1-9]\d*$/.test(stored) && Number.isSafeInteger(Number(stored))) {
        pins.set(id, Number(stored));
      }
    }
    return pins;
  } catch {
    return null;
  }
}

function withDeletedTasks(deleted, uuid, taskIds) {
  const previous = deleted.get(uuid);
  if (taskIds.every(id => previous?.has(id))) return deleted;
  return new Map(deleted).set(uuid, new Set([...(previous ?? []), ...taskIds]));
}

function readDeletedTasks(deleted) {
  const stored = new Map();
  try {
    const storage = window.localStorage;
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (!key?.startsWith(deletedPrefix)) continue;
      const [uuid, taskId, extra] = key.slice(deletedPrefix.length).split(".");
      if (extra === undefined && uuidPattern.test(uuid) && uuidPattern.test(taskId) && storage.getItem(key) === "1") {
        if (!stored.has(uuid)) stored.set(uuid, []);
        stored.get(uuid).push(taskId);
      }
    }
  } catch {}
  for (const [uuid, taskIds] of stored) deleted = withDeletedTasks(deleted, uuid, taskIds);
  return deleted;
}

function applyPinChange(pins, id, rank) {
  if (rank === null) pins.delete(id);
  else pins.set(id, rank);
}

function visiblePins(saved, pending) {
  const pins = new Map(saved);
  for (const [id, rank] of pending) applyPinChange(pins, id, rank);
  return pins;
}

function orderedPinIds(pins) {
  return [...pins].sort(([id, rank], [otherId, otherRank]) => otherRank - rank || id.localeCompare(otherId))
    .map(([id]) => id);
}

function nextPinRank(pins) {
  let rank = Date.now();
  for (const existing of pins.values()) rank = Math.max(rank, existing + 1);
  return rank;
}

function persistPins(unsaved, saved) {
  for (const [id, rank] of unsaved) {
    const key = pinPrefix + id;
    try {
      if (rank === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(rank));
      applyPinChange(saved, id, rank);
      unsaved.delete(id);
    } catch {}
  }
}

function persistDeletionFacts(uuid, known) {
  const persisted = [];
  for (const id of known) {
    try {
      const key = `${deletedPrefix}${uuid}.${id}`;
      if (localStorage.getItem(key) !== "1") localStorage.setItem(key, "1");
      persisted.push(id);
    } catch {}
  }
  return persisted;
}

export function useSidebarTaskPins() {
  const unsaved = useRef(new Map());
  const focusPin = useRef(null);
  const [initialPins] = useState(() => {
    migrateLegacyPins();
    return readSavedPins() ?? new Map();
  });
  const [initialDeleted] = useState(() => readDeletedTasks(new Map()));
  const lastSaved = useRef(initialPins);
  const knownDeleted = useRef(initialDeleted);
  const [{ ids, deletedByUuid }, setState] = useState(() => ({
    ids: orderedPinIds(initialPins), deletedByUuid: initialDeleted,
  }));
  const byWorkstation = useMemo(() => {
    const grouped = new Map();
    for (const id of ids) {
      const match = pinIdPattern.exec(id);
      if (!match || !uuidPattern.test(match[2])) continue;
      const [, workstationKey, taskId] = match;
      if (!grouped.has(workstationKey)) grouped.set(workstationKey, []);
      grouped.get(workstationKey).push(taskId);
    }
    return new Map([...grouped].map(([key, values]) => [key, values.join(",")]));
  }, [ids]);

  const sync = useCallback(() => {
    lastSaved.current = readSavedPins() ?? lastSaved.current;
    // Read deletion facts after the preferences that a confirming tab may have cleaned up.
    const deletedByUuid = readDeletedTasks(knownDeleted.current);
    knownDeleted.current = deletedByUuid;
    const ids = orderedPinIds(visiblePins(lastSaved.current, unsaved.current));
    setState(previous => {
      const samePins = previous.ids.length === ids.length && previous.ids.every((id, index) => id === ids[index]);
      if (samePins && previous.deletedByUuid === deletedByUuid) return previous;
      return { ids: samePins ? previous.ids : ids, deletedByUuid };
    });
  }, []);

  useEffect(() => {
    function onStorage(event) {
      if (event.key !== null && !event.key.startsWith(pinPrefix) && !event.key.startsWith(deletedPrefix)) return;
      try {
        if (event.storageArea === window.localStorage) sync();
      } catch {}
    }
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", sync);
    };
  }, [sync]);

  const persist = useCallback(saved => {
    const next = new Map(saved);
    persistPins(unsaved.current, next);
    lastSaved.current = next;
    sync();
  }, [sync]);

  const removeDeleted = useCallback((workstationKey, taskIds) => {
    const saved = readSavedPins() ?? lastSaved.current;
    const pins = visiblePins(saved, unsaved.current);
    let needsWrite = false;
    for (const taskId of taskIds) {
      const id = `${workstationKey}task-pin.${taskId}`;
      if (!pins.has(id)) continue;
      unsaved.current.set(id, null);
      needsWrite = true;
    }
    if (needsWrite) persist(saved);
  }, [persist]);

  const rememberDeleted = useCallback((uuid, taskIds) => {
    if (!uuidPattern.test(uuid)) return [];
    const known = [...new Set(taskIds.filter(id => uuidPattern.test(id)))];
    if (!known.length) return [];
    knownDeleted.current = withDeletedTasks(knownDeleted.current, uuid, known);
    const persisted = persistDeletionFacts(uuid, known);
    sync();
    return persisted;
  }, [sync]);

  useLayoutEffect(() => {
    if (!focusPin.current) return;
    const target = document.getElementById(focusPin.current)
      ?? document.querySelector("#task-sidebar .task-search input");
    target?.focus();
    focusPin.current = null;
  }, [ids]);

  return useMemo(() => {
    const pinnedIds = new Set(ids);
    const idFor = (key, taskId) => `${key}task-pin.${taskId}`;
    const isPinned = (key, taskId) => pinnedIds.has(idFor(key, taskId));
    function rowState(key, taskId) {
      const pinId = idFor(key, taskId);
      return { pinId, pinned: pinnedIds.has(pinId) };
    }
    function togglePin(key, taskId, event) {
      const { pinId, pinned } = rowState(key, taskId);
      const saved = readSavedPins() ?? lastSaved.current;
      const pins = visiblePins(saved, unsaved.current);
      unsaved.current.set(pinId, pinned ? null : nextPinRank(pins));
      if (event.detail === 0) focusPin.current = event.currentTarget.id === pinId ? pinId : `${pinId}.menu`;
      persist(saved);
      if (unsaved.current.size) notifyError("置顶设置暂存在此页面，刷新后可能丢失。");
    }
    function row(key, taskId) {
      return { ...rowState(key, taskId), onTogglePin: event => togglePin(key, taskId, event) };
    }
    return { ids, row, rowState, isPinned, togglePin, byWorkstation, deletedByUuid, rememberDeleted, removeDeleted };
  }, [ids, byWorkstation, deletedByUuid, rememberDeleted, removeDeleted, persist]);
}

export function PinnedSidebarTasks({ ids, rows }) {
  if (!rows.size) return null;
  return <section className="task-group sidebar-pinned-tasks" aria-label="置顶任务">
    <h2 className="group-heading"><Pin size={13} aria-hidden="true" />置顶任务</h2>
    {ids.map(id => rows.get(id))}
  </section>;
}
