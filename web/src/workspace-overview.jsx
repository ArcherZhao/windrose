import { dispatchTargets } from "./dispatch-targets.js";
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Plus from "lucide-react/icons/plus";
import Search from "lucide-react/icons/search";
import { dateRange } from "./task-history.jsx";
import {
  appendUniqueTasks, createOverviewReadQueue, mergedSearchPage, readOverviewPages,
  overviewAccessLost, overviewRows, overviewSections, overviewStatusNames, queuedSessionBlocker, searchHitAnchor, validateOverview, reuseOverviewDisplaySnapshot,
} from "./workspace-overview.js";
import { TaskListRow } from "./task-list-row.jsx";
import { overviewRowMenu } from "./overview-sidebar.jsx";
import { nextSidebarRequest, stampSidebarTasks } from "./sidebar-task-order.js";
import { taskDisplayTitle } from "./workspace-navigation.jsx";
import "./workspace-overview.css";

const allSections = overviewSections.map(([key]) => key);
const pageSize = 20;
const hitNames = { title: "任务标题", objective: "任务目标", instruction: "派发指令", result: "交付结果", error: "派发错误" };
const requestTimeout = 15000;
const narrowOverview = window.matchMedia("(max-width: 760px)");

function subscribeToOverviewWidth(onChange) {
  narrowOverview.addEventListener("change", onChange);
  return () => narrowOverview.removeEventListener("change", onChange);
}

function isNarrowOverview() {
  return narrowOverview.matches;
}

function errorMessage(error) {
  if (error.errorCode === "TARGET_BINDING_CHANGED") return "目标工作机连接已变更，请检查工作机配置。";
  if (error.errorCode === "ECS_AUTH_REQUIRED") return "远端认证失败，请检查本机 ECS 连接配置。";
  if (error.status === 401) return "认证失败，请重新登录或检查工作机配置。";
  if (error.status === 403) return "当前入口无权访问此工作机。";
  if (error.status === 429) return "工作机请求繁忙，请稍后重试。";
  if (error.status === 404) return "当前工作机还不支持这项功能。";
  if (error.name === "TimeoutError") return "等待工作机响应超时。";
  if (error instanceof TypeError || [502, 503, 504].includes(error.status)) return "工作机暂不可达。";
  return error.message || "工作机请求失败。";
}

// Formatters are shared: building one per row is costly on large lists.
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "medium" });
const clockFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "numeric", day: "numeric" });
const yearDayFormat = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" });

function timeLabel(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? fullFormat.format(date) : "";
}

// Rows show a compact time; the full timestamp stays in the title tooltip.
function shortTime(value, currentDay) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date(currentDay + "T00:00:00");
  const clock = clockFormat.format(date);
  if (date.toDateString() === now.toDateString()) return clock;
  const day = (date.getFullYear() === now.getFullYear() ? dayFormat : yearDayFormat).format(date);
  return `${day} ${clock}`;
}

function RowTime({ value, currentDay }) {
  return <time dateTime={value} title={timeLabel(value)}>{shortTime(value, currentDay)}</time>;
}

function overviewDay() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

function subscribeOverviewDay(notify) {
  let timer;
  function sync() {
    clearTimeout(timer);
    notify();
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    timer = setTimeout(sync, Math.max(1, midnight.getTime() - Date.now()));
  }
  sync();
  document.addEventListener("visibilitychange", sync);
  window.addEventListener("focus", sync);
  window.addEventListener("pageshow", sync);
  return () => {
    clearTimeout(timer);
    document.removeEventListener("visibilitychange", sync);
    window.removeEventListener("focus", sync);
    window.removeEventListener("pageshow", sync);
  };
}

const nextSteps = {
  needs_check: "工作机尚未确认旧执行已停止。",
  failed: "派发失败 · 打开任务查看错误后重试",
  interrupted: "执行中断 · 打开任务继续或改派",
};

function StatusIcon({ state }) {
  return <span className="overview-task-icon" aria-hidden="true">
    <span className={`task-status-dot ${state ?? ""}`} />
  </span>;
}

function unreadable(error, previous) {
  const accessLost = overviewAccessLost(error);
  const snapshot = accessLost ? undefined : previous?.snapshot;
  const needsLogin = error.status === 401 && !["TARGET_BINDING_CHANGED", "ECS_AUTH_REQUIRED"].includes(error.errorCode);
  return { state: error.status === 429 ? "busy" : "offline", accessLost, needsLogin, message: errorMessage(error), snapshot,
    displaySnapshot: snapshot ? previous.displaySnapshot : undefined };
}

function readable(record) {
  return Boolean(record?.snapshot && record.state !== "offline");
}

function lifecycleRevision(revisions, key, snapshot) {
  const uuid = snapshot?.workstationUuid ?? "";
  return `${uuid}:${revisions.get(uuid) ?? 0}:${revisions.get(key) ?? 0}`;
}

function createOverviewPoller({
  active, controller, latest, refreshes, observed, depths, readQueue, needsRefresh, update, setErrors, setPaging,
}) {
  return async function poll(key, worker) {
    if (controller.signal.aborted || document.hidden || worker.inFlight) return;
    const workstation = latest.current.find(item => item.key === key);
    if (!workstation) return;
    worker.inFlight = true;
    worker.wake = false;
    const startedWith = refreshes.current;
    const previous = observed.current.get(key)?.snapshot;
    const requested = [...worker.requests];
    const wanted = new Map(active ? depths.current.get(key) : undefined);
    let delay = 12000;
    const read = path => readQueue(async () => {
      if (document.hidden || needsRefresh(key, previous, startedWith)) {
        throw new DOMException("总览读取已过时", "AbortError");
      }
      const order = nextSidebarRequest();
      const data = await workstation.request(path, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeout)]),
      });
      if (!data?.sections) return data;
      const sections = Object.fromEntries(Object.entries(data.sections).map(([section, page]) => [
        section, Array.isArray(page?.items) ? { ...page, items: stampSidebarTasks(page.items, order) } : page,
      ]));
      return { ...data, sections, ...(Array.isArray(data.tasks) && { tasks: stampSidebarTasks(data.tasks, order) }) };
    }, controller.signal);
    try {
      const observedAt = performance.now();
      const first = validateOverview(await read("/api/overview"));
      if (needsRefresh(key, first, startedWith)) {
        worker.wake = true;
        return;
      }
      const { snapshot, errors } = await readOverviewPages(first, previous, wanted,
        (section, cursor) => read("/api/overview?" + new URLSearchParams({ section, cursor })));
      if (controller.signal.aborted) return;
      if (needsRefresh(key, snapshot, startedWith)) {
        worker.wake = true;
        return;
      }
      update(key, existing => ({ state: "online", snapshot, observedAt,
        displaySnapshot: reuseOverviewDisplaySnapshot(existing?.displaySnapshot, snapshot) }));
      if (active) {
        setErrors(key, workstation.name, errors, wanted.keys());
        if (snapshot.queuedCount || snapshot.sections.active.items.length) delay = 4500;
      }
    } catch (error) {
      if (!controller.signal.aborted && !needsRefresh(key, previous, startedWith) && error.name !== "AbortError") {
        update(key, existing => unreadable(error, existing));
        if (error.status === 429) {
          delay = Math.max(4500, (error.retryAfter ?? 0) - Date.now());
          setErrors(key, workstation.name, new Map(requested.map(section => [section, error])), requested);
        }
      }
    } finally {
      worker.inFlight = false;
      if (!controller.signal.aborted) {
        for (const section of requested) worker.requests.delete(section);
        if (requested.length) setPaging(current => {
          const next = { ...current };
          for (const section of requested) next[section] -= 1;
          return next;
        });
        if (!document.hidden) {
          worker.timer = setTimeout(() => void poll(key, worker), worker.wake ? 0 : delay);
        }
      }
    }
  };
}

function useSnapshots({ workstations, active, chooserActive, overviewRefreshes, lifecycleRevisions, readQueue }) {
  const [status, setStatus] = useState(new Map());
  const [paging, setPaging] = useState({});
  const [pageErrors, setPageErrors] = useState({});
  const workers = useRef(new Map());
  const observed = useRef(status);
  const depths = useRef(new Map());
  const latest = useRef(workstations);
  const machineKeys = JSON.stringify(workstations.map(entry => entry.key));
  const refreshes = useRef({ overviewRefreshes, lifecycleRevisions });
  const appliedRefreshes = useRef({ overviewRefreshes, lifecycleRevisions });
  useLayoutEffect(() => {
    latest.current = workstations;
    refreshes.current = { overviewRefreshes, lifecycleRevisions };
  }, [workstations, overviewRefreshes, lifecycleRevisions]);

  function needsRefresh(key, snapshot, previous) {
    const current = refreshes.current;
    return current.overviewRefreshes.get(key) !== previous.overviewRefreshes.get(key) ||
      lifecycleRevision(current.lifecycleRevisions, key, snapshot) !== lifecycleRevision(previous.lifecycleRevisions, key, snapshot);
  }

  function update(key, apply) {
    observed.current = new Map(observed.current).set(key, apply(observed.current.get(key)));
    setStatus(observed.current);
  }

  useEffect(() => {
    if (!active && !chooserActive) return;
    const controller = new AbortController();
    const perMachine = new Map(latest.current.map(workstation => [
      workstation.key, { timer: null, inFlight: false, wake: false, requests: new Set() },
    ]));
    workers.current = perMachine;
    appliedRefreshes.current = refreshes.current;
    setPaging({});
    setPageErrors({});
    depths.current = new Map([...depths.current].filter(([key]) => perMachine.has(key)));
    observed.current = new Map([...observed.current].filter(([key]) => perMachine.has(key)));
    setStatus(observed.current);

    function setErrors(key, name, errors, sections) {
      setPageErrors(current => {
        const next = { ...current };
        for (const section of sections) {
          const remaining = (current[section] ?? []).filter(item => item.key !== key);
          const error = errors.get(section);
          next[section] = error ? [...remaining, { key, name, error }] : remaining;
        }
        return next;
      });
    }

    const poll = createOverviewPoller({
      active, controller, latest, refreshes, observed, depths, readQueue, needsRefresh, update, setErrors, setPaging,
    });

    function wake(key, worker) {
      clearTimeout(worker.timer);
      if (document.hidden) return;
      if (worker.inFlight) worker.wake = true;
      else void poll(key, worker);
    }

    function wakeAll() {
      for (const [key, worker] of perMachine) wake(key, worker);
    }
    for (const [key, worker] of perMachine) {
      worker.wakeNow = () => wake(key, worker);
    }
    document.addEventListener("visibilitychange", wakeAll);
    window.addEventListener("online", wakeAll);
    wakeAll();
    return () => {
      controller.abort();
      for (const worker of perMachine.values()) clearTimeout(worker.timer);
      document.removeEventListener("visibilitychange", wakeAll);
      window.removeEventListener("online", wakeAll);
      workers.current = new Map();
    };
  }, [active, chooserActive, machineKeys, readQueue]);

  useEffect(() => {
    const previous = appliedRefreshes.current;
    appliedRefreshes.current = refreshes.current;
    for (const [key, worker] of workers.current) {
      if (needsRefresh(key, observed.current.get(key)?.snapshot, previous)) worker.wakeNow();
    }
  }, [overviewRefreshes, lifecycleRevisions]);

  function loadMore(section, scope) {
    for (const { workstation } of scope) {
      const key = workstation.key;
      const worker = workers.current.get(key);
      const page = observed.current.get(key)?.snapshot?.sections[section];
      if (!worker || !page?.nextCursor || worker.requests.has(section)) continue;
      const wanted = depths.current.get(key) ?? new Map();
      wanted.set(section, page.pageCount + 1);
      depths.current.set(key, wanted);
      worker.requests.add(section);
      setPaging(current => ({ ...current, [section]: (current[section] ?? 0) + 1 }));
      worker.wakeNow();
    }
  }

  function retryConnection(key) {
    const worker = workers.current.get(key);
    if (worker && !worker.inFlight) worker.wakeNow();
  }

  return { status, paging, pageErrors, loadMore, retryConnection };
}

function TaskLink({ workstation, item, anchor, query, approval, taskHref, open, children }) {
  const scope = workstation.workstation;
  if (approval && scope.targetBinding) {
    const href = scope.shareTaskLink(item.taskId, anchor.slice(1), scope.shareOrigin, approval.requestId, approval.workstationUuid);
    return <a className="overview-task-link" href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
  }
  const href = taskHref?.(workstation.key, item.taskId, anchor, approval);
  function follow(event) {
    if (href && (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey)) return;
    if (href) event.preventDefault();
    open(event.currentTarget, workstation.key, item.taskId, anchor, query, item, approval);
  }
  const props = { className: "overview-task-link", onClick: follow };
  return href ? <a href={href} {...props}>{children}</a> : <button type="button" {...props}>{children}</button>;
}

function TaskCard({ workstation, item, queuedCount, staleAt, open, taskHref, currentDay,
  archiveUuid, archiveBusy, archiveOpen, onArchive, onArchiveOpenChange, taskMenu }) {
  const label = overviewStatusNames[item.state] ?? item.state;
  const anchor = item.resultId ? `#result-${item.resultId}` : `#assignment-${item.assignmentId}`;
  const blocker = staleAt ? null : queuedSessionBlocker(item);
  const reason = staleAt ? <>上次同步 · <RowTime value={staleAt} currentDay={currentDay} /></>
    : item.state === "queued" ? blocker?.reason ?? "等待调度" : nextSteps[item.state];
  const taskLink = <TaskLink {...{ workstation, item, anchor, open, taskHref }}>
    <StatusIcon state={staleAt ? undefined : item.state} />
    <strong className="overview-task-title">{taskDisplayTitle(item)}</strong>
    <span className="overview-task-state" data-state={staleAt ? undefined : item.state}>
      {staleAt && "上次状态："}{label}
    </span>
    <span className="muted overview-task-meta">
      {[workstation.name, item.projectName ?? item.projectId, item.toolName ?? item.toolId].filter(Boolean).join(" · ")}
      {!staleAt && item.queuePosition != null && ` · 队列第 ${item.queuePosition} 位（${queuedCount} 条等待）`}
      {item.updatedAt && <> · <RowTime value={item.updatedAt} currentDay={currentDay} /></>}
    </span>
    {reason && <span className="overview-task-reason" data-state={staleAt ? undefined : item.state}>{reason}</span>}
  </TaskLink>;
  return <li className="overview-task">
    <TaskListRow title={taskDisplayTitle(item)} taskLink={taskLink}
      canArchive={item.canArchive} busy={archiveBusy} open={archiveOpen}
      onArchive={archiveUuid ? () => onArchive(workstation, item, archiveUuid) : undefined}
      onOpenChange={expanded => onArchiveOpenChange("card", workstation.key, archiveUuid, item.taskId, expanded)}
      menu={{ href: taskHref?.(workstation.key, item.taskId, anchor),
        ...overviewRowMenu({ workstation, item, taskTitle: taskDisplayTitle(item), archiveUuid, archiveBusy: archiveBusy || Boolean(staleAt), taskMenu }) }} />
    {blocker &&
      <div className="overview-blocker" data-state={blocker.state}>
        <TaskLink workstation={workstation} item={blocker} anchor={`#${blocker.anchor}`} {...{ open, taskHref }}>
          {blocker.action}
        </TaskLink>
      </div>}
  </li>;
}

function SearchCard({ workstation, snapshot, item, query, open, taskHref }) {
  const { hit } = item;
  const state = item.latestCancelledAt ? "cancelled" : item.latestState;
  const nameFor = (labels, id) => labels?.find(label => label.id === id)?.name ?? id;
  return <li className="overview-task">
    <TaskLink anchor={searchHitAnchor(hit)} {...{ workstation, item, query, open, taskHref }}>
      <StatusIcon state={state} />
      <strong className="overview-task-title">{taskDisplayTitle(item)}</strong>
      <span className="overview-task-state" data-state={state ?? undefined}>{overviewStatusNames[state] ?? state}</span>
      <span className="muted overview-task-meta">
        {[workstation.name, nameFor(dispatchTargets(snapshot), item.projectId)].filter(Boolean).join(" · ")}
        {hit && ` · ${nameFor(snapshot.tools, hit.toolId)} · 第 ${hit.turn} 轮${hitNames[hit.kind] ?? ""}`}
      </span>
      {hit && <span className="overview-task-excerpt">
        {hit.leading && "…"}{hit.before}<mark>{hit.match}</mark>{hit.after}{hit.trailing && "…"}
      </span>}
    </TaskLink>
  </li>;
}

function validateSearchPage(page, cursor) {
  if (!Array.isArray(page.items) || (page.nextCursor !== null
    && (typeof page.nextCursor !== "string" || page.nextCursor === cursor))) {
    throw new Error("工作机未返回任务历史。");
  }
}

function SearchResults({ active, entries, scope, revokedKeys, loadingMachines, criteria, readQueue, historyQueue, open, taskHref, lifecycleRevisions }) {
  const { query } = criteria;
  const [cachedPages, setPages] = useState(new Map());
  const revisions = new Map(entries.map(({ workstation, snapshot }) => [
    workstation.key, lifecycleRevision(lifecycleRevisions, workstation.key, snapshot),
  ]));
  const pages = new Map([...cachedPages].filter(([key, page]) => page?.revision === revisions.get(key)));
  const [limit, setLimit] = useState(pageSize);
  const latestPages = useRef(cachedPages);
  const live = useRef(false);
  const visible = useRef(active);
  const available = useRef(new Set());
  const previouslyAvailable = useRef(new Set());
  useLayoutEffect(() => {
    visible.current = active;
    available.current = new Set(entries.map(({ workstation }) => workstation.key));
  }, [active, entries]);
  const availableKey = JSON.stringify([...revisions]);
  const revokedKey = JSON.stringify(revokedKeys);

  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  useEffect(() => {
    const next = new Map(latestPages.current);
    let changed = false;
    for (const key of revokedKeys) changed = next.delete(key) || changed;
    if (changed) {
      latestPages.current = next;
      setPages(next);
    }
  }, [revokedKey]);

  function update(key, value) {
    latestPages.current = new Map(latestPages.current).set(key, value);
    setPages(latestPages.current);
  }

  async function load({ workstation, snapshot }, cursor) {
    const revision = revisions.get(workstation.key);
    const cached = latestPages.current.get(workstation.key);
    const previous = cached?.revision === revision ? cached : undefined;
    if (previous?.loading) return;
    const current = { ...previous, revision, items: previous?.items ?? [], loading: true, error: null };
    update(workstation.key, current);
    const queueKey = snapshot.workstationUuid ?? workstation.key;
    try {
      const page = await historyQueue(queueKey, `search:${workstation.key}`, () => readQueue(() => {
        if (!live.current || !visible.current || !available.current.has(workstation.key) ||
            latestPages.current.get(workstation.key) !== current) return undefined;
        return workstation.request("/api/task-history/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...criteria, cursor }),
          signal: AbortSignal.timeout(requestTimeout),
        });
      }));
      if (!live.current) return;
      if (latestPages.current.get(workstation.key) !== current) return;
      if (page === undefined) {
        if (previous) update(workstation.key, { ...previous, loading: false });
        else update(workstation.key, null);
        return;
      }
      validateSearchPage(page, cursor);
      update(workstation.key, {
        revision, items: appendUniqueTasks(current.items, page.items), nextCursor: page.nextCursor, loading: false,
      });
    } catch (error) {
      if (live.current && latestPages.current.get(workstation.key) === current) {
        const revoked = overviewAccessLost(error);
        update(workstation.key, {
          ...(revoked ? { items: [], nextCursor: null } : current), revision, loading: false, error,
          failedCursor: revoked ? undefined : cursor,
        });
      }
    }
  }

  useEffect(() => {
    if (!active) return;
    const previous = previouslyAvailable.current;
    previouslyAvailable.current = available.current;
    for (const entry of entries) {
      const key = entry.workstation.key;
      const page = latestPages.current.get(key);
      if (page?.revision !== revisions.get(key)) void load(entry);
      else if (page.error && !previous.has(key)) void load(entry, page.failedCursor);
    }
  }, [active, availableKey, cachedPages, lifecycleRevisions]);

  const { rows, nextKey } = active ? mergedSearchPage(entries, pages) : { rows: [], nextKey: null };
  const working = loadingMachines || entries.some(({ workstation }) => !pages.get(workstation.key) || pages.get(workstation.key)?.loading);
  const failed = entries.filter(({ workstation }) => pages.get(workstation.key)?.error);
  const covered = entries.filter(({ workstation }) => {
    const page = pages.get(workstation.key);
    return page && !page.error && !page.loading;
  }).length;

  useEffect(() => {
    if (!active || rows.length >= limit || nextKey == null) return;
    const next = entries.find(({ workstation }) => workstation.key === nextKey);
    if (next) void load(next, pages.get(nextKey).nextCursor);
  }, [active, availableKey, cachedPages, lifecycleRevisions, limit]);

  if (!active) return null;
  return <section className="overview-section" aria-label="搜索结果">
    <h2>搜索结果</h2>
    {covered < scope.length && <p className="muted" role="status">已检索 {covered} / {scope.length} 台工作机。</p>}
    {rows.length > 0 && <ul className="overview-list">
      {rows.slice(0, limit).map(({ key, ...row }) => <SearchCard key={key} {...row} {...{ query, open, taskHref }} />)}
    </ul>}
    {working && <p className="muted" role="status">正在搜索工作机…</p>}
    {!working && !rows.length && <p className="muted" role="status">
      {failed.length ? "已完成的检索暂无匹配任务。" : entries.length ? "当前范围内暂无匹配任务。" : "当前范围没有可检索的工作机。"}
    </p>}
    {failed.map(entry => {
      const { workstation } = entry;
      const failure = pages.get(workstation.key);
      return <div className="overview-request-error" key={workstation.key}>
        <p className="muted">{workstation.name} · {errorMessage(failure.error)}</p>
        <button type="button" className="quiet" onClick={() => void load(entry, failure.failedCursor)}>重试检索</button>
      </div>;
    })}
    {(rows.length > limit || nextKey != null) &&
      <button type="button" className="quiet overview-more" disabled={working && rows.length <= limit}
        onClick={() => setLimit(current => current + pageSize)}>加载更多搜索结果</button>}
  </section>;
}

// Keep row sorting independent of unrelated shell updates and time-based approval expiry.
function overviewScope(workstations, status, selected, active) {
  const scoped = workstations.filter(machine => selected == null || selected === machine.key);
  const connected = active ? scoped.flatMap(workstation => {
    const record = status.get(workstation.key);
    return readable(record) ? [{ workstation, snapshot: record.snapshot }] : [];
  }) : [];
  const displayEntries = connected.map(({ workstation, snapshot }) => ({
    workstation, snapshot: status.get(workstation.key).displaySnapshot ?? snapshot,
  }));
  const sectionRows = new Map(allSections.map(key => [key, overviewRows(key, displayEntries)]));
  return { scoped, connected, sectionRows };
}

export function WorkspaceOverview({
  workstations, active, chooserActive, onOpenTask, onNewTask, searchFocus, directoryMessage, overviewRefreshes, historyQueue,
  selection, onSelectionChange, onReachabilityChange, onSnapshotsChange, taskHref, archiveState, onArchive, onArchiveOpenChange, lifecycleRevisions,
  taskMenu,
}) {
  const [readQueue] = useState(() => createOverviewReadQueue());
  const [offline, setOffline] = useState(null);
  const [searchRequest, setSearchRequest] = useState(null);
  const [searchMachine, setSearchMachine] = useState("");
  const [searchProject, setSearchProject] = useState("");
  const [searchTool, setSearchTool] = useState("");
  const [searchFilterError, setSearchFilterError] = useState("");
  const narrow = useSyncExternalStore(subscribeToOverviewWidth, isNarrowOverview);
  const currentDay = useSyncExternalStore(subscribeOverviewDay, overviewDay);
  const [filtersExpanded, setFiltersExpanded] = useState({ narrow: false, wide: true });
  const filterLayout = narrow ? "narrow" : "wide";
  const filtersOpen = filtersExpanded[filterLayout];
  const [, checkApprovalExpiry] = useState(0);
  const overview = useRef(null);
  const input = useRef(null);
  const title = useRef(null);
  const focusReturned = useRef(null);
  const latestReachability = useRef(new Map());
  const latestSnapshots = useRef({});
  const lastSearchFocus = useRef(0);
  const snapshotId = useId();
  const filtersId = useId();
  const appliedFiltersId = useId();
  const appliedFilters = !filtersOpen && searchRequest?.filterLabels.length ? searchRequest.filterLabels.join(" · ") : "";
  const { status, paging, pageErrors, loadMore, retryConnection } = useSnapshots({ workstations, active, chooserActive, overviewRefreshes, lifecycleRevisions, readQueue });
  const selected = workstations.some(machine => machine.key === selection) ? selection : null;
  const { scoped, connected, sectionRows } = useMemo(
    () => overviewScope(workstations, status, selected, active), [workstations, status, selected, active]);
  const catalogMachine = selected ?? searchMachine;
  const catalog = catalogMachine ? status.get(catalogMachine)?.snapshot : null;
  const searchProjects = dispatchTargets(catalog).filter(project => project.hasHistory !== false || project.id === searchProject);
  const filterScope = searchRequest?.machine ?? selected;
  const searchScope = workstations.filter(machine => filterScope == null || filterScope === machine.key);
  const searchEntries = searchScope.flatMap(workstation => {
    const record = status.get(workstation.key);
    return readable(record) ? [{ workstation, snapshot: record.snapshot }] : [];
  });
  const approvals = active ? connected.flatMap(({ workstation, snapshot }) => {
    const record = status.get(workstation.key);
    if (record?.state !== "online" || !Array.isArray(snapshot.pendingApprovals)) return [];
    const serverTime = Date.parse(snapshot.snapshotAt);
    return snapshot.pendingApprovals.flatMap(item => {
      const deadline = record.observedAt + Date.parse(item.expiresAt) - serverTime;
      return typeof item.requestId === "string" && typeof item.assignmentId === "string" && typeof item.taskId === "string" &&
        deadline > performance.now() ? [{ workstation, item, deadline, workstationUuid: snapshot.workstationUuid }] : [];
    });
  }).sort((left, right) => left.deadline - right.deadline) : [];
  const approvalDeadline = approvals[0]?.deadline;
  useEffect(() => {
    if (!Number.isFinite(approvalDeadline)) return;
    const timer = setTimeout(() => checkApprovalExpiry(value => value + 1), Math.max(1, approvalDeadline - performance.now() + 1));
    return () => clearTimeout(timer);
  }, [approvalDeadline]);
  const throttled = active && scoped.some(machine => status.get(machine.key)?.state === "busy");
  const offlineMachine = active && workstations.find(machine =>
    machine.key === offline && status.get(machine.key)?.state === "offline");
  const offlineRecord = offlineMachine && status.get(offlineMachine.key);

  useEffect(() => {
    const next = new Map(workstations.map(machine => {
      const current = status.get(machine.key);
      const value = current?.accessLost ? "access-lost" : current?.state === "busy" && !current.snapshot
        ? "busy-unverified" : current?.state ?? (active || chooserActive ? "loading" : "unknown");
      return [machine.key, value];
    }));
    const previous = latestReachability.current;
    if (next.size !== previous.size || [...next].some(([key, state]) => previous.get(key) !== state)) {
      latestReachability.current = next;
      onReachabilityChange?.(next);
    }
    const snapshots = new Map();
    const paused = new Map();
    const displaySnapshots = new Map();
    for (const { key } of workstations) {
      const current = status.get(key);
      if (readable(current)) {
        snapshots.set(key, current.snapshot);
        displaySnapshots.set(key, current.displaySnapshot);
      } else if (current?.snapshot && !current.accessLost) paused.set(key, current.snapshot);
    }
    const old = latestSnapshots.current;
    const differs = (next, previous) => next.size !== previous?.size || [...next].some(([key, snapshot]) => previous.get(key) !== snapshot);
    if (differs(snapshots, old.snapshots) || differs(paused, old.paused)) {
      latestSnapshots.current = { snapshots, paused };
      onSnapshotsChange?.(snapshots, paused, displaySnapshots);
    }
  }, [workstations, status, active, chooserActive, onReachabilityChange, onSnapshotsChange]);

  useLayoutEffect(() => {
    if (!active) return;
    if (searchFocus != null && lastSearchFocus.current !== searchFocus) {
      lastSearchFocus.current = searchFocus;
      focusReturned.current = null;
      input.current?.focus({ preventScroll: true });
      return;
    }
    const previous = focusReturned.current;
    if (previous) {
      focusReturned.current = null;
      const link = previous.href && overview.current?.querySelector(`.overview-task-link[href="${CSS.escape(previous.href)}"]`);
      (link || (searchRequest ? input.current : title.current))?.focus();
    }
  }, [active, searchFocus]);

  const open = useCallback((trigger, key, taskId, anchor, match, item, approval) => {
    focusReturned.current = { href: trigger.getAttribute("href") };
    onOpenTask(key, taskId, anchor, match, item, approval);
  }, [onOpenTask]);

  function submitSearch(event) {
    event.preventDefault();
    setSearchFilterError("");
    const value = input.current.value.trim();
    if ([...value].length > 128) {
      input.current.setCustomValidity("关键词最多 128 个字符。");
      input.current.reportValidity();
      return;
    }
    if (!filtersOpen) {
      setSearchRequest(current => {
        if (!value && !current?.filterLabels.length) return null;
        return { machine: null, filterLabels: [], ...current,
          criteria: { ...current?.criteria, query: value, ...dateRange(current?.days) },
          revision: (current?.revision ?? 0) + 1 };
      });
      return;
    }
    const fields = new FormData(event.currentTarget);
    const state = fields.get("status") || undefined;
    const days = fields.get("days") || undefined;
    const project = searchProjects?.find(item => item.id === searchProject);
    const tool = catalog?.tools?.find(item => item.id === searchTool);
    const projectId = project?.id;
    const toolId = tool?.id;
    if (searchProject && !projectId || searchTool && !toolId) {
      setSearchFilterError("原项目或工具不可用。请重新选择筛选条件。");
      return;
    }
    if (!value && !state && !days && !projectId && !toolId) return setSearchRequest(null);
    const machine = projectId || toolId ? catalogMachine : null;
    const filterLabels = [state && overviewStatusNames[state], days && `最近 ${days} 天`,
      !selected && machine && workstations.find(item => item.key === machine)?.name,
      project && `${project.name}${project.deleted ? "（已删除）" : ""}`, tool?.name ?? toolId].filter(Boolean);
    setSearchRequest(current => ({ machine, filterLabels, days,
      criteria: { query: value, status: state, projectId, toolId, ...dateRange(days) }, revision: (current?.revision ?? 0) + 1 }));
  }

  const hasMore = key => connected.some(({ snapshot }) => snapshot.sections[key].nextCursor);
  const taskCount = [...sectionRows.values()].reduce((total, rows) => total + rows.length, 0);
  const noTasks = connected.length > 0 && connected.every(({ snapshot }) => allSections.every(key => !snapshot.sections[key].items.length));
  const scopeName = selected ? workstations.find(machine => machine.key === selected)?.name : "全部工作机";
  const staleItems = offlineRecord?.snapshot
    ? appendUniqueTasks([], overviewSections.flatMap(([key]) => offlineRecord.snapshot.sections[key].items)).slice(0, 3)
    : [];
  return <section ref={overview} className="workspace-overview" aria-label="工作机任务总览" hidden={!active}>
    <header className="overview-heading">
      <h1 ref={title} tabIndex={-1}>任务总览</h1>
      {active && connected.length > 0 && !searchRequest && <span className="overview-scope">
        {scopeName} · {taskCount}{allSections.some(hasMore) && "+"} 条任务
      </span>}
      <button type="button" className="overview-new-task" onClick={onNewTask}>
        <Plus size={16} aria-hidden="true" />新任务
      </button>
    </header>
    <form className="overview-search" role="search" aria-label="跨机搜索" onSubmit={submitSearch}>
      <label className="overview-search-field">
        <span className="sr-only">搜索任务、指令或结果</span>
        <Search className="overview-search-mark" size={15} aria-hidden="true" />
        <input ref={input} type="search" maxLength={256} placeholder="搜索任务、指令或结果"
          onChange={event => {
            event.currentTarget.setCustomValidity("");
            if (searchRequest?.criteria.query && !event.currentTarget.value.trim() &&
              Object.entries(searchRequest.criteria).every(([key, value]) => key === "query" || value === undefined)) setSearchRequest(null);
          }} />
      </label>
      <button type="submit" className="overview-search-submit">搜索</button>
      <button type="button" className="quiet" aria-expanded={filtersOpen} aria-controls={filtersId}
        aria-describedby={appliedFilters ? appliedFiltersId : undefined}
        onClick={() => setFiltersExpanded(current => ({ ...current, [filterLayout]: !current[filterLayout] }))}>筛选</button>
      {appliedFilters && <p id={appliedFiltersId} className="muted overview-applied-filters">{appliedFilters}</p>}
      <div id={filtersId} className="overview-search-filters" hidden={!filtersOpen}>
        <label>任务状态<select name="status"><option value="">全部状态</option>
          {Object.entries(overviewStatusNames).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>创建时间<select name="days"><option value="">不限时间</option>
          <option value="7">最近 7 天</option><option value="30">最近 30 天</option>
        </select></label>
        {!selected && <label>项目和工具所在工作机<select value={searchMachine} onChange={event => {
          setSearchMachine(event.currentTarget.value); setSearchProject(""); setSearchTool("");
        }}><option value="">请选择</option>
          {workstations.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
        </select></label>}
        <label>项目<select value={searchProject} disabled={!catalog} onChange={event => setSearchProject(event.currentTarget.value)}>
          <option value="">全部项目</option>
          {searchProjects?.map(({ id, name, deleted }) => <option value={id} key={id}>{name}{deleted ? "（已删除）" : ""}</option>)}
        </select></label>
        <label>参与工具<select value={searchTool} disabled={!catalog} onChange={event => setSearchTool(event.currentTarget.value)}>
          <option value="">全部工具</option>
          {catalog?.tools?.map(({ id, name }) => <option value={id} key={id}>{name}</option>)}
        </select></label>
      </div>
    </form>
    {searchFilterError && <p className="muted" role="status">{searchFilterError}</p>}
    <div className="overview-machine-strip workstation-button-strip" role="group" aria-label="工作机筛选">
      <button type="button" aria-pressed={selected == null} onClick={() => {
        onSelectionChange(null); setOffline(null); setSearchProject(""); setSearchTool("");
        if (searchRequest?.machine) setSearchRequest(null);
      }}>
        全部工作机
      </button>
      {workstations.map(({ key, name }) => {
        const record = status.get(key);
        const machineState = record?.state ?? "loading";
        const label = record?.needsLogin ? "需要重新登录" : record?.accessLost ? "访问受限"
          : { online: "在线", offline: "暂不可达", busy: "请求繁忙", loading: "正在读取" }[machineState];
        const unavailable = machineState === "offline";
        return <button type="button" key={key} aria-label={`${name} ${label}`}
          aria-pressed={unavailable ? undefined : selected === key}
          aria-expanded={unavailable ? offline === key : undefined}
          aria-controls={unavailable && offline === key ? snapshotId : undefined}
          onClick={() => {
            if (unavailable) setOffline(offline === key ? null : key);
            else {
              onSelectionChange(key); setOffline(null); setSearchProject(""); setSearchTool("");
              if (searchRequest?.machine) setSearchRequest(null);
            }
          }}>
          <span className="workstation-status-dot" data-state={record?.accessLost ? "access-lost" : machineState} aria-hidden="true" />
          {name}{(unavailable || machineState === "busy") && <span className="overview-machine-unavailable">{label}</span>}
        </button>;
      })}
    </div>
    {throttled && <p className="muted" role="status">部分工作机请求繁忙。已有任务显示的是最近一次同步的记录。</p>}
    {offlineRecord && <section className="overview-stale-snapshot" id={snapshotId} aria-label={`${offlineMachine.name} 上次记录`}>
      <h2>{offlineMachine.name} 上次记录</h2>
      <p className="muted">{offlineRecord.message}</p>
      {offlineRecord.snapshot ? <>
        <p className="muted">上次成功同步 · <time dateTime={offlineRecord.snapshot.snapshotAt}>
          {timeLabel(offlineRecord.snapshot.snapshotAt)}</time></p>
        <p className="muted">当前任务状态未知。</p>
        {staleItems.length > 0 && <ul>
          {staleItems.map(item => <li key={item.taskId}>
            {taskDisplayTitle(item)} · 上次状态：{overviewStatusNames[item.state] ?? item.state}
          </li>)}
        </ul>}
      </> : <p className="muted">{offlineRecord.accessLost ? "恢复访问后重新读取任务。" : "尚未同步。"}</p>}
      {offlineRecord.needsLogin ? <a className="quiet overview-more" href={location.pathname + location.search}>重新登录</a>
        : !offlineRecord.accessLost && <button type="button" className="quiet overview-more"
          onClick={() => retryConnection(offlineMachine.key)}>重试连接</button>}
    </section>}
    {directoryMessage && <p className="muted" role="status">{directoryMessage}</p>}
    {searchRequest ? <SearchResults key={JSON.stringify([filterScope, searchRequest.revision])}
      revokedKeys={searchScope.filter(machine => status.get(machine.key)?.accessLost).map(machine => machine.key)}
      loadingMachines={searchScope.some(machine => !status.has(machine.key))}
      scope={searchScope} criteria={searchRequest.criteria} entries={searchEntries}
      {...{ active, readQueue, historyQueue, open, taskHref, lifecycleRevisions }} /> : active && <>
      {scoped.some(machine => !status.has(machine.key)) && <p className="muted" role="status">正在读取工作机任务…</p>}
      {approvals.length > 0 && <section className="overview-section" aria-label="待审批">
        <h2>待审批</h2>
        <ul className="overview-list">{approvals.map(({ workstation, item, workstationUuid }) => <li className="overview-task"
          key={JSON.stringify([workstation.key, item.assignmentId, item.requestId])}>
          <TaskLink {...{ workstation, item, open, taskHref }} anchor={`#assignment-${item.assignmentId}`}
            approval={{ requestId: item.requestId, workstationUuid }}>
            <StatusIcon state="needs_check" />
            <strong className="overview-task-title">{item.objective ?? "等待工具审批"}</strong>
            <span className="overview-task-state">处理审批</span>
            <span className="muted overview-task-meta">{workstation.name} · 截止 <RowTime value={item.expiresAt} currentDay={currentDay} /></span>
          </TaskLink>
        </li>)}</ul>
      </section>}
      {!noTasks && connected.length > 0 && overviewSections.map(([key, label, empty]) => {
        const rows = sectionRows.get(key);
        return <section className="overview-section" key={key} aria-label={label} data-section={key}>
          <h2>{label}{rows.length > 0 && <span className="overview-count">{rows.length}{hasMore(key) && "+"}</span>}</h2>
          {!rows.length && <p className="muted overview-empty">{empty}</p>}
          <ul className="overview-list" hidden={!rows.length}>
            {rows.map(({ key: rowKey, ...row }) => {
              const record = status.get(row.workstation.key);
              const staleAt = record?.state === "busy" ? record.snapshot.snapshotAt : undefined;
              return <TaskCard key={rowKey} {...row}
                {...archiveState("card", row.workstation, row.item, record.snapshot.workstationUuid)}
                {...{ open, taskHref, staleAt, currentDay, onArchive, onArchiveOpenChange, taskMenu }} />;
            })}
          </ul>
          {(pageErrors[key] ?? []).filter(failed => scoped.some(machine => machine.key === failed.key))
            .map(({ key: machine, name, error }) =>
              <p className="muted" role="status" key={machine}>{name} · {errorMessage(error)}</p>)}
          {hasMore(key) &&
            <button type="button" className="quiet overview-more" disabled={Boolean(paging[key])}
              onClick={() => void loadMore(key, connected)}>{paging[key] ? "正在加载…" : `加载更多${label}`}</button>}
        </section>;
      })}
      {!approvals.length && noTasks && <p className="muted" role="status">当前范围内暂无任务。</p>}
      {scoped.length > 0 && !connected.length && scoped.every(machine => status.get(machine.key)?.state === "offline")
        && <p className="muted" role="status">当前范围内暂无可访问的工作机。</p>}
    </>}
  </section>;
}
