import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assistantProjectId } from "../assistant-id.ts";
import { runTool } from "../tools/adapter.ts";
import { createApp, type ServiceConfig } from "./main.ts";

// Only the ACP peer is simulated. The service uses its actual tool adapter,
// including directory resolution, the session request and prompt callbacks.
const agent = String.raw`
  import { appendFileSync, existsSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
  import { createInterface } from "node:readline";
  const [wire, armed, phase, alias, assistant, supportsAdditional, starts, original, restoreOnFallback, sessionList] = process.argv.slice(1);
  appendFileSync(starts, JSON.stringify(process.cwd()) + "\n");
  function redirect(method) {
    if (method !== phase || !existsSync(armed)) return;
    unlinkSync(armed);
    unlinkSync(alias);
    symlinkSync(assistant, alias, "junction");
  }
  const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    const reply = result => send({ id, result });
    if (method === "initialize") {
      if (restoreOnFallback === "yes" && params.protocolVersion === 1 && realpathSync(alias) === assistant) {
        unlinkSync(alias);
        symlinkSync(original, alias, "junction");
      }
      redirect(method);
      reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: {
        resume: {}, ...(supportsAdditional === "yes" ? { additionalDirectories: {} } : {}),
        ...(sessionList === "yes" ? { list: {} } : {}),
      } } });
    }
    if (method === "session/list") {
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      redirect(method);
      reply({ sessions: [
        { sessionId: "ordinary-session", cwd: original, title: "普通会话" },
        { sessionId: "assistant-session", cwd: assistant, title: "助理会话" },
      ] });
    }
    if (method === "session/new" || method === "session/resume") {
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      redirect(method);
      reply(method === "session/new" ? { sessionId: "local" } : {});
    }
    if (method === "session/prompt") {
      appendFileSync(wire, JSON.stringify({ method }) + "\n");
      if (phase === "session/prompt") {
        redirect(method);
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "session_info_update", title: "会话生成的标题",
        } } });
      }
      send({ method: "session/update", params: { sessionId: params.sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已执行" },
      } } });
      reply({ stopReason: "end_turn" });
    }
  }
`;

type Case = {
  path: "primary" | "additional";
  disabled?: boolean;
  resume?: boolean;
  supportsAdditional?: boolean;
  restoreAfterResolution?: boolean;
  restoreOnFallback?: boolean;
  sessionList?: boolean;
  phase: "initialize" | "session/new" | "session/resume" | "session/list" | "session/prompt";
};

async function fixture(t: TestContext, scenario: Case) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-workspace-")));
  const assistant = join(root, "assistant");
  const ordinary = join(root, "ordinary");
  const shared = join(root, "shared");
  const alias = join(root, "alias");
  const wire = join(root, "acp.jsonl");
  const armed = join(root, "armed");
  const starts = join(root, "starts.jsonl");
  await mkdir(ordinary);
  await mkdir(shared);
  const original = scenario.path === "primary" ? ordinary : shared;
  await symlink(original, alias, "junction");
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: [{ id: "ordinary", name: "普通项目", cwd: scenario.path === "primary" ? alias : ordinary,
      ...(scenario.path === "additional" ? { additionalDirectories: [alias] } : {}) }],
    memory: { enabled: false },
    tools: [{ id: "one", name: "one", command: process.execPath,
      args: ["--input-type=module", "-e", agent, wire, armed, scenario.phase, alias, assistant,
        scenario.supportsAdditional === false ? "no" : "yes", starts, original,
        scenario.restoreOnFallback ? "yes" : "no", scenario.sessionList ? "yes" : "no"] }],
  };
  // Simulate a link changing back between adapter path resolution and the
  // session callback, with the already resolved path still in the request.
  const execute: typeof runTool = async (tool, options) => {
    if (!scenario.restoreAfterResolution || !await readFile(armed).catch(() => undefined)) return runTool(tool, options);
    await unlink(armed);
    await unlink(alias);
    await symlink(assistant, alias, "junction");
    const cwd = await realpath(options.cwd);
    const directories = await Promise.all((config.projects[0]!.additionalDirectories ?? []).map(path => realpath(path)));
    await appendFile(wire, JSON.stringify({ method: "resolved", cwd, directories }) + "\n");
    await unlink(alias);
    await symlink(original, alias, "junction");
    options.workspace.bindSession(cwd, directories);
    await appendFile(wire, JSON.stringify({ method: "session/new" }) + "\n");
    const sessionId = randomUUID();
    options.onPromptAttempt?.(cwd, sessionId);
    await appendFile(wire, JSON.stringify({ method: "session/prompt" }) + "\n");
    return { text: "已执行", sessionId };
  };
  const start = (assistantCwd: string | false) => createApp(config, {
    assistantCwd, ...(scenario.restoreAfterResolution ? { execute } : {}),
  });
  let app = start(assistant);
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  let host = await app.listen({ host: "127.0.0.1", port: 0 });
  async function request(path: string, body?: object) {
    const response = await fetch(host + path, body ? {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(body),
    } : {});
    const data = await response.json();
    assert.equal(response.status, body ? 201 : 200, JSON.stringify(data));
    return data;
  }
  async function wait(taskId: string, index = 0) {
    for (let attempt = 0; attempt < 300; attempt++) {
      const { assignments } = await request("/api/tasks/" + taskId);
      const item = assignments[index];
      if (item && ["succeeded", "failed"].includes(item.state)) return item;
      await delay(20);
    }
    assert.fail("任务未完成");
  }
  const instruction = { toolId: "one", instruction: "普通任务" };
  const first = await request("/api/tasks", { ...instruction, projectId: assistantProjectId, kind: "assistant" });
  assert.equal((await wait(first.taskId)).state, "succeeded");
  if (scenario.disabled) {
    await app.close();
    app = start(false);
    host = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal((await request("/api/bootstrap")).assistant, undefined);
  }
  const ordinaryTask = async () => request("/api/tasks", { ...instruction, projectId: "ordinary" });
  const resume = scenario.resume ? await ordinaryTask() : undefined;
  if (resume) assert.equal((await wait(resume.taskId)).state, "succeeded");
  await writeFile(wire, "");
  await writeFile(starts, "");
  await writeFile(armed, "");
  const run = async () => {
    if (!resume) return wait((await ordinaryTask()).taskId);
    await request("/api/tasks/" + resume.taskId + "/assignments", {
      ...instruction, resumeFromAssignmentId: resume.assignmentId,
    });
    return wait(resume.taskId, 1);
  };
  const requests = async () => (await readFile(wire, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const probe = () => fetch(host + "/api/tool-options?projectId=ordinary&toolId=one");
  const list = () => fetch(host + "/api/sessions?projectId=ordinary&toolId=one");
  const launchedCwds = async () => (await readFile(starts, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const detail = (taskId: string) => request("/api/tasks/" + taskId);
  return { run, requests, alias, assistant, original, ordinaryTask, wait, probe, list, launchedCwds, detail };
}

for (const [label, scenario] of [
  ["握手期间普通项目主目录换向，工具支持附加目录", { path: "primary", phase: "initialize" }],
  ["握手期间普通项目主目录换向，工具不支持附加目录", { path: "primary", phase: "initialize", supportsAdditional: false }],
  ["握手期间普通项目附加目录换向", { path: "additional", phase: "initialize" }],
  ["助理停用后握手期间附加目录换向", { path: "additional", phase: "initialize", disabled: true }],
  ["续聊握手期间普通项目附加目录换向", { path: "additional", phase: "initialize", resume: true }],
  ["新建会话后发送指令前主目录换向", { path: "primary", phase: "session/new" }],
  ["恢复会话后发送指令前附加目录换向", { path: "additional", phase: "session/resume", resume: true }],
] as const satisfies readonly (readonly [string, Case])[]) {
  test(label + "必须阻止误用助理目录", async t => {
    const service = await fixture(t, scenario);
    const assignment = await service.run();
    assert.equal(await realpath(service.alias), service.assistant, "未触发测试目录换向");
    const wire = await service.requests();
    assert.equal(assignment.state, "failed", JSON.stringify(wire));
    assert.match(assignment.error, /目录/);
    if (scenario.phase === "initialize") assert.deepEqual(wire, [], "未建立误绑定的会话");
    else assert.deepEqual(wire.map(item => item.method), [scenario.phase], "不得向工具发送指令");

    await unlink(service.alias);
    await symlink(service.original, service.alias, "junction");
    const normal = await service.ordinaryTask();
    assert.equal((await service.wait(normal.taskId)).state, "succeeded", "恢复普通目录后应正常派发");
  });
}

for (const path of ["primary", "additional"] as const) {
  test(`解析出助理${path === "primary" ? "主目录" : "附加目录"}后链接恢复仍不得创建普通会话`, async t => {
    const service = await fixture(t, { path, phase: "initialize", restoreAfterResolution: true });
    const assignment = await service.run();
    assert.equal(await realpath(service.alias), service.original);
    const wire = await service.requests();
    const [resolved] = wire;
    assert.equal(resolved.method, "resolved");
    assert.equal(path === "primary" ? resolved.cwd : resolved.directories[0], service.assistant);
    assert.equal(assignment.state, "failed", JSON.stringify(wire));
    assert.match(assignment.error, /目录/);
    assert.equal(wire.length, 1, "不得创建会话或发送指令");
  });
}

test("模型探测握手期间主目录换向必须阻止创建误绑定会话", async t => {
  const service = await fixture(t, { path: "primary", phase: "initialize" });
  const response = await service.probe();
  assert.equal(await realpath(service.alias), service.assistant);
  assert.equal(response.status, 422, await response.text());
  assert.deepEqual(await service.requests(), []);
});

for (const operation of ["派发", "模型探测"] as const) {
  test(`ACP 自动回退时阻止${operation}进程在助理目录启动，即使下一次握手会还原链接`, async t => {
    const service = await fixture(t, { path: "primary", phase: "initialize", restoreOnFallback: true });
    if (operation === "派发") {
      const result = await service.run();
      assert.deepEqual(await service.launchedCwds(), [service.original], "协议回退不得启动到助理目录");
      assert.equal(result.state, "failed");
      assert.match(result.error, /目录/);
    } else {
      const result = await service.probe();
      assert.deepEqual(await service.launchedCwds(), [service.original], "协议回退不得启动到助理目录");
      assert.equal(result.status, 422, await result.text());
    }
    assert.equal(await realpath(service.alias), service.assistant, "首次握手必须触发目录换向");
    assert.deepEqual(await service.requests(), []);

    await unlink(service.alias);
    await symlink(service.original, service.alias, "junction");
    if (operation === "派发") {
      const normal = await service.ordinaryTask();
      assert.equal((await service.wait(normal.taskId)).state, "succeeded");
    } else {
      const normal = await service.probe();
      assert.equal(normal.status, 200, await normal.text());
    }
    assert.deepEqual(await service.launchedCwds(), [service.original, service.original, service.original],
      "正常回退的两个进程应使用同一普通项目目录");
  });
}

for (const phase of ["initialize", "session/list"] as const) {
  test(`普通项目${phase === "initialize" ? "会话列表握手" : "查询会话列表"}期间主目录换向必须拒绝，恢复后仅返回普通会话`, async t => {
    const service = await fixture(t, { path: "primary", phase, sessionList: true });
    const response = await service.list();
    assert.equal(await realpath(service.alias), service.assistant);
    const body = await response.json();
    assert.equal(response.status, 422, JSON.stringify(body));
    assert.match(JSON.stringify(body), /目录/);

    await unlink(service.alias);
    await symlink(service.original, service.alias, "junction");
    const normal = await service.list();
    const { sessions } = await normal.json();
    assert.equal(normal.status, 200);
    assert.deepEqual(sessions, [{ sessionId: "ordinary-session", title: "普通会话" }]);
  });
}

for (const path of ["primary", "additional"] as const) {
  test(`普通项目${path === "primary" ? "主目录" : "附加目录"}换向后丢弃迟到标题，恢复后正常保存标题`, async t => {
    const service = await fixture(t, { path, phase: "session/prompt" });
    const task = await service.ordinaryTask();
    const assignment = await service.wait(task.taskId);
    assert.equal(await realpath(service.alias), service.assistant, "工具收到正文后必须触发目录换向");
    assert.equal(assignment.state, "succeeded", assignment.error);
    assert.equal((await service.detail(task.taskId)).title, null, "目录冲突后的会话标题不得写入原任务");

    await unlink(service.alias);
    await symlink(service.original, service.alias, "junction");
    const normal = await service.ordinaryTask();
    assert.equal((await service.wait(normal.taskId)).state, "succeeded");
    assert.equal((await service.detail(normal.taskId)).title, "会话生成的标题");
  });
}
