import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const moduleUrl = new URL("./browser/local-queue.ts", import.meta.url).href;

for (const crash of [false, true]) {
  test(`local browser runs wait for ${crash ? "owner termination" : "normal release"}`, { timeout: 60000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "windrose-queue-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    async function start(label: string) {
      const temp = join(dir, label);
      await mkdir(temp);
      const child = spawn(process.execPath, ["--input-type=module", "-e", `
        import localQueue from ${JSON.stringify(moduleUrl)};
        const release = await localQueue();
        process.once("message", () => { release(); process.disconnect(); });
        process.send("acquired");
      `], {
        env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: temp, TEMP: temp, TMP: temp },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
      return child;
    }
    const first = await start("a");
    await once(first, "message", { signal: t.signal });
    const second = await start("b");
    const acquired = once(second, "message", { signal: t.signal });
    const [output] = await once(second.stderr, "data", { signal: t.signal });
    assert.match(output.toString(), /waiting/);
    if (crash) first.kill("SIGKILL");
    else first.send("release");
    assert.deepEqual(await acquired, ["acquired", undefined]);
    const done = once(second, "exit", { signal: t.signal });
    second.send("release");
    assert.equal((await done)[0], 0);
  });
}

test("concurrent Playwright CLIs preserve both runs' artifacts and reports", { timeout: 120000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "windrose-playwright-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const browser = join(root, "scripts/browser");
  await mkdir(browser, { recursive: true });
  await symlink(join(import.meta.dirname, "../node_modules"), join(root, "node_modules"), "junction");
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await copyFile(new URL("../playwright.config.ts", import.meta.url), join(root, "playwright.config.ts"));
  await copyFile(new URL(moduleUrl), join(browser, "local-queue.ts"));
  await writeFile(join(browser, "global-setup.ts"), "export default async function setup() {}");
  await writeFile(join(browser, "output.spec.ts"), `
    import { test, expect } from "@playwright/test";
    import { writeFile } from "node:fs/promises";
    test("output", async ({}, info) => {
      expect(info.config.workers).toBe(3);
      await writeFile(info.outputPath("marker"), process.env.RUN_LABEL);
    });
  `);
  const env = { ...process.env, HOME: root, USERPROFILE: root, PLAYWRIGHT_HTML_OPEN: "never" };
  for (const key of Object.keys(env)) {
    if (/^(CI$|WINDROSE_PLAYWRIGHT_RUN$|PLAYWRIGHT_(HTML_OUTPUT|HTML_REPORT|JSON_OUTPUT|BLOB_OUTPUT|LAST_RUN_OUTPUT))/.test(key)) delete env[key];
  }
  const run = async (label: string) => {
    const temp = join(root, label);
    await mkdir(temp);
    return promisify(execFile)(process.execPath, [
      "node_modules/@playwright/test/cli.js", "test", "--reporter=json,html,blob",
    ], { cwd: root, env: { ...env, TMPDIR: temp, TEMP: temp, TMP: temp, RUN_LABEL: label }, signal: t.signal });
  };
  const reports = await Promise.all([run("a"), run("b")]);
  for (const { stdout } of reports) assert.equal(JSON.parse(stdout).stats.expected, 1);
  const results = join(root, "var/playwright-runs");
  const markers = [];
  for (const entry of await readdir(results, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(results, entry.name);
    const [spec] = await readdir(join(dir, "artifacts"));
    markers.push(await readFile(join(dir, "artifacts", spec, "marker"), "utf8"));
    assert.ok((await readFile(join(dir, "html/index.html"))).length);
    assert.ok((await readdir(join(dir, "blob"))).some(file => file.endsWith(".zip")));
  }
  assert.deepEqual(markers.sort(), ["a", "b"]);
  assert.equal(JSON.parse(await readFile(join(results, ".last-run.json"), "utf8")).status, "passed");
});
