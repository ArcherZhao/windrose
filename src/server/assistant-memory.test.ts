import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp, type ServiceConfig } from "./main.ts";

import { assistantProjectId as assistantId } from "./assistant-workspace.ts";

const oldId = "windrose-assistant";
const normalId = "ordinary";
const personalPreference = "PERSONAL_ASSISTANT_PREF_ONLY";
const projectPreference = "ORDINARY_PROJECT_PREF_ONLY";
const globalRule = "GLOBAL_RULE_FOR_ALL";
const instruction = "安排旅行预算";
const personalMarker = "PERSONAL_DELIVERY_PRIVATE";
const normalMarker = "ORDINARY_DELIVERY_PUBLIC";

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-memory-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const ordinaryCwd = join(directory, "ordinary");
  await mkdir(ordinaryCwd);
  const assistantCwd = join(directory, "assistant");
  const root = join(directory, "memory");
  const config: ServiceConfig = {
    port: 0, timeoutMs: 2_000, databasePath: join(directory, "service.sqlite"),
    projects: [{ id: normalId, name: "普通项目", cwd: ordinaryCwd, memoryKey: normalId }],
    tools: ["codex", "claude"].map(id => ({ id, name: id, command: process.execPath, args: [], acpVersion: 1 })),
    memory: { root },
  };
  const prompts: string[] = [];
  async function launch() {
    const app = createApp(config, {
      assistantCwd,
      execute: async (_tool, options) => {
        const sessionId = options.resume?.sessionId ?? randomUUID();
        options.onSession?.(sessionId);
        options.onReady?.();
        options.onPromptAttempt?.(options.cwd, sessionId);
        prompts.push(options.prompt);
        return { text: options.prompt + "\n已交付", sessionId };
      },
    });
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    function request(path: string, input?: object) {
      return fetch(host + path, input ? {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify(input),
      } : {});
    }
    async function json(path: string, input?: object, status = 200) {
      const response = await request(path, input);
      const value = await response.json();
      assert.equal(response.status, status, JSON.stringify(value));
      return value;
    }
    async function dispatch(input: object, target = "/api/tasks", index = 0) {
      const accepted = await json(target, input, 201);
      await eventually(async () => (await json(`/api/tasks/${accepted.taskId}`)).assignments[index]?.state === "succeeded");
      return accepted;
    }
    return { close: () => app.close(), request, json, dispatch };
  }
  return { assistantCwd, root, config, launch, prompts };
}

async function eventually(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  do {
    if (await condition()) return;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail("等待工作机观察结果超时");
}

test("个人助理跨工具使用自己的记忆，与普通项目隔离，重启和只读后仍可读", async t => {
  const f = await fixture(t);
  let service = await f.launch();
  try {
    const bootstrap = await service.json("/api/bootstrap");
    assert.equal(bootstrap.assistant.id, assistantId);
    const scope = async (id: string) => (await service.json(`/api/memory/files?projectId=${id}`)).projectKey as string;
    const assistantKey = await scope(assistantId);
    const ordinaryKey = await scope(normalId);
    assert.match(assistantKey, new RegExp(`^local~${bootstrap.workstationUuid}~[a-f0-9]{16}$`));
    assert.equal(ordinaryKey, `shared~${normalId}`);
    const path = `projects/${assistantKey}/gotchas.md`;
    const save = (projectId: string | undefined, path: string, content: string) =>
      service.json("/api/memory/file", { path, ...(projectId && { projectId }), expectedEtag: null, content });
    await save(assistantId, path, `- ${personalPreference}\n`);
    await save(normalId, `projects/${ordinaryKey}/gotchas.md`, `- ${projectPreference}\n`);
    await save(undefined, "system/USER.md", `${globalRule}\n`);
    assert.equal(existsSync(f.assistantCwd), false, "记忆读写无需创建助理工作目录");
    const metadata = JSON.parse(await readFile(join(f.root, `projects/${assistantKey}/project.meta.json`), "utf8"));
    assert.deepEqual(metadata, { kind: "local", workstationUuid: bootstrap.workstationUuid, projectId: assistantId });
    const readPath = "/api/memory/file?path=" + encodeURIComponent(path);
    const readOwn = async () => (await service.json(`${readPath}&projectId=${assistantId}`)).content;
    assert.match(await readOwn(), new RegExp(personalPreference));
    assert.equal((await service.request(`${readPath}&projectId=${normalId}`)).status, 403);
    assert.equal((await service.request(readPath)).status, 403);

    const submit = async (projectId: string, toolId: string, context: object, expect: string[], omit: string[]) => {
      const input = { ...(projectId === assistantId && { kind: "assistant" }), projectId, toolId, instruction, context };
      const preview = await service.json("/api/context/preview", { target: "/api/tasks/context", input });
      for (const marker of expect) assert.ok(preview.compiledPrompt.includes(marker), preview.compiledPrompt);
      for (const marker of omit) assert.ok(!preview.compiledPrompt.includes(marker), preview.compiledPrompt);
      const accepted = await service.dispatch({ ...input, context: { ...context, previewDigest: preview.previewDigest } }, "/api/tasks/context");
      const frozen = await service.json(`/api/tasks/${accepted.taskId}/assignments/${accepted.assignmentId}/context`);
      assert.equal(frozen.compiledPrompt, preview.compiledPrompt);
      assert.equal(f.prompts.at(-1), preview.compiledPrompt);
    };
    for (const tool of ["codex", "claude"]) await submit(assistantId, tool, {}, [personalPreference, globalRule], [projectPreference]);
    await submit(normalId, "codex", {}, [projectPreference, globalRule], [personalPreference]);
    await submit(assistantId, "codex", { enabled: false }, [], [globalRule, personalPreference, projectPreference]);

    execFileSync("git", ["-C", f.assistantCwd, "init", "-q"]);
    execFileSync("git", ["-C", f.assistantCwd, "remote", "add", "origin", "https://github.com/owner/repository.git"]);
    await service.close();
    f.config.memory = { ...f.config.memory, readOnly: true };
    service = await f.launch();
    assert.equal(await scope(assistantId), assistantKey);
    await submit(assistantId, "claude", {}, [personalPreference, globalRule], [projectPreference]);
    const denied = await service.request("/api/memory/file", { path: "system/USER.md", expectedEtag: null, content: "不应写入" });
    assert.equal(denied.status, 403);

    const originalDirectory = f.assistantCwd + ".original";
    await rename(f.assistantCwd, originalDirectory);
    await mkdir(f.assistantCwd);
    assert.equal((await service.json("/api/bootstrap")).assistant.directoryUnavailable, true);
    assert.match(await readOwn(), new RegExp(personalPreference));
    await rm(f.assistantCwd, { recursive: true });
    await rename(originalDirectory, f.assistantCwd);

    await service.close();
    f.config.memory = { ...f.config.memory, enabled: false };
    service = await f.launch();
    await service.dispatch({ kind: "assistant", projectId: assistantId, toolId: "codex", instruction: "关闭记忆后的独立任务" });
    assert.equal(f.prompts.at(-1), "关闭记忆后的独立任务");
  } finally { await service.close(); }
});

test("移除曾占用助理旧 ID 的项目后，助理不能读写其记忆", async t => {
  const f = await fixture(t);
  const ordinary = f.config.projects[0];
  f.config.projects = [{ id: oldId, name: ordinary.name, cwd: ordinary.cwd }];
  let service = await f.launch();
  try {
    const { projectKey: oldKey } = await service.json("/api/memory/files?projectId=" + oldId);
    const { projectKey: assistantKey } = await service.json("/api/memory/files?projectId=" + assistantId);
    assert.notEqual(assistantKey, oldKey);
    const path = `projects/${oldKey}/gotchas.md`;
    await service.json("/api/memory/file", { path, projectId: oldId, expectedEtag: null, content: projectPreference });
    await service.close();
    f.config.projects = [];
    service = await f.launch();
    assert.equal((await service.request("/api/memory/files?projectId=" + oldId)).ok, false);
    const rejected = await service.json("/api/memory/file",
      { path, projectId: assistantId, expectedEtag: null, content: "覆盖" }, 403);
    assert.equal(rejected.errorCode, "MEMORY_PROJECT_MISMATCH");
    const preview = await service.json("/api/context/preview", { target: "/api/tasks/context",
      input: { kind: "assistant", projectId: assistantId, toolId: "codex", instruction, context: {} } });
    assert.ok(!preview.compiledPrompt.includes(projectPreference));
    assert.equal(await readFile(join(f.root, path), "utf8"), projectPreference);
  } finally { await service.close(); }
});

test("助理任务有交付身份但不送入后台整编，同批普通项目照常整编", async t => {
  const f = await fixture(t);
  const seen: string[] = [];
  const provider = createServer(async (request, response) => {
    const buffers: Buffer[] = [];
    for await (const chunk of request) buffers.push(chunk);
    seen.push(Buffer.concat(buffers).toString("utf8"));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ affected: [], newTopic: null, reason: "无长期信息" }) } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const address = provider.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => {
    provider.closeAllConnections();
    return new Promise<void>(resolve => provider.close(() => resolve()));
  });
  let service = await f.launch();
  try {
    await service.dispatch({ kind: "assistant", projectId: assistantId, toolId: "codex", instruction: personalMarker });
    await service.dispatch({ projectId: normalId, toolId: "codex", instruction: normalMarker });
    await service.close();
    using db = new DatabaseSync(f.config.databasePath);
    const pending = db.prepare("SELECT project_key AS key, max(r.rowid) AS revision FROM result_memory_projects p JOIN results r ON r.id = p.result_id GROUP BY project_key").all();
    assert.equal(pending.length, 2, "助理必须有真实交付身份，排除不能依赖缺少身份");
    f.config.memory = { root: f.root, dreaming: { enabled: true, idleMinutes: 0.001, provider: "openai-compatible", model: "fixture",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: "WINDROSE_ASSISTANT_TEST_UNUSED_KEY" } };
    service = await f.launch();
    const cursor = db.prepare("SELECT last_result_rowid AS revision FROM memory_consolidate_cursor WHERE project_key = ?");
    await eventually(() => pending.every(({ key, revision }) => cursor.get(String(key))?.revision === revision));
    assert.equal(seen.length, 1);
    assert.match(seen[0], new RegExp(normalMarker));
    assert.doesNotMatch(seen[0], new RegExp(personalMarker));
  } finally { await service.close(); }
});
