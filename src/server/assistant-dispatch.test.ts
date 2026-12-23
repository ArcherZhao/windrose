import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync } from "node:fs";
import { runTool } from "../tools/adapter.ts";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp, type ServiceConfig } from "./main.ts";

const projectId = "@windrose-assistant";
const oldProjectId = "windrose-assistant";
const input = { kind: "assistant", projectId, toolId: "one", instruction: "创建行程" };

async function fixture(t: TestContext, { resumeGate, execute, legacy = false }: {
  resumeGate?: Promise<void>; execute?: typeof runTool; legacy?: boolean;
} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-")));
  const cwd = join(root, "assistant");
  const ordinary = join(root, "ordinary");
  await mkdir(ordinary);
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: legacy ? [{ id: oldProjectId, name: "旧项目", cwd: ordinary }] : [],
    memory: { enabled: legacy, root: join(root, "memory") },
    tools: ["one", "two"].map(id => ({ id, name: id, command: process.execPath, args: [] })),
  };
  const calls: { cwd: string; sessionId: string; toolId?: string; timeoutMs: number }[] = [];
  const start = () => createApp(config, {
    assistantCwd: cwd,
    execute: execute ?? (async (_tool, options) => {
      const sessionId = options.resume?.sessionId ?? randomUUID();
      calls.push({ cwd: options.cwd, toolId: options.toolId, sessionId, timeoutMs: options.timeoutMs });
      options.workspace.bindSession(options.cwd, []);
      options.onReady?.();
      options.onPromptAttempt?.(options.cwd, sessionId);
      if (options.resume && resumeGate) await resumeGate;
      const path = join(options.cwd, "trip.md");
      if (options.toolId === "two") {
        const content = await readFile(path, "utf8");
        await writeFile(path, content + " 预算");
      } else if (!options.resume) await writeFile(path, "行程");
      return { text: "完成", sessionId };
    }),
  });
  let app = start();
  let host = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  async function restart(projects = config.projects) {
    await app.close();
    config.projects = projects;
    app = start();
    host = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  async function request(path: string, body?: object, status = body ? 201 : 200, key = randomUUID()) {
    const res = await fetch(host + path, body ? {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
      body: JSON.stringify(body),
    } : {});
    const data = await res.json();
    assert.equal(res.status, status, path + " " + JSON.stringify(data));
    return data;
  }
  async function wait(taskId: string, index = 0, state = "succeeded") {
    for (let i = 0; i < 200; i++) {
      const { assignments } = await request("/api/tasks/" + taskId);
      const item = assignments[index];
      if (item?.state === state) return item;
      assert.notEqual(item?.state, "failed", item?.error);
      await delay(20);
    }
    assert.fail("派发未完成");
  }
  return { request, wait, calls, cwd, ordinary, restart };
}

test("零项目可派发，助理同目录独立会话，重启后按原任务续聊，跨工具共享文件", async t => {
  const { request, wait, calls, cwd, restart } = await fixture(t);
  const boot = await request("/api/bootstrap");
  assert.equal(boot.assistant.id, projectId);
  assert.equal(boot.assistant.kind, "assistant");
  assert.equal(boot.assistant.directoryUnavailable, undefined);
  assert.deepEqual(boot.projects, []);
  assert.deepEqual((await request("/api/project-management")).projects, []);
  const key = randomUUID();
  const first = await request("/api/tasks", input, 201, key);
  await wait(first.taskId);
  const second = await request("/api/tasks", input);
  await wait(second.taskId);
  assert.notEqual(calls[0].sessionId, calls[1].sessionId);
  assert.equal((await request("/api/overview")).projects[0].kind, "assistant");
  await restart();
  assert.deepEqual(await request("/api/tasks", input, 201, key), first);
  const path = "/api/tasks/" + first.taskId;
  const continued = { toolId: "one", instruction: "继续", resumeFromAssignmentId: first.assignmentId };
  await request("/api/tasks/" + second.taskId + "/assignments", continued, 400);
  await request(path + "/assignments", continued);
  await wait(first.taskId, 1);
  assert.equal(calls[2].sessionId, calls[0].sessionId);
  const third = await request("/api/tasks", { ...input, toolId: "two", instruction: "编辑行程" });
  await wait(third.taskId);
  assert.deepEqual(calls.map(item => item.cwd), [cwd, cwd, cwd, cwd]);
  for (const action of ["archive", "unarchive", "archive", "delete"]) {
    await request(path + "/lifecycle", { action }, 200);
  }
  assert.equal(await readFile(join(cwd, "trip.md"), "utf8"), "行程 预算");
});

test("助理拒绝外部会话选择、跟看、模型探测和直接续接", async t => {
  const { request, wait, calls } = await fixture(t);
  const external = { ...input, sessionId: "external" };
  const query = new URLSearchParams(external);
  for (const path of ["/api/sessions", "/api/sessions/preview", "/api/tool-options"]) {
    await request(path + "?" + query, undefined, 400);
  }
  await request("/api/sessions/read", external, 400);
  await request("/api/tasks", external, 400);
  const { taskId } = await request("/api/tasks", input);
  await wait(taskId);
  await request("/api/tasks/" + taskId + "/assignments",
    { toolId: input.toolId, instruction: "继续", sessionId: calls[0].sessionId }, 400);
  assert.equal(calls.length, 1);
});

test("目录被同路径替换后重启，助理历史可读且禁止执行", async t => {
  const { request, wait, calls, cwd, restart } = await fixture(t);
  const { taskId } = await request("/api/tasks", input);
  await wait(taskId);
  await rename(cwd, cwd + "-original");
  await mkdir(cwd);
  await restart();
  assert.equal((await request("/api/bootstrap")).assistant.directoryUnavailable, true);
  await wait(taskId);
  await request("/api/tasks", input, 400);
  assert.equal(calls.length, 1);
});

test("同一助理会话串行，排队期间目录被替换时阻止下一轮执行", async t => {
  const gate = Promise.withResolvers<void>();
  const { request, wait, calls, cwd } = await fixture(t, { resumeGate: gate.promise });
  const { taskId, assignmentId } = await request("/api/tasks", input);
  const path = "/api/tasks/" + taskId + "/assignments";
  await wait(taskId);
  try {
    const resume = { toolId: input.toolId, instruction: "继续", resumeFromAssignmentId: assignmentId };
    await request(path, resume);
    await wait(taskId, 1, "running");
    await request(path, resume);
    await wait(taskId, 2, "queued");
    await rename(cwd, cwd + "-original");
    await mkdir(cwd);
  } finally {
    gate.resolve();
  }
  const rejected = await wait(taskId, 2, "failed");
  assert.match(rejected.error, /目录/);
  assert.equal(calls.length, 2);
});

test("记忆关闭时会话就绪后替换助理目录，适配器在发送记账前拒绝正文", async t => {
  const agent = `
    import { createInterface } from "node:readline";
    import { writeFileSync } from "node:fs";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (method === "session/prompt") writeFileSync(process.argv[1], "sent");
      const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} }
        : method === "session/new" ? { sessionId: "trip" } : { stopReason: "end_turn" };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
  `;
  let ready = false;
  let attempted = false;
  const { request, wait, cwd } = await fixture(t, {
    execute: (tool, options) => runTool({ ...tool, acpVersion: 1,
      args: ["--input-type=module", "-e", agent, join(options.cwd, "trip.md")] }, {
      ...options,
      onReady() {
        options.onReady?.();
        renameSync(options.cwd, options.cwd + "-original");
        mkdirSync(options.cwd);
        ready = true;
      },
      onPromptAttempt(...args) {
        attempted = true;
        options.onPromptAttempt?.(...args);
      },
    }),
  });
  const { taskId } = await request("/api/tasks", input);
  assert.match((await wait(taskId, 0, "failed")).error, /目录/);
  assert.equal(ready, true);
  assert.equal(attempted, false);
  await assert.rejects(readFile(join(cwd, "trip.md")), { code: "ENOENT" });
});

test("旧普通项目配置移除后，旧页面首发、预览及跨机交接均不能改投助理", async t => {
  const { request, wait, restart, cwd, calls } = await fixture(t, { legacy: true });
  const old = await request("/api/bootstrap");
  assert.equal(old.assistant.id, projectId);
  assert.equal(old.projects[0].id, oldProjectId);
  assert.equal(old.assistantConflict, undefined);
  const path = "/api/workstations/" + old.workstationUuid + "/api/tasks";
  const original = { projectId: oldProjectId, toolId: input.toolId, instruction: input.instruction };
  const material = { kind: "external", source: {
    workstationUuid: randomUUID(), projectId: "source", taskId: randomUUID(),
    assignmentId: randomUUID(), resultId: randomUUID(), label: "来源机",
  }, quote: { text: "行程" } };
  assert.equal((await request(path, { ...original, kind: "assistant" }, 400)).errorCode, "DISPATCH_REJECTED");
  assert.equal((await request(path, { ...input, kind: "project" }, 400)).errorCode, "DISPATCH_REJECTED");
  await restart([]);
  const current = await request("/api/bootstrap");
  assert.equal(current.workstationUuid, old.workstationUuid);
  assert.equal(current.assistant.id, projectId);
  for (const stale of [original, { ...original, kind: "project" }, { ...original, kind: null },
    { ...original, kind: "unknown" }, { ...original, material }]) {
    assert.equal((await request(path, stale, 400)).errorCode, "DISPATCH_REJECTED");
  }
  const staleContext = { ...original, context: {} };
  assert.equal((await request(path + "/context", staleContext, 400)).errorCode, "DISPATCH_REJECTED");
  const target = "/api/tasks/context";
  await request("/api/context/preview", { target, input: staleContext }, 400);
  assert.deepEqual((await request("/api/bootstrap")).tasks, []);
  await assert.rejects(stat(cwd), { code: "ENOENT" });
  const handoff = { ...input, material };
  const key = randomUUID();
  const accepted = await request(path, handoff, 201, key);
  await wait(accepted.taskId);
  assert.deepEqual(await request(path, handoff, 201, key), accepted);
  await request(path, { ...original, material }, 409, key);
  assert.deepEqual(calls.map(call => call.cwd), [cwd]);
});

test("允许历史普通项目 ID 与新助理 ID 同时派发并隔离工具默认设置", async t => {
  const { request, wait, calls, cwd, ordinary, restart } = await fixture(t, { legacy: true });
  const preferencePath = "/api/tools/one/preferences";
  await request(preferencePath, { projectId: oldProjectId, modelId: "ordinary", timeoutMs: 123 }, 200);
  await request(preferencePath, { projectId, kind: "assistant", modelId: "personal", timeoutMs: 321 }, 200);
  for (const [target, modelId] of [[oldProjectId, "ordinary"], [projectId, "personal"]]) {
    const defaults = await request(`/api/composer-defaults?projectId=${encodeURIComponent(target)}&toolId=one`);
    assert.equal(defaults.settings.modelId, modelId);
  }
  const old = await request("/api/tasks", { ...input, projectId: oldProjectId, kind: "project" });
  await wait(old.taskId);
  const personal = await request("/api/tasks", input);
  await wait(personal.taskId);
  assert.deepEqual(calls.map(call => [call.cwd, call.timeoutMs]), [[ordinary, 123], [cwd, 321]]);
  await restart([]);
  await request(`/api/composer-defaults?projectId=${encodeURIComponent(oldProjectId)}&toolId=one`, undefined, 400);
  assert.equal((await request(`/api/composer-defaults?projectId=${encodeURIComponent(projectId)}&toolId=one`)).settings.modelId, "personal");
});

test("旧普通项目移除后优先重放原回执，助理目标不得复用同一幂等键", async t => {
  const { request, wait, restart, calls } = await fixture(t, { legacy: true });
  const original = { projectId: oldProjectId, toolId: input.toolId, instruction: input.instruction };
  const key = randomUUID();
  const accepted = await request("/api/tasks", original, 201, key);
  await wait(accepted.taskId);
  await restart([]);
  assert.deepEqual(await request("/api/tasks", original, 201, key), accepted);
  assert.deepEqual(await request("/api/tasks", { ...original, kind: "project" }, 201, key), accepted);
  await request("/api/tasks", input, 409, key);
  assert.equal(calls.length, 1);
});

test("旧普通项目的工具默认设置不得写入新助理 ID，助理偏好可重放且影响派发", async t => {
  const { request, wait, restart, calls, cwd } = await fixture(t, { legacy: true });
  const old = await request("/api/bootstrap");
  const path = "/api/tools/one/preferences";
  const stale = { projectId: oldProjectId, timeoutMs: 123 };
  assert.equal((await request(path, { ...stale, kind: "assistant" }, 400)).errorCode, "DISPATCH_REJECTED");
  await restart([]);
  const current = await request("/api/bootstrap");
  assert.equal(current.workstationUuid, old.workstationUuid);
  assert.equal(current.assistant.id, projectId);
  for (const target of [stale, { ...stale, kind: "project" }, { ...stale, kind: null }, { ...stale, kind: "unknown" }]) {
    const key = randomUUID();
    await request(path, target, 400, key);
    assert.equal((await request("/api/commands/" + key, undefined, 404)).errorCode, "COMMAND_RECEIPT_MISSING");
  }
  await assert.rejects(stat(cwd), { code: "ENOENT" });
  const first = await request("/api/tasks", input);
  await wait(first.taskId);
  assert.equal(calls[0].timeoutMs, 5000);
  const selected = { modelId: "model", reasoningEffort: "high", timeoutMs: 3000 };
  const chosen = { projectId, kind: "assistant", ...selected };
  const key = randomUUID();
  const accepted = await request(path, chosen, 200, key);
  assert.deepEqual(accepted.preferences, selected);
  await restart([]);
  assert.deepEqual(await request(path, chosen, 200, key), accepted);
  assert.deepEqual(await request("/api/commands/" + key), accepted);
  await request(path, { projectId, ...selected }, 409, key);
  assert.deepEqual(await request(`/api/composer-defaults?projectId=${projectId}&toolId=one`), {
    settings: { modelId: selected.modelId, reasoningEffort: selected.reasoningEffort }, source: "project",
  });
  const second = await request("/api/tasks", input);
  await wait(second.taskId);
  assert.equal(calls[1].timeoutMs, selected.timeoutMs);
});

test("普通项目工具偏好省略类型与显式 project 共享旧回执摘要", async t => {
  const { request } = await fixture(t, { legacy: true });
  const path = "/api/tools/one/preferences";
  const original = { projectId: oldProjectId, timeoutMs: 123 };
  const key = randomUUID();
  const accepted = await request(path, original, 200, key);
  assert.deepEqual(accepted, { preferences: { timeoutMs: 123 } });
  assert.deepEqual(await request(path, { ...original, kind: "project" }, 200, key), accepted);
  await request(path, { ...original, kind: "assistant" }, 409, key);
});

test("固定目录链接换向后普通项目可派发且能重启，恢复原目录后助理继续旧会话", async t => {
  const { request, wait, restart, calls, cwd, ordinary } = await fixture(t);
  const config = [{ id: "normal", name: "普通项目", cwd: ordinary }];
  await restart(config);
  const key = randomUUID();
  const first = await request("/api/tasks", input, 201, key);
  await wait(first.taskId);
  await rename(cwd, cwd + "-original");
  await symlink(ordinary, cwd, "junction");
  for (const reboot of [false, true]) {
    if (reboot) await restart();
    assert.equal((await request("/api/bootstrap")).assistant.directoryUnavailable, true);
    assert.deepEqual(await request("/api/tasks", input, 201, key), first);
    await request("/api/tasks", input, 400);
    const normal = await request("/api/tasks", { projectId: "normal", toolId: input.toolId, instruction: "普通工作" });
    await wait(normal.taskId);
    assert.equal(calls.at(-1)?.cwd, ordinary);
  }
  assert.equal(calls.length, 3);
  await unlink(cwd);
  await rename(cwd + "-original", cwd);
  await request("/api/tasks/" + first.taskId + "/assignments",
    { toolId: input.toolId, instruction: "继续", resumeFromAssignmentId: first.assignmentId });
  await wait(first.taskId, 1);
  assert.deepEqual(calls.at(-1), calls[0]);
});
