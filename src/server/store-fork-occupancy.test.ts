import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "./store.ts";
import type { SessionForkPoint } from "../tools/adapter.ts";

const scope = "scope";
const parent = { id: "parent", scope };
const endPoint: SessionForkPoint = { cursorId: "a-end", position: "after", boundary: "after", canFork: true,
  anchor: { type: "agent_message", position: "after", messageId: "a-end" } };
const continuation = (resumeFromAssignmentId: string) => ({ sessionId: "parent", resumeFromAssignmentId, scope });
const cursorFork = (forkFromAssignmentId: string) =>
  ({ sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId, forkCursorId: endPoint.cursorId, scope });

// One settled turn in the parent session with a cursor at its end.
function settledParent(store: Store, toolId: string) {
  const first = store.createTask("p", toolId, "第一轮");
  assert.equal(store.claim()?.assignmentId, first.assignmentId);
  store.succeed(first.assignmentId, "第一轮答复", parent, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [endPoint]);
  return first;
}

function executionSession(store: Store, assignmentId: string) {
  return ((store as any).db.prepare("SELECT execution_session_id AS id FROM assignments WHERE id = ?").get(assignmentId) as
    { id: string | null }).id;
}

test("定点分叉不等原会话后续轮次，启动期间也不占用原会话", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const first = settledParent(store, "claude");
  const later = store.enqueue(first.taskId, "claude", "原会话后续", null, continuation(first.assignmentId));
  assert.equal(store.claim()?.assignmentId, later.assignmentId);

  const fork = store.enqueue(first.taskId, "claude", "分叉", null, cursorFork(first.assignmentId));
  assert.equal(store.queueSessionState("claude", "parent", true), "starting");
  const overview = store.taskDetail(first.taskId).assignments.find(item => item.assignmentId === fork.assignmentId)!;
  assert.equal(overview.activeSessionOccupant, undefined, "排队的分叉不应显示被原会话占用");
  assert.equal(store.claim()?.assignmentId, fork.assignmentId, "原会话运行时分叉应直接启动");
  assert.equal(executionSession(store, fork.assignmentId), null, "未建分支前不得以原会话名义占用");

  // Once the earlier continuation settles, the parent's next turn starts beside the starting fork.
  store.succeed(later.assignmentId, "后续答复", parent);
  const next = store.enqueue(first.taskId, "claude", "原会话再下一轮", null, continuation(later.assignmentId));
  assert.equal(store.claim()?.assignmentId, next.assignmentId, "启动中的分叉不得挡住原会话下一轮");

  store.beginFork(fork.assignmentId, fork.assignmentId);
  store.recordFork(fork.assignmentId, fork.assignmentId, "child");
  assert.equal(executionSession(store, fork.assignmentId), "child");
  assert.equal(store.queueSessionState("claude", "child"), "starting");
});

test("结果不明的定点分叉待核对时不占用原会话", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const first = settledParent(store, "claude");
  const fork = store.enqueue(first.taskId, "claude", "分叉", null, cursorFork(first.assignmentId));
  assert.equal(store.claim()?.assignmentId, fork.assignmentId);
  store.beginFork(fork.assignmentId, fork.assignmentId);
  (store as any).db.prepare("UPDATE assignments SET state = 'needs_check' WHERE id = ?").run(fork.assignmentId);
  assert.equal(store.queueSessionState("claude", "parent", true), undefined);
  const next = store.enqueue(first.taskId, "claude", "原会话下一轮", null, continuation(first.assignmentId));
  assert.equal(store.claim()?.assignmentId, next.assignmentId);
});

test("未确认可并行的工具上，定点分叉仍排在原会话之后", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const first = settledParent(store, "antigravity");
  const later = store.enqueue(first.taskId, "antigravity", "原会话后续", null, continuation(first.assignmentId));
  assert.equal(store.claim()?.assignmentId, later.assignmentId);
  const fork = store.enqueue(first.taskId, "antigravity", "分叉", null, cursorFork(first.assignmentId));
  assert.equal(store.claim(), undefined);
  assert.equal(store.queueSessionState("antigravity", "parent", true), "starting");
  const queued = store.taskDetail(first.taskId).assignments.find(item => item.assignmentId === fork.assignmentId)!;
  assert.equal(queued.activeSessionOccupant?.assignmentId, later.assignmentId);
  store.succeed(later.assignmentId, "后续答复", parent);
  assert.equal(store.claim()?.assignmentId, fork.assignmentId);
  assert.equal(executionSession(store, fork.assignmentId), "parent");
});
