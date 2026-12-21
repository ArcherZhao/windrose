import assert from "node:assert/strict";
import test from "node:test";
import { pendingCommandStore } from "./pending-commands.js";
import { createWorkspaceClient } from "./workspace-client.js";
import { workstationScope } from "./workstation-scope.js";

function browserStorage(entries = []) {
  const values = new Map(entries);
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index],
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

function installBrowserStorage(t, storage) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
}

test("旧待核对派单保留原幂等键、输入和状态，确认后从两种键下清除", () => {
  const command = { key: "original", path: "/api/tasks", input: { projectId: "tessera", objective: "待核对" } };
  const oldKey = "tessera.pending.original";
  const newKey = "windrose.pending.original";
  const storage = browserStorage([[oldKey, JSON.stringify(command)]]);
  const pending = pendingCommandStore(workstationScope("/"), storage);

  assert.deepEqual(pending.list(), [command]);
  const updated = { ...command, imageRecovery: "verify" };
  pending.save(updated);
  assert.deepEqual(JSON.parse(storage.getItem(newKey)), updated);
  assert.deepEqual(pending.list(), [updated]);
  pending.remove(command.key);
  assert.equal(storage.getItem(oldKey), null);
  assert.deepEqual(pending.list(), []);
});

test("同源实例与本机待核对命令各自保留，无法把原命令写入另一个实例", () => {
  const storage = browserStorage();
  const macScope = workstationScope("/w/mac/");
  const pcScope = workstationScope("/w/pc/");
  const mac = pendingCommandStore(macScope, storage);
  const pc = pendingCommandStore(pcScope, storage);
  const local = pendingCommandStore(workstationScope("/"), storage);
  const command = { key: "same-key", path: "/api/tasks", input: { projectId: "same-project" } };
  const macCommand = { ...command, instanceId: "mac" };
  const pcCommand = { ...command, instanceId: "pc" };

  local.save(command);
  mac.save(macCommand);
  pc.save(pcCommand);
  assert.deepEqual(local.list(), [command]);
  assert.deepEqual(mac.list(), [macCommand]);
  assert.deepEqual(pc.list(), [pcCommand]);
  assert.throws(() => pc.save(macCommand), /实例/);
  assert.throws(() => pc.save(command), /实例/);
  assert.throws(() => local.save(macCommand), /实例/);

  mac.remove(command.key);
  assert.deepEqual(mac.list(), []);
  assert.deepEqual(pc.list(), [pcCommand]);
  assert.deepEqual(local.list(), [command]);

  storage.setItem(pcScope.storageKey("pending.copy"), JSON.stringify({ ...macCommand, key: "copy" }));
  assert.deepEqual(pc.list(), [pcCommand]);
});

test("同名代理实例的不同目标绑定不会复用或清除对方的回执", () => {
  const storage = browserStorage();
  const options = { targetBinding: "a".repeat(64), shareOrigin: "https://original.example" };
  const original = workstationScope("/w/mac/", options);
  const next = workstationScope("/w/mac/", { targetBinding: "b".repeat(64), shareOrigin: "https://next.example" });
  const oldCommands = pendingCommandStore(original, storage);
  const newCommands = pendingCommandStore(next, storage);
  const directCommands = pendingCommandStore(workstationScope("/w/mac/"), storage);
  const command = { key: "same", path: "/api/tasks", instanceId: "mac", targetBinding: options.targetBinding };

  oldCommands.save(command);
  assert.deepEqual(oldCommands.list(), [command]);
  assert.deepEqual(newCommands.list(), []);
  assert.deepEqual(directCommands.list(), []);
  assert.throws(() => newCommands.save(command), /实例/);
  assert.throws(() => directCommands.save(command), /实例/);
  storage.setItem(next.storageKey("pending.same"), JSON.stringify(command));
  assert.deepEqual(newCommands.list(), []);
  newCommands.remove("same");
  assert.deepEqual(oldCommands.list(), [command]);
});

test("只响应当前实例的待核对键和本机入口的旧键", () => {
  const storage = browserStorage();
  const mac = pendingCommandStore(workstationScope("/w/mac/"), storage);
  const pc = pendingCommandStore(workstationScope("/w/pc/"), storage);
  const local = pendingCommandStore(workstationScope("/"), storage);
  const affects = (store, key) => store.affectsStorageEvent({ key, storageArea: storage });

  assert.equal(affects(mac, "windrose.instance.mac.pending.original"), true);
  assert.equal(affects(pc, "windrose.instance.mac.pending.original"), false);
  assert.equal(affects(local, "windrose.instance.mac.pending.original"), false);
  assert.equal(affects(mac, "windrose.instance.mac.pending."), false);
  assert.equal(affects(mac, "windrose.instance.mac.lastDispatch"), false);
  assert.equal(affects(local, "windrose.pending.original"), true);
  assert.equal(affects(local, "tessera.pending.original"), true);
  assert.equal(affects(mac, "tessera.pending.original"), false);
  assert.equal(affects(local, "tessera.lastDispatch"), false);
});

test("只响应自身 localStorage 区域的清空和修改", () => {
  const storage = browserStorage();
  const differentStorage = browserStorage();
  const mac = pendingCommandStore(workstationScope("/w/mac/"), storage);
  const local = pendingCommandStore(workstationScope("/"), storage);
  const key = "windrose.instance.mac.pending.original";

  assert.equal(mac.affectsStorageEvent({ key: null, storageArea: storage }), true);
  assert.equal(local.affectsStorageEvent({ key: null, storageArea: storage }), true);
  assert.equal(mac.affectsStorageEvent({ key: null, storageArea: differentStorage }), false);
  assert.equal(mac.affectsStorageEvent({ key, storageArea: differentStorage }), false);
  assert.equal(mac.affectsStorageEvent({ key, storageArea: null }), false);
});

test("localStorage 缺失或读取被拒绝时忽略存储事件", t => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete globalThis.localStorage;
  });
  const pending = pendingCommandStore(workstationScope("/"));
  const event = { key: null, storageArea: null };

  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: undefined });
  assert.equal(pending.affectsStorageEvent(event), false);

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() { throw new Error("storage blocked"); },
  });
  assert.equal(pending.affectsStorageEvent(event), false);
});

test("手动交接材料仅留在当前页面内存，刷新后保留核对信息与材料缺失标记", () => {
  const storage = browserStorage();
  const scope = workstationScope("/");
  const pending = pendingCommandStore(scope, storage);
  const command = { key: "manual", path: "/api/tasks/task/assignments/material", input: {
    sourceResultId: "result", sourceRange: { start: 0, end: 7 }, material: { text: "只保存在内存", includeTests: true },
  } };
  pending.save(command);
  assert.deepEqual(pending.list(), [command]);
  assert.doesNotMatch(storage.getItem("windrose.pending.manual"), /只保存在内存/);
  const refreshed = pendingCommandStore(scope, storage);
  assert.deepEqual(refreshed.list(), [{ ...command, materialTextMissing: true,
    input: { ...command.input, material: { includeTests: true } } }]);
  pending.remove(command.key);
  assert.deepEqual(pending.list(), []);
});

test("显式保留文本草稿时，刷新后仍能按原键恢复手动材料请求", () => {
  const storage = browserStorage();
  const scope = workstationScope("/");
  const command = { key: "manual", path: "/api/tasks/task/assignments/material",
    input: { sourceResultId: "r", material: { text: "允许保留的片段" } } };
  pendingCommandStore(scope, storage).save(command, { keepMaterialText: true });
  assert.deepEqual(pendingCommandStore(scope, storage).list(), [command]);
});

for (const [method, field, value] of [
  ["markContextRecovery", "contextRecovery", "references-downgraded"],
  ["updatePendingRecovery", "imageRecovery", "rejected"],
]) {
  test(`另一标签页删除命令后，迟到的 ${field} 仅影响首发标签页的本地记录`, t => {
    const storage = browserStorage();
    installBrowserStorage(t, storage);
    const scope = workstationScope("/");
    const origin = createWorkspaceClient(scope);
    const observer = createWorkspaceClient(scope);
    const command = { key: "late", path: "/api/tasks/task/assignments/recent", input: { instruction: "原指令" } };
    origin.savePending(command, { retainInTab: true });
    assert.deepEqual(observer.pendingCommands(), [command]);
    observer.removePending(command.key);

    origin[method](command, value);
    observer[method](command, value);
    assert.deepEqual(origin.pendingCommands(), [{ ...command, [field]: value }]);
    assert.deepEqual(observer.pendingCommands(), []);
    assert.equal(storage.getItem("windrose.pending.late"), null);
  });
}

test("共享恢复状态兼容旧键、原有内联标记和仅在当前标签保存的手动材料", t => {
  const legacy = { key: "legacy", path: "/api/tasks/task/assignments/assignment/review",
    contextRecovery: "review-action-downgraded", input: { instruction: "审稿" } };
  const storage = browserStorage([["tessera.pending.legacy", JSON.stringify(legacy)]]);
  installBrowserStorage(t, storage);
  const scope = workstationScope("/");
  const origin = createWorkspaceClient(scope);
  const observer = createWorkspaceClient(scope);
  assert.equal(origin.clearContextRecovery(legacy), true);
  assert.equal(observer.pendingCommands()[0].contextRecovery, undefined);
  assert.equal(storage.getItem("tessera.pending.legacy"), JSON.stringify(legacy));
  assert.equal(storage.getItem("windrose.pending.legacy"), null);
  assert.equal(origin.clearContextRecovery(legacy), false);

  const command = { key: "material", path: "/api/tasks/task/assignments/material", input: { material: { text: "仅原页留存" } } };
  origin.savePending(command);
  observer.markContextRecovery(command, "identity-changed");
  assert.equal(origin.pendingCommands().find(item => item.key === command.key).input.material.text, "仅原页留存");
  assert.equal(observer.pendingCommands().find(item => item.key === command.key).contextRecovery, "identity-changed");
  assert.doesNotMatch(storage.getItem("windrose.pending.material"), /仅原页留存/);
});

test("已移除的人工核对请求不再进入待核对队列", t => {
  const key = "windrose.pending.retired-resolve";
  const value = JSON.stringify({ key: "retired-resolve", path: "/api/assignments/assignment/resolve", input: {} });
  const storage = browserStorage([[key, value]]);
  installBrowserStorage(t, storage);
  const client = createWorkspaceClient(workstationScope("/"));
  assert.deepEqual(client.pendingCommands(), []);
  assert.equal(storage.getItem(key), value);
});

test("跨机交接待核对记录始终只保留摘要，刷新后仍保留原请求键", () => {
  const storage = browserStorage();
  const scope = workstationScope("/");
  const first = pendingCommandStore(scope, storage);
  first.save({ key: "external-key", path: "/api/tasks", externalDigest: "digest",
    input: { instruction: "secret-instruction", material: { kind: "external", quote: { text: "secret-material" } } },
    draft: { key: "hidden" } }, { keepMaterialText: true });
  first.markReceiptMissing("external-key");
  const refreshed = pendingCommandStore(scope, storage);
  assert.equal(refreshed.list()[0].receiptMissing, true);
  assert.equal(refreshed.list()[0].key, "external-key");
  assert.equal(refreshed.list()[0].externalDigest, "digest");
  assert.equal(refreshed.list()[0].input, undefined);
  assert.equal(refreshed.list()[0].draft, undefined);
  assert.doesNotMatch(storage.getItem("windrose.pending.external-key"), /secret-/);
});
