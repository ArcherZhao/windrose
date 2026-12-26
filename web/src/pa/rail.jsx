import React, { useEffect, useRef, useState } from "react";
import { decideOrganize, organizeExpiredHint, organizeSummary } from "../pa-organize.jsx";
import { statusNames } from "../task-status.js";
import { attentionLabels, mandatePhaseLabel, phaseLabels, resultScopes, scopeLabel, timeLabel } from "./labels.js";

const mandatePath = (id, operation) => `/api/pa/mandates/${encodeURIComponent(id)}/${operation}`;

function focusElement(id) {
  const node = document.getElementById(id);
  node?.scrollIntoView({ block: "center", behavior: "smooth" });
  node?.focus({ preventScroll: true });
}

function needsYou(data) {
  const mandates = data.mandates ?? [];
  const drafts = (data.actions ?? []).filter(action => ["pending", "conflict"].includes(action.status) &&
    mandates.some(m => m.id === action.mandateId && m.status === "active" && m.revision === action.revision));
  const groups = new Map();
  for (const item of data.followUp ? data.attention ?? [] : []) {
    const mandate = mandates.find(m => m.id === item.mandateId && m.status === "active");
    if (!mandate) continue;
    const key = `${item.mandateId}:${item.reason}`;
    if (!groups.has(key)) groups.set(key, { mandate, items: [] });
    groups.get(key).items.push(item);
  }
  const checks = data.deletedPaChecks ?? [];
  const organize = data.enabled ? data.organizeProposals ?? [] : [];
  return { drafts, groups, checks, organize, count: drafts.length + groups.size + checks.length + organize.length };
}

/** Same count as the rail section, for the narrow-screen badge. */
export function needsYouCount(data) {
  return needsYou(data).count;
}

function minutes(ms) {
  const total = Math.max(1, Math.round(ms / 60_000));
  return total < 60 ? `${total} 分钟` : `${Math.floor(total / 60)} 小时${total % 60 ? ` ${total % 60} 分钟` : ""}`;
}

/** One attention item: what happened, where to look, and its own actions. */
function AttentionItem({ item, mandate, events, data, taskHref, onFollowTask, write, onPrepare, preparing, disabled, onDismiss }) {
  const link = (mandate.links ?? []).find(entry => entry.assignmentId === item.assignmentId);
  const detail = item.eventId ? events.get(item.eventId)?.text : undefined;
  const retry = item.retryOf ? events.get(item.retryOf) : undefined;
  const anchor = item.resultId ? `result-${item.resultId}` : `assignment-${item.assignmentId}`;
  return <li className="pa-attention-item">
    <a href={taskHref(item.taskId, anchor)} onClick={event => onFollowTask(event, item.taskId, false, anchor)}>
      {link?.taskTitle || "原任务"}{link?.toolId ? ` · ${link.toolId}` : ""}{item.resultId ? " · 查看原结果" : " · 查看执行"}</a>
    {detail && <p className="pa-attention-detail">{detail}</p>}
    {item.reason === "stalled" && item.lastProgressAt && <small>
      最后进展 <time dateTime={item.lastProgressAt}>{timeLabel(item.lastProgressAt)}</time>
      {Number.isFinite(item.waitedMs) && ` · 已等待 ${minutes(item.waitedMs)}`}</small>}
    <div className="pa-actions">
      {retry?.status === "failed" && <button type="button" className="quiet" disabled={disabled || !data.ready}
        onClick={() => void write("/api/pa/inputs", { retryOf: retry.id, retrySeq: retry.seq })}>重试</button>}
      {item.canRetest && events.get(item.eventId)?.text && <button type="button" className="quiet"
        disabled={disabled || !data.ready || preparing} onClick={() => onPrepare(item, mandate)}>准备补测</button>}
      <button type="button" className="quiet" disabled={disabled} onClick={onDismiss}>
        {item.transient ? "忽略本次" : "已处理"}</button>
    </div>
  </li>;
}

function OrganizeProposal({ proposal, data, client, projectNames, taskHref, onFollowTask, onDecided, onError, disabled }) {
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
      const result = await decideOrganize(client.api, proposal.id, decision, proposal.version);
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

function NeedsYou({ data, client, projectNames, onFocus, write, onPrepare, preparing, disabled, recoveryDisabled, post, workstationUuid,
  taskHref, onFollowTask, onOrganizeDecided, onOrganizeError }) {
  const mandates = data.mandates ?? [];
  const { drafts, groups, checks, organize, count } = needsYou(data);
  if (!count) return null;
  const events = new Map((data.events ?? []).map(event => [event.id, event]));
  const dismiss = items => write("/api/pa/attention/dismiss", { ids: items.map(item => item.id) });
  return <section className="pa-rail-section" aria-label="需要你处理">
    <h3>需要你处理 <span className="pa-count">{count}</span></h3>
    <ul>
      {drafts.map(action => {
        const mandate = mandates.find(m => m.id === action.mandateId);
        return <li key={action.id} className="pa-rail-item" data-phase="attention">
          <button type="button" className="pa-rail-row" onClick={() => { onFocus(null); setTimeout(() => focusElement(`pa-action-${action.id}`)); }}>
            <span>{action.status === "conflict" ? "目录被占用" : "派发待确认"}</span>
            <small>{mandate?.title}</small>
          </button>
        </li>;
      })}
      {[...groups].map(([key, { mandate, items }]) => {
        const first = items[0];
        return <li key={key} className="pa-rail-item" data-phase="attention">
          <button type="button" className="pa-rail-row" onClick={() => onFocus(mandate.id)}>
            <span>{attentionLabels[first.reason] ?? "需要核对"}{items.length > 1 && ` · ${items.length} 项`}</span>
            <small>{mandate.title}</small>
          </button>
          <ul className="pa-attention-items">
            {items.map(item => <AttentionItem key={item.id} {...{ item, mandate, events, data, taskHref, onFollowTask, write,
              onPrepare, preparing, disabled }} onDismiss={() => void dismiss([item])} />)}
          </ul>
          {items.length > 1 && <div className="pa-group-actions">
            <button type="button" className="quiet" disabled={disabled} onClick={() => void dismiss(items)}>
              {first.transient ? "全部忽略" : "全部已处理"}</button>
          </div>}
        </li>;
      })}
      {organize.map(proposal => <OrganizeProposal key={proposal.id} {...{ proposal, data, client, projectNames, taskHref, onFollowTask,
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

function AddExisting({ mandate, client, write, disabled }) {
  const taskIds = [...new Set((mandate.links ?? []).map(link => link.taskId))];
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState([]);
  const [assignmentId, setAssignmentId] = useState("");
  const [grant, setGrant] = useState("status");
  const [acceptance, setAcceptance] = useState("");
  const [reuse, setReuse] = useState(false);
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    Promise.all(taskIds.map(id => client.api(`/api/tasks/${encodeURIComponent(id)}?view=compact&bodies=none`, { signal: abort.signal })
      .then(task => (task.assignments ?? []).map(item => ({ taskId: id, id: item.assignmentId, state: item.state, tool: item.toolId })))
      .catch(() => []))).then(lists => { if (!abort.signal.aborted) setOptions(lists.flat()); });
    return () => abort.abort();
  }, [open, client, taskIds.join(",")]);
  if (mandate.status !== "active" || !taskIds.length) return null;
  const linked = new Set((mandate.links ?? []).filter(link => link.active !== 0 && link.active !== false).map(link => link.assignmentId));
  const eligible = options.filter(item => !linked.has(item.id));
  const choice = eligible.find(item => item.id === assignmentId);
  if (!open) return <button type="button" className="pa-link" onClick={() => setOpen(true)}>纳入已有派发</button>;
  return <form className="pa-add-existing" onSubmit={event => {
    event.preventDefault();
    if (!choice) return;
    void write(mandatePath(mandate.id, "links"), {
      taskId: choice.taskId, assignmentId: choice.id, resultGrant: grant, revision: mandate.revision,
      ...(grant === "status" ? {} : reuse ? { reuseAcceptance: true } : { acceptance: acceptance.trim() }),
    }, () => setOpen(false));
  }}>
    <select value={assignmentId} onChange={event => setAssignmentId(event.target.value)} disabled={disabled} aria-label="选择派发">
      <option value="">选择派发</option>
      {eligible.map(item => <option key={item.id} value={item.id}>{item.tool} · {item.state}</option>)}
    </select>
    <select value={grant} onChange={event => setGrant(event.target.value)} disabled={disabled} aria-label="结果授权">
      {resultScopes.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
    </select>
    {grant !== "status" && <>
      <textarea rows={2} value={acceptance} disabled={disabled || reuse} placeholder="本次验收条件"
        onChange={event => setAcceptance(event.target.value)} />
      <label className="pa-check"><input type="checkbox" checked={reuse} onChange={event => setReuse(event.target.checked)} />沿用原验收条件</label>
    </>}
    <div className="pa-actions">
      <button type="submit" disabled={disabled || !choice || grant !== "status" && !acceptance.trim() && !reuse}>纳入</button>
      <button type="button" className="quiet" onClick={() => setOpen(false)}>取消</button>
    </div>
  </form>;
}

function MandateDetail({ mandate, data, client, taskHref, onFollowTask, write, onStatus, statusItems, disabled }) {
  const control = action => write(mandatePath(mandate.id, "control"), { action, revision: mandate.revision });
  const grantEvent = mandate.inputGrant ?? (data.events ?? []).find(event => event.mandateId === mandate.id && event.type === "input" &&
    event.grantId && event.grantVersion != null && event.status !== "revoked");
  const states = new Map((statusItems ?? []).map(item => [item.assignmentId, item]));
  return <div className="pa-detail">
    <ul className="pa-links">
      {(mandate.links ?? []).map(link => {
        const live = states.get(link.assignmentId);
        const revoked = link.active === 0 || link.active === false;
        return <li key={link.assignmentId}>
          {link.taskDeleted ? <span className="muted">原任务已删除</span>
            : <a href={taskHref(link.taskId, `assignment-${link.assignmentId}`)}
              onClick={event => onFollowTask(event, link.taskId, false, `assignment-${link.assignmentId}`)}>{link.taskTitle || "任务"}</a>}
          <span className="pa-phase" data-phase={link.phase} title={[link.state, link.background, link.settlement].filter(Boolean).join(" · ")}>
            {live ? `当前 · ${statusNames[live.state] ?? live.state}` : phaseLabels[link.phase]}</span>
          <small>{link.toolId} · {revoked ? "授权已撤回" : `结果 ${scopeLabel(link.resultGrant)}`}</small>
          {link.progressUnknown && <small className="pa-warn">暂无法判断执行进展，可打开任务查看。</small>}
          {!revoked && !link.taskDeleted && link.resultGrant !== "status" && mandate.status === "active" &&
            <button type="button" className="pa-link" disabled={disabled}
              onClick={() => void write(mandatePath(mandate.id, "links"), { taskId: link.taskId, assignmentId: link.assignmentId,
                resultGrant: "status", revision: mandate.revision })}>停止读取结果</button>}
        </li>;
      })}
      {!mandate.links?.length && <li className="muted">还没有派发。</li>}
    </ul>
    <div className="pa-actions">
      {mandate.links?.length > 0 && <button type="button" className="quiet" disabled={disabled} onClick={() => onStatus(mandate)}>刷新状态</button>}
      {mandate.status === "active" && <button type="button" className="quiet" disabled={disabled} onClick={() => void control("pause")}>暂停跟进</button>}
      {mandate.status === "paused" && <button type="button" className="quiet" disabled={disabled} onClick={() => void control("resume")}>恢复跟进</button>}
      {mandate.status !== "cancelled" && <button type="button" className="quiet" disabled={disabled} onClick={() => void control("cancel")}>取消委托</button>}
    </div>
    <AddExisting key={mandate.revision} {...{ mandate, client, write, disabled }} />
    {grantEvent && <details className="pa-danger">
      <summary>撤回授权并清除正文</summary>
      <p>清除本委托的 PA 对话正文，并撤回同一授权下的引用。已被转述到闲聊里的内容不会随之清除。原任务和已保存的记忆保留。已发送给模型的内容无法收回，执行中的任务不会停止。</p>
      <button type="button" disabled={disabled} onClick={() => void write(`/api/pa/grants/${encodeURIComponent(grantEvent.grantId)}/revoke`,
        { version: grantEvent.grantVersion })}>确认撤回</button>
    </details>}
  </div>;
}

export function Rail({ data, focusId, onFocus, client, projectNames, taskHref, onFollowTask, write, post, onPrepare, preparing,
  onStatus, statusFor, onOrganizeDecided, onOrganizeError, disabled, recoveryDisabled, workstationUuid }) {
  const [showEnded, setShowEnded] = useState(false);
  const mandates = data.mandates ?? [];
  const following = mandates.filter(m => m.status !== "cancelled").reverse();
  const ended = mandates.filter(m => m.status === "cancelled").reverse();
  const row = m => <li key={m.id} className="pa-rail-item" data-phase={m.status === "paused" ? "stopped" : m.phase}
    aria-current={focusId === m.id ? "true" : undefined}>
    <button type="button" className="pa-rail-row" onClick={() => onFocus(focusId === m.id ? null : m.id)}>
      <span>{m.title}</span>
      <small className="pa-phase" data-phase={m.status === "paused" ? "stopped" : m.phase}>{mandatePhaseLabel(m)}</small>
    </button>
    {focusId === m.id && <MandateDetail mandate={m} {...{ data, client, taskHref, onFollowTask, write, onStatus, disabled }}
      statusItems={statusFor(m.id)} />}
  </li>;
  return <>
    <NeedsYou {...{ data, client, projectNames, onFocus, write, onPrepare, preparing, disabled, recoveryDisabled, post, workstationUuid,
      taskHref, onFollowTask, onOrganizeDecided, onOrganizeError }} />
    <section className="pa-rail-section" aria-label="在跟进">
      <h3>在跟进 <span className="pa-count">{following.length}</span></h3>
      {following.length ? <ul>{following.map(row)}</ul> : <p className="muted">确认派发后，委托会出现在这里。</p>}
    </section>
    {ended.length > 0 && <section className="pa-rail-section" aria-label="已结束">
      <button type="button" className="pa-rail-toggle" aria-expanded={showEnded} onClick={() => setShowEnded(value => !value)}>
        已结束 <span className="pa-count">{ended.length}</span></button>
      {showEnded && <ul>{ended.map(row)}</ul>}
    </section>}
  </>;
}
