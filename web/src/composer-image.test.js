import assert from "node:assert/strict";
import test from "node:test";
import { canAttachDraftImage } from "./composer-image.js";

test("同一浏览器页面的截图名额跨工作机共享，替换不占新名额", () => {
  const imageDraft = { image: {} };
  const local = new Map([["project", imageDraft], ["task", imageDraft]]);
  const remote = new Map([["project", imageDraft], ["task", { instruction: "未提交" }]]);
  const another = new Map();
  const workspaces = [local, remote, another];

  assert.equal(canAttachDraftImage(workspaces, remote, "task"), true);
  remote.set("task", imageDraft);
  assert.equal(canAttachDraftImage(workspaces, another, "project"), false);
  assert.equal(canAttachDraftImage(workspaces, remote, "project"), true);
  local.delete("task");
  assert.equal(canAttachDraftImage(workspaces, another, "project"), true);
});
