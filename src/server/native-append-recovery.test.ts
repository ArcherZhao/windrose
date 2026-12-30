import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import type { ServiceConfig } from "./main.ts";
import { enqueueAppend, fixture, gatewayFixture, gatewayJson, launch, readState, readWorkspaceBinding, relayWorkspace, requests } from "./main.test-fixture.ts";

function startAppendWorkstation(config: ServiceConfig) {
  // Use a separate process to test recovery of a durable pending receipt.
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { createApp } from ${JSON.stringify(new URL("./main.ts", import.meta.url).href)};
    const app = createApp(JSON.parse(process.argv[1]), { execute: async (_, options) => {
      options.onProtocol?.(2);
      options.onSession?.("remote-session");
      options.onReady?.();
      options.onTurnHandle?.({
        sessionId: "remote-session", steeringSupported: false,
        async steer() { throw Error("不应调用扩展"); },
        async append(instruction, key) {
          process.send({ append: { instruction, key } });
          return new Promise(() => {});
        },
      });
      process.send({ ready: true });
      return new Promise(() => {});
    } });
    process.send({ host: await app.listen({ host: "127.0.0.1", port: 0 }) });
  `, JSON.stringify(config)], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  return {
    child,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}

test("远程补充丢回执后工作机重启，原键只写出一次且回执按工作机隔离", async t => {
  const config = await fixture(t);
  const first = startAppendWorkstation(config);
  t.after(() => first.stop());
  const [{ host }] = await once(first.child, "message") as [{ host: string }, unknown];
  const direct = requests(host);
  const replacement = await launch(await fixture(t), { execute: async () => ({ text: "其他工作机" }) });
  t.after(() => replacement.close());

  let target = host;
  let disconnect = true;
  let switched = false;
  const owner = "Basic " + Buffer.from("owner@example.test:relay-private-password").toString("base64");
  const other = "Basic " + Buffer.from("other@example.test:other-private-password").toString("base64");
  const origin = await gatewayFixture(t, async (request, response) => {
    const authorization = request.headers.authorization;
    if (authorization !== (switched ? other : owner)) {
      return gatewayJson(response, 401, {}, { "www-authenticate": "Basic" });
    }
    const path = request.url!.slice("/w/pc".length);
    const headers: Record<string, string> = {};
    const expected = request.headers["x-windrose-expected-workstation"];
    if (typeof expected === "string") headers["x-windrose-expected-workstation"] = expected;
    let body: Buffer | undefined;
    if (request.method === "POST") {
      headers.origin = target;
      headers["content-type"] = request.headers["content-type"]!;
      headers["idempotency-key"] = request.headers["idempotency-key"] as string;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      body = Buffer.concat(chunks);
    }
    const upstream = await fetch(target + path, { method: request.method, headers, body });
    const output = Buffer.from(await upstream.arrayBuffer());
    if (disconnect && request.method === "POST" && path.endsWith("/append") && upstream.status === 202) {
      disconnect = false;
      response.destroy();
      return;
    }
    response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type")! }).end(output);
  });
  const relay = await relayWorkspace(t, origin);
  const local = await launch(relay.config);
  t.after(() => local.close());
  const { headers: binding } = await readWorkspaceBinding(local.host);
  const { workstationUuid } = await (await direct("/api/bootstrap")).json();
  const expected = { ...binding, origin: local.host, "x-windrose-expected-workstation": workstationUuid };
  const ready = once(first.child, "message");
  const created = await direct("/api/tasks", { projectId: "test", toolId: "one", instruction: "主任务" }, "create");
  assert.equal(created.status, 201);
  const { taskId, assignmentId } = await created.json();
  assert.deepEqual((await ready)[0], { ready: true });
  const instruction = "最多送达一次";
  const queued = await enqueueAppend(direct, { taskId, assignmentId }, instruction);
  const url = "/w/pc" + queued.url;
  const key = "append-remote";
  const path = "/w/pc/api/commands/" + key;
  const { input, queuedAssignmentId } = queued;
  const appendMessages: object[] = [];
  const sent = Promise.withResolvers<void>();
  first.child.on("message", message => {
    if (typeof message === "object" && message && "append" in message) {
      appendMessages.push(message);
      sent.resolve();
    }
  });

  const lost = await local.request(url, input, key, expected);
  assert.equal(lost.status, 502);
  assert.equal((await lost.json()).errorCode, "ECS_UNREACHABLE");
  await sent.promise;
  const pending = { taskId, assignmentId, queuedAssignmentId, outcome: "pending" };
  assert.deepEqual(await (await local.request(path, undefined, undefined, expected)).json(), pending);
  const replayPending = await local.request(url, input, key, expected);
  assert.equal(replayPending.status, 202);
  assert.deepEqual(await replayPending.json(), pending);
  assert.equal((await local.request(url, { runningAssignmentId: queuedAssignmentId }, key, expected)).status, 409);

  await first.stop();
  assert.equal(appendMessages.length, 1);
  let restartedExecutes = 0;
  const restarted = await launch(config, { execute: async () => {
    restartedExecutes++;
    return { text: "重启后新任务" };
  } });
  t.after(() => restarted.close());
  target = restarted.host;
  assert.equal((await (await restarted.request("/api/bootstrap")).json()).workstationUuid, workstationUuid);
  const unknown = { ...pending, outcome: "unknown" };
  const confirmed = await local.request(path, undefined, undefined, expected);
  assert.equal(confirmed.status, 200);
  assert.deepEqual(await confirmed.json(), unknown);
  const replayUnknown = await local.request(url, input, key, expected);
  assert.equal(replayUnknown.status, 200);
  assert.deepEqual(await replayUnknown.json(), unknown);
  assert.equal(restartedExecutes, 0);
  const reopened = await local.request("/w/pc/api/tasks/" + taskId, undefined, undefined, expected);
  assert.equal(reopened.status, 200);
  const [running, ...otherAssignments] = (await reopened.json()).assignments;
  assert.equal(running.assignmentId, assignmentId);
  assert.equal(running.unknownAppendText, instruction);
  assert.deepEqual(otherAssignments, []);

  // Simulate gateway account replacement at the same relay origin and instance slot.
  switched = true;
  target = replacement.host;
  const denied = await local.request(path, undefined, undefined, expected);
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).errorCode, "ECS_AUTH_REQUIRED");
  await writeFile(relay.credentialsFile, JSON.stringify({ email: "other@example.test", password: "other-private-password" }), { mode: 0o600 });
  for (const response of [await local.request(path, undefined, undefined, expected), await local.request(url, input, key, expected)]) {
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
  }
  const identity = await (await replacement.request("/api/bootstrap")).json();
  const missing = await local.request(path, undefined, undefined, { ...expected, "x-windrose-expected-workstation": identity.workstationUuid });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).errorCode, "COMMAND_RECEIPT_MISSING");
});

test("审稿派发运行中直调补充被拒绝且不登记回执", async t => {
  const config = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let appends = 0;
  const service = await launch(config, { execute: async (_, options) => {
    options.onProtocol?.(2);
    options.onSession?.("review-test");
    options.onReady?.();
    options.onTurnHandle?.({
      sessionId: "review-test", steeringSupported: false,
      async steer() { throw Error("不应调用扩展"); },
      async append() { appends++; return { outcome: "accepted" }; },
    });
    if (options.prompt !== "主任务") {
      entered.resolve();
      await release.promise;
    }
    return { text: "已交付", sessionId: "review-test" };
  } });
  t.after(async () => { release.resolve(); await service.close(); });
  const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "主任务" }, "create");
  assert.equal(created.status, 201);
  const { taskId, assignmentId } = await created.json();
  await readState(service, taskId, 0, "succeeded");
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const response = await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/review`, { toolId: "two" }, "review",
    { "x-windrose-expected-workstation": workstationUuid });
  assert.equal(response.status, 201);
  const review = await response.json();
  await entered.promise;
  // A review may report a session but never exposes the native append handle.
  const refused = await service.request(`/api/assignments/${assignmentId}/append`,
    { runningAssignmentId: review.assignmentId }, "review-append");
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).errorCode, "STEERING_UNSUPPORTED");
  assert.equal((await service.request("/api/commands/review-append")).status, 404);
  assert.equal(appends, 0);
  release.resolve();
  await readState(service, taskId, 1, "succeeded");
});
