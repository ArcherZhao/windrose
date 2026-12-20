import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DataUIPart, TextUIPart } from "ai";
import type { FastifyBaseLogger } from "fastify";
import { contextInstructionSuffix } from "../memory/dialects.ts";
import type { ProjectIdentity } from "../memory/types.ts";
import { FileReferenceBindingChanged } from "../project-file-references.ts";
import type { AcpAuthStatus, AcpQuotaStatus } from "../tools/acp-status.ts";
import {
  runTool, ToolAbortError, UnconfirmedExitError,
  type ActiveTurnHandle, type AvailableCommandSummary, type SessionCompactionSummary, type SessionCursorUpdate,
  type SessionNoticeSummary, type SteerResult, type ToolActivity, type ToolFailureStage, type ToolStage,
} from "../tools/adapter.ts";
import type { ManagedProcess } from "../tools/managed-execution.ts";
import type { LiveToolTelemetry, ToolTelemetry } from "../tools/telemetry.ts";
import { toolActivityLimit } from "../tools/tool-activity.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { createDispatchApproval, createDispatchElicitation } from "./dispatch-approvals.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { projectDirectoryBinding, type Project, type ProjectCatalog } from "./project-management.ts";
import type { createPushService } from "./push-service.ts";
import { parseReviewVerdict } from "./review-verdict-parser.ts";
import type { ServiceConfig } from "./service-config.ts";
import { captureWorktreeFingerprint, changedFingerprintPaths, worktreeFingerprintChanged,
  type PrivatePathCheck, type WorktreeFingerprint } from "./worktree-snapshot.ts";
import { retryBusy } from "./sqlite-retry.ts";
import { forkSessionScope, forkUnknownMessage, sameMemoryProjectIdentity, type Store } from "./store.ts";

const livePreviewLimit = 24 * 1024;
const liveThoughtLimit = 8 * 1024;
const liveNoticeLimit = 16;
const liveCompactionLimit = 16;
const liveSteerLimit = 32;
const livePartLimit = 128;
const maxConcurrentExecutions = 4;
const failureStages: readonly ToolFailureStage[] = ["starting", "creating_session", "resuming_session",
  "configuring_session", "running", "finishing"];
const contextIdentityChanged = "冻结的项目上下文归属已变更或无法核验，请重新预览后派发。";
const reviewWorkspaceChanged = "审稿的工作目录已变化，请重新发起审稿";

type ExecutionMemoryProject = { projectId: string; identity: ProjectIdentity; cwd: string };

type LivePart = (TextUIPart & { id: string; messageId: string }) |
  (DataUIPart<{ activity: Omit<ToolActivity, "id"> }> & { id: string }) |
  (DataUIPart<{ thought: { text: string } }> & { id: string }) |
  (DataUIPart<{ notice: SessionNoticeSummary }> & { id: string }) |
  (DataUIPart<{ compaction: SessionCompactionSummary }> & { id: string }) |
  (DataUIPart<{ steer: { text: string; at: string; truncated?: true } }> & { id: string });

type ProcessPart = LivePart | { type: "result-text"; id: string; start: number; end: number };
export type ProcessFeedback = { parts: ProcessPart[]; truncated?: true; activitiesTruncated?: true; steersTruncated?: true };

export type LiveDispatch = {
  taskId: string;
  assignmentId: string;
  toolId: string;
  stage: ToolStage;
  startedAt: string;
  revision: number;
  partsRevision: number;
  truncated: boolean;
  preview: string;
  activity?: ToolActivity;
  telemetry?: LiveToolTelemetry;
  session?: { projectId: string; toolId: string; scope: string; id: string };
  stopController?: AbortController;
  gracefulStopController?: AbortController;
  acpVersion?: 1 | 2;
  promptState?: string;
  promptStatus?: "pending" | "inserted" | "rejected";
  promptAcceptedAt?: string;
  messageEdits?: Map<string, { text: string; bytes: number; truncated: boolean }>;
  lastMessageIndex?: Partial<Record<"text" | "thought", number>>;
  messageEditsOmitted?: boolean;
  stopRequested?: true;
  turnHandle?: ActiveTurnHandle;
  steerInFlight?: Promise<unknown>;
  steerOutcomes?: Map<string, { digest: string; result: SteerResult; liveAppended?: true }>;
  approval?: ReturnType<typeof createDispatchApproval> & { projectId: string; toolId: string; objective: string };
  elicitation?: ReturnType<typeof createDispatchElicitation> & { projectId: string; toolId: string; objective: string };
  bytes: number;
  thoughtBytes: number;
  thoughtTruncated?: true;
  pendingSurrogate: string;
  pendingMessageId?: string;
  parts: LivePart[];
  activitiesTruncated?: true;
  steersTruncated?: true;
};

function appendLiveText(live: LiveDispatch, text: string, upstreamMessageId?: string | null) {
  if (!text || live.truncated) return;
  const requestedId = upstreamMessageId ? `acp:${upstreamMessageId}` : undefined;
  if (live.pendingSurrogate && live.pendingMessageId !== requestedId) {
    const pendingId = live.pendingMessageId;
    live.pendingSurrogate = "";
    appendLiveText(live, "�", pendingId?.slice(4));
    if (live.truncated) return;
  }
  const combined = live.pendingSurrogate + text;
  const last = combined.charCodeAt(combined.length - 1);
  live.pendingSurrogate = last >= 0xd800 && last <= 0xdbff ? combined.slice(-1) : "";
  live.pendingMessageId = requestedId;
  const end = combined.length - live.pendingSurrogate.length;
  const remaining = livePreviewLimit - live.bytes;
  let part = combined.slice(0, Math.min(end, remaining + 1));
  let bytes = Buffer.byteLength(part);
  if (bytes > remaining) {
    let chars = 0;
    bytes = 0;
    for (const char of part) {
      const size = Buffer.byteLength(char);
      if (bytes + size > remaining) break;
      chars += char.length;
      bytes += size;
    }
    part = part.slice(0, chars);
  }
  live.truncated = part.length < end;
  if (!part && !live.truncated) return;
  const lastPart = live.parts.at(-1);
  const messageId = requestedId ?? (lastPart?.type === "text" && lastPart.messageId.startsWith("local:")
    ? lastPart.messageId : `local:${live.parts.length}`);
  const merge = lastPart?.type === "text" && lastPart.messageId === messageId;
  if (!merge && live.parts.length >= livePartLimit) {
    live.truncated = true;
    live.revision++;
    return;
  }
  const content = live.truncated ? Buffer.from(part).toString("utf8") : part.toWellFormed();
  live.preview += content;
  if (content) {
    if (merge) live.parts[live.parts.length - 1] = { ...lastPart, text: lastPart.text + content };
    else live.parts.push({ type: "text", id: `text:${live.parts.length}`, messageId, text: content });
    live.partsRevision++;
  }
  live.bytes += bytes;
  live.revision++;
}

function boundedText(text: string, byteLimit: number) {
  const prefix = text.slice(0, byteLimit);
  const prefixBytes = Buffer.byteLength(prefix);
  if (prefixBytes <= byteLimit) {
    return { text: prefix, bytes: prefixBytes, truncated: prefix.length < text.length };
  }
  let bytes = 0;
  let length = 0;
  for (const char of prefix) {
    const size = Buffer.byteLength(char);
    if (bytes + size > byteLimit) break;
    bytes += size;
    length += char.length;
  }
  return { text: prefix.slice(0, length), bytes, truncated: length < text.length };
}

export function editLiveMessage(live: LiveDispatch, kind: "text" | "thought", messageId: string, text: string, replace: boolean) {
  // Keep untrusted upstream IDs out of oversized realtime snapshots. The namespace
  // also separates hashed IDs from literal IDs that resemble a hash.
  const longIdHash = messageId.length > 128 ? createHash("sha256").update(messageId, "utf16le").digest("hex") : undefined;
  const id = longIdHash ? `message:${kind}:hash:${longIdHash}` : `message:${kind}:id:${messageId}`;
  const edits = live.messageEdits ??= new Map();
  const previous = edits.get(id);
  if (!previous) {
    if (live.parts.length >= livePartLimit) {
      if (!live.messageEditsOmitted) {
        live.messageEditsOmitted = true;
        live.truncated = true;
        live.revision++;
      }
      return;
    }
    // Parts keep their first-seen positions, even when a message is cleared.
    (live.lastMessageIndex ??= {})[kind] = live.parts.length;
    live.parts.push(kind === "text" ? { type: "text", id, messageId: longIdHash ? `local:${longIdHash}` : `acp:${messageId}`, text: "" }
      : { type: "data-thought", id, data: { text: "" } });
  }
  const limit = kind === "text" ? livePreviewLimit : liveThoughtLimit;
  if (!replace && previous?.truncated) return;
  const wasTruncated = live.truncated;
  const index = live.lastMessageIndex?.[kind] ?? -1;
  const last = live.parts[index];
  const previousUnit = previous?.text.charCodeAt(previous.text.length - 1) ?? 0;
  const firstUnit = text.charCodeAt(0);
  const joinsSurrogatePair = previousUnit >= 0xd800 && previousUnit <= 0xdbff &&
    firstUnit >= 0xdc00 && firstUnit <= 0xdfff;

  // Text and thought have independent budgets. Later parts of another kind
  // don't affect this tail. Keep hidden bytes for later replacements.
  if (!replace && last?.id === id && !joinsSurrogatePair && !live.messageEditsOmitted) {
    const bytes = previous?.bytes ?? 0;
    const addition = boundedText(text, limit - bytes);
    edits.set(id, { text: (previous?.text ?? "") + addition.text, bytes: bytes + addition.bytes,
      truncated: addition.truncated });
    const textPart = last.type === "text";
    const remaining = textPart
      ? (live.truncated ? 0 : livePreviewLimit - live.bytes)
      : (live.thoughtTruncated ? 0 : liveThoughtLimit - live.thoughtBytes);
    const visible = boundedText(addition.text.toWellFormed(), remaining);
    const truncated = addition.truncated || visible.truncated;
    if (last.type === "text") {
      live.preview += visible.text;
      live.bytes += visible.bytes;
      live.truncated ||= truncated;
      if (visible.text) live.parts[index] = { ...last, text: last.text + visible.text };
    } else if (last.type === "data-thought") {
      live.thoughtBytes += visible.bytes;
      if (truncated) live.thoughtTruncated = true;
      if (visible.text) live.parts[index] = { ...last, data: { text: last.data.text + visible.text } };
    }
    if (visible.text) live.partsRevision++;
    if (visible.text || wasTruncated !== live.truncated) live.revision++;
    return;
  }

  edits.set(id, boundedText((replace ? "" : previous?.text ?? "") + text, limit));

  // Reproject after replacements, interleaved edits or a joined surrogate
  // pair. Earlier text can change the visible budget of later messages.
  live.preview = "";
  live.bytes = 0;
  live.thoughtBytes = 0;
  let textTruncated = false;
  let partsChanged = false;
  live.thoughtTruncated = undefined;
  live.parts = live.parts.map(part => {
    const edit = edits.get(part.id);
    if (!edit) return part;
    if (part.type === "text") {
      const visible = boundedText(edit.text.toWellFormed(), textTruncated ? 0 : livePreviewLimit - live.bytes);
      live.bytes += visible.bytes;
      live.preview += visible.text;
      textTruncated ||= edit.truncated || visible.truncated;
      if (part.text === visible.text) return part;
      partsChanged = true;
      return { ...part, text: visible.text };
    }
    if (part.type === "data-thought") {
      const visible = boundedText(edit.text.toWellFormed(), live.thoughtTruncated ? 0 : liveThoughtLimit - live.thoughtBytes);
      live.thoughtBytes += visible.bytes;
      if (edit.truncated || visible.truncated) live.thoughtTruncated = true;
      if (part.data.text === visible.text) return part;
      partsChanged = true;
      return { ...part, data: { text: visible.text } };
    }
    return part;
  });
  live.truncated = textTruncated || Boolean(live.messageEditsOmitted);
  if (partsChanged) live.partsRevision++;
  if (partsChanged || wasTruncated !== live.truncated) live.revision++;
}

function visibleLiveParts(parts: LivePart[]) {
  return parts.filter(part => part.type === "text" ? part.text.length > 0
    : part.type === "data-thought" ? part.data.text.length > 0 : true);
}

function appendLiveActivity(live: LiveDispatch, { id, ...activity }: ToolActivity) {
  live.activity = activity;
  const partId = id ? `tool:acp:${id}` : `tool:local:${live.parts.length}`;
  const index = live.parts.findIndex(part => part.id === partId);
  const part: LivePart = { type: "data-activity", id: partId, data: activity };
  if (index !== -1) {
    live.parts[index] = part;
    live.partsRevision++;
  } else if (live.parts.length < livePartLimit && live.parts.filter(item => item.type === "data-activity").length < toolActivityLimit) {
    live.parts.push(part);
    live.partsRevision++;
  } else {
    live.activitiesTruncated = true;
  }
  live.revision++;
}

function appendLiveThought(live: LiveDispatch, chunk: string) {
  if (!chunk || live.thoughtTruncated) return;
  const remaining = liveThoughtLimit - live.thoughtBytes;
  if (remaining <= 0) {
    live.thoughtTruncated = true;
    return;
  }
  let text = chunk.slice(0, remaining + 1);
  let bytes = Buffer.byteLength(text);
  if (bytes > remaining) {
    let chars = 0;
    bytes = 0;
    for (const char of text) {
      const size = Buffer.byteLength(char);
      if (bytes + size > remaining) break;
      chars += char.length;
      bytes += size;
    }
    text = text.slice(0, chars);
    live.thoughtTruncated = true;
  }
  const safe = text.toWellFormed();
  if (!safe) return;
  const lastPart = live.parts.at(-1);
  if (lastPart?.type === "data-thought") {
    live.parts[live.parts.length - 1] = { ...lastPart, data: { text: lastPart.data.text + safe } };
  } else {
    if (live.parts.length >= livePartLimit) {
      live.thoughtTruncated = true;
      return;
    }
    live.parts.push({ type: "data-thought", id: `thought:${live.parts.length}`, data: { text: safe } });
  }
  live.thoughtBytes += bytes;
  live.partsRevision++;
  live.revision++;
}

function appendLiveNotice(live: LiveDispatch, notice: SessionNoticeSummary) {
  if (live.parts.length >= livePartLimit || live.parts.filter(item => item.type === "data-notice").length >= liveNoticeLimit) return;
  live.parts.push({ type: "data-notice", id: `notice:${live.parts.length}`, data: notice });
  live.partsRevision++;
  live.revision++;
}

function appendLiveCompaction(live: LiveDispatch, compaction: SessionCompactionSummary) {
  const partId = `compaction:${compaction.compactionId}`;
  const index = live.parts.findIndex(part => part.id === partId);
  const part: LivePart = { type: "data-compaction", id: partId, data: compaction };
  if (index !== -1) {
    live.parts[index] = part;
    live.partsRevision++;
    live.revision++;
  } else if (live.parts.length < livePartLimit && live.parts.filter(item => item.type === "data-compaction").length < liveCompactionLimit) {
    live.parts.push(part);
    live.partsRevision++;
    live.revision++;
  }
}

export function appendLiveSteer(live: LiveDispatch, text: string, at = new Date().toISOString()) {
  if (!text) return;
  if (live.parts.length >= livePartLimit || live.parts.filter(item => item.type === "data-steer").length >= liveSteerLimit) {
    live.steersTruncated = true;
    live.revision++;
    return;
  }
  const truncated = text.length > 2000;
  live.parts.push({
    type: "data-steer",
    id: `steer:${live.parts.length}`,
    data: { text: truncated ? text.slice(0, 2000) : text, at, ...(truncated ? { truncated: true } : {}) },
  });
  live.partsRevision++;
  live.revision++;
}

function completedProcessFeedback({ parts, preview, truncated, activitiesTruncated, steersTruncated }: LiveDispatch,
  deliveredText?: string): ProcessFeedback | undefined {
  parts = visibleLiveParts(parts);
  const hasProcessParts = activitiesTruncated || steersTruncated || parts.some(part => part.type !== "text");
  const matchesResult = deliveredText?.startsWith(preview);
  const hasUndeliveredText = deliveredText === undefined ? truncated || parts.length > 0 : !matchesResult;
  if (!hasProcessParts && !hasUndeliveredText) return;
  // Keep activity/thought/notice positions without storing a second copy of the result prefix.
  let offset = 0;
  const processParts = matchesResult ? parts.map<ProcessPart>(part => {
    if (part.type !== "text") return part;
    const start = offset;
    offset += part.text.length;
    return { type: "result-text", id: part.id, start, end: offset };
  }) : parts;
  return {
    parts: processParts,
    ...(truncated ? { truncated: true } : {}),
    ...(activitiesTruncated ? { activitiesTruncated } : {}),
    ...(steersTruncated ? { steersTruncated } : {}),
  };
}

export type LiveProjection = "legacy" | "parts";

export function liveSnapshot(current: LiveDispatch, serverTime: string, projection: LiveProjection, knownRevision?: unknown,
  includeApproval = false) {
  const { assignmentId, stage, startedAt, revision, partsRevision, truncated, preview, parts, activity, telemetry,
    stopRequested, activitiesTruncated, steersTruncated, acpVersion, promptStatus, promptAcceptedAt, promptState } = current;
  const legacy = projection === "legacy";
  const unchanged = knownRevision === (legacy ? revision : partsRevision);
  const canSteer = Boolean(current.turnHandle?.steeringSupported && !stopRequested);
  return {
    assignmentId, stage, startedAt, revision, truncated, serverTime,
    ...(legacy ? {} : { partsRevision }),
    ...(activity ? { activity } : {}),
    ...(activitiesTruncated ? { activitiesTruncated } : {}),
    ...(steersTruncated ? { steersTruncated } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(stopRequested ? { stopRequested } : {}),
    ...(canSteer ? { canSteer: true } : {}),
    ...(acpVersion ? { acpVersion } : {}),
    ...(promptStatus ? { promptStatus } : {}),
    ...(promptAcceptedAt ? { promptAcceptedAt } : {}),
    ...(promptState ? { promptState } : {}),
    ...(includeApproval && !stopRequested && current.approval?.active() ? { approval: current.approval.notice } : {}),
    ...(!stopRequested && current.elicitation?.active() ? { elicitation: current.elicitation.notice } : {}),
    ...(unchanged ? {} : legacy ? { preview } : { parts: visibleLiveParts(parts) }),
  };
}

export function createDispatchRuntime({
  config, store, projects, push, execute, log, approvalEnabled,
  isClosing, isRemoteClosing, notifyTaskEvent, stopAfterStorageFailure, onSettled, memoryProjectIdentity, isPrivateReviewPath,
  onToolCommands, onToolAccountStatus,
}: {
  config: Pick<ServiceConfig, "tools" | "timeoutMs" | "codexGracefulStop" | "claudeGracefulStop" | "memory">;
  store: Store;
  projects: ProjectCatalog;
  push: ReturnType<typeof createPushService>;
  execute: typeof runTool;
  log: Pick<FastifyBaseLogger, "warn">;
  approvalEnabled: boolean | (() => boolean);
  isClosing: () => boolean;
  isRemoteClosing: () => boolean;
  notifyTaskEvent: (taskId: string, terminal?: LiveDispatch) => void;
  stopAfterStorageFailure: (error: unknown) => void;
  onSettled?: (taskId: string, unconfirmed?: boolean) => void;
  memoryProjectIdentity?: (project: Project) => ProjectIdentity | undefined;
  isPrivateReviewPath?: PrivatePathCheck;
  onToolCommands?: (projectId: string, toolId: string, commands: AvailableCommandSummary[]) => void;
  onToolAccountStatus?: (toolId: string, update: { auth?: AcpAuthStatus; quota?: AcpQuotaStatus }) => void;
}) {
  const live = new Map<string, LiveDispatch>();
  const executions = new Set<Promise<void>>();
  let scheduler: Promise<void> | undefined;
  let wakeRequested = false;

  function identifyForMemory(project: Project) {
    try { return memoryProjectIdentity?.(project); }
    catch { return undefined; }
  }

  function verifyMemoryProject(initial: ExecutionMemoryProject | undefined) {
    if (!initial) return undefined;
    try {
      const current = projects.requireActive(initial.projectId);
      if (realpathSync(current.cwd) !== initial.cwd) return undefined;
      return sameMemoryProjectIdentity(initial.identity, identifyForMemory(current)) ? initial.identity : undefined;
    } catch { return undefined; }
  }

  async function executeAssignment(assignment: NonNullable<ReturnType<Store["claim"]>>) {
    const { assignmentId } = assignment;
    const stopController = new AbortController();
    const current: LiveDispatch = {
      taskId: assignment.taskId, assignmentId, toolId: assignment.toolId, stage: "starting", startedAt: assignment.startedAt!,
      revision: 0, partsRevision: 0, truncated: false, preview: "", bytes: 0, thoughtBytes: 0, pendingSurrogate: "", parts: [], stopController,
    };
    live.set(assignmentId, current);
    const notify = () => notifyTaskEvent(assignment.taskId);
    const reportChange = () => { current.revision++; notify(); };
    notify();
    let accepting = true;
    let result: Awaited<ReturnType<typeof runTool>>;
    let lingering: readonly ManagedProcess[] | undefined;
    let scope: string;
    let telemetry: ToolTelemetry | undefined;
    let collectDiffs = false;
    let observedMemoryProject: ExecutionMemoryProject | undefined;
    let sentMemoryProject: ExecutionMemoryProject | undefined;
    let unresolvedFork = false;
    let resumeConflict = false;
    let timedOut = false;
    let promptRejection: { code: number; reason: string } | undefined;
    let pendingPromptWrite: Promise<void> | undefined;
    let pendingTerminalWrite: Promise<void> | undefined;
    function persistPromptResult(write: () => void) {
      if (pendingPromptWrite) return;
      // Start the bounded SQLite retry immediately, even for a long-running turn.
      // Settlement waits for this same write and storage failures follow the existing fatal path.
      pendingPromptWrite = retryBusy(write);
      void pendingPromptWrite.then(notify, stopAfterStorageFailure);
    }
    async function flushPromptEvidence() {
      // The fatal shutdown also waits for this execution before closing SQLite.
      // Drain both writes even if one has already failed.
      const results = await Promise.allSettled([pendingPromptWrite, pendingTerminalWrite]);
      for (const write of results) {
        if (write.status === "rejected") throw write.reason;
      }
    }
    function finishInteractions() {
      accepting = false;
      current.turnHandle = undefined;
      current.stopController = undefined;
      current.approval?.settle("cancel");
      current.elicitation?.settle({ action: "cancel" });
    }
    let reviewing = false;
    let fingerprintCwd: string | undefined;
    let reviewDirectories: readonly string[] | undefined;
    let verifyReviewWorkspace: (() => Promise<void>) | undefined;
    let preFingerprint: WorktreeFingerprint | null = null;
    async function reviewOutcome(text?: string) {
      if (!reviewing) return undefined;
      let post: WorktreeFingerprint | null = null;
      if (fingerprintCwd && preFingerprint) {
        try {
          await verifyReviewWorkspace?.();
          post = await captureWorktreeFingerprint(fingerprintCwd, isPrivateReviewPath, reviewDirectories);
          await verifyReviewWorkspace?.();
        } catch {
          // If a directory changed while reviewing, its current files are outside the frozen workspace.
          post = null;
        }
      }
      return {
        postFingerprint: preFingerprint && post && !worktreeFingerprintChanged(preFingerprint, post) ? preFingerprint.hash : post?.hash,
        mutatedPaths: preFingerprint && post ? changedFingerprintPaths(preFingerprint, post) : undefined,
        parsedVerdict: text === undefined ? undefined : parseReviewVerdict(text),
      };
    }
    function recordCheckpoint(checkpoint: Parameters<Store["recordExecutionCheckpoint"]>[1]) {
      if (!accepting) return;
      try {
        store.recordExecutionCheckpoint(assignmentId, checkpoint);
      } catch (error) {
        log.warn({ err: error, assignmentId }, "无法记录派发诊断");
      }
    }
    try {
      const reviewWorkspace = store.reviewWorkspace(assignmentId);
      reviewing = reviewWorkspace !== undefined;
      reviewDirectories = reviewWorkspace?.additional.map(({ cwd }) => cwd);
      const task = store.task(assignment.taskId);
      const project = projects.requireActive(task.projectId);
      const checkReviewPrimary = () => {
        if (reviewWorkspace && JSON.stringify(projectDirectoryBinding(project.cwd)) !== JSON.stringify(reviewWorkspace.primary)) {
          throw new ToolFailure(reviewWorkspaceChanged);
        }
      };
      const readAdditionalDirectories = async () => {
        const current = await projects.additionalDirectoriesForSession(project.id);
        if (reviewWorkspace && JSON.stringify(current.bindings) !== JSON.stringify(reviewWorkspace.additional)) {
          throw new ToolFailure(reviewWorkspaceChanged);
        }
        return current;
      };
      const tool = config.tools.find(tool => tool.id === assignment.toolId);
      if (!tool) throw new Error("工作机配置中已找不到本次派发所需的工具");
      if (execute === runTool && (tool.id === "codex" && config.codexGracefulStop === true ||
          tool.id === "claude" && config.claudeGracefulStop === true && tool.acpVersion !== 1)) {
        current.gracefulStopController = new AbortController();
      }
      const scopes = sessionScopes(project, tool);
      scope = scopes.scope;
      const session = store.assignmentSession(assignmentId);
      const { timeoutMs, collectDiffs: requestedDiffs, ...settings } = store.assignmentSettings(assignmentId) ?? {};
      collectDiffs = requestedDiffs === true && tool.id === "codex";
      const forkRoot = session?.forkFromAssignmentId;
      const validScopes = [scopes.scope, ...scopes.previousScopes].map(item => forkRoot ? forkSessionScope(item) : item);
      if (session && !validScopes.includes(session.scope)) {
        throw new Error("会话所属的项目目录或工具配置已变更");
      }
      const attempt = forkRoot ? store.forkAttempt(forkRoot) : undefined;
      if (attempt && !attempt.branchSessionId) throw new Error(forkUnknownMessage);
      const fork = forkRoot && !attempt ? {
        onRequest: () => {
          store.beginFork(forkRoot, assignmentId);
          unresolvedFork = true;
        },
        onCreated: (branchSessionId: string) => {
          store.recordFork(forkRoot, assignmentId, branchSessionId);
          unresolvedFork = false;
          schedule();
        },
      } : undefined;
      const requestedSessionId = attempt?.branchSessionId ?? session?.requestedSessionId;
      const markLiveSession = (id: string) => { current.session = { projectId: project.id, toolId: tool.id, scope, id }; };
      if (requestedSessionId && !fork) markLiveSession(requestedSessionId);
      const resume = session && requestedSessionId ? {
        sessionId: requestedSessionId,
        previouslyDelivered: Boolean(forkRoot ? session.forkDeliveredFromAssignmentId : session.resumeFromAssignmentId) &&
          !attempt?.branchSessionId,
        requireListed: Boolean(forkRoot) || !session.resumeFromAssignmentId ||
          !store.hasLocallyStartedSession(task.taskId, tool.id, requestedSessionId,
            session.resumeFromAssignmentId, scopes),
        ...(session.forkCursorId && !attempt?.branchSessionId ? { cursorId: session.forkCursorId } : {}),
      } : undefined;
      const image = store.assignmentImage(assignmentId);
      const fileReferences = store.assignmentFileReferences(assignmentId);
      if (fileReferences && (fileReferences.fileReferenceBinding.workstationUuid !== store.memoryIdentity().workstationUuid ||
        fileReferences.fileReferenceBinding.projectId !== project.id)) {
        throw new ToolFailure(new FileReferenceBindingChanged().message, false, "starting");
      }
      const context = store.frozenContextForExecution(assignmentId);
      const projectIdentity = identifyForMemory(project);
      if (context?.unverifiedProjectMemory || (context?.projectProof &&
          !sameMemoryProjectIdentity(context.projectProof, projectIdentity))) {
        throw new ToolFailure(contextIdentityChanged, false, "starting");
      }
      if (projectIdentity) {
        observedMemoryProject = { projectId: project.id, identity: projectIdentity, cwd: realpathSync(project.cwd) };
        store.recordAssignmentMemoryProject(assignmentId, projectIdentity);
      }
      if (reviewing) {
        verifyReviewWorkspace = async () => {
          if (reviewDirectories?.length) (await readAdditionalDirectories()).assertCurrent();
          checkReviewPrimary();
        };
        await verifyReviewWorkspace();
        fingerprintCwd = project.cwd;
        preFingerprint = await captureWorktreeFingerprint(fingerprintCwd, isPrivateReviewPath, reviewDirectories);
        if (preFingerprint) await retryBusy(() => store.recordReviewStart(assignmentId, preFingerprint!.hash));
        stopController.signal.throwIfAborted();
        if (current.stopRequested) throw new DOMException("已手动停止执行", "AbortError");
      }
      const wrappedInstruction = Boolean(context?.includedCount && (context.mode === "new" || context.mode === "handoff"));
      const executionToken = execute === runTool ? randomUUID() : undefined;
      if (executionToken) await retryBusy(() => store.recordExecutionCheckpoint(assignmentId, { executionToken }));
      result = await execute(tool, {
        toolId: tool.id,
        assignmentId,
        onProtocol: version => {
          if (!accepting) return;
          store.recordAcpVersion(assignmentId, version);
          current.acpVersion = version;
          reportChange();
        },
        cwd: project.cwd, previousCwd: project.previousCwd,
        executionToken,
        additionalDirectories: readAdditionalDirectories,
        ...(reviewing && { onSessionWorkspace: (directories: readonly string[]) => {
          checkReviewPrimary();
          if (JSON.stringify(directories) !== JSON.stringify(reviewDirectories ?? [])) {
            throw new ToolFailure(reviewWorkspaceChanged);
          }
        } }),
        prompt: context?.compiledPrompt ?? (resume ? assignment.instruction : store.prompt(assignment, task.objective)),
        resume,
        ...(fork ? { fork } : {}),
        timeoutMs: timeoutMs ?? config.timeoutMs,
        unlimitedExecution: true,
        signal: stopController.signal,
        gracefulStopSignal: current.gracefulStopController?.signal,
        settings,
        ...(collectDiffs ? { collectDiffs: true } : {}),
        ...(image ? { image } : {}),
        ...(fileReferences ? {
          fileReferences: { ...fileReferences, instructionSuffix: contextInstructionSuffix(tool.id, wrappedInstruction) },
        } : {}),
        onSpawn: (pid, identity) => {
          store.setPid(assignmentId, pid, identity);
          recordCheckpoint({ stage: "starting" });
        },
        onObservedProcesses: async processes => {
          if (executionToken) await retryBusy(() => store.replaceExecutionProcesses(assignmentId, executionToken, "active", processes));
        },
        onTimeout: () => {
          timedOut = true;
          return retryBusy(() => store.recordTimeoutStop(assignmentId));
        },
        onSession: sessionId => {
          store.setExecutionSession(assignmentId, sessionId, scope);
          markLiveSession(sessionId);
          notify();
        },
        onReady: () => { store.setRunning(assignmentId); notify(); },
        onPromptAttempt: (cwd, sessionId) => {
          const candidate = observedMemoryProject && (!cwd || observedMemoryProject.cwd === cwd) ? observedMemoryProject : undefined;
          const proof = verifyMemoryProject(candidate);
          sentMemoryProject = proof ? candidate : undefined;
          observedMemoryProject = sentMemoryProject;
          if (context?.projectProof && !sentMemoryProject) {
            throw new ToolFailure(contextIdentityChanged, false, "configuring_session");
          }
          store.recordPromptAttempt(assignmentId, proof ?? null, sessionId);
          if (current.acpVersion === 2) {
            current.promptStatus = "pending";
            reportChange();
          }
        },
        onPromptSent: observed => {
          try {
            store.recordPromptSent(assignmentId, observed);
            notify();
          } catch (error) {
            log.warn({ err: error, assignmentId }, "无法记录指令发送时间");
          }
        },
        onPromptAccepted: messageId => {
          if (!accepting || pendingPromptWrite) return;
          const acceptedAt = new Date().toISOString();
          persistPromptResult(() => store.recordPromptAccepted(assignmentId, messageId, acceptedAt));
          current.promptStatus = "inserted";
          current.promptAcceptedAt = acceptedAt;
          reportChange();
        },
        onPromptRejected: (code, reason) => {
          if (!accepting || pendingPromptWrite) return;
          promptRejection = { code, reason };
          persistPromptResult(() => store.recordPromptRejected(assignmentId, code, reason));
          current.promptStatus = "rejected";
          reportChange();
        },
        onPromptState: state => {
          if (!accepting || current.promptState === state) return;
          current.promptState = state;
          reportChange();
        },
        onPromptTerminal: stopReason => {
          if (!accepting) return;
          current.turnHandle = undefined;
          if (current.acpVersion !== 2 || !current.stopRequested) {
            current.approval?.settle("cancel");
            current.elicitation?.settle({ action: "cancel" });
          }
          if (current.acpVersion === 2) {
            if (!pendingTerminalWrite) {
              pendingTerminalWrite = retryBusy(() => store.recordExecutionCheckpoint(assignmentId, { stage: "finishing", stopReason }));
              void pendingTerminalWrite.then(notify, stopAfterStorageFailure);
            }
          } else recordCheckpoint({ stage: "finishing", stopReason });
        },
        approvalPolicy: { allowPersistentOptions: config.allowPersistentToolApprovals === true },
        isApprovalAvailable: typeof approvalEnabled === "function" ? approvalEnabled : undefined,
        onApproval: !reviewing && approvalEnabled !== false ? (details, signal) => {
          if (!accepting || typeof approvalEnabled === "function" && !approvalEnabled() ||
              isClosing() || isRemoteClosing() || current.stopRequested || signal.aborted || current.approval) {
            return Promise.resolve("cancel");
          }
          const approval = createDispatchApproval(details, signal, () => {
            current.approval = undefined;
            push.cancelApproval(approval.notice.requestId);
            reportChange();
          });
          current.approval = { ...approval, projectId: project.id, toolId: tool.id, objective: task.objective.slice(0, 240).toWellFormed() };
          reportChange();
          push.queueApproval({ requestId: approval.notice.requestId, assignmentId, taskId: assignment.taskId,
            expiresAt: approval.expiresAt }, approval.active);
          return approval.promise;
        } : undefined,
        onElicitation: !reviewing ? (details, signal) => {
          if (!accepting || isClosing() || current.stopRequested || signal.aborted || current.elicitation) {
            return Promise.resolve({ action: "cancel" });
          }
          const elicitation = createDispatchElicitation(details, signal, () => {
            current.elicitation = undefined;
            reportChange();
          });
          current.elicitation = { ...elicitation, projectId: project.id, toolId: tool.id, objective: task.objective.slice(0, 240).toWellFormed() };
          reportChange();
          return elicitation.promise;
        } : undefined,
        onTurnHandle: !reviewing ? handle => {
          if (!accepting) {
            current.turnHandle = undefined;
            return;
          }
          current.turnHandle = handle;
          reportChange();
        } : undefined,
        onCursor: !reviewing ? (_cursor: SessionCursorUpdate) => {
          // Declaring onCursor enables clientCapabilities.session.cursors; final cursor is returned on completion.
        } : undefined,
        onStage: stage => {
          if (accepting && current.stage !== stage) {
            current.stage = stage;
            if (stage === "creating_session" || stage === "resuming_session") {
              recordCheckpoint({ stage });
            }
            reportChange();
          }
        },
        onMessageEdit: (kind, messageId, text, replace) => {
          if (!accepting) return;
          const revision = current.revision;
          editLiveMessage(current, kind, messageId, text, replace);
          if (current.revision !== revision) notify();
        },
        onVisibleText: (chunk, messageId) => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveText(current, chunk, messageId);
          if (current.revision !== revision) notify();
        },
        onThought: chunk => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveThought(current, chunk);
          if (current.revision !== revision) notify();
        },
        onSessionInfo: ({ title }) => {
          if (!accepting || !title) return;
          try {
            if (store.setAutoTaskTitle(assignment.taskId, title)) notifyTaskEvent(assignment.taskId);
          } catch (error) {
            log.warn({ err: error, assignmentId }, "无法更新自动会话标题");
          }
        },
        onAvailableCommands: commands => {
          if (!accepting) return;
          onToolCommands?.(project.id, tool.id, commands);
        },
        onNotice: notice => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveNotice(current, notice);
          if (current.revision !== revision) notify();
        },
        onCompaction: compaction => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveCompaction(current, compaction);
          if (current.revision !== revision) notify();
        },
        onAuthStatusUpdate: status => {
          onToolAccountStatus?.(tool.id, { auth: status });
        },
        onQuotaStatusUpdate: status => {
          onToolAccountStatus?.(tool.id, { quota: status });
        },
        onActivity: activity => { if (accepting) { appendLiveActivity(current, activity); notify(); } },
        onActivitiesTruncated: () => {
          if (!accepting || current.activitiesTruncated) return;
          current.activitiesTruncated = true;
          reportChange();
        },
        onLiveTelemetry: sample => { if (accepting) { current.telemetry = sample; reportChange(); } },
        onTelemetry: sample => { if (accepting) telemetry = sample; },
        onResumeFailure: diagnostic => {
          if (!accepting) return;
          resumeConflict = diagnostic.kind === "thread_active_writer" &&
            (diagnostic.method === "session/resume" || diagnostic.method === "session/load");
          console.warn(JSON.stringify({ event: "acp_resume_failed", at: new Date().toISOString(), assignmentId, ...diagnostic }));
        },
      });
    } catch (error) {
      // A delivered turn whose background processes outlived it keeps its answer;
      // the session stays occupied (needs_check) until they exit or the operator releases it.
      if (error instanceof UnconfirmedExitError && error.delivered !== undefined && !current.stopRequested && !unresolvedFork) {
        result = error.delivered as typeof result;
        lingering = error.descendantIdentities;
      } else {
        finishInteractions();
        await flushPromptEvidence();
        const failure = error as { mayStillBeRunning?: boolean; requiresCheck?: boolean; stage?: ToolFailureStage } | null;
        const resultUnknown = !promptRejection && error instanceof ToolFailure && error.processCleanupConfirmed && error.requiresCheck;
        const unconfirmed = Boolean(failure?.mayStillBeRunning ||
          (failure?.requiresCheck && !(error instanceof ToolFailure && error.processCleanupConfirmed)));
        const failureStage = failure?.stage && failureStages.includes(failure.stage) ? failure.stage : undefined;
        // An accepted manual stop (202) takes precedence over a timeout or another failure that
        // raced it, as in recovery, which settles stop_requested = 1 as interrupted.
        const stopped = current.stopRequested || stopController.signal.aborted &&
          (error instanceof ToolAbortError || (error instanceof Error && error.name === "AbortError"));
        let message = error instanceof Error ? error.message : "工具执行失败";
        if (promptRejection && !stopped) {
          message = `工具拒绝指令（${promptRejection.code}）：${promptRejection.reason}`;
          if (unconfirmed) message += "。暂无法确认旧执行是否完全停止";
        }
        if (stopped) {
          message = current.stopRequested ? "已手动停止执行" : "工作机关闭时已停止执行";
          if (unconfirmed) message += "，暂无法确认旧执行是否完全停止";
        }
        if (unresolvedFork) message = error instanceof UnconfirmedExitError
          ? `${error.message}。${forkUnknownMessage}` : forkUnknownMessage;
        if (resultUnknown) message += current.promptStatus === "inserted"
          ? "。旧执行已停止，指令已加入会话，运行结果未知"
          : current.acpVersion === 2 ? "。旧执行已停止，指令是否加入会话未知" : "。旧执行已停止，本轮结果未知";
        const outcome = await reviewOutcome();
        await retryBusy(() => {
          store.fail(assignmentId, message.slice(0, 4_096), unconfirmed, telemetry, failureStage,
            stopped && (!resultUnknown || current.stopRequested) ? "interrupted" : "failed",
            resumeConflict, verifyMemoryProject(observedMemoryProject) ?? null, outcome,
            completedProcessFeedback(current), resultUnknown, error instanceof UnconfirmedExitError ? error.descendantIdentities : undefined, timedOut);
          live.delete(assignmentId);
        });
        notifyTaskEvent(assignment.taskId, current);
        onSettled?.(assignment.taskId, unconfirmed);
        push.wake();
        return;
      }
    }
    finishInteractions();
    await flushPromptEvidence();
    const session = result.sessionId ? { id: result.sessionId, scope } : undefined;
    const outcome = await reviewOutcome(result.text);
    await retryBusy(() => {
      store.succeed(assignmentId, result.text, session, telemetry, result.deliveryEvidence, result.messageBoundaries,
        collectDiffs ? result.diffCandidates : undefined, verifyMemoryProject(sentMemoryProject) ?? null,
        config.memory?.enabled !== false, outcome, completedProcessFeedback(current, result.text), lingering, result.cursor);
      live.delete(assignmentId);
    });
    notifyTaskEvent(assignment.taskId, current);
    onSettled?.(assignment.taskId, lingering !== undefined);
    push.wake();
  }

  async function drain() {
    while (!isClosing() && executions.size < maxConcurrentExecutions) {
      const assignment = await retryBusy(() => isClosing() ? undefined : store.claim(execute === runTool));
      if (!assignment || isClosing()) return;
      const execution = executeAssignment(assignment).catch(stopAfterStorageFailure).finally(() => {
        executions.delete(execution);
        schedule();
      });
      executions.add(execution);
    }
  }

  function schedule() {
    if (isClosing()) return;
    wakeRequested = true;
    if (scheduler) return;
    scheduler = Promise.resolve().then(() => {
      wakeRequested = false;
      return drain();
    }).catch(stopAfterStorageFailure).finally(() => {
      scheduler = undefined;
      if (wakeRequested) schedule();
    });
  }

  function requestStop(current: LiveDispatch | undefined) {
    if (current?.stopController && !current.stopRequested) {
      current.stopRequested = true;
      current.turnHandle = undefined;
      if (!(current.acpVersion === 2 && current.gracefulStopController)) {
        current.approval?.settle("cancel");
        current.elicitation?.settle({ action: "cancel" });
      } else if (current.approval) {
        push.cancelApproval(current.approval.notice.requestId);
      }
      current.revision++;
      notifyTaskEvent(current.taskId);
      (current.gracefulStopController ?? current.stopController).abort();
    }
  }

  function cancelApprovals() {
    for (const current of live.values()) {
      current.approval?.settle("cancel");
      current.elicitation?.settle({ action: "cancel" });
    }
  }

  function abort() {
    for (const current of live.values()) {
      current.turnHandle = undefined;
      current.approval?.settle("cancel");
      current.elicitation?.settle({ action: "cancel" });
      current.stopController?.abort();
    }
  }

  async function waitForIdle() {
    await scheduler;
    await Promise.all(executions);
  }

  return { assignments: live as ReadonlyMap<string, LiveDispatch>, schedule, requestStop, cancelApprovals, abort, waitForIdle };
}
