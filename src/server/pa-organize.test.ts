import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { createApp } from "./main.ts";
import { OrganizeOutputError } from "../pa/organize.ts";
import { PaOrganizer } from "./pa-organize.ts";
import { Store } from "./store.ts";

const scope = "scope";
type Material = { tasks: { id: string; title?: string; mergeable: boolean;
  sessions: { id: string; tool: string; firstInstruction: string; forkFrom?: string }[] }[] };

/** Task A holds sessions "A 会话一" and "A 会话二"; task B one session. */
function seed(store: Store) {
  const a1 = store.createTask("project", "codex", "A 会话一");
  store.succeed(a1.assignmentId, "A1 答复", { id: "a1", scope });
  const a2 = store.enqueue(a1.taskId, "codex", "A 会话二", null);
  store.succeed(a2.assignmentId, "A2 答复", { id: "a2", scope });
  const b1 = store.createTask("project", "codex", "B 会话");
  store.succeed(b1.assignmentId, "B1 答复", { id: "b1", scope });
  return { a: a1.taskId, b: b1.taskId, a2: a2.assignmentId, keyA2: JSON.stringify(["codex", "a2"]) };
}

type Options = { projectIds?: string[]; ready?: boolean; idle?: () => boolean; now?: () => number; onError?: (error: unknown) => void };
function organizer(store: Store, respond: (material: Material, signal: AbortSignal) => unknown, options: Options = {}) {
  const requests: Material[] = [];
  const instance = new PaOrganizer({
    db: store.memoryWriteDatabase(),
    config: readPaConfig({ enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "local",
      organize: { enabled: true, projectIds: options.projectIds ?? ["project"] } }),
    ready: () => options.ready ?? true, isIdle: options.idle ?? (() => true), now: options.now,
    candidates: (projectId, since) => store.organizeCandidates(projectId, since),
    taskState: taskId => {
      try {
        const task = store.task(taskId);
        return { version: store.resumeVersion(taskId), title: task.title, objective: task.objective, active: task.lifecycle === "active" };
      } catch { return undefined; }
    },
    // Confirmation runs main.ts's move command; it is covered by the HTTP test below.
    move: () => { throw new Error("确认在接口测试中覆盖"); },
    request: async (material, signal) => {
      requests.push(material as Material);
      return respond(material as Material, signal);
    },
    onError: options.onError ?? (error => { throw error; }),
  });
  return { instance, requests };
}

const refs = (material: Material, instruction: string) => {
  for (const task of material.tasks) {
    const session = task.sessions.find(item => item.firstInstruction === instruction);
    if (session) return { taskId: task.id, sessionKey: session.id };
  }
  throw new Error(`材料中没有 ${instruction}`);
};
const taskRef = (material: Material, instruction: string) => refs(material, instruction).taskId;
const moveA2ToB = (material: Material) => ({ suggestions: [{ kind: "move", sessions: [refs(material, "A 会话二")],
  target: { taskId: taskRef(material, "B 会话") }, reason: "A 会话二与 B 在做同一件事" }] });

test("未列入的项目和未就绪的 PA 不发请求；没有变化时不再请求", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  seed(store);
  const unlisted = organizer(store, moveA2ToB, { projectIds: ["other"] });
  await assert.rejects(unlisted.instance.runNow("project"), { errorCode: "PA_ORGANIZE_DISABLED" });
  unlisted.instance.wake();
  const notReady = organizer(store, moveA2ToB, { ready: false });
  assert.deepEqual(notReady.instance.projectIds(), []);
  await assert.rejects(notReady.instance.runNow("project"), { errorCode: "PA_NOT_READY" });
  notReady.instance.wake();
  await delay(10);
  assert.equal(unlisted.requests.length + notReady.requests.length, 0);

  const { instance, requests } = organizer(store, moveA2ToB);
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 1 });
  assert.equal(requests.length, 1);
  assert.deepEqual(await instance.runNow("project"), { status: "unchanged", created: 0 });
  instance.wake();
  await delay(10);
  assert.equal(requests.length, 1);
});

test("越界输出被丢弃，只保留引用本批材料且满足前提的建议", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = seed(store);
  const { instance } = organizer(store, material => {
    const a2 = refs(material, "A 会话二");
    const b = taskRef(material, "B 会话");
    const a = taskRef(material, "A 会话一");
    const valid = { kind: "move", sessions: [a2], target: { taskId: b }, reason: "合理" };
    return { suggestions: [
      { ...valid, target: { taskId: "T99" } },
      { ...valid, reason: "长".repeat(201) },
      valid,
      { kind: "merge", fromTaskId: a, toTaskId: b, reason: "第四条超出上限" },
    ] };
  });
  await instance.runNow("project");
  const [proposal, ...rest] = instance.list({ projectId: "project" });
  assert.equal(rest.length, 0);
  assert.equal(proposal.kind, "move");
  assert.equal(proposal.status, "pending");
  assert.deepEqual(proposal.source, { taskId: s.a, title: "A 会话一" });
  assert.deepEqual(proposal.target, { taskId: s.b, title: "B 会话" });
  assert.deepEqual(instance.list({ taskId: s.b }).map(item => item.id), [proposal.id]);
  assert.deepEqual(instance.list().map(item => item.id), [proposal.id]);

  const extraKeys = organizer(store, material => ({ suggestions: [{ ...moveA2ToB(material).suggestions[0], extra: true },
    { ...moveA2ToB(material).suggestions[0], sessions: [{ taskId: taskRef(material, "B 会话"), sessionKey: refs(material, "A 会话二").sessionKey }] },
    { kind: "move", sessions: [refs(material, "A 会话二"), refs(material, "A 会话一")], target: { new: {} }, reason: "整任务改名" }] }));
  store.memoryWriteDatabase().prepare("DELETE FROM pa_organize_scans").run();
  assert.deepEqual(await extraKeys.instance.runNow("project"), { status: "done", created: 0 });
});

test("带 PA 关联或进行中的会话不进入材料；过期建议不能确认，被拒绝的建议不再出现", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = seed(store);
  const db = store.memoryWriteDatabase();
  const pa = store.createTask("project", "codex", "PA 委托的会话");
  store.succeed(pa.assignmentId, "PA 答复", { id: "pa", scope });
  db.prepare("UPDATE assignments SET pa_action_id = 'action' WHERE id = ?").run(pa.assignmentId);
  store.enqueue(s.b, "codex", "B 进行中", null);

  const { instance, requests } = organizer(store, moveA2ToB);
  await instance.runNow("project");
  const sent = JSON.stringify(requests[0]);
  assert.doesNotMatch(sent, /PA 委托的会话|B 进行中|"a2"|codex","a/);
  assert.equal(requests[0].tasks.length, 2);
  assert.equal(requests[0].tasks.find(task => task.sessions[0]?.firstInstruction === "B 会话")?.mergeable, false);
  const [proposal] = instance.list({ projectId: "project" });

  // Another turn in task A makes the recorded versions stale.
  const extra = store.enqueue(s.a, "codex", "A 会话三", null);
  store.succeed(extra.assignmentId, "A3", { id: "a3", scope });
  assert.equal(instance.list({ projectId: "project" })[0].status, "expired");
  assert.throws(() => instance.decide(proposal.id, "confirm", proposal.version), { errorCode: "PA_ORGANIZE_STALE" });
  assert.deepEqual(instance.decide(proposal.id, "reject"), { id: proposal.id, status: "rejected" });
  assert.deepEqual(instance.list({ projectId: "project" }), []);

  // The rescan proposes the same move again; a rejected suggestion is never written back.
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 0 });
  assert.equal(requests.length, 2);
  assert.deepEqual(instance.list({ projectId: "project" }), []);
  assert.equal(db.prepare("SELECT status FROM pa_organize_proposals WHERE id = ?").get(proposal.id)?.status, "rejected");
});

test("拒绝的新任务建议换了标题也不再出现；拒绝合并 X→Y 也挡住 Y→X；等待模型期间变化的任务不保存建议", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = seed(store);
  const db = store.memoryWriteDatabase();
  let title = "拆出 A 会话二";
  let merge: "ab" | "ba" = "ab";
  const { instance } = organizer(store, material => {
    const a = taskRef(material, "A 会话一");
    const b = taskRef(material, "B 会话");
    return { suggestions: [
      { kind: "move", sessions: [refs(material, "A 会话二")], target: { new: { title } }, reason: "另一件事" },
      { kind: "merge", fromTaskId: merge === "ab" ? a : b, toTaskId: merge === "ab" ? b : a, reason: "同一件事" },
    ] };
  });
  await instance.runNow("project");
  for (const proposal of instance.list({ projectId: "project" })) instance.decide(proposal.id, "reject");
  title = "换个标题";
  merge = "ba";
  db.prepare("DELETE FROM pa_organize_scans").run();
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 0 });
  assert.deepEqual(instance.list({ projectId: "project" }), []);

  // Task B changes while the model answers: the suggestion would be born expired.
  const racing = organizer(store, material => {
    const turn = store.enqueue(s.b, "codex", "B 新一轮", null);
    store.succeed(turn.assignmentId, "B2", { id: "b2", scope });
    return moveA2ToB(material);
  });
  db.prepare("DELETE FROM pa_organize_scans").run();
  assert.deepEqual(await racing.instance.runNow("project"), { status: "done", created: 0 });
  assert.deepEqual(racing.instance.list({ projectId: "project" }), []);
});

test("合并 X→Y 尚待处理时，重新扫描得到的 Y→X 不另存一条", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = seed(store);
  const db = store.memoryWriteDatabase();
  let reverse = false;
  const { instance } = organizer(store, material => {
    const a = taskRef(material, "A 会话一");
    const b = taskRef(material, "B 会话");
    return { suggestions: [{ kind: "merge", fromTaskId: reverse ? b : a, toTaskId: reverse ? a : b, reason: "同一件事" }] };
  });
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 1 });
  reverse = true;
  db.prepare("DELETE FROM pa_organize_scans").run();
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 0 });
  const proposals = instance.list({ projectId: "project" });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].kind, "merge");
  assert.deepEqual(proposals[0].kind === "merge" && [proposals[0].source.taskId, proposals[0].target.taskId], [s.a, s.b]);
});

test("自动扫描：只在空闲且到间隔时运行；传输失败按指数退避且不超过间隔；输出无效等到变化或间隔", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = seed(store);
  let clock = Date.parse("2026-12-01T00:00:00.000Z");
  let idle = false;
  let mode: "ok" | "transport" | "output" = "ok";
  const errors: unknown[] = [];
  const { instance, requests } = organizer(store, material => {
    if (mode === "transport") throw new Error("连接失败");
    if (mode === "output") throw new OrganizeOutputError("PA 整理未返回有效 JSON");
    return moveA2ToB(material);
  }, { idle: () => idle, now: () => clock, onError: error => errors.push(error) });
  const tick = async (minutes: number) => {
    clock += minutes * 60_000;
    instance.wake();
    await delay(5);
  };
  const touch = (name: string) => {
    const turn = store.enqueue(s.b, "codex", name, null);
    store.succeed(turn.assignmentId, name, { id: name, scope });
  };

  await tick(0);
  assert.equal(requests.length, 0);
  idle = true;
  await tick(0);
  assert.equal(requests.length, 1);
  touch("b-2");
  await tick(29);
  assert.equal(requests.length, 1);
  mode = "transport";
  await tick(1);
  assert.equal(requests.length, 2);
  await tick(4);
  assert.equal(requests.length, 2);
  await tick(1);
  assert.equal(requests.length, 3);
  await tick(9);
  assert.equal(requests.length, 3);
  await tick(1);
  assert.equal(requests.length, 4);
  await tick(19);
  assert.equal(requests.length, 4);
  await tick(1);
  assert.equal(requests.length, 5);
  // Capped at the 30-minute interval.
  await tick(29);
  assert.equal(requests.length, 5);
  await tick(1);
  assert.equal(requests.length, 6);
  assert.equal(errors.length, 5);

  mode = "output";
  await tick(30);
  assert.equal(requests.length, 7);
  await tick(30);
  assert.equal(requests.length, 7, "材料未变时不再请求");
  touch("b-3");
  await tick(29);
  assert.equal(requests.length, 7);
  await tick(1);
  assert.equal(requests.length, 8);
});

test("关闭时中止进行中的扫描；手动整理等待自动扫描结束后再判断", async t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  seed(store);
  const release = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const { instance, requests } = organizer(store, async (material, signal) => {
    await Promise.race([release.promise, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]);
    return moveA2ToB(material);
  }, { onError: error => errors.push(error) });
  instance.wake();
  const manual = instance.runNow("project");
  await delay(5);
  assert.equal(requests.length, 1);
  release.resolve();
  assert.deepEqual(await manual, { status: "unchanged", created: 0 });
  assert.equal(requests.length, 1);
  assert.equal(instance.list({ projectId: "project" }).length, 1);

  const closing = new Store(":memory:");
  t.after(() => closing.close());
  seed(closing);
  const pending = organizer(closing, (_material, signal) => new Promise((_, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason))), { onError: error => errors.push(error) });
  pending.instance.wake();
  await delay(5);
  assert.equal(pending.requests.length, 1);
  await pending.instance.close();
  assert.deepEqual(pending.instance.list({ projectId: "project" }), []);
  assert.equal(closing.memoryWriteDatabase().prepare("SELECT count(*) AS count FROM pa_organize_scans").get()?.count, 0);
  assert.deepEqual(errors, []);
});

test("唤醒时读取状态出错交给 onError", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const errors: unknown[] = [];
  const { instance } = organizer(store, () => ({ suggestions: [] }),
    { idle: () => { throw new Error("读取失败"); }, onError: error => errors.push(error) });
  instance.wake();
  assert.equal(errors.length, 1);
});

async function service(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-pa-organize-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = "WINDROSE_PA_ORGANIZE_TEST_KEY";
  process.env[key] = "test";
  t.after(() => { delete process.env[key]; });
  const materials: Material[] = [];
  const responder = { respond: moveA2ToB as (material: Material) => unknown };
  const app = createApp({
    port: 0, timeoutMs: 2000, databasePath: join(directory, "service.sqlite"),
    projects: [{ id: "test", name: "Test", cwd: directory }, { id: "unlisted", name: "Unlisted", cwd: directory }],
    tools: [{ id: "one", name: "one", command: process.execPath, args: [], acpVersion: 1 }], memory: { enabled: false },
    personalAgent: { enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "local", apiKeyEnv: key,
      organize: { enabled: true, projectIds: ["test"] } },
  }, {
    execute: async (_tool, options) => ({ text: "交付", sessionId: options.prompt }),
    paOrganizeRequest: async material => {
      materials.push(material as Material);
      return responder.respond(material as Material);
    },
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const post = (path: string, input: object, key?: string) => fetch(host + path, { method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(input) });
  return { host, post, materials, responder };
}

test("整理接口：仅本机、按项目运行；确认与手动移动结果一致、重放同一回执；合并建议归档来源", async t => {
  const { host, post, materials, responder } = await service(t);
  const settledTask = async (taskId: string, count: number) => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const detail = await (await fetch(`${host}/api/tasks/${taskId}`)).json();
      if (detail.assignments.length === count && detail.assignments.every((item: { state: string }) => item.state === "succeeded")) return detail;
      await delay(25);
    }
    assert.fail("派发未结束");
  };
  const a = await (await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "A 会话一" }, "a")).json();
  await settledTask(a.taskId, 1);
  await post(`/api/tasks/${a.taskId}/assignments`, { toolId: "one", instruction: "A 会话二", sourceResultId: null }, "a2");
  await settledTask(a.taskId, 2);
  const b = await (await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "B 会话" }, "b")).json();
  await settledTask(b.taskId, 1);

  const bootstrap = await (await fetch(`${host}/api/bootstrap`)).json();
  assert.deepEqual(bootstrap.personalAgent.organizeProjectIds, ["test"]);
  assert.equal((await post("/api/pa/organize/run", { projectId: "unlisted" })).status, 403);
  assert.equal(materials.length, 0);
  const run = await (await post("/api/pa/organize/run", { projectId: "test" })).json();
  assert.equal(run.status, "done");
  assert.equal(run.proposals.length, 1);
  const forTask = await (await fetch(`${host}/api/pa/organize/proposals?taskId=${a.taskId}`)).json();
  assert.equal(forTask.proposals[0].id, run.proposals[0].id);
  const paEventsBefore = await (await fetch(`${host}/api/pa/events`)).json();
  assert.deepEqual(paEventsBefore.organizeProposals.map((item: { id: string }) => item.id), [run.proposals[0].id]);
  assert.equal((await fetch(`${host}/api/pa/organize/proposals?taskId=${a.taskId}`,
    { headers: { origin: "https://elsewhere.example" } })).status, 403);

  const missingVersion = await post(`/api/pa/organize/proposals/${run.proposals[0].id}/decide`, { decision: "confirm" });
  assert.equal(missingVersion.status, 400);
  const decide = await post(`/api/pa/organize/proposals/${run.proposals[0].id}/decide`,
    { decision: "confirm", expectedVersion: run.proposals[0].version });
  assert.equal(decide.status, 200);
  const { receipt } = await decide.json();
  assert.equal(receipt.targetTaskId, b.taskId);
  const paEventsAfter = await (await fetch(`${host}/api/pa/events`)).json();
  assert.deepEqual(paEventsAfter.organizeProposals, []);
  const target = await (await fetch(`${host}/api/tasks/${b.taskId}`)).json();
  assert.deepEqual(target.assignments.map((item: { instruction: string }) => item.instruction).sort(), ["A 会话二", "B 会话"]);
  const replay = await post(`/api/pa/organize/proposals/${run.proposals[0].id}/decide`,
    { decision: "confirm", expectedVersion: run.proposals[0].version });
  assert.deepEqual((await replay.json()).receipt, receipt);
  const commandReceipt = await (await fetch(`${host}/api/commands/${encodeURIComponent(`pa-organize:${run.proposals[0].id}`)}`)).json();
  assert.deepEqual(commandReceipt, receipt);

  // The same move done by hand gives the same result.
  const c = await (await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "C 会话一" }, "c")).json();
  await settledTask(c.taskId, 1);
  await post(`/api/tasks/${c.taskId}/assignments`, { toolId: "one", instruction: "C 会话二", sourceResultId: null }, "c2");
  const source = await settledTask(c.taskId, 2);
  const d = await (await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "D 会话" }, "d")).json();
  const destination = await settledTask(d.taskId, 1);
  const manual = await (await post(`/api/tasks/${c.taskId}/sessions/move`, { sessionKeys: [source.assignments[1].conversationKey],
    target: { taskId: d.taskId, expectedTaskVersion: destination.resumeVersion }, expectedTaskVersion: source.resumeVersion }, "manual")).json();
  const shape = async (receiptBody: Record<string, unknown>, from: string, to: string) => ({
    receipt: { ...receiptBody, taskId: receiptBody.taskId === from, targetTaskId: receiptBody.targetTaskId === to,
      assignmentIds: (receiptBody.assignmentIds as string[]).length },
    source: (await (await fetch(`${host}/api/tasks/${from}`)).json()).assignments.length,
    target: (await (await fetch(`${host}/api/tasks/${to}`)).json()).assignments.length,
  });
  assert.deepEqual(await shape(receipt, a.taskId, b.taskId), await shape(manual, c.taskId, d.taskId));

  responder.respond = material => ({ suggestions: [{ kind: "merge", fromTaskId: taskRef(material, "C 会话一"),
    toTaskId: taskRef(material, "D 会话"), reason: "同一件事" }] });
  const merge = await (await post("/api/pa/organize/run", { projectId: "test" })).json();
  assert.equal(merge.proposals[0].kind, "merge");

  // Task C gets a new session and a rescan updates the same proposal ID with new versions:
  // confirming with the old version must fail with 409 and leave C active.
  await post(`/api/tasks/${c.taskId}/assignments`, { toolId: "one", instruction: "C 新增会话", sourceResultId: null }, "c3");
  await settledTask(c.taskId, 2);
  const rescanned = await (await post("/api/pa/organize/run", { projectId: "test" })).json();
  assert.equal(rescanned.proposals[0].id, merge.proposals[0].id);
  assert.notEqual(rescanned.proposals[0].version, merge.proposals[0].version);
  const staleConfirm = await post(`/api/pa/organize/proposals/${merge.proposals[0].id}/decide`,
    { decision: "confirm", expectedVersion: merge.proposals[0].version });
  assert.equal(staleConfirm.status, 409);
  assert.equal((await staleConfirm.json()).errorCode, "PA_ORGANIZE_STALE");
  assert.equal((await (await fetch(`${host}/api/tasks/${c.taskId}`)).json()).lifecycle, "active");

  const merged = await (await post(`/api/pa/organize/proposals/${rescanned.proposals[0].id}/decide`,
    { decision: "confirm", expectedVersion: rescanned.proposals[0].version })).json();
  assert.equal(merged.receipt.archived, true);
  assert.equal((await (await fetch(`${host}/api/tasks/${c.taskId}`)).json()).lifecycle, "archived");
  const staleReplay = await post(`/api/pa/organize/proposals/${merge.proposals[0].id}/decide`,
    { decision: "confirm", expectedVersion: merge.proposals[0].version });
  assert.equal(staleReplay.status, 409);
});
