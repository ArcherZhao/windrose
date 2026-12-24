import { test } from "node:test";
import assert from "node:assert/strict";
import { dispatchTargets, projectDraftKey, sameTargetKind } from "./dispatch-targets.js";

const assistant = { id: "@windrose-assistant", name: "个人助理", kind: "assistant" };

test("助理未启用时保留普通项目目录", () => {
  assert.deepEqual(dispatchTargets(null), []);
  const projects = [{ id: "ordinary", name: "普通项目" }];
  assert.equal(dispatchTargets({ projects, assistantConflict: true }), projects);
});

test("助理作为独立目标，与普通项目同名时区分显示，保留目录可用状态", () => {
  const target = { ...assistant, directoryUnavailable: true };
  const project = { id: "project", name: "个人助理" };
  const snapshot = { assistant: target, projects: [project] };
  assert.deepEqual(dispatchTargets(snapshot), [target, { ...project, name: "个人助理（项目）" }]);
  assert.equal(snapshot.projects[0].name, "个人助理");
  assert.deepEqual(dispatchTargets({ projects: [project, target] }), [target, { ...project, name: "个人助理（项目）" }]);
});

test("助理草稿按工作机 UUID 隔离，普通项目沿用原草稿键", () => {
  assert.notEqual(projectDraftKey(assistant.id, "first", true), projectDraftKey(assistant.id, "second", true));
  assert.equal(projectDraftKey("other", "first", false), JSON.stringify(["project", "other"]));
  assert.equal(projectDraftKey(assistant.id, "first", false), JSON.stringify(["project", assistant.id]));
});

test("相同 ID 的普通项目和助理是不同类型的目标", () => {
  assert.equal(sameTargetKind(assistant, "assistant"), true);
  assert.equal(sameTargetKind(assistant, undefined), false);
  assert.equal(sameTargetKind({ id: assistant.id }, "assistant"), false);
  assert.equal(sameTargetKind({ id: assistant.id }, "project"), true);
  assert.equal(sameTargetKind(undefined, "assistant"), false);
});
