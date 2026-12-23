import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { formatHandoffPrompt } from "../handoff.ts";
import { test } from "node:test";
import { collectStats } from "../../scripts/memory-eval.ts";
import { rekeyWorkstation } from "../../scripts/memory-rekey-workstation.ts";
import type { CompiledContext } from "../memory/types.ts";
import { Store, type AssignmentVerdict } from "./store.ts";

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

test("修订交接复用已校验来源，完整性与上下文预览保持一致", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "原任务");
  store.succeed(assignmentId, "原结果", { id: "parent", scope: "scope" });
  const { assignmentId: reviewId } = store.enqueueReview(store.reviewSource(taskId, assignmentId), { ...draft, changedFiles: [] })!;
  const reviewText = "甲😀乙" + "x".repeat(499_996);
  store.succeed(reviewId, reviewText);
  const sourceResultId = store.taskDetail(taskId).assignments[1].result!.resultId;
  const originalResultId = store.taskDetail(taskId).assignments[0].result!.resultId;
  const revision = { revisionOfReviewId: reviewId };
  const freezeContext = ({ prompt }: { prompt: string }) => ({ ...compiled, compiledPrompt: prompt });

  // Count full strings returned from real SQLite reads, without changing their result.
  const db = store.memoryWriteDatabase();
  const prepare = db.prepare.bind(db);
  let reads = 0;
  t.mock.method(db, "prepare", (sql: string) => {
    const statement = prepare(sql);
    const get = statement.get.bind(statement);
    statement.get = (...params: SQLInputValue[]) => {
      const row = get(...params);
      if (row?.text === reviewText) reads++;
      return row;
    };
    return statement;
  });
  const observe = <T>(action: () => T, expectedReads: number) => {
    reads = 0;
    const value = action();
    assert.equal(reads, expectedReads, "审稿全文读取次数");
    return value;
  };
  const excerpt = { start: 1, end: 4 };
  const preview = (range?: { start: number; end: number }, material?: { text: string }) =>
    store.previewDispatch(taskId, "codex", "交接", sourceResultId, undefined, undefined, range, { revision, freezeContext, material });
  const enqueue = (range?: { start: number; end: number }) =>
    store.enqueue(taskId, "codex", "交接", sourceResultId, undefined, undefined, undefined, undefined, range, { revision });

  assert.equal(observe(() => preview(excerpt), 1).compiledPrompt, formatHandoffPrompt("原任务", "😀乙", "交接"));
  assert.equal(observe(() => preview(excerpt, { text: "证据" }), 1).compiledPrompt,
    formatHandoffPrompt("原任务", "😀乙", "交接", "用户提供\n证据"));
  assert.equal(observe(() => preview(), 1).compiledPrompt, formatHandoffPrompt("原任务", reviewText, "交接"));
  const submitted = observe(() => store.enqueue(taskId, "codex", "交接", sourceResultId, undefined, undefined,
    undefined, undefined, excerpt, { revision, freezeContext, material: { text: "证据" } }), 1);
  assert.equal(store.assignmentContext(taskId, submitted.assignmentId)?.compiledPrompt,
    formatHandoffPrompt("原任务", "😀乙", "交接", "用户提供\n证据"));
  const whole = observe(() => enqueue(), 0);
  const selected = observe(() => enqueue(excerpt), 1);
  const completeRange = observe(() => enqueue({ start: 0, end: reviewText.length }), 1);
  const details = store.taskDetail(taskId).assignments;
  for (const [receipt, kind] of [[submitted, "source"], [whole, "full"], [selected, "source"], [completeRange, "full"]] as const) {
    const item = details.find(value => value.assignmentId === receipt.assignmentId);
    assert.equal(item?.revisionOfReviewId, reviewId);
    assert.equal(item?.revisionQuoteKind, kind);
  }
  assert.throws(() => preview({ start: 2, end: 4 }), /选段范围无效/);
  assert.throws(() => store.enqueue(taskId, "codex", "交接", originalResultId, undefined, undefined,
    undefined, undefined, undefined, { revision }), { errorCode: "REVISION_SOURCE_INVALID" });

  const resume = { sessionId: "parent", resumeFromAssignmentId: assignmentId, scope: "scope" };
  const resumeRevision = (instruction: string, range?: { start: number; end: number }) =>
    store.enqueue(taskId, "codex", instruction, null, resume, undefined, undefined, undefined, undefined,
      { revision: { ...revision, revisionQuoteRange: range } });
  const prefix = "修订😀\n";
  const instruction = prefix + reviewText;
  const range = { start: prefix.length, end: instruction.length };
  const exact = observe(() => resumeRevision(instruction, range), 1);
  const edited = observe(() => resumeRevision(instruction.replace("甲", "丙"), range), 1);
  const absent = observe(() => resumeRevision("请修订"), 0);
  const resumed = store.taskDetail(taskId).assignments;
  for (const [receipt, kind] of [[exact, "full"], [edited, "source"], [absent, "source"]] as const) {
    assert.equal(resumed.find(value => value.assignmentId === receipt.assignmentId)?.revisionQuoteKind, kind);
  }
});

test("同毫秒及回拨时按实际被裁决派发递增时间，重复裁决和旧键重放保留原值", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "原任务");
  store.succeed(assignmentId, "原结果");
  const source = store.reviewSource(taskId, assignmentId);
  const { assignmentId: reviewId } = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  store.succeed(reviewId, "审稿结果");
  const { assignmentId: otherReviewId } = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  store.succeed(otherReviewId, "另一份审稿结果");

  const now = Date.parse("2026-12-23T00:00:00.000Z");
  const at = (offset: number) => new Date(now + offset).toISOString();
  t.mock.timers.enable({ apis: ["Date"], now });
  const write = (actor: string, key: string, target: string, verdict: AssignmentVerdict,
    reasonTags: string[] = [], note?: string, reasonOnly = false) =>
    store.command(actor, key, `/api/tasks/${taskId}/assignments/${target}/verdict`,
      { verdict, reasonTags, note, reasonOnly }, () => ({
        status: 200, body: store.saveVerdict(taskId, target, verdict, reasonTags, note, reasonOnly),
      })).body;
  const current = (id: string) => store.taskDetail(taskId).assignments.find(item => item.assignmentId === id)!.verdict;
  const revision = () => store.taskDetail(taskId).taskRevision;

  assert.equal(write("a", "accept", assignmentId, "accepted").updatedAt, at(0));
  const saveFirstReason = () => write("a", "reason-a", assignmentId, "accepted", ["A"], "理由 A", true);
  const first = saveFirstReason();
  assert.equal(first.updatedAt, at(1));
  const second = write("b", "reason-b", assignmentId, "accepted", ["B"], "理由 B", true);
  assert.equal(second.updatedAt, at(2));
  assert.deepEqual(current(assignmentId), { verdict: "accepted", reasonTags: ["B"], note: "理由 B", updatedAt: at(2) });
  const secondRevision = revision();

  t.mock.timers.setTime(now + 500);
  assert.deepEqual(write("a", "repeat-accept", assignmentId, "accepted", ["A"], "旧理由"), second);
  assert.deepEqual(saveFirstReason(), first);
  assert.equal(revision(), secondRevision);
  assert.equal(current(assignmentId).note, "理由 B");

  t.mock.timers.setTime(now - 1_000);
  // Independent verdict rows use their own clocks, including the review row
  // from which a revision of the original assignment is requested.
  assert.equal(write("a", "dismiss", reviewId, "review_dismissed").updatedAt, at(-1_000));
  const dismissed = write("b", "dismiss-reason", reviewId, "review_dismissed", ["独立"], "审稿理由", true);
  assert.equal(dismissed.updatedAt, at(-999));
  const revised = write("a", "revise", reviewId, "revised", ["修订"], "返工原因");
  assert.deepEqual(revised, { taskId, assignmentId, reviewAssignmentId: reviewId, verdict: "revised",
    reasonTags: ["修订"], note: "返工原因", updatedAt: at(3) });
  assert.deepEqual(current(reviewId), { verdict: "review_dismissed", reasonTags: ["独立"],
    note: "审稿理由", updatedAt: at(-999) });
  const revisedRevision = revision();
  assert.deepEqual(write("b", "repeat-revise", otherReviewId, "revised"), { ...revised, reviewAssignmentId: otherReviewId });
  assert.equal(revision(), revisedRevision);
  assert.throws(() => write("b", "outdated-reason", assignmentId, "accepted", [], "旧理由", true),
    { errorCode: "VERDICT_CHANGED" });
  assert.equal(revision(), revisedRevision);

  const cleared = write("b", "clear", assignmentId, "revised", [], undefined, true);
  assert.equal(cleared.updatedAt, at(4));
  assert.deepEqual(current(assignmentId), { verdict: "revised", reasonTags: [], note: null, updatedAt: at(4) });
  t.mock.timers.setTime(now + 60_000);
  const accepted = write("a", "accept-again", assignmentId, "accepted");
  assert.equal(accepted.updatedAt, at(60_000));
  assert.deepEqual(current(assignmentId), { verdict: "accepted", reasonTags: [], note: null, updatedAt: at(60_000) });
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

test("从另一份审稿再次请求修订时保留原派发的理由，回执归属当前审稿", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "原任务");
  store.succeed(assignmentId, "原结果");
  const source = store.reviewSource(taskId, assignmentId);
  const firstReview = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  store.succeed(firstReview.assignmentId, "首份审稿");
  const secondReview = store.enqueueReview(source, { ...draft, changedFiles: [] })!;
  store.succeed(secondReview.assignmentId, "另一份审稿");
  store.saveVerdict(taskId, firstReview.assignmentId, "revised");
  const saved = store.saveVerdict(taskId, assignmentId, "revised", ["现有标签"], "现有理由", true);
  const { taskRevision } = store.taskDetail(taskId);

  const repeated = store.saveVerdict(taskId, secondReview.assignmentId, "revised", ["旧标签"], "旧理由");
  assert.deepEqual(repeated, { ...saved, reviewAssignmentId: secondReview.assignmentId });
  const detail = store.taskDetail(taskId);
  assert.equal(detail.taskRevision, taskRevision);
  assert.deepEqual(detail.assignments[0].verdict,
    { verdict: "revised", reasonTags: ["现有标签"], note: "现有理由", updatedAt: saved.updatedAt });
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
