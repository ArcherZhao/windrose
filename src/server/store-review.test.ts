import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { collectStats, exportVerdictSamples, formatStatsMarkdown } from "../../scripts/memory-eval.ts";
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
  toolId: "deepseek", triggerKind: "auto", instruction: "独立审稿", compiled,
  evidenceKind: "git", diffTruncated: true, changedFiles: ["src/main.ts"],
} as const;

test("单独保存理由只能更新指定派发的当前裁决", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = store.createTask("project", "codex", "原任务");
  store.succeed(original.assignmentId, "原结果");
  store.saveVerdict(original.taskId, original.assignmentId, "revised");
  store.saveVerdict(original.taskId, original.assignmentId, "accepted");
  assert.throws(() => store.saveVerdict(original.taskId, original.assignmentId, "revised", [], "旧理由", true),
    { errorCode: "VERDICT_CHANGED" });
  assert.equal(store.taskDetail(original.taskId).assignments[0].verdict.verdict, "accepted");
  const saved = store.saveVerdict(original.taskId, original.assignmentId, "accepted", ["已复核"], "补充说明", true);
  assert.equal(saved.assignmentId, original.assignmentId);
  assert.deepEqual(store.taskDetail(original.taskId).assignments[0].verdict,
    { verdict: "accepted", reasonTags: ["已复核"], note: "补充说明", updatedAt: saved.updatedAt });
});

function sourceTask(store: Store) {
  return store.createTask("project", "codex", "原任务", undefined, undefined, undefined, undefined, undefined,
    undefined, { toolId: "deepseek", modelId: "review-model", reasoningEffort: "high" });
}

test("任务仍有待核对派发或待入队审稿时拒绝归档", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = sourceTask(store);
  const check = store.createTask("project", "codex", "待核对任务");
  const db = store.memoryWriteDatabase();
  db.prepare("UPDATE assignments SET state = 'needs_check' WHERE id = ?").run(check.assignmentId);
  assert.throws(() => store.changeTaskLifecycle(check.taskId, "archive"), { errorCode: "TASK_BUSY" });
  assert.equal(store.recentTasks().find(item => item.taskId === check.taskId)?.canArchive, false);
  assert.equal(store.overview({ section: "attention" }, ["project"]).sections.attention!.items
    .find(item => item.taskId === check.taskId)?.canArchive, false);

  store.succeed(original.assignmentId, "已交付，等待审稿");
  assert.equal(store.taskStatus(original.taskId).active, false);
  assert.equal(store.taskDetail(original.taskId).canArchive, false);
  assert.throws(() => store.changeTaskLifecycle(original.taskId, "archive"), { errorCode: "TASK_BUSY" });
  const deliveredCanArchive = () => store.overview({ section: "delivered" }, ["project"]).sections.delivered!.items
    .find(item => item.taskId === original.taskId)?.canArchive;
  assert.equal(deliveredCanArchive(), false);
  store.failReviewPlan(original.assignmentId, "审稿工具不可用");
  assert.equal(deliveredCanArchive(), true);
  assert.equal(store.changeTaskLifecycle(original.taskId, "archive").lifecycle, "archived");
});

function subscribe(store: Store) {
  store.push.subscribe({ endpoint: "https://example.com", label: "browser", keys: { p256dh: "key", auth: "auth" } });
}

test("离线重签拒绝待入队的自动审稿，保留原身份和回执", t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-review-rekey-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "workstation.sqlite");
  const store = new Store(path);
  const identity = store.memoryIdentity();
  const original = sourceTask(store);
  try {
    store.command("owner", "dispatch", "/assign", {}, () => ({ status: 201, body: original }));
    store.succeed(original.assignmentId, "已交付");
  } finally {
    store.close();
  }

  assert.throws(() => rekeyWorkstation(path), /未结清的自动审稿计划/);
  const reopened = new Store(path);
  try {
    assert.deepEqual(reopened.memoryIdentity(), identity);
    assert.equal(reopened.pendingReviewPlan(original.assignmentId)?.toolId, "deepseek");
    assert.deepEqual(reopened.receipt("owner", "dispatch")?.body, original);
  } finally {
    reopened.close();
  }
});

test("离线重签保留审稿返工统计，合并归档和当前回执时去重", t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-review-rekey-stats-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "workstation.sqlite");
  const store = new Store(path);
  const original = sourceTask(store);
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

test("原派发抑制中间推送，重启补入队后审稿结算、原会话续聊与裁决可独立验证", t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-review-"));
  const path = join(directory, "workstation.sqlite");
  let store = new Store(path);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  subscribe(store);
  const original = sourceTask(store);
  assert.equal(store.taskDetail(original.taskId).assignments[0].reviewPlan.status, "armed");
  assert.equal(store.succeed(original.assignmentId, "原答复", { id: "original-session", scope: "codex-scope" }), true);
  assert.equal(store.push.hasEvents(), false);

  store.close();
  store = new Store(path);
  store.recover();
  assert.deepEqual(store.pendingReviewPlans().map(plan => [plan.sourceAssignmentId, plan.modelId]),
    [[original.assignmentId, "review-model"]]);
  const source = store.reviewSource(original.taskId, original.assignmentId);
  const prepared = { ...draft, changedFiles: [...draft.changedFiles], settings: { modelId: "review-model" } };
  const review = store.enqueueReview(source, prepared)!;
  assert.equal(store.enqueueReview(source, prepared), undefined);
  assert.equal(store.pendingReviewPlans().length, 0);
  assert.equal(store.assignmentContext(original.taskId, review.assignmentId)?.compiledPrompt, compiled.compiledPrompt);
  const access = (toolId: string) => ({ scope: `${toolId}-scope` });
  assert.ok(store.recentResumeMatches(original.taskId, store.taskVersion(original.taskId), "codex", original.assignmentId, access));

  store.recordReviewStart(review.assignmentId, "before");
  assert.equal(store.succeed(review.assignmentId, "## 结论\nCONCERNS", { id: "critic-session", scope: "deepseek-scope" },
    undefined, undefined, undefined, undefined, undefined, true,
    { postFingerprint: "after", mutatedPaths: ["src/other.ts"], parsedVerdict: "CONCERNS" }), false);
  assert.equal(store.push.nextDelivery(Date.now())?.assignmentId, review.assignmentId);
  const beforeVerdict = store.taskVersion(original.taskId);
  store.command("owner", "revise", "/verdict", { verdict: "revised" }, () => ({
    status: 200,
    body: store.saveVerdict(original.taskId, review.assignmentId, "revised", ["漏测"], "补加回归"),
  }));
  store.saveVerdict(original.taskId, review.assignmentId, "review_dismissed");
  assert.notEqual(store.taskVersion(original.taskId), beforeVerdict);

  const [execution, critic] = store.taskDetail(original.taskId, undefined, access, {}).assignments;
  assert.equal(execution.reviewPlan.reviewAssignmentId, review.assignmentId);
  assert.equal(execution.verdict.verdict, "revised");
  assert.equal(execution.canResume, true);
  assert.equal(critic.canResume, false);
  assert.ok(store.recentResumeMatches(original.taskId, store.taskVersion(original.taskId), "codex", original.assignmentId, access));
  assert.equal(critic.review.worktreeMutated, true);
  assert.deepEqual(critic.review.mutatedFiles, ["src/other.ts"]);
  assert.equal(critic.review.parsedVerdict, "CONCERNS");
  assert.equal(critic.verdict.verdict, "review_dismissed");

  const db = store.memoryWriteDatabase();
  const stats = collectStats(db);
  assert.deepEqual(stats.verdicts?.reviews, {
    total: 1, completed: 1, conclusions: { PASS: 0, CONCERNS: 1, BLOCK: 0 },
    reworked: 1, reworkRate: 1, dismissed: 1, dismissalRate: 1, worktreeWarnings: 1,
  });
  assert.equal(stats.verdicts?.taskCoverage, 1);
  assert.equal(stats.verdicts?.assignmentCoverage, 1);
  assert.match(formatStatsMarkdown(stats), /裁决与审稿统计/);
  assert.deepEqual(exportVerdictSamples(db).map(({ assignmentId, reasonTags }) => [assignmentId, reasonTags]),
    [[original.assignmentId, ["漏测"]]]);
  store.saveVerdict(original.taskId, original.assignmentId, "accepted");
  assert.equal(collectStats(db).verdicts?.reviews.reworked, 1);
  const second = store.enqueueReview(source, { ...prepared, triggerKind: "manual" })!;
  store.succeed(second.assignmentId, "第二份审稿");
  const revision = () => store.command("owner", "second-revision", "/second/verdict", { verdict: "revised" }, () => ({
    status: 200,
    body: store.saveVerdict(original.taskId, second.assignmentId, "revised"),
  }));
  assert.equal(revision().body.reviewAssignmentId, second.assignmentId);
  assert.equal(revision().body.assignmentId, original.assignmentId);
  assert.equal(collectStats(db).verdicts?.reviews.reworked, 2);
});

test("自动审稿入队异常只补发一次成功推送，原派发失败正常推送", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  subscribe(store);
  const succeeded = sourceTask(store);
  store.succeed(succeeded.assignmentId, "原答复");
  assert.equal(store.failReviewPlan(succeeded.assignmentId, "项目已归档"), true);
  assert.equal(store.failReviewPlan(succeeded.assignmentId, "失败重试"), false);
  const event = store.push.nextDelivery(Date.now())!;
  assert.equal(event.type, "succeeded");
  assert.equal(event.assignmentId, succeeded.assignmentId);
  store.push.finish(event.eventId, event.subscriptionId);
  assert.equal(store.push.nextDelivery(Date.now()), undefined);
  assert.equal(store.taskDetail(succeeded.taskId).assignments[0].reviewPlan.failureReason, "项目已归档");

  const failed = sourceTask(store);
  store.fail(failed.assignmentId, "执行失败", false);
  assert.equal(store.pendingReviewPlans().length, 0);
  assert.equal(store.push.nextDelivery(Date.now())?.assignmentId, failed.assignmentId);
  assert.equal(store.push.nextDelivery(Date.now())?.type, "failed");
  assert.equal(store.taskDetail(failed.taskId).assignments[0].reviewPlan.status, "skipped");
});

test("自动审稿补回原成功推送只发生在直接中断时", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  subscribe(store);
  for (const previous of ["queued", "running", "needs_check"]) {
    const original = sourceTask(store);
    store.succeed(original.assignmentId, "原答复");
    const review = store.enqueueReview(store.reviewSource(original.taskId, original.assignmentId),
      { ...draft, changedFiles: [...draft.changedFiles] })!;
    assert.equal(store.push.nextDelivery(Date.now()), undefined);
    if (previous === "queued") {
      store.cancelQueued(review.assignmentId);
    } else {
      assert.equal(store.claim()?.assignmentId, review.assignmentId);
      store.setRunning(review.assignmentId);
      if (previous === "needs_check") {
        store.fail(review.assignmentId, "需核对", true);
        const notification = store.push.nextDelivery(Date.now())!;
        assert.equal(notification.type, "needs_check");
        assert.equal(notification.assignmentId, review.assignmentId);
        store.push.finish(notification.eventId, notification.subscriptionId);
        store.resolve(review.assignmentId, "确认已停止");
      } else {
        store.fail(review.assignmentId, "停止执行", false, undefined, undefined, "interrupted");
      }
    }
    assert.deepEqual(store.taskDetail(original.taskId).assignments.map(item => item.state), ["succeeded", "interrupted"]);
    if (previous !== "needs_check") {
      const notification = store.push.nextDelivery(Date.now())!;
      assert.equal(notification.type, "succeeded");
      assert.equal(notification.assignmentId, original.assignmentId);
      store.push.finish(notification.eventId, notification.subscriptionId);
      if (previous === "queued") store.cancelQueued(review.assignmentId);
    }
    assert.equal(store.push.nextDelivery(Date.now()), undefined);
  }
});

test("入队审稿沿用自动计划冻结的模型和强度空值", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = store.createTask("project", "codex", "原任务", undefined, undefined, undefined, undefined, undefined,
    undefined, { toolId: "deepseek" });
  store.saveToolPreferences("project", "deepseek", { modelId: "later-model", reasoningEffort: "later-effort" });
  store.succeed(original.assignmentId, "原答复");
  const pending = store.pendingReviewPlan(original.assignmentId)!;
  const review = store.enqueueReview(store.reviewSource(original.taskId, original.assignmentId),
    { ...draft, changedFiles: [...draft.changedFiles], settings: pending })!;
  const { modelId, reasoningEffort } = store.assignmentSettings(review.assignmentId)!;
  assert.equal(modelId, undefined);
  assert.equal(reasoningEffort, undefined);
});

test("重放手动审稿与裁决回执不会重复入队或覆盖后续裁决", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = store.createTask("project", "codex", "原任务");
  store.succeed(original.assignmentId, "原答复");
  const source = store.reviewSource(original.taskId, original.assignmentId);
  const review = () => store.command("owner", "review", "/review", {}, () => ({
    status: 201,
    body: store.enqueueReview(source, { ...draft, triggerKind: "manual", changedFiles: [...draft.changedFiles] })!,
  }));
  assert.deepEqual(review().body, review().body);
  assert.equal(store.taskDetail(original.taskId).assignments.length, 2);
  const accepted = () => store.command("owner", "accepted", "/verdict", { verdict: "accepted" }, () => ({
    status: 200, body: store.saveVerdict(original.taskId, original.assignmentId, "accepted"),
  }));
  const acceptedReceipt = accepted();
  store.saveVerdict(original.taskId, original.assignmentId, "revised");
  assert.deepEqual(accepted().body, acceptedReceipt.body);
  assert.equal(store.taskDetail(original.taskId).assignments[0].verdict.verdict, "revised");
});
