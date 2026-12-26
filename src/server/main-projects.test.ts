import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { link, mkdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createApp, loadConfig } from "./main.ts";
import { Store } from "./store.ts";
import { assistantProjectId } from "./assistant-workspace.ts";
import { directoryVolumeUuid } from "../tools/volume-uuid.ts";
import { type ToolOptions } from "../tools/adapter.ts";
import { fixture, launch, projectManagement, projectRegistrations, readState, tools } from "./main.test-fixture.ts";

test("项目额外目录持久化，新建和历史续聊发送当前完整目录", async t => {
  const fixtureConfig = await fixture(t);
  const root = fixtureConfig.projects[0]!.cwd;
  const cwd = join(root, "managed");
  const shared = join(root, "shared");
  const docs = join(root, "docs");
  const alias = join(root, "shared-alias");
  const wire = join(root, "acp.jsonl");
  const handshakeGate = join(root, "handshake-gate");
  const handshakeReady = join(root, "handshake-ready");
  const filename = join(root, "workstation.json");
  await Promise.all([cwd, shared, docs].map(path => mkdir(path)));
  await symlink(shared, alias);
  const agent = String.raw`
    import { appendFileSync, existsSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as wait } from "node:timers/promises";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") {
        const [gate, ready, profile] = process.argv.slice(2);
        if (existsSync(gate)) {
          writeFileSync(ready, "waiting");
          while (existsSync(gate)) await wait(10);
        }
        reply({ protocolVersion: 1, agentCapabilities: {
          sessionCapabilities: { resume: {}, ...(profile === "legacy" ? {} : { additionalDirectories: {} }) },
        } });
      }
      if (method === "session/new" || method === "session/resume") {
        appendFileSync(process.argv[1], JSON.stringify({ method, params, processCwd: process.cwd() }) + "\n");
        reply(method === "session/new" ? { sessionId: "local" } : {});
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已执行" },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const args = ["--input-type=module", "-e", agent, wire, handshakeGate, handshakeReady];
  await writeFile(filename, JSON.stringify({ ...fixtureConfig, port: 4317,
    projects: [{ id: "test", name: "配置项目", cwd: ".", additionalDirectories: ["docs"] }],
    tools: [{ ...tools[0], args }, { ...tools[1], args: [...args, "legacy"] }],
  }));
  const config = loadConfig(filename);
  assert.deepEqual(config.projects[0]?.additionalDirectories, [docs]);
  const sessionRequests = async () => (await readFile(wire, "utf8")).trim().split("\n").map(line => JSON.parse(line));

  {
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TABLE project_registrations (
      id TEXT PRIMARY KEY, name TEXT, cwd TEXT, archived INTEGER NOT NULL DEFAULT 0, directory_identity TEXT
    );
    INSERT INTO project_registrations (id, name) VALUES ('test', '旧库保留名称');`);
  }

  let projectId: string;
  let task: { taskId: string; assignmentId: string };
  const first = await launch(config);
  try {
    const origin = { origin: first.host };
    for (const [index, additionalDirectories] of [cwd, ["shared"], [cwd], [shared, alias]].entries()) {
      const invalid = await first.request(projectRegistrations, { cwd, additionalDirectories }, `invalid-${index}`, origin);
      assert.equal(invalid.status, 400);
    }
    const created = await first.request(projectRegistrations, { cwd, additionalDirectories: [alias] }, "multi-project", origin);
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const response = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "新开" }, "multi-new");
    assert.equal(response.status, 201);
    task = await response.json();
    await readState(first, task.taskId, 0, "succeeded");
  } finally { await first.close(); }

  using db = new DatabaseSync(config.databasePath);
  const registration = db.prepare("SELECT directory_identity,volume_uuid,additional_directories FROM project_registrations WHERE id=?");
  const beforeRestart = registration.get(projectId!)!;
  db.prepare(`UPDATE project_registrations SET volume_uuid=NULL,
    additional_directories=json_remove(additional_directories, '$[0].volumeUuid') WHERE id=?`).run(projectId!);
  const second = await launch(config);
  try {
    assert.deepEqual(registration.get(projectId!), beforeRestart);
    const origin = { origin: second.host };
    const catalog = await (await second.request(projectManagement)).json();
    assert.equal(catalog.additionalDirectoriesSupported, true);
    assert.equal(catalog.projects[0]?.name, "旧库保留名称");
    assert.deepEqual(catalog.projects.map(({ cwd, additionalDirectories }) => [cwd, additionalDirectories]),
      [[root, [docs]], [cwd, [shared]]]);
    const editPath = `${projectRegistrations}/${projectId!}`;
    assert.equal((await second.request(editPath, { additionalDirectories: [docs, shared] }, "multi-edit", origin)).status, 200);
    // Simulate a remount after editing. The first resume must send both directories
    // to the adapter without rewriting the binding in a read-only list request.
    const original = registration.get(projectId!)!;
    const uuid = directoryVolumeUuid(cwd);
    if (uuid && (await stat(cwd, { bigint: true })).birthtimeNs > 0n) {
      assert.equal(original.volume_uuid, uuid);
      const extras = JSON.parse(String(original.additional_directories));
      const stale = (identity: string) => identity.replace(/^\d+/, device => String(BigInt(device) + 1n));
      for (const binding of extras) {
        assert.equal(binding.volumeUuid, uuid);
        binding.identity = stale(binding.identity);
      }
      const primary = stale(String(original.directory_identity));
      db.prepare("UPDATE project_registrations SET directory_identity=?, additional_directories=? WHERE id=?")
        .run(primary, JSON.stringify(extras), projectId!);
      const observe = t.mock.method(realpathSync, "native");
      try {
        const projects = (await (await second.request(projectManagement)).json()).projects;
        const project = projects.find(item => item.id === projectId);
        assert.equal(project.directoryUnavailable, undefined);
        assert.equal(project.directoryConfirmationToken, undefined);
        assert.equal(project.volumeUuid, undefined);
        assert.deepEqual(project.additionalDirectories, [docs, shared]);
        assert.equal(observe.mock.calls.filter(call => [docs, shared].includes(call.arguments[0])).length, 0);
      } finally { observe.mock.restore(); }
      assert.equal(registration.get(projectId!)!.directory_identity, primary);
    }
    const response = await second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "继续",
    }, "multi-resume");
    assert.equal(response.status, 201);
    await readState(second, task!.taskId, 1, "succeeded");
    assert.deepEqual(registration.get(projectId!), original);
    assert.deepEqual(await sessionRequests(), [
      { method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [], additionalDirectories: [shared] } },
      { method: "session/resume", processCwd: cwd, params: { cwd, mcpServers: [], sessionId: "local", additionalDirectories: [docs, shared] } },
    ]);
    await rename(shared, join(root, "old-shared"));
    await mkdir(shared);
    const managementAfterReplacement = await (await second.request(projectManagement)).json();
    assert.equal(managementAfterReplacement.projects.find(project => project.id === projectId).unavailableAdditionalDirectories, undefined);
    const send = async (toolId: string) => {
      const response = await second.request("/api/tasks", { projectId, toolId, instruction: "额外目录被替换" }, toolId + "-replaced");
      assert.equal(response.status, 201);
      return (await response.json()).taskId;
    };
    const failed = await readState(second, await send("one"), 0, "failed");
    assert.match(failed.error, /额外目录不可用或已变化/);
    assert.match(failed.error, /编辑额外目录.*移除失配路径并保存，核对后重新添加/);
    await readState(second, await send("two"), 0, "succeeded");
    assert.deepEqual((await sessionRequests()).slice(2), [{ method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [] } }]);
    assert.equal((await second.request(editPath, { additionalDirectories: [] }, "multi-clear", origin)).status, 200);
    const updated = await (await second.request(projectManagement)).json();
    assert.equal(updated.projects.find(project => project.id === projectId).additionalDirectories, undefined);
    const cleared = await second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "清空后继续",
    }, "multi-resume-cleared");
    assert.equal(cleared.status, 201);
    await readState(second, task!.taskId, 2, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1), {
      method: "session/resume", processCwd: cwd, params: { cwd, mcpServers: [], sessionId: "local" },
    });
    const editDuringHandshake = async (dispatch: () => Promise<Response>, paths: string[], key: string) => {
      await writeFile(handshakeGate, "hold");
      try {
        const dispatched = await dispatch();
        assert.equal(dispatched.status, 201);
        for (let attempt = 0; attempt < 80; attempt++) {
          if (await stat(handshakeReady).catch(() => undefined)) break;
          await delay(20);
        }
        assert.ok(await stat(handshakeReady));
        assert.equal((await second.request(editPath, { additionalDirectories: paths }, key, origin)).status, 200);
        return await dispatched.json();
      } finally {
        await rm(handshakeGate, { force: true });
        await rm(handshakeReady, { force: true });
      }
    };
    await editDuringHandshake(() => second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "握手期间添加目录",
    }, "resume-while-editing"), [docs], "add-during-handshake");
    await readState(second, task!.taskId, 3, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1)?.params.additionalDirectories, [docs]);
    const late = await editDuringHandshake(() => second.request("/api/tasks", {
      projectId, toolId: "one", instruction: "握手期间移除目录",
    }, "new-while-editing"), [], "clear-during-handshake");
    await readState(second, late.taskId, 0, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1), { method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [] } });
  } finally { await second.close(); }
});

test("项目登记保留配置 ID，目录去重，改名与归档重启后仍生效", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const managedDirectory = join(root, "工作目录 ");
  const alias = join(root, "链接目录");
  const configuredAlias = join(root, "旧配置链接");
  await mkdir(managedDirectory);
  await symlink(managedDirectory, alias);
  await symlink(root, configuredAlias);
  config.projects[0]!.previousId = "previous-id";
  config.projects.push({ id: "duplicate-config", name: "既有登记", cwd: configuredAlias },
    { id: "unavailable", name: "离线目录", cwd: join(root, "missing") });
  let managedId: string;
  const first = await launch(config, { execute: async () => ({ text: "已执行" }) });
  try {
    const origin = { origin: first.host };
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "missing-origin")).status, 403);
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "cross-origin",
      { origin: "http://localhost:6666" })).status, 403);
    for (const cwd of [".", "/", join(root, "missing")]) {
      assert.equal((await first.request(projectRegistrations, { cwd }, "invalid", origin)).status, 400);
    }
    assert.equal((await first.request(projectRegistrations, { cwd: configuredAlias }, "existing", origin)).status, 409);
    const created = await first.request(projectRegistrations, { cwd: alias }, "add-project", origin);
    assert.equal(created.status, 201);
    ({ projectId: managedId } = await created.json());
    assert.deepEqual(await (await first.request("/api/commands/add-project")).json(), { projectId: managedId });
    assert.deepEqual(await (await first.request(projectRegistrations, { cwd: alias }, "add-project", origin)).json(),
      { projectId: managedId });
    assert.equal((await first.request(projectRegistrations, { cwd: managedDirectory }, "duplicate", origin)).status, 409);
    assert.equal((await first.request(projectRegistrations + "/" + managedId, { name: "新名称" }, "rename", origin)).status, 200);
    assert.equal((await first.request(projectRegistrations + "/test", { name: "配置项目改名" }, "rename-config", origin)).status, 200);
    const archive = await first.request(projectRegistrations + "/" + managedId, { archived: true }, "archive", origin);
    assert.equal(archive.status, 200);
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "already-archived", origin)).status, 409);
    const aliasDispatch = await first.request("/api/tasks", { projectId: "previous-id", toolId: "one", instruction: "旧项目 ID" }, "alias");
    assert.equal(aliasDispatch.status, 201);
    const { taskId } = await aliasDispatch.json();
    await readState(first, taskId, 0, "succeeded");
    assert.equal((await (await first.request("/api/tasks/" + taskId)).json()).projectId, "test");
  } finally {
    await first.close();
  }

  assert.throws(() => createApp({ ...config, projects: config.projects.concat({
    id: "collision", name: "ID 冲突", cwd: root, previousId: managedId!,
  }) }), /ID.*冲突/);
  const startupDirectory = join(root, "status-probe-cwd");
  const handshake = String.raw`
    import { writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    writeFileSync(process.argv[1], process.cwd());
    for await (const line of createInterface({ input: process.stdin })) {
      const { id } = JSON.parse(line);
      if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id,
        result: { protocolVersion: 1, agentCapabilities: {} } }));
    }
  `;
  const second = await launch({ ...config, projects: config.projects.slice(1),
    tools: [{ ...tools[0]!, args: ["--input-type=module", "-e", handshake, startupDirectory] }] });
  try {
    const bootstrap = await (await second.request("/api/bootstrap")).json();
    assert.equal(bootstrap.projectManagement, true);
    assert.deepEqual(bootstrap.projects, [
      { id: "duplicate-config", name: "既有登记" }, { id: "unavailable", name: "离线目录" },
      { id: managedId!, name: "新名称", archived: true },
    ]);
    const catalog = await (await second.request(projectManagement)).json();
    assert.deepEqual(catalog.projects, [
      { id: "duplicate-config", name: "既有登记", cwd: root, source: "config" },
      { id: "unavailable", name: "离线目录", cwd: join(root, "missing"), source: "config" },
      { id: managedId!, name: "新名称", cwd: managedDirectory, archived: true, source: "managed" },
    ]);
    assert.equal((await second.request(projectRegistrations + "/" + managedId!, { archived: false }, "restore",
      { origin: second.host })).status, 200);
    const payload = { projectId: managedId!, toolId: "one", instruction: "目录不能重绑" };
    await rename(managedDirectory, join(root, "原项目"));
    await symlink(root, managedDirectory);
    const rejected = await second.request("/api/tasks", payload, "retargeted");
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).errorCode, "DISPATCH_REJECTED");
    for (const id of ["duplicate-config", "unavailable"]) {
      assert.equal((await second.request(projectRegistrations + "/" + id, { archived: true }, "archive-" + id,
        { origin: second.host })).status, 200);
    }
    assert.equal((await second.request("/api/tools/one/status")).status, 200);
    assert.equal(await readFile(startupDirectory, "utf8"), process.cwd());
  } finally {
    await second.close();
  }
});

test("删除归档项目保留历史、文件和回执，并释放原目录登记", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "managed-project");
  const marker = join(cwd, "note.txt");
  await mkdir(cwd);
  await writeFile(marker, "保留的项目文件");
  const service = await launch(config, { execute: async () => ({ text: "保留的任务结果" }) });
  let projectId: string;
  try {
    const origin = { origin: service.host };
    const catalog = await (await service.request(projectManagement)).json();
    assert.equal(catalog.projectDeletionSupported, true);
    const created = await service.request(projectRegistrations, { cwd, name: "旧项目名称" }, "register", origin);
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const path = projectRegistrations + "/" + projectId;
    const remove = { delete: true };
    assert.equal((await service.request(path, remove, "delete-active", origin)).status, 409);
    const task = { projectId, toolId: "one", instruction: "完成旧项目工作" };
    const response = await service.request("/api/tasks", task, "run-previous");
    assert.equal(response.status, 201);
    const delivery = await response.json();
    await readState(service, delivery.taskId, 0, "succeeded");
    assert.equal((await service.request(path, { archived: true }, "archive", origin)).status, 200);
    assert.equal((await service.request(projectRegistrations + "/test", { archived: true }, "archive-config", origin)).status, 200);
    assert.equal((await service.request(projectRegistrations + "/test", remove, "delete-config", origin)).status, 409);
    assert.equal((await service.request(path, { delete: false }, "delete-false", origin)).status, 400);
    assert.equal((await service.request(path, { ...remove, archived: true }, "delete-mixed", origin)).status, 400);
    assert.equal((await service.request(path, remove, "delete-cross-origin", { origin: "http://localhost:6666" })).status, 403);
    assert.equal((await service.request(path, remove, "delete-wrong-workstation", {
      ...origin, "x-windrose-expected-workstation": randomUUID(),
    })).status, 409);
    const deleted = await service.request(path, remove, "delete", origin);
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { projectId });
    for (const replay of [await service.request(path, remove, "delete", origin), await service.request("/api/commands/delete")]) {
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), { projectId });
    }
    assert.equal((await service.request(path, { archived: false }, "restore-deleted", origin)).status, 404);
    const current = await (await service.request(projectManagement)).json();
    assert.deepEqual(current.projects.map((project: { id: string }) => project.id), ["test"]);
    const summary = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(summary.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", archived: true, deleted: true });
    const overview = await (await service.request("/api/overview")).json();
    assert.equal(overview.projectManagement, true);
    assert.deepEqual(overview.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", deleted: true });
    const detail = await (await service.request("/api/tasks/" + delivery.taskId)).json();
    assert.equal(detail.projectId, projectId);
    assert.equal(detail.assignments[0].result.text, "保留的任务结果");
    assert.deepEqual(await (await service.request("/api/commands/run-previous")).json(), delivery);
    assert.equal(await readFile(marker, "utf8"), "保留的项目文件");
    const registeredAgain = await service.request(projectRegistrations, { cwd, name: "新项目" }, "register-again", origin);
    assert.equal(registeredAgain.status, 201);
    const replacement = (await registeredAgain.json()).projectId;
    assert.notEqual(replacement, projectId);
    assert.equal((await service.request(`/api/tasks/${delivery.taskId}/assignments`, {
      toolId: "one", instruction: "继续工作", resumeFromAssignmentId: delivery.assignmentId,
    }, "resume-deleted")).status, 400);
    const replacementPath = projectRegistrations + "/" + replacement;
    assert.equal((await service.request(replacementPath, { archived: true }, "archive-replacement", origin)).status, 200);
    await rename(cwd, join(root, "moved-project"));
    assert.equal((await service.request(replacementPath, remove, "delete-missing-directory", origin)).status, 200);
    const taskLifecyclePath = `/api/tasks/${delivery.taskId}/lifecycle`;
    const binding = { "x-windrose-expected-workstation": summary.workstationUuid };
    assert.equal((await service.request(taskLifecyclePath, { action: "archive" }, "archive-old-task", binding)).status, 200);
    for (const path of ["/api/bootstrap", "/api/overview"]) {
      const { projects } = await (await service.request(path)).json();
      assert.equal(projects.find((project: { id: string }) => project.id === projectId).hasHistory, undefined);
      const emptyProject = projects.find((project: { id: string }) => project.id === replacement);
      assert.equal(emptyProject.deleted, true);
      assert.equal(emptyProject.hasHistory, false);
    }
    assert.equal((await service.request(taskLifecyclePath, { action: "delete" }, "delete-old-task", binding)).status, 200);
  } finally {
    await service.close();
  }
  const restarted = await launch(config);
  try {
    const projects = (await (await restarted.request(projectManagement)).json()).projects;
    assert.deepEqual(projects.map((project: { id: string }) => project.id), ["test"]);
    const bootstrap = await (await restarted.request("/api/bootstrap")).json();
    assert.deepEqual(bootstrap.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", archived: true, deleted: true, hasHistory: false });
  } finally {
    await restarted.close();
  }
  assert.throws(() => createApp({ ...config, projects: config.projects.concat({
    id: "collision", name: "旧 ID 冲突", cwd: root, previousId: projectId,
  }) }), /ID.*冲突/);
});

test("归档检查跨任务未完成派发，保留历史和旧回执，阻止所有新派发入口", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt.endsWith("待核对")) throw Object.assign(new Error("待核对"), { requiresCheck: true });
    return { text: "可供交接的答复" };
  } });
  try {
    const origin = { origin: service.host };
    const changePath = projectRegistrations + "/test";
    const body = { projectId: "test", toolId: "one", instruction: "待核对", sessionId: "shared" };
    const unknown = await (await service.request("/api/tasks", body, "uncertain")).json();
    await readState(service, unknown.taskId, 0, "needs_check");
    const queued = await (await service.request("/api/tasks", { ...body, instruction: "排队任务" }, "queued")).json();
    const queuedDispatch = await readState(service, queued.taskId, 0, "queued");
    for (const key of ["held-archive", "held-archive-again"]) {
      const refused = await service.request(changePath, { archived: true }, key, origin);
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).errorCode, "PROJECT_BUSY");
    }
    assert.equal((await service.request("/api/assignments/" + unknown.assignmentId + "/resolve", {
      confirmedStopped: true, note: "确认停止",
    }, "resolve-project")).status, 404);
    const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
    assert.equal((await service.request(`/api/assignments/${unknown.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "confirm-project", binding)).status, 200);
    const result = (await readState(service, queued.taskId, 0, "succeeded")).result;
    assert.equal((await service.request(changePath, { archived: true }, "held-archive", origin)).status, 200);
    assert.equal((await service.request("/api/tasks/" + queued.taskId)).status, 200);
    assert.deepEqual(await (await service.request("/api/tasks", { ...body, instruction: "排队任务" }, "queued")).json(),
      { taskId: queued.taskId, assignmentId: queuedDispatch.assignmentId });
    const assignments = "/api/tasks/" + queued.taskId + "/assignments";
    const dispatch = { toolId: "one", instruction: "继续工作" };
    const rejected = [
      ["/api/tasks", body],
      [assignments, dispatch],
      [assignments, { ...dispatch, sessionId: "native-session" }],
      [assignments, { ...dispatch, resumeFromAssignmentId: queuedDispatch.assignmentId }],
      [assignments, { ...dispatch, sourceResultId: result.resultId }],
      [assignments + "/excerpt", { ...dispatch, sourceResultId: result.resultId, sourceRange: { start: 0, end: 3 } }],
      [assignments + "/material", { ...dispatch, sourceResultId: result.resultId, material: { text: "固定材料" } }],
    ] as const;
    for (const [index, [path, input]] of rejected.entries()) {
      const response = await service.request(path, input, "archive-rejection-" + index);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "项目已归档，请恢复后再派发", errorCode: "DISPATCH_REJECTED" });
    }
    for (const path of ["/api/projects/test/files?q=a", "/api/sessions?projectId=test&toolId=one",
      "/api/sessions/preview?projectId=test&toolId=one&sessionId=shared-session",
      "/api/tool-options?projectId=test&toolId=one", "/api/tools/one/status?projectId=test"]) {
      assert.equal((await service.request(path)).status, 400);
    }
    assert.equal((await service.request(changePath, { archived: false }, "restore", origin)).status, 200);
    assert.equal((await service.request(assignments, dispatch, "archive-rejection-1")).status, 201);
    await readState(service, queued.taskId, 1, "succeeded");
  } finally {
    await service.close();
  }
});

test("本机显式核对无法自动验证的旧执行，释放会话并可重放原回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt.endsWith("无法验证的执行")) throw Object.assign(new Error("无法确认停止"), { requiresCheck: true });
    return { text: "下一轮完成" };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "无法验证的执行", sessionId: "checked-session",
  }, "before-check")).json();
  await readState(service, first.taskId, 0, "needs_check");
  const next = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "下一轮", sessionId: "checked-session",
  }, "after-check")).json();
  await readState(service, next.taskId, 0, "queued");
  const path = `/api/assignments/${first.assignmentId}/confirm-stopped`;
  const input = { confirmedStopped: true, note: "人工确认本机旧执行及写操作已经停止" };
  assert.equal((await service.request(path, input, "missing-binding")).status, 400);
  assert.equal((await service.request(path, { ...input, confirmedStopped: false }, "incomplete", binding)).status, 400);
  const result = await service.request(path, input, "confirm-local", binding);
  assert.equal(result.status, 200);
  const receipt = await result.json();
  assert.deepEqual(await (await service.request(path, input, "confirm-local", binding)).json(), receipt);
  const settled = await readState(service, first.taskId, 0, "failed");
  assert.equal(settled.resolution, input.note);
  await readState(service, next.taskId, 0, "succeeded");
});

test("项目发现只读近期 ACP 目录，规范化去重且明确截断和不支持", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  config.projects[0]!.cwd = join(root, "失效项目");
  const first = join(root, "one");
  const second = join(root, "two");
  const alias = join(root, "linked");
  await mkdir(first);
  await mkdir(second);
  await symlink(first, alias);
  const source = String.raw`
    import { createInterface } from "node:readline";
    const [fixed, first, second, alias, mode] = process.argv.slice(1);
    if (process.cwd() !== fixed) process.exit(67);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: mode === "list" ? { sessionCapabilities: { list: {} } } : {} });
      else if (method === "session/list" && !Object.hasOwn(params, "cwd")) {
        if (params.cursor === undefined) reply({ sessions: [
          {sessionId:"first", cwd:first}, {sessionId:"alias", cwd:alias},
          {sessionId:"relative", cwd:"."}, {sessionId:"missing", cwd:first + "/missing"},
          {sessionId:"root", cwd:"/"}, {sessionId:"", cwd:second},
        ], nextCursor: "second" });
        else if (params.cursor === "second") reply({ sessions: [
          {sessionId:"second", cwd:second, title:"不得回传的会话标题"},
        ], nextCursor: "second" });
        else process.exit(68);
      } else process.exit(69);
    }
  `;
  config.tools = tools.map((tool, index) => ({ ...tool, args: ["--input-type=module", "-e", source,
    process.cwd(), first, second, alias, index === 0 ? "list" : "unsupported"] }));
  const service = await launch(config);
  try {
    const origin = { origin: service.host };
    const input = { toolId: "one" };
    const [a, b] = await Promise.all([service.request(projectManagement + "/discover", input, "discovery-a", origin),
      service.request(projectManagement + "/discover", input, "discovery-b", origin)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(await a.json(), { directories: [{ cwd: first }, { cwd: second }], truncated: true });
    assert.deepEqual(await b.json(), { directories: [{ cwd: first }, { cwd: second }], truncated: true });
    const unsupported = await service.request(projectManagement + "/discover", { toolId: "two" }, "unsupported", origin);
    assert.equal(unsupported.status, 422);
    assert.equal((await unsupported.json()).errorCode, "PROJECT_DISCOVERY_UNSUPPORTED");
  } finally {
    await service.close();
  }
});

test("Hermes 自定义启动命令在会话列表与项目发现中均禁用惰性安装", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const discovered = join(root, "discovered");
  await mkdir(discovered);
  const previous = process.env.HERMES_DISABLE_LAZY_INSTALLS;
  delete process.env.HERMES_DISABLE_LAZY_INSTALLS;
  t.after(() => {
    if (previous !== undefined) process.env.HERMES_DISABLE_LAZY_INSTALLS = previous;
    else delete process.env.HERMES_DISABLE_LAZY_INSTALLS;
  });
  const source = String.raw`
    import { createInterface } from "node:readline";
    const [project, discovered] = process.argv.slice(1);
    if (process.env.HERMES_DISABLE_LAZY_INSTALLS !== "1") process.exit(67);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      else if (method === "session/list") reply({ sessions: [
        { sessionId: "session", cwd: params.cwd ? project : discovered },
      ] });
    }
  `;
  config.tools = [{ id: "hermes", name: "Hermes", command: process.execPath,
    args: ["--input-type=module", "-e", source, root, discovered] }];
  const service = await launch(config);
  try {
    const sessions = await service.request("/api/sessions?projectId=test&toolId=hermes");
    assert.equal(sessions.status, 200, await sessions.clone().text());
    assert.equal((await sessions.json()).sessions[0].sessionId, "session");
    const directories = await service.request(projectManagement + "/discover", { toolId: "hermes" },
      "hermes-discover", { origin: service.host });
    assert.equal(directories.status, 200, await directories.clone().text());
    assert.deepEqual(await directories.json(), { directories: [{ cwd: discovered }], truncated: false });
  } finally {
    await service.close();
  }
});

test("项目发现后续页超时仍保留已读取的目录", async t => {
  const config = await fixture(t);
  config.timeoutMs = 900;
  const source = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } });
      if (method === "session/list" && !params.cursor) {
        reply({ sessions: [{ sessionId: "first", cwd: process.argv[1] }], nextCursor: "delayed" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", source, config.projects[0]!.cwd] }];
  const service = await launch(config);
  try {
    const response = await service.request(projectManagement + "/discover", { toolId: "one" }, "later-page-nonresponse",
      { origin: service.host });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { directories: [{ cwd: config.projects[0]!.cwd }], truncated: true });
  } finally {
    await service.close();
  }
});

test("发现可登记符号链接的规范目录，会话恢复只接受稳定目录和同目录大小写变体", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "MixedCase");
  const alternate = join(root, "mixedcase");
  const link = join(root, "link");
  const reserved = join(root, "Previous");
  const reservedAlias = join(root, "previous-link");
  await mkdir(directory);
  const sameDirectory = await realpath(alternate).then(() => true, () => false);
  if (!sameDirectory) await mkdir(alternate);
  await symlink(directory, link);
  await mkdir(reserved);
  await symlink(reserved, reservedAlias);
  config.projects[0]!.previousCwd = reserved;
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    const [link, alternate, reserved, actual] = process.argv.slice(1);
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    const sessions = [
      { sessionId: "linked", cwd: link },
      { sessionId: "alternate", cwd: alternate },
      { sessionId: "reserved", cwd: reserved },
    ];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      if (method === "session/list") reply({ sessions: sessions.filter(row => params.cwd === undefined || row.cwd === params.cwd) });
      if (method === "session/resume") {
        if (params.cwd !== actual || !["linked", "alternate"].includes(params.sessionId)) process.exit(23);
        reply({ sessionId: params.sessionId });
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已继续 " + params.sessionId },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", fakeTool, link, alternate, reservedAlias, directory] }];
  const service = await launch(config);
  try {
    const origin = { origin: service.host };
    const discovered = await service.request(projectManagement + "/discover", { toolId: "one" }, "discover", origin);
    assert.equal(discovered.status, 200);
    assert.deepEqual(await discovered.json(), {
      directories: [{ cwd: directory }, ...(!sameDirectory ? [{ cwd: alternate }] : [])], truncated: false,
    });
    const blocked = await service.request(projectRegistrations, { cwd: reservedAlias }, "reserved", origin);
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).errorCode, "PROJECT_DIRECTORY_RESERVED");
    const created = await service.request(projectRegistrations, { cwd: directory }, "from-discovery", origin);
    assert.equal(created.status, 201);
    const { projectId } = await created.json();
    const duplicate = await service.request(projectRegistrations, { cwd: alternate }, "alternate", origin);
    assert.equal(duplicate.status, sameDirectory ? 409 : 201);
    if (sameDirectory) assert.equal((await duplicate.json()).errorCode, "PROJECT_DIRECTORY_EXISTS");
    const sessions = await service.request("/api/sessions?toolId=one&projectId=" + projectId);
    assert.equal(sessions.status, 200);
    const visibleSessions = sameDirectory ? ["alternate"] : [];
    assert.deepEqual((await sessions.json()).sessions.map((session: { sessionId: string }) => session.sessionId), visibleSessions);
    for (const sessionId of visibleSessions) {
      const submitted = await service.request("/api/tasks", { projectId, toolId: "one", sessionId, instruction: "继续" }, sessionId);
      assert.equal(submitted.status, 201);
      assert.equal((await readState(service, (await submitted.json()).taskId, 0, "succeeded")).result.text, "已继续 " + sessionId);
    }
    const unproven = await service.request("/api/tasks", { projectId, toolId: "one", sessionId: "linked", instruction: "错误归属" }, "linked");
    assert.equal(unproven.status, 201);
    assert.match((await readState(service, (await unproven.json()).taskId, 0, "failed")).error, /会话不在当前项目/);
  } finally {
    await service.close();
  }
});

test("跨来源同目录启动时拒绝冲突，归档与恢复保留各自项目 ID", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "new");
  const alias = join(root, "configured-alias");
  await mkdir(directory);
  await symlink(directory, alias);
  const original = await launch(config, { execute: async () => ({ text: "完成" }) });
  let projectId: string;
  let taskId: string;
  try {
    const creation = await original.request(projectRegistrations, { cwd: directory, name: "网页项目" }, "create", { origin: original.host });
    assert.equal(creation.status, 201);
    ({ projectId } = await creation.json());
    const dispatched = await original.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    assert.equal(dispatched.status, 201);
    ({ taskId } = await dispatched.json());
    await readState(original, taskId, 0, "succeeded");
  } finally {
    await original.close();
  }
  const configured = { ...config, projects: [...config.projects, { id: "same-config", name: "配置项目", cwd: alias }] };
  assert.throws(() => createApp(configured), new RegExp(`same-config.*${projectId!}.*指向同一目录`));
  const archive = await launch(config);
  try {
    assert.equal((await archive.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive-managed",
      { origin: archive.host })).status, 200);
  } finally {
    await archive.close();
  }

  const restored = await launch(configured);
  try {
    const origin = { origin: restored.host };
    const conflict = await restored.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-managed", origin);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    const history = await restored.request("/api/tasks/" + taskId!);
    assert.equal((await history.json()).projectId, projectId!);
    assert.equal((await restored.request(projectRegistrations + "/same-config", { archived: true }, "archive-config", origin)).status, 200);
    assert.equal((await restored.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-managed", origin)).status, 200);
    const items = (await (await restored.request("/api/bootstrap")).json()).projects;
    assert.deepEqual(items.slice(1), [
      { id: "same-config", name: "配置项目", archived: true }, { id: projectId!, name: "网页项目" },
    ]);
  } finally {
    await restored.close();
  }
});

test("换向的网页登记保留历史但不阻断真实配置目录或该目录的新登记", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const original = join(root, "original");
  const target = join(root, "target");
  await mkdir(original);
  await mkdir(target);
  const execute = async () => ({ text: "完成" });
  const first = await launch(config, { execute });
  let projectId: string;
  let taskId: string;
  try {
    const creation = await first.request(projectRegistrations, { cwd: original }, "create", { origin: first.host });
    ({ projectId } = await creation.json());
    const dispatch = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    ({ taskId } = await dispatch.json());
    await readState(first, taskId, 0, "succeeded");
  } finally {
    await first.close();
  }
  await rename(original, join(root, "old-original"));
  await symlink(target, original);
  const configured = { ...config, projects: [...config.projects, { id: "live-config", name: "配置目录", cwd: target,
    previousCwd: original }] };
  const second = await launch(configured, { execute });
  try {
    const failed = await second.request("/api/tasks", { projectId: projectId!, toolId: "one", instruction: "拒绝换向" }, "stale");
    assert.equal(failed.status, 400);
    assert.equal((await failed.json()).errorCode, "DISPATCH_REJECTED");
    const healthy = await second.request("/api/tasks", { projectId: "live-config", toolId: "one", instruction: "允许配置" }, "healthy");
    assert.equal(healthy.status, 201);
    await readState(second, (await healthy.json()).taskId, 0, "succeeded");
    assert.equal((await (await second.request("/api/tasks/" + taskId!)).json()).projectId, projectId!);
  } finally {
    await second.close();
  }
  const third = await launch(config);
  try {
    const origin = { origin: third.host };
    const fresh = await third.request(projectRegistrations, { cwd: target }, "new-target", origin);
    assert.equal(fresh.status, 201);
    assert.notEqual((await fresh.json()).projectId, projectId!);
    const listed = await (await third.request(projectManagement)).json();
    assert.equal(listed.projects.find((project: { id: string }) => project.id === projectId!).cwd, original);
    assert.equal((await third.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive-stale", origin)).status, 200);
    const cannotRestore = await third.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-stale", origin);
    assert.equal(cannotRestore.status, 409);
    assert.equal((await cannotRestore.json()).errorCode, "PROJECT_DIRECTORY_UNAVAILABLE");
    assert.equal((await (await third.request("/api/bootstrap")).json()).projects.find((item: { id: string }) => item.id === projectId!).archived, true);
  } finally {
    await third.close();
  }
});

test("历史重复网页项目阻止派发且可在项目管理归档冲突条目", async t => {
  const config = await fixture(t);
  const cwd = join(config.projects[0]!.cwd, "duplicate");
  await mkdir(cwd);
  const { dev, ino, birthtimeNs } = await stat(cwd, { bigint: true });
  const binding = birthtimeNs > 0n ? `${dev}:${ino}:${birthtimeNs}` : `${dev}:${ino}`;
  const seed = new Store(config.databasePath);
  try {
    seed.addProjectRegistration("first", "第一项", cwd, binding);
    seed.addProjectRegistration("second", "第二项", cwd, binding);
  } finally {
    seed.close();
  }
  const service = await launch(config, { execute: async () => ({ text: "完成" }) });
  try {
    const dispatch = (projectId: string, key: string) =>
      service.request("/api/tasks", { projectId, toolId: "one", instruction: "派发" }, key);
    for (const projectId of ["first", "second"]) {
      const response = await dispatch(projectId, projectId);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /该目录存在两个启用的项目/);
    }
    const origin = { origin: service.host };
    assert.equal((await service.request(projectRegistrations + "/second", { archived: true }, "archive-second", origin)).status, 200);
    const response = await dispatch("first", "after-archive");
    assert.equal(response.status, 201);
    await readState(service, (await response.json()).taskId, 0, "succeeded");
  } finally {
    await service.close();
  }
});

test("项目管理仅为待确认的助理目录提供确认入口，确认后恢复派发", async t => {
  const config = await fixture(t);
  const cwd = join(config.projects[0]!.cwd, "assistant");
  const extra = join(config.projects[0]!.cwd, "extra");
  await mkdir(extra);
  config.projects[0]!.additionalDirectories = [extra];
  const service = await launch(config, { assistantCwd: cwd, projectDirectoryPlatform: "darwin",
    execute: async () => ({ text: "完成" }) });
  t.after(() => service.close());
  const origin = { origin: service.host };
  const management = async () => (await service.request(projectManagement)).json();
  const checkNoExtraScan = async () => {
    const observe = t.mock.method(realpathSync, "native");
    try {
      assert.equal((await management()).assistantDirectory, undefined);
      assert.equal(observe.mock.calls.filter(call => call.arguments[0] === extra).length, 0);
    } finally { observe.mock.restore(); }
  };
  await checkNoExtraScan();
  const dispatch = (key: string) => service.request("/api/tasks", {
    projectId: assistantProjectId, kind: "assistant", toolId: "one", instruction: "派发",
  }, key, origin);
  const initial = await dispatch("first");
  assert.equal(initial.status, 201);
  await readState(service, (await initial.json()).taskId, 0, "succeeded");
  await checkNoExtraScan();
  const { dev, ino, birthtimeNs } = await stat(cwd, { bigint: true });
  if (!birthtimeNs) return t.skip("文件系统未提供目录创建时间");
  using db = new DatabaseSync(config.databasePath);
  const stale = `${dev + 1n}:${ino}:${birthtimeNs}`;
  const binding = db.prepare("SELECT directory_identity,volume_uuid FROM assistant_workspace");
  const original = binding.get()!;
  if (original.volume_uuid) {
    db.prepare("UPDATE assistant_workspace SET directory_identity = ?").run(stale);
    assert.equal((await management()).assistantDirectory, undefined);
    const active = (await (await service.request("/api/bootstrap")).json()).assistant;
    assert.equal(active.directoryUnavailable, undefined);
    assert.equal(binding.get()?.directory_identity, stale);
    const automatic = await dispatch("same-volume");
    assert.equal(automatic.status, 201);
    await readState(service, (await automatic.json()).taskId, 0, "succeeded");
    assert.deepEqual(binding.get(), original);
  }
  db.prepare("UPDATE assistant_workspace SET directory_identity = ?, volume_uuid = NULL").run(stale);
  const view = await management();
  assert.deepEqual(view.projects.map((project: { id: string }) => project.id), ["test"]);
  assert.equal(view.assistantDirectory.id, assistantProjectId);
  assert.equal(view.assistantDirectory.cwd, cwd);
  assert.equal(view.assistantDirectory.directoryDeviceChanged, true);
  const token = view.assistantDirectory.directoryConfirmationToken;
  assert.match(token, /^[a-f0-9]{64}$/);
  const bootstrap = (await (await service.request("/api/bootstrap")).json()).assistant;
  assert.equal(bootstrap.needsDirectoryConfirmation, true);
  assert.equal(bootstrap.directoryUnavailable, true);
  assert.equal(bootstrap.directoryConfirmationToken, undefined);
  assert.equal(bootstrap.cwd, undefined);
  assert.equal((await dispatch("blocked")).status, 400);
  assert.equal(db.prepare("SELECT directory_identity FROM assistant_workspace").get()?.directory_identity, stale);
  const path = projectRegistrations + "/" + encodeURIComponent(assistantProjectId);
  const confirm = { confirmDirectory: token };
  assert.equal((await service.request(path, confirm, "missing-origin")).status, 403);
  assert.equal((await service.request(path, { name: "改名" }, "rename", origin)).status, 404);
  const results = await Promise.all(["confirm-a", "confirm-b"].map(key => service.request(path, confirm, key, origin)));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  const successKey = results[0]!.ok ? "confirm-a" : "confirm-b";
  assert.deepEqual(await (await service.request(path, confirm, successKey, origin)).json(), { projectId: assistantProjectId });
  assert.equal((await management()).assistantDirectory, undefined);
  const resumed = await dispatch("resumed");
  assert.equal(resumed.status, 201);
  await readState(service, (await resumed.json()).taskId, 0, "succeeded");
});

for (const platform of ["darwin", "linux"] as const) test(
  `网页项目仅在 macOS 可确认设备号变化，保留归档并核对目录与旧绑定（${platform}）`, async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "checkout");
  const formerCwd = join(root, "checkout-original");
  await mkdir(cwd);
  const metadata = await stat(cwd, { bigint: true });
  const oldBinding = (dev: bigint) => `${dev}:${metadata.ino}:${metadata.birthtimeNs}`;
  const service = await launch(config, { projectDirectoryPlatform: platform, execute: async () => ({ text: "完成" }) });
  using db = new DatabaseSync(config.databasePath);
  try {
    const origin = { origin: service.host };
    const created = await service.request(projectRegistrations, { cwd }, "register", origin);
    assert.equal(created.status, 201);
    const { projectId } = await created.json();
    const path = projectRegistrations + "/" + projectId;
    // No prior volume evidence: a device change must still go through manual confirmation.
    const updateBinding = db.prepare("UPDATE project_registrations SET directory_identity = ?, volume_uuid = NULL WHERE id = ?");
    updateBinding.run(oldBinding(metadata.dev + 1n), projectId);
    const readProject = async (path: string) => (await (await service.request(path)).json()).projects
      .find((project: { id: string }) => project.id === projectId);
    const bootstrap = () => readProject("/api/bootstrap");
    const management = () => readProject(projectManagement);
    const dispatch = (key: string) => service.request("/api/tasks", { projectId, toolId: "one", instruction: "派发" }, key);
    assert.equal((await dispatch("before-confirmation")).status, 400);
    assert.equal((await bootstrap()).directoryUnavailable, true);
    if (platform !== "darwin") {
      assert.equal((await bootstrap()).needsDirectoryConfirmation, undefined);
      assert.equal((await management()).directoryConfirmationToken, undefined);
      const refused = await service.request(path, { confirmDirectory: "0".repeat(64) }, "unsupported-platform", origin);
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_STALE");
      return;
    }
    assert.equal((await bootstrap()).needsDirectoryConfirmation, true);
    assert.equal((await service.request(path, { archived: true }, "archive", origin)).status, 200);
    const project = await management();
    assert.equal(project.directoryDeviceChanged, true);
    const token = project.directoryConfirmationToken;
    assert.match(token, /^[0-9a-f]{64}$/);
    const confirm = { confirmDirectory: token };
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    assert.equal((await management()).directoryConfirmationToken, undefined);
    assert.equal((await service.request(path, confirm, "replaced-directory", origin)).status, 409);
    await rename(cwd, join(root, "replacement"));
    await rename(formerCwd, cwd);
    updateBinding.run(oldBinding(metadata.dev + 2n), projectId);
    assert.equal((await service.request(path, confirm, "stale-binding", origin)).status, 409);
    const confirmation = { confirmDirectory: (await management()).directoryConfirmationToken };
    const duplicate = await service.request(projectRegistrations, { cwd }, "new-registration", origin);
    assert.equal(duplicate.status, 201);
    const duplicateId = (await duplicate.json()).projectId;
    const duplicatePath = projectRegistrations + "/" + duplicateId;
    assert.equal((await service.request(duplicatePath, { archived: true }, "archive-duplicate", origin)).status, 200);
    const conflict = await service.request(path, confirmation, "occupied", origin);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    assert.equal((await service.request(duplicatePath, { delete: true }, "delete-duplicate", origin)).status, 200);
    const receipt = await service.request(path, confirmation, "confirmed", origin);
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), { projectId });
    assert.deepEqual(await (await service.request(path, confirmation, "confirmed", origin)).json(), { projectId });
    const alreadyConfirmed = await service.request(path, confirmation, "fresh-request", origin);
    assert.equal(alreadyConfirmed.status, 409);
    assert.equal((await alreadyConfirmed.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
    assert.equal((await bootstrap()).archived, true);
    assert.equal((await bootstrap()).directoryUnavailable, undefined);
    assert.equal((await service.request(path, { archived: false }, "restore", origin)).status, 200);
    const dispatched = await dispatch("after-confirmation");
    assert.equal(dispatched.status, 201);
    await readState(service, (await dispatched.json()).taskId, 0, "succeeded");
    db.prepare("UPDATE project_registrations SET deleted = 0 WHERE id = ?").run(duplicateId);
    const restoreDuplicate = await service.request(duplicatePath, { archived: false }, "restore-duplicate", origin);
    assert.equal(restoreDuplicate.status, 409);
    assert.equal((await restoreDuplicate.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
  } finally {
    await service.close();
  }
});

test("旧网页项目先确认目录，同路径替换阻止旧派发并可归档后使用新 ID", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "checkout");
  const formerCwd = join(root, "checkout-original");
  const unblock = Promise.withResolvers<void>();
  const execute = async (_tool: unknown, options: ToolOptions) => {
    if (options.prompt === "暂时占用工作机") {
      options.onReady?.();
      await unblock.promise;
    }
    return { text: "目录交付", sessionId: "managed-session" };
  };
  await mkdir(cwd);
  const first = await launch(config, { execute });
  let projectId: string;
  let delivery: { taskId: string; assignmentId: string };
  try {
    const created = await first.request(projectRegistrations, { cwd }, "register", { origin: first.host });
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const dispatched = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "原任务" }, "original");
    assert.equal(dispatched.status, 201);
    delivery = await dispatched.json();
    await readState(first, delivery.taskId, 0, "succeeded");
  } finally {
    await first.close();
  }

  const db = new DatabaseSync(config.databasePath);
  try {
    db.exec(`
      ALTER TABLE project_registrations RENAME TO new_project_registrations;
      CREATE TABLE project_registrations (
        id TEXT PRIMARY KEY, name TEXT, cwd TEXT UNIQUE,
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        CHECK (cwd IS NULL OR name IS NOT NULL)
      );
      INSERT INTO project_registrations (id, name, cwd, archived)
        SELECT id, name, cwd, archived FROM new_project_registrations;
      DROP TABLE new_project_registrations;
    `);
  } finally {
    db.close();
  }

  const next = await launch(config, { execute });
  try {
    const origin = { origin: next.host };
    const management = projectRegistrations + "/" + projectId;
    const task = "/api/tasks/" + delivery.taskId;
    const resume = { toolId: "one", instruction: "继续", resumeFromAssignmentId: delivery.assignmentId };
    const original = (await (await next.request("/api/bootstrap")).json()).projects.find((item: { id: string }) => item.id === projectId);
    assert.equal(original.directoryUnavailable, true);
    assert.equal(original.needsDirectoryConfirmation, true);
    assert.equal((await next.request(task + "/assignments", resume, "blocked-unverified")).status, 400);
    assert.equal((await next.request("/api/sessions?projectId=" + projectId + "&toolId=one")).status, 400);
    assert.equal((await (await next.request(task)).json()).projectId, projectId);

    const readManaged = async () => (await (await next.request(projectManagement)).json()).projects
      .find((item: { id: string }) => item.id === projectId);
    const confirm = { confirmDirectory: (await readManaged()).directoryConfirmationToken };
    assert.match(confirm.confirmDirectory, /^[0-9a-f]{64}$/);
    assert.equal((await next.request(management, confirm, "untrusted-confirm")).status, 403);
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    const stale = await next.request(management, confirm, "confirm", origin);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    await rename(cwd, join(root, "first-replacement"));
    await rename(formerCwd, cwd);
    assert.equal((await next.request(management, confirm, "confirm", origin)).status, 200);
    assert.equal((await next.request(management, confirm, "confirm", origin)).status, 200);
    assert.equal((await readManaged()).directoryConfirmationToken, undefined);
    const accepted = await next.request(task + "/assignments", resume, "confirmed");
    assert.equal(accepted.status, 201);
    await readState(next, delivery.taskId, 1, "succeeded");

    const blocker = await (await next.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "暂时占用工作机", sessionId: "managed-session",
    }, "occupy")).json();
    await readState(next, blocker.taskId, 0, "running");
    const queued = await next.request(task + "/assignments", resume, "accepted-before-replacement");
    assert.equal(queued.status, 201);
    await readState(next, delivery.taskId, 2, "queued");
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    unblock.resolve();
    assert.match((await readState(next, delivery.taskId, 2, "failed")).error, /项目目录不可用/);
    assert.equal((await readManaged()).directoryUnavailable, true);
    const overview = async () => (await (await next.request("/api/overview")).json());
    const missing = await overview();
    const hasTask = (items: { taskId: string }[]) => items.some(item => item.taskId === delivery.taskId);
    assert.equal(hasTask(missing.sections.attention.items), false);
    assert.equal(hasTask(missing.sections.delivered.items), true);
    const replacementCwd = join(root, "replacement");
    await rename(cwd, replacementCwd);
    await rename(formerCwd, cwd);
    const restored = await overview();
    assert.notEqual(restored.snapshotRevision, missing.snapshotRevision);
    assert.equal(hasTask(restored.sections.attention.items), true);
    assert.equal(hasTask(restored.sections.delivered.items), false);
    await rename(cwd, formerCwd);
    await rename(replacementCwd, cwd);
    assert.equal((await overview()).snapshotRevision, missing.snapshotRevision);
    assert.equal((await next.request(task + "/assignments", resume, "blocked-replaced")).status, 400);
    assert.equal((await next.request(projectRegistrations, { cwd }, "register-replacement", origin)).status, 409);
    assert.equal((await next.request(management, { archived: true }, "archive", origin)).status, 200);
    const replacement = await next.request(projectRegistrations, { cwd }, "register-replacement", origin);
    assert.equal(replacement.status, 201);
    const newProjectId = (await replacement.json()).projectId;
    assert.notEqual(newProjectId, projectId);
    const newDispatch = await next.request("/api/tasks", {
      projectId: newProjectId, toolId: "one", instruction: "新目录",
    }, "replace-dispatch");
    assert.equal(newDispatch.status, 201);
    const newTaskId = (await newDispatch.json()).taskId;
    await readState(next, newTaskId, 0, "succeeded");
    assert.equal((await next.request("/api/tasks/" + newTaskId + "/assignments", resume, "cross-project")).status, 400);
    assert.equal((await next.request(management, { archived: false }, "restore", origin)).status, 409);
    assert.equal((await (await next.request(task)).json()).projectId, projectId);
  } finally {
    unblock.resolve();
    await next.close();
  }
});

test("后续成为 previousCwd 的有效网页目录拒绝运行、重启和恢复，归档保留原项目", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "managed");
  const unrelated = join(root, "unrelated");
  const previous = join(root, "previous");
  await mkdir(directory);
  await mkdir(unrelated);
  await symlink(unrelated, previous);
  config.projects[0]!.previousCwd = previous;
  const first = await launch(config, { execute: async () => ({ text: "旧结果" }) });
  let projectId: string;
  let taskId: string;
  try {
    const created = await first.request(projectRegistrations, { cwd: directory }, "create", { origin: first.host });
    ({ projectId } = await created.json());
    const dispatch = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    ({ taskId } = await dispatch.json());
    await readState(first, taskId, 0, "succeeded");
    await rm(previous);
    await symlink(directory, previous);
    const blocked = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "归属冲突" }, "reserved-run");
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).errorCode, "DISPATCH_REJECTED");
  } finally {
    await first.close();
  }
  assert.throws(() => createApp(config), /网页登记项目.*保留给配置项目.*previousCwd/);
  const separate = { ...config, projects: [{ ...config.projects[0]!, previousCwd: undefined }] };
  const restored = await launch(separate);
  try {
    assert.equal((await restored.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive",
      { origin: restored.host })).status, 200);
  } finally {
    await restored.close();
  }
  const archived = await launch(config);
  try {
    const origin = { origin: archived.host };
    const refused = await archived.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore", origin);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).errorCode, "PROJECT_DIRECTORY_RESERVED");
    const history = await (await archived.request("/api/tasks/" + taskId!)).json();
    assert.equal(history.projectId, projectId!);
  } finally {
    await archived.close();
  }
});

test("工具失去列表能力后只续聊当前作用域内由 Windrose 新开的会话", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const current = join(root, "current");
  const other = join(root, "other");
  const alias = join(root, "previous");
  const disableList = join(root, "disable-list");
  await mkdir(current);
  await mkdir(other);
  await symlink(current, alias);
  config.projects = [{ id: "test", name: "Test", cwd: current, previousCwd: alias }];
  const fakeTool = String.raw`
    import { existsSync, realpathSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [alias, disableList] = process.argv.slice(1);
    let answer = "Windrose 新会话";
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { resume: {}, ...(existsSync(disableList) ? {} : { list: {} }) },
      } });
      if (method === "session/list") reply({ sessions: [
        { sessionId: "external", cwd: alias }, { sessionId: "local", cwd: process.cwd() },
      ] });
      if (method === "session/new") reply({ sessionId: "local" });
      if (method === "session/resume") {
        answer = params.sessionId === "local" ? "继续 Windrose 会话" : realpathSync(alias);
        reply({ sessionId: params.sessionId });
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
        } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", fakeTool, alias, disableList] }];
  const service = await launch(config);
  try {
    const input = { projectId: "test", toolId: "one", instruction: "第一轮" };
    const external = await (await service.request("/api/tasks", { ...input, sessionId: "external" }, "external-new")).json();
    const local = await (await service.request("/api/tasks", input, "local-new")).json();
    assert.equal((await readState(service, external.taskId, 0, "succeeded")).sessionId, "external");
    assert.equal((await readState(service, local.taskId, 0, "succeeded")).sessionId, "local");
    // Selecting the same ID from the tool list does not establish local provenance.
    const picked = await (await service.request(`/api/tasks/${local.taskId}/assignments`, {
      toolId: "one", instruction: "从列表选择", sessionId: "local",
    }, "picked-local-id")).json();
    await readState(service, local.taskId, 1, "succeeded");
    await rm(alias);
    await symlink(other, alias);
    await writeFile(disableList, "");
    for (const [kind, source] of [["external", external], ["picked", picked], ["local", local]]) {
      const queued = await service.request(`/api/tasks/${source.taskId}/assignments`, {
        toolId: "one", instruction: "继续", resumeFromAssignmentId: source.assignmentId,
      }, `${kind}-resume`);
      assert.equal(queued.status, 201);
    }
    const refused = await readState(service, external.taskId, 1, "failed");
    assert.match(refused.error, /工具不支持验证所选会话/);
    assert.match((await readState(service, local.taskId, 2, "failed")).error, /工具不支持验证所选会话/);
    const continued = await readState(service, local.taskId, 3, "succeeded");
    assert.equal(continued.result.text, "继续 Windrose 会话");
  } finally {
    await service.close();
  }
});

test("选择项目会话建立任务，重启后可从已交付派发继续", async t => {
  const config = await fixture(t);
  const nativeSession = "existing-outside-windrose";
  const nativeToken = "v1:hermes:50";
  const fakeTool = String.raw`
    import { dirname } from "node:path";
    import { createInterface } from "node:readline";
    const [nativeSession, nativeToken] = process.argv.slice(1);
    let resumed = false;
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { list: {}, resume: {} },
      } });
      if (method === "session/list") reply(!params.cwd ? { sessions: [] } : params.cursor === nativeToken ?
        { sessions: [{ sessionId: nativeSession, cwd: process.cwd(), title: "已有会话" }] } :
        { sessions: [{ sessionId: "other", cwd: dirname(process.cwd()), title: "其他项目" }], nextCursor: nativeToken });
      if (method === "session/resume") {
        if (params.sessionId !== nativeSession) process.exit(8);
        resumed = true;
        reply({});
      }
      if (method === "session/new") reply({ sessionId: "fresh-session" });
      if (method === "session/prompt") {
        const prompt = params.prompt[0].text;
        const answer = resumed ? "继续 " + prompt : "新开 " + prompt;
        send({ method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
        } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = config.tools.map(tool => ({
    ...tool, args: ["--input-type=module", "-e", fakeTool, nativeSession, nativeToken],
  }));
  const sessions = "/api/sessions?projectId=test&toolId=one";
  const payload = { projectId: "test", toolId: "one", instruction: "使用已存在的上下文", sessionId: nativeSession,
    clientSubmittedAt: "2026-10-21T07:30:00.123Z" };
  const firstService = await launch(config);
  let first;
  try {
    const page = await firstService.request(sessions);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const firstPage = await page.json();
    assert.deepEqual(firstPage.sessions, []);
    assert.equal(typeof firstPage.nextCursor, "string");
    assert.notEqual(firstPage.nextCursor, nativeToken);
    const next = await firstService.request(sessions + "&cursor=" + encodeURIComponent(firstPage.nextCursor));
    const nativePage = await next.json();
    assert.deepEqual(nativePage.sessions, [{ sessionId: nativeSession, title: "已有会话" }]);
    assert.ok(nativePage.nextCursor);
    const aliases = await firstService.request(sessions + "&cursor=" + encodeURIComponent(nativePage.nextCursor));
    assert.deepEqual(await aliases.json(), { sessions: [] });
    assert.equal((await firstService.request(sessions, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);

    const accepted = await firstService.request("/api/tasks", payload, "external");
    assert.equal(accepted.status, 201);
    first = await accepted.json();
    const item = await readState(firstService, first.taskId, 0, "succeeded");
    assert.equal(item.sessionId, nativeSession);
    assert.equal(item.resumeFromAssignmentId, null);
    assert.equal(item.resumed, true);
    assert.equal(item.result.text, "继续 使用已存在的上下文");
    assert.equal(item.clientSubmittedAt, payload.clientSubmittedAt);
    assert.ok(Date.parse(item.startedAt) <= Date.parse(item.promptSentAt));
    assert.ok(Date.parse(item.promptSentAt) <= Date.parse(item.finishedAt));
    const compact = await (await firstService.request(`/api/tasks/${first.taskId}?view=compact&bodies=none`)).json();
    assert.equal(compact.assignments[0].clientSubmittedAt, payload.clientSubmittedAt);
    assert.equal(compact.assignments[0].promptSentAt, item.promptSentAt);
  } finally {
    await firstService.close();
  }

  const service = await launch(config);
  try {
    const replay = { ...payload, clientSubmittedAt: "2026-10-21T07:31:00.123Z" };
    assert.deepEqual(await (await service.request("/api/tasks", replay, "external")).json(), first);
    assert.equal((await readState(service, first.taskId, 0, "succeeded")).clientSubmittedAt, payload.clientSubmittedAt);
    assert.equal((await service.request("/api/tasks", { ...payload, sessionId: "other" }, "external")).status, 409);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const shortcut = { toolId: "one", instruction: "下一轮", resumeFromAssignmentId: first.assignmentId };
    assert.equal((await service.request(path, { ...shortcut, toolId: "two" }, "wrong-tool")).status, 400);
    assert.equal((await service.request(path, { ...shortcut, sessionId: nativeSession }, "both")).status, 400);
    const queuedShortcut = await service.request(path, { ...shortcut, clientSubmittedAt: "2026-02-30T00:00:00.000Z" }, "shortcut");
    assert.equal(queuedShortcut.status, 201);
    const continued = await readState(service, first.taskId, 1, "succeeded");
    assert.equal(continued.sessionId, nativeSession);
    assert.equal(continued.resumeFromAssignmentId, first.assignmentId);
    assert.equal(continued.resumed, true);
    assert.equal(continued.result.text, "继续 下一轮");
    assert.equal(continued.clientSubmittedAt, null);
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "选择项目外会话", sessionId: "other",
    }, "wrong-directory")).status, 201);
    const failed = await readState(service, first.taskId, 2, "failed");
    assert.equal(failed.sessionId, null);
    assert.equal(failed.result, null);
    assert.equal(failed.clientSubmittedAt, null);
    assert.equal(failed.promptSentAt, null);
    assert.match(failed.error, /会话不在当前项目/);
    assert.equal((await service.request(path, {
      toolId: "two", instruction: "另开一轮", sourceResultId: continued.result.resultId,
    }, "handoff")).status, 201);
    const handoff = await readState(service, first.taskId, 3, "succeeded");
    assert.equal(handoff.resumed, false);
    assert.equal(handoff.sessionId, "fresh-session");
    assert.equal(handoff.sourceResultId, continued.result.resultId);
  } finally {
    await service.close();
  }
});

test("ACP 恢复失败时标准错误记录派发、查找取消和方法，省略私密字段", async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  config.tools = [{ ...tools[0], args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...message }));
      if (method === "initialize") send({ result: {
        protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
      } });
      if (method === "session/list" && !params.cwd) send({ result: {
        sessions: [{ sessionId: "private-session-id", cwd: process.cwd() }],
      } });
      if (method === "session/resume") send({ error: {
        code: -32603, message: "private provider message", data: { token: "private credential" },
      } });
    }
  `] }];
  const stderr = t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const response = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", sessionId: "private-session-id", instruction: "private prompt",
    }, "resume-failure");
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    assert.equal((await readState(service, taskId, 0, "failed", 240)).error, "工具恢复会话失败（ACP 通信失败）");
    const entries = stderr.mock.calls.flatMap(call => call.arguments)
      .filter(value => typeof value === "string" && value.includes('"event":"acp_resume_failed"'));
    assert.equal(entries.length, 1);
    assert.doesNotMatch(entries[0], /private-session-id|private provider message|private credential|private prompt/);
    const { event, assignmentId: loggedId, method, lookupScope, directedLookupTimedOut, globalLookupTimedOut, kind, rpcCode } =
      JSON.parse(entries[0]);
    assert.deepEqual({ event, loggedId, method, lookupScope, directedLookupTimedOut, globalLookupTimedOut, kind, rpcCode }, {
      event: "acp_resume_failed", loggedId: assignmentId, method: "session/resume", lookupScope: "global",
      directedLookupTimedOut: true, globalLookupTimedOut: false, kind: "request_rejected", rpcCode: -32603,
    });
  } finally {
    await service.close();
  }
});
