import React, { useId, useRef, useState } from "react";
import ScanSearch from "lucide-react/icons/scan-search";
import Settings2 from "lucide-react/icons/settings-2";
import TriangleAlert from "lucide-react/icons/triangle-alert";
import { settingLimit } from "../../src/tools/session-settings.ts";
import { ComposerPopover } from "./composer-popover.jsx";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { ReplyAction } from "./message-actions.jsx";
import { defaultReviewTool } from "./review-client.js";

const quickVerdicts = { accepted: "采纳", revised: "需返工", rejected: "弃用" };
const reasonTags = ["精准", "过度设计", "改了无关文件", "漏测"];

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

function ReviewSettings({ defaults, tools, executor, value, onChange, disabled }) {
  const configured = reviewSettingDefaults(defaults, value);
  function field(name, label) {
    return <label>{label}<input maxLength={settingLimit} value={value[name] ?? ""}
      placeholder={configured[name] || "使用项目或工具默认值"}
      onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
      onChange={event => onChange({ ...value, [name]: event.target.value || undefined })} /></label>;
  }
  return <fieldset className="review-fields" disabled={disabled}>
    <label>审稿工具<select value={value.toolId} onChange={event => onChange({ toolId: event.target.value })}>
      {tools.filter(tool => tool.available || tool.id === value.toolId).map(tool =>
        <option key={tool.id} value={tool.id} disabled={!tool.available}>{tool.name}</option>)}
    </select></label>
    {field("modelId", "审稿模型")}
    {field("reasoningEffort", "审稿推理强度")}
    {value.toolId && value.toolId === executor &&
      <small>当前与执行工具相同，建议切换异构工具以增强独立性。</small>}
  </fieldset>;
}

export function AutoReviewControl({ defaults, tools, executor, value, onToggle, onChange, disabled }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef(null);
  const critic = tools.find(tool => tool.id === value?.toolId);
  const effort = value?.reasoningEffort?.trim() || reviewSettingDefaults(defaults, value).reasoningEffort;
  const settingsLabel = `审稿 · ${critic?.name ?? value?.toolId}${effort ? ` (${effort})` : ""}`;
  const sameTool = Boolean(value?.toolId && value.toolId === executor);
  const ReviewIcon = sameTool ? TriangleAlert : Settings2;
  return <>
    <label className="quiet review-toggle" title="自动审稿">
      <input type="checkbox" aria-label="自动审稿" checked={Boolean(value)} disabled={disabled}
        onChange={event => onToggle(event.target.checked)} />
      <ScanSearch className="dispatch-compact-icon" size={18} aria-hidden="true" />
      <span className="dispatch-control-label">自动审稿</span>
    </label>
    {value && <div className="review-options">
      <button ref={trigger} type="button" className="quiet" aria-label={settingsLabel} title={settingsLabel}
        aria-description={sameTool ? "与执行工具相同" : undefined}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        <ReviewIcon className="dispatch-compact-icon" size={18} aria-hidden="true" />
        <span className="dispatch-control-label">{settingsLabel}</span>
      </button>
      {sameTool && !open && <small className="dispatch-control-label">与执行工具相同</small>}
      {open && <ComposerPopover anchor={trigger} id={id} label="自动审稿设置" kind="model"
        onClose={restoreFocus => {
          setOpen(false);
          if (restoreFocus) trigger.current?.focus({ preventScroll: true });
        }}>
        <ReviewSettings {...{ defaults, tools, executor, value, onChange, disabled }} />
      </ComposerPopover>}
    </div>}
  </>;
}

export function ManualReview({ defaults, tools, item, disabled, send }) {
  const [open, setOpen] = useState(false);
  const [override, setOverride] = useState({});
  const [instruction, setInstruction] = useState("");
  const [error, setError] = useState("");
  const props = { defaults, tools, executor: item.toolId };
  const trigger = useRef(null);
  const id = useId();
  const defaultToolId = defaultReviewTool(defaults, tools, item.toolId);
  const value = reviewChoice(defaults, tools, item.toolId, override);
  async function request(input) {
    setError("");
    const result = await send(item.assignmentId, "review", input, "独立审稿");
    if (result === "settled") {
      setOpen(false);
      setInstruction("");
    } else if (result?.message) setError(result.message);
  }
  return <>
    <ReplyAction icon={ScanSearch} label="独立审稿" text="独立审稿" disabled={disabled || !defaultToolId}
      onClick={() => request({ toolId: defaultToolId })} />
    <ReplyAction ref={trigger} icon={Settings2} label="审稿设置" disabled={disabled} aria-expanded={open}
      aria-controls={id} onClick={() => setOpen(!open)} />
    {open && <ComposerPopover anchor={trigger} id={id} label="独立审稿设置" kind="model" className="review-fields"
      onClose={restoreFocus => {
        setOpen(false);
        if (restoreFocus) trigger.current?.focus({ preventScroll: true });
      }}>
      <ReviewSettings {...props} value={value} onChange={setOverride} disabled={disabled} />
      <label>补充关注点<input maxLength={4000} disabled={disabled} value={instruction}
        onChange={event => setInstruction(event.target.value)} /></label>
      <button type="button" className="quiet" disabled={disabled || !value.toolId}
        onClick={() => request({ ...value, modelId: value.modelId?.trim() || undefined,
          reasoningEffort: value.reasoningEffort?.trim() || undefined,
          instruction: instruction.trim() || undefined })}>发起审稿</button>
    </ComposerPopover>}
    {error && <InlineNotice>{error}</InlineNotice>}
  </>;
}

export function ReviewPlan({ plan, tools }) {
  if (!plan || plan.status === "skipped") return null;
  if (plan.status === "failed") return <p className="muted">自动审稿未能入队{plan.failureReason && ` · ${plan.failureReason}`}</p>;
  return <p className="muted">已安排自动审稿（{tools.find(tool => tool.id === plan.criticToolId)?.name ?? plan.criticToolId}）
    {plan.reviewAssignmentId && <> · <a href={`#assignment-${plan.reviewAssignmentId}`}>查看审稿</a></>}</p>;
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

export function VerdictControls({ item, source, disabled, send, revise }) {
  const review = item.review;
  const original = source?.item;
  const [edit, setEdit] = useState(null);
  const [error, setError] = useState("");
  const selected = review ? original?.verdict?.verdict : item.verdict?.verdict;
  const reasonTargets = review
    ? [[original, "原派发裁决理由", "原派发理由"], [item, "审稿裁决理由", "审稿理由"]]
    : [[item, "裁决理由", "理由"]];
  async function save(input, assignmentId) {
    setError("");
    const result = await send(assignmentId, "verdict", input, "保存裁决");
    if (result?.message) setError(result.message);
    return result === "settled";
  }
  function draft(verdict, target) {
    return target.verdict?.verdict === verdict
      ? { assignmentId: target.assignmentId, verdict, reasonTags: target.verdict.reasonTags ?? [], note: target.verdict.note ?? "" }
      : { assignmentId: target.assignmentId, verdict, reasonTags: [], note: "" };
  }
  async function act(verdict, target, details) {
    const next = draft(verdict, target);
    const revising = verdict === "revised" && review;
    if (verdict === target.verdict?.verdict && !revising) {
      setError("");
      setEdit(next);
      return;
    }
    const attributionId = revising ? item.assignmentId : target.assignmentId;
    if (await save({ verdict, reasonTags: next.reasonTags, note: next.note }, attributionId)) {
      setEdit(details ? next : null);
      if (revising) revise();
    }
  }
  return <div className={review ? "review-verdicts review-verdicts-prominent" : "review-verdicts"}>
    <div className="actions" role="group" aria-label={review ? "审稿裁决" : "快捷裁决"}>
      {review ? <>
        <button type="button" className="quiet" aria-pressed={selected === "accepted"} disabled={disabled || !original}
          onClick={() => act("accepted", original, ["CONCERNS", "BLOCK"].includes(review.parsedVerdict))}>采纳原实现</button>
        <button type="button" className="quiet" aria-pressed={selected === "revised"} disabled={disabled || !original}
          onClick={() => act("revised", original, false)}>带意见回原会话修订</button>
        <button type="button" className="quiet" aria-pressed={item.verdict?.verdict === "review_dismissed"} disabled={disabled}
          onClick={() => act("review_dismissed", item, true)}>驳回审稿意见</button>
      </> : Object.entries(quickVerdicts).map(([verdict, label]) => <button key={verdict} type="button" className="quiet"
        aria-pressed={selected === verdict} disabled={disabled} onClick={() => act(verdict, item, true)}>{label}</button>)}
    </div>
    {reasonTargets.map(([target, label, buttonLabel]) => {
      if (!target?.verdict) return null;
      const { verdict, reasonTags, note } = target.verdict;
      const summary = [reasonTags?.join("、"), note].filter(Boolean).join(" · ");
      return <div className="review-reason" key={target.assignmentId}>
        {summary && <span className="muted">{label} · {summary}</span>}
        <button type="button" className="quiet" disabled={disabled} onClick={() => {
          setError("");
          setEdit(draft(verdict, target));
        }}>{summary ? "编辑" : "补充"}{buttonLabel}</button>
      </div>;
    })}
    {edit && <form className="review-fields" onSubmit={async event => {
      event.preventDefault();
      const { assignmentId, ...input } = edit;
      if (await save({ ...input, reasonOnly: true }, assignmentId)) setEdit(null);
    }}>
      {!review && <div className="actions">{reasonTags.map(tag => <button key={tag} type="button" className="quiet"
        disabled={disabled} aria-pressed={edit.reasonTags.includes(tag)} onClick={() => setEdit({
          ...edit, reasonTags: edit.reasonTags.includes(tag) ? edit.reasonTags.filter(value => value !== tag) : [...edit.reasonTags, tag],
        })}>{tag}</button>)}</div>}
      <label>裁决理由（可选）<input autoFocus value={edit.note} maxLength={1000} disabled={disabled}
        onChange={event => setEdit({ ...edit, note: event.target.value })} /></label>
      <div className="actions">
        <button className="quiet" disabled={disabled}>保存理由</button>
        <button type="button" className="quiet" onClick={() => setEdit(null)}>关闭</button>
      </div>
    </form>}
    {error && <InlineNotice>{error}</InlineNotice>}
  </div>;
}
