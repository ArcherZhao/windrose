import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { gzipSync, gunzipSync } from "node:zlib";
import { runMetadata, benchmarkMode, variants, sidebarVariants, optimizedVariants, artifactPath, runCases } from "./run-state.mjs";

const expectedVariants = ["before", "compiler", "reuse", "after", "nomemo"];
const expectedSidebarVariants = ["nomemo", "sidebar"];
const expectedOptimizedVariants = ["sidebar", "optimized"];

test("five ablation groups use equally sized rounds and isolate quick runs", () => {
  assert.deepEqual(variants, expectedVariants);
  const { rounds, size, warm } = runMetadata(false, "161.0");
  assert.deepEqual({ rounds, size, warm }, { rounds: 5, size: 16, warm: 4 });
  const quick = runMetadata(true, "161.0");
  assert.deepEqual({ rounds: quick.rounds, size: quick.size, warm: quick.warm }, { rounds: 1, size: 2, warm: 1 });
});

test("sidebar pair uses four balanced rounds and its own mode", () => {
  assert.deepEqual(sidebarVariants, expectedSidebarVariants);
  const { rounds, size, warm, mode } = runMetadata(false, "161.0", "sidebar");
  assert.deepEqual({ rounds, size, warm, mode }, { rounds: 4, size: 16, warm: 4, mode: "sidebar" });
  const quick = runMetadata(true, "161.0", "sidebar");
  assert.deepEqual({ rounds: quick.rounds, size: quick.size, warm: quick.warm, mode: quick.mode },
    { rounds: 1, size: 2, warm: 1, mode: "sidebar" });
});

test("complete compiler comparison balances both builds for every viewport and isolates artifacts", () => {
  const mode = benchmarkMode(["--complete"]);
  assert.throws(() => benchmarkMode(["--complete", "--optimized"]));
  const cases = runCases(runMetadata(false, "161.0", mode));
  assert.equal(cases.length, 24);
  for (const [n, narrow] of [[100, false], [100, true], [300, false]]) {
    assert.deepEqual(cases.filter(item => item.count === n && item.mobile === narrow).map(item => item.variant),
      ["wide", "complete", "complete", "wide", "wide", "complete", "complete", "wide"]);
  }
  assert.equal(artifactPath("wide", mode), "dist/complete-build/wide");
});

test("build reconstructs all source variants without changing the working directory", t => {
  const root = mkdtempSync(join(tmpdir(), "windrose-workbench-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  const dir = join(root, "scripts/workbench-bench");
  for (const subdir of ["scripts/workbench-bench", "web", "src", "node_modules/vite/bin"]) mkdirSync(join(root, subdir), { recursive: true });
  for (const name of ["build.mjs", "run-state.mjs"]) cpSync(join(import.meta.dirname, name), join(dir, name));
  writeFileSync(join(root, "web/vite.config.js"), "base\n");
  writeFileSync(join(root, "src/index.js"), "");
  execFileSync("git", ["add", "web", "src"], { cwd: root });
  const tree = execFileSync("git", ["write-tree"], { cwd: root, encoding: "utf8" }).trim();
  const script = join(dir, "build.mjs");
  writeFileSync(script, readFileSync(script, "utf8").replace(/const revision = "[a-f0-9]+";/, `const revision = "${tree}";`));
  writeFileSync(join(dir, "reuse.patch"), [
    "diff --git a/web/vite.config.js b/web/vite.config.js",
    "--- a/web/vite.config.js", "+++ b/web/vite.config.js",
    "@@ -1 +1 @@", "-base", "+memo", "",
  ].join("\n"));
  writeFileSync(join(dir, "nomemo.patch"), [
    "diff --git a/web/vite.config.js b/web/vite.config.js",
    "--- a/web/vite.config.js", "+++ b/web/vite.config.js",
    "@@ -1 +1 @@", "-memo", "+compiler",
    "diff --git a/web/sidebar.jsx b/web/sidebar.jsx",
    "new file mode 100644",
    "--- /dev/null", "+++ b/web/sidebar.jsx",
    "@@ -0,0 +1 @@", "+sidebar", "",
  ].join("\n"));
  writeFileSync(join(dir, "sidebar.patch"), [
    "diff --git a/web/sidebar.jsx b/web/sidebar.jsx",
    "--- a/web/sidebar.jsx", "+++ b/web/sidebar.jsx",
    "@@ -1 +1 @@", "-sidebar", "+reused sidebar", "",
  ].join("\n"));
  // Record the actual reconstructed files and compiler flag in each build.
  writeFileSync(join(root, "node_modules/vite/bin/vite.js"), `
    const { readFileSync, existsSync, mkdirSync, writeFileSync } = require("node:fs");
    const { resolve } = require("node:path");
    const out = process.argv[process.argv.indexOf("--outDir") + 1];
    mkdirSync(out, { recursive: true });
    writeFileSync(resolve(out, "build.json"), JSON.stringify({
      config: readFileSync("web/vite.config.js", "utf8").trim(),
      sidebar: existsSync("web/sidebar.jsx") ? readFileSync("web/sidebar.jsx", "utf8").trim() : null,
      compiler: process.env.WINDROSE_REACT_COMPILER,
    }));
  `);

  const config = join(root, "web/vite.config.js");
  const sidebar = join(root, "web/sidebar.jsx");
  writeFileSync(join(dir, "optimized.patch"), [
    "diff --git a/web/sidebar.jsx b/web/sidebar.jsx",
    "--- a/web/sidebar.jsx", "+++ b/web/sidebar.jsx",
    "@@ -1 +1 @@", "-reused sidebar", "+optimized sidebar", "",
  ].join("\n"));
  writeFileSync(join(dir, "wide.patch"), [
    "diff --git a/web/sidebar.jsx b/web/sidebar.jsx",
    "--- a/web/sidebar.jsx", "+++ b/web/sidebar.jsx",
    "@@ -1 +1 @@", "-optimized sidebar", "+wide sidebar", "",
  ].join("\n"));
  writeFileSync(config, "full compiler\n");
  writeFileSync(sidebar, "new workbench\n");
  const artifact = (name, mode) => JSON.parse(readFileSync(join(dir, artifactPath(name, mode), "build.json")));
  execFileSync(process.execPath, [script]);
  for (const [name, config, sidebar, compiler] of [
    ["before", "memo", null, "0"], ["compiler", "memo", null, "1"],
    ["reuse", "memo", null, "0"], ["after", "memo", null, "1"], ["nomemo", "compiler", "sidebar", "1"],
  ]) {
    assert.deepEqual(artifact(name), { config, sidebar, compiler });
  }
  execFileSync(process.execPath, [script, "--sidebar"]);
  execFileSync(process.execPath, [script, "--optimized"]);
  assert.deepEqual(artifact("nomemo", "sidebar"), artifact("nomemo"));
  assert.deepEqual(artifact("sidebar", "sidebar"), { config: "compiler", sidebar: "reused sidebar", compiler: "1" });
  assert.deepEqual(artifact("sidebar", "optimized"), artifact("sidebar", "sidebar"));
  assert.deepEqual(artifact("optimized", "optimized"), { config: "compiler", sidebar: "optimized sidebar", compiler: "1" });
  execFileSync(process.execPath, [script, "--complete"]);
  assert.deepEqual(artifact("wide", "complete"), { config: "compiler", sidebar: "wide sidebar", compiler: "1" });
  assert.deepEqual(artifact("complete", "complete"), { config: "full compiler", sidebar: "new workbench", compiler: "1" });
  assert.equal(readFileSync(config, "utf8"), "full compiler\n");
  assert.equal(readFileSync(sidebar, "utf8"), "new workbench\n");
  writeFileSync(join(dir, "reuse.patch"), "invalid patch");
  assert.throws(() => execFileSync(process.execPath, [script, "--current-only"], { stdio: "pipe" }), /git apply/);
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "windrose-workbench-bench-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "workbench-bench");
  mkdirSync(dir);
  // These tests finish an already populated checkpoint without taking browser samples.
  const fakePlaywright = join(root, "node_modules/@playwright/test");
  mkdirSync(fakePlaywright, { recursive: true });
  writeFileSync(join(fakePlaywright, "package.json"), JSON.stringify({
    name: "@playwright/test", version: "1.66.1", type: "module", main: "index.js",
  }));
  writeFileSync(join(fakePlaywright, "index.js"), 'export const chromium = { launch: async () => ({ version: () => "161.0", close: async () => {} }) };');
  mkdirSync(join(root, "solid-bench"));
  cpSync(resolve(import.meta.dirname, "../solid-bench/trace.mjs"), join(root, "solid-bench/trace.mjs"));
  for (const name of ["build.mjs", "run.mjs", "run-state.mjs", "page.mjs", "counts.mjs", "interactions.mjs"]) cpSync(join(import.meta.dirname, name), join(dir, name));
  writeFileSync(join(dir, "reuse.patch"), "test reuse patch");
  writeFileSync(join(dir, "nomemo.patch"), "test source patch");
  writeFileSync(join(dir, "sidebar.patch"), "test sidebar patch");
  writeFileSync(join(dir, "optimized.patch"), "test optimized patch");
  for (const [mode, group] of [[undefined, expectedVariants], ["sidebar", expectedSidebarVariants], ["optimized", expectedOptimizedVariants]]) for (const variant of group) {
    const variantDir = join(dir, artifactPath(variant, mode));
    mkdirSync(join(variantDir, "assets"), { recursive: true });
    writeFileSync(join(variantDir, "index.html"), variant);
    writeFileSync(join(variantDir, "assets/style.css"), "body {}");
  }
  return dir;
}

const reportData = ms => ({ runs: [{ variant: "before", count: 100, mobile: false, samples: [{ id: "one0", ms }] }] });
function command(dir, ...args) {
  return execFileSync(process.execPath, [join(dir, "run.mjs"), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

test("report defaults to archived samples and can select separate local results", t => {
  const dir = fixture(t);
  writeFileSync(join(dir, "samples.json.gz"), gzipSync(JSON.stringify(reportData(10))));
  writeFileSync(join(dir, "dist/samples.json.gz"), gzipSync(JSON.stringify(reportData(20))));
  writeFileSync(join(dir, "dist/quick.json.gz"), gzipSync(JSON.stringify(reportData(30))));
  assert.match(command(dir, "--report"), /before 1 10\.00 10\.00/);
  assert.match(command(dir, "--report", "--latest"), /before 1 20\.00 20\.00/);
  assert.match(command(dir, "--report", "--quick"), /before 1 30\.00 30\.00/);
});

test("sidebar report reads only its archived, latest and quick results", t => {
  const dir = fixture(t);
  for (const [path, ms] of [
    ["samples.json.gz", 10], ["dist/samples.json.gz", 20], ["dist/quick.json.gz", 30],
    ["sidebar-samples.json.gz", 40], ["dist/sidebar-samples.json.gz", 50], ["dist/sidebar-quick.json.gz", 60],
  ]) writeFileSync(join(dir, path), gzipSync(JSON.stringify(reportData(ms))));
  assert.match(command(dir, "--sidebar", "--report"), /before 1 40\.00 40\.00/);
  assert.match(command(dir, "--sidebar", "--report", "--latest"), /before 1 50\.00 50\.00/);
  assert.match(command(dir, "--sidebar", "--report", "--quick"), /before 1 60\.00 60\.00/);
  assert.match(command(dir, "--report"), /before 1 10\.00 10\.00/);
  assert.match(command(dir, "--report", "--latest"), /before 1 20\.00 20\.00/);
  assert.match(command(dir, "--report", "--quick"), /before 1 30\.00 30\.00/);
});

test("detailed report uses paired sample intervals and keeps rounds separate", t => {
  const dir = fixture(t);
  const runs = [[6, 1, 12], [9, 8, 4]].map(([ms, ready, closeToKey], round) => ({
    round, variant: "compiler", count: 100, mobile: true, samples: [
      { id: "one0", ms: 15, script: 7 },
      { id: "inputChain0", ms, ready, closeDispatch: 1, closeToKey, closeToPresent: closeToKey + ms },
    ],
  }));
  writeFileSync(join(dir, "samples.json.gz"), gzipSync(JSON.stringify({ runs })));
  const rows = command(dir, "--report", "--details").trim().split("\n");
  assert.deepEqual(rows, [
    "mobile 100 inputChain compiler 2 6.00 9.00 readyP95 8.00 postReadyP95 5.00 closeDispatchP50 1.00 closeToKeyP50 4.00 closeToPresentP50 13.00 roundP95 6.00 9.00",
    "mobile 100 one compiler 2 15.00 15.00 scriptP50 7.00 roundP95 15.00 15.00",
  ]);
});

function allRuns(rounds, group = expectedVariants) {
  return Array.from({ length: rounds }, (_, round) => [[100, false], [100, true], [300, false]].flatMap(([count, mobile]) =>
    group.map(variant => ({ ...reportData(5).runs[0], round, count, mobile, variant })))).flat();
}

async function state(dir) {
  return import(pathToFileURL(join(dir, "run-state.mjs")).href);
}

async function checkpoint(dir, quick, mode, input = false) {
  const { outputPaths, runMetadata, runFingerprint } = await state(dir);
  const metadata = runMetadata(quick, "161.0", mode, input);
  const result = { ...metadata, fingerprint: runFingerprint(dir, metadata), runs: runCases(metadata).map(browserCase => ({ ...reportData(5).runs[0], ...browserCase })) };
  writeFileSync(outputPaths(dir, quick, false, mode, input).checkpoint, JSON.stringify(result));
  return result;
}

test("resume rejects old checkpoints without artifact and measurement fingerprints", async t => {
  const dir = fixture(t);
  const archive = gzipSync(JSON.stringify(reportData(10)));
  writeFileSync(join(dir, "samples.json.gz"), archive);
  writeFileSync(join(dir, "dist/progress.json"), JSON.stringify({
    rounds: 3, size: 20, warm: 4, node: process.version, chromium: "161.0", runs: allRuns(3),
  }));
  assert.throws(() => command(dir, "--resume"), /fingerprint/i);
  assert.deepEqual(readFileSync(join(dir, "samples.json.gz")), archive);
});

test("completed checkpoints write only local results and isolate quick runs", async t => {
  const dir = fixture(t);
  const archive = gzipSync(JSON.stringify(reportData(10)));
  const archivedCounts = JSON.stringify({ archived: true });
  writeFileSync(join(dir, "samples.json.gz"), archive);
  writeFileSync(join(dir, "counts.json"), archivedCounts);
  const full = await checkpoint(dir, false);
  const quick = await checkpoint(dir, true);
  command(dir, "--resume");
  const fullFile = join(dir, "dist/samples.json.gz");
  const fullBytes = readFileSync(fullFile);
  assert.deepEqual(JSON.parse(gunzipSync(fullBytes)), full);
  command(dir, "--quick", "--resume");
  assert.deepEqual(JSON.parse(gunzipSync(readFileSync(join(dir, "dist/quick.json.gz")))), quick);
  assert.deepEqual(readFileSync(fullFile), fullBytes);
  assert.deepEqual(readFileSync(join(dir, "samples.json.gz")), archive);
  assert.equal(readFileSync(join(dir, "counts.json"), "utf8"), archivedCounts);
});

test("resume rejects changes in every build and the measurement scripts by content", async t => {
  const dir = fixture(t);
  const complete = await checkpoint(dir, false);
  const { outputPaths, runFingerprint, runMetadata } = await state(dir);
  const metadata = runMetadata(false, "161.0");
  const paths = outputPaths(dir, false);
  const originals = readFileSync(paths.checkpoint);

  for (const file of [
    "dist/before/assets/style.css",
    "dist/compiler/index.html",
    "dist/reuse/index.html",
    "dist/after/assets/style.css",
    "dist/nomemo/assets/style.css",
    "build.mjs",
    "reuse.patch",
    "nomemo.patch",
    "sidebar.patch",
    "optimized.patch",
    "page.mjs",
    "interactions.mjs",
    "run.mjs",
    "counts.mjs",
    "run-state.mjs",
    "../solid-bench/trace.mjs",
  ]) {
    const path = resolve(dir, file);
    const bytes = readFileSync(path);
    try {
      // Append a newline so the measurement scripts still parse.
      writeFileSync(path, Buffer.concat([bytes, Buffer.from("\n")]));
      assert.notEqual(runFingerprint(dir, metadata), complete.fingerprint, file);
      assert.throws(() => command(dir, "--resume"), /fingerprint/i, file);
      assert.deepEqual(readFileSync(paths.checkpoint), originals, file);
    } finally {
      writeFileSync(path, bytes);
    }
  }
  const newAsset = join(dir, "dist/reuse/assets/new.css");
  writeFileSync(newAsset, "body {}");
  assert.throws(() => command(dir, "--resume"), /fingerprint/i);
  rmSync(newAsset);
  // A timestamp change alone does not invalidate an identical artifact.
  utimesSync(join(dir, "dist/reuse/index.html"), 100, 100);
  assert.equal(runFingerprint(dir, metadata), complete.fingerprint);
  command(dir, "--resume");
});

test("sidebar checkpoints and fingerprints are isolated from five-group results", async t => {
  const dir = fixture(t);
  const archive = gzipSync(JSON.stringify(reportData(10)));
  for (const file of ["samples.json.gz", "sidebar-samples.json.gz"]) writeFileSync(join(dir, file), archive);
  const full = await checkpoint(dir, false);
  const quick = await checkpoint(dir, true);
  const sidebar = await checkpoint(dir, false, "sidebar");
  const sidebarQuick = await checkpoint(dir, true, "sidebar");
  command(dir, "--resume");
  command(dir, "--resume", "--quick");
  command(dir, "--sidebar", "--resume");
  command(dir, "--sidebar", "--resume", "--quick");
  for (const [file, expected] of [
    ["samples.json.gz", full], ["quick.json.gz", quick],
    ["sidebar-samples.json.gz", sidebar], ["sidebar-quick.json.gz", sidebarQuick],
  ]) assert.deepEqual(JSON.parse(gunzipSync(readFileSync(join(dir, "dist", file)))), expected);
  const { outputPaths, runMetadata, runFingerprint } = await state(dir);
  const metadata = runMetadata(false, "161.0", "sidebar");
  writeFileSync(join(dir, "dist/before/index.html"), "unrelated");
  assert.equal(runFingerprint(dir, metadata), sidebar.fingerprint);
  command(dir, "--sidebar", "--resume");
  for (const file of ["dist/sidebar-build/nomemo/index.html", "dist/sidebar-build/sidebar/assets/style.css", "sidebar.patch"]) {
    const path = join(dir, file);
    const bytes = readFileSync(path);
    writeFileSync(path, Buffer.concat([bytes, Buffer.from("\n")]));
    assert.throws(() => command(dir, "--sidebar", "--resume"), /fingerprint/i, file);
    writeFileSync(path, bytes);
  }
  const sidebarCheckpoint = outputPaths(dir, false, false, "sidebar").checkpoint;
  writeFileSync(sidebarCheckpoint, JSON.stringify(full));
  assert.throws(() => command(dir, "--sidebar", "--resume"), /fingerprint/i);
  for (const file of ["samples.json.gz", "sidebar-samples.json.gz"]) assert.deepEqual(readFileSync(join(dir, file)), archive);
});

test("resume fingerprint binds runtime and sampling parameters", async t => {
  const dir = fixture(t);
  const { resumeRuns, outputPaths, runFingerprint, runMetadata } = await state(dir);
  const full = await checkpoint(dir, false);
  const metadata = runMetadata(false, "161.0");
  const path = outputPaths(dir, false).checkpoint;
  for (const change of [{ node: "other" }, { chromium: "other" }, { playwright: "other" }, { warm: 20 },
    { rounds: 3 }, { size: 20 }, { host: { ...metadata.host, arch: "other" } }]) {
    const different = { ...metadata, ...change };
    const fingerprint = runFingerprint(dir, different);
    assert.notEqual(fingerprint, full.fingerprint);
    assert.throws(() => resumeRuns(path, different, fingerprint), /fingerprint/i);
  }
  assert.deepEqual(resumeRuns(path, metadata, runFingerprint(dir, metadata)), full.runs);
});


test("counts writes measurement results without replacing archived counts", t => {
  const dir = fixture(t);
  const archive = JSON.stringify({ archived: true });
  writeFileSync(join(dir, "counts.json"), archive);
  writeFileSync(join(dir, "sidebar-counts.json"), archive);
  writeFileSync(join(dir, "optimized-counts.json"), archive);
  for (const [mode, group] of [[undefined, expectedVariants], ["sidebar", expectedSidebarVariants], ["optimized", expectedOptimizedVariants]]) for (const variant of group) {
    writeFileSync(join(dir, artifactPath(variant, mode), "index.html"),
      '<html lang="zh"><script src="assets/index-' + variant + '.js"></script></html>');
  }
  // Exercise the real CLI and persistence with a small stand-in for the browser measurement.
  writeFileSync(resolve(dir, "../node_modules/@playwright/test/index.js"), `
    const page = { setDefaultTimeout() {}, on() {}, route() {}, addInitScript() {}, goto() {},
      waitForFunction() {}, evaluate() {}, locator: () => ({ count: () => 100 }), close() {} };
    export const chromium = { launch: async () => ({ newPage: async () => page, close() {} }) };
  `);
  writeFileSync(join(dir, "counts.mjs"), `
    export function counts(page, artifact, entry) {
      if (!artifact.endsWith("/" + entry)) throw Error("Unexpected entry");
      const variant = artifact.split("/").at(-3);
      if (entry !== "assets/index-" + variant + ".js") throw Error("Unexpected variant");
      const mode = ["sidebar", "optimized"].find(name => process.argv.includes("--" + name));
      const expectedParent = mode ? mode + "-build" : "dist";
      if (artifact.split("/").at(-4) !== expectedParent) throw Error("Unexpected build group");
      return { one: { TaskCard: 1, TaskListRow: 2 } };
    }
  `);
  command(dir, "--counts");
  const result = { one: { TaskCard: 1, TaskListRow: 2 } };
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "dist/counts.json"), "utf8")), {
    before: result, compiler: result, reuse: result, after: result, nomemo: result,
  });
  const oldCounts = readFileSync(join(dir, "dist/counts.json"));
  command(dir, "--sidebar", "--counts");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "dist/sidebar-counts.json"), "utf8")), {
    nomemo: result, sidebar: result,
  });
  const sidebarCounts = readFileSync(join(dir, "dist/sidebar-counts.json"));
  command(dir, "--optimized", "--counts");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "dist/optimized-counts.json"), "utf8")), {
    sidebar: result, optimized: result,
  });
  assert.deepEqual(readFileSync(join(dir, "dist/counts.json")), oldCounts);
  assert.deepEqual(readFileSync(join(dir, "dist/sidebar-counts.json")), sidebarCounts);
  assert.equal(readFileSync(join(dir, "optimized-counts.json"), "utf8"), archive);
  assert.equal(readFileSync(join(dir, "counts.json"), "utf8"), archive);
  assert.equal(readFileSync(join(dir, "sidebar-counts.json"), "utf8"), archive);
});

test("optimized and supplement runs preserve separate artifacts and reverse the first round in supplements", async t => {
  assert.deepEqual(optimizedVariants, expectedOptimizedVariants);
  const dir = fixture(t);
  for (const mode of ["sidebar", "optimized"]) {
    const full = await checkpoint(dir, false, mode);
    const input = await checkpoint(dir, false, mode, true);
    const quick = await checkpoint(dir, true, mode, true);
    assert.equal(full.rounds, 4);
    assert.equal(full.runs.length, 24);
    assert.equal(input.rounds, 6);
    assert(input.runs.every(r => r.count === 100 && !r.mobile));
    assert.deepEqual(input.runs.map(r => r.variant), Array.from({ length: 6 }, (_, r) =>
      r % 2 ? [full.runs[0].variant, full.runs[1].variant] : [full.runs[1].variant, full.runs[0].variant]).flat());
    assert.equal(quick.runs.length, 2);
    const archive = gzipSync(JSON.stringify(reportData(30)));
    writeFileSync(join(dir, mode + "-input.json.gz"), archive);
    assert.match(command(dir, "--" + mode, "--input", "--report"), /before 1 30\.00 30\.00/);
    command(dir, "--" + mode, "--resume");
    command(dir, "--" + mode, "--input", "--resume");
    command(dir, "--" + mode, "--input", "--quick", "--resume");
    for (const [name, expected] of [["samples", full], ["input", input], ["input-quick", quick]]) {
      assert.deepEqual(JSON.parse(gunzipSync(readFileSync(join(dir, "dist", mode + "-" + name + ".json.gz")))), expected);
    }
    assert.throws(() => command(dir, "--" + mode, "--input", "--counts"), /counts/i);
    assert.deepEqual(readFileSync(join(dir, mode + "-input.json.gz")), archive);
  }
  const { runFingerprint, runMetadata } = await state(dir);
  const meta = runMetadata(false, "161.0", "optimized");
  const fingerprint = runFingerprint(dir, meta);
  for (const path of ["dist/nomemo/index.html", "dist/sidebar-build/sidebar/index.html"]) {
    writeFileSync(join(dir, path), "new artifact in another group");
    assert.equal(runFingerprint(dir, meta), fingerprint);
  }
  writeFileSync(join(dir, "dist/optimized-build/sidebar/index.html"), "changed baseline");
  assert.notEqual(runFingerprint(dir, meta), fingerprint);
  assert.throws(() => command(dir, "--optimized", "--resume"), /fingerprint/i);
  assert.throws(() => command(dir, "--input", "--report"), /--input/);
  assert.throws(() => command(dir, "--sidebar", "--optimized", "--report"), /--sidebar.*--optimized/);
});
