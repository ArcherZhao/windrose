import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store } from "./store.ts";

const actor = "owner";
const input = { instruction: "补充原文" };
const target = (id: string) => `/api/assignments/${id}/steer`;

test("补充回执按请求键防重且终态不可修改，拒绝后清除不确定标记", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "普通任务");
  const route = target(assignmentId);
  const begin = (body = input) => store.beginAppend(actor, "key", route, body, taskId, assignmentId);
  assert.deepEqual(begin(), { status: 202, body: { outcome: "pending", taskId, assignmentId } });
  assert.equal(begin().body.outcome, "pending");
  assert.equal(Object.values(store.receipt(actor, "key")!.body).includes(input.instruction), false);
  assert.throws(() => begin({ instruction: "不同正文" }), { status: 409 });
  assert.throws(() => store.command(actor, "key", "/stop", {}, () => ({ status: 202, body: {} })), { status: 409 });

  assert.equal(store.finishAppend(actor, "key", "rejected").body.outcome, "rejected");
  assert.equal(store.finishAppend(actor, "key", "accepted").body.outcome, "rejected");
  assert.equal(begin().body.outcome, "rejected");
  store.succeed(assignmentId, "纯文本答复");
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  assert.equal(store.taskDetail(taskId).assignments[0].processFeedback, undefined);
});

test("重启后仅把未结算的补充改为未知，保留普通命令与已经确认的结果", t => {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-append-recovery-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = join(cwd, "windrose.sqlite");
  const first = new Store(database);
  const { taskId, assignmentId } = first.createTask("project", "codex", "普通任务");
  first.beginAppend(actor, "accepted", target(assignmentId), input, taskId, assignmentId);
  first.finishAppend(actor, "accepted", "accepted");
  first.beginAppend(actor, "lost", target(assignmentId), input, taskId, assignmentId);
  first.command(actor, "other", "/stop", {}, () => ({ status: 202, body: { assignmentId } }));
  first.succeed(assignmentId, "主轮完成");
  first.close();

  const store = new Store(database);
  t.after(() => store.close());
  store.recover();
  assert.equal(store.receipt(actor, "accepted")!.body.outcome, "accepted");
  assert.equal(store.receipt(actor, "other")!.status, 202);
  assert.equal(store.receipt(actor, "lost")!.body.outcome, "unknown");
  assert.equal(store.finishAppend(actor, "lost", "accepted").body.outcome, "unknown");
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, true);
});

test("审稿只提示有内容的后续工作，空快照可以显式清除", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const { taskId, assignmentId } = store.createTask("project", "codex", "普通任务");
  store.succeed(assignmentId, "主轮完成");
  const followup = {
    childKey: "followup", sessionId: "root", parentId: "root", generation: 1,
    title: "父会话后续工作", text: "", state: "idle", cancelSupported: false,
  } as const;
  store.saveProcessFeedback(assignmentId, {
    subagents: [followup, { ...followup, childKey: "real-child", sessionId: "child", text: "子任务回复" }],
  });
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  store.saveProcessFeedback(assignmentId, { subagents: [{ ...followup, text: "后续回复" }] });
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, true);
  store.saveProcessFeedback(assignmentId, undefined);
  assert.equal(store.reviewSource(taskId, assignmentId).hasUnreviewedFollowup, false);
  assert.equal(store.taskDetail(taskId).assignments[0].processFeedback, undefined);
});
