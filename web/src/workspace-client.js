import { createDraftStore } from "./draft-store.js";
import { canAttachDraftImage } from "./composer-image.js";
import { createModelCatalogs } from "./composer-model-settings.js";
import { projectMutationStore } from "./project-manager.js";
import { taskStatusStore } from "./task-status.js";
import { canRestoreCommand, pendingCommandStore } from "./pending-commands.js";
import { createDraftJournal, keepTextDrafts } from "./pwa-drafts.js";

export function cancelledQueueReturnStore(workstation, events = new EventTarget(), storage) {
  const storageKey = workstation.storageKey("cancelled-queue-returns");
  const fallback = new Map();
  const plans = new Map();
  let storageFailed = false;
  function area() {
    return storage ?? globalThis.localStorage;
  }
  function readStored() {
    if (storageFailed) return [...fallback.values()];
    try {
      const raw = area()?.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter(item => typeof item?.taskId === "string" && typeof item?.assignmentId === "string")
        : [];
    } catch {
      return [...fallback.values()];
    }
  }
  function writeStored(records) {
    fallback.clear();
    for (const record of records) fallback.set(record.assignmentId, record);
    try {
      if (records.length) area()?.setItem(storageKey, JSON.stringify(records));
      else area()?.removeItem(storageKey);
      storageFailed = false;
    } catch {
      // Once storage writes fail (e.g. quota exceeded), prefer the in-memory list until a write succeeds.
      storageFailed = true;
    }
    events.dispatchEvent(new Event("cancelled-queue"));
  }
  return {
    list() {
      const records = readStored();
      const active = new Set(records.map(item => item.assignmentId));
      for (const id of plans.keys()) if (!active.has(id)) plans.delete(id);
      return records;
    },
    save(record, plan) {
      const { taskId, assignmentId, workstationUuid = null, reason, problem } = record;
      const entry = { taskId, assignmentId, workstationUuid, reason, ...(problem ? { problem } : {}) };
      if (plan !== undefined) plans.set(assignmentId, plan);
      const next = readStored().filter(item => item.assignmentId !== assignmentId);
      next.push(entry);
      writeStored(next);
    },
    remove(assignmentId) {
      plans.delete(assignmentId);
      const current = readStored();
      const next = current.filter(item => item.assignmentId !== assignmentId);
      if (next.length !== current.length || fallback.has(assignmentId)) writeStored(next);
    },
    planOf(assignmentId) {
      return plans.get(assignmentId);
    },
    affectsStorageEvent(event) {
      return event.key === null || event.key === storageKey;
    },
  };
}

export function createWorkspaceClient(workstation, allDrafts) {
  const modelCatalogs = createModelCatalogs();
  const events = new EventTarget();
  const store = pendingCommandStore(workstation);
  const cancelledQueueReturns = cancelledQueueReturnStore(workstation, events);
  const drafts = createDraftStore();
  const dispatchChoiceStore = createDraftStore();
  const draftJournal = createDraftJournal(workstation);
  const dispatchDraftJournal = createDraftJournal(workstation, { structured: true });
  const { hasStored: hasStoredPending, affectsStorageEvent, receiptCheckKey, signalRetryResult } = store;
  let submittedDispatch = null;
  const submittedExternalDrafts = new Map();
  let writing = false;
  let writeEpoch = 0;
  let uploadingImage = null;
  let pollAfter = 0;

  function subscribe(event, listener) {
    events.addEventListener(event, listener);
    return () => events.removeEventListener(event, listener);
  }

  function pendingCommands() {
    const commands = store.list();
    // A receipt in another tab does not reconcile the draft in this tab.
    if (submittedDispatch && !commands.some(command => command.key === submittedDispatch.key)) {
      commands.push(submittedDispatch);
    }
    return commands;
  }

  function findPending(key) {
    return store.get(key) ?? (submittedDispatch?.key === key ? submittedDispatch : undefined);
  }

  function savePending(command, { retainInTab = false } = {}) {
    store.save(command, { keepMaterialText: keepTextDrafts() });
    if (retainInTab) submittedDispatch = command;
    if (command.externalDigest && command.draft) submittedExternalDrafts.set(command.key, command.draft);
    events.dispatchEvent(new Event("pending"));
  }

  function removePending(key) {
    store.remove(key);
    if (submittedDispatch?.key === key) submittedDispatch = null;
    submittedExternalDrafts.delete(key);
    events.dispatchEvent(new Event("pending"));
  }

  function markReceiptMissing(key) {
    store.markReceiptMissing(key);
    if (submittedDispatch?.key === key) submittedDispatch = { ...submittedDispatch, receiptMissing: true };
    events.dispatchEvent(new Event("pending"));
  }

  function beginWrite() {
    if (writing) return null;
    writing = true;
    writeEpoch += 1;
    events.dispatchEvent(new Event("write"));
    return () => {
      writing = false;
      events.dispatchEvent(new Event("write"));
    };
  }

  function setRecovery(key, field, value) {
    store.setRecovery(key, field, value);
    if (submittedDispatch?.key === key) {
      submittedDispatch = { ...submittedDispatch };
      if (value === undefined) delete submittedDispatch[field];
      else submittedDispatch[field] = value;
    }
    events.dispatchEvent(new Event("pending"));
  }

  function updatePendingRecovery(command, imageRecovery) {
    const current = findPending(command.key);
    if (current && !canRestoreCommand(current)) setRecovery(command.key, "imageRecovery", imageRecovery);
  }

  function markContextRecovery(command, contextRecovery) {
    const current = findPending(command.key);
    if (current && !canRestoreCommand(current)) setRecovery(command.key, "contextRecovery", contextRecovery);
  }

  function clearContextRecovery(command) {
    const current = findPending(command.key);
    if (current?.contextRecovery !== "review-action-downgraded") return false;
    setRecovery(command.key, "contextRecovery", undefined);
    return true;
  }

  let targetBindingError = null;

  function getBindingError() {
    return targetBindingError;
  }

  function isLoginError(error) {
    return error.status === 401 && (!workstation.targetBinding || error.errorCode === "ECS_AUTH_REQUIRED");
  }

  async function api(path, options, targetInstanceId, { shareCooldown = true } = {}) {
    if (targetBindingError) throw targetBindingError;
    const timeout = AbortSignal.timeout(15000);
    const request = workstation.apiRequest(path, {
      cache: "no-store",
      ...options,
      signal: options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    }, targetInstanceId);
    const response = await fetch(request.path, request.options);
    let retryAfter;
    if (response.status === 429) {
      const header = response.headers.get("Retry-After");
      const now = Date.now();
      const retry = /^\d+$/.test(header ?? "") ? now + 1000 * Number(header) : Date.parse(header);
      const cooldown = Number.isFinite(retry) ? Math.min(retry, now + 2147483647) : now + 4500;
      if (shareCooldown) pollAfter = Math.max(pollAfter, cooldown);
      retryAfter = cooldown;
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const message = data?.errorCode === "ECS_AUTH_REQUIRED" ? "ECS 拒绝了本机连接凭据。请检查本机连接配置。"
        : data?.error || `工作机请求失败（HTTP ${response.status}）`;
      const error = new Error(message);
      error.status = response.status;
      error.errorCode = data?.errorCode;
      if (retryAfter !== undefined) error.retryAfter = retryAfter;
      error.fromApi = typeof data?.error === "string" && (!workstation.targetBinding ||
        response.headers.get("X-Windrose-Response-Source") === "workstation");
      if (workstation.targetBinding && error.errorCode === "TARGET_BINDING_CHANGED" && !targetBindingError) {
        targetBindingError = error;
        modelCatalogs.clear();
        events.dispatchEvent(new Event("binding"));
      }
      if (error.errorCode === "SESSION_SETTINGS_CHANGED") events.dispatchEvent(new Event("session-settings"));
      throw error;
    }
    if (options?.method === "POST" && (
      /^\/api\/tools\/[^/]+\/preferences$/.test(path) || path.startsWith("/api/project-management/projects")
    )) modelCatalogs.clear();
    return data;
  }

  // Artifact lists and files share one small queue. The ECS gateway forwards at most
  // 16 ordinary requests per workstation, and task polling needs some of them.
  const artifactSlots = { active: 0, waiting: [] };
  async function artifactSlot(run, signal) {
    if (artifactSlots.active >= 3) {
      // A request cancelled while waiting leaves the queue without taking a slot.
      await new Promise((resolve, reject) => {
        const waiter = () => { signal?.removeEventListener("abort", cancel); resolve(); };
        const cancel = () => {
          artifactSlots.waiting.splice(artifactSlots.waiting.indexOf(waiter), 1);
          reject(signal.reason);
        };
        artifactSlots.waiting.push(waiter);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    signal?.throwIfAborted();
    artifactSlots.active++;
    try { return await run(); } finally {
      artifactSlots.active--;
      artifactSlots.waiting.shift()?.();
    }
  }

  async function readArtifactOnce(path, as, signal) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener("abort", abort, { once: true });
    const expire = () => controller.abort(new DOMException("读取产物超时", "TimeoutError"));
    // The deadline covers response headers. A large file then only needs to keep arriving.
    let timer = setTimeout(expire, 15000);
    try {
      const request = workstation.apiRequest(path, { cache: "no-store", signal: controller.signal });
      const response = await fetch(request.path, request.options);
      clearTimeout(timer);
      if (response.status === 503) {
        const seconds = Number(response.headers.get("Retry-After"));
        await response.body?.cancel();
        return { retryAfter: Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 30) * 1000 : 2000 };
      }
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        const error = new Error(data?.error || `工作机请求失败（HTTP ${response.status}）`);
        error.status = response.status;
        throw error;
      }
      if (as === "json") return { value: await response.json() };
      const reader = response.body.getReader();
      const chunks = [];
      let length = 0;
      for (;;) {
        timer = setTimeout(expire, 30000);
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) break;
        chunks.push(value);
        length += value.byteLength;
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return { value: as === "text" ? new TextDecoder().decode(bytes) : bytes.buffer };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function readArtifact(path, { as = "json", signal } = {}) {
    if (targetBindingError) throw targetBindingError;
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const { value, retryAfter } = await artifactSlot(() => readArtifactOnce(path, as, signal), signal);
      if (retryAfter === undefined) return value;
      if (attempt >= 3) {
        const error = new Error("工作机暂时繁忙，请稍后重试");
        error.status = 503;
        throw error;
      }
      await new Promise((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, retryAfter);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }

  // Unlike readArtifact, a 503 is reported at once with its error code.
  function readQueued(path, signal) {
    return artifactSlot(() => api(path, { signal }), signal);
  }

  function pollWhileVisible(refresh, wakeRef) {
    const controller = new AbortController();
    let timer;
    let inFlight = false;
    let wakePending = false;

    function read(path) {
      return api(path, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
    }

    async function poll() {
      if (controller.signal.aborted || document.hidden || inFlight) return;
      const hold = pollAfter - Date.now();
      if (hold > 0) {
        timer = setTimeout(poll, hold);
        return;
      }
      inFlight = true;
      try {
        const delay = await refresh(read, controller.signal);
        if (!controller.signal.aborted && !document.hidden && (delay || wakePending)) {
          timer = setTimeout(poll, wakePending ? 0 : delay);
        }
      } finally {
        wakePending = false;
        inFlight = false;
      }
    }

    function onVisibility() {
      clearTimeout(timer);
      if (inFlight && !document.hidden) wakePending = true;
      else void poll();
    }

    if (wakeRef) wakeRef.current = onVisibility;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onVisibility);
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
      if (wakeRef?.current === onVisibility) wakeRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onVisibility);
    };
  }

  return {
    workstation, api, readArtifact, readQueued, pollWhileVisible, getPollAfter: () => pollAfter, taskStatuses: taskStatusStore(workstation),
    readSidebarTasks: (path, options) => api(path, options, workstation.instanceId, { shareCooldown: false }),
    pendingCommands, findPending, savePending, removePending, hasStoredPending, affectsStorageEvent, receiptCheckKey, signalRetryResult,
    cancelledQueueReturns,
    subscribeCancelledQueue: listener => subscribe("cancelled-queue", listener),
    updatePendingRecovery, markContextRecovery, clearContextRecovery, markReceiptMissing, getBindingError, isLoginError,
    subscribe, beginWrite, getWriting: () => writing, getWriteEpoch: () => writeEpoch,
    subscribeBinding: listener => subscribe("binding", listener),
    subscribeWriting: listener => subscribe("write", listener),
    subscribeUpload: listener => subscribe("upload", listener),
    getUploadingImage: () => uploadingImage,
    setUploadingImage(key) {
      uploadingImage = key;
      events.dispatchEvent(new Event("upload"));
    },
    resetBinding() {
      targetBindingError = null;
      events.dispatchEvent(new Event("binding"));
    },
    drafts, draftJournal, dispatchDraftJournal,
    hasDraftImageRoom: key => canAttachDraftImage(allDrafts(), drafts.current, key),
    draftRestoreGenerations: createDraftStore(),
    imageDraftIds: new WeakMap(),
    dispatchChoices: dispatchChoiceStore.current, dispatchChoiceStore,
    dispatchSources: new Map(),
    externalDraft: null,
    acceptExternalReceipt(key) {
      const submitted = submittedExternalDrafts.get(key);
      if (submitted && drafts.current.get(submitted.key)?.revision === submitted.revision &&
        this.clearExternalDraft(submitted.key)) {
        this.draftCleared(submitted.key);
      }
    },
    clearExternalDraft(key) {
      const external = this.externalDraft;
      if (!external || JSON.stringify(["external", external.key, external.projectId]) !== key) return false;
      this.externalDraft = null;
      drafts.current.delete(key);
      this.modelChoices.delete(key);
      return true;
    },
    projectMutations: projectMutationStore(workstation.storageKey("project-mutation.")),
    modelChoices: new Map(),
    modelCatalogs,
    dispatchRecoveries: new Map(),
    updateDispatchRecoveries(update) {
      this.dispatchRecoveries = update(this.dispatchRecoveries);
      return this.dispatchRecoveries;
    },
    taskLifecycleChanged(receipt) {
      events.dispatchEvent(new CustomEvent("task-lifecycle", { detail: receipt }));
    },
    draftCleared(key) {
      events.dispatchEvent(new CustomEvent("draft-cleared", { detail: key }));
    },
    setExternalDraft(draft) {
      this.externalDraft = draft;
      events.dispatchEvent(new Event("external-draft"));
    },
    lastUrl: workstation.homePath,
    setLastUrl(url) { this.lastUrl = url; },
  };
}
