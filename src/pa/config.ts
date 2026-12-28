export const paReasoningEfforts = ["none", "low", "medium", "high", "xhigh"] as const;
export type PaReasoningEffort = typeof paReasoningEfforts[number];

export const PA_DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const PA_MAX_REQUEST_TIMEOUT_MS = 1_800_000;
export const PA_DEFAULT_MAX_STEPS = 4;
export const PA_MAX_STEPS = 16;
export const PA_DEFAULT_MAX_OUTPUT_TOKENS = 2048;
export const PA_MAX_OUTPUT_TOKENS = 65_536;
/** Input context per model request. Every PA byte limit derives from it, see paContextBudget. */
export const PA_DEFAULT_MAX_CONTEXT_TOKENS = 131_072;
/** Below this, one tool result cannot hold the 24 references a summary may cite.
 * Enforced when reading the config file; tests may construct smaller budgets. */
export const PA_MIN_CONTEXT_TOKENS = 16_384;
export const PA_MAX_CONTEXT_TOKENS = 1_000_000;
export const PA_DEFAULT_TURN_BUDGET_MS = 90_000;
export const PA_MAX_TURN_BUDGET_MS = 1_800_000;

export type PaConfig = {
  enabled: boolean;
  followUp: boolean;
  provider: "openai" | "openai-compatible";
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  reasoningEffort?: PaReasoningEffort;
  requestTimeoutMs: number;
  maxSteps: number;
  maxOutputTokens: number;
  maxContextTokens: number;
  /** PA session organizing suggestions. Only listed projects are ever sent to the model. */
  organize: { enabled: boolean; projectIds: string[]; intervalMinutes: number };
};

function readReasoningEffort(value: unknown): PaReasoningEffort | undefined {
  if (value === undefined) return;
  const effort = paReasoningEfforts.find(option => option === value);
  if (!effort) throw new Error("personalAgent.reasoningEffort 须为 " + paReasoningEfforts.join("、"));
  return effort;
}

function bound(value: unknown, fallback: number, maximum: number, minimum = 1) {
  return typeof value === "number" && Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
}

type PaLimits = Pick<PaConfig, "requestTimeoutMs" | "maxSteps" | "maxOutputTokens" | "maxContextTokens">;

export function paLimits(config: Partial<PaLimits>): PaLimits {
  return {
    requestTimeoutMs: bound(config.requestTimeoutMs, PA_DEFAULT_REQUEST_TIMEOUT_MS, PA_MAX_REQUEST_TIMEOUT_MS),
    maxSteps: bound(config.maxSteps, PA_DEFAULT_MAX_STEPS, PA_MAX_STEPS),
    maxOutputTokens: bound(config.maxOutputTokens, PA_DEFAULT_MAX_OUTPUT_TOKENS, PA_MAX_OUTPUT_TOKENS),
    maxContextTokens: bound(config.maxContextTokens, PA_DEFAULT_MAX_CONTEXT_TOKENS, PA_MAX_CONTEXT_TOKENS),
  };
}

export function paTurnBudgetMs(config: Partial<PaLimits>) {
  const { requestTimeoutMs, maxSteps } = paLimits(config);
  if (requestTimeoutMs <= PA_DEFAULT_REQUEST_TIMEOUT_MS && maxSteps <= PA_DEFAULT_MAX_STEPS) {
    return PA_DEFAULT_TURN_BUDGET_MS;
  }
  return Math.min(PA_MAX_TURN_BUDGET_MS, Math.max(PA_DEFAULT_TURN_BUDGET_MS, requestTimeoutMs * maxSteps));
}

function readOrganize(value: unknown): PaConfig["organize"] {
  if (value === undefined) return { enabled: false, projectIds: [], intervalMinutes: 30 };
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("personalAgent.organize 必须是对象");
  const input = value as Record<string, unknown>;
  const unknown = Object.keys(input).find(key => !["enabled", "projectIds", "intervalMinutes"].includes(key));
  if (unknown !== undefined) throw new Error(`未知配置项 personalAgent.organize.${unknown}`);
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw new Error("personalAgent.organize.enabled 必须是布尔值");
  const ids = input.projectIds ?? [];
  if (!Array.isArray(ids) || ids.length > 100 ||
      ids.some(id => typeof id !== "string" || !id.trim() || id.length > 128)) {
    throw new Error("personalAgent.organize.projectIds 必须是项目 ID 列表");
  }
  const interval = input.intervalMinutes ?? 30;
  if (typeof interval !== "number" || !Number.isInteger(interval) || interval < 5 || interval > 24 * 60) {
    throw new Error("personalAgent.organize.intervalMinutes 必须是 5 到 1440 之间的整数");
  }
  return { enabled: input.enabled === true, projectIds: [...new Set(ids as string[])], intervalMinutes: interval };
}

export function readPaConfig(
  value: unknown,
  tools: readonly { env?: Record<string, string | undefined> }[] = [],
  platform: NodeJS.Platform = process.platform,
): PaConfig {
  const input = (value ?? {}) as Partial<Omit<PaConfig, "organize">> & { organize?: unknown };
  const apiKeyEnv = input.apiKeyEnv ?? "WINDROSE_PA_API_KEY";
  if (
    typeof apiKeyEnv !== "string" ||
    !/^[a-z_][a-z0-9_]*$/i.test(apiKeyEnv) ||
    /^(path|home|userprofile|systemroot|comspec|shell|tmp|temp|node_options|windrose_proxy_secret|tessera_proxy_secret)$/i.test(
      apiKeyEnv,
    )
  ) {
    throw new Error("personalAgent.apiKeyEnv 请使用独立的密钥环境变量");
  }
  // The child environment always filters both names, even while PA is disabled.
  const normalize = (name: string) => (platform === "win32" ? name.toUpperCase() : name);
  const reserved = new Set(["WINDROSE_PA_API_KEY", apiKeyEnv].map(normalize));
  for (const tool of tools) {
    for (const key of Object.keys(tool.env ?? {})) {
      if (reserved.has(normalize(key))) throw new Error(`tool.env 与 PA 密钥环境变量重名，请使用独立名称：${key}`);
    }
  }
  const reasoningEffort = readReasoningEffort(input.reasoningEffort);
  // Falling back to the default would overflow the small model this is lowered for.
  if (input.maxContextTokens !== undefined &&
      !bound(input.maxContextTokens, 0, PA_MAX_CONTEXT_TOKENS, PA_MIN_CONTEXT_TOKENS)) {
    throw new Error(`personalAgent.maxContextTokens 必须是 ${PA_MIN_CONTEXT_TOKENS} 到 ${PA_MAX_CONTEXT_TOKENS} 之间的整数`);
  }
  // Provider rules mirror memory.dreaming: "openai" defaults to the official
  // endpoint, needs an explicit model, and needs an explicit apiKeyEnv when
  // pointed elsewhere so an OpenAI key is never sent to a third party by default.
  const provider = input.provider === undefined ? "openai-compatible" : input.provider;
  if (provider !== "openai" && provider !== "openai-compatible") {
    throw new Error("personalAgent.provider 必须是 openai 或 openai-compatible");
  }
  if (provider === "openai" && (typeof input.model !== "string" || !input.model.trim())) {
    throw new Error("personalAgent.provider 为 openai 时须显式填写 model");
  }
  const model = typeof input.model === "string" ? input.model.trim() : "";
  const rawBaseUrl = input.baseUrl || (provider === "openai" ? "https://api.openai.com/v1" : "");
  let baseUrl = "";
  if (rawBaseUrl) {
    let url: URL;
    try {
      url = new URL(rawBaseUrl);
    } catch {
      throw new Error("请检查 personalAgent 的模型地址和协议");
    }
    if (
      (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("请检查 personalAgent 的模型地址和协议");
    }
    if (provider === "openai" && url.origin !== "https://api.openai.com" && input.apiKeyEnv == null) {
      throw new Error("personalAgent.provider 为 openai 且使用自定义服务地址时须显式填写 apiKeyEnv");
    }
    baseUrl = url.href.replace(/\/+$/, "");
  }
  return {
    enabled: input.enabled === true,
    followUp: input.followUp === true,
    provider,
    baseUrl,
    model,
    apiKeyEnv,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...paLimits(input),
    organize: readOrganize(input.organize),
  };
}
