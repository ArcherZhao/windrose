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
};

export function readPaConfig(
  value: unknown,
  tools: readonly { env?: Record<string, string | undefined> }[] = [],
  platform: NodeJS.Platform = process.platform,
): PaConfig {
  const input = (value ?? {}) as Partial<PaConfig>;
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
  };
}
