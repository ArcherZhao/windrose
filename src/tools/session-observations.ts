import { createHash, randomUUID, type Hash } from "node:crypto";
import { normalizeActivityTitle, v2ToolActivity, type ToolActivity } from "./tool-activity.ts";
export type SessionUpdateEvent = { sessionId: string; update: Record<string, unknown> };
export type CursorAnchor = { type: string; position: "before" | "after"; messageId?: string; toolCallId?: string; compactionId?: string };
export type SessionForkPoint = { cursorId: string; anchor: CursorAnchor; position: "before" | "after"; boundary: "before" | "during" | "after"; canFork: boolean };
export type SubagentSnapshot = {
  childKey: string; sessionId: string; parentId: string; parentKey?: string; title?: string; description?: string;
  state: "running" | "requires_action" | "idle" | "unknown" | "disconnected";
  stopReason?: string; cancelSupported: boolean; generation: number; text: string;
  activities?: ToolActivity[]; truncated?: true;
};

export const asRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const validId = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024;
const active = (state: string) => state === "running" || state === "requires_action";
// A tool may report a cleared background list before it starts the turn that reports on it.
export const backgroundGraceMs = 5_000;

function anchorOf(value: unknown): CursorAnchor | undefined {
  if (!asRecord(value) || (value.position !== "before" && value.position !== "after")) return;
  const type = value.type;
  if (typeof type !== "string") return;
  const key = ["user_message", "agent_message", "session_message", "agent_thought"].includes(type) ? "messageId"
    : type === "tool_call" ? "toolCallId" : type === "compaction" ? "compactionId" : undefined;
  if (!key || !validId(value[key])) return;
  return { type, position: value.position, [key]: value[key] };
}

function entityKey(anchor: CursorAnchor) {
  return JSON.stringify([anchor.type, anchor.messageId ?? anchor.toolCallId ?? anchor.compactionId]);
}

export class SessionCursors {
  private readonly entities = new Set<string>();
  private readonly points = new Map<string, Omit<SessionForkPoint, "anchor"> & { anchor?: CursorAnchor }>();
  private lastEntity?: string;
  private seenCurrent = false;
  private firstCurrentEntity?: string;
  private inTurn = false;
  private readonly current = new Set<string>();
  private readonly currentEntities = new Set<string>();
  beginTurn() { this.seenCurrent = false; this.firstCurrentEntity = undefined; this.inTurn = true; this.current.clear(); this.currentEntities.clear(); }
  finishTurn() {
    for (const point of this.points.values()) {
      if ((!this.inTurn || this.current.has(point.cursorId)) && point.anchor && point.boundary === "during" && point.position === "after" && entityKey(point.anchor) === this.lastEntity) point.boundary = "after";
    }
  }
  reset() { this.points.clear(); this.entities.clear(); this.current.clear(); this.currentEntities.clear(); this.lastEntity = undefined; this.firstCurrentEntity = undefined; this.seenCurrent = false; }
  rewind(cursorId: string) {
    const point = this.points.get(cursorId);
    if (!point?.anchor) return [cursorId];
    const ordered = [...this.entities];
    const index = ordered.indexOf(entityKey(point.anchor));
    if (index < 0) return [cursorId];
    const cutoff = index + (point.position === "after" ? 1 : 0);
    const removed = new Set(ordered.slice(cutoff));
    const revoked = [cursorId];
    for (const other of this.points.values()) {
      if (other.cursorId === cursorId || (other.anchor && removed.has(entityKey(other.anchor)))) {
        other.canFork = false;
        if (other.cursorId !== cursorId) revoked.push(other.cursorId);
      }
    }
    for (const key of removed) { this.entities.delete(key); this.currentEntities.delete(key); }
    this.lastEntity = [...this.entities].at(-1);
    return revoked;
  }
  private entity(key: string) {
    // Later chunks and revisions do not move an existing entity in the timeline.
    if (this.entities.has(key)) return;
    this.entities.add(key); this.lastEntity = key; this.seenCurrent = true;
    if (!this.firstCurrentEntity) this.firstCurrentEntity = key;
    if (this.inTurn) this.currentEntities.add(key);
  }
  observe(update: Record<string, unknown>, allowLegacyCursor = false) {
    const tag = update.sessionUpdate;
    if (typeof tag !== "string") return;
    const kind = tag.endsWith("_chunk") ? tag.slice(0, -6) : tag;
    if (["user_message", "agent_message", "agent_thought", "session_message"].includes(kind) && validId(update.messageId)) {
      this.entity(JSON.stringify([kind, update.messageId]));
    } else if (["tool_call", "tool_call_update"].includes(tag) && validId(update.toolCallId)) {
      this.entity(JSON.stringify(["tool_call", update.toolCallId]));
    } else if (tag === "compaction_update" && validId(update.compactionId)) {
      this.entity(JSON.stringify(["compaction", update.compactionId]));
    }
    if (tag !== "cursor_update" || !validId(update.cursorId)) return;
    const old = this.points.get(update.cursorId);
    const proposed = anchorOf(update.anchor);
    if (update.anchor != null && !proposed && !allowLegacyCursor) return;
    if (old?.anchor && proposed && JSON.stringify(old.anchor) !== JSON.stringify(proposed)) return;
    const anchor = old?.anchor ?? proposed;
    const resolvedAnchor = anchor && this.entities.has(entityKey(anchor)) ? anchor : undefined;
    if (!resolvedAnchor && !allowLegacyCursor) return;
    const canFork = Object.hasOwn(update, "capabilities")
      ? asRecord(update.capabilities) && asRecord(update.capabilities.fork)
      : old?.canFork ?? false;
    const key = resolvedAnchor && entityKey(resolvedAnchor);
    if (this.inTurn && key && (this.currentEntities.has(key) || (!old && !this.seenCurrent && key === this.lastEntity))) this.current.add(update.cursorId);
    const position = resolvedAnchor?.position ?? (asRecord(update.anchor) && update.anchor.position === "before" ? "before" :
      asRecord(update.anchor) && update.anchor.position === "after" ? "after" : old?.position ?? "after");
    const boundary = old?.boundary ?? ((!this.seenCurrent || (resolvedAnchor?.type === "user_message" &&
      position === "before" && key === this.firstCurrentEntity)) ? "before" : "during");
    this.points.set(update.cursorId, { cursorId: update.cursorId, position, anchor: resolvedAnchor, canFork, boundary });
  }
  snapshot(currentOnly = false) {
    const order = new Map([...this.entities].map((key, index) => [key, index]));
    const position = (point: SessionForkPoint) =>
      (order.get(entityKey(point.anchor)) ?? order.size) * 2 + Number(point.position === "after");
    return [...this.points.values()].filter((point): point is SessionForkPoint => Boolean(point.anchor) && (!currentOnly || this.current.has(point.cursorId)))
      .sort((a, b) => position(a) - position(b)).map(point => ({ ...point }));
  }
  latestLegacy() {
    const point = [...this.points.values()].findLast(point => point.canFork && point.cursorId.length <= 256);
    return point && { cursorId: point.cursorId, position: point.position };
  }
}

type TrackedChild = SubagentSnapshot & {
  pending: number;
  background?: Record<string, unknown>[];
  observedActive: boolean;
  generationReserved?: boolean;
  current: boolean;
  visible: boolean;
  messages: Map<string, string>;
};
type MessageView = {
  sessionId: string; messageId: string; text?: string; truncated?: boolean;
  senderSessionId?: string; recipientSessionId?: string; senderMessageId?: string; recipientMessageId?: string;
};

function limitUtf8(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  let size = 0, end = 0;
  for (const character of text) {
    size += Buffer.byteLength(character);
    if (size > limit) break;
    end += character.length;
  }
  return text.slice(0, end);
}

function visibleText(content: unknown) {
  return (Array.isArray(content) ? content : [content]).filter(asRecord)
    .filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("");
}

function backgroundChanged(before: Record<string, unknown>[], after: Record<string, unknown>[]) {
  const identities = (items: Record<string, unknown>[]) => new Set(items.map(item =>
    JSON.stringify([item.type, item.sessionId, item.terminalId, item.toolCallId])));
  const previous = identities(before);
  const current = identities(after);
  return previous.size !== current.size || [...current].some(id => !previous.has(id));
}

export class Subagents {
  private root?: string;
  private children = new Map<string, TrackedChild>();
  private rootBackground: Record<string, unknown>[] = [];
  private reportedBackground = 0;
  private rootState?: string;
  private appendPending = false;
  private rootEnded = false;
  private observedBackgroundWork = false;
  private readonly views = new Map<string, MessageView>();
  private viewsTruncated = false;
  private replies?: Map<string, Map<string, MessageView>>;
  // A truncated message can receive further chunks or a full replacement.
  // Keep only a bounded rolling digest of the content beyond the preview.
  private readonly truncatedMessages = new Map<string, Hash>();
  private readonly recentToolStatuses = new Map<string, ToolActivity["status"]>();

  private messageProgress(key: string, prior: string, text: string, append: boolean, truncated: boolean) {
    if (!this.onExecutionProgress || (append && !text)) return;
    const previous = this.truncatedMessages.get(key);
    let changed = append || prior !== text;
    if (truncated || previous) {
      const hash = append && previous ? previous : createHash("sha256");
      if (append && !previous) hash.update(prior, "utf16le");
      hash.update(text, "utf16le");
      if (!append && previous) changed = !previous.copy().digest().equals(hash.copy().digest());
      if (truncated) {
        if (!previous && this.truncatedMessages.size >= 512)
          this.truncatedMessages.delete(this.truncatedMessages.keys().next().value!);
        this.truncatedMessages.set(key, hash);
      } else this.truncatedMessages.delete(key);
    }
    if (changed) this.onExecutionProgress();
  }

  // A sender and a recipient may each stream a view. Content and links arrive
  // independently, so resolve ownership only when projecting a confirmed reply.
  private interSessionMessage(sessionId: string, messageId: string, update: Record<string, unknown>) {
    const key = JSON.stringify([sessionId, messageId]);
    const view: MessageView = this.views.get(key) ?? { sessionId, messageId };
    if (!this.views.has(key) && this.views.size >= 512) { this.viewsTruncated = true; return; }
    for (const field of ["senderSessionId", "recipientSessionId", "senderMessageId", "recipientMessageId"] as const) {
      if (Object.hasOwn(update, field)) view[field] = validId(update[field]) ? update[field] : undefined;
    }
    if (update.content !== undefined) {
      const append = update.sessionUpdate === "session_message_chunk";
      const prior = view.text ?? "";
      const content = visibleText(update.content);
      const text = (append ? prior : "") + content;
      view.text = limitUtf8(text, 24 * 1024);
      view.truncated = text.length > view.text.length || (append && view.truncated === true);
      const sender = view.senderSessionId && this.children.get(view.senderSessionId);
      if (sender && sender.parentId === view.recipientSessionId && (sessionId === sender.sessionId || sessionId === sender.parentId))
        this.messageProgress(key, prior, content, append, view.truncated);
    }
    this.views.set(key, view);
    this.replies = undefined;
  }

  private replyTexts() {
    if (this.replies) return this.replies;
    const bySender = new Map<string, Map<string, MessageView>>();
    const aliases = new Map<string, string>();
    for (const view of this.views.values()) {
      if (view.sessionId === view.senderSessionId && view.recipientMessageId && view.recipientSessionId) {
        aliases.set(JSON.stringify([view.sessionId, view.recipientSessionId, view.recipientMessageId]), view.messageId);
      }
    }
    for (const view of this.views.values()) {
      const child = view.senderSessionId && this.children.get(view.senderSessionId);
      if (!child || child.parentId !== view.recipientSessionId || view.text === undefined) continue;
      const incoming = view.sessionId === child.parentId;
      if (!incoming && view.sessionId !== child.sessionId) continue;
      const replies = bySender.get(child.sessionId) ?? new Map<string, MessageView>();
      const senderId = incoming ? view.senderMessageId ??
        aliases.get(JSON.stringify([child.sessionId, child.parentId, view.messageId])) : view.messageId;
      const key = senderId ? "out:" + senderId : "in:" + view.messageId;
      if (incoming || !replies.has(key)) replies.set(key, view);
      bySender.set(child.sessionId, replies);
    }
    this.replies = bySender;
    return bySender;
  }
  private followup?: TrackedChild;
  private readonly evictedFollowupMessages = new Set<string>();
  private newFollowup(): TrackedChild {
    return { childKey: randomUUID(), sessionId: this.root!, parentId: this.root!, title: "父会话后续工作",
      state: "unknown", generation: 0, cancelSupported: false, text: "", pending: 0,
      observedActive: false, current: true, visible: true, messages: new Map() };
  }
  parentEnded() { this.rootEnded = true; }
  hasFollowup(id: unknown) {
    return id === this.root && this.rootEnded && this.followup !== undefined && this.followup.current &&
      (active(this.followup.state) || this.followup.state === "unknown");
  }
  private tracked(id: string) { return id === this.root && this.rootEnded ? this.followup : this.children.get(id); }
  private changed = Promise.withResolvers<void>();
  private readonly publish: (values: SubagentSnapshot[]) => void;
  private readonly onBackground?: (count: number) => void;
  private readonly onExecutionProgress?: () => void;
  private readonly graceMs: number;
  constructor(publish: (values: SubagentSnapshot[]) => void, onBackground?: (count: number) => void,
    graceMs = backgroundGraceMs, onExecutionProgress?: () => void) {
    this.publish = publish;
    this.onBackground = onBackground;
    this.onExecutionProgress = onExecutionProgress;
    this.graceMs = graceMs;
  }
  setRoot(id: string) { this.root = id; }
  snapshot(): SubagentSnapshot[] {
    const replies = this.replyTexts();
    const followupReports = this.followup && replies.get(this.followup.sessionId);
    const followupText = (this.followup?.text ?? "") +
      [...(followupReports?.values() ?? [])].map(item => item.text).join("");
    const followupTextBytes = Buffer.byteLength(limitUtf8(followupText, 24 * 1024));
    let remainingText = 256 * 1024 - followupTextBytes;
    let remainingActivities = 1024;
    let remainingActivityTitles = 64 * 1024;
    // A replay reconstructs associations. Only current work belongs to this dispatch.
    // Keep ancestors of newly visible descendants so their nesting remains intact.
    const included = new Set<string>();
    for (const child of this.children.values()) {
      if (!child.visible && !replies.has(child.sessionId)) continue;
      let node: TrackedChild | undefined = child;
      while (node && !included.has(node.sessionId)) {
        included.add(node.sessionId);
        node = this.children.get(node.parentId);
      }
    }
    return [...this.children.values()].filter(child => included.has(child.sessionId))
      .concat(this.followup ? [this.followup] : []).map(({ pending, background, observedActive, generationReserved, current, visible, messages, ...view }) => {
      const reports = [...(replies.get(view.sessionId)?.values() ?? [])];
      const full = view.text + reports.map(item => item.text).join("");
      const isFollowup = view.childKey === this.followup?.childKey;
      const text = limitUtf8(full, isFollowup ? 24 * 1024 : Math.min(24 * 1024, remainingText));
      const activities = view.activities?.slice(0, remainingActivities).map(item => {
        if (!item.title) return { ...item };
        const bytes = Buffer.byteLength(item.title);
        if (remainingActivityTitles > 0 && bytes <= remainingActivityTitles) {
          remainingActivityTitles -= bytes;
          return { ...item };
        }
        remainingActivityTitles = 0;
        const { title: _title, ...withoutTitle } = item;
        return withoutTitle;
      });
      if (!isFollowup) remainingText -= Buffer.byteLength(text);
      remainingActivities -= activities?.length ?? 0;
      return { ...view, text, activities,
        ...(text.length < full.length || this.viewsTruncated || reports.some(item => item.truncated) || (activities?.length ?? 0) < (view.activities?.length ?? 0) ? { truncated: true as const } : {}) };
    });
  }
  private report() { this.publish(this.snapshot()); this.signal(); }
  private signal() {
    // A terminal's list can be populated and cleared before the parent result
    // is received. Keep the observation for that turn without counting its prompt.
    if (!this.observedBackgroundWork) {
      this.observedBackgroundWork = this.hasBackgroundWork() || (this.rootEnded && active(this.rootState ?? ""));
    }
    const count = this.backgroundCount();
    if (count !== this.reportedBackground) {
      this.reportedBackground = count;
      this.onBackground?.(count);
    }
    this.changed.resolve();
    this.changed = Promise.withResolvers<void>();
  }
  // The root list includes background subagents.
  backgroundCount() { return this.rootBackground.length; }
  isChild(id: unknown): id is string { return typeof id === "string" && this.children.has(id); }
  childKey(id: string) { return this.tracked(id)?.childKey; }
  generation(id: string) { return this.tracked(id)?.generation; }
  isActive(id: unknown) {
    if (this.hasFollowup(id)) return true;
    if (!this.isChild(id)) return false;
    const child = this.children.get(id)!;
    return child.current && (child.state !== "idle" || Boolean(child.background?.length));
  }
  cancelledSessionIds() {
    return [...this.children.values()].filter(child => child.state === "idle" && child.stopReason === "cancelled" && !child.background?.length).map(child => child.sessionId);
  }
  interaction(id: string) {
    const child = this.tracked(id);
    if (!child) return;
    // A request may precede the first state. Reserve its generation but only
    // hold the connection while the request is pending until activity is confirmed.
    if (child.current && !child.observedActive && !child.generationReserved && child.state !== "idle") {
      child.generationReserved = true;
      child.generation++;
    }
    child.visible = child.current;
    child.pending++;
    this.report();
    return () => { child.pending--; this.report(); };
  }
  private updateState(child: TrackedChild, update: unknown) {
    if (!asRecord(update)) {
      child.state = "unknown";
      child.stopReason = undefined;
      return;
    }
    child.state = ["running", "idle", "requires_action"].includes(String(update.state)) ? update.state as SubagentSnapshot["state"] : "unknown";
    if (active(child.state)) {
      if (!child.observedActive && !child.generationReserved) child.generation++;
      child.generationReserved = false;
      child.observedActive = true;
      child.visible = true;
    } else if (child.state === "idle") {
      child.observedActive = false;
      child.generationReserved = false;
    }
    child.stopReason = typeof update.stopReason === "string" ? update.stopReason : undefined;
    if (Array.isArray(update.background)) {
      const background = update.background.filter(asRecord);
      if (this.onExecutionProgress && backgroundChanged(child.background ?? [], background)) this.onExecutionProgress();
      child.background = background;
    }
  }
  observe(sessionId: string, update: Record<string, unknown>, historical = false) {
    if (!this.root || (sessionId !== this.root && !this.children.has(sessionId))) return;
    const kind = update.sessionUpdate;
    if (kind === "subagent_update" && validId(update.sessionId) && update.sessionId !== this.root && update.sessionId !== sessionId) {
      const old = this.children.get(update.sessionId);
      if (old && old.parentId !== sessionId) return;
      const child: TrackedChild = old ?? { childKey: randomUUID(), sessionId: update.sessionId, parentId: sessionId, parentKey: this.children.get(sessionId)?.childKey,
        state: "unknown", generation: 0, cancelSupported: false, text: "", pending: 0, observedActive: false, current: false, visible: !historical, messages: new Map() };
      for (const name of ["title", "description"] as const) {
        if (Object.hasOwn(update, name)) child[name] = typeof update[name] === "string" ? update[name].slice(0, 4096) : undefined;
      }
      if (!historical) {
        child.current = true;
        if (Object.hasOwn(update, "capabilities")) child.cancelSupported = asRecord(update.capabilities) && asRecord(update.capabilities.cancel);
        if (Object.hasOwn(update, "state")) this.updateState(child, update.state);
      }
      this.children.set(update.sessionId, child);
      if (!old) this.replies = undefined;
      if (!historical) this.report();
      return;
    }
    if (historical) return;
    if ((kind === "session_message" || kind === "session_message_chunk") && validId(update.messageId)) {
      this.interSessionMessage(sessionId, update.messageId, update);
      this.report();
      return;
    }
    if (sessionId === this.root) {
      if (kind === "state_update") {
        const previous = this.rootState;
        this.rootState = String(update.state);
        if (Array.isArray(update.background)) {
          const background = update.background.filter(asRecord);
          if (this.onExecutionProgress && backgroundChanged(this.rootBackground, background)) this.onExecutionProgress();
          this.rootBackground = background;
        }
        if (this.rootEnded && (this.rootState === "running" || this.rootState === "requires_action" || this.followup)) {
          this.followup ??= this.newFollowup();
          this.updateState(this.followup, update);
          this.report();
        } else if (previous !== this.rootState || Array.isArray(update.background)) {
          // Waiting uses the root state, but a root-only transition changes no child rows.
          this.signal();
        }
        return;
      }
      if (!this.rootEnded || !["agent_message", "agent_message_chunk", "tool_call", "tool_call_update"].includes(String(kind))) return;
      this.followup ??= this.newFollowup();
    }
    const child = this.tracked(sessionId)!;
    if (kind === "state_update") { child.current = true; this.updateState(child, update); }
    else if (kind === "agent_message" || kind === "agent_message_chunk") {
      if (update.content === undefined) return;
      child.visible = true;
      const text = visibleText(update.content);
      const id = typeof update.messageId === "string" ? update.messageId : "legacy";
      const append = kind === "agent_message_chunk";
      const key = JSON.stringify([sessionId, id, "agent"]);
      if (child === this.followup) {
        if (this.evictedFollowupMessages.has(id)) return;
        const prior = child.messages.get(id);
        const isNewest = prior === undefined || [...child.messages.keys()].at(-1) === id;
        if (isNewest) {
          let retainedBytes = Buffer.byteLength(child.text) - Buffer.byteLength(prior ?? "");
          const incomingBytes = Buffer.byteLength(text) + (append ? Buffer.byteLength(prior ?? "") : 0);
          for (const [oldId, oldText] of child.messages) {
            if (oldId === id || ((prior !== undefined || child.messages.size < 128) &&
                retainedBytes + incomingBytes <= 24 * 1024)) break;
            child.messages.delete(oldId);
            this.evictedFollowupMessages.add(oldId);
            this.truncatedMessages.delete(JSON.stringify([sessionId, oldId, "agent"]));
            retainedBytes -= Buffer.byteLength(oldText);
            child.truncated = true;
          }
          child.text = [...child.messages.values()].join("");
        }
      }
      if (!child.messages.has(id) && child.messages.size >= 128) {
        this.messageProgress(key, "", text, append, true);
        child.truncated = true;
        this.report();
        return;
      }
      const prior = child.messages.get(id) ?? "";
      const full = (append ? prior : "") + text;
      const available = Math.max(0, 24 * 1024 - Buffer.byteLength(child.text) + Buffer.byteLength(prior));
      const bounded = limitUtf8(full, available);
      const truncated = bounded.length < full.length || (append && this.truncatedMessages.has(key));
      this.messageProgress(key, prior, text, append, truncated);
      if (bounded.length < full.length) child.truncated = true;
      child.messages.set(id, bounded);
      child.text = [...child.messages.values()].join("");
    } else if ((kind === "tool_call" || kind === "tool_call_update") && validId(update.toolCallId)) {
      child.visible = true;
      const activities = child.activities ??= [];
      const prior = activities.find(item => item.id === update.toolCallId);
      if (!prior && activities.length >= 128) {
        if (this.onExecutionProgress) {
          const key = JSON.stringify([sessionId, update.toolCallId]);
          const previous = this.recentToolStatuses.get(key);
          const { status } = v2ToolActivity(update.toolCallId, update.kind, update.status ?? previous);
          if (status !== previous && previous !== "completed" && previous !== "failed" && previous !== "cancelled") {
            if (!previous && this.recentToolStatuses.size >= 128)
              this.recentToolStatuses.delete(this.recentToolStatuses.keys().next().value!);
            this.recentToolStatuses.set(key, status);
            this.onExecutionProgress();
          }
        }
        child.truncated = true;
        this.report();
        return;
      }
      const previousStatus = prior?.status;
      const nextTitle = !Object.hasOwn(update, "title")
        ? prior?.title
        : update.title === null
          ? undefined
          : typeof update.title === "string"
            ? normalizeActivityTitle(update.title)
            : prior?.title;
      const activity = prior ?? v2ToolActivity(update.toolCallId, update.kind, update.status, nextTitle);
      if (prior) {
        const updated = v2ToolActivity(update.toolCallId,
          typeof update.kind === "string" ? update.kind : activity.kind,
          typeof update.status === "string" ? update.status : activity.status,
          nextTitle);
        if (updated.kind !== activity.kind || updated.status !== activity.status || updated.title !== activity.title) {
          activity.kind = updated.kind;
          activity.status = updated.status;
          activity.at = updated.at;
          if (updated.title !== undefined) activity.title = updated.title;
          else delete activity.title;
        }
      }
      if (previousStatus !== activity.status) this.onExecutionProgress?.();
      if (!prior) activities.push(activity);
    } else return;
    this.report();
  }
  private hasBackgroundWork() {
    return this.rootBackground.length > 0 || Boolean(this.followup && (this.followup.pending || this.followup.observedActive || active(this.followup.state))) ||
      [...this.children.values()].some(child => active(child.state) || child.observedActive ||
        child.pending > 0 || Boolean(child.background?.length));
  }
  setAppendPending(pending: boolean) {
    this.appendPending = pending;
    this.signal();
  }
  hasWork() {
    return this.appendPending || (this.rootState !== undefined &&
      (active(this.rootState) || (this.rootEnded && this.rootState !== "idle"))) || this.hasBackgroundWork();
  }
  hadBackgroundWork() { return this.observedBackgroundWork; }
  // Return only after no work has been observed for the whole grace period.
  async wait() {
    for (;;) {
      while (this.hasWork()) await this.changed.promise;
      const deadline = performance.now() + this.graceMs;
      while (!this.hasWork()) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) return;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([this.changed.promise, new Promise(resolve => { timer = setTimeout(resolve, remaining); })]);
        clearTimeout(timer);
      }
    }
  }
  canCancel(key: string, generation: number) {
    const child = [...this.children.values()].find(value => value.childKey === key);
    return child && child.generation === generation && child.cancelSupported && active(child.state) ? child.sessionId : undefined;
  }
  disconnect() {
    for (const child of [...this.children.values(), ...(this.followup ? [this.followup] : [])]) {
      child.current = false;
      child.cancelSupported = false;
      if (child.state !== "idle" || child.background?.length || child.pending) child.state = "disconnected";
    }
    this.report();
  }
}
