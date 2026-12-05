import { useEffect, useState } from "react";
import { instructionPartsMediaType } from "../../src/instruction-parts.ts";
import { reviewableDispatch } from "./review-client.js";

export const contextPath = "/api/context/preview";
export const expectedWorkstationHeader = "X-Windrose-Expected-Workstation";
export const isContextCommand = command => (reviewableDispatch(command.path) && Boolean(command.input?.context)) || /^\/api\/tasks(?:\/[^/]+\/assignments(?:\/(?:excerpt|material|fork|recent))?)?\/context$/.test(command.path);
export const dispatchPath = command => reviewableDispatch(command.path) ? command.path.slice(0, -"/reviewable".length)
  : isContextCommand(command) ? command.path.slice(0, -"/context".length) : command.path;
export const contextCapability = bootstrap => bootstrap?.capabilities?.contextCompiler === true;

export function contextReplay(command, bootstrap) {
  if (!isContextCommand(command)) return "original";
  if (command.workstationUuid && bootstrap?.workstationUuid &&
    command.workstationUuid !== bootstrap.workstationUuid) return "identity-changed";
  return contextCapability(bootstrap) && command.workstationUuid && bootstrap?.workstationUuid
    ? "original" : "receipt-only";
}

export function readContextReview(key) {
  try {
    const review = JSON.parse(sessionStorage.getItem(key));
    if (review && (review.workstationUuid === null || typeof review.workstationUuid === "string")) return review;
  } catch {
    // The current tab still retains its in-memory confirmation when storage is unavailable.
  }
  return null;
}

export function rememberContextReview(key, review) {
  try {
    if (review) sessionStorage.setItem(key, JSON.stringify(review));
    else sessionStorage.removeItem(key);
  } catch {
    // Requiring browser storage for every preview would prevent dispatch in private sessions.
  }
}

export const memoryPendingChanged = "windrose-memory-pending";
const diffClipPath = "/api/memory/evidence/clip";
const clipRefFields = new Set(["taskId", "resultId", "candidateId"]);

function diffClipReference(path, input) {
  if (path !== diffClipPath || !input || typeof input !== "object") return;
  const entries = Object.entries(input);
  if (entries.length === clipRefFields.size && entries.every(([key, value]) =>
    clipRefFields.has(key) && typeof value === "string" && value.trim() && value.length <= 128)) return input;
}

function memoryPendingPrefix(access) {
  if (!access.workstationUuid) throw new Error("暂时无法确认工作机身份，请稍后重试。");
  return access.workstation.storageKey(`memory.pending.${access.workstationUuid}.`);
}

function readMemoryPending(storage, id) {
  const raw = storage.getItem(id);
  if (raw === null) return null;
  const record = JSON.parse(raw);
  if (typeof record?.key !== "string" || !record.key || typeof record.path !== "string" ||
      !record.path.startsWith("/api/memory/")) throw new Error("记忆写入待核对记录无效。");
  const retry = diffClipReference(record.path, record.retry);
  return { key: record.key, path: record.path, id, ...(retry ? { retry } : {}) };
}

export function pendingMemoryWrites(access, storage = globalThis.localStorage) {
  try {
    const prefix = memoryPendingPrefix(access);
    return Array.from({ length: storage.length }, (_, index) => storage.key(index))
      .filter(id => id?.startsWith(prefix)).flatMap(id => {
        try { return readMemoryPending(storage, id) ?? []; } catch { return []; }
      });
  } catch {
    return [];
  }
}

function changeMemoryPending(storage, id, record) {
  storage.setItem(id, JSON.stringify({ key: record.key, path: record.path, retry: record.retry }));
  globalThis.dispatchEvent?.(new Event(memoryPendingChanged));
}

function finishMemoryPending(storage, record) {
  try {
    if (readMemoryPending(storage, record.id)?.key !== record.key) return;
    storage.removeItem(record.id);
    globalThis.dispatchEvent?.(new Event(memoryPendingChanged));
  } catch {
    // An already settled request can be checked again after restoring browser storage.
  }
}

async function reconcileMemoryWrite(access, record, storage, abandon = false) {
  const prefix = memoryPendingPrefix(access);
  if (!record.id.startsWith(prefix)) throw new Error("请求不属于当前工作机。");
  const digest = record.id.slice(prefix.length);
  if (!/^[a-f0-9]{64}$/u.test(digest)) throw new Error("记忆写入待核对记录无效。");
  const bootstrap = await access.api("/api/bootstrap");
  if (bootstrap.workstationUuid !== access.workstationUuid) throw new Error("工作机身份已变化，请重新进入记忆中心核对。");
  const base = "/api/memory/write-receipts";
  const identity = { requestId: record.key, digest };
  const headers = { [expectedWorkstationHeader]: access.workstationUuid };
  const result = abandon ? await access.api(`${base}/abandon`, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(identity),
  }) : await access.api(`${base}?${new URLSearchParams(identity)}`, { headers });
  const { status, body } = result?.receipt ?? {};
  if (result?.state === "settled" && Number.isInteger(status) && status >= 200 && status <= 599 &&
      body && typeof body === "object" && !Array.isArray(body)) {
    finishMemoryPending(storage, record);
    return result;
  }
  if (["unconfirmed", "pending", "applying", "needs_review"].includes(result?.state)) return result;
  throw new Error("工作机未返回有效的写入核对状态。");
}

export function checkMemoryWrite(access, record, storage = globalThis.localStorage) {
  return reconcileMemoryWrite(access, record, storage);
}

export function abandonPendingMemoryWrite(access, record, storage = globalThis.localStorage) {
  return reconcileMemoryWrite(access, record, storage, true);
}

async function memoryWriteDigest(path, input) {
  const bytes = new TextEncoder().encode(JSON.stringify(["POST", path, input]));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function memoryReceiptValue({ status, body }) {
  if (status >= 400) {
    const error = new Error(body.error ?? "记忆写入被拒绝。");
    Object.assign(error, { status, errorCode: body.errorCode, fromApi: true });
    throw error;
  }
  return body;
}

async function sendMemoryWrite(access, record, input, storage) {
  let result;
  try {
    result = await access.api(record.path, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": record.key,
        [expectedWorkstationHeader]: access.workstationUuid },
      body: JSON.stringify(input),
    });
  } catch (error) {
    // Request or transport errors are not proof that this key has settled.
    const known = error.fromApi ? await checkMemoryWrite(access, record, storage).catch(() => undefined) : undefined;
    if (known?.state === "settled") return memoryReceiptValue(known.receipt);
    throw error;
  }
  finishMemoryPending(storage, record);
  return result;
}

export async function retryPendingMemoryWrite(access, record, storage = globalThis.localStorage) {
  const input = diffClipReference(record.path, record.retry);
  if (!input || record.id !== memoryPendingPrefix(access) + await memoryWriteDigest(record.path, input)) {
    throw new Error("缺少经核对的原请求引用。");
  }
  const current = await checkMemoryWrite(access, record, storage);
  if (current.state === "settled") return memoryReceiptValue(current.receipt);
  if (current.state === "needs_review") throw new Error("写入效果待人工核对，请打开维护页面。");
  return sendMemoryWrite(access, record, input, storage);
}

export async function writeMemory(access, path, input, storage = globalThis.localStorage) {
  const prefix = memoryPendingPrefix(access);
  const id = prefix + await memoryWriteDigest(path, input);
  let pending;
  let record;
  try {
    pending = readMemoryPending(storage, id);
    record = pending ?? { id, path, key: crypto.randomUUID(), retry: diffClipReference(path, input) };
    if (!pending) changeMemoryPending(storage, id, record);
  } catch {
    throw new Error("浏览器无法暂存记忆写请求，请允许本地存储后重试。");
  }
  if (pending) {
    const current = await checkMemoryWrite(access, pending, storage);
    if (current.state === "settled") return memoryReceiptValue(current.receipt);
    if (current.state === "needs_review") throw new Error("写入效果待人工核对，请打开维护页面。");
  }
  return sendMemoryWrite(access, record, input, storage);
}

export function useContextPreview(api, request, revision, { full = false, workstationUuid } = {}) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const payload = JSON.parse(request);
      api(contextPath, {
        method: "POST",
        headers: { "Content-Type": payload.input.instructionParts ? instructionPartsMediaType : "application/json",
          ...(workstationUuid ? { [expectedWorkstationHeader]: workstationUuid } : {}) },
        body: full ? request : JSON.stringify({ ...payload, view: "summary" }),
        signal: controller.signal,
      }).then(data => {
        if (controller.signal.aborted) return;
        const complete = typeof data.previewDigest === "string" && typeof data.compiledPrompt === "string" && data.manifest;
        // A workstation predating summary previews may still return the full result.
        const summary = data.summary ?? (complete ? data.manifest : null);
        if (full ? !complete : !summary) {
          throw new Error("工作机未返回有效的上下文预览。");
        }
        setResult({ request, revision, full, data: full ? data : { summary } });
      }).catch(error => {
        if (!controller.signal.aborted) setResult({ request, revision, full, error: error.message });
      });
    }, full ? 0 : 260);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, request, revision, full, workstationUuid]);
  return result?.request === request && result.revision === revision && result.full === full ? result : null;
}

export function useMemoryResource(api, path, revision = 0, { quiet = false, keepPrevious = false } = {}) {
  const [result, setResult] = useState(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    api(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, revision, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ path, revision, error: quiet && error.status === 404 ? null : error });
    });
    return () => controller.abort();
  }, [api, path, revision, quiet]);
  return result?.path === path && (keepPrevious || result.revision === revision) ? result : null;
}
