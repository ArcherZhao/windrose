import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import { generateVAPIDKeys } from "web-push";
import { createApp, type ServiceConfig } from "./main.ts";
import { createBrowserPushTransport, createPushService, readPushSubscription, type PushTransport } from "./push-service.ts";
import type { PushEvent } from "./push-store.ts";
import { Store } from "./store.ts";
import { initializePa } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";

function device(label: string, provider = "https://fcm.googleapis.com/fcm/send/") {
  const key = createECDH("prime256v1");
  key.generateKeys();
  return { endpoint: provider + randomBytes(18).toString("hex"), label, keys: {
    p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url"),
  } };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "windrose-push-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    port: 0, timeoutMs: 2000, databasePath: join(directory, "workstation.sqlite"),
    memory: { enabled: false },
    projects: [{ id: "p", name: "Project", cwd: directory }],
    tools: [{ id: "t", name: "Tool", command: process.execPath, args: [] }],
  } satisfies ServiceConfig;
}

async function launch(config: ServiceConfig, sendPush: PushTransport, options?: Parameters<typeof createApp>[1]) {
  const app = createApp(config, { ...options, execute: async () => ({ text: "私有任务结果" }), sendPush });
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    origin,
    close: () => app.close(),
    read: (path: string, headers?: HeadersInit) => fetch(origin + path, { headers }),
    post: (path: string, body: object, headers: Record<string, string> = {}) => fetch(origin + path, {
      method: "POST", headers: { Origin: origin, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  };
}

async function until(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("未观察到预期推送或服务器状态");
}

function sendFixturePush(transport: PushTransport) {
  const subscription = device("本机设备");
  const event = { eventId: randomBytes(16).toString("hex"), type: "succeeded", taskId: randomUUID(), assignmentId: randomUUID() } as const;
  return transport({ ...event, subscriptionId: randomUUID(), endpoint: subscription.endpoint,
    ...subscription.keys, expiresAt: Date.now() + 60_000, attempts: 0 }, event, generateVAPIDKeys(),
    "mailto:operator@example.test", AbortSignal.timeout(3000));
}

test("指定推送 DNS 时优先使用公网 IPv4，仅在需要时等待 IPv6", async t => {
  const pendingIPv6 = Promise.withResolvers<string[]>();
  let resolve4 = async () => ["10.0.0.5", "8.8.8.8"];
  let resolve6 = () => pendingIPv6.promise;
  t.mock.method(Resolver.prototype, "resolve4", () => resolve4());
  t.mock.method(Resolver.prototype, "resolve6", () => resolve6());
  const connections: Array<{ address: string | object; family: number | undefined }> = [];
  const request = t.mock.method(https, "request", (endpoint: URL, options: https.RequestOptions,
    respond: (response: { statusCode: number; destroy(): void }) => void) => {
    const outgoing = new EventEmitter();
    return Object.assign(outgoing, { end() {
      options.lookup!(endpoint.hostname, {}, (error, address, family) => {
        if (error) outgoing.emit("error", error);
        else {
          connections.push({ address, family });
          respond({ statusCode: 201, destroy() {} });
        }
      });
    } });
  });
  syncBuiltinESMExports();
  try {
    const transport = createBrowserPushTransport("8.8.8.8");
    const first = sendFixturePush(transport);
    await nextTurn();
    try {
      assert.deepEqual(connections.slice(), [{ address: "8.8.8.8", family: 4 }]);
    } finally {
      pendingIPv6.reject(new Error("AAAA 查询失败"));
      assert.equal(await first, 201);
    }

    resolve4 = async () => ["10.0.0.5"];
    resolve6 = async () => ["::1", "2606:4700:4700::1111"];
    assert.equal(await sendFixturePush(transport), 201);
    assert.deepEqual(connections.at(-1), { address: "2606:4700:4700::1111", family: 6 });

    resolve4 = async () => { throw new Error("A 查询失败"); };
    assert.equal(await sendFixturePush(transport), 201);
    assert.deepEqual(connections.at(-1), { address: "2606:4700:4700::1111", family: 6 });

    resolve6 = async () => { throw new Error("AAAA 查询失败"); };
    await assert.rejects(sendFixturePush(transport), /推送服务未解析到公网地址/);
    assert.equal(connections.length, 3);
  } finally {
    request.mock.restore();
    syncBuiltinESMExports();
  }
});

test("指定推送 DNS 时仍拒绝非公网地址", async t => {
  const resolve4 = t.mock.method(Resolver.prototype, "resolve4", async () => ["10.0.0.5"]);
  t.mock.method(Resolver.prototype, "resolve6", async () => ["::1"]);
  await assert.rejects(sendFixturePush(createBrowserPushTransport("8.8.8.8")), /推送服务未解析到公网地址/);
  assert.deepEqual(resolve4.mock.calls[0]?.arguments, ["fcm.googleapis.com"]);
});

test("工作机推送订阅同源、可撤销、只返回公开信息且重启保留 VAPID", async t => {
  const base = await fixture(t);
  const config = { ...base, pushVapidSubject: "mailto:operator@example.test" };
  const deliveries: Array<{ event: PushEvent; endpoint: string; subject: string }> = [];
  const transport: PushTransport = async (delivery, event, _identity, subject) => {
    deliveries.push({ event, endpoint: delivery.endpoint, subject });
    return 201;
  };
  const service = await launch(config, transport);
  try {
    const status = await service.read("/api/push");
    assert.equal(status.headers.get("cache-control"), "no-store");
    assert.equal((await service.read("/api/push", { "Sec-Fetch-Site": "cross-site" })).status, 403);
    const initial = await status.json();
    assert.deepEqual(Object.keys(initial).sort(), ["publicKey", "subscriptions"]);
    assert.equal(Buffer.from(initial.publicKey, "base64url").length, 65);

    const laptop = device("本机设备");
    const phone = device("远端手机", "https://web.push.apple.com/");
    for (const endpoint of ["http://fcm.googleapis.com/fcm/send/token", "https://127.0.0.1/push",
      "https://web.push.apple.com.example.net/message", "https://owner@web.push.apple.com/message",
      "https://web.push.apple.com:8000/message", "https://fcm.googleapis.com/anything"]) {
      assert.equal((await service.post("/api/push/subscriptions", { ...laptop, endpoint })).status, 400);
    }
    assert.equal((await service.post("/api/push/subscriptions", { ...laptop, keys: {
      ...laptop.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString("base64url"),
    } })).status, 400);
    assert.equal((await service.post("/api/push/subscriptions", laptop, { Origin: "https://example.test" })).status, 403);
    const localId = (await (await service.post("/api/push/subscriptions", laptop)).json()).id;
    const remoteId = (await (await service.post("/api/push/subscriptions", phone)).json()).id;
    assert.equal((await (await service.post("/api/push/subscriptions", laptop)).json()).id, localId);
    const listed = await (await service.read("/api/push")).json();
    assert.deepEqual(new Set(listed.subscriptions.map(({ id }: { id: string }) => id)), new Set([localId, remoteId]));
    assert.doesNotMatch(JSON.stringify(listed), /fcm|push\.apple\.com|p256dh|privateKey/);
    assert.deepEqual(await (await service.post("/api/push/subscriptions/revoke", { id: localId })).json(), { revoked: true });

    const task = await (await service.post("/api/tasks", { projectId: "p", toolId: "t", instruction: "私有任务目标" },
      { "Idempotency-Key": "push-test-task" })).json();
    await until(() => deliveries.length === 1);
    const { event, endpoint, subject } = deliveries[0];
    assert.deepEqual(event, { eventId: event.eventId, type: "succeeded", taskId: task.taskId, assignmentId: task.assignmentId });
    assert.equal(endpoint, phone.endpoint);
    assert.equal(subject, "mailto:operator@example.test");
    assert.doesNotMatch(JSON.stringify(event), /私有|https?:/);

    await service.close();
    const restarted = await launch(base, transport);
    try {
      const stopped = await (await restarted.read("/api/push")).json();
      assert.equal(stopped.publicKey, null);
      assert.equal(stopped.subscriptions[0].id, remoteId);
      assert.equal((await restarted.post("/api/push/subscriptions", laptop)).status, 503);
      const localTask = await (await restarted.post("/api/tasks",
        { projectId: "p", toolId: "t", instruction: "暂停推送期间仍可派发" }, { "Idempotency-Key": "paused-push-task" })).json();
      await until(async () => {
        const response = await restarted.read(`/api/tasks/${localTask.taskId}`);
        assert.equal(response.status, 200);
        return (await response.json()).assignments[0].state === "succeeded";
      });
      using observer = new DatabaseSync(base.databasePath, { readOnly: true });
      assert.equal(observer.prepare("SELECT count(*) AS count FROM push_events").get()!.count, 0);
      assert.equal((await restarted.post("/api/push/subscriptions/revoke", { id: remoteId })).status, 200);
    } finally { await restarted.close(); }

    const resumed = await launch(config, transport);
    try {
      const final = await (await resumed.read("/api/push")).json();
      assert.deepEqual(final, initial);
      assert.equal(deliveries.length, 1);
    } finally { await resumed.close(); }
  } finally { await service.close(); }
});

test("无效的 VAPID subject 只暂停本机推送，显式关闭仍优先", async t => {
  const config = await fixture(t);
  for (const options of [
    { pushVapidSubject: "https://owner:password@example.test" },
    { pushVapidSubject: "http://example.test" },
    { pushVapidSubject: "mailto:invalid" },
    { pushVapidSubject: "https://example.test/push-contact", pushNotifications: false },
  ]) {
    const service = await launch({ ...config, ...options }, async () => assert.fail("已暂停期间不应投递"));
    try {
      assert.equal((await service.read("/api/health")).status, 200);
      assert.deepEqual(await (await service.read("/api/push")).json(), { publicKey: null, subscriptions: [] });
    } finally { await service.close(); }
  }
});

test("网页绑定重启暂停通知时保留旧投递，暂停期间完成的任务不入队", async t => {
  const config = await fixture(t);
  const store = new Store(config.databasePath);
  store.push.subscribe(readPushSubscription(device("待投递设备")));
  const original = store.createTask("p", "t", "重启前完成");
  store.claim();
  store.succeed(original.assignmentId, "已完成");
  store.close();
  const service = await launch({ ...config, publicOrigin: "https://example.test", remotePort: 4318 },
    async () => assert.fail("已暂停期间不应投递"), { resumePairing: true, proxySecret: "a".repeat(64) });
  try {
    assert.equal((await (await service.read("/api/push")).json()).publicKey, null);
    const local = await (await service.post("/api/tasks",
      { projectId: "p", toolId: "t", instruction: "等待远端核对时完成" }, { "Idempotency-Key": "paused-pairing-push" })).json();
    await until(async () => (await (await service.read(`/api/tasks/${local.taskId}`)).json()).assignments[0].state === "succeeded");
    using db = new DatabaseSync(config.databasePath, { readOnly: true });
    assert.deepEqual(db.prepare("SELECT assignment_id FROM push_events").all().map(row => row.assignment_id), [original.assignmentId]);
    assert.equal(db.prepare("SELECT count(*) AS count FROM push_deliveries").get()!.count, 1);
  } finally { await service.close(); }
});

test("推送事件保存在状态事务，停机后续发且失效端点自动撤销", async t => {
  const config = { ...await fixture(t), pushVapidSubject: "https://example.test/push-contact" };
  const store = new Store(config.databasePath);
  const inactive = device("已失效设备");
  const active = device("有效设备");
  try {
    store.push.subscribe(inactive);
    store.push.subscribe(active);
    const image = store.uploadImage("p", "fixture.png", "image/png", Buffer.from("fixture"));
    const task = store.createTask("p", "t", "终态前同时写通知事件", undefined, undefined, undefined, image.imageId);
    store.claim();
    store.setRunning(task.assignmentId);
    // Fail the final part of the real Store transaction after the state-update trigger runs.
    using observer = new DatabaseSync(config.databasePath);
    observer.exec(`CREATE TRIGGER fail_finish BEFORE DELETE ON input_image_blobs BEGIN SELECT RAISE(ABORT, 'fixture abort'); END;`);
    assert.throws(() => store.succeed(task.assignmentId, "reply"), /fixture abort/);
    assert.deepEqual(store.push.nextDelivery(Date.now()), undefined);
    observer.exec("DROP TRIGGER fail_finish");
    // Simulate a running tool being interrupted by a previous service process stopping.
  } finally { store.close(); }

  const firstAttempt = [] as PushEvent[];
  const first = await launch(config, async (_delivery, event, _identity, _subject, signal) => {
    firstAttempt.push(event);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return 503;
  });
  try { await until(() => firstAttempt.length === 1); } finally { await first.close(); }
  assert.equal(firstAttempt[0].type, "needs_check");

  const sent: Array<{ endpoint: string; event: PushEvent }> = [];
  const second = await launch(config, async (delivery, event) => {
    sent.push({ endpoint: delivery.endpoint, event });
    return delivery.endpoint === inactive.endpoint ? 410 : 201;
  });
  try {
    await until(() => sent.length === 2);
    for (const { event } of sent) assert.deepEqual(event, firstAttempt[0]);
    await until(async () => (await (await second.read("/api/push")).json()).subscriptions.length === 1);
    const { subscriptions } = await (await second.read("/api/push")).json();
    assert.equal(subscriptions[0].label, active.label);
  } finally { await second.close(); }
});

test("删除归档任务清除待重试通知，保留其他任务的通知", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  store.push.subscribe(readPushSubscription(device("订阅")));
  const removed = store.createTask("p", "t", "待删除任务");
  store.claim();
  store.fail(removed.assignmentId, "error", false);
  const event = store.push.nextDelivery(Date.now())!;
  const retryAt = Date.now() + 1_000;
  store.push.retry(event.eventId, event.subscriptionId, retryAt);
  store.changeTaskLifecycle(removed.taskId, "archive");
  assert.equal(store.push.nextDelivery(retryAt)?.taskId, removed.taskId);

  const retained = store.createTask("p", "t", "保留通知");
  store.claim();
  store.fail(retained.assignmentId, "error", false);
  store.changeTaskLifecycle(removed.taskId, "delete");
  const remaining = store.push.nextDelivery(retryAt)!;
  assert.equal(remaining.taskId, retained.taskId);
  store.push.finish(remaining.eventId, remaining.subscriptionId);
  assert.equal(store.push.nextDelivery(retryAt), undefined);
});

test("推送重试到期停止，设备换钥时之前事件不发给新订阅", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = new Store(":memory:");
  const browser = device("订阅");
  const original = store.push.subscribe(readPushSubscription(browser))!;
  const { assignmentId } = store.createTask("p", "t", "失败事件");
  store.claim();
  store.fail(assignmentId, "error", false);
  const sent: PushEvent[] = [];
  const push = createPushService(store.push, "https://example.test", async (_item, event) => {
    sent.push(event);
    return 503;
  });
  try {
    push.wake();
    await until(() => sent.length === 1);
    await until(() => store.push.nextDelivery(Date.now()) === undefined);
    t.mock.timers.setTime(Date.now() + 30_000);
    push.wake();
    await until(() => sent.length === 2);
    assert.deepEqual(sent[0], sent[1]);
    assert.equal(sent[1].type, "failed");
    // An existing endpoint with a replacement browser key becomes a new subscription.
    const replacement = store.push.subscribe({ ...device("更换后的订阅"), endpoint: browser.endpoint })!;
    assert.notEqual(replacement.id, original.id);
    const expired = store.createTask("p", "t", "过期后应丢弃");
    store.claim();
    store.fail(expired.assignmentId, "error", false);
    assert.equal(store.push.nextDelivery(Date.now())?.assignmentId, expired.assignmentId);
    t.mock.timers.setTime(Date.now() + 2 * 60 * 60 * 1000);
    push.wake();
    await until(() => !store.push.hasEvents());
    assert.equal(sent.length, 2);
  } finally {
    await push.close();
    store.close();
  }
});

test("审批通知按请求和已确认的设备能力投递，取消后终止在途请求", async () => {
  const store = new Store(":memory:");
  const legacy = device("旧版设备");
  const supported = device("支持审批的设备");
  const target = { taskId: randomUUID(), assignmentId: randomUUID() };
  const requests = Array.from({ length: 2 }, () => ({ ...target, requestId: randomUUID(), expiresAt: Date.now() + 60_000 }));
  const sent: { endpoint: string; event: PushEvent; signal: AbortSignal }[] = [];
  const push = createPushService(store.push, "https://example.test", async (delivery, event, _identity, _subject, signal) => {
    sent.push({ endpoint: delivery.endpoint, event, signal });
    if (event.type === "approval" && event.requestId === requests[1].requestId) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    return 201;
  }, true);
  try {
    push.subscribe(readPushSubscription(legacy));
    const { id } = push.subscribe(readPushSubscription({ ...supported, approvalNotifications: true }));
    assert.equal(push.status().approvalNotifications, true);
    assert.equal(push.status().subscriptions.find(entry => entry.id === id)?.approvalNotifications, true);
    for (const request of requests) {
      push.queueApproval(request, () => true);
      push.queueApproval(request, () => true);
    }
    await until(() => sent.length === 2);
    for (let index = 0; index < requests.length; index++) {
      const { endpoint, event } = sent[index];
      assert.equal(endpoint, supported.endpoint);
      assert.match(event.eventId, /^[a-f0-9]{32}$/);
      assert.deepEqual(event, { ...requests[index], eventId: event.eventId, type: "approval" });
    }
    assert.notEqual(sent[0].event.eventId, sent[1].event.eventId);
    push.cancelApproval(requests[1].requestId);
    assert.equal(sent[1].signal.aborted, true);
    assert.equal(store.push.hasEvents(), false);
  } finally {
    await push.close();
    store.close();
  }
});

test("审批通知重试时复核订阅、活跃状态和剩余时间", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = new Store(":memory:");
  const browser = device("支持审批的设备");
  const sent: PushEvent[] = [];
  const push = createPushService(store.push, "https://example.test", async (_delivery, event) => {
    sent.push(event);
    return event.type === "approval" ? 503 : 201;
  }, true);
  try {
    const original = push.subscribe(readPushSubscription({ ...browser, approvalNotifications: true }));
    const target = { taskId: randomUUID(), assignmentId: randomUUID(), expiresAt: Date.now() + 5 * 60_000 };
    const changedKeys = { ...target, requestId: randomUUID() };
    push.queueApproval(changedKeys, () => true);
    await until(() => sent.length === 1);
    const replacementBrowser = { ...device("换钥"), endpoint: browser.endpoint, approvalNotifications: true };
    const replacement = push.subscribe(readPushSubscription(replacementBrowser));
    assert.notEqual(replacement.id, original.id);

    let active = true;
    const cancelled = { ...target, requestId: randomUUID() };
    push.queueApproval(cancelled, () => active);
    await until(() => sent.length === 2);
    active = false;
    const disabled = { ...target, requestId: randomUUID() };
    push.queueApproval(disabled, () => true);
    await until(() => sent.length === 3);
    assert.equal(push.subscribe(readPushSubscription({ ...replacementBrowser, approvalNotifications: false })).id, replacement.id);
    assert.equal(push.subscribe(readPushSubscription(replacementBrowser)).id, replacement.id);
    const expired = { ...target, requestId: randomUUID(), expiresAt: Date.now() + 39_000 };
    push.queueApproval(expired, () => true);
    await until(() => sent.length === 4);
    t.mock.timers.setTime(Date.now() + 40_000);

    const { assignmentId } = store.createTask("p", "t", "验证终态通知仍可投递");
    store.claim();
    store.succeed(assignmentId, "完成");
    push.wake();
    await until(() => sent.some(event => event.type === "succeeded"));
    assert.equal(sent.length, 5);
  } finally {
    await push.close();
    store.close();
  }
});

test("B07 PA 提醒单独授权，普通订阅和审批授权默认关闭，换钥后失效", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const browser = { ...device("本机"), approvalNotifications: true };
  const { id } = store.push.subscribe(browser)!;
  assert.deepEqual(store.push.paSubscriptionIds(), []);
  assert.equal(store.push.setPaSubscription(id, device("其他"), true), false);
  const replacement = { ...device("换钥"), endpoint: browser.endpoint };
  assert.equal(store.push.setPaSubscription(id, replacement, true), false);
  assert.equal(store.push.setPaSubscription(id, browser, true), true);
  assert.deepEqual(store.push.paSubscriptionIds(), [id]);
  store.push.subscribe({ ...browser, approvalNotifications: false });
  assert.deepEqual(store.push.approvalSubscriptionIds(), []);
  assert.deepEqual(store.push.paSubscriptionIds(), [id]);
  assert.notEqual(store.push.subscribe(replacement)!.id, id);
  assert.deepEqual(store.push.paSubscriptionIds(), []);
  assert.equal(store.push.setPaSubscription(id, browser, true), false);
});

test("B05/B06/B07 PA 批次仅发送一次，逐台核对当前授权和可见派发", async t => {
  const store = new Store(":memory:");
  const sent: PushEvent[] = [];
  const push = createPushService(store.push, "https://example.test", async (_delivery, event) => {
    sent.push(event);
    if (sent.length === 1) {
      store.push.setPaSubscription(second.id, second.browser, false);
      target = { taskId: randomUUID(), assignmentId: randomUUID() };
      throw new Error("超时");
    }
    return 503;
  });
  t.after(async () => { await push.close(); store.close(); });
  function optIn() {
    const browser = device("私有标签");
    const { id } = push.subscribe(browser);
    store.push.setPaSubscription(id, browser, true);
    return { id, browser };
  }
  const devices = [optIn(), optIn(), optIn()];
  const second = devices.find(item => item.id === store.push.paSubscriptionIds()[1])!;
  push.subscribe(device("仅普通通知"));
  const eventId = randomBytes(16).toString("hex");
  let target: { taskId: string; assignmentId: string } | undefined = { taskId: randomUUID(), assignmentId: randomUUID() };
  const first = target;
  push.queueAttention(eventId, () => target);
  await until(() => sent.length === 2);
  push.wake();
  await nextTurn();
  assert.deepEqual(sent, [
    { type: "pa_attention", eventId, ...first },
    { type: "pa_attention", eventId, ...target },
  ]);
  assert.equal(store.push.hasEvents(), false);
  push.queueAttention(randomBytes(16).toString("hex"), () => target);
  target = undefined;
  await nextTurn();
  assert.equal(sent.length, 2);
  push.setOptions(undefined, false);
  push.queueAttention(randomBytes(16).toString("hex"), () => first);
  await nextTurn();
  assert.equal(sent.length, 2);
});

test("切换审批推送保留在途 PA 提醒，关闭审批仍取消在途审批通知", async t => {
  const store = new Store(":memory:");
  const subject = "https://example.test";
  const sent: { type: PushEvent["type"]; signal: AbortSignal }[] = [];
  const release = Promise.withResolvers<void>();
  const push = createPushService(store.push, subject, async (_delivery, event, _identity, _subject, signal) => {
    sent.push({ type: event.type, signal });
    if (event.type === "pa_attention") await release.promise;
    else await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return 201;
  }, true);
  t.after(async () => { release.resolve(); await push.close(); store.close(); });
  const browser = { ...device("本机"), approvalNotifications: true };
  const { id } = push.subscribe(browser);
  store.push.setPaSubscription(id, browser, true);
  const target = { taskId: randomUUID(), assignmentId: randomUUID() };
  push.queueAttention(randomBytes(16).toString("hex"), () => target);
  await nextTurn();
  assert.equal(sent[0].type, "pa_attention");
  push.setOptions(subject, false);
  assert.equal(sent[0].signal.aborted, false);
  push.setOptions(subject, true);
  assert.equal(sent[0].signal.aborted, false);
  release.resolve();
  push.queueApproval({ ...target, requestId: randomUUID(), expiresAt: Date.now() + 60_000 }, () => true);
  await nextTurn();
  assert.equal(sent[1].type, "approval");
  push.setOptions(subject, false);
  assert.equal(sent[1].signal.aborted, true);
  await nextTurn();
  assert.equal(sent.length, 2);
});

test("PA 发送期间新增的终态通知在下一次轮换时投递", async t => {
  const store = new Store(":memory:");
  const sent: PushEvent["type"][] = [];
  const first = Promise.withResolvers<void>();
  const push = createPushService(store.push, "https://example.test", async (_delivery, event) => {
    sent.push(event.type);
    if (sent.length === 1) await first.promise;
    return 201;
  });
  t.after(async () => { first.resolve(); await push.close(); store.close(); });
  for (const label of ["设备一", "设备二"]) {
    const browser = device(label);
    const { id } = push.subscribe(browser);
    store.push.setPaSubscription(id, browser, true);
  }
  const target = { taskId: randomUUID(), assignmentId: randomUUID() };
  push.queueAttention(randomBytes(16).toString("hex"), () => target);
  await nextTurn();
  assert.deepEqual(sent, ["pa_attention"]);
  const task = store.createTask("p", "t", "发送期间完成");
  store.claim();
  store.succeed(task.assignmentId, "完成");
  push.wake();
  first.resolve();
  await nextTurn();
  assert.deepEqual(sent, ["pa_attention", "succeeded", "pa_attention", "succeeded"]);
});


test("委托通知同事务生成且按状态版本去重，重启只续投有效未完成记录", async t => {
  const { databasePath } = await fixture(t);
  let store = new Store(databasePath);
  const topic = randomUUID();
  const browser = device("接收委托通知");
  const ordinary = device("未开启 PA 通知");
  let push: ReturnType<typeof createPushService> | undefined;
  t.after(async () => {
    await push?.close();
    store.close();
  });
  store.push.subscribe(ordinary);
  const { id } = store.push.subscribe(browser)!;
  assert.equal(store.push.setPaSubscription(id, browser, true), true);
  let db = store.memoryWriteDatabase();
  initializePa(db);
  db.prepare("INSERT INTO pa_mandates (id,title,status,revision) VALUES (?,'私密标题','running',1)").run(topic);
  function change(status: "needs_user" | "completed", revision: number) {
    db.prepare("UPDATE pa_mandates SET status=?,revision=? WHERE id=?").run(status, revision, topic);
    store.push.enqueuePaMandateNotice(topic, status, revision);
  }
  assert.throws(() => writeTransaction(db, () => {
    change("needs_user", 2);
    throw new Error("提交取消");
  }), /提交取消/);
  assert.equal(store.push.nextPaMandateDelivery(Date.now()), undefined);
  writeTransaction(db, () => change("needs_user", 2));
  writeTransaction(db, () => change("completed", 3));
  // Repeat the same transition call. It must not recreate its deliveries.
  writeTransaction(db, () => store.push.enqueuePaMandateNotice(topic, "completed", 3));
  const awaiting = store.push.nextPaMandateDelivery(Date.now());
  assert.equal(awaiting?.subscriptionId, id);
  assert.equal(awaiting?.type, "pa_mandate_completed");

  const sent: PushEvent[] = [];
  const sendFinished = Promise.withResolvers<void>();
  push = createPushService(store.push, "https://example.test", async (_delivery, event, _identity, _subject, signal) => {
    sent.push(event);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return 201;
  });
  push.wake();
  await until(() => sent.length === 1);
  // The provider may have delivered, but the service shuts down before recording completion.
  await push.close();
  store.close();
  store = new Store(databasePath);
  db = store.memoryWriteDatabase();
  push = createPushService(store.push, "https://example.test", async (_delivery, event) => {
    sent.push(event);
    sendFinished.resolve();
    return 201;
  });
  push.wake();
  await sendFinished.promise;
  await until(() => !store.push.nextPaMandateDelivery(Date.now()));
  const event = { eventId: awaiting!.eventId, type: "pa_mandate_completed", mandateId: topic };
  assert.deepEqual(sent, [event, event]);
  writeTransaction(db, () => store.push.enqueuePaMandateNotice(topic, "completed", 3));
  assert.equal(store.push.nextPaMandateDelivery(Date.now()), undefined);
  assert.equal(db.prepare("SELECT count(*) AS count FROM push_pa_mandate_events").get()?.count, 2);
});

test("委托通知不会发给撤销后重新授权的设备，过期不会续投", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  initializePa(db);
  const topic = randomUUID();
  const browser = device("PA 设备");
  const { id } = store.push.subscribe(browser)!;
  store.push.setPaSubscription(id, browser, true);
  db.prepare("INSERT INTO pa_mandates (id,title,status,revision) VALUES (?,'委托','needs_user',1)").run(topic);
  writeTransaction(db, () => store.push.enqueuePaMandateNotice(topic, "needs_user", 1));
  store.push.setPaSubscription(id, browser, false);
  store.push.setPaSubscription(id, browser, true);
  assert.equal(store.push.nextPaMandateDelivery(Date.now()), undefined);

  writeTransaction(db, () => {
    db.prepare("UPDATE pa_mandates SET revision=2 WHERE id=?").run(topic);
    store.push.enqueuePaMandateNotice(topic, "needs_user", 2);
  });
  assert.ok(store.push.nextPaMandateDelivery(Date.now()));
  t.mock.timers.setTime(Date.now() + 60 * 60 * 1000 + 1);
  assert.equal(store.push.nextPaMandateDelivery(Date.now()), undefined);
  store.push.prune(Date.now());
  assert.equal(store.push.hasEvents(), false);
});

test("委托自动派发静默，普通派发仍发送终态通知", async t => {
  const store = new Store(":memory:");
  const db = store.memoryWriteDatabase();
  initializePa(db);
  const sent: PushEvent[] = [];
  const push = createPushService(store.push, "https://example.test", async (_delivery, event) => {
    sent.push(event);
    return 201;
  });
  t.after(async () => { await push.close(); store.close(); });
  store.push.subscribe(device("终态通知设备"));
  const topic = randomUUID();
  const actionId = randomUUID();
  const inputId = randomUUID();
  const auto = store.createTask("p", "t", "委托派发");
  db.prepare("INSERT INTO pa_mandates (id,title,status) VALUES (?,'委托','running')").run(topic);
  db.prepare(`INSERT INTO pa_events (id,scope,mandateId,type,text,data,createdAt,status)
    VALUES (?,'chat',?,'input','','{}',?,'done')`).run(inputId, topic, new Date().toISOString());
  db.prepare(`INSERT INTO pa_actions (id,mandateId,inputId,payload,snapshot,digest,status,taskId,assignmentId)
    VALUES (?,?,?,'{}','{}','','accepted',?,?)`).run(actionId, topic, inputId, auto.taskId, auto.assignmentId);
  store.claim();
  db.prepare("UPDATE assignments SET pa_action_id=? WHERE id=?").run(actionId, auto.assignmentId);
  store.succeed(auto.assignmentId, "委托一轮完成");
  const ordinary = store.createTask("p", "t", "手动派发");
  store.claim();
  store.succeed(ordinary.assignmentId, "手动任务完成");
  push.wake();
  await until(() => !store.push.nextDelivery(Date.now()));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, "succeeded");
  assert.equal("assignmentId" in sent[0] && sent[0].assignmentId, ordinary.assignmentId);
});
