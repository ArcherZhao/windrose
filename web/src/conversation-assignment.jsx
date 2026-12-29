import { formatExternalHandoffPrompt } from "../../src/handoff.ts";
import React, { useContext, useLayoutEffect, useRef, useState } from "react";
import ArrowRight from "lucide-react/icons/arrow-right";
import Copy from "lucide-react/icons/copy";
import Forward from "lucide-react/icons/forward";
import GitBranch from "lucide-react/icons/git-branch";
import { Bubble, Message, MessageContent } from "./ai-elements.jsx";
import { imageSize } from "./composer-input.jsx";
import { extraOptionLabels } from "./composer-model-settings.js";
import { Button } from "./components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "./components/ui/dropdown-menu";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { MessageFooter } from "./components/ui/message.tsx";
import {
  DispatchApproval, DispatchElicitation, SubagentTree, FollowupWork, DispatchFailureStage, DispatchStage, DispatchSteer, StopExecution,
} from "./dispatch-feedback.jsx";
import { isFollowup } from "./dispatch-feedback-state.js";
import { DispatchMessages } from "./dispatch-messages.jsx";
import { FrozenMaterialHistory } from "./handoff-materials.jsx";
import { AssignmentMoreMenu } from "./handoff-preview.jsx";
import { ManualReview, ReviewHeader, ReviewVerdictControls } from "./review-controls.jsx";
import { ReplyAction } from "./message-actions.jsx";
import MessageUsage from "./message-usage.jsx";
import { CancelQueued, StatusBadge, stopPath } from "./task-controls.jsx";
import { canRecoverAssignment, liveStates } from "./task-status.js";
import { queuedSessionBlocker } from "./workspace-overview.js";
import { UsageSummary } from "./tool-center.jsx";
import { WorkspaceContext } from "./workspace-context.js";
import { SessionTag } from "./session-menu.jsx";
import { CollaborationBranches, CollaborationSources } from "./collaboration.jsx";
import { reviewHandled } from "./collaboration.js";
import { ResultArtifacts } from "./result-artifacts.jsx";
import { copyToClipboard, keepSelectionForMenu, nativeMenuTargets, openContextMenu } from "./context-menu.jsx";
import { absoluteLink } from "./context-menu-model.js";

function matchIndex(text, query) {
  if (!query || typeof text !== "string") return -1;
  const fold = input => input.replace(/[A-Z]/g, letter => letter.toLowerCase());
  return fold(text).indexOf(fold(query));
}

function highlightMatch(text, query) {
  const index = matchIndex(text, query);
  if (index < 0) return text;
  const end = index + query.length;
  return <>{text.slice(0, index)}<mark>{text.slice(index, end)}</mark>{text.slice(end)}</>;
}

// Saved parent follow-up text can name more files; reload the artifact list when it changes.
function followupVersion(feedback) {
  return (feedback?.subagents ?? []).filter(item => item.sessionId === item.parentId)
    .map(item => item.text?.length ?? 0).join(",");
}

function forkPointLabel(point, index) {
  const where = point.boundary === "before" ? "本轮问题之前" : point.boundary === "after" ? "本轮答复之后"
    : point.anchor?.type === "tool_call" ? "轮内工具调用" : "轮内消息";
  return `位置 ${index + 1} · ${where}`;
}

const messageTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium", hour12: false });

function Timestamp({ label, value }) {
  return <span>{label} <time dateTime={value}>{messageTime.format(new Date(value))}</time></span>;
}

function executionDuration(ms) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  if (seconds < 60) return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 }).format(ms / 1000) + " 秒";
  return [hours && `${hours} 小时`, minutes && `${minutes} 分`, `${seconds % 60} 秒`].filter(Boolean).join(" ");
}

function ForkMenu({ points, busy, unavailable, onForkPoint, onRefresh }) {
  // Kept outside the popup so a lookup that finishes after the menu closes still shows its result on reopen.
  const [refresh, setRefresh] = useState(null);
  const refreshing = refresh?.state === "loading";
  // Picking a point focuses the composer; the closing menu must not pull focus back to its trigger.
  const forking = useRef(false);
  function fork(point, edit) {
    forking.current = true;
    onForkPoint?.(point, edit);
  }
  function lookUp() {
    const knownIds = new Set(points.map(point => point.cursorId));
    setRefresh({ state: "loading" });
    Promise.resolve(onRefresh()).then(found => {
      const added = (found ?? []).filter(point => point.canFork && !knownIds.has(point.cursorId)).length;
      setRefresh({ state: "done", message: added > 0 ? `已补到 ${added} 个分叉位置。` : "未找到新的可分叉位置。" });
    }, error => setRefresh({ state: "error", message: error?.message || "补查失败，请稍后重试。" }));
  }
  return <DropdownMenu modal={false} onOpenChange={open => { if (open) forking.current = false; }}>
    <DropdownMenuTrigger aria-label="历史分叉" title="历史分叉"
      render={<Button type="button" variant="ghost" size="xs" className="reply-action reply-action-text" />}>
      <GitBranch size={15} aria-hidden="true" />
      <span className="reply-action-label">分叉</span>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" side="top" className="min-w-40 w-max max-w-80" finalFocus={() => !forking.current}>
      {points.map((point, index) => <React.Fragment key={point.cursorId}>
        <DropdownMenuItem disabled={busy || unavailable} onClick={() => fork(point, false)}>
          {`${forkPointLabel(point, index)} · 从此分叉`}
        </DropdownMenuItem>
        {point.boundary === "before" && <DropdownMenuItem disabled={busy || unavailable}
          onClick={() => fork(point, true)}>{`位置 ${index + 1} · 编辑并分叉`}</DropdownMenuItem>}
      </React.Fragment>)}
      {onRefresh && <>
        {points.length > 0 && <DropdownMenuSeparator />}
        <DropdownMenuItem disabled={busy || refreshing} closeOnClick={false} onClick={lookUp}>
          {refreshing ? "正在补查…" : "补查历史分叉点"}
        </DropdownMenuItem>
        {refresh && refresh.state !== "loading" && <p role="status"
          className={`px-1.5 py-1 text-xs ${refresh.state === "error" ? "text-destructive" : "text-muted-foreground"}`}>
          {refresh.message}
        </p>}
      </>}
    </DropdownMenuContent>
  </DropdownMenu>;
}

// Long instructions start folded; a search match inside opens them so the highlight stays visible.
function CollapsibleInstruction({ text, query }) {
  const bubble = useRef(null);
  const [overflowing, setOverflowing] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const matched = matchIndex(text, query) >= 0;
  const open = expanded || matched;
  useLayoutEffect(() => {
    const element = bubble.current;
    if (!element) return;
    const measure = () => setOverflowing(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (open || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text, open]);
  const foldable = open ? expanded : overflowing;
  return <>
    <Bubble ref={bubble} align="end" variant="muted" className="instruction"
      data-folded={open ? undefined : ""} data-overflowing={!open && overflowing ? "" : undefined}>
      {matched ? highlightMatch(text, query) : text}
    </Bubble>
    {foldable && <button type="button" className="quiet instruction-toggle" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : "展开"}</button>}
  </>;
}

export function Assignment({ item, label, session, source, resumeSource, forkSource, onForkPoint, onRefreshForkPoints, onExternalHandoff, onOpenExternalSource, onSelect, onResume, selectionFor, busy, onCopyText, onRestoreFailed, bodyRead,
  feedbackStore, taskId, onCancel, onStop, onConfirmStopped, onReleaseLingering, cancellingPath, cancelDisabled, dispatchUnavailable,
  query, onOpenEvidence, onOpenDocument, evidenceOpen, materialSourceLabel, approvalConnection, approvalsAvailable, localUnlock, requestedApproval, onApprovalUpdate, onApprovalReady,
  reviewEnabled, reviewDefaults, reviewTools, reviewPreference, reviewProjectId, reviewIsAssistant, workstationUuid, reviewSource, reviewSubmit, reviseFromReview, reviewReasonDrafts,
  accountAlert, toolAuthAction, collaboration, onNavigate, onLoadSource, observeSource, expandedBranches, draftReviewId, pendingReviewIds, selectableWorkstations,
  selectionMenu, onReuseInstruction, taskHref, onOpenTask, onMoveSession }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const requestedOptions = Object.entries(item.sessionOptions ?? {}).map(([key, value]) =>
    `${extraOptionLabels[key] ?? key} ${value}`);
  const executionActive = liveStates.has(item.state);
  const queueBlocker = queuedSessionBlocker(item);
  const showLive = !item.result && executionActive;
  const result = typeof item.result?.text === "string" ? item.result : undefined;
  const statusBadge = <StatusBadge state={item.cancelledAt ? "cancelled" : item.state} />;
  const succeeded = item.state === "succeeded";
  const elapsed = Date.parse(item.finishedAt) - Date.parse(item.startedAt);
  const showUsage = !item.cancelledAt && (item.telemetry || ["succeeded", "failed", "interrupted"].includes(item.state));
  const reviewActions = useRef(null);
  const moreActions = useRef(null);
  const canResume = succeeded && !item.review && item.sessionId && item.canResume !== false;
  const forkPoints = (item.forkPoints ?? []).filter(point => point.canFork);
  const dispatchBlocked = busy || dispatchUnavailable;

  const resultId = item.result?.resultId;
  const forkId = item.forkDeliveredFromAssignmentId ?? item.forkFromAssignmentId;

  function replyMenu() {
    const more = moreActions.current;
    const review = reviewActions.current;
    return [
      [
        succeeded && result && { key: "copy", label: "复制回答", onSelect: () => onCopyText(result.text, "已复制结果。") },
        { key: "copy-link", label: "复制本轮链接", onSelect: () => void copyToClipboard(
          absoluteLink(workstation.taskLink(taskId, `result-${resultId}`)), "已复制本轮链接。") },
      ],
      [
        canResume && { key: "resume", label: "继续此会话", disabled: dispatchBlocked, onSelect: () => onResume(item.assignmentId) },
        { key: "handoff", label: "交接此结果", disabled: dispatchBlocked, onSelect: () => onSelect(resultId) },
        (forkPoints.length > 0 || onRefreshForkPoints) && { key: "fork", label: "从此分叉", items: [
          forkPoints.flatMap((point, index) => [
            { key: `fork-${point.cursorId}`, label: forkPointLabel(point, index), disabled: dispatchBlocked,
              onSelect: () => onForkPoint?.(point, false) },
            point.boundary === "before" && { key: `edit-${point.cursorId}`, label: `${forkPointLabel(point, index)} · 编辑并分叉`,
              disabled: dispatchBlocked, onSelect: () => onForkPoint?.(point, true) },
          ]),
          [onRefreshForkPoints && { key: "refresh", label: "补查历史分叉点", disabled: busy, onSelect: onRefreshForkPoints }],
        ] },
        review && { key: "review", label: "审稿", items: [[
          { key: "review-now", label: "立即审稿", disabled: !review.canReview, onSelect: review.review },
          { key: "review-settings", label: "审稿设置…", disabled: !review.canConfigure, onSelect: review.configure },
        ]] },
      ],
      [
        succeeded && onExternalHandoff && { key: "external", label: "交给其他工作机", onSelect: () => onExternalHandoff() },
        succeeded && more && { key: "download", label: "下载整段交接材料", disabled: more.busy, onSelect: () => more.act("download") },
        succeeded && more?.canShare && { key: "share", label: "分享整段交接材料", disabled: more.busy, onSelect: () => more.act("share") },
        more && { key: "evidence", label: "交付核对", onSelect: more.openEvidence },
      ],
      [onMoveSession && { key: "move", label: "将本会话移到任务…", onSelect: onMoveSession }],
    ];
  }

  // With text selected in this result, the menu offers only what applies to the selection.
  function selectedMenu() {
    const groups = resultId && selectionMenu?.(resultId);
    if (!groups) return null;
    const range = selectionFor(resultId);
    const more = moreActions.current;
    return [...groups, range && more && [
      { key: "copy-material", label: "复制选段交接材料", disabled: more.busy, onSelect: () => more.act("copy", range) },
      { key: "download-material", label: "下载选段", disabled: more.busy, onSelect: () => more.act("download", range) },
    ]];
  }

  function instructionMenu() {
    const before = forkPoints.find(point => point.boundary === "before");
    return [[
      { key: "copy", label: "复制指令", onSelect: () => onCopyText(item.instruction) },
      onReuseInstruction && { key: "reuse", label: "复用这条指令", onSelect: () => onReuseInstruction(item.instruction) },
      before && { key: "edit-fork", label: "编辑并分叉", disabled: dispatchBlocked, onSelect: () => onForkPoint?.(before, true) },
    ]];
  }

  function contextMenu(event) {
    // A nested card (an inline review) handles its own menu.
    if (event.target.closest("article.assignment") !== event.currentTarget || event.target.closest(nativeMenuTargets)) return;
    if (event.target.closest(".message-user")) {
      if (item.instruction) openContextMenu(event, instructionMenu, { touch: false, label: "指令操作" });
      return;
    }
    if (!item.result || !event.target.closest(".agent-turn")) return;
    const selected = selectedMenu();
    openContextMenu(event, selected ?? replyMenu, { touch: false, label: selected ? "选段操作" : "回复操作" });
  }

  // Usage and turn details share the info popover in the toolbar.
  const usage = <MessageUsage>
    {showUsage && <UsageSummary telemetry={item.telemetry} />}
    <div className="message-meta muted collaboration-turn-meta">
      <span>{label}</span>
      {item.clientSubmittedAt && <Timestamp label="发起于" value={item.clientSubmittedAt} />}
      {item.promptSentAt && <Timestamp label="发出于" value={item.promptSentAt} />}
      {item.promptAcceptedAt && <Timestamp label="加入会话于" value={item.promptAcceptedAt} />}
      {item.startedAt && <Timestamp label="开始于" value={item.startedAt} />}
      {item.finishedAt && <Timestamp label="结束于" value={item.finishedAt} />}
      {Number.isFinite(elapsed) && elapsed >= 0 && <span>总耗时 {executionDuration(elapsed)}</span>}
      {forkSource ? <span>分叉来源 <a href={`#assignment-${forkSource.item.assignmentId}`}>{forkSource.label}</a></span>
        : item.sourceTasks?.fork && forkId && taskHref && <span>分叉来源 <a href={taskHref(item.sourceTasks.fork.taskId, `assignment-${forkId}`)}
          onClick={event => onOpenTask?.(event, item.sourceTasks.fork.taskId, `assignment-${forkId}`)}>任务「{item.sourceTasks.fork.title || "其他任务"}」 · 查看</a></span>}
      {item.resumed && <span>续聊来源 {resumeSource
        ? <a href={`#assignment-${resumeSource.item.assignmentId}`}>{resumeSource.label}</a> : "接续已有会话"}</span>}
      {(item.modelId || item.reasoningEffort || item.timeoutMs || requestedOptions.length>0) &&
        <span>派发请求值 · {[item.modelId && `模型 ${item.modelId}`,item.reasoningEffort && `推理强度 ${item.reasoningEffort}`,item.timeoutMs && `超时 ${executionDuration(item.timeoutMs)}`,...requestedOptions].filter(Boolean).join(" · ")}</span>}
    </div>
  </MessageUsage>;
  const replyActions = menu => <MessageFooter className="reply-toolbar" role="group" aria-label="回复操作">
    {canResume &&
      <ReplyAction icon={ArrowRight} label="继续此会话" text="继续" disabled={busy || dispatchUnavailable}
        onClick={() => onResume(item.assignmentId)} />}
    <ReplyAction icon={Forward} label="用此结果交接" text="交接" disabled={busy || dispatchUnavailable}
      onClick={() => onSelect(resultId)} />
    {succeeded && typeof item.result.text === "string" && <ReplyAction icon={Copy} label="复制结果" text="复制"
      onClick={() => onCopyText(item.result.text, "已复制结果。")} />}
    {reviewEnabled && succeeded && !item.review &&
      <ManualReview key={JSON.stringify([workstationUuid, reviewProjectId, reviewIsAssistant])}
        projectId={reviewProjectId} isAssistant={reviewIsAssistant} workstationUuid={workstationUuid}
        defaults={reviewDefaults} tools={reviewTools} preference={reviewPreference} item={item}
        disabled={busy || dispatchUnavailable} send={reviewSubmit} actionsRef={reviewActions} />}
    {forkPoints.length > 0 || onRefreshForkPoints ? <ForkMenu points={forkPoints} busy={busy}
      unavailable={dispatchUnavailable} onForkPoint={onForkPoint} onRefresh={onRefreshForkPoints} /> : null}
    {usage}
    {menu}
  </MessageFooter>;
  // Decided once on mount: saving a verdict must not fold the text being read.
  const [reviewOpen] = useState(() => !reviewHandled(item, reviewSource?.item, collaboration));
  const messages = <DispatchMessages store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
    live={showLive} processFeedback={item.processFeedback} result={result}
    sourceMatch={matchIndex(result?.text, query) >= 0 ? query : ""}
    renderSourceText={text => highlightMatch(text, query)} />;
  const forkAction = item.canFork && item.forkStatus !== "unknown" && <button type="button"
    className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item, "fork")}>
    {item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}
  </button>;
  return (
    <article className="assignment" id={`assignment-${item.assignmentId}`} data-assignment={item.assignmentId}
      data-inline-review={item.review ? "" : undefined}
      data-result-id={item.result?.resultId} onContextMenu={contextMenu}
      onMouseDown={event => {
        if (event.target.closest("article.assignment") !== event.currentTarget) return;
        if (event.target.closest(".message-user") || (item.result && event.target.closest(".agent-turn"))) keepSelectionForMenu(event);
      }}>
      <p className="sr-only">{session ? `${label} · ${session.name}` : label}</p>
      <div className="assignment-body" id={`turn-${item.assignmentId}`}>
      {collaboration && !item.review && <div className="collaboration-turn-heading">
        <span>{session ? `第 ${collaboration.turns.get(item.assignmentId)} 轮` : label}</span>
      </div>}
      {collaboration && <CollaborationSources projection={collaboration} item={item} source={source}
        onNavigate={onNavigate} onLoadSource={onLoadSource} observeSource={observeSource} taskHref={taskHref} onOpenTask={onOpenTask}/>}
      {!item.review && !bodyRead && <Message align="end">
        <MessageContent className="message-user">
          <CollapsibleInstruction text={item.instruction} query={query} />
          {item.image && <p className="assignment-image muted">截图 · {item.image.name} · {imageSize(item.image.byteLength)}</p>}
          <MessageFooter className="message-meta message-sent muted">
            {session && <SessionTag session={session} />}
            {item.instruction && <ReplyAction icon={Copy} label="复制本轮指令" onClick={() => onCopyText(item.instruction)} />}
          </MessageFooter>
        </MessageContent>
      </Message>}
      <Message><MessageContent className="agent-turn">
        {item.review && <ReviewHeader review={item.review} source={reviewSource} />}
        {(item.state !== "succeeded" || item.cancelledAt) && <div className="message-status">
        {executionActive ? <DispatchStage store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          fallback={statusBadge} /> : statusBadge}
        </div>}
        {approvalConnection && <DispatchApproval
          store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId} running={executionActive} requested={requestedApproval}
          api={api} localUnlock={localUnlock} allowed={approvalsAvailable && !workstation.targetBinding} onUpdate={onApprovalUpdate} onReady={onApprovalReady}
          workstation={workstation} workstationUuid={workstationUuid} selectableWorkstations={selectableWorkstations}
          publicHref={workstation.shareOrigin ? id => workstation.shareTaskLink(taskId, `assignment-${item.assignmentId}`, location.origin, id, workstationUuid) : undefined} />}
        <DispatchElicitation store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          running={executionActive} api={api} onUpdate={onApprovalUpdate} />
        <SubagentTree store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId} running={executionActive}
          history={item.processFeedback?.subagents} api={api} workstationUuid={workstationUuid} onUpdate={onApprovalUpdate} />
        <DispatchSteer store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          running={showLive} settled={!executionActive} api={api} onUpdate={onApprovalUpdate} />
        {item.externalHandoff && <details className="handoff-history"><summary>跨机交接来源 · {item.externalHandoff.source.label}</summary>
          <pre className="handoff-text">{formatExternalHandoffPrompt("", item.externalHandoff)}</pre>
          <button type="button" className="quiet" onClick={() => onOpenExternalSource?.(item.externalHandoff.source)}>打开原任务</button>
        </details>}
        {item.hasMaterial && !item.externalHandoff && <FrozenMaterialHistory api={api} taskId={taskId} assignmentId={item.assignmentId}
          sourceLabel={materialSourceLabel} />}
        {bodyRead}
        {item.review ? <details className="review-original" id={`review-body-${item.assignmentId}`} open={reviewOpen}>
          <summary>审稿原文</summary>{messages}
        </details> : messages}
        <FollowupWork store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId} running={executionActive}
          history={item.processFeedback?.subagents} background={item.processFeedback?.background} api={api}
          workstationUuid={workstationUuid} onUpdate={onApprovalUpdate} />
        {succeeded && !item.review && (item.processFeedback?.appendUncertain ||
          item.processFeedback?.subagents?.some(child => isFollowup(child) && (child.text || child.activities?.length))) &&
          <p className="muted">后续工作或结果未明的补充未计入本轮交付，文件差异可能包含后续修改。</p>}
        {result && <ResultArtifacts taskId={taskId} resultId={result.resultId} version={followupVersion(item.processFeedback)}
          onOpenDocument={onOpenDocument} />}
        {(item.state === "failed" || item.state === "needs_check") && <DispatchFailureStage stage={item.failureStage} />}
        {item.error && <InlineNotice tone="status">{highlightMatch(item.error, query)}</InlineNotice>}
        {accountAlert && (item.state === "failed" || item.state === "interrupted" || item.state === "needs_check") && (() => {
          const authAt = accountAlert.authCheckedAt ?? accountAlert.checkedAt;
          const quotaAt = accountAlert.quotaCheckedAt ?? accountAlert.checkedAt;
          return <>
            {accountAlert.authState === "unauthenticated" && <InlineNotice>
              当前工具未登录，重试前请先在本机完成认证{authAt ? `（观测于 ${messageTime.format(new Date(authAt))}）` : ""}。
            </InlineNotice>}
            {accountAlert.quotaExhausted && <InlineNotice>
              当前工具账户额度已用尽{accountAlert.quotaResetsAt ? `，预计重置时间 ${messageTime.format(new Date(accountAlert.quotaResetsAt))}` : ""}
              {accountAlert.quotaRemainingSummary ? `（${accountAlert.quotaRemainingSummary}）` : ""}
              {quotaAt ? ` · 观测于 ${messageTime.format(new Date(quotaAt))}` : ""}。
            </InlineNotice>}
            {!accountAlert.quotaExhausted && accountAlert.partialQuotaExhausted && <InlineNotice>
              当前工具有部分额度池已用尽{accountAlert.quotaResetsAt ? `（预计重置时间 ${messageTime.format(new Date(accountAlert.quotaResetsAt))}）` : ""}，其他可用额度池仍可继续使用
              {accountAlert.quotaRemainingSummary ? `（${accountAlert.quotaRemainingSummary}）` : ""}
              {quotaAt ? ` · 观测于 ${messageTime.format(new Date(quotaAt))}` : ""}。
            </InlineNotice>}
            {!accountAlert.quotaExhausted && !accountAlert.partialQuotaExhausted && accountAlert.quotaRemainingSummary && <p className="muted">
              额度余量 · {accountAlert.quotaRemainingSummary}
              {quotaAt && <> · 采集于 <time dateTime={quotaAt}>{messageTime.format(new Date(quotaAt))}</time></>}
            </p>}
          </>;
        })()}
        {item.state === "failed" && toolAuthAction && (accountAlert?.authState === "unauthenticated" || /需要身份认证/.test(item.error ?? "")) && (
          <MessageFooter className="actions px-0">
            <a className="quiet" href={toolAuthAction.href} onClick={toolAuthAction.onOpen}>{toolAuthAction.label}</a>
          </MessageFooter>
        )}
        {item.forkStatus === "rejected" && <p className="muted">分叉位置已失效。请取回草稿并重新选择历史位置。</p>}
        {item.forkStatus === "unknown" && <p className="muted">
          分叉结果待核对。找到已建立的分支后可从已有会话继续。
        </p>}
        {!item.review && canRecoverAssignment(item) && <>
          {item.resumeConflict && <p className="muted">恢复时，原会话被另一个客户端占用。</p>}
          <p className="muted">{item.state === "failed" ? "本轮已受理，执行失败。" : "本轮已中断。"}
            取回只恢复草稿，请检查执行影响后再提交。</p>
          <MessageFooter className="actions px-0">
            {item.resumeConflict && forkAction}
            <button type="button" className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable}
              onClick={() => onRestoreFailed(item, "handoff")}>带交接新开</button>
            {!item.resumeConflict && forkAction}
            {(!item.forkFromAssignmentId || item.forkStatus === "rejected") && <button type="button" className="quiet"
              disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item)}>取回派发草稿</button>}
          </MessageFooter>
        </>}
        {item.resolution && <p className="muted">核对备注 {item.resolution}</p>}
        {["background_retained", "legacy_unverified"].includes(item.settlementKind) &&
          <p className="muted">会话已释放，后台进程是否结束仍未核实。</p>}
        {item.cancelledAt && <p className="muted assignment-options">未执行</p>}
        {item.state === "queued" && <MessageFooter className="actions px-0">
          <span className="muted assignment-options">{queueBlocker?.reason ?? "等待调度"}。</span>
          {queueBlocker && <a href={queueBlocker.taskId === taskId ? `#${queueBlocker.anchor}`
            : workstation.taskLink(queueBlocker.taskId, queueBlocker.anchor)}>{queueBlocker.action}</a>}
          <CancelQueued assignmentId={item.assignmentId} taskId={taskId}
            onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
        </MessageFooter>}
        {executionActive && onStop && <MessageFooter className="actions px-0">
          <StopExecution store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
            disabled={cancelDisabled} submitting={cancellingPath === stopPath(item.assignmentId)}
            onStop={() => onStop(item.assignmentId, taskId)} />
        </MessageFooter>}
        {result && <div className="reply-actions">
          {succeeded && onExternalHandoff && <button className="quiet" type="button" onClick={() => onExternalHandoff()}>交给其他工作机</button>}
          <AssignmentMoreMenu result={succeeded ? item.result : undefined}
            sourceUrl={workstation.instanceId ? workstation.shareTaskLink(taskId, `result-${resultId}`, location.origin) : undefined}
            selectionFor={selectionFor} onOpenEvidence={onOpenEvidence} evidenceOpen={evidenceOpen} actionsRef={moreActions}
            onMove={onMoveSession}>
            {replyActions}
          </AssignmentMoreMenu>
        </div>}
        {reviewEnabled && succeeded && item.result && item.review &&
          <ReviewVerdictControls item={item} source={reviewSource} disabled={busy} reasonDrafts={reviewReasonDrafts}
            revise={reviseFromReview} send={reviewSubmit} />}
        {item.state === "needs_check" && (
          <>
            <p className="muted" id={`assignment-check-${item.assignmentId}`} tabIndex={-1}>{item.result
              ? "本轮已交付，工具启动的后台进程仍在运行。同一会话的后续派发会等它们退出。"
              : "工作机尚未确认旧执行已停止。同一会话的后续派发会继续等待。"}</p>
            {item.executionCheckpoint && <>
              {item.executionCheckpoint.stage && item.executionCheckpoint.stage !== item.failureStage &&
                <DispatchFailureStage stage={item.executionCheckpoint.stage} />}
              <p className="muted">{item.executionCheckpoint.promptAttempted ? "已尝试发送指令" : "发送情况未知"}
                {item.executionCheckpoint.stopReason && ` · ACP 终态 ${item.executionCheckpoint.stopReason}`}
                {item.executionCheckpoint.updatedAt && <> · <time dateTime={item.executionCheckpoint.updatedAt}>
                  {new Date(item.executionCheckpoint.updatedAt).toLocaleString()}</time></>}
              </p>
              {item.executionCheckpoint.processGroupStatus && <p className="muted">进程组观测 · {({
                exists: "发现对应编号的进程组", missing: "未发现对应编号的进程组",
              })[item.executionCheckpoint.processGroupStatus] ?? "无法确定"}</p>}
            </>}
            <MessageFooter className="actions px-0">
              {onStop && <StopExecution store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
                disabled={cancelDisabled} submitting={cancellingPath === stopPath(item.assignmentId)}
                label="停止旧执行" onStop={() => onStop(item.assignmentId, taskId, "停止旧执行")} />}
              {onConfirmStopped && <button type="button" className="quiet" disabled={busy || cancelDisabled}
                onClick={() => onConfirmStopped(item.assignmentId, taskId)}>在本机确认已停止</button>}
              {item.result && item.paOriginated && <p className="muted">PA 派发须确认后台进程已停止后释放会话。</p>}
              {item.result && !item.paOriginated && onReleaseLingering && <button type="button" className="quiet" disabled={busy || cancelDisabled}
                onClick={() => onReleaseLingering(item.assignmentId, taskId)}>保留后台进程并释放会话</button>}
              {!item.review && !item.result && <button type="button" className="quiet" disabled={busy}
                onClick={() => onRestoreFailed(item)}>取回派发草稿</button>}
            </MessageFooter>
          </>
        )}
        {!item.result && usage}
        {!item.result && (item.hasContext || (onMoveSession && !executionActive && item.state !== "needs_check")) &&
          <AssignmentMoreMenu onOpenEvidence={item.hasContext ? onOpenEvidence : undefined} evidenceOpen={evidenceOpen} onMove={onMoveSession}>
          {menu => <MessageFooter className="reply-toolbar" role="group" aria-label="执行操作">{menu}</MessageFooter>}
        </AssignmentMoreMenu>}
        {collaboration && <CollaborationBranches projection={collaboration} item={item} taskId={taskId}
          feedbackStore={feedbackStore} onNavigate={onNavigate} expandedBranches={expandedBranches} draftReviewId={draftReviewId} pendingReviewIds={pendingReviewIds}/>}
      </MessageContent></Message>
      </div>
    </article>
  );
}
