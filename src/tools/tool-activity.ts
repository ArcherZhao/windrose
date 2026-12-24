import type { SessionUpdate, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";

export type ToolActivity = { id?: string; kind: ToolKind; status: ToolCallStatus | "paused" | "cancelled"; at: string };

export function v2ToolActivity(id: string, kind: unknown, status: unknown): ToolActivity {
  return {
    id, kind: typeof kind === "string" && toolKinds.has(kind as ToolKind) ? kind as ToolKind : "other",
    status: status === "paused" || status === "cancelled" || typeof status === "string" && toolStatuses.has(status as ToolCallStatus)
      ? status as ToolActivity["status"] : "pending",
    at: new Date().toISOString(),
  };
}

const toolKinds = new Set<ToolKind>(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolStatuses = new Set<ToolCallStatus>(["pending", "in_progress", "completed", "failed"]);
export const toolActivityLimit = 64;

export function trackToolActivity(onTruncated?: () => void, onExecutionProgress?: () => void) {
  const calls = new Map<string, Partial<Pick<ToolActivity, "kind" | "status">>>();
  // Keep a bounded recent window for calls outside the original display list.
  const recent = new Map<string, ToolCallStatus | undefined>();
  let published = 0;
  let truncated = false;

  return (update: SessionUpdate): ToolActivity | undefined => {
    const start = update.sessionUpdate === "tool_call";
    if (!start && update.sessionUpdate !== "tool_call_update") return;
    const { toolCallId: id, kind, status } = update;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const previous = calls.get(id);
    if (!start && !previous && !recent.has(id)) return;
    if (!previous && calls.size >= toolActivityLimit) {
      if (!truncated) {
        truncated = true;
        onTruncated?.();
      }
      if (published === toolActivityLimit) {
        if (!onExecutionProgress) return;
        const prior = recent.get(id);
        if (prior === "completed" || prior === "failed") return;
        const next = status && toolStatuses.has(status) ? status : prior;
        if (recent.has(id) && next === prior) return;
        if (recent.size === toolActivityLimit && !recent.has(id)) {
          // Prefer evicting a completed call so a long-running call can still report its end.
          const finished = [...recent].find(([, state]) => state === "completed" || state === "failed");
          recent.delete(finished?.[0] ?? recent.keys().next().value!);
        }
        recent.set(id, next);
        onExecutionProgress();
        return;
      }
      for (const [oldId, old] of calls) {
        if (!old.kind || !old.status) {
          calls.delete(oldId);
          break;
        }
      }
    }
    const knownKind = kind && toolKinds.has(kind) ? kind : previous?.kind;
    const terminal = previous?.status === "completed" || previous?.status === "failed";
    const knownStatus = !terminal && status && toolStatuses.has(status) ? status : previous?.status;
    if (!previous || knownStatus !== previous.status) onExecutionProgress?.();
    calls.set(id, { kind: knownKind, status: knownStatus });
    if (!knownKind || !knownStatus || (knownKind === previous?.kind && knownStatus === previous?.status)) return;
    if (!previous?.kind || !previous.status) published++;
    return { id, kind: knownKind, status: knownStatus, at: new Date().toISOString() };
  };
}
