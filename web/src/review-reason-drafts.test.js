import assert from "node:assert/strict";
import { test } from "node:test";
import { createReviewReasonDrafts, reviewReasonInput, verdictDraftKey } from "./review-reason-drafts.js";

function fixture() {
  const store = createReviewReasonDrafts("task");
  const edit = { assignmentId: "original", verdict: "accepted", note: "理由" };
  const active = verdictDraftKey(edit);
  const install = (review, version) => store.current.set(review, { active, drafts: new Map([[active, version]]) });
  install("review", edit);
  const command = { key: "save", input: { verdict: "accepted", reasonOnly: true } };
  const receipt = { taskId: "task", assignmentId: "original", verdict: "accepted" };
  return { store, edit, active, install, command, receipt };
}

test("查回理由回执仅清除对应审稿的原草稿版本，重输相同文字仍是新版本", () => {
  const { store, edit, active, install, command, receipt } = fixture();
  install("other", { ...edit });
  store.track(command, "review", edit);
  store.retainPending([command]);
  store.settle("unrelated", receipt);
  assert.equal(store.get("review").drafts.get(active), edit);
  const newer = { ...edit };
  install("review", newer);
  store.settle(command.key, receipt);
  assert.equal(store.get("review").drafts.get(active), newer);
  store.track({ ...command, key: "new-save" }, "review", newer);
  store.settle("new-save", receipt);
  assert.equal(store.get("review"), undefined);
  assert.deepEqual(store.get("other").drafts.get(active), edit);
});

test("已结束核对或目标不一致的回执不得清除理由", () => {
  const { store, edit, active, command, receipt } = fixture();
  store.track(command, "review", edit);
  store.retainPending([]);
  store.settle(command.key, receipt);
  assert.equal(store.get("review").drafts.get(active), edit);
  for (const mismatch of [{ taskId: "other" }, { assignmentId: "other" }, { verdict: "revised" }]) {
    store.track(command, "review", edit);
    store.settle(command.key, { ...receipt, ...mismatch });
    assert.equal(store.get("review").drafts.get(active), edit);
  }
});

test("改判回执不能收起新版本或不同审稿的编辑", () => {
  const { store, edit, active, install, receipt } = fixture();
  const change = { key: "revise", input: { verdict: "revised" } };
  const revised = { ...receipt, verdict: "revised", reviewAssignmentId: "review" };
  store.track(change, "review", edit);
  store.settle(change.key, { ...revised, reviewAssignmentId: "other" });
  assert.equal(store.get("review").active, active);
  store.track(change, "review", edit);
  install("review", { ...edit, note: "新文字" });
  store.settle(change.key, revised);
  assert.equal(store.get("review").active, active);
});

test("最新裁决回执按任务和派发共享，保留标签及明确清空的理由", () => {
  const store = createReviewReasonDrafts("task");
  const old = { verdict: "accepted", updatedAt: "2026-12-23T00:00:01.000Z", note: "旧理由", reasonTags: ["旧标签"] };
  const target = { assignmentId: "original", verdict: old };
  const receipt = { taskId: "task", assignmentId: "original", verdict: "accepted",
    updatedAt: "2026-12-23T00:00:02.000Z", note: null, reasonTags: ["新标签"] };
  let notifications = 0;
  store.subscribeVerdict("original", () => notifications++);
  store.settle("checked-without-local-draft", receipt);
  assert.equal(notifications, 1);
  assert.equal(store.getVerdict("original"), receipt);
  assert.equal(store.verdictFor(target), receipt);
  assert.equal(store.verdictFor({ ...target }), receipt);
  assert.equal(store.verdictFor({ ...target, assignmentId: "review" }), old);
  store.settle("foreign", { ...receipt, taskId: "other", updatedAt: "2026-12-23T00:00:03.000Z" });
  store.observeAssignments(new Map([["original", { item: target }]]));
  assert.equal(store.verdictFor(target), receipt);
  assert.equal(notifications, 1);
});

test("未输入的编辑随最新同裁决确认值更新，实际输入独立且标签不取旧草稿", () => {
  const open = { assignmentId: "original", verdict: "accepted" };
  const old = { verdict: "accepted", reasonTags: ["旧标签"], note: "旧理由" };
  const recent = { verdict: "accepted", reasonTags: ["最新标签"], note: "最新理由" };
  assert.deepEqual(reviewReasonInput(open, old), old);
  assert.deepEqual(reviewReasonInput(open, recent), recent);
  assert.deepEqual(open, { assignmentId: "original", verdict: "accepted" });
  for (const note of ["新输入", "", old.note]) {
    const edited = { ...open, note };
    assert.deepEqual(reviewReasonInput(edited, recent), { ...recent, note });
    assert.deepEqual(reviewReasonInput(edited, { ...recent, verdict: "revised" }),
      { verdict: "accepted", reasonTags: [], note });
  }
  assert.deepEqual(reviewReasonInput(open, { ...recent, verdict: "revised" }),
    { verdict: "accepted", reasonTags: [], note: "" });
});

test("较新的详情替换已确认回执，迟到的回执和较旧的详情不能复活旧理由或旧裁决", () => {
  const store = createReviewReasonDrafts("task");
  const old = { taskId: "task", assignmentId: "original", verdict: "accepted",
    updatedAt: "2026-12-23T00:00:01.000Z", note: "旧理由", reasonTags: [] };
  const newReason = { ...old, updatedAt: "2026-12-23T00:00:02.000Z", note: "最新理由" };
  const revised = { ...old, updatedAt: "2026-12-23T00:00:03.000Z", verdict: "revised", note: "修订理由" };
  const target = { assignmentId: "original", verdict: old };
  const observe = verdict => store.observeAssignments(new Map([["original", { item: { ...target, verdict } }]]));
  observe(newReason);
  store.settle("late", old);
  assert.equal(store.verdictFor(target), newReason);
  observe(revised);
  store.settle("late-again", newReason);
  observe(old);
  assert.equal(store.getVerdict("original"), revised);
  assert.equal(store.verdictFor(target), revised);
});
