import React, { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ChevronLeft from "lucide-react/icons/chevron-left";
import FolderOpen from "lucide-react/icons/folder-open";
import History from "lucide-react/icons/history";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import Monitor from "lucide-react/icons/monitor";
import PanelLeft from "lucide-react/icons/panel-left";
import Plus from "lucide-react/icons/plus";
import Search from "lucide-react/icons/search";
import Wrench from "lucide-react/icons/wrench";
import { instructionLimit, setDraft } from "./composer-draft.js";
import { canAttachDraftImage } from "./composer-image.js";
import { createModelCatalogs } from "./composer-model-settings.js";
import { DeliveryEvidence } from "./delivery-evidence.jsx";
import { createDispatchFeedback } from "./dispatch-feedback.jsx";
import { conversationGroups } from "./conversation-layout.js";
import { reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";
import { ProjectManager } from "./project-manager.jsx";
import { projectMutationStore } from "./project-manager.js";
import { SidebarResize } from "./sidebar-resize.jsx";
import { cancelPath, CancelQueued, StatusBadge, stopPath } from "./task-controls.jsx";
import { TaskHistory } from "./task-history.jsx";
import { canRecoverAssignment, liveStates, statusNames, taskStatusStore } from "./task-status.js";
import { ToolCenter } from "./tool-center.jsx";
import { overviewAccessLost as isWorkstationAccessLost, queuedSessionBlocker } from "./workspace-overview.js";
import { WorkspaceOverview } from "./workspace-overview.jsx";
import { isSourceRange, isValidSourceRange } from "../../src/handoff.ts";
import "./registry.css";
import { pendingCommandStore } from "./pending-commands.js";
import { createDraftJournal, keepDispatchDrafts, keepTextDrafts } from "./pwa-drafts.js";
import { PwaNotifications, PwaTitlebar, usePwaBadge } from "./pwa-controls.jsx";
import { pwaRuntime } from "./pwa-runtime.js";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";
import { publicWorkstationEntries, remoteWorkstationEntries, workstationHistoryState, workstationScope, workspaceFromHistory } from "./workstation-scope.js";
import { WorkspaceContext } from "./workspace-context.js";

const activeStates = new Set(["queued", "starting", "running", "needs_check"]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function approvalFromLocation() {
  const approval = new URLSearchParams(location.search).get("approval");
  return approval && uuid.test(approval) ? approval : null;
}

function taskDetailPath(id, compact, anchor) {
  const path = `/api/tasks/${encodeURIComponent(id)}`;
  if (!compact) return path;
  const query = new URLSearchParams({ view: "compact" });
  const target = /^(?:assignment|result)-(.+)$/.exec(anchor ?? "")?.[1];
  if (target && uuid.test(target)) query.set("anchorId", target);
  return `${path}?${query}`;
}

function taskBodyPath(id, assignmentId) {
  return `/api/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ view: "bodies", ids: assignmentId })}`;
}

function taskFromLocation() {
  const query = new URLSearchParams(location.search);
  return query.has("tools") ? null : query.get("task") || null;
}

function toolsFromLocation() {
  return new URLSearchParams(location.search).has("tools");
}

function historyFromLocation() {
  return new URLSearchParams(location.search).has("history");
}

const overviewLink = "/";
const chooseWorkstationLink = "/?new=choose";
const searchShortcut = "Meta+K Control+K";
const searchShortcutLabel = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

function workspaceView(gateway = false) {
  const query = new URLSearchParams(location.search);
  if (query.get("new") === "choose" || (gateway && location.pathname === "/" &&
    ["new", "tools", "import"].some(key => query.has(key)))) return "choose";
  if (gateway && location.pathname === "/") return "overview";
  return ["task", "tools", "history", "new", "import"].some(key => query.has(key)) ? "workstation" : "overview";
}

function activeAnchor() {
  try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
}

function followLink(event, action) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  action();
}

function workstationUnavailable(status) {
  return status === "offline" || status === "access-lost" || status === "busy-unverified";
}

const workstationStatusNames = {
  online: "在线",
  offline: "暂不可达",
  "access-lost": "访问受限",
  busy: "请求繁忙",
  "busy-unverified": "请求繁忙",
  loading: "正在读取",
  unknown: "状态未知",
};

function WorkstationPicker({ entries, value, onChange, disabled }) {
  return <div className="workstation-picker">
    <span aria-hidden="true">工作机</span>
    <div className="workstation-button-strip" role="group" aria-label="工作机">
      {entries.map(({ key, name, status = "unknown" }) => <button type="button" key={key}
        aria-label={`${name} ${workstationStatusNames[status]}`} aria-pressed={key === value}
        disabled={disabled || workstationUnavailable(status)}
        onClick={() => { if (key !== value) onChange(key); }}>
        <span className="workstation-status-dot" data-state={status === "busy-unverified" ? "busy" : status} aria-hidden="true" />
        <span className="workstation-option-name">{name}</span>
      </button>)}
    </div>
  </div>;
}

function matchesSidebarTask(search, objective, project, tool) {
  return !search || [objective, project, tool].some(value => value?.toLocaleLowerCase().includes(search));
}

function OverviewTaskNavigation({ workstations, snapshots, taskHref, onOpenTask, taskSearch }) {
  const groups = workstations.map(workstation => {
    const sections = snapshots.get(workstation.key)?.sections;
    if (!sections) return null;
    const projects = new Map();
    const seen = new Set();
    for (const section of ["attention", "active", "delivered"]) {
      for (const item of sections[section]?.items ?? []) {
        if (seen.has(item.taskId)) continue;
        seen.add(item.taskId);
        const project = item.projectName ?? item.projectId;
        if (!matchesSidebarTask(taskSearch, item.objective, project, item.toolName ?? item.toolId)) continue;
        if (!projects.has(item.projectId)) projects.set(item.projectId, { name: project, items: [] });
        projects.get(item.projectId).items.push(item);
      }
    }
    if (!projects.size) return null;
    return <section key={workstation.key} className="sidebar-machine-group">
      <h2 className="sidebar-machine-heading">{workstation.name}</h2>
      {[...projects].map(([id, project]) => <section key={id} className="task-group">
        <h3 className="group-heading">{project.name}</h3>
        {project.items.map(item => {
          const anchor = item.resultId ? `result-${item.resultId}` : `assignment-${item.assignmentId}`;
          return <a className="task-link" key={item.taskId} title={item.objective}
            href={taskHref(workstation.key, item.taskId, anchor)}
            onClick={event => followLink(event, () => onOpenTask(workstation.key, item.taskId, anchor, null, item))}>
            <span className="task-link-title">{item.objective}</span>
            {item.toolName && <small className="task-link-tool">{item.toolName}</small>}
            <TaskStatusIndicator store={workstation.taskStatuses} status={item} />
          </a>;
        })}
      </section>)}
    </section>;
  });
  return <nav className="overview-side-tasks" aria-label="按工作机和项目查看任务">
    {taskSearch && snapshots.size > 0 && !groups.some(Boolean) && <p className="muted">没有匹配的任务</p>}
    {groups}
  </nav>;
}

function TaskStatusIndicator({ store, status }) {
  const snapshot = () => store.indicator(status);
  const indicator = useSyncExternalStore(store.subscribe, snapshot);
  const label = statusNames[status.state];
  return <>
    {indicator && <span className={`task-status-dot ${indicator}`} title={label} aria-hidden="true" />}
    {label && <span className="sr-only">{label}</span>}
  </>;
}

function canRestoreCommand(command) {
  return command.imageRecovery === "unavailable" || command.imageRecovery === "rejected";
}

const pendingGroups = [
  { anchor: "pending-receipts", heading: "待核对提交", shortcut: "核对提交结果", recoverable: false },
  { anchor: "pending-recovery", heading: "待恢复派发", shortcut: "恢复派发草稿", recoverable: true },
];

function PendingShortcutLinks({ commands, newTaskLink, targetName, onFollow, className }) {
  return pendingGroups.map(group => {
    const count = commands.filter(command => canRestoreCommand(command) === group.recoverable).length;
    return count > 0 && <a className={className} key={group.anchor} href={`${newTaskLink}#${group.anchor}`}
      onClick={event => onFollow(event, group.anchor)}>
      {targetName && `${targetName} · `}{group.shortcut}（{count}）
    </a>;
  });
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

function isDispatchCommand(command) {
  return command.path === "/api/tasks" || /^\/api\/tasks\/[^/]+\/assignments(?:\/(?:excerpt|material|fork|recent))?$/.test(command.path);
}

function isRecentCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/recent$/.test(command.path);
}

function isForkCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/fork$/.test(command.path);
}

function isMaterialCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/material$/.test(command.path);
}

function isExcerptCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/excerpt$/.test(command.path);
}

function hasExcerptSource(command) {
  return typeof command.input?.sourceResultId === "string" && Boolean(command.input.sourceResultId) &&
    isSourceRange(command.input.sourceRange);
}

function hasForkSource(command) {
  return typeof command.input?.forkFromAssignmentId === "string" && Boolean(command.input.forkFromAssignmentId.trim());
}

function sameDispatchSource(left, right) {
  return left?.resultId === right?.resultId && left?.assignmentId === right?.assignmentId &&
    left?.forkFromAssignmentId === right?.forkFromAssignmentId &&
    left?.range?.start === right?.range?.start && left?.range?.end === right?.range?.end &&
    Boolean(left?.unknownRange) === Boolean(right?.unknownRange);
}

function createWorkspaceClient(workstation, allDrafts) {
  const modelCatalogs = createModelCatalogs();
  const events = new EventTarget();
  const store = pendingCommandStore(workstation);
  const drafts = { current: new Map() };
  const draftJournal = createDraftJournal(workstation);
  const dispatchDraftJournal = createDraftJournal(workstation, { structured: true });
  const { affectsStorageEvent } = store;
  let submittedRecent = null;
  let writing = false;
  let writeEpoch = 0;
  let uploadingImage = null;
  let pollAfter = 0;

  function subscribe(event, listener) {
    events.addEventListener(event, listener);
    return () => events.removeEventListener(event, listener);
  }

  function pendingCommands() {
    const commands = store.list();
    // A receipt in another tab does not reconcile the draft in this tab.
    if (submittedRecent && !commands.some(command => command.key === submittedRecent.key)) {
      commands.push(submittedRecent);
    }
    return commands;
  }

  function savePending(command, { retainInTab = false } = {}) {
    store.save(command, { keepMaterialText: keepTextDrafts() });
    if (retainInTab) submittedRecent = command;
    events.dispatchEvent(new Event("pending"));
  }

  function removePending(key) {
    store.remove(key);
    if (submittedRecent?.key === key) submittedRecent = null;
    events.dispatchEvent(new Event("pending"));
  }

  function beginWrite() {
    if (writing) return null;
    writing = true;
    writeEpoch += 1;
    events.dispatchEvent(new Event("write"));
    return () => {
      writing = false;
      events.dispatchEvent(new Event("write"));
    };
  }

  function updatePendingRecovery(command, imageRecovery) {
    const current = pendingCommands().find(item => item.key === command.key);
    if (!current || canRestoreCommand(current)) return;
    savePending({ ...current, imageRecovery });
  }

  let targetBindingError = null;

  function getBindingError() {
    return targetBindingError;
  }

  function isLoginError(error) {
    return error.status === 401 && (!workstation.targetBinding || error.errorCode === "ECS_AUTH_REQUIRED");
  }

  async function api(path, options, targetInstanceId) {
    if (targetBindingError) throw targetBindingError;
    const timeout = AbortSignal.timeout(15000);
    const request = workstation.apiRequest(path, {
      cache: "no-store",
      ...options,
      signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    }, targetInstanceId);
    const response = await fetch(request.path, request.options);
    let retryAfter;
    if (response.status === 429) {
      const header = response.headers.get("Retry-After");
      const now = Date.now();
      const retry = /^\d+$/.test(header ?? "") ? now + 1000 * Number(header) : Date.parse(header);
      const cooldown = Number.isFinite(retry) ? Math.min(retry, now + 2147483647) : now + 4500;
      pollAfter = Math.max(pollAfter, cooldown);
      retryAfter = cooldown;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const message = data?.errorCode === "ECS_AUTH_REQUIRED" ? "ECS 拒绝了本机连接凭据。请检查本机连接配置。"
        : data?.error || `工作机请求失败（HTTP ${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      error.errorCode = data?.errorCode;
      if (retryAfter !== undefined) error.retryAfter = retryAfter;
      error.fromApi = typeof data?.error === "string" && (!workstation.targetBinding ||
        response.headers.get("X-Windrose-Response-Source") === "workstation");
      if (workstation.targetBinding && error.errorCode === "TARGET_BINDING_CHANGED" && !targetBindingError) {
        targetBindingError = error;
        modelCatalogs.clear();
        events.dispatchEvent(new Event("binding"));
      }
      if (error.errorCode === "SESSION_SETTINGS_CHANGED") events.dispatchEvent(new Event("session-settings"));
      throw error;
    }
    if (options?.method === "POST" && (
      /^\/api\/tools\/[^/]+\/preferences$/.test(path) || path.startsWith("/api/project-management/projects")
    )) modelCatalogs.clear();
    return data;
  }

  function pollWhileVisible(refresh, wakeRef) {
    const controller = new AbortController();
    let timer;
    let inFlight = false;
    let wakePending = false;

    function read(path) {
      return api(path, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    }

    async function poll() {
      if (controller.signal.aborted || document.hidden || inFlight) return;
      const hold = pollAfter - Date.now();
      if (hold > 0) {
        timer = setTimeout(poll, hold);
        return;
      }
      inFlight = true;
      try {
        const delay = await refresh(read, controller.signal);
        if (!controller.signal.aborted && !document.hidden && (delay || wakePending)) {
          timer = setTimeout(poll, wakePending ? 0 : delay);
        }
      } finally {
        wakePending = false;
        inFlight = false;
      }
    }

    function onVisibility() {
      clearTimeout(timer);
      if (inFlight && !document.hidden) wakePending = true;
      else void poll();
    }

    if (wakeRef) wakeRef.current = onVisibility;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (wakeRef?.current === onVisibility) wakeRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onVisibility);
    };
  }

  return {
    workstation, api, pollWhileVisible, taskStatuses: taskStatusStore(workstation),
    pendingCommands, savePending, removePending, affectsStorageEvent, updatePendingRecovery, getBindingError, isLoginError,
    subscribe, beginWrite, getWriting: () => writing, getWriteEpoch: () => writeEpoch,
    subscribeBinding: listener => subscribe("binding", listener),
    subscribeWriting: listener => subscribe("write", listener),
    subscribeUpload: listener => subscribe("upload", listener),
    getUploadingImage: () => uploadingImage,
    setUploadingImage(key) {
      uploadingImage = key;
      events.dispatchEvent(new Event("upload"));
    },
    resetBinding() {
      targetBindingError = null;
      events.dispatchEvent(new Event("binding"));
    },
    drafts, draftJournal, dispatchDraftJournal,
    hasDraftImageRoom: key => canAttachDraftImage(allDrafts(), drafts.current, key),
    draftRestoreGenerations: { current: new Map() },
    imageDraftIds: new WeakMap(),
    dispatchChoices: new Map(),
    dispatchSources: new Map(),
    projectMutations: projectMutationStore(workstation.storageKey("project-mutation.")),
    modelChoices: new Map(),
    modelCatalogs,
    dispatchRecoveries: new Map(),
    draftCleared(key) {
      events.dispatchEvent(new CustomEvent("draft-cleared", { detail: key }));
    },
    lastUrl: workstation.homePath,
  };
}

function readResultSelection(container) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  function position(node, index) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const pre = element?.closest("pre.result[data-source-start]");
    const result = pre?.closest("[data-result-body]");
    if (!result || !container?.contains(result)) return null;
    const prefix = document.createRange();
    prefix.selectNodeContents(pre);
    prefix.setEnd(node, index);
    const local = prefix.toString().length;
    return { result, offset: Number(pre.dataset.sourceStart) + local };
  }
  const first = position(range.startContainer, range.startOffset);
  const last = position(range.endContainer, range.endOffset);
  if (!first || !last || first.result !== last.result) return null;
  const sourceText = Array.from(first.result.querySelectorAll("pre.result[data-source-start]"), pre => pre.textContent).join("");
  const sourceRange = { start: first.offset, end: last.offset };
  return isValidSourceRange(sourceText, sourceRange)
    ? { resultId: first.result.dataset.resultBody, range: sourceRange } : null;
}

function useResultSelection(viewport, taskId) {
  const selected = useRef(null);
  const [resultId, setResultId] = useState(null);

  useLayoutEffect(() => {
    selected.current = null;
    setResultId(null);
    if (!taskId) return;

    function updateSelection() {
      const next = readResultSelection(viewport.current);
      // A keyboard user can move focus from the selection onto its quote button.
      if (!next && selected.current &&
        document.activeElement?.dataset.quoteResult === selected.current.resultId &&
        document.getSelection()?.isCollapsed) return;
      const previousId = selected.current?.resultId ?? null;
      selected.current = next;
      const nextId = next?.resultId ?? null;
      if (previousId !== nextId) setResultId(nextId);
    }

    document.addEventListener("selectionchange", updateSelection);
    return () => document.removeEventListener("selectionchange", updateSelection);
  }, [taskId, viewport]);

  function selectionFor(id) {
    const current = readResultSelection(viewport.current);
    const selection = current ?? (document.activeElement?.dataset.quoteResult === id &&
      document.getSelection()?.isCollapsed ? selected.current : null);
    return selection?.resultId === id ? selection.range : null;
  }

  return { resultId, selectionFor };
}

function PendingCommands({ commands, focusable, disabled, copyWhenDisabled, onSend, onRestorePending, onDiscardPending, onCopyInstruction }) {
  return pendingGroups.map(group => {
    const records = commands.filter(command => canRestoreCommand(command) === group.recoverable);
    return records.length > 0 && <section className="pending" aria-label={group.heading} key={group.anchor}>
    <h2 id={focusable ? group.anchor : undefined} tabIndex={focusable ? -1 : undefined}>{group.heading}</h2>
    {records.map(command => <div className="pending-row" key={command.key}>
      <div>
        <span>{command.label} · <code>{command.key.slice(0, 8)}</code>
          {command.imageRecovery === "unavailable" && " · 截图待重新附加"}
          {command.imageRecovery === "rejected" && " · 工作机未受理"}
          {command.imageRecovery === "noReceipt" && " · 暂未找到回执"}</span>
        {!group.recoverable &&
          <p className="muted">原请求受理状态未知。先核对回执，确认工作机是否已受理。</p>}
      </div>
      <div className="actions">
        {!canRestoreCommand(command) && <button className="quiet" disabled={disabled}
          onClick={() => onSend(command, true)}>核对回执</button>}
        {!command.imageRecovery && !command.materialTextMissing && <button className="quiet" disabled={disabled}
          onClick={() => onSend(command)}>重试原请求</button>}
        {canRestoreCommand(command) && <button className="quiet" disabled={disabled}
          onClick={() => onRestorePending(command)}>取回派发草稿</button>}
        {isDispatchCommand(command) && <button className="quiet" disabled={disabled && !copyWhenDisabled}
          onClick={() => onCopyInstruction(command.input.instruction)}>复制原指令</button>}
        {isDispatchCommand(command) &&
          <button className="quiet" disabled={disabled} onClick={() => onDiscardPending(command)}>
            {canRestoreCommand(command) ? "丢弃待恢复记录" : "结束核对"}</button>}
        {!canRestoreCommand(command) && ((isExcerptCommand(command) && hasExcerptSource(command)) || isMaterialCommand(command)) &&
          <button className="quiet" disabled={disabled} onClick={() => onRestorePending(command)}>取回交接草稿</button>}
        {!canRestoreCommand(command) && isForkCommand(command) && hasForkSource(command) &&
          <button className="quiet" disabled={disabled} onClick={() => onRestorePending(command)}>取回分叉草稿</button>}
      </div>
    </div>)}
    </section>;
  });
}

function WorkstationQueue({ queue, projectNames, toolNames, connection, onNavigate, onCancel, cancellingPath, cancelDisabled,
  open, onToggle, overviewQueuedCount }) {
  const { pollWhileVisible, workstation: { taskLink } } = useContext(WorkspaceContext);
  const [cursor, setCursor] = useState(null);
  const [page, setPage] = useState(null);
  const wakeQueuePage = useRef(null);
  const snapshotAt = queue.snapshotAt;
  const hasMoreChecks = queue.needsCheck.nextCursor != null;
  useEffect(() => {
    if (!open || cursor === null || !hasMoreChecks) return;
    return pollWhileVisible(async (read, signal) => {
      try {
        const result = await read(`/api/queue/needs-check?cursor=${cursor}`);
        if (signal.aborted) return;
        if (result.items.length) setPage({ ...result, cursor });
        else setCursor(null);
      } catch {
        if (!signal.aborted) setPage({ cursor, error: true });
      }
    }, wakeQueuePage);
  }, [pollWhileVisible, open, cursor, hasMoreChecks]);
  useEffect(() => { wakeQueuePage.current?.(); }, [snapshotAt]);
  const { occupants, needsCheck, needsCheckCount, queuedCount, head } = queue;
  const paging = hasMoreChecks && cursor !== null;
  const currentPage = paging && page?.cursor === cursor ? page : null;
  const loading = paging && !currentPage;
  const visibleChecks = paging ? currentPage : needsCheck;
  const checks = visibleChecks?.items ?? [];
  const stale = ["offline", "busy"].includes(connection.state);
  function row(item, position) {
    const anchor = `assignment-${item.assignmentId}`;
    const project = projectNames.get(item.projectId) ?? item.projectId;
    const tool = toolNames.get(item.toolId) ?? item.toolId;
    const blocker = stale ? null : queuedSessionBlocker(item);
    return <li className="queue-row" key={item.assignmentId}>
      <a className="task-link queue-link" href={taskLink(item.taskId, anchor)}
        onClick={event => onNavigate(event, item.taskId, false, anchor)} title={item.instruction}>
        <span className="task-link-title">{item.instruction}</span>
        <small className="queue-row-meta">{project} · {tool}</small>
      </a>
      {position ? <div className="queue-row-controls">
        <span className="muted">{stale ? "上次排队" : blocker?.reason ?? "等待调度"} · 第 {position} 位</span>
        <CancelQueued assignmentId={item.assignmentId} taskId={item.taskId}
          onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
      </div> : <div className="queue-row-controls">
        <StatusBadge state={item.state} />
        {!stale && item.state === "needs_check" && <span className="muted">请在工作机核对旧执行。</span>}
      </div>}
      {blocker && <div className="queue-row-controls">
        <a href={taskLink(blocker.taskId, blocker.anchor)}
          onClick={event => onNavigate(event, blocker.taskId, false, blocker.anchor)}>{blocker.action}</a>
      </div>}
    </li>;
  }
  return <details className="workstation-queue" open={open} onToggle={event => {
    const expanded = event.currentTarget.open;
    if (!expanded) setCursor(null);
    onToggle(expanded);
  }}>
    <summary>工作机队列 · {open ? queuedCount : (overviewQueuedCount ?? queuedCount)} 条等待
      {needsCheckCount > 0 && ` · ${needsCheckCount} 条待核对`}</summary>
    {stale && <p className="muted">
      {connection.label} · 上次同步 <time dateTime={snapshotAt}>
      {new Date(snapshotAt).toLocaleTimeString()}</time>。当前任务状态未知。</p>}
    {open && (checks.length || occupants.length || head.length ? <ul aria-label="工作机队列">
      {checks.map(item => row(item))}
      {occupants.map(item => row(item))}
      {head.map((item, index) => row(item, index + 1))}
    </ul> : !paging && <p className="muted">工作机空闲</p>)}
    {open && paging && <button type="button" className="quiet"
      onClick={() => { setCursor(null); setPage(null); }}>返回首批待核对派发</button>}
    {open && visibleChecks?.nextCursor != null &&
      <button type="button" className="quiet" onClick={() => setCursor(visibleChecks.nextCursor)}>下一批待核对派发</button>}
    {open && loading && <p role="status">正在加载待核对派发…</p>}
    {open && currentPage?.error && <p role="alert">加载待核对派发失败，刷新时会重试。</p>}
    {open && queuedCount > head.length && <p className="muted">显示前 {head.length} 条，共 {queuedCount} 条。</p>}
  </details>;
}

function RemoteWorkstations({ directory, load, onSwitch }) {
  const { workstation: current } = useContext(WorkspaceContext);
  return <details className="remote-workstations" onToggle={event => {
    if (event.currentTarget.open) void load();
  }}>
    <summary className="tools-nav">远端工作机</summary>
    <div className="remote-workstations-content">
      {directory?.message && <p className="muted" role="status">{directory.message}</p>}
      {directory?.retry && <button type="button" className="quiet" onClick={load}>重试</button>}
      {directory?.instances && <ul aria-label="远端工作机">
        {directory.instances.map(entry => <li key={entry.workstation.instanceId}>
          <a className="task-link" href={entry.workstation.homePath}
            aria-current={entry.workstation.targetBinding === current.targetBinding ? "page" : undefined}
            onClick={event => onSwitch(event, entry)}>{entry.name}</a>
        </li>)}
      </ul>}
    </div>
  </details>;
}

function TaskSidebar({ open, toolsPage, taskId, projectNames, toolNames, bootstrap, connection,
  onNavigate, onOpenHistory, onManageProjects, onCancel, cancellingPath, cancelDisabled, cancellationFeedback,
  directory, loadDirectory, onSwitch, localEntry, onOpenOverview, onSearchOverview, onNewTask, newTaskHref, overviewActive, targetLabel,
  workstationActive, historyTitle, pending, overviewTasks, taskFilter, taskSearch, queueOpen, onQueueToggle, overviewQueuedCount }) {
  const { workstation, taskStatuses } = useContext(WorkspaceContext);
  const { newTaskLink, taskLink, toolsLink } = workstation;
  const groups = new Map();
  for (const entry of bootstrap?.tasks ?? []) {
    const project = projectNames.get(entry.projectId) ?? entry.projectId;
    const tool = toolNames.get(entry.latestToolId) ?? entry.latestToolId ?? "";
    if (!matchesSidebarTask(taskSearch, entry.objective, project, tool)) continue;
    if (!groups.has(entry.projectId)) groups.set(entry.projectId, []);
    groups.get(entry.projectId).push(entry);
  }

  return (
    <aside className={`sidebar${open ? " is-open" : ""}`} id="task-sidebar" aria-label="任务侧栏">
      <div className="sidebar-header">
        <a href={overviewLink} className="brand" onClick={event => followLink(event, onOpenOverview)}>
          <span className="brand-mark" aria-hidden="true" />Windrose
        </a>
      </div>
      <div className="sidebar-actions">
        <a href={overviewLink} className="tools-nav" aria-current={overviewActive ? "page" : undefined}
          onClick={event => followLink(event, onOpenOverview)}>
          <LayoutDashboard size={16} aria-hidden="true" />总览
        </a>
        <button type="button" className="quiet task-history-trigger" onClick={onSearchOverview}
          aria-keyshortcuts={overviewActive ? searchShortcut : undefined}>
          <Search size={16} aria-hidden="true" />跨机搜索
          {overviewActive && <kbd aria-hidden="true">{searchShortcutLabel}</kbd>}
        </button>
        <a href={newTaskHref} className="new-task-button" onClick={event => followLink(event, onNewTask)}
          aria-current={!overviewActive && !taskId && !toolsPage ? "page" : undefined}>
          <Plus size={16} aria-hidden="true" />新任务
        </a>
        <a href={toolsLink} className={`tools-nav${toolsPage ? " is-current" : ""}`}
          aria-current={toolsPage ? "page" : undefined} onClick={event => onNavigate(event, null, true)}>
          <Wrench size={16} aria-hidden="true" />工具
        </a>
        {onManageProjects && <button type="button" className="tools-nav project-manager-trigger" aria-haspopup="dialog"
          onClick={onManageProjects}><FolderOpen size={16} aria-hidden="true" />项目管理</button>}
        <button type="button" className="quiet task-history-trigger" aria-haspopup="dialog"
          aria-keyshortcuts={workstationActive ? searchShortcut : undefined} onClick={onOpenHistory}>
          <History size={16} aria-hidden="true" />{historyTitle}
          {workstationActive && <kbd aria-hidden="true">{searchShortcutLabel}</kbd>}
        </button>
        {taskFilter}
      </div>
      <div className="sidebar-scroll">
        {localEntry && <RemoteWorkstations directory={directory} load={loadDirectory} onSwitch={onSwitch} />}
        {bootstrap?.queue && <WorkstationQueue queue={bootstrap.queue} projectNames={projectNames} toolNames={toolNames}
          open={queueOpen} onToggle={onQueueToggle} overviewQueuedCount={overviewQueuedCount}
          connection={connection} onNavigate={onNavigate} onCancel={onCancel}
          cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} />}
        {overviewActive && <PendingShortcutLinks commands={pending} newTaskLink={newTaskLink} className="tools-nav"
          onFollow={(event, anchor) => onNavigate(event, null, false, anchor)} />}
        {overviewTasks ?? <nav aria-label="最近任务">
          {bootstrap && !groups.size && <p className="muted sidebar-empty">
            {taskSearch ? "没有匹配的任务" : "暂无任务"}
          </p>}
          {[...groups].map(([id, entries]) => <section className="task-group" key={id}>
            <h2 className="group-heading">{projectNames.get(id) ?? id} <small>· {targetLabel}</small></h2>
            {entries.map(entry => {
              const status = { taskId: entry.taskId, assignmentId: entry.latestAssignmentId,
                state: entry.latestCancelledAt ? "cancelled" : entry.latestState, updatedAt: entry.latestFinishedAt };
              return <a href={taskLink(entry.taskId)} className="task-link" key={entry.taskId}
                onClick={event => onNavigate(event, entry.taskId, false, "", status)}
                aria-current={entry.taskId === taskId ? "page" : undefined} title={entry.objective}>
                <span className="task-link-title">{entry.objective}</span>
                {entry.latestToolId && <small className="task-link-tool">
                  {toolNames.get(entry.latestToolId) ?? entry.latestToolId}
                </small>}
                <TaskStatusIndicator store={taskStatuses} status={status} />
              </a>;
            })}
          </section>)}
        </nav>}
      </div>
      {cancellationFeedback}
      <footer className="sidebar-footer">
        <span className={`connection ${connection.state}`} role="status">
          <span className="connection-dot" aria-hidden="true" />{connection.label}
        </span>
      </footer>
    </aside>
  );
}

function App({ client, name, directory, loadDirectory, onSwitch, localEntry, reopenTarget, pushUrl, isActiveClient, getRouteVisit,
  importFiles, setImportFiles, updateAction, reloadWorkspace, launchNotice,
  visible, workstationContent, overviewActive, sidebarOpen, setSidebarOpen, onOpenOverview, onSearchOverview, onNewTask,
  newTaskHref, onNavigateWorkstation, onRouteChange, onWorkstationChange, onWorkstationUpdate, selectableWorkstations,
  newTaskSeed, onConsumeNewTaskSeed, searchMatch, overviewTasks, overviewAccessLost, overviewQueuedCount, taskFilter, taskSearch }) {
  const { Assignment, DispatchForm, MessageScroller } = workstationContent || {};
  const { workstation, api, pollWhileVisible, getBindingError, subscribeBinding, isLoginError,
    pendingCommands, savePending, removePending, affectsStorageEvent, updatePendingRecovery,
    drafts, draftJournal, dispatchDraftJournal, draftRestoreGenerations, imageDraftIds, beginWrite, getWriting, subscribeWriting, subscribe,
    getUploadingImage, setUploadingImage, subscribeUpload } = client;
  const { homePath, taskLink, toolsLink, newTaskLink } = workstation;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  function isCurrent() {
    return mounted.current && isActiveClient(client) && location.pathname === homePath;
  }

  const [taskId, setTaskId] = useState(taskFromLocation);
  const [toolsPage, setToolsPage] = useState(toolsFromLocation);
  const currentTaskId = useRef(taskId);
  const [bootstrapSnapshot, setBootstrap] = useState(null);
  const [loadedTask, setTask] = useState(null);
  const [historyBodies, setHistoryBodies] = useState(() => new Map());
  const [historyRequests, setHistoryRequests] = useState(() => new Set());
  const [forkRefreshRequest, setForkRefreshRequest] = useState(null);
  const [feedbackStore] = useState(createDispatchFeedback);
  const pendingFeedback = useRef(null);
  const [taskError, setTaskError] = useState(null);
  const [transientSource, showTransientSource] = useState(() => client.dispatchSources.get(taskId));
  const [, refreshDispatchSource] = useState(0);
  const [selectedAnchor, setSelectedAnchor] = useState(activeAnchor);
  const [selectedApproval, setSelectedApproval] = useState(approvalFromLocation);
  const [evidenceAssignment, setEvidenceAssignment] = useState(null);
  const [evidenceMessage, setEvidenceMessage] = useState("");
  const evidenceTrigger = useRef(null);
  const evidenceHeading = useRef(null);
  const [historyOpen, setHistoryOpen] = useState(historyFromLocation);
  const [projectManagerOpen, setProjectManagerOpen] = useState(false);
  const [pending, setPending] = useState(pendingCommands);
  const [dispatchRecoveries, showDispatchRecoveries] = useState(client.dispatchRecoveries);
  const [recoveryProject, setRecoveryProject] = useState(null);
  const [localBusy, setBusy] = useState(false);
  const writing = useSyncExternalStore(subscribeWriting, getWriting);
  const busy = localBusy || writing;
  const uploadingImage = useSyncExternalStore(subscribeUpload, getUploadingImage);
  const [dispatchNotice, setDispatchNotice] = useState(null);
  const [acceptance, setAcceptance] = useState(null);
  const [cancelMessage, setCancelMessage] = useState("");
  const [connectionError, setConnectionError] = useState(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const bindingError = useSyncExternalStore(subscribeBinding, getBindingError);
  const connectionBlocked = needsLogin || Boolean(bindingError);
  const accessLost = connectionBlocked || (overviewActive && overviewAccessLost) ||
    Boolean(connectionError && isWorkstationAccessLost(connectionError));
  const bootstrap = accessLost ? null : bootstrapSnapshot;
  const bootstrapReady = bootstrap !== null;
  const [reload, setReload] = useState(0);
  const [queueReload, setQueueReload] = useState(0);
  const [queueOpen, setQueueOpen] = useState(false);
  const [overviewQueueReady, setOverviewQueueReady] = useState(false);
  const followOverviewQueue = overviewActive && queueOpen && !overviewAccessLost;
  const wakeTaskPoll = useRef(null);
  const taskDetailRevision = useRef(0);
  const previousResumeAvailability = useRef(null);
  const taskHeading = useRef(null);
  const composerInput = useRef(null);
  const focusTaskComposer = useRef(false);
  const focusNewTask = useRef(visible && !taskId && !toolsPage && !historyOpen);
  const [focusRevision, refreshNewTaskFocus] = useState(0);
  const sidebarToggle = useRef(null);
  const workspaceScroll = useRef(null);
  const readingAnchor = useRef(null);
  const { resultId: selectionResultId, selectionFor } = useResultSelection(workspaceScroll, taskId);
  const scrolledTaskId = useRef(null);
  const pendingAnchor = useRef(null);
  const task = !accessLost && loadedTask?.data.taskId === taskId ? loadedTask.data : null;
  const taskDraftKey = taskId ? JSON.stringify(["task", taskId]) : null;
  const taskRecovery = dispatchRecoveries.get(taskDraftKey);
  const chosenSessionMode = taskRecovery?.sessionMode ?? client.dispatchChoices.get(taskId)?.sessionMode ?? "recent";
  const automatic = chosenSessionMode === "recent" && (taskRecovery
    ? !taskRecovery.source?.resultId && !taskRecovery.source?.forkFromAssignmentId : !transientSource?.explicit);
  const project = task && bootstrap?.projects.find(item => item.id === task.projectId);
  const availableResumeTools = new Set(bootstrap?.tools.filter(item => item.available).map(item => item.id));
  const resumeAvailability = task && bootstrap ? JSON.stringify([Boolean(project), Boolean(project?.archived),
    Boolean(project?.directoryUnavailable), [...new Set(task.assignments.map(item => item.toolId))]
      .filter(id => availableResumeTools.has(id)).sort()]) : null;
  function canResumeAutomatically(item) {
    return item.state === "succeeded" && item.sessionId && item.canResume === true &&
      availableResumeTools.has(item.toolId);
  }
  const pinnedSource = automatic && (taskRecovery ? taskRecovery.source : transientSource?.source);
  const latestSessionIndex = automatic && project && !project.archived && !project.directoryUnavailable
    ? task.assignments.findLastIndex(canResumeAutomatically) : -1;
  const latestSession = latestSessionIndex >= 0 ? task.assignments[latestSessionIndex] : undefined;
  const autoSession = latestSession && pinnedSource
    ? task.assignments.find(item => item.assignmentId === pinnedSource.assignmentId && canResumeAutomatically(item)) : latestSession;
  const recentChanged = pinnedSource && latestSession &&
    (autoSession?.toolId !== latestSession.toolId || autoSession?.sessionId !== latestSession.sessionId);
  const waitingForRecent = automatic && task?.assignments.findLast((item, index) =>
    index > latestSessionIndex && activeStates.has(item.state) && (!autoSession || item.sessionTargetUnconfirmed ||
      item.toolId !== autoSession.toolId || item.targetSessionId !== autoSession.sessionId));
  const automaticResume = Boolean(autoSession && !recentChanged && !waitingForRecent &&
    typeof task.version === "string" && task.version);
  const dispatchSource = automatic ? automaticResume ? { assignmentId: autoSession.assignmentId } : null
    : taskRecovery ? taskRecovery.source : transientSource?.explicit ? transientSource.source : null;
  const forkSourceRefreshing = Boolean(forkRefreshRequest && forkRefreshRequest.taskId === taskId &&
    forkRefreshRequest.assignmentId === dispatchSource?.forkFromAssignmentId && loadedTask?.forkRefreshRequest !== forkRefreshRequest);

  function closeTaskHistory() {
    setHistoryOpen(false);
    if (!historyFromLocation()) return;
    const url = new URL(location.href);
    url.searchParams.delete("history");
    const next = url.pathname + url.search + url.hash;
    history.replaceState(history.state, "", next);
    client.lastUrl = next;
    onRouteChange();
  }

  function setDispatchRecoveries(update) {
    client.dispatchRecoveries = update(client.dispatchRecoveries);
    showDispatchRecoveries(client.dispatchRecoveries);
  }

  function setTransientSource(source) {
    if (source) client.dispatchSources.set(currentTaskId.current, source);
    else client.dispatchSources.delete(currentTaskId.current);
    showTransientSource(source);
  }

  function pinDraftSource(hasDraft) {
    if (taskRecovery) {
      if (hasDraft && automaticResume && !taskRecovery.source) updateRecovery(taskDraftKey, { source: dispatchSource });
      return;
    }
    if (!taskId || transientSource?.explicit) return;
    if (hasDraft && dispatchSource && transientSource === undefined) setTransientSource({ source: dispatchSource, explicit: false });
    else if (!hasDraft && transientSource) setTransientSource(undefined);
  }

  useLayoutEffect(() => {
    if (drafts.current.has(taskDraftKey)) pinDraftSource(true);
  }, [taskDraftKey, dispatchSource?.assignmentId]);

  function invalidateTaskDetail() {
    taskDetailRevision.current += 1;
    wakeTaskPoll.current?.();
  }

  useLayoutEffect(() => {
    const previous = previousResumeAvailability.current;
    previousResumeAvailability.current = { taskId, value: resumeAvailability };
    if (previous?.taskId === taskId && previous.value !== null && resumeAvailability !== null &&
        previous.value !== resumeAvailability) invalidateTaskDetail();
  }, [taskId, resumeAvailability]);

  function selectTask(id, showTools = false) {
    setToolsPage(showTools);
    if (currentTaskId.current !== id) {
      currentTaskId.current = id;
      pendingFeedback.current = null;
      pendingAnchor.current = null;
      readingAnchor.current = null;
      focusTaskComposer.current = false;
      feedbackStore.publish(new Map());
      setTaskId(id);
      showTransientSource(client.dispatchSources.get(id));
      setEvidenceAssignment(null);
      setTaskError(null);
    }
    closeSidebar();
  }

  function closeSidebar(restoreFocus = false) {
    setSidebarOpen(false);
    if (restoreFocus && sidebarToggle.current?.offsetParent) {
      sidebarToggle.current.focus({ preventScroll: true });
    }
  }

  function revealAnchor(id, anchor) {
    pendingAnchor.current = { taskId: id, anchor };
    const target = document.getElementById(anchor);
    if (target && workspaceScroll.current?.contains(target) && target.getClientRects().length) {
      target.scrollIntoView({ block: "start" });
    }
  }

  function navigate(id, showTools = false, anchor = "") {
    if (!isCurrent()) return;
    const url = showTools ? toolsLink : id ? taskLink(id, anchor) : newTaskLink + (anchor ? `#${anchor}` : "");
    if (location.pathname + location.search + location.hash !== url) pushUrl(url);
    const sameTask = currentTaskId.current === id;
    selectTask(id, showTools);
    setSelectedAnchor(anchor);
    setSelectedApproval(null);
    if (sameTask) {
      pendingAnchor.current = anchor ? { taskId: id, anchor } : null;
      if (id && anchor) {
        revealAnchor(id, anchor);
        wakeTaskPoll.current?.();
      }
    }
  }

  function followTaskLink(event, id, showTools = false, anchor = "", status) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    client.taskStatuses.dismiss(status);
    if (showTools) focusNewTask.current = false;
    else if (!id) focusNewTaskAfterRoute();
    else if (sidebarOpen) closeSidebar(true);
    if (isCurrent()) navigate(id, showTools, anchor);
    else if (mounted.current && isActiveClient(client)) {
      onNavigateWorkstation(showTools ? toolsLink : id ? taskLink(id, anchor) : newTaskLink + (anchor ? `#${anchor}` : ""));
    }
  }

  const clearWorkstationReads = useCallback(() => {
    setBootstrap(null);
    setTask(null);
    setHistoryBodies(current => current.size ? new Map() : current);
    pendingFeedback.current = null;
    feedbackStore.publish(new Map(), true);
    setQueueOpen(false);
    setHistoryOpen(false);
    setProjectManagerOpen(false);
  }, [feedbackStore]);

  useEffect(() => {
    if (accessLost) clearWorkstationReads();
  }, [accessLost, clearWorkstationReads]);

  useEffect(() => {
    setOverviewQueueReady(false);
    if (connectionBlocked || (overviewActive && overviewAccessLost)) return;
    return pollWhileVisible(async (read, signal) => {
      try {
        const data = await read("/api/bootstrap");
        if (signal.aborted) return;
        client.taskStatuses.observe(data.queue?.snapshotAt);
        setBootstrap(data);
        setConnectionError(null);
        if (followOverviewQueue) setOverviewQueueReady(true);
        if (!visible && !followOverviewQueue) return;
        const active = data.queue.occupants.length > 0 || (data.queue.queuedCount > 0 && !data.queue.needsCheckCount);
        return active ? 3500 : 12000;
      } catch (error) {
        if (signal.aborted) return;
        if (followOverviewQueue) setOverviewQueueReady(false);
        if (isLoginError(error)) setNeedsLogin(true);
        else setConnectionError(error);
        return visible || followOverviewQueue ? 4500 : undefined;
      }
    });
  }, [reload, queueReload, connectionBlocked, visible, overviewActive, overviewAccessLost, followOverviewQueue]);

  useEffect(() => {
    if (!taskId || !bootstrapReady || connectionBlocked || !visible) return;
    let version;
    let resumeRevision;
    let readDetailRevision;
    let active = false;
    let feedback = new Map();
    let streamController;
    let streamRetryTimer;
    let streamRetryDelay = 2000;
    let streamUnavailable = false;
    let announcedRevision;
    let streaming = false;
    let disposed = false;
    const path = `/api/tasks/${encodeURIComponent(taskId)}`;
    const readDetail = read => read(taskDetailPath(taskId, bootstrap?.taskDetailCompact === true, activeAnchor()));
    const pollFast = ({ state }) => liveStates.has(state) || state === "queued";
    function keepRunning(snapshot, assignments) {
      const running = assignments.filter(item => liveStates.has(item.state));
      return new Map(running.flatMap(({ assignmentId }) => {
        const entry = snapshot.get(assignmentId);
        return entry?.taskId === taskId ? [[assignmentId, entry]] : [];
      }));
    }
    function publishFeedback(snapshot) {
      const pending = pendingFeedback.current;
      if (pending?.data.taskId === taskId) {
        for (const [id, entry] of snapshot) {
          if ((pending.snapshot.get(id)?.revision ?? -1) <= entry.revision) pending.snapshot.set(id, entry);
        }
      } else feedbackStore.publish(snapshot, true);
    }
    function publishDetail(data, snapshot) {
      const viewport = workspaceScroll.current;
      const atBottom = viewport && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 48;
      if (viewport && scrolledTaskId.current === taskId && !atBottom) {
        const top = viewport.getBoundingClientRect().top;
        for (const turn of viewport.querySelectorAll("article[data-assignment]")) {
          const column = turn.closest(".parallel-conversation");
          if (column) {
            const scroller = column.parentElement.getBoundingClientRect();
            const bounds = column.getBoundingClientRect();
            if (bounds.right <= scroller.left || bounds.left >= scroller.right) continue;
          }
          const bounds = turn.getBoundingClientRect();
          if (bounds.bottom <= top) continue;
          readingAnchor.current = { taskId, id: turn.id, offset: bounds.top - top };
          break;
        }
      }
      const pending = pendingFeedback.current;
      pendingFeedback.current = { data, snapshot: pending?.data.taskId === taskId ? pending.snapshot : new Map() };
      publishFeedback(snapshot);
      setTask({ data, forkRefreshRequest });
    }
    async function streamTask() {
      clearTimeout(streamRetryTimer);
      if (disposed || streamUnavailable || bootstrap?.taskEvents !== true ||
          new URLSearchParams(location.search).get("live") === "poll") return;
      if (document.hidden) {
        streamController?.abort();
        streamController = undefined;
        streaming = false;
        return;
      }
      if (streamController) return;
      const controller = new AbortController();
      streamController = controller;
      const connectedAt = Date.now();
      let retryAfter = 0;
      try {
        const { readTaskEventStream } = await import("./task-event-stream.js");
        if (controller.signal.aborted) return;
        await readTaskEventStream(workstation, taskId, { signal: controller.signal, onSnapshot(snapshot) {
          if (controller.signal.aborted || currentTaskId.current !== taskId) return;
          streaming = true;
          const next = reconcileTaskDispatchFeedback(feedback, taskId, snapshot.liveAssignments, snapshot.terminalAssignments);
          const terminals = snapshot.terminalAssignments ?? [];
          publishFeedback(next);
          feedback = terminals.length ? new Map(snapshot.liveAssignments.map(entry => [entry.assignmentId, next.get(entry.assignmentId)])) : next;
          if (snapshot.version !== announcedRevision?.version || snapshot.resumeRevision !== announcedRevision?.resumeRevision) {
            announcedRevision = { version: snapshot.version, resumeRevision: snapshot.resumeRevision };
            if (snapshot.version !== version || snapshot.resumeRevision !== resumeRevision) wakeTaskPoll.current?.();
          }
        } });
      } catch (error) {
        if (!controller.signal.aborted) {
          streamUnavailable = [401, 403, 404, 410, 501].includes(error.status);
          retryAfter = error.retryAfter ?? 0;
        }
      } finally {
        if (streamController === controller) {
          streamController = undefined;
          streaming = false;
          if (!disposed && !controller.signal.aborted) {
            wakeTaskPoll.current?.();
            if (!streamUnavailable && !document.hidden) {
              if (Date.now() - connectedAt >= 35000) streamRetryDelay = 2000;
              const retryDelay = Math.min(2147483647, Math.max(streamRetryDelay, retryAfter - Date.now()));
              streamRetryTimer = setTimeout(streamTask, retryDelay);
              streamRetryDelay = Math.min(30000, streamRetryDelay * 2);
            }
          }
        }
      }
    }
    const stopPolling = pollWhileVisible(async (read, signal) => {
      try {
        const detailRevision = taskDetailRevision.current;
        if (version === undefined || detailRevision !== readDetailRevision) {
          const data = await readDetail(read);
          if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
          const running = data.assignments.some(item => liveStates.has(item.state));
          feedback = keepRunning(feedback, data.assignments);
          publishDetail(data, feedback);
          version = data.version;
          resumeRevision = data.resumeRevision;
          readDetailRevision = detailRevision;
          setTaskError(null);
          active = data.assignments.some(pollFast);
          if (!running && !streaming) return active ? 2500 : 12000;
        }
        const query = new URLSearchParams();
        const revisions = [];
        const partsRevisions = [];
        for (const entry of feedback.values()) {
          revisions.push([entry.assignmentId, entry.revision]);
          if (Number.isSafeInteger(entry.partsRevision) && Array.isArray(entry.parts)) {
            partsRevisions.push([entry.assignmentId, entry.partsRevision]);
          }
        }
        if (revisions.length) query.set("liveRevisions", JSON.stringify(Object.fromEntries(revisions)));
        query.set("liveParts", JSON.stringify(Object.fromEntries(partsRevisions)));
        const status = await read(`${path}/status?${query}`);
        if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
        let next = streaming ? feedback : reconcileTaskDispatchFeedback(feedback, taskId, status.liveAssignments);
        if (status.version !== version || status.resumeRevision !== resumeRevision) {
          const data = await readDetail(read);
          if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
          next = keepRunning(streaming ? feedback : next, data.assignments);
          // Publish the snapshot after the new persisted cards commit, so a terminal result
          // replaces the preview without briefly clearing the active card's body.
          publishDetail(data, next);
          version = data.version;
          resumeRevision = data.resumeRevision;
          active = data.assignments.some(pollFast);
        } else {
          publishFeedback(next);
        }
        feedback = next;
        setTaskError(null);
        return streaming ? 12000 : next.size ? 1000 : active ? 2500 : 12000;
      } catch (error) {
        if (signal.aborted || currentTaskId.current !== taskId) return;
        if ([...feedback.values()].some(entry => !entry.stale)) {
          feedback = new Map([...feedback].map(([id, entry]) => [id, entry.stale ? entry : { ...entry, stale: true }]));
          publishFeedback(feedback);
        }
        if (isWorkstationAccessLost(error)) {
          clearWorkstationReads();
          if (isLoginError(error)) setNeedsLogin(true);
          else setConnectionError(error);
        } else setTaskError({ taskId, message: error.message });
        return error.status === 404 && (!workstation.targetBinding || error.fromApi) ? undefined : 4500;
      }
    }, wakeTaskPoll);
    document.addEventListener("visibilitychange", streamTask);
    window.addEventListener("online", streamTask);
    void streamTask();
    return () => {
      disposed = true;
      clearTimeout(streamRetryTimer);
      streamController?.abort();
      document.removeEventListener("visibilitychange", streamTask);
      window.removeEventListener("online", streamTask);
      stopPolling();
    };
  }, [taskId, reload, forkRefreshRequest, bootstrapReady, connectionBlocked, clearWorkstationReads, feedbackStore, visible,
    bootstrap?.taskEvents, bootstrap?.taskDetailCompact]);

  useEffect(() => {
    setHistoryBodies(new Map());
    setHistoryRequests(new Set());
  }, [taskId]);

  const bodyTargets = useMemo(() => {
    if (task?.view !== "compact") return [];
    return task.assignments.filter(item => item.bodiesLoaded === false && (
      liveStates.has(item.state) || historyRequests.has(item.assignmentId) || selectedAnchor === `assignment-${item.assignmentId}` ||
      item.result && (selectedAnchor === `result-${item.result.resultId}` || dispatchSource?.resultId === item.result.resultId)
    )).map(item => ({ id: item.assignmentId, state: item.state, resultId: item.result?.resultId }));
  }, [task, selectedAnchor, dispatchSource?.resultId, historyRequests]);
  const pendingBodyIds = useMemo(() => new Set(bodyTargets.map(target => target.id)), [bodyTargets]);

  function validHistoryBody(item, entry) {
    return Boolean(item && entry?.taskId === taskId && entry.state === item.state && entry.resultId === item.result?.resultId);
  }

  useEffect(() => {
    if (connectionBlocked || !visible || !bodyTargets.length) return;
    const missing = bodyTargets.filter(target => {
      const cached = historyBodies.get(target.id);
      return cached?.taskId !== taskId || cached.state !== target.state || cached.resultId !== target.resultId;
    });
    if (!missing.length) return;
    const controller = new AbortController();
    void Promise.all(missing.slice(0, 4).map(async target => {
      let content;
      try {
        const response = await api(taskBodyPath(taskId, target.id), { signal: controller.signal });
        if (response.version && response.version !== task.version && target.state !== "succeeded") {
          wakeTaskPoll.current?.();
          return null;
        }
        const body = response.bodies?.find(item => item.assignmentId === target.id);
        content = body ? { body } : { error: "工作机未返回派发正文。" };
      } catch (error) {
        content = { error: error.message };
      }
      return [target.id, { ...content, taskId, state: target.state, resultId: target.resultId }];
    })).then(entries => {
      if (!controller.signal.aborted && currentTaskId.current === taskId) {
        const currentEntries = entries.filter(Boolean);
        if (currentEntries.length) setHistoryBodies(current => new Map([...current, ...currentEntries]));
      }
    });
    return () => controller.abort();
  }, [bodyTargets, task?.version, taskId, historyBodies, connectionBlocked, visible]);

  useLayoutEffect(() => {
    if (!task || pendingFeedback.current?.data !== task) return;
    feedbackStore.publish(pendingFeedback.current.snapshot, true);
    pendingFeedback.current = null;
  }, [task, feedbackStore]);

  useLayoutEffect(() => {
    if (evidenceAssignment) evidenceHeading.current?.focus({ preventScroll: true });
  }, [evidenceAssignment]);

  useLayoutEffect(() => {
    if (visible && taskId) taskHeading.current?.focus({ preventScroll: true });
  }, [visible, taskId]);

  useLayoutEffect(() => {
    const scroller = workspaceScroll.current;
    if (!scroller || !visible) return;
    if (!task) {
      scroller.scrollTop = 0;
      scrolledTaskId.current = null;
      return;
    }
    if (scrolledTaskId.current !== task.taskId) {
      scrolledTaskId.current = task.taskId;
      const anchor = activeAnchor();
      if (anchor) pendingAnchor.current = { taskId: task.taskId, anchor };
      else scroller.scrollTop = scroller.scrollHeight;
    }
    const pending = pendingAnchor.current;
    if (pending?.taskId === task.taskId && location.hash === `#${encodeURIComponent(pending.anchor)}`) {
      const target = document.getElementById(pending.anchor);
      if (target && scroller.contains(target) && !target.closest("[data-body-pending]")) {
        pendingAnchor.current = null;
        target.scrollIntoView({ block: "start" });
      }
      return;
    }
    const reading = readingAnchor.current;
    readingAnchor.current = null;
    if (reading?.taskId === task.taskId) {
      const target = document.getElementById(reading.id);
      if (target && scroller.contains(target)) {
        scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - reading.offset;
      }
    }
  }, [task, dispatchSource, toolsPage, selectedAnchor, visible, workstationContent, historyBodies]);

  useLayoutEffect(() => {
    if (visible && !taskId && !toolsPage && focusNewTask.current && focusNewTaskControl()) {
      focusNewTask.current = false;
    }
  }, [taskId, bootstrap, toolsPage, visible, selectedAnchor, focusRevision, pending, workstationContent]);

  useEffect(() => {
    const sync = () => setPending(pendingCommands());
    const stopSync = subscribe("pending", sync);
    sync();
    const syncStorage = event => {
      if (affectsStorageEvent(event)) sync();
    };
    const restore = event => {
      if (event.persisted) {
        sync();
        setReload(value => value + 1);
      }
    };
    const routeChanged = event => {
      if (!isCurrent()) return;
      const id = taskFromLocation();
      const showTools = toolsFromLocation();
      const searchHistory = historyFromLocation();
      setHistoryOpen(searchHistory);
      setProjectManagerOpen(false);
      selectTask(id, showTools);
      if ((event.type === "windrose-launch" || event.type === "windrose-route") && !id && !showTools && !searchHistory &&
        workspaceView() === "workstation") {
        focusNewTaskAfterRoute();
      }
      const anchor = activeAnchor();
      setSelectedAnchor(anchor);
      setSelectedApproval(approvalFromLocation());
      if (id && anchor) revealAnchor(id, anchor);
    };
    const shortcuts = event => {
      if (document.querySelector("dialog[open]")) return;
      if (event.key === "Escape" && sidebarToggle.current?.getAttribute("aria-expanded") === "true") {
        closeSidebar(true);
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (workspaceView() !== "workstation") return;
        event.preventDefault();
        setHistoryOpen(true);
      }
    };
    window.addEventListener("storage", syncStorage);
    window.addEventListener("pageshow", restore);
    window.addEventListener("popstate", routeChanged);
    window.addEventListener("hashchange", routeChanged);
    window.addEventListener("windrose-route", routeChanged);
    window.addEventListener("windrose-launch", routeChanged);
    window.addEventListener("keydown", shortcuts);
    return () => {
      stopSync();
      window.removeEventListener("storage", syncStorage);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("popstate", routeChanged);
      window.removeEventListener("hashchange", routeChanged);
      window.removeEventListener("windrose-route", routeChanged);
      window.removeEventListener("windrose-launch", routeChanged);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);

  useLayoutEffect(() => subscribe("draft-cleared", ({ detail: key }) => {
    const input = composerInput.current;
    if (input?.dataset.draftKey === key) input.value = "";
    showDispatchRecoveries(client.dispatchRecoveries);
    showTransientSource(client.dispatchSources.get(currentTaskId.current));
  }), [client]);

  function dispatchOrigin() {
    const draftKey = composerInput.current?.dataset.draftKey;
    return { taskId: currentTaskId.current, url: documentUrl(), visit: getRouteVisit(),
      draftKey, draftRevision: drafts.current.get(draftKey)?.revision };
  }

  function originStillOpen(origin) {
    return isCurrent() && currentTaskId.current === origin.taskId &&
      documentUrl() === origin.url && getRouteVisit() === origin.visit;
  }

  function refreshAfterCancel(affectedTaskId) {
    setQueueReload(value => value + 1);
    onWorkstationUpdate();
    if (affectedTaskId === currentTaskId.current) wakeTaskPoll.current?.();
  }

  function restoreDraft(command, key, { source = null } = {}) {
    const { instruction } = command.input;
    const existing = drafts.current.get(key);
    const sameImage = existing?.image && command.draft?.imageDraftId &&
      imageDraftIds.get(existing.image.file) === command.draft.imageDraftId;
    const previous = dispatchRecoveries.get(key);
    const activeForm = composerInput.current?.dataset.draftKey === key ? composerInput.current.form : null;
    const previousSource = previous ? previous.source : activeForm ? dispatchSource : null;
    const previousSession = previous?.sessionId || activeForm?.elements.namedItem("sessionId")?.value;
    const replacesSource = previousSource && !sameDispatchSource(previousSource, source);
    if ((existing?.instruction && existing.instruction !== instruction || existing?.image && !sameImage ||
      replacesSource || previousSession) &&
      !window.confirm("取回将替换当前草稿中不同的指令、截图或派发来源。继续吗？")) return false;
    if (command.key) {
      const pending = pendingCommands();
      if (!pending.some(item => item.key === command.key)) {
        setPending(pending);
        return false;
      }
    }
    draftRestoreGenerations.current.set(key, Symbol());
    const restored = setDraft(drafts.current, key, { instruction,
      ...(!sameImage ? { image: undefined } : {}),
    });
    if (keepTextDrafts()) void draftJournal.record(key, restored.revision, instruction).catch(() => {});
    const input = composerInput.current;
    if (input?.dataset.draftKey === key) {
      input.value = instruction;
      input.setCustomValidity("");
    }
    if (command.key) removePending(command.key);
    return true;
  }

  function recoverDispatch(command, id, projectId, source, {
    fromFailed = false, handoff = false, unconfirmedFork = false,
  } = {}) {
    const key = JSON.stringify(id ? ["task", id] : ["project", projectId]);
    if (!restoreDraft(command, key, { source })) return;
    const switchingTask = currentTaskId.current !== id;
    navigate(id);
    if (isForkCommand(command) && source?.forkFromAssignmentId) {
      setForkRefreshRequest({ taskId: id, assignmentId: source.forkFromAssignmentId });
    }
    setDispatchRecoveries(current => new Map(current).set(key, {
      key: crypto.randomUUID(), input: command.input, source, toolId: command.input.toolId, handoff,
      requireImage: Boolean(command.input.imageId || command.hadImage),
      sessionMode: isRecentCommand(command) ? "recent" : command.input.sessionId || command.input.reselectSession ? "existing" : "new",
      sessionId: "",
    }));
    if (!id) setRecoveryProject({ id: projectId });
    if (switchingTask) focusTaskComposer.current = true;
    else focusComposer();
    setMessage(unconfirmedFork ? "已取回分叉草稿。原派发的受理状态仍未确认。"
      : fromFailed ? "已取回失败派发。原派发可能已产生文件或其他副作用，请检查后再提交。"
      : "已取回派发草稿。请核对来源、工具和截图后再提交。");
  }

  function restoreFailedDispatch(item, mode) {
    if (!task || !canRecoverAssignment(item) || busy) return;
    if (!projects.some(project => project.id === task.projectId)) {
      setMessage("原项目已不可用。可复制本轮指令。");
      return;
    }
    const originalSource = item.sourceResultId ? { resultId: item.sourceResultId, range: item.sourceRange,
      ...(item.sourceRange === undefined ? { unknownRange: true } : {}) }
      : item.resumeFromAssignmentId ? { assignmentId: item.resumeFromAssignmentId } : null;
    const handoff = mode === "handoff";
    const fork = mode === "fork";
    if (fork && (!item.canFork || item.forkStatus === "unknown")) return;
    // A fixed attachment or explicit result range belongs to its original result.
    const keepHandoffSource = handoff && item.sourceResultId &&
      (item.hasMaterial || item.sourceRange || item.sourceRange === undefined);
    const latestResult = handoff && !keepHandoffSource
      ? task.assignments.findLast(entry => entry.state === "succeeded" && entry.result)?.result : null;
    const source = fork ? { forkFromAssignmentId: item.assignmentId }
      : handoff && !keepHandoffSource ? latestResult && { resultId: latestResult.resultId }
      : originalSource;
    const { instruction, toolId, modelId, reasoningEffort, sessionOptions } = item;
    recoverDispatch({ input: { instruction, toolId, modelId, reasoningEffort, sessionOptions,
      ...(item.hasMaterial && source?.resultId === item.sourceResultId
        ? { material: { reuseFromAssignmentId: item.assignmentId } } : {}),
      reselectSession: !mode && item.resumed && !item.resumeFromAssignmentId }, hadImage: Boolean(item.image) },
    task.taskId, task.projectId, source, { fromFailed: true, handoff });
  }

  async function restorePendingDispatch(command) {
    const targetInstanceId = command.instanceId ?? null;
    if (getBindingError() || !workstation.matchesTarget(command)) return;
    const id = command.path === "/api/tasks" ? null : decodeURIComponent(command.path.split("/")[3]);
    const { sourceResultId, sourceRange, resumeFromAssignmentId, forkFromAssignmentId } = command.input;
    const origin = dispatchOrigin();
    setBusy(true);
    try {
      const anchorId = sourceResultId ? `result-${sourceResultId}` : resumeFromAssignmentId ? `assignment-${resumeFromAssignmentId}` : undefined;
      const original = id ? await api(taskDetailPath(id, bootstrap?.taskDetailCompact === true, anchorId), undefined, targetInstanceId) : null;
      if (!originStillOpen(origin)) return;
      const resultSource = sourceResultId && original?.assignments.find(item => item.result?.resultId === sourceResultId);
      let selectedText = resultSource?.result?.text;
      if (sourceRange && resultSource?.bodiesLoaded === false) {
        const response = await api(taskBodyPath(id, resultSource.assignmentId), undefined, targetInstanceId);
        if (!originStillOpen(origin)) return;
        selectedText = response.bodies?.find(item => item.assignmentId === resultSource.assignmentId &&
          item.result?.resultId === sourceResultId)?.result?.text;
      }
      const originalProjectId = original?.projectId ?? command.input.projectId;
      const originalProject = projects.find(project => project.id === originalProjectId ||
        (originalProjectId && project.previousId === originalProjectId));
      if (originalProject?.archived && !id) {
        setMessage("原项目已归档。恢复项目后可取回派发草稿。");
        return;
      }
      const projectId = originalProject?.id;
      if (!projects.some(project => project.id === projectId) || (isExcerptCommand(command) && !hasExcerptSource(command)) ||
        (isForkCommand(command) && !hasForkSource(command)) ||
        (sourceResultId && (resultSource?.state !== "succeeded" || sourceRange &&
          (typeof selectedText !== "string" || !isValidSourceRange(selectedText, sourceRange)))) ||
        (resumeFromAssignmentId && !isRecentCommand(command) && !original?.assignments.some(item =>
          item.assignmentId === resumeFromAssignmentId && item.state === "succeeded" && item.sessionId))) {
        setMessage("原项目或派发来源已不可用。可复制原指令后重新选择。");
        return;
      }
      const source = sourceResultId ? { resultId: sourceResultId, range: sourceRange }
        : resumeFromAssignmentId ? { assignmentId: resumeFromAssignmentId }
        : forkFromAssignmentId ? { forkFromAssignmentId } : null;
      const unconfirmed = !canRestoreCommand(command);
      if (unconfirmed &&
        !window.confirm("原派发可能已受理或执行。取回仅结束本地核对，不会撤销原派发。继续吗？")) return;
      recoverDispatch(command.materialTextMissing
        ? { ...command, input: { ...command.input, material: { ...command.input.material, requiresText: true } } }
        : command, id, projectId, source, { unconfirmedFork: unconfirmed && isForkCommand(command) });
    } catch (error) {
      setMessage(error.status === 404 && error.fromApi ? "原任务已不可用。可复制原指令后重新选择。" : error.message);
    } finally {
      setBusy(false);
    }
  }

  function discardPendingRecovery(command) {
    if (!window.confirm(canRestoreCommand(command) ? "丢弃此待恢复的派发记录？"
      : "原派发可能已受理或执行。结束核对只移除本地记录，不会撤销原派发。继续吗？")) return;
    removePending(command.key);
  }

  function setMessage(text, pendingKey) {
    setDispatchNotice(text ? { text, pendingKey } : null);
  }

  async function copyText(text, message = "已复制原指令。", report = setMessage) {
    try {
      await navigator.clipboard.writeText(text);
      report(message);
    } catch {
      report("无法写入剪贴板，请检查浏览器权限后重试。");
    }
  }

  async function send(command, checkOnly = false, origin = dispatchOrigin(), fresh = false) {
    const targetInstanceId = command.instanceId ?? null;
    if (getBindingError() || !workstation.matchesTarget(command)) return;
    if (command.imageRecovery && (canRestoreCommand(command) || !checkOnly)) return;
    const finishWrite = fresh ? null : beginWrite();
    if (!fresh && !finishWrite) return;
    const cancellation = /^\/api\/assignments\/[^/]+\/(?:cancel|stop)$/.test(command.path);
    const dispatch = isDispatchCommand(command);
    const excerpt = isExcerptCommand(command);
    const fork = isForkCommand(command);
    const recent = isRecentCommand(command);
    const report = cancellation ? setCancelMessage : text => setMessage(text, recent ? command.key : undefined);
    let checkingReceipt = checkOnly || command.materialTextMissing;
    let foundOriginalReceipt = false;
    let recentRouteMissing = false;
    const waitingForImage = fresh && command.input?.imageId ? {
      url: origin.url, visit: origin.visit, message: "截图已上传，正在等待派发受理…",
    } : null;
    setBusy(true);
    setAcceptance(waitingForImage);
    setMessage("");
    setCancelMessage("");
    try {
      let receipt;
      const receiptPath = `/api/commands/${encodeURIComponent(command.key)}`;
      if (!fresh && !checkingReceipt && dispatch) {
        try {
          receipt = await api(receiptPath, undefined, targetInstanceId);
          foundOriginalReceipt = true;
        } catch (error) {
          if (error.status !== 404 || error.errorCode !== "COMMAND_RECEIPT_MISSING") throw error;
        }
      }
      if (!receipt && !checkingReceipt) {
        try {
          receipt = await api(command.path, {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": command.key },
            body: JSON.stringify(command.input),
          }, targetInstanceId);
        } catch (error) {
          recentRouteMissing = recent && error.status === 404 && error.fromApi && error.errorCode !== "DISPATCH_REJECTED";
          if (fresh || !(excerpt || fork || recent) || error.status !== 404 || !error.fromApi ||
            error.errorCode === "DISPATCH_REJECTED") throw error;
          // A downgraded workstation can still return a receipt for an earlier submission.
          checkingReceipt = true;
        }
      }
      if (checkingReceipt) {
        receipt = await api(receiptPath, undefined, targetInstanceId);
        foundOriginalReceipt = true;
      }
      const preferencesCommand = /^\/api\/tools\/[^/]+\/preferences$/.test(command.path);
      if (preferencesCommand) {
        if (!receipt.preferences || typeof receipt.preferences !== "object") throw new Error("回执缺少工具默认设置");
        removePending(command.key);
        setReload(value => value + 1);
        if (originStillOpen(origin)) setMessage("已保存工具默认设置。");
        setBusy(false);
        return;
      }
      if (typeof receipt.taskId !== "string") throw new Error("回执缺少任务标识");
      if (cancellation) {
        removePending(command.key);
        refreshAfterCancel(receipt.taskId);
        if (originStillOpen(origin)) report(command.path.endsWith("/stop") ? "已请求停止执行。" : "已取消排队派发。");
        setBusy(false);
        return;
      }
      const stillAtOrigin = originStillOpen(origin);
      const currentDraftKey = composerInput.current?.dataset.draftKey;
      const sameDraft = origin.draftKey === undefined ? !drafts.current.has(currentDraftKey)
        : currentDraftKey === origin.draftKey && drafts.current.get(currentDraftKey)?.revision === origin.draftRevision;
      removePending(command.key);
      if (command.draft?.persistentRevision) {
        void draftJournal.remove(command.draft.key, command.draft.persistentRevision).catch(() => {});
        void dispatchDraftJournal.remove(command.draft.key, command.draft.persistentRevision).catch(() => {});
      }
      if (command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
        drafts.current.delete(command.draft.key);
        draftRestoreGenerations.current.delete(command.draft.key);
        client.modelChoices.delete(command.draft.key);
        const choiceKey = command.path === "/api/tasks" ? null : receipt.taskId;
        const choice = client.dispatchChoices.get(choiceKey);
        if (choice?.draftKey === command.draft.key || (choiceKey === null && choice?.project === command.input.projectId)) {
          client.dispatchChoices.delete(choiceKey);
        } else if (choiceKey !== null && choice && choice.sessionMode !== "recent") {
          if (choice.tool) client.dispatchChoices.set(choiceKey, { ...choice, sessionMode: "recent", sessionId: "" });
          else client.dispatchChoices.delete(choiceKey);
        }
        if (choiceKey !== null) client.dispatchSources.delete(receipt.taskId);
        client.dispatchRecoveries = new Map(client.dispatchRecoveries);
        client.dispatchRecoveries.delete(command.draft.key);
        client.draftCleared(command.draft.key);
      }
      if (stillAtOrigin) {
        if (sameDraft && origin.taskId !== receipt.taskId) navigate(receipt.taskId);
        if (dispatch && (foundOriginalReceipt || command.input?.imageId || !sameDraft)) {
          setAcceptance({ taskId: receipt.taskId, url: documentUrl(), visit: getRouteVisit(),
            message: foundOriginalReceipt ? "已查到原回执，工作机已受理。"
              : command.input?.imageId ? "带图派发已受理。" : "工作机已受理派发。" });
        }
      }
      setReload(value => value + 1);
      onWorkstationUpdate();
      setBusy(false);
    } catch (error) {
      if (error.errorCode === "TARGET_BINDING_CHANGED") {
        report("原请求已保留，可在恢复原连接后核对。");
      } else if (isLoginError(error)) {
        setNeedsLogin(true);
        report(workstation.targetBinding ? "请求已暂存。更新本机连接配置后可核对。" : "请求已暂存。重新登录后可核对。");
      } else if (!checkingReceipt && error.fromApi && error.errorCode === "SESSION_SETTINGS_CHANGED") {
        if (fresh && command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
          removePending(command.key);
          if (originStillOpen(origin)) setMessage(error.message);
        } else {
          updatePendingRecovery(command, "rejected");
          report(`${error.message}。工作机未受理，可取回原派发草稿。`);
        }
      } else if (recent && !checkingReceipt && error.status === 503 && error.errorCode === "AUTO_RESUME_UNVERIFIED") {
        report("暂时无法确认会话恢复能力。原请求仍待核对，可稍后重试。");
      } else if (recent && !checkingReceipt && [400, 404, 409, 422].includes(error.status)) {
        // Another tab may already have submitted this same key.
        const staleRecent = error.fromApi && error.status === 409 && error.errorCode === "AUTO_RESUME_STALE";
        if ((staleRecent || recentRouteMissing) &&
          command.path === `/api/tasks/${encodeURIComponent(currentTaskId.current)}/assignments/recent`) {
          invalidateTaskDetail();
        }
        const message = recentRouteMissing ? "当前工作机不支持自动续聊" : error.message;
        report(`${message}。原请求仍待核对。`);
      } else if (checkingReceipt && error.status === 404 && error.errorCode === "COMMAND_RECEIPT_MISSING") {
        if (command.materialTextMissing) {
          updatePendingRecovery(command, "noReceipt");
          report("工作机暂未找到原回执。可继续核对，或确认原派发可能已受理后取回草稿并重新选材。");
        } else if (command.imageRecovery) {
          updatePendingRecovery(command, "noReceipt");
          report("工作机暂未找到原回执。可复制原指令并结束核对。");
        } else if (excerpt && hasExcerptSource(command)) {
          report("工作机暂未找到回执。可升级后重试，或取回交接草稿。");
        } else if (fork && hasForkSource(command)) {
          report("工作机暂未找到回执。可继续核对，或确认受理状态未知后取回分叉草稿。");
        } else if (recentRouteMissing) {
          report("当前工作机不支持自动续聊，且暂未找到原回执。原请求仍待核对。");
        } else {
          report("工作机暂未找到回执。可用同一请求重试。");
        }
      } else if (!checkingReceipt && command.input?.imageId && error.status === 422 && error.fromApi) {
        const unavailable = error.errorCode === "INPUT_IMAGE_UNAVAILABLE";
        updatePendingRecovery(command, unavailable ? "unavailable" : "verify");
        report(unavailable ? "原截图引用已失效。可取回派发草稿并重新附图。" : `${error.message}。请先核对原回执。`);
      } else if (!checkingReceipt && dispatch && error.errorCode === "DISPATCH_REJECTED" &&
        (error.status === 400 || error.status === 404)) {
        updatePendingRecovery(command, "rejected");
        report(`${error.message}。工作机未受理，可取回原派发草稿。`);
      } else if (!checkingReceipt && fork && error.fromApi && error.status === 409 && error.errorCode === "FORK_REJECTED") {
        updatePendingRecovery(command, "rejected");
        setReload(value => value + 1);
        report(`${error.message}。工作机未受理，可取回原派发草稿。`);
      } else if (!checkingReceipt && isMaterialCommand(command) && error.status === 404 && error.fromApi && fresh) {
        updatePendingRecovery(command, "rejected");
        report("当前工作机或中继不支持固定材料交接。可取回草稿并明确移除材料。");
      } else if (!checkingReceipt && fork && error.status === 404 && error.fromApi && fresh) {
        updatePendingRecovery(command, "rejected");
        report("当前工作机或中继不支持分叉派发。可取回草稿后改用带交接新开。");
      } else if (!checkingReceipt && !dispatch && error.fromApi && [400, 404, 409, 413, 415, 422].includes(error.status)) {
        removePending(command.key);
        if (cancellation && error.status === 409) refreshAfterCancel(command.cancelTaskId);
        report(error.message);
      } else {
        report(`${error.message}。请求已暂存，恢复连接后可核对。`);
      }
      setBusy(false);
    } finally {
      if (waitingForImage) setAcceptance(current => current === waitingForImage ? null : current);
      finishWrite?.();
    }
  }

  async function submit(path, input, label, snapshot, cancelTaskId) {
    if (getBindingError() || busy || pendingCommands().some(item => !canRestoreCommand(item))) return;
    const finishWrite = beginWrite();
    if (!finishWrite) return;
    const origin = dispatchOrigin();
    const targetInstanceId = workstation.instanceId;
    setBusy(true);
    setMessage("");
    setCancelMessage("");
    try {
      const draftWrites = [];
      if (snapshot && keepTextDrafts()) draftWrites.push(draftJournal.record(snapshot.key, snapshot.revision, input.instruction));
      if (snapshot?.dispatch && keepDispatchDrafts()) {
        draftWrites.push(dispatchDraftJournal.record(snapshot.key, snapshot.revision, input.instruction, snapshot.dispatch));
      }
      const persistentDraft = draftWrites.length ? Promise.any(draftWrites).then(() => snapshot.revision, () => null) : null;
      if (snapshot?.image) {
        const { file, mimeType } = snapshot.image;
        const query = new URLSearchParams({ name: file.name });
        const draft = drafts.current.get(snapshot.key);
        if (draft?.revision === snapshot.revision) delete draft.uploadError;
        setUploadingImage(snapshot.key);
        try {
          const uploaded = await api(`/api/projects/${encodeURIComponent(snapshot.projectId)}/input-images?${query}`, {
            method: "POST", headers: { "Content-Type": mimeType }, body: file,
          }, targetInstanceId);
          if (typeof uploaded.imageId !== "string" || !uploaded.imageId) throw new Error("上传回执缺少图片标识。");
          input = { ...input, imageId: uploaded.imageId };
        } catch (error) {
          if (isLoginError(error)) setNeedsLogin(true);
          if (draft?.revision === snapshot.revision && drafts.current.get(snapshot.key) === draft) {
            draft.uploadError = `截图上传失败。${error.message} 草稿已保留，可重新提交。`;
          }
          return;
        } finally {
          setUploadingImage(null);
        }
        const pending = pendingCommands();
        if (pending.some(item => !canRestoreCommand(item))) {
          setPending(pending);
          setMessage("有请求待核对。请先核对后再提交截图。");
          return;
        }
      }
      if (getBindingError()) return;
      const command = { key: crypto.randomUUID(), path, input, label,
        ...(targetInstanceId ? { instanceId: targetInstanceId } : {}),
        ...(workstation.targetBinding ? { targetBinding: workstation.targetBinding } : {}),
      };
      if (snapshot) {
        command.draft = { key: snapshot.key, revision: snapshot.revision };
        const persistentRevision = await persistentDraft;
        if (persistentRevision) command.draft.persistentRevision = persistentRevision;
        if (snapshot.image) {
          const file = snapshot.image.file;
          const imageDraftId = imageDraftIds.get(file) ?? crypto.randomUUID();
          imageDraftIds.set(file, imageDraftId);
          command.draft.imageDraftId = imageDraftId;
        }
      }
      if (cancelTaskId) command.cancelTaskId = cancelTaskId;
      savePending(command, { retainInTab: isRecentCommand(command) });
      await send(command, false, origin, true);
    } catch {
      const report = cancelTaskId ? setCancelMessage : setMessage;
      report("浏览器无法暂存请求。请允许本地存储后重试。");
    } finally {
      finishWrite();
      setBusy(false);
    }
  }

  function cancelAssignment(assignmentId, affectedTaskId) {
    void submit(cancelPath(assignmentId), {}, "取消排队", undefined, affectedTaskId);
  }

  function stopAssignment(assignmentId, affectedTaskId) {
    void submit(stopPath(assignmentId), {}, "停止执行", undefined, affectedTaskId);
  }

  const assignmentStopping = bootstrap?.assignmentStopping === true;
  const tools = bootstrap?.tools ?? [];
  const projects = bootstrap?.projects ?? [];
  const activeProjects = projects.filter(project => !project.archived && !project.directoryUnavailable);
  const manageProjects = bootstrap?.projectManagement === true && !connectionBlocked
    ? () => setProjectManagerOpen(true) : undefined;
  const disableForms = accessLost || Boolean(connectionError) || busy || pending.some(item => !canRestoreCommand(item));
  const cancelDisabled = disableForms || Boolean(connectionError);
  const cancellingPath = busy && pending.find(command => command.cancelTaskId)?.path;
  const toolNames = useMemo(() => new Map(tools.map(tool => [tool.id, tool.name])), [tools]);
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const currentSummary = bootstrap?.tasks.find(entry => entry.taskId === taskId);
  const projectId = task?.projectId ?? currentSummary?.projectId;
  const projectDispatchUnavailable = projects.some(project => project.id === projectId &&
    (project.archived || project.directoryUnavailable));
  const taskTitle = task?.objective ?? currentSummary?.objective;
  const currentAssignment = task && (task.assignments.findLast(item => liveStates.has(item.state))
    ?? task.assignments.findLast(item => item.state === "needs_check")
    ?? task.assignments.findLast(item => item.state === "queued")
    ?? task.assignments.at(-1));
  const cancelledAt = currentAssignment ? currentAssignment.cancelledAt : currentSummary?.latestCancelledAt;
  const taskStatus = cancelledAt ? "cancelled" : currentAssignment?.state ?? currentSummary?.latestState;
  const currentPickerStatus = accessLost ? "access-lost"
    : connectionError?.status === 429 ? bootstrap ? "busy" : "busy-unverified"
      : connectionError ? "offline" : bootstrap ? "online" : "loading";
  const connection = bindingError ? { state: "offline", label: "目标绑定已失效" }
    : needsLogin ? { state: "offline", label: workstation.targetBinding ? "远端认证失败" : "需要重新登录" }
    : currentPickerStatus === "access-lost" ? { state: "offline", label: "工作机访问受限" }
    : currentPickerStatus.startsWith("busy") ? { state: "busy", label: "工作机请求繁忙" }
    : currentPickerStatus === "offline" ? { state: "offline", label: "工作机不可达" }
    : currentPickerStatus === "online" ? { state: "online", label: "工作机已连接" }
    : { state: "connecting", label: "正在连接" };
  usePwaBadge(workstation, bootstrap, connection);
  const targetLabel = name ?? workstation.instanceId ?? "本机工作台";
  const projectLabel = projectId ? projectNames.get(projectId) ?? projectId : null;
  const historyTitle = workstation.instanceId ? "当前工作机历史" : "本机历史";
  const records = useMemo(() => task?.assignments.map(item => {
    if (item.bodiesLoaded !== false) return item;
    const entry = historyBodies.get(item.assignmentId);
    if (!validHistoryBody(item, entry) || !entry.body) return item;
    const { assignmentId, ...body } = entry.body;
    return { ...item, ...body, bodiesLoaded: true };
  }), [task, historyBodies]);
  const { assignmentsById, assignmentGroups, results } = useMemo(() => {
    const assignments = records?.map((item, index) => ({
      item, label: `第 ${item.turn ?? index + 1} 次派发 · ${toolNames.get(item.toolId) ?? item.toolId}`,
    })) ?? [];
    return {
      assignmentsById: new Map(assignments.map(entry => [entry.item.assignmentId, entry])),
      assignmentGroups: conversationGroups(assignments),
      results: new Map(assignments.flatMap(({ item, label }) =>
        item.result ? [[item.result.resultId, { ...item.result, label, assignmentId: item.assignmentId,
          deliveryEvidence: item.deliveryEvidence, hasMaterial: item.hasMaterial }]] : [],
      )),
    };
  }, [records, toolNames]);
  const openEvidence = assignmentsById.get(evidenceAssignment);
  const chosenResult = results.get(dispatchSource?.resultId);
  const selectedResult = typeof chosenResult?.text === "string" ? chosenResult : null;
  const selectedSourceLoading = Boolean(chosenResult && !selectedResult);
  const resumeFrom = assignmentsById.get(dispatchSource?.assignmentId);
  const forkFrom = assignmentsById.get(dispatchSource?.forkFromAssignmentId);
  const sidebarPending = sidebarOpen ? pending.filter(command => command.cancelTaskId) : [];
  const workspacePending = sidebarOpen ? pending.filter(command => !command.cancelTaskId) : pending;
  const message = dispatchNotice && (!dispatchNotice.pendingKey || pending.some(command => command.key === dispatchNotice.pendingKey))
    ? dispatchNotice.text : "";
  const sidebarCancelMessage = sidebarOpen ? cancelMessage : "";

  function updateRecovery(key, changes) {
    setDispatchRecoveries(current => {
      const recovery = current.get(key);
      return recovery ? new Map(current).set(key, { ...recovery, ...changes }) : current;
    });
  }

  function chooseSource(source, targetTaskId = taskId) {
    const key = JSON.stringify(["task", targetTaskId]);
    if (drafts.current.has(key)) setDraft(drafts.current, key, {});
    const recovery = dispatchRecoveries.get(key);
    const isHandoff = Boolean(source?.resultId);
    if (recovery) {
      const changed = !sameDispatchSource(recovery.source, source);
      const beforeHandoff = recovery.source?.resultId ? recovery.beforeHandoff
        : { source: recovery.source, key: recovery.key, material: recovery.input.material };
      updateRecovery(key, { source, ...(isHandoff ? { beforeHandoff } : {
        sessionMode: "new", sessionId: "", beforeHandoff: undefined, handoffToolId: undefined,
      }), ...(changed ? {
        key: crypto.randomUUID(), input: { ...recovery.input, material: recovery.input.material && source?.resultId
          ? { requiresReselection: true } : undefined },
      } : {}) });
    } else {
      const beforeHandoff = transientSource?.source?.resultId ? transientSource.beforeHandoff : transientSource;
      setTransientSource({ source, explicit: true, ...(isHandoff ? {
        beforeHandoff, handoffToolId: transientSource?.handoffToolId,
      } : {}) });
    }
    focusComposer();
  }

  function removeHandoff() {
    if (taskRecovery && !taskRecovery.beforeHandoff) {
      chooseSource(null);
      return;
    }
    if (drafts.current.has(taskDraftKey)) setDraft(drafts.current, taskDraftKey, {});
    if (taskRecovery) {
      const { source, key, material } = taskRecovery.beforeHandoff;
      updateRecovery(taskDraftKey, { source, key, beforeHandoff: undefined, handoffToolId: undefined,
        input: { ...taskRecovery.input, material } });
    } else {
      setTransientSource(transientSource?.beforeHandoff);
    }
    focusComposer();
  }

  function chooseHandoffTool(toolId) {
    if (taskRecovery) updateRecovery(taskDraftKey, { handoffToolId: toolId });
    else setTransientSource({ ...transientSource, handoffToolId: toolId });
  }

  function focusComposer() {
    if (composerInput.current) composerInput.current.focus({ preventScroll: true });
    else focusTaskComposer.current = true;
  }

  function focusNewTaskControl() {
    const anchor = activeAnchor();
    const heading = pendingGroups.some(group => group.anchor === anchor) ? document.getElementById(anchor) : null;
    const control = heading ?? composerInput.current;
    if (!control?.getClientRects().length) return false;
    control.focus({ preventScroll: control !== heading });
    return true;
  }

  function focusNewTaskAfterRoute() {
    focusNewTask.current = true;
    refreshNewTaskFocus(value => value + 1);
  }

  function closeEvidence() {
    setEvidenceAssignment(null);
    setEvidenceMessage("");
    requestAnimationFrame(() => evidenceTrigger.current?.focus({ preventScroll: true }));
  }

  const [savedFailedDraft, setSavedFailedDraft] = useState(null);
  const mayRestoreFailedDraft = visible && taskId && currentAssignment?.state === "failed" && keepDispatchDrafts();
  useEffect(() => {
    if (!mayRestoreFailedDraft || connectionBlocked) return;
    let active = true;
    void dispatchDraftJournal.read(taskDraftKey).then(versions => {
      if (active) setSavedFailedDraft(versions.length ? taskId : null);
    }).catch(() => {});
    return () => { active = false; };
  }, [mayRestoreFailedDraft, taskId, taskDraftKey, dispatchDraftJournal, connectionBlocked]);
  const showComposer = Boolean(DispatchForm && visible && !toolsPage && bootstrap && (!taskId || task) &&
    (currentAssignment?.state !== "failed" || taskRecovery || transientSource?.source ||
      mayRestoreFailedDraft && savedFailedDraft === taskId));
  useLayoutEffect(() => {
    if (!showComposer || !focusTaskComposer.current || !composerInput.current) return;
    focusTaskComposer.current = false;
    composerInput.current.focus({ preventScroll: true });
  }, [showComposer, taskId]);
  const composer = showComposer && <div className="composer-dock">
    <section className="composer" id="dispatch"
      aria-label={dispatchSource?.forkFromAssignmentId ? "分叉续聊" : selectedResult ? "交接结果"
        : resumeFrom ? "继续此会话" : task ? "再次派发" : "新任务指令"}>
      <DispatchForm key={taskId ?? ""} task={task} projects={projects} tools={tools}
        feedbackStore={feedbackStore} canReadSessionTelemetry={bootstrap?.sessionTelemetry === true}
        selectedResult={selectedResult} sourceRange={dispatchSource?.range}
        useWholeResult={() => chooseSource({ resultId: selectedResult.resultId })}
        resumeFrom={resumeFrom} forkFrom={forkFrom} clearSource={() => chooseSource(null)}
        automaticResume={automaticResume} recentChanged={recentChanged} waitingForRecent={waitingForRecent}
        removeHandoff={removeHandoff} chooseHandoffTool={chooseHandoffTool}
        handoffToolId={taskRecovery ? taskRecovery.handoffToolId : transientSource?.handoffToolId}
        continueRecent={() => {
          if (taskRecovery) updateRecovery(taskDraftKey, { source: null, sessionMode: "recent", sessionId: "" });
          else {
            setTransientSource(undefined);
            refreshDispatchSource(value => value + 1);
          }
        }}
        forkSourceRefreshing={forkSourceRefreshing}
        refreshForkSource={() => setForkRefreshRequest({ taskId, assignmentId: dispatchSource.forkFromAssignmentId })}
        busy={disableForms} sourceBodyPending={selectedSourceLoading && !validHistoryBody(
          assignmentsById.get(chosenResult?.assignmentId)?.item, historyBodies.get(chosenResult?.assignmentId))}
        onSubmit={submit} inputRef={composerInput}
        drafts={drafts} uploadingImage={uploadingImage}
        draftRestoreGenerations={draftRestoreGenerations}
        dispatchRecoveries={dispatchRecoveries} updateRecovery={updateRecovery}
        onRestoreStructured={(key, dispatch) => {
          const { source, toolId, sessionMode, sessionId, requireImage, ...settings } = dispatch;
          setDispatchRecoveries(current => new Map(current).set(key, {
            key: crypto.randomUUID(), input: settings, toolId, sessionMode, sessionId, source, requireImage,
            structured: true,
          }));
        }}
        recoveryProject={recoveryProject}
        consumeRecoveryProject={value => setRecoveryProject(current => current === value ? null : current)}
        dispatchSource={dispatchSource} importFiles={importFiles} setImportFiles={setImportFiles} targetLabel={targetLabel}
        canHandoffMaterials={bootstrap?.handoffMaterials === true} canPreviewSession={bootstrap?.sessionPreview === true}
        queueSnapshotAt={bootstrap?.queue.snapshotAt}
        onManageProjects={manageProjects} newTaskSeed={newTaskSeed} onConsumeNewTaskSeed={onConsumeNewTaskSeed}
        onDraftSourceChange={pinDraftSource}
        targetControl={<WorkstationPicker entries={selectableWorkstations.map(entry => entry.key === workstation.storageKey("")
          ? { ...entry, status: currentPickerStatus } : entry)} value={workstation.storageKey("")}
          disabled={busy || Boolean(uploadingImage) || pending.length > 0}
          onChange={key => onWorkstationChange(key, composerInput.current?.value ?? "")} />} />
    </section>
  </div>;

  function renderAssignment({ item, label }) {
    const anchored = selectedAnchor === `assignment-${item.assignmentId}` ||
      Boolean(item.result && selectedAnchor === `result-${item.result.resultId}`);
    if (item.bodiesLoaded === false && !liveStates.has(item.state)) {
      const entry = historyBodies.get(item.assignmentId);
      const error = validHistoryBody(item, entry) ? entry.error : null;
      const pending = !error && pendingBodyIds.has(item.assignmentId);
      return <article key={item.assignmentId} className="assignment" id={`assignment-${item.assignmentId}`}
        data-assignment={item.assignmentId} data-body-pending={pending || undefined}>
        {item.result && <span id={`result-${item.result.resultId}`} />}
        <p>{label} · <StatusBadge state={item.cancelledAt ? "cancelled" : item.state} /></p>
        {error && <p role="status">{error}</p>}
        <button type="button" className="quiet" disabled={pending} onClick={() => {
          setHistoryBodies(current => {
            if (!current.has(item.assignmentId)) return current;
            const next = new Map(current);
            next.delete(item.assignmentId);
            return next;
          });
          setHistoryRequests(current => new Set(current).add(item.assignmentId));
        }}>{pending ? "正在读取正文…" : error ? "重试读取正文" : "读取本轮正文"}</button>
      </article>;
    }
    return <Assignment key={item.assignmentId} item={item}
    label={label} source={results.get(item.sourceResultId)}
    materialSourceLabel={resultId => results.get(resultId)?.label}
    resumeSource={assignmentsById.get(item.resumeFromAssignmentId)}
    forkSource={assignmentsById.get(item.forkFromAssignmentId)}
    onSelect={id => chooseSource({ resultId: id })}
    canQuote={item.result?.resultId === selectionResultId}
    selectionFor={selectionFor}
    onQuote={(id, range = selectionFor(id)) => {
      if (range) chooseSource({ resultId: id, range });
    }}
    onResume={id => chooseSource({ assignmentId: id })}
    busy={disableForms} onSubmit={submit} onCopyText={copyText} onRestoreFailed={restoreFailedDispatch}
    feedbackStore={feedbackStore} taskId={taskId}
    approvalConnection={!connectionBlocked} approvalsAvailable={bootstrap?.toolApprovals === true}
    requestedApproval={selectedAnchor === `assignment-${item.assignmentId}` ? selectedApproval : null}
    onApprovalUpdate={() => { wakeTaskPoll.current?.(); onWorkstationUpdate(); }}
    onCancel={cancelAssignment}
    onStop={assignmentStopping ? stopAssignment : undefined}
    cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} dispatchUnavailable={projectDispatchUnavailable}
    query={anchored && searchMatch?.taskId === taskId && searchMatch.anchor === selectedAnchor ? searchMatch.query : ""}
    evidenceOpen={item.assignmentId === evidenceAssignment}
    onOpenEvidence={event => {
      if (evidenceAssignment === item.assignmentId) closeEvidence();
      else {
        evidenceTrigger.current = event.currentTarget;
        setEvidenceMessage("");
        setEvidenceAssignment(item.assignmentId);
      }
    }} />;
  }

  return (
    <>
      <PwaTitlebar target={targetLabel} connection={connection.label} />
      <TaskSidebar open={sidebarOpen} toolsPage={toolsPage} taskId={taskId}
        projectNames={projectNames} toolNames={toolNames}
        bootstrap={bootstrap} connection={connection}
        onNavigate={followTaskLink} onOpenHistory={() => setHistoryOpen(true)}
        directory={directory} loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry}
        onManageProjects={manageProjects} onOpenOverview={onOpenOverview} onSearchOverview={onSearchOverview}
        onNewTask={() => onNewTask(projectId)} newTaskHref={newTaskHref} overviewActive={overviewActive} targetLabel={targetLabel}
        workstationActive={visible} historyTitle={historyTitle}
        pending={pending} overviewTasks={overviewTasks} taskFilter={taskFilter} taskSearch={taskSearch}
        queueOpen={queueOpen} onQueueToggle={setQueueOpen}
        overviewQueuedCount={overviewActive ? overviewQueuedCount : undefined}
        onCancel={cancelAssignment} cancellingPath={cancellingPath}
        cancelDisabled={cancelDisabled || (overviewActive && !overviewQueueReady)}
        cancellationFeedback={(sidebarCancelMessage || sidebarPending.length > 0) && <div className="queue-cancellation-feedback">
          {sidebarCancelMessage && <div className="notice" role="alert">{sidebarCancelMessage}</div>}
          <PendingCommands commands={sidebarPending} disabled={busy || accessLost} onSend={send} />
        </div>} />
      {sidebarOpen && <button type="button" className="sidebar-scrim" aria-label="关闭任务列表"
        tabIndex={-1} onClick={() => closeSidebar(true)} />}
      <main className={`workspace${toolsPage ? "" : taskId ? " task-workspace" : " new-task-workspace"}`} hidden={!visible}>
        <header className="workspace-topbar">
          <div className="workspace-topbar-content">
            <div className="workspace-navigation">
              <a href={overviewLink} className="quiet overview-back" onClick={event => followLink(event, onOpenOverview)}>
                <ChevronLeft size={14} aria-hidden="true" />总览
              </a>
              <button ref={sidebarToggle} type="button" className="sidebar-toggle quiet" aria-label="任务列表"
                aria-expanded={sidebarOpen} aria-controls="task-sidebar" onClick={() => setSidebarOpen(open => !open)}>
                <PanelLeft size={14} aria-hidden="true" />任务
              </button>
            </div>
            {taskId ? <div className="workspace-heading">
              <h1 ref={taskHeading} className="workspace-title" tabIndex={-1} title={taskTitle}>{taskTitle ?? "任务详情"}</h1>
              <div className="workspace-task-context">
                {projectLabel && <>
                  <span className="workspace-project" title={projectLabel}>{projectLabel}</span>
                  <span aria-hidden="true">·</span>
                </>}
                <span className="workspace-task-target" title={targetLabel}>
                  <Monitor size={13} aria-hidden="true" /><span>{targetLabel}</span>
                </span>
              </div>
            </div> : <div className="workspace-heading">
              <p className="workspace-project">{projectLabel ?? (toolsPage ? "设置与状态" : "任务工作台")}</p>
              <h1 className="workspace-title">{toolsPage ? "工具中心" : "新任务"}</h1>
              <span className="workspace-target-tag" title={targetLabel}>{targetLabel}</span>
            </div>}
            <div className="workspace-meta">
              {taskStatus && <StatusBadge state={taskStatus} />}
              {!accessLost && <PwaNotifications workstation={workstation} api={api} compact={Boolean(taskId)} />}
            </div>
          </div>
        </header>
        {MessageScroller ? <MessageScroller.Provider autoScroll={Boolean(taskId && !selectedAnchor)} defaultScrollPosition="start">
        <MessageScroller.Root className="workspace-message-root">
        <MessageScroller.Viewport className="workspace-scroll" ref={workspaceScroll} aria-label="任务内容">
          <div className={`conversation${toolsPage ? " tools-conversation" : taskId ? "" : " new-conversation"}`}>
            {updateAction && <div className="notice" role="status">更新可用。
              <button type="button" className="quiet" disabled={busy || Boolean(uploadingImage)} onClick={reloadWorkspace}>更新并重开</button>
            </div>}
            {launchNotice && <div className="notice" role="status">{launchNotice}</div>}
            {importFiles?.length > 0 && (!bootstrap || toolsPage || (taskId && !task)) &&
              <div className="notice" role="status">交接材料待预览。请选择项目并打开任务输入页。
                <button className="quiet" type="button" onClick={() => navigate(null)}>打开新任务</button>
                <button className="quiet" type="button" onClick={() => setImportFiles(null)}>取消导入</button>
              </div>}
            {bindingError ? <div className="notice" role="alert">
              <p>目标工作机连接已变更。请恢复原连接后核对旧请求，或打开当前目标。</p>
              <button type="button" className="quiet" onClick={reopenTarget}>打开当前目标</button>
              {directory?.message && <p className="muted" role="status">{directory.message}</p>}
            </div> : needsLogin ? <div className="notice" role="status">
              {workstation.targetBinding ? <>
                <p>远端认证失败。请检查本机 ECS 连接配置。</p>
                <button type="button" className="quiet" onClick={() => {
                  setNeedsLogin(false);
                  setReload(value => value + 1);
                }}>重新连接</button>
              </> : <>
                <p>登录会话已失效。</p>
                <a className="quiet" href={toolsPage ? toolsLink : taskLink(taskId)}>重新登录</a>
              </>}
            </div> : connectionError && <div className="notice" role="status">
              <p>{connectionError.message}</p>
              <button className="quiet" onClick={() => setReload(value => value + 1)}>重新连接</button>
            </div>}
            {taskError?.taskId === taskId && <div className="notice" role="alert">{taskError.message}</div>}
            {(message || (!sidebarOpen && cancelMessage)) && <div className="notice" role="alert">{message || cancelMessage}</div>}
            {acceptance?.visit === getRouteVisit() && acceptance.url === documentUrl() && <p className="notice" role="status">
              {acceptance.message}{acceptance.taskId && taskId !== acceptance.taskId && <> <a href={taskLink(acceptance.taskId)}
                onClick={event => followTaskLink(event, acceptance.taskId)}>查看已受理任务</a></>}
            </p>}
            <PendingCommands commands={workspacePending} focusable disabled={busy || accessLost}
              copyWhenDisabled={Boolean(bindingError)} onSend={send}
              onRestorePending={restorePendingDispatch} onDiscardPending={discardPendingRecovery}
              onCopyInstruction={copyText} />
            {toolsPage ? bootstrap && <ToolCenter projects={activeProjects} tools={tools} request={api} poll={pollWhileVisible}
              unlimitedExecution={assignmentStopping}
              submit={submit} busy={disableForms} reload={reload + queueReload} taskHref={taskLink} followTaskLink={followTaskLink} />
              : task ? <section className="assignments" aria-label="派发记录">
              <h2>派发记录</h2>
              <MessageScroller.Content className="conversation-messages">
              {assignmentGroups.map(group => <MessageScroller.Item key={group.id} messageId={`assignment-${group.id}`}>
                {group.columns ? <div className="parallel-conversations" aria-label="并行会话" tabIndex={0}>
                  {Array.from(group.columns, ([key, entries], index) => <section key={key} className="parallel-conversation"
                    aria-label={`${toolNames.get(entries[0].item.toolId) ?? entries[0].item.toolId} · 会话 ${index + 1}`}>
                    <h3>{toolNames.get(entries[0].item.toolId) ?? entries[0].item.toolId} · 会话 {index + 1}</h3>
                    {entries.map(renderAssignment)}
                  </section>)}
                </div> : <>
                  {group.separator && <p className="conversation-separator">{toolNames.get(group.entry.item.toolId) ?? group.entry.item.toolId} · 会话切换</p>}
                  {renderAssignment(group.entry)}
                </>}
              </MessageScroller.Item>)}
              </MessageScroller.Content>
              <MessageScroller.Button className="quiet conversation-latest">回到最新消息</MessageScroller.Button>
            </section> : taskId ? !taskError && !accessLost &&
              <p className="muted task-loading" role="status">正在读取任务…</p>
              : !bootstrap && !connectionBlocked && !connectionError &&
                <p className="muted task-loading" role="status">正在读取项目和工具…</p>}
            {!taskId && composer}
          </div>
        </MessageScroller.Viewport>
        </MessageScroller.Root>
        </MessageScroller.Provider> : visible && <div className="workspace-scroll">
          <div className="conversation">
            {workstationContent === false ? <div className="notice" role="alert">工作台内容加载失败。
              <button type="button" className="quiet" onClick={reloadWorkspace}>重新加载</button>
              {launchNotice && <p role="status">{launchNotice}</p>}
            </div> : <p className="muted task-loading" role="status">正在加载工作台…</p>}
          </div>
        </div>}
        {taskId && composer}
      </main>
      {visible && openEvidence && <aside className="workspace-evidence" aria-label="交付核对" onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closeEvidence();
      }}>
        <div className="evidence-header">
          <div><h2 ref={evidenceHeading} tabIndex={-1}>交付核对</h2><p className="muted">{openEvidence.label}</p></div>
          <button className="quiet" type="button" onClick={closeEvidence}>关闭</button>
        </div>
        <DeliveryEvidence evidence={openEvidence.item.deliveryEvidence}
          onCopy={(text, message) => copyText(text, message, setEvidenceMessage)} />
        {evidenceMessage && <p className="muted" role="status">{evidenceMessage}</p>}
      </aside>}
      {projectManagerOpen && !accessLost && <ProjectManager request={api} mutations={client.projectMutations} tools={tools}
        workstationName={targetLabel} onClose={() => setProjectManagerOpen(false)}
        onSaved={() => { setQueueReload(value => value + 1); onWorkstationUpdate(); }} />}
      <TaskHistory open={historyOpen && !accessLost} onClose={closeTaskHistory} request={api} localRelay={Boolean(workstation.targetBinding)}
        title={historyTitle} projectNames={projectNames} toolNames={toolNames} statusNames={statusNames} taskHref={taskLink}
        onNavigate={(event, id, anchor) => followTaskLink(event, id, false, anchor)} />
    </>
  );
}

function documentUrl() {
  return location.pathname + location.search + location.hash;
}

function launchUrl(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value, location.origin); } catch { return null; }
  if (url.origin !== location.origin || url.username || url.password ||
      (url.pathname !== "/" && !/^\/w\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/$/.test(url.pathname))) return null;
  const task = url.searchParams.get("task");
  const approval = url.searchParams.get("approval");
  if (task !== null && !uuid.test(task)) return null;
  if (url.hash && !/^#(?:result|assignment)-[a-zA-Z0-9-]+$/.test(url.hash)) return null;
  if (approval !== null && (!task || !uuid.test(approval) || !url.hash.startsWith("#assignment-"))) return null;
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
  const [sidebarFilter, setSidebarFilter] = useState("");
  const [overviewSource, setOverviewSource] = useState(null);
  const [searchFocus, focusSearch] = useState(() => Number(initial.gateway && historyFromLocation()));
  const [refreshKey, refreshOverview] = useState(0);
  const [overviewSelection, setOverviewSelection] = useState(null);
  const [reachability, setReachability] = useState(() => new Map());
  const [snapshots, setSnapshots] = useState(() => new Map());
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
    if (transferred && seed.fromChooser && currentChooserInstruction.current === seed.instruction) setChooserInstruction("");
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

  function loadDirectory() {
    if (directoryRequest.current) return directoryRequest.current;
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
          setDirectory({ instances, message: instances.length ? "" : "暂无登记的工作机。" });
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
      const { api, taskStatuses } = clientFor(workstation);
      entries.set(key, { ...entry, key, name: name ?? workstation.instanceId ?? "本机工作台", request: api, taskStatuses });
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

  function onSnapshotsChange(next) {
    for (const [key, snapshot] of next) clients.get(key)?.taskStatuses.observe(snapshot.snapshotAt);
    setSnapshots(previous => previous.size === next.size &&
      [...next].every(([key, snapshot]) => previous.get(key) === snapshot) ? previous : next);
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

  function openNewTask(entry, { projectId, instruction, fromChooser = false } = {}) {
    if (!entry || !canOpenNewTask(entry)) {
      if (documentUrl() !== chooseWorkstationLink) pushUrl(chooseWorkstationLink);
      setSidebarOpen(false);
      return;
    }
    setNewTaskSeed({ key: entry.workstation.storageKey(""), projectId, instruction, fromChooser });
    switchTo(entry, entry.workstation.newTaskLink);
  }

  useEffect(() => {
    if (view !== "overview") return;
    const shortcut = event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        focusSearch(value => value + 1);
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [view]);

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
              await client.dispatchDraftJournal.record(key, draft.revision, draft.instruction ?? "", draft.dispatch);
            } else if (keepText && draft.instruction) await client.draftJournal.record(key, draft.revision, draft.instruction);
            else return;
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
      stopLaunch = runtime.consumeLaunch(handleLaunch);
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
  const taskSearch = sidebarFilter.trim().toLocaleLowerCase();
  const taskFilter = <label className="task-search">
    <span className="sr-only">筛选最近任务</span>
    <Search className="search-mark" size={14} aria-hidden="true" />
    <input type="search" value={sidebarFilter} onChange={event => setSidebarFilter(event.target.value)}
      placeholder="筛选最近任务" />
  </label>;
  const overviewTasks = showOverview
    ? <OverviewTaskNavigation workstations={workstations} snapshots={snapshots} taskHref={taskHref}
        onOpenTask={openOverviewTask} taskSearch={taskSearch} />
    : null;
  const currentEntry = client && { workstation: client.workstation, name: entry?.name ?? target.name };
  const pendingSource = overviewSource ?? target;
  const newTaskEntry = showOverview ? overviewNewTaskEntry() : currentEntry;
  const newTaskHref = newTaskEntry?.workstation.newTaskLink ?? chooseWorkstationLink;
  return <div className="workspace-shell" ref={shell}>
    <SidebarResize />
    {client ? <WorkspaceContext.Provider value={client}>
      <App key={client.workstation.storageKey("")} client={client} name={entry?.name ?? target.name} directory={directory}
      loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry} reopenTarget={reopenTarget}
      pushUrl={pushUrl} isActiveClient={isActiveClient} getRouteVisit={() => routeVisit.current}
      importFiles={importFiles} setImportFiles={setImportFiles}
      updateAction={updateAction} reloadWorkspace={reloadWorkspace} launchNotice={launchNotice}
      visible={showWorkstation} workstationContent={workstationContent}
      overviewActive={showOverview} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
      onOpenOverview={openOverview} onSearchOverview={searchOverview} newTaskHref={newTaskHref}
      onNewTask={projectId => openNewTask(newTaskEntry, { projectId: showOverview ? undefined : projectId })}
      onNavigateWorkstation={url => switchTo(currentEntry, url)}
      onRouteChange={onRouteChange} onWorkstationUpdate={() => {
        if (routeVisit.current.view === "overview") refreshOverview(value => value + 1);
      }}
      onWorkstationChange={(key, instruction) => openNewTask(workstations.find(item => item.key === key), { instruction })}
      selectableWorkstations={selectableWorkstations}
      newTaskSeed={newTaskSeed?.key === entry?.key ? newTaskSeed : null} onConsumeNewTaskSeed={consumeNewTaskSeed}
      searchMatch={searchMatch} overviewTasks={overviewTasks} overviewAccessLost={reachability.get(entry?.key) === "access-lost"}
      overviewQueuedCount={snapshots.get(entry?.key)?.queuedCount} taskFilter={taskFilter} taskSearch={taskSearch} />
    </WorkspaceContext.Provider> : <aside className={`sidebar${sidebarOpen ? " is-open" : ""}`} id="task-sidebar" aria-label="任务侧栏">
      <div className="sidebar-header"><a href={overviewLink} className="brand" onClick={event => followLink(event, openOverview)}>
        <span className="brand-mark" aria-hidden="true" />Windrose</a></div>
      <div className="sidebar-actions">
        <a href={overviewLink} className="tools-nav" aria-current={showOverview ? "page" : undefined}
          onClick={event => followLink(event, openOverview)}>
          <LayoutDashboard size={16} aria-hidden="true" />总览
        </a>
        <button type="button" className="quiet task-history-trigger" onClick={searchOverview}
          aria-keyshortcuts={showOverview ? searchShortcut : undefined}>
          <Search size={16} aria-hidden="true" />跨机搜索
          {showOverview && <kbd aria-hidden="true">{searchShortcutLabel}</kbd>}
        </button>
        <a href={newTaskHref} className="new-task-button" onClick={event => followLink(event, () => openNewTask(newTaskEntry))}>
          <Plus size={16} aria-hidden="true" />新任务
        </a>
        {taskFilter}
      </div>
      <div className="sidebar-scroll">{overviewTasks}</div>
    </aside>}
    <main className="overview-frame" hidden={!showOverview}>
      <div className="overview-mobile-nav">
        <button type="button" className="sidebar-toggle quiet" aria-controls="task-sidebar"
          aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(open => !open)}>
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
      <WorkspaceOverview workstations={workstations} active={showOverview} chooserActive={showPicker} onOpenTask={openOverviewTask}
        selection={overviewSelection} onSelectionChange={setOverviewSelection}
        onNewTask={() => openNewTask(newTaskEntry)}
        taskHref={taskHref} searchFocus={searchFocus} directoryMessage={directory?.message}
        refreshKey={refreshKey} onReachabilityChange={onReachabilityChange} onSnapshotsChange={onSnapshotsChange} />
    </main>
    <main className="workspace target-picker-page" hidden={!showPicker}>
      <header className="workspace-topbar">
        <a href={overviewLink} className="quiet" onClick={event => followLink(event, openOverview)}>
          <ChevronLeft size={14} aria-hidden="true" />总览
        </a>
        <h1 className="workspace-title">新任务</h1></header>
      <div className="workspace-scroll">
        <div className="conversation">
          <section className="target-picker">
            <WorkstationPicker entries={selectableWorkstations} value="" onChange={key => openNewTask(
              workstations.find(item => item.key === key), { instruction: chooserInstruction, fromChooser: true })} />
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
    {!client && sidebarOpen && <button type="button" className="sidebar-scrim" aria-label="关闭任务列表"
      tabIndex={-1} onClick={() => setSidebarOpen(false)} />}
  </div>;
}
