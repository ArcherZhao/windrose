import React, { useEffect, useRef, useState } from "react";
import { decideOrganize, organizeExpiredHint, organizeSummary } from "../pa-organize.jsx";
import { mandatePhase, mandateStatusLabel } from "./mandate-card.jsx";
import { dispatchOperationLabel } from "./dispatch-card.jsx";

function focusElement(id) {
  const node = document.getElementById(id);
  node?.scrollIntoView({ block: "center", behavior: "smooth" });
  node?.focus({ preventScroll: true });
}

function needsYou(data) {
  const drafts = (data.actions ?? []).filter(action => ["pending", "conflict"].includes(action.status));
  const checks = data.deletedPaChecks ?? [];
  const organize = data.enabled ? data.organizeProposals ?? [] : [];
  const mandates = (data.mandates ?? []).filter(item => ["pending", "needs_user"].includes(item.status));
  return { drafts, checks, organize, mandates, count: drafts.length + checks.length + organize.length + mandates.length };
}

export function needsYouCount(data) {
  return needsYou(data).count;
}

function OrganizeProposal({ proposal, data, api, projectNames, taskHref, onFollowTask, onDecided, onError, disabled }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const expired = proposal.status === "expired";
  const sourceTaskId = proposal.source?.taskId;
  const targetTaskId = proposal.target?.taskId;
  const projectName = projectNames?.get(proposal.projectId)
    ?? data.targets?.find(target => target.projectId === proposal.projectId)?.name
    ?? proposal.projectId;
  async function decide(decision) {
    setBusy(true);
    setError("");
    try {
      const result = await decideOrganize(api, proposal.id, decision, proposal.version);
      onDecided(proposal, result);
    } catch (failure) {
      if (mounted.current) {
        setError(failure.message || "操作未完成，请重试。");
        setBusy(false);
      }
      onError?.();
    }
  }
  return <li className="pa-rail-item" data-phase={expired ? undefined : "attention"} data-status={proposal.status}>
    <div className="pa-rail-heading">
      <span>会话整理{expired ? " · 已过期" : ""}</span>
      {projectName && <small>{projectName}</small>}
    </div>
    <div className="pa-rail-organize">
      <p className="pa-rail-organize-summary">{organizeSummary(proposal)}</p>
      <p className="muted">{proposal.reason}</p>
      {expired && <p className="muted">{organizeExpiredHint}</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="pa-actions">
        <button type="button" className="tool-primary" disabled={disabled || busy || expired} onClick={() => void decide("confirm")}>确认</button>
        <button type="button" className="quiet" disabled={disabled || busy} onClick={() => void decide("reject")}>拒绝</button>
        {sourceTaskId && <a className="pa-link" href={taskHref(sourceTaskId)} onClick={event => onFollowTask(event, sourceTaskId)}>来源任务</a>}
        {targetTaskId && <a className="pa-link" href={taskHref(targetTaskId)} onClick={event => onFollowTask(event, targetTaskId)}>目标任务</a>}
      </div>
    </div>
  </li>;
}

function MandateRow({ mandate, focusId, onFocus }) {
  return <li className="pa-rail-item" data-phase={mandatePhase(mandate.status)} aria-current={focusId === mandate.id ? "true" : undefined}>
    <button type="button" className="pa-rail-row" onClick={() => onFocus(mandate.id)}>
      <span>{mandate.title}</span><small>{mandateStatusLabel(mandate.status)}</small>
    </button>
  </li>;
}

function NeedsYou({ data, api, projectNames, onFocus, focusId, disabled, recoveryDisabled, post, workstationUuid,
  taskHref, onFollowTask, onOrganizeDecided, onOrganizeError }) {
  const { drafts, checks, organize, mandates, count } = needsYou(data);
  if (!count) return null;
  return <section className="pa-rail-section" aria-label="需要你处理">
    <h3>需要你处理 <span className="pa-count">{count}</span></h3>
    <ul>
      {mandates.map(mandate => <MandateRow key={mandate.id} {...{ mandate, focusId, onFocus }} />)}
      {drafts.map(action => <li key={action.id} className="pa-rail-item" data-phase="attention">
        <button type="button" className="pa-rail-row" onClick={() => { onFocus(action.displayMandateId ?? null); setTimeout(() => focusElement(`pa-action-${action.id}`)); }}>
          <span>{action.status === "conflict" ? "目录被占用" : `${dispatchOperationLabel(action.payload.operation)}待确认`}</span>
          <small>{action.payload.taskTitle || data.targets?.find(item => item.projectId === action.payload.projectId)?.name}</small>
        </button>
      </li>)}
      {organize.map(proposal => <OrganizeProposal key={proposal.id} {...{ proposal, data, api, projectNames, taskHref, onFollowTask,
        disabled }} onDecided={onOrganizeDecided} onError={onOrganizeError} />)}
      {checks.map(item => <li key={item.assignmentId} className="pa-rail-item" data-phase="attention">
        <form className="pa-deleted-check" onSubmit={event => {
          event.preventDefault();
          const note = new FormData(event.currentTarget).get("note")?.trim();
          if (!note || !workstationUuid) return;
          void post({ path: `/api/assignments/${encodeURIComponent(item.assignmentId)}/confirm-stopped`,
            recovery: crypto.randomUUID(), body: { confirmedStopped: true, note } });
        }}>
          <span>已删除的任务仍占用目录</span>
          <small>确认旧执行和后台写入都已停止后再释放，不会恢复已删除的内容。</small>
          {item.canRequestStop && <button type="button" className="quiet" disabled={recoveryDisabled || !workstationUuid}
            onClick={() => void post({ path: `/api/assignments/${encodeURIComponent(item.assignmentId)}/stop`,
              recovery: crypto.randomUUID(), body: {} })}>请求停止旧执行</button>}
          <input name="note" required maxLength={4096} pattern=".*\S.*" placeholder="核对备注" aria-label="本机核对备注" />
          <button type="submit" disabled={recoveryDisabled || !workstationUuid}>确认已停止并释放</button>
        </form>
      </li>)}
    </ul>
  </section>;
}

export function Rail({ data, focusId, onFocus, api, projectNames, taskHref, onFollowTask, post,
  onOrganizeDecided, onOrganizeError, disabled, recoveryDisabled, workstationUuid }) {
  const [showEnded, setShowEnded] = useState(false);
  const mandates = data.mandates ?? [];
  const following = mandates.filter(m => ["active", "paused"].includes(m.status)).toReversed();
  const ended = mandates.filter(m => ["stopped", "completed"].includes(m.status)).toReversed();
  const endedFocused = ended.some(item => item.id === focusId);
  return <>
    <NeedsYou {...{ data, api, projectNames, onFocus, focusId, disabled, recoveryDisabled, post, workstationUuid,
      taskHref, onFollowTask, onOrganizeDecided, onOrganizeError }} />
    {following.length > 0 && <section className="pa-rail-section" aria-label="进行中">
      <h3>进行中 <span className="pa-count">{following.length}</span></h3>
      <ul>{following.map(mandate => <MandateRow key={mandate.id} {...{ mandate, focusId, onFocus }} />)}</ul>
    </section>}
    {ended.length > 0 && <section className="pa-rail-section" aria-label="已结束">
      <button type="button" className="pa-rail-toggle" aria-expanded={showEnded || endedFocused}
        onClick={() => {
          if (endedFocused) onFocus(null);
          setShowEnded(!(showEnded || endedFocused));
        }}>已结束 <span className="pa-count">{ended.length}</span></button>
      {(showEnded || endedFocused) && <ul>{ended.map(mandate => <MandateRow key={mandate.id} {...{ mandate, focusId, onFocus }} />)}</ul>}
    </section>}
  </>;
}
