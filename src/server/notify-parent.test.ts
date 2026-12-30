import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "./main.ts";
import { enqueueAppend } from "./main.test-fixture.ts";
import type { ActiveTurnHandle, SubagentSnapshot, ToolOptions } from "../tools/adapter.ts";
import { expectedWorkstationHeader } from "./request-input.ts";

async function fixture(t: TestContext, version: 1 | 2, steer: ActiveTurnHandle["steer"]) {
  const cwd = await mkdtemp(join(tmpdir(), "windrose-parent-notification-"));
  const ready = Promise.withResolvers<ToolOptions>();
  const done = Promise.withResolvers<void>();
  const handle = { steeringSupported: true, codexParentNotification: true, sessionId: "parent", steer };
  const child: SubagentSnapshot = { childKey: randomUUID(), parentId: "parent", sessionId: "child", generation: 1,
    state: "running", cancelSupported: true, title: "smoke slow A", text: "private result", description: "private task" };
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: join(cwd, "test.sqlite"), memory: { enabled: false },
    projects: [{ id: "project", name: "project", cwd }],
    tools: [{ id: "codex", name: "Test", command: process.execPath, args: [], acpVersion: version }],
  }, { resumePairing: false, execute: async (_, options) => {
    options.onProtocol?.(version);
    options.onSession?.("parent");
    options.onReady?.();
    options.onSubagents?.([child]);
    options.onTurnHandle?.(handle);
    options.onSubagentHandle?.({ async cancel() { return true; } });
    ready.resolve(options);
    await done.promise;
    return { text: "parent delivered", sessionId: "parent" };
  } });
  t.after(async () => { done.resolve(); await app.close(); await rm(cwd, { recursive: true, force: true }); });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const uuid = (await (await fetch(origin + "/api/bootstrap")).json()).workstationUuid;
  const post = (path: string, input: object, key: string, binding = uuid) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key,
      ...(binding ? { [expectedWorkstationHeader]: binding } : {}) }, body: JSON.stringify(input),
  });
  const { taskId, assignmentId } = await (await post("/api/tasks", {
    projectId: "project", toolId: "codex", instruction: "test delegation",
  }, "create")).json();
  const opts = await ready.promise;
  const task = "/api/tasks/" + taskId;
  const root = "/api/assignments/" + assignmentId;
  const base = root + "/subagents/" + child.childKey;
  const notify = (key: string, generation = 1) => post(base + "/notify-parent", { generation }, key);
  const cancel = async () => {
    assert.equal((await post(base + "/cancel", {generation:1}, "cancel")).status, 202);
  };
  const confirmed: SubagentSnapshot = { ...child, state: "idle", stopReason: "cancelled", cancelSupported: false };
  const status = async () => {
    const response = await fetch(origin + task + "/events", { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return undefined;
        buffer += decoder.decode(value, { stream: true });
        for (const line of buffer.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === "snapshot") return frame.liveAssignments[0]?.subagents[0];
        }
        const last = buffer.lastIndexOf("\n");
        if (last >= 0) buffer = buffer.slice(last + 1);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  };
  const processParts = async () => (await (await fetch(origin + task + "/assignments/" + assignmentId + "/process-parts")).json()).parts;
  const finish = async () => {
    done.resolve();
    for (let n = 0; n < 100; n++) {
      const data = await (await fetch(origin + task)).json();
      assert.equal(data.assignments.filter(item => !item.cancelledAt).length, 1, "must not enqueue a follow-up");
      if (data.assignments[0].state === "succeeded") return data.assignments[0];
      await delay(20);
    }
    assert.fail("parent not delivered");
  };
  const enqueue = (instruction: string) => enqueueAppend(post, { taskId, assignmentId }, instruction, "codex");
  return { post, cancel, notify, base, root, status, processParts, finish, child, confirmed, handle, opts, uuid, enqueue };

}

for (const version of [1, 2] as const) {
  test(`Codex v${version} 只有用户取消并确认后才能手动通知直接父级，双标签并发只送达一次`, async t => {
    const messages: string[] = [];
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const s = await fixture(t, version, async text => {
      messages.push(text); started.resolve(); await gate.promise;
      return { outcome: "injected" };
    });
    if (version === 1) {
      const queued = await s.enqueue("v1 手动补充");
      assert.equal((await s.post(queued.url, queued.input, "manual-v1")).status, 409);
      assert.equal((await s.post(`/api/assignments/${queued.queuedAssignmentId}/cancel`, {}, "cancel-v1")).status, 200);
    }
    assert.equal((await s.notify("early")).status, 409);
    s.opts.onSubagents!([s.confirmed]);
    assert.equal((await s.notify("not-my-cancel")).status, 409);
    s.opts.onSubagents!([s.child]);
    await s.cancel();
    assert.equal((await s.notify("pending")).status, 409);
    s.opts.onSubagents!([{ ...s.confirmed, stopReason: "end_turn" }]);
    assert.equal((await s.notify("natural")).status, 409);
    s.opts.onSubagents!([{ ...s.confirmed, parentKey: "nested", parentId: "another" }]);
    assert.equal((await s.notify("nested")).status, 409);
    s.opts.onSubagents!([s.confirmed]);
    s.opts.onTurnHandle!({ ...s.handle, codexParentNotification: false });
    assert.equal((await s.notify("unsupported")).status, 409);
    s.opts.onTurnHandle!(s.handle);
    assert.equal((await s.notify("stale", 2)).status, 409);
    const url = s.base + "/notify-parent";
    assert.equal((await s.post(url, {generation:1}, "bad-binding", randomUUID())).status, 409);
    assert.equal((await s.post(url, {generation:1}, "unbound", "")).status, 400);
    assert.equal((await s.post(url, {generation:1, instruction:"untrusted"}, "bad-body")).status, 400);
    assert.equal((await s.status()).canNotifyParent, true);
    assert.equal(messages.length, 0);
    const request = s.notify("send");
    await started.promise;
    const retry = s.notify("other-tab");
    assert.equal((await s.status()).parentNotification, "sending");
    gate.resolve();
    const receipt = await (await request).json();
    assert.equal(receipt.outcome, "injected");
    assert.deepEqual(await (await retry).json(), receipt);
    assert.equal((await s.status()).parentNotification, "injected");
    assert.equal((await s.status()).canNotifyParent, undefined);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /smoke slow A.*已取消.*无需继续等待/);
    assert.doesNotMatch(messages[0], /private/);
    const final = await s.finish();
    assert.equal(final.processFeedback.subagents[0].parentNotification, "injected");
    assert.equal(final.processFeedback.hasProcess, true);
    assert.equal((await s.processParts()).filter((part: {type:string}) => part.type === "data-steer").length, 1);
    assert.deepEqual(await (await s.notify("send")).json(), receipt);
    assert.equal((await s.notify("too-late")).status, 409);
    assert.equal(messages.length, 1);
  });
}

test("明确未注入允许手动再试，promptRequired 不排队，失联后禁止重复注入", async t => {
  let calls = 0;
  const s = await fixture(t, 2, async () => {
    if (++calls === 1) return {outcome:"promptRequired"};
    if (calls === 2) return {outcome:"failed"};
    throw new Error("uncertain");
  });
  await s.cancel();
  s.opts.onSubagents!([s.confirmed]);
  for (const [key, outcome] of [["a", "unavailable"], ["b", "failed"], ["c", "unknown"], ["d", "unknown"]]) {
    assert.equal((await (await s.notify(key)).json()).outcome, outcome);
  }
  assert.equal(calls, 3);
  const status = await s.status();
  assert.equal(status.canNotifyParent, undefined);
  assert.equal(status.parentNotificationFingerprint, undefined);
  assert.equal((await s.finish()).processFeedback.subagents[0].parentNotification, "unknown");
});

test("v2 补充与通知双向互斥，拒绝排队到下一轮", async t => {
  const gate = Promise.withResolvers<void>();
  const notify = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const s = await fixture(t, 2, async () => {
    started.resolve();
    await notify.promise;
    return { outcome: "injected" };
  });
  t.after(() => { gate.resolve(); notify.resolve(); });
  await s.cancel();
  s.opts.onSubagents!([s.confirmed]);
  s.opts.onTurnHandle!({ ...s.handle, async append(_, key) {
    await gate.promise;
    s.opts.onAppendResolved?.(key, true);
    return { outcome: "accepted" };
  } });
  const first = await s.enqueue("立即追加");
  const next = await s.enqueue("仍须排队");
  const append = (key: string) => s.post(next.url, next.input, key);
  assert.equal((await s.post(first.url, first.input, "normal")).status, 202);
  assert.equal((await s.notify("busy")).status, 409);
  assert.equal((await s.status()).canNotifyParent, undefined);
  gate.resolve();
  const notification = s.notify("send");
  await started.promise;
  assert.equal((await append("concurrent")).status, 409);
  notify.resolve();
  assert.equal((await notification).status, 200);
  s.opts.onPromptTerminal!("end_turn");
  assert.equal((await append("after-parent")).status, 409);
  assert.equal((await s.post(`/api/assignments/${next.queuedAssignmentId}/cancel`, {}, "cancel-next")).status, 200);
  await s.finish();
});

for (const rejected of ["failed", "promptRequired"] as const) {
  test(`并发通知合并首次 ${rejected} 结果，随后用户主动重试才再发一次`, async t => {
    const first = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const messages: string[] = [];
    const s = await fixture(t, 2, async text => {
      messages.push(text);
      if (messages.length > 1) return { outcome: "injected" };
      first.resolve();
      await gate.promise;
      return { outcome: rejected };
    });
    await s.cancel();
    const sibling = { ...s.child, childKey: randomUUID(), sessionId: "other", title: undefined };
    s.opts.onSubagents!([sibling, { ...s.confirmed, title: undefined }]);
    const a = s.notify("first");
    await first.promise;
    const b = s.notify("second");
    await delay(50);
    gate.resolve();
    const expected = rejected === "failed" ? "failed" : "unavailable";
    for (const response of await Promise.all([a, b])) assert.equal((await response.json()).outcome, expected);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /第 2 个直接子 Agent/);
    assert.equal((await (await s.notify("second")).json()).outcome, expected);
    assert.equal((await (await s.notify("retry")).json()).outcome, "injected");
    assert.equal(messages.length, 2);
    await s.finish();
  });
}

test("父通知投影仅公开随机请求的不可逆标识，手动重试使用新的标识", async t => {
  let calls = 0;
  const s = await fixture(t, 2, async () => ({ outcome: ++calls === 1 ? "failed" : "injected" }));
  const key = randomUUID();
  const retryKey = randomUUID();
  const fingerprint = (requestId: string) => createHash("sha256")
    .update("windrose-parent-notification-v1:" + requestId).digest("hex");
  await s.cancel();
  s.opts.onSubagents!([s.confirmed]);

  assert.equal((await (await s.notify(key)).json()).outcome, "failed");
  const failed = await s.status();
  assert.equal(failed.parentNotificationFingerprint, fingerprint(key));
  assert.equal(failed.canNotifyParent, true);
  assert.ok(!JSON.stringify(failed).includes(key));

  assert.equal((await (await s.notify(retryKey)).json()).outcome, "injected");
  const delivered = await s.status();
  assert.equal(delivered.parentNotificationFingerprint, fingerprint(retryKey));
  assert.ok(!JSON.stringify(delivered).includes(retryKey));
  assert.notEqual(delivered.parentNotificationFingerprint, failed.parentNotificationFingerprint);

  const final = await s.finish();
  assert.equal(final.processFeedback.subagents[0].parentNotificationFingerprint, fingerprint(retryKey));
  assert.ok(!JSON.stringify(final.processFeedback).includes(retryKey));
});
