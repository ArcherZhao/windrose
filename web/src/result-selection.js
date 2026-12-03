import { useLayoutEffect, useRef, useState } from "react";
import { isValidSourceRange } from "../../src/handoff.ts";

function readResultSelection(container) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  function position(node, index) {
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    const pre = element?.closest("pre.result[data-source-start]");
    const result = pre?.closest("[data-result-body]");
    if (!result || !container?.contains(result)) return null;
    const prefix = document.createRange();
    prefix.selectNodeContents(pre);
    prefix.setEnd(node, index);
    const local = prefix.toString().length;
    return { result, offset: Number(pre.dataset.sourceStart) + local };
  }
  const first = position(range.startContainer, range.startOffset);
  const last = position(range.endContainer, range.endOffset);
  if (!first || !last || first.result !== last.result) return null;
  const sourceText = Array.from(first.result.querySelectorAll("pre.result[data-source-start]"), pre => pre.textContent).join("");
  const sourceRange = { start: first.offset, end: last.offset };
  return isValidSourceRange(sourceText, sourceRange)
    ? { resultId: first.result.dataset.resultBody, range: sourceRange } : null;
}

export function useResultSelection(viewport, taskId) {
  const selected = useRef(null);
  const [resultId, setResultId] = useState(null);

  useLayoutEffect(() => {
    selected.current = null;
    setResultId(null);
    if (!taskId) return;

    function updateSelection() {
      const next = readResultSelection(viewport.current);
      // A keyboard user can move focus from the selection onto its quote button.
      if (!next && selected.current &&
        document.activeElement?.dataset.quoteResult === selected.current.resultId &&
        document.getSelection()?.isCollapsed) return;
      const previousId = selected.current?.resultId ?? null;
      selected.current = next;
      const nextId = next?.resultId ?? null;
      if (previousId !== nextId) setResultId(nextId);
    }

    document.addEventListener("selectionchange", updateSelection);
    return () => document.removeEventListener("selectionchange", updateSelection);
  }, [taskId, viewport]);

  function selectionFor(id) {
    const current = readResultSelection(viewport.current);
    const selection = current ?? (document.activeElement?.dataset.quoteResult === id &&
      document.getSelection()?.isCollapsed ? selected.current : null);
    return selection?.resultId === id ? selection.range : null;
  }

  return { resultId, selectionFor };
}
