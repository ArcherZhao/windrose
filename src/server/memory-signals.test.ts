import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { CompiledContext, ProjectIdentity } from "../memory/types.ts";
import { nextMemoryBatch, signalBatchSize } from "./memory-signals.ts";
import { Store } from "./store.ts";

const project: ProjectIdentity = { key: "shared~signals", metadata: { kind: "shared", memoryKey: "signals" } };
const other: ProjectIdentity = { key: "shared~drifted", metadata: { kind: "shared", memoryKey: "drifted" } };
const compiled: CompiledContext = {
  compiledPrompt: "审稿提示词", previewDigest: "digest",
  manifest: { mode: "review", enabled: false, included: [], warnings: [], memoryTokenBudget: 0, memoryTokens: 0, protectedBytes: 0 },
};

function setup(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  function complete(assignmentId: string, text: string, identity = project) {
    store.claim();
    store.succeed(assignmentId, text, undefined, undefined, undefined, undefined, undefined, identity);
    return assignmentId;
  }
  function deliver(taskId: string, instruction: string, text: string) {
    return complete(store.enqueue(taskId, "codex", instruction, null).assignmentId, text);
  }
  function fail(taskId: string, instruction: string, { sent = true, rejected = false } = {}) {
    const { assignmentId } = store.enqueue(taskId, "codex", instruction, null);
    store.claim();
    store.recordAssignmentMemoryProject(assignmentId, project);
    if (sent) store.recordPromptSent(assignmentId);
    if (rejected) db.prepare("UPDATE assignments SET prompt_rejected_code = 1 WHERE id = ?").run(assignmentId);
    store.fail(assignmentId, "失败", false);
  }
  function review(taskId: string, sourceId: string, text: string, parsedVerdict: "PASS" | "CONCERNS") {
    const { assignmentId } = store.enqueueReview(store.reviewSource(taskId, sourceId), {
      toolId: "reviewer", instruction: "独立审稿", compiled, evidenceKind: "git", diffTruncated: false, changedFiles: [],
    });
    store.claim();
    store.succeed(assignmentId, text, undefined, undefined, undefined, undefined, undefined, project, true, { parsedVerdict });
    return assignmentId;
  }
  const next = (skip: string[] = [], identity = project) => nextMemoryBatch(store, new Set(skip),
    id => id === "allowed" ? { id, name: "允许的项目", identity } : undefined);
  return { store, db, complete, deliver, fail, review, next };
}

test("失败和中断轮次的追问随下一次交付进入，未发送和被拒绝的不进入", t => {
  const f = setup(t);
  const task = f.store.createTask("allowed", "codex", "原指令");
  f.complete(task.assignmentId, "第一次交付");
  f.next()!.advance();
  f.fail(task.taskId, "过度设计了");
  f.fail(task.taskId, "没有发出的话", { sent: false });
  f.fail(task.taskId, "被工具拒绝的话", { rejected: true });
  assert.equal(f.next(), undefined, "没有结果的轮次不单独触发整编");
  f.deliver(task.taskId, "继续精简", "第二次交付");
  const batch = f.next()!;
  assert.equal(batch.projectName, "允许的项目");
  assert.deepEqual(batch.signals.map(item => [item.kind, item.text, item.userTexts]), [["delivery", "第二次交付", ["过度设计了", "继续精简"]]]);
  batch.advance();
  assert.equal(f.next(), undefined);
});

test("首轮指令只作为目标，不算纠偏", t => {
  const f = setup(t);
  const task = f.store.createTask("allowed", "codex", "实现登录页");
  f.complete(task.assignmentId, "完成");
  const [signal] = f.next()!.signals;
  assert.equal(signal.goal, "实现登录页");
  assert.deepEqual(signal.userTexts, []);
});

test("审稿只在有意见时进入，之后补的裁决单独进入且只进入一次", t => {
  const f = setup(t);
  const task = f.store.createTask("allowed", "codex", "任务");
  f.complete(task.assignmentId, "交付");
  f.review(task.taskId, task.assignmentId, "没有问题", "PASS");
  const blocked = f.review(task.taskId, task.assignmentId, "缺少校验", "CONCERNS");
  let batch = f.next()!;
  assert.deepEqual(batch.signals.map(item => [item.kind, item.conclusion]), [["delivery", undefined], ["review", "CONCERNS"]]);
  batch.advance();
  assert.equal(f.next(), undefined);
  f.store.saveVerdict(task.taskId, blocked, "review_dismissed", [], "这是过度防御");
  batch = f.next()!;
  assert.deepEqual(batch.signals.map(item => [item.kind, item.userTexts, item.verdict?.value]), [["verdict", ["这是过度防御"], "review_dismissed"]]);
  batch.advance();
  assert.equal(f.next(), undefined);
});

test("助理、归档项目和身份不符的结果不产生信号，但游标照常推进", t => {
  const f = setup(t);
  f.complete(f.store.createTask("assistant", "codex", "助理任务").assignmentId, "助理交付");
  let batch = f.next()!;
  assert.deepEqual([batch.project, batch.signals], [undefined, []]);
  batch.advance();
  assert.equal(f.next(), undefined);

  f.complete(f.store.createTask("allowed", "codex", "普通任务").assignmentId, "普通交付");
  batch = f.next([], other)!;
  assert.deepEqual([batch.project, batch.signals], [undefined, []]);
  batch.advance();
  assert.equal(f.next(), undefined);
});

test("每批最多 6 条，剩余的留给下一批；失败的项目不阻塞其他项目", t => {
  const f = setup(t);
  for (let i = 0; i < signalBatchSize + 2; i++) f.complete(f.store.createTask("allowed", "codex", `任务 ${i}`).assignmentId, `交付 ${i}`);
  f.complete(f.store.createTask("assistant", "codex", "其他").assignmentId, "其他交付", other);
  assert.equal(f.next([project.key])!.projectKey, other.key);
  const first = f.next()!;
  assert.equal(first.signals.length, signalBatchSize);
  assert.deepEqual(f.next([other.key])!.signals, first.signals, "未推进时重新读到同一批");
  first.advance();
  assert.deepEqual(f.next([other.key])!.signals.map(item => item.text), [6, 7].map(i => `交付 ${i}`));
});

test("迁移到新工作机前的结果不进入整编", t => {
  const f = setup(t);
  const task = f.store.createTask("allowed", "codex", "旧轮次");
  f.complete(task.assignmentId, "旧交付");
  f.db.prepare("INSERT INTO workstation_evidence_origins VALUES (?, (SELECT max(rowid) FROM assignments), (SELECT max(rowid) FROM results))")
    .run("old-workstation");
  assert.equal(f.next(), undefined);
  f.deliver(task.taskId, "新的纠偏", "新交付");
  assert.deepEqual(f.next()!.signals.map(item => [item.text, item.userTexts]), [["新交付", []]]);
});

test("积压超过一批时，每条裁决只在交付取完后进入一次，不丢较早的裁决", t => {
  const f = setup(t);
  const deliver = (i: number) => {
    const task = f.store.createTask("allowed", "codex", `任务 ${i}`);
    f.complete(task.assignmentId, `交付 ${i}`);
    return task;
  };
  const verdict = (task: { assignmentId: string }, note: string, at: string) =>
    f.db.prepare("INSERT INTO assignment_verdicts(assignment_id, verdict, reason_tags, note, updated_at) VALUES (?, 'revised', '[]', ?, ?)").run(task.assignmentId, note, at);
  const old = deliver(0);
  f.next()!.advance();
  const backlog = Array.from({ length: signalBatchSize + 2 }, (_, i) => deliver(i + 1));
  // The consumed result is judged after the pending ones.
  verdict(backlog[0], "过度设计", "2026-01-01T00:00:00.000Z");
  verdict(backlog.at(-1)!, "不要弹窗", "2026-01-02T00:00:00.000Z");
  verdict(old, "保持简短", "2026-01-03T00:00:00.000Z");
  const batches: [string[], string[]][] = [];
  for (let batch = f.next(); batch; batch = f.next()) {
    batches.push([[...new Set(batch.signals.map(item => item.kind))], batch.signals.flatMap(item => item.userTexts)]);
    batch.advance();
    assert(batches.length < 10);
  }
  assert.deepEqual(batches, [[["delivery"], []], [["delivery"], []], [["verdict"], ["过度设计", "不要弹窗", "保持简短"]]]);
});
