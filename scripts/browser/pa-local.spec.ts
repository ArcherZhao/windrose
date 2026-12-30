import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../../src/server/main.ts";
import { test } from "./fixtures.ts";
import { input, isBoundRequest, pickFork, send, taskAssignments } from "./helpers.ts";

async function startModel() {
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    requests.push(data);
    const content = JSON.parse(data).messages;
    const args = {
      kind: "assistant",
      projectId: "@windrose-assistant",
      tool: "codex",
      instruction: "生成行程表",
    };
    const refined = content.some((message: { role: string }) => message.role === "tool");
    const tool = {
      index: 0,
      id: "draft",
      type: "function",
      function: { name: "proposeDispatch", arguments: JSON.stringify(args) },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [
      [{ role: "assistant", ...(refined ? { content: "已准备草稿" } : { tool_calls: [tool] }) }, null],
      [{}, refined ? "stop" : "tool_calls"],
    ]) {
      res.write(
        "data: " +
          JSON.stringify({
            id: "test",
            object: "chat.completion.chunk",
            model: "local",
            created: 1,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  const { port } = model.address() as { port: number };
  return { model, requests, port };
}

test("PA 按页加载历史后可引用旧消息，清除闲聊移除正文和引用", async ({ page, browserBuild }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-history-")));
  const key = "PA_TEST_HISTORY_KEY";
  const previousKey = process.env[key];
  process.env[key] = "fixture-only";
  const databasePath = join(root, "main.sqlite");
  const app = createApp({
    port: 0, databasePath, webRoot: browserBuild, timeoutMs: 5000,
    pushNotifications: false, projects: [],
    tools: [{ id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" }],
    memory: { enabled: false, root: join(root, "memory") },
    personalAgent: { enabled: true, model: "local", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: key },
  }, { assistantCwd: join(root, "assistant") });
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const db = new DatabaseSync(databasePath);
    try {
      const insert = db.prepare(`INSERT INTO pa_events(id,scope,type,text,data,createdAt,status)
        VALUES(?, 'scope', 'input', ?, '{}', '2026-01-01', 'done')`);
      for (let i = 0; i < 41; i++) insert.run("event-" + i, "历史消息" + i);
      await page.goto(url + "/?pa");
      const pa = page.getByRole("region", { name: "个人助理对话" });
      const older = pa.getByRole("button", { name: "加载更早的消息" });
      await expect(older).toBeVisible();
      await expect(pa.locator(".pa-timeline > li")).toHaveCount(40);
      await older.click();
      await expect(pa.locator(".pa-timeline > li")).toHaveCount(41);
      await expect(older).toHaveCount(0);
      const first = pa.locator(".pa-timeline > li").first();
      await expect(first).toContainText("历史消息0");
      await first.getByRole("button", { name: "引用" }).click();
      await expect(pa.getByText("引用：历史消息0")).toBeVisible();
      const message = pa.getByLabel("发给 PA 的消息");
      const submit = pa.getByRole("button", { name: "发送", exact: true });
      await message.fill("继续前面的要求");
      await expect(submit).toBeEnabled();
      const writes: unknown[] = [];
      await page.route("**/api/pa/inputs", async route => {
        writes.push(route.request().postDataJSON());
        await route.fulfill({ json: { inputId: "sent" } });
      });
      // Simulate a lost snapshot by fetching the newest page on the next poll.
      await page.route("**/api/pa/events*", async route => {
        const response = await route.fetch({ url: url + "/api/pa/events?window=1" });
        await route.fulfill({ response });
      }, { times: 1 });
      await expect(pa.getByText(/引用消息暂不可用/)).toBeVisible({ timeout: 8000 });
      await expect(submit).toBeDisabled();
      await message.press("Enter");
      expect(writes).toEqual([]);
      await older.click();
      await expect(pa.getByText("引用：历史消息0")).toBeVisible();
      await expect(submit).toBeEnabled();
      await pa.getByRole("button", { name: "设置", exact: true }).click();
      await pa.getByText("清除闲聊记录", { exact: true }).click();
      await pa.getByRole("button", { name: "确认清除" }).click();
      await expect(pa.getByText("41 条消息已清除")).toBeVisible({ timeout: 8000 });
      await expect(pa.getByText("历史消息0", { exact: true })).toHaveCount(0);
      await expect(pa.getByText("引用：历史消息0")).toHaveCount(0);
      await expect(submit).toBeDisabled();
      await pa.getByRole("button", { name: "移除引用", exact: true }).click();
      await expect(submit).toBeEnabled();
      await expect(message).toHaveValue("继续前面的要求");
    } finally {
      db.close();
    }
  } finally {
    await app.close();
    if (previousKey === undefined) delete process.env[key];
    else process.env[key] = previousKey;
    await rm(root, { recursive: true, force: true });
  }
});

test("零项目双页确认幂等及模型缺失时原助理新建续聊分叉", async ({ page, context, browserBuild, request }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-zero-projects-")));
  const key = "WINDROSE_PA_BROWSER_TEST_KEY";
  const old = process.env[key];
  process.env[key] = "pa-browser-fixture";
  const { model, requests, port } = await startModel();
  const prompts: string[] = [];
  const app = createApp(
    {
      port: 0,
      databasePath: join(root, "main.sqlite"),
      webRoot: browserBuild,
      timeoutMs: 5000,
      pushNotifications: false,
      projects: [],
      tools: [{ id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" }],
      memory: { enabled: false, root: join(root, "memory") },
      personalAgent: { enabled: true, apiKeyEnv: key, model: "local", baseUrl: "http://127.0.0.1:" + port + "/v1" },
    },
    {
      assistantCwd: join(root, "assistant"),
      execute: async (_tool, options) => {
        if (options.fork) {
          options.fork.onRequest();
          options.fork.onCreated("manual-branch");
        }
        const sessionId = options.fork ? "manual-branch" : options.resume?.sessionId ?? "local-session-" + prompts.length;
        options.workspace.bindSession(options.cwd, []);
        options.onSession?.(sessionId);
        options.onReady?.();
        options.onConfirmedSessionMode?.("workspace-write");
        options.beforePromptWrite?.();
        options.onPromptAttempt?.(options.cwd, sessionId);
        prompts.push(options.prompt);
        return {
          text: "PRIVATE_ANSWER", sessionId,
          ...(options.prompt === "原助理手动工作" ? {
            forkPoints: [{ cursorId: "manual-after", anchor: { type: "agent_message", position: "after", messageId: "manual-answer" },
              boundary: "after", position: "after", canFork: true }],
          } : {}),
        };
      },
    },
  );
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    await page.goto(url + "/?new");
    await page.getByRole("link", { name: "交给 PA", exact: true }).click();
    const pa = page.getByRole("region", { name: "个人助理对话" });
    await pa.getByLabel("发给 PA 的消息").fill("整理我的行程");
    await pa.getByLabel("发给 PA 的消息").press("Enter");
    const confirm = pa.getByRole("button", { name: "确认派发", exact: true });
    await expect(confirm).toBeVisible({ timeout: 12000 });
    expect(prompts).toHaveLength(0);
    const secondPage = await context.newPage();
    let oldSnapshot: unknown;
    await secondPage.route("**/api/pa/events*", async route => {
      if (!oldSnapshot) oldSnapshot = await (await route.fetch()).json();
      await route.fulfill({ json: oldSnapshot });
    });
    await secondPage.goto(url + "/?pa");
    const secondConfirm = secondPage.getByRole("button", { name: "确认派发", exact: true });
    await expect(secondConfirm).toBeVisible();
    const decisionBodies: any[] = [];
    const receipts: any[] = [];
    await page.route("**/api/pa/actions/*/decision", async route => {
      decisionBodies.push(route.request().postDataJSON());
      const response = await route.fetch();
      receipts.push(await response.json());
      if (decisionBodies.length === 1) await route.abort();
      else await route.fulfill({ response });
    });
    await secondPage.route("**/api/pa/actions/*/decision", async route => {
      decisionBodies.push(route.request().postDataJSON());
      const response = await route.fetch();
      receipts.push(await response.json());
      await route.fulfill({ response });
    });
    await confirm.click();
    const retry = pa.getByRole("button", { name: "重试原请求" });
    await expect(retry).toBeVisible();
    await secondConfirm.click();
    await expect.poll(() => receipts.length).toBe(2);
    await expect(retry).toBeEnabled();
    await retry.click();
    // The retry control hides as soon as the request starts, before route.fetch resolves.
    await expect.poll(() => receipts.length).toBe(3);
    await expect(retry).toHaveCount(0);
    expect(decisionBodies[0].requestId).not.toBe(decisionBodies[1].requestId);
    expect(decisionBodies[2]).toEqual(decisionBodies[0]);
    expect(receipts[0].assignmentId).toBeTruthy();
    expect(receipts.map(receipt => receipt.assignmentId)).toEqual(Array(3).fill(receipts[0].assignmentId));
    await secondPage.close();
    await expect.poll(async () => (await taskAssignments(url, request, receipts[0].taskId))[0]?.state).toBe("succeeded");
    await page.reload();
    await expect(pa.getByRole("link", { name: "打开任务" })).toHaveAttribute("href", new RegExp(receipts[0].assignmentId));
    expect(prompts).toEqual(["生成行程表"]);
    const modelRequests = requests.length;
    expect(requests.join("")).not.toContain("PRIVATE_ANSWER");

    // The original assistant is still usable with PA enabled and the model's credential removed.
    delete process.env[key];
    expect((await (await request.get(url + "/api/bootstrap")).json()).personalAgent.ready).toBe(false);
    await page.goto(url + "/?new");
    await expect(page.getByRole("combobox", { name: "项目", exact: true })).toHaveValue("@windrose-assistant");
    await input(page).fill("原助理手动工作");
    const create = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), "/api/tasks"));
    await send(page).click();
    const { taskId, assignmentId } = await (await create).json();
    await expect.poll(async () => (await taskAssignments(url, request, taskId))[0].state).toBe("succeeded");
    const original = (await taskAssignments(url, request, taskId))[0];
    await input(page).fill("手动继续原助理");
    const next = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/recent`));
    await page.getByRole("button", { name: "发送消息" }).click();
    expect((await next).request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: assignmentId });
    await expect.poll(async () => (await taskAssignments(url, request, taskId))[1]?.state).toBe("succeeded");
    expect((await taskAssignments(url, request, taskId))[1].sessionId).toBe(original.sessionId);
    await page.goto(url + `/?task=${taskId}#assignment-${assignmentId}`);
    const originalCard = page.locator(`#assignment-${assignmentId}`);
    await pickFork(page, originalCard, /答复之后.*从此分叉/);
    await input(page).fill("手动分叉助理");
    const fork = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/fork`));
    await page.getByRole("button", { name: "确认分叉并发送" }).click();
    expect((await fork).request().postDataJSON()).toMatchObject({ forkFromAssignmentId: assignmentId, cursorId: "manual-after" });
    await expect.poll(async () => (await taskAssignments(url, request, taskId))[2]?.state).toBe("succeeded");
    expect((await taskAssignments(url, request, taskId))[2].sessionId).toBe("manual-branch");
    expect(prompts).toEqual(["生成行程表", "原助理手动工作", "手动继续原助理", "手动分叉助理"]);
    expect(requests).toHaveLength(modelRequests);
  } finally {
    await Promise.all(context.pages().map(current => current.close()));
    app.server.closeIdleConnections();
    await app.close();
    model.closeAllConnections();
    model.close();
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
    await rm(root, { recursive: true, force: true });
  }
});
