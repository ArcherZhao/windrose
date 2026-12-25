import type { SessionUpdate, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk";

export type ToolActivity = { id?: string; kind: ToolKind; status: ToolCallStatus | "paused" | "cancelled"; at: string; title?: string };

const activityTitleLimit = 200;
export const toolActivityTrackerLimit = 20_000;
const recentProgressLimit = 64;

export function normalizeActivityTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.toWellFormed()
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  let count = 0;
  let end = 0;
  for (const char of cleaned) {
    if (count === activityTitleLimit) {
      return `${cleaned.slice(0, end).trimEnd()}…`;
    }
    count++;
    end += char.length;
  }
  return cleaned;
}

export function v2ToolActivity(id: string, kind: unknown, status: unknown, title?: unknown): ToolActivity {
  const normalizedTitle = normalizeActivityTitle(title);
  return {
    id, kind: typeof kind === "string" && toolKinds.has(kind as ToolKind) ? kind as ToolKind : "other",
    status: status === "paused" || status === "cancelled" || typeof status === "string" && toolStatuses.has(status as ToolCallStatus)
      ? status as ToolActivity["status"] : "pending",
    at: new Date().toISOString(),
    ...(normalizedTitle ? { title: normalizedTitle } : {}),
  };
}

const toolKinds = new Set<ToolKind>(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]);
const toolStatuses = new Set<ToolCallStatus>(["pending", "in_progress", "completed", "failed"]);

export function trackToolActivity(onTruncated?: () => void, onExecutionProgress?: () => void, maxTrackedCalls = toolActivityTrackerLimit) {
  const calls = new Map<string, Partial<Pick<ToolActivity, "kind" | "status" | "title">>>();
  // Keep a bounded recent window for calls beyond the runaway tracker guard.
  const recent = new Map<string, ToolCallStatus | undefined>();
  let published = 0;
  let truncated = false;

  return (update: SessionUpdate): ToolActivity | undefined => {
    const start = update.sessionUpdate === "tool_call";
    if (!start && update.sessionUpdate !== "tool_call_update") return;
    const { toolCallId: id, kind, status, title } = update;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const previous = calls.get(id);
    if (!start && !previous && !recent.has(id)) return;
    if (!previous && calls.size >= maxTrackedCalls) {
      if (!truncated) {
        truncated = true;
        onTruncated?.();
      }
      if (published >= maxTrackedCalls) {
        if (!onExecutionProgress) return;
        const prior = recent.get(id);
        if (prior === "completed" || prior === "failed") return;
        const next = status && toolStatuses.has(status) ? status : prior;
        if (recent.has(id) && next === prior) return;
        if (recent.size >= recentProgressLimit && !recent.has(id)) {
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
    const nextTitle = typeof title === "string" ? normalizeActivityTitle(title) : undefined;
    const knownTitle = nextTitle ?? previous?.title;
    if (!previous || knownStatus !== previous.status) onExecutionProgress?.();
    calls.set(id, { kind: knownKind, status: knownStatus, title: knownTitle });
    if (!knownKind || !knownStatus || (knownKind === previous?.kind && knownStatus === previous?.status && knownTitle === previous?.title)) return;
    if (!previous?.kind || !previous.status) published++;
    return { id, kind: knownKind, status: knownStatus, at: new Date().toISOString(), ...(knownTitle ? { title: knownTitle } : {}) };
  };
}
