import assert from "node:assert/strict";
import test from "node:test";
import { absoluteLink, compactGroups, deleteTaskPrompt, editableTaskTitle, menuAnchor, selectionContains, taskRowGroups,
  taskTitleProblem } from "./context-menu-model.js";

globalThis.DOMRect ??= class { static fromRect({ x, y, width, height }) { return { x, y, width, height, left: x, top: y }; } };

const labels = groups => groups.map(group => group.map(entry => entry.label));

test("compactGroups drops falsy entries, empty groups and empty submenus", () => {
  const run = () => {};
  const groups = compactGroups([
    [false, { key: "a", label: "A", onSelect: run }, null],
    [false],
    [{ key: "sub", label: "Sub", items: [[false], []] }],
    [{ key: "sub2", label: "Sub2", items: [[{ key: "b", label: "B", onSelect: run }, undefined]] }],
  ]);
  assert.deepEqual(labels(groups), [["A"], ["Sub2"]]);
  assert.deepEqual(labels(groups[1][0].items), [["B"]]);
});

test("taskRowGroups orders navigation, organisation, then destructive actions", () => {
  const run = () => {};
  const full = taskRowGroups({ open: run, openInNewTab: run, copyLink: run, pinned: true, onTogglePin: run,
    rename: { run }, newTask: { label: "在「示例」新建任务", run }, archive: { run }, remove: { run } });
  assert.deepEqual(labels(full), [["打开", "在新标签页打开", "复制任务链接"], ["取消置顶", "重命名", "在「示例」新建任务"], ["归档", "删除…"]]);
  assert.equal(full[2][1].danger, true);

  const blocked = taskRowGroups({ open: run, archive: { run, blocked: true, disabled: true }, remove: { run, blocked: true, disabled: true } });
  assert.deepEqual(labels(blocked), [["打开"], ["归档（有待处理项）", "删除（有待处理项）"]]);
  assert.equal(blocked[1][0].disabled, true);
});

test("titles fold control characters and are checked like the server", () => {
  assert.equal(editableTaskTitle("一\n二 三\t四"), "一 二 三 四");
  assert.equal(editableTaskTitle(null), "");
  assert.equal(taskTitleProblem("   "), "任务标题不能为空。");
  assert.equal(taskTitleProblem("字".repeat(161)), "任务标题最多 160 个字符。");
  assert.equal(taskTitleProblem(" 好标题 "), "");
});

test("delete prompts say whether the task is archived first", () => {
  assert.equal(deleteTaskPrompt("  旧\n任务 ", true), "删除「旧 任务」？删除后无法在 Windrose 恢复。");
  assert.match(deleteTaskPrompt("", false), /^删除「未命名任务」？\n任务会先归档再删除/);
});

test("menuAnchor uses the pointer, or the element for keyboard opens", () => {
  const element = { getBoundingClientRect: () => ({ left: 10, bottom: 50, width: 100 }) };
  assert.deepEqual(menuAnchor({ clientX: 5, clientY: 6, element }).getBoundingClientRect(), { x: 5, y: 6, width: 0, height: 0, left: 5, top: 6 });
  assert.deepEqual(menuAnchor({ keyboard: true, clientX: 5, clientY: 6, element }).getBoundingClientRect().x, 26);
  assert.deepEqual(menuAnchor({ clientX: 0, clientY: 0, element }).getBoundingClientRect().y, 50);
});

test("absoluteLink and selectionContains", () => {
  assert.equal(absoluteLink("/?task=1#result-2", "https://example.test/w/abc/"), "https://example.test/?task=1#result-2");
  assert.equal(absoluteLink("?task=1", "https://example.test/w/abc/"), "https://example.test/w/abc/?task=1");
  const range = { getClientRects: () => [{ left: 0, right: 10, top: 0, bottom: 10 }] };
  assert.equal(selectionContains(range, 5, 5), true);
  assert.equal(selectionContains(range, 15, 5), false);
  assert.equal(selectionContains(null, 5, 5), false);
});
