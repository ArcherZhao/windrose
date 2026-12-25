import React from "react";
import { openContextMenu, useLongPressMenu } from "./context-menu.jsx";

// A sidebar project heading whose context menu (or touch long-press) offers the
// project's actions. The visible "+" button stays the keyboard path.
export function ProjectGroupHeading({ as: Tag = "h2", newTask, manage, organize, children }) {
  const groups = () => [[
    newTask && { key: "new-task", label: "新建任务", onSelect: newTask },
    organize && { key: "organize", label: "让 PA 整理此项目", onSelect: organize },
    manage && { key: "manage", label: "管理此项目…", onSelect: manage },
  ]];
  const longPress = useLongPressMenu(groups, { label: "项目操作" });
  return <Tag className="group-heading" onContextMenu={event => openContextMenu(event, groups, { label: "项目操作" })}
    onPointerDown={longPress.onPointerDown} onPointerMove={longPress.onPointerMove}
    onPointerUp={longPress.onPointerUp} onPointerCancel={longPress.onPointerCancel} onTouchEnd={longPress.onTouchEnd}
    onClickCapture={longPress.consumeClick}>{children}</Tag>;
}
