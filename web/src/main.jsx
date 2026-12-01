import React, { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ArrowUp from "lucide-react/icons/arrow-up";
import ChevronDown from "lucide-react/icons/chevron-down";
import ChevronLeft from "lucide-react/icons/chevron-left";
import ChevronRight from "lucide-react/icons/chevron-right";
import Clock from "lucide-react/icons/clock";
import Ellipsis from "lucide-react/icons/ellipsis";
import Eye from "lucide-react/icons/eye";
import FolderOpen from "lucide-react/icons/folder-open";
import History from "lucide-react/icons/history";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import LoaderCircle from "lucide-react/icons/loader-circle";
import PanelLeft from "lucide-react/icons/panel-left";
import Plus from "lucide-react/icons/plus";
import Search from "lucide-react/icons/search";
import Type from "lucide-react/icons/type";
import Wrench from "lucide-react/icons/wrench";
import Zap from "lucide-react/icons/zap";
import { ComposerPopover } from "./composer-popover.jsx";
import { createPortal } from "react-dom";
import { ComposerInput, imageSize, instructionLimit, setDraft } from "./composer-input.jsx";
import { canAttachDraftImage } from "./composer-image.js";
import { createModelCatalogs, liveComposerTelemetry, savedComposerTelemetry } from "./composer-model-settings.js";
import { DeliveryEvidence } from "./delivery-evidence.jsx";
import { createDispatchFeedback, DispatchFailureStage, DispatchPreview, DispatchStage, StopExecution } from "./dispatch-feedback.jsx";
import { reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";
import { CopyHandoffMaterial, HandoffHistory, HandoffPreview, useResultSelection } from "./handoff-preview.jsx";
import { FrozenMaterialHistory, HandoffMaterials, SessionAnswerPreview, useHandoffMaterial } from "./handoff-materials.jsx";
import { ProjectManager } from "./project-manager.jsx";
import { projectMutationStore } from "./project-manager.js";
import { SidebarResize } from "./sidebar-resize.jsx";
import { TaskHistory } from "./task-history.jsx";
import { taskStatusStore } from "./task-status.js";
import { ToolCenter, UsageSummary } from "./tool-center.jsx";
import { WorkspaceOverview } from "./workspace-overview.jsx";
import { formatHandoffPrompt, handoffPromptByteLimit, handoffSourceText, isSourceRange, isValidSourceRange } from "../../src/handoff.ts";
import { validSessionContext } from "../../src/session-telemetry.ts";
import "./style.css";
import { pendingCommandStore } from "./pending-commands.js";
import { createDraftJournal, keepTextDrafts, setKeepTextDrafts } from "./pwa-drafts.js";
import { PwaImport, PwaNotifications, PwaTitlebar, usePwaBadge } from "./pwa-controls.jsx";
import { pwaRuntime } from "./pwa-runtime.js";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";
import { publicWorkstationEntries, remoteWorkstationEntries, workstationHistoryState, workstationScope, workspaceFromHistory } from "./workstation-scope.js";
import { WorkspaceContext } from "./workspace-context.js";

const activeStates = new Set(["queued", "starting", "running", "needs_check"]);
const liveStates = new Set(["starting", "running"]);
const extraOptionLabels = { "fast-mode": "速度档", collaboration_mode: "协作模式" };
const statusNames = {
  queued: "排队中",
  starting: "正在启动",
  running: "执行中",
  succeeded: "已交付",
  failed: "失败",
  needs_check: "待核对",
  interrupted: "已中断",
  cancelled: "已取消",
};

function cancelPath(assignmentId) {
  return `/api/assignments/${encodeURIComponent(assignmentId)}/cancel`;
}

function stopPath(assignmentId) {
  return `/api/assignments/${encodeURIComponent(assignmentId)}/stop`;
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

function OverviewTaskNavigation({ workstations, snapshots, taskHref, onOpenTask }) {
  return <nav className="overview-side-tasks" aria-label="按工作机和项目查看任务">
    {workstations.map(workstation => {
      const sections = snapshots.get(workstation.key)?.sections;
      if (!sections) return null;
      const projects = new Map();
      const seen = new Set();
      for (const section of ["attention", "active", "delivered"]) {
        for (const item of sections[section]?.items ?? []) {
          if (seen.has(item.taskId)) continue;
          seen.add(item.taskId);
          if (!projects.has(item.projectId)) projects.set(item.projectId, { name: item.projectName ?? item.projectId, items: [] });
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
    })}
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
    drafts, draftJournal,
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

function StatusBadge({ state }) {
  return <span className={`badge ${state}`}>{statusNames[state] ?? state}</span>;
}

function ToolPicker({ tools, toolId, onChange, disabled, visibleLabel = false }) {
  const selectedTool = tools.find(tool => tool.id === toolId);
  return (
    <label className="composer-control"><span className={visibleLabel ? undefined : "sr-only"}>执行工具</span>
      <select required value={toolId} title={selectedTool?.name} onChange={event => onChange(event.target.value)} disabled={disabled}>
        <option value="" disabled>请选择工具</option>
        {tools.map(tool => (
          <option key={tool.id} value={tool.id} disabled={!tool.available}>
            {tool.name}{tool.available ? "" : " · 入口不可用"}
          </option>
        ))}
      </select>
    </label>
  );
}

function sessionLabel({ sessionId, title, updatedAt }) {
  const date = updatedAt && new Date(updatedAt);
  const time = date && !Number.isNaN(date.getTime()) ? date.toLocaleString("zh-CN") : "";
  return [title?.trim() || "未命名会话", time, sessionId.slice(-12)].filter(Boolean).join(" · ");
}

function SessionPicker({ projectId, toolId, busy, selectedSessionId, onSelect, canPreview }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const [page, setPage] = useState({ cursor: "" });
  const [catalog, setCatalog] = useState({ sessions: [], nextCursor: "", loading: true, error: "" });
  const selectedIsListed = catalog.sessions.some(session => session.sessionId === selectedSessionId);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams({ projectId, toolId });
    if (page.cursor) query.set("cursor", page.cursor);
    api(`/api/sessions?${query}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    }).then(data => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data.sessions)) throw new Error("工作机未返回会话列表。");
      setCatalog(previous => {
        const sessions = new Map(previous.sessions.map(session => [session.sessionId, session]));
        for (const session of data.sessions) sessions.set(session.sessionId, session);
        return {
          sessions: [...sessions.values()], loading: false, error: "",
          nextCursor: data.nextCursor !== page.cursor ? data.nextCursor : "",
        };
      });
    }).catch(error => {
      if (!controller.signal.aborted) {
        setCatalog(previous => ({ ...previous, loading: false, error: error.message }));
      }
    });
    return () => controller.abort();
  }, [projectId, toolId, page]);

  function load(cursor) {
    setCatalog(previous => ({ ...previous, loading: true, error: "" }));
    setPage({ cursor });
  }

  return (
    <div className="session-picker">
      <label>已有会话
        <select name="sessionId" required value={selectedIsListed ? selectedSessionId : ""} disabled={busy}
          onChange={event => onSelect(event.target.value)}>
          <option value="" disabled>请选择会话</option>
          {catalog.sessions.map(session => (
            <option key={session.sessionId} value={session.sessionId}>{sessionLabel(session)}</option>
          ))}
        </select>
      </label>
      {canPreview && selectedIsListed && <SessionAnswerPreview key={selectedSessionId} api={api}
        projectId={projectId} toolId={toolId} sessionId={selectedSessionId} taskLink={workstation.taskLink} disabled={busy} />}
      {!catalog.loading && selectedSessionId && !selectedIsListed &&
        <p className="muted" role="status">当前列表未显示原会话。可加载更多或重新选择。</p>}
      {catalog.loading ? <p className="muted" role="status">正在读取会话…</p> :
        catalog.error ? <>
          <p className="notice" role="alert">{catalog.error}</p>
          <button className="quiet" type="button" disabled={busy} onClick={() => load(page.cursor)}>重试</button>
        </> : <>
          {!catalog.sessions.length && <p className="muted" role="status">这个项目暂无可恢复的会话。</p>}
          {catalog.nextCursor && <button className="quiet" type="button" disabled={busy}
            onClick={() => load(catalog.nextCursor)}>加载更多</button>}
        </>}
    </div>
  );
}

function optionLabel(option, value) {
  return option?.choices.find(choice => choice.value === value)?.label;
}

function optionAllows(option, value) {
  return option?.choices.some(choice => choice.value === value) ?? false;
}

function ConfigurationSelect({ label, option, value, defaultLabel, disabled, onChange }) {
  return <label><span>{label}</span>
    <select value={value} disabled={disabled} aria-label={label} onChange={event => onChange(event.target.value)}>
      <option value="">{defaultLabel}</option>
      {option.choices.map(choice => <option value={choice.value} key={choice.value}>{choice.label}</option>)}
    </select>
  </label>;
}

function ReasoningOptions({ option, value, defaultLabel, disabled, needsModel, onChange }) {
  const groupName = useId();
  return <fieldset className="model-reasoning-options" disabled={disabled || needsModel}>
    <legend>推理强度</legend>
    <div className="model-reasoning-radios">
      {[{ value: "", label: defaultLabel }, ...option.choices].map(choice => <label key={choice.value}>
        <input type="radio" name={groupName} value={choice.value} checked={value === choice.value}
          onChange={event => onChange(event.target.value)} />
        <span>{choice.label}</span>
      </label>)}
    </div>
    {needsModel && <small>选择模型后可调整推理强度。</small>}
  </fieldset>;
}

const noTelemetrySubscription = () => () => {};

function useComposerTelemetry({ feedbackStore, task, toolId, sessionId, pendingAssignmentId, projectId,
  canReadSessionTelemetry, pollWhileVisible, subscribe }) {
  const assignments = task?.assignments;
  const saved = useMemo(() => savedComposerTelemetry(assignments ?? [], toolId, sessionId),
    [assignments, toolId, sessionId]);
  const liveAssignmentId = pendingAssignmentId || (sessionId && assignments?.findLast(item => item.toolId === toolId &&
    item.targetSessionId === sessionId && liveStates.has(item.state))?.assignmentId);
  const localLive = useSyncExternalStore(liveAssignmentId ? feedbackStore.subscribe : noTelemetrySubscription,
    () => liveComposerTelemetry(feedbackStore, task?.taskId, liveAssignmentId));
  const remoteQuery = canReadSessionTelemetry && sessionId
    ? new URLSearchParams({ projectId, toolId, sessionId }).toString() : null;
  const taskVersion = task?.version;
  const [remote, setRemote] = useState(null);
  const wake = useRef(null);
  useEffect(() => {
    if (!remoteQuery) return;
    const stop = pollWhileVisible(async (read, signal) => {
      try {
        const snapshot = await read(`/api/sessions/telemetry?${remoteQuery}`);
        if (!signal.aborted) setRemote({ ...snapshot, query: remoteQuery, taskVersion, checkedVersion: taskVersion });
        return ["queued", "starting", "running"].includes(snapshot.state) ? 2000 : 12000;
      } catch {
        if (!signal.aborted) setRemote(previous => previous?.query === remoteQuery
          ? { ...previous, checkedVersion: taskVersion, checkFailed: true }
          : { query: remoteQuery, checkedVersion: taskVersion, checkFailed: true });
      }
      return 12000;
    }, wake);
    const unsubscribe = subscribe("session-settings", () => wake.current?.());
    return () => { unsubscribe(); stop(); };
  }, [pollWhileVisible, remoteQuery, taskVersion, subscribe]);
  const sameSession = remote?.query === remoteQuery;
  const remoteChecked = sameSession && remote.checkedVersion === taskVersion;
  const remoteIsLatest = sameSession && remote.telemetry && (!saved?.finishedAt ||
    (remote.finishedAt ? remote.finishedAt >= saved.finishedAt : remote.taskVersion === taskVersion));
  const snapshot = remoteIsLatest ? remote : saved;
  const prior = snapshot?.telemetry;
  const remoteLive = sameSession && remote.live && (!saved?.finishedAt || remote.liveStartedAt > saved.finishedAt)
    ? remote.live : null;
  const liveSnapshot = localLive ?? remoteLive;
  // A current sample without a model can carry context, but must not revive an older model label.
  const unconfirmedModel = snapshot?.modelId === null && prior?.sessionSettings?.modelId;
  const settings = liveSnapshot ? liveSnapshot.sessionSettings : unconfirmedModel ? undefined : prior?.sessionSettings;
  const modelId = settings?.modelId;
  const priorContextModelId = prior?.contextModelId === undefined ? prior?.sessionSettings?.modelId : prior.contextModelId;
  const context = liveSnapshot
    ? liveSnapshot.context ?? (!liveSnapshot.contextInvalidated && modelId && modelId === priorContextModelId ? prior?.context : undefined)
    : prior?.context;
  const contextModelId = liveSnapshot?.context ? modelId : priorContextModelId;
  return { settings, usage: validSessionContext(context) ? { context, modelId: contextModelId } : null,
    checkingSession: Boolean(remoteQuery && !remoteChecked && !liveSnapshot),
    sessionBusy: Boolean(liveAssignmentId || (sameSession && remote.state)),
    guardedModelId: remoteChecked && !remote.checkFailed ? remote.modelId : null,
    refreshSession: () => wake.current?.() };
}

function ComposerContextProgress({ context }) {
  const percentage = Math.round(context.used / context.size * 100);
  const detail = `上下文占用 ${context.used.toLocaleString("zh-CN")} / ${context.size.toLocaleString("zh-CN")} token`;
  return <span className="composer-context" title={`${detail} · ${percentage}%`}>
    <span aria-hidden="true">上下文 {percentage}%</span>
    <progress aria-label="上下文占用" aria-valuetext={`${percentage}%，${detail}`}
      value={Math.min(context.used, context.size)} max={context.size} />
  </span>;
}

function FastModeButton({ enabled, disabled, detail, onClick }) {
  const label = enabled ? "关闭快速模式" : "开启快速模式";
  return <button type="button" className="quiet composer-fast-mode" aria-label={label} aria-pressed={enabled}
    title={detail ? `${label} · ${detail}` : label} disabled={disabled} onClick={onClick}>
    <Zap size={16} aria-hidden="true" />
  </button>;
}

function ModelPicker({ projectId, toolId, resuming, busy, draftKey, scope, open, setOverlay, initialSettings, inputRef,
  feedbackStore, task, sessionId, pendingAssignmentId, canReadSessionTelemetry, statusHost, onValidation }) {
  const { api, modelChoices, modelCatalogs, pollWhileVisible, subscribe } = useContext(WorkspaceContext);
  const remembered = modelChoices.get(draftKey);
  const choice = remembered?.scope === scope ? remembered : null;
  const trigger = useRef(null);
  const panelId = useId();
  const [modelId, setModelId] = useState(choice?.modelId ?? initialSettings?.modelId ?? "");
  const [reasoningEffort, setReasoningEffort] = useState(choice?.reasoningEffort ?? initialSettings?.reasoningEffort ?? "");
  const [extraValues, setExtraValues] = useState(choice?.extraValues ?? initialSettings?.sessionOptions ?? {});
  const [retry, retryCatalog] = useState(0);
  const { settings, usage, checkingSession, sessionBusy, guardedModelId, refreshSession } = useComposerTelemetry({ feedbackStore, task, toolId, sessionId,
    pendingAssignmentId, projectId, canReadSessionTelemetry, pollWhileVisible, subscribe });
  const catalogModelId = modelId || (resuming ? settings?.modelId : null);
  const query = new URLSearchParams({ projectId, toolId });
  if (!resuming) query.set("useProjectDefaults", "1");
  const baseCatalogQuery = query.toString();
  if (catalogModelId) query.set("modelId", catalogModelId);
  const catalogQuery = query.toString();
  const catalogGeneration = useSyncExternalStore(modelCatalogs.subscribe, modelCatalogs.getGeneration);
  const entry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(catalogQuery));
  const modelList = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.getModels(baseCatalogQuery));
  const catalog = entry?.expiresAt > Date.now() ? entry.data : undefined;
  const models = catalog?.model ?? modelList;
  const reasoning = catalog?.reasoning;
  const extras = catalog?.extras ?? [];
  const loading = !catalog && !entry?.error;
  const needsModel = resuming && !catalogModelId;
  const chosenExtras = useMemo(() => Object.entries(extraValues).filter(([, value]) => value), [extraValues]);
  const explicitSettings = Boolean(modelId || reasoningEffort || chosenExtras.length);
  const waitingToPrefetch = checkingSession && !modelId && !open;
  const selectionLabels = useMemo(() => {
    const saved = modelChoices.get(draftKey);
    const previous = saved?.scope === scope ? saved : null;
    const labels = previous?.modelId === modelId ? previous?.labels : undefined;
    return {
      model: optionLabel(models, modelId) ?? labels?.model,
      reasoning: optionLabel(reasoning, reasoningEffort) ??
        (previous?.reasoningEffort === reasoningEffort ? labels?.reasoning : undefined),
      extras: Object.fromEntries(chosenExtras.map(([id, value]) => {
        const option = extras.find(item => item.id === id);
        const name = extraOptionLabels[id] ?? option?.label ?? id;
        const valueLabel = optionLabel(option, value);
        const previousLabel = previous?.extraValues[id] === value ? labels?.extras[id] : undefined;
        return [id, valueLabel ? `${name} ${valueLabel}` : previousLabel ?? `${name} ${value}`];
      })),
    };
  }, [modelChoices, draftKey, scope, models, modelId, catalog, reasoningEffort, chosenExtras]);

  useLayoutEffect(() => {
    if (modelId || reasoningEffort || chosenExtras.length) {
      modelChoices.set(draftKey, { scope, modelId, reasoningEffort, extraValues, labels: selectionLabels });
    } else {
      modelChoices.delete(draftKey);
    }
  }, [modelChoices, draftKey, scope, modelId, reasoningEffort, extraValues, chosenExtras, selectionLabels]);

  useEffect(() => {
    if (busy || waitingToPrefetch) return;
    let active = true;
    let timer;
    function refresh(background = !open && !explicitSettings) {
      clearTimeout(timer);
      if (document.hidden) return;
      const remaining = (modelCatalogs.get(catalogQuery)?.expiresAt ?? 0) - Date.now();
      if (remaining > 0) {
        timer = setTimeout(() => refresh(!open), remaining);
        return;
      }
      modelCatalogs.load(api, baseCatalogQuery, catalogQuery, background).then(() => {
        if (active) {
          clearTimeout(timer);
          const expiresAt = modelCatalogs.get(catalogQuery)?.expiresAt;
          if (expiresAt) timer = setTimeout(() => refresh(!open), Math.max(0, expiresAt - Date.now()));
        }
      }).catch(error => {
        if (active && background && error.status === 409) {
          clearTimeout(timer);
          timer = setTimeout(() => refresh(true), 5000);
        }
        if (active && open && catalogQuery !== baseCatalogQuery && !modelCatalogs.getModels(baseCatalogQuery)) {
          void modelCatalogs.load(api, baseCatalogQuery, baseCatalogQuery, false).catch(() => {});
        }
      });
    }
    const onVisibility = () => refresh();
    if (open || explicitSettings) refresh();
    else timer = setTimeout(refresh, 150);
    window.addEventListener("focus", onVisibility);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      clearTimeout(timer);
      window.removeEventListener("focus", onVisibility);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [api, modelCatalogs, baseCatalogQuery, catalogQuery, open, busy, explicitSettings, retry, waitingToPrefetch, catalogGeneration]);

  function chooseModel(value) {
    setModelId(value);
    setReasoningEffort("");
    setExtraValues(previous => previous["fast-mode"] ? { "fast-mode": previous["fast-mode"] } : {});
  }

  const defaultLabel = resuming ? "沿用会话设置" : "项目或工具默认";
  const changingSessionModel = resuming && modelId && modelId !== settings?.modelId;
  const observedModel = resuming ? settings?.modelId : catalog?.model?.currentValue;
  const observedReasoning = resuming && !changingSessionModel ? settings?.reasoningEffort
    : catalog?.projectReasoningEffort || reasoning?.currentValue;
  const speed = extras.find(item => item.id === "fast-mode");
  const explicitSpeed = extraValues["fast-mode"];
  const speedValue = explicitSpeed || (resuming ? changingSessionModel ? undefined : settings?.fastMode : speed?.currentValue);
  const binarySpeed = speed?.choices.length === 2 && optionAllows(speed, "on") && optionAllows(speed, "off");
  const canSwitchSpeed = Boolean(!needsModel && binarySpeed);
  const fastEnabled = speedValue === "on" && (binarySpeed || !catalog);
  const invalidModel = Boolean(modelId && catalog && !optionAllows(catalog.model, modelId));
  const invalidReasoning = Boolean(reasoningEffort && catalog && !optionAllows(reasoning, reasoningEffort));
  const invalidExtras = catalog ? chosenExtras.filter(([id, value]) =>
    !optionAllows(extras.find(item => item.id === id), value)).map(([id]) => id) : [];
  const invalidSettings = invalidModel || invalidReasoning || invalidExtras.length > 0;
  const validatingInheritedSettings = resuming && !modelId && explicitSettings;
  const unconfirmedInheritedModel = validatingInheritedSettings && !checkingSession &&
    (!guardedModelId || guardedModelId !== settings?.modelId);
  const validation = !explicitSettings ? "" : validatingInheritedSettings && sessionBusy
    ? "请等当前会话派发结束，再发送自选档位。"
    : unconfirmedInheritedModel ? "无法确认当前会话模型。请核对会话、选择模型或恢复沿用。"
    : !catalog || (checkingSession && !modelId)
    ? entry?.error ? "无法验证本轮设置。请重试或恢复默认设置。" : "正在验证本轮设置…"
    : needsModel ? "无法确认会话模型。请选择模型或恢复沿用。"
      : invalidSettings ? "所选设置在当前模型上不可用。请重新选择。" : "";
  useLayoutEffect(() => {
    onValidation({ scope, message: validation });
  }, [onValidation, scope, validation]);
  const missingValue = catalog ? "工具未上报" : loading ? "读取中" : "未识别";
  const observedModelLabel = optionLabel(models, observedModel) || observedModel;
  const observedReasoningLabel = optionLabel(reasoning, observedReasoning) || observedReasoning;
  const modelLabel = modelId ? selectionLabels.model ?? modelId : observedModelLabel || (resuming ? "沿用模型" : "默认模型");
  const reasoningLabel = reasoningEffort ? selectionLabels.reasoning ?? reasoningEffort : observedReasoningLabel || missingValue;
  const visibleExtras = chosenExtras.filter(([id]) => id !== "fast-mode");
  const customSpeedLabel = speed && !binarySpeed && speedValue ? optionLabel(speed, speedValue) ?? speedValue : null;
  const visibleSettings = [{ id: "reasoningEffort", label: `推理强度 ${reasoningLabel}` },
    ...(customSpeedLabel ? [{ id: "fast-mode", label: `速度 ${customSpeedLabel}` }] : []),
    ...visibleExtras.map(([id]) => ({ id, label: selectionLabels.extras[id] }))];
  const label = ["模型与推理", modelLabel, ...visibleSettings.map(item => item.label)].join(" · ");
  const speedDetail = canSwitchSpeed
    ? optionLabel(speed, speedValue) || (!speedValue ? "工具未上报" : undefined)
    : (speedValue || speed || catalog) ? "未识别" : missingValue;
  const context = usage && (!modelId || modelId === usage.modelId) ? usage.context : null;
  const status = (fastEnabled || context || validation) && <>
    {validation && <span role="status">{validation}</span>}
    {context && <ComposerContextProgress context={context} />}
    {fastEnabled && <FastModeButton enabled disabled={busy || !canSwitchSpeed} detail={speedDetail} onClick={() => changeFastMode(false)} />}
  </>;
  function close(restoreFocus) {
    setOverlay(null);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  function changeFastMode(enabled) {
    setExtraValues(previous => ({ ...previous, "fast-mode": enabled ? "on" : "off" }));
    close(true);
  }
  function resetUnavailableSettings() {
    if (!catalog || invalidModel || needsModel || unconfirmedInheritedModel) {
      setModelId("");
      setReasoningEffort("");
      setExtraValues({});
      return;
    }
    if (invalidReasoning) setReasoningEffort("");
    setExtraValues(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !invalidExtras.includes(id))));
  }

  return <div className="model-picker">
    <button ref={trigger} type="button" className="model-picker-toggle" aria-expanded={open}
      aria-controls={open ? panelId : undefined} disabled={busy}
      aria-label={label} title={label}
      onClick={() => setOverlay(open ? null : "model")}>
      <span className="model-picker-summary">
        <span>{modelLabel}</span>
        {visibleSettings.map(item => <span className="model-picker-setting" key={item.id}>
          <span aria-hidden="true">· </span>{item.label}
        </span>)}
      </span>
      <ChevronDown className="model-picker-arrow" size={12} aria-hidden="true" />
    </button>
    {statusHost && status && createPortal(status, statusHost)}
    {modelId && <input type="hidden" name="modelId" value={modelId} />}
    {reasoningEffort && <input type="hidden" name="reasoningEffort" value={reasoningEffort} />}
    {validatingInheritedSettings && guardedModelId &&
      <input type="hidden" name="expectedSessionModelId" value={guardedModelId} />}
    {chosenExtras.map(([id, value]) => <input key={id} type="hidden" name={`sessionOption:${id}`} value={value} />)}
    {open && <ComposerPopover anchor={trigger} aboveAnchor={inputRef} id={panelId} label="模型与推理设置" kind="model"
      className="model-picker-panel" onClose={close}>
      <div className="model-panel-header">
        <strong>模型与推理</strong>
        <div className="model-panel-actions">
          {!fastEnabled && binarySpeed && <FastModeButton enabled={false} disabled={busy || !canSwitchSpeed} detail={speedDetail}
            onClick={() => changeFastMode(true)} />}
          <button type="button" className="quiet composer-popover-close" aria-label="关闭模型设置"
            onClick={() => close(true)}>关闭</button>
        </div>
      </div>
      {(models || reasoning || extras.length > 0) && <div className="model-options-grid">
        {models && <ConfigurationSelect label="模型" option={models} value={modelId} disabled={busy}
          defaultLabel={resuming ? "沿用会话模型" : !modelId && observedModelLabel ? `${defaultLabel} · ${observedModelLabel}` : defaultLabel}
          onChange={chooseModel} />}
        {reasoning && <ReasoningOptions option={reasoning} value={reasoningEffort} disabled={busy}
          needsModel={needsModel} onChange={setReasoningEffort}
          defaultLabel={resuming ? changingSessionModel ? "由工具决定" : "沿用会话推理强度" : defaultLabel} />}
        {extras.filter(item => item.id !== "fast-mode" || !binarySpeed).map(item => <ConfigurationSelect key={item.id}
          label={extraOptionLabels[item.id] ?? item.label} option={item}
          value={extraValues[item.id] ?? ""} defaultLabel={resuming ? "保持当前设置" : "工具默认"} disabled={busy || needsModel}
          onChange={value => setExtraValues(previous => ({ ...previous, [item.id]: value }))} />)}
      </div>}
      {unconfirmedInheritedModel && sessionId && canReadSessionTelemetry &&
        <button type="button" className="quiet" disabled={busy} onClick={refreshSession}>重新核对会话</button>}
      {(invalidSettings || (validation && (entry?.error || needsModel || unconfirmedInheritedModel))) && <button type="button" className="quiet" disabled={busy}
        onClick={resetUnavailableSettings}>恢复可用设置</button>}
      {loading ? <p className="muted" role="status">正在读取可用选项…</p> : entry?.error ? <div className="model-picker-error">
        <p className="muted" role="alert">{entry.error.message || "读取工具选项失败"}</p>
        <button type="button" className="quiet" disabled={busy} onClick={() => retryCatalog(value => value + 1)}>重试</button>
      </div> : <>
        {!models && !reasoning && <p className="muted">模型与推理强度{defaultLabel}。</p>}
        {models && !reasoning && <p className="muted">推理强度{defaultLabel}。</p>}
        {!models && reasoning && <p className="muted">模型{defaultLabel}。</p>}
      </>}
    </ComposerPopover>}
  </div>;
}

function useImageConnection(projectId, tool) {
  const { api } = useContext(WorkspaceContext);
  const scope = JSON.stringify([projectId, tool?.id]);
  const [check, setCheck] = useState(null);
  const request = useRef(null);
  const [, tick] = useState(0);
  const current = check?.scope === scope ? check : null;
  const bootstrapExpiry = tool?.imagePromptExpiresByProject?.[projectId];
  const useBootstrap = !current || bootstrapExpiry > (current.expiresAt ?? current.bootstrapExpiry ?? 0);
  const expiresAt = useBootstrap ? bootstrapExpiry : current.expiresAt;
  const value = useBootstrap ? tool?.imagePromptByProject?.[projectId] : current.value;
  const imageCapability = expiresAt > Date.now() ? value : undefined;

  useLayoutEffect(() => () => request.current?.abort(), [scope]);
  useEffect(() => {
    if (!(expiresAt > Date.now())) return;
    const timer = setTimeout(() => tick(value => value + 1), expiresAt - Date.now());
    return () => clearTimeout(timer);
  }, [expiresAt]);

  async function refresh() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setCheck({ scope, value: imageCapability, expiresAt, bootstrapExpiry, controller });
    try {
      const status = await api(`/api/tools/${encodeURIComponent(tool.id)}/status?${new URLSearchParams({
        projectId, refresh: "1",
      })}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      if (controller.signal.aborted) return;
      setCheck({ scope, value: status.imagePrompt, expiresAt: status.imagePromptExpiresAt, bootstrapExpiry });
    } catch {
      if (!controller.signal.aborted) setCheck({ scope, bootstrapExpiry });
    }
  }

  return { imageCapability, refresh, checking: current?.controller?.signal.aborted === false };
}

function DispatchForm({
  projects, tools, onSubmit, busy, task, selectedResult, sourceRange, useWholeResult, resumeFrom, forkFrom, clearSource,
  continueRecent, automaticResume, recentChanged, waitingForRecent, removeHandoff, handoffToolId, chooseHandoffTool,
  forkSourceRefreshing, refreshForkSource,
  drafts, inputRef, uploadingImage, dispatchRecoveries, updateRecovery,
  recoveryProject, consumeRecoveryProject, dispatchSource, draftRestoreGenerations, importFiles, setImportFiles, targetLabel, onManageProjects,
  newTaskSeed, onConsumeNewTaskSeed, onDraftSourceChange, targetControl, canHandoffMaterials, canPreviewSession, queueSnapshotAt,
  feedbackStore, canReadSessionTelemetry,
}) {
  const { api, dispatchChoices, draftJournal, hasDraftImageRoom, subscribe, pollWhileVisible } = useContext(WorkspaceContext);
  const choiceKey = task?.taskId ?? null;
  const savedChoice = dispatchChoices.get(choiceKey);
  const availableTools = tools.filter(tool => tool.available);
  const activeProjects = projects.filter(project => !project.archived);
  const runnableProjects = activeProjects.filter(project => !project.directoryUnavailable);
  const usable = availableTools.length > 0 && (task || runnableProjects.length > 0);
  const requestedProject = activeProjects.find(project => project.id === newTaskSeed?.projectId)?.id;
  const remembered = (savedChoice?.draftKey && !drafts.current.has(savedChoice.draftKey)) ||
    (requestedProject && savedChoice?.project !== requestedProject) ? null : savedChoice;
  const preferredProject = requestedProject ?? (runnableProjects.length === 1 ? runnableProjects[0].id : "");
  const preferredTool = availableTools.length === 1 ? availableTools[0].id : "";
  const defaultSessionMode = task ? "recent" : "new";
  const [choice, setChoice] = useState(() => ({
    project: recoveryProject?.id ??
      (remembered?.project === "" || projects.some(project => project.id === remembered?.project) ? remembered.project : preferredProject),
    tool: remembered?.tool === "" || availableTools.some(tool => tool.id === remembered?.tool) ? remembered.tool : preferredTool,
    sessionMode: remembered?.sessionMode ?? defaultSessionMode,
    sessionId: remembered?.sessionId ?? "",
  }));
  const selectedProject = choice.project;
  const [modelRevision, refreshModel] = useState(0);
  const [overlay, setActiveOverlay] = useState(null);
  const [modelStatusHost, setModelStatusHost] = useState(null);
  const [modelValidation, setModelValidation] = useState(null);
  const [imageCheck, setImageCheck] = useState(null);
  const [textCheck, setTextCheck] = useState(null);
  const [preview, setPreview] = useState(null);
  const [materialProblem, setMaterialProblem] = useState("");
  const [diffCollection, setDiffCollection] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const optionsTrigger = useRef(null);
  const optionsId = useId();
  const projectId = task?.projectId ?? selectedProject;
  const projectDraftKey = id => JSON.stringify(["project", id]);
  const unassignedKey = projectDraftKey("");
  const unassignedDraft = drafts.current.get(unassignedKey);
  const draftKey = task ? JSON.stringify(["task", task.taskId]) : projectDraftKey(projectId);
  const [keepDraft, setKeepDraft] = useState(keepTextDrafts);
  const [savedDrafts, setSavedDrafts] = useState(null);
  const [draftError, setDraftError] = useState("");
  const activeDraftKey = useRef(draftKey);
  activeDraftKey.current = draftKey;

  useEffect(() => {
    let current = true;
    setSavedDrafts(null);
    setDraftError("");
    if (keepDraft) {
      draftJournal.read(draftKey).then(versions => {
        if (current) setSavedDrafts({ key: draftKey, versions });
      }).catch(() => {
        if (current) setDraftError("浏览器无法读取已保存的草稿。");
      });
    }
    return () => { current = false; };
  }, [draftJournal, draftKey, keepDraft]);

  function showSavedVersions(key, versions) {
    if (activeDraftKey.current === key) setSavedDrafts({ key, versions });
  }

  function saveTextDraft(draft, key = draftKey) {
    if (!keepTextDrafts()) return Promise.resolve(false);
    return draftJournal.record(key, draft?.revision, draft?.instruction ?? "").then(versions => {
      showSavedVersions(key, versions);
      return true;
    }).catch(() => {
      if (activeDraftKey.current === key) setDraftError("无法保存文本草稿，输入仍保留在当前窗口。");
      return false;
    });
  }

  function applyImport({ text, image }) {
    if (!image && !text) return "没有可导入的内容。";
    if (image && !hasDraftImageRoom(draftKey)) return "本页最多保留 4 张待提交截图。";
    const previous = drafts.current.get(draftKey)?.instruction ?? "";
    const instruction = previous && text ? previous + "\n\n" + text : previous || text;
    if (instruction.length > instructionLimit) return "合并后的指令超过长度上限，请缩短内容再导入。";
    const draft = setDraft(drafts.current, draftKey, { instruction, ...(image ? { image } : {}) });
    if (inputRef.current) {
      inputRef.current.value = instruction;
      inputRef.current.setCustomValidity("");
    }
    rememberDraftChoice(true);
    if (text) void saveTextDraft(draft);
    return null;
  }

  function rememberDraftChoice(hasDraft) {
    onDraftSourceChange(hasDraft);
    const saved = dispatchChoices.get(choiceKey);
    if (saved && !saved.draftKey) return;
    if (hasDraft) dispatchChoices.set(choiceKey, { ...choice, draftKey });
    else if (saved?.draftKey === draftKey) dispatchChoices.delete(choiceKey);
  }

  function chooseDispatch(changes) {
    const next = { ...choice, ...changes };
    if (next.project === preferredProject && next.tool === preferredTool && next.sessionMode === defaultSessionMode && !next.sessionId) {
      const nextDraftKey = task ? draftKey : projectDraftKey(next.project);
      if (drafts.current.has(nextDraftKey)) dispatchChoices.set(choiceKey, { ...next, draftKey: nextDraftKey });
      else dispatchChoices.delete(choiceKey);
    } else {
      dispatchChoices.set(choiceKey, next);
    }
    setChoice(next);
  }

  useLayoutEffect(() => subscribe("draft-cleared", ({ detail: key }) => {
    if (key !== draftKey) return;
    refreshModel(revision => revision + 1);
    setDiffCollection(null);
    setChoice(previous => ({ ...previous, sessionMode: defaultSessionMode, sessionId: "" }));
  }), [subscribe, choiceKey, draftKey, defaultSessionMode]);
  const recovered = dispatchRecoveries.get(draftKey);
  const material = useHandoffMaterial(api, task?.taskId, selectedResult, recovered);
  const forkRequested = Boolean(dispatchSource?.forkFromAssignmentId);
  const handoffRecovery = recovered?.handoff === true && !resumeFrom;
  const sessionMode = recovered?.sessionMode ?? choice.sessionMode;
  const sessionId = recovered?.sessionId ?? choice.sessionId;
  const chooseSession = changes => recovered ? updateRecovery(draftKey, changes) : chooseDispatch(changes);
  const checkingImage = imageCheck === draftKey;
  const selectedToolId = forkFrom?.item.toolId ?? resumeFrom?.item.toolId ?? handoffToolId ?? recovered?.toolId ?? choice.tool;
  const awaitingRecent = sessionMode === "recent" && waitingForRecent && !recentChanged &&
    !dispatchSource && !selectedResult && !handoffRecovery && !sessionId
    ? waitingForRecent : null;
  const pendingRecent = awaitingRecent && liveStates.has(awaitingRecent.state) &&
    (!selectedToolId || selectedToolId === awaitingRecent.toolId) ? awaitingRecent : null;
  const toolId = selectedToolId || pendingRecent?.toolId;
  const tool = availableTools.find(tool => tool.id === toolId);
  const toolAvailable = Boolean(tool);
  const project = projects.find(project => project.id === projectId);
  const projectAvailable = Boolean(project && !project.archived && !project.directoryUnavailable);
  const { imageCapability, refresh, checking } = useImageConnection(projectAvailable ? projectId : null, tool);
  const recoveryNeedsImage = recovered?.requireImage;
  const missingSource = dispatchSource?.unknownRange || (dispatchSource?.resultId && (!selectedResult ||
    (dispatchSource.range && !isValidSourceRange(selectedResult.text, dispatchSource.range)))) ||
    (dispatchSource?.assignmentId && (!resumeFrom?.item.sessionId || resumeFrom.item.state !== "succeeded" || resumeFrom.item.canResume === false)) ||
    (forkRequested && (forkSourceRefreshing || !forkFrom?.item.canFork || forkFrom.item.forkStatus === "unknown"));
  const imageConnection = <div className="composer-input-note">
    <span aria-live="polite">{checking ? "正在检查图片连接…" : imageCapability === true
      ? "连接声明支持图片。当前模型能力以执行为准。" : imageCapability === false
        ? "连接未声明图片能力。请换工具或移除截图。" : "图片连接待检查。当前模型能力以执行为准。"}</span>
    {toolAvailable && projectAvailable && <button type="button" className="quiet" disabled={checking || busy}
      onClick={refresh}>检查连接</button>}
  </div>;
  const pickingSession = !selectedResult && !resumeFrom && !forkRequested && !handoffRecovery && sessionMode === "existing";
  const entry = resumeFrom?.item;
  const missingRecentSession = sessionMode === "recent" && !entry && !selectedResult && !forkRequested && !handoffRecovery;
  const action = forkRequested ? "分叉续聊" : selectedResult ? "交接" : entry || pickingSession ? "续聊"
    : handoffRecovery ? "新会话" : "派发";
  const targetSessionId = forkRequested ? forkFrom?.item.forkTargetSessionId
    : entry?.sessionId ?? (pickingSession ? sessionId : null);
  const telemetrySessionId = !missingSource && (!forkRequested || forkFrom?.item.forkStatus === "created")
    ? targetSessionId : null;
  const [sessionOccupancy, setSessionOccupancy] = useState(null);
  const wakeSessionOccupancy = useRef(null);
  const previousQueueSnapshotAt = useRef(queueSnapshotAt);
  const occupancyKey = toolId && targetSessionId && !missingSource ? JSON.stringify([toolId, targetSessionId]) : null;
  useEffect(() => {
    if (!occupancyKey) return;
    const query = new URLSearchParams({ toolId, sessionId: targetSessionId });
    return pollWhileVisible(async (read, signal) => {
      try {
        const { state } = await read(`/api/queue/session?${query}`);
        if (!signal.aborted) setSessionOccupancy({ key: occupancyKey, state });
      } catch {
        if (!signal.aborted) setSessionOccupancy(null);
      }
    }, wakeSessionOccupancy);
  }, [pollWhileVisible, occupancyKey, toolId, targetSessionId]);
  useEffect(() => {
    if (previousQueueSnapshotAt.current !== queueSnapshotAt) wakeSessionOccupancy.current?.();
    previousQueueSnapshotAt.current = queueSnapshotAt;
  }, [queueSnapshotAt]);
  const queuedForSession = occupancyKey && task?.assignments.some(item =>
    item.state === "queued" && item.toolId === toolId && item.targetSessionId === targetSessionId);
  const occupied = (sessionOccupancy?.key === occupancyKey ? sessionOccupancy.state : null) ??
    (queuedForSession ? "queued" : null);
  const sendLabel = forkRequested ? forkFrom?.item.forkStatus === "created" ? "发送到分支" : "确认分叉并发送"
    : action === "续聊" ? "发送消息" : `提交${action}`;
  const sendState = submitting ? "submitting" : occupied ?? "ready";
  const SendIcon = submitting ? LoaderCircle : occupied ? Clock : ArrowUp;
  const sendHint = submitting ? "正在提交" : [occupied && statusNames[occupied], sendLabel, "Enter", "Ctrl+Enter 换行"]
    .filter(Boolean).join(" · ");
  const recentSessionId = awaitingRecent?.targetSessionId ?? (automaticResume ? entry?.sessionId : null);
  const recentAnchor = (recentSessionId && task?.assignments.find(item =>
    item.toolId === toolId && item.sessionId === recentSessionId && item.canResume !== false))
    || awaitingRecent || (automaticResume ? entry : null);
  const modelScope = JSON.stringify([
    projectId, toolId, recentAnchor ? "最近会话" : action, recentAnchor?.assignmentId ?? targetSessionId,
    selectedResult?.resultId, forkRequested ? recovered?.key : "",
  ]);
  const modelBlocked = Boolean(modelValidation?.scope === modelScope && modelValidation.message);
  const overlayScope = JSON.stringify([modelScope, modelRevision, draftRestoreGenerations.current.get(draftKey)]);
  const activeOverlay = overlay?.scope === overlayScope ? overlay.kind : null;
  const setOverlay = kind => setActiveOverlay(kind ? { scope: overlayScope, kind } : null);
  useLayoutEffect(() => setActiveOverlay(null), [overlayScope]);

  useLayoutEffect(() => {
    if (!task && recoveryProject) {
      chooseDispatch({ project: recoveryProject.id, sessionId: "" });
      consumeRecoveryProject(recoveryProject);
    }
  }, [recoveryProject]);

  useLayoutEffect(() => {
    setPreview(null);
    setMaterialProblem("");
  }, [selectedResult?.resultId, sourceRange?.start, sourceRange?.end]);

  useLayoutEffect(() => { setMaterialProblem(""); }, [material.formatted]);

  function showPreview() {
    const image = drafts.current.get(draftKey)?.image;
    setPreview({
      objective: task.objective,
      sourceText: selectedResult.text,
      sourceLabel: selectedResult.label,
      range: sourceRange,
      toolName: tool.name ?? tool.id,
      instruction: inputRef.current?.value ?? "",
      materialText: material.formatted,
      image: image && `${image.file.name} · ${imageSize(image.file.size)} · ${image.width}×${image.height}${image.isResized ? " · 缩小后的发送版本" : ""}`,
    });
  }

  function removeSource() {
    clearSource();
    chooseSession({ sessionMode: "new", sessionId: "" });
  }

  function chooseProject(id) {
    const draft = drafts.current.get(unassignedKey);
    const targetKey = projectDraftKey(id);
    if (!selectedProject && id && draft && !drafts.current.has(targetKey)) {
      const moved = setDraft(drafts.current, targetKey, draft);
      drafts.current.delete(unassignedKey);
      void saveTextDraft(moved, targetKey).then(saved => {
        if (saved) return draftJournal.remove(unassignedKey, draft.revision);
      }).catch(() => setDraftError("项目草稿已保留，未能清理旧草稿。"));
    }
    chooseDispatch({ project: id, tool: preferredTool, sessionId: "" });
  }

  useLayoutEffect(() => {
    if (task || !newTaskSeed) return;
    const incoming = newTaskSeed.instruction;
    const previous = drafts.current.get(draftKey)?.instruction;
    if (incoming && previous !== incoming) {
      const instruction = previous ? `${previous}\n\n${incoming}` : incoming;
      if (instruction.length > instructionLimit) {
        setDraftError("两份指令合并后超过长度上限。请缩短其中一份再转入，原草稿已保留。");
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      if (previous && !window.confirm("将转入的指令追加到此项目已有草稿？")) {
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      const transferred = setDraft(drafts.current, draftKey, { instruction });
      if (inputRef.current) inputRef.current.value = instruction;
      rememberDraftChoice(true);
      void saveTextDraft(transferred);
    }
    onConsumeNewTaskSeed(newTaskSeed, true);
  }, [newTaskSeed]);

  const picker = <ToolPicker tools={tools} toolId={toolId} disabled={busy || !!entry || forkRequested} visibleLabel={!task}
    onChange={value => {
      if (selectedResult) chooseHandoffTool(value);
      else if (recovered) updateRecovery(draftKey, { toolId: value, sessionId: "" });
      else chooseDispatch({ tool: value, sessionId: "" });
    }} />;
  const diffCollectionScope = JSON.stringify([draftKey, toolId, recovered?.key]);
  const collectDiffs = canHandoffMaterials && toolId === "codex" && (diffCollection?.scope === diffCollectionScope
    ? diffCollection.checked : recovered?.input.collectDiffs === true);
  const materialBlocked = material.error || (!canHandoffMaterials && material.payload
    ? "当前工作机未启用固定材料交接，请明确移除材料后再提交。" : "");
  const sessionControls = <>
    {!selectedResult && !entry && !forkRequested && !handoffRecovery &&
      <label className="composer-control"><span className="sr-only">会话方式</span>
      <select value={sessionMode} disabled={busy}
        onChange={event => {
          const mode = event.target.value;
          if (!recovered || mode !== "recent") chooseSession({ sessionMode: mode, sessionId: "",
            ...(recovered?.sessionMode === "recent" ? { source: null } : {}) });
          if (mode === "recent") continueRecent();
        }}>
        {task && <option value="recent">最近会话</option>}
        <option value="new">新会话</option>
        <option value="existing">续已有</option>
      </select>
    </label>}
    {projectAvailable && toolAvailable && <ModelPicker key={modelScope + ":" + modelRevision} scope={modelScope}
      draftKey={draftKey} projectId={projectId} toolId={toolId}
      initialSettings={forkRequested ? recovered?.input : undefined}
      resuming={action === "续聊" || forkRequested || missingRecentSession} busy={busy} open={activeOverlay === "model"} setOverlay={setOverlay}
      inputRef={inputRef} feedbackStore={feedbackStore} task={task} sessionId={telemetrySessionId}
      pendingAssignmentId={pendingRecent?.assignmentId} canReadSessionTelemetry={canReadSessionTelemetry}
      statusHost={modelStatusHost} onValidation={setModelValidation} />}
  </>;

  const draftControls = "indexedDB" in window && <>
    <label><input type="checkbox" checked={keepDraft} onChange={event => {
      const next = event.currentTarget.checked;
      try {
        setKeepTextDrafts(next);
        setKeepDraft(next);
        if (next && drafts.current.get(draftKey)?.instruction) void saveTextDraft(drafts.current.get(draftKey));
      } catch {
        setDraftError("浏览器无法保存草稿设置。");
      }
    }} /> 保留文本草稿</label>
    {savedDrafts?.key === draftKey && savedDrafts.versions.map(item => <div className="pwa-draft-version" key={item.revision}>
      <span title={item.text.slice(0, 140)}>{item.text.slice(0, 80)} · {new Date(item.savedAt).toLocaleString()}</span>
      <button type="button" disabled={busy || item.revision === drafts.current.get(draftKey)?.revision} onClick={() => {
        const current = drafts.current.get(draftKey);
        if (current?.instruction && current.instruction !== item.text &&
            !window.confirm("保留当前文本的独立版本，并恢复所选文本？")) return;
        const selected = () => {
          void draftJournal.select(draftKey, item.revision);
          drafts.current.set(draftKey, { ...current, instruction: item.text, revision: item.revision });
          const input = inputRef.current;
          if (input?.dataset.draftKey === draftKey) {
            input.value = item.text;
            input.setCustomValidity("");
            input.focus({ preventScroll: true });
          }
          rememberDraftChoice(true);
          setSavedDrafts({ ...savedDrafts });
        };
        if (current?.instruction && current.instruction !== item.text) {
          void saveTextDraft(current).then(saved => {
            if (!saved || activeDraftKey.current !== draftKey) return;
            if (drafts.current.get(draftKey) === current) selected();
            else setDraftError("输入已变化。请重新选择要恢复的草稿。");
          });
        } else selected();
      }}>恢复</button>
      <button type="button" className="quiet" disabled={busy} onClick={() => {
        void draftJournal.remove(draftKey, item.revision).then(versions => showSavedVersions(draftKey, versions))
          .catch(() => setDraftError("无法删除草稿，请重试。"));
      }}>删除</button>
    </div>)}
  </>;
  const importControl = <PwaImport files={importFiles} onFiles={files => {
    setImportFiles(files);
    if (files?.length) setOverlay(null);
  }} onApply={applyImport}
    targetLabel={targetLabel} projectLabel={project?.name ?? projectId}
    canApply={projectAvailable} busy={busy || checkingImage || uploadingImage === draftKey}
    replacingImage={Boolean(drafts.current.get(draftKey)?.image)} />;
  const diffOption = canHandoffMaterials && toolId === "codex" && <label className="check composer-diff-option">
    <input type="checkbox" checked={collectDiffs} disabled={busy} onChange={event =>
      setDiffCollection({ scope: diffCollectionScope, checked: event.currentTarget.checked })} />
    保留本轮工具报告的 diff 片段供交接
  </label>;
  const optionsOpen = activeOverlay === "options";
  const dispatchOptions = (draftControls || !importFiles?.length || diffOption) && <>
    <button ref={optionsTrigger} type="button" className="quiet composer-icon-button" aria-label="派发选项" title="派发选项"
      aria-expanded={optionsOpen} aria-controls={optionsOpen ? optionsId : undefined}
      onClick={() => setOverlay(optionsOpen ? null : "options")}><Ellipsis size={18} aria-hidden="true" /></button>
    {optionsOpen && <ComposerPopover anchor={optionsTrigger} id={optionsId} label="派发选项" kind="menu"
      className="composer-options-panel" onClose={restoreFocus => {
      setOverlay(null);
      if (restoreFocus) optionsTrigger.current?.focus({ preventScroll: true });
    }}>
      {draftControls}
      {!importFiles?.length && importControl}
      {diffOption}
    </ComposerPopover>}
  </>;
  const sourceContext = (selectedResult || entry || pickingSession || forkRequested || handoffRecovery) && <div className="composer-source">
    {forkRequested && <div className="source">
      <div>
        <strong>{forkFrom?.item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}</strong>
        {forkFrom && <a href={`#assignment-${forkFrom.item.assignmentId}`}>{forkFrom.label}</a>}
        <p className="source-preview">{forkSourceRefreshing ? "正在核对分叉来源。"
          : missingSource ? "原分叉来源暂不可用。"
          : forkFrom?.item.forkStatus === "created"
          ? "发送后继续已建立的分支。分支与原会话共用项目目录。"
          : "确认发送后会复制原会话历史，创建独立会话。两条会话共用项目目录。"}</p>
      </div>
      <div className="source-actions">
        {missingSource && <button type="button" className="quiet" disabled={busy}
          onClick={refreshForkSource}>重新检查分叉来源</button>}
        <button type="button" className="quiet" disabled={busy} onClick={removeSource}>改用新会话</button>
      </div>
    </div>}
    {handoffRecovery && !selectedResult && <p className="muted">新会话会带入原任务目标。本次未选已交付结果。</p>}
    {(selectedResult || entry) && <div className="source">
      <div>
        <strong>{entry ? "继续此会话" : "交接结果"}</strong>
        <a href={`#result-${selectedResult?.resultId ?? entry?.result?.resultId}`}>
          {selectedResult?.label ?? resumeFrom?.label}
        </a>
        {selectedResult && <>
          <p className="source-range">{dispatchSource?.unknownRange ? "原引用范围待核对" : sourceRange ? "所选片段" : "整段结果"}</p>
          <p className="source-preview">{selectedResult.text.slice(sourceRange?.start ?? 0,
            sourceRange ? Math.min(sourceRange.end, sourceRange.start + 160) : 160)}</p>
        </>}
      </div>
      <div className="source-actions">
        {sourceRange && !material.reuse && <button type="button" className="quiet" onClick={useWholeResult}>改用整段</button>}
        <button type="button" className="quiet" onClick={entry ? removeSource : removeHandoff}>{entry ? "改用新会话" : "移除"}</button>
      </div>
    </div>}
    {selectedResult && (canHandoffMaterials || recovered?.input.material) && <HandoffMaterials
      key={JSON.stringify([selectedResult.resultId, recovered?.key])} material={material} result={selectedResult} busy={busy} />}
    {materialBlocked && <p className="notice" role="status">{materialBlocked}</p>}
    {materialProblem && <p className="notice" role="status">{materialProblem}</p>}
    {pickingSession && (projectAvailable && toolAvailable
      ? <SessionPicker key={JSON.stringify([projectId, toolId])} projectId={projectId} toolId={toolId}
          busy={busy} selectedSessionId={sessionId} canPreview={canPreviewSession}
          onSelect={value => chooseSession({ sessionId: value })} />
      : <p className="muted">请先选择项目和可用工具。</p>)}
  </div>;

  return (
    <form className="dispatch-form" onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const fields = { toolId, instruction: form.get("instruction") };
      const draft = drafts.current.get(draftKey);
      if (preview || busy || checkingImage || textCheck === draftKey || !projectAvailable || !toolAvailable ||
        (recoveryNeedsImage && !draft?.image) || missingSource || missingRecentSession || materialBlocked || modelBlocked ||
        (draft?.image && imageCapability === false)) return;
      if (!fields.instruction?.trim()) {
        inputRef.current?.setCustomValidity("请输入派发指令。");
        inputRef.current?.reportValidity();
        return;
      }
      if (!task) fields.projectId = projectId;
      if (selectedResult) fields.sourceResultId = selectedResult.resultId;
      if (selectedResult && sourceRange) fields.sourceRange = sourceRange;
      if (selectedResult && material.payload) {
        const body = formatHandoffPrompt(task.objective, handoffSourceText(selectedResult.text, sourceRange), fields.instruction, material.formatted);
        if (new TextEncoder().encode(body).length > handoffPromptByteLimit) {
          setMaterialProblem("交接正文超过 128 KiB，请缩小引用范围或材料。");
          return;
        }
        fields.material = material.payload;
      }
      if (collectDiffs) fields.collectDiffs = true;
      if (entry) fields.resumeFromAssignmentId = entry.assignmentId;
      if (automaticResume) fields.expectedTaskVersion = task.version;
      if (forkRequested) fields.forkFromAssignmentId = dispatchSource.forkFromAssignmentId;
      if (pickingSession) {
        if (!sessionId || sessionId !== form.get("sessionId")) return;
        fields.sessionId = sessionId;
      }
      const modelId = form.get("modelId");
      const reasoningEffort = form.get("reasoningEffort");
      const expectedSessionModelId = form.get("expectedSessionModelId");
      if (modelId) fields.modelId = modelId;
      if (reasoningEffort) fields.reasoningEffort = reasoningEffort;
      if (expectedSessionModelId) fields.expectedSessionModelId = expectedSessionModelId;
      const sessionOptions = Object.fromEntries([...form].filter(([name]) => name.startsWith("sessionOption:"))
        .map(([name, value]) => [name.slice("sessionOption:".length), value]));
      if (Object.keys(sessionOptions).length) fields.sessionOptions = sessionOptions;
      const snapshot = draft?.instruction === fields.instruction ? draft
        : setDraft(drafts.current, draftKey, { instruction: fields.instruction });
      const actionPath = automaticResume ? "/recent"
        : forkRequested ? "/fork" : fields.material ? "/material" : fields.sourceRange ? "/excerpt" : "";
      setSubmitting(true);
      try {
        await onSubmit(task ? `/api/tasks/${encodeURIComponent(task.taskId)}/assignments${actionPath}` : "/api/tasks", fields, action, {
          key: draftKey, revision: snapshot.revision, image: snapshot.image, projectId,
        });
      } finally {
        setSubmitting(false);
      }
    }}>
      {sourceContext}
      {project?.archived && <p className="notice" role="status">项目已归档。恢复项目后可继续派发。
        {onManageProjects && <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button>}
      </p>}
      {((project?.directoryUnavailable && !project.archived) || (!task && activeProjects.length && !runnableProjects.length)) ?
        <p className="notice" role="status">{project?.needsDirectoryConfirmation ? "请先在项目管理中确认原目录。" : "当前项目目录不可用于派发。"}
          {onManageProjects && <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button>}
        </p> : null}
      {recovered && <p className="muted">
        已取回原指令。请核对工具 {recovered.input.toolId}
        {recovered.input.modelId && `、模型 ${recovered.input.modelId}`}
        {recovered.input.reasoningEffort && `、推理强度 ${recovered.input.reasoningEffort}`}
        {Object.entries(recovered.input.sessionOptions ?? {}).map(([key, value]) => `、${key} ${value}`)}
        {recovered.input.sessionId ? `，并重新选择原会话 ${recovered.input.sessionId}`
          : recovered.input.reselectSession && "，并重新选择已有会话"}。
        {recoveryNeedsImage && " 请确认截图。"}
      </p>}
      {missingSource && !forkRequested && <p className="notice">原派发来源已不可用。<button type="button" className="quiet"
        onClick={removeSource}>清除来源并重新选择</button></p>}
      {missingRecentSession && <p className="composer-input-note" role="status">{recentChanged ? <>
        最近会话已变化，草稿已保留。
        <button className="quiet" type="button" onClick={continueRecent} disabled={busy}>继续最新会话</button>
      </> : waitingForRecent ? "等待最近一轮确认会话，也可手动选择会话方式。" : "暂无可续会话，请选择会话方式。"}</p>}
      {!!importFiles?.length && importControl}
      {draftError && <p className="composer-input-note" role="status">{draftError}</p>}
      {!task && <div className="dispatch-targets">
        {targetControl}
        <div className="dispatch-target-fields">
          <label className="composer-control"><span>项目</span>
            <select required value={project && !project.archived ? selectedProject : ""}
              title={project && !project.archived ? project.name : undefined} onChange={event => chooseProject(event.target.value)}>
              <option value="" disabled={!unassignedDraft}>{unassignedDraft ? "未选项目的草稿" : "请选择项目"}</option>
              {activeProjects.map(project => <option key={project.id} value={project.id} disabled={project.directoryUnavailable}>
                {project.name}{project.directoryUnavailable ? ` · ${project.needsDirectoryConfirmation ? "待确认目录" : "目录不可用"}` : ""}
              </option>)}
            </select>
          </label>
          {picker}
        </div>
      </div>}
      <ComposerInput api={api} drafts={drafts} draftKey={draftKey} hasDraftImageRoom={hasDraftImageRoom}
        activeOverlay={activeOverlay} setOverlay={setOverlay} overlayScope={overlayScope}
        inputRef={inputRef} imageConnection={imageConnection} onDraftPresenceChange={rememberDraftChoice}
        onTextDraftChange={saveTextDraft}
        draftRestoreGenerations={draftRestoreGenerations}
        projectId={projectAvailable ? projectId : null} busy={busy} imageCapability={imageCapability} uploadingImage={uploadingImage === draftKey}
        checkingImage={checkingImage} setImageCheck={setImageCheck} setTextCheck={setTextCheck}
        placeholder={action === "续聊" || forkRequested ? "接下来希望工具做什么？" : "希望工具完成什么？"}
        controls={<>{task && picker}{sessionControls}{dispatchOptions}</>}
        footer={(imageBlocked, hasImage) => <div className="composer-submit">
          {recoveryNeedsImage && !busy && !imageBlocked && !hasImage &&
            <button type="button" className="quiet composer-icon-button" aria-label="改为纯文字派发" title="改为纯文字派发" onClick={() => {
              if (!drafts.current.get(draftKey)?.image) updateRecovery(draftKey, { requireImage: false });
            }}><Type size={18} aria-hidden="true" /></button>}
          {selectedResult && <button className="quiet composer-icon-button" type="button" aria-label="查看交接内容" title="查看交接内容"
            disabled={busy || !projectAvailable || !toolAvailable || imageBlocked || missingSource || !!materialBlocked || (recoveryNeedsImage && !hasImage)}
            onClick={showPreview}><Eye size={18} aria-hidden="true" /></button>}
          <button type="submit" className="send-button composer-icon-button" title={sendHint} aria-label={sendLabel}
            aria-busy={submitting || undefined} aria-keyshortcuts="Enter Meta+Enter" data-state={sendState}
            disabled={submitting || busy || !usable || !projectAvailable || !toolAvailable || imageBlocked || (recoveryNeedsImage && !hasImage) || missingSource || missingRecentSession || !!materialBlocked || modelBlocked}>
            <SendIcon size={18} aria-hidden="true" />
          </button>
        </div>} />
      <div className="composer-model-status" ref={setModelStatusHost} />
      {preview && <HandoffPreview snapshot={preview} onClose={() => setPreview(null)} />}
      {usable && entry && !toolAvailable && <p className="muted">此会话的工具入口不可用。</p>}
      {!task && activeProjects.length === 0 && onManageProjects && !project?.archived &&
        <p className="muted">添加项目后即可派发。 <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button></p>}
      {!usable && (!onManageProjects || availableTools.length === 0) && <p className="muted">请在工作机登记项目和可用工具。</p>}
      {!task && selectedProject && unassignedDraft && <p className="muted">项目菜单中的「未选项目的草稿」仍保留原文字。</p>}
    </form>
  );
}

function highlightMatch(text, query) {
  if (!query) return text;
  const fold = input => input.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const index = fold(text).indexOf(fold(query));
  if (index < 0) return text;
  const end = index + query.length;
  return <>{text.slice(0, index)}<mark>{text.slice(index, end)}</mark>{text.slice(end)}</>;
}

function canRecoverAssignment(item) {
  return item.state === "failed" || (item.state === "interrupted" && item.forkFromAssignmentId && !item.cancelledAt);
}

function Assignment({ item, label, source, resumeSource, forkSource, onSelect, canQuote, onQuote, selectionFor, onResume, onSubmit, busy, onCopyText, onRestoreFailed,
  feedbackStore, taskId, workspaceScroll, stickToEnd, onCancel, onStop, cancellingPath, cancelDisabled, dispatchUnavailable,
  expanded, onExpand, query, onOpenEvidence, evidenceOpen, materialSourceLabel }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const requestedOptions = Object.entries(item.sessionOptions ?? {}).map(([key, value]) =>
    `${extraOptionLabels[key] ?? key} ${value}`);
  const showLive = !item.result && liveStates.has(item.state);
  const statusBadge = <StatusBadge state={item.cancelledAt ? "cancelled" : item.state} />;
  const forkAction = item.canFork && item.forkStatus !== "unknown" && <button type="button"
    className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item, "fork")}>
    {item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}
  </button>;
  return (
    <article className="assignment" id={`assignment-${item.assignmentId}`} data-assignment={item.assignmentId}
      data-result-id={item.result?.resultId}>
      <h3><button type="button" className="assignment-toggle quiet" aria-expanded={expanded}
        aria-controls={`turn-${item.assignmentId}`} onClick={onExpand}>
        <ChevronRight className="assignment-chevron" size={12} aria-hidden="true" />
        <span>{label}</span>
        {showLive ? <DispatchStage store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          fallback={statusBadge} /> : statusBadge}
      </button></h3>
      <div className="assignment-body" id={`turn-${item.assignmentId}`} hidden={!expanded}>
      {expanded && <>
      <p className="instruction">{highlightMatch(item.instruction, query)}</p>
      {item.image && <p className="assignment-image muted">截图 · {item.image.name} · {imageSize(item.image.byteLength)}</p>}
      <div className="agent-turn">
        {!item.cancelledAt && (item.telemetry || ["succeeded", "failed", "interrupted"].includes(item.state))
          && <UsageSummary telemetry={item.telemetry} />}
        {source && <>
          <p className="muted">交接来源 <a href={`#result-${source.resultId}`}>{source.label}</a>
            {" · "}{item.sourceRange ? "所选片段" : item.sourceRange === null ? "整段结果" : "当前版本无法核对范围"}</p>
          {item.sourceRange && <HandoffHistory text={source.text} range={item.sourceRange} />}
        </>}
        {item.hasMaterial && <FrozenMaterialHistory api={api} taskId={taskId} assignmentId={item.assignmentId}
          sourceLabel={materialSourceLabel} />}
        {forkSource ? <p className="muted">分叉来源 <a href={`#assignment-${forkSource.item.assignmentId}`}>{forkSource.label}</a></p>
          : item.resumed && <p className="muted">{resumeSource
          ? <>续聊来源 <a href={`#result-${resumeSource.item.result.resultId}`}>{resumeSource.label}</a></>
          : "接续已有会话"}</p>}
        {(item.modelId || item.reasoningEffort || requestedOptions.length > 0) && <p className="muted assignment-options">
          派发请求值 · {[item.modelId && `模型 ${item.modelId}`, item.reasoningEffort && `推理强度 ${item.reasoningEffort}`, ...requestedOptions]
            .filter(Boolean).join(" · ")}
        </p>}
        {(item.state === "failed" || item.state === "needs_check") && <DispatchFailureStage stage={item.failureStage} />}
        {item.error && <p className="notice" role="status">{highlightMatch(item.error, query)}</p>}
        {item.forkStatus === "unknown" && <p className="muted">
          分叉结果待核对。找到已建立的分支后可从已有会话继续。
        </p>}
        {canRecoverAssignment(item) && <>
          {item.resumeConflict && <p className="muted">恢复时，原会话被另一个客户端占用。</p>}
          <p className="muted">{item.state === "failed" ? "本轮已受理，执行失败。" : "本轮已中断。"}
            取回只恢复草稿，请检查执行影响后再提交。</p>
          <div className="actions">
            {item.resumeConflict && forkAction}
            <button type="button" className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable}
              onClick={() => onRestoreFailed(item, "handoff")}>带交接新开</button>
            {!item.resumeConflict && forkAction}
            {!item.forkFromAssignmentId && <button type="button" className="quiet"
              disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item)}>取回派发草稿</button>}
            <button type="button" className="quiet" onClick={() => onCopyText(item.instruction)}>复制本轮指令</button>
          </div>
        </>}
        {item.resolution && <p className="muted">核对备注 {item.resolution}</p>}
        {item.cancelledAt && <p className="muted assignment-options">未执行</p>}
        {item.state === "queued" && <div className="actions">
          <span className="muted assignment-options">等待调度。</span>
          <CancelQueued assignmentId={item.assignmentId} taskId={taskId}
            onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
        </div>}
        {showLive && onStop && <div className="actions">
          <StopExecution store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
            disabled={cancelDisabled} submitting={cancellingPath === stopPath(item.assignmentId)}
            onStop={() => onStop(item.assignmentId, taskId)} />
        </div>}
        {showLive && <DispatchPreview store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          workspaceScroll={workspaceScroll} stickToEnd={stickToEnd} />}
        {item.result && <>
          <pre className="result" id={`result-${item.result.resultId}`}>{highlightMatch(item.result.text, query)}</pre>
          <div className="actions assignment-next-actions">
            {item.state === "succeeded" && item.sessionId && item.canResume !== false && (
              <button type="button" className="quiet" disabled={busy || dispatchUnavailable}
                onClick={() => onResume(item.assignmentId)}>继续此会话</button>
            )}
            <button type="button" className="quiet" disabled={busy || dispatchUnavailable}
              onClick={() => onSelect(item.result.resultId)}>用此结果交接</button>
            {item.state === "succeeded" && <button type="button" className="quiet" disabled={busy || dispatchUnavailable || !canQuote}
              data-quote-result={item.result.resultId} onMouseDown={event => event.preventDefault()}
              onClick={() => onQuote(item.result.resultId)}>引用选段</button>}
          </div>
          <div className="actions assignment-result-actions">
            <button type="button" className="quiet" aria-expanded={evidenceOpen}
              onClick={onOpenEvidence}>交付核对</button>
            {item.state === "succeeded" && <CopyHandoffMaterial result={item.result}
              sourceUrl={workstation.instanceId ? workstation.shareTaskLink(taskId, `result-${item.result.resultId}`, location.origin) : undefined}
              selectionFor={selectionFor} />}
          </div>
        </>}
        {item.state === "needs_check" && (
          <form className="resolve" onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            onSubmit(`/api/assignments/${encodeURIComponent(item.assignmentId)}/resolve`, {
              confirmedStopped: fields.has("confirmedStopped"),
              note: fields.get("note"),
            }, "人工核对");
          }}>
            <p className="muted">本轮执行结果未知。核对完成前，受影响的派发将继续等待。</p>
            {item.startedAt && <p className="muted">启动时间 <time dateTime={item.startedAt}>
              {new Date(item.startedAt).toLocaleString()}</time></p>}
            {item.pid && <p className="muted">工作机记录的进程 PID {item.pid}</p>}
            <label className="check">
              <input type="checkbox" name="confirmedStopped" required />
              已在工作机核对旧执行及其写操作均已停止
            </label>
            <label>核对备注<input name="note" required maxLength={4096} /></label>
            <button disabled={busy}>记录核对</button>
          </form>
        )}
      </div>
      </>}
      </div>
    </article>
  );
}

function CancelQueued({ assignmentId, taskId, onCancel, cancellingPath, disabled }) {
  return <button type="button" className="quiet" disabled={disabled}
    onClick={() => onCancel(assignmentId, taskId)}>{cancellingPath === cancelPath(assignmentId) ? "取消中…" : "取消排队"}</button>;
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
        {isDispatchCommand(command) && !canRestoreCommand(command) &&
          <p className="muted">受理状态未知。先核对回执，确认工作机是否已受理。</p>}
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
  const snapshotAt = queue?.snapshotAt;
  const hasMoreChecks = queue?.needsCheck.nextCursor != null;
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
  if (!queue) return null;
  const { occupants, needsCheck, needsCheckCount, queuedCount, head } = queue;
  const paging = hasMoreChecks && cursor !== null;
  const currentPage = paging && page?.cursor === cursor ? page : null;
  const loading = paging && !currentPage;
  const visibleChecks = paging ? currentPage : needsCheck;
  const checks = visibleChecks?.items ?? [];
  function row(item, position) {
    const anchor = `assignment-${item.assignmentId}`;
    const project = projectNames.get(item.projectId) ?? item.projectId;
    const tool = toolNames.get(item.toolId) ?? item.toolId;
    return <li className="queue-row" key={item.assignmentId}>
      <a className="task-link queue-link" href={taskLink(item.taskId, anchor)}
        onClick={event => onNavigate(event, item.taskId, false, anchor)} title={item.instruction}>
        <span className="task-link-title">{item.instruction}</span>
        <small className="queue-row-meta">{project} · {tool}</small>
      </a>
      {position ? <div className="queue-row-controls">
        <span className="muted">等待 {position}</span>
        {item.blockerTaskId && item.blockerAssignmentId && <a className="muted" aria-label="查看阻塞此派发的待核对记录"
          href={taskLink(item.blockerTaskId, `assignment-${item.blockerAssignmentId}`)}
          onClick={event => onNavigate(event, item.blockerTaskId, false, `assignment-${item.blockerAssignmentId}`)}>待核对</a>}
        <CancelQueued assignmentId={item.assignmentId} taskId={item.taskId}
          onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
      </div> : <div className="queue-row-controls"><StatusBadge state={item.state} /></div>}
    </li>;
  }
  return <details className="workstation-queue" open={open} onToggle={event => {
    const expanded = event.currentTarget.open;
    if (!expanded) setCursor(null);
    onToggle(expanded);
  }}>
    <summary>工作机队列 · {open ? queuedCount : (overviewQueuedCount ?? queuedCount)} 条等待
      {needsCheckCount > 0 && ` · ${needsCheckCount} 条待核对`}</summary>
    {["offline", "busy"].includes(connection.state) && <p className="muted">
      {connection.state === "busy" ? "工作机请求繁忙" : "工作机已断开"} · 更新于 <time dateTime={snapshotAt}>
      {new Date(snapshotAt).toLocaleTimeString()}</time></p>}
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
  pending, overviewTasks, queueOpen, onQueueToggle, overviewQueuedCount }) {
  const { workstation, taskStatuses } = useContext(WorkspaceContext);
  const { newTaskLink, taskLink, toolsLink } = workstation;
  const [filter, setFilter] = useState("");
  const search = filter.trim().toLocaleLowerCase();
  const groups = new Map();
  for (const entry of bootstrap?.tasks ?? []) {
    const project = projectNames.get(entry.projectId) ?? entry.projectId;
    const tool = toolNames.get(entry.latestToolId) ?? entry.latestToolId ?? "";
    if (search && ![entry.objective, project, tool].some(value => value.toLocaleLowerCase().includes(search))) continue;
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
        <button type="button" className="quiet task-history-trigger" onClick={onSearchOverview}>
          <Search size={16} aria-hidden="true" />搜索任务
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
        {overviewActive && <PendingShortcutLinks commands={pending} newTaskLink={newTaskLink} className="tools-nav"
          onFollow={(event, anchor) => onNavigate(event, null, false, anchor)} />}
        <button type="button" className="quiet task-history-trigger" aria-haspopup="dialog"
          aria-keyshortcuts="Meta+K Control+K" onClick={onOpenHistory}>
          <History size={16} aria-hidden="true" />任务历史
        </button>
        {!overviewTasks && <label className="task-search">
          <span className="sr-only">筛选最近任务</span>
          <Search className="search-mark" size={14} aria-hidden="true" />
          <input type="search" value={filter}
            onChange={event => setFilter(event.target.value)} placeholder="筛选最近任务" />
        </label>}
      </div>
      <div className="sidebar-scroll">
        {localEntry && <RemoteWorkstations directory={directory} load={loadDirectory} onSwitch={onSwitch} />}
        <WorkstationQueue queue={bootstrap?.queue} projectNames={projectNames} toolNames={toolNames}
          open={queueOpen} onToggle={onQueueToggle} overviewQueuedCount={overviewQueuedCount}
          connection={connection} onNavigate={onNavigate} onCancel={onCancel}
          cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} />
        {overviewTasks ?? <nav aria-label="最近任务">
          {bootstrap && !groups.size && <p className="muted sidebar-empty">
            {search ? "没有匹配的任务" : "暂无任务"}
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
  importFiles, setImportFiles, updateAction, applyUpdate, launchNotice,
  visible, overviewActive, sidebarOpen, setSidebarOpen, onOpenOverview, onSearchOverview, onNewTask,
  newTaskHref, onNavigateWorkstation, onRouteChange, onWorkstationChange, onWorkstationUpdate, selectableWorkstations,
  newTaskSeed, onConsumeNewTaskSeed, searchMatch, overviewTasks, overviewAccessLost, overviewQueuedCount }) {
  const { workstation, api, pollWhileVisible, getBindingError, subscribeBinding, isLoginError,
    pendingCommands, savePending, removePending, affectsStorageEvent, updatePendingRecovery,
    drafts, draftJournal, draftRestoreGenerations, imageDraftIds, beginWrite, getWriting, subscribeWriting, subscribe,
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
  const [bootstrap, setBootstrap] = useState(null);
  const [loadedTask, setTask] = useState(null);
  const [forkRefreshRequest, setForkRefreshRequest] = useState(null);
  const [feedbackStore] = useState(createDispatchFeedback);
  const pendingFeedback = useRef(null);
  const [taskError, setTaskError] = useState(null);
  const [transientSource, showTransientSource] = useState(() => client.dispatchSources.get(taskId));
  const [, refreshDispatchSource] = useState(0);
  const [selectedAnchor, setSelectedAnchor] = useState(activeAnchor);
  const [expandedRounds, setExpandedRounds] = useState(() => new Map());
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
  const { resultId: selectionResultId, selectionFor } = useResultSelection(workspaceScroll, taskId);
  const scrolledTaskId = useRef(null);
  const pendingAnchor = useRef(null);
  const stickToEnd = useRef(true);
  const task = loadedTask?.data.taskId === taskId ? loadedTask.data : null;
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
    stickToEnd.current = false;
    const target = document.getElementById(anchor);
    const round = target?.closest("[data-assignment]") ?? (anchor.startsWith("result-")
      ? document.querySelector(`[data-result-id="${CSS.escape(anchor.slice(7))}"]`) : null);
    const assignment = round?.dataset.assignment;
    if (assignment) {
      setExpandedRounds(previous => {
        if (!previous.has(assignment)) return previous;
        const next = new Map(previous);
        next.delete(assignment);
        return next;
      });
    }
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
    if (!taskId || connectionBlocked || !visible) return;
    let version;
    let resumeRevision;
    let readDetailRevision;
    let active = false;
    let feedback = feedbackStore.getSnapshot();
    const path = `/api/tasks/${encodeURIComponent(taskId)}`;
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
      if (pending?.data.taskId === taskId) pending.snapshot = snapshot;
      else feedbackStore.publish(snapshot);
    }
    return pollWhileVisible(async (read, signal) => {
      try {
        const detailRevision = taskDetailRevision.current;
        if (version === undefined || detailRevision !== readDetailRevision) {
          const data = await read(path);
          if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
          const running = data.assignments.some(item => liveStates.has(item.state));
          feedback = keepRunning(feedback, data.assignments);
          pendingFeedback.current = { data, snapshot: feedback };
          setTask({ data, forkRefreshRequest });
          version = data.version;
          resumeRevision = data.resumeRevision;
          readDetailRevision = detailRevision;
          setTaskError(null);
          active = data.assignments.some(pollFast);
          if (!running) return active ? 2500 : 12000;
        }
        const revisions = Array.from(feedback.values(), ({ assignmentId, revision }) => [assignmentId, revision]);
        const query = new URLSearchParams();
        if (revisions.length) query.set("liveRevisions", JSON.stringify(Object.fromEntries(revisions)));
        const suffix = revisions.length ? `?${query}` : "";
        const status = await read(`${path}/status${suffix}`);
        if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
        let next = reconcileTaskDispatchFeedback(feedback, taskId, status.liveAssignments);
        if (status.version !== version || status.resumeRevision !== resumeRevision) {
          const data = await read(path);
          if (signal.aborted || currentTaskId.current !== taskId || document.hidden) return 2500;
          next = keepRunning(next, data.assignments);
          // Publish the snapshot after the new persisted cards commit, so a terminal result
          // replaces the preview without briefly clearing the active card's body.
          pendingFeedback.current = { data, snapshot: next };
          setTask({ data, forkRefreshRequest });
          version = data.version;
          resumeRevision = data.resumeRevision;
          active = data.assignments.some(pollFast);
        } else {
          publishFeedback(next);
        }
        feedback = next;
        setTaskError(null);
        return next.size ? 1000 : active ? 2500 : 12000;
      } catch (error) {
        if (signal.aborted || currentTaskId.current !== taskId) return;
        if ([...feedback.values()].some(entry => !entry.stale)) {
          feedback = new Map([...feedback].map(([id, entry]) => [id, entry.stale ? entry : { ...entry, stale: true }]));
          publishFeedback(feedback);
        }
        if (isLoginError(error)) setNeedsLogin(true);
        else setTaskError({ taskId, message: error.message });
        return error.status === 404 && (!workstation.targetBinding || error.fromApi) ? undefined : 4500;
      }
    }, wakeTaskPoll);
  }, [taskId, reload, forkRefreshRequest, connectionBlocked, feedbackStore, visible]);

  useLayoutEffect(() => {
    if (!task || pendingFeedback.current?.data !== task) return;
    feedbackStore.publish(pendingFeedback.current.snapshot);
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
      stickToEnd.current = true;
      const anchor = activeAnchor();
      if (anchor) pendingAnchor.current = { taskId: task.taskId, anchor };
    }
    const pending = pendingAnchor.current;
    if (pending?.taskId === task.taskId && location.hash === `#${encodeURIComponent(pending.anchor)}`) {
      const target = document.getElementById(pending.anchor);
      if (target && scroller.contains(target)) {
        pendingAnchor.current = null;
        target.scrollIntoView({ block: "start" });
        stickToEnd.current = false;
      }
      return;
    }
    if (stickToEnd.current) scroller.scrollTop = scroller.scrollHeight;
  }, [task, dispatchSource, toolsPage, selectedAnchor, expandedRounds, visible]);

  useLayoutEffect(() => {
    if (visible && !taskId && !toolsPage && focusNewTask.current && focusNewTaskControl()) {
      focusNewTask.current = false;
    }
  }, [taskId, bootstrap, toolsPage, visible, selectedAnchor, focusRevision, pending]);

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
      const original = id ? await api(`/api/tasks/${encodeURIComponent(id)}`, undefined, targetInstanceId) : null;
      if (!originStillOpen(origin)) return;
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
        (sourceResultId && !original?.assignments.some(item => item.result?.resultId === sourceResultId &&
          item.state === "succeeded" && (!sourceRange || isValidSourceRange(item.result.text, sourceRange)))) ||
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
      const persistentDraft = snapshot && keepTextDrafts() ? draftJournal.record(snapshot.key, snapshot.revision, input.instruction)
        .then(() => snapshot.revision, () => null) : null;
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
  const disableForms = connectionBlocked || Boolean(connectionError) || busy || pending.some(item => !canRestoreCommand(item));
  const cancelDisabled = disableForms || Boolean(connectionError);
  const cancellingPath = busy && pending.find(command => command.cancelTaskId)?.path;
  const toolNames = new Map(tools.map(tool => [tool.id, tool.name]));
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
  const currentPickerStatus = connectionBlocked || connectionError?.status === 403 ? "access-lost"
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
  const assignments = task?.assignments.map((item, index) => ({
    item, label: `第 ${index + 1} 次派发 · ${toolNames.get(item.toolId) ?? item.toolId}`,
  })) ?? [];
  const assignmentsById = new Map(assignments.map(entry => [entry.item.assignmentId, entry]));
  const openEvidence = assignmentsById.get(evidenceAssignment);
  const results = new Map(assignments.flatMap(({ item, label }) =>
    item.result ? [[item.result.resultId, { ...item.result, label, assignmentId: item.assignmentId,
      deliveryEvidence: item.deliveryEvidence, hasMaterial: item.hasMaterial }]] : [],
  ));
  const selectedResult = results.get(dispatchSource?.resultId);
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

  const showComposer = visible && !toolsPage && bootstrap && (!taskId || task) &&
    (currentAssignment?.state !== "failed" || taskRecovery || transientSource?.source);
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
        busy={disableForms} onSubmit={submit} inputRef={composerInput}
        drafts={drafts} uploadingImage={uploadingImage}
        draftRestoreGenerations={draftRestoreGenerations}
        dispatchRecoveries={dispatchRecoveries} updateRecovery={updateRecovery}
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

  return (
    <>
      <PwaTitlebar target={targetLabel} connection={connection.label} />
      <TaskSidebar open={sidebarOpen} toolsPage={toolsPage} taskId={taskId}
        projectNames={projectNames} toolNames={toolNames}
        bootstrap={overviewActive && overviewAccessLost ? null : bootstrap} connection={connection}
        onNavigate={followTaskLink} onOpenHistory={() => setHistoryOpen(true)}
        directory={directory} loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry}
        onManageProjects={manageProjects} onOpenOverview={onOpenOverview} onSearchOverview={onSearchOverview}
        onNewTask={() => onNewTask(projectId)} newTaskHref={newTaskHref} overviewActive={overviewActive} targetLabel={targetLabel}
        pending={pending} overviewTasks={overviewTasks} queueOpen={queueOpen} onQueueToggle={setQueueOpen}
        overviewQueuedCount={overviewActive ? overviewQueuedCount : undefined}
        onCancel={cancelAssignment} cancellingPath={cancellingPath}
        cancelDisabled={cancelDisabled || (overviewActive && !overviewQueueReady)}
        cancellationFeedback={(sidebarCancelMessage || sidebarPending.length > 0) && <div className="queue-cancellation-feedback">
          {sidebarCancelMessage && <div className="notice" role="alert">{sidebarCancelMessage}</div>}
          <PendingCommands commands={sidebarPending} disabled={busy || connectionBlocked} onSend={send} />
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
            <div className="workspace-heading">
              <p className="workspace-project">
                {projectId ? projectNames.get(projectId) ?? projectId : toolsPage ? "设置与状态" : "任务工作台"}
              </p>
              {toolsPage && <h1 className="workspace-title">工具中心</h1>}
              {taskId && <h1 ref={taskHeading} className="workspace-title" tabIndex={-1} title={taskTitle}>{taskTitle ?? "任务详情"}</h1>}
              {!toolsPage && !taskId && <h1 className="workspace-title">新任务</h1>}
              <span className="workspace-target-tag" title={targetLabel}>{targetLabel}</span>
            </div>
            <div className="workspace-meta">
              {taskStatus && <StatusBadge state={taskStatus} />}
              <PwaNotifications workstation={workstation} api={api} />
            </div>
          </div>
        </header>
        <div className="workspace-scroll" ref={workspaceScroll} onScroll={event => {
          const viewport = event.currentTarget;
          stickToEnd.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 72;
        }}>
          <div className={`conversation${toolsPage ? " tools-conversation" : taskId ? "" : " new-conversation"}`}>
            {updateAction && <div className="notice" role="status">更新可用。
              <button type="button" className="quiet" disabled={busy || Boolean(uploadingImage)} onClick={applyUpdate}>更新并重开</button>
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
            <PendingCommands commands={workspacePending} focusable disabled={busy || connectionBlocked}
              copyWhenDisabled={Boolean(bindingError)} onSend={send}
              onRestorePending={restorePendingDispatch} onDiscardPending={discardPendingRecovery}
              onCopyInstruction={copyText} />
            {toolsPage ? bootstrap && <ToolCenter projects={activeProjects} tools={tools} request={api} poll={pollWhileVisible}
              unlimitedExecution={assignmentStopping}
              submit={submit} busy={disableForms} reload={reload + queueReload} taskHref={taskLink} followTaskLink={followTaskLink} />
              : task ? <section className="assignments" aria-label="派发记录">
              <h2>派发记录</h2>
              {assignments.map(({ item, label }, index) => {
                const anchored = selectedAnchor === `assignment-${item.assignmentId}` ||
                  Boolean(item.result && selectedAnchor === `result-${item.result.resultId}`);
                const expanded = expandedRounds.get(item.assignmentId) ?? (anchored || index === assignments.length - 1 ||
                  liveStates.has(item.state) || item.state === "needs_check");
                return <Assignment key={item.assignmentId} item={item}
                label={label} source={results.get(item.sourceResultId)}
                materialSourceLabel={resultId => results.get(resultId)?.label}
                resumeSource={assignmentsById.get(item.resumeFromAssignmentId)}
                forkSource={assignmentsById.get(item.forkFromAssignmentId)}
                onSelect={id => chooseSource({ resultId: id })}
                canQuote={item.result?.resultId === selectionResultId}
                selectionFor={selectionFor}
                onQuote={id => {
                  const range = selectionFor(id);
                  if (range) chooseSource({ resultId: id, range });
                }}
                onResume={id => chooseSource({ assignmentId: id })}
                busy={disableForms} onSubmit={submit} onCopyText={copyText} onRestoreFailed={restoreFailedDispatch}
                feedbackStore={feedbackStore} taskId={taskId}
                workspaceScroll={workspaceScroll} stickToEnd={stickToEnd} onCancel={cancelAssignment}
                onStop={assignmentStopping ? stopAssignment : undefined}
                cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} dispatchUnavailable={projectDispatchUnavailable}
                expanded={expanded} onExpand={() => {
                  stickToEnd.current = false;
                  setExpandedRounds(previous => new Map(previous).set(item.assignmentId, !expanded));
                }}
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
              })}
            </section> : taskId ? !taskError && !connectionBlocked &&
              <p className="muted task-loading" role="status">正在读取任务…</p>
              : !bootstrap && !connectionBlocked && !connectionError &&
                <p className="muted task-loading" role="status">正在读取项目和工具…</p>}
            {!taskId && composer}
          </div>
        </div>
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
      {projectManagerOpen && <ProjectManager request={api} mutations={client.projectMutations} tools={tools}
        workstationName={targetLabel} onClose={() => setProjectManagerOpen(false)}
        onSaved={() => { setQueueReload(value => value + 1); onWorkstationUpdate(); }} />}
      <TaskHistory open={historyOpen} onClose={closeTaskHistory} request={api} localRelay={Boolean(workstation.targetBinding)}
        projectNames={projectNames} toolNames={toolNames} statusNames={statusNames} taskHref={taskLink}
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
  if (task !== null && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(task)) return null;
  if (url.hash && !/^#(?:result|assignment)-[a-zA-Z0-9-]+$/.test(url.hash)) return null;
  if ([...url.searchParams.keys()].some(key => !["task", "tools", "history", "new", "import"].includes(key))) return null;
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
  const routeVisit = useRef({ url: documentUrl(), view });
  const shell = useRef(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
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

  function taskHref(key, taskId, anchor) {
    return workstations.find(entry => entry.key === key)?.workstation.taskLink(taskId, anchor?.replace(/^#/, "")) ?? overviewLink;
  }

  function openOverviewTask(key, taskId, hash, query, item) {
    const entry = workstations.find(item => item.key === key);
    if (!entry) return;
    entry.taskStatuses.dismiss(item);
    const anchor = hash?.replace(/^#/, "") || "";
    switchTo(entry, entry.workstation.taskLink(taskId, anchor), anchor && query ? { taskId, anchor, query } : null);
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
    return null;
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

  async function applyUpdate() {
    if (!updateAction || updating.current) return;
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
      await updateAction();
      const saved = new Set();
      const afterActivation = writeSnapshot();
      if (afterActivation.busy || afterActivation.epoch !== before.epoch) {
        setLaunchNotice("更新已就绪。请完成刚开始的上传或提交后重新打开。");
        return;
      }
      if (keepTextDrafts()) {
        await Promise.allSettled(Array.from(clients.values()).flatMap(client => Array.from(client.drafts.current,
          async ([key, draft]) => {
            if (!draft.instruction) return;
            await client.draftJournal.record(key, draft.revision, draft.instruction);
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
          .some(draft => draft.image || (draft.instruction && !saved.has(draft.revision))));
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
  const overviewTasks = showOverview
    ? <OverviewTaskNavigation workstations={workstations} snapshots={snapshots} taskHref={taskHref} onOpenTask={openOverviewTask} />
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
      updateAction={updateAction} applyUpdate={applyUpdate} launchNotice={launchNotice}
      visible={view === "workstation"} overviewActive={showOverview} sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen}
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
      overviewQueuedCount={snapshots.get(entry?.key)?.queuedCount} />
    </WorkspaceContext.Provider> : <aside className={`sidebar${sidebarOpen ? " is-open" : ""}`} id="task-sidebar" aria-label="任务侧栏">
      <div className="sidebar-header"><a href={overviewLink} className="brand" onClick={event => followLink(event, openOverview)}>
        <span className="brand-mark" aria-hidden="true" />Windrose</a></div>
      <div className="sidebar-actions">
        <a href={overviewLink} className="tools-nav" aria-current={showOverview ? "page" : undefined}
          onClick={event => followLink(event, openOverview)}>
          <LayoutDashboard size={16} aria-hidden="true" />总览
        </a>
        <button type="button" className="quiet task-history-trigger" onClick={searchOverview}>
          <Search size={16} aria-hidden="true" />搜索任务
        </button>
        <a href={newTaskHref} className="new-task-button" onClick={event => followLink(event, () => openNewTask(newTaskEntry))}>
          <Plus size={16} aria-hidden="true" />新任务
        </a>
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
        <button type="button" className="quiet" onClick={applyUpdate}>更新并重开</button>
      </div>}
      {launchNotice && <div className="notice workbench-notice" role="status">{launchNotice}</div>}
      {directory?.retry && <div className="workbench-notice">
        <button type="button" className="quiet" onClick={loadDirectory}>重试工作机列表</button>
      </div>}
      <WorkspaceOverview workstations={workstations} active={showOverview} chooserActive={showPicker} onOpenTask={openOverviewTask}
        selection={overviewSelection} onSelectionChange={setOverviewSelection}
        onNewTask={() => openNewTask(overviewNewTaskEntry())}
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
