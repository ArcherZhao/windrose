import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "./store.ts";

test("显式收集的候选随结果保存，过期不影响已冻结材料或幂等回执", async t => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-candidates-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "workstation.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "目标", undefined, undefined, undefined, undefined, true);
  const candidates = { candidates: [{ id: "diff-1", path: "example", text: "固定修改" }], truncated: true };
  store.succeed(assignmentId, "原答复", undefined, undefined, undefined, undefined, candidates);
  const resultId = store.taskDetail(taskId).assignments[0].result!.resultId;
  const other = store.createTask("project", "codex", "其他任务");
  store.succeed(other.assignmentId, "其他答复", undefined, undefined, undefined, undefined, candidates);
  const otherResultId = store.taskDetail(other.taskId).assignments[0].result!.resultId;
  store.close();
  store = new Store(path);
  const retained = store.materialCandidates(taskId, resultId);
  assert.deepEqual(retained?.candidates, candidates.candidates);
  assert.equal(retained?.truncated, true);
  assert.ok(Date.parse(retained!.expiresAt) > Date.now());
  assert.equal(store.materialCandidates(other.taskId, otherResultId), undefined);
  assert.equal(store.materialCandidates(other.taskId, resultId), undefined);
  const material = { candidateIds: ["diff-1"] };
  const action = () => ({ status: 201, body: store.enqueue(taskId, "codex", "引用内容", resultId,
    undefined, undefined, undefined, undefined, undefined, { material }) });
  const command = (key: string) => store.command("owner", key, "/assignments/material", material, action);
  const { body } = command("original-key");
  store.pruneMaterialCandidates(Date.parse(retained!.expiresAt));
  assert.equal(store.materialCandidates(taskId, resultId), undefined);
  const replay = command("original-key");
  assert.equal(replay.status, 201);
  assert.deepEqual(replay.body, body);
  assert.throws(() => command("new-key"), /工具差异片段已失效/);
  assert.match(store.material(taskId, String(body.assignmentId))!.text, /固定修改/);
  assert.equal(store.taskDetail(taskId).assignments[0].result!.text, "原答复");
});

test("材料容量淘汰较早候选组，保留原结果", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const settled = [];
  for (let index = 0; index <= 128; index++) {
    const { taskId, assignmentId } = store.createTask("project", "codex", "目标", undefined, undefined, undefined, undefined, true);
    store.succeed(assignmentId, "原答复", undefined, undefined, undefined, undefined, {
      candidates: [{ id: `diff-${index}`, path: "example", text: "修改" }], truncated: false,
    });
    settled.push({ taskId, resultId: store.taskDetail(taskId).assignments[0].result!.resultId });
  }
  const [first, next] = settled;
  assert.equal(store.materialCandidates(first.taskId, first.resultId), undefined);
  assert.equal(store.taskDetail(first.taskId).assignments[0].result!.text, "原答复");
  assert.equal(store.materialCandidates(next.taskId, next.resultId)?.candidates[0].id, "diff-1");
});

test("核对旧执行停止或取消排队后，可按原来源和范围复用固定材料", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
  store.succeed(assignmentId, "原答复");
  const resultId = store.taskDetail(taskId).assignments[0].result!.resultId;
  const range = { start: 0, end: 2 };
  const enqueue = (material: { text: string } | { reuseFromAssignmentId: string }) =>
    store.enqueue(taskId, "codex", "交接", resultId, undefined, undefined, undefined, undefined, range, { material });

  for (const note of [undefined, "本机确认已停止"]) {
    const stopped = enqueue({ text: "固定材料" });
    assert.equal(store.claim(true)?.assignmentId, stopped.assignmentId);
    store.recordExecutionCheckpoint(stopped.assignmentId, { executionToken: "test-execution-token" });
    store.fail(stopped.assignmentId, "暂无法确认退出", true);
    store.requestCheckedExecutionStop(stopped.assignmentId);
    const checked = store.checkedExecutions(stopped.assignmentId)[0];
    assert.ok(store.finishCheckedExecution(checked, note));
    assert.equal(store.requestCheckedExecutionStop(stopped.assignmentId).status, 200);
    assert.equal(store.taskDetail(taskId).assignments.find(item => item.assignmentId === stopped.assignmentId)?.state, "interrupted");
    assert.throws(() => store.enqueue(taskId, "codex", "交接", resultId, undefined, undefined, undefined, undefined,
      { start: 1, end: 2 }, { material: { reuseFromAssignmentId: stopped.assignmentId } }), /失败派发的材料与当前交接来源不一致/);
    const retried = enqueue({ reuseFromAssignmentId: stopped.assignmentId });
    assert.deepEqual(store.material(taskId, retried.assignmentId), store.material(taskId, stopped.assignmentId));
    store.cancelQueued(retried.assignmentId);
    // A cancelled queue entry never ran; its instruction returns to the composer with the same material.
    assert.throws(() => store.enqueue(taskId, "codex", "交接", resultId, undefined, undefined, undefined, undefined,
      { start: 1, end: 2 }, { material: { reuseFromAssignmentId: retried.assignmentId } }), /失败派发的材料与当前交接来源不一致/);
    const resent = enqueue({ reuseFromAssignmentId: retried.assignmentId });
    assert.deepEqual(store.material(taskId, resent.assignmentId), store.material(taskId, stopped.assignmentId));
    store.cancelQueued(resent.assignmentId);
    assert.throws(() => store.requestCheckedExecutionStop(retried.assignmentId), /派发当前未执行/);
  }
});

test("执行检查点不刷新任务版本，重启后保留已知阶段和发送状态", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
  store.claim();
  store.setPid(assignmentId, 123);
  const version = store.taskVersion(taskId);
  store.recordExecutionCheckpoint(assignmentId, { stage: "running", promptAttempted: true });
  store.recordExecutionCheckpoint(assignmentId, { stage: "finishing", stopReason: "end_turn" });
  assert.equal(store.taskVersion(taskId), version);
  store.recover();
  store.recordExecutionCheckpoint(assignmentId, { stage: "starting" });
  const assignment = store.taskDetail(taskId).assignments[0];
  assert.equal(assignment.state, "needs_check");
  assert.equal(assignment.executionCheckpoint?.stage, "finishing");
  assert.equal(assignment.executionCheckpoint?.promptAttempted, true);
  assert.equal(assignment.executionCheckpoint?.stopReason, "end_turn");
  assert.equal(assignment.executionCheckpoint?.pid, 123);
  assert.match(assignment.executionCheckpoint!.processGroupStatus, /^(exists|missing|unknown)$/);
});

test("队列和总览按同工具同原生会话显示占用，保留待核对链接及降级", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const parentScope = { sessionId: "native-session", resumeFromAssignmentId: null, scope: "parent-scope" };
  const otherScope = { ...parentScope, scope: "other-scope" };
  const projects = ["alpha", "beta"];
  const original = store.createTask("alpha", "codex", "占用派发", parentScope);
  assert.equal(store.claim()?.assignmentId, original.assignmentId);
  const queued = store.createTask("beta", "codex", "等待派发", otherScope);
  const unrelated = [
    store.createTask("beta", "hermes", "相同会话名、不同工具", otherScope),
    store.createTask("beta", "codex", "相同工具、不同会话", { ...otherScope, sessionId: "other-session" }),
    store.createTask("beta", "codex", "新会话"),
  ];
  function verify(expectedState?: "starting" | "running" | "needs_check", occupant = original) {
    const bootstrap = store.queueSummary().head;
    const overview = store.overview({ section: "active" }, projects).sections.active!.items;
    for (const items of [bootstrap, overview]) {
      const item = items.find(entry => entry.assignmentId === queued.assignmentId);
      assert.ok(item);
      if (expectedState === "needs_check") {
        assert.equal(item.activeSessionOccupant, undefined);
        assert.equal(item.blockerTaskId, occupant.taskId);
        assert.equal(item.blockerAssignmentId, occupant.assignmentId);
      } else {
        assert.equal(item.blockerTaskId, undefined);
        assert.equal(item.blockerAssignmentId, undefined);
        assert.deepEqual(item.activeSessionOccupant, expectedState ? { ...occupant, state: expectedState } : undefined);
      }
      for (const task of unrelated) {
        const match = items.find(entry => entry.assignmentId === task.assignmentId);
        assert.ok(match);
        assert.equal(match.activeSessionOccupant, undefined);
        assert.equal(match.blockerAssignmentId, undefined);
      }
    }
  }
  verify("starting");
  store.recordExecutionCheckpoint(original.assignmentId, { executionToken: "original-token" });
  store.setExecutionSession(original.assignmentId, parentScope.sessionId, parentScope.scope);
  store.setRunning(original.assignmentId);
  verify("running");
  // A legacy record only has the requested session ID and still takes precedence.
  const legacy = store.createTask("alpha", "codex", "旧的待核对派发", parentScope);
  store.fail(legacy.assignmentId, "执行结果未知", true);
  verify("needs_check", legacy);
  assert.throws(() => store.requestCheckedExecutionStop(legacy.assignmentId), /没有可验证的进程归属/);
  // Stand in for a historical record resolved by the old route before the upgrade.
  store.memoryWriteDatabase().prepare("UPDATE assignments SET state = 'interrupted', resolution = '已核对' WHERE id = ?")
    .run(legacy.assignmentId);
  verify("running");
  store.recover();
  verify("needs_check");
  store.finishCheckedExecution(store.checkedExecutions(original.assignmentId)[0]!);
  verify();
  assert.equal(store.sessionTelemetry("alpha", "codex", parentScope.scope, parentScope.sessionId).telemetry?.contextInvalidated, true);
});

test("恢复只释放明确未启动的轮次，未知旧记录保留核对", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const beforeLaunch = store.createTask("project", "codex", "启动前中断");
  const afterLaunch = store.createTask("project", "codex", "开始启动后中断");
  const legacy = store.createTask("project", "codex", "未记录启动阶段");
  assert.equal(store.claim(true)?.assignmentId, beforeLaunch.assignmentId);
  assert.equal(store.claim(true)?.assignmentId, afterLaunch.assignmentId);
  store.recordExecutionCheckpoint(afterLaunch.assignmentId, { executionToken: "known" });
  assert.equal(store.claim()?.assignmentId, legacy.assignmentId);
  store.recover();

  const interrupted = store.taskDetail(beforeLaunch.taskId).assignments[0];
  assert.equal(interrupted.state, "failed");
  assert.equal(interrupted.error, "工作机在启动工具前中断");
  assert.equal(store.taskDetail(afterLaunch.taskId).assignments[0].state, "needs_check");
  assert.equal(store.taskDetail(legacy.taskId).assignments[0].state, "needs_check");
});

test("停止意图与回执同事务落库，进入待核对后保留启动及后代身份", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
  assert.equal(store.claim(true)?.assignmentId, assignmentId);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: "test-execution-token" });
  const credentials = { uid: 501, effectiveUid: 501 };
  const root = { ...credentials, pid: 100, group: 100, boot: "boot", started: "10" };
  store.setPid(assignmentId, root.pid, root);
  store.setRunning(assignmentId);
  const stop = () => store.command("owner", "stop-key", "/stop", {}, () => {
    store.recordLiveStop(assignmentId);
    return { status: 202, body: { assignmentId, taskId } };
  });
  assert.equal(stop().status, 202);
  const child = { ...credentials, pid: 101, group: 101, boot: "boot", started: "11" };
  const laterChild = { ...credentials, pid: 102, group: 102, boot: "boot", started: "12" };
  const finalChild = { ...credentials, pid: 103, group: 103, boot: "boot", started: "13" };
  store.replaceExecutionProcesses(assignmentId, "test-execution-token", "active", [child]);
  store.fail(assignmentId, "暂无法确认退出", true, undefined, "finishing", "failed", false, undefined,
    undefined, undefined, false, [child, finalChild]);
  assert.equal(stop().status, 202);
  const checked = store.checkedExecutions(assignmentId)[0];
  assert.equal(checked.stopRequested, 1);
  assert.deepEqual(checked.rootIdentity, root);
  assert.deepEqual(checked.observedProcesses, [child, finalChild]);
  store.replaceExecutionProcesses(checked.assignmentId, checked.executionToken, "needs_check", [child, finalChild, laterChild]);
  store.reportCheckedExecutionError(assignmentId, "暂时不可读");
  store.recover();
  assert.equal(store.checkedExecutions(assignmentId)[0].stopRequested, 1);
  assert.deepEqual(store.checkedExecutions(assignmentId)[0].observedProcesses, [child, finalChild, laterChild]);
  assert.ok(store.finishCheckedExecution(checked));
  assert.equal(store.taskDetail(taskId).assignments[0].state, "interrupted");
});

test("评估完整替换观察记录，旧阶段及旧执行标识不能覆盖", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { assignmentId } = store.createTask("project", "codex", "核对执行");
  store.claim(true);
  const token = "test-opaque-upgrade";
  store.recordExecutionCheckpoint(assignmentId, { executionToken: token });
  const opaque = { pid: 101, group: 100, started: "", blockingOnly: true as const };
  const verified = { pid: 101, group: 100, started: "11", boot: "boot", uid: 501, effectiveUid: 501 };
  store.replaceExecutionProcesses(assignmentId, token, "active", [opaque]);
  store.replaceExecutionProcesses(assignmentId, token, "active", [verified]);
  store.fail(assignmentId, "旧执行待核对", true, undefined, "finishing", "failed", false, undefined,
    undefined, undefined, false, [verified]);
  const saved = store.checkedExecutions(assignmentId)[0].observedProcesses;
  assert.deepEqual(saved, [verified]);
  assert.throws(() => store.replaceExecutionProcesses(assignmentId, token, "active", [opaque]), /核对阶段/);
  assert.throws(() => store.replaceExecutionProcesses(assignmentId, "old-token", "needs_check", []), /执行标识/);
  store.replaceExecutionProcesses(assignmentId, token, "needs_check", []);
  assert.deepEqual(store.checkedExecutions(assignmentId)[0].observedProcesses, []);
});

test("停止意图在工具启动前崩溃后仍归入主动停止", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
  store.claim(true);
  store.recordLiveStop(assignmentId);
  store.recover();
  assert.equal(store.taskDetail(taskId).assignments[0].state, "interrupted");
});

test("紧凑详情保留完整轮次和结果索引，按需读取深链正文和最新失败原因", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "旧派发");
  const oldText = "🚢".repeat(150_000);
  const evidence = { files: ["src/old.ts"], tests: [{ label: "pnpm test", status: "completed" as const }], truncated: false };
  store.succeed(assignmentId, oldText, undefined, undefined, evidence);
  const resultId = store.taskDetail(taskId).assignments[0].result!.resultId;
  for (let index = 0; index < 30; index++) {
    const { assignmentId } = store.enqueue(taskId, "codex", `派发 ${index}`, null);
    store.succeed(assignmentId, "答复", undefined, undefined, undefined, [{ id: "first", start: 0, end: 2 }]);
  }
  const failed = store.enqueue(taskId, "codex", "稍后失败", null);
  const detail = store.taskDetail(taskId, undefined, undefined, { anchorId: resultId });
  assert.equal(detail.view, "compact");
  assert.equal(detail.assignments.length, 32);
  const old = detail.assignments[0];
  assert.equal(old.turn, 1);
  assert.equal(old.bodiesLoaded, false);
  assert.deepEqual(old.result, { resultId });
  assert.equal(old.instruction, undefined);
  assert.equal(old.deliveryEvidence, null);
  assert.equal(detail.assignments[30].bodiesLoaded, true);
  assert.equal(detail.assignments[30].result?.messageBoundaries?.[0].id, "first");
  const oldestSmall = detail.assignments[1];
  assert.equal(oldestSmall.bodiesLoaded, false);
  assert.equal(store.taskDetail(taskId, undefined, undefined, { anchorId: oldestSmall.result!.resultId })
    .assignments[1].result?.text, "答复");
  const read = store.taskBodies(taskId, [assignmentId, failed.assignmentId]);
  assert.equal(read.version, detail.version);
  assert.deepEqual(read.bodies, [{ assignmentId, instruction: "旧派发", error: null,
    result: { resultId, text: oldText }, deliveryEvidence: evidence }]);
  const other = store.createTask("project", "codex", "其他任务");
  assert.deepEqual(store.taskBodies(taskId, [other.assignmentId]).bodies, []);
  store.fail(failed.assignmentId, "已失败", false);
  const latest = store.taskBodies(taskId, [failed.assignmentId]);
  assert.notEqual(latest.version, read.version);
  assert.equal(latest.bodies[0].error, "已失败");
  assert.equal(store.taskDetail(taskId).assignments[0].result!.text, oldText);
  assert.deepEqual(store.taskDetail(taskId).assignments[0].deliveryEvidence, evidence);
});

test("超时停止意图转入待核对后结算为失败，手动停止优先", t => {
  for (const manual of [false, true]) {
    const store = new Store(":memory:");
    t.after(() => store.close());
    const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
    store.claim(true);
    store.recordExecutionCheckpoint(assignmentId, { executionToken: assignmentId });
    store.recordTimeoutStop(assignmentId);
    if (manual) store.recordLiveStop(assignmentId);
    store.recordTimeoutStop(assignmentId);
    store.fail(assignmentId, "工具执行超时", true);
    assert.ok(store.checkedExecutions(assignmentId)[0].stopRequested);
    assert.ok(store.finishCheckedExecution({ assignmentId, executionToken: assignmentId }));
    assert.equal(store.taskDetail(taskId).assignments[0].state, manual ? "interrupted" : "failed");
  }
});

test("超时停止意图写入失败时，转入待核对的结算事务补写停止意图", t => {
  for (const manual of [false, true]) {
    const store = new Store(":memory:");
    t.after(() => store.close());
    const { taskId, assignmentId } = store.createTask("project", "codex", "目标");
    store.claim(true);
    store.recordExecutionCheckpoint(assignmentId, { executionToken: assignmentId });
    if (manual) store.recordLiveStop(assignmentId);
    // The adapter's recordTimeoutStop never committed.
    store.fail(assignmentId, "工具执行超时", true, undefined, undefined, "failed", false, undefined, undefined, undefined,
      false, undefined, true);
    assert.ok(store.checkedExecutions(assignmentId)[0].stopRequested, "恢复器须继续停止旧执行");
    assert.ok(store.finishCheckedExecution({ assignmentId, executionToken: assignmentId }));
    assert.equal(store.taskDetail(taskId).assignments[0].state, manual ? "interrupted" : "failed");
  }
});

test("ACP v2 明确拒绝的回执在服务重启和进程核对后仍可核实", async t => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-acp-rejection-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "service.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "指令");
  assert.equal(store.claim(true)?.assignmentId, assignmentId);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: "test-token" });
  store.recordAcpVersion(assignmentId, 2);
  store.recordPromptAttempt(assignmentId, null, "session");
  store.recordPromptRejected(assignmentId, -32602, "不支持指定参数");
  store.fail(assignmentId, "暂无法确认退出", true);
  store.close();
  store = new Store(path);
  store.recover();
  assert.ok(store.finishCheckedExecution(store.checkedExecutions(assignmentId)[0]!));
  const detail = store.taskDetail(taskId).assignments[0];
  assert.equal(detail.state, "failed");
  assert.equal(detail.acpVersion, 2);
  assert.equal(detail.promptSessionId, "session");
  assert.equal(detail.promptRejectedCode, -32602);
  assert.equal(detail.promptRejectedReason, "不支持指定参数");
  assert.match(detail.error!, /-32602.*不支持指定参数/);
  assert.doesNotMatch(detail.error!, /结果未知/);
});

test("ACP 重新启动工具时第二次 PID 不继承旧进程身份证据", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { assignmentId } = store.createTask("project", "codex", "目标");
  store.claim(true);
  store.recordExecutionCheckpoint(assignmentId, { executionToken: "token" });
  const root = { pid: 100, group: 100, uid: 501, effectiveUid: 501, boot: "boot", started: "10" };
  store.setPid(assignmentId, 100, root);
  store.replaceExecutionProcesses(assignmentId, "token", "active", [{ ...root, pid: 101 }]);
  store.setPid(assignmentId, 200);
  store.fail(assignmentId, "暂无法确认退出", true);
  const checked = store.checkedExecutions(assignmentId)[0]!;
  assert.equal(checked.pid, 200);
  assert.equal(checked.rootIdentity, null);
  assert.deepEqual(checked.observedProcesses, []);
});

test("ACP v2 进程核对保留已知终态并区分插入未知", async t => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-acp-terminal-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "service.sqlite");
  let store = new Store(path);
  t.after(() => store.close());
  const cases = [
    { terminal: "error", accepted: true, expected: /error/ },
    { terminal: "max_tokens", accepted: true, expected: /max_tokens/ },
    { terminal: "end_turn", accepted: true, expected: /end_turn/ },
    { terminal: undefined, accepted: true, expected: /已加入会话，运行结果未知/ },
    { terminal: undefined, accepted: false, expected: /指令是否加入会话未知/ },
    { terminal: "refusal", accepted: true, manual: true, expected: /已手动停止执行/ },
    { terminal: "error", accepted: true, crashed: true, expected: /error/ },
  ];
  const assignments = cases.map(item => {
    const { taskId, assignmentId } = store.createTask("project", "codex", "指令");
    assert.equal(store.claim(true)?.assignmentId, assignmentId);
    store.recordAcpVersion(assignmentId, 2);
    store.recordExecutionCheckpoint(assignmentId, { executionToken: assignmentId });
    store.recordPromptAttempt(assignmentId, null, "session-" + assignmentId);
    if (item.accepted) store.recordPromptAccepted(assignmentId, "user");
    if (item.terminal) store.recordExecutionCheckpoint(assignmentId, { stage: "finishing", stopReason: item.terminal });
    if (item.manual) store.recordLiveStop(assignmentId);
    if (!item.crashed) store.fail(assignmentId, "暂无法确认退出", true);
    return { ...item, taskId, assignmentId };
  });
  store.close();
  store = new Store(path);
  store.recover();
  for (const item of assignments) {
    assert.ok(store.finishCheckedExecution(store.checkedExecutions(item.assignmentId)[0]!));
    const detail = store.taskDetail(item.taskId).assignments[0];
    assert.equal(detail.state, item.manual ? "interrupted" : "failed");
    assert.match(detail.error!, item.expected);
    if (item.terminal) assert.doesNotMatch(detail.error!, /运行结果未知/);
    assert.equal(detail.executionCheckpoint, undefined);
  }
});

test("ACP v2 恢复核对区分尚未发送、发送意图已记录与缺少检查点", t => {
  for (const scenario of ["before_prompt", "attempted", "without_checkpoint", "sent"]) {
    const store = new Store(":memory:");
    t.after(() => store.close());
    const { taskId, assignmentId } = store.createTask("project", "codex", "指令");
    assert.equal(store.claim(scenario !== "without_checkpoint")?.assignmentId, assignmentId);
    store.recordAcpVersion(assignmentId, 2);
    if (scenario !== "without_checkpoint") {
      store.recordExecutionCheckpoint(assignmentId, { executionToken: assignmentId, stage: "creating_session" });
      if (scenario === "attempted") store.recordPromptAttempt(assignmentId, null);
      if (scenario === "sent") store.recordPromptSent(assignmentId);
    }
    store.recover();
    assert.ok(store.finishCheckedExecution(store.checkedExecutions(assignmentId)[0]!, "确认停止"));
    const detail = store.taskDetail(taskId).assignments[0];
    assert.equal(detail.state, "failed");
    assert.match(detail.error!, scenario === "before_prompt" ? /尚未发送指令/ : /指令是否加入会话未知/);
  }
});

test("取消排队的普通续聊保留 targetSessionId 供延迟取回，已开始中断或分叉取消不返回", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId: first } = store.createTask("project", "codex", "首轮");
  assert.equal(store.claim(true)?.assignmentId, first);
  store.succeed(first, "完成", { id: "session-keep", scope: "scope-a" },
    undefined, undefined, undefined, undefined, undefined, true, undefined, undefined, undefined,
    { cursorId: "after-1", position: "after" },
    [{ cursorId: "after-1", boundary: "after", canFork: true }]);

  // Active running round blocks session-keep so the plain resume stays queued.
  const { assignmentId: running } = store.enqueue(taskId, "codex", "占用中", null, {
    sessionId: "session-keep", scope: "scope-a", resumeFromAssignmentId: first,
  });
  assert.equal(store.claim(true)?.assignmentId, running);
  const { assignmentId: queued } = store.enqueue(taskId, "codex", "排队续聊", null, {
    sessionId: "session-keep", scope: "scope-a", resumeFromAssignmentId: null,
  });
  assert.equal(store.cancelQueued(queued)?.assignmentId, queued);

  // Stop the already-started round; started+interrupted must not expose targetSessionId.
  store.fail(running, "手动停止", false, undefined, undefined, "interrupted");

  // A cancelled cursor fork must not expose targetSessionId either.
  const { assignmentId: queuedFork } = store.enqueue(taskId, "codex", "排队分叉", null, {
    sessionId: "session-keep", scope: "scope-a", resumeFromAssignmentId: null,
    forkFromAssignmentId: first, forkCursorId: "after-1",
  });
  assert.equal(store.cancelQueued(queuedFork)?.assignmentId, queuedFork);

  const detail = store.taskDetail(taskId).assignments;
  const cancelledItem = detail.find(item => item.assignmentId === queued)!;
  const stoppedItem = detail.find(item => item.assignmentId === running)!;
  const cancelledFork = detail.find(item => item.assignmentId === queuedFork)!;
  assert.equal(cancelledItem.state, "interrupted");
  assert.ok(cancelledItem.cancelledAt);
  assert.equal(cancelledItem.targetSessionId, "session-keep");
  assert.equal(stoppedItem.targetSessionId, null);
  assert.equal(cancelledFork.targetSessionId, null);
});
