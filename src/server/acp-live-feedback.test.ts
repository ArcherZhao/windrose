import assert from "node:assert/strict";
import { test } from "node:test";
import { appendLiveActivity, appendLiveThought, buildPartsPatch, editLiveMessage, liveSnapshot,
  snapshotPartRevisions, type LiveDispatch } from "./dispatch-runtime.ts";
import { hasProcessContent } from "./process-feedback.ts";

function feedback(overrides: Partial<LiveDispatch> = {}): LiveDispatch {
  return { assignmentId: "assignment", taskId: "task", toolId: "tool", startedAt: "2026-01-01T00:00:00Z",
    stage: "running", revision: 0, partsRevision: 0, truncated: false, preview: "", bytes: 0, thoughtBytes: 0,
    pendingSurrogate: "", parts: [], ...overrides };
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
  const snapshot = liveSnapshot(live, live.startedAt);
  // Raw parts preserve empty text parts for patch index alignment; frontend filters them on render.
  assert.equal(snapshot.parts.filter(part => part.type === "text" && part.text.length > 0).length, 1);
  const revBefore = live.partsRevision;
  editLiveMessage(live, "text", "first", "新内容", false);
  editLiveMessage(live, "thought", "first", "修订", true);
  assert.equal(live.preview, "新内容第二条");
  const final = liveSnapshot(live, live.startedAt);
  assert.deepEqual(final.parts.map(part => part.type === "text" ? part.text : part.data), ["新内容", "第二条", { text: "修订" }]);
  // Patch from revBefore should only include changed indices (0 and 2), not unchanged index 1.
  const patch = buildPartsPatch(final.parts, snapshotPartRevisions(live), revBefore);
  assert.equal(patch.base, revBefore);
  assert.equal(patch.length, 3);
  assert.deepEqual(patch.upserts.map(item => item.index), [0, 2]);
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

test("ACP v2 正文和思考预算用完后不再创建空片段或增长 messageEdits，思考用完不标 truncated", () => {
  const live = feedback();
  editLiveMessage(live, "text", "a", "中".repeat(20_000), false);
  assert.equal(live.truncated, true);
  const partsAfterTextFull = live.parts.length;
  const editsAfterTextFull = live.messageEdits!.size;
  editLiveMessage(live, "text", "b", "超出后新消息", false);
  editLiveMessage(live, "text", "c", "再来一条", false);
  assert.equal(live.parts.length, partsAfterTextFull);
  assert.equal(live.messageEdits!.size, editsAfterTextFull);

  // Separate live dispatch: exhaust thought budget while text stays under budget.
  const thoughtOnly = feedback();
  editLiveMessage(thoughtOnly, "text", "reply", "正常正文", false);
  editLiveMessage(thoughtOnly, "thought", "t0", "思".repeat(4000), false);
  assert.equal(thoughtOnly.thoughtTruncated, true);
  assert.equal(thoughtOnly.truncated, false);
  const partsAfterThoughtFull = thoughtOnly.parts.length;
  const editsAfterThoughtFull = thoughtOnly.messageEdits!.size;
  for (let i = 1; i <= 50; i++) {
    editLiveMessage(thoughtOnly, "thought", "t" + i, "更多思考 " + i, false);
  }
  assert.equal(thoughtOnly.parts.length, partsAfterThoughtFull);
  assert.equal(thoughtOnly.messageEdits!.size, editsAfterThoughtFull);
  assert.equal(thoughtOnly.truncated, false);
});

test("ACP v2 已进入 messageEdits 的截断消息，前文缩短可恢复完整隐藏内容", () => {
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

  editLiveMessage(live, "text", "a", "", true);
  assert.equal(live.preview, "文".repeat(4097) + "字".repeat(4095));
  assert.equal(live.truncated, false);
  assert.ok(live.partsRevision > partsRevision);
});

test("ACP v2 长消息 ID 不放大实时快照，并保持消息独立修订", () => {
  const live = feedback();
  const prefix = "x".repeat(4096);
  for (let index = 0; index < 128; index++) editLiveMessage(live, "text", prefix + index, "a", false);
  editLiveMessage(live, "text", prefix + 3, "b", true);
  assert.equal(live.preview, "aaab" + "a".repeat(124));
  const snapshot = liveSnapshot(live, live.startedAt);
  const parts = snapshot.parts;
  assert.equal(parts.length, 128);
  assert.equal(new Set(parts.map(part => part.id)).size, 128);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < 128 * 1024);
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
  assert.equal(live.preview, "a".repeat(24573) + "\uFFFD");
  editLiveMessage(live, "text", "b", "\uDE00", false);
  assert.equal(live.preview, "a".repeat(24573));
  assert.equal(live.truncated, true);
  editLiveMessage(live, "text", "a", "", true);
  assert.equal(live.preview, "😀");
  assert.equal(live.truncated, false);
});

test("500 次思考与工具活动交替全部写入片段，无截断提示，补丁只包含变化项", () => {
  const live = feedback();
  for (let i = 0; i < 500; i++) {
    appendLiveThought(live, `思考 ${i} `);
    appendLiveActivity(live, { id: `call-${i}`, kind: "execute", status: "in_progress", title: `cmd ${i}`, at: "2026-01-01T00:00:01Z" });
    const rev = live.partsRevision;
    appendLiveActivity(live, { id: `call-${i}`, kind: "execute", status: "completed", title: `cmd ${i}`, at: "2026-01-01T00:00:02Z" });
    const patch = buildPartsPatch(live.parts, snapshotPartRevisions(live), rev);
    assert.equal(patch.upserts.length, 1);
    assert.equal(patch.upserts[0].part.id, `tool:acp:call-${i}`);
  }
  assert.equal(live.activitiesTruncated, undefined);
  assert.equal(live.truncated, false);
  assert.equal(live.parts.filter(part => part.type === "data-activity").length, 500);
});

test("按任务合计的保护线在双派发同时运行时生效，超限后 live.activity 仍更新", () => {
  const dispatches: LiveDispatch[] = [];
  const taskBytes = () => dispatches.reduce((sum, item) => sum + (item.partsBytes ?? 0), 0);
  const limit = 8 * 1024;
  const first = feedback({ assignmentId: "a1", taskPartsBytes: taskBytes, partsByteLimit: limit });
  const second = feedback({ assignmentId: "a2", taskPartsBytes: taskBytes, partsByteLimit: limit });
  dispatches.push(first, second);

  const title = "x".repeat(180);
  for (let i = 0; i < 40; i++) {
    appendLiveActivity(first, { id: `f-${i}`, kind: "execute", status: "completed", title, at: "2026-01-01T00:00:01Z" });
    appendLiveActivity(second, { id: `s-${i}`, kind: "execute", status: "completed", title, at: "2026-01-01T00:00:01Z" });
  }
  assert.ok(taskBytes() <= limit);
  assert.equal(first.activitiesTruncated || second.activitiesTruncated, true);
  const frozenCount = first.parts.length;
  appendLiveActivity(first, { id: "after-limit", kind: "read", status: "in_progress", title: "README.md", at: "2026-01-01T00:00:09Z" });
  assert.equal(first.parts.length, frozenCount);
  assert.equal(first.activity?.title, "README.md");
  assert.equal(first.activity?.status, "in_progress");

  // Updating an existing activity in place still succeeds even after reaching the byte limit.
  const firstId = first.parts[0].id.replace(/^tool:acp:/, "");
  appendLiveActivity(first, { id: firstId, kind: "execute", status: "failed", title: title + " done", at: "2026-01-01T00:00:10Z" });
  assert.equal(first.parts[0].type === "data-activity" && first.parts[0].data.status, "failed");
  assert.equal(first.parts[0].type === "data-activity" && first.parts[0].data.title, title + " done");
});

test("editLiveMessage 触及字节保护线后不写入被拒内容，后续重投影仍受保护线约束，增量字节统计精确", () => {
  const limit = 400;
  const live = feedback({ partsByteLimit: limit });
  editLiveMessage(live, "text", "m1", "a\"b\\c\n😀", false);
  editLiveMessage(live, "text", "m1", "续写\t\"引号\"", false);
  const expectedBytes = live.parts.reduce((sum, part) => sum + Buffer.byteLength(JSON.stringify(part)) + 1, 0);
  assert.equal(live.partsBytes, expectedBytes);

  // Adding a large new message beyond the byte limit is rejected and leaves no empty placeholder or leaked edits.
  const beforeCount = live.parts.length;
  editLiveMessage(live, "text", "m2", "x".repeat(500), false);
  assert.equal(live.parts.length, beforeCount);
  assert.equal(live.truncated, true);
  assert.ok((live.partsBytes ?? 0) <= limit);

  // Trigger reprojection via replace: must still stay within limit.
  editLiveMessage(live, "text", "m1", "z".repeat(500), true);
  assert.ok((live.partsBytes ?? 0) <= limit);
});

test("hasProcessContent 忽略空的 text、data-thought 与零长度 result-text", () => {
  assert.equal(hasProcessContent({
    parts: [
      { type: "text", id: "t1", messageId: "m1", text: "" },
      { type: "data-thought", id: "th1", data: { text: "" } },
      { type: "result-text", id: "r1", start: 0, end: 0 },
    ],
  }), false);
  assert.equal(hasProcessContent({
    parts: [{ type: "result-text", id: "r1", start: 0, end: 5 }],
  }), false);
  assert.equal(hasProcessContent({
    parts: [{ type: "text", id: "t1", messageId: "m1", text: "非空" }],
  }), true);
});
