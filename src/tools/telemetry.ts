import type { PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk";

const tokenFields = [
  "inputTokens", "outputTokens", "totalTokens", "thoughtTokens", "cachedReadTokens", "cachedWriteTokens",
] as const;

export type ToolTelemetry = {
  context?: { used: number; size: number };
  contextInvalidated?: true;
  tokens?: Partial<Record<typeof tokenFields[number], number>>;
  tokenScope?: "turn" | "session" | "unknown";
  cost?: { amount: number; currency: string; scope: "session" };
  toolCalls?: number;
  firstOutputMs?: number;
  sessionSettings?: { modelId?: string; reasoningEffort?: string; fastMode?: string; mode?: string; source: "ACP" };
};

export type LiveToolTelemetry = Pick<ToolTelemetry, "context" | "contextInvalidated" | "sessionSettings">;

function safeSettingId(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$/.test(value) ||
      /https?:|\b(?:sk-|gh[opsu]_|github_pat_|eyJ[A-Za-z0-9_-]{12})/i.test(value)) return;
  return value;
}

export function observeSessionSettings(sample: ToolTelemetry, model: unknown, reasoning: unknown, speed: unknown,
  sessionMode?: unknown) {
  const modelId = safeSettingId(model);
  const reasoningEffort = safeSettingId(reasoning);
  const fastMode = safeSettingId(speed);
  const mode = safeSettingId(sessionMode);
  const previous = sample.sessionSettings;
  if (previous?.modelId === modelId && previous?.reasoningEffort === reasoningEffort &&
      previous?.fastMode === fastMode && previous?.mode === mode) return;
  if (modelId || reasoningEffort || fastMode || mode) sample.sessionSettings = {
    ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(fastMode ? { fastMode } : {}), ...(mode ? { mode } : {}), source: "ACP",
  };
  else delete sample.sessionSettings;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function observeToolUpdate(sample: ToolTelemetry, update: SessionUpdate, startedAt: number) {
  if (update.sessionUpdate === "usage_update") {
    if (tokenCount(update.used) && tokenCount(update.size) && update.size > 0 &&
        (sample.context?.used !== update.used || sample.context?.size !== update.size)) {
      sample.context = { used: update.used, size: update.size };
      delete sample.contextInvalidated;
    }
    const cost = update.cost;
    if (cost && typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0 &&
        typeof cost.currency === "string" && /^(?:[A-Z]{3}|credits)$/.test(cost.currency)) {
      sample.cost = { amount: cost.amount, currency: cost.currency, scope: "session" };
    }
  }
  if (update.sessionUpdate === "tool_call") sample.toolCalls = (sample.toolCalls ?? 0) + 1;
  if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" &&
      update.content.text && sample.firstOutputMs === undefined) {
    sample.firstOutputMs = Math.round(performance.now() - startedAt);
  }
}

export function observePromptUsage(sample: ToolTelemetry, response: PromptResponse, agentName?: string) {
  const usage = (response as PromptResponse & { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return;
  const fields = usage as Record<string, unknown>;
  const tokens: NonNullable<ToolTelemetry["tokens"]> = {};
  for (const field of tokenFields) {
    const count = fields[field];
    if (tokenCount(count)) tokens[field] = count;
  }
  if (!Object.keys(tokens).length) return;
  sample.tokens = tokens;
  if (agentName === "hermes-agent") sample.tokenScope = "session";
  else if (agentName === "@agentclientprotocol/codex-acp" || agentName === "codex-acp") sample.tokenScope = "turn";
  else sample.tokenScope = "unknown";
}

/** v2 usage updates patch each field independently. Keep partial context only in memory. */
export function trackV2Usage(sample: ToolTelemetry) {
  let used = sample.context?.used;
  let size = sample.context?.size;
  let context = sample.context;
  let contextInvalidated = sample.contextInvalidated;
  let modelId = sample.sessionSettings?.modelId;
  return (update: { used?: number | null; size?: number | null; cost?: { amount: number; currency: string } | null }) => {
    if (context !== sample.context || contextInvalidated !== sample.contextInvalidated ||
      modelId !== sample.sessionSettings?.modelId) {
      used = sample.context?.used;
      size = sample.context?.size;
    }
    if (update.used === null) used = undefined;
    else if (tokenCount(update.used)) used = update.used;
    if (update.size === null) size = undefined;
    else if (tokenCount(update.size) && update.size > 0) size = update.size;
    if (used !== undefined && size !== undefined) {
      if (sample.context?.used !== used || sample.context?.size !== size) sample.context = { used, size };
      delete sample.contextInvalidated;
    } else if (sample.context || update.used === null || update.size === null) {
      delete sample.context;
      sample.contextInvalidated = true;
    }
    context = sample.context;
    contextInvalidated = sample.contextInvalidated;
    modelId = sample.sessionSettings?.modelId;
    const cost = update.cost;
    if (cost === null) delete sample.cost;
    else if (cost && typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0 &&
      typeof cost.currency === "string" && /^(?:[A-Z]{3}|credits)$/.test(cost.currency)) {
      sample.cost = { amount: cost.amount, currency: cost.currency, scope: "session" };
    }
  };
}

/**
 * v2 `token_usage` reports the tokens of one model call. Sum the root session's calls in this turn.
 * A prompt result that carries `usage` still replaces the sum (see observeV2PromptUsage).
 */
export function addV2TokenUsage(sample: ToolTelemetry, usage: unknown) {
  if (!usage || typeof usage !== "object") return;
  const tokens: NonNullable<ToolTelemetry["tokens"]> = { ...sample.tokens };
  let counted = false;
  for (const field of tokenFields) {
    const count = (usage as Record<string, unknown>)[field];
    if (!tokenCount(count)) continue;
    const sum = (tokens[field] ?? 0) + count;
    if (!Number.isSafeInteger(sum)) continue;
    tokens[field] = sum;
    counted = true;
  }
  if (!counted) return;
  sample.tokens = tokens;
  sample.tokenScope = "turn";
}

/** Called only for the resolved foreground turn, never for repeated idle snapshots. */
export function observeV2PromptUsage(sample: ToolTelemetry, usage: unknown) {
  if (!usage || typeof usage !== "object") return;
  const tokens: NonNullable<ToolTelemetry["tokens"]> = {};
  for (const field of tokenFields) {
    const count = (usage as Record<string, unknown>)[field];
    if (tokenCount(count)) tokens[field] = count;
  }
  if (!Object.keys(tokens).length) return;
  sample.tokens = tokens;
  sample.tokenScope = "turn";
}
