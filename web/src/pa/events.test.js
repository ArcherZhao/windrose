import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeEvents } from "./events.js";

test("PA 增量保留原顺序，替换撤权记录并移除已删除的历史", () => {
  const initial = { reset: true, recipient: "model", snapshot: "a", events: [
    { id: "old", position: 3, seq: 3, text: "旧正文", sourceRefs: ["旧来源"] },
    { id: "deleted", position: 4, seq: 4, text: "已删除" },
    { id: "last", position: 5, seq: 5 },
  ] };
  const delta = { recipient: "model", snapshot: "b", removed: ["deleted"], events: [
    { id: "earlier", position: 2, seq: 2 },
    { id: "old", position: 3, seq: 8, status: "revoked", text: "" },
    { id: "new", position: 6, seq: 9 },
  ] };
  const merged = mergeEvents(initial, delta);
  assert.deepEqual(merged.events.map(item => item.id), ["earlier", "old", "last", "new"]);
  assert.equal(merged.events[2], initial.events[2]);
  assert.doesNotMatch(JSON.stringify(merged), /旧正文|旧来源|已删除/);
  assert.equal(mergeEvents(merged, { unchanged: true, snapshot: "b" }), merged);
  assert.throws(() => mergeEvents(merged, { unchanged: true, snapshot: "a" }), /快照已失效/);
  const reset = { reset: true, recipient: "new-model", snapshot: "c", events: [] };
  assert.deepEqual(mergeEvents(merged, reset), reset);
  assert.throws(() => mergeEvents(merged, { ...delta, recipient: "other" }), /快照已失效/);
});
