import { projectDraftKey, sameTargetKind } from "./dispatch-targets.js";
import { SessionReader } from "./session-read.jsx";
import React, { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Select } from "@base-ui/react/select";
import ArrowUp from "lucide-react/icons/arrow-up";
import ChevronDown from "lucide-react/icons/chevron-down";
import CircleOff from "lucide-react/icons/circle-off";
import Clock from "lucide-react/icons/clock";
import Ellipsis from "lucide-react/icons/ellipsis";
import Eye from "lucide-react/icons/eye";
import Layers from "lucide-react/icons/layers";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Type from "lucide-react/icons/type";
import { formatExternalHandoffPrompt, formatHandoffPrompt, handoffPromptByteLimit, handoffSourceText, isValidSourceRange } from "../../src/handoff.ts";
import { instructionPartLimit, projectFilePaths, projectFileReferenceLimit, sameFileReferenceBinding } from "../../src/instruction-parts.ts";
import { ToolIcon } from "./tool-icon.jsx";
import { appendDraftInstruction, forkPointDraftKey, forkTargetInput, instructionLimit, sameDraftInstruction, setDraft } from "./composer-draft.js";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { useDraftValue } from "./use-draft.js";
import { ComposerInput, imageSize } from "./composer-input.jsx";
import { ComposerPopover } from "./composer-popover.jsx";
import { InputGroupButton } from "./components/ui/input-group.tsx";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "./components/ui/tooltip";
import { HandoffMaterials, SessionAnswerPreview, useHandoffMaterial } from "./handoff-materials.jsx";
import { HandoffPreview } from "./handoff-preview.jsx";
import { ContextInspector, contextCapsule } from "./context-inspector.jsx";
import { rememberContextReview, readContextReview, useContextPreview } from "./memory-client.js";
import { shortcutAria, shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";
import { dispatchImageDigest, dispatchMaterialDigest } from "./pending-dispatch-identity.js";
import { PwaImport } from "./pwa-controls.jsx";
import { keepDispatchDrafts, keepTextDrafts, setKeepDispatchDrafts, setKeepTextDrafts } from "./pwa-drafts.js";
import { liveStates, statusNames } from "./task-status.js";
import { WorkspaceContext } from "./workspace-context.js";
import { ComposerReviewControl } from "./review-controls.jsx";
import { SessionMenu, SessionMenuTrigger } from "./session-menu.jsx";
import { taskSessionTarget } from "./session-labels.js";
import { ModelPicker } from "./dispatch-model-picker.jsx";
import { steerPause, useDispatchFeedback, useSteer } from "./dispatch-feedback.jsx";

function useDispatchDigest(source, digest) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!source) {
      setResult(null);
      return;
    }
    let active = true;
    void digest(source).then(value => {
      if (active) setResult({ source, value });
    }, () => {
      if (active) setResult({ source, error: true });
    });
    return () => { active = false; };
  }, [source, digest]);
  return result?.source === source ? result : null;
}

function ToolPicker({ tools, toolId, onChange, disabled, open, onOpenChange, side }) {
  const selectedTool = tools.find(tool => tool.id === toolId);
  return (
    <Select.Root required modal={false} value={selectedTool?.id ?? null} onValueChange={value => {
      if (value != null && value !== selectedTool?.id) onChange(value);
    }}
      disabled={disabled || !tools.length} open={open && !disabled && !!tools.length} onOpenChange={onOpenChange}>
      <Select.Trigger className="composer-tool-picker" aria-label="执行工具" aria-description={selectedTool?.name}
        title={selectedTool?.name ?? "请选择工具"}>
        <ToolIcon tool={selectedTool} />
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner className="composer-tool-positioner" side={side} sideOffset={6} alignItemWithTrigger={false}>
          <Select.Popup className="composer-tool-popup" aria-label="执行工具">
            {tools.map(tool => (
              <Select.Item key={tool.id} value={tool.id} label={tool.name}
                className="composer-tool-option" disabled={!tool.available}>
                <ToolIcon tool={tool} />
                <span className="composer-tool-name">{tool.name}</span>
                {!tool.available && <span className="muted"> · 入口不可用</span>}
              </Select.Item>
            ))}
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

function sessionLabel({ sessionId, title, updatedAt }) {
  const date = updatedAt && new Date(updatedAt);
  const time = date && !Number.isNaN(date.getTime()) ? date.toLocaleString("zh-CN") : "";
  return [title?.trim() || "未命名会话", time, sessionId.slice(-12)].filter(Boolean).join(" · ");
}

const noTaskSessions = { sessions: [], byKey: new Map(), byAssignment: new Map(), multiple: false };
const emptySessionCatalog = { sessions: [], nextCursor: "", loading: true, error: "" };

function useSessionCatalog(active, projectId, toolId, scope) {
  const { api } = useContext(WorkspaceContext);
  const [request, setRequest] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const cursor = active && request?.scope === scope ? request.cursor : "";
  const attempt = active && request?.scope === scope ? request.attempt : 0;
  const current = active && catalog?.scope === scope ? catalog : emptySessionCatalog;

  useEffect(() => {
    if (!active) {
      setCatalog(null);
      setRequest(null);
      return;
    }
    const controller = new AbortController();
    const query = new URLSearchParams({ projectId, toolId });
    if (cursor) query.set("cursor", cursor);
    api(`/api/sessions?${query}`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    }).then(data => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data.sessions)) throw new Error("工作机未返回会话列表。");
      setCatalog(previous => {
        const base = previous?.scope === scope ? previous.sessions : [];
        const sessions = new Map(base.map(session => [session.sessionId, session]));
        for (const session of data.sessions) sessions.set(session.sessionId, session);
        return {
          scope, sessions: [...sessions.values()], loading: false, error: "",
          nextCursor: data.nextCursor && data.nextCursor !== cursor ? data.nextCursor : "",
        };
      });
    }).catch(error => {
      if (!controller.signal.aborted) {
        setCatalog(previous => {
          const base = previous?.scope === scope ? previous : { scope, sessions: [], nextCursor: "" };
          return { ...base, loading: false, error: error.message };
        });
      }
    });
    return () => controller.abort();
  }, [active, projectId, toolId, scope, cursor, attempt]);

  function load(nextCursor, nextAttempt = 0) {
    setCatalog(previous => {
      const base = previous?.scope === scope ? previous : { scope, sessions: [], nextCursor: "" };
      return { ...base, loading: true, error: "" };
    });
    setRequest({ scope, cursor: nextCursor, attempt: nextAttempt });
  }

  return {
    ...current,
    loadMore: () => load(current.nextCursor, 0),
    retry: () => load(cursor, attempt + 1),
  };
}

function SessionPicker({ projectId, toolId, catalog, busy, selectedSessionId, selectedIsListed, onSelect, canPreview, canFollow, onFollow, popup }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const select = useRef(null);
  const [followId, setFollowId] = useState("");
  return (
    <ComposerPopover {...popup} className="session-picker" label="选择已有会话" kind="model" initialFocus={select}>
      <label>已有会话
        <select ref={select} value={selectedIsListed ? selectedSessionId : ""} disabled={busy}
          onChange={event => onSelect(event.target.value)}>
          <option value="" disabled>请选择会话</option>
          {catalog.sessions.map(session => (
            <option key={session.sessionId} value={session.sessionId}>{sessionLabel(session)}</option>
          ))}
        </select>
      </label>
      {canPreview && selectedIsListed && <SessionAnswerPreview key={selectedSessionId} api={api}
        projectId={projectId} toolId={toolId} sessionId={selectedSessionId} taskLink={workstation.taskLink} disabled={busy} />}

      {canFollow && catalog.sessions.length > 0 && <div className="actions">
        <label>只读跟看会话<select value={followId} onChange={event => setFollowId(event.target.value)}>
          <option value="">请选择会话</option>
          {catalog.sessions.map(session => <option key={session.sessionId} value={session.sessionId}>{sessionLabel(session)}</option>)}
        </select></label>
        <button type="button" className="quiet" disabled={!catalog.sessions.some(session => session.sessionId === followId)} onClick={() => onFollow({ projectId, toolId, sessionId: followId, title: catalog.sessions.find(session => session.sessionId === followId)?.title })}>只读跟看</button>
      </div>}
      {!catalog.loading && selectedSessionId && !selectedIsListed &&
        <p className="muted" role="status">当前列表未显示原会话。可加载更多或重新选择。</p>}
      {catalog.loading ? <p className="muted" role="status">正在读取会话…</p> :
        catalog.error ? <>
          <p className="notice" role="alert">{catalog.error}</p>
          <button className="quiet" type="button" disabled={busy} onClick={catalog.retry}>重试</button>
        </> : <>
          {!catalog.sessions.length && <p className="muted" role="status">这个项目暂无可恢复的会话。</p>}
          {catalog.nextCursor && <button className="quiet" type="button" disabled={busy}
            onClick={catalog.loadMore}>加载更多</button>}
        </>}
      <button type="button" className="quiet" onClick={() => popup.onClose(true)}>关闭</button>
    </ComposerPopover>
  );
}

function useImageConnection(workstationUuid, projectId, isAssistant, tool, bootstrapSnapshotAt) {
  const { api } = useContext(WorkspaceContext);
  const scope = JSON.stringify([workstationUuid, projectId, isAssistant, tool?.id]);
  const [check, setCheck] = useState(null);
  const request = useRef(null);
  const [, tick] = useState(0);
  const current = check?.scope === scope ? check : null;
  const bootstrapExpiry = tool?.imagePromptExpiresByProject?.[projectId];
  // A later bootstrap can revoke capability without publishing a new expiry.
  // Both timestamps are generated by the target workstation.
  const useBootstrap = !current || bootstrapSnapshotAt > current.checkedAt ||
    bootstrapExpiry > (current.expiresAt ?? current.bootstrapExpiry ?? 0);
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
    setCheck({ scope, value: imageCapability, expiresAt, bootstrapExpiry, controller,
      checkedAt: useBootstrap ? bootstrapSnapshotAt : current.checkedAt });
    try {
      const status = await api(`/api/tools/${encodeURIComponent(tool.id)}/status?${new URLSearchParams({
        projectId, refresh: "1",
      })}`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
      if (controller.signal.aborted) return;
      setCheck({ scope, value: status.imagePrompt, expiresAt: status.imagePromptExpiresAt, bootstrapExpiry,
        checkedAt: status.checkedAt });
    } catch {
      if (!controller.signal.aborted) setCheck({ scope, bootstrapExpiry, checkedAt: bootstrapSnapshotAt });
    }
  }

  return { imageCapability, refresh, checking: current?.controller?.signal.aborted === false };
}

function selectDispatch({
  pickingSession, verifiedSessionId, toolId, taskId, projectId, kind, resultId, sourceRange,
  materialPayload, entryId, forkRequested, forkFromAssignmentId, cursorId, forkTarget, sessionId, automaticResume, canCompileContext, revisionOfReviewId, revisionQuoteRange,
}, selectedSessionId) {
  if (pickingSession && (!verifiedSessionId || verifiedSessionId !== selectedSessionId)) return null;
  const fields = { toolId };
  if (!taskId) {
    fields.projectId = projectId;
    if (kind === "assistant") fields.kind = kind;
  }
  if (resultId) fields.sourceResultId = resultId;
  if (resultId && sourceRange) fields.sourceRange = sourceRange;
  if ((resultId || materialPayload?.kind === "external") && materialPayload) fields.material = materialPayload;
  if (entryId) fields.resumeFromAssignmentId = entryId;
  if (revisionOfReviewId) {
    fields.revisionOfReviewId = revisionOfReviewId;
    if (entryId && revisionQuoteRange) fields.revisionQuoteRange = revisionQuoteRange;
  }
  if (forkRequested) {
    fields.forkFromAssignmentId = forkFromAssignmentId;
    if (cursorId) fields.cursorId = cursorId;
    const target = cursorId && forkTargetInput(forkTarget);
    if (target) fields.target = target;
  }
  if (pickingSession) fields.sessionId = sessionId;
  const actionPath = automaticResume ? "/recent"
    : forkRequested ? "/fork" : fields.material && taskId ? "/material" : fields.sourceRange ? "/excerpt" : "";
  const base = taskId ? `/api/tasks/${encodeURIComponent(taskId)}/assignments${actionPath}` : "/api/tasks";
  return { target: base + (canCompileContext ? "/context" : ""), fields };
}

function buildDispatchRequest({
  projectAvailable, toolAvailable, missingSource, missingRecentSession, unsupportedSession, materialBlocked, canReferenceProjectFiles,
  workstationUuid, projectId, selection, taskObjective, taskResumeVersion, resultText, sourceRange, materialText,
  collectDiffs, automaticResume, composerSettings, canCompileContext, enabled, pinIds, excludeIds,
}, { instruction, instructionParts, fileReferenceBinding }, settings) {
  const validReference = canReferenceProjectFiles && fileReferenceBinding?.workstationUuid === workstationUuid &&
    fileReferenceBinding.projectId === projectId;
  if (!projectAvailable || !toolAvailable || missingSource || missingRecentSession || unsupportedSession || materialBlocked || !instruction?.trim() ||
    (instructionParts && (instructionParts.length > instructionPartLimit || !validReference))) return null;
  if (!selection) return null;
  const { target } = selection;
  const fields = { ...selection.fields };
  if (fields.material) {
    const body = fields.material.kind === "external" ? formatExternalHandoffPrompt(instruction, fields.material)
      : formatHandoffPrompt(taskObjective, handoffSourceText(resultText, sourceRange), instruction, materialText);
    if (new TextEncoder().encode(body).length > handoffPromptByteLimit) return { materialTooLarge: true };
  }
  fields.instruction = instruction;
  if (instructionParts) Object.assign(fields, { instructionParts, fileReferenceBinding });
  if (collectDiffs) fields.collectDiffs = true;
  if (automaticResume) fields.expectedTaskVersion = taskResumeVersion;
  for (const field of ["modelId", "reasoningEffort", "expectedSessionModelId"]) {
    const value = settings?.[field];
    if (value) fields[field] = value;
  }
  const sessionOptions = Object.fromEntries(Object.entries(settings?.sessionOptions ?? {}).filter(([, value]) => value));
  if (Object.keys(sessionOptions).length) fields.sessionOptions = sessionOptions;
  if (composerSettings) fields.composerSettings = true;
  if (canCompileContext) fields.context = { enabled, pinIds, excludeIds };
  return { target, fields };
}

function serializeContextRequest(request) {
  if (!request?.fields) return null;
  if (!request.fields.composerSettings) return JSON.stringify({ target: request.target, input: request.fields });
  // Model settings are frozen at send time and do not change the compiled context.
  const { modelId, reasoningEffort, expectedSessionModelId, sessionOptions, ...input } = request.fields;
  return JSON.stringify({ target: request.target, input });
}

function useContextRequest(selectionFields, requestOptions, instruction, instructionParts, fileReferenceBinding, sessionId, model) {
  return useMemo(() => {
    if (!requestOptions.canCompileContext) return null;
    // Older saved drafts may contain CRLF. Match the editor's line endings.
    const selection = selectDispatch(selectionFields, sessionId);
    return serializeContextRequest(buildDispatchRequest({ ...requestOptions, selection }, {
      instruction: instruction.replace(/\r\n?/gu, "\n"), instructionParts, fileReferenceBinding,
    }, model));
  }, [selectionFields, requestOptions, instruction, instructionParts, fileReferenceBinding, sessionId, model]);
}

// A steer carries plain text only; anything else goes out as a dispatch.
function isPlainDraft(draft) {
  return !draft?.image && !draft?.instructionParts && !draft?.instruction?.trimStart().startsWith("/");
}

// Where a cursor fork lands. The title of a new task is optional and does not change the draft.
function ForkTarget({ target, disabled, onChange, onPick }) {
  const label = target?.taskId ? `任务「${target.title || "已选任务"}」` : target?.new ? "新任务" : "当前任务";
  return <div className="fork-target">
    <span className="muted">分叉到</span>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger type="button" className="quiet" disabled={disabled} aria-label={`分叉到：${label}`}>
        {label}<ChevronDown size={13} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-max min-w-40">
        <DropdownMenuItem onClick={() => onChange(null)}>当前任务</DropdownMenuItem>
        <DropdownMenuItem onClick={() => onChange({ new: true, title: target?.new ? target.title : "" })}>新建任务</DropdownMenuItem>
        {onPick && <DropdownMenuItem onClick={onPick}>选择已有任务…</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    {target?.new && <input type="text" aria-label="新任务标题" placeholder="新任务标题（可选）" maxLength={160}
      value={target.title ?? ""} disabled={disabled} onChange={event => onChange({ new: true, title: event.target.value })} />}
  </div>;
}

const startupStages = new Set(["starting", "creating_session", "resuming_session"]);

export function DispatchForm({
  projects, tools, assistantConflict, onSubmit, busy, task, selectedResult, sourceRange, useWholeResult, resumeFrom, forkFrom, clearSource,
  continueRecent, hasRecentSession, automaticResume, recentChanged, waitingForRecent, removeHandoff, handoffToolId, chooseHandoffTool,
  taskSessions = noTaskSessions, recentSessionKey, assignmentsById, resumeAssignment, onExistingSessionTarget,
  runningEntry, onSteerUpdate, forkSourceRefreshing, refreshForkSource, onForkTarget, onPickForkTarget, movedSessions, onMovedSessionsSeen,
  drafts, inputRef, uploadingImage, dispatchRecoveries, updateRecovery, onRestoreStructured,
  recoveryProject, consumeRecoveryProject, dispatchSource, draftRestoreGenerations, importFiles, setImportFiles, targetLabel, onManageProjects,
  newTaskSeed, onConsumeNewTaskSeed, onDraftSourceChange, targetControl, canHandoffMaterials, canPreviewSession, canFollowSession, queueSnapshotAt,
  feedbackStore, canReadSessionTelemetry, composerSettings, sourceBodyPending, canCompileContext: contextCapability, memoryAccess, independentReview, reviewDefaults, reviewRevision, onRemoveRevision,
  getReviewPreference, onReviewPreference,
  canReferenceProjectFiles: fileReferenceCapability, isPendingInstruction, pendingDraftCommands, pendingContextReview,
}) {
  const client = useContext(WorkspaceContext);
  const { api, dispatchChoices, dispatchChoiceStore, draftJournal, dispatchDraftJournal, modelChoices, hasDraftImageRoom, subscribe, pollWhileVisible } = client;
  const editorAnchor = useRef(null);
  const [readingSession, setReadingSession] = useState(null);
  const [externalDraft, setExternalDraft] = useState(() => task ? null : client.externalDraft ?? null);
  const workstationUuid = memoryAccess.workstationUuid ?? null;
  const canReferenceProjectFiles = fileReferenceCapability && Boolean(workstationUuid) && !externalDraft;
  const choiceKey = task?.taskId ?? null;
  const savedChoice = useDraftValue(dispatchChoiceStore, choiceKey);
  const savedDraftExists = useDraftValue(drafts, savedChoice?.draftKey, Boolean);
  const availableTools = tools.filter(tool => tool.available);
  const activeProjects = projects.filter(project => !project.archived);
  const runnableProjects = activeProjects.filter(project => !project.directoryUnavailable);
  const usable = availableTools.length > 0 && (task || runnableProjects.length > 0);
  const assistant = activeProjects.find(project => project.kind === "assistant");
  const explicitProject = newTaskSeed?.content?.externalHandoff ? undefined : newTaskSeed?.projectId;
  const requestedProject = explicitProject ?? (newTaskSeed && assistant?.id);
  const remembered = (savedChoice?.draftKey && !savedDraftExists) ||
    (!task && newTaskSeed && assistant) || (requestedProject && savedChoice?.project !== requestedProject) ? null : savedChoice;
  const preferredProject = requestedProject ?? assistant?.id ?? (runnableProjects.length === 1 ? runnableProjects[0].id : "");
  const preferredKind = explicitProject ? newTaskSeed?.kind : preferredProject === assistant?.id ? "assistant" : undefined;
  const preferredTool = !task || availableTools.length === 1 ? availableTools[0]?.id ?? "" : "";
  const defaultSessionMode = task ? "recent" : "new";
  const [dispatchChoice, setChoice] = useState(() => ({
    project: recoveryProject?.id ??
      (remembered?.project === "" || projects.some(project => project.id === remembered?.project) ? remembered.project : preferredProject),
    kind: recoveryProject ? recoveryProject.kind
      : remembered && (remembered.project === "" || projects.some(project => project.id === remembered.project)) ? remembered.kind : preferredKind,
    tool: remembered?.tool === "" || availableTools.some(tool => tool.id === remembered?.tool) ? remembered.tool : preferredTool,
    sessionMode: remembered?.sessionMode ?? defaultSessionMode,
    sessionId: remembered?.sessionId ?? "",
  }));
  const choice = externalDraft
    ? { project: externalDraft.projectId, kind: externalDraft.kind, tool: externalDraft.toolId, sessionMode: "new", sessionId: "" }
    : !task && !dispatchChoice.tool ? { ...dispatchChoice, tool: preferredTool } : dispatchChoice;
  const selectedProject = choice.project;
  const [modelRevision, refreshModel] = useState(0);
  const [overlay, setActiveOverlay] = useState(null);
  const [sessionsAfterSwitch, setSessionsAfterSwitch] = useState(false);
  const [modelStatusHost, setModelStatusHost] = useState(null);
  const [contextHost, setContextHost] = useState(null);
  const [modelValidation, setModelValidation] = useState(null);
  const [imageCheck, setImageCheck] = useState(null);
  const [textCheck, setTextCheck] = useState(null);
  const [preview, setPreview] = useState(null);
  const [materialProblem, setMaterialProblem] = useState("");
  const [diffCollection, setDiffCollection] = useState(() => new Map());
  const [submitting, setSubmitting] = useState(false);
  const submittingDraft = useRef(null);
  const explicitSettingsDraft = useRef(null);
  const optionsTrigger = useRef(null);
  const sessionsTrigger = useRef(null);
  const sessionsId = useId();
  const sessionMenuId = useId();
  const optionsId = useId();
  const projectId = task?.projectId ?? selectedProject;
  const targetDraftKey = (id, kind) => projectDraftKey(id, workstationUuid, kind === "assistant");
  const unassignedKey = targetDraftKey("");
  const unassignedDraft = useDraftValue(drafts, unassignedKey, Boolean);
  const taskKey = task ? JSON.stringify(["task", task.taskId]) : null;
  const pointDraft = Boolean(task && dispatchSource?.cursorId);
  const draftKey = task ? (pointDraft ? forkPointDraftKey(task.taskId, dispatchSource) : taskKey) : externalDraft ? JSON.stringify(["external",externalDraft.key, projectId]) : targetDraftKey(projectId, choice.kind);
  const [keepDraft, setKeepDraft] = useState(keepTextDrafts);
  const [keepDispatch, setKeepDispatch] = useState(keepDispatchDrafts);
  const [savedDrafts, setSavedDrafts] = useState(null);
  const [savedDispatchDrafts, setSavedDispatchDrafts] = useState(null);
  const [draftModel, setDraftModel] = useState(null);
  const [draftError, setDraftError] = useState("");
  const activeDraftKey = useRef(draftKey);
  useLayoutEffect(() => { activeDraftKey.current = draftKey; }, [draftKey]);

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

  useEffect(() => {
    let current = true;
    setSavedDispatchDrafts(null);
    if (keepDispatch) dispatchDraftJournal.read(draftKey).then(versions => {
      if (current) setSavedDispatchDrafts({ key: draftKey, versions });
    }).catch(() => {
      if (current) setDraftError("浏览器无法读取派发设置草稿。");
    });
    return () => { current = false; };
  }, [dispatchDraftJournal, draftKey, keepDispatch]);

  function showSavedVersions(key, versions) {
    if (activeDraftKey.current === key) setSavedDrafts({ key, versions });
  }

  function saveTextDraft(draft, key = draftKey) {
    if (externalDraft || dispatchSource?.cursorId || !keepTextDrafts()) return Promise.resolve(false);
    return draftJournal.record(key, draft?.revision, draft?.instruction ?? "", undefined, draft?.contextReview, draft).then(versions => {
      showSavedVersions(key, versions);
      return true;
    }).catch(() => {
      if (activeDraftKey.current === key) setDraftError("无法保存文本草稿，输入仍保留在当前窗口。");
      return false;
    });
  }

  function saveDispatchDraft(draft, key, settings) {
    if (externalDraft || dispatchSource?.cursorId || !keepDispatchDrafts()) return Promise.resolve(false);
    return dispatchDraftJournal.record(key, draft?.revision, draft?.instruction ?? "", settings, draft?.contextReview, draft).then(versions => {
      if (activeDraftKey.current === key) setSavedDispatchDrafts({ key, versions });
      return true;
    }).catch(() => {
      if (activeDraftKey.current === key) setDraftError("浏览器无法保存派发设置，输入仍保留在当前窗口。");
      return false;
    });
  }

  function rememberDraftChoice(hasDraft) {
    if (pointDraft || externalDraft) return;
    onDraftSourceChange(hasDraft);
    const saved = dispatchChoices.get(choiceKey);
    if (saved && !saved.draftKey) return;
    if (hasDraft) {
      if (saved?.draftKey !== draftKey || saved?.project !== choice.project || saved?.kind !== choice.kind || saved?.tool !== choice.tool ||
        saved?.sessionMode !== choice.sessionMode || saved?.sessionId !== choice.sessionId) {
        dispatchChoices.set(choiceKey, { ...choice, draftKey });
      }
    }
    else if (saved?.draftKey === draftKey) dispatchChoices.delete(choiceKey);
  }

  function chooseDispatch(changes) {
    const next = { ...choice, ...changes };
    if (next.project === preferredProject && next.kind === preferredKind && next.tool === preferredTool && next.sessionMode === defaultSessionMode && !next.sessionId) {
      const nextDraftKey = task ? draftKey : targetDraftKey(next.project, next.kind);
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
    setDiffCollection(previous => {
      const next = new Map(previous);
      for (const scope of next.keys()) if (JSON.parse(scope)[0] === key) next.delete(scope);
      return next;
    });
    if (pointDraft) return;
    if (externalDraft) { setExternalDraft(null); return; }
    setChoice(previous => ({ ...previous, sessionMode: defaultSessionMode, sessionId: "" }));
  }), [subscribe, choiceKey, draftKey, defaultSessionMode, externalDraft, pointDraft]);
  useLayoutEffect(() => subscribe("external-draft", () => {
    if (!task) setExternalDraft(client.externalDraft ?? null);
  }), [subscribe, task, client]);
  const storedRecovery = dispatchRecoveries.get(taskKey);
  const pointRecovery = pointDraft ? dispatchRecoveries.get(draftKey) : undefined;
  const recovered = pointDraft ? pointRecovery ?? (storedRecovery?.source?.cursorId === dispatchSource.cursorId && storedRecovery.source.forkFromAssignmentId === dispatchSource.forkFromAssignmentId ? storedRecovery : undefined) : dispatchRecoveries.get(draftKey);
  const recoveryKey = pointDraft && recovered && !pointRecovery ? taskKey : draftKey;
  const canCompileContext = contextCapability && !recovered?.legacyContextDispatch;
  const material = useHandoffMaterial(api, task?.taskId, selectedResult, recovered, pointDraft);
  const forkRequested = Boolean(dispatchSource?.forkFromAssignmentId);
  const handoffRecovery = recovered?.handoff === true && !resumeFrom;
  const sessionMode = recovered?.sessionMode ?? choice.sessionMode;
  const sessionId = recovered?.sessionId ?? choice.sessionId;
  function pendingDraftCommand(revision) {
    return pendingDraftCommands.find(command => command.draft?.key === draftKey &&
      (command.draft.revision === revision || command.draft.persistentRevision === revision));
  }

  function chooseSession(changes) {
    if (externalDraft) return;
    const draft = drafts.current.get(draftKey);
    const modeChanged = changes.sessionMode !== undefined && changes.sessionMode !== sessionMode;
    if (draft && (modeChanged || changes.sessionId !== sessionId)) explicitSettingsDraft.current = draft;
    if (recovered) updateRecovery(recoveryKey, changes);
    else chooseDispatch(changes);
  }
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
  const currentProject = projects.find(project => project.id === projectId);
  const project = task || sameTargetKind(currentProject, choice.kind) ? currentProject : undefined;
  const isAssistant = project?.kind === "assistant";
  const projectAvailable = Boolean(project && !project.archived && !project.directoryUnavailable);
  const { imageCapability, refresh, checking } = useImageConnection(workstationUuid, projectAvailable ? projectId : null, isAssistant, tool, queueSnapshotAt);
  const recoveryNeedsImage = recovered?.requireImage;
  const revisionOfReviewId = dispatchSource?.revisionOfReviewId;
  const revisionBlocked = Boolean(revisionOfReviewId && reviewRevision !== true);
  const missingSource = revisionBlocked || dispatchSource?.unknownRange || (dispatchSource?.resultId && (!selectedResult ||
    (dispatchSource.range && !isValidSourceRange(selectedResult.text, dispatchSource.range)))) ||
    (dispatchSource?.assignmentId && (!resumeFrom?.item.sessionId || resumeFrom.item.state !== "succeeded" || resumeFrom.item.canResume === false)) ||
    (forkRequested && (forkSourceRefreshing || (dispatchSource.cursorId
      ? !forkFrom?.item.forkPoints?.some(point => point.cursorId === dispatchSource.cursorId && point.canFork)
      : !forkFrom?.item.canFork || forkFrom.item.forkStatus === "unknown")));
  const imageConnection = <div className="composer-input-note">
    <span aria-live="polite">{checking ? "正在检查图片连接…" : imageCapability === true
      ? "连接声明支持图片。当前模型能力以执行为准。" : imageCapability === false
        ? "连接未声明图片能力。请换工具或移除截图。" : "图片连接待检查。当前模型能力以执行为准。"}</span>
    {toolAvailable && projectAvailable && <button type="button" className="quiet" disabled={checking || busy}
      onClick={refresh}>检查连接</button>}
  </div>;
  const entry = resumeFrom?.item;
  const canChooseExisting = !isAssistant && !externalDraft && !entry && !dispatchSource?.resultId && !selectedResult && !forkRequested && !handoffRecovery;
  const pickingSession = canChooseExisting && sessionMode === "existing";
  const unsupportedSession = isAssistant && sessionMode === "existing";
  const showSessionMenu = !externalDraft && !forkRequested && !selectedResult && !dispatchSource?.resultId && !handoffRecovery;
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
  const sendLabel = forkRequested ? !dispatchSource?.cursorId && forkFrom?.item.forkStatus === "created" ? "发送到分支" : "确认分叉并发送"
    : action === "续聊" ? "发送消息" : `提交${action}`;
  const sendState = submitting ? "submitting" : occupied ?? "ready";
  const SendIcon = submitting ? LoaderCircle : occupied ? Clock : ArrowUp;
  const sendHintId = useId();
  const recentSessionId = awaitingRecent?.targetSessionId ?? (automaticResume ? entry?.sessionId : null);
  const recentAnchor = (recentSessionId && task?.assignments.find(item =>
    item.toolId === toolId && item.sessionId === recentSessionId && item.canResume !== false))
    || awaitingRecent || (automaticResume ? entry : null);
  const modelTarget = recovered?.modelTarget;
  const modelRecovery = modelTarget
    ? modelTarget.workstationUuid === workstationUuid && modelTarget.toolId === toolId && modelTarget.sessionMode === sessionMode &&
      (!modelTarget.sessionId || !targetSessionId || modelTarget.sessionId === targetSessionId) &&
      modelTarget.assignmentId === dispatchSource?.assignmentId && modelTarget.forkFromAssignmentId === dispatchSource?.forkFromAssignmentId && modelTarget.cursorId === dispatchSource?.cursorId &&
      modelTarget.resultId === dispatchSource?.resultId ? recovered : null
    : recovered?.structured || forkRequested ? recovered : null;
  const modelScope = JSON.stringify([
    workstationUuid, projectId, toolId, recentAnchor ? "最近会话" : action, recentAnchor?.assignmentId ?? targetSessionId,
    selectedResult?.resultId, draftKey, modelRecovery?.key,
  ]);
  const modelBlocked = Boolean(modelValidation?.scope === modelScope && modelValidation.message);
  const restoreGeneration = useDraftValue(draftRestoreGenerations, draftKey);
  const overlayScope = JSON.stringify([modelScope, modelRevision, restoreGeneration, workstationUuid]);
  const sessionScope = JSON.stringify([workstationUuid, projectId, selectedToolId, draftKey, modelRevision, restoreGeneration, recovered?.key]);
  const scopeFor = kind => kind === "sessions" || kind === "session-menu" ? sessionScope : overlayScope;
  const expectedScope = scopeFor(overlay?.kind);
  const activeOverlay = overlay && overlay.scope === expectedScope ? overlay.kind : null;
  const setOverlay = kind => setActiveOverlay(kind ? { scope: scopeFor(kind), kind } : null);
  useLayoutEffect(() => {
    setActiveOverlay(current => {
      if (current?.kind === "sessions") return canChooseExisting && current.scope === sessionScope ? current : null;
      if (current?.kind === "session-menu") return showSessionMenu && current.scope === sessionScope ? current : null;
      return current?.scope === overlayScope ? current : null;
    });
  }, [overlayScope, sessionScope, canChooseExisting, showSessionMenu]);
  const sessionsOpen = canChooseExisting && activeOverlay === "sessions";
  const sessionCatalogActive = (sessionsOpen || pickingSession) && projectAvailable && toolAvailable;
  const sessionCatalog = useSessionCatalog(sessionCatalogActive, projectId, toolId, sessionScope);
  const selectedSessionIsListed = Boolean(pickingSession && sessionId &&
    sessionCatalog.sessions.some(session => session.sessionId === sessionId));
  const verifiedSessionId = selectedSessionIsListed ? sessionId : undefined;
  const verifiedExistingKey = pickingSession && verifiedSessionId && toolId
    ? JSON.stringify([toolId, verifiedSessionId]) : null;
  const targetTaskSession = taskSessionTarget(taskSessions, entry?.assignmentId, verifiedExistingKey);
  useLayoutEffect(() => {
    onExistingSessionTarget?.(choiceKey, verifiedExistingKey);
    return () => onExistingSessionTarget?.(choiceKey, null);
  }, [onExistingSessionTarget, choiceKey, verifiedExistingKey]);
  // A session picked from the list that has since moved to another task is no longer a target here.
  useLayoutEffect(() => {
    if (sessionMode === "existing" && sessionId && toolId && movedSessions?.has(JSON.stringify([toolId, sessionId]))) {
      chooseSession({ sessionMode: defaultSessionMode, sessionId: "" });
    }
    if (movedSessions) onMovedSessionsSeen?.();
  }, [movedSessions]);
  const sessionSelectionBlocked = pickingSession && !verifiedSessionId && projectAvailable && toolAvailable;
  const sessionMenuOpen = showSessionMenu && activeOverlay === "session-menu";
  const sessionTarget = describeSessionTarget();
  // While the session being read is running and is also the send target, sending adds to that turn.
  // With another target it dispatches there, unless the user asks to supplement this turn.
  const runningId = runningEntry?.item.assignmentId;
  const runningTaskSession = taskSessions.byAssignment.get(runningId);
  const runningSession = taskSessions.multiple ? runningTaskSession : undefined;
  const runningName = runningSession ? `${runningSession.name} 的当前轮` : "当前轮";
  const steer = useSteer(feedbackStore, choiceKey, runningId, api, onSteerUpdate);
  const runningFeedback = useDispatchFeedback(feedbackStore, choiceKey, runningId);
  const targetsRunning = sessionTarget.kind === "resume" ? Boolean(runningTaskSession) && targetTaskSession === runningTaskSession
    : sessionTarget.kind === "waiting" ? waitingForRecent.assignmentId === runningId : sessionTarget.kind === "none";
  // The user's choice covers one turn and one send target. Changing either returns to the default.
  const sendScope = JSON.stringify([runningId, sessionTarget.kind, targetTaskSession?.key ?? verifiedExistingKey]);
  const [sendMode, setSendMode] = useState(null);
  useLayoutEffect(() => { setSendMode(mode => mode?.steer ? null : mode); }, [sendScope]);
  const [steerProblem, setSteerProblem] = useState(null);
  const hasInstruction = useDraftValue(drafts, draftKey, draft => Boolean(draft?.instruction));
  const plainDraft = useDraftValue(drafts, draftKey, isPlainDraft);
  const steerFits = !externalDraft && !forkRequested && !selectedResult && !dispatchSource?.resultId && !handoffRecovery && !revisionOfReviewId;
  const canSteer = Boolean(runningId) && steerFits && (steer.allowed || steer.sending || runningFeedback?.canSteer || runningFeedback?.steerSupported);
  const defaultSteer = canSteer && (sendMode?.scope === sendScope ? sendMode.steer : !recovered && targetsRunning);
  // Text keeps the way it was going to be sent when typing began, even if the turn starts, pauses or ends
  // meanwhile. Only the switch, another send target or an empty composer changes it.
  const targetKey = sessionTarget.kind === "new" ? "new" : targetTaskSession?.key ?? verifiedExistingKey;
  const [hold, setHold] = useState(null);
  const held = hold && hasInstruction && steerFits && hold.draftKey === draftKey &&
    !(hold.targetKey && targetKey && hold.targetKey !== targetKey) ? hold : null;
  // Before the first live state, and while the tool starts, nothing says whether the turn takes supplements.
  // Text typed meanwhile is neither held nor sent, unless the user chooses to dispatch it.
  const steerUnknown = Boolean(runningId) && !canSteer && !held && steerFits && hasInstruction &&
    (!runningFeedback || (startupStages.has(runningFeedback.stage) && !runningFeedback.stopRequested)) && targetsRunning && !recovered && !missingRecentSession && sendMode?.scope !== sendScope;
  // Not held as a dispatch while none could be sent.
  const holdable = hasInstruction && steerFits && (defaultSteer || (!missingRecentSession && !steerUnknown));
  useLayoutEffect(() => {
    if (held) return;
    const next = holdable ? { draftKey, targetKey, runningId, steer: defaultSteer } : null;
    // Returned text may have set its own hold after this render.
    setHold(current => current === hold ? next : current);
  }, [held, hold, holdable, draftKey, targetKey, runningId, defaultSteer]);
  const steerEnded = Boolean(held?.steer) && (!canSteer || held.runningId !== runningId);
  const wantsSteer = steerEnded || (held ? held.steer : defaultSteer);
  const steering = wantsSteer && plainDraft;
  const pause = steerEnded ? "要补充的一轮已结束，或不在正在查看的会话中"
    : canSteer && !steer.allowed ? steerPause(runningFeedback, steer) : "";
  const awaitingSteer = steerUnknown && plainDraft;
  const awaitingHint = runningFeedback?.stale ? "实时连接已中断，暂不能确认能否补充" : "正在确认当前轮能否补充";
  const chooseSteer = value => { setSendMode({ scope: sendScope, steer: value }); setHold(null); };
  const resetSendMode = () => { setSendMode(null); setHold(null); };

  function describeSessionTarget() {
    const { multiple } = taskSessions;
    const toolName = tool?.name ?? toolId;
    const finish = target => ({
      ...target,
      summary: `下一条发送到 ${[target.primary, target.detail].filter(Boolean).join(" · ")}`,
      title: [target.session?.name ?? target.primary, target.detail, toolName, target.sessionId].filter(Boolean).join(" · "),
    });
    if (entry) {
      const session = targetTaskSession;
      const turn = resumeFrom?.turn ? `第 ${resumeFrom.turn} 次派发` : "";
      return finish({
        kind: "resume", session: multiple ? session : undefined, emphasis: multiple, sessionId: entry.sessionId,
        primary: multiple && session ? session.name : "续聊",
        detail: automaticResume ? ["最近", turn].filter(Boolean).join(" · ") : turn,
      });
    }
    if (missingRecentSession) {
      if (recentChanged) return finish({ kind: "changed", primary: "会话已变化" });
      if (waitingForRecent) {
        const turn = assignmentsById?.get(waitingForRecent.assignmentId)?.turn;
        return finish({ kind: "waiting", primary: "等待会话", detail: turn ? `第 ${turn} 次派发` : "" });
      }
      return finish({ kind: "none", primary: "无可续会话" });
    }
    if (pickingSession) {
      if (!verifiedSessionId) return finish({ kind: "existing", primary: "选择会话" });
      const session = targetTaskSession;
      const listed = sessionCatalog.sessions.find(item => item.sessionId === verifiedSessionId);
      return finish({
        kind: "existing", session: multiple ? session : undefined, emphasis: Boolean(multiple && session),
        sessionId: verifiedSessionId, primary: session?.name ?? (listed?.title?.trim() || "已有会话"),
        detail: verifiedSessionId.slice(-8),
      });
    }
    return finish({ kind: "new", primary: "新会话" });
  }

  function closeSessionMenu(restoreFocus) {
    setOverlay(null);
    if (restoreFocus) sessionsTrigger.current?.focus({ preventScroll: true });
  }

  function pickTaskSession(session) {
    setOverlay(null);
    resetSendMode();
    if (session.key === recentSessionKey && hasRecentSession) restoreRecentSession();
    else resumeAssignment(session.resumable.item.assignmentId);
  }

  function pickNewSession() {
    setOverlay(null);
    removeSource();
  }

  function pickExistingSession() {
    // Without a resumed session the list opens in place; the mode only changes once a session is picked.
    if (isAssistant) return;
    resetSendMode();
    if (pickingSession || !entry) return setOverlay("sessions");
    // Leaving a resumed session changes the session scope (tool and recovery key), so the
    // list opens on the next render instead, keeping the resumed session's tool.
    const changes = { sessionMode: "existing", sessionId: "" };
    changes[recovered ? "toolId" : "tool"] = entry.toolId;
    if (dispatchSource) clearSource();
    chooseSession(changes);
    setOverlay(null);
    setSessionsAfterSwitch(true);
  }

  useLayoutEffect(() => {
    if (!sessionsAfterSwitch || !pickingSession) return;
    setSessionsAfterSwitch(false);
    setOverlay("sessions");
  }, [sessionsAfterSwitch, pickingSession]);

  function closeSessions(restoreFocus) {
    setOverlay(null);
    if (restoreFocus) sessionsTrigger.current?.focus({ preventScroll: true });
  }

  function openSessions() {
    if (sessionsOpen) return closeSessions(false);
    setOverlay("sessions");
  }

  function toggleSessionMenu() {
    setSessionsAfterSwitch(false);
    if (sessionsOpen || sessionMenuOpen) return closeSessions(false);
    setOverlay("session-menu");
  }

  useLayoutEffect(() => {
    if (!task && recoveryProject) {
      chooseDispatch({ project: recoveryProject.id, kind: recoveryProject.kind, sessionId: "" });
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
      instruction: inputRef.current?.read().instruction ?? "",
      fileReferences: projectFilePaths(inputRef.current?.read().instructionParts),
      materialText: material.formatted,
      image: image && `${image.file.name} · ${imageSize(image.file.size)} · ${image.width}×${image.height}${image.isResized ? " · 缩小后的发送版本" : ""}`,
    });
  }

  function removeSource() {
    resetSendMode();
    clearSource();
    if (!pointDraft) chooseSession({ sessionMode: "new", sessionId: "" });
  }

  function restoreRecentSession() {
    if (!recovered) chooseSession({ sessionMode: "recent", sessionId: "" });
    continueRecent();
  }

  function chooseProject(id) {
    if (externalDraft) return;
    const draft = drafts.current.get(unassignedKey);
    const kind = projects.find(project => project.id === id)?.kind === "assistant" ? "assistant" : undefined;
    const targetKey = targetDraftKey(id, kind);
    if (!selectedProject && id && draft && !drafts.current.has(targetKey)) {
      const settings = draft.dispatch && {
        ...draft.dispatch, projectId: id, kind, toolId: preferredTool, sessionId: "",
        modelId: undefined, reasoningEffort: undefined, sessionOptions: undefined, collectDiffs: false,
      };
      const moved = setDraft(drafts.current, targetKey, { ...draft, dispatch: settings });
      drafts.current.delete(unassignedKey);
      const cleanUp = () => setDraftError("项目草稿已保留，未能清理旧草稿。");
      if (moved.instruction) void saveTextDraft(moved, targetKey).then(saved => {
        if (saved) return draftJournal.remove(unassignedKey, draft.revision);
      }).catch(cleanUp);
      if (settings) void saveDispatchDraft(moved, targetKey, settings).then(saved => {
        if (saved) return dispatchDraftJournal.remove(unassignedKey, draft.revision);
      }).catch(cleanUp);
    }
    chooseDispatch({ project: id, kind, tool: preferredTool, sessionId: "", ...(assistant ? { sessionMode: "new" } : {}) });
  }


  const picker = <ToolPicker tools={tools} toolId={toolId} disabled={busy || !!entry || forkRequested || !!externalDraft}
    open={activeOverlay === "tool"} onOpenChange={open => setOverlay(open ? "tool" : null)} side={task ? "top" : "bottom"}
    onChange={value => {
      if (selectedResult) chooseHandoffTool(value);
      else if (recovered) updateRecovery(recoveryKey, { toolId: value, sessionId: "" });
      else chooseDispatch({ tool: value, sessionId: "" });
    }} />;
  const diffCollectionScope = JSON.stringify([draftKey, toolId, recovered?.key]);
  const collectDiffs = canHandoffMaterials && toolId === "codex" && (diffCollection.get(diffCollectionScope) ?? recovered?.input.collectDiffs === true);

  function draftSettings(draft) {
    const { candidateIds, includeTests, inherit, reuseFromAssignmentId, requiresReselection, requiresText, text } = material.choice;
    const savedMaterial = { candidateIds, includeTests, inherit, reuseFromAssignmentId, requiresReselection,
      requiresText: Boolean(requiresText || text?.trim()) || undefined };
    const model = draftModel?.scope === modelScope ? draftModel : null;
    const source = automaticResume && entry ? { assignmentId: entry.assignmentId }
      : dispatchSource ?? (sessionMode === "recent" ? recovered?.source : null);
    const explicitResume = entry && !automaticResume;
    const settings = {
      projectId, ...(!task && isAssistant ? { kind: "assistant" } : {}), toolId, sessionMode: explicitResume ? "new" : sessionMode, sessionId: explicitResume ? "" : sessionId, source,
      modelId: model?.modelId, reasoningEffort: model?.reasoningEffort, sessionOptions: model?.sessionOptions,
      skipDefaults: model?.skipDefaults || undefined,
      collectDiffs, requireImage: Boolean(recoveryNeedsImage || draft?.image),
      material: Object.values(savedMaterial).some(Boolean) ? savedMaterial : undefined,
    };
    if (draft?.instruction || (!task && selectedProject !== preferredProject) || choice.tool !== preferredTool ||
        (recovered?.toolId && recovered.toolId !== preferredTool) || sessionMode !== defaultSessionMode || sessionId ||
        (!automaticResume && source) || settings.modelId || settings.reasoningEffort || settings.skipDefaults ||
        Object.values(settings.sessionOptions ?? {}).some(Boolean) || settings.collectDiffs ||
        settings.requireImage || settings.material) return settings;
  }

  function saveDrafts(draft) {
    const keepSettings = keepDispatchDrafts();
    const settings = keepSettings && draft ? draftSettings(draft) : undefined;
    if (draft && keepSettings && drafts.get(draftKey) === draft) {
      if (!draft.instruction && !draft.image && !settings) {
        drafts.current.delete(draftKey);
        rememberDraftChoice(false);
      } else if (JSON.stringify(draft.dispatch) !== JSON.stringify(settings)) {
        drafts.current.set(draftKey, { ...draft, dispatch: settings });
      }
    }
    return Promise.all([saveTextDraft(draft), keepSettings && saveDispatchDraft(draft, draftKey, settings)])
      .then(saved => saved.some(Boolean));
  }

  function applyImport({ text, image }) {
    if (!image && !text) return "没有可导入的内容。";
    if (externalDraft && image) return "跨机交接仅接受文字材料。";
    if (image && !hasDraftImageRoom(draftKey)) return "本页最多保留 4 张待提交截图。";
    const content = appendDraftInstruction(drafts.current.get(draftKey), { instruction: text?.replace(/\r\n?/gu, "\n") });
    if (content.instruction.length > instructionLimit) return "合并后的指令超过长度上限，请缩短内容再导入。";
    const draft = setDraft(drafts.current, draftKey, { ...content, ...(image ? { image } : {}) });
    if (text) inputRef.current?.write(draft);
    rememberDraftChoice(true);
    void saveDrafts(draft);
    return null;
  }

  useEffect(() => {
    if (task || !newTaskSeed) return;
    const incoming = newTaskSeed.content;
    if (!incoming?.externalHandoff && requestedProject && !recoveryProject &&
        (selectedProject !== requestedProject || choice.kind !== preferredKind || (assistant && !recovered && (sessionMode !== "new" || sessionId)))) {
      chooseDispatch({ project: requestedProject, kind: preferredKind, tool: preferredTool, sessionMode: "new", sessionId: "" });
      return;
    }
    if (incoming?.externalHandoff) {
      setExternalDraft(client.externalDraft);
      onConsumeNewTaskSeed(newTaskSeed, true);
      return;
    }
    const existing = drafts.current.get(draftKey);
    if (incoming?.instruction && !sameDraftInstruction(existing, incoming)) {
      if (existing?.instructionParts && incoming.instructionParts &&
        !sameFileReferenceBinding(existing.fileReferenceBinding, incoming.fileReferenceBinding)) {
        setDraftError("两份草稿的文件引用来源不同。两份草稿均已保留，可转换或移除引用后再转入。");
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      const content = appendDraftInstruction(existing, incoming);
      if (existing?.instruction && (content.instructionParts?.length ?? 0) > instructionPartLimit) {
        setDraftError(`两份草稿合并后超过 ${instructionPartLimit} 个指令片段。两份草稿均已保留。`);
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      if (projectFilePaths(content.instructionParts).length > projectFileReferenceLimit) {
        setDraftError(`两份草稿合并后超过 ${projectFileReferenceLimit} 个不同文件的引用上限。两份草稿均已保留。`);
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      if (content.instruction.length > instructionLimit) {
        setDraftError("两份指令合并后超过长度上限。请缩短其中一份再转入，原草稿已保留。");
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      if (existing?.instruction && !window.confirm("将转入的指令追加到此项目已有草稿？")) {
        onConsumeNewTaskSeed(newTaskSeed, false);
        return;
      }
      const transferred = setDraft(drafts.current, draftKey, content);
      inputRef.current?.write(transferred);
      rememberDraftChoice(true);
      void saveDrafts(transferred);
    }
    onConsumeNewTaskSeed(newTaskSeed, true);
  }, [newTaskSeed, draftKey, choice.kind, choice.sessionMode, choice.sessionId]);

  const draftImage = useDraftValue(drafts, draftKey, draft => draft?.image);
  const currentDraftSettings = keepDispatch ? JSON.stringify(draftSettings({ instruction: hasInstruction, image: draftImage })) : undefined;
  useEffect(() => {
    const draft = drafts.current.get(draftKey);
    const explicitSettings = draft && explicitSettingsDraft.current === draft;
    explicitSettingsDraft.current = null;
    if (!keepDispatch || JSON.stringify(draft?.dispatch) === currentDraftSettings) return;
    if (draft && submittingDraft.current?.key === draftKey && submittingDraft.current.revision === draft.revision) return;
    const pending = draft && pendingDraftCommand(draft.revision);
    if (pending && !explicitSettings) return;
    if (pending) {
      // Start an independent draft without replacing the version held by the pending command.
      void draftJournal.select(draftKey, undefined);
      void dispatchDraftJournal.select(draftKey, undefined);
    }
    const contextReview = pending ? pendingContextReview(pending) : undefined;
    const updated = setDraft(drafts.current, draftKey, {
      dispatch: currentDraftSettings ? JSON.parse(currentDraftSettings) : undefined,
      ...(contextReview ? { contextReview } : {}),
    });
    if (updated.instruction) void saveTextDraft(updated);
    void saveDispatchDraft(updated, draftKey, updated.dispatch);
  }, [keepDispatch, draftKey, currentDraftSettings, pendingDraftCommands, submitting]);
  const materialBlocked = (externalDraft && (externalDraft.workstationUuid !== workstationUuid || externalDraft.projectId !== projectId || externalDraft.toolId !== toolId) ? "交接目标已变更，请重新确认。" : "") || material.error || (!canHandoffMaterials && material.payload
    ? "当前工作机未启用固定材料交接，请明确移除材料后再提交。" : "");
  // Sends the tool's /compact command to the session being continued, through the normal submit checks.
  function compactSession() {
    if (inputRef.current?.read().instruction.trim() || drafts.current.get(draftKey)?.image) {
      return "输入框已有内容，请先发送或清空后再压缩。";
    }
    inputRef.current?.write(setDraft(drafts.current, draftKey, { instruction: "/compact", instructionParts: undefined }));
    // The submit handler marks the draft as submitting synchronously; otherwise a check (or the
    // context review it opens) is waiting, and /compact stays in the input for the user to send.
    formRef.current?.requestSubmit();
    return submittingDraft.current?.key === draftKey ? null : "已填入 /compact，请处理提示后发送。";
  }
  const sessionControls = projectAvailable && toolAvailable && <ModelPicker key={modelScope + ":" + modelRevision} scope={modelScope}
      draftKey={draftKey} workstationUuid={workstationUuid} projectId={projectId} isAssistant={isAssistant} toolId={toolId}
      initialSettings={modelRecovery?.input}
      composerSettings={composerSettings} resuming={action === "续聊" || forkRequested || missingRecentSession} busy={busy} open={activeOverlay === "model"} setOverlay={setOverlay}
      editorAnchor={editorAnchor} feedbackStore={feedbackStore} task={task} sessionId={telemetrySessionId}
      preflightSessionId={!missingSource ? targetSessionId : null}
      pendingAssignmentId={pendingRecent?.assignmentId} canReadSessionTelemetry={canReadSessionTelemetry}
      statusHost={modelStatusHost} contextHost={contextHost}
      onValidation={setModelValidation} onDraftSettings={keepDispatch || canCompileContext ? setDraftModel : undefined}
      onCompact={action === "续聊" && !selectedResult ? compactSession : undefined} />;

  const currentRevision = useDraftValue(drafts, draftKey, draft => activeOverlay === "options" ? draft?.revision : undefined);
  const draftControls = "indexedDB" in window && <>
    <label><input type="checkbox" checked={keepDraft} onChange={event => {
      const next = event.currentTarget.checked;
      const draft = drafts.get(draftKey);
      const hasText = next && Boolean(draft?.instruction);
      try {
        setKeepTextDrafts(next);
        setKeepDraft(next);
        if (hasText) void saveTextDraft(draft);
      } catch {
        setDraftError("浏览器无法保存草稿设置。");
      }
    }} /> 保留文本草稿</label>
    <label><input type="checkbox" checked={keepDispatch} onChange={event => {
      const next = event.currentTarget.checked;
      try {
        setKeepDispatchDrafts(next);
        setKeepDispatch(next);
      } catch {
        setDraftError("浏览器无法保存草稿设置。");
      }
    }} /> 保留派发设置</label>
    {Array.from(new Map([
      ...(keepDraft && savedDrafts?.key === draftKey ? savedDrafts.versions : []),
      ...(keepDispatch && savedDispatchDrafts?.key === draftKey ? savedDispatchDrafts.versions : []),
    ].map(item => [item.revision, item])).values()).filter(item => {
      const pending = pendingDraftCommand(item.revision);
      return !pending || !pendingContextReview(pending);
    }).map(item => <div className="pwa-draft-version" key={item.revision}>
      <span title={item.text.slice(0, 140)}>{item.text.slice(0, 80) || "派发设置草稿"} · {new Date(item.savedAt).toLocaleString()}{item.text && item.dispatch && " · 含派发设置"}</span>
      <button type="button" disabled={busy || item.revision === currentRevision} onClick={() => {
        const current = drafts.current.get(draftKey);
        const restoredContent = { instruction: item.text, instructionParts: item.instructionParts, fileReferenceBinding: item.fileReferenceBinding };
        const replaceText = current?.instruction && !sameDraftInstruction(current, restoredContent);
        const replaceSettings = item.dispatch && current && (current.image || JSON.stringify(current.dispatch) !== JSON.stringify(item.dispatch));
        if ((replaceText || replaceSettings) && !window.confirm(item.dispatch
          ? "恢复将替换当前指令和派发设置。截图需要重新附加。继续吗？" : "保留当前文本的独立版本，并恢复所选文本？")) return;
        const selected = () => {
          void draftJournal.select(draftKey, item.revision);
          void dispatchDraftJournal.select(draftKey, item.revision);
          if (item.dispatch) {
            modelChoices.delete(draftKey);
            draftRestoreGenerations.current.set(draftKey, crypto.randomUUID());
            onRestoreStructured(draftKey, item.dispatch);
          } else if (revisionOfReviewId) {
            onRemoveRevision?.();
          }
          rememberContextReview(reviewKey, item.contextReview ?? null);
          setConfirmedContext(null);
          setContextOverrides(null);
          setLegacyContextConsent(null);
          setStaleContextScope(null);
          const restored = { ...(item.dispatch ? {} : current), ...restoredContent, revision: item.revision,
            dispatch: item.dispatch, contextReview: item.contextReview };
          drafts.current.set(draftKey, restored);
          const input = inputRef.current;
          if (input?.element?.dataset.draftKey === draftKey) {
            input.write(restored);
            input.focus({ preventScroll: true });
          }
          rememberDraftChoice(true);
          setSavedDrafts({ ...savedDrafts });
        };
        if ((current?.instruction || current?.dispatch) && (replaceText || replaceSettings)) {
          void saveDrafts(current).then(saved => {
            if (!saved || activeDraftKey.current !== draftKey) return;
            if (drafts.current.get(draftKey)?.revision === current.revision) selected();
            else setDraftError("输入已变化。请重新选择要恢复的草稿。");
          });
        } else selected();
      }}>恢复</button>
      <button type="button" className="quiet" disabled={busy} onClick={() => {
        void Promise.all([
          draftJournal.remove(draftKey, item.revision).then(versions => showSavedVersions(draftKey, versions)),
          dispatchDraftJournal.remove(draftKey, item.revision).then(versions => {
            if (activeDraftKey.current === draftKey) setSavedDispatchDrafts({ key: draftKey, versions });
          }),
        ])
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
    replacingImage={Boolean(draftImage)} />;
  const diffOption = canHandoffMaterials && toolId === "codex" && <label className="check composer-diff-option">
    <input type="checkbox" checked={collectDiffs} disabled={busy} onChange={event =>
      setDiffCollection(previous => new Map(previous).set(diffCollectionScope, event.currentTarget.checked))} />
    保留本轮工具报告的 diff 片段供交接
  </label>;
  const optionsOpen = activeOverlay === "options";
  const dispatchOptions = (draftControls || !importFiles?.length || diffOption) && <>
    <Tooltip disabled={optionsOpen}>
      <TooltipTrigger ref={optionsTrigger} type="button" className="quiet composer-icon-button" aria-label="派发选项"
        aria-expanded={optionsOpen} aria-controls={optionsOpen ? optionsId : undefined}
        onClick={() => setOverlay(optionsOpen ? null : "options")}><Ellipsis size={18} aria-hidden="true" /></TooltipTrigger>
      <TooltipContent>派发选项</TooltipContent>
    </Tooltip>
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
  const sourceContext = (selectedResult || dispatchSource?.resultId || forkRequested || handoffRecovery) && <div className="composer-source">
    {dispatchSource?.resultId && !selectedResult && <div className="source">
      <p role="status">{sourceBodyPending ? "正在读取交接来源…" : "暂时无法读取原交接来源。"}</p>
      <button type="button" className="quiet" disabled={busy} onClick={removeHandoff}>移除引用</button>
    </div>}
    {forkRequested && <div className="source">
      <div>
        <strong>{!dispatchSource?.cursorId && forkFrom?.item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}</strong>
        {forkFrom && <a href={`#assignment-${forkFrom.item.assignmentId}`}>{forkFrom.label}</a>}
        {dispatchSource?.cursorId && <span> · {forkFrom?.item.forkPoints?.find(point => point.cursorId === dispatchSource.cursorId)?.boundary === "before" ? "问题之前" : forkFrom?.item.forkPoints?.find(point => point.cursorId === dispatchSource.cursorId)?.boundary === "after" ? "答复之后" : "轮内位置"}</span>}
        <p className="source-preview">{forkSourceRefreshing ? "正在核对分叉来源。"
          : missingSource ? "原分叉来源暂不可用。"
          : !dispatchSource?.cursorId && forkFrom?.item.forkStatus === "created"
          ? "发送后继续已建立的分支。分支与原会话共用项目目录。"
          : "确认发送后会复制原会话历史，创建独立会话。两条会话共用项目目录。"}</p>
        {pointDraft && onForkTarget && <ForkTarget target={dispatchSource.target} disabled={busy || Boolean(recovered)}
          onChange={onForkTarget} onPick={onPickForkTarget} />}
      </div>
      <div className="source-actions">
        {missingSource && <button type="button" className="quiet" disabled={busy}
          onClick={refreshForkSource}>重新检查分叉来源</button>}
        <button type="button" className="quiet" disabled={busy} onClick={removeSource}>{pointDraft ? "返回原草稿" : "改用新会话"}</button>
      </div>
    </div>}
    {handoffRecovery && !selectedResult && <p className="muted">新会话会带入原任务目标。本次未选已交付结果。</p>}
    {selectedResult && <div className="source">
      <div>
        <strong>交接结果</strong>
        <a href={`#result-${selectedResult.resultId}`}>{selectedResult.label}</a>
        <p className="source-range">{dispatchSource?.unknownRange ? "原引用范围待核对" : sourceRange ? "所选片段" : "整段结果"}</p>
        <p className="source-preview">{selectedResult.text.slice(sourceRange?.start ?? 0,
          sourceRange ? Math.min(sourceRange.end, sourceRange.start + 160) : 160)}</p>
      </div>
      <div className="source-actions">
        {sourceRange && !material.reuse && <button type="button" className="quiet" onClick={useWholeResult}>改用整段</button>}
        <button type="button" className="quiet" onClick={removeHandoff}>移除</button>
      </div>
    </div>}
    {selectedResult && (canHandoffMaterials || recovered?.input.material) && <HandoffMaterials
      key={JSON.stringify([selectedResult.resultId, recovered?.key])} material={material} result={selectedResult} busy={busy} />}
    {materialBlocked && <p className="notice" role="status">{materialBlocked}</p>}
    {materialProblem && <p className="notice" role="status">{materialProblem}</p>}
  </div>;

  const formRef = useRef(null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [contextOverrides, setContextOverrides] = useState(null);
  const [missingInstruction, setMissingInstruction] = useState(null);
  const [contextRevision, refreshContext] = useState(0);
  const [confirmedContext, setConfirmedContext] = useState(null);
  const [legacyContextConsent, setLegacyContextConsent] = useState(null);
  const [staleContextScope, setStaleContextScope] = useState(null);
  const contextScope = JSON.stringify([draftKey, toolId, dispatchSource?.resultId, dispatchSource?.assignmentId,
    dispatchSource?.forkFromAssignmentId, dispatchSource?.cursorId, targetSessionId, recovered?.key, revisionOfReviewId, dispatchSource?.revisionQuoteRange]);
  const reviewKey = memoryAccess.workstation.storageKey(`context.review.${draftKey}`);
  const activeOverrides = contextOverrides?.scope === contextScope ? contextOverrides : null;
  const contextOptions = activeOverrides?.options ?? recovered?.input.context ?? { enabled: true };
  const { enabled, pinIds, excludeIds } = contextOptions;
  const draftContent = useDraftValue(drafts, draftKey, draft => isPendingInstruction ? draft : undefined);
  const draftInstruction = useDraftValue(drafts, draftKey, draft => canCompileContext ? draft?.instruction ?? "" : "");
  const draftInstructionParts = useDraftValue(drafts, draftKey, draft => draft?.instructionParts);
  const fileReferenceBinding = useDraftValue(drafts, draftKey, draft => draft?.fileReferenceBinding);
  const referenceProblem = (draftInstructionParts?.length ?? 0) > instructionPartLimit
    ? `指令超过 ${instructionPartLimit} 个片段。请删除部分文件引用或将其转为路径文字。`
    : draftInstructionParts && !referenceTargetMatches(fileReferenceBinding)
      ? canReferenceProjectFiles
        ? "该草稿的文件引用不属于当前工作机或项目，或缺少原目标信息。请移除引用或转为路径文字后重新选择。"
        : "当前工作机不支持草稿中的结构化文件引用。"
      : null;
  const referenceBlocked = Boolean(referenceProblem);
  const previewSessionId = !busy ? verifiedSessionId : undefined;
  const previewModel = draftModel?.scope === modelScope ? draftModel : undefined;
  const materialPayload = externalDraft?.material ?? material.payload;
  const imageFile = draftImage?.file;
  const materialHash = useDispatchDigest(materialPayload, dispatchMaterialDigest);
  const imageHash = useDispatchDigest(imageFile, dispatchImageDigest);
  const identityPreparing = Boolean((materialPayload && !materialHash) || (imageFile && !imageHash));
  const identityError = materialHash?.error || imageHash?.error;
  const dispatchIdentity = {
    ...(telemetrySessionId ? { sessionId: telemetrySessionId } : {}),
    ...(materialHash?.value ? { materialDigest: materialHash.value } : {}),
    ...(imageHash?.value ? { imageDigest: imageHash.value } : {}),
  };
  const selectionStart = sourceRange?.start;
  const selectionEnd = sourceRange?.end;
  const selectionRange = selectionStart !== undefined ? { start: selectionStart, end: selectionEnd } : undefined;
  const selectionFields = {
    pickingSession, verifiedSessionId, toolId, taskId: task?.taskId, projectId, kind: choice.kind, resultId: selectedResult?.resultId,
    sourceRange: selectionRange, materialPayload, entryId: entry?.assignmentId, forkRequested,
    forkFromAssignmentId: dispatchSource?.forkFromAssignmentId, cursorId: dispatchSource?.cursorId, forkTarget: dispatchSource?.target,
    sessionId, automaticResume, canCompileContext,
    revisionOfReviewId, revisionQuoteRange: dispatchSource?.revisionQuoteRange,
  };
  const requestOptions = {
    projectAvailable, toolAvailable, missingSource, missingRecentSession, unsupportedSession, materialBlocked, canReferenceProjectFiles,
    workstationUuid, projectId, taskObjective: task?.objective, taskResumeVersion: task?.resumeVersion,
    resultText: selectedResult?.text, sourceRange: selectionRange, materialText: material.formatted,
    collectDiffs, automaticResume, composerSettings, canCompileContext, enabled, pinIds, excludeIds,
  };
  const contextRequest = useContextRequest(selectionFields, requestOptions, draftInstruction, draftInstructionParts,
    fileReferenceBinding, previewSessionId, previewModel);
  const contextTrigger = useRef(null);
  const contextResult = useContextPreview(api, inspectorOpen || enabled !== false ? contextRequest : null,
    `${contextRevision}:${workstationUuid}`,
    { full: inspectorOpen, workstationUuid });
  const contextLabel = contextCapsule(contextResult?.data?.summary ?? contextResult?.data?.manifest, enabled !== false);
  const ContextIcon = enabled === false ? CircleOff : Layers;
  const draftReview = useDraftValue(drafts, draftKey, draft => draft?.contextReview);
  const review = confirmedContext?.key === reviewKey ? confirmedContext
    : draftReview ?? readContextReview(reviewKey);
  const matchingConfirmation = confirmedContext?.scope === contextScope &&
    confirmedContext.workstationUuid === workstationUuid ? confirmedContext : null;
  const requiresContextReview = Boolean(review || activeOverrides || staleContextScope === contextScope || recovered?.requiresContextReview);
  const reusableOverrides = review?.overrides === true && activeOverrides &&
    review.workstationUuid === workstationUuid && activeOverrides.workstationUuid === workstationUuid &&
    staleContextScope !== contextScope && !recovered?.requiresContextReview;
  const consentMatches = legacyContextConsent?.scope === contextScope && legacyContextConsent.workstationUuid === workstationUuid;
  const recoveredLegacyConsent = recovered?.legacyContextDispatch && Boolean(workstationUuid) &&
    recovered.legacyWorkstationUuid === workstationUuid;
  const hasLegacyConsent = consentMatches || recoveredLegacyConsent;
  const needsLegacyConsent = !canCompileContext && (requiresContextReview || recovered?.legacyContextDispatch) && !hasLegacyConsent;
  const originalWorkstation = recovered?.legacyContextDispatch ? recovered.legacyWorkstationUuid : review?.workstationUuid;
  const identityChanged = originalWorkstation && workstationUuid && originalWorkstation !== workstationUuid;
  const needsContextConfirmation = matchingConfirmation ? matchingConfirmation.request !== contextRequest :
    requiresContextReview && !reusableOverrides;

  // A rejected steer was never inserted, so its text returns to the draft it came from. The operation
  // keeps that draft's key, so this also works after the composer was closed or another turn was steered.
  const rejected = useSyncExternalStore(feedbackStore.subscribeSteers, () => feedbackStore.rejectedSteer(choiceKey));
  useEffect(() => {
    if (!rejected) return;
    const { text, draftKey: key, statusMessage, assignmentId } = rejected;
    const content = appendDraftInstruction({ instruction: text }, drafts.current.get(key));
    // Too long to merge: the text stays on the turn card and returns once the composer is empty.
    if (content.instruction.length > instructionLimit) return;
    const info = { taskId: choiceKey, assignmentId, kind: "steer" };
    if (!feedbackStore.updateOperation(feedbackStore.operationKey(info), info, previous => previous === rejected &&
      { ...previous, text: "", statusMessage: "", rejected: false })) return;
    // The text is still a supplement to its own turn. If that turn has ended, sending waits for the user.
    if (key === draftKey && (!hasInstruction || !canSteer || runningId !== assignmentId)) {
      setHold({ draftKey, targetKey, runningId: assignmentId, steer: true });
    }
    const restored = setDraft(drafts.current, key, content);
    setSteerProblem({ key, message: statusMessage });
    if (key !== draftKey) return;
    inputRef.current?.write(restored);
    rememberDraftChoice(true);
    void saveDrafts(restored);
  }, [rejected, hasInstruction]);

  function sendSteer() {
    const instruction = inputRef.current?.read().instruction.trim();
    if (!instruction) {
      setMissingInstruction(draftKey);
      inputRef.current?.focus({ preventScroll: true });
      return;
    }
    // Sending would replace the only copy of an earlier text that did not fit back in.
    if (rejected?.assignmentId === runningId) {
      setSteerProblem({ key: draftKey, message: "上一条未插入的补充与现有内容合并后过长，还留在该轮末尾。清空输入框即可取回。" });
      return;
    }
    if (!steer.send(instruction, draftKey)) return;
    setSteerProblem(null);
    const cleared = setDraft(drafts.current, draftKey, { instruction: "", instructionParts: undefined, fileReferenceBinding: undefined });
    inputRef.current.write(cleared);
    rememberDraftChoice(drafts.current.has(draftKey));
    void saveDrafts(cleared);
  }

  function saveContextReview(marker) {
    rememberContextReview(reviewKey, marker);
    if (!drafts.current.has(draftKey)) return;
    const draft = setDraft(drafts.current, draftKey, { contextReview: marker });
    if (keepDraft || keepDispatch) void saveDrafts(draft);
  }

  function referenceTargetMatches(binding) {
    return canReferenceProjectFiles && binding?.workstationUuid === workstationUuid && binding.projectId === projectId;
  }

  function dispatchSelection(selectedSessionId) {
    return selectDispatch(selectionFields, selectedSessionId);
  }

  function dispatchRequest(content, selectedSessionId, settings) {
    return buildDispatchRequest({ ...requestOptions, selection: dispatchSelection(selectedSessionId) }, content, settings);
  }

  function readDispatch(element) {
    const content = inputRef.current?.read();
    if (!element || !content) return null;
    const form = new FormData(element);
    return dispatchRequest(content, form.get("sessionId"), {
      modelId: form.get("modelId"), reasoningEffort: form.get("reasoningEffort"), expectedSessionModelId: form.get("expectedSessionModelId"),
      sessionOptions: Object.fromEntries([...form].filter(([name]) => name.startsWith("sessionOption:"))
        .map(([name, value]) => [name.slice("sessionOption:".length), value])),
    });
  }

  function openInspector() {
    refreshContext(value => value + 1);
    setInspectorOpen(true);
  }

  function closeInspector() {
    setInspectorOpen(false);
    contextTrigger.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => subscribe("draft-cleared", ({ detail: key }) => {
    if (key !== draftKey) return;
    setContextOverrides(null);
    setConfirmedContext(null);
    setLegacyContextConsent(null);
    rememberContextReview(reviewKey, null);
    setStaleContextScope(null);
    setMissingInstruction(null);
  }), [subscribe, draftKey, reviewKey]);
  useLayoutEffect(() => {
    setInspectorOpen(false);
  }, [contextScope, canCompileContext, workstationUuid]);

  function matchesPendingDraft(draft) {
    if (!isPendingInstruction || !draft?.instruction) return false;
    const selection = dispatchSelection(verifiedSessionId);
    if (!selection) return false;
    const { instruction, instructionParts, fileReferenceBinding, image } = draft;
    const fields = { ...selection.fields, instruction, instructionParts, fileReferenceBinding };
    return isPendingInstruction(draftKey, selection.target, fields, image, dispatchIdentity);
  }

  const pendingInstruction = matchesPendingDraft(draftContent);
  const sessionBlockedHint = !sessionSelectionBlocked ? null
    : sessionCatalog.loading ? "正在核对已有会话"
    : sessionCatalog.error ? "已有会话列表读取失败，请重试或改用新会话"
    : sessionId ? "当前列表未显示原会话，请加载更多或重新选择"
    : "请先选择已有会话";
  const sendHint = awaitingSteer ? awaitingHint : steering ? pause ? pause
    : `补充到${runningName} · ${shortcutLabel(shortcuts.dispatch)} · ${shortcutLabel(shortcuts.controlNewline)} 换行`
    : submitting ? "正在提交" : identityPreparing ? "正在核对截图或交接材料"
    : pendingInstruction ? "这条原指令仍待核对，请使用卡片中的重试原请求"
    : sessionBlockedHint ?? [
    occupied && statusNames[occupied], sendLabel, shortcutLabel(shortcuts.dispatch), `${shortcutLabel(shortcuts.controlNewline)} 换行`,
  ].filter(Boolean).join(" · ");

  const ActiveSendIcon = steering ? steer.sending ? LoaderCircle : ArrowUp : SendIcon;

  return (
    <TooltipProvider delay={450}><form ref={formRef} className="dispatch-form" onSubmit={async event => {
      event.preventDefault();
      const draft = drafts.current.get(draftKey);
      // Read the draft again: /compact is written right before it is submitted.
      if (steerUnknown && isPlainDraft(draft)) return;
      if (wantsSteer && isPlainDraft(draft)) {
        if (!steerEnded && !preview && !inspectorOpen && !checkingImage && textCheck !== draftKey) sendSteer();
        return;
      }
      if (preview || inspectorOpen || busy || identityPreparing || identityError || draft?.image?.file !== imageFile ||
        needsLegacyConsent || checkingImage || textCheck === draftKey || !projectAvailable || !toolAvailable ||
        (recoveryNeedsImage && !draft?.image) || missingSource || missingRecentSession || unsupportedSession || (pickingSession && !verifiedSessionId) || materialBlocked || modelBlocked || referenceBlocked ||
        (draft?.image && (externalDraft || imageCapability === false)) || matchesPendingDraft(draft)) return;
      if (!inputRef.current?.read().instruction.trim()) {
        setMissingInstruction(draftKey);
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      const request = readDispatch(event.currentTarget);
      if (request?.materialTooLarge) {
        setMaterialProblem("交接正文超过 128 KiB，请缩小引用范围或材料。");
        return;
      }
      if (!request) return;
      const { target, fields } = request;
      if (canCompileContext && needsContextConfirmation && !matchingConfirmation) {
        openInspector();
        return;
      }
      if (canCompileContext && matchingConfirmation) {
        if (matchingConfirmation.request !== serializeContextRequest(request)) {
          openInspector();
          return;
        }
        fields.context.previewDigest = matchingConfirmation.previewDigest;
      }
      const snapshot = sameDraftInstruction(draft, fields) ? draft
        : setDraft(drafts.current, draftKey, { instruction: fields.instruction, instructionParts: fields.instructionParts,
          fileReferenceBinding: fields.fileReferenceBinding });
      submittingDraft.current = { key: draftKey, revision: snapshot.revision };
      setSteerProblem(null);
      setSubmitting(true);
      const submitCurrent = async () => {
        const expectedWorkstationUuid = fields.fileReferenceBinding?.workstationUuid ?? (canCompileContext ? matchingConfirmation?.workstationUuid ?? workstationUuid :
          consentMatches ? legacyContextConsent.workstationUuid : recoveredLegacyConsent ? recovered.legacyWorkstationUuid : workstationUuid);
        const result = await onSubmit(target, fields, action, {
          key: draftKey, revision: snapshot.revision, image: snapshot.image, projectId,
          contextReview: snapshot.contextReview, dispatchIdentity,
          expectedWorkstationUuid,
          ...(keepDispatchDrafts() ? { dispatch: draftSettings(snapshot) } : {}),
        });
        if (result === "context-stale") {
          setStaleContextScope(contextScope);
          setConfirmedContext(null);
          openInspector();
        }
      };
      await submitCurrent().finally(() => {
        submittingDraft.current = null;
        setSubmitting(false);
      });
    }}>
      {sourceContext}
      {revisionOfReviewId && <p className="composer-input-note" role="status">
        {revisionBlocked ? "当前工作机无法记录审稿修订归因。请明确移除关联后发送。" : "从该审稿发起 · 完整引用由工作机核验"}
        <button type="button" className="quiet" disabled={busy} onClick={onRemoveRevision}>移除审稿关联</button>
      </p>}
      {externalDraft && <details className="handoff-history" open>
        <summary>跨机交接 · {externalDraft.material.source.label}</summary>
        <pre className="handoff-text">{formatExternalHandoffPrompt("", externalDraft.material)}</pre>
        <p className="muted">交接快照只保留在当前窗口。刷新前请确认。</p>
        <button type="button" className="quiet" onClick={() => { client.clearExternalDraft(draftKey); setExternalDraft(null); }}>取消本次交接</button>
      </details>}
      {project?.deleted ? <p className="notice" role="status">项目已删除。{!task && "请重新选择目标，草稿已保留。"}</p>
        : project?.archived && <p className="notice" role="status">项目已归档。恢复项目后可继续派发。
        {onManageProjects && <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button>}
      </p>}
      {isAssistant && !projectAvailable ? <p className="notice" role="status">{project.directoryUnavailableReason ?? "个人助理目录不可用，请在工作机恢复原目录。"} 草稿已保留。</p>
        : ((project?.directoryUnavailable && !project.archived) || (!task && activeProjects.length && !runnableProjects.length)) ?
        <p className="notice" role="status">{project?.needsDirectoryConfirmation ? "请先在项目管理中确认原目录。" : "当前项目目录不可用于派发。"}
          {onManageProjects && <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button>}
        </p> : null}
      {recovered && <p className="muted">
        {recovered.structured ? "已恢复派发设置。" : "已取回原指令。"}请核对工具 {recovered.toolId ?? recovered.input.toolId}
        {recovered.input.modelId && `、模型 ${recovered.input.modelId}`}
        {recovered.input.reasoningEffort && `、推理强度 ${recovered.input.reasoningEffort}`}
        {Object.entries(recovered.input.sessionOptions ?? {}).map(([key, value]) => `、${key} ${value}`)}
        {recovered.input.sessionId ? `，并重新选择原会话 ${recovered.input.sessionId}`
          : recovered.input.reselectSession && "，并重新选择已有会话"}。
        {recoveryNeedsImage && " 请确认截图。"}
      </p>}
      {missingSource && !revisionBlocked && !forkRequested && <p className="notice">原派发来源已不可用。<button type="button" className="quiet"
        onClick={removeSource}>清除来源并重新选择</button></p>}
      {unsupportedSession && <p className="notice" role="status">个人助理只支持从本任务的历史续聊。
        <button type="button" className="quiet" disabled={busy} onClick={removeSource}>切换为新会话</button>
      </p>}
      {awaitingSteer && <p className="composer-input-note composer-steer-note" role="status">
        {awaitingHint}。
        <button type="button" className="quiet" onClick={() => chooseSteer(false)}>改为下一轮派发</button>
      </p>}
      {(canSteer || steerEnded) && <p className="composer-input-note composer-steer-note" role="status">
        {steering ? pause ? `${pause}。` : `发送会补充到${runningName}，可能在下一轮处理。`
          : wantsSteer ? missingRecentSession ? "补充只支持纯文字，且不能以 / 开头。" : "补充只支持纯文字，且不能以 / 开头。这条会作为下一轮派发。"
          : `${runningSession?.name ?? "当前轮"}仍在运行，发送会${targetTaskSession && targetTaskSession !== runningTaskSession ? `派发到${targetTaskSession.name}` : "另行派发"}。`}
        {(!wantsSteer || (steering && (steerEnded || !missingRecentSession))) && <button type="button" className="quiet" onClick={() => chooseSteer(!wantsSteer)}>
          {wantsSteer ? "改为下一轮派发" : "改为补充当前轮"}</button>}
      </p>}
      {steerProblem?.key === draftKey && hasInstruction && <InlineNotice>{steerProblem.message}</InlineNotice>}
      {missingRecentSession && !steering && <p className="composer-input-note" role="status">{recentChanged ? <>
        最近会话已变化，草稿已保留。
        <button className="quiet" type="button" onClick={continueRecent} disabled={busy}>继续最新会话</button>
      </> : waitingForRecent ? "等待最近一轮确认会话。也可使用上沿按钮切换。" : isAssistant ? "暂无可续会话。可在上沿改用新会话。" : "暂无可续会话。可在上沿改用新会话或选择已有会话。"}</p>}
      {sessionSelectionBlocked && !sessionsOpen && <p className="composer-input-note"
        role={sessionCatalog.error ? "alert" : "status"}>
        {sessionCatalog.loading ? "正在核对已有会话…" : sessionCatalog.error ? <>
          无法读取已有会话：{sessionCatalog.error}
          <button className="quiet" type="button" disabled={busy} onClick={sessionCatalog.retry}>重试</button>
          <button className="quiet" type="button" disabled={busy} onClick={removeSource}>切换为新会话</button>
        </> : sessionId ? <>
          当前列表未显示原会话 {sessionId.slice(-12)}。
          {sessionCatalog.nextCursor && <button className="quiet" type="button" disabled={busy}
            onClick={sessionCatalog.loadMore}>加载更多</button>}
          <button className="quiet" type="button" disabled={busy} onClick={openSessions}>打开会话列表</button>
          <button className="quiet" type="button" disabled={busy} onClick={removeSource}>切换为新会话</button>
        </> : <>
          请选择已有会话，或改用新会话。
          <button className="quiet" type="button" disabled={busy} onClick={openSessions}>打开会话列表</button>
          <button className="quiet" type="button" disabled={busy} onClick={removeSource}>切换为新会话</button>
        </>}
      </p>}
      {!!importFiles?.length && importControl}
      {referenceProblem && <InlineNotice>{referenceProblem}</InlineNotice>}
      {draftInstructionParts && <p className="composer-input-note">
        {!referenceBlocked && <span>工具可能读取引用文件，正文或图片可能随提示发送。 </span>}
        <button type="button" className="quiet" disabled={busy}
          onClick={() => inputRef.current?.convertReferences()}>将文件引用转为路径文字</button>
      </p>}
      {missingInstruction === draftKey && <InlineNotice>{steering ? "请输入补充内容。" : "请输入派发指令。"}</InlineNotice>}
      {draftError && <InlineNotice>{draftError}</InlineNotice>}
      {identityError && <InlineNotice>无法核对截图或交接材料。请移除后重新添加。</InlineNotice>}
      {verifiedSessionId && <input type="hidden" name="sessionId" value={verifiedSessionId} />}
      {sessionsOpen && projectAvailable && toolAvailable && <SessionPicker
        projectId={projectId} toolId={toolId} catalog={sessionCatalog} busy={busy}
        selectedSessionId={pickingSession ? sessionId : ""} selectedIsListed={selectedSessionIsListed}
        canPreview={canPreviewSession} canFollow={canFollowSession} onFollow={source => { closeSessions(); setReadingSession({ ...source, machineLabel: targetLabel, projectLabel: project?.name, toolLabel: tool?.name }); }}
        onSelect={value => chooseSession({ sessionMode: "existing", sessionId: value })}
        popup={{ anchor: sessionsTrigger, id: sessionsId, onClose: closeSessions }} />}
      {sessionMenuOpen && <SessionMenu anchor={sessionsTrigger} id={sessionMenuId} sessions={taskSessions.sessions}
        currentKey={targetTaskSession?.key ?? verifiedExistingKey ?? undefined}
        existingToolName={(entry ? tools.find(item => item.id === entry.toolId) : tool)?.name}
        recentKey={recentSessionKey} newSelected={sessionTarget.kind === "new"} existingSelected={pickingSession}
        busy={busy}
        onPick={pickTaskSession} onNew={pickNewSession} onExisting={isAssistant ? undefined : pickExistingSession} onClose={closeSessionMenu} />}
      {sessionsOpen && (!projectAvailable || !toolAvailable) && <ComposerPopover anchor={sessionsTrigger} id={sessionsId}
        label="选择已有会话" kind="model" onClose={closeSessions}>
        <p className="muted">请先选择项目和可用工具。</p>
      </ComposerPopover>}
      <div className="dispatch-targets">
        {!task && !externalDraft && targetControl}
        <div className="dispatch-target-fields" role="group" aria-label="派发工具栏" data-session-mode={sessionMode}>
          {!task && <select className="composer-project-picker" aria-label="项目" required
            value={project && !project.archived ? selectedProject : ""}
            disabled={Boolean(externalDraft)} title={project && !project.archived ? project.name : undefined} onChange={event => chooseProject(event.target.value)}>
            <option value="" disabled={!unassignedDraft}>{unassignedDraft ? "未选项目的草稿" : "请选择项目"}</option>
            {activeProjects.map(project => <option key={project.id} value={project.id} disabled={project.directoryUnavailable}>
              {project.name}{project.directoryUnavailable ? ` · ${project.needsDirectoryConfirmation ? "待确认目录" : "目录不可用"}` : ""}
            </option>)}
          </select>}
          {picker}
          {showSessionMenu && <SessionMenuTrigger triggerRef={sessionsTrigger} target={sessionTarget}
            expanded={sessionMenuOpen || sessionsOpen} controls={sessionMenuOpen ? sessionMenuId : sessionsOpen ? sessionsId : undefined}
            disabled={busy} onClick={toggleSessionMenu} />}
          {independentReview && <ComposerReviewControl key={JSON.stringify([workstationUuid, projectId, isAssistant])}
            projectId={projectAvailable ? projectId : undefined}
            isAssistant={isAssistant}
            workstationUuid={workstationUuid} defaults={reviewDefaults} tools={tools} executor={toolId}
            value={getReviewPreference(projectId, isAssistant)} onChange={value => onReviewPreference(projectId, isAssistant, value)}
            disabled={busy || !projectAvailable || !workstationUuid || !availableTools.length} />}
          {canCompileContext && <button ref={contextTrigger} type="button" className="quiet composer-icon-button"
            title={contextLabel} aria-description={contextLabel}
            aria-label="打开上下文透视" aria-haspopup="dialog" disabled={busy} onClick={openInspector}>
            <ContextIcon size={18} aria-hidden="true" />
          </button>}
          {dispatchOptions}
        </div>
      </div>
      <ComposerInput api={api} drafts={drafts} draftKey={draftKey} hasDraftImageRoom={hasDraftImageRoom}
        activeOverlay={activeOverlay} setOverlay={setOverlay} overlayScope={overlayScope}
        inputRef={inputRef} editorAnchor={editorAnchor} imageConnection={imageConnection} onDraftPresenceChange={rememberDraftChoice}
        canReferenceProjectFiles={canReferenceProjectFiles} workstationUuid={workstationUuid} instructionInvalid={missingInstruction === draftKey}
        onTextDraftChange={draft => {
          if (draft?.instruction?.trim()) setMissingInstruction(null);
          else if (revisionOfReviewId) onRemoveRevision?.();
          return saveDrafts(draft);
        }}
        draftRestoreGenerations={draftRestoreGenerations}
        projectId={projectAvailable ? projectId : null} busy={busy} textOnly={Boolean(externalDraft)} imageCapability={externalDraft ? false : imageCapability} uploadingImage={uploadingImage === draftKey}
        checkingImage={checkingImage} setImageCheck={setImageCheck} setTextCheck={setTextCheck}
        placeholder={steering ? "补充指令" : action === "续聊" || forkRequested ? "输入续聊指令" : "输入指令"}
        contextControls={sessionControls}
        footer={(imageBlocked, hasImage) => <div className="composer-submit">
          {recoveryNeedsImage && !busy && !imageBlocked && !hasImage &&
            <InputGroupButton type="button" size="icon-sm" className="composer-icon-button" aria-label="改为纯文字派发" title="改为纯文字派发" onClick={() => {
              if (!drafts.current.get(draftKey)?.image) updateRecovery(recoveryKey, { requireImage: false });
            }}><Type size={18} aria-hidden="true" /></InputGroupButton>}
          {selectedResult && <InputGroupButton className="composer-icon-button" size="icon-sm" type="button" aria-label="查看交接内容" title="查看交接内容"
            disabled={busy || !projectAvailable || !toolAvailable || imageBlocked || missingSource || !!materialBlocked || (recoveryNeedsImage && !hasImage)}
            onClick={showPreview}><Eye size={18} aria-hidden="true" /></InputGroupButton>}
          <div className="composer-context-slot" ref={setContextHost} />
          <span id={sendHintId} hidden>{sendHint}</span>
          <Tooltip>
            <TooltipTrigger data-slot="button" render={<InputGroupButton type="submit" variant="default" size="icon-sm"
              className="send-button composer-icon-button" aria-label={steering ? "发送补充" : sendLabel} aria-busy={submitting || (steering && steer.sending) || undefined}
              aria-describedby={sendHintId} aria-keyshortcuts={shortcutAria(shortcuts.dispatch, shortcuts.forceDispatch)} data-state={steering ? steer.sending ? "submitting" : "ready" : sendState}
              disabled={steering ? Boolean(pause) || imageBlocked : awaitingSteer || submitting || busy || identityPreparing || identityError || pendingInstruction || !usable || !projectAvailable || !toolAvailable || imageBlocked ||
                (recoveryNeedsImage && !hasImage) || missingSource || missingRecentSession || unsupportedSession || (pickingSession && !verifiedSessionId) || !!materialBlocked || modelBlocked || referenceBlocked} />}>
              <ActiveSendIcon size={18} aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>{sendHint}</TooltipContent>
          </Tooltip>
        </div>} />
      {isAssistant && <p className="composer-input-note">同一工作机的助理任务共享文件{contextCapability ? "与记忆" : ""}，并行写入同名文件可能覆盖。</p>}
      {assistantConflict && !task && <p className="notice" role="status">个人助理暂未启用，请在工作机核对保留 ID 和历史记忆目录。</p>}
      <div className="composer-model-status" ref={setModelStatusHost} />
      {recoveredLegacyConsent && <p role="status" className="muted">已取回原草稿。本次发送不带上下文。</p>}
      {needsLegacyConsent && <p className="notice" role="status">
        {identityChanged ? "工作机身份已变化，目标工作机无法编译上下文。" : "当前工作机已无法编译上下文。"}草稿仍保留。
        <button type="button" className="quiet" disabled={busy}
          onClick={() => setLegacyContextConsent({ scope: contextScope, workstationUuid })}>确认不带上下文</button>
      </p>}
      {!canCompileContext && consentMatches && !recoveredLegacyConsent && <p role="status" className="muted">本次发送不带上下文。</p>}
      {canCompileContext && needsContextConfirmation &&
        <p role="status" className="muted">{identityChanged ? "工作机身份已变化" : "派发内容或上下文确认已变化"}，发送前请重新确认上下文预览。</p>}
      {canCompileContext && inspectorOpen && <ContextInspector options={contextOptions}
        request={contextRequest} result={contextResult} memoryAccess={memoryAccess}
        onClose={closeInspector} onRefresh={() => refreshContext(value => value + 1)}
        onOptions={options => {
          setContextOverrides({ scope: contextScope, options, workstationUuid });
          setLegacyContextConsent(null);
          if (!review) saveContextReview({ workstationUuid, overrides: true });
        }}
        onConfirm={data => {
          const request = serializeContextRequest(readDispatch(formRef.current));
          if (request !== contextResult?.request || data.previewDigest !== contextResult.data?.previewDigest) return;
          saveContextReview({ workstationUuid });
          setLegacyContextConsent(null);
          setConfirmedContext({ key: reviewKey, scope: contextScope, workstationUuid, request, previewDigest: data.previewDigest });
          closeInspector();
        }} />}
      {preview && <HandoffPreview snapshot={preview} onClose={() => setPreview(null)} />}
      {readingSession && <SessionReader api={api} source={readingSession} onClose={() => setReadingSession(null)} />}
      {usable && entry && !toolAvailable && <p className="muted">此会话的工具入口不可用。</p>}
      {!task && activeProjects.length === 0 && onManageProjects && !project?.archived &&
        <p className="muted">添加项目后即可派发。 <button type="button" className="quiet" onClick={onManageProjects}>项目管理</button></p>}
      {availableTools.length === 0 && <p className="muted">工作机没有可用工具，请检查工具登记与连接。</p>}
      {availableTools.length > 0 && !usable && !onManageProjects && activeProjects.length === 0 && <p className="muted">请在工作机登记项目。</p>}
      {!task && selectedProject && !project && <p className="notice" role="status">原项目不可用，请重新选择目标。草稿已保留。</p>}
      {!task && selectedProject && unassignedDraft && <p className="muted">项目菜单中的「未选项目的草稿」仍保留原文字。</p>}
    </form></TooltipProvider>
  );
}
