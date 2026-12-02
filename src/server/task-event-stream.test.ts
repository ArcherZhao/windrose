import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simulateReadableStream } from "ai";
import Fastify from "fastify";
import { readTaskEventStream } from "../../web/src/task-event-stream.js";
import { registerRemoteWorkstations } from "./remote-workstations.ts";
import { createTaskEventStreams } from "./task-event-stream.ts";

function snapshot(version: string) {
  return { type: "snapshot", version, resumeRevision: "resume-1", active: false, liveAssignments: [] };
}

test("任务事件解析跨缓冲区的中文文本并过滤心跳", async t => {
  const prefix = 'data: {"type":"heartbeat"}\n\ndata: ';
  const event = JSON.stringify(snapshot("分段"));
  const encoder = new TextEncoder();
  const bytes = encoder.encode(prefix + event + "\n\n");
  const split = encoder.encode(prefix + event.slice(0, event.indexOf("分"))).length + 1;
  const stream = simulateReadableStream({
    chunks: [bytes.slice(0, 2), bytes.slice(2, split), bytes.slice(split)],
    initialDelayInMs: null, chunkDelayInMs: null,
  });
  t.mock.method(globalThis, "fetch", async () => new Response(stream, {
    headers: { "Content-Type": "text/event-stream" },
  }));
  const workstation = { apiRequest: (path: string, options: RequestInit) => ({ path, options }) };
  const received: string[] = [];
  await readTaskEventStream(workstation, "test", { onSnapshot: event => { received.push(event.version); } });
  assert.deepEqual(received, ["分段"]);
});

test("实时流保留首帧、交错终态和最新快照，客户端取消后清理订阅", { timeout: 5_000 }, async () => {
  const app = Fastify();
  const streams = createTaskEventStreams();
  app.addHook("preClose", async () => { streams.close(); });
  app.get("/api/tasks/test/events", (_request, reply) => {
    streams.subscribe("test", reply, () => snapshot("initial"));
    streams.publish("test", snapshot("superseded"));
    streams.publish("test", snapshot("terminal-one"), { terminal: true });
    streams.publish("test", snapshot("also-superseded"));
    streams.publish("test", snapshot("terminal-two"), { terminal: true });
    streams.publish("test", snapshot("latest"));
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  const workstation = { apiRequest: (path: string, options: RequestInit) => ({ path: host + path, options }) };
  const cancel = new AbortController();
  const received: string[] = [];
  try {
    await assert.rejects(readTaskEventStream(workstation, "test", { signal: cancel.signal, onSnapshot: event => {
      received.push(event.version);
      if (event.version === "latest") cancel.abort();
    } }), { name: "AbortError" });
    assert.deepEqual(received, ["initial", "terminal-one", "terminal-two", "latest"]);
    while (streams.hasSubscribers("test")) await delay(5);
  } finally {
    await app.close();
  }
});

test("本机代理验证绑定并透传首帧，停机释放上游实时连接", { timeout: 5_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-event-proxy-"));
  const credentialsFile = join(directory, "credentials.json");
  const gateway = Fastify();
  const relay = Fastify();
  const streams = createTaskEventStreams();
  gateway.addHook("preClose", async () => { streams.close(); });
  gateway.get("/w/pc/api/tasks/test/events", (request, reply) => {
    assert.equal(request.headers.accept, "text/event-stream");
    assert.equal(request.headers.authorization, `Basic ${Buffer.from("owner@example.test:fixture").toString("base64")}`);
    streams.subscribe("test", reply, () => snapshot("通过代理"));
  });
  try {
    const origin = await gateway.listen({ host: "127.0.0.1", port: 0 });
    await writeFile(credentialsFile, JSON.stringify({ email: "owner@example.test", password: "fixture" }), { mode: 0o600 });
    registerRemoteWorkstations(relay, { origin, credentialsFile }, directory, () => {}, async () => "<html><head></head></html>");
    const host = await relay.listen({ host: "127.0.0.1", port: 0 });
    const pathname = `${host}/w/pc/api/tasks/test/events`;
    assert.equal((await fetch(pathname)).status, 409);
    assert.equal(streams.hasSubscribers("test"), false);
    const html = await (await fetch(`${host}/w/pc/`)).text();
    const binding = /name="windrose-target-binding" content="([a-f0-9]+)"/.exec(html)?.[1];
    assert.ok(binding);
    const response = await fetch(pathname, { headers: { "X-Windrose-Target-Binding": binding } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-windrose-response-source"), "workstation");
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let frame = "";
    while (!frame.includes("\n\n")) {
      const value = await reader.read();
      assert.equal(value.done, false);
      frame += value.value;
    }
    assert.match(frame, /通过代理/);
    assert.ok(streams.hasSubscribers("test"));
    await relay.close();
    while (streams.hasSubscribers("test")) await delay(5);
  } finally {
    await relay.close();
    await gateway.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("实时读取拒绝无效快照，并保留认证、旧路由和限流响应信息", { timeout: 5_000 }, async () => {
  const app = Fastify();
  const streams = createTaskEventStreams();
  app.addHook("preClose", async () => { streams.close(); });
  app.get("/api/tasks/invalid/events", (_request, reply) => {
    streams.subscribe("invalid", reply, () => ({ ...snapshot("valid"), liveAssignments: [null] }));
  });
  app.get("/api/tasks/limited/events", (_request, reply) => {
    return reply.code(429).header("Retry-After", "5").header("X-Windrose-Response-Source", "workstation")
      .send({ error: "请求频繁", errorCode: "RATE_LIMITED" });
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  const workstation = { targetBinding: "test", apiRequest: (path: string, options: RequestInit) => ({ path: host + path, options }) };
  const options = { onSnapshot: () => assert.fail("无效响应不能交给任务页") };
  try {
    await assert.rejects(readTaskEventStream(workstation, "invalid", options), /无效的任务实时事件/);
    await assert.rejects(readTaskEventStream(workstation, "missing", options), { status: 404, fromApi: false });
    await assert.rejects(readTaskEventStream(workstation, "limited", options), error => {
      assert.equal(error.status, 429);
      assert.equal(error.errorCode, "RATE_LIMITED");
      assert.equal(error.fromApi, true);
      assert.ok(error.retryAfter > Date.now());
      return true;
    });
  } finally {
    await app.close();
  }
});

test("工作机停机允许打开的任务实时连接结束", { timeout: 5_000 }, async () => {
  const app = Fastify();
  const streams = createTaskEventStreams();
  app.addHook("preClose", async () => { streams.close(); });
  app.get("/api/tasks/test/events", (_request, reply) => {
    streams.subscribe("test", reply, () => snapshot("initial"));
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const response = await fetch(`${host}/api/tasks/test/events`);
    assert.equal(response.status, 200);
    assert.ok(streams.hasSubscribers("test"));
    await app.close();
    assert.equal(streams.hasSubscribers("test"), false);
  } finally {
    await app.close();
  }
});
