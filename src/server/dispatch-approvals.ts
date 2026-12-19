import { randomUUID } from "node:crypto";
import type { ApprovalDecision, ToolApproval } from "../tools/approval.ts";
import type { ElicitationDecision, ToolElicitation } from "../tools/elicitation.ts";

const approvalLifetimeMs = 5 * 60_000;

export function createDispatchApproval(details: ToolApproval, signal: AbortSignal, onFinish: () => void) {
  const requestedAt = Date.now();
  const expiresAt = requestedAt + approvalLifetimeMs;
  const notice = { ...details, requestId: randomUUID(), requestedAt: new Date(requestedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString() };
  const { promise, resolve } = Promise.withResolvers<ApprovalDecision>();
  let finished = false;
  const timeout = setTimeout(cancel, approvalLifetimeMs).unref();
  signal.addEventListener("abort", cancel, { once: true });

  function settle(decision: ApprovalDecision) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
    resolve(decision);
    onFinish();
  }

  function cancel() { settle("cancel"); }

  return { notice, expiresAt, promise, settle, active: () => !finished && !signal.aborted && Date.now() < expiresAt };
}

export function createDispatchElicitation(details: ToolElicitation, signal: AbortSignal, onFinish: () => void) {
  const requestedAt = Date.now();
  const expiresAt = requestedAt + approvalLifetimeMs;
  const notice = { ...details, requestId: randomUUID(), requestedAt: new Date(requestedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString() };
  const { promise, resolve } = Promise.withResolvers<ElicitationDecision>();
  let finished = false;
  const timeout = setTimeout(cancel, approvalLifetimeMs).unref();
  signal.addEventListener("abort", cancel, { once: true });

  function settle(decision: ElicitationDecision) {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
    resolve(decision);
    onFinish();
  }

  function cancel() { settle({ action: "cancel" }); }

  return { notice, expiresAt, promise, settle, active: () => !finished && !signal.aborted && Date.now() < expiresAt };
}
