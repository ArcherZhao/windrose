import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assistantProjectId } from "../assistant-id.ts";
import { createApp, type ServiceConfig } from "./main.ts";

const nativeFixture = String.raw`
import { appendFileSync, existsSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
const { FIXTURE_LOG, FIXTURE_GATE, FIXTURE_ASSISTANT, FIXTURE_PAUSE } = process.env;
const record = value => appendFileSync(FIXTURE_LOG, JSON.stringify(value) + "\n");
record({ method: "launch", cwd: process.cwd() });
const pause = async () => {
  while (existsSync(FIXTURE_GATE)) await wait(10);
};
if (process.argv.includes("app-server")) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    record({ method, params });
    if (id === undefined) continue;
    let result = {};
    if (method === FIXTURE_PAUSE) await pause();
    if (method === "config/read") {
      result.config = { model: realpathSync(params.cwd) === FIXTURE_ASSISTANT ? "assistant-model" : "ordinary-model" };
    }
    console.log(JSON.stringify({ id, result }));
  }
} else {
  await pause();
  console.log(process.argv.includes("usage")
    ? JSON.stringify({ provider: "fixture" })
    : "✓ Gateway is running via the default-profile multiplexer");
}
`;

async function fixture(t: TestContext, toolId: "codex" | "hermes", disabled = false, pauseAt = "initialize") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-native-")));
  const assistant = join(root, "assistant");
  const ordinary = join(root, "ordinary");
  const alias = join(root, "alias");
  const log = join(root, "wire.jsonl");
  const gate = join(root, "gate");
  await mkdir(ordinary);
  await symlink(ordinary, alias, "junction");
  const bin = join(root, "bin");
  await mkdir(bin);
  const native = join(bin, toolId);
  await writeFile(native, "#!" + process.execPath + "\n" + nativeFixture, { mode: 0o700 });
  const adapter = join(bin, toolId + "-acp");
  await writeFile(adapter, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "2.16.1" }));
  if (toolId === "hermes") {
    using db = new DatabaseSync(join(root, "state.db"));
    db.exec(`CREATE TABLE sessions (cwd TEXT, source TEXT, created_source TEXT, hidden INTEGER,
      message_count INTEGER, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, reasoning_tokens INTEGER, api_call_count INTEGER,
      estimated_cost_usd REAL, actual_cost_usd REAL)`);
    const insert = db.prepare("INSERT INTO sessions VALUES (?, 'acp', NULL, 0, 1, ?, 0, 0, 0, 0, 1, 0, 0)");
    insert.run(ordinary, 12345);
    insert.run(assistant, 54321);
  }
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: [{ id: "ordinary", name: "普通项目", cwd: alias }],
    memory: { enabled: false },
    tools: [{ id: toolId, name: toolId, command: adapter, args: [], acpVersion: 1,
      env: { CODEX_PATH: native, CODEX_CONFIG: "", MODEL_PROVIDER: "", DEFAULT_AUTH_REQUEST: "", HERMES_HOME: root,
        FIXTURE_LOG: log, FIXTURE_GATE: gate, FIXTURE_ASSISTANT: assistant, FIXTURE_PAUSE: pauseAt } }],
  };
  const start = (assistantCwd: string | false) => createApp(config, { assistantCwd });
  let app = start(assistant);
  t.after(async () => {
    await rm(gate, { force: true });
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  let host = await app.listen({ host: "127.0.0.1", port: 0 });
  const bind = await fetch(host + "/api/composer-defaults?projectId=" + encodeURIComponent(assistantProjectId) + "&toolId=" + toolId);
  assert.equal(bind.status, 200, await bind.text());
  if (disabled) {
    await app.close();
    app = start(false);
    host = await app.listen({ host: "127.0.0.1", port: 0 });
  }

  const records = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const redirect = async (target: string) => {
    await unlink(alias);
    await symlink(target, alias, "junction");
  };
  const request = (explicit = true) => fetch(host + "/api/tools/" + toolId + "/status?refresh=1" + (explicit ? "&projectId=ordinary" : ""));
  const hold = () => writeFile(gate, "");
  const release = () => rm(gate, { force: true });
  async function waitForProbe() {
    for (let i = 0; i < 250; i++) {
      const entries = await records();
      if (toolId === "codex" ? entries.some(item => item.method === pauseAt)
        : entries.filter(item => item.method === "launch").length >= 2) return;
      await delay(20);
    }
    assert.fail("原生状态探测未启动");
  }

  return { assistant, ordinary, records, redirect, request, hold, release, waitForProbe };
}

test("Codex 配置请求已发出时换向，拒绝迟到结果且请求使用固定主目录", async t => {
  const service = await fixture(t, "codex", false, "config/read");
  await service.hold();
  const pending = service.request();
  try {
    await service.waitForProbe();
    await service.redirect(service.assistant);
  } finally {
    await service.release();
  }
  const response = await pending;
  const body = await response.text();
  assert.ok(response.status >= 400 && response.status < 500, body);
  assert.doesNotMatch(body, /assistant-model|ordinary-model/);
  const reads = (await service.records()).filter(item => item.method === "config/read");
  assert.deepEqual(reads.map(item => item.params.cwd), [service.ordinary]);
});

for (const toolId of ["codex", "hermes"] as const) {
  for (const disabled of [false, true]) {
    test(`助理${disabled ? "停用" : "启用"}时默认项目冲突，${toolId} 原生状态不得进入助理目录`, async t => {
      const service = await fixture(t, toolId, disabled);
      await service.redirect(service.assistant);
      const response = await service.request(false);
      const body = await response.text();
      assert.ok(response.status < 500, body);
      const entries = await service.records();
      if (response.status === 200) assert.ok(entries.some(item => item.method === "launch"), "无冲突系统探测应正常启动");
      assert.ok(!entries.some(item => item.method === "launch" && item.cwd === service.assistant));
      assert.doesNotMatch(body, /assistant-model|54321/);
      if (toolId === "codex") {
        assert.ok(!entries.some(item => item.method === "config/read" && item.params.cwd === service.assistant));
      }
      await service.redirect(service.ordinary);
      const restored = await service.request(false);
      const restoredBody = await restored.text();
      assert.equal(restored.status, 200, restoredBody);
      assert.match(restoredBody, toolId === "codex" ? /ordinary-model/ : /12345/);
    });
  }

  test(`显式项目在 ${toolId} 状态探测期间换向时拒绝结果，恢复后正常读取`, async t => {
    const service = await fixture(t, toolId);
    await service.hold();
    const pending = service.request();
    try {
      await service.waitForProbe();
      await service.redirect(service.assistant);
    } finally {
      await service.release();
    }
    const response = await pending;
    const body = await response.text();
    assert.doesNotMatch(body, /assistant-model|54321/);
    assert.ok(response.status >= 400 && response.status < 500, body);
    const records = await service.records();
    assert.ok(records.filter(item => item.method === "launch").every(item => item.cwd === service.ordinary));
    if (toolId === "codex") assert.ok(!records.some(item => item.method === "config/read"));

    await service.redirect(service.ordinary);
    const restored = await service.request();
    const restoredBody = await restored.text();
    assert.equal(restored.status, 200, restoredBody);
    assert.match(restoredBody, toolId === "codex" ? /ordinary-model/ : /12345/);
    assert.doesNotMatch(restoredBody, /assistant-model|54321/);
  });
}
