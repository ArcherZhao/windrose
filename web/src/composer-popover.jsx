import React, { useEffect, useLayoutEffect, useRef } from "react";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";

const gutter = 10;
const gap = 6;

export function ComposerPopover({ anchor, aboveAnchor, children, className = "", id, label, kind, onClose, initialFocus }) {
  const panel = useRef(null);
  const dismiss = useRef(onClose);
  useLayoutEffect(() => { dismiss.current = onClose; }, [onClose]);

  useLayoutEffect(() => {
    const element = panel.current;
    const trigger = anchor.current;
    if (!trigger) return;
    const viewport = window.visualViewport;
    const position = () => {
      const rect = trigger.getBoundingClientRect();
      const left = (viewport?.offsetLeft ?? 0) + gutter;
      const top = (viewport?.offsetTop ?? 0) + gutter;
      const right = left + (viewport?.width ?? document.documentElement.clientWidth) - (2 * gutter);
      const bottom = top + (viewport?.height ?? document.documentElement.clientHeight) - (2 * gutter);
      const availableWidth = Math.max(1, right - left);
      const narrow = availableWidth < 580;
      const width = Math.min(availableWidth, kind === "menu" ? 232 : kind === "model" ? 390 : Math.max(300, rect.width));
      const aboveEdge = Math.min(rect.top, aboveAnchor?.current?.getBoundingClientRect().top ?? rect.top);
      const above = aboveEdge - top - gap;
      const below = bottom - rect.bottom - gap;
      const minimum = kind === "files" ? 96 : 128;
      const modelFitsAbove = kind === "model" && above >= 64;
      const useBottom = !modelFitsAbove && Math.max(above, below) < minimum;
      const useAbove = modelFitsAbove || above >= minimum || above > below;
      const limit = useBottom ? bottom - top : useAbove ? above : below;

      element.style.width = `${useBottom && narrow ? availableWidth : width}px`;
      element.style.maxHeight = `${Math.max(1, Math.min(kind === "files" ? 255 : 370, limit))}px`;
      element.style.left = `${useBottom && narrow ? left : Math.max(left, Math.min(rect.left, right - width))}px`;
      element.style.top = useBottom || useAbove ? "auto" : `${Math.max(top, rect.bottom + gap)}px`;
      element.style.bottom = useBottom || useAbove
        ? `${window.innerHeight - (useBottom ? bottom : Math.min(bottom, aboveEdge - gap))}px` : "auto";
    };

    const queuePosition = () => scheduleViewportLayout(position, { anchored: true });
    position();
    element.showPopover?.();
    initialFocus?.current?.focus({ preventScroll: true });
    const resizeObserver = new ResizeObserver(queuePosition);
    resizeObserver.observe(trigger);
    const toolbar = trigger.closest(".dispatch-target-fields, .composer-toolbar");
    if (toolbar) resizeObserver.observe(toolbar);
    if (aboveAnchor?.current) resizeObserver.observe(aboveAnchor.current);
    queuePosition();
    window.addEventListener("resize", queuePosition);
    window.addEventListener("scroll", queuePosition, true);
    viewport?.addEventListener("resize", queuePosition);
    viewport?.addEventListener("scroll", queuePosition);
    return () => {
      resizeObserver.disconnect();
      cancelViewportLayout(position);
      window.removeEventListener("resize", queuePosition);
      window.removeEventListener("scroll", queuePosition, true);
      viewport?.removeEventListener("resize", queuePosition);
      viewport?.removeEventListener("scroll", queuePosition);
    };
  }, [anchor, aboveAnchor, kind, initialFocus]);

  useEffect(() => {
    function onPointerDown(event) {
      if (!panel.current?.contains(event.target) && !anchor.current?.contains(event.target)) dismiss.current(false);
    }
    function onKeyDown(event) {
      if (event.defaultPrevented || event.isComposing || !matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true })) return;
      event.preventDefault();
      dismiss.current(true);
    }
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [anchor]);

  return <div className={`composer-popover ${className}`} ref={panel} id={id} role="group"
    aria-label={label} popover="manual">
    {children}
  </div>;
}
