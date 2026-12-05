import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store, type FreezeContext } from "../server/store.ts";
import { createDispatchRuntime } from "../server/dispatch-runtime.ts";
import { createApp } from "../server/main.ts";
import { ProjectCatalog } from "../server/project-management.ts";
import { createPushService } from "../server/push-service.ts";
import { runTool } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./config.ts";
import { Dreamer } from "./dreamer.ts";
import { splitMemoryMarkdown } from "./markdown-store.ts";
import { getProjectIdentity } from "./project-key.ts";
import { MemoryService } from "./service.ts";
import type { CompileContextInput, ProjectIdentity } from "./types.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-memory-history-"));
  const store = new Store(join(dir, "workstation.sqlite"), false);
  const config = effectiveMemoryConfig(readMemoryConfig({ root: "memory" }, dir), ":memory:");
  const memory = new MemoryService(config, store);
  const project = { id: "project", name: "Project", cwd: dir, memoryKey: "history" };
  t.after(() => {
    memory.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function put(path: string, content: string) {
    const filename = join(config.root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
  }
  put("projects/shared~history/project.meta.json", JSON.stringify({ kind: "shared", memoryKey: "history" }));
  const compile = (overrides: Partial<CompileContextInput> = {}) => memory.compile({
    project, toolId: "codex", mode: "new", prompt: "继续工作", query: "继续工作", ...overrides,
  });
  return { store, project, put, compile, config };
}

test("意图的正文指纹独立于文件 OCC，续聊只在该条内容实际变更后再注入", t => {
  const { put, compile } = fixture(t);
  const path = "intentions/active.yaml";
  const original = "- id: maintain\n  intent: 检查到账\n  trigger: {type: project_open}\n  status: active\n";
  const sibling = "- id: separate\n  intent: 另一项目的任务\n  scope: project:shared~unrelated\n  trigger: {type: project_open}\n  status: active\n";
  put(path, original);
  const sent = compile({ context: { pinIds: ["maintain"] } }).manifest;
  assert.equal(sent.included.find(item => item.id === "maintain")?.etag?.length, 64);
  const legacy = { ...sent, included: sent.included.map(({ fingerprint, ...item }) => item) };
  assert.deepEqual(compile({ mode: "resume", history: [legacy], context: { pinIds: ["maintain"] } }).manifest.included, []);

  const resume = () => compile({ mode: "resume", history: [sent], context: { pinIds: ["maintain"] } }).manifest;
  assert.deepEqual(resume().included, []);
  put(path, original + sibling);
  assert.deepEqual(resume().included, []);
  assert.notEqual(resume().filtered.excluded.find(item => item.id === "maintain")?.etag,
    sent.included.find(item => item.id === "maintain")?.etag);
  put(path, original.replace("检查到账", "检查对账") + sibling);
  assert.deepEqual(resume().included.map(item => item.id), ["maintain"]);
});

test("分叉继承边界前未确认的尝试仅用于提醒，边界后的父尝试不会出现", t => {
  const { store, put, compile } = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 5) });
  const putMemory = (id: string, expired = false) => put(`projects/shared~history/decisions/${id}.md`,
    `---\nid: ${id}\nkind: decision\nscope: project:shared~history\nstatus: active\n${expired ? "valid_until: 2010-01-01T00:00:00Z\n" : ""}---\n${id} 的记录\n`);
  putMemory("before-fork");
  putMemory("after-fork");
  const scope = "codex-scope";
  const parent = { scope, sessionId: "parent", resumeFromAssignmentId: null };
  const freeze = (pinIds: string[]): FreezeContext => draft => compile({ ...draft, context: { pinIds } });
  const { taskId, assignmentId } = store.createTask("project", "codex", "开始", parent);
  assert.equal(store.claim()?.assignmentId, assignmentId);
  store.succeed(assignmentId, "已结束", { id: "parent", scope });
  const uncertain = (id: string) => {
    const { assignmentId } = store.enqueue(taskId, "codex", "尝试执行", null, parent,
      undefined, undefined, undefined, undefined, { freezeContext: freeze([id]) });
    assert.equal(store.claim()?.assignmentId, assignmentId);
    store.setRunning(assignmentId);
    store.recordPromptAttempt(assignmentId);
    store.fail(assignmentId, "结果未返回", false, undefined, "running");
  };
  uncertain("before-fork");
  const source = store.enqueue(taskId, "codex", "尝试恢复", null, parent).assignmentId;
  assert.equal(store.claim()?.assignmentId, source);
  store.fail(source, "需要分叉", false, undefined, "resuming_session");
  const fork = { scope, sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: source };
  const branch = store.enqueue(taskId, "codex", "分叉", null, fork).assignmentId;
  assert.equal(store.claim()?.assignmentId, branch);
  store.beginFork(source, branch);
  store.recordFork(source, branch, "branch");
  store.succeed(branch, "已分叉", { id: "branch", scope });
  uncertain("after-fork");
  const preview = (pins: string[] = []) => store.previewDispatch(taskId, "codex", "继续分支", null,
    { ...parent, sessionId: "branch" }, undefined, undefined, { freezeContext: freeze(pins) }).manifest;
  assert.deepEqual(preview(["before-fork"]).included.map(item => item.id), ["before-fork"]);
  putMemory("after-fork", true);
  assert.ok(!preview().warnings.some(warning => warning.includes("仍可能残留")));
  putMemory("before-fork", true);
  assert.ok(preview().warnings.some(warning => warning.includes("仍可能残留")));
});

test("重启补全旧版记录的发送顺序，不改变历史上下文或已记录的位置", t => {
  const { store, project, compile } = fixture(t);
  const makeAttempt = (instruction: string) => {
    const task = store.createTask(project.id, "codex", instruction, undefined, undefined, undefined, undefined, undefined,
      draft => compile({ ...draft }));
    assert.equal(store.claim()?.assignmentId, task.assignmentId);
    store.setRunning(task.assignmentId);
    store.recordPromptAttempt(task.assignmentId);
    store.fail(task.assignmentId, "未确认的旧执行", false, undefined, "running");
    return task;
  };
  const known = makeAttempt("已标记顺序");
  const fromOld = makeAttempt("降级后只写入时间戳");
  const db = store.memoryWriteDatabase();
  const path = db.location()!;
  const order = "SELECT prompt_attempt_order AS position FROM assignment_contexts WHERE assignment_id = ?";
  const knownOrder = db.prepare(order).get(known.assignmentId)?.position;
  const snapshot = store.assignmentContext(fromOld.taskId, fromOld.assignmentId);
  db.prepare("UPDATE assignment_contexts SET prompt_attempt_order = NULL WHERE assignment_id = ?").run(fromOld.assignmentId);
  const reloaded = new Store(path, false);
  try {
    assert.equal(db.prepare(order).get(known.assignmentId)?.position, knownOrder);
    assert.equal(db.prepare(order).get(fromOld.assignmentId)?.position, Number(knownOrder) + 1);
    assert.deepEqual(reloaded.assignmentContext(fromOld.taskId, fromOld.assignmentId), snapshot);
  } finally { reloaded.close(); }

  // Upgrade the original schema as well. Existing timestamps and snapshots must stay readable.
  db.exec(`
    DROP INDEX assignment_context_prompt_attempt_order;
    ALTER TABLE assignment_contexts DROP COLUMN prompt_attempt_order;
    ALTER TABLE session_forks DROP COLUMN inherited_prompt_attempt_order;
  `);
  const upgraded = new Store(path, false);
  try {
    assert.equal(db.prepare(order).get(fromOld.assignmentId)?.position, 2);
    assert.deepEqual(upgraded.assignmentContext(fromOld.taskId, fromOld.assignmentId), snapshot);
  } finally { upgraded.close(); }
});

test("Dreaming 仅消费开始执行、发送和交付时项目身份一致的结果", async t => {
  const { store, project } = fixture(t);
  const unknown = store.createTask(project.id, "codex", "旧结果");
  store.succeed(unknown.assignmentId, "旧交付原文");
  assert.equal(store.taskDetail(unknown.taskId).assignments[0].result?.text, "旧交付原文");
  const identityA: ProjectIdentity = { key: "shared~history", metadata: { kind: "shared", memoryKey: "history" } };
  const identityB: ProjectIdentity = { key: "shared~other", metadata: { kind: "shared", memoryKey: "other" } };
  let current = identityA;
  let change: "before-prompt" | "after-prompt" | undefined;
  const tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  const push = createPushService(store.push, undefined, async () => { assert.fail("不应发送推送"); });
  const runtime = createDispatchRuntime({
    store, projects: new ProjectCatalog([project], store), push,
    config: { tools, timeoutMs: 2_000 }, log: { warn: () => {} }, approvalEnabled: false,
    isClosing: () => false, isRemoteClosing: () => false, notifyTaskEvent: () => {}, stopAfterStorageFailure: assert.fail,
    memoryProjectIdentity: () => current,
    execute: async (_tool, options) => {
      options.onReady?.();
      if (change === "before-prompt") current = identityB;
      options.onPromptAttempt?.();
      if (change === "before-prompt") current = identityA;
      if (change === "after-prompt") current = identityB;
      return { text: options.prompt };
    },
  });
  t.after(() => push.close());
  const original = store.createTask(project.id, "codex", "A 的原文");
  runtime.schedule();
  await runtime.waitForIdle();
  current = identityB;
  const other = store.createTask(project.id, "codex", "B 的原文");
  runtime.schedule();
  await runtime.waitForIdle();
  change = "after-prompt";
  current = identityA;
  const changed = store.createTask(project.id, "codex", "执行中换仓库的原文");
  runtime.schedule();
  await runtime.waitForIdle();
  assert.equal(store.taskDetail(changed.taskId).assignments[0].result?.text, "执行中换仓库的原文");
  change = "before-prompt";
  current = identityA;
  const restored = store.createTask(project.id, "codex", "发送时换仓、交付前换回的原文");
  runtime.schedule();
  await runtime.waitForIdle();
  assert.equal(store.taskDetail(restored.taskId).assignments[0].result?.text, "发送时换仓、交付前换回的原文");
  assert.deepEqual(store.memoryDeliveryEvidence(0).map(item => [item.resultId, item.text, item.projectIdentity]), [
    [store.taskDetail(original.taskId).assignments[0].result?.resultId, "A 的原文", identityA],
    [store.taskDetail(other.taskId).assignments[0].result?.resultId, "B 的原文", identityB],
  ]);
  assert.deepEqual(store.memoryTask(original.taskId)?.assignments[0].projectIdentity, identityA);
  assert.deepEqual(store.memoryTask(other.taskId)?.assignments[0].projectIdentity, identityB);
  assert.equal(store.memoryTask(changed.taskId)?.assignments[0].projectIdentity, undefined);
  assert.equal(store.memoryTask(restored.taskId)?.assignments[0].projectIdentity, undefined);
});

test("旧派发只复用已有的发送或交付归属证明", t => {
  const { store, project, compile } = fixture(t);
  const identity = getProjectIdentity(project, store.memoryIdentity().workstationUuid);
  const freeze: FreezeContext = draft => compile({ ...draft });
  const { taskId, assignmentId } = store.createTask(project.id, "codex", "冻结后未发送",
    undefined, undefined, undefined, undefined, undefined, freeze);
  assert.equal(store.claim()?.assignmentId, assignmentId);
  store.fail(assignmentId, "未发送前中断", false, undefined, "starting");
  const sent = store.enqueue(taskId, "codex", "已尝试发送", null, undefined,
    undefined, undefined, undefined, undefined, { freezeContext: freeze }).assignmentId;
  assert.equal(store.claim()?.assignmentId, sent);
  store.recordPromptAttempt(sent);
  store.fail(sent, "发送后失败", false, undefined, "running");
  const delivered = store.enqueue(taskId, "codex", "有交付证明", null).assignmentId;
  assert.equal(store.claim()?.assignmentId, delivered);
  store.succeed(delivered, "交付原文", undefined, undefined, undefined, undefined, undefined, identity);
  store.memoryWriteDatabase().prepare("DELETE FROM assignment_memory_projects WHERE assignment_id = ?").run(delivered);
  assert.deepEqual(store.memoryTask(taskId)?.assignments.map(item => item.projectIdentity), [undefined, identity, identity]);
});

test("同目录换仓后实际派发只挂载同仓 L1，归属不明的旧观察仍可只读查阅", async t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-l1-project-"));
  const cwd = join(directory, "repo");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "https://git.example/acme/repo-a.git");
  const databasePath = join(directory, "tasks.sqlite");
  const memoryRoot = join(directory, "memory");
  const prompts: string[] = [];
  let app: ReturnType<typeof createApp> | undefined;
  let origin: string;
  t.after(async () => {
    await app?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const legacyStore = new Store(databasePath, false);
  const first = legacyStore.createTask("project", "fixture", "历史目标");
  assert.equal(legacyStore.claim()?.assignmentId, first.assignmentId);
  legacyStore.fail(first.assignmentId, "旧记录无证明", false, undefined, "running");
  legacyStore.close();

  async function start(enabled = true) {
    app = createApp({
      port: 0, databasePath, timeoutMs: 2000, memory: { enabled, root: memoryRoot }, webRoot: directory,
      projects: [{ id: "project", name: "测试项目", cwd }],
      tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [] }],
      pushNotifications: false,
    }, { execute: async (_tool, options) => {
      if (options.prompt.endsWith("A 初始化异常")) throw new ToolFailure("A 仓初始化出错", false, "starting");
      options.onReady?.();
      options.onPromptAttempt?.();
      prompts.push(options.prompt);
      if (options.prompt.endsWith("B 当前轮失败")) throw new ToolFailure("B 仓发生异常", false, "running");
      return { text: "完成", deliveryEvidence: { tests: [], files: ["b-proof.ts"], truncated: false } };
    } });
    origin = await app.listen({ port: 0, host: "127.0.0.1" });
  }
  const taskPath = `/api/tasks/${first.taskId}`;
  async function enqueue(instruction: string, contextEnabled: boolean | null, expectedState: string) {
    const response = await fetch(origin + taskPath + "/assignments" + (contextEnabled === null ? "" : "/context"), {
      method: "POST", headers: { "Idempotency-Key": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({ toolId: "fixture", instruction, ...(contextEnabled === null ? {} : { context: { enabled: contextEnabled } }) }),
    });
    const payload = await response.json();
    assert.equal(response.status, 201, JSON.stringify(payload));
    const { assignmentId } = payload;
    for (let tries = 0; tries < 50; tries++) {
      const { assignments } = await (await fetch(origin + taskPath)).json();
      const current = assignments.find(item => item.assignmentId === assignmentId);
      if (current?.state === expectedState) return assignmentId;
      await delay(10);
    }
    assert.fail(`派发未进入 ${expectedState}：${instruction}`);
  }
  await start();
  await enqueue("A 初始化异常", null, "failed");
  git("remote", "set-url", "origin", "https://git.example/acme/repo-b.git");
  await enqueue("B 当前轮失败", true, "failed");
  assert.doesNotMatch(prompts.at(-1)!, /旧记录无证明|A 仓初始化出错/u);
  await app!.close();
  await start(false);
  await enqueue("关闭记忆的 B 普通派发", null, "succeeded");
  await app!.close();
  const disabledStore = new Store(databasePath, false);
  assert.deepEqual(disabledStore.memoryDeliveryEvidence(0), []);
  disabledStore.close();
  await start();
  const next = await enqueue("B 下一轮", true, "succeeded");
  const body = prompts.at(-1)!;
  assert.match(body, /B 仓发生异常/u);
  assert.match(body, /b-proof\.ts/u);
  assert.doesNotMatch(body, /旧记录无证明|A 仓初始化出错/u);
  const frozen = await (await fetch(origin + taskPath + `/assignments/${next}/context`)).json();
  assert.equal(frozen.compiledPrompt, body);
  const readOnly = await (await fetch(origin + `/api/memory/tasks/${first.taskId}/state`)).json();
  assert.deepEqual(readOnly.failedAttempts.map(item => item.error), ["旧记录无证明", "A 仓初始化出错", "B 仓发生异常"]);
});

test("Dreaming 忽略没有冻结归属证明的历史缓冲批次", async t => {
  const { store, config } = fixture(t);
  const db = store.memoryWriteDatabase();
  db.prepare("UPDATE memory_dream_state SET batch = ?, requested = 1 WHERE singleton = 1")
    .run(JSON.stringify({ through: 20, proposals: [{ proposalId: "old" }], manual: true }));
  const published = [];
  let scans = 0;
  const dream = new Dreamer({ db, workstationUuid: store.memoryIdentity().workstationUuid,
    config: { ...config.dreaming, enabled: true }, evidence: () => { scans++; return []; },
    isIdle: () => false, onError: assert.fail, publish: proposal => published.push(proposal) });
  dream.wake();
  await dream.close();
  assert.deepEqual(published, []);
  assert.equal(scans, 1);
  assert.equal(db.prepare("SELECT through_revision AS through FROM memory_dream_state").get()?.through, 0);
});

test("Dreaming 恢复旧待发布批次时移除未核实路径并持久化升级", async t => {
  const { store, config } = fixture(t);
  const db = store.memoryWriteDatabase();
  const workstationUuid = store.memoryIdentity().workstationUuid;
  const content = "---\nid: dream-old\npaths: [src/other-project.ts]\ntags: [保留标签]\n---\n# 原始提案\n\n正文。\n";
  const proposal = { requestId: "old-request", proposalId: "dream-old", sourceWorkstationUuid: workstationUuid,
    path: "projects/shared~mine/facts/dream-old.md", content,
    evidenceRefs: [`wr://${workstationUuid}/result/a#chars=0-1`], createdAt: "2026-01-01T00:00:00.000Z" };
  db.prepare("UPDATE memory_dream_state SET batch = ?, requested = 1 WHERE singleton = 1")
    .run(JSON.stringify({ schemaVersion: 2, through: 20, proposals: [proposal], manual: true }));
  const state = db.prepare("SELECT batch, requested, through_revision AS through FROM memory_dream_state");
  const options = { db, workstationUuid, config: { ...config.dreaming, enabled: true },
    evidence: () => assert.fail("恢复不应重新扫描或请求模型"), isIdle: () => false, onError: assert.fail };
  const published: typeof proposal[] = [];
  const attempt = new Dreamer({ ...options, publish: candidate => {
    published.push(candidate);
    throw new Error("模拟发布中断");
  }, onError: () => {} });
  attempt.wake();
  await attempt.close();

  const [upgraded] = published;
  assert.ok(upgraded);
  const { requestId, content: upgradedContent, ...identity } = upgraded;
  const { requestId: oldRequestId, content: oldContent, ...oldIdentity } = proposal;
  assert.notEqual(requestId, oldRequestId);
  assert.deepEqual(identity, oldIdentity);
  assert.deepEqual(splitMemoryMarkdown(upgradedContent), {
    metadata: { id: "dream-old", tags: ["保留标签"] }, body: splitMemoryMarkdown(oldContent).body,
  });
  assert.deepEqual(JSON.parse(String(state.get()?.batch)), {
    schemaVersion: 3, through: 20, proposals: [upgraded], manual: true,
  });

  const resumed = new Dreamer({ ...options, publish: candidate => published.push(candidate) });
  resumed.wake();
  await resumed.close();
  assert.deepEqual(published, [upgraded, upgraded]);
  assert.deepEqual({ ...state.get() }, { batch: null, requested: 0, through: 20 });
});

test("相同预览原文在换仓后具有不同摘要", t => {
  const { store, project, put, compile } = fixture(t);
  const cwd = project.cwd;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/example/first.git");
  const repository = { ...project, memoryKey: undefined };
  put("system/USER.md", "只含共同规则。");
  const preview = compile({ project: repository });
  git("remote", "set-url", "origin", "https://github.com/example/second.git");
  const updated = compile({ project: repository });
  assert.equal(updated.compiledPrompt, preview.compiledPrompt);
  assert.notEqual(updated.previewDigest, preview.previewDigest);
  assert.notEqual(getProjectIdentity(repository, store.memoryIdentity().workstationUuid).key, preview.projectProof?.key);
});

test("项目记忆元数据失配后，跟进仍冻结全局和指令并跳过项目 L1", t => {
  const { store, project, put, compile } = fixture(t);
  const first = store.createTask(project.id, "codex", "首次尝试");
  assert.equal(store.claim()?.assignmentId, first.assignmentId);
  store.fail(first.assignmentId, "原项目的失败记录", false, undefined, "running");
  put("system/USER.md", "全局公约");
  put("projects/shared~history/project.meta.json", JSON.stringify({ kind: "shared", memoryKey: "other" }));
  const { assignmentId } = store.enqueue(first.taskId, "codex", "用户明确的跟进指令", null, undefined,
    undefined, undefined, undefined, undefined, { freezeContext: draft => compile(draft) });
  const snapshot = store.assignmentContext(first.taskId, assignmentId)!;
  assert.match(snapshot.compiledPrompt, /全局公约[\s\S]*用户明确的跟进指令/);
  assert.doesNotMatch(snapshot.compiledPrompt, /原项目的失败记录/);
  assert.ok(snapshot.manifest.warnings.some(warning => warning.includes("身份冲突")));
  assert.equal(store.frozenContextForExecution(assignmentId)?.unverifiedProjectMemory, false);
});

test("入队后换仓，项目快照和无归属证明的旧项目快照均在工具启动前拒发", async t => {
  const { store, project, put, compile } = fixture(t);
  const cwd = project.cwd;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/example/first.git");
  const repository = { ...project, memoryKey: undefined };
  const identityA = getProjectIdentity(repository, store.memoryIdentity().workstationUuid);
  const dir = `projects/${identityA.key}`;
  put(dir + "/project.meta.json", JSON.stringify(identityA.metadata));
  put(dir + "/decisions/private.md", `---\nid: private\nkind: decision\nscope: project:${identityA.key}\nstatus: active\n---\n旧仓库私有信息。\n`);
  const enqueue = (instruction: string, freeze?: FreezeContext) => store.command("owner", instruction, "/api/tasks",
    { instruction }, () => ({ status: 201, body: store.createTask(project.id, "codex", instruction,
      undefined, undefined, undefined, undefined, undefined, freeze) })).body as { taskId: string; assignmentId: string };
  const freeze = (draft: Parameters<FreezeContext>[0]) => compile({
    ...draft, project: repository, context: { pinIds: ["private"] },
  });
  const scoped = enqueue("已冻结的新快照", freeze);
  const legacy = enqueue("无证明的旧快照", draft => {
    const { projectProof, ...snapshot } = freeze(draft);
    return snapshot;
  });
  const plain = enqueue("不带记忆的原有入口");
  git("remote", "set-url", "origin", "https://github.com/example/second.git");
  const tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  const push = createPushService(store.push, undefined, async () => { assert.fail("不应发送推送"); });
  const calls: string[] = [];
  const runtime = createDispatchRuntime({
    store, projects: new ProjectCatalog([repository], store), push,
    config: { tools, timeoutMs: 2_000 }, log: { warn: () => {} }, approvalEnabled: false,
    isClosing: () => false, isRemoteClosing: () => false, notifyTaskEvent: () => {}, stopAfterStorageFailure: assert.fail,
    memoryProjectIdentity: value => getProjectIdentity(value, store.memoryIdentity().workstationUuid),
    execute: async (_tool, options) => { calls.push(options.prompt); return { text: "原有入口成功" }; },
  });
  t.after(() => push.close());
  runtime.schedule();
  await runtime.waitForIdle();
  assert.deepEqual(calls, ["不带记忆的原有入口"]);
  assert.equal(store.taskDetail(plain.taskId).assignments[0].result?.text, "原有入口成功");
  for (const { taskId, assignmentId } of [scoped, legacy]) {
    const item = store.taskDetail(taskId).assignments[0];
    assert.equal(item.state, "failed");
    assert.match(item.error ?? "", /重新预览/);
    assert.equal(item.failureStage, "starting");
    const snapshot = store.assignmentContext(taskId, assignmentId);
    assert.match(snapshot!.compiledPrompt, /旧仓库私有信息/);
    assert.equal(snapshot!.sendStatus, "frozen");
  }
});

test("真实 ACP 建会期间换仓，冻结正文停在发送边界前", { timeout: 8_000 }, async t => {
  const { store, project, put, compile } = fixture(t);
  const { cwd } = project;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/example/first.git");
  const repository = { ...project, memoryKey: undefined };
  const identity = getProjectIdentity(repository, store.memoryIdentity().workstationUuid);
  put(`projects/${identity.key}/project.meta.json`, JSON.stringify(identity.metadata));
  put(`projects/${identity.key}/CONVENTIONS.md`, "原始仓库公约");
  const { taskId, assignmentId } = store.createTask(repository.id, "codex", "执行业务请求", undefined,
    undefined, undefined, undefined, undefined, draft => compile({ ...draft, project: repository }));

  const sessionStarted = join(cwd, "session-started");
  const continueSession = join(cwd, "continue-session");
  const promptReceived = join(cwd, "prompt-received");
  const tool = { id: "codex", name: "Fixture", command: process.execPath, args: ["--input-type=module", "-e", `
    import { existsSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    import { setTimeout as delay } from 'node:timers/promises';
    const reply = (request, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      if (request.method === 'initialize') reply(request, { protocolVersion: 1, agentCapabilities: {} });
      if (request.method === 'session/new') {
        writeFileSync(${JSON.stringify(sessionStarted)}, 'yes');
        while (!existsSync(${JSON.stringify(continueSession)})) await delay(10);
        reply(request, { sessionId: 'fixture-session' });
      }
      if (request.method === 'session/prompt') {
        writeFileSync(${JSON.stringify(promptReceived)}, JSON.stringify(request.params.prompt));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fixture-session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已交付' } } } }));
        reply(request, { stopReason: 'end_turn' });
      }
    }
  `] };
  const push = createPushService(store.push, undefined, async () => { assert.fail("不应发送推送"); });
  t.after(() => push.close());
  const runtime = createDispatchRuntime({
    store, projects: new ProjectCatalog([repository], store), push,
    config: { tools: [tool], timeoutMs: 3_000 }, log: { warn: () => {} }, approvalEnabled: false,
    isClosing: () => false, isRemoteClosing: () => false, notifyTaskEvent: () => {}, stopAfterStorageFailure: assert.fail,
    execute: runTool,
    memoryProjectIdentity: value => getProjectIdentity(value, store.memoryIdentity().workstationUuid),
  });
  runtime.schedule();
  try {
    for (let attempts = 0; attempts < 150 && !existsSync(sessionStarted); attempts++) await delay(10);
    assert.ok(existsSync(sessionStarted), "工具应已收到建会请求");
    git("remote", "set-url", "origin", "https://github.com/example/second.git");
  } finally {
    writeFileSync(continueSession, "yes");
    await runtime.waitForIdle();
  }
  assert.equal(existsSync(promptReceived), false);
  const assignment = store.taskDetail(taskId).assignments[0];
  assert.equal(assignment.state, "failed");
  assert.equal(assignment.failureStage, "configuring_session");
  assert.match(assignment.error ?? "", /重新预览/);
  const snapshot = store.assignmentContext(taskId, assignmentId)!;
  assert.equal(snapshot.promptAttemptedAt, null);
  assert.equal(snapshot.sendStatus, "frozen");
  assert.match(snapshot.compiledPrompt, /原始仓库公约/);
});
