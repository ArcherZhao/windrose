import React, { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover } from "@base-ui/react/popover";
import ArrowRight from "lucide-react/icons/arrow-right";
import ArrowUp from "lucide-react/icons/arrow-up";
import ChevronDown from "lucide-react/icons/chevron-down";
import Clock from "lucide-react/icons/clock";
import ClipboardCheck from "lucide-react/icons/clipboard-check";
import Ellipsis from "lucide-react/icons/ellipsis";
import Eye from "lucide-react/icons/eye";
import Forward from "lucide-react/icons/forward";
import LoaderCircle from "lucide-react/icons/loader-circle";
import Quote from "lucide-react/icons/quote";
import Type from "lucide-react/icons/type";
import Zap from "lucide-react/icons/zap";
import { createPortal } from "react-dom";
import { formatHandoffPrompt, handoffPromptByteLimit, handoffSourceText, isValidSourceRange } from "../../src/handoff.ts";
import { validSessionContext } from "../../src/session-telemetry.ts";
import { Bubble, Message, MessageContent } from "./ai-elements.jsx";
import { instructionLimit, setDraft } from "./composer-draft.js";
import { ComposerInput, imageSize } from "./composer-input.jsx";
import { liveComposerTelemetry, savedComposerTelemetry } from "./composer-model-settings.js";
import { ComposerPopover } from "./composer-popover.jsx";
import { InputGroupButton } from "./components/ui/input-group.tsx";
import { MessageFooter } from "./components/ui/message.tsx";
import { DispatchApproval, DispatchFailureStage, DispatchMessages, DispatchStage, StopExecution } from "./dispatch-feedback.jsx";
import { FrozenMaterialHistory, HandoffMaterials, SessionAnswerPreview, useHandoffMaterial } from "./handoff-materials.jsx";
import { CopyHandoffMaterial, HandoffHistory, HandoffPreview } from "./handoff-preview.jsx";
import { ReplyAction } from "./message-actions.jsx";
import MessageUsage from "./message-usage.jsx";
import { PwaImport } from "./pwa-controls.jsx";
import { keepDispatchDrafts, keepTextDrafts, setKeepDispatchDrafts, setKeepTextDrafts } from "./pwa-drafts.js";
import { CancelQueued, StatusBadge, stopPath } from "./task-controls.jsx";
import { canRecoverAssignment, liveStates, statusNames } from "./task-status.js";
import { UsageSummary } from "./tool-center.jsx";
import { WorkspaceContext } from "./workspace-context.js";

export { MessageScroller } from "@shadcn/react/message-scroller";

const extraOptionLabels = { "fast-mode": "速度档", collaboration_mode: "协作模式" };

function ToolPicker({ tools, toolId, onChange, disabled, visibleLabel = false }) {
  const selectedTool = tools.find(tool => tool.id === toolId);
  return (
    <label className="composer-control"><span className={visibleLabel ? undefined : "sr-only"}>执行工具</span>
      <select required value={selectedTool?.id ?? ""} title={selectedTool?.name} onChange={event => onChange(event.target.value)} disabled={disabled}>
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

const reasoningInitials = new Map(Object.entries({
  none: "N", minimal: "Min", low: "L", medium: "M", high: "H", xhigh: "XH", extrahigh: "XH", max: "Max", ultra: "U",
}));

function shortReasoning(value, label = value) {
  const words = value?.match(/[\p{L}\p{N}]+/gu) ?? [];
  const known = reasoningInitials.get(words.join("").toLowerCase());
  const letters = label?.match(/[\p{L}\p{N}]+/gu) ?? words;
  return known ?? letters.slice(0, 3).map(word => Array.from(word)[0].toUpperCase()).join("");
}

function ReasoningOptions({ option, value, defaultLabel, observedValue, disabled, needsModel, onChange }) {
  const groupName = useId();
  const observedLabel = optionLabel(option, observedValue) ?? observedValue;
  const choices = [{ value: "", label: [defaultLabel, observedLabel].filter(Boolean).join(" · "),
    text: [defaultLabel, shortReasoning(observedValue, observedLabel)].filter(Boolean).join(" · ") }, ...option.choices];
  return <fieldset className="model-reasoning-options" aria-label="推理强度" disabled={disabled || needsModel}>
    <legend>推理</legend>
    <div className="model-reasoning-radios">
      {choices.map(choice => <label key={choice.value} title={choice.label}>
        <input type="radio" name={groupName} value={choice.value} checked={value === choice.value} aria-label={choice.label}
          onChange={event => onChange(event.target.value)} />
        <span>{choice.text ?? (shortReasoning(choice.value, choice.label) || choice.label)}</span>
      </label>)}
    </div>
    {needsModel && <small>先选模型。</small>}
  </fieldset>;
}

function useComposerTelemetry({ feedbackStore, task, toolId, sessionId, pendingAssignmentId, projectId,
  canReadSessionTelemetry, pollWhileVisible, subscribe }) {
  const assignments = task?.assignments;
  const saved = useMemo(() => savedComposerTelemetry(assignments ?? [], toolId, sessionId),
    [assignments, toolId, sessionId]);
  const liveAssignmentId = pendingAssignmentId || (sessionId && assignments?.findLast(item => item.toolId === toolId &&
    item.targetSessionId === sessionId && liveStates.has(item.state))?.assignmentId);
  const subscribeFeedback = useCallback(listener => feedbackStore.subscribe(liveAssignmentId, listener), [feedbackStore, liveAssignmentId]);
  const localLive = useSyncExternalStore(subscribeFeedback,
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
  const ratio = context.used / context.size * 100;
  const percentage = Math.round(ratio);
  return <Popover.Root>
    <Popover.Trigger type="button" className="quiet composer-context" openOnHover delay={150}
      aria-label={`上下文占用 ${percentage}%`}>
      <span aria-hidden="true" className="composer-context-ring" style={{ "--context-used": `${Math.min(ratio, 100)}%` }} />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="usage-popover-positioner" side="top" align="end" sideOffset={6}>
        <Popover.Popup className="usage-popover-panel composer-context-panel" aria-label="上下文占用" initialFocus={false}>
          <p>上下文占用 <strong>{percentage}%</strong></p>
          <p className="muted">{context.used.toLocaleString("zh-CN")} / {context.size.toLocaleString("zh-CN")} token</p>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

function FastModeButton({ enabled, disabled, detail, onClick }) {
  const label = enabled ? "关闭快速模式" : "开启快速模式";
  return <button type="button" className="quiet composer-fast-mode composer-icon-button" aria-label={label} aria-pressed={enabled}
    title={detail ? `${label} · ${detail}` : label} disabled={disabled} onClick={onClick}>
    <Zap size={16} aria-hidden="true" />
  </button>;
}

function ModelPicker({ projectId, toolId, resuming, busy, draftKey, scope, open, setOverlay, initialSettings, inputRef,
  feedbackStore, task, sessionId, pendingAssignmentId, canReadSessionTelemetry, statusHost, contextHost, onValidation, onDraftSettings }) {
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

  useLayoutEffect(() => {
    onDraftSettings?.({ scope, modelId, reasoningEffort, sessionOptions: extraValues });
  }, [onDraftSettings, scope, modelId, reasoningEffort, extraValues]);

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

  const defaultLabel = resuming ? "当前" : "默认";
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
  const defaultModelLabel = [defaultLabel, (resuming || !modelId) && observedModelLabel].filter(Boolean).join(" · ");
  const observedReasoningLabel = optionLabel(reasoning, observedReasoning) || observedReasoning;
  const modelLabel = modelId ? selectionLabels.model ?? modelId : observedModelLabel || (resuming ? "当前模型" : "默认模型");
  const reasoningValue = reasoningEffort || observedReasoning;
  const reasoningLabel = reasoningEffort ? selectionLabels.reasoning ?? reasoningEffort : observedReasoningLabel;
  const reasoningShort = shortReasoning(reasoningValue, reasoningLabel);
  const customSpeedLabel = speed && !binarySpeed && speedValue ? optionLabel(speed, speedValue) ?? speedValue : null;
  const dispatchOptionLabels = [customSpeedLabel && `速度 ${customSpeedLabel}`,
    ...chosenExtras.filter(([id]) => id !== "fast-mode").map(([id]) => selectionLabels.extras[id])].filter(Boolean);
  const label = ["模型与推理", `推理 ${reasoningLabel || missingValue}`, modelLabel, ...dispatchOptionLabels].join(" · ");
  const speedDetail = canSwitchSpeed
    ? optionLabel(speed, speedValue) || (!speedValue ? "工具未上报" : undefined)
    : (speedValue || speed || catalog) ? "未识别" : missingValue;
  const context = usage && (!modelId || modelId === usage.modelId) ? usage.context : null;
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
      <span className="model-picker-reasoning" aria-hidden="true">{reasoningShort || "—"} ·</span>
      <span className="model-picker-summary">{modelLabel}</span>
      {dispatchOptionLabels.map(option => <span className="model-picker-extras" aria-hidden="true" key={option}>
        · {option}
      </span>)}
      <ChevronDown className="model-picker-arrow" size={12} aria-hidden="true" />
    </button>
    {fastEnabled && <FastModeButton enabled disabled={busy || !canSwitchSpeed} detail={speedDetail}
      onClick={() => changeFastMode(false)} />}
    {statusHost && validation && createPortal(<span role="status">{validation}</span>, statusHost)}
    {contextHost && context && createPortal(<ComposerContextProgress context={context} />, contextHost)}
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
          defaultLabel={defaultModelLabel} onChange={chooseModel} />}
        {reasoning && <ReasoningOptions option={reasoning} value={reasoningEffort} disabled={busy}
          needsModel={needsModel} onChange={setReasoningEffort} observedValue={observedReasoning}
          defaultLabel={changingSessionModel ? "默认" : defaultLabel} />}
        {extras.filter(item => item.id !== "fast-mode" || !binarySpeed).map(item => <ConfigurationSelect key={item.id}
          label={extraOptionLabels[item.id] ?? item.label} option={item}
          value={extraValues[item.id] ?? ""} defaultLabel={defaultLabel} disabled={busy || needsModel}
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
        {!models && !reasoning && <p className="muted">工具未提供模型与推理选项。</p>}
        {models && !reasoning && <p className="muted">推理不可调。</p>}
        {!models && reasoning && <p className="muted">模型不可调。</p>}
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

export function DispatchForm({
  projects, tools, onSubmit, busy, task, selectedResult, sourceRange, useWholeResult, resumeFrom, forkFrom, clearSource,
  continueRecent, automaticResume, recentChanged, waitingForRecent, removeHandoff, handoffToolId, chooseHandoffTool,
  forkSourceRefreshing, refreshForkSource,
  drafts, inputRef, uploadingImage, dispatchRecoveries, updateRecovery, onRestoreStructured,
  recoveryProject, consumeRecoveryProject, dispatchSource, draftRestoreGenerations, importFiles, setImportFiles, targetLabel, onManageProjects,
  newTaskSeed, onConsumeNewTaskSeed, onDraftSourceChange, targetControl, canHandoffMaterials, canPreviewSession, queueSnapshotAt,
  feedbackStore, canReadSessionTelemetry, sourceBodyPending,
}) {
  const { api, dispatchChoices, draftJournal, dispatchDraftJournal, modelChoices, hasDraftImageRoom, subscribe, pollWhileVisible } = useContext(WorkspaceContext);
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
  const preferredTool = !task || availableTools.length === 1 ? availableTools[0]?.id ?? "" : "";
  const defaultSessionMode = task ? "recent" : "new";
  const [dispatchChoice, setChoice] = useState(() => ({
    project: recoveryProject?.id ??
      (remembered?.project === "" || projects.some(project => project.id === remembered?.project) ? remembered.project : preferredProject),
    tool: remembered?.tool === "" || availableTools.some(tool => tool.id === remembered?.tool) ? remembered.tool : preferredTool,
    sessionMode: remembered?.sessionMode ?? defaultSessionMode,
    sessionId: remembered?.sessionId ?? "",
  }));
  const choice = !task && !dispatchChoice.tool ? { ...dispatchChoice, tool: preferredTool } : dispatchChoice;
  const selectedProject = choice.project;
  const [modelRevision, refreshModel] = useState(0);
  const [overlay, setActiveOverlay] = useState(null);
  const [modelStatusHost, setModelStatusHost] = useState(null);
  const [contextHost, setContextHost] = useState(null);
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
  const [keepDispatch, setKeepDispatch] = useState(keepDispatchDrafts);
  const [savedDrafts, setSavedDrafts] = useState(null);
  const [savedDispatchDrafts, setSavedDispatchDrafts] = useState(null);
  const [draftModel, setDraftModel] = useState(null);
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
    if (!keepTextDrafts()) return Promise.resolve(false);
    return draftJournal.record(key, draft?.revision, draft?.instruction ?? "").then(versions => {
      showSavedVersions(key, versions);
      return true;
    }).catch(() => {
      if (activeDraftKey.current === key) setDraftError("无法保存文本草稿，输入仍保留在当前窗口。");
      return false;
    });
  }

  function saveDispatchDraft(draft, key, settings) {
    if (!keepDispatchDrafts()) return Promise.resolve(false);
    return dispatchDraftJournal.record(key, draft?.revision, draft?.instruction ?? "", settings).then(versions => {
      if (activeDraftKey.current === key) setSavedDispatchDrafts({ key, versions });
      return true;
    }).catch(() => {
      if (activeDraftKey.current === key) setDraftError("浏览器无法保存派发设置，输入仍保留在当前窗口。");
      return false;
    });
  }

  function saveDrafts(draft) {
    const keepSettings = keepDispatchDrafts();
    const settings = keepSettings && draft ? draftSettings(draft) : undefined;
    if (draft && keepSettings) {
      draft.dispatch = settings;
      if (!draft.instruction && !draft.image && !settings) {
        drafts.current.delete(draftKey);
        rememberDraftChoice(false);
      }
    }
    return Promise.all([saveTextDraft(draft), keepSettings && saveDispatchDraft(draft, draftKey, settings)])
      .then(saved => saved.some(Boolean));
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
    void saveDrafts(draft);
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
      const settings = draft.dispatch && {
        ...draft.dispatch, projectId: id, toolId: preferredTool, sessionId: "",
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
      void saveDrafts(transferred);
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

  function draftSettings(draft) {
    const { candidateIds, includeTests, inherit, reuseFromAssignmentId, requiresReselection, requiresText, text } = material.choice;
    const savedMaterial = { candidateIds, includeTests, inherit, reuseFromAssignmentId, requiresReselection,
      requiresText: Boolean(requiresText || text?.trim()) || undefined };
    const model = draftModel?.scope === modelScope ? draftModel : null;
    const source = automaticResume && entry ? { assignmentId: entry.assignmentId }
      : dispatchSource ?? (sessionMode === "recent" ? recovered?.source : null);
    const settings = {
      projectId, toolId, sessionMode, sessionId, source,
      modelId: model?.modelId, reasoningEffort: model?.reasoningEffort, sessionOptions: model?.sessionOptions,
      collectDiffs, requireImage: Boolean(recoveryNeedsImage || draft?.image),
      material: Object.values(savedMaterial).some(Boolean) ? savedMaterial : undefined,
    };
    if (draft?.instruction || (!task && selectedProject !== preferredProject) || choice.tool !== preferredTool ||
        (recovered?.toolId && recovered.toolId !== preferredTool) || sessionMode !== defaultSessionMode || sessionId ||
        (!automaticResume && source) || settings.modelId || settings.reasoningEffort ||
        Object.values(settings.sessionOptions ?? {}).some(Boolean) || settings.collectDiffs ||
        settings.requireImage || settings.material) return settings;
  }

  const currentDraftSettings = keepDispatch ? JSON.stringify(draftSettings(drafts.current.get(draftKey))) : undefined;
  useEffect(() => {
    const draft = drafts.current.get(draftKey);
    if (!keepDispatch || JSON.stringify(draft?.dispatch) === currentDraftSettings) return;
    const updated = setDraft(drafts.current, draftKey, { dispatch: currentDraftSettings ? JSON.parse(currentDraftSettings) : undefined });
    if (updated.instruction) void saveTextDraft(updated);
    void saveDispatchDraft(updated, draftKey, updated.dispatch);
  }, [keepDispatch, draftKey, currentDraftSettings]);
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
        <option value="existing">选择会话</option>
      </select>
    </label>}
    {projectAvailable && toolAvailable && <ModelPicker key={modelScope + ":" + modelRevision + ":" + (recovered?.structured ? recovered.key : "")} scope={modelScope}
      draftKey={draftKey} projectId={projectId} toolId={toolId}
      initialSettings={forkRequested || recovered?.structured ? recovered?.input : undefined}
      resuming={action === "续聊" || forkRequested || missingRecentSession} busy={busy} open={activeOverlay === "model"} setOverlay={setOverlay}
      inputRef={inputRef} feedbackStore={feedbackStore} task={task} sessionId={telemetrySessionId}
      pendingAssignmentId={pendingRecent?.assignmentId} canReadSessionTelemetry={canReadSessionTelemetry}
      statusHost={modelStatusHost} contextHost={contextHost}
      onValidation={setModelValidation} onDraftSettings={keepDispatch ? setDraftModel : undefined} />}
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
    ].map(item => [item.revision, item])).values()).map(item => <div className="pwa-draft-version" key={item.revision}>
      <span title={item.text.slice(0, 140)}>{item.text.slice(0, 80) || "派发设置草稿"} · {new Date(item.savedAt).toLocaleString()}{item.text && item.dispatch && " · 含派发设置"}</span>
      <button type="button" disabled={busy || item.revision === drafts.current.get(draftKey)?.revision} onClick={() => {
        const current = drafts.current.get(draftKey);
        const replaceText = current?.instruction && current.instruction !== item.text;
        const replaceSettings = item.dispatch && current && (current.image || JSON.stringify(current.dispatch) !== JSON.stringify(item.dispatch));
        if ((replaceText || replaceSettings) && !window.confirm(item.dispatch
          ? "恢复将替换当前指令和派发设置。截图需要重新附加。继续吗？" : "保留当前文本的独立版本，并恢复所选文本？")) return;
        const selected = () => {
          void draftJournal.select(draftKey, item.revision);
          void dispatchDraftJournal.select(draftKey, item.revision);
          if (item.dispatch) {
            modelChoices.delete(draftKey);
            draftRestoreGenerations.current.set(draftKey, Symbol());
            onRestoreStructured(draftKey, item.dispatch);
          }
          drafts.current.set(draftKey, { ...(item.dispatch ? {} : current), instruction: item.text, revision: item.revision, dispatch: item.dispatch });
          const input = inputRef.current;
          if (input?.dataset.draftKey === draftKey) {
            input.value = item.text;
            input.setCustomValidity("");
            input.focus({ preventScroll: true });
          }
          rememberDraftChoice(true);
          setSavedDrafts({ ...savedDrafts });
        };
        if ((current?.instruction || current?.dispatch) && (replaceText || replaceSettings)) {
          void saveDrafts(current).then(saved => {
            if (!saved || activeDraftKey.current !== draftKey) return;
            if (drafts.current.get(draftKey) === current) selected();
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
  const sourceContext = (selectedResult || dispatchSource?.resultId || entry || pickingSession || forkRequested || handoffRecovery) && <div className="composer-source">
    {dispatchSource?.resultId && !selectedResult && <div className="source">
      <p role="status">{sourceBodyPending ? "正在读取交接来源…" : "暂时无法读取原交接来源。"}</p>
      <button type="button" className="quiet" disabled={busy} onClick={removeHandoff}>移除引用</button>
    </div>}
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
          ...(keepDispatchDrafts() ? { dispatch: draftSettings(snapshot) } : {}),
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
        {recovered.structured ? "已恢复派发设置。" : "已取回原指令。"}请核对工具 {recovered.toolId ?? recovered.input.toolId}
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
        onTextDraftChange={saveDrafts}
        draftRestoreGenerations={draftRestoreGenerations}
        projectId={projectAvailable ? projectId : null} busy={busy} imageCapability={imageCapability} uploadingImage={uploadingImage === draftKey}
        checkingImage={checkingImage} setImageCheck={setImageCheck} setTextCheck={setTextCheck}
        placeholder={action === "续聊" || forkRequested ? "输入续聊指令" : "输入指令"}
        contextControls={<>{task && picker}{sessionControls}{dispatchOptions}</>}
        target={!entry && !forkRequested && targetSessionId ? `目标会话 ${targetSessionId}` : null}
        footer={(imageBlocked, hasImage) => <div className="composer-submit">
          {recoveryNeedsImage && !busy && !imageBlocked && !hasImage &&
            <InputGroupButton type="button" size="icon-sm" className="composer-icon-button" aria-label="改为纯文字派发" title="改为纯文字派发" onClick={() => {
              if (!drafts.current.get(draftKey)?.image) updateRecovery(draftKey, { requireImage: false });
            }}><Type size={18} aria-hidden="true" /></InputGroupButton>}
          {selectedResult && <InputGroupButton className="composer-icon-button" size="icon-sm" type="button" aria-label="查看交接内容" title="查看交接内容"
            disabled={busy || !projectAvailable || !toolAvailable || imageBlocked || missingSource || !!materialBlocked || (recoveryNeedsImage && !hasImage)}
            onClick={showPreview}><Eye size={18} aria-hidden="true" /></InputGroupButton>}
          <div className="composer-context-slot" ref={setContextHost} />
          <InputGroupButton type="submit" variant="default" size="icon-sm" className="send-button composer-icon-button" title={sendHint} aria-label={sendLabel}
            aria-busy={submitting || undefined} aria-keyshortcuts="Enter Meta+Enter" data-state={sendState}
            disabled={submitting || busy || !usable || !projectAvailable || !toolAvailable || imageBlocked || (recoveryNeedsImage && !hasImage) || missingSource || missingRecentSession || !!materialBlocked || modelBlocked}>
            <SendIcon size={18} aria-hidden="true" />
          </InputGroupButton>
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
  if (!query || typeof text !== "string") return text;
  const fold = input => input.replace(/[A-Z]/g, letter => letter.toLowerCase());
  const index = fold(text).indexOf(fold(query));
  if (index < 0) return text;
  const end = index + query.length;
  return <>{text.slice(0, index)}<mark>{text.slice(index, end)}</mark>{text.slice(end)}</>;
}

export function Assignment({ item, label, source, resumeSource, forkSource, onSelect, canQuote, onQuote, selectionFor, onResume, onSubmit, busy, onCopyText, onRestoreFailed,
  feedbackStore, taskId, onCancel, onStop, cancellingPath, cancelDisabled, dispatchUnavailable,
  query, onOpenEvidence, evidenceOpen, materialSourceLabel, approvalConnection, approvalsAvailable, requestedApproval, onApprovalUpdate }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const requestedOptions = Object.entries(item.sessionOptions ?? {}).map(([key, value]) =>
    `${extraOptionLabels[key] ?? key} ${value}`);
  const showLive = !item.result && liveStates.has(item.state);
  const statusBadge = <StatusBadge state={item.cancelledAt ? "cancelled" : item.state} />;
  const quoteRange = useRef(null);
  const succeeded = item.state === "succeeded";
  const showUsage = !item.cancelledAt && (item.telemetry || ["succeeded", "failed", "interrupted"].includes(item.state));
  const usage = showUsage && <MessageUsage><UsageSummary telemetry={item.telemetry} /></MessageUsage>;
  const replyActions = menu => <MessageFooter className="reply-toolbar" role="group" aria-label="回复操作">
    {succeeded && item.sessionId && item.canResume !== false &&
      <ReplyAction icon={ArrowRight} label="继续此会话" text="继续" disabled={busy || dispatchUnavailable}
        onClick={() => onResume(item.assignmentId)} />}
    <ReplyAction icon={Forward} label="用此结果交接" text="交接" disabled={busy || dispatchUnavailable}
      onClick={() => onSelect(item.result.resultId)} />
    {succeeded && <ReplyAction icon={Quote} label="引用选段" data-quote-result={item.result.resultId}
      disabled={busy || dispatchUnavailable || !canQuote} onMouseDown={event => event.preventDefault()}
      onPointerDown={event => {
        quoteRange.current = event.isPrimary && event.button === 0 ? selectionFor(item.result.resultId) : null;
      }}
      onPointerCancel={() => { quoteRange.current = null; }}
      onClick={event => {
        const range = selectionFor(item.result.resultId) ?? (event.detail > 0 ? quoteRange.current : null);
        quoteRange.current = null;
        if (range) onQuote(item.result.resultId, range);
      }} />}
    <ReplyAction icon={ClipboardCheck} label="交付核对" aria-expanded={evidenceOpen} onClick={onOpenEvidence} />
    {usage}
    {menu}
  </MessageFooter>;
  const forkAction = item.canFork && item.forkStatus !== "unknown" && <button type="button"
    className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item, "fork")}>
    {item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}
  </button>;
  return (
    <article className="assignment" id={`assignment-${item.assignmentId}`} data-assignment={item.assignmentId}
      data-result-id={item.result?.resultId}>
      <p className="sr-only">{label}</p>
      <div className="assignment-body" id={`turn-${item.assignmentId}`}>
      <Message align="end">
        <MessageContent className="message-user">
          <Bubble align="end" variant="muted" className="instruction">{highlightMatch(item.instruction, query)}</Bubble>
          {item.image && <p className="assignment-image muted">截图 · {item.image.name} · {imageSize(item.image.byteLength)}</p>}
        </MessageContent>
      </Message>
      <Message><MessageContent className="agent-turn">
        {(item.state !== "succeeded" || item.cancelledAt) && <div className="message-status">
        {showLive ? <DispatchStage store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          fallback={statusBadge} /> : statusBadge}
        </div>}
        {approvalConnection && (approvalsAvailable || requestedApproval || workstation.targetBinding && showLive) && <DispatchApproval
          store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId} running={showLive} requested={requestedApproval}
          api={api} allowed={approvalsAvailable && !workstation.targetBinding} onUpdate={onApprovalUpdate}
          publicHref={workstation.shareOrigin ? id => workstation.shareTaskLink(taskId, `assignment-${item.assignmentId}`, location.origin, id) : undefined} />}
        {source && <>
          <p className="muted">交接来源 <a href={`#result-${source.resultId}`}>{source.label}</a>
            {" · "}{item.sourceRange ? "所选片段" : item.sourceRange === null ? "整段结果" : "当前版本无法核对范围"}</p>
          {item.sourceRange && typeof source.text === "string" && <HandoffHistory text={source.text} range={item.sourceRange} />}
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
        <DispatchMessages store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          live={showLive} result={item.result} renderText={text => highlightMatch(text, query)} />
        {(item.state === "failed" || item.state === "needs_check") && <DispatchFailureStage stage={item.failureStage} />}
        {item.error && <p className="notice" role="status">{highlightMatch(item.error, query)}</p>}
        {item.forkStatus === "unknown" && <p className="muted">
          分叉结果待核对。找到已建立的分支后可从已有会话继续。
        </p>}
        {canRecoverAssignment(item) && <>
          {item.resumeConflict && <p className="muted">恢复时，原会话被另一个客户端占用。</p>}
          <p className="muted">{item.state === "failed" ? "本轮已受理，执行失败。" : "本轮已中断。"}
            取回只恢复草稿，请检查执行影响后再提交。</p>
          <MessageFooter className="actions px-0">
            {item.resumeConflict && forkAction}
            <button type="button" className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable}
              onClick={() => onRestoreFailed(item, "handoff")}>带交接新开</button>
            {!item.resumeConflict && forkAction}
            {!item.forkFromAssignmentId && <button type="button" className="quiet"
              disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item)}>取回派发草稿</button>}
            <button type="button" className="quiet" onClick={() => onCopyText(item.instruction)}>复制本轮指令</button>
          </MessageFooter>
        </>}
        {item.resolution && <p className="muted">核对备注 {item.resolution}</p>}
        {item.cancelledAt && <p className="muted assignment-options">未执行</p>}
        {item.state === "queued" && <MessageFooter className="actions px-0">
          <span className="muted assignment-options">等待调度。</span>
          <CancelQueued assignmentId={item.assignmentId} taskId={taskId}
            onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
        </MessageFooter>}
        {showLive && onStop && <MessageFooter className="actions px-0">
          <StopExecution store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
            disabled={cancelDisabled} submitting={cancellingPath === stopPath(item.assignmentId)}
            onStop={() => onStop(item.assignmentId, taskId)} />
        </MessageFooter>}
        {item.result && <div className="reply-actions">
          {succeeded
            ? <CopyHandoffMaterial result={item.result}
              sourceUrl={workstation.instanceId ? workstation.shareTaskLink(taskId, `result-${item.result.resultId}`, location.origin) : undefined}
              selectionFor={selectionFor}>{replyActions}</CopyHandoffMaterial>
            : replyActions()}
        </div>}
        {item.state === "needs_check" && (
          <form className="resolve" onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            onSubmit(`/api/assignments/${encodeURIComponent(item.assignmentId)}/resolve`, {
              confirmedStopped: fields.has("confirmedStopped"),
              note: fields.get("note"),
            }, "人工核对");
          }}>
            <p className="muted">本轮执行结果未知。请在工作机核对旧执行。核对完成前，受影响的派发将继续等待。</p>
            {item.startedAt && <p className="muted">启动时间 <time dateTime={item.startedAt}>
              {new Date(item.startedAt).toLocaleString()}</time></p>}
            {item.pid && <p className="muted">工作机记录的进程 PID {item.pid}</p>}
            {item.executionCheckpoint && <>
              {item.executionCheckpoint.stage && item.executionCheckpoint.stage !== item.failureStage &&
                <DispatchFailureStage stage={item.executionCheckpoint.stage} />}
              <p className="muted">{item.executionCheckpoint.promptAttempted ? "已尝试发送指令" : "发送情况未知"}
                {item.executionCheckpoint.stopReason && ` · ACP 终态 ${item.executionCheckpoint.stopReason}`}
                {item.executionCheckpoint.updatedAt && <> · <time dateTime={item.executionCheckpoint.updatedAt}>
                  {new Date(item.executionCheckpoint.updatedAt).toLocaleString()}</time></>}
              </p>
              {item.executionCheckpoint.processGroupStatus && <p className="muted">进程组观测 · {({
                exists: "发现对应编号的进程组", missing: "未发现对应编号的进程组",
              })[item.executionCheckpoint.processGroupStatus] ?? "无法确定"}。仍需核实进程归属。</p>}
            </>}
            <label className="check">
              <input type="checkbox" name="confirmedStopped" required />
              已在工作机核对旧执行及其写操作均已停止
            </label>
            <label>核对备注<input name="note" required maxLength={4096} /></label>
            <button disabled={busy}>记录核对</button>
          </form>
        )}
        {!item.result && usage}
      </MessageContent></Message>
      </div>
    </article>
  );
}
