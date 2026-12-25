import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createApp } from "./main.ts";
import { HistoryReader } from "./task-history-reader.ts";
import { Store } from "./store.ts";
import { searchHistory, type HistoryPage } from "./task-history.ts";

const hostname = "127.0.0.1";
const date = "2026-10-12T12:00:00.000Z";

test("磁盘历史直接检索已有记录与后续提交，按最新派发和稳定游标返回", async t => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-history-"));
  const databasePath = join(directory, "service.sqlite");
  const app = createApp({ port: 0, databasePath, timeoutMs: 2000, projects: [], tools: [], memory: { enabled: false } });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const writer = new DatabaseSync(databasePath);
  try {
    const task = writer.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)");
    const assign = writer.prepare(`INSERT INTO assignments
      (id, task_id, tool_id, instruction, state, error, cancelled_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    writer.exec("BEGIN");
    for (let i = 0; i < 65; i++) {
      const id = String(i).padStart(3, "0");
      const target = i === 0 ? "\0" + "🚢".repeat(177) + "旧目标_%" : "最近目标";
      task.run(id, i === 0 ? "removed-project" : "project", target, date);
      assign.run("first-" + id, id, "codex", target, "succeeded", null, null);
    }
    assign.run("second", "000", "hermes", "优先级Marker", "succeeded", null, null);
    assign.run("third", "000", "hermes", "检查", "failed", "写入失败 DetailsErr", null);
    assign.run("fourth", "000", "hermes", "仅指令 FileId", "interrupted", null, date);
    writer.prepare("INSERT INTO results VALUES (?, ?, ?)").run("result", "second",
      "前文".repeat(128) + "\0📌 配置超时 Marker" + "另".repeat(500));
    writer.exec("COMMIT");
  } finally {
    writer.close();
  }
  const host = await app.listen({ host: hostname, port: 0 });
  const request = (payload: object, headers: Record<string, string> = {}) => fetch(host + "/api/task-history/search", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(payload),
  });
  const search = async (payload: object) => {
    const response = await request(payload);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as HistoryPage;
  };
  const [one, two] = await Promise.all([request({ query: "" }), request({ query: "" })]);
  assert.deepEqual([one.status, two.status].sort(), [200, 429]);
  for (const response of [one, two]) await response.json();

  const pages: string[][] = [];
  const expectedObjective = "\0" + "🚢".repeat(159);
  let cursor: string | null = null;
  do {
    const page = await search({ query: "", cursor });
    assert.ok(page.items.every(item => item.hit === null));
    const oldest = page.items.find(item => item.taskId === "000");
    if (oldest) assert.equal(oldest.objective, expectedObjective);
    pages.push(page.items.map(item => item.taskId));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual(pages.map(page => page.length), [30, 30, 5]);
  assert.deepEqual(pages.flat(), Array.from({ length: 65 }, (_, i) => String(64 - i).padStart(3, "0")));

  const objective = (await search({ query: " 旧目标_% " })).items[0];
  assert.equal(objective.projectId, "removed-project");
  assert.equal(objective.objective, expectedObjective);
  assert.deepEqual([objective.hit?.kind, objective.hit?.assignmentId, objective.hit?.turn], ["objective", "first-000", 1]);

  // The cancelled queue entry left the conversation, so the newest other dispatch speaks for the task.
  assert.equal((await search({ query: "📌 配置超时 marker", status: "cancelled" })).items.length, 0);
  const marker = (await search({
    query: "📌 配置超时 marker", toolId: "codex", status: "failed", createdFrom: date,
  })).items[0];
  assert.equal(marker.latestToolId, "hermes");
  assert.equal(marker.latestState, "failed");
  assert.equal(marker.latestCancelledAt, null);
  assert.deepEqual([marker.hit?.kind, marker.hit?.assignmentId, marker.hit?.turn, marker.hit?.resultId],
    ["result", "second", 2, "result"]);
  assert.equal(marker.hit?.match, "📌 配置超时 Marker");
  assert.ok(marker.hit?.before.endsWith("\0"));
  assert.ok(marker.hit?.leading && marker.hit.trailing);
  assert.equal([...(marker.hit.before + marker.hit.match + marker.hit.after)].length, 238);
  assert.equal((await search({ query: "配置超时" })).items[0]?.hit?.match, "配置超时");
  assert.equal((await search({ query: "marker" })).items[0]?.hit?.kind, "result");
  assert.equal((await search({ query: "detailserr" })).items[0]?.hit?.kind, "error");
  // A cancelled queue entry left the conversation, so its instruction is not a search hit.
  assert.equal((await search({ query: "fileid" })).items.length, 0);
  assert.equal((await search({ query: "检查" })).items[0]?.hit?.kind, "instruction");
  assert.equal((await search({ query: "%" })).items.length, 1);
  assert.equal((await search({ query: "配置超时", status: "interrupted" })).items.length, 0);
  assert.equal((await search({ query: "配置超时", createdBefore: date })).items.length, 0);
  assert.equal((await search({ query: "配置超时", projectId: "project" })).items.length, 0);

  const later = new DatabaseSync(databasePath);
  try { later.prepare("UPDATE assignments SET error = ? WHERE id = ?").run("刚提交的错误", "third"); }
  finally { later.close(); }
  assert.equal((await search({ query: "刚提交的错误" })).items[0]?.hit?.assignmentId, "third");

  for (const invalid of [{}, { query: "" , status: "done" }, { query: "🚢".repeat(129) },
    { query: "", createdFrom: "2026-10-12" }, { query: "", createdFrom: date, createdBefore: date },
    { query: "", cursor: "malformed" }]) {
    assert.equal((await request(invalid)).status, 400, JSON.stringify(invalid));
  }
  assert.equal((await request({ query: "" }, { Origin: "https://outside.example" })).status, 403);
  assert.equal((await request({ query: "" }, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("历史读取线程启动失败后可以重试", async () => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-history-reopen-"));
  const path = join(directory, "service.sqlite");
  const reader = new HistoryReader(path);
  try {
    await assert.rejects(reader.search({ query: "" })!, /检索线程已退出/);
    const store = new Store(path);
    try {
      assert.deepEqual(await reader.search({ query: "" }), { items: [], nextCursor: null });
      await reader.close();
      assert.throws(() => reader.search({ query: "" }), /检索线程已关闭/);
    } finally {
      store.close();
    }
  } finally {
    await reader.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("关停时历史 POST 的迟到正文不能再启动读取线程", { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-history-close-"));
  const app = createApp({
    port: 0, databasePath: join(directory, "service.sqlite"), timeoutMs: 2000, projects: [], tools: [], memory: { enabled: false },
  });
  const requestStarted = Promise.withResolvers<void>();
  const closeStarted = Promise.withResolvers<void>();
  app.addHook("onRequest", async () => { requestStarted.resolve(); });
  app.addHook("preClose", async () => { closeStarted.resolve(); });
  const host = await app.listen({ host: hostname, port: 0 });
  const payload = JSON.stringify({ query: "" });
  const request = httpRequest(host + "/api/task-history/search", {
    method: "POST", agent: false,
    headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload), Connection: "close" },
  });
  t.after(async () => {
    request.destroy();
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const received = new Promise<{ status: number | undefined; payload: string }>((resolve, reject) => {
    request.on("error", reject);
    request.on("response", response => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", part => { body += part; });
      response.on("error", reject);
      response.on("end", () => resolve({ status: response.statusCode, payload: body }));
    });
  });
  request.write(payload.slice(0, 1));
  await requestStarted.promise;
  const closed = app.close();
  await closeStarted.promise;
  request.end(payload.slice(1));
  const response = await received;
  assert.equal(response.status, 503);
  assert.equal(JSON.parse(response.payload).error, "工作机正在停止");
  await closed;
});

test("长结果只在任务命中判断和片段定位各折叠一次", async () => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-history-pass-"));
  const path = join(directory, "service.sqlite");
  new Store(path).close();
  const db = new DatabaseSync(path);
  try {
    const raw = "x".repeat(3 * 1024 * 1024) + "Tail_标记";
    db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)").run("example", "project", "任务", date);
    db.prepare("INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, ?)")
      .run("assignment", "example", "codex", "过程", "succeeded");
    db.prepare("INSERT INTO results VALUES (?, ?, ?)").run("result", "assignment", raw);
    let passes = 0;
    db.function("lower", { deterministic: true }, value => {
      if (value === raw) passes++;
      // The fixture already uses lowercase except for its marker and query.
      return typeof value === "string" ? value.toLowerCase() : value;
    });
    const result = searchHistory(db, { query: "TAIL_标记" }).items[0];
    assert.equal(result.hit?.match, "Tail_标记");
    assert.equal(passes, 2);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
