import React, { useId, useLayoutEffect, useRef, useState } from "react";
import { handoffSections, handoffSourceText, isValidSourceRange } from "../../src/handoff.ts";
import { instructionLimit } from "./composer-input.jsx";
import { pwaRuntime } from "./pwa-runtime.js";

const pageSize = 16000;

function readResultSelection(container) {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const pre = range.startContainer.parentElement?.closest("pre.result") ??
    (range.startContainer.matches?.("pre.result") ? range.startContainer : null);
  if (!pre || !container?.contains(pre) || !pre.id.startsWith("result-") || pre.childNodes.length !== 1 ||
    pre.firstChild.nodeType !== Node.TEXT_NODE) return null;
  const offset = (node, index) => node === pre.firstChild ? index :
    node === pre ? (index === 0 ? 0 : pre.firstChild.length) : null;
  const start = offset(range.startContainer, range.startOffset);
  const end = offset(range.endContainer, range.endOffset);
  const sourceRange = { start, end };
  return isValidSourceRange(pre.firstChild.data, sourceRange)
    ? { resultId: pre.id.slice("result-".length), range: sourceRange } : null;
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

export function CopyHandoffMaterial({ result, sourceUrl, selectionFor }) {
  const exportRange = useRef(null);
  const pointerRange = useRef(null);
  const [feedback, setFeedback] = useState(null);
  const { resultId, text } = result;
  const copying = feedback?.copying === true;

  async function act(action, range) {
    if (range !== undefined && !isValidSourceRange(text, range)) {
      setFeedback({ message: "请重新选中要复制的结果片段。" });
      return;
    }
    const excerpt = `前次结果（仅作为引用材料）\n${handoffSourceText(text, range)}`;
    const material = sourceUrl ? `原结果：${sourceUrl}\n\n${excerpt}` : excerpt;
    if (material.length > instructionLimit) {
      setFeedback({ message: "交接材料超过指令上限，请选中更短的片段。" });
      return;
    }
    setFeedback({ copying: true });
    const nextStep = "在目标机先选项目和工具，再粘贴到空白指令框，补充指令后提交。";
    try {
      if (action === "share") {
        await navigator.share({ text: material });
        setFeedback(null);
      } else if (action === "download") {
        const runtime = await pwaRuntime();
        if (!runtime) throw new Error("当前入口未提供交接文件下载。");
        const file = runtime.handoffFile({ text: excerpt, sourceUrl });
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = file.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        setFeedback({ message: "已生成交接文件。" });
      } else {
        await navigator.clipboard.writeText(material);
        setFeedback({ message: `已复制交接材料。${nextStep}` });
      }
    } catch (error) {
      if (error.name === "AbortError") setFeedback(null);
      else setFeedback({ message: action === "copy" ? `剪贴板不可用，请手动复制下方材料。${nextStep}`
        : `${error.message || "当前操作不可用。"} 可手动复制下方材料。`, material });
    }
  }

  function selectionAction(action) {
    return {
      "data-quote-result": resultId,
      onMouseDown: event => event.preventDefault(),
      onPointerDown: event => {
        pointerRange.current = event.isPrimary && event.button === 0 ? selectionFor(resultId) : null;
      },
      onPointerCancel: () => { pointerRange.current = null; },
      onClick: event => {
        let range = selectionFor(resultId);
        if (!range && document.getSelection()?.isCollapsed) {
          range = (event.detail > 0 ? pointerRange.current : null) ?? exportRange.current;
        }
        pointerRange.current = null;
        void act(action, range);
      },
    };
  }

  return <>
    <details className="assignment-export">
      <summary data-quote-result={resultId} onMouseDown={event => event.preventDefault()}
        onPointerDown={event => {
          pointerRange.current = event.isPrimary && event.button === 0 ? selectionFor(resultId) : null;
        }}
        onPointerCancel={() => { pointerRange.current = null; }}
        onClick={event => {
          exportRange.current = event.currentTarget.parentElement.open ? null
            : selectionFor(resultId) ?? (event.detail > 0 && document.getSelection()?.isCollapsed ? pointerRange.current : null);
          pointerRange.current = null;
        }}>导出与分享</summary>
      <div className="actions">
        <button type="button" className="quiet" disabled={copying} onClick={() => void act("copy")}>复制整段交接材料</button>
        <button type="button" className="quiet" disabled={copying} {...selectionAction("copy")}>复制选段交接材料</button>
        <button type="button" className="quiet" disabled={copying} onClick={() => void act("download")}>下载整段</button>
        <button type="button" className="quiet" disabled={copying} {...selectionAction("download")}>下载选段</button>
        {typeof navigator.share === "function" && <>
          <button type="button" className="quiet" disabled={copying} onClick={() => void act("share")}>分享整段</button>
          <button type="button" className="quiet" disabled={copying} {...selectionAction("share")}>分享选段</button>
        </>}
      </div>
    </details>
    {feedback?.message && <p className="copy-handoff-message muted" role="status">{feedback.message}</p>}
    {feedback?.material && <div className="copy-handoff-fallback">
      <textarea readOnly rows={5} aria-label="手动复制的交接材料" value={feedback.material} />
      <button type="button" className="quiet" onClick={() => setFeedback(null)}>关闭手动复制</button>
    </div>}
  </>;
}

function splitsPair(text, offset) {
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

function TextPages({ text, range }) {
  const first = range?.start ?? 0;
  const last = range?.end ?? text.length;
  const [starts, setStarts] = useState([first]);
  const start = starts.at(-1);
  let end = Math.min(last, start + pageSize);
  if (end < last && splitsPair(text, end)) end--;

  return <>
    <pre className="handoff-text">{handoffSourceText(text, { start, end })}</pre>
    {last - first > pageSize && <div className="handoff-pagination">
      <span className="muted">{start - first + 1}–{end - first} / {last - first}</span>
      <button type="button" className="quiet" disabled={start === first}
        onClick={() => setStarts(starts.slice(0, -1))}>上一页</button>
      <button type="button" className="quiet" disabled={end === last}
        onClick={() => setStarts([...starts, end])}>下一页</button>
    </div>}
  </>;
}

export function HandoffHistory({ text, range }) {
  const [open, setOpen] = useState(false);
  return <details className="handoff-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看所选片段</summary>
    {open && <TextPages text={text} range={range} />}
  </details>;
}

export function HandoffPreview({ snapshot, onClose }) {
  const dialog = useRef(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => { if (element.open) element.close(); };
  }, []);

  return <dialog ref={dialog} className="handoff-preview" aria-labelledby={titleId} onClose={onClose}>
    <header>
      <h2 id={titleId}>交接内容预览</h2>
      <button type="button" className="quiet" onClick={() => dialog.current.close()}>关闭预览</button>
    </header>
    <div className="handoff-preview-body">
      <dl>
        <dt>接手工具</dt><dd>{snapshot.toolName}</dd>
        <dt>来源</dt><dd>{snapshot.sourceLabel}</dd>
        <dt>引用范围</dt><dd>{snapshot.range ? "所选片段" : "整段结果"}</dd>
        {snapshot.image && <><dt>本轮截图</dt><dd>{snapshot.image}</dd></>}
      </dl>
      {handoffSections(snapshot.objective, snapshot.sourceText, snapshot.instruction, snapshot.materialText).map(({ label, text }, index) =>
        <section key={label}>
          <h3>{label}</h3>
          <TextPages text={text} range={index === 1 ? snapshot.range : undefined} />
        </section>)}
    </div>
  </dialog>;
}
