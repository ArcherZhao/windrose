import assert from "node:assert/strict";
import { test } from "node:test";
import type { CompiledContext, ProjectIdentity } from "../memory/types.ts";
import { Store } from "./store.ts";

const project: ProjectIdentity = { key: "shared~trajectory", metadata: { kind: "shared", memoryKey: "trajectory" } };
const other: ProjectIdentity = { key: "shared~drifted", metadata: { kind: "shared", memoryKey: "drifted" } };
const currentProject = (id: string) => id === "allowed" ? project : undefined;
const compiled: CompiledContext = {
  compiledPrompt: "审稿提示词", previewDigest: "digest",
  manifest: {
    mode: "review", enabled: false, included: [], warnings: [],
    filtered: { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [] },
    memoryTokenBudget: 0, memoryTokens: 0, staticTokens: 0, protectedBytes: 0,
  },
};

function complete(store: Store, assignmentId: string, text: string, proof = project) {
  store.claim();
  store.succeed(assignmentId, text, undefined, undefined, { files: ["src/a.ts"], tests: [], truncated: false },
    undefined, undefined, proof);
}

test("轨迹候选按任务最近活动、授权、静默及未删除状态筛选", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const initial = store.createTask("allowed", "codex", "原指令");
  complete(store, initial.assignmentId, "交付");
  const review = store.enqueueReview(store.reviewSource(initial.taskId, initial.assignmentId), {
    toolId: "reviewer", instruction: "独立审稿", compiled,
    evidenceKind: "git", diffTruncated: false, changedFiles: [],
  });
  complete(store, review.assignmentId, "需要修订");
  store.saveVerdict(initial.taskId, review.assignmentId, "review_dismissed", [], "无需修改");

  const earlier = store.createTask("allowed", "codex", "另一个任务");
  complete(store, earlier.assignmentId, "交付");
  const foreign = store.createTask("unallowed", "codex", "未授权");
  complete(store, foreign.assignmentId, "交付");
  const deleted = store.createTask("allowed", "codex", "已删除");
  complete(store, deleted.assignmentId, "交付");
  store.changeTaskLifecycle(deleted.taskId, "archive");
  store.changeTaskLifecycle(deleted.taskId, "delete");
  const active = store.createTask("allowed", "codex", "正在排队");
  db.exec("UPDATE assignment_metrics SET finished_at = '2026-01-01T00:00:00.000Z'");
  db.exec("UPDATE assignment_verdicts SET updated_at = '2026-01-03T00:00:00.000Z'");
  db.prepare("UPDATE assignment_metrics SET finished_at = '2026-01-02T00:00:00.000Z' WHERE assignment_id = ?").run(earlier.assignmentId);
  assert.deepEqual(store.memoryTrajectoryCandidates("2026-01-02T12:00:00.000Z", ["allowed"]).map(row => row.taskId), [earlier.taskId]);
  assert.deepEqual(store.memoryTrajectoryCandidates("2026-01-04T00:00:00.000Z", ["allowed"]).map(row => row.taskId), [initial.taskId, earlier.taskId]);
  const reviewTurn = store.memoryTaskTrajectory(initial.taskId, currentProject)!.turns.at(-1)!;
  assert.deepEqual(reviewTurn.review, { sourceId: initial.assignmentId });
  assert.deepEqual(reviewTurn.verdict, { verdict: "review_dismissed", reasonTags: [], note: "无需修改" });
  assert.equal(reviewTurn.resultText, "需要修订");
  db.prepare(`INSERT INTO memory_dream_trajectories (task_id, processed_revision, status, updated_at)
    VALUES (?, ?, 'extracted', '2026-01-04T00:00:00.000Z')`).run(initial.taskId, store.memoryTaskRevision(initial.taskId));
  assert.deepEqual(store.memoryTrajectoryCandidates("2026-01-04T00:00:00.000Z", ["allowed"]).map(row => row.taskId), [earlier.taskId]);
  db.prepare("UPDATE memory_dream_trajectories SET processed_revision = -1, batch = '{}' WHERE task_id = ?").run(initial.taskId);
  assert.deepEqual(store.memoryTrajectoryCandidates("2026-01-04T00:00:00.000Z", ["allowed"]).map(row => row.taskId), [earlier.taskId]);
  assert.deepEqual(store.memoryTrajectoryCandidates("2026-01-04T00:00:00.000Z", []), []);
  assert.equal(store.memoryTaskTrajectory(deleted.taskId, currentProject), undefined);
  assert.equal(store.memoryTaskTrajectory(foreign.taskId, currentProject), undefined);
  assert.deepEqual(store.memoryTaskTrajectory(active.taskId, currentProject)?.turns, []);
});

test("轨迹只使用已发送及冻结身份匹配的轮次", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const initial = store.createTask("allowed", "codex", "原指令");
  complete(store, initial.assignmentId, "交付".repeat(1000));
  function failed(text: string, sent: boolean, rejected = false) {
    const { assignmentId } = store.enqueue(initial.taskId, "codex", text, null);
    store.claim();
    store.recordAssignmentMemoryProject(assignmentId, project);
    if (sent) store.recordPromptSent(assignmentId);
    if (rejected) db.prepare("UPDATE assignments SET prompt_rejected_code = 1 WHERE id = ?").run(assignmentId);
    store.fail(assignmentId, "失败", false);
    return assignmentId;
  }
  failed("未发送", false);
  failed("被拒绝", true, true);
  const usable = failed("实际发送后的失败", true);
  const { assignmentId: drifted } = store.enqueue(initial.taskId, "codex", "身份变化", null);
  complete(store, drifted, "不应返回", other);
  const { assignmentId: cancelled } = store.enqueue(initial.taskId, "codex", "取消", null);
  store.cancelQueued(cancelled);
  const trajectory = store.memoryTaskTrajectory(initial.taskId, currentProject)!;
  assert.equal(trajectory.revision, store.memoryTaskRevision(initial.taskId));
  assert.deepEqual(trajectory.turns.map(turn => [turn.id, turn.instruction]), [
    [initial.assignmentId, "原指令"], [usable, "实际发送后的失败"],
  ]);
  assert.equal(trajectory.turns[0].resultText, "交付".repeat(750));
  assert.deepEqual(trajectory.turns[0].files, ["src/a.ts"]);
  assert.equal(trajectory.turns[1].resultText, undefined);
});

test("重签前结果与审稿裁决不进入新工作机轨迹，重签后审稿仍识别为审稿", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const initial = store.createTask("allowed", "codex", "旧轮次");
  complete(store, initial.assignmentId, "旧交付");
  db.prepare("INSERT INTO workstation_evidence_origins VALUES (?, (SELECT max(rowid) FROM assignments), (SELECT max(rowid) FROM results))")
    .run("old-workstation");
  const review = store.enqueueReview(store.reviewSource(initial.taskId, initial.assignmentId), {
    toolId: "reviewer", instruction: "独立审稿", compiled,
    evidenceKind: "git", diffTruncated: false, changedFiles: [],
  });
  complete(store, review.assignmentId, "审稿正文");
  store.saveVerdict(initial.taskId, review.assignmentId, "review_dismissed", [], "驳回理由");
  const { assignmentId } = store.enqueue(initial.taskId, "codex", "新任务纠偏", null);
  complete(store, assignmentId, "新交付");
  const trajectory = store.memoryTaskTrajectory(initial.taskId, currentProject)!;
  assert.deepEqual(trajectory.turns.map(turn => turn.id), [review.assignmentId, assignmentId]);
  assert.deepEqual(trajectory.turns[0].review, { sourceId: "" });
  assert.equal(trajectory.turns[0].resultText, undefined);
  assert.equal(trajectory.turns[0].verdict, undefined);
  assert.equal(trajectory.turns[1].resultText, "新交付");
});

test("轨迹 SQL 在取前 32 项前排除冷却、耗尽和未完成批次，版本更新后可再次入选", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const db = store.memoryWriteDatabase();
  const tasks = Array.from({ length: 36 }, () => {
    const task = store.createTask("allowed", "codex", "原指令");
    complete(store, task.assignmentId, "交付");
    return task.taskId;
  });
  db.exec("UPDATE assignment_metrics SET finished_at='2000-01-01'");
  tasks.sort();
  const insert = db.prepare(`INSERT INTO memory_dream_trajectories
    (task_id,status,attempt_revision,next_retry_at,batch,updated_at) VALUES (?,?,?,?,?,'2000-01-01')`);
  insert.run(tasks[0], "failed", store.memoryTaskRevision(tasks[0]), null, null);
  insert.run(tasks[1], "pending", 0, Date.now() + 60000, null);
  insert.run(tasks[2], "pending", 0, null, "{}");
  const candidates = () => store.memoryTrajectoryCandidates("2020-01-01", ["allowed"]).map(r => r.taskId);
  assert.deepEqual(candidates(), tasks.slice(3, 35));
  db.prepare("UPDATE task_revisions SET revision=revision+1 WHERE task_id=?").run(tasks[0]);
  db.exec("UPDATE memory_dream_trajectories SET next_retry_at=0");
  assert.deepEqual(candidates().slice(0, 3), [tasks[0], tasks[1], tasks[3]]);
});
