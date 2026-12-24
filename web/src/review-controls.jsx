import React, { useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import ScanSearch from "lucide-react/icons/scan-search";
import Settings2 from "lucide-react/icons/settings-2";
import { optionAllows, unavailableDispatchSettings } from "./composer-model-settings.js";
import { ComposerPopover } from "./composer-popover.jsx";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { ReplyAction } from "./message-actions.jsx";
import { newerVerdict, reviewReasonInput, verdictDraftKey } from "./review-reason-drafts.js";
import { defaultReviewTool } from "./review-client.js";
import { WorkspaceContext } from "./workspace-context.js";

export function reviewChoice(defaults, tools, executor, override = {}) {
  return { ...override, toolId: override.toolId || defaultReviewTool(defaults, tools, executor) };
}

function reviewSettingDefaults(defaults, choice) {
  const workstation = choice?.toolId === defaults?.defaultToolId ? defaults : undefined;
  const override = defaults?.toolOverrides?.[choice?.toolId];
  const modelId = override?.modelId ?? workstation?.modelId;
  const selectedModel = choice?.modelId?.trim() || modelId;
  const reasoningEffort = (selectedModel === modelId ? override?.reasoningEffort : undefined) ??
    (selectedModel === workstation?.modelId ? workstation?.reasoningEffort : undefined);
  return { modelId, reasoningEffort };
}

function ReviewOption({ label, option, value = "", defaultValue, defaultLabel, onChange }) {
  const inherited = option?.choices.find(choice => choice.value === defaultValue)?.label ?? defaultValue;
  return <label><span>{label}</span>
    <select value={value} disabled={!value && !option?.choices.length}
      onChange={event => onChange(event.target.value || undefined)}>
      <option value="">{inherited ? `默认 · ${inherited}` : defaultLabel}</option>
      {value && !optionAllows(option, value) && <option value={value}>{value}（当前设置）</option>}
      {option?.choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
    </select>
  </label>;
}

const invalidReviewSettings = "所选审稿模型或推理强度已不可用，请重新选择。";

function reviewCatalogQueries(projectId, isAssistant, defaultModel, value) {
  const params = new URLSearchParams({ projectId: projectId ?? "", toolId: value.toolId,
    ...(isAssistant ? { kind: "assistant" } : {}), useProjectDefaults: "1" });
  const baseQuery = params.toString();
  const selectedModel = value.modelId?.trim() || defaultModel;
  if (selectedModel) params.set("modelId", selectedModel);
  const query = params.toString();
  return { baseQuery, query };
}

function reviewSettingsInvalid(value, catalog, modelEvidence) {
  // An empty or unavailable list cannot establish that a previously saved value was removed.
  const verdict = unavailableDispatchSettings({ ...value, extras: [] },
    catalog?.reasoning?.choices.length ? catalog : undefined,
    modelEvidence?.model?.choices.length ? modelEvidence : undefined);
  return verdict.model || verdict.reasoning;
}

function ReviewSettings({ projectId, isAssistant, workstationUuid, defaults, tools, executor, value, onChange, disabled, toolRef, actions }) {
  const { api, modelCatalogs } = useContext(WorkspaceContext);
  const configured = reviewSettingDefaults(defaults, value);
  const selectedTool = tools.find(tool => tool.id === value.toolId);
  const toolAvailable = selectedTool?.available === true;
  const canRead = Boolean(projectId && toolAvailable);
  const { baseQuery, query } = reviewCatalogQueries(projectId, isAssistant, configured.modelId, value);
  const generation = useSyncExternalStore(modelCatalogs.subscribe, modelCatalogs.getGeneration);
  const entry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(workstationUuid, query));
  const baseEntry = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.get(workstationUuid, baseQuery));
  const modelEvidence = useSyncExternalStore(modelCatalogs.subscribe, () => modelCatalogs.getModelEvidence(workstationUuid, baseQuery));
  const catalog = entry?.data;
  const model = modelEvidence?.data?.model;
  const reasoning = catalog?.reasoning;
  const recoverWith = query !== baseQuery ? baseQuery : undefined;
  useEffect(() => {
    if (disabled || !canRead) return;
    void modelCatalogs.load(api, workstationUuid, baseQuery, query, { recoverWith }).catch(() => {});
  }, [api, modelCatalogs, workstationUuid, baseQuery, query, recoverWith, disabled, canRead, generation]);

  const defaultModel = configured.modelId ?? baseEntry?.data?.model?.currentValue;
  const defaultReasoning = configured.reasoningEffort ?? catalog?.projectReasoningEffort ?? reasoning?.currentValue;
  const status = !projectId ? "选择可用项目后可读取审稿选项。" : !toolAvailable ? "当前审稿工具不可用。" :
    entry?.error ? `审稿选项读取失败${entry.error.message ? `：${entry.error.message}` : "。"}` : !catalog ? "正在读取审稿选项…" :
    !model?.choices.length && !reasoning?.choices.length ? "工具未提供可选模型或推理强度。" :
      !model?.choices.length ? "工具未提供可选模型。" : !reasoning?.choices.length ? "当前模型未提供可选推理强度。" : "";
  const invalid = reviewSettingsInvalid(value, catalog, modelEvidence?.data);
  return <>
    <fieldset className="review-fields model-options-grid" disabled={disabled}>
      <label>审稿工具<select ref={toolRef} value={value.toolId} onChange={event => onChange({ toolId: event.target.value })}>
        {!selectedTool && <option value={value.toolId} disabled>{value.toolId ? `${value.toolId}（不可用）` : "请选择审稿工具"}</option>}
        {tools.filter(tool => tool.available || tool.id === value.toolId).map(tool =>
          <option key={tool.id} value={tool.id} disabled={!tool.available}>{tool.name}</option>)}
      </select></label>
      <ReviewOption label="审稿模型" option={model} value={value.modelId} defaultValue={defaultModel}
        defaultLabel="使用默认模型"
        onChange={modelId => onChange({ ...value, modelId, reasoningEffort: undefined })} />
      <ReviewOption label="审稿推理强度" option={reasoning} value={value.reasoningEffort} defaultValue={defaultReasoning}
        defaultLabel="使用默认强度"
        onChange={reasoningEffort => onChange({ ...value, reasoningEffort })} />
      {status && <small className="muted" role="status">{status}</small>}
      {canRead && entry?.error && <button type="button" className="quiet review-options-retry"
        onClick={() => void modelCatalogs.load(api, workstationUuid, baseQuery, query, { refresh: true, recoverWith }).catch(() => {})}>
        重试
      </button>}
      {value.toolId && value.toolId === executor &&
        <small>当前与执行工具相同，建议切换异构工具以增强独立性。</small>}
    </fieldset>
    {invalid && <span role="alert">{invalidReviewSettings}</span>}
    {actions(invalid)}
  </>;
}

function reviewSummary(defaults, tools, value) {
  const tool = tools.find(tool => tool.id === value.toolId);
  if (!tool?.available) return "当前审稿工具不可用";
  const configured = reviewSettingDefaults(defaults, value);
  const model = value.modelId || configured.modelId;
  const effort = value.reasoningEffort || configured.reasoningEffort;
  return [tool.name, model ? `模型 ${model}` : "默认模型", effort ? `推理 ${effort}` : "默认推理"].join(" · ");
}

export function ComposerReviewControl({ projectId, isAssistant, workstationUuid, defaults, tools, executor, value, onChange, disabled }) {
  const [selection, setSelection] = useState(null);
  const open = selection !== null;
  const trigger = useRef(null);
  const toolRef = useRef(null);
  const id = useId();
  const summary = reviewSummary(defaults, tools, reviewChoice(defaults, tools, executor, value));
  const selectedToolAvailable = tools.some(tool => tool.available && tool.id === selection?.toolId);

  function close(restoreFocus) {
    setSelection(null);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function save(next) {
    onChange(next);
    close(true);
  }

  return <>
    <button ref={trigger} type="button" className="quiet composer-icon-button"
      aria-label="审稿设置" title={`审稿设置 · ${summary}`} aria-description={summary}
      aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled}
      onClick={() => setSelection(open ? null : reviewChoice(defaults, tools, executor, value))}>
      <ScanSearch size={18} aria-hidden="true" />
    </button>
    {open && <ComposerPopover anchor={trigger} id={id} label="审稿设置" kind="model"
      className="review-settings-panel" onClose={close} initialFocus={toolRef}>
      <ReviewSettings {...{ projectId, isAssistant, workstationUuid, defaults, tools, executor, disabled, toolRef }}
        value={selection} onChange={setSelection} actions={invalid => <div className="review-settings-actions">
          {value && <button type="button" className="quiet" disabled={disabled}
            onClick={() => save(undefined)}>恢复默认审稿设置</button>}
          <button type="button" disabled={disabled || !selectedToolAvailable || invalid}
            onClick={() => save(selection)}>保存审稿设置</button>
        </div>} />
    </ComposerPopover>}
  </>;
}

async function requestManualReview({ api, modelCatalogs, projectId, isAssistant, workstationUuid, defaults, selection, focus, assignmentId, send, isMounted }) {
  if (selection.modelId || selection.reasoningEffort) {
    const { modelId } = reviewSettingDefaults(defaults, selection);
    const { baseQuery, query } = reviewCatalogQueries(projectId, isAssistant, modelId, selection);
    // A 422 refreshes the base catalogue. A transport failure supplies no new evidence.
    await modelCatalogs.load(api, workstationUuid, baseQuery, query,
      { recoverWith: query !== baseQuery ? baseQuery : undefined }).catch(error => {
      if (error.errorCode === "WORKSTATION_IDENTITY_CHANGED") throw error;
    });
    if (!isMounted()) return;
    if (reviewSettingsInvalid(selection, modelCatalogs.get(workstationUuid, query)?.data,
      modelCatalogs.getModelEvidence(workstationUuid, baseQuery)?.data)) {
      return { message: invalidReviewSettings };
    }
  }
  return await send(assignmentId, "review", {
    toolId: selection.toolId,
    modelId: selection.modelId?.trim() || undefined,
    reasoningEffort: selection.reasoningEffort?.trim() || undefined,
    instruction: focus || undefined,
  }, "独立审稿");
}

export function ManualReview({ projectId, isAssistant, workstationUuid, defaults, tools, preference, item, disabled, send, actionsRef }) {
  const [open, setOpen] = useState(false);
  const [override, setOverride] = useState(null);
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState("");
  const props = { projectId, isAssistant, workstationUuid, defaults, tools, executor: item.toolId };
  const { api, modelCatalogs } = useContext(WorkspaceContext);
  const requesting = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const trigger = useRef(null);
  const id = useId();
  const preferred = reviewChoice(defaults, tools, item.toolId, preference);
  const canReview = tools.some(tool => tool.available && tool.id === preferred.toolId);
  const value = override ?? preferred;
  const canReviewWithOverride = tools.some(tool => tool.available && tool.id === value.toolId);
  const unavailable = "当前审稿工具不可用，请在审稿设置中更换工具。";

  async function request(selection, focus) {
    if (requesting.current) return;
    requesting.current = true;
    setError("");
    await requestManualReview({ api, modelCatalogs, projectId, isAssistant, workstationUuid, defaults, selection, focus,
      assignmentId: item.assignmentId, send, isMounted: () => mounted.current }).then(result => {
      if (result?.receipt) {
        setOpen(false);
        setInstruction("");
      } else if (result?.message) setError(result.message);
    }, error => {
      if (mounted.current) setError(error.message ?? "无法验证审稿设置。");
    }).finally(() => {
      requesting.current = false;
    });
  }
  function toggleSettings() {
    if (!open) {
      setOverride(null);
      setInstruction("");
    }
    setOpen(!open);
  }
  // The reply's context menu offers the same two actions.
  useImperativeHandle(actionsRef, () => ({
    canReview: !disabled && canReview,
    canConfigure: !disabled,
    review: () => request(preferred),
    configure: () => { if (!open) toggleSettings(); },
  }));
  return <>
    <ReplyAction icon={ScanSearch} label="审稿" text="审稿" disabled={disabled || !canReview}
      aria-description={canReview ? reviewSummary(defaults, tools, preferred) : unavailable}
      onClick={() => request(preferred)} />
    <ReplyAction ref={trigger} icon={Settings2} label="审稿设置" disabled={disabled} aria-expanded={open}
      aria-controls={id} onClick={toggleSettings} />
    {open && <ComposerPopover anchor={trigger} id={id} label="独立审稿设置" kind="model" className="review-settings-panel"
      onClose={restoreFocus => {
        setOpen(false);
        if (restoreFocus) trigger.current?.focus({ preventScroll: true });
      }}>
      <ReviewSettings {...props} value={value} onChange={setOverride} disabled={disabled} actions={invalid => <>
        <label>补充关注点<input maxLength={4000} disabled={disabled} value={instruction}
          onChange={event => setInstruction(event.target.value)} /></label>
        <button type="button" className="quiet" disabled={disabled || !canReviewWithOverride || invalid}
          onClick={() => request(value, instruction.trim())}>发起审稿</button>
      </>} />
    </ComposerPopover>}
    {error && <InlineNotice>{error}</InlineNotice>}
  </>;
}

export function ReviewHeader({ review, source }) {
  const evidence = { git: review.diffTruncated ? "Git Diff（已截断）" : "Git Diff",
    tool_reported: "工具报告片段", text_only: "仅正文" };
  return <>
    <div className="review-badges">
      <span>独立审稿</span>
      <a href={`#assignment-${review.sourceAssignmentId}`}>审查 #{source?.turn ?? "原轮次"} {source?.toolName}</a>
      <span>{evidence[review.evidenceKind]}</span>
      {review.parsedVerdict && <strong data-verdict={review.parsedVerdict}>{review.parsedVerdict}</strong>}
    </div>
    {review.worktreeMutated && <InlineNotice>
      审稿期间检测到项目工作区发生变化（可能由审稿工具写入，或由并行操作引起），请核对 <code>git status</code>。
      {!!review.mutatedFiles?.length && <ul>{review.mutatedFiles.map(path => <li key={path}><code>{path}</code></li>)}</ul>}
    </InlineNotice>}
  </>;
}

function useLatestVerdict(reasonDrafts, target) {
  const assignmentId = target?.assignmentId;
  const saved = useSyncExternalStore(
    listener => reasonDrafts.subscribeVerdict(assignmentId, listener), () => reasonDrafts.getVerdict(assignmentId),
  );
  return newerVerdict(saved, target?.verdict);
}

export function ReviewVerdictControls({ item, source, disabled, send, revise, reasonDrafts }) {
  const review = item.review;
  const original = source?.item;
  const originalVerdict = useLatestVerdict(reasonDrafts, original);
  const reviewVerdict = useLatestVerdict(reasonDrafts, item);
  const reviewKey = item.assignmentId;
  const reasonState = useSyncExternalStore(
    listener => reasonDrafts.subscribeKey(reviewKey, listener), () => reasonDrafts.get(reviewKey),
  );
  const edit = reasonState?.drafts.get(reasonState.active);
  const editTarget = edit && [original, item].find(target => target?.assignmentId === edit.assignmentId);
  const editVerdict = editTarget === original ? originalVerdict : editTarget === item ? reviewVerdict : undefined;
  const reasonInput = useRef(null);
  const focusReason = useRef(false);
  useLayoutEffect(() => {
    if (!focusReason.current || !reasonInput.current) return;
    focusReason.current = false;
    reasonInput.current.focus({ preventScroll: true });
  }, [reasonState]);
  const [error, setError] = useState("");
  // Keep the first-decision summary and selection driven by the task detail.
  // The editor can already use a confirmed receipt while that detail is pending.
  const selected = original?.verdict && originalVerdict?.verdict;
  const reasonTargets = [[original, original?.verdict && originalVerdict, "原派发裁决理由", "原派发理由"],
    [item, item.verdict && reviewVerdict, "审稿裁决理由", "审稿理由"]];
  async function save(input, assignmentId) {
    setError("");
    const result = await send(assignmentId, "verdict", input, "保存裁决",
      command => reasonDrafts.track(command, reviewKey, edit));
    if (result?.message) setError(result.message);
    return result?.receipt;
  }
  function editReason(assignmentId, verdict) {
    const next = { assignmentId, verdict };
    const current = reasonDrafts.get(reviewKey);
    const active = verdictDraftKey(next);
    const drafts = new Map(current?.drafts);
    if (!drafts.has(active)) drafts.set(active, next);
    focusReason.current = true;
    reasonDrafts.current.set(reviewKey, { active, drafts });
  }

  function updateReason(next) {
    const current = reasonDrafts.get(reviewKey);
    const key = verdictDraftKey(next);
    if (current?.active !== key) return;
    reasonDrafts.current.set(reviewKey, { ...current, drafts: new Map(current.drafts).set(key, next) });
  }

  async function act(verdict, target, details) {
    const saved = reasonDrafts.verdictFor(target);
    const revising = verdict === "revised";
    if (target.verdict && verdict === saved?.verdict && !revising) {
      setError("");
      editReason(target.assignmentId, verdict);
      return;
    }
    const next = reviewReasonInput({ verdict }, saved?.verdict === verdict ? target.verdict : null);
    const attributionId = revising ? item.assignmentId : target.assignmentId;
    const originalState = reasonDrafts.get(reviewKey);
    const receipt = await save(next, attributionId);
    if (!receipt) return;
    if (receipt.assignmentId !== target.assignmentId || receipt.verdict !== verdict) {
      setError("无法确认裁决回执");
      return;
    }
    const current = reasonDrafts.get(reviewKey);
    // Settling a changed verdict may hide the previous editor without modifying its drafts.
    // A user edit or close during the request must win over the returned receipt.
    if (details && (current === originalState || current?.active === null && current.drafts === originalState?.drafts)) {
      const confirmed = reasonDrafts.verdictFor(target);
      if (confirmed?.verdict === verdict) editReason(target.assignmentId, verdict);
    }
    if (revising) revise();
  }
  return <div className="review-verdicts">
    <div className="actions review-verdict-actions" role="group" aria-label="审稿裁决">
      <button type="button" className="quiet" aria-pressed={selected === "accepted"} disabled={disabled || !original}
        onClick={() => act("accepted", original, ["CONCERNS", "BLOCK"].includes(review.parsedVerdict))}>采纳原实现</button>
      <button type="button" className="quiet" aria-pressed={selected === "revised"} disabled={disabled || !original}
        onClick={() => act("revised", original, false)}>带意见回原会话修订</button>
      <button type="button" className="quiet" aria-pressed={Boolean(item.verdict && reviewVerdict?.verdict === "review_dismissed")} disabled={disabled}
        onClick={() => act("review_dismissed", item, true)}>驳回审稿意见</button>
    </div>
    {reasonTargets.map(([target, displayed, label, buttonLabel]) => {
      if (!displayed) return null;
      const { verdict, reasonTags, note } = displayed;
      const summary = [reasonTags?.join("、"), note].filter(Boolean).join(" · ");
      const editable = target === original ? verdict === "accepted" || verdict === "revised" : verdict === "review_dismissed";
      if (!summary && !editable) return null;
      return <div className="review-reason" key={target.assignmentId}>
        {summary && <span className="muted">{label} · {summary}</span>}
        {editable && <button type="button" className="quiet" disabled={disabled} onClick={() => {
          setError("");
          const saved = reasonDrafts.verdictFor(target);
          if (saved?.verdict !== verdict) {
            setError("裁决已变化，请重新打开理由编辑框");
            return;
          }
          editReason(target.assignmentId, verdict);
        }}>{summary ? "编辑" : "补充"}{buttonLabel}</button>}
      </div>;
    })}
    {edit && <form className="review-fields" key={verdictDraftKey(edit)} onSubmit={async event => {
      event.preventDefault();
      const latest = editTarget && reasonDrafts.verdictFor(editTarget);
      await save({ ...reviewReasonInput(edit, latest), reasonOnly: true }, edit.assignmentId);
    }}>
      <label>裁决理由（可选）<input ref={reasonInput} value={reviewReasonInput(edit, editVerdict).note} maxLength={1000} disabled={disabled}
        onChange={event => updateReason({ ...edit, note: event.target.value })} /></label>
      <div className="actions">
        <button className="quiet" disabled={disabled}>保存理由</button>
        <button type="button" className="quiet" onClick={() => reasonDrafts.close(reviewKey, edit)}>关闭</button>
      </div>
    </form>}
    {error && <InlineNotice>{error}</InlineNotice>}
  </div>;
}
