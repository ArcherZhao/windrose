import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ToolOptions } from "../tools/adapter.ts";
import { createApp } from "./main.ts";

test("部件轮询只发变化的部件，阶段更新不重传有界正文", async () => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const preview = "x".repeat(24 * 1024);
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [] }],
  }, { execute: async (_tool, options) => {
    options.onReady?.();
    options.onVisibleText?.(preview);
    started.resolve(options);
    await finish.promise;
    return { text: preview };
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "polling-parts-test" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "测试部件轮询" }),
    });
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    const options = await started.promise;
    const path = `${host}/api/tasks/${taskId}/status`;
    const partsQuery = (known = {}) => new URLSearchParams({ liveParts: JSON.stringify(known) });
    const legacy = (await (await fetch(path)).json()).liveAssignments[0];
    assert.equal(legacy.preview, preview);
    assert.equal(Object.hasOwn(legacy, "parts"), false);

    const first = (await (await fetch(`${path}?${partsQuery()}`)).json()).liveAssignments[0];
    assert.equal(Object.hasOwn(first, "preview"), false);
    assert.equal(first.parts[0].text, preview);
    assert.ok(Number.isSafeInteger(first.partsRevision));

    const known = partsQuery({ [assignmentId]: first.partsRevision });
    options.onStage?.("finishing");
    options.onLiveTelemetry?.({ context: { used: 10, size: 100 } });
    options.onActivitiesTruncated?.();
    const body = await (await fetch(`${path}?${known}`)).text();
    const metadata = JSON.parse(body).liveAssignments[0];
    assert.equal(metadata.stage, "finishing");
    assert.equal(metadata.telemetry.context.used, 10);
    assert.equal(metadata.activitiesTruncated, true);
    assert.ok(metadata.revision > first.revision);
    assert.equal(metadata.partsRevision, first.partsRevision);
    assert.equal(Object.hasOwn(metadata, "parts"), false);
    assert.equal(Object.hasOwn(metadata, "preview"), false);
    assert.ok(Buffer.byteLength(body) < 1024);

    options.onActivity?.({ id: "read", kind: "read", status: "completed", at: new Date().toISOString() });
    const next = (await (await fetch(`${path}?${known}`)).json()).liveAssignments[0];
    assert.ok(next.partsRevision > metadata.partsRevision);
    assert.equal(next.parts[1].data.status, "completed");
    assert.equal(Object.hasOwn(next, "preview"), false);
  } finally {
    finish.resolve();
    await app.close();
  }
});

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
    options.onVisibleText?.("第一条", "first");
    options.onActivity?.({ id: "edit", kind: "edit", status: "in_progress", at: "2026-11-27T00:00:01.000Z" });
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

    options.onVisibleText?.("第二条", "second");
    options.onActivity?.({ id: "edit", kind: "edit", status: "completed", at: "2026-11-27T00:00:02.000Z" });
    const liveRevisions = JSON.stringify({ [assignmentId]: firstLive.revision });
    const next = await (await fetch(`${path}/status?liveRevisions=${encodeURIComponent(liveRevisions)}`)).json();
    const nextLive = next.liveAssignments[0];
    assert.equal(next.version, first.version);
    assert.ok(nextLive.revision > firstLive.revision);
    assert.equal(nextLive.activity.status, "completed");
    assert.equal(nextLive.preview, "第一条第二条");
    const partsLive = (await (await fetch(`${path}/status?liveParts=%7B%7D`)).json()).liveAssignments[0];
    assert.deepEqual(partsLive.parts.map(part => part.type === "text" ? [part.messageId, part.text] : part.data.status), [
      ["acp:first", "第一条"], "completed", ["acp:second", "第二条"],
    ]);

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
