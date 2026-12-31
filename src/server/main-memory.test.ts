import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { link, mkdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createApp, loadConfig } from "./main.ts";
import { eventSnapshot, fixture, gatewayFixture, gatewayJson, launch, readState, readWorkspaceBinding, relayWorkspace, remoteRequests, requests, reservePort, screenshot, screenshotPath, tlsFixture, tools } from "./main.test-fixture.ts";

test("六个版本化入口冻结预览原文，续聊及分叉只发送变化的记忆", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const root = join(directory, "memory");
  const projectKey = "shared~context-test";
  config.memory = { enabled: true, root, readOnly: true };
  config.projects[0].memoryKey = "context-test";
  config.tools = [{ ...tools[0], id: "codex" }];
  const project = join(root, "projects", projectKey);
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(project, { recursive: true });
  const rule = join(root, "system", "USER.md");
  const preservedTime = new Date("2026-01-01T00:00:00Z");
  await writeFile(rule, "工作公约甲\n");
  await utimes(rule, preservedTime, preservedTime);
  await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "context-test" }));
  await writeFile(join(project, "INDEX.md"), "# 项目记忆索引\n\n- topics/receipts.md：增量核对事务回执\n");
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
    assert.match(first.snapshot.compiledPrompt, /工作公约乙[\s\S]*增量核对事务回执[\s\S]*初始目标/);
    await writeFile(rule, "工作公约丙\n");
    assert.equal((await service.request("/api/tasks/context", first.payload, "first")).status, 201);
    assert.equal(seen.length, 1);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const detail = await (await service.request(`/api/tasks/${first.taskId}`)).json();
    const recent = await submit(path + "/recent/context", { toolId: "codex", instruction: "续聊这轮",
      resumeFromAssignmentId: first.assignmentId, expectedTaskVersion: detail.version,
      context: {} }, "recent", 1);
    assert.match(recent.snapshot.compiledPrompt, /增量上下文更新[\s\S]*工作公约丙/);
    assert.doesNotMatch(recent.snapshot.compiledPrompt, /增量核对事务回执/);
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
    await writeFile(join(project, "INDEX.md"), "# 项目记忆索引\n\n- topics/fork.md：分叉增量证据\n");
    const fork = await submit(path + "/fork/context", { toolId: "codex", instruction: "复制后继续",
      forkFromAssignmentId: failed.assignmentId, context: {} }, "fork", 6);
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

test("静态路由遮蔽记忆和备份的文件别名", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const webRoot = join(directory, "web");
  const root = join(webRoot, "memory");
  config.webRoot = webRoot;
  config.memory = { enabled: true, readOnly: true, root };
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
    for (const path of ["memory/system/USER.md", "memory-alias.txt", "backup-alias.txt"]) {
      assert.equal((await service.request(`/${path}`)).status, 404, path);
    }
    assert.equal(await (await service.request("/public.txt")).text(), "公开资源");
  } finally { await service.close(); }
});

test("记忆页的 git 变慢时，其他请求和实时流照常推进，期间归档的项目不再关联", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const root = join(directory, "memory");
  config.memory = { root };
  const repository = join(directory, "repository");
  await mkdir(repository);
  await mkdir(join(root, "system"), { recursive: true });
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
    { encoding: "utf8" }).trim();
  git(repository, "init", "-q");
  git(repository, "remote", "add", "origin", "https://github.com/owner/repository.git");
  await writeFile(join(root, "system", "USER.md"), "规则\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "不应返回的提交说明");
  await writeFile(join(root, "system", "draft.md"), "草稿\n");
  const service = await launch(config);
  t.after(() => service.close());
  const { projectId } = await (await service.request("/api/project-management/projects", { cwd: repository }, "add",
    { origin: service.host })).json();
  const { files, projectKey } = await (await service.request(`/api/memory/files?projectId=${projectId}`)).json();
  assert.match(projectKey, /^git~/);
  const path = files.find((file: { name: string }) => file.name === "gotchas.md").path;
  assert.equal((await service.request("/api/memory/file", { path, projectId, content: "- 记录\n", expectedEtag: null }, "save")).status, 200);
  const changes = async () => (await (await service.request("/api/memory/changelog")).json()).changes;
  assert.equal((await changes())[0].projectId, projectId);
  const { status, log, available } = await (await service.request("/api/memory/git")).json();
  assert.equal(available, true);
  assert.match(status, /\?\? system\/draft\.md/);
  assert.match(log, /^[a-f\d]+ \d{4}-\d\d-\d\d$/);

  // Every later git waits for the release file.
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(directory, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "git"), `#!/bin/sh\necho >> "${directory}/started"\nwhile [ ! -e "${directory}/release" ]; do sleep 0.01; done\nexec "${real}" "$@"\n`,
    { mode: 0o755 });
  await writeFile(join(directory, "release"), "");
  execFileSync(join(bin, "git"), ["--version"]);
  execFileSync("rm", [join(directory, "release"), join(directory, "started")]);
  const { PATH } = process.env;
  process.env.PATH = bin + delimiter + PATH;
  t.after(() => { process.env.PATH = PATH; });
  const settled: string[] = [];
  const slow = [changes().finally(() => settled.push("changes")),
    service.request("/api/memory/git").then(response => response.json()).finally(() => settled.push("git"))];
  for (const deadline = Date.now() + 2_500; ((await readFile(join(directory, "started"), "utf8").catch(() => "")).length < 2);) {
    assert.ok(Date.now() < deadline, "未启动 git");
    await delay(5);
  }
  assert.deepEqual(await (await service.request("/api/health")).json(), { status: "ready" });
  assert.equal((await service.request("/api/memory/overview")).status, 200);
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "实时" }, "task")).json();
  assert.ok(await eventSnapshot(service, taskId));
  assert.equal((await service.request(`/api/project-management/projects/${projectId}`, { archived: true }, "archive",
    { origin: service.host })).status, 200);
  assert.deepEqual(settled, []);
  await writeFile(join(directory, "release"), "");
  const [listed, memoryGit] = await Promise.all(slow);
  assert.equal(listed[0].projectKey, projectKey);
  assert.equal(listed[0].projectId, null);
  assert.equal(memoryGit.status, status);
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
    assert.equal((await (await service.request("/api/memory/overview")).json()).writable, true);
    assert.equal("git" in remoteOverview, false);
    assert.equal((await connect("/api/memory/git")).status, 401);
    assert.deepEqual(await (await authenticated("/api/memory/git")).json(), { available: false, status: "", log: "" });
    for (const path of ["file", "changelog/item/revert", "dream"]) {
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
    const edit = { path: "system/USER.md", content: "# 个人铁律\n\n保持最小改动\n", expectedEtag: null };
    const localWrite = await service.request("/api/memory/file", edit, "edit");
    assert.equal(localWrite.status, 200);
    const saved = await localWrite.json();
    assert.deepEqual(await (await service.request("/api/memory/file", edit, "edit")).json(), saved);
    assert.equal((await service.request("/api/tasks/context", input, "edit")).status, 409);
    const stale = await service.request("/api/memory/file", { ...edit, content: "覆盖" }, "stale-edit");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "MEMORY_FILE_CHANGED");
    const remoteRead = await authenticated("/api/memory/file?path=system%2FUSER.md");
    assert.equal((await remoteRead.json()).content, edit.content);
    const { changes } = await (await authenticated("/api/memory/changelog")).json();
    assert.deepEqual(changes.map((change: { actor: string; laterChanges: number }) => [change.actor, change.laterChanges]), [["user", 0]]);
    const reverted = await service.request(`/api/memory/changelog/${changes[0].id}/revert`, {}, "revert");
    assert.equal(reverted.status, 200);
    assert.equal((await (await service.request("/api/memory/file?path=system%2FUSER.md")).json()).etag, null);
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
    const input = { ...base, instruction: "后续派发", context: {} };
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
      "/api/context/preview", "/api/memory/file", "/api/memory/dream"]) {
      const response = await service.request(path, path === "/api/memory/file" ? { path: "system/USER.md", content: "旧工作机编辑", expectedEtag: null } : input, "stale", stale);
      assert.equal(response.status, 409, path);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    using check = new DatabaseSync(target.databasePath, { readOnly: true });
    assert.equal(check.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 0);
    assert.equal(check.prepare("SELECT count(*) AS count FROM memory_changelog").get()?.count, 0);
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
  const received: [string, string | undefined][] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    received.push([request.url!, request.headers["x-windrose-expected-workstation"] as string | undefined]);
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
    const versionsPath = "/w/pc/api/tasks/versions?" + new URLSearchParams({ ids: taskIds.join(",") });
    const versions = await local.request(versionsPath, undefined, undefined, targetHeaders);
    const changelogPath = "/w/pc/api/memory/changelog";
    const revertPath = `${changelogPath}/existing/revert`;
    const changelog = await local.request(changelogPath, undefined, undefined, targetHeaders);
    const revert = await local.request(revertPath, {}, "revert", { ...targetHeaders, origin: local.host });
    for (const response of [get, post, sidebar, versions, changelog, revert]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    assert.deepEqual(received, [["/w/pc/api/commands/existing", uuid], [path, uuid], [sidebarPath, uuid],
      [versionsPath, uuid], [changelogPath, uuid], [revertPath, uuid]]);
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

test("后台整编在空闲时更新项目记忆，重启后不重复处理，新会话挂载新索引", { timeout: 15_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  config.projects[0].memoryKey = "consolidate-http";
  const requests: Record<string, any>[] = [];
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = JSON.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")).messages[1].content);
    requests.push(input);
    gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify("index" in input
      ? { affected: ["gotchas.md"], newTopic: null, reason: "有环境暗坑" }
      : { operations: [{ op: "upsert", target: "gotchas.md", content: "## 测试\n- 端口 4317 常被占用", summary: "记录端口占用" }] }) } }] });
  });
  config.memory = { root: join(cwd, "memory"), dreaming: { enabled: true, provider: "openai-compatible", idleMinutes: 0.001,
    baseUrl: provider + "/v1", model: "fixture" } };
  const execute = async (_tool: unknown, options: { cwd: string; onPromptAttempt?: (cwd: string) => void }) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: "测试时发现端口 4317 被占用。" };
  };
  let service = await launch(config, { execute });
  const changes = async () => (await (await service.request("/api/memory/changelog")).json()).changes;
  try {
    const sent = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "跑测试" }, "deliver");
    await readState(service, (await sent.json()).taskId, 0, "succeeded");
    const deadline = Date.now() + 6_000;
    while (!(await changes()).length && Date.now() < deadline) await delay(50);
    const [change] = await changes();
    assert.equal(change.actor, "consolidator");
    assert.equal(change.summary, "记录端口占用");
    assert.equal(requests.length, 2);
    assert.equal(requests[0].signals[0].text, "测试时发现端口 4317 被占用。");
    await service.close();
    service = await launch(config, { execute });
    await delay(1_500);
    assert.equal(requests.length, 2);
    const preview = await (await service.request("/api/context/preview", { target: "/api/tasks/context",
      input: { projectId: "test", toolId: "one", instruction: "继续", context: {} } })).json();
    assert.match(preview.compiledPrompt, /后台归纳，仅供参考[\s\S]*端口 4317 常被占用/);
    assert.deepEqual(preview.manifest.included.map((item: { id: string }) => item.id), ["INDEX"]);
  } finally { await service.close(); }
});
