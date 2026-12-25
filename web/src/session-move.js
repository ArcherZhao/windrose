import { sessionKey } from "./conversation-layout.js";

export const taskMovePath = /^\/api\/tasks\/([^/]+)\/(?:sessions\/move|merge)$/;

const activeStates = new Set(["queued", "starting", "running", "needs_check"]);

// The segments a task can move, mirroring the workstation: one per session key, and one per
// dispatch without a session. A review goes with the turn it reviews. `blocked` holds the
// reasons the workstation is sure to reject; it can still reject for reasons only it knows.
export function taskSegments(assignments) {
  const segmentOf = new Map();
  const segments = new Map();
  for (const item of assignments) {
    if (item.review) continue;
    segmentOf.set(item.assignmentId, sessionKey(item) ?? `assignment:${item.assignmentId}`);
  }
  for (const item of assignments) {
    if (item.review) segmentOf.set(item.assignmentId, segmentOf.get(item.review.sourceAssignmentId) ?? `assignment:${item.assignmentId}`);
  }
  for (const item of assignments) {
    const key = segmentOf.get(item.assignmentId);
    let segment = segments.get(key);
    if (!segment) {
      segment = { key, items: [], blocked: [] };
      segments.set(key, segment);
    }
    segment.items.push(item);
  }
  for (const segment of segments.values()) {
    const reasons = new Set();
    for (const item of segment.items) {
      if (activeStates.has(item.state)) reasons.add("会话进行中，结束后再移动");
      if (item.paOriginated) reasons.add("这是个人助理委托的会话，暂不支持移动");
    }
    segment.blocked = [...reasons];
    // A fork's first turn names the turn it branched from.
    const first = segment.items.find(item => !item.review);
    const forkId = first?.forkDeliveredFromAssignmentId ?? first?.forkFromAssignmentId;
    segment.forkParent = forkId ? segmentOf.get(forkId) : undefined;
  }
  return { segments: [...segments.values()], segmentOf };
}

// Whether a composer source points into the moved turns.
export function sourceMoved(source, movedIds, resultOwners) {
  if (!source) return false;
  return [source.assignmentId, source.forkFromAssignmentId, source.revisionOfReviewId, resultOwners.get(source.resultId)]
    .some(id => id && movedIds.has(id));
}

// What a send target can point at in a task: its turns, the results they own and their sessions.
export function taskTurns(assignments = []) {
  return {
    ids: new Set(assignments.map(item => item.assignmentId)),
    owners: new Map(assignments.flatMap(item => item.result?.resultId ? [[item.result.resultId, item.assignmentId]] : [])),
    sessions: new Map(assignments.flatMap(item => item.conversationKey ? [[item.assignmentId, item.conversationKey]] : [])),
  };
}

// Turns of `previous` that `current` no longer holds, with the sessions that left entirely.
export function turnsGone(previous, current) {
  const moved = new Set([...previous.ids].filter(id => !current.ids.has(id)));
  const remaining = new Set(current.sessions.values());
  const sessions = new Set([...moved].flatMap(id => {
    const key = previous.sessions.get(id);
    return key && !remaining.has(key) ? [key] : [];
  }));
  return { moved, sessions };
}

// The overview asks a workstation page to open the merge dialog for a task through `?merge`.
export function mergeRequestLink(link, base) {
  const url = new URL(link, base);
  url.searchParams.set("merge", "1");
  return url.pathname + url.search + url.hash;
}
