import { filterPrivateEnvironment } from "../src/tools/tool-environment.ts";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, readFile, stat, unlink } from "node:fs/promises";
import { Agent, get } from "node:http";
import { Agent as HttpsAgent, get as httpsGet } from "node:https";
import { connect, isIP } from "node:net";
import { delimiter, dirname, join, resolve } from "node:path";
import { remoteConfigOverride, serviceConfigPath } from "../src/config-path.ts";
import { loadRemoteCertificate, loadRemoteConfig, remoteHealthProof, remoteTlsName } from "../src/remote-config.ts";

export const keyName = "tunnel_key";
export const controlSocket = "control";
export const hostAlias = "windrose-relay";
export const pinName = "known_hosts";
export const shortTimeout = 3500;
const loopbackAgent = new Agent({ keepAlive: false });
const tlsLoopbackAgent = new HttpsAgent({ keepAlive: false, maxCachedSessions: 0 });
export const owner = process.getuid?.();

export type Endpoint = { host: string; sshPort: number };
export type Relay = { relayUser: string; relayPort: number };
export type Binding = Endpoint & Relay & { publicOrigin: string };
export type TunnelBinding = Binding & { remotePort: number };
export type Paths = { dir: string; config: string; profile: string; binding: string };
export type RemoteHealth = { proxySecret: string; certificate: Buffer };
export type PairingRevocation = { id: string; fingerprint: string; phase: "expired" | "cancelled" };
type ManagedProfile = { publicOrigin: string; remotePort: number; proxySecret: string };

export function pairingFingerprint(profile: ManagedProfile) {
  return createHash("sha256").update(JSON.stringify([profile.publicOrigin, profile.remotePort, profile.proxySecret])).digest("hex");
}

export function pairingRevocationFile(paths: Paths, fingerprint: string) {
  if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error("工作机停用指纹无效");
  return join(paths.dir, "pairing-revoked-" + fingerprint + ".json");
}

export async function readPairingRevocation(paths: Paths, fingerprint: string): Promise<PairingRevocation | undefined> {
  const value = await privateFile(pairingRevocationFile(paths, fingerprint), true);
  if (value === undefined) return;
  const record = JSON.parse(value) as PairingRevocation | null;
  if (!record || !/^[a-f0-9]{32}$/.test(record.id) || record.fingerprint !== fingerprint ||
      !["expired", "cancelled"].includes(record.phase)) throw new Error("无法验证工作机停用记录");
  return record;
}
type Result = { ok: boolean; exitCode?: number; stdout: string; stderr: string };

export function command(file: string, args: string[], options: { cwd?: string; input?: string; timeout?: number; signal?: AbortSignal } = {}) {
  return new Promise<Result>(resolve => {
    const child = execFile(file, args, {
      cwd: options.cwd, signal: options.signal, env: { ...filterPrivateEnvironment(), LC_ALL: "C" },
      timeout: options.timeout ?? shortTimeout, killSignal: "SIGKILL", maxBuffer: 32_768,
    }, (error, stdout, stderr) => resolve({
      ok: !error, exitCode: typeof error?.code === "number" ? error.code : undefined, stdout, stderr,
    }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export function validPort(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;
}

function dnsName(host: string) {
  return host.length <= 253 && host.split(".").every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

export function normalizeOrigin(value: string) {
  const input = value.includes("://") ? value : "https://" + value;
  const origin = URL.parse(input);
  if (
    !origin || origin.protocol !== "https:" || origin.username || origin.password || origin.port || origin.pathname !== "/" ||
    origin.search || origin.hash || !origin.hostname.includes(".") || isIP(origin.hostname) || !dnsName(origin.hostname)
  ) throw new Error("请输入 HTTPS 域名，例如 https://windrose.example.com");
  return origin.origin;
}

export function readPaths(): Paths {
  const config = serviceConfigPath();
  const dir = join(dirname(config), "var", "remote");
  const profile = join(dir, "workstation.json");
  return { dir, config, profile, binding: join(dir, "connection.json") };
}

export function requireManagedProfile(paths: Paths) {
  const override = remoteConfigOverride();
  if (override && override.path !== paths.profile) {
    throw new Error(`当前 ${override.name} 指向其他文件。请取消该环境变量后再使用向导`);
  }
}

export async function ensureState(paths: Paths, create: boolean) {
  if (create) await mkdir(paths.dir, { recursive: true, mode: 0o700 });
  const info = await lstat(paths.dir).catch(error => {
    if (error.code === "ENOENT") throw new Error("尚未绑定远程入口，请先使用私有连接向导登记");
    throw error;
  });
  if (!info.isDirectory() || info.uid !== owner || info.mode & 0o077) throw new Error("远程状态目录须由当前用户持有，权限为 0700");
}

export async function privateFile(path: string, optional = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (optional && error.code === "ENOENT") return null;
    throw error;
  });
  if (!file) return undefined;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== owner || info.mode & 0o077 || info.size > 4096) {
      throw new Error("远程配置和密钥须由当前用户持有，权限为 0600");
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

function privateJson<T>(value: string | undefined, error: string): T {
  try {
    const result = JSON.parse(value ?? "null");
    if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error();
    return result as T;
  } catch {
    throw new Error(error);
  }
}

export function validHost(host: string) {
  return !!isIP(host) || dnsName(host);
}

export async function readBinding(paths: Paths, optional?: false, legacyRelay?: Relay): Promise<Binding>;
export async function readBinding(paths: Paths, optional: boolean, legacyRelay?: Relay): Promise<Binding | undefined>;
export async function readBinding(paths: Paths, optional = false, legacyRelay?: Relay): Promise<Binding | undefined> {
  const value = await privateFile(paths.binding, optional);
  if (optional && value === undefined) return undefined;
  const error = "远程绑定配置无效";
  const binding = privateJson<Endpoint & { publicOrigin: string } & Partial<Relay>>(value, error);
  if (typeof binding.host !== "string" || !validHost(binding.host) || !validPort(binding.sshPort) ||
      typeof binding.publicOrigin !== "string" ||
      normalizeOrigin(binding.publicOrigin) !== binding.publicOrigin) throw new Error(error);
  const relay = binding.relayUser === undefined && binding.relayPort === undefined ? legacyRelay : binding;
  if (!relay) throw new Error("远程绑定缺少 relayUser 和 relayPort，请使用部署管理员提供的配置");
  const { relayUser, relayPort } = relay;
  if (typeof relayUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/i.test(relayUser) || !validPort(relayPort)) {
    throw new Error(error);
  }
  return { ...binding, relayUser, relayPort };
}

export function readProfile(paths: Paths, binding: Binding, optional = false) {
  const profile = loadRemoteConfig(paths.profile, optional);
  if (!profile) return;
  const error = "现有工作机远程配置与绑定不一致";
  if (profile.publicOrigin !== binding.publicOrigin || !/^[a-f0-9]{64}$/.test(profile.proxySecret)) throw new Error(error);
  return profile;
}

export function tunnelTransport(binding: Endpoint & Relay, socket = controlSocket) {
  return [
    "-F", "/dev/null", "-S", socket,
    "-oBatchMode=yes", "-oIdentitiesOnly=yes", "-oIdentityAgent=none", "-oStrictHostKeyChecking=yes",
    "-oHostKeyAlgorithms=ssh-ed25519", "-oUserKnownHostsFile=" + pinName, "-oGlobalKnownHostsFile=/dev/null",
    "-oHostKeyAlias=" + hostAlias, "-oCheckHostIP=no", "-oUpdateHostKeys=no", "-oConnectTimeout=5",
    "-l", binding.relayUser, "-p", String(binding.sshPort), "-i", keyName,
  ];
}

export function forwardTarget(binding: TunnelBinding) {
  return `127.0.0.1:${binding.relayPort}:127.0.0.1:${binding.remotePort}`;
}

function tunnelArgs(binding: TunnelBinding) {
  return [
    ...tunnelTransport(binding), "-NT", "-M", "-oExitOnForwardFailure=yes", "-oServerAliveInterval=15",
    "-oServerAliveCountMax=3", "-R", forwardTarget(binding), "--", binding.host,
  ];
}

export function control(paths: Paths, binding: Endpoint & Relay, args: string[], socket = controlSocket, timeout = shortTimeout, signal?: AbortSignal) {
  return command("ssh", [...tunnelTransport(binding, socket), "-O", ...args, "--", binding.host], {
    cwd: paths.dir, timeout, signal,
  });
}

export async function readLocalPort(path: string) {
  const config = privateJson<{ port?: unknown }>(await readFile(path, "utf8"), "工作机配置无效");
  if (!validPort(config.port)) throw new Error("工作机配置需要有效的 port");
  return config.port;
}

async function tcpStatus({ host, sshPort }: Endpoint) {
  return new Promise<boolean>(resolve => {
    const socket = connect(sshPort, host);
    function finish(ok: boolean) {
      socket.destroy();
      resolve(ok);
    }
    socket.setTimeout(shortTimeout, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export async function appStatus(port: number, remote?: RemoteHealth) {
  const nonce = remote && randomBytes(16).toString("hex");
  const requestGet = remote ? httpsGet : get;
  return new Promise<string>(resolve => {
    const request = requestGet({
      hostname: "127.0.0.1", port, path: "/api/health",
      ...(remote ? {
        agent: tlsLoopbackAgent, ca: remote.certificate, servername: remoteTlsName, rejectUnauthorized: true,
      } : { agent: loopbackAgent }),
      headers: nonce ? { "x-windrose-health-nonce": nonce } : undefined,
      signal: AbortSignal.timeout(shortTimeout),
    }, async response => {
      const size = Number(response.headers["content-length"]);
      const status = response.statusCode ?? 0;
      if (nonce && remote) {
        const verified = status === 401 &&
          response.headers["x-windrose-health-proof"] === remoteHealthProof(remote.proxySecret, nonce);
        response.destroy();
        resolve(verified ? "可用" : "身份或就绪验证失败，请检查端口或重启 Windrose");
        return;
      }
      if (status !== 200 || size < 2 || size > 512 || !Number.isInteger(size)) {
        response.destroy();
        resolve(`响应未通过检查（HTTP ${status}）`);
        return;
      }
      try {
        let body = "";
        response.setEncoding("utf8");
        for await (const chunk of response) body += chunk;
        resolve(JSON.parse(body)?.status === "ready" ? "可用" : "响应未通过检查");
      } catch {
        resolve("响应未通过检查");
      }
    });
    request.once("error", () => resolve("不可达"));
  });
}

async function publicStatus(origin: string) {
  try {
    const response = await fetch(origin + "/api/health", {
      signal: AbortSignal.timeout(shortTimeout), redirect: "manual",
    });
    await response.body?.cancel();
    if (response.status === 401) return "HTTPS 可达，未登录请求返回 401";
    if (response.ok) return "HTTPS 可达，但未登录请求获准，请检查认证";
    return `HTTPS 可达，未登录请求返回 ${response.status}，请检查入口配置`;
  } catch {
    return "HTTPS 不可达";
  }
}

export async function status(paths: Paths) {
  const localStatus = appStatus(await readLocalPort(paths.config));
  let binding: Binding;
  try {
    requireManagedProfile(paths);
    await ensureState(paths, false);
    const saved = await readBinding(paths, true);
    if (!saved) throw new Error("尚未绑定远程入口，请先使用私有连接向导登记");
    binding = saved;
  } catch (error) {
    console.log("本机入口 " + await localStatus);
    console.log("远程诊断不可用：" + (error instanceof Error ? error.message : "无法读取远程绑定"));
    process.exitCode = 1;
    return;
  }
  let remoteCheck: Promise<string> | undefined;
  let remoteProblem = "尚未完成登记";
  try {
    const profile = readProfile(paths, binding, true);
    if (profile) {
      const certificate = loadRemoteCertificate(join(paths.dir, "workstation.crt"));
      remoteCheck = appStatus(profile.remotePort, { ...profile, certificate });
    }
  } catch {
    remoteProblem = "远程配置无效";
  }
  const [local, ssh, tunnel, remote, publicEntry] = await Promise.all([
    localStatus,
    tcpStatus(binding),
    control(paths, binding, ["check"]),
    remoteCheck ?? Promise.resolve(remoteProblem),
    publicStatus(binding.publicOrigin),
  ]);
  console.log([
    "本机入口 " + local,
    `服务器 SSH ${binding.host}:${binding.sshPort} ${ssh ? "TCP 可达" : "TCP 不可达"}`,
    "SSH 隧道 " + (tunnel.ok ? "控制连接在线" : "控制连接离线"),
    "工作机远程后端 " + remote,
    "公网入口 " + publicEntry,
    "手机登录后派单需在浏览器上验收",
  ].join("\n"));
}

export async function run(paths: Paths, pairingId?: string) {
  await ensureState(paths, false);
  const pairing = pairingId ? await import("./remote-pairing.ts") : undefined;
  const expected = pairing && await pairing.readPairingTunnelBinding(paths, pairingId!);
  const current = pairing && expected ? await pairing.requireCurrentPairingBinding(paths, expected) : undefined;
  const binding = current?.binding ?? await readBinding(paths);
  const profile = current?.profile ?? readProfile(paths, binding);
  if (profile && await readPairingRevocation(paths, pairingFingerprint(profile))) {
    throw new Error("工作机绑定已撤销");
  }
  const certificate = profile && loadRemoteCertificate(join(paths.dir, "workstation.crt"));
  if (!profile || !certificate || await appStatus(profile.remotePort, { ...profile, certificate }) !== "可用") {
    throw new Error("工作机远程后端尚未通过就绪验证。请检查端口并启动 Windrose");
  }
  const ssh = await findSsh();
  process.chdir(paths.dir);
  await clearStaleControlSocket();
  if (pairing && expected) await pairing.requireCurrentPairingBinding(paths, expected);
  else if (await readPairingRevocation(paths, pairingFingerprint(profile))) {
    throw new Error("工作机绑定已撤销");
  }
  process.execve!(ssh, [ssh, ...tunnelArgs({ ...binding, remotePort: profile.remotePort })], filterPrivateEnvironment());
}

async function findSsh() {
  for (const directory of (process.env.PATH ?? "/usr/bin:/bin").split(delimiter)) {
    const path = resolve(directory, "ssh");
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {
      // Continue to the next directory in PATH.
    }
  }
  throw new Error("未找到 OpenSSH 客户端");
}

export async function optionalLstat(path: string) {
  return lstat(path).catch((error): undefined => {
    if (error.code !== "ENOENT") throw error;
  });
}

async function clearStaleControlSocket() {
  const before = await optionalLstat(controlSocket);
  if (!before) return;
  if (!before.isSocket() || before.uid !== owner) throw new Error("隧道控制路径已被其他文件占用");
  const state = await new Promise<string>(resolve => {
    const socket = connect(controlSocket);
    function finish(value: string) { socket.destroy(); resolve(value); }
    socket.once("connect", () => finish("active"));
    socket.once("error", error => finish((error as NodeJS.ErrnoException).code ?? "unknown"));
    socket.setTimeout(shortTimeout, () => finish("timeout"));
  });
  if (state === "active") throw new Error("SSH 隧道已运行，无需再次启动");
  if (state === "ENOENT") return;
  if (state !== "ECONNREFUSED") throw new Error("暂时无法确认隧道控制连接状态，请重试");
  await unlinkStaleSocket(controlSocket, before);
}

export async function unlinkStaleSocket(path: string, before: NonNullable<Awaited<ReturnType<typeof optionalLstat>>>) {
  const after = await optionalLstat(path);
  if (!after) return;
  if (!after.isSocket() || after.uid !== owner || before.ino !== after.ino || before.dev !== after.dev ||
      before.ctimeMs !== after.ctimeMs) throw new Error("隧道控制连接状态已变化，请重试");
  await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
}
