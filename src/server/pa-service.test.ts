import { DatabaseSync } from "node:sqlite";
import { initializePa } from "./storage/pa.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { PersonalAgent } from "./pa-service.ts";
import { ProjectCatalog } from "./project-management.ts";
import { Store } from "./store.ts";
import { writeTransaction } from "./storage/sqlite.ts";

const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
const proposal = { kind: "project", projectId: "one", tool: "codex", instruction: "检查报告" };
function setup(t: TestContext, persistent = false) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = persistent ? join(cwd, "main.sqlite") : ":memory:";
  const store = new Store(database, false);
  t.after(() => store.close());
  const config = {
    port: 0,
    databasePath: ":memory:",
    timeoutMs: 1000,
    projects: [{ id: "one", cwd, name: "项目" }],
    tools: [tool],
  };
  const pa = new PersonalAgent(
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
  return { pa, store, cwd };
}

test("单次派发需要确认，目录互斥且重复确认不重复入队", (t) => {
  const { pa } = setup(t);
  const input = pa.event("chat", null, "input", "测试");
  const confirm = (draft: { actionId: string; digest: string }) =>
    pa.command("decision", draft.actionId, {
      requestId: randomUUID(),
      recipient: pa.recipient,
      decision: "confirm",
      digest: draft.digest,
    });
  const a = pa.draft(input, proposal);
  const b = pa.draft(input, proposal);
  assert.equal(pa.all("SELECT * FROM assignments").length, 0);
  const result = confirm(a);
  assert.deepEqual(confirm(a).body, result.body);
  assert.throws(() => confirm(b), /目录/);
  assert.equal(pa.all("SELECT * FROM assignments WHERE client_submitted_at IS NOT NULL").length, 1);
});

test("清除闲聊保护待处理引用、消息及完整草稿", (t) => {
  const { pa } = setup(t);
  const old = pa.event("chat", null, "input", "清除");
  const quoteId = pa.event("chat", null, "answer", "待引用");
  const draft = pa.draft(old, proposal);
  const input = pa.event("chat", null, "input", "继续", { quoteId }, "pending");
  pa.command("clear-chat", "", { requestId: randomUUID(), recipient: pa.recipient });
  const body = (id: string) => pa.get("SELECT text FROM pa_events WHERE id=?", id)?.text;
  assert.equal(body(old), "");
  assert.equal(body(input), "继续");
  assert.equal(body(quoteId), "待引用");
  assert.equal(pa.view().actions.find((a) => a.id === draft.actionId)?.payload.instruction, proposal.instruction);
});

test("中断后只自动重试两次且预算重置", async (t) => {
  const { pa } = setup(t);
  const id = pa.event("chat", null, "input", "重试");
  for (let n = 1; n <= 3; n++) {
    pa.run("UPDATE pa_events SET status='running',requests=7,calls=10 WHERE id=?", id);
    pa.start();
    clearInterval(pa.timer);
    const row = pa.get("SELECT * FROM pa_events WHERE id=?", id)!;
    assert.equal(row.status, n < 3 ? "pending" : "failed");
    assert.equal(row.requests + row.calls, 0);
  }
  await pa.close();
});

test("旧库有活动派发先阻止迁移，结束后保留对话、草稿正文和任务链接，重启不重复", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE assignments(id TEXT,state TEXT,pa_action_id TEXT,pa_execution_snapshot TEXT);
      INSERT INTO assignments VALUES('a','running','action',NULL);
      CREATE TABLE pa_grants(id);
      CREATE TABLE pa_standing(id);
      CREATE TABLE pa_attention(id);
      CREATE TABLE pa_sources(id);
      CREATE TABLE pa_mandates(id,title);
      INSERT INTO pa_mandates VALUES('m','原委托');
      CREATE TABLE pa_events(id,mandateId,type,text,data,createdAt,status,requests,calls,usage,seq);
      INSERT INTO pa_events VALUES('e','m','input','保留','{}','2026','done',1,0,NULL,1);
      CREATE TABLE pa_actions(id,mandateId,inputId,payload,snapshot,digest,status,taskId,assignmentId,sessionRewound);
      INSERT INTO pa_actions VALUES('draft','m','e','{"instruction":"原草稿"}','{}','x','pending',NULL,NULL,0);
      CREATE TABLE pa_task_links(mandateId,taskId,assignmentId,actionId);
      INSERT INTO pa_task_links VALUES('m','t','a',NULL);
    `);
    assert.deepEqual(initializePa(db), ["a"]);
    db.exec("UPDATE assignments SET state='succeeded'");
    for (let n = 0; n < 2; n++) {
      assert.deepEqual(initializePa(db), []);
      assert.deepEqual(
        db
          .prepare("SELECT text FROM pa_events ORDER BY rowid")
          .all()
          .map((e) => e.text),
        ["保留", "原草稿"],
      );
      assert.equal(db.prepare("SELECT status FROM pa_mandates").get()?.status, "stopped");
      assert.equal(db.prepare("SELECT assignmentId FROM pa_task_links").get()?.assignmentId, "a");
      assert.equal(db.prepare("SELECT 1 FROM pa_actions").get(), undefined);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    }
  } finally {
    db.close();
  }
});

test("迁移阻塞时保留旧 PA 队列，普通派发仍能领取", t => {
  const {store,pa}=setup(t);
  const draft=pa.draft(pa.event("chat",null,"input","检查"),proposal);
  const queued=pa.command("decision",draft.actionId,{recipient:pa.recipient,requestId:randomUUID(),digest:draft.digest,decision:"confirm"}).body;
  const manual=store.createTask("one","codex","手动");
  pa.run("CREATE TABLE pa_grants(id)");
  const blocked=new PersonalAgent(pa.host,pa.config);
  assert.deepEqual(blocked.blocked,[queued.assignmentId]);
  assert.equal(store.claim()?.assignmentId,manual.assignmentId);
  assert.equal(pa.get("SELECT state FROM assignments WHERE id=?",queued.assignmentId)?.state,"queued");
});
