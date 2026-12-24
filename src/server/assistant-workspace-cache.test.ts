import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp, type ServiceConfig } from "./main.ts";

const agent = String.raw`
  import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
  import { join } from "node:path";
  import { createInterface } from "node:readline";
  import { setTimeout as delay } from "node:timers/promises";
  const [gate, ready, log, toolId] = process.argv.slice(1);
  const marker = existsSync("marker") ? readFileSync("marker", "utf8") : "assistant";
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    appendFileSync(log, JSON.stringify({ method, marker }) + "\n");
    const probeMarker = method === "session/new" && params.additionalDirectories?.length
      ? readFileSync(join(params.additionalDirectories[0], "marker"), "utf8") : marker;
    if (probeMarker === "old" && existsSync(gate) && ["initialize", "session/new"].includes(method)
        && (!readFileSync(gate, "utf8") || readFileSync(gate, "utf8") === method)) {
      writeFileSync(ready, method);
      while (existsSync(gate)) await delay(10);
    }
    if (method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: "mock", version: marker },
      agentCapabilities: { promptCapabilities: { image: marker === "new" || toolId === "two" }, sessionCapabilities: { resume: {}, additionalDirectories: {} } } });
    if (method === "session/new") {
      const model = params.additionalDirectories?.length ? readFileSync(join(params.additionalDirectories[0], "marker"), "utf8") : marker;
      reply({ sessionId: marker, configOptions: [{ id: "model", name: "Model",
        type: "select", category: "model", currentValue: model, options: [{ value: model, name: model }] }] });
    }
    if (method === "session/prompt") {
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: params.sessionId, update: { sessionUpdate: "available_commands_update",
          availableCommands: [{ name: marker + "-command", description: "Command" }] },
      } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } },
      } }));
      reply({ stopReason: "end_turn" });
    }
  }
`;

const modelPath = "/api/tool-options?projectId=plain&toolId=one";
const statusPath = "/api/tools/one/status?projectId=plain";
async function fixture(t: TestContext, additional = false, toolIds = ["one"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-cache-identity-")));
  const old = join(root, "old");
  const fresh = join(root, "new");
  const alias = join(root, "project");
  const gate = join(root, "gate");
  const ready = join(root, "ready");
  const log = join(root, "log");
  await Promise.all([mkdir(old), mkdir(fresh)]);
  await Promise.all([writeFile(join(old, "marker"), "old"), writeFile(join(fresh, "marker"), "new")]);
  await symlink(old, alias, "junction");
  const fixed = join(root, "fixed");
  if (additional) { await mkdir(fixed); await writeFile(join(fixed, "marker"), "old"); }
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: [{ id: "plain", name: "配置项目", cwd: additional ? fixed : alias, ...(additional ? { additionalDirectories: [alias] } : {}) }],
    memory: { enabled: false },
    tools: toolIds.map(id => ({ id, name: id, command: process.execPath, args: ["--input-type=module", "-e", agent, gate, ready, log, id] })),
  };
  const assistant = join(root, "assistant");
  const app = createApp(config, { assistantCwd: assistant });
  t.after(async () => { await rm(gate, { force: true }); await app.close(); await rm(root, { recursive: true, force: true }); });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  const get = (path: string) => fetch(host + path);
  async function json(path: string) {
    const response = await get(path);
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  }
  async function waitUntil(condition: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await condition()) return;
      await delay(20);
    }
    assert.fail("测试条件未满足");
  }
  const change = async (replacement: boolean) => {
    if (replacement) {
      await rename(old, join(root, "saved"));
      await rename(fresh, old);
    } else {
      await unlink(alias);
      await symlink(fresh, alias, "junction");
    }
  };
  async function dispatch() {
    const response = await fetch(host + "/api/tasks", { method: "POST", headers: {
      "Content-Type": "application/json", "Idempotency-Key": randomUUID(),
    }, body: JSON.stringify({ projectId: "plain", toolId: "one", instruction: "test" }) });
    assert.equal(response.status, 201);
    const task = await response.json();
    await waitUntil(async () => {
      const { assignments } = await json("/api/tasks/" + task.taskId);
      assert.notEqual(assignments[0].state, "failed", assignments[0]?.error);
      return assignments[0].state === "succeeded";
    });
  }
  const arm = (method = "") => writeFile(gate, method);
  const waitReady = () => waitUntil(async () => Boolean(await readFile(ready, "utf8").catch(() => "")));
  const release = () => rm(gate, { force: true });
  const redirectAdditional = async (conflict: boolean) => {
    assert.ok(additional);
    await unlink(alias);
    await symlink(conflict ? assistant : old, alias, "junction");
  };
  return { get, json, change, dispatch, arm, waitReady, release, redirectAdditional, fixed, alias, assistant };
}

for (const replacement of [false, true]) {
  test(`项目${replacement ? "同路径重建" : "别名换向"}隔离握手、模型缓存和可用命令`, async t => {
    const service = await fixture(t);
    await service.dispatch();
    const oldModel = await service.json(modelPath);
    assert.equal(oldModel.model.currentValue, "old");
    assert.equal(oldModel.availableCommands?.[0]?.name, "old-command");
    assert.equal((await service.json(statusPath)).imagePrompt, false);
    assert.equal((await service.json("/api/bootstrap")).tools[0].imagePromptByProject.plain, false);
    await service.change(replacement);
    const bootstrap = await service.json("/api/bootstrap");
    assert.equal(bootstrap.tools[0].imagePromptByProject?.plain, undefined);
    const newModel = await service.json(modelPath);
    assert.equal(newModel.model.currentValue, "new");
    assert.equal(newModel.availableCommands, undefined);
    assert.equal((await service.json(statusPath)).imagePrompt, true);
    assert.equal((await service.json("/api/bootstrap")).tools[0].imagePromptByProject.plain, true);
  });
}

for (const endpoint of [modelPath, statusPath]) {
  test(`目录换向隔离进行中的 ${endpoint === modelPath ? "模型" : "握手和状态"}探测`, async t => {
    const service = await fixture(t);
    await service.arm();
    const pending = service.get(endpoint);
    await service.waitReady();
    await service.change(false);
    const current = await service.json(endpoint);
    assert.equal(endpoint === modelPath ? current.model.currentValue : current.imagePrompt, endpoint === modelPath ? "new" : true);
    await service.release();
    assert.equal((await pending).status, 422);
    const after = await service.json(endpoint);
    assert.equal(endpoint === modelPath ? after.model.currentValue : after.imagePrompt, endpoint === modelPath ? "new" : true);
  });
}

test("首次请求模型选项可创建助理目录，目录重建后拒绝旧缓存", async t => {
  const service = await fixture(t);
  const path = modelPath.replace("plain", "@windrose-assistant");
  assert.equal(existsSync(service.assistant), false);
  const initial = await service.json(path);
  assert.equal(initial.model.currentValue, "assistant");
  assert.equal((await service.json(path)).catalogCheckedAt, initial.catalogCheckedAt);
  await rename(service.assistant, service.assistant + "-original");
  await mkdir(service.assistant);
  assert.equal((await service.get(path)).status, 400);
});

test("模型选项新鲜命中只读取一次各配置路径，下一请求重新检查助理冲突", async t => {
  const service = await fixture(t, true);
  await service.json("/api/composer-defaults?projectId=@windrose-assistant&toolId=one");
  const initial = await service.json(modelPath);
  const calls = t.mock.method(realpathSync, "native").mock;
  const hit = await service.json(modelPath);
  assert.equal(hit.catalogCheckedAt, initial.catalogCheckedAt);
  for (const path of [service.fixed, service.alias]) {
    assert.equal(calls.calls.filter(call => call.arguments[0] === path).length, 1, path);
  }
  await service.redirectAdditional(true);
  assert.equal((await service.get(modelPath)).status, 400);
  await service.redirectAdditional(false);
  assert.equal((await service.json(modelPath)).catalogCheckedAt, initial.catalogCheckedAt);
});

test("附加目录别名换向隔离模型缓存和迟到探测", async t => {
  const service = await fixture(t, true);
  assert.equal((await service.json(modelPath)).model.currentValue, "old");
  await service.arm("session/new");
  const pending = service.get(modelPath + "&refresh=1");
  await service.waitReady();
  await service.change(false);
  assert.equal((await service.json(modelPath)).model.currentValue, "new");
  await service.release();
  assert.equal((await pending).status, 422);
  assert.equal((await service.json(modelPath)).model.currentValue, "new");
});


test("附加目录换向助理后 bootstrap 不返回旧握手能力，恢复原目录后正常", async t => {
  const service = await fixture(t, true);
  await service.json("/api/composer-defaults?projectId=@windrose-assistant&toolId=one");
  assert.equal((await service.json(statusPath)).imagePrompt, false);
  assert.equal((await service.json("/api/bootstrap")).tools[0].imagePromptByProject.plain, false);
  await service.redirectAdditional(true);
  assert.equal((await service.get(statusPath)).status, 400);
  assert.equal((await service.json("/api/bootstrap")).tools[0].imagePromptByProject?.plain, undefined);
  await service.redirectAdditional(false);
  assert.equal((await service.json("/api/bootstrap")).tools[0].imagePromptByProject.plain, false);
});

test("无握手缓存时 bootstrap 跳过工具目录解析且不绑定助理", async t => {
  const service = await fixture(t, true, ["one", "two"]);
  const native = realpathSync.native;
  const calls = t.mock.method(realpathSync, "native", (...args: Parameters<typeof native>) => native(...args)).mock;
  const bootstrap = await service.json("/api/bootstrap");
  assert.ok(bootstrap.tools.every(tool => tool.imagePromptByProject === undefined));
  assert.equal(existsSync(service.assistant), false);
  // 仅助理可用性判断可能读取普通项目目录，无需为未检查的工具重复读取。
  assert.ok(calls.calls.filter(call => call.arguments[0] === service.fixed).length <= 1);
});

test("bootstrap 对已有两项工具握手缓存的项目只复核一次，目录冲突恢复后仍返回各自的能力", async t => {
  const service = await fixture(t, true, ["one", "two"]);
  await service.json("/api/composer-defaults?projectId=@windrose-assistant&toolId=one");
  await service.json(statusPath);
  const native = realpathSync.native;
  const calls = t.mock.method(realpathSync, "native", (...args: Parameters<typeof native>) => native(...args)).mock;
  const countBootstrap = async () => {
    calls.resetCalls();
    const snapshot = await service.json("/api/bootstrap");
    return {
      tools: snapshot.tools,
      reads: calls.calls.filter(call => call.arguments[0] === service.fixed).length,
    };
  };
  const first = await countBootstrap();
  assert.equal(first.tools[0].imagePromptByProject.plain, false);
  assert.equal(first.tools[1].imagePromptByProject, undefined);
  await service.json("/api/tools/two/status?projectId=plain");
  const both = await countBootstrap();
  assert.equal(both.tools[0].imagePromptByProject.plain, false);
  assert.equal(both.tools[1].imagePromptByProject.plain, true);
  assert.ok(both.tools.every(tool => tool.imagePromptExpiresByProject.plain > Date.now()));
  assert.equal(both.reads, first.reads, "工具数量增加不应重复复核项目目录");
  await service.redirectAdditional(true);
  assert.ok((await service.json("/api/bootstrap")).tools.every(tool => tool.imagePromptByProject === undefined));
  await service.redirectAdditional(false);
  const restored = await service.json("/api/bootstrap");
  assert.deepEqual(restored.tools.map(tool => tool.imagePromptByProject.plain), [false, true]);

  const expiredAt = Math.max(...restored.tools.map(tool => tool.imagePromptExpiresByProject.plain)) + 1;
  t.mock.method(Date, "now", () => expiredAt);
  const expired = await countBootstrap();
  assert.ok(expired.tools.every(tool => tool.imagePromptByProject === undefined));
  assert.ok(expired.reads <= 1, "握手缓存全部过期后只需检查助理目录是否被占用");
});
