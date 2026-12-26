import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./scripts/browser",
  globalSetup: "./scripts/browser/global-setup.ts",
  // Every test owns its workstation, database and port, so tests in one file can also run in parallel.
  fullyParallel: true,
  workers: "70%",
});
