import {
  appendUniqueTasks, mergeOverviewSnapshot, overviewRows, overviewSections, validateOverviewPage,
} from "../../web/src/workspace-overview.js";
import {
  activeSidebarObservation, nextSidebarRequest, stampSidebarTasks,
} from "../../web/src/sidebar-task-order.js";

const sections = overviewSections.map(([section]) => section);
const pageSize = 30;
const localDay = date => [
  date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"),
  String(date.getDate()).padStart(2, "0"),
].join("-");

function equalData(previous, fresh) {
  if (Object.is(previous, fresh)) return true;
  if (previous === null || fresh === null || typeof previous !== "object" || typeof fresh !== "object") return false;
  if (Array.isArray(previous) !== Array.isArray(fresh)) return false;
  const keys = Object.keys(fresh);
  return keys.length === Object.keys(previous).length &&
    keys.every(key => Object.hasOwn(previous, key) && equalData(previous[key], fresh[key]));
}

function sectionOf(item) {
  if (item.state === "needs_check" || item.state === "failed") return "attention";
  if (item.state === "succeeded") return "delivered";
  return "active";
}

function readSnapshot(pages) {
  const first = validateOverviewPage(JSON.parse(pages[0]), sections);
  const snapshot = mergeOverviewSnapshot(undefined, first);
  const observations = new Map();
  function observe(page, keys) {
    const order = nextSidebarRequest();
    for (const section of keys) {
      for (const item of stampSidebarTasks(page.sections[section].items, order)) {
        if (!observations.has(item.taskId)) observations.set(item.taskId, activeSidebarObservation(item));
      }
    }
  }
  observe(first, sections);
  for (const encoded of pages.slice(1)) {
    const page = JSON.parse(encoded);
    const keys = Object.keys(page.sections);
    const section = keys[0];
    validateOverviewPage(page, keys);
    const existing = snapshot.sections[section];
    if (page.snapshotRevision !== snapshot.snapshotRevision || existing.nextCursor !== page.cursor ||
        existing.nextCursor === page.sections[section].nextCursor) {
      throw new Error("Replay pages disagree on revision or cursor");
    }
    observe(page, keys);
    const more = page.sections[section];
    snapshot.sections[section] = {
      ...existing,
      items: appendUniqueTasks(existing.items, more.items),
      nextCursor: more.nextCursor,
      pageCount: existing.pageCount + 1,
    };
  }
  return { snapshot, observations };
}

function wirePages(machine, snapshotAt) {
  const grouped = Object.fromEntries(sections.map(section => [section, []]));
  for (const item of machine.items) grouped[sectionOf(item)].push(item);
  const revision = String(machine.revision);
  const header = {
    workstationUuid: machine.workstation.uuid,
    snapshotAt,
    snapshotRevision: revision,
    queuedCount: 0,
  };
  const cursor = (section, offset) => offset < grouped[section].length
    ? JSON.stringify([revision, section, offset])
    : null;
  const page = (section, offset) => ({
    items: grouped[section].slice(offset, offset + pageSize),
    nextCursor: cursor(section, offset + pageSize),
  });
  return [
    JSON.stringify({
      ...header,
      sections: Object.fromEntries(sections.map(section => [section, page(section, 0)])),
    }),
    ...sections.flatMap(section => {
      const pages = [];
      for (let offset = pageSize; offset < grouped[section].length; offset += pageSize) {
        pages.push(JSON.stringify({
          ...header, cursor: cursor(section, offset),
          sections: { [section]: page(section, offset) },
        }));
      }
      return pages;
    }),
  ];
}

// Two machines intentionally reuse task IDs. Within each machine the fixture
// has unique IDs, and timestamps produce a deterministic interleaved sort.
export function createReplay(n, reuse) {
  if (!Number.isInteger(n) || n < 1) throw new Error("Replay requires a positive row count");
  const workstations = [1, 2].map(number => ({
    key: `machine-${number}`,
    uuid: `workstation-uuid-${number}`,
    name: `工作机 ${number}`,
  }));
  const start = new Date();
  start.setHours(12, 0, 0, 0);
  const initialItems = Array.from({ length: n }, (_, index) => {
    const taskId = `task-${Math.floor(index / 2) + 1}`;
    return {
      machine: index % workstations.length,
      item: {
        taskId,
        assignmentId: `assignment-${index + 1}`,
        objective: `Task ${String(index + 1).padStart(4, "0")}`,
        state: index % 2 === 0 ? "starting" : "running",
        updatedAt: new Date(start.getTime() - index * 60_000).toISOString(),
        projectId: "project", projectName: "Project",
        toolId: "tool", toolName: "Tool",
        canArchive: true, pinned: false, taskRevision: 1,
        details: { tags: ["baseline"], attempt: 1 },
      },
    };
  });

  let machines, date, busy, displayCache, accepted, observations, lastSnapshot;
  let requestOrder;

  function setItem(machine, index, item) {
    machine.items[index] = { ...item, taskRevision: machine.items[index].taskRevision + 1 };
    machine.revision += 1;
  }

  function locate(key) {
    const [machineKey, taskId] = JSON.parse(key);
    const machine = machines.find(entry => entry.workstation.key === machineKey);
    const index = machine?.items.findIndex(item => item.taskId === taskId) ?? -1;
    return index < 0 ? null : { machine, index, item: machine.items[index] };
  }

  function editFirst(edit) {
    const first = lastSnapshot.rows[0];
    if (!first) return;
    const record = locate(first.key);
    if (record) setItem(record.machine, record.index, edit(record.item));
  }

  function toggle(item) {
    return { ...item, state: item.state === "running" ? "starting" : "running" };
  }

  function refresh(olderResponses = []) {
    const timestamp = date.toISOString();
    // All pages are present in the replay on every poll. Keep the wire parsing
    // and production merge/sort path identical for all framework builds.
    const responses = machines.map(machine => ({
      key: machine.workstation.key,
      order: ++requestOrder,
      pages: wirePages(machine, timestamp),
    }));
    for (const response of [...responses, ...olderResponses]) {
      if ((accepted.get(response.key)?.order ?? -1) >= response.order) continue;
      const read = readSnapshot(response.pages);
      accepted.set(response.key, { order: response.order, ...read, response });
    }

    const entries = machines.filter(machine => !machine.offline && !machine.denied).map(machine => ({
      workstation: machine.workstation,
      snapshot: accepted.get(machine.workstation.key).snapshot,
    }));
    const nextCache = new Map();
    // Lifecycle metadata gets its own fresh read sequence even when the
    // immutable presentation object is reused. It must not be taken from
    // the cached presentation object during reconciliation.
    observations = new Map();
    const rows = sections.flatMap(section => overviewRows(section, entries)).map(row => {
      observations.set(row.key, accepted.get(row.workstation.key).observations.get(row.item.taskId));
      const previous = displayCache.get(row.key);
      const item = reuse && previous && equalData(previous.item, row.item) ? previous.item : row.item;
      const staleAt = machines.find(machine => machine.workstation === row.workstation).stale
        ? timestamp : undefined;
      const next = reuse && previous?.item === item && previous.workstation === row.workstation &&
        previous.queuedCount === row.queuedCount && previous.staleAt === staleAt
        ? previous : { ...row, item, staleAt };
      nextCache.set(row.key, next);
      return next;
    });
    displayCache = nextCache;
    // Stable partition: preserve the production ordering within each pin group.
    rows.sort((left, right) => Number(right.item.pinned) - Number(left.item.pinned));
    lastSnapshot = { rows, day: localDay(date), busy, observations, entries };
    return lastSnapshot;
  }

  function next(mode = "none") {
    switch (mode) {
      case "none": break;
      case "one": editFirst(toggle); break;
      case "all":
        for (const machine of machines) {
          machine.items.forEach((item, index) => setItem(machine, index, toggle(item)));
        }
        break;
      case "reorder": editFirst(item => ({
        ...item, state: item.state === "succeeded" ? "running" : "succeeded",
      })); break;
      case "offline": machines[0].offline = true; break;
      case "recover": machines[0].offline = false; machines[0].stale = false; break;
      case "stale": machines[0].stale = true; break;
      case "deny": machines[0].denied = true; break;
      case "allow": machines[0].denied = false; break;
      case "permission": editFirst(item => ({ ...item, canArchive: !item.canArchive })); break;
      case "busy": busy = !busy; break;
      case "nested": editFirst(item => ({
        ...item, details: { tags: ["changed"], attempt: 2 },
      })); break;
      case "delete-field": editFirst(({ details, ...item }) => item); break;
      case "next-day": date.setDate(date.getDate() + 1); break;
      case "next-year": date.setFullYear(date.getFullYear() + 1, 0, 1); break;
      case "out-of-order": {
        const old = [...accepted.values()].map(entry => entry.response);
        editFirst(toggle);
        return refresh(old);
      }
      default: throw new Error(`Unknown replay mode: ${mode}`);
    }
    return refresh();
  }

  function archive(key) {
    const record = locate(key);
    if (!busy && record?.item.canArchive && !record.machine.denied && !record.machine.offline) {
      record.machine.items.splice(record.index, 1);
      record.machine.revision += 1;
    }
    return refresh();
  }

  function pin(key) {
    const record = locate(key);
    if (record && !record.machine.denied && !record.machine.offline) {
      setItem(record.machine, record.index, { ...record.item, pinned: !record.item.pinned });
    }
    return refresh();
  }

  function reset() {
    machines = workstations.map((workstation, index) => ({
      workstation,
      items: structuredClone(initialItems.filter(entry => entry.machine === index).map(entry => entry.item)),
      revision: 1,
      offline: false,
      denied: false,
      stale: false,
    }));
    date = new Date(start);
    busy = false;
    displayCache = new Map();
    accepted = new Map();
    requestOrder = 0;
    return refresh();
  }

  reset();
  return { next, archive, pin, reset };
}
