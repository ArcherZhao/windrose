import React, { useRef } from "react";
import Archive from "lucide-react/icons/archive";
import Ellipsis from "lucide-react/icons/ellipsis";
import Pin from "lucide-react/icons/pin";
import PinOff from "lucide-react/icons/pin-off";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";

export function TaskListRow({ href, title, current, onNavigate, onArchive, canArchive, busy, open, onOpenChange,
  children, taskLink, pinId, pinned, onTogglePin }) {
  const gesture = useRef(null);
  const suppressClick = useRef(false);
  const disabled = busy || canArchive === false;
  const archiveLabel = canArchive === false ? "归档（有待处理项）" : "归档";
  const pinLabel = pinned ? "取消置顶" : "置顶";
  const PinIcon = pinned ? PinOff : Pin;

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

  const link = taskLink ?? <a href={href} className="task-link" onClick={onNavigate}
    aria-current={current ? "page" : undefined} title={title}>{children}</a>;
  if (!onArchive && !onTogglePin) return link;
  return <div className="task-list-row" data-sidebar-actions={onTogglePin ? "" : undefined}
    data-archive-open={open || undefined}
    onKeyDown={event => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        onOpenChange(false);
        event.currentTarget.querySelector("a")?.focus();
      }
    }}
    onClickCapture={event => {
      if (!suppressClick.current || !event.detail) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    }}
    onPointerDownCapture={() => { suppressClick.current = false; }}>
    <div className="task-list-row-link" onPointerDown={start} onPointerMove={move} onPointerUp={finish}
      onPointerCancel={() => { gesture.current = null; }}
      onDragStart={event => {
        if (gesture.current) event.preventDefault();
      }}>
      {link}
    </div>
    {onTogglePin && <div className="task-list-row-actions">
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
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger type="button" id={pinId ? `${pinId}.menu` : undefined}
        className="task-list-row-menu quiet" aria-label="任务操作">
        <Ellipsis size={16} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {onTogglePin && <DropdownMenuItem onClick={onTogglePin}>{pinLabel}</DropdownMenuItem>}
        {onArchive && <DropdownMenuItem disabled={disabled} onClick={onArchive}>{archiveLabel}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}
