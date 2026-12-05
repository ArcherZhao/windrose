import React, { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover } from "@base-ui/react/popover";
import ChevronDown from "lucide-react/icons/chevron-down";
import Zap from "lucide-react/icons/zap";
import { createPortal } from "react-dom";
import { validSessionContext } from "../../src/session-telemetry.ts";
import { extraOptionLabels, liveComposerTelemetry, savedComposerTelemetry } from "./composer-model-settings.js";
import { ComposerPopover } from "./composer-popover.jsx";
import { liveStates } from "./task-status.js";
import { WorkspaceContext } from "./workspace-context.js";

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

export function ModelPicker({ projectId, toolId, resuming, busy, draftKey, scope, open, setOverlay, initialSettings, editorAnchor,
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
  const validatingInheritedSettings = resuming && !modelId && explicitSettings;
  const expectedSessionModelId = validatingInheritedSettings ? guardedModelId : undefined;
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
    onDraftSettings?.({ scope, modelId, reasoningEffort, expectedSessionModelId, sessionOptions: extraValues });
  }, [onDraftSettings, scope, modelId, reasoningEffort, expectedSessionModelId, extraValues]);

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
    {expectedSessionModelId && <input type="hidden" name="expectedSessionModelId" value={expectedSessionModelId} />}
    {chosenExtras.map(([id, value]) => <input key={id} type="hidden" name={`sessionOption:${id}`} value={value} />)}
    {open && <ComposerPopover anchor={trigger} aboveAnchor={editorAnchor} id={panelId} label="模型与推理设置" kind="model"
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
