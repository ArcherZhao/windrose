import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { assistantProjectId } from "./assistant-workspace.ts";
import { ProjectCatalog, projectDirectoryBinding } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import { projectManagementPath, registerProjectManagementRoutes } from "./routes/project-management.ts";
import { Store } from "./store.ts";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-project-directories-")));
  const store = new Store(join(root, "workstation.sqlite"));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const projects = new ProjectCatalog([], store);
  const [cwd, shared, other] = ["main", "shared", "other"].map(path => join(root, path));
  await Promise.all([cwd, shared, other].map(path => mkdir(path)));
  const id = (await projects.prepareAdd(cwd, "fixture", []))();
  return { store, projects, id, shared, other };
}

test("会话额外目录校验拒绝在异步准备后被撤销或新增的授权", async t => {
  const { projects, id, shared } = await fixture(t);
  const empty = await projects.additionalDirectoriesForSession(id);
  assert.deepEqual(empty.directories, []);
  empty.assertCurrent();
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  assert.throws(empty.assertCurrent, /额外目录配置已变化/);

  const active = await projects.additionalDirectoriesForSession(id);
  assert.deepEqual(active.directories, [shared]);
  active.assertCurrent();
  const commitClear = await projects.prepareAdditionalDirectoriesUpdate(id, []);
  const validating = projects.additionalDirectoriesForSession(id);
  commitClear();
  await assert.rejects(validating, /额外目录配置已变化/);
  assert.throws(active.assertCurrent, /额外目录配置已变化/);
  assert.deepEqual((await projects.additionalDirectoriesForSession(id)).directories, []);
});

test("两个在事务外校验的编辑不会覆盖先提交的目录设置", async t => {
  const { projects, id, shared, other } = await fixture(t);
  const [first, second] = await Promise.all([
    projects.prepareAdditionalDirectoriesUpdate(id, [shared]),
    projects.prepareAdditionalDirectoriesUpdate(id, [other]),
  ]);
  assert.equal(first(), id);
  assert.throws(second, /额外目录配置已变化/);
  assert.deepEqual((await projects.additionalDirectoriesForSession(id)).directories, [shared]);
});

test("额外目录不可用后仍可重放登记回执", async t => {
  const { store, projects, id, shared, other } = await fixture(t);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof RequestError ? error.status : 500).send());
  registerProjectManagementRoutes(app, {
    projects, requireTool: () => { throw new Error("未启用工具"); }, config: { timeoutMs: 1000 }, discoveryCwd: other,
    replay: (request, target, input) => store.commandReplay("owner", String(request.headers["idempotency-key"]), target, input),
    write: (request, target, input, action) => store.command("owner", String(request.headers["idempotency-key"]), target, input, action),
  });
  const post = (url: string, requestId: string) => app.inject({ method: "POST", url,
    headers: { "idempotency-key": requestId }, payload: { additionalDirectories: [shared] } });
  const editPath = `${projectManagementPath}/projects/${id}`;
  try {
    const initial = await post(editPath, "edit");
    assert.equal(initial.statusCode, 200);
    await rename(shared, join(other, "moved"));
    const replay = await post(editPath, "edit");
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json(), initial.json());
    assert.equal((await post(editPath, "new-request")).statusCode, 400);
  } finally { await app.close(); }
});

test("一次工作区复核仅读取各实际目录一次，续排沿用会话绑定并复核目录重建", async t => {
  const { store, shared, other } = await fixture(t);
  const cwd = join(other, "project");
  await mkdir(cwd);
  const assistant = join(other, "assistant");
  const projects = new ProjectCatalog([{ id: "plain", name: "plain", cwd, additionalDirectories: [shared] }], store,
    process.platform, { cwd: assistant, memoryRoot: join(other, "memory"), privatePaths: [] });
  projects.requireActive(assistantProjectId);

  const workspace = projects.toolWorkspace("plain");
  const prepared = await projects.additionalDirectoriesForSession("plain");
  workspace.bindSession(workspace.cwd, prepared.directories, prepared.assertCurrent, prepared.bindings);
  const expected = { primary: projectDirectoryBinding(cwd), additional: prepared.bindings };

  const observe = t.mock.method(realpathSync, "native");
  const assistantBinding = t.mock.method(store, "assistantWorkspace");
  const count = (path: string) => observe.mock.calls.filter(call => call.arguments[0] === path).length;

  workspace.check();
  assert.equal(count(cwd), 1);
  assert.equal(count(shared), 1);
  assert.equal(assistantBinding.mock.callCount(), 1);

  observe.mock.resetCalls();
  assistantBinding.mock.resetCalls();
  assert.deepEqual(workspace.captureSessionBinding(), expected);
  assert.equal(count(cwd), 1);
  assert.equal(count(shared), 1);
  assert.equal(assistantBinding.mock.callCount(), 1);

  await rename(shared, join(other, "saved-shared"));
  await mkdir(shared);
  assert.throws(workspace.check, /额外目录配置已变化/);
  assert.throws(workspace.captureSessionBinding, /额外目录配置已变化/);
  await rm(shared, { recursive: true });
  await rename(join(other, "saved-shared"), shared);
  assert.deepEqual(workspace.captureSessionBinding(), expected);
});

test("单次复核分别检查配置别名和规范路径，别名换向时不使用上次读数", async t => {
  const { store, shared, other } = await fixture(t);
  const cwd = join(other, "project");
  const alias = join(other, "extra-alias");
  const replacement = join(other, "replacement");
  await Promise.all([mkdir(cwd), mkdir(replacement)]);
  await symlink(shared, alias, "junction");
  const projects = new ProjectCatalog([{ id: "plain", name: "plain", cwd, additionalDirectories: [alias] }], store);
  const workspace = projects.toolWorkspace("plain");
  const prepared = await projects.additionalDirectoriesForSession("plain");
  workspace.bindSession(workspace.cwd, prepared.directories, prepared.assertCurrent, prepared.bindings);
  const observe = t.mock.method(realpathSync, "native");
  workspace.check();
  assert.equal(observe.mock.calls.filter(call => call.arguments[0] === alias).length, 1);
  assert.equal(observe.mock.calls.filter(call => call.arguments[0] === shared).length, 1);

  await unlink(alias);
  await symlink(replacement, alias, "junction");
  assert.throws(workspace.check, /额外目录配置已变化/);
  assert.throws(workspace.captureSessionBinding, /额外目录配置已变化/);
});

test("网页项目复核不会为无关配置项目及旧会话路径增加完整目录解析", async t => {
  const { store, id, shared, other } = await fixture(t);
  const projects = new ProjectCatalog([{ id: "plain", name: "plain", cwd: shared, previousCwd: other }], store);
  const workspace = projects.toolWorkspace(id);
  const observe = t.mock.method(realpathSync, "native");
  workspace.check();
  assert.deepEqual(observe.mock.calls.map(call => call.arguments[0]).filter(path => path === shared || path === other), []);
});
