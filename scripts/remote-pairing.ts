import { filterPrivateEnvironment } from "../src/tools/tool-environment.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { addAbortListener } from "node:events";
import type { LookupAddress } from "node:dns";
import { open, rename, rm, writeFile } from "node:fs/promises";
import { request, type RequestOptions } from "node:https";
import { BlockList, type LookupFunction } from "node:net";
import { hostname as localHostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { archivePairingIdentity, choosePairingPort, discardPairingEnrollment, pairingIdentity, prepareEnrollment,
  readPairingIdentity, requireUnaliasedPairingFile, savePairingEnrollment, validateEnrollment,
  type Enrollment, type PairingIdentity } from "./remote-enrollment.ts";
import { installTunnelSupervisor, stopInstalledTunnelSupervisor } from "./remote-supervisor.ts";
import { appStatus, command, control, ensureState, hostAlias, keyName, normalizeOrigin, optionalLstat, pairingFingerprint,
  pairingRevocationFile, pinName, privateFile, readBinding, readPairingRevocation, readProfile, validPort,
  type PairingRevocation, type Paths } from "./remote-runtime.ts";
import { loadRemoteCertificate } from "../src/remote-config.ts";

const randomHex = (bytes: number) => randomBytes(bytes).toString("hex");
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const hex32 = /^[a-f0-9]{32}$/;
const hex64 = /^[a-f0-9]{64}$/;
const instancePattern = /^ws-[a-f0-9]{12}$/;
const signatureNamespace = "windrose-pairing-v2";
const remoteEntrypoint = fileURLToPath(new URL("./remote.ts", import.meta.url));
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix);
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

function parseInvitation(value: unknown) {
  const match = typeof value === "string" && value.length <= 512
    ? /^windrose-invite-v1\s+(https:\/\/[^\s]+)\s+([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(value.trim())
    : null;
  if (!match || normalizeOrigin(match[1]) !== match[1]) throw new Error("请输入有效的工作机邀请码");
  return { origin: match[1], invite: { id: match[2], secret: match[3] } };
}

export type PairingRequest = (origin: string, operation: "start" | "prove" | "status" | "cancel",
  credential: string, payload: Record<string, string>, signal: AbortSignal) => Promise<Record<string, unknown>>;

export class PairingApplicationMissing extends Error {}

async function requestEcs(origin: string, path: string, credential: string, signal: AbortSignal, limit: number, data?: string)
  : Promise<Record<string, unknown>> {
  const { hostname } = new URL(normalizeOrigin(origin));
  signal.throwIfAborted();
  let cancellation: ReturnType<typeof addAbortListener> | undefined;
  const addresses = await Promise.race([
    lookup(hostname, { all: true, order: "verbatim" }),
    new Promise<never>((_, reject) => { cancellation = addAbortListener(signal, () => reject(signal.reason)); }),
  ]).finally(() => cancellation?.[Symbol.dispose]());
  const targets = publicPairingAddresses(addresses);
  if (!targets.length) throw new Error("ECS 绑定域名未解析到公网地址");
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      hostname, servername: hostname, agent: false, rejectUnauthorized: true, autoSelectFamily: true,
      lookup: pinnedPairingLookup(targets),
      method: data === undefined ? "GET" : "POST", path, signal,
      headers: { Host: hostname, Authorization: "Bearer " + credential, Accept: "application/json",
        ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }) },
    };
    const outgoing = request(options, response => {
      if (![200, 404].includes(response.statusCode ?? 0) ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] ?? "")) {
        response.destroy();
        reject(new Error("ECS 绑定接口暂不可用"));
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) response.destroy(new Error("ECS 响应过大"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        try {
          const reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!reply || typeof reply !== "object" || Array.isArray(reply)) throw new Error();
          if (response.statusCode === 200) resolve(reply);
          else reject(path === "/api/pairing" && reply.error === "找不到工作机申请" ?
            new PairingApplicationMissing("ECS 找不到本次申请") : new Error("ECS 绑定接口暂不可用"));
        } catch {
          reject(new Error("ECS 绑定响应无效"));
        }
      });
    });
    outgoing.on("error", reject);
    outgoing.end(data);
  });
}

export const requestPairing: PairingRequest = (origin, operation, credential, payload, shutdown) => {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(operation === "status" || operation === "cancel" ? 123_000 : 12_000)]);
  return requestEcs(origin, "/api/pairing", credential, signal, 12_288, JSON.stringify({ ...payload, action: operation }));
};

async function checkDeviceDirectory(origin: string, token: string, instanceId: string, shutdown: AbortSignal) {
  const { instances } = await requestEcs(origin, "/api/instances", token,
    AbortSignal.any([shutdown, AbortSignal.timeout(12_000)]), 512 * 1024);
  return Array.isArray(instances) && instances.some(item => item?.id === instanceId && typeof item.name === "string");
}

export function publicPairingAddresses(addresses: LookupAddress[]) {
  return addresses.filter(({ address, family }) => family === 4 ? !blocked.check(address) :
    family === 6 && publicV6.check(address, "ipv6") && !blocked.check(address, "ipv6"));
}

export function pinnedPairingLookup(addresses: LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

type WorkingPhase = "starting" | "pending-approval" | "authorized" | "pending-tunnel" | "cancelling";
type Phase = WorkingPhase | "ready" | "cancelled" | "expired";
type Invite = { id: string; secret: string };
type Pairing = { id: string; name: string; origin: string; secret: string; invite?: Invite; accessToken?: string; proofPending?: true; port: number;
  state: Phase; enrollment?: Enrollment; instanceId?: string; identity?: PairingIdentity; rotateIdentity?: boolean };

function readPairing(value: string): Pairing {
  const state = JSON.parse(value) as Pairing | null;
  if (!state || typeof state.id !== "string" || !hex32.test(state.id) || typeof state.secret !== "string" ||
      !hex64.test(state.secret) ||
      (state.accessToken !== undefined && (typeof state.accessToken !== "string" || !hex64.test(state.accessToken))) ||
      (state.invite !== undefined && (!state.invite || !hex32.test(state.invite.id) || !hex64.test(state.invite.secret) || !state.accessToken)) ||
      (state.proofPending !== undefined && (state.proofPending !== true || state.state !== "starting" || !state.invite)) ||
      typeof state.name !== "string" || !validPort(state.port) || typeof state.origin !== "string" ||
      normalizeOrigin(state.origin) !== state.origin ||
      !["starting", "pending-approval", "authorized", "pending-tunnel", "cancelling", "ready", "cancelled", "expired"].includes(state.state) ||
      (state.identity && (!hex64.test(state.identity.ssh) || !hex64.test(state.identity.tls))) ||
      (state.rotateIdentity && (state.state !== "cancelled" || !state.identity)) ||
      (state.state === "ready" && (typeof state.instanceId !== "string" || !instancePattern.test(state.instanceId) || !state.enrollment))) {
    throw new Error("无法读取本机绑定申请");
  }
  if (state.enrollment && validateEnrollment(state.enrollment).publicOrigin !== state.origin) throw new Error("本机绑定申请来源不一致");
  return state;
}

export async function inspectManagedPairing(
  paths: Paths,
  profile: Parameters<typeof pairingFingerprint>[0] | undefined,
): Promise<{ owner: "cli" | "pairing" | "unknown"; cancelUnimported: boolean }> {
  const filename = join(paths.dir, "pairing.json");
  const cli = { owner: "cli", cancelUnimported: false } as const;
  try {
    if (!await optionalLstat(filename)) return cli;
    await ensureState(paths, false);
    const contents = await privateFile(filename);
    const { id, port, enrollment, state } = readPairing(contents!);
    if (state === "expired" || state === "cancelled") return cli;
    if (!enrollment) return { owner: state === "pending-tunnel" ? "unknown" : "cli", cancelUnimported: state === "cancelling" };
    if (profile && enrollmentFingerprint({ id, port, enrollment }) !== pairingFingerprint(profile)) return cli;
    const owner = state === "pending-tunnel" || state === "ready" || state === "cancelling" ? "pairing" : "unknown";
    return { owner, cancelUnimported: false };
  } catch {
    return { owner: "unknown", cancelUnimported: false };
  }
}

export type PairingBinding = { id: string; enrollment: Enrollment; port: number };

function enrollmentFingerprint({ enrollment, port }: PairingBinding) {
  return pairingFingerprint({ publicOrigin: enrollment.publicOrigin, proxySecret: enrollment.proxySecret, remotePort: port });
}

export async function requireCurrentPairingBinding(paths: Paths, expected: PairingBinding) {
  const { hostKey, proxySecret, ...fields } = expected.enrollment;
  const binding = await readBinding(paths);
  const profile = readProfile(paths, binding);
  const pin = await privateFile(join(paths.dir, pinName));
  const saved = readPairing((await privateFile(join(paths.dir, "pairing.json")))!);
  if (saved.id !== expected.id || saved.port !== expected.port || !saved.enrollment ||
      (saved.state !== "pending-tunnel" && saved.state !== "ready") ||
      Object.entries(expected.enrollment).some(([key, value]) => saved.enrollment![key as keyof Enrollment] !== value) ||
      !profile || profile.proxySecret !== proxySecret || profile.remotePort !== expected.port ||
      Object.entries(fields).some(([key, value]) => binding[key as keyof typeof binding] !== value) ||
      pin !== `${hostAlias} ${hostKey}\n` ||
      await readPairingRevocation(paths, enrollmentFingerprint(expected))) {
    throw new Error("工作机磁盘配置与本次网页绑定不匹配");
  }
  return { binding, profile };
}

export async function readPairingTunnelBinding(paths: Paths, id: string): Promise<PairingBinding> {
  const saved = readPairing((await privateFile(join(paths.dir, "pairing.json")))!);
  if (saved.id !== id || !saved.enrollment) throw new Error("工作机磁盘配置与本次网页绑定不匹配");
  return { id, port: saved.port, enrollment: saved.enrollment };
}

async function savePairing(filename: string, state: Pairing | PairingRevocation) {
  const temporary = filename + ".tmp-" + randomHex(8);
  try {
    await writeFile(temporary, JSON.stringify(state) + "\n", { flag: "wx", mode: 0o600, flush: true });
    await requireUnaliasedPairingFile(filename);
    await rename(temporary, filename);
    const directory = await open(dirname(filename), "r");
    try { await directory.sync(); }
    finally { await directory.close(); }
  } finally {
    await rm(temporary, { force: true });
  }
}

type Materials = { name: string; publicKey: string; certificate: string; inviteId: string; accessHash: string };

export function pairingChallenge(origin: string, id: string, challenge: string, materials: Materials) {
  return [signatureNamespace, origin, id, challenge, digest(materials.name), digest(materials.publicKey),
    digest(materials.certificate), materials.inviteId, materials.accessHash, ""].join("\n");
}

type Reachability = "checking" | "online" | "syncing" | "unverified";

const suggestedName = [...localHostname().split(".")[0].replace(/[\x00-\x1f\x7f]/g, "").trim()].slice(0, 80).join("") || "工作机";

function localStatus(state: Pairing | undefined, allowed: boolean, origin: string | undefined, retrying: boolean, connection: Reachability,
  canRestart = false, cleanupPending = false, portConflict = false, directoryReady = false) {
  if (!state) return allowed ? { state: "idle", name: suggestedName } : { state: "unavailable", origin };
  if (cleanupPending) return { state: "withdrawn", origin: state.origin };
  if (state.state === "cancelling") return { state: state.state, origin: state.origin, committed: Boolean(state.instanceId) };
  if (state.state === "ready") {
    return { state: "ready", connection, origin: state.origin, directoryReady,
      ...(!state.accessToken || connection === "online" ? { workstationUrl: state.origin + "/w/" + state.instanceId + "/" } : {}) };
  }
  const canAbandon = state.state === "pending-tunnel" && Boolean(state.enrollment) && portConflict ||
    allowed && !state.enrollment && ["starting", "authorized", "pending-approval"].includes(state.state);
  if (canRestart) return { state: state.state, origin: state.origin, canRestart: true, canAbandon };
  return { state: state.state, origin: state.origin, retrying, canAbandon,
    ...(state.state === "cancelled" || state.state === "expired" ? { name: suggestedName } : {}),
    ...(portConflict ? { portConflict } : {}) };
}

export type RemotePairingOptions = {
  paths: Paths; origin?: string; isAvailable?: () => boolean; recoveryOnly?: boolean;
  activate: (binding: PairingBinding) => Promise<void>; deactivate: (id: string) => Promise<void>; transport?: PairingRequest;
  isListening?: (id: string) => boolean;
  checkDirectory?: typeof checkDeviceDirectory;
};

export function createRemotePairing(options: RemotePairingOptions) {
  const { paths, origin, isAvailable, recoveryOnly, activate, deactivate, isListening,
    transport = requestPairing, checkDirectory = checkDeviceDirectory } = options;
  const filename = join(paths.dir, "pairing.json");
  const shutdown = new AbortController();
  let state: Pairing | undefined;
  let retrying = false;
  let missing = false;
  let loaded: Promise<void> | undefined;
  let mutation: Promise<void> | undefined;
  let running: Promise<void> | undefined;
  let currentRequest: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let foreground: ChildProcess | undefined;
  let foregroundExit: Promise<void> | undefined;
  let fallback: AbortController | undefined;
  let tunnelStarted = false;
  let listenerActive = false;
  let revocation: PairingRevocation | undefined;
  let revocationPersisted = false;
  let portConflict = false;
  let connection: Reachability = "checking";
  let directoryReady = false;

  function load() {
    return loaded ??= (async () => {
      if (!await optionalLstat(filename)) return;
      await ensureState(paths, false);
      const contents = await privateFile(filename);
      const saved = readPairing(contents!);
      const marker = saved.enrollment && await readPairingRevocation(paths,
        enrollmentFingerprint({ id: saved.id, port: saved.port, enrollment: saved.enrollment }));
      state = saved;
      revocation = marker;
      revocationPersisted = Boolean(revocation);
      schedule();
    })().catch(error => {
      loaded = undefined;
      throw error;
    });
  }

  async function save(next: Pairing) {
    await savePairing(filename, next);
    state = next;
  }

  async function runFallback(pairingId: string, signal: AbortSignal) {
    while (!signal.aborted) {
      foreground = spawn(process.execPath, [remoteEntrypoint, "run", "--pairing-id", pairingId], {
        env: { ...filterPrivateEnvironment(), WINDROSE_CONFIG: paths.config }, stdio: "ignore",
      });
      const child = foreground;
      foregroundExit = new Promise<void>(resolve => {
        child.once("error", () => resolve());
        child.once("exit", () => resolve());
      });
      await foregroundExit;
      foreground = undefined;
      await delay(10_000, undefined, { signal }).catch(() => {});
    }
  }

  async function stopFallback() {
    fallback?.abort();
    fallback = undefined;
    if (foreground) {
      const child = foreground;
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      await foregroundExit;
      clearTimeout(force);
    }
  }

  async function startTunnel(pairingId: string) {
    if (tunnelStarted) return;
    const supervisor = await installTunnelSupervisor(paths, { signal: shutdown.signal, pairingId }).catch(() => undefined);
    shutdown.signal.throwIfAborted();
    if (!supervisor) {
      fallback = new AbortController();
      void runFallback(pairingId, AbortSignal.any([fallback.signal, shutdown.signal]));
    }
    tunnelStarted = true;
  }

  async function openRemote({ id, port, enrollment }: Pairing) {
    if (!enrollment) throw new Error("缺少工作机绑定");
    if (!(isListening?.(id) ?? listenerActive)) {
      await activate({ id, port, enrollment });
      listenerActive = true;
    }
    await startTunnel(id);
  }

  async function stopOwnedResources(pairing: Pairing) {
    const stopped = await Promise.allSettled([stopFallback(), stopInstalledTunnelSupervisor(paths, pairing.id), deactivate(pairing.id)]);
    listenerActive = false;
    tunnelStarted = false;
    for (const result of stopped) if (result.status === "rejected") throw result.reason;
  }

  async function finishTerminal(pairing: Pairing, phase: unknown) {
    if (phase !== "expired" && phase !== "cancelled") return false;
    directoryReady = false;
    const rotateIdentity = pairing.enrollment !== undefined && phase === "cancelled";
    if (pairing.enrollment) {
      const fingerprint = enrollmentFingerprint({ id: pairing.id, port: pairing.port, enrollment: pairing.enrollment });
      if (revocation?.id !== pairing.id || revocation.fingerprint !== fingerprint) {
        revocation = { id: pairing.id, fingerprint, phase };
        revocationPersisted = false;
      }
      const record = revocation;
      const stopped = await Promise.allSettled([
        stopOwnedResources(pairing),
        revocationPersisted ? undefined : savePairing(pairingRevocationFile(paths, fingerprint), record)
          .then(() => { revocationPersisted = true; }),
      ]);
      for (const result of stopped) if (result.status === "rejected") throw result.reason;
      await discardPairingEnrollment(paths, pairing.enrollment, pairing.port, async () => {});
    }
    const identity = rotateIdentity ? pairing.identity ?? await readPairingIdentity(paths) : pairing.identity;
    await save({ ...pairing, state: phase, enrollment: undefined, invite: undefined, accessToken: undefined,
      proofPending: undefined, rotateIdentity, identity });
    return true;
  }

  async function verifyConnection(pairing: Pairing, signal: AbortSignal): Promise<Reachability> {
    if (!(isListening?.(pairing.id) ?? listenerActive) || !pairing.enrollment) return "unverified";
    const certificate = loadRemoteCertificate(join(paths.dir, "workstation.crt"));
    const backend = await appStatus(pairing.port, { certificate, proxySecret: pairing.enrollment.proxySecret });
    if (backend !== "可用") return "unverified";
    return (await control(paths, pairing.enrollment, ["check"], undefined, undefined, signal)).ok ? "online" : "unverified";
  }

  async function verifyDirectory(pairing: Pairing, signal: AbortSignal) {
    if (!directoryReady && pairing.accessToken && pairing.instanceId) {
      try {
        const ready = await checkDirectory(pairing.origin, pairing.accessToken, pairing.instanceId, signal);
        if (!signal.aborted) directoryReady = ready;
      } catch {
        // A failed directory check leaves the device connection unavailable until the next check.
      }
    }
  }

  async function verifyReady(pairing: Pairing, signal: AbortSignal) {
    const [, inbound] = await Promise.allSettled([verifyDirectory(pairing, signal), openRemote(pairing)]);
    signal.throwIfAborted();
    if (inbound.status === "rejected") throw inbound.reason;
    connection = pairing.accessToken && !directoryReady ? "syncing" : await verifyConnection(pairing, signal);
  }

  async function prove(pairing: Pairing, signal: AbortSignal) {
    if (!pairing.invite || !pairing.accessToken) throw new PairingApplicationMissing();
    const prepared = await prepareEnrollment(paths, await choosePairingPort(paths), { unbound: true });
    signal.throwIfAborted();
    const materials = { name: pairing.name, ...prepared, inviteId: pairing.invite.id, accessHash: digest(pairing.accessToken) };
    const allocated = await transport(pairing.origin, "start", pairing.secret,
      { id: pairing.id, ...materials, inviteSecret: pairing.invite.secret }, signal);
    signal.throwIfAborted();
    if (await finishTerminal(pairing, allocated.state)) return;
    if (typeof allocated.challenge !== "string" || !hex64.test(allocated.challenge)) throw new Error("ECS 绑定挑战无效");
    const result = await command("ssh-keygen", ["-Y", "sign", "-f", join(paths.dir, keyName), "-n", signatureNamespace], {
      input: pairingChallenge(pairing.origin, pairing.id, allocated.challenge, materials), signal,
    });
    if (!result.ok || !result.stdout.startsWith("-----BEGIN SSH SIGNATURE-----")) throw new Error("无法签署绑定申请");
    signal.throwIfAborted();
    if (!pairing.proofPending) {
      // Proof can authorize the invitation before its reply reaches us.
      await save({ ...pairing, proofPending: true });
      if (signal.aborted) await save(pairing);
    }
    signal.throwIfAborted();
    const resultState = await transport(pairing.origin, "prove", pairing.secret, { id: pairing.id, signature: result.stdout }, signal);
    signal.throwIfAborted();
    if (await finishTerminal(pairing, resultState.state)) return;
    if (resultState.state !== "pending-tunnel") {
      throw new Error("ECS 未确认绑定申请");
    }
    await save({ ...pairing, state: "authorized", invite: undefined, proofPending: undefined, identity: pairingIdentity(prepared) });
  }

  async function advance(signal: AbortSignal) {
    const pairing = state;
    if (!pairing || pairing.state === "cancelled" || pairing.state === "expired" || !(isAvailable?.() ?? true)) return;
    if (pairing.state === "starting") {
      await prove(pairing, signal);
      return;
    }
    if (pairing.enrollment && revocation?.id === pairing.id &&
        revocation.fingerprint === enrollmentFingerprint({ id: pairing.id, port: pairing.port, enrollment: pairing.enrollment })) {
      await finishTerminal(pairing, revocation.phase);
      return;
    }
    const cancelling = pairing.state === "cancelling";
    const reply = await transport(pairing.origin, cancelling && !pairing.instanceId ? "cancel" : "status", pairing.secret, { id: pairing.id }, signal);
    signal.throwIfAborted();
    if (cancelling && reply.state === "absent" && !pairing.enrollment && !pairing.instanceId) {
      await finishTerminal(pairing, "cancelled");
      return;
    }
    if (await finishTerminal(pairing, reply.state)) return;
    if (cancelling) {
      if (reply.state !== "ready" || typeof reply.instanceId !== "string" || !instancePattern.test(reply.instanceId) ||
          pairing.instanceId && pairing.instanceId !== reply.instanceId ||
          pairing.enrollment && pairing.enrollment.relayUser !== "windrose-" + reply.instanceId) {
        throw new Error("ECS 取消结果待确认");
      }
      if (!pairing.instanceId) await save({ ...pairing, instanceId: reply.instanceId });
      return;
    }
    if (pairing.state === "ready") {
      if (reply.state !== "ready" || reply.instanceId !== pairing.instanceId || !pairing.enrollment) {
        throw new Error("ECS 未能确认已登记工作机");
      }
      await verifyReady(pairing, signal);
      return;
    }
    if (reply.state === "pending-approval") return;
    if (reply.state === "pending-tunnel") {
      if (reply.binding === undefined) return;
      const enrollment = validateEnrollment(reply.binding);
      if (enrollment.publicOrigin !== pairing.origin) throw new Error("ECS 返回了不同的入口");
      if (pairing.enrollment && JSON.stringify(pairing.enrollment) !== JSON.stringify(enrollment)) {
        throw new Error("ECS 返回了不同的绑定");
      }
      const port = pairing.enrollment ? pairing.port : await choosePairingPort(paths);
      if (isListening?.(pairing.id) ?? listenerActive) return;
      await savePairingEnrollment(paths, enrollment, port, async existing => {
        signal.throwIfAborted();
        if (existing && !pairing.enrollment) throw new Error("当前工作机已有远程配置");
        await save({ ...pairing, state: "pending-tunnel", enrollment, port });
      });
      await openRemote({ ...pairing, enrollment, port });
      return;
    }
    if (reply.state === "ready" && pairing.enrollment && typeof reply.instanceId === "string" &&
        instancePattern.test(reply.instanceId) && pairing.enrollment.relayUser === "windrose-" + reply.instanceId) {
      const registered = { ...pairing, state: "ready" as const, instanceId: reply.instanceId };
      await save(registered);
      await verifyReady(registered, signal);
      return;
    }
    throw new Error("ECS 绑定状态无效");
  }

  function canContinue(pairing: Pairing | undefined) {
    return pairing && pairing.state !== "expired" && pairing.state !== "cancelled" &&
      (!recoveryOnly || Boolean(pairing.enrollment) || pairing.state === "cancelling");
  }

  function schedule(wait = 0) {
    if (!canContinue(state) || shutdown.signal.aborted || timer || running || mutation || missing) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (mutation) return;
      const controller = new AbortController();
      currentRequest = controller;
      running = advance(AbortSignal.any([shutdown.signal, controller.signal])).then(() => {
        retrying = false;
        portConflict = false;
      }, error => {
        if (controller.signal.aborted || shutdown.signal.aborted) return;
        if (state?.state === "ready") connection = "unverified";
        portConflict = state?.state === "pending-tunnel" && (error as NodeJS.ErrnoException).code === "EADDRINUSE";
        missing = error instanceof PairingApplicationMissing && Boolean(state && !state.enrollment &&
          ["starting", "authorized", "pending-approval"].includes(state.state));
        retrying = !missing;
      }).finally(() => {
        currentRequest = undefined;
        running = undefined;
        if (state) {
          const registered = state.state === "ready" && (!state.accessToken || directoryReady) && (!retrying || tunnelStarted);
          schedule(state.enrollment && revocation?.id === state.id ? 6000 :
            registered || state.state === "cancelling" && state.instanceId ? 60_000 : retrying ? 6000 : 2500);
        }
      });
    }, wait).unref();
  }

  async function canStart() {
    return !recoveryOnly && (isAvailable?.() ?? true) && !await optionalLstat(paths.binding) &&
      !await optionalLstat(paths.profile) && !await optionalLstat(join(paths.dir, pinName));
  }

  async function getStatus() {
    await load();
    if (recoveryOnly && !canContinue(state)) return { state: "unavailable", origin };
    const allowed = await canStart();
    return localStatus(state, allowed, origin, retrying, connection, missing && allowed,
      Boolean(state?.enrollment && revocation?.id === state.id), portConflict, directoryReady);
  }

  async function change(action: () => Promise<void>, interrupt = false, shouldChange?: () => boolean) {
    await load();
    // Recheck after existing operations settle, before disturbing a scheduled retry.
    // A non-interrupting no-op must leave the scheduler free to retain its backoff.
    while (mutation || (!interrupt && running)) await (mutation ?? running)!.catch(() => {});
    shutdown.signal.throwIfAborted();
    if (shouldChange && !shouldChange()) return;
    mutation = (async () => {
      clearTimeout(timer);
      timer = undefined;
      if (interrupt && state && !state.enrollment) currentRequest?.abort();
      await running;
      shutdown.signal.throwIfAborted();
      await action();
    })();
    try { await mutation; }
    finally {
      mutation = undefined;
      schedule();
    }
  }

  async function newApplication(target: string, name: string, invite: Invite) {
    if (!await canStart()) throw new Error("当前工作机已有远程配置或无法绑定");
    await ensureState(paths, true);
    const port = await choosePairingPort(paths);
    await requireUnaliasedPairingFile(filename);
    if (state?.rotateIdentity && state.identity) await archivePairingIdentity(paths, state.id, state.identity);
    await save({ id: randomHex(16), secret: randomHex(32), accessToken: randomHex(32), invite,
      port, name, origin: target, state: "starting" });
    retrying = false;
    missing = false;
  }

  async function cancelApplication(pairing: Pairing) {
    if (pairing.state === "starting" && pairing.invite && !pairing.proofPending) {
      await finishTerminal(pairing, "cancelled");
      return;
    }
    await save({ ...pairing, state: "cancelling", invite: undefined, proofPending: undefined });
  }

  return {
    open() {
      void load().catch(() => { retrying = true; });
    },
    get: getStatus,
    deviceConnection() {
      if (directoryReady && state?.state === "ready" && state.accessToken && revocation?.id !== state.id) {
        return { origin: state.origin, token: state.accessToken };
      }
    },
    async start(input: unknown) {
      await change(async () => {
        if (!await canStart()) throw new Error("当前工作机已有远程配置或无法绑定");
        const value = input as { name?: unknown; invite?: unknown } | null;
        const requestedName = value?.name;
        if (requestedName !== undefined && (typeof requestedName !== "string" ||
            [...requestedName.trim()].length > 80 || /[\x00-\x1f\x7f]/.test(requestedName))) {
          throw new Error("请检查工作机名称");
        }
        const invitation = parseInvitation(value?.invite);
        await newApplication(invitation.origin, requestedName?.trim() || suggestedName, invitation.invite);
      }, false, () => !state || state.state === "expired" || state.state === "cancelled");
      return getStatus();
    },
    async restart() {
      await change(async () => {
        if (!missing || !state || state.enrollment ||
            !["starting", "authorized", "pending-approval"].includes(state.state)) {
          throw new Error("当前绑定申请无法重新发起");
        }
        await cancelApplication(state);
        missing = false;
      }, true);
      return getStatus();
    },
    async abandon() {
      await change(async () => {
        const pendingTunnel = state?.state === "pending-tunnel" && Boolean(state.enrollment) && portConflict;
        if (!state || revocation?.id === state.id ||
            (!pendingTunnel && (state.enrollment || !["starting", "authorized", "pending-approval"].includes(state.state) || !await canStart()))) {
          throw new Error("已导入的工作机绑定无法撤回申请");
        }
        await cancelApplication(state);
        retrying = false;
        portConflict = false;
        missing = false;
      }, true);
      return getStatus();
    },
    async close() {
      shutdown.abort();
      clearTimeout(timer);
      await mutation?.catch(() => {});
      await running;
      await stopFallback();
    },
  };
}
