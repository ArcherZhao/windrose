import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { dispatchStageLabel } from "./dispatch-feedback-state.js";

export function createDispatchFeedback() {
  let snapshot = new Map();
  const listeners = new Map();

  function notify(ids) {
    for (const id of ids) for (const listener of listeners.get(id) ?? []) listener();
  }

  return {
    getSnapshot: () => snapshot,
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
        for (const [id, entry] of next) {
          const previous = snapshot.get(id);
          if (previous === entry || (previous?.revision ?? -1) > entry.revision) continue;
          snapshot.set(id, entry);
          changed.push(id);
        }
        notify(changed);
      } else {
        const changed = new Set([...snapshot.keys(), ...next.keys()]);
        snapshot = new Map(next);
        notify(changed);
      }
    },
  };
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
  const stopping = submitting || feedback?.stopRequested === true;
  return <button type="button" className="quiet" disabled={disabled || stopping} onClick={onStop}>
    {stopping ? "正在停止…" : label}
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
    const received = receipt => receipt?.assignmentId === assignmentId && receipt.requestId === approval.requestId;
    try {
      const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/approvals/${encodeURIComponent(approval.requestId)}`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
      setPhase(received(receipt) ? "accepted" : "unknown");
    } catch (error) {
      if (error.status === 409 || error.status === 410) setPhase("ended");
      else if (error.status === 429) setPhase("unknown");
      else if (error.status >= 400 && error.status < 500) setPhase("rejected");
      else {
        try {
          const receipt = await api(`/api/commands/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(5000) });
          setPhase(received(receipt) ? "accepted" : "unknown");
        } catch {
          setPhase("unknown");
        }
      }
    } finally {
      answering.current = false;
      onUpdate();
    }
  }

  const heading = approval.kind === "plan" ? "计划审批" : "等待审批";
  return <section className="notice" aria-label={heading}>
    <strong>{heading}{approval.title ? ` · ${approval.title}` : ""}</strong>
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
      </div> : publicHref && <a href={publicHref}>前往已认证入口处理</a>}
  </section>;
}

export function DispatchApproval({ store, taskId, assignmentId, running, requested, api, allowed, publicHref, onUpdate }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const approval = running && !feedback?.stopRequested ? feedback?.approval : null;
  if (requested && (!running || feedback && !feedback.stale && approval?.requestId !== requested)) {
    return <p className="notice" role="status">链接中的审批请求已结束。</p>;
  }
  if (!approval) return null;
  return <ApprovalRequest key={approval.requestId} {...{ approval, feedback, api, assignmentId, allowed, onUpdate }}
    publicHref={publicHref?.(approval.requestId)} />;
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
    const received = receipt => receipt?.assignmentId === assignmentId && receipt.requestId === elicitation.requestId;
    try {
      const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/elicitations/${encodeURIComponent(elicitation.requestId)}`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
      setPhase(received(receipt) ? "accepted" : "unknown");
    } catch (error) {
      if (error.status === 409 || error.status === 410) setPhase("ended");
      else if (error.status === 429) setPhase("unknown");
      else if (error.status >= 400 && error.status < 500) {
        attempt.current = null;
        setErrorText(error.message || "表单校验未通过");
        setPhase("ready");
      } else {
        try {
          const receipt = await api(`/api/commands/${encodeURIComponent(key)}`, { signal: AbortSignal.timeout(5000) });
          setPhase(received(receipt) ? "accepted" : "unknown");
        } catch {
          setPhase("unknown");
        }
      }
    } finally {
      answering.current = false;
      onUpdate();
    }
  }

  return <section className="notice" aria-label="等待表单回复">
    <strong>{elicitation.title ? `工具提问 · ${elicitation.title}` : "工具提问"}</strong>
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

export function DispatchElicitation({ store, taskId, assignmentId, running, api, onUpdate }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const elicitation = running && !feedback?.stopRequested ? feedback?.elicitation : null;
  if (!elicitation) return null;
  return <ElicitationRequest key={elicitation.requestId} {...{ elicitation, feedback, api, assignmentId, onUpdate }} />;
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
    try {
      const result = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/steer`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({ instruction }),
        signal: AbortSignal.timeout(20000),
      });
      if (result?.outcome === "injected") {
        setText("");
        setStatusTone("status");
        setStatusMessage("已注入当前轮次。");
      } else if (result?.outcome === "queued") {
        setText("");
        setStatusTone("status");
        setStatusMessage("当前轮次暂不能直接注入，已排队等待本轮结束后执行。");
      } else {
        setStatusTone("alert");
        setStatusMessage("纠偏结果未知，已停止自动重发，请先观察当前轮次输出。");
      }
    } catch (error) {
      if (error.errorCode === "STEER_OUTCOME_UNKNOWN" || !error.status || error.status >= 500) {
        setStatusTone("alert");
        setStatusMessage("纠偏结果未知，已停止自动重发，请先观察当前轮次输出。");
      } else {
        setStatusTone("alert");
        setStatusMessage(error.message || "发送中途纠偏失败。");
      }
    } finally {
      setSending(false);
      onUpdate?.();
    }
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
