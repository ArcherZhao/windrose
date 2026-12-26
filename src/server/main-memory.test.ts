import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { utimesSync, writeFileSync } from "node:fs";
import { link, mkdir, readFile, readdir, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { corruptMemoryIndexBaseWithWal } from "../memory/index-db.test-fixture.ts";
import { createApp, loadConfig } from "./main.ts";
import { Store } from "./store.ts";
import { fixture, gatewayFixture, gatewayJson, launch, projectRegistrations, readState, readWorkspaceBinding, relayWorkspace, remoteRequests, requests, reservePort, screenshot, screenshotPath, tlsFixture, tools } from "./main.test-fixture.ts";

test("未知归属的记忆索引不会阻止本机启动或管理普通任务", async t => {
  const config = await fixture(t);
  const filename = config.databasePath + ".memory-index.sqlite";
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  using foreign = new DatabaseSync(filename);
  foreign.exec("CREATE TABLE other_data (value TEXT); INSERT INTO other_data VALUES ('preserve me');");
  const service = await launch(config, { execute: async () => ({ text: "本机任务完成" }) });
  try {
    assert.equal((await service.request("/api/health")).status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.ok(bootstrap.memory);
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    const response = await service.request("/api/memory/overview");
    assert.equal(response.status, 200);
    const overview = await response.json();
    assert.equal(overview.indexProblem.canRecover, false);
    assert.equal(overview.canReindex, false);
    assert.doesNotMatch(JSON.stringify(overview), /memory-index\.sqlite|other_data|no such table/);
    const task = { projectId: "test", toolId: "one", instruction: "正常派发任务" };
    const context = await service.request("/api/tasks/context", { ...task, context: {} }, "index-unavailable-context");
    assert.equal(context.status, 503);
    assert.equal((await context.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await service.request("/api/tasks", task, "index-unavailable-normal")).status, 201);
    const rebuild = await service.request("/api/memory/reindex", {}, "unknown-index", {
      origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid,
    });
    assert.equal(rebuild.status, 409);
    assert.deepEqual(foreign.prepare("SELECT value FROM other_data").get()?.value, "preserve me");
  } finally { await service.close(); }
});

test("派生索引写锁使记忆暂停，本机普通任务继续，释放后可在线恢复", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, root, readOnly: true };
  await mkdir(join(root, "system"), { recursive: true });
  const rules = join(root, "system", "USER.md");
  await writeFile(rules, "索引锁释放后的新规则\n");
  const initial = await launch(config);
  await initial.close();
  await writeFile(rules, "修改后重新建立索引的规则\n");
  using external = new DatabaseSync(config.databasePath + ".memory-index.sqlite");
  external.exec("BEGIN IMMEDIATE");
  const service = await launch(config, { execute: async () => ({ text: "索引占用期间的正常任务" }) });
  try {
    let health = await service.request("/api/health");
    for (let i = 0; health.status === 503 && i < 50; i++) {
      await delay(20);
      health = await service.request("/api/health");
    }
    assert.equal(health.status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const problem = bootstrap.memory.indexProblem;
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    assert.equal(problem.action, "reopen");
    assert.equal(problem.canRecover, true);
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "普通任务" },
      "ordinary-task-during-index-lock");
    assert.equal(created.status, 201);
    await readState(service, (await created.json()).taskId, 0, "succeeded");
    const binding = { origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const recoverIndex = () => service.request("/api/memory/index-recovery", { recoveryId: problem.recoveryId },
      "reopen-index-after-lock", binding);
    assert.equal((await recoverIndex()).status, 503);
    external.exec("ROLLBACK");
    const restored = await recoverIndex();
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual(await restored.json(), { recovered: true });
    assert.equal((await (await service.request("/api/bootstrap")).json()).capabilities.contextCompiler, true);
    const context = await service.request("/api/context/preview", { target: "/api/tasks/context",
      input: { projectId: "test", toolId: "one", instruction: "查看已恢复的上下文", context: {} } });
    assert.equal(context.status, 200);
    assert.match((await context.json()).compiledPrompt, /修改后重新建立索引的规则/);
  } finally { await service.close(); }
});

test("损坏索引可在本机备份重建，失败后同一请求可重试并在线恢复", async t => {
  const config = await fixture(t);
  const base = dirname(config.databasePath);
  const root = join(base, "memory");
  config.memory = { enabled: true, root, readOnly: true };
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "记忆索引恢复后可见的个人规则\n");
  const initial = await launch(config, { execute: async () => ({ text: "恢复之前的任务" }) });
  let source: { taskId: string; assignmentId: string };
  try {
    const created = await initial.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "索引故障前的任务" },
      "before-index-failure");
    assert.equal(created.status, 201);
    source = await created.json();
    await readState(initial, source.taskId, 0, "succeeded");
    const maintenance = await initial.request("/api/memory/reindex", {}, "reindex-before-index-failure");
    assert.equal(maintenance.status, 200);
    assert.deepEqual(await maintenance.json(), { rebuilt: true });
  } finally { await initial.close(); }

  const indexPath = config.databasePath + ".memory-index.sqlite";
  corruptMemoryIndexBaseWithWal(indexPath);
  const backupRoot = join(base, "memory-backups");
  await writeFile(backupRoot, "模拟暂不可用的备份目录");
  const damagedBase = await readFile(indexPath);
  const damagedWal = await readFile(indexPath + "-wal");
  const port = await reservePort();
  await port.close();
  const tls = await tlsFixture(base);
  const publicOrigin = "https://memory-recovery.example.test";
  const remoteSecret = "a".repeat(64);
  const remote = remoteRequests(port.port, tls.cert);
  const auth = { "x-windrose-proxy-secret": remoteSecret, origin: publicOrigin, "sec-fetch-site": "same-origin" };
  const service = await launch({ ...config, publicOrigin, remotePort: port.port }, {
    proxySecret: remoteSecret, remoteTls: { certPath: tls.certPath, keyPath: tls.keyPath },
  });
  try {
    assert.equal((await service.request(`/api/tasks/${source!.taskId}`)).status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    assert.equal(bootstrap.memory.indexProblem.canRecover, true);
    assert.equal(bootstrap.memory.indexProblem.action, "rebuild");
    const overview = async () => (await service.request("/api/memory/overview")).json();
    assert.equal((await overview()).canReindex, true);
    const remoteOverview = await remote("/api/memory/overview", undefined, undefined, auth);
    assert.equal(remoteOverview.status, 200);
    assert.equal((await remoteOverview.json()).canReindex, false);
    const key = "index-recovery";
    const target = "/api/memory/index-recovery";
    const input = { recoveryId: bootstrap.memory.indexProblem.recoveryId };
    const binding = { origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const legacy = await service.request("/api/memory/reindex", {}, "reindex-before-index-failure", binding);
    assert.equal(legacy.status, 409);
    assert.equal((await legacy.json()).errorCode, "MEMORY_INDEX_RECOVERY_REQUIRED");
    const sameKey = await service.request(target, input, "reindex-before-index-failure", binding);
    assert.equal(sameKey.status, 503);
    assert.equal((await sameKey.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    const stale = await service.request(target, { recoveryId: randomUUID() }, "stale-recovery-id", binding);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "MEMORY_INDEX_RECOVERY_STALE");
    const review = await service.request(`/api/tasks/${source!.taskId}/assignments/${source!.assignmentId}/review`,
      { toolId: "two", context: { pinIds: ["requested-memory"] } }, "unavailable-index-review", binding);
    assert.equal(review.status, 503);
    assert.equal((await review.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await remote(target, input, key, auth)).status, 403);
    assert.equal((await service.request(target, input, key)).status, 403);
    assert.equal((await service.request(target, input, key, { ...binding, origin: publicOrigin })).status, 403);
    assert.equal((await service.request(target, input, key, { origin: service.host })).status, 400);
    assert.equal((await service.request(target, input, key, {
      ...binding, "x-windrose-expected-workstation": "11111111-1111-4111-8111-111111111111",
    })).status, 409);
    const failed = await service.request(target, input, key, binding);
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await overview()).canReindex, true);
    assert.deepEqual(await readFile(indexPath), damagedBase);
    assert.deepEqual(await readFile(indexPath + "-wal"), damagedWal);

    await rm(backupRoot);
    {
      using main = new DatabaseSync(config.databasePath);
      main.exec("BEGIN IMMEDIATE");
      try {
        const rebuilt = await service.request(target, input, key, binding);
        assert.equal(rebuilt.status, 200, await rebuilt.clone().text());
        assert.deepEqual(await rebuilt.json(), { recovered: true });
        const retry = await service.request(target, input, key, binding);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), { recovered: true });
        assert.equal(main.prepare("SELECT 1 FROM command_receipts WHERE request_id = ?").get(key), undefined);
      } finally { main.exec("ROLLBACK"); }
    }
    assert.equal((await remote(target, input, key, auth)).status, 403);
    assert.equal((await readdir(backupRoot)).length, 1);
    assert.equal((await overview()).indexProblem, undefined);
    const recovered = await (await service.request("/api/bootstrap")).json();
    assert.equal(recovered.workstationUuid, bootstrap.workstationUuid);
    assert.equal(recovered.capabilities.contextCompiler, true);
    const context = await service.request("/api/context/preview", { target: "/api/tasks/context",
      input: { projectId: "test", toolId: "one", instruction: "查看恢复后的上下文", context: {} } });
    assert.equal(context.status, 200);
    assert.match((await context.json()).compiledPrompt, /记忆索引恢复后可见的个人规则/);
    assert.equal((await remote("/api/memory/reindex", {}, "healthy-remote-reindex", auth)).status, 200);
  } finally { await service.close(); }
});

test("WAL 恢复确认索引归属不匹配后停用恢复入口并保留原数据", async t => {
  const config = await fixture(t);
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  const initial = await launch(config);
  await initial.close();
  const indexPath = config.databasePath + ".memory-index.sqlite";
  {
    using index = new DatabaseSync(indexPath);
    index.prepare("UPDATE windrose_memory_index_meta SET owner_db_uuid = ?").run(randomUUID());
  }
  corruptMemoryIndexBaseWithWal(indexPath);
  const source = await readFile(indexPath);
  const wal = await readFile(indexPath + "-wal");
  const service = await launch(config);
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const problem = bootstrap.memory.indexProblem;
    assert.equal(problem.action, "rebuild");
    const repaired = await service.request("/api/memory/index-recovery", { recoveryId: problem.recoveryId }, "foreign-index", {
      origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid,
    });
    assert.equal(repaired.status, 409);
    const failure = await repaired.json();
    assert.equal(failure.errorCode, "MEMORY_INDEX_RECOVERY_BLOCKED");
    assert.match(failure.error, /空索引路径/);
    const overview = await (await service.request("/api/memory/overview")).json();
    assert.equal(overview.canReindex, false);
    assert.equal(overview.indexProblem.canRecover, false);
    assert.equal(overview.indexProblem.recoveryId, problem.recoveryId);
    assert.deepEqual(await readFile(indexPath), source);
    assert.deepEqual(await readFile(indexPath + "-wal"), wal);
    assert.equal((await service.request("/api/health")).status, 200);
  } finally { await service.close(); }
});

test("六个版本化入口冻结预览原文，续聊及分叉发送固定增量", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const root = join(directory, "memory");
  const projectKey = "shared~context-test";
  config.memory = { enabled: true, root, readOnly: true };
  config.projects[0].memoryKey = "context-test";
  config.tools = [{ ...tools[0], id: "codex" }];
  const project = join(root, "projects", projectKey);
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(join(project, "decisions"), { recursive: true });
  const rule = join(root, "system", "USER.md");
  const preservedTime = new Date("2026-01-01T00:00:00Z");
  await writeFile(rule, "工作公约甲\n");
  await utimes(rule, preservedTime, preservedTime);
  await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "context-test" }));
  await writeFile(join(project, "decisions", "pinned.md"), `---
id: pinned
kind: decision
scope: project:${projectKey}
status: active
trust: user_explicit
---
增量核对事务回执
`);
  const seen: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "模拟会话恢复失败") throw Object.assign(new Error("恢复失败"), { stage: "resuming_session" });
    if (options.fork) {
      options.fork.onRequest();
      options.fork.onCreated("branch");
    }
    const sessionId = options.fork ? "branch" : options.resume?.sessionId ?? `native-${seen.length}`;
    options.onSession?.(sessionId);
    options.onReady?.();
    options.onPromptAttempt?.();
    seen.push(options.prompt);
    return { text: "原结果甲😀乙", sessionId };
  } });
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.contextCompiler, true);
    assert.match(bootstrap.workstationUuid, /^[a-f0-9-]+$/);
    const preview = async (target: string, input: object) => {
      const response = await service.request("/api/context/preview", { target, input });
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value;
    };
    const submit = async (target: string, input: { context: object } & Record<string, unknown>, key: string, index: number) => {
      const snapshot = await preview(target, input);
      const clientSubmittedAt = "2026-10-21T07:30:00.123Z";
      const payload = { ...input, clientSubmittedAt, context: { ...input.context, previewDigest: snapshot.previewDigest } };
      const response = await service.request(target, payload, key);
      const value = await response.json();
      assert.equal(response.status, 201, JSON.stringify(value));
      const assignment = await readState(service, value.taskId, index, "succeeded");
      assert.equal(assignment.clientSubmittedAt, clientSubmittedAt);
      const audit = await (await service.request(`/api/tasks/${value.taskId}/assignments/${value.assignmentId}/context`)).json();
      assert.equal(audit.compiledPrompt, snapshot.compiledPrompt);
      assert.equal(seen.at(-1), snapshot.compiledPrompt);
      assert.equal(audit.sendStatus, "delivered");
      assert.ok(audit.promptAttemptedAt && audit.deliveredAt);
      assert.equal(assignment.hasContext, true);
      return { ...value, snapshot, assignment, payload };
    };
    const startInput = { projectId: "test", toolId: "codex", instruction: "初始目标", context: {} };
    const initial = await preview("/api/tasks/context", startInput);
    const initialStat = await stat(rule);
    await writeFile(rule, "工作公约乙\n");
    await utimes(rule, initialStat.atime, initialStat.mtime);
    assert.equal((await stat(rule)).mtimeMs, initialStat.mtimeMs);
    const stale = await service.request("/api/tasks/context", { ...startInput, context: { previewDigest: initial.previewDigest } }, "stale");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "CONTEXT_PREVIEW_STALE");
    const first = await submit("/api/tasks/context", startInput, "first", 0);
    assert.match(first.snapshot.compiledPrompt, /工作公约乙/);
    await writeFile(rule, "工作公约丙\n");
    assert.equal((await service.request("/api/tasks/context", first.payload, "first")).status, 201);
    assert.equal(seen.length, 1);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const detail = await (await service.request(`/api/tasks/${first.taskId}`)).json();
    const recent = await submit(path + "/recent/context", { toolId: "codex", instruction: "续聊这轮",
      resumeFromAssignmentId: first.assignmentId, expectedTaskVersion: detail.version,
      context: { pinIds: ["pinned"] } }, "recent", 1);
    assert.match(recent.snapshot.compiledPrompt, /增量核对事务回执/);
    assert.doesNotMatch(recent.snapshot.compiledPrompt, /工作公约/);
    const source = { toolId: "codex", instruction: "交接指令", sourceResultId: first.assignment.result.resultId, context: {} };
    const normal = await submit(path + "/context", source, "normal", 2);
    assert.match(normal.snapshot.compiledPrompt, /初始目标[\s\S]*原结果甲😀乙[\s\S]*交接指令/);
    const excerpt = await submit(path + "/excerpt/context", { ...source, sourceRange: { start: 0, end: 3 } }, "excerpt", 3);
    assert.doesNotMatch(excerpt.snapshot.compiledPrompt, /甲😀乙/);
    const material = await submit(path + "/material/context", { ...source, material: { text: "固定材料甲" } }, "material", 4);
    assert.match(material.snapshot.compiledPrompt, /固定材料甲/);
    const failure = await service.request(path, { toolId: "codex", instruction: "模拟会话恢复失败",
      resumeFromAssignmentId: first.assignmentId }, "fork-source");
    assert.equal(failure.status, 201);
    const failed = await readState(service, first.taskId, 5, "failed");
    await writeFile(join(project, "decisions", "fork-note.md"), `---
id: fork-note
kind: fact
scope: project:${projectKey}
status: active
trust: user_explicit
---
分叉增量证据
`);
    const fork = await submit(path + "/fork/context", { toolId: "codex", instruction: "复制后继续",
      forkFromAssignmentId: failed.assignmentId, context: { pinIds: ["fork-note"] } }, "fork", 6);
    assert.match(fork.snapshot.compiledPrompt, /分叉增量证据/);
    assert.doesNotMatch(fork.snapshot.compiledPrompt, /工作公约/);
    assert.equal(seen.length, 6);
    using db = new DatabaseSync(config.databasePath, { readOnly: true });
    const active = db.prepare(`SELECT a.id FROM assignments a JOIN assignment_contexts c ON c.assignment_id = a.id
      WHERE a.state IN ('queued', 'starting', 'running', 'needs_check')`).all();
    assert.deepEqual(active, []);
  } finally { await service.close(); }
});

test("ACP 关闭 stdin 后仍响应初始化，正文写失败保持发送时间为空且工作机可继续派发", async t => {
  const config = await fixture(t);
  const fakeTool = `
    import { closeSync, readSync } from "node:fs";
    const reply = (id, result) => send({ id, result });
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const broken = process.argv[1] === "one";
    // Read the real fd directly. Node's process.stdin can keep a duplicate open.
    const byte = Buffer.alloc(1);
    let line = "";
    while (readSync(0, byte)) {
      if (byte[0] !== 10) {
        line += String.fromCharCode(byte[0]);
        continue;
      }
      const { id, method } = JSON.parse(line);
      line = "";
      if (method === "initialize") reply(id, { protocolVersion: 1, agentCapabilities: {} });
      if (method === "session/new") {
        if (broken) closeSync(0);
        reply(id, { sessionId: "test-session" });
        if (broken) {
          setInterval(() => {}, 1_000);
          break;
        }
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "test-session", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "交付" },
        } } });
        reply(id, { stopReason: "end_turn" });
      }
    }
  `;
  config.tools = config.tools.map(tool => ({ ...tool, args: ["--input-type=module", "-e", fakeTool, tool.id] }));
  const service = await launch(config);
  try {
    const post = (toolId: string) => service.request("/api/tasks", { projectId: "test", toolId, instruction: "派发" }, toolId);
    const rejected = await post("one");
    assert.equal(rejected.status, 201);
    const { taskId } = await rejected.json();
    const broken = await readState(service, taskId, 0, "failed");
    assert.match(broken.error, /ACP 通信失败/);
    assert.equal(broken.promptSentAt, null);
    const accepted = await post("two");
    assert.equal(accepted.status, 201);
    const good = await readState(service, (await accepted.json()).taskId, 0, "succeeded");
    assert.ok(Number.isFinite(Date.parse(good.promptSentAt)));
  } finally { await service.close(); }
});

test("冻结快照以持久发送证据区分待核对、发送后失败与未知", async t => {
  const config = await fixture(t);
  config.memory = { enabled: true, readOnly: true, root: join(dirname(config.databasePath), "memory") };
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "发送前待核对") throw Object.assign(new Error("未确认停止"), { requiresCheck: true, stage: "starting" });
    options.onReady?.();
    if (options.prompt === "发送后失败") options.onPromptAttempt?.();
    throw new Error("未完成");
  } });
  try {
    for (const [instruction, state, sendStatus] of [
      ["发送前待核对", "needs_check", "frozen"], ["发送后失败", "failed", "attempted"], ["状态未知", "failed", "unknown"],
    ]) {
      const accepted = await service.request("/api/tasks/context", {
        projectId: "test", toolId: "one", instruction, context: { enabled: false },
      }, instruction === "发送前待核对" ? "before" : instruction === "发送后失败" ? "after" : "unknown");
      assert.equal(accepted.status, 201);
      const { taskId, assignmentId } = await accepted.json();
      await readState(service, taskId, 0, state);
      const audit = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/context`)).json();
      assert.equal(audit.sendStatus, sendStatus);
      assert.equal(audit.deliveredAt, null);
      assert.equal(Boolean(audit.promptAttemptedAt), sendStatus === "attempted");
    }
  } finally { await service.close(); }
});

test("静态路由遮蔽记忆、派生库和备份的文件别名", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const webRoot = join(directory, "web");
  const root = join(webRoot, "memory");
  const index = join(webRoot, "index.sqlite");
  config.webRoot = webRoot;
  config.memory = { enabled: true, readOnly: true, root, indexDatabasePath: index };
  const backups = join(directory, "memory-backups");
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(backups);
  await writeFile(join(root, "system", "USER.md"), "个人规则正文");
  await writeFile(join(backups, "example.md"), "历史版本");
  await writeFile(join(webRoot, "public.txt"), "公开资源");
  await symlink(join(root, "system", "USER.md"), join(webRoot, "memory-alias.txt"));
  await link(join(backups, "example.md"), join(webRoot, "backup-alias.txt"));
  const service = await launch(config);
  try {
    await link(index, join(webRoot, "derived-alias.sqlite"));
    for (const path of ["memory/system/USER.md", "memory-alias.txt", "backup-alias.txt", "index.sqlite", "index.sqlite.lock", "derived-alias.sqlite"]) {
      assert.equal((await service.request(`/${path}`)).status, 404, path);
    }
    assert.equal(await (await service.request("/public.txt")).text(), "公开资源");
  } finally { await service.close(); }
});

test("远程禁止记忆变更时仍可读预览、派发及查回执", async t => {
  const config = await fixture(t);
  config.memory = { root: join(dirname(config.databasePath), "memory"), remoteWrites: false };
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  config.remotePort = remote.port;
  config.publicOrigin = "https://windrose.example.test";
  await remote.close();
  const headers = { "x-windrose-proxy-secret": "private-memory-test", origin: config.publicOrigin };
  const service = await launch(config, { remoteTls: tls, proxySecret: headers["x-windrose-proxy-secret"],
    execute: async () => ({ text: "任务交付" }) });
  const connect = remoteRequests(remote.port, tls.cert);
  const authenticated = (path: string, data?: object, key?: string) => connect(path, data, key, headers);
  try {
    assert.equal((await connect("/api/memory/overview")).status, 401);
    const remoteOverview = await (await authenticated("/api/memory/overview")).json();
    assert.equal(remoteOverview.writable, false);
    assert.equal(remoteOverview.canReindex, false);
    assert.equal((await (await service.request("/api/memory/overview")).json()).writable, true);
    for (const path of ["items", "items/item/supersede", "evidence/clip", "inbox/proposal/decide", "write-intents/id/resolve", "dream", "reindex"]) {
      const denied = await authenticated(`/api/memory/${path}`, {}, `blocked-${path}`);
      assert.equal(denied.status, 403, path);
      assert.equal((await denied.json()).errorCode, "MEMORY_REMOTE_WRITES_DISABLED");
    }
    const input = { projectId: "test", toolId: "one", instruction: "远端单次覆盖", context: { enabled: false } };
    const preview = await authenticated("/api/context/preview", { target: "/api/tasks/context", input }, "preview");
    assert.equal(preview.status, 200);
    const { previewDigest } = await preview.json();
    const accepted = await authenticated("/api/tasks/context", { ...input, context: { ...input.context, previewDigest } }, "dispatch");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    assert.deepEqual(await (await authenticated("/api/commands/dispatch")).json(), receipt);
    await readState(service, receipt.taskId, 0, "succeeded");
    const localWrite = await service.request("/api/memory/evidence/clip", { content: "本地确认的摘录" }, "clip");
    assert.equal(localWrite.status, 201);
    const clip = await localWrite.json();
    const replay = await service.request("/api/memory/evidence/clip", { content: "本地确认的摘录" }, "clip");
    assert.deepEqual(await replay.json(), clip);
    assert.equal((await service.request("/api/tasks/context", input, "clip")).status, 409);
    const evidence = await authenticated(`/api/memory/evidence?ref=${encodeURIComponent(`wr://note/${clip.clipId}`)}`);
    assert.equal(evidence.status, 200);
    assert.equal((await evidence.json()).text, "本地确认的摘录");
  } finally { await service.close(); }
});

test("排队续聊从冻结快照读取正文，等待期间的编辑不进入执行器", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, readOnly: true, root };
  await mkdir(join(root, "system"), { recursive: true });
  const rule = join(root, "system", "USER.md");
  await writeFile(rule, "冻结前规则\n");
  const hold = Promise.withResolvers<void>();
  const sent: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const sessionId = options.resume!.sessionId;
    options.onSession?.(sessionId);
    options.onReady?.();
    options.onPromptAttempt?.();
    sent.push(options.prompt);
    if (options.prompt === "占用原生会话") await hold.promise;
    return { text: "已交付", sessionId };
  } });
  try {
    const base = { projectId: "test", toolId: "one", sessionId: "shared-session" };
    const occupying = await (await service.request("/api/tasks", { ...base, instruction: "占用原生会话" }, "hold")).json();
    await readState(service, occupying.taskId, 0, "running");
    const target = "/api/tasks/context";
    const items = await (await service.request("/api/memory/items")).json();
    const ruleId = items.items.find((item: { path: string }) => item.path === "system/USER.md")?.id;
    assert.ok(ruleId);
    const input = { ...base, instruction: "后续派发", context: { pinIds: [ruleId] } };
    const preview = await service.request("/api/context/preview", { target, input });
    assert.equal(preview.status, 200);
    const { previewDigest, compiledPrompt } = await preview.json();
    assert.match(compiledPrompt, /冻结前规则/);
    const accepted = await service.request(target, { ...input, context: { ...input.context, previewDigest } }, "queue-frozen");
    assert.equal(accepted.status, 201);
    const { taskId, assignmentId } = await accepted.json();
    await readState(service, taskId, 0, "queued");
    const snapshotPath = `/api/tasks/${taskId}/assignments/${assignmentId}/context`;
    assert.equal((await (await service.request(snapshotPath)).json()).sendStatus, "frozen");
    await writeFile(rule, "冻结后规则\n");
    hold.resolve();
    await readState(service, taskId, 0, "succeeded");
    assert.equal(sent.at(-1), compiledPrompt);
    assert.equal((await (await service.request(snapshotPath)).json()).sendStatus, "delivered");
  } finally {
    hold.resolve();
    await service.close();
  }
});

test("完整意图文件按全部作用域核验，列表只暴露匹配条目", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root };
  config.projects[0].memoryKey = "regular";
  const otherCwd = join(config.projects[0].cwd, "other");
  await mkdir(otherCwd);
  config.projects.push({ id: "other", name: "Other", cwd: otherCwd, memoryKey: "other" });
  const intentions = "intentions/active.yaml";
  const file = join(root, intentions);
  await mkdir(dirname(file), { recursive: true });
  const global = "- id: global-reminder\n  intent: 核对收件箱\n  scope: global\n  status: active\n  trigger: {type: project_open}\n";
  const other = "- id: other-reminder\n  intent: 其他项目正文\n  scope: project:shared~other\n  status: active\n  trigger: {type: project_open}\n";
  await writeFile(file, global + other);
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", root, ...args]);
  await git("init", "-q");
  await git("add", intentions);
  const service = await launch(config);
  try {
    const list = await service.request("/api/memory/items");
    assert.equal(list.status, 200);
    const data = await list.json();
    assert.deepEqual(data.items.map((item: { id: string }) => item.id), ["global-reminder"]);
    assert.equal(data.items[0].content, undefined);
    assert.equal(data.items[0].body, undefined);
    assert.doesNotMatch(JSON.stringify(data), /其他项目正文/);
    const path = "/api/memory/file?path=" + encodeURIComponent(intentions);
    const unverified = await service.request(path);
    assert.ok(unverified.status >= 400 && unverified.status < 500);
    assert.doesNotMatch(await unverified.text(), /其他项目正文/);
    const overview = await (await service.request("/api/memory/overview")).json();
    assert.doesNotMatch(overview.git.diff, /其他项目正文/);
    assert.ok(overview.git.warnings.length);
    const removed = await service.request("/api/memory/items", {
      path: intentions, content: global, expectedEtag: data.items[0].etag,
    }, "remove-unverified");
    assert.ok(removed.status >= 400 && removed.status < 500);
    assert.equal(await readFile(file, "utf8"), global + other);
    const project = join(root, "projects/shared~other");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "other" }));
    const scoped = await service.request(path + "&projectId=test");
    assert.ok(scoped.status >= 400 && scoped.status < 500);
    assert.doesNotMatch(await scoped.text(), /其他项目正文/);
    const authorized = await service.request(path);
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), { path: intentions, etag: data.items[0].etag, content: global + other });
    assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
  } finally { await service.close(); }
});

test("摘录只按需读取正文，工具差异保留工具报告来源", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root };
  config.tools = [{ ...tools[0], id: "codex" }];
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    return { text: "完整结果", diffCandidates: {
      candidates: [{ id: "clip", path: "src/report.txt", text: "工具报告的差异" }], truncated: false,
    } };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "生成可选择的结果", collectDiffs: true,
    }, "clip-source");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const delivered = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const compact = await (await service.request(path + "?view=compact&bodies=none")).json();
    assert.equal(compact.assignments[0].result.resultId, delivered.result.resultId);
    assert.equal(compact.assignments[0].result.text, undefined);
    assert.equal(compact.assignments[0].instruction, undefined);
    const selected = await (await service.request(path + "?view=bodies&ids=" + assignmentId)).json();
    assert.equal(selected.bodies[0].result.text, "完整结果");
    const response = await service.request("/api/memory/evidence/clip", {
      taskId, resultId: delivered.result.resultId, candidateId: "clip",
    }, "clip-diff");
    assert.equal(response.status, 201);
    const record = JSON.parse(await readFile(join(root, "l0/external.jsonl"), "utf8"));
    assert.equal(record.trust, "tool_output");
    assert.equal(record.content, "src/report.txt\n\n工具报告的差异");
  } finally { await service.close(); }
});

test("配置项目和旧项目 ID 不得占用全项目通配符", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "config.json");
  for (const field of ["id", "previousId"]) {
    await writeFile(filename, JSON.stringify({ ...config, port: 4317,
      projects: [{ ...config.projects[0], [field]: "*" }] }));
    assert.throws(() => loadConfig(filename), /保留值/);
  }
});

test("配置项目和旧项目 ID 不得占用个人助理的保留 ID", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "config.json");
  for (const field of ["id", "previousId"]) {
    const invalid = { ...config, port: 4317,
      projects: [{ ...config.projects[0], [field]: "@windrose-assistant" }] };
    await writeFile(filename, JSON.stringify(invalid));
    assert.throws(() => loadConfig(filename), /个人助理.*保留/);
    assert.throws(() => createApp(invalid), /个人助理.*保留/);
    assert.throws(() => createApp(invalid, { assistantCwd: false }), /个人助理.*保留/);
  }
});

for (const provider of ["openai", "openai-compatible"] as const) {
test(`Dreaming ${provider} 隔离专用凭据并保留 ACP 工具的 OPENAI_API_KEY`, async t => {
  const config = await fixture(t);
  const key = provider === "openai" ? "WINDROSE_DREAM_API_KEY" : "WINDROSE_TEST_DREAMING_PROVIDER_KEY";
  const old = process.env[key];
  process.env[key] = "fixture-provider-key";
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
  config.memory = { root: join(config.projects[0].cwd, "memory"), readOnly: true, dreaming: {
    enabled: false, idleMinutes: 5, provider, model: "fixture",
    ...(provider === "openai" ? {} : { apiKeyEnv: key }),
  } };
  config.tools = [{ ...tools[0], env: { [key]: "fixture-tool-override", OPENAI_API_KEY: "fixture-tool-only" },
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      if (Object.hasOwn(process.env, ${JSON.stringify(key)}) || process.env.OPENAI_API_KEY !== "fixture-tool-only") process.exit(9);
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      for await (const line of createInterface({input:process.stdin})) {
        const request = JSON.parse(line);
        if (request.id === undefined) continue;
        const sessionId = "env-probe-session";
        const response = {jsonrpc:"2.0", id:request.id};
        if (request.method === "initialize") send({...response,result:{protocolVersion:1,agentCapabilities:{}}});
        if (request.method === "session/new") send({...response,result:{sessionId}});
        if (request.method === "session/prompt") {
          send({jsonrpc:"2.0",method:"session/update",params:{sessionId,
            update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"工具正常交付"}}}});
          send({...response,result:{stopReason:"end_turn"}});
        }
      }
    `] }];
  const service = await launch(config);
  try {
    const status = await service.request("/api/tools/one/status?projectId=test");
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.sections.find((section: { title: string }) => section.title === "工具握手")?.state, "available");
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "校验工具运行",
    }, "env-dispatch");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    assert.equal((await readState(service, taskId, 0, "succeeded")).result.text, "工具正常交付");
  } finally { await service.close(); }
});

}

test("冷索引在主库写事务外刷新，重试重新读取最新文件", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root, readOnly: true };
  const service = await launch(config, { execute: async (_tool, options) => ({ text: options.prompt }) });
  try {
    const path = join(root, "system", "USER.md");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "索引刷新前规则");
    const firstStat = await stat(path);
    let refreshes = 0;
    using verifier = new DatabaseSync(config.databasePath);
    verifier.exec("PRAGMA busy_timeout = 0");
    const prepare = DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("INSERT INTO memory_fts_code (rowid,")) {
        verifier.exec("BEGIN IMMEDIATE");
        try {
          assert.equal(prepare.call(verifier, "SELECT count(*) AS count FROM tasks").get()?.count, 0);
        } finally { verifier.exec("ROLLBACK"); }
        if (++refreshes === 1) {
          writeFileSync(path, "索引刷新后规则");
          utimesSync(path, firstStat.atime, firstStat.mtime);
        }
      }
      return prepare.call(this, sql);
    });
    const reply = await service.request("/api/tasks/context", {
      projectId: "test", toolId: "one", instruction: "检查索引", context: {},
    }, "cold-index");
    assert.equal(reply.status, 201);
    const { taskId, assignmentId } = await reply.json();
    assert.equal(refreshes, 2);
    const snapshot = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/context`)).json();
    assert.match(snapshot.compiledPrompt, /索引刷新后规则/);
    assert.doesNotMatch(snapshot.compiledPrompt, /索引刷新前规则/);
    assert.equal(prepare.call(verifier, "SELECT count(*) AS count FROM tasks").get()?.count, 1);
  } finally { await service.close(); }
});

test("旧工作机身份在新主库被拒绝，早于派发、记忆写入及回执", async t => {
  const config = await fixture(t);
  const source = await launch(config);
  const original = await (await source.request("/api/bootstrap")).json();
  await source.close();
  const target = { ...config, databasePath: join(dirname(config.databasePath), "target.sqlite"),
    memory: { root: join(dirname(config.databasePath), "target-memory") } };
  const service = await launch(target, { execute: async () => ({ text: "交付" }) });
  try {
    const current = await (await service.request("/api/bootstrap")).json();
    assert.notEqual(original.workstationUuid, current.workstationUuid);
    const stale = { "X-Windrose-Expected-Workstation": original.workstationUuid };
    const matching = { "X-Windrose-Expected-Workstation": current.workstationUuid };
    const input = { projectId: "test", toolId: "one", instruction: "只在已确认工作机执行", context: {} };
    for (const path of ["/api/tasks/context", "/api/tasks/example/assignments/context",
      "/api/tasks/example/assignments/recent/context", "/api/tasks/example/assignments/excerpt/context",
      "/api/tasks/example/assignments/material/context", "/api/tasks/example/assignments/fork/context",
      "/api/context/preview", "/api/memory/evidence/clip", "/api/memory/reindex"]) {
      const response = await service.request(path, path === "/api/memory/evidence/clip" ? { content: "旧工作机摘录" } : input, "stale", stale);
      assert.equal(response.status, 409, path);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    using check = new DatabaseSync(target.databasePath, { readOnly: true });
    assert.equal(check.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 0);
    assert.equal(check.prepare("SELECT count(*) AS count FROM memory_write_intents").get()?.count, 0);
    assert.equal(check.prepare("SELECT count(*) AS count FROM command_receipts").get()?.count, 0);

    const sent = await service.request("/api/tasks/context", input, "matching", matching);
    assert.equal(sent.status, 201);
    const receipt = await sent.json();
    const badRead = await service.request("/api/commands/matching", undefined, undefined, stale);
    assert.equal(badRead.status, 409);
    assert.equal((await badRead.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    assert.deepEqual(await (await service.request("/api/commands/matching", undefined, undefined, matching)).json(), receipt);
    const malformed = await service.request("/api/tasks/context", input, "malformed", { "X-Windrose-Expected-Workstation": "bad" });
    assert.equal(malformed.status, 400);
  } finally { await service.close(); }
});

test("本机远端中继向目标转发 UUID 核验头及错误码", async t => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const digest = "a".repeat(64);
  const received: [string, string | undefined][] = [];
  let abandonInput: unknown;
  const gateway = await gatewayFixture(t, async (request, response) => {
    received.push([request.url!, request.headers["x-windrose-expected-workstation"] as string | undefined]);
    if (request.url?.endsWith("/abandon")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      abandonInput = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    gatewayJson(response, 409, { errorCode: "WORKSTATION_IDENTITY_CHANGED", error: "工作机身份已变化" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  try {
    const { headers } = await readWorkspaceBinding(local.host);
    const targetHeaders = { ...headers, "X-Windrose-Expected-Workstation": uuid };
    const path = "/w/pc/api/tasks/context";
    const get = await local.request("/w/pc/api/commands/existing", undefined, undefined, targetHeaders);
    const post = await local.request(path, { context: {} }, "matching", { ...targetHeaders, origin: local.host });
    const taskIds = [randomUUID(), randomUUID()];
    const sidebarPath = "/w/pc/api/tasks/sidebar?" + new URLSearchParams({ ids: taskIds.join(",") });
    const sidebar = await local.request(sidebarPath, undefined, undefined, targetHeaders);
    const writeReceiptPath = `/w/pc/api/memory/write-receipts?requestId=existing&digest=${digest}`;
    const abandonPath = "/w/pc/api/memory/write-receipts/abandon";
    const writeReceipt = await local.request(writeReceiptPath, undefined, undefined, targetHeaders);
    const abandon = await local.request(abandonPath, { requestId: "existing", digest }, "abandon", { ...targetHeaders, origin: local.host });
    for (const response of [get, post, sidebar, writeReceipt, abandon]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    assert.deepEqual(received, [["/w/pc/api/commands/existing", uuid], [path, uuid], [sidebarPath, uuid],
      [writeReceiptPath, uuid], [abandonPath, uuid]]);
    assert.deepEqual(abandonInput, { requestId: "existing", digest });
  } finally { await local.close(); }
});

test("工作机限定入口在副作用前硬核验路径 UUID，复用普通入口的幂等回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => ({ text: "已交付" }) });
  try {
    const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
    const differentUuid = "550e8400-e29b-41d4-a716-446655440000";
    const bound = `/api/workstations/${workstationUuid}`;
    const stale = `/api/workstations/${differentUuid}`;
    const input = { projectId: "test", toolId: "one", instruction: "绑定后才允许受理" };
    const upload = (prefix: string) => fetch(service.host + prefix + screenshotPath, {
      method: "POST", headers: { "Content-Type": "image/png" }, body: screenshot,
    });
    for (const response of [await service.request(stale + "/api/tasks", input, "binding-denied"),
      await service.request(stale + "/api/commands/binding-denied"), await upload(stale)]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    assert.equal((await service.request("/api/workstations/invalid/api/tasks", input, "binding-denied")).status, 400);
    using db = new DatabaseSync(config.databasePath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM input_images").get()?.count, 0);
    const accepted = await service.request(bound + "/api/tasks", input, "bound-command");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    assert.deepEqual(await (await service.request(bound + "/api/commands/bound-command")).json(), receipt);
    const replay = await service.request("/api/tasks", input, "bound-command");
    assert.deepEqual(await replay.json(), receipt);
    assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 1);
    assert.equal((await upload(bound)).status, 201);
  } finally { await service.close(); }
});

test("本机中继向不识别绑定入口的旧服务原样转发路径，不触达旧副作用入口", async t => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const prefix = `/w/pc/api/workstations/${uuid}`;
  const received: string[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    const path = request.url!;
    received.push(path);
    // These legacy endpoints would accept a request and ignore the new header.
    if (["/w/pc/api/tasks", "/w/pc" + screenshotPath].includes(path)) return gatewayJson(response, 201, { accepted: true });
    gatewayJson(response, 404, { error: "Route not found" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  try {
    const { headers } = await readWorkspaceBinding(local.host);
    const targetHeaders = { ...headers, origin: local.host };
    const get = await local.request(prefix + "/api/commands/existing", undefined, undefined, targetHeaders);
    const dispatch = await local.request(prefix + "/api/tasks", { instruction: "拒绝转入普通路径" }, "bound", targetHeaders);
    const upload = await fetch(local.host + prefix + screenshotPath, {
      method: "POST", headers: { ...targetHeaders, "Content-Type": "image/png" }, body: screenshot,
    });
    assert.deepEqual([get.status, dispatch.status, upload.status], [404, 404, 404]);
    assert.deepEqual(received, [prefix + "/api/commands/existing", prefix + "/api/tasks", prefix + screenshotPath]);
  } finally { await local.close(); }
});

test("Dreaming 核对交付身份，收件箱保留生成时的项目名，旧原文仍可读", { timeout: 8_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", cwd, ...args]);
  await git("init", "-q");
  await git("remote", "add", "origin", "https://code.example.test/team/old.git");
  const observed = Promise.withResolvers<{ projectKey: string; text: string; ref: string }[]>();
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    observed.resolve(evidence);
    const proposals = evidence.map(({ projectKey, ref }) => ({ projectKey, evidenceRefs: [ref], kind: "fact",
      title: "项目名称快照", body: "实际交付范围。" }));
    gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({ proposals }) } }] });
  });
  config.memory = { root: join(cwd, "memory"), dreaming: {
    enabled: true, idleMinutes: 60, provider: "openai-compatible", baseUrl: provider + "/v1",
    model: "fixture", apiKeyEnv: "WINDROSE_TEST_DREAMING_UNUSED_KEY",
  } };
  const seed = new Store(config.databasePath);
  const legacy = seed.createTask("test", "one", "身份字段上线前的任务");
  seed.succeed(legacy.assignmentId, "保留旧版交付原文");
  seed.close();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: options.prompt + "已交付" };
  } });
  let proposalId: string;
  try {
    const perform = async (instruction: string, key: string) => {
      const accepted = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction }, key);
      assert.equal(accepted.status, 201);
      const { taskId } = await accepted.json();
      return { taskId, item: await readState(service, taskId, 0, "succeeded") };
    };
    const old = await perform("旧仓库任务", "old-project");
    const previewInput = { projectId: "test", toolId: "one", instruction: "相同正文", context: {} };
    const previewBody = { target: "/api/tasks/context", input: previewInput };
    const before = await service.request("/api/context/preview", previewBody);
    assert.equal(before.status, 200);
    const oldPreview = await before.json();
    assert.equal(oldPreview.projectProof, undefined);
    await git("remote", "set-url", "origin", "https://code.example.test/team/new.git");
    const after = await service.request("/api/context/preview", previewBody);
    const newPreview = await after.json();
    assert.equal(after.status, 200);
    assert.equal(newPreview.compiledPrompt, oldPreview.compiledPrompt);
    assert.notEqual(newPreview.previewDigest, oldPreview.previewDigest);
    const stale = await service.request("/api/tasks/context", {
      ...previewInput, context: { previewDigest: oldPreview.previewDigest },
    }, "wrong-repository-preview");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "CONTEXT_PREVIEW_STALE");
    const current = await perform("新仓库任务", "new-project");
    const scope = await (await service.request("/api/memory/items?projectId=test")).json();
    assert.ok(scope.projectKey);
    const accepted = await service.request("/api/memory/dream", {}, "frozen-identity-dream");
    assert.equal(accepted.status, 202);
    const evidence = await observed.promise;
    assert.ok(evidence.every(row => !Object.hasOwn(row, "projectName")));
    assert.deepEqual(evidence.map(({ projectKey, text }) => ({ projectKey, text })), [
      { projectKey: scope.projectKey, text: current.item.result.text },
    ]);
    const legacyContent = await (await service.request(`/api/tasks/${legacy.taskId}`)).json();
    const oldContent = await (await service.request(`/api/tasks/${old.taskId}`)).json();
    assert.equal(legacyContent.assignments[0].result.text, "保留旧版交付原文");
    assert.equal(oldContent.assignments[0].result.text, old.item.result.text);
    let proposal;
    const deadline = Date.now() + 2_000;
    while (!proposal && Date.now() < deadline) {
      [proposal] = (await (await service.request("/api/memory/inbox")).json()).items;
      if (!proposal) await delay(15);
    }
    assert.equal(proposal?.projectName, "Test");
    proposalId = proposal.proposalId;
  } finally { await service.close(); }

  await git("remote", "set-url", "origin", "https://code.example.test/team/replaced.git");
  config.projects[0].name = "同 ID 的替代仓库";
  const restarted = await launch(config);
  try {
    const { items } = await (await restarted.request(`/api/memory/inbox?proposalId=${proposalId}`)).json();
    assert.equal(items[0]?.projectName, "Test");
  } finally { await restarted.close(); }
});

for (const [scenario, label] of [
  ["success", "来源工作机空闲时为已入箱的 Dreaming 提案生成建议，仍由人工批准"],
  ["all-projects", "全项目 Dreaming 审核自动覆盖工作机启动后登记的新项目且保留人工审批"],
  ["auto", "来源工作机重启后自动准入有证据的提案，HTTP 编辑保留来源直至显式背书"],
  ["revised", "Dreaming 修订稿复审后跨重启入库，近期记录归属实际复审模型"],
  ["forged", "Dreaming 审核拒绝伪造引用，提案仍可人工批准"],
  ["late", "人工先批准后丢弃迟到的 Dreaming 审核建议"],
]) test(label, { timeout: 10_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const revised = scenario === "revised";
  const autoAdmission = scenario === "auto" || revised;
  const revisedTitle = "健康检查端点";
  const revisedBody = "健康检查端点 /healthz 返回 JSON 状态。";
  const revisedReason = "复审确认端点行为有直接证据";
  const requests: string[] = [];
  const reviewStarted = Promise.withResolvers<void>();
  const reviewRelease = Promise.withResolvers<void>();
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, model } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    if (Array.isArray(evidence)) {
      if (!evidence.length) return gatewayJson(response, 200, { choices: [{ message: { content: '{"proposals":[]}' } }] });
      requests.push("extract");
      const [{ ref, projectKey }] = evidence;
      return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
        proposals: [{ projectKey, evidenceRefs: [ref], kind: "fact", title: "端点测试",
          body: scenario === "auto" ? revisedBody : "该任务完成了端点验证。" }],
      }) } }] });
    }
    if (revised && model === "other-model") {
      requests.push("second review");
      assert.equal(evidence.proposal.title, revisedTitle);
      assert.match(evidence.proposal.body, /健康检查端点 \/healthz 返回 JSON 状态/u);
      assert.deepEqual(evidence.evidence, [{ number: 1, text: revisedBody }]);
      return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
        recommendation: "approve", reason: revisedReason, riskTier: "low",
        citations: [{ claim: revisedBody, evidence: 1 }], related: [],
      }) } }] });
    }
    requests.push("review");
    if (scenario === "late") {
      reviewStarted.resolve();
      await reviewRelease.promise;
    }
    gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
      recommendation: scenario === "auto" ? "approve" : "revise", reason: "明确限定本轮测试范围", riskTier: "low",
      citations: [{ claim: scenario === "auto" ? "健康检查端点返回 JSON 状态" : "端点验证成功",
        evidence: scenario === "forged" ? 2 : 1 }], related: [],
      ...(scenario === "auto" ? {} : { revision: revised ? { title: revisedTitle, body: revisedBody }
        : { title: "本轮端点验收", body: "本轮测试验证了端点。" } }),
    }) } }] });
  });
  const memoryRoot = join(cwd, "memory");
  const dreaming = { enabled: true, provider: "openai-compatible" as const, idleMinutes: 0.001, baseUrl: provider + "/v1", model: "fixture",
    reviewProjectIds: scenario === "all-projects" ? ["*"] : ["test"] };
  config.memory = { root: memoryRoot, dreaming };
  if (autoAdmission) {
    config.projects[0].memoryKey = "auto-http";
    const projectRoot = join(memoryRoot, "projects", "shared~auto-http");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "auto-http" }));
  }
  let service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: autoAdmission ? revisedBody : "端点验证成功，范围为本轮测试。" };
  } });
  try {
    let projectId = "test";
    if (scenario === "all-projects") {
      const newCwd = join(cwd, "new-project");
      await mkdir(newCwd);
      const created = await service.request(projectRegistrations, { cwd: newCwd }, "register-dream", { origin: service.host });
      assert.equal(created.status, 201);
      ({ projectId } = await created.json());
    }
    const dispatched = await service.request("/api/tasks", { projectId, toolId: "one", instruction: "验证端点" }, "review-dream-delivery");
    assert.equal(dispatched.status, 201);
    const { taskId } = await dispatched.json();
    await readState(service, taskId, 0, "succeeded");
    const getInbox = async () => (await (await service.request("/api/memory/inbox")).json()).items;
    const approve = proposal => service.request(`/api/memory/inbox/${proposal.proposalId}/decide`, {
      decision: "approve", expectedProposalEtag: proposal.etag, expectedTargetEtag: proposal.expectedTargetEtag,
      ...(proposal.review?.suggestedContent ? { content: proposal.review.suggestedContent } : {}),
    }, "review-dream-approve");
    if (scenario === "late") {
      await reviewStarted.promise;
      const [proposal] = await getInbox();
      assert.equal(proposal.review.status, "pending");
      assert.equal((await approve(proposal)).status, 200);
      reviewRelease.resolve();
      const running = async () => (await (await service.request("/api/memory/overview")).json()).dreaming.running;
      const deadline = Date.now() + 2_000;
      while (await running() && Date.now() < deadline) await delay(15);
      assert.equal(await running(), false);
      assert.deepEqual(await getInbox(), []);
      const db = new DatabaseSync(config.databasePath, { readOnly: true });
      try { assert.equal(db.prepare("SELECT count(*) AS n FROM memory_dream_reviews").get()?.n, 0); }
      finally { db.close(); }
      return;
    }
    const deadline = Date.now() + 4_000;
    let proposal = (await getInbox())[0];
    while ((!proposal?.review || proposal.review.status === "pending") && Date.now() < deadline) {
      await delay(15);
      proposal = (await getInbox())[0];
    }
    assert.equal(proposal?.review?.status, scenario === "forged" ? "unavailable" : "ready");
    if (scenario === "success") {
      assert.equal(proposal.review.recommendation, "revise");
      assert.deepEqual(proposal.review.citations, [{ claim: "端点验证成功", ref: proposal.evidenceRefs[0] }]);
      assert.match(proposal.review.suggestedContent, /# 本轮端点验收/);
    }
    if (revised) assert.equal(proposal.review.recommendation, "revise");
    assert.equal(proposal.decision, undefined);
    const before = await (await service.request(`/api/memory/items?projectId=${projectId}`)).json();
    assert.deepEqual(before.items, []);
    await service.close();
    if (autoAdmission) {
      config.memory.dreaming = { ...dreaming, model: "other-model", autoApproveProjectIds: ["test"], autoApproveRevised: revised };
      service = await launch(config);
      if (revised) {
        const auditDeadline = Date.now() + 4_000;
        while (Date.now() < auditDeadline) {
          const overview = await (await service.request("/api/memory/overview")).json();
          if (requests.includes("second review") && !overview.dreaming.running) break;
          await delay(25);
        }
        assert.deepEqual(requests, ["extract", "review", "second review"]);
        await service.close();
        config.memory.dreaming.model = "third-model";
        service = await launch(config);
      }
      const recent = async () => (await (await service.request("/api/memory/inbox")).json()).recentAutoAdmissions?.[0];
      const admissionDeadline = Date.now() + 4_000;
      let item = await recent();
      while (!item && Date.now() < admissionDeadline) {
        await delay(25);
        item = await recent();
      }
      assert.equal(item?.id, proposal.proposalId);
      assert.equal(item.trust, "tool_output");
      assert.equal(item.admittedModel, revised ? "other-model" : "fixture");
      assert.deepEqual(await getInbox(), []);
      const readFile = async () => (await (await service.request(`/api/memory/file?projectId=test&path=${encodeURIComponent(item.path)}`)).json());
      const file = await readFile();
      assert.deepEqual(requests, revised ? ["extract", "review", "second review"] : ["extract", "review"]);
      if (revised) {
        assert.equal(item.title, revisedTitle);
        assert.equal(item.reviewReason, revisedReason);
        assert.match(file.content, /admitted_model: other-model/u);
        assert.ok(file.content.includes(revisedBody));
        assert.ok(!file.content.includes("该任务完成了端点验证。"));
        return;
      }
      const edited = file.content.replace("kind: fact", "kind: decision").replace("端点测试", "端点测试纪要");
      const write = (expectedEtag, content, key, endorsement = false) => service.request("/api/memory/items", {
        path: item.path, expectedEtag, content, ...(endorsement ? { endorseAutoAdmission: true } : {}),
      }, key);
      assert.equal((await write(file.etag, edited, "edit-auto")).status, 200);
      const corrected = await readFile();
      assert.match(corrected.content, /trust: tool_output/u);
      assert.match(corrected.content, /admitted_by: auto_review/u);
      assert.match(corrected.content, /端点测试纪要/u);
      assert.equal((await recent()).kind, "decision");
      const attemptedElevation = corrected.content.replace("trust: tool_output", "trust: user_explicit")
        .replace(/^admitted_by:[^\n]*\n/mu, "");
      assert.equal((await write(corrected.etag, attemptedElevation, "ordinary-auto")).status, 200);
      const stillAutomatic = await readFile();
      assert.match(stillAutomatic.content, /trust: tool_output/u);
      assert.match(stillAutomatic.content, /admitted_by: auto_review/u);
      assert.equal((await write(stillAutomatic.etag, stillAutomatic.content, "endorse-auto", true)).status, 200);
      const endorsed = await readFile();
      assert.match(endorsed.content, /trust: user_explicit/u);
      assert.match(endorsed.content, /admitted_model: fixture/u);
      assert.doesNotMatch(endorsed.content, /admitted_by:/u);
      return;
    }
    service = await launch(config);
    assert.deepEqual((await getInbox())[0]?.review, proposal.review);
    const approved = await approve(proposal);
    assert.equal(approved.status, 200);
    assert.deepEqual(await getInbox(), []);
    assert.deepEqual(requests, ["extract", "review"]);
  } finally { reviewRelease.resolve(); await service.close(); }
});

test("共享记忆键的其他项目交付不会进入已启用项目的 Dreaming 审核请求", { timeout: 8_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const otherCwd = join(cwd, "different-project");
  await mkdir(otherCwd);
  config.projects[0].memoryKey = "review-sharing";
  config.projects.push({ id: "other", name: "Other", cwd: otherCwd, memoryKey: "review-sharing" });
  let reviewed = false;
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    if (!Array.isArray(evidence)) {
      reviewed = true;
      return gatewayJson(response, 500, {});
    }
    const row = evidence.find((item: { text: string }) => item.text.includes("未启用项目"));
    return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
      proposals: row ? [{ projectKey: row.projectKey, evidenceRefs: [row.ref], kind: "fact",
        title: "只由未启用项目支持", body: "本项引用未启用项目的交付。" }] : [],
    }) } }] });
  });
  config.memory = { root: join(cwd, "memory"), dreaming: {
    enabled: true, provider: "openai-compatible" as const, idleMinutes: 0.001, baseUrl: provider + "/v1", model: "fixture", reviewProjectIds: ["test"],
  } };
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: "这是未启用项目的交付。" };
  } });
  try {
    const response = await service.request("/api/tasks", { projectId: "other", toolId: "one", instruction: "等待入箱" }, "unlisted-project-delivery");
    assert.equal(response.status, 201);
    await readState(service, (await response.json()).taskId, 0, "succeeded");
    const read = async () => (await (await service.request("/api/memory/inbox")).json()).items[0];
    const deadline = Date.now() + 4_000;
    let proposal = await read();
    while ((!proposal?.review || proposal.review.status === "pending") && Date.now() < deadline) {
      await delay(15);
      proposal = await read();
    }
    assert.equal(proposal?.review?.recommendation, "check");
    assert.equal(reviewed, false);
  } finally { await service.close(); }
});

test("记忆正文搜索返回轻量清单，既有大文件按需可读", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root, readOnly: true };
  const file = "system/USER.md";
  const content = "# 写作公约\n\n" + "样本内容 ".repeat(25_000) + "\n最后一句独立标记。";
  assert.ok(Buffer.byteLength(content) > 256 * 1024);
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, file), content);
  const service = await launch(config);
  try {
    const result = await (await service.request("/api/memory/items?q=" + encodeURIComponent("最后一句独立标记"))).json();
    assert.deepEqual(result.items.map((item: { path: string }) => item.path), [file]);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 5_000);
    const response = await service.request("/api/memory/file?path=" + encodeURIComponent(file));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: file, content, etag: result.items[0].etag });
  } finally { await service.close(); }
});

test("ACP 审稿与交接均覆盖本轮授权的额外 Git 仓", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const [cwd, shared] = [join(root, "main"), join(root, "shared")];
  const git = promisify(execFile);
  async function initRepo(directory: string, text: string) {
    await mkdir(directory);
    await writeFile(join(directory, "example.txt"), text);
    await git("git", ["init", "-q"], { cwd: directory });
    await git("git", ["add", "example.txt"], { cwd: directory });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd: directory });
  }
  for (const directory of [cwd, shared]) await initRepo(directory, "基线\n");
  config.projects = [];
  const handshakeGate = join(root, "review-handshake-gate");
  const handshakeReady = join(root, "review-handshake-ready");
  const agent = String.raw`
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createInterface } from "node:readline";
    import { setTimeout as wait } from "node:timers/promises";
    const [mode, gate, ready] = process.argv.slice(1);
    let directories;
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") {
        if (mode === "review" && existsSync(gate)) {
          writeFileSync(ready, "waiting");
          while (existsSync(gate)) await wait(10);
        }
        reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "fixture" },
          agentCapabilities: { sessionCapabilities: mode === "legacy-review" ? {} : { additionalDirectories: {} } } });
      }
      if (method === "session/new") {
        directories = params.additionalDirectories;
        reply({ sessionId: "fixture" });
      }
      if (method === "session/prompt") {
        const update = update => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
        if (mode === "deliver") {
          const path = join(directories[0], "example.txt");
          writeFileSync(path, "额外仓的交付修改\n");
          update({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", status: "completed",
            content: [{ type: "diff", path, oldText: "基线\n", newText: "额外仓的交付修改\n" }] });
        } else if (mode === "review") {
          writeFileSync(join(directories[0], "example.txt"), "额外仓的审稿写入\n");
        } else if (directories?.length) {
          throw new Error("旧 Agent 收到了额外目录");
        }
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: mode === "deliver" ? "已交付" : "## 结论\n**PASS**" } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [["codex", "deliver"], ["reviewer", "review"], ["legacy", "legacy-review"]].map(([id, mode]) => ({
    id, name: id, command: process.execPath, args: ["--input-type=module", "-e", agent, mode, handshakeGate, handshakeReady],
  }));
  const service = await launch(config);
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const origin = { origin: service.host };
    const registered = await service.request(projectRegistrations, { cwd, additionalDirectories: [shared] }, "register-review", origin);
    assert.equal(registered.status, 201);
    const { projectId } = await registered.json();
    const created = await service.request("/api/tasks", {
      projectId, toolId: "codex", instruction: "修改额外仓", collectDiffs: true,
    }, "multi-review", binding);
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const detailPath = `/api/tasks/${taskId}`;
    const delivered = await readState(service, taskId, 0, "succeeded");
    const file = delivered.deliveryEvidence.files[0];
    assert.match(file, /^@workspace\/shared-[a-f0-9]{12}\/example\.txt$/u);
    const handoff = await (await service.request(`${detailPath}/results/${delivered.result.resultId}/material-candidates`)).json();
    assert.deepEqual(handoff.candidates.map(candidate => candidate.path), [file]);
    const requestedReview = await service.request(`${detailPath}/assignments/${assignmentId}/review`,
      { toolId: "reviewer" }, "manual-review", binding);
    assert.equal(requestedReview.status, 201);
    const reviewed = await readState(service, taskId, 1, "succeeded");
    assert.equal(reviewed.review.worktreeMutated, true);
    assert.deepEqual(reviewed.review.mutatedFiles, [file]);
    const reviewContext = (id: string) => service.request(`${detailPath}/assignments/${id}/context`).then(response => response.json());
    const snapshot = await reviewContext(reviewed.assignmentId);
    assert.match(snapshot.compiledPrompt, /额外仓的交付修改/u);
    assert.equal(snapshot.compiledPrompt.includes(shared), false);
    const legacy = await service.request(`${detailPath}/assignments/${assignmentId}/review`, { toolId: "legacy" }, "old-review", binding);
    assert.equal(legacy.status, 201);
    const legacyReview = await readState(service, taskId, 2, "succeeded");
    const legacySnapshot = await reviewContext(legacyReview.assignmentId);
    assert.equal(legacySnapshot.compiledPrompt.includes(file), false);
    assert.doesNotMatch(legacySnapshot.compiledPrompt, /额外仓的交付修改|额外仓的审稿写入/u);
    await writeFile(handshakeGate, "hold");
    const queued = await service.request(`${detailPath}/assignments/${assignmentId}/review`, { toolId: "reviewer" }, "rebound-review", binding);
    assert.equal(queued.status, 201);
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await stat(handshakeReady).catch(() => undefined)) break;
      await delay(20);
    }
    assert.ok(await stat(handshakeReady));
    const updatePath = `${projectRegistrations}/${projectId}`;
    assert.equal((await service.request(updatePath, { additionalDirectories: [] }, "remove-old-shared", origin)).status, 200);
    await rename(shared, join(root, "old-shared"));
    await initRepo(shared, "新目录\n");
    await writeFile(join(shared, "new-workspace-only.txt"), "新仓文件\n");
    assert.equal((await service.request(updatePath, { additionalDirectories: [shared] }, "bind-new-shared", origin)).status, 200);
    await rm(handshakeGate);
    const refused = await readState(service, taskId, 3, "failed");
    assert.match(refused.error, /审稿的工作目录已变化/u);
    assert.equal(refused.review.worktreeMutated, false);
    assert.deepEqual(refused.review.mutatedFiles ?? [], []);
    assert.equal(await readFile(join(shared, "example.txt"), "utf8"), "新目录\n");
  } finally {
    await rm(handshakeGate, { force: true });
    await service.close();
  }
});
