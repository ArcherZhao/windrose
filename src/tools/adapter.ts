import { execFile, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { client, methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type AgentCapabilities, type ContentBlock } from "@agentclientprotocol/sdk";
import { hermesPageSize, hermesSessionDatabase, readHermesSessions, readRecentHermesSessionDirectories } from "./hermes-sessions.ts";
import {
  optionFromSelector, sessionOptionLabels, settingsCatalog, sessionSelector,
  type DispatchSettings, type Selector, type SessionSetup, type SettingsOption,
} from "./session-settings.ts";
import {
  observePromptUsage, observeSessionSettings, observeToolUpdate, type LiveToolTelemetry, type ToolTelemetry,
} from "./telemetry.ts";
import { createDeliveryEvidence, type DeliveryEvidence, type DiffCandidates } from "./delivery-evidence.ts";
import { trackToolActivity, type ToolActivity } from "./tool-activity.ts";
import { withProbeStorage } from "./tool-settings-probe.ts";
import { directoryIdentity, identifyProjectDirectory, isDirectDirectoryCaseVariant } from "./working-directory.ts";
import { decodeSessionCursor, encodeSessionCursor, nativeSessionCursorLimit } from "./session-list-cursor.ts";
import { isSupportedCodex, readCommandApproval, type ApprovalDecision, type ToolApproval } from "./approval.ts";

export interface ToolCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function toolLaunchIdentity(tool: ToolCommand & { id: string }, environment: NodeJS.ProcessEnv = process.env) {
  const homeVariables = ["HOME", "CODEX_HOME", "HERMES_HOME", "HERMES_DATA_DIR_SUFFIX", "DSH_HOME",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];
  return [tool.id, tool.command, tool.args, Object.entries(tool.env ?? {}).sort(),
    homeVariables.map(key => tool.env?.[key] ?? environment[key])] as const;
}

interface ProcessOptions {
  cwd: string;
  timeoutMs: number;
  onSpawn?(pid: number): void;
}

export type ToolStage = "starting" | "creating_session" | "resuming_session" | "running" | "finishing";
export type ToolFailureStage = ToolStage | "configuring_session";
export type { ToolActivity } from "./tool-activity.ts";

type SessionOptions = ProcessOptions & { previousCwd?: string };

export type ResumeFailureDiagnostic = {
  method: "session/list" | "session/resume" | "session/load" | "session/fork" | null;
  lookupScope: "project" | "previous_project" | "global" | null;
  directedLookupTimedOut: boolean;
  globalLookupTimedOut: boolean;
  elapsedMs: number;
  methodElapsedMs: number | null;
  kind: "resume_unsupported" | "lookup_unsupported" | "lookup_limit" | "session_not_listed" |
    "session_mismatch" | "lookup_invalid" | "authentication_required" | "interaction_required" |
    "resume_timeout" | "thread_active_writer" | "request_rejected" | "connection_closed" |
    "process_exited" | "unexpected_error";
  rpcCode: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

type ResumeProgress = Pick<ResumeFailureDiagnostic,
  "method" | "lookupScope" | "directedLookupTimedOut" | "globalLookupTimedOut"> & {
  startedAt: number;
  methodStartedAt?: number;
};

export interface ToolOptions extends SessionOptions {
  prompt: string;
  unlimitedExecution?: boolean;
  signal?: AbortSignal;
  gracefulStopSignal?: AbortSignal;
  image?: { mimeType: "image/png" | "image/jpeg"; data: Uint8Array };
  resume?: { sessionId: string; requireListed: boolean; previouslyDelivered?: boolean };
  fork?: { onRequest(): void; onCreated(sessionId: string): void };
  settings?: DispatchSettings;
  collectDiffs?: boolean;
  onSession?(sessionId: string): void;
  onReady?(): void;
  onPromptAttempt?(): void;
  onPromptTerminal?(stopReason: string): void;
  onApproval?(approval: ToolApproval, signal: AbortSignal): Promise<ApprovalDecision>;
  onStage?(stage: ToolStage): void;
  onVisibleText?(text: string, messageId?: string | null): void;
  onActivity?(activity: ToolActivity): void;
  onActivitiesTruncated?(): void;
  onTelemetry?(telemetry: ToolTelemetry): void;
  onLiveTelemetry?(telemetry: LiveToolTelemetry): void;
  onResumeFailure?(diagnostic: ResumeFailureDiagnostic): void;
}

type Agent = ReturnType<ReturnType<typeof client>["connect"]>["agent"];

type Execution = {
  phase: string;
  finishing: boolean;
  needsInteraction: boolean;
  promptAttempted: boolean;
  turnEnded: boolean;
  resumeProgress?: ResumeProgress;
  beginPrompt(sessionId: string): void;
  endPrompt(stopReason: string): void;
  cancelSent?: true;
  agentName?: string;
  agentVersion?: string;
  authMethods?: number;
  hermesDatabase?: string;
  unconfirmedLegacyModel?: boolean;
  confirmedHermesReasoning?: string;
};

const failureStageByPhase: Partial<Record<string, ToolFailureStage>> = {
  "初始化": "starting",
  "创建会话": "creating_session",
  "恢复会话": "resuming_session",
  "设置模型": "configuring_session",
  "设置推理强度": "configuring_session",
  "设置会话选项": "configuring_session",
  "执行": "running",
  "收尾": "finishing",
};

export class UnconfirmedExitError extends Error {
  readonly mayStillBeRunning = true;
  readonly requiresCheck = true;
  readonly stage = "finishing";
}

class ToolFailure extends Error {
  readonly requiresCheck: boolean;
  readonly stage?: ToolFailureStage;

  constructor(message: string, requiresCheck = false, stage?: ToolFailureStage) {
    super(message);
    this.requiresCheck = requiresCheck;
    this.stage = stage;
  }
}

export class ToolAbortError extends ToolFailure {}

function resumeFailureKind(error: unknown, authentication: boolean, needsInteraction: boolean,
  exitCode: number | null, signal: NodeJS.Signals | null): ResumeFailureDiagnostic["kind"] {
  if (needsInteraction) return "interaction_required";
  if (authentication) return "authentication_required";
  if (error instanceof ToolFailure) {
    switch (error.message) {
      case "工具不支持恢复会话": return "resume_unsupported";
      case "工具不支持验证所选会话": return "lookup_unsupported";
      case "会话验证超出查找限制": return "lookup_limit";
      case "会话不在当前项目的会话列表中": return "session_not_listed";
      case "工具恢复了不同的会话": return "session_mismatch";
      case "工具返回了重复的会话分页":
      case "工具返回的会话游标超出长度限制": return "lookup_invalid";
      case "工具恢复会话超时": return "resume_timeout";
    }
  }
  if (error instanceof RequestError) {
    if (error.code === -32600 && error.data && typeof error.data === "object" &&
        "reason" in error.data && error.data.reason === "thread_active_writer") return "thread_active_writer";
    return "request_rejected";
  }
  if (error instanceof Error && error.message === "ACP connection closed") return "connection_closed";
  if (exitCode !== null || signal) return "process_exited";
  return "unexpected_error";
}

const execFileAsync = promisify(execFile);

async function detachedDescendants(pid: number): Promise<number[]> {
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    timeout: 1_000,
    maxBuffer: 1024 * 1024,
  });
  const descendants = new Map<number, { pid: number; group: number }[]>();
  const knownRelated = new Set([pid]);
  for (const line of stdout.trim().split("\n")) {
    const [child, parent, group] = line.trim().split(/\s+/).map(Number);
    if (!child || !group) continue;
    if (group === pid) knownRelated.add(child);
    const siblings = descendants.get(parent) ?? [];
    siblings.push({ pid: child, group });
    descendants.set(parent, siblings);
  }

  const escaped: number[] = [];
  for (const related of knownRelated) {
    for (const child of descendants.get(related) ?? []) {
      if (knownRelated.has(child.pid)) continue;
      knownRelated.add(child.pid);
      if (child.group !== pid) escaped.push(child.pid);
    }
  }
  return escaped;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}

function groupExists(pid: number): boolean {
  return processExists(-pid);
}

async function stopGroup(pid: number | undefined): Promise<void> {
  if (pid === undefined) return;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!groupExists(pid)) return;
    try {
      process.kill(-pid, signal);
    } catch {
      if (!groupExists(pid)) return;
    }
    for (let check = 0; check < 10; check++) {
      await delay(50);
      if (!groupExists(pid)) return;
    }
  }
  throw new UnconfirmedExitError("无法确认工具进程组已经停止");
}

async function withAgent<T>(tool: ToolCommand, options: ProcessOptions & Pick<ToolOptions,
  "unlimitedExecution" | "signal" | "gracefulStopSignal" | "onResumeFailure" | "onPromptAttempt" | "onPromptTerminal" | "onApproval">, operation: (
  agent: Agent, capabilities: AgentCapabilities, execution: Execution,
) => Promise<T>): Promise<T> {
  const { signal, gracefulStopSignal, unlimitedExecution } = options;
  if (signal?.aborted || gracefulStopSignal?.aborted) throw new ToolAbortError("工具执行已中止");
  const environment = { ...process.env, ...tool.env };
  delete environment.WINDROSE_PROXY_SECRET;
  delete environment.TESSERA_PROXY_SECRET;
  const processHandle = spawn(tool.command, tool.args, {
    cwd: options.cwd,
    env: environment,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });

  const childError = new Promise<never>((_, reject) => {
    processHandle.once("error", (error: NodeJS.ErrnoException) => {
      const code = error.code && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "unknown";
      reject(new ToolFailure(`工具启动失败（${code}）`));
    });
  });

  let connection: ReturnType<ReturnType<typeof client>["connect"]> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let promptSessionId: string | undefined;
  let waitingApproval = false;
  const approvalLifetime = new AbortController();
  const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
  const execution: Execution = {
    phase: "初始化", finishing: false, needsInteraction: false, promptAttempted: false, turnEnded: false,
    beginPrompt(sessionId) {
      if (signal?.aborted || gracefulStopSignal?.aborted) throw new ToolAbortError("工具执行已中止");
      options.onPromptAttempt?.();
      this.promptAttempted = true;
      promptSessionId = sessionId;
      if (unlimitedExecution) clearTimeout(timer);
    },
    endPrompt(stopReason) {
      this.turnEnded = true;
      approvalLifetime.abort();
      options.onPromptTerminal?.(stopReason);
      if (unlimitedExecution && !this.finishing) {
        this.phase = "收尾";
        armDeadline();
      }
    },
  };
  const childExit = new Promise<void>(resolve => processHandle.once("exit", () => resolve()));
  if (unlimitedExecution) {
    // A descendant may inherit stdout and keep the transport open after the adapter exits.
    void childExit.then(async () => {
      await delay(50, undefined, { ref: false });
      if (!execution.finishing) rejectDeadline(new Error("工具进程已退出"));
    });
  }
  const { promise: stopped, reject: rejectStopped } = Promise.withResolvers<never>();
  using abortListener = signal
    ? addAbortListener(signal, () => rejectStopped(new ToolAbortError("工具执行已中止")))
    : undefined;
  using stopListener = gracefulStopSignal ? addAbortListener(gracefulStopSignal, () => {
    approvalLifetime.abort();
    if (execution.turnEnded || execution.finishing) return;
    if (!connection || !promptSessionId || !isSupportedCodex(execution.agentName, execution.agentVersion)) {
      rejectStopped(new ToolAbortError("工具执行已中止"));
      return;
    }
    execution.cancelSent = true;
    clearTimeout(timer);
    timer = setTimeout(() => rejectStopped(new ToolAbortError("工具取消等待超时")), 5_000);
    void connection.agent.notify(methods.agent.session.cancel, { sessionId: promptSessionId }).catch(() => {
      rejectStopped(new ToolAbortError("无法通知工具取消"));
    });
  }) : undefined;

  function armDeadline() {
    clearTimeout(timer);
    timer = setTimeout(() => rejectDeadline(new ToolFailure(
      execution.needsInteraction ? "工具需要人工处理" :
        execution.phase === "执行" ? "工具执行超时" : `工具${execution.phase}超时`,
    )), options.timeoutMs);
  }
  function requireInteraction() {
    if (!execution.needsInteraction && unlimitedExecution &&
        execution.promptAttempted && !execution.turnEnded && !execution.finishing) armDeadline();
    execution.needsInteraction = true;
  }

  const cancelledApproval = { outcome: { outcome: "cancelled" } } as const;
  const app = client({ name: "windrose" })
    .onRequest(methods.client.session.requestPermission, (raw: unknown) => raw, async context => {
      if (approvalLifetime.signal.aborted || signal?.aborted || waitingApproval || context.signal.aborted) {
        return cancelledApproval;
      }
      const approval = options.onApproval && promptSessionId &&
        isSupportedCodex(execution.agentName, execution.agentVersion)
        ? readCommandApproval(context.params, promptSessionId) : undefined;
      if (!approval || !options.onApproval) {
        requireInteraction();
        return cancelledApproval;
      }
      waitingApproval = true;
      if (unlimitedExecution && !execution.needsInteraction) clearTimeout(timer);
      try {
        const pending = AbortSignal.any([context.signal, approvalLifetime.signal]);
        const decision = await options.onApproval(approval, pending);
        if (pending.aborted || signal?.aborted) return cancelledApproval;
        if (decision === "allow") return { outcome: { outcome: "selected", optionId: "allow_once" } };
        if (unlimitedExecution) armDeadline();
        return cancelledApproval;
      } finally {
        waitingApproval = false;
      }
    })
    .onRequest(methods.client.elicitation.create, () => {
      requireInteraction();
      return { action: "decline" };
    });

  armDeadline();

  const execute = async () => {
    if (processHandle.pid !== undefined) options.onSpawn?.(processHandle.pid);
    connection = app.connect(ndJsonStream(
      Writable.toWeb(processHandle.stdin),
      Readable.toWeb(processHandle.stdout),
    ));
    const { agent } = connection;
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "windrose", version: "0.1.0" },
      clientCapabilities: {},
    });
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (initialized.protocolVersion !== PROTOCOL_VERSION) {
      throw new ToolFailure(`不支持工具返回的 ACP 版本 ${initialized.protocolVersion}`);
    }
    execution.agentName = initialized.agentInfo?.name;
    execution.agentVersion = initialized.agentInfo?.version;
    execution.authMethods = initialized.authMethods?.length ?? 0;
    if (execution.agentName === "hermes-agent") {
      execution.hermesDatabase = hermesSessionDatabase(environment, tool.args);
    }
    return operation(agent, initialized.agentCapabilities ?? {}, execution);
  };

  try {
    return await Promise.race([execute(), childError, deadline, stopped]);
  } catch (error) {
    const requiresCheck = execution.promptAttempted && !execution.turnEnded;
    const stage = failureStageByPhase[execution.phase];
    if (error instanceof ToolAbortError) throw new ToolAbortError(error.message, requiresCheck, stage);
    const { needsInteraction, resumeProgress } = execution;
    const resumeFailure = stage === "resuming_session" && resumeProgress && options.onResumeFailure
      ? { ...resumeProgress, failureTime: performance.now() } : undefined;
    // A closed transport can be observed just before the process exit event.
    if (!needsInteraction && !(error instanceof ToolFailure)) await Promise.race([childExit, delay(50)]);
    const exitCode = processHandle.exitCode;
    const signal = processHandle.signalCode;
    const authentication = error instanceof Error &&
      /authentication required|not authenticated|unauthenticated|no API key for provider/i.test(error.message);
    if (resumeFailure && options.onResumeFailure) {
      const { startedAt, methodStartedAt, failureTime, ...progress } = resumeFailure;
      try {
        options.onResumeFailure({
          ...progress,
          elapsedMs: Math.round(failureTime - startedAt),
          methodElapsedMs: methodStartedAt === undefined ? null : Math.round(failureTime - methodStartedAt),
          kind: resumeFailureKind(error, authentication, needsInteraction, exitCode, signal),
          rpcCode: error instanceof RequestError && Number.isSafeInteger(error.code) ? error.code : null,
          exitCode,
          signal,
        });
      } catch {
        // Diagnostics must not prevent cleanup or change the dispatch result.
      }
    }
    if (needsInteraction) throw new ToolFailure("工具需要人工处理", requiresCheck, stage);
    if (error instanceof ToolFailure) throw new ToolFailure(error.message, requiresCheck, stage);
    const reason = exitCode !== null ? `退出码 ${exitCode}` : signal ? `信号 ${signal}` : "ACP 通信失败";
    throw new ToolFailure(`工具${execution.phase}失败（${authentication ? "需要身份认证" : reason}）`, requiresCheck, stage);
  } finally {
    execution.finishing = true;
    approvalLifetime.abort();
    clearTimeout(timer);
    let escaped: number[] = [];
    let inspectionFailed = false;
    if (processHandle.pid !== undefined && groupExists(processHandle.pid)) {
      try {
        escaped = await detachedDescendants(processHandle.pid);
      } catch {
        inspectionFailed = true;
      }
    }
    connection?.close();
    processHandle.stdin.destroy();
    processHandle.stdout.destroy();
    await stopGroup(processHandle.pid);
    if (inspectionFailed) throw new UnconfirmedExitError("无法核对工具的后代进程");
    // An adapter may start a helper in another process group that exits when its parent closes.
    for (let check = 0; escaped.length && check < 10; check++) {
      escaped = escaped.filter(processExists);
      if (escaped.length) await delay(50);
    }
    escaped = escaped.filter(processExists);
    if (escaped.length) {
      throw new UnconfirmedExitError(`发现工具的脱组子进程 PID ${escaped.slice(0, 10).join("、")}${escaped.length > 10 ? " 等" : ""}，请核对是否已停止`);
    }
  }
}

function sessionIdIsValid(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && sessionId.trim().length > 0 && sessionId.length <= 1024;
}

export function activePreviousCwd(cwd: string, previousCwd: string | undefined) {
  if (!previousCwd || !isAbsolute(previousCwd) || previousCwd === cwd) return;
  try {
    if (!lstatSync(previousCwd, { throwIfNoEntry: false })) return previousCwd;
    const current = directoryIdentity(cwd);
    if (current && directoryIdentity(previousCwd) === current) return previousCwd;
  } catch {
    // An inaccessible or dangling path does not establish project ownership.
  }
}

function sessionDirectoryMatcher(cwd: string, previousCwd?: string, previouslyDelivered = false) {
  const canonical = realpathSync.native(cwd);
  const identity = directoryIdentity(canonical);
  const activePrevious = activePreviousCwd(cwd, previousCwd);
  const checked = new Map<string, boolean>();
  return (directory: unknown) => {
    if (typeof directory !== "string" || !isAbsolute(directory)) return false;
    if (directory === canonical || directory === activePrevious) return true;
    const cached = checked.get(directory);
    if (cached !== undefined) return cached;
    const matches = !!identity && (isDirectDirectoryCaseVariant(directory, canonical, identity) ||
      (previouslyDelivered && resolve(directory) === directory && directoryIdentity(directory) === identity));
    if (checked.size < 512) checked.set(directory, matches);
    return matches;
  };
}

function scopedSessions(sessions: {
  sessionId: string; cwd: string; title?: string | null; updatedAt?: string | null;
}[], matchesDirectory: ReturnType<typeof sessionDirectoryMatcher>) {
  return sessions.filter(session => sessionIdIsValid(session.sessionId) && matchesDirectory(session.cwd))
    .map(({ sessionId, title, updatedAt }) => ({
      sessionId,
      title: typeof title === "string" ? title.slice(0, 512) : undefined,
      updatedAt: typeof updatedAt === "string" ? updatedAt.slice(0, 100) : undefined,
    }));
}

async function sessionPage(agent: Agent, cwd: string, previousCwd: string | undefined, cursor?: string,
  mode: "all" | "native-cwd" | "aliases" = "all", previouslyDelivered = false,
  request?: { signal: AbortSignal; listCwd?: string }) {
  const { sessions, nextCursor } = await agent.request(methods.agent.session.list, {
    ...(cursor ? { cursor } : {}), ...(mode === "native-cwd" ? { cwd: request?.listCwd ?? cwd } : {}),
  }, request ? { cancellationSignal: request.signal, stopWaitingOnCancel: true } : undefined);
  const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd, previouslyDelivered);
  return {
    sessions: scopedSessions(sessions, directory => (mode !== "aliases" || directory !== cwd) && matchesDirectory(directory)),
    nextCursor: nextCursor || undefined,
  };
}

const startAliasPages = encodeSessionCursor({ stage: "aliases" });

function validateNativeSessionCursor(nextCursor?: string) {
  if (nextCursor && nextCursor.length > nativeSessionCursorLimit) {
    throw new ToolFailure("工具返回的会话游标超出长度限制");
  }
  return nextCursor;
}

async function aliasSessionPage(agent: Agent, cwd: string, cursor?: string) {
  const page = await sessionPage(agent, cwd, undefined, cursor, "aliases");
  const token = validateNativeSessionCursor(page.nextCursor);
  return { ...page, nextCursor: token ? encodeSessionCursor({ stage: "aliases", token }) : undefined };
}

export function discoverToolDirectories(tool: ToolCommand, options: ProcessOptions) {
  const pagingDeadline = performance.now() + options.timeoutMs - 250;
  return withAgent(tool, options, async (agent, capabilities, execution) => {
    execution.phase = "发现项目目录";
    if (!capabilities.sessionCapabilities?.list) return { supported: false } as const;

    const directories = new Map<string, { cwd: string }>();
    const inspected = new Set<string>();
    const pageLimit = 4;
    const sessionLimit = 200;
    const directoryLimit = 100;
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let remaining = sessionLimit;
    let truncated = false;
    function add(rows: { sessionId?: unknown; cwd?: unknown }[]) {
      for (const row of rows) {
        if (!sessionIdIsValid(row.sessionId) || typeof row.cwd !== "string" || inspected.has(row.cwd)) continue;
        inspected.add(row.cwd);
        const directory = identifyProjectDirectory(row.cwd);
        if (directory && !directories.has(directory.identity)) {
          directories.set(directory.identity, { cwd: directory.cwd });
        }
      }
    }

    for (let page = 0; page < pageLimit; page++) {
      const pagingBudget = Math.floor(pagingDeadline - performance.now());
      if (cursor && pagingBudget <= 0) {
        truncated = true;
        break;
      }
      // Leave room before the total deadline so a slow later page cannot discard earlier results.
      const signal = cursor ? AbortSignal.timeout(pagingBudget) : undefined;
      const result = await agent.request(methods.agent.session.list, cursor ? { cursor } : {},
        signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined).catch(error => {
        if (signal?.aborted) return null;
        throw error;
      });
      if (execution.finishing) throw new ToolFailure("工具发现项目目录超时");
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
      if (!result) {
        truncated = true;
        break;
      }
      const { sessions, nextCursor } = result;
      add(sessions.slice(0, remaining));
      truncated ||= sessions.length > remaining;
      remaining -= Math.min(sessions.length, remaining);
      if (!nextCursor) break;
      if (!remaining || page + 1 === pageLimit || cursors.has(nextCursor) || nextCursor.length > nativeSessionCursorLimit) {
        truncated = true;
        break;
      }
      cursors.add(nextCursor);
      cursor = nextCursor;
    }

    if (execution.hermesDatabase && performance.now() < pagingDeadline) {
      const supplemental = readRecentHermesSessionDirectories(execution.hermesDatabase, sessionLimit + 1);
      truncated ||= supplemental.length > sessionLimit;
      add(supplemental.slice(0, sessionLimit));
    } else if (execution.hermesDatabase) {
      truncated = true;
    }
    return {
      supported: true as const,
      directories: [...directories.values()].slice(0, directoryLimit),
      truncated: truncated || directories.size > directoryLimit,
    };
  });
}

function hermesSessionPage(database: string, cwd: string, previousCwd: string | undefined, offset: number) {
  const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd);
  const rows = readHermesSessions(database, offset, matchesDirectory);
  return {
    sessions: scopedSessions(rows.slice(0, hermesPageSize), matchesDirectory),
    nextCursor: rows.length > hermesPageSize && Number.isSafeInteger(offset + hermesPageSize)
      ? encodeSessionCursor({ stage: "hermes", offset: offset + hermesPageSize }) : undefined,
  };
}

export function listToolSessions(tool: ToolCommand, options: SessionOptions & { cursor?: string }) {
  const cursor = options.cursor ? decodeSessionCursor(options.cursor) : undefined;
  if (options.cursor && !cursor) return Promise.reject(new ToolFailure("无效的会话分页，请重新打开会话列表"));
  return withAgent(tool, options, async (agent, capabilities, execution) => {
    execution.phase = "读取会话列表";
    if (!capabilities.sessionCapabilities?.resume && !capabilities.loadSession) {
      throw new ToolFailure("工具不支持恢复会话");
    }
    if (!capabilities.sessionCapabilities?.list) throw new ToolFailure("工具不支持列出会话");
    const cwd = realpathSync(options.cwd);
    const { previousCwd } = options;
    const searchAliases = cwd === options.cwd && !activePreviousCwd(cwd, previousCwd);
    if (cursor?.stage === "aliases") {
      if (!searchAliases) throw new ToolFailure("当前项目目录配置已变更，请重新打开会话列表");
      const page = await aliasSessionPage(agent, cwd, cursor.token);
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
      return page;
    }
    if (cursor?.stage === "hermes") {
      if (!execution.hermesDatabase) throw new ToolFailure("当前 Hermes 档案不可用，请重新打开会话列表");
      const page = hermesSessionPage(execution.hermesDatabase, cwd, previousCwd, cursor.offset);
      return { ...page, nextCursor: page.nextCursor ?? (searchAliases ? startAliasPages : undefined) };
    }
    const mode = searchAliases ? "native-cwd" : "all";
    if (cursor && cursor.mode !== mode) throw new ToolFailure("当前项目目录配置已变更，请重新打开会话列表");
    const page = await sessionPage(agent, cwd, previousCwd, cursor?.token, mode);
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    const token = validateNativeSessionCursor(page.nextCursor);
    if (token) return { ...page, nextCursor: encodeSessionCursor({ stage: "native", mode, token }) };
    if (execution.hermesDatabase) {
      const supplemental = hermesSessionPage(execution.hermesDatabase, cwd, previousCwd, 0);
      const listed = new Set(page.sessions.map(session => session.sessionId));
      page.sessions.push(...supplemental.sessions.filter(session => !listed.has(session.sessionId)));
      page.nextCursor = supplemental.nextCursor;
    }
    if (!searchAliases || page.nextCursor) return page;
    if (page.sessions.length || cursor) return { ...page, nextCursor: startAliasPages };
    const aliases = await aliasSessionPage(agent, cwd);
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    return aliases;
  });
}

async function resumeToolSession(agent: Agent, capabilities: AgentCapabilities, options: ToolOptions, execution: Execution) {
  const resume = options.resume!;
  const progress = execution.resumeProgress;
  const cwd = realpathSync(options.cwd);
  const { previousCwd } = options;
  const sessionCapabilities = capabilities.sessionCapabilities;
  if (options.fork && !sessionCapabilities?.fork) throw new ToolFailure("工具当前未声明支持复制会话历史");
  if (!sessionCapabilities?.resume && !capabilities.loadSession) throw new ToolFailure("工具不支持恢复会话");
  if (sessionCapabilities?.list) {
    // Some adapters accept or create missing IDs rather than rejecting the resume.
    async function findListedSession(signal: AbortSignal, pageLimit: number, listCwd?: string) {
      const cursors = new Set<string>();
      let cursor: string | undefined;
      function observeLookupTimeout() {
        if (!progress || !signal.aborted) return;
        if (listCwd) progress.directedLookupTimedOut = true;
        else progress.globalLookupTimedOut = true;
      }
      for (let index = 0; index < pageLimit && !signal.aborted; index++) {
        if (progress) {
          progress.method = "session/list";
          progress.lookupScope = listCwd === cwd ? "project" : listCwd ? "previous_project" : "global";
          progress.methodStartedAt = performance.now();
        }
        const page = await sessionPage(agent, cwd, previousCwd, cursor, listCwd ? "native-cwd" : "all",
          resume.previouslyDelivered, { signal, listCwd })
          .catch(error => {
            if (signal.aborted) {
              observeLookupTimeout();
              return;
            }
            // An adapter can reject a removed directory even if it still catalogs sessions from it.
            if (listCwd && listCwd !== cwd && error instanceof RequestError &&
                (error.code === -32002 || error.code === -32602)) return;
            throw error;
          });
        if (execution.finishing) throw new ToolFailure("工具启动已结束");
        if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
        if (!page) return;
        if (page.sessions.some(item => item.sessionId === resume.sessionId)) return true;
        cursor = validateNativeSessionCursor(page.nextCursor);
        if (!cursor) return false;
        if (cursors.has(cursor)) throw new ToolFailure("工具返回了重复的会话分页");
        cursors.add(cursor);
      }
      observeLookupTimeout();
    }
    // Verification holds the dispatch slot. The directed probes share one limit and the global fallback has its own.
    const directed = AbortSignal.timeout(1500);
    let listed = await findListedSession(directed, 16, cwd);
    const prior = activePreviousCwd(cwd, previousCwd);
    if (!listed && prior) listed = await findListedSession(directed, 4, prior);
    if (!listed) {
      const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd, resume.previouslyDelivered);
      const supplemental = readHermesSessions(execution.hermesDatabase, resume.sessionId, matchesDirectory);
      listed = scopedSessions(supplemental, matchesDirectory).length > 0;
    }
    if (!listed) {
      const found = await findListedSession(AbortSignal.timeout(1500), 8);
      if (found === undefined) throw new ToolFailure("会话验证超出查找限制");
      if (!found) throw new ToolFailure("会话不在当前项目的会话列表中");
    }
  } else if (resume.requireListed) {
    throw new ToolFailure("工具不支持验证所选会话");
  }
  if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
  const params = { sessionId: resume.sessionId, cwd, mcpServers: [] };
  if (options.fork) {
    if (execution.finishing || options.signal?.aborted) throw new ToolAbortError("工具执行已中止");
    if (progress) {
      progress.method = "session/fork";
      progress.methodStartedAt = performance.now();
    }
    options.fork.onRequest();
    // ACP v1 exposes this as an unstable method, so the stable binding does not validate its response.
    const response: unknown = await agent.request("session/fork", params);
    if (execution.finishing || options.signal?.aborted) throw new ToolAbortError("工具执行已中止");
    if (!response || typeof response !== "object" || !("sessionId" in response) ||
        !sessionIdIsValid(response.sessionId) || response.sessionId !== response.sessionId.trim() ||
        response.sessionId === resume.sessionId) {
      throw new ToolFailure("工具未确认创建独立的分叉会话");
    }
    options.fork.onCreated(response.sessionId);
    return response as SessionSetup;
  }
  if (progress) {
    progress.method = sessionCapabilities?.resume ? "session/resume" : "session/load";
    progress.methodStartedAt = performance.now();
  }
  const response = sessionCapabilities?.resume
    ? await agent.request(methods.agent.session.resume, params)
    : await agent.request(methods.agent.session.load, params);
  const provenance = execution.agentName === "hermes-agent"
    ? (response._meta?.hermes as { sessionProvenance?: { acpSessionId?: unknown } } | undefined)?.sessionProvenance
    : undefined;
  const reportedId = "sessionId" in response ? response.sessionId : provenance?.acpSessionId;
  if (reportedId !== undefined && reportedId !== resume.sessionId) {
    throw new ToolFailure("工具恢复了不同的会话");
  }
  return { ...response, sessionId: resume.sessionId };
}

async function setSessionOption(agent: Agent, setup: SessionSetup, selector: Selector, value: string) {
  if (selector.currentValue === value) return setup;
  const { configOptions } = await agent.request(methods.agent.session.setConfigOption, {
    sessionId: setup.sessionId, configId: selector.id, value,
  });
  if (configOptions?.find(option => option.id === selector.id)?.currentValue !== value) {
    throw new ToolFailure("工具未确认已应用选项");
  }
  return { ...setup, configOptions };
}

async function setSessionModel(agent: Agent, setup: SessionSetup, execution: Execution, modelId: string, beforeChange?: () => void) {
  const { model } = settingsCatalog(setup);
  if (!model?.choices.some(choice => choice.value === modelId)) throw new ToolFailure("所选模型在当前工具会话中不可用");
  const selector = sessionSelector(setup, "model");
  if (selector) {
    if (selector.currentValue !== modelId) beforeChange?.();
    return setSessionOption(agent, setup, selector, modelId);
  }
  if (model.currentValue !== modelId && setup.models) {
    beforeChange?.();
    await agent.request("session/set_model", { sessionId: setup.sessionId, modelId });
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (supportsHermesControls(execution)) {
      const reply = await hermesControl(agent, setup, "/model");
      const found = reply.match(/^Current model: ([^\r\n]+)(?:\r?\nProvider: ([^\r\n]+))?$/m);
      const actual = found?.[2] ? `${found[2].trim().toLowerCase()}:${found[1].trim()}` : found?.[1].trim();
      if (actual !== modelId) throw new ToolFailure("Hermes 未确认已应用所选模型");
    } else {
      // A legacy acknowledgement does not contain the applied model.
      execution.unconfirmedLegacyModel = true;
    }
    return { ...setup, models: { ...setup.models, currentModelId: modelId } };
  }
  return setup;
}

// Hermes 0.22.3 serves these commands locally. Avoid sending slash commands to other versions
// that may handle the same input as a model prompt.
const hermesEfforts = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function supportsHermesControls(execution: Execution) {
  return execution.agentName === "hermes-agent" && execution.agentVersion === "0.22.3";
}

function hermesModelLabel(modelId: string, name: string) {
  const separator = " · ";
  const boundary = name.indexOf(separator);
  if (boundary < 1) return name;
  const model = name.slice(boundary + separator.length);
  // Hermes uses a bare name for some entries and prefixes catalog names with the provider.
  return model && modelId.endsWith(`:${model}`) ? `${model}${separator}${name.slice(0, boundary)}` : name;
}

async function hermesControl(agent: Agent, setup: SessionSetup, command: string) {
  using control = agent.attachSession(setup);
  const [result, text] = await Promise.all([control.prompt(command), control.readText()]);
  if (result.stopReason !== "end_turn") throw new ToolFailure("Hermes 未正常响应会话配置");
  return text;
}

async function readHermesReasoning(agent: Agent, setup: SessionSetup): Promise<SettingsOption | null> {
  const status = await hermesControl(agent, setup, "/reasoning");
  const current = status.match(/\*\*Effort:\*\* `([a-z]+)(?: \(disabled\))?`/)?.[1];
  if (!current || !status.includes("/reasoning <none|minimal|low|medium|high|xhigh|max|ultra|")) return null;
  return { currentValue: current, choices: hermesEfforts.map(value => ({ value, label: value })) };
}

async function setSessionReasoning(agent: Agent, setup: SessionSetup, execution: Execution, value: string) {
  const selector = sessionSelector(setup, "thought_level");
  if (selector && settingsCatalog(setup).reasoning?.choices.some(choice => choice.value === value)) {
    return setSessionOption(agent, setup, selector, value);
  }
  if (!selector && supportsHermesControls(execution) && hermesEfforts.includes(value)) {
    const current = await readHermesReasoning(agent, setup);
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (current) {
      if (current.currentValue !== value) {
        const reply = await hermesControl(agent, setup, `/reasoning ${value}`);
        if (!reply.includes(`Reasoning effort set to \`${value}\` (session only`)) {
          throw new ToolFailure("Hermes 未确认已应用所选推理强度");
        }
      }
      execution.confirmedHermesReasoning = value;
      return setup;
    }
  }
  throw new ToolFailure("所选推理强度在当前会话模型中不可用");
}

export function readToolSettings(tool: ToolCommand, options: ProcessOptions & { modelId?: string }) {
  return withProbeStorage(tool, options.cwd, entry => withAgent(entry, options, async (agent, capabilities, execution) => {
    execution.phase = "读取模型选项";
    const initial = await agent.request(methods.agent.session.new, { cwd: options.cwd, mcpServers: [] });
    try {
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      const setup = options.modelId ? await setSessionModel(agent, initial, execution, options.modelId) : initial;
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      const catalog = settingsCatalog(setup);
      if (execution.agentName === "hermes-agent" && catalog.model && !sessionSelector(setup, "model")) {
        catalog.model.choices = catalog.model.choices.map(choice => ({
          ...choice, label: hermesModelLabel(choice.value, choice.label),
        }));
      }
      if (!catalog.reasoning && supportsHermesControls(execution)) {
        catalog.reasoning = await readHermesReasoning(agent, setup);
      }
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
      return catalog;
    } finally {
      if (!execution.finishing && capabilities.sessionCapabilities?.close) {
        await agent.request(methods.agent.session.close, { sessionId: initial.sessionId });
      }
    }
  }));
}

export function readToolHandshake(tool: ToolCommand, options: ProcessOptions) {
  return withAgent(tool, options, async (_agent, capabilities, execution) => ({
    agent: execution.agentName?.slice(0, 100),
    version: execution.agentVersion?.slice(0, 60),
    protocolVersion: PROTOCOL_VERSION,
    authMethods: execution.authMethods ?? 0,
    sessionList: Boolean(capabilities.sessionCapabilities?.list),
    sessionResume: Boolean(capabilities.sessionCapabilities?.resume || capabilities.loadSession),
    sessionClose: Boolean(capabilities.sessionCapabilities?.close),
    sessionFork: Boolean(capabilities.sessionCapabilities?.fork),
    imagePrompt: Boolean(capabilities.promptCapabilities?.image),
  }));
}

export type MessageBoundary = { id: string; start: number; end: number };

export function runTool(tool: ToolCommand, options: ToolOptions): Promise<{
  text: string; sessionId?: string; deliveryEvidence?: DeliveryEvidence; diffCandidates?: DiffCandidates;
  messageBoundaries?: MessageBoundary[];
}> {
  const telemetry: ToolTelemetry = {};
  let imageSettingsApplied = false;
  return withAgent(tool, options, async (agent, capabilities, execution) => {
    function observeSettings(current: SessionSetup, initial = false) {
      const previousModel = telemetry.sessionSettings?.modelId;
      const model = sessionSelector(current, "model")?.currentValue ??
        (execution.unconfirmedLegacyModel ? undefined : current.models?.currentModelId);
      const reasoning = sessionSelector(current, "thought_level")?.currentValue ?? execution.confirmedHermesReasoning;
      const speed = current.configOptions?.find(option => option.id === "fast-mode" && option.type === "select");
      observeSessionSettings(telemetry, model, reasoning, speed?.type === "select" ? speed.currentValue : undefined);
      const observedModel = telemetry.sessionSettings?.modelId;
      if ((!initial && observedModel !== previousModel) || (initial && options.resume && !observedModel)) {
        delete telemetry.context;
        telemetry.contextInvalidated = true;
      }
    }
    if (options.image && capabilities.promptCapabilities?.image !== true) {
      throw new ToolFailure("当前工具连接未声明支持图片输入，请移除截图或选择其他工具");
    }
    execution.phase = options.resume ? "恢复会话" : "创建会话";
    if (options.resume && options.onResumeFailure) {
      execution.resumeProgress = {
        method: null, lookupScope: null, directedLookupTimedOut: false, globalLookupTimedOut: false,
        startedAt: performance.now(),
      };
    }
    options.onStage?.(options.resume ? "resuming_session" : "creating_session");
    const cwd = realpathSync(options.cwd);
    let setup = options.resume
      ? await resumeToolSession(agent, capabilities, options, execution)
      : await agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    execution.resumeProgress = undefined;
    if (sessionIdIsValid(setup.sessionId)) options.onSession?.(setup.sessionId);
    observeSettings(setup, true);
    if (options.settings?.modelId) {
      execution.phase = "设置模型";
      setup = await setSessionModel(agent, setup, execution, options.settings.modelId, () => {
        // A failed response does not guarantee the native session kept its previous model.
        delete telemetry.sessionSettings;
        telemetry.contextInvalidated = true;
      });
      observeSettings(setup);
    }
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (options.settings?.reasoningEffort) {
      execution.phase = "设置推理强度";
      setup = await setSessionReasoning(agent, setup, execution, options.settings.reasoningEffort);
      observeSettings(setup);
    }
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    for (const [id, value] of Object.entries(options.settings?.sessionOptions ?? {})) {
      execution.phase = "设置会话选项";
      const selector = setup.configOptions?.find(option => option.id === id && option.type === "select");
      if (!Object.hasOwn(sessionOptionLabels, id) || selector?.type !== "select" ||
          !optionFromSelector(selector).choices.some(choice => choice.value === value)) {
        throw new ToolFailure("所选会话选项在当前工具中不可用");
      }
      setup = await setSessionOption(agent, setup, selector, value);
      observeSettings(setup);
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    }
    let prompt: string | ContentBlock[] = options.prompt;
    if (options.image) {
      const { data, mimeType } = options.image;
      prompt = [{ type: "text", text: options.prompt }, {
        type: "image",
        mimeType,
        data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
      }];
      imageSettingsApplied = Boolean(options.settings?.modelId || options.settings?.reasoningEffort
        || Object.keys(options.settings?.sessionOptions ?? {}).length);
    }
    // Attach after restoration and configuration so their output cannot enter this turn.
    using session = agent.attachSession(setup);
    const evidence = createDeliveryEvidence(cwd, execution.agentName, options.collectDiffs);
    const latestActivity = options.onActivity ? trackToolActivity(options.onActivitiesTruncated) : undefined;
    if (telemetry.sessionSettings || telemetry.contextInvalidated) {
      options.onLiveTelemetry?.({ sessionSettings: telemetry.sessionSettings, contextInvalidated: telemetry.contextInvalidated });
    }
    options.onReady?.();
    options.onStage?.("running");
    execution.phase = "执行";
    execution.beginPrompt(session.sessionId);
    const startedAt = performance.now();
    const boundaries: MessageBoundary[] = [];
    const seenIds = new Set<string>();
    let reliableBoundaries = true;
    const [result, text] = await Promise.all([
      session.prompt(prompt).then(result => {
        execution.endPrompt(result.stopReason);
        observePromptUsage(telemetry, result, execution.agentName);
        return result;
      }),
      (async () => {
        let output = "";
        for (;;) {
          const message = await session.nextUpdate();
          if (message.kind === "stop") return output;
          const { update } = message;
          const { context, contextInvalidated, sessionSettings } = telemetry;
          observeToolUpdate(telemetry, update, startedAt);
          if (update.sessionUpdate === "config_option_update") observeSettings({ ...setup, configOptions: update.configOptions });
          if (!execution.finishing && (context !== telemetry.context || contextInvalidated !== telemetry.contextInvalidated ||
              sessionSettings !== telemetry.sessionSettings)) {
            options.onLiveTelemetry?.({ context: telemetry.context, contextInvalidated: telemetry.contextInvalidated,
              sessionSettings: telemetry.sessionSettings });
          }
          evidence.observe(update);
          if (latestActivity && !execution.finishing) {
            const activity = latestActivity(update);
            if (activity) options.onActivity?.(activity);
          }
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            const messageId = typeof update.messageId === "string" && update.messageId.length > 0 &&
              update.messageId.length <= 128 ? update.messageId : undefined;
            const chunk = update.content.text;
            if (chunk && reliableBoundaries) {
              const id = messageId === undefined ? undefined : `acp:${messageId}`;
              const previous = boundaries.at(-1);
              if (!id || (previous?.id !== id && (seenIds.has(id) || seenIds.size === 128))) {
                reliableBoundaries = false;
              } else if (previous?.id === id) {
                previous.end += chunk.length;
              } else {
                seenIds.add(id);
                boundaries.push({ id, start: output.length, end: output.length + chunk.length });
              }
            }
            output += update.content.text;
            if (!execution.finishing) options.onVisibleText?.(chunk, messageId);
          }
        }
      })(),
    ]);
    if (!execution.finishing) {
      execution.phase = "收尾";
      options.onStage?.("finishing");
    }
    if (execution.cancelSent && result.stopReason === "cancelled") throw new ToolAbortError("工具执行已中止");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (result.stopReason !== "end_turn") throw new ToolFailure(`工具未正常交付（${result.stopReason}）`);
    if (!text.trim()) throw new ToolFailure("工具未返回可交付文字");
    const deliveryEvidence = evidence.finish();
    const diffCandidates = options.collectDiffs ? evidence.finishDiffCandidates() : undefined;
    const resultEvidence = deliveryEvidence.files.length || deliveryEvidence.tests.length || deliveryEvidence.truncated
      ? { deliveryEvidence } : {};
    const resultCandidates = diffCandidates ? { diffCandidates } : {};
    const messageBoundaries = reliableBoundaries && boundaries.length ? { messageBoundaries: boundaries } : {};
    if (sessionIdIsValid(session.sessionId) && (capabilities.sessionCapabilities?.resume || capabilities.loadSession)) {
      return { text, sessionId: session.sessionId, ...resultEvidence, ...resultCandidates, ...messageBoundaries };
    }
    return { text, ...resultEvidence, ...resultCandidates, ...messageBoundaries };
  }).catch(error => {
    if (imageSettingsApplied && error instanceof Error) {
      error.message += "。发送图片前已应用本次会话设置";
    }
    throw error;
  }).finally(() => {
    if (Object.keys(telemetry).length) options.onTelemetry?.(telemetry);
  });
}
