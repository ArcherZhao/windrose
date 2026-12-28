import { sameTargetKind } from "./dispatch-targets.js";
import { externalRequestDigest } from "./pending-dispatch-identity.js";
import { dismissToast, notifyError, notifyStatus } from "./components/ui/toast.jsx";
import { forkTargetKey, forkTargetSource, setDraft } from "./composer-draft.js";
import { isSourceRange, isValidSourceRange } from "../../src/handoff.ts";
import { composerSettingsMediaType, instructionPartsMediaType } from "../../src/instruction-parts.ts";
import { contextCapability, contextReplay, dispatchPath, expectedWorkstationHeader, isContextCommand } from "./memory-client.js";
import { blocksDispatch, canRestoreCommand, taskTitlePath } from "./pending-commands.js";
import { keepDispatchDrafts, keepTextDrafts } from "./pwa-drafts.js";
import { documentUrl } from "./workspace-navigation.jsx";
import { taskLifecyclePath, validateTaskLifecycleReceipt } from "./task-lifecycle.js";
import { boundWorkstationPath } from "./workstation-scope.js";
import { reviewMutation } from "./review-client.js";
import { taskMovePath } from "./session-move.js";
import { isMissingTask, taskDetailPath, taskBodyPath } from "./workstation-task-reads.js";

const preferencesPath = /^\/api\/tools\/([^/]+)\/preferences$/;

const cancellationPath = /^\/api\/assignments\/[^/]+\/(?:cancel|stop|confirm-stopped)$/;

const clipboardFailure = "无法写入剪贴板，请检查浏览器权限后重试。";

const clipboardSuccess = "workspace-copy-success";

let latestCopyAttempt = 0;

export function isDispatchCommand(command) {
  return dispatchPath(command) === "/api/tasks" || /^\/api\/tasks\/[^/]+\/assignments(?:\/(?:excerpt|material|fork|recent))?$/.test(dispatchPath(command));
}

export function canCheckPendingReceipt(command) {
  return Boolean(command) && !canRestoreCommand(command) && (isDispatchCommand(command) || preferencesPath.test(command.path) ||
    cancellationPath.test(command.path) || reviewMutation(command.path) || taskLifecyclePath.test(command.path) || taskTitlePath.test(command.path) ||
    taskMovePath.test(command.path));
}

export function referenceRecoveryNeedsContextReview(command) {
  return command.contextRecovery === "references-downgraded" && command.input.context && command.input.context.enabled !== false;
}

export function pendingContextReview(command) {
  if (command.contextRecovery === "downgraded" || referenceRecoveryNeedsContextReview(command) ||
      ["identity-changed", "preview-stale"].includes(command.contextRecovery)) {
    return { workstationUuid: command.workstationUuid ?? null };
  }
}

export function isRecentCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/recent$/.test(dispatchPath(command));
}

export function isForkCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/fork$/.test(dispatchPath(command));
}

export function isMaterialCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/material$/.test(dispatchPath(command));
}

export function isExcerptCommand(command) {
  return /^\/api\/tasks\/[^/]+\/assignments\/excerpt$/.test(dispatchPath(command));
}

export function hasExcerptSource(command) {
  return typeof command.input?.sourceResultId === "string" && Boolean(command.input.sourceResultId) &&
    isSourceRange(command.input.sourceRange);
}

export function hasForkSource(command) {
  return typeof command.input?.forkFromAssignmentId === "string" && Boolean(command.input.forkFromAssignmentId.trim());
}

export async function restorePendingDispatchCommand({
  client, bootstrap, clearMissingTask, currentTaskId, dispatchOrigin, forkRefreshRequest, invalidateTaskDetail, originStillOpen,
  projects, recoverDispatch, setBusy, setMessage, setTask,
}, command) {
  const {
    api, beginWrite, getBindingError, workstation,
  } = client;
  const targetInstanceId = command.instanceId ?? null;
  if (getBindingError() || !workstation.matchesTarget(command) || command.externalDigest) return;
  const id = dispatchPath(command) === "/api/tasks" ? null : decodeURIComponent(command.path.split("/")[3]);
  const { sourceResultId, sourceRange, resumeFromAssignmentId, forkFromAssignmentId, revisionOfReviewId, revisionQuoteRange } = command.input;
  const origin = dispatchOrigin();
  const finishWrite = beginWrite();
  if (!finishWrite) return;
  setBusy(true);
  try {
    const anchorId = sourceResultId ? `result-${sourceResultId}` : resumeFromAssignmentId ? `assignment-${resumeFromAssignmentId}` : undefined;
    const original = id ? await api(taskDetailPath(id, bootstrap?.taskDetailCompact === true, anchorId), undefined, targetInstanceId) : null;
    if (!originStillOpen(origin, id)) return;
    if (original?.lifecycle === "archived") {
      setMessage("原任务已归档。恢复任务后可取回派发草稿，也可复制原指令。");
      return;
    }
    if (original?.lifecycle === "active" && id === currentTaskId.current) {
      setTask({ data: original, forkRefreshRequest });
      invalidateTaskDetail();
    }
    const resultSource = sourceResultId && original?.assignments.find(item => item.result?.resultId === sourceResultId);
    let selectedText = resultSource?.result?.text;
    if (sourceRange && resultSource?.bodiesLoaded === false) {
      const response = await api(taskBodyPath(id, [resultSource.assignmentId]), undefined, targetInstanceId);
      if (!originStillOpen(origin, id)) return;
      selectedText = response.bodies?.find(item => item.assignmentId === resultSource.assignmentId &&
        item.result?.resultId === sourceResultId)?.result?.text;
    }
    const originalProjectId = original?.projectId ?? command.input.projectId;
    const originalProject = projects.find(project => project.id === originalProjectId ||
      (originalProjectId && project.previousId === originalProjectId));
    if (!id && originalProject && !sameTargetKind(originalProject, command.input.kind)) {
      setMessage("原项目类型或归属已变化。可复制原指令并重新选择目标。");
      return;
    }
    if (originalProject?.deleted) {
      setMessage("原项目已删除。可复制原指令后重新选择项目。");
      return;
    }
    if (originalProject?.archived && !id) {
      setMessage("原项目已归档。恢复项目后可取回派发草稿。");
      return;
    }
    const projectId = originalProject?.id;
    if (!projects.some(project => project.id === projectId) || (isExcerptCommand(command) && !hasExcerptSource(command)) ||
      (isForkCommand(command) && !hasForkSource(command)) ||
      (sourceResultId && (resultSource?.state !== "succeeded" || sourceRange &&
        (typeof selectedText !== "string" || !isValidSourceRange(selectedText, sourceRange)))) ||
      (resumeFromAssignmentId && !isRecentCommand(command) && !original?.assignments.some(item =>
        item.assignmentId === resumeFromAssignmentId && item.state === "succeeded" && item.sessionId))) {
      setMessage("原项目或派发来源已不可用。可复制原指令后重新选择。");
      return;
    }
    const source = sourceResultId ? { resultId: sourceResultId, range: sourceRange }
      : resumeFromAssignmentId ? { assignmentId: resumeFromAssignmentId }
      : forkFromAssignmentId ? { forkFromAssignmentId, ...(command.input.cursorId ? { cursorId: command.input.cursorId,
        ...(forkTargetSource(command.input.target) ? { target: forkTargetSource(command.input.target) } : {}) } : {}) } : null;
    let removeRevision = false;
    if (revisionOfReviewId && source) {
      const review = original?.assignments.find(item => item.assignmentId === revisionOfReviewId && item.state === "succeeded");
      if (review?.review && ((source.resultId && source.resultId === review.result?.resultId) ||
        (source.assignmentId && source.assignmentId === review.review.sourceAssignmentId))) {
        source.revisionOfReviewId = revisionOfReviewId;
        if (revisionQuoteRange && source.assignmentId) source.revisionQuoteRange = revisionQuoteRange;
      } else {
        if (!window.confirm("原审稿关联无法核实。移除关联后取回原指令和派发设置？")) return;
        removeRevision = true;
      }
    }
    const unconfirmed = !canRestoreCommand(command);
    if (unconfirmed &&
      !window.confirm("原派发可能已受理或执行。取回仅结束本地核对，不会撤销原派发。继续吗？")) return;
    const contextChanged = command.contextRecovery === "downgraded" || command.contextRecovery === "identity-changed";
    if (contextChanged && !window.confirm(command.contextRecovery === "downgraded"
      ? "取回草稿后，可在不带上下文的情况下重新确认发送。继续取回？"
      : "当前工作机身份已变化。取回后请重新确认项目、文件引用、会话和上下文。继续取回？")) return;
    const input = { ...command.input };
    if (removeRevision) {
      delete input.revisionOfReviewId;
      delete input.revisionQuoteRange;
    }
    if (contextChanged) delete input.context;
    else if (input.context) {
      const { previewDigest, ...options } = input.context;
      input.context = options;
    }
    if (command.materialTextMissing) input.material = { ...input.material, requiresText: true };
    await recoverDispatch({ ...command, input }, id, projectId, source, { origin, unconfirmedFork: unconfirmed && isForkCommand(command) });
  } catch (error) {
    if (id && isMissingTask(error)) clearMissingTask(id, error.message);
    setMessage(error.status === 404 && error.fromApi ? "原任务已不可用。可复制原指令后重新选择。" : error.message);
  } finally {
    setBusy(false);
    finishWrite();
  }
}

export async function copyWorkspaceText({
  dispatchOrigin, originStillOpen,
}, text, message = "已复制原指令。", report) {
  const attempt = ++latestCopyAttempt;
  const origin = dispatchOrigin();
  if (report) report("");
  else dismissToast(clipboardSuccess);
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (attempt === latestCopyAttempt) notifyError(clipboardFailure);
    return;
  }
  if (attempt !== latestCopyAttempt) return;
  dismissToast(clipboardFailure);
  if (!originStillOpen(origin)) return;
  if (report) report(message);
  else notifyStatus(message, clipboardSuccess);
}

export async function sendPendingCommand({
  client, acceptedTitle, automaticReceiptChecks, clearMissingTask, composerInput, currentTaskId, dispatchOrigin,
  getRouteVisit, invalidateTaskDetail, onAccepted, onTaskLifecycleChange, onWorkstationUpdate, originStillOpen,
  readReceiptTarget, receiptTarget, refreshAfterAutomaticReceipts, refreshAfterCancel, onQueueCancelled, reportPreferenceFailure,
  setAcceptance, setBusy, setCancelMessage, setDispatchNotice, setMessage, setNeedsLogin, setQueueReload, setReload,
  setTask, wakeTaskPoll, reviewReasonDrafts,
}, command, checkOnly = false, origin = dispatchOrigin(), { fresh = false, automatic = false } = {}) {
  const {
    api, beginWrite, clearContextRecovery, dispatchDraftJournal, draftJournal, draftRestoreGenerations, drafts,
    findPending, getBindingError, hasStoredPending, isLoginError, markContextRecovery, markReceiptMissing,
    removePending, signalRetryResult, updatePendingRecovery, workstation,
  } = client;
  const targetInstanceId = command.instanceId ?? null;
  if (getBindingError() || !workstation.matchesTarget(command)) return;
  const dispatch = isDispatchCommand(command);
  const checkingChangedMutation = checkOnly && command.contextRecovery === "identity-changed" && !dispatch;
  if ((canRestoreCommand(command) && !checkingChangedMutation && command.contextRecovery !== "review-action-downgraded") ||
      (command.imageRecovery && !checkOnly)) return;
  const titleChange = taskTitlePath.exec(command.path);
  const finishWrite = fresh || automatic || titleChange ? null : beginWrite();
  if (!fresh && !automatic && !titleChange && !finishWrite) return;
  const writeEpoch = client.getWriteEpoch();
  const attempt = automatic && automaticReceiptChecks.current.get(command.key);
  const sharedAtStart = automatic && hasStoredPending(command.key);
  function superseded() {
    return automatic && (writeEpoch !== client.getWriteEpoch() ||
      automaticReceiptChecks.current.get(command.key) !== attempt ||
      (sharedAtStart && !hasStoredPending(command.key)) ||
      !canCheckPendingReceipt(findPending(command.key)));
  }
  const cancellation = cancellationPath.test(command.path);
  const lifecycle = taskLifecyclePath.exec(command.path);
  const taskMove = taskMovePath.exec(command.path);
  const structuredDispatch = dispatch && Boolean(command.input?.instructionParts);
  const contextCommand = isContextCommand(command);
  const reviewAction = reviewMutation(command.path);
  const excerpt = isExcerptCommand(command);
  const fork = isForkCommand(command);
  const recent = isRecentCommand(command);
  const preferences = preferencesPath.exec(command.path);
  const boundUuid = command.workstationUuid;
  const legacyWorkstationCommand = !boundUuid && (preferences || cancellation);
  let legacyTargetUnverified = false;
  let mutationError;
  const oldStop = cancellation && command.label === "停止旧执行";
  const confirmation = cancellation && command.path.endsWith("/confirm-stopped");
  const report = cancellation && !oldStop && !confirmation ? setCancelMessage : text => {
    if (lifecycle) {
      if (!automatic) notifyError(text);
      return;
    }
    if (fresh && (reviewAction || titleChange || taskMove) && originStillOpen(origin)) mutationError = { message: text };
    else setMessage(text, { pendingKey: dispatch || automatic ? command.key : undefined });
  };
  let checkingReceipt = automatic || checkOnly || command.materialTextMissing || (command.externalDigest && !command.input);
  let foundOriginalReceipt = false;
  let revisionUnavailable = false;
  let recentRouteMissing = false;
  let contextRouteMissing = false;
  let reviewRouteMissing = false;
  let contextIdentityUnknown = false;
  let referencesUnavailable = false;
  let confirmedTarget = false;
  let verifiedReceiptMissing = false;
  let replayed = false;
  const composerDispatch = dispatch && command.input?.composerSettings === true;
  let composerSettingsUnavailable = false;
  const waitingForImage = fresh && command.input?.imageId ? {
    url: origin.url, visit: origin.visit, message: "截图已上传，正在等待派发受理…",
  } : null;
  if (!automatic && !titleChange) {
    setBusy(true);
    setAcceptance(waitingForImage);
    setMessage("");
    setCancelMessage("");
  }
  try {
    let receipt;
    const receiptPath = `/api/commands/${encodeURIComponent(command.key)}`;
    const workstationHeader = boundUuid ? { [expectedWorkstationHeader]: boundUuid } : undefined;
    async function lookupReceipt() {
      const options = { headers: workstationHeader };
      try {
        return await api(boundWorkstationPath(receiptPath, boundUuid), options, targetInstanceId);
      } catch (error) {
        verifiedReceiptMissing = Boolean(boundUuid && error.fromApi && error.status === 404 &&
          error.errorCode === "COMMAND_RECEIPT_MISSING");
        if (!boundUuid || error.status !== 404 || error.errorCode === "COMMAND_RECEIPT_MISSING") throw error;
        // An old service can return an existing receipt without understanding the bound route.
        return api(receiptPath, options, targetInstanceId);
      }
    }
    if (!fresh && (dispatch || reviewAction || boundUuid || (!automatic && legacyWorkstationCommand))) {
      const target = automatic ? await readReceiptTarget(targetInstanceId) : await api("/api/bootstrap", undefined, targetInstanceId);
      if (superseded()) return "automatic-stale";
      confirmedTarget = Boolean(boundUuid && boundUuid === target.workstationUuid);
      const originalIdentityUnknown = !boundUuid && Boolean(target.workstationUuid);
      legacyTargetUnverified = Boolean(originalIdentityUnknown && legacyWorkstationCommand);
      reviewRouteMissing = reviewAction && target.capabilities?.independentReview !== true;
      const replay = originalIdentityUnknown ? "receipt-only" :
        reviewRouteMissing && (!target.workstationUuid || target.workstationUuid === boundUuid) ? "receipt-only" :
        contextCommand ? contextReplay(command, target) :
        !boundUuid || boundUuid === target.workstationUuid ? "original" :
        target.workstationUuid ? "identity-changed" : "receipt-only";
      if (replay === "identity-changed") {
        markContextRecovery(command, "identity-changed");
        setQueueReload(value => value + 1);
        report(dispatch ? "工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。"
          : "工作机身份已变化。原请求已保留，可恢复原连接后核对。");
        return mutationError;
      }
      if (replay === "receipt-only") {
        contextRouteMissing = contextCommand || (dispatch && boundUuid === null);
        contextIdentityUnknown = (dispatch || reviewAction) && (originalIdentityUnknown ||
          (boundUuid !== null && (!contextCommand || (!boundUuid && contextCapability(target)))));
        checkingReceipt = true;
      }
      if (composerDispatch && target.capabilities?.composerSettings !== true) {
        composerSettingsUnavailable = true;
        checkingReceipt = true;
      }
      if (command.input?.revisionOfReviewId && target.capabilities?.reviewRevision !== true) {
        revisionUnavailable = true;
        checkingReceipt = true;
      }
      if (structuredDispatch && target.capabilities?.projectFileReferences !== true) {
        referencesUnavailable = true;
        checkingReceipt = true;
      }
    }
    if (!fresh && !checkingReceipt && (dispatch || reviewAction || boundUuid)) {
      try {
        receipt = await lookupReceipt();
        foundOriginalReceipt = true;
      } catch (error) {
        if (error.status !== 404 || error.errorCode !== "COMMAND_RECEIPT_MISSING") throw error;
      }
    }
    if (!receipt && !checkingReceipt) {
      replayed = !fresh;
      automaticReceiptChecks.current.delete(command.key);
      if (replayed) receiptTarget.current = null;
      if (command.contextRecovery === "review-action-downgraded") {
        // The POST can commit even if the browser loses its response.
        clearContextRecovery(command);
      }
      try {
        const writePath = dispatch || reviewAction || lifecycle || titleChange || taskMove ? boundWorkstationPath(command.path, boundUuid) : command.path;
        receipt = await api(writePath, {
          method: "POST",
          headers: { "Content-Type": composerDispatch ? composerSettingsMediaType
            : structuredDispatch ? instructionPartsMediaType : "application/json",
            "Idempotency-Key": command.key, ...workstationHeader },
          body: JSON.stringify(command.input),
        }, targetInstanceId);
      } catch (error) {
        if (error.fromApi && error.errorCode === "TASK_NOT_FOUND") throw error;
        if (composerDispatch && error.status === 415) {
          composerSettingsUnavailable = true;
        } else if (structuredDispatch && error.status === 415) {
          referencesUnavailable = true;
        } else {
          const routeMissing = error.status === 404 && error.errorCode !== "DISPATCH_REJECTED";
          recentRouteMissing = recent && routeMissing && error.fromApi;
          reviewRouteMissing = reviewAction && routeMissing && (!error.fromApi || error.message === "Not Found");
          contextRouteMissing = contextCommand && routeMissing;
          if (!reviewRouteMissing) {
            if (routeMissing && boundUuid && !contextCommand) {
              const target = await api("/api/bootstrap", undefined, targetInstanceId);
              if (target.workstationUuid && target.workstationUuid !== boundUuid) {
                markContextRecovery(command, "identity-changed");
                setQueueReload(value => value + 1);
                report("工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。");
                return;
              }
              contextRouteMissing = !target.workstationUuid;
            }
            if (!contextRouteMissing && (fresh || !(excerpt || fork || recent) || error.status !== 404 || !error.fromApi ||
              error.errorCode === "DISPATCH_REJECTED")) throw error;
          }
        }
        // A downgraded workstation can still return a receipt for an earlier submission.
        checkingReceipt = true;
      }
    }
    if (checkingReceipt) {
      receipt = await lookupReceipt();
      if (superseded()) return "automatic-stale";
      foundOriginalReceipt = true;
    }
    if (preferences) {
      if (!receipt.preferences || typeof receipt.preferences !== "object") throw new Error("回执缺少工具默认设置");
      removePending(command.key);
      client.modelCatalogs.clear();
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else setReload(value => value + 1);
      if (originStillOpen(origin)) setMessage("已保存工具默认设置。", { tone: "status" });
      return;
    }
    if (typeof receipt.taskId !== "string") throw new Error("回执缺少任务标识");
    if (titleChange) {
      if (receipt.taskId !== decodeURIComponent(titleChange[1]) || receipt.title !== command.input.title ||
          !Number.isSafeInteger(receipt.taskRevision) || receipt.taskRevision < 0 ||
          typeof receipt.version !== "string" || !/^[a-f0-9]{64}$/.test(receipt.version)) throw new Error("无法确认任务标题回执");
      removePending(command.key);
      const previousTitle = acceptedTitle.current;
      if (currentTaskId.current === receipt.taskId &&
          !(previousTitle?.taskId === receipt.taskId && previousTitle.taskRevision > receipt.taskRevision)) {
        acceptedTitle.current = receipt;
      }
      setTask(current => {
        const data = current?.data;
        if (data?.taskId !== receipt.taskId || data.taskRevision > receipt.taskRevision) return current;
        const titleOnlyChange = data.title !== receipt.title && data.taskRevision + 1 === receipt.taskRevision;
        return { ...current, data: { ...data, title: receipt.title, taskRevision: receipt.taskRevision,
          version: titleOnlyChange || data.taskRevision === receipt.taskRevision ? receipt.version : data.version } };
      });
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else {
        setReload(value => value + 1);
        wakeTaskPoll.current?.();
        onWorkstationUpdate();
      }
      return receipt;
    }
    if (taskMove) {
      if (receipt.taskId !== decodeURIComponent(taskMove[1]) || typeof receipt.targetTaskId !== "string" ||
          !Array.isArray(receipt.assignmentIds)) throw new Error("无法确认移动回执");
      removePending(command.key);
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else {
        setReload(value => value + 1);
        wakeTaskPoll.current?.();
        onWorkstationUpdate();
      }
      return receipt;
    }
    if (lifecycle) {
      validateTaskLifecycleReceipt(command, receipt);
      removePending(command.key);
      if (receipt.lifecycle === "deleted") clearMissingTask(receipt.taskId, "找不到任务");
      onTaskLifecycleChange(command.workstationUuid, receipt);
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else setReload(value => value + 1);
      return receipt;
    }
    if (cancellation) {
      removePending(command.key);
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else refreshAfterCancel(receipt.taskId);
      // A cancelled queue entry hands its instruction back, whether the receipt came now or from a later check.
      if (/\/cancel$/.test(command.path)) onQueueCancelled?.(receipt, command);
      if (originStillOpen(origin)) {
        if (confirmation) setMessage("已记录本机核对结果，原会话已释放。", { tone: "status" });
        else if (oldStop) setMessage("已请求停止旧执行。", { tone: "status" });
        else report(command.path.endsWith("/stop") ? "已请求停止执行。" : "已取消排队派发。");
      }
      return;
    }
    if (reviewAction) {
      const [, , , taskKey, , assignmentKey, operation] = command.path.split("/");
      const assignmentId = decodeURIComponent(assignmentKey);
      const revised = command.input.verdict === "revised" && !command.input.reasonOnly;
      if (receipt.taskId !== decodeURIComponent(taskKey) || typeof receipt.assignmentId !== "string" ||
          operation === "verdict" && (receipt.verdict !== command.input.verdict ||
            (revised ? receipt.reviewAssignmentId : receipt.assignmentId) !== assignmentId ||
            !Array.isArray(receipt.reasonTags) || !(receipt.note === null || typeof receipt.note === "string") ||
            typeof receipt.updatedAt !== "string" || !Number.isFinite(Date.parse(receipt.updatedAt)))) {
        throw new Error("无法确认审稿或裁决回执");
      }
      if (operation === "verdict") reviewReasonDrafts.settle(command.key, receipt);
      removePending(command.key);
      if (automatic) refreshAfterAutomaticReceipts.current = true;
      else {
        setReload(value => value + 1);
        wakeTaskPoll.current?.();
        onWorkstationUpdate();
      }
      // Navigation and composer changes still belong to the original visit.
      return originStillOpen(origin) ? { receipt } : undefined;
    }
    if (command.externalDigest && !command.input) {
      client.acceptExternalReceipt(command.key);
      removePending(command.key);
      if (originStillOpen(origin)) setAcceptance({ taskId: receipt.taskId, url: documentUrl(), visit: getRouteVisit(), message: "已查到原跨机交接任务。" });
      setReload(value => value + 1);
      onWorkstationUpdate();
      return "settled";
    }
    const stillAtOrigin = originStillOpen(origin);
    // A dispatch is accepted into the task in its path, except a cursor fork sent to another task.
    const routeTask = /^\/api\/tasks\/([^/]+)\/assignments/.exec(dispatchPath(command))?.[1];
    const sourceTaskId = routeTask ? decodeURIComponent(routeTask) : null;
    const crossTask = Boolean(dispatch && sourceTaskId && receipt.taskId !== sourceTaskId);
    const currentDraftKey = composerInput.current?.element?.dataset.draftKey;
    const sameDraft = origin.draftKey === undefined ? !drafts.current.has(currentDraftKey)
      : currentDraftKey === origin.draftKey && drafts.current.get(currentDraftKey)?.revision === origin.draftRevision;
    removePending(command.key);
    if (command.draft?.persistentRevision) {
      void draftJournal.remove(command.draft.key, command.draft.persistentRevision).catch(() => {});
      void dispatchDraftJournal.remove(command.draft.key, command.draft.persistentRevision).catch(() => {});
    }
    if (command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
      drafts.current.delete(command.draft.key);
      draftRestoreGenerations.current.delete(command.draft.key);
      client.modelChoices.delete(command.draft.key);
      const choiceKey = sourceTaskId;
      const choice = client.dispatchChoices.get(choiceKey);
      if (command.externalDigest) {
        client.clearExternalDraft(command.draft.key);
      } else if (command.input?.cursorId) {
        const transient = client.dispatchSources.get(sourceTaskId);
        if (transient?.source?.cursorId === command.input.cursorId &&
          transient.source.forkFromAssignmentId === command.input.forkFromAssignmentId &&
          forkTargetKey(transient.source.target) === forkTargetKey(command.input.target)) {
          if (transient.beforeFork) client.dispatchSources.set(sourceTaskId, transient.beforeFork);
          else client.dispatchSources.delete(sourceTaskId);
        }
      } else if (choice?.draftKey === command.draft.key || (choiceKey === null && choice?.project === command.input.projectId && sameTargetKind(choice, command.input.kind))) {
        client.dispatchChoices.delete(choiceKey);
      } else if (choiceKey !== null && choice && choice.sessionMode !== "recent") {
        if (choice.tool) client.dispatchChoices.set(choiceKey, { ...choice, sessionMode: "recent", sessionId: "" });
        else client.dispatchChoices.delete(choiceKey);
      }
      if (choiceKey !== null && !command.input?.cursorId) client.dispatchSources.delete(sourceTaskId);
      client.updateDispatchRecoveries(current => {
        const next = new Map(current);
        next.delete(command.draft.key);
        if (command.input?.cursorId && sourceTaskId) {
          const taskKey = JSON.stringify(["task", sourceTaskId]);
          const source = next.get(taskKey)?.source;
          if (source?.cursorId === command.input.cursorId && source.forkFromAssignmentId === command.input.forkFromAssignmentId) next.delete(taskKey);
        }
        return next;
      });
      client.draftCleared(command.draft.key);
    }
    const confirmedNewTaskRetry = origin.taskId === null && !checkOnly && !automatic && !foundOriginalReceipt;
    const navigateAccepted = Boolean(dispatch && (fresh || confirmedNewTaskRetry) && !automatic && sameDraft && stillAtOrigin && !foundOriginalReceipt);
    if (crossTask) {
      // The fork stays reachable from here; the reader keeps their place in the source task.
      if (stillAtOrigin) setAcceptance({ taskId: receipt.taskId, assignmentId: receipt.assignmentId, url: documentUrl(),
        visit: getRouteVisit(), kind: "fork", actionLabel: "前往", message: "已分叉到其他任务" });
    } else if (dispatch) onAccepted(receipt, navigateAccepted);
    if (dispatch && !crossTask && (!navigateAccepted || command.input?.imageId)) {
      setAcceptance({ taskId: receipt.taskId, assignmentId: receipt.assignmentId, url: documentUrl(), visit: getRouteVisit(),
        message: foundOriginalReceipt ? "已查到原回执，工作机已受理。"
          : command.input?.imageId ? "带图派发已受理。" : "工作机已受理派发。" });
    }
    if (automatic) refreshAfterAutomaticReceipts.current = true;
    else {
      setReload(value => value + 1);
      onWorkstationUpdate();
    }
  } catch (error) {
    if (superseded()) return "automatic-stale";
    if (error.errorCode === "TARGET_BINDING_CHANGED") {
      report("原请求已保留，可在恢复原连接后核对。");
    } else if (command.workstationUuid && error.errorCode === "WORKSTATION_IDENTITY_CHANGED") {
      if (automatic) receiptTarget.current = null;
      markContextRecovery(command, "identity-changed");
      setQueueReload(value => value + 1);
      report(dispatch ? "工作机身份已变化。原请求已保留，可取回草稿后在当前工作机重新确认。"
        : "工作机身份已变化。原请求已保留，可恢复原连接后核对。");
    } else if (isLoginError(error)) {
      setNeedsLogin(true);
      report(workstation.targetBinding ? "请求已暂存。更新本机连接配置后可核对。" : "请求已暂存。重新登录后可核对。");
    } else if (!checkingReceipt && error.fromApi && contextCommand &&
      ["CONTEXT_PREVIEW_STALE", "CONTEXT_PIN_INVALID"].includes(error.errorCode)) {
      if (fresh && command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
        removePending(command.key);
        if (originStillOpen(origin)) setMessage(error.message);
        return "context-stale";
      }
      markContextRecovery(command, "preview-stale");
      report("上下文预览已变化。可取回草稿并重新预览。");
    } else if (!checkingReceipt && error.fromApi && error.errorCode === "SESSION_SETTINGS_CHANGED") {
      if (fresh && command.draft && drafts.current.get(command.draft.key)?.revision === command.draft.revision) {
        removePending(command.key);
        if (originStillOpen(origin)) setMessage(error.message);
      } else {
        updatePendingRecovery(command, "rejected");
        report(`${error.message}。工作机未受理，可取回原派发草稿。`);
      }
    } else if (!checkingReceipt && dispatch && error.errorCode === "FILE_REFERENCE_BINDING_CHANGED") {
      updatePendingRecovery(command, "rejected");
      report(`${error.message}。请取回草稿并重新选择项目文件。`);
    } else if (!checkingReceipt && dispatch && error.fromApi && error.status === 409 && error.errorCode === "TASK_ARCHIVED") {
      updatePendingRecovery(command, "rejected");
      if (currentTaskId.current && dispatchPath(command).startsWith(`/api/tasks/${encodeURIComponent(currentTaskId.current)}/`)) {
        invalidateTaskDetail();
      }
      report(`${error.message}。工作机未受理，恢复任务后可取回派发草稿。`);
    } else if (!checkingReceipt && dispatch && isMissingTask(error)) {
      updatePendingRecovery(command, "rejected");
      if (currentTaskId.current && dispatchPath(command).startsWith(`/api/tasks/${encodeURIComponent(currentTaskId.current)}/`)) {
        clearMissingTask(currentTaskId.current, error.message);
      }
      report(`${error.message}。工作机未受理，可复制原指令。`);
    } else if (recent && !checkingReceipt && error.status === 503 && error.errorCode === "AUTO_RESUME_UNVERIFIED") {
      report("暂时无法确认会话恢复能力。原请求仍待核对，可稍后重试。");
    } else if (recent && !checkingReceipt && [400, 404, 409, 422].includes(error.status)) {
      // Another tab may already have submitted this same key.
      const staleRecent = error.fromApi && error.status === 409 && error.errorCode === "AUTO_RESUME_STALE";
      if ((staleRecent || recentRouteMissing) &&
        dispatchPath(command) === `/api/tasks/${encodeURIComponent(currentTaskId.current)}/assignments/recent`) {
        invalidateTaskDetail();
      }
      const message = recentRouteMissing ? "当前工作机不支持自动续聊" : error.message;
      report(`${message}。原请求仍待核对。`);
    } else if (checkingReceipt && error.fromApi && error.status === 404 && error.errorCode === "COMMAND_RECEIPT_MISSING") {
      const missingOnOriginalTarget = verifiedReceiptMissing && confirmedTarget;
      if (command.externalDigest) {
        markReceiptMissing(command.key);
        report("暂未找到跨机交接回执。重新选择相同材料和指令可用原请求重试。");
        return automatic ? "receipt-missing" : undefined;
      }
      if (missingOnOriginalTarget) {
        const current = findPending(command.key);
        const unblock = automatic && current && blocksDispatch(current);
        if (current && !current.receiptMissing && (unblock || revisionUnavailable)) {
          markReceiptMissing(command.key);
        }
        if (unblock) setDispatchNotice(notice => notice?.pendingKey === command.key ? null : notice);
      }
      if (reviewAction && reviewRouteMissing) {
        markContextRecovery(command, "review-action-downgraded");
        setReload(value => value + 1);
        report("工作机当前不支持审稿或裁决，暂未查到原回执。可保留原请求，待恢复支持后重新确认。");
      } else if (contextIdentityUnknown) {
        markContextRecovery(command, "identity-changed");
        setQueueReload(value => value + 1);
        report("原请求没有可核对的工作机身份，可取回草稿后在当前工作机重新确认。");
      } else if (contextRouteMissing) {
        markContextRecovery(command, "downgraded");
        setReload(value => value + 1);
        setQueueReload(value => value + 1);
        report("工作机已降级且原请求未入库，请确认是否在不带上下文的情况下重新发送。");
      } else if (referencesUnavailable) {
        markContextRecovery(command, "references-downgraded");
        setReload(value => value + 1);
        report("工作机当前不支持结构化文件引用。可取回草稿，将引用转为路径文字后重新提交。");
      } else if (composerSettingsUnavailable) {
        updatePendingRecovery(command, "rejected");
        setReload(value => value + 1);
        report("工作机当前无法核对会话设置。原请求未入库，可取回草稿并重新提交。");
      } else if (command.materialTextMissing) {
        updatePendingRecovery(command, "noReceipt");
        report("工作机暂未找到原回执。可继续核对，或确认原派发可能已受理后取回草稿并重新选材。");
      } else if (command.imageRecovery) {
        updatePendingRecovery(command, "noReceipt");
        report("工作机暂未找到原回执。可复制原指令并结束核对。");
      } else if (excerpt && hasExcerptSource(command)) {
        report("工作机暂未找到回执。可升级后重试，或取回交接草稿。");
      } else if (fork && hasForkSource(command)) {
        report("工作机暂未找到回执。可继续核对，或确认受理状态未知后取回分叉草稿。");
      } else if (revisionUnavailable) {
        report("当前工作机无法记录审稿修订归因，且未找到原回执。可取回草稿并明确移除关联。");
      } else if (recentRouteMissing) {
        report("当前工作机不支持自动续聊，且暂未找到原回执。原请求仍待核对。");
      } else if (legacyTargetUnverified || (automatic && legacyWorkstationCommand)) {
        report("暂未查到旧请求回执，原工作机身份无法核实。原请求已保留。");
      } else if (!automatic || !missingOnOriginalTarget) {
        report("工作机暂未找到回执。可用同一请求重试。");
      }
      return automatic ? "receipt-missing" : mutationError;
    } else if (!checkingReceipt && command.input?.imageId && error.status === 422 && error.fromApi) {
      const unavailable = error.errorCode === "INPUT_IMAGE_UNAVAILABLE";
      updatePendingRecovery(command, unavailable ? "unavailable" : "verify");
      report(unavailable ? "原截图引用已失效。可取回派发草稿并重新附图。" : `${error.message}。请先核对原回执。`);
    } else if (!checkingReceipt && dispatch && ["DISPATCH_REJECTED", "REVISION_SOURCE_INVALID"].includes(error.errorCode) &&
      (error.status === 400 || error.status === 404)) {
      updatePendingRecovery(command, "rejected");
      report(`${error.message}。工作机未受理，可取回原派发草稿。`);
    } else if (!checkingReceipt && fork && error.fromApi && error.status === 409 && error.errorCode === "FORK_REJECTED") {
      updatePendingRecovery(command, "rejected");
      setReload(value => value + 1);
      report(`${error.message}。工作机未受理，可取回原派发草稿。`);
    } else if (!checkingReceipt && isMaterialCommand(command) && error.status === 404 && error.fromApi && fresh) {
      updatePendingRecovery(command, "rejected");
      report("当前工作机或中继不支持固定材料交接。可取回草稿并明确移除材料。");
    } else if (!checkingReceipt && fork && error.status === 404 && error.fromApi && fresh) {
      updatePendingRecovery(command, "rejected");
      report("当前工作机或中继不支持分叉派发。可取回草稿后改用带交接新开。");
    } else if (!checkingReceipt && !dispatch && error.fromApi && [400, 404, 409, 413, 415, 422].includes(error.status)) {
      removePending(command.key);
      if ((lifecycle || titleChange || taskMove) && [404, 409].includes(error.status)) setReload(value => value + 1);
      if (cancellation && error.status === 409) refreshAfterCancel(command.cancelTaskId);
      if (preferences) reportPreferenceFailure(error.message, preferences[1], command.input.projectId, origin, command.input.kind);
      else report(error.message);
    } else {
      report(`${error.message}。请求已暂存，恢复连接后可核对。`);
      if (automatic && (error.status === undefined || error.status === 408 || error.status === 429 || error.status >= 500)) {
        return "receipt-retry";
      }
    }
    return mutationError;
  } finally {
    if (!automatic && !titleChange) setBusy(false);
    if (waitingForImage) setAcceptance(current => current === waitingForImage ? null : current);
    finishWrite?.();
    if (replayed) {
      try { signalRetryResult(command.key); } catch {}
    }
  }
}

export async function submitCommand({
  client, bootstrap, busy, dispatchOrigin, pendingDispatchCandidate, pendingDispatchProblem, onPending,
  reportPreferenceFailure, send, setBusy, setCancelMessage, setMessage, setNeedsLogin, setPending, setReload,
}, path, input, label, snapshot, cancelTaskId) {
  const {
    api, beginWrite, dispatchDraftJournal, draftJournal, drafts, getBindingError, imageDraftIds, isLoginError,
    pendingCommands, savePending, setUploadingImage, workstation,
  } = client;
  const commands = pendingCommands();
  const external = input.material?.kind === "external";
  const titleChange = taskTitlePath.test(path);
  if (getBindingError() || (!titleChange && (busy || commands.some(blocksDispatch)))) return;
  const preferences = preferencesPath.exec(path);
  const reviewAction = reviewMutation(path);
  const lifecycle = taskLifecyclePath.test(path);
  const taskMove = taskMovePath.test(path);
  if ((preferences || cancelTaskId || reviewAction || lifecycle || titleChange || taskMove) && commands.some(command => !canRestoreCommand(command) &&
      command.path === path && (!preferences || command.input?.projectId === input.projectId && sameTargetKind(command.input, input.kind)))) {
    const message = "同一操作的原请求仍待核对，请在卡片中重试原请求。";
    if (reviewAction || titleChange || taskMove) return { message };
    if (lifecycle) notifyError(message);
    else if (cancelTaskId) setCancelMessage(message);
    else reportPreferenceFailure(message, preferences[1], input.projectId, dispatchOrigin(), input.kind);
    return;
  }
  const dispatchCandidate = snapshot && pendingDispatchCandidate(snapshot.key, path, input, snapshot.image,
    snapshot.dispatchIdentity, snapshot.expectedWorkstationUuid);
  const pendingProblem = dispatchCandidate && pendingDispatchProblem(commands, dispatchCandidate);
  if (pendingProblem) {
    setMessage(pendingProblem);
    return;
  }
  const contextCommand = isContextCommand({ path, input });
  const structuredDispatch = Boolean(input.instructionParts);
  const expectedWorkstation = snapshot ? snapshot.expectedWorkstationUuid : bootstrap?.workstationUuid;
  if ((external || contextCommand || structuredDispatch || reviewAction || lifecycle || titleChange || taskMove) && !expectedWorkstation) {
    if (reviewAction || titleChange || taskMove) return { message: "暂时无法确认工作机身份，请稍后重试。" };
    if (lifecycle) notifyError("暂时无法确认工作机身份，请稍后重试。");
    else setMessage("暂时无法确认工作机身份，请稍后重试。");
    return;
  }
  const finishWrite = titleChange ? null : beginWrite();
  if (!titleChange && !finishWrite) return;
  if (snapshot && isDispatchCommand({ path, input })) input = { ...input, clientSubmittedAt: new Date().toISOString() };
  const origin = dispatchOrigin();
  const targetInstanceId = workstation.instanceId;
  if (!titleChange) {
    setBusy(true);
    setMessage("");
    setCancelMessage("");
  }
  try {
    // A failed capability check has no dispatch receipt. Keep the draft editable
    // without creating a pending command or uploading an attachment.
    if (expectedWorkstation === null || input.revisionOfReviewId) {
      try {
        const target = await api("/api/bootstrap", undefined, targetInstanceId);
        if ((target.workstationUuid ?? null) !== expectedWorkstation) {
          setReload(value => value + 1);
          setMessage("工作机身份已变化。草稿已保留，请在当前工作机重新确认。");
          return;
        }
        if (input.revisionOfReviewId && target.capabilities?.reviewRevision !== true) {
          setReload(value => value + 1);
          setMessage("工作机已停止支持修订归因。尚未发送，请核对草稿。");
          return;
        }
      } catch (error) {
        if (isLoginError(error)) setNeedsLogin(true);
        setMessage(`${error.message}。草稿已保留，可在恢复连接后重新确认。`);
        return;
      }
    }
    const draftWrites = [];
    if (!external && snapshot && keepTextDrafts()) {
      draftWrites.push(draftJournal.record(snapshot.key, snapshot.revision, input.instruction, undefined, snapshot.contextReview, input));
    }
    if (!external && snapshot?.dispatch && keepDispatchDrafts()) {
      draftWrites.push(dispatchDraftJournal.record(snapshot.key, snapshot.revision, input.instruction, snapshot.dispatch, snapshot.contextReview, input));
    }
    const persistentDraft = draftWrites.length ? Promise.any(draftWrites).then(() => snapshot.revision, () => null) : null;
    if (snapshot?.image) {
      const { file, mimeType } = snapshot.image;
      const query = new URLSearchParams({ name: file.name });
      let draft = drafts.current.get(snapshot.key);
      if (draft?.revision === snapshot.revision && draft.uploadError !== undefined) {
        const { uploadError, ...clearedDraft } = draft;
        draft = clearedDraft;
        drafts.current.set(snapshot.key, draft);
      }
      setUploadingImage(snapshot.key);
      try {
        const imagePath = `/api/projects/${encodeURIComponent(snapshot.projectId)}/input-images?${query}`;
        const uploaded = await api(boundWorkstationPath(imagePath, expectedWorkstation), {
          method: "POST", headers: { "Content-Type": mimeType,
            ...(expectedWorkstation ? { [expectedWorkstationHeader]: expectedWorkstation } : {}) }, body: file,
        }, targetInstanceId);
        if (typeof uploaded.imageId !== "string" || !uploaded.imageId) throw new Error("上传回执缺少图片标识。");
        input = { ...input, imageId: uploaded.imageId };
      } catch (error) {
        if (isLoginError(error)) setNeedsLogin(true);
        const bindingRejected = expectedWorkstation &&
          ([404, 415].includes(error.status) || error.errorCode === "WORKSTATION_IDENTITY_CHANGED");
        let retained = drafts.current.get(snapshot.key);
        if (retained === draft && retained?.revision === snapshot.revision) {
          if (bindingRejected && !retained.contextReview) {
            const contextReview = { workstationUuid: expectedWorkstation };
            retained = setDraft(drafts.current, snapshot.key, { contextReview });
            if (!external && keepTextDrafts()) {
              void draftJournal.record(snapshot.key, retained.revision, input.instruction, undefined, contextReview, input).catch(() => {});
            }
            if (!external && snapshot.dispatch && keepDispatchDrafts()) {
              void dispatchDraftJournal.record(snapshot.key, retained.revision, input.instruction, snapshot.dispatch, contextReview, input).catch(() => {});
            }
          }
          drafts.current.set(snapshot.key, { ...retained, uploadError: `截图上传失败。${error.message} 草稿已保留，可重新提交。` });
        }
        if (bindingRejected) setReload(value => value + 1);
        return;
      } finally {
        setUploadingImage(null);
      }
      const pending = pendingCommands();
      if (pending.some(blocksDispatch)) {
        setPending(pending);
        setMessage("有请求待核对。请先核对后再提交截图。");
        return;
      }
    }
    if (getBindingError()) return;
    const externalDigest = external ? await externalRequestDigest(path, expectedWorkstation, input) : undefined;
    const original = externalDigest && pendingCommands().find(command => command.externalDigest === externalDigest && command.workstationUuid === expectedWorkstation && command.path === path);
    if (original && !window.confirm("原跨机交接仍待核对。使用原请求标识重试？")) return;
    const command = { key: original?.key ?? crypto.randomUUID(), path, input, label,
      ...(externalDigest ? { externalDigest } : {}),
      ...(expectedWorkstation !== undefined ? { workstationUuid: expectedWorkstation } : {}),
      ...(targetInstanceId ? { instanceId: targetInstanceId } : {}),
      ...(workstation.targetBinding ? { targetBinding: workstation.targetBinding } : {}),
    };
    if (snapshot) {
      command.draft = { key: snapshot.key, revision: snapshot.revision };
      const persistentRevision = await persistentDraft;
      if (persistentRevision) command.draft.persistentRevision = persistentRevision;
      if (snapshot.image) {
        const file = snapshot.image.file;
        const imageDraftId = imageDraftIds.get(file) ?? crypto.randomUUID();
        imageDraftIds.set(file, imageDraftId);
        command.draft.imageDraftId = imageDraftId;
      }
      if (snapshot.dispatchIdentity) command.dispatchIdentity = snapshot.dispatchIdentity;
      const latestProblem = pendingDispatchProblem(pendingCommands(), dispatchCandidate);
      if (latestProblem) {
        setMessage(latestProblem);
        return;
      }
    }
    if (cancelTaskId) command.cancelTaskId = cancelTaskId;
    savePending(command, { retainInTab: isDispatchCommand(command) });
    onPending?.(command);
    return await send(command, false, origin, { fresh: true });
  } catch {
    const failure = "浏览器无法暂存请求。请允许本地存储后重试。";
    if (reviewAction || titleChange || taskMove) return { message: failure };
    if (lifecycle) notifyError(failure);
    else if (cancelTaskId) setCancelMessage(failure);
    else if (preferences) reportPreferenceFailure(failure, preferences[1], input.projectId, origin, input.kind);
    else setMessage(failure);
  } finally {
    if (finishWrite) {
      finishWrite();
      setBusy(false);
    }
  }
}
