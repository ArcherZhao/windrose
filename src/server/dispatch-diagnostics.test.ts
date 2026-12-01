import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolOptions } from "../tools/adapter.ts";
import { createApp } from "./main.ts";

test("工具活动独立于正文更新，执行终态不明时可查回失败阶段", async () => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [] }],
  }, { execute: async (_tool, options) => {
    options.onReady?.();
    options.onStage?.("running");
    options.onActivity?.({ kind: "edit", status: "in_progress", at: "2026-11-27T00:00:01.000Z" });
    started.resolve(options);
    await finish.promise;
    throw Object.assign(new Error("工具执行失败"), { requiresCheck: true, stage: "running" });
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "activity-test" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "测试活动" }),
    });
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    const options = await started.promise;
    const path = `${host}/api/tasks/${taskId}`;
    const first = await (await fetch(`${path}/status`)).json();
    const firstLive = first.liveAssignments[0];
    assert.equal(firstLive.stage, "running");
    assert.equal(firstLive.activity.status, "in_progress");

    options.onActivity?.({ kind: "edit", status: "completed", at: "2026-11-27T00:00:02.000Z" });
    const liveRevisions = JSON.stringify({ [assignmentId]: firstLive.revision });
    const next = await (await fetch(`${path}/status?liveRevisions=${encodeURIComponent(liveRevisions)}`)).json();
    const nextLive = next.liveAssignments[0];
    assert.equal(next.version, first.version);
    assert.equal(nextLive.revision, firstLive.revision);
    assert.equal(nextLive.activity.status, "completed");
    assert.equal(Object.hasOwn(nextLive, "preview"), false);

    finish.resolve();
    for (let attempt = 0; attempt < 80; attempt++) {
      const { assignments } = await (await fetch(path)).json();
      if (assignments[0].state === "needs_check") {
        assert.equal(assignments[0].failureStage, "running");
        assert.deepEqual((await (await fetch(`${path}/status`)).json()).liveAssignments, []);
        return;
      }
      await delay(20);
    }
    assert.fail("派发未进入待核对");
  } finally {
    finish.resolve();
    await app.close();
  }
});
