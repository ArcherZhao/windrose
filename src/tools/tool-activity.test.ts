import assert from "node:assert/strict";
import { test } from "node:test";
import { trackToolActivity } from "./tool-activity.ts";

test("B04 v1 工具展示满 64 项后仍识别进展，忽略重复状态和未知更新", () => {
  let progress = 0;
  let truncated = 0;
  const observe = trackToolActivity(() => { truncated++; }, () => { progress++; });
  const start = (toolCallId: string) => observe({
    sessionUpdate: "tool_call", toolCallId, title: "检查", kind: "execute", status: "in_progress",
  });
  const finish = (toolCallId: string) => observe({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  for (let i = 0; i < 86; i++) {
    const id = String(i);
    assert.equal(start(id)?.status, i < 64 ? "in_progress" : undefined);
    assert.equal(start(id), undefined);
    assert.equal(progress, 2 * i + 1);
    assert.equal(finish(id)?.status, i < 64 ? "completed" : undefined);
    assert.equal(finish(id), undefined);
    assert.equal(progress, 2 * i + 2);
  }
  finish("64");
  start("64");
  finish("unknown");
  assert.equal(progress, 172);
  assert.equal(truncated, 1);
});

test("B04 v1 展示限额后的长工具调用在其他工具完成后仍能报告结束", () => {
  let progress = 0;
  const observe = trackToolActivity(undefined, () => { progress++; });
  const start = (toolCallId: string) => observe({
    sessionUpdate: "tool_call", toolCallId, title: "检查", kind: "execute", status: "in_progress",
  });
  const finish = (toolCallId: string) => observe({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  for (let i = 0; i < 64; i++) start(String(i));
  start("long-running");
  for (let i = 0; i < 100; i++) {
    start("short-" + i);
    finish("short-" + i);
  }
  const before = progress;
  assert.equal(finish("long-running"), undefined);
  assert.equal(progress, before + 1);
  finish("long-running");
  assert.equal(progress, before + 1);
});
