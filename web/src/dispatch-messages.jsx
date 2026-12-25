import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TraceLine } from "./ai-elements.jsx";
import { groupMessageParts, visibleMessageParts } from "./activity-groups.js";
import { useDispatchFeedback } from "./dispatch-feedback.jsx";
import { getMarkdownComponent, subscribeMarkdownReady } from "./markdown-ready.js";
import { readingTextVersion } from "./reading-position.js";
import { WorkspaceContext } from "./workspace-context.js";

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

export function ToolActivity({ activity, recent = false, announce = true }) {
  if (!activity || !Object.hasOwn(activityKinds, activity.kind) || !Object.hasOwn(activityStatuses, activity.status)) return null;
  const at = Date.parse(activity.at);
  const status = activity.status === "in_progress" ? "running" : activity.status === "failed" ? "error" : activity.status;
  return <TraceLine className="muted message-trace activity-line" role={announce ? "status" : undefined} status={status}>
    <span className="activity-kind">{recent ? "最近工具活动 · " : ""}{activityKinds[activity.kind]}</span>
    {activity.title && <>{" "}<span className="activity-title" title={activity.title}>{activity.title}</span>{" "}</>}
    <span className="activity-meta">
      {activityStatuses[activity.status]}
      {Number.isFinite(at) && <> · <time dateTime={activity.at}>{activityTime.format(at)}</time></>}
    </span>
  </TraceLine>;
}

export function ActivityGroup({ groupId, items, latestActivity }) {
  const [open, setOpen] = useState(false);
  const listRef = useRef(null);
  const stickToBottom = useRef(true);

  function handleScroll() {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  }

  useLayoutEffect(() => {
    const el = listRef.current;
    if (!open || !el) return;
    if (stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [open, items]);

  const latest = latestActivity?.type === "data-activity" ? latestActivity.data : latestActivity;
  return <details className="activity-group" data-activity-id={groupId} open={open}
    onToggle={event => {
      const next = event.currentTarget.open;
      if (next) stickToBottom.current = true;
      setOpen(next);
    }}>
    <summary className="activity-group-summary">
      <ToolActivity activity={latest} announce />
    </summary>
    {open && <div className="activity-group-list" ref={listRef} onScroll={handleScroll}>
      {items.map((item, idx) => {
        if (item.type === "data-thought") {
          return <details className="message-thought muted" key={`thought-${item.id}`} data-thought-id={item.id}>
            <summary>思考过程</summary>
            <div className="message-markdown-fallback">{item.data?.text}</div>
          </details>;
        }
        const activity = item.type === "data-activity" ? item.data : item;
        const itemId = item.id ?? `${groupId}-${idx}`;
        return <div key={`activity-${itemId}`} data-activity-id={itemId}>
          <ToolActivity activity={activity} announce={false} />
        </div>;
      })}
    </div>}
  </details>;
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

function renderGroupedParts(grouped, streaming, resultText, resultId, latestActivityOverride) {
  const lastIndex = grouped.length - 1;
  return grouped.map((part, idx) => {
    if (part.type === "activity-group") {
      const latest = idx === lastIndex && latestActivityOverride ? latestActivityOverride : part.latestActivity;
      return <ActivityGroup key={`activity-group-${part.id}`} groupId={part.id} items={part.items} latestActivity={latest} />;
    }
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

function renderMessageParts(parts, streaming, resultText, resultId, latestActivityOverride) {
  return renderGroupedParts(groupMessageParts(parts), streaming, resultText, resultId, latestActivityOverride);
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

const processPartsCacheLimit = 128;
const processPartsCache = new Map();

function readCachedProcessParts(key) {
  return processPartsCache.get(key);
}

function writeCachedProcessParts(key, parts) {
  if (processPartsCache.has(key)) processPartsCache.delete(key);
  else if (processPartsCache.size >= processPartsCacheLimit) {
    processPartsCache.delete(processPartsCache.keys().next().value);
  }
  processPartsCache.set(key, parts);
}

// Retained liveFeedback carries raw parts instead of persisted hasProcess metadata.
function liveFallbackHasProcess(feedback, result) {
  if (!feedback) return false;
  if (feedback.activitiesTruncated || feedback.steersTruncated) return true;
  const visible = visibleMessageParts(feedback.parts);
  if (visible.some(isProcessDataPart)) return true;
  const messages = result && resultParts(result);
  const matchesResult = Boolean(result && (visible.some(part => part.type === "result-text") ||
    result.text.startsWith(visible.filter(part => part.type === "text").map(part => part.text).join(""))));
  const delivered = matchesResult ? deliveredTimeline(visible, messages, false, feedback.truncated) : null;
  if (delivered) return false;
  return visible.some(part => part.type !== "result-text") || Boolean(feedback.truncated);
}

export function DispatchMessages({ store, taskId, assignmentId, live, processFeedback, result, sourceMatch, renderSourceText }) {
  const workspace = useContext(WorkspaceContext);
  const liveFeedback = useDispatchFeedback(store, taskId, assignmentId);
  const usingLiveFallback = !live && !processFeedback && Boolean(liveFeedback);
  const feedback = live ? liveFeedback : processFeedback ?? liveFeedback;
  const [processOpen, setProcessOpen] = useState(false);
  const [loadState, setLoadState] = useState(null);
  const [retryCount, setRetryCount] = useState(0);

  const workstationKey = workspace?.workstation?.storageKey("") ?? "local";
  const partsVersion = feedback?.partsVersion ?? "";
  const cacheKey = `${workstationKey}:${taskId}:${assignmentId}:${partsVersion}`;
  const inlineParts = live || usingLiveFallback ? feedback?.parts : undefined;
  const cachedParts = inlineParts ?? readCachedProcessParts(cacheKey);
  const loadedParts = cachedParts ?? (loadState?.key === cacheKey && loadState.status === "loaded" ? loadState.parts : undefined);
  const parts = visibleMessageParts(loadedParts);
  const hasProcess = live
    ? parts.length > 0 || Boolean(feedback?.activity) ||
      Boolean(feedback?.truncated || feedback?.activitiesTruncated || feedback?.steersTruncated)
    : processFeedback ? processFeedback.hasProcess === true : liveFallbackHasProcess(liveFeedback, result);
  const shouldLoadParts = !live && !usingLiveFallback && processOpen && hasProcess && loadedParts === undefined && Boolean(workspace?.api);

  useEffect(() => {
    if (!shouldLoadParts) return;
    const controller = new AbortController();
    setLoadState({ key: cacheKey, status: "loading" });
    workspace.api(`/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(assignmentId)}/process-parts`, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    }).then(data => {
      if (controller.signal.aborted) return;
      const fetched = Array.isArray(data?.parts) ? data.parts : [];
      writeCachedProcessParts(cacheKey, fetched);
      if (typeof data?.partsVersion === "string" && data.partsVersion !== partsVersion) {
        writeCachedProcessParts(`${workstationKey}:${taskId}:${assignmentId}:${data.partsVersion}`, fetched);
      }
      setLoadState({ key: cacheKey, status: "loaded", parts: fetched });
    }, error => {
      if (controller.signal.aborted) return;
      setLoadState({ key: cacheKey, status: "error", message: error?.message || "加载过程消息失败" });
    });
    return () => controller.abort();
  }, [shouldLoadParts, cacheKey, taskId, assignmentId, partsVersion, workstationKey, workspace, retryCount]);

  const partsLoading = !live && processOpen && loadedParts === undefined && loadState?.key === cacheKey && loadState.status === "loading";
  const partsError = !live && processOpen && loadedParts === undefined && loadState?.key === cacheKey && loadState.status === "error"
    ? loadState.message : null;
  const messages = result && resultParts(result);
  const canInspectParts = live || (processOpen && loadedParts !== undefined);
  const matchesResult = Boolean(result && canInspectParts && (parts.some(part => part.type === "result-text") ||
    result.text.startsWith(parts.filter(part => part.type === "text").map(part => part.text).join(""))));
  const delivered = !live && processOpen && loadedParts !== undefined && matchesResult
    ? deliveredTimeline(parts, messages, true, feedback?.truncated) : null;
  const showSeparateResult = Boolean(result && !live && processOpen && loadedParts !== undefined && !delivered);
  const groupedForLive = live ? groupMessageParts(parts) : null;
  const latestActivityOverride = live && feedback?.activitiesTruncated ? feedback.activity : undefined;
  const trailingGroupHandlesOverride = Boolean(latestActivityOverride && groupedForLive?.at(-1)?.type === "activity-group");
  const recentActivity = live && ((!parts.length && feedback?.activity) || (latestActivityOverride && !trailingGroupHandlesOverride))
    ? feedback.activity : undefined;
  const previewTruncated = (!delivered && (live || (processOpen && loadedParts !== undefined))) && feedback?.truncated;
  const processNotes = Boolean(recentActivity || feedback?.activitiesTruncated || feedback?.steersTruncated || previewTruncated);

  const processBody = live ? <>
    {renderGroupedParts(groupedForLive, true, result?.text, undefined, trailingGroupHandlesOverride ? latestActivityOverride : undefined)}
    {recentActivity && <ToolActivity activity={recentActivity} recent />}
    {previewTruncated && <p className="muted">预览已截断，完成后查看完整结果。</p>}
    {feedback?.activitiesTruncated && <p className="muted">工具活动已截断。</p>}
    {feedback?.steersTruncated && <p className="muted">部分中途纠偏记录已省略。</p>}
  </> : processOpen && (partsLoading ? <p className="muted" role="status">正在加载过程消息…</p>
    : partsError ? <div className="dispatch-messages">
      <p className="muted" role="alert">无法加载过程消息：{partsError}</p>
      <button type="button" className="quiet" onClick={() => setRetryCount(count => count + 1)}>重试加载</button>
    </div>
    : loadedParts !== undefined && (!delivered || processNotes) && <>
      {!delivered && renderMessageParts(parts, false, result?.text)}
      {previewTruncated && <p className="muted">本轮预览已截断。</p>}
      {feedback?.activitiesTruncated && <p className="muted">工具活动已截断。</p>}
      {feedback?.steersTruncated && <p className="muted">部分中途纠偏记录已省略。</p>}
    </>);

  if (!result && !hasProcess && !(live && feedback?.stale)) return null;
  const resultAnchor = result ? `result-${result.resultId}` : undefined;
  return <div className="dispatch-messages" id={showSeparateResult ? undefined : resultAnchor}>
    {hasProcess && (live ? processBody : <details className="message-process" open={processOpen}
      onToggle={event => setProcessOpen(event.currentTarget.open)}>
      <summary>过程消息</summary>
      {processBody && <div className="dispatch-messages">{processBody}</div>}
    </details>)}
    {live && feedback?.stale && <p className="muted" role="status">连接中断，当前内容可能滞后。</p>}
    {result && (showSeparateResult ? <div className="dispatch-messages" id={resultAnchor}>
      <p className="muted">正式结果</p>
      {renderMessageParts(messages, false, result.text, result.resultId)}
    </div> : renderMessageParts(delivered ?? messages, false, result.text, result.resultId))}
    {result && <ResultSource key={sourceMatch} result={result} renderText={renderSourceText} defaultOpen={Boolean(sourceMatch)} />}
  </div>;
}
