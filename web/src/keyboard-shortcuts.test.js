import assert from "node:assert/strict";
import test from "node:test";
import { matchesShortcut, shortcutAria, shortcutHelpRows, shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";

test("快捷键提示显示当前平台的键位，辅助技术可读取全部绑定", () => {
  assert.equal(shortcutLabel(shortcuts.commandMenu, "MacIntel"), "⌘K");
  assert.equal(shortcutLabel(shortcuts.commandMenu, "Win32"), "Ctrl+K");
  assert.equal(shortcutLabel(shortcuts.shortcutHelp, "iPad"), "⌘/");
  assert.equal(shortcutLabel(shortcuts.shortcutHelp, "Linux x86_64"), "Ctrl+/");
  assert.equal(shortcutLabel(shortcuts.newTask, "MacIntel"), "⌘⌥N");
  assert.equal(shortcutLabel(shortcuts.newTask, "Win32"), "Ctrl+Alt+N");
  assert.equal(shortcutLabel(shortcuts.forceDispatch, "MacIntel"), "⌘Enter");
  assert.equal(shortcutLabel(shortcuts.forceDispatch, "Win32"), "");
  assert.equal(shortcutLabel(shortcuts.controlNewline, "MacIntel"), "Ctrl+Enter");
  assert.equal(shortcutLabel(shortcuts.previousOption, "MacIntel"), "↑");
  assert.equal(shortcutLabel(shortcuts.close, "Win32"), "Esc");
  assert.equal(shortcutAria(shortcuts.newTask), "Meta+Alt+N Control+Alt+N");
  assert.equal(shortcutAria(shortcuts.shortcutHelp), "Meta+/ Control+/");
  assert.equal(shortcutAria(shortcuts.dispatch, shortcuts.forceDispatch), "Enter Meta+Enter");
});

test("按键匹配忽略字母大小写，区分修饰键", () => {
  assert.equal(matchesShortcut({ key: "K", metaKey: true }, shortcuts.commandMenu), true);
  assert.equal(matchesShortcut({ key: "k", ctrlKey: true }, shortcuts.commandMenu), true);
  assert.equal(matchesShortcut({ key: "k", metaKey: true, ctrlKey: true }, shortcuts.commandMenu), false);
  assert.equal(matchesShortcut({ key: "K", metaKey: true, shiftKey: true }, shortcuts.commandMenu), false);
  assert.equal(matchesShortcut({ key: "Enter", ctrlKey: true }, shortcuts.dispatch), false);
  assert.equal(matchesShortcut({ key: "Enter", ctrlKey: true }, shortcuts.controlNewline), true);
  assert.equal(matchesShortcut({ key: "Enter", shiftKey: true }, shortcuts.shiftNewline), true);
  assert.equal(matchesShortcut({ key: "Enter", altKey: true }, shortcuts.altNewline), true);
  assert.equal(matchesShortcut({ key: "ArrowUp", ctrlKey: true }, shortcuts.previousOption), false);
  assert.equal(matchesShortcut({ key: "ArrowUp", ctrlKey: true }, shortcuts.previousOption, { allowExtraModifiers: true }), true);
  assert.equal(matchesShortcut({ key: "Enter", shiftKey: true }, shortcuts.controlNewline, { allowExtraModifiers: true }), false);
  const closeBinding = shortcuts.close.bindings[0];
  closeBinding.key = "F2";
  try {
    assert.equal(matchesShortcut({ key: "F2" }, shortcuts.close), true);
    assert.equal(matchesShortcut({ key: "Escape" }, shortcuts.close), false);
  } finally {
    closeBinding.key = "Escape";
  }
});

test("允许需要 Shift 才能输入斜杠的布局及 macOS Option+N 重音键", () => {
  assert.equal(matchesShortcut({ key: "/", ctrlKey: true, shiftKey: true }, shortcuts.shortcutHelp), true);
  assert.equal(matchesShortcut({ key: "?", ctrlKey: true, shiftKey: true }, shortcuts.shortcutHelp), false);
  assert.equal(matchesShortcut({ key: "Dead", code: "KeyN", metaKey: true, altKey: true }, shortcuts.newTask), true);
  assert.equal(matchesShortcut({ key: "Dead", code: "KeyU", metaKey: true, altKey: true }, shortcuts.newTask), false);
  assert.equal(matchesShortcut({ key: "Dead", code: "KeyN", metaKey: true }, shortcuts.newTask), false);
  assert.equal(matchesShortcut({ key: "n", ctrlKey: true, altKey: true }, shortcuts.newTask), true);
});

test("帮助复用派发、换行和侧栏调宽的键位", () => {
  const help = Object.fromEntries(shortcutHelpRows.map(row => [
    row.label, row.shortcuts.map(shortcut => shortcutLabel(shortcut, "MacIntel")).filter(Boolean).join(" / "),
  ]));
  assert.equal(help.派发指令, "Enter / ⌘Enter");
  assert.equal(help.在指令框内换行, "Shift+Enter / Ctrl+Enter / Alt+Enter");
  assert.equal(help.聚焦侧栏分隔条后调整宽度, "← / →");
});
