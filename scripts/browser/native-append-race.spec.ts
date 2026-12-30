import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/main.ts";
import { input } from "./helpers.ts";
import { appendQueuedMessage } from "./queued-append-helpers.ts";
import type { SubagentSnapshot, ToolOptions } from "../../src/tools/adapter.ts";

// Delay one real HTTP request until the other tab has crossed the turn boundary.
for (const first of ["append", "notify"]) {
  test(`双标签并发：先送达 ${first}，原轮结束后拒绝另一个标签的迟到请求`, async ({ context, request }) => {
    const cwd = await mkdtemp(join(tmpdir(), "wr-tab-race-"));
    const ready = Promise.withResolvers<ToolOptions>();
    const release = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const routed = Promise.withResolvers<void>();
    const send = Promise.withResolvers<void>();
    const child: SubagentSnapshot = {
      childKey: randomUUID(),
      sessionId: "child",
      parentId: "parent",
      state: "running",
      generation: 1,
      title: "子任务",
      text: "",
      cancelSupported: true,
    };
    const calls: string[] = [];
    const app = createApp(
      {
        port: 0,
        timeoutMs: 25000,
        databasePath: join(cwd, "db.sqlite"),
        memory: { enabled: false },
        projects: [{ id: "project", name: "project", cwd }],
        webRoot: process.env.WINDROSE_BROWSER_BUILD,
        tools: [{ id: "codex", name: "Codex", command: process.execPath, args: [], acpVersion: 2 }],
      },
      {
        assistantCwd: false,
        resumePairing: false,
        execute: async (_, opts) => {
          opts.onProtocol?.(2);
          opts.onSession?.("parent");
          opts.onReady?.();
          if (opts.resume) return { text: "正常处理下一轮", sessionId: "parent" };
          opts.onSubagents?.([child]);
          opts.onSubagentHandle?.({
            async cancel() {
              opts.onSubagents?.([{ ...child, state: "idle", stopReason: "cancelled", cancelSupported: false }]);
              return true;
            },
          });
          opts.onTurnHandle?.({
            sessionId: "parent",
            steeringSupported: true,
            codexParentNotification: true,
            async append(_, key) {
              calls.push("append");
              await release.promise;
              opts.onAppendResolved?.(key, true);
              return { outcome: "accepted" };
            },
            async steer() {
              calls.push("notify");
              await release.promise;
              return { outcome: "injected" };
            },
          });
          ready.resolve(opts);
          await finish.promise;
          return { text: "完成", sessionId: "parent" };
        },
      },
    );
    try {
      const origin = await app.listen({ host: "127.0.0.1", port: 0 });
      const { taskId, assignmentId } = await (
        await request.post(origin + "/api/tasks", {
          headers: { "Idempotency-Key": randomUUID() },
          data: { projectId: "project", toolId: "codex", instruction: "并发验证" },
        })
      ).json();
      const opts = await ready.promise;
      const a = await context.newPage(),
        b = await context.newPage();
      await Promise.all([a, b].map((tab) => tab.goto(origin + "/?task=" + taskId)));
      const card = b.locator("#assignment-" + assignmentId);
      await card.getByText("子 Agent · 1/1 活跃", { exact: true }).click();
      await card.getByRole("button", { name: "停止此子 Agent 的当前工作" }).click();
      const notify = card.getByRole("button", { name: "通知父会话", exact: true });
      await expect(notify).toBeEnabled();
      await input(a).fill("用户补充");
      await expect(a.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
      await input(a).press("Enter");
      const append = appendQueuedMessage(a);
      const late = first === "append" ? b : a;
      const path = first === "append" ? "**/notify-parent" : "**/append";
      await late.route(path, async (route) => {
        routed.resolve();
        await send.promise;
        await route.continue();
      });
      const response = late.waitForResponse(path);
      await (first === "append" ? notify : append).click();
      await routed.promise;
      await (first === "append" ? append : notify).click();
      await expect.poll(() => calls).toEqual([first]);
      opts.onPromptTerminal?.("end_turn");
      send.resolve();
      expect((await response).status()).toBe(409);
      release.resolve();
      finish.resolve();
      await expect
        .poll(async () =>
          (await (await request.get(origin + "/api/tasks/" + taskId)).json()).assignments.map((row) => row.state),
        )
        .toEqual(first === "append" ? ["succeeded"] : ["succeeded", "succeeded"]);
      expect(calls).toEqual([first]);
    } finally {
      send.resolve();
      release.resolve();
      finish.resolve();
      await context.close();
      await app.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
