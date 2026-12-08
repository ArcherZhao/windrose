import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireProcessLock } from "../src/process-lock.ts";
import { loadRemoteCertificate } from "../src/remote-config.ts";
import {
  appStatus, command, control, ensureState, hostAlias, keyName, normalizeOrigin, optionalLstat, owner, pinName,
  privateFile, readBinding, readLocalPort, readProfile, validHost, validPort,
  type Binding, type Paths,
} from "./remote-runtime.ts";
import { installTunnelSupervisor } from "./remote-supervisor.ts";

const tlsConfig = fileURLToPath(new URL("../deploy/workstation-tls.cnf", import.meta.url));
const certificateName = "workstation.crt";
const tlsKeyName = "workstation.key";
const defaultRemotePort = 4318;

export type Enrollment = Binding & { proxySecret: string; hostKey: string };
export type PairingIdentity = { ssh: string; tls: string };
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export async function requireUnaliasedPairingFile(filename: string) {
  const info = await optionalLstat(filename);
  if (info && (!info.isFile() || info.uid !== owner || info.mode & 0o077 || info.nlink !== 1)) {
    throw new Error("绑定文件权限或硬链接需要人工核对");
  }
}
type EnrollmentResult = { state: "ready"; managed: boolean } | { state: "pending-restart" | "pending-tunnel" };

function ed25519Key(value: string) {
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]{68})$/.exec(value);
  const bytes = match && Buffer.from(match[1], "base64");
  if (!bytes || bytes.length !== 51 || bytes.subarray(0, 19).toString("hex") !== "0000000b7373682d6564323535313900000020") {
    throw new Error("SSH Ed25519 公钥格式无效");
  }
  return value;
}

async function writeNew(path: string, content: string) {
  const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await link(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function lockEnrollment(paths: Paths) {
  await ensureState(paths, true);
  const lockPath = join(paths.dir, "setup.lock");
  try {
    const file = await open(lockPath, "wx", 0o600);
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const info = await lstat(lockPath);
  if (!info.isFile() || info.uid !== owner || info.mode & 0o022) throw new Error("工作机登记锁文件不受信任");
  return acquireProcessLock(lockPath, "已有工作机登记或连接向导正在运行");
}

async function sshPublicKey(paths: Paths, create: boolean) {
  const path = join(paths.dir, keyName);
  if (await privateFile(path, true) === undefined) {
    if (!create) throw new Error("工作机 SSH 私钥缺失，请恢复原有私钥或先准备新机登记");
    const temporary = await mkdtemp(join(paths.dir, ".enrollment-key-"));
    try {
      const staged = join(temporary, keyName);
      const result = await command("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", staged]);
      if (!result.ok) throw new Error("无法生成工作机 SSH 密钥，请检查 OpenSSH");
      await link(staged, path);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
  const result = await command("ssh-keygen", ["-y", "-P", "", "-f", path]);
  if (!result.ok) throw new Error("无法读取工作机 SSH 私钥");
  return ed25519Key(result.stdout.trim().split(/\s+/, 2).join(" "));
}

async function workstationCertificate(paths: Paths, create: boolean) {
  const keyPath = join(paths.dir, tlsKeyName);
  const certificatePath = join(paths.dir, certificateName);
  const certificateExists = !!await optionalLstat(certificatePath);
  let key = await privateFile(keyPath, true);
  if (key === undefined) {
    if (certificateExists || !create) throw new Error("工作机 TLS 私钥缺失，请恢复原有私钥或先准备新机登记");
    key = generateKeyPairSync("ec", { namedCurve: "prime256v1", privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey;
    await writeNew(keyPath, key);
  }
  if (!certificateExists) {
    if (!create) throw new Error("工作机 TLS 证书缺失，请恢复原有证书或先准备新机登记");
    const result = await command("openssl", ["req", "-new", "-x509", "-key", keyPath, "-sha256", "-days", "1825", "-config", tlsConfig]);
    if (!result.ok) throw new Error("无法生成工作机 TLS 证书，请检查 OpenSSL");
    await writeNew(certificatePath, result.stdout);
  }
  const certificate = loadRemoteCertificate(certificatePath);
  if (!new X509Certificate(certificate).checkPrivateKey(createPrivateKey(key))) {
    throw new Error("工作机 TLS 证书与私钥不一致");
  }
  return certificate;
}

function remotePortFor(localPort: number, requestedPort: number | undefined, existingPort?: number) {
  if (requestedPort !== undefined && existingPort !== undefined && requestedPort !== existingPort) {
    throw new Error(`工作机端口冲突：已有远程后端端口为 ${existingPort}，本次指定为 ${requestedPort}`);
  }
  const remotePort = existingPort ?? requestedPort ?? defaultRemotePort;
  if (remotePort === localPort) throw new Error(`工作机端口冲突：远程后端端口 ${remotePort} 与本机端口相同`);
  return remotePort;
}

async function ensureTargetPort(port: number, verify?: () => Promise<boolean>) {
  const available = await new Promise<boolean>((resolve, reject) => {
    const probe = createServer(connection => connection.destroy());
    probe.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(false);
      else reject(error);
    });
    probe.listen(port, "127.0.0.1", () => probe.close(error => error ? reject(error) : resolve(true)));
  });
  if (!available && !await verify?.()) {
    throw Object.assign(new Error(`工作机端口冲突：远程后端端口 ${port} 已占用，无法确认是本次绑定的 Windrose`),
      { code: "EADDRINUSE" });
  }
}

export async function prepareEnrollment(paths: Paths, requestedPort?: number, { unbound = false } = {}) {
  const localPort = await readLocalPort(paths.config);
  const unlock = await lockEnrollment(paths);
  try {
    const binding = await readBinding(paths, true);
    const bound = binding || await optionalLstat(join(paths.dir, pinName));
    if (unbound && (bound || await optionalLstat(paths.profile))) throw new Error("当前工作机已有其他远程配置");
    const profile = binding && readProfile(paths, binding, true);
    if (!binding && await optionalLstat(paths.profile)) throw new Error("已有工作机远程配置缺少对应的绑定");
    const remotePort = remotePortFor(localPort, requestedPort, profile?.remotePort);
    await ensureTargetPort(remotePort, profile && (async () => {
      const certificate = await workstationCertificate(paths, false);
      return await appStatus(remotePort, { ...profile, certificate }) === "可用";
    }));
    const publicKey = await sshPublicKey(paths, !bound);
    const certificate = await workstationCertificate(paths, !bound);
    return { publicKey, certificate: certificate.toString("utf8") };
  } finally {
    unlock();
  }
}

async function readEnrollment(input: AsyncIterable<Buffer>): Promise<Enrollment> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    size += chunk.length;
    if (size > 4096) throw new Error("工作机登记配置过大");
    chunks.push(chunk);
  }
  let values: Partial<Enrollment> | null;
  try {
    values = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new Error("工作机登记配置无效");
  }
  return validateEnrollment(values);
}

export function validateEnrollment(input: unknown): Enrollment {
  const invalid = "工作机登记配置无效";
  const values = input as Partial<Enrollment> | null;
  if (!values || typeof values !== "object" || Array.isArray(values) || Object.keys(values).length !== 7) throw new Error(invalid);
  const { host, sshPort, publicOrigin, relayUser, relayPort, proxySecret, hostKey } = values;
  if (typeof host !== "string" || !validHost(host) || !validPort(sshPort) ||
      typeof publicOrigin !== "string" || normalizeOrigin(publicOrigin) !== publicOrigin ||
      typeof relayUser !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/i.test(relayUser) ||
      !validPort(relayPort) || relayPort < 1024 || typeof proxySecret !== "string" || !/^[a-f0-9]{64}$/.test(proxySecret) ||
      typeof hostKey !== "string") throw new Error(invalid);
  return { host, sshPort, publicOrigin, relayUser, relayPort, proxySecret, hostKey: ed25519Key(hostKey) };
}

async function tunnelState(paths: Paths, binding: Binding, remotePort: number, proxySecret: string,
  certificate: Buffer): Promise<EnrollmentResult> {
  let supervisor: Awaited<ReturnType<typeof installTunnelSupervisor>>;
  try {
    supervisor = await installTunnelSupervisor(paths);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "无法配置隧道守护服务");
  }
  if (!supervisor) console.error("无法启动用户级隧道守护，可用 pnpm remote run 前台连接");
  if (await appStatus(remotePort, { proxySecret, certificate }) !== "可用") return { state: "pending-restart" };

  const until = Date.now() + 5000;
  do {
    const tunnel = await control(paths, binding, ["check"]);
    if (tunnel.ok) {
      const pid = /^Master running \(pid=([1-9]\d*)\)\s*$/m.exec(tunnel.stderr)?.[1];
      return { state: "ready", managed: pid !== undefined && pid === await supervisor?.mainPid() };
    }
    if (!supervisor) break;
    await delay(250);
  } while (Date.now() < until);
  return { state: "pending-tunnel" };
}

async function saveEnrollment(paths: Paths, { proxySecret, hostKey, ...binding }: Enrollment,
  requestedPort?: number, beforeWrite?: (alreadyConfigured: boolean) => Promise<void>) {
  const localPort = await readLocalPort(paths.config);
  const unlock = await lockEnrollment(paths);
  try {
    const existing = await readBinding(paths, true);
    if (existing && Object.entries(binding).some(([key, value]) => existing[key as keyof Binding] !== value)) {
      throw new Error("已有远程绑定与本次登记不同");
    }
    const profile = readProfile(paths, binding, true);
    if (profile && (!existing || profile.proxySecret !== proxySecret)) throw new Error("已有工作机远程配置与本次登记不同");
    const pinPath = join(paths.dir, pinName);
    const pin = `${hostAlias} ${hostKey}\n`;
    const currentPin = await privateFile(pinPath, true);
    if (currentPin !== undefined && currentPin !== pin) throw new Error("已有 ECS SSH 主机公钥与本次登记不同");
    const remotePort = remotePortFor(localPort, requestedPort, profile?.remotePort);
    await sshPublicKey(paths, false);
    const certificate = await workstationCertificate(paths, false);
    await ensureTargetPort(remotePort, async () => await appStatus(remotePort, { proxySecret, certificate }) === "可用");
    await beforeWrite?.(!!existing || !!profile || currentPin !== undefined);
    if (!existing) await writeNew(paths.binding, JSON.stringify(binding) + "\n");
    if (currentPin === undefined) await writeNew(pinPath, pin);
    if (!profile) await writeNew(paths.profile, JSON.stringify({ publicOrigin: binding.publicOrigin, remotePort, proxySecret }) + "\n");
    if (!beforeWrite) return await tunnelState(paths, binding, remotePort, proxySecret, certificate);
  } finally {
    unlock();
  }
}

export function savePairingEnrollment(paths: Paths, enrollment: Enrollment, port: number,
  beforeWrite: (alreadyConfigured: boolean) => Promise<void>) {
  return saveEnrollment(paths, enrollment, port, beforeWrite);
}

export async function importEnrollment(paths: Paths, input: AsyncIterable<Buffer> = process.stdin, requestedPort?: number) {
  return (await saveEnrollment(paths, await readEnrollment(input), requestedPort))!;
}

export async function discardPairingEnrollment(paths: Paths, { proxySecret, hostKey, ...expected }: Enrollment, remotePort: number,
  deactivate: () => Promise<void>) {
  const unlock = await lockEnrollment(paths);
  try {
    const binding = await readBinding(paths, true);
    const profile = readProfile(paths, expected, true);
    const pinPath = join(paths.dir, pinName);
    const pin = await privateFile(pinPath, true);
    if ((binding && Object.entries(expected).some(([key, value]) => binding[key as keyof Binding] !== value)) ||
        (profile && (profile.proxySecret !== proxySecret || profile.remotePort !== remotePort)) ||
        (pin !== undefined && pin !== `${hostAlias} ${hostKey}\n`)) {
      throw new Error("本机配置已变化，需要人工核对绑定");
    }
    for (const filename of [paths.profile, pinPath, paths.binding]) await requireUnaliasedPairingFile(filename);
    await deactivate();
    for (const filename of [paths.profile, pinPath, paths.binding]) await requireUnaliasedPairingFile(filename);
    await rm(paths.profile, { force: true });
    await rm(pinPath, { force: true });
    await rm(paths.binding, { force: true });
  } finally {
    unlock();
  }
}

export function pairingIdentity(material: { publicKey: string; certificate: string }): PairingIdentity {
  return { ssh: digest(material.publicKey), tls: digest(material.certificate) };
}

async function readIdentityCertificate(directory: string) {
  const input = await open(join(directory, certificateName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await input.stat();
    if (!info.isFile() || (info.uid !== owner && info.uid !== 0) || info.mode & 0o022 || !info.size || info.size > 16_384) {
      throw new Error("工作机证书文件需要人工核对");
    }
    // A retired identity can be archived even when its certificate has expired.
    const certificate = await input.readFile();
    new X509Certificate(certificate);
    return certificate;
  } finally {
    await input.close();
  }
}

export async function readPairingIdentity(paths: Paths) {
  return pairingIdentity({ publicKey: await sshPublicKey(paths, false),
    certificate: (await readIdentityCertificate(paths.dir)).toString("utf8") });
}

export async function archivePairingIdentity(paths: Paths, id: string, expected: PairingIdentity) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("工作机申请标识无效");
  const unlock = await lockEnrollment(paths);
  try {
    if (await optionalLstat(paths.binding) || await optionalLstat(paths.profile) || await optionalLstat(join(paths.dir, pinName))) {
      throw new Error("本机已有其他远程配置");
    }
    const archived = join(paths.dir, "retired-" + id);
    await mkdir(archived, { recursive: true, mode: 0o700 });
    const archivePaths = { ...paths, dir: archived };
    await ensureState(archivePaths, false);
    async function source(name: string) {
      const current = await optionalLstat(join(paths.dir, name));
      const previous = await optionalLstat(join(archived, name));
      if (!!current === !!previous) throw new Error("工作机密钥归属需要人工核对");
      return previous ? archived : paths.dir;
    }
    const sshDir = await source(keyName);
    const certDir = await source(certificateName);
    const keyDir = await source(tlsKeyName);
    const publicKey = await sshPublicKey({ ...paths, dir: sshDir }, false);
    const cert = await readIdentityCertificate(certDir);
    const tlsKey = await privateFile(join(keyDir, tlsKeyName));
    if (!tlsKey || digest(publicKey) !== expected.ssh || digest(cert) !== expected.tls ||
        !new X509Certificate(cert).checkPrivateKey(createPrivateKey(tlsKey))) {
      throw new Error("工作机身份已发生变化");
    }
    for (const [name, dir] of [[keyName, sshDir], [certificateName, certDir], [tlsKeyName, keyDir]]) {
      if (dir !== archived) await rename(join(dir, name), join(archived, name));
    }
  } finally {
    unlock();
  }
}

export async function choosePairingPort(paths: Paths) {
  const localPort = await readLocalPort(paths.config);
  for (const port of [defaultRemotePort, 0]) {
    if (port === localPort) continue;
    const bound = await new Promise<number | undefined>((resolve, reject) => {
      const listener = createServer();
      listener.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EADDRINUSE") resolve(undefined);
        else reject(error);
      });
      listener.listen(port, "127.0.0.1", () => {
        const address = listener.address();
        const selected = typeof address === "object" && address?.port || undefined;
        listener.close(error => error ? reject(error) : resolve(selected));
      });
    });
    if (bound && bound !== localPort) return bound;
  }
  throw new Error("未找到可用的工作机远程端口");
}
