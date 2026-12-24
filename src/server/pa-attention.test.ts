import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { attentionTarget, dismissAttention, inspectionUnknown, resetInspection, syncAttention } from "./pa-attention.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { PersonalAgent } from "./pa-service.ts";
import { delivery, scanSettled } from "./pa-results.ts";
import { ProjectCatalog } from "./project-management.ts";
import { Store } from "./store.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { digest as sourceDigest } from "./storage/pa.ts";

const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
const proposal = { kind: "project", projectId: "one", tool: "codex", instruction: "检查报告", resultGrant: "full" };
function setup(t: TestContext, resultGrant = "full") {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = join(cwd, "main.sqlite");
  let now = Date.UTC(2026, 0, 1);
  const signals = new Map<string, { executionId: string; lastProgressAt: number; waiting: boolean } | null>();
  let reads = 0;
  let store = new Store(database, false);
  t.after(() => store.close());
  const config = {
    port: 0,
    databasePath: database,
    timeoutMs: 1000,
    projects: [{ id: "one", cwd, name: "项目" }],
    tools: [tool],
  };
  const open = () => new PersonalAgent(
    {
      store,
      config,
      projects: new ProjectCatalog(config.projects, store),
      schedule: () => {},
      requireTool: () => tool,
      approvalEnabled: () => false,
      now: () => now,
      progress: (id: string) => { reads++; return signals.get(id); },
    },
    readPaConfig({ enabled: true, followUp: true, apiKeyEnv: "TEST_PA_NO_KEY" }),
  );
  let pa = open();
  function draft(projectId = "one") {
    const scope = randomUUID();
    const id = randomUUID();
    pa.run("INSERT INTO pa_mandates(id,title,scope) VALUES(?,?,?)", id, "测试", scope);
    const grantId = pa.grant(scope, "input");
    const event = pa.event(scope, id, "input", "检查", {}, grantId);
    pa.source(scope, grantId, event, event, sourceDigest("检查"));
    const { actionId, digest } = pa.draft(pa.mandate(id), event, { ...proposal, projectId, resultGrant });
    const request = { recipient: pa.recipient, requestId: randomUUID(), revision: 1, digest, decision: "confirm" };
    return { scope, id, actionId, grantId, request, confirm: () => pa.command("decision", actionId, request) };
  }
  const a = draft();
  const { assignmentId, taskId, grantId } = a.confirm().body as Record<string, string>;
  // Confirmation wakes the PA while the dispatch is still queued.
  now += 60_000;
  const settle = () => {
    const project = pa.host.projects.requireActive("one");
    store.succeed(assignmentId, "报告正文", { id: "session", scope: sessionScopes(project, tool).scope });
    scanSettled(pa);
    return pa.get("SELECT id FROM pa_events WHERE grantId=? AND type='notice'", grantId)!.id;
  };
  const summarize = (notice: string, followUpNeeded = true, sourceGoal: string | null = a.actionId) => {
    const { grantId, scope } = pa.get("SELECT grantId,scope FROM pa_events WHERE id=?", notice)!;
    const evidence = delivery(pa, grantId, scope);
    pa.source(scope, grantId, notice, evidence.reference, evidence.version, taskId);
    const event = pa.event(scope, a.id, "answer", "缺少验证", {
      acceptance: "evidence_summary", sourceGoal: sourceGoal ?? undefined,
      goalRevision: pa.mandate(a.id).goalRevision, followUpNeeded,
      taskId, assignmentId, references: [evidence.reference], originalSources: [evidence.reference],
    }, grantId);
    pa.run("UPDATE pa_events SET status='done',decision=? WHERE id=?", event, notice);
    return event;
  };
  return {
    get pa() { return pa; }, assignmentId, taskId, mandateId: a.id, grantId, settle, summarize,
    reopen() { store.close(); store = new Store(database, false); pa = open(); },
    sync: (ready = true) => writeTransaction(pa.db, () => syncAttention(pa, ready)),
    inspect: (batches?: string[]) => writeTransaction(pa.db, () => syncAttention(pa, false, { inspect: true, checkRetest: false, batches })),
    advance(ms: number) { now += ms; },
    get now() { return now; },
    get reads() { return reads; },
    signals,
    running(id = assignmentId) {
      pa.run("UPDATE assignments SET state='running' WHERE id=?", id);
      signals.set(id, { executionId: randomUUID(), lastProgressAt: now, waiting: false });
    },
    dismiss: (ids: string[]) => writeTransaction(pa.db, () => dismissAttention(pa, ids, true)),
  };
}

test("B01 缺项仅关联当前总结，暂停和重启后保留处理状态", t => {
  const f = setup(t);
  const eventId = f.summarize(f.settle());
  const [item] = f.sync();
  assert.equal(item.reason, "gap");
  assert.equal(item.eventId, eventId);
  assert.equal(item.canRetest, true);
  assert.equal(item.transient, false);
  assert.doesNotMatch(JSON.stringify(item), /报告正文|缺少验证/);
  f.pa.revise(f.mandateId, 1, "paused");
  assert.deepEqual(f.sync(), []);
  f.pa.revise(f.mandateId, 2);
  assert.deepEqual(f.sync(), [item]);
  assert.deepEqual(f.dismiss([item.id]), [item.id]);
  f.reopen();
  assert.deepEqual(f.sync(), []);
});

test("B01b 撤权后按新填写的验收条件重新授权，只有新总结可准备补测", t => {
  const f = setup(t);
  const oldEvent = f.summarize(f.settle());
  const [oldItem] = f.sync();
  assert.equal(oldItem.canRetest, true);
  f.pa.mutate("revoke", f.grantId, { version: 1 });
  assert.deepEqual(f.sync(), []);
  const mandate = f.pa.mandate(f.mandateId);
  f.pa.link(mandate, f.taskId, f.assignmentId, "full", null, "检查重启后的首次写入");
  scanSettled(f.pa);
  const notice = f.pa.get("SELECT id FROM pa_events WHERE scope=? AND type='notice'", mandate.scope)!.id;
  const newEvent = f.summarize(notice, true, null);
  const [item] = f.sync();
  assert.notEqual(item.id, oldItem.id);
  assert.equal(item.eventId, newEvent);
  assert.equal(item.canRetest, true);
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", oldEvent)!.status, "revoked");
  assert.deepEqual(f.dismiss([oldItem.id]), []);
  f.pa.run("UPDATE pa_events SET data=json_set(data,'$.sourceGoal','old-action') WHERE id=?", newEvent);
  assert.equal(f.sync()[0].canRetest, false);
  f.pa.run("UPDATE pa_events SET data=json_remove(data,'$.sourceGoal') WHERE id=?", newEvent);
  f.pa.run("UPDATE pa_task_links SET acceptanceRevision=0 WHERE assignmentId=?", f.assignmentId);
  assert.equal(f.sync()[0].canRetest, false);
});

test("B02 缺少模型、总结失败和恢复按实际状态变化，迟到处理不影响新项", t => {
  const f = setup(t);
  const notice = f.settle();
  const [waiting] = f.sync(false);
  assert.equal(waiting.reason, "model_unavailable");
  assert.equal(waiting.transient, true);
  assert.deepEqual(f.sync(), []);
  f.pa.run("UPDATE pa_events SET status='failed' WHERE id=?", notice);
  const [failed] = f.sync();
  assert.equal(failed.reason, "summary_failed");
  assert.equal(failed.retryOf, notice);
  assert.deepEqual(f.dismiss([waiting.id]), []);
  assert.deepEqual(f.sync(), [failed]);
  f.summarize(notice, false);
  assert.deepEqual(f.sync(), []);
});

test("B02 仅状态的正常交付无待处理项，核对异常优先于总结", t => {
  const f = setup(t, "status");
  f.settle();
  assert.deepEqual(f.sync(false), []);
  f.pa.run("UPDATE assignments SET state='needs_check' WHERE id=?", f.assignmentId);
  assert.equal(f.sync()[0].reason, "needs_check");
  f.pa.run("UPDATE assignments SET state='succeeded' WHERE id=?", f.assignmentId);
  assert.deepEqual(f.sync(), []);
});

test("B05 原失败和新派发分别处理，重扫不恢复已经处理的旧失败", t => {
  const f = setup(t);
  f.pa.run("UPDATE assignments SET state='failed' WHERE id=?", f.assignmentId);
  scanSettled(f.pa);
  const [failure] = f.sync();
  assert.equal(failure.reason, "failed");
  const next = f.pa.host.store.enqueue(f.taskId, "codex", "补测", null);
  f.pa.link(f.pa.mandate(f.mandateId), f.taskId, next.assignmentId, "status");
  f.pa.host.store.succeed(next.assignmentId, "通过");
  scanSettled(f.pa);
  assert.deepEqual(f.sync(), [failure]);
  f.dismiss([failure.id]);
  assert.deepEqual(f.sync(), []);
});

test("B05 处理合并卡的一部分，迟到请求不能关闭新派发的异常", t => {
  const f = setup(t);
  f.pa.run("UPDATE assignments SET state='failed' WHERE id=?", f.assignmentId);
  const [first] = f.sync();
  const next = f.pa.host.store.enqueue(f.taskId, "codex", "补测", null);
  f.pa.link(f.pa.mandate(f.mandateId), f.taskId, next.assignmentId, "status");
  f.pa.run("UPDATE assignments SET state='failed' WHERE id=?", next.assignmentId);
  const [, second] = f.sync();
  assert.deepEqual(f.dismiss([first.id, first.id]), [first.id]);
  assert.deepEqual(f.dismiss([first.id]), []);
  assert.deepEqual(f.sync(), [second]);
});

test("B02 已知后台异常优先显示，仍可定位获准总结", t => {
  const f = setup(t, "first");
  const notice = f.settle();
  f.pa.run("UPDATE assignments SET settlement_kind='automatic_timeout' WHERE id=?", f.assignmentId);
  const eventId = f.summarize(notice);
  const [item] = f.sync();
  assert.equal(item.reason, "timeout");
  assert.equal(item.eventId, eventId);
  assert.equal(item.transient, false);
  assert.deepEqual(f.dismiss([item.id]), [item.id]);
  f.reopen();
  assert.deepEqual(f.sync(), []);
});

test("B02 需人工核对的总结保留原入口，不能从不可核对的目标准备补测", t => {
  const f = setup(t);
  const eventId = f.summarize(f.settle());
  f.pa.run("UPDATE pa_events SET data=json_set(data,'$.acceptance','needs_review') WHERE id=?", eventId);
  const [item] = f.sync();
  assert.equal(item.reason, "needs_review");
  assert.equal(item.eventId, eventId);
  assert.equal(item.canRetest, false);
});

for (const change of ["goal", "report", "legacy"]) {
  test("B02a 历史核对总结仅保留在时间线 " + change, t => {
    const f = setup(t);
    const eventId = f.summarize(f.settle());
    f.pa.run("UPDATE pa_events SET data=json_set(data,'$.acceptance','needs_review') WHERE id=?", eventId);
    assert.equal(f.sync()[0].eventId, eventId);
    if (change === "goal") f.pa.revise(f.mandateId, 1, "active", true);
    if (change === "report") f.pa.run("UPDATE results SET text='更正' WHERE assignment_id=?", f.assignmentId);
    if (change === "legacy") f.pa.run("UPDATE pa_events SET data=json_remove(data,'$.goalRevision','$.followUpNeeded') WHERE id=?", eventId);
    assert.deepEqual(f.sync(), []);
    assert.equal(f.pa.view().events.find(event => event.id === eventId)?.text, "缺少验证");
  });
}

for (const change of ["revoked", "deleted", "cancelled", "goal", "report", "rewound"]) {
  test("B06 待处理项跟随来源和续聊资格变化 " + change, t => {
    const f = setup(t);
    f.summarize(f.settle());
    const [item] = f.sync();
    if (change === "revoked") f.pa.run("UPDATE pa_grants SET active=0 WHERE id=?", f.grantId);
    if (change === "deleted") f.pa.run("UPDATE tasks SET lifecycle='deleted' WHERE id=?", f.taskId);
    if (change === "cancelled") f.pa.revise(f.mandateId, 1, "cancelled");
    if (change === "goal") f.pa.revise(f.mandateId, 1, "active", true);
    if (change === "report") f.pa.run("UPDATE results SET text='更正' WHERE assignment_id=?", f.assignmentId);
    if (change === "rewound") f.pa.run("UPDATE pa_actions SET sessionRewound=1 WHERE assignmentId=?", f.assignmentId);
    if (change === "rewound") assert.deepEqual(f.sync(), [{ ...item, canRetest: false }]);
    else assert.deepEqual(f.sync(), []);
  });
}

const minute = 60_000;
test("B03 启动、未知、首答后和用户交互期间不累计停滞时间", t => {
  const f = setup(t, "status");
  f.inspect();
  f.pa.run("UPDATE assignments SET state='starting' WHERE id=?", f.assignmentId);
  f.advance(minute);
  f.inspect();
  assert.equal(f.reads, 0);
  f.running();
  f.signals.delete(f.assignmentId);
  f.advance(minute);
  assert.deepEqual(f.inspect(), []);
  assert.deepEqual([...inspectionUnknown(f.pa)], [f.assignmentId]);
  assert.equal(f.pa.view().mandates[0].links[0].progressUnknown, true);
  f.signals.set(f.assignmentId, null);
  f.advance(21 * minute);
  assert.deepEqual(f.inspect(), []);
  assert.equal(inspectionUnknown(f.pa).size, 0);
  assert.equal(f.pa.view().mandates[0].links[0].progressUnknown, undefined);
  f.running();
  f.advance(minute);
  f.inspect();
  f.advance(19 * minute);
  f.signals.get(f.assignmentId)!.waiting = true;
  assert.deepEqual(f.inspect(), []);
  f.advance(22 * minute);
  assert.deepEqual(f.inspect(), []);
  f.signals.get(f.assignmentId)!.waiting = false;
  f.signals.get(f.assignmentId)!.lastProgressAt = f.now;
  f.advance(minute);
  assert.deepEqual(f.inspect(), []);
  f.advance(19 * minute);
  assert.deepEqual(f.inspect(), []);
  f.advance(minute);
  assert.equal(f.inspect()[0].reason, "stalled");
  f.signals.set(f.assignmentId, null);
  assert.deepEqual(f.sync(), []);
});

test("B08 关闭跟进时不采样，恢复后的首次观察和委托暂停均重新起算", t => {
  const f = setup(t, "status");
  f.running();
  f.pa.config.followUp = false;
  f.pa.wake();
  f.advance(30 * minute);
  f.pa.wake();
  assert.equal(f.pa.view().attention, undefined);
  assert.equal(f.reads, 0);
  f.reopen();
  f.pa.wake();
  assert.deepEqual(f.pa.view().attention, []);
  f.advance(19 * minute);
  const control = (revision: number, action: string) => f.pa.command("control", f.mandateId, {
    recipient: f.pa.recipient, requestId: randomUUID(), revision, action,
  });
  control(1, "pause");
  control(2, "resume");
  f.advance(minute);
  f.pa.wake();
  assert.deepEqual(f.pa.view().attention, []);
  f.advance(20 * minute);
  f.pa.wake();
  assert.equal(f.pa.view().attention?.[0]?.reason, "stalled");
});

test("B04 限频巡检，忽略后恢复及复发使用新身份", t => {
  const f = setup(t, "status");
  f.running();
  const start = f.now;
  assert.deepEqual(f.inspect(), []);
  const reads = f.reads;
  f.advance(minute - 1);
  f.inspect();
  assert.equal(f.reads, reads);
  f.advance(19 * minute - 1);
  assert.deepEqual(f.inspect(), []);
  f.advance(2);
  assert.deepEqual(f.sync(), []);
  assert.deepEqual(f.inspect(), []);
  f.advance(minute);
  const [first] = f.inspect();
  assert.equal(first.reason, "stalled");
  assert.equal(first.lastProgressAt, new Date(start).toISOString());
  assert.equal(first.waitedMs, 21 * minute);
  assert.equal(first.transient, true);
  assert.equal(first.canRetest, false);
  assert.equal(first.createdAt, new Date(f.now).toISOString());
  for (let i = 0; i < 3; i++) {
    f.advance(minute);
    assert.equal(f.inspect()[0].id, first.id);
  }
  assert.deepEqual(f.dismiss([first.id]), [first.id]);
  f.advance(minute);
  assert.deepEqual(f.inspect(), []);
  f.signals.get(f.assignmentId)!.lastProgressAt = f.now;
  assert.deepEqual(f.sync(), []);
  f.advance(20 * minute);
  const [second] = f.inspect();
  assert.notEqual(second.id, first.id);
  assert.deepEqual(f.dismiss([first.id]), []);
  assert.deepEqual(f.sync(), [second]);
  assert.equal(f.pa.all("SELECT id FROM pa_events WHERE type='notice'").length, 0);
  assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?", f.assignmentId)!.state, "running");
});

test("B05 同一委托下两次运行独立处理，恢复一项不影响另一项", t => {
  const f = setup(t, "status");
  const batches: string[] = [];
  f.running();
  f.inspect();
  f.advance(20 * minute);
  const [first] = f.inspect(batches);
  assert.equal(batches.length, 1);
  assert.match(batches[0], /^[0-9a-f]{32}$/);
  assert.deepEqual(attentionTarget(f.pa, batches[0]), { taskId: f.taskId, assignmentId: f.assignmentId });
  assert.deepEqual(f.dismiss([first.id]), [first.id]);
  assert.equal(attentionTarget(f.pa, batches[0]), undefined);
  const next = f.pa.host.store.enqueue(f.taskId, "codex", "补测", null);
  f.pa.link(f.pa.mandate(f.mandateId), f.taskId, next.assignmentId, "status");
  f.running(next.assignmentId);
  f.advance(minute);
  f.inspect();
  f.advance(20 * minute);
  const [second] = f.inspect(batches);
  assert.equal(batches.length, 1);
  assert.equal(second.assignmentId, next.assignmentId);
  assert.deepEqual(attentionTarget(f.pa, batches[0]), { taskId: f.taskId, assignmentId: next.assignmentId });
  f.signals.get(f.assignmentId)!.lastProgressAt = f.now;
  f.advance(minute);
  assert.equal(f.inspect()[0].id, second.id);
  assert.deepEqual(f.dismiss([first.id]), []);
  assert.equal(f.sync()[0].id, second.id);
  f.pa.host.store.succeed(f.assignmentId, "已恢复");
  f.reopen();
  f.advance(minute);
  f.inspect(batches);
  assert.equal(attentionTarget(f.pa, batches[0]), undefined);
  f.advance(20 * minute);
  assert.equal(f.inspect(batches)[0].id, second.id);
  assert.equal(batches.length, 1);
  assert.deepEqual(attentionTarget(f.pa, batches[0]), { taskId: f.taskId, assignmentId: next.assignmentId });
  f.pa.host.store.succeed(next.assignmentId, "已完成");
  assert.deepEqual(f.sync(), []);
  assert.equal(attentionTarget(f.pa, batches[0]), undefined);
});

test("B04 到达阈值时复核执行，恰好恢复不产生提醒", t => {
  const f = setup(t, "status");
  f.running();
  f.inspect();
  f.advance(20 * minute);
  const read = f.pa.host.progress!;
  let checks = 0;
  f.pa.host.progress = id => {
    if (++checks === 2) f.signals.get(id)!.lastProgressAt = f.now;
    return { ...read(id)! };
  };
  assert.deepEqual(f.inspect(), []);
  assert.equal(f.pa.get("SELECT id FROM pa_attention WHERE grantId=?", f.grantId), undefined);
  f.advance(minute);
  assert.deepEqual(f.inspect(), []);
});

test("B03 重启、暂停恢复及新执行身份均重新计时，保留同来源处理记录", t => {
  const f = setup(t, "status");
  f.running();
  f.inspect();
  f.advance(20 * minute);
  const [item] = f.inspect();
  f.dismiss([item.id]);
  f.reopen();
  f.advance(25 * minute);
  assert.deepEqual(f.inspect(), []);
  f.advance(20 * minute);
  assert.deepEqual(f.inspect(), []);
  f.pa.revise(f.mandateId, 1, "paused");
  resetInspection(f.pa, f.mandateId);
  f.pa.revise(f.mandateId, 2, "active");
  f.advance(25 * minute);
  assert.deepEqual(f.inspect(), []);
  f.advance(20 * minute);
  assert.deepEqual(f.inspect(), []);
  f.signals.get(f.assignmentId)!.executionId = randomUUID();
  f.advance(minute);
  assert.deepEqual(f.inspect(), []);
  f.advance(20 * minute);
  const [next] = f.inspect();
  assert.notEqual(next.id, item.id);
  assert.deepEqual(f.dismiss([item.id]), []);
});

for (const change of ["revoked", "deleted", "cancelled"]) {
  test("B06 停滞提醒跟随授权和任务失效 " + change, t => {
    const f = setup(t, "status");
    f.running();
    f.inspect();
    f.advance(20 * minute);
    const [item] = f.inspect();
    if (change === "revoked") f.pa.run("UPDATE pa_grants SET active=0 WHERE id=?", f.grantId);
    if (change === "deleted") f.pa.run("UPDATE tasks SET lifecycle='deleted' WHERE id=?", f.taskId);
    if (change === "cancelled") f.pa.revise(f.mandateId, 1, "cancelled");
    const { batchId } = f.pa.get("SELECT batchId FROM pa_attention WHERE grantId=?", f.grantId)!;
    assert.equal(attentionTarget(f.pa, batchId), undefined);
    f.pa.wake();
    assert.equal(f.pa.get("SELECT id FROM pa_attention WHERE grantId=?", f.grantId), undefined);
    assert.deepEqual(f.dismiss([item.id]), []);
    assert.deepEqual(f.sync(), []);
  });
}

test("B05 同轮旧项恢复与新项加入沿用原批次，清空后再停滞才创建新批次", t => {
  const f = setup(t, "status");
  const batches: string[] = [];
  f.running();
  f.inspect(batches);
  f.advance(20 * minute);
  f.inspect(batches);
  const next = f.pa.host.store.enqueue(f.taskId, "codex", "补测", null);
  f.pa.link(f.pa.mandate(f.mandateId), f.taskId, next.assignmentId, "status");
  f.running(next.assignmentId);
  f.advance(minute);
  f.inspect(batches);
  f.advance(20 * minute);
  f.signals.get(f.assignmentId)!.lastProgressAt = f.now;
  assert.equal(attentionTarget(f.pa, batches[0]), undefined);
  assert.equal(f.inspect(batches)[0].assignmentId, next.assignmentId);
  assert.equal(batches.length, 1);
  assert.equal(attentionTarget(f.pa, batches[0])?.assignmentId, next.assignmentId);
  f.signals.get(next.assignmentId)!.lastProgressAt = f.now;
  f.advance(minute);
  assert.deepEqual(f.inspect(batches), []);
  f.advance(20 * minute);
  assert.equal(f.inspect(batches).length, 2);
  assert.equal(batches.length, 2);
  assert.notEqual(batches[0], batches[1]);
  assert.equal(attentionTarget(f.pa, batches[0]), undefined);
});

function assertAttentionBatchIndex(pa: PersonalAgent) {
  const index = pa.db.prepare("PRAGMA index_list(pa_attention)").all().find(row => row.name === "pa_attention_batch");
  assert.equal(index?.partial, 1);
  const columns = pa.db.prepare("PRAGMA index_info(pa_attention_batch)").all();
  assert.deepEqual(columns.map(row => row.name), ["batchId", "createdAt", "id"]);
}

test("B05 新库为待发送的停滞批次建立部分索引", t => {
  const f = setup(t);
  assertAttentionBatchIndex(f.pa);
  f.reopen();
  assertAttentionBatchIndex(f.pa);
});

test("B05 升级旧库保留已忽略记录，同来源恢复观察不补发", t => {
  const f = setup(t, "status");
  const batches: string[] = [];
  f.running();
  f.inspect();
  f.advance(20 * minute);
  const [item] = f.inspect();
  f.dismiss([item.id]);
  f.pa.db.exec("DROP INDEX IF EXISTS pa_attention_batch; ALTER TABLE pa_attention DROP COLUMN batchId");
  f.reopen();
  assertAttentionBatchIndex(f.pa);
  f.advance(minute);
  f.inspect(batches);
  f.advance(20 * minute);
  assert.deepEqual(f.inspect(batches), []);
  assert.deepEqual(batches, []);
  const row = f.pa.get("SELECT * FROM pa_attention WHERE grantId=?", f.grantId)!;
  assert.equal(row.id, item.id);
  assert.ok(row.dismissedAt);
  assert.match(row.batchId, /^[0-9a-f]{32}$/);
  assert.equal(attentionTarget(f.pa, row.batchId), undefined);
});

test("B06 发送前重新核对等待、执行身份、暂停和开关", t => {
  const f = setup(t, "status");
  const batches: string[] = [];
  f.running();
  f.inspect();
  f.advance(20 * minute);
  f.inspect(batches);
  const resolve = () => attentionTarget(f.pa, batches[0]);
  assert.ok(resolve());
  const progress = f.signals.get(f.assignmentId)!;
  progress.waiting = true;
  assert.equal(resolve(), undefined);
  progress.waiting = false;
  f.pa.config.followUp = false;
  assert.equal(resolve(), undefined);
  f.pa.config.followUp = true;
  assert.ok(resolve());
  f.pa.revise(f.mandateId, 1, "paused");
  assert.equal(resolve(), undefined);
  resetInspection(f.pa, f.mandateId);
  f.pa.revise(f.mandateId, 2);
  assert.equal(resolve(), undefined);
  f.advance(minute);
  f.inspect(batches);
  f.advance(20 * minute);
  f.inspect(batches);
  assert.equal(batches.length, 1);
  assert.ok(resolve());
  progress.executionId = randomUUID();
  assert.equal(resolve(), undefined);
});
