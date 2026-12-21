import assert from "node:assert/strict";
import { record, extract } from "../solid-bench/trace.mjs";

const delayFor = i => (i * 7) % 16;

// A faster filter close may move the next key earlier in the same frame.
// Keep both time origins for the very same character presentation.
function addFilterTiming(events, samples) {
  let previousOpen = -Infinity;
  for (const sample of samples) {
    const mark = events.find(e => e.name === "start-" + sample.id);
    if (sample.id.startsWith("open")) {
      previousOpen = events.find(e => e.name === "ready-" + sample.id).ts;
      continue;
    }
    const key = events.findLast(e => e.pid === mark.pid && e.ts <= mark.ts &&
      e.name === "EventTiming" && e.ph === "b" && e.args.data.type === "keydown");
    const close = events.findLast(e => e.pid === mark.pid && e.ts < key.ts &&
      e.name === "EventDispatch" && e.args.data.type === "click");
    assert(close && close.ts > previousOpen && close.dur >= 0, "Missing filter close: " + sample.id);
    sample.closeDispatch = close.dur / 1000;
    sample.closeToKey = (key.ts - close.ts) / 1000;
    sample.closeToPresent = (key.ts - close.ts + Math.round(sample.ms * 1000)) / 1000;
  }
}

export async function interact(page, mobile, { size, warm, round = 0, input: inputOnly = false }) {
  const input = page.locator(await page.evaluate(() => window.bench.input));
  const button = page.locator(mobile ? ".overview-search button[aria-expanded]" : ".overview-task .task-list-row-menu").first();
  const action = page.locator(await page.evaluate(() => window.bench.action)).first();
  if (mobile && await action.isVisible()) await button.tap();

  const samples = [];
  async function isolated(kind) {
    async function once(i) {
      await input.focus();
      await input.fill("");
      await page.evaluate(async ({ id, delayMs }) => {
        if (document.activeElement !== document.querySelector(window.bench.input)) throw Error("Input not focused");
        window.bench.arm(id);
        // Settle the previous interaction, then vary the keydown phase within
        // a nominal 16 ms frame to avoid favoring one build's dispatch timing.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
          if (delayMs) setTimeout(resolve, delayMs);
          else resolve();
        })));
      }, { id: kind + i, delayMs: delayFor(i) });
      await page.keyboard.press("t");
      await page.evaluate(() => window.bench.finish());
    }
    for (let i = 0; i < warm; i++) await once(i);
    const stop = await record(page);
    for (let i = 0; i < size; i++) await once(i);
    const measured = extract(await stop(), size / 2);
    samples.push(...measured.map((sample, i) => {
      assert.equal(sample.id, kind + i);
      return { ...sample, delayMs: delayFor(i) };
    }));
    await input.fill("");
  }
  // Alternate the order of the two independently timed input cases each round.
  for (const kind of (round % 2 ? ["inputPoll", "inputIdle"] : ["inputIdle", "inputPoll"])) {
    await isolated(kind);
  }

  if (inputOnly) return samples;

  // The original sequence is retained as its own continuous interaction case:
  // open and close the menu/filters, then immediately enter the next character.
  async function inputAndOpen(i) {
    await input.focus();
    await page.evaluate(id => window.bench.arm(id), "inputChain" + i);
    await page.keyboard.press("t");
    await page.evaluate(() => window.bench.finish());
    await input.fill("");

    if (!mobile) await button.hover();
    await page.evaluate(id => window.bench.arm(id), "open" + i);
    if (mobile) await button.tap();
    else await button.click();
    await page.evaluate(() => window.bench.finish());
  }
  async function close() {
    if (mobile) await button.tap();
    else await page.keyboard.press("Escape");
    await action.waitFor({ state: "hidden" });
  }
  for (let i = 0; i < warm; i++) {
    await inputAndOpen(i);
    if (i < warm - 1) await close();
  }
  // Start tracing before the last warmup closes, so setup never delays a key.
  const stop = await record(page);
  for (let i = 0; i < size; i++) {
    await close();
    await inputAndOpen(i);
  }
  const events = await stop();
  await close();
  const chain = extract(events, size);
  if (mobile) addFilterTiming(events, chain);
  samples.push(...chain);
  return samples;
}
