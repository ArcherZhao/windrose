import assert from "node:assert/strict";
import test from "node:test";
import { cancelledQueueReturnStore } from "./workspace-client.js";
import { workstationScope } from "./workstation-scope.js";

test("存储写入超额失败时回退内存记录，保留恢复计划并在恢复可写后同步清理", () => {
  const data = new Map();
  let quotaFull = true;
  const storage = {
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) {
      if (quotaFull) throw new DOMException("Quota exceeded", "QuotaExceededError");
      data.set(key, String(value));
    },
    removeItem(key) { data.delete(key); },
  };
  const events = new EventTarget();
  let notifications = 0;
  events.addEventListener("cancelled-queue", () => { notifications++; });
  const store = cancelledQueueReturnStore(workstationScope("/w/test/"), events, storage);
  const plan = { id: "task-1", command: { input: { instruction: "排队原指令" } } };

  // Storage is readable (returns null) while setItem throws QuotaExceededError.
  store.save({ taskId: "task-1", assignmentId: "a-1", workstationUuid: "ws-1", reason: "draft-changed" }, plan);
  assert.equal(notifications, 1);
  assert.deepEqual(store.list(), [{
    taskId: "task-1", assignmentId: "a-1", workstationUuid: "ws-1", reason: "draft-changed",
  }]);
  assert.equal(store.planOf("a-1"), plan);

  // Subsequent writes while still full keep both entries in memory.
  store.save({ taskId: "task-2", assignmentId: "a-2", workstationUuid: "ws-1", reason: "read-failed", problem: "503" });
  assert.deepEqual(store.list().map(item => item.assignmentId), ["a-1", "a-2"]);
  assert.equal(store.planOf("a-1"), plan);

  // Once storage accepts writes again, remove updates storage and exits fallback mode.
  quotaFull = false;
  store.remove("a-1");
  assert.equal(store.planOf("a-1"), undefined);
  assert.deepEqual(store.list().map(item => item.assignmentId), ["a-2"]);
  assert.equal(JSON.parse(data.get(workstationScope("/w/test/").storageKey("cancelled-queue-returns"))).length, 1);

  store.remove("a-2");
  assert.deepEqual(store.list(), []);
  assert.equal(data.size, 0);
});
