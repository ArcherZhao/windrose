import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import { validateOverview } from "../../web/src/workspace-overview.js";
import { install } from "./page.mjs";

test("a one-row poll rejects stale or missing sidebar status even with the correct title and card", async () => {
  let cards, side;
  const window = { setTimeout() {} };
  const document = {
    querySelectorAll: selector => selector.startsWith(".workspace-overview") ? cards : side,
  };
  runInNewContext(`(${install})({count: 50, mobile: false})`, {
    window, document, Response, URL, location: { href: "https://workbench.test/" },
    addEventListener() {}, requestAnimationFrame: resolve => resolve(),
  });

  async function poll() {
    const { sections } = validateOverview(await (await window.fetch("/w/machine0/api/overview")).json());
    const items = [...sections.active.items, ...sections.delivered.items];
    cards = items.map(item => ({
      querySelector: selector => selector === ".overview-task-state"
        ? { dataset: { state: item.state } } : { textContent: item.objective },
    }));
    side = items.map(item => ({
      querySelector: selector => selector === ".task-status-dot"
        ? { classList: { contains: name => name === item.state } } : { textContent: item.objective },
    }));
    window.setTimeout(poll, 4500);
  }
  await poll();
  window.bench.check();
  const old = side[0];
  window.bench.prepare("one");
  await window.bench.refresh();
  window.bench.check();
  side[0] = old;
  assert.throws(window.bench.check, /Stale sidebar status 0: expected running/);
  side[0] = { querySelector: selector => selector === ".task-status-dot" ? null : { textContent: "Task 1" } };
  assert.throws(window.bench.check, /Stale sidebar status 0: expected running/);
});
