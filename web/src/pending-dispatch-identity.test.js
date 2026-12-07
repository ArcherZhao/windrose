import assert from "node:assert/strict";
import test from "node:test";
import { dispatchImageDigest, dispatchMaterialDigest, matchesPendingDispatch } from "./pending-dispatch-identity.js";

const basePath = "/api/tasks/task/assignments";
const draftKey = JSON.stringify(["task", "task"]);
const original = {
  key: "original", path: `${basePath}/recent`, receiptMissing: true, workstationUuid: "mac",
  input: { instruction: "继续检查", toolId: "codex", resumeFromAssignmentId: "first" },
};
const assignments = [
  { assignmentId: "first", toolId: "codex", sessionId: "same-session" },
  { assignmentId: "later", toolId: "codex", sessionId: "same-session" },
];

function candidate(target = {}, options = {}) {
  return { draftKey, path: basePath, workstationUuid: "mac", input: { instruction: "继续检查", toolId: "codex", ...target }, ...options };
}

test("默认、历史和手选同一工具会话都命中原请求", () => {
  const fromList = candidate({ sessionId: "same-session" });
  const fromHistory = candidate({ resumeFromAssignmentId: "later" });
  assert.equal(matchesPendingDispatch(original, fromList, assignments), true);
  assert.equal(matchesPendingDispatch(original, fromHistory, assignments), true);
  const saved = { ...original, dispatchIdentity: { sessionId: "same-session" } };
  assert.equal(matchesPendingDispatch(saved, fromList, []), true);
  assert.equal(matchesPendingDispatch(saved, candidate({ sessionId: "different-session" }), []), false);
  assert.equal(matchesPendingDispatch(saved, candidate(), []), false);
});

test("已建立的分支按实际会话匹配，未建分支按来源匹配", () => {
  const forkPath = `${basePath}/fork`;
  const fork = { ...original, path: forkPath, input: { instruction: "继续检查", toolId: "codex", forkFromAssignmentId: "fork" } };
  const established = [{ assignmentId: "fork", toolId: "codex", forkStatus: "created", forkTargetSessionId: "branch" }];
  const branch = candidate({ sessionId: "branch" });
  assert.equal(matchesPendingDispatch(fork, branch, established), true);
  assert.equal(matchesPendingDispatch({ ...fork, dispatchIdentity: { sessionId: "branch" } }, branch), true);
  assert.equal(matchesPendingDispatch(fork, candidate({ sessionId: "parent" }), established), false);
  assert.equal(matchesPendingDispatch(fork, branch, []), false);
  assert.equal(matchesPendingDispatch(fork, candidate({ forkFromAssignmentId: "fork" }, { path: forkPath }), []), true);
});

test("旧记录的会话不可查时，只保护原编辑范围里的可能重复续聊", () => {
  const fromList = candidate({ sessionId: "possibly-same" });
  assert.equal(matchesPendingDispatch(original, fromList, []), true);
  assert.equal(matchesPendingDispatch(original, { ...fromList, workstationUuid: "other" }, []), false);
  assert.equal(matchesPendingDispatch(original, { ...fromList, draftKey: JSON.stringify(["task", "other"]) }, []), false);
  assert.equal(matchesPendingDispatch(original, candidate({ sessionId: "possibly-same", toolId: "hermes" }), []), false);
  assert.equal(matchesPendingDispatch(original, candidate(), []), false);
  assert.equal(matchesPendingDispatch(original, candidate({ forkFromAssignmentId: "first" }, { path: `${basePath}/fork` }), []), false);
});

test("材料指纹忽略对象属性顺序，区分实际内容且能匹配已隐藏正文的记录", async () => {
  const originalMaterial = { text: "版本 A", includeTests: true };
  const originalDigest = await dispatchMaterialDigest(originalMaterial);
  const changedMaterial = { text: "版本 B", includeTests: true };
  const changedDigest = await dispatchMaterialDigest(changedMaterial);
  assert.match(originalDigest, /^[a-f0-9]{64}$/u);
  assert.equal(await dispatchMaterialDigest({ includeTests: true, text: "版本 A" }), originalDigest);
  assert.notEqual(originalDigest, changedDigest);
  const path = `${basePath}/material`;
  const handoff = {
    ...original, path, materialTextMissing: true, dispatchIdentity: { materialDigest: originalDigest },
    input: { instruction: "继续检查", toolId: "codex", sourceResultId: "result", material: { includeTests: true } },
  };
  const submit = (material, materialDigest) => candidate({ sourceResultId: "result", material }, {
    path, dispatchIdentity: { materialDigest },
  });
  assert.equal(matchesPendingDispatch(handoff, submit(originalMaterial, originalDigest), []), true);
  assert.equal(matchesPendingDispatch(handoff, submit(changedMaterial, changedDigest), []), false);
  const olderHandoff = { ...handoff, materialTextMissing: false, dispatchIdentity: undefined, input: { ...handoff.input, material: originalMaterial } };
  assert.equal(matchesPendingDispatch(olderHandoff, submit(originalMaterial, originalDigest), []), true);
  assert.equal(matchesPendingDispatch(olderHandoff, submit(changedMaterial, changedDigest), []), false);
  const redactedLegacyHandoff = { ...handoff, dispatchIdentity: undefined };
  assert.equal(matchesPendingDispatch(redactedLegacyHandoff, submit(changedMaterial, changedDigest), []), true);
  assert.equal(matchesPendingDispatch(redactedLegacyHandoff, submit(undefined, undefined), []), false);
});

test("截图按上传字节匹配，重新选择同一文件不能给原指令生成新键", async () => {
  const imageDigest = await dispatchImageDigest(new File(["same bytes"], "first.png"));
  const sameDigest = await dispatchImageDigest(new File(["same bytes"], "renamed.png"));
  const changedDigest = await dispatchImageDigest(new File(["different bytes"], "first.png"));
  const withImage = {
    ...original, input: { ...original.input, imageId: "original-image" },
    draft: { key: draftKey, imageDraftId: "first-file" }, dispatchIdentity: { sessionId: "same-session", imageDigest },
  };
  const submit = digest => candidate({ sessionId: "same-session" }, { hasImage: true, dispatchIdentity: { imageDigest: digest } });
  assert.equal(matchesPendingDispatch(withImage, submit(sameDigest), []), true);
  assert.equal(matchesPendingDispatch(withImage, submit(changedDigest), []), false);
  assert.equal(matchesPendingDispatch(withImage, candidate({ sessionId: "same-session" }), []), false);
  assert.equal(matchesPendingDispatch({ ...withImage, dispatchIdentity: { sessionId: "same-session" } }, submit(changedDigest), []), true);
});
