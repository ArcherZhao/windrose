import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { createApp } from "./main.ts";
import { PaOrganizer, type OrganizeMove } from "./pa-organize.ts";
import { writeTransaction } from "./storage/sqlite.ts";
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

function moveVia(store: Store) {
  return (move: OrganizeMove, settle: () => void) => {
    const { requestId, sourceTaskId, merge, sessionKeys, target, expectedTaskVersion } = move;
    const route = `/api/tasks/${sourceTaskId}/${merge ? "merge" : "sessions/move"}`;
    return store.command("owner", requestId, route, { ...(sessionKeys ? { sessionKeys } : {}), target, expectedTaskVersion }, () => {
      const body = store.moveSessions(sourceTaskId, sessionKeys ?? "all", target, expectedTaskVersion);
      settle();
      return { status: 200, body };
    }).body;
  };
}

function organizer(store: Store, respond: (material: Material) => unknown, options: { projectIds?: string[]; ready?: boolean } = {}) {
  const requests: Material[] = [];
  const instance = new PaOrganizer({
    db: store.memoryWriteDatabase(),
    config: readPaConfig({ enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "local",
      organize: { enabled: true, projectIds: options.projectIds ?? ["project"] } }),
    ready: () => options.ready ?? true, isIdle: () => true,
    candidates: (projectId, since) => store.organizeCandidates(projectId, since),
    taskState: taskId => {
      try {
        const task = store.task(taskId);
        return { version: store.resumeVersion(taskId), title: task.title, objective: task.objective, active: task.lifecycle === "active" };
      } catch { return undefined; }
    },
    move: moveVia(store),
    request: async material => {
      requests.push(material as Material);
      return respond(material as Material);
    },
    onError: error => { throw error; },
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
  assert.throws(() => instance.decide(proposal.id, "confirm"), { errorCode: "PA_ORGANIZE_STALE" });
  assert.deepEqual(instance.decide(proposal.id, "reject"), { id: proposal.id, status: "rejected" });
  assert.deepEqual(instance.list({ projectId: "project" }), []);

  // The rescan proposes the same move again; a rejected suggestion is never written back.
  assert.deepEqual(await instance.runNow("project"), { status: "done", created: 0 });
  assert.equal(requests.length, 2);
  assert.deepEqual(instance.list({ projectId: "project" }), []);
  assert.equal(db.prepare("SELECT status FROM pa_organize_proposals WHERE id = ?").get(proposal.id)?.status, "rejected");
});

test("确认建议与手动移动结果一致，重放同一回执", async t => {
  const manualStore = new Store(":memory:");
  const store = new Store(":memory:");
  t.after(() => { manualStore.close(); store.close(); });
  const manual = seed(manualStore);
  const manualReceipt = manualStore.moveSessions(manual.a, [manual.keyA2],
    { taskId: manual.b, expectedTaskVersion: manualStore.resumeVersion(manual.b) }, manualStore.resumeVersion(manual.a));

  const s = seed(store);
  const { instance } = organizer(store, moveA2ToB);
  await instance.runNow("project");
  const [proposal] = instance.list({ projectId: "project" });
  const confirmed = instance.decide(proposal.id, "confirm");
  const shape = (target: Store, ids: { a: string; b: string }, receipt: Record<string, unknown>) => ({
    source: target.taskDetail(ids.a).assignments.map(item => item.instruction),
    target: target.taskDetail(ids.b).assignments.map(item => item.instruction),
    receipt: { ...receipt, taskId: receipt.taskId === ids.a, targetTaskId: receipt.targetTaskId === ids.b,
      assignmentIds: (receipt.assignmentIds as string[]).length },
  });
  assert.deepEqual(shape(store, s, confirmed.receipt), shape(manualStore, manual, manualReceipt));
  assert.deepEqual(instance.decide(proposal.id, "confirm"), confirmed);
  assert.deepEqual(instance.list({ projectId: "project" }), []);
  const receipt = store.receipt("owner", `pa-organize:${proposal.id}`);
  assert.deepEqual(receipt?.body, confirmed.receipt);
  assert.throws(() => instance.decide(proposal.id, "reject"), { errorCode: "PA_ORGANIZE_DECIDED" });

  // A merge suggestion archives the source like the merge command.
  writeTransaction(store.memoryWriteDatabase(), () => store.memoryWriteDatabase().prepare("DELETE FROM pa_organize_scans").run());
  const merge = organizer(store, material => ({ suggestions: [{ kind: "merge",
    fromTaskId: taskRef(material, "A 会话一"), toTaskId: taskRef(material, "B 会话"), reason: "同一件事" }] }));
  await merge.instance.runNow("project");
  const [mergeProposal] = merge.instance.list({ projectId: "project" });
  assert.equal(mergeProposal.kind, "merge");
  assert.equal(merge.instance.decide(mergeProposal.id, "confirm").receipt.archived, true);
  assert.equal(store.task(s.a).lifecycle, "archived");
});

async function service(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-pa-organize-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = "WINDROSE_PA_ORGANIZE_TEST_KEY";
  process.env[key] = "test";
  t.after(() => { delete process.env[key]; });
  const materials: Material[] = [];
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
      return moveA2ToB(material as Material);
    },
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const post = (path: string, input: object, key?: string) => fetch(host + path, { method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(input) });
  return { host, post, materials };
}

test("整理接口：仅本机、按项目运行、确认后两边更新", async t => {
  const { host, post, materials } = await service(t);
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
  assert.equal((await fetch(`${host}/api/pa/organize/proposals?taskId=${a.taskId}`,
    { headers: { origin: "https://elsewhere.example" } })).status, 403);

  const decide = await post(`/api/pa/organize/proposals/${run.proposals[0].id}/decide`, { decision: "confirm" });
  assert.equal(decide.status, 200);
  const { receipt } = await decide.json();
  assert.equal(receipt.targetTaskId, b.taskId);
  const target = await (await fetch(`${host}/api/tasks/${b.taskId}`)).json();
  assert.deepEqual(target.assignments.map((item: { instruction: string }) => item.instruction).sort(), ["A 会话二", "B 会话"]);
  const replay = await post(`/api/pa/organize/proposals/${run.proposals[0].id}/decide`, { decision: "confirm" });
  assert.deepEqual((await replay.json()).receipt, receipt);
});
