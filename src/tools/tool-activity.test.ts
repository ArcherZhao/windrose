import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeActivityTitle, toolActivityTrackerLimit, trackToolActivity } from "./tool-activity.ts";

test("normalizeActivityTitle 规范化换行、控制符、双向控制符、超长截断与代理对边界", () => {
  assert.equal(normalizeActivityTitle(undefined), undefined);
  assert.equal(normalizeActivityTitle(null), undefined);
  assert.equal(normalizeActivityTitle("   \n\t\r\u202E\u2066  "), undefined);
  assert.equal(normalizeActivityTitle("git\r\n  status\t--short"), "git status --short");
  assert.equal(normalizeActivityTitle("echo \u202Aabc\u202Edef\u2066ghi\u2069"), "echo abc def ghi");
  assert.equal(normalizeActivityTitle("a".repeat(200)), "a".repeat(200));
  assert.equal(normalizeActivityTitle("a".repeat(201)), "a".repeat(200) + "…");

  // Code-point limit (200 characters) must never split surrogate pairs.
  const twoHundredEmoji = "😀".repeat(200);
  assert.equal(normalizeActivityTitle(twoHundredEmoji), twoHundredEmoji);

  const emojiAtBoundary = "a".repeat(199) + "😀" + "tail";
  const truncated = normalizeActivityTitle(emojiAtBoundary)!;
  assert.equal(truncated.isWellFormed(), true);
  assert.equal(truncated, "a".repeat(199) + "😀…");

  const emojiBeyondLimit = "a".repeat(200) + "😀";
  const cutBeforeEmoji = normalizeActivityTitle(emojiBeyondLimit)!;
  assert.equal(cutBeforeEmoji.isWellFormed(), true);
  assert.equal(cutBeforeEmoji, "a".repeat(200) + "…");

  // Lone surrogate becomes well-formed replacement character.
  const lone = normalizeActivityTitle("before\uD83Dafter")!;
  assert.equal(lone.isWellFormed(), true);
});

test("v1 活动跟踪读取并沿用标题，仅改标题时推送更新但不计入执行进展", () => {
  let progress = 0;
  const observe = trackToolActivity(undefined, () => { progress++; });
  const first = observe({
    sessionUpdate: "tool_call", toolCallId: "c1", title: "git\nstatus", kind: "execute", status: "in_progress",
  });
  assert.equal(first?.title, "git status");
  assert.equal(progress, 1);

  // Title-only change pushes an activity update, does not count as execution progress.
  const retitled = observe({
    sessionUpdate: "tool_call_update", toolCallId: "c1", title: "git status --short",
  });
  assert.equal(retitled?.title, "git status --short");
  assert.equal(retitled?.status, "in_progress");
  assert.equal(progress, 1);

  // Duplicate title does not re-emit.
  assert.equal(observe({ sessionUpdate: "tool_call_update", toolCallId: "c1", title: "git status --short" }), undefined);

  // Null or omitted title on v1 tool_call_update preserves existing title.
  const done = observe({
    sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", title: null,
  });
  assert.equal(done?.status, "completed");
  assert.equal(done?.title, "git status --short");
  assert.equal(progress, 2);
});

test("v1 工具活动不再受 64 条上限截断，超过防跑飞保护线后仍识别进展", () => {
  let progress = 0;
  let truncated = 0;
  const observe = trackToolActivity(() => { truncated++; }, () => { progress++; });
  const start = (toolCallId: string) => observe({
    sessionUpdate: "tool_call", toolCallId, title: "检查 " + toolCallId, kind: "execute", status: "in_progress",
  });
  const finish = (toolCallId: string) => observe({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  for (let i = 0; i < 500; i++) {
    const id = String(i);
    const started = start(id);
    assert.equal(started?.status, "in_progress");
    assert.equal(started?.title, "检查 " + id);
    assert.equal(start(id), undefined);
    assert.equal(progress, 2 * i + 1);
    const ended = finish(id);
    assert.equal(ended?.status, "completed");
    assert.equal(ended?.title, "检查 " + id);
    assert.equal(finish(id), undefined);
    assert.equal(progress, 2 * i + 2);
  }
  assert.equal(truncated, 0);

  // Runaway tracker guard at custom small cap (default is toolActivityTrackerLimit = 20000).
  assert.equal(toolActivityTrackerLimit, 20_000);
  let guardProgress = 0;
  let guardTruncated = 0;
  const guarded = trackToolActivity(() => { guardTruncated++; }, () => { guardProgress++; }, 64);
  for (let i = 0; i < 64; i++) {
    guarded({ sessionUpdate: "tool_call", toolCallId: String(i), title: "检查", kind: "execute", status: "in_progress" });
  }
  assert.equal(guarded({ sessionUpdate: "tool_call", toolCallId: "long-running", title: "检查", kind: "execute", status: "in_progress" }), undefined);
  assert.equal(guardTruncated, 1);
  for (let i = 0; i < 100; i++) {
    guarded({ sessionUpdate: "tool_call", toolCallId: "short-" + i, title: "检查", kind: "execute", status: "in_progress" });
    guarded({ sessionUpdate: "tool_call_update", toolCallId: "short-" + i, status: "completed" });
  }
  const before = guardProgress;
  assert.equal(guarded({ sessionUpdate: "tool_call_update", toolCallId: "long-running", status: "completed" }), undefined);
  assert.equal(guardProgress, before + 1);
  guarded({ sessionUpdate: "tool_call_update", toolCallId: "long-running", status: "completed" });
  assert.equal(guardProgress, before + 1);
});
