import React, { useState } from "react";
import { Bubble, Message, MessageContent } from "../ai-elements.jsx";
import { MarkdownMessage } from "../dispatch-messages.jsx";
import { DispatchCard } from "./dispatch-card.jsx";
import { timeLabel } from "./labels.js";

/** Merge events and drafts into one ordered list. A draft follows the
 * proposal its input produced; consecutive invalidated events collapse. */
export function timelineItems(events, actions, focusId) {
  const visible = events.filter(event => !event.contextOnly && (!focusId || event.mandateId === focusId));
  const paged = events.some(event => event.position != null);
  const byAnchor = new Map();
  const inputs = new Map(events.map(event => [event.id, event]));
  const placed = new Set();
  for (const action of actions) {
    if (focusId && action.mandateId !== focusId) continue;
    const input = inputs.get(action.inputId);
    const anchor = input?.decision && inputs.has(input.decision) ? input.decision : input ? input.id : null;
    if (!anchor) continue;
    byAnchor.set(anchor, [...(byAnchor.get(anchor) ?? []), action]);
  }
  const items = [];
  for (const event of visible) {
    const last = items.at(-1);
    if (event.status === "revoked") {
      if (last?.kind === "revoked") last.count++;
      else items.push({ kind: "revoked", key: `revoked-${event.id}`, count: 1 });
      continue;
    }
    items.push({ kind: "event", key: event.id, event });
    for (const action of byAnchor.get(event.id) ?? []) {
      placed.add(action.id);
      items.push({ kind: "action", key: `action-${action.id}`, action });
    }
  }
  for (const action of actions) {
    if (!placed.has(action.id) && (!focusId || action.mandateId === focusId) &&
        (!paged || ["pending", "conflict"].includes(action.status)))
      items.push({ kind: "action", key: `action-${action.id}`, action });
  }
  return items;
}

function MessageMenu({ event, mandate, onQuote, onReply, onRetry, disabled, canRetry }) {
  const done = ["done", "consumed"].includes(event.status);
  return <div className="pa-message-actions">
    {done && event.text && <button type="button" className="pa-link" disabled={disabled} onClick={() => onQuote(event)}>引用</button>}
    {mandate?.status === "active" && <button type="button" className="pa-link" disabled={disabled}
      onClick={() => onReply(mandate)}>回复该委托</button>}
    {event.status === "failed" && <button type="button" className="pa-link" disabled={disabled || !canRetry}
      onClick={() => onRetry(event)}>重试</button>}
  </div>;
}

function Clarification({ event, input, mandates, targets, onChoose: choose, disabled: blocked }) {
  // One choice per clarification; a second click would submit a duplicate input.
  const [used, setUsed] = useState(false);
  const disabled = blocked || used;
  const onChoose = async choice => {
    if (choice.focus) { choose(choice); return; }
    setUsed(true);
    // Allow another try only when the write did not go through.
    if (!await choose(choice)) setUsed(false);
  };
  if (!input) return null;
  if (event.clarification === "mandate") {
    const options = mandates.filter(m => m.status === "active" && event.candidates?.includes(m.id));
    return <div className="pa-choices">
      {options.map(m => <button type="button" key={m.id} disabled={disabled}
        onClick={() => onChoose({ mode: "bound", mandateId: m.id, revision: m.revision, text: input.text })}>挂到：{m.title}</button>)}
      <button type="button" disabled={disabled} onClick={() => onChoose({ mode: "new", text: input.text })}>新建委托</button>
    </div>;
  }
  if (event.binding) {
    const m = mandates.find(item => item.id === event.binding.mandateId);
    return m && <div className="pa-choices"><button type="button" disabled={disabled}
      onClick={() => onChoose({ focus: m })}>查看委托：{m.title}</button></div>;
  }
  if (event.clarification === "target") {
    const names = (event.candidates ?? []).map(item => targets.find(t => t.projectId === item.projectId)).filter(Boolean);
    return names.length > 0 && <p className="pa-hint">同名项目：{names.map(t => t.projectId).join("、")}。请在消息里写明项目 ID 后重新发送。</p>;
  }
  return null;
}

export function Timeline({ data, items, tasks, tools, targetLabel, taskHref, onFollowTask, write, disabled,
  onQuote, onReply, onRetry, onChoose }) {
  const mandates = data.mandates ?? [];
  const inputFor = answer => (data.events ?? []).find(event => event.type === "input" && event.decision === answer.id);
  const pendingDraft = mandateId => (data.actions ?? []).find(item => item.mandateId === mandateId && item.status === "pending");
  if (!items.length) return <div className="pa-empty">
    <p>直接告诉 PA 你想做什么，例如“帮我在 windrose 里修复登录超时”。</p>
    <p className="muted">PA 会先拟好派发草稿，确认后才会执行。</p>
  </div>;
  return <ol className="pa-timeline">
    {items.map(item => {
      if (item.kind === "revoked") return <li key={item.key} className="pa-system">{item.count} 条消息已清除</li>;
      if (item.kind === "action") {
        const { action } = item;
        const mandate = mandates.find(m => m.id === action.mandateId);
        const current = pendingDraft(action.mandateId);
        return <li key={item.key}><DispatchCard {...{ action, mandate, tasks, tools, targetLabel, taskHref, onFollowTask, write, disabled }}
          newerDraft={Boolean(current && current.id !== action.id && action.status !== "accepted")}
          targets={data.targets ?? []} toolOptions={data.tools ?? []} model={data.model} baseUrl={data.baseUrl} /></li>;
      }
      const { event } = item;
      const mandate = mandates.find(m => m.id === event.mandateId);
      const time = <time dateTime={event.createdAt}>{timeLabel(event.createdAt)}</time>;
      if (event.type === "input") return <li key={item.key} id={`pa-event-${event.id}`} tabIndex={-1}>
        <Message align="end"><MessageContent className="message-user">
          <Bubble align="end" variant="muted" className="pa-bubble">{event.text}</Bubble>
          <div className="pa-meta">
            {mandate && <span>委托 · {mandate.title}</span>}
            {event.status === "failed" && <span className="pa-warn">处理失败</span>}
            {time}
            <MessageMenu {...{ event, onQuote, onReply, onRetry, disabled }} mandate={null} canRetry={data.ready} />
          </div>
        </MessageContent></Message>
        {["pending", "running"].includes(event.status) && <p className="pa-thinking" role="status">PA 正在处理…</p>}
      </li>;
      if (event.type === "proposal") return null;
      if (event.type === "notice") return <li key={item.key} id={`pa-event-${event.id}`} className="pa-system" tabIndex={-1}>
        <span>{mandate ? `跟进 · ${mandate.title}：` : ""}{event.text}</span> {time}
        {event.status === "failed" && <button type="button" className="pa-link" disabled={disabled || !data.ready}
          onClick={() => onRetry(event)}>重试</button>}
      </li>;
      return <li key={item.key} id={`pa-event-${event.id}`} tabIndex={-1}>
        <Message><MessageContent className="pa-answer">
          {(event.previousGoal || event.evidenceChanged) && <p className="pa-hint">
            {event.evidenceChanged ? "原始材料已变化，以下为历史答复。" : "委托目标已更新，以下仅对应当时的要求。"}</p>}
          <MarkdownMessage partId={`pa-${event.id}`} text={event.text ?? ""} />
          <Clarification {...{ event, mandates, disabled, onChoose }} input={inputFor(event)} targets={data.targets ?? []} />
          {(event.sourceRefs ?? []).filter(ref => ref.taskId).slice(0, 3).map(ref => <a key={`${ref.assignmentId}:${ref.resultId ?? ""}`}
            className="pa-link" href={taskHref(ref.taskId)} onClick={evt => onFollowTask(evt, ref.taskId, false,
              ref.resultId ? `result-${ref.resultId}` : `assignment-${ref.assignmentId}`)}>查看来源任务</a>)}
          <div className="pa-meta">
            {mandate && <span>委托 · {mandate.title}</span>}
            {event.statusQuery && <span>状态为当时快照</span>}
            {time}
            <MessageMenu {...{ event, mandate, onQuote, onReply, onRetry, disabled }} canRetry={data.ready} />
          </div>
        </MessageContent></Message>
      </li>;
    })}
  </ol>;
}
