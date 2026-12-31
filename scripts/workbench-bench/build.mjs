import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { resolve } from "node:path";
import { artifactPath, benchmarkMode } from "./run-state.mjs";

const root = resolve(import.meta.dirname, "../..");
const out = resolve(import.meta.dirname, "dist");
const mode = benchmarkMode();
mkdirSync(out, { recursive: true });
function build(web, name, compiler, cwd) {
  execFileSync(process.execPath, [
    resolve(root, "node_modules/vite/bin/vite.js"), "build", web,
    "--base", "./", "--outDir", resolve(import.meta.dirname, artifactPath(name, mode)), "--emptyOutDir", "--manifest",
    ...(mode === "complete" ? ["--sourcemap", "hidden"] : []),
  ], {
    cwd, stdio: "inherit",
    env: { ...process.env, WINDROSE_REACT_COMPILER: compiler ? "1" : "0", WINDROSE_PRECOMPRESS: "0" },
  });
}

// Reconstruct A–G from a fixed tree. Broadening the compiler in the live
// workbench must not silently change the archived comparisons.
const revision = "bd15003316c78c3e879ab838121c378b734f2b83";
const archive = execFileSync("git", ["archive", revision, "web", "src"], { cwd: root, maxBuffer: 50 * 1024 * 1024 });
function extract(source) {
  execFileSync("tar", ["-xf", "-", "-C", source], { input: archive });
  symlinkSync(resolve(root, "node_modules"), resolve(source, "node_modules"), "junction");
}

const source = mkdtempSync(resolve(out, "workbench-"));
try {
  extract(source);
  function applyPatch(name) {
    execFileSync("git", ["apply", "--no-index", "--whitespace=nowarn", resolve(import.meta.dirname, name)], {
      cwd: source, env: { ...process.env, GIT_CEILING_DIRECTORIES: out },
    });
  }
  applyPatch("reuse.patch");
  if (!mode) {
    if (!process.argv.includes("--current-only")) {
      const baseline = mkdtempSync(resolve(out, "baseline-"));
      try {
        extract(baseline);
        copyFileSync(resolve(source, "web/vite.config.js"), resolve(baseline, "web/vite.config.js"));
        build("web", "before", false, baseline);
        build("web", "compiler", true, baseline);
      } finally {
        rmSync(baseline, { recursive: true, force: true });
      }
    }
    build("web", "reuse", false, source);
    build("web", "after", true, source);
  } else {
    rmSync(resolve(out, mode + "-build"), { recursive: true, force: true });
  }
  applyPatch("nomemo.patch");
  if (!mode || mode === "sidebar") build("web", "nomemo", true, source);
  if (mode) {
    applyPatch("sidebar.patch");
    if (mode !== "complete") build("web", "sidebar", true, source);
    if (mode === "optimized" || mode === "complete") {
      applyPatch("optimized.patch");
      if (mode === "complete") {
        applyPatch("wide.patch");
        build("web", "wide", true, source);
        build("web", "complete", true, root);
      } else {
        build("web", "optimized", true, source);
      }
    }
  }
} finally {
  rmSync(source, { recursive: true, force: true });
}
