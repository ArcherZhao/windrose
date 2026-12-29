import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { defineConfig } from "@playwright/test";

// Playwright clears outputDir before globalSetup can acquire the queue lock.
// Workers reload this config, so inherit the runner's directory via the environment.
const local = !process.env.CI;
const root = join(import.meta.dirname, "var", "playwright-runs");
const inherited = process.env.WINDROSE_PLAYWRIGHT_RUN;
const run = local ? (inherited && /^\d+-[a-f0-9-]{36}$/.test(inherited) ? inherited : `${Date.now()}-${randomUUID()}`) : undefined;
if (run) {
  process.env.WINDROSE_PLAYWRIGHT_RUN = run;
  const directory = join(root, run);
  if (!process.env.PLAYWRIGHT_HTML_REPORT) process.env.PLAYWRIGHT_HTML_OUTPUT_DIR ??= join(directory, "html");
  process.env.PLAYWRIGHT_BLOB_OUTPUT_DIR ??= join(directory, "blob");
  // Keep --last-failed pointing at the most recently completed local run.
  process.env.PLAYWRIGHT_LAST_RUN_OUTPUT_FILE ??= join(root, ".last-run.json");
}

export default defineConfig({
  testDir: "./scripts/browser",
  ...(run ? { outputDir: join(root, run, "artifacts") } : {}),
  globalSetup: [
    ...(local ? ["./scripts/browser/local-queue.ts"] : []),
    "./scripts/browser/global-setup.ts",
  ],
  // Every test owns its workstation, database and port, so tests in one file can also run in parallel.
  fullyParallel: true,
  workers: local ? 3 : "70%",
});
