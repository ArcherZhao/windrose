import assert from "node:assert/strict";
import test from "node:test";

// theme.js touches the page only through these globals; storage refuses the theme key.
const stored = new Map();
globalThis.localStorage = {
  getItem: key => stored.get(key) ?? null,
  setItem(key, value) {
    if (key === "windrose.theme") throw new Error("QuotaExceededError");
    stored.set(key, value);
  },
  removeItem: key => stored.delete(key),
};
globalThis.document = { documentElement: { dataset: {} }, querySelectorAll: () => [] };
globalThis.window = { dispatchEvent() {} };

const { saveTheme, storedTheme, themeFromStorageEvent } = await import("./theme.js");

test("存储写入失败时，本页选的主题在重新读取和无关存储事件后仍然保留", () => {
  saveTheme("light");
  assert.equal(document.documentElement.dataset.theme, "light");
  // A remounted toggle reads storedTheme() for its initial mode.
  assert.equal(storedTheme(), "light");
  assert.equal(themeFromStorageEvent({ key: "windrose.sidebar-width" }), null);
  assert.equal(storedTheme(), "light");
  // Another page choosing a theme (here: back to system) replaces the unsaved choice.
  assert.equal(themeFromStorageEvent({ key: "windrose.theme" }), "system");
  assert.equal(storedTheme(), "system");
});
