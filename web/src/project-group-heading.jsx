import React from "react";
import Ellipsis from "lucide-react/icons/ellipsis";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "./components/ui/dropdown-menu.tsx";
import { MenuEntries, openContextMenu, useLongPressMenu } from "./context-menu.jsx";

// A sidebar project heading whose context menu (or touch long-press) offers the
// project's actions. The "⋯" button opens the same list for the keyboard.
// With `reorder`, a mouse can also drag the heading; touch keeps its long-press for the menu.
export function ProjectGroupHeading({ as: Tag = "h2", newTask, manage, organize, reorder, children }) {
  const groups = () => [[
    newTask && { key: "new-task", label: "新建任务", onSelect: newTask },
    organize && { key: "organize", label: "让 PA 整理此项目", onSelect: organize },
    manage && { key: "manage", label: "管理此项目…", onSelect: manage },
  ], reorder && [
    { key: "move-up", label: "上移项目", disabled: !reorder.up, onSelect: reorder.up },
    { key: "move-down", label: "下移项目", disabled: !reorder.down, onSelect: reorder.down },
  ]];
  const longPress = useLongPressMenu(groups, { label: "项目操作" });
  return <Tag className="group-heading" onContextMenu={event => openContextMenu(event, groups, { label: "项目操作" })}
    onDragStart={reorder?.onDragStart} onDragEnd={reorder?.onDragEnd} data-reorderable={reorder ? "" : undefined}
    onPointerDown={event => {
      event.currentTarget.draggable = Boolean(reorder) && event.pointerType === "mouse";
      longPress.onPointerDown(event);
    }} onPointerMove={longPress.onPointerMove}
    onPointerUp={longPress.onPointerUp} onPointerCancel={longPress.onPointerCancel} onTouchEnd={longPress.onTouchEnd}
    onClickCapture={longPress.consumeClick}>
    {children}
    {(newTask || manage || organize || reorder) && <DropdownMenu modal={false}>
      <DropdownMenuTrigger type="button" className="group-heading-menu quiet" aria-label="项目操作">
        <Ellipsis size={16} aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-max min-w-40">
        <MenuEntries groups={groups()} />
      </DropdownMenuContent>
    </DropdownMenu>}
  </Tag>;
}
