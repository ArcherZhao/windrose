import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ArrowDown from "lucide-react/icons/arrow-down";
import ChevronLeft from "lucide-react/icons/chevron-left";
import Monitor from "lucide-react/icons/monitor";
import PanelLeft from "lucide-react/icons/panel-left";
import { dismissToast, notifyError, notifyStatus, WorkspaceToastAnchor } from "./components/ui/toast.jsx";
import { ArchivedTasks } from "./archived-tasks.jsx";
import { instructionLimit, sameDraftInstruction, setDraft } from "./composer-draft.js";
import { DeliveryEvidence } from "./delivery-evidence.jsx";
import { createDispatchFeedback } from "./dispatch-feedback.jsx";
import { conversationGroups } from "./conversation-layout.js";
import { reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";
import { ProjectManager } from "./project-manager.jsx";
import { cancelPath, StatusBadge, stopPath } from "./task-controls.jsx";
import { TaskHistory } from "./task-history.jsx";
import { canRecoverAssignment, liveStates, statusNames } from "./task-status.js";
import { ToolCenter } from "./tool-center.jsx";
import { overviewAccessLost as isWorkstationAccessLost } from "./workspace-overview.js";
import { isSourceRange, isValidSourceRange } from "../../src/handoff.ts";
import { composerSettingsMediaType, instructionPartsMediaType } from "../../src/instruction-parts.ts";
import { contextCapability, contextReplay, dispatchPath, expectedWorkstationHeader, isContextCommand } from "./memory-client.js";
import { blocksDispatch, canRestoreCommand, taskTitlePath } from "./pending-commands.js";
import { matchesDispatchContent, matchesPendingDispatch } from "./pending-dispatch-identity.js";
import { keepDispatchDrafts, keepTextDrafts } from "./pwa-drafts.js";
import { PwaNotifications, PwaTitlebar, usePwaBadge } from "./pwa-controls.jsx";
import { usePinnedTaskSummaries } from "./sidebar-pinned-summaries.jsx";
import { nextSidebarRequest, stampSidebarTasks } from "./sidebar-task-order.js";
import { documentUrl, followLink, historyFromLocation, historyLabel, overviewLink, pendingGroups, uuidPattern,
  taskDisplayTitle, WorkstationPicker, workspaceView } from "./workspace-navigation.jsx";
import { WorkstationSidebar } from "./workstation-sidebar.jsx";
import { toggleSidebar, useSidebarVisible } from "./sidebar-chrome.jsx";
import { confirmTaskArchive, taskLifecycleActions, taskLifecyclePath, validateTaskLifecycleReceipt } from "./task-lifecycle.js";
import { boundWorkstationPath } from "./workstation-scope.js";
import { reviewMutation } from "./review-client.js";
import { useResultSelection } from "./result-selection.js";
import { ResultSelectionToolbar } from "./result-selection-toolbar.jsx";
import { TaskTitleEditor } from "./task-title-editor.jsx";
import { WorkspaceNotice } from "./workspace-notice.jsx";

const activeStates = new Set(["queued", "starting", "running", "needs_check"]);
const preferencesPath = /^\/api\/tools\/([^/]+)\/preferences$/;
const cancellationPath = /^\/api\/assignments\/[^/]+\/(?:cancel|stop|confirm-stopped)$/;
const clipboardFailure = "无法写入剪贴板，请检查浏览器权限后重试。";
const clipboardSuccess = "workspace-copy-success";
const requestTransportError = /^(?:failed to fetch|load failed|networkerror[^。]*)/i;
let latestCopyAttempt = 0;

function approvalFromLocation() {
  const approval = new URLSearchParams(location.search).get("approval");
  return approval && uuidPattern.test(approval) ? approval : null;
}

function taskDetailPath(id, compact, anchor) {
  const path = `/api/tasks/${encodeURIComponent(id)}`;
  if (!compact) return path;
  const query = new URLSearchParams({ view: "compact" });
  const target = /^(?:assignment|result)-(.+)$/.exec(anchor ?? "")?.[1];
  if (target && uuidPattern.test(target)) query.set("anchorId", target);
  return `${path}?${query}`;
}

function taskBodyPath(id, assignmentId) {
  return `/api/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ view: "bodies", ids: assignmentId })}`;
}

function taskFromLocation() {
  const query = new URLSearchParams(location.search);
  return query.has("tools") || query.has("memory") ? null : query.get("task") || null;
}

function toolsFromLocation() {
  return new URLSearchParams(location.search).has("tools");
}

function memoryFromLocation() {
  return new URLSearchParams(location.search).has("memory");
}

function activeAnchor() {
  try { return decodeURIComponent(location.hash.slice(1)); } catch { return ""; }
}

function isDispatchCommand(command) {
  return dispatchPath(command) === "/api/tasks" || /^\/api\/tasks\/[^/]+\/assignments(?:\/(?:excerpt|material|fork|recent))?$/.test(dispatchPath(command));
}

function canCheckPendingReceipt(command) {
  return Boolean(command) && !canRestoreCommand(command) && (isDispatchCommand(command) || preferencesPath.test(command.path) ||
    cancellationPath.test(command.path) || reviewMutation(command.path) || taskLifecyclePath.test(command.path) || taskTitlePath.test(command.path));
}

function referenceRecoveryNeedsContextReview(command) {
  return command.contextRecovery === "references-downgraded" && command.input.context && command.input.context.enabled !== false;
}

function pendingContextReview(command) {
  if (command.contextRecovery === "downgraded" || referenceRecoveryNeedsContextReview(command) ||
      ["identity-changed", "preview-stale"].includes(command.contextRecovery)) {
    return { workstationUuid: command.workstationUuid ?? null };
  }
}

function isRecentCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/recent$/.test(dispatchPath(command));
}

function isForkCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/fork$/.test(dispatchPath(command));
}

function isMaterialCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/material$/.test(dispatchPath(command));
}

function isExcerptCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/excerpt$/.test(dispatchPath(command));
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

function modelRecoveryTarget({ workstationUuid, toolId, sessionMode, sessionId, source }) {
  return { workstationUuid, toolId, sessionMode, sessionId,
    assignmentId: source?.assignmentId, forkFromAssignmentId: source?.forkFromAssignmentId, resultId: source?.resultId };
}

function PendingNoticeGroup({ group, count, focusTarget, children }) {
  const details = useRef(null);
  useLayoutEffect(() => {
    if (focusTarget?.anchor !== group.anchor || !focusTarget.pending.current || details.current.closest("dialog")) return;
    details.current.open = true;
    details.current.querySelector("h2").focus();
    focusTarget.pending.current = false;
  }, [group.anchor, focusTarget?.anchor, focusTarget?.revision, focusTarget?.pending]);
  return <section className="workspace-notice workspace-pending-notice" aria-label={group.heading}>
    <details ref={details}>
      <summary className="workspace-notice-line">{group.heading}（{count}）</summary>
      {children}
    </details>
  </section>;
}

function PendingCommands({ commands, focusTarget, disabled, checkingKey, copyWhenDisabled, canRetryReview, onSend, onRestorePending, onDiscardPending, onCopyInstruction }) {
  return pendingGroups.map(group => {
    const records = commands.filter(command => canRestoreCommand(command) === group.recoverable);
    if (!records.length) return null;
    const Container = focusTarget ? "div" : "section";
    const section = <Container className="pending" aria-label={focusTarget ? undefined : group.heading} key={group.anchor}>
    <h2 id={focusTarget ? group.anchor : undefined} tabIndex={focusTarget ? -1 : undefined}>{group.heading}</h2>
    {records.map(command => {
      const dispatch = isDispatchCommand(command);
      const changedMutationTarget = !dispatch && command.contextRecovery === "identity-changed";
      const reviewActionRecovery = command.contextRecovery === "review-action-downgraded";
      return <div className="pending-row" key={command.key}>
          <div>
            <span>{command.label} · <code>{command.key.slice(0, 8)}</code>
              {command.imageRecovery === "unavailable" && " · 截图待重新附加"}
              {command.imageRecovery === "rejected" && " · 工作机未受理"}
              {command.imageRecovery === "noReceipt" && " · 暂未找到回执"}
              {command.contextRecovery === "downgraded" && " · 原上下文请求未入库"}
              {reviewActionRecovery && " · 原请求未入库"}
              {command.contextRecovery === "identity-changed" && " · 工作机身份已变化"}
              {command.contextRecovery === "references-downgraded" && " · 原文件引用派发未入库"}
              {command.contextRecovery === "preview-stale" && " · 上下文需重新预览"}</span>
            {command.contextRecovery === "downgraded" &&
              <p className="muted">工作机已降级且原请求未入库，请确认是否在不带上下文的情况下重新发送。</p>}
            {reviewActionRecovery && <>
              <p className="muted">原请求已保留。原工作机恢复支持后可重新确认。</p>
              {Object.entries({
                审稿工具: command.input.toolId, 模型: command.input.modelId, 推理强度: command.input.reasoningEffort,
                关注点: command.input.instruction, 裁决: command.input.verdict, 理由: command.input.note,
              }).filter(([, value]) => value).map(([label, value]) => <p key={label}>{label} · {value}</p>)}
            </>}
            {command.contextRecovery === "identity-changed" && <p className="muted">{changedMutationTarget
              ? "原请求已保留。可在恢复原工作机后核对回执，或结束本地核对。"
              : "原请求保留。请在当前工作机重新确认草稿和派发来源。"}</p>}
            {!group.recoverable && <p className="muted" role="status">
              {checkingKey === command.key ? "正在自动核对原回执…"
                : command.receiptMissing === true ? dispatch
                  ? "暂未找到回执。原指令已保留，可继续发送其他消息。"
                  : "暂未找到回执。原请求已保留，可继续发送其他消息。"
                : "原请求受理状态未知。先核对回执，确认工作机是否已受理。"}
            </p>}
          </div>
          <div className="actions">
            {(!group.recoverable || changedMutationTarget) && <button className="quiet" disabled={disabled}
              onClick={() => onSend(command, true)}>核对回执</button>}
            {!group.recoverable && !command.imageRecovery && !command.materialTextMissing && <button className="quiet" disabled={disabled}
              onClick={() => onSend(command)}>重试原请求</button>}
            {group.recoverable && dispatch && <button className="quiet" disabled={disabled}
              onClick={() => onRestorePending(command)}>取回派发草稿</button>}
            {reviewActionRecovery && <button className="quiet" disabled={disabled || !canRetryReview?.(command)}
              onClick={() => onSend(command)}>重新确认原审稿请求</button>}
            {dispatch && <button className="quiet" disabled={disabled && !copyWhenDisabled}
              onClick={() => onCopyInstruction(command.input.instruction)}>复制原指令</button>}
            {onDiscardPending &&
              <button className="quiet" disabled={disabled} onClick={() => onDiscardPending(command)}>
                {group.recoverable && !changedMutationTarget ? "丢弃待恢复记录" : "结束核对"}</button>}
            {!canRestoreCommand(command) && ((isExcerptCommand(command) && hasExcerptSource(command)) || isMaterialCommand(command)) &&
              <button className="quiet" disabled={disabled} onClick={() => onRestorePending(command)}>取回交接草稿</button>}
            {!canRestoreCommand(command) && isForkCommand(command) && hasForkSource(command) &&
              <button className="quiet" disabled={disabled} onClick={() => onRestorePending(command)}>取回分叉草稿</button>}
          </div>
      </div>;
    })}
    </Container>;
    return focusTarget ? <PendingNoticeGroup key={group.anchor} group={group} count={records.length} focusTarget={focusTarget}>
      {section}
    </PendingNoticeGroup> : section;
  });
}

const deliveryRecheckMs = 30_000;

// Below the new-task card: a few recent deliveries the user may want to build on.
// The overview's delivered section is ordered by delivery time on the server, so a
// task older than the sidebar's 50-task window still shows when it delivered last.
function RecentDeliveries({ poll, tasks, occupants, projectNames, taskLink, onNavigate }) {
  const [items, setItems] = useState(null);
  // Read again at once when a local delivery changes or a run leaves the queue (it may
  // belong to a task outside the sidebar's window); otherwise recheck while visible.
  const signature = [
    ...(tasks ?? []).filter(entry => entry.latestState === "succeeded").map(entry => `${entry.taskId}:${entry.latestFinishedAt ?? ""}`),
    ...(occupants ?? []).map(entry => entry.assignmentId),
  ].join(",");
  useEffect(() => poll(async (read, signal) => {
    try {
      const data = await read("/api/overview?section=delivered");
      if (!signal.aborted) setItems(data?.sections?.delivered?.items ?? []);
    } catch {
      // Keep the last list; the next check retries.
    }
    return deliveryRecheckMs;
  }), [poll, signature]);
  const delivered = (items ?? []).slice(0, 4);
  if (!delivered.length) return null;
  return <section className="new-task-recent" aria-label="最近交付">
    <h2>最近交付 <span className="muted">· 可接着做</span></h2>
    <ul>
      {delivered.map(entry => <li key={entry.taskId}>
        <a href={taskLink(entry.taskId)} onClick={event => onNavigate(event, entry.taskId)}>
          <span className="task-status-dot succeeded" aria-hidden="true" />
          <span className="new-task-recent-title">{taskDisplayTitle(entry)}</span>
          <small className="muted">{entry.projectName ?? projectNames.get(entry.projectId) ?? entry.projectId}</small>
        </a>
      </li>)}
    </ul>
  </section>;
}

export function WorkstationPage({ client, name, directory, loadDirectory, onSwitch, localEntry, reopenTarget, pushUrl, isActiveClient, getRouteVisit,
  importFiles, setImportFiles, updateAction, reloadWorkspace, launchNotice, pwaLaunchFeedback,
  visible, workstationContent, overviewActive, sidebarOpen, setSidebarOpen, onOpenOverview, onNewTask,
  commandMenuTrigger, newTaskLinkRef, historyButtonRef, setBlockedHistoryClient,
  newTaskHref, onNavigateWorkstation, onRouteChange, onWorkstationChange, onWorkstationUpdate, selectableWorkstations,
  newTaskSeed, onConsumeNewTaskSeed, searchMatch, overviewTasks, overviewReachability, overviewSnapshot, taskFilter, taskSearch, taskPins, onOpenOverviewArchive, onTaskLifecycleChange, historyQueue, lifecycleRevisions, taskLifecycleEvents, sidebarLifecycle }) {
  const { Assignment, ContextHistory, DispatchForm, MemoryCenter, MessageScroller } = workstationContent || {};
  const { workstation, api, pollWhileVisible, getBindingError, subscribeBinding, isLoginError,
    pendingCommands, findPending, savePending, removePending, hasStoredPending, affectsStorageEvent, receiptCheckKey, signalRetryResult,
    updatePendingRecovery, markContextRecovery, clearContextRecovery, markReceiptMissing,
    drafts, draftJournal, dispatchDraftJournal, draftRestoreGenerations, imageDraftIds, beginWrite, getWriting, subscribeWriting, subscribe,
    getUploadingImage, setUploadingImage, subscribeUpload } = client;
  const { homePath, taskLink, toolsLink, memoryLink, newTaskLink } = workstation;
  const workstationKey = workstation.storageKey("");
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
  const [memoryPage, setMemoryPage] = useState(memoryFromLocation);
  const currentTaskId = useRef(taskId);
  const [bootstrapSnapshot, setBootstrap] = useState(null);
  const [loadedTask, setTask] = useState(null);
  const acceptedTitle = useRef(null);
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
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [projectManagerOpen, setProjectManagerOpen] = useState(false);
  const [pending, setPending] = useState(pendingCommands);
  const [checkingReceiptKey, setCheckingReceiptKey] = useState(null);
  const [receiptWake, wakeReceiptCheck] = useState(0);
  const automaticReceiptChecks = useRef(new Map());
  const receiptTarget = useRef(null);
  const refreshAfterAutomaticReceipts = useRef(false);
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
  const overviewAccessLost = overviewReachability === "access-lost";
  const accessLost = connectionBlocked || (overviewActive && overviewAccessLost) ||
    Boolean(connectionError && isWorkstationAccessLost(connectionError));
  useLayoutEffect(() => {
    setBlockedHistoryClient(accessLost ? client : null);
  }, [accessLost, client, setBlockedHistoryClient]);
  const bootstrap = accessLost ? null : bootstrapSnapshot;
  const bootstrapReady = bootstrap !== null;
  const reviewPreferences = useRef(new Map());
  const [, refreshReviewPreferences] = useState(0);
  const reviewPreferencePrefix = workstation.storageKey("review.preference.");
  useEffect(() => {
    function syncPreferences(event) {
      if (event.key === null) reviewPreferences.current.clear();
      else if (event.key.startsWith(reviewPreferencePrefix)) reviewPreferences.current.delete(event.key);
      else return;
      refreshReviewPreferences(value => value + 1);
    }
    window.addEventListener("storage", syncPreferences);
    return () => window.removeEventListener("storage", syncPreferences);
  }, [reviewPreferencePrefix]);
  function reviewPreferenceKey(projectId) {
    if (!bootstrap?.workstationUuid || !projectId) return;
    return reviewPreferencePrefix + JSON.stringify([bootstrap.workstationUuid, projectId]);
  }
  function getReviewPreference(projectId) {
    const key = reviewPreferenceKey(projectId);
    if (!key) return;
    if (reviewPreferences.current.has(key)) return reviewPreferences.current.get(key);
    let preference;
    try {
      const value = JSON.parse(localStorage.getItem(key));
      if (value && typeof value.toolId === "string" && value.toolId &&
          (value.modelId === undefined || typeof value.modelId === "string") &&
          (value.reasoningEffort === undefined || typeof value.reasoningEffort === "string")) preference = value;
    } catch {
      // The current tab can still use the choice when browser storage is unavailable.
    }
    reviewPreferences.current.set(key, preference);
    return preference;
  }
  function onReviewPreference(projectId, value) {
    const key = reviewPreferenceKey(projectId);
    if (!key) return;
    reviewPreferences.current.set(key, value);
    refreshReviewPreferences(revision => revision + 1);
    try {
      if (value) localStorage.setItem(key, JSON.stringify(value));
      else localStorage.removeItem(key);
    } catch {
      // The current tab still has the choice.
    }
  }
  const pinnedSummaries = usePinnedTaskSummaries({
    targets: visible && bootstrap ? [{
      key: workstationKey, uuid: bootstrap.workstationUuid, read: client.readSidebarTasks,
      snapshot: bootstrap, recentTasks: bootstrap.tasks, lifecycleEvent: taskLifecycleEvents.get(bootstrap.workstationUuid),
      paused: Boolean(connectionError),
    }] : [],
    taskPins,
    lifecycle: sidebarLifecycle,
  }).get(workstationKey);
  const [reload, setReload] = useState(0);
  const [queueReload, setQueueReload] = useState(0);
  const [queueOpen, setQueueOpen] = useState(false);
  const [overviewQueueReady, setOverviewQueueReady] = useState(false);
  // The overview follows the queue only while it is on screen: a collapsed sidebar or a closed drawer hides it.
  const sidebarVisible = useSidebarVisible(sidebarOpen);
  const followOverviewQueue = overviewActive && queueOpen && sidebarVisible && !overviewAccessLost;
  const wakeTaskPoll = useRef(null);
  const taskDetailRevision = useRef(0);
  const previousResumeAvailability = useRef(null);
  const taskHeading = useRef(null);
  const composerInput = useRef(null);
  const focusTaskComposer = useRef(false);
  const focusNewTask = useRef(visible && !taskId && !toolsPage && !memoryPage && !historyOpen);
  const [focusRevision, refreshNewTaskFocus] = useState(0);
  const sidebarToggle = useRef(null);
  const workspaceScroll = useRef(null);
  const readingAnchor = useRef(null);
  const selectionStore = useResultSelection(workspaceScroll, taskId);
  const { selectionFor, clearSelection } = selectionStore;
  const scrolledTaskId = useRef(null);
  const pendingAnchor = useRef(null);
  const task = !accessLost && loadedTask?.data.taskId === taskId ? loadedTask.data : null;
  const taskReviewPreference = getReviewPreference(task?.projectId);
  const taskArchived = task?.lifecycle === "archived";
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
    return !item.review && item.state === "succeeded" && item.sessionId && item.canResume === true &&
      availableResumeTools.has(item.toolId);
  }
  const pinnedSource = automatic && (taskRecovery ? taskRecovery.source : transientSource?.source);
  const resumableSessionIndex = !taskArchived && project && !project.archived && !project.directoryUnavailable
    ? task.assignments.findLastIndex(canResumeAutomatically) : -1;
  const latestSessionIndex = automatic ? resumableSessionIndex : -1;
  const latestSession = latestSessionIndex >= 0 ? task.assignments[latestSessionIndex] : undefined;
  const autoSession = latestSession && pinnedSource
    ? task.assignments.find(item => item.assignmentId === pinnedSource.assignmentId && canResumeAutomatically(item)) : latestSession;
  const recentChanged = pinnedSource && latestSession &&
    (autoSession?.toolId !== latestSession.toolId || autoSession?.sessionId !== latestSession.sessionId);
  const waitingForRecent = automatic && task?.assignments.findLast((item, index) =>
    index > latestSessionIndex && !item.review && activeStates.has(item.state) && (!autoSession || item.sessionTargetUnconfirmed ||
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

  function selectTask(id, showTools = false, showMemory = false) {
    setToolsPage(showTools);
    setMemoryPage(showMemory);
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
    setArchiveOpen(false);
    setProjectManagerOpen(false);
  }, [feedbackStore]);

  const clearMissingTask = useCallback((id, message) => {
    if (currentTaskId.current !== id) return;
    setTask(null);
    setHistoryBodies(current => current.size ? new Map() : current);
    setHistoryRequests(current => current.size ? new Set() : current);
    setEvidenceAssignment(null);
    pendingFeedback.current = null;
    feedbackStore.publish(new Map(), true);
    setTaskError({ taskId: id, message, missing: true });
  }, [feedbackStore]);
  useEffect(() => subscribe("task-lifecycle", event => {
    if (event.detail.lifecycle === "deleted") clearMissingTask(event.detail.taskId, "找不到任务");
    setReload(value => value + 1);
  }), [subscribe, clearMissingTask]);

  useEffect(() => {
    if (accessLost) clearWorkstationReads();
  }, [accessLost, clearWorkstationReads]);

  useEffect(() => {
    setOverviewQueueReady(false);
    if (connectionBlocked || (overviewActive && overviewAccessLost)) return;
    return pollWhileVisible(async (read, signal) => {
      try {
        const order = nextSidebarRequest();
        const data = await read("/api/bootstrap");
        if (signal.aborted) return;
        client.taskStatuses.observe(data.queue?.snapshotAt);
        setBootstrap({ ...data, tasks: stampSidebarTasks(data.tasks ?? [], order) });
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
      const savedTitle = acceptedTitle.current;
      if (savedTitle?.taskId === data.taskId) {
        if (data.taskRevision < savedTitle.taskRevision) return;
        acceptedTitle.current = null;
      }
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
      const detailRevision = taskDetailRevision.current;
      const superseded = () => signal.aborted || currentTaskId.current !== taskId || detailRevision !== taskDetailRevision.current;
      try {
        if (version === undefined || detailRevision !== readDetailRevision) {
          const data = await readDetail(read);
          if (superseded() || document.hidden) return 2500;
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
        if (superseded() || document.hidden) return 2500;
        let next = streaming ? feedback : reconcileTaskDispatchFeedback(feedback, taskId, status.liveAssignments);
        if (status.version !== version || status.resumeRevision !== resumeRevision) {
          const data = await readDetail(read);
          if (superseded() || document.hidden) return 2500;
          next = keepRunning(streaming ? feedback : next, data.assignments);
          // Publish the snapshot after the new persisted cards commit, so a terminal result
          // replaces the preview without briefly clearing the active card's body.
          publishDetail(data, next);
          version = data.version;
          resumeRevision = data.resumeRevision;
          active = data.assignments.some(pollFast);
        } else {
          publishFeedback(next);
          const nextAlerts = status.accountAlerts && typeof status.accountAlerts === "object" &&
            Object.keys(status.accountAlerts).length ? status.accountAlerts : undefined;
          const serialized = JSON.stringify(nextAlerts ?? {});
          setTask(current => {
            if (current?.data?.taskId !== taskId) return current;
            if (JSON.stringify(current.data.accountAlerts ?? {}) === serialized) return current;
            return { ...current, data: { ...current.data, accountAlerts: nextAlerts } };
          });
        }
        feedback = next;
        setTaskError(null);
        return streaming ? 12000 : next.size ? 1000 : active ? 2500 : 12000;
      } catch (error) {
        if (superseded()) return;
        if ([...feedback.values()].some(entry => !entry.stale)) {
          feedback = new Map([...feedback].map(([id, entry]) => [id, entry.stale ? entry : { ...entry, stale: true }]));
          publishFeedback(feedback);
        }
        if (isWorkstationAccessLost(error)) {
          clearWorkstationReads();
          if (isLoginError(error)) setNeedsLogin(true);
          else setConnectionError(error);
        } else if (error.status === 404 && error.fromApi && error.errorCode === "TASK_NOT_FOUND") {
          clearMissingTask(taskId, error.message);
          streamController?.abort();
          clearTimeout(streamRetryTimer);
          streamUnavailable = true;
          return;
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
  }, [taskId, reload, forkRefreshRequest, bootstrapReady, connectionBlocked, clearMissingTask, clearWorkstationReads, feedbackStore, visible,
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
    if (visible && !taskId && !toolsPage && !memoryPage && focusNewTask.current && focusNewTaskControl()) {
      focusNewTask.current = false;
    }
  }, [taskId, bootstrap, toolsPage, memoryPage, visible, selectedAnchor, focusRevision, pending, workstationContent]);

  useEffect(() => {
    const sync = () => setPending(pendingCommands());
    const stopSync = subscribe("pending", sync);
    sync();
    const syncStorage = event => {
      if (!affectsStorageEvent(event)) return;
      if (event.key === null) {
        automaticReceiptChecks.current.clear();
        receiptTarget.current = null;
      } else {
        const key = receiptCheckKey(event);
        if (key) automaticReceiptChecks.current.delete(key);
      }
      sync();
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
      const showMemory = memoryFromLocation();
      const searchHistory = historyFromLocation();
      setHistoryOpen(searchHistory);
      setArchiveOpen(false);
      setProjectManagerOpen(false);
      selectTask(id, showTools, showMemory);
      if ((event.type === "windrose-launch" || event.type === "windrose-route") && !id && !showTools && !showMemory && !searchHistory &&
        workspaceView() === "workstation") {
        focusNewTaskAfterRoute();
      }
      const anchor = activeAnchor();
      setSelectedAnchor(anchor);
      setSelectedApproval(approvalFromLocation());
      if (id && anchor) revealAnchor(id, anchor);
    };
    window.addEventListener("storage", syncStorage);
    window.addEventListener("pageshow", restore);
    window.addEventListener("popstate", routeChanged);
    window.addEventListener("hashchange", routeChanged);
    window.addEventListener("windrose-route", routeChanged);
    window.addEventListener("windrose-launch", routeChanged);
    return () => {
      stopSync();
      window.removeEventListener("storage", syncStorage);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("popstate", routeChanged);
      window.removeEventListener("hashchange", routeChanged);
      window.removeEventListener("windrose-route", routeChanged);
      window.removeEventListener("windrose-launch", routeChanged);
    };
  }, []);

  useLayoutEffect(() => subscribe("draft-cleared", ({ detail: key }) => {
    const input = composerInput.current;
    if (input?.element?.dataset.draftKey === key) input.write({ instruction: "" });
    showDispatchRecoveries(client.dispatchRecoveries);
    showTransientSource(client.dispatchSources.get(currentTaskId.current));
  }), [client]);

  function dispatchOrigin() {
    const draftKey = composerInput.current?.element?.dataset.draftKey;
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

  async function restoreDraft(command, key, { source = null } = {}) {
    const { instruction, instructionParts, fileReferenceBinding } = command.input;
    const content = { instruction, instructionParts, fileReferenceBinding };
    const existing = drafts.current.get(key);
    const sameImage = existing?.image && command.draft?.imageDraftId &&
      imageDraftIds.get(existing.image.file) === command.draft.imageDraftId;
    const previous = dispatchRecoveries.get(key);
    const editor = composerInput.current?.element;
    const activeForm = editor?.dataset.draftKey === key ? editor.closest("form") : null;
    const previousSource = previous ? previous.source : activeForm ? dispatchSource : null;
    const previousSession = previous?.sessionId || activeForm?.elements.namedItem("sessionId")?.value;
    const replacesSource = previousSource && !sameDispatchSource(previousSource, source);
    if ((existing?.instruction && !sameDraftInstruction(existing, content) || existing?.image && !sameImage ||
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
    const downgraded = command.contextRecovery === "downgraded";
    const referenceDowngraded = command.contextRecovery === "references-downgraded";
    const contextReview = pendingContextReview(command);
    const stagedDrafts = new Map(existing ? [[key, existing]] : []);
    const restored = setDraft(stagedDrafts, key, { ...content,
      ...(!sameImage ? { image: undefined } : {}),
      ...(contextReview ? { contextReview } : {}),
    });
    if (downgraded || referenceDowngraded) {
      // Replace the saved version of the pending command before removing its recovery record.
      const previousRevision = command.draft?.key === key ? command.draft.persistentRevision : undefined;
      const draftStillCurrent = () => drafts.current.get(key)?.revision === existing?.revision;
      async function save(journal, structured = false) {
        let dispatch = structured && (!previousRevision || existing?.revision === previousRevision) ? restored.dispatch : undefined;
        if (previousRevision) {
          if (structured && !dispatch) {
            dispatch = (await journal.read(key)).find(item => item.revision === previousRevision)?.dispatch;
          }
          if (!draftStillCurrent()) return false;
          await journal.select(key, previousRevision);
        }
        if (!draftStillCurrent()) return false;
        if (structured) restored.dispatch = dispatch;
        await journal.record(key, restored.revision, instruction, dispatch, contextReview, restored);
        return true;
      }
      const writes = [];
      if (keepTextDrafts()) writes.push(save(draftJournal));
      if (keepDispatchDrafts()) writes.push(save(dispatchDraftJournal, true));
      try {
        const saved = await Promise.all(writes);
        if (!saved.every(Boolean) || !draftStillCurrent()) {
          setMessage("取回期间当前草稿已修改。原派发仍可取回。");
          return false;
        }
      }
      catch {
        setMessage("浏览器无法保存需重新确认的草稿。原派发仍可取回。");
        return false;
      }
    } else if (keepTextDrafts()) {
      void draftJournal.record(key, restored.revision, instruction, undefined, restored.contextReview, restored).catch(() => {});
    }
    // The editor's autosave must see the replacement only after its journal writes finish.
    if (stagedDrafts.has(key)) drafts.current.set(key, restored);
    else drafts.current.delete(key);
    const input = composerInput.current;
    if (input?.element?.dataset.draftKey === key) input.write(restored);
    if (command.key) removePending(command.key);
    return true;
  }

  async function recoverDispatch(command, id, projectId, source, {
    fromFailed = false, fromUnconfirmed = false, reselectMaterial = false, handoff = false, unconfirmedFork = false, origin,
  } = {}) {
    const key = JSON.stringify(id ? ["task", id] : ["project", projectId]);
    if (!await restoreDraft(command, key, { source }) || (origin && !originStillOpen(origin))) return;
    const switchingTask = currentTaskId.current !== id;
    navigate(id);
    if (isForkCommand(command) && source?.forkFromAssignmentId) {
      setForkRefreshRequest({ taskId: id, assignmentId: source.forkFromAssignmentId });
    }
    const sessionMode = isRecentCommand(command) ? "recent" : command.input.sessionId || command.input.reselectSession ? "existing" : "new";
    setDispatchRecoveries(current => new Map(current).set(key, {
      key: crypto.randomUUID(), input: command.input, source, toolId: command.input.toolId, handoff,
      ...(command.input.composerSettings && { modelTarget: modelRecoveryTarget({
        workstationUuid: command.workstationUuid ?? bootstrap?.workstationUuid,
        toolId: command.input.toolId, sessionMode, sessionId: command.input.sessionId ?? command.targetSessionId, source,
      }) }),
      requireImage: Boolean(command.input.imageId || command.hadImage),
      legacyContextDispatch: command.contextRecovery === "downgraded",
      ...(command.contextRecovery === "downgraded" ? { legacyWorkstationUuid: bootstrap?.workstationUuid ?? null } : {}),
      requiresContextReview: referenceRecoveryNeedsContextReview(command) ||
        ["preview-stale", "identity-changed"].includes(command.contextRecovery),
      sessionMode, sessionId: "",
    }));
    if (!id) setRecoveryProject({ id: projectId });
    if (switchingTask) focusTaskComposer.current = true;
    else focusComposer();
    setMessage(unconfirmedFork ? "已取回分叉草稿。原派发的受理状态仍未确认。"
      : fromUnconfirmed ? `已取回派发草稿。旧执行可能仍在修改原项目。${reselectMaterial ? "原交接材料需重新选择。" : ""}`
      : fromFailed ? "已取回失败派发。原派发可能已产生文件或其他副作用，请检查后再提交。"
      : "已取回派发草稿。请核对来源、工具和截图后再提交。", { tone: unconfirmedFork ? "error" : "status" });
  }

  function restoreFailedDispatch(item, mode) {
    const fromUnconfirmed = item.state === "needs_check";
    if (!task || (!canRecoverAssignment(item) && (!fromUnconfirmed || item.review || mode)) || busy) return;
    if (!projects.some(project => project.id === task.projectId)) {
      setMessage("原项目已不可用。可复制本轮指令。");
      return;
    }
    const originalSource = item.sourceResultId ? { resultId: item.sourceResultId, range: item.sourceRange,
      ...(item.sourceRange === undefined ? { unknownRange: true } : {}) }
      : !fromUnconfirmed && item.resumeFromAssignmentId ? { assignmentId: item.resumeFromAssignmentId } : null;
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
    const reuseMaterial = item.hasMaterial && source?.resultId === item.sourceResultId &&
      (!fromUnconfirmed || bootstrap?.capabilities?.assignmentRecovery === true);
    const { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings } = item;
    void recoverDispatch({ input: { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings,
      ...(reuseMaterial ? { material: { reuseFromAssignmentId: item.assignmentId } } : {}),
      reselectSession: !mode && !fromUnconfirmed && item.resumed && !item.resumeFromAssignmentId },
      targetSessionId: mode || fromUnconfirmed ? undefined : item.targetSessionId, hadImage: Boolean(item.image) },
    task.taskId, task.projectId, source, { fromFailed: true, fromUnconfirmed, reselectMaterial: item.hasMaterial && !reuseMaterial, handoff });
  }

  async function restorePendingDispatch(command) {
    const targetInstanceId = command.instanceId ?? null;
    if (getBindingError() || !workstation.matchesTarget(command)) return;
    const id = dispatchPath(command) === "/api/tasks" ? null : decodeURIComponent(command.path.split("/")[3]);
    const { sourceResultId, sourceRange, resumeFromAssignmentId, forkFromAssignmentId } = command.input;
    const origin = dispatchOrigin();
    const finishWrite = beginWrite();
    if (!finishWrite) return;
    setBusy(true);
    try {
      const anchorId = sourceResultId ? `result-${sourceResultId}` : resumeFromAssignmentId ? `assignment-${resumeFromAssignmentId}` : undefined;
      const original = id ? await api(taskDetailPath(id, bootstrap?.taskDetailCompact === true, anchorId), undefined, targetInstanceId) : null;
      if (!originStillOpen(origin)) return;
      if (original?.lifecycle === "archived") {
        setMessage("原任务已归档。恢复任务后可取回派发草稿，也可复制原指令。");
        return;
      }
      if (original?.lifecycle === "active" && id === currentTaskId.current) {
        setTask({ data: original, forkRefreshRequest });
        invalidateTaskDetail();
      }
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
      const contextChanged = command.contextRecovery === "downgraded" || command.contextRecovery === "identity-changed";
      if (contextChanged && !window.confirm(command.contextRecovery === "downgraded"
        ? "取回草稿后，可在不带上下文的情况下重新确认发送。继续取回？"
        : "当前工作机身份已变化。取回后请重新确认项目、文件引用、会话和上下文。继续取回？")) return;
      const input = { ...command.input };
      if (contextChanged) delete input.context;
      else if (input.context) {
        const { previewDigest, ...options } = input.context;
        input.context = options;
      }
      if (command.materialTextMissing) input.material = { ...input.material, requiresText: true };
      await recoverDispatch({ ...command, input }, id, projectId, source, { origin, unconfirmedFork: unconfirmed && isForkCommand(command) });
    } catch (error) {
      setMessage(error.status === 404 && error.fromApi ? "原任务已不可用。可复制原指令后重新选择。" : error.message);
    } finally {
      setBusy(false);
      finishWrite();
    }
  }

  function discardPendingRecovery(command) {
    const dispatch = isDispatchCommand(command);
    if (!window.confirm(!dispatch ? "原请求可能已受理。确认结束本地核对？"
      : canRestoreCommand(command) ? "丢弃此待恢复的派发记录？"
      : "原派发可能已受理或执行。结束核对只移除本地记录，不会撤销原派发。继续吗？")) return;
    removePending(command.key);
  }

  function setMessage(text, { pendingKey, tone = "error", preferences } = {}) {
    setDispatchNotice(text ? { text, pendingKey, tone, preferences } : null);
  }

  function reportPreferenceFailure(text, toolId, projectId, origin) {
    if (toolsPage && originStillOpen(origin)) setMessage(text, { preferences: { toolId: decodeURIComponent(toolId), projectId } });
    else if (originStillOpen(origin)) setMessage(text);
    else notifyError(`保存工具默认设置失败。${text}`);
  }

  async function copyText(text, message = "已复制原指令。", report) {
    const attempt = ++latestCopyAttempt;
    const origin = dispatchOrigin();
    if (report) report("");
    else dismissToast(clipboardSuccess);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      if (attempt === latestCopyAttempt) notifyError(clipboardFailure);
      return;
    }
    if (attempt !== latestCopyAttempt) return;
    dismissToast(clipboardFailure);
    if (!originStillOpen(origin)) return;
    if (report) report(message);
    else notifyStatus(message, clipboardSuccess);
  }

  function readReceiptTarget(targetInstanceId) {
    if (!receiptTarget.current || receiptTarget.current.retryAt <= Date.now()) {
      const target = { request: api("/api/bootstrap", undefined, targetInstanceId), retryAt: Infinity };
      receiptTarget.current = target;
      void target.request.catch(error => {
        target.retryAt = Math.max(Date.now() + 3000, error.retryAfter ?? 0);
      });
    }
    return receiptTarget.current.request;
  }

  async function send(command, checkOnly = false, origin = dispatchOrigin(), { fresh = false, automatic = false } = {}) {
    const targetInstanceId = command.instanceId ?? null;
    if (getBindingError() || !workstation.matchesTarget(command)) return;
    const dispatch = isDispatchCommand(command);
    const checkingChangedMutation = checkOnly && command.contextRecovery === "identity-changed" && !dispatch;
    if ((canRestoreCommand(command) && !checkingChangedMutation && command.contextRecovery !== "review-action-downgraded") ||
        (command.imageRecovery && !checkOnly)) return;
    const titleChange = taskTitlePath.exec(command.path);
    const finishWrite = fresh || automatic || titleChange ? null : beginWrite();
    if (!fresh && !automatic && !titleChange && !finishWrite) return;
    const writeEpoch = client.getWriteEpoch();
    const attempt = automatic && automaticReceiptChecks.current.get(command.key);
    const sharedAtStart = automatic && hasStoredPending(command.key);
    function superseded() {
      return automatic && (writeEpoch !== client.getWriteEpoch() ||
        automaticReceiptChecks.current.get(command.key) !== attempt ||
        (sharedAtStart && !hasStoredPending(command.key)) ||
        !canCheckPendingReceipt(findPending(command.key)));
    }
    const cancellation = cancellationPath.test(command.path);
    const lifecycle = taskLifecyclePath.exec(command.path);
    const structuredDispatch = dispatch && Boolean(command.input?.instructionParts);
    const contextCommand = isContextCommand(command);
    const reviewAction = reviewMutation(command.path);
    const excerpt = isExcerptCommand(command);
    const fork = isForkCommand(command);
    const recent = isRecentCommand(command);
    const preferences = preferencesPath.exec(command.path);
    const boundUuid = command.workstationUuid;
    const legacyWorkstationCommand = !boundUuid && (preferences || cancellation);
    let legacyTargetUnverified = false;
    let mutationError;
    const oldStop = cancellation && command.label === "停止旧执行";
    const confirmation = cancellation && command.path.endsWith("/confirm-stopped");
    const report = cancellation && !oldStop && !confirmation ? setCancelMessage : text => {
      if (lifecycle) {
        if (!automatic) notifyError(text);
        return;
      }
      if (fresh && (reviewAction || titleChange) && originStillOpen(origin)) mutationError = { message: text };
      else setMessage(text, { pendingKey: recent || automatic ? command.key : undefined });
    };
    let checkingReceipt = automatic || checkOnly || command.materialTextMissing;
    let foundOriginalReceipt = false;
    let recentRouteMissing = false;
    let contextRouteMissing = false;
    let reviewRouteMissing = false;
    let contextIdentityUnknown = false;
    let referencesUnavailable = false;
    let confirmedTarget = false;
    let verifiedReceiptMissing = false;
    let replayed = false;
    const composerDispatch = dispatch && command.input?.composerSettings === true;
    let composerSettingsUnavailable = false;
    const waitingForImage = fresh && command.input?.imageId ? {
      url: origin.url, visit: origin.visit, message: "截图已上传，正在等待派发受理…",
    } : null;
    if (!automatic && !titleChange) {
      setBusy(true);
      setAcceptance(waitingForImage);
      setMessage("");
      setCancelMessage("");
    }
    try {
      let receipt;
      const receiptPath = `/api/commands/${encodeURIComponent(command.key)}`;
      const workstationHeader = boundUuid ? { [expectedWorkstationHeader]: boundUuid } : undefined;
      async function lookupReceipt() {
        const options = { headers: workstationHeader };
        try {
          return await api(boundWorkstationPath(receiptPath, boundUuid), options, targetInstanceId);
        } catch (error) {
          verifiedReceiptMissing = Boolean(boundUuid && error.fromApi && error.status === 404 &&
            error.errorCode === "COMMAND_RECEIPT_MISSING");
          if (!boundUuid || error.status !== 404 || error.errorCode === "COMMAND_RECEIPT_MISSING") throw error;
          // An old service can return an existing receipt without understanding the bound route.
          return api(receiptPath, options, targetInstanceId);
        }
      }
      if (!fresh && (dispatch || reviewAction || boundUuid || (!automatic && legacyWorkstationCommand))) {
        const target = automatic ? await readReceiptTarget(targetInstanceId) : await api("/api/bootstrap", undefined, targetInstanceId);
        if (superseded()) return "automatic-stale";
        confirmedTarget = Boolean(boundUuid && boundUuid === target.workstationUuid);
        const originalIdentityUnknown = !boundUuid && Boolean(target.workstationUuid);
        legacyTargetUnverified = Boolean(originalIdentityUnknown && legacyWorkstationCommand);
        reviewRouteMissing = reviewAction && target.capabilities?.independentReview !== true;
        const replay = originalIdentityUnknown ? "receipt-only" :
          reviewRouteMissing && (!target.workstationUuid || target.workstationUuid === boundUuid) ? "receipt-only" :
          contextCommand ? contextReplay(command, target) :
          !boundUuid || boundUuid === target.workstationUuid ? "original" :
          target.workstationUuid ? "identity-changed" : "receipt-only";
        if (replay === "identity-changed") {
          markContextRecovery(command, "identity-changed");
          setQueueReload(value => value + 1);
          report(dispatch ? "工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。"
            : "工作机身份已变化。原请求已保留，可恢复原连接后核对。");
          return mutationError;
        }
        if (replay === "receipt-only") {
          contextRouteMissing = contextCommand || (dispatch && boundUuid === null);
          contextIdentityUnknown = (dispatch || reviewAction) && (originalIdentityUnknown ||
            (boundUuid !== null && (!contextCommand || (!boundUuid && contextCapability(target)))));
          checkingReceipt = true;
        }
        if (composerDispatch && target.capabilities?.composerSettings !== true) {
          composerSettingsUnavailable = true;
          checkingReceipt = true;
        }
        if (structuredDispatch && target.capabilities?.projectFileReferences !== true) {
          referencesUnavailable = true;
          checkingReceipt = true;
        }
      }
      if (!fresh && !checkingReceipt && (dispatch || reviewAction || boundUuid)) {
        try {
          receipt = await lookupReceipt();
          foundOriginalReceipt = true;
        } catch (error) {
          if (error.status !== 404 || error.errorCode !== "COMMAND_RECEIPT_MISSING") throw error;
        }
      }
      if (!receipt && !checkingReceipt) {
        replayed = !fresh;
        automaticReceiptChecks.current.delete(command.key);
        if (replayed) receiptTarget.current = null;
        if (command.contextRecovery === "review-action-downgraded") {
          // The POST can commit even if the browser loses its response.
          clearContextRecovery(command);
        }
        try {
          const writePath = dispatch || reviewAction || lifecycle || titleChange ? boundWorkstationPath(command.path, boundUuid) : command.path;
          receipt = await api(writePath, {
            method: "POST",
            headers: { "Content-Type": composerDispatch ? composerSettingsMediaType
              : structuredDispatch ? instructionPartsMediaType : "application/json",
              "Idempotency-Key": command.key, ...workstationHeader },
            body: JSON.stringify(command.input),
          }, targetInstanceId);
        } catch (error) {
          if (error.fromApi && error.errorCode === "TASK_NOT_FOUND") throw error;
          if (composerDispatch && error.status === 415) {
            composerSettingsUnavailable = true;
          } else if (structuredDispatch && error.status === 415) {
            referencesUnavailable = true;
          } else {
            const routeMissing = error.status === 404 && error.errorCode !== "DISPATCH_REJECTED";
            recentRouteMissing = recent && routeMissing && error.fromApi;
            reviewRouteMissing = reviewAction && routeMissing && (!error.fromApi || error.message === "Not Found");
            contextRouteMissing = contextCommand && routeMissing;
            if (!reviewRouteMissing) {
              if (routeMissing && boundUuid && !contextCommand) {
                const target = await api("/api/bootstrap", undefined, targetInstanceId);
                if (target.workstationUuid && target.workstationUuid !== boundUuid) {
                  markContextRecovery(command, "identity-changed");
                  setQueueReload(value => value + 1);
                  report("工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。");
                  return;
                }
                contextRouteMissing = !target.workstationUuid;
              }
              if (!contextRouteMissing && (fresh || !(excerpt || fork || recent) || error.status !== 404 || !error.fromApi ||
                error.errorCode === "DISPATCH_REJECTED")) throw error;
            }
          }
          // A downgraded workstation can still return a receipt for an earlier submission.
          checkingReceipt = true;
        }
      }
      if (checkingReceipt) {
        receipt = await lookupReceipt();
        if (superseded()) return "automatic-stale";
        foundOriginalReceipt = true;
      }
      if (preferences) {
        if (!receipt.preferences || typeof receipt.preferences !== "object") throw new Error("回执缺少工具默认设置");
        removePending(command.key);
        client.modelCatalogs.clear();
        if (automatic) refreshAfterAutomaticReceipts.current = true;
        else setReload(value => value + 1);
        if (originStillOpen(origin)) setMessage("已保存工具默认设置。", { tone: "status" });
        return;
      }
      if (typeof receipt.taskId !== "string") throw new Error("回执缺少任务标识");
      if (titleChange) {
        if (receipt.taskId !== decodeURIComponent(titleChange[1]) || receipt.title !== command.input.title ||
            !Number.isSafeInteger(receipt.taskRevision) || receipt.taskRevision < 0 ||
            typeof receipt.version !== "string" || !/^[a-f0-9]{64}$/.test(receipt.version)) throw new Error("无法确认任务标题回执");
        removePending(command.key);
        const previousTitle = acceptedTitle.current;
        if (currentTaskId.current === receipt.taskId &&
            !(previousTitle?.taskId === receipt.taskId && previousTitle.taskRevision > receipt.taskRevision)) {
          acceptedTitle.current = receipt;
        }
        setTask(current => {
          const data = current?.data;
          if (data?.taskId !== receipt.taskId || data.taskRevision > receipt.taskRevision) return current;
          const titleOnlyChange = data.title !== receipt.title && data.taskRevision + 1 === receipt.taskRevision;
          return { ...current, data: { ...data, title: receipt.title, taskRevision: receipt.taskRevision,
            version: titleOnlyChange || data.taskRevision === receipt.taskRevision ? receipt.version : data.version } };
        });
        if (automatic) refreshAfterAutomaticReceipts.current = true;
        else {
          setReload(value => value + 1);
          wakeTaskPoll.current?.();
          onWorkstationUpdate();
        }
        return receipt;
      }
      if (lifecycle) {
        validateTaskLifecycleReceipt(command, receipt);
        removePending(command.key);
        if (receipt.lifecycle === "deleted") clearMissingTask(receipt.taskId, "找不到任务");
        onTaskLifecycleChange(command.workstationUuid, receipt);
        if (automatic) refreshAfterAutomaticReceipts.current = true;
        else setReload(value => value + 1);
        return;
      }
      if (cancellation) {
        removePending(command.key);
        if (automatic) refreshAfterAutomaticReceipts.current = true;
        else refreshAfterCancel(receipt.taskId);
        if (originStillOpen(origin)) {
          if (confirmation) setMessage("已记录本机核对结果，原会话已释放。", { tone: "status" });
          else if (oldStop) setMessage("已请求停止旧执行。", { tone: "status" });
          else report(command.path.endsWith("/stop") ? "已请求停止执行。" : "已取消排队派发。");
        }
        return;
      }
      if (reviewAction) {
        removePending(command.key);
        if (automatic) refreshAfterAutomaticReceipts.current = true;
        else {
          setReload(value => value + 1);
          wakeTaskPoll.current?.();
          onWorkstationUpdate();
        }
        return originStillOpen(origin) ? "settled" : undefined;
      }
      const stillAtOrigin = originStillOpen(origin);
      const currentDraftKey = composerInput.current?.element?.dataset.draftKey;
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
        const choiceKey = dispatchPath(command) === "/api/tasks" ? null : receipt.taskId;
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
        if (!automatic && sameDraft && origin.taskId !== receipt.taskId) navigate(receipt.taskId);
        if (dispatch && (foundOriginalReceipt || command.input?.imageId || !sameDraft)) {
          setAcceptance({ taskId: receipt.taskId, url: documentUrl(), visit: getRouteVisit(),
            message: foundOriginalReceipt ? "已查到原回执，工作机已受理。"
              : command.input?.imageId ? "带图派发已受理。" : "工作机已受理派发。" });
        }
      }
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else {
        setReload(value => value + 1);
        onWorkstationUpdate();
      }
    } catch (error) {
      if (superseded()) return "automatic-stale";
      if (error.errorCode === "TARGET_BINDING_CHANGED") {
        report("原请求已保留，可在恢复原连接后核对。");
      } else if (command.workstationUuid && error.errorCode === "WORKSTATION_IDENTITY_CHANGED") {
        if (automatic) receiptTarget.current = null;
        markContextRecovery(command, "identity-changed");
        setQueueReload(value => value + 1);
        report(dispatch ? "工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。"
          : "工作机身份已变化。原请求已保留，可恢复原连接后核对。");
      } else if (isLoginError(error)) {
        setNeedsLogin(true);
        report(workstation.targetBinding ? "请求已暂存。更新本机连接配置后可核对。" : "请求已暂存。重新登录后可核对。");
      } else if (!checkingReceipt && error.fromApi && contextCommand &&
        ["CONTEXT_PREVIEW_STALE", "CONTEXT_PIN_INVALID"].includes(error.errorCode)) {
        if (fresh && command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
          removePending(command.key);
          if (originStillOpen(origin)) setMessage(error.message);
          return "context-stale";
        }
        markContextRecovery(command, "preview-stale");
        report("上下文预览已变化。可取回草稿并重新预览。");
      } else if (!checkingReceipt && error.fromApi && error.errorCode === "SESSION_SETTINGS_CHANGED") {
        if (fresh && command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
          removePending(command.key);
          if (originStillOpen(origin)) setMessage(error.message);
        } else {
          updatePendingRecovery(command, "rejected");
          report(`${error.message}。工作机未受理，可取回原派发草稿。`);
        }
      } else if (!checkingReceipt && dispatch && error.errorCode === "FILE_REFERENCE_BINDING_CHANGED") {
        updatePendingRecovery(command, "rejected");
        report(`${error.message}。请取回草稿并重新选择项目文件。`);
      } else if (!checkingReceipt && dispatch && error.fromApi && error.status === 409 && error.errorCode === "TASK_ARCHIVED") {
        updatePendingRecovery(command, "rejected");
        if (currentTaskId.current && dispatchPath(command).startsWith(`/api/tasks/${encodeURIComponent(currentTaskId.current)}/`)) {
          invalidateTaskDetail();
        }
        report(`${error.message}。工作机未受理，恢复任务后可取回派发草稿。`);
      } else if (!checkingReceipt && dispatch && error.fromApi && error.status === 404 && error.errorCode === "TASK_NOT_FOUND") {
        updatePendingRecovery(command, "rejected");
        if (currentTaskId.current && dispatchPath(command).startsWith(`/api/tasks/${encodeURIComponent(currentTaskId.current)}/`)) {
          clearMissingTask(currentTaskId.current, error.message);
        }
        report(`${error.message}。工作机未受理，可复制原指令。`);
      } else if (recent && !checkingReceipt && error.status === 503 && error.errorCode === "AUTO_RESUME_UNVERIFIED") {
        report("暂时无法确认会话恢复能力。原请求仍待核对，可稍后重试。");
      } else if (recent && !checkingReceipt && [400, 404, 409, 422].includes(error.status)) {
        // Another tab may already have submitted this same key.
        const staleRecent = error.fromApi && error.status === 409 && error.errorCode === "AUTO_RESUME_STALE";
        if ((staleRecent || recentRouteMissing) &&
          dispatchPath(command) === `/api/tasks/${encodeURIComponent(currentTaskId.current)}/assignments/recent`) {
          invalidateTaskDetail();
        }
        const message = recentRouteMissing ? "当前工作机不支持自动续聊" : error.message;
        report(`${message}。原请求仍待核对。`);
      } else if (checkingReceipt && error.fromApi && error.status === 404 && error.errorCode === "COMMAND_RECEIPT_MISSING") {
        const missingOnOriginalTarget = verifiedReceiptMissing && confirmedTarget;
        if (automatic && missingOnOriginalTarget) {
          const current = findPending(command.key);
          if (current && blocksDispatch(current)) {
            markReceiptMissing(command.key);
            setDispatchNotice(notice => notice?.pendingKey === command.key ? null : notice);
          }
        }
        if (reviewAction && reviewRouteMissing) {
          markContextRecovery(command, "review-action-downgraded");
          setReload(value => value + 1);
          report("工作机当前不支持审稿或裁决，暂未查到原回执。可保留原请求，待恢复支持后重新确认。");
        } else if (contextIdentityUnknown) {
          markContextRecovery(command, "identity-changed");
          setQueueReload(value => value + 1);
          report("原请求没有可核对的工作机身份，可取回草稿后在当前工作机重新确认。");
        } else if (contextRouteMissing) {
          markContextRecovery(command, "downgraded");
          setReload(value => value + 1);
          setQueueReload(value => value + 1);
          report("工作机已降级且原请求未入库，请确认是否在不带上下文的情况下重新发送。");
        } else if (referencesUnavailable) {
          markContextRecovery(command, "references-downgraded");
          setReload(value => value + 1);
          report("工作机当前不支持结构化文件引用。可取回草稿，将引用转为路径文字后重新提交。");
        } else if (composerSettingsUnavailable) {
          updatePendingRecovery(command, "rejected");
          setReload(value => value + 1);
          report("工作机当前无法核对会话设置。原请求未入库，可取回草稿并重新提交。");
        } else if (command.materialTextMissing) {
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
        } else if (legacyTargetUnverified || (automatic && legacyWorkstationCommand)) {
          report("暂未查到旧请求回执，原工作机身份无法核实。原请求已保留。");
        } else if (!automatic || !missingOnOriginalTarget) {
          report("工作机暂未找到回执。可用同一请求重试。");
        }
        return automatic ? "receipt-missing" : mutationError;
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
        if ((lifecycle || titleChange) && [404, 409].includes(error.status)) setReload(value => value + 1);
        if (cancellation && error.status === 409) refreshAfterCancel(command.cancelTaskId);
        if (preferences) reportPreferenceFailure(error.message, preferences[1], command.input.projectId, origin);
        else report(error.message);
      } else {
        report(`${error.message}。请求已暂存，恢复连接后可核对。`);
        if (automatic && (error.status === undefined || error.status === 408 || error.status === 429 || error.status >= 500)) {
          return "receipt-retry";
        }
      }
      return mutationError;
    } finally {
      if (!automatic && !titleChange) setBusy(false);
      if (waitingForImage) setAcceptance(current => current === waitingForImage ? null : current);
      finishWrite?.();
      if (replayed) {
        try { signalRetryResult(command.key); } catch {}
      }
    }
  }

  const receiptCheckReady = visible && bootstrapReady && !accessLost && !connectionError;
  const checkPendingReceipt = useEffectEvent(() => {
    if (!receiptCheckReady || busy || getWriting() || checkingReceiptKey || document.hidden || !isCurrent()) return;
    const now = Date.now();
    const checks = automaticReceiptChecks.current;
    const awaiting = pending.filter(canCheckPendingReceipt);
    const ready = awaiting.filter(item => (checks.get(item.key)?.retryAt ?? Infinity) <= now || !checks.has(item.key));
    const command = ready.find(blocksDispatch) ?? ready[0];
    if (!command) {
      if (refreshAfterAutomaticReceipts.current) {
        refreshAfterAutomaticReceipts.current = false;
        setReload(value => value + 1);
        wakeTaskPoll.current?.();
        onWorkstationUpdate();
      }
      const next = Math.min(...awaiting.map(item => checks.get(item.key)?.retryAt ?? Infinity));
      if (Number.isFinite(next)) return next - now;
      receiptTarget.current = null;
      return;
    }
    const cooldown = client.getPollAfter() - now;
    if (cooldown > 0) return cooldown;
    const attempt = { retryAt: Infinity };
    const firstCheck = !checks.has(command.key);
    checks.set(command.key, attempt);
    setCheckingReceiptKey(command.key);
    void send(command, true, dispatchOrigin(), { automatic: true })
      .then(result => {
        if (checks.get(command.key) !== attempt) return;
        if (result === "automatic-stale") checks.delete(command.key);
        else if (firstCheck && (result === "receipt-retry" || (result === "receipt-missing" && !command.receiptMissing))) {
          attempt.retryAt = Date.now() + 3000;
        }
      })
      .catch(() => setMessage("浏览器无法保存回执核对状态。", { pendingKey: command.key }))
      .finally(() => {
        setCheckingReceiptKey(current => current === command.key ? null : current);
      });
  });

  useEffect(() => {
    if (!receiptCheckReady) {
      automaticReceiptChecks.current.clear();
      receiptTarget.current = null;
      return;
    }
    let timer;
    function check() {
      const delay = checkPendingReceipt();
      if (delay !== undefined) timer = setTimeout(check, delay);
    }
    check();
    return () => clearTimeout(timer);
  }, [receiptCheckReady, busy, pending, checkingReceiptKey, receiptWake]);

  useEffect(() => {
    function checkOnReturn() {
      if (document.hidden) return;
      automaticReceiptChecks.current.clear();
      receiptTarget.current = null;
      wakeReceiptCheck(count => count + 1);
    }
    document.addEventListener("visibilitychange", checkOnReturn);
    window.addEventListener("online", checkOnReturn);
    window.addEventListener("pageshow", checkOnReturn);
    return () => {
      document.removeEventListener("visibilitychange", checkOnReturn);
      window.removeEventListener("online", checkOnReturn);
      window.removeEventListener("pageshow", checkOnReturn);
    };
  }, []);

  function pendingDispatchCandidate(draftKey, path, input, image, dispatchIdentity, workstationUuid) {
    return { draftKey, path, input, workstationUuid, dispatchIdentity,
      hasImage: Boolean(image), imageDraftId: image && imageDraftIds.get(image.file) };
  }

  function pendingDispatchProblem(commands, candidate) {
    if (commands.some(command => matchesPendingDispatch(command, candidate, task?.assignments))) {
      return "原指令仍有待核对提交，请在卡片中重试原请求。";
    }
    if (commands.some(command => command.contextRecovery && matchesDispatchContent(command, candidate, task?.assignments))) {
      return "请先取回原上下文派发草稿，再重新确认发送。";
    }
    return "";
  }

  async function submit(path, input, label, snapshot, cancelTaskId) {
    const commands = pendingCommands();
    const titleChange = taskTitlePath.test(path);
    if (getBindingError() || (!titleChange && (busy || commands.some(blocksDispatch)))) return;
    const preferences = preferencesPath.exec(path);
    const reviewAction = reviewMutation(path);
    const lifecycle = taskLifecyclePath.test(path);
    if ((preferences || cancelTaskId || reviewAction || lifecycle || titleChange) && commands.some(command => !canRestoreCommand(command) &&
        command.path === path && (!preferences || command.input?.projectId === input.projectId))) {
      const message = "同一操作的原请求仍待核对，请在卡片中重试原请求。";
      if (reviewAction || titleChange) return { message };
      if (lifecycle) notifyError(message);
      else if (cancelTaskId) setCancelMessage(message);
      else reportPreferenceFailure(message, preferences[1], input.projectId, dispatchOrigin());
      return;
    }
    const dispatchCandidate = snapshot && pendingDispatchCandidate(snapshot.key, path, input, snapshot.image,
      snapshot.dispatchIdentity, snapshot.expectedWorkstationUuid);
    const pendingProblem = dispatchCandidate && pendingDispatchProblem(commands, dispatchCandidate);
    if (pendingProblem) {
      setMessage(pendingProblem);
      return;
    }
    const contextCommand = isContextCommand({ path, input });
    const structuredDispatch = Boolean(input.instructionParts);
    const expectedWorkstation = snapshot ? snapshot.expectedWorkstationUuid : bootstrap?.workstationUuid;
    if ((contextCommand || structuredDispatch || reviewAction || lifecycle || titleChange) && !expectedWorkstation) {
      if (reviewAction || titleChange) return { message: "暂时无法确认工作机身份，请稍后重试。" };
      if (lifecycle) notifyError("暂时无法确认工作机身份，请稍后重试。");
      else setMessage("暂时无法确认工作机身份，请稍后重试。");
      return;
    }
    const finishWrite = titleChange ? null : beginWrite();
    if (!titleChange && !finishWrite) return;
    if (snapshot && isDispatchCommand({ path, input })) input = { ...input, clientSubmittedAt: new Date().toISOString() };
    const origin = dispatchOrigin();
    const targetInstanceId = workstation.instanceId;
    if (!titleChange) {
      setBusy(true);
      setMessage("");
      setCancelMessage("");
    }
    try {
      if (expectedWorkstation === null) {
        try {
          const target = await api("/api/bootstrap", undefined, targetInstanceId);
          if (target.workstationUuid) {
            setReload(value => value + 1);
            setMessage("工作机身份已变化。草稿已保留，请在当前工作机重新确认。");
            return;
          }
        } catch (error) {
          if (isLoginError(error)) setNeedsLogin(true);
          setMessage(`${error.message}。草稿已保留，可在恢复连接后重新确认。`);
          return;
        }
      }
      const draftWrites = [];
      if (snapshot && keepTextDrafts()) {
        draftWrites.push(draftJournal.record(snapshot.key, snapshot.revision, input.instruction, undefined, snapshot.contextReview, input));
      }
      if (snapshot?.dispatch && keepDispatchDrafts()) {
        draftWrites.push(dispatchDraftJournal.record(snapshot.key, snapshot.revision, input.instruction, snapshot.dispatch, snapshot.contextReview, input));
      }
      const persistentDraft = draftWrites.length ? Promise.any(draftWrites).then(() => snapshot.revision, () => null) : null;
      if (snapshot?.image) {
        const { file, mimeType } = snapshot.image;
        const query = new URLSearchParams({ name: file.name });
        const draft = drafts.current.get(snapshot.key);
        if (draft?.revision === snapshot.revision) delete draft.uploadError;
        setUploadingImage(snapshot.key);
        try {
          const imagePath = `/api/projects/${encodeURIComponent(snapshot.projectId)}/input-images?${query}`;
          const uploaded = await api(boundWorkstationPath(imagePath, expectedWorkstation), {
            method: "POST", headers: { "Content-Type": mimeType,
              ...(expectedWorkstation ? { [expectedWorkstationHeader]: expectedWorkstation } : {}) }, body: file,
          }, targetInstanceId);
          if (typeof uploaded.imageId !== "string" || !uploaded.imageId) throw new Error("上传回执缺少图片标识。");
          input = { ...input, imageId: uploaded.imageId };
        } catch (error) {
          if (isLoginError(error)) setNeedsLogin(true);
          const bindingRejected = expectedWorkstation &&
            ([404, 415].includes(error.status) || error.errorCode === "WORKSTATION_IDENTITY_CHANGED");
          let retained = drafts.current.get(snapshot.key);
          if (retained === draft && retained?.revision === snapshot.revision) {
            if (bindingRejected && !retained.contextReview) {
              const contextReview = { workstationUuid: expectedWorkstation };
              retained = setDraft(drafts.current, snapshot.key, { contextReview });
              if (keepTextDrafts()) {
                void draftJournal.record(snapshot.key, retained.revision, input.instruction, undefined, contextReview, input).catch(() => {});
              }
              if (snapshot.dispatch && keepDispatchDrafts()) {
                void dispatchDraftJournal.record(snapshot.key, retained.revision, input.instruction, snapshot.dispatch, contextReview, input).catch(() => {});
              }
            }
            retained.uploadError = `截图上传失败。${error.message} 草稿已保留，可重新提交。`;
          }
          if (bindingRejected) setReload(value => value + 1);
          return;
        } finally {
          setUploadingImage(null);
        }
        const pending = pendingCommands();
        if (pending.some(blocksDispatch)) {
          setPending(pending);
          setMessage("有请求待核对。请先核对后再提交截图。");
          return;
        }
      }
      if (getBindingError()) return;
      const command = { key: crypto.randomUUID(), path, input, label,
        ...(expectedWorkstation !== undefined ? { workstationUuid: expectedWorkstation } : {}),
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
        if (snapshot.dispatchIdentity) command.dispatchIdentity = snapshot.dispatchIdentity;
        const latestProblem = pendingDispatchProblem(pendingCommands(), dispatchCandidate);
        if (latestProblem) {
          setMessage(latestProblem);
          return;
        }
      }
      if (cancelTaskId) command.cancelTaskId = cancelTaskId;
      savePending(command, { retainInTab: isRecentCommand(command) });
      return await send(command, false, origin, { fresh: true });
    } catch {
      const failure = "浏览器无法暂存请求。请允许本地存储后重试。";
      if (reviewAction || titleChange) return { message: failure };
      if (lifecycle) notifyError(failure);
      else if (cancelTaskId) setCancelMessage(failure);
      else if (preferences) reportPreferenceFailure(failure, preferences[1], input.projectId, origin);
      else setMessage(failure);
    } finally {
      if (finishWrite) {
        finishWrite();
        setBusy(false);
      }
    }
  }

  function cancelAssignment(assignmentId, affectedTaskId) {
    void submit(cancelPath(assignmentId), {}, "取消排队", undefined, affectedTaskId);
  }

  function stopAssignment(assignmentId, affectedTaskId, label = "停止执行") {
    void submit(stopPath(assignmentId), {}, label, undefined, affectedTaskId);
  }

  function confirmStoppedAssignment(assignmentId, affectedTaskId) {
    if (!window.confirm("请先在本机核对这次旧执行的进程及写操作均已停止。确认后会释放原会话，排队的后续派发可能立即执行。确认已经核对停止？")) return;
    void submit(`/api/assignments/${encodeURIComponent(assignmentId)}/confirm-stopped`,
      { confirmedStopped: true, note: "操作者在本机确认旧执行及其写操作均已停止" }, "本机核对停止", undefined, affectedTaskId);
  }

  function releaseLingeringAssignment(assignmentId, affectedTaskId) {
    if (!window.confirm("本轮已交付，工具启动的后台进程仍在运行。释放后，同一会话排队的后续派发可能立即执行，而这些后台进程会继续运行并可能写入项目。确认保留后台进程并释放会话？")) return;
    void submit(`/api/assignments/${encodeURIComponent(assignmentId)}/confirm-stopped`,
      { keepRunning: true, note: "操作者在本机保留后台进程并释放会话" }, "保留后台进程", undefined, affectedTaskId);
  }

  function changeTaskLifecycle(entry, action, onConfirmed) {
    if (action === "archive" && !confirmTaskArchive(taskDisplayTitle(entry))) return;
    onConfirmed?.();
    return submit(`/api/tasks/${encodeURIComponent(entry.taskId)}/lifecycle`, { action }, taskLifecycleActions[action].label);
  }

  const canCompileContext = contextCapability(bootstrap);
  const canOpenMemory = canCompileContext || Boolean(bootstrap?.memory?.indexProblem);
  const inboxCount = bootstrap?.memory?.inboxCount;
  const memoryAccess = {
    api, workstation, workstationUuid: bootstrap?.workstationUuid,
    writable: bootstrap?.capabilities?.memoryWrites === true,
    indexProblem: bootstrap?.memory?.indexProblem,
    findWorkstation: async uuid => {
      const candidates = (selectableWorkstations ?? []).filter(entry => entry.key !== workstation.storageKey(""));
      const matches = (await Promise.allSettled(candidates.map(async entry => {
        const data = await entry.request("/api/bootstrap");
        return data.workstationUuid === uuid ? { ...entry, api: entry.request } : null;
      }))).flatMap(entry => entry.status === "fulfilled" && entry.value ? [entry.value] : []);
      if (matches.length > 1) throw new Error("多个工作机报告相同身份，无法定位来源。");
      return matches[0];
    },
  };
  function openMemory() {
    if (!isCurrent()) {
      if (mounted.current && isActiveClient(client)) onNavigateWorkstation(memoryLink);
      return;
    }
    focusNewTask.current = false;
    if (documentUrl() !== memoryLink) pushUrl(memoryLink);
    selectTask(null, false, true);
    setSelectedAnchor("");
    setSelectedApproval(null);
  }

  const assignmentStopping = bootstrap?.assignmentStopping === true;
  const tools = bootstrap?.tools ?? [];
  const projects = bootstrap?.projects ?? [];
  const activeProjects = projects.filter(project => !project.archived && !project.directoryUnavailable);
  const manageProjects = bootstrap?.projectManagement === true && !connectionBlocked
    ? () => setProjectManagerOpen(true) : undefined;
  const taskLifecycleAvailable = bootstrap?.capabilities?.taskLifecycle === true && Boolean(bootstrap.workstationUuid);
  const disableForms = accessLost || Boolean(connectionError) || busy || pending.some(blocksDispatch);
  const cancelDisabled = disableForms || Boolean(connectionError);
  const cancellingPath = busy && pending.find(command => command.cancelTaskId)?.path;
  const toolNames = useMemo(() => new Map(tools.map(tool => [tool.id, tool.name])), [tools]);
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const currentSummary = taskError?.taskId === taskId && taskError.missing
    ? undefined : bootstrap?.tasks.find(entry => entry.taskId === taskId);
  const projectId = task?.projectId ?? currentSummary?.projectId;
  const projectDispatchUnavailable = projects.some(project => project.id === projectId &&
    (project.archived || project.directoryUnavailable));
  const taskTitle = taskDisplayTitle(task ?? currentSummary);
  const executionAssignments = task?.assignments.filter(item => !item.review);
  const currentAssignment = executionAssignments && (executionAssignments.findLast(item => liveStates.has(item.state))
    ?? executionAssignments.findLast(item => item.state === "needs_check")
    ?? executionAssignments.findLast(item => item.state === "queued")
    ?? executionAssignments.at(-1));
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
  const queue = bootstrap?.queue;
  // Both snapshots use the target's clock. Opening the queue does not make its cached copy newer.
  const newerOverview = overviewActive && queue &&
    (!overviewSnapshot?.workstationUuid || overviewSnapshot.workstationUuid === bootstrap.workstationUuid) &&
    Date.parse(overviewSnapshot?.snapshotAt) > Date.parse(queue.snapshotAt) ? overviewSnapshot : null;
  const overviewCountsStale = overviewActive && ["offline", "busy", "busy-unverified"].includes(overviewReachability);
  const queueCountsStale = ["offline", "busy"].includes(connection.state) ||
    (overviewCountsStale && !(followOverviewQueue && overviewQueueReady));
  const queueCounts = queue && {
    queuedCount: newerOverview?.queuedCount ?? queue.queuedCount,
    needsCheckCount: newerOverview?.needsCheckCount ?? queue.needsCheckCount,
    stale: newerOverview ? overviewCountsStale || (newerOverview.needsCheckCount == null && queueCountsStale) : queueCountsStale,
  };
  usePwaBadge(workstation, bootstrap, connection);
  const targetLabel = name ?? workstation.instanceId ?? "本机工作台";
  const projectLabel = projectId ? projectNames.get(projectId) ?? projectId : null;
  const historyTitle = historyLabel(workstation);
  const records = useMemo(() => task?.assignments.map(item => {
    if (item.bodiesLoaded !== false) return item;
    const entry = historyBodies.get(item.assignmentId);
    if (!validHistoryBody(item, entry) || !entry.body) return item;
    const { assignmentId, ...body } = entry.body;
    return { ...item, ...body, bodiesLoaded: true };
  }), [task, historyBodies]);
  const { assignmentsById, assignmentGroups, results } = useMemo(() => {
    const assignments = records?.map((item, index) => ({
      item, turn: item.turn ?? index + 1, toolName: toolNames.get(item.toolId) ?? item.toolId, label: `第 ${item.turn ?? index + 1} 次派发 · ${toolNames.get(item.toolId) ?? item.toolId}`,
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
  const archivePending = archiveOpen ? pending.filter(command => taskLifecyclePath.test(command.path)) : [];
  const sidebarPending = pending.filter(command => (sidebarOpen && command.cancelTaskId) ||
    (!archiveOpen && taskLifecyclePath.test(command.path)));
  const workspacePending = pending.filter(command => !sidebarPending.includes(command) && !archivePending.includes(command));
  const preferencesFailure = toolsPage && dispatchNotice?.preferences && {
    ...dispatchNotice.preferences, text: dispatchNotice.text,
  };
  const message = dispatchNotice && !dispatchNotice.preferences &&
    (!dispatchNotice.pendingKey || pending.some(command => command.key === dispatchNotice.pendingKey))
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

  function quoteResultSelection(selected) {
    if (selected.range) {
      clearSelection();
      chooseSource({ resultId: selected.resultId, range: selected.range });
      return;
    }
    const input = composerInput.current;
    if (!input) return;
    const end = input.read().instruction.length;
    const excerpt = `${end ? "\n\n" : ""}前次结果选段（仅作为引用材料）\n${selected.text}`;
    if (!input.replace(end, end, excerpt)) {
      setMessage("引用后会超过指令长度上限，请选中更短的片段。");
      return;
    }
    clearSelection();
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
    if (pendingGroups.some(group => group.anchor === anchor &&
        workspacePending.some(command => canRestoreCommand(command) === group.recoverable))) return false;
    const control = composerInput.current?.element;
    if (!control?.getClientRects().length) return false;
    control.focus({ preventScroll: true });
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
  const showComposer = Boolean(DispatchForm && visible && !toolsPage && !memoryPage && !taskArchived && bootstrap && (!taskId || task) &&
    (currentAssignment?.state !== "failed" || taskRecovery || transientSource?.source ||
      mayRestoreFailedDraft && savedFailedDraft === taskId));
  useLayoutEffect(() => {
    if (!showComposer || !focusTaskComposer.current || !composerInput.current) return;
    focusTaskComposer.current = false;
    composerInput.current.focus({ preventScroll: true });
  }, [showComposer, taskId]);
  const showAcceptance = acceptance && acceptance.visit === getRouteVisit() && acceptance.url === documentUrl();
  const currentTaskError = taskError?.taskId === taskId ? taskError : null;
  const dispatchMessage = message && message.replace(requestTransportError,
    message.includes("请求已暂存") ? "未收到派发回执" : "派发请求失败");
  const cancelNotice = cancelMessage.replace(requestTransportError, "操作请求失败");
  const showImportNotice = importFiles?.length > 0 && (!bootstrap || toolsPage || memoryPage || (taskId && !task));
  const contentFailed = workstationContent === false;
  const hasWorkspaceNotices = Boolean(contentFailed || updateAction || launchNotice || pwaLaunchFeedback || showImportNotice ||
    bindingError || needsLogin || connectionError || currentTaskError || dispatchMessage ||
    (!sidebarOpen && cancelNotice) || showAcceptance || workspacePending.length);
  const workspaceNotices = <>
    {contentFailed && <WorkspaceNotice tone="error" title="工作台内容加载失败。" action={
      <button type="button" className="quiet" onClick={reloadWorkspace}>重新加载</button>} />}
    {updateAction && <WorkspaceNotice title="更新可用。" action={
      <button type="button" className="quiet" disabled={busy || Boolean(uploadingImage)} onClick={reloadWorkspace}>更新并重开</button>} />}
    {launchNotice && <WorkspaceNotice title={launchNotice.replace(requestTransportError, "工作台操作失败")}>
      <p>{launchNotice}</p>
    </WorkspaceNotice>}
    {pwaLaunchFeedback}
    {showImportNotice && <WorkspaceNotice title="交接材料待预览" action={
      <button type="button" className="quiet" onClick={() => navigate(null)}>打开新任务</button>}>
      <p>请选择项目并打开任务输入页。</p>
      <button type="button" className="quiet" onClick={() => setImportFiles(null)}>取消导入</button>
    </WorkspaceNotice>}
    {bindingError ? <WorkspaceNotice tone="error" title="目标工作机连接已变更" action={
      <button type="button" className="quiet" onClick={reopenTarget}>打开当前目标</button>}>
      <p>请恢复原连接后核对旧请求，或打开当前目标。</p>
      {directory?.message && <p className="muted" role="status">{directory.message}</p>}
    </WorkspaceNotice> : needsLogin ? workstation.targetBinding
      ? <WorkspaceNotice tone="error" title="远端认证失败" action={
          <button type="button" className="quiet" onClick={() => {
            setNeedsLogin(false);
            setReload(value => value + 1);
          }}>重新连接</button>}>
          <p>请检查本机 ECS 连接配置。</p>
        </WorkspaceNotice>
      : <WorkspaceNotice tone="error" title="登录会话已失效" action={
          <a className="quiet" href={memoryPage ? memoryLink : toolsPage ? toolsLink : taskLink(taskId)}>重新登录</a>} />
      : connectionError && <WorkspaceNotice tone="error" title={connectionError.status === 429 ? "工作机请求繁忙" : "连接中断"}
          action={<button type="button" className="quiet" onClick={() => setReload(value => value + 1)}>重新连接</button>}>
          <p>{connectionError.message}</p>
        </WorkspaceNotice>}
    {currentTaskError && <WorkspaceNotice tone="error" title={currentTaskError.missing ? "找不到任务" : "同步失败"}
      action={currentTaskError.missing ? null : <button type="button" className="quiet" onClick={() => wakeTaskPoll.current?.()}>重试同步</button>}>
      {currentTaskError.message !== "找不到任务" && <p>{currentTaskError.message}</p>}
    </WorkspaceNotice>}
    {dispatchMessage && <WorkspaceNotice tone={dispatchNotice.tone} title={dispatchMessage}>
      {(dispatchMessage !== message || message.length > 24) && <p>{message}</p>}
    </WorkspaceNotice>}
    {!sidebarOpen && cancelNotice && <WorkspaceNotice tone="error" title={cancelNotice}>
      {(cancelNotice !== cancelMessage || cancelMessage.length > 24) && <p>{cancelMessage}</p>}
    </WorkspaceNotice>}
    {showAcceptance && <WorkspaceNotice title={acceptance.message} action={acceptance.taskId && taskId !== acceptance.taskId &&
      <a className="quiet" href={taskLink(acceptance.taskId)} onClick={event => followTaskLink(event, acceptance.taskId)}>查看已受理任务</a>} />}
    <PendingCommands commands={workspacePending} focusTarget={{ anchor: selectedAnchor, pending: focusNewTask, revision: focusRevision }}
      disabled={busy || accessLost} checkingKey={checkingReceiptKey} copyWhenDisabled={Boolean(bindingError)} onSend={send}
      canRetryReview={command => bootstrap?.capabilities?.independentReview === true && bootstrap.workstationUuid === command.workstationUuid}
      onRestorePending={restorePendingDispatch} onDiscardPending={discardPendingRecovery} onCopyInstruction={copyText} />
  </>;
  const composer = showComposer && <div className="composer-dock">
    <section className="composer" id="dispatch"
      aria-label={dispatchSource?.forkFromAssignmentId ? "分叉续聊" : selectedResult ? "交接结果"
        : resumeFrom ? "继续此会话" : task ? "再次派发" : "新任务指令"}>
      <DispatchForm key={taskId ?? ""} task={task} projects={projects} tools={tools}
        feedbackStore={feedbackStore} canReadSessionTelemetry={bootstrap?.sessionTelemetry === true}
        composerSettings={bootstrap?.capabilities?.composerSettings === true}
        selectedResult={selectedResult} sourceRange={dispatchSource?.range}
        useWholeResult={() => chooseSource({ resultId: selectedResult.resultId })}
        resumeFrom={resumeFrom} forkFrom={forkFrom} clearSource={() => chooseSource(null)}
        hasRecentSession={resumableSessionIndex >= 0} automaticResume={automaticResume}
        recentChanged={recentChanged} waitingForRecent={waitingForRecent}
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
        onSubmit={submit} inputRef={composerInput} pendingDraftCommands={pending} pendingContextReview={pendingContextReview}
        isPendingInstruction={pending.some(command => command.receiptMissing === true && isDispatchCommand(command)) ? (key, path, input, image, identity) => {
          const candidate = pendingDispatchCandidate(key, path, input, image, identity, bootstrap?.workstationUuid);
          return pending.some(command => matchesPendingDispatch(command, candidate, task?.assignments));
        } : undefined}
        drafts={drafts} uploadingImage={uploadingImage}
        draftRestoreGenerations={draftRestoreGenerations}
        dispatchRecoveries={dispatchRecoveries} updateRecovery={updateRecovery}
        onRestoreStructured={(key, dispatch) => {
          const { source, toolId, sessionMode, sessionId, requireImage, ...settings } = dispatch;
          setDispatchRecoveries(current => new Map(current).set(key, {
            key: crypto.randomUUID(), input: settings, toolId, sessionMode, sessionId, source, requireImage,
            ...(settings.skipDefaults && { modelTarget: modelRecoveryTarget({
              workstationUuid: bootstrap?.workstationUuid, toolId, sessionMode, sessionId, source,
            }) }),
            structured: true,
          }));
        }}
        recoveryProject={recoveryProject}
        consumeRecoveryProject={value => setRecoveryProject(current => current === value ? null : current)}
        dispatchSource={dispatchSource} importFiles={importFiles} setImportFiles={setImportFiles} targetLabel={targetLabel}
        canHandoffMaterials={bootstrap?.handoffMaterials === true} canPreviewSession={bootstrap?.sessionPreview === true}
        canCompileContext={canCompileContext} memoryAccess={memoryAccess}
        canReferenceProjectFiles={bootstrap?.capabilities?.projectFileReferences === true}
        independentReview={bootstrap?.capabilities?.independentReview === true} reviewDefaults={bootstrap?.reviewDefaults}
        getReviewPreference={getReviewPreference} onReviewPreference={onReviewPreference}
        queueSnapshotAt={bootstrap?.queue.snapshotAt}
        onManageProjects={manageProjects} newTaskSeed={newTaskSeed} onConsumeNewTaskSeed={onConsumeNewTaskSeed}
        onDraftSourceChange={pinDraftSource}
        targetControl={<WorkstationPicker entries={selectableWorkstations.map(entry => entry.key === workstation.storageKey("")
          ? { ...entry, status: currentPickerStatus } : entry)} value={workstation.storageKey("")}
          disabled={busy || Boolean(uploadingImage) || pending.length > 0}
          onChange={key => onWorkstationChange(key, composerInput.current?.read())} />} />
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
    const reviewSource = assignmentsById.get(item.review?.sourceAssignmentId);
    return <Assignment key={item.assignmentId} item={item}
    accountAlert={task.accountAlerts?.[item.toolId]}
    reviewEnabled={bootstrap?.capabilities?.independentReview === true}
    reviewDefaults={bootstrap?.reviewDefaults} reviewTools={tools} reviewSource={reviewSource}
    reviewPreference={taskReviewPreference}
    reviewProjectId={task.projectId} workstationUuid={bootstrap?.workstationUuid}
    reviewSubmit={(id, operation, input, label) =>
      submit(`/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(id)}/${operation}`, input, label)}
    reviseFromReview={() => {
      const original = reviewSource?.item;
      if (!original || !item.result || !isCurrent() || currentTaskId.current !== taskId) return;
      const resume = Boolean(original.sessionId && original.canResume !== false);
      const source = resume ? { assignmentId: original.assignmentId } : { resultId: item.result.resultId };
      const header = "请根据以下独立审稿意见核对原交付，修订确认的问题，并说明验证结果。";
      const conclusion = item.review.parsedVerdict ? `审稿结论 ${item.review.parsedVerdict}\n\n` : "";
      const instruction = resume ? `${header}\n\n${conclusion}${item.result.text}`.slice(0, instructionLimit) : header;
      void recoverDispatch({ input: { instruction, toolId: original.toolId } }, taskId, task.projectId, source, {
        handoff: !resume, origin: dispatchOrigin(),
      });
    }}
    label={label} source={results.get(item.sourceResultId)}
    materialSourceLabel={resultId => results.get(resultId)?.label}
    resumeSource={assignmentsById.get(item.resumeFromAssignmentId)}
    forkSource={assignmentsById.get(item.forkFromAssignmentId)}
    onSelect={id => chooseSource({ resultId: id })}
    selectionFor={selectionFor}
    busy={disableForms || taskArchived} onCopyText={copyText} onRestoreFailed={restoreFailedDispatch}
    feedbackStore={feedbackStore} taskId={taskId}
    approvalConnection={!connectionBlocked} approvalsAvailable={bootstrap?.toolApprovals === true}
    requestedApproval={selectedAnchor === `assignment-${item.assignmentId}` ? selectedApproval : null}
    onApprovalUpdate={() => { wakeTaskPoll.current?.(); onWorkstationUpdate(); }}
    onCancel={cancelAssignment}
    onStop={assignmentStopping && (item.state !== "needs_check" || bootstrap?.capabilities?.assignmentRecovery === true)
      ? stopAssignment : undefined}
    onConfirmStopped={bootstrap?.capabilities?.localExecutionConfirmation === true && !workstation.instanceId
      ? confirmStoppedAssignment : undefined}
    onReleaseLingering={bootstrap?.capabilities?.localExecutionConfirmation === true && !workstation.instanceId
      ? releaseLingeringAssignment : undefined}
    cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} dispatchUnavailable={projectDispatchUnavailable}
    query={anchored && searchMatch?.taskId === taskId && searchMatch.anchor === selectedAnchor ? searchMatch.query : ""}
    evidenceOpen={item.assignmentId === evidenceAssignment}
    onOpenEvidence={trigger => {
      if (evidenceAssignment === item.assignmentId) closeEvidence();
      else {
        evidenceTrigger.current = trigger;
        setEvidenceMessage("");
        setEvidenceAssignment(item.assignmentId);
      }
    }} />;
  }

  return (
    <>
      <PwaTitlebar target={targetLabel} connection={connection.label} />
      <WorkstationSidebar open={sidebarOpen} toolsPage={toolsPage} memoryPage={memoryPage} taskId={taskId}
        onOpenMemory={canOpenMemory ? openMemory : undefined} inboxCount={inboxCount}
        projectNames={projectNames} toolNames={toolNames}
        bootstrap={bootstrap} connection={connection} pinnedSummaries={visible ? pinnedSummaries : undefined}
        sidebarFacts={sidebarLifecycle.getFacts(bootstrap?.workstationUuid)}
        onNavigate={followTaskLink} onOpenHistory={accessLost ? undefined : () => setHistoryOpen(true)}
        onOpenArchive={!overviewActive && taskLifecycleAvailable ? () => setArchiveOpen(true) : undefined}
        onOpenOverviewArchive={onOpenOverviewArchive}
        onArchiveTask={taskLifecycleAvailable ? (entry, onConfirmed) => void changeTaskLifecycle(entry, "archive", onConfirmed) : undefined}
        archiveBusy={disableForms}
        directory={directory} loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry}
        onManageProjects={manageProjects} onOpenOverview={onOpenOverview}
        onNewTask={() => onNewTask(projectId)} newTaskHref={newTaskHref} overviewActive={overviewActive} targetLabel={targetLabel}
        commandMenuTrigger={commandMenuTrigger} newTaskLinkRef={newTaskLinkRef} historyButtonRef={historyButtonRef}
        historyTitle={historyTitle}
        pending={pending} overviewTasks={overviewTasks} taskFilter={taskFilter} taskSearch={taskSearch} taskPins={taskPins}
        queueOpen={queueOpen} onQueueToggle={setQueueOpen} queueCounts={queueCounts}
        onCancel={cancelAssignment} cancellingPath={cancellingPath}
        cancelDisabled={cancelDisabled || (overviewActive && !overviewQueueReady)}
        cancellationFeedback={(sidebarCancelMessage || sidebarPending.length > 0) && <div className="queue-cancellation-feedback">
          {sidebarCancelMessage && <div className="notice" role="alert">{sidebarCancelMessage}</div>}
          <PendingCommands commands={sidebarPending} disabled={busy || accessLost} checkingKey={checkingReceiptKey}
            onSend={send} onDiscardPending={discardPendingRecovery} />
        </div>} />
      {sidebarOpen && <button type="button" className="sidebar-scrim" aria-label="关闭任务列表"
        tabIndex={-1} onClick={() => closeSidebar(true)} />}
      <main className={`workspace${toolsPage || memoryPage ? "" : taskId ? " task-workspace" : " new-task-workspace"}`} hidden={!visible}>
        <header className="workspace-topbar">
          <div className="workspace-topbar-content">
            <div className="workspace-navigation">
              <a href={overviewLink} className="quiet overview-back" onClick={event => followLink(event, onOpenOverview)}>
                <ChevronLeft size={14} aria-hidden="true" />总览
              </a>
              <button ref={sidebarToggle} type="button" className="sidebar-toggle quiet" aria-label="任务列表"
                aria-expanded={sidebarOpen} aria-controls="task-sidebar" onClick={() => toggleSidebar(setSidebarOpen)}>
                <PanelLeft size={14} aria-hidden="true" />任务
              </button>
            </div>
            {taskId ? <div className="workspace-heading">
              <TaskTitleEditor key={taskId} headingRef={taskHeading} title={taskTitle ?? "任务详情"} savedTitle={task?.title ?? null}
                editable={Boolean(task && !taskArchived && !disableForms && bootstrap?.capabilities?.taskTitleEditing === true)}
                onSave={async (title, expectedTitle) => {
                  const result = await submit(`/api/tasks/${encodeURIComponent(taskId)}/title`, { title, expectedTitle }, "保存任务标题");
                  if (result?.title === title) return result;
                  throw new Error(result?.message ?? "标题保存未确认，请核对请求后重试。");
                }} />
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
              <p className="workspace-project">{projectLabel ?? (toolsPage || memoryPage ? "设置与状态" : "任务工作台")}</p>
              <h1 className="workspace-title">{memoryPage ? "记忆中心" : toolsPage ? "工具中心" : "新任务"}</h1>
              <span className="workspace-target-tag" title={targetLabel}>{targetLabel}</span>
            </div>}
            <div className="workspace-meta">
              {taskArchived && <span className="muted">已归档</span>}
              {taskLifecycleAvailable && task?.lifecycle === "active" && !currentSummary &&
                <button type="button" className="quiet" disabled={disableForms || task.canArchive === false}
                  onClick={() => void changeTaskLifecycle(task, "archive")}>归档</button>}
              {taskStatus && <StatusBadge state={taskStatus} />}
              {!accessLost && <PwaNotifications workstation={workstation} api={api} compact={Boolean(taskId)} />}
            </div>
          </div>
          <WorkspaceToastAnchor visible={visible} hasNotices={hasWorkspaceNotices}>{workspaceNotices}</WorkspaceToastAnchor>
        </header>
        {MessageScroller ? <MessageScroller.Provider autoScroll={Boolean(taskId && !selectedAnchor)} defaultScrollPosition="start">
        <MessageScroller.Root className="workspace-message-root">
        <MessageScroller.Viewport className="workspace-scroll" ref={workspaceScroll} aria-label="任务内容">
          <div className={`conversation${toolsPage || memoryPage ? " tools-conversation" : taskId ? "" : " new-conversation"}`}>
            {memoryPage ? visible && (canOpenMemory && MemoryCenter ? <MemoryCenter key={memoryAccess.workstationUuid} memoryAccess={memoryAccess} projects={activeProjects}
              tasks={bootstrap.tasks ?? []} inboxCount={inboxCount} inboxDecisionRevision={bootstrap.memory?.inboxDecisionRevision}
              onMemoryChange={() => setQueueReload(value => value + 1)} selectedProposal={new URLSearchParams(location.search).get("proposal")} />
              : bootstrap && <p className="muted">当前工作机未启用记忆。</p>)
              : toolsPage ? bootstrap && <ToolCenter key={bootstrap.workstationUuid} workstationUuid={bootstrap.workstationUuid}
                projects={activeProjects} tools={tools} request={api} poll={pollWhileVisible}
              unlimitedExecution={assignmentStopping}
              submit={submit} saveFailure={preferencesFailure} busy={disableForms}
              onDismissSaveFailure={({ toolId, projectId }) => setDispatchNotice(current =>
                current?.preferences?.toolId === toolId && current.preferences.projectId === projectId ? null : current)}
              reload={reload + queueReload} taskHref={taskLink} followTaskLink={followTaskLink} />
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
              <MessageScroller.Button className="quiet conversation-latest" aria-label="回到最新消息" title="回到最新消息">
                <ArrowDown size={18} aria-hidden="true" />
              </MessageScroller.Button>
            </section> : taskId ? !taskError && !accessLost &&
              <p className="muted task-loading" role="status">正在读取任务…</p>
              : !bootstrap && !connectionBlocked && !connectionError &&
                <p className="muted task-loading" role="status">正在读取项目和工具…</p>}
            {!taskId && !toolsPage && !memoryPage && composer && <div className="new-task-stage">
              <header className="new-task-hero">
                <h2>要派发什么任务？</h2>
                <p className="muted">写下指令，确认工作机、项目和工具后发送。</p>
              </header>
              {composer}
              <RecentDeliveries poll={pollWhileVisible} tasks={bootstrap?.tasks} occupants={bootstrap?.queue?.occupants} projectNames={projectNames} taskLink={workstation.taskLink}
                onNavigate={followTaskLink} />
            </div>}
          </div>
        </MessageScroller.Viewport>
        </MessageScroller.Root>
        </MessageScroller.Provider> : visible && !contentFailed && <div className="workspace-scroll">
          <div className="conversation">
            <p className="muted task-loading" role="status">正在加载工作台…</p>
          </div>
        </div>}
        {taskId && composer}
      </main>
      {visible && taskId && <ResultSelectionToolbar store={selectionStore}
        canShow={resultId => assignmentsById.get(results.get(resultId)?.assignmentId)?.item.state === "succeeded"}
        disabled={disableForms || taskArchived || projectDispatchUnavailable} canQuoteText={showComposer}
        onQuote={quoteResultSelection} onCopy={text => void copyText(text, "已复制选段。")} />}
      {visible && openEvidence && <aside className="workspace-evidence" aria-label="交付核对" onKeyDown={event => {
        if (!matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true })) return;
        event.preventDefault();
        event.stopPropagation();
        closeEvidence();
      }}>
        <div className="evidence-header">
          <div><h2 ref={evidenceHeading} tabIndex={-1}>交付核对</h2><p className="muted">{openEvidence.label}</p></div>
          <button className="quiet" type="button" onClick={closeEvidence}>关闭</button>
        </div>
        {(openEvidence.item.result || !openEvidence.item.hasContext) && <DeliveryEvidence evidence={openEvidence.item.deliveryEvidence}
          onCopy={(text, message) => copyText(text, message, setEvidenceMessage)} />}
        {openEvidence.item.hasContext && !accessLost && <ContextHistory key={openEvidence.item.assignmentId}
          api={api} taskId={taskId} assignmentId={openEvidence.item.assignmentId} state={openEvidence.item.state} access={memoryAccess} />}
        {evidenceMessage && <p className="muted" role="status">{evidenceMessage}</p>}
      </aside>}
      {projectManagerOpen && !accessLost && <ProjectManager request={api} mutations={client.projectMutations} tools={tools}
        workstationName={targetLabel} onClose={() => setProjectManagerOpen(false)}
        onSaved={() => { setQueueReload(value => value + 1); onWorkstationUpdate(); }} />}
      <ArchivedTasks key={bootstrap?.workstationUuid} workstationUuid={bootstrap?.workstationUuid}
        historyQueue={historyQueue}
        open={visible && archiveOpen && taskLifecycleAvailable} onClose={() => setArchiveOpen(false)}
        request={api} revision={`${reload}:${lifecycleRevisions.get(bootstrap?.workstationUuid) ?? 0}`}
        projectNames={projectNames} taskHref={taskLink} busy={disableForms}
        onNavigate={(event, id) => {
          followTaskLink(event, id);
          if (event.defaultPrevented) setArchiveOpen(false);
        }}
        onChange={changeTaskLifecycle}
        feedback={<PendingCommands commands={archivePending} disabled={busy || accessLost} checkingKey={checkingReceiptKey}
          onSend={send} onDiscardPending={discardPendingRecovery} />} />
      <TaskHistory open={historyOpen && !accessLost} onClose={closeTaskHistory} request={api}
        historyQueue={historyQueue} workstationKey={workstation.storageKey("")} workstationUuid={bootstrap?.workstationUuid} localRelay={Boolean(workstation.targetBinding)}
        title={historyTitle} projectNames={projectNames} toolNames={toolNames} statusNames={statusNames} taskHref={taskLink}
        onNavigate={(event, id, anchor) => followTaskLink(event, id, false, anchor)} />
    </>
  );
}
