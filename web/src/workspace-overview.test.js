import test from "node:test";
import assert from "node:assert/strict";
import {
  appendUniqueTasks, createHistoryRequestQueue, createOverviewReadQueue, mergedSearchPage, mergeOverviewSnapshot,
  overviewAccessLost, overviewRows, readOverviewPages, searchHitAnchor,
} from "./workspace-overview.js";

const task = (taskId, state, updatedAt) => ({ taskId, state, updatedAt });
const page = (items, nextCursor = null) => ({ items, nextCursor });
const snapshot = (attention, active, delivered = page([])) => ({
  snapshotAt: "2026-11-26T02:00:00.000Z", queuedCount: 20,
  sections: { attention, active, delivered },
});
const source = (key, summary = snapshot(page([]), page([]))) => ({
  workstation: { key, name: key }, snapshot: summary,
});

test("overview ranks blockers and active work, and deduplicates within one workstation only", () => {
  const first = source("one", snapshot(
    page([task("shared", "failed", "02"), task("blocking", "needs_check", "01")]),
    page([task("blocking", "queued", "08"), task("running", "running", "03"),
      { ...task("queued", "queued", "06"), queuePosition: 1 }]),
    page([task("running", "succeeded", "04")]),
  ));
  const second = source("two", snapshot(page([]),
    page([task("shared", "running", "05"), { ...task("late", "queued", "07"), queuePosition: 2 }])));
  assert.deepEqual(overviewRows("attention", [first, second]).map(row => row.item.taskId), ["blocking", "shared"]);
  assert.deepEqual(overviewRows("active", [first, second]).map(row => row.item.taskId), ["shared", "running", "queued", "late"]);
  assert.deepEqual(overviewRows("delivered", [first, second]), []);
});

test("overview refresh retains continuation pages only with the same snapshot revision", async () => {
  const first = snapshot(page([]), page([task("a", "running", "01")], "boundary-a"));
  first.snapshotRevision = "one";
  const depths = new Map([["active", 2]]);
  const read = (section, cursor, id, revision) => {
    assert.equal(section, "active");
    assert.equal(cursor, "boundary-a");
    return { ...first, snapshotRevision: revision, sections: { active: page([task(id, "queued", "02")], "boundary-b") } };
  };
  const { snapshot: visible } = await readOverviewPages(first, null, depths, (section, cursor) => read(section, cursor, "b", "one"));
  const same = mergeOverviewSnapshot(visible, first);
  assert.deepEqual(same.sections.active.items.map(item => item.taskId), ["a", "b"]);
  assert.equal(same.sections.active.nextCursor, "boundary-b");
  const fresh = { ...first, snapshotRevision: "two" };
  const { snapshot: replaced } = await readOverviewPages(fresh, visible, depths, (section, cursor) => read(section, cursor, "c", "two"));
  assert.deepEqual(replaced.sections.active.items.map(item => item.taskId), ["a", "c"]);
  const { snapshot: raced } = await readOverviewPages(fresh, visible, depths, (section, cursor) => read(section, cursor, "c", "three"));
  assert.deepEqual(raced.sections.active.items.map(item => item.taskId), ["a"]);
  const { snapshot: legacy } = await readOverviewPages({ ...first, snapshotRevision: undefined }, visible, depths,
    (section, cursor) => read(section, cursor, "replacement", undefined));
  assert.deepEqual(legacy.sections.active.items.map(item => item.taskId), ["a", "replacement"]);
});

test("cross-workstation search buffers results below the earliest unfinished frontier", () => {
  const hit = (taskId, createdAt) => ({ taskId, createdAt });
  const entries = [source("one"), source("two")];
  const sources = new Map([
    ["one", page([hit("same", "10"), hit("a", "09")], "cursor-a")],
    ["two", page([hit("same", "05"), hit("b", "04")], "cursor-b")],
  ]);
  const first = mergedSearchPage(entries, sources);
  assert.deepEqual(first.rows.map(row => row.item.createdAt), ["10", "09"]);
  assert.equal(first.nextKey, "one");

  const more = appendUniqueTasks(sources.get("one").items, [hit("a", "09"), hit("c", "06")]);
  sources.set("one", page(more));
  const next = mergedSearchPage(entries, sources);
  assert.deepEqual(next.rows.map(row => row.item.createdAt), ["10", "09", "06", "05", "04"]);
  assert.notEqual(next.rows[0].key, next.rows[3].key);
  assert.equal(next.nextKey, "two");
});

test("a missing or failed search source does not hide already returned results", () => {
  const entries = [source("one"), source("two")];
  const sources = new Map([["one", page([{ taskId: "a", createdAt: "01" }])]]);
  assert.deepEqual(mergedSearchPage(entries, sources).rows.map(row => row.item.taskId), ["a"]);
  sources.set("two", { ...page([{ taskId: "b", createdAt: "05" }], "retry"), error: new Error("offline") });
  const merged = mergedSearchPage(entries, sources);
  assert.deepEqual(merged.rows.map(row => row.item.taskId), ["b", "a"]);
  assert.equal(merged.nextKey, null);
  assert.equal(searchHitAnchor({ kind: "result", resultId: "saved", assignmentId: "round" }), "#result-saved");
  assert.equal(searchHitAnchor({ kind: "error", assignmentId: "round" }), "#assignment-round");
});

test("authentication and binding failures invalidate cached task data", () => {
  assert.equal(overviewAccessLost({ status: 401 }), true);
  assert.equal(overviewAccessLost({ status: 403 }), true);
  assert.equal(overviewAccessLost({ status: 409, errorCode: "TARGET_BINDING_CHANGED" }), true);
  assert.equal(overviewAccessLost({ status: 502, errorCode: "ECS_AUTH_REQUIRED" }), true);
  assert.equal(overviewAccessLost({ status: 503 }), false);
  assert.equal(overviewAccessLost(new TypeError("network failure")), false);
});

test("history serializes archive and search on the same workstation and coalesces stale keywords", async () => {
  const run = createHistoryRequestQueue();
  const { promise, resolve } = Promise.withResolvers();
  const calls = [];
  const first = run("first", "search", () => { calls.push("first"); return promise; });
  const discarded = run("first", "search", () => { calls.push("discarded"); return "discarded"; });
  const archive = run("first", "archive", () => { calls.push("archive"); return "archive"; });
  const latest = run("first", "search", () => { calls.push("latest"); return "latest"; });
  assert.equal(await discarded, undefined);
  assert.equal(await run("second", "archive", () => { calls.push("other"); return "other"; }), "other");
  assert.deepEqual(calls, ["first", "other"]);
  resolve("first result");
  assert.equal(await first, "first result");
  assert.equal(await latest, "latest");
  assert.equal(await archive, "archive");
  assert.deepEqual(calls, ["first", "other", "latest", "archive"]);
});

test("overview read queue limits simultaneous requests and aborts queued work", async () => {
  const run = createOverviewReadQueue({ spacing: 0, concurrency: 1 });
  const { promise, resolve } = Promise.withResolvers();
  const controller = new AbortController();
  const calls = [];
  const first = run(() => { calls.push("first"); return promise; });
  const queued = run(() => { calls.push("cancelled"); return "cancelled"; }, controller.signal);
  const last = run(() => { calls.push("last"); return "last"; });
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  assert.deepEqual(calls, ["first"]);
  resolve("ok");
  assert.equal(await first, "ok");
  assert.equal(await last, "last");
  assert.deepEqual(calls, ["first", "last"]);
});

test("a gateway limit pauses queued requests across workstations until Retry-After", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  const run = createOverviewReadQueue();
  const started = [];
  const limit = Object.assign(new Error("slow down"), { status: 429, retryAfter: 1000 });
  const rejected = run(() => { throw limit; });
  const next = run(() => started.push(Date.now()));
  await assert.rejects(rejected, { status: 429 });
  t.mock.timers.tick(999);
  assert.deepEqual(started, []);
  t.mock.timers.tick(1);
  await next;
  assert.deepEqual(started, [1000]);
});
