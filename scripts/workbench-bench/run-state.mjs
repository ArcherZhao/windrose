import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, release } from "node:os";
import { resolve } from "node:path";

export const variants = ["before", "compiler", "reuse", "after", "nomemo"];
export const sidebarVariants = ["nomemo", "sidebar"];
export const optimizedVariants = ["sidebar", "optimized"];
export const completeVariants = ["wide", "complete"];

export function benchmarkMode(args = process.argv) {
  const modes = ["sidebar", "optimized", "complete"].filter(mode => args.includes("--" + mode));
  assert(modes.length <= 1, "Choose either --sidebar or --optimized or --complete");
  return modes[0];
}

export function benchmarkVariants(mode) {
  if (mode === "complete") return completeVariants;
  return mode === "sidebar" ? sidebarVariants : mode === "optimized" ? optimizedVariants : variants;
}

// Each comparison owns its build files, even when two comparisons include the same variant.
export function artifactPath(variant, mode) {
  return mode ? `dist/${mode}-build/${variant}` : "dist/" + variant;
}

export function outputPaths(dir, quick, latest = false, mode, input = false) {
  const dist = resolve(dir, "dist");
  const prefix = mode ? mode + "-" : "";
  const name = prefix + (input ? (quick ? "input-quick" : "input") : (quick ? "quick" : "samples"));
  const samples = resolve(dist, name + ".json.gz");
  return {
    samples,
    counts: resolve(dist, prefix + "counts.json"),
    checkpoint: resolve(dist, prefix + (input ? "input-" : "") + (quick ? "quick-progress.json" : "progress.json")),
    report: quick || latest ? samples : resolve(dir, name + ".json.gz"),
  };
}

export function runMetadata(quick, chromium, mode, input = false) {
  // Changes in the renderer, sampling parameters or machine invalidate partial results.
  const require = createRequire(import.meta.url);
  const processors = cpus();
  return {
    ...(mode ? { mode } : {}),
    ...(input ? { input: true } : {}),
    rounds: quick ? 1 : input ? 6 : mode ? 4 : 5,
    size: quick ? 2 : 16,
    warm: quick ? 1 : 4,
    node: process.version,
    chromium,
    playwright: require("@playwright/test/package.json").version,
    host: {
      platform: process.platform,
      arch: process.arch,
      release: release(),
      cpu: processors[0]?.model,
      cores: processors.length,
    },
  };
}

export function runCases({ mode, input, rounds }) {
  const group = benchmarkVariants(mode);
  const dimensions = input ? [[100, false]] : [[100, false], [100, true], [300, false]];
  const cases = [];
  for (let round = 0; round < rounds; round++) {
    for (const [count, mobile] of dimensions) {
      for (let i = 0; i < group.length; i++) {
        const variant = group[(round + i + Number(Boolean(input))) % group.length];
        cases.push({ round, count, mobile, variant });
      }
    }
  }
  return cases;
}

function fileDigest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function runFingerprint(dir, metadata) {
  const files = [];
  function addTree(path) {
    const entries = readdirSync(resolve(dir, path), { withFileTypes: true });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const entry of entries) {
      const relative = path + "/" + entry.name;
      if (entry.isDirectory()) addTree(relative);
      else if (entry.isFile()) files.push([relative, fileDigest(resolve(dir, relative))]);
      else throw Error("Unexpected benchmark artifact: " + relative);
    }
  }
  for (const variant of benchmarkVariants(metadata.mode)) addTree(artifactPath(variant, metadata.mode));
  for (const path of ["build.mjs", "reuse.patch", "nomemo.patch", "sidebar.patch", "run.mjs", "run-state.mjs", "page.mjs", "interactions.mjs", "counts.mjs", "../solid-bench/trace.mjs"]) {
    files.push([path, fileDigest(resolve(dir, path))]);
  }
  // G's patch is optional while running the older comparisons from F.
  const optimizedPatch = resolve(dir, "optimized.patch");
  if (metadata.mode === "complete") files.push(["wide.patch", fileDigest(resolve(dir, "wide.patch"))]);
  if (["optimized", "complete"].includes(metadata.mode) || existsSync(optimizedPatch)) files.push(["optimized.patch", fileDigest(optimizedPatch)]);
  return createHash("sha256").update(JSON.stringify({ metadata, files })).digest("hex");
}

export function resumeRuns(checkpoint, metadata, fingerprint) {
  const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
  assert.equal(saved.fingerprint, fingerprint,
    "Cannot resume: benchmark fingerprint changed or missing. Start a fresh run without --resume.");
  for (const key of Object.keys(metadata)) assert.deepEqual(saved[key], metadata[key], key);
  return saved.runs;
}
