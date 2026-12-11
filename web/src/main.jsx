import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Archive from "lucide-react/icons/archive";
import ChevronLeft from "lucide-react/icons/chevron-left";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import PanelLeft from "lucide-react/icons/panel-left";
import Plus from "lucide-react/icons/plus";
import Search from "lucide-react/icons/search";
import { BrandMark, SidebarCollapseButton, SidebarManageNav, ThemeToggle, toggleSidebar } from "./sidebar-chrome.jsx";
import { ArchivedTasks } from "./archived-tasks.jsx";
import { notifyError, WorkspaceToastAnchor } from "./components/ui/toast.jsx";
import { changeOverviewTaskLifecycle, confirmTaskArchive } from "./task-lifecycle.js";
import { TaskListRow } from "./task-list-row.jsx";
import { CommandMenu, CommandMenuButton } from "./command-menu.jsx";
import { instructionLimit } from "./composer-draft.js";
import { matchesShortcut, shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";
import { SidebarResize } from "./sidebar-resize.jsx";
import { PinnedSidebarTasks, useSidebarTaskPins } from "./sidebar-task-pins.jsx";
import { usePinnedTaskSummaries } from "./sidebar-pinned-summaries.jsx";
import { compareSidebarObservations, mergeSidebarRows, nextSidebarRequest, sidebarObservation } from "./sidebar-task-order.js";
import { WorkspaceOverview } from "./workspace-overview.jsx";
import { createHistoryRequestQueue } from "./workspace-overview.js";
import "./registry.css";
import { keepDispatchDrafts, keepTextDrafts } from "./pwa-drafts.js";
import { pwaRuntime } from "./pwa-runtime.js";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";
import { publicWorkstationEntries, remoteWorkstationEntries, workstationHistoryState, workstationScope, workspaceFromHistory } from "./workstation-scope.js";
import { WorkspaceContext } from "./workspace-context.js";
import { createWorkspaceClient } from "./workspace-client.js";
import { chooseWorkstationLink, documentUrl, followLink, GatewayLogout, historyFromLocation, historyLabel, matchesSidebarTask,
  newTaskKeyshortcuts, overviewLink, PendingShortcutLinks, TaskStatusIndicator, uuidPattern, WorkstationPicker,
  workstationUnavailable, workspaceView } from "./workspace-navigation.jsx";
import { WorkstationPage } from "./workstation-page.jsx";
import { WorkspaceNotice } from "./workspace-notice.jsx";

const sidebarRecentTasks = snapshot => ["attention", "active", "delivered"].flatMap(section => snapshot.sections[section]?.items ?? []);

function OverviewTaskNavigation({ workstations, snapshots, pinnedSummaries, getLifecycleFacts, taskHref, onOpenTask, taskSearch, archiveRow, taskPins }) {
  const pinnedRows = new Map();
  const groups = workstations.map(workstation => {
    const snapshot = snapshots.get(workstation.key);
    if (!snapshot) return null;
    const { projects: projectList, tools } = snapshot;
    const summaries = pinnedSummaries.get(workstation.key);
    const pinned = summaries?.uuid === snapshot.workstationUuid ? summaries : undefined;
    const cached = [...(pinned?.tasks ?? [])].filter(([id]) => taskPins.isPinned(workstation.key, id));
    const rows = mergeSidebarRows(sidebarRecentTasks(snapshot), cached, getLifecycleFacts(snapshot.workstationUuid));
    const projects = new Map();
    for (const { entry, stale, statusPending } of rows.values()) {
      const item = entry.assignmentId !== undefined ? { ...entry, pinnedSummaryStale: stale } : {
        ...entry,
        projectName: projectList?.find(project => project.id === entry.projectId)?.name,
        toolId: entry.latestToolId,
        toolName: tools?.find(tool => tool.id === entry.latestToolId)?.name ?? entry.latestToolId,
        assignmentId: entry.latestAssignmentId,
        state: entry.latestCancelledAt ? "cancelled" : entry.latestState,
        updatedAt: entry.latestFinishedAt,
        pinnedSummaryStale: stale,
      };
      const project = item.projectName ?? item.projectId;
      const tool = statusPending ? "" : item.toolName ?? item.toolId;
      if (!matchesSidebarTask(taskSearch, item.objective, project, tool)) continue;
      const pin = taskPins.row(workstation.key, item.taskId);
      const anchor = statusPending ? "" : item.resultId ? `result-${item.resultId}`
        : item.assignmentId ? `assignment-${item.assignmentId}` : "";
      const label = pin.pinned ? `${item.objective} · ${project} · ${workstation.name}` : item.objective;
      const title = stale ? `${label} · 状态待刷新` : label;
      const actions = archiveRow("sidebar", workstation, item);
      const row = <TaskListRow key={pin.pinId} title={title} {...actions} {...pin}
        canArchive={statusPending ? undefined : actions.canArchive}
        href={taskHref(workstation.key, item.taskId, anchor)}
        onNavigate={event => followLink(event, () => onOpenTask(workstation.key, item.taskId, anchor, null, statusPending ? undefined : item))}>
        <span className="task-link-title">{item.objective}</span>
        {!statusPending && item.toolName && <small className="task-link-tool">{item.toolName}</small>}
        {!statusPending && <TaskStatusIndicator store={workstation.taskStatuses} status={item} />}
      </TaskListRow>;
      if (pin.pinned) pinnedRows.set(pin.pinId, row);
      else {
        if (!projects.has(item.projectId)) projects.set(item.projectId, { name: project, rows: [] });
        projects.get(item.projectId).rows.push(row);
      }
    }
    if (!projects.size) return null;
    return <section key={workstation.key} className="sidebar-machine-group">
      <h2 className="sidebar-machine-heading">{workstation.name}</h2>
      {[...projects].map(([id, project]) => <section key={id} className="task-group">
        <h3 className="group-heading">{project.name}</h3>
        {project.rows}
      </section>)}
    </section>;
  });
  return <nav className="overview-side-tasks" aria-label="按工作机和项目查看任务">
    {taskSearch && snapshots.size > 0 && !groups.some(Boolean) && !pinnedRows.size && <p className="muted">没有匹配的任务</p>}
    <PinnedSidebarTasks ids={taskPins.ids} rows={pinnedRows} />
    {groups}
  </nav>;
}

function OverviewPendingShortcuts({ source, onOpen }) {
  const { client, name } = source;
  const [commands, setCommands] = useState(client.pendingCommands);
  useLayoutEffect(() => {
    const sync = () => setCommands(client.pendingCommands());
    const onStorage = event => { if (client.affectsStorageEvent(event)) sync(); };
    const stop = client.subscribe("pending", sync);
    window.addEventListener("storage", onStorage);
    window.addEventListener("pageshow", sync);
    sync();
    return () => {
      stop();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("pageshow", sync);
    };
  }, [client]);
  const { workstation } = client;
  return <PendingShortcutLinks commands={commands} newTaskLink={workstation.newTaskLink}
    targetName={name ?? workstation.instanceId ?? "本机工作台"} className="quiet"
    onFollow={(event, anchor) => followLink(event, () => onOpen({ workstation, name }, `${workstation.newTaskLink}#${anchor}`))} />;
}

function launchUrl(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value, location.origin); } catch { return null; }
  if (url.origin !== location.origin || url.username || url.password ||
      (url.pathname !== "/" && !/^\/w\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/$/.test(url.pathname))) return null;
  const task = url.searchParams.get("task");
  const approval = url.searchParams.get("approval");
  if (task !== null && !uuidPattern.test(task)) return null;
  if (url.hash && !/^#(?:result|assignment)-[a-zA-Z0-9-]+$/.test(url.hash)) return null;
  if (approval !== null && (!task || !uuidPattern.test(approval) || !url.hash.startsWith("#assignment-"))) return null;
  if ([...url.searchParams.keys()].some(key => !["task", "tools", "history", "new", "import", "approval"].includes(key))) return null;
  return url;
}

export function Workspace() {
  const [initial] = useState(() => {
    const workstation = workstationScope(location.pathname, {
      targetBinding: document.querySelector('meta[name="windrose-target-binding"]')?.content,
      shareOrigin: document.querySelector('meta[name="windrose-share-origin"]')?.content,
    });
    const gateway = document.documentElement.dataset.windrosePortal === "workspace" ||
      Boolean(workstation.instanceId && !workstation.targetBinding);
    const restored = workstation.targetBinding && workspaceFromHistory(location.pathname, history.state);
    return { ...(restored || { workstation, name: null }), gateway };
  });
  const [clients] = useState(() => new Map());
  const [localEntry] = useState(() => initial.gateway ? null : { workstation: workstationScope("/"), name: null });
  const [target, setTarget] = useState(() => initial.gateway && !initial.workstation.instanceId
    ? null : { client: clientFor(initial.workstation), name: initial.name });
  const active = useRef(target);
  const [directory, setDirectory] = useState(null);
  const directoryRef = useRef(directory);
  directoryRef.current = directory;
  const [view, setView] = useState(() => workspaceView(initial.gateway));
  const showWorkstation = view === "workstation";
  const [workstationContent, setWorkstationContent] = useState(null);
  const routeVisit = useRef({ url: documentUrl(), view });
  const shell = useRef(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // Escape closes the phone drawer on every page (overview, picker, workstation) and returns
  // focus to the page's own menu button; only one of them is visible at a time.
  useEffect(() => {
    if (!sidebarOpen) return;
    const closeOnEscape = event => {
      if (!matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true }) || event.defaultPrevented ||
        event.isComposing || document.querySelector("dialog[open]")) return;
      setSidebarOpen(false);
      [...document.querySelectorAll('.sidebar-toggle[aria-controls="task-sidebar"]')]
        .find(button => button.offsetParent)?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [sidebarOpen]);
  const [commandMenuMode, setCommandMenuMode] = useState(null);
  const [blockedHistoryClient, setBlockedHistoryClient] = useState(null);
  const newTaskLinkRef = useRef(null);
  const historyButtonRef = useRef(null);
  const [sidebarFilter, setSidebarFilter] = useState("");
  const taskPins = useSidebarTaskPins();
  const [taskLifecycleEvents, setTaskLifecycleEvents] = useState(() => new Map());
  const sidebarFacts = useRef(new Map());
  const [, setSidebarFacts] = useState(sidebarFacts.current);
  const [overviewSource, setOverviewSource] = useState(null);
  const [searchFocus, focusSearch] = useState(() => Number(initial.gateway && historyFromLocation()));
  const [overviewRefreshes, setOverviewRefreshes] = useState(() => new Map());
  const [historyQueue] = useState(() => createHistoryRequestQueue());
  const [overviewSelection, setOverviewSelection] = useState(null);
  const [reachability, setReachability] = useState(() => new Map());
  const [{ snapshots, paused }, setOverviewSnapshots] = useState(() => ({ snapshots: new Map(), paused: new Map() }));
  const [openArchiveRow, setOpenArchiveRow] = useState(null);
  const [archiveMachine, setArchiveMachine] = useState(null);
  const [archiveWrite, setArchiveWrite] = useState(false);
  const archiveWriting = useRef(false);
  const [archiveFailure, setArchiveFailure] = useState(null);
  const [archiveRevisions, setArchiveRevisions] = useState(() => new Map());
  const [lifecycleRevisions, setLifecycleRevisions] = useState(() => new Map());
  const [searchMatch, setSearchMatch] = useState(null);
  const searchByLocation = useRef(new Map());
  const [newTaskSeed, setNewTaskSeed] = useState(null);
  const lastNewTarget = useRef(null);
  const [chooserInstruction, showChooserInstruction] = useState("");
  const currentChooserInstruction = useRef("");
  const [importFiles, showImportFiles] = useState(null);
  const currentImportFiles = useRef(null);
  const [updateAction, setUpdateAction] = useState(null);
  const updating = useRef(false);
  const [launchNotice, setLaunchNotice] = useState("");
  const [pwaLaunchNotices, setPwaLaunchNotices] = useState(() => new Map());
  const directoryRequest = useRef(null);

  function setImportFiles(files) {
    currentImportFiles.current = files;
    showImportFiles(files);
  }

  function setChooserInstruction(instruction) {
    currentChooserInstruction.current = instruction;
    showChooserInstruction(instruction);
  }

  function consumeNewTaskSeed(seed, transferred) {
    setNewTaskSeed(current => current === seed ? null : current);
    if (transferred && seed.fromChooser && currentChooserInstruction.current === seed.content?.instruction) setChooserInstruction("");
  }

  function clientFor(workstation) {
    const key = workstation.storageKey("");
    if (!clients.has(key)) clients.set(key, createWorkspaceClient(workstation, draftMaps));
    return clients.get(key);
  }

  function draftMaps() {
    return Array.from(clients.values(), client => client.drafts.current);
  }

  function historyState(next) {
    return localEntry && next ? workstationHistoryState(next.client.workstation, next.name) : null;
  }

  function onRouteChange() {
    const url = documentUrl();
    const nextView = workspaceView(initial.gateway);
    if (routeVisit.current.url !== url) {
      if (nextView === "overview" && routeVisit.current.view === "workstation" && active.current) {
        const { client, name } = active.current;
        const exactKey = client.workstation.storageKey("");
        const directoryName = directoryRef.current?.instances?.find(entry => entry.workstation.storageKey("") === exactKey)?.name;
        setOverviewSource({ client, name: directoryName ?? name });
      }
      routeVisit.current = { url, view: nextView };
    }
    setView(nextView);
    setSearchMatch(searchByLocation.current.get(url) ?? null);
  }

  function pushUrl(url, next = active.current, match = null) {
    if (match) searchByLocation.current.set(url, match);
    else searchByLocation.current.delete(url);
    history.pushState(historyState(next), "", url);
    if (next?.client.workstation.homePath === location.pathname) next.client.lastUrl = url;
    rememberNewTarget(next);
    onRouteChange();
  }

  function activate(next) {
    active.current = next;
    setTarget(next);
  }

  function isActiveClient(client) {
    return client === active.current?.client;
  }

  function rememberNewTarget(next) {
    if (!next || documentUrl() !== next.client.workstation.newTaskLink) return;
    lastNewTarget.current = { workstation: next.client.workstation, name: next.name };
  }

  useLayoutEffect(() => {
    if (localEntry && location.pathname === "/index.html") {
      history.replaceState(historyState(active.current), "", "/" + location.search + location.hash);
    }
    if (target) {
      target.client.lastUrl = documentUrl();
      rememberNewTarget(target);
    }
    if (localEntry) history.replaceState(historyState(active.current), "");
    function syncRoute() {
      const { pathname } = location;
      const current = active.current;
      onRouteChange();
      let entry;
      if (localEntry) entry = workspaceFromHistory(pathname, history.state);
      else if (pathname.startsWith("/w/")) {
        try {
          entry = directoryRef.current?.instances?.find(item => item.workstation.homePath === pathname) ??
            { workstation: workstationScope(pathname), name: null };
        } catch {
          return;
        }
      }
      if (entry) {
        const client = clientFor(entry.workstation);
        client.lastUrl = documentUrl();
        const next = { client, name: entry.name };
        rememberNewTarget(next);
        if (client !== current?.client) activate(next);
      } else if (localEntry && current && !history.state?.windroseWorkstation && pathname === current.client.workstation.homePath) {
        current.client.lastUrl = documentUrl();
        history.replaceState(historyState(current), "");
      }
    }
    window.addEventListener("popstate", syncRoute);
    window.addEventListener("hashchange", syncRoute);
    return () => {
      window.removeEventListener("popstate", syncRoute);
      window.removeEventListener("hashchange", syncRoute);
    };
  }, []);

  function loadDirectory(refresh = false) {
    if (directoryRequest.current) return refresh === true
      ? directoryRequest.current.then(() => loadDirectory()) : directoryRequest.current;
    setDirectory(previous => ({ ...previous, message: "正在读取工作机…" }));
    directoryRequest.current = (async () => {
      try {
        let instances;
        if (localEntry) {
          const data = await clientFor(localEntry.workstation).api("/api/remote-workstations");
          instances = remoteWorkstationEntries(data);
          setDirectory({ instances, message: data.configured && !instances.length ? "暂无可用的远端工作机。" : "" });
        } else {
          const response = await fetch("/api/instances", { cache: "no-store", signal: AbortSignal.timeout(15000) });
          if (!response.ok) throw Object.assign(new Error(`无法读取工作机列表（HTTP ${response.status}）`),
            { status: response.status });
          instances = publicWorkstationEntries(await response.json());
          setDirectory({ instances, session: response.headers.get("X-Windrose-Session") === "1",
            message: instances.length ? "" : "暂无登记的工作机。" });
        }
        return instances;
      } catch (error) {
        setDirectory(previous => ({ ...previous,
          ...([401, 403].includes(error.status) ? { instances: [] } : {}),
          message: error.message, retry: true,
        }));
        return [];
      } finally {
        directoryRequest.current = null;
      }
    })();
    return directoryRequest.current;
  }

  useEffect(() => { void loadDirectory(); }, []);
  useEffect(() => {
    if (!showWorkstation || workstationContent !== null) return;
    let disposed = false;
    void import("./workstation-content.jsx").then(
      content => { if (!disposed) setWorkstationContent(content); },
      () => { if (!disposed) setWorkstationContent(false); },
    );
    return () => { disposed = true; };
  }, [showWorkstation, workstationContent]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = shell.current;
    if (!viewport || !root) return;
    let height = null;
    let top = null;
    let viewportTop = null;
    function syncViewport() {
      const nextHeight = viewport.scale === 1 ? viewport.height : null;
      if (nextHeight === null) {
        if (height === null) return;
        root.style.removeProperty("--workspace-height");
        root.style.removeProperty("--workspace-top");
        root.style.removeProperty("--visual-viewport-top");
        height = top = viewportTop = null;
        return;
      }
      // The keyboard can pan the visual viewport after it has already resized.
      const displaced = viewport.offsetTop > 0 || nextHeight < document.documentElement.clientHeight;
      const nextTop = displaced ? Math.max(0, viewport.pageTop) : 0;
      const nextViewportTop = Math.max(0, viewport.offsetTop);
      if (nextHeight !== height) root.style.setProperty("--workspace-height", `${nextHeight}px`);
      if (nextTop !== top) root.style.setProperty("--workspace-top", `${nextTop}px`);
      if (nextViewportTop !== viewportTop) root.style.setProperty("--visual-viewport-top", `${nextViewportTop}px`);
      height = nextHeight;
      top = nextTop;
      viewportTop = nextViewportTop;
    }
    const queueSync = () => scheduleViewportLayout(syncViewport);
    syncViewport();
    viewport.addEventListener("resize", queueSync);
    viewport.addEventListener("scroll", queueSync);
    window.addEventListener("scroll", queueSync);
    return () => {
      cancelViewportLayout(syncViewport);
      viewport.removeEventListener("resize", queueSync);
      viewport.removeEventListener("scroll", queueSync);
      window.removeEventListener("scroll", queueSync);
    };
  }, []);

  function switchTo({ workstation, name }, url, match = null) {
    const current = active.current;
    const client = clientFor(workstation);
    if (current?.client.workstation.homePath === location.pathname) current.client.lastUrl = documentUrl();
    const next = { client, name };
    const destination = url ?? client.lastUrl;
    if (destination !== documentUrl() || match) pushUrl(destination, next, match);
    if (client !== current?.client) activate(next);
    else window.dispatchEvent(new Event("windrose-route"));
    setSidebarOpen(false);
  }

  function onSwitch(event, entry) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    switchTo(entry);
  }

  async function reopenTarget() {
    const current = active.current;
    if (!current) return;
    const instances = await loadDirectory();
    if (current !== active.current) return;
    const entry = instances.find(({ workstation }) => workstation.instanceId === current.client.workstation.instanceId);
    if (!entry) {
      if (instances.length) setDirectory({ instances, message: "当前连接中没有这台工作机。" });
      return;
    }
    if (clientFor(entry.workstation) === current.client) current.client.resetBinding();
    else switchTo(entry);
  }

  const workstations = useMemo(() => {
    const entries = new Map();
    const add = entry => {
      const { workstation, name } = entry;
      const key = workstation.storageKey("");
      const { api, taskStatuses, readSidebarTasks } = clientFor(workstation);
      entries.set(key, { ...entry, key, name: name ?? workstation.instanceId ?? "本机工作台", request: api, readSidebarTasks, taskStatuses });
    };
    if (localEntry) add(localEntry);
    const activeWorkstation = target?.client.workstation;
    if (activeWorkstation?.instanceId && !directory?.instances?.some(entry =>
      entry.workstation.instanceId === activeWorkstation.instanceId)) {
      add({ workstation: activeWorkstation, name: target.name });
    }
    for (const entry of directory?.instances ?? []) add(entry);
    return [...entries.values()];
  }, [localEntry, target, directory?.instances]);
  const selectableWorkstations = workstations.map(entry => ({ ...entry, status: reachability.get(entry.key) }));

  function onReachabilityChange(statuses) {
    setReachability(previous => previous.size === statuses.size &&
      [...statuses].every(([key, value]) => previous.get(key) === value) ? previous : statuses);
  }

  function onSnapshotsChange(next, paused) {
    for (const [key, snapshot] of next) clients.get(key)?.taskStatuses.observe(snapshot.snapshotAt);
    setOverviewSnapshots({ snapshots: next, paused });
  }

  function lifecycleSnapshot(key) {
    const snapshot = snapshots.get(key);
    return snapshot?.capabilities?.taskLifecycle === true && uuidPattern.test(snapshot.workstationUuid)
      ? snapshot : null;
  }

  function refreshOverview(key) {
    if (routeVisit.current.view === "overview") {
      setOverviewRefreshes(current => new Map(current).set(key, (current.get(key) ?? 0) + 1));
    }
  }

  function refreshArchive(key) {
    setArchiveRevisions(current => new Map(current).set(key, (current.get(key) ?? 0) + 1));
  }

  const sidebarLifecycle = {
    getFacts(uuid) {
      const facts = sidebarFacts.current.get(uuid);
      const deleted = taskPins.deletedByUuid.get(uuid);
      if (!deleted?.size) return facts;
      const merged = new Map(facts);
      for (const id of deleted) {
        if (merged.get(id)?.lifecycle !== "deleted") merged.set(id, sidebarObservation("deleted"));
      }
      return merged;
    },
    record: (key, uuid, observations) => {
      const facts = new Map(sidebarFacts.current.get(uuid));
      const deleted = [];
      let changed = false;
      for (const [id, observation] of observations) {
        if (observation.lifecycle === "deleted") deleted.push(id);
        if (compareSidebarObservations(observation, facts.get(id)) <= 0) continue;
        const { lifecycle, revision, order } = observation;
        facts.set(id, sidebarObservation(lifecycle, revision, order));
        changed = true;
      }
      if (changed) {
        sidebarFacts.current = new Map(sidebarFacts.current).set(uuid, facts);
        setSidebarFacts(sidebarFacts.current);
      }
      if (deleted.length) {
        const persisted = taskPins.rememberDeleted(uuid, deleted);
        if (!persisted.length) return;
        taskPins.removeDeleted(key, persisted);
        for (const [otherKey, snapshot] of [...snapshots, ...paused]) {
          if (otherKey !== key && snapshot.workstationUuid === uuid) taskPins.removeDeleted(otherKey, persisted);
        }
      }
    },
  };

  function taskLifecycleChanged(key, workstationUuid, receipt) {
    if (workstationUuid && receipt) {
      sidebarLifecycle.record(key, workstationUuid, [[receipt.taskId,
        sidebarObservation(receipt.lifecycle, receipt.taskRevision, nextSidebarRequest()),
      ]]);
      setTaskLifecycleEvents(current => new Map(current).set(workstationUuid, receipt));
    }
    setLifecycleRevisions(current => {
      const next = new Map(current).set(key, (current.get(key) ?? 0) + 1);
      if (workstationUuid) next.set(workstationUuid, (current.get(workstationUuid) ?? 0) + 1);
      return next;
    });
  }

  async function changeLifecycle(workstation, item, action, workstationUuid, retryCommand) {
    const snapshot = lifecycleSnapshot(workstation.key);
    if (!snapshot || snapshot.workstationUuid !== workstationUuid) {
      notifyError("无法确认原工作机身份，请重新打开任务列表后再操作。");
      return;
    }
    if (archiveWriting.current) return;
    archiveWriting.current = true;
    setArchiveWrite(true);
    setArchiveFailure(null);
    const destination = clientFor(workstation.workstation);
    try {
      const receipt = await changeOverviewTaskLifecycle(destination, workstationUuid, item.taskId, action, retryCommand);
      destination.taskLifecycleChanged(receipt);
      taskLifecycleChanged(workstation.key, workstationUuid, receipt);
    } catch (error) {
      const failure = { workstation, item, action, workstationUuid, message: error.message, retryCommand: error.command };
      setArchiveFailure(failure);
      if (action === "archive") notifyError(error.message);
      const status = (error.cause ?? error).status;
      if (status === 404 || status === 409) {
        refreshOverview(workstation.key);
        refreshArchive(workstation.key);
      }
    } finally {
      archiveWriting.current = false;
      setArchiveWrite(false);
    }
  }

  function archiveRow(surface, workstation, item) {
    const snapshot = lifecycleSnapshot(workstation.key);
    if (!snapshot) return {};
    const row = JSON.stringify([surface, workstation.key, item.taskId]);
    return {
      canArchive: item.canArchive,
      busy: archiveWrite || item.pinnedSummaryStale,
      open: openArchiveRow === row,
      onOpenChange: expanded => setOpenArchiveRow(expanded ? row : null),
      onArchive: () => {
        if (!confirmTaskArchive(item.objective)) return;
        setOpenArchiveRow(null);
        void changeLifecycle(workstation, item, "archive", snapshot.workstationUuid);
      },
    };
  }

  function openOverview() {
    if (localEntry) switchTo(localEntry, overviewLink);
    else if (documentUrl() !== overviewLink) pushUrl(overviewLink);
    setSidebarOpen(false);
  }

  function searchOverview() {
    openOverview();
    focusSearch(value => value + 1);
  }

  function taskHref(key, taskId, anchor, approvalId) {
    return workstations.find(entry => entry.key === key)?.workstation.taskLink(taskId, anchor?.replace(/^#/, ""), approvalId) ?? overviewLink;
  }

  function openOverviewTask(key, taskId, hash, query, item, approvalId) {
    const entry = workstations.find(item => item.key === key);
    if (!entry) return;
    entry.taskStatuses.dismiss(item);
    const anchor = hash?.replace(/^#/, "") || "";
    switchTo(entry, entry.workstation.taskLink(taskId, anchor, approvalId), anchor && query ? { taskId, anchor, query } : null);
  }

  function canOpenNewTask(entry) {
    return !workstationUnavailable(reachability.get(entry.workstation.storageKey("")));
  }

  function overviewNewTaskEntry() {
    const selected = workstations.find(item => item.key === overviewSelection);
    if (selected) return ["online", "busy"].includes(reachability.get(selected.key)) ? selected : null;
    const existing = workstations.find(item => item.key === lastNewTarget.current?.workstation.storageKey(""));
    if (existing && canOpenNewTask(existing) && [...clientFor(existing.workstation).drafts.current.keys()]
      .some(key => key.startsWith('["project",'))) return existing;
    if (!directory?.instances || directory.retry || directoryRequest.current || workstations.length !== 1) return null;
    const [only] = workstations;
    return reachability.get(only.key) === "online" ? only : null;
  }

  function openNewTask(entry, { projectId, content, fromChooser = false } = {}) {
    if (!entry || !canOpenNewTask(entry)) {
      if (documentUrl() !== chooseWorkstationLink) pushUrl(chooseWorkstationLink);
      setSidebarOpen(false);
      return;
    }
    setNewTaskSeed({ key: entry.workstation.storageKey(""), projectId, content, fromChooser });
    switchTo(entry, entry.workstation.newTaskLink);
  }

  async function handleLaunch({ url: destination, files, targetBinding }) {
    if (files?.length) setImportFiles(files);
    const url = launchUrl(destination);
    if (files?.length && !url?.searchParams.has("task")) {
      if (active.current && active.current.client.workstation.homePath === location.pathname &&
        (localEntry || location.pathname !== "/")) {
        switchTo({ workstation: active.current.client.workstation, name: active.current.name },
          active.current.client.workstation.newTaskLink);
      } else if (documentUrl() !== chooseWorkstationLink) pushUrl(chooseWorkstationLink);
      return;
    }
    if (!url) return;
    const current = active.current;
    const next = url.pathname + url.search + url.hash;
    setLaunchNotice("");
    if (current?.client.workstation.homePath === url.pathname) {
      if (targetBinding && targetBinding !== current.client.workstation.targetBinding) {
        setLaunchNotice("通知的原目标绑定已失效。请检查工作机连接。");
        return;
      }
      if (next !== documentUrl()) pushUrl(next, current);
      window.dispatchEvent(new Event("windrose-launch"));
      return;
    }
    if (initial.gateway && url.pathname === "/") {
      if (next !== documentUrl()) pushUrl(next);
      if (url.searchParams.has("history")) focusSearch(value => value + 1);
      return;
    }
    const entry = url.pathname === "/" ? localEntry :
      (await loadDirectory()).find(item => item.workstation.homePath === url.pathname);
    if (current !== active.current) return;
    if (!entry || (targetBinding && targetBinding !== entry.workstation.targetBinding)) {
      setLaunchNotice("无法打开该任务的工作机，请检查远端连接。");
      return;
    }
    switchTo(entry, next);
  }

  async function reloadWorkspace() {
    if (updating.current) return;
    const writeSnapshot = () => {
      let epoch = 0;
      let busy = false;
      for (const client of clients.values()) {
        epoch += client.getWriteEpoch();
        busy ||= client.getWriting() || Boolean(client.getUploadingImage());
      }
      return { epoch, busy };
    };
    const before = writeSnapshot();
    if (before.busy) {
      setLaunchNotice("请等待正在进行的上传或提交结束。");
      return;
    }
    updating.current = true;
    try {
      await updateAction?.();
      const saved = new Set();
      const afterActivation = writeSnapshot();
      if (afterActivation.busy || afterActivation.epoch !== before.epoch) {
        setLaunchNotice("更新已就绪。请完成刚开始的上传或提交后重新打开。");
        return;
      }
      const keepText = keepTextDrafts();
      const keepSettings = keepDispatchDrafts();
      if (keepText || keepSettings) {
        await Promise.allSettled(Array.from(clients.values()).flatMap(client => Array.from(client.drafts.current,
          async ([key, draft]) => {
            if (keepSettings && draft.dispatch) {
              await client.dispatchDraftJournal.record(key, draft.revision, draft.instruction ?? "", draft.dispatch, draft.contextReview, draft);
            } else if (keepText && draft.instruction) {
              await client.draftJournal.record(key, draft.revision, draft.instruction, undefined, draft.contextReview, draft);
            } else return;
            saved.add(draft.revision);
          })));
      }
      const afterSaving = writeSnapshot();
      if (afterSaving.busy || afterSaving.epoch !== before.epoch) {
        setLaunchNotice("更新已就绪。请完成刚开始的上传或提交后重新打开。");
        return;
      }
      const unsaved = Boolean(currentChooserInstruction.current || currentImportFiles.current?.length) ||
        Array.from(clients.values()).some(client => Array.from(client.drafts.current.values())
          .some(draft => draft.image || ((draft.instruction || draft.dispatch) && !saved.has(draft.revision))));
      if (unsaved && !window.confirm("刷新会清除未保存的输入、截图或交接预览。确定更新？")) return;
      location.reload();
    } catch (error) {
      setLaunchNotice(error.message);
    } finally {
      updating.current = false;
    }
  }

  useEffect(() => {
    let disposed = false;
    let stopLaunch;
    let stopUpdates;
    void pwaRuntime().then(runtime => {
      if (!runtime || disposed) return;
      stopLaunch = runtime.consumeLaunch(handleLaunch, (key, message) => {
        setPwaLaunchNotices(current => current.get(key) === message ? current : new Map(current).set(key, message));
      });
      stopUpdates = runtime.subscribeWorkerUpdates(activateUpdate => setUpdateAction(() => activateUpdate));
    });
    return () => {
      disposed = true;
      stopLaunch?.();
      stopUpdates?.();
    };
  }, []);

  const client = target?.client;
  const entry = client && workstations.find(item => item.key === client.workstation.storageKey(""));
  const showOverview = view === "overview";
  const showPicker = view === "choose";
  const pinnedSummaries = usePinnedTaskSummaries({
    targets: showOverview ? workstations.flatMap(workstation => {
      const snapshot = snapshots.get(workstation.key) ?? paused.get(workstation.key);
      if (!snapshot) return [];
      return [{
        key: workstation.key, uuid: snapshot.workstationUuid, read: workstation.readSidebarTasks,
        snapshot, recentTasks: sidebarRecentTasks(snapshot), lifecycleEvent: taskLifecycleEvents.get(snapshot.workstationUuid),
        overview: true, paused: paused.has(workstation.key),
      }];
    }) : [],
    taskPins,
    lifecycle: sidebarLifecycle,
  });
  const archiveMachines = showOverview ? workstations.filter(machine => lifecycleSnapshot(machine.key)) : [];
  const archiveTarget = archiveMachines.find(machine => machine.key === archiveMachine?.key &&
    lifecycleSnapshot(machine.key).workstationUuid === archiveMachine.workstationUuid);
  function selectArchiveMachine(machine) {
    setArchiveFailure(null);
    setArchiveMachine({ key: machine.key, workstationUuid: lifecycleSnapshot(machine.key).workstationUuid });
  }
  const openOverviewArchive = archiveMachines.length > 0 ? () => {
    const selected = archiveMachines.find(machine => machine.key === (overviewSelection || entry?.key));
    selectArchiveMachine(selected ?? archiveMachines[0]);
  } : undefined;
  function archiveFeedback(target) {
    if (!archiveFailure || (target && (target.key !== archiveFailure.workstation.key ||
        target.workstationUuid !== archiveFailure.workstationUuid))) return null;
    const { workstation, item, action, workstationUuid, message, retryCommand } = archiveFailure;
    return <div className="notice" role="status">
      {message}
      {retryCommand && <button type="button" className="quiet" disabled={archiveWrite}
        onClick={() => void changeLifecycle(workstation, item, action, workstationUuid, retryCommand)}>重试原操作</button>}
    </div>;
  }
  const taskSearch = sidebarFilter.trim().toLocaleLowerCase();
  const taskFilter = <label className="task-search">
    <span className="sr-only">筛选最近任务</span>
    <Search className="search-mark" size={14} aria-hidden="true" />
    <input type="search" value={sidebarFilter} onChange={event => setSidebarFilter(event.target.value)}
      placeholder="筛选最近任务" />
  </label>;
  const overviewTasks = showOverview
    ? <OverviewTaskNavigation workstations={workstations} snapshots={snapshots} pinnedSummaries={pinnedSummaries} taskHref={taskHref}
        onOpenTask={openOverviewTask} taskSearch={taskSearch} archiveRow={archiveRow} taskPins={taskPins} getLifecycleFacts={sidebarLifecycle.getFacts} />
    : null;
  const currentEntry = client && { workstation: client.workstation, name: entry?.name ?? target.name };
  const pendingSource = overviewSource ?? target;
  const newTaskEntry = showOverview ? overviewNewTaskEntry() : currentEntry;
  const newTaskHref = newTaskEntry?.workstation.newTaskLink ?? chooseWorkstationLink;
  const newTaskFromMenu = () => newTaskLinkRef.current?.click();
  const crossSearchCommand = { id: "search", label: "跨机搜索", keywords: "任务 指令 结果", run: searchOverview };
  const historyCommand = client && !showPicker && blockedHistoryClient !== client ? {
    id: "history", label: historyLabel(client.workstation), keywords: "搜索 任务",
    run: () => historyButtonRef.current?.click(),
  } : null;
  const commands = [
    showWorkstation ? historyCommand : crossSearchCommand,
    { id: "new-task", label: "新任务", keywords: "新建 创建", shortcut: shortcutLabel(shortcuts.newTask), run: newTaskFromMenu },
    showWorkstation ? crossSearchCommand : historyCommand,
    !showOverview && { id: "overview", label: "返回总览", run: openOverview },
  ].filter(Boolean);
  const commandMenuTrigger = <CommandMenuButton onClick={() => setCommandMenuMode("commands")} />;
  function dismissPwaLaunchNotice(key) {
    setPwaLaunchNotices(current => {
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }
  const pwaLaunchFeedback = pwaLaunchNotices.size > 0 && Array.from(pwaLaunchNotices, ([key, message]) =>
    <WorkspaceNotice key={key} title={message} action={
      <button type="button" className="quiet" aria-label="关闭提示" onClick={() => dismissPwaLaunchNotice(key)}>关闭</button>}>
      <p>{message}</p>
    </WorkspaceNotice>);
  return <div className="workspace-shell" ref={shell}>
    <SidebarResize />
    {client ? <WorkspaceContext.Provider value={client}>
      <WorkstationPage key={client.workstation.storageKey("")} client={client} name={entry?.name ?? target.name} directory={directory}
      loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry} reopenTarget={reopenTarget}
      pushUrl={pushUrl} isActiveClient={isActiveClient} getRouteVisit={() => routeVisit.current}
      importFiles={importFiles} setImportFiles={setImportFiles}
      updateAction={updateAction} reloadWorkspace={reloadWorkspace} launchNotice={launchNotice} pwaLaunchFeedback={pwaLaunchFeedback}
      visible={showWorkstation} workstationContent={workstationContent}
      overviewActive={showOverview} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
      commandMenuTrigger={commandMenuTrigger} newTaskLinkRef={newTaskLinkRef} historyButtonRef={historyButtonRef}
      setBlockedHistoryClient={setBlockedHistoryClient}
      onOpenOverview={openOverview} newTaskHref={newTaskHref}
      onNewTask={projectId => openNewTask(newTaskEntry, { projectId: showOverview ? undefined : projectId })}
      onNavigateWorkstation={url => switchTo(currentEntry, url)}
      onRouteChange={onRouteChange} onTaskLifecycleChange={(workstationUuid, receipt) => taskLifecycleChanged(client.workstation.storageKey(""), workstationUuid, receipt)}
      onWorkstationUpdate={() => refreshOverview(client.workstation.storageKey(""))}
      historyQueue={historyQueue} lifecycleRevisions={lifecycleRevisions} taskLifecycleEvents={taskLifecycleEvents} sidebarLifecycle={sidebarLifecycle}
      onWorkstationChange={(key, content) => openNewTask(workstations.find(item => item.key === key), { content })}
      selectableWorkstations={selectableWorkstations}
      newTaskSeed={newTaskSeed?.key === entry?.key ? newTaskSeed : null} onConsumeNewTaskSeed={consumeNewTaskSeed}
      searchMatch={searchMatch} overviewTasks={overviewTasks} overviewAccessLost={reachability.get(entry?.key) === "access-lost"}
      onOpenOverviewArchive={openOverviewArchive}
      overviewQueuedCount={snapshots.get(entry?.key)?.queuedCount}
      overviewNeedsCheckCount={snapshots.get(entry?.key)?.needsCheckCount} taskFilter={taskFilter} taskSearch={taskSearch} taskPins={taskPins} />
    </WorkspaceContext.Provider> : <aside className={`sidebar${sidebarOpen ? " is-open" : ""}`} id="task-sidebar" aria-label="任务侧栏">
      <div className="sidebar-header"><a href={overviewLink} className="brand" onClick={event => followLink(event, openOverview)}>
        <BrandMark />Windrose</a><SidebarCollapseButton /></div>
      <div className="sidebar-actions">
        <a ref={newTaskLinkRef} href={newTaskHref} className="new-task-button" aria-keyshortcuts={newTaskKeyshortcuts}
          onClick={event => followLink(event, () => openNewTask(newTaskEntry))}>
          <Plus size={16} aria-hidden="true" />新任务<kbd aria-hidden="true">{shortcutLabel(shortcuts.newTask)}</kbd>
        </a>
        {commandMenuTrigger}
        <a href={overviewLink} className="tools-nav" aria-current={showOverview ? "page" : undefined}
          onClick={event => followLink(event, openOverview)}>
          <LayoutDashboard size={16} aria-hidden="true" />总览
        </a>
      </div>
      <div className="sidebar-scroll">
        <div className="sidebar-filter">{taskFilter}</div>
        {overviewTasks}
      </div>
      <SidebarManageNav items={[
        openOverviewArchive && { key: "archive", label: "归档", name: "已归档任务", icon: Archive, dialog: true, onClick: openOverviewArchive },
      ]} />
      <footer className="sidebar-footer">
        {directory?.session && <GatewayLogout />}
        <ThemeToggle />
      </footer>
    </aside>}
    <main className="overview-frame" hidden={!showOverview}>
      <div className="overview-mobile-nav">
        <button type="button" className="sidebar-toggle quiet" aria-controls="task-sidebar"
          aria-expanded={sidebarOpen} onClick={() => toggleSidebar(setSidebarOpen)}>
          <PanelLeft size={14} aria-hidden="true" />工作台菜单
        </button>
        {showOverview && pendingSource && <OverviewPendingShortcuts source={pendingSource} onOpen={switchTo}
          key={pendingSource.client.workstation.storageKey("")} />}
      </div>
      {updateAction && <div className="notice workbench-notice" role="status">更新可用。
        <button type="button" className="quiet" onClick={reloadWorkspace}>更新并重开</button>
      </div>}
      {launchNotice && <div className="notice workbench-notice" role="status">{launchNotice}</div>}
      {directory?.retry && <div className="workbench-notice">
        <button type="button" className="quiet" onClick={loadDirectory}>重试工作机列表</button>
      </div>}
      {showOverview && !archiveTarget && archiveFailure?.action === "archive" && archiveFailure.retryCommand && archiveFeedback()}
      <WorkspaceOverview workstations={workstations} active={showOverview} chooserActive={showPicker} onOpenTask={openOverviewTask}
        selection={overviewSelection} onSelectionChange={setOverviewSelection}
        onNewTask={() => openNewTask(newTaskEntry)}
        taskHref={taskHref} searchFocus={searchFocus} directoryMessage={directory?.message}
        archiveRow={archiveRow} lifecycleRevisions={lifecycleRevisions} overviewRefreshes={overviewRefreshes}
        historyQueue={historyQueue} onReachabilityChange={onReachabilityChange} onSnapshotsChange={onSnapshotsChange} />
    </main>
    <main className="workspace target-picker-page" hidden={!showPicker}>
      <header className="workspace-topbar">
        <a href={overviewLink} className="quiet" onClick={event => followLink(event, openOverview)}>
          <ChevronLeft size={14} aria-hidden="true" />总览
        </a>
        <button type="button" className="sidebar-toggle quiet" aria-label="任务列表" aria-controls="task-sidebar"
          aria-expanded={sidebarOpen} onClick={() => toggleSidebar(setSidebarOpen)}>
          <PanelLeft size={14} aria-hidden="true" />任务
        </button>
        <h1 className="workspace-title">新任务</h1></header>
      <div className="workspace-scroll">
        <div className="conversation">
          <section className="target-picker">
            <WorkstationPicker entries={selectableWorkstations} value="" onChange={key => openNewTask(
              workstations.find(item => item.key === key), { content: { instruction: chooserInstruction }, fromChooser: true })} />
            <label>任务指令
              <textarea value={chooserInstruction} maxLength={instructionLimit}
                onChange={event => setChooserInstruction(event.target.value)} placeholder="可先输入，再选择工作机。" />
            </label>
            {importFiles?.length > 0 && <p className="muted">选择工作机和项目后预览导入内容。</p>}
            {directory?.message && <p className="muted" role="status">{directory.message}</p>}
          </section>
        </div>
      </div>
    </main>
    {(!client || !showWorkstation) && pwaLaunchFeedback && <div className="pwa-launch-toast-anchor">
      <WorkspaceToastAnchor visible hasNotices>{pwaLaunchFeedback}</WorkspaceToastAnchor>
    </div>}
    {!client && sidebarOpen && <button type="button" className="sidebar-scrim" aria-label="关闭任务列表"
      tabIndex={-1} onClick={() => setSidebarOpen(false)} />}
    {archiveTarget && <ArchivedTasks key={JSON.stringify(archiveMachine)} open busy={archiveWrite} workstationUuid={archiveMachine.workstationUuid}
      onClose={() => setArchiveMachine(null)} request={archiveTarget.request}
      revision={`${lifecycleRevisions.get(archiveMachine.workstationUuid) ?? 0}:${archiveRevisions.get(archiveTarget.key) ?? 0}`}
      historyQueue={historyQueue}
      projectNames={new Map(lifecycleSnapshot(archiveTarget.key).projects?.map(project => [project.id, project.name]))}
      taskHref={id => taskHref(archiveTarget.key, id)}
      onNavigate={(event, id) => followLink(event, () => {
        setArchiveMachine(null);
        openOverviewTask(archiveTarget.key, id);
      })}
      onChange={(item, action) => void changeLifecycle(archiveTarget, item, action, archiveMachine.workstationUuid)}
      workstationPicker={<label className="overview-archive-machine">
        工作机
        <select value={archiveTarget.key} disabled={archiveWrite} onChange={event => {
          selectArchiveMachine(archiveMachines.find(machine => machine.key === event.target.value));
        }}>
          {archiveMachines.map(machine => <option key={machine.key} value={machine.key}>{machine.name}</option>)}
        </select>
      </label>}
      feedback={archiveFeedback(archiveMachine)} />}
    <CommandMenu mode={commandMenuMode} onModeChange={setCommandMenuMode} commands={commands} onNewTask={newTaskFromMenu} />
  </div>;
}
