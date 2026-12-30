import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../../src/server/main.ts";
import { test } from "./fixtures.ts";

async function startModel() {
  const requests: string[] = [];
  const model = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(body);
    const wire = JSON.parse(body);
    const last = JSON.stringify(wire.messages.at(-1));
    const hasToolResult = wire.messages.some((message: any) => message.role === "tool");
    let delta: Record<string, unknown>;
    let finish = "stop";
    if (last.includes("生成行程表") && !hasToolResult) {
      finish = "tool_calls";
      delta = { tool_calls: [{ index: 0, id: "draft", type: "function", function: {
        name: "proposeDispatch",
        arguments: JSON.stringify({ kind: "assistant", projectId: "@windrose-assistant", tool: "codex", instruction: "生成行程表" }),
      } }] };
    } else delta = { content: "我可以帮你**整理行程**：\n\n- 读取已有文件\n- 生成草稿" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, reason] of [[{ role: "assistant", ...delta }, null], [{}, finish]]) {
      res.write("data: " + JSON.stringify({ id: "t", object: "chat.completion.chunk", model: "local", created: 1,
        choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  return { model, requests, port: (model.address() as { port: number }).port };
}

test("PA 单一对话：无模式选择、上下文延续、草稿内联、一次性派发与设置", async ({ page, browserBuild }, testInfo) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-redesign-")));
  await mkdir(join(root, "one"));
  const key = "WINDROSE_PA_REDESIGN_TEST_KEY";
  const old = process.env[key];
  process.env[key] = "pa-browser-fixture";
  const { model, requests, port } = await startModel();
  const prompts: string[] = [];
  const app = createApp({
    port: 0, databasePath: join(root, "main.sqlite"), webRoot: browserBuild, timeoutMs: 5000, pushNotifications: false,
    projects: [{ id: "one", name: "One", cwd: join(root, "one") }],
    tools: [{ id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" }],
    memory: { enabled: false, root: join(root, "memory") },
    personalAgent: { enabled: true, apiKeyEnv: key, model: "local", baseUrl: "http://127.0.0.1:" + port + "/v1" },
  }, {
    assistantCwd: join(root, "assistant"),
    execute: async (_tool, options) => {
      const sessionId = "session-" + prompts.length;
      options.workspace.bindSession(options.cwd, []);
      options.onSession?.(sessionId);
      options.onReady?.();
      options.onConfirmedSessionMode?.("workspace-write");
      options.beforePromptWrite?.();
      options.onPromptAttempt?.(options.cwd, sessionId);
      prompts.push(options.prompt);
      return { text: "已写入 trip.md", sessionId };
    },
  });
  try {
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    await page.setViewportSize({ width: 1440, height: 900 });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(url + "/?pa");
    const pa = page.getByRole("region", { name: "个人助理对话" });
    await expect(pa.getByLabel("输入方式")).toHaveCount(0);
    const box = pa.getByLabel("发给 PA 的消息");

    await box.fill("你能做什么");
    await box.press("Enter");
    await expect(pa.getByText("整理行程", { exact: true })).toBeVisible({ timeout: 12000 });
    await expect(pa.getByText("- 读取已有文件")).toHaveCount(0);

    await box.fill("接着刚才的，生成行程表");
    await box.press("Enter");
    const card = pa.getByRole("article", { name: "派发草稿" });
    await expect(card).toBeVisible({ timeout: 12000 });
    await expect(card.getByText(/在 个人助理 用 Codex 执行/)).toBeVisible();
    await expect(card.getByRole("combobox")).toHaveCount(0);
    expect(requests.at(-1)).toContain("整理行程");
    const rail = page.getByRole("complementary", { name: "跟进" });
    await expect(rail.getByText("派发待确认")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("pa-draft-desktop.png") });

    await card.getByRole("button", { name: "确认派发" }).click();
    await expect.poll(() => prompts).toEqual(["生成行程表"]);
    await expect(card.getByRole("link", { name: "打开任务" })).toBeVisible();
    await pa.getByRole("button", { name: "设置" }).click();
    const settings = pa.getByRole("region", { name: "PA 设置" });
    await expect(settings.getByText(/PA 可查看本机所有任务/)).toBeVisible();
    await expect(settings.getByRole("checkbox")).toHaveCount(0);

    const phoneContext = await page.context().browser()!.newContext({ hasTouch: true, viewport: { width: 390, height: 844 } });
    const phone = await phoneContext.newPage();
    phone.on("pageerror", error => errors.push(error.message));
    await phone.goto(url + "/?pa");
    const phoneRail = phone.getByRole("complementary", { name: "跟进" });
    await expect(phone.getByLabel("发给 PA 的消息")).toBeVisible();
    await expect(phoneRail).toBeHidden();
    await phone.screenshot({ path: testInfo.outputPath("pa-mobile.png") });
    await phone.getByRole("region", { name: "个人助理对话" }).getByRole("button", { name: /^跟进/ }).click();
    await expect(phoneRail).toBeVisible();
    await phoneRail.getByRole("button", { name: "关闭跟进栏" }).click();
    await expect(phoneRail).toBeHidden();
    await phoneContext.close();
    expect(errors).toEqual([]);
  } finally {
    await page.close();
    app.server.closeIdleConnections();
    await app.close();
    model.closeAllConnections();
    model.close();
    if (old === undefined) delete process.env[key]; else process.env[key] = old;
    await rm(root, { recursive: true, force: true });
  }
});
