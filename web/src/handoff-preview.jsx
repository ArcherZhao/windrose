import React, { useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import Ellipsis from "lucide-react/icons/ellipsis";
import { handoffSections, handoffSourceText, isValidSourceRange } from "../../src/handoff.ts";
import { Button } from "./components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { instructionLimit } from "./composer-draft.js";
import { pwaRuntime } from "./pwa-runtime.js";

const pageSize = 16000;

async function downloadHandoffMaterial(excerpt, sourceUrl) {
  const runtime = await pwaRuntime();
  if (!runtime) throw new Error("当前入口未提供交接文件下载。");
  const file = runtime.handoffFile({ text: excerpt, sourceUrl });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = file.name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function AssignmentMoreMenu({ result, sourceUrl, selectionFor, onOpenEvidence, evidenceOpen, actionsRef, onMove, children }) {
  const [exportRange, setExportRange] = useState(null);
  const trigger = useRef(null);
  const movingToEvidence = useRef(false);
  const pointerRange = useRef(null);
  const [feedback, setFeedback] = useState(null);
  const { resultId, text } = result ?? {};
  const copying = feedback?.copying === true;

  async function act(action, range) {
    if (range !== undefined && !isValidSourceRange(text, range)) {
      setFeedback({ error: true, message: "请重新选中要复制的结果片段。" });
      return;
    }
    const excerpt = `前次结果（仅作为引用材料）\n${handoffSourceText(text, range)}`;
    const material = sourceUrl ? `原结果：${sourceUrl}\n\n${excerpt}` : excerpt;
    if (material.length > instructionLimit) {
      setFeedback({ error: true, message: "交接材料超过指令上限，请选中更短的片段。" });
      return;
    }
    setFeedback({ copying: true });
    const nextStep = "在目标机先选项目和工具，再粘贴到空白指令框，补充指令后提交。";
    try {
      if (action === "share") {
        await navigator.share({ text: material });
        setFeedback(null);
      } else if (action === "download") {
        await downloadHandoffMaterial(excerpt, sourceUrl);
        setFeedback({ message: "已生成交接文件。" });
      } else {
        await navigator.clipboard.writeText(material);
        setFeedback({ message: `已复制交接材料。${nextStep}` });
      }
    } catch (error) {
      if (action === "share" && error.name === "AbortError") setFeedback(null);
      else setFeedback({ error: true, message: action === "copy" ? `剪贴板不可用，请手动复制下方材料。${nextStep}`
        : `${error.message || "当前操作不可用。"} 可手动复制下方材料。`, material });
    }
  }

  const canShare = typeof navigator.share === "function";
  // The reply's context menu reuses these exports and the evidence panel.
  useImperativeHandle(actionsRef, () => ({
    canShare, busy: copying,
    act: (action, range) => void act(action, range),
    openEvidence: () => {
      movingToEvidence.current = !evidenceOpen;
      onOpenEvidence(trigger.current);
    },
  }));
  const menu = <DropdownMenu modal={false} onOpenChange={(open, { event }) => {
    if (open) {
      movingToEvidence.current = false;
      if (resultId) {
        const pointerSelection = event instanceof KeyboardEvent ? null : pointerRange.current;
        setExportRange(selectionFor(resultId) ?? pointerSelection);
      }
    }
    pointerRange.current = null;
  }}>
    <DropdownMenuTrigger ref={trigger} aria-label="更多" title="更多" data-quote-result={resultId}
      render={<Button type="button" variant="ghost" size="icon-xs" className="reply-action" />}
      onPointerDown={event => {
        pointerRange.current = resultId && event.isPrimary && event.button === 0 ? selectionFor(resultId) : null;
      }}
      onPointerCancel={() => { pointerRange.current = null; }}>
      <Ellipsis size={15} aria-hidden="true" />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" side="top" className="min-w-40 w-max" finalFocus={() => !movingToEvidence.current}>
      {result && <>
        <DropdownMenuItem disabled={copying} onClick={() => void act("copy")}>复制整段交接材料</DropdownMenuItem>
        <DropdownMenuItem disabled={copying} onClick={() => void act("download")}>下载整段</DropdownMenuItem>
        {canShare && <DropdownMenuItem disabled={copying} onClick={() => void act("share")}>分享整段</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={copying || !exportRange} onClick={() => void act("copy", exportRange)}>复制选段交接材料</DropdownMenuItem>
        <DropdownMenuItem disabled={copying || !exportRange} onClick={() => void act("download", exportRange)}>下载选段</DropdownMenuItem>
        {canShare && <DropdownMenuItem disabled={copying || !exportRange}
          onClick={() => void act("share", exportRange)}>分享选段</DropdownMenuItem>}
        <DropdownMenuSeparator />
      </>}
      {onOpenEvidence && <DropdownMenuItem onClick={() => {
        movingToEvidence.current = !evidenceOpen;
        onOpenEvidence(trigger.current);
      }}>交付核对</DropdownMenuItem>}
      {onMove && <>
        {(result || onOpenEvidence) && <DropdownMenuSeparator />}
        <DropdownMenuItem onClick={onMove}>将本会话移到任务…</DropdownMenuItem>
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;

  return <>
    {children(menu)}
    {feedback?.message && <div className="reply-handoff-feedback">
      {feedback.error ? <InlineNotice>{feedback.message}</InlineNotice>
        : <p className="muted" role="status">{feedback.message}</p>}
      {feedback.material && <>
        <textarea readOnly rows={5} aria-label="手动复制的交接材料" value={feedback.material} />
        <Button type="button" variant="ghost" size="sm" onClick={() => setFeedback(null)}>关闭手动复制</Button>
      </>}
    </div>}
  </>;
}

function splitsPair(text, offset) {
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

export function TextPages({ text, range }) {
  const first = range?.start ?? 0;
  const last = range?.end ?? text.length;
  const [starts, setStarts] = useState([first]);
  const start = starts.at(-1);
  const boundary = Math.min(last, start + pageSize);
  const end = boundary < last && splitsPair(text, boundary) ? boundary - 1 : boundary;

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
        {snapshot.fileReferences?.length > 0 && <><dt>本轮文件引用</dt>
          <dd><ul>{snapshot.fileReferences.map(path => <li key={path}><code>{path}</code></li>)}</ul></dd></>}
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
