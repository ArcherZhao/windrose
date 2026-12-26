import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { type ServiceConfig } from "./main.ts";
import { Store } from "./store.ts";
import { UnconfirmedExitError } from "../tools/adapter.ts";
import { eventSnapshot, fixture, gatewayFixture, gatewayJson, launch, liveText, readState, readWorkspaceBinding, relayWorkspace, requests, setRecoveredExecutionFixture, tools } from "./main.test-fixture.ts";

function forkFixture(config: ServiceConfig, behavior = "accept") {
  const trace = join(dirname(config.databasePath), "fork-trace");
  const release = join(dirname(config.databasePath), "fork-release");
  const branchLock = join(dirname(config.databasePath), "fork-branch-lock");
  const initializations = join(dirname(config.databasePath), "fork-initializations");
  const alias = join(dirname(config.databasePath), "fork-project-alias");
  const script = `
    import { createInterface } from "node:readline";
    import { appendFileSync, existsSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { setTimeout as delay } from "node:timers/promises";
    const [trace, database, release, behavior, branchLock, initializations, alias] = process.argv.slice(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", id, result: value }));
      if (method === "initialize") {
        appendFileSync(initializations, "initialize\\n");
        send({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, ...(behavior === "unsupported" ? {} : { fork: {} }) } },
        });
      }
      if (method === "session/new") send({ sessionId: "parent" });
      if (method === "session/list") {
        const sessions = behavior === "alias" && existsSync(branchLock) ? ["branch", "branch-two"] : ["parent", "branch", "branch-two"];
        send({ sessions: sessions.map(sessionId =>
          ({ sessionId, cwd: behavior === "alias" && sessionId === "parent" ? alias : process.cwd() })) });
      }
      if (method === "session/resume") {
        appendFileSync(trace, "resume " + params.sessionId + "\\n");
        if (params.sessionId === "parent" || (params.sessionId === "branch" && existsSync(branchLock))) {
          console.log(JSON.stringify({ jsonrpc: "2.0", id,
            error: { code: -32600, message: "fixture", data: { reason: "thread_active_writer" } },
          }));
        } else send({ sessionId: params.sessionId });
      }
      if (method === "session/fork") {
        const before = new DatabaseSync(database, { readOnly: true });
        const started = before.prepare("SELECT count(*) AS n FROM session_forks WHERE branch_session_id IS NULL").get().n;
        before.close();
        appendFileSync(trace, "fork " + params.sessionId + " durable " + started + "\\n");
        if (behavior === "drop") process.exit(9);
        send({ sessionId: params.sessionId === "branch" ? "branch-two" : "branch" });
      }
      if (method === "session/prompt") {
        const before = new DatabaseSync(database, { readOnly: true });
        const branch = before.prepare("SELECT branch_session_id AS id FROM session_forks WHERE branch_session_id = ?")
          .get(params.sessionId)?.id;
        before.close();
        appendFileSync(trace, "prompt " + params.sessionId + " durable " + branch + "\\n");
        const text = params.prompt[0]?.text ?? "";
        if (text.includes("等待释放")) {
          for (let i = 0; i < 200 && !existsSync(release); i++) await delay(10);
        }
        if (!text.includes("缺答复")) console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "分支答复" } },
        } }));
        send({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0], id: "codex",
    args: ["--input-type=module", "-e", script, trace, config.databasePath, release, behavior, branchLock, initializations, alias] }, tools[1]];
  return { trace, release, branchLock, initializations, alias };
}

async function failedForkSource(service: Awaited<ReturnType<typeof launch>>, key: string) {
  const response = await service.request("/api/tasks", {
    toolId: "codex", projectId: "test", instruction: "原始目标", sessionId: "parent",
  }, key);
  assert.equal(response.status, 201);
  const { taskId, assignmentId } = await response.json();
  return { taskId, assignmentId, failed: await readState(service, taskId, 0, "failed") };
}

test("分叉核对来源与幂等键，先持久化分支再执行，失败后继续原分支", async t => {
  const config = await fixture(t);
  const { trace, release } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId, failed } = await failedForkSource(service, "fork-parent");
    assert.equal(failed.failureStage, "resuming_session");
    assert.equal(failed.resumeConflict, true);
    assert.equal(failed.canFork, true);
    assert.equal(failed.forkTargetSessionId, "parent");
    const path = `/api/tasks/${taskId}/assignments`;
    const forkPath = path + "/fork";
    const command = { toolId: "codex", instruction: "等待释放并模拟缺答复", forkFromAssignmentId: assignmentId };
    assert.equal((await service.request(path, command, "wrong-route")).status, 400);
    assert.equal((await service.request("/api/tasks", { ...command, projectId: "test" }, "new-route")).status, 400);
    assert.equal((await service.request(forkPath, { ...command, sessionId: "parent" }, "two-sources")).status, 400);
    assert.equal((await service.request(forkPath, { ...command, toolId: "two" }, "wrong-tool")).status, 400);
    const other = await failedForkSource(service, "fork-other-task");
    assert.equal((await service.request(forkPath, { ...command, forkFromAssignmentId: other.assignmentId }, "wrong-task")).status, 400);

    const accepted = await service.request(forkPath, command, "accepted-fork");
    assert.equal(accepted.status, 201);
    const pending = await accepted.json();
    await readState(service, taskId, 1, "running");
    assert.deepEqual(await (await service.request(forkPath, command, "accepted-fork")).json(), pending);
    const inFlight = await service.request(forkPath, command, "different-key-while-active");
    assert.equal(inFlight.status, 409);
    assert.equal((await inFlight.json()).errorCode, "FORK_REJECTED");
    const keyConflict = await service.request(forkPath, { ...command, instruction: "另一个命令" }, "accepted-fork");
    assert.equal(keyConflict.status, 409);
    assert.equal((await keyConflict.json()).errorCode, undefined);
    await writeFile(release, "");
    const failedBranch = await readState(service, taskId, 1, "failed");
    assert.equal(failedBranch.forkFromAssignmentId, assignmentId);
    assert.equal(failedBranch.forkStatus, "created");
    assert.equal(failedBranch.canFork, true);
    assert.equal(failedBranch.forkTargetSessionId, "branch");
    assert.equal((await service.request(forkPath, {
      ...command, instruction: "重试分支", forkFromAssignmentId: failedBranch.assignmentId,
    }, "retry-branch")).status, 201);
    const delivered = await readState(service, taskId, 2, "succeeded");
    assert.equal(delivered.sessionId, "branch");
    assert.equal(delivered.result.text, "分支答复");
    assert.equal(delivered.forkFromAssignmentId, assignmentId);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "resume parent", "fork parent durable 1", "prompt branch durable branch",
      "resume branch", "prompt branch durable branch",
    ]);
  } finally {
    await writeFile(release, "");
    await service.close();
  }
});

test("分叉回包丢失时重开服务仍要求先核对，旧失败来源和衍生卡片均不能重复创建", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config, "drop");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  let failed;
  try {
    source = await failedForkSource(service, "unknown-source");
    const path = `/api/tasks/${source.taskId}/assignments/fork`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "建立分支", forkFromAssignmentId: source.assignmentId,
    }, "unknown-fork")).status, 201);
    failed = await readState(service, source.taskId, 1, "failed");
    assert.match(failed.error, /分叉结果未确认/);
    assert.equal(failed.forkStatus, "unknown");
    assert.equal(failed.canFork, undefined);
  } finally {
    await service.close();
  }

  const reopened = await launch(config);
  try {
    const refreshed = await readState(reopened, source!.taskId, 0, "failed");
    assert.equal(refreshed.forkStatus, "unknown");
    assert.equal(refreshed.canFork, undefined);
    const path = `/api/tasks/${source!.taskId}/assignments/fork`;
    for (const forkFromAssignmentId of [source!.assignmentId, failed!.assignmentId]) {
      const retry = await reopened.request(path, { toolId: "codex", instruction: "仍要分叉", forkFromAssignmentId },
        "avoid-repeat-" + forkFromAssignmentId);
      assert.equal(retry.status, 409);
      const result = await retry.json();
      assert.match(result.error, /分叉结果未确认/);
      assert.equal(result.errorCode, "FORK_REJECTED");
    }
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent", "fork parent durable 1"]);
  } finally {
    await reopened.close();
  }
});

test("排队分叉与普通续聊的持久作用域隔离，旧工作机领取后不会恢复父会话", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  let queued;
  try {
    source = await failedForkSource(service, "rollback-original");
    using db = new DatabaseSync(config.databasePath);
    db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
      VALUES (?, ?, 'codex', '占位', 'needs_check', 'parent')
    `).run("rollback-blocker", source.taskId);
    const accepted = await service.request(`/api/tasks/${source.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "待分叉发送", forkFromAssignmentId: source.assignmentId,
    }, "rollback-queued");
    assert.equal(accepted.status, 201);
    queued = await accepted.json();
    await readState(service, source.taskId, 2, "queued");
  } finally {
    await service.close();
  }

  {
    using db = new DatabaseSync(config.databasePath);
    db.prepare("UPDATE assignments SET state = 'interrupted' WHERE id = 'rollback-blocker'").run();
    const readLegacySession = db.prepare(`
      SELECT scope, requested_session_id AS requestedSessionId, resume_from_assignment_id AS resumeFromAssignmentId
      FROM assignment_sessions WHERE assignment_id = ?
    `);
    const currentScope = readLegacySession.get(source!.assignmentId)?.scope;
    assert.equal(typeof currentScope, "string");
    const legacy = new Store(config.databasePath, false);
    try {
      assert.equal(legacy.claim()?.assignmentId, queued!.assignmentId);
      const session = readLegacySession.get(queued!.assignmentId);
      assert.equal(session?.requestedSessionId, "parent");
      // The prior work station validates a stored scope before invoking its ACP adapter.
      const previousScope = undefined;
      const legacyWouldExecute = session && (session.scope === currentScope || session.scope === previousScope);
      assert.equal(legacyWouldExecute, false, "旧工作机若接受该作用域，会向父会话发送普通续聊");
      legacy.fail(queued!.assignmentId, "会话所属的项目目录或工具配置已变更", false);
    } finally {
      legacy.close();
    }
  }
  assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent"]);

  const restored = await launch(config);
  try {
    const refused = await readState(restored, source!.taskId, 2, "failed");
    assert.equal(refused.canFork, true);
    assert.equal((await restored.request(`/api/tasks/${source!.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "回到新版后复制历史", forkFromAssignmentId: queued!.assignmentId,
    }, "rollback-retry")).status, 201);
    assert.equal((await readState(restored, source!.taskId, 3, "succeeded")).sessionId, "branch");
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "fork parent durable 1", "prompt branch durable branch",
    ]);
  } finally {
    await restored.close();
  }
});

test("已交付分支的普通续聊遇锁时，从该分支再复制历史，原根重试仍沿用原分支", async t => {
  const config = await fixture(t);
  const { trace, branchLock } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId } = await failedForkSource(service, "nested-original");
    const path = `/api/tasks/${taskId}/assignments`;
    const fork = (source: string, key: string) => service.request(path + "/fork", {
      toolId: "codex", instruction: "复制当前会话的历史", forkFromAssignmentId: source,
    }, key);
    assert.equal((await fork(assignmentId, "first-fork")).status, 201);
    const branch = await readState(service, taskId, 1, "succeeded");
    assert.equal(branch.sessionId, "branch");
    await writeFile(branchLock, "");
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "普通续聊", resumeFromAssignmentId: branch.assignmentId,
    }, "ordinary-resume")).status, 201);
    const lockedBranch = await readState(service, taskId, 2, "failed");
    assert.equal(lockedBranch.resumeConflict, true);
    assert.equal(lockedBranch.canFork, true);
    assert.equal(lockedBranch.forkStatus, undefined);
    assert.equal((await fork(lockedBranch.assignmentId, "nested-fork")).status, 201);
    const nextBranch = await readState(service, taskId, 3, "succeeded");
    assert.equal(nextBranch.forkFromAssignmentId, lockedBranch.assignmentId);
    assert.equal(nextBranch.sessionId, "branch-two");
    await rm(branchLock);
    assert.equal((await fork(assignmentId, "first-root-retry")).status, 201);
    const reused = await readState(service, taskId, 4, "succeeded");
    assert.equal(reused.forkFromAssignmentId, assignmentId);
    assert.equal(reused.sessionId, "branch");
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "fork parent durable 1", "prompt branch durable branch", "resume branch",
      "fork branch durable 1", "prompt branch-two durable branch-two", "resume branch", "prompt branch durable branch",
    ]);
  } finally {
    await service.close();
  }
});

test("跨站任务详情读取无权从冷缓存启动分叉 ACP 握手", async t => {
  const config = await fixture(t);
  const { initializations } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const accepted = await service.request("/api/tasks", {
      toolId: "codex", projectId: "test", instruction: "建立分叉候选", sessionId: "parent",
    }, "fork-cold-source");
    assert.equal(accepted.status, 201);
    const { taskId } = await accepted.json();
    const path = `/api/tasks/${taskId}`;
    let active = true;
    for (let attempt = 0; attempt < 80 && active; attempt++) {
      active = (await eventSnapshot(service, taskId)).active;
      if (active) await delay(25);
    }
    assert.equal(active, false);
    assert.equal(await readFile(initializations, "utf8"), "initialize\n");
    const crossed = await service.request(path, undefined, undefined, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossed.status, 403);
    assert.equal(await readFile(initializations, "utf8"), "initialize\n");
    const trusted = await service.request(path, undefined, undefined, { "Sec-Fetch-Site": "same-origin" });
    assert.equal(trusted.status, 200);
    assert.equal((await trusted.json()).assignments[0].canFork, true);
    assert.equal(await readFile(initializations, "utf8"), "initialize\ninitialize\n");
  } finally {
    await service.close();
  }
});

test("分叉规范根与所选失败来源分别保留，沿用已交付来源的项目别名验证", async t => {
  const config = await fixture(t);
  const { trace, alias, branchLock } = forkFixture(config, "alias");
  await symlink(dirname(config.databasePath), alias, "dir");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const created = await service.request("/api/tasks", {
      toolId: "codex", projectId: "test", instruction: "先完成第一次派发",
    }, "alias-original");
    assert.equal(created.status, 201);
    const { taskId, assignmentId: deliveredId } = await created.json();
    assert.equal((await readState(service, taskId, 0, "succeeded")).sessionId, "parent");
    const path = `/api/tasks/${taskId}/assignments`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "直接选择父会话", sessionId: "parent",
    }, "alias-unproven")).status, 201);
    const unproven = await readState(service, taskId, 1, "failed");
    assert.match(unproven.error, /会话不在当前项目/);
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "从本任务的成功交付续聊", resumeFromAssignmentId: deliveredId,
    }, "alias-proven")).status, 201);
    const proven = await readState(service, taskId, 2, "failed");
    assert.equal(proven.resumeConflict, true);

    const fork = (sourceId: string, key: string) => service.request(path + "/fork", {
      toolId: "codex", instruction: "从确认过的来源分叉", forkFromAssignmentId: sourceId,
    }, key);
    await writeFile(branchLock, "");
    assert.equal((await fork(proven.assignmentId, "alias-fork")).status, 201);
    const temporarilyFailed = await readState(service, taskId, 3, "failed");
    assert.match(temporarilyFailed.error, /会话不在当前项目/);
    assert.equal(temporarilyFailed.conversationKey, null);
    assert.equal(temporarilyFailed.forkStatus, undefined);
    assert.equal(temporarilyFailed.resumeFromAssignmentId, null, "旧手机不得把分叉派发当成普通父会话续聊");
    assert.equal(temporarilyFailed.forkDeliveredFromAssignmentId, undefined);
    await rm(branchLock);
    assert.equal((await fork(temporarilyFailed.assignmentId, "alias-fork-retry")).status, 201);
    const branch = await readState(service, taskId, 4, "succeeded");
    assert.equal(branch.forkFromAssignmentId, unproven.assignmentId);
    assert.equal(branch.sessionId, "branch");
    assert.equal(branch.conversationKey, JSON.stringify(["codex", "branch"]));
    assert.equal((await readState(service, taskId, 3, "failed")).conversationKey, null);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "prompt parent durable undefined", "resume parent", "fork parent durable 1", "prompt branch durable branch",
    ]);
  } finally {
    await service.close();
  }
});

test("未知分叉与未确认脱组进程同时出现时保留核对 PID", async t => {
  const config = await fixture(t);
  forkFixture(config);
  const pidMessage = "发现工具的脱组子进程 PID 4321，请核对是否已停止";
  const service = await launch(config, { execute: async (_tool, options) => {
    if (!options.fork) throw Object.assign(new Error("恢复失败"), { stage: "resuming_session" });
    options.fork.onRequest();
    throw new UnconfirmedExitError(pidMessage);
  } });
  try {
    const { taskId, assignmentId } = await failedForkSource(service, "fork-needs-check");
    assert.equal((await service.request(`/api/tasks/${taskId}/assignments/fork`, {
      toolId: "codex", instruction: "复制历史", forkFromAssignmentId: assignmentId,
    }, "fork-needs-check-run")).status, 201);
    const stalled = await readState(service, taskId, 1, "needs_check");
    assert.match(stalled.error, /分叉结果未确认/);
    assert.ok(stalled.error.includes(pidMessage));
  } finally {
    await service.close();
  }
});

test("工具启动作用域变更后禁止使用原派发作为分叉来源", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  try {
    source = await failedForkSource(service, "old-scope");
    assert.equal(source.failed.canFork, true);
  } finally {
    await service.close();
  }
  config.tools[0].args = [...config.tools[0].args, "changed-launch"];
  const reopened = await launch(config);
  try {
    assert.equal((await readState(reopened, source!.taskId, 0, "failed")).canFork, undefined);
    assert.equal((await reopened.request(`/api/tasks/${source!.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "尝试沿用旧配置的会话", forkFromAssignmentId: source!.assignmentId,
    }, "changed-launch")).status, 400);
    assert.equal((await readFile(trace, "utf8")).trim(), "resume parent");
  } finally {
    await reopened.close();
  }
});

test("握手未声明分叉时隐藏入口，直接请求也不会发起分叉或执行指令", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config, "unsupported");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId, failed } = await failedForkSource(service, "unsupported-source");
    assert.equal(failed.resumeConflict, true);
    assert.equal(failed.canFork, undefined);
    const path = `/api/tasks/${taskId}/assignments/fork`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "尝试分叉", forkFromAssignmentId: assignmentId,
    }, "unsupported-fork")).status, 201);
    const failedFork = await readState(service, taskId, 1, "failed");
    assert.match(failedFork.error, /未声明支持复制会话历史/);
    assert.equal(failedFork.forkStatus, undefined);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent"]);
  } finally {
    await service.close();
  }
});

test("旧库任务与幂等回执可读取，未记录会话的旧派发不能直接续聊", async t => {
  const config = await fixture(t);
  const execution = { execute: async () => ({ text: "交付" }) };
  const payload = { projectId: "test", toolId: "one", instruction: "旧任务" };
  const firstService = await launch(config, execution);
  let first;
  let followup;
  try {
    first = await (await firstService.request("/api/tasks", payload, "legacy")).json();
    const prior = await readState(firstService, first.taskId, 0, "succeeded");
    const path = `/api/tasks/${first.taskId}/assignments`;
    followup = { toolId: "two", instruction: "旧交接", sourceResultId: prior.result.resultId };
    assert.equal((await firstService.request(path, followup, "legacy-handoff")).status, 201);
    await readState(firstService, first.taskId, 1, "succeeded");
  } finally {
    await firstService.close();
  }
  const db = new DatabaseSync(config.databasePath);
  try {
    db.exec(`DROP TABLE assignment_sessions;
      ALTER TABLE assignments DROP COLUMN client_submitted_at;
      ALTER TABLE assignments DROP COLUMN prompt_sent_at;
      ALTER TABLE assignments DROP COLUMN source_start;
      ALTER TABLE assignments DROP COLUMN source_end;
      ALTER TABLE assignment_options DROP COLUMN timeout_ms;
      ALTER TABLE assignment_options DROP COLUMN session_options;
      DROP TABLE assignment_metrics;
      DROP TABLE tool_preferences;`);
  } finally {
    db.close();
  }
  const service = await launch(config, execution);
  try {
    assert.deepEqual(await (await service.request("/api/tasks", payload, "legacy")).json(), first);
    const prior = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(prior.sessionId, null);
    assert.equal(prior.resumed, false);
    assert.equal(prior.finishedAt, null);
    assert.equal(prior.clientSubmittedAt, null);
    assert.equal(prior.promptSentAt, null);
    assert.equal(prior.telemetry, null);
    assert.equal((await readState(service, first.taskId, 1, "succeeded")).sourceRange, null);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const receipt = await (await service.request("/api/commands/legacy-handoff")).json();
    assert.deepEqual(await (await service.request(path, followup, "legacy-handoff")).json(), receipt);
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "续聊旧派发", resumeFromAssignmentId: first.assignmentId,
    }, "no-session")).status, 400);
  } finally {
    await service.close();
  }
});

test("所有工具执行不限时，确认停止后自动释放会话占用", { timeout: 12_000 }, async t => {
  const config = await fixture(t);
  config.timeoutMs = 900;
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const mode = process.argv[1];
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      const send = payload => console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
      const reply = result => send({ id: request.id, result });
      if (request.method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
      if (request.method === "session/new" && mode !== "setup") reply({ sessionId: "session" });
      if (request.method === "session/list") reply({ sessions: [{ sessionId: "session", cwd: request.params.cwd }] });
      if (request.method === "session/load") reply({});
      if (request.method !== "session/prompt") continue;
      if (request.params.prompt[0].text === "保持执行" || mode === "shutdown") continue;
      await delay(1200);
      send({ method: "session/update", params: { sessionId: "session", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "执行完成" },
      } } });
      reply({ stopReason: "end_turn" });
    }
  `;
  config.tools = ["run", "setup", "shutdown"].map(id => ({
    id, name: id, command: process.execPath, args: ["--input-type=module", "-e", fakeTool, id],
  }));
  const service = await launch(config);
  let closed = false;
  try {
    const start = async (toolId: string, key = toolId, instruction = "验证派发", sessionId?: string) => {
      const response = await service.request("/api/tasks", { projectId: "test", toolId, instruction, sessionId }, key);
      assert.equal(response.status, 201);
      return response.json();
    };
    const current = await start("run", "hold", "保持执行");
    const active = await readState(service, current.taskId, 0, "running");
    const next = await start("run", "finish", "验证派发", "session");
    await readState(service, next.taskId, 0, "queued");
    await delay(config.timeoutMs + 100);
    assert.equal((await readState(service, current.taskId, 0, "running")).pid, active.pid);

    const stop = (assignmentId: string, key: string) =>
      service.request(`/api/assignments/${assignmentId}/stop`, {}, key);
    assert.equal((await (await service.request("/api/bootstrap")).json()).assignmentStopping, true);
    assert.equal((await stop("unknown", "unknown-stop")).status, 404);
    assert.equal((await stop(next.assignmentId, "queued-stop")).status, 409);
    const stopped = await stop(current.assignmentId, "current-stop");
    assert.equal(stopped.status, 202);
    assert.deepEqual(await stopped.json(), current);
    const check = await readState(service, current.taskId, 0, "interrupted");
    assert.match(check.error, /已手动停止执行/);
    assert.match(check.error, /本轮结果未知/);
    assert.equal(check.cancelledAt, null);
    assert.throws(() => process.kill(-active.pid, 0), { code: "ESRCH" });
    assert.equal((await stop(current.assignmentId, "current-stop")).status, 202);
    assert.equal((await readState(service, next.taskId, 0, "succeeded")).result.text, "执行完成");
    assert.equal((await stop(current.assignmentId, "late-stop")).status, 200);

    const starting = await start("setup");
    await readState(service, starting.taskId, 0, "starting");
    assert.equal((await stop(starting.assignmentId, "setup-stop")).status, 202);
    const interrupted = await readState(service, starting.taskId, 0, "interrupted");
    assert.equal(interrupted.error, "已手动停止执行");
    assert.equal(interrupted.cancelledAt, null);
    assert.equal(interrupted.result, null);

    const startupTimeout = await start("setup", "setup-timeout");
    const timeout = await readState(service, startupTimeout.taskId, 0, "failed");
    assert.equal(timeout.error, "工具创建会话超时");
    assert.equal(timeout.failureStage, "creating_session");

    const shutdown = await start("shutdown");
    const atShutdown = await readState(service, shutdown.taskId, 0, "running");
    await service.close();
    closed = true;
    assert.throws(() => process.kill(-atShutdown.pid, 0), { code: "ESRCH" });
    using database = new DatabaseSync(config.databasePath, { readOnly: true });
    const persisted = database.prepare("SELECT state, error FROM assignments WHERE id = ?").get(shutdown.assignmentId);
    assert.equal(persisted?.state, "failed");
    assert.match(String(persisted?.error), /工作机关闭时已停止执行/);
  } finally {
    if (!closed) await service.close();
  }
});

for (const { remoteStop, strippedToken } of [
  { remoteStop: true, strippedToken: false },
  { remoteStop: false, strippedToken: false },
  { remoteStop: true, strippedToken: true },
]) test(`服务崩溃后${remoteStop ? "远程停止旧执行" : "自动发现旧执行退出"}并释放原会话${strippedToken ? "（工具清除执行标记）" : ""}`, { timeout: 15_000 }, async t => {
  const config = await fixture(t);
  const callsPath = join(dirname(config.databasePath), "tool-calls");
  const fakeTool = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      if (request.method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
      if (request.method === "session/new") reply({ sessionId: "test-session" });
      if (request.method === "session/list") reply({
        sessions: ["test-session", "independent-session"].map(sessionId => ({ sessionId, cwd: request.params.cwd })),
      });
      if (request.method === "session/load") reply({});
      if (request.method === "session/prompt") {
        const instruction = request.params.prompt[0].text;
        const hold = instruction === "等待核对";
        if (hold) setInterval(() => {}, 1000);
        appendFileSync(process.argv[1], JSON.stringify({ pid: process.pid, instruction }) + "\n");
        console.log(JSON.stringify({
          jsonrpc: "2.0", method: "session/update", params: {
            sessionId: request.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: hold ? "重启前预览" : "排队任务完成" } },
          },
        }));
        if (hold) continue;
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const toolArgs = ["--input-type=module", "-e", fakeTool, callsPath];
  config.tools = [{ id: "run", name: "run", command: strippedToken ? "/usr/bin/env" : process.execPath,
    args: strippedToken ? ["-i", process.execPath, ...toolArgs] : toolArgs }];
  config.timeoutMs = 12_000;
  const serviceProgram = `
    import { createApp } from ${JSON.stringify(new URL("./main.ts", import.meta.url).href)};
    const app = createApp(JSON.parse(process.argv[1]));
    console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
  `;
  const children: ReturnType<typeof spawn>[] = [];
  let holdStopped = false;
  const calls = async () => {
    const log = await readFile(callsPath, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return log.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; instruction: string });
  };
  const start = async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", serviceProgram, JSON.stringify(config)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    const output = createInterface({ input: child.stdout });
    const exited = once(child, "exit");
    const [host] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(3000) }),
      exited.then(([code, signal]) => { throw new Error(`测试服务提前退出 (${code ?? signal})`); }),
    ]);
    assert.match(host, /^http:\/\/127\.0\.0\.1:\d+$/);
    return { child, exited, host, request: requests(host) };
  };

  try {
    const firstService = await start();
    const payload = { projectId: "test", toolId: "run", instruction: "等待核对" };
    const first = await (await firstService.request("/api/tasks", payload, "first")).json();
    const active = await readState(firstService, first.taskId, 0, "running");
    assert.ok(active.pid > 0);
    for (let attempt = 0; attempt < 80 && (await calls()).length === 0; attempt++) await delay(25);
    assert.deepEqual(await calls(), [{ pid: active.pid, instruction: "等待核对" }]);
    let preview;
    for (let attempt = 0; attempt < 80; attempt++) {
      preview = liveText((await eventSnapshot(firstService, first.taskId)).liveAssignments[0]);
      if (preview) break;
      await delay(25);
    }
    assert.equal(preview, "重启前预览");
    const next = await (await firstService.request("/api/tasks", {
      ...payload, sessionId: "test-session", instruction: "排队",
    }, "next")).json();
    await readState(firstService, next.taskId, 0, "queued");

    firstService.child.kill("SIGKILL");
    assert.deepEqual(await firstService.exited, [null, "SIGKILL"]);
    const service = await start();
    const recovered = await readState(service, first.taskId, 0, "needs_check");
    assert.equal(recovered.executionCheckpoint.stage, "running");
    assert.equal(recovered.executionCheckpoint.promptAttempted, true);
    assert.equal(recovered.executionCheckpoint.stopReason, null);
    assert.equal(recovered.executionCheckpoint.pid, active.pid);
    assert.deepEqual((await eventSnapshot(service, first.taskId)).liveAssignments, []);
    await readState(service, next.taskId, 0, "queued");
    const { queue, workstationUuid } = await (await service.request("/api/bootstrap")).json();
    assert.equal(queue.head[0].blockerAssignmentId, first.assignmentId);
    assert.equal(queue.head[0].blockerTaskId, first.taskId);
    const confirmed = await service.request(`/api/assignments/${first.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "测试确认" }, "still-running", { "x-windrose-expected-workstation": workstationUuid });
    assert.equal(confirmed.status, 409);
    assert.match((await confirmed.json()).error, /仍有可确认的存活进程/);
    assert.deepEqual(await (await service.request("/api/tasks", payload, "first")).json(), first);
    const independent = await (await service.request("/api/tasks", {
      ...payload, sessionId: "independent-session", instruction: "并行",
    }, "independent")).json();
    await readState(service, independent.taskId, 0, "succeeded");
    await readState(service, next.taskId, 0, "queued");
    assert.deepEqual((await calls()).map(call => call.instruction), ["等待核对", "并行"]);

    if (remoteStop) {
      const stopPath = `/api/assignments/${first.assignmentId}/stop`;
      const relayPath = `/w/pc${stopPath}`;
      const gateway = await gatewayFixture(t, async (request, response) => {
        assert.equal(request.method, "POST");
        assert.equal(request.url, relayPath);
        assert.match(request.headers.authorization ?? "", /^Basic /);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const result = await service.request(stopPath, body, String(request.headers["idempotency-key"]));
        gatewayJson(response, result.status, await result.json());
      });
      const relay = await launch((await relayWorkspace(t, gateway)).config);
      t.after(() => relay.close());
      const { headers } = await readWorkspaceBinding(relay.host);
      for (let i = 0; i < 2; i++) {
        const stopped = await relay.request(relayPath, {}, "stop-recovered", { ...headers, origin: relay.host });
        assert.equal(stopped.status, 202);
        assert.deepEqual(await stopped.json(), first);
      }
    } else {
      process.kill(-active.pid, "SIGTERM");
      await delay(2100);
    }
    const settled = await readState(service, first.taskId, 0, remoteStop ? "interrupted" : "failed", 400);
    assert.match(settled.error, /旧执行已停止，本轮结果未知/);
    assert.throws(() => process.kill(-active.pid, 0), { code: "ESRCH" });
    holdStopped = true;
    assert.equal((await readState(service, next.taskId, 0, "succeeded")).result.text, "排队任务完成");
    assert.deepEqual((await calls()).map(call => call.instruction), ["等待核对", "并行", "排队"]);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    if (!holdStopped) {
      for (const call of await calls()) {
        if (call.instruction !== "等待核对") continue;
        try { process.kill(-call.pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  }
});

test("远程停止旧执行时，原 PID 上的无标记进程保持运行且原会话继续占用", async t => {
  const config = await fixture(t);
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(other, "spawn");
  t.after(async () => {
    if (other.exitCode === null && other.signalCode === null) {
      const exited = once(other, "exit");
      other.kill();
      await exited;
    }
  });
  const service = await launch(config, { execute: async () => { throw new UnconfirmedExitError("旧执行未知"); } });
  t.after(() => service.close());
  const payload = { projectId: "test", toolId: "one", instruction: "旧执行", sessionId: "same" };
  const old = await (await service.request("/api/tasks", payload, "old")).json();
  await readState(service, old.taskId, 0, "needs_check");
  using db = new DatabaseSync(config.databasePath);
  setRecoveredExecutionFixture(db, old.assignmentId);
  db.prepare("UPDATE assignments SET pid = ? WHERE id = ?").run(other.pid!, old.assignmentId);
  const next = await (await service.request("/api/tasks", { ...payload, instruction: "等待" }, "next")).json();
  await readState(service, next.taskId, 0, "queued");
  assert.equal((await service.request(`/api/assignments/${old.assignmentId}/stop`, {}, "stop-other")).status, 202);
  let pending = await readState(service, old.taskId, 0, "needs_check");
  for (let attempt = 0; attempt < 80 && !pending.error.includes("无法验证旧进程归属"); attempt++) {
    await delay(25);
    pending = await readState(service, old.taskId, 0, "needs_check");
  }
  assert.match(pending.error, /无法验证旧进程归属/);
  assert.doesNotThrow(() => process.kill(other.pid!, 0));
  await readState(service, next.taskId, 0, "queued");
});
