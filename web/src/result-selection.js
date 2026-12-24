import { useLayoutEffect, useMemo } from "react";
import { isValidSourceRange } from "../../src/handoff.ts";

function readResultSelection(container) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const domRange = selection.getRangeAt(0);
  function position(node, index) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const pre = element?.closest("pre.result[data-source-start]");
    const result = pre?.closest("[data-result-body]") ?? element?.closest("[data-rendered-result]");
    if (!result || !container?.contains(result)) return null;
    if (!pre) return { result, resultId: result.dataset.renderedResult };
    const prefix = document.createRange();
    prefix.selectNodeContents(pre);
    prefix.setEnd(node, index);
    const local = prefix.toString().length;
    return { result, resultId: result.dataset.resultBody, offset: Number(pre.dataset.sourceStart) + local };
  }
  const first = position(domRange.startContainer, domRange.startOffset);
  const last = position(domRange.endContainer, domRange.endOffset);
  if (!first || !last || first.resultId !== last.resultId) return null;
  const selected = { resultId: first.resultId, domRange: domRange.cloneRange(), container };
  if (first.offset === undefined && last.offset === undefined) {
    const blocks = first.result.closest(".dispatch-messages");
    if (first.result !== last.result && (!blocks?.contains(last.result) ||
      Array.from(blocks.querySelectorAll("[data-activity-id]")).some(node => domRange.intersectsNode(node)))) return null;
    const text = selection.toString();
    return text.trim() ? { ...selected, text } : null;
  }
  if (first.result !== last.result) return null;
  const sourceText = Array.from(first.result.querySelectorAll("pre.result[data-source-start]"), pre => pre.textContent).join("");
  const sourceRange = { start: first.offset, end: last.offset };
  return isValidSourceRange(sourceText, sourceRange)
    ? { ...selected, range: sourceRange, text: sourceText.slice(sourceRange.start, sourceRange.end) } : null;
}

function createResultSelectionStore(viewport) {
  const listeners = new Set();
  let selected = null;
  let frame = null;
  function publish(next) {
    if (selected === next) return;
    selected = next;
    for (const listener of listeners) listener();
  }
  function retainsSelection(id) {
    const active = document.activeElement;
    return (active?.dataset.quoteResult === id || active?.closest("[data-selection-result]")?.dataset.selectionResult === id) &&
      document.getSelection()?.isCollapsed;
  }
  function selectionChanged() {
    if (frame === null) frame = requestAnimationFrame(() => {
      frame = null;
      const next = readResultSelection(viewport.current);
      if (!next && selected && retainsSelection(selected.resultId)) return;
      publish(next);
    });
  }
  function focusChanged() {
    if (selected && document.getSelection()?.isCollapsed) selectionChanged();
  }
  return {
    getSelection: () => selected,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // The selection as it is now, for a context menu opened before the next frame publishes it.
    liveSelection() {
      const live = readResultSelection(viewport.current);
      if (live) publish(live);
      return live;
    },
    selectionFor(id) {
      const live = readResultSelection(viewport.current);
      if (live) publish(live);
      const selection = live ?? (retainsSelection(id) ? selected : null);
      return selection?.resultId === id ? selection.range : null;
    },
    clearSelection() {
      if (readResultSelection(viewport.current)) document.getSelection()?.removeAllRanges();
      publish(null);
      document.dispatchEvent(new Event("windrose:selection-release"));
    },
    listen() {
      document.addEventListener("selectionchange", selectionChanged);
      document.addEventListener("focusin", focusChanged);
      document.addEventListener("focusout", focusChanged);
      return () => {
        document.removeEventListener("selectionchange", selectionChanged);
        document.removeEventListener("focusin", focusChanged);
        document.removeEventListener("focusout", focusChanged);
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
      };
    },
  };
}

export function useResultSelection(viewport, taskId) {
  const store = useMemo(() => createResultSelectionStore(viewport), [taskId, viewport]);
  useLayoutEffect(() => taskId ? store.listen() : undefined, [store, taskId]);
  return store;
}
