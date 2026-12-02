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
  store.setRunning(original.assignmentId);
  verify("running");
  // A legacy record only has the requested session ID and still takes precedence.
  const legacy = store.createTask("alpha", "codex", "旧的待核对派发", parentScope);
  store.fail(legacy.assignmentId, "执行结果未知", true);
  verify("needs_check", legacy);
  store.resolve(legacy.assignmentId, "已核对");
  verify("running");
  store.recover();
  verify("needs_check");
  store.resolve(original.assignmentId, "已核对");
  verify();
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
