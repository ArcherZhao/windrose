import React, { useEffect, useId, useMemo, useRef, useSyncExternalStore } from "react";
import { DispatchSteer, useDispatchFeedback, useSteer } from "./dispatch-feedback.jsx";
import { useBodyEntry } from "./task-messages.jsx";
import { CancelQueued } from "./task-controls.jsx";
import { liveStates } from "./task-status.js";
import { queuedSessionBlocker } from "./workspace-overview.js";
import { useInstructionFold } from "./use-instruction-fold.js";
import { notifyError, notifyStatus } from "./components/ui/toast.jsx";
import "./task-queue.css";

function isAppendable(item) {
  return Boolean(item.instruction?.trim() && !item.instruction.trimStart().startsWith("/") &&
    !item.review && !item.paOriginated && !item.sourceResultId && !item.hasExternalHandoff && !item.hasMaterial &&
    !item.forkFromAssignmentId && !item.forkCursorId && !item.revisionOfReviewId &&
    !item.image && !item.instructionParts);
}

function appendPauseReason(steer, feedback, disabled) {
  if (steer.operation.value.unknown) return "上一条追加结果待核对";
  if (steer.sending) return "正在确认上一条追加";
  if (feedback?.stale || globalThis.navigator?.onLine === false) return "连接已断开，等待恢复";
  if (feedback?.stopRequested) return "当前轮正在停止";
  if (!steer.allowed) {
    if (feedback?.approvalPending || feedback?.approval || feedback?.approvals?.length) return "等待当前轮审批";
    if (feedback?.elicitation || feedback?.elicitations?.length) return "等待回答当前轮提问";
    return "当前轮暂不可追加";
  }
  return disabled ? "工作机操作暂不可用" : null;
}

function AppendQueued({ item, runningId, taskId, feedbackStore, api, onUpdate, disabled }) {
  const steer = useSteer(feedbackStore, taskId, runningId, api, onUpdate);
  const feedback = useDispatchFeedback(feedbackStore, taskId, runningId);
  const reasonId = useId();
  if (!feedback?.steerSupported && !feedback?.canSteer && !steer.allowed && !steer.sending && !steer.operation.value.unknown) return null;
  const reason = appendPauseReason(steer, feedback, disabled);
  return <>
    <button type="button" className="quiet task-queue-append" disabled={Boolean(reason)}
      aria-describedby={reason ? reasonId : undefined}
      title={reason || "仅追加指令原文，下一轮的上下文和模型设置不随指令发送"}
      onClick={() => steer.send({ queuedId: item.assignmentId, instruction: item.instruction })}>立即追加</button>
    {reason && <span className="task-queue-append-reason" id={reasonId}>{reason}</span>}
  </>;
}

function QueuedItem({ entry, session, runningId, index, taskId, feedbackStore, workstation,
  onCancel, cancellingPath, disabled, api, onUpdate, loadBody }) {
  const { item, toolName } = useBodyEntry(index, entry);
  const { assignmentId } = item;
  const blocker = queuedSessionBlocker(item);
  const label = session?.name ?? (item.review ? "审稿" : item.forkFromAssignmentId ? "分叉会话" : "新会话");
  const missing = item.bodiesLoaded === false;
  const text = item.instruction || item.image?.name || "等待调度";
  const { bubble, expanded, setExpanded, foldable } = useInstructionFold(missing ? null : text);
  return <li id={`assignment-${assignmentId}`} className="task-queue-item"
    data-task-queue-body={missing ? assignmentId : undefined}>
    <div className="task-queue-message">
      <div className="task-queue-meta">
        <strong>{label} · {toolName}</strong>
        {blocker && <a aria-label={blocker.action} href={blocker.taskId === taskId ? `#${blocker.anchor}`
          : workstation.taskLink(blocker.taskId, blocker.anchor)}>{blocker.reason}</a>}
      </div>
      {missing ? <button type="button" className="quiet" onClick={() => loadBody(assignmentId, true)}>读取指令</button>
        : <div ref={bubble} className="task-queue-instruction" data-folded={!expanded || undefined}>{text}</div>}
    </div>
    <div className="task-queue-actions">
      {foldable && <button type="button" className="quiet" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : "展开"}</button>}
      {runningId && isAppendable(item) && <AppendQueued
        {...{ item, runningId, taskId, feedbackStore, api, onUpdate, disabled }} />}
      <CancelQueued {...{ assignmentId, taskId, onCancel, cancellingPath, disabled }} />
    </div>
  </li>;
}

export function TaskQueue({ entries, readingEntries, taskSessions, index, taskId, feedbackStore, workstation,
  onCancel, cancellingPath, disabled, api, onUpdate, loadBody }) {
  const list = useRef(null);
  const { queued, running } = useMemo(() => {
    const queued = [], running = new Map();
    for (const entry of entries) {
      const { item } = entry;
      const session = taskSessions.byAssignment.get(item.assignmentId);
      if (item.state === "queued") queued.push({ entry, session });
      if (session && item.state === "running" && !item.result) running.set(session.key, item.assignmentId);
    }
    return { queued, running };
  }, [entries, taskSessions]);
  useEffect(() => {
    if (!list.current) return;
    const observer = new IntersectionObserver(changes => {
      for (const { isIntersecting, target } of changes) {
        const id = target.dataset.taskQueueBody;
        if (!isIntersecting || !id) continue;
        observer.unobserve(target);
        loadBody(id);
      }
    }, { root: list.current });
    for (const item of list.current.querySelectorAll("[data-task-queue-body]")) observer.observe(item);
    return () => observer.disconnect();
  }, [queued, loadBody]);
  const steers = useSyncExternalStore(feedbackStore.subscribeSteers, feedbackStore.getSteers);
  const readingIds = useMemo(() => new Set(readingEntries?.map(({ item }) => item.assignmentId)), [readingEntries]);
  // Announce a completed operation once, never when revisiting its session.
  const previous = useRef(steers);
  useEffect(() => {
    if (previous.current === steers) return;
    for (const operation of steers) {
      const { assignmentId, statusMessage, statusTone } = operation;
      if (operation.taskId !== taskId || !statusMessage || operation.unknown || readingIds.has(assignmentId) ||
          !previous.current.some(old => old.taskId === taskId && old.assignmentId === assignmentId && old.attempt)) continue;
      const label = taskSessions.byAssignment.get(assignmentId)?.name;
      const message = label ? `${label} · ${statusMessage}` : statusMessage;
      if (statusTone === "alert") notifyError(message);
      else notifyStatus(message);
    }
    previous.current = steers;
  }, [steers, taskId, readingIds, taskSessions]);
  const receipts = steers.filter(operation => operation.taskId === taskId && (operation.attempt || operation.unknown) &&
    !readingIds.has(operation.assignmentId) && index.assignmentsById.has(operation.assignmentId));
  if (!queued.length && !receipts.length) return null;
  return <section ref={list} className="task-queue" aria-label="排队消息">
    {queued.length > 0 && <h2>排队消息 <span>{queued.length}</span></h2>}
    <ul>
      {queued.map(({ entry, session }) => <QueuedItem key={entry.item.assignmentId}
        runningId={running.get(session?.key)}
        {...{ entry, session, index, taskId, feedbackStore, workstation, onCancel,
          cancellingPath, disabled, api, onUpdate, loadBody }} />)}
      {receipts.map(({ assignmentId }) => {
        const entry = index.assignmentsById.get(assignmentId);
        const session = taskSessions.byAssignment.get(assignmentId);
        return <li className="task-queue-receipt" key={assignmentId}>
          <strong>{session?.name ?? entry.toolName}</strong>
          <DispatchSteer store={feedbackStore} {...{ taskId, assignmentId, api, onUpdate }}
            settled={!liveStates.has(entry.item.state)} />
        </li>;
      })}
    </ul>
  </section>;
}
