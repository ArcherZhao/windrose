import React, { useLayoutEffect, useRef, useState } from "react";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";

function loadWidth(key, fallback, min, max) {
  try {
    const width = Number(localStorage.getItem(key));
    if (Number.isInteger(width) && width >= min && width <= max) return width;
  } catch {}
  return fallback;
}

function saveWidth(key, width) {
  try { localStorage.setItem(key, String(width)); } catch {}
}

/** Drag and keyboard resizing for a side column. `edge` is the side of the column that moves. */
export function ResizeHandle({ storageKey, defaultWidth, min, max, limit, edge, className, label, controls, onWidth }) {
  const drag = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [preferredWidth, setPreferredWidth] = useState(() => loadWidth(storageKey, defaultWidth, min, max));
  const clamp = width => Math.max(min, Math.min(limit, Math.round(width)));
  const width = clamp(preferredWidth);
  const direction = edge === "right" ? 1 : -1;

  useLayoutEffect(() => onWidth(width), [width]);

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
    const nextWidth = clamp(active.startWidth + (event.clientX - active.startX) * direction);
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
    else saveWidth(storageKey, active.width);
  }

  function resizeWithKeyboard(event) {
    if (drag.current) return;
    // The arrows move the edge, so they mean the opposite for a column on the right.
    const widths = [
      [shortcuts.narrowSidebar, width - 16 * direction], [shortcuts.widenSidebar, width + 16 * direction],
      [shortcuts.minSidebar, min], [shortcuts.maxSidebar, limit],
    ];
    const match = widths.find(([shortcut]) => matchesShortcut(event, shortcut));
    if (!match) return;
    event.preventDefault();
    const nextWidth = clamp(match[1]);
    if (nextWidth === width) return;
    setPreferredWidth(nextWidth);
    saveWidth(storageKey, nextWidth);
  }

  return <div className={`resize-handle ${className}`} role="separator" tabIndex={0}
    aria-label={label} aria-controls={controls} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={limit} aria-valuenow={width}
    data-dragging={dragging || undefined} onKeyDown={resizeWithKeyboard}
    onPointerDown={start} onPointerMove={move} onPointerUp={finish}
    onPointerCancel={finish} onLostPointerCapture={finish} />;
}
