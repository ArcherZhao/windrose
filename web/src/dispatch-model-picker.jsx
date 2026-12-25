import React, { useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Popover } from "@base-ui/react/popover";
import ChevronDown from "lucide-react/icons/chevron-down";
import Zap from "lucide-react/icons/zap";
import { createPortal } from "react-dom";
import { validSessionContext } from "../../src/session-telemetry.ts";
import { extraOptionLabels, fallbackSpeedLabel, latestCatalogEntry, liveComposerTelemetry, normalizeSpeedChoice, optionAllows,
  savedComposerTelemetry, unavailableDispatchSettings } from "./composer-model-settings.js";
import { popoverSurfaceClassName } from "./components/ui/dropdown-menu.tsx";
import { ComposerPopover } from "./composer-popover.jsx";
import { expectedWorkstationHeader } from "./memory-client.js";
import { liveStates } from "./task-status.js";
import { WorkspaceContext } from "./workspace-context.js";

function optionLabel(option, value) {
  return option?.choices.find(choice => choice.value === value)?.label;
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

async function readSessionTelemetry(read, signal, remoteQuery, taskVersion, setRemote) {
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
      return readSessionTelemetry(read, signal, remoteQuery, taskVersion, setRemote);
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

function ComposerContextProgress({ context, onCompact, busy }) {
  const ratio = context.used / context.size * 100;
  const percentage = Math.round(ratio);
  const [open, setOpen] = useState(false);
  const [problem, setProblem] = useState("");
  return <Popover.Root open={open} onOpenChange={next => {
    setOpen(next);
    if (!next) setProblem("");
  }}>
    <Popover.Trigger type="button" className="quiet composer-context" openOnHover delay={150}
      aria-label={`上下文占用 ${percentage}%`}>
      <span aria-hidden="true" className="composer-context-ring" style={{ "--context-used": `${Math.min(ratio, 100)}%` }} />
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="usage-popover-positioner" side="top" align="end" sideOffset={6}>
        <Popover.Popup className={`usage-popover-panel composer-context-panel ${popoverSurfaceClassName}`} aria-label="上下文占用" initialFocus={false}>
          <p>上下文占用 <strong>{percentage}%</strong></p>
          <p className="muted">{context.used.toLocaleString("zh-CN")} / {context.size.toLocaleString("zh-CN")} token</p>
          {onCompact && <button type="button" className="quiet composer-context-compact" disabled={busy} onClick={() => {
            const failure = onCompact();
            setProblem(failure ?? "");
            if (!failure) setOpen(false);
          }}>压缩上下文</button>}
          {problem && <p className="composer-context-problem" role="alert">{problem}</p>}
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

function useNewSessionDefaults({ api, workstationUuid, query, enabled, retry }) {
  const [defaults, setDefaults] = useState(null);
  useEffect(() => {
    if (!enabled) return;
    let request;
    const refresh = () => {
      if (document.hidden || request) return;
      const controller = new AbortController();
      request = controller;
      api(`/api/composer-defaults?${query}`, { signal: controller.signal,
        ...(workstationUuid ? { headers: { [expectedWorkstationHeader]: workstationUuid } } : {}) }).then(data => {
        if (!controller.signal.aborted) setDefaults(data);
      }, error => {
        if (!controller.signal.aborted) setDefaults(previous => error.errorCode === "WORKSTATION_IDENTITY_CHANGED"
          ? { unavailable: true, identityError: error } : previous ?? { unavailable: true });
      }).finally(() => { request = undefined; });
    };
    refresh();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      request?.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [api, workstationUuid, query, enabled, retry]);
  return enabled ? defaults : null;
}

function useNormalizedExtras(extraValues, speed) {
  const chosenExtras = useMemo(() => Object.entries(extraValues)
    .filter(([, value]) => value)
    .map(([id, value]) => [id, id === "fast-mode" ? normalizeSpeedChoice(speed, value) : value]),
    [extraValues, speed]);
  const normalizedExtraValues = useMemo(() => Object.fromEntries(chosenExtras), [chosenExtras]);
  return { chosenExtras, normalizedExtraValues };
}

function useSelectionLabels(modelChoices, draftKey, scope, models, modelId, catalog, reasoningEffort, chosenExtras) {
  const selectionLabels = useMemo(() => {
    const reasoning = catalog?.reasoning;
    const extras = catalog?.extras ?? [];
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

  return selectionLabels;
}

export function ModelPicker({ workstationUuid, projectId, isAssistant, toolId, resuming, composerSettings, busy, draftKey, scope, open, setOverlay, initialSettings, editorAnchor,
  feedbackStore, task, sessionId, preflightSessionId, pendingAssignmentId, canReadSessionTelemetry, statusHost, contextHost, onValidation, onDraftSettings, onCompact }) {
  const { api, modelChoices, modelCatalogs, pollWhileVisible, subscribe } = useContext(WorkspaceContext);
  const remembered = modelChoices.get(draftKey);
  const choice = remembered?.scope === scope ? remembered : null;
  const trigger = useRef(null);
  const panelId = useId();
  const [modelId, setModelId] = useState(choice?.modelId ?? initialSettings?.modelId ?? "");
  const [reasoningEffort, setReasoningEffort] = useState(choice?.reasoningEffort ?? initialSettings?.reasoningEffort ?? "");
  const [extraValues, setExtraValues] = useState(choice?.extraValues ?? initialSettings?.sessionOptions ?? {});
  const [retry, retryCatalog] = useState(0);
  const [skipDefaults, setSkipDefaults] = useState(() => composerSettings &&
    (choice?.skipDefaults ?? (initialSettings?.skipDefaults === true || initialSettings?.composerSettings === true)));
  const { settings, usage, checkingSession, sessionBusy, guardedModelId, refreshSession } = useComposerTelemetry({ feedbackStore, task, toolId, sessionId,
    pendingAssignmentId, projectId, canReadSessionTelemetry, pollWhileVisible, subscribe });
  const target = { projectId, toolId, ...(isAssistant ? { kind: "assistant" } : {}) };
  const query = new URLSearchParams(target);
  const discoveryQuery = query.toString();
  const defaults = useNewSessionDefaults({ api, workstationUuid, query: discoveryQuery,
    enabled: composerSettings && !resuming && !skipDefaults, retry });
  const optionsSessionId = preflightSessionId ?? sessionId;
  const sessionPreflightQuery = resuming && optionsSessionId
    ? new URLSearchParams({ ...target, sessionId: optionsSessionId }).toString()
    : "";
  const sessionEntry = useSyncExternalStore(modelCatalogs.subscribe, () =>
    sessionPreflightQuery ? modelCatalogs.get(workstationUuid, sessionPreflightQuery) : undefined);
  const preflightCatalog = !skipDefaults && sessionEntry?.data?.sessionScoped ? sessionEntry.data : undefined;
  const preflightModelId = preflightCatalog?.model?.currentValue;
  const baseline = skipDefaults ? undefined : resuming ? settings : defaults?.settings;
  const baselineModelId = composerSettings
    ? (baseline?.modelId ?? preflightModelId)
    : resuming ? settings?.modelId : undefined;
  const catalogModelId = modelId || baselineModelId;
  if (!resuming && !composerSettings) query.set("useProjectDefaults", "1");
  const baseCatalogQuery = query.toString();
  const reusePreflightQuery = Boolean(resuming && optionsSessionId && (!modelId || modelId === baselineModelId));
  if (reusePreflightQuery) query.set("sessionId", optionsSessionId);
  if (catalogModelId && !(reusePreflightQuery && catalogModelId === preflightModelId)) query.set("modelId", catalogModelId);
  const catalogQuery = query.toString();
  const catalogGeneration = useSyncExternalStore(modelCatalogs.subscribe, modelCatalogs.getGeneration);
  const entry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(workstationUuid, catalogQuery));
  const baseEntry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(workstationUuid, baseCatalogQuery));
  const discoveryEntry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(workstationUuid, discoveryQuery));
  const groupEvidence = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.getModelEvidence(workstationUuid, baseCatalogQuery));
  const latestBase = latestCatalogEntry(baseEntry, discoveryEntry);
  const baseForModel = candidate => catalogModelId && candidate?.data?.model?.currentValue === catalogModelId ? candidate : undefined;
  const sameModelBase = latestCatalogEntry(baseForModel(baseEntry), baseForModel(discoveryEntry));
  const catalog = latestCatalogEntry(entry, sameModelBase)?.data;
  // Commands are only known once the tool has announced them; an announced list without compact rules it out.
  const announcedCommands = catalog?.availableCommands;
  const compactSupported = Boolean(onCompact) && (!announcedCommands?.length ||
    announcedCommands.some(command => command.name.replace(/^\//u, "") === "compact"));
  // A newer tool-wide list can retire a model even when its own cached options still exist.
  const modelEvidence = latestCatalogEntry(groupEvidence, latestBase)?.data;
  const catalogIsFresh = entry?.expiresAt > Date.now();
  const models = modelEvidence?.model;
  const reasoning = catalog?.reasoning;
  const extras = catalog?.extras ?? [];
  const speed = extras.find(item => item.id === "fast-mode");
  const identityError = defaults?.identityError ?? [entry?.error, baseEntry?.error, discoveryEntry?.error]
    .find(error => error?.errorCode === "WORKSTATION_IDENTITY_CHANGED");
  const catalogError = identityError ?? entry?.error;
  const loading = !catalog && !catalogError;
  const needsModel = resuming && !catalogModelId;
  const { chosenExtras, normalizedExtraValues } = useNormalizedExtras(extraValues, speed);
  const explicitSettings = Boolean(modelId || reasoningEffort || chosenExtras.length);
  const validatingInheritedSettings = !composerSettings && resuming && !modelId && explicitSettings;
  const expectedSessionModelId = validatingInheritedSettings ? guardedModelId : undefined;
  const loadingDefaults = composerSettings && !resuming && !defaults && !skipDefaults;
  const needsLegacyValidation = !composerSettings && explicitSettings && !catalogIsFresh && (!checkingSession || modelId);
  const selectionLabels = useSelectionLabels(modelChoices, draftKey, scope, models, modelId, catalog, reasoningEffort, chosenExtras);

  useLayoutEffect(() => {
    if (modelId || reasoningEffort || chosenExtras.length || skipDefaults) {
      modelChoices.set(draftKey, { scope, modelId, reasoningEffort, extraValues: normalizedExtraValues, skipDefaults, labels: selectionLabels });
    } else {
      modelChoices.delete(draftKey);
    }
  }, [modelChoices, draftKey, scope, modelId, reasoningEffort, normalizedExtraValues, chosenExtras, skipDefaults, selectionLabels]);

  useLayoutEffect(() => {
    onDraftSettings?.({ scope, modelId, reasoningEffort, expectedSessionModelId, sessionOptions: normalizedExtraValues, skipDefaults });
  }, [onDraftSettings, scope, modelId, reasoningEffort, expectedSessionModelId, normalizedExtraValues, skipDefaults]);

  useEffect(() => {
    if (busy || (!open && !needsLegacyValidation)) return;
    void modelCatalogs.load(api, workstationUuid, baseCatalogQuery, catalogQuery, {
      recoverWith: catalogQuery !== discoveryQuery ? discoveryQuery : undefined,
    }).catch(() => {});
  }, [api, workstationUuid, modelCatalogs, baseCatalogQuery, catalogQuery, discoveryQuery, open, busy,
    needsLegacyValidation, retry, catalogGeneration]);

  function chooseModel(value) {
    setSkipDefaults(false);
    setModelId(value);
    setReasoningEffort("");
    setExtraValues(previous => !composerSettings && previous["fast-mode"] ? { "fast-mode": previous["fast-mode"] } : {});
  }

  const defaultLabel = resuming ? "当前" : "默认";
  const changingSessionModel = resuming && modelId && modelId !== settings?.modelId;
  const changingModel = Boolean(modelId && modelId !== baselineModelId);
  const useCatalogDefaults = !skipDefaults &&
    (changingModel || (!resuming && (defaults?.source === "project" || defaults?.source === "tool")));
  const observedModel = composerSettings
    ? baselineModelId ?? (!resuming && !modelId && useCatalogDefaults ? catalog?.model?.currentValue : undefined)
    : resuming ? settings?.modelId : catalog?.model?.currentValue;
  const observedReasoning = composerSettings
    ? ((!changingModel ? (baseline?.reasoningEffort ?? preflightCatalog?.reasoning?.currentValue) : undefined) ??
      (useCatalogDefaults ? reasoning?.currentValue : undefined))
    : resuming && !changingSessionModel ? settings?.reasoningEffort : catalog?.projectReasoningEffort || reasoning?.currentValue;
  const explicitSpeed = normalizedExtraValues["fast-mode"];
  const preflightSpeed = preflightCatalog?.extras?.find(item => item.id === "fast-mode")?.currentValue;
  const observedSpeed = normalizeSpeedChoice(speed, composerSettings
    ? ((!changingModel ? (baseline?.fastMode ?? preflightSpeed) : undefined) ??
      (useCatalogDefaults ? speed?.currentValue : undefined))
    : resuming ? changingSessionModel ? undefined : settings?.fastMode : speed?.currentValue);
  const speedValue = explicitSpeed || observedSpeed;
  const binarySpeed = speed?.choices.length === 2 && optionAllows(speed, "fast") && optionAllows(speed, "off");
  const useSpeedToggle = binarySpeed && (!composerSettings || speedValue === "fast" || speedValue === "off");
  const canSwitchSpeed = Boolean(!needsModel && useSpeedToggle);
  const fastEnabled = speedValue === "fast" && binarySpeed;
  // Displayed new-session defaults and explicit changes use the same settings for validation and submission.
  const useNewDefaults = composerSettings && !resuming;
  const dispatchSettings = {
    modelId: modelId || (useNewDefaults ? observedModel : undefined),
    reasoningEffort: reasoningEffort || (useNewDefaults ? observedReasoning : undefined),
    extras: useNewDefaults && !explicitSpeed && observedSpeed
      ? [...chosenExtras, ["fast-mode", observedSpeed]] : chosenExtras,
  };
  const { model: invalidModel, reasoning: invalidReasoning, extras: invalidExtras } =
    unavailableDispatchSettings(dispatchSettings, catalog, modelEvidence);
  const invalidSettings = invalidModel || invalidReasoning || invalidExtras.length > 0;
  const unconfirmedInheritedModel = validatingInheritedSettings && !checkingSession &&
    (!guardedModelId || guardedModelId !== settings?.modelId);
  const invalidSettingsMessage = invalidSettings ? "所选设置在当前模型上不可用。请重新选择。" : "";
  const validation = identityError ? identityError.message : composerSettings ? invalidSettingsMessage
    : !explicitSettings ? "" : validatingInheritedSettings && sessionBusy
    ? "请等当前会话派发结束，再发送自选档位。"
    : unconfirmedInheritedModel ? "无法确认当前会话模型。请核对会话、选择模型或恢复沿用。"
    : !catalogIsFresh || (checkingSession && !modelId)
    ? catalogError ? "无法验证本轮设置。请重试或恢复默认设置。" : "正在验证本轮设置…"
    : needsModel ? "无法确认会话模型。请选择模型或恢复沿用。"
      : invalidSettingsMessage;
  useLayoutEffect(() => {
    onValidation({ scope, message: validation });
  }, [onValidation, scope, validation]);
  const usingToolSettings = skipDefaults && !explicitSettings;
  const missingValue = usingToolSettings ? "由工具决定"
    : !modelId && (loadingDefaults || defaults?.unavailable) ? defaults?.unavailable ? "默认设置未读到" : "读取中"
      : checkingSession || entry?.pending ? "读取中"
        : catalog ? "工具未上报" : entry?.error ? "未识别" : "由工具决定";
  const observedModelLabel = optionLabel(models, observedModel) || observedModel;
  const defaultModelLabel = [defaultLabel, (resuming || !modelId) && observedModelLabel].filter(Boolean).join(" · ");
  const observedReasoningLabel = optionLabel(reasoning, observedReasoning) || observedReasoning;
  const modelLabel = usingToolSettings ? "工具当前设置"
    : modelId ? selectionLabels.model ?? modelId : observedModelLabel || (resuming ? "当前模型" : "默认模型");
  const reasoningValue = reasoningEffort || observedReasoning;
  const reasoningLabel = reasoningEffort ? selectionLabels.reasoning ?? reasoningEffort : observedReasoningLabel;
  const reasoningShort = shortReasoning(reasoningValue, reasoningLabel);
  const customSpeedLabel = speed && !binarySpeed && speedValue ? optionLabel(speed, speedValue) ?? speedValue : null;
  const dispatchOptionLabels = [customSpeedLabel,
    composerSettings && !speed && speedValue && fallbackSpeedLabel(speedValue),
    ...chosenExtras.filter(([id]) => id !== "fast-mode").map(([id]) => selectionLabels.extras[id])].filter(Boolean);
  const fastModeSummary = composerSettings && binarySpeed
    ? `快速模式 ${speedValue === "fast" ? "开启" : speedValue === "off" ? "关闭" : speedValue || missingValue}` : null;
  const label = ["模型与推理", `推理 ${reasoningLabel || missingValue}`, modelLabel, fastModeSummary, ...dispatchOptionLabels]
    .filter(Boolean).join(" · ");
  const speedDetail = canSwitchSpeed
    ? optionLabel(speed, speedValue) || (!speedValue ? "工具未上报" : undefined)
    : (speedValue || speed || catalog) ? "未识别" : missingValue;
  const context = usage && (!modelId || modelId === usage.modelId) ? usage.context : null;
  function close(restoreFocus) {
    setOverlay(null);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  function retryOptions() {
    if (identityError) modelCatalogs.clear();
    retryCatalog(value => value + 1);
  }
  function pinModelForOption() {
    const optionModel = observedModel ?? (!resuming ? catalog?.model?.currentValue : undefined);
    if (composerSettings && !modelId && optionAllows(catalog?.model, optionModel)) setModelId(optionModel);
  }
  function changeFastMode(enabled) {
    pinModelForOption();
    setExtraValues(previous => ({ ...previous, "fast-mode": enabled ? "fast" : "off" }));
    close(true);
  }
  function toggleToolSettings() {
    chooseModel("");
    setSkipDefaults(!usingToolSettings);
  }
  function resetUnavailableSettings() {
    if (useNewDefaults) setSkipDefaults(true);
    if (!catalog || invalidModel || needsModel || unconfirmedInheritedModel) {
      if (!useNewDefaults) setSkipDefaults(false);
      setModelId("");
      setReasoningEffort("");
      setExtraValues({});
      return;
    }
    if (invalidReasoning) setReasoningEffort("");
    setExtraValues(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !invalidExtras.includes(id))));
  }

  const canChangeDefaults = composerSettings && (usingToolSettings || modelId || reasoningEffort ||
    chosenExtras.length > 0 || observedModel || observedReasoning || observedSpeed);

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
    {contextHost && context && createPortal(<ComposerContextProgress context={context} busy={busy}
      onCompact={compactSupported ? onCompact : undefined} />, contextHost)}
    {dispatchSettings.modelId && <input type="hidden" name="modelId" value={dispatchSettings.modelId} />}
    {dispatchSettings.reasoningEffort && <input type="hidden" name="reasoningEffort" value={dispatchSettings.reasoningEffort} />}
    {expectedSessionModelId && <input type="hidden" name="expectedSessionModelId" value={expectedSessionModelId} />}
    {dispatchSettings.extras.map(([id, value]) => <input key={id} type="hidden" name={`sessionOption:${id}`} value={value} />)}
    {open && <ComposerPopover anchor={trigger} aboveAnchor={editorAnchor} id={panelId} label="模型与推理设置" kind="model"
      className="model-picker-panel" onClose={close}>
      <div className="model-panel-header">
        <strong>模型与推理</strong>
        <div className="model-panel-actions">
          {!fastEnabled && useSpeedToggle && <FastModeButton enabled={false} disabled={busy || !canSwitchSpeed} detail={speedDetail}
            onClick={() => changeFastMode(true)} />}
          <button type="button" className="quiet composer-popover-close" aria-label="关闭模型设置"
            onClick={() => close(true)}>关闭</button>
        </div>
      </div>
      {(models || reasoning || extras.length > 0) && <div className="model-options-grid">
        {models && <ConfigurationSelect label="模型" option={models} value={modelId} disabled={busy}
          defaultLabel={defaultModelLabel} onChange={chooseModel} />}
        {reasoning && <ReasoningOptions option={reasoning} value={reasoningEffort} disabled={busy}
          needsModel={needsModel} onChange={value => { if (value) pinModelForOption(); setReasoningEffort(value); }}
          observedValue={observedReasoning}
          defaultLabel={changingSessionModel ? "默认" : defaultLabel} />}
        {extras.filter(item => item.id !== "fast-mode" || !useSpeedToggle).map(item => <ConfigurationSelect key={item.id}
          label={extraOptionLabels[item.id] ?? item.label} option={item}
          value={item.id === "fast-mode" ? (explicitSpeed ?? "") : (extraValues[item.id] ?? "")}
          defaultLabel={item.id === "fast-mode" && composerSettings
            ? observedSpeed ? `${defaultLabel} · ${optionLabel(item, observedSpeed) ?? observedSpeed}` : "由工具决定"
            : item.id === "mode" && catalog?.defaultMode
              ? `默认 · ${optionLabel(item, catalog.defaultMode) ?? catalog.defaultMode}`
              : defaultLabel}
          disabled={busy || needsModel}
          onChange={value => { if (value) pinModelForOption(); setExtraValues(previous => ({ ...previous, [item.id]: value })); }} />)}
      </div>}
      {unconfirmedInheritedModel && sessionId && canReadSessionTelemetry &&
        <button type="button" className="quiet" disabled={busy} onClick={refreshSession}>重新核对会话</button>}
      {canChangeDefaults && <button type="button" className="quiet" disabled={busy} onClick={toggleToolSettings}>
        {usingToolSettings ? "恢复继承设置" : "使用工具当前设置"}
      </button>}
      {composerSettings && invalidSettingsMessage && <p className="muted" role="alert">{invalidSettingsMessage}</p>}
      {(invalidSettings || (!composerSettings && validation && (catalogError || needsModel || unconfirmedInheritedModel))) && <button type="button" className="quiet" disabled={busy}
        onClick={resetUnavailableSettings}>恢复可用设置</button>}
      {loading ? <p className="muted" role="status">正在读取可用选项…</p> : catalogError ? <div className="model-picker-error">
        <p className="muted" role="alert">{catalogError.message || "读取工具选项失败"}</p>
        <button type="button" className="quiet" disabled={busy} onClick={retryOptions}>重试</button>
      </div> : <>
        {!models && !reasoning && <p className="muted">工具未提供模型与推理选项。</p>}
        {models && !reasoning && <p className="muted">推理不可调。</p>}
        {!models && reasoning && <p className="muted">模型不可调。</p>}
        {catalog?.availableCommands?.length > 0 && <details className="muted">
          <summary>可用命令（{catalog.availableCommands.length}）</summary>
          <ul>{catalog.availableCommands.map(command => <li key={command.name}>
            <code>/{command.name}</code>{command.description ? ` · ${command.description}` : ""}
          </li>)}</ul>
        </details>}
      </>}
    </ComposerPopover>}
  </div>;
}
