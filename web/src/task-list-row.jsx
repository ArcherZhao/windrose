import React, { useLayoutEffect, useRef, useState } from "react";
import Archive from "lucide-react/icons/archive";
import Ellipsis from "lucide-react/icons/ellipsis";
import Pin from "lucide-react/icons/pin";
import PinOff from "lucide-react/icons/pin-off";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { copyToClipboard, MenuEntries, openContextMenu, useLongPressMenu } from "./context-menu.jsx";
import { absoluteLink, editableTaskTitle, taskRowGroups, taskTitleProblem } from "./context-menu-model.js";

function TaskRowRename({ title, expectedTitle, save, onDone }) {
  const [initial] = useState(() => editableTaskTitle(title));
  const [originalTitle] = useState(expectedTitle);
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef(null);
  const settled = useRef(false);
  useLayoutEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, []);

  function finish(restoreFocus) {
    settled.current = true;
    onDone(restoreFocus);
  }

  async function commit(restoreFocus) {
    if (settled.current || saving) return;
    const next = draft.trim();
    if (next === initial.trim()) return finish(restoreFocus);
    const problem = taskTitleProblem(draft);
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    setError("");
    const failure = await save(next, originalTitle).then(() => null, error => error ?? new Error());
    setSaving(false);
    if (failure) setError(failure.message || "标题保存失败，请重试。");
    else finish(restoreFocus);
  }

  return <span className="task-list-row-rename">
    <input ref={input} type="text" aria-label="任务标题" value={draft} readOnly={saving}
      aria-busy={saving || undefined} aria-invalid={Boolean(error)}
      onChange={event => { setDraft(event.currentTarget.value); setError(""); }}
      onBlur={() => void commit(false)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter") {
          event.preventDefault();
          void commit(true);
        } else if (event.key === "Escape" && !saving) {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
        }
      }} />
    {error && <span className="task-list-row-rename-error" role="alert">{error}</span>}
  </span>;
}

// `menu` adds actions beyond pin and archive: { href, rename: { title, savedTitle, save },
// newTask: { label, run }, merge: { run, disabled }, remove: { run, disabled, blocked } }.
export function TaskListRow({ href, title, current, onNavigate, onArchive, canArchive, busy, open, onOpenChange,
  children, taskLink, pinId, pinned, onTogglePin, menu }) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  const row = useRef(null);
  const focusLink = useRef(false);
  const renameSelected = useRef(false);
  const [renaming, setRenaming] = useState(false);
  const disabled = busy || canArchive === false;
  const archiveLabel = canArchive === false ? "归档（有待处理项）" : "归档";
  const pinLabel = pinned ? "取消置顶" : "置顶";
  const PinIcon = pinned ? PinOff : Pin;
  const linkHref = href ?? menu?.href;

  useLayoutEffect(() => {
    if (renaming || !focusLink.current) return;
    focusLink.current = false;
    row.current?.querySelector("a, .overview-task-link")?.focus({ preventScroll: true });
  }, [renaming]);

  function groups() {
    return taskRowGroups({
      open: () => row.current?.querySelector("a, .overview-task-link")?.click(),
      openInNewTab: linkHref && (() => window.open(absoluteLink(linkHref), "_blank", "noopener")),
      copyLink: linkHref && (() => void copyToClipboard(absoluteLink(linkHref), "已复制任务链接。")),
      pinned, onTogglePin,
      rename: menu?.rename && { disabled: menu.rename.disabled, run: () => setRenaming(true) },
      newTask: menu?.newTask,
      merge: menu?.merge,
      archive: onArchive && { blocked: canArchive === false, disabled, run: onArchive },
      remove: menu?.remove,
    });
  }
  const longPress = useLongPressMenu(groups, { label: "任务操作" });
  const contextMenu = event => openContextMenu(event, groups, { label: "任务操作" });

  function start(event) {
    suppressClick.current = false;
    if (!onArchive || !event.isPrimary || event.button !== 0 ||
        !window.matchMedia("(max-width: 760px)").matches) return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, axis: null };
  }

  function move(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId || drag.axis) return;
    const dx = Math.abs(event.clientX - drag.x);
    const dy = Math.abs(event.clientY - drag.y);
    if (Math.max(dx, dy) < 12) return;
    drag.axis = dx > dy ? "horizontal" : "vertical";
    if (drag.axis === "horizontal") event.currentTarget.setPointerCapture(event.pointerId);
  }

  function finish(event) {
    const drag = gesture.current;
    if (!drag || drag.id !== event.pointerId) return;
    gesture.current = null;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (drag.axis === "vertical" || (!drag.axis && Math.abs(dx) <= Math.abs(dy))) return;
    if (drag.axis === "horizontal" || Math.abs(dx) >= 12) suppressClick.current = true;
    if (dx <= -40) onOpenChange(true);
    else if (dx >= 40) onOpenChange(false);
  }

  const link = renaming && menu?.rename ? <TaskRowRename title={menu.rename.title} expectedTitle={menu.rename.savedTitle ?? null}
    save={menu.rename.save} onDone={restoreFocus => {
      focusLink.current = restoreFocus;
      setRenaming(false);
    }} /> : taskLink ?? <a href={href} className="task-link" onClick={onNavigate}
    aria-current={current ? "page" : undefined} title={title}>{children}</a>;
  if (!onArchive && !onTogglePin) {
    return <div ref={row} className="task-list-row-plain" onContextMenu={contextMenu}
      onPointerDown={longPress.onPointerDown} onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp} onPointerCancel={longPress.onPointerCancel} onTouchEnd={longPress.onTouchEnd}
      onClickCapture={longPress.consumeClick}>{link}</div>;
  }
  return <div ref={row} className="task-list-row" data-sidebar-actions={onTogglePin ? "" : undefined}
    data-archive-open={open || undefined} data-renaming={renaming || undefined}
    onContextMenu={event => { if (!renaming) contextMenu(event); }}
    onKeyDown={event => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        onOpenChange(false);
        event.currentTarget.querySelector("a")?.focus();
      }
    }}
    onClickCapture={event => {
      if (longPress.consumeClick(event)) return;
      if (!suppressClick.current || !event.detail) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    }}
    onPointerDownCapture={() => { suppressClick.current = false; }}
    onPointerDown={event => { if (!renaming) longPress.onPointerDown(event); }}
    onPointerMove={longPress.onPointerMove} onPointerUp={longPress.onPointerUp} onPointerCancel={longPress.onPointerCancel} onTouchEnd={longPress.onTouchEnd}>
    <div className="task-list-row-link" onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={() => { gesture.current = null; }}
      onDragStart={event => {
        if (gesture.current) event.preventDefault();
      }}>
      {link}
    </div>
    {onTogglePin && !renaming && <div className="task-list-row-actions">
      <button type="button" id={pinId} className="quiet" aria-label={pinLabel} title={pinLabel} onClick={onTogglePin}>
        <PinIcon size={15} aria-hidden="true" />
      </button>
      {onArchive && <button type="button" className="quiet" disabled={disabled} onClick={onArchive}
        aria-label={archiveLabel} title={archiveLabel}>
        <Archive size={15} aria-hidden="true" />
      </button>}
    </div>}
    {onArchive && <button type="button" className="task-list-row-archive" disabled={disabled} onClick={onArchive}
      aria-label={canArchive === false ? "归档（有待处理派发）" : "归档"}>
      归档{canArchive === false && <small>有待处理项</small>}
    </button>}
    <DropdownMenu modal={false} onOpenChange={open => {
      if (open) renameSelected.current = false;
    }}>
      <DropdownMenuTrigger type="button" id={pinId ? `${pinId}.menu` : undefined}
        className="task-list-row-menu quiet" aria-label="任务操作">
        <Ellipsis size={16} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-max min-w-40"
        finalFocus={() => !renameSelected.current}>
        <MenuEntries groups={groups()} onSelect={entry => { renameSelected.current = entry.key === "rename"; }} />
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
