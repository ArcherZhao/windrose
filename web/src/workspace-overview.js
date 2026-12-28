export const overviewSections = [
  ["attention", "需要我处理", "没有需要处理的任务"],
  ["active", "执行中", "没有执行中的任务"],
  ["delivered", "最近交付", "最近没有交付"],
];

export const overviewStatusNames = {
  needs_check: "待核对",
  failed: "失败",
  starting: "正在启动",
  running: "执行中",
  queued: "排队中",
  succeeded: "已交付",
  interrupted: "已中断",
  cancelled: "已取消",
};

export function queuedSessionBlocker(item) {
  if (item.state !== "queued") return null;
  const hasTarget = target => typeof target === "string" && target.length > 0;
  const needsCheck = hasTarget(item.blockerTaskId) && hasTarget(item.blockerAssignmentId);
  const occupant = needsCheck
    ? { taskId: item.blockerTaskId, assignmentId: item.blockerAssignmentId, state: "needs_check" }
    : item.activeSessionOccupant;
  if (!hasTarget(occupant?.taskId) || !hasTarget(occupant.assignmentId) ||
      (!needsCheck && occupant.state !== "starting" && occupant.state !== "running")) return null;
  const { taskId, assignmentId, state } = occupant;
  const background = !needsCheck && occupant.backgroundWaiting === true;
  return {
    taskId, assignmentId, state,
    reason: background ? "等待同一会话 · 上一条派发的后台工作运行中" : `等待同一会话 · 占用派发${overviewStatusNames[state]}`,
    action: needsCheck ? "查看阻塞此派发的待核对记录" : background ? "查看并停止后台工作" : "查看占用派发",
    anchor: `assignment-${assignmentId}`,
  };
}

const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

export function appendUniqueTasks(items, more) {
  const byTask = new Map(items.map(item => [item.taskId, item]));
  for (const item of more) {
    if (!byTask.has(item.taskId)) byTask.set(item.taskId, item);
  }
  return [...byTask.values()];
}

export function mergeOverviewSnapshot(previous, fresh) {
  const unchanged = typeof fresh.snapshotRevision === "string" && fresh.snapshotRevision === previous?.snapshotRevision &&
    fresh.workstationUuid === previous.workstationUuid;
  const sections = Object.fromEntries(overviewSections.map(([key]) => {
    const first = fresh.sections[key];
    const existing = previous?.sections[key];
    return [key, unchanged && existing?.firstCursor === first.nextCursor && existing.pageCount > 1
      ? existing : { ...first, firstCursor: first.nextCursor, pageCount: 1 }];
  }));
  return { ...fresh, sections };
}

// Overview responses are JSON, with a local Symbol for sidebar request ordering.
// Compare only the immutable JSON fields. Keep the original snapshots for observations.
function equalOverviewDisplayItem(previous, fresh) {
  if (Object.is(previous, fresh)) return true;
  if (!previous || !fresh || typeof previous !== "object" || typeof fresh !== "object" ||
      Array.isArray(previous) !== Array.isArray(fresh)) return false;
  const keys = Object.keys(fresh);
  return keys.length === Object.keys(previous).length &&
    keys.every(key => Object.hasOwn(previous, key) && equalOverviewDisplayItem(previous[key], fresh[key]));
}

export function reuseOverviewDisplaySnapshot(previous, fresh) {
  const prior = previous?.workstationUuid === fresh.workstationUuid ? previous : undefined;
  const byTask = new Map();
  if (prior) {
    for (const [section] of overviewSections) {
      for (const item of prior.sections[section].items) {
        if (!byTask.has(item.taskId)) byTask.set(item.taskId, item);
      }
    }
  }
  // The sidebar resolves ordering on raw entries before looking up their display objects.
  const displayByEntry = new Map();
  const sections = Object.fromEntries(overviewSections.map(([key]) => {
    const page = fresh.sections[key];
    const items = page.items.map(item => {
      // Retained continuation pages still contain the exact immutable raw entries.
      let display = prior?.displayByEntry.get(item);
      if (!display) {
        const cached = byTask.get(item.taskId);
        display = cached && equalOverviewDisplayItem(cached, item) ? cached : Object.fromEntries(Object.entries(item));
      }
      displayByEntry.set(item, display);
      return display;
    });
    return [key, { ...page, items }];
  }));
  return { ...fresh, sections, displayByEntry };
}

export async function readOverviewPages(fresh, previous, depths, readPage) {
  const snapshot = mergeOverviewSnapshot(previous, fresh);
  const errors = new Map();
  for (const [key, depth] of depths) {
    let page = snapshot.sections[key];
    while (page.nextCursor && page.pageCount < depth) {
      try {
        const data = validateOverviewPage(await readPage(key, page.nextCursor), [key]);
        if (snapshot.snapshotRevision && data.snapshotRevision !== snapshot.snapshotRevision) {
          throw new Error("总览记录有更新，将重新加载此分组。");
        }
        const more = data.sections[key];
        if (more.nextCursor === page.nextCursor) throw new Error("工作机返回了重复的总览分页游标。");
        page = { ...page, items: appendUniqueTasks(page.items, more.items), nextCursor: more.nextCursor,
          pageCount: page.pageCount + 1 };
        snapshot.sections[key] = page;
      } catch (error) {
        if (error.status === 429 || overviewAccessLost(error) || error.name === "AbortError") throw error;
        errors.set(key, error);
        break;
      }
    }
  }
  return { snapshot, errors };
}

export function overviewRows(section, entries) {
  const seen = new Set();
  const rows = [];
  const higher = overviewSections.slice(0, overviewSections.findIndex(([key]) => key === section));
  for (const { workstation, snapshot } of entries) {
    const excluded = new Set(higher.flatMap(([key]) => snapshot.sections[key].items.map(item => item.taskId)));
    for (const item of snapshot.sections[section].items) {
      const key = JSON.stringify([workstation.key, item.taskId]);
      if (seen.has(key) || excluded.has(item.taskId)) continue;
      seen.add(key);
      rows.push({ key, workstation, item, queuedCount: snapshot.queuedCount });
    }
  }
  const rank = state => Number(["failed", "queued"].includes(state));
  return rows.sort((a, b) => rank(a.item.state) - rank(b.item.state)
    || (a.item.state === "queued" && b.item.state === "queued"
      ? compare(a.item.queuePosition ?? Infinity, b.item.queuePosition ?? Infinity) : 0)
    || compare(b.item.updatedAt, a.item.updatedAt)
    || compare(a.key, b.key));
}

export function mergedSearchPage(entries, pages) {
  const rows = entries.flatMap(({ workstation, snapshot }) =>
    (pages.get(workstation.key)?.items ?? []).map(item => ({
      key: JSON.stringify([workstation.key, item.taskId]),
      workstation, snapshot, item,
    }))).sort((a, b) => compare(b.item.createdAt, a.item.createdAt)
      || compare(b.item.taskId, a.item.taskId)
      || compare(a.workstation.key, b.workstation.key));
  const frontiers = new Map();
  for (const { workstation } of entries) {
    const page = pages.get(workstation.key);
    if (page?.nextCursor && !page.error) frontiers.set(workstation.key, page.items.at(-1)?.taskId);
  }
  // A workstation's next page could insert newer rows below its last loaded task.
  // Keep already fetched rows behind that frontier buffered until that page is read.
  const boundary = rows.findIndex(({ workstation, item }) => frontiers.get(workstation.key) === item.taskId);
  return boundary < 0 ? { rows, nextKey: null }
    : { rows: rows.slice(0, boundary + 1), nextKey: rows[boundary].workstation.key };
}

export function searchHitAnchor(hit) {
  if (!hit || hit.kind === "title") return "";
  if (hit.kind === "result" && hit.resultId) return `#result-${hit.resultId}`;
  return hit.assignmentId ? `#assignment-${hit.assignmentId}` : "";
}

export function overviewAccessLost(error) {
  return [401, 403].includes(error.status)
    || ["TARGET_BINDING_CHANGED", "ECS_AUTH_REQUIRED"].includes(error.errorCode);
}

export function validateOverview(data) {
  validateOverviewPage(data, overviewSections.map(([key]) => key));
  if (!Array.isArray(data.tasks)) throw new Error("工作机未返回有效的任务总览。");
  return data;
}

export function validateOverviewPage(data, sections) {
  if (!data || typeof data.snapshotAt !== "string" || !Number.isSafeInteger(data.queuedCount)
    || sections.some(key => !Array.isArray(data.sections?.[key]?.items)
      || (data.sections[key].nextCursor !== null && typeof data.sections[key].nextCursor !== "string"))) {
    throw new Error("工作机未返回有效的任务总览。");
  }
  return data;
}

// The public entrance shares one rate limiter across all workstations.
export function createOverviewReadQueue({ spacing = 400, concurrency = 4 } = {}) {
  let pending = [];
  let lastStart = -Infinity;
  let working = 0;
  let timer;
  let retryAt = -Infinity;

  function pump() {
    clearTimeout(timer);
    while (pending.length && working < concurrency) {
      const wait = Math.max(lastStart + spacing, retryAt) - Date.now();
      if (wait > 0) {
        timer = setTimeout(pump, wait);
        return;
      }
      const job = pending.shift();
      job.signal?.removeEventListener("abort", job.cancel);
      if (job.signal?.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      working += 1;
      lastStart = Date.now();
      void Promise.resolve().then(job.run).then(job.resolve, error => {
        if (error.status === 429) retryAt = Math.max(retryAt,
          Number.isFinite(error.retryAfter) ? error.retryAfter : Date.now() + 4500);
        job.reject(error);
      }).finally(() => {
        working -= 1;
        pump();
      });
    }
  }

  return (run, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const job = { run, signal, resolve, reject, cancel };
    function cancel() {
      pending = pending.filter(item => item !== job);
      reject(signal.reason);
      pump();
    }
    signal?.addEventListener("abort", cancel, { once: true });
    pending.push(job);
    pump();
  });
}

// The history reader accepts one request per workstation. Coalesce stale requests
// from the same view while preserving queued work from other views.
export function createHistoryRequestQueue() {
  const workers = new Map();
  return (workstation, view, run) => new Promise((resolve, reject) => {
    const job = { run, resolve, reject };
    const worker = workers.get(workstation);
    if (worker) {
      worker.waiting.get(view)?.resolve(undefined);
      worker.waiting.set(view, job);
      return;
    }
    const waiting = new Map();
    workers.set(workstation, { waiting });
    async function pump() {
      let current = job;
      while (current) {
        try {
          current.resolve(await current.run());
        } catch (error) {
          current.reject(error);
        }
        const next = waiting.entries().next().value;
        if (!next) break;
        const [nextView, nextJob] = next;
        waiting.delete(nextView);
        current = nextJob;
      }
      workers.delete(workstation);
    }
    void pump();
  });
}
