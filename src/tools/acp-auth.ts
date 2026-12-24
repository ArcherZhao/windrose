import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ToolAbortError, ToolFailure } from "./tool-failure.ts";
import { toolEnvironment } from "./tool-environment.ts";
import { spawnTool, type ToolWorkspace } from "./tool-workspace.ts";

export type AcpAuthExecutionMode = "local_agent" | "local_terminal_browser" | "manual_terminal";

export type AcpAuthMethod = {
  id: string;
  name: string;
  description?: string;
  kind: "agent" | "terminal";
  executionMode: AcpAuthExecutionMode;
  args?: string[];
  envConfigured?: boolean;
  commandHint?: string;
};

export type ToolAuthMethodPublic = Omit<AcpAuthMethod, "args">;

export type ToolAuthCapability = {
  supported: boolean;
  canLogout: boolean;
  methods: ToolAuthMethodPublic[];
};

export type ToolCommandRef = {
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
  privateEnvKeys?: readonly string[];
};

export const authClientCapabilities = {
  auth: { terminal: true },
  _meta: { "terminal-auth": true },
} as const;

const maxAuthMethods = 16;
const maxAuthArgs = 16;
const maxArgLength = 256;
const maxTerminalOutputBytes = 32 * 1024;
const controlChars = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string" || !value.isWellFormed()) return;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!trimmed || trimmed.length > maxLength) return;
  return trimmed;
}

export function isBlockedAuthAgent(agentName?: string, command?: string): boolean {
  const name = agentName?.trim() ?? "";
  if (/^hermes-agent$/i.test(name) || /deepseek|\bdsh\b/i.test(name)) return true;
  if (command) {
    const base = basename(command).toLowerCase();
    if (base === "dsh" || base === "hermes-acp") return true;
  }
  return false;
}

export function isCodexAgentName(agentName?: string): boolean {
  return agentName === "@agentclientprotocol/codex-acp" || agentName === "codex-acp";
}

export function isClaudeAgentName(agentName?: string): boolean {
  return agentName === "@agentclientprotocol/claude-agent-acp";
}

export function isAntigravityAgentName(agentName?: string): boolean {
  return Boolean(agentName && /antigravity/i.test(agentName));
}

export function validateAuthArgs(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || raw.length > maxAuthArgs) return;
  const args: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.isWellFormed() || item.length > maxArgLength || controlChars.test(item)) {
      return;
    }
    args.push(item);
  }
  return args;
}

export function posixQuoteArg(arg: string): string {
  if (!arg.length) return "''";
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

function logicalCommandName(command: string, agentName?: string): string {
  const normalized = command.replace(/\\/g, "/");
  const base = basename(normalized);
  if ((isClaudeAgentName(agentName) || base === "claude-agent-acp") &&
      normalized.includes("/adapters/claude/")) {
    return "pnpm --dir adapters/claude exec claude-agent-acp";
  }
  if ((isCodexAgentName(agentName) || base === "codex-acp") &&
      normalized.includes("/adapters/codex/")) {
    return "pnpm --dir adapters/codex exec codex-acp";
  }
  return base || command;
}

export function buildCommandHint(
  tool: Pick<ToolCommandRef, "command" | "args">,
  methodArgs: readonly string[],
  agentName?: string,
): string | undefined {
  const checkedMethodArgs = validateAuthArgs(methodArgs);
  if (!checkedMethodArgs || !checkedMethodArgs.length) return;
  const checkedToolArgs = validateAuthArgs(tool.args);
  if (!checkedToolArgs) return;
  const displayCommand = logicalCommandName(tool.command, agentName);
  if (!displayCommand || controlChars.test(displayCommand)) return;
  const safeToolArgs = checkedToolArgs.filter(arg => {
    // Strip adapter-only flags that claude-agent-acp itself strips under --cli.
    if (isClaudeAgentName(agentName) && checkedMethodArgs.includes("--cli") && arg === "--hide-claude-auth") {
      return false;
    }
    // Never leak absolute filesystem paths (standalone or flag=path) from configured tool args into hints.
    if (/(?:^|=)(\/|[A-Za-z]:\\)/.test(arg)) return false;
    return true;
  });
  const combined = [...safeToolArgs, ...checkedMethodArgs];
  return `${displayCommand} ${combined.map(posixQuoteArg).join(" ")}`;
}

export function hasDesktopBrowserEnvironment(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.NO_BROWSER || env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY || env.CLAUDE_CODE_REMOTE) {
    return false;
  }
  if (platform === "linux") {
    return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
  }
  return true;
}

export function checkEnvConfigured(
  agentName: string | undefined,
  methodId: string,
  env: NodeJS.ProcessEnv,
): boolean | undefined {
  if (isCodexAgentName(agentName) && methodId === "api-key") {
    return Boolean(env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());
  }
  if (isAntigravityAgentName(agentName) && methodId === "gemini-api-key") {
    return Boolean(env.GEMINI_API_KEY?.trim());
  }
  return undefined;
}

function isExactArgs(actual: readonly string[], expected: readonly string[]): boolean {
  return actual.length === expected.length && actual.every((item, index) => item === expected[index]);
}

function isClaudeBrowserTerminalMethod(
  agentName: string | undefined,
  id: string,
  args: readonly string[],
  toolArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): boolean {
  if (!isClaudeAgentName(agentName)) return false;
  if (!hasDesktopBrowserEnvironment(env, platform)) return false;
  if (!toolArgs.every(arg => arg === "--hide-claude-auth")) return false;
  return (id === "claude-ai-login" && isExactArgs(args, ["--cli", "auth", "login", "--claudeai"])) ||
    (id === "console-login" && isExactArgs(args, ["--cli", "auth", "login", "--console"]));
}

export function normalizeAuthMethods(
  rawMethods: unknown,
  context: {
    agentName?: string;
    tool: Pick<ToolCommandRef, "command" | "args">;
    env: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
): AcpAuthMethod[] {
  if (!Array.isArray(rawMethods) || isBlockedAuthAgent(context.agentName, context.tool.command)) {
    return [];
  }
  const platform = context.platform ?? process.platform;
  const seen = new Set<string>();
  const methods: AcpAuthMethod[] = [];

  for (const item of rawMethods) {
    if (methods.length >= maxAuthMethods) break;
    if (!isRecord(item)) continue;
    const rawId = typeof item.methodId === "string" ? item.methodId : typeof item.id === "string" ? item.id : undefined;
    const id = cleanText(rawId, 120);
    const name = cleanText(item.name, 120);
    if (!id || !name || seen.has(id)) continue;

    // Exclude gateway auth methods (Windrose does not advertise gateway auth).
    if (id === "gateway" || (isRecord(item._meta) && item._meta.gateway != null)) continue;

    const rawType = item.type;
    if (rawType !== undefined && rawType !== "agent" && rawType !== "terminal") continue;
    const kind: "agent" | "terminal" = rawType === "terminal" ? "terminal" : "agent";
    const description = cleanText(item.description, 240);

    seen.add(id);
    if (kind === "agent") {
      const envConfigured = checkEnvConfigured(context.agentName, id, context.env);
      methods.push({
        id,
        name,
        ...(description ? { description } : {}),
        kind,
        executionMode: "local_agent",
        ...(envConfigured !== undefined ? { envConfigured } : {}),
      });
      continue;
    }

    // Never trust _meta["terminal-auth"].command or agent-supplied method.env.
    const args = validateAuthArgs(item.args);
    const validArgs = args && args.length > 0 ? args : undefined;
    const executionMode: AcpAuthExecutionMode = validArgs && isClaudeBrowserTerminalMethod(
      context.agentName,
      id,
      validArgs,
      context.tool.args,
      context.env,
      platform,
    )
      ? "local_terminal_browser"
      : "manual_terminal";
    const commandHint = validArgs ? buildCommandHint(context.tool, validArgs, context.agentName) : undefined;
    methods.push({
      id,
      name,
      ...(description ? { description } : {}),
      kind,
      executionMode,
      ...(validArgs ? { args: validArgs } : {}),
      ...(commandHint ? { commandHint } : {}),
    });
  }

  return methods;
}

export function supportsLogout(options: {
  protocolVersion: 1 | 2;
  agentCapabilities: unknown;
  agentName?: string;
  command?: string;
  methods: readonly AcpAuthMethod[];
}): boolean {
  if (isBlockedAuthAgent(options.agentName, options.command)) return false;
  if (options.protocolVersion === 1) {
    const auth = isRecord(options.agentCapabilities) && isRecord(options.agentCapabilities.auth)
      ? options.agentCapabilities.auth
      : undefined;
    return auth?.logout != null;
  }
  return options.methods.length > 0;
}

export function toPublicAuthCapability(
  methods: readonly AcpAuthMethod[],
  canLogout: boolean,
): ToolAuthCapability {
  return {
    supported: methods.length > 0 || canLogout,
    canLogout,
    methods: methods.map(({ args: _args, ...rest }) => rest),
  };
}

function killGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Already exited.
  }
}

function groupAlive(pid: number | undefined) {
  if (!pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function runToolTerminalAuth(
  tool: ToolCommandRef,
  methodArgs: readonly string[],
  options: { workspace: ToolWorkspace; timeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const checkedArgs = validateAuthArgs(methodArgs);
  if (!checkedArgs || !checkedArgs.length) {
    throw new ToolFailure("无效的终端认证参数", false, "starting");
  }
  if (options.signal?.aborted) {
    throw new ToolAbortError("认证已取消", false, "starting");
  }

  const env = toolEnvironment(tool);
  // Started through the checked workspace entry, like every other tool process.
  const child = spawnTool(options.workspace, tool.command, [...tool.args, ...checkedArgs], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });

  let capturedBytes = 0;
  let lastErrorLine = "";
  const collect = (chunk: Buffer) => {
    if (capturedBytes >= maxTerminalOutputBytes) return;
    const remaining = maxTerminalOutputBytes - capturedBytes;
    const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
    capturedBytes += slice.byteLength;
    const lines = slice.toString("utf8").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const candidate = lines.at(-1);
    if (candidate && !/https?:|\b(?:sk-|gh[opsu]_|github_pat_|eyJ[A-Za-z0-9_-]{12})/i.test(candidate)) {
      lastErrorLine = candidate.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 180);
    }
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);

  let timedOut = false;
  let aborted = false;
  let timer: NodeJS.Timeout | undefined;

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
    child.once("error", error => resolve({ code: null, signal: null, error }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  // Escalate by the whole group, not the leader: a child that ignores SIGTERM can
  // outlive a leader that exits promptly.
  const stopChildGroup = async () => {
    if (!groupAlive(child.pid)) return;
    killGroup(child.pid, "SIGTERM");
    await Promise.race([exited, delay(200, undefined, { ref: false })]);
    await delay(50, undefined, { ref: false });
    if (groupAlive(child.pid)) killGroup(child.pid, "SIGKILL");
  };

  const onAbort = () => {
    aborted = true;
    void stopChildGroup();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(() => {
    timedOut = true;
    void stopChildGroup();
  }, options.timeoutMs);
  timer.unref?.();

  try {
    const result = await exited;
    // Allow a brief window to flush final stdout/stderr chunks without hanging on inherited FDs (e.g. launched browser).
    await Promise.race([
      new Promise<void>(resolve => child.once("close", () => resolve())),
      delay(50, undefined, { ref: false }),
    ]);
    if (aborted) throw new ToolAbortError("认证已取消", false, "running");
    if (timedOut) throw new ToolFailure("本机浏览器登录超时", false, "running");
    if (result.error) throw new ToolFailure(`无法启动本机登录命令：${result.error.message}`, false, "starting");
    if (result.code === 0) return;
    const detail = lastErrorLine ? `：${lastErrorLine}` : "";
    throw new ToolFailure(
      `本机登录未完成（${result.code !== null ? `退出码 ${result.code}` : `信号 ${result.signal ?? "未知"}`}）${detail}`,
      false,
      "running",
    );
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    await stopChildGroup();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}
