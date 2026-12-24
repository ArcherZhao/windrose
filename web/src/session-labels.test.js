import assert from "node:assert/strict";
import { test } from "node:test";
import { taskSessions, taskSessionTarget } from "./session-labels.js";

const entry = (assignmentId, item) => ({ item: { assignmentId, state: "succeeded", ...item }, toolName: item.toolId });

test("按首次出现顺序给任务内会话编号，跳过审稿和未确认会话", () => {
  const entries = [
    entry("a1", { toolId: "codex", sessionId: "s1" }),
    entry("b1", { toolId: "claude", sessionId: "s2" }),
    entry("r1", { toolId: "claude", sessionId: "s3", review: {} }),
    entry("q1", { toolId: "codex", targetSessionId: "s9", sessionTargetUnconfirmed: true }),
    entry("a2", { toolId: "codex", sessionId: "s1", canResume: true }),
    entry("c1", { toolId: "codex", conversationKey: JSON.stringify(["codex", "fork"]), sessionId: "fork" }),
  ];
  const { sessions, byAssignment, multiple } = taskSessions(entries, item => item.canResume === true);
  assert.equal(multiple, true);
  assert.deepEqual(sessions.map(session => [session.name, session.toolId, session.sessionId, session.tone]),
    [["会话 1", "codex", "s1", 0], ["会话 2", "claude", "s2", 1], ["会话 3", "codex", "fork", 2]]);
  assert.equal(byAssignment.get("a2").name, "会话 1");
  assert.equal(sessions[0].resumable.item.assignmentId, "a2");
  assert.equal(sessions[1].resumable, null);
  assert.equal(byAssignment.has("r1"), false);
  assert.equal(byAssignment.has("q1"), false);
});

test("同一会话号在不同工具下视为不同会话；单个会话不算多会话", () => {
  assert.equal(taskSessions([entry("a", { toolId: "codex", sessionId: "x" }), entry("b", { toolId: "claude", sessionId: "x" })]).sessions.length, 2);
  assert.equal(taskSessions([entry("a", { toolId: "codex", sessionId: "x" }), entry("b", { toolId: "codex", sessionId: "x" })]).multiple, false);
});

test("taskSessionTarget 统一按派发和已核验已有会话识别任务内发送目标", () => {
  const sessions = taskSessions([
    entry("a1", { toolId: "codex", sessionId: "s1", canResume: true }),
    entry("b1", { toolId: "claude", sessionId: "s2", canResume: true }),
  ], item => item.canResume === true);
  assert.equal(taskSessionTarget(sessions, "a1", null)?.name, "会话 1");
  assert.equal(taskSessionTarget(sessions, "a1", JSON.stringify(["claude", "s2"]))?.name, "会话 1");
  assert.equal(taskSessionTarget(sessions, undefined, JSON.stringify(["claude", "s2"]))?.name, "会话 2");
  assert.equal(taskSessionTarget(sessions, undefined, JSON.stringify(["claude", "outside"])), undefined);
  assert.equal(taskSessionTarget(sessions, undefined, null), undefined);
});
