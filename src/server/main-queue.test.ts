import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { composerSettingsMediaType, instructionPartsMediaType } from "../instruction-parts.ts";
import { inputImageByteLimit } from "./input-image.ts";
import { createApp } from "./main.ts";
import { Store } from "./store.ts";
import { type ToolOptions } from "../tools/adapter.ts";
import { eventSnapshot, fixture, gatewayFixture, gatewayJson, launch, liveText, openTaskEventStream, readState, readWorkspaceBinding, relayWorkspace, requests, screenshot, screenshotPath, uploadScreenshot } from "./main.test-fixture.ts";

test("首页摘要和阻塞入口独立于历史列表，状态查询不返回正文", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "占用名额") throw Object.assign(new Error("结果未知"), { requiresCheck: true });
    return { text: "正文".repeat(1000) };
  } });
  const post = (instruction: string, key: string) => service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction, sessionId: "shared",
  }, key).then(reply => reply.json());
  try {
    const first = await post("任务", "first");
    const detail = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(detail.result.text.length, 2000);
    const firstPath = "/api/tasks/" + first.taskId;
    const before = await eventSnapshot(service, first.taskId);
    const { version, resumeVersion, resumeRevision } = await (await service.request(firstPath)).json();
    assert.deepEqual(before, { type: "snapshot", version, resumeVersion, resumeRevision, active: false, liveAssignments: [] });
    const blocked = await post("占用名额", "blocked");
    await readState(service, blocked.taskId, 0, "needs_check");
    const waiting = await eventSnapshot(service, blocked.taskId);
    assert.equal(waiting.active, true);
    const queued = [];
    for (let index = 0; index < 50; index++) queued.push(await post("🙂".repeat(170), "pending-" + index));
    const home = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(home.tasks.map((task: { taskId: string }) => task.taskId), [...queued.reverse(), blocked, first].map(task => task.taskId));
    assert.equal(home.tasks[0].objective, "🙂".repeat(160));
    assert.equal(home.tasks[0].latestToolId, "one");
    assert.equal(home.tasks[0].latestState, "queued");
    assert.equal(home.queue.needsCheckCount, 1);
    // The overview carries the same count, so a folded sidebar queue there stays current.
    const overview = await (await service.request("/api/overview?section=active")).json();
    assert.equal(overview.needsCheckCount, 1);
    assert.equal(overview.queuedCount, 50);
    assert.equal(home.queue.needsCheck.items[0].assignmentId, blocked.assignmentId);
    assert.equal(home.queue.needsCheck.items[0].state, "needs_check");
    assert.deepEqual(home.queue.occupants, []);
    assert.equal(home.queue.queuedCount, 50);
    assert.equal(home.queue.head.length, 12);
    assert.equal(home.queue.head[0].assignmentId, queued.at(-1).assignmentId);
    assert.equal(home.queue.head[0].instruction, "🙂".repeat(120));
    const refused = await service.request(`/api/assignments/${blocked.assignmentId}/stop`, {}, "legacy-stop");
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /没有可验证的进程归属/);
    assert.deepEqual(await eventSnapshot(service, blocked.taskId), waiting);
    const binding = { "x-windrose-expected-workstation": home.workstationUuid };
    assert.equal((await service.request(`/api/assignments/${blocked.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "resolved", binding)).status, 200);
    await readState(service, blocked.taskId, 0, "failed");
    const resolved = await eventSnapshot(service, blocked.taskId);
    assert.notEqual(resolved.version, waiting.version);
    assert.equal(resolved.active, false);
  } finally {
    await service.close();
  }
});

test("待核对队列有界分页，并可查询首批之外的会话占用", async t => {
  const config = await fixture(t);
  const service = await launch(config);
  try {
    const count = 27;
    using db = new DatabaseSync(config.databasePath);
    db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES ('checks', 'test', '核对', ?)").run(new Date().toISOString());
    const insert = db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
      VALUES (?, 'checks', 'one', '核对', 'needs_check', ?)
    `);
    for (let index = 0; index < count; index++) insert.run(`check-${index}`, `session-${index}`);
    const { queue } = await (await service.request("/api/bootstrap")).json();
    assert.equal(queue.needsCheckCount, count);
    assert.equal(queue.needsCheck.items.length, 12);
    assert.deepEqual(queue.occupants, []);
    const checks = [...queue.needsCheck.items];
    let cursor = queue.needsCheck.nextCursor;
    while (cursor !== null) {
      const page = await (await service.request(`/api/queue/needs-check?cursor=${cursor}`)).json();
      assert.ok(page.items.length <= 12);
      assert.notEqual(page.nextCursor, cursor);
      checks.push(...page.items);
      cursor = page.nextCursor;
    }
    assert.deepEqual(checks.map(item => item.assignmentId), Array.from({ length: count }, (_, index) => `check-${index}`));
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=one&sessionId=session-26")).json(),
      { state: "needs_check" });
    db.prepare("UPDATE assignments SET execution_session_id = NULL WHERE id = 'check-26'").run();
    db.prepare("INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id) VALUES (?, ?, ?)")
      .run("check-26", "test-scope", "session-26");
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=one&sessionId=session-26")).json(),
      { state: "needs_check" });
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=two&sessionId=session-26")).json(),
      { state: null });
    assert.equal((await service.request("/api/queue/needs-check?cursor=0")).status, 400);
  } finally {
    await service.close();
  }
});

test("多机总览按相关派发展示旧任务，保留真实队列位置和分组游标", async t => {
  const config = await fixture(t);
  const archived = join(config.projects[0]!.cwd, "archived");
  await mkdir(archived);
  config.projects.push({ id: "archived", name: "已归档项目", cwd: archived });
  const store = new Store(config.databasePath);
  store.setProjectArchived("archived", true);
  store.close();
  const db = new DatabaseSync(config.databasePath);
  // Simulate the old overview index, including a stale winner for an out-of-order delivery.
  db.exec(`
    DROP TRIGGER overview_record_delivery_by_completion;
    CREATE TRIGGER overview_record_delivery AFTER UPDATE OF state ON assignments
      WHEN NEW.state = 'succeeded' BEGIN SELECT 1; END;
  `);
  const date = (index: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, index)).toISOString();
  const createTask = db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)");
  const createAssignment = db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state, started_at)
    VALUES (?, ?, 'one', 'private-instruction', ?, ?)`);
  const resume = db.prepare(`INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id)
    VALUES (?, 'legacy-scope', 'shared')`);
  const createResult = db.prepare("INSERT INTO results (id, assignment_id, text) VALUES (?, ?, 'private-result')");
  const finish = db.prepare("INSERT INTO assignment_metrics (assignment_id, finished_at) VALUES (?, ?)");
  const task = (id: string, project = "test", objective = id, createdAt = date(0)) =>
    createTask.run(id, project, objective, createdAt);
  const assignment = (id: string, state: string, taskId = id, startedAt: string | null = null) => {
    createAssignment.run(id, taskId, state, startedAt);
    if (state === "queued" || state === "needs_check") resume.run(id);
  };
  const delivery = (id: string, taskId: string, second: number) => {
    assignment(id, "succeeded", taskId, date(1));
    createResult.run("result-" + id, id);
    finish.run(id, date(second));
  };
  try {
    task("blocker");
    assignment("blocker-first", "needs_check", "blocker", date(1));
    assignment("blocker-queued", "queued", "blocker");
    task("old-delivery");
    task("failed");
    delivery("failed-past-delivery", "failed", 12);
    assignment("failed-now", "failed", "failed", date(13));
    finish.run("failed-now", date(14));
    task("archived-failure", "archived");
    assignment("archived-failure", "failed");
    task("superseded-failure");
    assignment("superseded-failure", "failed");
    assignment("superseded-interrupted", "interrupted", "superseded-failure");
    for (let index = 0; index < 58; index++) {
      task("queued-" + index, "test", "🙂".repeat(165));
      assignment("queued-" + index, "queued");
      if (index === 0) assignment("queued-repeat", "queued", "queued-0");
    }
    for (let index = 0; index < 32; index++) {
      task("delivered-" + index, "test", "交付", date(index + 2));
      delivery("delivered-" + index, "delivered-" + index, index + 20);
    }
    delivery("old-delivery-round-one", "old-delivery", 90);
    delivery("old-delivery-round-two", "old-delivery", 51);
    db.exec(`
      INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
      SELECT a.task_id, a.id, m.finished_at, a.rowid
      FROM assignments a JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.id = 'old-delivery-round-two'
    `);

    // Test equal timestamps across a cursor and a result without old metrics.
    task("no-metrics", "test", "旧交付", date(23));
    assignment("no-metrics", "succeeded");
    createResult.run("result-no-metrics", "no-metrics");
  } finally {
    db.close();
  }
  const service = await launch(config);
  t.after(() => service.close());
  const path = "/api/overview";
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.ok(bootstrap.tasks.some((entry: { taskId: string }) => entry.taskId === "blocker"));

  const response = await service.request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const overview = await response.json();
  assert.equal(overview.queuedCount, 60);
  assert.deepEqual(overview.tasks, bootstrap.tasks);
  assert.equal(overview.workstationUuid, bootstrap.workstationUuid);
  assert.equal(overview.capabilities.taskLifecycle, true);
  assert.equal(overview.capabilities.sessionMove, true);
  assert.deepEqual(overview.projects, [
    { id: "@windrose-assistant", name: "个人助理", kind: "assistant" },
    { id: "test", name: "Test" }, { id: "archived", name: "已归档项目" },
  ]);
  assert.deepEqual(overview.tools, [{ id: "one", name: "one" }, { id: "two", name: "two" }]);
  assert.match(overview.snapshotAt, /^\d{4}-\d{2}-\d{2}T/);
  const { attention, active, delivered } = overview.sections;
  assert.deepEqual(attention.items.map(({ assignmentId, state }: { assignmentId: string; state: string }) => [assignmentId, state]),
    [["blocker-first", "needs_check"], ["failed-now", "failed"]]);
  assert.equal(attention.items[0].canArchive, false);
  assert.equal(attention.items[1].canArchive, true);
  assert.equal(attention.items[1].updatedAt, date(14));
  assert.equal(attention.nextCursor, null);
  const { taskRevision: queuedRevision, ...firstQueued } = active.items[0];
  assert.ok(Number.isSafeInteger(queuedRevision) && queuedRevision > 0);
  assert.deepEqual(firstQueued, {
    taskId: "queued-0", assignmentId: "queued-0", projectId: "test", projectName: "Test",
    toolId: "one", toolName: "one", objective: "🙂".repeat(160), title: null, state: "queued", updatedAt: date(0),
    canArchive: false, queuePosition: 2, blockerTaskId: "blocker", blockerAssignmentId: "blocker-first",
  });
  assert.equal(active.items[1].queuePosition, 4);
  assert.equal(delivered.items[0].assignmentId, "old-delivery-round-one");
  assert.equal(delivered.items[0].resultId, "result-old-delivery-round-one");
  assert.equal(delivered.items[0].canArchive, true);
  assert.equal(delivered.items[0].updatedAt, date(90));
  assert.ok(!JSON.stringify(overview).includes("private-"));
  const readAll = async (section: string, first: { items: { taskId: string }[]; nextCursor: string | null }) => {
    assert.ok(first.nextCursor);
    const items = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const response = await service.request(`${path}?section=${section}&cursor=${encodeURIComponent(cursor)}`);
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.deepEqual(Object.keys(page.sections), [section]);
      items.push(...page.sections[section].items);
      assert.notEqual(page.sections[section].nextCursor, cursor);
      cursor = page.sections[section].nextCursor;
    }
    return items.map(item => item.taskId);
  };
  assert.deepEqual(await readAll("active", active), Array.from({ length: 58 }, (_, index) => "queued-" + index));
  assert.deepEqual(await readAll("delivered", delivered), [
    "old-delivery", ...Array.from({ length: 28 }, (_, index) => "delivered-" + (31 - index)),
    "no-metrics", "delivered-3", "delivered-2", "delivered-1", "delivered-0",
  ]);
  assert.equal((await service.request(`${path}?section=delivered&cursor=${active.nextCursor}`)).status, 400);
  assert.equal((await service.request(path + "?cursor=bad")).status, 400);
  assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);

  const readRevision = async () => (await (await service.request(path)).json()).snapshotRevision;
  assert.equal(typeof overview.snapshotRevision, "string");
  assert.equal(await readRevision(), overview.snapshotRevision);
  const external = new DatabaseSync(config.databasePath);
  try {
    external.prepare("UPDATE tasks SET objective = ? WHERE id = ?").run("另一个连接写入", "old-delivery");
  } finally {
    external.close();
  }
  const externalRevision = await readRevision();
  assert.notEqual(externalRevision, overview.snapshotRevision);
  const cancellation = await service.request("/api/assignments/queued-57/cancel", {}, "overview-cancel");
  assert.equal(cancellation.status, 200);
  assert.notEqual(await readRevision(), externalRevision);
});

test("总览保留正在运行的派发，即使同一任务的后续指令正在排队", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await finish.promise;
    return { text: "答复" };
  } });
  try {
    const { taskId, assignmentId } = await (await service.request("/api/tasks",
      { projectId: "test", toolId: "one", instruction: "正在运行", sessionId: "shared" }, "running")).json();
    await readState(service, taskId, 0, "running");
    const second = await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "后续", sessionId: "shared" }, "next");
    assert.equal(second.status, 201);
    const overview = await (await service.request("/api/overview?section=active")).json();
    assert.equal(overview.queuedCount, 1);
    assert.equal(overview.sections.active.items.length, 1);
    assert.equal(overview.sections.active.items[0].assignmentId, assignmentId);
    assert.equal(overview.sections.active.items[0].state, "running");

    finish.resolve();
    const first = await readState(service, taskId, 0, "succeeded");
    const last = await readState(service, taskId, 1, "succeeded");
    const delivered = (await (await service.request("/api/overview?section=delivered")).json()).sections.delivered;
    assert.equal(delivered.items.length, 1);
    assert.equal(delivered.items[0].assignmentId, last.assignmentId);
    assert.equal(delivered.items[0].resultId, last.result.resultId);
    assert.notEqual(delivered.items[0].resultId, first.result.resultId);
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("本机中继按目标绑定转发总览分组及游标参数", async t => {
  const received: (string | undefined)[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    received.push(request.url);
    gatewayJson(response, 200, { sections: {} });
  });
  const { config } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  const paths = ["/w/pc/api/overview?section=active&cursor=sample_1",
    "/w/pc/api/queue/needs-check?cursor=12", "/w/pc/api/queue/session?toolId=one&sessionId=native%3A1"];
  for (const path of paths) {
    assert.equal((await service.request(path, undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
    assert.equal((await service.request(path, undefined, undefined, headers)).status, 200);
  }
  assert.deepEqual(received, paths);
});

test("本机中继对派发、立即追加与会话预览路由校验目标绑定和派发来源", async t => {
  const received: { path: string; method: string; key?: string; body: string }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url!, method: request.method!, key: request.headers["idempotency-key"] as string | undefined,
      body: Buffer.concat(chunks).toString("utf8") });
    gatewayJson(response, request.method === "POST" ? 201 : 200, {});
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const readPaths = [
    "/w/pc/api/tasks/task/assignments/assignment/material",
    "/w/pc/api/tasks/task/results/result/material-candidates",
    "/w/pc/api/sessions/preview?projectId=test&toolId=one&sessionId=native%3A1",
  ];
  for (const path of readPaths) {
    assert.equal((await local.request(path, undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
    const accepted = await local.request(path, undefined, undefined, headers);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers.get("cache-control"), "no-store");
  }
  const path = "/w/pc/api/tasks/task/assignments/material";
  const input = { toolId: "one", instruction: "复审", sourceResultId: "result", material: { text: "V1" } };
  assert.equal((await local.request(path, input, "material-command", headers)).status, 403);
  assert.equal((await local.request(path, input, "material-command", { ...headers, origin: local.host })).status, 201);
  const forkPath = "/w/pc/api/tasks/task/assignments/fork";
  const fork = { toolId: "codex", instruction: "复制历史", forkFromAssignmentId: "failed" };
  assert.equal((await local.request(forkPath, fork, "fork-command", { ...headers, origin: local.host })).status, 201);
  const recentPath = "/w/pc/api/tasks/task/assignments/recent";
  const recent = { toolId: "one", instruction: "默认续聊", resumeFromAssignmentId: "previous", expectedTaskVersion: "a".repeat(64) };
  assert.equal((await local.request(recentPath, recent, "recent-command", { ...headers, origin: local.host, "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await local.request(recentPath, recent, "recent-command", { ...headers, origin: local.host })).status, 201);
  const appendPath = "/w/pc/api/assignments/queued/append";
  const append = { runningAssignmentId: "running" };
  assert.equal((await local.request(appendPath, append, "append-command", { ...headers, origin: local.host, "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await local.request(appendPath, append, "append-command", headers)).status, 403);
  assert.equal((await local.request(appendPath, append, "append-command", { ...headers, origin: local.host })).status, 201);
  assert.deepEqual(received, [
    ...readPaths.map(path => ({ path, method: "GET", key: undefined, body: "" })),
    { path, method: "POST", key: "material-command", body: JSON.stringify(input) },
    { path: forkPath, method: "POST", key: "fork-command", body: JSON.stringify(fork) },
    { path: recentPath, method: "POST", key: "recent-command", body: JSON.stringify(recent) },
    { path: appendPath, method: "POST", key: "append-command", body: JSON.stringify(append) },
  ]);
});

test("本机中继只按白名单透传产物内容", async t => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const responses: Record<string, (response: ServerResponse) => void> = {
    image: response => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "X-Custom": "dropped" });
      response.write(png.subarray(0, 2));
      setTimeout(() => response.end(png.subarray(2)), 50).unref();
    },
    html: response => { response.writeHead(200, { "Content-Type": "text/html", "Content-Length": 1 }); response.end("x"); },
    gzip: response => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1, "Content-Encoding": "gzip" });
      response.end("x");
    },
    chunked: response => { response.writeHead(200, { "Content-Type": "image/png" }); response.end("x"); },
    missing: response => gatewayJson(response, 404, { error: "文件已不存在" }),
  };
  const gateway = await gatewayFixture(t, (request, response) => {
    if (request.url!.endsWith("/artifacts")) return gatewayJson(response, 200, { artifacts: [], truncated: false });
    responses[new URL(request.url!, "http://gateway").searchParams.get("source")!](response);
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const base = "/w/pc/api/tasks/task/results/result/artifacts";
  assert.equal((await local.request(base, undefined, undefined, headers)).status, 200);
  assert.equal((await local.request(base + "/content?source=image", undefined, undefined,
    { "X-Windrose-Target-Binding": "old" })).status, 409);
  const image = await local.request(base + "/content?source=image", undefined, undefined, headers);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("content-security-policy"), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.get("x-custom"), null);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  for (const source of ["html", "gzip", "chunked"]) {
    assert.equal((await local.request(`${base}/content?source=${source}`, undefined, undefined, headers)).status, 502);
  }
  const missing = await local.request(base + "/content?source=missing", undefined, undefined, headers);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "文件已不存在");
});

test("本机中继保留结构化指令和输入框派发的媒体类型及旧工作机拒绝", async t => {
  const received: { type: string | undefined; body: unknown }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ type: request.headers["content-type"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    gatewayJson(response, 415, { error: "需要 application/json 请求" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const input = { toolId: "one", projectId: "test", instruction: "读 README.md",
    instructionParts: [{ type: "text", text: "读 " }, { type: "project_file", path: "README.md" }] };
  const commands = [
    { type: instructionPartsMediaType, body: input },
    { type: composerSettingsMediaType, body: { ...input, composerSettings: true } },
  ];
  for (const command of commands) {
    const response = await local.request("/w/pc/api/tasks", command.body, command.type, {
      ...headers, origin: local.host, "Content-Type": command.type,
    });
    assert.equal(response.status, 415);
    assert.equal(response.headers.get("x-windrose-response-source"), "workstation");
  }
  assert.deepEqual(received, commands);
});

test("状态接口只展示当前派发的有界预览，同版本省略文字，终态清除预览", async t => {
  const config = await fixture(t);
  const firstRun = Promise.withResolvers<ToolOptions>();
  const secondRun = Promise.withResolvers<ToolOptions>();
  const finishFirst = Promise.withResolvers<void>();
  const finishSecond = Promise.withResolvers<void>();
  let calls = 0;
  const fullResult = "完整结果".repeat(10_000);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (++calls === 1) {
      firstRun.resolve(options);
      await finishFirst.promise;
      return { text: fullResult };
    }
    secondRun.resolve(options);
    await finishSecond.promise;
    throw Object.assign(new Error("结果未知"), { requiresCheck: true });
  } });
  const post = (key: string) => service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: key, sessionId: "shared",
  }, key).then(reply => reply.json());
  const status = (id: string) => eventSnapshot(service, id);
  try {
    const first = await post("first");
    const options = await firstRun.promise;
    const starting = (await status(first.taskId)).liveAssignments[0];
    assert.equal(starting.stage, "starting");
    assert.equal(starting.assignmentId, first.assignmentId);
    assert.ok(Date.parse(starting.serverTime) >= Date.parse(starting.startedAt));
    options.onStage?.("resuming_session");
    assert.equal((await status(first.taskId)).liveAssignments[0].stage, "resuming_session");
    options.onReady?.();
    options.onStage?.("running");
    const beforeSend = await status(first.taskId);
    options.onPromptSent?.();
    const revision = await status(first.taskId);
    assert.notEqual(revision.version, beforeSend.version);
    const runningDetail = await (await service.request(`/api/tasks/${first.taskId}?view=compact&bodies=none`)).json();
    assert.equal(runningDetail.version, revision.version);
    assert.ok(Number.isFinite(Date.parse(runningDetail.assignments[0].promptSentAt)));
    const prefix = "x".repeat(24 * 1024 - 5);
    options.onVisibleText?.(prefix + "\ud83d");
    assert.equal(liveText((await status(first.taskId)).liveAssignments[0]), prefix);
    options.onVisibleText?.("\ude00");
    options.onVisibleText?.("你".repeat(30_000));
    const shown = await status(first.taskId);
    assert.equal(shown.version, revision.version);
    const shownLive = shown.liveAssignments[0];
    assert.equal(liveText(shownLive), prefix + "😀");
    assert.equal(shownLive.truncated, true);
    const stream = await openTaskEventStream(service, first.taskId);
    try {
      const initialFrame = await stream.nextSnapshot();
      assert.equal(liveText(initialFrame.liveAssignments[0]), prefix + "😀");
      options.onVisibleText?.("继续输出");
      options.onStage?.("finishing");
      const unchangedFrame = await stream.nextSnapshot();
      const unchangedLive = unchangedFrame.liveAssignments[0];
      assert.equal(unchangedLive.stage, "finishing");
      assert.ok(unchangedLive.revision > shownLive.revision);
      assert.equal(Object.hasOwn(unchangedLive, "preview"), false);
      assert.equal(Object.hasOwn(unchangedLive, "parts"), false);
      assert.equal(Object.hasOwn(unchangedLive, "partsPatch"), false);
    } finally {
      await stream.close();
    }
    const next = await post("next");
    assert.deepEqual((await status(next.taskId)).liveAssignments, []);
    assert.deepEqual(await post("first"), first);
    assert.equal(calls, 1);
    finishFirst.resolve();
    await secondRun.promise;
    options.onVisibleText?.("迟到输出");
    assert.equal(liveText((await status(next.taskId)).liveAssignments[0]), "");
    assert.deepEqual((await status(first.taskId)).liveAssignments, []);
    assert.equal((await readState(service, first.taskId, 0, "succeeded")).result.text, fullResult);
    finishSecond.resolve();
    await readState(service, next.taskId, 0, "needs_check");
    assert.deepEqual((await status(next.taskId)).liveAssignments, []);
    assert.equal(calls, 2);
  } finally {
    finishFirst.resolve();
    finishSecond.resolve();
    await service.close();
  }
});

test("启动恢复失败时关闭监听，锁释放后新实例才能受理", async t => {
  const config = await fixture(t);
  let fatalCalls = 0;
  const app = createApp(config, { onFatal: () => { fatalCalls++; } });
  const lock = new DatabaseSync(config.databasePath);
  lock.exec("BEGIN IMMEDIATE");
  const closed = once(app.server, "close", { signal: AbortSignal.timeout(5000) });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal((await requests(host)("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "不能提前受理",
    }, "before-recover")).status, 503);
    await closed;
    assert.equal(fatalCalls, 1);
    assert.equal(app.server.listening, false);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
    await app.close();
  }
  const healthy = await launch(config, { execute: async () => ({ text: "已恢复" }) });
  try {
    const { tasks } = await (await healthy.request("/api/bootstrap")).json();
    assert.deepEqual(tasks, []);
    assert.equal((await healthy.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "现在受理",
    }, "after-recover")).status, 201);
  } finally {
    await healthy.close();
  }
});

test("不同数据库的第二个实例也不能占用同一本机端口", async t => {
  const config = await fixture(t);
  let finish!: () => void;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await new Promise<void>(resolve => { finish = resolve; });
    return { text: "首个服务正常交付" };
  } });
  const second = createApp({ ...config, databasePath: join(dirname(config.databasePath), "other.sqlite") });
  try {
    const receipt = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "保持运行",
    }, "running")).json();
    await readState(service, receipt.taskId, 0, "running");
    await assert.rejects(second.listen({ host: "127.0.0.1", port: Number(new URL(service.host).port) }), {
      code: "EADDRINUSE",
    });
    await readState(service, receipt.taskId, 0, "running");
    finish();
    await readState(service, receipt.taskId, 0, "succeeded");
  } finally {
    finish?.();
    await second.close();
    await service.close();
  }
});

test("项目文件补全限于当前目录，支持精确路径并排除链接与不可浏览目录", async t => {
  const config = await fixture(t);
  const base = config.projects[0]!.cwd;
  const cwd = join(base, "project");
  config.projects[0]!.cwd = cwd;
  await Promise.all([
    mkdir(join(cwd, "docs"), { recursive: true }),
    mkdir(join(cwd, ".git"), { recursive: true }),
    mkdir(join(base, "outside")),
  ]);
  await Promise.all([
    writeFile(join(cwd, "docs", "操作 指南.md"), "项目资料"),
    writeFile(join(base, "outside", "外部资料.md"), "目录之外"),
    symlink(join(base, "outside"), join(cwd, "shortcut")),
  ]);
  for (let offset = 0; offset < 2_010; offset += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 2_010 - offset) }, (_, i) =>
      writeFile(join(cwd, "docs", `entry-${offset + i}.txt`), "")));
  }
  const service = await launch(config);
  try {
    const list = (q: string) => service.request(`/api/projects/test/files?q=${encodeURIComponent(q)}`);
    const root = await (await list("")).json();
    const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(root, { entries: [{ path: "docs", kind: "directory" }], truncated: false,
      fileReferenceBinding: { workstationUuid, projectId: "test", directoryToken: root.fileReferenceBinding.directoryToken } });
    assert.match(root.fileReferenceBinding.directoryToken, /^[a-f0-9]{64}$/u);
    const partial = await (await list("docs/")).json();
    assert.equal(partial.truncated, true);
    assert.equal(partial.entries.length, 30);
    assert.ok(partial.entries.every((entry: { path: string }) => entry.path.startsWith("docs/")));
    assert.deepEqual(await (await list("docs/操作 指南.md")).json(), {
      entries: [{ path: "docs/操作 指南.md", kind: "file" }], truncated: false,
      fileReferenceBinding: root.fileReferenceBinding,
    });
    for (const invalid of ["../outside/", "./../outside/", "shortcut/", ".git/", "docs\\"]) {
      assert.equal((await list(invalid)).status, 400, invalid);
    }
    assert.equal((await service.request("/api/projects/test/files", undefined, undefined,
      { "sec-fetch-site": "cross-site" })).status, 403);
  } finally {
    await service.close();
  }
});

const jpeg = Buffer.from(
  "/9j/wAALCAADAAIBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh" +
  "MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4" +
  "eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sA" +
  "QwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAB/9oACAEBAAA/AI6//9k=",
  "base64",
);

const progressiveJpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/" +
  "wgALCAADAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/aAAgBAQAAAAE//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAA" +
  "AAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/a" +
  "AAgBAQABPxB//9k=",
  "base64",
);

test("拒绝缺失图像内容或结束标记的截图，保留渐进 JPEG 支持", async t => {
  const service = await launch(await fixture(t));
  try {
    const overrun = Buffer.from(screenshot);
    overrun.writeUInt32BE(screenshot.length, 33);
    for (const data of [screenshot.subarray(0, 33), screenshot.subarray(0, -12), overrun,
      Buffer.concat([screenshot.subarray(0, 33), screenshot.subarray(-12)])]) {
      assert.equal((await uploadScreenshot(service.host, data)).status, 422);
    }
    const sos = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    const scanStart = sos + 2 + jpeg.readUInt16BE(sos + 2);
    for (const data of [jpeg.subarray(0, 15), jpeg.subarray(0, -2),
      Buffer.concat([jpeg.subarray(0, scanStart), jpeg.subarray(-2)])]) {
      assert.equal((await uploadScreenshot(service.host, data, { "Content-Type": "image/jpeg" })).status, 422);
    }
    const progressive = await uploadScreenshot(service.host, progressiveJpeg, { "Content-Type": "image/jpeg" });
    assert.equal(progressive.status, 201);
    assert.equal((await progressive.json()).byteLength, progressiveJpeg.length);
  } finally {
    await service.close();
  }
});

test("截图上传按来源、类型、体积和尺寸校验，失败后释放上传名额", async t => {
  const service = await launch(await fixture(t));
  let streaming: ReturnType<typeof httpRequest> | undefined;
  try {
    assert.equal((await uploadScreenshot(service.host, undefined, { Origin: "https://other.test" })).status, 403);
    assert.equal((await uploadScreenshot(service.host, screenshot, { "Content-Type": "image/jpeg" })).status, 422);
    assert.equal((await uploadScreenshot(service.host, screenshot, { "Content-Type": "image/gif" })).status, 415);
    const tooLarge = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(service.host + screenshotPath, {
        method: "POST", headers: { "Content-Type": "image/png", "Content-Length": inputImageByteLimit + 1 },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    assert.equal(tooLarge, 413);
    const pixelOverflow = Buffer.from(screenshot);
    pixelOverflow.writeUInt32BE(12_000_001, 16);
    assert.equal((await uploadScreenshot(service.host, pixelOverflow)).status, 422);
    assert.equal((await fetch(service.host + "/api/tasks", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: screenshot,
    })).status, 415);

    streaming = httpRequest(service.host + screenshotPath, {
      method: "POST", headers: { "Content-Type": "image/png", "Content-Length": screenshot.length },
    });
    streaming.on("error", () => {});
    await new Promise<void>(resolve => streaming!.write(screenshot.subarray(0, 8), () => resolve()));
    let rejected: Response | undefined;
    for (let attempt = 0; attempt < 10 && rejected?.status !== 409; attempt++) {
      rejected = await uploadScreenshot(service.host);
      await rejected.text();
    }
    assert.equal(rejected?.status, 409);
    const closed = new Promise<void>(resolve => streaming!.once("close", resolve));
    streaming.destroy();
    await closed;
    let available: Response | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      available = await uploadScreenshot(service.host, jpeg, { "Content-Type": "image/jpeg" });
      if (available.status !== 409) break;
      await available.text();
      await delay(5);
    }
    assert.equal(available?.status, 201);
    assert.equal((await available!.json()).mimeType, "image/jpeg");
  } finally {
    streaming?.destroy();
    await service.close();
  }
});

test("暂存截图限额包含未关联字节，过期后可再次上传", async t => {
  const config = await fixture(t);
  const service = await launch(config);
  try {
    const metadata = Buffer.alloc(inputImageByteLimit - screenshot.length, 0x61);
    metadata.writeUInt32BE(metadata.length - 12, 0);
    metadata.write("tEXtComment\0", 4, "ascii");
    metadata.writeUInt32BE(crc32(metadata.subarray(4, -4)), metadata.length - 4);
    const fullSize = Buffer.concat([screenshot.subarray(0, -12), metadata, screenshot.subarray(-12)]);
    let firstId: string | undefined;
    const capacity = Math.floor(32 * 1024 * 1024 / inputImageByteLimit);
    for (let index = 0; index < capacity; index++) {
      const uploaded = await uploadScreenshot(service.host, fullSize);
      assert.equal(uploaded.status, 201);
      const { imageId } = await uploaded.json();
      firstId ??= imageId;
    }
    const excessive = await uploadScreenshot(service.host, fullSize);
    assert.equal(excessive.status, 409);
    const db = new DatabaseSync(config.databasePath);
    try {
      db.prepare("UPDATE input_images SET expires_at = 0 WHERE id = ?").run(firstId!);
      const replacement = await uploadScreenshot(service.host, fullSize);
      assert.equal(replacement.status, 201);
      assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(firstId!), undefined);
    } finally {
      db.close();
    }
  } finally {
    await service.close();
  }
});

test("截图只可绑定到所属项目一次，终态释放字节且仍可查回原回执", async t => {
  const config = await fixture(t);
  config.projects.push({ id: "other", name: "Other", cwd: config.projects[0]!.cwd });
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.equal(options.image?.mimeType, "image/png");
    assert.deepEqual(Buffer.from(options.image.data), screenshot);
    return { text: "已读截图" };
  } });
  try {
    const response = await uploadScreenshot(service.host);
    assert.equal(response.status, 201);
    const { imageId, ...summary } = await response.json();
    assert.deepEqual(summary, { name: "screen.png", mimeType: "image/png", byteLength: screenshot.length });
    const command = { projectId: "test", toolId: "one", instruction: "读截图", imageId };
    const wrongProject = await service.request("/api/tasks", { ...command, projectId: "other" }, "wrong-project");
    assert.equal(wrongProject.status, 422);
    assert.equal((await wrongProject.json()).errorCode, "INPUT_IMAGE_UNAVAILABLE");
    const submitted = await service.request("/api/tasks", command, "real-image");
    assert.equal(submitted.status, 201);
    const receipt = await submitted.json();
    const assignment = await readState(service, receipt.taskId, 0, "succeeded");
    assert.deepEqual(assignment.image, summary);
    const db = new DatabaseSync(config.databasePath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId), undefined);
    } finally {
      db.close();
    }
    assert.deepEqual(await (await service.request("/api/tasks", command, "real-image")).json(), receipt);
    const reused = await service.request("/api/tasks", command, "reuse-image");
    assert.equal(reused.status, 422);
    assert.equal((await reused.json()).errorCode, "INPUT_IMAGE_UNAVAILABLE");
    assert.equal((await service.request("/api/tasks", { ...command, imageId: "different" }, "real-image")).status, 409);
    assert.equal((await (await service.request("/api/bootstrap")).json()).tasks.length, 1);
  } finally {
    await service.close();
  }
});

test("重启保留排队与待核对截图，回收过期草稿，确认停止后释放字节", async t => {
  const config = await fixture(t);
  const launchBlocked = await launch(config, { execute: async () => {
    throw Object.assign(new Error("投递状态未知"), { requiresCheck: true });
  } });
  let uncertain: { taskId: string; assignmentId: string } | undefined;
  let queued: { taskId: string; assignmentId: string } | undefined;
  let heldImageId: string | undefined;
  let queuedImageId: string | undefined;
  let expiredImageId: string | undefined;
  try {
    heldImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    const command = { projectId: "test", toolId: "one", instruction: "带图", sessionId: "shared" };
    uncertain = await (await launchBlocked.request("/api/tasks", { ...command, imageId: heldImageId }, "unknown")).json();
    await readState(launchBlocked, uncertain!.taskId, 0, "needs_check");
    queuedImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    expiredImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    const followup = await launchBlocked.request(`/api/tasks/${uncertain!.taskId}/assignments`, {
      toolId: "one", instruction: "排队中的图", sessionId: "shared", imageId: queuedImageId,
    }, "queued");
    assert.equal(followup.status, 201);
    queued = await followup.json();
    await readState(launchBlocked, queued!.taskId, 1, "queued");
  } finally {
    await launchBlocked.close();
  }
  const db = new DatabaseSync(config.databasePath);
  db.prepare("UPDATE input_images SET expires_at = 0").run();
  const bytes = (id: string) => db.prepare(`SELECT length(b.data) AS bytes FROM input_images i
    LEFT JOIN input_image_blobs b ON b.image_id = i.id WHERE i.id = ?`).get(id)?.bytes;
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.deepEqual(Buffer.from(options.image!.data), screenshot);
    return { text: "重启后交付" };
  } });
  try {
    await readState(service, uncertain!.taskId, 0, "needs_check");
    assert.equal(bytes(heldImageId!), screenshot.length);
    assert.equal(bytes(queuedImageId!), screenshot.length);
    assert.equal(bytes(expiredImageId!), undefined);
    const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
    const resolution = await service.request(`/api/assignments/${uncertain!.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "confirm-image", binding);
    assert.equal(resolution.status, 200);
    const delivered = await readState(service, queued!.taskId, 1, "succeeded");
    assert.equal(delivered.image.byteLength, screenshot.length);
    assert.equal(bytes(heldImageId!), null);
    assert.equal(bytes(queuedImageId!), null);
  } finally {
    db.close();
    await service.close();
  }
});

test("工作机队列展示真实占用与 FIFO 队首，排队取消和回执、截图释放原子提交", async t => {
  const config = await fixture(t);
  config.projects.push({ ...config.projects[0], id: "other" });
  const executions: string[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    const instruction = options.prompt.split("\n").at(-1)!;
    executions.push(instruction);
    options.onReady?.();
    if (instruction === "占用名额") await held;
    return { text: "完成" };
  } });
  let nextKey = 0;
  const send = async (instruction: string, imageId?: string, projectId = "test") => {
    const response = await service.request("/api/tasks", { projectId, toolId: "one", instruction, imageId, sessionId: "shared" }, "queue-" + nextKey++);
    assert.equal(response.status, 201);
    return response.json();
  };
  const cancelPath = (id: string) => `/api/assignments/${id}/cancel`;
  let receipt;
  try {
    const first = await send("占用名额");
    await readState(service, first.taskId, 0, "running");
    const { imageId } = await (await uploadScreenshot(service.host)).json();
    const cancelled = await send("待取消", imageId);
    const others = [];
    for (let index = 0; index < 13; index++) {
      others.push(await send(`等待 ${index}`, undefined, index % 2 === 0 ? "other" : "test"));
    }
    const queue = async () => (await (await service.request("/api/bootstrap")).json()).queue;
    const before = await queue();
    assert.equal(before.occupants[0].assignmentId, first.assignmentId);
    assert.equal(before.occupants[0].state, "running");
    assert.equal(before.queuedCount, 14);
    assert.deepEqual(before.head.map(row => row.assignmentId),
      [cancelled, ...others.slice(0, 11)].map(row => row.assignmentId));
    assert.equal(before.head[1].projectId, "other");
    assert.ok(Number.isFinite(Date.parse(before.snapshotAt)));

    const path = cancelPath(cancelled.assignmentId);
    assert.equal((await service.request(cancelPath(first.assignmentId), {}, "cancel-key")).status, 409);
    assert.equal((await service.request("/api/commands/cancel-key")).status, 404);
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TRIGGER fail_cancel_receipt BEFORE INSERT ON command_receipts
      WHEN NEW.request_id = 'cancel-key' BEGIN SELECT RAISE(ABORT, 'cancel rollback test'); END`);
    assert.equal((await service.request(path, {}, "cancel-key")).status, 500);
    assert.equal((await service.request("/api/commands/cancel-key")).status, 404);
    assert.equal(db.prepare("SELECT state FROM assignments WHERE id = ?").get(cancelled.assignmentId)?.state, "queued");
    assert.ok(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId));
    db.exec("DROP TRIGGER fail_cancel_receipt");

    const response = await service.request(path, {}, "cancel-key");
    assert.equal(response.status, 200);
    receipt = await response.json();
    assert.equal(receipt.taskId, cancelled.taskId);
    assert.equal(receipt.assignmentId, cancelled.assignmentId);
    assert.ok(Number.isFinite(Date.parse(receipt.cancelledAt)));
    assert.deepEqual(await (await service.request(path, {}, "cancel-key")).json(), receipt);
    assert.deepEqual(await (await service.request(path, {}, "different-key")).json(), receipt);
    assert.equal((await service.request(cancelPath(others[0].assignmentId), {}, "cancel-key")).status, 409);
    assert.equal((await service.request(cancelPath("missing"), {}, "missing")).status, 404);
    assert.equal((await service.request(path, { note: "unexpected" }, "invalid")).status, 400);
    assert.deepEqual(await (await service.request("/api/commands/cancel-key")).json(), receipt);

    const after = await queue();
    assert.equal(after.queuedCount, 13);
    assert.deepEqual(after.head.map(row => row.assignmentId), others.slice(0, 12).map(row => row.assignmentId));
    const assignment = await readState(service, cancelled.taskId, 0, "interrupted");
    assert.equal(assignment.cancelledAt, receipt.cancelledAt);
    assert.equal(assignment.pid, null);
    assert.equal(assignment.startedAt, null);
    assert.equal(assignment.result, null);
    assert.equal(assignment.image.name, "screen.png");
    assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId), undefined);
    const recent = (await (await service.request("/api/bootstrap")).json()).tasks;
    assert.equal(recent.find(task => task.taskId === cancelled.taskId).latestCancelledAt, receipt.cancelledAt);

    release();
    await readState(service, others.at(-1).taskId, 0, "succeeded");
    assert.deepEqual(executions, ["占用名额", ...others.map((_, index) => `等待 ${index}`)]);
    const empty = await queue();
    assert.deepEqual(empty.occupants, []);
    assert.equal(empty.queuedCount, 0);
    assert.deepEqual(empty.head, []);
  } finally {
    release();
    await service.close();
  }
  const reopened = await launch(config);
  try {
    assert.deepEqual(await (await reopened.request("/api/commands/cancel-key")).json(), receipt);
    const persisted = await readState(reopened, receipt.taskId, 0, "interrupted");
    assert.equal(persisted.cancelledAt, receipt.cancelledAt);
  } finally {
    await reopened.close();
  }
  const history = new Store(config.databasePath);
  try {
    const { activity, recent } = history.toolActivity("one");
    assert.equal(activity?.total, 15);
    assert.equal(activity?.cancelled, 1);
    assert.equal(activity?.interrupted, 0);
    assert.equal(recent.find(row => row.assignmentId === receipt.assignmentId)?.cancelledAt, receipt.cancelledAt);
  } finally {
    history.close();
  }
});

test("交付证据随答复持久化，旧库可升级且状态轮询不带摘要", async t => {
  const config = await fixture(t);
  const initial = new Store(config.databasePath);
  const prior = initial.createTask("test", "one", "旧答复");
  initial.succeed(prior.assignmentId, "原记录");
  initial.close();
  const oldDb = new DatabaseSync(config.databasePath);
  try {
    oldDb.exec(`ALTER TABLE assignment_metrics DROP COLUMN delivery_evidence;
      ALTER TABLE assignment_metrics DROP COLUMN process_feedback`);
  } finally {
    oldDb.close();
  }
  config.tools = [{
    id: "one", name: "证据夹具", command: process.execPath, args: ["--input-type=module", "-e", String.raw`
      import { createInterface } from "node:readline";
      const send = message => console.log(JSON.stringify({jsonrpc:"2.0",...message}));
      for await (const line of createInterface({input:process.stdin})) {
        const { id, method } = JSON.parse(line);
        const reply = result => send({id,result});
        const update = update => send({method:"session/update",params:{sessionId:"fixture-session",update}});
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
        if (method === "session/new") reply({sessionId:"fixture-session"});
        if (method === "session/load") {
          update({sessionUpdate:"tool_call",toolCallId:"prior",title:"历史记录",kind:"edit",status:"completed",
            content:[{type:"diff",path:"historical.txt",newText:"旧内容"}]});
          reply({});
        }
        if (method === "session/prompt") {
          update({sessionUpdate:"tool_call",toolCallId:"edit",title:"写入",kind:"edit",status:"in_progress",
            content:[{type:"diff",path:"summary.txt",newText:"PRIVATE_DIFF"}]});
          update({sessionUpdate:"tool_call_update",toolCallId:"edit",status:"completed"});
          update({sessionUpdate:"tool_call",toolCallId:"tests",title:"测试",kind:"execute",
            rawInput:{command:"node --test",extra:"PRIVATE_COMMAND"}});
          update({sessionUpdate:"tool_call_update",toolCallId:"tests",status:"completed",rawOutput:{exit_code:0,text:"PRIVATE_OUTPUT"}});
          update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"本轮交付"}});
          reply({stopReason:"end_turn"});
        }
      }
    `],
  }];
  const service = await launch(config);
  const expected = { files: ["summary.txt"], tests: [{ label: "node --test", status: "completed", exitCode: 0 }], truncated: false };
  let created;
  try {
    const oldAssignment = await readState(service, prior.taskId, 0, "succeeded");
    assert.equal(oldAssignment.deliveryEvidence, null);
    assert.equal(oldAssignment.processFeedback, undefined);
    const request = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "写入并测试" }, "evidence");
    assert.equal(request.status, 201);
    created = await request.json();
    const first = await readState(service, created.taskId, 0, "succeeded");
    assert.deepEqual(first.deliveryEvidence, expected);
    const resumed = await service.request(`/api/tasks/${created.taskId}/assignments`, {
      toolId: "one", instruction: "重跑测试", resumeFromAssignmentId: created.assignmentId,
    }, "evidence-resume");
    assert.equal(resumed.status, 201);
    assert.deepEqual((await readState(service, created.taskId, 1, "succeeded")).deliveryEvidence, expected);
    assert.doesNotMatch(await (await service.request(`/api/tasks/${created.taskId}`)).text(), /PRIVATE_|historical\.txt/);
    assert.doesNotMatch(await (await service.request("/api/bootstrap")).text(), /deliveryEvidence|processFeedback|summary\.txt/);
    assert.doesNotMatch(JSON.stringify(await eventSnapshot(service, created.taskId)), /deliveryEvidence|processFeedback|summary\.txt/);
  } finally {
    await service.close();
  }
  const restarted = await launch(config);
  try {
    assert.deepEqual((await readState(restarted, created.taskId, 1, "succeeded")).deliveryEvidence, expected);
  } finally {
    await restarted.close();
  }
});

test("关闭时写库失败，仍中止全部运行中的工具", async t => {
  const config = await fixture(t);
  const started: string[] = [];
  const aborted: string[] = [];
  const service = await launch(config, { execute: async (_tool, { prompt, signal }) => {
    started.push(prompt);
    await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
    aborted.push(prompt);
    throw new Error("已停止");
  } });
  let closing: Promise<unknown> | undefined;
  t.after(() => closing ?? service.close());
  for (const instruction of ["甲", "乙"]) {
    await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction }, instruction === "甲" ? "a" : "b");
  }
  for (let attempt = 0; attempt < 200 && started.length < 2; attempt++) await delay(10);
  assert.equal(started.length, 2);
  using database = new DatabaseSync(config.databasePath);
  database.exec(`CREATE TRIGGER reject_shutdown_mark BEFORE UPDATE OF settlement_kind ON assignments
    WHEN NEW.settlement_kind = 'shutdown_interrupted' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  closing = service.close().catch(() => {});
  for (let attempt = 0; attempt < 200 && aborted.length < 2; attempt++) await delay(10);
  assert.equal(aborted.length, 2);
  await closing;
});
