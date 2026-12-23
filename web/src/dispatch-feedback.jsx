import React, { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";

import { backgroundOutcomeText, dispatchStageLabel, isFollowup, pendingTaskApproval } from "./dispatch-feedback-state.js";
import { resolveApprovalTarget } from "./approval-target.js";

export function createDispatchFeedback() {
  let snapshot = new Map();
  const listeners = new Map();
  const snapshotListeners = new Set();

  function notify(ids) {
    for (const id of ids) for (const listener of listeners.get(id) ?? []) listener();
    for (const listener of snapshotListeners) listener();
  }

  return {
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
        for (const [id, entry] of next) {
          const previous = snapshot.get(id);
          if (previous === entry || (previous?.revision ?? -1) > entry.revision) continue;
          if (updated === snapshot) updated = new Map(snapshot);
          updated.set(id, entry);
          changed.push(id);
        }
        if (!changed.length) return;
        snapshot = updated;
        notify(changed);
      } else {
        const changed = new Set([...snapshot.keys(), ...next.keys()]);
        snapshot = new Map(next);
        notify(changed);
      }
    },
  };
}

function RemoteApprovalLink({ workstation, workstationUuid, taskId, pending, selectableWorkstations }) {
  const [resolution, setResolution] = useState(null);
  const [retry, requestRetry] = useState(0);
  const observedWorkstationUuids = useRef(new Map());
  const resolve = useEffectEvent(signal => resolveApprovalTarget({
    workstation, workstationUuid, taskId, assignmentId: pending.assignmentId,
    requestId: pending.requestId, locator: pending.locator, expiresAt: pending.expiresAt, deadline: pending.deadline,
    selectableWorkstations, observedWorkstationUuids: observedWorkstationUuids.current, signal,
  }));
  useEffect(() => {
    const controller = new AbortController();
    setResolution(null);
    void resolve(controller.signal).then(href => {
      if (!controller.signal.aborted) setResolution({ href });
    }, error => {
      if (!controller.signal.aborted) setResolution({ error: error.message });
    });
    return () => controller.abort();
  }, [retry]);
  if (resolution?.href) return <a className="quiet" href={resolution.href} target="_blank" rel="noopener noreferrer">处理审批</a>;
  if (resolution?.error) return <>
    <span role="status">{resolution.error}</span>
    <button type="button" className="quiet" onClick={() => requestRetry(value => value + 1)}>重试定位审批</button>
  </>;
  return <span role="status">正在定位审批入口…</span>;
}

const localUnlockPath = "/api/local-approval/challenge";

// Grants this page the right to answer tool approvals. The code is shown only in a system dialog
// (or the service terminal), never returned to the page that started the request.
function LocalApprovalUnlock({ api, workstation, onUnlocked }) {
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
  if (state.phase === "allowed") return <span role="status">已授权，正在加载审批…</span>;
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
    <button type="button" className="quiet" onClick={() => void start()}>允许此页面处理审批</button>
  </>;
}

export function TaskApprovalReminder({ store, taskId, assignments, allowed, workstation, workstationUuid, selectableWorkstations, taskHref, onOpen,
  localUnlock, api, onUnlocked }) {
  const feedback = useSyncExternalStore(store.subscribeSnapshot, store.getSnapshot);
  const [, checkExpiry] = useState(0);
  const pending = pendingTaskApproval(feedback, taskId, assignments);
  const deadline = pending?.deadline;
  useEffect(() => {
    if (deadline === undefined) return;
    const timeout = setTimeout(() => checkExpiry(value => value + 1), Math.max(1, deadline - performance.now() + 1));
    return () => clearTimeout(timeout);
  }, [deadline]);
  if (!pending) return null;
  const { count, assignmentId, expiresAt, requestId, locator } = pending;
  const directory = (selectableWorkstations ?? []).map(entry => [
    entry.workstation.homePath, entry.workstation.targetBinding, entry.workstation.shareOrigin, entry.overviewWorkstationUuid,
  ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const targetKey = JSON.stringify([workstation.storageKey(""), workstationUuid, taskId, assignmentId, expiresAt,
    requestId, locator, directory]);
  return <div className="notice task-approval-reminder" aria-label="待审批提醒">
    <div role="status">
      <strong>{count} 项待审批</strong>
      <span> · 最近截止 <time dateTime={expiresAt}>{new Date(expiresAt).toLocaleTimeString()}</time></span>
    </div>
    {allowed && requestId ? <a className="quiet" href={taskHref(assignmentId, requestId)}
      onClick={event => onOpen(event, assignmentId, requestId)}>处理审批</a>
      : localUnlock ? <LocalApprovalUnlock api={api} workstation={workstation} onUnlocked={onUnlocked} />
      : <RemoteApprovalLink key={targetKey} {...{ workstation, workstationUuid, taskId, pending, selectableWorkstations }} />}
  </div>;
}

export function useDispatchFeedback(store, taskId, assignmentId) {
  const subscribe = useCallback(listener => store.subscribe(assignmentId, listener), [store, assignmentId]);
  return useSyncExternalStore(subscribe, () => {
    const feedback = store.getSnapshot().get(assignmentId);
    return feedback?.taskId === taskId ? feedback : null;
  });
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
async function sendFeedbackReply(api, assignmentId, requestId, kind, key, body) {
  const received = receipt => receipt?.assignmentId === assignmentId && receipt.requestId === requestId;
  try {
    const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/${kind}/${encodeURIComponent(requestId)}`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    return { phase: received(receipt) ? "accepted" : "unknown" };
  } catch (error) {
    if (error.status === 409 || error.status === 410) return { phase: "ended" };
    if (error.status === 429) return { phase: "unknown" };
    if (error.status >= 400 && error.status < 500) return { phase: "rejected", error };
    try {
      const receipt = await api(`/api/commands/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(5000) });
      return { phase: received(receipt) ? "accepted" : "unknown" };
    } catch {
      return { phase: "unknown" };
    }
  }
}

function ApprovalRequest({ approval, feedback, api, assignmentId, allowed, publicHref, onUpdate }) {
  const [phase, setPhase] = useState("ready");
  const answering = useRef(false);
  const attempt = useRef(null);
  const [expired, setExpired] = useState(false);
  const remaining = Date.parse(approval.expiresAt) - Date.parse(feedback.serverTime);
  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), Math.max(0, remaining - (performance.now() - feedback.receivedAt)));
    return () => clearTimeout(timeout);
  }, [remaining, feedback.receivedAt]);

  const canAnswer = allowed && !expired && !feedback.stale && !feedback.stopRequested && remaining > 0;
  const options = Array.isArray(approval.options) && approval.options.length > 0 ? approval.options : null;

  async function answer(payload) {
    if (!canAnswer || answering.current || !["ready", "unknown"].includes(phase) ||
      navigator.onLine === false || remaining <= performance.now() - feedback.receivedAt) return;
    if (!attempt.current && payload) attempt.current = { key: crypto.randomUUID(), body: payload };
    if (!attempt.current) return;
    const { key, body } = attempt.current;
    answering.current = true;
    setPhase("sending");
    await sendFeedbackReply(api, assignmentId, approval.requestId, "approvals", key, body).then(result => {
      setPhase(result.phase);
    }).finally(() => {
      answering.current = false;
      onUpdate();
    });
  }

  const heading = approval.kind === "plan" ? "计划审批" : "等待审批";
  return <section className="notice" aria-label={heading}>
    <strong>{approval.childKey ? `子 Agent · ${approval.childTitle ?? approval.childKey} · ` : ""}{heading}{approval.title ? ` · ${approval.title}` : ""}</strong>
    {approval.plan && <pre className="message-live-text">{approval.plan}</pre>}
    {approval.detail && <pre className="message-live-text">{approval.detail}</pre>}
    {approval.command && <pre className="message-live-text">{approval.command}</pre>}
    {approval.cwd && <p>工作目录 <code>{approval.cwd}</code></p>}
    {Array.isArray(approval.locations) && approval.locations.length > 0 && <div className="approval-locations">
      <p>涉及路径</p>
      <ul>{approval.locations.map(path => <li key={path}><code>{path}</code></li>)}</ul>
    </div>}
    <p>截止 <time dateTime={approval.expiresAt}>{new Date(approval.expiresAt).toLocaleTimeString()}</time></p>
    {expired ? <p role="status">审批等待已到期。</p> : phase === "accepted" ? <p role="status">工作机已受理决定。</p>
      : phase === "ended" ? <p role="status">审批已经结束。</p>
      : phase === "unknown" ? <>
        <p role="status">无法确认审批是否已受理。</p>
        <button type="button" className="quiet" disabled={!canAnswer} onClick={() => void answer()}>
          重试原审批决定
        </button>
      </>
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

export function DispatchApproval({ store, taskId, assignmentId, running, requested, api, allowed, publicHref, onUpdate, onReady }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const container = useRef(null);
  const approvals = running && !feedback?.stopRequested && feedback
    ? feedback.approvals ?? (feedback.approval ? [feedback.approval] : []) : [];
  const requests = requested ? approvals.filter(item => item.requestId === requested) : approvals;
  const unavailable = requested && running && feedback && !feedback.stale && !requests.length &&
    !allowed && !publicHref && feedback.approvalPending;
  const ended = requested && !unavailable && (!running || feedback && !feedback.stale && !requests.length);
  const rendered = Boolean(ended || unavailable || requests.length);
  useEffect(() => {
    if (requested && rendered) onReady?.(container.current, requested);
  }, [requested, rendered, onReady]);
  if (!rendered) return null;
  return <div className="dispatch-approvals" id={`approvals-${assignmentId}`} ref={container}>
    {ended && <p className="notice" role="status">链接中的审批请求已结束。</p>}
    {unavailable && <p className="notice" role="status">请在已认证远程工作台核对原审批请求。</p>}
    {requests.map(approval => <ApprovalRequest key={approval.requestId} {...{ approval, feedback, api, assignmentId, allowed, onUpdate }}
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

function ElicitationRequest({ elicitation, feedback, api, assignmentId, onUpdate }) {
  const [values, setValues] = useState(() => initialElicitationValues(elicitation.fields));
  const [phase, setPhase] = useState("ready");
  const [errorText, setErrorText] = useState("");
  const answering = useRef(false);
  const attempt = useRef(null);
  const [expired, setExpired] = useState(false);
  const remaining = Date.parse(elicitation.expiresAt) - Date.parse(feedback.serverTime);
  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), Math.max(0, remaining - (performance.now() - feedback.receivedAt)));
    return () => clearTimeout(timeout);
  }, [remaining, feedback.receivedAt]);

  const canAnswer = !expired && !feedback.stale && !feedback.stopRequested && remaining > 0;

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
    if (!canAnswer || answering.current || !["ready", "unknown"].includes(phase) ||
      navigator.onLine === false || remaining <= performance.now() - feedback.receivedAt) return;
    setErrorText("");
    if (!attempt.current && action) {
      let body;
      if (action === "accept") {
        const content = buildContent();
        if (!content) return;
        body = { action: "accept", content };
      } else {
        body = { action };
      }
      attempt.current = { key: crypto.randomUUID(), body };
    }
    if (!attempt.current) return;
    const { key, body } = attempt.current;
    answering.current = true;
    setPhase("sending");
    await sendFeedbackReply(api, assignmentId, elicitation.requestId, "elicitations", key, body).then(result => {
      if (result.phase === "rejected") {
        attempt.current = null;
        setErrorText(result.error.message || "表单校验未通过");
        setPhase("ready");
      } else setPhase(result.phase);
    }).finally(() => {
      answering.current = false;
      onUpdate();
    });
  }

  return <section className="notice" aria-label="等待表单回复">
    <strong>{elicitation.title ? `工具提问 · ${elicitation.title}` : "工具提问"}</strong>
    {elicitation.childKey && <strong>子 Agent · {elicitation.childTitle ?? elicitation.childKey}</strong>}
    <p>{elicitation.message}</p>
    {elicitation.description && <p className="muted">{elicitation.description}</p>}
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
      <SubagentBranch key={child.childKey} {...{ child, children: all, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />)}
  </details>;
}

// The root session's own turns after delivery, then how its background work ended.
// The report after background work, such as test results, is what the operator waits for, so it starts open.
export function FollowupWork({ store, taskId, assignmentId, running, history, background, api, workstationUuid, onUpdate }) {
  const { feedback, all } = useChildren(store, taskId, assignmentId, running, history);
  // A tool may flip the root state without writing anything. Hide such a finished, empty turn.
  const followups = all.filter(child => isFollowup(child) &&
    (child.text || child.activities?.length || ["running", "requires_action"].includes(child.state)));
  const outcome = backgroundOutcomeText(background);
  if (!followups.length && !outcome) return null;
  return <>
    {followups.map(child => <details className="handoff-history" open key={child.childKey}>
      <summary>{child.title || "父会话后续工作"}</summary>
      <SubagentBranch {...{ child, children: all, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />
    </details>)}
    {outcome && <p className="muted" role="status">{outcome}</p>}
  </>;
}

function SubagentBranch({ child, children, running, assignmentId, feedback, api, workstationUuid, onUpdate }) {
  const [pending, setPending] = useState(null);
  const [message, setMessage] = useState(null);
  const labels = { running: "运行中", requires_action: "等待操作", idle: "已结束", unknown: "状态未知", disconnected: "已断开", cancelled: "已取消", completed: "已完成", failed: "失败" };
  const active = ["running", "requires_action"].includes(child.state);
  async function cancel() {
    if (pending === child.generation) return;
    setPending(child.generation);
    await api(`/api/assignments/${encodeURIComponent(assignmentId)}/subagents/${encodeURIComponent(child.childKey)}/cancel`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(),
          ...(workstationUuid ? { "X-Windrose-Expected-Workstation": workstationUuid } : {}) },
        body: JSON.stringify({ generation: child.generation }),
      }).then(() => setMessage({ generation: child.generation, text: "停止请求已受理，等待子 Agent 确认。" }),
        error => setMessage({ generation: child.generation, text: error.message ?? "停止结果未确认" })).finally(() => onUpdate?.());
  }
  return <section className="subagent-branch">
    <strong>{child.title || "子 Agent"}</strong> <span className="muted">{labels[child.state] ?? child.state}{child.stopReason ? ` · ${child.stopReason}` : ""}</span>
    {child.description && <p>{child.description}</p>}
    {child.text && <pre className="handoff-text">{child.text}</pre>}
    {child.truncated && <p className="muted" role="status">部分正文或工具活动已省略。</p>}
    {child.activities?.map((activity, i) => <p className="muted" key={i}>{activity.title ?? activity.kind} {activity.status}</p>)}
    {active && running && child.cancelSupported && <button type="button" className="quiet" disabled={feedback?.stale || feedback?.stopRequested || child.cancelling || child.cancelUnconfirmed || pending === child.generation} onClick={cancel}>停止此子 Agent 的当前工作</button>}
    {child.cancelUnconfirmed ? <p role="status">停止结果未确认。</p> : child.cancelling ? <p role="status">正在停止…</p> : message?.generation === child.generation && active ? <p role="status">{message.text}</p> : null}
    <ParentNotification key={child.generation} {...{ child, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />
    {children.filter(item => item.parentKey === child.childKey).map(item =>
      <SubagentBranch key={item.childKey} child={item} {...{ children, running, assignmentId, feedback, api, workstationUuid, onUpdate }} />)}
  </section>;
}

const parentNotificationMessages = {
  sending: "正在通知父会话…",
  injected: "通知已送达父会话，等待父 Agent 继续执行。",
  failed: "通知父会话失败。",
  unknown: "通知结果未知，请先观察父会话输出。",
  unavailable: "当前父会话无法接收通知。",
};

function ParentNotification({ child, running, assignmentId, feedback, api, workstationUuid, onUpdate }) {
  const [attempt, setAttempt] = useState(null);
  const inFlight = useRef(false);
  const server = child.parentNotification;
  const refreshed = !attempt || feedback?.revision > attempt.revision;
  const outcome = attempt?.outcome === "sending" || attempt?.outcome === "injected" ? attempt.outcome
    : refreshed && server ? server : attempt?.outcome ?? server;
  const cancelled = child.state === "idle" && child.stopReason === "cancelled";
  const available = Boolean(running && feedback?.subagents?.includes(child) && !feedback?.parentDelivered &&
    cancelled && child.canNotifyParent && workstationUuid && !["injected", "unknown"].includes(outcome));
  const canSend = available && !feedback?.stale && !feedback?.stopRequested && outcome !== "sending" &&
    refreshed;

  async function notify() {
    if (!canSend || inFlight.current) return;
    inFlight.current = true;
    const revision = feedback.revision;
    setAttempt({ revision, outcome: "sending" });
    await api(`/api/assignments/${encodeURIComponent(assignmentId)}/subagents/${encodeURIComponent(child.childKey)}/notify-parent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(),
        "X-Windrose-Expected-Workstation": workstationUuid },
      body: JSON.stringify({ generation: child.generation }),
      signal: AbortSignal.timeout(20_000),
    }).then(result => {
      const outcome = ["injected", "failed", "unknown", "unavailable"].includes(result?.outcome)
        ? result.outcome : "unknown";
      setAttempt({ revision, outcome, message: result?.message });
    }, error => {
      const outcome = error.fromApi && error.status < 500 ? "unavailable" : "unknown";
      setAttempt({ revision, outcome, message: outcome === "unavailable" ? error.message : undefined });
    }).finally(() => {
      inFlight.current = false;
      onUpdate?.();
    });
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
  const requests = running && !feedback?.stopRequested && feedback
    ? feedback.elicitations ?? (feedback.elicitation ? [feedback.elicitation] : []) : [];
  return requests.map(elicitation => <ElicitationRequest key={elicitation.requestId} {...{ elicitation, feedback, api, assignmentId, onUpdate }} />);

}

async function sendSteerCommand(api, assignmentId, instruction) {
  const unknown = "纠偏结果未知，已停止自动重发，请先观察当前轮次输出。";
  try {
    const result = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/steer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ instruction }),
      signal: AbortSignal.timeout(20000),
    });
    if (result?.outcome === "injected") return { accepted: true, tone: "status", message: "已注入当前轮次。" };
    if (result?.outcome === "queued") {
      return { accepted: true, tone: "status", message: "当前轮次暂不能直接注入，已排队等待本轮结束后执行。" };
    }
    return { tone: "alert", message: unknown };
  } catch (error) {
    const uncertain = error.errorCode === "STEER_OUTCOME_UNKNOWN" || !error.status || error.status >= 500;
    return { tone: "alert", message: uncertain ? unknown : error.message || "发送中途纠偏失败。" };
  }
}

export function DispatchSteer({ store, taskId, assignmentId, running, api, onUpdate }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [statusTone, setStatusTone] = useState("status");
  const canSteer = Boolean(running && feedback?.canSteer && !feedback?.stopRequested && !feedback?.stale);
  if (!canSteer && !sending && !statusMessage) return null;

  async function sendSteer(event) {
    event.preventDefault();
    const instruction = text.trim();
    if (!instruction || sending) return;
    setSending(true);
    setStatusMessage("");
    setStatusTone("status");
    await sendSteerCommand(api, assignmentId, instruction).then(({ accepted, message, tone }) => {
      if (accepted) setText("");
      setStatusTone(tone);
      setStatusMessage(message);
    }).finally(() => {
      setSending(false);
      onUpdate?.();
    });
  }

  if (!canSteer) {
    return <div className="dispatch-steer" aria-label="运行中纠偏结果">
      <p className="muted" role={statusTone}>{sending ? "正在确认纠偏结果…" : statusMessage}</p>
    </div>;
  }

  return <form className="dispatch-steer" aria-label="运行中纠偏" onSubmit={event => void sendSteer(event)}>
    <input type="text" value={text} disabled={sending} placeholder="向当前运行轮次发送补充指令…"
      aria-label="中途纠偏内容" onChange={event => setText(event.target.value)} />
    <button type="submit" className="quiet" disabled={sending || !text.trim()}>
      {sending ? "发送中…" : "发送纠偏"}
    </button>
    {statusMessage && <p className="muted" role={statusTone}>{statusMessage}</p>}
  </form>;
}

const failureStageLabels = {
  starting: "启动工具", creating_session: "创建会话", resuming_session: "恢复会话",
  configuring_session: "设置会话", running: "执行工具", finishing: "收尾核对",
};

export function DispatchFailureStage({ stage }) {
  return <p className="muted">失败阶段 · {Object.hasOwn(failureStageLabels, stage) ? failureStageLabels[stage] : "未知"}</p>;
}
