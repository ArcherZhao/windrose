import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { createApp, type ServiceConfig } from "./main.ts";

const tools = ["one"].map(id => ({ id, name: id, command: process.execPath, args: [], acpVersion: 1 as const }));

async function fixture(t: TestContext): Promise<ServiceConfig> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-session-move-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return {
    port: 0, timeoutMs: 2000, databasePath: join(directory, "service.sqlite"),
    projects: [{ id: "test", name: "Test", cwd: directory }], tools, memory: { enabled: false },
  };
}

async function launch(t: TestContext, config: ServiceConfig, options?: Parameters<typeof createApp>[1]) {
  const app = createApp(config, options);
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  return {
    host,
    request: (path: string, input?: object, key?: string) => fetch(host + path, input ? {
      method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key! }, body: JSON.stringify(input),
    } : undefined),
  };
}

type Service = Awaited<ReturnType<typeof launch>>;

async function detail(service: Service, taskId: string) {
  const response = await service.request(`/api/tasks/${taskId}`);
  assert.equal(response.status, 200);
  return response.json();
}

async function settled(service: Service, taskId: string, count: number) {
  for (let attempt = 0; attempt < 80; attempt++) {
    const current = await detail(service, taskId);
    if (current.assignments.length === count && current.assignments.every((item: { state: string }) =>
      item.state === "succeeded" || item.state === "failed")) return current;
    await delay(25);
  }
  assert.fail(`任务 ${taskId} 的派发未结束`);
}

async function versions(service: Service, taskId: string, t: TestContext) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(`${service.host}/api/tasks/${taskId}/events`,
    { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)]) });
  const lines = createInterface({ input: Readable.fromWeb(response.body! as never) })[Symbol.asyncIterator]();
  return async (after?: string) => {
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done, false);
      if (!line.value.startsWith("data: ")) continue;
      const { version } = JSON.parse(line.value.slice(6));
      if (version && version !== after) return version as string;
    }
  };
}

test("移动会话与合并任务接口：回执幂等、两边实时刷新、按派发定位", async t => {
  const config = await fixture(t);
  config.taskEvents = true;
  const service = await launch(t, config, {
    execute: async (_tool, options) => ({ text: "交付", sessionId: options.prompt.includes("会话 B") ? "s-b" : "s-a" }),
  });
  const created = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "会话 A" }, "create")).json();
  await settled(service, created.taskId, 1);
  assert.equal((await service.request(`/api/tasks/${created.taskId}/assignments`,
    { toolId: "one", instruction: "会话 B", sourceResultId: null }, "second")).status, 201);
  const source = await settled(service, created.taskId, 2);
  const [first, second] = source.assignments;
  assert.notEqual(first.conversationKey, second.conversationKey);

  const other = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "已有任务" }, "other")).json();
  const existing = await settled(service, other.taskId, 1);
  const sourceEvents = await versions(service, created.taskId, t);
  const initialSource = await sourceEvents();
  const existingEvents = await versions(service, other.taskId, t);
  const initialExisting = await existingEvents();
  const path = `/api/tasks/${created.taskId}/sessions/move`;
  const intoExisting = await service.request(path, { sessionKeys: [second.conversationKey],
    target: { taskId: other.taskId, expectedTaskVersion: existing.resumeVersion }, expectedTaskVersion: source.resumeVersion },
  "move-existing");
  assert.equal(intoExisting.status, 200);
  assert.notEqual(await sourceEvents(initialSource), initialSource);
  assert.notEqual(await existingEvents(initialExisting), initialExisting);
  const back = await service.request(`/api/tasks/${other.taskId}/sessions/move`, { sessionKeys: [second.conversationKey],
    target: { taskId: created.taskId, expectedTaskVersion: (await detail(service, created.taskId)).resumeVersion },
    expectedTaskVersion: (await detail(service, other.taskId)).resumeVersion }, "move-back");
  assert.equal(back.status, 200);

  const input = { sessionKeys: [second.conversationKey], target: { new: { title: " 拆出的任务 " } },
    expectedTaskVersion: (await detail(service, created.taskId)).resumeVersion };
  const response = await service.request(path, input, "move");
  assert.equal(response.status, 200);
  const moved = await response.json();
  assert.deepEqual(moved.assignmentIds, [second.assignmentId]);
  const target = await detail(service, moved.targetTaskId);
  assert.equal(target.title, "拆出的任务");
  assert.deepEqual(target.assignments.map((item: { assignmentId: string }) => item.assignmentId), [second.assignmentId]);

  const replay = await service.request(path, input, "move");
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), moved);
  assert.equal((await detail(service, moved.targetTaskId)).assignments.length, 1);
  assert.equal((await service.request(path, { ...input, target: { new: {} } }, "move")).status, 409);
  assert.equal((await service.request(path, { ...input, requestId: "x" }, "move-invalid")).status, 400);
  assert.equal((await service.request(path, { ...input, sessionKeys: [] }, "move-empty")).status, 400);
  const stale = await service.request(path, input, "move-stale");
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).errorCode, "TASK_VERSION_CHANGED");

  const located = await service.request(`/api/assignments/${second.assignmentId}/locate`);
  assert.deepEqual(await located.json(), { taskId: moved.targetTaskId });
  assert.equal((await service.request("/api/assignments/missing/locate")).status, 404);

  const targetEvents = await versions(service, moved.targetTaskId, t);
  const initialTarget = await targetEvents();
  const current = await detail(service, created.taskId);
  const merged = await service.request(`/api/tasks/${created.taskId}/merge`, {
    target: { taskId: moved.targetTaskId, expectedTaskVersion: target.resumeVersion },
    expectedTaskVersion: current.resumeVersion,
  }, "merge");
  assert.equal(merged.status, 200);
  assert.equal((await merged.json()).archived, true);
  assert.notEqual(await targetEvents(initialTarget), initialTarget);
  const archived = await detail(service, created.taskId);
  assert.equal(archived.lifecycle, "archived");
  assert.equal(archived.assignments.length, 0);
  assert.deepEqual((await detail(service, moved.targetTaskId)).assignments.map((item: { assignmentId: string }) => item.assignmentId),
    [first.assignmentId, second.assignmentId]);
  assert.deepEqual(await (await service.request(`/api/assignments/${first.assignmentId}/locate`)).json(),
    { taskId: moved.targetTaskId });
});

test("定点分叉接口可以写入其他任务，恢复型分叉和普通派发不接受目标任务", async t => {
  const config = await fixture(t);
  let branches = 0;
  const service = await launch(t, config, {
    execute: async (_tool, options) => {
      if (options.fork) {
        const branch = `branch-${++branches}`;
        options.fork.onRequest();
        options.fork.onCreated(branch);
        return { text: "分支交付", sessionId: branch };
      }
      return { text: "第一轮", sessionId: "parent", cursor: { cursorId: "after:t1", position: "after" } };
    },
  });
  const created = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "第一轮" }, "create")).json();
  await settled(service, created.taskId, 1);
  const other = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "已有任务" }, "other")).json();
  await settled(service, other.taskId, 1);
  const path = `/api/tasks/${created.taskId}/assignments/fork`;
  const fork = { toolId: "one", instruction: "分叉做另一件事", forkFromAssignmentId: created.assignmentId, cursorId: "after:t1" };

  const toNew = await service.request(path, { ...fork, target: { new: { title: "分叉任务" } } }, "fork-new");
  assert.equal(toNew.status, 201);
  const forked = await toNew.json();
  assert.notEqual(forked.taskId, created.taskId);
  const target = await settled(service, forked.taskId, 1);
  assert.equal(target.title, "分叉任务");
  assert.equal(target.assignments[0].sourceTasks.fork.taskId, created.taskId);
  assert.equal(target.assignments[0].forkDeliveredFromAssignmentId, created.assignmentId);
  assert.equal((await detail(service, created.taskId)).assignments.length, 1);
  const replay = await service.request(path, { ...fork, target: { new: { title: "分叉任务" } } }, "fork-new");
  assert.deepEqual(await replay.json(), forked);
  assert.equal((await detail(service, forked.taskId)).assignments.length, 1);
  assert.equal((await service.request(path, { ...fork, target: { new: {} } }, "fork-new")).status, 409);

  const toExisting = await service.request(path, { ...fork, target: { taskId: other.taskId } }, "fork-existing");
  assert.equal(toExisting.status, 201);
  assert.equal((await toExisting.json()).taskId, other.taskId);
  const joined = await settled(service, other.taskId, 2);
  assert.equal(joined.assignments[1].sourceTasks.fork.taskId, created.taskId);

  const { cursorId: _cursorId, ...recovery } = fork;
  const rejected = await service.request(path, { ...recovery, target: { new: {} } }, "fork-recovery");
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error, "只有定点分叉可以选择目标任务");
  assert.equal((await service.request(`/api/tasks/${created.taskId}/assignments`,
    { toolId: "one", instruction: "普通派发", target: { new: {} } }, "normal-target")).status, 400);
});
