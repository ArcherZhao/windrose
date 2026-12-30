import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "./store.ts";

const actor = "owner";
function running(store: Store) {
  const task = store.createTask("project", "codex", "普通任务");
  store.claim();
  store.setExecutionSession(task.assignmentId, "session", "scope");
  store.setRunning(task.assignmentId);
  return { ...task, enqueue: () => store.enqueue(task.taskId, "codex", "补充原文", null,
    { sessionId: "session", resumeFromAssignmentId: task.assignmentId, scope: "scope" }).assignmentId };
}
const target = (id: string) => `/api/assignments/${id}/append`;

test("补充回执按请求键防重且终态不可修改，拒绝后清除不确定标记", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId, enqueue } = running(store);
  const queuedAssignmentId = enqueue();
  const begin = (id = assignmentId) => store.beginQueuedAppend(actor, "key", target(queuedAssignmentId),
    queuedAssignmentId, taskId, id).receipt;
  assert.deepEqual(begin(), { status: 202, body: { outcome: "pending", taskId, assignmentId, queuedAssignmentId } });
  assert.equal(begin().body.outcome, "pending");
  assert.equal(Object.values(store.receipt(actor, "key")!.body).includes("补充原文"), false);
  assert.throws(() => begin("不同轮次"), { status: 409 });
  assert.throws(() => store.command(actor, "key", "/stop", {}, () => ({ status: 202, body: {} })), { status: 409 });

  assert.equal(store.finishAppend(actor, "key", "rejected").body.outcome, "rejected");
  assert.equal(store.finishAppend(actor, "key", "accepted").body.outcome, "rejected");
  assert.equal(begin().body.outcome, "rejected");
  store.succeed(assignmentId, "纯文本答复");
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  assert.equal(store.taskDetail(taskId).assignments[0].processFeedback, undefined);
});

test("追加结果未知时更新任务版本，只有待核对的原文出现在所属轮次", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId, enqueue } = running(store);
  for (const outcome of ["accepted", "rejected", "unknown"] as const) {
    const id = enqueue();
    store.beginQueuedAppend(actor, outcome, target(id), id, taskId, assignmentId);
    const version = store.taskVersion(taskId);
    store.finishAppend(actor, outcome, outcome);
    const detail = store.taskDetail(taskId);
    if (outcome === "unknown") assert.notEqual(detail.version, version);
    assert.equal(detail.assignments[0].unknownAppendText, outcome === "unknown" ? "补充原文" : undefined);
  }
});

test("重启后仅把未结算的补充改为未知，保留普通命令与已经确认的结果", t => {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-append-recovery-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = join(cwd, "windrose.sqlite");
  const first = new Store(database);
  const { taskId, assignmentId, enqueue } = running(first);
  const accepted = enqueue(), lost = enqueue();
  first.beginQueuedAppend(actor, "accepted", target(accepted), accepted, taskId, assignmentId);
  first.finishAppend(actor, "accepted", "accepted");
  first.beginQueuedAppend(actor, "lost", target(lost), lost, taskId, assignmentId);
  first.command(actor, "other", "/stop", {}, () => ({ status: 202, body: { assignmentId } }));
  first.succeed(assignmentId, "主轮完成");
  first.close();

  const store = new Store(database);
  t.after(() => store.close());
  store.recover();
  assert.equal(store.receipt(actor, "accepted")!.body.outcome, "accepted");
  assert.equal(store.receipt(actor, "other")!.status, 202);
  assert.equal(store.receipt(actor, "lost")!.body.outcome, "unknown");
  assert.equal(store.finishAppend(actor, "lost", "accepted").body.outcome, "unknown");
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, true);
});

test("队列补充只预留同任务同会话的普通消息，重启后未知补充不再调度", t => {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-queued-append-recovery-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = join(cwd, "windrose.sqlite");
  const first = new Store(database);
  const { taskId, assignmentId } = first.createTask("project", "codex", "主轮");
  assert.equal(first.claim()?.assignmentId, assignmentId);
  first.setExecutionSession(assignmentId, "session", "scope");
  first.setRunning(assignmentId);
  const resume = { scope: "scope", sessionId: "session", resumeFromAssignmentId: null };
  const queued = first.enqueue(taskId, "codex", "待追加原文", null, resume).assignmentId;
  const slash = first.enqueue(taskId, "codex", "/compact", null, resume).assignmentId;
  const other = first.createTask("project", "codex", "另一个任务", resume).assignmentId;
  const begin = (id: string, key = "key") => first.beginQueuedAppend(actor, key,
    `/api/assignments/${id}/append`, id, taskId, assignmentId);
  assert.throws(() => begin(other), { status: 409 });
  assert.throws(() => begin(slash), { status: 400 });
  first.cancelQueued(other);
  first.cancelQueued(slash);
  assert.equal(first.claim(), undefined);
  assert.deepEqual(begin(queued), {
    receipt: { status: 202, body: { outcome: "pending", taskId, assignmentId, queuedAssignmentId: queued } },
    instruction: "待追加原文",
  });
  assert.equal(begin(queued).instruction, undefined);
  assert.throws(() => begin(queued, "duplicate"), { status: 409 });
  assert.throws(() => first.cancelQueued(queued), { status: 409 });
  first.succeed(assignmentId, "主轮答复");
  first.close();

  const store = new Store(database);
  t.after(() => store.close());
  store.recover();
  assert.equal(store.receipt(actor, "key")!.body.outcome, "unknown");
  assert.equal(store.finishAppend(actor, "key", "rejected").body.outcome, "unknown");
  assert.equal(store.claim(), undefined);
  assert.equal(store.searchHistory({ query: "", status: "interrupted" }).items.length, 0);
  assert.equal(store.searchHistory({ query: "待追加原文" }).items.length, 0);
  assert.equal(store.toolActivity("codex").activity?.interrupted, 0);
  const detail = store.taskDetail(taskId);
  assert.equal(detail.assignments.some(item => item.assignmentId === queued), false);
  assert.equal(detail.assignments[0].unknownAppendText, "待追加原文");
  assert.equal(store.taskBodies(taskId, [assignmentId]).bodies[0].unknownAppendText, "待追加原文");
  assert.equal(store.taskDetail(taskId, undefined, undefined, { includeBodies: false }).assignments[0].unknownAppendText, undefined);
});

test("审稿只提示有内容的后续工作，空快照可以显式清除", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "普通任务");
  store.succeed(assignmentId, "主轮完成");
  const followup = {
    childKey: "followup", sessionId: "root", parentId: "root", generation: 1,
    title: "父会话后续工作", text: "", state: "idle", cancelSupported: false,
  } as const;
  store.saveProcessFeedback(assignmentId, {
    subagents: [followup, { ...followup, childKey: "real-child", sessionId: "child", text: "子任务回复" }],
  });
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  store.saveProcessFeedback(assignmentId, { subagents: [{ ...followup, text: "后续回复" }] });
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, true);
  store.saveProcessFeedback(assignmentId, undefined);
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  assert.equal(store.taskDetail(taskId).assignments[0].processFeedback, undefined);
});

test("追加记录不会让失败的任务同时出现在需处理和已交付", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const scope = "scope";
  const session = { id: "session", scope };
  const first = store.createTask("project", "codex", "已交付轮");
  store.claim();
  store.succeed(first.assignmentId, "已交付", session);
  const resume = { scope, sessionId: session.id, resumeFromAssignmentId: first.assignmentId };
  const active = store.enqueue(first.taskId, "codex", "运行轮", null, resume);
  store.claim();
  store.setRunning(active.assignmentId);
  const queued = store.enqueue(first.taskId, "codex", "待追加原文", null, resume);
  store.beginQueuedAppend(actor, "key", `/api/assignments/${queued.assignmentId}/append`,
    queued.assignmentId, first.taskId, active.assignmentId);
  store.finishAppend(actor, "key", "accepted");
  store.fail(active.assignmentId, "执行失败", false);

  const { sections } = store.overview({}, ["project"]);
  assert.deepEqual(sections.attention?.items.map(item => item.assignmentId), [active.assignmentId]);
  assert.deepEqual(sections.delivered?.items, []);
});
