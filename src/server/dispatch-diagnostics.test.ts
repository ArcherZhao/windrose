import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay, setImmediate as nextImmediate } from "node:timers/promises";
import type { ToolOptions } from "../tools/adapter.ts";
import { createDispatchRuntime } from "./dispatch-runtime.ts";
import { createApp } from "./main.ts";
import { ProjectCatalog } from "./project-management.ts";
import { createPushService } from "./push-service.ts";
import { Store } from "./store.ts";

async function readEventSnapshot(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("事件流在首帧快照前关闭");
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const frame = JSON.parse(line.slice(6));
        if (frame.type === "snapshot") return frame;
      }
      const last = buffer.lastIndexOf("\n");
      if (last >= 0) buffer = buffer.slice(last + 1);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function openEventStream(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const queue: unknown[] = [];
  let buffer = "";
  return {
    async nextSnapshot() {
      for (;;) {
        if (queue.length) return queue.shift() as ReturnType<typeof JSON.parse>;
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === "snapshot") queue.push(frame);
        }
      }
    },
    close() { void reader.cancel().catch(() => {}); },
  };
}

test("事件流首帧发完整片段，阶段更新不重传片段，后续只发增量补丁", async () => {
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
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "测试事件流增量补丁" }),
    });
    assert.equal(response.status, 201);
    const { taskId } = await response.json();
    const options = await started.promise;
    const eventsUrl = `${host}/api/tasks/${taskId}/events`;
    // /status endpoint is removed.
    assert.equal((await fetch(`${host}/api/tasks/${taskId}/status`)).status, 404);

    const stream = await openEventStream(eventsUrl);
    try {
      const firstFrame = await stream.nextSnapshot();
      const first = firstFrame.liveAssignments[0];
      assert.equal(Object.hasOwn(first, "preview"), false);
      assert.equal(first.parts[0].text, preview);
      assert.ok(Number.isSafeInteger(first.partsRevision));

      options.onStage?.("finishing");
      options.onLiveTelemetry?.({ context: { used: 10, size: 100 } });
      options.onActivitiesTruncated?.();
      const metaFrame = await stream.nextSnapshot();
      const metadata = metaFrame.liveAssignments[0];
      assert.equal(metadata.stage, "finishing");
      assert.equal(metadata.telemetry.context.used, 10);
      assert.equal(metadata.activitiesTruncated, true);
      assert.ok(metadata.revision > first.revision);
      assert.equal(metadata.partsRevision, first.partsRevision);
      assert.equal(Object.hasOwn(metadata, "parts"), false);
      assert.equal(Object.hasOwn(metadata, "partsPatch"), false);
      assert.equal(Object.hasOwn(metadata, "preview"), false);
      assert.ok(Buffer.byteLength(JSON.stringify(metaFrame)) < 1024);

      options.onActivity?.({ id: "read", kind: "read", status: "completed", title: "README.md", at: new Date().toISOString() });
      const patchFrame = await stream.nextSnapshot();
      const next = patchFrame.liveAssignments[0];
      assert.ok(next.partsRevision > metadata.partsRevision);
      assert.equal(Object.hasOwn(next, "parts"), false);
      assert.equal(next.partsPatch.base, metadata.partsRevision);
      assert.equal(next.partsPatch.length, 2);
      assert.equal(next.partsPatch.upserts.length, 1);
      assert.equal(next.partsPatch.upserts[0].index, 1);
      assert.equal(next.partsPatch.upserts[0].part.data.status, "completed");
      assert.equal(next.partsPatch.upserts[0].part.data.title, "README.md");
      assert.ok(Buffer.byteLength(JSON.stringify(patchFrame)) < 1024);
    } finally {
      stream.close();
    }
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
    const { taskId } = await response.json();
    const options = await started.promise;
    const path = `${host}/api/tasks/${taskId}`;
    const first = await readEventSnapshot(`${path}/events`);
    const firstLive = first.liveAssignments[0];
    assert.equal(firstLive.stage, "running");
    assert.equal(firstLive.activity.status, "in_progress");

    options.onVisibleText?.("第二条", "second");
    options.onActivity?.({ id: "edit", kind: "edit", status: "completed", at: "2026-11-27T00:00:02.000Z" });
    const next = await readEventSnapshot(`${path}/events`);
    const nextLive = next.liveAssignments[0];
    assert.equal(next.version, first.version);
    assert.ok(nextLive.revision > firstLive.revision);
    assert.equal(nextLive.activity.status, "completed");
    assert.deepEqual(nextLive.parts.map((part: { type: string; messageId?: string; text?: string; data?: { status: string } }) =>
      part.type === "text" ? [part.messageId, part.text] : part.data?.status), [
      ["acp:first", "第一条"], "completed", ["acp:second", "第二条"],
    ]);

    finish.resolve();
    for (let attempt = 0; attempt < 80; attempt++) {
      const { assignments } = await (await fetch(path)).json();
      if (assignments[0].state === "needs_check") {
        assert.equal(assignments[0].failureStage, "running");
        assert.deepEqual((await readEventSnapshot(`${path}/events`)).liveAssignments, []);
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

test("ACP v2 插入回执与前台状态分离，修订消息刷新预览并进入历史", async () => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: 2 }],
  }, { execute: async (_tool, options) => {
    options.onProtocol?.(2);
    options.onSession?.("session");
    options.onReady?.();
    options.onStage?.("running");
    options.onPromptAttempt?.(options.cwd, "session");
    options.onPromptSent?.();
    started.resolve(options);
    await finish.promise;
    return { text: "最终正文", sessionId: "session" };
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "v2-prompt-feedback" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "测试回执" }),
    });
    assert.equal(response.status, 201);
    const { taskId } = await response.json();
    const options = await started.promise;
    const path = `${host}/api/tasks/${taskId}`;
    const read = async () => (await readEventSnapshot(`${path}/events`)).liveAssignments[0];
    const joinedText = (entry: { parts: { type: string; text?: string }[] }) =>
      entry.parts.filter(part => part.type === "text").map(part => part.text).join("");
    assert.equal((await read()).promptStatus, "pending");

    options.onPromptState?.("requires_action");
    options.onMessageEdit?.("text", "message", "已撤回正文", false);
    options.onMessageEdit?.("thought", "message", "已撤回思考", false);
    options.onPromptAccepted?.("user-id");
    const accepted = await read();
    assert.equal(accepted.promptStatus, "inserted");
    assert.equal(accepted.promptState, "requires_action");
    assert.equal(joinedText(accepted), "已撤回正文");

    options.onMessageEdit?.("text", "message", "最终正文", true);
    options.onMessageEdit?.("thought", "message", "", true);
    assert.equal(joinedText(await read()), "最终正文");
    options.onPromptState?.("idle");
    finish.resolve();
    let done;
    for (let i = 0; i < 80; ++i) {
      done = (await (await fetch(path)).json()).assignments[0];
      if (done.state === "succeeded") break;
      await delay(10);
    }
    assert.equal(done.state, "succeeded");
    assert.equal(done.acpVersion, 2);
    assert.equal(done.promptSessionId, "session");
    assert.equal(done.promptMessageId, "user-id");
    assert.ok(Number.isFinite(Date.parse(done.promptAcceptedAt)));
    assert.equal(done.result.text, "最终正文");
    assert.doesNotMatch(JSON.stringify(done.processFeedback ?? {}), /已撤回/);
  } finally {
    finish.resolve();
    await app.close();
  }
});

test("ACP v2 暂时锁库后在执行期间重试回执并保留实际确认时间", async t => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  const original = Store.prototype.recordPromptAccepted;
  t.mock.method(Store.prototype, "recordPromptAccepted", function (this: Store, ...args: Parameters<typeof original>) {
    if (++attempts === 1) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return original.apply(this, args);
  });
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: 2 }],
  }, { execute: async (_tool, options) => {
    options.onProtocol?.(2);
    options.onSession?.("session");
    options.onReady?.();
    options.onPromptAttempt?.(options.cwd, "session");
    started.resolve(options);
    await finish.promise;
    return { text: "最终正文", sessionId: "session" };
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "v2-retry-receipt" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "回执写入重试" }),
    });
    assert.equal(response.status, 201);
    const { taskId } = await response.json();
    const options = await started.promise;
    const path = `${host}/api/tasks/${taskId}`;
    options.onPromptAccepted?.("user-id");
    const { promptAcceptedAt } = (await readEventSnapshot(`${path}/events`)).liveAssignments[0];
    let active;
    for (let i = 0; i < 80; ++i) {
      active = (await (await fetch(path)).json()).assignments[0];
      if (active.promptMessageId === "user-id") break;
      await delay(10);
    }
    assert.equal(attempts, 2);
    assert.equal(active.state, "running");
    assert.equal(active.promptMessageId, "user-id");
    assert.equal(active.promptAcceptedAt, promptAcceptedAt);
    finish.resolve();
    for (let i = 0; i < 80; ++i) {
      active = (await (await fetch(path)).json()).assignments[0];
      if (active.state === "succeeded") break;
      await delay(10);
    }
    assert.equal(active.state, "succeeded");
    assert.equal(attempts, 2);
  } finally {
    finish.resolve();
    await app.close();
  }
});

test("ACP v2 拒绝回执重试期间禁止迟到输出和新的停止请求，失败结算等待证据", async t => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  const original = Store.prototype.recordPromptRejected;
  t.mock.method(Store.prototype, "recordPromptRejected", function (this: Store, ...args: Parameters<typeof original>) {
    if (++attempts === 1) throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    return original.apply(this, args);
  });
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: 2 }],
  }, { execute: async (_tool, options) => {
    options.onProtocol?.(2);
    options.onSession?.("session");
    options.onReady?.();
    options.onPromptAttempt?.(options.cwd, "session");
    started.resolve(options);
    await finish.promise;
    throw new Error("invalid params");
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "v2-retry-rejection" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "拒绝回执写入重试" }),
    });
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    const options = await started.promise;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    syncBuiltinESMExports();
    try {
      options.onPromptRejected?.(-32602, "参数不正确");
      assert.equal(attempts, 1);
      finish.resolve();
      await nextImmediate();
      options.onVisibleText?.("拒绝后的迟到输出");
      const snap = await readEventSnapshot(`${host}/api/tasks/${taskId}/events`);
      const stop = await fetch(`${host}/api/assignments/${assignmentId}/stop`, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "v2-late-stop" },
        body: "{}",
      });
      assert.equal(stop.status, 409);
      assert.deepEqual(snap.liveAssignments[0].parts, []);
      assert.equal(attempts, 1);
    } finally {
      t.mock.timers.tick(50);
      await nextImmediate();
      t.mock.timers.reset();
      syncBuiltinESMExports();
    }
    let done;
    for (let i = 0; i < 80; ++i) {
      done = (await (await fetch(`${host}/api/tasks/${taskId}`)).json()).assignments[0];
      if (done.state === "failed") break;
      await delay(10);
    }
    assert.equal(done.state, "failed");
    assert.equal(attempts, 2);
    assert.equal(done.promptRejectedCode, -32602);
    assert.equal(done.promptRejectedReason, "参数不正确");
    assert.match(done.error, /-32602.*参数不正确/);
    assert.doesNotMatch(done.error, /未知/);
  } finally {
    finish.resolve();
    await app.close();
  }
});

test("ACP v2 证据写入失败时关服仍需等待另一笔正在重试的证据", async t => {
  const store = new Store(":memory:", false);
  const project = { id: "test", name: "测试", cwd: process.cwd() };
  const push = createPushService(store.push, undefined, async () => assert.fail("不应发送推送"));
  const fatal = new Error("存储故障");
  const errors: unknown[] = [];
  let terminalAttempts = 0;
  let terminalWritten = false;
  let settled = false;
  t.mock.method(store, "recordPromptAccepted", () => { throw fatal; });
  const original = store.recordExecutionCheckpoint.bind(store);
  t.mock.method(store, "recordExecutionCheckpoint", (id: string, checkpoint: Parameters<Store["recordExecutionCheckpoint"]>[1]) => {
    if (checkpoint.stopReason === "end_turn" && ++terminalAttempts === 1) {
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    }
    original(id, checkpoint);
    if (checkpoint.stopReason === "end_turn") terminalWritten = true;
  });
  const runtime = createDispatchRuntime({
    store, projects: new ProjectCatalog([project], store), push,
    config: { tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: 2 }], timeoutMs: 2_000 },
    log: { warn: () => {} }, approvalEnabled: false,
    isClosing: () => errors.length > 0, isRemoteClosing: () => false, notifyTaskEvent: () => {},
    stopAfterStorageFailure: error => { errors.push(error); },
    onSettled: () => { settled = true; },
    execute: async (_tool, options) => {
      options.onProtocol?.(2);
      options.onSession?.("session");
      options.onReady?.();
      options.onPromptAttempt?.(options.cwd, "session");
      options.onPromptAccepted?.("user-id");
      options.onPromptTerminal?.("end_turn");
      return { text: "正文", sessionId: "session" };
    },
  });
  const { taskId } = store.createTask(project.id, "fixture", "等待终态证据");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  syncBuiltinESMExports();
  try {
    runtime.schedule();
    let idle = false;
    const waiting = runtime.waitForIdle().then(() => { idle = true; });
    await nextImmediate();
    assert.equal(terminalAttempts, 1);
    assert.equal(errors[0], fatal);
    assert.equal(idle, false);
    t.mock.timers.tick(50);
    await waiting;
    assert.equal(terminalAttempts, 2);
    assert.equal(terminalWritten, true);
    assert.equal(settled, false);
    const item = store.taskDetail(taskId).assignments[0];
    assert.equal(item.state, "running");
  } finally {
    // Drain the retry even if the regression assertion failed, before closing SQLite.
    t.mock.timers.tick(50);
    await nextImmediate();
    t.mock.timers.reset();
    syncBuiltinESMExports();
    await runtime.waitForIdle();
    await push.close();
    store.close();
  }
});

test("ACP v2 已确认终态遇暂时锁库时，待核对结算等待终态写入", async t => {
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  let attempts = 0;
  const original = Store.prototype.recordExecutionCheckpoint;
  t.mock.method(Store.prototype, "recordExecutionCheckpoint", function (this: Store, ...args: Parameters<typeof original>) {
    if (args[1].stopReason === "max_tokens" && ++attempts === 1) {
      throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    }
    return original.apply(this, args);
  });
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: ":memory:", pushNotifications: false,
    projects: [{ id: "test", name: "测试", cwd: process.cwd() }],
    tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: 2 }],
  }, { execute: async (_tool, options) => {
    options.onProtocol?.(2);
    options.onSession?.("session");
    options.onReady?.();
    options.onPromptAttempt?.(options.cwd, "session");
    options.onPromptAccepted?.("user-id");
    started.resolve(options);
    await finish.promise;
    throw Object.assign(new Error("暂无法确认退出"), { requiresCheck: true, stage: "finishing" });
  } });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const response = await fetch(`${host}/api/tasks`, {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "v2-retry-terminal" },
      body: JSON.stringify({ projectId: "test", toolId: "fixture", instruction: "终态写入重试" }),
    });
    assert.equal(response.status, 201);
    const { taskId } = await response.json();
    const options = await started.promise;
    options.onPromptTerminal?.("max_tokens");
    assert.equal(attempts, 1);
    finish.resolve();
    let done;
    for (let i = 0; i < 80; ++i) {
      done = (await (await fetch(`${host}/api/tasks/${taskId}`)).json()).assignments[0];
      if (done.state === "needs_check") break;
      await delay(10);
    }
    assert.equal(done.state, "needs_check");
    assert.equal(attempts, 2);
    assert.equal(done.executionCheckpoint.stopReason, "max_tokens");
  } finally {
    finish.resolve();
    await app.close();
  }
});
