import { useEffect, useState } from "react";
import { instructionPartsMediaType } from "../../src/instruction-parts.ts";

export const contextPath = "/api/context/preview";
export const expectedWorkstationHeader = "X-Windrose-Expected-Workstation";
export const isContextCommand = command => /^\/api\/tasks(?:\/[^/]+\/assignments(?:\/(?:excerpt|material|fork|recent))?)?\/context$/.test(command.path);
export const dispatchPath = command => isContextCommand(command) ? command.path.slice(0, -"/context".length) : command.path;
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

/** Saves are guarded by the file version, so a lost response can simply be retried or re-read. */
export function writeMemory(access, path, input) {
  if (!access.workstationUuid) return Promise.reject(new Error("暂时无法确认工作机身份，请稍后重试。"));
  return access.api(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID(),
      [expectedWorkstationHeader]: access.workstationUuid },
    body: JSON.stringify(input),
  });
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
