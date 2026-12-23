import test from "node:test";
import assert from "node:assert/strict";
import { createBodyReader } from "./task-body-reader.js";

const tick = () => new Promise(resolve => setImmediate(resolve));
function item(id, fields = {}) {
  return { assignmentId: id, state: "succeeded", result: { resultId: "result-" + id },
    bodiesLoaded: false, ...fields };
}

function setup(ids = ["a", "b", "c"]) {
  const reader = createBodyReader();
  const calls = [];
  const config = {
    taskId: "task", scope: "workstation/task", version: "v1", active: true,
    assignmentsById: new Map(ids.map(id => [id, { item: item(id) }])),
    read(ids, signal) {
      const response = Promise.withResolvers();
      calls.push({ ids, signal, ...response });
      return response.promise;
    },
    refresh() {},
  };
  reader.configure(config);
  const resolve = (index, ids = calls[index].ids, extra = {}) => calls[index].resolve({
    version: config.version,
    bodies: ids.map(id => ({ assignmentId: id, result: { resultId: "result-" + id, text: id }, ...extra })),
  });
  return { reader, config, calls, resolve };
}

test("导航提前读取转交实际需求，同批消费者释放后仍可复用，失去需求不写入", async () => {
  const { reader, calls, resolve } = setup();
  reader.prime(["a"], ["b"]);
  assert.deepEqual(calls.map(call => call.ids), [["a", "b"]]);
  const pending = reader.get("a");
  reader.demand(["a"], ["b"]);
  assert.equal(reader.get("a"), pending);
  reader.demand(["b"]);
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(reader.get("a"), undefined);
  reader.demand(["a", "b"]);
  assert.equal(calls.length, 1);
  reader.demand(["b"]);
  resolve(0);
  await tick();
  assert.equal(reader.get("a"), undefined);
  const saved = reader.get("b");
  assert.equal(saved.body.result.text, "b");
  reader.demand(["b"]);
  assert.equal(reader.get("b"), saved);
  assert.equal(calls.length, 1);
});

test("无消费者中止，快速回到原目标时旧请求结果与清理不污染新请求", async () => {
  const { reader, calls, resolve } = setup();
  reader.demand(["a"]);
  reader.demand(["b"]);
  reader.demand(["a"]);
  assert.deepEqual(calls.map(call => call.ids), [["a"], ["b"], ["a"]]);
  assert.ok(calls[0].signal.aborted && calls[1].signal.aborted);
  resolve(0, ["a"], { instruction: "old" });
  await tick();
  assert.ok(reader.get("a").pending);
  resolve(2, ["a"], { instruction: "new" });
  await tick();
  assert.equal(reader.get("a").body.instruction, "new");
  resolve(1);
  await tick();
  assert.equal(reader.get("b"), undefined);
});

test("部分返回、首项零返回后单取异常以及其他需求继续调度", async () => {
  const { reader, calls, resolve } = setup();
  reader.demand(["a", "b", "c"]);
  resolve(0, []);
  await tick();
  assert.deepEqual(calls[1].ids, ["a"]);
  calls[1].reject(new Error("a failed"));
  await tick();
  assert.deepEqual(calls[2].ids, ["b", "c"]);
  resolve(2, ["b"]);
  await tick();
  assert.deepEqual(calls[3].ids, ["c"]);
  resolve(3);
  await tick();
  assert.equal(reader.get("a").error, "a failed");
  assert.ok(reader.get("b").body && reader.get("c").body);
  reader.demand(["a", "b", "c"]);
  assert.equal(calls.length, 4);
  reader.retry("a");
  assert.deepEqual(calls[4].ids, ["a"]);
  resolve(4);
  await tick();
  assert.ok(reader.get("a").body);
});

test("邻近预读失败可升级，明确需求失败后自动重试有界", async () => {
  const { reader, calls, resolve } = setup();
  reader.demand([], ["a"]);
  calls[0].reject(new Error("prefetch failed"));
  await tick();
  assert.equal(reader.get("a").error, "prefetch failed");
  reader.demand([], ["a"]);
  assert.equal(calls.length, 1);
  reader.prime(["a"]);
  assert.equal(calls.length, 2);
  resolve(1, []);
  await tick();
  assert.deepEqual(calls[2].ids, ["a"]);
  resolve(2, []);
  await tick();
  assert.ok(reader.get("a").error);
  reader.demand(["a"]);
  assert.equal(calls.length, 3);
});

test("预读在途升级后仅复用一次，预读失败给予一次明确读取", async () => {
  const { reader, calls, resolve } = setup();
  reader.demand([], ["a"]);
  reader.prime(["a"]);
  assert.equal(calls.length, 1);
  calls[0].reject(new Error("prefetch failed"));
  await tick();
  assert.ok(reader.get("a").pending);
  assert.equal(calls.length, 2);
  resolve(1);
  await tick();
  assert.ok(reader.get("a").body);
});

test("批次在途可重新优先读取新目标，邻近读取不会抢占", async () => {
  const { reader, calls, resolve } = setup();
  reader.demand(["a"]);
  reader.demand(["a"], ["b"]);
  assert.equal(calls.length, 1);
  reader.prime(["c"]);
  assert.deepEqual(calls.map(call => call.ids), [["a"], ["c"]]);
  reader.demand(["a", "c"], ["b"]);
  resolve(1);
  await tick();
  assert.ok(reader.get("c").body);
  assert.ok(reader.get("a").pending);
});

test("版本、结果身份、换绑定、撤权和 Strict 清除隔离", async () => {
  const { reader, config, calls, resolve } = setup();
  const changed = { ...config, assignmentsById: new Map(config.assignmentsById) };
  changed.assignmentsById.set("a", { item: item("a", { state: "running" }) });
  reader.configure(changed);
  reader.demand(["a", "b"]);
  const next = { ...changed, version: "v2" };
  reader.configure(next);
  reader.demand(["a", "b"]);
  assert.equal(calls[0].signal.aborted, false);
  assert.deepEqual(calls[1].ids, ["a"]);
  calls[0].resolve({ version: "v1", bodies: [
    { assignmentId: "a", result: { resultId: "result-a", text: "old" } },
    { assignmentId: "b", result: { resultId: "result-b", text: "ok" } },
  ] });
  await tick();
  assert.ok(reader.get("a").pending);
  assert.equal(reader.get("b").body.result.text, "ok");
  reader.clear();
  assert.equal(calls[1].signal.aborted, true);
  reader.configure({ ...next, scope: "other/task", active: false });
  assert.equal(reader.get("a"), undefined);
  assert.equal(reader.get("b"), undefined);
  resolve(1);
  await tick();
  assert.equal(reader.get("a"), undefined);
  reader.configure({ ...next, scope: "other/task" });
  reader.demand(["b"]);
  assert.equal(calls.length, 3);
  calls[2].resolve({ version: "v2", bodies: [{ assignmentId: "b", result: { resultId: "result-b" } }] });
  await tick();
  assert.ok(reader.get("b").body);
  assert.equal(reader.get("b").scope, "other/task");
});

test("单项与归档子项订阅独立，正文写入前记录阅读位置，详情缓存可复用", async () => {
  const { reader, config, calls, resolve } = setup();
  let clears = 0;
  const seen = [];
  config.preserve = () => { clears++; assert.equal(reader.get("a")?.body, undefined); };
  reader.configure(config);
  reader.subscribe("a", () => seen.push("a"));
  reader.subscribe("b", () => seen.push("b"));
  reader.subscribeHistory(() => seen.push("history"));
  reader.demand(["a"]);
  const historyVersion = reader.historyVersion();
  resolve(0, ["a"], { processFeedback: { subagents: [{ childKey: "child" }] } });
  await tick();
  assert.deepEqual(seen, ["a", "a", "history"]);
  assert.equal(clears, 1);
  assert.equal(reader.historyVersion(), historyVersion + 1);
  const details = { ...config, assignmentsById: new Map(config.assignmentsById) };
  details.assignmentsById.set("b", { item: item("b", { bodiesLoaded: true, instruction: "from detail" }) });
  reader.configure(details);
  reader.configure(config);
  reader.demand(["b"]);
  assert.equal(calls.length, 1);
  assert.equal(reader.get("b").body.instruction, "from detail");
  assert.equal(reader.historyVersion(), historyVersion + 1);
});

test("结果身份变化清除已有正文、归档子项和错误，重新读取新身份", async () => {
  const { reader, config, calls, resolve } = setup();
  reader.demand(["a"]);
  resolve(0, ["a"], { processFeedback: { subagents: [{ childKey: "old" }] } });
  await tick();
  const historyVersion = reader.historyVersion();
  const changed = { ...config, assignmentsById: new Map(config.assignmentsById) };
  changed.assignmentsById.set("a", { item: item("a", { result: { resultId: "new-result" } }) });
  reader.configure(changed);
  reader.demand(["a"]);
  assert.equal(reader.historyVersion(), historyVersion + 1);
  assert.equal(reader.get("a").body, undefined);
  assert.ok(reader.get("a").pending);
  calls[1].resolve({ version: "v1", bodies: [{ assignmentId: "a", result: {
    resultId: "new-result", text: "new",
  } }] });
  await tick();
  assert.equal(reader.get("a").body.result.text, "new");
});

test("停用取消所有读取，重新启用保留有效正文并可继续读取", async () => {
  const { reader, config, calls, resolve } = setup();
  reader.demand(["a", "b"]);
  resolve(0, ["a"]);
  await tick();
  assert.ok(reader.get("a").body && reader.get("b").pending);
  reader.configure({ ...config, active: false });
  assert.equal(calls[1].signal.aborted, true);
  assert.equal(reader.get("b"), undefined);
  resolve(1);
  await tick();
  reader.configure(config);
  reader.demand(["a", "b"]);
  assert.deepEqual(calls[2].ids, ["b"]);
  resolve(2);
  await tick();
  assert.ok(reader.get("a").body && reader.get("b").body);
});

test("只将经读取器校验的归档子项交给操作结算", async () => {
  const { reader, config, calls, resolve } = setup();
  const seen = [];
  config.onArchivedChildren = (...args) => seen.push(args);
  const old = [{ childKey: "old", generation: 1, state: "idle" }];
  const current = [{ childKey: "current", generation: 2, state: "idle" }];
  reader.demand(["a"]);
  reader.configure({ ...config, scope: "other/task" });
  reader.demand(["a"]);
  assert.equal(calls[0].signal.aborted, true);
  resolve(0, ["a"], { processFeedback: { subagents: old } });
  resolve(1, ["a"], { processFeedback: { subagents: current } });
  await tick();
  assert.deepEqual(seen, [["task", "a", current]]);
});

test("千轮已读历史下，视口需求与提前定位只校验涉及的派发", async () => {
  const ids = Array.from({ length: 1000 }, (_, i) => String(i));
  const { reader, config, calls, resolve } = setup(ids);
  for (let start = 0; start < ids.length; start += 24) {
    reader.demand(ids.slice(start, start + 24));
    resolve(calls.length - 1);
    await tick();
  }
  const before = calls.length;
  const checked = new Set();
  const index = config.assignmentsById;
  const get = index.get.bind(index);
  index.get = id => { checked.add(id); return get(id); };
  reader.demand(["0"]);
  checked.clear();
  reader.prime(["1"]);
  reader.demand(["1"], ["2"]);
  assert.deepEqual([...checked].sort(), ["0", "1", "2"]);
  assert.equal(calls.length, before);
  const changed = new Map(index);
  changed.delete("999");
  reader.configure({ ...config, assignmentsById: changed });
  assert.equal(reader.get("999"), undefined);
  reader.configure(config);
  assert.equal(reader.get("999"), undefined);
});
