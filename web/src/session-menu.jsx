import React, { useRef } from "react";
import Check from "lucide-react/icons/check";
import ChevronDown from "lucide-react/icons/chevron-down";
import LocateFixed from "lucide-react/icons/locate-fixed";
import MessageSquarePlus from "lucide-react/icons/message-square-plus";
import MessagesSquare from "lucide-react/icons/messages-square";
import { ComposerPopover } from "./composer-popover.jsx";

export function SessionDot({ session }) {
  if (!session) return null;
  return <span className="session-dot" data-tone={session.tone} aria-hidden="true" />;
}

export function SessionTag({ session }) {
  return <span className="session-tag" title={session.toolName}><SessionDot session={session} />{session.name}</span>;
}

function snippet(text) {
  const line = text?.replace(/\s+/g, " ").trim();
  return line ? line.length > 40 ? `${line.slice(0, 40)}…` : line : "";
}

// The composer's session switch: shows which session the next message goes to and
// opens a menu with the task's sessions, a new session, and the tool's other sessions.
export function SessionMenuTrigger({ triggerRef, target, expanded, controls, disabled, onClick }) {
  const Icon = target.kind === "new" ? MessageSquarePlus : MessagesSquare;
  return <button ref={triggerRef} type="button" className="quiet composer-session-chip"
    data-kind={target.kind} data-tone={target.session?.tone} data-emphasis={target.emphasis || undefined}
    aria-label="切换会话" aria-description={target.summary} aria-expanded={expanded} aria-controls={controls}
    title={target.title ?? target.summary} disabled={disabled} onClick={onClick}>
    {target.session ? <SessionDot session={target.session} /> : <Icon size={16} aria-hidden="true" />}
    <span className="composer-session-name">{target.primary}</span>
    {target.detail && <span className="composer-session-detail">{target.detail}</span>}
    <ChevronDown className="composer-session-caret" size={14} aria-hidden="true" />
  </button>;
}

export function SessionMenu({ anchor, id, sessions, currentKey, recentKey, newSelected, existingSelected, existingToolName,
  busy, onPick, onNew, onExisting, onClose }) {
  const current = useRef(null);
  const first = useRef(null);
  const ordered = sessions.toReversed();
  const firstEnabled = busy ? undefined : ordered.find(session => session.resumable);
  const focusTarget = ordered.some(session => session.key === currentKey && session.resumable) ? current : first;
  return <ComposerPopover anchor={anchor} id={id} className="session-menu" label="切换会话" kind="model"
    initialFocus={focusTarget} onClose={onClose}>
    {ordered.length > 0 && <>
      <p className="session-menu-heading">本任务会话</p>
      <ul className="session-menu-list">
        {ordered.map(session => {
          const selected = session.key === currentKey;
          const entry = session.resumable;
          const last = session.entries.at(-1);
          const recent = session.key === recentKey;
          const detail = entry ? [`第 ${entry.turn} 次派发`, snippet(entry.item.instruction)].filter(Boolean).join(" · ")
            : "此会话暂不可续聊";
          return <li key={session.key} className="session-menu-row">
            <button type="button" className="session-menu-option" aria-pressed={selected}
              ref={selected ? current : session === firstEnabled ? first : undefined}
              aria-label={`继续${session.name}`} aria-description={`${session.toolName} · ${detail}`}
              disabled={busy || !entry} onClick={() => onPick(session)}>
              <SessionDot session={session} />
              <span className="session-menu-title">
                {session.name}<span className="muted"> · {session.toolName}</span>
                {recent && <span className="session-menu-badge">最近</span>}
              </span>
              <span className="session-menu-detail">{detail}</span>
              {selected && <Check className="session-menu-check" size={16} aria-hidden="true" />}
            </button>
            <a className="session-menu-locate" href={`#assignment-${(entry ?? last).item.assignmentId}`}
              aria-label={`在对话中定位${session.name}`} title="在对话中定位" onClick={() => onClose(false)}>
              <LocateFixed size={16} aria-hidden="true" />
            </a>
          </li>;
        })}
      </ul>
    </>}
    <div className="session-menu-actions">
      <button type="button" className="session-menu-option" aria-pressed={newSelected}
        ref={firstEnabled ? undefined : first} disabled={busy} onClick={onNew}>
        <MessageSquarePlus size={16} aria-hidden="true" />
        <span className="session-menu-title">新会话</span>
        {newSelected && <Check className="session-menu-check" size={16} aria-hidden="true" />}
      </button>
      {onExisting && <button type="button" className="session-menu-option" aria-pressed={existingSelected}
        disabled={busy} onClick={onExisting}>
        <MessagesSquare size={16} aria-hidden="true" />
        <span className="session-menu-title">{existingToolName ? `选择 ${existingToolName} 的已有会话…` : "选择工具的已有会话…"}</span>
        {existingSelected && <Check className="session-menu-check" size={16} aria-hidden="true" />}
      </button>}
    </div>
  </ComposerPopover>;
}
