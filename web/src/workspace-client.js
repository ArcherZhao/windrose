import { createDraftStore } from "./draft-store.js";
import { canAttachDraftImage } from "./composer-image.js";
import { createModelCatalogs } from "./composer-model-settings.js";
import { projectMutationStore } from "./project-manager.js";
import { taskStatusStore } from "./task-status.js";
import { canRestoreCommand, pendingCommandStore } from "./pending-commands.js";
import { createDraftJournal, keepTextDrafts } from "./pwa-drafts.js";

export function createWorkspaceClient(workstation, allDrafts) {
  const modelCatalogs = createModelCatalogs();
  const events = new EventTarget();
  const store = pendingCommandStore(workstation);
  const drafts = createDraftStore();
  const dispatchChoiceStore = createDraftStore();
  const draftJournal = createDraftJournal(workstation);
  const dispatchDraftJournal = createDraftJournal(workstation, { structured: true });
  const { hasStored: hasStoredPending, affectsStorageEvent, receiptCheckKey, signalRetryResult } = store;
  let submittedRecent = null;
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
    if (submittedRecent && !commands.some(command => command.key === submittedRecent.key)) {
      commands.push(submittedRecent);
    }
    return commands;
  }

  function findPending(key) {
    return store.get(key) ?? (submittedRecent?.key === key ? submittedRecent : undefined);
  }

  function savePending(command, { retainInTab = false } = {}) {
    store.save(command, { keepMaterialText: keepTextDrafts() });
    if (retainInTab) submittedRecent = command;
    if (command.externalDigest && command.draft) submittedExternalDrafts.set(command.key, command.draft);
    events.dispatchEvent(new Event("pending"));
  }

  function removePending(key) {
    store.remove(key);
    if (submittedRecent?.key === key) submittedRecent = null;
    submittedExternalDrafts.delete(key);
    events.dispatchEvent(new Event("pending"));
  }

  function markReceiptMissing(key) {
    store.markReceiptMissing(key);
    if (submittedRecent?.key === key) submittedRecent = { ...submittedRecent, receiptMissing: true };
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
    if (submittedRecent?.key === key) {
      submittedRecent = { ...submittedRecent };
      if (value === undefined) delete submittedRecent[field];
      else submittedRecent[field] = value;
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
    workstation, api, pollWhileVisible, getPollAfter: () => pollAfter, taskStatuses: taskStatusStore(workstation),
    readSidebarTasks: (path, options) => api(path, options, workstation.instanceId, { shareCooldown: false }),
    pendingCommands, findPending, savePending, removePending, hasStoredPending, affectsStorageEvent, receiptCheckKey, signalRetryResult,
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
    lastUrl: workstation.homePath,
    setLastUrl(url) { this.lastUrl = url; },
  };
}
