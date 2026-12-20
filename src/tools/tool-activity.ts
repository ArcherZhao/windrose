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

export function trackToolActivity(onTruncated?: () => void) {
  const calls = new Map<string, Partial<Pick<ToolActivity, "kind" | "status">>>();
  let published = 0;
  let truncated = false;

  return (update: SessionUpdate): ToolActivity | undefined => {
    const start = update.sessionUpdate === "tool_call";
    if (!start && update.sessionUpdate !== "tool_call_update") return;
    const { toolCallId: id, kind, status } = update;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const previous = calls.get(id);
    if (!start && !previous) return;
    if (!previous && calls.size >= toolActivityLimit) {
      if (!truncated) {
        truncated = true;
        onTruncated?.();
      }
      if (published === toolActivityLimit) return;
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
    calls.set(id, { kind: knownKind, status: knownStatus });
    if (!knownKind || !knownStatus || (knownKind === previous?.kind && knownStatus === previous?.status)) return;
    if (!previous?.kind || !previous.status) published++;
    return { id, kind: knownKind, status: knownStatus, at: new Date().toISOString() };
  };
}
