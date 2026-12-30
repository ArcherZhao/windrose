import React, { useEffect, useMemo, useRef, useState } from "react";
import ArrowUp from "lucide-react/icons/arrow-up";
import X from "lucide-react/icons/x";
import { matchesShortcut, shortcuts } from "../keyboard-shortcuts.js";
import { statusNames } from "../task-status.js";

function mentionAt(text, caret) {
  const match = /(^|\s)@([^\s@]{0,40})$/u.exec(text.slice(0, caret));
  return match ? { start: caret - match[2].length - 1, query: match[2] } : null;
}

function Chip({ label, onClear }) {
  return <span className="pa-chip">{label}
    <button type="button" aria-label={`移除：${label}`} onClick={onClear}><X size={12} aria-hidden="true" /></button>
  </span>;
}

export function Composer({ inputRef, text, setText, quote, onClearQuote, reply, onClearReply, taskRef, onClearTask, tasks,
  projectNames, busy, disabled, sendBlocked, onSend, onPickTask, onSearchTasks, selecting, onCancelSelection, onPickTurn }) {
  const [mention, setMention] = useState(null);
  const [active, setActive] = useState(0);
  const composing = useRef(false);
  const turnSelect = useRef(null);
  const matches = useMemo(() => {
    if (!mention) return [];
    const query = mention.query.toLowerCase();
    return tasks.filter(task => task.latestAssignmentId &&
      (!query || `${task.title ?? ""} ${task.objective ?? ""}`.toLowerCase().includes(query))).slice(0, 8);
  }, [mention, tasks]);
  useEffect(() => setActive(0), [mention?.query]);
  useEffect(() => {
    if (selecting?.turns?.length && !disabled) turnSelect.current?.focus();
  }, [selecting, disabled]);
  useEffect(() => {
    const element = inputRef.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 240)}px`;
  }, [text, inputRef]);

  function pick(task) {
    const start = mention?.start;
    if (start == null) return;
    const caret = inputRef.current?.selectionStart ?? text.length;
    setText(text.slice(0, start) + text.slice(caret));
    setMention(null);
    if (task) onPickTask(task);
    else onSearchTasks(mention.query);
  }

  function onKeyDown(event) {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (mention) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const size = matches.length + 1;
        setActive(index => (Math.min(index, matches.length) + (event.key === "ArrowDown" ? 1 : size - 1)) % size);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        pick(matches[Math.min(active, matches.length)]);
        return;
      }
      if (event.key === "Escape") { event.preventDefault(); setMention(null); return; }
    }
    if (matchesShortcut(event, shortcuts.dispatch)) {
      event.preventDefault();
      onSend();
    }
  }

  return <form className="pa-composer" onSubmit={event => { event.preventDefault(); onSend(); }}>
    {(quote || taskRef || reply) && <div className="pa-chips">
      {reply && <Chip label={`回复：${reply.title}`} onClear={onClearReply} />}
      {quote && <Chip label={`引用：${quote.text.slice(0, 24)}${quote.text.length > 24 ? "…" : ""}`} onClear={onClearQuote} />}
      {taskRef && <Chip label={`@${taskRef.title} · 第 ${taskRef.turn} 轮`} onClear={onClearTask} />}
    </div>}
    {selecting && <div className="pa-turn-picker">
      <label>{selecting.title}
        <select ref={turnSelect} aria-label="选择任务轮次" value="" disabled={disabled || !selecting.turns?.length}
          onChange={event => onPickTurn(event.target.value)}>
          <option value="">{selecting.error || (selecting.turns ? "选择轮次" : "读取轮次中…")}</option>
          {selecting.turns?.map(turn => <option key={turn.assignmentId} value={turn.assignmentId}>
            第 {turn.turn} 轮 · {turn.toolId} · {statusNames[turn.state] ?? turn.state}</option>)}
        </select>
      </label>
      <button type="button" className="quiet" onClick={onCancelSelection}>取消引用</button>
    </div>}
    <div className="pa-input">
      <textarea ref={inputRef} rows={1} value={text} maxLength={16000} disabled={disabled} aria-label="发给 PA 的消息"
        role="combobox" aria-autocomplete="list" aria-expanded={Boolean(mention)} aria-controls="pa-mentions"
        aria-activedescendant={mention ? `pa-mention-${matches[active]?.taskId ?? "search"}` : undefined}
        placeholder="告诉 PA 要做什么，输入 @ 引用一轮任务"
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onChange={event => {
          setText(event.target.value);
          setMention(mentionAt(event.target.value, event.target.selectionStart));
        }}
        onKeyDown={onKeyDown} onBlur={() => setMention(null)} />
      <button type="submit" className="pa-send" disabled={disabled || sendBlocked || !text.trim()} aria-label={busy ? "正在发送" : "发送"}>
        <ArrowUp size={18} aria-hidden="true" />
      </button>
    </div>
    {mention && <ul className="pa-mentions" id="pa-mentions" role="listbox" aria-label="引用任务">
      {matches.map((task, index) => <li key={task.taskId} id={`pa-mention-${task.taskId}`} role="option" aria-selected={index === active}
        onPointerDown={event => event.preventDefault()} onClick={() => pick(task)}>
        <span>{task.title || task.objective || "未命名任务"}</span>
        <small>{projectNames?.get(task.projectId) ?? task.projectId} · {task.latestToolId} · {statusNames[task.latestState] ?? task.latestState}</small>
      </li>)}
      <li id="pa-mention-search" role="option" aria-selected={active >= matches.length}
        onPointerDown={event => event.preventDefault()} onClick={() => pick()}>搜索全部任务</li>
    </ul>}
  </form>;
}
