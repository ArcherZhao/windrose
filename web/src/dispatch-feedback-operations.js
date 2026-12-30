import { liveStates } from "./task-status.js";

export function operationDeadline(feedback, request) {
  return feedback.receivedAt + Date.parse(request.expiresAt) - Date.parse(feedback.serverTime);
}

export function feedbackRequests(feedback, kind) {
  const requests = feedback?.[kind + "s"] ?? (feedback?.[kind] ? [feedback[kind]] : []);
  return [...new Map(requests.map(request => [request.requestId, request])).values()];
}

export function feedbackOperation(feedback, kind, request) {
  return {
    taskId: feedback?.taskId,
    assignmentId: feedback?.assignmentId,
    kind,
    requestId: request?.requestId,
    deadline: request?.expiresAt && operationDeadline(feedback, request),
    childKey: request?.childKey,
    generation: request?.childKey
      ? request.generation ?? feedback?.subagents?.find(child => child.childKey === request.childKey)?.generation
      : undefined,
  };
}

export function childWorkEnded(child) {
  return ["idle", "cancelled", "completed", "failed"].includes(child?.state);
}

export function operationNeedsCheck(entry) {
  return entry.phase === "unknown" || entry.outcome === "unknown" || Boolean(entry.unknown);
}

export async function parentNotificationFingerprint(key) {
  const bytes = new TextEncoder().encode("windrose-parent-notification-v1:" + key);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function childControlSettled(entry, child, revision) {
  if (!child || (entry.kind !== "cancel" && entry.kind !== "notify")) return false;
  // An authoritative higher generation supersedes this control. It may arrive
  // first in the final detail/body after polling missed the live transition.
  if (Number.isSafeInteger(entry.generation) && Number.isSafeInteger(child.generation) &&
      child.generation > entry.generation) return true;
  if (entry.generation !== child.generation) return false;
  if (entry.kind === "cancel") return childWorkEnded(child);
  if (child.parentNotification === "injected") {
    return !child.parentNotificationFingerprint || child.parentNotificationFingerprint === entry.notificationFingerprint;
  }
  if (!["failed", "unavailable"].includes(child.parentNotification) ||
      (revision !== undefined && !(revision > entry.revision))) return false;
  if (child.parentNotificationFingerprint) {
    return child.parentNotificationFingerprint === entry.notificationFingerprint;
  }
  // Older workstations report no attempt identity. A first notification can
  // advance from no result to a definite rejection, but after a previous
  // failure a fresh revision alone could be reporting that earlier attempt.
  return revision !== undefined && entry.previousNotification === null && child.canNotifyParent === true;
}

const appendReceiptPrefix = workstationUuid => `windrose.append.owner.${encodeURIComponent(workstationUuid)}.`;
const appendReceiptSlot = (workstationUuid, taskId, assignmentId) =>
  appendReceiptPrefix(workstationUuid) + JSON.stringify([taskId, assignmentId]);

function appendReceiptStorage(work) {
  try {
    if (globalThis.sessionStorage) return work(globalThis.sessionStorage);
  } catch { /* Private browsing or a full storage quota can restrict storage. */ }
}

function blocksOtherControl(entry) {
  if (entry?.kind === "steer") return entry.phase === "sending" || entry.phase === "checking" || Boolean(entry.unknown);
  if (entry?.kind === "notify") return ["sending", "unknown"].includes(entry.outcome);
  return false;
}

export function createFeedbackOperations(getFeedback) {
  let identity;
  let epoch = 0;
  let approvalEpoch = 0;
  let scope = { active: true, approvalAllowed: true };
  let operations = new Map();
  let pendingOperations = new Map();
  let steers = [];
  const pendingListeners = new Set();
  const steerListeners = new Set();
  const operationListeners = new Map();
  const scopeListeners = new Set();
  const controlListeners = new Set();
  let scopeVersion = 0;
  let expiryTimer;
  const keyFor = info => JSON.stringify([epoch, info.kind === "approval" ? approvalEpoch : null,
    info.taskId, info.assignmentId, info.kind, info.requestId, info.childKey, info.generation]);
  // The task summary only reads uncertain operations. Matching keys already
  // fix the request identity, so only changes to membership or deadlines matter.
  function updatePendingOperations() {
    let count = 0;
    let changed = false;
    for (const [key, entry] of operations) {
      if (!operationNeedsCheck(entry)) continue;
      count++;
      if (!pendingOperations.has(key) || pendingOperations.get(key).deadline !== entry.deadline) changed = true;
    }
    if (!changed && count === pendingOperations.size) return false;
    pendingOperations = new Map([...operations].filter(([, entry]) => operationNeedsCheck(entry)));
    return true;
  }
  const notifyPending = () => { for (const listener of pendingListeners) listener(); };
  const changed = next => {
    if (next === operations) return;
    const previous = operations;
    operations = next;
    const pendingChanged = updatePendingOperations();
    clearTimeout(expiryTimer);
    const deadline = Math.min(...[...next.values()].map(entry => entry.deadline ?? Infinity));
    if (Number.isFinite(deadline)) {
      expiryTimer = setTimeout(() => prune(entry => entry.deadline <= performance.now()), Math.max(1, deadline - performance.now() + 1));
      expiryTimer?.unref?.();
    }
    for (const [key, callbacks] of operationListeners) {
      if (previous.get(key) !== next.get(key)) for (const listener of callbacks) listener();
    }
    if (pendingChanged) notifyPending();
    const nextSteers = [...next.values()].filter(entry => entry.kind === "steer" &&
      (entry.attempt || entry.statusMessage || entry.text));
    if (nextSteers.length !== steers.length || nextSteers.some((entry, index) => entry !== steers[index])) {
      steers = nextSteers;
      for (const listener of steerListeners) listener();
    }
    if (controlListeners.size && ([...next].some(([key, entry]) => blocksOtherControl(entry) !== blocksOtherControl(previous.get(key))) ||
        [...previous].some(([key, entry]) => !next.has(key) && blocksOtherControl(entry)))) {
      for (const listener of controlListeners) listener();
    }
  };
  const prune = predicate => {
    const next = new Map(operations);
    for (const [key, entry] of next) if (predicate(entry)) next.delete(key);
    if (next.size !== operations.size) changed(next);
  };
  function requestDeadline(entry, feedback) {
    const request = feedbackRequests(feedback, entry.kind).find(item =>
      item.requestId === entry.requestId && item.childKey === entry.childKey);
    if (!request) return;
    // A missing request while stopping can remain uncertain. A present
    // request for a different generation is invalid even while stopping.
    if (feedbackOperation(feedback, entry.kind, request).generation !== entry.generation) return NaN;
    return operationDeadline(feedback, request);
  }
  function sameGeneration(entry, feedback) {
    if (!entry.childKey || entry.generation === undefined) return true;
    const child = feedback.subagents?.find(item => item.childKey === entry.childKey);
    return child?.generation === entry.generation;
  }
  function controlBusy(info) {
    if (info.kind !== "steer" && info.kind !== "notify") return false;
    for (const entry of operations.values()) {
      if (entry.taskId !== info.taskId || entry.assignmentId !== info.assignmentId || entry.kind === info.kind) continue;
      if (blocksOtherControl(entry)) return true;
    }
    return false;
  }

  function storedAppendReceipts(workstationUuid) {
    return appendReceiptStorage(storage => {
      const prefix = appendReceiptPrefix(workstationUuid);
      return Object.keys(storage).filter(key => key.startsWith(prefix)).map(key => {
        try {
          const [taskId, assignmentId] = JSON.parse(key.slice(prefix.length));
          return { key, taskId, assignmentId, attempt: storage.getItem(key) };
        } catch {
          return { key };
        }
      });
    }) ?? [];
  }

  function permitted(info) {
    const feedback = getFeedback().get(info.assignmentId);
    if (!scope.active || scope.taskId !== undefined && scope.taskId !== info.taskId || globalThis.navigator?.onLine === false ||
        !feedback || feedback.taskId !== info.taskId || feedback.stale || feedback.stopRequested) return false;
    if (!sameGeneration(info, feedback) || controlBusy(info)) return false;
    if (info.kind === "approval" || info.kind === "elicitation") {
      return (info.kind !== "approval" || scope.approvalAllowed) && requestDeadline(info, feedback) > performance.now();
    }
    if (info.kind === "steer") return feedback.canSteer === true;
    const child = feedback.subagents?.find(item => item.childKey === info.childKey);
    if (info.kind === "cancel") return child?.cancelSupported && !child.cancelling && !child.cancelUnconfirmed &&
      ["running", "requires_action"].includes(child.state);
    if (info.kind === "notify") return child?.canNotifyParent && !feedback.parentDelivered;
    return false;
  }
  return {
    getOperations: () => operations,
    getPendingOperations: () => pendingOperations,
    getSteers: () => steers,
    operationsActive: () => scope.active,
    controlBusy,
    subscribeControl(listener) {
      controlListeners.add(listener);
      return () => controlListeners.delete(listener);
    },
    saveAppendReceipt(info, attempt) {
      if (!scope.active || !scope.workstationUuid || scope.taskId !== info.taskId) return false;
      return appendReceiptStorage(storage => {
        storage.setItem(appendReceiptSlot(scope.workstationUuid, info.taskId, info.assignmentId), attempt);
        return true;
      }) === true;
    },
    forgetAppendReceipt(info, attempt) {
      if (!scope.workstationUuid) return;
      appendReceiptStorage(storage => {
        const key = appendReceiptSlot(scope.workstationUuid, info.taskId, info.assignmentId);
        if (storage.getItem(key) === attempt) storage.removeItem(key);
      });
    },
    operationHeaders: () => scope.workstationUuid ? { "X-Windrose-Expected-Workstation": scope.workstationUuid } : {},
    subscribePendingOperations(listener) {
      pendingListeners.add(listener);
      return () => pendingListeners.delete(listener);
    },
    subscribeSteers(listener) {
      steerListeners.add(listener);
      return () => steerListeners.delete(listener);
    },
    subscribeOperation(key, listener) {
      const callbacks = operationListeners.get(key) ?? new Set();
      callbacks.add(listener);
      operationListeners.set(key, callbacks);
      return () => {
        callbacks.delete(listener);
        if (!callbacks.size) operationListeners.delete(key);
      };
    },
    subscribeOperationScope(listener) {
      scopeListeners.add(listener);
      return () => scopeListeners.delete(listener);
    },
    getOperationScopeVersion: () => scopeVersion,
    operationKey: keyFor,
    operationAllowed: permitted,
    updateOperation(key, info, update, attempt) {
      if (key !== keyFor(info)) return false;
      const previous = operations.get(key);
      // Late replies can only settle the currently recorded attempt.
      if (attempt !== undefined && previous?.attempt !== attempt) return false;
      const timed = info.kind === "approval" || info.kind === "elicitation";
      let deadline;
      if (timed) {
        if (info.kind === "approval" && !scope.approvalAllowed) return false;
        // A completion callback may still hold the pre-calibration info. Use
        // the latest authoritative request, or preserve an existing uncertain
        // operation's known deadline while disconnected.
        const feedback = getFeedback().get(info.assignmentId);
        deadline = previous?.deadline;
        if (feedback?.taskId === info.taskId && !feedback.stale) {
          if (!sameGeneration(info, feedback)) return false;
          const current = requestDeadline(info, feedback);
          if (current !== undefined) deadline = current;
          else if (!feedback.stopRequested) return false;
        }
        if (!(deadline > performance.now())) return false;
      }
      const value = update(previous);
      if (!value || value === previous) return false;
      changed(new Map(operations).set(key, { ...value, ...info, ...(timed ? { deadline } : {}) }));
      return true;
    },
    expireOperation(key, info) {
      // A mounted request's timeout can race a deadline update. Only the
      // current entry's authoritative deadline is allowed to remove it.
      if (key !== keyFor(info) || !(operations.get(key)?.deadline <= performance.now())) return;
      const next = new Map(operations);
      next.delete(key);
      changed(next);
    },
    setScope(nextIdentity, options) {
      const previousScope = scope;
      scope = options;
      const reset = identity !== nextIdentity || options.accessLost && !previousScope.accessLost;
      if (reset) {
        identity = nextIdentity;
        epoch++;
        changed(new Map());
      } else if (previousScope.approvalAllowed && !options.approvalAllowed) {
        approvalEpoch++;
        prune(entry => entry.kind === "approval");
      }
      if (options.accessLost) {
        const uuid = previousScope.workstationUuid ?? options.workstationUuid;
        if (uuid) for (const entry of storedAppendReceipts(uuid)) {
          appendReceiptStorage(storage => storage.removeItem(entry.key));
        }
      } else if (options.active && options.workstationUuid && Array.isArray(options.assignments) &&
          (reset || !previousScope.active || previousScope.taskId !== options.taskId || !Array.isArray(previousScope.assignments))) {
        const assignments = new Set(options.assignments.map(item => item.assignmentId));
        let next;
        for (const entry of storedAppendReceipts(options.workstationUuid)) {
          if (entry.taskId !== options.taskId) continue;
          if (!assignments.has(entry.assignmentId) || !/^[0-9a-f-]{36}$/i.test(entry.attempt ?? "")) {
            appendReceiptStorage(storage => storage.removeItem(entry.key));
            continue;
          }
          const info = { taskId: entry.taskId, assignmentId: entry.assignmentId, kind: "steer" };
          const key = keyFor(info);
          if (!operations.has(key)) (next ??= new Map(operations)).set(key,
            { ...info, attempt: entry.attempt, phase: "checking" });
        }
        if (next) changed(next);
      }
      const scopeChanged = reset || scope.active !== previousScope.active || scope.taskId !== previousScope.taskId ||
        scope.approvalAllowed !== previousScope.approvalAllowed;
      if (scopeChanged) {
        scopeVersion++;
        for (const listener of scopeListeners) listener();
      }
      if (scopeChanged || scope.approvalVisible !== previousScope.approvalVisible) {
        pendingOperations = new Map(pendingOperations);
        notifyPending();
      }
      if (Array.isArray(options.assignments)) {
        const assignments = new Map(options.assignments.map(item => [item.assignmentId, item]));
        prune(entry => {
          if (entry.taskId !== options.taskId) return false;
          const item = assignments.get(entry.assignmentId);
          if (!item) return true;
          if (liveStates.has(item.state)) return false;
          const child = item.processFeedback?.subagents?.find(child => child.childKey === entry.childKey);
          if (childControlSettled(entry, child)) return true;
          // The late steer/control result stays readable on its original round.
          return entry.kind === "approval" || entry.kind === "elicitation" ||
            !(entry.attempt || entry.phase === "sending" || entry.statusMessage || entry.message || entry.outcome);
        });
      }
    },
    reconcileArchivedChildren(taskId, assignmentId, children) {
      if (!operations.size || scope.taskId !== taskId) return;
      const item = scope.assignments?.find(item => item.assignmentId === assignmentId);
      if (!item || liveStates.has(item.state)) return;
      prune(entry => entry.taskId === taskId && entry.assignmentId === assignmentId &&
        (entry.kind === "cancel" || entry.kind === "notify") &&
        childControlSettled(entry, children.find(child => child.childKey === entry.childKey)));
    },
    reconcileOperations(snapshot) {
      let next;
      for (const [key, entry] of operations) {
        const feedback = snapshot.get(entry.assignmentId);
        if (!feedback || feedback.taskId !== entry.taskId || feedback.stale) continue;
        const child = feedback.subagents?.find(child => child.childKey === entry.childKey);
        const timed = entry.kind === "approval" || entry.kind === "elicitation";
        const deadline = timed ? requestDeadline(entry, feedback) : undefined;
        if (!sameGeneration(entry, feedback) || childControlSettled(entry, child, feedback.revision) ||
            timed && (deadline === undefined ? !feedback.stopRequested : !(deadline > performance.now()))) {
          (next ??= new Map(operations)).delete(key);
        } else if (deadline !== undefined && deadline !== entry.deadline) {
          (next ??= new Map(operations)).set(key, { ...entry, deadline });
        }
      }
      if (next) changed(next);
    },
  };
}
