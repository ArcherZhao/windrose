const readSequence = Symbol("sidebar task request");
let sequence = 0;

export function nextSidebarRequest() {
  return ++sequence;
}

export function stampSidebarTasks(items, order) {
  return items.map(item => ({ ...item, [readSequence]: order }));
}

export function sidebarObservation(lifecycle, revision, order, entry) {
  return {
    lifecycle,
    revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : undefined,
    order: order ?? 0,
    ...(entry && { entry }),
  };
}

export function activeSidebarObservation(entry) {
  return sidebarObservation("active", entry.taskRevision, entry[readSequence], entry);
}

const lifecycleRank = { active: 0, archived: 1, deleted: 2 };

export function compareSidebarObservations(left, right) {
  if (!right) return 1;
  if (left.lifecycle === "deleted" || right.lifecycle === "deleted") {
    return lifecycleRank[left.lifecycle] - lifecycleRank[right.lifecycle];
  }
  if (left.revision !== undefined || right.revision !== undefined) {
    if (left.revision === undefined) return -1;
    if (right.revision === undefined) return 1;
    return left.revision - right.revision || lifecycleRank[left.lifecycle] - lifecycleRank[right.lifecycle];
  }
  return left.order - right.order || lifecycleRank[left.lifecycle] - lifecycleRank[right.lifecycle];
}

export function mergeSidebarRows(recent, cached, facts) {
  const primary = new Map();
  for (const entry of recent) {
    if (!primary.has(entry.taskId)) primary.set(entry.taskId, activeSidebarObservation(entry));
  }
  const rows = new Map(primary);
  for (const [id, record] of cached ?? []) {
    if (compareSidebarObservations(record, rows.get(id)) > 0) rows.set(id, record);
  }
  for (const [id, record] of rows) {
    const fact = facts?.get(id);
    if (fact && compareSidebarObservations(record, fact) < 0) {
      const authorized = primary.get(id);
      if (fact.lifecycle === "active" && authorized) {
        rows.set(id, { entry: authorized.entry, stale: true, statusPending: true });
      } else {
        rows.delete(id);
      }
    } else {
      rows.set(id, { entry: record.entry, ...(record.stale && { stale: true }) });
    }
  }
  return rows;
}
