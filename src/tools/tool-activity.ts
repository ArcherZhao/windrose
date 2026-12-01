import type { SessionUpdate, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";

export type ToolActivity = { kind: ToolKind; status: ToolCallStatus; at: string };

const toolKinds = new Set<ToolKind>(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolStatuses = new Set<ToolCallStatus>(["pending", "in_progress", "completed", "failed"]);
const trackedCallLimit = 64;

export function trackToolActivity() {
  const calls = new Map<string, Partial<Pick<ToolActivity, "kind" | "status">>>();

  return (update: SessionUpdate): ToolActivity | undefined => {
    const start = update.sessionUpdate === "tool_call";
    if (!start && update.sessionUpdate !== "tool_call_update") return;
    const { toolCallId: id, kind, status } = update;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const previous = calls.get(id);
    if (!start && !previous) return;
    const knownKind = kind && toolKinds.has(kind) ? kind : previous?.kind;
    const terminal = previous?.status === "completed" || previous?.status === "failed";
    const knownStatus = !terminal && status && toolStatuses.has(status) ? status : previous?.status;
    if (!previous && calls.size >= trackedCallLimit) {
      const oldest = calls.keys().next().value;
      if (oldest !== undefined) calls.delete(oldest);
    }
    calls.set(id, { kind: knownKind, status: knownStatus });
    if (!knownKind || !knownStatus || (knownKind === previous?.kind && knownStatus === previous?.status)) return;
    return { kind: knownKind, status: knownStatus, at: new Date().toISOString() };
  };
}
