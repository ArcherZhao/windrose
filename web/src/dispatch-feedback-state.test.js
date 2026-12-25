import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalLinkState, backgroundOutcomeText, dispatchStageLabel, hasPendingTaskFeedback, PartsPatchMismatchError, pendingTaskActions, samePendingTaskFeedback, reconcileDispatchFeedback, reconcileTaskDispatchFeedback, taskActionIndex } from "./dispatch-feedback-state.js";

const live = {
  taskId: "current",
  assignmentId: "first",
  stage: "running",
  revision: 0,
  startedAt: "2026-11-27T01:00:00Z",
  serverTime: "2026-11-27T01:00:01Z",
  truncated: false,
};

test("工作阶段与正文修订号不变时，工具活动仍能刷新", () => {
  const first = reconcileDispatchFeedback(null, "current", live);
  const reading = { kind: "read", status: "in_progress", at: "2026-11-27T01:00:01Z" };
  const second = reconcileDispatchFeedback(first, "current", { ...live, activity: reading });
  assert.notEqual(second, first);
  assert.deepEqual(second.activity, reading);
  const completed = { ...reading, status: "completed", at: "2026-11-27T01:00:02Z" };
  const third = reconcileDispatchFeedback(second, "current", { ...live, activity: completed });
  assert.notEqual(third, second);
  assert.deepEqual(third.activity, completed);
  assert.equal(reconcileDispatchFeedback(third, "current", { ...live, activity: { ...completed } }), third);
});

test("重连恢复当前活动并保留片段，切换任务时清除旧活动与片段", () => {
  const activity = { kind: "edit", status: "in_progress", at: "2026-11-27T01:00:01Z" };
  const parts = [{ type: "text", id: "text:0", messageId: "acp:1", text: "旧正文" }];
  const first = reconcileDispatchFeedback(null, "current", { ...live, partsRevision: 1, parts, activity });
  const restored = reconcileDispatchFeedback({ ...first, stale: true }, "current", { ...live, partsRevision: 1, activity });
  assert.equal(restored.stale, false);
  assert.deepEqual(restored.parts, parts);
  const switched = reconcileDispatchFeedback(restored, "other", { ...live, assignmentId: "second" });
  assert.equal(switched.parts, undefined);
  assert.equal(switched.activity, undefined);
});

test("停止请求在阶段和正文修订号不变时仍会刷新", () => {
  const first = reconcileDispatchFeedback(null, "current", live);
  const stopping = reconcileDispatchFeedback(first, "current", { ...live, stopRequested: true });
  assert.equal(stopping.stopRequested, true);
  assert.equal(reconcileDispatchFeedback(stopping, "current", { ...live, stopRequested: true }), stopping);
});

test("并行派发分别保留片段与停止状态，结束一条时保留另一条", () => {
  const second = { ...live, assignmentId: "second" };
  const firstParts = [{ type: "text", id: "text:0", messageId: "acp:1", text: "第一条预览" }];
  const secondParts = [{ type: "text", id: "text:0", messageId: "acp:2", text: "第二条预览" }];
  const running = reconcileTaskDispatchFeedback(new Map(), "current", [
    { ...live, partsRevision: 1, parts: firstParts }, { ...second, partsRevision: 1, parts: secondParts },
  ]);
  const stopping = reconcileTaskDispatchFeedback(running, "current", [
    { ...live, partsRevision: 1, stopRequested: true }, { ...second, partsRevision: 1 },
  ]);
  assert.deepEqual(stopping.get("first").parts, firstParts);
  assert.equal(stopping.get("first").stopRequested, true);
  assert.equal(stopping.get("second"), running.get("second"));
  const remaining = reconcileTaskDispatchFeedback(stopping, "current", [{ ...second, partsRevision: 1 }]);
  assert.equal(remaining.has("first"), false);
  assert.deepEqual(remaining.get("second").parts, secondParts);
});

test("纯阶段更新复用已收到的部件，正文更新后用新部件替换", () => {
  const parts = [{ type: "text", id: "text:0", messageId: "acp:one", text: "正文" }];
  const first = reconcileDispatchFeedback(null, "current", { ...live, partsRevision: 1, parts });
  const finishing = reconcileDispatchFeedback(first, "current", {
    ...live, stage: "finishing", revision: 1, partsRevision: 1,
  });
  assert.equal(finishing.stage, "finishing");
  assert.equal(finishing.parts, parts);
  const updatedParts = [{ ...parts[0], text: "正文续写" }];
  const updated = reconcileDispatchFeedback(finishing, "current", {
    ...live, revision: 2, partsRevision: 2, parts: updatedParts,
  });
  assert.equal(updated.parts, updatedParts);
});

test("仅会话权限模式变化时更新实时遥测对象，不复用旧快照", () => {
  const initial = reconcileDispatchFeedback(null, "current", {
    ...live,
    telemetry: { sessionSettings: { modelId: "m1", mode: "read-only", source: "ACP" } },
  });
  const unchanged = reconcileDispatchFeedback(initial, "current", {
    ...live,
    telemetry: { sessionSettings: { modelId: "m1", mode: "read-only", source: "ACP" } },
  });
  assert.equal(unchanged, initial);
  const changed = reconcileDispatchFeedback(initial, "current", {
    ...live,
    revision: 1,
    telemetry: { sessionSettings: { modelId: "m1", mode: "workspace-write", source: "ACP" } },
  });
  assert.notEqual(changed, initial);
  assert.equal(changed.telemetry.sessionSettings.mode, "workspace-write");
});

test("保留 optionId 计划审批、表单提问与运行中纠偏标记", () => {
  const approval = {
    requestId: "req-plan-1",
    kind: "plan",
    title: "Implement this plan?",
    plan: "Step 1",
    options: [{ optionId: "implement_plan", name: "Yes", kind: "allow_once", scope: "plan_default" }],
    expiresAt: "2099-01-01T00:00:00Z",
  };
  const elicitation = {
    requestId: "req-form-1",
    message: "请选择目标环境",
    fields: [{ name: "env", type: "string", required: true, options: [{ value: "staging", label: "预发" }] }],
    expiresAt: "2099-01-01T00:00:00Z",
  };
  const first = reconcileDispatchFeedback(null, "current", { ...live, canSteer: true, approval, elicitation });
  assert.equal(first.canSteer, true);
  assert.equal(first.approval?.requestId, "req-plan-1");
  assert.equal(first.elicitation?.requestId, "req-form-1");
  const updated = reconcileDispatchFeedback(first, "current", { ...live, canSteer: false, approval });
  assert.notEqual(updated, first);
  assert.equal(updated.canSteer, false);
  assert.equal(updated.elicitation, undefined);
});

test("v2 提交与活动乱序时只按实际前台状态显示执行中", () => {
  const pending = { ...live, acpVersion: 2, promptStatus: "pending" };
  const inserted = { ...pending, promptStatus: "inserted" };
  assert.equal(dispatchStageLabel(live), "执行中");
  assert.equal(dispatchStageLabel(pending), "等待插入确认");
  assert.equal(dispatchStageLabel(inserted), "等待执行");
  assert.equal(dispatchStageLabel({ ...inserted, promptState: "idle" }), "等待执行");
  for (const status of [pending, inserted]) {
    assert.equal(dispatchStageLabel({ ...status, promptState: "unknown" }), "运行状态未知");
    assert.equal(dispatchStageLabel({ ...status, promptState: "running" }), "执行中");
    assert.equal(dispatchStageLabel({ ...status, promptState: "requires_action" }), "等待操作");
  }
  assert.equal(dispatchStageLabel({ ...inserted, stopRequested: true }), "正在停止");
});

test("并发子 Agent 请求更新和移除不复用旧快照", () => {
  const approval = { requestId: "sub-approval", childKey: "child-a", expiresAt: "2099-01-01T00:00:00Z", command: "pwd", cwd: "/tmp" };
  const first = reconcileDispatchFeedback(null, "current", { ...live, subagents: [{ childKey: "child-a", state: "running" }], approvals: [approval] });
  assert.equal(first.approvals[0].childKey, "child-a");
  const second = reconcileDispatchFeedback(first, "current", { ...live, subagents: [{ childKey: "child-a", state: "idle" }], approvals: [] });
  assert.notEqual(first, second);
  assert.equal(second.subagents[0].state, "idle");
  assert.deepEqual(second.approvals, []);
});

test("父通知能力和发送状态变化会刷新相同正文版本的子 Agent 快照", () => {
  const child = { childKey: "child-a", generation: 3, state: "idle", stopReason: "cancelled" };
  const initial = reconcileDispatchFeedback(null, "current", { ...live, subagents: [child] });
  const available = reconcileDispatchFeedback(initial, "current", { ...live,
    subagents: [{ ...child, canNotifyParent: true }] });
  assert.equal(available.subagents[0].canNotifyParent, true);
  const delivered = reconcileDispatchFeedback(available, "current", { ...live,
    subagents: [{ ...child, parentNotification: "injected" }] });
  assert.equal(delivered.subagents[0].parentNotification, "injected");
  assert.equal(delivered.subagents[0].canNotifyParent, undefined);
});

test("相同子树版本的增量保留完整正文，新版本或新派发不沿用旧树", () => {
  const previous = reconcileDispatchFeedback(null, "current", { ...live,
    subagentsRevision: 1, subagents: [{ childKey: "a", text: "完整答复" }] });
  const delta = reconcileDispatchFeedback(previous, "current", { ...live, revision: 1, subagentsRevision: 1 });
  assert.equal(delta.subagents, previous.subagents);
  const newer = reconcileDispatchFeedback(delta, "current", { ...live, revision: 2, subagentsRevision: 2, subagents: [] });
  assert.deepEqual(newer.subagents, []);
  const other = reconcileDispatchFeedback(delta, "other", { ...live, assignmentId: "other", subagentsRevision: 1 });
  assert.equal(other.subagents, undefined);
});

test("审批摘要独立刷新，移除和非法值均不保留旧提醒", t => {
  t.mock.method(performance, "now", () => 1000);
  const first = reconcileDispatchFeedback(null, "current", live);
  const summary = { count: 2, expiresAt: "2026-11-27T01:05:00Z" };
  const waiting = reconcileDispatchFeedback(first, "current", { ...live, approvalPending: summary });
  assert.notEqual(waiting, first);
  assert.deepEqual(waiting.approvalPending, summary);
  assert.equal(reconcileDispatchFeedback(waiting, "current", { ...live, approvalPending: { ...summary } }), waiting);
  const cleared = reconcileDispatchFeedback(waiting, "current", live);
  assert.equal(cleared.approvalPending, undefined);
  assert.equal(reconcileDispatchFeedback(waiting, "current", {
    ...live, approvalPending: { count: -1, expiresAt: summary.expiresAt },
  }).approvalPending, undefined);
});

for (const kind of ["approval", "approvals", "approvalPending", "elicitation", "elicitations"]) {
  test(`同修订号校时改变 ${kind} 截止时间，过期项立即移除提醒`, t => {
    let now = 100;
    t.mock.method(performance, "now", () => now);
    const expiresAt = new Date(Date.parse(live.serverTime) + 1500).toISOString();
    const approval = { requestId: "req", expiresAt, command: "pwd", cwd: "/tmp" };
    const form = { requestId: "form", expiresAt, message: "请回复", fields: [] };
    const value = {
      approval, approvals: [approval], approvalPending: { count: 1, expiresAt },
      elicitation: form, elicitations: [form],
    }[kind];
    const input = { ...live, [kind]: value };
    const before = reconcileDispatchFeedback(null, "current", input);
    const assignments = [{ assignmentId: "first", state: "running" }];
    const actions = feedback => pendingTaskActions(new Map([["first", feedback]]), "current", assignments, new Map(), { now });
    assert.equal(actions(before).length, 1);
    now += 1000;
    const advancedTime = delta => new Date(Date.parse(live.serverTime) + delta).toISOString();
    const sameDeadline = reconcileDispatchFeedback(before, "current", { ...input, serverTime: advancedTime(1000) });
    assert.equal(sameDeadline, before);
    assert.equal(actions(sameDeadline).length, 1);
    const corrected = reconcileDispatchFeedback(before, "current", { ...input, serverTime: advancedTime(1950) });
    assert.notEqual(corrected, before);
    assert.deepEqual(actions(corrected), []);
    // 没有时限请求的同修订号仍复用普通正文快照。
    now = 100;
    const ordinary = reconcileDispatchFeedback(null, "current", live);
    now += 1000;
    assert.equal(reconcileDispatchFeedback(ordinary, "current", { ...live, serverTime: advancedTime(1950) }), ordinary);
  });
}

test("任务待办按截止排序，停止和掉线改为待核对，过期或不属于任务的请求不显示", () => {
  const oldApproval = { requestId: "old", command: "pwd", cwd: "/tmp", expiresAt: "2026-11-27T01:02:00Z" };
  const first = reconcileDispatchFeedback(null, "current", { ...live, approval: oldApproval });
  const second = reconcileDispatchFeedback(null, "current", { ...live, assignmentId: "second",
    approvalPending: { count: 2, expiresAt: "2026-11-27T01:01:00Z" } });
  const assignments = [{ assignmentId: "first", state: "running" }, { assignmentId: "second", state: "running" }];
  const entries = new Map([["first", first], ["second", second]]);
  const now = Math.max(first.receivedAt, second.receivedAt);
  const actions = (feedback = entries, at = now, taskId = "current", rows = assignments) =>
    pendingTaskActions(feedback, taskId, rows, new Map(), { now: at });
  assert.deepEqual(actions().map(({ assignmentId, count }) => [assignmentId, count]), [["second", 2], ["first", 1]]);
  const [next] = actions(entries, second.receivedAt + 59_001);
  assert.equal(next.assignmentId, "first");
  assert.equal(next.count, 1);
  assert.equal(next.requestId, "old");
  assert.deepEqual(actions(entries, now, "other"), []);
  assert.deepEqual(actions(new Map([
    ["first", { ...first, stale: true }], ["second", { ...second, stopRequested: true }],
  ])).map(action => action.kind), ["needs_check", "needs_check"]);
  assert.deepEqual(actions(entries, now, "current", assignments.map(item => ({ ...item, state: "failed" }))), []);
  assert.deepEqual(actions(entries, now + 120_000), []);
});

test("纯文本更新无需刷新待办，校时和子工作变化仍参与汇总", () => {
  const base = { taskId: "current", receivedAt: 1000, serverTime: live.serverTime, preview: "a" };
  assert.equal(hasPendingTaskFeedback({ ...base, preview: "b" }), false);
  const pending = { ...base, approvalPending: { count: 1, locator: "stable", expiresAt: "2026-11-27T01:02:00Z" } };
  const text = { ...pending, preview: "ab", revision: 5 };
  assert.equal(hasPendingTaskFeedback(text), true);
  assert.equal(samePendingTaskFeedback(pending, text), true);
  assert.equal(samePendingTaskFeedback(pending, { ...text, receivedAt: 1001 }), false);
  assert.equal(samePendingTaskFeedback(pending, { ...text, stale: true }), false);
  const child = { childKey: "child", state: "running", cancelUnconfirmed: true };
  assert.equal(hasPendingTaskFeedback({ ...base, subagents: [child] }), true);
  assert.equal(hasPendingTaskFeedback({ ...base, subagents: [{ ...child, state: "completed" }] }), false);
});

test("千轮顶部待办重复校时不再访问已结束派发，截止时间仍即时更新", () => {
  let finishedStateReads = 0;
  let finishedIdReads = 0;
  const assignments = Array.from({ length: 999 }, (_, index) => ({
    get state() { finishedStateReads++; return "succeeded"; },
    get assignmentId() { finishedIdReads++; return "old-" + index; },
  }));
  assignments.push({ assignmentId: "first", state: "running" });
  const base = { ...live, receivedAt: 1000, approvalPending: {
    count: 1, expiresAt: new Date(Date.parse(live.serverTime) + 60_000).toISOString(), locator: "locator",
  } };
  const operations = new Map();
  const actions = feedback => pendingTaskActions(new Map([["first", feedback]]), "current", assignments, operations, { now: 1000 });
  assert.equal(actions(base)[0].deadline, 61_000);
  finishedStateReads = finishedIdReads = 0;
  for (let i = 1; i <= 25; i++) {
    const entries = actions({ ...base, receivedAt: base.receivedAt + i });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].deadline, 61_000 + i);
    assert.equal(taskActionIndex(assignments).turnNumbers.get(entries[0].assignmentId), 1000);
  }
  assert.deepEqual([finishedStateReads, finishedIdReads], [0, 0]);
  operations.set("unknown", { assignmentId: "old-0", taskId: "current", kind: "steer", phase: "unknown" });
  const checking = actions(base);
  assert.deepEqual(checking.map(action => [action.assignmentId, action.kind]), [["first", "approval"], ["old-0", "needs_check"]]);
  assert.equal(taskActionIndex(assignments).turnNumbers.get(checking[1].assignmentId), 1);
  assert.deepEqual([finishedStateReads, finishedIdReads], [0, 0]);
  operations.clear();
  assert.deepEqual(actions({ ...base, serverTime: base.approvalPending.expiresAt }), []);
});

test("新详情替换待办索引，按原派发顺序核对未知操作并忽略其他任务和已移除派发", () => {
  const assignments = [{ assignmentId: "old", state: "succeeded" }, { assignmentId: "first", state: "queued" },
    { assignmentId: "second", state: "needs_check" }];
  const feedback = new Map([["first", { ...live, receivedAt: 1000, approvalPending: {
    count: 1, expiresAt: new Date(Date.parse(live.serverTime) + 10_000).toISOString(),
  } }]]);
  const operations = new Map([
    ["valid", { taskId: "current", assignmentId: "old", kind: "steer", phase: "unknown" }],
    ["absent", { taskId: "current", assignmentId: "absent", kind: "steer", phase: "unknown" }],
    ["foreign", { taskId: "other", assignmentId: "first", kind: "steer", phase: "unknown" }],
    ["expired", { taskId: "current", assignmentId: "first", deadline: 1000, kind: "approval", phase: "unknown" }],
  ]);
  const actions = rows => pendingTaskActions(feedback, "current", rows, operations, { now: 1000 });
  assert.deepEqual(actions(assignments).map(action => [action.assignmentId, action.kind]), [["old", "needs_check"], ["second", "needs_check"]]);
  const current = [{ ...assignments[1], state: "running" }, assignments[2]];
  assert.deepEqual(actions(current).map(action => [action.assignmentId, action.kind]), [["first", "approval"], ["second", "needs_check"]]);
  assert.equal(taskActionIndex(current).turnNumbers.has("old"), false);
  assert.equal(taskActionIndex(current).turnNumbers.get("first"), 1);
  const completed = [{ ...current[0], state: "succeeded" }, current[1]];
  assert.deepEqual(actions(completed).map(action => [action.assignmentId, action.kind]), [["second", "needs_check"]]);
});

test("同一派发的完整审批列表逐条过期，剩余审批继续提醒", () => {
  const approvals = [
    { requestId: "one", command: "pwd", cwd: "/tmp", expiresAt: "2026-11-27T01:01:00Z" },
    { requestId: "two", command: "ls", cwd: "/tmp", expiresAt: "2026-11-27T01:02:00Z" },
  ];
  const feedback = reconcileDispatchFeedback(null, "current", { ...live, approvals,
    approvalPending: { count: 2, expiresAt: approvals[0].expiresAt } });
  const entries = new Map([["first", feedback]]);
  const assignments = [{ assignmentId: "first", state: "running" }];
  const before = pendingTaskActions(entries, "current", assignments, new Map(), { now: feedback.receivedAt });
  assert.equal(before.length, 2);
  const after = pendingTaskActions(entries, "current", assignments, new Map(), { now: before[0].deadline + 1 });
  assert.equal(after.length, 1);
  assert.equal(after[0].expiresAt, approvals[1].expiresAt);
  assert.equal(before[0].requestId, "one");
  assert.equal(after[0].requestId, "two");
});


test("本机审批截止时间相等时仍按定位标识区别新旧请求", () => {
  const summary = { count: 1, expiresAt: "2026-11-27T01:05:00Z", locator: "old-locator" };
  const initial = reconcileDispatchFeedback(null, "current", { ...live, approvalPending: summary });
  const current = reconcileDispatchFeedback(initial, "current", { ...live,
    approvalPending: { ...summary, locator: "new-locator" } });
  assert.notEqual(current, initial);
  const [pending] = pendingTaskActions(new Map([["first", current]]), "current",
    [{ assignmentId: "first", state: "running" }], new Map(), { now: current.receivedAt });
  assert.equal(pending.locator, "new-locator");
  assert.equal(pending.requestId, undefined);
});

test("审批链接仅允许指定工作机、任务和派发的原请求通过", () => {
  const link = { workstationUuid: "target", taskId: "current", assignmentId: "first", requestId: "original" };
  const assignments = [{ assignmentId: "first", state: "running" }, { assignmentId: "second", state: "running" }];
  assert.deepEqual(approvalLinkState(null, "current", "target", assignments), { status: "none" });
  assert.deepEqual(approvalLinkState(link, "current", "target", assignments), { status: "selected", assignmentId: "first", requestId: "original" });
  assert.deepEqual(approvalLinkState(link, "current", undefined, assignments), { status: "loading" });
  assert.deepEqual(approvalLinkState(link, "current", "target", undefined), { status: "loading" });
  assert.deepEqual(approvalLinkState({ invalid: true }, "current", "target", assignments), { status: "invalid" });
  assert.deepEqual(approvalLinkState(link, "other", "target", assignments), { status: "invalid" });
  assert.deepEqual(approvalLinkState(link, "current", "other", assignments), { status: "invalid" });
  assert.deepEqual(approvalLinkState(link, "current", "target", assignments.slice(1)), { status: "ended" });
  assert.deepEqual(approvalLinkState(link, "current", "target", [{ assignmentId: "first", state: "succeeded" }]), { status: "ended" });
});

test("后台等待按数量显示阶段，超时和结果按实际上限描述", () => {
  assert.equal(dispatchStageLabel({ parentDelivered: true, backgroundCount: 2 }), "父答复已交付 · 2 项后台工作运行中");
  assert.equal(dispatchStageLabel({ parentDelivered: true }), "父答复已交付 · 等待工具收尾");
  const child = { sessionId: "c", parentId: "root", state: "running" };
  const followup = { sessionId: "root", parentId: "root", state: "running" };
  assert.equal(dispatchStageLabel({ parentDelivered: true, subagents: [child] }), "父答复已交付 · 子 Agent 仍在运行");
  assert.equal(dispatchStageLabel({ parentDelivered: true, subagents: [followup, { ...child, state: "idle" }] }), "父答复已交付 · 等待工具收尾");
  assert.equal(dispatchStageLabel({ parentDelivered: true, backgroundCount: 1, backgroundTimedOut: true }), "后台等待超时，正在停止");
  assert.equal(dispatchStageLabel({ parentDelivered: true, backgroundTimedOut: true, stopRequested: true }), "正在停止");
  assert.equal(backgroundOutcomeText({ outcome: "completed" }), null, "正常结束不显示");
  assert.equal(backgroundOutcomeText({ outcome: "stopped" }), "已手动停止后台工作");
  assert.equal(backgroundOutcomeText({ outcome: "timeout", limitMs: 3_600_000 }), "后台工作等待超过 60 分钟，已停止");
  assert.equal(backgroundOutcomeText({ outcome: "timeout", limitMs: 1500 }), "后台工作等待超过 2 秒，已停止");
  assert.equal(backgroundOutcomeText(undefined), null);
});

test("后台工作同版本阶段变化仍刷新，父答案交付后审批和提问继续待办", () => {
  const approval = { requestId: "approve", command: "pwd", cwd: "/tmp", expiresAt: "2099-01-01T00:00:00Z" };
  const elicitation = { requestId: "answer", message: "继续？", fields: [], expiresAt: "2099-01-01T00:00:00Z" };
  const first = reconcileDispatchFeedback(null, "current", { ...live, approval, elicitation });
  const delivered = reconcileDispatchFeedback(first, "current", {
    ...live, approval, elicitation, parentDelivered: true, backgroundCount: 2,
  });
  assert.notEqual(delivered, first);
  assert.equal(dispatchStageLabel(delivered), "父答复已交付 · 2 项后台工作运行中");
  const timedOut = reconcileDispatchFeedback(delivered, "current", {
    ...live, approval, elicitation, parentDelivered: true, backgroundCount: 2, backgroundTimedOut: true,
  });
  assert.notEqual(timedOut, delivered);
  assert.equal(dispatchStageLabel(timedOut), "后台等待超时，正在停止");
  const assignments = [{ assignmentId: "first", state: "running" }];
  const actions = pendingTaskActions(new Map([["first", delivered]]), "current", assignments);
  assert.deepEqual(actions.map(action => [action.kind, action.requestId]), [["approval", "approve"], ["elicitation", "answer"]]);
});

test("片段补丁按位置写入并截断，基准对不上时抛错触发重连，活动标题变化也会刷新", () => {
  const firstPart = { type: "data-activity", id: "tool:acp:1", data: { kind: "execute", status: "in_progress", title: "git status", at: live.serverTime } };
  const initial = reconcileDispatchFeedback(null, "current", {
    ...live, revision: 1, partsRevision: 1, parts: [firstPart], activity: firstPart.data,
  });
  const updatedActivity = { ...firstPart.data, title: "git status --short" };
  const updatedPart = { ...firstPart, data: updatedActivity };
  const secondPart = { type: "data-activity", id: "tool:acp:2", data: { kind: "read", status: "completed", title: "README.md", at: live.serverTime } };
  const patched = reconcileDispatchFeedback(initial, "current", {
    ...live, revision: 2, partsRevision: 2, activity: secondPart.data,
    partsPatch: { base: 1, length: 2, upserts: [{ index: 0, part: updatedPart }, { index: 1, part: secondPart }] },
  });
  assert.deepEqual(patched.parts, [updatedPart, secondPart]);
  assert.equal(patched.partsPatch, undefined);
  assert.equal(patched.activity.title, "README.md");

  // Title-only change on activity refreshes snapshot.
  const retitled = reconcileDispatchFeedback(initial, "current", {
    ...live, revision: 1, partsRevision: 1, activity: updatedActivity,
  });
  assert.notEqual(retitled, initial);
  assert.equal(retitled.activity.title, "git status --short");

  // Base mismatch throws PartsPatchMismatchError.
  assert.throws(() => reconcileDispatchFeedback(patched, "current", {
    ...live, revision: 3, partsRevision: 4,
    partsPatch: { base: 1, length: 2, upserts: [{ index: 0, part: updatedPart }] },
  }), PartsPatchMismatchError);
});
