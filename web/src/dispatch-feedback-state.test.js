import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileDispatchFeedback, reconcileTaskDispatchFeedback } from "./dispatch-feedback-state.js";

const live = {
  taskId: "current",
  assignmentId: "first",
  stage: "running",
  revision: 0,
  startedAt: "2026-11-27T01:00:00Z",
  serverTime: "2026-11-27T01:00:01Z",
  truncated: false,
};

test("工作阶段与正文修订号不变时，工具活动仍能刷新", () => {
  const first = reconcileDispatchFeedback(null, "current", live);
  const reading = { kind: "read", status: "in_progress", at: "2026-11-27T01:00:01Z" };
  const second = reconcileDispatchFeedback(first, "current", { ...live, activity: reading });
  assert.notEqual(second, first);
  assert.deepEqual(second.activity, reading);
  assert.equal(second.preview, "");
  const completed = { ...reading, status: "completed", at: "2026-11-27T01:00:02Z" };
  const third = reconcileDispatchFeedback(second, "current", { ...live, activity: completed });
  assert.notEqual(third, second);
  assert.deepEqual(third.activity, completed);
  assert.equal(reconcileDispatchFeedback(third, "current", { ...live, activity: { ...completed } }), third);
});

test("重连恢复当前活动并保留正文，切换任务时清除旧活动与正文", () => {
  const activity = { kind: "edit", status: "in_progress", at: "2026-11-27T01:00:01Z" };
  const first = reconcileDispatchFeedback(null, "current", { ...live, preview: "旧正文", activity });
  const restored = reconcileDispatchFeedback({ ...first, stale: true }, "current", { ...live, activity });
  assert.equal(restored.stale, false);
  assert.equal(restored.preview, "旧正文");
  const switched = reconcileDispatchFeedback(restored, "other", { ...live, assignmentId: "second" });
  assert.equal(switched.preview, "");
  assert.equal(switched.activity, undefined);
});

test("停止请求在阶段和正文修订号不变时仍会刷新", () => {
  const first = reconcileDispatchFeedback(null, "current", live);
  const stopping = reconcileDispatchFeedback(first, "current", { ...live, stopRequested: true });
  assert.equal(stopping.stopRequested, true);
  assert.equal(reconcileDispatchFeedback(stopping, "current", { ...live, stopRequested: true }), stopping);
});

test("并行派发分别保留正文与停止状态，结束一条时保留另一条", () => {
  const second = { ...live, assignmentId: "second" };
  const running = reconcileTaskDispatchFeedback(new Map(), "current", [
    { ...live, preview: "第一条预览" }, { ...second, preview: "第二条预览" },
  ]);
  const stopping = reconcileTaskDispatchFeedback(running, "current", [
    { ...live, stopRequested: true }, second,
  ]);
  assert.equal(stopping.get("first").preview, "第一条预览");
  assert.equal(stopping.get("first").stopRequested, true);
  assert.equal(stopping.get("second"), running.get("second"));
  const remaining = reconcileTaskDispatchFeedback(stopping, "current", [second]);
  assert.equal(remaining.has("first"), false);
  assert.equal(remaining.get("second").preview, "第二条预览");
});

test("纯阶段更新复用已收到的部件，正文更新后用新部件替换", () => {
  const parts = [{ type: "text", id: "text:0", messageId: "acp:one", text: "正文" }];
  const first = reconcileDispatchFeedback(null, "current", { ...live, partsRevision: 1, parts });
  const finishing = reconcileDispatchFeedback(first, "current", {
    ...live, stage: "finishing", revision: 1, partsRevision: 1,
  });
  assert.equal(finishing.stage, "finishing");
  assert.equal(finishing.parts, parts);
  const updatedParts = [{ ...parts[0], text: "正文续写" }];
  const updated = reconcileDispatchFeedback(finishing, "current", {
    ...live, revision: 2, partsRevision: 2, parts: updatedParts,
  });
  assert.equal(updated.parts, updatedParts);
});

test("仅会话权限模式变化时更新实时遥测对象，不复用旧快照", () => {
  const initial = reconcileDispatchFeedback(null, "current", {
    ...live,
    telemetry: { sessionSettings: { modelId: "m1", mode: "read-only", source: "ACP" } },
  });
  const unchanged = reconcileDispatchFeedback(initial, "current", {
    ...live,
    telemetry: { sessionSettings: { modelId: "m1", mode: "read-only", source: "ACP" } },
  });
  assert.equal(unchanged, initial);
  const changed = reconcileDispatchFeedback(initial, "current", {
    ...live,
    revision: 1,
    telemetry: { sessionSettings: { modelId: "m1", mode: "workspace-write", source: "ACP" } },
  });
  assert.notEqual(changed, initial);
  assert.equal(changed.telemetry.sessionSettings.mode, "workspace-write");
});
