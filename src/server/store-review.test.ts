import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { collectStats } from "../../scripts/memory-eval.ts";
import { rekeyWorkstation } from "../../scripts/memory-rekey-workstation.ts";
import type { CompiledContext } from "../memory/types.ts";
import { Store } from "./store.ts";

const compiled: CompiledContext = {
  compiledPrompt: "冻结审稿正文与证据", previewDigest: "review-digest",
  manifest: {
    mode: "review", enabled: false, included: [], warnings: [],
    filtered: { lowRelevance: [], untrusted: [], budgetExceeded: [], ineffective: [], excluded: [] },
    memoryTokenBudget: 0, memoryTokens: 0, protectedBytes: 0, staticTokens: 0,
  },
};
const draft = {
  toolId: "deepseek", instruction: "独立审稿", compiled,
  evidenceKind: "git", diffTruncated: true, changedFiles: ["src/main.ts"],
} as const;

test("裁决须关联已完成的审稿，单独补充理由须匹配当前裁决", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = store.createTask("project", "codex", "原任务");
  store.succeed(original.assignmentId, "原结果");
  for (const verdict of ["accepted", "revised", "rejected"] as const) {
    assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, verdict),
      { errorCode: "REVIEW_VERDICT_REQUIRED" });
  }
  const source = store.reviewSource(original.taskId, original.assignmentId);
  const review = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "accepted"),
    { errorCode: "REVIEW_VERDICT_REQUIRED" });
  store.fail(review.assignmentId, "审稿失败", false);
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "accepted"),
    { errorCode: "REVIEW_VERDICT_REQUIRED" });
  const completed = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  store.succeed(completed.assignmentId, "审稿结果");
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "revised"),
    { errorCode: "REVIEW_VERDICT_REQUIRED" });
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "rejected", [], "旧理由", true),
    { errorCode: "REVIEW_VERDICT_REQUIRED" });
  assert.throws(() => store.saveVerdict(original.taskId, completed.assignmentId, "accepted"),
    { errorCode: "REVIEW_VERDICT_REQUIRED" });
  store.saveVerdict(original.taskId, completed.assignmentId, "revised");
  store.saveVerdict(original.taskId, original.assignmentId, "accepted");
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "revised", [], "旧理由", true),
    { errorCode: "VERDICT_CHANGED" });
  assert.equal(store.taskDetail(original.taskId).assignments[0].verdict.verdict, "accepted");
  const saved = store.saveVerdict(original.taskId, original.assignmentId, "accepted", ["已复核"], "补充说明", true);
  assert.equal(saved.assignmentId, original.assignmentId);
  assert.deepEqual(store.taskDetail(original.taskId).assignments[0].verdict,
    { verdict: "accepted", reasonTags: ["已复核"], note: "补充说明", updatedAt: saved.updatedAt });
});

test("离线重签保留审稿返工统计，合并归档和当前回执时去重", t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-review-rekey-stats-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "workstation.sqlite");
  const store = new Store(path);
  const original = store.createTask("project", "codex", "原任务");
  store.succeed(original.assignmentId, "已交付");
  const review = store.enqueueReview(store.reviewSource(original.taskId, original.assignmentId),
    { ...draft, changedFiles: [] })!;
  store.succeed(review.assignmentId, "审稿完成");
  function requestRevision(targetStore: Store, key: string) {
    targetStore.command("owner", key, "/verdict", { verdict: "revised" }, () => ({
      status: 200, body: targetStore.saveVerdict(original.taskId, review.assignmentId, "revised"),
    }));
  }
  try {
    requestRevision(store, "old-revision");
    assert.equal(collectStats(store.memoryWriteDatabase()).verdicts?.reviews.reworked, 1);
  } finally {
    store.close();
  }

  rekeyWorkstation(path);
  const readback = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(readback.prepare("SELECT COUNT(*) AS count FROM command_receipts").get()?.count, 0);
    assert.equal(collectStats(readback).verdicts?.reviews.reworked, 1);
  } finally {
    readback.close();
  }
  const reopened = new Store(path);
  try {
    requestRevision(reopened, "new-revision");
    assert.equal(collectStats(reopened.memoryWriteDatabase()).verdicts?.reviews.reworked, 1);
  } finally {
    reopened.close();
  }
});

test("重放手动审稿与裁决回执不会重复入队或覆盖后续裁决", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = store.createTask("project", "codex", "原任务");
  store.succeed(original.assignmentId, "原答复");
  const source = store.reviewSource(original.taskId, original.assignmentId);
  const review = () => store.command("owner", "review", "/review", {}, () => ({
    status: 201,
    body: store.enqueueReview(source, { ...draft, changedFiles: [...draft.changedFiles] })!,
  }));
  assert.deepEqual(review().body, review().body);
  const reviewId = String(review().body.assignmentId);
  store.succeed(reviewId, "审稿完成");
  assert.equal(store.taskDetail(original.taskId).assignments.length, 2);
  const accepted = () => store.command("owner", "accepted", "/verdict", { verdict: "accepted" }, () => ({
    status: 200, body: store.saveVerdict(original.taskId, original.assignmentId, "accepted"),
  }));
  const acceptedReceipt = accepted();
  store.saveVerdict(original.taskId, reviewId, "revised");
  assert.deepEqual(accepted().body, acceptedReceipt.body);
  assert.equal(store.taskDetail(original.taskId).assignments[0].verdict.verdict, "revised");
});
