import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "./main.ts";

const projectId = "@windrose-assistant";
const readPath = "/api/sessions/read";

async function fixture(t: TestContext, readGate?: Promise<void>, missingModel = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-fork-")));
  const databasePath = join(root, "main.sqlite");
  const ordinaryCwd = join(root, "ordinary");
  await mkdir(ordinaryCwd);
  const ready = Promise.withResolvers<void>();
  let opened = 0;
  let closed = 0;
  const app = createApp({
    port: 0, timeoutMs: 5000, databasePath, pushNotifications: false,
    ...(missingModel ? { personalAgent: {enabled:true, model:""} } : {}),
    projects: missingModel ? [] : [{ id: "ordinary", name: "普通项目", cwd: ordinaryCwd }],
    tools: ["one", "two"].map(id => ({ id, name: id, command: process.execPath, args: [] })),
    memory: { enabled: false },
  }, {
    assistantCwd: join(root, "assistant"),
    execute: async (_tool, options) => {
      const id = randomUUID();
      if (options.fork) {
        assert.equal(options.resume?.cursorId, "past-point");
        options.fork.onRequest();
        options.fork.onCreated(id);
      }
      options.onReady?.();
      const text = options.fork ? "分支完成" : "已交付";
      return {
        text, sessionId: id,
        messageBoundaries: [{ id: "acp:" + id, start: 0, end: text.length }],
      };
    },
    openReader: async (_tool, options) => {
      const sessionId = options.sessionId;
      opened++;
      return {
        protocolVersion: 2,
        async read() {
          ready.resolve();
          await readGate;
          return {
            cursorId: "history",
            events: [
              { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: sessionId,
                content: { type: "text", text: "私有会话正文" } } },
              { sessionId, update: { sessionUpdate: "cursor_update", cursorId: "past-point",
                anchor: { type: "agent_message", position: "after", messageId: sessionId }, capabilities: { fork: {} } } },
              { sessionId: "another-session", update: { sessionUpdate: "cursor_update", cursorId: "unrelated-point",
                anchor: { type: "agent_message", position: "after", messageId: sessionId }, capabilities: { fork: {} } } },
            ],
          };
        },
        async close() { closed++; },
      };
    },
  });
  t.after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  async function request(path: string, input?: object) {
    return fetch(host + path, input ? {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify(input),
    } : {});
  }
  async function detail(taskId: string) {
    return (await request("/api/tasks/" + taskId)).json();
  }
  async function wait(taskId: string, index = 0) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const item = (await detail(taskId)).assignments[index];
      if (item?.state === "succeeded") return item;
      assert.notEqual(item?.state, "failed", item?.error);
      await delay(20);
    }
    assert.fail("任务未完成");
  }
  async function deliver(toolId = "one", target = projectId) {
    const response = await request("/api/tasks", { projectId: target, ...(target === projectId ? { kind: "assistant" } : {}),
      toolId, instruction: "历史分叉" });
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    const item = await wait(taskId);
    return { projectId: target, taskId, assignmentId, toolId, sessionId: item.sessionId };
  }
  return { request, detail, deliver, wait, ready, databasePath, counts: () => ({ opened, closed }) };
}

for (const missingModel of [false,true]) test(
  (missingModel ? "A1 零项目且 PA 缺少模型，" : "") + "助理只允许本任务已交付会话补查分叉点，返回游标后关闭读取器", async t => {
  const service = await fixture(t, undefined, missingModel);
  const source = await service.deliver();
  const response = await service.request(readPath, source);
  assert.equal(response.status, 200, await response.clone().text());
  const page = await response.json();
  assert.deepEqual(page.events, []);
  assert.deepEqual(page.forkPoints.map((point: { cursorId: string; boundary: string; canFork: boolean }) =>
    [point.cursorId, point.boundary, point.canFork]), [["past-point", "after", true]]);
  const assignment = (await service.detail(source.taskId)).assignments[0];
  assert.deepEqual(assignment.forkPoints, page.forkPoints);
  assert.deepEqual(service.counts(), { opened: 1, closed: 1 });
  const replay = await service.request(readPath, { readerId: page.readerId, revision: page.revision });
  assert.equal(replay.status, 410);
  const fork = await service.request("/api/tasks/" + source.taskId + "/assignments/fork", {
    toolId: source.toolId, instruction: "从补查的游标分叉", forkFromAssignmentId: source.assignmentId,
    cursorId: "past-point",
  });
  assert.equal(fork.status, 201);
  const branch = await service.wait(source.taskId, 1);
  assert.equal(branch.result.text, "分支完成");
  assert.notEqual(branch.sessionId, source.sessionId);
});

test("助理补查在打开工具之前拒绝外部会话、错误任务派发、工具及范围", async t => {
  const service = await fixture(t);
  const first = await service.deliver();
  const other = await service.deliver();
  const ordinary = await service.deliver("one", "ordinary");
  const { taskId, assignmentId, ...external } = first;
  const wrongSources = [
    external,
    { ...external, taskId },
    { ...first, assignmentId: other.assignmentId },
    { ...first, taskId: other.taskId },
    { ...first, sessionId: other.sessionId },
    { ...first, toolId: "two" },
    { ...ordinary, projectId },
    { ...first, projectId: ordinary.projectId },
  ];
  for (const source of wrongSources) {
    const response = await service.request(readPath, source);
    assert.ok([400, 409].includes(response.status), await response.text());
  }
  const db = new DatabaseSync(service.databasePath);
  try {
    db.prepare("UPDATE assignment_sessions SET scope = 'unrelated' WHERE assignment_id = ?").run(assignmentId);
    db.prepare("UPDATE assignments SET state = 'failed' WHERE id = ?").run(other.assignmentId);
  } finally {
    db.close();
  }
  assert.equal((await service.request(readPath, first)).status, 409);
  assert.equal((await service.request(readPath, other)).status, 409);
  assert.deepEqual(service.counts(), { opened: 0, closed: 0 });
});

test("助理补查返回前再次核验任务生命周期，被删除的来源不再写入游标", async t => {
  const gate = Promise.withResolvers<void>();
  const service = await fixture(t, gate.promise);
  const source = await service.deliver();
  const reading = service.request(readPath, source);
  try {
    assert.equal(await Promise.race([service.ready.promise.then(() => true), reading.then(() => false)]), true);
    const lifecyclePath = "/api/tasks/" + source.taskId + "/lifecycle";
    for (const action of ["archive", "delete"]) {
      assert.equal((await service.request(lifecyclePath, { action })).status, 200);
    }
  } finally {
    gate.resolve();
  }
  const response = await reading;
  assert.equal(response.status, 403);
  assert.deepEqual(service.counts(), { opened: 1, closed: 1 });
  assert.equal((await service.request(readPath, source)).status, 404);
  assert.deepEqual(service.counts(), { opened: 1, closed: 1 });
});
