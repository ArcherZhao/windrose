import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextHistory } from "../memory/types.ts";
import type { SessionForkPoint } from "../tools/adapter.ts";
import { initializePa } from "./storage/pa.ts";
import { Store, type FreezeContext } from "./store.ts";

const scope = "scope";
const access = () => ({ scope });
const resume = (resumeFromAssignmentId: string) => ({ sessionId: null, resumeFromAssignmentId, scope });

function point(cursorId: string, boundary: SessionForkPoint["boundary"]): SessionForkPoint {
  const position = boundary === "before" ? "before" : "after";
  return { cursorId, position, boundary, canFork: true, anchor: {
    type: boundary === "before" ? "user_message" : "agent_message", position, messageId: cursorId,
  } };
}

function freezeFor(id: string, observe?: (history?: ContextHistory[]) => void): FreezeContext {
  return draft => {
    observe?.(draft.history);
    return { compiledPrompt: draft.prompt, previewDigest: "digest",
      manifest: {
        mode: draft.mode, enabled: true, included: id ? [{ id, title: id, scope: "global", layer: "L1",
          trust: "user_explicit", evidenceRefs: [], tokens: 1, etag: id }] : [],
        warnings: [], filtered: { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [] },
        memoryTokenBudget: 100, memoryTokens: 1, protectedBytes: 0, staticTokens: 0,
      } };
  };
}

const review = {
  toolId: "deepseek", instruction: "独立审稿", evidenceKind: "text_only", diffTruncated: false, changedFiles: [],
  compiled: freezeFor("")({ mode: "review", prompt: "审稿", hasMaterial: false }),
} as const;

/** One task with session A (two turns, reviewed) and session B. */
function twoSessions(store: Store, projectId = "project") {
  const a1 = store.createTask(projectId, "codex", "会话 A 第一轮");
  store.succeed(a1.assignmentId, "A1", { id: "a", scope });
  const reviewed = store.enqueueReview(store.reviewSource(a1.taskId, a1.assignmentId), review);
  store.succeed(reviewed.assignmentId, "审稿意见");
  store.saveVerdict(a1.taskId, reviewed.assignmentId, "revised");
  const a2 = store.enqueue(a1.taskId, "codex", "会话 A 续聊", null, resume(a1.assignmentId));
  store.succeed(a2.assignmentId, "A2", { id: "a", scope });
  const b1 = store.enqueue(a1.taskId, "codex", "会话 B", null);
  store.succeed(b1.assignmentId, "B1", { id: "b", scope });
  const keyA = JSON.stringify(["codex", "a"]);
  const keyB = JSON.stringify(["codex", "b"]);
  return { taskId: a1.taskId, a1: a1.assignmentId, a2: a2.assignmentId, review: reviewed.assignmentId, b1: b1.assignmentId, keyA, keyB };
}

function latestDelivery(store: Store, taskId: string) {
  return store.memoryWriteDatabase().prepare("SELECT assignment_id AS id FROM overview_latest_deliveries WHERE task_id = ?")
    .get(taskId)?.id;
}

test("移动会话到新任务：审稿与判定随行，两边版本和已交付概览更新，续聊只在目标任务受理", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = twoSessions(store);
  const before = { version: store.taskVersion(s.taskId), resume: store.resumeVersion(s.taskId) };
  assert.equal(latestDelivery(store, s.taskId), s.b1);

  const moved = store.moveSessions(s.taskId, [s.keyA], { new: { title: "拆出的任务" } }, before.resume);
  assert.deepEqual(moved.assignmentIds, [s.a1, s.review, s.a2]);
  assert.equal(moved.sourceEmpty, false);
  assert.notEqual(store.taskVersion(s.taskId), before.version);
  assert.notEqual(store.resumeVersion(s.taskId), before.resume);

  const target = store.taskDetail(moved.targetTaskId, access, access);
  assert.equal(target.objective, "会话 A 第一轮");
  assert.equal(target.title, "拆出的任务");
  assert.equal(target.projectId, "project");
  assert.deepEqual(target.assignments.map(item => item.assignmentId), [s.a1, s.review, s.a2]);
  assert.equal(target.assignments[1].review.sourceAssignmentId, s.a1);
  assert.equal(target.assignments[0].verdict.verdict, "revised");
  assert.equal(target.assignments[2].canResume, true);
  assert.deepEqual(store.taskDetail(s.taskId).assignments.map(item => item.assignmentId), [s.b1]);
  assert.equal(latestDelivery(store, s.taskId), s.b1);
  assert.equal(latestDelivery(store, moved.targetTaskId), s.a2);

  assert.throws(() => store.enqueue(s.taskId, "codex", "旧任务续聊", null, resume(s.a2)), /续聊来源必须是本任务/);
  const continued = store.enqueue(moved.targetTaskId, "codex", "新任务续聊", null, resume(s.a2));
  assert.equal(continued.taskId, moved.targetTaskId);
  // Reviews keep their same-task invariant after the move.
  store.saveVerdict(moved.targetTaskId, s.a1, "accepted");

  assert.equal(store.assignmentTaskId(s.a1), moved.targetTaskId);
  assert.equal(store.memoryAssignment(s.a1)?.taskId, moved.targetTaskId);
  assert.equal(store.memoryAssignment(s.a1)?.resultText, "A1");
});

test("同一原生会话移入已有任务后合并为一个会话标签", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = twoSessions(store);
  const other = store.createTask("project", "codex", "外部挂入会话 A", { sessionId: "a", resumeFromAssignmentId: null, scope });
  store.succeed(other.assignmentId, "外部续聊", { id: "a", scope });
  const targetVersion = store.resumeVersion(other.taskId);
  const moved = store.moveSessions(s.taskId, [s.keyA], { taskId: other.taskId, expectedTaskVersion: targetVersion },
    store.resumeVersion(s.taskId));
  assert.equal(moved.targetTaskId, other.taskId);
  assert.notEqual(store.resumeVersion(other.taskId), targetVersion);
  const keys = store.taskDetail(other.taskId).assignments.filter(item => !item.review).map(item => item.conversationKey);
  assert.deepEqual([...new Set(keys)], [s.keyA]);
  // Turns keep their creation order in the destination.
  assert.deepEqual(store.taskDetail(other.taskId).assignments.map(item => item.assignmentId),
    [s.a1, s.review, s.a2, other.assignmentId]);
});

test("进行中、个人助理关联、冻结批次、版本变化、跨项目和已归档目标都拒绝移动", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const s = twoSessions(store);
  const version = () => store.resumeVersion(s.taskId);
  const target = store.createTask("project", "codex", "目标");
  store.succeed(target.assignmentId, "目标交付", { id: "t", scope });
  const toTarget = () => ({ taskId: target.taskId, expectedTaskVersion: store.resumeVersion(target.taskId) });

  const queued = store.enqueue(s.taskId, "codex", "排队续聊", null, resume(s.b1));
  assert.throws(() => store.moveSessions(s.taskId, [s.keyB], toTarget(), version()),
    { status: 409, errorCode: "SESSION_MOVE_REJECTED", message: "会话进行中，结束后再移动" });
  store.cancelQueued(queued.assignmentId);
  const checking = store.enqueue(s.taskId, "codex", "待核对续聊", null, resume(s.b1));
  assert.equal(store.claim()?.assignmentId, checking.assignmentId);
  store.fail(checking.assignmentId, "服务中断", true);
  assert.equal(store.taskDetail(s.taskId).assignments.at(-1)?.state, "needs_check");
  assert.throws(() => store.moveSessions(s.taskId, [s.keyB], toTarget(), version()), { message: "会话进行中，结束后再移动" });
  assert.ok(store.finishCheckedExecution(store.checkedExecutions(checking.assignmentId)[0], "已确认停止"));

  const pendingReview = store.enqueueReview(store.reviewSource(s.taskId, s.a2), review);
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()), { message: "会话进行中，结束后再移动" });
  store.cancelQueued(pendingReview.assignmentId);

  // The handoff stays here and checks its source result in this task when it launches.
  const resultId = store.taskDetail(s.taskId).assignments.find(item => item.assignmentId === s.a2)!.result!.resultId;
  const handoff = store.enqueue(s.taskId, "codex", "交接 A 的答复", resultId);
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()),
    { message: "有未结束的交接引用这些会话的答复，结束后再移动" });
  store.cancelQueued(handoff.assignmentId);

  db.prepare("UPDATE assignments SET pa_action_id = 'action' WHERE id = ?").run(s.a2);
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()),
    { message: "这是个人助理委托的会话，暂不支持移动" });
  db.prepare("UPDATE assignments SET pa_action_id = NULL WHERE id = ?").run(s.a2);
  initializePa(db);
  db.prepare(`INSERT INTO pa_mandates (id, title, scope) VALUES ('m', '委托', 'pa-scope')`).run();
  db.prepare(`INSERT INTO pa_grants (id, scope, recipient, purpose) VALUES ('g', 'pa-scope', 'r', 'p')`).run();
  db.prepare(`INSERT INTO pa_task_links (mandateId, scope, taskId, assignmentId, grantId, resultGrant)
    VALUES ('m', 'pa-scope', ?, ?, 'g', 'g')`).run(s.taskId, s.a1);
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()),
    { message: "这是个人助理委托的会话，暂不支持移动" });
  db.prepare("DELETE FROM pa_task_links").run();

  db.prepare(`INSERT INTO memory_dream_trajectories (task_id, status, batch, updated_at) VALUES (?, 'pending', 'batch', '')`)
    .run(target.taskId);
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()), { errorCode: "TASK_MEMORY_BUSY" });
  db.prepare("DELETE FROM memory_dream_trajectories").run();

  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), store.resumeVersion(target.taskId)),
    { errorCode: "TASK_VERSION_CHANGED" });
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], { taskId: target.taskId, expectedTaskVersion: version() }, version()),
    { errorCode: "TASK_VERSION_CHANGED" });
  const elsewhere = store.createTask("other-project", "codex", "其他项目");
  store.succeed(elsewhere.assignmentId, "交付");
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA],
    { taskId: elsewhere.taskId, expectedTaskVersion: store.resumeVersion(elsewhere.taskId) }, version()), { status: 400 });
  assert.throws(() => store.moveSessions(s.taskId, ["[\"codex\",\"missing\"]"], toTarget(), version()),
    { errorCode: "SESSION_MOVE_STALE" });
  assert.throws(() => store.moveSessions(s.taskId, [`assignment:${s.review}`], toTarget(), version()),
    { errorCode: "SESSION_MOVE_STALE" });
  store.changeTaskLifecycle(target.taskId, "archive");
  assert.throws(() => store.moveSessions(s.taskId, [s.keyA], toTarget(), version()), { errorCode: "TASK_ARCHIVED" });
  assert.equal(store.taskDetail(s.taskId).assignments.length, 8);
});

test("合并任务移走无会话的失败派发，清空并归档来源任务，不撤销个人助理授权", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  initializePa(db);
  const s = twoSessions(store);
  const failed = store.enqueue(s.taskId, "codex", "启动失败", null);
  store.fail(failed.assignmentId, "工具未启动", false, undefined, "starting");
  assert.equal(store.taskDetail(s.taskId).assignments.at(-1)?.conversationKey, null);
  db.prepare(`INSERT INTO pa_grants (id, scope, recipient, purpose) VALUES ('g', 'pa-scope', 'r', 'p')`).run();
  db.prepare(`INSERT INTO pa_sources (scope, source, version, taskId, grantId, requestId) VALUES ('pa-scope', 'task', 'v', ?, 'g', 'r')`)
    .run(s.taskId);
  const target = store.createTask("project", "codex", "目标");
  store.succeed(target.assignmentId, "目标交付", { id: "t", scope });

  const merged = store.moveSessions(s.taskId, "all",
    { taskId: target.taskId, expectedTaskVersion: store.resumeVersion(target.taskId) }, store.resumeVersion(s.taskId));
  assert.equal(merged.archived, true);
  assert.equal(merged.sourceEmpty, true);
  assert.equal(store.task(s.taskId).lifecycle, "archived");
  assert.equal(store.taskDetail(s.taskId).assignments.length, 0);
  assert.equal(latestDelivery(store, s.taskId), undefined);
  assert.equal(store.taskDetail(target.taskId).assignments.length, 6);
  assert.equal(db.prepare("SELECT active FROM pa_grants WHERE id = 'g'").get()?.active, 1);
});

test("单独移动失败派发时，分叉重试须与其失败根一起移动", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const first = store.createTask("project", "codex", "第一轮");
  store.succeed(first.assignmentId, "答复", { id: "parent", scope });
  const failedResume = store.enqueue(first.taskId, "codex", "续聊失败", null, resume(first.assignmentId));
  store.fail(failedResume.assignmentId, "恢复失败", false, undefined, "resuming_session");
  const retry = store.enqueue(first.taskId, "codex", "复制历史并继续", null,
    { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: failedResume.assignmentId, scope });
  store.claim();
  store.claim();
  store.beginFork(failedResume.assignmentId, retry.assignmentId);
  store.recordFork(failedResume.assignmentId, retry.assignmentId, "branch");
  store.succeed(retry.assignmentId, "分支答复", { id: "branch", scope });
  assert.equal(db.prepare("SELECT state FROM assignments WHERE id = ?").get(retry.assignmentId)?.state, "succeeded");
  assert.throws(() => store.moveSessions(first.taskId, [JSON.stringify(["codex", "branch"])], { new: {} },
    store.resumeVersion(first.taskId)), { message: "分叉重试与原失败派发需要一起移动" });
  const moved = store.moveSessions(first.taskId, [JSON.stringify(["codex", "branch"]), JSON.stringify(["codex", "parent"])],
    { new: {} }, store.resumeVersion(first.taskId));
  assert.equal(moved.sourceEmpty, true);
  assert.equal(store.task(moved.targetTaskId).objective, "第一轮");
});

test("定点分叉可以写入新任务或已有任务，记忆截止与同任务分叉一致，恢复型分叉不接受目标", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("project", "codex", "第一轮", undefined, undefined, undefined, undefined, undefined, freezeFor("A"));
  store.claim();
  store.recordPromptAttempt(t1.assignmentId);
  store.succeed(t1.assignmentId, "第一轮答复", { id: "parent", scope }, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("a-end", "after")]);
  const t2 = store.enqueue(t1.taskId, "codex", "第二轮", null, { ...resume(t1.assignmentId), sessionId: "parent" },
    undefined, undefined, undefined, undefined, { freezeContext: freezeFor("B") });
  store.claim();
  store.recordPromptAttempt(t2.assignmentId);
  store.succeed(t2.assignmentId, "第二轮答复", { id: "parent", scope }, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("b-start", "before"), point("b-end", "after")]);
  const existing = store.createTask("project", "codex", "已有任务");
  store.succeed(existing.assignmentId, "已有交付", { id: "other", scope });

  const fork = (cursorId: string, target?: { taskId: string } | { new: { title?: string } }) => {
    let history: ContextHistory[] | undefined;
    const created = store.enqueue(t1.taskId, "codex", `分叉 ${cursorId}`, null,
      { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t2.assignmentId, forkCursorId: cursorId, scope },
      undefined, undefined, undefined, undefined, { freezeContext: freezeFor("", value => history = value), target });
    return { ...created, history };
  };
  for (const cursorId of ["b-start", "b-end"]) {
    const same = fork(cursorId);
    const created = fork(cursorId, { new: { title: "分叉任务" } });
    const joined = fork(cursorId, { taskId: existing.taskId });
    assert.equal(same.taskId, t1.taskId);
    assert.notEqual(created.taskId, t1.taskId);
    assert.equal(joined.taskId, existing.taskId);
    assert.deepEqual(created.history, same.history);
    assert.deepEqual(joined.history, same.history);
    assert.deepEqual(store.assignmentSession(created.assignmentId)?.forkCursorId, cursorId);
    assert.equal(store.task(created.taskId).title, "分叉任务");
    assert.equal(store.task(created.taskId).objective, `分叉 ${cursorId}`);
    const item = store.taskDetail(created.taskId).assignments.find(entry => entry.assignmentId === created.assignmentId)!;
    assert.equal(item.forkDeliveredFromAssignmentId, t2.assignmentId);
    assert.deepEqual(item.sourceTasks, { fork: { taskId: t1.taskId, title: "第一轮" } });
    assert.equal(store.taskDetail(t1.taskId).assignments.find(entry => entry.assignmentId === same.assignmentId)?.sourceTasks,
      undefined);
  }
  assert.deepEqual(fork("b-start").history?.map(item => item.included[0].id), ["A"]);
  assert.deepEqual(fork("b-end").history?.map(item => item.included[0].id), ["A", "B"]);

  const elsewhere = store.createTask("other-project", "codex", "其他项目");
  assert.throws(() => fork("b-end", { taskId: elsewhere.taskId }), { status: 400, message: "只能分叉到同一项目的任务" });
  const archived = store.createTask("project", "codex", "已归档任务");
  store.succeed(archived.assignmentId, "交付");
  store.changeTaskLifecycle(archived.taskId, "archive");
  assert.throws(() => fork("b-end", { taskId: archived.taskId }), { errorCode: "TASK_ARCHIVED" });
  assert.throws(() => store.enqueue(t1.taskId, "codex", "恢复", null,
    { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t2.assignmentId, scope },
    undefined, undefined, undefined, undefined, { target: { new: {} } }), { status: 400, message: "只有定点分叉可以选择目标任务" });
});

test("跨任务定点分叉失败后在目标任务恢复，沿用原分叉位置与记忆截止", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("project", "codex", "第一轮");
  store.claim();
  store.succeed(t1.assignmentId, "第一轮答复", { id: "parent", scope }, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("a-end", "after")]);
  const forked = store.enqueue(t1.taskId, "codex", "分叉到新任务", null,
    { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t1.assignmentId, forkCursorId: "a-end", scope },
    undefined, undefined, undefined, undefined, { target: { new: {} } });
  store.claim();
  store.fail(forked.assignmentId, "分叉前连接失败", false, undefined, "starting");
  const failed = store.taskDetail(forked.taskId, access, access).assignments[0];
  assert.equal(failed.canFork, true);
  const retried = store.enqueue(forked.taskId, "codex", "在目标任务重试", null,
    { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: forked.assignmentId, scope });
  assert.equal(retried.taskId, forked.taskId);
  const session = store.assignmentSession(retried.assignmentId)!;
  assert.equal(session.forkFromAssignmentId, forked.assignmentId);
  assert.equal(session.forkDeliveredFromAssignmentId, t1.assignmentId);
  assert.equal(session.forkCursorId, "a-end");
});

test("分叉父会话移走后，分叉子会话仍可在原任务补查历史游标", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("project", "codex", "第一轮");
  store.claim();
  store.succeed(t1.assignmentId, "第一轮答复", { id: "parent", scope }, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("a-end", "after")]);
  const forked = store.enqueue(t1.taskId, "codex", "同任务分叉", null,
    { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t1.assignmentId, forkCursorId: "a-end", scope });
  store.claim();
  store.beginFork(forked.assignmentId, forked.assignmentId);
  store.recordFork(forked.assignmentId, forked.assignmentId, "branch");
  store.succeed(forked.assignmentId, "分支答复", { id: "branch", scope }, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("f-end", "after")]);
  const moved = store.moveSessions(t1.taskId, [JSON.stringify(["codex", "parent"])], { new: {} }, store.resumeVersion(t1.taskId));
  const child = store.taskDetail(t1.taskId, access, access).assignments[0];
  assert.equal(child.assignmentId, forked.assignmentId);
  assert.equal(child.sourceTasks?.fork?.taskId, moved.targetTaskId);
  assert.equal(store.assignmentTaskId(forked.assignmentId), t1.taskId);
  store.revokeSessionCursor(t1.taskId, "codex", "branch", { scope }, "f-end");
  assert.deepEqual(store.taskDetail(t1.taskId, access, access).assignments[0].forkPoints?.map(item => item.canFork), [false]);
  store.reconcileForkHistory(t1.taskId, "codex", "branch", { scope }, [], true);
  assert.deepEqual(store.taskDetail(t1.taskId, access, access).assignments[0].forkPoints, []);
});

test("移走被交接的会话后，交接派发按引用种类报告来源任务", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const s = twoSessions(store);
  const resultId = store.taskDetail(s.taskId).assignments.find(item => item.assignmentId === s.a2)!.result!.resultId;
  const handoff = store.enqueue(s.taskId, "codex", "交接 A 的答复", resultId);
  store.claim();
  store.succeed(handoff.assignmentId, "交接答复", { id: "c", scope });
  const moved = store.moveSessions(s.taskId, [s.keyA], { new: { title: "A 的新家" } }, store.resumeVersion(s.taskId));
  const item = store.taskDetail(s.taskId).assignments.find(entry => entry.assignmentId === handoff.assignmentId)!;
  assert.deepEqual(item.sourceTasks, { handoff: { taskId: moved.targetTaskId, title: "A 的新家" } });
  assert.equal(store.taskDetail(s.taskId).assignments.find(entry => entry.assignmentId === s.b1)!.sourceTasks, undefined);
});
