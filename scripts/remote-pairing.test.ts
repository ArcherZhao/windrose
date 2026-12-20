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

const inviteId = "1".repeat(32);
const inviteSecret = "2".repeat(64);
function invitation(host = "ecs.example.com", id = inviteId) {
  return { invite: `windrose-invite-v1 https://${host} ${id}.${inviteSecret}`, name: "Mac" };
}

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

test("邀请码签名绑定设备身份与路由令牌摘要，确认兑换后清理邀请码", async t => {
  const inputs: { operation: string; credential: string; payload: Record<string, string> }[] = [];
  let materials: Record<string, string>;
  const transport: PairingRequest = async (_origin, operation, credential, payload) => {
    inputs.push({ operation, credential, payload });
    if (operation === "start") {
      materials = payload;
      return { challenge: "a".repeat(64) };
    }
    if (operation === "prove") return { state: "pending-tunnel" };
    return { state: "pending-tunnel" };
  };
  const { pairing, reopen, paths } = await fixture(t, transport);
  assert.equal((await pairing.get()).state, "idle");
  assert.ok((await pairing.get()).name);
  await pairing.start(invitation());
  const status = await until(pairing.get, value => value.state === "authorized");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  const saved = join(paths.dir, "pairing.json");
  const application = JSON.parse(await readFile(saved, "utf8"));
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  assert.equal(application.invite, undefined);
  assert.equal(materials!.inviteId, inviteId);
  assert.equal(materials!.inviteSecret, inviteSecret);
  assert.equal(materials!.accessHash, digest(application.accessToken));
  const proof = inputs.find(entry => entry.operation === "prove")!;
  const message = ["windrose-pairing-v2", "https://ecs.example.com", materials!.id, "a".repeat(64),
    digest("Mac"), digest(materials!.publicKey), digest(materials!.certificate), inviteId, materials!.accessHash, ""].join("\n");
  const signers = join(paths.dir, "test-signers");
  const signature = join(paths.dir, "test-signature");
  await writeFile(signers, "workstation " + materials!.publicKey + "\n");
  await writeFile(signature, proof.payload.signature);
  const verification = await command("ssh-keygen", ["-Y", "verify", "-n", "windrose-pairing-v2", "-I", "workstation",
    "-s", signature, "-f", signers], { input: message });
  assert.equal(verification.ok, true, verification.stderr);
  for (const secret of [proof.credential, inviteSecret, application.accessToken]) {
    assert.ok(!JSON.stringify(status).includes(secret));
  }
  await pairing.close();

  const resumed = reopen();
  resumed.open();
  await until(async () => inputs, entries => entries.some(entry => entry.operation === "status"));
  assert.equal(inputs.find(entry => entry.operation === "status")?.credential, proof.credential);
  assert.equal(inputs.filter(entry => entry.operation === "start").length, 1);
  assert.equal(JSON.parse(await readFile(saved, "utf8")).state, "authorized");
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
  await until(cancelling.get, status => status.state === "unavailable");
  assert.deepEqual(calls, [{ operation: "cancel", credential: application.secret }]);
  await assert.rejects(cancelling.start(application), /当前工作机已有远程配置或无法绑定/);
  const saved = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(saved.id, application.id);
  assert.equal(saved.state, "cancelled");
});

test("已登记的邀请工作机冷启动时，本机端口冲突不妨碍读取远端工作机目录", async t => {
  const owner = createServer().listen(0, "127.0.0.1");
  await once(owner, "listening");
  t.after(() => new Promise<void>(resolve => owner.close(() => resolve())));
  const address = owner.address();
  assert.ok(address && typeof address === "object");
  const origin = "https://ecs.example.com";
  const instanceId = "ws-123456abcdef";
  const id = "a".repeat(32);
  const secret = "b".repeat(64);
  const accessToken = "c".repeat(64);
  const binding = {
    host: "ecs.example.com", publicOrigin: origin, sshPort: 22, relayUser: "windrose-" + instanceId,
    relayPort: 14409, proxySecret: "d".repeat(64),
    hostKey: "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32)]).toString("base64"),
  };
  const { paths, reopen } = await fixture(t, async (target, operation, credential, payload) => {
    assert.deepEqual({ target, operation, credential, payload }, { target: origin, operation: "status", credential: secret, payload: { id } });
    return { state: "ready", instanceId };
  });
  const filename = join(paths.dir, "pairing.json");
  await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const saved = { id, name: "Mac", origin, secret, accessToken, port: address.port, enrollment: binding };
  for (const phase of ["pending-tunnel", "ready"]) {
    await writeFile(filename, JSON.stringify({ ...saved, state: phase, ...(phase === "ready" ? { instanceId } : {}) }), { mode: 0o600 });
    let inboundError: string | undefined;
    let directoryChecks = 0;
    const pairing = reopen({
      activate: async ({ port }) => {
        const listener = createServer().listen(port, "127.0.0.1");
        try { await once(listener, "listening"); }
        catch (error) {
          inboundError = (error as NodeJS.ErrnoException).code;
          throw error;
        } finally { listener.close(); }
      },
      checkDirectory: async (target, token, instance) => {
        assert.deepEqual({ target, token, instance }, { target: origin, token: accessToken, instance: instanceId });
        directoryChecks++;
        return true;
      },
    });
    pairing.open();
    const status = await until(pairing.get, value => value.portConflict === true || value.connection === "unverified");
    assert.equal(inboundError, "EADDRINUSE");
    assert.equal(status.state, "ready");
    assert.equal(status.directoryReady, true);
    assert.equal(status.workstationUrl, undefined);
    assert.equal(directoryChecks, 1);
    assert.deepEqual(pairing.deviceConnection(), { origin, token: accessToken });
    assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), { ...saved, state: "ready", instanceId });
    await pairing.close();
  }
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
  await pairing.start(invitation());
  await until(pairing.get, status => status.retrying === true);
  await pairing.close();
  const resumed = reopen();
  resumed.open();
  await until(resumed.get, status => status.state === "expired");
  assert.equal(calls[0], calls[1]);
  assert.equal((await resumed.start(invitation())).state, "starting");
  await until(resumed.get, status => status.state === "expired");
  assert.notEqual(calls[2], calls[1]);
});

test("兑换响应丢失后重启，沿用同一份邀请和设备证明材料", async t => {
  const starts: { id: string; secret: string; hash: string; credential: string }[] = [];
  let proofs = 0;
  const { pairing, reopen, paths } = await fixture(t, async (_origin, action, credential, payload) => {
    if (action === "start") {
      starts.push({ id: payload.id, secret: payload.inviteSecret, hash: payload.accessHash, credential });
      return { challenge: "a".repeat(64) };
    }
    if (action === "prove" && ++proofs === 1) throw new Error("兑换回执丢失");
    return { state: "pending-tunnel" };
  });
  await pairing.start(invitation());
  await until(pairing.get, status => status.retrying === true);
  const filename = join(paths.dir, "pairing.json");
  assert.equal(JSON.parse(await readFile(filename, "utf8")).invite.secret, inviteSecret);
  await pairing.close();

  const restarted = reopen();
  restarted.open();
  await until(restarted.get, status => status.state === "authorized");
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1], starts[0]);
  assert.equal(JSON.parse(await readFile(filename, "utf8")).invite, undefined);
});

test("ECS 找不到尚未提交证明的申请时可在本机清理，再接受新邀请", async t => {
  const calls: string[] = [];
  const transport: PairingRequest = async (_origin, operation, _credential, payload) => {
    if (operation === "start") {
      calls.push(payload.id);
      if (calls.length === 1) throw new PairingApplicationMissing();
      return { challenge: "a".repeat(64) };
    }
    assert.notEqual(operation, "cancel");
    return { state: "pending-tunnel" };
  };
  const { pairing, paths } = await fixture(t, transport);
  await pairing.start(invitation());
  const missingStatus = await until(pairing.get, status => status.canRestart === true);
  assert.deepEqual(missingStatus, { state: "starting", origin: "https://ecs.example.com", canRestart: true, canAbandon: true });
  const privateKey = join(paths.dir, "tunnel_key");
  const originalKey = await readFile(privateKey, "utf8");
  const [first, second] = await Promise.allSettled([pairing.restart(), pairing.restart()]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  await until(pairing.get, status => status.state === "cancelled");
  await pairing.start(invitation("ecs.example.com", "3".repeat(32)));
  await until(pairing.get, status => status.state === "authorized");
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
    if (operation === "prove") return { state: "pending-tunnel" };
    if (phase === "missing") throw new PairingApplicationMissing();
    return { state: phase, binding };
  };
  const { options, reopen, paths } = await fixture(t, transport);
  let pairing = reopen({
    activate: async () => { activated = true; throw new Error("模拟本机监听暂未就绪"); },
  });
  await pairing.start(invitation());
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
  const repeated = await pairing.start(invitation());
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
  phase = "pending-tunnel";
  await pairing.start(invitation());
  await until(pairing.get, status => status.state === "authorized");
  assert.notDeepEqual(await readFile(join(paths.dir, "tunnel_key")), formerKey);
});

test("坏地址始终无响应时可放弃尚未发送证明的申请，并在重启后使用新邀请码", async t => {
  const started = Promise.withResolvers<void>();
  let cancelled = false;
  const badAddressOperations: string[] = [];
  const transport: PairingRequest = async (origin, operation, _, _payload, signal) => {
    if (origin === "https://invalid.example.com") {
      badAddressOperations.push(operation);
      started.resolve();
      await delay(60_000, undefined, { signal }).catch(error => {
        cancelled = signal.aborted;
        throw error;
      });
    }
    return operation === "start" ? { challenge: "a".repeat(64) } : { state: "pending-tunnel" };
  };
  const { pairing, reopen, paths } = await fixture(t, transport);
  await pairing.start(invitation("invalid.example.com"));
  await started.promise;
  const originalKey = await readFile(join(paths.dir, "tunnel_key"));
  assert.equal((await pairing.get()).canAbandon, true);
  assert.equal((await pairing.abandon()).state, "cancelled");
  assert.equal(cancelled, true);
  await pairing.close();
  const restarted = reopen();
  restarted.open();
  assert.equal((await restarted.get()).state, "cancelled");
  await restarted.start(invitation("ecs.example.com", "3".repeat(32)));
  const status = await until(restarted.get, value => value.state === "authorized");
  assert.equal(status.origin, "https://ecs.example.com");
  assert.deepEqual(badAddressOperations, ["start"]);
  assert.deepEqual(await readFile(join(paths.dir, "tunnel_key")), originalKey);
});

for (const restart of [false, true]) test(restart ? "证明发出前持久化边界，放弃和重启均不能跳过认证取消" :
  "取消失败后重复申请保留原退避，到期按原凭据继续取消", async t => {
  const submittedProof = Promise.withResolvers<{ id: string; credential: string }>();
  const cancellation: { id: string; credential: string }[] = [];
  const failCancellation = Promise.withResolvers<void>();
  let remoteResponds = false;
  const { pairing, reopen, paths } = await fixture(t, async (_origin, action, credential, payload, signal) => {
    if (action === "start") return { challenge: "a".repeat(64) };
    const receipt = { id: payload.id, credential };
    if (action === "prove") {
      submittedProof.resolve(receipt);
      await delay(60_000, undefined, { signal });
    }
    assert.equal(action, "cancel");
    cancellation.push(receipt);
    if (!remoteResponds) {
      await failCancellation.promise;
      throw new Error("ECS 取消回执不可达");
    }
    return { state: "cancelled" };
  });
  await pairing.start(invitation());
  const receipt = await submittedProof.promise;
  const filename = join(paths.dir, "pairing.json");
  assert.equal(JSON.parse(await readFile(filename, "utf8")).proofPending, true);
  await pairing.close();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const restarted = reopen();
  assert.equal((await restarted.abandon()).state, "cancelling");
  t.mock.timers.tick(0);
  const duringCancellation = restarted.start(invitation("other.example.com"));
  // Let start reach the in-flight cancellation before making the remote request fail.
  await new Promise<void>(resolve => setImmediate(resolve));
  failCancellation.resolve();
  assert.equal((await duringCancellation).state, "cancelling");
  t.mock.timers.tick(0);
  assert.deepEqual(cancellation, [receipt]);
  t.mock.timers.tick(3000);
  const duplicates = await Promise.all([
    restarted.start(invitation("other.example.com")),
    restarted.start(invitation("other.example.com")),
  ]);
  assert.ok(duplicates.every(item => item.state === "cancelling"));
  t.mock.timers.tick(2999);
  assert.deepEqual(cancellation, [receipt]);
  remoteResponds = true;
  let recovering = restarted;
  if (restart) {
    await restarted.close();
    recovering = reopen();
    assert.equal((await recovering.get()).state, "cancelling");
    t.mock.timers.tick(0);
  } else {
    t.mock.timers.tick(1);
  }
  assert.deepEqual(cancellation, [receipt, receipt]);
  t.mock.timers.reset();
  await until(recovering.get, value => value.state === "cancelled");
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
    if (operation === "prove") return { state: "pending-tunnel" };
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
  await pairing.start(invitation());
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
  await pairing.start(invitation());
  const next = JSON.parse(await readFile(join(paths.dir, "pairing.json"), "utf8"));
  assert.notEqual(next.port, occupiedPort);
});

test("已展示的申请先持久化取消意图，重启后用原领取凭据核对", async t => {
  let phase = "offline";
  const cancels: Array<{ id: string; credential: string }> = [];
  const { pairing, reopen, paths } = await fixture(t, async (_origin, operation, credential, payload) => {
    if (operation === "start") return { challenge: "a".repeat(64) };
    if (operation === "prove") return { state: "pending-tunnel" };
    if (operation === "status") return { state: "pending-tunnel" };
    cancels.push({ id: payload.id, credential });
    if (phase === "offline") throw new PairingApplicationMissing();
    return { state: phase };
  });
  await pairing.start(invitation());
  await until(pairing.get, status => status.state === "authorized");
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
  let status = "pending-tunnel";
  const instanceId = "ws-123456abcdef";
  const { pairing, reopen, paths } = await fixture(t, async (_origin, operation) => {
    if (operation === "start") return { challenge: "a".repeat(64) };
    if (operation === "prove") return { state: "pending-tunnel" };
    if (operation === "cancel") return { state: "ready", instanceId };
    return { state: status, instanceId };
  });
  await pairing.start(invitation());
  await until(pairing.get, value => value.state === "authorized");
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
    return { state: "pending-tunnel" };
  });
  await pairing.start(invitation());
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
    if (operation === "prove") return { state: "pending-tunnel" };
    if (phase === "offline") throw new Error("ECS 不在线");
    return { state: phase, binding, instanceId: "ws-123456abcdef" };
  });
  let pairing = reopen();
  await pairing.start(invitation());
  await until(pairing.get, value => value.state === "pending-tunnel");
  await pairing.close();
  const filename = join(paths.dir, "pairing.json");
  const saved = JSON.parse(await readFile(filename, "utf8"));
  // Previously registered clients have no invitation-era device token in the binding file.
  const { accessToken: _token, ...oldBinding } = saved;
  await writeFile(filename, JSON.stringify({ ...oldBinding, state: "ready", instanceId: "ws-123456abcdef" }));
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
  await pairing.start(invitation());
  await until(pairing.get, value => value.state === "authorized");
  assert.notEqual(materials[0].publicKey, materials[1].publicKey);
  assert.notEqual(materials[0].certificate, materials[1].certificate);
  assert.deepEqual(await readFile(join(paths.dir, "retired-" + saved.id, "tunnel_key")), oldKey);
});
