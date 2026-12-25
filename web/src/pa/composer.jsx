import React, { useEffect, useMemo, useRef, useState } from "react";
import ArrowUp from "lucide-react/icons/arrow-up";
import X from "lucide-react/icons/x";
import { matchesShortcut, shortcuts } from "../keyboard-shortcuts.js";
import { statusNames } from "../task-status.js";

function mentionAt(text, caret) {
  const head = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]{0,40})$/u.exec(head);
  return match ? { start: caret - match[2].length - 1, query: match[2] } : null;
}

function Chip({ label, onClear }) {
  return <span className="pa-chip">{label}
    <button type="button" aria-label={`移除：${label}`} onClick={onClear}><X size={12} aria-hidden="true" /></button>
  </span>;
}

/** Single input. Routing comes from chips, never from a mode selector. */
export function Composer({ inputRef, text, setText, reply, onClearReply, quote, onClearQuote, taskRef, setTaskRef,
  tasks, projectNames, retest, onCancelRetest, pendingReplace, busy, disabled, sendBlocked, onSend, onStatus, onPickTask }) {
  const [mention, setMention] = useState(null);
  const [active, setActive] = useState(0);
  const composing = useRef(false);
  const matches = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.toLowerCase();
    return (tasks ?? []).filter(task => task.latestAssignmentId &&
      (!query || `${task.title ?? ""} ${task.objective ?? ""}`.toLowerCase().includes(query))).slice(0, 8);
  }, [mention, tasks]);
  useEffect(() => setActive(0), [mention?.query]);
  useEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [text, inputRef]);

  function pick(task) {
    // Optional access: the compiler may hoist this read above any guard.
    const start = mention?.start;
    if (start == null) return;
    const caret = inputRef.current?.selectionStart ?? text.length;
    setText(text.slice(0, start) + text.slice(caret));
    onPickTask({ taskId: task.taskId, assignmentId: task.latestAssignmentId, title: task.title || task.objective || "任务" });
    setMention(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }
  function onKeyDown(event) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mention && matches.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive(index => (index + (event.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); pick(matches[active]); return; }
      if (event.key === "Escape") { event.preventDefault(); setMention(null); return; }
    }
    if (matchesShortcut(event, shortcuts.dispatch)) {
      event.preventDefault();
      onSend();
    }
  }
  const canSend = !disabled && !sendBlocked && Boolean(text.trim());
  return <form className="pa-composer" onSubmit={event => { event.preventDefault(); onSend(); }}>
    {(reply || quote || taskRef || retest) && <div className="pa-chips">
      {retest && <Chip label={`补测：${reply?.title ?? "委托"}`} onClear={onCancelRetest} />}
      {!retest && reply && <Chip label={`回复：${reply.title}`} onClear={onClearReply} />}
      {quote && <Chip label={`引用：${quote.text.slice(0, 24)}${quote.text.length > 24 ? "…" : ""}`} onClear={onClearQuote} />}
      {taskRef && <span className="pa-chip">@{taskRef.title}
        <button type="button" className="pa-chip-action" disabled={disabled} onClick={onStatus}>查看状态</button>
        <button type="button" aria-label="移除任务引用" onClick={() => setTaskRef(null)}><X size={12} aria-hidden="true" /></button>
      </span>}
    </div>}
    {pendingReplace && <p className="pa-hint">该委托还有未处理的要求，本条会作为补充合并。</p>}
    <div className="pa-input">
      <textarea ref={inputRef} rows={1} value={text} maxLength={16000} disabled={disabled} aria-label="发给 PA 的消息"
        role="combobox" aria-autocomplete="list" aria-expanded={Boolean(mention)} aria-controls="pa-mentions"
        aria-activedescendant={mention && matches[active] ? `pa-mention-${matches[active].taskId}` : undefined}
        placeholder={reply ? `回复「${reply.title}」…` : "告诉 PA 要做什么，输入 @ 引用任务"}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onChange={event => {
          setText(event.target.value);
          setMention(retest ? null : mentionAt(event.target.value, event.target.selectionStart));
        }}
        onKeyDown={onKeyDown} onBlur={() => setTimeout(() => setMention(null), 120)} />
      <button type="submit" className="pa-send" disabled={!canSend} aria-label={busy ? "正在发送" : "发送"}>
        <ArrowUp size={18} aria-hidden="true" />
      </button>
    </div>
    {mention && <ul className="pa-mentions" id="pa-mentions" role="listbox" aria-label="引用任务">
      {matches.length ? matches.map((task, index) => <li key={task.taskId} id={`pa-mention-${task.taskId}`} role="option" aria-selected={index === active}
        onMouseDown={event => { event.preventDefault(); pick(task); }}>
        <span>{task.title || task.objective || "未命名任务"}</span>
        <small>{projectNames?.get?.(task.projectId) ?? task.projectId} · {task.latestToolId} · {statusNames[task.latestState] ?? task.latestState}</small>
      </li>) : <li className="muted">没有匹配的任务</li>}
    </ul>}
  </form>;
}
