import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createExecutionRecovery } from "./execution-recovery.ts";
import { initializePa } from "./storage/pa.ts";
import { Store } from "./store.ts";

const token = "recovery-test-token";

function fixture(t: TestContext, stage: "claim" | "queue" | "attempt") {
  const root = mkdtempSync(join(tmpdir(), "windrose-pa-recovery-"));
  const path = join(root, "workstation.sqlite");
  let store = new Store(path, false);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  let db = store.memoryWriteDatabase();
  initializePa(db);
  const { assignmentId, taskId } = store.createTask("p", "codex", "原首派指令");
  db.prepare("INSERT INTO pa_mandates (id,title,status,data) VALUES ('m','委托','active',?)")
    .run(JSON.stringify({ used: 1 }));
  db.prepare(`INSERT INTO pa_events (id,scope,mandateId,type,text,data,createdAt,status)
    VALUES ('input','chat','m','input','','{}',?,'done')`).run(new Date().toISOString());
  db.prepare(`INSERT INTO pa_actions (id,mandateId,inputId,payload,snapshot,digest,status,taskId,assignmentId)
    VALUES ('action','m','input','{}','{}','digest','accepted',?,?)`).run(taskId, assignmentId);
  db.prepare("UPDATE assignments SET pa_action_id='action',pa_execution_snapshot='{}' WHERE id=?").run(assignmentId);
  assert.equal(store.claim(true, () => {})?.assignmentId, assignmentId);
  if (stage !== "claim") {
    store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
    store.recordAcpVersion(assignmentId, 2);
    store.setExecutionSession(assignmentId, "original-session", "local");
    store.setRunning(assignmentId);
    if (stage === "attempt") store.recordPromptAttempt(assignmentId, undefined, "original-session");
  }
  store.close();
  store = new Store(path, false);
  db = store.memoryWriteDatabase();
  store.recover();
  const assignment = () => db.prepare(`SELECT state,error,settlement_kind,prompt_session_id,execution_session_id
    FROM assignments WHERE id=?`).get(assignmentId)!;
  const used = () => db.prepare("SELECT json_extract(data,'$.used') AS used FROM pa_mandates WHERE id='m'").get()?.used;
  return { assignmentId, taskId, assignment, used, db, store };
}

test("自动派发领取后尚未启动工具，重启复用原派发和已扣额度", t => {
  const f = fixture(t, "claim");
  assert.equal(f.assignment().state, "queued");
  assert.equal(f.used(), 1);
  const verified: string[][] = [];
  const claimed = f.store.claim(true, (assignmentId, actionId) => { verified.push([assignmentId, actionId]); });
  assert.equal(claimed?.assignmentId, f.assignmentId);
  assert.deepEqual(verified, [[f.assignmentId, "action"]]);
  assert.equal(claimed.instruction, "原首派指令");
});

test("SDK 排队中断，确认旧工具停止后按原 ID 回队", async t => {
  const f = fixture(t, "queue");
  assert.equal(f.assignment().state, "needs_check");
  assert.equal(f.assignment().settlement_kind, "pa_recovering_unsent");
  assert.equal(f.store.claim(true, () => {}), undefined);
  let inspections = 0;
  const changes: string[] = [];
  const recovery = createExecutionRecovery(f.store, taskId => { changes.push(taskId); }, () => false, async () => {
    inspections++;
    assert.equal(f.assignment().state, "needs_check");
    return { identities: new Map(), unreadable: new Set(), matches: new Map([[token, []]]) };
  });
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.ok(inspections >= 2);
  assert.deepEqual(changes, [f.taskId]);
  assert.equal(f.assignment().state, "queued");
  assert.equal(f.assignment().execution_session_id, null);
  assert.equal(f.used(), 1);
  assert.equal(f.store.claim(true, () => {})?.assignmentId, f.assignmentId);
});

test("执行恢复不能重新入队已撤销且未写出的自动派发", async t => {
  const f = fixture(t, "queue");
  f.db.prepare("UPDATE pa_actions SET status='obsolete' WHERE id='action'").run();
  const recovery = createExecutionRecovery(f.store, () => {}, () => false, async () => ({
    identities: new Map(), unreadable: new Set(), matches: new Map([[token, []]]),
  }));
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(f.assignment().state, "interrupted");
  assert.match(String(f.assignment().error), /已撤销.*未发送/);
  assert.equal(f.store.claim(true, () => {}), undefined);
  assert.equal(f.used(), 1, "恢复器不修改委托额度");
});

test("检测到会话回退的自动派发不重新入队", t => {
  const f = fixture(t, "queue");
  f.db.prepare("UPDATE pa_actions SET sessionRewound=1 WHERE id='action'").run();
  const execution = f.store.checkedExecutions(f.assignmentId)[0];
  assert.ok(f.store.finishRecoveredExecution(execution));
  assert.equal(f.assignment().state, "failed");
  assert.match(String(f.assignment().error), /不再有效.*未发送/);
});

test("记录写出尝试后重启，确认旧工具停止仍保留结果待核对", async t => {
  const f = fixture(t, "attempt");
  assert.equal(f.assignment().state, "needs_check");
  assert.equal(f.assignment().prompt_session_id, "original-session");
  const recovery = createExecutionRecovery(f.store, () => {}, () => false, async () => ({
    identities: new Map(), unreadable: new Set(), matches: new Map([[token, []]]),
  }));
  recovery.wake(true);
  await recovery.waitForIdle();
  assert.equal(f.assignment().state, "needs_check");
  assert.equal(f.assignment().settlement_kind, "pa_prompt_unknown");
  assert.match(String(f.assignment().error), /结果未知/);
  assert.equal(f.used(), 1);
  assert.equal(f.store.claim(true, () => {}), undefined);
  assert.deepEqual(f.store.checkedExecutions(), []);
  const manual = f.store.checkedExecutions(f.assignmentId)[0];
  assert.ok(manual);
  assert.ok(f.store.finishCheckedExecution(manual, "用户已核对"));
  assert.equal(f.assignment().state, "failed");
});
