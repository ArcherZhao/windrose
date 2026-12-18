import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readManagedProcess, stopGraceMs } from "./managed-execution.ts";
import { createStopAttempt } from "./stop-attempt.ts";

test("晚发现的真实目标独立获得 TERM 退出窗口", {
  skip: Number(process.versions.node.split(".")[0]) < 26 || !["darwin", "linux"].includes(process.platform),
  timeout: 6_000,
}, async t => {
  async function child(exitOnTerm: boolean) {
    const handle = spawn(process.execPath, ["-e", `
      process.on("SIGTERM", () => { ${exitOnTerm ? "setTimeout(() => process.exit(0), 200)" : ""} });
      setTimeout(() => process.exit(0), 4000);
      process.stdout.write("ready");
    `], { stdio: ["ignore", "pipe", "ignore"] });
    const exited = once(handle, "exit");
    t.after(async () => {
      if (handle.exitCode === null && handle.signalCode === null) handle.kill("SIGKILL");
      await exited;
    });
    await once(handle.stdout, "data");
    const identity = await readManagedProcess(handle.pid!);
    assert.ok(identity);
    return { handle, identity, exited };
  }
  const first = await child(false);
  const late = await child(true);
  const attempt = createStopAttempt();
  const stale = { ...late.identity, started: "0" };
  assert.deepEqual(await attempt.advance(stale), { attempted: true });
  assert.deepEqual(await attempt.advance(stale), { attempted: false });
  const firstTerm = await attempt.advance(first.identity);
  assert.ok(firstTerm.nextAt);
  await delay(Math.max(0, firstTerm.nextAt - performance.now() - 80));
  const lateTerm = await attempt.advance(late.identity);
  assert.ok(lateTerm.nextAt);
  assert.ok(lateTerm.nextAt - firstTerm.nextAt > stopGraceMs / 2);
  await delay(Math.max(0, firstTerm.nextAt - performance.now()) + 10);
  assert.equal((await attempt.advance(first.identity)).attempted, true);
  assert.deepEqual(await first.exited, [null, "SIGKILL"]);
  assert.equal((await attempt.advance(late.identity)).attempted, false);
  assert.deepEqual(await late.exited, [0, null]);
});
