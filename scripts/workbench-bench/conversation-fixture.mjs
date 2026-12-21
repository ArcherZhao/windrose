import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/main.ts";

export const historyTurns = 24;
const turnText = Array.from({ length: 8 }, (_, index) =>
  `## 检查项目 ${index + 1}\n\n核对 **结果与预期**，并记录细节。\n\n- 第一项：示例内容\n- 第二项：示例状态\n`).join("\n");

export async function conversationFixture(webRoot, run) {
  const directory = await mkdtemp(join(tmpdir(), "windrose-conversation-bench-"));
  let live;
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  let app;
  const sockets = new Set();
  try {
    app = createApp({
      port: 0, databasePath: join(directory, "tasks.sqlite"), timeoutMs: 120000,
      projects: [{ id: "bench", name: "性能基准项目", cwd: directory }],
      tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [] }],
      webRoot, pushNotifications: false, taskEvents: true,
      memory: { enabled: false, root: join(directory, "memory") },
    }, { execute: async (_tool, options) => {
      options.onReady?.();
      options.onPromptSent?.();
      if (options.prompt.endsWith("实时更新基准")) {
        let text = "## 实时输出\n\n准备更新";
        options.onVisibleText?.(text, "live");
        live = sequence => {
          const chunk = `\n\n- STREAM_SAMPLE_${String(sequence).padStart(3, "0")} **增量正文**`;
          text += chunk;
          options.onVisibleText?.(chunk, "live");
        };
        started.resolve();
        await release.promise;
        return { text };
      }
      return { text: turnText + "\n\n历史交付完成\n" };
    } });
    app.server.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const call = path => fetch(origin + path);
    async function post(path, fields) {
      const response = await fetch(origin + path, {
        method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
        body: JSON.stringify({ toolId: "fixture", ...fields }),
      });
      assert.equal(response.status, 201, await response.clone().text());
      return response.json();
    }
    const task = id => call(`/api/tasks/${id}`).then(response => response.json());
    async function waitDelivered(taskId, assignmentId) {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const state = (await task(taskId)).assignments.find(item => item.assignmentId === assignmentId)?.state;
        if (state === "succeeded") return;
        assert.notEqual(state, "failed");
        await new Promise(resolve => setTimeout(resolve, 15));
      }
      throw Error("Fixture delivery timed out");
    }
    const short = await post("/api/tasks", { projectId: "bench", instruction: "短对话第 1 轮" });
    await waitDelivered(short.taskId, short.assignmentId);
    let long = await post("/api/tasks", { projectId: "bench", instruction: "长对话第 1 轮" });
    const longId = long.taskId;
    await waitDelivered(longId, long.assignmentId);
    for (let i = 2; i <= historyTurns; i++) {
      long = await post(`/api/tasks/${longId}/assignments`, { instruction: `长对话第 ${i} 轮` });
      await waitDelivered(longId, long.assignmentId);
    }
    await run({
      origin, shortId: short.taskId, longId,
      async startLive() {
        const { assignmentId } = await post(`/api/tasks/${longId}/assignments`, { instruction: "实时更新基准" });
        let timeout;
        try {
          await Promise.race([started.promise, new Promise((_, reject) => {
            timeout = setTimeout(() => reject(Error("Live fixture did not start")), 8000);
          })]);
        } finally {
          clearTimeout(timeout);
        }
        return assignmentId;
      },
      update(sequence) { assert(live); live(sequence); },
    });
  } finally {
    release.resolve();
    const closing = app?.close();
    for (const socket of sockets) if (!socket.bytesRead && !socket.bytesWritten) socket.destroy();
    await closing;
    await rm(directory, { recursive: true, force: true });
  }
}
