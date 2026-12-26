import { expect } from "@playwright/test";
import { createServer } from "node:http";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApp } from "../../src/server/main.ts";
import { test } from "./fixtures.ts";

// Replies are routed by content so background summaries can arrive in any order.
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
    if (last.includes("followUp")) delta = { content: "行程表已生成，首答显示写入成功。" };
    else if (last.includes("生成行程表") && !hasToolResult) {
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

test("PA 单一对话：无模式选择、上下文延续、草稿内联、右栏跟进与长期授权", async ({ page, browserBuild }, testInfo) => {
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
    await expect(pa.getByText(/PA 目前能看到：个人助理/)).toBeVisible();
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
    await expect(card.getByRole("combobox")).toHaveValue("first");
    expect(requests.at(-1)).toContain("整理行程");
    const rail = page.getByRole("complementary", { name: "跟进" });
    await expect(rail.getByText("派发待确认")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("pa-draft-desktop.png") });

    await card.getByRole("button", { name: "确认派发" }).click();
    await expect(pa.getByText("行程表已生成，首答显示写入成功。")).toBeVisible({ timeout: 12000 });
    expect(prompts).toEqual(["生成行程表"]);
    const following = rail.getByRole("region", { name: "在跟进" });
    await expect(following.getByText("已完成")).toBeVisible();
    await following.getByRole("button").first().click();
    await expect(pa.getByText(/^只看：/)).toBeVisible();
    await expect(pa.getByRole("button", { name: /^移除：回复：/ })).toBeVisible();
    await rail.getByRole("button", { name: "刷新状态" }).click();
    await expect(rail.getByText("当前 · 已交付")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("pa-followed-desktop.png") });

    await pa.getByRole("button", { name: "显示全部" }).click();
    await pa.getByRole("button", { name: "设置" }).click();
    const settings = pa.getByRole("region", { name: "PA 设置" });
    await settings.getByRole("checkbox", { name: "One" }).check();
    await settings.getByRole("button", { name: "保存" }).click();
    await expect(settings).toHaveCount(0);
    await expect(pa.getByText(/PA 目前能看到/)).toHaveCount(0);
    const standing = await (await page.request.get(url + "/api/pa/events")).json();
    expect(standing.standing).toMatchObject({ projectIds: ["@windrose-assistant", "one"], configured: true });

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
    await expect(phoneRail.getByRole("button", { name: /生成行程表/ })).toBeInViewport({ ratio: 1 });
    await phone.screenshot({ path: testInfo.outputPath("pa-mobile-rail.png") });

    // Fill every rail section around the real mandate, then check each control on a touch screen.
    await phone.route("**/api/pa/events*", async route => {
      const response = await route.fetch();
      const data = await response.json();
      const mandate = data.mandates[0];
      const link = mandate.links[0];
      const item = { mandateId: mandate.id, taskId: link.taskId, assignmentId: link.assignmentId, reason: "needs_check" };
      await route.fulfill({ response, json: { ...data, followUp: true,
        mandates: [{ ...mandate, id: "ended", title: "已取消的委托", status: "cancelled", links: [] }, ...data.mandates],
        attention: [{ ...item, id: "attention-1" }, { ...item, id: "attention-2" }],
        organizeProposals: [{ id: "organize-1", version: "v1", kind: "merge", status: "pending", projectId: "one", reason: "两个任务目标相同。",
          source: { taskId: link.taskId, title: "一个标题很长、需要在窄屏右栏里换行显示的来源任务" }, target: { taskId: link.taskId, title: "目标任务" } }],
        deletedPaChecks: [{ taskId: "old", assignmentId: "past", canRequestStop: true }] } });
    });
    await phone.reload();
    const openRail = () => phone.getByRole("region", { name: "个人助理对话" }).getByRole("button", { name: /^跟进/ }).tap();
    const expectTouchControls = async (name: string) => {
      const problems = await phone.locator(".pa-shell, .pa-rail").evaluateAll(roots => roots.flatMap(root =>
        [...root.querySelectorAll("button, summary, select, textarea, a, .pa-check, input:not([type=checkbox])")]
          .filter(element => element.checkVisibility({ visibilityProperty: true }))
          .map(element => ({ label: element.getAttribute("aria-label") || element.textContent, box: element.getBoundingClientRect() }))
          .filter(({ box }) => box.width < 38 || box.height < 38 || box.left < 0 || box.right > innerWidth)
          .map(({ label, box }) => `${label} ${box.width}×${box.height} @${box.left}-${box.right}`)));
      expect(problems, name).toEqual([]);
    };
    await openRail();
    await phoneRail.getByRole("button", { name: /^已结束/ }).tap();
    await expect(phoneRail.getByText("已取消的委托")).toBeVisible();
    await expect(phoneRail.getByRole("button", { name: "请求停止旧执行" })).toBeVisible();
    await expect(phoneRail).toHaveCSS("transform", "none");
    await expectTouchControls("右栏");
    await phone.screenshot({ path: testInfo.outputPath("pa-mobile-rail-full.png") });
    await phoneRail.getByRole("region", { name: "在跟进" }).getByRole("button").first().tap();
    await expect(phoneRail).toBeHidden();
    await expectTouchControls("委托对话");
    await phone.screenshot({ path: testInfo.outputPath("pa-mobile-focus.png") });
    await openRail();
    await expect(phoneRail.getByText("撤回授权并清除正文")).toBeVisible();
    await expect(phoneRail).toHaveCSS("transform", "none");
    await expectTouchControls("委托详情");
    await phoneRail.getByRole("button", { name: "取消委托" }).scrollIntoViewIfNeeded();
    await phone.screenshot({ path: testInfo.outputPath("pa-mobile-detail.png") });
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
