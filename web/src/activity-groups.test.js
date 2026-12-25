import assert from "node:assert/strict";
import { test } from "node:test";
import { groupMessageParts, visibleMessageParts } from "./activity-groups.js";

const act = (id, kind = "execute", title = undefined) => ({
  type: "data-activity",
  id,
  data: { kind, status: "completed", at: "2026-01-01T00:00:00Z", ...(title ? { title } : {}) },
});
const thought = (id, text = "思考") => ({ type: "data-thought", id, data: { text } });
const text = (id, value) => ({ type: "text", id, messageId: id, text: value });
const resultText = (id, start, end) => ({ type: "result-text", id, start, end });
const notice = id => ({ type: "data-notice", id, data: { title: "提示" } });

test("中间思考归入活动组，首尾思考留在组外", () => {
  const parts = [thought("t0", "首"), act("a1", "read"), thought("t1", "中"), act("a2", "execute"), thought("t2", "尾")];
  const grouped = groupMessageParts(parts);
  assert.deepEqual(grouped.map(item => item.type), ["data-thought", "activity-group", "data-thought"]);
  assert.equal(grouped[0].id, "t0");
  assert.equal(grouped[1].id, "a1");
  assert.deepEqual(grouped[1].items.map(item => item.id), ["a1", "t1", "a2"]);
  assert.equal(grouped[1].latestActivity.id, "a2");
  assert.equal(grouped[2].id, "t2");
});

test("正文、result-text、提示、压缩与纠偏打断分组，空正文和空思考不打断", () => {
  const parts = [
    act("a1", "read"),
    text("empty", ""),
    thought("empty-t", ""),
    act("a2", "edit"),
    text("body", "正文"),
    act("a3", "search"),
    resultText("r1", 0, 4),
    act("a4", "execute"),
    notice("n1"),
    act("a5", "fetch"),
    act("a6", "other"),
  ];
  const grouped = groupMessageParts(parts);
  assert.deepEqual(grouped.map(item => [item.type, item.id]), [
    ["activity-group", "a1"],
    ["text", "body"],
    ["data-activity", "a3"],
    ["result-text", "r1"],
    ["data-activity", "a4"],
    ["data-notice", "n1"],
    ["activity-group", "a5"],
  ]);
  assert.deepEqual(grouped[0].items.map(item => item.id), ["a1", "a2"]);
  assert.deepEqual(grouped[6].items.map(item => item.id), ["a5", "a6"]);
});

test("单条活动不折叠，后跟思考照常显示", () => {
  const grouped = groupMessageParts([act("only"), thought("t1", "后续思考")]);
  assert.deepEqual(grouped.map(item => [item.type, item.id]), [
    ["data-activity", "only"],
    ["data-thought", "t1"],
  ]);
});

test("visibleMessageParts 过滤空正文、空思考与空 result-text", () => {
  const visible = visibleMessageParts([
    text("t0", ""),
    text("t1", "hi"),
    thought("th0", ""),
    thought("th1", "ok"),
    resultText("r0", 5, 5),
    resultText("r1", 0, 5),
    act("a1"),
  ]);
  assert.deepEqual(visible.map(item => item.id), ["t1", "th1", "r1", "a1"]);
});
