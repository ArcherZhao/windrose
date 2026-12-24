import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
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
const correlation = "旅行预算 currency";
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

function preference(key: string, id: string, content: string) {
  return `---\nid: ${id}\nkind: preference\nscope: project:${key}\nstatus: active\ntrust: user_explicit\ntitle: 旅行预算 currency\nentities: [旅行预算, currency]\ntags: [旅行预算, currency]\n---\n旅行预算 currency 使用 ${content}\n`;
}

test("个人助理跨任务自动召回、记忆隔离、固定剔除、Git 初始化、索引重建及重启", async t => {
  const f = await fixture(t);
  let service = await f.launch();
  try {
    const bootstrap = await service.json("/api/bootstrap");
    assert.equal(bootstrap.assistant.id, assistantId);
    const scope = async (id: string) => (await service.json(`/api/memory/items?projectId=${id}${id === assistantId ? "&kind=assistant" : ""}`)).projectKey as string;
    const assistantKey = await scope(assistantId);
    const ordinaryKey = await scope(normalId);
    assert.match(assistantKey, new RegExp(`^local~${bootstrap.workstationUuid}~[a-f0-9]{16}$`));
    assert.equal(ordinaryKey, `shared~${normalId}`);
    assert.equal(existsSync(f.assistantCwd), false, "记忆读写无需创建助理工作目录");
    const path = `projects/${assistantKey}/facts/preference.md`;
    const writePreference = async (key: string, id: string, marker: string) => service.json("/api/memory/items", {
      path: `projects/${key}/facts/preference.md`, projectKey: key,
      expectedEtag: null, content: preference(key, id, marker),
    }, 201);
    await writePreference(assistantKey, "assistant-preference", personalPreference);
    await writePreference(ordinaryKey, "ordinary-preference", projectPreference);
    await service.json("/api/memory/items", { path: "system/USER.md", expectedEtag: null, content: globalRule }, 201);
    assert.equal(existsSync(f.assistantCwd), false);
    const metadata = JSON.parse(await readFile(join(f.root, `projects/${assistantKey}/project.meta.json`), "utf8"));
    assert.deepEqual(metadata, { kind: "local", workstationUuid: bootstrap.workstationUuid, projectId: assistantId });
    const readPath = "/api/memory/file?path=" + encodeURIComponent(path);
    assert.match((await service.json(readPath + "&projectId=" + assistantId + "&kind=assistant")).content, new RegExp(personalPreference));
    assert.equal((await service.request(readPath + "&projectId=" + assistantId)).status, 409);
    assert.equal((await service.request(readPath + "&projectId=" + normalId)).ok, false);

    const submit = async (projectId: string, toolId: string, context: object, expect: string[], omit: string[]) => {
      const input = { ...(projectId === assistantId && { kind: "assistant" }), projectId, toolId, instruction: correlation, context };
      const preview = await service.json("/api/context/preview", { target: "/api/tasks/context", input });
      for (const marker of expect) assert.ok(preview.compiledPrompt.includes(marker), preview.compiledPrompt);
      for (const marker of omit) assert.ok(!preview.compiledPrompt.includes(marker), preview.compiledPrompt);
      const accepted = await service.dispatch({ ...input, context: { ...context, previewDigest: preview.previewDigest } }, "/api/tasks/context");
      const frozen = await service.json(`/api/tasks/${accepted.taskId}/assignments/${accepted.assignmentId}/context`);
      assert.equal(frozen.compiledPrompt, preview.compiledPrompt);
      assert.equal(frozen.sendStatus, "delivered");
      assert.equal(f.prompts.at(-1), preview.compiledPrompt);
      return preview;
    };
    // Neither task pins the preference. Both tools must retrieve it in a new session.
    for (const tool of ["codex", "claude"]) {
      const preview = await submit(assistantId, tool, {}, [personalPreference, globalRule], [projectPreference]);
      assert.ok(preview.manifest.included.some(item => item.id === "assistant-preference" && !item.pinned));
    }
    await submit(normalId, "codex", {}, [projectPreference, globalRule], [personalPreference]);
    await submit(assistantId, "codex", { pinIds: ["assistant-preference"] }, [personalPreference], [projectPreference]);
    await submit(assistantId, "codex", { excludeIds: ["assistant-preference"] }, [globalRule], [personalPreference, projectPreference]);
    await submit(assistantId, "codex", { enabled: false }, [], [globalRule, personalPreference, projectPreference]);

    execFileSync("git", ["-C", f.assistantCwd, "init", "-q"]);
    execFileSync("git", ["-C", f.assistantCwd, "remote", "add", "origin", "https://github.com/owner/repository.git"]);
    assert.equal(await scope(assistantId), assistantKey);
    await service.json("/api/memory/reindex", {});
    await service.close();
    service = await f.launch();
    assert.equal(await scope(assistantId), assistantKey);
    await submit(assistantId, "claude", {}, [personalPreference, globalRule], [projectPreference]);

    await service.close();
    f.config.memory = { ...f.config.memory, readOnly: true };
    service = await f.launch();
    assert.match((await service.json(readPath + "&projectId=" + assistantId + "&kind=assistant")).content, new RegExp(personalPreference));
    const denied = await service.request("/api/memory/items", {
      path: "system/USER.md", expectedEtag: null, content: "不应写入",
    });
    assert.equal(denied.status, 403);

    const originalDirectory = f.assistantCwd + ".original";
    await rename(f.assistantCwd, originalDirectory);
    await mkdir(f.assistantCwd);
    assert.equal((await service.json("/api/bootstrap")).assistant.directoryUnavailable, true);
    assert.equal(await scope(assistantId), assistantKey);
    assert.match((await service.json(readPath + "&projectId=" + assistantId + "&kind=assistant")).content, new RegExp(personalPreference));
    await rm(f.assistantCwd, { recursive: true });
    await rename(originalDirectory, f.assistantCwd);

    await service.close();
    f.config.memory = { ...f.config.memory, enabled: false };
    service = await f.launch();
    await service.dispatch({ kind: "assistant", projectId: assistantId, toolId: "codex", instruction: "关闭记忆后的独立任务" });
    assert.equal(f.prompts.at(-1), "关闭记忆后的独立任务");
  } finally { await service.close(); }
});

test("旧普通项目与独立助理同时存在，移除旧项目后不能误读、误写或召回其记忆", async t => {
  const f = await fixture(t);
  const ordinary = f.config.projects[0];
  f.config.projects = [{ id: oldId, name: ordinary.name, cwd: ordinary.cwd }];
  let service = await f.launch();
  try {
    const old = await service.json("/api/bootstrap");
    assert.equal(old.assistant.id, assistantId);
    assert.ok(old.projects.some(project => project.id === oldId));
    const readScope = () => service.json("/api/memory/items?kind=assistant&projectId=" + assistantId);
    const { projectKey: oldKey } = await service.json("/api/memory/items?projectId=" + oldId);
    const { projectKey: firstAssistantKey } = await readScope();
    assert.notEqual(firstAssistantKey, oldKey);
    assert.match(oldKey, new RegExp(`^local~${old.workstationUuid}~[a-f0-9]{16}$`));
    const stale = {
      path: `projects/${oldKey}/facts/preference.md`, projectKey: oldKey, expectedEtag: null,
      content: preference(oldKey, "old-project-preference", projectPreference),
    };
    assert.equal(existsSync(join(f.root, "projects", oldKey)), false);
    await service.close();
    f.config.projects = [];
    service = await f.launch();
    const current = await service.json("/api/bootstrap");
    assert.equal(current.workstationUuid, old.workstationUuid);
    assert.equal(current.assistant.id, assistantId);
    const { projectKey: assistantKey } = await readScope();
    assert.equal(assistantKey, firstAssistantKey);
    assert.equal((await service.request("/api/memory/items?projectId=" + oldId + "&q=旅行预算")).ok, false);
    assert.equal((await service.request("/api/memory/items?projectId=" + assistantId)).ok, false);
    assert.equal((await service.request("/api/memory/items?kind=project&projectId=" + assistantId)).ok, false);
    const rejected = await service.json("/api/memory/items", stale, 409);
    assert.equal(rejected.errorCode, "MEMORY_PROJECT_MISMATCH");
    assert.equal(existsSync(join(f.root, stale.path)), false);
    assert.notEqual(assistantKey, oldKey);

    // Even a restored legacy directory in the memory root must stay outside
    // the active assistant scope, including after reindex and a service restart.
    await mkdir(join(f.root, "projects", oldKey, "facts"), { recursive: true });
    await writeFile(join(f.root, "projects", oldKey, "project.meta.json"),
      JSON.stringify({ kind: "local", workstationUuid: old.workstationUuid, projectId: oldId }));
    await writeFile(join(f.root, stale.path), stale.content);
    await service.json("/api/memory/items", {
      path: `projects/${assistantKey}/facts/preference.md`, projectKey: assistantKey, expectedEtag: null,
      content: preference(assistantKey, "assistant-preference", personalPreference),
    }, 201);
    await service.json("/api/memory/reindex", {});
    await service.close();
    service = await f.launch();
    assert.equal((await readScope()).projectKey, assistantKey);
    const input = { kind: "assistant", projectId: assistantId, toolId: "codex", instruction: correlation, context: {} };
    const preview = await service.json("/api/context/preview", { target: "/api/tasks/context", input });
    assert.ok(preview.compiledPrompt.includes(personalPreference));
    assert.ok(!preview.compiledPrompt.includes(projectPreference));
    await service.dispatch({ ...input, context: { previewDigest: preview.previewDigest } }, "/api/tasks/context");
    assert.equal(f.prompts.at(-1), preview.compiledPrompt);
    assert.equal(await readFile(join(f.root, stale.path), "utf8"), stale.content);
  } finally { await service.close(); }
});

for (const reviewProjectIds of [[], ["*"]]) {
  for (const mixed of [false, true]) test(`助理复盘隔离：名单 ${JSON.stringify(reviewProjectIds)}，${mixed ? "混合批次" : "仅助理"}`, async t => {
    const f = await fixture(t);
    const seen: { type: "extract" | "review" | "trajectory"; payload: unknown }[] = [];
    const provider = createServer(async (request, response) => {
      const buffers: Buffer[] = [];
      for await (const chunk of request) buffers.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(buffers).toString("utf8"));
      const payload = JSON.parse(messages[1].content);
      let answer: object;
      if (Array.isArray(payload) && messages[0].content.includes("Review bounded task evidence")) {
        seen.push({ type: "extract", payload });
        answer = { proposals: payload.slice(0, 1).map(row => ({ projectKey: row.projectKey, evidenceRefs: [row.ref],
          kind: "fact", title: "测试交付", body: "采用普通项目测试规范。" })) };
      } else if (Array.isArray(payload)) {
        seen.push({ type: "trajectory", payload });
        answer = { proposals: [] };
      } else {
        seen.push({ type: "review", payload });
        answer = { recommendation: "approve", reason: "证据完整。", riskTier: "low",
          citations: [{ claim: "采用普通项目测试规范", evidence: 1 }], related: [] };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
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
      async function deliver(projectId: string, marker: string) {
        const first = await service.dispatch({ ...(projectId === assistantId && { kind: "assistant" }), projectId, toolId: "codex", instruction: marker + " 首次工作" });
        await service.dispatch({ toolId: "codex", instruction: marker + " 以后始终遵循测试规范",
          resumeFromAssignmentId: first.assignmentId }, `/api/tasks/${first.taskId}/assignments`, 1);
        return first.taskId;
      }
      const personalTask = await deliver(assistantId, personalMarker);
      const normalTask = mixed ? await deliver(normalId, normalMarker) : undefined;
      await service.close();

      // Make the original task histories eligible by aging only their finished timestamps.
      // Delivery identity and content were written by the real dispatch path above.
      using db = new DatabaseSync(f.config.databasePath);
      db.exec("UPDATE assignment_metrics SET finished_at='2000-01-01T00:00:00.000Z'");
      const delivered = db.prepare("SELECT count(*) AS n FROM result_memory_projects").get()!.n;
      assert.equal(delivered, mixed ? 4 : 2, "助理必须有真实交付身份，复盘排除不能依赖缺少证据");
      const through = db.prepare("SELECT max(rowid) AS rev FROM results").get()!.rev;
      f.config.memory = { root: f.root, dreaming: {
        enabled: true, idleMinutes: 0.001, provider: "openai-compatible", model: "fixture",
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKeyEnv: "WINDROSE_ASSISTANT_TEST_UNUSED_KEY",
        reviewProjectIds, trajectoryTasteEnabled: true, trajectorySettleMinutes: 1,
      } };
      service = await f.launch();
      await eventually(async () => {
        const state = db.prepare("SELECT through_revision FROM memory_dream_state WHERE singleton = 1").get();
        return state?.through_revision === through && !(await service.json("/api/memory/overview")).dreaming.running;
      });
      assert.equal(db.prepare("SELECT task_id FROM memory_dream_trajectories WHERE task_id=?").get(personalTask), undefined);
      assert.doesNotMatch(JSON.stringify(seen), new RegExp(personalMarker));
      assert.deepEqual(seen.map(item => item.type), !mixed ? [] : reviewProjectIds.length ? ["extract", "review", "trajectory"] : ["extract"]);
      if (mixed) {
        assert.ok(seen.every(item => JSON.stringify(item.payload).includes(normalMarker)));
        if (reviewProjectIds.length) {
          assert.ok(db.prepare("SELECT task_id FROM memory_dream_trajectories WHERE task_id=?").get(normalTask!));
          assert.equal(db.prepare("SELECT count(*) AS n FROM memory_dream_reviews").get()!.n, 1);
        }
      }
    } finally { await service.close(); }
  });
}
