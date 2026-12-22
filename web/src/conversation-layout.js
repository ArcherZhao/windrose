// One key per tool session; null while the target session is still unconfirmed.
export function sessionKey(item) {
  if (Object.hasOwn(item, "conversationKey")) return item.conversationKey;
  const sessionId = item.sessionId ?? item.targetSessionId;
  return sessionId && !item.sessionTargetUnconfirmed ? JSON.stringify([item.toolId, sessionId]) : null;
}

function interval(entry) {
  const { item } = entry;
  const start = Date.parse(item.startedAt);
  const live = item.state === "starting" || item.state === "running";
  const end = live ? Infinity : Date.parse(item.finishedAt);
  return { entry, start, end, session: sessionKey(item), pending: live || item.state === "queued" };
}

export function conversationGroups(entries) {
  const records = entries.map(interval);
  const parallel = new Map();
  let intervals = [];

  function groupIntervals() {
    let overlap = [];
    let latestEnd = -Infinity;
    function finishOverlap() {
      if (new Set(overlap.map(record => record.session)).size < 2) return;
      for (const record of overlap) parallel.set(record, overlap);
    }
    for (const record of intervals.sort((left, right) => left.start - right.start)) {
      if (record.start >= latestEnd) {
        finishOverlap();
        overlap = [];
        latestEnd = -Infinity;
      }
      overlap.push(record);
      latestEnd = Math.max(latestEnd, record.end);
    }
    finishOverlap();
    intervals = [];
  }

  for (const record of records) {
    const { session, start, end, pending } = record;
    if (session && Number.isFinite(start) && end > start) intervals.push(record);
    else if (!pending) groupIntervals();
  }
  groupIntervals();

  const groups = [];
  const rendered = new Map();
  let previousSession = null;
  for (const record of records) {
    const overlap = parallel.get(record);
    if (overlap) {
      let group = rendered.get(overlap);
      if (!group) {
        group = { id: record.entry.item.assignmentId, columns: new Map() };
        rendered.set(overlap, group);
        groups.push(group);
        previousSession = null;
      }
      const column = group.columns.get(record.session) ?? [];
      column.push(record.entry);
      group.columns.set(record.session, column);
    } else {
      groups.push({ id: record.entry.item.assignmentId, entry: record.entry, session: record.session,
        separator: Boolean(groups.length && record.session !== previousSession && record.session) });
      previousSession = record.session;
    }
  }
  return groups;
}
