import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { methods, ndJsonStream, PROTOCOL_VERSION, RequestError, type AnyMessage, type ContentBlock,
  type InitializeResponse, type NewSessionRequest, type PromptResponse } from "@agentclientprotocol/sdk";
import type { AgentCapabilities } from "@agentclientprotocol/sdk/unstable";
import { guardAgent, handshakeObserver, type GuardedAgent as Agent } from "./acp-protocol.ts";
import { connectV2, isSupportedClaude, supportsNativeAppend, type NativeAppendResult } from "./acp-v2.ts";
import { memoryMcpApproval, memoryMcpServer, type MemoryMcp } from "../memory/mcp-mount.ts";
import { createV2Updates } from "./acp-v2-updates.ts";
import { connectV1 } from "./acp-v1.ts";
import { asRecord, SessionCursors, Subagents, type SessionForkPoint, type SubagentSnapshot, type SessionUpdateEvent } from "./session-observations.ts";
export type { SessionForkPoint, SubagentSnapshot, SessionUpdateEvent } from "./session-observations.ts";
export type SubagentHandle = { cancel(childKey: string, generation: number): Promise<boolean> };
export type ToolResult = {
  text: string; sessionId?: string; deliveryEvidence?: DeliveryEvidence; diffCandidates?: DiffCandidates;
  messageBoundaries?: MessageBoundary[]; cursor?: SessionCursorUpdate; forkPoints?: SessionForkPoint[];
};
import { projectInstruction } from "../instruction-parts.ts";
import { ProjectFileReferenceError, resolveProjectFileReferences, type FileReferenceInput } from "../project-file-references.ts";
import { codexSessionDatabase } from "./codex-sessions.ts";
import { hermesSessionDatabase } from "./hermes-sessions.ts";
import {
  authStatusSection, isAuthRequiredError, isQuotaExceededError, normalizeAuthStatus, normalizeQuotaStatus,
  quotaExceededResetsAt, quotaStatusSection, summarizeAcpAccount,
  type AcpAccountSummary, type AcpAuthStatus, type AcpQuotaStatus,
} from "./acp-status.ts";
import {
  authClientCapabilities, isCodexAgentName, normalizeAuthMethods, supportsLogout, toPublicAuthCapability,
  type AcpAuthMethod, type ToolAuthCapability,
} from "./acp-auth.ts";
import {
  buildInitialConfigOptions, hermesModeToPolicyValue, isAllowedCollaborationModeValue, isAllowedModeValue, normalizeSpeedOptionValue,
  optionFromSelector, sessionModeSelector, sessionOptionLabels, settingsCatalog, sessionSelector,
  type DispatchSettings, type InitialConfigOption, type Selector, type SessionSetup, type SettingsOption,
} from "./session-settings.ts";
import type { StatusSection } from "./status-providers.ts";
import {
  observePromptUsage, observeV2PromptUsage, observeSessionSettings, observeToolUpdate, type LiveToolTelemetry, type ToolTelemetry,
} from "./telemetry.ts";
import { createDeliveryEvidence, type DeliveryEvidence, type DiffCandidates } from "./delivery-evidence.ts";
import type { DispatchMark } from "./dispatch-timing.ts";
import { trackToolActivity, type ToolActivity } from "./tool-activity.ts";
import { withProbeStorage } from "./tool-settings-probe.ts";
import { discoverSessionDirectories, readSessionListPage, sessionIdIsValid, validateListedSession,
  type SessionLookupProgress } from "./session-discovery.ts";
import { decodeSessionCursor } from "./session-list-cursor.ts";
import { ToolAbortError, ToolFailure, type ToolFailureStage, type ToolStage } from "./tool-failure.ts";
import { requireWorkspace, spawnTool, type CheckSessionDirectories, type SessionWorkspaceBinding, type ToolWorkspace } from "./tool-workspace.ts";
import { processProbeEnvironment, toolEnvironment } from "./tool-environment.ts";
import { assessExecution, executionTokenVariable, managedProcesses, readManagedProcess, rootAndGroupAbsent, sameManagedProcess,
  stopCleanupBudgetMs, stopGraceMs, supportsManagedProcessIdentity, type ManagedProcess, type ManagedSnapshot } from "./managed-execution.ts";
import { createStopAttempt } from "./stop-attempt.ts";
import {
  isSupportedCodex, readPermissionApproval, resolveApprovalOutcome,
  type ApprovalResolution, type ApprovalPolicy, type ToolApproval,
} from "./approval.ts";
import {
  readFormElicitation, validateElicitationContent,
  type ElicitationDecision, type ToolElicitation,
} from "./elicitation.ts";

export interface ToolCommand {
  acpVersion?: 1 | 2 | "auto";
  command: string;
  args: string[];
  env?: Record<string, string>;
  privateEnvKeys?: readonly string[];
}

export function toolLaunchIdentity(tool: ToolCommand & { id: string }, environment: NodeJS.ProcessEnv = process.env) {
  const homeVariables = ["HOME", "CODEX_HOME", "HERMES_HOME", "HERMES_DATA_DIR_SUFFIX", "DSH_HOME",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];
  return [tool.id, tool.command, tool.args, Object.entries(tool.env ?? {}).sort(),
    homeVariables.map(key => tool.env?.[key] ?? environment[key])] as const;
}

interface ProcessOptions {
  toolId?: string;
  cwd: string;
  workspace: ToolWorkspace;
  timeoutMs: number;
  executionToken?: string;
  onSpawn?(pid: number, identity?: ManagedProcess): void;
  onObservedProcesses?(processes: readonly ManagedProcess[]): void | Promise<void>;
  /** Persists the stop intent of a timed-out execution before any cleanup signal. */
  onTimeout?(): void | Promise<void>;
}

export type { ToolFailureStage, ToolStage } from "./tool-failure.ts";
export { activePreviousCwd } from "./session-discovery.ts";
export type { ToolActivity } from "./tool-activity.ts";

type SessionOptions = ProcessOptions & { previousCwd?: string };
type AdditionalDirectories = { directories: readonly string[]; bindings?: SessionWorkspaceBinding["additional"]; assertCurrent: CheckSessionDirectories };
type SessionWorkspaceOptions = {
  /** Offers the read-only memory server to the session. Settings and session probes leave it out. */
  memoryMcp?: MemoryMcp;
  additionalDirectories?: readonly string[] | (() => Promise<AdditionalDirectories>);
  onSessionWorkspace?: (additionalDirectories: readonly string[], cwd: string) => void;
};

export type AvailableCommandSummary = {
  name: string;
  description: string;
  hint?: string;
};

export type SessionNoticeSummary = {
  severity: "info" | "warning" | "error";
  title: string;
  description?: string;
};

export type SessionCompactionSummary = {
  compactionId: string;
  status: string;
  summary?: string;
  error?: string;
};

export type ResumeFailureDiagnostic = Omit<SessionLookupProgress, "methodStartedAt"> & {
  elapsedMs: number;
  methodElapsedMs: number | null;
  kind: "resume_unsupported" | "lookup_unsupported" | "lookup_limit" | "lookup_timeout" | "session_not_listed" |
    "session_mismatch" | "lookup_invalid" | "authentication_required" | "quota_exceeded" |
    "interaction_required" | "resume_timeout" | "thread_active_writer" | "request_rejected" |
    "connection_closed" | "process_exited" | "unexpected_error";
  rpcCode: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

type ResumeProgress = SessionLookupProgress & { startedAt: number };
type PromptFileReferences = FileReferenceInput & { instructionSuffix: string };

export type SessionCursorUpdate = {
  cursorId: string;
  position: "before" | "after";
};

export type SteerResult =
  | { outcome: "injected" }
  | { outcome: "promptRequired"; reason?: string }
  | { outcome: "failed"; message?: string }
  | { outcome: "unknown"; message?: string };

export type ActiveTurnHandle = {
  sessionId: string;
  steeringSupported: boolean;
  codexParentNotification?: boolean;
  append?(prompt: string, key: string): Promise<NativeAppendResult>;
  steer(prompt: string, signal?: AbortSignal): Promise<SteerResult>;
};

export interface ToolOptions extends SessionOptions, SessionWorkspaceOptions {
  prompt: string;
  unlimitedExecution?: boolean;
  signal?: AbortSignal;
  gracefulStopSignal?: AbortSignal;
  image?: { mimeType: "image/png" | "image/jpeg"; data: Uint8Array };
  fileReferences?: PromptFileReferences;
  resume?: { sessionId: string; requireListed: boolean; previouslyDelivered?: boolean; cursorId?: string };
  fork?: { onRequest(): void; onCreated(sessionId: string): void };
  settings?: DispatchSettings;
  collectDiffs?: boolean;
  approvalPolicy?: ApprovalPolicy;
  onSession?(sessionId: string): void;
  onSessionRewound?(): void;
  onReady?(): void;
  assignmentId?: string;
  onProtocol?(version: 1 | 2): void;
  onConfirmedSessionMode?(mode: string | undefined): void;
  beforePromptWrite?(): void;
  onPromptAttempt?(cwd?: string, sessionId?: string): void;
  onPromptAccepted?(messageId: string): void;
  onPromptRejected?(code: number, message: string): void;
  onPromptState?(state: string): void;
  onMessageEdit?(kind: "text" | "thought", messageId: string, text: string, replace: boolean): void;
  onPromptSent?(settings?: ToolTelemetry["sessionSettings"]): void;
  onPromptTerminal?(stopReason: string): void;
  onApproval?(approval: ToolApproval, signal: AbortSignal, childKey?: string): Promise<ApprovalResolution>;
  isApprovalAvailable?(): boolean;
  onElicitation?(elicitation: ToolElicitation, signal: AbortSignal, childKey?: string): Promise<ElicitationDecision>;
  // Reported before the running stage, so clients know it by the time startup ends.
  onAppendSupported?(): void;
  onTurnHandle?(handle: ActiveTurnHandle | undefined): void;
  onAppendResolved?(key: string, attributed: boolean): void;
  onCursor?(cursor: SessionCursorUpdate): void;
  collectForkPoints?: boolean;
  onForkPoints?(points: SessionForkPoint[]): void;
  onHistoricalForkPoints?(sessionId: string, points: SessionForkPoint[], replace: boolean): void;
  onForkCursorRevoked?(sessionId: string, cursorId: string): void;
  onInvalidForkCursor?(): void;
  onSubagents?(children: SubagentSnapshot[]): void;
  /** A real change observed before the live preview or activity list is clipped. */
  onExecutionProgress?(): void;
  /** Called when the number of reported background work items changes. Requires onSubagents. */
  onBackgroundWork?(count: number): void;
  /** How long cleared background work must stay clear before the delivered turn finishes. Tests shorten it. */
  backgroundGraceMs?: number;
  onSubagentHandle?(handle: SubagentHandle | undefined): void;
  onParentDelivered?(result: ToolResult, telemetry?: ToolTelemetry): void | Promise<void>;
  onStage?(stage: ToolStage): void;
  onTiming?(mark: DispatchMark): void;
  onVisibleText?(text: string, messageId?: string | null): void;
  onThought?(text: string): void;
  onSessionInfo?(info: { title?: string }): void;
  onAvailableCommands?(commands: AvailableCommandSummary[]): void;
  onNotice?(notice: SessionNoticeSummary): void;
  onCompaction?(compaction: SessionCompactionSummary): void;
  onAuthStatusUpdate?(status: AcpAuthStatus): void;
  onQuotaStatusUpdate?(status: AcpQuotaStatus): void;
  onActivity?(activity: ToolActivity): void;
  onActivitiesTruncated?(): void;
  onTelemetry?(telemetry: ToolTelemetry): void;
  onLiveTelemetry?(telemetry: LiveToolTelemetry): void;
  onResumeFailure?(diagnostic: ResumeFailureDiagnostic): void;
}

type Execution = {
  protocolVersion: 1 | 2;
  cwd: string;
  workspace: ToolWorkspace;
  transportClosed?: Promise<unknown>;
  cancelChild?(sessionId: string): void;
  canSteer?: boolean;
  onCanSteer?: (enabled: boolean) => void;
  appendNative?(sessionId: string, prompt: string, key: string): Promise<NativeAppendResult>;
  rejected?: { code: number; message: string };
  phase: string;
  finishing: boolean;
  needsInteraction: boolean;
  approvalTimedOut?: boolean;
  promptAttempted: boolean;
  turnEnded: boolean;
  terminalSuccess?: boolean;
  timedOut?: true;
  preparationDeadlineAt?: number;
  resumeProgress?: ResumeProgress;
  beginPrompt(sessionId: string, cwd: string): void;
  endPrompt(stopReason: string): void;
  readerReady(): void;
  sessionReadSupported?: boolean;
  saveDelivered?(result: ToolResult, persistence: Promise<void>): void;
  subagents?: Subagents;
  cancelSent?: true;
  cancelConfirmed?: true;
  agentName?: string;
  agentVersion?: string;
  authMethods?: number;
  authMethodList?: AcpAuthMethod[];
  canLogout?: boolean;
  steeringSupported?: boolean;
  nativeAppendSupported?: boolean;
  hermesDatabase?: string;
  codexDatabase?: string;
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

const approvalTimeoutMessage = "工具审批超时（5 分钟内未收到决定），本次请求已取消";

export class UnconfirmedExitError extends Error {
  readonly mayStillBeRunning = true;
  readonly requiresCheck = true;
  readonly stage = "finishing";
  readonly descendantIdentities: readonly ManagedProcess[];
  /** A turn delivered before cleanup; only its background processes remain unconfirmed. */
  delivered?: unknown;

  constructor(message: string, descendantIdentities: readonly ManagedProcess[] = []) {
    super(message);
    this.descendantIdentities = descendantIdentities;
  }
}

export { ToolAbortError };

function resumeFailureKind(error: unknown, authentication: boolean, quotaExceeded: boolean, needsInteraction: boolean,
  exitCode: number | null, signal: NodeJS.Signals | null): ResumeFailureDiagnostic["kind"] {
  if (needsInteraction) return "interaction_required";
  if (quotaExceeded) return "quota_exceeded";
  if (authentication) return "authentication_required";
  if (error instanceof ToolFailure) {
    switch (error.message) {
      case "工具不支持恢复会话": return "resume_unsupported";
      case "工具不支持验证所选会话": return "lookup_unsupported";
      case "会话验证超出查找限制": return "lookup_limit";
      case "会话验证超时": return "lookup_timeout";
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
    timeout: stopCleanupBudgetMs,
    maxBuffer: 1024 * 1024,
    env: processProbeEnvironment(),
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

async function stopGroup(pid: number | undefined, ownsLeader: () => boolean): Promise<void> {
  if (pid === undefined) return;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!groupExists(pid)) return;
    if (!ownsLeader()) throw new UnconfirmedExitError("无法确认工具进程组归属");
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

async function cleanupManagedExecution(token: string | undefined, pid: number, root: ManagedProcess | undefined,
  close: () => void, stopRequested: boolean, onObservedProcesses?: ProcessOptions["onObservedProcesses"],
  allowDetachedHousekeeping = false) {
  const execution = { pid, executionToken: token ?? null, rootIdentity: root, observedProcesses: [] as readonly ManagedProcess[] };
  const deadline = performance.now() + stopCleanupBudgetMs;
  const attempt = createStopAttempt();
  let snapshot: ManagedSnapshot | undefined;
  let lastSnapshot: ManagedSnapshot | undefined;
  let assessment: ReturnType<typeof assessExecution> | undefined;
  let missing = false;

  async function scan(until: number) {
    const remaining = until - performance.now();
    snapshot = remaining > 0 ? await managedProcesses(token ? [token] : [], [execution],
      AbortSignal.timeout(Math.max(1, Math.floor(remaining))), until).catch(() => undefined) : undefined;
    assessment = undefined;
    if (snapshot) {
      lastSnapshot = snapshot;
      assessment = assessExecution(execution, snapshot);
      execution.observedProcesses = assessment.observedProcesses;
      if (assessment.observationsChanged && onObservedProcesses) {
        try { await onObservedProcesses(execution.observedProcesses); }
        catch {
          // Preserve this authoritative observation for the failure transaction. No
          // signal or successful-exit decision may follow an uncommitted observation.
          throw new UnconfirmedExitError("无法保存工具进程停止证据", execution.observedProcesses);
        }
      }
    }
    const absent = assessment?.presence === "absent" ||
      (allowDetachedHousekeeping && !stopRequested && rootAndGroupAbsent(execution, snapshot));
    const confirmed = absent && missing;
    missing = absent;
    return confirmed;
  }

  async function signalTargets() {
    let nextAt: number | undefined;
    const targets = assessment?.stopTargets ?? [...(root ? [root] : []), ...execution.observedProcesses];
    for (const process of targets) {
      if (performance.now() >= deadline) break;
      // Normal turns preserve the existing contract for detached helpers. An explicit
      // stop may also terminate known descendants that moved out of the original group.
      if (stopRequested || process.pid === pid || process.group === (root?.group ?? pid)) {
        const step = await attempt.advance(process, stopRequested || process.pid === pid ? undefined : (root?.group ?? pid));
        if (step.nextAt !== undefined) nextAt = Math.min(nextAt ?? step.nextAt, step.nextAt);
      }
    }
    return nextAt;
  }

  // Identify descendants before closing the transport. A stalled inventory gets only
  // a short slice of the budget; saved identities remain eligible for direct signals.
  try { await scan(Math.min(deadline, performance.now() + stopGraceMs)); }
  finally { close(); }
  // One slow or failed inventory is not evidence of a surviving process. Retry it once within
  // the budget. An explicit stop is settled by recovery instead, which keeps checking.
  let retried = false;
  while (performance.now() < deadline) {
    const nextAt = await signalTargets();
    const until = Math.min(deadline, nextAt ?? deadline);
    const remaining = Math.max(0, until - performance.now());
    await delay(!snapshot && nextAt !== undefined ? remaining : Math.min(50, remaining));
    // An expired per-process grace period takes precedence over a new inventory.
    if (performance.now() >= until) continue;
    if (await scan(until)) return;
    if (!snapshot && nextAt === undefined) {
      if (stopRequested || retried) break;
      retried = true;
    }
  }

  const known = execution.observedProcesses;
  const stillKnown = lastSnapshot && known.filter(process => {
    const current = lastSnapshot!.identities.get(process.pid);
    return current && sameManagedProcess(process, current);
  });
  const escaped = stillKnown?.filter(process => process.group !== (root?.group ?? pid)).map(process => process.pid) ?? [];
  throw new UnconfirmedExitError(escaped.length
    ? `未确认工具的脱组子进程已停止，PID ${escaped.slice(0, 10).join("、")}${escaped.length > 10 ? " 等" : ""}`
    : "无法确认工具或其后代进程已停止", known);
}

type AgentClientCapabilities = Record<string, unknown>;

type AgentOptions = ProcessOptions & Pick<ToolOptions,
  "unlimitedExecution" | "signal" | "gracefulStopSignal" | "onTiming" | "onResumeFailure" | "onPromptAttempt" | "onPromptSent" |
  "assignmentId" | "onProtocol" | "beforePromptWrite" | "onPromptAccepted" | "onPromptRejected" | "onPromptState" |
  "onPromptTerminal" | "onAppendResolved" | "onApproval" | "isApprovalAvailable" | "approvalPolicy" | "onElicitation" | "memoryMcp"> & {
  clientCapabilities?: AgentClientCapabilities;
  onAuthStatusUpdate?: (status: AcpAuthStatus) => void;
  onQuotaStatusUpdate?: (status: AcpQuotaStatus) => void;
  onSessionMetadataUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  onRawUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  consumeRawSessionUpdates?: boolean;
  onParentTerminalObserved?: () => void;
  subagents?: Subagents;
};
type Operation<T> = (agent: Agent, capabilities: AgentCapabilities, execution: Execution) => Promise<T>;
class RetryWithV1 extends Error {}

function processWorkspace(options: ProcessOptions, scope: "project" | "system" | "any" = "project") {
  const workspace = requireWorkspace(options.workspace, scope);
  if (options.cwd !== workspace.path && options.cwd !== workspace.cwd) {
    throw new ToolFailure("工具工作目录上下文与请求不一致");
  }
  return workspace;
}

async function withAgent<T>(tool: ToolCommand, options: AgentOptions, operation: Operation<T>,
  scope: "project" | "system" | "any" = "project"): Promise<T> {
  const mode = tool.acpVersion ?? "auto";
  const deadline = performance.now() + options.timeoutMs;
  const workspace = processWorkspace(options, scope);
  try {
    return await attemptAgent(tool, options, operation, mode === 1 ? 1 : 2, deadline, workspace,
      mode === "auto" ? handshakeObserver() : undefined);
  } catch (error) {
    // Only the matched initialize response can request a second process.
    // Cleanup in attemptAgent supersedes this sentinel on unconfirmed exit.
    if (!(error instanceof RetryWithV1)) throw error;
    if (performance.now() >= deadline) throw new ToolFailure("工具初始化超时");
    return attemptAgent(tool, options, operation, 1, deadline, workspace);
  }
}

async function checkedProbe<T>(tool: ToolCommand, options: AgentOptions, operation: Operation<T>,
  scope: "project" | "system" | "any" = "project") {
  const result = await withAgent(tool, options, operation, scope);
  options.workspace.check();
  return result;
}

async function attemptAgent<T>(tool: ToolCommand, options: AgentOptions, operation: Operation<T>,
  protocolVersion: 1 | 2, prepareBy: number, workspace: ToolWorkspace,
  handshake?: ReturnType<typeof handshakeObserver>): Promise<T> {
  const { signal, gracefulStopSignal, unlimitedExecution } = options;
  if (signal?.aborted || gracefulStopSignal?.aborted) throw new ToolAbortError("工具执行已中止");
  const environment = toolEnvironment(tool);
  const commandName = basename(tool.command);
  if ((options.toolId === "hermes" || commandName === "hermes-acp" || commandName === "hermes") &&
      environment.HERMES_DISABLE_LAZY_INSTALLS === undefined) {
    // Prevent Hermes boot-time detached plugin-catalog installers from outliving Windrose ACP launches.
    environment.HERMES_DISABLE_LAZY_INSTALLS = "1";
  }
  const identitySupported = supportsManagedProcessIdentity();
  const executionToken = options.executionToken;
  if (executionToken) environment[executionTokenVariable] = executionToken;
  else delete environment[executionTokenVariable];
  const processHandle = spawnTool(workspace, tool.command, tool.args, {
    env: environment,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  if (processHandle.pid !== undefined) options.onTiming?.("spawned");

  const childError = new Promise<never>((_, reject) => {
    processHandle.once("error", (error: NodeJS.ErrnoException) => {
      const code = error.code && /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "unknown";
      reject(new ToolFailure(`工具启动失败（${code}）`));
    });
  });

  let rootIdentity: ManagedProcess | undefined;
  let connection: { agent: Agent; closed: Promise<unknown>; close(): void } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let promptSessionId: string | undefined;
  let waitingApproval = false;
  let waitingElicitation = false;
  const childApprovalLifetime = new AbortController();
  const subagents = options.subagents;
  const childRequests = new Map<string, Set<AbortController>>();
  const approvalLifetime = new AbortController();
  const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
  const execution: Execution = {
    protocolVersion, cwd: workspace.cwd, workspace, phase: "初始化", finishing: false, needsInteraction: false, promptAttempted: false, turnEnded: false,
    beginPrompt(sessionId, cwd) {
      if (signal?.aborted || gracefulStopSignal?.aborted || this.finishing || this.timedOut) {
        throw new ToolAbortError("工具执行已中止");
      }
      workspace.check();
      options.onPromptAttempt?.(cwd, sessionId);
      this.promptAttempted = true;
      promptSessionId = sessionId;
      if (unlimitedExecution) clearTimeout(timer);
    },
    subagents,
    cancelChild(id) { for (const request of childRequests.get(id) ?? []) request.abort(); },
    readerReady() { clearTimeout(timer); },
    endPrompt(stopReason) {
      this.turnEnded = true;
      this.terminalSuccess = stopReason === "end_turn";
      if (stopReason === "end_turn") subagents?.parentEnded();
      approvalLifetime.abort();
      options.onPromptTerminal?.(stopReason);
      if (unlimitedExecution && !this.finishing && !subagents?.hasWork()) {
        if (!(protocolVersion === 2 && stopReason === "error")) this.phase = "收尾";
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
    if (protocolVersion === 1) approvalLifetime.abort();
    if (execution.finishing) return;
    if (execution.turnEnded) { rejectStopped(new ToolAbortError("工具执行已中止")); return; }
    const supported = isSupportedCodex(execution.agentName, execution.agentVersion) ||
      (protocolVersion === 2 && isSupportedClaude(execution.agentName, execution.agentVersion));
    if (!connection || !promptSessionId || !supported) {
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

  function armDeadline(ms = options.timeoutMs) {
    clearTimeout(timer);
    const deadlineAt = performance.now() + ms;
    timer = setTimeout(() => {
      if (execution.finishing) return;
      // Settle synchronously: no prompt may be sent and no result may win after the timeout.
      // The stop intent is persisted in cleanup, before any signal.
      execution.timedOut = true;
      rejectDeadline(new ToolFailure(
        execution.needsInteraction ? "工具需要人工处理" :
          execution.approvalTimedOut && !execution.turnEnded ? `${approvalTimeoutMessage}，等待工具返回执行终态超时` :
          execution.phase === "执行" ? "工具执行超时" : `工具${execution.phase}超时`,
      ));
    }, ms);
    return deadlineAt;
  }
  function requireInteraction() {
    if (!execution.needsInteraction && unlimitedExecution &&
        execution.promptAttempted && !execution.turnEnded && !execution.finishing) armDeadline();
    execution.needsInteraction = true;
  }

  const cancelledApproval = { outcome: { outcome: "cancelled" } } as const;
  function checkedApprovalOutcome(approval: ToolApproval, decision: ApprovalResolution) {
    const resolved = resolveApprovalOutcome(approval, decision);
    if (resolved.outcome === "selected" &&
        !approval.options?.find(option => option.optionId === resolved.optionId)?.kind.startsWith("reject_")) {
      try { workspace.check(); } catch { return cancelledApproval.outcome; }
    }
    return resolved;
  }
  const childInteraction = (params: unknown, requestSignal: AbortSignal) => {
    const id = asRecord(params) ? params.sessionId : undefined;
    if (!subagents || (!subagents.isChild(id) && !subagents.hasFollowup(id)) || typeof id !== "string") return;
    const controller = new AbortController();
    const pending = childRequests.get(id) ?? new Set<AbortController>();
    childRequests.set(id, pending);
    pending.add(controller);
    const finish = subagents.interaction(id);
    const generation = subagents.generation(id);
    return { id, key: subagents.childKey(id), current: () => generation === subagents.generation(id) && subagents.isActive(id), signal: AbortSignal.any([controller.signal, requestSignal, childApprovalLifetime.signal]),
      finish() { pending.delete(controller); if (pending.size === 0) childRequests.delete(id); finish?.(); } };
  };
  const permission = async (context: { params: unknown; signal: AbortSignal }) => {
    if (asRecord(context.params) && subagents && (subagents.isChild(context.params.sessionId) || subagents.hasFollowup(context.params.sessionId))) {
      const interaction = childInteraction(context.params, context.signal)!;
      try {
        if (!subagents.isActive(interaction.id) || interaction.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted || execution.finishing) return cancelledApproval;
        const memoryRead = options.memoryMcp && memoryMcpApproval(context.params);
        if (memoryRead) return memoryRead;
        if (!options.onApproval || options.isApprovalAvailable?.() === false) return cancelledApproval;
        const approval = readPermissionApproval(context.params, interaction.id, execution.agentName, execution.agentVersion,
          options.toolId, options.approvalPolicy, execution.protocolVersion);
        if (!approval) return cancelledApproval;
        const decision = await options.onApproval(approval, interaction.signal, interaction.key);
        return !interaction.current() || interaction.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted ? cancelledApproval : { outcome: checkedApprovalOutcome(approval, decision) };
      } finally { interaction.finish(); }
    }
    if (asRecord(context.params) && promptSessionId !== undefined && context.params.sessionId !== promptSessionId && subagents) return cancelledApproval;
    if (approvalLifetime.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted || context.signal.aborted) return cancelledApproval;
    // Read-only and requested in parallel, so these neither wait for a person nor take the single approval slot.
    const memoryRead = options.memoryMcp && asRecord(context.params) && context.params.sessionId === promptSessionId
      ? memoryMcpApproval(context.params) : undefined;
    if (memoryRead) return memoryRead;
    if (waitingApproval) return cancelledApproval;
    const approval = options.onApproval && (options.isApprovalAvailable?.() ?? true) && promptSessionId
      ? readPermissionApproval(context.params, promptSessionId, execution.agentName, execution.agentVersion,
        options.toolId, options.approvalPolicy, execution.protocolVersion)
      : undefined;
    if (!approval || !options.onApproval) {
      requireInteraction();
      return cancelledApproval;
    }
    waitingApproval = true;
    execution.approvalTimedOut = false;
    if (unlimitedExecution && !execution.needsInteraction) clearTimeout(timer);
    try {
      const pending = AbortSignal.any([context.signal, approvalLifetime.signal]);
      const decision = await options.onApproval(approval, pending);
      if (pending.aborted || signal?.aborted || gracefulStopSignal?.aborted) return cancelledApproval;
      execution.approvalTimedOut = decision === "expired";
      const resolved = checkedApprovalOutcome(approval, decision);
      if (resolved.outcome === "selected") return { outcome: resolved };
      if (unlimitedExecution) armDeadline();
      return cancelledApproval;
    } finally {
      waitingApproval = false;
    }
  };
  const resolveForm = async (context: { params: unknown; signal: AbortSignal }) => {
    if (asRecord(context.params) && subagents && (subagents.isChild(context.params.sessionId) || subagents.hasFollowup(context.params.sessionId))) {
      const interaction = childInteraction(context.params, context.signal)!;
      try {
        if (!subagents.isActive(interaction.id) || !options.onElicitation || interaction.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted || execution.finishing) return { action: "cancel" };
        const form = readFormElicitation(context.params, interaction.id);
        if (!form) return { action: "cancel" };
        const decision = await options.onElicitation(form, interaction.signal, interaction.key);
        if (!interaction.current() || interaction.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted) return { action: "cancel" };
        if (decision.action === "accept") {
          const checked = validateElicitationContent(form, decision.content);
          return checked.ok ? { action: "accept", content: checked.content } : { action: "cancel" };
        }
        return { action: decision.action };
      } finally { interaction.finish(); }
    }
    if (asRecord(context.params) && promptSessionId !== undefined && context.params.sessionId !== promptSessionId && subagents) return { action: "cancel" };
    if (!options.onElicitation) {
      requireInteraction();
      return { action: "decline" };
    }
    if (approvalLifetime.signal.aborted || signal?.aborted || gracefulStopSignal?.aborted || waitingElicitation || context.signal.aborted) {
      return { action: "cancel" };
    }
    const elicitation = promptSessionId ? readFormElicitation(context.params, promptSessionId) : undefined;
    if (!elicitation) {
      return { action: "cancel" };
    }
    waitingElicitation = true;
    if (unlimitedExecution && !execution.needsInteraction) clearTimeout(timer);
    try {
      const pending = AbortSignal.any([context.signal, approvalLifetime.signal]);
      const decision = await options.onElicitation(elicitation, pending);
      if (pending.aborted || signal?.aborted || gracefulStopSignal?.aborted) return { action: "cancel" };
      if (decision.action === "accept") {
        const checked = validateElicitationContent(elicitation, decision.content);
        if (checked.ok) return { action: "accept", content: checked.content };
        return { action: "cancel" };
      }
      return { action: decision.action === "decline" ? "decline" : "cancel" };
    } finally {
      waitingElicitation = false;
    }
  };

  // These are replies to tool-initiated requests, so they do not go through
  // guardAgent.request. Recheck after the asynchronous user decision.
  const form = async (context: { params: unknown; signal: AbortSignal }) => {
    const response = await resolveForm(context);
    if (response.action === "accept") {
      try { workspace.check(); } catch { return { action: "cancel" }; }
    }
    return response;
  };

  execution.preparationDeadlineAt = armDeadline(Math.max(1, Math.ceil(prepareBy - performance.now())));

  const execute = async () => {
    if (processHandle.pid !== undefined) {
      if (identitySupported) {
        const identity = await readManagedProcess(processHandle.pid);
        if (identity?.parent === process.pid && identity.group === processHandle.pid &&
          processHandle.exitCode === null && processHandle.signalCode === null) rootIdentity = identity;
      }
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      options.onSpawn?.(processHandle.pid, rootIdentity);
    }
    const stream = ndJsonStream(
      new WritableStream<Uint8Array>({
        start(controller) {
          processHandle.stdin.on("error", error => controller.error(error));
        },
        write(chunk) {
          return new Promise<void>((resolve, reject) => {
            processHandle.stdin.write(chunk, error => error ? reject(error) : resolve());
          });
        },
      }),
      Readable.toWeb(processHandle.stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const onPromptSent = options.onPromptSent;
    let wroteMainPrompt = false;
    // History replay must capture wire notifications before SDK validation consumes fields or events.
    const readRawUpdate = protocolVersion === 1 || options.consumeRawSessionUpdates ? options.onRawUpdate : undefined;
    const readable = handshake || readRawUpdate
      ? stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
        transform(message, controller) {
          handshake?.incoming(message);
          if (readRawUpdate && !("id" in message) && "method" in message && message.method === methods.client.session.update) {
            const params = (message as { params?: { sessionId?: unknown; update?: unknown } }).params;
            const update = params?.update as Record<string, unknown> | undefined;
            if (typeof params?.sessionId === "string" && asRecord(update)) {
              readRawUpdate(params.sessionId, update);
              if (options.consumeRawSessionUpdates) return;
              for (const ended of subagents?.cancelledSessionIds() ?? []) execution.cancelChild?.(ended);
            }
            if (protocolVersion === 1 && typeof params?.sessionId === "string" &&
                (update?.sessionUpdate === "subagent_update" || update?.sessionUpdate === "cursor_update" || update?.sessionUpdate === "state_update")) return;
          }
          controller.enqueue(message);
        },
      }))
      : stream.readable;
    const writable = onPromptSent || options.beforePromptWrite || handshake ? new WritableStream<AnyMessage>({
      async write(message) {
        handshake?.outgoing(message);
        const isTurnPrompt = !wroteMainPrompt && promptSessionId !== undefined && "method" in message && message.method === methods.agent.session.prompt;
        if (isTurnPrompt) wroteMainPrompt = true;
        const writer = stream.writable.getWriter();
        try {
          // The SDK queues transport writes. Revalidate after that wait, at
          // the actual transport boundary, before a PA instruction is emitted.
          if (isTurnPrompt && options.beforePromptWrite) {
            try {
              if (signal?.aborted || gracefulStopSignal?.aborted || execution.finishing) {
                throw new ToolAbortError("工具执行已中止");
              }
              workspace.check();
              options.beforePromptWrite();
            } catch (error) {
              execution.promptAttempted = false;
              throw error;
            }
          }
          await writer.write(message);
          if (isTurnPrompt && !execution.finishing) onPromptSent?.();
        } finally {
          writer.releaseLock();
        }
      },
      close: () => stream.writable.close(),
      abort: reason => stream.writable.abort(reason),
    }) : stream.writable;
    const transport = { readable, writable };
    const v2Connection = protocolVersion === 2 ? connectV2(transport, {
        timeoutMs: options.timeoutMs, assignmentId: options.assignmentId, memoryMcp: options.memoryMcp !== undefined,
        // The v2 wait timer rejects its turn. Use the same stop and recovery path as the process deadline.
        onTimeout: () => { if (!execution.finishing) execution.timedOut = true; },
        onPermission: (params, signal) => permission({ params, signal }),
        onForm: (params, signal) => form({ params, signal }),
        onPromptAccepted: id => { if (!execution.finishing) options.onPromptAccepted?.(id); },
        onPromptRejected: (code, message) => {
          if (execution.finishing) return;
          // The v2 driver reports only matching, valid wire errors through this hook.
          // A confirmed pre-insertion cancellation still waits for any preflight activity.
          if (execution.cancelSent && code === -32800) {
            execution.cancelConfirmed = true;
            return;
          }
          execution.rejected = { code, message };
          options.onPromptRejected?.(code, message);
        },
        onPromptState: state => { if (!execution.finishing) options.onPromptState?.(state); },
        onCanSteer: enabled => {
          if (execution.finishing || execution.turnEnded || execution.cancelSent) return;
          execution.canSteer = enabled;
          execution.onCanSteer?.(enabled);
        },
        beforeAppendWrite: () => {
          if (signal?.aborted || gracefulStopSignal?.aborted || execution.finishing || execution.turnEnded || execution.cancelSent) {
            throw new ToolAbortError("工具执行已中止");
          }
          workspace.check();
        },
        onAppendPending: pending => subagents?.setAppendPending(pending),
        onAppendResolved: options.onAppendResolved,
        onSessionUpdate: readRawUpdate ? undefined : (sessionId, update) => {
          options.onRawUpdate?.(sessionId, update);
          for (const ended of subagents?.cancelledSessionIds() ?? []) execution.cancelChild?.(ended);
        },
        isChildInteraction: id => Boolean(subagents?.isActive(id) && !execution.finishing),
        onParentTerminalObserved: options.onParentTerminalObserved,
        onAuthStatusUpdate: options.onAuthStatusUpdate,
        onQuotaStatusUpdate: options.onQuotaStatusUpdate,
        onSessionMetadataUpdate: options.onSessionMetadataUpdate,
      }) : undefined;
    execution.appendNative = v2Connection?.append;
    const rawConnection = v2Connection ?? connectV1(transport, options, permission, form);
    connection = { agent: guardAgent(rawConnection.agent, workspace), closed: rawConnection.closed,
      close: () => rawConnection.close() };
    const { agent } = connection;
    execution.transportClosed = connection.closed;
    const initialized = await agent.request(methods.agent.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "windrose", version: "0.1.0" },
      clientCapabilities: (options.clientCapabilities ?? {}) as Record<string, never>,
    }).catch(error => {
      if (handshake?.selectedV1) throw new RetryWithV1();
      throw error;
    }) as InitializeResponse;
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (handshake?.selectedV1) throw new RetryWithV1();
    if (initialized.protocolVersion !== protocolVersion) {
      throw new ToolFailure(`不支持工具返回的 ACP 版本 ${initialized.protocolVersion}`);
    }
    options.onTiming?.("initialized");
    workspace.check();
    options.onProtocol?.(execution.protocolVersion);
    execution.agentName = initialized.agentInfo?.name;
    execution.agentVersion = initialized.agentInfo?.version;
    execution.authMethods = initialized.authMethods?.length ?? 0;
    execution.authMethodList = normalizeAuthMethods(initialized.authMethods, {
      agentName: execution.agentName, tool, env: environment,
    });
    execution.canLogout = supportsLogout({
      protocolVersion: execution.protocolVersion,
      agentCapabilities: initialized.agentCapabilities,
      agentName: execution.agentName,
      command: tool.command,
      methods: execution.authMethodList,
    });
    const initMeta = initialized._meta as { steering?: { supported?: unknown } } | null | undefined;
    execution.sessionReadSupported = asRecord(initialized._meta) && asRecord(initialized._meta.sessionRead) && initialized._meta.sessionRead.supported === true;
    execution.steeringSupported = initMeta?.steering?.supported === true &&
      (protocolVersion === 1 || isSupportedCodex(execution.agentName, execution.agentVersion));
    execution.nativeAppendSupported = protocolVersion === 2 && Boolean(initialized.agentCapabilities?.sessionCapabilities) &&
      supportsNativeAppend(execution.agentName, execution.agentVersion);
    if (execution.agentName === "hermes-agent") {
      execution.hermesDatabase = hermesSessionDatabase(environment, tool.args);
    }
    if (execution.agentName === "@agentclientprotocol/codex-acp" || execution.agentName === "codex-acp") {
      execution.codexDatabase = codexSessionDatabase(environment);
    }
    return operation(agent, initialized.agentCapabilities ?? {}, execution);
  };

  let delivered: { value: T } | undefined;
  let persistingDelivery: Promise<void> | undefined;
  const deliveryStarted = Promise.withResolvers<void>();
  execution.saveDelivered = (result, persistence) => {
    persistingDelivery = persistence.then(() => { delivered = { value: result as T }; });
    void persistingDelivery.catch(() => {});
    deliveryStarted.resolve();
  };
  const operationResult = execute();
  try {
    const value = await Promise.race([operationResult, childError, deadline, stopped]);
    delivered = { value };
    return value;
  } catch (error) {
    // A stop can arrive inside onPromptTerminal before the result callbacks run.
    // Wait for the already confirmed parent answer to be assembled/saved, not for children.
    if (error instanceof ToolAbortError && execution.terminalSuccess && subagents && !persistingDelivery) {
      await Promise.race([
        operationResult.then(value => { delivered = { value }; }, () => {}),
        deliveryStarted.promise,
        delay(options.timeoutMs, undefined, { ref: false }),
      ]);
    }
    if (persistingDelivery) await persistingDelivery;
    // The losing operation keeps running until the transport closes. It must not send a prompt.
    execution.finishing = true;
    if (error instanceof RetryWithV1) throw error;
    const requiresCheck = execution.promptAttempted && !execution.turnEnded && !execution.rejected && !execution.cancelConfirmed;
    const stage = (error instanceof ToolFailure ? error.stage : undefined) ?? failureStageByPhase[execution.phase];
    // An exception from the finally block supersedes these errors if cleanup fails.
    if (execution.cancelConfirmed) throw new ToolAbortError("工具执行已中止", false, stage, true);
    if (error instanceof ToolAbortError) throw new ToolAbortError(error.message, requiresCheck, stage, true);
    const { needsInteraction, resumeProgress } = execution;
    const resumeFailure = stage === "resuming_session" && resumeProgress && options.onResumeFailure
      ? { ...resumeProgress, failureTime: performance.now() } : undefined;
    // A closed transport can be observed just before the process exit event.
    if (!needsInteraction && !(error instanceof ToolFailure)) await Promise.race([childExit, delay(50)]);
    const exitCode = processHandle.exitCode;
    const signal = processHandle.signalCode;
    const quotaExceeded = isQuotaExceededError(error);
    const quotaResetsAt = quotaExceeded ? quotaExceededResetsAt(error) : undefined;
    const authentication = isAuthRequiredError(error) || (error instanceof Error &&
      /authentication required|not authenticated|unauthenticated|no API key for provider/i.test(error.message));
    if (resumeFailure && options.onResumeFailure) {
      const { startedAt, methodStartedAt, failureTime, ...progress } = resumeFailure;
      try {
        options.onResumeFailure({
          ...progress,
          elapsedMs: Math.round(failureTime - startedAt),
          methodElapsedMs: methodStartedAt === undefined ? null : Math.round(failureTime - methodStartedAt),
          kind: resumeFailureKind(error, authentication, quotaExceeded, needsInteraction, exitCode, signal),
          rpcCode: error instanceof RequestError && Number.isSafeInteger(error.code) ? error.code : null,
          exitCode,
          signal,
        });
      } catch {
        // Diagnostics must not prevent cleanup or change the dispatch result.
      }
    }
    if (execution.rejected) {
      const { code, message } = execution.rejected;
      throw new ToolFailure(`工具拒绝指令（${code}）：${message}`, false, stage, true);
    }
    const terminalError = protocolVersion === 2 && execution.turnEnded && stage === "running" && error instanceof RequestError;
    if (needsInteraction && !terminalError) throw new ToolFailure("工具需要人工处理", requiresCheck, stage, true);
    if (error instanceof ToolFailure) throw new ToolFailure(error.message, requiresCheck, stage, true);
    if (quotaExceeded) {
      throw new ToolFailure(
        `工具${execution.phase}失败（账户额度已用尽${quotaResetsAt ? `，预计重置时间 ${quotaResetsAt}` : ""}）`,
        requiresCheck, stage, true,
      );
    }
    if (terminalError && !authentication) {
      const { code, message } = error as RequestError;
      const detail = message.slice(0, 1024).toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
      throw new ToolFailure(`工具执行失败（ACP ${code}）${detail ? `：${detail}` : ""}`, false, stage, true);
    }
    if (execution.phase === "初始化" && !authentication && error instanceof RequestError) {
      throw new ToolFailure(`工具初始化失败（ACP ${error.code}）`, false, stage, true);
    }
    const reason = exitCode !== null ? `退出码 ${exitCode}` : signal ? `信号 ${signal}` : "ACP 通信失败";
    const priorExpiry = execution.approvalTimedOut && !execution.turnEnded && !authentication ? `，此前${approvalTimeoutMessage}` : "";
    throw new ToolFailure(`工具${execution.phase}失败（${authentication ? "需要身份认证" : reason}）${priorExpiry}`, requiresCheck, stage, true);
  } finally {
    execution.finishing = true;
    approvalLifetime.abort();
    childApprovalLifetime.abort();
    subagents?.disconnect();
    clearTimeout(timer);
    const close = () => {
      connection?.close();
      processHandle.stdin.destroy();
      processHandle.stdout.destroy();
    };
    // A timeout is a stop request: record it before any signal, so recovery keeps stopping after a restart.
    if (execution.timedOut) {
      try { await options.onTimeout?.(); } catch { /* Cleanup still stops this execution in memory. */ }
    }
    try {
      // A probe (no token) whose root identity was never read, e.g. a tool that exited at once,
      // has nothing managed cleanup could confirm; it takes the handle-bound path below.
      if (identitySupported && processHandle.pid !== undefined && (executionToken || rootIdentity)) {
        await cleanupManagedExecution(executionToken, processHandle.pid, rootIdentity, close,
          Boolean(signal?.aborted || gracefulStopSignal?.aborted || execution.timedOut), options.onObservedProcesses,
          !executionToken);
      } else {
        // Non-managed probes (and test runners without the native reader) can only signal a group
        // while its original child handle is still live. Never signal a bare group after it exits.
        let escaped: number[] = [];
        let inspectionFailed = false;
        if (processHandle.pid !== undefined && processHandle.exitCode === null && processHandle.signalCode === null &&
            groupExists(processHandle.pid)) {
          try { escaped = await detachedDescendants(processHandle.pid); }
          catch { inspectionFailed = true; }
        }
        close();
        await stopGroup(processHandle.pid, () => processHandle.exitCode === null && processHandle.signalCode === null);
        for (let check = 0; escaped.length && check < 10; check++) {
          escaped = escaped.filter(processExists);
          if (escaped.length) await delay(50);
        }
        escaped = escaped.filter(processExists);
        if (inspectionFailed || (executionToken && !execution.turnEnded && execution.promptAttempted)) {
          throw new UnconfirmedExitError("无法确认工具的后代进程是否停止");
        }
        if (escaped.length && (executionToken || signal?.aborted || gracefulStopSignal?.aborted || execution.timedOut)) {
          throw new UnconfirmedExitError(`工具的脱组子进程仍在运行，PID ${escaped.slice(0, 10).join("、")}${escaped.length > 10 ? " 等" : ""}`);
        }
      }
    } catch (error) {
      // A delivered answer is kept; the caller keeps the session occupied for the processes left behind.
      if (error instanceof UnconfirmedExitError && delivered) error.delivered = delivered.value;
      throw error;
    }
  }
}

export function discoverToolDirectories(tool: ToolCommand, options: ProcessOptions) {
  const pagingDeadline = performance.now() + options.timeoutMs - 250;
  return checkedProbe(tool, options, (agent, capabilities, execution) => {
    execution.phase = "发现项目目录";
    return discoverSessionDirectories(agent, capabilities, execution, pagingDeadline);
  }, "system");
}

export function listToolSessions(tool: ToolCommand, options: SessionOptions & { cursor?: string }) {
  const cursor = options.cursor ? decodeSessionCursor(options.cursor) : undefined;
  if (options.cursor && !cursor) return Promise.reject(new ToolFailure("无效的会话分页，请重新打开会话列表"));
  return checkedProbe(tool, options, async (agent, capabilities, execution) => {
    execution.phase = "读取会话列表";
    const result = await readSessionListPage(agent, capabilities, execution, options, cursor);
    execution.workspace.check();
    return result;
  });
}

async function sessionWorkspace(cwd: string, capabilities: AgentCapabilities, options: SessionWorkspaceOptions, protocolVersion?: number) {
  const params: NewSessionRequest = { cwd, mcpServers: [] };
  if (options.memoryMcp) {
    const server = memoryMcpServer(options.memoryMcp);
    // ACP v1 identifies stdio servers by the absence of a type.
    if (protocolVersion !== 2) params.mcpServers.push(server);
    else if ((capabilities.mcpCapabilities as { stdio?: boolean } | undefined)?.stdio) {
      params.mcpServers.push({ type: "stdio", ...server } as typeof server);
    }
  }
  const configured = capabilities.sessionCapabilities?.additionalDirectories ? options.additionalDirectories : undefined;
  if (typeof configured === "function") {
    const { directories, bindings, assertCurrent } = await configured();
    if (directories.length) params.additionalDirectories = [...directories];
    return { params, bindings, assertCurrent };
  }
  if (configured?.length) params.additionalDirectories = [...configured];
  return { params };
}

function beforeSessionRequest(workspace: Awaited<ReturnType<typeof sessionWorkspace>>, execution: Execution,
  options?: Pick<ToolOptions, "signal" | "gracefulStopSignal" | "onSessionWorkspace">) {
  if (execution.finishing || options?.signal?.aborted || options?.gracefulStopSignal?.aborted) {
    throw new ToolAbortError("工具执行已中止");
  }
  if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
  const directories = workspace.params.additionalDirectories ?? [];
  options?.onSessionWorkspace?.(directories, workspace.params.cwd);
  execution.workspace.bindSession(workspace.params.cwd, directories, workspace.assertCurrent, workspace.bindings);
}

type ActiveSessionSetup = SessionSetup & { sessionId: string };

function supportsSessionOptions(capabilities: AgentCapabilities) {
  return Boolean((capabilities.sessionCapabilities as { options?: unknown } | undefined)?.options);
}

function sanitizeAvailableCommands(raw: unknown): AvailableCommandSummary[] {
  if (!Array.isArray(raw)) return [];
  const commands: AvailableCommandSummary[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const rawName = typeof entry.name === "string" ? entry.name.trim().replace(/^\/+/, "") : "";
    if (!rawName || rawName.length > 64 || seen.has(rawName)) continue;
    const description = typeof entry.description === "string" ? entry.description.trim().replace(/\s+/g, " ").slice(0, 240) : "";
    const input = entry.input && typeof entry.input === "object" ? entry.input as Record<string, unknown> : undefined;
    const hint = typeof input?.hint === "string" ? input.hint.trim().replace(/\s+/g, " ").slice(0, 120) : "";
    seen.add(rawName);
    commands.push({ name: rawName, description, ...(hint ? { hint } : {}) });
    if (commands.length >= 64) break;
  }
  return commands;
}

function sanitizeSessionTitle(raw: unknown) {
  if (typeof raw !== "string") return;
  const title = raw.trim().replace(/\s+/g, " ").slice(0, 160);
  return title || undefined;
}

function sanitizeSessionNotice(update: Record<string, unknown>): SessionNoticeSummary | undefined {
  const title = typeof update.title === "string" ? update.title.trim().replace(/\s+/g, " ").slice(0, 200) : "";
  if (!title) return;
  const severity = update.severity === "warning" || update.severity === "error" ? update.severity : "info";
  const description = typeof update.description === "string" ? update.description.trim().replace(/\s+/g, " ").slice(0, 400) : "";
  return { severity, title, ...(description ? { description } : {}) };
}

const compactionSummaryLimit = 4096;

function extractContentBlockText(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return;
  let text = "";
  for (const item of blocks) {
    if (!item || typeof item !== "object") continue;
    const block = item as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
      if (text.length >= compactionSummaryLimit) break;
    }
  }
  return text.slice(0, compactionSummaryLimit);
}

function sanitizeSessionCompaction(update: Record<string, unknown>): {
  compactionId: string; status?: string; summary?: string; error?: string | null;
} | undefined {
  const compactionId = typeof update.compactionId === "string" ? update.compactionId.trim() : "";
  if (!compactionId || compactionId.length > 128) return;
  const status = typeof update.status === "string" ? update.status.trim() : "";
  if (status.length > 32) return;
  const summary = update.summary === null ? ""
    : Array.isArray(update.summary) ? extractContentBlockText(update.summary) : undefined;
  const error = update.error === null ? null
    : typeof update.error === "string" ? (update.error.trim().replace(/\s+/g, " ").slice(0, 240) || null) : undefined;
  return {
    compactionId,
    ...(status ? { status } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

async function resumeToolSession(agent: Agent, capabilities: AgentCapabilities, options: ToolOptions, execution: Execution, cwd: string,
  beforeRestore?: () => void, initialConfigOptions: InitialConfigOption[] = []) {
  const resume = options.resume!;
  const progress = execution.resumeProgress;
  const { previousCwd } = options;
  const sessionCapabilities = capabilities.sessionCapabilities;
  if (options.fork && !sessionCapabilities?.fork) throw new ToolFailure("工具当前未声明支持复制会话历史");
  if (!sessionCapabilities?.resume && !capabilities.loadSession) throw new ToolFailure("工具不支持恢复会话");
  if (sessionCapabilities?.list) {
    await validateListedSession(agent, execution, cwd, previousCwd, resume);
    options.onTiming?.("discovered");
  } else if (resume.requireListed) {
    throw new ToolFailure("工具不支持验证所选会话");
  }
  const workspace = await sessionWorkspace(cwd, capabilities, options, execution.protocolVersion);
  beforeRestore?.();
  beforeSessionRequest(workspace, execution, options);
  const params = {
    ...workspace.params,
    sessionId: resume.sessionId,
    ...(initialConfigOptions.length ? { configOptions: initialConfigOptions } : {}),
  };
  if (options.fork) {
    if (execution.finishing || options.signal?.aborted) throw new ToolAbortError("工具执行已中止");
    if (progress) {
      progress.method = "session/fork";
      progress.methodStartedAt = performance.now();
    }
    options.fork.onRequest();
    // ACP v1 exposes this as an unstable method, so the stable binding does not validate its response.
    const forkParams = {
      ...params,
      ...(resume.cursorId ? { cursorId: resume.cursorId } : {}),
    };
    const response: unknown = await agent.request("session/fork", forkParams).catch(error => {
      if (resume.cursorId && error instanceof Error && asRecord(error) && error.code === -32602 &&
          ((asRecord(error.data) && error.data.cursorId === resume.cursorId) ||
           (error.message.includes(resume.cursorId) && /cursor/i.test(error.message)))) options.onInvalidForkCursor?.();
      throw error;
    });
    if (execution.finishing || options.signal?.aborted) throw new ToolAbortError("工具执行已中止");
    if (!response || typeof response !== "object" || !("sessionId" in response) ||
        !sessionIdIsValid(response.sessionId) || response.sessionId !== response.sessionId.trim() ||
        response.sessionId === resume.sessionId) {
      throw new ToolFailure("工具未确认创建独立的分叉会话");
    }
    options.fork.onCreated(response.sessionId);
    return { setup: response as ActiveSessionSetup, additionalDirectories: params.additionalDirectories };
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
  return { setup: { ...response, sessionId: resume.sessionId } as ActiveSessionSetup, additionalDirectories: params.additionalDirectories };
}

async function setSessionOption(agent: Agent, setup: ActiveSessionSetup, selector: Selector, value: string, beforeChange?: () => void) {
  if (selector.currentValue === value) return setup;
  beforeChange?.();
  const { configOptions } = await agent.request(methods.agent.session.setConfigOption, {
    sessionId: setup.sessionId, configId: selector.id, value,
  });
  if (configOptions?.find(option => option.id === selector.id)?.currentValue !== value) {
    throw new ToolFailure("工具未确认已应用选项");
  }
  return { ...setup, configOptions };
}

async function setSessionMode(agent: Agent, setup: ActiveSessionSetup, execution: Execution, value: string, beforeChange?: () => void) {
  const selector = sessionModeSelector(setup);
  if (selector) {
    const choices = optionFromSelector(selector).choices;
    if (!choices.some(choice => choice.value === value)) throw new ToolFailure("所选会话选项在当前工具中不可用");
    return setSessionOption(agent, setup, selector, value, beforeChange);
  }
  if (setup.modes?.availableModes?.some(mode => mode.id === value)) {
    if (setup.modes.currentModeId === value) return setup;
    beforeChange?.();
    await agent.request(methods.agent.session.setMode, { sessionId: setup.sessionId, modeId: value });
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    return { ...setup, modes: { ...setup.modes, currentModeId: value } };
  }
  throw new ToolFailure("所选会话选项在当前工具中不可用");
}

async function setSessionModel(agent: Agent, setup: ActiveSessionSetup, execution: Execution, modelId: string, beforeChange?: () => void) {
  const { model } = settingsCatalog(setup);
  if (!model?.choices.some(choice => choice.value === modelId)) throw new ToolFailure("所选模型在当前工具会话中不可用");
  const selector = sessionSelector(setup, "model");
  if (selector) {
    return setSessionOption(agent, setup, selector, modelId, beforeChange);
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

async function hermesControl(agent: Agent, setup: ActiveSessionSetup, command: string) {
  using control = agent.attachSession(setup);
  const [result, text] = await Promise.all([control.prompt(command), control.readText()]);
  if (result.stopReason !== "end_turn") throw new ToolFailure("Hermes 未正常响应会话配置");
  return text;
}

async function readHermesReasoning(agent: Agent, setup: ActiveSessionSetup): Promise<SettingsOption | null> {
  const status = await hermesControl(agent, setup, "/reasoning");
  const current = status.match(/\*\*Effort:\*\* `([a-z]+)(?: \(disabled\))?`/)?.[1];
  if (!current || !status.includes("/reasoning <none|minimal|low|medium|high|xhigh|max|ultra|")) return null;
  return { currentValue: current, choices: hermesEfforts.map(value => ({ value, label: value })) };
}

async function setSessionReasoning(agent: Agent, setup: ActiveSessionSetup, execution: Execution, value: string, beforeChange?: () => void) {
  const selector = sessionSelector(setup, "thought_level");
  if (selector && settingsCatalog(setup).reasoning?.choices.some(choice => choice.value === value)) {
    return setSessionOption(agent, setup, selector, value, beforeChange);
  }
  if (!selector && supportsHermesControls(execution) && hermesEfforts.includes(value)) {
    const current = await readHermesReasoning(agent, setup);
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (current) {
      if (current.currentValue !== value) {
        beforeChange?.();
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

export async function readToolSettings(tool: ToolCommand, options: ProcessOptions & SessionWorkspaceOptions & {
  modelId?: string; sessionId?: string; allowPlanMode?: boolean;
}) {
  const workspaceContext = processWorkspace(options);
  const result = await withProbeStorage(tool, workspaceContext.cwd, entry => checkedProbe(entry, options, async (agent, capabilities, execution) => {
    execution.phase = "读取模型选项";
    const workspace = await sessionWorkspace(execution.cwd, capabilities, options);
    const canRestore = Boolean(capabilities.loadSession || capabilities.sessionCapabilities?.resume || capabilities.sessionCapabilities?.fork);
    if (supportsSessionOptions(capabilities) && !supportsHermesControls(execution)) {
      if (options.sessionId && canRestore) {
        const requestParams = {
          cwd: workspace.params.cwd,
          ...(workspace.params.additionalDirectories ? { additionalDirectories: workspace.params.additionalDirectories } : {}),
          sessionId: options.sessionId,
        };
        beforeSessionRequest(workspace, execution, options);
        const setup = await agent.request("session/options", requestParams) as SessionSetup;
        if (execution.finishing) throw new ToolFailure("工具启动已结束");
        if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
        const catalog = settingsCatalog(setup, execution.agentName, options.toolId, options.allowPlanMode);
        if (!options.modelId || catalog.model?.currentValue === options.modelId) return { ...catalog, sessionScoped: true };
      } else if (!options.modelId) {
        const requestParams = {
          cwd: workspace.params.cwd,
          ...(workspace.params.additionalDirectories ? { additionalDirectories: workspace.params.additionalDirectories } : {}),
        };
        beforeSessionRequest(workspace, execution, options);
        const setup = await agent.request("session/options", requestParams) as SessionSetup;
        if (execution.finishing) throw new ToolFailure("工具启动已结束");
        if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
        return settingsCatalog(setup, execution.agentName, options.toolId, options.allowPlanMode);
      }
    }
    beforeSessionRequest(workspace, execution, options);
    const initial = await agent.request(methods.agent.session.new, workspace.params) as ActiveSessionSetup;
    try {
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      execution.workspace.check();
      const setup = options.modelId ? await setSessionModel(agent, initial, execution, options.modelId) : initial;
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      const catalog = settingsCatalog(setup, execution.agentName, options.toolId, options.allowPlanMode);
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
  workspaceContext.check();
  return result;
}

export type ToolHandshakeResult = {
  agent?: string;
  version?: string;
  protocolVersion: number;
  authMethods: number;
  authMethodList?: AcpAuthMethod[];
  canLogout?: boolean;
  authCapability?: ToolAuthCapability;
  sessionList: boolean;
  additionalDirectories?: true;
  sessionResume: boolean;
  sessionClose: boolean;
  sessionFork: boolean;
  sessionOptions?: true;
  authStatus?: true;
  quotaStatus?: true;
  steering?: true;
  nativeAppend?: true;
  imagePrompt: boolean;
  auth?: AcpAuthStatus;
  quota?: AcpQuotaStatus;
  accountSections?: StatusSection[];
  accountSummary?: AcpAccountSummary;
};

export function readToolHandshake(tool: ToolCommand, options: ProcessOptions & { includeAccountStatus?: boolean; signal?: AbortSignal }): Promise<ToolHandshakeResult> {
  let latestAuthUpdate: AcpAuthStatus | undefined;
  let resolveAuthUpdate: ((status: AcpAuthStatus) => void) | undefined;
  return checkedProbe(tool, {
    ...options,
    clientCapabilities: authClientCapabilities,
    ...(options.includeAccountStatus ? {
      onAuthStatusUpdate: (status: AcpAuthStatus) => {
        latestAuthUpdate = status;
        if (status.state !== "unknown" && resolveAuthUpdate) {
          const resolve = resolveAuthUpdate;
          resolveAuthUpdate = undefined;
          resolve(status);
        }
      },
    } : {}),
  }, async (agent, capabilities, execution) => {
    const capRecord = capabilities as AgentCapabilities & { auth?: { status?: unknown }; quota?: unknown };
    const hasSessionOptions = supportsSessionOptions(capabilities);
    const hasAuthStatus = Boolean(capRecord.auth?.status);
    const hasQuotaStatus = Boolean(capRecord.quota);
    const accountSections: StatusSection[] = [];
    let auth: AcpAuthStatus | undefined;
    let quota: AcpQuotaStatus | undefined;

    if (options.includeAccountStatus && !execution.finishing) {
      const remainingBudget = (capMs: number, reserveMs: number) =>
        Math.min(capMs, Math.floor((execution.preparationDeadlineAt ?? performance.now() + capMs) - performance.now()) - reserveMs);
      if (hasQuotaStatus) {
        const quotaBudget = remainingBudget(3000, 300);
        if (quotaBudget >= 150) {
          try {
            const rawQuota = await agent.request("quota/status", {}, {
              cancellationSignal: AbortSignal.timeout(quotaBudget), stopWaitingOnCancel: true,
            });
            quota = normalizeQuotaStatus(rawQuota);
            const checkedAt = new Date().toISOString();
            accountSections.push(quota
              ? quotaStatusSection(quota, checkedAt)
              : { title: "ACP 账户额度", source: "ACP quota/status", state: "unavailable", checkedAt, metrics: [] });
          } catch {
            accountSections.push({
              title: "ACP 账户额度", source: "ACP quota/status", state: "failed", checkedAt: new Date().toISOString(), metrics: [],
            });
          }
        } else {
          accountSections.push({
            title: "ACP 账户额度", source: "ACP quota/status", state: "failed", checkedAt: new Date().toISOString(), metrics: [],
          });
        }
      }
      if (hasAuthStatus && !execution.finishing) {
        const authBudget = remainingBudget(3000, 300);
        if (authBudget >= 150) {
          try {
            const rawAuth = await agent.request(methods.agent.auth.status, {}, {
              cancellationSignal: AbortSignal.timeout(authBudget), stopWaitingOnCancel: true,
            });
            auth = normalizeAuthStatus(rawAuth);
            if (auth?.state === "unknown") {
              if (latestAuthUpdate && latestAuthUpdate.state !== "unknown") {
                auth = latestAuthUpdate;
              } else {
                const waitMs = remainingBudget(1200, 250);
                if (waitMs > 50) {
                  const waitAbort = new AbortController();
                  try {
                    const pushed = await Promise.race([
                      new Promise<AcpAuthStatus>(resolve => { resolveAuthUpdate = resolve; }),
                      delay(waitMs, undefined, { signal: waitAbort.signal }).then(() => undefined, () => undefined),
                    ]);
                    if (pushed) auth = pushed;
                  } finally {
                    resolveAuthUpdate = undefined;
                    waitAbort.abort();
                  }
                }
              }
            }
            const checkedAt = new Date().toISOString();
            accountSections.push(auth
              ? authStatusSection(auth, checkedAt)
              : { title: "ACP 认证状态", source: "ACP auth/status", state: "unavailable", checkedAt, metrics: [] });
          } catch {
            accountSections.push({
              title: "ACP 认证状态", source: "ACP auth/status", state: "failed", checkedAt: new Date().toISOString(), metrics: [],
            });
          }
        } else {
          accountSections.push({
            title: "ACP 认证状态", source: "ACP auth/status", state: "failed", checkedAt: new Date().toISOString(), metrics: [],
          });
        }
      }
    }

    const accountSummary = auth || quota ? summarizeAcpAccount(auth, quota) : undefined;
    const authMethodList = execution.authMethodList ?? [];
    const canLogout = execution.canLogout === true;
    const authCapability = toPublicAuthCapability(authMethodList, canLogout);
    return {
      agent: execution.agentName?.slice(0, 100),
      version: execution.agentVersion?.slice(0, 60),
      protocolVersion: execution.protocolVersion,
      authMethods: execution.authMethods ?? 0,
      authMethodList,
      canLogout,
      authCapability,
      sessionList: Boolean(capabilities.sessionCapabilities?.list),
      ...(capabilities.sessionCapabilities?.additionalDirectories ? { additionalDirectories: true as const } : {}),
      sessionResume: Boolean(capabilities.sessionCapabilities?.resume || capabilities.loadSession),
      sessionClose: Boolean(capabilities.sessionCapabilities?.close),
      sessionFork: Boolean(capabilities.sessionCapabilities?.fork),
      ...(hasSessionOptions ? { sessionOptions: true as const } : {}),
      ...(hasAuthStatus ? { authStatus: true as const } : {}),
      ...(hasQuotaStatus ? { quotaStatus: true as const } : {}),
      ...(execution.steeringSupported ? { steering: true as const } : {}),
      ...(execution.nativeAppendSupported ? { nativeAppend: true as const } : {}),
      imagePrompt: Boolean(capabilities.promptCapabilities?.image),
      ...(auth ? { auth } : {}),
      ...(quota ? { quota } : {}),
      ...(accountSections.length ? { accountSections } : {}),
      ...(accountSummary ? { accountSummary } : {}),
    };
  }, "any");
}

export type ToolAgentAuthOptions = ProcessOptions & { signal?: AbortSignal } & (
  | { action: "logout" }
  | {
    action: "login";
    methodId: string;
    switchAccount?: boolean;
    /** Limit for the logout step of a switch; the login itself keeps timeoutMs. */
    logoutTimeoutMs?: number;
    onLoggedOutPrevious?: () => void;
  }
);

export type ToolAgentAuthResult = {
  protocolVersion: 1 | 2;
  agentName?: string;
  auth?: AcpAuthStatus;
  quota?: AcpQuotaStatus;
  accountSummary?: AcpAccountSummary;
  loggedOutPrevious?: boolean;
};

export async function runToolAgentAuth(
  tool: ToolCommand,
  options: ToolAgentAuthOptions,
): Promise<ToolAgentAuthResult> {
  if (options.signal?.aborted) {
    throw new ToolAbortError("认证已取消", false, "starting");
  }
  const graceMs = 1000;
  const hardAbort = new AbortController();
  const rpcAbort = new AbortController();
  let userCancelled = false;
  let softTimedOut = false;
  let graceTimer: NodeJS.Timeout | undefined;
  let softTimer: NodeJS.Timeout | undefined;
  let latestAuthUpdate: AcpAuthStatus | undefined;
  let resolveAuthUpdate: ((status: AcpAuthStatus) => void) | undefined;
  let latestQuotaUpdate: AcpQuotaStatus | undefined;

  const scheduleHardAbort = () => {
    if (graceTimer) return;
    graceTimer = setTimeout(() => hardAbort.abort(), graceMs);
    graceTimer.unref?.();
  };
  const onCallerAbort = () => {
    userCancelled = true;
    rpcAbort.abort();
    scheduleHardAbort();
  };
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  softTimer = setTimeout(() => {
    softTimedOut = true;
    rpcAbort.abort();
    scheduleHardAbort();
  }, options.timeoutMs);
  softTimer.unref?.();

  try {
    return await withAgent(tool, {
      ...options,
      timeoutMs: options.timeoutMs + graceMs + 500,
      signal: hardAbort.signal,
      clientCapabilities: authClientCapabilities,
      onAuthStatusUpdate: status => {
        latestAuthUpdate = status;
        if (status.state !== "unknown" && resolveAuthUpdate) {
          const resolve = resolveAuthUpdate;
          resolveAuthUpdate = undefined;
          resolve(status);
        }
      },
      onQuotaStatusUpdate: status => { latestQuotaUpdate = status; },
    }, async (agent, capabilities, execution) => {
      const capRecord = capabilities as AgentCapabilities & { auth?: { status?: unknown }; quota?: unknown };
      const hasAuthStatus = Boolean(capRecord.auth?.status);
      const hasQuotaStatus = Boolean(capRecord.quota);

      const probeAuthStatus = async (): Promise<AcpAuthStatus | undefined> => {
        if (!hasAuthStatus || rpcAbort.signal.aborted || execution.finishing) return latestAuthUpdate;
        try {
          const raw = await agent.request(methods.agent.auth.status, {}, {
            cancellationSignal: AbortSignal.any([rpcAbort.signal, AbortSignal.timeout(3000)]),
            stopWaitingOnCancel: true,
          });
          let normalized = normalizeAuthStatus(raw);
          if (normalized?.state === "unknown") {
            if (latestAuthUpdate && latestAuthUpdate.state !== "unknown") {
              normalized = latestAuthUpdate;
            } else {
              const waitAbort = new AbortController();
              try {
                const pushed = await Promise.race([
                  new Promise<AcpAuthStatus>(resolve => { resolveAuthUpdate = resolve; }),
                  delay(800, undefined, { signal: AbortSignal.any([waitAbort.signal, rpcAbort.signal]) })
                    .then(() => undefined, () => undefined),
                ]);
                if (pushed) normalized = pushed;
              } finally {
                resolveAuthUpdate = undefined;
                waitAbort.abort();
              }
            }
          }
          return normalized ?? latestAuthUpdate;
        } catch {
          return latestAuthUpdate;
        }
      };

      const probeQuotaStatus = async (): Promise<AcpQuotaStatus | undefined> => {
        if (!hasQuotaStatus || rpcAbort.signal.aborted || execution.finishing) return latestQuotaUpdate;
        try {
          const raw = await agent.request("quota/status", {}, {
            cancellationSignal: AbortSignal.any([rpcAbort.signal, AbortSignal.timeout(3000)]),
            stopWaitingOnCancel: true,
          });
          return normalizeQuotaStatus(raw) ?? latestQuotaUpdate;
        } catch {
          return latestQuotaUpdate;
        }
      };

      // A logout before a switch has its own limit: codex-acp can stall here.
      let logoutTimedOut = false;
      const performLogout = async (timeoutMs?: number): Promise<boolean> => {
        if (!execution.canLogout) {
          throw new ToolFailure("当前工具不支持退出登录", false, "starting");
        }
        // codex-acp's logout() waits for an account/updated notification and can stall if already logged out.
        if (isCodexAgentName(execution.agentName) && hasAuthStatus) {
          const current = await probeAuthStatus();
          if (current?.state === "unauthenticated") return false;
        }
        execution.phase = "退出登录";
        latestAuthUpdate = undefined;
        latestQuotaUpdate = undefined;
        const limit = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs);
        limit?.addEventListener("abort", () => { logoutTimedOut = true; }, { once: true });
        try {
          await agent.request(methods.agent.logout, {}, {
            cancellationSignal: limit ? AbortSignal.any([rpcAbort.signal, limit]) : rpcAbort.signal,
          });
          return true;
        } catch (error) {
          if (userCancelled) throw new ToolAbortError("认证已取消", false, "running");
          if (softTimedOut || logoutTimedOut) throw new ToolFailure("退出登录超时", false, "running");
          if (error instanceof RequestError && error.code === -32601) {
            throw new ToolFailure("当前工具不支持退出登录", false, "running");
          }
          if (error instanceof RequestError) {
            const detail = error.message.slice(0, 240).toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
            throw new ToolFailure(`退出登录失败${detail ? `：${detail}` : ""}`, false, "running");
          }
          throw error;
        }
      };

      let loggedOutPrevious = false;

      if (options.action === "logout") {
        await performLogout();
      } else {
        const method = execution.authMethodList?.find(item => item.id === options.methodId);
        if (!method || method.executionMode !== "local_agent") {
          throw new ToolFailure("所选认证方式当前不可通过本机代理执行", false, "starting");
        }
        if (method.envConfigured === false) {
          throw new ToolFailure("工作机未配置该认证方式所需的环境变量", false, "starting");
        }
        if (options.switchAccount) {
          const didLogout = await performLogout(options.logoutTimeoutMs);
          if (didLogout) {
            loggedOutPrevious = true;
            options.onLoggedOutPrevious?.();
          }
          if (userCancelled) throw new ToolAbortError("认证已取消", false, "running");
          if (softTimedOut) throw new ToolFailure("认证超时", false, "running");
        }
        execution.phase = "认证";
        latestAuthUpdate = undefined;
        latestQuotaUpdate = undefined;
        try {
          await agent.request(methods.agent.authenticate, { methodId: options.methodId }, {
            cancellationSignal: rpcAbort.signal,
          });
        } catch (error) {
          if (userCancelled) throw new ToolAbortError("认证已取消", false, "running");
          if (softTimedOut) throw new ToolFailure("认证超时", false, "running");
          if (error instanceof RequestError && error.code === -32601) {
            throw new ToolFailure("当前工具不支持此认证方式", false, "running");
          }
          if (error instanceof RequestError) {
            const detail = error.message.slice(0, 240).toWellFormed().replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
            throw new ToolFailure(`认证失败${detail ? `：${detail}` : ""}`, false, "running");
          }
          throw error;
        }
      }

      const auth = await probeAuthStatus();
      const quota = options.action === "logout" ? undefined : await probeQuotaStatus();
      const accountSummary = auth || quota ? summarizeAcpAccount(auth, quota) : undefined;
      return {
        protocolVersion: execution.protocolVersion,
        agentName: execution.agentName?.slice(0, 100),
        ...(auth ? { auth } : {}),
        ...(quota ? { quota } : {}),
        ...(accountSummary ? { accountSummary } : {}),
        ...(loggedOutPrevious ? { loggedOutPrevious: true } : {}),
      };
    }, "any");
  } catch (error) {
    if (userCancelled) {
      if (error instanceof ToolAbortError) throw error;
      throw new ToolAbortError("认证已取消", false, "running");
    }
    if (softTimedOut && (error instanceof ToolAbortError || !(error instanceof ToolFailure))) {
      throw new ToolFailure(options.action === "logout" ? "退出登录超时" : "认证超时", false, "running");
    }
    throw error;
  } finally {
    clearTimeout(graceTimer);
    clearTimeout(softTimer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

export type MessageBoundary = { id: string; start: number; end: number };

function requirePromptFiles(projectCwd: string, sessionRoot: string, references: FileReferenceInput) {
  try {
    return resolveProjectFileReferences(projectCwd, references, sessionRoot);
  } catch (error) {
    if (error instanceof ProjectFileReferenceError) throw new ToolFailure(error.message, false, "starting");
    throw error;
  }
}

function fileReferencePromptBlocks(projectCwd: string, sessionRoot: string, prompt: string, references: PromptFileReferences): ContentBlock[] {
  const { instructionParts, instructionSuffix } = references;
  const instructionTail = projectInstruction(instructionParts) + instructionSuffix;
  // The base prompt ends with the instruction. Frozen Codex context can add a closing tag.
  if (!prompt.endsWith(instructionTail)) throw new ToolFailure("派发正文与文件引用位置不一致，请重新提交", false, "starting");

  const files = requirePromptFiles(projectCwd, sessionRoot, references);
  const uris = new Map(files.map(({ path, absolutePath }) => [path, pathToFileURL(absolutePath).href]));
  const blocks: ContentBlock[] = [];
  let text = prompt.slice(0, prompt.length - instructionTail.length);
  for (const part of instructionParts) {
    if (part.type === "text") {
      text += part.text;
      continue;
    }
    if (text) blocks.push({ type: "text", text });
    blocks.push({ type: "resource_link", uri: uris.get(part.path)!, name: part.path });
    text = "";
  }
  text += instructionSuffix;
  if (text) blocks.push({ type: "text", text });
  return blocks;
}

export function runTool(tool: ToolCommand, options: ToolOptions): Promise<ToolResult> {
  const telemetry: ToolTelemetry = {};
  let promptSettings: ToolTelemetry["sessionSettings"];
  let imageSettingsApplied = false;
  const onPromptSent = options.onPromptSent;
  const sessionClientCapabilities: Record<string, unknown> = {
    ...(options.onNotice ? { notices: {} } : {}),
    ...(options.onCompaction ? { compaction: {} } : {}),
    ...(options.onCursor || options.collectForkPoints || options.onForkPoints ? { cursors: {} } : {}),
  };
  const clientCapabilities: AgentClientCapabilities = {
    ...(Object.keys(sessionClientCapabilities).length ? { session: sessionClientCapabilities } : {}),
    ...(options.onElicitation ? { elicitation: { form: {} } } : {}),
    ...(options.onSubagents ? { subagents: {} } : {}),
  };
  let activeSessionId: string | undefined;
  let finishingRun = false;
  let deliveredParent = false;
  let parentTerminalObserved = false;
  const collectForkPoints = Boolean(options.collectForkPoints || options.onForkPoints);
  const forkPoints = collectForkPoints || options.onCursor ? new SessionCursors() : undefined;
  const subagents = options.onSubagents ? new Subagents(
    options.onSubagents, options.onBackgroundWork, options.backgroundGraceMs, options.onExecutionProgress,
  ) : undefined;
  const buffered: SessionUpdateEvent[] = [];
  let bufferedBytes = 0;
  let incompleteReplay = false;
  let historical = false;
  const replayCompleted = new Set<string>();
  let replaying = false;
  const onRawUpdate = (sessionId: string, update: Record<string, unknown>) => {
    if (!activeSessionId) {
      if (incompleteReplay) return;
      bufferedBytes += Buffer.byteLength(JSON.stringify(update));
      if (buffered.length >= 50_000 || bufferedBytes > 32 * 1024 * 1024) {
        incompleteReplay = true;
        buffered.length = 0;
      } else buffered.push({sessionId, update});
      return;
    }
    if (update.sessionUpdate === "replay_complete") { replayCompleted.add(sessionId); return; }
    const historicalUpdate = historical || (replaying && !replayCompleted.has(sessionId));
    if (sessionId === activeSessionId && update.sessionUpdate === "session_rewound") {
      if (!historicalUpdate) options.onSessionRewound?.();
      if (typeof update.cursorId === "string") {
        const revoked = forkPoints?.rewind(update.cursorId) ?? [update.cursorId];
        for (const id of revoked) options.onForkCursorRevoked?.(sessionId, id);
        if (forkPoints) options.onForkPoints?.(forkPoints.snapshot(true));
      }
      return;
    }
    if (!deliveredParent && !parentTerminalObserved && sessionId === activeSessionId && forkPoints) {
      forkPoints.observe(update, Boolean(options.onCursor && !collectForkPoints));
      if (update.sessionUpdate === "cursor_update" && typeof update.cursorId === "string" &&
          Object.hasOwn(update, "capabilities") &&
          !(asRecord(update.capabilities) && asRecord(update.capabilities.fork))) options.onForkCursorRevoked?.(sessionId, update.cursorId);
      if (update.sessionUpdate === "cursor_update") {
        if (options.onForkPoints) options.onForkPoints(forkPoints.snapshot(true));
        if (options.onCursor) {
          const latest = forkPoints.latestLegacy();
          if (latest) options.onCursor(latest);
        }
      }
    }
    subagents?.observe(sessionId, update, historicalUpdate);
  };
  const bufferedMetadata: { sessionId: string; update: Record<string, unknown> }[] = [];
  const deliverSessionMetadata = (update: Record<string, unknown>) => {
    if (finishingRun) return;
    if (update.sessionUpdate === "session_info_update") {
      const title = sanitizeSessionTitle(update.title);
      if (title) options.onSessionInfo?.({ title });
    } else if (update.sessionUpdate === "available_commands_update") {
      options.onAvailableCommands?.(sanitizeAvailableCommands(update.availableCommands));
    }
  };
  const transportOptions = { ...options,
    clientCapabilities,
    subagents,
    ...(subagents || forkPoints ? { onRawUpdate } : {}),
    ...(subagents ? { onParentTerminalObserved: () => {
      parentTerminalObserved = true;
      subagents.parentEnded();
    } } : {}),
    ...(options.onSessionInfo || options.onAvailableCommands ? {
      onSessionMetadataUpdate: (sessionId: string, update: Record<string, unknown>) => {
        if (activeSessionId === undefined) {
          if (bufferedMetadata.length < 32) bufferedMetadata.push({ sessionId, update });
        } else if (sessionId === activeSessionId) {
          deliverSessionMetadata(update);
        }
      },
    } : {}),
    executionToken: options.executionToken ?? (supportsManagedProcessIdentity() ? randomUUID() : undefined),
    ...(onPromptSent ? { onPromptSent: () => onPromptSent(promptSettings) } : {}),
  };
  const allowPlanMode = Boolean(options.onApproval && (options.isApprovalAvailable?.() ?? true));
  return withAgent(tool, transportOptions, async (agent, capabilities, execution) => {
    function observeSettings(current: SessionSetup, initial = false) {
      const previousModel = telemetry.sessionSettings?.modelId;
      const model = sessionSelector(current, "model")?.currentValue ??
        (execution.unconfirmedLegacyModel ? undefined : current.models?.currentModelId);
      const reasoning = sessionSelector(current, "thought_level")?.currentValue ?? execution.confirmedHermesReasoning;
      const speed = current.configOptions?.find(option => option.id === "fast-mode" && option.type === "select");
      const fastMode = speed?.type === "select" ? speed.currentValue : undefined;
      const mode = sessionModeSelector(current)?.currentValue ?? current.modes?.currentModeId;
      const safeMode = mode && isAllowedModeValue(mode, execution.agentName, options.toolId, allowPlanMode) ? mode : undefined;
      observeSessionSettings(telemetry, model, reasoning, fastMode, safeMode);
      const observedModel = telemetry.sessionSettings?.modelId;
      if ((!initial && observedModel !== previousModel) || (initial && options.resume && !observedModel)) {
        delete telemetry.context;
        telemetry.contextInvalidated = true;
      }
      return { model, reasoning, fastMode, mode };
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
    const cwd = execution.cwd;
    // File reference bindings use the native canonical spelling, including on case-insensitive volumes.
    const { fileReferences } = options;
    const referenceSessionRoot = fileReferences ? realpathSync.native(cwd) : cwd;
    const verifyReferences = fileReferences && (() => requirePromptFiles(options.cwd, referenceSessionRoot, fileReferences));
    const requested = options.settings;
    const initialConfigOptions = supportsSessionOptions(capabilities) &&
      !(execution.protocolVersion === 2 && options.resume && !options.fork)
      ? buildInitialConfigOptions(requested, execution.agentName, options.toolId, allowPlanMode)
      : [];
    let setup: ActiveSessionSetup;
    let additionalDirectories: readonly string[] | undefined;
    if (options.resume) {
      ({ setup, additionalDirectories } = await resumeToolSession(agent, capabilities, options, execution, cwd, verifyReferences,
        initialConfigOptions));
    } else {
      const workspace = await sessionWorkspace(cwd, capabilities, options, execution.protocolVersion);
      verifyReferences?.();
      beforeSessionRequest(workspace, execution, options);
      const newParams = {
        ...workspace.params,
        ...(initialConfigOptions.length ? { configOptions: initialConfigOptions } : {}),
      };
      setup = await agent.request(methods.agent.session.new, newParams) as ActiveSessionSetup;
      additionalDirectories = workspace.params.additionalDirectories;
    }
    options.onTiming?.("opened");
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    execution.workspace.check();
    execution.resumeProgress = undefined;
    if (sessionIdIsValid(setup.sessionId)) {
      // Do not replace durable cursors or trust child state from a partial replay.
      if (incompleteReplay) throw new ToolFailure("会话回放超出读取上限，已保留原有分叉点");
      activeSessionId = setup.sessionId;
      subagents?.setRoot(activeSessionId);
      historical = !!options.resume && execution.protocolVersion === 1 && !capabilities.sessionCapabilities?.resume;
      replaying = execution.protocolVersion === 2 && buffered.some(event => event.sessionId === activeSessionId && event.update.sessionUpdate === "replay_complete");
      for (const event of buffered.splice(0)) onRawUpdate(event.sessionId, event.update);
      if (forkPoints && (historical || replaying)) options.onHistoricalForkPoints?.(activeSessionId, forkPoints.snapshot(), true);
      historical = false;
      replaying = false;
      if (subagents) options.onSubagentHandle?.({
        async cancel(childKey, generation) {
          const child = subagents.canCancel(childKey, generation);
          if (!child || execution.finishing || options.signal?.aborted || options.gracefulStopSignal?.aborted) return false;
          if (execution.protocolVersion === 1) execution.cancelChild?.(child);
          await agent.notify(methods.agent.session.cancel, { sessionId: child });
          return true;
        },
      });
      options.onSession?.(setup.sessionId);
      for (const item of bufferedMetadata.splice(0)) {
        if (item.sessionId === activeSessionId) deliverSessionMetadata(item.update);
      }
    }
    let actual = observeSettings(setup, true);
    if (options.resume && initialConfigOptions.some(item => item.configId === "model") &&
        actual.model && actual.model !== requested?.expectedSessionModelId) {
      delete telemetry.context;
      telemetry.contextInvalidated = true;
    }
    // Verify every initial configOption whose configId exists on setup before allowing follow-up writes or prompt.
    // Upstream ACP allows silent ignores of invalid/stale initial configOptions; block instead of retrying silently.
    if (initialConfigOptions.length > 0) {
      const initialLabels: Record<string, string> = {
        model: "模型",
        reasoning_effort: "推理强度",
        effort: "推理强度",
        thought_level: "推理强度",
        ...sessionOptionLabels,
      };
      for (const entry of initialConfigOptions) {
        const matched = setup.configOptions?.find((option): option is Selector => option.id === entry.configId && option.type === "select");
        if (!matched) continue;
        const choices = optionFromSelector(matched).choices;
        const expected = entry.configId === "fast-mode" ? normalizeSpeedOptionValue(entry.value, choices) : entry.value;
        // Legacy fast-mode "on" normalized to "fast" cannot be pre-normalized before setup; allow follow-up write.
        if (entry.configId === "fast-mode" && entry.value === "on" && expected === "fast" && matched.currentValue !== "fast") {
          continue;
        }
        if (matched.currentValue !== expected) {
          const label = initialLabels[entry.configId] ?? entry.configId;
          throw new ToolFailure(`工具未确认初始${label}配置，已阻止发送任务`, false, "configuring_session");
        }
      }
    }
    // Restoring or forking an existing session can take time. Recheck before its first settings write.
    let pendingSettingsCheck = options.resume ? verifyReferences : undefined;
    const beforeSettingsChange = pendingSettingsCheck && (() => {
      pendingSettingsCheck?.();
      pendingSettingsCheck = undefined;
    });
    if (requested?.modelId && (!requested.composerSettings || requested.modelId !== actual.model)) {
      execution.phase = "设置模型";
      setup = await setSessionModel(agent, setup, execution, requested.modelId, () => {
        beforeSettingsChange?.();
        // A failed response does not guarantee the native session kept its previous model.
        delete telemetry.sessionSettings;
        telemetry.contextInvalidated = true;
      });
      actual = observeSettings(setup);
    }
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (requested?.reasoningEffort && (!requested.composerSettings || requested.reasoningEffort !== actual.reasoning)) {
      execution.phase = "设置推理强度";
      setup = await setSessionReasoning(agent, setup, execution, requested.reasoningEffort, beforeSettingsChange);
      actual = observeSettings(setup);
    }
    if (execution.finishing) throw new ToolFailure("工具启动已结束");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    let expectedFastMode = requested?.sessionOptions?.["fast-mode"];
    let expectedMode = requested?.sessionOptions?.mode;
    const expectedExtraOptions: [string, string][] = [];
    for (const [id, rawValue] of Object.entries(options.settings?.sessionOptions ?? {})) {
      execution.phase = "设置会话选项";
      if (!Object.hasOwn(sessionOptionLabels, id)) throw new ToolFailure("所选会话选项在当前工具中不可用");
      if (id === "mode") {
        if (!isAllowedModeValue(rawValue, execution.agentName, options.toolId, allowPlanMode)) {
          throw new ToolFailure("所选会话选项在当前工具中不可用");
        }
        const isHermes = execution.agentName === "hermes-agent" || (!execution.agentName && options.toolId === "hermes");
        expectedMode = isHermes && sessionModeSelector(setup)?.id === "edit_approval_policy"
          ? (hermesModeToPolicyValue(rawValue) ?? rawValue) : rawValue;
        if (options.onConfirmedSessionMode && !sessionModeSelector(setup) && actual.mode !== expectedMode) {
          // Legacy session/set_mode acknowledgements do not return the actual
          // mode. PA cannot rely on a synthesized successful mode switch.
          throw new ToolFailure("工具无法核实切换后的权限模式，请在工具侧确认后重新预览。", false, "configuring_session");
        }
        setup = await setSessionMode(agent, setup, execution, expectedMode, beforeSettingsChange);
        actual = observeSettings(setup);
        if (execution.finishing) throw new ToolFailure("工具启动已结束");
        if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
        continue;
      }
      if (id === "collaboration_mode" && !isAllowedCollaborationModeValue(rawValue, allowPlanMode)) {
        throw new ToolFailure("所选会话选项在当前工具中不可用");
      }
      const selector = setup.configOptions?.find((option): option is Selector => option.id === id && option.type === "select");
      const choices = selector?.type === "select" ? optionFromSelector(selector).choices : [];
      const value = id === "fast-mode" ? normalizeSpeedOptionValue(rawValue, choices) : rawValue;
      if (id === "fast-mode") expectedFastMode = value;
      else expectedExtraOptions.push([id, value]);
      if (requested?.composerSettings && id === "fast-mode" && selector?.currentValue === value) continue;
      if (selector?.type !== "select" || !choices.some(choice => choice.value === value)) {
        throw new ToolFailure("所选会话选项在当前工具中不可用");
      }
      setup = await setSessionOption(agent, setup, selector, value, beforeSettingsChange);
      actual = observeSettings(setup);
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    }
    if (execution.protocolVersion === 2 || requested?.composerSettings || initialConfigOptions.length > 0) {
      const checks: [string, string | undefined, string | undefined][] = [
        ["模型", requested?.modelId, actual.model],
        ["推理强度", requested?.reasoningEffort, actual.reasoning],
        ["速度档", expectedFastMode, actual.fastMode],
        ["权限模式", expectedMode, actual.mode],
      ];
      for (const [id, expected] of expectedExtraOptions) {
        const selector = setup.configOptions?.find((option): option is Selector => option.id === id && option.type === "select");
        checks.push([sessionOptionLabels[id as keyof typeof sessionOptionLabels] ?? id, expected, selector?.currentValue]);
      }
      for (const [label, expected, observed] of checks) {
        if (expected !== undefined && expected !== observed) {
          throw new ToolFailure(`工具未确认本轮${label}，请重新选择后发送`, false, "configuring_session");
        }
      }
    }
    options.onConfirmedSessionMode?.(actual.mode === expectedMode ? requested?.sessionOptions?.mode ?? actual.mode : actual.mode);
    const blocks: ContentBlock[] = fileReferences
      ? fileReferencePromptBlocks(options.cwd, referenceSessionRoot, options.prompt, fileReferences)
      : [{ type: "text", text: options.prompt }];
    if (options.image) {
      const { data, mimeType } = options.image;
      blocks.push({
        type: "image",
        mimeType,
        data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64"),
      });
      imageSettingsApplied = Boolean(options.settings?.modelId || options.settings?.reasoningEffort
        || Object.keys(options.settings?.sessionOptions ?? {}).length);
    }
    // Attach after restoration and configuration so their output cannot enter this turn.
    using session = agent.attachSession(setup);
    if (telemetry.sessionSettings || telemetry.contextInvalidated) {
      options.onLiveTelemetry?.({ sessionSettings: telemetry.sessionSettings, contextInvalidated: telemetry.contextInvalidated });
    }
    const canAppend = Boolean(execution.nativeAppendSupported && execution.appendNative && subagents && options.onParentDelivered);
    if (canAppend) options.onAppendSupported?.();
    options.onTiming?.("configured");
    options.onReady?.();
    options.onStage?.("running");
    execution.phase = "执行";
    promptSettings = telemetry.sessionSettings;
    forkPoints?.beginTurn();
    execution.beginPrompt(session.sessionId, cwd);
    const v2 = execution.protocolVersion === 2 ? createV2Updates({
      telemetry, cwd, agentName: execution.agentName, collectDiffs: options.collectDiffs,
      additionalDirectories, callbacks: options,
    }) : undefined;
    const v1Evidence = v2 ? undefined : createDeliveryEvidence(cwd, execution.agentName, options.collectDiffs, additionalDirectories);
    const latestActivity = !v2 && (options.onActivity || options.onExecutionProgress)
      ? trackToolActivity(options.onActivitiesTruncated, options.onExecutionProgress) : undefined;
    const pendingSteers = new Set<Promise<SteerResult>>();
    const turnHandle: ActiveTurnHandle = {
      sessionId: session.sessionId,
      steeringSupported: Boolean(execution.steeringSupported),
      codexParentNotification: isSupportedCodex(execution.agentName, execution.agentVersion),
      ...(canAppend ? { append: (instruction: string, key: string) => {
        if (!execution.canSteer || finishingRun || execution.finishing || execution.turnEnded ||
            execution.cancelSent || options.signal?.aborted || options.gracefulStopSignal?.aborted) {
          return Promise.resolve({ outcome: "rejected" } as const);
        }
        return execution.appendNative!(session.sessionId, instruction, key);
      } } : {}),
      steer(steerPrompt: string, steerSignal?: AbortSignal): Promise<SteerResult> {
        if (!execution.steeringSupported) return Promise.resolve({ outcome: "promptRequired", reason: "unsupported" });
        if ((v2 && !execution.canSteer) || finishingRun || execution.finishing || execution.turnEnded || execution.cancelSent || options.signal?.aborted) {
          return Promise.resolve({ outcome: "failed", message: "当前轮次已结束或正在停止" });
        }
        try {
          execution.workspace.check();
        } catch (error) {
          return Promise.resolve({ outcome: "failed", message: error instanceof Error ? error.message : "项目目录已变化，请重试" });
        }
        const signals: AbortSignal[] = [AbortSignal.timeout(15_000)];
        if (steerSignal) signals.push(steerSignal);
        if (options.signal) signals.push(options.signal);
        const request = (async (): Promise<SteerResult> => {
          try {
            const raw = await agent.request("_session/steering" as never, {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: steerPrompt }],
              _meta: { steering: { idleBehavior: "promptRequired" } },
            } as never, {
              cancellationSignal: AbortSignal.any(signals),
              stopWaitingOnCancel: true,
            }) as Record<string, unknown> | null | undefined;
            if (!raw || typeof raw !== "object") return { outcome: "unknown", message: "工具返回了无法识别的纠偏结果" };
            if (raw.outcome === "injected") return { outcome: "injected" };
            if (raw.outcome === "promptRequired") {
              return {
                outcome: "promptRequired",
                ...(typeof raw.reason === "string" && raw.reason.trim() ? { reason: raw.reason.trim() } : {}),
              };
            }
            if (raw.outcome === "failed") return { outcome: "failed", message: "工具未能应用该条纠偏" };
            return { outcome: "unknown", message: "工具返回了未知纠偏状态" };
          } catch (error) {
            if (error instanceof RequestError && (error.code === -32601 || error.code === -32602)) {
              return { outcome: "failed", message: "工具拒绝了运行中纠偏请求" };
            }
            return { outcome: "unknown", message: error instanceof Error ? error.message : "纠偏请求结果未知" };
          }
        })();
        pendingSteers.add(request);
        void request.finally(() => pendingSteers.delete(request));
        return request;
      },
    };
    if (v2) {
      execution.onCanSteer = enabled => options.onTurnHandle?.(enabled && (canAppend || execution.steeringSupported) ? turnHandle : undefined);
    } else options.onTurnHandle?.(turnHandle);
    const startedAt = performance.now();
    const boundaries: MessageBoundary[] = [];
    const seenIds = new Set<string>();
    const compactions = new Map<string, { status: string; summary: string; error?: string }>();
    let reliableBoundaries = true;
    let result!: Awaited<ReturnType<typeof session.prompt>>;
    let text = "";
    try {
      [result, text] = await Promise.all([
      session.prompt(blocks).then(result => {
        execution.endPrompt(result.stopReason);
        options.onTurnHandle?.(undefined);
        if (v2) observeV2PromptUsage(telemetry, result.usage);
        else observePromptUsage(telemetry, result as PromptResponse, execution.agentName);
        return result;
      }),
      (async () => {
        let output = "";
        for (;;) {
          const message = await session.nextUpdate();
          if (message.kind === "stop" || execution.finishing) return output;
          const { update } = message;
          if (v2?.observe(update)) continue;
          const { context, contextInvalidated, sessionSettings } = telemetry;
          if (!v2) observeToolUpdate(telemetry, update, startedAt);
          if (update.sessionUpdate === "config_option_update") {
            setup = { ...setup, configOptions: update.configOptions };
            observeSettings(setup);
          } else if (update.sessionUpdate === "current_mode_update" && typeof update.currentModeId === "string") {
            const nextModeId = update.currentModeId;
            setup = {
              ...setup,
              modes: setup.modes ? { ...setup.modes, currentModeId: nextModeId } : { currentModeId: nextModeId, availableModes: [] },
              ...(setup.configOptions ? {
                configOptions: setup.configOptions.map(option => {
                  if (option.type !== "select" || option.category !== "mode") return option;
                  const mapped = option.id === "edit_approval_policy" ? (hermesModeToPolicyValue(nextModeId) ?? nextModeId) : nextModeId;
                  return optionFromSelector(option).choices.some(choice => choice.value === mapped)
                    ? { ...option, currentValue: mapped } : option;
                }),
              } : {}),
            };
            observeSettings(setup);
          }
          if (!execution.finishing && (context !== telemetry.context || contextInvalidated !== telemetry.contextInvalidated ||
              sessionSettings !== telemetry.sessionSettings)) {
            options.onLiveTelemetry?.({ context: telemetry.context, contextInvalidated: telemetry.contextInvalidated,
              sessionSettings: telemetry.sessionSettings });
          }
          v1Evidence?.observe(update);
          if (latestActivity && !execution.finishing) {
            const activity = latestActivity(update);
            if (activity) options.onActivity?.(activity);
          }
          if (!execution.finishing) {
            const rawUpdate = update as Record<string, unknown>;
            if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text" && update.content.text) {
              options.onThought?.(update.content.text);
            } else if (rawUpdate.sessionUpdate === "notice") {
              const notice = sanitizeSessionNotice(rawUpdate);
              if (notice) options.onNotice?.(notice);
            } else if (rawUpdate.sessionUpdate === "compaction_update") {
              const patch = sanitizeSessionCompaction(rawUpdate);
              if (patch && (compactions.has(patch.compactionId) || compactions.size < 16)) {
                const previous = compactions.get(patch.compactionId);
                const status = v2 && rawUpdate.status === null ? "in_progress" : patch.status ?? previous?.status ?? "in_progress";
                const summary = patch.summary !== undefined ? patch.summary : (previous?.summary ?? "");
                const error = patch.error === null ? undefined : (patch.error ?? previous?.error);
                compactions.set(patch.compactionId, { status, summary, ...(error ? { error } : {}) });
                options.onCompaction?.({
                  compactionId: patch.compactionId,
                  status,
                  ...(summary ? { summary } : {}),
                  ...(error ? { error } : {}),
                });
              }
            } else if (rawUpdate.sessionUpdate === "compaction_summary_chunk") {
              const compactionId = typeof rawUpdate.compactionId === "string" ? rawUpdate.compactionId.trim() : "";
              const content = rawUpdate.content as { type?: unknown; text?: unknown } | undefined;
              const chunk = content?.type === "text" && typeof content.text === "string" ? content.text : "";
              if (compactionId && compactionId.length <= 128 && chunk && (compactions.has(compactionId) || compactions.size < 16)) {
                const previous = compactions.get(compactionId) ?? { status: "in_progress", summary: "" };
                const remaining = compactionSummaryLimit - previous.summary.length;
                if (remaining > 0) {
                  previous.summary += chunk.slice(0, remaining);
                  compactions.set(compactionId, previous);
                  options.onCompaction?.({
                    compactionId,
                    status: previous.status,
                    ...(previous.summary ? { summary: previous.summary } : {}),
                    ...(previous.error ? { error: previous.error } : {}),
                  });
                }
              }
            }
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
    } finally {
      // Stop accepting new steers immediately, then let already-sent in-flight _session/steering
      // requests receive their outcome (e.g. promptRequired) before tearing down the adapter transport.
      options.onTurnHandle?.(undefined);
      if (pendingSteers.size > 0 && !execution.cancelSent && !options.signal?.aborted) {
        await Promise.race([
          Promise.allSettled([...pendingSteers]),
          delay(15_000, undefined, { signal: options.signal, ref: false }).catch(() => {}),
        ]);
      }
    }
    if (v2 && result.stopReason === "error" && "error" in result && result.error && typeof result.error === "object") {
      const { code, message, data } = result.error as { code?: number; message?: string; data?: unknown };
      if (typeof code === "number" && Number.isSafeInteger(code) && typeof message === "string") {
        throw new RequestError(code, message, data);
      }
    }
    if (v2 && result.stopReason === "error") throw new ToolFailure("工具未正常交付（error）");
    if (!execution.finishing) {
      execution.phase = "收尾";
      options.onStage?.("finishing");
    }
    const finalV2 = v2?.finish();
    if (finalV2) text = finalV2.text;
    if (execution.cancelSent && result.stopReason === "cancelled") throw new ToolAbortError("工具执行已中止");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (execution.approvalTimedOut && result.stopReason === "cancelled") throw new ToolFailure(approvalTimeoutMessage);
    if (result.stopReason !== "end_turn") throw new ToolFailure(`工具未正常交付（${result.stopReason}）`);
    const explicitCompactCommand = /^\s*\/compact(?:\s|$)/i.test(options.prompt);
    const completedCompaction = explicitCompactCommand && !text.trim()
      ? [...compactions.values()].findLast(item => item.status === "completed")
      : undefined;
    const deliveredText = text.trim() ? text
      : completedCompaction ? (completedCompaction.summary.trim() || "已完成上下文压缩。") : "";
    if (!deliveredText.trim()) throw new ToolFailure(execution.approvalTimedOut ? approvalTimeoutMessage : "工具未返回可交付文字");
    const deliveryEvidence = finalV2?.deliveryEvidence ?? v1Evidence?.finish();
    const diffCandidates = finalV2 ? finalV2.diffCandidates : options.collectDiffs ? v1Evidence?.finishDiffCandidates() : undefined;
    const resultEvidence = deliveryEvidence && (deliveryEvidence.files.length || deliveryEvidence.tests.length || deliveryEvidence.truncated)
      ? { deliveryEvidence } : {};
    const resultCandidates = diffCandidates ? { diffCandidates } : {};
    const messageBoundaries = finalV2?.messageBoundaries ? { messageBoundaries: finalV2.messageBoundaries } : text.trim() && reliableBoundaries && boundaries.length ? { messageBoundaries: boundaries } : {};
    forkPoints?.finishTurn();
    const points = collectForkPoints ? forkPoints?.snapshot(true) : undefined;
    const latestCursor = collectForkPoints
      ? points?.findLast(point => point.canFork)
      : forkPoints?.latestLegacy();
    const cursorResult = latestCursor ? { cursor: { cursorId: latestCursor.cursorId, position: latestCursor.position } } : {};
    deliveredParent = true;
    const delivered: ToolResult = { text: deliveredText,
      ...(sessionIdIsValid(session.sessionId) && (capabilities.sessionCapabilities?.resume || capabilities.loadSession) ? { sessionId: session.sessionId } : {}),
      ...resultEvidence, ...resultCandidates, ...messageBoundaries, ...cursorResult,
      ...(points ? { forkPoints: points } : {}) };
    if (subagents && (subagents.hasWork() || subagents.hadBackgroundWork() || options.signal?.aborted) && options.onParentDelivered) {
      execution.readerReady();
      const parentTelemetry = Object.keys(telemetry).length ? structuredClone(telemetry) : undefined;
      const persisted = Promise.resolve(options.onParentDelivered(delivered, parentTelemetry));
      execution.saveDelivered?.(delivered, persisted);
      await persisted;
      if (execution.finishing) return delivered;
      // The adapter may close stdout without exiting. No state update can arrive
      // after EOF; release child requests and let normal managed cleanup run.
      await Promise.race([subagents.wait(), execution.transportClosed!]);
    }
    return delivered;
  }).catch(error => {
    finishingRun = true;
    options.onTurnHandle?.(undefined);
    if (imageSettingsApplied && error instanceof Error) {
      error.message += "。发送图片前已应用本次会话设置";
    }
    throw error;
  }).finally(() => {
    finishingRun = true;
    options.onTurnHandle?.(undefined);
    options.onSubagentHandle?.(undefined);
    if (Object.keys(telemetry).length) options.onTelemetry?.(telemetry);
  });
}

export type SessionReader = {
  protocolVersion: 1 | 2;
  read(cursor?: string): Promise<{ events: SessionUpdateEvent[]; cursorId?: string }>;
  close(): Promise<void>;
};

export async function openSessionReader(tool: ToolCommand, options: SessionOptions & { sessionId: string; signal?: AbortSignal }): Promise<SessionReader> {
  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
  const ready = Promise.withResolvers<SessionReader>();
  const done = Promise.withResolvers<void>();
  let events: SessionUpdateEvent[] | undefined;
  let eventBytes = 0;
  let allowedSessions = new Set([options.sessionId]);
  let batchSessions = new Set(allowedSessions);
  let overflow = false;
  let closed = false;
  let pending = false;
  let closeResult: Promise<void> | undefined;
  const operation = withAgent(tool, {
    ...options, signal, clientCapabilities: { session: { cursors: {} } },
    consumeRawSessionUpdates: true,
    onRawUpdate(sessionId, update) {
      if (!events || !batchSessions.has(sessionId)) return;
      if (update.sessionUpdate === "subagent_update" && sessionIdIsValid(update.sessionId)) batchSessions.add(update.sessionId);
      eventBytes += Buffer.byteLength(JSON.stringify(update));
      if (eventBytes > 32 * 1024 * 1024 || events.length >= 50_000) { overflow = true; return; }
      events.push({ sessionId, update });
    },
  }, async (agent, capabilities, execution) => {
    if (!execution.sessionReadSupported) throw new ToolFailure("工具不支持只读会话");
    if (!capabilities.sessionCapabilities?.list) throw new ToolFailure("工具不支持验证所选会话");
    await validateListedSession(agent, execution, execution.cwd, options.previousCwd, { sessionId: options.sessionId });
    execution.workspace.check();
    execution.readerReady();
    ready.resolve({
      protocolVersion: execution.protocolVersion,
      async read(cursor?: string) {
        if (closed || signal.aborted || execution.finishing) throw new ToolFailure("只读会话已关闭");
        if (pending) throw new ToolFailure("已有读取请求正在处理");
        execution.workspace.check();
        pending = true;
        events = [];
        batchSessions = cursor ? new Set(allowedSessions) : new Set([options.sessionId]);
        eventBytes = 0;
        overflow = false;
        const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]);
        try {
          const response: unknown = await agent.request("_session/read", { sessionId: options.sessionId, cwd: execution.cwd,
            replayFrom: cursor ? { type: "cursor", cursorId: cursor } : { type: "start" } }, { cancellationSignal: requestSignal, stopWaitingOnCancel: true });
          if (requestSignal.aborted) throw new ToolFailure("只读会话读取超时");
          execution.workspace.check();
          if (overflow) throw new ToolFailure("只读会话历史超出读取上限");
          if (!asRecord(response)) throw new ToolFailure("只读会话回复无效");
          allowedSessions = batchSessions;
          return { events, ...(typeof response.cursorId === "string" && response.cursorId.length > 0 ? { cursorId: response.cursorId } : {}) };
        } catch (error) {
          if (requestSignal.aborted) {
            lifetime.abort();
            done.resolve();
            if (requestSignal.reason?.name === "TimeoutError") throw new ToolFailure("只读会话读取超时");
          }
          throw error;
        } finally { pending = false; events = undefined; }
      },
      close() {
        if (!closeResult) {
          closed = true;
          if (pending) lifetime.abort();
          done.resolve();
          closeResult = operation.then(() => {}, error => {
            if (!(error instanceof ToolAbortError)) throw error;
          });
        }
        return closeResult;
      },
    });
    await done.promise;
  });
  void operation.catch(error => { closed = true; ready.reject(error); done.resolve(); });
  return ready.promise;
}

export function collectSessionForkPoints(events: readonly SessionUpdateEvent[], sessionId: string) {
  const cursors = new SessionCursors();
  for (const event of events) if (event.sessionId === sessionId) cursors.observe(event.update);
  cursors.finishTurn();
  return cursors.snapshot();
}
