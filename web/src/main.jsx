import { dispatchTargets, sameTargetKind } from "./dispatch-targets.js";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Archive from "lucide-react/icons/archive";
import ChevronLeft from "lucide-react/icons/chevron-left";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import PanelLeft from "lucide-react/icons/panel-left";
import Plus from "lucide-react/icons/plus";
import { BrandMark, SidebarCollapseButton, SidebarManageNav, ThemeToggle, toggleSidebar } from "./sidebar-chrome.jsx";
import { ArchivedTasks } from "./archived-tasks.jsx";
import { notifyError, WorkspaceToastAnchor } from "./components/ui/toast.jsx";
import { changeOverviewTaskLifecycle, confirmTaskArchive, renameOverviewTask } from "./task-lifecycle.js";
import { deleteTaskPrompt } from "./context-menu-model.js";
import { OverviewTaskNavigation, sidebarRecentTasks } from "./overview-sidebar.jsx";
import { CommandMenu, CommandMenuButton } from "./command-menu.jsx";
import { ContextMenuHost, resetContextMenu } from "./context-menu.jsx";
import { instructionLimit } from "./composer-draft.js";
import { matchesShortcut, shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";
import { SidebarResize } from "./sidebar-resize.jsx";
import { useSidebarTaskPins } from "./sidebar-task-pins.jsx";
import { usePinnedTaskSummaries } from "./sidebar-pinned-summaries.jsx";
import { compareSidebarObservations, nextSidebarRequest, sidebarObservation } from "./sidebar-task-order.js";
import { WorkspaceOverview } from "./workspace-overview.jsx";
import { createHistoryRequestQueue } from "./workspace-overview.js";
import "./registry.css";
import { keepDispatchDrafts, keepTextDrafts } from "./pwa-drafts.js";
import { pwaRuntime } from "./pwa-runtime.js";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";
import { publicWorkstationEntries, remoteWorkstationEntries, workstationHistoryState, workstationScope, workspaceFromHistory } from "./workstation-scope.js";
import { WorkspaceContext } from "./workspace-context.js";
import { createWorkspaceClient } from "./workspace-client.js";
import { chooseWorkstationLink, documentUrl, followLink, GatewayLogout, historyFromLocation, historyLabel,
  newTaskKeyshortcuts, overviewLink, PendingShortcutLinks, taskDisplayTitle, uuidPattern, WorkstationPicker,
  SidebarFilterProvider, SidebarTaskFilter, workstationUnavailable, workspaceView } from "./workspace-navigation.jsx";
import { WorkstationPage } from "./workstation-page.jsx";
import { mergeRequestLink } from "./session-move.js";
import { WorkspaceNotice } from "./workspace-notice.jsx";
import { parseApprovalLink } from "./approval-link.js";

// Keep row handlers stable while reading the latest committed permissions and task state.
function useCommittedCallback(callback) {
  const latest = useRef(callback);
  useLayoutEffect(() => { latest.current = callback; }, [callback]);
  return useCallback((...args) => latest.current(...args), []);
}

function withSidebarDeletionFacts(facts, deleted) {
  if (!deleted?.size) return facts;
  const merged = new Map(facts);
  for (const id of deleted) {
    if (merged.get(id)?.lifecycle !== "deleted") merged.set(id, sidebarObservation("deleted"));
  }
  return merged;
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
  const approval = parseApprovalLink(url);
  if (task !== null && !uuidPattern.test(task)) return null;
  if (url.hash && !/^#(?:result|assignment)-[a-zA-Z0-9-]+$/.test(url.hash)) return null;
  if (approval?.invalid) return null;
  if ([...url.searchParams.keys()].some(key => !["task", "tools", "pa", "history", "new", "import", "approval", "assignment", "workstation"].includes(key))) return null;
  if (approval) {
    url.searchParams.set("assignment", approval.assignmentId);
    url.hash = `assignment-${approval.assignmentId}`;
  }
  return url;
}

function createWorkspaceClients() {
  const clients = new Map();
  function clientFor(workstation) {
    const key = workstation.storageKey("");
    if (!clients.has(key)) clients.set(key, createWorkspaceClient(workstation, draftMaps));
    return clients.get(key);
  }

  function draftMaps() {
    return Array.from(clients.values(), client => client.drafts.current);
  }

  return { clients, clientFor };
}

function loadWorkstationContent() {
  return import("./workstation-content.jsx");
}

async function readDirectory(localEntry, clientFor) {
  if (localEntry) {
    const data = await clientFor(localEntry.workstation).api("/api/remote-workstations");
    const instances = remoteWorkstationEntries(data);
    return { instances, message: data.configured && !instances.length ? "暂无可用的远端工作机。" : "" };
  }
  const response = await fetch("/api/instances", { cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw Object.assign(new Error(`无法读取工作机列表（HTTP ${response.status}）`),
    { status: response.status });
  const instances = publicWorkstationEntries(await response.json());
  return { instances, session: response.headers.get("X-Windrose-Session") === "1",
    message: instances.length ? "" : "暂无登记的工作机。" };
}

async function reloadWorkspaceSafely({ clients, updating, setLaunchNotice, updateAction, currentChooserInstruction, currentImportFiles }) {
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
          const [kind] = JSON.parse(key);
          if (kind === "external" || kind === "fork") return;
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
      Array.from(clients.values()).some(client => client.externalDraft || Array.from(client.drafts.current.values())
        .some(draft => draft.image || ((draft.instruction || draft.dispatch) && !saved.has(draft.revision))));
    if (unsaved && !window.confirm("刷新会清除未保存的输入、截图或交接预览。确定更新？")) return;
    location.reload();
  } catch (error) {
    setLaunchNotice(error.message);
  } finally {
    updating.current = false;
  }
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
  const [{ clients, clientFor }] = useState(createWorkspaceClients);
  const [localEntry] = useState(() => initial.gateway ? null : { workstation: workstationScope("/"), name: null });
  const [target, setTarget] = useState(() => initial.gateway && !initial.workstation.instanceId
    ? null : { client: clientFor(initial.workstation), name: initial.name });
  const active = useRef(target);
  const [directory, setDirectory] = useState(null);
  const directoryRef = useRef(directory);
  useLayoutEffect(() => { directoryRef.current = directory; }, [directory]);
  const [routeVisitSnapshot, setRouteVisitSnapshot] = useState(() => ({
    url: documentUrl(), view: workspaceView(initial.gateway),
  }));
  const { view } = routeVisitSnapshot;
  const showWorkstation = view === "workstation";
  const [workstationContent, setWorkstationContent] = useState(null);
  const routeVisit = useRef(routeVisitSnapshot);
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
  const taskPins = useSidebarTaskPins();
  const [taskLifecycleEvents, setTaskLifecycleEvents] = useState(() => new Map());
  const [renderedSidebarFacts, setSidebarFacts] = useState(() => new Map());
  const sidebarFacts = useRef(renderedSidebarFacts);
  const [overviewSource, setOverviewSource] = useState(null);
  const [searchFocus, focusSearch] = useState(() => Number(initial.gateway && historyFromLocation()));
  const [overviewRefreshes, setOverviewRefreshes] = useState(() => new Map());
  const [historyQueue] = useState(() => createHistoryRequestQueue());
  const [overviewSelection, setOverviewSelection] = useState(null);
  const [reachability, setReachability] = useState(() => new Map());
  const [{ snapshots, paused, displaySnapshots }, setOverviewSnapshots] = useState(() => ({
    snapshots: new Map(), paused: new Map(), displaySnapshots: new Map(),
  }));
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
  const [lastNewKey, setLastNewKey] = useState(null);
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

  function historyState(next) {
    return localEntry && next ? workstationHistoryState(next.client.workstation, next.name) : null;
  }

  function onRouteChange() {
    const url = documentUrl();
    const nextView = workspaceView(initial.gateway);
    if (routeVisit.current.url !== url) {
      resetContextMenu();
      if (nextView === "overview" && routeVisit.current.view === "workstation" && active.current) {
        const { client, name } = active.current;
        const exactKey = client.workstation.storageKey("");
        const directoryName = directoryRef.current?.instances?.find(entry => entry.workstation.storageKey("") === exactKey)?.name;
        setOverviewSource({ client, name: directoryName ?? name });
      }
      routeVisit.current = { url, view: nextView };
      setRouteVisitSnapshot(routeVisit.current);
    }
    setSearchMatch(searchByLocation.current.get(url) ?? null);
  }

  function rememberNewTarget(next) {
    if (!next || documentUrl() !== next.client.workstation.newTaskLink) return;
    setLastNewKey(next.client.workstation.storageKey(""));
  }

  function pushUrl(url, next, match = null) {
    if (next === undefined) next = active.current;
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

  useLayoutEffect(() => {
    if (localEntry && location.pathname === "/index.html") {
      history.replaceState(historyState(active.current), "", "/" + location.search + location.hash);
    }
    if (active.current) {
      active.current.client.lastUrl = documentUrl();
      rememberNewTarget(active.current);
    }
    if (localEntry) history.replaceState(historyState(active.current), "");
    function syncRoute() {
      const { pathname } = location;
      const current = active.current;
      onRouteChange();
      let entry;
      if (localEntry) entry = workspaceFromHistory(pathname, history.state);
      else if (pathname.startsWith("/w/")) {
        entry = directoryRef.current?.instances?.find(item => item.workstation.homePath === pathname);
        if (!entry) {
          try {
            entry = { workstation: workstationScope(pathname), name: null };
          } catch {
            return;
          }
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

  async function loadDirectory(refresh = false) {
    if (refresh === true && directoryRequest.current) await directoryRequest.current;
    if (directoryRequest.current) return directoryRequest.current;
    setDirectory(previous => ({ ...previous, loading: true, message: "正在读取工作机…" }));
    directoryRequest.current = readDirectory(localEntry, clientFor).then(next => {
      setDirectory(next);
      return next.instances;
    }).catch(error => {
      setDirectory(previous => ({ ...previous,
        ...([401, 403].includes(error.status) ? { instances: [] } : {}),
        message: error.message, loading: false, retry: true,
      }));
      return [];
    }).finally(() => {
      directoryRequest.current = null;
    });
    return directoryRequest.current;
  }

  useEffect(() => { void loadDirectory(); }, []);
  useEffect(() => {
    if (!showWorkstation || workstationContent !== null) return;
    let disposed = false;
    void loadWorkstationContent().then(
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
  }, [localEntry, target, directory?.instances, clientFor]);
  const selectableWorkstations = workstations.map(entry => ({
    ...entry, status: reachability.get(entry.key),
    overviewWorkstationUuid: (snapshots.get(entry.key) ?? paused.get(entry.key))?.workstationUuid,
  }));
  const handoffTargets = useRef(selectableWorkstations);
  useLayoutEffect(() => { handoffTargets.current = selectableWorkstations; }, [selectableWorkstations]);

  const onReachabilityChange = useCallback(statuses => {
    setReachability(previous => previous.size === statuses.size &&
      [...statuses].every(([key, value]) => previous.get(key) === value) ? previous : statuses);
  }, []);

  const onSnapshotsChange = useCallback((next, paused, displaySnapshots) => {
    for (const [key, snapshot] of next) clients.get(key)?.taskStatuses.observe(snapshot.snapshotAt);
    setOverviewSnapshots({ snapshots: next, paused, displaySnapshots });
  }, [clients]);

  const lifecycleSnapshot = useCallback(key => {
    const snapshot = snapshots.get(key);
    return snapshot?.capabilities?.taskLifecycle === true && uuidPattern.test(snapshot.workstationUuid)
      ? snapshot : null;
  }, [snapshots]);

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
      return withSidebarDeletionFacts(sidebarFacts.current.get(uuid), taskPins.deletedByUuid.get(uuid));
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
  // Async reads use the live ref above. Rendered lists depend on the committed facts and pin deletions.
  const getLifecycleFacts = useCallback(uuid =>
    withSidebarDeletionFacts(renderedSidebarFacts.get(uuid), taskPins.deletedByUuid.get(uuid)),
  [renderedSidebarFacts, taskPins.deletedByUuid]);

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
    return await changeOverviewTaskLifecycle(destination, workstationUuid, item.taskId, action, retryCommand).then(receipt => {
      destination.taskLifecycleChanged(receipt);
      taskLifecycleChanged(workstation.key, workstationUuid, receipt);
      return receipt;
    }).catch(error => {
      const failure = { workstation, item, action, workstationUuid, message: error.message, retryCommand: error.command };
      setArchiveFailure(failure);
      if (action === "archive") notifyError(error.message);
      const status = (error.cause ?? error).status;
      if (status === 404 || status === 409) {
        refreshOverview(workstation.key);
        refreshArchive(workstation.key);
      }
    }).finally(() => {
      archiveWriting.current = false;
      setArchiveWrite(false);
    });
  }

  const archiveState = useCallback((surface, workstation, item, expectedUuid) => {
    const snapshot = lifecycleSnapshot(workstation.key);
    const archiveUuid = snapshot?.workstationUuid === expectedUuid ? expectedUuid : undefined;
    return {
      archiveUuid,
      archiveBusy: archiveWrite || item.pinnedSummaryStale,
      archiveOpen: Boolean(archiveUuid && openArchiveRow === JSON.stringify([surface, workstation.key, archiveUuid, item.taskId])),
    };
  }, [lifecycleSnapshot, archiveWrite, openArchiveRow]);

  const onArchiveOpenChange = useCallback((surface, key, uuid, taskId, expanded) => {
    setOpenArchiveRow(expanded ? JSON.stringify([surface, key, uuid, taskId]) : null);
  }, []);

  const onOverviewArchive = useCommittedCallback((workstation, item, uuid) => {
    if (!confirmTaskArchive(taskDisplayTitle(item))) return;
    setOpenArchiveRow(null);
    void changeLifecycle(workstation, item, "archive", uuid);
  });

  const onToggleOverviewPin = useCommittedCallback(taskPins.togglePin);

  // Context-menu actions on overview rows and cards. A workstation deletes only
  // archived tasks, so an active one is archived first.
  const onOverviewDelete = useCommittedCallback(async (workstation, item, uuid) => {
    if (!window.confirm(deleteTaskPrompt(taskDisplayTitle(item), false))) return;
    setOpenArchiveRow(null);
    const archived = await changeLifecycle(workstation, item, "archive", uuid);
    if (archived?.lifecycle !== "archived") return;
    const deleted = await changeLifecycle(workstation, item, "delete", uuid);
    if (deleted?.lifecycle !== "deleted") notifyError("任务已归档，删除未完成。可在「已归档任务」中删除或恢复。");
  });

  const onOverviewRename = useCommittedCallback(async (workstation, item, uuid, title, expectedTitle) => {
    const snapshot = lifecycleSnapshot(workstation.key);
    if (!snapshot || snapshot.workstationUuid !== uuid) throw new Error("无法确认原工作机身份，请重新打开任务列表后再操作。");
    const receipt = await renameOverviewTask(clientFor(workstation.workstation), uuid, item.taskId, title, expectedTitle);
    refreshOverview(workstation.key);
    return receipt;
  });

  const onOverviewMerge = useCommittedCallback((workstation, item) => {
    const entry = workstations.find(candidate => candidate.key === workstation.key);
    if (entry) switchTo(entry, mergeRequestLink(entry.workstation.taskLink(item.taskId), location.href));
  });

  const overviewTaskMenu = useMemo(() => ({
    remove: onOverviewDelete, rename: onOverviewRename, merge: onOverviewMerge,
    canRename: key => lifecycleSnapshot(key)?.capabilities?.taskTitleEditing === true,
    canMerge: key => lifecycleSnapshot(key)?.capabilities?.sessionMove === true,
  }), [onOverviewDelete, onOverviewRename, onOverviewMerge, lifecycleSnapshot]);

  function openOverview() {
    if (localEntry) switchTo(localEntry, overviewLink);
    else if (documentUrl() !== overviewLink) pushUrl(overviewLink);
    setSidebarOpen(false);
  }

  function searchOverview() {
    openOverview();
    focusSearch(value => value + 1);
  }

  const taskHref = useCallback((key, taskId, anchor, approval) =>
    workstations.find(entry => entry.key === key)?.workstation.taskLink(taskId, anchor?.replace(/^#/, ""),
      approval?.requestId, approval?.workstationUuid) ?? overviewLink,
  [workstations]);

  const openOverviewTask = useCommittedCallback((key, taskId, hash, query, item, approval) => {
    const entry = workstations.find(item => item.key === key);
    if (!entry) return;
    entry.taskStatuses.dismiss(item);
    const anchor = hash?.replace(/^#/, "") || "";
    switchTo(entry, entry.workstation.taskLink(taskId, anchor, approval?.requestId, approval?.workstationUuid),
      anchor && query ? { taskId, anchor, query } : null);
  });

  function canOpenNewTask(entry) {
    return !workstationUnavailable(reachability.get(entry.workstation.storageKey("")));
  }

  const lastNewEntry = view === "overview" && workstations.find(item => item.key === lastNewKey);
  const overviewDrafts = lastNewEntry ? clientFor(lastNewEntry.workstation).drafts : null;
  const hasProjectDraft = useSyncExternalStore(
    listener => overviewDrafts?.subscribe(listener) ?? (() => {}),
    () => overviewDrafts?.hasProjectDraft() ?? false,
  );

  function overviewNewTaskEntry() {
    const selected = workstations.find(item => item.key === overviewSelection);
    if (selected) return ["online", "busy"].includes(reachability.get(selected.key)) ? selected : null;
    if (lastNewEntry && hasProjectDraft && canOpenNewTask(lastNewEntry)) return lastNewEntry;
    if (!directory?.instances || directory.retry || directory.loading || workstations.length !== 1) return null;
    const [only] = workstations;
    return reachability.get(only.key) === "online" ? only : null;
  }

  function replaceTransfer(client, message) {
    const previous = client.externalDraft;
    if (!previous) return true;
    if (!window.confirm(message)) return false;
    const key = JSON.stringify(["external", previous.key, previous.projectId]);
    if (client.clearExternalDraft(key)) client.draftCleared(key);
    return true;
  }

  function openNewTask(entry, { projectId, kind, content, fromChooser = false } = {}) {
    if (!entry || !canOpenNewTask(entry)) {
      if (documentUrl() !== chooseWorkstationLink) pushUrl(chooseWorkstationLink);
      setSidebarOpen(false);
      return;
    }
    // Back/forward navigation restores transfers through switchTo. A new
    // ordinary request must not inherit a previous transfer's fixed material.
    if (!replaceTransfer(clientFor(entry.workstation),
      "目标机有未提交的跨机交接。放弃这份交接草稿并新建普通任务？取消会保留两份输入。")) return;
    setNewTaskSeed({ key: entry.workstation.storageKey(""), projectId, kind, content, fromChooser });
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

  function reloadWorkspace() {
    return reloadWorkspaceSafely({ clients, updating, setLaunchNotice, updateAction, currentChooserInstruction, currentImportFiles });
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
  const entryKey = entry?.key;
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
  const overviewTasks = showOverview
    ? <OverviewTaskNavigation workstations={workstations} snapshots={snapshots} displaySnapshots={displaySnapshots}
        pinnedSummaries={pinnedSummaries} taskHref={taskHref}
        onNewTask={(key, projectId, kind) => openNewTask(workstations.find(item => item.key === key), { projectId, kind })}
        onOpenTask={openOverviewTask} archiveState={archiveState} onArchive={onOverviewArchive} taskMenu={overviewTaskMenu}
        onArchiveOpenChange={onArchiveOpenChange} taskPins={taskPins} onTogglePin={onToggleOverviewPin} getLifecycleFacts={getLifecycleFacts} />
    : null;
  const currentEntry = client && { workstation: client.workstation, name: entry?.name ?? target.name };
  const pendingSource = overviewSource ?? target;
  const newTaskEntry = showOverview ? overviewNewTaskEntry() : currentEntry;
  const onNewOverviewTask = useCommittedCallback(() => openNewTask(newTaskEntry));
  const newTaskHref = newTaskEntry?.workstation.newTaskLink ?? chooseWorkstationLink;
  const newTaskFromMenu = () => newTaskLinkRef.current?.click();
  const crossSearchCommand = { id: "search", label: "跨机搜索", keywords: "任务 指令 结果", run: searchOverview };
  const historyCommands = client && !showPicker && blockedHistoryClient !== client ? [{
    id: "history", label: historyLabel(client.workstation), keywords: "搜索 任务",
    run: () => historyButtonRef.current?.click(),
  }] : [];
  const commands = [
    ...(showWorkstation ? historyCommands : [crossSearchCommand]),
    { id: "new-task", label: "新任务", keywords: "新建 创建", shortcut: shortcutLabel(shortcuts.newTask), run: newTaskFromMenu },
    ...(showWorkstation ? [crossSearchCommand] : historyCommands),
    ...(showOverview ? [] : [{ id: "overview", label: "返回总览", run: openOverview }]),
  ];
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
  return <SidebarFilterProvider><div className="workspace-shell" ref={shell}>
    <SidebarResize />
    {client ? <WorkspaceContext.Provider value={client}>
      <WorkstationPage key={client.workstation.storageKey("")} client={client} name={entry?.name ?? target.name} directory={directory}
      loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry} reopenTarget={reopenTarget}
      pushUrl={pushUrl} isActiveClient={isActiveClient} getRouteVisit={() => routeVisit.current} routeVisitSnapshot={routeVisitSnapshot}
      importFiles={importFiles} setImportFiles={setImportFiles}
      updateAction={updateAction} reloadWorkspace={reloadWorkspace} launchNotice={launchNotice} pwaLaunchFeedback={pwaLaunchFeedback}
      visible={showWorkstation} workstationContent={workstationContent}
      overviewActive={showOverview} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
      commandMenuTrigger={commandMenuTrigger} newTaskLinkRef={newTaskLinkRef} historyButtonRef={historyButtonRef}
      setBlockedHistoryClient={setBlockedHistoryClient}
      onOpenOverview={openOverview} newTaskHref={newTaskHref}
      onNewTask={(projectId, kind) => openNewTask(newTaskEntry, { projectId: showOverview ? undefined : projectId, kind })}
      onNavigateWorkstation={url => switchTo(currentEntry, url)}
      onRouteChange={onRouteChange} onTaskLifecycleChange={(workstationUuid, receipt) => taskLifecycleChanged(client.workstation.storageKey(""), workstationUuid, receipt)}
      onWorkstationUpdate={() => refreshOverview(client.workstation.storageKey(""))}
      historyQueue={historyQueue} lifecycleRevisions={lifecycleRevisions} taskLifecycleEvents={taskLifecycleEvents} sidebarLifecycle={sidebarLifecycle} getSidebarFacts={getLifecycleFacts}
      onWorkstationChange={(key, content) => openNewTask(workstations.find(item => item.key === key), { content })}
      selectableWorkstations={selectableWorkstations}
      onNavigateExternal={(key, source) => {
        const entry = workstations.find(item => item.key === key);
        if (entry) switchTo(entry, entry.workstation.taskLink(source.taskId, `assignment-${source.assignmentId}`));
      }}
      onExternalHandoff={async (key, transfer, signal) => {
        const selected = handoffTargets.current.find(item => item.key === key);
        if (!selected || workstationUnavailable(selected.status)) throw new Error("目标工作机不可用，交接材料已保留。");
        const current = await selected.request("/api/bootstrap", { signal });
        if (signal?.aborted) return;
        const latest = handoffTargets.current.find(item => item.key === key);
        if (!latest || workstationUnavailable(latest.status) || current.workstationUuid !== transfer.workstationUuid ||
          current.capabilities?.externalHandoff !== true ||
          !dispatchTargets(current).some(project => project.id === transfer.projectId && sameTargetKind(project, transfer.kind) && !project.archived && !project.directoryUnavailable) ||
          !current.tools?.some(tool => tool.id === transfer.toolId && tool.available)) {
          throw new Error("目标工作机身份或项目工具已变化，交接材料已保留。");
        }
        const targetClient = clientFor(latest.workstation);
        if (!replaceTransfer(targetClient, "目标机当前窗口中还有未提交的交接草稿。是否替换它？")) return;
        targetClient.externalDraft = { ...transfer, key: crypto.randomUUID() };
        setNewTaskSeed({ key, projectId: transfer.projectId, content: { externalHandoff: transfer } });
        switchTo(latest, latest.workstation.newTaskLink);
      }}
      newTaskSeed={newTaskSeed?.key === entryKey ? newTaskSeed : null} onConsumeNewTaskSeed={consumeNewTaskSeed}
      searchMatch={searchMatch} overviewTasks={overviewTasks} overviewReachability={reachability.get(entryKey)}
      onOpenOverviewArchive={openOverviewArchive}
      overviewSnapshot={snapshots.get(entryKey) ?? paused.get(entryKey)}
      taskPins={taskPins} />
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
        <div className="sidebar-filter"><SidebarTaskFilter /></div>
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
        onNewTask={onNewOverviewTask}
        taskHref={taskHref} searchFocus={searchFocus} directoryMessage={directory?.message}
        archiveState={archiveState} onArchive={onOverviewArchive} onArchiveOpenChange={onArchiveOpenChange} taskMenu={overviewTaskMenu}
        lifecycleRevisions={lifecycleRevisions} overviewRefreshes={overviewRefreshes}
        historyQueue={historyQueue} onReachabilityChange={onReachabilityChange} onSnapshotsChange={onSnapshotsChange} />
    </main>
    <main className="workspace target-picker-page" hidden={!showPicker}>
      <header className="workspace-topbar">
        <a href={overviewLink} className="quiet overview-back" onClick={event => followLink(event, openOverview)}>
          <ChevronLeft size={14} aria-hidden="true" />总览
        </a>
        <button type="button" className="sidebar-toggle quiet" aria-label="任务列表" aria-controls="task-sidebar"
          aria-expanded={sidebarOpen} onClick={() => toggleSidebar(setSidebarOpen)}>
          <PanelLeft size={14} aria-hidden="true" />任务
        </button>
        <div className="workspace-heading">
          <p className="workspace-project">选择工作机</p>
          <h1 className="workspace-title">新任务</h1>
        </div>
      </header>
      <div className="workspace-scroll">
        <div className="conversation">
          <section className="new-task-stage">
            <header className="new-task-hero">
              <h2>要派发什么任务？</h2>
              <p className="muted">选择工作机后，再确认项目和工具。指令可以先写，会一起带过去。</p>
            </header>
            <div className="target-picker">
              <WorkstationPicker entries={selectableWorkstations} value="" onChange={key => openNewTask(
                workstations.find(item => item.key === key), { content: { instruction: chooserInstruction }, fromChooser: true })} />
              <label><span className="sr-only">任务指令</span>
                <textarea value={chooserInstruction} maxLength={instructionLimit}
                  onChange={event => setChooserInstruction(event.target.value)} placeholder="可先输入，再选择工作机。" />
              </label>
            </div>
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
      projectMutations={lifecycleSnapshot(archiveTarget.key).projectManagement === true
        ? clientFor(archiveTarget.workstation).projectMutations : undefined}
      onProjectSaved={() => refreshOverview(archiveTarget.key)}
      revision={`${lifecycleRevisions.get(archiveMachine.workstationUuid) ?? 0}:${archiveRevisions.get(archiveTarget.key) ?? 0}`}
      historyQueue={historyQueue}
      projectNames={new Map(dispatchTargets(lifecycleSnapshot(archiveTarget.key)).map(project => [project.id, project.name]))}
      taskHref={id => taskHref(archiveTarget.key, id)}
      onNavigate={(event, id) => followLink(event, () => {
        setArchiveMachine(null);
        openOverviewTask(archiveTarget.key, id);
      })}
      onChange={(item, action) => void changeLifecycle(archiveTarget, item, action, archiveMachine.workstationUuid)}
      workstationPicker={projectBusy => <label className="overview-archive-machine">
        工作机
        <select value={archiveTarget.key} disabled={archiveWrite || projectBusy} onChange={event => {
          selectArchiveMachine(archiveMachines.find(machine => machine.key === event.target.value));
        }}>
          {archiveMachines.map(machine => <option key={machine.key} value={machine.key}>{machine.name}</option>)}
        </select>
      </label>}
      feedback={archiveFeedback(archiveMachine)} />}
    <CommandMenu mode={commandMenuMode} onModeChange={setCommandMenuMode} commands={commands} onNewTask={newTaskFromMenu} />
    <ContextMenuHost />
  </div></SidebarFilterProvider>;
}
