import assert from "node:assert/strict";
import test from "node:test";
import { compareSidebarObservations, mergeSidebarRows, sidebarObservation, stampSidebarTasks } from "./sidebar-task-order.js";

const active = (revision, sequence, canArchive = true) => sidebarObservation("active", revision, sequence, {
  taskId: "task", taskRevision: revision, canArchive,
});

test("任务版本优先于请求与响应顺序，同版生命周期冲突从严", () => {
  const archived = sidebarObservation("archived", 3, 2);
  assert.ok(compareSidebarObservations(active(2, 9), archived) < 0);
  assert.ok(compareSidebarObservations(active(3, 9), archived) < 0);
  assert.ok(compareSidebarObservations(active(4, 1), archived) > 0);
  assert.ok(compareSidebarObservations(sidebarObservation("archived", undefined, 9), active(2, 1)) < 0);
  assert.ok(compareSidebarObservations(active(undefined, 1), sidebarObservation("archived", undefined, 2)) < 0);
  assert.ok(compareSidebarObservations(active(undefined, 3), sidebarObservation("archived", undefined, 2)) > 0);
});

test("使用更新的任务状态并保留同版主列表行，出窗仍使用最新摘要", () => {
  const old = active(2, 1);
  const fresh = active(4, 2, false);
  const ordinary = [{ ...old.entry, label: "main" }];
  const record = new Map([["task", { ...fresh, stale: true }]]);
  assert.deepEqual(mergeSidebarRows(ordinary, record).get("task"), { entry: fresh.entry, stale: true });
  assert.deepEqual(mergeSidebarRows([], record).get("task"), { entry: fresh.entry, stale: true });
  const sameRevision = [{ ...fresh.entry, label: "main" }];
  assert.deepEqual(mergeSidebarRows(sameRevision, record).get("task"), { entry: sameRevision[0] });
});

test("较新归档阻挡迟到主行，较新活跃可恢复，已删标记独立于置顶缓存", () => {
  const old = active(2, 9);
  const restored = active(4, 1);
  const archived = new Map([["task", sidebarObservation("archived", 3, 2)]]);
  assert.equal(mergeSidebarRows([old.entry], new Map(), archived).size, 0);
  assert.equal(mergeSidebarRows([restored.entry], new Map(), archived).get("task").entry, restored.entry);
  const deleted = new Map([["task", sidebarObservation("deleted", 3, 2)]]);
  assert.equal(mergeSidebarRows([restored.entry], new Map(), deleted).size, 0);
});

test("旧工作机用请求启动顺序判断活跃主行，仍须尊重已知数字版本", () => {
  const versionlessRow = { taskId: "task", canArchive: true };
  const legacyArchived = new Map([["task", sidebarObservation("archived", undefined, 2)]]);
  assert.equal(mergeSidebarRows(stampSidebarTasks([versionlessRow], 1), new Map(), legacyArchived).size, 0);
  assert.equal(mergeSidebarRows(stampSidebarTasks([versionlessRow], 3), new Map(), legacyArchived).size, 1);
  const known = new Map([["task", sidebarObservation("active", 5, 1)]]);
  const recent = stampSidebarTasks([versionlessRow], 3);
  assert.deepEqual(mergeSidebarRows(recent, new Map(), known).get("task"), {
    entry: recent[0], stale: true, statusPending: true,
  });
});

test("更高版本缺少可用详情时，只保留主列表里的活跃任务入口", () => {
  const oldPrimary = { ...active(2, 1).entry, label: "primary" };
  const oldSummary = active(3, 2);
  const known = new Map([["task", sidebarObservation("active", 4, 3)]]);
  const cache = new Map([["task", oldSummary]]);
  assert.deepEqual(mergeSidebarRows([oldPrimary], cache, known).get("task"), {
    entry: oldPrimary, stale: true, statusPending: true,
  });
  assert.equal(mergeSidebarRows([], cache, known).size, 0);
  known.set("task", sidebarObservation("deleted", 5, 4));
  assert.equal(mergeSidebarRows([oldPrimary], cache, known).size, 0);
});
