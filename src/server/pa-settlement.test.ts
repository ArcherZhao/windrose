import assert from "node:assert/strict";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readMemoryConfig } from "../memory/config.ts";
import { readPaConfig } from "../pa/config.ts";
import { Subagents } from "../tools/session-observations.ts";
import type { ToolOptions } from "../tools/adapter.ts";
import { createApp, type ServiceConfig } from "./main.ts";
import { PaDispatch } from "./pa-dispatch.ts";
import { assignmentStatus, delivery, resultPage, scanSettled } from "./pa-results.ts";
import { ProjectCatalog } from "./project-management.ts";
import { Store } from "./store.ts";
import { digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-settlement-")));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
  const config: ServiceConfig = {
    port: 0, databasePath: join(root, "main.sqlite"), timeoutMs: 5000, pushNotifications: false,
    projects: [{ id: "one", cwd, name: "项目" }], tools: [tool],
    memory: { enabled: false, root: join(root, "memory") },
    personalAgent: { enabled: false },
  };
  const open = (runtimeCompatible = false) => {
    const store = new Store(config.databasePath, false);
    const paConfig = readPaConfig(config.personalAgent);
    const executionTool = runtimeCompatible ? {
      ...tool, privateEnvKeys: [readMemoryConfig(config.memory, process.cwd()).dreaming.apiKeyEnv, paConfig.apiKeyEnv],
    } : tool;
    const recipient = runtimeCompatible
      ? digest([store.memoryIdentity().workstationUuid, paConfig.provider, paConfig.baseUrl, paConfig.model])
      : "fixture";
    const pa = new PaDispatch({ store, config: { ...config, tools: [executionTool] }, projects: new ProjectCatalog(config.projects, store),
      requireTool: () => executionTool, approvalEnabled: () => false, schedule: () => {} }, recipient);
    function draft() {
      const scope = randomUUID(), id = randomUUID();
      pa.run("INSERT INTO pa_mandates(id,title,scope) VALUES(?,?,?)", id, "测试", scope);
      const grantId = pa.grant(scope, "input");
      const event = pa.event(scope, id, "input", "检查报告", {}, grantId);
      pa.source(scope, grantId, event, event, digest("检查报告"));
      const preview = pa.draft(pa.mandate(id), event, {
        kind: "project", projectId: "one", tool: "codex", instruction: "检查报告", resultGrant: "full",
      });
      return { ...preview, id, scope, grantId,
        confirm: () => writeTransaction(pa.db, () => pa.action(preview.actionId,
          { revision: 1, digest: preview.digest, decision: "confirm" }, false)) };
    }
    return { store, pa, draft };
  };
  return { root, config, open };
}

function delivered(store: Store, assignmentId: string, text = "已启动测试") {
  store.succeed(assignmentId, text, { id: assignmentId, scope: "x" },
    undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, []);
}

test("A15/A16/A22/A28 PA 已交付待核对仍占用目录，拒绝保留后台，重启后结算扫描去重", t => {
  const f = fixture(t);
  let { pa, store, draft } = f.open();
  t.after(() => store.close());
  const a = draft(), b = draft();
  const first = a.confirm() as { assignmentId: string; taskId: string; grantId: string };
  store.claim(false, (id, action) => pa.validateAssignment(id, action));
  delivered(store, first.assignmentId);
  const status = assignmentStatus(pa, first.assignmentId)!;
  assert.equal(status.delivery, "delivered");
  assert.equal(status.background, "unknown");
  assert.equal(status.directoryHeld, true);
  assert.equal(status.sessionReleased, false);
  assert.deepEqual((b.confirm() as any).conflicts, [{ taskId: first.taskId, assignmentId: first.assignmentId }]);
  scanSettled(pa);
  assert.equal(pa.all("SELECT id FROM pa_events WHERE type='notice'").length, 0);
  const checked = store.checkedExecutions(first.assignmentId)[0];
  assert.throws(() => store.finishCheckedExecution(checked, "保留", true), /PA 派发须确认后台实际停止/);
  store.close();
  ({ pa, store, draft } = f.open());
  assert.equal(assignmentStatus(pa, first.assignmentId)!.directoryHeld, true);
  const restored = store.checkedExecutions(first.assignmentId)[0];
  assert.ok(store.finishCheckedExecution(restored, "确认停止"));
  const stopped = delivery(pa, first.grantId, a.scope);
  assert.equal(stopped.settlement, "manual_stop");
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.checked, true);
  assert.equal(stopped.directoryHeld, false);
  scanSettled(pa);
  scanSettled(pa);
  assert.equal(pa.all("SELECT id FROM pa_events WHERE type='notice'").length, 1);
  store.close();
  ({ pa, store, draft } = f.open());
  scanSettled(pa);
  assert.equal(pa.all("SELECT id FROM pa_events WHERE type='notice'").length, 1);
  assert.ok(draft().confirm().assignmentId);
});

test("A22 自动核对空备注仍显示核对状态，自动停止与正常收尾区分", t => {
  const { pa, store, draft } = fixture(t).open();
  t.after(() => store.close());
  for (const stop of [false, true]) {
    const a = draft();
    const { assignmentId, grantId } = a.confirm() as { assignmentId: string; grantId: string };
    store.claim(false, (id, action) => pa.validateAssignment(id, action));
    store.recordExecutionCheckpoint(assignmentId, { executionToken: "fixture-token" });
    if (stop) store.recordLiveStop(assignmentId);
    delivered(store, assignmentId);
    store.finishCheckedExecution(store.checkedExecutions(assignmentId)[0]);
    const data = delivery(pa, grantId, a.scope);
    assert.equal(data.checked, true);
    assert.equal(data.stopped, stop);
    assert.equal(data.settlement, stop ? "automatic_stop" : "automatic_check");
    assert.equal(data.background, stop ? "stopped" : "settled");
  }
});

test("A7/A16/A28 真实本机 HTTP 禁止已撤权 PA 保留后台，普通手动仍能释放且关联后不自动总结", async t => {
  const f = fixture(t);
  let { pa, store, draft } = f.open();
  const a = draft();
  const first = a.confirm() as { assignmentId: string; taskId: string };
  delivered(store, first.assignmentId);
  const second = store.enqueue(first.taskId, "codex", "用户手动补测", null);
  delivered(store, second.assignmentId);
  pa.run("UPDATE pa_grants SET active=0,version=version+1 WHERE id=?", a.grantId);
  store.close();
  let app: ReturnType<typeof createApp> | undefined;
  let host = "";
  t.after(async () => { await app?.close(); });
  async function launch() {
    await app?.close();
    app = createApp(f.config, { assistantCwd: join(f.root, "assistant") });
    host = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  async function request(path: string, expected: number, body?: object, binding?: string) {
    const response = await fetch(host + path, { method: body ? "POST" : "GET",
      headers: body ? { "content-type": "application/json", "idempotency-key": randomUUID(),
        "x-windrose-expected-workstation": binding! } : {},
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  }
  await launch();
  let binding = (await request("/api/bootstrap", 200)).workstationUuid;
  const detail = await request("/api/tasks/" + first.taskId, 200);
  assert.equal(detail.assignments[0].paOriginated, true);
  assert.equal(detail.assignments[1].paOriginated, false);
  const paPath = "/api/assignments/" + first.assignmentId + "/confirm-stopped";
  const manualPath = "/api/assignments/" + second.assignmentId + "/confirm-stopped";
  await request(paPath, 409, { keepRunning: true, note: "保留" }, binding);
  await request(manualPath, 200, { keepRunning: true, note: "保留" }, binding);
  await launch();
  binding = (await request("/api/bootstrap", 200)).workstationUuid;
  await request(paPath, 409, { keepRunning: true, note: "保留" }, binding);
  const after = await request("/api/tasks/" + first.taskId, 200);
  assert.equal(after.assignments[0].state, "needs_check");
  assert.equal(after.assignments[1].state, "succeeded");
  assert.equal(after.assignments[1].settlementKind, "background_retained");
  await app!.close();
  app = undefined;
  ({ pa, store, draft } = f.open());
  try {
    const m = pa.mandate(a.id);
    assert.throws(() => writeTransaction(pa.db, () => pa.link(m, first.taskId, second.assignmentId, "full")), /原验收条件已失效/);
    const link = writeTransaction(pa.db, () => pa.link(m, first.taskId, second.assignmentId, "full", null, "核对重启测试"));
    const value = delivery(pa, link.grantId, m.scope);
    assert.equal(value.background, "unknown");
    assert.equal(value.sessionReleased, true);
    assert.equal(value.directoryHeld, false);
    scanSettled(pa);
    const notices = pa.all("SELECT status,text FROM pa_events WHERE type='notice' AND grantId=?", link.grantId);
    assert.equal(notices.length, 1);
    assert.equal(notices[0].status, "done");
    assert.match(notices[0].text, /后台是否结束未核实/);
    assert.equal(pa.get("SELECT acceptance FROM pa_task_links WHERE grantId=?", link.grantId)!.acceptance, "核对重启测试");
    pa.run("UPDATE pa_grants SET active=0 WHERE id=?", link.grantId);
    assert.equal(pa.get("SELECT acceptance FROM pa_task_links WHERE grantId=?", link.grantId)!.acceptance, null);
  } finally { store.close(); }
});

test("A25 明确替换当前草稿时允许重开旧预览，旧确认始终失效", t => {
  const { pa, store, draft } = fixture(t).open();
  t.after(() => store.close());
  const a = draft();
  const old = pa.get("SELECT * FROM pa_actions WHERE id=?", a.actionId)!;
  const newer = writeTransaction(pa.db, () => pa.draft(pa.revise(a.id, 1), old.inputId, JSON.parse(old.payload)));
  assert.throws(() => writeTransaction(pa.db, () => pa.action(a.actionId, { revision: 2 }, true)), /已有新草稿/);
  const next = writeTransaction(pa.db, () => pa.action(a.actionId, { revision: 2, replacePending: true }, true));
  assert.equal(pa.get("SELECT status FROM pa_actions WHERE id=?", newer.actionId)!.status, "obsolete");
  assert.notEqual(next.actionId, a.actionId);
  assert.throws(() => a.confirm());
});

test("A30 证据读取保留游标且不允许从 UTF-16 代理项中间开始", t => {
  const { pa, store, draft } = fixture(t).open();
  t.after(() => store.close());
  const a = draft();
  const { assignmentId, grantId } = a.confirm() as { assignmentId: string; grantId: string };
  delivered(store, assignmentId, "甲".repeat(649) + "😀" + "余");
  const record = delivery(pa, grantId, a.scope);
  const first = resultPage(record, 650);
  assert.equal(first.cursor, "0");
  assert.equal(first.nextCursor, "649");
  assert.equal(resultPage(record, 650, "first", first.nextCursor).text, "😀余");
  assert.throws(() => resultPage(record, 650, "first", "650"), /不能分割字符/);
});

test("V2.4 已有核对回执的升级恢复区分人工停止与遗留后台保留", t => {
  const f = fixture(t);
  let { pa, store, draft } = f.open();
  t.after(() => store.close());
  const a = draft();
  const first = a.confirm() as { assignmentId: string; taskId: string };
  const manual = store.createTask("one", "codex", "普通派发");
  for (const item of [first, manual]) {
    delivered(store, item.assignmentId);
    // Model the two old release receipts and their identical free-text note
    // without invoking the now-forbidden retention path on a PA assignment.
    const target = "/api/assignments/" + item.assignmentId + "/confirm-stopped";
    const note = "历史核对";
    store.command("owner", randomUUID(), target,
      item === first ? { keepRunning: true, note } : { confirmedStopped: true, note },
      () => {
        pa.run("UPDATE assignments SET state='succeeded',resolution=? WHERE id=?", note, item.assignmentId);
        return { status: 200, body: item };
      });
  }
  pa.db.exec("ALTER TABLE assignments DROP COLUMN settlement_kind");
  store.close();
  ({ pa, store, draft } = f.open());
  const restored = assignmentStatus(pa, first.assignmentId)!;
  assert.equal(restored.state, "needs_check");
  assert.equal(restored.directoryHeld, true);
  assert.equal(restored.background, "unknown");
  const stopped = assignmentStatus(pa, manual.assignmentId)!;
  assert.equal(stopped.settlement, "manual_stop");
  assert.equal(stopped.stopped, true);
});

test("V2.4.2 来源字段缺失的 PA 派发不能降级为普通派发", t => {
  const { pa, store, draft } = fixture(t).open();
  t.after(() => store.close());
  const a = draft();
  const queued = a.confirm() as { assignmentId: string; taskId: string };
  pa.run("UPDATE pa_grants SET active=0 WHERE id=?", a.grantId);
  pa.run("UPDATE assignments SET pa_action_id=NULL,pa_execution_snapshot=NULL WHERE id=?", queued.assignmentId);
  assert.equal(store.isPaOriginated(queued.assignmentId), true);
  assert.throws(() => store.paAssignment(queued.assignmentId), /关联缺失/);
  assert.equal(store.claim(false, () => assert.fail("缺失关联的派发不得领取"))?.assignmentId, undefined);
  assert.equal(store.checkedExecutions(queued.assignmentId).length, 1);

  const ordinary = store.enqueue(queued.taskId, "codex", "仅手动关联", null);
  const m = pa.mandate(a.id);
  pa.link(m, queued.taskId, ordinary.assignmentId, "status");
  assert.equal(store.isPaOriginated(ordinary.assignmentId), false);
  assert.equal(store.paAssignment(ordinary.assignmentId), undefined);
  assert.equal(store.claim(false, () => assert.fail("手动关联仍是普通派发"))?.assignmentId, ordinary.assignmentId);
});

test("V2.4.2 升级后已删除任务遗留的后台占用可通过本机核对解除", async t => {
  const f = fixture(t);
  let { pa, store, draft } = f.open();
  const a = draft();
  const first = a.confirm() as { assignmentId: string; taskId: string };
  delivered(store, first.assignmentId, "已删除任务的私有正文");
  const target = "/api/assignments/" + first.assignmentId + "/confirm-stopped";
  const note = "历史保留后台";
  store.command("owner", randomUUID(), target, { keepRunning: true, note }, () => {
    pa.run("UPDATE assignments SET state='succeeded',resolution=? WHERE id=?", note, first.assignmentId);
    return { status: 200, body: first };
  });
  store.changeTaskLifecycle(first.taskId, "archive");
  store.changeTaskLifecycle(first.taskId, "delete");
  pa.db.exec("ALTER TABLE assignments DROP COLUMN settlement_kind");
  store.close();
  ({ pa, store, draft } = f.open());
  try {
    assert.deepEqual(store.deletedPaChecks(), [{
      taskId: first.taskId, assignmentId: first.assignmentId, settlementKind: "background_retained", canRequestStop: false,
    }]);
    assert.equal(store.checkedExecutions(first.assignmentId).length, 1);
    assert.equal(draft().confirm().error !== undefined, true);
  } finally { store.close(); }

  const app = createApp(f.config, { assistantCwd: join(f.root, "assistant") });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const { workstationUuid } = await (await fetch(host + "/api/bootstrap")).json();
    assert.equal((await fetch(host + "/api/tasks/" + first.taskId)).status, 404);
    const response = await fetch(host + target, {
      method: "POST", headers: { "content-type": "application/json", "idempotency-key": randomUUID(),
        "x-windrose-expected-workstation": workstationUuid },
      body: JSON.stringify({ confirmedStopped: true, note: "已核对并停止" }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { taskId: first.taskId, assignmentId: first.assignmentId });
    assert.equal((await fetch(host + "/api/tasks/" + first.taskId)).status, 404);
  } finally { await app.close(); }

  ({ pa, store, draft } = f.open());
  try {
    assert.deepEqual(store.deletedPaChecks(), []);
    assert.equal(pa.get("SELECT state FROM assignments WHERE id=?", first.assignmentId)!.state, "succeeded");
    assert.ok(draft().confirm().assignmentId);
  } finally { store.close(); }
});

test("V2.4.2 服务崩溃恢复后首答仍在，后台中断明确保留至核对结束", t => {
  const f = fixture(t);
  const { pa, store, draft } = f.open();
  t.after(() => store.close());
  const a = draft();
  const first = a.confirm() as { assignmentId: string; grantId: string };
  store.claim(false, (id, action) => pa.validateAssignment(id, action));
  store.setRunning(first.assignmentId);
  store.succeed(first.assignmentId, "已收到父答复", { id: "root", scope: "x" },
    undefined, undefined, undefined, undefined, undefined, true, undefined,
    { parts: [], subagents: [{ childKey: "child", sessionId: "child", parentId: "root", state: "running", generation: 1,
      cancelSupported: false, text: "" }] },
    undefined, undefined, undefined, true);
  store.recover();
  assert.equal(delivery(pa, first.grantId, a.scope).settlement, "shutdown_interrupted");
  assert.equal(delivery(pa, first.grantId, a.scope).background, "unknown");
  scanSettled(pa);
  assert.equal(pa.all("SELECT * FROM pa_events WHERE type='notice'").length, 0);
  const execution = store.checkedExecutions(first.assignmentId)[0];
  assert.ok(store.finishCheckedExecution(execution, "已确认后台停止"));
  const fact = delivery(pa, first.grantId, a.scope);
  assert.equal(fact.settlement, "shutdown_interrupted");
  assert.equal(fact.background, "stopped");
  assert.equal(fact.stopped, true);
  assert.equal(fact.checked, true);
  assert.equal(fact.directoryHeld, false);
  scanSettled(pa);
  assert.equal(pa.all("SELECT * FROM pa_events WHERE type='notice'").length, 1);
});

test("V2.4.2 实际工作机关闭打断后台，重启后保留中断而非正常结算", async t => {
  const f = fixture(t);
  let { store, pa, draft } = f.open(true);
  const a = draft();
  const first = a.confirm() as { taskId: string; assignmentId: string; grantId: string };
  store.close();
  const app = createApp(f.config, {
    assistantCwd: join(f.root, "assistant"),
    execute: async (_, options) => {
      options.onProtocol?.(1);
      options.onSession?.("root");
      options.onReady?.();
      options.onSubagents?.([{ childKey: "child", sessionId: "child", parentId: "root", state: "running",
        generation: 1, text: "", cancelSupported: false }]);
      await options.onParentDelivered!({ text: "已启动测试", sessionId: "root" });
      await delay(60_000, undefined, { signal: options.signal });
      throw new Error("不应正常收尾");
    },
  });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    const path = host + "/api/tasks/" + first.taskId;
    let observed = false;
    for (let i = 0; i < 100; i++) {
      const task = await (await fetch(path)).json();
      if (task.assignments[0].result?.text === "已启动测试" && task.assignments[0].state === "running") {
        observed = true;
        break;
      }
      assert.notEqual(task.assignments[0].state, "failed", task.assignments[0].error);
      await delay(20);
    }
    assert.ok(observed, "需在首答已保存、后台仍执行时触发关闭");
  } finally { await app.close(); }

  ({ store, pa, draft } = f.open(true));
  try {
    const fact = delivery(pa, first.grantId, a.scope);
    assert.equal(fact.settlement, "shutdown_interrupted");
    assert.equal(fact.background, "stopped");
    assert.equal(fact.content.first, "已启动测试");
    assert.equal(fact.directoryHeld, false);
    scanSettled(pa);
    const notices = pa.all("SELECT text FROM pa_events WHERE type='notice' AND grantId=?", first.grantId);
    assert.equal(notices.length, 1);
    assert.match(notices[0].text, /服务中断后台工作/);
  } finally { store.close(); }
});

test("V2.4.2 服务崩溃后，已落库的人工停止与超时意图优先", t => {
  const { pa, store, draft } = fixture(t).open();
  t.after(() => store.close());
  for (const timedOut of [false, true]) {
    const a = draft();
    const first = a.confirm() as { assignmentId: string; grantId: string };
    store.claim(false, (id, action) => pa.validateAssignment(id, action));
    store.setRunning(first.assignmentId);
    store.recordExecutionCheckpoint(first.assignmentId, { executionToken: "token" + timedOut });
    if (timedOut) store.recordTimeoutStop(first.assignmentId);
    else store.recordLiveStop(first.assignmentId);
    store.succeed(first.assignmentId, "父答复", undefined, undefined, undefined, undefined,
      undefined, undefined, true, undefined, undefined, undefined, undefined, undefined, true);
    store.recover();
    assert.ok(store.finishCheckedExecution(store.checkedExecutions(first.assignmentId)[0]));
    const fact = delivery(pa, first.grantId, a.scope);
    assert.equal(fact.settlement, timedOut ? "automatic_timeout" : "automatic_stop");
    assert.equal(fact.background, timedOut ? "timeout" : "stopped");
  }
});

test("B04 本机无页面、无模型时按真实执行信号巡检，恢复后再次停滞用新提醒", { timeout: 15000 }, async t => {
  const f = fixture(t);
  f.config.personalAgent = { enabled: true, followUp: true, model: "", baseUrl: "" };
  const { store, draft } = f.open(true);
  const { assignmentId } = draft().confirm() as { assignmentId: string };
  store.close();

  const minute = 60_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const finish = Promise.withResolvers<void>();
  const started = Promise.withResolvers<ToolOptions>();
  let prompts = 0;
  const app = createApp(f.config, {
    assistantCwd: join(f.root, "assistant"),
    execute: async (_, options) => {
      options.onProtocol?.(1);
      options.workspace.bindSession(options.cwd, []);
      options.onSession?.("root");
      options.onReady?.();
      options.beforePromptWrite?.();
      options.onPromptAttempt?.(options.cwd, "root");
      options.onPromptSent?.();
      prompts++;
      started.resolve(options);
      await finish.promise;
      return { sessionId: "root", text: "运行完成" };
    },
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const options = await started.promise;
    // Observe SQLite before making any PA request. No open browser drives these scans.
    const db = new DatabaseSync(f.config.databasePath, { readOnly: true });
    try {
      const stalled = () => db.prepare("SELECT id FROM pa_attention WHERE reason='stalled' AND dismissedAt IS NULL").get();
      t.mock.timers.tick(minute);
      t.mock.timers.tick(19 * minute);
      assert.equal(stalled(), undefined);
      t.mock.timers.tick(minute);
      const first = stalled();
      assert.ok(first);
      const state = await (await fetch(address + "/api/pa/events")).json();
      assert.equal(state.ready, false, JSON.stringify(state));
      assert.equal(state.attention.length, 1);
      assert.equal(state.attention[0].id, first.id);
      assert.equal(state.attention[0].assignmentId, assignmentId);
      assert.equal(state.attention[0].waitedMs, 20 * minute);
      assert.doesNotMatch(JSON.stringify(state.attention), /只用于执行的正文/);
      const dismissed = await fetch(address + "/api/pa/attention/dismiss", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ recipient: state.recipient, requestId: randomUUID(), ids: [first.id] }),
      });
      assert.deepEqual(await dismissed.json(), { dismissedIds: [first.id] });
      t.mock.timers.tick(minute);
      assert.equal(stalled(), undefined);
      options.onVisibleText?.("只用于执行的正文");
      t.mock.timers.tick(minute);
      assert.equal(db.prepare("SELECT id FROM pa_attention WHERE reason='stalled'").get(), undefined);
      t.mock.timers.tick(19 * minute);
      const next = stalled();
      assert.ok(next);
      assert.notEqual(next.id, first.id);
      // Mirrored child state can arrive without any local approval or form object.
      const children = new Subagents(options.onSubagents!, options.onBackgroundWork, undefined, options.onExecutionProgress);
      children.setRoot("root");
      const child = (sessionId: string, state: string) => children.observe("root", {
        sessionUpdate: "subagent_update", sessionId, state: { state },
      });
      child("a", "requires_action");
      t.mock.timers.tick(minute);
      assert.equal(stalled(), undefined);
      t.mock.timers.tick(21 * minute);
      assert.equal(stalled(), undefined);
      child("a", "running");
      t.mock.timers.tick(minute);
      t.mock.timers.tick(19 * minute);
      assert.equal(stalled(), undefined);
      t.mock.timers.tick(minute);
      assert.ok(stalled());
      child("a", "requires_action");
      child("b", "running");
      t.mock.timers.tick(minute);
      assert.equal(stalled(), undefined);
      t.mock.timers.tick(20 * minute);
      assert.ok(stalled(), "等待中的子任务不能掩盖并行执行的停滞");
      assert.equal(prompts, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM assignments WHERE state='running'").get()?.n, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM pa_events WHERE requests>0").get()?.n, 0);
    } finally { db.close(); }
  } finally {
    finish.resolve();
    await app.close();
  }
});

test("B05/B07 无页面巡检提交后仅向选定设备投递，失败不重试，恢复后再停滞可重新提醒", { timeout: 15000 }, async t => {
  const f = fixture(t);
  f.config.personalAgent = { enabled: true, followUp: true };
  f.config.pushNotifications = true;
  f.config.pushVapidSubject = "mailto:fixture@example.invalid";
  const { store, draft } = f.open(true);
  const { assignmentId, taskId } = draft().confirm() as { assignmentId: string; taskId: string };
  store.close();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const sent: { id: string; payload: object }[] = [];
  const app = createApp(f.config, {
    assistantCwd: join(f.root, "assistant"),
    sendPush: async (device, payload) => {
      sent.push({ id: device.subscriptionId, payload });
      return 503;
    },
    execute: async (_, options) => {
      options.onProtocol?.(1);
      options.workspace.bindSession(options.cwd, []);
      options.onSession?.("root");
      options.onReady?.();
      options.beforePromptWrite?.();
      options.onPromptAttempt?.(options.cwd, "root");
      options.onPromptSent?.();
      started.resolve(options);
      await finish.promise;
      return { sessionId: "root", text: "已完成" };
    },
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const options = await started.promise;
    const post = async (path: string, body: object) => {
      const result = await fetch(origin + path, { method: "POST", headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body) });
      assert.equal(result.status, 200);
      return result.json();
    };
    let selected = "";
    for (const label of ["普通设备", "已选择设备"]) {
      const key = createECDH("prime256v1");
      const subscription = { label, endpoint: "https://fcm.googleapis.com/fcm/send/" + randomUUID(),
        keys: { p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
      const { id } = await post("/api/push/subscriptions", subscription);
      if (label === "已选择设备") {
        selected = id;
        await post("/api/pa/attention/device", { id, subscription, enabled: true });
      }
    }
    const advance = async (minutes: number) => {
      t.mock.timers.tick(minutes * 60_000);
      await delay(10);
    };
    const db = new DatabaseSync(f.config.databasePath, { readOnly: true });
    try {
      const batch = () => db.prepare("SELECT batchId FROM pa_attention WHERE reason='stalled'").get()?.batchId;
      await advance(1);
      await advance(20);
      const first = batch();
      assert.match(String(first), /^[a-f0-9]{32}$/);
      assert.deepEqual(sent, [{ id: selected, payload: { eventId: first, type: "pa_attention", taskId, assignmentId } }]);
      await advance(3);
      assert.equal(sent.length, 1);
      const state = await (await fetch(origin + "/api/pa/events")).json();
      assert.equal(state.attention[0].reason, "stalled");
      await post("/api/pa/attention/dismiss", { recipient: state.recipient, requestId: randomUUID(), ids: [state.attention[0].id] });
      await advance(1);
      assert.equal(sent.length, 1);
      options.onVisibleText?.("私有执行进展");
      await advance(1);
      assert.equal(batch(), undefined);
      await advance(19);
      assert.notEqual(batch(), first);
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1], { id: selected, payload: { eventId: batch(), type: "pa_attention", taskId, assignmentId } });
    } finally { db.close(); }
  } finally {
    finish.resolve();
    await app.close();
  }
});
