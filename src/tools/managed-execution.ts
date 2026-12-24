import { processProbeEnvironment } from "./tool-environment.ts";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { isDeepStrictEqual, promisify } from "node:util";

export const executionTokenVariable = "WINDROSE_EXECUTION_TOKEN";
const executionTokenPrefix = Buffer.from(`${executionTokenVariable}=`);
export const stopGraceMs = 500;
export const stopCleanupBudgetMs = 3000;
const listProcesses = promisify(execFile);

export function supportsManagedProcessIdentity(nodeVersion = process.versions.node, platform = process.platform) {
  const [major = 0, minor = 0] = nodeVersion.split(".").map(Number);
  if (platform === "linux") return major >= 26;
  if (platform === "darwin") return major > 26 || (major === 26 && minor >= 9);
  return false;
}

export type ManagedProcess = { pid: number; group: number; started: string; boot?: string; parent?: number; session?: number; uid?: number; effectiveUid?: number; blockingOnly?: true; confirmedOwner?: true; ledGroup?: true; unresolved?: true; exitedGroupLeader?: true };
type ProcessListing = { pid: number; parent: number; group: number; uid: number; zombie: boolean; session?: number };
type Relation = { pid: number; fromListing: boolean };
type RelationIndex = { children: Map<number, Relation[]>; members: Map<number, Relation[]> };
export type ManagedSnapshot = {
  matches: Map<string, ManagedProcess[]>;
  identities: Map<number, ManagedProcess>;
  unreadable: Set<number>;
  ambiguousMatches?: Map<string, ManagedProcess[]>;
  processes?: Map<number, ProcessListing>;
  presentGroups?: Set<number>;
  boot?: string;
  /** Children whose relation to an anchor was proved natively, keyed by anchor PID. Bound to full identities. */
  verifiedLinks?: Map<number, ManagedProcess[]>;
  groupObservations?: Map<number, Set<number>>;
  partial?: true;
  exited?: Set<number>;
  relations?: RelationIndex;
};
type ReadIdentity = ManagedProcess & { zombie: boolean };

export function sameManagedProcess(left: ManagedProcess, right: ManagedProcess) {
  return left.pid === right.pid && left.started === right.started && left.boot === right.boot;
}

function identityScheme(identity: ManagedProcess) {
  if (/^u:\d+$/.test(identity.started)) return "unique";
  if (/^\d+$/.test(identity.started)) return "monotonic";
  if (/^\d+:\d+$/.test(identity.started)) return "wall";
}

export function compareManagedProcess(recorded: ManagedProcess, current: ManagedProcess): "same" | "replaced" | "unknown" {
  if (!recorded.started || !current.started) return "unknown";
  if (sameManagedProcess(recorded, current)) return "same";
  if (!recorded.boot || !current.boot) return "unknown";
  if (recorded.boot !== current.boot) return "replaced";
  const scheme = identityScheme(recorded);
  return scheme && scheme === identityScheme(current) ? "replaced" : "unknown";
}

function startOrder(identity: ManagedProcess) {
  const scheme = identityScheme(identity);
  if (scheme === "unique") return BigInt(identity.started.slice(2));
  if (scheme === "monotonic") return BigInt(identity.started);
  if (scheme === "wall") {
    const [seconds, micros] = identity.started.split(":");
    return BigInt(seconds) * 1_000_000n + BigInt(micros);
  }
}

export function startedBefore(earlier: ManagedProcess, later: ManagedProcess) {
  if (!earlier.boot || earlier.boot !== later.boot || identityScheme(earlier) !== identityScheme(later)) return false;
  const a = startOrder(earlier), b = startOrder(later);
  return a !== undefined && b !== undefined && a < b;
}

function processGone(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function darwinEnvironment(data: Buffer) {
  if (data.length < 5) throw new Error("进程参数格式无效");
  const argc = data.readInt32LE();
  const executableEnd = data.indexOf(0, 4);
  if (executableEnd < 0 || argc < 1 || argc > data.length) throw new Error("进程参数格式无效");
  let offset = executableEnd + 1;
  while (offset < data.length && data[offset] === 0) offset++;
  for (let index = 0; index < argc; index++) {
    const end = data.indexOf(0, offset);
    if (end < 0) throw new Error("进程参数不完整");
    offset = end + 1;
  }
  return data.subarray(offset);
}

async function loadDarwinReader() {
  // Node 26 ships FFI. Platforms without it must leave execution unconfirmed.
  const { dlopen } = await import("node:ffi");
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { arguments: ["buffer", "u32", "buffer", "buffer", "pointer", "u64"], return: "i32" },
    sysctlbyname: { arguments: ["string", "buffer", "buffer", "pointer", "u64"], return: "i32" },
    proc_listpids: { arguments: ["u32", "u32", "buffer", "i32"], return: "i32" },
    proc_pidinfo: { arguments: ["i32", "i32", "u64", "buffer", "i32"], return: "i32" },
    proc_pid_rusage: { arguments: ["i32", "i32", "buffer"], return: "i32" },
  });
  // Darwin sys/proc_info.h: PROC_PIDTBSDINFO and struct proc_bsdinfo on 64-bit macOS.
  const info = Buffer.alloc(136);
  const shortInfo = Buffer.alloc(64);
  const uniqueInfo = Buffer.alloc(56);
  // sys/resource.h: rusage_info_v0, with a monotonic process start time at byte 80.
  const usage = Buffer.alloc(96);
  const mib = Buffer.alloc(12);
  mib.writeInt32LE(1, 0); // CTL_KERN
  mib.writeInt32LE(49, 4); // KERN_PROCARGS2
  const size = Buffer.alloc(8);
  const args = Buffer.alloc(1 << 20);
  size.writeBigUInt64LE(128n);
  const bootBuffer = Buffer.alloc(128);
  const processMib = Buffer.alloc(16);
  const processInfo = Buffer.alloc(648);
  [1, 14, 1].forEach((value, index) => processMib.writeInt32LE(value, index * 4));
  const boot = library.functions.sysctlbyname("kern.bootsessionuuid", bootBuffer, size, 0n, 0n) === 0
    ? bootBuffer.toString("utf8").replace(/\0.*$/, "") || undefined : undefined;
  function uniqueId(pid: number) {
    // PROC_PIDUNIQIDENTIFIERINFO is available in Darwin even for many restricted processes.
    // XNU assigns p_uniqueid from a per-boot increasing counter in kern_fork.c. If the
    // private flavor is unavailable, fall back to the public monotonic rusage value.
    return library.functions.proc_pidinfo(pid, 17, 0n, uniqueInfo, uniqueInfo.length) === uniqueInfo.length
      ? uniqueInfo.readBigUInt64LE(16) : 0n;
  }
  // One identity scheme per worker. A transient failure of the unique ID must read as an
  // unreadable process, never as a different-scheme identity that replaces an authorized one.
  const uniqueIds = uniqueId(process.pid) !== 0n;
  function rusageStart(pid: number) {
    return library.functions.proc_pid_rusage(pid, 0, usage) === 0 ? usage.readBigUInt64LE(80) : 0n;
  }
  const rusageStarts = !uniqueIds && rusageStart(process.pid) > 0n;
  return {
    boot,
    groupMembers(group: number) {
      // PROC_PGRP_ONLY includes zombies. A full buffer cannot prove completeness.
      const pids = Buffer.alloc(1 << 16);
      const bytes = library.functions.proc_listpids(2, group, pids, pids.length);
      if (bytes <= 0 || bytes >= pids.length || bytes % 4) return undefined;
      return Array.from({ length: bytes / 4 }, (_, index) => pids.readInt32LE(index * 4)).filter(pid => pid > 0);
    },
    zombie(pid: number) {
      // macOS proc_pidinfo rejects zombies. KERN_PROC_PID returns their kinfo_proc
      // record (64-bit ABI), with extern_proc.p_stat and p_pid at these offsets.
      processMib.writeInt32LE(pid, 12);
      size.writeBigUInt64LE(BigInt(processInfo.length));
      return library.functions.sysctl(processMib, 4, processInfo, size, 0n, 0n) === 0 &&
        size.readBigUInt64LE() === BigInt(processInfo.length) &&
        processInfo.readInt32LE(40) === pid && processInfo.readUInt8(36) === 5;
    },
    identity(pid: number): ReadIdentity {
      if (uniqueIds) {
        const unique = uniqueId(pid);
        if (unique && library.functions.proc_pidinfo(pid, 13, 0n, shortInfo, shortInfo.length) === shortInfo.length &&
            uniqueId(pid) === unique) {
          return { pid, parent: shortInfo.readUInt32LE(4), boot, group: shortInfo.readUInt32LE(8), uid: shortInfo.readUInt32LE(44), effectiveUid: shortInfo.readUInt32LE(36), started: `u:${unique}`,
            zombie: shortInfo.readUInt32LE(12) === 5 };
        }
        throw new Error("无法读取进程身份");
      }
      if (library.functions.proc_pidinfo(pid, 3, 0n, info, info.length) !== info.length) throw new Error("无法读取进程身份");
      let started = `${info.readBigUInt64LE(120)}:${info.readBigUInt64LE(128)}`;
      if (rusageStarts) {
        const start = rusageStart(pid);
        if (!start) throw new Error("无法读取进程身份");
        started = start.toString();
      }
      return { pid, parent: info.readUInt32LE(16), boot, group: info.readUInt32LE(100), uid: info.readUInt32LE(28), effectiveUid: info.readUInt32LE(20), started,
        zombie: info.readUInt32LE(4) === 5 };
    },
    environment(pid: number) {
      mib.writeInt32LE(pid, 8);
      size.writeBigUInt64LE(BigInt(args.length));
      if (library.functions.sysctl(mib, 3, args, size, 0n, 0n) !== 0) throw new Error("无法读取进程环境");
      return darwinEnvironment(args.subarray(0, Number(size.readBigUInt64LE())));
    },
  };
}

let linuxBoot: string | undefined;
function readLinuxBoot() {
  if (linuxBoot === undefined) {
    try { linuxBoot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(); } catch { linuxBoot = ""; }
  }
  return linuxBoot || undefined;
}
/** Fields of /proc/<pid>/stat after the command name, as in proc(5) from `state` on. */
export function parseLinuxStat(stat: string) {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (!fields[19]) throw new Error("无法读取进程身份");
  return { parent: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), started: fields[19],
    // A leader that called pthread_exit() is shown as Z while other threads keep running.
    // The process has exited only when the zombie leader is the last thread.
    zombie: fields[0] === "Z" && Number(fields[17]) <= 1 };
}

function linuxIdentity(pid: number): ReadIdentity {
  const stat = parseLinuxStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
  const uids = /^Uid:\s+(\d+)\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
  return { pid, ...stat, uid: uids ? Number(uids[1]) : undefined,
    effectiveUid: uids ? Number(uids[2]) : undefined, boot: readLinuxBoot() };
}

function linuxCensusVisible() {
  try {
    const mounts = readFileSync("/proc/self/mountinfo", "utf8").split("\n")
      .map(line => line.split(" - ").map(part => part.split(" ")))
      .filter(([mount]) => mount[4] === "/proc");
    if (mounts.length !== 1) return false;
    const [mount, filesystem] = mounts[0];
    if (!filesystem || filesystem[0] !== "proc" || mount[3] !== "/") return false;
    const options = (mount[5] + "," + filesystem[2]).split(",");
    return !options.some(option => option.startsWith("hidepid=") && !["hidepid=0", "hidepid=off"].includes(option)) &&
      Number(readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0]) === process.pid;
  } catch { return false; }
}

export function linuxGroupMembers(group: number, root = "/proc") {
  // Enumerate afresh: members can join after the census that found the group.
  const members: number[] = [];
  for (const name of readdirSync(root)) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try { stat = readFileSync(`${root}/${name}/stat`, "utf8"); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") continue;
      return undefined;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!fields[2]) return undefined;
    if (Number(fields[2]) === group) members.push(Number(name));
  }
  return members;
}

const linuxReader = {
  get boot() { return readLinuxBoot(); }, identity: linuxIdentity,
  environment: (pid: number) => readFileSync(`/proc/${pid}/environ`),
  groupMembers(group: number) {
    try { return linuxCensusVisible() ? linuxGroupMembers(group) : undefined; } catch { return undefined; }
  },
};
let darwinReader: ReturnType<typeof loadDarwinReader> | undefined;

type ProcessReader = {
  boot?: string;
  identity(pid: number): ReadIdentity;
  environment(pid: number): Buffer;
};

function processReader() {
  if (process.platform === "darwin") return darwinReader ??= loadDarwinReader();
  if (process.platform === "linux") return Promise.resolve(linuxReader);
  throw new Error("工作机平台无法核对进程归属");
}

export async function verifyProcessReader({
  platform = process.platform,
  nodeVersion = process.versions.node,
  loadReader = processReader,
}: {
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  loadReader?: () => Promise<ProcessReader>;
} = {}) {
  if (platform !== "darwin" && platform !== "linux") {
    throw new Error(`工作机仅支持 macOS 与 Linux 平台（当前为 ${platform}）`);
  }
  if (!supportsManagedProcessIdentity(nodeVersion, platform)) {
    throw new Error(platform === "darwin"
      ? `macOS 进程核验需要 Node.js 26.9.0 及以上版本（当前为 ${nodeVersion}）`
      : `Linux 进程核验需要 Node.js 26 及以上版本（当前为 ${nodeVersion}）`);
  }
  try {
    const reader = await loadReader();
    const self = reader.identity(process.pid);
    if (self.zombie || self.pid !== process.pid || !self.boot || !identityScheme(self) ||
      self.uid !== process.getuid?.() || self.effectiveUid !== process.geteuid?.()) {
      throw new Error("工作机自身进程身份核验结果无效");
    }
    if (platform === "darwin") {
      const environment = reader.environment(process.pid);
      if (!Buffer.isBuffer(environment)) throw new Error("工作机自身进程环境读取结果无效");
    }
  } catch (error) {
    throw new Error(platform === "darwin"
      ? "工作机启动失败：macOS 进程核验需要启用 node:ffi（请使用 Node.js 26.9.0 及以上版本，且不要传入 --no-experimental-ffi）"
      : "工作机启动失败：无法读取 Linux /proc 进程身份信息", { cause: error });
  }
}

export async function readManagedProcess(pid: number): Promise<ManagedProcess | undefined> {
  try {
    const { zombie, ...identity } = (await processReader()).identity(pid);
    return zombie ? undefined : identity;
  } catch { return; }
}

function matchedToken(environment: Buffer, tokens: ReadonlySet<string>) {
  if (!environment.includes(executionTokenPrefix)) return;
  const prefix = executionTokenVariable + "=";
  const matches = new Set<string>();
  let count = 0;
  for (const entry of environment.toString("utf8").split("\0")) {
    if (!entry.startsWith(prefix)) continue;
    count++;
    const token = entry.slice(prefix.length);
    if (tokens.has(token)) matches.add(token);
  }
  // Duplicate keys cannot establish ownership. A relevant duplicate is still an unknown,
  // not evidence that the execution has disappeared.
  return count > 1 && matches.size ? matches : matches.values().next().value;
}
function hasAuthority(processIdentity: ManagedProcess) {
  return Boolean(!processIdentity.blockingOnly && processIdentity.boot && identityScheme(processIdentity) &&
    processIdentity.uid !== undefined && processIdentity.uid === process.getuid?.() &&
    processIdentity.effectiveUid !== undefined && processIdentity.effectiveUid === process.geteuid?.());
}

function hasConfirmedOwnership(processIdentity: ManagedProcess) {
  return Boolean(processIdentity.boot && identityScheme(processIdentity) &&
    (hasAuthority(processIdentity) || processIdentity.confirmedOwner));
}

export type ExecutionIdentity = {
  pid: number | null;
  executionToken: string | null;
  rootIdentity?: ManagedProcess | null;
  observedProcesses?: readonly ManagedProcess[];
};

function knownProcesses(execution: ExecutionIdentity) {
  return [...(execution.rootIdentity ? [execution.rootIdentity] : []), ...(execution.observedProcesses ?? [])];
}

// Linux procps reports the session ID; Darwin ps has no SID column (only a session pointer).
const listingColumns = process.platform === "linux" ? "pid=,ppid=,pgid=,ruid=,stat=,sid=" : "pid=,ppid=,pgid=,ruid=,stat=";

export function listing(stdout: string, withSession = process.platform === "linux") {
  const entries = new Map<number, ProcessListing>();
  for (const line of stdout.trim().split("\n")) {
    const [pid, parent, group, uid, state, session] = line.trim().split(/\s+/);
    const item: ProcessListing = { pid: Number(pid), parent: Number(parent), group: Number(group), uid: Number(uid),
      zombie: state?.startsWith("Z") ?? false, ...(withSession && { session: Number(session) }) };
    if (!state || ![item.pid, item.parent, item.group, item.uid, ...(withSession ? [item.session] : [])].every(Number.isSafeInteger)) {
      throw new Error("进程列表格式无效");
    }
    entries.set(item.pid, item);
  }
  if (!entries.has(process.pid)) throw new Error("无法确认进程列表完整性");
  return entries;
}

function executionGroups(execution: ExecutionIdentity) {
  const groups = new Map<number, ManagedProcess | undefined>();
  if (execution.pid !== null && execution.pid > 1 && !execution.rootIdentity) groups.set(execution.pid, undefined);
  for (const process of knownProcesses(execution)) {
    if (process.pid > 1 && (process.group === process.pid || process.ledGroup)) groups.set(process.pid, process);
  }
  return groups;
}

function addNativeRelations(snapshot: ManagedSnapshot, relations: RelationIndex) {
  const { children, members } = relations;
  function index(map: Map<number, Relation[]>, key: number | undefined, relation: Relation) {
    if (!key || key <= 1 || key === relation.pid && map === children) return;
    const list = map.get(key) ?? [];
    list.push(relation);
    map.set(key, list);
  }
  // Both observations are useful, even when differing PPID/PGID readings mean no
  // live relationship can be proved. These edges only preserve blockers.
  for (const row of snapshot.identities.values()) {
    const relation = { pid: row.pid, fromListing: false };
    index(children, row.parent, relation);
    index(members, row.group, relation);
  }
  for (const [group, pids] of snapshot.groupObservations ?? []) {
    for (const pid of pids) index(members, group, { pid, fromListing: true });
  }
}

function indexListing(processes: ManagedSnapshot["processes"]): RelationIndex {
  const children = new Map<number, Relation[]>();
  const members = new Map<number, Relation[]>();
  for (const row of processes?.values() ?? []) {
    const relation = { pid: row.pid, fromListing: true };
    if (row.parent > 1 && row.parent !== row.pid) {
      const siblings = children.get(row.parent) ?? [];
      siblings.push(relation);
      children.set(row.parent, siblings);
    }
    if (row.group > 1) {
      const groupMembers = members.get(row.group) ?? [];
      groupMembers.push(relation);
      members.set(row.group, groupMembers);
    }
  }
  return { children, members };
}

async function runManagedProcesses(tokens: readonly string[], executions: readonly ExecutionIdentity[] = [],
  signal?: AbortSignal, deadline = performance.now() + 1500): Promise<ManagedSnapshot> {
  function checkDeadline() {
    signal?.throwIfAborted();
    if (performance.now() >= deadline) throw new Error("进程核验超时");
  }
  checkDeadline();
  const wanted = new Set(tokens);
  const matches = new Map([...wanted].map(token => [token, [] as ManagedProcess[]]));
  const unreadable = new Set<number>();
  const identities = new Map<number, ManagedProcess>();
  const exited = new Set<number>();
  const ambiguousMatches = new Map<string, ManagedProcess[]>();
  const verifiedLinks = new Map<number, ManagedProcess[]>();
  const presentGroups = new Set<number>();
  const groupObservations = new Map<number, Set<number>>();
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("无法读取工作机进程归属");
  const reader = await processReader();
  checkDeadline();
  const { stdout } = await listProcesses("/bin/ps", ["-axo", listingColumns], {
    timeout: Math.max(1, Math.ceil(Math.min(1500, deadline - performance.now()))), signal, maxBuffer: 1024 * 1024, env: processProbeEnvironment(),
  });
  // A completed census is positive evidence even when the identity phase times out.
  // Never discard its old parent/group relationships after a native read.
  const processes = listing(stdout);
  const relations = indexListing(processes);
  let partial: true | undefined;
  try {
    const selected = new Set<number>();
    const groups = new Set<number>();
    for (const execution of executions) {
      if (execution.pid !== null) selected.add(execution.pid);
      for (const item of knownProcesses(execution)) selected.add(item.pid);
      for (const group of executionGroups(execution).keys()) groups.add(group);
    }
    const { children, members } = relations;
    for (const group of groups) for (const { pid } of members.get(group) ?? []) selected.add(pid);
    // One closure per scan: each PID and group is expanded once, whichever evidence reaches it.
    const expanded = new Set<number>();
    const expandedGroups = new Set<number>();
    function expand(start: number) {
      const pending = [start];
      for (const pid of pending) {
        if (expanded.has(pid)) continue;
        expanded.add(pid);
        selected.add(pid);
        for (const child of children.get(pid) ?? []) pending.push(child.pid);
        // The group of any related process, not only one it leads: the leader may have exited.
        const group = processes.get(pid)?.group;
        if (group !== undefined && group > 1 && !expandedGroups.has(group)) {
          expandedGroups.add(group);
          groups.add(group);
          for (const member of members.get(group) ?? []) pending.push(member.pid);
        }
      }
    }
    for (const pid of [...selected]) expand(pid);
    // Linux root-session members are related whatever their UID; read them all.
    const sessions = new Set(executions.flatMap(execution => {
      const session = execution.rootIdentity ? execution.rootIdentity.session : execution.pid;
      return session !== undefined && session !== null && session > 1 ? [session] : [];
    }));
    for (const row of processes.values()) if (row.session !== undefined && sessions.has(row.session)) selected.add(row.pid);
    if (wanted.size) {
      for (const row of processes.values()) if (row.uid === uid) selected.add(row.pid);
    }
    for (const pid of selected) {
      checkDeadline();
      if (pid <= 1 || pid === process.pid) continue;
      let marker: ReturnType<typeof matchedToken>;
      let markerIdentity: ManagedProcess | undefined;
      function preserveAmbiguousMarker() {
        if (!markerIdentity || !marker) return;
        for (const token of typeof marker === "string" ? [marker] : marker) {
          const found = ambiguousMatches.get(token) ?? [];
          found.push(markerIdentity);
          ambiguousMatches.set(token, found);
        }
      }
      try {
        const { zombie, ...before } = reader.identity(pid);
        if (zombie) { exited.add(pid); continue; }
        identities.set(pid, before);
        marker = wanted.size && before.uid === uid ? matchedToken(reader.environment(pid), wanted) : undefined;
        if (marker) markerIdentity = before;
        const { zombie: ended, ...after } = reader.identity(pid);
        if (ended) { preserveAmbiguousMarker(); identities.delete(pid); exited.add(pid); continue; }
        if (!sameManagedProcess(after, before) || after.group !== before.group || after.uid !== before.uid ||
          after.effectiveUid !== before.effectiveUid) {
          identities.set(pid, after);
          unreadable.add(pid);
          preserveAmbiguousMarker();
          continue;
        }
        identities.set(pid, after);
        if (typeof marker === "string") {
          matches.get(marker)!.push(after);
          expand(pid);
        } else if (marker) {
          unreadable.add(pid);
          preserveAmbiguousMarker();
        }
      } catch {
        preserveAmbiguousMarker();
        if (processGone(pid)) { identities.delete(pid); exited.add(pid); }
        else {
          unreadable.add(pid);
          try {
            const { zombie, ...current } = reader.identity(pid);
            if (zombie) { identities.delete(pid); exited.add(pid); }
            else identities.set(pid, current);
          } catch {
            identities.delete(pid);
            if ("zombie" in reader && reader.zombie(pid)) {
              unreadable.delete(pid);
              exited.add(pid);
            }
          }
        }
      }
    }

    // Native before/child/after readings are the authority proof, independent of
    // the census used for blocking candidates.
    const anchors = new Map<number, ManagedProcess>();
    for (const execution of executions) {
      for (const saved of knownProcesses(execution)) {
        const present = identities.get(saved.pid);
        if (hasConfirmedOwnership(saved) && present && hasAuthority(present) && sameManagedProcess(saved, present)) anchors.set(present.pid, present);
      }
    }
    for (const found of matches.values()) for (const item of found) if (hasAuthority(item)) anchors.set(item.pid, item);
    const candidates = new Map<number, ManagedProcess[]>();
    for (const member of identities.values()) {
      for (const anchor of new Set([member.parent, member.group])) {
        if (!anchor || anchor === member.pid) continue;
        const list = candidates.get(anchor) ?? [];
        list.push(member);
        candidates.set(anchor, list);
      }
    }
    for (const anchor of anchors.values()) {
      checkDeadline();
      if (!anchor.boot) continue;
      const verified: ManagedProcess[] = [];
      for (const member of candidates.get(anchor.pid) ?? []) {
        checkDeadline();
        if (member.boot !== anchor.boot) continue;
        try {
          const before = reader.identity(anchor.pid);
          if (before.zombie || !hasAuthority(before) || !sameManagedProcess(before, anchor)) continue;
          const { zombie, ...child } = reader.identity(member.pid);
          if (zombie || !hasAuthority(child) || !sameManagedProcess(child, member)) continue;
          const after = reader.identity(anchor.pid);
          if (after.zombie || !hasAuthority(after) || !sameManagedProcess(before, after)) continue;
          // A child cannot predate its parent: an older process means a reused parent PID. A process
          // can join a newer group; a live, unchanged leader and a same-session join prove the group.
          if (child.parent === anchor.pid && !startedBefore(child, anchor) ||
            before.group === anchor.pid && after.group === anchor.pid && child.group === anchor.pid) {
            verified.push(child);
            anchors.set(child.pid, child);
            identities.set(child.pid, child);
          }
        } catch { /* A candidate without verification cannot authorize a signal. */ }
      }
      if (verified.length) verifiedLinks.set(anchor.pid, verified);
    }

    for (const group of groups) {
      checkDeadline();
      const listed = members.get(group)?.map(item => item.pid) ?? [];
      if (listed.some(pid => !exited.has(pid) && !processes.get(pid)?.zombie)) continue;
      if (observeProcessGroup(group) === "missing") continue;
      // An existing number can represent just zombies. Confirm the entire group
      // before clearing it; an inaccessible or truncated inventory remains unknown.
      const groupMembers = reader.groupMembers(group);
      if (!groupMembers?.length) {
        presentGroups.add(group);
        continue;
      }
      groupObservations.set(group, new Set(groupMembers));
      for (const pid of groupMembers) {
        checkDeadline();
        try {
          const { zombie, ...current } = reader.identity(pid);
          if (zombie) {
            exited.add(pid);
            identities.delete(pid);
          } else {
            exited.delete(pid);
            identities.set(pid, current);
            if (current.group === group) presentGroups.add(group);
          }
        } catch {
          if (processGone(pid) || "zombie" in reader && reader.zombie(pid)) {
            identities.delete(pid);
            unreadable.delete(pid);
            exited.add(pid);
          } else {
            unreadable.add(pid);
            presentGroups.add(group);
          }
        }
      }
    }
    checkDeadline();
  } catch {
    partial = true;
  }
  const snapshot: ManagedSnapshot = { matches, identities, unreadable, ambiguousMatches, processes, presentGroups, verifiedLinks, groupObservations, boot: reader.boot, partial, exited };
  addNativeRelations(snapshot, relations);
  snapshot.relations = relations;
  return snapshot;
}

type ProcessScanner = (tokens: readonly string[], executions?: readonly ExecutionIdentity[],
  signal?: AbortSignal, deadline?: number) => Promise<ManagedSnapshot>;

/**
 * Coalesces concurrent scans arriving while an earlier scan is in flight into one shared batch.
 * Sequential scans never share a snapshot, preserving independent consecutive-absent checks.
 */
export function createScanCoalescer(scan: ProcessScanner): ProcessScanner {
  type PendingScan = {
    tokens: readonly string[];
    executions: readonly ExecutionIdentity[];
    signal?: AbortSignal;
    deadline: number;
    settled: boolean;
    resolve(snapshot: ManagedSnapshot): void;
    reject(error: unknown): void;
    cleanup(): void;
  };
  let inFlight = false;
  const queued: PendingScan[] = [];

  function runBatch(batch: PendingScan[]) {
    inFlight = true;
    const active = batch.filter(item => !item.settled && !item.signal?.aborted && performance.now() < item.deadline);
    for (const item of batch) {
      if (!active.includes(item) && !item.settled) {
        item.settled = true;
        item.cleanup();
        item.reject(item.signal?.aborted ? item.signal.reason : new Error("进程核验超时"));
      }
    }
    if (!active.length) {
      inFlight = false;
      drain();
      return;
    }
    const tokens = [...new Set(active.flatMap(item => item.tokens))];
    const executions = active.flatMap(item => item.executions);
    const deadline = Math.min(...active.map(item => item.deadline));
    let controller: AbortController | undefined;
    const abortListeners: Array<() => void> = [];
    if (active.every(item => item.signal)) {
      controller = new AbortController();
      for (const item of active) {
        const onAbort = () => {
          if (active.every(entry => entry.signal?.aborted)) controller!.abort(item.signal?.reason);
        };
        item.signal!.addEventListener("abort", onAbort, { once: true });
        abortListeners.push(() => item.signal!.removeEventListener("abort", onAbort));
      }
    }
    function finish(settle: (item: PendingScan) => void) {
      for (const remove of abortListeners) remove();
      inFlight = false;
      drain();
      for (const item of active) {
        if (item.settled) continue;
        item.settled = true;
        item.cleanup();
        settle(item);
      }
    }
    void scan(tokens, executions, controller?.signal, deadline).then(
      snapshot => finish(item => item.resolve(snapshot)),
      error => finish(item => item.reject(error)),
    );
  }

  function drain() {
    if (inFlight || !queued.length) return;
    const now = performance.now();
    const first = queued.shift()!;
    const batch = [first];
    let minDeadline = first.deadline;
    let maxDeadline = first.deadline;
    if (first.deadline > now) {
      for (let index = 0; index < queued.length;) {
        const item = queued[index];
        const nextMin = Math.min(minDeadline, item.deadline);
        const nextMax = Math.max(maxDeadline, item.deadline);
        if (nextMin - now >= (nextMax - now) * 0.5) {
          batch.push(queued.splice(index, 1)[0]);
          minDeadline = nextMin;
          maxDeadline = nextMax;
        } else {
          index++;
        }
      }
    }
    runBatch(batch);
  }

  return function coalescedScan(tokens, executions = [], signal, deadline = performance.now() + 1500) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (performance.now() >= deadline) return Promise.reject(new Error("进程核验超时"));
    return new Promise<ManagedSnapshot>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const entry: PendingScan = {
        tokens, executions, signal, deadline, settled: false, resolve, reject,
        cleanup() {
          if (timer) clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onAbort);
        },
      };
      function removeFromQueue() {
        const index = queued.indexOf(entry);
        if (index >= 0) queued.splice(index, 1);
      }
      function onAbort() {
        if (entry.settled) return;
        entry.settled = true;
        removeFromQueue();
        entry.cleanup();
        reject(signal!.reason);
      }
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const remaining = deadline - performance.now();
      timer = setTimeout(() => {
        if (entry.settled) return;
        // Only time out while still waiting in the queue; an active scan returns a partial snapshot at its deadline.
        const index = queued.indexOf(entry);
        if (index < 0) return;
        entry.settled = true;
        queued.splice(index, 1);
        entry.cleanup();
        reject(new Error("进程核验超时"));
      }, Math.max(1, Math.ceil(remaining)));
      timer.unref?.();
      if (!inFlight) runBatch([entry]);
      else queued.push(entry);
    });
  };
}

export const managedProcesses = createScanCoalescer(runManagedProcesses);

function isNewBoot(execution: ExecutionIdentity, snapshot: ManagedSnapshot) {
  const boot = snapshot.boot ?? [...snapshot.identities.values()].find(item => item.boot)?.boot;
  if (execution.rootIdentity?.boot && boot) return execution.rootIdentity.boot !== boot;
  const boots = new Set(knownProcesses(execution).flatMap(item => item.boot ? [item.boot] : []));
  return Boolean(boot && boots.size && !boots.has(boot));
}

function groupReplaced(group: number, leader: ManagedProcess | undefined, snapshot: ManagedSnapshot) {
  const current = snapshot.identities.get(group);
  return Boolean(leader && current && (leader.exitedGroupLeader ||
    compareManagedProcess(leader, current) === "replaced" && current.group === group));
}

/** Read-only probes may leave detached housekeeping, but must confirm the root and original group are gone. */
export function rootAndGroupAbsent(execution: { pid: number; rootIdentity?: ManagedProcess; observedProcesses: readonly ManagedProcess[] },
  snapshot: ManagedSnapshot | undefined) {
  if (!snapshot || snapshot.partial) return false;
  const { pid, rootIdentity: root } = execution;
  const rootGroup = root?.group ?? pid;
  const rootCurrent = snapshot.identities.get(pid);
  if (rootCurrent && (!root || compareManagedProcess(root, rootCurrent) !== "replaced")) return false;
  const rootRow = snapshot.processes?.get(pid);
  if (!rootCurrent && !snapshot.exited?.has(pid) &&
    (snapshot.unreadable.has(pid) || rootRow && !rootRow.zombie)) return false;
  if (!groupReplaced(rootGroup, root?.pid === rootGroup ? root : undefined, snapshot)) {
    if (snapshot.presentGroups?.has(rootGroup)) return false;
    // presentGroups supplements the census when ps has missed group members.
    // Live census rows still block cleanup even when native identity reads failed.
    for (const row of snapshot.processes?.values() ?? []) {
      if (row.group === rootGroup && !row.zombie && !snapshot.exited?.has(row.pid)) return false;
    }
  }
  return !execution.observedProcesses.some(item => {
    if (item.pid !== pid && item.group !== rootGroup) return false;
    const current = snapshot.identities.get(item.pid);
    return current ? sameManagedProcess(item, current) :
      snapshot.unreadable.has(item.pid) && !snapshot.exited?.has(item.pid);
  });
}

export function assessExecution(execution: ExecutionIdentity, snapshot: ManagedSnapshot) {
  const token = execution.executionToken;
  const partial = Boolean(snapshot.partial);
  const reboot = isNewBoot(execution, snapshot);
  const freshBoot = !partial && reboot;
  if (partial && reboot) return {
    presence: "unknown" as const, observedProcesses: [...(execution.observedProcesses ?? [])], stopTargets: [],
    confirmedAlive: false, observationsChanged: false,
  };
  const known = freshBoot ? [] : knownProcesses(execution).filter(item =>
    !snapshot.boot || !item.boot || item.boot === snapshot.boot || partial);
  const savedByPid = new Map(known.map(item => [item.pid, item]));
  const owned = new Map<number, ManagedProcess>();
  const tokenMatches = token ? snapshot.matches.get(token) ?? [] : [];
  const ambiguousMatches = token ? snapshot.ambiguousMatches?.get(token) ?? [] : [];
  const markerEvidence = new Map([...ambiguousMatches, ...tokenMatches].map(item => [item.pid, item]));
  const confirmed = new Set<number>();
  for (const saved of known) {
    const current = snapshot.identities.get(saved.pid);
    if (current && sameManagedProcess(saved, current) && hasConfirmedOwnership(saved)) confirmed.add(saved.pid);
  }
  for (const matched of tokenMatches) {
    const current = snapshot.identities.get(matched.pid);
    if (current && current.boot && identityScheme(current) && sameManagedProcess(matched, current)) confirmed.add(matched.pid);
  }
  const proven = new Map<number, ManagedProcess>();
  for (const saved of [...known, ...tokenMatches]) {
    const present = snapshot.identities.get(saved.pid);
    if (present && sameManagedProcess(saved, present) && hasConfirmedOwnership(saved) && hasAuthority(present)) {
      proven.set(present.pid, present);
    }
  }
  for (const anchor of proven.values()) {
    for (const proved of snapshot.verifiedLinks?.get(anchor.pid) ?? []) {
      // A later read in the same scan may see a new process at the proved PID.
      const child = snapshot.identities.get(proved.pid);
      if (child && sameManagedProcess(child, proved) && hasAuthority(child) && !proven.has(child.pid)) proven.set(child.pid, child);
    }
  }
  // A partial scan keeps natively proven ownership for the next scan but grants no signal this time.
  for (const [pid, item] of proven) {
    if (partial) confirmed.add(pid);
    else owned.set(pid, item);
  }

  const relations = snapshot.relations ?? indexListing(snapshot.processes);
  if (!snapshot.relations) addNativeRelations(snapshot, relations);
  const { children, members } = relations;

  const records = new Map<number, ManagedProcess>();
  const live = new Set<number>();
  const groupsWithEvidence = new Set<number>();
  const queue: { kind: "process" | "group"; id: number; anchor?: ManagedProcess }[] = [];
  const queued = new Set<string>();
  function enqueue(kind: "process" | "group", id: number, anchor?: ManagedProcess) {
    if (id <= 1 || id === process.pid) return;
    const identity = JSON.stringify([kind, id, anchor?.boot, anchor?.started]);
    if (queued.has(identity)) return;
    queued.add(identity);
    queue.push({ kind, id, anchor });
  }
  function keepGroup(item: ManagedProcess) {
    if (item.group === item.pid || item.ledGroup) enqueue("group", item.pid, item);
  }
  function remember(pid: number, related: boolean, observedGroup?: number) {
    const old = savedByPid.get(pid);
    const current = snapshot.identities.get(pid);
    const row = snapshot.processes?.get(pid);
    const marker = markerEvidence.get(pid);
    const verified = owned.get(pid);
    const comparison = old && current ? compareManagedProcess(old, current) : "unknown";
    const ended = !partial && !current && (snapshot.exited?.has(pid) || !snapshot.unreadable.has(pid) && !row && observedGroup === undefined);
    let item: ManagedProcess | undefined;
    if (partial && old) {
      // Partial reads preserve positive evidence without granting new signal authority.
      if (current && comparison === "same") {
        // Positive group/parent evidence is useful even when the census was interrupted.
        item = { ...old, ...current };
        if (!hasAuthority(old) || !hasAuthority(current)) item.blockingOnly = true;
      } else if (current && confirmed.has(pid)) {
        item = { ...current, blockingOnly: true };
        if (comparison === "unknown" && item.group !== pid && (old.group === pid || old.ledGroup)) item.ledGroup = true;
      } else item = related && comparison !== "same" ? { ...old, unresolved: true } : old;
    } else if (verified) {
      item = verified;
    } else if (old?.exitedGroupLeader && !related) {
      // This PID was already confirmed dead when its group was first recorded.
      // Only the old group remains relevant, not a later occupant of the PID.
      item = undefined;
    } else if (current && (related || comparison === "same" || old?.unresolved || old && !old.started)) {
      item = { ...current, blockingOnly: true };
    } else if (!ended && old && comparison !== "replaced") {
      item = related && !current ? { ...old, unresolved: true } : old;
    } else if (!ended && marker) {
      item = { ...marker, blockingOnly: true, unresolved: true };
    } else if (!ended && related && (row || observedGroup !== undefined)) {
      item = { pid, uid: row?.uid, group: row?.group ?? observedGroup!, started: "", boot: snapshot.boot, blockingOnly: true };
    }
    if (item) {
      if (confirmed.has(pid) && current && sameManagedProcess(item, current) && item.blockingOnly) item.confirmedOwner = true;
      if (old && sameManagedProcess(old, item) && (old.ledGroup || old.group === old.pid && item.group !== item.pid) ||
        (row?.group === pid || current?.group === pid || marker?.group === pid) && item.group !== pid) item = { ...item, ledGroup: true };
      if (!ended) live.add(pid);
      records.set(pid, item);
      keepGroup(item);
      // A live related process relates its whole group, also when it is not the leader.
      // Members found this way only block; they gain no signal authority.
      if (!ended && item.group > 1 && item.group !== pid) enqueue("group", item.group);
      // The census may have seen it in another group just before the native read; keep both.
      if (!ended && row && row.group > 1 && row.group !== pid && row.group !== item.group) enqueue("group", row.group);
    }
    // Even exited parents and group leaders can have live descendants in the census.
    if (row?.group === pid && !(old && groupReplaced(pid, old, snapshot))) enqueue("group", pid, item ?? old);
    // An exited member reached through current relation evidence (e.g. an unreaped zombie child of a
    // related parent) still relates the group the census shows it in. A saved record alone cannot:
    // a zombie has no readable identity, so its PID may have been reused by an unrelated process.
    if (ended && related && row && row.group > 1 && row.group !== pid) enqueue("group", row.group);
    if (marker) keepGroup(marker);
    enqueue("process", pid, item ?? old);
  }

  for (const item of known) {
    keepGroup(item);
    remember(item.pid, false);
  }
  if (!freshBoot && execution.pid !== null && !execution.rootIdentity) {
    enqueue("process", execution.pid);
    enqueue("group", execution.pid);
  }
  for (const item of owned.values()) remember(item.pid, true);
  // Conflicting markers also preserve PID evidence. They never authorize a signal.
  for (const item of markerEvidence.values()) remember(item.pid, true);
  // Linux: the adapter's setsid made the root a session leader, and a process leaves a session
  // only through setsid. Every member of the root's session is related; a live one blocks.
  // Without a root identity the saved PID is the session ID; a reused number only adds blockers.
  const root = execution.rootIdentity;
  const rootNow = root && snapshot.identities.get(root.pid);
  let rootSession: number | undefined;
  if (!root) rootSession = execution.pid ?? undefined;
  else if (root.session === root.pid &&
    !(rootNow && compareManagedProcess(root, rootNow) === "replaced" && rootNow.session === root.pid)) rootSession = root.session;
  if (!freshBoot && rootSession !== undefined && rootSession > 1) {
    // The census SID covers members whose identity was not read (another UID, a failed read).
    const members = new Set<number>();
    for (const row of snapshot.processes?.values() ?? []) if (row.session === rootSession) members.add(row.pid);
    for (const item of snapshot.identities.values()) if (item.session === rootSession) members.add(item.pid);
    for (const pid of members) {
      const current = snapshot.identities.get(pid);
      if (!root || pid !== root.pid && !(current && startedBefore(current, root))) remember(pid, true);
    }
  }

  for (const entry of queue) {
    const relations = entry.kind === "process" ? children.get(entry.id) : members.get(entry.id);
    const replaced = !partial && entry.anchor && (entry.kind === "group" ?
      groupReplaced(entry.id, entry.anchor, snapshot) :
      snapshot.identities.get(entry.id) && (entry.anchor.exitedGroupLeader ||
        compareManagedProcess(entry.anchor, snapshot.identities.get(entry.id)!) === "replaced"));
    if (entry.kind === "group" && !replaced && snapshot.presentGroups?.has(entry.id)) groupsWithEvidence.add(entry.id);
    for (const relation of relations ?? []) {
      if (relation.pid <= 1 || relation.pid === process.pid) continue;
      const current = snapshot.identities.get(relation.pid);
      // A child cannot predate its parent, so an older process reused the parent's PID. A process
      // can join a newer group, so group members are only bounded by the start of the execution.
      const bound = entry.kind === "process" ? entry.anchor : root;
      if (!partial && current && bound && startedBefore(current, bound)) continue;
      // When the old anchor has been replaced, current membership of the new
      // group/parent is unrelated. A conflicting older census edge remains a clue.
      if (replaced && (!relation.fromListing || current &&
        (entry.kind === "group" ? current.group : current.parent) === entry.id)) continue;
      remember(relation.pid, true, entry.kind === "group" ? entry.id : undefined);
      if (entry.kind === "group" && live.has(relation.pid)) groupsWithEvidence.add(entry.id);
    }
  }
  // Preserve the group even when its leader exited during the first observation.
  // A surviving member can create another member and exit before the next scan.
  for (const group of groupsWithEvidence) {
    if (records.has(group)) continue;
    const leader = savedByPid.get(group) ?? {
      pid: group, group, started: "", boot: snapshot.boot, blockingOnly: true as const,
      uid: snapshot.processes?.get(group)?.uid,
      ...(snapshot.exited?.has(group) && { exitedGroupLeader: true as const }),
    };
    records.set(group, leader);
  }
  const observedProcesses = [...records.values()].filter(item =>
    !root || !sameManagedProcess(root, item) || item.unresolved || item.ledGroup ||
    item.group !== root.group || item.parent !== root.parent || item.blockingOnly !== root.blockingOnly ||
    item.confirmedOwner !== root.confirmedOwner || !hasAuthority(root) && hasAuthority(item));
  const stopTargets = (partial ? known : [...owned.values()]).filter(hasAuthority);
  const confirmedAlive = confirmed.size > 0 || owned.size > 0;
  let presence: "running" | "unknown" | "absent" = "absent";
  if (partial) presence = "unknown";
  else if (confirmedAlive) presence = "running";
  else {
    for (const pid of live) {
      const item = records.get(pid)!;
      const current = snapshot.identities.get(pid);
      if (current && !item.blockingOnly && sameManagedProcess(item, current)) { presence = "running"; break; }
      presence = "unknown";
    }
    if (presence === "absent" && (groupsWithEvidence.size || ambiguousMatches.length)) presence = "unknown";
    if (!freshBoot && presence === "absent" && execution.pid !== null && !root &&
      (snapshot.identities.has(execution.pid) || snapshot.processes?.has(execution.pid) && !snapshot.exited?.has(execution.pid))) presence = "unknown";
    // Only processes with relation evidence count. An unreadable process outside them is
    // out of scope: the doc excludes unobserved processes that left the tree and the token.
    if (!freshBoot && presence === "absent" && (token ? !snapshot.matches.has(token) : !root)) presence = "unknown";
  }
  // The first absent must not drop the evidence the confirming scan needs: a member can fork
  // into a tracked group just before it exits. Keep known groups until the execution settles.
  if (presence === "absent" && !freshBoot) {
    for (const old of execution.observedProcesses ?? []) {
      if (!records.has(old.pid) && (old.group === old.pid || old.ledGroup || old.exitedGroupLeader)) observedProcesses.push(old);
    }
  }
  return { presence, observedProcesses, stopTargets, confirmedAlive,
    observationsChanged: !isDeepStrictEqual(observedProcesses, execution.observedProcesses ?? []) };
}

export async function checkKnownExecution(execution: ExecutionIdentity): Promise<"running" | "unknown" | "absent"> {
  let unknown = false;
  for (const saved of knownProcesses(execution)) {
    const current = await readManagedProcess(saved.pid);
    if (current) {
      const comparison = compareManagedProcess(saved, current);
      if (comparison === "same" && hasConfirmedOwnership(saved)) return "running";
      if (comparison !== "replaced") unknown = true;
    } else if (!processGone(saved.pid)) unknown = true;
  }
  return unknown ? "unknown" : "absent";
}

// Generic Linux syscall numbers, shared by these 64-bit architectures.
const pidfdArchitectures = new Set(["x64", "arm64", "riscv64", "ppc64", "s390x", "loong64"]);
const sysPidfdSendSignal = 424n;
const sysPidfdOpen = 434n;
type Pidfds = { open(pid: number): number; signal(fd: number, signal: number): boolean; close(fd: number): void };

/**
 * Calls the syscalls directly, so glibc without the wrappers and musl both work.
 * A failed library load, ENOSYS or a seccomp denial of either syscall on the self-probe
 * means pidfd is unavailable, and signals use the synchronous identity recheck instead.
 */
export async function loadPidfds(libraries?: readonly string[]): Promise<Pidfds | null> {
  if (!pidfdArchitectures.has(process.arch)) return null;
  try {
    const { dlopen } = await import("node:ffi");
    const arch = process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch;
    for (const path of libraries ?? ["libc.so.6", `/lib/ld-musl-${arch}.so.1`, `/lib/libc.musl-${arch}.so.1`]) {
      let functions: { syscall(...args: bigint[]): bigint; close(fd: number): number };
      try {
        ({ functions } = dlopen(path, {
          syscall: { arguments: ["i64", "i64", "i64", "i64", "i64"], return: "i64" },
          close: { arguments: ["i32"], return: "i32" },
        }) as unknown as { functions: typeof functions });
      } catch { continue; }
      const native: Pidfds = {
        open: pid => Number(functions.syscall(sysPidfdOpen, BigInt(pid), 0n, 0n, 0n)),
        signal: (fd, signal) => functions.syscall(sysPidfdSendSignal, BigInt(fd), BigInt(signal), 0n, 0n) === 0n,
        close: fd => void functions.close(fd),
      };
      const probe = native.open(process.pid);
      if (probe < 0) return null;
      // Signal 0 only checks permission. A filter may allow pidfd_open but not pidfd_send_signal.
      const signals = native.signal(probe, 0);
      native.close(probe);
      return signals ? native : null;
    }
  } catch { /* Without FFI, fall back to the synchronous recheck. */ }
  return null;
}

let pidfds: ReturnType<typeof loadPidfds> | undefined;

/** Only call for identities previously proved to belong to the execution. */
export async function stopAttributedProcess(target: ManagedProcess, signal: "SIGTERM" | "SIGKILL", expectedGroup?: number) {
  if (target.pid <= 1 || target.pid === process.pid || !hasAuthority(target)) return false;
  try {
    const reader = await processReader();
    function sameLiveIdentity() {
      const current = reader.identity(target.pid);
      return !current.zombie && sameManagedProcess(current, target) && hasAuthority(current) &&
        (expectedGroup === undefined || current.group === expectedGroup);
    }
    if (process.platform === "linux") {
      const native = await (pidfds ??= loadPidfds());
      if (native) {
        // The self-probe proved pidfd works. A failure here means the target is gone
        // or not ours, never grounds to use a less precise signal.
        const fd = native.open(target.pid);
        if (fd < 0) return false;
        try {
          return sameLiveIdentity() && native.signal(fd, signal === "SIGTERM" ? 15 : 9);
        } finally {
          native.close(fd);
        }
      }
    }
    // Darwin and Linux without pidfd: recheck immediately before the synchronous signal.
    return sameLiveIdentity() && sameLiveIdentity() && process.kill(target.pid, signal);
  } catch {
    return false;
  }
}

export function observeProcessGroup(pid: number | null) {
  if (pid === null || !Number.isInteger(pid) || pid <= 1) return "unknown";
  try {
    process.kill(-pid, 0);
    return "exists";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "missing" : "unknown";
  }
}
