import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { chromium, expect } from "@playwright/test";
import { record, extract } from "../solid-bench/trace.mjs";
import { conversationFixture, historyTurns } from "./conversation-fixture.mjs";
import { installConversationMarks } from "./conversation-page.mjs";
import { useConversationCounts } from "./conversation-counts.mjs";
import { runMetadata } from "./run-state.mjs";

const dir = import.meta.dirname;
const quick = process.argv.includes("--quick");
const countsOnly = process.argv.includes("--counts");
const output = resolve(dir, "dist", quick ? "conversation-quick.json.gz" : "conversation-samples.json.gz");
const countsFile = resolve(dir, "dist", quick ? "conversation-counts-quick.json" : "conversation-counts.json");
const variants = ["wide", "complete"];
const metadata = (version) => ({
  ...runMetadata(quick, version, "complete"), historyTurns,
  ...(countsOnly ? { rounds: 1 } : {}),
  stream: "parsed SSE snapshot read to matching frame",
  input: "trusted keydown to matching frame",
  streamIntervalMs: 200,
});

function assetRoot(variant) {
  return resolve(dir, "dist", "complete-build", variant);
}

function fingerprint(variant, maps = false) {
  const root = assetRoot(variant);
  const files = readdirSync(root, { recursive: true }).filter(name => maps ? name.endsWith(".js.map") :
    /\.(?:js|css|html|json)$/.test(name)).toSorted();
  const hash = createHash("sha256");
  for (const name of files) hash.update(name).update(readFileSync(join(root, name)));
  return hash.digest("hex");
}

function scriptsFingerprint() {
  const hash = createHash("sha256");
  for (const name of [
    "conversation.mjs", "conversation-fixture.mjs", "conversation-page.mjs",
    "conversation-counts.mjs", "run-state.mjs", "../solid-bench/trace.mjs",
  ]) hash.update(name).update(readFileSync(resolve(dir, name)));
  return hash.digest("hex");
}

function streamSamples(events, size) {
  const marks = events.filter(event => event.name.startsWith("start-stream"));
  assert.equal(marks.length, size);
  return marks.map((mark, i) => {
    const id = mark.name.slice(6);
    const limit = marks[i + 1]?.ts ?? Infinity;
    const ready = events.find(event => event.name === "ready-" + id);
    assert(ready && ready.ts < limit, "Missing stream feedback: " + id);
    const ends = events.filter(event => event.name === "AnimationFrame" && event.ph === "e" &&
      event.ts >= ready.ts && event.ts < limit && event.pid === mark.pid);
    let present;
    for (const end of ends) {
      const begin = events.findLast(event => event.name === "AnimationFrame" && event.ph === "b" &&
        event.pid === mark.pid && event.id2.local === end.id2.local && event.ts <= end.ts);
      if (begin) present = events.find(event => event.name === "AnimationFrame::Presentation" &&
        event.pid === mark.pid && event.args.id === begin.args.id && event.ts >= end.ts);
      if (present) break;
    }
    assert(present?.ts < limit && present.ts >= ready.ts, "No stream presentation: " + id);
    return { id, ms: (present.ts - mark.ts) / 1000, ready: (ready.ts - mark.ts) / 1000 };
  });
}

function percentile(samples, q, key = "ms") {
  const values = samples.map(sample => sample[key]).toSorted((a, b) => a - b);
  return values[Math.ceil(values.length * q) - 1].toFixed(2);
}

function report(data) {
  for (const mobile of [false, true]) for (const scenario of ["short-input", "long-input", "long-stream"]) {
    for (const variant of variants) {
      const runs = data.runs.filter(run => run.variant === variant && run.mobile === mobile && run.scenario === scenario);
      const samples = runs.flatMap(run => run.samples);
      if (!samples.length) continue;
      console.log(mobile ? "mobile" : "desktop", scenario, variant, samples.length,
        percentile(samples, .5), percentile(samples, .95),
        "readyP50", percentile(samples, .5, "ready"),
        "roundP95", ...runs.map(run => percentile(run.samples, .95)));
    }
  }
}

async function open(browser, origin, taskId, mobile, variant) {
  const page = await browser.newPage({
    locale: "zh-CN", timezoneId: "Asia/Shanghai", serviceWorkers: "block",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile,
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.addInitScript(installConversationMarks);
  const counts = countsOnly ? await useConversationCounts(page, assetRoot(variant)) : undefined;
  try {
    await page.goto(origin + "/?task=" + taskId);
    const input = page.getByRole("textbox", { name: "指令", exact: true });
    await expect(input).toBeVisible();
    await expect(page.locator("article[data-assignment]").last()).toBeVisible();
    const enabledInput = async () => {
      await expect(input).toBeEditable();
      await input.focus();
      await expect(input).toBeFocused();
      await page.evaluate(() => window.conversationBench.settle());
    };
    return { page, input, errors, counts, enabledInput };
  } catch (error) {
    console.error(errors, (await page.locator("body").innerText()).slice(-600));
    await page.close();
    throw error;
  }
}

async function inputScenario(browser, fixture, variant, mobile, taskId, expectedTurns, meta) {
  const { page, input, errors, counts, enabledInput } = await open(browser, fixture.origin, taskId, mobile, variant);
  try {
    await expect(page.locator("article[data-assignment]")).toHaveCount(expectedTurns);
    await expect(page.locator("article[data-assignment] .message-markdown").last()).toBeVisible();
    await enabledInput();
    const loadedReplies = await page.locator("article[data-assignment] .message-markdown").count();
    const prepare = async () => {
      if ((await input.textContent())?.trim() !== "草稿") await input.fill("草稿");
      await page.keyboard.press("End");
      await expect(input).toBeFocused();
      await page.evaluate(() => window.conversationBench.settle());
    };
    let sampleId = 0;
    async function action() {
      await page.evaluate(({ id, delayMs }) => {
        window.conversationBench.arm({ kind: "input", id, selector: ".instruction-editor-control", text: "草稿t" });
        return new Promise(resolve => setTimeout(resolve, delayMs));
      }, { id: "input" + sampleId, delayMs: (sampleId++ * 7) % 16 });
      await page.keyboard.press("t");
      await page.evaluate(() => window.conversationBench.finish());
      await expect(input).toHaveText("草稿t");
      await expect(input).toBeFocused();
    }
    if (counts) await counts.identify();
    for (let i = 0; i < meta.warm; i++) { await prepare(); await action(); }
    let result;
    if (counts) result = await counts.sample(prepare, action, meta.size);
    else {
      const stop = await record(page);
      for (let i = 0; i < meta.size; i++) { await prepare(); await action(); }
      result = extract(await stop(), meta.size / 2);
    }
    assert.deepEqual(errors, []);
    return { loadedReplies, [countsOnly ? "calls" : "samples"]: result };
  } finally {
    await counts?.close();
    await page.close();
  }
}

async function liveScenario(browser, fixture, variant, mobile, meta) {
  const assignmentId = await fixture.startLive();
  const { page, errors, counts } = await open(browser, fixture.origin, fixture.longId, mobile, variant);
  try {
    const target = `#assignment-${assignmentId} .message-markdown`;
    await expect(page.locator("article[data-assignment]")).toHaveCount(historyTurns + 1);
    await expect(page.locator(target)).toContainText("准备更新");
    await page.locator(target).scrollIntoViewIfNeeded();
    await page.evaluate(() => window.conversationBench.settle());
    if (counts) await counts.identify();
    const loadedReplies = await page.locator("article[data-assignment] .message-markdown").count();
    const intervals = new Map();
    let sequence = 0, previousUpdate = -Infinity;
    async function action() {
      const id = "stream" + sequence;
      const marker = "STREAM_SAMPLE_" + String(sequence).padStart(3, "0");
      await page.evaluate(({ id, marker, target }) => window.conversationBench.arm({
        kind: "stream", id, selector: target, text: marker,
      }), { id, marker, target });
      const remaining = meta.streamIntervalMs - (performance.now() - previousUpdate);
      if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      const now = performance.now();
      intervals.set(id, Number.isFinite(previousUpdate) ? now - previousUpdate : null);
      previousUpdate = now;
      fixture.update(sequence++);
      await page.evaluate(() => window.conversationBench.finish());
      await expect(page.locator(target)).toContainText(marker);
    }
    for (let i = 0; i < meta.warm; i++) await action();
    let result;
    if (counts) result = await counts.sample(async () => {}, action, meta.size);
    else {
      const stop = await record(page);
      for (let i = 0; i < meta.size; i++) await action();
      result = streamSamples(await stop(), meta.size).map(sample => ({ ...sample, intervalMs: intervals.get(sample.id) }));
    }
    if (counts) assert(result.DispatchMessages > 0, "Expected live messages to render");
    assert.deepEqual(errors, []);
    return { loadedReplies, [countsOnly ? "calls" : "samples"]: result };
  } finally {
    await counts?.close();
    await page.close();
  }
}

if (process.argv.includes("--report")) {
  const path = quick || process.argv.includes("--latest") ? output : resolve(dir, "conversation-samples.json.gz");
  report(JSON.parse(gunzipSync(readFileSync(path))));
} else {
  const browser = await chromium.launch();
  try {
    const meta = metadata(browser.version());
    const builds = Object.fromEntries(variants.map(variant => [variant, fingerprint(variant)]));
    const mapBuilds = countsOnly ? Object.fromEntries(variants.map(variant => [variant, fingerprint(variant, true)])) : {};
    const scripts = scriptsFingerprint();
    const data = { ...meta, builds, ...(countsOnly ? { mapBuilds } : {}), scripts, runs: [] };
    for (let round = 0; round < meta.rounds; round++) {
      for (const mobile of [false, true]) for (const variant of round % 2 ? variants.toReversed() : variants) {
        console.log({ round, mobile, variant, countsOnly });
        await conversationFixture(assetRoot(variant), async fixture => {
          const append = (scenario, values) => data.runs.push({
            round, mobile, variant, scenario, ...values,
          });
          append("short-input", await inputScenario(browser, fixture, variant, mobile, fixture.shortId, 1, meta));
          append("long-input", await inputScenario(browser, fixture, variant, mobile, fixture.longId, historyTurns, meta));
          append("long-stream", await liveScenario(browser, fixture, variant, mobile, meta));
        });
      }
    }
    for (const variant of variants) {
      assert.equal(fingerprint(variant), builds[variant], "Benchmark build changed");
      if (countsOnly) assert.equal(fingerprint(variant, true), mapBuilds[variant], "Benchmark source map changed");
    }
    assert.equal(scriptsFingerprint(), scripts, "Benchmark scripts changed");
    if (countsOnly) {
      writeFileSync(countsFile, JSON.stringify(data, null, 2) + "\n");
      console.log(data.runs);
    } else {
      writeFileSync(output, gzipSync(JSON.stringify(data)));
      report(data);
    }
  } finally {
    await browser.close();
  }
}
