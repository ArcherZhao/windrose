import React, { useLayoutEffect, useRef, useState } from "react";
import { TraceLine } from "./ai-elements.jsx";
import { useDispatchFeedback } from "./dispatch-feedback.jsx";
import { getMarkdownComponent, subscribeMarkdownReady } from "./markdown-ready.js";
import { readingTextVersion } from "./reading-position.js";

function PlainMessage({ text }) {
  return <div className="message-markdown-fallback">{text}</div>;
}

export function MarkdownMessage({ partId, resultId, text, streaming }) {
  const [Markdown, setMarkdown] = useState(getMarkdownComponent);
  const element = useRef(null);
  const [plainVersion, setPlainVersion] = useState(null);
  const version = readingTextVersion(text);
  const retained = plainVersion === version;
  useLayoutEffect(() => {
    if (!Markdown && element.current) {
      return subscribeMarkdownReady(element.current, ready => setMarkdown(() => ready));
    }
  }, [Markdown]);
  useLayoutEffect(() => {
    if (!Markdown || retained) return;
    const node = element.current;
    const retain = () => setPlainVersion(version);
    node.addEventListener("windrose:retain-source", retain);
    return () => node.removeEventListener("windrose:retain-source", retain);
  }, [Markdown, retained, version]);

  return <><div ref={element} className="message-markdown" data-message-part={partId} data-rendered-result={resultId}
    data-reading-version={version}>
    {Markdown && !retained ? <Markdown text={text} streaming={streaming} /> : <PlainMessage text={text} />}
  </div>
    {retained && <button type="button" className="quiet" onClick={() => setPlainVersion(null)}>切换到排版视图</button>}
  </>;
}

const activityKinds = {
  read: "读取", edit: "编辑", delete: "删除", move: "移动", search: "搜索",
  execute: "执行命令", think: "思考", fetch: "获取数据", switch_mode: "切换模式", other: "工具调用",
};
const activityStatuses = {
  pending: "等待", in_progress: "进行中", paused: "已暂停", cancelled: "已取消", completed: "已完成", failed: "失败",
};
const activityTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

function ToolActivity({ activity, recent = false }) {
  if (!activity || !Object.hasOwn(activityKinds, activity.kind) || !Object.hasOwn(activityStatuses, activity.status)) return null;
  const at = Date.parse(activity.at);
  const status = activity.status === "in_progress" ? "running" : activity.status === "failed" ? "error" : activity.status;
  return <TraceLine className="muted message-trace" role="status" status={status}>{recent ? "最近工具活动 · " : ""}{activityKinds[activity.kind]}{activityStatuses[activity.status]}
    {Number.isFinite(at) && <> · <time dateTime={activity.at}>{activityTime.format(at)}</time></>}
  </TraceLine>;
}

function resultParts(result) {
  if (!result.messageBoundaries?.length) return [{ type: "text", id: "result", start: 0, text: result.text }];
  return result.messageBoundaries.map(({ id, start, end }) => ({ type: "text", id, start, text: result.text.slice(start, end) }));
}

const compactionStatuses = {
  pending: "等待", running: "进行中", in_progress: "进行中", completed: "已完成", cancelled: "已取消", failed: "失败",
};

function isProcessDataPart(part) {
  return part?.type === "data-activity" || part?.type === "data-thought" ||
    part?.type === "data-notice" || part?.type === "data-compaction" || part?.type === "data-steer";
}

function SessionNotice({ notice }) {
  if (!notice?.title) return null;
  const status = notice.severity === "error" ? "error" : notice.severity === "warning" ? "running" : "completed";
  return <TraceLine className="muted message-trace" role="status" status={status}>
    提示 · {notice.title}{notice.description ? ` — ${notice.description}` : ""}
  </TraceLine>;
}

function SessionCompaction({ compaction }) {
  if (!compaction?.status) return null;
  const label = compactionStatuses[compaction.status] ?? compaction.status;
  const status = compaction.status === "failed" ? "error"
    : compaction.status === "completed" || compaction.status === "cancelled" ? "completed" : "running";
  return <>
    <TraceLine className="muted message-trace" role="status" status={status}>
      上下文压缩 · {label}{compaction.error ? `（${compaction.error}）` : ""}
    </TraceLine>
    {compaction.summary && <details className="message-thought muted">
      <summary>压缩摘要</summary>
      <div className="message-markdown-fallback">{compaction.summary}</div>
    </details>}
  </>;
}

function deliveredTimeline(parts, messages, showActivities, truncated) {
  // A trailing process part may follow text that did not fit in the preview.
  if (truncated && isProcessDataPart(parts.at(-1))) return null;
  const timeline = showActivities ? [] : null;
  let observedEnd = 0;
  let messageIndex = 0;
  for (const part of parts) {
    if (isProcessDataPart(part)) {
      const previous = messages[messageIndex - 1];
      // A single Markdown document cannot be split at an activity without changing its meaning.
      if (previous && observedEnd < previous.start + previous.text.length) return null;
      timeline?.push(part);
    } else if (part.type === "text" || part.type === "result-text") {
      observedEnd = part.type === "result-text" ? part.end : observedEnd + part.text.length;
      while (messageIndex < messages.length && messages[messageIndex].start < observedEnd) {
        timeline?.push(messages[messageIndex]);
        messageIndex++;
      }
    }
  }
  return timeline ? [...timeline, ...messages.slice(messageIndex)] : messages;
}

function renderMessageParts(parts, streaming, resultText, resultId) {
  return parts.map(part => {
    if (part.type === "data-activity") return <div key={`activity-${part.id}`} data-activity-id={part.id}>
      <ToolActivity activity={part.data} />
    </div>;
    if (part.type === "data-thought") return <details className="message-thought muted" key={`thought-${part.id}`} data-thought-id={part.id}>
      <summary>思考过程</summary>
      <div className="message-markdown-fallback">{part.data?.text}</div>
    </details>;
    if (part.type === "data-notice") return <div key={`notice-${part.id}`} data-notice-id={part.id}>
      <SessionNotice notice={part.data} />
    </div>;
    if (part.type === "data-compaction") return <div key={`compaction-${part.id}`} data-compaction-id={part.id}>
      <SessionCompaction compaction={part.data} />
    </div>;
    if (part.type === "data-steer") return <div key={`steer-${part.id}`} data-steer-id={part.id}>
      <TraceLine className="muted message-trace" role="status" status="completed">
        中途纠偏 · {part.data?.text}{part.data?.truncated ? "（内容已截断）" : ""}
      </TraceLine>
    </div>;
    let text;
    if (part.type === "text") text = part.text;
    else if (part.type === "result-text" && typeof resultText === "string") text = resultText.slice(part.start, part.end);
    else return null;
    return <MarkdownMessage partId={part.id} resultId={resultId} text={text} streaming={streaming} key={`text-${part.id}`} />;
  });
}

function ResultSource({ result, renderText, defaultOpen }) {
  const [open, setOpen] = useState(defaultOpen);
  return <details className="message-result-original" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看正式原文</summary>
    {open && <div data-result-body={result.resultId}>
      {resultParts(result).map(part => <pre className="result" data-source-start={part.start} key={part.id}>
        {renderText(part.text)}
      </pre>)}
    </div>}
  </details>;
}

export function DispatchMessages({ store, taskId, assignmentId, live, processFeedback, result, sourceMatch, renderSourceText }) {
  const liveFeedback = useDispatchFeedback(store, taskId, assignmentId);
  const feedback = live ? liveFeedback : processFeedback ?? liveFeedback;
  const [processOpen, setProcessOpen] = useState(false);
  const preview = feedback?.preview;
  const parts = feedback?.parts ?? (preview ? [{ type: "text", id: "legacy", text: preview }] : []);
  const messages = result && resultParts(result);
  const matchesResult = result && (parts.some(part => part.type === "result-text") ||
    result.text.startsWith(parts.filter(part => part.type === "text").map(part => part.text).join("")));
  const delivered = matchesResult ? deliveredTimeline(parts, messages, processOpen, feedback?.truncated) : null;
  const showSeparateResult = Boolean(result && !delivered);
  const recentActivity = !feedback?.parts && feedback?.activity;
  const previewTruncated = !delivered && feedback?.truncated;
  const processNotes = recentActivity || feedback?.activitiesTruncated || feedback?.steersTruncated || previewTruncated;
  const hasProcess = (delivered ? parts.some(isProcessDataPart) : parts.length > 0) || processNotes;
  const process = (live || processOpen) && (!delivered || processNotes) && <>
    {recentActivity && <ToolActivity activity={recentActivity} recent />}
    {!delivered && renderMessageParts(parts, live, result?.text)}
    {previewTruncated && <p className="muted">
      {live ? "预览已截断，完成后查看完整结果。" : "本轮预览已截断。"}
    </p>}
    {feedback?.activitiesTruncated && <p className="muted">工具活动已截断。</p>}
    {feedback?.steersTruncated && <p className="muted">部分中途纠偏记录已省略。</p>}
  </>;
  if (!result && !hasProcess && !(live && feedback?.stale)) return null;
  const resultAnchor = result ? `result-${result.resultId}` : undefined;
  return <div className="dispatch-messages" id={showSeparateResult ? undefined : resultAnchor}>
    {hasProcess && (live ? process : <details className="message-process"
      onToggle={event => setProcessOpen(event.currentTarget.open)}>
      <summary>过程消息</summary>
      {process && <div className="dispatch-messages">{process}</div>}
    </details>)}
    {live && feedback?.stale && <p className="muted" role="status">连接中断，当前内容可能滞后。</p>}
    {result && (showSeparateResult ? <div className="dispatch-messages" id={resultAnchor}>
      <p className="muted">正式结果</p>
      {renderMessageParts(messages, false, result.text, result.resultId)}
    </div> : renderMessageParts(delivered, false, result.text, result.resultId))}
    {result && <ResultSource key={sourceMatch} result={result} renderText={renderSourceText} defaultOpen={Boolean(sourceMatch)} />}
  </div>;
}
