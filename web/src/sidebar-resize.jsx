import React, { useLayoutEffect, useRef, useState } from "react";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";

const savedWidthKey = "windrose.sidebar.width";
const defaultWidth = 264;
const minWidth = 192;
const maxWidth = 420;

function loadWidth() {
  try {
    const width = Number(localStorage.getItem(savedWidthKey));
    if (Number.isInteger(width) && width >= minWidth && width <= maxWidth) return width;
  } catch {}
  return defaultWidth;
}

function saveWidth(width) {
  try { localStorage.setItem(savedWidthKey, String(width)); } catch {}
}

export function SidebarResize() {
  const handle = useRef(null);
  const drag = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [preferredWidth, setPreferredWidth] = useState(loadWidth);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const limit = Math.max(minWidth, Math.min(maxWidth, Math.floor(viewportWidth * .36)));
  const clamp = width => Math.max(minWidth, Math.min(limit, Math.round(width)));
  const width = clamp(preferredWidth);

  useLayoutEffect(() => {
    const update = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  useLayoutEffect(() => {
    handle.current.parentElement.style.setProperty("--sidebar-width", `${width}px`);
  }, [width]);

  function start(event) {
    if (event.button !== 0 || drag.current) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId, startX: event.clientX, startWidth: width, startPreferredWidth: preferredWidth, width,
    };
    setDragging(true);
  }

  function move(event) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    const nextWidth = clamp(active.startWidth + event.clientX - active.startX);
    if (nextWidth === active.width) return;
    active.width = nextWidth;
    setPreferredWidth(nextWidth);
  }

  function finish(event) {
    const active = drag.current;
    if (active?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (active.width === active.startWidth) setPreferredWidth(active.startPreferredWidth);
    else saveWidth(active.width);
  }

  function resizeWithKeyboard(event) {
    if (drag.current) return;
    const widths = [
      [shortcuts.narrowSidebar, width - 16], [shortcuts.widenSidebar, width + 16],
      [shortcuts.minSidebar, minWidth], [shortcuts.maxSidebar, limit],
    ];
    const match = widths.find(([shortcut]) => matchesShortcut(event, shortcut));
    if (!match) return;
    event.preventDefault();
    const nextWidth = clamp(match[1]);
    if (nextWidth === width) return;
    setPreferredWidth(nextWidth);
    saveWidth(nextWidth);
  }

  return <div ref={handle} className="sidebar-resize" role="separator" tabIndex={0}
    aria-label="调整任务侧栏宽度" aria-controls="task-sidebar" aria-orientation="vertical"
    aria-valuemin={minWidth} aria-valuemax={limit} aria-valuenow={width}
    data-dragging={dragging || undefined} onKeyDown={resizeWithKeyboard}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={finish} onLostPointerCapture={finish} />;
}
