import { readForkPoints } from "./session-read.jsx";
import { dispatchTargets, projectDraftKey, sameTargetKind } from "./dispatch-targets.js";
import { ExternalHandoffDialog } from "./external-handoff.jsx";
import React, { lazy, Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ArrowDown from "lucide-react/icons/arrow-down";
import ChevronLeft from "lucide-react/icons/chevron-left";
import Monitor from "lucide-react/icons/monitor";
import PanelLeft from "lucide-react/icons/panel-left";
import PanelRight from "lucide-react/icons/panel-right";
import { notifyError, WorkspaceToastAnchor } from "./components/ui/toast.jsx";
import { ArchivedTasks } from "./archived-tasks.jsx";
import { appendDraftInstruction, forkPointDraftKey, forkTargetKey, instructionLimit, sameDraftInstruction, setDraft } from "./composer-draft.js";
import { DeliveryEvidence } from "./delivery-evidence.jsx";
import { createDispatchFeedback, TaskApprovalReminder } from "./dispatch-feedback.jsx";
import { approvalLoginHref, parseApprovalLink } from "./approval-link.js";
import { approvalLinkState } from "./dispatch-feedback-state.js";
import { sessionKey } from "./conversation-layout.js";
import { taskSessions, taskSessionTarget } from "./session-labels.js";
import { buildCollaboration, groupLatest } from "./collaboration.js";
import { CollaborationRail, useCollaborationVisible } from "./collaboration.jsx";
import { TaskQueue } from "./task-queue.jsx";
import { SessionTabs } from "./session-tabs.jsx";
import { SessionMoveDialog } from "./session-move-dialog.jsx";
import { OrganizeBanner, OrganizeDialog, organizeSummary } from "./pa-organize.jsx";
import { createPaApi, paAccess } from "./pa/access.js";
import { sourceMoved, taskSegments, taskTurns, turnsGone } from "./session-move.js";
import { SidePanel, useSidePanel } from "./side-panel.jsx";
import { TaskDrawer, useTaskReading } from "./task-reading.jsx";
import { createBodyReader } from "./task-body-reader.js";
import { TaskMessage, useMessageReads, useBodyResult, useBodyEntry, useNavigationHandler } from "./task-messages.jsx";
import "./task-reading.css";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";
import { ProjectManager } from "./project-manager.jsx";
import { cancelPath, StatusBadge, stopPath } from "./task-controls.jsx";
import { TaskHistory } from "./task-history.jsx";
import { canRecoverAssignment, liveStates, statusNames } from "./task-status.js";
import { overviewAccessLost as isWorkstationAccessLost } from "./workspace-overview.js";
import { contextCapability } from "./memory-client.js";
import { blocksDispatch, canRestoreCommand } from "./pending-commands.js";
import { matchesDispatchContent, matchesPendingDispatch } from "./pending-dispatch-identity.js";
import { keepDispatchDrafts, keepTextDrafts, subscribeDispatchDraftPreference } from "./pwa-drafts.js";
import { PwaNotifications, PwaTitlebar, usePwaBadge } from "./pwa-controls.jsx";
import { usePinnedTaskSummaries } from "./sidebar-pinned-summaries.jsx";
import { documentUrl, followLink, historyFromLocation, historyLabel, overviewLink, pendingGroups, taskDisplayTitle, WorkstationPicker, workspaceView } from "./workspace-navigation.jsx";
import { WorkstationSidebar } from "./workstation-sidebar.jsx";
import { toggleSidebar, useSidebarVisible } from "./sidebar-chrome.jsx";
import { confirmTaskArchive, taskLifecycleActions, taskLifecyclePath } from "./task-lifecycle.js";
import { deleteTaskPrompt } from "./context-menu-model.js";
import { createReviewReasonDrafts } from "./review-reason-drafts.js";
import { useDraftValue } from "./use-draft.js";
import { useResultSelection } from "./result-selection.js";
import { ResultSelectionToolbar } from "./result-selection-toolbar.jsx";
import { TaskTitleEditor } from "./task-title-editor.jsx";
import { WorkspaceNotice } from "./workspace-notice.jsx";
import { activeAnchor, isMissingTask, startBootstrapPolling, startTaskUpdates } from "./workstation-task-reads.js";
import {
  isDispatchCommand, canCheckPendingReceipt, pendingContextReview,
  isRecentCommand, isForkCommand, isMaterialCommand, isExcerptCommand, hasExcerptSource, hasForkSource,
  restorePendingDispatchCommand, copyWorkspaceText, sendPendingCommand, submitCommand,
} from "./workstation-commands.js";

const ProjectChanges = lazy(() => import("./project-changes.jsx"));
const ProjectDirectory = lazy(() => import("./project-directory.jsx"));
const DocumentReader = lazy(() => import("./document-reader.jsx"));
const managementPages = {
  tools: () => import("./tool-center.jsx").then(module => module.ToolCenter),
  memory: () => import("./memory-center.jsx").then(module => module.MemoryCenter),
  personalAgent: () => import("./pa/page.jsx").then(module => module.PersonalAgent),
};

/** Undefined while loading and false after a failure, like the shared workstation content. */
function useManagementPage(name) {
  const [pages, setPages] = useState({});
  const page = pages[name];
  useEffect(() => {
    if (!name || page !== undefined) return;
    let disposed = false;
    const settle = result => { if (!disposed) setPages(current => ({ ...current, [name]: result })); };
    managementPages[name]().then(settle, () => settle(false));
    return () => { disposed = true; };
  }, [name, page]);
  return page;
}
const emptyAvailableToolIds = new Set();
const emptyToolNames = new Map();
const activeStates = new Set(["queued", "starting", "running", "needs_check"]);

const requestTransportError = /^(?:failed to fetch|load failed|networkerror[^。]*)/i;

// Cancelled queue entries never ran and their instruction went back to the composer; views leave them out.
function visibleAssignments(task) {
  return task.assignments.filter(item => !item.cancelledAt);
}

function approvalFromLocation() {
  return parseApprovalLink(new URL(location.href));
}

function anchorFromLocation() {
  const approval = approvalFromLocation();
  return approval && !approval.invalid ? `assignment-${approval.assignmentId}` : activeAnchor();
}

function taskFromLocation() {
  const query = new URLSearchParams(location.search);
  return query.has("tools") || query.has("memory") || query.has("pa") ? null : query.get("task") || null;
}

function toolsFromLocation() {
  return new URLSearchParams(location.search).has("tools");
}

function toolsTargetFromLocation() {
  const query = new URLSearchParams(location.search);
  return {
    toolId: query.get("tool") || "",
    projectId: query.get("project") || "",
  };
}

function personalAgentFromLocation() {
  return new URLSearchParams(location.search).has("pa");
}

function memoryFromLocation() {
  return new URLSearchParams(location.search).has("memory");
}

function withoutRevision(source) {
  if (!source?.revisionOfReviewId) return source;
  const { revisionOfReviewId, revisionQuoteRange, ...rest } = source;
  return rest;
}

function sameDispatchSource(left, right) {
  return left?.resultId === right?.resultId && left?.assignmentId === right?.assignmentId &&
    left?.forkFromAssignmentId === right?.forkFromAssignmentId && left?.cursorId === right?.cursorId &&
    left?.range?.start === right?.range?.start && left?.range?.end === right?.range?.end &&
    left?.revisionOfReviewId === right?.revisionOfReviewId &&
    left?.revisionQuoteRange?.start === right?.revisionQuoteRange?.start &&
    left?.revisionQuoteRange?.end === right?.revisionQuoteRange?.end &&
    Boolean(left?.unknownRange) === Boolean(right?.unknownRange) && forkTargetKey(left?.target) === forkTargetKey(right?.target);
}

const shortTitle = title => {
  const characters = Array.from((title ?? "").replace(/\s+/g, " ").trim());
  return characters.length > 40 ? `${characters.slice(0, 39).join("")}…` : characters.join("");
};

function modelRecoveryTarget({ workstationUuid, toolId, sessionMode, sessionId, source }) {
  return { workstationUuid, toolId, sessionMode, sessionId,
    assignmentId: source?.assignmentId, forkFromAssignmentId: source?.forkFromAssignmentId, cursorId: source?.cursorId, resultId: source?.resultId };
}

function PendingNoticeGroup({ group, count, focusTarget, children }) {
  const details = useRef(null);
  useLayoutEffect(() => {
    if (focusTarget?.anchor !== group.anchor) return;
    focusTarget.focus(details.current);
  }, [group.anchor, focusTarget?.anchor, focusTarget?.revision, focusTarget?.focus]);
  return <section className="workspace-notice workspace-pending-notice" aria-label={group.heading}>
    <details ref={details}>
      <summary className="workspace-notice-line">{group.heading}（{count}）</summary>
      {children}
    </details>
  </section>;
}

function PendingCommands({ commands, focusTarget, disabled, checkingKey, copyWhenDisabled, onSend, onRestorePending, onDiscardPending, onCopyInstruction }) {
  "use memo";
  return pendingGroups.map(group => {
    const records = commands.filter(command => canRestoreCommand(command) === group.recoverable);
    if (!records.length) return null;
    const Container = focusTarget ? "div" : "section";
    const section = <Container className="pending" aria-label={focusTarget ? undefined : group.heading} key={group.anchor}>
    <h2 id={focusTarget ? group.anchor : undefined} tabIndex={focusTarget ? -1 : undefined}>{group.heading}</h2>
    {records.map(command => {
      const dispatch = isDispatchCommand(command);
      const receiptOnly = Boolean(command.externalDigest && !command.input);
      const changedMutationTarget = !dispatch && command.contextRecovery === "identity-changed";
      return <div className="pending-row" key={command.key}>
          <div>
            <span>{command.label} · <code>{command.key.slice(0, 8)}</code>
              {command.imageRecovery === "unavailable" && " · 截图待重新附加"}
              {command.imageRecovery === "rejected" && " · 工作机未受理"}
              {command.imageRecovery === "noReceipt" && " · 暂未找到回执"}
              {command.contextRecovery === "context-unavailable" && " · 原上下文请求未入库"}
              {command.contextRecovery === "identity-changed" && " · 工作机身份已变化"}
              {command.contextRecovery === "preview-stale" && " · 上下文需重新预览"}</span>
            {command.contextRecovery === "context-unavailable" &&
              <p className="muted">工作机已关闭记忆且原请求未入库，请确认是否在不带上下文的情况下重新发送。</p>}
            {command.contextRecovery === "identity-changed" && <p className="muted">{changedMutationTarget
              ? "原请求已保留。可在恢复原工作机后核对回执，或结束本地核对。"
              : "原请求保留。请在当前工作机重新确认草稿和派发来源。"}</p>}
            {!group.recoverable && <p className="muted" role="status">
              {checkingKey === command.key ? "正在自动核对原回执…"
                : receiptOnly ? "本机仅保留核对信息。重新选择相同材料和指令后可用原请求重试。"
                : command.receiptMissing === true ? dispatch
                  ? "暂未找到回执。原指令已保留，可继续发送其他消息。"
                  : "暂未找到回执。原请求已保留，可继续发送其他消息。"
                : "原请求受理状态未知。先核对回执，确认工作机是否已受理。"}
            </p>}
          </div>
          <div className="actions">
            {(!group.recoverable || changedMutationTarget) && <button className="quiet" disabled={disabled}
              onClick={() => onSend(command, true)}>核对回执</button>}
            {!receiptOnly && !group.recoverable && !command.imageRecovery && !command.materialTextMissing && <button className="quiet" disabled={disabled}
              onClick={() => onSend(command)}>重试原请求</button>}
            {!receiptOnly && dispatch && (group.recoverable || (command.receiptMissing && command.input?.revisionOfReviewId &&
              !isExcerptCommand(command) && !isMaterialCommand(command))) && <button className="quiet" disabled={disabled}
              onClick={() => onRestorePending(command)}>取回派发草稿</button>}
            {dispatch && !receiptOnly && <button className="quiet" disabled={disabled && !copyWhenDisabled}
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

async function readRecentDeliveries(read, signal, setItems) {
  try {
    const data = await read("/api/overview?section=delivered");
    if (!signal.aborted) setItems(data?.sections?.delivered?.items ?? []);
  } catch {
    // Keep the last list; the next check retries.
  }
  return deliveryRecheckMs;
}

// Below the new-task card: a few recent deliveries the user may want to build on.
// The overview's delivered section is ordered by delivery time on the server.
function RecentDeliveries({ poll, tasks, occupants, projectNames, taskLink, onNavigate }) {
  const [items, setItems] = useState(null);
  // Read again at once when a local delivery changes or a run leaves the queue;
  // otherwise recheck while visible.
  const signature = [
    ...(tasks ?? []).filter(entry => entry.latestState === "succeeded").map(entry => `${entry.taskId}:${entry.latestFinishedAt ?? ""}`),
    ...(occupants ?? []).map(entry => entry.assignmentId),
  ].join(",");
  useEffect(() => poll((read, signal) => readRecentDeliveries(read, signal, setItems)), [poll, signature]);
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

function readReviewPreference(key) {
  let preference;
  try {
    const value = JSON.parse(localStorage.getItem(key));
    if (value && typeof value.toolId === "string" && value.toolId &&
        (value.modelId === undefined || typeof value.modelId === "string") &&
        (value.reasoningEffort === undefined || typeof value.reasoningEffort === "string")) preference = value;
  } catch {
    // The current tab can still use the choice when browser storage is unavailable.
  }
  return preference;
}

export function WorkstationPage({ client, name, directory, loadDirectory, onSwitch, localEntry, reopenTarget, pushUrl, isActiveClient, getRouteVisit, routeVisitSnapshot,
  importFiles, setImportFiles, updateAction, reloadWorkspace, launchNotice, pwaLaunchFeedback,
  visible, workstationContent, overviewActive, sidebarOpen, setSidebarOpen, onOpenOverview, onNewTask,
  commandMenuTrigger, newTaskLinkRef, historyButtonRef, setBlockedHistoryClient,
  newTaskHref, onNavigateWorkstation, onRouteChange, onWorkstationChange, onWorkstationUpdate, selectableWorkstations, onExternalHandoff, onNavigateExternal,
  newTaskSeed, onConsumeNewTaskSeed, searchMatch, overviewTasks, overviewReachability, overviewSnapshot, taskPins, onOpenOverviewArchive, onTaskLifecycleChange, historyQueue, lifecycleRevisions, taskLifecycleEvents, sidebarLifecycle, getSidebarFacts }) {
  const { Assignment, ContextHistory, DispatchForm, MessageScroller } = workstationContent || {};
  const { workstation, api, pollWhileVisible, getBindingError, subscribeBinding,
    pendingCommands, removePending, affectsStorageEvent, receiptCheckKey,
    drafts, draftJournal, dispatchDraftJournal, draftRestoreGenerations, imageDraftIds,
    getWriting, subscribeWriting, subscribe, getUploadingImage, subscribeUpload } = client;
  const { homePath, taskLink, toolsLink, toolsLinkFor, memoryLink, personalAgentLink, newTaskLink } = workstation;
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
  const [toolsTarget, setToolsTarget] = useState(toolsTargetFromLocation);
  const [memoryPage, setMemoryPage] = useState(memoryFromLocation);
  const [personalAgentPage, setPersonalAgentPage] = useState(personalAgentFromLocation);
  const ManagementPage = useManagementPage(personalAgentPage ? "personalAgent" : memoryPage ? "memory" : toolsPage && "tools");
  const currentTaskId = useRef(taskId);
  const [bootstrapSnapshot, setBootstrap] = useState(null);
  const [loadedTask, setTask] = useState(null);
  const acceptedTitle = useRef(null);
  const [reader] = useState(createBodyReader);
  const [forkRefreshRequest, setForkRefreshRequest] = useState(null);
  const [externalSource, setExternalSource] = useState(null);
  const [feedbackStore] = useState(createDispatchFeedback);
  const pendingFeedback = useRef(null);
  const [taskError, setTaskError] = useState(null);
  const [transientSource, showTransientSource] = useState(() => client.dispatchSources.get(taskId));
  const [verifiedExistingTarget, setVerifiedExistingTarget] = useState(null);
  const updateExistingSessionTarget = useCallback((targetTaskId, key) => {
    setVerifiedExistingTarget(current => {
      if (!key) return current && (!targetTaskId || current.taskId === targetTaskId) ? null : current;
      if (current?.taskId === targetTaskId && current.key === key) return current;
      return { taskId: targetTaskId, key };
    });
  }, []);
  const [selectedAnchor, setSelectedAnchor] = useState(anchorFromLocation);
  const [selectedApproval, setSelectedApproval] = useState(approvalFromLocation);
  const pendingApprovalScroll = useRef(selectedApproval);
  const [evidenceMessage, setEvidenceMessage] = useState("");
  const [historyOpen, setHistoryOpen] = useState(historyFromLocation);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [projectManagerOpen, setProjectManagerOpen] = useState(false);
  const [pending, setPending] = useState(pendingCommands);
  const [cancelledReturns, setCancelledReturns] = useState(() => client.cancelledQueueReturns.list());
  const [resolvingCancelledReturns, setResolvingCancelledReturns] = useState(() => new Set());
  const [preparingCancel, setPreparingCancel] = useState(null);
  const queueReturns = useRef(new Map());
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
  const [moveDialog, setMoveDialog] = useState(null);
  const [movedSessions, setMovedSessions] = useState(null);
  const [organizeProject, setOrganizeProject] = useState(null);
  const [organizeRefresh, setOrganizeRefresh] = useState(0);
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
  const [reviewPreferences, setReviewPreferences] = useState(() => new Map());
  const reviewPreferencePrefix = workstation.storageKey("review.preference.");
  useEffect(() => {
    function syncPreferences(event) {
      if (event.key === null) setReviewPreferences(new Map());
      else if (event.key.startsWith(reviewPreferencePrefix)) setReviewPreferences(current => {
        const next = new Map(current);
        next.delete(event.key);
        return next;
      });
    }
    window.addEventListener("storage", syncPreferences);
    return () => window.removeEventListener("storage", syncPreferences);
  }, [reviewPreferencePrefix]);
  function reviewPreferenceKey(projectId, isAssistant) {
    if (!bootstrap?.workstationUuid || !projectId) return;
    return reviewPreferencePrefix + JSON.stringify([bootstrap.workstationUuid, projectId, ...(isAssistant ? ["assistant"] : [])]);
  }
  function getReviewPreference(projectId, isAssistant) {
    const key = reviewPreferenceKey(projectId, isAssistant);
    if (!key) return;
    if (reviewPreferences.has(key)) return reviewPreferences.get(key);
    return readReviewPreference(key);
  }
  function onReviewPreference(projectId, isAssistant, value) {
    const key = reviewPreferenceKey(projectId, isAssistant);
    if (!key) return;
    setReviewPreferences(current => new Map(current).set(key, value));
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
  const focusNewTask = useRef(visible && !taskId && !toolsPage && !memoryPage && !personalAgentPage && !historyOpen);
  const [focusRevision, refreshNewTaskFocus] = useState(0);
  const focusPendingNotice = useCallback(details => {
    if (!focusNewTask.current || details.closest("dialog")) return;
    details.open = true;
    details.querySelector("h2").focus();
    focusNewTask.current = false;
  }, []);
  const sidebarToggle = useRef(null);
  const workspaceScroll = useRef(null);
  const selectionStore = useResultSelection(workspaceScroll, taskId);
  const { selectionFor, clearSelection } = selectionStore;
  const taskMissing = taskError?.taskId === taskId && taskError.missing === true;
  const task = !taskMissing && !accessLost && loadedTask?.data.taskId === taskId ? loadedTask.data : null;
  const taskArchived = task?.lifecycle === "archived";
  const taskDraftKey = taskId ? JSON.stringify(["task", taskId]) : null;
  const storedTaskRecovery = dispatchRecoveries.get(taskDraftKey);
  const transientFork = transientSource?.source?.cursorId && !sameDispatchSource(storedTaskRecovery?.source, transientSource.source);
  const taskRecovery = transientFork ? undefined : storedTaskRecovery;
  const sessionMode = useDraftValue(client.dispatchChoiceStore, taskId, choice => choice?.sessionMode);
  const chosenSessionMode = taskRecovery?.sessionMode ?? sessionMode ?? "recent";
  const automatic = chosenSessionMode === "recent" && (taskRecovery
    ? !taskRecovery.source?.resultId && !taskRecovery.source?.forkFromAssignmentId : !transientSource?.explicit);
  const project = task && dispatchTargets(bootstrap).find(item => item.id === task.projectId);
  const taskReviewPreference = getReviewPreference(task?.projectId, project?.kind === "assistant");
  const availableResumeTools = bootstrap?.taskToolIndex.availableToolIds ?? emptyAvailableToolIds;
  const canResumeInProject = !taskArchived && Boolean(project && !project.archived && !project.directoryUnavailable);
  const resumeAvailability = task && bootstrap ? JSON.stringify([Boolean(project), Boolean(project?.archived),
    Boolean(project?.directoryUnavailable), [...new Set(task.assignments.map(item => item.toolId))]
      .filter(id => availableResumeTools.has(id)).sort()]) : null;
  function resumeId(item) {
    return item?.canQueueResume ? item.targetSessionId : item?.sessionId;
  }
  function canResumeAutomatically(item) {
    return !item.review && resumeId(item) && availableResumeTools.has(item.toolId) &&
      (item.canQueueResume || (item.state === "succeeded" && item.canResume === true));
  }
  function hasPendingAfter(sessionIndex, session) {
    return task?.assignments.findLast((item, index) =>
      index > sessionIndex && !item.review && activeStates.has(item.state) &&
      (!session || item.sessionTargetUnconfirmed ||
        item.toolId !== session.toolId || item.targetSessionId !== resumeId(session)));
  }
  const pinnedSource = automatic && (taskRecovery ? taskRecovery.source : transientSource?.source);
  const resumableSessionIndex = canResumeInProject
    ? task.assignments.findLastIndex(canResumeAutomatically) : -1;
  const latestSessionIndex = automatic ? resumableSessionIndex : -1;
  const latestSession = latestSessionIndex >= 0 ? task.assignments[latestSessionIndex] : undefined;
  const autoSession = latestSession && pinnedSource
    ? task.assignments.find(item => item.assignmentId === pinnedSource.assignmentId && canResumeAutomatically(item)) : latestSession;
  const recentChanged = pinnedSource && latestSession &&
    (autoSession?.toolId !== latestSession.toolId || resumeId(autoSession) !== resumeId(latestSession));
  const waitingForRecent = automatic && hasPendingAfter(latestSessionIndex, autoSession);
  const automaticResume = Boolean(autoSession && !recentChanged && !waitingForRecent &&
    typeof task.version === "string" && task.version);
  const dispatchSource = automatic ? automaticResume ? { assignmentId: autoSession.assignmentId } : null
    : taskRecovery ? taskRecovery.source : transientSource?.explicit ? transientSource.source : null;
  const { assignmentId: dispatchAssignmentId, forkFromAssignmentId: dispatchForkId,
    resultId: composerResultId, revisionOfReviewId: draftReviewId } = dispatchSource ?? {};
  const forkSourceRefreshing = Boolean(forkRefreshRequest && forkRefreshRequest.taskId === taskId &&
    forkRefreshRequest.assignmentId === dispatchForkId && loadedTask?.forkRefreshRequest !== forkRefreshRequest);

  function closeTaskHistory() {
    setHistoryOpen(false);
    if (!historyFromLocation()) return;
    const url = new URL(location.href);
    url.searchParams.delete("history");
    const next = url.pathname + url.search + url.hash;
    history.replaceState(history.state, "", next);
    client.setLastUrl(next);
    onRouteChange();
  }

  function setDispatchRecoveries(update) {
    showDispatchRecoveries(client.updateDispatchRecoveries(update));
  }

  function setTransientSourceFor(targetTaskId, source) {
    if (source) client.dispatchSources.set(targetTaskId, source);
    else client.dispatchSources.delete(targetTaskId);
    if (currentTaskId.current === targetTaskId) showTransientSource(source);
  }

  function setTransientSource(source) {
    setTransientSourceFor(currentTaskId.current, source);
  }

  function updateRecovery(key, changes) {
    setDispatchRecoveries(current => {
      const recovery = current.get(key);
      return recovery ? new Map(current).set(key, { ...recovery, ...changes }) : current;
    });
  }

  function removeRevision() {
    const source = withoutRevision(dispatchSource);
    if (taskRecovery) updateRecovery(taskDraftKey, { source });
    else setTransientSource({ ...transientSource, source });
  }

  function pinDraftSource(hasDraft) {
    if (!hasDraft && draftReviewId) { removeRevision(); return; }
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
  }, [taskDraftKey, dispatchAssignmentId]);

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

  const binding = JSON.stringify([workstationKey, bootstrap?.workstationUuid]);
  const scope = JSON.stringify([binding, taskId]);
  const tools = bootstrap?.tools ?? [];
  const toolNames = bootstrap?.taskToolIndex.names ?? emptyToolNames;
  const reviewReasonDrafts = useMemo(() => createReviewReasonDrafts(taskId), [scope, taskId, taskMissing, accessLost]);
  useLayoutEffect(() => {
    // Another tab may remove the shared entry before our write returns its receipt.
    if (!writing) reviewReasonDrafts.retainPending(pending);
  }, [reviewReasonDrafts, pending, writing]);
  const records = task?.assignments;
  const { assignmentsById, results } = useMemo(() => {
    // Cancelled queue entries never ran and their instruction went back to the composer, so reading leaves them out.
    // Turn numbers still count them, matching compact reads and history search.
    const assignments = records?.map((item, index) => ({
      item, turn: item.turn ?? index + 1, toolName: toolNames.get(item.toolId) ?? item.toolId, label: `第 ${item.turn ?? index + 1} 次派发 · ${toolNames.get(item.toolId) ?? item.toolId}`,
    })).filter(entry => !entry.item.cancelledAt) ?? [];
    return {
      assignmentsById: new Map(assignments.map(entry => [entry.item.assignmentId, entry])),
      results: new Map(assignments.flatMap(({ item, label }) =>
        item.result ? [[item.result.resultId, { ...item.result, label, assignmentId: item.assignmentId,
          deliveryEvidence: item.deliveryEvidence, hasMaterial: item.hasMaterial }]] : [],
      )),
    };
  }, [records, toolNames]);
  useLayoutEffect(() => {
    reviewReasonDrafts.observeAssignments(assignmentsById);
  }, [reviewReasonDrafts, assignmentsById]);
  const index = useMemo(() => ({ assignmentsById, results, reader, scope, version: task?.version }),
    [assignmentsById, results, reader, scope, task?.version]);
  useLayoutEffect(() => {
    if (visible && taskId) taskHeading.current?.focus({ preventScroll: true });
  }, [visible, taskId]);

  const reading = useTaskReading({ scope, taskId, task, assignmentsById, results, selectedAnchor, visible,
    workspaceScroll, taskHeading, pushUrl, onRouteChange, client, workstationContent,
    onTakeOver() { pendingApprovalScroll.current = null; } });

  const [aliasesFor] = useState(() => {
    const tables = new Map();
    return key => {
      if (!tables.has(key)) tables.set(key, new Map());
      return tables.get(key);
    };
  });
  const aliases = aliasesFor(scope);
  const sessionsByTask = useMemo(() => taskSessions([...assignmentsById.values()], item =>
    canResumeInProject && !item.review &&
    (item.canQueueResume || (item.state === "succeeded" && item.sessionId && item.canResume !== false)) && availableResumeTools.has(item.toolId), aliases),
  [assignmentsById, canResumeInProject, availableResumeTools, aliases]);
  const projection = useMemo(() => buildCollaboration([...assignmentsById.values()], sessionsByTask, reader, scope, task?.version),
    [assignmentsById, sessionsByTask, reader, scope, task?.version]);
  const graphVisible = useCollaborationVisible(projection, feedbackStore, taskId);
  const { selectedId, main: mainRef, rail: railRef } = reading;
  const readingEntries = projection.entriesFor(selectedId).filter(({ item }) => item.state !== "queued");
  const readingGroup = projection.groupFor(selectedId)?.key;
  // Opening the drawer records the reading position, which needs the lazily loaded conversation.
  const panelReady = Boolean(workstationContent && task);
  const panelToggleRef = useRef(null);
  const panel = useSidePanel({ toggleRef: panelToggleRef, reading, scope, visible: visible && !accessLost && panelReady,
    graph: { exists: projection.nodes.length > 0, visible: graphVisible },
    projectTabs: project && project.kind !== "assistant" && !project.archived ? ["changes", "files"] : [],
    groupOf: id => projection.groupFor(id)?.key, group: readingGroup });
  const evidenceAssignment = panel.tab === "extra" && panel.extra.kind === "evidence" ? panel.extra.id : null;
  const clearTaskReads = useCallback(() => {
    // Invalidate outstanding detail reads before the effect stops polling.
    taskDetailRevision.current++;
    setTask(null);
    reader.clear();
    pendingFeedback.current = null;
    feedbackStore.publish(new Map());
  }, [reader, feedbackStore]);
  const clearMissingTask = useNavigationHandler((id, message) => {
    if (currentTaskId.current !== id) return;
    clearTaskReads();
    setTaskError({ taskId: id, message, missing: true });
  });

  const clearWorkstationReads = useCallback(() => {
    setBootstrap(null);
    clearTaskReads();
    setQueueOpen(false);
    setHistoryOpen(false);
    setArchiveOpen(false);
    setProjectManagerOpen(false);
  }, [clearTaskReads, setArchiveOpen, setProjectManagerOpen]);

  function handleBodyError(error) {
    if (currentTaskId.current !== taskId || !isCurrent()) return;
    if (isMissingTask(error)) return clearMissingTask(taskId, error.message);
    if (!isWorkstationAccessLost(error)) return;
    clearWorkstationReads();
    if (client.isLoginError(error)) setNeedsLogin(true);
    else setConnectionError(error);
  }
  const preserveReading = useNavigationHandler(reading.preserve);
  const { prime, loadSource, observeSource } = useMessageReads({ index, task, projection, reading, workspaceScroll, feedbackStore,
    visible, api, handleBodyError, refresh: invalidateTaskDetail, workstationContent, composerResultId, evidenceAssignment });
  const primeRoute = useNavigationHandler((id, anchor) => {
    if (id && id === taskId && anchor && !history.state?.taskReading?.saved) prime(anchor);
  });

  function selectTask(id, showTools = false, showMemory = false, showPersonalAgent = false) {
    setPersonalAgentPage(showPersonalAgent);
    setToolsPage(showTools);
    setMemoryPage(showMemory);
    if (currentTaskId.current !== id) {
      currentTaskId.current = id;
      pendingFeedback.current = null;
      focusTaskComposer.current = false;
      feedbackStore.publish(new Map());
      setTaskId(id);
      showTransientSource(client.dispatchSources.get(id));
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

  function selectApproval(link) {
    pendingApprovalScroll.current = link;
    setSelectedApproval(link);
  }

  function revealApproval(target, assignmentId, requestId) {
    const pending = pendingApprovalScroll.current;
    const current = approvalFromLocation();
    // A mounted card can report readiness again during polling. Consume this visit once.
    if (!visible || reading.layer || reading.restoring || !isCurrent() || pending !== selectedApproval || pending?.invalid || current?.invalid ||
        pending?.taskId !== taskId || current?.taskId !== taskId ||
        pending?.assignmentId !== assignmentId || current?.assignmentId !== assignmentId ||
        pending?.requestId !== requestId || current?.requestId !== requestId ||
        !workspaceScroll.current?.contains(target) || !target.getClientRects().length) return;
    pendingApprovalScroll.current = null;
    target.scrollIntoView({ block: "start" });
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }

  function navigate(id, showTools = false, anchor = "", toolTarget = null) {
    if (!isCurrent()) return;
    const url = showTools
      ? (toolTarget ? toolsLinkFor(toolTarget.toolId, toolTarget.projectId, anchor) : toolsLink + (anchor ? `#${encodeURIComponent(anchor)}` : ""))
      : id ? taskLink(id, anchor) : newTaskLink + (anchor ? `#${anchor}` : "");
    if (id && currentTaskId.current === id && anchor) {
      prime(anchor);
      reading.enter(url, anchor);
    }
    else if (documentUrl() !== url) {
      reading.capture();
      pushUrl(url);
      reading.reset();
    }
    if (showTools) setToolsTarget(toolTarget ? { toolId: toolTarget.toolId || "", projectId: toolTarget.projectId || "" } : { toolId: "", projectId: "" });
    selectTask(id, showTools);
    setSelectedAnchor(anchor);
    selectApproval(null);
    if (id && anchor) wakeTaskPoll.current?.();
  }

  function navigateAssignment(id, { resultId, childKey, requestId, kind, originalKind, originId, pickSession } = {}) {
    if (!isCurrent() || currentTaskId.current !== taskId) return;
    const anchor = resultId ? `result-${resultId}` : `assignment-${id}`;
    const target = originalKind === "approval" ? (requestId ? `approval-${id}-${requestId}` : `approvals-${id}`) :
      kind === "elicitation" ? `elicitation-${id}-${requestId}` :
      childKey ? `subagent-${id}-${childKey}` :
      originalKind === "steer" ? `feedback-check-${id}` : kind === "needs_check" ? `assignment-check-${id}` : null;
    prime(anchor);
    reading.enter(taskLink(taskId, anchor), anchor, { target, trigger: originId && document.getElementById(originId) || undefined });
    setSelectedAnchor(anchor);
    selectApproval(null);
    if (!assignmentsById.has(id)) invalidateTaskDetail();
    if (pickSession) pickSessionFor(id);
  }

  // Choosing a session from the tabs or the graph also makes it the send target,
  // unless the composer is hidden, holds something a switch would drop, or was set
  // to a new or outside session. The latest session returns to following the latest.
  function pickSessionFor(id) {
    const session = projection.groupFor(id)?.session;
    if (!session?.resumable || session === targetSession || disableForms || !showComposer) return;
    if (taskRecovery || composerResultId || dispatchForkId || draftReviewId) return;
    const following = chosenSessionMode === "recent";
    // After choosing "new" or "existing", tabs switch again once the composer continues a task session.
    if (!following && !targetSession) return;
    if (following && session.key === recentSessionKey &&
      !hasPendingAfter(resumableSessionIndex, task.assignments[resumableSessionIndex])) setTransientSource(undefined);
    else chooseSource({ assignmentId: session.resumable.item.assignmentId }, taskId, { focus: false });
  }

  function focusNewTaskAfterRoute() {
    focusNewTask.current = true;
    refreshNewTaskFocus(value => value + 1);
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

  function openTaskApproval(event, assignmentId, requestId) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (!isCurrent() || !requestId) return;
    const anchor = `assignment-${assignmentId}`;
    const href = taskLink(taskId, anchor, requestId, bootstrap?.workstationUuid);
    prime(anchor);
    reading.enter(href, anchor);
    setSelectedAnchor(anchor);
    selectApproval({ taskId, assignmentId, requestId, workstationUuid: bootstrap?.workstationUuid });
    wakeTaskPoll.current?.();
  }

  useEffect(() => subscribe("task-lifecycle", event => {
    if (event.detail.lifecycle === "deleted") clearMissingTask(event.detail.taskId, "找不到任务");
    setReload(value => value + 1);
  }), [subscribe, clearMissingTask]);

  useEffect(() => {
    if (accessLost) clearWorkstationReads();
  }, [accessLost, clearWorkstationReads]);

  useEffect(() => startBootstrapPolling({
    client, connectionBlocked, overviewActive, overviewAccessLost, setOverviewQueueReady, setBootstrap,
    setConnectionError, setNeedsLogin, followOverviewQueue, visible,
  }), [reload, queueReload, connectionBlocked, visible, overviewActive, overviewAccessLost, followOverviewQueue]);

  useEffect(() => taskMissing ? undefined : startTaskUpdates({
    client, acceptedTitle, bootstrap, bootstrapReady, clearMissingTask, clearWorkstationReads, connectionBlocked,
    currentTaskId, feedbackStore, forkRefreshRequest, pendingFeedback, preserveReading,
    setConnectionError, setNeedsLogin, setTask, setTaskError, taskDetailRevision, taskId, visible, wakeTaskPoll,
  }), [taskId, taskMissing, reload, forkRefreshRequest, bootstrapReady, connectionBlocked, clearMissingTask, clearWorkstationReads, feedbackStore, visible, preserveReading,
    bootstrap?.taskDetailCompact, bootstrap?.toolApprovals]);


  const approvalVisible = bootstrap?.toolApprovals === true;
  const approvalAllowed = approvalVisible && !workstation.targetBinding;
  const localUnlock = bootstrap?.localApprovalUnlock === true && !workstation.targetBinding;
  useLayoutEffect(() => {
    // Missing detail during loading keeps unfinished operations. Confirmed deletion removes them.
    feedbackStore.setScope(binding, { workstationUuid: bootstrap?.workstationUuid, taskId,
      assignments: taskMissing ? [] : task?.assignments, approvalVisible, approvalAllowed, accessLost,
      active: visible && !connectionBlocked && !connectionError && taskError?.taskId !== taskId });
  }, [feedbackStore, binding, taskId, task, taskMissing, approvalVisible, approvalAllowed, accessLost, visible, connectionBlocked, connectionError, taskError]);

  useLayoutEffect(() => {
    if (!task || pendingFeedback.current?.data !== task) return;
    feedbackStore.publish(pendingFeedback.current.snapshot, true);
    pendingFeedback.current = null;
  }, [task, feedbackStore]);

  const archivePending = archiveOpen ? pending.filter(command => taskLifecyclePath.test(command.path)) : [];
  const sidebarPending = pending.filter(command => (sidebarOpen && command.cancelTaskId) ||
    (!archiveOpen && taskLifecyclePath.test(command.path)));
  const workspacePending = pending.filter(command => !sidebarPending.includes(command) && !archivePending.includes(command));
  function focusNewTaskControl() {
    const anchor = activeAnchor();
    if (pendingGroups.some(group => group.anchor === anchor &&
        workspacePending.some(command => canRestoreCommand(command) === group.recoverable))) return false;
    const control = composerInput.current?.element;
    if (!control?.getClientRects().length) return false;
    control.focus({ preventScroll: true });
    return true;
  }

  useLayoutEffect(() => {
    if (visible && !taskId && !toolsPage && !memoryPage && !personalAgentPage && focusNewTask.current && focusNewTaskControl()) {
      focusNewTask.current = false;
    }
  }, [taskId, bootstrap, toolsPage, memoryPage, personalAgentPage, visible, selectedAnchor, focusRevision, pending, workstationContent]);

  useEffect(() => {
    const sync = () => setPending(pendingCommands());
    const stopSync = subscribe("pending", sync);
    const syncCancelled = () => setCancelledReturns(client.cancelledQueueReturns.list());
    const stopCancelledSync = client.subscribeCancelledQueue(syncCancelled);
    sync();
    syncCancelled();
    const syncStorage = event => {
      if (client.cancelledQueueReturns.affectsStorageEvent(event)) syncCancelled();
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
        syncCancelled();
        setReload(value => value + 1);
      }
    };
    const routeChanged = event => {
      if (!isCurrent() || !reading.sync(event)) return;
      const id = taskFromLocation();
      const showTools = toolsFromLocation();
      if (showTools) setToolsTarget(toolsTargetFromLocation());
      const showMemory = memoryFromLocation();
      const showPersonalAgent = personalAgentFromLocation();
      const searchHistory = historyFromLocation();
      setHistoryOpen(searchHistory);
      setArchiveOpen(false);
      setProjectManagerOpen(false);
      selectTask(id, showTools, showMemory, showPersonalAgent);
      if ((event.type === "windrose-launch" || event.type === "windrose-route") && !id && !showTools && !showMemory && !showPersonalAgent && !searchHistory &&
        workspaceView() === "workstation") {
        focusNewTaskAfterRoute();
      }
      const anchor = anchorFromLocation();
      primeRoute(id, anchor);
      setSelectedAnchor(anchor);
      selectApproval(approvalFromLocation());

    };
    window.addEventListener("storage", syncStorage);
    window.addEventListener("pageshow", restore);
    window.addEventListener("popstate", routeChanged);
    window.addEventListener("hashchange", routeChanged);
    window.addEventListener("windrose-route", routeChanged);
    window.addEventListener("windrose-launch", routeChanged);
    return () => {
      stopSync();
      stopCancelledSync();
      window.removeEventListener("storage", syncStorage);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("popstate", routeChanged);
      window.removeEventListener("hashchange", routeChanged);
      window.removeEventListener("windrose-route", routeChanged);
      window.removeEventListener("windrose-launch", routeChanged);
    };
  }, []);

  // An #assignment link can outlive a move. Follow the turn to the task that holds it now.
  const locating = useRef(null);
  // Each turn is followed at most once, so two tasks that both disown it cannot bounce the reader.
  const followed = useRef(new Set());
  const anchorAssignment = task?.taskId === taskId ? /^assignment-(.+)$/.exec(selectedAnchor)?.[1] : undefined;
  const missingAssignment = reading.missing && anchorAssignment;
  // Only a link that never matched here is followed; a turn just moved away keeps the reader in place.
  useLayoutEffect(() => {
    if (anchorAssignment && !reading.missing) locating.current = `${taskId}:${anchorAssignment}`;
  }, [anchorAssignment, reading.missing, taskId]);
  useEffect(() => {
    if (!missingAssignment || !visible || locating.current === `${taskId}:${missingAssignment}` ||
      followed.current.has(missingAssignment)) return;
    locating.current = `${taskId}:${missingAssignment}`;
    const anchor = selectedAnchor;
    let current = true, settled = false;
    api(`/api/assignments/${encodeURIComponent(missingAssignment)}/locate`).then(({ taskId: located }) => {
      settled = true;
      if (!current || !isCurrent() || currentTaskId.current !== taskId || typeof located !== "string" || located === taskId) return;
      followed.current.add(missingAssignment);
      const url = taskLink(located, anchor);
      history.replaceState({ ...history.state, taskReading: undefined }, "", url);
      client.setLastUrl(url);
      onRouteChange();
      reading.reset();
      selectTask(located);
      setSelectedAnchor(anchor);
      selectApproval(null);
    }).catch(() => { settled = true; });
    return () => {
      current = false;
      if (!settled) locating.current = null;
    };
  }, [missingAssignment, visible, taskId]);

  // The move dialog belongs to the task it was opened on; going back or forward closes it.
  useEffect(() => {
    setMoveDialog(current => current && current.openedOn !== taskId ? null : current);
    setMovedSessions(current => current && current.taskId !== taskId ? null : current);
  }, [taskId]);

  useLayoutEffect(() => subscribe("draft-cleared", ({ detail: key }) => {
    const input = composerInput.current;
    if (input?.element?.dataset.draftKey === key) input.write({ instruction: "" });
    showDispatchRecoveries(client.dispatchRecoveries);
    showTransientSource(client.dispatchSources.get(currentTaskId.current));
  }), [client]);

  function dispatchOrigin() {
    const draftKey = composerInput.current?.element?.dataset.draftKey;
    return { taskId: currentTaskId.current, url: documentUrl(), visit: getRouteVisit(), readingVisit: reading.visitNumber(),
      draftKey, draftRevision: drafts.current.get(draftKey)?.revision };
  }

  function originStillOpen(origin) {
    return isCurrent() && currentTaskId.current === origin.taskId &&
      documentUrl() === origin.url && getRouteVisit() === origin.visit && reading.visitNumber() === origin.readingVisit;
  }

  function refreshAfterCancel(affectedTaskId) {
    setQueueReload(value => value + 1);
    onWorkstationUpdate();
    if (affectedTaskId === currentTaskId.current) wakeTaskPoll.current?.();
  }

  // Runs only for a successful queue cancel, so a refused or unsent cancel never touches the composer.
  function onQueueCancelled(receipt, command) {
    const queued = /^\/api\/assignments\/([^/]+)\/cancel$/.exec(command.path);
    if (!queued || typeof receipt.taskId !== "string") return;
    const assignmentId = decodeURIComponent(queued[1]);
    const prepared = queueReturns.current.get(assignmentId);
    queueReturns.current.delete(assignmentId);
    void returnCancelledDispatch(receipt.taskId, assignmentId, prepared, command.workstationUuid);
  }

  function draftSnapshot(key) {
    const existing = drafts.current.get(key);
    const previous = client.dispatchRecoveries.get(key);
    const editor = composerInput.current?.element;
    const activeForm = editor?.dataset.draftKey === key ? editor.closest("form") : null;
    return {
      revision: existing?.revision ?? null,
      recoveryKey: previous?.key ?? null,
      source: activeForm ? dispatchSource : null,
      sessionId: activeForm?.elements.namedItem("sessionId")?.value ?? "",
    };
  }

  function sameDraftSnapshot(before, after) {
    return Boolean(before) &&
      before.revision === after.revision &&
      before.recoveryKey === after.recoveryKey &&
      sameDispatchSource(before.source, after.source) &&
      before.sessionId === after.sessionId;
  }

  // Whether restoring `command` into the draft at `key` would replace something the user has there.
  function draftReplacementConflict(command, key, source = null) {
    const { instruction, instructionParts, fileReferenceBinding } = command.input;
    const content = { instruction, instructionParts, fileReferenceBinding };
    const existing = drafts.current.get(key);
    const sameImage = existing?.image && command.draft?.imageDraftId &&
      imageDraftIds.get(existing.image.file) === command.draft.imageDraftId;
    const previous = client.dispatchRecoveries.get(key);
    const editor = composerInput.current?.element;
    const activeForm = editor?.dataset.draftKey === key ? editor.closest("form") : null;
    const previousSource = previous ? previous.source : activeForm ? dispatchSource : null;
    const previousSession = previous?.sessionId || activeForm?.elements.namedItem("sessionId")?.value;
    // A bare session choice (from a tab, the graph or "continue") holds nothing a recovery would lose.
    const bareSession = previousSource && Object.keys(previousSource).length === 1 && Boolean(previousSource.assignmentId);
    const emptyDefault = !previous && (automatic || bareSession) && !existing?.instruction && !existing?.image && !previousSession;
    const replacesSource = previousSource && !emptyDefault && !sameDispatchSource(previousSource, source);
    return Boolean(existing?.instruction && !sameDraftInstruction(existing, content) || existing?.image && !sameImage ||
      replacesSource || previousSession);
  }

  const replaceDraftQuestion = "取回将替换当前草稿中不同的指令、截图或派发来源。继续吗？";

  async function restoreDraft(command, key, { source = null, preconfirmed = false } = {}) {
    const { instruction, instructionParts, fileReferenceBinding } = command.input;
    const content = { instruction, instructionParts, fileReferenceBinding };
    const existing = drafts.current.get(key);
    const sameImage = existing?.image && command.draft?.imageDraftId &&
      imageDraftIds.get(existing.image.file) === command.draft.imageDraftId;
    if (!preconfirmed && draftReplacementConflict(command, key, source) && !window.confirm(replaceDraftQuestion)) return false;
    if (command.key) {
      const pending = pendingCommands();
      if (!pending.some(item => item.key === command.key)) {
        setPending(pending);
        return false;
      }
    }
    draftRestoreGenerations.current.set(key, crypto.randomUUID());
    const contextReview = pendingContextReview(command);
    const stagedDrafts = new Map(existing ? [[key, existing]] : []);
    const restored = setDraft(stagedDrafts, key, { ...content,
      ...(!sameImage ? { image: undefined } : {}),
      ...(contextReview ? { contextReview } : {}),
    });
    if (command.contextRecovery === "context-unavailable") {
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
      let saved;
      try {
        saved = await Promise.all(writes);
      } catch {
        setMessage("浏览器无法保存需重新确认的草稿。原派发仍可取回。");
        return false;
      }
      if (!saved.every(Boolean) || !draftStillCurrent()) {
        setMessage("取回期间当前草稿已修改。原派发仍可取回。");
        return false;
      }
    } else if (!source?.cursorId && keepTextDrafts()) {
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

  function recoveryKeyFor(command, id, projectId, source) {
    const key = id ? JSON.stringify(["task", id]) : projectDraftKey(projectId, bootstrap?.workstationUuid,
      command.input.kind === "assistant");
    return id && source?.cursorId ? forkPointDraftKey(id, source) : key;
  }

  async function recoverDispatch(command, id, projectId, source, {
    fromFailed = false, fromUnconfirmed = false, reselectMaterial = false, handoff = false, unconfirmedFork = false, cancelled = false,
    preconfirmed = false, stay = false, origin,
  } = {}) {
    const recoveryDraftKey = recoveryKeyFor(command, id, projectId, source);
    if (!await restoreDraft(command, recoveryDraftKey, { source, preconfirmed }) || (origin && !originStillOpen(origin))) return false;
    // `stay` writes another task's draft in place; the user finds it when they open that task.
    const switchingTask = !stay && currentTaskId.current !== id;
    if (switchingTask) navigate(id);
    if (source?.cursorId && id) {
      const previous = client.dispatchSources.get(id);
      setTransientSourceFor(id, { source, explicit: true,
        beforeFork: previous?.source?.cursorId ? previous.beforeFork : previous });
    } else if (id && client.dispatchSources.get(id)?.source?.cursorId) {
      // The new task recovery owns the composer. The fork's separate draft remains available.
      setTransientSourceFor(id, undefined);
    }
    if ((isForkCommand(command) || cancelled) && source?.forkFromAssignmentId && (!stay || currentTaskId.current === id)) {
      setForkRefreshRequest({ taskId: id, assignmentId: source.forkFromAssignmentId });
    }
    // A cancelled queue entry still names the session it was sent to; keep that choice.
    const keptSession = cancelled && !source && command.targetSessionId ? command.targetSessionId : "";
    const sessionMode = isRecentCommand(command) ? "recent"
      : keptSession || command.input.sessionId || command.input.reselectSession ? "existing" : "new";
    setDispatchRecoveries(current => new Map(current).set(recoveryDraftKey, {
      key: crypto.randomUUID(), input: command.input, source, toolId: command.input.toolId, handoff,
      ...(command.input.composerSettings && { modelTarget: modelRecoveryTarget({
        workstationUuid: command.workstationUuid ?? bootstrap?.workstationUuid,
        toolId: command.input.toolId, sessionMode, sessionId: command.input.sessionId ?? command.targetSessionId, source,
      }) }),
      requireImage: Boolean(command.input.imageId || command.hadImage),
      withoutContext: command.contextRecovery === "context-unavailable",
      ...(command.contextRecovery === "context-unavailable" ? { withoutContextWorkstationUuid: bootstrap?.workstationUuid ?? null } : {}),
      requiresContextReview: ["preview-stale", "identity-changed"].includes(command.contextRecovery),
      sessionMode, sessionId: keptSession,
    }));
    if (!id) setRecoveryProject({ id: projectId, kind: command.input.kind });
    const elsewhere = stay && currentTaskId.current !== id;
    if (switchingTask) focusTaskComposer.current = true;
    else if (!elsewhere) focusComposer();
    setMessage(cancelled && elsewhere ? "已取消排队派发，原指令已放回原任务的输入框。"
      : cancelled ? "已取消排队，原指令已放回输入框。"
      : unconfirmedFork ? "已取回分叉草稿。原派发的受理状态仍未确认。"
      : fromUnconfirmed ? `已取回派发草稿。旧执行可能仍在修改原项目。${reselectMaterial ? "原交接材料需重新选择。" : ""}`
      : fromFailed ? "已取回失败派发。原派发可能已产生文件或其他副作用，请检查后再提交。"
      : "已取回派发草稿。请核对来源、工具和截图后再提交。", { tone: unconfirmedFork ? "error" : "status" });
    return true;
  }

  function restoreFailedDispatch(item, mode) {
    if (busy) return;
    const plan = dispatchRecoveryPlan(item, mode);
    if (plan) void recoverDispatch(plan.command, plan.id, plan.projectId, plan.source, plan.options);
  }

  // The draft a recovery would write, without touching the composer yet.
  function dispatchRecoveryPlan(item, mode, { detail = task, cancelled = false, alreadyCancelled = false } = {}) {
    const fromUnconfirmed = item.state === "needs_check";
    if (!detail || (!cancelled && !canRecoverAssignment(item) && (!fromUnconfirmed || item.review || mode))) return null;
    const project = projects.find(entry => entry.id === detail.projectId);
    if (!project) {
      if (!alreadyCancelled) setMessage(cancelled ? "原项目已不可用，排队未取消。可复制本轮指令。" : "原项目已不可用。可复制本轮指令。");
      return null;
    }
    if (cancelled && !mode && item.externalHandoff) {
      const { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings } = item;
      return {
        command: { input: { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings } },
        id: null,
        projectId: detail.projectId,
        source: null,
        externalHandoff: {
          projectId: detail.projectId,
          ...(project.kind === "assistant" ? { kind: "assistant" } : {}),
          toolId,
          workstationUuid: bootstrap?.workstationUuid ?? null,
          material: item.externalHandoff,
        },
        options: { fromFailed: false, fromUnconfirmed: false, cancelled: true, reselectMaterial: false, handoff: false },
      };
    }
    const originalSource = item.sourceResultId ? { resultId: item.sourceResultId, range: item.sourceRange,
      ...(item.sourceRange === undefined ? { unknownRange: true } : {}) }
      : !fromUnconfirmed && item.resumeFromAssignmentId ? { assignmentId: item.resumeFromAssignmentId } : null;
    const handoff = mode === "handoff";
    const fork = mode === "fork";
    if (fork && (!item.canFork || item.forkStatus === "unknown")) return null;
    // A fixed attachment or explicit result range belongs to its original result.
    const keepHandoffSource = handoff && item.sourceResultId &&
      (item.hasMaterial || item.sourceRange || item.sourceRange === undefined);
    const latestResult = handoff && !keepHandoffSource
      ? detail.assignments.findLast(entry => entry.state === "succeeded" && entry.result)?.result : null;
    const rejectedFork = (item.forkStatus === "rejected" || cancelled) && !mode;
    const forkRoot = item.forkFromAssignmentId && item.forkFromAssignmentId !== item.assignmentId
      ? detail.assignments.find(entry => entry.assignmentId === item.forkFromAssignmentId) : null;
    const cursorFork = Boolean(rejectedFork && item.forkDeliveredFromAssignmentId && item.forkCursorId &&
      forkRoot?.forkStatus !== "created");
    const recoveryFork = Boolean(cancelled && !mode && !cursorFork && item.forkFromAssignmentId);
    const crossTaskFork = Boolean(cursorFork && item.sourceTasks?.fork?.taskId &&
      item.sourceTasks.fork.taskId !== detail.taskId);
    const source = cursorFork
      ? {
        forkFromAssignmentId: item.forkDeliveredFromAssignmentId,
        cursorId: item.forkCursorId,
        ...(crossTaskFork ? { target: { taskId: detail.taskId, title: taskDisplayTitle(detail) } } : {}),
      }
      : recoveryFork ? { forkFromAssignmentId: item.forkFromAssignmentId }
      : fork ? { forkFromAssignmentId: item.assignmentId }
      : handoff && !keepHandoffSource ? latestResult && { resultId: latestResult.resultId }
      : originalSource;
    if (source && source === originalSource && item.revisionOfReviewId && !fromUnconfirmed) {
      source.revisionOfReviewId = item.revisionOfReviewId;
      source.revisionQuoteRange = item.revisionQuoteRange;
    }
    const reuseMaterial = item.hasMaterial && source?.resultId === item.sourceResultId &&
      (!fromUnconfirmed || bootstrap?.capabilities?.assignmentRecovery === true);
    const { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings } = item;
    return { command: { input: { instruction, instructionParts, fileReferenceBinding, toolId, modelId, reasoningEffort, sessionOptions, composerSettings,
      ...(reuseMaterial ? { material: { reuseFromAssignmentId: item.assignmentId } } : {}),
      reselectSession: !mode && !fromUnconfirmed && !cursorFork && !recoveryFork && item.resumed && !item.resumeFromAssignmentId },
      targetSessionId: mode || fromUnconfirmed || cursorFork || recoveryFork ? undefined : item.targetSessionId, hadImage: Boolean(item.image) },
    id: crossTaskFork ? item.sourceTasks.fork.taskId : detail.taskId, projectId: detail.projectId, source, options: { fromFailed: !cancelled, fromUnconfirmed, cancelled,
      reselectMaterial: item.hasMaterial && !reuseMaterial, handoff } };
  }

  const replaceExternalDraftQuestion = "当前窗口中还有未提交的跨机交接草稿。是否替换它？";

  function restoreExternalHandoffDraft(plan, { stay = false, preconfirmed = false } = {}) {
    const previous = client.externalDraft;
    if (!preconfirmed && previous && !window.confirm(replaceExternalDraftQuestion)) return false;
    if (previous) {
      const previousKey = JSON.stringify(["external", previous.key, previous.projectId]);
      client.clearExternalDraft(previousKey);
    }
    const nextExternal = { ...plan.externalHandoff, key: crypto.randomUUID() };
    const nextKey = JSON.stringify(["external", nextExternal.key, nextExternal.projectId]);
    const { instruction, instructionParts, fileReferenceBinding, toolId, composerSettings } = plan.command.input;
    setDraft(drafts.current, nextKey, { instruction, instructionParts, fileReferenceBinding });
    setDispatchRecoveries(current => new Map(current).set(nextKey, {
      key: crypto.randomUUID(),
      input: plan.command.input,
      source: null,
      toolId,
      handoff: false,
      ...(composerSettings && { modelTarget: modelRecoveryTarget({
        workstationUuid: plan.externalHandoff.workstationUuid ?? bootstrap?.workstationUuid,
        toolId, sessionMode: "new",
      }) }),
      requireImage: false,
      withoutContext: false,
      requiresContextReview: false,
      sessionMode: "new",
      sessionId: "",
    }));
    client.setExternalDraft(nextExternal);
    const onNewTask = currentTaskId.current === null && !toolsPage && !memoryPage && !personalAgentPage;
    const switchingTask = !stay && !onNewTask;
    if (switchingTask) navigate(null);
    if (switchingTask) focusTaskComposer.current = true;
    else if (!stay || onNewTask) focusComposer();
    setMessage(stay && !onNewTask
      ? "已取消排队派发，原指令和交接材料已放回新任务输入框。"
      : "已取消排队，原指令和交接材料已放回新任务输入框。", { tone: "status" });
    return true;
  }

  // A queued dispatch never reached the tool, so cancelling it hands its instruction back to the composer.
  // Reading the original and settling any draft replacement happen before the cancel is sent; the composer is
  // written only once the cancel succeeds. A failed read, a declined replacement or a failed cancel leaves both
  // the queue entry and the composer as they were.
  async function queuedDispatchPlan(taskId, assignmentId, { alreadyCancelled = false } = {}) {
    let detail = task?.taskId === taskId ? task : null;
    let item = detail?.assignments.find(entry => entry.assignmentId === assignmentId);
    if (typeof item?.instruction !== "string" || (item.hasExternalHandoff && !item.externalHandoff)) {
      try {
        detail = await api(`/api/tasks/${encodeURIComponent(taskId)}`);
      } catch (error) {
        return { problem: alreadyCancelled ? (error.message || "未能读取原指令。")
          : `未能读取原指令，排队未取消。${error.message ?? ""}` };
      }
      item = detail?.assignments?.find(entry => entry.assignmentId === assignmentId);
    }
    // Reviews are not composer drafts; they are cancelled without a restore.
    if (item?.review) return { review: true };
    if (!item || typeof item.instruction !== "string") {
      return { problem: alreadyCancelled ? "未能读取原指令。" : "未能读取原指令，排队未取消。" };
    }
    if (item.hasExternalHandoff && !item.externalHandoff) {
      return { problem: alreadyCancelled ? "未能读取跨机交接材料。" : "未能读取跨机交接材料，排队未取消。" };
    }
    if (alreadyCancelled && !projects.some(project => project.id === detail.projectId)) {
      return { projectMissing: true, problem: "原项目已不可用。" };
    }
    const plan = dispatchRecoveryPlan(item, undefined, { detail, cancelled: true, alreadyCancelled });
    return plan ? { plan } : { problem: "" };
  }

  async function returnCancelledDispatch(taskId, assignmentId, prepared, workstationUuid) {
    const targetWorkstation = workstationUuid ?? bootstrap?.workstationUuid ?? null;
    if (prepared) {
      if (prepared.externalHandoff) {
        const currentExternalKey = client.externalDraft?.key ?? null;
        if (currentExternalKey !== prepared.externalDraftKeyBeforeCancel && client.externalDraft) {
          client.cancelledQueueReturns.save({
            taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
          }, prepared);
          setMessage("已取消排队，但已有新的跨机交接草稿。原指令和交接材料已保留，可随时取回。", { tone: "status" });
          return;
        }
        if (restoreExternalHandoffDraft(prepared, { preconfirmed: true, stay: false })) {
          client.cancelledQueueReturns.remove(assignmentId);
        }
        return;
      }
      const { command, id, projectId, source, draftKey, draftBeforeCancel } = prepared;
      const unchanged = sameDraftSnapshot(draftBeforeCancel, draftSnapshot(draftKey));
      if (!unchanged && draftReplacementConflict(command, draftKey, source)) {
        client.cancelledQueueReturns.save({
          taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
        }, prepared);
        setMessage("已取消排队，但输入框已有新内容。原指令已保留，可随时取回。", { tone: "status" });
        return;
      }
      const restored = await recoverDispatch(command, id, projectId, source,
        { ...prepared.options, preconfirmed: true, stay: false });
      if (restored) client.cancelledQueueReturns.remove(assignmentId);
      else client.cancelledQueueReturns.save({
        taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
      }, prepared);
      return;
    }
    // Persist before reading so a reload or read failure after delayed cancel confirmation never loses recovery.
    client.cancelledQueueReturns.save({
      taskId, assignmentId, workstationUuid: targetWorkstation, reason: "pending-read",
    });
    setResolvingCancelledReturns(current => new Set(current).add(assignmentId));
    await (async () => {
      const result = await queuedDispatchPlan(taskId, assignmentId, { alreadyCancelled: true });
      if (result.review) {
        client.cancelledQueueReturns.remove(assignmentId);
        return;
      }
      if (!result.plan) {
        client.cancelledQueueReturns.save({
          taskId, assignmentId, workstationUuid: targetWorkstation,
          reason: result.projectMissing ? "project-unavailable" : "read-failed",
          problem: result.problem,
        });
        setMessage(`已取消排队派发，${result.projectMissing ? "原项目暂不可用" : "但未能读取原指令"}。可在上方重试取回。`);
        return;
      }
      if (result.plan.externalHandoff) {
        if (client.externalDraft) {
          client.cancelledQueueReturns.save({
            taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
          }, result.plan);
          setMessage("已取消排队派发，但当前已有未提交的跨机交接草稿。原指令和交接材料已保留，可随时取回。", { tone: "status" });
          return;
        }
        if (restoreExternalHandoffDraft(result.plan, { preconfirmed: true, stay: true })) {
          client.cancelledQueueReturns.remove(assignmentId);
        }
        return;
      }
      const { command, id, projectId, source } = result.plan;
      const draftKey = recoveryKeyFor(command, id, projectId, source);
      if (draftReplacementConflict(command, draftKey, source)) {
        client.cancelledQueueReturns.save({
          taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
        }, result.plan);
        setMessage("已取消排队派发，但原任务输入框已有其他内容。原指令已保留，可随时取回。", { tone: "status" });
        return;
      }
      // Confirmed later by a background receipt check: write the original task's draft without leaving the
      // current page.
      const restored = await recoverDispatch(command, id, projectId, source,
        { ...result.plan.options, preconfirmed: true, stay: true });
      if (restored) client.cancelledQueueReturns.remove(assignmentId);
      else client.cancelledQueueReturns.save({
        taskId, assignmentId, workstationUuid: targetWorkstation, reason: "draft-changed",
      }, result.plan);
    })().finally(() => {
      setResolvingCancelledReturns(current => {
        if (!current.has(assignmentId)) return current;
        const next = new Set(current);
        next.delete(assignmentId);
        return next;
      });
    });
  }

  async function restoreCancelledReturn(record) {
    if (busy || preparingCancel) return;
    setPreparingCancel(record.assignmentId);
    await (async () => {
      let plan = client.cancelledQueueReturns.planOf(record.assignmentId);
      if (!plan) {
        const result = await queuedDispatchPlan(record.taskId, record.assignmentId, { alreadyCancelled: true });
        if (result.review) {
          client.cancelledQueueReturns.remove(record.assignmentId);
          return;
        }
        if (!result.plan) {
          client.cancelledQueueReturns.save({
            ...record,
            reason: result.projectMissing ? "project-unavailable" : "read-failed",
            problem: result.problem,
          });
          setMessage(result.projectMissing ? "原项目暂不可用，原指令仍已保留。"
            : `未能读取原指令，请稍后重试。${result.problem ?? ""}`);
          return;
        }
        plan = result.plan;
        client.cancelledQueueReturns.save({ ...record, reason: "draft-changed", problem: undefined }, plan);
      }
      const restored = plan.externalHandoff
        ? restoreExternalHandoffDraft(plan, { preconfirmed: false, stay: false })
        : await recoverDispatch(plan.command, plan.id, plan.projectId, plan.source,
          { ...plan.options, preconfirmed: false, stay: false });
      if (restored) client.cancelledQueueReturns.remove(record.assignmentId);
    })().finally(() => setPreparingCancel(null));
  }

  function discardCancelledReturn(record) {
    if (!window.confirm("放弃取回这条已取消排队的原指令？")) return;
    client.cancelledQueueReturns.remove(record.assignmentId);
  }

  async function cancelAssignment(assignmentId, affectedTaskId) {
    if (busy || preparingCancel) return;
    setPreparingCancel(assignmentId);
    await cancelQueued(assignmentId, affectedTaskId).finally(() => {
      queueReturns.current.delete(assignmentId);
      setPreparingCancel(null);
    });
  }

  async function cancelQueued(assignmentId, affectedTaskId) {
    const origin = dispatchOrigin();
    const result = await queuedDispatchPlan(affectedTaskId, assignmentId);
    if (!originStillOpen(origin)) return;
    if (result.problem !== undefined) {
      if (result.problem) setMessage(result.problem);
      return;
    }
    if (result.plan) {
      if (result.plan.externalHandoff) {
        if (client.externalDraft && !window.confirm(replaceExternalDraftQuestion)) {
          setMessage("已保留排队，输入框未改动。", { tone: "status" });
          return;
        }
        queueReturns.current.set(assignmentId, {
          ...result.plan,
          externalDraftKeyBeforeCancel: client.externalDraft?.key ?? null,
        });
      } else {
        const { command, id, projectId, source } = result.plan;
        const draftKey = recoveryKeyFor(command, id, projectId, source);
        if (draftReplacementConflict(command, draftKey, source) &&
            !window.confirm(replaceDraftQuestion)) {
          setMessage("已保留排队，输入框未改动。", { tone: "status" });
          return;
        }
        queueReturns.current.set(assignmentId, {
          ...result.plan,
          draftKey,
          draftBeforeCancel: draftSnapshot(draftKey),
        });
      }
    }
    const path = cancelPath(assignmentId);
    // An earlier cancel still awaiting its receipt is reported by submit itself.
    const reportedBySubmit = pendingCommands().some(command => command.path === path);
    let sent = false;
    await submit(path, {}, "取消排队", undefined, affectedTaskId, () => { sent = true; });
    if (!sent && !reportedBySubmit) setMessage("排队未取消，有其他请求正在处理或待核对。请稍后重试。");
  }

  const canRestoreHere = useNavigationHandler((origin, id) => !(taskMissing && taskId === id) && originStillOpen(origin));
  function restorePendingDispatch(command) {
    return restorePendingDispatchCommand({
      client, bootstrap, clearMissingTask, currentTaskId, dispatchOrigin, forkRefreshRequest, invalidateTaskDetail, originStillOpen: canRestoreHere,
      projects, recoverDispatch, setBusy, setMessage, setTask,
    }, command);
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

  function reportPreferenceFailure(text, toolId, projectId, origin, kind) {
    if (toolsPage && originStillOpen(origin)) setMessage(text, { preferences: { toolId: decodeURIComponent(toolId), projectId, kind } });
    else if (originStillOpen(origin)) setMessage(text);
    else notifyError(`保存工具默认设置失败。${text}`);
  }

  function copyText(text, message = "已复制原指令。", report) {
    return copyWorkspaceText({
      dispatchOrigin, originStillOpen,
    }, text, message, report);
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

  function send(command, checkOnly = false, origin = dispatchOrigin(), { fresh = false, automatic = false } = {}) {
    return sendPendingCommand({
      client, acceptedTitle, automaticReceiptChecks, clearMissingTask, composerInput, currentTaskId, dispatchOrigin,
      getRouteVisit, invalidateTaskDetail, onTaskLifecycleChange, onWorkstationUpdate, originStillOpen,
      readReceiptTarget, receiptTarget, refreshAfterAutomaticReceipts, refreshAfterCancel, onQueueCancelled, reportPreferenceFailure,
      setAcceptance, setBusy, setCancelMessage, setDispatchNotice, setMessage, setNeedsLogin, setQueueReload,
      setReload, setTask, wakeTaskPoll, reviewReasonDrafts,
      onAccepted(receipt, navigateAccepted) {
        if (!navigateAccepted || !receipt.taskId) return;
        // A queued follow-up can disappear immediately when appended. Keep the
        // reader anchored to the live turn, and keep an explicit parallel target.
        const sourceId = command.input?.resumeFromAssignmentId;
        const session = sessionsByTask.byAssignment.get(sourceId);
        const live = session?.entries.findLast(({ item }) => liveStates.has(item.state));
        if (receipt.taskId === taskId && live) {
          if (!automaticResume) setTransientSource({ source: { assignmentId: sourceId }, explicit: true });
          if (sessionsByTask.byAssignment.get(selectedId) !== session || assignmentsById.get(selectedId)?.item.state === "queued") navigateAssignment(live.item.assignmentId);
          invalidateTaskDetail();
          return;
        }
        if (receipt.taskId === taskId && receipt.assignmentId) navigateAssignment(receipt.assignmentId);
        else navigate(receipt.taskId);
      },
    }, command, checkOnly, origin, { fresh, automatic });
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

  function submit(path, input, label, snapshot, cancelTaskId, onPending) {
    return submitCommand({
      client, bootstrap, busy, dispatchOrigin, pendingDispatchCandidate, pendingDispatchProblem, onPending,
      reportPreferenceFailure, send, setBusy, setCancelMessage, setMessage, setNeedsLogin, setPending, setReload,
    }, path, input, label, snapshot, cancelTaskId);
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

  // The workstation deletes only archived tasks, so an active one is archived first.
  async function deleteTask(entry) {
    const archived = entry.lifecycle === "archived";
    if (!window.confirm(deleteTaskPrompt(taskDisplayTitle(entry), archived))) return;
    const path = `/api/tasks/${encodeURIComponent(entry.taskId)}/lifecycle`;
    if (!archived) {
      const receipt = await submit(path, { action: "archive" }, taskLifecycleActions.archive.label);
      if (receipt?.lifecycle !== "archived") return;
    }
    const receipt = await submit(path, { action: "delete" }, taskLifecycleActions.delete.label);
    if (!archived && receipt?.lifecycle !== "deleted") notifyError("任务已归档，删除未完成。可在「已归档任务」中删除或恢复。");
  }

  async function renameTask(targetId, title, expectedTitle) {
    const result = await submit(`/api/tasks/${encodeURIComponent(targetId)}/title`, { title, expectedTitle }, "保存任务标题");
    if (result?.title === title) return result;
    throw new Error(result?.message ?? "标题保存未确认，请核对请求后重试。");
  }

  function openMove(assignmentId) {
    if (!task) return;
    const key = taskSegments(visibleAssignments(task)).segmentOf.get(assignmentId);
    setMoveDialog({ mode: "move", taskId: task.taskId, projectId: task.projectId, keys: key ? [key] : [], openedOn: taskId });
  }

  function openMerge(entry) {
    setMoveDialog({ mode: "merge", taskId: entry.taskId, projectId: entry.projectId, title: taskDisplayTitle(entry), openedOn: taskId });
  }

  // The dialog lists every segment of the task; it starts with the chosen one checked.
  function moveSegments() {
    if (task?.taskId !== moveDialog?.taskId) return [];
    const { segments } = taskSegments(visibleAssignments(task));
    const nameOf = segment => {
      const first = segment.items.find(item => !item.review) ?? segment.items[0];
      const session = sessionsByTask.byAssignment.get(first.assignmentId);
      return session ? `${session.name} · ${session.toolName}` : assignmentsById.get(first.assignmentId)?.label ?? "派发";
    };
    return segments.map(segment => {
      const first = segment.items.find(item => !item.review) ?? segment.items[0];
      const parent = segment.forkParent && segment.forkParent !== segment.key && segments.find(item => item.key === segment.forkParent);
      const instruction = typeof first.instruction === "string" ? shortTitle(first.instruction) : "";
      return { key: segment.key, label: nameOf(segment), blocked: segment.blocked,
        note: [parent && `分叉自${nameOf(parent)}`, instruction].filter(Boolean).join(" · ") };
    });
  }

  async function submitMove(dialog, { target, sessionKeys }) {
    const merge = dialog.mode === "merge";
    // Read just before writing: other sessions of the task keep bumping its version while they run.
    const ids = [dialog.taskId, ...(target.new ? [] : [target.taskId])];
    const { tasks: [source, existing] } = await api(`/api/tasks/versions?${new URLSearchParams({ ids })}`);
    let apiTarget;
    if (target.new) {
      const title = target.title.trim();
      apiTarget = { new: title ? { title } : {} };
    } else {
      if (existing.lifecycle !== "active" || existing.projectId !== dialog.projectId) return { message: "目标任务已归档或不在同一项目，请重新选择。" };
      apiTarget = { taskId: target.taskId, expectedTaskVersion: existing.resumeVersion };
    }
    const expectedTaskVersion = source.resumeVersion;
    const path = `/api/tasks/${encodeURIComponent(dialog.taskId)}/${merge ? "merge" : "sessions/move"}`;
    const receipt = await submit(path, { ...(merge ? {} : { sessionKeys }), target: apiTarget, expectedTaskVersion },
      merge ? "并入任务" : "移动会话");
    if (typeof receipt?.targetTaskId !== "string") return receipt?.message ? receipt : { message: "有请求正在提交或待核对，请稍后重试。" };
    applyMoveReceipt(receipt, `${merge ? "已并入" : "已移到"}任务「${shortTitle(target.new ? target.title || "新任务" : target.title) || "已选任务"}」`);
  }

  // A send target among turns that left the task goes back to the default (or to where a fork
  // started from). The draft text stays; a fork draft joins the task draft.
  function resetMovedTargets({ moved, sessions }, owners) {
    if (!moved.size) return;
    const taskKey = JSON.stringify(["task", currentTaskId.current]);
    if (sourceMoved(transientSource?.source, moved, owners)) {
      const fork = transientSource.source.cursorId ? transientSource.source : undefined;
      const before = fork ? transientSource.beforeFork : undefined;
      if (fork) {
        const from = forkPointDraftKey(currentTaskId.current, fork);
        const editor = composerInput.current;
        const draft = editor?.element?.dataset.draftKey === from ? editor.read() : drafts.current.get(from);
        if (draft?.instruction) {
          setDraft(drafts.current, taskKey, appendDraftInstruction(drafts.current.get(taskKey), draft));
          setDraft(drafts.current, from, { instruction: "", instructionParts: undefined, fileReferenceBinding: undefined });
        }
      }
      setTransientSource(before && !sourceMoved(before.source, moved, owners) ? before : undefined);
    }
    if (taskRecovery && sourceMoved(taskRecovery.source, moved, owners)) {
      updateRecovery(taskKey, { source: null, sessionMode: "recent", sessionId: "" });
    }
    // A session picked from the session list is reset inside the composer.
    if (sessions.size) setMovedSessions({ taskId: currentTaskId.current, keys: sessions });
  }

  // After any move (manual or a confirmed PA suggestion) the page stays on the source task.
  function applyMoveReceipt(receipt, message) {
    if (receipt.taskId === currentTaskId.current) {
      const moved = new Set(receipt.assignmentIds);
      const assignments = task?.taskId === receipt.taskId ? task.assignments : [];
      const previous = taskTurns(assignments);
      const owners = new Map([...previous.owners, ...[...results].map(([id, result]) => [id, result.assignmentId])]);
      resetMovedTargets({ moved, sessions: turnsGone(previous, taskTurns(assignments.filter(item => !moved.has(item.assignmentId)))).sessions }, owners);
      // Reading stays in this task rather than following the moved turn.
      const [, kind, id] = /^(assignment|result)-(.+)$/.exec(selectedAnchor) ?? [];
      if (moved.has(kind === "result" ? owners.get(id) : id)) {
        const url = taskLink(receipt.taskId);
        history.replaceState({ ...history.state, taskReading: undefined }, "", url);
        client.setLastUrl(url);
        onRouteChange();
        reading.reset();
        setSelectedAnchor("");
      }
    }
    setAcceptance({ taskId: receipt.targetTaskId, url: documentUrl(), visit: getRouteVisit(), actionLabel: "前往", message });
  }

  function applyOrganizeReceipt(proposal, receipt) {
    applyMoveReceipt(receipt, `已按 PA 建议${organizeSummary(proposal).replace(/^把/, "将")}`);
    setOrganizeRefresh(value => value + 1);
    setReload(value => value + 1);
  }

  // Changing where a cursor fork lands opens another draft; it starts with the current text.
  function chooseForkTarget(target) {
    const current = transientSource?.source;
    if (!current?.cursorId) return;
    const { target: previous, ...rest } = current;
    const next = target ? { ...rest, target } : rest;
    const from = forkPointDraftKey(taskId, current);
    const to = forkPointDraftKey(taskId, next);
    const editor = composerInput.current;
    const draft = editor?.element?.dataset.draftKey === from ? editor.read() : drafts.current.get(from);
    if (from !== to && draft?.instruction && !drafts.current.get(to)?.instruction) {
      setDraft(drafts.current, to, { instruction: draft.instruction, instructionParts: draft.instructionParts,
        fileReferenceBinding: draft.fileReferenceBinding });
    }
    setTransientSource({ ...transientSource, source: next });
  }

  const canCompileContext = contextCapability(bootstrap);
  const { canOpen: canOpenPersonalAgent, organizeProjectIds } = paAccess(bootstrap, workstation);
  const paApi = useMemo(() => createPaApi(api, bootstrap?.workstationUuid), [api, bootstrap?.workstationUuid]);
  const memoryAccess = {
    api, workstation, workstationUuid: bootstrap?.workstationUuid,
    writable: bootstrap?.capabilities?.memoryWrites === true,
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
  function openPersonalAgent() {
    if (!isCurrent()) {
      if (mounted.current && isActiveClient(client)) onNavigateWorkstation(personalAgentLink);
      return;
    }
    focusNewTask.current = false;
    if (documentUrl() !== personalAgentLink) pushUrl(personalAgentLink);
    selectTask(null, false, false, true);
    setSelectedAnchor("");
    selectApproval(null);
  }

  function openMemory() {
    if (!isCurrent()) {
      if (mounted.current && isActiveClient(client)) onNavigateWorkstation(memoryLink);
      return;
    }
    focusNewTask.current = false;
    if (documentUrl() !== memoryLink) pushUrl(memoryLink);
    selectTask(null, false, true);
    setSelectedAnchor("");
    selectApproval(null);
  }

  const assignmentStopping = bootstrap?.assignmentStopping === true;
  const projects = dispatchTargets(bootstrap);
  const activeProjects = projects.filter(project => !project.archived && !project.directoryUnavailable);
  const manageProjects = bootstrap?.projectManagement === true && !connectionBlocked
    ? projectId => setProjectManagerOpen(typeof projectId === "string" ? { projectId } : true) : undefined;
  const taskLifecycleAvailable = bootstrap?.capabilities?.taskLifecycle === true && Boolean(bootstrap.workstationUuid);
  const sessionMoveAvailable = bootstrap?.capabilities?.sessionMove === true && Boolean(bootstrap.workstationUuid);

  // Turns can leave the task elsewhere (another tab, a retried request, a receipt check). When a
  // refresh shows that, a send target among them is reset as after a move made here.
  const heldTurns = useRef(null);
  useEffect(() => {
    if (!task) return;
    const current = taskTurns(task.assignments);
    const previous = heldTurns.current;
    heldTurns.current = { taskId: task.taskId, ...current };
    if (previous?.taskId === task.taskId) resetMovedTargets(turnsGone(previous, current), previous.owners);
  }, [task]);

  // The overview's "并入任务…" lands here with `?merge`; the dialog opens once the task is read.
  useEffect(() => {
    if (!task || !visible || !bootstrap || !new URLSearchParams(location.search).has("merge")) return;
    const url = new URL(location.href);
    url.searchParams.delete("merge");
    const next = url.pathname + url.search + url.hash;
    history.replaceState(history.state, "", next);
    client.setLastUrl(next);
    onRouteChange();
    if (!sessionMoveAvailable) notifyError("当前工作机不支持并入任务。");
    else if (task.lifecycle !== "active") notifyError("此任务已归档，不能再并入其他任务。");
    else openMerge(task);
  }, [task, visible, bootstrap]);

  const disableForms = accessLost || Boolean(connectionError) || busy || pending.some(blocksDispatch);
  const cancelDisabled = disableForms || Boolean(connectionError) || Boolean(preparingCancel);
  const cancellingPath = busy && pending.find(command => command.cancelTaskId)?.path;
  const projectNames = new Map(projects.map(project => [project.id, project.name]));
  const currentSummary = taskMissing
    ? undefined : bootstrap?.tasks.find(entry => entry.taskId === taskId);
  const projectId = task?.projectId ?? currentSummary?.projectId;
  const projectDispatchUnavailable = projects.some(project => project.id === projectId &&
    (project.archived || project.directoryUnavailable));
  const taskTitle = taskDisplayTitle(task ?? currentSummary);
  // Cancelled queue entries left the conversation, so the header status skips them like the sidebar summary does.
  const executionAssignments = task?.assignments.filter(item => !item.review && !item.cancelledAt);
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
  const pendingReviewIds = useMemo(() => new Set(pending.filter(command => !canRestoreCommand(command))
    .map(command => command.input?.revisionOfReviewId).filter(Boolean)), [pending]);
  const onNavigateNode = useNavigationHandler(navigateAssignment);
  const showTabs = Boolean(task && projection.groups.length > 1);
  const graphProps = { projection, selectedId, feedbackStore, taskId, draftReviewId, pendingReviewIds, onNavigate: onNavigateNode };

  const recentSessionKey = resumableSessionIndex >= 0 ? sessionKey(task.assignments[resumableSessionIndex]) : null;
  const openEvidence = useBodyEntry(index, assignmentsById.get(evidenceAssignment));
  const chosenResult = useBodyResult(index, composerResultId);
  const externalResult = useBodyResult(index, externalSource?.resultId);
  const selectedResult = typeof chosenResult?.text === "string" ? chosenResult : null;
  const selectedSourceLoading = Boolean(chosenResult && !selectedResult);
  const sourceEntry = assignmentsById.get(dispatchAssignmentId);
  const resumeFrom = sourceEntry?.item.canQueueResume
    ? { ...sourceEntry, item: { ...sourceEntry.item, sessionId: sourceEntry.item.targetSessionId } } : sourceEntry;
  const forkFrom = assignmentsById.get(dispatchForkId);
  const preferencesFailure = toolsPage && dispatchNotice?.preferences && {
    ...dispatchNotice.preferences, text: dispatchNotice.text,
  };
  const message = dispatchNotice && !dispatchNotice.preferences &&
    (!dispatchNotice.pendingKey || pending.some(command => command.key === dispatchNotice.pendingKey))
    ? dispatchNotice.text : "";
  const sidebarCancelMessage = sidebarOpen ? cancelMessage : "";

  function chooseSource(source, targetTaskId = taskId, { focus = true } = {}) {
    if (transientSource?.source?.cursorId && !source) { setTransientSource(transientSource.beforeFork); focusComposer(); return; }
    const key = JSON.stringify(["task", targetTaskId]);
    if (drafts.current.has(key)) setDraft(drafts.current, key, {});
    const recovery = dispatchRecoveries.get(key);
    const isHandoff = Boolean(source?.resultId);
    if (recovery) {
      if (source?.assignmentId && transientSource?.source?.cursorId) setTransientSource(undefined);
      const changed = !sameDispatchSource(recovery.source, source);
      const beforeHandoff = recovery.source?.resultId ? recovery.beforeHandoff
        : { source: withoutRevision(recovery.source), key: recovery.source?.revisionOfReviewId ? crypto.randomUUID() : recovery.key,
          material: recovery.input.material };
      updateRecovery(key, { source, ...(isHandoff ? { beforeHandoff } : {
        sessionMode: "new", sessionId: "", beforeHandoff: undefined, handoffToolId: undefined,
      }), ...(changed ? {
        key: crypto.randomUUID(), input: { ...recovery.input, material: recovery.input.material && source?.resultId
          ? { requiresReselection: true } : undefined },
      } : {}) });
    } else {
      const beforeHandoff = transientSource?.source?.resultId ? transientSource.beforeHandoff
        : transientSource && { ...transientSource, source: withoutRevision(transientSource.source) };
      setTransientSource({ source, explicit: true, ...(isHandoff ? {
        beforeHandoff, handoffToolId: transientSource?.handoffToolId,
      } : {}) });
    }
    if (focus) focusComposer();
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

  const canShowSelection = resultId => assignmentsById.get(results.get(resultId)?.assignmentId)?.item.state === "succeeded";
  const hasOtherWorkstations = (selectableWorkstations ?? []).some(entry => entry.key !== workstation.storageKey(""));

  // Menu for a right-click on text selected in one result; mirrors the selection toolbar.
  function selectionMenu(resultId) {
    const selected = selectionStore.liveSelection();
    if (!selected || selected.resultId !== resultId || !canShowSelection(resultId)) return null;
    const disabled = disableForms || taskArchived || projectDispatchUnavailable;
    return [[
      { key: "copy", label: "复制", onSelect: () => { void copyText(selected.text, "已复制选段。"); clearSelection(); } },
      { key: "quote", label: "引用选段", disabled: disabled || (!selected.range && !showComposer),
        onSelect: () => quoteResultSelection(selected) },
      selected.range && hasOtherWorkstations && { key: "external", label: "交给其他工作机", onSelect: () => {
        setExternalSource({ resultId: selected.resultId, range: selected.range });
        clearSelection();
      } },
    ]];
  }

  function reuseInstruction(text) {
    const input = composerInput.current;
    if (!input) return;
    const end = input.read().instruction.length;
    if (!input.replace(end, end, `${end ? "\n\n" : ""}${text}`)) {
      setMessage("填入后会超过指令长度上限。");
      return;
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
    if (!composerInput.current) {
      focusTaskComposer.current = true;
      return;
    }
    composerInput.current.focus({ preventScroll: true });
    // The editor is keyed by draft, so switching drafts (e.g. to a fork draft) remounts it after this call
    // and drops focus to the page. Refocus the new editor only if nothing else took focus meanwhile.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) composerInput.current?.focus({ preventScroll: true });
    });
  }

  const [savedFailedDraft, setSavedFailedDraft] = useState(null);
  const keepDraftSettings = useSyncExternalStore(subscribeDispatchDraftPreference, keepDispatchDrafts);
  const mayRestoreFailedDraft = visible && taskId && currentAssignment?.state === "failed" && keepDraftSettings;
  useEffect(() => {
    if (!mayRestoreFailedDraft || connectionBlocked) return;
    let active = true;
    void dispatchDraftJournal.read(taskDraftKey).then(versions => {
      if (active) setSavedFailedDraft(versions.length ? taskId : null);
    }).catch(() => {});
    return () => { active = false; };
  }, [mayRestoreFailedDraft, taskId, taskDraftKey, dispatchDraftJournal, connectionBlocked]);
  const showComposer = Boolean(DispatchForm && visible && !toolsPage && !memoryPage && !personalAgentPage && !taskArchived && bootstrap && (!taskId || task) &&
    (currentAssignment?.state !== "failed" || task?.assignments.some(item => item.state === "queued") || taskRecovery || transientSource?.source ||
      mayRestoreFailedDraft && savedFailedDraft === taskId));
  // The composer reports a verified existing session only while it is picking one.
  const existingTargetKey = verifiedExistingTarget?.taskId === taskId ? verifiedExistingTarget.key : null;
  const targetSession = taskSessionTarget(sessionsByTask, dispatchAssignmentId, existingTargetKey);
  useLayoutEffect(() => {
    if (!showComposer || !focusTaskComposer.current || !composerInput.current) return;
    focusTaskComposer.current = false;
    composerInput.current.focus({ preventScroll: true });
  }, [showComposer, taskId]);
  const showAcceptance = acceptance && acceptance.visit === routeVisitSnapshot && acceptance.url === routeVisitSnapshot.url;
  // A cross-task fork names its task once the sidebar lists it.
  const forkedInto = acceptance?.kind === "fork" && bootstrap?.tasks.find(entry => entry.taskId === acceptance.taskId);
  const acceptanceMessage = acceptance?.kind === "fork"
    ? `已分叉到任务「${shortTitle(taskDisplayTitle(forkedInto)) || "新任务"}」` : acceptance?.message;
  const acceptanceAnchor = acceptance?.kind === "fork" && acceptance.assignmentId ? `assignment-${acceptance.assignmentId}` : "";
  const taskEmpty = task?.lifecycle === "active" && task.assignments.length === 0;
  const currentTaskError = taskError?.taskId === taskId ? taskError : null;
  const approvalScope = approvalLinkState(selectedApproval, taskId, bootstrap?.workstationUuid, task?.assignments);
  const dispatchMessage = message && message.replace(requestTransportError,
    message.includes("请求已暂存") ? "未收到派发回执" : "派发请求失败");
  const cancelNotice = cancelMessage.replace(requestTransportError, "操作请求失败");
  const managementLoading = ManagementPage === undefined && <p className="muted" role="status">正在读取…</p>;
  const showImportNotice = importFiles?.length > 0 && (!bootstrap || toolsPage || memoryPage || personalAgentPage || (taskId && !task));
  const contentFailed = workstationContent === false || ManagementPage === false;
  const hasWorkspaceNotices = Boolean(contentFailed || updateAction || launchNotice || pwaLaunchFeedback || showImportNotice ||
    bindingError || needsLogin || connectionError || currentTaskError || dispatchMessage ||
    (!sidebarOpen && cancelNotice) || showAcceptance || taskEmpty || workspacePending.length);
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
          <a className="quiet" href={selectedApproval ? approvalLoginHref(location.href) : personalAgentPage ? personalAgentLink : memoryPage ? memoryLink : toolsPage ? toolsLinkFor(toolsTarget.toolId, toolsTarget.projectId, selectedAnchor) : taskLink(taskId)}>重新登录</a>} />
      : connectionError && <WorkspaceNotice tone="error" title={connectionError.status === 429 ? "工作机请求繁忙" : "连接中断"}
          action={<button type="button" className="quiet" onClick={() => setReload(value => value + 1)}>重新连接</button>}>
          <p>{connectionError.message}</p>
        </WorkspaceNotice>}
    {currentTaskError && <WorkspaceNotice tone="error" title={currentTaskError.missing ? "找不到任务" : "同步失败"}
      action={currentTaskError.missing ? null : <button type="button" className="quiet" onClick={() => wakeTaskPoll.current?.({ reconnect: true })}>重试同步</button>}>
      {currentTaskError.message !== "找不到任务" && <p>{currentTaskError.message}</p>}
    </WorkspaceNotice>}
    {dispatchMessage && <WorkspaceNotice tone={dispatchNotice.tone} title={dispatchMessage}>
      {(dispatchMessage !== message || message.length > 24) && <p>{message}</p>}
    </WorkspaceNotice>}
    {!sidebarOpen && cancelNotice && <WorkspaceNotice tone="error" title={cancelNotice}>
      {(cancelNotice !== cancelMessage || cancelMessage.length > 24) && <p>{cancelMessage}</p>}
    </WorkspaceNotice>}
    {showAcceptance && <WorkspaceNotice title={acceptanceMessage} action={acceptance.taskId && taskId === acceptance.taskId && acceptance.assignmentId ?
      <a className="quiet" href={taskLink(acceptance.taskId, `assignment-${acceptance.assignmentId}`)}
        onClick={event => followTaskLink(event, acceptance.taskId, false, `assignment-${acceptance.assignmentId}`)}>查看已受理派发</a>
      : acceptance.taskId && taskId !== acceptance.taskId &&
      <a className="quiet" href={taskLink(acceptance.taskId, acceptanceAnchor)}
        onClick={event => followTaskLink(event, acceptance.taskId, false, acceptanceAnchor)}>{acceptance.actionLabel ?? "查看已受理任务"}</a>} />}
    {taskEmpty && <WorkspaceNotice title="此任务已没有会话" action={taskLifecycleAvailable &&
      <button type="button" className="quiet" disabled={disableForms} onClick={() => void changeTaskLifecycle(task, "archive")}>归档</button>} />}
    {cancelledReturns.filter(record =>
      !resolvingCancelledReturns.has(record.assignmentId) &&
      (!record.workstationUuid || !bootstrap?.workstationUuid || record.workstationUuid === bootstrap.workstationUuid)
    ).map(record => {
      const title = record.reason === "draft-changed" || record.reason === "pending-read"
        ? "已取消排队的原指令尚未放回输入框"
        : record.reason === "project-unavailable"
          ? "已取消排队的原项目暂不可用"
          : "已取消排队，但未能读取原指令";
      return <WorkspaceNotice key={`cancelled-return-${record.assignmentId}`}
        tone={record.reason === "draft-changed" || record.reason === "pending-read" ? "status" : "error"}
        title={title}
        action={<>
          <button type="button" className="quiet" disabled={busy || accessLost || !bootstrapReady || Boolean(preparingCancel)}
            onClick={() => void restoreCancelledReturn(record)}>取回原指令</button>
          <button type="button" className="quiet" disabled={busy || Boolean(preparingCancel)}
            onClick={() => discardCancelledReturn(record)}>放弃</button>
        </>}>
        {record.problem && <p>{record.problem}</p>}
      </WorkspaceNotice>;
    })}
    <PendingCommands commands={workspacePending} focusTarget={{ anchor: selectedAnchor, focus: focusPendingNotice, revision: focusRevision }}
      disabled={busy || accessLost} checkingKey={checkingReceiptKey} copyWhenDisabled={Boolean(bindingError)} onSend={send}
      onRestorePending={restorePendingDispatch} onDiscardPending={discardPendingRecovery} onCopyInstruction={copyText} />
  </>;
  const composer = showComposer && <div className="composer-dock">
    <section className="composer" id="dispatch"
      aria-label={dispatchForkId ? "分叉续聊" : selectedResult ? "交接结果"
        : resumeFrom ? "继续此会话" : task ? "再次派发" : "新任务指令"}>
      {task && <TaskQueue entries={[...assignmentsById.values()]} taskSessions={sessionsByTask}
        {...{ index, taskId, feedbackStore, workstation, cancellingPath, api, readingEntries }}
        loadBody={loadSource} onCancel={cancelAssignment} disabled={cancelDisabled}
        onUpdate={() => { wakeTaskPoll.current?.(); onWorkstationUpdate(); }} />}
      <DispatchForm key={taskId ?? ""} task={task} projects={projects} tools={tools} assistantConflict={bootstrap?.assistantConflict === true}
        feedbackStore={feedbackStore} canReadSessionTelemetry={bootstrap?.sessionTelemetry === true}
        composerSettings={bootstrap?.capabilities?.composerSettings === true}
        reviewRevision={bootstrap?.capabilities?.reviewRevision === true} onRemoveRevision={removeRevision}
        selectedResult={selectedResult} sourceRange={dispatchSource?.range}
        useWholeResult={() => chooseSource({ resultId: selectedResult.resultId })}
        resumeFrom={resumeFrom} forkFrom={forkFrom} clearSource={() => chooseSource(null)}
        hasRecentSession={resumableSessionIndex >= 0} automaticResume={automaticResume}
        taskSessions={sessionsByTask} recentSessionKey={recentSessionKey} assignmentsById={assignmentsById}
        resumeAssignment={id => chooseSource({ assignmentId: id })}
        onExistingSessionTarget={updateExistingSessionTarget}
        recentChanged={recentChanged} waitingForRecent={waitingForRecent}
        removeHandoff={removeHandoff} chooseHandoffTool={chooseHandoffTool}
        handoffToolId={taskRecovery ? taskRecovery.handoffToolId : transientSource?.handoffToolId}
        continueRecent={() => {
          if (taskRecovery) updateRecovery(taskDraftKey, { source: null, sessionMode: "recent", sessionId: "" });
          else {
            setTransientSource(undefined);
          }
        }}
        forkSourceRefreshing={forkSourceRefreshing}
        refreshForkSource={() => setForkRefreshRequest({ taskId, assignmentId: dispatchForkId })}
        movedSessions={movedSessions?.taskId === taskId ? movedSessions.keys : undefined}
        onMovedSessionsSeen={() => setMovedSessions(null)}
        onForkTarget={sessionMoveAvailable && transientSource?.source?.cursorId ? chooseForkTarget : undefined}
        onPickForkTarget={() => task && setMoveDialog({ mode: "pick", taskId: task.taskId, projectId: task.projectId, openedOn: taskId })}
        busy={disableForms} sourceBodyPending={selectedSourceLoading && !chosenResult.bodyError}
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
        canHandoffMaterials={bootstrap?.handoffMaterials === true} canPreviewSession={bootstrap?.sessionPreview === true} canFollowSession={bootstrap?.capabilities?.sessionRead === true}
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

  function renderAssignment({ item, label, source, reviewSource, bodyRead }) {
    const anchored = selectedAnchor === `assignment-${item.assignmentId}` ||
      Boolean(item.result && selectedAnchor === `result-${item.result.resultId}`);
    const isLocalToolAuthView = !workstation.targetBinding && bootstrap?.capabilities?.toolAuth?.reason !== "local_only";
    const toolAuthHref = toolsLinkFor(item.toolId, task.projectId, "tool-auth");
    const toolAuthAction = {
      href: toolAuthHref,
      label: isLocalToolAuthView ? "前往工具认证" : "查看认证状态与本机命令",
      onOpen: event => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        focusNewTask.current = false;
        if (isCurrent()) navigate(null, true, "tool-auth", { toolId: item.toolId, projectId: task.projectId });
        else if (mounted.current && isActiveClient(client)) onNavigateWorkstation(toolAuthHref);
      },
    };
    return <Assignment key={item.assignmentId} item={item} bodyRead={bodyRead}
    taskHref={taskLink} onOpenTask={(event, id, anchor) => followTaskLink(event, id, false, anchor)}
    onMoveSession={sessionMoveAvailable && !taskArchived ? () => openMove(item.assignmentId) : undefined}
    collaboration={projection} onNavigate={navigateAssignment} onLoadSource={loadSource} observeSource={observeSource}
    expandedBranches={reading.expandedBranches}
    {...{ selectableWorkstations, draftReviewId, pendingReviewIds }}
    accountAlert={task.accountAlerts?.[item.toolId]} toolAuthAction={toolAuthAction}
    reviewEnabled={bootstrap?.capabilities?.independentReview === true}
    reviewDefaults={bootstrap?.reviewDefaults} reviewTools={tools} reviewSource={reviewSource}
    reviewPreference={taskReviewPreference} reviewReasonDrafts={reviewReasonDrafts}
    reviewProjectId={task.projectId} reviewIsAssistant={project?.kind === "assistant"} workstationUuid={bootstrap?.workstationUuid}
    reviewSubmit={(id, operation, input, label, onPending) =>
      submit(`/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(id)}/${operation}`,
        input, label, undefined, undefined, onPending)}
    reviseFromReview={() => {
      const original = reviewSource?.item;
      if (!original || !item.result || !isCurrent() || currentTaskId.current !== taskId) return;
      const resume = Boolean(original.sessionId && original.canResume !== false);
      const source = resume ? { assignmentId: original.assignmentId } : { resultId: item.result.resultId };
      const header = "请根据以下独立审稿意见核对原交付，修订确认的问题，并说明验证结果。";
      const conclusion = item.review.parsedVerdict ? `审稿结论 ${item.review.parsedVerdict}\n\n` : "";
      const instruction = resume ? `${header}\n\n${conclusion}${item.result.text}`.slice(0, instructionLimit) : header;
      if (bootstrap?.capabilities?.reviewRevision === true) {
        source.revisionOfReviewId = item.assignmentId;
        const start = header.length + 2 + conclusion.length;
        if (resume && instruction.length === start + item.result.text.length) source.revisionQuoteRange = { start, end: instruction.length };
      } else notifyError("当前工作机无法记录修订归因，将按普通续聊或交接处理。");
      void recoverDispatch({ input: { instruction, toolId: original.toolId } }, taskId, task.projectId, source, {
        handoff: !resume, origin: dispatchOrigin(),
      });
    }}
    label={label} session={sessionsByTask.byAssignment.get(item.assignmentId)}
    source={source}
    materialSourceLabel={resultId => results.get(resultId)?.label}
    resumeSource={assignmentsById.get(item.resumeFromAssignmentId)}
    forkSource={assignmentsById.get(item.forkDeliveredFromAssignmentId ?? item.forkFromAssignmentId)}
    onRefreshForkPoints={bootstrap?.capabilities?.sessionRead === true && item.state === "succeeded" &&
      !item.review && item.sessionId && item.canResume !== false ? () =>
      // The fork menu shows progress, result and errors itself, so this only resolves or rejects.
      readForkPoints(api, { projectId: task.projectId, toolId: item.toolId, sessionId: item.sessionId, taskId, assignmentId: item.assignmentId }).then(points => {
        if (currentTaskId.current !== taskId) return points;
        setTask(previous => previous?.data.taskId === taskId ? { ...previous, data: { ...previous.data,
          assignments: previous.data.assignments.map(record => record.assignmentId === item.assignmentId ? { ...record, forkPoints: points } : record),
        } } : previous);
        wakeTaskPoll.current?.();
        return points;
      }) : undefined}
    onForkPoint={(point, edit) => {
      const source = { forkFromAssignmentId: item.assignmentId, cursorId: point.cursorId };
      const key = forkPointDraftKey(taskId, source);
      if (!drafts.current.get(key)?.instruction) {
        const previousSource = transientSource?.source;
        const previousItem = previousSource?.cursorId && assignmentsById.get(previousSource.forkFromAssignmentId)?.item;
        const previousDraft = previousItem && !previousItem.forkPoints?.some(point => point.cursorId === previousSource.cursorId && point.canFork)
          ? drafts.current.get(forkPointDraftKey(taskId, previousSource)) : undefined;
        if (edit && item.instruction) setDraft(drafts.current, key, { instruction: item.instruction });
        else if (previousDraft?.instruction) setDraft(drafts.current, key, {
          instruction: previousDraft.instruction, instructionParts: previousDraft.instructionParts, fileReferenceBinding: previousDraft.fileReferenceBinding,
        });
      }
      const beforeFork = transientSource?.source?.cursorId ? transientSource.beforeFork : transientSource;
      setTransientSource({ source, explicit: true, beforeFork });
      focusComposer();
    }}
    onOpenExternalSource={source => {
      const origin = dispatchOrigin();
      void Promise.all(selectableWorkstations.filter(entry => entry.key !== workstation.storageKey("")).map(entry =>
        entry.request("/api/bootstrap").then(data => ({ entry, uuid: data.workstationUuid })).catch(() => null)))
        .then(found => {
          if (!originStillOpen(origin)) return;
          const matches = found.filter(entry => entry?.uuid === source.workstationUuid);
          if (matches.length === 1) onNavigateExternal(matches[0].entry.key, source);
          else setMessage("未能确认唯一的来源工作机。已冻结的交接材料仍可查看。");
        });
    }}
    onExternalHandoff={selectableWorkstations.some(entry => entry.key !== workstation.storageKey("")) ? range => setExternalSource({ resultId: item.result.resultId, range }) : undefined}
    onSelect={id => chooseSource({ resultId: id })}
    onResume={id => chooseSource({ assignmentId: id })}
    selectionFor={selectionFor} selectionMenu={selectionMenu}
    onReuseInstruction={showComposer && !disableForms && !taskArchived ? reuseInstruction : undefined}
    busy={disableForms || taskArchived} onCopyText={copyText} onRestoreFailed={restoreFailedDispatch}
    feedbackStore={feedbackStore} taskId={taskId}
    approvalConnection={!connectionBlocked && (approvalScope.status === "none" ||
      approvalScope.status === "selected" && approvalScope.assignmentId === item.assignmentId)}
    approvalsAvailable={approvalVisible} localUnlock={localUnlock}
    requestedApproval={approvalScope.status === "selected" && approvalScope.assignmentId === item.assignmentId
      ? approvalScope.requestId : null}
    onApprovalReady={(target, requestId) => revealApproval(target, item.assignmentId, requestId)}
    onApprovalUpdate={() => { wakeTaskPoll.current?.(); onWorkstationUpdate(); }}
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
      setEvidenceMessage("");
      if (evidenceAssignment === item.assignmentId) panel.closeExtra();
      else panel.openExtra({ kind: "evidence", id: item.assignmentId }, trigger);
    }}
    onOpenDocument={openDocument} />;
  }

  // A document in the project is read by its path, so its links work; others are read as an artifact.
  function documentView({ path, name, url, note, hash }) {
    const readable = path !== null && project && project.kind !== "assistant";
    return { kind: "document", path: readable ? path : null, name, url: readable ? undefined : url, note, hash, trail: [] };
  }
  function openDocument(target, trigger) {
    const view = documentView(target);
    panel.scrolls.delete(panel.scrollKey(documentKey(view)));
    panel.openExtra(view, trigger);
  }
  const openProjectDocument = (path, trigger) => openDocument({ path, name: path }, trigger);
  const documentKey = view => `document-${view.url ?? view.path}`;
  const extraDocument = panel.extra?.kind === "document" ? panel.extra : null;
  function followDocumentLink({ path, hash }) {
    if (path === extraDocument.path) return panel.replaceExtra({ ...extraDocument, hash });
    const { trail, ...current } = extraDocument;
    const next = { ...documentView({ path, name: path, hash }), trail: [...trail, { ...current, hash: undefined }] };
    panel.scrolls.delete(panel.scrollKey(documentKey(next)));
    panel.replaceExtra(next);
  }
  function readDocument(signal) {
    const { path, url } = extraDocument;
    if (url) return client.readArtifact(url, { as: "text", signal });
    return client.readQueued(`/api/projects/${encodeURIComponent(task.projectId)}/document?${new URLSearchParams({ path })}`, signal)
      .then(data => data.text);
  }
  const copyFilePath = path => void copyText(path, "已复制路径。");
  const panelLabels = { graph: "协作图", changes: "diff", files: "目录",
    extra: extraDocument ? extraDocument.name.split("/").at(-1) : "交付核对" };
  const panelContent = {
    graph: () => <CollaborationRail {...graphProps} />,
    changes: () => <div className="side-panel-view"><Suspense fallback={<p className="muted" role="status">正在读取改动…</p>}>
      <ProjectChanges key={task.projectId} read={client.readQueued} projectId={task.projectId} scope={workstation.storageKey("")}
        onOpenDocument={openProjectDocument} />
    </Suspense></div>,
    files: () => <div className="side-panel-view"><Suspense fallback={<p className="muted" role="status">正在读取目录…</p>}>
      <ProjectDirectory key={task.projectId} read={client.readQueued} projectId={task.projectId} scope={workstation.storageKey("")}
        onOpen={openProjectDocument} onCopy={copyFilePath} />
    </Suspense></div>,
    extra: () => extraDocument ? <Suspense fallback={<p className="muted" role="status">正在读取…</p>}>
      <DocumentReader load={readDocument} path={extraDocument.path} name={extraDocument.name} note={extraDocument.note}
        hash={extraDocument.hash} canGoBack={extraDocument.trail.length > 0} onOpen={followDocumentLink} onCopy={copyFilePath}
        onBack={() => panel.replaceExtra({ ...extraDocument.trail.at(-1), trail: extraDocument.trail.slice(0, -1) })}
        onAnchored={() => panel.replaceExtra({ ...extraDocument, hash: undefined })} />
    </Suspense> : openEvidence && <div className="side-panel-view">
      <p className="muted">{openEvidence.label}</p>
      {(openEvidence.item.result || !openEvidence.item.hasContext) && <DeliveryEvidence evidence={openEvidence.item.deliveryEvidence}
        onCopy={(text, message) => copyText(text, message, setEvidenceMessage)} />}
      {openEvidence.item.hasContext && <ContextHistory key={openEvidence.item.assignmentId}
        api={api} taskId={taskId} assignmentId={openEvidence.item.assignmentId} state={openEvidence.item.state} access={memoryAccess} />}
      {evidenceMessage && <p className="muted" role="status">{evidenceMessage}</p>}
    </div>,
  };
  const sidePanel = panel.tab && <SidePanel panel={panel} labels={panelLabels} mainRef={mainRef}
    viewKey={panel.tab !== "extra" ? panel.tab : extraDocument ? documentKey(extraDocument) : `evidence-${evidenceAssignment}`}
    bodyRef={panel.tab === "graph" ? railRef : undefined}>{panelContent[panel.tab]()}</SidePanel>;

  return (
    <>
      <PwaTitlebar target={targetLabel} connection={connection.label} />
      <WorkstationSidebar open={sidebarOpen} toolsPage={toolsPage} memoryPage={memoryPage} personalAgentPage={personalAgentPage} taskId={taskId}
        onOpenPersonalAgent={canOpenPersonalAgent && (visible || !workstation.instanceId) ? openPersonalAgent : undefined}
        onOpenMemory={canCompileContext ? openMemory : undefined}
        projectNames={projectNames} toolNames={toolNames}
        bootstrap={bootstrap} connection={connection} pinnedSummaries={visible ? pinnedSummaries : undefined}
        sidebarFacts={getSidebarFacts(bootstrap?.workstationUuid)}
        onNavigate={followTaskLink} onOpenHistory={accessLost ? undefined : () => setHistoryOpen(true)}
        onOpenArchive={!overviewActive && taskLifecycleAvailable ? () => setArchiveOpen(true) : undefined}
        onOpenOverviewArchive={onOpenOverviewArchive}
        onArchiveTask={taskLifecycleAvailable ? (entry, onConfirmed) => void changeTaskLifecycle(entry, "archive", onConfirmed) : undefined}
        onDeleteTask={taskLifecycleAvailable ? entry => void deleteTask(entry) : undefined}
        onMergeTask={sessionMoveAvailable ? openMerge : undefined}
        organizeProjectIds={organizeProjectIds} onOrganizeProject={projectId => setOrganizeProject({ projectId, binding })}
        onRenameTask={bootstrap?.capabilities?.taskTitleEditing === true
          ? (entry, title, expectedTitle) => renameTask(entry.taskId, title, expectedTitle) : undefined}
        archiveBusy={disableForms}
        directory={directory} loadDirectory={loadDirectory} onSwitch={onSwitch} localEntry={localEntry}
        onManageProjects={manageProjects} onOpenOverview={onOpenOverview}
        onNewTask={(id, kind) => onNewTask(id ?? (bootstrap?.assistant ? undefined : projectId), kind)} newTaskHref={newTaskHref} overviewActive={overviewActive} targetLabel={targetLabel}
        commandMenuTrigger={commandMenuTrigger} newTaskLinkRef={newTaskLinkRef} historyButtonRef={historyButtonRef}
        historyTitle={historyTitle}
        pending={pending} overviewTasks={overviewTasks} taskPins={taskPins}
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
      <main ref={mainRef} onClick={event => {
        const link = event.target.closest('a[href^="#assignment-"],a[href^="#result-"]');
        if (link && !event.defaultPrevented) followTaskLink(event, taskId, false, link.hash.slice(1));
      }} className={`workspace${toolsPage || memoryPage || personalAgentPage ? "" : taskId ? " task-workspace" : " new-task-workspace"}`} hidden={!visible}>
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
                onSave={(title, expectedTitle) => renameTask(taskId, title, expectedTitle)} />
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
              <p className="workspace-project">{projectLabel ?? (toolsPage || memoryPage || personalAgentPage ? "设置与状态" : "任务工作台")}</p>
              <h1 className="workspace-title">{personalAgentPage ? "个人助理 · PA" : memoryPage ? "记忆中心" : toolsPage ? "工具中心" : "新任务"}</h1>
              <span className="workspace-target-tag" title={targetLabel}>{targetLabel}</span>
            </div>}
            <div className="workspace-meta">
              {taskArchived && <span className="muted">已归档</span>}
              {taskLifecycleAvailable && task?.lifecycle === "active" && !currentSummary &&
                <button type="button" className="quiet" disabled={disableForms || task.canArchive === false}
                  onClick={() => void changeTaskLifecycle(task, "archive")}>归档</button>}
              {taskStatus && <StatusBadge state={taskStatus} />}
              {!accessLost && <PwaNotifications workstation={workstation} api={api} compact={Boolean(taskId)} />}
              {!accessLost && panel.tabs.length > 0 && <button ref={panelToggleRef} id="side-panel-toggle" type="button" className="quiet"
                aria-label="右侧栏" title="右侧栏" aria-expanded={Boolean(panel.tab)} aria-controls={panel.tab ? "side-panel" : undefined}
                onClick={event => panel.toggle(event.currentTarget)}><PanelRight size={16} aria-hidden="true" /></button>}
            </div>
            {visible && task && !connectionBlocked &&
              <TaskApprovalReminder sessions={sessionsByTask} onLocate={navigateAssignment} store={feedbackStore} taskId={taskId} assignments={task.assignments}
                allowed={approvalAllowed} localUnlock={localUnlock}
                api={api} onUnlocked={() => setReload(value => value + 1)}
                {...{ workstation, selectableWorkstations }} workstationUuid={bootstrap?.workstationUuid}
                taskHref={(id, requestId) => taskLink(taskId, `assignment-${id}`, requestId, bootstrap?.workstationUuid)} onOpen={openTaskApproval} />}
            {task && (showTabs || reading.back || selectedAnchor) && <div className="task-reading-actions">
              {showTabs && <SessionTabs projection={projection} feedbackStore={feedbackStore} taskId={taskId}
                selectedId={selectedId} targetSession={showComposer ? targetSession : undefined}
                onSelect={(group, originId) => navigateAssignment(groupLatest(group).assignmentId, { originId, pickSession: true })}
                onView={(group, originId) => navigateAssignment(groupLatest(group).assignmentId, { originId })}
                onContinue={disableForms ? undefined : session =>
                  chooseSource({ assignmentId: session.resumable.item.assignmentId })}
                onMove={sessionMoveAvailable && !taskArchived ? group => openMove(groupLatest(group).assignmentId) : undefined} />}
              {(reading.back || selectedAnchor) && <button className="quiet" type="button"
                onClick={() => reading.back ? history.back() : navigate(taskId)}>{reading.back ? "返回原位置" : "返回本任务"}</button>}
            </div>}
            {reading.missing && <div className="notice" role="status">原派发或结果已不可用，已停留在本任务。</div>}
            {visible && task && !accessLost && organizeProjectIds.includes(task.projectId) &&
              <OrganizeBanner key={binding} api={paApi} taskId={task.taskId} version={task.version} refresh={organizeRefresh}
                taskHref={taskLink} onFollowTask={(event, id) => followTaskLink(event, id)} onMoved={applyOrganizeReceipt} />}
            {visible && selectedApproval && (approvalScope.status === "invalid" || approvalScope.status === "ended" || currentTaskError?.missing) &&
              <div className="notice task-approval-reminder" role="status">
                {approvalScope.status === "invalid" ? "审批链接无效或已失效。" : "链接中的审批请求已结束。"}
              </div>}
          </div>
          <WorkspaceToastAnchor visible={visible} hasNotices={hasWorkspaceNotices}>{workspaceNotices}</WorkspaceToastAnchor>
        </header>
        {MessageScroller ? <MessageScroller.Provider autoScroll={Boolean(taskId && reading.follow)} defaultScrollPosition="start">
        <MessageScroller.Root className="workspace-message-root">
        <MessageScroller.Viewport className="workspace-scroll" ref={workspaceScroll} aria-label="任务内容">
          <div className={`conversation${toolsPage || memoryPage || personalAgentPage ? " tools-conversation" : taskId ? "" : " new-conversation"}`}>
            {personalAgentPage ? visible && (canOpenPersonalAgent ? ManagementPage ? <ManagementPage
              key={binding} client={client} api={paApi} workstationUuid={bootstrap.workstationUuid}
              targetLabel={targetLabel} tools={tools} tasks={bootstrap.tasks ?? []} projects={projects} projectNames={projectNames} toolNames={toolNames}
              historyQueue={historyQueue} workstationKey={workstation.storageKey("")} localRelay={Boolean(workstation.targetBinding)}
              onFollowTask={followTaskLink} taskHref={taskLink} onOrganizeMoved={applyOrganizeReceipt}
              organizeRefresh={organizeRefresh} disabled={accessLost || Boolean(connectionError)} />
              : managementLoading : bootstrap && <p className="muted">当前工作机未启用 PA。</p>)
              : memoryPage ? visible && (canCompileContext ? ManagementPage ? <ManagementPage key={memoryAccess.workstationUuid} memoryAccess={memoryAccess} projects={projects.filter(project => !project.archived && (project.kind === "assistant" || !project.directoryUnavailable))} />
              : managementLoading : bootstrap && <p className="muted">当前工作机未启用记忆。</p>)
              : toolsPage ? bootstrap && (!ManagementPage ? managementLoading : <ManagementPage key={bootstrap.workstationUuid} workstation={workstation} workstationUuid={bootstrap.workstationUuid}
                toolAuthCapability={bootstrap.capabilities?.toolAuth}
                onUnlocked={() => setReload(value => value + 1)}
                onAuthSettled={() => { client.modelCatalogs.clear(); }}
                onCopyText={copyText}
                initialToolId={toolsTarget.toolId} initialProjectId={toolsTarget.projectId} selectedAnchor={selectedAnchor}
                projects={activeProjects} tools={tools} request={api} poll={pollWhileVisible}
              unlimitedExecution={assignmentStopping}
              submit={submit} saveFailure={preferencesFailure} busy={disableForms}
              onDismissSaveFailure={({ toolId, projectId, kind }) => setDispatchNotice(current =>
                current?.preferences?.toolId === toolId && current.preferences.projectId === projectId &&
                  sameTargetKind(current.preferences, kind) ? null : current)}
              reload={reload + queueReload} taskHref={taskLink} followTaskLink={followTaskLink} />)
              : task ? <section className="assignments" aria-label="派发记录">
              <h2 className={showTabs ? "sr-only" : undefined}>派发记录</h2>
              <MessageScroller.Content className="conversation-messages">
              {readingEntries.map(entry => <TaskMessage key={entry.item.assignmentId} entry={entry}
                Item={MessageScroller.Item} index={index} render={renderAssignment} load={loadSource}/>)}
              </MessageScroller.Content>
              <MessageScroller.Button className="quiet conversation-latest" aria-label="回到最新消息" title="回到最新消息">
                <ArrowDown size={18} aria-hidden="true" />
              </MessageScroller.Button>
            </section> : taskId ? !taskError && !accessLost &&
              <p className="muted task-loading" role="status">正在读取任务…</p>
              : !bootstrap && !connectionBlocked && !connectionError &&
                <p className="muted task-loading" role="status">正在读取项目和工具…</p>}
            {!taskId && !toolsPage && !memoryPage && !personalAgentPage && composer && <div className="new-task-stage">
              <header className="new-task-hero">
                <h2>要派发什么任务？</h2>
                <p className="muted">写下指令，确认工作机、项目和工具后发送。</p>
              </header>
              {canOpenPersonalAgent && <a className="quiet" href={personalAgentLink}
                onClick={event => followLink(event, openPersonalAgent)}>交给 PA · 对话与跟进</a>}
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
      {externalSource && bootstrap?.workstationUuid && task && externalResult?.text && <ExternalHandoffDialog api={api}
        source={{ workstationUuid: bootstrap?.workstationUuid, projectId: task.projectId, taskId, resultId: externalSource.resultId,
          assignmentId: externalResult.assignmentId, label: targetLabel }}
        result={externalResult} range={externalSource.range} objective={task.objective}
        entries={selectableWorkstations.filter(entry => entry.key !== workstation.storageKey(""))}
        onClose={() => setExternalSource(null)} onTransfer={onExternalHandoff} />}
      {visible && taskId && <ResultSelectionToolbar store={selectionStore}
        canShow={canShowSelection}
        disabled={disableForms || taskArchived || projectDispatchUnavailable} canQuoteText={showComposer}
        onQuote={quoteResultSelection} onExternal={hasOtherWorkstations ? selected => { if (selected.range) setExternalSource({ resultId: selected.resultId, range: selected.range }); } : undefined} onCopy={text => void copyText(text, "已复制选段。")} />}
      {sidePanel && (panel.drawer
        ? <TaskDrawer label={panelLabels[panel.tab]} onClose={() => history.back()}>{sidePanel}</TaskDrawer> : sidePanel)}
      {projectManagerOpen && !accessLost && <ProjectManager request={api} mutations={client.projectMutations} tools={tools}
        focusProjectId={projectManagerOpen.projectId}
        workstationName={targetLabel} onClose={() => setProjectManagerOpen(false)}
        onSaved={() => { setQueueReload(value => value + 1); onWorkstationUpdate(); }} />}
      <ArchivedTasks key={bootstrap?.workstationUuid} workstationUuid={bootstrap?.workstationUuid}
        historyQueue={historyQueue}
        open={visible && archiveOpen && taskLifecycleAvailable} onClose={() => setArchiveOpen(false)}
        request={api} revision={`${reload}:${lifecycleRevisions.get(bootstrap?.workstationUuid) ?? 0}`}
        projectMutations={manageProjects ? client.projectMutations : undefined}
        onProjectSaved={() => { setQueueReload(value => value + 1); onWorkstationUpdate(); }}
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
        title={historyTitle} projects={projects} projectNames={projectNames} toolNames={toolNames} statusNames={statusNames} taskHref={taskLink}
        onNavigate={(event, id, anchor) => followTaskLink(event, id, false, anchor)} />
      {organizeProject?.binding === binding && organizeProjectIds.includes(organizeProject.projectId) && visible && !accessLost &&
        <OrganizeDialog api={paApi} projectId={organizeProject.projectId}
        projectName={projectNames.get(organizeProject.projectId) ?? organizeProject.projectId} taskHref={taskLink}
        onFollowTask={(event, id) => followTaskLink(event, id)} onMoved={applyOrganizeReceipt}
        onClose={() => { setOrganizeProject(null); setOrganizeRefresh(value => value + 1); }} />}
      {moveDialog?.openedOn === taskId && visible && bootstrap && !accessLost && <SessionMoveDialog mode={moveDialog.mode}
        heading={moveDialog.mode === "merge" ? `将「${shortTitle(moveDialog.title) || "此任务"}」并入任务`
          : moveDialog.mode === "pick" ? "分叉到已有任务" : "移到任务"}
        request={api} historyQueue={historyQueue} queueKey={bootstrap.workstationUuid ?? workstationKey}
        localRelay={Boolean(workstation.targetBinding)} projectId={moveDialog.projectId} excludeTaskId={moveDialog.taskId}
        projectNames={projectNames} toolNames={toolNames} statusNames={statusNames}
        segments={moveDialog.mode === "move" ? moveSegments() : undefined} initialKeys={moveDialog.keys}
        onSubmit={moveDialog.mode === "pick" ? ({ target }) => chooseForkTarget(target) : choice => submitMove(moveDialog, choice)}
        onClose={() => setMoveDialog(null)} />}
    </>
  );
}
