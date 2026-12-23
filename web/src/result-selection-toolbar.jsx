import React, { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import Copy from "lucide-react/icons/copy";
import Quote from "lucide-react/icons/quote";
import { Button } from "./components/ui/button";
import { cancelViewportLayout, scheduleViewportLayout } from "./viewport-layout.js";
import "./result-selection-toolbar.css";

export function ResultSelectionToolbar({ store, canShow, onQuote, onCopy, onExternal, disabled, canQuoteText }) {
  const toolbar = useRef(null);
  const currentSelection = useSyncExternalStore(store.subscribe, store.getSelection);
  const selection = currentSelection && canShow(currentSelection.resultId) ? currentSelection : null;
  const selectionRef = useRef(selection);
  useLayoutEffect(() => { selectionRef.current = selection; }, [selection]);
  const activeContainer = selection?.container ?? null;
  const resultId = selection?.resultId;
  useLayoutEffect(() => {
    if (resultId) return () => document.dispatchEvent(new Event("windrose:selection-release"));
  }, [resultId]);

  function position() {
    const active = selectionRef.current;
    const element = toolbar.current;
    if (!active || !element) return;
    const viewport = window.visualViewport;
    const { container, domRange } = active;
    const gutter = 8;
    const gap = 8;

    const rect = domRange.getBoundingClientRect();
    const clip = container.getBoundingClientRect();
    const left = (viewport?.offsetLeft ?? 0) + gutter;
    const top = (viewport?.offsetTop ?? 0) + gutter;
    const right = left + (viewport?.width ?? document.documentElement.clientWidth) - 2 * gutter;
    const bottom = top + (viewport?.height ?? document.documentElement.clientHeight) - 2 * gutter;
    const selectionLeft = Math.max(left, clip.left, rect.left);
    const selectionRight = Math.min(right, clip.right, rect.right);
    const selectionTop = Math.max(top, clip.top, rect.top);
    const selectionBottom = Math.min(bottom, clip.bottom, rect.bottom);
    const visible = selectionRight > selectionLeft && selectionBottom > selectionTop;
    element.style.visibility = visible ? "visible" : "hidden";
    if (!visible) return;

    element.style.maxWidth = `${right - left}px`;
    const { width, height } = element.getBoundingClientRect();
    const x = (selectionLeft + selectionRight - width) / 2;
    const above = selectionTop - height - gap;
    const y = above >= top ? above : selectionBottom + gap;
    element.style.left = `${Math.max(left, Math.min(x, right - width))}px`;
    element.style.top = `${Math.max(top, Math.min(y, bottom - height))}px`;
  }

  const positionRef = useRef(position);
  useLayoutEffect(() => { positionRef.current = position; }, [position]);

  useLayoutEffect(() => {
    if (!selection) return;
    positionRef.current();
  }, [selection]);

  useLayoutEffect(() => {
    const element = toolbar.current;
    if (!activeContainer || !element) return;
    const viewport = window.visualViewport;
    const runPosition = () => positionRef.current();
    const schedule = () => scheduleViewportLayout(runPosition, { anchored: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(activeContainer);
    observer.observe(element);
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    viewport?.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      cancelViewportLayout(runPosition);
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      viewport?.removeEventListener("resize", schedule);
    };
  }, [activeContainer]);

  const hasSelection = Boolean(selection);
  useLayoutEffect(() => {
    if (!hasSelection) return;
    function close(event) {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      store.clearSelection();
    }
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [hasSelection, store]);

  if (!selection) return null;
  return <div ref={toolbar} className="result-selection-toolbar" role="toolbar" aria-label="选段操作" data-selection-result={selection.resultId}
    onPointerDown={event => { if (event.isPrimary && event.button === 0) event.preventDefault(); }}>
    <Button type="button" variant="ghost" size="sm" data-quote-result={selection.resultId}
      disabled={disabled || (!selection.range && !canQuoteText)} onClick={() => onQuote(selection)}>
      <Quote aria-hidden="true" />引用选段
    </Button>
    {onExternal && selection.range && <Button type="button" variant="ghost" size="sm" onClick={() => { onExternal(selection); store.clearSelection(); }}>交给其他工作机</Button>}
    <Button type="button" variant="ghost" size="sm" data-quote-result={selection.resultId} onClick={() => {
      onCopy(selection.text);
      store.clearSelection();
    }}>
      <Copy aria-hidden="true" />复制
    </Button>
  </div>;
}
