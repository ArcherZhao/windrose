import assert from "node:assert/strict";
import { test } from "node:test";
import { createFeedbackOperations, feedbackOperation } from "./dispatch-feedback-operations.js";
import { pendingTaskActions, reconcileDispatchFeedback } from "./dispatch-feedback-state.js";

const taskId = "task";
const assignmentId = "a";
const makeFeedback = () => {
  const now = Date.now();
  const expiresAt = new Date(now + 60_000).toISOString();
  return {
    taskId, assignmentId, revision: 1, serverTime: new Date(now).toISOString(), receivedAt: performance.now(),
    approvals: [{ requestId: "approval", expiresAt, childKey: "child" }],
    approvalPending: { count: 1, expiresAt, locator: "locator" },
    elicitations: [{ requestId: "question", expiresAt, childKey: "child" }],
    subagents: [{ childKey: "child", generation: 3, state: "requires_action" }], canSteer: true,
  };
};

const fixture = () => {
  const feedback = makeFeedback();
  const snapshot = new Map([[assignmentId, feedback]]);
  const store = createFeedbackOperations(() => snapshot);
  const scope = { taskId, active: true, approvalAllowed: true, assignments: [{ assignmentId, state: "running" }] };
  store.setScope("workstation", scope);
  return { feedback, snapshot, store, scope };
};

test("切换正文时审批原决定和回复表单保留，原尝试受控结算", () => {
  const { store, feedback } = fixture();
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  const approvalKey = store.operationKey(approval);
  const attempt = { key: "idempotency", body: { decision: "allow" } };
  store.updateOperation(approvalKey, approval, () => ({ attempt, phase: "sending" }));
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const questionKey = store.operationKey(question);
  store.updateOperation(questionKey, question, () => ({ values: { name: "draft" }, phase: "ready" }));
  store.updateOperation(approvalKey, approval, prior => ({ ...prior, phase: "unknown" }), attempt);
  assert.equal(store.getOperations().get(approvalKey).attempt, attempt);
  assert.equal(store.getOperations().get(approvalKey).phase, "unknown");
  assert.deepEqual(store.getOperations().get(questionKey).values, { name: "draft" });
  assert.equal(store.updateOperation(approvalKey, approval, () => null, { key: "other" }), false);
});

test("断流禁用提交，权限改变清审批，代次变化清表单且禁止旧回执恢复", () => {
  const { store, feedback, snapshot, scope } = fixture();
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  const approvalKey = store.operationKey(approval);
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const questionKey = store.operationKey(question);
  const attempt = { key: "original", body: { action: "accept", content: { user: "输入" } } };
  store.updateOperation(questionKey, question, () => ({ attempt, phase: "unknown" }));
  store.updateOperation(approvalKey, approval, () => ({ attempt, phase: "unknown" }));
  store.setScope("workstation", { ...scope, active: false });
  assert.equal(store.operationAllowed(question), false);
  assert.equal(store.getOperations().size, 2);
  store.setScope("workstation", { ...scope, approvalAllowed: false });
  assert.equal(store.operationAllowed(approval), false);
  assert.equal(store.operationAllowed(question), true);
  assert.equal(store.getOperations().has(approvalKey), false);
  assert.equal(store.updateOperation(approvalKey, approval, () => ({ phase: "accepted" }), attempt), false);
  snapshot.set(assignmentId, { ...feedback, subagents: [{ ...feedback.subagents[0], generation: 4 }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.operationAllowed(question), false);
  assert.equal(store.updateOperation(questionKey, question, () => ({ phase: "accepted" }), attempt), false);
});

test("更换工作机后严格隔离旧操作，迟到的结果不能污染当前任务", () => {
  const { store, feedback, scope } = fixture();
  const steer = feedbackOperation(feedback, "steer");
  const key = store.operationKey(steer);
  store.updateOperation(key, steer, () => ({ text: "纠偏", attempt: "original", phase: "sending" }));
  store.setScope("new workstation", scope);
  assert.equal(store.getOperations().size, 0);
  assert.equal(store.updateOperation(key, steer, () => ({ phase: "unknown" }), "original"), false);
});

test("完整审批去重并逐请求计数，本机仅摘要，失去可操作性列为待核对", () => {
  const { store, feedback, snapshot, scope } = fixture();
  feedback.approvals.push(feedback.approvals[0]);
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  store.updateOperation(store.operationKey(approval), approval, () => ({ phase: "unknown" }));
  const direct = pendingTaskActions(snapshot, taskId, scope.assignments, store.getOperations());
  assert.deepEqual(direct.map(item => [item.kind, item.requestId, item.count]), [
    ["needs_check", "approval", 1], ["elicitation", "question", 1],
  ]);
  const local = pendingTaskActions(snapshot, taskId, scope.assignments, new Map(), { summaryOnly: true });
  assert.equal(local[0].kind, "approval");
  assert.equal(local[0].requestId, undefined);
  assert.equal(local[0].locator, "locator");
  feedback.stale = true;
  assert.ok(pendingTaskActions(snapshot, taskId, scope.assignments).every(item => item.kind === "needs_check"));
});

test("未挂载的提问过期后清理输入及冻结请求体，迟到响应无法重新写入", t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, feedback } = fixture();
  feedback.elicitations[0].expiresAt = new Date(Date.parse(feedback.serverTime) + 25).toISOString();
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const key = store.operationKey(question);
  const attempt = { key: "old", body: { action: "accept", content: { secret: "answer" } } };
  store.updateOperation(key, question, () => ({ phase: "sending", attempt }));
  now += 60;
  t.mock.timers.tick(60);
  assert.equal(store.getOperations().has(key), false);
  assert.equal(store.operationAllowed(question), false);
  assert.equal(store.updateOperation(key, question, () => ({ phase: "unknown" }), attempt), false);
});

test("同一请求延期后重排到期计时，离开返回和旧回执仍沿用原操作", t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, feedback, snapshot, scope } = fixture();
  const expires = offset => new Date(Date.parse(feedback.serverTime) + offset).toISOString();
  feedback.elicitations[0].expiresAt = expires(100);
  feedback.approvals[0].expiresAt = expires(100);
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  const questionKey = store.operationKey(question);
  const approvalKey = store.operationKey(approval);
  const attempt = { key: "original-form", body: { action: "accept", content: { name: "draft" } } };
  const decision = { key: "original-decision", body: { decision: "allow" } };
  store.updateOperation(questionKey, question, () => ({ values: { name: "draft" }, phase: "sending", attempt }));
  store.updateOperation(approvalKey, approval, () => ({ phase: "unknown", attempt: decision }));
  const published = [];
  store.subscribeOperation(questionKey, () => published.push(store.getOperations().get(questionKey)?.deadline));
  store.setScope("workstation", { ...scope, taskId: "other", assignments: [] });
  const advance = ms => { now += ms; t.mock.timers.tick(ms); };
  advance(50);
  const delayed = { ...feedback, revision: 2, receivedAt: now, serverTime: expires(50),
    elicitations: [{ ...feedback.elicitations[0], expiresAt: expires(300) }],
    approvals: [{ ...feedback.approvals[0], expiresAt: expires(300) }] };
  snapshot.set(assignmentId, delayed);
  store.reconcileOperations(snapshot);
  const deadline = 1300;
  assert.equal(store.getOperations().get(questionKey).deadline, deadline);
  assert.equal(store.getOperations().get(approvalKey).deadline, deadline);
  advance(60);
  // 已挂载组件的旧 timer 也可能在清理前触发，不能删除校时后的请求。
  store.expireOperation(questionKey, question);
  assert.equal(store.getOperations().get(questionKey).attempt, attempt);
  assert.equal(store.getOperations().get(approvalKey).attempt, decision);
  store.setScope("workstation", scope);
  assert.equal(store.operationAllowed(question), true);
  assert.deepEqual(store.getOperations().get(questionKey).values, { name: "draft" });
  assert.equal(store.updateOperation(questionKey, question, prior => ({ ...prior, phase: "unknown" }), attempt), true);
  assert.equal(store.getOperations().get(questionKey).deadline, deadline);
  assert.equal(store.getOperations().get(questionKey).attempt, attempt);
  assert.ok(published.includes(deadline));
  advance(deadline - now + 2);
  assert.equal(store.getOperations().has(questionKey), false);
  assert.equal(store.getOperations().has(approvalKey), false);
  assert.equal(store.updateOperation(questionKey, question, () => ({ phase: "unknown" }), attempt), false);
});

test("同一请求缩短截止时间后及时清理，旧代次和权限变化仍拒绝迟到结果", t => {
  let now = 1000;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, feedback, snapshot, scope } = fixture();
  const expires = offset => new Date(Date.parse(feedback.serverTime) + offset).toISOString();
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const key = store.operationKey(question);
  const attempt = { key: "old", body: { action: "accept", content: { name: "draft" } } };
  store.updateOperation(key, question, () => ({ phase: "unknown", attempt }));
  const short = { ...feedback, revision: 2, elicitations: [{ ...feedback.elicitations[0], expiresAt: expires(50) }] };
  snapshot.set(assignmentId, short);
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().get(key).deadline, 1050);
  now += 52;
  t.mock.timers.tick(52);
  assert.equal(store.getOperations().has(key), false);
  assert.equal(store.updateOperation(key, question, () => ({ phase: "unknown" }), attempt), false);
  const changedGeneration = { ...feedback, revision: 3, stopRequested: true,
    elicitations: [{ ...feedback.elicitations[0], generation: 4 }] };
  snapshot.set(assignmentId, feedback);
  store.updateOperation(key, question, () => ({ phase: "unknown", attempt }));
  snapshot.set(assignmentId, changedGeneration);
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), false);
  assert.equal(store.updateOperation(key, question, () => ({ phase: "unknown" }), attempt), false);
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  store.setScope("workstation", { ...scope, approvalAllowed: false });
  assert.equal(store.updateOperation(store.operationKey(approval), approval, () => ({ phase: "unknown" })), false);
});

test("同修订号工作机时钟校正经反馈调和重排未知操作与订阅，未到期可沿用原回复", t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const initial = makeFeedback();
  const serverAt = offset => new Date(Date.parse(initial.serverTime) + offset).toISOString();
  const incoming = { ...initial, stage: "running", startedAt: serverAt(-100), truncated: false,
    elicitations: [{ ...initial.elicitations[0], expiresAt: serverAt(1500), message: "请回复", fields: [] }] };
  let feedback = reconcileDispatchFeedback(null, taskId, incoming);
  const snapshot = new Map([[assignmentId, feedback]]);
  const store = createFeedbackOperations(() => snapshot);
  const scope = { taskId, active: true, approvalAllowed: true, assignments: [{ assignmentId, state: "running" }] };
  store.setScope("workstation", scope);
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const key = store.operationKey(question);
  const attempt = { key: "original", body: { action: "accept", content: { name: "draft" } } };
  const deadlines = [];
  const pendingDeadlines = [];
  store.subscribeOperation(key, () => deadlines.push(store.getOperations().get(key)?.deadline));
  store.subscribePendingOperations(() => pendingDeadlines.push(store.getPendingOperations().get(key)?.deadline));
  store.updateOperation(key, question, () => ({ phase: "unknown", attempt }));
  const advance = ms => { now += ms; t.mock.timers.tick(ms); };
  const correct = offset => {
    feedback = reconcileDispatchFeedback(feedback, taskId, { ...incoming, serverTime: serverAt(offset) });
    snapshot.set(assignmentId, feedback);
    store.reconcileOperations(snapshot);
  };
  advance(1000);
  correct(500);
  assert.equal(store.getOperations().get(key).deadline, 2100);
  advance(550);
  assert.equal(store.getOperations().get(key).attempt, attempt);
  assert.equal(store.operationAllowed(question), true);
  correct(1450);
  assert.equal(store.getOperations().get(key).deadline, 1700);
  assert.deepEqual(pendingTaskActions(snapshot, taskId, scope.assignments, store.getOperations(), { now })
    .filter(action => action.requestId === question.requestId).map(action => [action.kind, action.deadline]), [["needs_check", 1700]]);
  advance(52);
  assert.deepEqual(deadlines, [1600, 2100, 1700, undefined]);
  assert.deepEqual(pendingDeadlines, deadlines);
  assert.equal(store.operationAllowed(question), false);
  assert.equal(store.updateOperation(key, question, () => ({ phase: "unknown" }), attempt), false);
});

test("单项操作订阅仅收到对应请求变动，工作机 UUID 作为提交预期身份", () => {
  const { store, feedback, scope } = fixture();
  store.setScope("workstation", { ...scope, workstationUuid: "uuid" });
  assert.deepEqual(store.operationHeaders(), { "X-Windrose-Expected-Workstation": "uuid" });
  const question = feedbackOperation(feedback, "elicitation", feedback.elicitations[0]);
  const approval = feedbackOperation(feedback, "approval", feedback.approvals[0]);
  let changes = 0;
  const unsubscribe = store.subscribeOperation(store.operationKey(question), () => changes++);
  store.updateOperation(store.operationKey(approval), approval, () => ({ phase: "sending" }));
  assert.equal(changes, 0);
  store.updateOperation(store.operationKey(question), question, () => ({ values: { text: "草稿" } }));
  assert.equal(changes, 1);
  unsubscribe();
  store.updateOperation(store.operationKey(question), question, () => ({ phase: "sending" }));
  assert.equal(changes, 1);
});

test("同一子项的两个审批、提问和控制操作各自匹配原类型、请求和代次", () => {
  const { store, feedback, snapshot, scope } = fixture();
  const first = feedback.approvals[0];
  const second = { ...first, requestId: "second" };
  feedback.approvals.push(second);
  feedback.subagents[0].cancelUnconfirmed = true;
  feedback.subagents[0].parentNotification = "unknown";
  for (const [kind, item] of [["approval", second], ["elicitation", feedback.elicitations[0]]]) {
    const operation = feedbackOperation(feedback, kind, item);
    store.updateOperation(store.operationKey(operation), operation, () => ({ phase: "unknown" }));
  }
  for (const kind of ["cancel", "notify"]) {
    const operation = { taskId, assignmentId, kind, childKey: "child", generation: 3 };
    store.updateOperation(store.operationKey(operation), operation, () => ({ phase: "unknown" }));
  }
  const actions = pendingTaskActions(snapshot, taskId, scope.assignments, store.getOperations());
  assert.deepEqual(actions.map(item => [item.kind, item.originalKind, item.requestId, item.generation]), [
    ["approval", "approval", "approval", 3],
    ["needs_check", "approval", "second", 3],
    ["needs_check", "elicitation", "question", 3],
    ["needs_check", "cancel", undefined, 3],
    ["needs_check", "notify", undefined, 3],
  ]);
  const staleOperation = { ...feedbackOperation(feedback, "approval", first), generation: 2, phase: "unknown" };
  const mismatch = pendingTaskActions(snapshot, taskId, scope.assignments, new Map([["old", staleOperation]]));
  assert.ok(mismatch.some(item => item.requestId === first.requestId && item.kind === "approval" && item.generation === 3));
});

test("子工作未知取消和父会话通知以同代权威终态核销，忽略迟到回执", () => {
  const { store, feedback, snapshot, scope } = fixture();
  const cancel = { taskId, assignmentId, kind: "cancel", childKey: "child", generation: 3 };
  const notify = { ...cancel, kind: "notify" };
  const cancelKey = store.operationKey(cancel);
  const notifyKey = store.operationKey(notify);
  store.updateOperation(cancelKey, cancel, () => ({ attempt: "cancel-key", phase: "unknown" }));
  store.updateOperation(notifyKey, notify, () => ({ attempt: "notify-key", outcome: "unknown" }));
  snapshot.set(assignmentId, { ...feedback, subagents: [{ ...feedback.subagents[0], state: "unknown" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().size, 2);
  snapshot.set(assignmentId, { ...feedback, stale: true, subagents: [{ ...feedback.subagents[0], state: "idle", stopReason: "cancelled", parentNotification: "injected" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().size, 2);
  snapshot.set(assignmentId, { ...feedback, revision: 2, subagents: [{ ...feedback.subagents[0], state: "idle", stopReason: "cancelled" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(cancelKey), false);
  assert.equal(store.getOperations().has(notifyKey), true);
  snapshot.set(assignmentId, { ...feedback, revision: 3, approvals: [], approvalPending: undefined, elicitations: [], subagents:
    [{ ...feedback.subagents[0], state: "idle", stopReason: "cancelled", parentNotification: "injected" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().size, 0);
  assert.equal(store.updateOperation(cancelKey, cancel, () => ({ phase: "unknown" }), "cancel-key"), false);
  assert.equal(store.updateOperation(notifyKey, notify, () => ({ outcome: "unknown" }), "notify-key"), false);
  assert.deepEqual(pendingTaskActions(snapshot, taskId, scope.assignments, store.getOperations()), []);
});

test("通知未知仅由同代本次标记的确定未注入结果结算，旧失败和未确认快照继续保留", () => {
  const { store, feedback, scope, snapshot } = fixture();
  const notification = { taskId, assignmentId, kind: "notify", childKey: "child", generation: 3 };
  const key = store.operationKey(notification);
  const child = { ...feedback.subagents[0], state: "idle", stopReason: "cancelled", canNotifyParent: true };
  const publish = (state, revision, stale = false) => {
    snapshot.set(assignmentId, { ...feedback, revision, stale, subagents: [{ ...child, ...state }] });
    store.reconcileOperations(snapshot);
  };
  store.updateOperation(key, notification, () => ({
    attempt: "retry-uuid", notificationFingerprint: "current-fingerprint", revision: 1,
    previousNotification: "failed", outcome: "unknown",
  }));
  publish({ parentNotificationFingerprint: "old-fingerprint", parentNotification: "failed" }, 2);
  assert.equal(store.getOperations().has(key), true);
  publish({ parentNotification: "failed" }, 3);
  assert.equal(store.getOperations().has(key), true);
  publish({ parentNotificationFingerprint: "current-fingerprint", parentNotification: "unknown", canNotifyParent: false }, 4);
  assert.equal(store.getOperations().has(key), true);
  publish({ parentNotificationFingerprint: "current-fingerprint", parentNotification: "failed" }, 5, true);
  assert.equal(store.getOperations().has(key), true);
  publish({ parentNotificationFingerprint: "current-fingerprint", parentNotification: "unavailable" }, 6);
  assert.equal(store.getOperations().has(key), false);
  assert.equal(store.operationAllowed(notification), true);
  assert.equal(store.updateOperation(key, notification, () => ({ outcome: "unknown" }), "retry-uuid"), false);
  assert.ok(!pendingTaskActions(snapshot, taskId, scope.assignments, store.getOperations()).some(action => action.originalKind === "notify"));
});

test("旧投影首次通知从无记录变为新鲜确定失败可重试，旧结果不解除未知", () => {
  const { store, feedback, snapshot } = fixture();
  const notification = { taskId, assignmentId, kind: "notify", childKey: "child", generation: 3 };
  const key = store.operationKey(notification);
  const child = { ...feedback.subagents[0], state: "idle", stopReason: "cancelled", canNotifyParent: true };
  store.updateOperation(key, notification, () => ({
    attempt: "first", revision: 1, previousNotification: null, outcome: "unknown",
  }));
  snapshot.set(assignmentId, { ...feedback, revision: 1, subagents: [{ ...child, parentNotification: "failed" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), true);
  snapshot.set(assignmentId, { ...feedback, revision: 2, subagents: [{ ...child, parentNotification: "failed", canNotifyParent: false }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), true);
  snapshot.set(assignmentId, { ...feedback, revision: 3, subagents: [{ ...child, parentNotification: "failed" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), false);
  store.updateOperation(key, notification, () => ({
    attempt: "retry", revision: 3, previousNotification: "failed", outcome: "unknown",
  }));
  snapshot.set(assignmentId, { ...feedback, revision: 4, subagents: [{ ...child, parentNotification: "unavailable" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), true);
  snapshot.set(assignmentId, { ...feedback, revision: 5, subagents: [{ ...child, generation: 4, parentNotification: "failed" }] });
  store.reconcileOperations(snapshot);
  assert.equal(store.getOperations().has(key), false);
});

test("补读归档子项只结算原任务、同代和原通知尝试", () => {
  const { store, scope } = fixture();
  const cancel = { taskId, assignmentId, kind: "cancel", childKey: "child", generation: 3 };
  const notify = { ...cancel, kind: "notify" };
  const cancelKey = store.operationKey(cancel);
  const notifyKey = store.operationKey(notify);
  store.updateOperation(cancelKey, cancel, () => ({ attempt: "cancel-key", phase: "unknown" }));
  store.updateOperation(notifyKey, notify, () => ({
    attempt: "notify-key", notificationFingerprint: "current", outcome: "unknown",
  }));
  const child = { childKey: "child", generation: 3, state: "idle",
    parentNotification: "injected", parentNotificationFingerprint: "current" };
  store.reconcileArchivedChildren(taskId, assignmentId, [child]);
  assert.equal(store.getOperations().size, 2);

  store.setScope("workstation", { ...scope, assignments: [{ assignmentId, state: "succeeded", bodiesLoaded: false }] });
  store.reconcileArchivedChildren("other-task", assignmentId, [child]);
  store.reconcileArchivedChildren(taskId, assignmentId, [{ ...child, generation: 2 }]);
  assert.equal(store.getOperations().size, 2);
  store.reconcileArchivedChildren(taskId, assignmentId, [{ ...child, parentNotificationFingerprint: "previous" }]);
  assert.equal(store.getOperations().has(cancelKey), false);
  assert.equal(store.getOperations().has(notifyKey), true);
  store.reconcileArchivedChildren(taskId, assignmentId, [child]);
  assert.equal(store.getOperations().size, 0);
  assert.equal(store.updateOperation(notifyKey, notify, () => ({ outcome: "unknown" }), "notify-key"), false);
});

for (const compact of [false, true]) {
  test(`${compact ? "补读归档" : "直接终态"}的新代子项退役旧代操作，保留身份不确定的旧操作`, () => {
    const { store, scope } = fixture();
    const cancel = { taskId, assignmentId, kind: "cancel", childKey: "child", generation: 3 };
    const notify = { ...cancel, kind: "notify" };
    const cancelKey = store.operationKey(cancel);
    const notifyKey = store.operationKey(notify);
    store.updateOperation(cancelKey, cancel, () => ({ attempt: "cancel-key", phase: "unknown" }));
    store.updateOperation(notifyKey, notify, () => ({ attempt: "notify-key", outcome: "unknown" }));

    const child = { childKey: "child", state: "idle", generation: 4 };
    const assignment = { assignmentId, state: "succeeded" };
    const publish = children => {
      if (compact) {
        store.setScope("workstation", { ...scope, assignments: [{ ...assignment, bodiesLoaded: false }] });
        store.reconcileArchivedChildren(taskId, assignmentId, children);
      } else {
        store.setScope("workstation", { ...scope, assignments: [{ ...assignment, processFeedback: { subagents: children } }] });
      }
    };
    publish([]);
    publish([{ ...child, childKey: "other-child" }]);
    publish([{ ...child, generation: undefined }]);
    publish([{ ...child, generation: 2 }]);
    assert.deepEqual([...store.getPendingOperations().keys()], [cancelKey, notifyKey]);
    publish([child]);
    assert.equal(store.getPendingOperations().size, 0);
    assert.equal(store.getOperations().size, 0);
    assert.equal(store.updateOperation(cancelKey, cancel, () => ({ phase: "unknown" }), "cancel-key"), false);
    assert.equal(store.updateOperation(notifyKey, notify, () => ({ outcome: "unknown" }), "notify-key"), false);
    assert.deepEqual(pendingTaskActions(new Map(), taskId, [assignment], store.getOperations()), []);
  });
}

test("暂缺详情保留未决操作，确认删除仅清除该任务，迟到回执不能恢复", () => {
  const { store, scope, feedback } = fixture();
  const current = feedbackOperation(feedback, "steer");
  const other = { ...current, taskId: "other", assignmentId: "other-assignment" };
  const key = store.operationKey(current);
  const otherKey = store.operationKey(other);
  store.updateOperation(otherKey, other, () => ({ unknown: true }));
  store.updateOperation(key, current, () => ({ phase: "sending", attempt: "request" }));
  store.setScope("workstation", { ...scope, active: false, assignments: undefined });
  assert.equal(store.getOperations().size, 2);
  store.setScope("workstation", { ...scope, active: false, assignments: [] });
  assert.equal(store.getOperations().has(key), false);
  assert.equal(store.updateOperation(key, current, () => ({ unknown: true }), "request"), false);
  assert.deepEqual([...store.getPendingOperations().keys()], [otherKey]);
});

test("补充回执只保存原请求键，刷新恢复并按工作机隔离", t => {
  const prefix = "windrose.append.owner.";
  if (!globalThis.sessionStorage) return t.skip("需要 Node sessionStorage");
  t.after(() => {
    for (const slot of Object.keys(sessionStorage)) if (slot.startsWith(prefix)) sessionStorage.removeItem(slot);
  });
  const { snapshot, store, scope } = fixture();
  const actual = { ...scope, workstationUuid: "receipt-test-original" };
  const other = { ...scope, workstationUuid: "receipt-test-other" };
  const info = { taskId, assignmentId, kind: "steer" };
  store.setScope("original", actual);
  const key = crypto.randomUUID();
  store.updateOperation(store.operationKey(info), info, () => ({ attempt: key, text: "保密的补充正文" }));
  assert.equal(store.saveAppendReceipt(info, key), true);
  assert.deepEqual(Object.entries(sessionStorage).filter(([slot]) => slot.startsWith(prefix)).map(([, value]) => value), [key]);

  const reopened = createFeedbackOperations(() => snapshot);
  reopened.setScope("other", other);
  assert.equal(reopened.getOperations().size, 0);
  reopened.setScope("original", actual);
  assert.equal(reopened.getOperations().get(reopened.operationKey(info)).attempt, key);
  assert.equal(reopened.getOperations().get(reopened.operationKey(info)).text, undefined);
  reopened.forgetAppendReceipt(info, crypto.randomUUID());
  assert.ok(Object.keys(sessionStorage).some(slot => slot.startsWith(prefix)));
  reopened.setScope("logged-out", { ...actual, workstationUuid: undefined, active: false, accessLost: true });
  assert.equal(reopened.getOperations().size, 0);
  assert.equal(Object.keys(sessionStorage).some(slot => slot.startsWith(prefix)), false);
});

test("补充等待期间拒绝父通知，通知在途期间拒绝补充", () => {
  const { store, feedback, snapshot } = fixture();
  const child = { ...feedback.subagents[0], state: "idle", canNotifyParent: true };
  snapshot.set(assignmentId, { ...feedback, subagents: [child] });
  const append = { taskId, assignmentId, kind: "steer" };
  const notify = { taskId, assignmentId, kind: "notify", childKey: child.childKey, generation: child.generation };
  assert.equal(store.operationAllowed(append), true);
  assert.equal(store.operationAllowed(notify), true);
  store.updateOperation(store.operationKey(append), append, () => ({ phase: "checking" }));
  assert.equal(store.operationAllowed(notify), false);
  store.updateOperation(store.operationKey(append), append, () => ({ phase: "ready" }));
  assert.equal(store.operationAllowed(notify), true);
  store.updateOperation(store.operationKey(notify), notify, () => ({ outcome: "sending" }));
  assert.equal(store.operationAllowed(append), false);
  store.updateOperation(store.operationKey(notify), notify, () => ({ outcome: "injected" }));
  assert.equal(store.operationAllowed(append), true);
});
