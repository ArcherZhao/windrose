import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { command, pairingFingerprint, pairingRevocationFile, readPairingRevocation, run, type Paths } from "./remote-runtime.ts";
import { createRemotePairing, PairingApplicationMissing, pinnedPairingLookup, publicPairingAddresses,
  type PairingRequest, type RemotePairingOptions } from "./remote-pairing.ts";
import { isRemotePrivateFile } from "../src/server/remote-private-files.ts";

async function until<T>(read: () => Promise<T>, predicate: (value: T) => boolean) {
  for (let i = 0; i < 250; i++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(35);
  }
  throw new Error("等待绑定状态超时");
}

async function fixture(t: TestContext, transport: PairingRequest) {
  const base = await mkdtemp(join(tmpdir(), "windrose-pair-"));
  const dir = join(base, "var", "remote");
  const paths: Paths = { dir, config: join(base, "config.json"), profile: join(dir, "workstation.json"),
    binding: join(dir, "connection.json") };
  await writeFile(paths.config, JSON.stringify({ port: 4317 }));
  const options: RemotePairingOptions = { paths, transport, activate: async () => { throw new Error("禁止启动测试隧道"); },
    deactivate: async () => {} };
  const instances: ReturnType<typeof createRemotePairing>[] = [];
  t.after(async () => {
    await Promise.all(instances.map(pairing => pairing.close()));
    await rm(base, { recursive: true, force: true });
  });
  function reopen(overrides: Partial<RemotePairingOptions> = {}) {
    const pairing = createRemotePairing({ ...options, ...overrides });
    instances.push(pairing);
    return pairing;
  }
  return { pairing: reopen(), options, paths, reopen };
}

test("签署申请与恢复复用凭据，浏览器只收到经批准的确认入口", async t => {
  const inputs: { operation: string; credential: string; payload: Record<string, string> }[] = [];
  let materials: Record<string, string>;
  const transport: PairingRequest = async (_origin, operation, credential, payload) => {
    inputs.push({ operation, credential, payload });
    if (operation === "start") {
      materials = payload;
      return { challenge: "a".repeat(64) };
    }
    if (operation === "prove") return { state: "pending-approval" };
    return { state: "pending-approval" };
  };
  const { pairing, reopen, paths } = await fixture(t, transport);
  assert.deepEqual(await pairing.get(), { state: "idle", origin: undefined });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  const status = await until(pairing.get, value => value.state === "pending-approval");
  assert.match(status.confirmationUrl!, /^https:\/\/bind\.ecs\.example\.com\/pairing#[\da-f]{32}\.[\da-f]{64}$/);
  const confirmation = status.confirmationUrl!.split(".").at(-1)!;
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  assert.equal(digest(confirmation), materials!.confirmationHash);
  assert.equal(status.code, digest(confirmation).slice(0, 8));
  const saved = join(paths.dir, "pairing.json");
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  const proof = inputs.find(entry => entry.operation === "prove")!;
  const message = ["windrose-pairing-v1", "https://ecs.example.com", materials!.id, "a".repeat(64),
    digest("Mac"), digest(materials!.publicKey), digest(materials!.certificate), digest(confirmation), ""].join("\n");
  const signers = join(paths.dir, "test-signers");
  const signature = join(paths.dir, "test-signature");
  await writeFile(signers, "workstation " + materials!.publicKey + "\n");
  await writeFile(signature, proof.payload.signature);
  const verification = await command("ssh-keygen", ["-Y", "verify", "-n", "windrose-pairing-v1", "-I", "workstation",
    "-s", signature, "-f", signers], { input: message });
  assert.equal(verification.ok, true, verification.stderr);
  assert.ok(!JSON.stringify(status).includes(proof.credential));
  await pairing.close();

  const resumed = reopen();
  resumed.open();
  await until(async () => inputs, entries => entries.some(entry => entry.operation === "status"));
  assert.equal(inputs.find(entry => entry.operation === "status")?.credential, proof.credential);
  assert.equal(inputs.filter(entry => entry.operation === "start").length, 1);
  assert.equal(JSON.parse(await readFile(saved, "utf8")).state, "pending-approval");
});

test("仅恢复模式暂停未导入申请，继续已有取消并拒绝重新绑定", async t => {
  const calls: { operation: string; credential: string }[] = [];
  const { paths, reopen } = await fixture(t, async (_origin, operation, credential) => {
    calls.push({ operation, credential });
    return { state: "absent" };
  });
  const filename = join(paths.dir, "pairing.json");
  const application = { id: "a".repeat(32), name: "Mac", origin: "https://ecs.example.com", secret: "b".repeat(64),
    confirmation: "c".repeat(64), port: 4318 };
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  await writeFile(filename, JSON.stringify({ ...application, state: "pending-approval" }), { mode: 0o600 });
  const paused = reopen({ recoveryOnly: true });
  paused.open();
  assert.equal((await paused.get()).state, "unavailable");
  await delay(20);
  assert.deepEqual(calls, []);
  await paused.close();

  await writeFile(filename, JSON.stringify({ ...application, state: "cancelling" }), { mode: 0o600 });
  const cancelling = reopen({ recoveryOnly: true });
  cancelling.open();
  await until(async () => JSON.parse(await readFile(filename, "utf8")).state, phase => phase === "cancelled");
  assert.deepEqual(calls, [{ operation: "cancel", credential: application.secret }]);
  assert.equal((await cancelling.get()).state, "unavailable");
  await assert.rejects(cancelling.start(application), /当前工作机已有远程配置或无法绑定/);
  assert.equal(JSON.parse(await readFile(filename, "utf8")).id, application.id);
});

test("申请响应丢失后续得过期终态，可以重新发起绑定", async t => {
  const calls: string[] = [];
  const transport: PairingRequest = async (_origin, operation, _credential, payload) => {
    assert.equal(operation, "start");
    calls.push(payload.id);
    if (calls.length === 1) throw new Error("首次响应丢失");
    return { state: "expired" };
  };
  const { pairing, reopen } = await fixture(t, transport);
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, status => status.retrying === true);
  await pairing.close();
  const resumed = reopen();
  resumed.open();
  await until(resumed.get, status => status.state === "expired");
  assert.equal(calls[0], calls[1]);
  assert.equal((await resumed.start({ origin: "ecs.example.com", name: "Mac" })).state, "starting");
  await until(resumed.get, status => status.state === "expired");
  assert.notEqual(calls[2], calls[1]);
});

test("ECS 找不到未导入申请时只允许一次重发并保留密钥", async t => {
  const calls: string[] = [];
  const transport: PairingRequest = async (_origin, operation, _credential, payload) => {
    if (operation === "start") {
      calls.push(payload.id);
      if (calls.length === 1) throw new PairingApplicationMissing();
      return { challenge: "a".repeat(64) };
    }
    return { state: "pending-approval" };
  };
  const { pairing, paths } = await fixture(t, transport);
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  const missingStatus = await until(pairing.get, status => status.canRestart === true);
  assert.deepEqual(missingStatus, { state: "starting", origin: "https://ecs.example.com", canRestart: true, canAbandon: true });
  const privateKey = join(paths.dir, "tunnel_key");
  const originalKey = await readFile(privateKey, "utf8");
  const [first, second] = await Promise.allSettled([pairing.restart(), pairing.restart()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  await until(pairing.get, status => status.state === "pending-approval");
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1]);
  assert.equal(await readFile(privateKey, "utf8"), originalKey);
  for (const file of [paths.binding, paths.profile]) await assert.rejects(stat(file), { code: "ENOENT" });
});

test("临时错误保留已导入配置，确认取消后能续办部分文件的撤回", async t => {
  const binding = {
    host: "ecs.example.com", publicOrigin: "https://ecs.example.com", sshPort: 22,
    relayUser: "windrose-ws-123456abcdef", relayPort: 14409, proxySecret: "b".repeat(64),
    hostKey: "",
  };
  let phase = "pending-tunnel";
  let activated = false;
  const transport: PairingRequest = async (_origin, operation, _, payload) => {
    if (operation === "start") {
      binding.hostKey = payload.publicKey;
      return { challenge: "a".repeat(64) };
    }
    if (operation === "prove") return { state: "pending-approval" };
    if (phase === "missing") throw new PairingApplicationMissing();
    return { state: phase, binding };
  };
  const { options, reopen, paths } = await fixture(t, transport);
  let pairing = reopen({
    activate: async () => { activated = true; throw new Error("模拟本机监听暂未就绪"); },
  });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(async () => activated, Boolean);
  await pairing.close();
  assert.match(await readFile(paths.profile, "utf8"), /"remotePort":\d+/);
  await rm(paths.binding);
  phase = "missing";

  pairing = reopen();
  pairing.open();
  const pending = await until(pairing.get, status => status.retrying === true);
  assert.equal(pending.canRestart, undefined);
  await assert.rejects(pairing.restart(), /无法重新发起/);
  await pairing.close();
  assert.match(await readFile(paths.profile, "utf8"), /"proxySecret"/);
  phase = "cancelled";

  const alias = join(paths.dir, "..", "profile-alias");
  const statePath = join(paths.dir, "pairing.json");
  const stateAlias = join(paths.dir, "..", "pairing-alias");
  await link(paths.profile, alias);
  await link(statePath, stateAlias);
  const profile = JSON.parse(await readFile(paths.profile, "utf8"));
  const fingerprint = pairingFingerprint(profile);
  const markerPath = pairingRevocationFile(paths, fingerprint);
  let stopped = false;
  pairing = reopen({
    transport: async (...args) => {
      // 阻止写入标记，但要先让恢复流程完成磁盘读取。
      await mkdir(markerPath);
      return options.transport(...args);
    },
    deactivate: async () => { stopped = true; },
  });
  pairing.open();
  await until(pairing.get, status => status.state === "withdrawn");
  const repeated = await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  assert.equal(repeated.state, "withdrawn");
  assert.equal(repeated.workstationUrl, undefined);
  await until(async () => stopped, Boolean);
  assert.equal((await stat(markerPath)).isDirectory(), true);
  assert.deepEqual(JSON.parse(await readFile(paths.profile, "utf8")), profile);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).state, "pending-tunnel");
  await rm(markerPath, { recursive: true });
  const marker = await until(() => readPairingRevocation(paths, fingerprint), Boolean);
  assert.equal(marker?.phase, "cancelled");
  assert.equal(await isRemotePrivateFile(alias, paths.dir, []), true);
  assert.equal(await isRemotePrivateFile(stateAlias, paths.dir, []), true);
  // Restore the partially removed connection file so the standalone tunnel can check the marker.
  const { hostKey: _hostKey, proxySecret: _secret, ...connection } = binding;
  await writeFile(paths.binding, JSON.stringify(connection), { mode: 0o600 });
  await assert.rejects(run(paths), /已撤销/);
  await pairing.close();
  await rm(alias);
  await rm(stateAlias);

  pairing = reopen({ transport: async (...args) => {
    if (args[1] === "status") throw new Error("离线重启不应核对已经确认的终态");
    return options.transport(...args);
  } });
  pairing.open();
  await until(pairing.get, status => status.state === "cancelled");
  for (const file of [paths.profile, paths.binding, join(paths.dir, "known_hosts")]) {
    await assert.rejects(stat(file), { code: "ENOENT" });
  }
  const formerKey = await readFile(join(paths.dir, "tunnel_key"));
  phase = "pending-approval";
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, status => status.state === "pending-approval");
  assert.notDeepEqual(await readFile(join(paths.dir, "tunnel_key")), formerKey);
});

test("未导入申请可取消在途请求并更正 ECS 入口", async t => {
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  const transport: PairingRequest = async (origin, operation, _, _payload, signal) => {
    if (origin === "https://invalid.example.com") {
      started.resolve();
      await delay(60_000, undefined, { signal }).catch(error => {
        cancelled = signal.aborted;
        throw error;
      });
    }
    return operation === "start" ? { challenge: "a".repeat(64) } : { state: "pending-approval" };
  };
  const { pairing, paths } = await fixture(t, transport);
  await pairing.start({ origin: "invalid.example.com", name: "Mac" });
  await started.promise;
  const originalKey = await readFile(join(paths.dir, "tunnel_key"));
  assert.equal((await pairing.get()).canAbandon, true);
  assert.equal((await pairing.abandon()).state, "idle");
  assert.equal(cancelled, true);
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  const status = await until(pairing.get, value => value.state === "pending-approval");
  assert.match(status.confirmationUrl!, /^https:\/\/bind\.ecs\.example\.com\//);
  assert.deepEqual(await readFile(join(paths.dir, "tunnel_key")), originalKey);
});

test("已导入的本机端口被抢占后，用原申请凭据取消并在确认终态后清理", async t => {
  const binding = {
    host: "ecs.example.com", publicOrigin: "https://ecs.example.com", sshPort: 22,
    relayUser: "windrose-ws-123456abcdef", relayPort: 14409, proxySecret: "b".repeat(64), hostKey: "",
  };
  const owner = createServer();
  let original: { id: string; credential: string } | undefined;
  let phase = "pending-tunnel";
  let cancelCalls = 0;
  const cancellation = Promise.withResolvers<void>();
  t.after(() => { owner.close(); });
  const { reopen, paths } = await fixture(t, async (_origin, operation, credential, payload, signal) => {
    if (operation === "start") {
      original = { id: payload.id, credential };
      binding.hostKey = payload.publicKey;
      return { challenge: "a".repeat(64) };
    }
    if (operation === "prove") return { state: "pending-approval" };
    if (operation === "cancel") {
      assert.deepEqual({ id: payload.id, credential }, original);
      if (++cancelCalls === 1) {
        cancellation.resolve();
        await delay(60_000, undefined, { signal });
      }
      return { state: "ready", instanceId: "ws-123456abcdef" };
    }
    return { state: phase, binding };
  });
  let occupiedPort = 0;
  let pairing = reopen({ activate: async ({ port }) => {
    assert.equal(JSON.parse(await readFile(paths.profile, "utf8")).remotePort, port);
    occupiedPort = port;
    await once(owner.listen(port, "127.0.0.1"), "listening");
    const listener = createServer().listen(port, "127.0.0.1");
    try { await once(listener, "listening"); }
    finally { listener.close(); }
  } });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  const conflict = await until(pairing.get, state => state.portConflict === true);
  assert.equal(conflict.state, "pending-tunnel");
  assert.equal(conflict.canAbandon, true);
  assert.equal((await pairing.abandon()).state, "cancelling");
  await cancellation.promise;
  await pairing.close();
  await stat(paths.profile);

  pairing = reopen();
  pairing.open();
  await until(pairing.get, state => state.state === "cancelling" && state.committed === true);
  await stat(paths.profile);
  await pairing.close();

  phase = "cancelled";
  pairing = reopen();
  pairing.open();
  await until(pairing.get, state => state.state === "cancelled");
  await assert.rejects(stat(paths.profile), { code: "ENOENT" });
  assert.equal(owner.listening, true);
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  const next = JSON.parse(await readFile(join(paths.dir, "pairing.json"), "utf8"));
  assert.notEqual(next.port, occupiedPort);
});

test("已展示的申请先持久化取消意图，重启后用原领取凭据核对", async t => {
  let phase = "offline";
  const cancels: Array<{ id: string; credential: string }> = [];
  const { pairing, reopen, paths } = await fixture(t, async (_origin, operation, credential, payload) => {
    if (operation === "start") return { challenge: "a".repeat(64) };
    if (operation === "prove") return { state: "pending-approval" };
    if (operation === "status") return { state: "pending-approval" };
    cancels.push({ id: payload.id, credential });
    if (phase === "offline") throw new PairingApplicationMissing();
    return { state: phase };
  });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, status => status.state === "pending-approval");
  assert.equal((await pairing.abandon()).state, "cancelling");
  await until(async () => cancels.length, count => count === 1);
  await pairing.close();
  const saved = JSON.parse(await readFile(join(paths.dir, "pairing.json"), "utf8"));
  assert.equal(saved.state, "cancelling");
  assert.deepEqual(cancels[0], { id: saved.id, credential: saved.secret });
  phase = "absent";
  const restarted = reopen();
  restarted.open();
  await until(restarted.get, status => status.state === "cancelled");
  assert.deepEqual(cancels[1], cancels[0]);
});

test("取消碰到已发布成员时保留原申请，直到 ECS 确认正式撤销", async t => {
  let status = "pending-approval";
  const instanceId = "ws-123456abcdef";
  const { pairing, reopen, paths } = await fixture(t, async (_origin, operation) => {
    if (operation === "start") return { challenge: "a".repeat(64) };
    if (operation === "prove") return { state: "pending-approval" };
    if (operation === "cancel") return { state: "ready", instanceId };
    return { state: status, instanceId };
  });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, value => value.state === "pending-approval");
  await pairing.abandon();
  await until(pairing.get, value => value.committed === true);
  await pairing.close();
  const saved = JSON.parse(await readFile(join(paths.dir, "pairing.json"), "utf8"));
  assert.equal(saved.instanceId, instanceId);
  assert.equal(saved.state, "cancelling");
  status = "cancelled";
  const restarted = reopen();
  restarted.open();
  await until(restarted.get, value => value.state === "cancelled");
});

test("地址筛选保留两种公网地址，连接阶段回退只发出一次 POST", async t => {
  const publicV4 = { address: "8.8.8.8", family: 4 };
  const publicV6 = { address: "2606:4700:4700::1111", family: 6 };
  assert.deepEqual(publicPairingAddresses([
    { address: "127.0.0.1", family: 4 }, publicV6, { address: "fd00::1", family: 6 }, publicV4,
  ]), [publicV6, publicV4]);
  let received = 0;
  const server = createServer((incoming, reply) => {
    assert.equal(incoming.method, "POST");
    assert.match(incoming.headers.host!, /^bind\.example\.test:/);
    received++;
    reply.end("ok");
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => {
    const outgoing = request({ hostname: "bind.example.test", port: address.port, method: "POST", agent: false,
      autoSelectFamily: true, lookup: pinnedPairingLookup([{ address: "::1", family: 6 }, { address: "127.0.0.1", family: 4 }]),
      signal: AbortSignal.timeout(3000) }, response => {
      response.resume();
      response.on("end", resolve);
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
  assert.equal(received, 1);
});

test("绑定状态写入拒绝现有硬链接，别名持续受私有文件检查保护", async t => {
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const { pairing, paths } = await fixture(t, async (_origin, operation) => {
    if (operation === "start") {
      started.resolve();
      await proceed.promise;
      return { challenge: "a".repeat(64) };
    }
    return { state: "pending-approval" };
  });
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await started.promise;
  const original = join(paths.dir, "pairing.json");
  const alias = join(paths.dir, "..", "public-alias");
  await link(original, alias);
  proceed.resolve();
  await until(pairing.get, value => value.retrying === true);
  assert.equal(JSON.parse(await readFile(alias, "utf8")).state, "starting");
  assert.equal(await isRemotePrivateFile(alias, paths.dir, []), true);
  await assert.rejects(pairing.abandon(), /硬链接/);
});

test("已发布申请恢复时保留断线配置，认证撤销后重新申请使用新身份", async t => {
  const binding = {
    host: "ecs.example.com", publicOrigin: "https://ecs.example.com", sshPort: 22,
    relayUser: "windrose-ws-123456abcdef", relayPort: 14409, proxySecret: "b".repeat(64), hostKey: "",
  };
  let phase = "pending-tunnel";
  const materials: { publicKey: string; certificate: string }[] = [];
  const { reopen, paths } = await fixture(t, async (_origin, operation, _, payload) => {
    if (operation === "start") {
      materials.push({ publicKey: payload.publicKey, certificate: payload.certificate });
      binding.hostKey = payload.publicKey;
      return { challenge: "a".repeat(64) };
    }
    if (operation === "prove") return { state: "pending-approval" };
    if (phase === "offline") throw new Error("ECS 不在线");
    return { state: phase, binding, instanceId: "ws-123456abcdef" };
  });
  let pairing = reopen();
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, value => value.state === "pending-tunnel");
  await pairing.close();
  const filename = join(paths.dir, "pairing.json");
  const saved = JSON.parse(await readFile(filename, "utf8"));
  await writeFile(filename, JSON.stringify({ ...saved, state: "ready", instanceId: "ws-123456abcdef" }));
  phase = "offline";
  let recoveryAttempts = 0;
  pairing = reopen({ activate: async () => { recoveryAttempts++; throw new Error("不应在离线时恢复监听"); } });
  pairing.open();
  await until(pairing.get, value => value.connection === "unverified");
  assert.equal(recoveryAttempts, 0);
  await assert.rejects(pairing.abandon(), /无法撤回/);
  await stat(paths.profile);
  await pairing.close();

  phase = "cancelled";
  pairing = reopen();
  pairing.open();
  await until(pairing.get, value => value.state === "cancelled");
  await assert.rejects(stat(paths.profile), { code: "ENOENT" });
  const oldKey = await readFile(join(paths.dir, "tunnel_key"));
  await pairing.start({ origin: "ecs.example.com", name: "Mac" });
  await until(pairing.get, value => value.state === "pending-approval");
  assert.notEqual(materials[0].publicKey, materials[1].publicKey);
  assert.notEqual(materials[0].certificate, materials[1].certificate);
  assert.deepEqual(await readFile(join(paths.dir, "retired-" + saved.id, "tunnel_key")), oldKey);
});
