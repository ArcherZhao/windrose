import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationGroups } from "./conversation-layout.js";

function delivered(assignmentId, conversationKey, start, end) {
  return { item: {
    assignmentId, conversationKey, state: "succeeded",
    startedAt: new Date(start).toISOString(), finishedAt: new Date(end).toISOString(),
  } };
}

test("并行分栏保留缺少会话身份的历史记录顺序", () => {
  const first = delivered("first", "a", 0, 300);
  const legacy = delivered("legacy", null, 50, 100);
  const second = delivered("second", "b", 150, 250);
  assert.deepEqual(conversationGroups([first, legacy, second]).map(group => group.id), ["first", "legacy", "second"]);
  const [parallel] = conversationGroups([first, second]);
  assert.deepEqual(Array.from(parallel.columns.keys()), ["a", "b"]);
});
