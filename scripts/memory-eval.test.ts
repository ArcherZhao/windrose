import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Store } from "../src/server/store.ts";
import { collectStats, exportVerdictSamples, formatStatsMarkdown } from "./memory-eval.ts";

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-memory-eval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const manifest = (mode: string, memoryTokens: number, included: string[] = []) => JSON.stringify({
  mode, enabled: true, memoryTokenBudget: 4000, memoryTokens, protectedBytes: 30, warnings: [],
  included: included.map(id => ({ id, title: id, scope: "global", tokens: 10 })),
});

test("统计区分上下文发送证据，并汇总开场挂载与记忆变更", t => {
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const sentAt = "2026-12-03T00:00:00Z";
  const record = (assignmentId: string, value: string, attemptedAt: string | null, deliveredAt: string | null) =>
    db.prepare(`INSERT INTO assignment_contexts (assignment_id, compiled_prompt, preview_digest, manifest, prompt_attempted_at, delivered_at)
      VALUES (?, 'prompt', 'digest', ?, ?, ?)`).run(assignmentId, value, attemptedAt, deliveredAt);

  const first = store.createTask("eval", "codex", "排查登录超时问题");
  store.succeed(first.assignmentId, "已完成修复");
  record(first.assignmentId, manifest("new", 400, ["USER", "INDEX", "GOTCHAS"]), null, sentAt);
  const followUp = store.enqueue(first.taskId, "codex", "续聊", null);
  record(followUp.assignmentId, manifest("resume", 0), sentAt, null);
  const silent = store.createTask("eval", "codex", "改名");
  store.succeed(silent.assignmentId, "已改名");
  record(silent.assignmentId, manifest("new", 0), sentAt, null);
  const plain = store.createTask("eval", "hermes", "无上下文基线");
  store.fail(plain.assignmentId, "测试失败", false);
  const frozen = store.createTask("eval", "codex", "尚未发送");
  record(frozen.assignmentId, manifest("new", 900, ["USER"]), null, null);
  const unknown = store.createTask("eval", "codex", "无发送证据的旧任务");
  store.succeed(unknown.assignmentId, "旧任务完成");
  record(unknown.assignmentId, manifest("new", 900, ["USER"]), null, null);
  db.prepare("UPDATE tasks SET created_at = ?").run(sentAt);
  db.prepare("UPDATE tasks SET created_at = '2026-11-01T00:00:00Z' WHERE id = ?").run(unknown.taskId);
  const change = db.prepare("INSERT INTO memory_changelog VALUES (?, ?, ?, NULL, '变更', '[]')");
  for (const [i, actor] of ["consolidator", "consolidator", "user", "pa", "revert"].entries()) change.run(`c-${i}`, sentAt, actor);

  const report = collectStats(db);
  assert.equal(report.tasks.total, 5);
  assert.deepEqual([report.tasks.withContext.tasks, report.tasks.withContext.avgDispatchTurns], [2, 1.5]);
  assert.equal(report.tasks.unknownContext.tasks, 1);
  assert.deepEqual(report.context.sendStatus, { delivered: 1, attempted: 2, frozen: 1, unknown: 1 });
  assert.equal(report.context.enabledAssignments, 3);
  assert.equal(report.context.avgMemoryTokens, 133.3);
  assert.equal(report.context.avgIncluded, 1);
  assert.equal(report.context.silentRate, 0.5);
  assert.deepEqual(report.changes, { consolidator: 2, pa: 1, user: 1, revert: 1, revertRate: 0.25 });
  assert.match(formatStatsMarkdown(report), /后台整编 2/);
  assert.equal(collectStats(db, { days: 2, now: Date.parse("2026-12-04T00:00:00Z") }).tasks.total, 4);
});

test("读取旧主库时将缺少发送证据的历史单列，兼容缺上下文表的基线", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT);
    CREATE TABLE assignments (id TEXT PRIMARY KEY, task_id TEXT, tool_id TEXT, state TEXT, instruction TEXT);
    CREATE TABLE assignment_metrics (assignment_id TEXT PRIMARY KEY);
    INSERT INTO tasks VALUES ('task-1', 'eval', '2026-12-03T00:00:00Z');
    INSERT INTO assignments VALUES ('assignment-1', 'task-1', 'codex', 'succeeded', '历史指令');`);
  assert.equal(collectStats(db).tasks.withoutContext.tasks, 1);
  assert.deepEqual(exportVerdictSamples(db), []);
  assert.equal(collectStats(db).verdicts, undefined);
  db.exec("CREATE TABLE assignment_contexts (assignment_id TEXT PRIMARY KEY, manifest TEXT)");
  db.prepare("INSERT INTO assignment_contexts VALUES (?, ?)").run("assignment-1", manifest("new", 0));
  const report = collectStats(db);
  assert.equal(report.tasks.unknownContext.tasks, 1);
  assert.equal(report.context.sendStatus.unknown, 1);
  assert.equal(report.context.enabledAssignments, 0);
});

test("实际 pnpm 入口在主库写事务期间只读导出已提交的裁决样本", t => {
  const dir = directory(t);
  const database = join(dir, "windrose.sqlite");
  const store = new Store(database, false);
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const { assignmentId } = store.createTask("eval", "codex", "指令");
  store.succeed(assignmentId, "实际交付");
  db.prepare(`INSERT INTO assignment_verdicts (assignment_id, verdict, reason_tags, note, updated_at)
    VALUES (?, 'accepted', ?, ?, ?)`).run(assignmentId, JSON.stringify(["精准"]), "理由已提交", new Date().toISOString());
  const digest = () => createHash("sha256").update(readFileSync(database)).digest("hex");
  const before = digest();
  const configPath = join(dir, "windrose.json");
  writeFileSync(configPath, JSON.stringify({ port: 4317, databasePath: database, timeoutMs: 120000,
    projects: [{ id: "eval", name: "Eval Project", cwd: dir }], tools: [], memory: { root: join(dir, "memory") } }));
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE assignment_verdicts SET note = ? WHERE assignment_id = ?").run("理由未提交", assignmentId);
    const exported = JSON.parse(execFileSync("pnpm", ["--silent", "run", "memory:eval", "--", "stats", "--export-verdicts"], {
      cwd: join(import.meta.dirname, ".."), env: { ...process.env, WINDROSE_CONFIG: configPath }, encoding: "utf8",
    }));
    assert.equal(exported.verdicts[0].assignmentId, assignmentId);
    assert.equal(exported.verdicts[0].note, "理由已提交");
    assert.equal(digest(), before);
  } finally { db.exec("ROLLBACK"); }
});
