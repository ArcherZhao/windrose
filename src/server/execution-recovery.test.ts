import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assessExecution, readManagedProcess, type ExecutionIdentity, type ManagedProcess, type ManagedSnapshot } from "../tools/managed-execution.ts";
import { createExecutionRecovery } from "./execution-recovery.ts";
import { Store } from "./store.ts";

const token = "assignment-token";
const credentials = { uid: process.getuid?.(), effectiveUid: process.geteuid?.() };
const root: ManagedProcess = { ...credentials, pid: 100, started: "10000", boot: "boot", group: 100 };
const helper: ManagedProcess = { ...credentials, pid: 110, started: "15000", boot: "boot", group: 110 };
const execution = { pid: root.pid, executionToken: token, rootIdentity: root, observedProcesses: [helper] };
function scan(identities: ManagedProcess[], unreadable: number[] = [], matches: ManagedProcess[] = []): ManagedSnapshot {
  return { identities: new Map(identities.map(process => [process.pid, process])),
    unreadable: new Set(unreadable), matches: new Map([[token, matches]]) };
}

function inspectExecution(execution: ExecutionIdentity, snapshot: ManagedSnapshot) {
  return assessExecution(execution, snapshot).presence;
}

test("只有关系证据内的进程阻止释放，关系外不可读的进程不阻塞", () => {
  const unrelated = { ...credentials, pid: 200, group: 200, parent: 1, started: "20000", boot: "boot" };
  assert.equal(inspectExecution(execution, scan([unrelated], [unrelated.pid])), "absent");
  // In the root's group, even unreadable, it is related.
  const member = { ...unrelated, group: root.group };
  assert.equal(inspectExecution(execution, scan([member], [member.pid])), "unknown");
  // Without a root identity the saved PID still names the tool's session (Linux).
  const unrooted = { ...execution, rootIdentity: null };
  assert.equal(inspectExecution(unrooted, scan([unrelated], [unrelated.pid])), "absent");
  const inSession = { ...unrelated, session: root.pid };
  assert.equal(inspectExecution(unrooted, scan([inSession], [inSession.pid])), "unknown");
});

test("进程组切换不改变已知身份，PID 与进程组数值复用不会阻塞", () => {
  const groupChanged = { ...helper, group: 300 };
  assert.equal(inspectExecution(execution, scan([groupChanged])), "running");
  assert.equal(inspectExecution({ ...execution, executionToken: null }, scan([groupChanged])), "running");
  assert.equal(inspectExecution(execution, scan([{ ...root, started: "30000" }, { ...helper, started: "31000" }])), "absent");
  assert.equal(inspectExecution(execution, scan([{ ...root, boot: "new-boot" }, { ...helper, boot: "new-boot" }])), "absent");
  assert.equal(inspectExecution(execution, scan([groupChanged], [], [groupChanged])), "running");
});


test("底层身份读取降级不是 PID 已被复用的证据", () => {
  const opaque = { ...helper, started: "u:15000" };
  const saved = { ...execution, observedProcesses: [opaque] };
  assert.equal(inspectExecution(saved, scan([helper])), "unknown");
  assert.equal(inspectExecution(saved, scan([{ ...helper, boot: undefined }])), "unknown");
  assert.equal(inspectExecution(saved, scan([{ ...opaque, started: "u:18000" }])), "absent");
});


test("有明确归属疑点的进程仍阻止释放", () => {
  const unrelated = { pid: 201, group: 201, started: "20000", boot: "boot" };
  const snapshot = scan([unrelated], [unrelated.pid]);
  assert.equal(inspectExecution(execution, snapshot), "absent");
  assert.equal(inspectExecution(execution, { ...snapshot, ambiguousMatches: new Map([[token, [unrelated]]]) }), "unknown");
  assert.equal(inspectExecution(execution, scan([helper], [helper.pid])), "running");
});

test("全局扫描失败仍拒绝核对存活根进程，可定点停止且等待有效扫描才释放", {
  skip: !["darwin", "linux"].includes(process.platform) || Number(process.versions.node.split(".")[0]) < 26,
  timeout: 10_000,
}, async t => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  const exited = once(child, "exit");
  const store = new Store(":memory:");
  let closing = false;
  let unavailable = true;
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => {
    if (unavailable) throw new Error("无法枚举测试进程");
    return scan([]);
  });
  t.after(async () => {
    closing = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await recovery.waitForIdle();
    store.close();
  });
  await once(child, "spawn");
  const rootIdentity = await readManagedProcess(child.pid!);
  assert.ok(rootIdentity);
  const { taskId, assignmentId } = store.createTask("project", "codex", "本轮执行");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, child.pid!, rootIdentity);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "无法确认退出", true);
  const checked = store.checkedExecutions(assignmentId)[0];
  await assert.rejects(recovery.confirmStopped(checked, () => store.finishCheckedExecution(checked, "人工核对")), /仍有可确认的存活进程/);
  await recovery.waitForIdle();
  assert.equal(store.requestCheckedExecutionStop(assignmentId).status, 202);
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.deepEqual(await exited, [null, "SIGTERM"]);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  unavailable = false;
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "interrupted");
});

test("后台扫描慢且失败时已知根进程仍按停止预算升级信号", {
  skip: !["darwin", "linux"].includes(process.platform) || Number(process.versions.node.split(".")[0]) < 26,
  timeout: 10_000,
}, async t => {
  const child = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => {});
    process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  const store = new Store(":memory:");
  let closing = false;
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async (_tokens, _executions, _signal, deadline) => {
    await delay(Math.max(0, (deadline ?? performance.now() + 1500) - performance.now()));
    throw new Error("测试扫描超时");
  });
  t.after(async () => {
    closing = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
    await recovery.waitForIdle();
    store.close();
  });
  await once(child.stdout, "data");
  const identity = await readManagedProcess(child.pid!);
  assert.ok(identity);
  const { taskId, assignmentId } = store.createTask("project", "codex", "停止测试");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, child.pid!, identity);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  store.requestCheckedExecutionStop(assignmentId);
  const started = performance.now();
  recovery.wake(true);
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.ok(performance.now() - started < 1500, "慢扫描不应推迟升级信号");
  await recovery.waitForIdle();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
});

test("已失去组长的同组成员换组后仍占用会话，连续确认退出才结算", async t => {
  const store = new Store(":memory:");
  const rootIdentity = { ...root, uid: 501, effectiveUid: 501 };
  const child = { ...rootIdentity, pid: 101, started: "10001", parent: 1 };
  let current = scan([child]);
  let closing = false;
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => current);
  t.after(async () => {
    closing = true;
    await recovery.waitForIdle();
    store.close();
  });
  const { taskId, assignmentId } = store.createTask("project", "codex", "旧执行");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, rootIdentity.pid, rootIdentity);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(store.checkedExecutions(assignmentId)[0].observedProcesses?.[0].blockingOnly, true);
  current = scan([{ ...child, group: child.pid }]);
  for (let attempt = 0; attempt < 2; attempt++) {
    recovery.wake(true);
    await recovery.waitForIdle();
    assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  }
  current = scan([]);
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "failed");
});

test("部分扫描或扫描失败中断连续缺失核验", async t => {
  const store = new Store(":memory:");
  let closing = false;
  let snapshots: (ManagedSnapshot | Error)[] = [];
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => {
    const snapshot = snapshots.shift();
    if (!snapshot || snapshot instanceof Error) throw snapshot ?? new Error("测试扫描耗尽");
    return snapshot;
  });
  t.after(async () => { closing = true; await recovery.waitForIdle(); store.close(); });
  const { assignmentId, taskId } = store.createTask("project", "codex", "连续核对");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, root.pid, root);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  for (const middle of [{ ...scan([]), partial: true as const }, new Error("清单读取失败")]) {
    snapshots = [scan([]), middle];
    recovery.wake(true);
    await recovery.waitForIdle();
    assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  }
  snapshots = [scan([]), scan([])];
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "failed");
});

test("阻塞证据持久化失败后先保留并重试，避免换组后丢失证据", async t => {
  const store = new Store(":memory:");
  let closing = false;
  let failWrite = true;
  const rootIdentity = { ...root, uid: 501, effectiveUid: 501 };
  const child = { ...rootIdentity, pid: 101, started: "10001", parent: 1 };
  const replace = store.replaceExecutionProcesses.bind(store);
  store.replaceExecutionProcesses = (...args) => {
    if (failWrite) throw new Error("测试写入失败");
    replace(...args);
  };
  let current = scan([child]);
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => current);
  t.after(async () => { closing = true; await recovery.waitForIdle(); store.close(); });
  const { assignmentId, taskId } = store.createTask("project", "codex", "保存失败");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, rootIdentity.pid, rootIdentity);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.deepEqual(store.checkedExecutions(assignmentId)[0].observedProcesses, []);
  current = scan([{ ...child, group: child.pid }]);
  failWrite = false;
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(store.checkedExecutions(assignmentId)[0].observedProcesses?.[0].blockingOnly, true);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
});

test("核对证据写入暂时失败，工作机关闭前仍须保存并在重启后保持占用", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let closing = false;
  let failWrite = true;
  const child = { ...root, pid: 101, started: "10001", parent: 1 };
  const replace = store.replaceExecutionProcesses.bind(store);
  store.replaceExecutionProcesses = (...args) => {
    if (failWrite) throw new Error("本轮持久化失败");
    replace(...args);
  };
  const original = createExecutionRecovery(store, () => {}, () => closing, async () => scan([child]));
  const { assignmentId, taskId } = store.createTask("project", "codex", "重启核对");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, root.pid, root);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "待核对", true);
  original.wake(true);
  await original.waitForIdle();
  assert.deepEqual(store.checkedExecutions(assignmentId)[0].observedProcesses, []);
  closing = true;
  failWrite = false;
  await original.close();
  assert.equal(store.checkedExecutions(assignmentId)[0].observedProcesses?.[0].pid, child.pid);
  store.recover();
  const moved = { ...child, group: child.pid };
  let restartedClosing = false;
  const restarted = createExecutionRecovery(store, () => {}, () => restartedClosing, async () => scan([moved]));
  for (let attempt = 0; attempt < 2; attempt++) {
    restarted.wake(true);
    await restarted.waitForIdle();
    assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  }
  restartedClosing = true;
  await restarted.close();
});

test("关闭途中完成的扫描保留证据，SQLite 暂时忙时当轮重试", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const child = { ...root, pid: 101, started: "10001", parent: 1 };
  const started = Promise.withResolvers<void>();
  const completed = Promise.withResolvers<ManagedSnapshot>();
  let closing = false;
  let writeAttempts = 0;
  const replace = store.replaceExecutionProcesses.bind(store);
  store.replaceExecutionProcesses = (...args) => {
    if (++writeAttempts === 1) throw Object.assign(new Error("测试 SQLITE_BUSY"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
    replace(...args);
  };
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => {
    started.resolve();
    return completed.promise;
  });
  const { assignmentId } = store.createTask("project", "codex", "关闭途中扫描");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, root.pid, root);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "待核对", true);
  recovery.wake(true);
  await started.promise;
  closing = true;
  const shutdown = recovery.close();
  completed.resolve(scan([child]));
  await shutdown;
  assert.equal(writeAttempts, 2);
  assert.equal(store.checkedExecutions(assignmentId)[0].observedProcesses?.[0].pid, child.pid);
});

test("部分扫描已确认标记且身份存活时拒绝人工结算", {
  skip: !["darwin", "linux"].includes(process.platform) || Number(process.versions.node.split(".")[0]) < 26,
  timeout: 10_000,
}, async t => {
  const child = spawn(process.execPath, ["-e", 'console.log("ready"); setInterval(() => {}, 1000)'],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(child, "exit");
  const store = new Store(":memory:");
  let closing = false;
  let snapshot: ManagedSnapshot;
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => snapshot);
  t.after(async () => { closing = true; child.kill(); await exited; await recovery.close(); store.close(); });
  await once(child.stdout, "data");
  const identity = await readManagedProcess(child.pid!);
  assert.ok(identity);
  const { assignmentId, taskId } = store.createTask("project", "codex", "部分核对");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.replaceExecutionProcesses(assignmentId, token, "active", [{ ...identity, started: "", blockingOnly: true }]);
  store.fail(assignmentId, "待核对", true);
  snapshot = { ...scan([identity], [], [identity]), partial: true };
  const confirm = () => {
    const checked = store.checkedExecutions(assignmentId)[0];
    return recovery.confirmStopped(checked, () => store.finishCheckedExecution(checked, "本机确认"));
  };
  await assert.rejects(confirm, /仍有可确认的存活进程/);
  await recovery.waitForIdle();
  const observation = store.checkedExecutions(assignmentId)[0].observedProcesses?.[0];
  assert.equal(observation?.started, identity.started);
  assert.equal(observation?.confirmedOwner, true);
  assert.equal(observation?.blockingOnly, true);
  // Later inventories can lack the marker. Previously confirmed identity must
  // still prevent an operator override while the real process remains alive.
  snapshot = scan([identity]);
  await assert.rejects(confirm, /仍有可确认的存活进程/);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
});

test("后台停止后发现的进程独立获得 TERM 退出时间", {
  skip: !["darwin", "linux"].includes(process.platform) || Number(process.versions.node.split(".")[0]) < 26,
  timeout: 10_000,
}, async t => {
  const store = new Store(":memory:");
  let closing = false;
  const children = [0, 1].map(() => {
    const child = spawn(process.execPath, ["-e", `process.on("SIGTERM", () => setTimeout(() => process.exit(0), 250));
      process.stdout.write("ready\\n"); setInterval(() => {}, 1000);`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    return { child, exited: once(child, "exit"), ready: once(child.stdout, "data") };
  });
  let cycles = 0;
  const recovery = createExecutionRecovery(store, () => {}, () => closing, async () => {
    cycles++;
    if (cycles === 2) await delay(350);
    const included = cycles === 1 ? children.slice(0, 1) : children;
    const identities = (await Promise.all(included.map(({ child }) => readManagedProcess(child.pid!))))
      .filter((identity): identity is ManagedProcess => identity !== undefined);
    return scan(identities, [], identities);
  });
  t.after(async () => {
    closing = true;
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.all(children.map(({ exited }) => exited));
    await recovery.waitForIdle();
    store.close();
  });
  await Promise.all(children.map(({ ready }) => ready));
  const identity = await readManagedProcess(children[0].child.pid!);
  assert.ok(identity);
  const { taskId, assignmentId } = store.createTask("project", "codex", "独立停止窗口");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  store.setPid(assignmentId, identity.pid, identity);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  store.requestCheckedExecutionStop(assignmentId);
  recovery.wake(true);
  assert.deepEqual(await Promise.all(children.map(({ exited }) => exited)), [[0, null], [0, null]]);
  await recovery.waitForIdle();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "interrupted");
});

test("缺检查点的历史待核对记录：原进程组仍有存活成员时拒绝本机确认，成员退出后可确认", async t => {
  const store = new Store(":memory:");
  const member = { ...credentials, pid: 301, parent: 1, group: 300, started: "30001", boot: "boot" };
  let current = scan([member]);
  const recovery = createExecutionRecovery(store, () => {}, () => false, async () => current);
  t.after(async () => {
    await recovery.waitForIdle();
    store.close();
  });
  const { taskId, assignmentId } = store.createTask("project", "codex", "历史执行");
  store.claim(true);
  store.setPid(assignmentId, 300);
  store.setRunning(assignmentId);
  store.fail(assignmentId, "旧执行待核对", true);
  // Records from before execution checkpoints only kept the PID.
  store["db"].prepare("DELETE FROM assignment_execution_checkpoints WHERE assignment_id = ?").run(assignmentId);
  const legacy = store.checkedExecutions(assignmentId)[0];
  assert.equal(legacy.executionToken, null);
  // Only the PID was kept, so a live member of that group cannot be told apart from the old tool.
  await assert.rejects(recovery.confirmStopped(legacy, () => store.finishCheckedExecution(legacy, "已在本机确认")),
    /进程组仍存在/);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  current = scan([]);
  const settled = await recovery.confirmStopped(legacy, () => store.finishCheckedExecution(legacy, "已在本机确认"));
  assert.deepEqual(settled, { taskId, assignmentId });
  assert.equal(store.taskDetail(taskId).assignments[0].state, "failed");
});

test("同批一条派发结算失败时，其他派发的新证据照常保存，失败的一条重新确认", async t => {
  const store = new Store(":memory:");
  let closing = false;
  const rootA = { ...root, uid: 501, effectiveUid: 501 };
  const rootB = { ...rootA, pid: 200, group: 200, started: "20000" };
  const childB = { ...rootB, pid: 201, started: "20001", parent: 1 };
  // A is absent twice; on the second scan B's root has exited, leaving a child in its group,
  // which then leaves the group. Only evidence saved from that scan keeps B occupied.
  const snapshots = [scan([rootB]), scan([childB])];
  const recovery = createExecutionRecovery(store, () => {}, () => closing,
    async () => snapshots.shift() ?? scan([{ ...childB, group: childB.pid }]));
  t.after(async () => { closing = true; await recovery.waitForIdle(); store.close(); });
  const dispatch = (project: string, identity: ManagedProcess, executionToken: string) => {
    const created = store.createTask(project, "codex", "旧执行");
    store.claim(true);
    store.recordExecutionCheckpoint(created.assignmentId, { executionToken });
    store.setPid(created.assignmentId, identity.pid, identity);
    store.setRunning(created.assignmentId);
    store.fail(created.assignmentId, "旧执行待核对", true);
    return created;
  };
  const first = dispatch("project-a", rootA, token);
  const second = dispatch("project-b", rootB, "token-b");
  const finish = store.finishCheckedExecution.bind(store);
  let busy = true;
  store.finishCheckedExecution = execution => {
    if (busy && execution.assignmentId === first.assignmentId) throw new Error("SQLITE_BUSY");
    return finish(execution);
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    recovery.wake(true);
    await recovery.waitForIdle();
  }
  assert.ok(store.checkedExecutions(second.assignmentId)[0].observedProcesses?.some(item => item.pid === childB.pid));
  assert.equal(store.taskDetail(second.taskId).assignments[0].state, "needs_check");
  assert.equal(store.taskDetail(first.taskId).assignments[0].state, "needs_check");
  busy = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    recovery.wake(true);
    await recovery.waitForIdle();
  }
  assert.equal(store.taskDetail(first.taskId).assignments[0].state, "failed");
  assert.equal(store.taskDetail(second.taskId).assignments[0].state, "needs_check");
});
