import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createSmokeWorkstation } from "./smoke-session-helpers.ts";

test("隔离工作机可重开、正确处理 HTTP 状态并在正常收尾后删除临时项目", async () => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-smoke-helpers-test-"));
  const smoke = createSmokeWorkstation(directory, {
    id: "fixture", name: "Fixture", command: process.execPath, args: [],
  }, 1, { projectName: "临时测试", httpTimeoutMs: 30_000, bindWorkstation: true });
  const observations: Record<string, unknown> = {};
  try {
    await smoke.start();
    const bootstrap = await smoke.http<{ workstationUuid: string; projects: { id: string }[] }>("/api/bootstrap");
    assert.ok(bootstrap.workstationUuid);
    assert.deepEqual(bootstrap.projects.map(project => project.id), ["smoke"]);
    const unknownReader = { readerId: "nonexistent" };
    assert.equal(await smoke.http("/api/sessions/read/close", unknownReader, 204), undefined);
    await assert.rejects(smoke.http("/api/commands/nonexistent"), { status: 404 });
    await smoke.close();
    await smoke.start();
    const restarted = await smoke.http<{ workstationUuid: string }>("/api/bootstrap");
    assert.equal(restarted.workstationUuid, bootstrap.workstationUuid);
    await smoke.close();
    await smoke.cleanup(observations);
    assert.deepEqual(observations, {});
    await assert.rejects(stat(directory), { code: "ENOENT" });
  } finally {
    // No tool session is launched by the fixture.
    await smoke.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("执行退出状态未确认时保留临时项目", async () => {
  const directory = await mkdtemp(join(tmpdir(), "windrose-smoke-helpers-test-"));
  const smoke = createSmokeWorkstation(directory, {
    id: "fixture", name: "Fixture", command: process.execPath, args: [],
  }, "auto", { projectName: "临时测试", httpTimeoutMs: 30_000 });
  try {
    const observations: Record<string, unknown> = {};
    smoke.markUncertainExit();
    await smoke.close();
    await smoke.cleanup(observations);
    assert.equal(observations.retainedDirectory, directory);
    assert.equal((await stat(directory)).isDirectory(), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
