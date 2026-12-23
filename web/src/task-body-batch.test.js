import test from "node:test";
import assert from "node:assert/strict";
import { readBodyBatch } from "./task-body-batch.js";

const targets = Array.from({ length: 50 }, (_, index) => ({ id: String(index), state: "succeeded" }));
function options(read, extra) {
  return { taskId: "A", version: "1", signal: new AbortController().signal, refresh() {}, read, ...extra };
}
test("按顺序去重且最多 24 个，首个超大正文单独返回后其余继续", async () => {
  const calls = [];
  const request = options(async ids => {
    calls.push(ids);
    return { bodies: (calls.length === 1 ? ids.slice(0, 1) : ids).map(assignmentId => ({ assignmentId })) };
  });
  const queue = new Map(targets.map(target => [target.id, target]));
  while (queue.size) {
    const pending = [...queue.values()];
    const entries = await readBodyBatch(request, [pending[0], ...pending]);
    assert.ok(entries.length);
    for (const [id, { body }] of entries) assert.ok(queue.delete(body.assignmentId) && id === body.assignmentId);
  }
  assert.deepEqual(calls.map(ids => [ids[0], ids.length]), [["0",24],["1",24],["25",24],["49",1]]);
});
test("无进展仅重读首项并刷新一次，拒绝串用其他结果和可变版本", async () => {
  let calls = 0, refreshes = 0;
  const request = options(async ids => {
    assert.equal(ids.length, ++calls === 1 ? 2 : 1);
    return { version: "2", bodies: [{ assignmentId: "0", result: { resultId: "other" } }, { assignmentId: "1" }] };
  }, { refresh() { refreshes++; } });
  const entries = await readBodyBatch(request, [targets[0], { id: "1", state: "running" }]);
  assert.equal(refreshes, 1);
  assert.equal(calls, 2);
  assert.equal(entries.length, 1);
  assert.ok(entries[0][1].error);
});
test("单取恢复，已取消的访问不发布", async () => {
  const controller = new AbortController();
  const request = options(async ids => ({ bodies: ids.length > 1 ? [] : [{ assignmentId: ids[0] }] }), { signal: controller.signal });
  assert.equal((await readBodyBatch(request, targets))[0][1].body.assignmentId, "0");
  controller.abort();
  assert.deepEqual(await readBodyBatch(request, targets), []);
});
test("整批无进展后首项单取失败只结算首项，其他项仍可读取", async () => {
  const calls = [];
  const request = options(async ids => {
    calls.push(ids);
    if (ids.length > 1) return { bodies: [] };
    if (ids[0] === "0") throw new Error("A failed");
    return { bodies: ids.map(assignmentId => ({ assignmentId })) };
  });
  const entries = await readBodyBatch(request, targets.slice(0, 2));
  assert.deepEqual(entries.map(([id, value]) => [id, value.error]), [["0", "A failed"]]);
  assert.equal((await readBodyBatch(request, targets.slice(1, 2)))[0][1].body.assignmentId, "1");
  assert.deepEqual(calls, [["0", "1"], ["0"], ["1"]]);
});
