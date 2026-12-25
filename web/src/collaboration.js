import { liveStates as feedbackStates } from "./task-status.js";
import { sessionKey } from "./conversation-layout.js";
import { statusNames } from "./task-status.js";
import { isValidSourceRange } from "../../src/handoff.ts";
import { isFollowup, pendingTaskActions, samePendingTaskFeedback } from "./dispatch-feedback-state.js";

const liveStates = new Set(["queued", "starting", "running"]);
const terminalErrors = new Set(["failed", "interrupted", "needs_check"]);
export function stateText(item) {
  return item.cancelledAt ? "已取消" : statusNames[item.state] ?? item.state;
}

export function revisionStatus(item, review, original) {
  const handoff = Boolean(review?.item.result?.resultId && item.sourceResultId === review.item.result.resultId);
  const originalKey = sessionKey(original?.item ?? {});
  const targetKey = sessionKey(item);
  const promptKey = item.promptSessionId && JSON.stringify([item.toolId, item.promptSessionId]);
  const accepted = item.promptAcceptedAt && targetKey && !item.sessionTargetUnconfirmed &&
    (promptKey ? promptKey === targetKey : !handoff && Boolean(item.sessionId ?? item.targetSessionId));
  const joinedOriginal = Boolean(!handoff && accepted && targetKey === originalKey);
  const joinedNew = handoff && accepted && targetKey !== originalKey;
  const label = joinedOriginal ? "已加入原会话" : joinedNew ? "已加入新会话" : item.promptSentAt ? "已发出 · 未确认加入" :
    item.state === "queued" ? "已排队" : item.state === "starting" || item.state === "running" ? "启动中" : "";
  const error = item.cancelledAt || terminalErrors.has(item.state) || item.promptRejectedCode !== undefined && item.promptRejectedCode !== null;
  const actual = item.promptRejectedCode !== undefined && item.promptRejectedCode !== null ? "加入被拒绝" :
    item.state === "failed" ? "执行失败" : stateText(item);
  const progress = [error && actual, label, item.state === "succeeded" && !error && "已交付"].filter(Boolean).join(" · ") || actual;
  return { label: handoff ? `转交新会话 · ${progress}` : progress, joinedOriginal };
}

export function sourceExcerpt(item, source) {
  if (!source || source.resultId !== item.sourceResultId) return { error: "来源不可定位或结果身份已变化。" };
  if (item.sourceRange === undefined) return { error: "当前版本无法核对引用范围。" };
  if (typeof source.text !== "string") return { pending: true };
  if (item.sourceRange === null) return { text: source.text };
  if (!isValidSourceRange(source.text, item.sourceRange)) return { error: "所选片段范围无效。" };
  return { text: source.text.slice(item.sourceRange.start, item.sourceRange.end) };
}

export function buildCollaboration(entries, sessions, reader, scope, version) {
  const byId = new Map(), byResult = new Map(), incoming = new Map(), outgoing = new Map();
  const scopeById = new Map(), nodeByKey = new Map(), nodes = [], turns = new Map();
  for (const entry of entries) {
    const { item } = entry;
    const id = item.assignmentId;
    byId.set(id, entry);
    if (item.result) byResult.set(item.result.resultId, entry);
    const session = sessions.byAssignment.get(id);
    const key = session ? JSON.stringify(["session", session.key]) : JSON.stringify(["assignment", id]);
    let node = nodeByKey.get(key);
    if (!node) {
      node = { key, order: nodes.length, session, entries: [], type: session ? "session" : item.review ? "review" : "unassigned" };
      nodes.push(node);
      nodeByKey.set(key, node);
    }
    node.entries.push(entry);
    if (!node.active && (liveStates.has(item.state) || item.state === "needs_check")) node.active = entry;
    turns.set(id, node.entries.length);
    scopeById.set(id, node);
  }
  function link(kind, source, target) {
    if (!source || source === target) return false;
    const sourceId = source.item.assignmentId, targetId = target.item.assignmentId;
    const edge = { kind, source, target, sourceId, targetId };
    if (!incoming.has(targetId)) incoming.set(targetId, []);
    incoming.get(targetId).push(edge);
    if (!outgoing.has(sourceId)) outgoing.set(sourceId, []);
    outgoing.get(sourceId).push(edge);
    return true;
  }
  const missing = new Set();
  // A source moved to (or forked from) another task is a link out, not a lost source.
  const external = new Map();
  function unresolved(item, kind, anchor, local) {
    const id = item.assignmentId;
    const origin = item.sourceTasks?.[kind];
    if (!origin?.taskId || local) return missing.add(id);
    if (!external.has(id)) external.set(id, []);
    external.get(id).push({ kind, anchor, taskId: origin.taskId, title: origin.title });
  }
  for (const entry of entries) {
    const { item } = entry;
    if (item.review) {
      const source = byId.get(item.review.sourceAssignmentId);
      if (!source || !item.review.sourceResultId || source.item.result?.resultId !== item.review.sourceResultId ||
          !link("review", source, entry)) missing.add(item.assignmentId);
    } else {
      const revisionReview = byId.get(item.revisionOfReviewId);
      const revisionOriginal = byId.get(revisionReview?.item.review?.sourceAssignmentId);
      const validRevision = Boolean(revisionReview?.item.review && revisionOriginal?.item.result?.resultId &&
        revisionOriginal.item.result.resultId === revisionReview.item.review.sourceResultId);
      if (item.sourceResultId && !(validRevision && revisionReview.item.result?.resultId === item.sourceResultId)) {
        if (!link("handoff", byResult.get(item.sourceResultId), entry)) {
          unresolved(item, "handoff", `result-${item.sourceResultId}`, byResult.has(item.sourceResultId));
        }
      }
      const forkId = item.forkDeliveredFromAssignmentId ?? item.forkFromAssignmentId;
      if (forkId && !link("fork", byId.get(forkId), entry)) unresolved(item, "fork", `assignment-${forkId}`, byId.has(forkId));
      if (item.revisionOfReviewId && (!validRevision || !link("revision", revisionReview, entry))) {
        unresolved(item, "revision", `assignment-${item.revisionOfReviewId}`, Boolean(revisionReview));
      }
    }
  }
  const childrenById = new Map();
  for (const node of nodes) {
    // A canonical placement only attaches to an earlier scope, so corrupted or cyclic provenance
    // cannot hide a session. Cross-references remain reachable through the corresponding turns.
    const edge = (incoming.get(node.entries[0].item.assignmentId) ?? [])
      .find(edge => (edge.kind !== "revision" || edge.target.item.sourceResultId === edge.source.item.result?.resultId) &&
        scopeById.get(edge.sourceId).order < node.order);
    node.parent = edge;
    if (edge) {
      if (!childrenById.has(edge.sourceId)) childrenById.set(edge.sourceId, []);
      childrenById.get(edge.sourceId).push(node);
    }
  }
  const { groups, groupById } = readingGroups(entries, sessions, incoming);
  const supportsChildren = entries.some(({item}) => item.processFeedback?.subagents?.some(child => !isFollowup(child)));
  function bodyFor(id) {
    const item = byId.get(id)?.item;
    if (!item) return;
    if (item.bodiesLoaded !== false) return item;
    const entry = reader?.get(id);
    if (entry && entry.scope === scope && entry.state === item.state && entry.resultId === item.result?.resultId &&
        (item.state === "succeeded" || entry.version === version)) return entry.body;
  }
  return {
    byId, byResult, nodes, turns, incoming, outgoing, missing, external, childrenById, sessions, reader, bodyFor,
    scopeFor: id => scopeById.get(id),
    groups,
    groupFor: id => groupById.get(id),
    // Reading follows the session a dispatch belongs to; a review is read inside the reviewed session.
    entriesFor: id => groupById.get(id)?.entries ?? [],
    visible: nodes.length > 1 || outgoing.size > 0 || supportsChildren || entries.some(({item}) => item.state === "needs_check"),
  };
}

// The reading view groups a task by session. A review joins the group of the turn it
// reviews and follows that turn; dispatches without a confirmed session, and reviews
// whose source cannot be located, share one trailing "pending" group. Session groups
// keep the alias order so a late-confirmed session is appended, never inserted.
function readingGroups(entries, sessions, incoming) {
  const hostById = new Map();
  function hostOf(entry) {
    const id = entry.item.assignmentId;
    if (hostById.has(id)) return hostById.get(id);
    hostById.set(id, null);
    const source = entry.item.review ? incoming.get(id)?.find(edge => edge.kind === "review")?.source : entry;
    const host = source === entry ? entry : source ? hostOf(source) : null;
    hostById.set(id, host);
    return host;
  }
  const reviewsByHost = new Map();
  const bySession = new Map();
  const pending = { key: "pending", session: null, main: [] };
  for (const entry of entries) {
    const host = hostOf(entry);
    if (host && host !== entry) {
      if (!reviewsByHost.has(host)) reviewsByHost.set(host, []);
      reviewsByHost.get(host).push(entry);
      continue;
    }
    const session = sessions.byAssignment.get(entry.item.assignmentId);
    let group = pending;
    if (session) {
      group = bySession.get(session.key);
      if (!group) bySession.set(session.key, group = { key: JSON.stringify(["session", session.key]), session, main: [] });
    }
    group.main.push(entry);
  }
  const ordered = [...bySession.values()].sort((a, b) => a.session.index - b.session.index);
  if (pending.main.length) ordered.push(pending);
  const groupById = new Map();
  const groups = ordered.map(({ key, session, main }) => {
    const group = { key, session, entries: main.flatMap(entry => [entry, ...reviewsByHost.get(entry) ?? []]) };
    for (const entry of group.entries) groupById.set(entry.item.assignmentId, group);
    return group;
  });
  return { groups, groupById };
}

// Status shown on a session tab: execution, pending actions and failure across the
// group, including inline reviews. Failure only reflects the group's latest turn.
// A group's latest ordinary turn (a review only when the group has nothing else):
// what its tab opens and what its status describes.
export function groupLatest(group) {
  return (group.entries.findLast(entry => !entry.item.review) ?? group.entries.at(-1))?.item;
}

export function groupStatus(group, countsById) {
  const summary = { approval: 0, elicitation: 0, needs_check: 0, childWaiting: false };
  let active = false;
  for (const { item } of group.entries) {
    const counts = countsById?.get(item.assignmentId);
    if (counts) {
      summary.approval += counts.approval;
      summary.elicitation += counts.elicitation;
      summary.needs_check += counts.needs_check;
      summary.childWaiting ||= counts.childWaiting;
    }
    if (liveStates.has(item.state)) active = true;
  }
  const last = groupLatest(group);
  const error = Boolean(last && (last.cancelledAt || last.state === "failed" || last.state === "interrupted"));
  return { active, error, count: summary.approval + summary.elicitation + summary.needs_check, summary, last };
}

// A finished review starts folded once it has been acted on: dismissed, revised,
// passed, or followed by a verdict on the original saved after this review finished.
export function reviewHandled(item, original, projection) {
  if (!item.review || item.state !== "succeeded" || item.cancelledAt) return false;
  if (item.verdict || item.review.parsedVerdict === "PASS") return true;
  if (projection?.outgoing.get(item.assignmentId)?.some(edge => edge.kind === "revision")) return true;
  return Date.parse(original?.verdict?.updatedAt) >= Date.parse(item.finishedAt);
}

function interval(item) {
  const start = Date.parse(item.startedAt);
  const end = item.state === "running" || item.state === "starting" ? Infinity : Date.parse(item.finishedAt);
  return Number.isFinite(start) && end > start ? {start, end} : null;
}

export function anyOverlap(items) {
  const intervals = items.map(interval).filter(Boolean).sort((a,b)=>a.start-b.start);
  let previousEnd = -Infinity;
  for (const current of intervals) {
    if (current.start < previousEnd) return true;
    previousEnd = current.end;
  }
  return false;
}

export function branchSummary(edge, projection) {
  const scope = projection.scopeFor(edge.targetId);
  // Every revision belongs to a specific dispatch, even when several return
  // to the same conversation. Other branches summarize subsequent turns.
  const entry = edge.kind === "revision" ? edge.target : scope.active ?? scope.entries.at(-1);
  return { length: scope.entries.length, entry, state: stateText(entry.item), scope };
}

const emptyFeedback = new Map();
const feedbackByProjection = new WeakMap();

function addAction(counts, key, kind, count) {
  let summary = counts.get(key);
  if (!summary) {
    summary = { approval: 0, elicitation: 0, needs_check: 0, childWaiting: false };
    counts.set(key, summary);
  }
  if (kind === "childWaiting") summary.childWaiting = true;
  else summary[kind] += count;
}

function sameGraphInputs(previous, current, liveSources) {
  if (previous === current) return true;
  // The store retains past previews. Only executing assignments use live
  // feedback. Archived trees and unsettled operations have separate versions.
  for (const { id } of liveSources) {
    if (!samePendingTaskFeedback(previous.get(id), current.get(id))) return false;
  }
  return true;
}

// Task-level aggregation is shared by the visibility control, graph and all mounted branch lists.
// Keep token chunks and editing operation values outside the published graph snapshot.
export function createCollaborationFeedback(projection, store, taskId) {
  const assignments = [...projection.byId.values()].map(({item}) => item);
  let liveSources;
  let childrenById = new Map(), waitingIds = new Set();
  const listeners = new Set();
  let previousFeedback, previousOperations, previousActive, previousSummaryOnly, previousHistory;
  let signature, snapshot, published, nextDeadline = Infinity, timer, unsubscribe = [];

  function observedTree(feedback, id) {
    const live = feedback.get(id);
    return live?.taskId === taskId && Array.isArray(live.subagents) ? live : undefined;
  }

  function childSummary(id, archived, live) {
    const source = live ? live.subagents : archived;
    if (!source?.length) return;
    const children = source.filter(child => !isFollowup(child)).map(child => ({
      childKey: child.childKey, parentKey: child.parentKey, title: child.title, description: child.description,
      state: live?.stale ? "unknown" : child.state,
    }));
    if (!children.length) return;
    const previous = childrenById.get(id);
    return previous && JSON.stringify(previous) === JSON.stringify(children) ? previous : children;
  }

  // The archived summary depends on the history version, while only executing
  // assignments can replace their trees with live feedback (including empty).
  function refreshChildren(feedback, historyVersion) {
    let next;
    if (!liveSources || previousHistory !== historyVersion) {
      liveSources = [];
      next = new Map();
      for (const item of assignments) {
        const id = item.assignmentId;
        const history = projection.bodyFor(id)?.processFeedback ?? item.processFeedback;
        const archived = history?.subagents;
        const executing = feedbackStates.has(item.state);
        if (executing) liveSources.push({ id, archived });
        const children = childSummary(id, archived, executing ? observedTree(feedback, id) : undefined);
        if (children) next.set(id, children);
      }
      previousHistory = historyVersion;
      if (next.size === childrenById.size && [...next].every(([id, children]) => childrenById.get(id) === children)) {
        return false;
      }
      waitingIds = new Set();
      for (const [id, children] of next) {
        if (children.some(child => child.state === "requires_action")) waitingIds.add(id);
      }
    } else {
      for (const { id, archived } of liveSources) {
        const before = observedTree(previousFeedback, id);
        const live = observedTree(feedback, id);
        if (before?.subagents === live?.subagents && Boolean(before?.stale) === Boolean(live?.stale)) continue;
        const children = childSummary(id, archived, live);
        if (children === childrenById.get(id)) continue;
        next ??= new Map(childrenById);
        if (children) next.set(id, children);
        else next.delete(id);
        if (children?.some(child => child.state === "requires_action")) waitingIds.add(id);
        else waitingIds.delete(id);
      }
    }
    if (!next) return false;
    childrenById = next;
    return true;
  }

  function getSnapshot() {
    const feedback = store?.getSnapshot() ?? emptyFeedback;
    const operations = store?.getPendingOperations?.() ?? emptyFeedback;
    const active = store?.operationsActive?.() ?? true;
    const summaryOnly = !(store?.approvalDetailsVisible?.() ?? true);
    const historyVersion = projection.reader?.historyVersion();
    const now = performance.now();
    if (snapshot && previousOperations === operations &&
        previousActive === active && previousSummaryOnly === summaryOnly && previousHistory === historyVersion &&
        now < nextDeadline && sameGraphInputs(previousFeedback, feedback, liveSources)) {
      previousFeedback = feedback;
      return snapshot;
    }
    const childrenChanged = refreshChildren(feedback, historyVersion);
    previousFeedback = feedback;
    previousOperations = operations;
    previousActive = active;
    previousSummaryOnly = summaryOnly;
    const actions = pendingTaskActions(feedback, taskId, assignments, operations, { now, active, summaryOnly });
    nextDeadline = actions.find(action => action.deadline !== undefined)?.deadline ?? Infinity;
    const countsById = new Map(), countsByScope = new Map();
    for (const action of actions) {
      addAction(countsById, action.assignmentId, action.kind, action.count);
      addAction(countsByScope, projection.scopeFor(action.assignmentId).key, action.kind, action.count);
    }
    const nextSignature = JSON.stringify([...countsById]);
    if (childrenChanged || signature !== nextSignature) {
      signature = nextSignature;
      for (const id of waitingIds) {
        addAction(countsById, id, "childWaiting");
        addAction(countsByScope, projection.scopeFor(id).key, "childWaiting");
      }
      snapshot = { countsById, countsByScope, childrenById };
    }
    return snapshot;
  }

  function refresh() {
    const current = getSnapshot();
    clearTimeout(timer);
    if (Number.isFinite(nextDeadline) && listeners.size) {
      timer = setTimeout(refresh, Math.min(2147483647, Math.max(1, nextDeadline - performance.now() + 1)));
    }
    if (published === current) return;
    published = current;
    for (const listener of listeners) listener();
  }

  function subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) {
      unsubscribe = [store?.subscribeSnapshot?.(refresh), store?.subscribePendingOperations?.(refresh),
        projection.reader?.subscribeHistory(refresh)].filter(Boolean);
      refresh();
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) {
        unsubscribe.forEach(stop => stop());
        unsubscribe = [];
        clearTimeout(timer);
      }
    };
  }

  return { getSnapshot, subscribe };
}

export function collaborationFeedback(projection, store, taskId) {
  // The projection is immutable for each render and task; only the external feedback changes.
  let source = feedbackByProjection.get(projection);
  if (!source || source.store !== store || source.taskId !== taskId) {
    source = {store, taskId, ...createCollaborationFeedback(projection, store, taskId)};
    feedbackByProjection.set(projection, source);
  }
  return source;
}

export function collaborationActionLabel(summary) {
  if (!summary) return "";
  const labels = [[summary.approval, "待审批"], [summary.elicitation, "待回答"], [summary.needs_check, "待核对"]]
    .filter(([count]) => count > 0).map(([count,label]) => `${count} 项${label}`);
  return labels.join(" · ") || (summary.childWaiting ? "等待操作" : "");
}
