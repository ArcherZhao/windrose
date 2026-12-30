import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, link, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { connect as connectTls } from "node:tls";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { loadRemoteCertificate, loadRemoteConfig, remoteHealthProof } from "../remote-config.ts";
import { inputImageByteLimit } from "./input-image.ts";
import { createApp, loadConfig, type ServiceConfig } from "./main.ts";
import { registerRemotePairing } from "./routes/remote-pairing.ts";
import { type ToolOptions } from "../tools/adapter.ts";
import { pairingFingerprint, pairingRevocationFile } from "../../scripts/remote-runtime.ts";
import { eventSnapshot, fixture, gatewayFixture, gatewayJson, launch, projectManagement, projectRegistrations, readState, readWorkspaceBinding, relayWorkspace, remoteEventSnapshot, remoteRequests, requests, reservePort, screenshot, tlsFixture, tlsTestName, tools, uploadScreenshot } from "./main.test-fixture.ts";

test("网页登记动态启停监听，保留本机身份并校验每次绑定的秘密", async t => {
  const config = await fixture(t);
  config.remoteToolApprovals = true;
  config.tools = [{ ...config.tools[0], id: "codex" }, ...config.tools.slice(1)];
  const directory = config.projects[0].cwd;
  const tls = await tlsFixture(directory);
  const dir = join(directory, "var/remote");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const paths = { dir, config: join(directory, "windrose.local.json"),
    profile: join(dir, "workstation.json"), binding: join(dir, "connection.json") };
  await writeFile(join(dir, "workstation.crt"), tls.cert, { mode: 0o644 });
  await writeFile(join(dir, "workstation.key"), tls.key, { mode: 0o600 });
  const remote = await reservePort();
  let reservationClosed: Promise<void> | undefined;
  const stopReservation = () => reservationClosed ??= remote.close();
  t.after(stopReservation);
  const origin = "https://windrose.example.test";
  const execution = Promise.withResolvers<ToolOptions>();
  const releaseExecution = Promise.withResolvers<void>();
  type RegisterPairing = NonNullable<NonNullable<Parameters<typeof createApp>[1]>["registerPairing"]>;
  let pairing!: Parameters<RegisterPairing>[1];
  const service = await launch(config, {
    pairingPaths: paths,
    registerPairing(_app, options) { pairing = options; },
    execute: async (_tool, options) => {
      execution.resolve(options);
      await Promise.race([releaseExecution.promise, delay(5000, undefined, { signal: options.signal, ref: false })]);
      return { text: "绑定期间继续执行" };
    },
  });
  t.after(service.close);
  const localRequest = service.request;
  const remoteRequest = remoteRequests(remote.port, tls.cert);
  const localIdentity = (await (await localRequest("/api/bootstrap")).json()).workstationUuid;
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, null);
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const id = "c".repeat(32);
  const writeProfile = async (proxySecret: string) => {
    const binding = { host: "windrose.example.test", sshPort: 22, publicOrigin: origin, relayUser: "windrose-ws-1234567890ab", relayPort: 14318 };
    const enrollment = { ...binding, hostKey, proxySecret };
    const save = (name: string, value: object) => writeFile(name, JSON.stringify(value), { mode: 0o600 });
    await save(paths.binding, binding);
    await writeFile(join(dir, "known_hosts"), "windrose-relay " + hostKey + "\n", { mode: 0o600 });
    await save(paths.profile, { publicOrigin: origin, remotePort: remote.port, proxySecret });
    await save(join(dir, "pairing.json"), { id, name: "测试", origin, secret: "d".repeat(64), confirmation: "e".repeat(64),
      port: remote.port, state: "pending-tunnel", enrollment });
    return { id, port: remote.port, enrollment };
  };
  const firstSecret = "a".repeat(64);
  const nextSecret = "b".repeat(64);
  const authenticated = (proxySecret: string) => ({ "x-windrose-proxy-secret": proxySecret });
  const queued = await localRequest("/api/tasks", { projectId: "test", toolId: "codex", instruction: "继续本机任务" }, "before-binding");
  assert.equal(queued.status, 201);
  const { taskId } = await queued.json();
  const toolOptions = await execution.promise;
  assert.equal(toolOptions.isApprovalAvailable?.(), false);
  assert.equal(typeof toolOptions.onApproval, "function");
  const first = await writeProfile(firstSecret);
  assert.equal(pairing.isAvailable?.(), true);
  try {
    await assert.rejects(pairing.activate(first), { code: "EADDRINUSE" });
    assert.equal((await localRequest("/api/health")).status, 200);
  } finally { await stopReservation(); }
  await pairing.activate(first);
  await pairing.activate(first);
  assert.equal(toolOptions.isApprovalAvailable?.(), true);
  await assert.rejects(pairing.activate({ ...first, id: "f".repeat(32) }), /不匹配/);
  assert.equal((await remoteRequest("/api/health")).status, 401);
  assert.equal((await (await remoteRequest("/api/bootstrap", undefined, undefined,
    authenticated(firstSecret))).json()).workstationUuid, localIdentity);
  const publicKey = (await (await localRequest("/api/push")).json()).publicKey;
  assert.equal(typeof publicKey, "string");
  const oldSocket = connectTls({ host: "127.0.0.1", port: remote.port, ca: tls.cert, servername: tlsTestName });
  t.after(() => oldSocket.destroy());
  await once(oldSocket, "secureConnect");
  const disconnected = new Promise<void>(resolve => oldSocket.once("close", () => resolve()));
  oldSocket.on("error", error => assert.equal((error as NodeJS.ErrnoException).code, "ECONNRESET"));
  await pairing.deactivate(id);
  await disconnected;
  await assert.rejects(remoteRequest("/api/health"), { code: "ECONNREFUSED" });
  assert.equal((await localRequest("/api/health")).status, 200);
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, null);
  const next = await writeProfile(nextSecret);
  await assert.rejects(pairing.activate(first), /不匹配/);
  await pairing.activate(next);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(firstSecret))).status, 401);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(nextSecret))).status, 200);
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, publicKey);
  releaseExecution.resolve();
  assert.equal((await readState(service, taskId, 0, "succeeded")).result.text, "绑定期间继续执行");
  await service.close();
  const cli = await launch({ ...config, publicOrigin: origin, remotePort: remote.port }, {
    proxySecret: nextSecret,
    remoteTls: { certPath: join(dir, "workstation.crt"), keyPath: join(dir, "workstation.key") },
    pairingPaths: paths,
    registerPairing(_app, options) { pairing = options; },
  });
  t.after(cli.close);
  assert.equal(pairing.isListening?.(id), false);
  await assert.rejects(pairing.activate(next), /已有工作机远程入口/);
  await pairing.deactivate(id);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(nextSecret))).status, 200);
});

test("绑定凭据和私钥不可通过静态根、符号链接或硬链接访问", async t => {
  const config = await fixture(t);
  const directory = config.projects[0].cwd;
  config.webRoot = directory;
  const dir = join(directory, "var/remote");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const secret = join(dir, "pairing.json.tmp-example");
  await writeFile(secret, "private payload", { mode: 0o600 });
  await symlink(secret, join(directory, "symlink.json"));
  await link(secret, join(directory, "hardlink.json"));
  const service = await launch(config, {
    pairingPaths: { dir, config: join(directory, "windrose.local.json"), profile: join(dir, "workstation.json"),
      binding: join(dir, "connection.json") },
  });
  t.after(service.close);
  for (const path of ["/var/remote/pairing.json.tmp-example", "/symlink.json", "/hardlink.json"]) {
    assert.equal((await service.request(path)).status, 404, path);
  }
  assert.equal((await service.request("/api/remote-pairing", undefined, undefined,
    { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await service.request("/api/remote-pairing")).status, 200);
});

test("本机与远程共用队列，且远程代理鉴权独立于请求头", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  config.remotePort = remote.port;
  config.publicOrigin = "https://windrose.example.test";
  config.webRoot = config.projects[0].cwd;
  await writeFile(join(config.webRoot, "index.html"), "Windrose 测试");
  const headers = { "x-windrose-proxy-secret": "sample-value" };
  await remote.close();
  const options = {
    remoteTls: tls, proxySecret: headers["x-windrose-proxy-secret"], execute: async () => ({ text: "完成" }),
  };
  const app = createApp(config, options);
  const local = await app.listen({ host: "127.0.0.1", port: 0 });
  const requestLocal = requests(local);
  const requestRemote = remoteRequests(remote.port, tls.cert);
  try {
    for (const path of ["/", "/index.html"]) {
      const localPage = await requestLocal(path);
      assert.equal(localPage.status, 200);
      assert.equal(localPage.headers.get("content-security-policy"), "frame-ancestors 'none'");
    }
    assert.deepEqual(await (await requestLocal("/api/health")).json(), { status: "ready" });
    const localPush = await (await requestLocal("/api/push")).json();
    assert.equal(typeof localPush.publicKey, "string");
    assert.deepEqual(await (await requestRemote("/api/push", undefined, undefined, headers)).json(), localPush);
    await assert.rejects(requests(`http://127.0.0.1:${remote.port}`)("/api/health", undefined, undefined, headers));
    await assert.rejects(remoteRequests(remote.port, tls.cert, "wrong.example.test")("/api/health"), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    const other = await tlsFixture(config.projects[0].cwd);
    await assert.rejects(remoteRequests(remote.port, other.cert)("/api/health"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    assert.equal((await requestRemote("/")).status, 401);
    assert.equal((await requestRemote("/api/health")).status, 401);
    const nonce = randomBytes(16).toString("hex");
    const challenge = { "x-windrose-health-nonce": nonce };
    const proof = await requestRemote("/api/health", undefined, undefined, challenge);
    assert.equal(proof.status, 401);
    assert.equal(proof.headers.get("cache-control"), "no-store");
    assert.equal(proof.headers.get("x-windrose-health-proof"), remoteHealthProof(headers["x-windrose-proxy-secret"], nonce));
    for (const response of [
      await requestLocal("/api/health", undefined, undefined, challenge),
      await requestRemote("/", undefined, undefined, challenge),
      await requestRemote("/api/health", undefined, undefined, { "x-windrose-health-nonce": "invalid" }),
    ]) assert.equal(response.headers.get("x-windrose-health-proof"), null);
    assert.equal((await requestRemote("/api/bootstrap", undefined, undefined, {
      "x-windrose-proxy-secret": "forged-value", "x-forwarded-host": new URL(local).host,
      "x-forwarded-for": "127.0.0.1",
    })).status, 401);
    assert.deepEqual(await (await requestRemote("/api/health", undefined, undefined, headers)).json(), { status: "ready" });
    const page = await requestRemote("/", undefined, undefined, headers);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(await page.text(), "Windrose 测试");
    const task = { projectId: "test", toolId: "one", instruction: "验证" };
    assert.equal((await requestRemote("/api/tasks", task, "one", headers)).status, 403);
    assert.equal((await requestRemote("/api/tasks", task, "one", { ...headers, origin: local })).status, 403);
    assert.equal((await requestLocal("/api/tasks", task, "one", { ...headers, origin: config.publicOrigin })).status, 403);
    const remoteReceipt = await requestRemote("/api/tasks", task, "one", { ...headers, origin: config.publicOrigin });
    assert.equal(remoteReceipt.status, 201);
    const receipt = await remoteReceipt.json();
    const localReceipt = await requestLocal("/api/tasks", task, "one", { origin: local });
    assert.equal(localReceipt.status, 201);
    assert.deepEqual(await localReceipt.json(), receipt);
    await readState({ request: requestLocal }, receipt.taskId, 0, "succeeded");
  } finally {
    await app.close();
  }
  await assert.rejects(requestRemote("/api/health"));
  await assert.rejects(requestLocal("/api/health"));
});

test("单次审批仅由已授权的远程入口处理，同一轮中旧回执不会回应新请求", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "approval-fixture-secret";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.tools = [{ ...tools[0], id: "codex" }];
  const decisions: string[] = [];
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret, execute: async (_tool, options) => {
    options.onReady?.();
    for (const command of ["pwd", "printf 'fixture'"]) {
      decisions.push(await options.onApproval!({ command, cwd: options.cwd }, options.signal!));
    }
    return { text: "已从同一轮继续" };
  } });
  t.after(() => service.close());
  const secured = remoteRequests(remote.port, tls.cert);
  const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const remoteCall = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);
  assert.equal((await (await remoteCall("/api/bootstrap")).json()).toolApprovals, true);
  assert.equal((await (await service.request("/api/bootstrap")).json()).toolApprovals, undefined);

  const start = await remoteCall("/api/tasks", { projectId: "test", toolId: "codex", instruction: "启动受控任务" }, "approval-start");
  assert.equal(start.status, 201);
  const { taskId, assignmentId } = await start.json();
  const approvalPath = `/api/assignments/${assignmentId}/approvals/`;

  async function pending(command: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated);
      const approval = snapshot.liveAssignments[0]?.approval;
      if (approval?.command === command) return approval;
      await delay(20);
    }
    throw new Error(`未看到审批 ${command}`);
  }

  const first = await pending("pwd");
  const localStatus = await eventSnapshot(service, taskId);
  const local = localStatus.liveAssignments[0];
  const locator = local.approvalPending.locator;
  assert.match(locator, /^[a-f0-9-]{36}$/);
  assert.deepEqual(local.approvalPending, { count: 1, expiresAt: first.expiresAt, locator });
  assert.equal(local.approval, undefined);
  assert.equal(local.approvals, undefined);
  assert.ok(!JSON.stringify(local).includes(first.requestId));
  assert.ok(!JSON.stringify(local).includes(first.command));
  const overview = await (await remoteCall("/api/overview")).json();
  assert.equal(overview.pendingApprovals.length, 1);
  assert.equal(overview.pendingApprovals[0].requestId, first.requestId);
  assert.equal(overview.pendingApprovals[0].locator, locator);
  assert.equal((await remoteCall(approvalPath + locator, { decision: "allow" }, "approval-locator")).status, 409);
  assert.equal(overview.pendingApprovals[0].command, undefined);
  assert.equal((await service.request(approvalPath + first.requestId, { decision: "allow" }, "approval-local")).status, 403);
  assert.equal((await secured(approvalPath + first.requestId, { decision: "allow" }, "approval-unauth")).status, 401);
  const firstReply = await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-first");
  assert.equal(firstReply.status, 202);
  const second = await pending("printf 'fixture'");
  const delta = await eventSnapshot(service, taskId);
  const next = (await (await remoteCall("/api/overview")).json()).pendingApprovals[0];
  assert.notEqual(next.locator, locator);
  assert.deepEqual(delta.liveAssignments[0].approvalPending, { count: 1, expiresAt: second.expiresAt, locator: next.locator });
  const repeated = await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-first");
  assert.equal(repeated.status, 202);
  assert.deepEqual(await repeated.json(), await firstReply.json());
  assert.equal((await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-repeated")).status, 409);
  assert.equal((await remoteCall(approvalPath + second.requestId, { decision: "cancel" }, "approval-second")).status, 202);
  await readState(service, taskId, 0, "succeeded");
  assert.deepEqual(decisions, ["allow", "cancel"]);
});

test("任务紧凑读取保留旧锚点，超大原文可单独读取", async t => {
  const config = await fixture(t);
  const large = "结果📃".repeat(94_000);
  const service = await launch(config, { execute: async () => ({ text: large }) });
  t.after(() => service.close());
  const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "一轮" }, "compact-start");
  const { taskId, assignmentId } = await created.json();
  const complete = await readState(service, taskId, 0, "succeeded");
  const route = `/api/tasks/${taskId}`;
  const detail = await (await service.request(`${route}?view=compact&anchorId=${complete.result.resultId}`)).json();
  assert.equal(detail.view, "compact");
  assert.equal(detail.assignments[0].result.resultId, complete.result.resultId);
  assert.equal(detail.assignments[0].result.text, undefined);
  assert.equal(detail.assignments[0].bodiesLoaded, false);
  const raw = await (await service.request(`${route}?view=bodies&ids=${assignmentId}`)).json();
  assert.equal(raw.version, detail.version);
  assert.equal(raw.bodies[0].result.text, large);
  assert.equal((await service.request(`${route}?view=bodies&ids=invalid`)).status, 400);
  assert.equal((await service.request(`${route}?view=compact`, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("真实远端 TLS 入口默认关闭项目管理，目标明确开启后只允许可信同源操作", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const managedDirectory = join(root, "远端项目");
  await mkdir(managedDirectory);
  const tls = await tlsFixture(root);
  const proxySecret = "project-management-test-secret";
  const publicOrigin = "https://windrose.example.test";
  const authenticated = { "x-windrose-proxy-secret": proxySecret };
  const trusted = { ...authenticated, origin: publicOrigin, "sec-fetch-site": "same-origin" };
  let projectId: string | undefined;
  for (const enabled of [false, true]) {
    const reserved = await reservePort();
    await reserved.close();
    const service = await launch({
      ...config, publicOrigin, remotePort: reserved.port, ...(enabled ? { remoteProjectManagement: true } : {}),
    }, { remoteTls: tls, proxySecret });
    const request = remoteRequests(reserved.port, tls.cert);
    try {
      const remoteBootstrap = await request("/api/bootstrap", undefined, undefined, authenticated);
      const data = await remoteBootstrap.json();
      assert.equal(data.projectManagement, enabled);
      const overview = await request("/api/overview", undefined, undefined, authenticated);
      assert.equal((await overview.json()).projectManagement, enabled);
      assert.equal(data.projects.some((entry: object) => Object.hasOwn(entry, "cwd")), false);
      const forged = { ...trusted, "x-forwarded-for": "127.0.0.1", "x-forwarded-host": new URL(service.host).host };
      assert.equal((await request(projectManagement)).status, 401);
      assert.equal((await request(projectManagement, undefined, undefined,
        { ...authenticated, "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await request(projectRegistrations, { cwd: managedDirectory }, "missing-origin", authenticated)).status, 403);
      const outside = await request(`/api/projects/test/files?q=${encodeURIComponent(managedDirectory)}`, undefined, undefined, authenticated);
      assert.equal(outside.status, enabled ? 200 : 403);
      assert.equal((await request("/api/projects/test/files?q=", undefined, undefined, authenticated)).status, 200);
      if (!enabled) {
        const denied = await request(projectManagement, undefined, undefined, forged);
        assert.equal(denied.status, 403);
        assert.equal((await denied.json()).errorCode, "PROJECT_MANAGEMENT_DISABLED");
        assert.equal((await request(projectRegistrations, { cwd: managedDirectory }, "disabled", forged)).status, 403);
        assert.equal((await request(projectRegistrations + "/test", { delete: true }, "delete-disabled", forged)).status, 403);
        assert.equal((await request(projectManagement + "/discover", { toolId: "one" }, "discover-disabled", forged)).status, 403);
        const local = await service.request(projectRegistrations, { cwd: managedDirectory }, "local-add",
          { origin: service.host });
        assert.equal(local.status, 201);
        ({ projectId } = await local.json());
        const receipt = await request("/api/commands/local-add", undefined, undefined, authenticated);
        assert.deepEqual(await receipt.json(), { projectId });
      } else {
        assert.equal((await request(projectRegistrations + "/" + projectId, { name: "远端已改名" }, "remote-rename", trusted)).status, 200);
        const listing = await request(projectManagement, undefined, undefined, trusted);
        assert.equal(listing.status, 200);
        assert.equal(listing.headers.get("cache-control"), "no-store");
        assert.deepEqual((await listing.json()).projects.at(-1),
          { id: projectId, name: "远端已改名", cwd: managedDirectory, source: "managed" });
        const project = projectRegistrations + "/" + projectId;
        assert.equal((await request(project, { archived: true }, "remote-archive", trusted)).status, 200);
        assert.equal((await request(project, { delete: true }, "remote-delete", trusted)).status, 200);
      }
    } finally {
      await service.close();
    }
  }
});

test("本机通知代理只接受原目标绑定和本机来源，原样转发固定操作", async t => {
  const received: { path?: string; method?: string; origin?: string; instance?: string | string[] }[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    received.push({ path: request.url, method: request.method,
      origin: request.headers.origin, instance: request.headers["x-windrose-instance"] });
    gatewayJson(response, 200, { ok: true });
  });
  const { config, webRoot } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  assert.equal((await service.request("/w/pc/api/push", undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await service.request("/w/pc/api/push/subscriptions", {}, "push-1", { ...headers, Origin: gateway })).status, 403);
  const read = await service.request("/w/pc/api/push", undefined, undefined, headers);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.equal(read.status, 200);
  const local = { ...headers, Origin: service.host };
  assert.equal((await service.request("/w/pc/api/push/subscriptions", {}, "push-1", local)).status, 200);
  assert.equal((await service.request("/w/pc/api/push/subscriptions/revoke", {}, "push-2", local)).status, 200);
  assert.deepEqual(received, [
    { path: "/w/pc/api/push", method: "GET", origin: undefined, instance: undefined },
    { path: "/w/pc/api/push/subscriptions", method: "POST", origin: gateway, instance: "pc" },
    { path: "/w/pc/api/push/subscriptions/revoke", method: "POST", origin: gateway, instance: "pc" },
  ]);
  await service.request("/api/push");
  await symlink(config.databasePath, join(webRoot, "assets", "state.js"));
  await symlink(config.databasePath + "-wal", join(webRoot, "assets", "wal.js"));
  for (const path of ["/assets/state.js", "/assets/wal.js", "/w/pc/assets/state.js", "/w/pc/assets/wal.js"]) {
    assert.equal((await service.request(path)).status, 404, path);
  }
  const share = await fetch(`${service.host}/pwa/share-target`, { method: "POST", body: new FormData() });
  assert.equal(share.status, 405);
  assert.equal(received.length, 3);
});

test("本机远端代理转发 PA 读取和决策，保留目标身份并排除设备提醒", async t => {
  const forwarded: { path?: string; workstation?: string | string[]; origin?: string; key?: string | string[] }[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    forwarded.push({ path: request.url, workstation: request.headers["x-windrose-expected-workstation"],
      origin: request.headers.origin, key: request.headers["idempotency-key"] });
    gatewayJson(response, 200, { ok: true });
  });
  const { config } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  const workstation = randomUUID();
  const bound = { ...headers, "x-windrose-expected-workstation": workstation };
  const prefix = "/w/pc/api/pa";
  const events = prefix + "/events?window=1";
  const decision = prefix + "/actions/draft/decision";
  assert.equal((await service.request(events, undefined, undefined, { ...bound, "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await service.request(events, undefined, undefined, bound)).status, 200);
  assert.equal((await service.request(decision, {}, "wrong", { ...bound, origin: gateway })).status, 403);
  const local = { ...bound, origin: service.host };
  assert.equal((await service.request(decision, { decision: "confirm" }, "confirm", local)).status, 200);
  assert.equal((await service.request(prefix + "/attention/device", {}, "push", local)).status, 404);
  assert.deepEqual(forwarded, [
    { path: events, workstation, origin: undefined, key: undefined },
    { path: decision, workstation, origin: gateway, key: "confirm" },
  ]);
});

test("本机远端代理用原绑定和同源请求转发项目管理", async t => {
  const forwarded: { path?: string; instance?: string | string[]; origin?: string; key?: string | string[] }[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    forwarded.push({ path: request.url, instance: request.headers["x-windrose-instance"],
      origin: request.headers.origin, key: request.headers["idempotency-key"] });
    gatewayJson(response, 200, { ok: true });
  });
  const { config } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  const prefix = "/w/pc" + projectManagement;
  assert.equal((await service.request(prefix, undefined, undefined,
    { "X-Windrose-Target-Binding": "other" })).status, 409);
  assert.equal((await service.request(prefix + "/projects", { cwd: "/project" }, "wrong-origin",
    { ...headers, origin: gateway })).status, 403);
  assert.equal((await service.request(prefix, undefined, undefined, headers)).status, 200);
  const local = { ...headers, origin: service.host };
  assert.equal((await service.request(prefix + "/projects", { cwd: "/project" }, "remote-add", local)).status, 200);
  assert.equal((await service.request(prefix + "/projects/test", { archived: true }, "remote-archive", local)).status, 200);
  assert.equal((await service.request(prefix + "/discover", { toolId: "one" }, "remote-discover", local)).status, 200);
  assert.deepEqual(forwarded, [
    { path: prefix, instance: undefined, origin: undefined, key: undefined },
    { path: prefix + "/projects", instance: "pc", origin: gateway, key: "remote-add" },
    { path: prefix + "/projects/test", instance: "pc", origin: gateway, key: "remote-archive" },
    { path: prefix + "/discover", instance: "pc", origin: gateway, key: "remote-discover" },
  ]);
});

test("本机远端目录只返回必要字段，使用自己的 bundle 且静态路径不泄露凭据", async t => {
  const captured: { path?: string; authorization?: string }[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    captured.push({ path: request.url, authorization: request.headers.authorization });
    gatewayJson(response, 200, { instances: [
      { id: "pc", name: "工作机", relayPort: 9999 }, { id: "spare", name: "备用工作机" },
    ] }, { "set-cookie": "remote=1" });
  });
  const { config, webRoot, credentialsFile } = await relayWorkspace(t, origin);
  await symlink(credentialsFile, join(webRoot, "alias.json"));
  await link(credentialsFile, join(webRoot, "assets", "alias.json"));
  const service = await launch(config);
  t.after(() => service.close());
  const { html, headers } = await readWorkspaceBinding(service.host);
  const workstationPage = await fetch(service.host + "/w/pc/", { method: "HEAD" });
  assert.equal(workstationPage.status, 200);
  assert.equal(workstationPage.headers.get("content-security-policy"), "frame-ancestors 'none'");
  const spare = (await readWorkspaceBinding(service.host, "spare")).headers;
  assert.notEqual(headers["X-Windrose-Target-Binding"], spare["X-Windrose-Target-Binding"]);
  const directory = await service.request("/api/remote-workstations");
  assert.deepEqual(await directory.json(), { configured: true, shareOrigin: origin, instances: [
    { id: "pc", name: "工作机", targetBinding: headers["X-Windrose-Target-Binding"] },
    { id: "spare", name: "备用工作机", targetBinding: spare["X-Windrose-Target-Binding"] },
  ] });
  assert.equal(directory.headers.get("set-cookie"), null);
  assert.equal(directory.headers.get("cache-control"), "no-store");
  assert.deepEqual(captured, [{ path: "/api/instances", authorization: `Basic ${Buffer.from("owner@example.test:relay-private-password").toString("base64")}` }]);
  assert.ok(html.includes(`<meta name="windrose-share-origin" content="${origin}">`));
  assert.doesNotMatch(html, /relay-private-password/);
  assert.equal(await (await service.request("/w/pc/assets/index.js")).text(), "// 本机可信静态资源");
  for (const path of ["/ecs-credentials.json", "/alias.json", "/w/pc/assets/alias.json"]) {
    const response = await service.request(path, undefined, undefined, { Range: "bytes=0-20" });
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(await response.text(), /relay-private-password/);
  }
  assert.equal(captured.length, 1);
  const replacement = join(dirname(webRoot), "rotating-credentials.json");
  await writeFile(replacement, JSON.stringify({ email: "owner@example.test", password: "rotated-password" }), { mode: 0o600 });
  await rename(replacement, credentialsFile);
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, headers)).status, 200);
  assert.deepEqual(captured[1], { path: "/w/pc/api/bootstrap", authorization: `Basic ${Buffer.from("owner@example.test:rotated-password").toString("base64")}` });
  await chmod(credentialsFile, 0o644);
  const invalidCredentials = await service.request("/api/remote-workstations");
  assert.equal(invalidCredentials.status, 503);
  assert.equal((await invalidCredentials.json()).errorCode, "ECS_CONNECTION_INVALID");
  assert.deepEqual(await (await service.request("/api/health")).json(), { status: "ready" });
  assert.equal(captured.length, 2);
  const target = join(webRoot, "assets", "private-target.json");
  await chmod(credentialsFile, 0o600);
  await rename(credentialsFile, target);
  await symlink(target, credentialsFile);
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, headers)).status, 503);
  assert.equal((await service.request("/w/pc/assets/private-target.json")).status, 404);
  assert.equal(captured.length, 2);
});

test("邀请获得的设备凭据无需重启即可加载目录和派单，停权后拒绝旧转发", async t => {
  const token = "4".repeat(64);
  const requests: { path?: string; authorization?: string; idempotencyKey?: string | string[] }[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization,
      idempotencyKey: request.headers["idempotency-key"] });
    gatewayJson(response, 200, request.url === "/api/instances" ? { instances: [{ id: "pc", name: "测试工作机" }] } : { ok: true });
  });
  const { config } = await relayWorkspace(t, origin);
  config.remoteWorkstations = undefined;
  const dir = join(dirname(config.databasePath), "var", "remote");
  let managed: { origin: string; token: string } | undefined;
  const service = await launch(config, {
    pairingPaths: { dir, config: join(dirname(config.databasePath), "service.json"),
      binding: join(dir, "connection.json"), profile: join(dir, "workstation.json") },
    registerPairing() { return () => managed; },
  });
  t.after(() => service.close());
  assert.deepEqual(await (await service.request("/api/remote-workstations")).json(), { configured: false, instances: [] });
  managed = { origin, token };
  const directory = await service.request("/api/remote-workstations");
  assert.equal(directory.status, 200);
  assert.doesNotMatch(await directory.text(), new RegExp(token));
  const { headers } = await readWorkspaceBinding(service.host);
  const dispatch = { projectId: "test", toolId: "one", instruction: "经设备凭据派单" };
  const requestHeaders = { ...headers, Origin: service.host };
  assert.equal((await service.request("/w/pc/api/tasks", dispatch, "device-command", requestHeaders)).status, 200);
  assert.deepEqual(requests, [
    { path: "/api/instances", authorization: `Bearer ${token}`, idempotencyKey: undefined },
    { path: "/w/pc/api/tasks", authorization: `Bearer ${token}`, idempotencyKey: "device-command" },
  ]);
  managed = undefined;
  assert.equal((await service.request("/w/pc/api/tasks", dispatch, "stale-device", requestHeaders)).status, 404);
  assert.equal(requests.length, 2);
});

test("ECS 运维签发的设备文件固定网关来源并拒绝无效令牌", async t => {
  const token = "5".repeat(64);
  const received: (string | undefined)[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    received.push(request.headers.authorization);
    gatewayJson(response, 401, { error: "登录凭据已撤销" }, { "www-authenticate": "Bearer" });
  });
  const { config, credentialsFile } = await relayWorkspace(t, origin);
  const service = await launch(config);
  t.after(() => service.close());
  await writeFile(credentialsFile, JSON.stringify({ token, origin: "https://wrong.example.test", instanceId: "ws-123456789abc" }));
  assert.equal((await service.request("/api/remote-workstations")).status, 503);
  await writeFile(credentialsFile, JSON.stringify({ token, origin, instanceId: "ws-123456789abc" }));
  const revoked = await service.request("/api/remote-workstations");
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).errorCode, "ECS_AUTH_REQUIRED");
  assert.deepEqual(received, [`Bearer ${token}`]);
});

test("远端配置相对主配置解析，配置无效时本机任务入口仍可用", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const local = await launch(config, { execute: async () => ({ text: "本机结果" }) });
  assert.deepEqual(await (await local.request("/api/remote-workstations")).json(), { configured: false, instances: [] });
  await local.close();
  const location = join(directory, "windrose.json");
  await writeFile(location, JSON.stringify({ ...config, port: 4317, remoteWorkstations: {
    origin: "https://entry.example.test/not-an-origin", credentialsFile: "./credentials.json",
  } }));
  const loaded = loadConfig(location);
  assert.equal(loaded.remoteWorkstations?.credentialsFile, join(directory, "credentials.json"));
  const invalid = await launch(loaded, { execute: async () => ({ text: "本机结果" }) });
  t.after(() => invalid.close());
  const remoteDirectory = await invalid.request("/api/remote-workstations");
  assert.equal(remoteDirectory.status, 503);
  assert.equal((await remoteDirectory.json()).errorCode, "ECS_CONNECTION_INVALID");
  const localTask = await invalid.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "只用本机" }, "local");
  assert.equal(localTask.status, 201);
  assert.equal((await readState(invalid, (await localTask.json()).taskId, 0, "succeeded")).result.text, "本机结果");
});

test("本机远端代理拦截陈旧绑定、非本机监听器和任意路径，保留既有本机可用性", async t => {
  const paths: string[] = [];
  const oldOrigin = await gatewayFixture(t, (_request, response) => gatewayJson(response, 200, {}));
  const origin = await gatewayFixture(t, (request, response) => {
    paths.push(request.url!);
    gatewayJson(response, 200, {});
  });
  const previous = await relayWorkspace(t, oldOrigin);
  const originalApp = await launch(previous.config);
  const stale = (await readWorkspaceBinding(originalApp.host)).headers;
  await originalApp.close();
  const current = await relayWorkspace(t, origin);
  const tls = await tlsFixture(dirname(current.config.databasePath));
  const remote = await reservePort();
  await remote.close();
  current.config.remotePort = remote.port;
  current.config.publicOrigin = "https://windrose.example.test";
  const service = await launch(current.config, { remoteTls: tls, proxySecret: "remote-fixture" });
  t.after(() => service.close());
  const active = (await readWorkspaceBinding(service.host)).headers;
  const destination = "/w/pc/api/tasks";
  const task = { projectId: "test", toolId: "one", instruction: "不能误派" };
  const oldRequest = await service.request(destination, task, "stale", { ...stale, origin: service.host });
  assert.equal(oldRequest.status, 409);
  assert.equal((await oldRequest.json()).errorCode, "TARGET_BINDING_CHANGED");
  assert.equal((await service.request("/w/pc/api/commands/old", undefined, undefined, stale)).status, 409);
  assert.equal((await service.request(destination, task, "missing-origin", active)).status, 403);
  assert.equal((await service.request(destination, task, "cross-site", { ...active, origin: service.host, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await service.request("/w/pc/api/not-allowed", undefined, undefined, active)).status, 404);
  const requestRemote = remoteRequests(remote.port, tls.cert);
  const headers = { "x-windrose-proxy-secret": "remote-fixture", ...active, origin: current.config.publicOrigin };
  assert.equal((await requestRemote(destination, task, "nested", headers)).status, 404);
  assert.equal((await requestRemote("/api/remote-workstations", undefined, undefined, headers)).status, 404);
  assert.equal((await requestRemote("/w/pc/", undefined, undefined, headers)).status, 404);
  assert.deepEqual(paths, []);
  assert.deepEqual(await (await service.request("/api/health")).json(), { status: "ready" });
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, active)).status, 200);
  assert.deepEqual(paths, ["/w/pc/api/bootstrap"]);
});

test("本机代理先限制截图并发，断线后可通过同一进程的原生入口上传", { timeout: 5_000 }, async t => {
  const firstPath = "/w/pc/api/projects/test/input-images?name=partial.png";
  let host: string;
  let forwarded = 0;
  const origin = await gatewayFixture(t, async (request, response) => {
    const bytes: Buffer[] = [];
    for await (const chunk of request) bytes.push(chunk);
    forwarded++;
    const result = await uploadScreenshot(host, Buffer.concat(bytes));
    gatewayJson(response, result.status, await result.json());
  });
  const { config } = await relayWorkspace(t, origin);
  const service = createApp(config);
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  service.addHook("preParsing", async (request, reply) => {
    if (request.url === firstPath) {
      reply.raw.once("close", disconnected.resolve);
      entered.resolve();
    }
  });
  host = await service.listen({ host: "127.0.0.1", port: 0 });
  const { headers: binding } = await readWorkspaceBinding(host);
  const headers = { ...binding, Origin: host, "Content-Type": "image/png", "Content-Length": screenshot.length };
  const first = httpRequest(host + firstPath, { method: "POST", headers });
  first.on("error", () => {});
  first.write(screenshot.subarray(0, 8));
  try {
    await entered.promise;
    const nextPath = "/w/pc/api/projects/test/input-images?name=next.png";
    const rejected = await new Promise<number | undefined>((resolve, reject) => {
      const next = httpRequest(host + nextPath, { method: "POST", headers, signal: AbortSignal.timeout(1000) }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      next.on("error", reject);
      next.flushHeaders();
    });
    assert.equal(rejected, 409);
    assert.equal(forwarded, 0);
    assert.equal((await uploadScreenshot(host)).status, 201);
    first.destroy();
    await disconnected.promise;
    const released = await fetch(host + nextPath, { method: "POST", headers, body: screenshot });
    assert.equal(released.status, 201);
    assert.equal((await released.json()).byteLength, screenshot.length);
    assert.equal(forwarded, 1);
  } finally {
    first.destroy();
    await service.close();
  }
});

test("远端工作台按原字节上传大截图，派单断线后按原目标和幂等键查回执", async t => {
  const metadata = Buffer.alloc(600 * 1024, 0x61);
  metadata.writeUInt32BE(metadata.length - 12, 0);
  metadata.write("tEXtComment\0", 4, "ascii");
  metadata.writeUInt32BE(crc32(metadata.subarray(4, -4)), metadata.length - 4);
  const picture = Buffer.concat([screenshot.subarray(0, -12), metadata, screenshot.subarray(-12)]);
  assert.ok(picture.length > 512 * 1024 && picture.length < inputImageByteLimit);
  let runs = 0;
  const target = await launch(await fixture(t), { execute: async (_tool, options) => {
    if (options.prompt === "等待远端停止") {
      options.onSession?.("remote-background");
      options.onReady?.();
      await delay(30_000, undefined, { signal: options.signal });
    }
    assert.ok(options.image);
    assert.deepEqual(Buffer.from(options.image.data), picture);
    if (runs === 1) assert.equal(options.resume?.sessionId, "relay-session");
    runs++;
    return { text: "远端结果", sessionId: "relay-session" };
  } });
  t.after(() => target.close());
  let writes = 0;
  const forwarded: string[] = [];
  const origin = await gatewayFixture(t, async (request, response) => {
    assert.ok(request.url?.startsWith("/w/pc/api/"));
    assert.match(request.headers.authorization ?? "", /^Basic /);
    assert.equal(request.headers["x-windrose-target-binding"], undefined);
    assert.equal(request.headers.cookie, undefined);
    const path = request.url!.slice("/w/pc".length);
    forwarded.push(path);
    const headers: Record<string, string> = {};
    let payload: Buffer | undefined;
    if (request.method === "POST") {
      assert.equal(request.headers.origin, origin);
      assert.equal(request.headers["x-windrose-instance"], "pc");
      headers.origin = target.host;
      headers["content-type"] = request.headers["content-type"]!;
      if (request.headers["idempotency-key"]) headers["idempotency-key"] = String(request.headers["idempotency-key"]);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      payload = Buffer.concat(chunks);
      if (path.startsWith("/api/projects/test/input-images")) assert.deepEqual(payload, picture);
    }
    const result = await fetch(target.host + path, { method: request.method, headers, body: payload });
    const output = Buffer.from(await result.arrayBuffer());
    if (path === "/api/tasks" && request.method === "POST" && ++writes === 1) {
      assert.equal(result.status, 201);
      response.destroy();
      return;
    }
    response.writeHead(result.status, { "content-type": result.headers.get("content-type")!, "set-cookie": "upstream=1" });
    response.end(output);
  });
  const expected = await relayWorkspace(t, origin);
  const local = await launch(expected.config);
  t.after(() => local.close());
  const { headers: binding } = await readWorkspaceBinding(local.host);
  const headers = { ...binding, origin: local.host, cookie: "local=1" };
  const uploadPath = "/w/pc/api/projects/test/input-images?name=%E6%88%AA%E5%9B%BE.png";
  const upload = (data: Buffer) => fetch(local.host + uploadPath, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: data });
  // The server rejects the declared length and closes before consuming the body.
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(local.host + uploadPath, {
      method: "POST", signal: AbortSignal.timeout(1000),
      headers: { ...headers, "Content-Type": "image/png", "Content-Length": inputImageByteLimit + 1 },
    }, response => {
      response.once("error", reject);
      response.once("end", () => resolve(response.statusCode));
      response.resume();
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(oversized, 413);
  assert.deepEqual(forwarded, []);
  const uploaded = await upload(picture);
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.headers.get("set-cookie"), null);
  const { imageId, byteLength } = await uploaded.json();
  assert.equal(byteLength, picture.length);
  const payload = { projectId: "test", toolId: "one", instruction: "带图派发", imageId };
  const path = "/w/pc/api/tasks";
  const lost = await local.request(path, payload, "original-key", headers);
  assert.equal(lost.status, 502);
  assert.equal((await lost.json()).errorCode, "ECS_UNREACHABLE");
  assert.equal(writes, 1);
  const receiptResult = await local.request("/w/pc/api/commands/original-key", undefined, undefined, binding);
  assert.equal(receiptResult.status, 200);
  const receipt = await receiptResult.json();
  const replay = await local.request(path, payload, "original-key", headers);
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), receipt);
  const completed = await readState(target, receipt.taskId, 0, "succeeded");
  assert.equal(completed.result.text, "远端结果");
  assert.equal(runs, 1);
  const nextUpload = await upload(picture);
  assert.equal(nextUpload.status, 201);
  const next = await local.request(`/w/pc/api/tasks/${receipt.taskId}/assignments`, {
    toolId: "one", instruction: "带图继续", resumeFromAssignmentId: receipt.assignmentId,
    imageId: (await nextUpload.json()).imageId,
  }, "resume-key", headers);
  assert.equal(next.status, 201);
  assert.equal((await readState(target, receipt.taskId, 1, "succeeded")).result.text, "远端结果");
  assert.equal(runs, 2);
  const background = await local.request(path, {
    projectId: "test", toolId: "one", instruction: "等待远端停止",
  }, "remote-background", headers);
  assert.equal(background.status, 201);
  const running = await background.json();
  await readState(target, running.taskId, 0, "running");
  const stopPath = `/api/assignments/${running.assignmentId}/stop`;
  const queuedResponse = await local.request(`/w/pc/api/tasks/${running.taskId}/assignments`, {
    toolId: "one", instruction: "远端纠偏", resumeFromAssignmentId: running.assignmentId,
  }, "remote-queue", headers);
  assert.equal(queuedResponse.status, 201);
  const { assignmentId: queuedId } = await queuedResponse.json();
  const appendPath = `/api/assignments/${queuedId}/append`;
  const elicitPath = `/api/assignments/${running.assignmentId}/elicitations/00000000-0000-4000-8000-000000000001`;
  const append = await local.request("/w/pc" + appendPath, { runningAssignmentId: running.assignmentId }, "remote-append", headers);
  assert.equal(append.status, 409);
  assert.equal((await append.json()).errorCode, "STEERING_UNSUPPORTED");
  assert.equal((await local.request("/w/pc" + elicitPath, { action: "cancel" }, "remote-elicit", headers)).status, 409);
  assert.ok(forwarded.includes(appendPath));
  assert.equal((await local.request(`/w/pc/api/assignments/${queuedId}/cancel`, {}, "cancel-queued", headers)).status, 200);
  assert.ok(forwarded.includes(elicitPath));
  const stopped = await local.request("/w/pc" + stopPath, {}, "remote-stop", headers);
  assert.equal(stopped.status, 202);
  assert.deepEqual(await stopped.json(), running);
  assert.ok(forwarded.includes(stopPath));
  assert.equal((await readState(target, running.taskId, 0, "interrupted")).error, "已手动停止执行");
  assert.deepEqual((await (await local.request("/api/bootstrap")).json()).tasks, []);
});

test("本机转发保留业务错误和限流提示，丢弃活动内容、认证挑战与重定向", async t => {
  let escaped = 0;
  const other = await gatewayFixture(t, (_request, response) => {
    escaped++;
    gatewayJson(response, 200, {});
  });
  const origin = await gatewayFixture(t, (request, response) => {
    switch (new URL(request.url!, "http://pointer.invalid").searchParams.get("case")) {
      case "redirect":
        response.writeHead(307, { Location: `${other}/collect` }).end();
        break;
      case "auth":
        response.writeHead(401, { "www-authenticate": "Basic realm=Windrose", "content-length": 4096 });
        response.flushHeaders();
        setImmediate(() => response.destroy());
        break;
      case "workstation-auth":
        gatewayJson(response, 401, { error: "请求需要通过已认证的入口" });
        break;
      case "missing-instance":
        response.writeHead(404, { "content-type": "text/plain" }).end("未找到 Windrose 实例");
        break;
      case "html":
        response.writeHead(503, { "content-type": "text/html", "set-cookie": "remote=1" }).end("<script>escape()</script>");
        break;
      default:
        gatewayJson(response, 429, { error: "请重试", errorCode: "WAIT" }, { "retry-after": "3" });
    }
  });
  const { config } = await relayWorkspace(t, origin);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const request = (mode: string) => local.request(`/w/pc/api/bootstrap?case=${mode}`, undefined, undefined, headers);
  const rejected = await request("redirect");
  assert.equal(rejected.status, 502);
  assert.equal(rejected.headers.get("location"), null);
  assert.equal(escaped, 0);
  const auth = await request("auth");
  assert.equal(auth.status, 401);
  assert.equal(auth.headers.get("www-authenticate"), null);
  assert.equal((await auth.json()).errorCode, "ECS_AUTH_REQUIRED");
  const workstationAuth = await request("workstation-auth");
  assert.equal(workstationAuth.status, 401);
  assert.equal(workstationAuth.headers.get("x-windrose-response-source"), "workstation");
  assert.deepEqual(await workstationAuth.json(), { error: "请求需要通过已认证的入口" });
  const missingInstance = await request("missing-instance");
  assert.equal(missingInstance.status, 404);
  assert.equal(missingInstance.headers.get("x-windrose-response-source"), null);
  assert.equal((await missingInstance.json()).errorCode, "ECS_UPSTREAM_NON_JSON");
  const inaccessible = await request("html");
  assert.equal(inaccessible.status, 503);
  assert.equal(inaccessible.headers.get("set-cookie"), null);
  assert.doesNotMatch(await inaccessible.text(), /<script>/);
  const limited = await request("limited");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "3");
  assert.deepEqual(await limited.json(), { error: "请重试", errorCode: "WAIT" });
});

test("连接向导的覆盖文件只接受私有文件、合法来源和代理密钥", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "remote.json");
  assert.equal(loadRemoteConfig(filename, true), undefined);
  assert.throws(() => loadRemoteConfig(filename), { code: "ENOENT" });
  const remote = { publicOrigin: "https://windrose.example.test", remotePort: 4318, proxySecret: "a".repeat(64) };
  await writeFile(filename, JSON.stringify({ ...remote, port: 1234 }), { mode: 0o600 });
  assert.deepEqual(loadRemoteConfig(filename), remote);
  await chmod(filename, 0o644);
  assert.throws(() => loadRemoteConfig(filename), /只允许该用户读取/);
  await chmod(filename, 0o600);
  await writeFile(filename, JSON.stringify({ ...remote, publicOrigin: "http://windrose.example.test" }));
  assert.throws(() => loadRemoteConfig(filename), /有效的 publicOrigin/);
  await writeFile(filename, JSON.stringify({ ...remote, proxySecret: "short-value" }));
  assert.throws(() => loadRemoteConfig(filename), /有效的 publicOrigin/);
});

test("TLS 证书必须明确允许服务端认证且只含固定名称", async t => {
  const config = await fixture(t);
  for (const edit of [
    (text: string) => text.replace("extendedKeyUsage = serverAuth\n", ""),
    (text: string) => text.replace(`DNS:${tlsTestName}`, `DNS:${tlsTestName},DNS:other.example.test`),
  ]) {
    const tls = await tlsFixture(config.projects[0].cwd, tlsTestName, false, edit);
    assert.throws(() => loadRemoteCertificate(tls.certPath), /远程 TLS 文件必须包含一张有效/);
  }
});

test("只有旧环境的代理密钥时，本机照常直接访问", async t => {
  const config = await fixture(t);
  const local = await launch(config, { proxySecret: "replace-with-shared-secret" });
  try {
    assert.deepEqual(await (await local.request("/api/health")).json(), { status: "ready" });
  } finally {
    await local.close();
  }
});

async function startWorkstationProcess(config: ServiceConfig, remoteEnv: NodeJS.ProcessEnv = {}) {
  const configPath = join(dirname(config.databasePath), "workstation.json");
  await writeFile(configPath, JSON.stringify({ ...config, tools: config.tools.map(tool => ({ acpVersion: 1, ...tool })) }));
  const env = { ...process.env, WINDROSE_CONFIG: configPath };
  delete env.WINDROSE_REMOTE_CONFIG;
  delete env.TESSERA_REMOTE_CONFIG;
  delete env.WINDROSE_PROXY_SECRET;
  delete env.WINDROSE_TLS_CERT;
  delete env.WINDROSE_TLS_KEY;
  Object.assign(env, remoteEnv);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
  const closed = once(child, "close");
  return {
    closed,
    diagnostic: () => diagnostic,
    started: once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5000) }),
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

test("重命名前的配置和数据仍可读取，旧派单可核对及续聊", async t => {
  const config = await fixture(t);
  const previousCwd = join(config.projects[0]!.cwd, "tessera");
  const cwd = join(config.projects[0]!.cwd, "windrose");
  await mkdir(previousCwd);
  const project = { id: "tessera", name: "Tessera", cwd: previousCwd };
  config.projects = [project];
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    import { join } from "node:path";
    let resumed;
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { resume: {} },
      } });
      if (method === "session/resume") {
        if (params.sessionId !== "prior-session" || params.cwd !== process.cwd() ||
            process.argv[1] !== join(process.cwd(), "entry")) process.exit(23);
        resumed = params.sessionId;
        reply({});
      }
      if (method === "session/prompt") {
        if (params.sessionId !== resumed) process.exit(24);
        send({ method: "session/update", params: { sessionId: resumed, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "新答复" },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const args = ["--input-type=module", "-e", fakeTool];
  config.tools = [{ ...tools[0]!, args: [...args, join(previousCwd, "entry")] }];
  const assignmentInput = { projectId: project.id, toolId: "one", instruction: "原派单" };
  const old = await launch(config, { execute: async () => ({ text: "旧答复", sessionId: "prior-session" }) });
  let accepted;
  try {
    const response = await old.request("/api/tasks", assignmentInput, "old-key");
    assert.equal(response.status, 201);
    accepted = await response.json();
    await readState(old, accepted.taskId, 0, "succeeded");
  } finally {
    await old.close();
  }

  await rename(previousCwd, cwd);
  config.projects = [{ ...project, cwd, previousCwd }];
  config.tools = [{ ...tools[0]!, args: [...args, join(cwd, "entry")],
    previousLaunchPaths: { [join(cwd, "entry")]: join(previousCwd, "entry") } }];
  const moved = await launch(config);
  try {
    assert.deepEqual(await (await moved.request("/api/commands/old-key")).json(), accepted);
    assert.deepEqual(await (await moved.request("/api/tasks", assignmentInput, "old-key")).json(), accepted);
    const preview = await moved.request(`/api/sessions/preview?projectId=${project.id}&toolId=one&sessionId=prior-session`);
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).preview.text, "旧答复");
    const resumed = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
      toolId: "one", instruction: "续聊", resumeFromAssignmentId: accepted.assignmentId,
    }, "resume-old");
    assert.equal(resumed.status, 201);
    const firstFollowup = await readState(moved, accepted.taskId, 1, "succeeded");
    assert.equal(firstFollowup.result.text, "新答复");
    const continued = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
      toolId: "one", instruction: "接着上一轮", resumeFromAssignmentId: firstFollowup.assignmentId,
    }, "resume-again");
    assert.equal(continued.status, 201);
    assert.equal((await readState(moved, accepted.taskId, 2, "succeeded")).result.text, "新答复");
  } finally {
    await moved.close();
  }

  config.projects = [{ id: "windrose", previousId: "tessera", name: "Windrose", cwd, previousCwd }];
  const renamed = await launch(config, { execute: async () => ({ text: "新答复" }) });
  try {
    assert.deepEqual(await (await renamed.request("/api/commands/old-key")).json(), accepted);
    assert.deepEqual(await (await renamed.request("/api/tasks", assignmentInput, "old-key")).json(), accepted);
    const newRequest = await renamed.request("/api/tasks", assignmentInput, "unsubmitted-old-key");
    assert.equal(newRequest.status, 201);
    const { taskId } = await newRequest.json();
    assert.equal((await (await renamed.request(`/api/tasks/${taskId}`)).json()).projectId, "windrose");
  } finally {
    await renamed.close();
  }
});

test("工具安装目录和覆盖文件改名后，项目 cwd 不变时仍可续聊", async t => {
  const config = await fixture(t);
  const location = config.projects[0]!.cwd;
  const oldCommand = join(location, "tessera/node_modules/runner");
  const newCommand = join(location, "windrose/node_modules/runner");
  const oldOverlay = join(location, "tessera/tessera-account.overlay.yml");
  const newOverlay = join(location, "windrose/windrose-account.overlay.yml");
  const projectCwd = join(location, "business");
  await mkdir(projectCwd);
  config.projects[0]!.cwd = projectCwd;
  await mkdir(dirname(oldCommand), { recursive: true });
  await symlink(process.execPath, oldCommand);
  const oldTool = { ...tools[0]!, command: oldCommand, args: ["--profile", "acp", "--patch", oldOverlay] };
  config.tools = [oldTool];
  const old = await launch(config, { execute: async () => ({ text: "旧答复", sessionId: "prior-session" }) });
  let accepted;
  try {
    const response = await old.request("/api/tasks", {
      projectId: config.projects[0]!.id, toolId: oldTool.id, instruction: "原派单",
    }, "before-rename");
    assert.equal(response.status, 201);
    accepted = await response.json();
    await readState(old, accepted.taskId, 0, "succeeded");
  } finally {
    await old.close();
  }
  await rename(join(location, "tessera"), join(location, "windrose"));

  const newTool = { ...oldTool, command: "./windrose/node_modules/runner", args: ["--profile", "acp", "--patch", newOverlay] };
  const previousLaunchPaths = { [newCommand]: oldCommand, [newOverlay]: oldOverlay };
  const filename = join(location, "windrose.local.json");
  await writeFile(filename, JSON.stringify({ ...config, port: 4317,
    tools: [{ ...newTool, previousLaunchPaths: { acp: oldOverlay } }],
  }));
  assert.throws(() => loadConfig(filename), /previousLaunchPaths/);
  await writeFile(filename, JSON.stringify({ ...config, port: 4317, tools: [{ ...newTool, previousLaunchPaths }] }));
  const current = loadConfig(filename);
  for (const tool of [{ ...current.tools[0]!, args: ["--profile", "other", "--patch", newOverlay] }, current.tools[0]!]) {
    const moved = await launch({ ...current, tools: [tool] }, { execute: async (launched, options) => {
      assert.equal(launched.command, newCommand);
      assert.deepEqual(launched.args, newTool.args);
      assert.equal(options.cwd, projectCwd);
      assert.equal(options.resume?.sessionId, "prior-session");
      return { text: "新答复", sessionId: "prior-session" };
    } });
    try {
      const response = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
        toolId: newTool.id, instruction: "继续", resumeFromAssignmentId: accepted.assignmentId,
      }, `resume-${tool.args[1]}`);
      if (tool.args[1] === "other") {
        assert.equal(response.status, 400);
      } else {
        assert.equal(response.status, 201);
        await readState(moved, accepted.taskId, 1, "succeeded");
      }
    } finally {
      await moved.close();
    }
  }
});

test("项目目录迁移后再拆分工具路径，且支持连续多次工具路径迁移而不丢历史会话", async t => {
  const config = await fixture(t);
  const location = config.projects[0]!.cwd;
  const cwd1 = join(location, "proj-old");
  const cwd2 = join(location, "proj-new");
  const cmd0 = join(location, "legacy/node_modules/.bin/codex-acp");
  const cmd1 = join(location, "root/node_modules/.bin/codex-acp");
  const cmd2 = join(location, "root/adapters/codex/node_modules/.bin/codex-acp");
  await mkdir(cwd1);
  for (const bin of [cmd0, cmd1, cmd2]) {
    await mkdir(dirname(bin), { recursive: true });
    await symlink(process.execPath, bin);
  }
  const project = { ...config.projects[0]!, cwd: cwd1 };
  const baseTool = { id: "codex", name: "Codex", command: cmd0, args: [] };

  // Step 1: session created at (cwd1, cmd0).
  config.projects = [project];
  config.tools = [baseTool];
  const step1 = await launch(config, { execute: async () => ({ text: "最旧答复", sessionId: "session-v0" }) });
  let firstTask;
  try {
    const response = await step1.request("/api/tasks", {
      projectId: project.id, toolId: "codex", instruction: "初始任务",
    }, "stack-v0");
    assert.equal(response.status, 201);
    firstTask = await response.json();
    await readState(step1, firstTask.taskId, 0, "succeeded");
  } finally {
    await step1.close();
  }

  // Step 2: move project cwd1 -> cwd2 and tool cmd0 -> cmd1, then create a second session at (cwd2, cmd1).
  await rename(cwd1, cwd2);
  config.projects = [{ ...project, cwd: cwd2, previousCwd: cwd1 }];
  config.tools = [{ ...baseTool, command: cmd1, previousLaunchPaths: { [cmd1]: cmd0 } }];
  const step2 = await launch(config, { execute: async () => ({ text: "中间答复", sessionId: "session-v1" }) });
  let secondTask;
  try {
    const response = await step2.request("/api/tasks", {
      projectId: project.id, toolId: "codex", instruction: "搬目录后任务",
    }, "stack-v1");
    assert.equal(response.status, 201);
    secondTask = await response.json();
    await readState(step2, secondTask.taskId, 0, "succeeded");
  } finally {
    await step2.close();
  }

  // Step 3: Phase 0A splits adapter to cmd2 with chained previousLaunchPaths snapshots.
  const filename = join(location, "windrose.stacked.json");
  await writeFile(filename, JSON.stringify({
    ...config,
    port: 4317,
    tools: [{ ...baseTool, command: cmd2, previousLaunchPaths: [] }],
  }));
  assert.throws(() => loadConfig(filename), /previousLaunchPaths/);
  await writeFile(filename, JSON.stringify({
    ...config,
    port: 4317,
    tools: [{ ...baseTool, command: cmd2, previousLaunchPaths: [{ [cmd2]: cmd1 }, { [cmd2]: cmd0 }] }],
  }));
  const loaded = loadConfig(filename);
  const step3 = await launch({ ...config, tools: loaded.tools }, {
    execute: async (_tool, options) => ({ text: `续聊-${options.resume?.sessionId}`, sessionId: options.resume?.sessionId }),
  });
  try {
    for (const [sessionId, expectedPreview, task] of [
      ["session-v0", "最旧答复", firstTask],
      ["session-v1", "中间答复", secondTask],
    ] as const) {
      const preview = await step3.request(`/api/sessions/preview?projectId=${project.id}&toolId=codex&sessionId=${sessionId}`);
      assert.equal(preview.status, 200);
      assert.equal((await preview.json()).preview.text, expectedPreview);
      const resumed = await step3.request(`/api/tasks/${task.taskId}/assignments`, {
        toolId: "codex", instruction: "升级后续聊", resumeFromAssignmentId: task.assignmentId,
      }, `resume-${sessionId}`);
      assert.equal(resumed.status, 201);
      const result = await readState(step3, task.taskId, 1, "succeeded");
      assert.equal(result.result.text, `续聊-${sessionId}`);
    }
  } finally {
    await step3.close();
  }
});

test("旧默认配置保留数据库路径，适用于从未迁移配置的工作机", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const local = await reservePort();
  const localPort = local.port;
  await local.close();
  config.port = localPort;
  config.databasePath = "./tessera.sqlite";
  await writeFile(join(directory, "tessera.local.json"), JSON.stringify(config));
  const env = { ...process.env };
  for (const key of ["WINDROSE_CONFIG", "TESSERA_CONFIG", "WINDROSE_REMOTE_CONFIG", "TESSERA_REMOTE_CONFIG"]) delete env[key];
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    cwd: directory, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  try {
    await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5_000) });
    const response = await requests(`http://127.0.0.1:${localPort}`)("/api/health");
    assert.equal(response.status, 200);
    const db = new DatabaseSync(join(directory, "tessera.sqlite"), { readOnly: true });
    try { assert.equal(Object.values(db.prepare("PRAGMA integrity_check").get()!)[0], "ok"); }
    finally { db.close(); }
  } finally {
    child.kill();
    await closed;
  }
});

test("重启后只有明确归属的 CLI 绑定可直接监听，无法核对网页绑定时本机继续启动", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const local = await reservePort();
  const remote = await reservePort();
  config.port = local.port;
  await local.close();
  await remote.close();
  const profile = { publicOrigin: "https://workstation.invalid", remotePort: remote.port, proxySecret: "a".repeat(64) };
  const state = join(config.projects[0].cwd, "var/remote");
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(join(state, "workstation.json"), JSON.stringify(profile), { mode: 0o600 });
  await writeFile(join(state, "workstation.crt"), tls.cert, { mode: 0o644 });
  await writeFile(join(state, "workstation.key"), tls.key, { mode: 0o600 });
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const enrollment = { host: "workstation.invalid", sshPort: 22, publicOrigin: profile.publicOrigin,
    relayUser: "windrose-ws-1234567890ab", relayPort: 14318, proxySecret: profile.proxySecret, hostKey };
  const readRemote = remoteRequests(remote.port, tls.cert);
  for (const phase of ["pending-tunnel", "pending-explicit-port", "pending-explicit-tls", "expired", "different", "corrupt",
    "corrupt-explicit-port", "cancelling-explicit-port", "revoked"]) {
    const candidate = phase === "different" ? { ...enrollment, publicOrigin: "https://other-workstation.invalid" } : enrollment;
    const pairingFile = join(state, "pairing.json");
    const cancelling = phase === "cancelling-explicit-port";
    const pairing = JSON.stringify({ id: "c".repeat(32), name: "测试",
      origin: candidate.publicOrigin, secret: "d".repeat(64), confirmation: "e".repeat(64), port: profile.remotePort,
      state: cancelling ? "cancelling" : phase.startsWith("pending") ? "pending-tunnel" : phase === "expired" ? "expired" : "ready",
      instanceId: cancelling ? undefined : "ws-1234567890ab", enrollment: cancelling ? undefined : candidate });
    await writeFile(pairingFile, phase.startsWith("corrupt") ? "{" : pairing, { mode: 0o600 });
    if (phase === "revoked") {
      await link(join(state, "pairing.json"), join(state, "old-pairing-alias"));
      const fingerprint = pairingFingerprint(profile);
      await writeFile(pairingRevocationFile({ dir: state, config: "", profile: "", binding: "" }, fingerprint),
        JSON.stringify({ id: "c".repeat(32), fingerprint, phase: "cancelled" }), { mode: 0o600 });
    }
    const service = await startWorkstationProcess(phase.endsWith("explicit-port") ? { ...config, remotePort: remote.port } : config,
      phase === "pending-explicit-tls" ? { WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath } : {});
    try {
      await service.started;
      const localRequest = requests(`http://127.0.0.1:${config.port}`);
      assert.equal((await localRequest("/api/health")).status, 200);
      const readHealth = () => readRemote("/api/health", undefined, undefined, { "x-windrose-proxy-secret": profile.proxySecret });
      if (phase === "expired" || phase === "different" || cancelling) assert.equal((await readHealth()).status, 200);
      else await assert.rejects(readHealth(), { code: "ECONNREFUSED" });
      if (cancelling) {
        const response = await localRequest("/api/remote-pairing");
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { state: "cancelling", origin: profile.publicOrigin, committed: false });
      }
      if (phase === "corrupt-explicit-port") {
        assert.equal((await localRequest("/api/remote-pairing")).status, 503);
        await writeFile(pairingFile, pairing, { mode: 0o600 });
        const restored = await localRequest("/api/remote-pairing");
        assert.equal(restored.status, 200);
        const { state, workstationUrl } = await restored.json();
        assert.equal(state, "ready");
        assert.equal(workstationUrl, profile.publicOrigin + "/w/ws-1234567890ab/");
        await assert.rejects(readHealth(), { code: "ECONNREFUSED" });
      }
    } finally {
      await service.close();
    }
  }
});

test("本机绑定状态首次读取失败后，GET 恢复并继续后台核对原申请", async t => {
  const config = await fixture(t);
  const base = config.projects[0].cwd;
  const dir = join(base, "var/remote");
  const paths = { dir, config: join(base, "config.json"), profile: join(dir, "workstation.json"),
    binding: join(dir, "connection.json") };
  const id = "a".repeat(32);
  const secret = "b".repeat(64);
  const origin = "https://workstation.invalid";
  const port = 4318;
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const enrollment = { host: "workstation.invalid", sshPort: 22, publicOrigin: origin,
    relayUser: "windrose-ws-1234567890ab", relayPort: 14318, proxySecret: "c".repeat(64), hostKey };
  const fingerprint = pairingFingerprint({ ...enrollment, remotePort: port });
  const marker = pairingRevocationFile(paths, fingerprint);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "pairing.json"), JSON.stringify({ id, name: "测试", origin, secret, port, confirmation: "d".repeat(64),
    state: "pending-tunnel", enrollment }), { mode: 0o600 });
  await writeFile(marker, "{", { mode: 0o600 });
  const replies: unknown[] = [];
  const service = await launch(config, {
    pairingPaths: paths,
    registerPairing(app, options) {
      registerRemotePairing(app, { ...options, transport: async (origin, operation, credential, payload) => {
        replies.push({ origin, operation, credential, payload });
        throw new Error("模拟 ECS 暂不可达");
      } });
    },
  });
  try {
    assert.equal((await service.request("/api/remote-pairing")).status, 503);
    assert.deepEqual(replies, []);
    await rm(marker);
    const restored = await service.request("/api/remote-pairing");
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).state, "pending-tunnel");
    for (let attempt = 0; replies.length === 0 && attempt < 50; attempt++) await delay(20);
    assert.deepEqual(replies, [{ origin, operation: "status", credential: secret, payload: { id } }]);
  } finally { await service.close(); }
});

test("工作机支持向导 TLS 文件及显式 TLS 环境变量", async t => {
  for (const source of ["向导文件", "旧环境指定文件", "手动环境变量"]) {
    await t.test(source, async t => {
      const config = await fixture(t);
      const local = await reservePort();
      const remote = await reservePort();
      await local.close();
      await remote.close();
      config.port = local.port;
      const tls = await tlsFixture(config.projects[0].cwd);
      const profile = { publicOrigin: "https://windrose.example.test", remotePort: remote.port, proxySecret: "a".repeat(64) };
      let env: NodeJS.ProcessEnv = {};
      if (source !== "手动环境变量") {
        const legacyOverride = source === "旧环境指定文件";
        const state = join(config.projects[0].cwd, legacyOverride ? "custom-remote" : "var/remote");
        const profilePath = join(state, "workstation.json");
        await mkdir(state, { recursive: true });
        await writeFile(profilePath, JSON.stringify(profile), { mode: 0o600 });
        await writeFile(join(state, "workstation.crt"), tls.cert, { mode: 0o644 });
        await writeFile(join(state, "workstation.key"), tls.key, { mode: 0o600 });
        if (legacyOverride) env.TESSERA_REMOTE_CONFIG = profilePath;
      } else {
        config.publicOrigin = profile.publicOrigin;
        config.remotePort = profile.remotePort;
        env = { WINDROSE_PROXY_SECRET: profile.proxySecret, WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath };
      }
      const service = await startWorkstationProcess(config, env);
      try {
        await service.started;
        const localResponse = await requests(`http://127.0.0.1:${config.port}`)("/api/health");
        assert.deepEqual(await localResponse.json(), { status: "ready" });
        const remoteResponse = await remoteRequests(remote.port, tls.cert)("/api/health", undefined, undefined, {
          "x-windrose-proxy-secret": profile.proxySecret,
        });
        assert.deepEqual(await remoteResponse.json(), { status: "ready" });
      } finally {
        await service.close();
      }
    });
  }
});

test("CLI 的远程配置不可用时本机仍可启动和派单", async t => {
  for (const scenario of ["覆盖文件损坏", "状态目录不是目录", "显式文件缺失", "手动来源无效", "手动密钥缺失", "证书缺失",
    "仅设置一个 TLS 路径", "私钥权限过宽", "证书和私钥不匹配", "证书主机名错误", "证书过期", "远程端口已占用"]) {
    await t.test(scenario, async t => {
      const config = await fixture(t);
      const tls = await tlsFixture(config.projects[0].cwd, scenario === "证书主机名错误" ? "wrong.example.test" : tlsTestName,
        scenario === "证书过期");
      const local = await reservePort();
      const remote = await reservePort();
      t.after(() => local.close().catch(() => {}));
      t.after(() => remote.close().catch(() => {}));
      config.port = local.port;
      config.remotePort = remote.port;
      config.publicOrigin = "https://windrose.example.test";
      config.tools = [{ ...tools[0], args: ["-e", ""] }];
      const remoteEnv: NodeJS.ProcessEnv = {
        WINDROSE_PROXY_SECRET: "a".repeat(64), WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath,
      };
      const state = join(dirname(config.databasePath), "var", "remote");
      if (scenario === "覆盖文件损坏") {
        await mkdir(state, { recursive: true });
        await writeFile(join(state, "workstation.json"), "{ invalid", { mode: 0o600 });
      } else if (scenario === "状态目录不是目录") {
        await writeFile(join(dirname(config.databasePath), "var"), "无目录");
        delete config.publicOrigin;
        delete config.remotePort;
        delete remoteEnv.WINDROSE_PROXY_SECRET;
        delete remoteEnv.WINDROSE_TLS_CERT;
        delete remoteEnv.WINDROSE_TLS_KEY;
      } else if (scenario === "显式文件缺失") {
        remoteEnv.WINDROSE_REMOTE_CONFIG = join(state, "missing.json");
      } else if (scenario === "手动来源无效") {
        config.publicOrigin = "invalid";
      } else if (scenario === "手动密钥缺失") {
        delete remoteEnv.WINDROSE_PROXY_SECRET;
      } else if (scenario === "证书缺失") {
        remoteEnv.WINDROSE_TLS_CERT = join(state, "missing.crt");
      } else if (scenario === "仅设置一个 TLS 路径") {
        delete remoteEnv.WINDROSE_TLS_KEY;
      } else if (scenario === "私钥权限过宽") {
        await chmod(tls.keyPath, 0o644);
      } else if (scenario === "证书和私钥不匹配") {
        remoteEnv.WINDROSE_TLS_KEY = (await tlsFixture(config.projects[0].cwd)).keyPath;
      } else if (scenario === "证书过期") {
        assert.throws(() => loadRemoteCertificate(tls.certPath), /远程 TLS 文件必须包含一张有效/);
      }
      await local.close();
      if (scenario !== "远程端口已占用") await remote.close();
      const service = await startWorkstationProcess(config, remoteEnv);
      try {
        const [line] = await Promise.race([
          service.started,
          service.closed.then(([code]) => { throw new Error(`工作机提前退出 (${code}) ${service.diagnostic()}`); }),
        ]);
        const origin = `http://127.0.0.1:${config.port}`;
        assert.equal(line, "Windrose " + origin);
        const request = requests(origin);
        assert.deepEqual(await (await request("/api/health")).json(), { status: "ready" });
        const receipt = await request("/api/tasks", {
          projectId: "test", toolId: "one", instruction: "继续本机派单",
        }, "local-after-remote-failure", { origin });
        assert.equal(receipt.status, 201, await receipt.text());
        if (scenario === "远程端口已占用") await remote.close();
        await assert.rejects(remoteRequests(remote.port, tls.cert)("/api/health", undefined, undefined, {
          "x-windrose-proxy-secret": "a".repeat(64),
        }), { code: "ECONNREFUSED" });
        await assert.rejects(requests(`http://127.0.0.1:${remote.port}`)("/api/health"));
      } finally {
        await service.close();
      }
      assert.match(service.diagnostic(), /远程入口已停用/);
      if (scenario === "远程端口已占用") assert.match(service.diagnostic(), /远程端口已占用/);
      assert.doesNotMatch(service.diagnostic(), /a{64}/);
    });
  }
});

test("同一数据库的第二个进程即使换端口也不能复原活动派发", async t => {
  const config = await fixture(t);
  let finish!: () => void;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await new Promise<void>(resolve => { finish = resolve; });
    return { text: "首个服务正常交付" };
  } });
  const first = await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "保持运行",
  }, "running");
  assert.equal(first.status, 201);
  const { taskId } = await first.json();
  const port = await reservePort();
  await port.close();
  const alias = join(dirname(config.databasePath), "alias.sqlite");
  await symlink(config.databasePath, alias);
  let second: Awaited<ReturnType<typeof startWorkstationProcess>> | undefined;
  try {
    await readState(service, taskId, 0, "running");
    second = await startWorkstationProcess({ ...config, port: port.port, databasePath: alias });
    const [code] = await Promise.race([
      second.closed,
      second.started.then(() => { throw new Error("第二个工作机错误启动"); }),
    ]);
    assert.equal(code, 1, second.diagnostic());
    assert.match(second.diagnostic(), /同一数据库已有 Windrose 实例/);
    await assert.rejects(requests(`http://127.0.0.1:${port.port}`)("/api/health"));
    await readState(service, taskId, 0, "running");
    finish();
    await readState(service, taskId, 0, "succeeded");
  } finally {
    finish?.();
    await second?.close();
    await service.close();
  }
});

test("结果写入遇到暂时锁库时仅重试持久化", async t => {
  const config = await fixture(t);
  const lock = new DatabaseSync(config.databasePath);
  let calls = 0;
  const service = await launch(config, { execute: async () => {
    calls++;
    lock.exec("BEGIN IMMEDIATE");
    setTimeout(() => lock.exec("ROLLBACK"), 160);
    return { text: "锁释放后交付" };
  } });
  try {
    const receipt = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "锁库验证",
    }, "locked")).json();
    assert.equal((await readState(service, receipt.taskId, 0, "succeeded")).result.text, "锁释放后交付");
    assert.equal(calls, 1);
    assert.equal(lock.prepare("SELECT COUNT(*) AS count FROM results").get()?.count, 1);
  } finally {
    await service.close();
    lock.close();
  }
});
