import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../server/main.ts";
import { requestDigest } from "./write-intent.ts";

test("过期差异可从真实原机结清，终止封存迟到请求", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-write-verify-"));
  const databasePath = join(directory, "tasks.sqlite");
  const root = join(directory, "memory");
  const app = createApp({ port: 0, timeoutMs: 2_000, databasePath, memory: { root },
    projects: [{ id: "sample", name: "Sample", cwd: directory }],
    tools: [{ id: "codex", name: "Fixture", command: process.execPath, args: [] }],
  }, { execute: async (_tool, options) => {
    options.onReady?.();
    return { text: "交付正文", diffCandidates: {
      candidates: [{ id: "candidate", path: "sample.txt", text: "短期差异正文" }], truncated: false,
    } };
  } });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const bootstrap = await (await fetch(origin + "/api/bootstrap")).json();
    const headers = { "X-Windrose-Expected-Workstation": bootstrap.workstationUuid };
    const post = (path: string, key: string, input: object, extra = headers) => fetch(origin + path, {
      method: "POST", headers: { ...extra, "Idempotency-Key": key, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const task = await post("/api/tasks", randomUUID(), {
      projectId: "sample", toolId: "codex", instruction: "生成短期差异", collectDiffs: true,
    });
    assert.equal(task.status, 201);
    const { taskId } = await task.json();
    let resultId: string | undefined;
    for (let tries = 0; tries < 80 && !resultId; tries++) {
      const detail = await (await fetch(origin + `/api/tasks/${taskId}`)).json();
      resultId = detail.assignments[0].result?.resultId;
      if (!resultId) await delay(15);
    }
    assert.ok(resultId);
    const sourcePath = `/api/tasks/${taskId}/results/${resultId}/material-candidates`;
    assert.equal((await (await fetch(origin + sourcePath)).json()).candidates.length, 1);
    const db = new DatabaseSync(databasePath);
    try { db.prepare("UPDATE result_handoff_candidates SET expires_at = 0 WHERE result_id = ?").run(resultId); }
    finally { db.close(); }
    assert.deepEqual((await (await fetch(origin + sourcePath)).json()).candidates, []);

    const clipPath = "/api/memory/evidence/clip";
    const clip = { taskId, resultId, candidateId: "candidate" };
    const key = "script-2026-01";
    const receiptPath = "/api/memory/write-receipts";
    const digest = requestDigest(clipPath, clip);
    const url = `${origin}${receiptPath}?${new URLSearchParams({ requestId: key, digest })}`;
    assert.equal((await fetch(url)).status, 400);
    const wrong = await fetch(url, { headers: { "X-Windrose-Expected-Workstation": randomUUID() } });
    assert.equal(wrong.status, 409);
    assert.equal((await wrong.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    assert.deepEqual(await (await fetch(url, { headers })).json(), { state: "unconfirmed" });

    const expired = await post(clipPath, key, clip);
    assert.equal(expired.status, 404);
    const rejected = await expired.json();
    assert.equal(rejected.errorCode, "MEMORY_EVIDENCE_MISSING");
    const terminal = await (await fetch(url, { headers })).json();
    assert.deepEqual(terminal, { state: "settled", receipt: { status: 404, body: rejected } });
    assert.deepEqual(await (await post(clipPath, key, clip)).json(), rejected);
    assert.deepEqual(await (await post(`${receiptPath}/abandon`, randomUUID(), { requestId: key, digest })).json(), terminal);

    const newKey = "batch/run:02";
    const manual = { content: "迟到正文" };
    const stopPath = `${receiptPath}/abandon`;
    const stopped = await post(stopPath, randomUUID(), { requestId: newKey, digest: requestDigest(clipPath, manual) });
    assert.equal(stopped.status, 200);
    const stoppedState = await stopped.json();
    assert.equal(stoppedState.state, "settled");
    const delayed = await post(clipPath, newKey, manual);
    assert.equal(delayed.status, 409);
    assert.deepEqual(await delayed.json(), stoppedState.receipt.body);
    assert.equal(existsSync(join(root, "l0", "external.jsonl")), false);

    for (const requestId of ["a".repeat(100), "b".repeat(101), "c".repeat(128), ".", "..", "batch /?#+%3F"]) {
      const submitted = { content: `测试原键 ${requestId}` };
      const written = await post(clipPath, requestId, submitted);
      assert.equal(written.status, 201, requestId);
      const query = new URLSearchParams({ requestId, digest: requestDigest(clipPath, submitted) });
      const reconciled = await fetch(`${origin}${receiptPath}?${query}`, { headers });
      assert.equal(reconciled.status, 200, requestId);
      assert.deepEqual(await reconciled.json(), { state: "settled", receipt: { status: 201, body: await written.json() } });
    }
    const invalidKey = "d".repeat(129);
    assert.equal((await fetch(`${origin}${receiptPath}?${new URLSearchParams({ requestId: invalidKey, digest })}`, { headers })).status, 400);
  } finally {
    await app.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
