import React, { useContext, useRef } from "react";
import ArrowRight from "lucide-react/icons/arrow-right";
import ClipboardCheck from "lucide-react/icons/clipboard-check";
import Forward from "lucide-react/icons/forward";
import Quote from "lucide-react/icons/quote";
import { Bubble, Message, MessageContent } from "./ai-elements.jsx";
import { imageSize } from "./composer-input.jsx";
import { extraOptionLabels } from "./composer-model-settings.js";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { MessageFooter } from "./components/ui/message.tsx";
import { DispatchApproval, DispatchFailureStage, DispatchStage, StopExecution } from "./dispatch-feedback.jsx";
import { DispatchMessages } from "./dispatch-messages.jsx";
import { FrozenMaterialHistory } from "./handoff-materials.jsx";
import { ContextHistory } from "./context-inspector.jsx";
import { CopyHandoffMaterial, HandoffHistory } from "./handoff-preview.jsx";
import { ManualReview, ReviewHeader, ReviewPlan, VerdictControls } from "./review-controls.jsx";
import { ReplyAction } from "./message-actions.jsx";
import MessageUsage from "./message-usage.jsx";
import { CancelQueued, StatusBadge, stopPath } from "./task-controls.jsx";
import { canRecoverAssignment, liveStates } from "./task-status.js";
import { UsageSummary } from "./tool-center.jsx";
import { WorkspaceContext } from "./workspace-context.js";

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

export function Assignment({ item, label, source, resumeSource, forkSource, onSelect, canQuote, onQuote, selectionFor, onResume, onSubmit, busy, onCopyText, onRestoreFailed,
  feedbackStore, taskId, onCancel, onStop, cancellingPath, cancelDisabled, dispatchUnavailable,
  query, onOpenEvidence, evidenceOpen, materialSourceLabel, approvalConnection, approvalsAvailable, requestedApproval, onApprovalUpdate, memoryAccess,
  reviewEnabled, reviewDefaults, reviewTools, reviewSource, reviewSubmit, reviseFromReview }) {
  const { api, workstation } = useContext(WorkspaceContext);
  const requestedOptions = Object.entries(item.sessionOptions ?? {}).map(([key, value]) =>
    `${extraOptionLabels[key] ?? key} ${value}`);
  const showLive = !item.result && liveStates.has(item.state);
  const statusBadge = <StatusBadge state={item.cancelledAt ? "cancelled" : item.state} />;
  const quoteRange = useRef(null);
  const succeeded = item.state === "succeeded";
  const showUsage = !item.cancelledAt && (item.telemetry || ["succeeded", "failed", "interrupted"].includes(item.state));
  const usage = showUsage && <MessageUsage><UsageSummary telemetry={item.telemetry} /></MessageUsage>;
  const replyActions = menu => <MessageFooter className="reply-toolbar" role="group" aria-label="回复操作">
    {succeeded && !item.review && item.sessionId && item.canResume !== false &&
      <ReplyAction icon={ArrowRight} label="继续此会话" text="继续" disabled={busy || dispatchUnavailable}
        onClick={() => onResume(item.assignmentId)} />}
    <ReplyAction icon={Forward} label="用此结果交接" text="交接" disabled={busy || dispatchUnavailable}
      onClick={() => onSelect(item.result.resultId)} />
    {succeeded && <ReplyAction icon={Quote} label="引用选段" data-quote-result={item.result.resultId}
      disabled={busy || dispatchUnavailable || !canQuote} onMouseDown={event => event.preventDefault()}
      onPointerDown={event => {
        quoteRange.current = event.isPrimary && event.button === 0 ? selectionFor(item.result.resultId) : null;
      }}
      onPointerCancel={() => { quoteRange.current = null; }}
      onClick={event => {
        const range = selectionFor(item.result.resultId) ?? (event.detail > 0 ? quoteRange.current : null);
        quoteRange.current = null;
        if (range) onQuote(item.result.resultId, range);
      }} />}
    <ReplyAction icon={ClipboardCheck} label="交付核对" aria-expanded={evidenceOpen} onClick={onOpenEvidence} />
    {usage}
    {menu}
  </MessageFooter>;
  const forkAction = item.canFork && item.forkStatus !== "unknown" && <button type="button"
    className="quiet failure-recovery-action" disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item, "fork")}>
    {item.forkStatus === "created" ? "继续已建立的分支" : "复制历史并继续"}
  </button>;
  return (
    <article className="assignment" id={`assignment-${item.assignmentId}`} data-assignment={item.assignmentId}
      data-result-id={item.result?.resultId}>
      <p className="sr-only">{label}</p>
      <div className="assignment-body" id={`turn-${item.assignmentId}`}>
      {!item.review && <Message align="end">
        <MessageContent className="message-user">
          <Bubble align="end" variant="muted" className="instruction">{highlightMatch(item.instruction, query)}</Bubble>
          {item.image && <p className="assignment-image muted">截图 · {item.image.name} · {imageSize(item.image.byteLength)}</p>}
        </MessageContent>
      </Message>}
      <Message><MessageContent className="agent-turn">
        {reviewEnabled && item.review && <ReviewHeader review={item.review} source={reviewSource} />}
        {reviewEnabled && item.reviewPlan && <ReviewPlan plan={item.reviewPlan} tools={reviewTools} />}
        {(item.state !== "succeeded" || item.cancelledAt) && <div className="message-status">
        {showLive ? <DispatchStage store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          fallback={statusBadge} /> : statusBadge}
        </div>}
        {approvalConnection && (approvalsAvailable || requestedApproval || workstation.targetBinding && showLive) && <DispatchApproval
          store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId} running={showLive} requested={requestedApproval}
          api={api} allowed={approvalsAvailable && !workstation.targetBinding} onUpdate={onApprovalUpdate}
          publicHref={workstation.shareOrigin ? id => workstation.shareTaskLink(taskId, `assignment-${item.assignmentId}`, location.origin, id) : undefined} />}
        {source && <>
          <p className="muted">交接来源 <a href={`#result-${source.resultId}`}>{source.label}</a>
            {" · "}{item.sourceRange ? "所选片段" : item.sourceRange === null ? "整段结果" : "当前版本无法核对范围"}</p>
          {item.sourceRange && typeof source.text === "string" && <HandoffHistory text={source.text} range={item.sourceRange} />}
        </>}
        {memoryAccess && item.hasContext && <ContextHistory api={api} taskId={taskId}
          assignmentId={item.assignmentId} state={item.state} access={memoryAccess} />}
        {item.hasMaterial && <FrozenMaterialHistory api={api} taskId={taskId} assignmentId={item.assignmentId}
          sourceLabel={materialSourceLabel} />}
        {forkSource ? <p className="muted">分叉来源 <a href={`#assignment-${forkSource.item.assignmentId}`}>{forkSource.label}</a></p>
          : item.resumed && <p className="muted">{resumeSource
          ? <>续聊来源 <a href={`#result-${resumeSource.item.result.resultId}`}>{resumeSource.label}</a></>
          : "接续已有会话"}</p>}
        {(item.modelId || item.reasoningEffort || requestedOptions.length > 0) && <p className="muted assignment-options">
          派发请求值 · {[item.modelId && `模型 ${item.modelId}`, item.reasoningEffort && `推理强度 ${item.reasoningEffort}`, ...requestedOptions]
            .filter(Boolean).join(" · ")}
        </p>}
        <DispatchMessages store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
          live={showLive} result={item.result} sourceMatch={matchIndex(item.result?.text, query) >= 0 ? query : ""}
          renderSourceText={text => highlightMatch(text, query)} />
        {(item.state === "failed" || item.state === "needs_check") && <DispatchFailureStage stage={item.failureStage} />}
        {item.error && <InlineNotice tone="status">{highlightMatch(item.error, query)}</InlineNotice>}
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
            {!item.forkFromAssignmentId && <button type="button" className="quiet"
              disabled={busy || dispatchUnavailable} onClick={() => onRestoreFailed(item)}>取回派发草稿</button>}
            <button type="button" className="quiet" onClick={() => onCopyText(item.instruction)}>复制本轮指令</button>
          </MessageFooter>
        </>}
        {item.resolution && <p className="muted">核对备注 {item.resolution}</p>}
        {item.cancelledAt && <p className="muted assignment-options">未执行</p>}
        {item.state === "queued" && <MessageFooter className="actions px-0">
          <span className="muted assignment-options">等待调度。</span>
          <CancelQueued assignmentId={item.assignmentId} taskId={taskId}
            onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
        </MessageFooter>}
        {showLive && onStop && <MessageFooter className="actions px-0">
          <StopExecution store={feedbackStore} taskId={taskId} assignmentId={item.assignmentId}
            disabled={cancelDisabled} submitting={cancellingPath === stopPath(item.assignmentId)}
            onStop={() => onStop(item.assignmentId, taskId)} />
        </MessageFooter>}
        {item.result && <div className="reply-actions">
          {succeeded
            ? <CopyHandoffMaterial result={item.result}
              sourceUrl={workstation.instanceId ? workstation.shareTaskLink(taskId, `result-${item.result.resultId}`, location.origin) : undefined}
              selectionFor={selectionFor}>{replyActions}</CopyHandoffMaterial>
            : replyActions()}
          {reviewEnabled && succeeded && !item.review && <MessageFooter className="reply-toolbar review-toolbar"
            role="group" aria-label="审稿与裁决">
            <ManualReview defaults={reviewDefaults} tools={reviewTools} item={item}
              disabled={busy || dispatchUnavailable} send={reviewSubmit} />
            <VerdictControls item={item} disabled={busy} send={reviewSubmit} />
          </MessageFooter>}
        </div>}
        {reviewEnabled && succeeded && item.result && item.review &&
          <VerdictControls item={item} source={reviewSource} disabled={busy}
            revise={reviseFromReview} send={reviewSubmit} />}
        {item.state === "needs_check" && (
          <form className="resolve" onSubmit={event => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            onSubmit(`/api/assignments/${encodeURIComponent(item.assignmentId)}/resolve`, {
              confirmedStopped: fields.has("confirmedStopped"),
              note: fields.get("note"),
            }, "人工核对");
          }}>
            <p className="muted">本轮执行结果未知。请在工作机核对旧执行。核对完成前，受影响的派发将继续等待。</p>
            {item.startedAt && <p className="muted">启动时间 <time dateTime={item.startedAt}>
              {new Date(item.startedAt).toLocaleString()}</time></p>}
            {item.pid && <p className="muted">工作机记录的进程 PID {item.pid}</p>}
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
              })[item.executionCheckpoint.processGroupStatus] ?? "无法确定"}。仍需核实进程归属。</p>}
            </>}
            <label className="check">
              <input type="checkbox" name="confirmedStopped" required />
              已在工作机核对旧执行及其写操作均已停止
            </label>
            <label>核对备注<input name="note" required maxLength={4096} /></label>
            <button disabled={busy}>记录核对</button>
          </form>
        )}
        {!item.result && usage}
      </MessageContent></Message>
      </div>
    </article>
  );
}
