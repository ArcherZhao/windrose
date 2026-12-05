import assert from "node:assert/strict";
import test from "node:test";
import { replaceDraftRevision } from "./pwa-drafts.js";

test("两窗口从同一底稿保存时保留分支，继续编辑只替换该窗口的分支", () => {
  const initial = replaceDraftRevision([], null, "base", "共同草稿");
  const firstSaved = replaceDraftRevision(initial, "base", "window-a", "窗口 A 草稿");
  const bothSaved = replaceDraftRevision(firstSaved, "base", "window-b", "窗口 B 草稿");

  assert.deepEqual(bothSaved.map(({ revision, text }) => [revision, text]), [
    ["window-a", "窗口 A 草稿"],
    ["window-b", "窗口 B 草稿"],
  ]);
  const updated = replaceDraftRevision(bothSaved, "window-a", "window-a2", "更新后的 A 草稿");
  assert.deepEqual(updated.map(({ revision }) => revision), ["window-b", "window-a2"]);
});

test("重复保存同一修订不复制草稿，旧回执不能抹掉新输入", () => {
  const submitted = replaceDraftRevision([], null, "submitted", "已派发文字");
  assert.equal(replaceDraftRevision(submitted, null, "submitted", "已派发文字"), submitted);
  const updated = replaceDraftRevision(submitted, "submitted", "new", "新草稿");
  assert.equal(replaceDraftRevision(updated, "submitted", null, ""), updated);
  assert.deepEqual(replaceDraftRevision(updated, "new", null, ""), []);
});

test("派发设置可以独立成稿，旧回执只能清除原修订", () => {
  const settings = { sessionMode: "existing" };
  const configured = replaceDraftRevision([], null, "settings", "", settings);
  assert.deepEqual(configured.map(({ revision, text, schemaVersion, dispatch }) => ({ revision, text, schemaVersion, dispatch })), [
    { revision: "settings", text: "", schemaVersion: 2, dispatch: settings },
  ]);
  const updated = replaceDraftRevision(configured, "settings", "new", "", { ...settings, sessionId: "thread" });
  assert.equal(replaceDraftRevision(updated, "settings", null, ""), updated);
  assert.deepEqual(replaceDraftRevision(updated, "new", null, ""), []);
});

test("文本相同的草稿分支仍分别保留文件引用", () => {
  const instructionParts = [{ type: "text", text: "检查 " }, { type: "project_file", path: "README.md" }];
  const fileReferenceBinding = { workstationUuid: "workstation", projectId: "project", directoryToken: "directory" };
  const original = replaceDraftRevision([], null, "reference", "检查 README.md", undefined, undefined, { instructionParts, fileReferenceBinding });
  const both = replaceDraftRevision(original, null, "plain", "检查 README.md");
  assert.deepEqual(both.map(item => [item.revision, item.instructionParts]), [
    ["reference", instructionParts], ["plain", undefined],
  ]);
  assert.deepEqual(both.map(item => item.fileReferenceBinding), [fileReferenceBinding, undefined]);
});
