import React, { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";

import { backgroundOutcomeText, dispatchStageLabel, hasPendingTaskFeedback, isFollowup, pendingTaskActions, samePendingTaskFeedback, taskActionIndex } from "./dispatch-feedback-state.js";
import { createApprovalLookups } from "./approval-target.js";
import { createFeedbackOperations, feedbackOperation, feedbackRequests, operationDeadline, parentNotificationFingerprint } from "./dispatch-feedback-operations.js";
import { ActivityGroup, MarkdownMessage, ToolActivity } from "./dispatch-messages.jsx";
import "./dispatch-feedback.css";

export function createDispatchFeedback() {
  let snapshot = new Map();
  let pendingFeedback = new Map();
  const pendingListeners = new Set();
  const approvalLookups = createApprovalLookups();
  const listeners = new Map();
  const snapshotListeners = new Set();
  const operations = createFeedbackOperations(() => snapshot);
  let scopeIdentity;
  let approvalVisible = true;
  let lost = false;
  const sanitizedEntries = new WeakMap();
  function sanitized(entry) {
    if (approvalVisible || !entry || !(entry.approval || entry.approvals)) return entry;
    if (sanitizedEntries.has(entry)) return sanitizedEntries.get(entry);
    const { approval, approvals, ...value } = entry;
    sanitizedEntries.set(entry, value);
    return value;
  }

  function notify(ids) {
    let nextPending = pendingFeedback;
    for (const id of ids) {
      const value = snapshot.get(id);
      const previous = pendingFeedback.get(id);
      const next = hasPendingTaskFeedback(value) ? value : undefined;
      if (!samePendingTaskFeedback(previous, next)) {
        if (nextPending === pendingFeedback) nextPending = new Map(pendingFeedback);
        if (next) nextPending.set(id, next);
        else nextPending.delete(id);
      }
      for (const listener of listeners.get(id) ?? []) listener();
    }
    if (nextPending !== pendingFeedback) {
      pendingFeedback = nextPending;
      for (const listener of pendingListeners) listener();
    }
    for (const listener of snapshotListeners) listener();
  }

  return {
    ...operations,
    approvalLookups,
    getPendingFeedback: () => pendingFeedback,
    subscribePendingFeedback(listener) {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    approvalDetailsVisible: () => approvalVisible,
    setScope(identity, options) {
      const previousVisible = approvalVisible;
      approvalVisible = options.approvalVisible !== undefined ? options.approvalVisible : true;
      const reset = identity !== scopeIdentity || options.accessLost && !lost;
      scopeIdentity = identity;
      lost = options.accessLost;
      operations.setScope(identity, options);
      if (reset) {
        const previous = snapshot;
        snapshot = new Map();
        notify(previous.keys());
      } else if (previousVisible !== approvalVisible && !approvalVisible) {
        snapshot = new Map([...snapshot].map(([id, entry]) => [id, sanitized(entry)]));
        notify(snapshot.keys());
      }
      if (previousVisible !== approvalVisible) {
        // Permission changes can switch between detail and summary views even
        // when the next actionable snapshot contains the same records.
        pendingFeedback = new Map(pendingFeedback);
        for (const listener of pendingListeners) listener();
      }
    },
    getSnapshot: () => snapshot,
    subscribeSnapshot(listener) {
      snapshotListeners.add(listener);
      return () => snapshotListeners.delete(listener);
    },
    subscribe(id, listener) {
      if (!id) return () => {};
      const subscribers = listeners.get(id) ?? new Set();
      subscribers.add(listener);
      listeners.set(id, subscribers);
      return () => {
        subscribers.delete(listener);
        if (!subscribers.size) listeners.delete(id);
      };
    },
    publish(next, retain = false) {
      if (snapshot === next) return;
      if (retain) {
        const changed = [];
        let updated = snapshot;
        for (const [id, original] of next) {
          const entry = sanitized(original);
          const previous = snapshot.get(id);
          if (previous === entry || (previous?.revision ?? -1) > entry.revision) continue;
          if (updated === snapshot) updated = new Map(snapshot);
          updated.set(id, entry);
          changed.push(id);
        }
        if (!changed.length) return;
        snapshot = updated;
        operations.reconcileOperations(new Map(changed.map(id => [id, updated.get(id)])));
        notify(changed);
      } else {
        const changed = new Set([...snapshot.keys(), ...next.keys()]);
        snapshot = new Map([...next].map(([id, entry]) => [id, sanitized(entry)]));
        operations.reconcileOperations(snapshot);
        notify(changed);
      }
    },
  };
}

function RemoteApprovalLink({ lookups, targetKey, workstation, workstationUuid, taskId, pending,
  selectableWorkstations, actionId, requested }) {
  const [resolution, setResolution] = useState(null);
  const options = () => ({
    workstation, workstationUuid, taskId, assignmentId: pending.assignmentId,
    requestId: pending.requestId, locator: pending.locator, expiresAt: pending.expiresAt, deadline: pending.deadline,
    selectableWorkstations,
  });
  const subscribe = useEffectEvent(() => lookups.subscribe(targetKey, options(), setResolution));
  useEffect(() => subscribe(), [lookups, targetKey]);
  if (resolution?.href) {
    if (requested && requested !== resolution.requestId) {
      return <span role="status">无法核对链接中的原审批请求。</span>;
    }
    return <a id={actionId} className="quiet" href={resolution.href} target="_blank" rel="noopener noreferrer">处理审批 · 前往授权入口</a>;
  }
  if (resolution?.error) return <>
    <span role="status">{resolution.error}</span>
    <button type="button" className="quiet" onClick={() => lookups.retry(targetKey, options())}>重试定位审批</button>
  </>;
  return <span role="status">正在定位审批入口…</span>;
}

const localUnlockPath = "/api/local-approval/challenge";

// Grants this page the right to answer tool approvals. The code is shown only in a system dialog
// (or the service terminal), never returned to the page that started the request.
export function LocalApprovalUnlock({
  api, workstation, onUnlocked,
  buttonLabel = "允许此页面处理审批",
  unlockedLabel = "已授权，正在加载审批…",
}) {
  // A challenge started before a reload, or before the reminder last unmounted, is resumed rather than lost.
  const [state, setState] = useState(() => {
    const saved = workstation.loadLocalApprovalChallenge();
    return saved ? { phase: "code", challengeId: saved.challengeId } : { phase: "idle" };
  });
  const [code, setCode] = useState("");
  const post = (path, payload) => api(path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
  }, undefined, { shareCooldown: false });

  async function start(previousId) {
    setState({ phase: "starting" });
    setCode("");
    try {
      // Restarting cancels this page's own request first, so a closed dialog does not hold the slot.
      if (previousId) {
        await api(`${localUnlockPath}/${encodeURIComponent(previousId)}`, { method: "DELETE" }, undefined, { shareCooldown: false });
        workstation.clearLocalApprovalChallenge();
      }
      const challenge = await post(localUnlockPath, {});
      workstation.saveLocalApprovalChallenge(challenge);
      setState({ phase: "code", challengeId: challenge.challengeId });
    } catch (error) {
      // Keep the previous challenge if cancelling it failed, so the page can still try again.
      setState(previousId && workstation.loadLocalApprovalChallenge()
        ? { phase: "code", challengeId: previousId, error: error.message } : { phase: "idle", error: error.message });
    }
  }

  async function submitCode(event) {
    event.preventDefault();
    const { challengeId } = state;
    setState({ phase: "checking", challengeId });
    try {
      const result = await post(`${localUnlockPath}/${encodeURIComponent(challengeId)}`, { code });
      if (result.status === "allowed") {
        workstation.clearLocalApprovalChallenge();
        workstation.saveLocalApprovalToken(result.token);
        setState({ phase: "allowed" });
        onUnlocked();
      } else {
        setState({ phase: "code", challengeId, error: `确认码不正确，还可尝试 ${result.remainingAttempts} 次。` });
      }
    } catch (error) {
      // Only an ended challenge is forgotten; after a network error the same code can be submitted again.
      if (error.errorCode === "LOCAL_APPROVAL_EXPIRED" || error.errorCode === "LOCAL_APPROVAL_DENIED") {
        workstation.clearLocalApprovalChallenge();
        setState({ phase: "idle", error: error.message });
      } else {
        setState({ phase: "code", challengeId, error: error.message });
      }
    }
  }

  if (state.phase === "starting") return <span role="status">正在发起授权…</span>;
  if (state.phase === "allowed") return <span role="status">{unlockedLabel}</span>;
  if (state.phase === "code" || state.phase === "checking") return <form className="actions" onSubmit={submitCode}>
    <label>
      <span>填写系统确认框中的确认码。没有弹出确认框时，确认码显示在启动 Windrose 的终端里</span>
      <input value={code} onChange={event => setCode(event.target.value)} autoComplete="off" spellCheck={false}
        maxLength={16} placeholder="XXXX-XXXX" disabled={state.phase === "checking"} />
    </label>
    <button type="submit" disabled={state.phase === "checking" || !code.trim()}>确认</button>
    <button type="button" className="quiet" disabled={state.phase === "checking"}
      onClick={() => void start(state.challengeId)}>重新发起</button>
    {state.error && <span role="status">{state.error}</span>}
  </form>;
  return <>
    {state.error && <span role="status">{state.error}</span>}
    <button type="button" className="quiet" onClick={() => void start()}>{buttonLabel}</button>
  </>;
}

function ApprovalEntry({ pending, allowed, localUnlock, workstation, workstationUuid, taskId, selectableWorkstations, taskHref, onOpen, actionId, lookups, requested }) {
  if (allowed && pending.requestId) return <a id={actionId} className="quiet" href={taskHref(pending.assignmentId, pending.requestId)}
    onClick={event => onOpen(event, pending.assignmentId, pending.requestId)}>处理审批</a>;
  if (localUnlock && !selectableWorkstations?.some(({ workstation }) => workstation.targetBinding && workstation.shareOrigin)) return null;
  const directory = (selectableWorkstations ?? []).map(entry => [
    entry.workstation.homePath, entry.workstation.targetBinding, entry.workstation.shareOrigin, entry.overviewWorkstationUuid,
  ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const targetKey = JSON.stringify([workstation.storageKey(""), workstationUuid, taskId, pending.assignmentId,
    pending.expiresAt, pending.requestId, pending.locator, directory]);
  return <RemoteApprovalLink key={targetKey} {...{ lookups, targetKey, workstation, workstationUuid, taskId, pending, selectableWorkstations, actionId, requested }} />;
}

export function TaskApprovalReminder({ store, taskId, assignments, allowed, workstation, workstationUuid, selectableWorkstations,
  taskHref, onOpen, sessions, onLocate, localUnlock, api, onUnlocked }) {
  const feedback = useSyncExternalStore(store.subscribePendingFeedback, store.getPendingFeedback);
  const operations = useSyncExternalStore(store.subscribePendingOperations, store.getPendingOperations);
  const [menuOpen, setMenuOpen] = useState(false);
  const [, checkExpiry] = useState(0);
  const actions = pendingTaskActions(feedback, taskId, assignments, operations, { summaryOnly: !store.approvalDetailsVisible() || !allowed && !workstation.targetBinding, active: store.operationsActive() });
  const deadline = actions.find(item => item.deadline)?.deadline;
  useEffect(() => {
    if (deadline === undefined) return;
    const timeout = setTimeout(() => checkExpiry(value => value + 1), Math.max(1, deadline - performance.now() + 1));
    return () => clearTimeout(timeout);
  }, [deadline]);
  const multiple = actions.length > 1;
  useEffect(() => {
    if (!multiple) setMenuOpen(false);
  }, [multiple]);
  if (!actions.length) return null;
  const counts = Object.fromEntries(["approval", "elicitation", "needs_check"].map(kind => [
    kind, actions.filter(item => item.kind === kind).reduce((sum, item) => sum + item.count, 0)]));
  const labels = { approval: "待审批", elicitation: "待回答", needs_check: "待核对" };
  const idFor = item => `task-feedback-${item.assignmentId}-${item.originalKind ?? item.kind}-${item.requestId ?? item.childKey ?? "item"}-${item.generation ?? "parent"}`;
  function locate(item) {
    const originId = idFor(item);
    onLocate?.(item.assignmentId, { kind: item.originalKind === "elicitation" ? "elicitation" : item.kind,
      requestId: item.requestId, childKey: item.childKey, originalKind: item.originalKind, originId });
  }
  const needsUnlock = !allowed && localUnlock && counts.approval > 0;
  function control(item) {
    if (item.kind === "approval") {
      return <ApprovalEntry localUnlock={localUnlock} pending={item} actionId={idFor(item)} lookups={store.approvalLookups}
        {...{ allowed, workstation, workstationUuid, taskId, selectableWorkstations, taskHref, onOpen }} />;
    }
    return <button id={idFor(item)} type="button" className="quiet" onClick={() => locate(item)}>{item.kind === "elicitation" ? "处理提问" : "查看待核对"}</button>;
  }
  const totals = Object.entries(counts).filter(([, count]) => count).map(([kind, count]) => <strong key={kind}>{count} 项{labels[kind]}</strong>);
  const { turnNumbers } = taskActionIndex(assignments);
  const actionLabel = (item, heading = true) => {
    const turn = turnNumbers.get(item.assignmentId);
    const session = sessions?.byAssignment?.get(item.assignmentId);
    return <div className="task-feedback-target">
      {heading && <strong>{labels[item.kind]} · </strong>}
      <span>{session ? session.name + " · " + session.toolName + " · " : ""}第 {turn} 次派发</span>
      {item.childTitle && <span> · 子 Agent {item.childTitle}</span>}
      {heading && item.count > 1 && <span> · {item.count} 项</span>}
      {heading && item.expiresAt && <span> · 截止 {new Date(item.expiresAt).toLocaleTimeString()}</span>}
    </div>;
  };
  return <div className="notice task-approval-reminder task-feedback-reminder" aria-label="待审批提醒">
    <div className="task-feedback-summary" role="status">
      {totals}
      {deadline !== undefined && <span>最近截止 <time dateTime={actions[0].expiresAt}>
        {new Date(actions[0].expiresAt).toLocaleTimeString()}</time></span>}
    </div>
    {actions.length === 1 ? <div className="task-feedback-single">{actionLabel(actions[0], false)}{control(actions[0])}</div> : <details className="task-feedback-menu" onToggle={event => setMenuOpen(event.currentTarget.open)}>
      <summary id="task-feedback-menu-toggle">查看待办</summary>
      <ul>{menuOpen && actions.map(item => <li key={idFor(item)}>
          {actionLabel(item)}
          {control(item)}
        </li>
      )}</ul>
    </details>}
    {needsUnlock && <LocalApprovalUnlock api={api} workstation={workstation} onUnlocked={onUnlocked} />}
  </div>;
}

export function useDispatchFeedback(store, taskId, assignmentId) {
  const subscribe = useCallback(listener => store.subscribe(assignmentId, listener), [store, assignmentId]);
  return useSyncExternalStore(subscribe, () => {
    const feedback = store.getSnapshot().get(assignmentId);
    return feedback?.taskId === taskId ? feedback : null;
  });
}

function useOperation(store, info, initial = {}) {
  useSyncExternalStore(store.subscribeOperationScope, store.getOperationScopeVersion);
  const key = store.operationKey(info);
  const subscribe = useCallback(listener => store.subscribeOperation(key, listener), [store, key]);
  const value = useSyncExternalStore(subscribe, () => store.getOperations().get(key)) ?? initial;
  const get = () => store.getOperations().get(key) ?? initial;
  const update = (patch, attempt) => store.updateOperation(key, info,
    previous => ({ ...(previous ?? initial), ...(typeof patch === "function" ? patch(previous ?? initial) : patch) }), attempt);
  return { key, value, get, update, expire: () => store.expireOperation(key, info), allowed: () => key === store.operationKey(info) && store.operationAllowed(info) };
}

function useRequestExpiry(feedback, request, expire) {
  const deadline = operationDeadline(feedback, request);
  const [, wake] = useState(0);
  useEffect(() => {
    if (deadline <= performance.now()) { expire(); return; }
    const timeout = setTimeout(() => { expire(); wake(value => value + 1); }, Math.max(1, deadline - performance.now() + 1));
    return () => clearTimeout(timeout);
  }, [deadline]);
  return deadline <= performance.now();
}

function Elapsed({ feedback }) {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (feedback.stale) return;
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [feedback.stale]);

  if (!Number.isFinite(feedback.elapsedMs)) return null;
  const seconds = Math.floor(Math.max(0, feedback.elapsedMs + Math.max(0, now - feedback.receivedAt)) / 1000);
  const duration = seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return <span className="muted dispatch-elapsed">已用 {duration}</span>;
}

export function DispatchStage({ store, taskId, assignmentId, fallback }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  if (!feedback) return fallback;
  return <span className="dispatch-stage">
    <Elapsed feedback={feedback} />
    {feedback.promptStatus === "rejected" && <span className="muted">指令被拒绝</span>}
    {feedback.promptStatus === "inserted" && <span className="muted">指令已加入会话</span>}
    <span className="badge running" role="status">{dispatchStageLabel(feedback)}</span>
  </span>;
}

export function StopExecution({ store, taskId, assignmentId, disabled, submitting, label = "停止执行", onStop }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const stopping = submitting || feedback?.stopRequested === true || feedback?.backgroundTimedOut === true;
  // After delivery only the tool's background work remains, and the answer is already saved.
  const background = feedback?.parentDelivered === true;
  const stop = background ? () => { if (window.confirm("停止全部后台工作？已交付的答复会保留。")) onStop(); } : onStop;
  return <button type="button" className="quiet" disabled={disabled || stopping} onClick={stop}>
    {stopping ? "正在停止…" : background ? "停止后台工作" : label}
  </button>;
}

const approvalScopeLabels = {
  once: "仅本次",
  session: "当前会话",
  persistent: "持久规则",
  plan_default: "按默认模式执行",
  plan_accept_edits: "自动接受编辑",
  plan_auto: "切换自动模式",
  reject: "拒绝",
};

// A failed transport can still have an idempotent command receipt.
async function sendFeedbackReply(api, taskId, assignmentId, requestId, kind, { key, body, headers }) {
  const received = receipt => receipt?.taskId === taskId && receipt.assignmentId === assignmentId && receipt.requestId === requestId;
  try {
    const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/${kind}/${encodeURIComponent(requestId)}`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    return { phase: received(receipt) ? "accepted" : "unknown" };
  } catch (error) {
    if (error.status === 409 || error.status === 410) return { phase: "ended" };
    if (error.status === 429) return { phase: "unknown" };
    if (error.status >= 400 && error.status < 500) return { phase: "rejected", error };
    try {
      const receipt = await api(`/api/commands/${encodeURIComponent(key)}`, { headers, signal: AbortSignal.timeout(5000) });
      return { phase: received(receipt) ? "accepted" : "unknown" };
    } catch {
      return { phase: "unknown" };
    }
  }
}

function ApprovalRequest({ store, approval, feedback, api, assignmentId, allowed, publicHref, onUpdate }) {
  const operation = useOperation(store, feedbackOperation(feedback, "approval", approval), { phase: "ready" });
  const { phase } = operation.value;
  const expired = useRequestExpiry(feedback, approval, operation.expire);
  const remaining = Date.parse(approval.expiresAt) - Date.parse(feedback.serverTime);
  const canAnswer = allowed && !expired && operation.allowed();
  const options = Array.isArray(approval.options) && approval.options.length > 0 ? approval.options : null;

  async function answer(payload) {
    const current = operation.get();
    if (!allowed || !operation.allowed() || !["ready", "unknown"].includes(current.phase)) return;
    const attempt = current.attempt ?? (payload && { key: crypto.randomUUID(), body: payload, headers: store.operationHeaders() });
    if (!attempt || !operation.update({ phase: "sending", attempt })) return;
    await sendFeedbackReply(api, feedback.taskId, assignmentId, approval.requestId, "approvals", attempt).then(result => {
      operation.update({ phase: result.phase, attempt: result.phase === "unknown" ? attempt : undefined }, attempt);
    }).finally(onUpdate);
  }

  const heading = approval.kind === "plan" ? "计划审批" : "等待审批";
  return <section className="notice" aria-label={heading} id={`approval-${assignmentId}-${approval.requestId}`} tabIndex={-1}>
    <strong>{approval.childKey ? `子 Agent · ${approval.childTitle ?? approval.childKey} · ` : ""}{heading}{approval.title ? ` · ${approval.title}` : ""}</strong>
    {approval.plan && <pre className="message-live-text">{approval.plan}</pre>}
    {approval.detail && <pre className="message-live-text">{approval.detail}</pre>}
    {approval.command && <pre className="message-live-text">{approval.command}</pre>}
    {approval.cwd && <p>工作目录 <code>{approval.cwd}</code></p>}
    {Array.isArray(approval.locations) && approval.locations.length > 0 && <div className="approval-locations">
      <p>涉及路径</p>
      <ul>{approval.locations.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    </div>}
    {(feedback.stale || feedback.stopRequested) && <p role="status">审批状态待确认。</p>}
    <p>截止 <time dateTime={approval.expiresAt}>{new Date(approval.expiresAt).toLocaleTimeString()}</time></p>
    {expired ? <p role="status">审批等待已到期。</p> : phase === "accepted" ? <p role="status">工作机已受理决定。</p>
      : phase === "ended" ? <p role="status">审批已经结束。</p>
      : phase === "unknown" ? <>
        <p role="status">无法确认审批是否已受理。</p>
        <button type="button" className="quiet" disabled={!canAnswer} onClick={() => void answer()}>
          重试原审批决定
        </button>
      </>
      : phase === "sending" ? <p role="status">正在确认审批决定…</p>
      : phase === "rejected" ? <p role="status">审批请求未受理，请核对入口权限或所选选项。</p>
      : allowed ? <div className="actions">
        {options ? <>
          {options.map(option => <button key={option.optionId} type="button" disabled={phase !== "ready" || !canAnswer}
            onClick={() => void answer({ decision: "select", optionId: option.optionId })}>
            {option.name}{approvalScopeLabels[option.scope] ? `（${approvalScopeLabels[option.scope]}）` : ""}
          </button>)}
          <button type="button" className="quiet" disabled={phase !== "ready" || !canAnswer}
            onClick={() => void answer({ decision: "cancel" })}>取消请求</button>
        </> : <>
          <button type="button" disabled={phase !== "ready" || !canAnswer}
            onClick={() => void answer({ decision: "allow" })}>仅本次允许</button>
          <button type="button" disabled={phase !== "ready" || !canAnswer}
            onClick={() => void answer({ decision: "cancel" })}>取消请求</button>
        </>}
      </div> : publicHref && !feedback.stale && !feedback.stopRequested && remaining > 0 &&
        <a href={publicHref} target="_blank" rel="noopener noreferrer">处理审批</a>}
  </section>;
}

export function DispatchApproval({ store, taskId, assignmentId, running, requested, api, allowed, localUnlock, publicHref,
  onUpdate, onReady, workstation, workstationUuid, selectableWorkstations }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const container = useRef(null);
  const [, wake] = useState(0);
  const allApprovals = running && feedback && store.approvalDetailsVisible() && (allowed || publicHref) ? feedbackRequests(feedback, "approval") : [];
  const approvals = requested ? allApprovals.filter(item => item.requestId === requested) : allApprovals;
  const pending = running && feedback && !allApprovals.length && feedback.approvalPending;
  const deadline = pending ? operationDeadline(feedback, pending) : undefined;
  useEffect(() => {
    if (deadline === undefined || deadline <= performance.now()) return;
    const timeout = setTimeout(() => { wake(value => value + 1); onUpdate?.(); }, Math.max(1, deadline - performance.now() + 1));
    return () => clearTimeout(timeout);
  }, [deadline, onUpdate]);
  const unavailable = requested && running && feedback && !feedback.stale &&
    !approvals.some(item => item.requestId === requested) && !allowed && pending;
  const ended = requested && !unavailable && (!running || feedback && !feedback.stale &&
    !approvals.some(item => item.requestId === requested));
  const rendered = Boolean(ended || unavailable || approvals.length || pending);
  useEffect(() => {
    if (requested && rendered) {
      const target = document.getElementById(`approval-${assignmentId}-${requested}`);
      onReady?.(target ?? container.current, requested);
    }
  }, [requested, rendered, onReady, assignmentId]);
  if (!rendered) return null;
  return <div className="dispatch-approvals" id={`approvals-${assignmentId}`} ref={container} tabIndex={-1}>
    {ended && <p className="notice" role="status">链接中的审批请求已结束。</p>}
    {unavailable && <p className="notice" role="status">{localUnlock ? "请先授权此页面或在已认证远程工作台核对原审批请求。" : "请在已认证远程工作台核对原审批请求。"}</p>}
    {pending && <section className="notice" aria-label="审批摘要">
      <strong>{pending.count} 项待审批</strong>
      <p>最近截止 <time dateTime={pending.expiresAt}>{new Date(pending.expiresAt).toLocaleTimeString()}</time></p>
      {feedback.stale || feedback.stopRequested || deadline <= performance.now() ? <p role="status">审批状态待确认，请刷新。</p>
        : workstation && <ApprovalEntry localUnlock={localUnlock} pending={{ ...pending, assignmentId, deadline }} allowed={false}
          lookups={store.approvalLookups} requested={requested}
          {...{ workstation, workstationUuid, taskId, selectableWorkstations }} />}
    </section>}
    {approvals.map(approval => <ApprovalRequest key={approval.requestId} {...{ store, approval, feedback, api, assignmentId, allowed, onUpdate }}
      publicHref={publicHref?.(approval.requestId)} />)}
  </div>;
}

function initialElicitationValues(fields) {
  const values = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) values[field.name] = field.defaultValue;
    else if (field.type === "boolean") values[field.name] = false;
    else if (field.type === "array") values[field.name] = [];
    else values[field.name] = "";
  }
  return values;
}

function ElicitationRequest({ store, elicitation, feedback, api, assignmentId, onUpdate }) {
  const operation = useOperation(store, feedbackOperation(feedback, "elicitation", elicitation),
    { phase: "ready", values: initialElicitationValues(elicitation.fields), errorText: "" });
  const { phase, values, errorText } = operation.value;
  const setValues = update => operation.update(previous => ({ values: update(previous.values) }));
  const setErrorText = errorText => operation.update({ errorText });
  const expired = useRequestExpiry(feedback, elicitation, operation.expire);
  const canAnswer = !expired && operation.allowed();

  function buildContent() {
    const content = {};
    for (const field of elicitation.fields) {
      const raw = values[field.name];
      if (field.type === "number" || field.type === "integer") {
        if (raw === "" || raw === undefined) continue;
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || (field.type === "integer" && !Number.isInteger(parsed))) {
          setErrorText(`请填写有效的数值：${field.title ?? field.name}`);
          return null;
        }
        content[field.name] = parsed;
      } else if (field.type === "boolean") {
        content[field.name] = Boolean(raw);
      } else if (field.type === "array") {
        const list = Array.isArray(raw) ? raw : [];
        if (list.length > 0 || field.required) content[field.name] = list;
      } else {
        const text = typeof raw === "string" ? raw : "";
        if (text !== "" || field.required) content[field.name] = text;
      }
    }
    return content;
  }

  async function submitAction(action) {
    const current = operation.get();
    if (!operation.allowed() || !["ready", "unknown"].includes(current.phase)) return;
    setErrorText("");
    let attempt = current.attempt;
    if (!attempt && action) {
      const content = action === "accept" ? buildContent() : undefined;
      if (action === "accept" && !content) return;
      attempt = { key: crypto.randomUUID(), body: action === "accept" ? { action, content } : { action }, headers: store.operationHeaders() };
    }
    if (!attempt || !operation.update({ phase: "sending", attempt })) return;
    await sendFeedbackReply(api, feedback.taskId, assignmentId, elicitation.requestId, "elicitations", attempt).then(result => {
      if (result.phase === "rejected") {
        operation.update({ attempt: undefined, errorText: result.error.message || "表单校验未通过", phase: "ready" }, attempt);
      } else {
        operation.update({ phase: result.phase, attempt: result.phase === "unknown" ? attempt : undefined,
          values: result.phase === "unknown" ? current.values : {} }, attempt);
      }
    }).finally(onUpdate);
  }

  return <section className="notice" aria-label="等待表单回复" id={`elicitation-${assignmentId}-${elicitation.requestId}`} tabIndex={-1}>
    <strong>{elicitation.title ? `工具提问 · ${elicitation.title}` : "工具提问"}</strong>
    {elicitation.childKey && <strong>子 Agent · {elicitation.childTitle ?? elicitation.childKey}</strong>}
    <p>{elicitation.message}</p>
    {elicitation.description && <p className="muted">{elicitation.description}</p>}
    {(feedback.stale || feedback.stopRequested) && <p role="status">提问状态待确认。</p>}
    {expired ? <p role="status">提问等待已到期。</p> : phase === "accepted" ? <p role="status">工作机已受理回复。</p>
      : phase === "ended" ? <p role="status">提问已经结束。</p>
      : phase === "unknown" ? <>
        <p role="status">无法确认回复是否已受理。</p>
        <button type="button" className="quiet" disabled={!canAnswer} onClick={() => void submitAction()}>
          重试原回复
        </button>
      </>
      : <form onSubmit={event => { event.preventDefault(); void submitAction("accept"); }}>
        {elicitation.fields.map(field => {
          const label = `${field.title ?? field.name}${field.required ? " *" : ""}`;
          if (field.type === "boolean") {
            return <label key={field.name} className="elicitation-field">
              <input type="checkbox" checked={Boolean(values[field.name])} disabled={!canAnswer || phase !== "ready"}
                onChange={event => setValues(prev => ({ ...prev, [field.name]: event.target.checked }))} />
              <span style={{ whiteSpace: "pre-wrap" }}>{label}</span>
              {field.description && <small className="muted" style={{ whiteSpace: "pre-wrap" }}>{field.description}</small>}
            </label>;
          }
          if (field.type === "array" && field.options) {
            const selected = Array.isArray(values[field.name]) ? values[field.name] : [];
            return <fieldset key={field.name} className="elicitation-field">
              <legend style={{ whiteSpace: "pre-wrap" }}>{label}</legend>
              {field.description && <p className="muted" style={{ whiteSpace: "pre-wrap" }}>{field.description}</p>}
              {field.options.map(option => <label key={option.value}>
                <input type="checkbox" checked={selected.includes(option.value)} disabled={!canAnswer || phase !== "ready"}
                  onChange={event => setValues(prev => {
                    const current = Array.isArray(prev[field.name]) ? prev[field.name] : [];
                    const next = event.target.checked
                      ? [...new Set([...current, option.value])]
                      : current.filter(item => item !== option.value);
                    return { ...prev, [field.name]: next };
                  })} />
                <span style={{ whiteSpace: "pre-wrap" }}>
                  {option.label}{option.description ? ` — ${option.description}` : ""}
                </span>
              </label>)}
            </fieldset>;
          }
          if (field.type === "string" && field.options) {
            const selectedOption = field.options.find(option => option.value === String(values[field.name] ?? ""));
            return <label key={field.name} className="elicitation-field">
              <span style={{ whiteSpace: "pre-wrap" }}>{label}</span>
              <select value={String(values[field.name] ?? "")} required={field.required} disabled={!canAnswer || phase !== "ready"}
                onChange={event => setValues(prev => ({ ...prev, [field.name]: event.target.value }))}>
                <option value="">请选择</option>
                {field.options.map(option => <option key={option.value} value={option.value}>
                  {option.label}{option.description ? ` — ${option.description}` : ""}
                </option>)}
              </select>
              {selectedOption?.description && <small className="muted" style={{ whiteSpace: "pre-wrap" }}>{selectedOption.description}</small>}
              {field.description && <small className="muted" style={{ whiteSpace: "pre-wrap" }}>{field.description}</small>}
            </label>;
          }
          return <label key={field.name} className="elicitation-field">
            <span style={{ whiteSpace: "pre-wrap" }}>{label}</span>
            <input type={field.type === "number" || field.type === "integer" ? "number" : "text"}
              step={field.type === "integer" ? "1" : "any"}
              required={field.required} disabled={!canAnswer || phase !== "ready"}
              value={String(values[field.name] ?? "")}
              onChange={event => setValues(prev => ({ ...prev, [field.name]: event.target.value }))} />
            {field.description && <small className="muted" style={{ whiteSpace: "pre-wrap" }}>{field.description}</small>}
          </label>;
        })}
        {errorText && <p role="alert" className="muted">{errorText}</p>}
        <div className="actions">
          <button type="submit" disabled={!canAnswer || phase !== "ready"}>提交回复</button>
          <button type="button" className="quiet" disabled={!canAnswer || phase !== "ready"}
            onClick={() => void submitAction("decline")}>拒绝</button>
          <button type="button" className="quiet" disabled={!canAnswer || phase !== "ready"}
            onClick={() => void submitAction("cancel")}>取消</button>
        </div>
      </form>}
  </section>;
}

function useChildren(store, taskId, assignmentId, running, history) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  return { feedback, all: running ? feedback?.subagents ?? history ?? [] : history ?? [] };
}

export function SubagentTree({ store, taskId, assignmentId, running, history, api, workstationUuid, onUpdate }) {
  const { feedback, all } = useChildren(store, taskId, assignmentId, running, history);
  const children = all.filter(child => !isFollowup(child));
  if (!children.length) return null;
  const active = children.filter(child => ["running", "requires_action"].includes(child.state)).length;
  return <details className="handoff-history">
    <summary>子 Agent · {active}/{children.length} 活跃</summary>
    {children.filter(child => !child.parentKey || !children.some(parent => parent.childKey === child.parentKey)).map(child =>
      <SubagentBranch key={child.childKey} {...{ store, taskId, child, children, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />)}
  </details>;
}

// The root session's own turns after delivery, then how its background work ended.
// The report after background work, such as test results, is what the operator waits for:
// it reads like the answer body, unfolded and typeset.
export function FollowupWork({ store, taskId, assignmentId, running, history, background, api, workstationUuid, onUpdate }) {
  const { feedback, all } = useChildren(store, taskId, assignmentId, running, history);
  // A tool may flip the root state without writing anything. Hide such a finished, empty turn.
  const followups = all.filter(child => isFollowup(child) &&
    (child.text || child.activities?.length || child.truncated || ["running", "requires_action"].includes(child.state)));
  const outcome = backgroundOutcomeText(background);
  if (!followups.length && !outcome) return null;
  return <>
    {followups.map(child => <SubagentBranch key={child.childKey} followup
      {...{ store, taskId, child, children: all, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />)}
    {outcome && <p className="muted" role="status">{outcome}</p>}
  </>;
}

function controlRejected(error) {
  return error.fromApi && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
}

function SubagentBranch({ store, taskId, child, children, running, assignmentId, feedback, api, workstationUuid, onUpdate, followup = false }) {
  const operation = useOperation(store, { taskId, assignmentId, kind: "cancel", childKey: child.childKey, generation: child.generation });
  const { attempt: pending, message } = operation.value;
  const labels = { running: "运行中", requires_action: "等待操作", idle: "已结束", unknown: "状态未知", disconnected: "已断开", cancelled: "已取消", completed: "已完成", failed: "失败" };
  const active = ["running", "requires_action"].includes(child.state);
  async function cancel() {
    if (operation.get().attempt || !operation.allowed() || !workstationUuid) return;
    const attempt = crypto.randomUUID();
    if (!operation.update({ attempt, phase: "sending", message: undefined })) return;
    await api(`/api/assignments/${encodeURIComponent(assignmentId)}/subagents/${encodeURIComponent(child.childKey)}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": attempt,
          ...(workstationUuid ? { "X-Windrose-Expected-Workstation": workstationUuid } : {}) },
        body: JSON.stringify({ generation: child.generation }),
      }).then(() => operation.update({ message: "停止请求已受理，等待子 Agent 确认。", phase: "accepted" }, attempt),
        error => {
          const rejected = controlRejected(error);
          operation.update({ message: rejected ? error.message || "停止请求未受理。" : "停止结果未确认。",
            phase: rejected ? "rejected" : "unknown", attempt: rejected ? undefined : attempt }, attempt);
        }).finally(() => onUpdate?.());
  }
  return <section className={followup ? "subagent-branch followup-work" : "subagent-branch"}
    id={`subagent-${assignmentId}-${child.childKey}`} tabIndex={-1}>
    <strong>{child.title || (followup ? "父会话后续工作" : "子 Agent")}</strong> <span className="muted">{labels[child.state] ?? child.state}{child.stopReason ? ` · ${child.stopReason}` : ""}</span>
    {child.description && <p>{child.description}</p>}
    {child.text && (followup
      ? <MarkdownMessage partId={`followup-${child.childKey}`} text={child.text} streaming={active && running} />
      : <pre className="handoff-text">{child.text}</pre>)}
    {child.truncated && <p className="muted" role="status">部分正文或工具活动已省略。</p>}
    {child.activities?.length === 1 && <div data-activity-id={child.activities[0].id ?? `subagent:${child.childKey}:0`}>
      <ToolActivity activity={child.activities[0]} />
    </div>}
    {child.activities?.length > 1 && <ActivityGroup
      key={child.activities[0].id ?? `subagent:${child.childKey}:0`}
      groupId={child.activities[0].id ?? `subagent:${child.childKey}:0`}
      items={child.activities}
      latestActivity={child.activities[child.activities.length - 1]}
    />}
    {active && running && child.cancelSupported && <button type="button" className="quiet" disabled={!operation.allowed() || child.cancelling || child.cancelUnconfirmed || Boolean(pending)} onClick={cancel}>停止此子 Agent 的当前工作</button>}
    {child.cancelUnconfirmed ? <p role="status">停止结果未确认。</p> : child.cancelling ? <p role="status">正在停止…</p> : message && active ? <p role="status">{message}</p> : null}
    <ParentNotification key={child.generation} {...{ store, taskId, child, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />
    {children.filter(item => item.parentKey === child.childKey).map(item =>
      <SubagentBranch key={item.childKey} child={item} {...{ store, taskId, children, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />)}
  </section>;
}

const parentNotificationMessages = {
  sending: "正在通知父会话…",
  injected: "通知已送达父会话，等待父 Agent 继续执行。",
  failed: "通知父会话失败。",
  unknown: "通知结果未知，请先观察父会话输出。",
  unavailable: "当前父会话无法接收通知。",
};

function ParentNotification({ store, taskId, child, running, assignmentId, feedback, api, workstationUuid, onUpdate }) {
  const info = { taskId, assignmentId, kind: "notify", childKey: child.childKey, generation: child.generation };
  const operation = useOperation(store, info);
  const busy = useSyncExternalStore(store.subscribeControl, () => store.controlBusy(info));
  const attempt = operation.value;
  const server = child.parentNotification;
  const refreshed = attempt.revision === undefined || feedback?.revision > attempt.revision;
  const outcome = server === "injected" ? server :
    ["sending", "injected", "unknown"].includes(attempt?.outcome) ? attempt.outcome
      : refreshed && server ? server : attempt?.outcome ?? server;
  const cancelled = child.state === "idle" && child.stopReason === "cancelled";
  const available = Boolean(running && feedback?.subagents?.includes(child) && !feedback?.parentDelivered &&
    cancelled && child.canNotifyParent && workstationUuid && !["injected", "unknown"].includes(outcome));
  const canSend = available && !busy && operation.allowed() && outcome !== "sending" &&
    refreshed;

  async function notify() {
    const prior = operation.get();
    if (!canSend || !operation.allowed() || ["sending", "unknown", "injected"].includes(prior.outcome)) return;
    const currentFeedback = () => store.getSnapshot().get(assignmentId);
    const previousNotification = () => prior.outcome ??
      currentFeedback()?.subagents?.find(item => item.childKey === child.childKey &&
        item.generation === child.generation)?.parentNotification ?? null;
    let revision = currentFeedback()?.revision;
    const key = crypto.randomUUID();
    if (!operation.update({ attempt: key, revision, outcome: "sending", previousNotification: previousNotification(),
      notificationFingerprint: undefined, message: undefined })) return;
    let fingerprint;
    try { fingerprint = await parentNotificationFingerprint(key); } catch { /* Older environments can still use direct replies. */ }
    if (!operation.allowed()) {
      operation.update({ outcome: undefined, attempt: undefined }, key);
      return;
    }
    revision = currentFeedback()?.revision;
    if (!operation.update({ notificationFingerprint: fingerprint, revision, previousNotification: previousNotification() }, key)) return;
    await api(`/api/assignments/${encodeURIComponent(assignmentId)}/subagents/${encodeURIComponent(child.childKey)}/notify-parent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key,
        "X-Windrose-Expected-Workstation": workstationUuid },
      body: JSON.stringify({ generation: child.generation }),
      signal: AbortSignal.timeout(20_000),
    }).then(result => {
      const outcome = ["injected", "failed", "unknown", "unavailable"].includes(result?.outcome)
        ? result.outcome : "unknown";
      operation.update({ revision, outcome, message: result?.message }, key);
    }, error => {
      const outcome = controlRejected(error) ? "unavailable" : "unknown";
      operation.update({ revision, outcome, message: outcome === "unavailable" ? error.message : undefined }, key);
    }).finally(() => onUpdate?.());
  }

  if (!available && !parentNotificationMessages[outcome]) return null;
  return <>
    {available && <p className="muted">父会话可能仍在等待已取消的子任务。通知后，父 Agent 可以继续处理其余工作。</p>}
    {available && <button type="button" className="quiet" disabled={!canSend} onClick={() => void notify()}>通知父会话</button>}
    {parentNotificationMessages[outcome] && <p role={["failed", "unknown", "unavailable"].includes(outcome) ? "alert" : "status"}>
      {outcome === "injected" && !running ? "通知已送达父会话。" : parentNotificationMessages[outcome]}
      {attempt?.outcome === outcome && attempt.message ? ` ${attempt.message}` : ""}
    </p>}
  </>;
}

export function DispatchElicitation({ store, taskId, assignmentId, running, api, onUpdate }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const requests = running && feedback ? feedbackRequests(feedback, "elicitation") : [];
  return requests.map(elicitation => <ElicitationRequest key={elicitation.requestId} {...{ store, elicitation, feedback, api, assignmentId, onUpdate }} />);

}

// Why a running turn that takes supplements cannot take one right now.
export function steerPause(feedback, steer) {
  if (steer.sending) return "正在确认上一条补充";
  if (steer.operation.value.unknown) return "上一条补充结果未知，请先查看会话";
  if (!feedback || feedback.stale) return "实时连接已中断，暂不能补充";
  if (feedback.stopRequested) return "本轮正在停止，不能补充";
  if (steer.peerBusy) return "正在通知父会话，暂不能补充";
  if (feedbackRequests(feedback, "approval").length || feedback.approvalPending) return "等待审批，暂不能补充";
  if (feedbackRequests(feedback, "elicitation").length) return "等待回答提问，暂不能补充";
  return "当前暂不能补充";
}

const appendOutcomes = {
  accepted: { tone: "status", message: "已加入会话，可能在下一轮处理。" },
  rejected: { tone: "alert", message: "补充指令未插入，可以重新提交。" },
  unknown: { tone: "alert", message: "补充结果未知，请先查看会话。" },
};

function appendReceiptOutcome(result, taskId, assignmentId) {
  if (result?.taskId === taskId && result.assignmentId === assignmentId &&
      (result.outcome === "pending" || Object.hasOwn(appendOutcomes, result.outcome))) return result.outcome;
}

// Requests stay outside the hooks: the React compiler skips functions with branches inside try/catch.
async function postSteer(api, headers, taskId, assignmentId, instruction, key) {
  try {
    const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/steer`, {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify({ instruction }), signal: AbortSignal.timeout(20000),
    });
    return { outcome: appendReceiptOutcome(receipt, taskId, assignmentId), message: receipt?.message };
  } catch (error) {
    return controlRejected(error) ? { outcome: "rejected", message: error.message } : {};
  }
}

async function readSteerReceipt(api, headers, taskId, assignmentId, key, signal) {
  try {
    const receipt = await api(`/api/commands/${encodeURIComponent(key)}`, {
      headers, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    return { outcome: appendReceiptOutcome(receipt, taskId, assignmentId), message: receipt?.message };
  } catch {
    return {};
  }
}

// Everything that can open or close the steer entry of one turn.
function subscribeSteerAllowed(store, assignmentId, listener) {
  const unsubscribe = [store.subscribe(assignmentId, listener), store.subscribeOperationScope(listener), store.subscribeControl(listener)];
  return () => { for (const stop of unsubscribe) stop(); };
}

// The composer sends a steer and the turn card follows its receipt; both share this one operation.
export function useSteer(store, taskId, assignmentId, api, onUpdate) {
  const info = { taskId, assignmentId, kind: "steer" };
  const operation = useOperation(store, info, { text: "", phase: "ready", statusMessage: "", statusTone: "status" });
  const peerBusy = useSyncExternalStore(store.subscribeControl, () => store.controlBusy(info));
  // Read through a subscription: a plain call during render would be cached by the compiler.
  const permitted = useSyncExternalStore(listener => subscribeSteerAllowed(store, assignmentId, listener),
    () => Boolean(store.operationAllowed(info)));
  const { phase, unknown } = operation.value;

  function finish(key, outcome, message) {
    const { tone, message: defaultMessage } = appendOutcomes[outcome];
    if (operation.update({ phase: "ready", attempt: undefined, unknown: outcome === "unknown", rejected: outcome === "rejected",
      ...(outcome === "accepted" ? { text: "" } : {}), storageUnavailable: false,
      statusTone: tone, statusMessage: message || defaultMessage }, key)) {
      store.forgetAppendReceipt(info, key);
      onUpdate?.();
    }
  }

  // Returns whether the instruction was taken over; its outcome arrives through the operation.
  function send(instruction, draftKey) {
    const current = operation.get();
    if (!instruction || current.attempt || current.unknown || !operation.allowed()) return false;
    const key = crypto.randomUUID();
    if (!operation.update({ text: instruction, draftKey, attempt: key, phase: "sending", rejected: false, statusMessage: "", statusTone: "status" })) return false;
    if (!store.saveAppendReceipt(info, key)) operation.update({ storageUnavailable: true }, key);
    void post(instruction, key);
    return true;
  }

  async function post(instruction, key) {
    const { outcome, message } = await postSteer(api, store.operationHeaders(), taskId, assignmentId, instruction, key);
    if (outcome && outcome !== "pending") finish(key, outcome, message);
    else operation.update({ phase: "checking", unknown: outcome === undefined }, key);
  }

  const sending = phase === "sending" || phase === "checking";
  return { operation, finish, send, sending, peerBusy, allowed: !sending && !unknown && permitted };
}

export function DispatchSteer({ store, taskId, assignmentId, settled, api, onUpdate }) {
  const { operation, finish, sending } = useSteer(store, taskId, assignmentId, api, onUpdate);
  const { text, phase, attempt, statusMessage, statusTone = "status", unknown, storageUnavailable } = operation.value;
  const checking = phase === "checking";
  const active = useSyncExternalStore(store.subscribeOperationScope, store.operationsActive);

  const checkReceipt = useEffectEvent(async (key, signal) => {
    const { outcome, message } = await readSteerReceipt(api, store.operationHeaders(), taskId, assignmentId, key, signal);
    if (signal.aborted) return;
    if (outcome === "pending" && !settled) {
      if (operation.get().unknown) operation.update({ unknown: false }, key);
    } else if (outcome && outcome !== "pending") finish(key, outcome, message);
    else if (settled) finish(key, "unknown");
    else operation.update({ unknown: true }, key);
  });

  useEffect(() => {
    if (!active || !checking || !attempt) return;
    const controller = new AbortController();
    let timer;
    async function poll() {
      await checkReceipt(attempt, controller.signal);
      if (!controller.signal.aborted && !settled) timer = setTimeout(poll, 1500);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, attempt, checking, settled, operation.key]);

  const status = sending ? "正在确认补充结果…" : statusMessage;
  if (!status && !text) return null;
  return <div className="dispatch-steer" aria-label="补充结果" role="group" id={`feedback-check-${assignmentId}`} tabIndex={-1}>
    {text && <p className="dispatch-steer-text">{text}</p>}
    {status && <p className="muted" role={sending ? "status" : statusTone}>{status}</p>}
    {storageUnavailable && sending && <p className="muted">刷新后无法继续查询本次回执。</p>}
    {unknown && settled && !sending && <button type="button" className="quiet"
      onClick={() => operation.update({ unknown: false, text: "", statusMessage: "" })}>结束本次核对</button>}
  </div>;
}

const failureStageLabels = {
  starting: "启动工具", creating_session: "创建会话", resuming_session: "恢复会话",
  configuring_session: "设置会话", running: "执行工具", finishing: "收尾核对",
};

export function DispatchFailureStage({ stage }) {
  return <p className="muted">失败阶段 · {Object.hasOwn(failureStageLabels, stage) ? failureStageLabels[stage] : "未知"}</p>;
}
