import React, { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
export { reconcileDispatchFeedback } from "./dispatch-feedback-state.js";

const stageLabels = {
  starting: "启动工具",
  creating_session: "准备新会话",
  resuming_session: "恢复会话",
  running: "执行中",
  finishing: "正在收尾",
};

export function createDispatchFeedback() {
  let snapshot = null;
  const listeners = new Set();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish(next) {
      if (snapshot === next) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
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
  const feedback = useSyncExternalStore(store.subscribe, store.getSnapshot);
  if (feedback?.taskId !== taskId || feedback.assignmentId !== assignmentId) return fallback;
  return <span className="dispatch-stage">
    <Elapsed feedback={feedback} />
    <span className="badge running" role="status">{stageLabels[feedback.stage] ?? "执行中"}</span>
  </span>;
}

export function StopExecution({ store, taskId, assignmentId, disabled, submitting, onStop }) {
  const feedback = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const stopping = submitting || (feedback?.taskId === taskId && feedback?.assignmentId === assignmentId
    && feedback.stopRequested === true);
  return <button type="button" className="quiet" disabled={disabled || stopping} onClick={onStop}>
    {stopping ? "正在停止…" : "停止执行"}
  </button>;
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

function ToolActivity({ activity }) {
  if (!activity || !Object.hasOwn(activityKinds, activity.kind) || !Object.hasOwn(activityStatuses, activity.status)) return null;
  const at = Date.parse(activity.at);
  return <p className="muted" role="status">最近工具活动 · {activityKinds[activity.kind]}{activityStatuses[activity.status]}
    {Number.isFinite(at) && <> · <time dateTime={activity.at}>{activityTime.format(at)}</time></>}
  </p>;
}

export function DispatchPreview({ store, taskId, assignmentId, workspaceScroll, stickToEnd }) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const feedback = snapshot?.taskId === taskId && snapshot.assignmentId === assignmentId ? snapshot : null;
  const preview = feedback?.preview;
  const truncated = feedback?.truncated;
  const stale = feedback?.stale;

  useLayoutEffect(() => {
    const viewport = workspaceScroll.current;
    if ((preview || stale) && viewport && stickToEnd.current) viewport.scrollTop = viewport.scrollHeight;
  }, [preview, truncated, stale, workspaceScroll, stickToEnd]);

  if (!preview && !stale && !feedback?.activity) return null;
  return <section className="dispatch-preview" aria-label="实时预览">
    <ToolActivity activity={feedback?.activity} />
    {preview && <><p className="muted">实时预览</p><pre>{preview}</pre></>}
    {truncated && <p className="muted">预览已截断，完成后查看完整结果。</p>}
    {stale && <p className="muted" role="status">连接中断，当前内容可能滞后。</p>}
  </section>;
}
