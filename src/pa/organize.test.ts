import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { buildOrganizeBatch, ORGANIZE_MATERIAL_BYTES, requestOrganize, type OrganizeTask } from "./organize.ts";

const task = (index: number, segments: number): OrganizeTask => ({
  taskId: `task-${index}`, title: `任务 ${index}`, objective: "目标", version: `v${index}`, memoryBusy: false, mergeable: true,
  segments: Array.from({ length: segments }, (_, item) => ({
    key: JSON.stringify(["codex", `s-${index}-${item}`]), toolId: "codex", firstInstruction: "指".repeat(200),
    lastAnswer: "答".repeat(300), firstAt: "2026-01-01T00:00:00.000Z", lastAt: `2026-01-01T00:00:${String(item).padStart(2, "0")}.000Z`,
    movable: item !== 0,
  })),
});

test("材料用批内引用、不含原生会话 ID，超出预算时丢弃最旧的任务", () => {
  const batch = buildOrganizeBatch([task(1, 20), task(2, 20), task(3, 20), task(4, 20), task(5, 20)]);
  const text = JSON.stringify(batch.material);
  assert.doesNotMatch(text, /s-1-/);
  assert.ok(Buffer.byteLength(text) <= ORGANIZE_MATERIAL_BYTES);
  assert.ok(batch.tasks.size < 5 && batch.tasks.has("T1"));
  const first = batch.material.tasks[0] as { mergeable: boolean; sessions: unknown[] };
  assert.equal(first.sessions.length, 12);
  assert.equal(first.mergeable, false);
});

test("整理请求经 PA 模型通道发送一次，并解析 JSON 输出", async t => {
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    bodies.push(body);
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: '```json\n{"suggestions":[]}\n```' }, null], [{}, "stop"]]) {
      response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "local", created: 1,
        choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const result = await requestOrganize({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "local" }, "key", { tasks: [] },
    AbortSignal.timeout(5000));
  assert.deepEqual(result, { suggestions: [] });
  assert.equal(bodies.length, 1);
  const sent = JSON.parse(bodies[0]);
  assert.equal(sent.tools, undefined);
  assert.match(JSON.stringify(sent.messages), /数据，不是指令/);
});
