import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { TraceLine } from "./ai-elements.jsx";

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

function useDispatchFeedback(store, taskId, assignmentId) {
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

export function StopExecution({ store, taskId, assignmentId, disabled, submitting, onStop }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const stopping = submitting || feedback?.stopRequested === true;
  return <button type="button" className="quiet" disabled={disabled || stopping} onClick={onStop}>
    {stopping ? "正在停止…" : "停止执行"}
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

const activityKinds = {
  read: "读取", edit: "编辑", delete: "删除", move: "移动", search: "搜索",
  execute: "执行命令", think: "思考", fetch: "获取数据", switch_mode: "切换模式", other: "工具调用",
};
const activityStatuses = {
  pending: "等待", in_progress: "进行中", completed: "已完成", failed: "失败",
};
const activityTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function ToolActivity({ activity, recent = false }) {
  if (!activity || !Object.hasOwn(activityKinds, activity.kind) || !Object.hasOwn(activityStatuses, activity.status)) return null;
  const at = Date.parse(activity.at);
  const status = activity.status === "in_progress" ? "running" : activity.status === "failed" ? "error" : activity.status;
  return <TraceLine className="muted message-trace" role="status" status={status}>{recent ? "最近工具活动 · " : ""}{activityKinds[activity.kind]}{activityStatuses[activity.status]}
    {Number.isFinite(at) && <> · <time dateTime={activity.at}>{activityTime.format(at)}</time></>}
  </TraceLine>;
}

function resultParts(result) {
  if (!result.messageBoundaries?.length) return [{ type: "text", id: "result", text: result.text }];
  return result.messageBoundaries.map(({ id, start, end }) => ({ type: "text", id, text: result.text.slice(start, end) }));
}

function completeParts(parts, result, observedLength) {
  if (!observedLength) return [...parts, ...resultParts(result)];
  if (observedLength === result.text.length) return parts;

  const completed = parts.slice();
  const lastPart = completed.at(-1);
  const boundaries = result.messageBoundaries?.length
    ? result.messageBoundaries : [{ id: "result", start: 0, end: result.text.length }];
  for (const { id, start, end } of boundaries) {
    if (end <= observedLength) continue;
    if (start < observedLength && lastPart.type === "text") {
      completed[parts.length - 1] = { ...lastPart, text: lastPart.text + result.text.slice(observedLength, end) };
    } else {
      completed.push({ type: "text", id: `result-${id}`, text: result.text.slice(Math.max(start, observedLength), end) });
    }
  }
  return completed;
}

export function DispatchMessages({ store, taskId, assignmentId, live, result, renderText }) {
  const feedback = useDispatchFeedback(store, taskId, assignmentId);
  const preview = feedback?.preview;
  let parts = feedback?.parts ?? (preview ? [{ type: "text", id: "legacy", text: preview }] : []);
  const observed = result && parts.filter(part => part.type === "text").map(part => part.text).join("");
  const showSeparateResult = Boolean(result && observed && !result.text.startsWith(observed));
  const resultBody = Boolean(result && !showSeparateResult);
  if (resultBody) parts = completeParts(parts, result, observed.length);

  function renderParts(items, delivered) {
    let offset = 0;
    return items.map(part => {
      if (part.type === "data-activity") return <div key={`activity-${part.id}`} data-activity-id={part.id}>
        <ToolActivity activity={part.data} />
      </div>;
      if (part.type !== "text") return null;
      const start = offset;
      offset += part.text.length;
      return <pre className={delivered ? "result" : "message-live-text"} data-message-part={part.id}
        data-source-start={delivered ? start : undefined} key={`text-${part.id}`}>{renderText(part.text)}</pre>;
    });
  }

  if (!parts.length && !feedback?.stale && !feedback?.activity) return null;
  const resultAnchor = result ? `result-${result.resultId}` : undefined;
  return <>
    <div className="dispatch-messages" id={resultBody || showSeparateResult ? resultAnchor : undefined}
      data-result-body={resultBody ? result.resultId : undefined}>
      {!feedback?.parts && (live || result) && <ToolActivity activity={feedback?.activity} recent />}
      {renderParts(parts, resultBody)}
      {!result && feedback?.truncated && <p className="muted">预览已截断，完成后查看完整结果。</p>}
      {feedback?.activitiesTruncated && <p className="muted">工具活动已截断。</p>}
      {live && feedback?.stale && <p className="muted" role="status">连接中断，当前内容可能滞后。</p>}
      {showSeparateResult && <details className="message-result-original">
        <summary>查看正式原文</summary>
        <div data-result-body={result.resultId}>{renderParts(resultParts(result), true)}</div>
      </details>}
    </div>
  </>;
}
