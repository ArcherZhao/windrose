import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { promises as fs } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import Fastify from "fastify";
import { assistantProjectId } from "./assistant-workspace.ts";
import { assertPaExecutionSnapshot, createPaExecutionSnapshot } from "./pa-execution.ts";
import { ProjectCatalog, projectAvailability, projectDirectoryBinding, projectDirectoryPresentation,
  projectDirectorySettings } from "./project-management.ts";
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
  return { store, projects, id, shared, other, cwd, database: join(root, "workstation.sqlite") };
}

test("macOS 登记目录仅设备号变化时可派发，查询保留旧绑定并在实际使用时恢复", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { projects, store, id, cwd, shared, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  const original = store.projectRegistration(id)!;
  assert.match(original.volumeUuid!, /^[a-f0-9]{32}$/);
  assert.match(original.additionalDirectoryBindings![0]!.volumeUuid!, /^[a-f0-9]{32}$/);
  const stale = (identity: string) => identity.replace(/^\d+/, device => String(BigInt(device) + 1n));
  const extra = original.additionalDirectoryBindings![0]!;
  using db = new DatabaseSync(database);
  const change = () => db.prepare("UPDATE project_registrations SET directory_identity=?, additional_directories=? WHERE id=?")
    .run(stale(original.directoryIdentity!), JSON.stringify([{ ...extra, identity: stale(extra.identity) }]), id);
  change();
  const project = projects.list().find(item => item.id === id)!;
  assert.deepEqual(projectAvailability(project), {});
  assert.equal(projectDirectoryPresentation(project).directoryConfirmationToken, undefined);
  assert.equal(projects.requireActive(id).cwd, cwd);
  assert.equal(store.projectRegistration(id)?.directoryIdentity, stale(original.directoryIdentity!));
  const preview = projects.toolOptionsTarget(id);
  const prepared = await projects.additionalDirectoriesForSession(id, projectDirectorySettings(preview.project));
  preview.workspace.bindSession(preview.workspace.cwd, prepared.directories, prepared.assertCurrent, prepared.bindings);
  assert.equal(store.projectRegistration(id)?.directoryIdentity, stale(original.directoryIdentity!));
  assert.equal(store.projectRegistration(id)?.additionalDirectoryBindings![0]!.identity, stale(extra.identity));
  projects.activateForDispatch(id);
  const sessions = await Promise.all([projects.additionalDirectoriesForSession(id), projects.additionalDirectoriesForSession(id)]);
  for (const session of sessions) {
    assert.deepEqual(session.bindings, [projectDirectoryBinding(shared)]);
    session.assertCurrent();
  }
  assert.deepEqual(store.projectRegistration(id), original);
  change();
  const restarted = new ProjectCatalog([], store);
  assert.equal(store.projectRegistration(id)?.directoryIdentity, original.directoryIdentity);
  await restarted.additionalDirectoriesForSession(id);
  assert.deepEqual(store.projectRegistration(id), original);
});

test("macOS 已知异卷不能自动恢复，缺少原卷证据仍须确认", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { projects, store, id, shared, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  const original = store.projectRegistration(id)!;
  const extra = original.additionalDirectoryBindings![0]!;
  const foreign = original.volumeUuid === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32);
  using db = new DatabaseSync(database);
  db.prepare("UPDATE project_registrations SET volume_uuid=?, additional_directories=? WHERE id=?")
    .run(foreign, JSON.stringify([{ ...extra, volumeUuid: foreign }]), id);
  const project = projects.list().find(item => item.id === id)!;
  const presentation = projectDirectoryPresentation(project);
  assert.equal(presentation.directoryVolumeChanged, true);
  assert.throws(() => projects.activateForDispatch(id), /目录/);
  const other = foreign === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32);
  const replacement = other === original.volumeUuid ? "c".repeat(32) : other;
  db.prepare("UPDATE project_registrations SET volume_uuid=? WHERE id=?").run(replacement, id);
  assert.throws(() => projects.update(id, { confirmDirectory: presentation.directoryConfirmationToken! }), /刷新项目列表/);
  assert.equal(store.projectRegistration(id)?.volumeUuid, replacement);
  db.prepare("UPDATE project_registrations SET volume_uuid=? WHERE id=?").run(foreign, id);
  projects.update(id, { confirmDirectory: presentation.directoryConfirmationToken! });
  assert.equal(store.projectRegistration(id)?.volumeUuid, original.volumeUuid);
  await assert.rejects(projects.additionalDirectoriesForSession(id), /额外目录不可用或已变化/);
  db.prepare("UPDATE project_registrations SET volume_uuid=NULL, directory_identity=? WHERE id=?")
    .run(original.directoryIdentity!.replace(/^\d+/, device => String(BigInt(device) + 1n)), id);
  const unverified = new ProjectCatalog([], store);
  assert.equal(projectAvailability(unverified.list()[0]!).needsDirectoryConfirmation, true);
  assert.throws(() => unverified.activateForDispatch(id), /目录/);
});

test("同卷恢复遇重复项目时保留原绑定，归档冲突项目后可恢复", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { store, id, cwd, database } = await fixture(t);
  const original = store.projectRegistration(id)!;
  const stale = original.directoryIdentity!.replace(/^\d+/, device => String(BigInt(device) + 1n));
  using db = new DatabaseSync(database);
  db.prepare("UPDATE project_registrations SET directory_identity=? WHERE id=?").run(stale, id);
  store.addProjectRegistration("duplicate", "重复项目", cwd, original.directoryIdentity!, [], original.volumeUuid);
  const projects = new ProjectCatalog([], store);
  assert.throws(() => projects.activateForDispatch(id), /两个启用的项目/);
  assert.equal(store.projectRegistration(id)?.directoryIdentity, stale);
  projects.update("duplicate", { archived: true });
  projects.activateForDispatch(id);
  assert.deepEqual(store.projectRegistration(id), original);
});

test("卷信息补录不改变 PA 授权快照，实际目录变化仍需重新预览", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { store, projects, id, shared, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  const original = store.projectRegistration(id)!;
  const first = original.additionalDirectoryBindings![0]!;
  using db = new DatabaseSync(database);
  db.prepare("UPDATE project_registrations SET volume_uuid=NULL, additional_directories=? WHERE id=?")
    .run(JSON.stringify([projectDirectoryBinding(shared)]), id);
  const input = (catalog: ProjectCatalog) => ({
    workstationUuid: "fixture", project: catalog.requireActive(id), approvalEnabled: false,
    tool: { id: "codex", name: "codex", command: process.execPath, args: [], defaultMode: "workspace-write" },
  });
  const snapshot = createPaExecutionSnapshot(input(projects));
  const catalog = new ProjectCatalog([], store);
  await catalog.initializeAdditionalBindings();
  assert.deepEqual(store.projectRegistration(id), original);
  assertPaExecutionSnapshot(snapshot, input(catalog));
  const write = t.mock.method(store, "replaceProjectAdditionalDirectories");
  await catalog.initializeAdditionalBindings();
  assert.equal(write.mock.callCount(), 0);
  const volumeUuid = first.volumeUuid === "a".repeat(32) ? "b".repeat(32) : "a".repeat(32);
  db.prepare("UPDATE project_registrations SET additional_directories=? WHERE id=?")
    .run(JSON.stringify([{ ...first, volumeUuid }]), id);
  assert.throws(() => assertPaExecutionSnapshot(snapshot, input(catalog)), /重新预览/);
});

test("补录期间用户移除旧额外目录，启动核验不得恢复被撤销的目录", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { store, projects, id, shared, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  using db = new DatabaseSync(database);
  db.prepare("UPDATE project_registrations SET additional_directories=? WHERE id=?")
    .run(JSON.stringify([projectDirectoryBinding(shared)]), id);
  const clear = await projects.prepareAdditionalDirectoriesUpdate(id, []);
  const migrating = projects.initializeAdditionalBindings();
  clear();
  await migrating;
  assert.equal(store.projectRegistration(id)?.additionalDirectoryBindings, undefined);
});

test("启动补录遇慢目录按时返回，迟到的读取不回写或继续探测", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { store, projects, id, shared, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  using db = new DatabaseSync(database);
  const previous = [projectDirectoryBinding(shared)];
  db.prepare("UPDATE project_registrations SET additional_directories=? WHERE id=?")
    .run(JSON.stringify(previous), id);
  const pending = Promise.withResolvers<string>();
  const original = fs.realpath;
  const reads = t.mock.method(fs, "realpath", async (path: string) =>
    path === shared ? pending.promise : original(path));
  syncBuiltinESMExports();
  const fallback = setTimeout(() => pending.resolve(shared), 150);
  try {
    await projects.initializeAdditionalBindings(10);
    assert.equal(reads.mock.callCount(), 1);
    pending.resolve(shared);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(reads.mock.callCount(), 1);
    assert.deepEqual(store.projectRegistration(id)?.additionalDirectoryBindings, previous);
  } finally {
    clearTimeout(fallback);
    pending.resolve(shared);
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test("卷信息暂不可读时允许撤销另一额外目录，保留已登记的卷身份", async t => {
  if (process.platform !== "darwin") return t.skip("仅 macOS 支持卷身份核验");
  const { store, projects, id, shared, other, database } = await fixture(t);
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared, other]))();
  const first = store.projectRegistration(id)!.additionalDirectoryBindings![0]!;
  assert.ok(first.volumeUuid);
  const script = `
    import { Store } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
    import { ProjectCatalog } from ${JSON.stringify(new URL("./project-management.ts", import.meta.url).href)};
    const [database, id, shared] = process.argv.slice(1);
    const store = new Store(database);
    const projects = new ProjectCatalog([], store);
    (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
    store.close();
  `;
  await promisify(execFile)(process.execPath, ["--no-experimental-ffi", "--input-type=module", "-e", script, database, id, shared]);
  assert.deepEqual(store.projectRegistration(id)?.additionalDirectoryBindings, [first]);
});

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
