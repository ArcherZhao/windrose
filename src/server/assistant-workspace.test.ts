import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getProjectIdentity } from "../memory/project-key.ts";
import { assistantProjectId } from "./assistant-workspace.ts";
import { ProjectCatalog, projectAvailability, projectDirectoryBinding, projectDirectoryPresentation, type Project } from "./project-management.ts";
import { Store } from "./store.ts";
import { DatabaseSync } from "node:sqlite";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-")));
  const database = join(root, "workstation.sqlite");
  const options = { cwd: join(root, "assistant"), memoryRoot: join(root, "memory"), privatePaths: [database] };
  const stores: Store[] = [];
  t.after(async () => {
    stores.forEach(store => store.close());
    await rm(root, { recursive: true, force: true });
  });
  const openStore = () => {
    const store = new Store(database);
    stores.push(store);
    return store;
  };
  const catalog = (store: Store, config: Project[] = []) => new ProjectCatalog(config, store, process.platform, options);
  return { root, database, options, openStore, catalog };
}

test("无项目时助理惰性创建固定工作目录并持久化身份，重启可复用", async t => {
  const { options, openStore, catalog } = await fixture(t);
  const store = openStore();
  const projects = catalog(store);
  assert.deepEqual(projects.list(), []);
  assert.equal(projects.isAssistantTarget(assistantProjectId), true);
  assert.equal(projects.isAssistantTarget("ordinary"), false);
  assert.deepEqual(projects.listDispatchTargets().map(project => [project.id, project.kind]), [[assistantProjectId, "assistant"]]);
  assert.deepEqual(projectAvailability(projects.assistant()!), {});
  assert.deepEqual(store.assistantWorkspace(), { cwd: null, identity: null, projectId: assistantProjectId });
  await assert.rejects(stat(options.cwd), { code: "ENOENT" });

  const active = projects.requireActive(assistantProjectId);
  const binding = projectDirectoryBinding(options.cwd)!;
  assert.equal(active.cwd, binding.cwd);
  const { volumeUuid, ...saved } = store.assistantWorkspace()!;
  assert.deepEqual(saved, { ...binding, projectId: assistantProjectId });
  if (volumeUuid) assert.match(volumeUuid, /^[a-f0-9]{32}$/);
  await assert.rejects(stat(join(options.cwd, ".git")), { code: "ENOENT" });
  const second = await projects.additionalDirectoriesForSession(assistantProjectId);
  assert.deepEqual(second.directories, []);
  assert.deepEqual(second.bindings, []);
  second.assertCurrent();
  await writeFile(join(options.cwd, "file.txt"), "shared");
  assert.deepEqual(catalog(openStore()).requireActive(assistantProjectId), active);
  assert.equal((await stat(join(options.cwd, "file.txt"))).isFile(), true);
});

test("固定绑定丢失或被替换时助理不可用且保留普通项目", async t => {
  const { root, options, openStore, catalog } = await fixture(t);
  const ordinary = { id: "ordinary", name: "ordinary", cwd: join(root, "ordinary") };
  await mkdir(ordinary.cwd);
  const store = openStore();
  const projects = catalog(store, [ordinary]);
  const original = projects.requireActive(assistantProjectId);
  const prepared = await projects.additionalDirectoriesForSession(assistantProjectId);
  await rename(options.cwd, join(root, "old-assistant"));
  assert.equal(projectAvailability(projects.assistant()!).directoryUnavailable, true);
  assert.throws(() => projects.requireActive(assistantProjectId), /请恢复原目录/);
  await assert.rejects(stat(options.cwd), { code: "ENOENT" });
  await mkdir(options.cwd);
  assert.throws(prepared.assertCurrent, /请恢复原目录/);
  const restarted = catalog(openStore(), [ordinary]);
  assert.throws(() => restarted.requireActive(assistantProjectId), /请恢复原目录/);
  assert.equal(restarted.requireActive(ordinary.id).cwd, ordinary.cwd);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
  await rm(options.cwd, { recursive: true, force: true });
  await rename(join(root, "old-assistant"), options.cwd);
  assert.deepEqual(restarted.requireActive(assistantProjectId), original);
});

for (const source of ["config", "managed"] as const) {
  test(`助理路径换向后仅停用助理，${source} 项目仍可运行与重启`, async t => {
    const { root, options, openStore, catalog } = await fixture(t);
    const cwd = join(root, "ordinary");
    const alias = join(root, "ordinary-alias");
    const moved = join(root, "old-assistant");
    await mkdir(cwd);
    await symlink(cwd, alias, "junction");
    const store = openStore();
    const config: Project[] = source === "config" ? [{ id: "ordinary", name: "ordinary", cwd: alias }] : [];
    const projects = catalog(store, config);
    const ordinaryId = source === "config" ? "ordinary" : (await projects.prepareAdd(cwd, "ordinary", []))();
    const original = projects.requireActive(assistantProjectId);

    await rename(options.cwd, moved);
    await symlink(cwd, options.cwd, "junction");
    assert.equal(projectAvailability(projects.assistant()!).directoryUnavailable, true);
    assert.equal(projects.isAssistantTarget(assistantProjectId), true);
    assert.throws(() => projects.requireActive(assistantProjectId), /请恢复原目录/);
    assert.equal(projects.requireActive(ordinaryId).id, ordinaryId);
    if (source === "managed") {
      projects.update(ordinaryId, { archived: true });
      projects.update(ordinaryId, { archived: false });
      assert.equal(projects.requireActive(ordinaryId).id, ordinaryId);
    }
    assert.deepEqual(projects.excludeReservedDirectories([
      { cwd }, { cwd: alias }, { cwd: moved }, { cwd: options.cwd },
    ]), [{ cwd }, { cwd: alias }]);
    assert.throws(await projects.prepareAdd(moved, undefined, []), /保留给个人助理/);
    assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);

    const restarted = catalog(openStore(), config);
    assert.equal(projectAvailability(restarted.assistant()!).directoryUnavailable, true);
    assert.throws(() => restarted.requireActive(assistantProjectId), /请恢复原目录/);
    assert.equal(restarted.requireActive(ordinaryId).id, ordinaryId);
    await rm(options.cwd);
    await rename(moved, options.cwd);
    assert.deepEqual(restarted.requireActive(assistantProjectId), original);
    assert.equal(restarted.requireActive(ordinaryId).id, ordinaryId);
  });
}

test("首次启用遇到保留 ID 任务冲突时不认领任务", async t => {
  const { options, openStore, catalog } = await fixture(t);
  const store = openStore();
  store.createTask(assistantProjectId, "fixture", "旧任务");
  const projects = catalog(store);
  assert.equal(projects.assistantConflict, true);
  assert.equal(projects.assistant(), undefined);
  assert.equal(store.assistantWorkspace(), undefined);
  assert.throws(() => projects.requireActive(assistantProjectId), /请选择已登记的项目/);
  await assert.rejects(stat(options.cwd), { code: "ENOENT" });
});

test("首次启用遇到保留 ID 项目偏好时不启用助理", async t => {
  const { openStore, catalog } = await fixture(t);
  const store = openStore();
  store.saveToolPreferences(assistantProjectId, "codex", { modelId: "old-model" });
  assert.equal(catalog(store).assistantConflict, true);
  assert.equal(store.assistantWorkspace(), undefined);
  assert.equal(store.toolPreferences(assistantProjectId, "codex").modelId, "old-model");
});

test("首次启用遇到保留 ID 已删除项目记录时不认领为助理", async t => {
  const { root, openStore, catalog } = await fixture(t);
  const store = openStore();
  const oldCwd = join(root, "removed");
  await mkdir(oldCwd);
  const binding = projectDirectoryBinding(oldCwd)!;
  store.addProjectRegistration(assistantProjectId, "removed", oldCwd, binding.identity);
  store.setProjectArchived(assistantProjectId, true);
  store.markProjectDeleted(assistantProjectId);
  const projects = catalog(store);
  assert.equal(projects.assistantConflict, true);
  assert.equal(store.assistantWorkspace(), undefined);
  assert.equal(store.deletedProjectNames()[0]?.id, assistantProjectId);
});

test("登记数据使用保留 ID 时保留记录并禁止作为普通或助理目标", async t => {
  const { root, openStore, catalog } = await fixture(t);
  const store = openStore();
  const cwd = join(root, "legacy");
  await mkdir(cwd);
  store.addProjectRegistration(assistantProjectId, "历史项目", cwd, projectDirectoryBinding(cwd)!.identity);
  const projects = catalog(store);
  assert.equal(projects.assistantConflict, true);
  assert.equal(projects.assistant(), undefined);
  assert.deepEqual(projects.listDispatchTargets(), []);
  assert.throws(() => projects.requireActive(assistantProjectId), /请选择已登记的项目/);
  assert.equal(store.projectRegistration(assistantProjectId)?.name, "历史项目");
});

test("首次启用遇到保留 ID 的普通项目记忆时禁用助理", async t => {
  const { root, options, openStore, catalog } = await fixture(t);
  const store = openStore();
  const oldCwd = join(root, "old-project");
  await mkdir(oldCwd);
  const { key } = getProjectIdentity({ id: assistantProjectId, cwd: oldCwd }, store.memoryIdentity().workstationUuid);
  const legacy = join(options.memoryRoot, "projects", key);
  await mkdir(legacy, { recursive: true });
  assert.equal(catalog(store).assistantConflict, true);
  assert.equal(store.assistantWorkspace(), undefined);
  await rm(legacy, { recursive: true });
  assert.equal(catalog(store).requireActive(assistantProjectId).id, assistantProjectId);
  await mkdir(legacy);
  assert.equal(catalog(openStore()).requireActive(assistantProjectId).id, assistantProjectId);
});

test("普通项目 windrose-assistant 可与助理共存，保留 ID 不得用作项目 ID 或别名", async t => {
  const { root, openStore, catalog } = await fixture(t);
  const store = openStore();
  const ordinary = { id: "windrose-assistant", name: "旧普通项目", cwd: join(root, "ordinary") };
  const reserved = "@windrose-assistant";
  await mkdir(ordinary.cwd);
  for (const config of [
    { ...ordinary, id: reserved },
    { ...ordinary, previousId: reserved },
  ]) {
    assert.throws(() => catalog(store, [config]), /个人助理.*保留|保留.*个人助理/);
    assert.throws(() => new ProjectCatalog([config], store), /个人助理.*保留|保留.*个人助理/);
  }
  const projects = catalog(store, [ordinary]);
  assert.equal(projects.assistant()?.id, reserved);
  assert.equal(projects.isAssistantTarget(ordinary.id), false);
  assert.equal(projects.requireActive(ordinary.id).name, ordinary.name);
  assert.equal(projects.requireActive(ordinary.id).kind, undefined);
  assert.equal(catalog(openStore(), [ordinary]).assistant()?.id, reserved);
});

test("停用助理后，原绑定目录仍受保护且普通项目可用", async t => {
  const { root, options, openStore, catalog } = await fixture(t);
  const alias = join(root, "alias");
  const ordinary = { id: "ordinary", name: "普通项目", cwd: join(root, "ordinary") };
  await mkdir(ordinary.cwd);
  const original = catalog(openStore()).requireActive(assistantProjectId);
  await symlink(options.cwd, alias, "junction");

  const store = openStore();
  const projects = new ProjectCatalog([], store);
  assert.equal(projects.assistant(), undefined);
  assert.equal(projects.isAssistantTarget(assistantProjectId), false);
  assert.throws(() => projects.requireActive(assistantProjectId), /请选择已登记的项目/);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
  assert.throws(await projects.prepareAdd(options.cwd, undefined, []), /保留给个人助理/);
  assert.throws(await projects.prepareAdd(alias, undefined, []), /保留给个人助理/);
  assert.throws(await projects.prepareAdd(ordinary.cwd, undefined, [alias]), /保留给个人助理/);
  assert.deepEqual(projects.excludeReservedDirectories([{ cwd: alias }, { cwd: ordinary.cwd }]), [{ cwd: ordinary.cwd }]);
  for (const config of [
    { ...ordinary, cwd: alias },
    { ...ordinary, previousCwd: alias },
    { ...ordinary, additionalDirectories: [alias] },
  ]) assert.throws(() => new ProjectCatalog([config], store), /个人助理冲突/);
  const id = (await projects.prepareAdd(ordinary.cwd, undefined, []))();
  assert.throws(await projects.prepareAdditionalDirectoriesUpdate(id, [alias]), /保留给个人助理/);
  assert.equal(new ProjectCatalog([], openStore()).requireActive(id).cwd, ordinary.cwd);

  const moved = join(root, "moved");
  await rename(options.cwd, moved);
  await symlink(ordinary.cwd, options.cwd, "junction");
  const restarted = new ProjectCatalog([], openStore());
  assert.equal(restarted.requireActive(id).cwd, ordinary.cwd);
  assert.throws(await restarted.prepareAdd(moved, undefined, []), /保留给个人助理/);

  await rm(options.cwd);
  await rename(moved, options.cwd);
  const enabled = catalog(openStore());
  assert.deepEqual(enabled.requireActive(assistantProjectId), original);
  assert.equal(enabled.requireActive(id).cwd, ordinary.cwd);
});

test("助理目录与普通项目主目录、旧会话及附加目录冲突时不会绑定", async t => {
  const { root, options, openStore, catalog } = await fixture(t);
  const store = openStore();
  await mkdir(options.cwd);
  const alias = join(root, "alias");
  await symlink(options.cwd, alias, "junction");
  const ordinary = { id: "ordinary", name: "ordinary", cwd: join(root, "ordinary") };
  await mkdir(ordinary.cwd);
  for (const config of [
    { ...ordinary, cwd: alias },
    { ...ordinary, previousCwd: alias },
    { ...ordinary, additionalDirectories: [alias] },
  ]) {
    const projects = catalog(store, [config]);
    assert.equal(projectAvailability(projects.assistant()!).directoryUnavailable, true);
    assert.throws(() => projects.requireActive(assistantProjectId), /已被普通项目占用/);
    assert.equal(store.assistantWorkspace()?.cwd, null);
    assert.equal(projects.requireActive(ordinary.id).name, ordinary.name);
  }
  const projects = catalog(store);
  projects.requireActive(assistantProjectId);
  assert.throws(() => catalog(store, [{ ...ordinary, previousCwd: alias }]), /个人助理冲突/);
  assert.throws(await projects.prepareAdd(alias, undefined, []), /保留给个人助理/);
  assert.throws(await projects.prepareAdd(ordinary.cwd, undefined, [alias]), /保留给个人助理/);
  const id = (await projects.prepareAdd(ordinary.cwd, undefined, []))();
  assert.throws(await projects.prepareAdditionalDirectoriesUpdate(id, [alias]), /保留给个人助理/);
  assert.deepEqual(projects.excludeReservedDirectories([{ cwd: alias }, { cwd: ordinary.cwd }]), [{ cwd: ordinary.cwd }]);
  assert.throws(() => projects.update(assistantProjectId, { archived: true }), /未找到/);
  assert.throws(() => projects.update(assistantProjectId, { name: "rename" }), /未找到/);
  assert.throws(() => projects.update(assistantProjectId, { delete: true }), /未找到/);
  await assert.rejects(projects.prepareAdditionalDirectoriesUpdate(assistantProjectId, []), /未找到/);
  assert.equal(store.projectRegistration(assistantProjectId), undefined);
});

test("记忆根与私有文件路径重叠时拒绝助理首次绑定", async t => {
  const { root, options, openStore } = await fixture(t);
  const store = openStore();
  for (const unsafe of [
    { ...options, memoryRoot: options.cwd },
    { ...options, memoryRoot: join(options.cwd, "memory") },
    { ...options, privatePaths: [join(options.cwd, "secret.json")] },
    { ...options, cwd: root },
  ]) {
    const projects = new ProjectCatalog([], store, process.platform, unsafe);
    assert.equal(projectAvailability(projects.assistant()!).directoryUnavailable, true);
    assert.throws(() => projects.requireActive(assistantProjectId), /私有文件或记忆目录重叠/);
    assert.equal(store.assistantWorkspace()?.cwd, null);
  }
});

test("任务历史会话来源须已交付且匹配目标、工具与会话范围", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask(assistantProjectId, "fixture", "任务");
  const session = { scope: "old-scope", id: "session" };
  const lookup = () => store.hasDeliveredProjectSession(assistantProjectId, "fixture", session.id,
    { scope: "new-scope", previousScopes: [session.scope] });
  assert.equal(lookup(), false);
  store.succeed(assignmentId, "结果", session);
  assert.equal(lookup(), true);
  assert.equal(store.hasDeliveredProjectSession("ordinary", "fixture", session.id, session), false);
  assert.equal(store.hasDeliveredProjectSession(assistantProjectId, "other-tool", session.id, session), false);
  assert.equal(store.hasDeliveredProjectSession(assistantProjectId, "fixture", "other-session", session), false);
  assert.equal(store.hasDeliveredProjectSession(assistantProjectId, "fixture", session.id, { scope: "other-scope" }), false);
  store.changeTaskLifecycle(taskId, "archive");
  store.changeTaskLifecycle(taskId, "delete");
  assert.equal(lookup(), false);
});

test("macOS 同卷设备变化可在启动和派发时恢复，读取不写库", async t => {
  const { database, options, openStore } = await fixture(t);
  const store = openStore();
  const volumeUuid = "a".repeat(32);
  const settings = { ...options, readVolumeUuid: () => volumeUuid };
  const initial = new ProjectCatalog([], store, "darwin", settings);
  const original = initial.requireActive(assistantProjectId);
  assert.equal(store.assistantWorkspace()?.volumeUuid, volumeUuid);
  const { dev, ino, birthtimeNs } = await stat(original.cwd, { bigint: true });
  if (!birthtimeNs) return t.skip("文件系统未提供目录创建时间");
  using db = new DatabaseSync(database);
  const stale = `${dev + 1n}:${ino}:${birthtimeNs}`;
  const change = () => db.prepare("UPDATE assistant_workspace SET directory_identity = ?").run(stale);
  db.exec("ALTER TABLE assistant_workspace DROP COLUMN volume_uuid");
  new ProjectCatalog([], openStore(), "darwin", settings);
  assert.equal(store.assistantWorkspace()?.volumeUuid, volumeUuid);
  change();
  const restarted = new ProjectCatalog([], openStore(), "darwin", settings);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
  change();
  const observe = t.mock.method(realpathSync, "native");
  assert.deepEqual(restarted.assistant(), original);
  assert.equal(observe.mock.calls.filter(call => call.arguments[0] === options.cwd).length, 1);
  observe.mock.restore();
  assert.deepEqual(restarted.requireActive(assistantProjectId), original);
  assert.equal(store.assistantWorkspace()?.identity, stale);
  assert.deepEqual(restarted.activateForDispatch(assistantProjectId), original);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
  change();
  for (const uuid of [undefined, "b".repeat(32)]) {
    const other = new ProjectCatalog([], openStore(), "darwin", { ...options, readVolumeUuid: () => uuid });
    assert.equal(projectAvailability(other.assistant()!).needsDirectoryConfirmation, true);
    assert.throws(() => other.activateForDispatch(assistantProjectId), /确认原目录/);
    assert.equal(store.assistantWorkspace()?.identity, stale);
  }
  const different = new ProjectCatalog([], openStore(), "darwin", { ...options, readVolumeUuid: () => "b".repeat(32) });
  const token = projectDirectoryPresentation(different.assistant()!, "darwin").directoryConfirmationToken!;
  different.update(assistantProjectId, { confirmDirectory: token });
  assert.equal(store.assistantWorkspace()?.volumeUuid, "b".repeat(32));
});

test("macOS 人工确认绑定新旧卷，卷变化或证据缺失时旧令牌失效", async t => {
  const { database, options, openStore } = await fixture(t);
  const store = openStore();
  const originalVolume = "a".repeat(32);
  let volume: string | undefined = originalVolume;
  const settings = { ...options, readVolumeUuid: () => volume };
  const catalog = new ProjectCatalog([], store, "darwin", settings);
  const original = catalog.requireActive(assistantProjectId);
  const { dev, ino, birthtimeNs } = await stat(original.cwd, { bigint: true });
  if (!birthtimeNs) return t.skip("文件系统未提供目录创建时间");
  using db = new DatabaseSync(database);
  const stale = `${dev + 1n}:${ino}:${birthtimeNs}`;
  const token = () => {
    const presentation = projectDirectoryPresentation(catalog.assistant()!, "darwin");
    assert.ok(presentation.directoryConfirmationToken);
    return { confirmDirectory: presentation.directoryConfirmationToken };
  };
  const rejectStale = (change: ReturnType<typeof token>) => {
    const before = store.assistantWorkspace();
    assert.throws(() => catalog.update(assistantProjectId, change), (error: any) => error.status === 409);
    assert.deepEqual(store.assistantWorkspace(), before);
  };
  volume = "b".repeat(32);
  const sameDevice = catalog.assistant()!;
  assert.equal(projectAvailability(sameDevice).needsDirectoryConfirmation, true);
  assert.equal(projectDirectoryPresentation(sameDevice, "darwin").directoryDeviceChanged, undefined);
  assert.throws(() => catalog.activateForDispatch(assistantProjectId), /卷.*确认原目录/);
  const sameDeviceToken = token();
  volume = undefined;
  assert.deepEqual(catalog.requireActive(assistantProjectId), original);
  rejectStale(sameDeviceToken);
  volume = "b".repeat(32);
  db.prepare("UPDATE assistant_workspace SET directory_identity = ?").run(stale);
  const forB = token();
  volume = "c".repeat(32);
  rejectStale(forB);
  const forC = token();
  volume = undefined;
  rejectStale(forC);
  const unreadable = token();
  volume = "c".repeat(32);
  rejectStale(unreadable);
  db.prepare("UPDATE assistant_workspace SET volume_uuid = ?").run("d".repeat(32));
  rejectStale(forC);
  const before = store.assistantWorkspace();
  const approval = token();
  let probes = 0;
  const changing = new ProjectCatalog([], openStore(), "darwin", {
    ...options, readVolumeUuid: () => ++probes === 1 ? volume : "e".repeat(32),
  });
  probes = 0;
  assert.throws(() => changing.update(assistantProjectId, approval), (error: any) => error.status === 409);
  assert.deepEqual(store.assistantWorkspace(), before);
  catalog.update(assistantProjectId, token());
  assert.equal(store.assistantWorkspace()?.volumeUuid, volume);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
});

test("macOS 无原卷证据时启动和运行期均需人工确认，过期凭据不能改写绑定", async t => {
  const { root, options, openStore } = await fixture(t);
  const store = openStore();
  const ordinary = { id: "ordinary", name: "ordinary", cwd: join(root, "ordinary") };
  await mkdir(ordinary.cwd);
  const initial = new ProjectCatalog([ordinary], store, "darwin", options);
  const original = initial.requireActive(assistantProjectId);
  const { dev, ino, birthtimeNs } = await stat(original.cwd, { bigint: true });
  if (!birthtimeNs) return t.skip("文件系统未提供目录创建时间");
  const identity = (device: bigint) => `${device}:${ino}:${birthtimeNs}`;
  const stale = identity(dev + 1n);
  const newer = identity(dev + 2n);
  assert.equal(store.confirmAssistantDirectory(original.cwd, stale, original.directoryIdentity!,
    { previous: store.assistantWorkspace()?.volumeUuid }), true);
  const pending = (catalog: ProjectCatalog) => {
    const project = catalog.assistant()!;
    assert.equal(projectAvailability(project).directoryUnavailable, true);
    assert.equal(projectAvailability(project).needsDirectoryConfirmation, true);
    assert.throws(() => catalog.requireActive(assistantProjectId), /确认原目录/);
    assert.throws(() => catalog.toolOptionsTarget(assistantProjectId), /确认原目录/);
    const presentation = projectDirectoryPresentation(project, catalog.platform);
    assert.equal(presentation.directoryDeviceChanged, true);
    assert.match(presentation.directoryConfirmationToken!, /^[a-f0-9]{64}$/);
    return { confirmDirectory: presentation.directoryConfirmationToken! };
  };
  const runtimeToken = pending(initial);
  assert.equal(store.assistantWorkspace()?.identity, stale);
  const observe = t.mock.method(realpathSync, "native");
  const restarted = new ProjectCatalog([ordinary], openStore(), "darwin", options);
  assert.equal(observe.mock.calls.filter(call => call.arguments[0] === ordinary.cwd).length, 1);
  assert.equal(store.assistantWorkspace()?.identity, stale);
  assert.deepEqual(pending(restarted), runtimeToken);
  assert.equal(store.confirmAssistantDirectory(original.cwd, newer, stale), true);
  assert.throws(() => restarted.update(assistantProjectId, runtimeToken), /刷新项目列表/);
  assert.equal(store.assistantWorkspace()?.identity, newer);
  const token = pending(restarted);
  const moved = join(root, "original");
  await rename(options.cwd, moved);
  await mkdir(options.cwd);
  assert.throws(() => restarted.update(assistantProjectId, token), /刷新项目列表/);
  assert.equal(store.assistantWorkspace()?.identity, newer);
  await rm(options.cwd, { recursive: true });
  await rename(moved, options.cwd);
  const conflicting = new ProjectCatalog([], openStore(), "darwin", { ...options, memoryRoot: options.cwd });
  assert.throws(() => conflicting.update(assistantProjectId, token), /刷新项目列表/);
  assert.equal(store.assistantWorkspace()?.identity, newer);
  const alias = join(root, "ordinary-alias");
  await symlink(ordinary.cwd, alias, "junction");
  const withAlias = new ProjectCatalog([{ ...ordinary, cwd: alias }], openStore(), "darwin", options);
  await rm(alias);
  await symlink(options.cwd, alias, "junction");
  assert.throws(() => withAlias.update(assistantProjectId, token), /刷新项目列表/);
  assert.equal(store.assistantWorkspace()?.identity, newer);
  assert.equal(restarted.update(assistantProjectId, token), assistantProjectId);
  assert.deepEqual(restarted.requireActive(assistantProjectId), original);
  assert.throws(() => restarted.update(assistantProjectId, token), /无需确认/);
  assert.equal(store.assistantWorkspace()?.identity, original.directoryIdentity);
  observe.mock.resetCalls();
  new ProjectCatalog([ordinary], openStore(), "darwin", options);
  assert.equal(observe.mock.calls.filter(call => call.arguments[0] === ordinary.cwd).length, 1);
});

test("助理目录仅创建时间或 inode 变化、非 macOS 设备号变化均不能确认", async t => {
  const { options, openStore } = await fixture(t);
  const store = openStore();
  const original = new ProjectCatalog([], store, "darwin", { ...options, readVolumeUuid: () => undefined }).requireActive(assistantProjectId);
  const { dev, ino, birthtimeNs } = await stat(original.cwd, { bigint: true });
  if (!birthtimeNs) return t.skip("文件系统未提供目录创建时间");
  for (const [platform, identity] of [
    ["darwin", `${dev}:${ino}:${birthtimeNs + 1n}`],
    ["darwin", `${dev}:${ino + 1n}:${birthtimeNs}`],
    ["linux", `${dev + 1n}:${ino}:${birthtimeNs}`],
  ] as const) {
    assert.equal(store.confirmAssistantDirectory(original.cwd, identity, store.assistantWorkspace()!.identity!), true);
    const projects = new ProjectCatalog([], openStore(), platform, options);
    const assistant = projects.assistant()!;
    assert.equal(projectAvailability(assistant).directoryUnavailable, true);
    assert.equal(projectAvailability(assistant).needsDirectoryConfirmation, undefined);
    assert.equal(projectDirectoryPresentation(assistant, platform).directoryConfirmationToken, undefined);
    assert.throws(() => projects.requireActive(assistantProjectId), /请恢复原目录/);
    assert.throws(() => projects.update(assistantProjectId, { confirmDirectory: "0".repeat(64) }), /刷新项目列表/);
    assert.equal(store.assistantWorkspace()?.identity, identity);
  }
});
