import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { darwinEnvironment, executionTokenVariable, managedProcesses, assessExecution, rootAndGroupAbsent, stopAttributedProcess, checkKnownExecution, listing, startedBefore, supportsManagedProcessIdentity, verifyProcessReader, createScanCoalescer, type ManagedProcess, type ManagedSnapshot } from "./managed-execution.ts";

test("Darwin 进程环境由 argc 划分，不把伪装成环境变量的命令参数算入", () => {
  const argc = Buffer.alloc(4);
  argc.writeInt32LE(4);
  const processArgs = Buffer.concat([argc, Buffer.from(
    "/bin/demo\0\0demo\0WINDROSE_EXECUTION_TOKEN=argument\0\0run\0WINDROSE_EXECUTION_TOKEN=environment\0PATH=/bin\0",
  )]);
  assert.deepEqual(darwinEnvironment(processArgs).toString().split("\0"), [
    "WINDROSE_EXECUTION_TOKEN=environment", "PATH=/bin", "",
  ]);
  assert.throws(() => darwinEnvironment(processArgs.subarray(0, 36)), /进程参数/);
});

test("只停止已核验归属且进程身份仍一致的测试子进程", {
  skip: !supportsManagedProcessIdentity(),
}, async t => {
  const owner = randomUUID();
  const otherOwner = randomUUID();
  const script = "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)";
  async function child(token: string) {
    const processHandle = spawn(process.execPath, ["-e", script, `${executionTokenVariable}=${owner}`], {
      env: { [executionTokenVariable]: token }, stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = once(processHandle, "exit");
    t.after(async () => { processHandle.kill(); await exited; });
    await once(processHandle.stdout, "data");
    return { processHandle, exited };
  }
  const matching = await child(owner);
  const argvOnly = await child(otherOwner);
  const snapshot = await managedProcesses([owner, otherOwner]);
  const [actual] = snapshot.matches.get(owner)!;
  const [unrelated] = snapshot.matches.get(otherOwner)!;
  assert.equal(actual.pid, matching.processHandle.pid);
  assert.equal(unrelated.pid, argvOnly.processHandle.pid);
  assert.deepEqual(snapshot.matches.get(owner)?.map(({ pid }) => pid), [actual.pid]);
  const execution = { pid: actual.pid, executionToken: owner, rootIdentity: actual };
  assert.deepEqual(assessExecution(execution, snapshot).stopTargets.map(({ pid }) => pid), [actual.pid]);
  assert.equal(await stopAttributedProcess({ ...actual, started: "different" }, "SIGTERM"), false);
  assert.equal(await stopAttributedProcess({ ...actual, uid: undefined }, "SIGTERM"), false);
  assert.equal(await stopAttributedProcess({ ...actual, blockingOnly: true }, "SIGTERM"), false);
  assert.equal(await checkKnownExecution(execution), "running");
  assert.equal(await stopAttributedProcess(actual, "SIGTERM"), true);
  assert.deepEqual(await matching.exited, [null, "SIGTERM"]);
  assert.equal(argvOnly.processHandle.signalCode, null);
});


test("同组跨 UID 进程、无法直接读取身份的成员都阻止自动释放", () => {
  const root = { pid: 100, group: 100, started: "10", boot: "boot", uid: process.getuid?.(), effectiveUid: process.geteuid?.() };
  const execution = { pid: root.pid, executionToken: "token", rootIdentity: root };
  const snapshot = { matches: new Map([["token", []]]), identities: new Map(), unreadable: new Set([101]),
    processes: new Map([[101, { pid: 101, parent: 1, group: root.group, uid: 0, zombie: false }]]) };
  assert.equal(assessExecution(execution, snapshot).presence, "unknown");
  assert.equal(assessExecution(execution, { ...snapshot, processes: new Map(), presentGroups: new Set([100]) }).presence, "unknown");
  assert.equal(assessExecution(execution, { ...snapshot, unreadable: new Set(), presentGroups: new Set([100]),
    processes: new Map([[100, { pid: 100, parent: 1, group: 100, uid: root.uid!, zombie: true }]]) }).presence, "unknown");
});

test("只读探测仅在根进程及原组消失后允许脱组维护进程继续运行", () => {
  const root = { pid: 100, group: 100, started: "10", boot: "boot" };
  const detached = { pid: 102, group: 102, started: "12", boot: "boot" };
  const execution = { pid: root.pid, rootIdentity: root, observedProcesses: [detached] };
  const row = (pid: number, group: number, zombie = false) => ({ pid, group, zombie, parent: 1, uid: 0 });
  const snapshot: ManagedSnapshot = { matches: new Map(), identities: new Map([[102, detached]]),
    unreadable: new Set(), processes: new Map([[102, row(102, 102)]]), presentGroups: new Set() };
  assert.equal(rootAndGroupAbsent(execution, snapshot), true);
  for (const pid of [100, 101]) {
    // The census proves a live process in the original group even if native identity reads fail.
    const unreadable = { ...snapshot, unreadable: new Set([pid]),
      processes: new Map([...snapshot.processes!, [pid, row(pid, 100)]]) };
    assert.equal(rootAndGroupAbsent(execution, unreadable), false);
    assert.equal(rootAndGroupAbsent(execution, { ...unreadable, exited: new Set([pid]) }), true);
  }
  assert.equal(rootAndGroupAbsent(execution, { ...snapshot, unreadable: new Set([root.pid]) }), false);
  assert.equal(rootAndGroupAbsent(execution, { ...snapshot, processes: new Map([[100, row(100, 100, true)]]) }), true);
  assert.equal(rootAndGroupAbsent(execution, { ...snapshot, presentGroups: new Set([100]) }), false);
  const replacement = { ...root, started: "20" };
  assert.equal(rootAndGroupAbsent(execution, { ...snapshot, identities: new Map([[100, replacement]]),
    processes: new Map([[100, row(100, 100)]]) }), true);
});

const trusted = { boot: "boot", uid: process.getuid?.(), effectiveUid: process.geteuid?.() };
const root = { ...trusted, pid: 100, group: 100, started: "10" };
const execution = { pid: root.pid, executionToken: "token", rootIdentity: root };

function census(processes: Array<typeof root & { parent?: number }>, links = new Map<number, ManagedProcess[]>()) {
  return { boot: "boot", matches: new Map([["token", []]]), identities: new Map(processes.map(item => [item.pid, item])),
    processes: new Map(processes.map(item => [item.pid, { ...item, parent: item.parent ?? 1, uid: item.uid!, zombie: false }])),
    unreadable: new Set<number>(), verifiedLinks: links };
}

test("同刻度父子关系仅凭复核过的内核关系授权，复用的父组号无法授权", () => {
  const child = { ...trusted, pid: 101, parent: 100, group: 100, started: "10" };
  const unrelated = { ...trusted, pid: 99, parent: 100, group: 100, started: "9" };
  const snapshot = census([root, child, unrelated], new Map([[100, [child]]]));
  const actual = assessExecution(execution, snapshot);
  assert.deepEqual(actual.stopTargets, [root, child]);
  assert.equal(actual.presence, "running");
  const unverified = assessExecution(execution, { ...snapshot, verifiedLinks: new Map() });
  assert.deepEqual(unverified.stopTargets, [root]);
  assert.equal(unverified.observedProcesses[0].blockingOnly, true);
  const replaced = assessExecution({ ...execution, rootIdentity: { ...root, started: "8" } }, snapshot);
  assert.deepEqual(replaced.stopTargets, []);
  assert.deepEqual(replaced.observedProcesses, []);
  // A later read in the same scan found a new process at the verified child's PID.
  const reused = { ...child, started: "12" };
  const reusedSnapshot = census([root, reused, unrelated], new Map([[100, [child]]]));
  assert.deepEqual(assessExecution(execution, reusedSnapshot).stopTargets, [root]);
});

test("根或已记录脱组组长退出后，同组成员换组仍保留存活证据且不可停止", () => {
  const detached = { ...root, pid: 200, group: 200, started: "20" };
  for (const group of [100, 200]) {
    const member = { ...root, pid: 201, group, started: "21" };
    const firstExecution = { ...execution, observedProcesses: group === 200 ? [detached] : [] };
    const first = assessExecution(firstExecution, census([member]));
    assert.equal(first.presence, "unknown");
    assert.equal(first.observedProcesses.find(item => item.pid === 201)?.blockingOnly, true);
    assert.deepEqual(first.stopTargets, []);
    const moved = { ...member, group: 300 };
    const second = assessExecution({ ...firstExecution, observedProcesses: first.observedProcesses }, census([moved]));
    assert.equal(second.presence, "unknown");
    assert.deepEqual(second.stopTargets, []);
  }
});

test("不完整证据可升级为完整身份，已证实 PID 复用或重启可释放", () => {
  const pending = { ...root, pid: 101, group: 101, started: "", blockingOnly: true as const };
  const observed = { ...root, pid: 101, group: 101, started: "11", blockingOnly: true as const };
  const full = assessExecution({ ...execution, observedProcesses: [pending] }, census([observed])).observedProcesses;
  assert.deepEqual(full, [observed]);
  assert.equal(assessExecution({ ...execution, observedProcesses: full }, census([{ ...observed, started: "30" }])).presence, "absent");
  const upgraded = assessExecution({ ...execution, observedProcesses: full }, {
    ...census([{ ...observed, blockingOnly: undefined }]),
    matches: new Map([["token", [{ ...observed, blockingOnly: undefined }]]]),
  }).observedProcesses;
  assert.equal(upgraded[0].blockingOnly, undefined);
  const opaque = { ...census([]), unreadable: new Set([101]), processes: new Map([[101, { pid: 101, group: 100, parent: 1, uid: trusted.uid!, zombie: false }]]) };
  const newer = assessExecution({ ...execution, observedProcesses: upgraded }, opaque);
  assert.equal(newer.observedProcesses[0].unresolved, true);
  const moved = { ...observed, group: 102, started: "31" };
  const replaced = assessExecution({ ...execution, observedProcesses: newer.observedProcesses }, census([moved]));
  assert.equal(replaced.presence, "unknown");
  assert.deepEqual(replaced.stopTargets, []);
  assert.equal(replaced.observedProcesses[0].started, "31");
  const reboot = census([{ ...observed, started: "30", boot: "new-boot" }]);
  assert.equal(assessExecution({ ...execution, observedProcesses: [pending] }, { ...reboot, boot: "new-boot" }).presence, "absent");
});

test("另一组跨 UID 的不可读成员不阻塞已退出的执行", () => {
  const snapshot = census([]);
  snapshot.unreadable.add(201);
  snapshot.processes.set(201, { pid: 201, group: 200, parent: 1, uid: (trusted.uid ?? 0) + 1, zombie: false });
  assert.equal(assessExecution(execution, snapshot).presence, "absent");
});

test("同轮旧父退出、子换组与新自领组闭包均保留阻塞证据", () => {
  const moved = { ...root, pid: 101, group: 101, parent: 1, started: "11" };
  const member = { ...root, pid: 102, group: 101, parent: 1, started: "12" };
  const snapshot = census([moved, member]);
  snapshot.processes.set(101, { ...moved, group: 100, parent: 100, uid: trusted.uid!, zombie: false });
  const first = assessExecution(execution, snapshot);
  assert.equal(first.presence, "unknown");
  assert.deepEqual(first.stopTargets, []);
  assert.deepEqual(first.observedProcesses.map(item => item.pid), [101, 102]);
  const second = assessExecution({ ...execution, observedProcesses: first.observedProcesses },
    census([{ ...member, group: 102 }]));
  assert.equal(second.presence, "unknown");
  assert.deepEqual(second.stopTargets, []);
});

test("首次发现已退出的新组长，仍保留原组直到所有后续成员退出", () => {
  const leader = { ...root, pid: 200, group: 200, parent: root.pid, started: "20" };
  const member = { ...root, pid: 201, group: 200, parent: 1, started: "21" };
  const snapshot = census([member]);
  snapshot.processes.set(leader.pid, { ...leader, uid: trusted.uid!, zombie: true });
  const first = assessExecution(execution, { ...snapshot, exited: new Set([leader.pid]) });
  assert.equal(first.presence, "unknown");
  assert.ok(first.observedProcesses.some(item => item.pid === leader.pid && item.blockingOnly && item.exitedGroupLeader));
  const nextMember = { ...member, pid: 202, started: "22" };
  const second = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([nextMember]));
  assert.equal(second.presence, "unknown");
  assert.ok(second.observedProcesses.some(item => item.pid === nextMember.pid));
  assert.deepEqual(second.stopTargets, []);
  assert.equal(assessExecution({ ...execution, observedProcesses: second.observedProcesses }, census([])).presence, "absent");
  const reusedLeader = { ...leader, parent: 1, started: "30" };
  const unrelated = { ...nextMember, pid: 203, started: "31", parent: leader.pid };
  assert.equal(assessExecution({ ...execution, observedProcesses: second.observedProcesses }, census([reusedLeader, unrelated])).presence, "absent");
});

test("原生身份阶段超时保留清单中的候选和较旧授权，后续换组仍阻塞", () => {
  const oldChild = { ...root, pid: 101, group: 100, started: "11" };
  const nextChild = { ...oldChild, started: "15" };
  const snapshot = census([nextChild]);
  snapshot.processes.set(101, { ...nextChild, parent: 100, uid: trusted.uid!, zombie: false });
  const partial = assessExecution({ ...execution, observedProcesses: [oldChild] },
    { ...snapshot, partial: true });
  assert.equal(partial.presence, "unknown");
  assert.equal(partial.observedProcesses[0].unresolved, true);
  assert.deepEqual(partial.stopTargets, [root, oldChild]);
  const moved = { ...nextChild, group: 101, parent: 1 };
  const second = assessExecution({ ...execution, observedProcesses: partial.observedProcesses }, census([moved]));
  assert.equal(second.presence, "unknown");
  assert.deepEqual(second.stopTargets, []);
  assert.equal(second.observedProcesses[0].started, "15");
  const reboot = assessExecution({ ...execution, observedProcesses: partial.observedProcesses },
    { ...snapshot, boot: "new-boot", partial: true });
  assert.equal(reboot.presence, "unknown");
  assert.deepEqual(reboot.stopTargets, []);
  assert.deepEqual(reboot.observedProcesses, partial.observedProcesses);
  assert.equal(assessExecution({ ...execution, observedProcesses: reboot.observedProcesses },
    { ...census([]), boot: "new-boot" }).presence, "absent");
});

test("无法读取全部身份的部分扫描保留已发现未标记进程", () => {
  const partial = { ...census([]), partial: true as const };
  partial.processes.set(101, { pid: 101, parent: 100, group: 100, uid: trusted.uid!, zombie: false });
  const first = assessExecution(execution, partial);
  assert.equal(first.presence, "unknown");
  assert.equal(first.observedProcesses[0].started, "");
  const moved = { ...root, pid: 101, group: 101, parent: 1, started: "11" };
  const second = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([moved]));
  assert.equal(second.presence, "unknown");
  assert.deepEqual(second.stopTargets, []);
});

test("部分扫描保留已知同身份进程的新自领组及后续组成员", () => {
  const child = { ...root, pid: 201, group: 100, parent: 100, started: "20" };
  const moved = { ...child, group: 201, parent: 1 };
  const snapshot = census([moved]);
  snapshot.processes.set(child.pid, { ...child, uid: trusted.uid!, zombie: false });
  const current = { ...execution, observedProcesses: [child] };
  const first = assessExecution(current, { ...snapshot, partial: true });
  assert.equal(first.presence, "unknown");
  assert.equal(first.observedProcesses.find(item => item.pid === child.pid)?.group, 201);
  const next = { ...moved, pid: 202, started: "30" };
  const second = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([next]));
  assert.equal(second.presence, "unknown");
  assert.deepEqual(second.stopTargets, []);
});

test("跨用户身份不传播停止权限，孙进程有独立执行标记时可停止", () => {
  const foreign = { ...root, pid: 101, group: 101, parent: 100, started: "11", effectiveUid: (trusted.effectiveUid ?? 0) + 1 };
  const grandchild = { ...root, pid: 102, group: 101, parent: 101, started: "12" };
  // Native links are bound to full identities, as managedProcesses records them.
  const relations = new Map([[100, [foreign]], [101, [grandchild]]]);
  const snapshot = census([root, foreign, grandchild], relations);
  const first = assessExecution(execution, snapshot);
  assert.deepEqual(first.stopTargets, [root]);
  assert.equal(first.observedProcesses.find(item => item.pid === foreign.pid)?.blockingOnly, true);
  assert.equal(first.observedProcesses.find(item => item.pid === grandchild.pid)?.blockingOnly, true);
  const saved = { ...execution, observedProcesses: [foreign] };
  assert.deepEqual(assessExecution(saved, snapshot).stopTargets, [root]);
  assert.deepEqual(assessExecution(saved, { ...snapshot, matches: new Map([["token", [grandchild]]]) }).stopTargets, [root, grandchild]);
});

test("部分扫描已核实本轮存活标记时禁止确认停止且不升级信号权限", () => {
  const marked = { ...root, pid: 201, group: 201, parent: 1, started: "21" };
  const first = assessExecution(execution, { ...census([marked]), matches: new Map([["token", [marked]]]), partial: true });
  assert.equal(first.presence, "unknown");
  assert.deepEqual(first.stopTargets, [root]);
  assert.equal(first.confirmedAlive, true);
  const second = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([marked]));
  assert.equal(second.confirmedAlive, true);
  assert.deepEqual(second.stopTargets, [marked]);
  const reused = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([{ ...marked, started: "30" }]));
  assert.equal(reused.confirmedAlive, false);
  assert.deepEqual(reused.stopTargets, []);
});

test("连续部分扫描升级不完整或复用的 PID 身份，队列有限且保留确认归属", () => {
  for (const started of ["", "19"]) {
    for (const group of [201, 100]) {
      const marked = { ...root, pid: 201, group, parent: 1, started: "21" };
      const old = { ...marked, started, blockingOnly: true as const };
      const pending = { pid: null, executionToken: "token", observedProcesses: [old] };
      const snapshot = { ...census([marked]), matches: new Map([["token", [marked]]]), partial: true as const };
      // An interrupted census may revisit two identity anchors for the same
      // group. A synchronous traversal must terminate even in that case.
      const first = runInNewContext("assessExecution(pending, snapshot)",
        { assessExecution, pending, snapshot }, { timeout: 1000 }) as ReturnType<typeof assessExecution>;
      assert.equal(first.presence, "unknown");
      assert.equal(first.confirmedAlive, true);
      assert.deepEqual(first.stopTargets, []);
      assert.deepEqual(first.observedProcesses[0], { ...marked, blockingOnly: true, confirmedOwner: true });
      // A live member keeps its leaderless group as blocking evidence.
      assert.deepEqual(first.observedProcesses.slice(1).map(item => [item.pid, item.blockingOnly]), group === 100 ? [[100, true]] : []);

      const updated = { ...pending, observedProcesses: first.observedProcesses };
      const next = assessExecution(updated, census([marked]));
      assert.equal(next.confirmedAlive, true);
      assert.deepEqual(next.stopTargets, [marked]);
      const reused = assessExecution(updated, census([{ ...marked, started: "31" }]));
      assert.equal(reused.confirmedAlive, false);
      assert.deepEqual(reused.stopTargets, []);
    }
  }
});

test("返回身份失败的标记证据仍保存，重新读取换组身份不授权停止", () => {
  const marked = { ...root, pid: 301, group: 301, parent: 1, started: "21" };
  const first = assessExecution(execution, {
    ...census([]), ambiguousMatches: new Map([["token", [marked]]]), unreadable: new Set([marked.pid]),
  });
  assert.equal(first.presence, "unknown");
  assert.equal(first.observedProcesses.find(item => item.pid === marked.pid)?.blockingOnly, true);
  const moved = { ...marked, group: 302 };
  const again = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([moved]));
  assert.equal(again.presence, "unknown");
  assert.equal(again.confirmedAlive, false);
  assert.deepEqual(again.stopTargets, []);
});

test("冲突的真实执行标记清除后，同一存活 PID 仍是阻塞证据", {
  skip: !supportsManagedProcessIdentity() ||
    spawnSync("python3", ["--version"], { stdio: "ignore", timeout: 1000 }).status !== 0,
  timeout: 8_000,
}, async t => {
  const token = randomUUID();
  const script = String.raw`
import ctypes, os, sys
exe = sys.executable.encode()
code = b"import os,sys,time; print('marked',flush=True); sys.stdin.readline(); os.execve(sys.executable, [sys.executable,'-c','import time; print(\\\"cleared\\\",flush=True); time.sleep(5)'], {})"
args = (ctypes.c_char_p * 4)(exe, b"-c", code, None)
env = (ctypes.c_char_p * 3)(b"WINDROSE_EXECUTION_TOKEN=" + sys.argv[1].encode(), b"WINDROSE_EXECUTION_TOKEN=other", None)
ctypes.CDLL(None).execve(exe, args, env)
raise RuntimeError("execve returned")
`;
  const child = spawn("python3", ["-c", script, token], { detached: true, stdio: ["pipe", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => { child.kill(); await exited; });
  assert.equal(String((await once(child.stdout, "data"))[0]).trim(), "marked");
  const unknown = { pid: null, executionToken: token };
  const snapshot = await managedProcesses([token]);
  const first = assessExecution(unknown, snapshot);
  assert.ok(snapshot.ambiguousMatches?.get(token)?.some(item => item.pid === child.pid));
  assert.equal(first.observedProcesses.find(item => item.pid === child.pid)?.blockingOnly, true);
  assert.deepEqual(first.stopTargets, []);
  const cleared = once(child.stdout, "data");
  child.stdin.write("go\n");
  assert.equal(String((await cleared)[0]).trim(), "cleared");
  const pending = { ...unknown, observedProcesses: first.observedProcesses };
  const after = await managedProcesses([token], [pending]);
  assert.ok(after.identities.has(child.pid!));
  const second = assessExecution(pending, after);
  assert.equal(second.presence, "unknown");
  assert.deepEqual(second.stopTargets, []);
  assert.equal(second.observedProcesses.find(item => item.pid === child.pid)?.blockingOnly, true);
});

test("定点组枚举发现的活成员即使换组也保留线索，混合组不能释放", () => {
  const moved = { ...root, pid: 101, group: 101, parent: 1, started: "11" };
  const after = census([moved]);
  after.processes.clear();
  const first = assessExecution(execution, {
    ...after, groupObservations: new Map([[100, new Set([100, 101])]]), exited: new Set([100]),
  });
  assert.equal(first.presence, "unknown");
  assert.equal(first.observedProcesses[0].pid, moved.pid);
  assert.deepEqual(first.stopTargets, []);
  const unreadable = assessExecution(execution, {
    ...census([]), groupObservations: new Map([[100, new Set([100, 101])]]),
    exited: new Set([100]), unreadable: new Set([101]), presentGroups: new Set([100]),
  });
  assert.equal(unreadable.presence, "unknown");
  assert.equal(unreadable.observedProcesses[0].started, "");
});

test("真实无标记子进程原组长退出后换组，仍保留阻塞身份", {
  skip: !supportsManagedProcessIdentity(),
  timeout: 8_000,
}, async t => {
  const token = randomUUID();
  const helper = String.raw`
    import { dlopen } from "node:ffi";
    const { functions } = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      setsid: { arguments: [], return: "i32" },
    });
    process.on("SIGUSR1", () => console.log("moved:" + functions.setsid()));
    console.log("ready:" + process.pid);
    setTimeout(() => {}, 5000);
  `;
  const script = String.raw`
    import { spawn } from "node:child_process";
    spawn(process.execPath, ["--input-type=module", "-e", process.argv[1]], {
      env: {}, stdio: ["ignore", "inherit", "ignore"],
    }).unref();
    process.stdin.once("data", () => process.exit(0));
  `;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", script, helper], {
    detached: true, stdio: ["pipe", "pipe", "ignore"], env: { [executionTokenVariable]: token },
  });
  const exited = once(parent, "exit");
  let helperIdentity: Awaited<ReturnType<typeof import("./managed-execution.ts").readManagedProcess>>;
  const { readManagedProcess } = await import("./managed-execution.ts");
  t.after(async () => {
    parent.kill();
    await exited;
    if (helperIdentity) await stopAttributedProcess(helperIdentity, "SIGKILL");
  });
  let output = "";
  const received = (pattern: RegExp) => new Promise<RegExpMatchArray>(resolve => {
    function check() {
      const match = output.match(pattern);
      if (!match) return;
      parent.stdout.off("data", check);
      resolve(match);
    }
    parent.stdout.on("data", check);
    check();
  });
  parent.stdout.on("data", data => { output += String(data); });
  const [, helperPid] = await received(/ready:(\d+)/);
  const rootIdentity = await readManagedProcess(parent.pid!);
  helperIdentity = await readManagedProcess(Number(helperPid));
  assert.ok(rootIdentity && helperIdentity);
  assert.equal(helperIdentity.group, rootIdentity.group);
  parent.stdin.write("exit");
  await exited;
  const execution = { pid: rootIdentity.pid, executionToken: token, rootIdentity };
  const beforeMove = await managedProcesses([token], [execution]);
  const first = assessExecution(execution, beforeMove);
  assert.equal(first.presence, "unknown");
  assert.deepEqual(first.stopTargets, []);
  assert.equal(first.observedProcesses.find(item => item.pid === helperIdentity!.pid)?.blockingOnly, true);
  const moving = received(/moved:(\d+)/);
  process.kill(helperIdentity.pid, "SIGUSR1");
  assert.equal(Number((await moving)[1]), helperIdentity.pid);
  const pending = { ...execution, observedProcesses: first.observedProcesses };
  const afterMove = await managedProcesses([token], [pending]);
  const after = assessExecution(pending, afterMove);
  assert.equal(after.presence, "unknown");
  assert.deepEqual(after.stopTargets, []);
  // A real pre-move census paired with post-move native readings reproduces the
  // non-atomic inventory window without modifying any unrelated process.
  const during = assessExecution(execution, { ...afterMove, processes: beforeMove.processes, relations: undefined });
  assert.equal(during.presence, "unknown");
  assert.deepEqual(during.stopTargets, []);
  assert.equal(during.observedProcesses.find(item => item.pid === helperIdentity!.pid)?.blockingOnly, true);
});

test("macOS 仅有僵尸进程的自领组无需等待父进程回收", {
  skip: process.platform !== "darwin" || !supportsManagedProcessIdentity(),
  timeout: 8_000,
}, async t => {
  const script = String.raw`
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 900)"], {
      detached: true, env: {}, stdio: "ignore",
    });
    console.log(child.pid);
    process.kill(process.pid, "SIGSTOP");
  `;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(parent, "exit");
  t.after(async () => { parent.kill("SIGCONT"); parent.kill(); await exited; });
  const pid = Number(String((await once(parent.stdout, "data"))[0]).trim());
  const { readManagedProcess } = await import("./managed-execution.ts");
  const identity = await readManagedProcess(pid);
  assert.ok(identity);
  assert.equal(identity.group, pid);
  const token = randomUUID();
  const execution = { pid, rootIdentity: identity, executionToken: token };
  let snapshot;
  for (let attempt = 0; attempt < 30; attempt++) {
    await delay(50);
    snapshot = await managedProcesses([token], [execution]);
    if (snapshot.exited?.has(pid) && snapshot.processes?.get(pid)?.zombie) break;
  }
  assert.equal(snapshot?.processes?.get(pid)?.zombie, true);
  assert.equal(snapshot?.presentGroups?.has(pid), false);
  assert.equal(assessExecution(execution, snapshot!).presence, "absent");
});

test("Linux 根会话内的进程都属于本轮，存活即阻止释放；会话外不可读进程不阻塞", () => {
  const leader = { ...root, session: root.pid };
  const sessionExecution = { ...execution, rootIdentity: leader };
  // Left the group, reparented, re-executed without the token, environment unreadable.
  const descendant = { ...trusted, pid: 301, group: 301, parent: 1, started: "20", session: root.pid, effectiveUid: 0 };
  const withDescendant = census([descendant]);
  withDescendant.unreadable.add(descendant.pid);
  assert.equal(assessExecution(sessionExecution, withDescendant).presence, "unknown");
  // Being related does not grant a signal.
  assert.deepEqual(assessExecution(sessionExecution, withDescendant).stopTargets, []);
  // The same process in another session (an unrelated terminal's sudo) does not block.
  const elsewhere = census([{ ...descendant, session: 300 }]);
  elsewhere.unreadable.add(descendant.pid);
  assert.equal(assessExecution(sessionExecution, elsewhere).presence, "absent");
  // A new process reusing the root PID that leads its own session is not the old session.
  const reusedLeader = census([{ ...leader, started: "30" }, { ...descendant, started: "31" }]);
  assert.equal(assessExecution(sessionExecution, reusedLeader).observedProcesses.some(item => item.pid === descendant.pid), false);
});

test("Linux 组成员按 /proc 重新枚举，读取异常时视为不完整", async t => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { linuxGroupMembers } = await import("./managed-execution.ts");
  const root = mkdtempSync(join(tmpdir(), "windrose-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [pid, stat] of [["10", "10 (a) b) S 1 10 10"], ["11", "11 (c) S 10 20 20"], ["12", "12 (d) Z 10 10 10"]]) {
    mkdirSync(join(root, pid));
    writeFileSync(join(root, pid, "stat"), stat);
  }
  mkdirSync(join(root, "13"));
  mkdirSync(join(root, "self"));
  assert.deepEqual(linuxGroupMembers(10, root)?.sort(), [10, 12]);
  writeFileSync(join(root, "14"), "");
  mkdirSync(join(root, "15"));
  mkdirSync(join(root, "15", "stat"));
  assert.equal(linuxGroupMembers(10, root), undefined);
});

test("pidfd 库无法加载时回退到同步身份复核", async () => {
  const { loadPidfds } = await import("./managed-execution.ts");
  assert.equal(await loadPidfds(["/nonexistent/libc.so.6"]), null);
});


test("Linux 清单按会话号纳入换了真实 UID、脱组重挂的根会话成员", () => {
  const leader = { ...root, session: root.pid };
  const sessionExecution = { ...execution, rootIdentity: leader };
  // Another real UID, own group, reparented to init; only the census saw it.
  const row = { pid: 301, parent: 1, group: 301, uid: (trusted.uid ?? 0) + 1, zombie: false, session: root.pid };
  const snapshot = { ...census([]), processes: new Map([[row.pid, row]]) };
  const assessed = assessExecution(sessionExecution, snapshot);
  assert.equal(assessed.presence, "unknown");
  assert.equal(assessed.observedProcesses.find(item => item.pid === row.pid)?.blockingOnly, true);
  assert.deepEqual(assessed.stopTargets, []);
  // The same row in another session is unrelated.
  assert.equal(assessExecution(sessionExecution, { ...snapshot, processes: new Map([[row.pid, { ...row, session: 300 }]]) }).presence, "absent");
});

test("Linux 进程清单解析会话号列，缺列时视为格式无效", () => {
  const rows = `${process.pid} 1 ${process.pid} 501 S+ 77\n301 1 301 0 S 100\n`;
  assert.equal(listing(rows, true).get(301)?.session, 100);
  assert.throws(() => listing(`${process.pid} 1 ${process.pid} 501 S+\n`, true), /格式无效/);
  assert.equal(listing(`${process.pid} 1 ${process.pid} 501 S+\n`, false).get(process.pid)?.session, undefined);
});

test("早于组长、但晚于本轮根进程启动的同组成员仍属于本轮", () => {
  // A starts, then B; B leads its own group and A joins it. B was confirmed, then exited.
  const memberA = { ...trusted, pid: 201, group: 202, parent: 1, started: "15" };
  const leaderB = { ...trusted, pid: 202, group: 202, parent: 100, started: "16" };
  const saved = { ...execution, observedProcesses: [leaderB] };
  const snapshot = census([memberA]);
  assert.equal(assessExecution(saved, snapshot).presence, "unknown");
  assert.equal(assessExecution(saved, snapshot).observedProcesses.some(item => item.pid === memberA.pid), true);
  // A process older than the whole execution in that group number is not this execution's.
  const older = census([{ ...memberA, started: "5" }]);
  assert.equal(assessExecution(saved, older).observedProcesses.some(item => item.pid === memberA.pid), false);
});

test("组长存活时，较早启动、后加入该组的无标记成员可获得停止权限", {
  skip: !supportsManagedProcessIdentity() ||
    spawnSync("perl", ["-e", "1"]).status !== 0,
  timeout: 10_000,
}, async t => {
  const { readManagedProcess } = await import("./managed-execution.ts");
  const token = randomUUID();
  const { [executionTokenVariable]: _, ...untokened } = process.env;
  // The execution root carries the token and, on request, starts B, which leads its own group.
  const rootScript = String.raw`
    const { spawn } = require("node:child_process");
    process.stdout.write("ready\n");
    process.stdin.once("data", () => {
      const b = spawn("perl", ["-e", "$|=1; setpgrp(0, 0) or exit 3; print qq(led\n); sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
      b.stdout.once("data", () => process.stdout.write(b.pid + "\n"));
    });
    setTimeout(() => {}, 30000);`;
  const executionRoot = spawn(process.execPath, ["-e", rootScript],
    { env: { ...process.env, [executionTokenVariable]: token }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => executionRoot.kill("SIGKILL"));
  await once(executionRoot.stdout, "data");
  // A starts next, outside the root's tree and without the token.
  const memberA = spawn("perl", ["-e", "$|=1; my $g = <STDIN>; setpgrp(0, $g) or exit 3; print qq(joined\n); sleep 30"],
    { env: untokened, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => memberA.kill("SIGKILL"));
  await delay(50);
  executionRoot.stdin.write("start\n");
  const leaderPid = Number(String((await once(executionRoot.stdout, "data"))[0]).trim());
  t.after(() => { try { process.kill(leaderPid, "SIGKILL"); } catch { /* already gone */ } });
  memberA.stdin.write(`${leaderPid}\n`);
  await once(memberA.stdout, "data");
  const [r, a, b] = await Promise.all([executionRoot.pid!, memberA.pid!, leaderPid].map(pid => readManagedProcess(pid)));
  assert.ok(r && a && b && a.group === b.pid && b.group === b.pid && b.parent === r.pid);
  assert.ok(startedBefore(r, a) && startedBefore(a, b), "root, then A, then its group leader B");
  const execution = { pid: r.pid, executionToken: token, rootIdentity: r };
  const snapshot = await managedProcesses([token], [execution], undefined, performance.now() + 5000);
  const targets = assessExecution(execution, snapshot).stopTargets.map(item => item.pid);
  assert.ok(targets.includes(b.pid), "B is verified as the root's child");
  assert.ok(targets.includes(a.pid), "the older member of a live, verified group is stoppable");
});

test("Linux 线程组长已退出但其他线程仍运行时不视为进程退出", async () => {
  const { parseLinuxStat } = await import("./managed-execution.ts");
  const stat = (state: string, threads: number) =>
    `4242 (worker) a) ${state} 1 4242 4242 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 ${threads} 0 98765 0 0`;
  assert.equal(parseLinuxStat(stat("Z", 3)).zombie, false);
  assert.equal(parseLinuxStat(stat("Z", 1)).zombie, true);
  assert.equal(parseLinuxStat(stat("S", 1)).zombie, false);
  assert.equal(parseLinuxStat(stat("S", 1)).started, "98765");
  assert.equal(parseLinuxStat(stat("S", 1)).session, 4242);
});

test("组长已退出、普通成员已确认归属时，同组无标记成员也阻止释放", () => {
  // B led its own group and exited. C kept the token; D cleared it. Both were reparented.
  const memberC = { ...trusted, pid: 402, group: 401, parent: 1, started: "41" };
  const memberD = { ...trusted, pid: 403, group: 401, parent: 1, started: "42" };
  const snapshot = { ...census([root, memberC, memberD]), matches: new Map([["token", [memberC]]]) };
  const assessed = assessExecution(execution, snapshot);
  assert.equal(assessed.observedProcesses.find(item => item.pid === memberD.pid)?.blockingOnly, true);
  assert.ok(assessed.stopTargets.some(item => item.pid === memberC.pid));
  assert.ok(!assessed.stopTargets.some(item => item.pid === memberD.pid), "group membership grants no signal");
  // C was stopped; D alone keeps the execution occupied.
  const after = assessExecution({ ...execution, observedProcesses: assessed.observedProcesses }, census([memberD]));
  assert.equal(after.presence, "unknown");
});

test("首次判空保留已知组记录，第二次扫描仍能发现组内新成员", () => {
  // Group 300 lost its leader. Its last listed member P exited after forking R into the group.
  const group = { pid: 300, group: 300, started: "", boot: "boot", blockingOnly: true as const, exitedGroupLeader: true as const };
  const tracked = { ...execution, rootIdentity: null, pid: null, observedProcesses: [group] };
  const first = assessExecution(tracked, census([]));
  assert.equal(first.presence, "absent");
  assert.deepEqual(first.observedProcesses, [group]);
  const memberR = { ...trusted, pid: 302, group: 300, parent: 1, started: "31" };
  const second = assessExecution({ ...tracked, observedProcesses: first.observedProcesses }, census([memberR]));
  assert.equal(second.presence, "unknown");
});

test("清单与原生读取之间换组时，清单中的原组仍按关系核验", () => {
  // B led group 401 and exited. The census saw C and D in 401; C moved to its own group 402 before its native read.
  const memberC = { ...trusted, pid: 402, group: 402, parent: 1, started: "41" };
  const memberD = { ...trusted, pid: 403, group: 401, parent: 1, started: "42" };
  const snapshot = { ...census([root, memberC, memberD]), matches: new Map([["token", [memberC]]]) };
  snapshot.processes.set(memberC.pid, { ...snapshot.processes.get(memberC.pid)!, group: 401 });
  const assessed = assessExecution(execution, snapshot);
  assert.equal(assessed.observedProcesses.find(item => item.pid === memberD.pid)?.blockingOnly, true);
  assert.ok(!assessed.stopTargets.some(item => item.pid === memberD.pid), "the census group grants no signal");
  const after = assessExecution({ ...execution, observedProcesses: assessed.observedProcesses }, census([memberD]));
  assert.equal(after.presence, "unknown");
});

test("部分扫描保留已原生复核的父子归属，不在本轮发信号，下一轮可停止", () => {
  const child = { ...trusted, pid: 101, parent: 100, group: 101, started: "11" };
  const partial = assessExecution(execution, { ...census([root, child], new Map([[100, [child]]])), partial: true as const });
  const kept = partial.observedProcesses.find(item => item.pid === child.pid);
  assert.equal(kept?.confirmedOwner, true);
  assert.ok(!partial.stopTargets.some(item => item.pid === child.pid), "no new signal authority from a partial scan");
  // The root exited and the child was reparented: only the saved ownership can still stop it.
  const next = assessExecution({ ...execution, observedProcesses: partial.observedProcesses }, census([{ ...child, parent: 1 }]));
  assert.ok(next.stopTargets.some(item => item.pid === child.pid));
});

test("启动先后比较支持 macOS 备用的秒:微秒格式，不跨格式比较", () => {
  const at = (started: string) => ({ ...trusted, pid: 1, group: 1, started });
  assert.ok(startedBefore(at("100:999999"), at("101:0")));
  assert.ok(startedBefore(at("100:5"), at("100:6")));
  assert.ok(!startedBefore(at("101:0"), at("100:999999")));
  assert.ok(startedBefore(at("u:5"), at("u:6")) && startedBefore(at("5"), at("6")));
  assert.ok(!startedBefore(at("5"), at("u:6")) && !startedBefore(at("5"), at("100:0")));
});

test("已退出的非组长成员仍按清单中的组号核验同组成员", () => {
  // A (the root's child) runs a job in group 401. Leader 401 exited; A's child C is an unreaped zombie in 401;
  // D, reparented and without the token, still runs in 401.
  const childA = { ...trusted, pid: 300, parent: 100, group: 300, started: "30" };
  const memberD = { ...trusted, pid: 403, group: 401, parent: 1, started: "42" };
  const snapshot = census([root, childA, memberD]);
  snapshot.processes.set(402, { ...trusted, pid: 402, parent: 300, group: 401, started: "41", uid: trusted.uid!, zombie: true });
  const exited = new Set([402]);
  const first = assessExecution(execution, { ...snapshot, exited });
  assert.equal(first.observedProcesses.find(item => item.pid === memberD.pid)?.blockingOnly, true);
  assert.ok(!first.stopTargets.some(item => item.pid === memberD.pid), "group membership grants no signal");
  // Root and A were stopped and C reaped: D alone keeps the execution occupied until it exits.
  let saved = first.observedProcesses;
  for (let attempt = 0; attempt < 2; attempt++) {
    const next = assessExecution({ ...execution, observedProcesses: saved }, census([memberD]));
    assert.equal(next.presence, "unknown");
    saved = next.observedProcesses;
  }
  const gone = assessExecution({ ...execution, observedProcesses: saved }, census([]));
  assert.equal(gone.presence, "absent");
  assert.equal(assessExecution({ ...execution, observedProcesses: gone.observedProcesses }, census([])).presence, "absent");
});

test("历史 PID 被无关的非组长僵尸复用时，不把它所在的组纳入本轮", () => {
  const unrelatedLeader = { ...trusted, pid: 10500, group: 10500, parent: 1, started: "90", session: 10500 };
  const zombieRow = (pid: number) => ({ ...trusted, pid, parent: 10500, group: 10500, session: 10500, started: "91", uid: trusted.uid!, zombie: true });
  // A saved, already exited group leader; its old group is gone and the PID now names a zombie in 10500.
  const leader = { pid: 10401, group: 10401, started: "", boot: "boot", blockingOnly: true as const, exitedGroupLeader: true as const };
  const tracked = { ...execution, rootIdentity: null, pid: null, observedProcesses: [leader] };
  const reused = census([unrelatedLeader]);
  reused.processes.set(10401, zombieRow(10401));
  let saved = tracked.observedProcesses as ManagedProcess[];
  for (let attempt = 0; attempt < 2; attempt++) {
    const next = assessExecution({ ...tracked, observedProcesses: saved }, { ...reused, exited: new Set([10401]) });
    assert.equal(next.presence, "absent");
    assert.ok(!next.observedProcesses.some(item => item.pid === unrelatedLeader.pid));
    saved = next.observedProcesses;
  }
  // Linux: the exited root's PID (and session ID) now names a zombie in another session.
  const linuxRoot = { ...root, session: root.pid };
  const rootReused = census([unrelatedLeader]);
  rootReused.processes.set(root.pid, zombieRow(root.pid));
  const assessed = assessExecution({ ...execution, rootIdentity: linuxRoot }, { ...rootReused, exited: new Set([root.pid]) });
  assert.equal(assessed.presence, "absent");
  assert.ok(!assessed.observedProcesses.some(item => item.pid === unrelatedLeader.pid));
});

test("macOS 进程核验要求 Node 26.9.0+，启动自检在 FFI 不可用或读回异常时直接报错", async () => {
  assert.equal(supportsManagedProcessIdentity("26.0.0", "darwin"), false);
  assert.equal(supportsManagedProcessIdentity("26.8.9", "darwin"), false);
  assert.equal(supportsManagedProcessIdentity("26.9.0", "darwin"), true);
  assert.equal(supportsManagedProcessIdentity("27.0.0", "darwin"), true);
  assert.equal(supportsManagedProcessIdentity("26.0.0", "linux"), true);
  assert.equal(supportsManagedProcessIdentity("25.9.0", "linux"), false);
  assert.equal(supportsManagedProcessIdentity("26.14.0", "win32"), false);

  await assert.rejects(() => verifyProcessReader({ platform: "darwin", nodeVersion: "26.0.0" }), /Node\.js 26\.9\.0/);
  await assert.rejects(() => verifyProcessReader({ platform: "darwin", nodeVersion: "26.8.0" }), /Node\.js 26\.9\.0/);
  await assert.rejects(() => verifyProcessReader({
    platform: "darwin",
    nodeVersion: "26.14.0",
    loadReader: async () => { throw new Error("No such built-in module: node:ffi"); },
  }), /node:ffi/);
  await assert.rejects(() => verifyProcessReader({
    platform: "darwin",
    nodeVersion: "26.14.0",
    loadReader: async () => ({
      boot: "boot",
      identity: () => ({ pid: process.pid, group: process.pid, started: "u:1", boot: "boot", uid: -1, effectiveUid: -1, zombie: false }),
      environment: () => Buffer.from("A=1\0"),
    }),
  }), /node:ffi/);
  await assert.rejects(() => verifyProcessReader({ platform: "win32", nodeVersion: "26.14.0" }), /仅支持 macOS 与 Linux/);

  if (supportsManagedProcessIdentity()) {
    await verifyProcessReader();
  }
});

test("并发进程盘点会合并为单次批次扫描，顺序两次确认保持独立扫描", async () => {
  const calls: Array<{ tokens: readonly string[]; pids: Array<number | null> }> = [];
  const gates: Array<ReturnType<typeof Promise.withResolvers<ManagedSnapshot>>> = [];
  const emptySnapshot = (): ManagedSnapshot => ({ matches: new Map(), identities: new Map(), unreadable: new Set() });
  const coalesced = createScanCoalescer(async (tokens, executions = []) => {
    calls.push({ tokens, pids: executions.map(item => item.pid) });
    const gate = Promise.withResolvers<ManagedSnapshot>();
    gates.push(gate);
    return gate.promise;
  });

  const first = coalesced(["t1"], [{ pid: 101, executionToken: "t1" }]);
  assert.equal(calls.length, 1);

  const aborted = new AbortController();
  const second = coalesced(["t2"], [{ pid: 102, executionToken: "t2" }]);
  const third = coalesced(["t3"], [{ pid: 103, executionToken: "t3" }], aborted.signal);
  const fourth = coalesced(["t2", "t4"], [{ pid: 104, executionToken: "t4" }]);
  aborted.abort(new Error("caller aborted"));
  await assert.rejects(third, /caller aborted/);
  assert.equal(calls.length, 1);

  const snap1 = emptySnapshot();
  gates[0].resolve(snap1);
  assert.equal(await first, snap1);

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { tokens: ["t2", "t4"], pids: [102, 104] });
  const snap2 = emptySnapshot();
  gates[1].resolve(snap2);
  assert.deepEqual(await Promise.all([second, fourth]), [snap2, snap2]);

  // Sequential confirming scan after the first settles must trigger a new independent scan.
  const confirm = coalesced(["t1"], [{ pid: 101, executionToken: "t1" }]);
  assert.equal(calls.length, 3);
  const snap3 = emptySnapshot();
  gates[2].resolve(snap3);
  assert.equal(await confirm, snap3);
});

test("合批扫描按剩余预算分批避免短超时截断，且部分扫描发现的子进程证据直接交付不丢弃", async () => {
  const calls: Array<{ tokens: readonly string[]; deadline: number }> = [];
  const gates: Array<ReturnType<typeof Promise.withResolvers<ManagedSnapshot>>> = [];
  const coalesced = createScanCoalescer(async (tokens, _executions = [], _signal, deadline = 0) => {
    calls.push({ tokens, deadline });
    const gate = Promise.withResolvers<ManagedSnapshot>();
    gates.push(gate);
    return gate.promise;
  });

  const now = performance.now();
  const initial = coalesced(["init"], [], undefined, now + 5000);
  const shortScan = coalesced(["short"], [], undefined, now + 80);
  const longA = coalesced(["longA"], [execution], undefined, now + 2000);
  const longB = coalesced(["longB"], [], undefined, now + 2400);

  gates[0].resolve(census([]));
  await initial;

  // Short-budget request runs in its own batch without truncating long-budget callers.
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { tokens: ["short"], deadline: now + 80 });
  const shortPartial = { ...census([]), partial: true as const };
  gates[1].resolve(shortPartial);
  assert.equal(await shortScan, shortPartial);

  // Similar long-budget callers coalesce, and a partial snapshot carrying a child sighting is delivered directly.
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], { tokens: ["longA", "longB"], deadline: now + 2000 });
  const child = { ...trusted, pid: 201, parent: root.pid, group: 201, started: "21" };
  const partialWithChild: ManagedSnapshot = {
    boot: "boot",
    matches: new Map([["longA", []], ["longB", []]]),
    identities: new Map([[root.pid, root]]),
    processes: new Map([
      [root.pid, { pid: root.pid, parent: 1, group: root.group, uid: root.uid!, zombie: false }],
      [child.pid, { pid: child.pid, parent: root.pid, group: child.group, uid: child.uid!, zombie: false }],
    ]),
    unreadable: new Set([child.pid]),
    partial: true,
  };
  gates[2].resolve(partialWithChild);
  const [gotA, gotB] = await Promise.all([longA, longB]);
  assert.equal(gotA, partialWithChild);
  assert.equal(gotB, partialWithChild);

  // Save the blocking observation from the partial scan; after the parent exits and the child is reparented,
  // only that saved observation keeps the execution from being falsely released.
  const first = assessExecution(execution, gotA);
  assert.equal(first.presence, "unknown");
  assert.ok(first.observedProcesses.some(item => item.pid === child.pid));

  const reparentedChild = { ...child, parent: 1 };
  const next = assessExecution({ ...execution, observedProcesses: first.observedProcesses }, census([reparentedChild]));
  assert.equal(next.presence, "unknown");
  assert.ok(next.observedProcesses.some(item => item.pid === child.pid));
});
