import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

const stageLabels = {
  starting: "启动工具",
  creating_session: "准备新会话",
  resuming_session: "恢复会话",
  running: "执行中",
  finishing: "正在收尾",
};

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
    <span className="badge running" role="status">{stageLabels[feedback.stage] ?? "执行中"}</span>
  </span>;
}

export function StopExecution({ store, taskId, assignmentId, disabled, submitting, label = "停止执行", onStop }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const stopping = submitting || feedback?.stopRequested === true;
  return <button type="button" className="quiet" disabled={disabled || stopping} onClick={onStop}>
    {stopping ? "正在停止…" : label}
  </button>;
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

  async function answer(choice) {
    if (!canAnswer || answering.current || !["ready", "unknown"].includes(phase) ||
      navigator.onLine === false || remaining <= performance.now() - feedback.receivedAt) return;
    if (!attempt.current && choice) attempt.current = { key: crypto.randomUUID(), decision: choice };
    if (!attempt.current) return;
    const { key, decision } = attempt.current;
    answering.current = true;
    setPhase("sending");
    const received = receipt => receipt?.assignmentId === assignmentId && receipt.requestId === approval.requestId;
    try {
      const receipt = await api(`/api/assignments/${encodeURIComponent(assignmentId)}/approvals/${encodeURIComponent(approval.requestId)}`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ decision }), signal: AbortSignal.timeout(15000),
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

  return <section className="notice" aria-label="等待审批">
    <strong>等待审批</strong>
    <pre className="message-live-text">{approval.command}</pre>
    <p>工作目录 <code>{approval.cwd}</code></p>
    <p>截止 <time dateTime={approval.expiresAt}>{new Date(approval.expiresAt).toLocaleTimeString()}</time></p>
    {expired ? <p role="status">审批等待已到期。</p> : phase === "accepted" ? <p role="status">工作机已受理决定。</p>
      : phase === "ended" ? <p role="status">审批已经结束。</p>
      : phase === "unknown" ? <>
        <p role="status">无法确认审批是否已受理。</p>
        <button type="button" className="quiet" disabled={!canAnswer} onClick={() => void answer()}>
          重试原审批决定
        </button>
      </>
      : phase === "rejected" ? <p role="status">审批请求未受理，请核对入口权限。</p>
      : allowed ? <div className="actions">
        <button type="button" disabled={phase !== "ready" || !canAnswer}
          onClick={() => void answer("allow")}>仅本次允许</button>
        <button type="button" disabled={phase !== "ready" || !canAnswer}
          onClick={() => void answer("cancel")}>取消请求</button>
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

const failureStageLabels = {
  starting: "启动工具", creating_session: "创建会话", resuming_session: "恢复会话",
  configuring_session: "设置会话", running: "执行工具", finishing: "收尾核对",
};

export function DispatchFailureStage({ stage }) {
  return <p className="muted">失败阶段 · {Object.hasOwn(failureStageLabels, stage) ? failureStageLabels[stage] : "未知"}</p>;
}
