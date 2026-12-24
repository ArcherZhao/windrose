import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { hermesSessionDatabase } from "./hermes-sessions.ts";
import type { ToolCommand } from "./adapter.ts";
import { toolEnvironment } from "./tool-environment.ts";
import { requireWorkspace, spawnTool, type ToolWorkspace } from "./tool-workspace.ts";
import { ToolFailure } from "./tool-failure.ts";

export interface StatusSection {
  title: string;
  source: string;
  state: "available" | "unsupported" | "unavailable" | "failed";
  checkedAt?: string;
  metrics: { label: string; value: string | number | boolean }[];
}

type Tool = ToolCommand & { id: string };
type Json = Record<string, unknown>;
type Launch = { command: string; args: string[] };
type Value = StatusSection["metrics"][number]["value"];

const maximumOutput = 2 * 1024 * 1024;
const probeTimeout = 6_000;

function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function money(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d{1,20}(?:\.\d{1,20})?$/.test(value)) return value;
}

function name(value: unknown) {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:/+ -]{1,90}$/.test(value) ||
      /https?:|\b(?:sk-|gh[opsu]_|github_pat_|eyJ[A-Za-z0-9_-]{12})/i.test(value)) return;
  return value;
}

function time(value: unknown) {
  if (typeof value === "number" && value > 0 && value < 253402300800) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
}

function section(
  title: string, source: string, values: [string, Value | undefined][] = [],
  state?: StatusSection["state"],
): StatusSection {
  const metrics = values.flatMap(([label, value]) => value === undefined ? [] : [{ label, value }]);
  return { title, source, state: state ?? (metrics.length ? "available" : "unavailable"),
    checkedAt: new Date().toISOString(), metrics };
}

function executable(command: string, env: NodeJS.ProcessEnv, cwd: string) {
  const paths = command.includes("/") ? [resolve(cwd, command)]
    : (env.PATH ?? "").split(":").filter(Boolean).map(path => resolve(cwd, path, command));
  return paths.find(path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

function packageVersion(entry: string, packageName: string) {
  try {
    const home = dirname(dirname(realpathSync(entry)));
    const metadata = object(JSON.parse(readFileSync(resolve(home, "package.json"), "utf8")));
    if (metadata.name === packageName) return name(metadata.version);
  } catch { /* Unknown launcher or package layout. */ }
}

function codexLaunch(tool: Tool, cwd: string, env: NodeJS.ProcessEnv): Launch | undefined {
  // ACP-only overrides are not reproduced by a directly launched app-server.
  if (tool.args.length || env.CODEX_CONFIG || env.MODEL_PROVIDER || env.DEFAULT_AUTH_REQUEST) return;
  const adapter = executable(tool.command, env, cwd);
  if (!adapter || !packageVersion(adapter, "@agentclientprotocol/codex-acp")) return;
  if (env.CODEX_PATH) {
    const command = executable(env.CODEX_PATH, env, cwd);
    return command ? { command, args: [] } : undefined;
  }
  try {
    // Resolve the CLI from the adapter's installation, including nested npm dependencies.
    const cli = createRequire(realpathSync(adapter)).resolve("@openai/codex/bin/codex.js");
    return packageVersion(cli, "@openai/codex") ? { command: process.execPath, args: [cli] } : undefined;
  } catch { /* An unrelated Codex found on PATH cannot identify this account. */ }
}

function killProcessGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (!child.pid) return;
  try { process.kill(-child.pid, signal); } catch { /* Already reaped. */ }
}

async function probe<T>(launch: Launch, workspace: ToolWorkspace, env: NodeJS.ProcessEnv, run: (
  child: ChildProcessWithoutNullStreams, closed: Promise<number | null>,
) => Promise<T>): Promise<T> {
  const child = spawnTool(workspace, launch.command, launch.args, { env, stdio: "pipe", detached: true });
  const closed = new Promise<number | null>(done => child.once("close", done));
  const failed = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.stdin.on("error", reject);
    child.stdout.on("error", reject);
  });
  child.stderr.resume();

  let bytes = 0;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("probe timeout")), probeTimeout);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > maximumOutput) reject(new Error("probe output too large"));
    });
  });
  try {
    const result = await Promise.race([run(child, closed), failed, limit]);
    workspace.check();
    return result;
  } finally {
    clearTimeout(timer);
    child.stdin.destroy();
    killProcessGroup(child, "SIGTERM");
    await Promise.race([closed, delay(200)]);
    // A CLI wrapper may exit first, leaving the runtime in the same group.
    killProcessGroup(child, "SIGKILL");
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

function stdout(launch: Launch, workspace: ToolWorkspace, env: NodeJS.ProcessEnv) {
  return probe(launch, workspace, env, async (child, closed) => {
    const chunks: Buffer[] = [];
    child.stdout.on("data", chunk => chunks.push(chunk));
    child.stdin.end();
    const code = await closed;
    return { code, output: Buffer.concat(chunks).toString("utf8") };
  });
}

function sendNativeRequest(child: ChildProcessWithoutNullStreams, workspace: ToolWorkspace, message: Json) {
  workspace.check();
  child.stdin.write(JSON.stringify(message) + "\n");
}

const codexReads = [
  { id: 1, method: "account/read", params: { refreshToken: false }, title: "Codex 认证" },
  { id: 2, method: "account/rateLimits/read", title: "Codex 订阅额度" },
  { id: 3, method: "account/usage/read", title: "Codex 账户用量" },
  { id: 4, method: "config/read", params: { includeLayers: false }, title: "Codex 生效配置" },
] as const;

function codexAccount(data: Json): [string, Value | undefined][] {
  const account = object(data.account);
  return [
    ["认证方式", name(account.type)],
    ["套餐", name(account.planType)],
    ["已有账户", data.account === null ? false : account.type !== undefined ? true : undefined],
    ["需要 OpenAI 认证", typeof data.requiresOpenaiAuth === "boolean" ? data.requiresOpenaiAuth : undefined],
  ];
}

function codexRateLimits(data: Json): [string, Value | undefined][] {
  const buckets = Object.values(object(data.rateLimitsByLimitId)).slice(0, 8);
  const entries = buckets.length ? buckets : [data.rateLimits];
  const metrics: [string, Value | undefined][] = [];
  for (const [index, value] of entries.entries()) {
    const bucket = object(value);
    const label = name(bucket.limitName) ?? name(bucket.limitId) ?? `额度桶 ${index + 1}`;
    for (const [title, window] of [["主窗口", object(bucket.primary)], ["次窗口", object(bucket.secondary)]] as const) {
      const percent = money(window.usedPercent);
      const reset = time(window.resetsAt);
      const expired = reset !== undefined && Date.parse(reset) <= Date.now();
      const usedPercent = !expired && typeof percent === "number" && percent <= 100 ? percent : undefined;
      metrics.push(
        [`${label} · ${title}已用 %`, usedPercent],
        [`${label} · ${title}剩余 %`, usedPercent === undefined ? undefined : 100 - usedPercent],
        [`${label} · ${title}长度（分钟）`, count(window.windowDurationMins)],
        [`${label} · ${title}重置`, reset],
        [`${label} · ${title}状态`, expired ? "等待新窗口读数" : undefined],
      );
    }
    const credits = object(bucket.credits);
    metrics.push(
      [`${label} · 积分余额`, money(credits.balance)],
      [`${label} · 不限积分`, typeof credits.unlimited === "boolean" ? credits.unlimited : undefined],
      [`${label} · 限制原因`, name(bucket.rateLimitReachedType)],
      [`${label} · 触发费用控制`, typeof bucket.spendControlReached === "boolean" ? bucket.spendControlReached : undefined],
    );
  }
  metrics.push(
    ["可用重置权益", count(object(data.rateLimitResetCredits).availableCount)],
    ["常规使用可用", typeof data.ordinaryUsageAllowed === "boolean" ? data.ordinaryUsageAllowed : undefined],
  );
  return metrics;
}

function codexUsage(data: Json): [string, Value | undefined][] {
  const summary = object(data.summary);
  const metrics: [string, Value | undefined][] = [
    ["累计 token", count(summary.lifetimeTokens)],
    ["单日峰值 token", count(summary.peakDailyTokens)],
    ["最长单轮（秒）", count(summary.longestRunningTurnSec)],
    ["当前连续使用天数", count(summary.currentStreakDays)],
    ["最长连续使用天数", count(summary.longestStreakDays)],
  ];
  if (Array.isArray(data.dailyUsageBuckets)) {
    const days = data.dailyUsageBuckets.map(object).flatMap(day => {
      if (typeof day.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.startDate)) {
        const tokens = count(day.tokens);
        return tokens === undefined ? [] : [{ date: day.startDate, tokens }];
      }
      return [];
    });
    days.sort((a, b) => b.date.localeCompare(a.date));
    for (const day of days.slice(0, 7)) metrics.push([`${day.date} · token`, day.tokens]);
  }
  return metrics;
}

function codexConfig(data: Json): [string, Value | undefined][] {
  const config = object(data.config);
  return [
    ["默认模型", name(config.model)],
    ["模型提供商", name(config.model_provider)],
    ["默认推理强度", name(config.model_reasoning_effort)],
    ["服务档", name(config.service_tier)],
    ["沙箱", name(config.sandbox_mode)],
    ["审批策略", name(config.approval_policy)],
    ["MCP 配置数", config.mcp_servers ? Object.keys(object(config.mcp_servers)).length : undefined],
  ];
}

const codexProject = [codexAccount, codexRateLimits, codexUsage, codexConfig];

async function codexStatus(tool: Tool, workspace: ToolWorkspace, env: NodeJS.ProcessEnv) {
  const source = "Codex App Server · 当前配置档";
  const launch = codexLaunch(tool, workspace.cwd, env);
  if (!launch) return [section("Codex 账户与配置", source, [
    ["状态", "当前 ACP 入口或启动覆盖项无法确认同一 App Server 配置档"],
  ], "unsupported")];

  const statuses = new Map<number, StatusSection>();
  try {
    await probe({ ...launch, args: [...launch.args, "app-server", "--listen", "stdio://"] }, workspace, env, async (child) => {
      const lines = createInterface({ input: child.stdout });
      const send = (message: Json) => sendNativeRequest(child, workspace, message);
      try {
        send({
          id: 0, method: "initialize",
          params: { clientInfo: { name: "windrose-status", version: "0.1.0" }, capabilities: { experimentalApi: true } },
        });
        for await (const line of lines) {
          let packet: Json;
          try { packet = object(JSON.parse(line)); } catch { continue; }
          if (packet.id === 0) {
            if (!packet.result) break;
            send({ method: "initialized" });
            for (const { title: _, ...request } of codexReads) {
              send(request.method === "config/read" ? { ...request, params: { ...request.params, cwd: workspace.cwd } } : request);
            }
            continue;
          }
          const index = codexReads.findIndex(request => request.id === packet.id);
          if (index < 0 || statuses.has(index)) continue;
          workspace.check();
          const title = codexReads[index].title;
          const code = object(packet.error).code;
          const state = packet.error ? code === -32601 ? "unsupported" : code === -32600 ? "unavailable" : "failed" : undefined;
          statuses.set(index, section(title, source, state ? [] : codexProject[index](object(packet.result)), state));
          if (statuses.size === codexReads.length) break;
        }
      } finally {
        lines.close();
      }
    });
  } catch (error) {
    if (error instanceof ToolFailure) throw error;
    // Preserve successful reads if another App Server operation times out.
  }
  return codexReads.map(({ title }, index) => statuses.get(index) ?? section(title, source, [], "failed"));
}

function hermesAccounting(data: Json): [string, Value | undefined][] {
  const metrics: [string, Value | undefined][] = [
    ["提供商", name(data.provider)], ["套餐", name(data.plan)], ["提供商采集时间", time(data.fetched_at)],
  ];
  if (Array.isArray(data.windows)) for (const [index, item] of data.windows.slice(0, 12).entries()) {
    const window = object(item);
    const label = name(window.label) ?? `窗口 ${index + 1}`;
    const parsed = money(window.used_percent);
    const reset = time(window.resets_at);
    const expired = reset !== undefined && Date.parse(reset) <= Date.now();
    const percent = !expired && typeof parsed === "number" && parsed <= 100 ? parsed : undefined;
    metrics.push(
      [`${label} · 已用 %`, percent],
      [`${label} · 剩余 %`, percent === undefined ? undefined : 100 - percent],
      [`${label} · 重置`, reset],
      [`${label} · 窗口状态`, expired ? "等待新窗口读数" : undefined],
    );
  }
  const monetaryLabels = new Map([
    ["Credits balance", "积分余额（USD）"], ["Subscription credits", "订阅积分（USD）"],
    ["Top-up credits", "充值积分（USD）"], ["Total usable", "可用积分（USD）"],
  ]);
  if (Array.isArray(data.details)) for (const detail of data.details.slice(0, 12)) {
    if (typeof detail !== "string") continue;
    const amount = /^(Credits balance|Subscription credits|Top-up credits|Total usable): \$(\d+(?:\.\d+)?)$/.exec(detail);
    const label = amount ? monetaryLabels.get(amount[1]) : undefined;
    if (amount && label) metrics.push([label, money(amount[2])]);
    const resets = /^You have (\d+) resets? banked - use \/usage reset to activate$/.exec(detail);
    if (resets) metrics.push(["可用重置权益", count(Number(resets[1]))]);
    if (detail === "Credits balance: unlimited") metrics.push(["不限积分", true]);
  }
  return metrics;
}

function hermesHistory(path: string | undefined, workspace: ToolWorkspace): StatusSection {
  const title = "Hermes 项目会话累计用量";
  const source = "Hermes state.db · 同配置档及项目";
  if (!path) return section(title, source, [], "unsupported");
  workspace.check();
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
    try {
      const row = db.prepare(`
        SELECT COUNT(*) AS sessions, SUM(input_tokens) AS input,
               SUM(output_tokens) AS output, SUM(cache_read_tokens) AS cacheRead,
               SUM(cache_write_tokens) AS cacheWrite, SUM(reasoning_tokens) AS reasoning,
               SUM(api_call_count) AS calls,
               SUM(estimated_cost_usd) AS estimated, SUM(actual_cost_usd) AS actual,
               COUNT(actual_cost_usd) AS actualRows
        FROM sessions
        WHERE cwd IN (?, ?) AND hidden = 0
          AND (source = 'acp' OR (source = 'local' AND created_source = 'acp'))
          AND (message_count > 0 OR api_call_count > 0)
      `).get(workspace.cwd, workspace.path) ?? {};
      return section(title, source, [
        ["会话记录数", count(row.sessions)],
        ["输入 token", count(row.input)], ["输出 token", count(row.output)],
        ["缓存读取 token", count(row.cacheRead)], ["缓存写入 token", count(row.cacheWrite)],
        ["推理 token", count(row.reasoning)], ["模型调用数", count(row.calls)],
        ["预估费用（USD）", money(row.estimated)], ["已记录实际费用（USD）", money(row.actual)],
        ["有实际费用的记录数", count(row.actualRows)],
      ], row.sessions === 0 ? "unavailable" : undefined);
    } finally {
      db.close();
    }
  } catch {
    return section(title, source, [], "unavailable");
  }
}

async function hermesStatus(tool: Tool, workspace: ToolWorkspace, env: NodeJS.ProcessEnv) {
  const account = "Hermes 提供商额度";
  const gateway = "Hermes Gateway";
  const adapter = executable(tool.command, env, workspace.cwd);
  const launcher = adapter && basename(adapter) === "hermes-acp" && !tool.args.length
    ? executable(resolve(dirname(adapter), "hermes"), env, workspace.cwd) : undefined;
  const database = hermesSessionDatabase(env, tool.args);
  if (!launcher || !database) return [
    section(account, "Hermes CLI", [], "unsupported"), section(gateway, "Hermes CLI", [], "unsupported"),
  ];
  const home = dirname(database);
  const probeEnv = { ...env, HERMES_HOME: home };
  // A named HERMES_HOME already pins the CLI. Pin the root profile explicitly to bypass active_profile.
  const profile = basename(dirname(home)) === "profiles" ? [] : ["--profile", "default"];
  const reads = await Promise.allSettled([
    stdout({ command: launcher, args: [...profile, "usage", "--json"] }, workspace, probeEnv).then(({ code, output }) => {
      if (code === 1) return section(account, "hermes usage --json", [
        ["状态", "当前提供商没有返回可用额度快照"],
      ], "unavailable");
      if (code !== 0) return section(account, "hermes usage --json", [], "failed");
      const result = object(JSON.parse(output));
      return section(account, "hermes usage --json", hermesAccounting(result),
        result.unavailable_reason ? "unavailable" : undefined);
    }).catch(error => {
      if (error instanceof ToolFailure) throw error;
      return section(account, "hermes usage --json", [], "failed");
    }),
    stdout({ command: launcher, args: [...profile, "gateway", "status"] }, workspace, probeEnv).then(({ code, output }) => {
      if (code !== 0) return section(gateway, "hermes gateway status", [], "failed");
      const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n");
      if (lines.some(line => /^✗ Gateway is not running\s*$/.test(line))) {
        return section(gateway, "hermes gateway status", [["运行状态", "已停止"]]);
      }
      if (lines.some(line => /^✓ Gateway is supervised by (launchd|systemd)(?: \(PID \d+\))?\s*$/.test(line) ||
          /^✓ Gateway is running \(supervised by (launchd|systemd|s6)\)\s*$/.test(line))) {
        return section(gateway, "hermes gateway status", [["运行状态", "由系统监督运行"]]);
      }
      if (lines.some(line => /^✓ Gateway is running via the default-profile multiplexer\s*$/.test(line))) {
        return section(gateway, "hermes gateway status", [["运行状态", "由默认配置档的 Gateway 接入"]]);
      }
      if (lines.some(line => /^✓ Gateway is running \(PID: \d+(?:, \d+)*\)\s*$/.test(line))) {
        return section(gateway, "hermes gateway status", [["运行状态", "手动运行"]]);
      }
      return section(gateway, "hermes gateway status", [], "unavailable");
    }).catch(error => {
      if (error instanceof ToolFailure) throw error;
      return section(gateway, "hermes gateway status", [], "failed");
    }),
  ]);
  workspace.check();
  const sections = reads.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  return workspace.kind === "system" ? sections : [...sections, hermesHistory(database, workspace)];
}

function deepseekStatus(tool: Tool, cwd: string, env: NodeJS.ProcessEnv) {
  const command = executable(tool.command, env, cwd);
  const release = command && packageVersion(command, "@deepseek-ai/dsh");
  const profileIndex = tool.args.indexOf("--profile");
  const profile = profileIndex < 0 ? tool.args.find(arg => arg.startsWith("--profile="))?.slice(10)
    : tool.args[profileIndex + 1];
  return [
    section("DeepSeek Harness 版本", "工作机已安装的 Harness 包", [["版本", release || undefined], ["配置档", name(profile)]],
      release ? undefined : "unavailable"),
    section("DeepSeek Harness 账户钱包", "Harness Host 账户服务", [
      ["状态", "当前 ACP 配置未提供同账户的钱包查询入口"],
    ], "unsupported"),
    section("DeepSeek API 账户余额", "DeepSeek 官方 API Key 余额接口", [
      ["状态", "独立于 Harness 账户钱包，当前工具入口未关联此计量账户"],
    ], "unsupported"),
    section("DeepSeek Harness 历史费用", "Harness 原生记录及提供商账单", [], "unsupported"),
  ];
}

export async function readProviderStatus(tool: Tool, workspace: ToolWorkspace): Promise<StatusSection[]> {
  requireWorkspace(workspace, "any");
  const env = toolEnvironment(tool);
  let result: StatusSection[];
  switch (tool.id) {
    case "codex": result = await codexStatus(tool, workspace, env); break;
    case "hermes": result = await hermesStatus(tool, workspace, env); break;
    case "deepseek": result = deepseekStatus(tool, workspace.cwd, env); break;
    default: result = [section("工具原生状态", "当前工具适配器", [], "unsupported")];
  }
  workspace.check();
  return result;
}
