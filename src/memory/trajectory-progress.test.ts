import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { MemoryService } from "./service.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./config.ts";
import { Dreamer } from "./dreamer.ts";
import { runTasteWindow } from "./trajectory-progress.ts";
import type { TasteHooks, TasteTask } from "./trajectory-types.ts";
import { MemoryWriteService } from "./write-service.ts";
import { rekeyWorkstation } from "../../scripts/memory-rekey-workstation.ts";

const project = { key: "shared~taste", metadata: { kind: "shared", memoryKey: "taste" } } as const;
const correction = "以后先执行测试";
function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "taste-progress-"));
  const database = join(directory, "db.sqlite");
  const store = new Store(database);
  const db = store.memoryWriteDatabase();
  const identity = store.memoryIdentity();
  t.after(() => {
    if (db.isOpen) store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const config = readMemoryConfig({ dreaming: { provider: "openai-compatible", enabled: true, trajectoryTasteEnabled: true,
    reviewProjectIds: ["p"], idleMinutes: 0.001 } }, directory).dreaming;
  const task: TasteTask = { taskId: "a", projectId: "p", revision: 1, project, turns: [
    { id: "first", rowid: 1, instruction: "开发", files: [] },
    { id: "second", rowid: 2, instruction: correction, files: [] },
  ] };
  db.exec("INSERT INTO tasks(id,project_id,objective,created_at) VALUES ('a','p','test','2026-01-01')");
  db.exec("INSERT OR REPLACE INTO task_revisions VALUES ('a',1)");
  const hooks: TasteHooks = {
    writable: () => true, read: () => task, candidates: () => [task], publish: () => "done",
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    const proposals = ["测试习惯", "测试优先"].map(title => ({
      title, body: correction, paths: ["src/taste.ts"], direct: 2, quote: correction, evidence: [{ n: 2, source: "instruction" }],
    }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ proposals }) } }] });
  });
  const run = () => runTasteWindow(db, config, identity.workstationUuid, hooks, new AbortController().signal);
  const state = () => db.prepare("SELECT * FROM memory_dream_trajectories WHERE task_id='a'").get()!;
  return { database, directory, store, db, identity, config, task, hooks, fetch, run, state };
}

test("轨迹开关默认关闭，配置、只读、未授权项目阻止首次调用", async t => {
  assert.equal(readMemoryConfig({}, ".").dreaming.trajectoryTasteEnabled, false);
  for (const value of [0, 1.5, 1441]) assert.throws(() =>
    readMemoryConfig({ dreaming: { trajectorySettleMinutes: value } }, "."), /trajectorySettleMinutes/);
  const f = setup(t);
  f.config.trajectoryTasteEnabled = false;
  await f.run();
  f.config.trajectoryTasteEnabled = true;
  f.hooks.writable = () => false;
  await f.run();
  f.hooks.writable = () => true;
  f.config.reviewProjectIds = ["other"];
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 0);
  assert.equal(f.state(), undefined);
});

test("显式全项目授权可处理新项目，并在恢复批次时继续校验授权", async t => {
  const f = setup(t);
  f.config.reviewProjectIds = ["*"];
  f.task.projectId = "new-project";
  f.hooks.publish = () => { throw new Error("disk"); };
  await assert.rejects(f.run(), /disk/);
  assert.equal(f.fetch.mock.callCount(), 1);
  assert.ok(f.state().batch);
  f.db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  f.config.reviewProjectIds = ["p"];
  await f.run();
  assert.ok(f.state().batch);
  f.config.reviewProjectIds = ["*"];
  let published = 0;
  f.hooks.publish = () => { published++; return "done"; };
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 1);
  assert.equal(published, 2);
  assert.equal(f.state().batch, null);
});

test("每轮最多初筛 32 个任务，无须调用模型的任务可连续结算", async t => {
  const f = setup(t);
  const tasks = Array.from({ length: 35 }, (_, i): TasteTask => ({
    ...f.task, taskId: `history-${i}`, turns: f.task.turns.slice(0, 1),
  }));
  const selected: string[] = [];
  f.hooks.candidates = () => tasks;
  f.hooks.read = taskId => {
    selected.push(taskId);
    return tasks.find(task => task.taskId === taskId);
  };
  await f.run();
  assert.equal(selected.length, 32);
  assert.equal(f.fetch.mock.callCount(), 0);
  const progress = f.db.prepare("SELECT task_id, status FROM memory_dream_trajectories").all();
  assert.deepEqual(progress.map(row => row.status), Array(32).fill("skipped"));
  await f.run();
  assert.equal(selected.length, 35);
});

test("初筛越过空任务，一次模型请求即使无提案也结束本轮", async t => {
  const f = setup(t);
  const tasks = [
    { ...f.task, taskId: "empty", turns: f.task.turns.slice(0, 1) },
    { ...f.task, taskId: "model-a" },
    { ...f.task, taskId: "model-b" },
  ];
  f.hooks.candidates = () => tasks;
  f.hooks.read = taskId => tasks.find(task => task.taskId === taskId);
  f.fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ message: { content: JSON.stringify({ proposals: [] }) } }],
  }));
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 1);
  const processed = f.db.prepare("SELECT task_id FROM memory_dream_trajectories ORDER BY task_id").all();
  assert.deepEqual(processed.map(row => row.task_id), ["empty", "model-a"]);
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 2);
});

test("任务初筛之间让出事件循环，停止可写时不继续处理", async t => {
  const f = setup(t);
  const tasks = [
    { ...f.task, taskId: "empty", turns: f.task.turns.slice(0, 1) },
    { ...f.task, taskId: "model" },
  ];
  f.hooks.candidates = () => tasks;
  f.hooks.read = taskId => {
    if (taskId === "empty") setImmediate(() => { f.hooks.writable = () => false; });
    return tasks.find(task => task.taskId === taskId);
  };
  await f.run();
  const processed = f.db.prepare("SELECT task_id FROM memory_dream_trajectories").all();
  assert.deepEqual(processed.map(row => row.task_id), ["empty"]);
  assert.equal(f.fetch.mock.callCount(), 0);
});

test("暂时无法读取项目身份保留待发布批次，恢复后复用模型结果", async t => {
  const f = setup(t);
  f.hooks.read = () => { throw new Error("project temporarily unavailable"); };
  await assert.rejects(f.run(), /temporarily unavailable/);
  assert.equal(f.state().processed_revision, -1);
  assert.equal(f.state().last_processed_assignment_rowid, 0);
  assert.equal(f.fetch.mock.callCount(), 0);
  f.db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  let readCount = 0;
  f.hooks.read = () => {
    if (++readCount === 2) throw new Error("project temporarily unavailable");
    return f.task;
  };
  await assert.rejects(f.run(), /temporarily unavailable/);
  assert.ok(f.state().batch);
  assert.equal(f.state().processed_revision, -1);
  assert.equal(f.state().last_processed_assignment_rowid, 0);
  f.db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  f.hooks.read = () => f.task;
  await f.run();
  assert.equal(f.state().batch, null);
  assert.equal(f.state().processed_revision, 1);
  assert.equal(f.fetch.mock.callCount(), 1);
});

test("部分发布失败后撤权暂停，续聊恢复按旧版边界结算并复用请求号", async t => {
  const f = setup(t);
  const ids: string[] = [];
  let begins = 0;
  let ends = 0;
  f.hooks.beginBatch = () => {
    begins++;
    return () => { ends++; };
  };
  f.hooks.publish = draft => {
    ids.push(draft.requestId);
    if (ids.length === 2) throw new Error("disk");
    return "done";
  };
  await assert.rejects(f.run(), /disk/);
  assert.equal(begins, 1);
  assert.equal(ends, 1);
  assert.ok(f.state().batch);
  f.db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  f.config.reviewProjectIds = [];
  await f.run();
  assert.equal(ids.length, 2);
  f.config.reviewProjectIds = ["p"];
  f.task.revision = 2;
  f.task.turns.push({ id: "later", rowid: 3, instruction: "现在跑一遍", files: [] });
  await f.run();
  assert.deepEqual(ids.slice(2), ids.slice(0, 2));
  assert.equal(begins, 2);
  assert.equal(ends, 2);
  assert.equal(f.fetch.mock.callCount(), 1);
  assert.equal(f.state().processed_revision, 1);
  assert.equal(f.state().last_processed_assignment_rowid, 2);
  await f.run();
  assert.equal(f.state().processed_revision, 2);
  f.task.revision++;
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 2);
  assert.equal(f.state().processed_revision, 3);
});

test("达重试上限暂停，新版本可恢复，已删除任务不得重发", async t => {
  const f = setup(t);
  f.hooks.publish = () => { throw new Error("busy"); };
  for (let i = 0; i < 3; i++) {
    await assert.rejects(f.run(), /busy/);
    f.db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  }
  assert.equal(f.state().status, "failed");
  await f.run();
  f.db.exec("INSERT OR REPLACE INTO task_revisions VALUES ('a',2)");
  f.hooks.read = () => undefined;
  await f.run();
  assert.equal(f.state().status, "skipped");
  assert.equal(f.fetch.mock.callCount(), 1);
});

test("轨迹模型配置错误保留窗口和重试额度，配置修复后可重新提取", async t => {
  const f = setup(t);
  // A failed authorization is shared across windows, not a failure of this task.
  f.fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
  await assert.rejects(f.run(), /HTTP 401/);
  assert.equal(f.state().attempts, 0);
  assert.equal(f.state().processed_revision, -1);
  assert.equal(f.state().next_retry_at, null);
  assert.equal(f.state().batch, null);
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 2);
  assert.equal(f.state().processed_revision, 1);
});

test("轨迹配置错误暂停后续后台模型调用，重启后继续同一窗口", async t => {
  const f = setup(t);
  const errors: unknown[] = [];
  let checks = 0;
  const options = {
    db: f.db, config: f.config, workstationUuid: f.identity.workstationUuid, taste: f.hooks,
    isIdle: () => true, evidence: () => [], publish: () => {}, onError: (error: unknown) => errors.push(error),
    review: async () => { checks++; },
  };
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  let dream = new Dreamer(options);
  f.fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 401 }));
  const advance = async (ms: number) => {
    t.mock.timers.tick(ms);
    while (dream.overview().running) await new Promise(resolve => setImmediate(resolve));
  };
  try {
    dream.start();
    await advance(1_000);
    assert.ok(dream.overview().pausedReason);
    assert.equal(f.state().attempts, 0);
    await advance(60_000);
    assert.equal(f.fetch.mock.callCount(), 1);
    assert.equal(checks, 1);
    assert.equal(errors.length, 1);
    await dream.close();
    dream = new Dreamer(options);
    dream.start();
    await advance(1_000);
    assert.equal(dream.overview().pausedReason, undefined);
    assert.equal(f.fetch.mock.callCount(), 2);
    assert.equal(f.state().processed_revision, 1);
  } finally { await dream.close(); }
});

test("人工核对后终态冲突可结算，重签清空进度", async t => {
  const f = setup(t);
  let calls = 0;
  f.hooks.publish = () => ++calls === 1 ? "review" : "skip";
  await f.run();
  await f.run();
  assert.equal(calls, 1);
  const batch = JSON.parse(String(f.state().batch));
  f.db.prepare("INSERT INTO command_receipts(actor,request_id,digest,status,body) VALUES('owner',?,'x',409,'{}')")
    .run(batch.waitingFor);
  await f.run();
  assert.equal(f.state().batch, null);
  assert.equal(calls, 3);
  f.store.close();
  rekeyWorkstation(f.database);
  const reopened = new Store(f.database);
  try { assert.equal(reopened.memoryWriteDatabase().prepare("SELECT 1 FROM memory_dream_trajectories").get(), undefined); }
  finally { reopened.close(); }
});

test("待人工核对的未完成批次不会阻塞其它任务的提取", async t => {
  const f = setup(t);
  let published = 0;
  f.hooks.publish = () => ++published === 1 ? "review" : "done";
  await f.run();
  assert.equal(f.state().status, "failed");
  const next = { ...f.task, taskId: "b" };
  f.hooks.candidates = () => [f.task, next];
  f.hooks.read = taskId => taskId === "a" ? f.task : next;
  await f.run();
  assert.equal(f.fetch.mock.callCount(), 2);
  assert.equal(f.state().status, "failed");
  assert.ok(f.state().batch);
  const processed = f.db.prepare("SELECT processed_revision FROM memory_dream_trajectories WHERE task_id='b'").get();
  assert.equal(processed?.processed_revision, 1);
  assert.equal(published, 3);
});

test("存量授权任务从 SQLite 经空闲调度与模拟模型进入收件箱，人工批准落盘", async t => {
  const f = setup(t);
  const original = f.store.createTask("p", "codex", "实现");
  f.store.claim();
  f.store.succeed(original.assignmentId, "完成", undefined, undefined, undefined, undefined, undefined, project);
  const next = f.store.enqueue(original.taskId, "codex", correction, null);
  f.store.claim();
  f.store.succeed(next.assignmentId, "通过", undefined, undefined,
    { files: ["src/taste.ts"], tests: [], truncated: false }, undefined, undefined, project);
  f.db.exec("UPDATE assignment_metrics SET finished_at='2000-01-01'");
  const root = join(f.directory, "memory");
  const errors: unknown[] = [];
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, f.directory), f.database), f.store);
  const writer = new MemoryWriteService({
    root, backupRoot: join(f.directory, "backups"), db: f.db, identity: f.identity, readOnly: false,
    dreaming: f.config, isIdle: () => true, evidence: () => [], onError: e => errors.push(e), project: () => project,
    review: { resolveProject: () => project, evidence: () => undefined, candidates: () => [],
      duplicateLookup: identity => memory.duplicateLookup(identity) },
    taste: { candidates: (cutoff, ids) => f.store.memoryTrajectoryCandidates(cutoff, ids),
      read: taskId => f.store.memoryTaskTrajectory(taskId, () => project) },
  });
  try {
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.now() });
    writer.start();
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20 && !writer.inboxCount(); i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, []);
    const [item] = writer.inbox().items;
    assert.match(item.proposalId, /^dream-taste-/);
    assert.equal(f.fetch.mock.callCount(), 1);
    const response = writer.execute("owner", "approve", `/api/memory/inbox/${item.proposalId}/decide`,
      { decision: "approve", expectedProposalEtag: item.etag, expectedTargetEtag: null });
    assert.equal(response.status, 200);
    assert.match(readFileSync(join(root, item.path), "utf8"), /kind: preference/);
    const input = { project: { id: "p", cwd: f.directory, memoryKey: "taste" }, toolId: "codex", prompt: "检查" };
    for (const mode of ["review", "new", "resume", "fork"] as const) {
      const context = memory.compile({ ...input, mode, query: mode === "review" ? "other" : "src/taste.ts",
        reviewChangedPaths: ["src/taste.ts"] });
      assert.equal(context.manifest.included.some(i => i.id === item.proposalId), mode === "review" || mode === "new");
    }
    const second = writer.inbox().items[0];
    f.store.changeTaskLifecycle(original.taskId, "archive");
    f.store.changeTaskLifecycle(original.taskId, "delete");
    const path = `/api/memory/inbox/${second.proposalId}/decide`;
    const request = { expectedProposalEtag: second.etag, expectedTargetEtag: null };
    const lost = writer.execute("owner", "gone", path, { ...request, decision: "approve" });
    assert.equal(lost.status, 409);
    assert.equal(lost.body.errorCode, "MEMORY_EVIDENCE_MISSING");
    assert.equal(writer.execute("owner", "reject", path, { ...request, decision: "reject" }).status, 200);
  } finally {
    await writer.close();
    memory.close();
  }
});
