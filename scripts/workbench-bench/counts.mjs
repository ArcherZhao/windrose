import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Precise coverage changes V8 optimization. Never enable it in latency runs.
export async function counts(page, artifact, entry, includeInput) {
  const code = readFileSync(artifact, "utf8");
  const client = await page.context().newCDPSession(page);
  await client.send("Profiler.enable");
  await client.send("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
  async function takeCoverage() {
    const { result } = await client.send("Profiler.takePreciseCoverage");
    const script = result.find(s => s.url.endsWith("/" + entry));
    return script.functions.map(fn => fn.ranges[0]);
  }
  async function read(mode) {
    await page.evaluate(async mode => {
      window.bench.prepare(mode);
      await window.bench.refresh();
      window.bench.check();
    }, mode);
    return takeCoverage();
  }
  // Identify one hot component by markers inside its V8 function range.
  // Offsets and minified names differ per production build.
  const initial = await read("machine");
  function locate(...tokens) {
    const matches = initial.filter(r => r.count >= 50 &&
      tokens.every(token => code.slice(r.startOffset, r.endOffset).includes(token)));
    assert.equal(matches.length, 1, tokens.join(", "));
    return matches[0].startOffset;
  }
  const components = {
    TaskCard: locate("overview-task-reason"),
    TaskListRow: locate("data-sidebar-actions"),
  };
  if (includeInput) components.OverviewSidebarRow = locate("task-link-title", "archiveUuid:", "statusPending:");
  function calls(functions) {
    return Object.fromEntries(Object.entries(components).map(([name, offset]) =>
      [name, functions.find(fn => fn.startOffset === offset)?.count ?? 0]));
  }
  const result = {};
  for (const mode of ["none", "one", "machine"]) {
    result[mode] = calls(await read(mode));
  }
  if (includeInput) {
    const input = page.locator(await page.evaluate(() => window.bench.input));
    for (const kind of ["inputIdle", "inputPoll"]) {
      await input.focus();
      await input.fill("");
      await page.evaluate(async id => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        window.bench.arm(id);
      }, kind + "0");
      await takeCoverage();
      await page.keyboard.press("t");
      await page.evaluate(() => window.bench.finish());
      result[kind] = calls(await takeCoverage());
    }
  }
  await client.send("Profiler.stopPreciseCoverage");
  await client.detach();
  assert(result.one.TaskCard && result.one.TaskListRow);
  return result;
}
