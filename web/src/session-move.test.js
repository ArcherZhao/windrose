import assert from "node:assert/strict";
import { test } from "node:test";
import { forkPointDraftKey, forkTargetInput, forkTargetKey, forkTargetSource } from "./composer-draft.js";
import { sourceMoved, taskMovePath, taskSegments } from "./session-move.js";

const turn = (assignmentId, sessionId, extra = {}) => ({ assignmentId, toolId: "codex", state: "succeeded",
  conversationKey: sessionId ? JSON.stringify(["codex", sessionId]) : null, ...extra });

test("片段按会话键划分，无会话派发各自成段，审稿随被审轮次", () => {
  const { segments, segmentOf } = taskSegments([
    turn("a1", "one"), turn("b1", "two", { forkFromAssignmentId: "a1" }), turn("f1", null, { state: "failed" }),
    turn("r1", "reviewer", { review: { sourceAssignmentId: "a1" } }), turn("a2", "one"),
    turn("orphan", "reviewer", { review: { sourceAssignmentId: "gone" } }),
  ]);
  const one = JSON.stringify(["codex", "one"]);
  const two = JSON.stringify(["codex", "two"]);
  assert.deepEqual(segments.map(segment => [segment.key, segment.items.map(item => item.assignmentId)]), [
    [one, ["a1", "r1", "a2"]], [two, ["b1"]], ["assignment:f1", ["f1"]], ["assignment:orphan", ["orphan"]],
  ]);
  assert.equal(segmentOf.get("r1"), one);
  assert.equal(segments[1].forkParent, one);
  assert.ok(segments.every(segment => !segment.blocked.length));
});

test("进行中、待核对和个人助理委托的片段写明拒绝原因", () => {
  const { segments } = taskSegments([
    turn("a1", "one"), turn("a2", "one", { state: "needs_check" }),
    turn("q1", null, { state: "queued" }), turn("p1", "pa", { paOriginated: true }),
    turn("r1", "reviewer", { state: "running", review: { sourceAssignmentId: "p1" } }),
  ]);
  assert.deepEqual(segments.map(segment => segment.blocked), [
    ["会话进行中，结束后再移动"], ["会话进行中，结束后再移动"],
    ["这是个人助理委托的会话，暂不支持移动", "会话进行中，结束后再移动"],
  ]);
});

test("发送来源指向被移走的轮次时需要重置", () => {
  const moved = new Set(["a1", "review"]);
  const owners = new Map([["res-a1", "a1"], ["res-b1", "b1"]]);
  assert.equal(sourceMoved({ assignmentId: "a1" }, moved, owners), true);
  assert.equal(sourceMoved({ resultId: "res-a1" }, moved, owners), true);
  assert.equal(sourceMoved({ forkFromAssignmentId: "a1", cursorId: "c" }, moved, owners), true);
  assert.equal(sourceMoved({ assignmentId: "b1", revisionOfReviewId: "review" }, moved, owners), true);
  assert.equal(sourceMoved({ resultId: "res-b1" }, moved, owners), false);
  assert.equal(sourceMoved(null, moved, owners), false);
  assert.ok(taskMovePath.test("/api/tasks/t/sessions/move") && taskMovePath.test("/api/tasks/t/merge"));
  assert.equal(taskMovePath.test("/api/tasks/t/lifecycle"), false);
});

test("分叉目标计入草稿身份，新任务标题不计入；请求与恢复形态互转", () => {
  const point = { forkFromAssignmentId: "a1", cursorId: "after" };
  const here = forkPointDraftKey("task", point);
  assert.equal(here, JSON.stringify(["fork", "task", "a1", "after"]));
  const fresh = forkPointDraftKey("task", { ...point, target: { new: true, title: "甲" } });
  assert.notEqual(fresh, here);
  assert.equal(forkPointDraftKey("task", { ...point, target: { new: true, title: "乙" } }), fresh);
  assert.notEqual(forkPointDraftKey("task", { ...point, target: { taskId: "other", title: "其他" } }), fresh);
  assert.deepEqual(forkTargetInput({ new: true, title: "  新任务 " }), { new: { title: "新任务" } });
  assert.deepEqual(forkTargetInput({ new: true, title: " " }), { new: {} });
  assert.deepEqual(forkTargetInput({ taskId: "other", title: "其他" }), { taskId: "other" });
  assert.equal(forkTargetInput(undefined), undefined);
  assert.deepEqual(forkTargetSource({ new: { title: "新任务" } }), { new: true, title: "新任务" });
  assert.deepEqual(forkTargetSource({ taskId: "other" }), { taskId: "other" });
  assert.equal(forkTargetKey(forkTargetInput({ taskId: "other" })), forkTargetKey({ taskId: "other", title: "其他" }));
  assert.equal(forkTargetKey(forkTargetInput({ new: true })), "new");
});

test("刷新前后对比得出离开任务的轮次与整段离开的会话", async () => {
  const { taskTurns, turnsGone, mergeRequestLink } = await import("./session-move.js");
  const before = taskTurns([
    turn("a1", "one", { result: { resultId: "r1" } }), turn("a2", "one"), turn("b1", "two"), turn("f1", null),
  ]);
  assert.deepEqual([...before.owners], [["r1", "a1"]]);
  const partly = turnsGone(before, taskTurns([turn("a1", "one"), turn("b1", "two")]));
  assert.deepEqual([...partly.moved], ["a2", "f1"]);
  assert.deepEqual([...partly.sessions], []);
  const whole = turnsGone(before, taskTurns([turn("b1", "two")]));
  assert.deepEqual([...whole.sessions], [JSON.stringify(["codex", "one"])]);
  assert.equal(turnsGone(before, before).moved.size, 0);
  assert.equal(mergeRequestLink("/w/x/?task=t#assignment-a", "https://h/"), "/w/x/?task=t&merge=1#assignment-a");
});
