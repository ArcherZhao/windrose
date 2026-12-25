export type PaConfig = {
  enabled: boolean;
  followUp: boolean;
  provider: "openai" | "openai-compatible";
  baseUrl: string;
  model: string;
  apiKeyEnv: string;
  requestTimeoutMs: number;
  maxSteps: number;
  maxOutputTokens: number;
  /** PA session organizing suggestions. Only listed projects are ever sent to the model. */
  organize: { enabled: boolean; projectIds: string[]; intervalMinutes: number };
};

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
  const bound = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isInteger(value) && value > 0 && value <= fallback ? value : fallback;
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
    requestTimeoutMs: bound(input.requestTimeoutMs, 30_000),
    maxSteps: bound(input.maxSteps, 4),
    maxOutputTokens: bound(input.maxOutputTokens, 2048),
    organize: readOrganize(input.organize),
  };
}
