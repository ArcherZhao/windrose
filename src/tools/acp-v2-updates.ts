import type { ToolOptions } from "./adapter.ts";
import { createV2DeliveryEvidence } from "./delivery-evidence.ts";
import { normalizeActivityTitle, toolActivityTrackerLimit, v2ToolActivity, type ToolActivity } from "./tool-activity.ts";
import { addV2TokenUsage, trackV2Usage, type ToolTelemetry } from "./telemetry.ts";

type MessageKind = "text" | "thought";
type UpdateOptions = {
  telemetry: ToolTelemetry;
  cwd: string;
  agentName?: string;
  collectDiffs?: boolean;
  additionalDirectories?: readonly string[];
  callbacks: Pick<ToolOptions, "onVisibleText" | "onThought" | "onActivity" | "onActivitiesTruncated" | "onLiveTelemetry" | "onExecutionProgress"> & {
    onMessageEdit?(kind: MessageKind, messageId: string, text: string, replace: boolean): void;
  };
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function textBlock(value: unknown): string {
  const content = object(value);
  return content?.type === "text" && typeof content.text === "string" ? content.text : "";
}

/** Accumulates one dispatch's v2 updates. The driver filters other sessions and old work before forwarding. */
export function createV2Updates({ telemetry, cwd, agentName, collectDiffs, additionalDirectories, callbacks }: UpdateOptions) {
  const startedAt = performance.now();
  const evidence = createV2DeliveryEvidence(cwd, agentName, collectDiffs, additionalDirectories);
  const messages = new Map<string, string>();
  const thoughts = new Set<string>();
  const activities = new Map<string, ToolActivity>();
  // Reuse the telemetry identities for lifecycle deduplication, including calls beyond the preview.
  const seenCalls = new Map<string, ToolActivity["status"]>();
  const usage = trackV2Usage(telemetry);
  // Per-call token counts of the root session's foreground turn. The driver stops forwarding at its
  // idle, so background follow-up turns are not added. An earlier attempt's tokens must not carry over.
  // A prompt result that carries `usage` still replaces the sum (see observeV2PromptUsage).
  const turnTokens: ToolTelemetry = {};
  let truncated = false;

  function observeMessage(update: Record<string, unknown>, kind: MessageKind, chunk: boolean) {
    const id = update.messageId;
    if (typeof id !== "string" || !id) return;
    const replacement = !chunk && update.content !== undefined;
    const text = chunk ? textBlock(update.content) :
      Array.isArray(update.content) ? update.content.map(textBlock).join("") : "";
    const first = kind === "text" ? !messages.has(id) : !thoughts.has(id);
    if (kind === "text") {
      const previous = messages.get(id) ?? "";
      if (text && (!replacement || text !== previous)) callbacks.onExecutionProgress?.();
      messages.set(id, replacement ? text : previous + text);
      if (text && telemetry.firstOutputMs === undefined) telemetry.firstOutputMs = Math.round(performance.now() - startedAt);
    } else thoughts.add(id);
    // The edit callback is the single feedback path for v2. Legacy callers
    // still receive streaming chunks if they have no revision-aware callback.
    if (callbacks.onMessageEdit) {
      if (first || replacement || text) callbacks.onMessageEdit(kind, id, text, replacement);
    } else if (text && kind === "text") callbacks.onVisibleText?.(text, id);
    else if (text) callbacks.onThought?.(text);
  }

  function observeActivity(update: Record<string, unknown>) {
    const id = update.toolCallId;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const isContentChunk = update.sessionUpdate === "tool_call_content_chunk";
    const lastStatus = seenCalls.get(id);
    if (!lastStatus) telemetry.toolCalls = (telemetry.toolCalls ?? 0) + 1;
    const previous = activities.get(id);
    const nextTitle = isContentChunk || update.title === undefined
      ? previous?.title
      : update.title === null
        ? undefined
        : typeof update.title === "string"
          ? normalizeActivityTitle(update.title)
          : previous?.title;
    const activity = v2ToolActivity(id, update.kind === undefined ? previous?.kind : update.kind,
      update.status === undefined ? previous?.status ?? lastStatus : update.status, nextTitle);
    if (lastStatus !== activity.status && lastStatus !== "completed" && lastStatus !== "failed" && lastStatus !== "cancelled") {
      if (!lastStatus && seenCalls.size >= toolActivityTrackerLimit) {
        let evict: string | undefined;
        for (const [key, state] of seenCalls) {
          if (state === "completed" || state === "failed" || state === "cancelled") {
            evict = key;
            break;
          }
        }
        seenCalls.delete(evict ?? seenCalls.keys().next().value!);
      }
      seenCalls.set(id, activity.status);
      callbacks.onExecutionProgress?.();
    }
    if (!previous && activities.size >= toolActivityTrackerLimit) {
      if (!truncated) {
        truncated = true;
        callbacks.onActivitiesTruncated?.();
      }
      return;
    }
    if (!previous || activity.kind !== previous.kind || activity.status !== previous.status || activity.title !== previous.title) {
      activities.set(id, activity);
      callbacks.onActivity?.(activity);
    }
  }

  function observe(value: unknown): boolean {
    const update = object(value);
    if (!update) return true;
    switch (update.sessionUpdate) {
      case "agent_message":
      case "agent_message_chunk":
        observeMessage(update, "text", update.sessionUpdate === "agent_message_chunk");
        return true;
      case "agent_thought":
      case "agent_thought_chunk":
        observeMessage(update, "thought", update.sessionUpdate === "agent_thought_chunk");
        return true;
      case "user_message":
      case "user_message_chunk":
        return true;
      case "tool_call_update":
      case "tool_call_content_chunk":
        observeActivity(update);
        evidence.observe(update);
        return true;
      case "terminal_update":
        evidence.observe(update);
        return true;
      case "terminal_output_chunk":
        return true;
      case "usage_update": {
        const { context, contextInvalidated } = telemetry;
        usage(update);
        if (context !== telemetry.context || contextInvalidated !== telemetry.contextInvalidated) {
          callbacks.onLiveTelemetry?.({ context: telemetry.context, contextInvalidated: telemetry.contextInvalidated,
            sessionSettings: telemetry.sessionSettings });
        }
        return true;
      }
      case "token_usage":
        addV2TokenUsage(turnTokens, update.usage);
        if (turnTokens.tokens) {
          telemetry.tokens = { ...turnTokens.tokens };
          telemetry.tokenScope = "turn";
        }
        return true;
      // These v2 updates use the common settings and presentation paths.
      case "config_option_update":
      case "notice":
      case "compaction_update":
      case "compaction_summary_chunk":
        return false;
      default:
        return true;
    }
  }

  function finish() {
    const boundaries: { id: string; start: number; end: number }[] = [];
    let text = "";
    let valid = true;
    for (const [id, content] of messages) {
      if (!content) continue;
      if (id.length > 128 || boundaries.length === 128) valid = false;
      if (valid) {
        const previousUnit = text.charCodeAt(text.length - 1);
        const firstUnit = content.charCodeAt(0);
        if (previousUnit >= 0xd800 && previousUnit <= 0xdbff && firstUnit >= 0xdc00 && firstUnit <= 0xdfff) valid = false;
        else boundaries.push({ id: "acp:" + id, start: text.length, end: text.length + content.length });
      }
      text += content;
    }
    const deliveryEvidence = evidence.finish();
    const diffCandidates = evidence.finishDiffCandidates();
    return { text, ...(valid && boundaries.length && text.trim() ? { messageBoundaries: boundaries } : {}),
      ...(deliveryEvidence.files.length || deliveryEvidence.tests.length || deliveryEvidence.truncated ? { deliveryEvidence } : {}),
      ...(diffCandidates ? { diffCandidates } : {}) };
  }

  return { observe, finish };
}
