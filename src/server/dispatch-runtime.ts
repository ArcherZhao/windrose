import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { FastifyBaseLogger } from "fastify";
import { isUuid4 } from "../memory/project-key.ts";
import { contextInstructionSuffix } from "../memory/dialects.ts";
import type { ProjectIdentity } from "../memory/types.ts";
import { FileReferenceBindingChanged } from "../project-file-references.ts";
import type { AcpAuthStatus, AcpQuotaStatus } from "../tools/acp-status.ts";
import {
  runTool, ToolAbortError, UnconfirmedExitError,
  type ActiveTurnHandle, type AvailableCommandSummary, type SessionCompactionSummary,
  type SessionNoticeSummary, type SubagentSnapshot, type ToolActivity, type ToolFailureStage, type ToolStage,
} from "../tools/adapter.ts";
import { DispatchTiming } from "../tools/dispatch-timing.ts";
import type { SessionWorkspaceBinding, ToolWorkspace } from "../tools/tool-workspace.ts";
import type { ManagedProcess } from "../tools/managed-execution.ts";
import type { LiveToolTelemetry, ToolTelemetry } from "../tools/telemetry.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { assertPaExecutionSnapshot, assertPaSessionWorkspace, assertPaSessionMode, paContinuationUnverified, paContinuationRewound, paExecutionChanged } from "./pa-execution.ts";
import { recordPaSessionRewind } from "./pa-continuation.ts";
import { createDispatchApproval, createDispatchElicitation } from "./dispatch-approvals.ts";
import { sessionScopes } from "./dispatch-session.ts";
import type { BackgroundOutcome, LivePart, ProcessFeedback, ProcessPart } from "./process-feedback.ts";
import { projectDirectoryBinding, type Project, type ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import type { createPushService } from "./push-service.ts";
import { parseReviewVerdict } from "./review-verdict-parser.ts";
import { defaultBackgroundWorkTimeoutMs, type ServiceConfig } from "./service-config.ts";
import { captureWorktreeFingerprint, changedFingerprintPaths, worktreeFingerprintChanged,
  type PrivatePathCheck, type WorktreeFingerprint } from "./worktree-snapshot.ts";
import { retryBusy } from "./sqlite-retry.ts";
import { forkRejectedMessage, forkSessionScope, forkUnknownMessage, sameMemoryProjectIdentity, type Store } from "./store.ts";

const livePreviewLimit = 24 * 1024;
const liveThoughtLimit = 8 * 1024;
const liveNoticeLimit = 16;
const liveCompactionLimit = 16;
const liveSteerLimit = 32;
export const taskLivePartsByteLimit = 4 * 1024 * 1024;
const maxConcurrentExecutions = 4;
const failureStages: readonly ToolFailureStage[] = ["starting", "creating_session", "resuming_session",
  "configuring_session", "running", "finishing"];
const contextIdentityChanged = "冻结的项目上下文归属已变更或无法核验，请重新预览后派发。";
const reviewWorkspaceChanged = "审稿的工作目录已变化，请重新发起审稿";

type ExecutionMemoryProject = { projectId: string; identity: ProjectIdentity; cwd: string };

export type PartsPatch = { base: number; length: number; upserts: { index: number; part: LivePart }[] };

type Interaction<T> = T & { childKey?: string; projectId: string; toolId: string; objective: string };
type ParentNotification = {
  generation: number;
  requestId: string;
  fingerprint?: string;
  outcome: "sending" | "injected" | "unknown" | "failed" | "unavailable";
};

export type LiveDispatch = {
  progress?: { executionId: string; lastProgressAt: number };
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
  textEditsOmitted?: boolean;
  stopRequested?: true;
  workspace?: ToolWorkspace;
  turnHandle?: ActiveTurnHandle;
  steerInFlight?: Promise<unknown>;
  appendUncertain?: true;
  // Set once this turn has accepted supplements, so a pause is told apart from a tool that never does.
  appendSupported?: true;
  submitAppend?: (actor: string, requestId: string, target: string, queuedAssignmentId: string) =>
    ReturnType<Store["beginQueuedAppend"]>["receipt"];
  approvals?: Map<string, Interaction<ReturnType<typeof createDispatchApproval>>>;
  elicitations?: Map<string, Interaction<ReturnType<typeof createDispatchElicitation>>>;
  subagents?: SubagentSnapshot[];
  subagentsRevision?: number;
  subagentHandle?: { cancel(childKey: string, generation: number): Promise<boolean> };
  cancelling?: Map<string, number>;
  parentNotifications?: Map<string, ParentNotification>;
  unconfirmedCancels?: Map<string, number>;
  parentEnded?: boolean;
  parentDelivered?: boolean;
  deliveredText?: string;
  backgroundCount?: number;
  backgroundTimedOut?: true;
  // The only source of the persisted background outcome. Every process feedback write includes it.
  background?: BackgroundOutcome;
  bytes: number;
  thoughtBytes: number;
  thoughtTruncated?: true;
  pendingSurrogate: string;
  pendingMessageId?: string;
  parts: LivePart[];
  partRevisions?: number[];
  partIndex?: Map<string, number>;
  partBytes?: number[];
  partsBytes?: number;
  noticeCount?: number;
  compactionCount?: number;
  steerCount?: number;
  taskPartsBytes?: () => number;
  partsByteLimit?: number;
  activitiesTruncated?: true;
  steersTruncated?: true;
};

// Only expose timing and identity to the PA. Keep the dispatch's original
// preview, activity and child snapshots as the sole source of comparisons.
export function dispatchProgress(current: LiveDispatch | undefined) {
  if (!current) return undefined;
  if (current.stopRequested || !current.stopController || current.stopController.signal.aborted ||
      current.parentEnded || current.parentDelivered || current.stage === "finishing" ||
      current.promptStatus === "rejected" || current.promptState === "idle") return null;
  if (current.promptState === "unknown") return undefined;
  if (!current.progress) return null;
  // A mirrored request may have no local form. Keep monitoring running siblings.
  const children = current.subagents;
  const childBlocked = children?.some(child => child.state === "requires_action") &&
    !children.some(child => child.state === "running");
  const waiting = current.promptState === "requires_action" || childBlocked ||
    Boolean(current.approvals?.size || current.elicitations?.size);
  return { ...current.progress, waiting };
}

function markProgress(current: LiveDispatch) {
  if (current.progress) current.progress.lastProgressAt = Date.now();
}

function childProgressChanged(previous: Map<string, SubagentSnapshot>, children: SubagentSnapshot[]) {
  if (previous.size !== children.length) return true;
  return children.some(child => {
    const prior = previous.get(child.childKey);
    if (!prior || prior.generation !== child.generation || prior.state !== child.state ||
        prior.text !== child.text || prior.stopReason !== child.stopReason) return true;
    const before = prior.activities ?? [];
    const after = child.activities ?? [];
    return before.length !== after.length || after.some((activity, index) =>
      activity.id !== before[index].id || activity.status !== before[index].status);
  });
}

function partByteSize(part: LivePart) {
  return Buffer.byteLength(JSON.stringify(part)) + 1;
}

// Exact UTF-8 JSON byte delta for appending a well-formed string chunk onto an existing JSON string field.
function jsonStringDeltaBytes(chunk: string) {
  return Buffer.byteLength(JSON.stringify(chunk)) - 2;
}

function syncPartTracking(live: LiveDispatch) {
  const index = live.partIndex ??= new Map();
  const revisions = live.partRevisions ??= [];
  const sizes = live.partBytes ??= [];
  if (revisions.length !== live.parts.length || sizes.length !== live.parts.length || (live.parts.length > 0 && index.size === 0)) {
    index.clear();
    let total = 0;
    let notices = 0;
    let compactions = 0;
    let steers = 0;
    for (let i = 0; i < live.parts.length; i++) {
      const part = live.parts[i];
      index.set(part.id, i);
      if (revisions[i] === undefined) revisions[i] = live.partsRevision;
      if (sizes[i] === undefined) sizes[i] = partByteSize(part);
      total += sizes[i];
      if (part.type === "data-notice") notices++;
      else if (part.type === "data-compaction") compactions++;
      else if (part.type === "data-steer") steers++;
    }
    revisions.length = live.parts.length;
    sizes.length = live.parts.length;
    live.partsBytes = total;
    live.noticeCount = notices;
    live.compactionCount = compactions;
    live.steerCount = steers;
  }
  return { index, revisions, sizes };
}

function currentTaskPartsBytes(live: LiveDispatch) {
  return live.taskPartsBytes ? live.taskPartsBytes() : (live.partsBytes ?? 0);
}

function canAddPartBytes(live: LiveDispatch, delta: number) {
  return delta <= 0 || currentTaskPartsBytes(live) + delta <= (live.partsByteLimit ?? taskLivePartsByteLimit);
}

function pushLivePart(live: LiveDispatch, part: LivePart, bumpRevision: boolean) {
  const { index, revisions, sizes } = syncPartTracking(live);
  const size = partByteSize(part);
  if (!canAddPartBytes(live, size)) return false;
  const position = live.parts.length;
  live.parts.push(part);
  index.set(part.id, position);
  sizes.push(size);
  live.partsBytes = (live.partsBytes ?? 0) + size;
  if (part.type === "data-notice") live.noticeCount = (live.noticeCount ?? 0) + 1;
  else if (part.type === "data-compaction") live.compactionCount = (live.compactionCount ?? 0) + 1;
  else if (part.type === "data-steer") live.steerCount = (live.steerCount ?? 0) + 1;
  if (bumpRevision) live.partsRevision++;
  // An unbumped placeholder gets partsRevision + 1 so any later patch includes it without holes.
  revisions.push(bumpRevision ? live.partsRevision : live.partsRevision + 1);
  return true;
}

function popLivePart(live: LiveDispatch) {
  const { index, revisions, sizes } = syncPartTracking(live);
  const removed = live.parts.pop();
  if (!removed) return;
  revisions.pop();
  const size = sizes.pop() ?? 0;
  live.partsBytes = Math.max(0, (live.partsBytes ?? 0) - size);
  if (index.get(removed.id) === live.parts.length) index.delete(removed.id);
  if (removed.type === "data-notice") live.noticeCount = Math.max(0, (live.noticeCount ?? 0) - 1);
  else if (removed.type === "data-compaction") live.compactionCount = Math.max(0, (live.compactionCount ?? 0) - 1);
  else if (removed.type === "data-steer") live.steerCount = Math.max(0, (live.steerCount ?? 0) - 1);
}

function replaceLivePart(live: LiveDispatch, position: number, part: LivePart, bumpRevision: boolean, checkLimit = false, byteDelta?: number) {
  const { index, revisions, sizes } = syncPartTracking(live);
  const delta = byteDelta !== undefined ? byteDelta : partByteSize(part) - sizes[position];
  if (checkLimit && !canAddPartBytes(live, delta)) return false;
  live.parts[position] = part;
  index.set(part.id, position);
  sizes[position] = sizes[position] + delta;
  live.partsBytes = (live.partsBytes ?? 0) + delta;
  if (bumpRevision) live.partsRevision++;
  revisions[position] = live.partsRevision;
  return true;
}

export function snapshotPartRevisions(current: LiveDispatch) {
  return syncPartTracking(current).revisions.slice();
}

export function buildPartsPatch(parts: readonly LivePart[], partRevisions: readonly number[], base: number): PartsPatch {
  const upserts: { index: number; part: LivePart }[] = [];
  for (let index = 0; index < parts.length; index++) {
    if ((partRevisions[index] ?? 0) > base) upserts.push({ index, part: parts[index] });
  }
  return { base, length: parts.length, upserts };
}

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
  const content = live.truncated ? Buffer.from(part).toString("utf8") : part.toWellFormed();
  if (content) {
    const nextPart: LivePart = merge
      ? { ...lastPart, text: lastPart.text + content }
      : { type: "text", id: `text:${live.parts.length}`, messageId, text: content };
    const written = merge
      ? replaceLivePart(live, live.parts.length - 1, nextPart, true, true, jsonStringDeltaBytes(content))
      : pushLivePart(live, nextPart, true);
    if (!written) {
      live.truncated = true;
      live.revision++;
      return;
    }
    live.preview += content;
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
  let pushedPlaceholder = false;
  const previousLastIndex = live.lastMessageIndex?.[kind];
  if (!previous) {
    if (kind === "text" && (live.truncated || live.bytes >= livePreviewLimit)) {
      if (text) {
        live.textEditsOmitted = true;
        if (!live.truncated) {
          live.truncated = true;
          live.revision++;
        }
      }
      return;
    }
    if (kind === "thought" && (live.thoughtTruncated || live.thoughtBytes >= liveThoughtLimit)) {
      if (text) live.thoughtTruncated = true;
      return;
    }
    // Parts keep their first-seen positions, even when a message is cleared.
    const placeholder: LivePart = kind === "text"
      ? { type: "text", id, messageId: longIdHash ? `local:${longIdHash}` : `acp:${messageId}`, text: "" }
      : { type: "data-thought", id, data: { text: "" } };
    if (!pushLivePart(live, placeholder, false)) {
      if (kind === "text") {
        live.textEditsOmitted = true;
        if (!live.truncated) {
          live.truncated = true;
          live.revision++;
        }
      } else {
        live.thoughtTruncated = true;
      }
      return;
    }
    pushedPlaceholder = true;
    (live.lastMessageIndex ??= {})[kind] = live.parts.length - 1;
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
  if (!replace && last?.id === id && !joinsSurrogatePair && !(kind === "text" && live.textEditsOmitted)) {
    const bytes = previous?.bytes ?? 0;
    const addition = boundedText(text, limit - bytes);
    const textPart = last.type === "text";
    const remaining = textPart
      ? (live.truncated ? 0 : livePreviewLimit - live.bytes)
      : (live.thoughtTruncated ? 0 : liveThoughtLimit - live.thoughtBytes);
    const visible = boundedText(addition.text.toWellFormed(), remaining);
    const truncated = addition.truncated || visible.truncated;
    if (last.type === "text") {
      if (visible.text) {
        if (!replaceLivePart(live, index, { ...last, text: last.text + visible.text }, true, true, jsonStringDeltaBytes(visible.text))) {
          if (pushedPlaceholder) {
            popLivePart(live);
            if (live.lastMessageIndex) live.lastMessageIndex[kind] = previousLastIndex;
          }
          live.textEditsOmitted = true;
          live.truncated = true;
          live.revision++;
          return;
        }
        live.preview += visible.text;
        live.bytes += visible.bytes;
      }
      edits.set(id, { text: (previous?.text ?? "") + addition.text, bytes: bytes + addition.bytes,
        truncated: addition.truncated });
      live.truncated ||= truncated;
    } else if (last.type === "data-thought") {
      if (visible.text) {
        if (!replaceLivePart(live, index, { ...last, data: { text: last.data.text + visible.text } }, true, true, jsonStringDeltaBytes(visible.text))) {
          if (pushedPlaceholder) {
            popLivePart(live);
            if (live.lastMessageIndex) live.lastMessageIndex[kind] = previousLastIndex;
          }
          live.thoughtTruncated = true;
          return;
        }
        live.thoughtBytes += visible.bytes;
      }
      edits.set(id, { text: (previous?.text ?? "") + addition.text, bytes: bytes + addition.bytes,
        truncated: addition.truncated });
      if (truncated) live.thoughtTruncated = true;
    }
    if (visible.text || wasTruncated !== live.truncated) live.revision++;
    return;
  }

  edits.set(id, boundedText((replace ? "" : previous?.text ?? "") + text, limit));

  // Reproject after replacements, interleaved edits or a joined surrogate
  // pair. Earlier text can change the visible budget of later messages.
  const { revisions, sizes } = syncPartTracking(live);
  live.preview = "";
  live.bytes = 0;
  live.thoughtBytes = 0;
  let textTruncated = false;
  const changedIndices: number[] = [];
  let runningDelta = 0;
  live.thoughtTruncated = undefined;
  live.parts = live.parts.map((part, i) => {
    const edit = edits.get(part.id);
    if (!edit) return part;
    if (part.type === "text") {
      const visible = boundedText(edit.text.toWellFormed(), textTruncated ? 0 : livePreviewLimit - live.bytes);
      const nextPart: LivePart = part.text === visible.text ? part : { ...part, text: visible.text };
      if (nextPart !== part) {
        const delta = partByteSize(nextPart) - sizes[i];
        if (!canAddPartBytes(live, runningDelta + delta)) {
          live.textEditsOmitted = true;
          textTruncated = true;
          live.bytes += Buffer.byteLength(part.text);
          live.preview += part.text;
          return part;
        }
        runningDelta += delta;
        changedIndices.push(i);
      }
      live.bytes += visible.bytes;
      live.preview += visible.text;
      textTruncated ||= edit.truncated || visible.truncated;
      return nextPart;
    }
    if (part.type === "data-thought") {
      const visible = boundedText(edit.text.toWellFormed(), live.thoughtTruncated ? 0 : liveThoughtLimit - live.thoughtBytes);
      const nextPart: LivePart = part.data.text === visible.text ? part : { ...part, data: { text: visible.text } };
      if (nextPart !== part) {
        const delta = partByteSize(nextPart) - sizes[i];
        if (!canAddPartBytes(live, runningDelta + delta)) {
          live.thoughtTruncated = true;
          live.thoughtBytes += Buffer.byteLength(part.data.text);
          return part;
        }
        runningDelta += delta;
        changedIndices.push(i);
      }
      live.thoughtBytes += visible.bytes;
      if (edit.truncated || visible.truncated) live.thoughtTruncated = true;
      return nextPart;
    }
    return part;
  });
  live.truncated = textTruncated || Boolean(live.textEditsOmitted);
  if (changedIndices.length) {
    live.partsRevision++;
    for (const i of changedIndices) {
      const nextSize = partByteSize(live.parts[i]);
      live.partsBytes = (live.partsBytes ?? 0) + (nextSize - sizes[i]);
      sizes[i] = nextSize;
      revisions[i] = live.partsRevision;
    }
  }
  if (changedIndices.length || wasTruncated !== live.truncated) live.revision++;
}

function visibleLiveParts(parts: LivePart[]) {
  return parts.filter(part => part.type === "text" ? part.text.length > 0
    : part.type === "data-thought" ? part.data.text.length > 0 : true);
}

export function appendLiveActivity(live: LiveDispatch, { id, ...activity }: ToolActivity) {
  const { index: partIndex } = syncPartTracking(live);
  const partId = id ? `tool:acp:${id}` : `tool:local:${live.parts.length}`;
  const existing = partIndex.get(partId);
  live.activity = activity;
  const part: LivePart = { type: "data-activity", id: partId, data: activity };
  if (existing !== undefined) {
    replaceLivePart(live, existing, part, true, false);
  } else if (pushLivePart(live, part, true)) {
    // Written into live parts.
  } else {
    live.activitiesTruncated = true;
  }
  live.revision++;
}

export function appendLiveThought(live: LiveDispatch, chunk: string) {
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
    if (!replaceLivePart(live, live.parts.length - 1, { ...lastPart, data: { text: lastPart.data.text + safe } }, true, true, jsonStringDeltaBytes(safe))) {
      live.thoughtTruncated = true;
      return;
    }
  } else if (!pushLivePart(live, { type: "data-thought", id: `thought:${live.parts.length}`, data: { text: safe } }, true)) {
    live.thoughtTruncated = true;
    return;
  }
  live.thoughtBytes += bytes;
  live.revision++;
}

function appendLiveNotice(live: LiveDispatch, notice: SessionNoticeSummary) {
  syncPartTracking(live);
  if ((live.noticeCount ?? 0) >= liveNoticeLimit) return;
  if (!pushLivePart(live, { type: "data-notice", id: `notice:${live.parts.length}`, data: notice }, true)) return;
  live.revision++;
}

function appendLiveCompaction(live: LiveDispatch, compaction: SessionCompactionSummary) {
  const { index: partIndex } = syncPartTracking(live);
  const partId = `compaction:${compaction.compactionId}`;
  const existing = partIndex.get(partId);
  const part: LivePart = { type: "data-compaction", id: partId, data: compaction };
  if (existing !== undefined) {
    if (replaceLivePart(live, existing, part, true, true)) live.revision++;
  } else if ((live.compactionCount ?? 0) < liveCompactionLimit && pushLivePart(live, part, true)) {
    live.revision++;
  }
}

export function appendLiveSteer(live: LiveDispatch, text: string, at = new Date().toISOString()) {
  if (!text) return;
  syncPartTracking(live);
  const truncated = text.length > 2000;
  const part: LivePart = {
    type: "data-steer",
    id: `steer:${live.parts.length}`,
    data: { text: truncated ? text.slice(0, 2000) : text, at, ...(truncated ? { truncated: true } : {}) },
  };
  if ((live.steerCount ?? 0) >= liveSteerLimit || !pushLivePart(live, part, true)) {
    live.steersTruncated = true;
    live.revision++;
    return;
  }
  live.revision++;
}

function archivedChildren(children: SubagentSnapshot[], disconnected: boolean) {
  return children.map(child => ({
    ...child, cancelSupported: false,
    ...(disconnected && child.state !== "idle" ? { state: "disconnected" as const } : {}),
  }));
}

function settleInteractions(live: LiveDispatch, rootOnly = false) {
  for (const request of live.approvals?.values() ?? []) {
    if (!rootOnly || !request.childKey) request.settle("cancel");
  }
  for (const request of live.elicitations?.values() ?? []) {
    if (!rootOnly || !request.childKey) request.settle({ action: "cancel" });
  }
}

function withDefaultMode<T extends { sessionOptions?: Record<string, string> }>(settings: T, defaultMode?: string): T {
  if (!defaultMode || settings.sessionOptions?.mode) return settings;
  return { ...settings, sessionOptions: { ...settings.sessionOptions, mode: defaultMode } };
}

function completedProcessFeedback(live: LiveDispatch, deliveredText?: string): ProcessFeedback | undefined {
  let { parts, preview, truncated, activitiesTruncated, steersTruncated, subagents, background } = live;
  parts = visibleLiveParts(parts);
  const hasProcessParts = activitiesTruncated || steersTruncated || parts.some(part => part.type !== "text");
  const matchesResult = deliveredText?.startsWith(preview);
  const hasUndeliveredText = deliveredText === undefined ? truncated || parts.length > 0 : !matchesResult;
  if (!hasProcessParts && !hasUndeliveredText && !subagents?.length && !background && !live.appendUncertain) return;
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
    ...(live.appendUncertain ? { appendUncertain: true } : {}),
    ...(subagents?.length ? { subagents: archivedChildren(subagents, true).map(child => {
      const notification = notificationFor(live, child);
      return notification ? { ...child, ...notificationProjection(notification, true) } : child;
    }) } : {}),
    ...(truncated ? { truncated: true } : {}),
    ...(activitiesTruncated ? { activitiesTruncated } : {}),
    ...(steersTruncated ? { steersTruncated } : {}),
    ...(background ? { background } : {}),
  };
}

// Written with the stop receipt, before the stop signal, so a restart keeps the manual stop outcome.
export function stoppedFeedback(live: LiveDispatch) {
  return completedProcessFeedback({ ...live, background: { outcome: "stopped" } }, live.deliveredText);
}

function notificationFor(live: LiveDispatch, child: SubagentSnapshot) {
  const notification = live.parentNotifications?.get(child.childKey);
  return notification?.generation === child.generation ? notification : undefined;
}

function notificationProjection(notification: ParentNotification | undefined, archived = false) {
  if (!notification) return {};
  return {
    parentNotification: archived && notification.outcome === "sending" ? "unknown" : notification.outcome,
    ...(notification.fingerprint ? { parentNotificationFingerprint: notification.fingerprint } : {}),
  };
}

// The steer handle belongs to the root prompt only. A nested child must never
// cause a message intended for its immediate parent to be sent to the root.
export function canNotifyParent(live: LiveDispatch, child: SubagentSnapshot) {
  const handle = live.turnHandle;
  const prior = notificationFor(live, child);
  return Boolean(handle?.codexParentNotification && handle.steeringSupported && !live.appendUncertain &&
    !live.parentEnded && !live.parentDelivered && !live.stopRequested && live.stopController &&
    !live.stopController.signal.aborted && !live.gracefulStopController?.signal.aborted &&
    !child.parentKey && child.sessionId !== handle.sessionId && child.parentId === handle.sessionId &&
    child.state === "idle" && child.stopReason === "cancelled" &&
    live.cancelling?.get(child.childKey) === child.generation &&
    (!prior || prior.outcome === "failed" || prior.outcome === "unavailable"));
}

// Duplicate parent notifications can join. Manual appends never queue behind a notification.
function canAppend(current: LiveDispatch) {
  return current.acpVersion === 2 && current.turnHandle?.append && !current.appendUncertain &&
    !current.stopRequested && !current.parentEnded && !current.steerInFlight &&
    !current.stopController?.signal.aborted && !current.gracefulStopController?.signal.aborted &&
    ![...current.parentNotifications?.values() ?? []].some(item => item.outcome === "unknown");
}

export async function acquireSteering(live: LiveDispatch) {
  const previous = live.steerInFlight ?? Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  live.steerInFlight = promise;
  await previous;
  return () => {
    if (live.steerInFlight === promise) live.steerInFlight = undefined;
    resolve();
  };
}

// All changes to the child projection, including controls, share the dispatch
// revision clock. Parent text updates alone don't invalidate a child's snapshot.
function childrenChanged(current: LiveDispatch) {
  current.subagentsRevision = ++current.revision;
}

export function liveSnapshot(current: LiveDispatch, serverTime: string, includeApproval = false) {
  syncPartTracking(current);
  const { assignmentId, stage, startedAt, revision, partsRevision, truncated, parts, activity, telemetry,
    stopRequested, activitiesTruncated, steersTruncated, acpVersion, promptStatus, promptAcceptedAt, promptState } = current;
  const canSteer = Boolean(canAppend(current));
  const childLabel = (childKey?: string) => childKey
    ? { childKey, childTitle: current.subagents?.find(child => child.childKey === childKey)?.title }
    : {};
  const pending = stopRequested ? [] : [...current.approvals?.values() ?? []].filter(request => request.active());
  // Local clients can show a deadline without receiving approval IDs, commands or options.
  const nearest = pending.length ? pending.reduce((a, b) => a.expiresAt <= b.expiresAt ? a : b) : undefined;
  const approvalPending = nearest ? {
    count: pending.length, expiresAt: nearest.notice.expiresAt, locator: nearest.locator,
  } : undefined;
  const approvals = includeApproval ? pending.map(({ notice, childKey }) => ({ ...notice, ...childLabel(childKey) })) : [];
  const elicitations = !stopRequested ? [...current.elicitations?.values() ?? []]
    .filter(request => request.active()).map(({ notice, childKey }) => ({ ...notice, ...childLabel(childKey) })) : [];
  const approval = approvals.find(item => !item.childKey);
  const elicitation = elicitations.find(item => !item.childKey);
  return {
    assignmentId, stage, startedAt, revision, partsRevision, truncated, serverTime,
    ...(activity ? { activity } : {}),
    ...(activitiesTruncated ? { activitiesTruncated } : {}),
    ...(steersTruncated ? { steersTruncated } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(stopRequested ? { stopRequested } : {}),
    ...(canSteer ? { canSteer: true } : {}),
    ...(current.appendSupported && !current.parentEnded ? { steerSupported: true } : {}),
    ...(acpVersion ? { acpVersion } : {}),
    ...(promptStatus ? { promptStatus } : {}),
    ...(promptAcceptedAt ? { promptAcceptedAt } : {}),
    ...(promptState ? { promptState } : {}),
    ...(approvalPending ? { approvalPending } : {}),
    ...(approval ? { approval } : {}),
    ...(elicitation ? { elicitation } : {}),
    ...(approvals.length ? { approvals } : {}),
    ...(elicitations.length ? { elicitations } : {}),
    ...(current.parentDelivered ? { parentDelivered: true } : {}),
    ...(current.parentDelivered && current.backgroundCount ? { backgroundCount: current.backgroundCount } : {}),
    ...(current.backgroundTimedOut ? { backgroundTimedOut: true } : {}),
    ...(current.subagentsRevision !== undefined ? { subagentsRevision: current.subagentsRevision } : {}),
    ...(current.subagents ? { subagents: current.subagents.map(child => ({
      ...child,
      ...(canNotifyParent(current, child) ? { canNotifyParent: true } : {}),
      ...notificationProjection(notificationFor(current, child)),
      cancelSupported: Boolean(!stopRequested && current.subagentHandle && child.cancelSupported &&
        current.cancelling?.get(child.childKey) !== child.generation),
      ...(current.unconfirmedCancels?.get(child.childKey) === child.generation && child.state !== "idle"
        ? { cancelUnconfirmed: true } : current.cancelling?.get(child.childKey) === child.generation &&
        (child.state === "running" || child.state === "requires_action") ? { cancelling: true } : {}),
    })) } : {}),
    parts: parts.slice(),
  };
}

export function createDispatchRuntime({
  config, store, projects, push, execute, log, approvalEnabled,
  isClosing, isRemoteClosing, notifyTaskEvent, stopAfterStorageFailure, onSettled, memoryProjectIdentity, memoryRoot, isPrivateReviewPath,
  onToolCommands, onToolAccountStatus, onToolAuthFailed, blockedToolIds, validatePaAssignment,
}: {
  config: Pick<ServiceConfig, "tools" | "timeoutMs" | "backgroundWorkTimeoutMs" | "allowPersistentToolApprovals" | "memory" | "personalAgent">;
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
  memoryProjectIdentity?: (project: Project) => Promise<ProjectIdentity | undefined>;
  memoryRoot?: string;
  isPrivateReviewPath?: PrivatePathCheck;
  validatePaAssignment?: (assignmentId: string, actionId: string) => void;
  onToolCommands?: (projectId: string, workspace: ToolWorkspace, toolId: string, commands: AvailableCommandSummary[]) => void;
  onToolAccountStatus?: (toolId: string, update: { auth?: AcpAuthStatus; quota?: AcpQuotaStatus; preserveQuota?: boolean }) => void;
  onToolAuthFailed?: (toolId: string) => void;
  blockedToolIds?: () => readonly string[];
}) {
  const live = new Map<string, LiveDispatch>();
  const trackProgress = config.personalAgent?.enabled === true;
  const trackTiming = process.env.WINDROSE_DISPATCH_TIMING === "1";
  const executions = new Set<Promise<void>>();
  let scheduler: Promise<void> | undefined;
  let wakeRequested = false;

  async function identifyForMemory(project: Project) {
    try { return await memoryProjectIdentity?.(project); }
    catch { return undefined; }
  }

  function currentMemoryProject(initial: ExecutionMemoryProject) {
    try {
      const current = projects.requireActive(initial.projectId);
      return realpathSync(current.cwd) === initial.cwd ? current : undefined;
    } catch { return undefined; }
  }

  async function verifyMemoryProject(initial: ExecutionMemoryProject | undefined) {
    const current = initial && currentMemoryProject(initial);
    return current && sameMemoryProjectIdentity(initial.identity, await identifyForMemory(current)) ? initial.identity : undefined;
  }

  async function executeAssignment(assignment: NonNullable<ReturnType<Store["claim"]>>) {
    const { assignmentId } = assignment;
    const timing = trackTiming ? new DispatchTiming() : undefined;
    let sessionMode: "new" | "resume" | "fork" | undefined;
    function reportTiming(result: Parameters<DispatchTiming["summary"]>[0]["result"], resultUnknown = false) {
      if (!timing) return;
      try {
        console.error(JSON.stringify(timing.summary({ toolId: assignment.toolId, protocol: current.acpVersion,
          session: sessionMode, result, resultUnknown })));
      } catch {
        // Diagnostics must not change how the dispatch settles.
      }
    }
    const stopController = new AbortController();
    const current: LiveDispatch = {
      taskId: assignment.taskId, assignmentId, toolId: assignment.toolId, stage: "starting", startedAt: assignment.startedAt!,
      revision: 0, partsRevision: 0, truncated: false, preview: "", bytes: 0, thoughtBytes: 0, pendingSurrogate: "", parts: [],
      partRevisions: [], partIndex: new Map(), partBytes: [], partsBytes: 0,
      taskPartsBytes: () => {
        let total = 0;
        for (const entry of live.values()) {
          if (entry.taskId === assignment.taskId) total += entry.partsBytes ?? 0;
        }
        return total;
      },
      stopController,
    };
    const approvals = current.approvals = new Map<string, Interaction<ReturnType<typeof createDispatchApproval>>>();
    const elicitations = current.elicitations = new Map<string, Interaction<ReturnType<typeof createDispatchElicitation>>>();
    live.set(assignmentId, current);
    const notify = () => notifyTaskEvent(assignment.taskId);
    const reportChange = () => { current.revision++; notify(); };
    const reportChildren = () => { childrenChanged(current); notify(); };
    notify();
    let accepting = true;
    let ready = false;
    let timedOut = false;
    function startProgress() {
      if (trackProgress && ready && accepting && !timedOut && !current.progress)
        current.progress = { executionId: randomUUID(), lastProgressAt: Date.now() };
    }
    let result: Awaited<ReturnType<typeof runTool>>;
    let lingering: readonly ManagedProcess[] | undefined;
    let scope!: string;
    let telemetry: ToolTelemetry | undefined;
    let collectDiffs = false;
    let observedMemoryProject: ExecutionMemoryProject | undefined;
    let sentMemoryProject: ExecutionMemoryProject | undefined;
    let unresolvedFork = false;
    let rejectedCursor = false;
    let resumeConflict = false;
    let observedAuthUnauthenticated = false;
    let observedQuotaInRun = false;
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
    let feedbackWrites: Promise<void> = Promise.resolve();
    // Assemble feedback when the write runs. An earlier queued snapshot must not overwrite a later background outcome.
    function queueFeedbackWrite() {
      feedbackWrites = feedbackWrites.then(() => retryBusy(() => {
        const feedback = completedProcessFeedback(current, current.deliveredText);
        if (feedback) store.saveProcessFeedback(assignmentId, feedback);
      }));
      void feedbackWrites.catch(stopAfterStorageFailure);
      return feedbackWrites;
    }
    // Acknowledgement and attribution can arrive in either order. Only one
    // request can be unaccounted for on this connection.
    let append: { key: string; attributed?: boolean; accepted?: boolean } | undefined;
    let appendWrite: Promise<void> | undefined;
    function updateAppend() {
      if (append?.accepted && append.attributed) current.appendUncertain = undefined;
      reportChildren();
      if (current.parentDelivered) void queueFeedbackWrite();
    }
    current.submitAppend = (actor, requestId, target, queuedAssignmentId) => {
      const handle = current.turnHandle;
      if (!accepting || !canAppend(current) || !handle?.append || !current.workspace) {
        throw new RequestError(409, "当前轮次暂不接受补充指令", "STEERING_UNSUPPORTED");
      }
      try { current.workspace.check(); }
      catch { throw new RequestError(409, "项目目录已变更，未发送补充指令", "STEER_FAILED"); }
      const key = createHash("sha256").update(JSON.stringify([actor, assignmentId, requestId])).digest("hex");
      const { receipt, instruction } = store.beginQueuedAppend(actor, requestId, target, queuedAssignmentId,
        current.taskId, assignmentId);
      if (instruction === undefined) return receipt;
      const entry: NonNullable<typeof append> = { key };
      append = entry;
      current.appendUncertain = true;
      // No await between eligibility, durable reservation and the transport call.
      const send = handle.append;
      appendWrite = (async () => {
        let outcome: "accepted" | "rejected" | "unknown";
        try { outcome = (await send(instruction, key)).outcome; }
        catch { outcome = "unknown"; }
        await retryBusy(() => store.finishAppend(actor, requestId, outcome));
        if (outcome === "accepted") {
          appendLiveSteer(current, instruction);
          entry.accepted = true;
        } else if (outcome === "rejected") current.appendUncertain = undefined;
        updateAppend();
      })();
      void appendWrite.catch(stopAfterStorageFailure);
      reportChildren();
      return receipt;
    };
    // Only terminal child transitions are durable. Live deltas travel on the existing task stream.
    function saveChildren(children: SubagentSnapshot[]) {
      if (!accepting) return;
      const previous = new Map(current.subagents?.map(child => [child.childKey, child]));
      if (current.progress && childProgressChanged(previous, children)) markProgress(current);
      current.subagents = children;
      reportChildren();
      if (children.some(child => {
        const prior = previous.get(child.childKey);
        return child.state === "idle" && (prior?.state !== "idle" || prior.text !== child.text ||
          prior.generation !== child.generation || prior.stopReason !== child.stopReason);
      })) queueFeedbackWrite();
    }
    let parentWrite: Promise<void> | undefined;
    async function saveParent(delivered: Awaited<ReturnType<typeof runTool>>, parentTelemetry?: ToolTelemetry) {
      if (!accepting || current.parentDelivered) return;
      current.parentEnded = true;
      current.turnHandle = undefined;
      if (current.stopRequested) stopController.abort();
      await flushPromptEvidence();
      current.deliveredText = delivered.text;
      const session = delivered.sessionId ? { id: delivered.sessionId, scope } : undefined;
      feedbackWrites = feedbackWrites.then(() => verifyMemoryProject(sentMemoryProject)).then(memoryProof => retryBusy(() => {
        store.succeed(assignmentId, delivered.text, session, {
          telemetry: parentTelemetry ?? telemetry,
          deliveryEvidence: delivered.deliveryEvidence,
          messageBoundaries: delivered.messageBoundaries,
          diffCandidates: collectDiffs ? delivered.diffCandidates : undefined,
          projectIdentity: memoryProof ?? null,
          recordDeliveryProject: config.memory?.enabled !== false,
          processFeedback: completedProcessFeedback(current, delivered.text),
          cursor: delivered.cursor,
          forkPoints: delivered.forkPoints,
          keepActive: true,
        });
        current.parentDelivered = true;
      }));
      await feedbackWrites;
      timing?.mark("delivered");
      const limitMs = config.backgroundWorkTimeoutMs ?? defaultBackgroundWorkTimeoutMs;
      // Follow-up turns do not restart the limit, so background work cannot extend it in a chain.
      backgroundTimer = setTimeout(() => void stopBackgroundWork(limitMs).catch(stopAfterStorageFailure), limitMs);
      reportChildren();
      push.wake();
    }
    let backgroundTimer: NodeJS.Timeout | undefined;
    async function stopBackgroundWork(limitMs: number) {
      if (!accepting || current.stopRequested || stopController.signal.aborted) return;
      current.backgroundTimedOut = true;
      current.background ??= { outcome: "timeout", limitMs };
      reportChange();
      // Persist the outcome and the stop intent before the signal, as an execution timeout does.
      await queueFeedbackWrite();
      if (!accepting) return;
      await retryBusy(() => store.recordTimeoutStop(assignmentId));
      stopController.abort();
    }
    function finishInteractions() {
      accepting = false;
      current.turnHandle = undefined;
      current.stopController = undefined;
      current.subagentHandle = undefined;
      settleInteractions(current);
      if (current.subagents) current.subagents = archivedChildren(current.subagents, true);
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
      const project = projects.activateForDispatch(task.projectId);
      const session = store.assignmentSession(assignmentId);
      const pa = store.paAssignment(assignmentId);
      const tool = config.tools.find(tool => tool.id === assignment.toolId);
      if (!tool) throw new Error("工作机配置中已找不到本次派发所需的工具");
      const { timeoutMs, collectDiffs: requestedDiffs, ...storedSettings } = store.assignmentSettings(assignmentId) ?? {};
      let paPromptAttempted = false;
      let pendingPaSession:string|undefined;
      let paSessionChanged = false;
      const verifyPa = (active?: typeof project) => {
        if (!pa || paPromptAttempted) return;
        active ??= projects.requireActive(task.projectId);
        if (!validatePaAssignment) throw new ToolFailure(paExecutionChanged);
        try {
          validatePaAssignment(assignmentId, pa.actionId);
        } catch (error) {
          // Preserve a user-actionable host rejection through ACP's generic
          // transport failure handling. Other faults remain an opaque denial.
          throw new ToolFailure(error instanceof RequestError ? error.message : paExecutionChanged);
        }
        const continuation = pa.snapshot.continuation;
        if (paSessionChanged) throw new ToolFailure(paContinuationRewound);
        if (continuation ?
          (!session || session.requestedSessionId !== continuation.sessionId ||
            session.resumeFromAssignmentId !== continuation.assignmentId || session.forkFromAssignmentId ||
            task.taskId !== continuation.taskId) :
          (session?.requestedSessionId || session?.forkFromAssignmentId || session?.resumeFromAssignmentId)) {
          throw new ToolFailure(paContinuationUnverified);
        }
        assertPaExecutionSnapshot(pa.snapshot, {
          workstationUuid: store.memoryIdentity().workstationUuid, project: active, tool,
          settings: storedSettings, strictReadOnly: pa.snapshot.strictReadOnly,
          approvalEnabled: typeof approvalEnabled === "function" ? approvalEnabled() : approvalEnabled,
          allowPersistentToolApprovals: config.allowPersistentToolApprovals,
          continuation,
        });
      };
      verifyPa(project);
      const steerWorkspace = session?.steerWorkspace ? JSON.parse(session.steerWorkspace) as SessionWorkspaceBinding : undefined;
      const steerWorkspaceChanged = "自动续排的项目目录已变更，请重新发起任务";
      const checkWorkspace = (active: typeof project, readBinding = projectDirectoryBinding) => {
        verifyPa(active);
        if (reviewWorkspace && JSON.stringify(readBinding(active.cwd)) !== JSON.stringify(reviewWorkspace.primary)) {
          throw new ToolFailure(reviewWorkspaceChanged);
        }
        if (steerWorkspace && (
          JSON.stringify(readBinding(active.cwd)) !== JSON.stringify(steerWorkspace.primary) ||
          (steerWorkspace.additional.length &&
            JSON.stringify((active.additionalDirectories ?? []).map(path => readBinding(path))) !== JSON.stringify(steerWorkspace.additional))
        )) throw new ToolFailure(steerWorkspaceChanged);
      };
      const workspace = current.workspace = projects.toolWorkspace(project.id, undefined, checkWorkspace);
      if (steerWorkspace) workspace.check();
      const readAdditionalDirectories = async () => {
        const current = await projects.additionalDirectoriesForSession(project.id);
        if (reviewWorkspace && JSON.stringify(current.bindings) !== JSON.stringify(reviewWorkspace.additional)) {
          throw new ToolFailure(reviewWorkspaceChanged);
        }
        if (steerWorkspace && JSON.stringify(current.bindings) !== JSON.stringify(steerWorkspace.additional)) {
          throw new ToolFailure(steerWorkspaceChanged);
        }
        return current;
      };
      if (execute === runTool && tool.gracefulStop === true && (tool.id === "codex" || tool.id === "claude" && tool.acpVersion !== 1)) {
        current.gracefulStopController = new AbortController();
      }
      const scopes = sessionScopes(project, tool);
      scope = scopes.scope;
      collectDiffs = requestedDiffs === true && tool.id === "codex";
      const forkRoot = session?.forkFromAssignmentId;
      const validScopes = [scopes.scope, ...scopes.previousScopes].map(item => forkRoot ? forkSessionScope(item) : item);
      if (session && !validScopes.includes(session.scope)) {
        throw new Error("会话所属的项目目录或工具配置已变更");
      }
      const attempt = forkRoot ? store.forkAttempt(forkRoot) : undefined;
      if (attempt?.cursorRejected) throw new Error(forkRejectedMessage);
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
        previouslyDelivered: Boolean(forkRoot ? session.forkDeliveredFromAssignmentId
          : session.resumeFromAssignmentId && store.hasDeliveredResumeSession(task.taskId, tool.id, requestedSessionId, scopes)) &&
          !attempt?.branchSessionId,
        requireListed: Boolean(forkRoot) || !session.resumeFromAssignmentId ||
          !store.hasLocallyStartedSession(task.taskId, tool.id, requestedSessionId,
            session.resumeFromAssignmentId, scopes),
        ...(session.forkCursorId && !attempt?.branchSessionId ? { cursorId: session.forkCursorId } : {}),
      } : undefined;
      sessionMode = fork ? "fork" : resume ? "resume" : "new";
      const image = store.assignmentImage(assignmentId);
      const fileReferences = store.assignmentFileReferences(assignmentId);
      if (fileReferences && (fileReferences.fileReferenceBinding.workstationUuid !== store.memoryIdentity().workstationUuid ||
        fileReferences.fileReferenceBinding.projectId !== project.id)) {
        throw new ToolFailure(new FileReferenceBindingChanged().message, false, "starting");
      }
      const context = store.frozenContextForExecution(assignmentId);
      const projectIdentity = await identifyForMemory(project);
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
          checkWorkspace(project);
        };
        await verifyReviewWorkspace();
        fingerprintCwd = project.cwd;
        preFingerprint = await captureWorktreeFingerprint(fingerprintCwd, isPrivateReviewPath, reviewDirectories);
        if (preFingerprint) await retryBusy(() => store.recordReviewStart(assignmentId, preFingerprint!.hash));
        stopController.signal.throwIfAborted();
        if (current.stopRequested) throw new DOMException("已手动停止执行", "AbortError");
      }
      // Reviews run without approvals, so a configured default must not widen what they may do.
      const settings = reviewing ? storedSettings : withDefaultMode(storedSettings, pa?.snapshot.mode ?? tool.defaultMode);
      const wrappedInstruction = Boolean(context?.includedCount && (context.mode === "new" || context.mode === "handoff"));
      const executionToken = execute === runTool ? randomUUID() : undefined;
      if (executionToken) await retryBusy(() => store.recordExecutionCheckpoint(assignmentId, { executionToken }));
      verifyPa();
      timing?.mark("prepared");
      result = await execute(tool, {
        toolId: tool.id,
        assignmentId,
        ...(timing ? { onTiming: mark => timing.mark(mark) } : {}),
        onProtocol: version => {
          if (!accepting) return;
          if (pa && pa.snapshot.protocol !== "auto" && version !== pa.snapshot.protocol) throw new ToolFailure(paExecutionChanged);
          verifyPa();
          store.recordAcpVersion(assignmentId, version);
          current.acpVersion = version;
          reportChange();
        },
        cwd: project.cwd, previousCwd: project.previousCwd,
        workspace,
        executionToken,
        additionalDirectories: readAdditionalDirectories,
        ...(memoryRoot && context?.memoryMcp && context.projectProof ? { memoryMcp: { root: memoryRoot, projectKey: context.projectProof.key } } : {}),
        ...(pa ? {
          onConfirmedSessionMode: (mode: string | undefined) => {
            verifyPa();
            assertPaSessionMode(pa.snapshot, mode);
          },
          beforePromptWrite: () => {
            store.recordPromptAttempt(assignmentId,sentMemoryProject?.identity??null,pendingPaSession,()=>verifyPa());
            paPromptAttempted = true;
          },
          onSessionRewound: () => {
            paSessionChanged = true;
            recordPaSessionRewind(store, assignmentId, pa.actionId);
          },
        } : {}),
        onSessionWorkspace: (directories, cwd) => {
          if (pa) {
            verifyPa();
            assertPaSessionWorkspace(pa.snapshot, directories, cwd);
          }
          // ACP tools without additional-directory support skip readAdditionalDirectories.
          if (reviewing && JSON.stringify(directories) !== JSON.stringify(reviewDirectories ?? [])) {
            throw new ToolFailure(reviewWorkspaceChanged);
          }
          if (steerWorkspace && JSON.stringify(directories) !== JSON.stringify(steerWorkspace.additional.map(({ cwd }) => cwd))) {
            throw new ToolFailure(steerWorkspaceChanged);
          }
        },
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
          current.progress = undefined;
          return retryBusy(() => store.recordTimeoutStop(assignmentId));
        },
        onSession: sessionId => {
          if (pa?.snapshot.continuation && sessionId !== pa.snapshot.continuation.sessionId) {
            throw new ToolFailure(paContinuationUnverified);
          }
          store.setExecutionSession(assignmentId, sessionId, scope);
          markLiveSession(sessionId);
          notify();
        },
        onReady: () => {
          store.setRunning(assignmentId);
          ready = true;
          notify();
        },
        onPromptAttempt: (cwd, sessionId) => {
          verifyPa();
          if (pa?.snapshot.continuation && sessionId !== pa.snapshot.continuation.sessionId) {
            throw new ToolFailure(paContinuationUnverified);
          }
          const candidate = observedMemoryProject && (!cwd || observedMemoryProject.cwd === cwd) ? observedMemoryProject : undefined;
          // The origin was checked at startup and is checked again on delivery. Only the directory is rechecked here.
          sentMemoryProject = candidate && currentMemoryProject(candidate) ? candidate : undefined;
          observedMemoryProject = sentMemoryProject;
          if (context?.projectProof && !sentMemoryProject) {
            throw new ToolFailure(contextIdentityChanged, false, "configuring_session");
          }
          if(pa) pendingPaSession=sessionId;
          else store.recordPromptAttempt(assignmentId, sentMemoryProject?.identity ?? null, sessionId);
          if (current.acpVersion === 2) {
            current.promptStatus = "pending";
            reportChange();
          }
        },
        onPromptSent: observed => {
          timing?.mark("written");
          // v1 has no foreground state callback. For v2 an insertion receipt
          // alone doesn't establish that the tool has started its turn.
          if (current.acpVersion !== 2) startProgress();
          try {
            store.recordPromptSent(assignmentId, observed);
            notify();
          } catch (error) {
            log.warn({ err: error, assignmentId }, "无法记录指令发送时间");
          }
        },
        onPromptAccepted: messageId => {
          if (!accepting || pendingPromptWrite) return;
          timing?.mark("inserted");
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
          if (state === "running" || state === "requires_action") startProgress();
          markProgress(current);
          reportChange();
        },
        onPromptTerminal: stopReason => {
          if (!accepting) return;
          timing?.mark("terminal");
          current.turnHandle = undefined;
          current.parentEnded = true;
          if (current.subagents?.length) reportChildren();
          if (current.stopRequested && current.subagents?.length) stopController.abort();
          if (current.acpVersion !== 2 || !current.stopRequested) settleInteractions(current, true);
          if (current.acpVersion === 2) {
            if (!pendingTerminalWrite) {
              pendingTerminalWrite = retryBusy(() => store.recordExecutionCheckpoint(assignmentId, { stage: "finishing", stopReason }));
              void pendingTerminalWrite.then(notify, stopAfterStorageFailure);
            }
          } else recordCheckpoint({ stage: "finishing", stopReason });
        },
        approvalPolicy: { allowPersistentOptions: config.allowPersistentToolApprovals === true },
        isApprovalAvailable: typeof approvalEnabled === "function" ? approvalEnabled : undefined,
        onSubagents: !reviewing ? saveChildren : undefined,
        onExecutionProgress: trackProgress ? () => { if (accepting) markProgress(current); } : undefined,
        onBackgroundWork: !reviewing ? count => {
          if (!accepting || current.backgroundCount === count) return;
          current.backgroundCount = count;
          markProgress(current);
          reportChange();
        } : undefined,
        onSubagentHandle: !reviewing ? handle => {
          if (accepting) {
            current.subagentHandle = handle;
            reportChildren();
          }
        } : undefined,
        onParentDelivered: !reviewing ? (delivered, usage) => parentWrite ??= saveParent(delivered, usage) : undefined,
        onApproval: !reviewing && approvalEnabled !== false ? (details, signal, childKey) => {
          if (!accepting || typeof approvalEnabled === "function" && !approvalEnabled() ||
              isClosing() || isRemoteClosing() || current.stopRequested || signal.aborted ||
              (!childKey && current.parentEnded) || approvals.size >= 64) return Promise.resolve("cancel");
          const approval = createDispatchApproval(details, signal, () => {
            approvals.delete(approval.notice.requestId);
            push.cancelApproval(approval.notice.requestId);
            markProgress(current);
            reportChange();
          });
          approvals.set(approval.notice.requestId, { ...approval, childKey, projectId: project.id, toolId: tool.id,
            objective: task.objective.slice(0, 240).toWellFormed() });
          reportChange();
          push.queueApproval({ requestId: approval.notice.requestId, assignmentId, taskId: assignment.taskId,
            expiresAt: approval.expiresAt }, approval.active);
          return approval.promise;
        } : undefined,
        onElicitation: !reviewing ? (details, signal, childKey) => {
          if (!accepting || isClosing() || current.stopRequested || signal.aborted ||
              (!childKey && current.parentEnded) || elicitations.size >= 64) return Promise.resolve({ action: "cancel" });
          const elicitation = createDispatchElicitation(details, signal, () => {
            elicitations.delete(elicitation.notice.requestId);
            markProgress(current);
            reportChange();
          });
          elicitations.set(elicitation.notice.requestId, { ...elicitation, childKey, projectId: project.id, toolId: tool.id,
            objective: task.objective.slice(0, 240).toWellFormed() });
          reportChange();
          return elicitation.promise;
        } : undefined,
        onAppendResolved: (key, attributed) => {
          if (append?.key !== key) return;
          append.attributed = attributed;
          if (append.accepted) updateAppend();
        },
        onAppendSupported: !reviewing ? () => {
          if (!accepting) return;
          current.appendSupported = true;
          reportChange();
        } : undefined,
        onTurnHandle: !reviewing ? handle => {
          if (!accepting) {
            current.turnHandle = undefined;
            return;
          }
          current.turnHandle = handle;
          if (current.subagents?.length) reportChildren();
          else reportChange();
        } : undefined,
        onInvalidForkCursor: session?.forkCursorId && session.forkDeliveredFromAssignmentId ? () => {
          store.rejectForkCursor(assignmentId);
          rejectedCursor = true;
          unresolvedFork = false;
          notify();
        } : undefined,
        onForkCursorRevoked: !reviewing ? (id, cursorId) => {
          store.revokeSessionCursor(task.taskId, tool.id, id, scopes, cursorId);
        } : undefined,
        onHistoricalForkPoints: !reviewing ? (id, points, replace) => {
          store.reconcileForkHistory(task.taskId, tool.id, id, scopes, points, replace);
        } : undefined,
        collectForkPoints: !reviewing,
        onStage: stage => {
          if (accepting && current.stage !== stage) {
            current.stage = stage;
            markProgress(current);
            if (stage === "creating_session" || stage === "resuming_session") {
              recordCheckpoint({ stage });
            }
            reportChange();
          }
        },
        onMessageEdit: (kind, messageId, text, replace) => {
          if (!accepting) return;
          if (text) timing?.mark("output");
          const revision = current.revision;
          editLiveMessage(current, kind, messageId, text, replace);
          if (current.revision !== revision) notify();
        },
        onVisibleText: (chunk, messageId) => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveText(current, chunk, messageId);
          // Chunks keep arriving after the bounded live preview is full.
          if (chunk) {
            timing?.mark("output");
            markProgress(current);
          }
          if (current.revision !== revision) notify();
        },
        onThought: chunk => {
          if (!accepting) return;
          if (chunk) timing?.mark("output");
          const revision = current.revision;
          appendLiveThought(current, chunk);
          if (current.revision !== revision) notify();
        },
        onSessionInfo: ({ title }) => {
          if (!accepting || !title) return;
          try { workspace.check(); } catch { return; }
          try {
            if (store.setAutoTaskTitle(assignment.taskId, title)) notifyTaskEvent(assignment.taskId);
          } catch (error) {
            log.warn({ err: error, assignmentId }, "无法更新自动会话标题");
          }
        },
        onAvailableCommands: commands => {
          if (!accepting) return;
          try { workspace.check(); } catch { return; }
          onToolCommands?.(project.id, workspace, tool.id, commands);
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
          if (status.state === "unauthenticated") observedAuthUnauthenticated = true;
          onToolAccountStatus?.(tool.id, { auth: status });
        },
        onQuotaStatusUpdate: status => {
          observedQuotaInRun = true;
          onToolAccountStatus?.(tool.id, { quota: status });
        },
        onActivity: activity => {
          if (!accepting) return;
          timing?.mark("output");
          appendLiveActivity(current, activity);
          notify();
        },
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
      reportTiming("succeeded");
    } catch (error) {
      timing?.end();
      await appendWrite;
      await parentWrite;
      await feedbackWrites;
      if (current.parentDelivered) {
        reportTiming("background_interrupted");
        const unconfirmed = error instanceof UnconfirmedExitError || Boolean((error as { mayStillBeRunning?: boolean })?.mayStillBeRunning);
        return finishParent(unconfirmed ? (error instanceof UnconfirmedExitError ? error.descendantIdentities : []) : undefined);
      }
      // A delivered turn whose background processes outlived it keeps its answer;
      // the session stays occupied (needs_check) until they exit or the operator releases it.
      if (error instanceof UnconfirmedExitError && error.delivered !== undefined && !current.stopRequested && !unresolvedFork) {
        result = error.delivered as typeof result;
        lingering = error.descendantIdentities;
        reportTiming("succeeded");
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
        reportTiming(stopped ? "stopped" : promptRejection ? "rejected" : timedOut ? "timeout" : "failed", resultUnknown);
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
        if (rejectedCursor && !unconfirmed) message = forkRejectedMessage;
        if (resultUnknown) message += current.promptStatus === "inserted"
          ? "。旧执行已停止，指令已加入会话，运行结果未知"
          : current.acpVersion === 2 ? "。旧执行已停止，指令是否加入会话未知" : "。旧执行已停止，本轮结果未知";
        if (!stopped && error instanceof ToolFailure && /需要身份认证/.test(error.message)) {
          onToolAuthFailed?.(assignment.toolId);
          if (!observedAuthUnauthenticated) {
            onToolAccountStatus?.(assignment.toolId, {
              auth: { state: "unauthenticated", accounts: [] },
              preserveQuota: observedQuotaInRun,
            });
          }
        }
        const outcome = await reviewOutcome();
        const memoryProof = await verifyMemoryProject(observedMemoryProject);
        await retryBusy(() => {
          store.fail(assignmentId, message.slice(0, 4_096), unconfirmed, {
            telemetry,
            failureStage,
            completedState: stopped && (!resultUnknown || current.stopRequested) ? "interrupted" : "failed",
            resumeConflict,
            projectIdentity: memoryProof ?? null,
            review: outcome,
            processFeedback: completedProcessFeedback(current),
            resultUnknown,
            descendantIdentities: error instanceof UnconfirmedExitError ? error.descendantIdentities : undefined,
            timedOut,
          });
          live.delete(assignmentId);
        });
        notifyTaskEvent(assignment.taskId, current);
        onSettled?.(assignment.taskId, unconfirmed);
        push.wake();
        return;
      }
    }
    await appendWrite;
    await feedbackWrites;
    if (current.parentDelivered) return finishParent(lingering);
    finishInteractions();
    await flushPromptEvidence();
    const session = result.sessionId ? { id: result.sessionId, scope } : undefined;
    const outcome = await reviewOutcome(result.text);
    const memoryProof = await verifyMemoryProject(sentMemoryProject);
    await retryBusy(() => {
      const feedback = completedProcessFeedback(current, result.text);
      if (append && !feedback) store.saveProcessFeedback(assignmentId, undefined);
      store.succeed(assignmentId, result.text, session, {
        telemetry,
        deliveryEvidence: result.deliveryEvidence,
        messageBoundaries: result.messageBoundaries,
        diffCandidates: collectDiffs ? result.diffCandidates : undefined,
        projectIdentity: memoryProof ?? null,
        recordDeliveryProject: config.memory?.enabled !== false,
        review: outcome,
        processFeedback: feedback,
        lingeringProcesses: lingering,
        cursor: result.cursor,
        forkPoints: result.forkPoints,
      });
      live.delete(assignmentId);
    });
    notifyTaskEvent(assignment.taskId, current);
    onSettled?.(assignment.taskId, lingering !== undefined);
    push.wake();

    async function finishParent(remaining?: readonly ManagedProcess[]) {
      clearTimeout(backgroundTimer);
      finishInteractions();
      await feedbackWrites;
      await retryBusy(() => {
        const feedback = completedProcessFeedback(current, current.deliveredText);
        if (append && !feedback) store.saveProcessFeedback(assignmentId, undefined);
        store.finishDeliveredExecution(assignmentId, feedback, remaining);
        live.delete(assignmentId);
      });
      notifyTaskEvent(assignment.taskId, current);
      onSettled?.(assignment.taskId, remaining !== undefined);
      push.wake();
    }
  }

  async function drain() {
    while (!isClosing() && executions.size < maxConcurrentExecutions) {
      const assignment = await retryBusy(() => isClosing() ? undefined :
        store.claim(execute === runTool, validatePaAssignment, blockedToolIds?.()));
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

  function cancelSubagent(current: LiveDispatch, key: string, generation: number) {
    const handle = current.subagentHandle;
    if (!handle || current.stopRequested || current.cancelling?.get(key) === generation) return;
    (current.cancelling ??= new Map()).set(key, generation);
    const changed = () => { childrenChanged(current); notifyTaskEvent(current.taskId); };
    changed();
    function unconfirmed() {
      if (live.get(current.assignmentId) !== current ||
          current.subagents?.find(item => item.childKey === key)?.generation !== generation) return;
      (current.unconfirmedCancels ??= new Map()).set(key, generation);
      changed();
    }
    // A notification has no success response. Only the child's state can confirm the outcome.
    void handle.cancel(key, generation).then(sent => {
      if (!sent) unconfirmed();
      else setTimeout(unconfirmed, 5000).unref();
    }, unconfirmed);
  }

  async function notifyParent(current: LiveDispatch, child: SubagentSnapshot, requestId: string) {
    const { childKey, generation } = child;
    // Browser commands use random UUID v4 keys. Publish only their one-way,
    // domain-separated fingerprint, never a raw idempotency key or a hash of
    // arbitrary (possibly low-entropy) keys supplied by older callers.
    const fingerprint = isUuid4(requestId)
      ? createHash("sha256").update("windrose-parent-notification-v1:" + requestId).digest("hex") : undefined;
    const notification: ParentNotification = { generation, requestId, fingerprint, outcome: "sending" };
    (current.parentNotifications ??= new Map()).set(childKey, notification);
    const changed = () => { childrenChanged(current); notifyTaskEvent(current.taskId); };
    const handle = current.turnHandle!;
    // Only use a short label. Never forward the delegated prompt, tool output,
    // arbitrary browser input or the child's private working context.
    const title = child.title?.trim();
    const label = title && /^[\p{L}\p{N} _./-]{1,80}$/u.test(title) ? `「${title}」` : "";
    // The tracker keeps children in first-announcement order for this connection.
    const siblings = current.subagents!.filter(item => item.parentId === handle.sessionId && item.sessionId !== handle.sessionId);
    const ordinal = siblings.findIndex(item => item.childKey === childKey) + 1;
    const instruction = `Windrose 通知：本会话按登记顺序的第 ${ordinal} 个直接子 Agent${label} 的当前工作已取消。无需继续等待它，也不要重新启动它。请根据其余子任务的实际结果继续原任务，说明未完成的部分。`;
    changed();
    try {
      const result = await handle.steer(instruction);
      // A stale cancellation notice must never become a new queued prompt.
      notification.outcome = result.outcome === "promptRequired" ? "unavailable" : result.outcome;
      if (notification.outcome === "injected") appendLiveSteer(current, instruction);
    } catch {
      notification.outcome = "unknown";
    }
    changed();
    return notification.outcome;
  }

  function requestStop(current: LiveDispatch | undefined) {
    if (current?.stopController && !current.stopRequested) {
      current.stopRequested = true;
      current.turnHandle = undefined;
      const graceful = current.parentEnded ? undefined : current.gracefulStopController;
      if (current.acpVersion !== 2 || !graceful) settleInteractions(current);
      else for (const key of current.approvals?.keys() ?? []) push.cancelApproval(key);
      childrenChanged(current);
      notifyTaskEvent(current.taskId);
      (graceful ?? current.stopController).abort();
    }
  }

  function cancelApprovals() {
    for (const current of live.values()) settleInteractions(current);
  }

  function abort() {
    for (const [assignmentId, current] of live) {
      // Storage failure can be the reason for closing. Every tool must still receive its abort signal.
      try {
        if (!current.stopRequested && !current.backgroundTimedOut) store.markShutdownInterrupted(assignmentId);
      } catch (error) { log.warn({ err: error, assignmentId }, "无法记录关闭中断"); }
      current.turnHandle = undefined;
      settleInteractions(current);
      current.stopController?.abort();
    }
  }

  async function waitForIdle() {
    await scheduler;
    await Promise.all(executions);
  }

  return { assignments: live as ReadonlyMap<string, LiveDispatch>, schedule, requestStop, cancelSubagent, notifyParent,
    cancelApprovals, abort, waitForIdle };
}
