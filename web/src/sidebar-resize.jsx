import React, { useLayoutEffect, useState } from "react";
import { ResizeHandle } from "./resize-handle.jsx";

const minWidth = 192;
const maxWidth = 420;

export function SidebarResize() {
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useLayoutEffect(() => {
    const update = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);
  return <ResizeHandle className="sidebar-resize" storageKey="windrose.sidebar.width" defaultWidth={264}
    min={minWidth} max={maxWidth} limit={Math.max(minWidth, Math.min(maxWidth, Math.floor(viewportWidth * .36)))}
    edge="right" label="调整任务侧栏宽度" controls="task-sidebar"
    onWidth={width => document.querySelector(".workspace-shell")?.style.setProperty("--sidebar-width", `${width}px`)} />;
}
