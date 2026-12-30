import assert from "node:assert/strict";
import { test } from "node:test";
import { Store, type FreezeContext } from "./store.ts";
import { externalHandoffDigestInput, formatExternalHandoffPrompt, normalizeExternalHandoff } from "../handoff.ts";
import type { SessionForkPoint } from "../tools/adapter.ts";
import type { ContextHistory } from "../memory/types.ts";
const scope = "scope";
const parent = { id: "parent", scope };
const access = () => ({ scope });

function point(cursorId: string, boundary: SessionForkPoint["boundary"], messageId = cursorId): SessionForkPoint {
  const position = boundary === "before" ? "before" : "after";
  return { cursorId, position, boundary, canFork: true, anchor: {
    type: boundary === "before" ? "user_message" : "agent_message", position, messageId,
  } };
}

const snapshot = normalizeExternalHandoff({
  kind: "external",
  source: {
    workstationUuid: "31eb0fc2-9397-4025-9510-9b06778b12a9",
    projectId: "source-project", taskId: "source-task", assignmentId: "source-assignment", resultId: "source-result",
    label: "来源 A",
  },
  quote: { text: "引用乙𠮷", objective: "材料原始目标", range: { start: 1, end: 6 } },
  evidence: { text: "diff 证据 A" },
});

function freezeFor(text: string, observe?: (history?: ContextHistory[]) => void): FreezeContext {
  return draft => {
    observe?.(draft.history);
    return { compiledPrompt: draft.prompt, previewDigest: "digest",
      manifest: {
        mode: draft.mode, enabled: true, included: text ? [{ id: text, title: text, scope: "global", layer: "L1",
          trust: "user_explicit", evidenceRefs: [], tokens: 1, etag: text }] : [],
        warnings: [],
        memoryTokenBudget: 100, memoryTokens: 1, protectedBytes: 0,
      } };
  };
}

test("外部材料仅进入首轮提示词和冻结材料详情，后续新开会话不自动携带旧材料", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const create = () => ({ status: 201, body: store.createTask("destination", "codex", "新任务目标", undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, snapshot) });
  const receipt = store.command("owner", "original", "/api/tasks", externalHandoffDigestInput({ material: snapshot }) as object, create);
  const { taskId, assignmentId } = receipt.body as { taskId: string; assignmentId: string };
  const detail = store.taskDetail(taskId);
  assert.equal(detail.objective, "新任务目标");
  assert.deepEqual(detail.assignments[0].externalHandoff, snapshot);
  assert.deepEqual(store.taskBodies(taskId, [assignmentId]).bodies[0].externalHandoff, snapshot);
  assert.equal(store.taskDetail(taskId, undefined, undefined, { includeBodies: false }).assignments[0].externalHandoff, undefined);
  const claimed = store.claim()!;
  assert.equal(claimed.assignmentId, assignmentId);
  assert.equal(store.prompt(claimed, detail.objective), formatExternalHandoffPrompt("新任务目标", snapshot));
  store.succeed(assignmentId, "目标答复");
  store.enqueue(taskId, "codex", "后续新开", null);
  assert.doesNotMatch(store.prompt(store.claim()!, detail.objective), /diff 证据 A|材料原始目标|引用乙/);
  const same = { ...snapshot, quote: { range: snapshot.quote.range, objective: snapshot.quote.objective, text: snapshot.quote.text } };
  assert.deepEqual(store.command("owner", "original", "/api/tasks", externalHandoffDigestInput({ material: same }) as object, create).body, receipt.body);
  assert.throws(() => store.command("owner", "original", "/api/tasks",
    externalHandoffDigestInput({ material: { ...snapshot, evidence: { text: "diff 证据 B" } } }) as object, create), /请求标识已用于不同操作/);
  assert.throws(() => store.enqueue(taskId, "codex", "错误附带", null,
    undefined, undefined, undefined, undefined, undefined, { externalHandoff: snapshot }), /新任务/);
  assert.equal(store.previewDispatch({ projectId: "destination" }, "codex", "新任务目标", null, undefined,
    undefined, undefined, { externalHandoff: snapshot, freezeContext: freezeFor("") }).compiledPrompt,
    formatExternalHandoffPrompt("新任务目标", snapshot));
});

test("外部材料严格验证选段、独立证据限制和整体长度", () => {
  assert.throws(() => normalizeExternalHandoff({ ...snapshot, quote: { ...snapshot.quote, range: { start: 1, end: 2 } } }), /范围/);
  assert.throws(() => normalizeExternalHandoff({ ...snapshot, evidence: { text: "大".repeat(11000) } }), /长度/);
  assert.throws(() => normalizeExternalHandoff({ ...snapshot, quote: { text: "大".repeat(45000) } }), /长度/);
  assert.throws(() => normalizeExternalHandoff({ ...snapshot, source: { ...snapshot.source, token: "secret" } }), /格式/);
});

test("父结果冻结后队列仍被占用，后续反馈与异常核验保留唯一父结果", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("p", "codex", "父", { sessionId: "parent", resumeFromAssignmentId: null, scope });
  store.claim(true);
  store.setExecutionSession(assignmentId, "parent", scope);
  store.setPid(assignmentId, 123);
  store.setRunning(assignmentId);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: "exec" });
  const before = { parts: [], subagents: [{ childKey: "a", state: "idle", text: "已完成 A" }] } as any;
  store.saveProcessFeedback(assignmentId, before);
  store.succeed(assignmentId, "父答复", parent, undefined, undefined, undefined, undefined,
    undefined, true, undefined, undefined, undefined, undefined, [], true);
  const delivered = store.taskDetail(taskId).assignments[0];
  assert.equal(delivered.state, "running");
  assert.equal(delivered.result?.text, "父答复");
  assert.equal(delivered.processFeedback?.hasProcess, false);
  assert.equal(delivered.processFeedback?.parts, undefined);
  assert.equal(typeof delivered.processFeedback?.partsVersion, "string");
  assert.deepEqual(delivered.processFeedback?.subagents, before.subagents);
  assert.deepEqual(store.processParts(taskId, assignmentId).parts, []);
  store.succeed(assignmentId, "迟到的重复父回复", parent);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "running");
  assert.equal(store.taskDetail(taskId).assignments[0].result?.text, "父答复");
  const queued = store.enqueue(taskId, "codex", "等后台", null, { sessionId: "parent", resumeFromAssignmentId: null, scope });
  assert.equal(store.claim(), undefined, "不得在后台子工作仍占有会话时领取同会话任务");
  const after = { parts: [], subagents: [{ childKey: "a", state: "idle", text: "已完成 A" },
    { childKey: "b", state: "disconnected", text: "部分 B" }] } as any;
  store.fail(assignmentId, "连接中断", true, undefined, undefined, "interrupted", false, undefined, undefined, after);
  assert.equal(store.taskDetail(taskId).assignments[0].state, "needs_check");
  assert.equal(store.claim(), undefined);
  assert.ok(store.finishCheckedExecution(store.checkedExecutions(assignmentId)[0]));
  store.finishDeliveredExecution(assignmentId, after);
  const settled = store.taskDetail(taskId).assignments[0];
  assert.equal(settled.state, "succeeded");
  assert.deepEqual(settled.result, delivered.result);
  assert.equal(settled.processFeedback?.hasProcess, false);
  assert.equal(settled.processFeedback?.parts, undefined);
  assert.notEqual(settled.processFeedback?.partsVersion, delivered.processFeedback?.partsVersion);
  assert.deepEqual(settled.processFeedback?.subagents, after.subagents);
  assert.equal(store.claim()?.assignmentId, queued.assignmentId);
});

test("同轮多个游标各自计算记忆边界，撤回或完整回放更新不修改已入队的分支截止点", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("p", "codex", "第一轮", undefined, undefined, undefined,
    undefined, undefined, freezeFor("A"));
  store.claim();
  store.recordPromptAttempt(t1.assignmentId);
  store.succeed(t1.assignmentId, "第一轮答复", parent, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("a-end", "after")]);
  const t2 = store.enqueue(t1.taskId, "codex", "第二轮", null, { sessionId: "parent", resumeFromAssignmentId: t1.assignmentId, scope },
    undefined, undefined, undefined, undefined, { freezeContext: freezeFor("B") });
  store.claim();
  store.recordPromptAttempt(t2.assignmentId);
  const begin = point("b-start", "before"), middle = point("b-part", "during"), end = point("b-end", "after");
  store.succeed(t2.assignmentId, "第二轮答复", parent, undefined, undefined, undefined,
    undefined, undefined, true, undefined, undefined, undefined, undefined, [begin, middle, end]);

  const inherited = (cursorId: string) => {
    let history: ContextHistory[] | undefined;
    const resume = { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t2.assignmentId, forkCursorId: cursorId, scope };
    const fork = store.enqueue(t1.taskId, "codex", cursorId, null, resume, undefined, undefined, undefined, undefined,
      { freezeContext: freezeFor("", value => history = value) });
    return { fork, history };
  };
  const before = inherited(begin.cursorId);
  assert.deepEqual(before.history?.map(x => [x.included[0].id, x.uncertain]), [["A", false]]);
  const during = inherited(middle.cursorId);
  assert.deepEqual(during.history?.map(x => [x.included[0].id, x.uncertain]), [["A", false], ["B", true]]);
  const after = inherited(end.cursorId);
  assert.deepEqual(after.history?.map(x => [x.included[0].id, x.uncertain]), [["A", false], ["B", false]]);
  const details = store.taskDetail(t1.taskId, access, access);
  assert.deepEqual(details.assignments[1].forkPoints, [begin, middle, end]);
  assert.equal(details.assignments[2].forkDeliveredFromAssignmentId, t2.assignmentId);
  assert.equal(details.assignments[2].forkFromAssignmentId, before.fork.assignmentId);
  store.recordForkPoints(t2.assignmentId, "parent", [{ ...middle, canFork: false }]);
  assert.throws(() => inherited(middle.cursorId), /匹配游标/);
  assert.equal(store.invalidateForkPoint(t2.assignmentId, begin.cursorId), true);
  assert.equal(store.invalidateForkPoint(t2.assignmentId, begin.cursorId), false);
  assert.throws(() => inherited(begin.cursorId), /匹配游标/);
  store.recordForkPoints(t2.assignmentId, "parent", [point(end.cursorId, "before", "new-anchor")], { replace: true });
  assert.throws(() => inherited(begin.cursorId), /匹配游标/);
  const effectiveRoot = store.forkAttempt(before.fork.assignmentId);
  assert.equal(effectiveRoot, undefined);
  store.beginFork(after.fork.assignmentId, after.fork.assignmentId);
  // Failure/retry derives the pre-existing immutable branch cutoff, not the current cursor set.
  assert.equal(store.assignmentSession(after.fork.assignmentId)?.forkCursorId, end.cursorId);
  assert.throws(() => store.recordForkPoints(t2.assignmentId, "other-session", []), /找不到/);
});

test("分支再分叉以旧分支冻结边界为准，旧单值游标可兼容重试", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("p", "codex", "原轮", undefined, undefined, undefined, undefined, undefined, freezeFor("A"));
  store.claim();
  store.recordPromptAttempt(t1.assignmentId);
  store.succeed(t1.assignmentId, "原轮答复", parent, undefined, undefined, undefined, undefined, undefined,
    true, undefined, undefined, undefined, { cursorId: "legacy-end", position: "after" });
  assert.equal(store.taskDetail(t1.taskId, access, access).assignments[0].canCursorFork, true);
  const t2 = store.enqueue(t1.taskId, "codex", "原会话后续", null,
    { sessionId: "parent", resumeFromAssignmentId: t1.assignmentId, scope }, undefined, undefined, undefined, undefined,
    { freezeContext: freezeFor("B") });
  store.claim();
  store.recordPromptAttempt(t2.assignmentId);
  store.succeed(t2.assignmentId, "未继承的答复", parent);
  const resume = { sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: t1.assignmentId, forkCursorId: "legacy-end", scope };
  const branch = store.enqueue(t1.taskId, "codex", "第一次分叉", null, resume, undefined, undefined, undefined, undefined, {
    freezeContext: freezeFor("C", history => assert.deepEqual(history?.flatMap(x => x.included.map(i => i.id)), ["A"])),
  });
  store.claim();
  // 完整重放改变游标后的模型位置。原派发已接受的截止点保持不变。
  assert.equal(store.invalidateForkPoint(t1.assignmentId, "legacy-end"), true);
  assert.throws(() => store.enqueue(t1.taskId, "codex", "已失效", null, resume), /匹配游标/);
  store.recordForkPoints(t1.assignmentId, "parent", [point("legacy-end", "before")], { replace: true });
  store.beginFork(branch.assignmentId, branch.assignmentId);
  store.recordFork(branch.assignmentId, branch.assignmentId, "child");
  store.recordPromptAttempt(branch.assignmentId);
  store.succeed(branch.assignmentId, "分支答复", { id: "child", scope }, undefined, undefined, undefined, undefined, undefined,
    true, undefined, undefined, undefined, undefined, [point("child-end", "after")]);
  let nestedHistory: ContextHistory[] | undefined;
  store.enqueue(t1.taskId, "codex", "第二次分叉", null,
    { ...resume, forkFromAssignmentId: branch.assignmentId, forkCursorId: "child-end" },
    undefined, undefined, undefined, undefined, { freezeContext: freezeFor("", history => nestedHistory = history) });
  assert.deepEqual(nestedHistory?.flatMap(x => x.included.map(i => i.id)).sort(), ["A", "C"]);
});

test("只读补查不以缺席撤销，完整回放重建已换锚点的游标且不污染其他会话", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const t1 = store.createTask("p", "codex", "first");
  store.claim();
  store.succeed(t1.assignmentId, "abc", parent, undefined, undefined, [{id:"acp:m1",start:0,end:3}],
    undefined, undefined, true, undefined, undefined, undefined, undefined, [point("retained", "after", "m1")]);
  const t2 = store.enqueue(t1.taskId, "codex", "other session", null);
  store.claim();
  store.succeed(t2.assignmentId, "other", { id:"other",scope }, undefined, undefined, undefined, undefined, undefined,
    true, undefined, undefined, undefined, undefined, [point("retained", "after", "m1")]);
  assert.deepEqual(store.reconcileForkHistory(t1.taskId, "codex", "parent", { scope }, [], false, t1.assignmentId)
    .map(p=>p.cursorId), ["retained"]);
  const backfill = store.reconcileForkHistory(t1.taskId, "codex", "parent", { scope },
    [point("later", "after", "m1")], false, t1.assignmentId);
  assert.equal(backfill.length, 2);
  assert.throws(() => store.reconcileForkHistory(t1.taskId, "codex", "other", { scope },
    [], false, t1.assignmentId), /归属/);
  store.reconcileForkHistory(t1.taskId, "codex", "parent", { scope }, [point("later", "after", "new-id")], true);
  const detail = store.taskDetail(t1.taskId, access, access);
  assert.deepEqual(detail.assignments[0].forkPoints, [point("later", "after", "new-id")]);
  assert.deepEqual(detail.assignments[1].forkPoints, [point("retained", "after", "m1")]);
  store.revokeSessionCursor(t1.taskId, "codex", "parent", { scope }, "later");
  assert.equal(store.taskDetail(t1.taskId, access, access).assignments[0].canCursorFork, undefined);
});

test("交接首轮运行后才能向实际会话续排，核对工具、范围和默认目标", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("p", "codex", "旧会话");
  store.claim();
  store.succeed(assignmentId, "交接内容", parent);
  const source = store.taskDetail(taskId).assignments[0].result!.resultId;
  const active = store.enqueue(taskId, "codex", "交接", source).assignmentId;
  const resume = { scope, sessionId: null, resumeFromAssignmentId: active };
  const detail = () => store.taskDetail(taskId, undefined, access);
  assert.equal(store.claim()?.assignmentId, active);
  store.setExecutionSession(active, "handoff", scope);
  assert.equal(detail().assignments[1].canQueueResume, undefined);
  assert.throws(() => store.enqueue(taskId, "codex", "尚未运行", null, resume), { status: 400 });
  store.setRunning(active);
  const snapshot = detail();
  assert.equal(snapshot.assignments[1].canQueueResume, true);
  assert.equal(snapshot.assignments[1].canResume, false);
  assert.equal(store.recentResumeMatches(taskId, snapshot.resumeVersion, "codex", active, access), true);
  assert.equal(store.recentResumeMatches(taskId, snapshot.resumeVersion, "codex", assignmentId, access), false);
  assert.throws(() => store.enqueue(taskId, "codex", "目录已变", null, { ...resume, scope: "other" }), { status: 400 });
  assert.throws(() => store.enqueue(taskId, "claude", "工具已变", null, resume), { status: 400 });
  const queued = store.enqueue(taskId, "codex", "跟进", null, resume);
  assert.equal(detail().assignments[2].targetSessionId, "handoff");
  assert.equal(store.claim(), undefined);
  assert.equal(store.hasDeliveredResumeSession(taskId, "codex", "handoff", { scope }), false);
  store.succeed(active, "首轮结果", { id: "handoff", scope });
  assert.equal(store.hasDeliveredResumeSession(taskId, "codex", "handoff", { scope }), true);
  assert.equal(store.claim()?.assignmentId, queued.assignmentId);
});

test("续聊排队等待的轮次停止后，仍可使用同一会话的交付历史", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const session = { id: "native", scope: "previous-scope" };
  const first = store.createTask("p", "codex", "第一轮");
  store.claim();
  store.succeed(first.assignmentId, "已交付", session);

  const scopes = { scope, previousScopes: [session.scope] };
  const active = store.enqueue(first.taskId, "codex", "第二轮", null,
    { ...scopes, sessionId: null, resumeFromAssignmentId: first.assignmentId });
  store.claim();
  store.setExecutionSession(active.assignmentId, session.id, scope);
  store.setRunning(active.assignmentId);
  const queued = store.enqueue(first.taskId, "codex", "第三轮", null,
    { ...scopes, sessionId: null, resumeFromAssignmentId: active.assignmentId });
  store.fail(active.assignmentId, "手动停止", false, undefined, undefined, "interrupted");

  assert.equal(store.claim()?.assignmentId, queued.assignmentId);
  assert.equal(store.assignmentSession(queued.assignmentId)?.requestedSessionId, session.id);
  assert.equal(store.hasDeliveredResumeSession(first.taskId, "codex", session.id, scopes), true);
  assert.equal(store.hasDeliveredResumeSession(first.taskId, "codex", session.id, { scope }), false);
  assert.equal(store.hasDeliveredResumeSession(first.taskId, "claude", session.id, scopes), false);
  assert.equal(store.hasDeliveredResumeSession(first.taskId, "codex", "other", scopes), false);
  assert.equal(store.hasDeliveredResumeSession("other-task", "codex", session.id, scopes), false);
});
