import { homedir } from "node:os";
import { dirname, isAbsolute, normalize, relative, resolve, sep } from "node:path";

const reasoningEfforts = ["none", "low", "medium", "high", "xhigh"] as const;
type ReasoningEffort = typeof reasoningEfforts[number];
export type StructuredOutput = "text" | "json_object" | "json_schema";

function readReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (value === undefined) return;
  const effort = reasoningEfforts.find(option => option === value);
  if (!effort) throw new Error("memory.dreaming.reasoningEffort 须为 " + reasoningEfforts.join("、"));
  return effort;
}

export type DreamingConfig = {
  enabled: boolean; idleMinutes: number; provider: "openai" | "openai-compatible";
  structuredOutput: StructuredOutput;
  baseUrl: string; model: string; apiKeyEnv: string; maxOutputTokens: number;
  reasoningEffort?: ReasoningEffort; requestTimeoutMs: number;
  reviewProjectIds: string[];
  trajectoryTasteEnabled: boolean;
  trajectorySettleMinutes: number;
  autoApproveProjectIds: string[];
  autoApproveRevised: boolean;
  autoDismissDuplicates: boolean;
  autoApproveDailyLimit: number;
};
export type MemoryConfig = {
  enabled: boolean; root: string; indexDatabasePath?: string; readOnly: boolean; remoteWrites: boolean;
  tokenBudget: number; silenceThreshold: number; injectRepoAgentsMdTools: string[]; dreaming: DreamingConfig;
};
export type EffectiveMemoryConfig = MemoryConfig & {
  databasePath: string; indexDatabasePath: string; backupsPath: string;
};

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  return value as Record<string, unknown>;
}

function boolean(value: unknown, fallback: boolean, label: string) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`${label} 必须是布尔值`);
  return value;
}

function number(value: unknown, fallback: number, min: number, max: number, label: string, integer = false) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || (integer && !Number.isInteger(value)) ||
      value < min || value > max) throw new Error(`${label} 超出允许范围`);
  return value;
}

function nonempty(value: unknown, fallback: string, label: string) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error(`${label} 必须是非空字符串`);
  }
  return value;
}

function projectIds(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => typeof id === "string" && id && id.trim() === id)) {
    throw new Error(`${label} 必须是项目 ID 数组`);
  }
  return [...new Set(value)];
}

export function allowsReviewProject(ids: readonly string[] | undefined, projectId: string): boolean {
  return Boolean(ids?.includes("*") || ids?.includes(projectId));
}

function configPath(value: string, configDir: string) {
  return resolve(configDir, value === "~" ? homedir() : value.startsWith("~/") ? resolve(homedir(), value.slice(2)) : value);
}

export function readMemoryConfig(input: unknown, configDir: string): MemoryConfig {
  const raw = record(input, "memory");
  const dreaming = record(raw.dreaming, "memory.dreaming");
  const root = configPath(nonempty(raw.root, "~/.windrose/memory", "memory.root"), configDir);
  if (root === dirname(root)) throw new Error("memory.root 不能是文件系统根目录");
  const index = raw.indexDatabasePath === undefined ? undefined :
    configPath(nonempty(raw.indexDatabasePath, "", "memory.indexDatabasePath"), configDir);
  const tools = raw.injectRepoAgentsMdTools ?? [];
  if (!Array.isArray(tools) || !tools.every(value => typeof value === "string" && value.trim())) {
    throw new Error("memory.injectRepoAgentsMdTools 必须是工具 ID 数组");
  }
  const dreamEnabled = boolean(dreaming.enabled, false, "memory.dreaming.enabled");
  if (dreamEnabled && dreaming.provider === undefined) {
    throw new Error("启用 memory.dreaming 时必须显式填写 provider");
  }
  const provider = dreaming.provider === undefined ? "openai-compatible" : dreaming.provider;
  if (provider !== "openai" && provider !== "openai-compatible") {
    throw new Error("memory.dreaming.provider 必须是 openai 或 openai-compatible");
  }
  const structuredOutput = dreaming.structuredOutput === undefined ? "text" : dreaming.structuredOutput;
  if (structuredOutput !== "text" && structuredOutput !== "json_object" && structuredOutput !== "json_schema") {
    throw new Error("memory.dreaming.structuredOutput 必须是 text、json_object 或 json_schema");
  }
  const baseUrl = nonempty(dreaming.baseUrl, provider === "openai" ? "https://api.openai.com/v1" :
    "http://127.0.0.1:11434/v1", "memory.dreaming.baseUrl");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error("memory.dreaming.baseUrl 无效"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("memory.dreaming.baseUrl 须为不含认证信息、查询或片段的 HTTP URL");
  }
  if (provider === "openai" && url.origin !== "https://api.openai.com" && dreaming.apiKeyEnv === undefined) {
    throw new Error("memory.dreaming.provider 为 openai 且使用自定义服务地址时须显式填写 apiKeyEnv");
  }
  const apiKeyEnv = nonempty(dreaming.apiKeyEnv, "WINDROSE_DREAM_API_KEY", "memory.dreaming.apiKeyEnv");
  if (!/^[A-Za-z_][A-Za-z_0-9]*$/u.test(apiKeyEnv)) throw new Error("memory.dreaming.apiKeyEnv 无效");
  if (provider === "openai" && dreaming.model === undefined) {
    throw new Error("memory.dreaming.provider 为 openai 时须显式填写 model");
  }
  const reviewProjectIds = projectIds(dreaming.reviewProjectIds, "memory.dreaming.reviewProjectIds");
  if (reviewProjectIds.includes("*") && reviewProjectIds.length > 1) {
    throw new Error("memory.dreaming.reviewProjectIds 的通配符 * 不可与其他项目 ID 混用");
  }
  const autoApproveProjectIds = projectIds(dreaming.autoApproveProjectIds, "memory.dreaming.autoApproveProjectIds");
  if (autoApproveProjectIds.includes("*")) {
    throw new Error("memory.dreaming.autoApproveProjectIds 必须填写实际项目 ID");
  }
  if (autoApproveProjectIds.some(id => !allowsReviewProject(reviewProjectIds, id))) {
    throw new Error("memory.dreaming.autoApproveProjectIds 必须是 reviewProjectIds 的子集");
  }
  return {
    enabled: boolean(raw.enabled, true, "memory.enabled"),
    root,
    ...(index === undefined ? {} : { indexDatabasePath: index }),
    readOnly: boolean(raw.readOnly, false, "memory.readOnly"),
    remoteWrites: boolean(raw.remoteWrites, true, "memory.remoteWrites"),
    tokenBudget: number(raw.tokenBudget, 8_000, 0, 1_000_000, "memory.tokenBudget", true),
    silenceThreshold: number(raw.silenceThreshold, 0.35, 0, 1, "memory.silenceThreshold"),
    injectRepoAgentsMdTools: [...new Set<string>(tools)],
    dreaming: {
      enabled: dreamEnabled,
      idleMinutes: number(dreaming.idleMinutes, 5, 0.001, 7 * 24 * 60, "memory.dreaming.idleMinutes"),
      provider,
      structuredOutput,
      baseUrl: url.toString().replace(/\/+$/u, ""),
      model: nonempty(dreaming.model, "qwen2.5:14b", "memory.dreaming.model"),
      apiKeyEnv,
      maxOutputTokens: number(dreaming.maxOutputTokens, provider === "openai" ? 16_384 : 8_192, 1,
        Number.MAX_SAFE_INTEGER, "memory.dreaming.maxOutputTokens", true),
      reasoningEffort: readReasoningEffort(dreaming.reasoningEffort),
      requestTimeoutMs: number(dreaming.requestTimeoutMs, 180_000, 1_000, 1_800_000, "memory.dreaming.requestTimeoutMs", true),
      reviewProjectIds,
      trajectoryTasteEnabled: boolean(dreaming.trajectoryTasteEnabled, false, "memory.dreaming.trajectoryTasteEnabled"),
      trajectorySettleMinutes: number(dreaming.trajectorySettleMinutes, 30, 1, 1440, "memory.dreaming.trajectorySettleMinutes", true),
      autoApproveProjectIds,
      autoApproveRevised: boolean(dreaming.autoApproveRevised, false, "memory.dreaming.autoApproveRevised"),
      autoDismissDuplicates: boolean(dreaming.autoDismissDuplicates, false, "memory.dreaming.autoDismissDuplicates"),
      autoApproveDailyLimit: number(dreaming.autoApproveDailyLimit, 12, 1, 100, "memory.dreaming.autoApproveDailyLimit", true),
    },
  };
}

export function effectiveMemoryConfig(config: MemoryConfig, databasePath: string, dev = false): EffectiveMemoryConfig {
  const indexDatabasePath = databasePath === ":memory:" ? ":memory:" : config.indexDatabasePath
    ? `${config.indexDatabasePath}${dev ? ".dev" : ""}` : `${databasePath}.memory-index.sqlite`;
  const root = config.root + (dev && !config.readOnly ? ".dev" : "");
  const backupsPath = databasePath === ":memory:" ? resolve(root + ".backups") :
    resolve(dirname(databasePath), "memory-backups");
  return { ...config, root, indexDatabasePath, databasePath, backupsPath };
}

export function pathInside(root: string, filename: string) {
  const prefix = normalize(root);
  const candidate = normalize(filename);
  const suffix = relative(prefix, candidate);
  return isAbsolute(prefix) && isAbsolute(candidate) &&
    suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

export const sqliteSidecars = ["", "-wal", "-shm", "-journal"] as const;
