import React from "react";
import { Bubble, Message, MessageContent } from "../ai-elements.jsx";
import { MarkdownMessage } from "../dispatch-messages.jsx";
import { DispatchCard } from "./dispatch-card.jsx";
import { mandateStatusLabel } from "./mandate-card.jsx";
import { timeLabel } from "./labels.js";

export function timelineItems(events, actions, focusId, mandates = []) {
  const visible = events.filter(event => !event.contextOnly && (!focusId || event.mandateId === focusId));
  const scopedActions = focusId ? actions.filter(action => action.displayMandateId === focusId) : actions;
  const byAnchor = new Map();
  const inputs = new Map(events.map(event => [event.id, event]));
  const placed = new Set();
  for (const action of scopedActions) {
    const input = inputs.get(action.inputId);
    const anchor = input?.decision && inputs.has(input.decision) ? input.decision : input?.id;
    if (!anchor) continue;
    byAnchor.set(anchor, [...(byAnchor.get(anchor) ?? []), action]);
  }
  const mandatesByInput = new Map(focusId ? [] : mandates.filter(m => m.inputId && m.card).map(m => [m.inputId, m]));
  const items = [];
  for (const event of visible) {
    const last = items.at(-1);
    if (["cleared", "revoked"].includes(event.status)) {
      if (last?.kind === "cleared") last.count++;
      else items.push({ kind: "cleared", key: `cleared-${event.id}`, count: 1 });
    } else if (event.type !== "proposal") {
      items.push({ kind: "event", key: event.id, event });
    }
    const mandate = mandatesByInput.get(event.id);
    if (mandate) items.push({ kind: "mandate", key: `mandate-${mandate.id}`, mandate });
    for (const action of byAnchor.get(event.id) ?? []) {
      placed.add(action.id);
      items.push({ kind: "action", key: `action-${action.id}`, action });
    }
  }
  for (const action of scopedActions) {
    if (!placed.has(action.id) && ["pending", "conflict"].includes(action.status))
      items.push({ kind: "action", key: `action-${action.id}`, action });
  }
  return items;
}

function MessageMenu({ event, onQuote, onRetry, onCancel, disabled, ready }) {
  return <div className="pa-message-actions">
    {["done", "consumed"].includes(event.status) && event.text &&
      <button type="button" className="pa-link" disabled={disabled} onClick={() => onQuote(event)}>引用</button>}
    {event.type === "input" && !event.mandateId && ["failed", "cancelled"].includes(event.status) &&
      <button type="button" className="pa-link" disabled={disabled || !ready} onClick={() => onRetry(event)}>重试</button>}
    {event.type === "input" && ["pending", "running"].includes(event.status) &&
      <button type="button" className="pa-link" disabled={disabled} onClick={() => onCancel(event)}>取消</button>}
  </div>;
}

export function Timeline({ data, items, tools, targetLabel, taskHref, onFollowTask, write, disabled, onQuote, onRetry, onCancel, onFocusMandate }) {
  if (!items.length) return <div className="pa-empty">
    <p>可以询问已有任务，也可以请 PA 准备派发草稿。</p>
    <p className="muted">确认草稿后才会执行。</p>
  </div>;
  return <ol className="pa-timeline">
    {items.map(item => {
      if (item.kind === "cleared") return <li key={item.key} className="pa-system">{item.count} 条消息已清除</li>;
      if (item.kind === "mandate") return <li key={item.key}>
        <article className="pa-dispatch" aria-label="委托卡">
          <header><strong>{item.mandate.title}</strong><small>{mandateStatusLabel(item.mandate.status)}</small></header>
          <button type="button" className="pa-link" onClick={() => onFocusMandate(item.mandate.id)}>查看委托</button>
        </article>
      </li>;
      if (item.kind === "action") return <li key={item.key}>
        <DispatchCard action={item.action} {...{ tools, targetLabel, taskHref, onFollowTask, write, disabled }}
          targets={data.targets ?? []} toolOptions={data.tools ?? []} model={data.model} baseUrl={data.baseUrl} /></li>;
      const { event } = item;
      const time = <time dateTime={event.createdAt}>{timeLabel(event.createdAt)}</time>;
      const menu = <MessageMenu {...{ event, onQuote, onRetry, onCancel, disabled }} ready={data.ready} />;
      if (event.type === "input") return <li key={item.key} id={`pa-event-${event.id}`} tabIndex={-1}>
        <Message align="end"><MessageContent className="message-user">
          <Bubble align="end" variant="muted" className="pa-bubble">{event.text}</Bubble>
          <div className="pa-meta">
            {event.data?.reference?.taskId && <SourceLink reference={event.data.reference} {...{ taskHref, onFollowTask }}>引用的任务轮次</SourceLink>}
            {event.status === "failed" && <span className="pa-warn">{event.error || "处理失败"}</span>}
            {event.status === "cancelled" && <span>已取消</span>}
            {time}{menu}
          </div>
        </MessageContent></Message>
        {["pending", "running"].includes(event.status) && <p className="pa-thinking" role="status">PA 正在处理</p>}
      </li>;
      if (event.type === "notice" && event.data?.roundNumber != null && event.data?.instruction) {
        const rounds = data.mandates?.find(item => item.id === event.mandateId)?.card?.rounds;
        const instruction = event.data.instruction;
        return <li key={item.key} id={`pa-event-${event.id}`} tabIndex={-1}>
          <details className="pa-automatic-round">
            <summary>第 {event.data.roundNumber}{rounds ? `/${rounds}` : ""} 轮 · {instruction.split("\n")[0].slice(0, 80)}</summary>
            <p className="pa-instruction">{instruction}</p>
            {event.data.taskId && <SourceLink reference={event.data} {...{ taskHref, onFollowTask }}>打开派发</SourceLink>}
          </details>
        </li>;
      }
      if (event.type === "notice") return <li key={item.key} id={`pa-event-${event.id}`} className="pa-system" tabIndex={-1}>
        <span>{event.text}</span> {time}
        {event.mandateId && data.mandates?.some(item => item.id === event.mandateId) &&
          <button type="button" className="pa-link" onClick={() => onFocusMandate(event.mandateId)}>查看委托</button>}
      </li>;
      return <li key={item.key} id={`pa-event-${event.id}`} tabIndex={-1}>
        <Message><MessageContent className="pa-answer">
          <MarkdownMessage partId={`pa-${event.id}`} text={event.text ?? ""} />
          <div className="pa-meta">{time}{menu}</div>
        </MessageContent></Message>
      </li>;
    })}
  </ol>;
}

function SourceLink({ reference, taskHref, onFollowTask, children }) {
  const anchor = reference.assignmentId ? `assignment-${reference.assignmentId}` : "";
  return <a className="pa-link" href={taskHref(reference.taskId, anchor)}
    onClick={event => onFollowTask(event, reference.taskId, false, anchor)}>{children}</a>;
}
