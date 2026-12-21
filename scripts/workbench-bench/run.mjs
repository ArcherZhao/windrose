import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { chromium } from "@playwright/test";
import { interact } from "./interactions.mjs";
import { install } from "./page.mjs";
import { outputPaths, resumeRuns, runFingerprint, runMetadata, benchmarkMode, benchmarkVariants, artifactPath, runCases } from "./run-state.mjs";

const dir = import.meta.dirname;
const quick = process.argv.includes("--quick");
const mode = benchmarkMode();
const input = process.argv.includes("--input");
assert(!input || mode, "--input requires --sidebar or --optimized or --complete");
assert(!input || !process.argv.includes("--counts"), "--counts requires the main comparison");
const group = benchmarkVariants(mode);
const paths = outputPaths(dir, quick, process.argv.includes("--latest"), mode, input);

async function load(browser, variant, mobile, count) {
  const assets = resolve(dir, artifactPath(variant, mode));
  const html = readFileSync(resolve(assets, "index.html"), "utf8")
    .replace("<html ", '<html data-windrose-portal="workspace" ');
  const page = await browser.newPage({
    locale: "zh-CN", timezoneId: "Asia/Shanghai",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: mobile ? 2 : 1, hasTouch: mobile, isMobile: mobile, serviceWorkers: "block",
  });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== "https://workbench.test") return route.abort();
    if (pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (/^\/(assets|pwa)\/[\w.-]+$/.test(pathname)) return route.fulfill({ path: resolve(assets, pathname.slice(1)) });
    return route.fulfill({ status: 404 });
  });
  await page.addInitScript(install, { count, mobile });
  await page.goto("https://workbench.test/");
  try {
    await page.waitForFunction(() => window.bench.ready());
    await page.waitForFunction(n => document.querySelectorAll(".overview-side-tasks .task-link").length === n, count);
    await page.evaluate(() => window.bench.check());
    assert.equal(await page.locator(".overview-task .task-list-row-menu").count(), count);
  } catch (e) {
    console.error(errors, (await page.locator("body").innerText()).slice(0, 450));
    throw e;
  }
  return { page, errors, entry: html.match(/assets\/index-[\w-]+\.js/)[0] };
}
async function refresh(page, { size, warm }) {
  const client = await page.context().newCDPSession(page);
  await client.send("Performance.enable");
  const read = async () => Object.fromEntries((await client.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  const samples = [];
  for (const mode of ["none", "one", "machine"]) {
    for (let i = -warm; i < size; i++) {
      await page.evaluate(mode => window.bench.prepare(mode), mode);
      const a = await read();
      await page.evaluate(() => window.bench.refresh());
      const b = await read();
      await page.evaluate(() => window.bench.check());
      if (i >= 0) samples.push({ id: mode + i, ms: (b.TaskDuration - a.TaskDuration) * 1000,
        script: (b.ScriptDuration - a.ScriptDuration) * 1000,
        layout: (b.LayoutDuration + b.RecalcStyleDuration - a.LayoutDuration - a.RecalcStyleDuration) * 1000 });
    }
  }
  await client.detach();
  return samples;
}
function percentile(values, q) {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(q * sorted.length) - 1].toFixed(2);
}

function report(runs) {
  const series = new Map();
  for (const { round, variant, mobile, count, samples } of runs) for (const sample of samples) {
    const key = [mobile ? "mobile" : "desktop", count, sample.id.replace(/\d+$/, ""), variant].join(" ");
    if (!series.has(key)) series.set(key, []);
    series.get(key).push({ ...sample, round });
  }
  for (const [key, samples] of [...series].sort()) {
    const times = samples.map(s => s.ms);
    const line = [key, samples.length, percentile(times, 0.5), percentile(times, 0.95)];
    if (process.argv.includes("--details")) {
      if (samples[0].ready === undefined) {
        line.push("scriptP50", percentile(samples.map(s => s.script), 0.5));
      } else {
        line.push("readyP95", percentile(samples.map(s => s.ready), 0.95),
          "postReadyP95", percentile(samples.map(s => s.ms - s.ready), 0.95));
        if (samples[0].closeToKey !== undefined) {
          for (const field of ["closeDispatch", "closeToKey", "closeToPresent"]) {
            line.push(field + "P50", percentile(samples.map(s => s[field]), 0.5));
          }
        }
      }
      const rounds = Map.groupBy(samples, s => s.round);
      line.push("roundP95", ...[...rounds.values()].map(group => percentile(group.map(s => s.ms), 0.95)));
    }
    console.log(...line);
  }
}
if (process.argv.includes("--report")) {
  report(JSON.parse(gunzipSync(readFileSync(paths.report))).runs);
} else if (process.argv.includes("--counts")) {
  const { counts } = await import("./counts.mjs");
  const browser = await chromium.launch();
  const results = {};
  try {
    for (const variant of group) {
      const { page, errors, entry } = await load(browser, variant, false, 100);
      results[variant] = await counts(page, resolve(dir, artifactPath(variant, mode), entry), entry, mode === "optimized" || mode === "complete");
      assert.deepEqual(errors, []);
      await page.close();
    }
    console.log(results);
    writeFileSync(paths.counts, JSON.stringify(results, null, 2) + "\n");
  } finally {
    await browser.close();
  }
} else {
  const browser = await chromium.launch();
  try {
    const metadata = runMetadata(quick, browser.version(), mode, input);
    const fingerprint = runFingerprint(dir, metadata);
    const data = { ...metadata, fingerprint, runs: [] };
    if (process.argv.includes("--resume")) data.runs = resumeRuns(paths.checkpoint, metadata, fingerprint);
    const checkFingerprint = () => assert.equal(runFingerprint(dir, metadata), fingerprint,
      "Benchmark fingerprint changed during measurement. Start a fresh run.");
    for (const { round, count, mobile, variant } of runCases(metadata)) {
      if (data.runs.some(r => r.round === round && r.count === count && r.mobile === mobile && r.variant === variant)) continue;
      console.log({ round, count, mobile, variant });
      const { page, errors, entry } = await load(browser, variant, mobile, count);
      const samples = await refresh(page, metadata);
      if (count === 100) samples.push(...await interact(page, mobile, { ...metadata, round }));
      assert.deepEqual(errors, []);
      data.runs.push({ round, count, mobile, variant, entry, samples });
      await page.close();
      checkFingerprint();
      writeFileSync(paths.checkpoint, JSON.stringify(data));
    }
    checkFingerprint();
    writeFileSync(paths.samples, gzipSync(JSON.stringify(data)));
    report(data.runs);
  } finally {
    await browser.close();
  }
}
