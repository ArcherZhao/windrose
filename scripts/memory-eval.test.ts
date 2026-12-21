import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { ProjectCatalog } from "../src/server/project-management.ts";
import { Store } from "../src/server/store.ts";
import {
  collectStats, evaluateGolden, exportOverrideCases, exportVerdictSamples, formatGoldenMarkdown, formatReplayMarkdown,
  formatStatsMarkdown, replayHistory, type GoldenSuite,
} from "./memory-eval.ts";

function setupMemoryRoot(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-memory-eval-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "memory");
  const projectKey = "shared~eval-proj";
  mkdirSync(join(root, "system"), { recursive: true });
  mkdirSync(join(root, "projects", projectKey, "decisions"), { recursive: true });
  mkdirSync(join(root, "projects", projectKey, "facts"), { recursive: true });
  writeFileSync(join(root, "system", "USER.md"), "# 个人铁律\n\n使用 Node 26 与内置 node:sqlite。\n");
  writeFileSync(join(root, "projects", projectKey, "project.meta.json"), JSON.stringify({
    kind: "shared", memoryKey: "eval-proj",
  }, null, 2));
  writeFileSync(join(root, "projects", projectKey, "CONVENTIONS.md"), "# 项目公约\n\n跑测试用 pnpm test。\n");
  writeFileSync(join(root, "projects", projectKey, "decisions", "jwt-ttl.md"), [
    "---",
    "id: mem-jwt-new",
    "kind: decision",
    `scope: project:${projectKey}`,
    "status: active",
    "superseded_by: null",
    "valid_from: null",
    "valid_until: null",
    "confidence: 0.9",
    "trust: user_explicit",
    "paths:",
    "  - src/auth/session.ts",
    "entities:",
    "  - JWT",
    "  - 会话",
    "tags:",
    "  - 鉴权",
    "  - 登录超时",
    "  - auth timeout",
    "---",
    "# JWT Access Token TTL",
    "",
    "Keep access token lifetime at 15 minutes and renew cookie on activity.",
  ].join("\n"));
  writeFileSync(join(root, "projects", projectKey, "decisions", "jwt-old.md"), [
    "---",
    "id: mem-jwt-old",
    "kind: decision",
    `scope: project:${projectKey}`,
    "status: active",
    "superseded_by: null",
    "valid_from: 2000-01-01T00:00:00Z",
    "valid_until: 2001-01-01T00:00:00Z",
    "confidence: 0.9",
    "trust: user_explicit",
    "tags:",
    "  - 登录超时",
    "---",
    "# Old 24h Token",
    "",
    "Legacy 24h token setting.",
  ].join("\n"));
  const project = { id: "eval", cwd: dir, memoryKey: "eval-proj" };
  return { dir, root, project, projectKey };
}

test("L3 stats 区分上下文发送证据、人工剔除和 Pin，并导出可用案例", t => {
  const { dir } = setupMemoryRoot(t);
  const database = join(dir, "windrose.sqlite");
  const store = new Store(database, false);
  const db = store.memoryWriteDatabase();

  const t1 = store.createTask("eval", "codex", "排查登录超时问题");
  store.succeed(t1.assignmentId, "已完成修复");
  const attemptedAt = "2026-12-03T00:00:00Z";
  const insertManifest = db.prepare(`INSERT INTO assignment_contexts
    (assignment_id, compiled_prompt, preview_digest, manifest, prompt_attempted_at, delivered_at)
    VALUES (?, 'prompt', 'digest', ?, ?, ?)`);
  insertManifest.run(t1.assignmentId, JSON.stringify({
      mode: "new", enabled: true, memoryTokenBudget: 8000, memoryTokens: 420, protectedBytes: 30, staticTokens: 120,
      warnings: [],
      included: [
        { id: "system:USER", title: "个人铁律", layer: "L2", scope: "global", trust: "user_explicit", evidenceRefs: [], tokens: 120, static: true },
        { id: "mem-jwt-new", title: "JWT TTL", layer: "L2", scope: "project:shared~eval-proj", trust: "user_explicit", evidenceRefs: [], tokens: 300, pinned: true },
      ],
      filtered: {
        lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [],
        excluded: [{ id: "mem-noisy", title: "无关旧注", layer: "L2", scope: "project:shared~eval-proj",
          trust: "tool_output", admittedBy: "auto_review", evidenceRefs: [], tokens: 90 }],
      },
    }), null, attemptedAt);

  const t2 = store.createTask("eval", "codex", "把第 12 行的变量名改成 count");
  store.succeed(t2.assignmentId, "已改名");
  insertManifest.run(t2.assignmentId, JSON.stringify({
      mode: "new", enabled: true, memoryTokenBudget: 8000, memoryTokens: 120, protectedBytes: 30, staticTokens: 120,
      warnings: [],
      included: [
        { id: "system:USER", title: "个人铁律", layer: "L2", scope: "global", trust: "user_explicit", evidenceRefs: [], tokens: 120, static: true },
      ],
      filtered: { lowRelevance: [], untrusted: [], ineffective: [], excluded: [], budgetExceeded: [
        { id: "mem-too-large", title: "超预算", layer: "L2", scope: "global", trust: "tool_output", evidenceRefs: [], tokens: 9000, pinned: true },
      ] },
    }), attemptedAt, null);

  const t3 = store.createTask("eval", "hermes", "无上下文基线任务第一次尝试");
  store.fail(t3.assignmentId, "测试失败", false);
  const t3Retry = store.enqueue(t3.taskId, "hermes", "无上下文基线任务第二次修复", null);
  store.succeed(t3Retry.assignmentId, "第二次通过");
  const t1Followup = store.enqueue(t1.taskId, "codex", "续聊重复 Pin", null);
  const repeatedPin = {
    mode: "resume", enabled: true, memoryTokenBudget: 8000, memoryTokens: 0, staticTokens: 0, warnings: [], included: [],
    filtered: { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [
      { id: "mem-jwt-new", title: "JWT TTL", layer: "L2", scope: "global", trust: "tool_output", evidenceRefs: [], tokens: 300,
        reason: "原会话已挂载此版本" },
    ] },
  };
  insertManifest.run(t1Followup.assignmentId, JSON.stringify(repeatedPin), attemptedAt, null);

  const frozen = store.createTask("eval", "codex", "尚未发送，明确剔除无关旧注");
  const frozenManifest = { ...repeatedPin, filtered: { ...repeatedPin.filtered, excluded: [
    { id: "mem-frozen", title: "仅预览剔除", layer: "L2", scope: "global", trust: "tool_output", evidenceRefs: [], tokens: 1 },
  ] } };
  insertManifest.run(frozen.assignmentId, JSON.stringify(frozenManifest), null, null);
  const unknown = store.createTask("eval", "codex", "无发送证据的旧任务");
  store.succeed(unknown.assignmentId, "旧任务完成");
  insertManifest.run(unknown.assignmentId, JSON.stringify(frozenManifest), null, null);
  db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-11-01T00:00:00Z", unknown.taskId);
  db.prepare("UPDATE tasks SET created_at = ? WHERE id <> ?").run(attemptedAt, unknown.taskId);

  db.prepare("INSERT INTO memory_inbox_decisions (proposal_id, decision, actor, request_id, decided_at) VALUES (?, ?, ?, ?, ?)")
    .run("dream-1", "approve", "owner", "req-1", new Date().toISOString());
  db.prepare("INSERT INTO memory_inbox_decisions (proposal_id, decision, actor, request_id, decided_at) VALUES (?, ?, ?, ?, ?)")
    .run("dream-2", "approve", "owner", "req-2", new Date().toISOString());
  db.prepare("INSERT INTO memory_inbox_decisions (proposal_id, decision, actor, request_id, decided_at) VALUES (?, ?, ?, ?, ?)")
    .run("dream-3", "reject", "owner", "req-3", new Date().toISOString());
  const autoDecision = db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, ?, 'dream-auto', ?, ?)");
  autoDecision.run("dream-auto-old", "approve", "auto-old", attemptedAt);
  autoDecision.run("dream-auto-active", "approve", "auto-active", attemptedAt);
  autoDecision.run("dream-auto-retained", "abandoned", "auto-retained", attemptedAt);
  autoDecision.run("dream-auto-abandoned", "abandoned", "auto-abandoned", attemptedAt);
  autoDecision.run("dream-auto-duplicate", "reject", "auto-duplicate", attemptedAt);
  const autoReceipt = db.prepare("INSERT INTO command_receipts VALUES ('dream-auto', ?, 'digest', 200, ?)");
  const oldPath = "projects/shared~eval-proj/facts/dream-auto-old.md";
  autoReceipt.run("auto-old", JSON.stringify({ path: oldPath }));
  autoReceipt.run("auto-active", JSON.stringify({ path: "projects/shared~eval-proj/facts/dream-auto-active.md" }));
  autoReceipt.run("auto-retained", JSON.stringify({ path: "projects/shared~eval-proj/facts/dream-auto-retained.md",
    autoAdmissionRetained: true }));
  autoReceipt.run("auto-abandoned", "{}");
  const supersedeIntent = db.prepare(`INSERT INTO memory_write_intents VALUES
    ('owner', ?, 'digest', 'supersede', 'database', 'root', NULL, 'completed', ?)`);
  const supersedeReceipt = db.prepare("INSERT INTO command_receipts VALUES ('owner', ?, 'digest', 200, ?)");
  for (const id of ["mark-old", "mark-old-again"]) {
    supersedeIntent.run(id, attemptedAt);
    supersedeReceipt.run(id, JSON.stringify({ ids: ["dream-auto-old"], path: oldPath }));
  }
  supersedeIntent.run("mark-another-scope", attemptedAt);
  supersedeReceipt.run("mark-another-scope", JSON.stringify({ ids: ["dream-auto-active"],
    path: "projects/shared~other/facts/dream-auto-active.md" }));
  store.close();

  const ro = new DatabaseSync(database, { readOnly: true });
  t.after(() => ro.close());
  const report = collectStats(ro);
  assert.equal(report.tasks.total, 5);
  assert.equal(report.tasks.withContext.tasks, 2);
  assert.equal(report.tasks.withContext.avgDispatchTurns, 1.5);
  assert.equal(report.tasks.withoutContext.tasks, 2);
  assert.equal(report.tasks.withoutContext.avgDispatchTurns, 1.5);
  assert.equal(report.tasks.unknownContext.tasks, 1);
  assert.equal(report.context.enabledAssignments, 3);
  assert.deepEqual(report.context.sendStatus, { delivered: 1, attempted: 2, frozen: 1, unknown: 1 });
  assert.equal(report.context.silentRate, 0.5);
  assert.equal(report.context.excludeAssignmentRate, 0.3333);
  assert.equal(report.context.totalExcludedItems, 1);
  assert.equal(report.context.pinAssignmentRate, 1);
  assert.equal(report.context.totalPinnedItems, 1);
  assert.equal(report.context.totalPinRequests, 3);
  assert.equal(report.dreaming.approve, 2);
  assert.equal(report.dreaming.reject, 1);
  assert.equal(report.dreaming.acceptanceRate, 0.6667);
  assert.deepEqual(report.dreaming.auto, { approve: 3, reject: 1, superseded: 1, supersededRate: 0.3333, excluded: 1 });
  assert.match(formatStatsMarkdown(report), /Dreaming 提案采纳率/);
  assert.match(formatStatsMarkdown(report), /平均派发轮次/);
  assert.equal(collectStats(ro, { days: 2, now: Date.parse("2026-12-04T00:00:00Z") }).tasks.total, 4);

  const exported = exportOverrideCases(ro);
  assert.equal(exported.length, 1);
  assert.deepEqual(exported[0].expectIncluded, ["mem-jwt-new"]);
  assert.deepEqual(exported[0].expectExcluded, ["mem-noisy"]);
  assert.equal(exported[0].mode, "new");
});

test("审稿自动筛选不计入人工剔除或导出为人工样本", t => {
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const { assignmentId } = store.createTask("eval", "codex", "独立审稿");
  store.succeed(assignmentId, "审稿完成");
  store.memoryWriteDatabase().prepare(`INSERT INTO assignment_contexts
    (assignment_id, compiled_prompt, preview_digest, manifest, delivered_at)
    VALUES (?, 'prompt', 'digest', ?, ?)`).run(assignmentId, JSON.stringify({
    mode: "review", enabled: true, memoryTokenBudget: 8000, memoryTokens: 0, protectedBytes: 0, staticTokens: 0,
    warnings: [], included: [],
    filtered: {
      lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [
        { id: "automatic", title: "自动筛选", layer: "L2", scope: "global", trust: "user_explicit", evidenceRefs: [],
          tokens: 5, reason: "审稿模式不召回此类记忆" },
        { id: "explicit", title: "手动剔除", layer: "L2", scope: "global", trust: "user_explicit", evidenceRefs: [], tokens: 5 },
      ],
    },
  }), "2026-12-03T00:00:00Z");
  const db = store.memoryWriteDatabase();
  assert.equal(collectStats(db).context.totalExcludedItems, 1);
  assert.deepEqual(exportOverrideCases(db)[0].expectExcluded, ["explicit"]);
});

test("L3 读取旧主库时将缺少发送证据的历史单列，兼容缺上下文表的基线", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project_id TEXT, created_at TEXT);
    CREATE TABLE assignments (id TEXT PRIMARY KEY, task_id TEXT, tool_id TEXT, state TEXT, instruction TEXT);
    CREATE TABLE assignment_metrics (assignment_id TEXT PRIMARY KEY);
    INSERT INTO tasks VALUES ('task-1', 'eval', '2026-12-03T00:00:00Z');
    INSERT INTO assignments VALUES ('assignment-1', 'task-1', 'codex', 'succeeded', '历史指令');`);
  assert.equal(collectStats(db).tasks.withoutContext.tasks, 1);
  assert.deepEqual(exportOverrideCases(db), []);
  assert.deepEqual(exportVerdictSamples(db), []);
  assert.equal(collectStats(db).verdicts, undefined);

  db.exec("CREATE TABLE assignment_contexts (assignment_id TEXT PRIMARY KEY, manifest TEXT)");
  db.prepare("INSERT INTO assignment_contexts VALUES (?, ?)").run("assignment-1", JSON.stringify({
    mode: "new", enabled: true, memoryTokens: 0, staticTokens: 0, warnings: [], included: [], filtered: { excluded: [{ id: "old", layer: "L2" }] },
  }));
  const report = collectStats(db);
  assert.equal(report.tasks.unknownContext.tasks, 1);
  assert.equal(report.context.sendStatus.unknown, 1);
  assert.equal(report.context.enabledAssignments, 0);
  assert.equal(report.context.excludeAssignmentRate, null);
  assert.deepEqual(exportOverrideCases(db), []);
});

test("L2a replay 只读干跑历史指令并报告挂载与静默统计", t => {
  const { dir, root, project } = setupMemoryRoot(t);
  const database = join(dir, "windrose.sqlite");
  const store = new Store(database, false);
  store.createTask("eval", "codex", "为什么登录超时一直发生");
  store.createTask("eval", "codex", "把第 12 行的临时变量重命名");
  store.createTask("missing", "codex", "找不到项目的历史指令");
  store.close();

  const ro = new DatabaseSync(database, { readOnly: true });
  t.after(() => ro.close());
  const report = replayHistory(ro, { memoryRoot: root, projects: [project], limit: 10 });
  assert.equal(report.total, 3);
  assert.equal(report.evaluated, 2);
  assert.equal(report.unavailable, 1);
  assert.equal(report.mode, "new");
  assert.equal(report.nonSilentCount, 1);
  assert.equal(report.silenceRate, 0.5);
  const hitEntry = report.entries.find(entry => entry.instructionPreview.includes("登录超时"));
  assert.ok(hitEntry?.dynamicIncluded.some(item => item.id === "mem-jwt-new"));
  const silentEntry = report.entries.find(entry => entry.instructionPreview.includes("临时变量"));
  assert.equal(silentEntry?.dynamicIncluded.length, 0);
  assert.match(formatReplayMarkdown(report), /当前新会话策略/);
  assert.match(formatReplayMarkdown(report), /找不到项目目录配置/);
  const unavailable = replayHistory(ro, { memoryRoot: join(root, "not-found"), projects: [project], projectId: "eval" });
  assert.equal(unavailable.evaluated, 0);
  assert.equal(unavailable.unavailable, 2);
  assert.equal(unavailable.silenceRate, null);
});

test("L1 golden 黄金集评测覆盖跨语言召回、过期零泄露、静默准确率与 CLI 入口", t => {
  const { dir, root, project } = setupMemoryRoot(t);
  const suite: GoldenSuite = {
    memoryRoot: root,
    projects: [project],
    cases: [
      {
        id: "bilingual-jwt",
        kind: "bilingual",
        projectId: "eval",
        query: "帮我查一下登录超时和鉴权问题",
        expectIncluded: ["mem-jwt-new"],
        expectExcluded: ["mem-jwt-old"],
        expectSilent: false,
      },
      {
        id: "silence-trivial",
        kind: "silence",
        projectId: "eval",
        query: "把第 12 行变量改个名字",
        expectSilent: true,
      },
    ],
  };
  const report = evaluateGolden(suite, { memoryRoot: root, projects: [project] });
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.recall.rate, 1);
  assert.equal(report.leakFree.rate, 1);
  assert.equal(report.silence.rate, 1);
  assert.deepEqual(report.byKind.bilingual.recall, { hits: 1, expected: 1, rate: 1 });
  assert.equal(report.byKind.bilingual.leakFree.rate, 1);
  assert.equal(report.byKind.bilingual.silence.rate, 1);
  assert.match(formatGoldenMarkdown(report), /黄金集离线评测/);

  const configPath = join(dir, "windrose.json");
  const goldenPath = join(dir, "golden.json");
  const invalidConfiguredRoot = join(dir, "not-a-directory");
  writeFileSync(invalidConfiguredRoot, "配置文件路径当前指向普通文件");
  writeFileSync(configPath, JSON.stringify({
    port: 4317, databasePath: ":memory:", timeoutMs: 120000,
    projects: [{ ...project, name: "Eval Project" }], tools: [],
    memory: { enabled: true, root: invalidConfiguredRoot },
  }));
  writeFileSync(goldenPath, JSON.stringify({ ...suite, memoryRoot: join(dir, "missing-suite-root") }));
  const stdout = execFileSync(process.execPath, ["scripts/memory-eval.ts", "golden", "--file", goldenPath, "--memory-root", root, "--json"], {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, WINDROSE_CONFIG: configPath },
    encoding: "utf8",
  });
  const cliReport = JSON.parse(stdout) as { passed: number; failed: number };
  assert.equal(cliReport.passed, 2);
  assert.equal(cliReport.failed, 0);
});

test("空记忆目录可正常评估静默和仓库 AGENTS.md 挂载", t => {
  const { dir, project } = setupMemoryRoot(t);
  const memoryRoot = join(dir, "empty");
  mkdirSync(memoryRoot);
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const query = "重命名变量";
  store.createTask(project.id, "codex", query);
  const db = store.memoryWriteDatabase();
  const options = { memoryRoot, projects: [project] };
  const item = { id: "empty-root", projectId: project.id, query };

  const replay = replayHistory(db, options);
  assert.equal(replay.evaluated, 1);
  assert.equal(replay.silenceRate, 1);
  const silent = evaluateGolden({ cases: [{ ...item, expectSilent: true }] }, options);
  assert.equal(silent.passed, 1);
  assert.equal(silent.silence.rate, 1);

  writeFileSync(join(project.cwd, "AGENTS.md"), "# 仓库约定\n\n修改后运行相关测试。\n");
  const withRepoRules = { ...options, injectRepoAgentsMdTools: ["codex"] };
  const golden = evaluateGolden({ cases: [{ ...item, expectIncluded: ["repo:AGENTS"] }] }, withRepoRules);
  assert.equal(golden.passed, 1);
  assert.deepEqual(golden.results[0].includedIds, ["repo:AGENTS"]);
  const replayWithRules = replayHistory(db, withRepoRules);
  assert.equal(replayWithRules.evaluated, 1);
  assert.ok(replayWithRules.entries[0].staticTokens > 0);
});

test("黄金集将语料缺失、读取错误、缺项目和无断言区分于真实静默", t => {
  const { dir, root, project, projectKey } = setupMemoryRoot(t);
  const silenceCase = { id: "negative", kind: "negative", projectId: project.id, query: "重命名变量", expectSilent: true, expectExcluded: ["not-indexed"] };
  const options = { memoryRoot: root, projects: [project] };
  const valid = evaluateGolden({ cases: [silenceCase] }, options);
  assert.equal(valid.passed, 1);
  assert.equal(valid.leakFree.rate, 1);

  const missingRoot = evaluateGolden({ cases: [silenceCase] }, { ...options, memoryRoot: join(dir, "missing") });
  assert.equal(missingRoot.failed, 1);
  assert.equal(missingRoot.unavailable, 1);
  assert.equal(missingRoot.silence.rate, null);
  assert.equal(missingRoot.leakFree.rate, null);
  assert.equal(evaluateGolden({ cases: [{ ...silenceCase, projectId: "missing" }] }, options).failed, 1);
  assert.equal(evaluateGolden({ cases: [{ ...silenceCase, expectSilent: undefined, expectExcluded: [] }] }, options).failed, 1);
  assert.throws(() => evaluateGolden({ cases: [] }, options), /黄金集.*至少/);

  writeFileSync(join(root, "projects", projectKey, "facts", "broken.md"), "---\nbroken: [\n---\n");
  const broken = evaluateGolden({ cases: [silenceCase] }, options);
  assert.equal(broken.unavailable, 1);
  assert.match(broken.results[0].failures.join(" "), /无法读取或解析记忆文件/);
});

test("黄金集离线项目需要可核实身份，并按时区规范化记忆有效期", t => {
  const { root, project } = setupMemoryRoot(t);
  const negative = { id: "missing-identity", projectId: project.id, query: "变量重命名", expectSilent: true };
  const localProject = { id: project.id, cwd: project.cwd };
  const unavailable = evaluateGolden({ cases: [negative] }, { memoryRoot: root, projects: [localProject] });
  assert.equal(unavailable.unavailable, 1);
  assert.match(unavailable.results[0].failures.join(" "), /无法确认项目记忆身份/);

  const old = { id: "valid-before-expiry", projectId: project.id, query: "Old 24h Token" };
  const report = evaluateGolden({ cases: [
    { ...old, now: "2001-01-01T01:30:00+02:00", expectIncluded: ["mem-jwt-old"] },
    { ...old, id: "expired", now: "2000-12-31T23:30:00-02:00", expectExcluded: ["mem-jwt-old"] },
  ] }, { memoryRoot: root, projects: [project] });
  assert.equal(report.passed, 2, JSON.stringify(report.results));
});

test("L2a 验证受管项目的目录登记证明", t => {
  const { dir, root } = setupMemoryRoot(t);
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const managedDirectory = join(dir, "managed");
  mkdirSync(managedDirectory);
  const legacyDirectory = join(dir, "legacy");
  mkdirSync(legacyDirectory);
  const catalog = new ProjectCatalog([], store);
  const managedId = catalog.add(managedDirectory);
  store.createTask(managedId, "codex", "已登记目录");
  const db = store.memoryWriteDatabase();
  db.prepare("INSERT INTO project_registrations (id, name, cwd) VALUES ('legacy', '旧项目', ?)").run(legacyDirectory);
  store.createTask("legacy", "codex", "未确认目录");
  const options = { memoryRoot: root, projects: [] };
  assert.equal(replayHistory(db, options).evaluated, 1);
  assert.equal(replayHistory(db, options).entries.find(entry => entry.projectId === "legacy")?.status, "unavailable");

  renameSync(managedDirectory, join(dir, "former-managed"));
  mkdirSync(managedDirectory);
  const changed = replayHistory(db, options);
  assert.equal(changed.evaluated, 0);
  assert.match(changed.entries.find(entry => entry.projectId === managedId)?.warnings.join(" ") ?? "", /目录登记/);
});

test("实际 pnpm 入口在主库写事务期间导出纯 JSON 并正确返回黄金集失败状态", t => {
  const { dir, root, project } = setupMemoryRoot(t);
  const database = join(dir, "windrose.sqlite");
  const store = new Store(database, false);
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const committed = store.createTask(project.id, "codex", "实际导出的已提交指令");
  store.succeed(committed.assignmentId, "实际交付");
  db.prepare(`INSERT INTO assignment_verdicts (assignment_id, verdict, reason_tags, note, updated_at)
    VALUES (?, 'accepted', ?, ?, ?)`).run(committed.assignmentId, JSON.stringify(["精准"]), "理由已提交", new Date().toISOString());
  const manifest = JSON.stringify({
    mode: "new", enabled: true, included: [], memoryTokens: 0, staticTokens: 0, warnings: [],
    filtered: { excluded: [{ id: "wrong", layer: "L2" }] },
  });
  db.prepare(`INSERT INTO assignment_contexts (assignment_id, compiled_prompt, preview_digest, manifest, prompt_attempted_at)
    VALUES (?, 'prompt', 'digest', ?, '2026-12-03T00:00:00Z')`).run(committed.assignmentId, manifest);
  const digest = () => createHash("sha256").update(readFileSync(database)).digest("hex");
  const before = digest();
  const configPath = join(dir, "windrose.json");
  const goldenPath = join(dir, "golden.json");
  writeFileSync(configPath, JSON.stringify({
    port: 4317, databasePath: database, timeoutMs: 120000,
    projects: [{ ...project, name: "Eval Project" }], tools: [], memory: { enabled: true, root },
  }));
  writeFileSync(goldenPath, JSON.stringify({ cases: [
    { id: "wrong-silence", projectId: project.id, query: "重命名变量", expectSilent: false },
  ] }));
  const options = {
    cwd: join(import.meta.dirname, ".."),
    env: { ...process.env, WINDROSE_CONFIG: configPath },
    encoding: "utf8" as const,
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("UPDATE assignments SET instruction = ? WHERE id = ?").run("未提交的改动", committed.assignmentId);
    db.prepare("UPDATE assignment_verdicts SET note = ? WHERE assignment_id = ?").run("理由未提交", committed.assignmentId);
    const exported = JSON.parse(execFileSync("pnpm", [
      "--silent", "run", "memory:eval", "--", "stats", "--export-overrides", "--export-verdicts",
    ], options));
    assert.equal(exported.cases.length, 1);
    assert.equal(exported.cases[0].query, "实际导出的已提交指令");
    assert.equal(exported.verdicts[0].assignmentId, committed.assignmentId);
    assert.equal(exported.verdicts[0].note, "理由已提交");
    const failed = spawnSync(process.execPath, ["scripts/memory-eval.ts", "golden", "--file", goldenPath, "--json"], options);
    assert.equal(failed.status, 1, failed.stderr);
    assert.equal(JSON.parse(failed.stdout).failed, 1);
    assert.equal(digest(), before);
  } finally { db.exec("ROLLBACK"); }
});

test("轨迹偏好按来源和人工决定统计，待审仅计本机", t => {
  const { root } = setupMemoryRoot(t);
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const id = (n: number) => "dream-taste-" + String(n).padStart(32, "0");
  const add = db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, ?, ?, ?, ?)");
  const now = new Date().toISOString();
  add.run(id(1), "approve", "owner", "a", now);
  add.run(id(2), "reject", "owner", "b", now);
  add.run(id(3), "reject", "dream-auto", "c", now);
  add.run(id(4), "approve", "owner", "d", "2000-01-01T00:00:00Z");
  add.run("dream-legacy", "approve", "owner", "e", now);
  mkdirSync(join(root, "inbox"), { recursive: true });
  for (const n of [1, 5, 6]) writeFileSync(join(root, "inbox", id(n) + ".json"), JSON.stringify({
    proposalId: id(n), sourceWorkstationUuid: n === 6 ? "foreign" : store.memoryIdentity().workstationUuid,
  }));
  const report = collectStats(db, { days: 1, memoryRoot: root });
  assert.deepEqual(report.trajectory, { approve: 1, reject: 1, automatic: 1, abandoned: 0, acceptanceRate: 0.5, pending: 1 });
  assert.match(formatStatsMarkdown(report), /轨迹偏好人工批准 1/);
});
