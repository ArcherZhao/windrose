import assert from "node:assert/strict";
import test from "node:test";
import { closeExtra, closePanel, currentTab, emptyPanel, openExtra, openPanel } from "./side-panel-state.js";

const evidence = { kind: "evidence", id: "a" };
const document = { kind: "document", path: "README.md" };

test("默认显示第一个固定标签，选中的标签消失后回退", () => {
  assert.equal(currentTab(emptyPanel, ["graph", "changes"]), "graph");
  assert.equal(currentTab(openPanel(emptyPanel, "changes"), ["graph", "changes"]), "changes");
  assert.equal(currentTab(openPanel(emptyPanel, "graph"), ["changes", "extra"]), "changes");
  assert.equal(currentTab(emptyPanel, []), null);
});

test("临时标签从已打开的侧栏进入，关闭后回到之前的标签", () => {
  const opened = openExtra(openPanel(emptyPanel, "changes"), evidence, "changes");
  assert.equal(opened.tab, "extra");
  assert.deepEqual(closeExtra(opened), { open: true, tab: "changes" });
});

test("替换临时标签时仍记得最初的标签", () => {
  const first = openExtra(openPanel(emptyPanel, "graph"), evidence, "graph");
  const second = openExtra(first, document, "extra");
  assert.deepEqual(second.extra, document);
  assert.equal(closeExtra(second).tab, "graph");
});

test("侧栏原本关闭时，关闭临时标签会恢复原来的开关状态", () => {
  assert.deepEqual(closeExtra(openExtra(closePanel(emptyPanel), document, null)), { open: false, tab: undefined });
  // Not closed by the user, so the graph may still open by itself later.
  assert.deepEqual(closeExtra(openExtra(emptyPanel, document, null)), { open: undefined, tab: undefined });
});

test("在其他标签时关闭临时标签，不影响当前标签", () => {
  const opened = openExtra(openPanel(emptyPanel, "graph"), document, "graph");
  assert.deepEqual(closeExtra(openPanel(opened, "changes")), { open: true, tab: "changes" });
});
