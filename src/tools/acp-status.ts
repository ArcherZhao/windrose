import { RequestError } from "@agentclientprotocol/sdk";
import type { StatusSection } from "./status-providers.ts";

export type AcpAuthState = "authenticated" | "unauthenticated" | "not_required" | "unknown";

export type AcpAuthAccount = {
  label: string;
  description?: string;
  active?: boolean;
};

export type AcpAuthStatus = {
  state: AcpAuthState;
  accounts: AcpAuthAccount[];
};

export type AcpQuotaMeter = {
  meterId: string;
  label?: string;
  usedPercent?: number;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
  window?: string;
  resetsAt?: string;
  status?: string;
};

export type AcpQuotaPool = {
  poolId: string;
  label?: string;
  description?: string;
  state?: "available" | "exhausted" | "unavailable";
  meters: AcpQuotaMeter[];
};

export type AcpQuotaStatus = {
  pools: AcpQuotaPool[];
};

export type AcpAccountSummary = {
  authState?: AcpAuthState;
  quotaExhausted?: boolean;
  partialQuotaExhausted?: boolean;
  quotaResetsAt?: string;
  quotaRemainingSummary?: string;
  authCheckedAt?: string;
  quotaCheckedAt?: string;
  checkedAt?: string;
};

type Json = Record<string, unknown>;
type MetricValue = StatusSection["metrics"][number]["value"];

function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function safeLabel(value: unknown, maxLength = 120) {
  if (typeof value !== "string") return;
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (!trimmed || trimmed.length > maxLength ||
      /https?:|\b(?:sk-|gh[opsu]_|github_pat_|eyJ[A-Za-z0-9_-]{12})/i.test(trimmed)) return;
  return trimmed;
}

function finiteNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function validIsoTimestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

export function normalizeAuthStatus(raw: unknown): AcpAuthStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const data = raw as Json;
  if (typeof data.state !== "string") return;
  const state: AcpAuthState = data.state === "authenticated" || data.state === "unauthenticated" ||
    data.state === "not_required" || data.state === "unknown" ? data.state : "unknown";
  const accounts: AcpAuthAccount[] = [];
  if (Array.isArray(data.accounts)) {
    for (const item of data.accounts.slice(0, 8)) {
      const account = object(item);
      const label = safeLabel(account.label, 90);
      if (!label) continue;
      const description = safeLabel(account.description, 120);
      accounts.push({
        label,
        ...(description ? { description } : {}),
        ...(typeof account.active === "boolean" ? { active: account.active } : {}),
      });
    }
  }
  return { state, accounts };
}

export function normalizeQuotaStatus(raw: unknown): AcpQuotaStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const data = raw as Json;
  if (!Array.isArray(data.pools)) return;
  const pools: AcpQuotaPool[] = [];
  for (const item of data.pools.slice(0, 8)) {
    const pool = object(item);
    const poolId = safeLabel(pool.poolId, 80);
    if (!poolId || !Array.isArray(pool.meters)) continue;
    const label = safeLabel(pool.label, 90);
    const description = safeLabel(pool.description, 120);
    const state = pool.state === "available" || pool.state === "exhausted" || pool.state === "unavailable"
      ? pool.state : typeof pool.state === "string" ? "unavailable" : undefined;
    const meters: AcpQuotaMeter[] = [];
    for (const rawMeter of pool.meters.slice(0, 8)) {
      const meter = object(rawMeter);
      const meterId = safeLabel(meter.meterId, 80);
      if (!meterId) continue;
      const meterLabel = safeLabel(meter.label, 90);
      const usedPercent = finiteNumber(meter.usedPercent);
      const used = finiteNumber(meter.used);
      const limit = finiteNumber(meter.limit);
      const remaining = finiteNumber(meter.remaining);
      const unit = typeof meter.unit === "string" && /^[A-Za-z]{2,16}$/.test(meter.unit) ? meter.unit : undefined;
      const window = typeof meter.window === "string" && /^P[0-9A-Z.]{1,24}$/.test(meter.window) ? meter.window : undefined;
      const resetsAt = validIsoTimestamp(meter.resetsAt);
      const status = safeLabel(meter.status, 32);
      meters.push({
        meterId,
        ...(meterLabel ? { label: meterLabel } : {}),
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(unit ? { unit } : {}),
        ...(window ? { window } : {}),
        ...(resetsAt ? { resetsAt } : {}),
        ...(status ? { status } : {}),
      });
    }
    pools.push({
      poolId,
      ...(label ? { label } : {}),
      ...(description ? { description } : {}),
      ...(state ? { state } : {}),
      meters,
    });
  }
  return { pools };
}

const authStateLabels: Record<AcpAuthState, string> = {
  authenticated: "已认证",
  unauthenticated: "未登录",
  not_required: "无需登录",
  unknown: "状态未知",
};

const poolStateLabels = {
  available: "可用",
  exhausted: "已用尽",
  unavailable: "不可用",
} as const;

function formatAmount(value: number, unit?: string) {
  const rounded = Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
  return unit ? `${rounded} ${unit}` : rounded;
}

export function authStatusSection(status: AcpAuthStatus, checkedAt: string, source = "ACP auth/status"): StatusSection {
  const metrics: { label: string; value: MetricValue }[] = [
    { label: "登录状态", value: authStateLabels[status.state] },
  ];
  const active = status.accounts.filter(account => account.active !== false);
  const listed = active.length ? active : status.accounts;
  for (const [index, account] of listed.entries()) {
    const prefix = listed.length > 1 ? `账户 ${index + 1}` : "当前账户";
    metrics.push({ label: prefix, value: account.description ? `${account.label}（${account.description}）` : account.label });
  }
  return {
    title: "ACP 认证状态",
    source,
    state: status.state === "unknown" && !status.accounts.length ? "unavailable" : "available",
    checkedAt,
    metrics,
  };
}

export function quotaStatusSection(status: AcpQuotaStatus, checkedAt: string, source = "ACP quota/status"): StatusSection {
  const metrics: { label: string; value: MetricValue }[] = [];
  const now = Date.now();
  for (const [index, pool] of status.pools.entries()) {
    const poolLabel = pool.label ?? pool.poolId ?? `额度池 ${index + 1}`;
    const poolStateLabel = pool.state === "exhausted" && !isPoolEffectivelyExhausted(pool, now)
      ? "等待新窗口读数" : pool.state ? poolStateLabels[pool.state] : undefined;
    if (poolStateLabel) metrics.push({ label: `${poolLabel} · 状态`, value: poolStateLabel });
    if (pool.description) metrics.push({ label: `${poolLabel} · 说明`, value: pool.description });
    for (const meter of pool.meters) {
      const meterLabel = meter.label ?? meter.meterId;
      const prefix = `${poolLabel} · ${meterLabel}`;
      const expired = meter.resetsAt !== undefined && Date.parse(meter.resetsAt) <= now;
      if (meter.usedPercent !== undefined && !expired) {
        metrics.push({ label: `${prefix}已用 %`, value: Math.round(meter.usedPercent * 10) / 10 });
        if (meter.usedPercent <= 100) {
          metrics.push({ label: `${prefix}剩余 %`, value: Math.round((100 - meter.usedPercent) * 10) / 10 });
        }
      }
      if (meter.remaining !== undefined && !expired) {
        metrics.push({ label: `${prefix}剩余`, value: formatAmount(meter.remaining, meter.unit) });
      }
      if (meter.used !== undefined && meter.limit !== undefined && !expired) {
        metrics.push({ label: `${prefix}用量`, value: `${formatAmount(meter.used)} / ${formatAmount(meter.limit, meter.unit)}` });
      }
      if (meter.window) metrics.push({ label: `${prefix}窗口`, value: meter.window });
      if (meter.resetsAt) metrics.push({ label: `${prefix}重置`, value: meter.resetsAt });
      if (expired) metrics.push({ label: `${prefix}状态`, value: "等待新窗口读数" });
    }
  }
  return {
    title: "ACP 账户额度",
    source,
    state: metrics.length ? "available" : "unavailable",
    checkedAt,
    metrics,
  };
}

function isPoolEffectivelyExhausted(pool: AcpQuotaPool, now: number): boolean {
  if (pool.state !== "exhausted") return false;
  if (!pool.meters.length) return true;
  const exceededMeters = pool.meters.filter(meter =>
    meter.status === "exceeded" || (meter.usedPercent !== undefined && meter.usedPercent >= 100));
  const blocking = exceededMeters.length ? exceededMeters : pool.meters;
  // If any blocking meter has no reset time or resets in the future, the pool is still exhausted.
  return blocking.some(meter => meter.resetsAt === undefined || Date.parse(meter.resetsAt) > now);
}

function poolRecoveryReset(pool: AcpQuotaPool, now: number): string | undefined {
  const futureMeters = pool.meters.filter(meter => meter.resetsAt !== undefined && Date.parse(meter.resetsAt) > now);
  if (!futureMeters.length) return;
  const exceededMeters = futureMeters.filter(meter =>
    meter.status === "exceeded" || (meter.usedPercent !== undefined && meter.usedPercent >= 100));
  const blockingMeters = exceededMeters.length ? exceededMeters : futureMeters;
  // A pool with multiple exceeded windows stays blocked until the latest exceeded window resets.
  return blockingMeters.reduce((latest, meter) =>
    !latest || (meter.resetsAt! > latest) ? meter.resetsAt! : latest, "" as string) || undefined;
}

function formatQuotaRemainingSummary(pools: readonly AcpQuotaPool[], now: number): string | undefined {
  const items: string[] = [];
  for (const pool of pools) {
    const poolLabel = pool.label ?? pool.poolId;
    for (const meter of pool.meters) {
      const expired = meter.resetsAt !== undefined && Date.parse(meter.resetsAt) <= now;
      const label = meter.label ?? (pool.meters.length === 1 ? poolLabel : `${poolLabel} ${meter.meterId}`);
      if (meter.usedPercent !== undefined && !expired && meter.usedPercent <= 100) {
        items.push(`${label}剩余 ${Math.round((100 - meter.usedPercent) * 10) / 10}%`);
      } else if (meter.remaining !== undefined && !expired) {
        items.push(`${label}剩余 ${formatAmount(meter.remaining, meter.unit)}`);
      }
      if (items.length >= 4) break;
    }
    if (items.length >= 4) break;
  }
  return items.length ? items.join(" · ") : undefined;
}

export function summarizeAcpAccount(
  auth?: AcpAuthStatus,
  quota?: AcpQuotaStatus,
  checkedAt?: string | { authCheckedAt?: string; quotaCheckedAt?: string },
): AcpAccountSummary {
  const now = Date.now();
  const pools = quota?.pools ?? [];
  const exhaustedPools = pools.filter(pool => isPoolEffectivelyExhausted(pool, now));
  const hasAvailablePool = pools.some(pool => pool.state === "available");
  const quotaExhausted = pools.length > 0 ? exhaustedPools.length > 0 && !hasAvailablePool : undefined;
  const partialQuotaExhausted = exhaustedPools.length > 0 && hasAvailablePool ? true : undefined;
  const poolResets = exhaustedPools.flatMap(pool => {
    const reset = poolRecoveryReset(pool, now);
    return reset ? [reset] : [];
  }).sort();
  const quotaRemainingSummary = formatQuotaRemainingSummary(pools, now);
  const authCheckedAt = auth ? (typeof checkedAt === "string" ? checkedAt : checkedAt?.authCheckedAt) : undefined;
  const quotaCheckedAt = quota ? (typeof checkedAt === "string" ? checkedAt : checkedAt?.quotaCheckedAt) : undefined;
  const latestCheckedAt = typeof checkedAt === "string"
    ? checkedAt
    : [authCheckedAt, quotaCheckedAt].filter((value): value is string => Boolean(value)).sort().at(-1);
  return {
    ...(auth ? { authState: auth.state } : {}),
    ...(quotaExhausted !== undefined ? { quotaExhausted } : {}),
    ...(partialQuotaExhausted ? { partialQuotaExhausted } : {}),
    ...(poolResets[0] ? { quotaResetsAt: poolResets[0] } : {}),
    ...(quotaRemainingSummary ? { quotaRemainingSummary } : {}),
    ...(authCheckedAt ? { authCheckedAt } : {}),
    ...(quotaCheckedAt ? { quotaCheckedAt } : {}),
    ...(latestCheckedAt ? { checkedAt: latestCheckedAt } : {}),
  };
}

export function isQuotaExceededError(error: unknown): error is RequestError {
  return error instanceof RequestError && error.code === -32003;
}

export function isAuthRequiredError(error: unknown): error is RequestError {
  return error instanceof RequestError && error.code === -32000;
}

export function quotaExceededResetsAt(error: unknown): string | undefined {
  if (!isQuotaExceededError(error) || !error.data || typeof error.data !== "object") return;
  return validIsoTimestamp((error.data as Record<string, unknown>).resetsAt);
}
