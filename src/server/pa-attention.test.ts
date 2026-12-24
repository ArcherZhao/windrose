import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { dismissAttention, syncAttention } from "./pa-attention.ts";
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
    },
    readPaConfig({ enabled: true, apiKeyEnv: "TEST_PA_NO_KEY" }),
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
