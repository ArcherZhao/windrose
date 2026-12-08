import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { remoteHealthProof } from "../src/remote-config.ts";
import { pairingFingerprint, pairingRevocationFile, readBinding, readProfile } from "./remote-runtime.ts";

const entry = fileURLToPath(new URL("./remote.ts", import.meta.url));
const binding = {
  host: "relay.example.test", sshPort: 2222, publicOrigin: "https://windrose.example.test",
  relayPort: 14318, relayUser: "windrose-tunnel-desk-pc",
};
const proxySecret = "ab".repeat(32);

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "windrose-enrollment-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, "windrose.local.json");
  await writeFile(config, JSON.stringify({ port: 4317 }));
  const dir = join(home, "var", "remote");
  const paths = { dir, config, profile: join(dir, "workstation.json"), binding: join(dir, "connection.json") };
  const commands = join(home, "bin");
  await mkdir(commands, { mode: 0o700 });
  const stub = (file: string, body: string) => writeFile(join(commands, file), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  await Promise.all([stub("ssh", "exit 1"), stub("systemctl", "exit 1"), stub("launchctl", "exit 1")]);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), WINDROSE_CONFIG: config,
    PATH: [commands, process.env.PATH].join(delimiter) };
  delete env.WINDROSE_REMOTE_CONFIG;
  delete env.TESSERA_REMOTE_CONFIG;
  const portProbe = createTcpServer();
  await new Promise<void>(resolve => portProbe.listen(0, "127.0.0.1", resolve));
  const endpoint = portProbe.address();
  assert.ok(endpoint && typeof endpoint !== "string");
  await new Promise<void>((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
  const port = endpoint.port;
  function cli(action: string, input?: string, args = ["--remote-port", String(port)]) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [entry, action, ...args], { env });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
      child.stdin.end(input);
    });
  }
  return { home, paths, port, stub, cli, env };
}

test("撤回仅停止本次申请的守护并移除登录自启", async t => {
  if (process.platform !== "darwin" && process.platform !== "linux") return t.skip("需要 launchd 或 systemd 配置格式");
  const { home, paths, stub, env } = await fixture(t);
  const pairingId = "a".repeat(32);
  const legacyId = createHash("sha256").update(paths.dir).digest("hex").slice(0, 16);
  const id = createHash("sha256").update(paths.dir + "\0" + pairingId).digest("hex").slice(0, 16);
  const makePath = (label: string) => process.platform === "darwin"
    ? join(home, "Library", "LaunchAgents", `com.windrose.tunnel.${label}.plist`)
    : join(home, ".config", "systemd", "user", `windrose-tunnel-${label}.service`);
  const unit = makePath(id);
  const legacy = makePath(legacyId);
  const log = join(home, "stop-log");
  const fragment = join(home, "fragment");
  const mode = join(home, "manager-mode");
  await writeFile(fragment, unit);
  await writeFile(mode, "loaded");
  await stub("launchctl", `case "$1" in
    print-disabled|bootstrap) exit 0 ;;
    print)
      case "$(cat "${mode}")" in
        unavailable) echo 'Failed to query service' >&2; exit 1 ;;
        absent) printf 'Could not find service "%s" in domain for user gui: 501\\n' "${'$'}{2##*/}" >&2; exit 113 ;;
        *) printf '  path = %s\\n' "$(cat "${fragment}")" ;;
      esac ;;
    bootout) touch "${log}" ;;
    *) exit 1 ;;
  esac`);
  await stub("systemctl", `case "$2:$3" in
    show:--property=FragmentPath) cat "${fragment}" ;;
    show:--property=LoadState,ActiveState,FragmentPath)
      case "$(cat "${mode}")" in
        unavailable) echo 'Failed to connect to bus' >&2; exit 1 ;;
        absent) printf 'LoadState=not-found\\nActiveState=inactive\\nFragmentPath=\\n' ;;
        *) printf 'LoadState=loaded\\nActiveState=active\\nFragmentPath=%s\\n' "$(cat "${fragment}")" ;;
      esac ;;
    disable:--now) touch "${log}" ;;
  esac`);
  const module = new URL("./remote-supervisor.ts", import.meta.url).href;
  function run(operation: string) {
    return execFileSync(process.execPath, ["--input-type=module", "-e",
      `import { installTunnelSupervisor, stopInstalledTunnelSupervisor } from ${JSON.stringify(module)};
      const paths = ${JSON.stringify(paths)};
      ${operation}`], { env });
  }
  run(`await installTunnelSupervisor(paths, { pairingId: "${pairingId}" });`);
  const content = await readFile(unit, "utf8");
  assert.match(content, new RegExp(`--pairing-id.*${pairingId}`));
  await writeFile(legacy, "由另一个流程管理", { mode: 0o600 });
  await writeFile(unit, content + "# 修改过的配置\n");
  run(`await stopInstalledTunnelSupervisor(paths, "${pairingId}");`);
  await assert.rejects(stat(log), { code: "ENOENT" });
  await stat(unit);
  await writeFile(unit, content);

  await writeFile(mode, "unavailable");
  run(`try {
    await stopInstalledTunnelSupervisor(paths, "${pairingId}");
    process.exitCode = 33;
  } catch (error) {
    if (!/无法核对/.test(error.message)) process.exitCode = 34;
  }`);
  assert.equal(await readFile(unit, "utf8"), content);
  await assert.rejects(stat(log), { code: "ENOENT" });

  await writeFile(mode, "loaded");
  run(`await stopInstalledTunnelSupervisor(paths, "${pairingId}");`);
  await stat(log);
  await assert.rejects(stat(unit), { code: "ENOENT" });
  assert.equal(await readFile(legacy, "utf8"), "由另一个流程管理");

  await rm(log);
  await writeFile(unit, content, { mode: 0o600 });
  await writeFile(mode, "absent");
  run(`await stopInstalledTunnelSupervisor(paths, "${pairingId}");`);
  await assert.rejects(stat(unit), { code: "ENOENT" });
  await assert.rejects(stat(log), { code: "ENOENT" });
});

async function identity(cli: Awaited<ReturnType<typeof fixture>>["cli"], args?: string[]) {
  const prepared = await cli("prepare", undefined, args);
  assert.equal(prepared.code, 0, prepared.stderr);
  assert.equal(prepared.stdout.trimEnd().split("\n").length, 1);
  const publicMaterial = JSON.parse(prepared.stdout);
  assert.deepEqual(Object.keys(publicMaterial).sort(), ["certificate", "publicKey"]);
  return publicMaterial as { publicKey: string; certificate: string };
}

test("prepare 只输出公开材料，现有本机身份用相同内容重试", async t => {
  const { paths, cli } = await fixture(t);
  const prepared = await identity(cli);
  assert.match(prepared.publicKey, /^ssh-ed25519 [A-Za-z0-9+/]{68}$/);
  const certificate = new X509Certificate(prepared.certificate);
  assert.equal(certificate.subjectAltName, "DNS:windrose-workstation.internal");
  assert.equal(certificate.ca, false);
  assert.equal((await stat(paths.dir)).mode & 0o777, 0o700);
  for (const file of ["workstation.key", "tunnel_key", "workstation.crt"]) {
    assert.equal((await stat(join(paths.dir, file))).mode & 0o777, 0o600);
  }
  assert.deepEqual(await identity(cli), prepared);
  assert.equal(await readBinding(paths, true), undefined);
});

test("import 续办已落盘的绑定，防止换掉 ECS、pin 或密钥", async t => {
  const { paths, port, cli } = await fixture(t);
  const { publicKey: hostKey } = await identity(cli);
  const content = JSON.stringify({ ...binding, hostKey, proxySecret });
  await writeFile(paths.binding, JSON.stringify(binding) + "\n", { mode: 0o600 });
  const signaled = await cli("import", content);
  assert.equal(signaled.code, 0, signaled.stderr);
  assert.deepEqual(JSON.parse(signaled.stdout), { state: "pending-restart" });
  assert.deepEqual(await readBinding(paths), binding);
  assert.deepEqual(readProfile(paths, binding), { publicOrigin: binding.publicOrigin, remotePort: port, proxySecret });
  const pinPath = join(paths.dir, "known_hosts");
  assert.equal(await readFile(pinPath, "utf8"), `windrose-relay ${hostKey}\n`);
  for (const file of [paths.binding, paths.profile, pinPath]) assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse((await cli("import", content)).stdout), { state: "pending-restart" });

  for (const update of [{ relayPort: 15318 }, { proxySecret: "cd".repeat(32) }, {
    hostKey: hostKey.slice(0, -2) + (hostKey.endsWith("aa") ? "bb" : "aa"),
  }]) {
    const rejected = await cli("import", JSON.stringify({ ...binding, hostKey, proxySecret, ...update }));
    assert.equal(rejected.code, 1);
    assert.equal(rejected.stdout, "");
    assert.match(rejected.stderr, /与本次登记不同/);
  }
  assert.deepEqual(await readBinding(paths), binding);
  assert.equal(readProfile(paths, binding)?.proxySecret, proxySecret);
  assert.equal(await readFile(pinPath, "utf8"), `windrose-relay ${hostKey}\n`);
});

test("import 严格读取配置，拒绝其他字段、过大输入和符号链接", async t => {
  const { paths, cli } = await fixture(t);
  const { publicKey: hostKey } = await identity(cli);
  const valid = JSON.stringify({ ...binding, hostKey, proxySecret });
  for (const data of [JSON.stringify({ ...binding, hostKey, proxySecret, command: "anything" }), valid + "\n{}", " ".repeat(4097)]) {
    const result = await cli("import", data);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /工作机登记配置(?:过大|无效)/);
  }
  assert.equal(await readBinding(paths, true), undefined);
  const protectedPath = join(paths.dir, "unchanged");
  await writeFile(protectedPath, "original", { mode: 0o600 });
  await symlink(protectedPath, join(paths.dir, "known_hosts"));
  assert.equal((await cli("import", valid)).code, 1);
  assert.equal(await readFile(protectedPath, "utf8"), "original");
  assert.equal(await readBinding(paths, true), undefined);
});

test("prepare 先拒绝已占工作机端口，import 复验并保存选定端口", async t => {
  const { paths, cli } = await fixture(t);
  const conflict = await cli("prepare", undefined, ["--remote-port", "4317"]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /^工作机端口冲突：/);
  const listener = createTcpServer(connection => connection.destroy());
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => { if (listener.listening) listener.close(); });
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const args = ["--remote-port", String(address.port)];
  const unavailable = await cli("prepare", undefined, args);
  assert.equal(unavailable.code, 1);
  assert.match(unavailable.stderr, new RegExp(`^工作机端口冲突：.*${address.port}.*已占用`));
  await assert.rejects(stat(join(paths.dir, "tunnel_key")), { code: "ENOENT" });

  const { publicKey: hostKey } = await identity(cli);
  const data = JSON.stringify({ ...binding, hostKey, proxySecret });
  const failed = await cli("import", data, args);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^工作机端口冲突：/);
  assert.equal(await readBinding(paths, true), undefined);

  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  const imported = await cli("import", data, args);
  assert.equal(imported.code, 0, imported.stderr);
  assert.equal(readProfile(paths, binding)?.remotePort, address.port);
  await identity(cli, []);
  assert.equal((await cli("import", data, [])).code, 0);
  const change = await cli("import", data, ["--remote-port", String(address.port === 65535 ? 65534 : address.port + 1)]);
  assert.equal(change.code, 1);
  assert.match(change.stderr, /^工作机端口冲突：/);
  assert.equal(readProfile(paths, binding)?.remotePort, address.port);
});

test("后端 TLS 挑战通过后按实际用户隧道状态返回，可写入守护配置", async t => {
  const { home, paths, cli, stub } = await fixture(t);
  const { publicKey: hostKey, certificate: cert } = await identity(cli);
  const key = await readFile(join(paths.dir, "workstation.key"));
  const server = createServer({ cert, key }, (request, response) => {
    const nonce = request.headers["x-windrose-health-nonce"];
    assert.ok(typeof nonce === "string");
    response.writeHead(401, { "x-windrose-health-proof": remoteHealthProof(proxySecret, nonce) });
    response.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await writeFile(paths.binding, JSON.stringify(binding), { mode: 0o600 });
  await writeFile(paths.profile, JSON.stringify({ publicOrigin: binding.publicOrigin, proxySecret, remotePort: address.port }), { mode: 0o600 });
  const data = JSON.stringify({ ...binding, hostKey, proxySecret });
  assert.equal((await identity(cli, [])).certificate, cert);

  const foreground = await cli("import", data, []);
  assert.equal(foreground.code, 0, foreground.stderr);
  assert.deepEqual(JSON.parse(foreground.stdout), { state: "pending-tunnel" });
  assert.match(foreground.stderr, /pnpm remote run/);

  const tunnelFile = join(home, "tunnel-started");
  const quoted = "'" + tunnelFile.replaceAll("'", "'\\''") + "'";
  const log = join(home, "stop-log");
  const quotedLog = "'" + log.replaceAll("'", "'\\''") + "'";
  await writeFile(tunnelFile, "12345");
  await stub("ssh", `[ -f ${quoted} ] || exit 1; printf 'Master running (pid=%s)\\n' "$(cat ${quoted})" >&2`);
  const id = createHash("sha256").update(paths.dir).digest("hex").slice(0, 16);
  let unitFile: string;
  if (process.platform === "darwin") {
    await stub("launchctl", `case "$1" in\nprint-disabled|bootstrap) exit 0 ;;\nprint) printf '  pid = 23456\\n' ;;\nbootout) touch ${quotedLog} ;;\n*) exit 1 ;;\nesac`);
    unitFile = join(home, "Library", "LaunchAgents", `com.windrose.tunnel.${id}.plist`);
  } else {
    await stub("systemctl", `case "$2:$3" in\nshow:--property=MainPID) printf '23456\\n' ;;\nstop:*) touch ${quotedLog} ;;\nesac`);
    unitFile = join(home, ".config", "systemd", "user", `windrose-tunnel-${id}.service`);
  }
  const alreadyConnected = await cli("import", data, []);
  assert.equal(alreadyConnected.code, 0, alreadyConnected.stderr);
  assert.deepEqual(JSON.parse(alreadyConnected.stdout), { state: "ready", managed: false });
  const unit = await readFile(unitFile, "utf8");
  assert.ok(unit.includes(entry));
  assert.ok(unit.includes(paths.config));
  assert.match(unit, /WINDROSE_CONFIG/);

  await writeFile(tunnelFile, "23456");
  await writeFile(unitFile, unit.replace(process.execPath, "/previous/node"));
  const managed = await cli("import", data, []);
  assert.equal(managed.code, 0, managed.stderr);
  assert.deepEqual(JSON.parse(managed.stdout), { state: "ready", managed: true });
  await stat(log);
  assert.equal(await readFile(unitFile, "utf8"), unit);

  const customized = unit + "\n# custom supervisor\n";
  await rm(log);
  await writeFile(unitFile, customized);
  const unknown = await cli("import", data, []);
  assert.deepEqual(JSON.parse(unknown.stdout), { state: "ready", managed: false });
  assert.equal(await readFile(unitFile, "utf8"), customized);
  await assert.rejects(stat(log), { code: "ENOENT" });

  const pairingId = "a".repeat(32);
  const pairing = join(paths.dir, "pairing.json");
  const state = { id: pairingId, name: "Mac", secret: "b".repeat(64), confirmation: "c".repeat(64),
    origin: binding.publicOrigin, port: address.port, state: "pending-tunnel", enrollment: JSON.parse(data) };
  await writeFile(pairing, JSON.stringify(state), { mode: 0o600 });
  const args = ["--pairing-id", pairingId];
  const scoped = await cli("run", undefined, args);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.equal((await cli("run", undefined, ["--pairing-id", "d".repeat(32)])).code, 1);
  await writeFile(paths.binding, JSON.stringify({ ...binding, relayPort: binding.relayPort + 1 }));
  assert.equal((await cli("run", undefined, args)).code, 1);
  assert.equal((await cli("run", undefined, [])).code, 0);
  await writeFile(paths.binding, JSON.stringify(binding));
  const fingerprint = pairingFingerprint({ publicOrigin: binding.publicOrigin, proxySecret, remotePort: address.port });
  await writeFile(pairingRevocationFile(paths, fingerprint), JSON.stringify({ id: pairingId, fingerprint, phase: "cancelled" }),
    { mode: 0o600 });
  assert.equal((await cli("run", undefined, args)).code, 1);
});
