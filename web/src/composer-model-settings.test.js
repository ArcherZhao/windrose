import assert from "node:assert/strict";
import test from "node:test";
import { createModelCatalogs, fallbackSpeedLabel, latestCatalogEntry, normalizeSpeedChoice, unavailableDispatchSettings } from "./composer-model-settings.js";

const baseQuery = "projectId=project&toolId=tool";

test("换工作机后迟到的目录仍归原工作机", async () => {
  const cache = createModelCatalogs();
  const oldResponse = Promise.withResolvers();
  const oldRead = cache.load(() => oldResponse.promise, "old-uuid", baseQuery, baseQuery);
  const newCatalog = { model: null, reasoning: null, extras: [] };
  await cache.load(async () => newCatalog, "new-uuid", baseQuery, baseQuery);
  const oldCatalog = { model: { currentValue: "old-model" } };
  oldResponse.resolve(oldCatalog);
  await oldRead;
  assert.equal(cache.get("old-uuid", baseQuery).data, oldCatalog);
  assert.equal(cache.get("new-uuid", baseQuery).data, newCatalog);
  assert.equal(cache.getModelEvidence("new-uuid", baseQuery).data.model, null);
});

test("指定模型的 422 补读合并强制刷新并隔离迟到的普通目录响应", async () => {
  const cache = createModelCatalogs();
  const ordinary = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const refreshing = Promise.withResolvers();
  const removedQuery = `${baseQuery}&modelId=removed`;
  const requests = [];
  const api = async path => {
    requests.push(path);
    if (path.endsWith("modelId=removed")) throw Object.assign(new Error("model options failed"), { status: 422 });
    if (path.endsWith("refresh=1")) {
      refreshing.resolve();
      return fresh.promise;
    }
    return ordinary.promise;
  };
  const ordinaryRead = cache.load(api, "uuid", baseQuery, baseQuery);
  const rejected = assert.rejects(cache.load(api, "uuid", baseQuery, removedQuery, { recoverWith: baseQuery }), /model options failed/);
  await refreshing.promise;
  const forcedRead = cache.load(api, "uuid", baseQuery, baseQuery, { refresh: true });
  const newCatalog = { model: { choices: [{ value: "replacement" }] } };
  fresh.resolve(newCatalog);
  await Promise.all([forcedRead, rejected]);
  ordinary.resolve({ model: { choices: [{ value: "removed" }] } });
  await ordinaryRead;
  assert.equal(requests.filter(path => path.endsWith("refresh=1")).length, 1);
  assert.equal(cache.get("uuid", baseQuery).data, newCatalog);
  assert.equal(cache.get("uuid", removedQuery).error.status, 422);
});

test("较晚送达的服务端旧快照不会覆盖更新的目录证据", () => {
  const stale = { checkedAt: 1000, order: 2, data: { model: { currentValue: "old" } } };
  const fresh = { checkedAt: 2000, order: 1, data: { model: { currentValue: "new" } } };
  assert.equal(latestCatalogEntry(stale, fresh), fresh);
});

test("同工作机同组的更新清单淘汰另一项精确目录里的旧模型", async () => {
  const cache = createModelCatalogs();
  const oldQuery = `${baseQuery}&modelId=old`;
  await cache.load(async () => ({ model: { choices: [{ value: "old" }] }, catalogCheckedAt: 1000 }),
    "uuid", baseQuery, oldQuery);
  await cache.load(async () => ({ model: { choices: [{ value: "new" }] }, catalogCheckedAt: 2000 }),
    "uuid", baseQuery, `${baseQuery}&modelId=new`);
  const oldCatalog = cache.get("uuid", oldQuery).data;
  const modelEvidence = cache.getModelEvidence("uuid", baseQuery).data;
  assert.equal(unavailableDispatchSettings({ modelId: "old", extras: [] }, oldCatalog, modelEvidence).model, true);
});

test("工作机读取槽位已满时自动重试，不把 409 当作读取失败", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = createModelCatalogs();
  const catalog = { model: { choices: [{ value: "model" }] } };
  let calls = 0;
  const api = async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error("正在读取工具选项，请稍后重试"), { status: 409, errorCode: "TOOL_OPTIONS_BUSY" });
    return catalog;
  };
  const read = cache.load(api, "uuid", baseQuery, baseQuery);
  for (let i = 0; i < 2; i++) {
    await new Promise(setImmediate);
    assert.equal(cache.get("uuid", baseQuery).error, undefined);
    t.mock.timers.tick(5_000);
  }
  assert.equal(await read, catalog);
  assert.equal(calls, 3);
  assert.equal(cache.get("uuid", baseQuery).error, undefined);
});

test("工作机持续繁忙时最终报告错误", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cache = createModelCatalogs();
  let calls = 0;
  const api = async () => {
    calls++;
    throw Object.assign(new Error("busy"), { status: 409, errorCode: "TOOL_OPTIONS_BUSY" });
  };
  const read = assert.rejects(cache.load(api, "uuid", baseQuery, baseQuery), /busy/);
  for (let i = 0; i < 4; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(5_000);
  }
  await read;
  assert.equal(calls, 4);
  assert.equal(cache.get("uuid", baseQuery).error.status, 409);
});

test("历史 fast-mode 值 on 在目标目录仅提供 fast 时归一为 fast，兜底标签覆盖三档速度", () => {
  const threeTiers = { choices: [{ value: "off" }, { value: "fast" }, { value: "ultrafast" }] };
  const ultrafastOnly = { choices: [{ value: "off" }, { value: "ultrafast" }] };
  assert.equal(normalizeSpeedChoice(threeTiers, "on"), "fast");
  assert.equal(normalizeSpeedChoice(threeTiers, "ultrafast"), "ultrafast");
  assert.equal(normalizeSpeedChoice(ultrafastOnly, "on"), "on");
  assert.equal(normalizeSpeedChoice(undefined, "on"), "on");
  assert.equal(fallbackSpeedLabel("off"), "普通");
  assert.equal(fallbackSpeedLabel("fast"), "快速");
  assert.equal(fallbackSpeedLabel("on"), "快速");
  assert.equal(fallbackSpeedLabel("ultrafast"), "极速");
});
