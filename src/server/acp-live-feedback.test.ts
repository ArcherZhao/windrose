import assert from "node:assert/strict";
import { test } from "node:test";
import { editLiveMessage, liveSnapshot, type LiveDispatch } from "./dispatch-runtime.ts";

function feedback(): LiveDispatch {
  return { assignmentId: "assignment", taskId: "task", toolId: "tool", startedAt: "2026-01-01T00:00:00Z",
    stage: "running", revision: 0, partsRevision: 0, truncated: false, preview: "", bytes: 0, thoughtBytes: 0,
    pendingSurrogate: "", parts: [] };
}

test("ACP v2 文本修订保留首现顺序，清空后恢复原位置，思考与正文按类型隔离", () => {
  const live = feedback();
  editLiveMessage(live, "text", "first", "", true);
  editLiveMessage(live, "text", "second", "第二条", false);
  editLiveMessage(live, "thought", "first", "思考", false);
  editLiveMessage(live, "text", "first", "撤回内容", false);
  assert.equal(live.preview, "撤回内容第二条");
  editLiveMessage(live, "text", "first", "", true);
  assert.equal(live.preview, "第二条");
  const snapshot = liveSnapshot(live, live.startedAt, "parts");
  assert.equal(snapshot.parts?.filter(part => part.type === "text").length, 1);
  editLiveMessage(live, "text", "first", "新内容", false);
  editLiveMessage(live, "thought", "first", "修订", true);
  assert.equal(live.preview, "新内容第二条");
  const final = liveSnapshot(live, live.startedAt, "parts");
  assert.deepEqual(final.parts?.map(part => part.type === "text" ? part.text : part.data), ["新内容", "第二条", { text: "修订" }]);
});

test("ACP v2 正文与思考跨工具活动增量追加，不重建列表或挪动活动", () => {
  const live = feedback();
  editLiveMessage(live, "text", "same", "正", false);
  editLiveMessage(live, "thought", "same", "思", false);
  const { parts, revision, partsRevision } = live;
  const activity = { type: "data-activity", id: "tool:acp:1",
    data: { kind: "read", status: "completed", at: live.startedAt } } as const;
  parts.push(activity);
  editLiveMessage(live, "text", "same", "文", false);
  editLiveMessage(live, "thought", "same", "考", false);
  assert.equal(live.parts, parts);
  assert.equal(live.parts[2], activity);
  assert.deepEqual(parts.slice(0, 2).map(part => part.type === "text" ? part.text : part.data), ["正文", { text: "思考" }]);
  assert.equal(live.preview, "正文");
  assert.equal(live.bytes, 6);
  assert.equal(live.thoughtBytes, 6);
  assert.equal(live.revision, revision + 2);
  assert.equal(live.partsRevision, partsRevision + 2);
});

test("ACP v2 已截断消息缩短后其他消息重新可见", () => {
  const live = feedback();
  editLiveMessage(live, "text", "a", "中".repeat(20_000), false);
  editLiveMessage(live, "text", "b", "可恢复", false);
  assert.ok(live.truncated);
  assert.ok(!live.preview.includes("可恢复"));
  editLiveMessage(live, "text", "a", "结束", true);
  assert.equal(live.preview, "结束可恢复");
  assert.equal(live.truncated, false);
});

test("ACP v2 中文截断后不将后续文本填入不完整的预览前缀", () => {
  const live = feedback();
  const first = "a" + "中".repeat(8192);
  editLiveMessage(live, "text", "a", first, false);
  editLiveMessage(live, "text", "b", "后", false);
  editLiveMessage(live, "text", "c", "Z", false);
  assert.equal(live.preview, "a" + "中".repeat(8191));
  assert.ok(live.truncated);
  assert.ok((first + "后Z").startsWith(live.preview));
  assert.deepEqual(liveSnapshot(live, live.startedAt, "parts").parts?.map(part => part.type === "text" && part.text), [live.preview]);
  editLiveMessage(live, "text", "a", "短", true);
  assert.equal(live.preview, "短后Z");
  assert.equal(live.truncated, false);
});

test("ACP v2 长消息 ID 不放大实时快照，并保持消息独立修订", () => {
  const live = feedback();
  const prefix = "x".repeat(4096);
  for (let index = 0; index < 128; index++) editLiveMessage(live, "text", prefix + index, "a", false);
  editLiveMessage(live, "text", prefix + 3, "b", true);
  assert.equal(live.preview, "aaab" + "a".repeat(124));
  const snapshot = liveSnapshot(live, live.startedAt, "parts");
  const parts = snapshot.parts!;
  assert.equal(parts.length, 128);
  assert.equal(new Set(parts.map(part => part.id)).size, 128);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 128 * 1024);
});

test("ACP v2 截断后追加隐藏内容不刷新实时版本，前文缩短可恢复完整隐藏内容", () => {
  const live = feedback();
  editLiveMessage(live, "text", "a", "中".repeat(4096), false);
  editLiveMessage(live, "text", "b", "文".repeat(4097), false);
  assert.equal(live.preview, "中".repeat(4096) + "文".repeat(4096));
  assert.equal(live.truncated, true);
  editLiveMessage(live, "thought", "c", "思考", false);
  const { revision, partsRevision, parts } = live;
  for (let index = 0; index < 4095; index++) editLiveMessage(live, "text", "b", "字", false);
  assert.equal(live.parts, parts);
  assert.equal(live.revision, revision);
  assert.equal(live.partsRevision, partsRevision);
  assert.equal(liveSnapshot(live, live.startedAt, "parts", partsRevision).parts, undefined);

  editLiveMessage(live, "text", "a", "", true);
  assert.equal(live.preview, "文".repeat(4097) + "字".repeat(4095));
  assert.equal(live.truncated, false);
  assert.ok(live.partsRevision > partsRevision);
});

test("ACP v2 空消息和无变化的修订不刷新实时版本，截断标志变化仍更新", () => {
  const live = feedback();
  editLiveMessage(live, "text", "a", "X".repeat(24 * 1024), false);
  const { revision, partsRevision } = live;
  editLiveMessage(live, "text", "a", "X".repeat(24 * 1024), true);
  editLiveMessage(live, "thought", "hidden", "", true);
  assert.equal(live.revision, revision);
  assert.equal(live.partsRevision, partsRevision);

  editLiveMessage(live, "text", "b", "中", false);
  assert.equal(live.truncated, true);
  assert.ok(live.revision > revision);
  assert.equal(live.partsRevision, partsRevision);
  editLiveMessage(live, "text", "b", "", true);
  assert.equal(live.truncated, false);
  assert.equal(live.partsRevision, partsRevision);
});

test("ACP v2 追加及跨块代理对在字节限制前保持正确内容和顺序", () => {
  const live = feedback();
  editLiveMessage(live, "text", "a", "a".repeat(24572), false);
  editLiveMessage(live, "text", "a", "\uD83D", false);
  assert.equal(live.bytes, 24575);
  editLiveMessage(live, "text", "a", "\uDE00", false);
  assert.equal(live.preview, "a".repeat(24572) + "😀");
  assert.equal(live.bytes, 24576);
  assert.equal(live.truncated, false);
  editLiveMessage(live, "text", "a", "b", false);
  assert.equal(live.truncated, true);
  assert.equal(live.preview, "a".repeat(24572) + "😀");

  editLiveMessage(live, "thought", "b", "想", false);
  editLiveMessage(live, "thought", "b", "法", false);
  editLiveMessage(live, "thought", "b", "\uD83D", false);
  editLiveMessage(live, "thought", "b", "\uDE00", false);
  assert.equal(live.thoughtBytes, 10);
  const thought = live.parts.at(-1);
  assert.deepEqual(thought?.type === "data-thought" && thought.data, { text: "想法😀" });
});

test("ACP v2 隐藏思考可恢复，代理对合并超出可见预算时撤回对应前缀", () => {
  const live = feedback();
  editLiveMessage(live, "thought", "a", "想".repeat(2048), false);
  editLiveMessage(live, "thought", "b", "思".repeat(683), false);
  assert.equal(live.thoughtBytes, 8190);
  const { revision, partsRevision } = live;
  editLiveMessage(live, "thought", "b", "考", false);
  assert.equal(live.revision, revision);
  assert.equal(live.partsRevision, partsRevision);
  editLiveMessage(live, "thought", "a", "", true);
  const thought = live.parts.at(-1);
  assert.equal(thought?.type === "data-thought" && thought.data.text, "思".repeat(683) + "考");

  editLiveMessage(live, "text", "a", "a".repeat(24573), false);
  editLiveMessage(live, "text", "b", "\uD83D", false);
  assert.equal(live.preview, "a".repeat(24573) + "�");
  editLiveMessage(live, "text", "b", "\uDE00", false);
  assert.equal(live.preview, "a".repeat(24573));
  assert.equal(live.truncated, true);
  editLiveMessage(live, "text", "a", "", true);
  assert.equal(live.preview, "😀");
  assert.equal(live.truncated, false);
});
