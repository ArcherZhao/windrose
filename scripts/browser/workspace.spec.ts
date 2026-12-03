import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { build } from "vite";
import { createApp } from "../../src/server/main.ts";

const projectId = "browser";
const toolId = "fixture";
const input = (page: Page) => page.getByRole("textbox", { name: "指令", exact: true });
const send = (page: Page) => page.getByRole("button", { name: "提交派发", exact: true });
const sessionMode = (page: Page) => page.getByRole("combobox", { name: "会话方式", exact: true });

let buildDirectory: string;
let directory: string;
let app: ReturnType<typeof createApp> | undefined;
let origin: string;
let executions: number;
let receivedPrompts: string[];
let sessionDelivery: PromiseWithResolvers<void>;
const timelineTestName = "会话消息流通过 SSE 分栏并在轮询回退后保留消息边界";
const activityOnlyPrompt = "只看到工具活动后交付";
const activityAfterTextPrompt = "补齐回复时保留工具活动顺序";
const longReplyPrompt = "长回复原位交付";
const longReplyText = `检查结果。${"甲".repeat(9000)}`;
const nextReplyText = "第二条正式回复。";
const firstTimelineParts = ["先检查入口。", "再核对返回值。", "独立说明。"];

const forkFixtureSource = `
  import { createInterface } from "node:readline";
  const original = "original-session";
  const branch = "forked-session";
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {
        list: {}, resume: {}, fork: {},
      } } } });
    } else if (method === "session/list") {
      send({ id, result: { sessions: [original, branch].map(sessionId => ({ sessionId, cwd: process.cwd() })) } });
    } else if (method === "session/resume" && params.sessionId === original) {
      send({ id, error: { code: -32600, message: "Invalid request", data: { reason: "thread_active_writer" } } });
    } else if (method === "session/resume" && params.sessionId === branch) {
      send({ id, result: {} });
    } else if (method === "session/fork" && params.sessionId === original) {
      send({ id, result: { sessionId: branch, models: { currentModelId: "kept-model",
        availableModels: [{ modelId: "kept-model", name: "原分叉模型" }],
      } } });
    } else if (method === "session/prompt" && params.sessionId === branch) {
      if (params.prompt.some(block => block.type === "text" && block.text.includes("分支首次指令被拒绝"))) {
        send({ id, result: { stopReason: "refusal" } });
        continue;
      }
      send({ method: "session/update", params: { sessionId: branch, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "分支工具已答复" },
      } } });
      send({ id, result: { stopReason: "end_turn" } });
    }
  }
`;

test.beforeAll(async () => {
  buildDirectory = await mkdtemp(join(tmpdir(), "windrose-browser-build-"));
  await build({ root: resolve("web"), base: "./", logLevel: "error", build: { outDir: buildDirectory } });
});

test.afterAll(async () => {
  if (buildDirectory) await rm(buildDirectory, { recursive: true, force: true });
});

test.beforeEach(async ({}, testInfo) => {
  directory = await mkdtemp(join(tmpdir(), "windrose-browser-db-"));
  executions = 0;
  receivedPrompts = [];
  sessionDelivery = Promise.withResolvers<void>();
  const forkFixture = testInfo.title.startsWith("分叉续聊");
  const timelineFixture = testInfo.title === timelineTestName;
  const defaultToolFixture = testInfo.title.startsWith("新任务直接使用默认工具");
  app = createApp({
    port: 0,
    databasePath: join(directory, "tasks.sqlite"),
    timeoutMs: 5000,
    projects: [{ id: projectId, name: "浏览器测试项目", cwd: directory }],
    tools: [{ id: forkFixture || testInfo.title.startsWith("报告差异") ? "codex" : toolId,
      name: "测试工具", command: process.execPath, args: forkFixture ? ["--input-type=module", "-e", forkFixtureSource] : [] },
      ...(timelineFixture || defaultToolFixture || testInfo.title.startsWith("带交接新开") ? [{ id: "alternate",
        name: "接手工具", command: process.execPath, args: [] }] : [])],
    webRoot: buildDirectory,
    pushNotifications: false,
    ...(timelineFixture ? { taskEvents: true } : {}),
  }, forkFixture ? undefined : { execute: async (_tool, options) => {
    executions++;
    receivedPrompts.push(options.prompt);
    if (options.prompt === activityOnlyPrompt || options.prompt === activityAfterTextPrompt) {
      options.onReady?.();
      if (options.prompt === activityAfterTextPrompt) options.onVisibleText?.("准备。");
      options.onActivity?.({ id: "activity-only", kind: "read", status: "completed", at: new Date().toISOString() });
      await sessionDelivery.promise;
      return { text: options.prompt === activityAfterTextPrompt ? "准备。正式回复已交付。" : "正式回复已交付。" };
    }
    if (options.prompt === longReplyPrompt) {
      options.onReady?.();
      options.onVisibleText?.(longReplyText, "long-reply");
      await sessionDelivery.promise;
      return { text: longReplyText + nextReplyText, messageBoundaries: [
        { id: "acp:long-reply", start: 0, end: longReplyText.length },
        { id: "acp:next-reply", start: longReplyText.length, end: longReplyText.length + nextReplyText.length },
      ] };
    }
    if (timelineFixture && options.prompt === "实时消息顺序") {
      options.onSession?.("first-conversation");
      options.onReady?.();
      options.onVisibleText?.(firstTimelineParts[0], "reply-a");
      options.onActivity?.({ id: "activity-a", kind: "read", status: "completed", at: new Date().toISOString() });
      options.onVisibleText?.(firstTimelineParts[1], "reply-a");
      options.onVisibleText?.(firstTimelineParts[2], "reply-b");
      await sessionDelivery.promise;
      options.onTelemetry?.({ context: { used: 512, size: 8192 }, tokens: { inputTokens: 40, outputTokens: 24 } });
      return { text: firstTimelineParts.join(""), sessionId: "first-conversation", messageBoundaries: [
        { id: "reply-a", start: 0, end: firstTimelineParts[0].length + firstTimelineParts[1].length },
        { id: "reply-b", start: firstTimelineParts[0].length + firstTimelineParts[1].length, end: firstTimelineParts.join("").length },
      ] };
    }
    if (timelineFixture && options.prompt.endsWith("另一工具并行输出")) {
      options.onSession?.("second-conversation");
      options.onReady?.();
      options.onVisibleText?.("第二栏实时答复。", "reply-a");
      await sessionDelivery.promise;
      return { text: "第二栏实时答复。", sessionId: "second-conversation" };
    }
    if (options.prompt === "等待手动停止") {
      options.onReady?.();
      options.onVisibleText?.("首条派发的实时输出");
      await delay(30_000, undefined, { signal: options.signal });
    }
    if (options.prompt === "等待会话交付" || options.prompt.endsWith("\n本次指令\n等待会话交付")) {
      options.onReady?.();
      options.onVisibleText?.("另一会话的实时输出");
      await sessionDelivery.promise;
    }
    if (options.prompt.includes("固定材料复审失败")) throw new Error("模拟复审失败");
    const sessionId = options.resume?.sessionId ?? /验证默认续聊 ([a-z-]+)$/.exec(options.prompt)?.[1] ??
      (options.prompt.includes("会话预览测试") ? "known-session" : undefined);
    return {
      text: options.prompt === "浮层布局测试"
        ? Array.from({ length: 100 }, (_, index) => `用于核对阅读位置的第 ${index + 1} 行`).join("\n")
        : `测试结果 ${executions}`,
      ...(sessionId ? { sessionId } : {}),
      ...(options.collectDiffs ? { diffCandidates: { candidates: [
        { id: "sample-1", path: "demo.txt", text: options.prompt.includes("换源后的候选") ? "另一来源的差异" : "第一处差异" },
        { id: "sample-2", path: "demo.txt", text: "第二处差异" },
      ], truncated: true } } : {}),
    };
  } });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

test.afterEach(async () => {
  try {
    sessionDelivery?.resolve();
    await app?.close();
  } finally {
    app = undefined;
    if (directory) await rm(directory, { recursive: true, force: true });
  }
});

test.use({ serviceWorkers: "block" });

function setVisualViewport(page: Page, event: "resize" | "scroll", height: number, offsetTop: number, scale = 1) {
  return page.evaluate(({ event, height, offsetTop, scale }) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: offsetTop },
      pageTop: { configurable: true, get: () => window.scrollY + offsetTop },
      scale: { configurable: true, value: scale },
    });
    viewport.dispatchEvent(new Event(event));
  }, { event, height, offsetTop, scale });
}

async function submit(page: Page, instruction: string) {
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill(instruction);
  await send(page).click();
}

async function createDeliveredTask(request: APIRequestContext, instruction: string, collectDiffs = false) {
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: collectDiffs ? "codex" : toolId, instruction, ...(collectDiffs ? { collectDiffs: true } : {}) },
  });
  expect(response.status()).toBe(201);
  const { taskId } = await response.json();
  await expect.poll(async () => {
    const task = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    return task.assignments[0].state;
  }).toBe("succeeded");
  return taskId;
}

test("鼠标点击隐藏焦点轮廓，键盘切换焦点时显示", async ({ page }) => {
  await page.goto(`${origin}/?new`);
  const instruction = input(page);
  const editor = page.locator(".composer-editor");
  await instruction.click();
  await expect(instruction).toBeFocused();
  await instruction.pressSequentially("test");
  await expect(editor).toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(instruction).toBeFocused();
  await expect(editor).not.toHaveCSS("box-shadow", "none");
  await instruction.click();
  await expect(editor).toHaveCSS("box-shadow", "none");

  await page.goto(origin);
  const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果", exact: true });
  await search.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "solid");

  await page.getByRole("region", { name: "工作机任务总览" }).getByRole("button", { name: "新任务", exact: true }).click();
  await expect(instruction).toBeFocused();
  await expect(editor).toHaveCSS("box-shadow", "none");
});

test("新任务直接使用默认工具发送，也可改选其他工具", async ({ page }) => {
  await page.route("**/api/tool-options?**", route => {
    const requestedTool = new URL(route.request().url()).searchParams.get("toolId");
    if (requestedTool === toolId) return route.fulfill({ json: {
      model: { currentValue: "base", choices: [{ value: "base", label: "默认工具模型" }] },
      reasoning: { currentValue: "medium", choices: [{ value: "medium", label: "中" }, { value: "high", label: "高" }] },
      extras: [{ id: "fast-mode", currentValue: "off", choices: [
        { value: "off", label: "普通" }, { value: "on", label: "快速" },
      ] }],
    } });
    if (requestedTool === "alternate") return route.fulfill({ json: {
      model: { currentValue: "alternate-model", choices: [{ value: "alternate-model", label: "接手工具模型" }] },
      reasoning: null,
      extras: [],
    } });
    return route.abort();
  });
  await page.goto(`${origin}/?new`);
  const picker = page.getByRole("combobox", { name: "执行工具", exact: true });
  await expect(picker).toHaveValue(toolId);
  await expect(picker.getByRole("option", { name: "接手工具" })).toBeEnabled();

  const modelTrigger = page.locator(".composer-toolbar").getByRole("button", { name: /^模型与推理/ });
  const model = page.getByRole("combobox", { name: "模型", exact: true });
  const reasoning = page.getByRole("group", { name: "推理强度", exact: true });
  const fastMode = page.getByRole("button", { name: "开启快速模式", exact: true });
  const closeModelSettings = page.getByRole("button", { name: "关闭模型设置", exact: true });
  await expect(modelTrigger).toContainText("默认工具模型");
  await modelTrigger.click();
  await expect(model.getByRole("option", { name: "默认工具模型", exact: true })).toBeAttached();
  await expect(reasoning.getByRole("radio", { name: "高", exact: true })).toBeVisible();
  await expect(fastMode).toBeEnabled();
  await closeModelSettings.click();

  const responseForTask = () => page.waitForResponse(response =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks");
  const instruction = "直接用默认工具发送";
  await input(page).fill(instruction);
  await expect(send(page)).toBeEnabled();
  const [first] = await Promise.all([responseForTask(), send(page).click()]);
  expect(first.status()).toBe(201);
  expect(first.request().postDataJSON()).toMatchObject({ projectId, toolId, instruction });
  await expect(page.locator(".assignment").last()).toContainText("测试结果 1");

  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await picker.selectOption("alternate");
  await expect(modelTrigger).toContainText("接手工具模型");
  await modelTrigger.click();
  await expect(model.getByRole("option", { name: "接手工具模型", exact: true })).toBeAttached();
  await expect(model.getByRole("option", { name: "默认工具模型", exact: true })).toHaveCount(0);
  await expect(reasoning).toBeHidden();
  await expect(fastMode).toBeHidden();
  await closeModelSettings.click();
  const alternateInstruction = "改选工具后按 Enter 发送";
  await input(page).fill(alternateInstruction);
  const [second] = await Promise.all([responseForTask(), input(page).press("Enter")]);
  expect(second.status()).toBe(201);
  expect(second.request().postDataJSON()).toMatchObject({ projectId, toolId: "alternate", instruction: alternateInstruction });
  await expect(page.locator(".assignment").last()).toContainText("测试结果 2");
});

test("iOS 主屏幕模式为页头和抽屉留出顶部空间", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const shell = page.locator(".workspace-shell");
  await page.goto(origin);
  await expect(shell).toHaveCSS("padding-top", "0px");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute("content", "black");

  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await page.reload();
  await expect(shell).toHaveCSS("padding-top", "24px");
  const menu = page.getByRole("button", { name: "工作台菜单" });
  await expect(menu).toHaveCSS("min-height", "44px");
  await menu.click();
  await expect(page.getByRole("complementary", { name: "任务侧栏" })).toHaveCSS("top", "24px");

  const taskId = await createDeliveredTask(request, "浮层布局测试");
  await page.goto(`${origin}/?task=${taskId}`);
  const header = page.locator(".task-workspace .workspace-topbar");
  await expect(header).toHaveCSS("background-color", "rgb(24, 25, 30)");
  await expect(header.getByRole("link", { name: /总览/ })).toHaveCSS("min-height", "44px");
  const scroller = page.locator(".task-workspace .workspace-scroll");
  await expect.poll(() => scroller.evaluate(view => view.scrollHeight - view.clientHeight)).toBeGreaterThan(0);
  await scroller.evaluate(view => { view.scrollTop = view.scrollHeight; });
  expect((await header.boundingBox())?.y).toBe(24);

  const notification = header.locator("summary");
  await expect(notification).toHaveCSS("min-height", "44px");
  await notification.click();
  await expect(header.locator("details")).toHaveAttribute("open", "");
});

test("任务页头在窄屏保留两行标题、项目、工作机和通知入口", async ({ page, request }) => {
  const objective = "核对长任务标题与工作机入口的布局".repeat(8);
  const taskId = await createDeliveredTask(request, objective);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const header = page.locator(".task-workspace .workspace-topbar");
  const heading = header.getByRole("heading", { name: objective, exact: true });
  const context = header.locator(".workspace-task-context");
  const badge = header.getByText("已交付", { exact: true });
  const notification = header.locator("summary[aria-label='工作机通知']");
  await expect(context).toContainText("浏览器测试项目");
  await expect(context).toContainText("本机工作台");
  await expect(notification.locator("svg")).toHaveCount(1);
  await expect(heading).toHaveAttribute("title", objective);
  const titleLines = () => heading.evaluate(element =>
    Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)));
  await expect.poll(titleLines).toBe(2);

  const mobileHeading = (await heading.boundingBox())!;
  const mobileContext = (await context.boundingBox())!;
  const mobileNotification = (await notification.boundingBox())!;
  expect(mobileNotification.y + mobileNotification.height).toBeLessThanOrEqual(mobileHeading.y);
  expect(mobileHeading.y + mobileHeading.height).toBeLessThanOrEqual(mobileContext.y);
  await notification.click();
  await expect(header.getByText("工作机已暂停推送，仍可撤销已有设备。", { exact: true })).toBeVisible();
  const panel = (await header.locator(".pwa-notification-panel").boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(320);

  await notification.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktopHeading = (await heading.boundingBox())!;
  const desktopBadge = (await badge.boundingBox())!;
  const desktopNotification = (await notification.boundingBox())!;
  expect(desktopHeading.x + desktopHeading.width).toBeLessThan(desktopBadge.x);
  expect(desktopBadge.x + desktopBadge.width).toBeLessThan(desktopNotification.x);
});

test("iOS 输入聚焦后工作区跟随键盘造成的视口偏移", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  const taskId = await createDeliveredTask(request, "键盘布局测试");
  await page.goto(`${origin}/?task=${taskId}`);
  const instruction = input(page);
  await instruction.fill("键盘打开时继续输入");
  await expect(instruction).toBeFocused();
  await expect(instruction).toHaveCSS("font-size", "16px");

  const edges = () => page.evaluate(() => {
    const workspace = document.querySelector(".workspace-shell")!.getBoundingClientRect();
    const composer = document.querySelector(".task-workspace .composer-dock")!.getBoundingClientRect();
    return { top: workspace.top, bottom: workspace.bottom, composerBottom: composer.bottom };
  });

  await setVisualViewport(page, "resize", 490, 0);
  await expect.poll(edges).toEqual({ top: 0, bottom: 490, composerBottom: 490 });
  await setVisualViewport(page, "scroll", 490, 160);
  await expect.poll(edges, { timeout: 1500 }).toEqual({ top: 160, bottom: 650, composerBottom: 650 });
  await expect(instruction).toBeFocused();
  await expect(instruction).toHaveValue("键盘打开时继续输入");

  await page.getByRole("button", { name: "任务列表", exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const search = sidebar.getByRole("searchbox", { name: "筛选最近任务" });
  await search.focus();
  await expect(search).toHaveCSS("font-size", "16px");
  await expect.poll(async () => {
    const box = await sidebar.boundingBox();
    return box && [box.y, box.y + box.height];
  }).toEqual([184, 650]);
  await search.blur();

  await setVisualViewport(page, "resize", 844, 0);
  await expect.poll(edges).toEqual({ top: 0, bottom: 844, composerBottom: 844 });

  await setVisualViewport(page, "resize", 420, 80, 1.5);
  await expect.poll(edges).toEqual({ top: 0, bottom: 844, composerBottom: 844 });
});

for (const name of ["本机历史", "项目管理"]) {
  test(`iOS 键盘打开时${name}的操作留在可视视口`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    await page.goto(`${origin}/?new`);
    await page.getByRole("button", { name: "任务列表", exact: true }).click();
    await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("button", { name, exact: true }).click();
    const dialog = page.getByRole("dialog", { name, exact: true });
    const history = name === "本机历史";
    if (!history) await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
    const field = history ? dialog.getByRole("searchbox", { name: "历史关键词" })
      : dialog.getByRole("textbox", { name: "工作目录" });
    await expect(field).toBeFocused();

    const action = history ? dialog.getByRole("button", { name: "下一页", exact: true })
      : dialog.getByRole("button", { name: "保存项目", exact: true });
    const layout = () => action.evaluate(control => {
      const box = control.closest("dialog")!.getBoundingClientRect();
      const action = control.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, actionFits: action.top >= box.top && action.bottom <= box.bottom };
    });
    await expect.poll(layout).toEqual({ top: 0, bottom: 844, actionFits: true });
    await setVisualViewport(page, "resize", 490, 0);
    await expect.poll(layout).toEqual({ top: 0, bottom: 490, actionFits: true });

    await page.evaluate(() => {
      document.body.style.minHeight = "1500px";
      window.scrollTo(0, 90);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(90);
    await setVisualViewport(page, "scroll", 490, 160);
    await expect.poll(layout).toEqual({ top: 160, bottom: 650, actionFits: true });
    await expect(field).toBeFocused();

    await page.evaluate(() => window.scrollTo(0, 0));
    await setVisualViewport(page, "resize", 844, 0);
    await expect.poll(layout).toEqual({ top: 0, bottom: 844, actionFits: true });
  });
}

test("视口事件按帧合并，页面滚动后浮层仍贴合锚点", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const taskId = await createDeliveredTask(request, "浮层布局测试");
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: { model: null, reasoning: null } }));
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(input(page)).toBeVisible();
  const layoutReads = await page.evaluate(async () => {
    const viewport = window.visualViewport!;
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
    let reads = 0;
    let height = 490;
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true, get() { reads++; return clientHeight.call(this); },
    });
    Object.defineProperties(viewport, {
      height: { configurable: true, get: () => height },
      offsetTop: { configurable: true, value: 0 },
      pageTop: { configurable: true, get: () => window.scrollY },
    });
    document.body.style.minHeight = "1500px";
    try {
      for (let i = 0; i < 120; i++) {
        height = i % 2 === 0 ? 491 : 490;
        viewport.dispatchEvent(new Event("resize"));
      }
      const synchronous = reads;
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { synchronous, inFrame: reads - synchronous };
    } finally {
      Reflect.deleteProperty(document.documentElement, "clientHeight");
    }
  });
  expect(layoutReads).toEqual({ synchronous: 0, inFrame: 1 });
  await expect(page.locator(".workspace-shell")).toHaveCSS("height", "490px");
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  await expect(page.getByRole("group", { name: "模型与推理设置" })).toBeVisible();
  const edges = () => page.evaluate(() => ({
    scroll: window.scrollY,
    shellTop: document.querySelector(".workspace-shell")!.getBoundingClientRect().top,
    gap: Math.min(document.querySelector(".model-picker-toggle")!.getBoundingClientRect().top,
      document.querySelector(".composer-input textarea")!.getBoundingClientRect().top) -
      document.querySelector(".model-picker-panel")!.getBoundingClientRect().bottom,
  }));
  await expect.poll(edges).toEqual({ scroll: 0, shellTop: 0, gap: 6 });
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(edges).toEqual({ scroll: 120, shellTop: 0, gap: 6 });
});

async function expectPickerLayout(group: Locator, width: number) {
  const layout = await group.evaluate(strip => {
    const items = [...strip.querySelectorAll("button")].map(button => button.getBoundingClientRect());
    return {
      rows: new Set(items.map(item => item.top)).size,
      shortestButton: Math.min(...items.map(item => item.height)),
      overflow: strip.scrollWidth > strip.clientWidth,
      horizontalScroll: getComputedStyle(strip).overflowX,
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth,
    };
  });
  expect(layout.pageOverflow).toBe(false);
  if (width <= 390) {
    expect(layout).toMatchObject({ rows: 1, overflow: true, horizontalScroll: "auto" });
    expect(layout.shortestButton).toBeGreaterThanOrEqual(44);
    await group.evaluate(strip => { strip.scrollLeft = strip.scrollWidth; });
    await expect.poll(() => group.evaluate(strip => strip.scrollLeft)).toBeGreaterThan(0);
  } else {
    expect(layout.overflow).toBe(false);
  }
}

async function taskAssignments(request: APIRequestContext, taskId: string) {
  return (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).assignments;
}

async function addRound(request: APIRequestContext, taskId: string,
  fields: { instruction: string; sessionId?: string; resumeFromAssignmentId?: string }, state = "succeeded") {
  const response = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() }, data: { toolId, ...fields },
  });
  expect(response.status()).toBe(201);
  const { assignmentId } = await response.json();
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).state).toBe(state);
  return assignmentId;
}

test("任务侧栏区分历史交付、执行中和未查看的派发结果", async ({ page, request }) => {
  const objective = "验证任务状态提示";
  const taskId = await createDeliveredTask(request, objective);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const taskLink = sidebar.getByRole("link", { name: new RegExp(`^${objective}`) });
  const indicator = taskLink.locator(".task-status-dot");
  const openOverview = () => sidebar.getByRole("link", { name: "总览", exact: true }).click();
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

  await page.goto(`${origin}/?new`);
  await expect(taskLink).toBeVisible();
  await expect(indicator).toHaveCount(0);

  await addRound(request, taskId, { instruction: "等待会话交付" }, "running");
  await refresh();
  await expect(taskLink).toHaveAccessibleName(/执行中/);
  await expect(indicator).toHaveCSS("animation-name", "spin");
  await expect(indicator).toHaveCSS("border-right-color", "rgba(0, 0, 0, 0)");
  await openOverview();
  await expect(indicator).toHaveClass("task-status-dot running");

  sessionDelivery.resolve();
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).state).toBe("succeeded");
  await refresh();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
  await page.reload();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
  await indicator.click();
  await expect(page).toHaveURL(new RegExp(`\\?task=${taskId}`));
  await expect(taskLink).toHaveAccessibleName(/已交付/);
  await expect(indicator).toHaveCount(0);

  await addRound(request, taskId, { instruction: "固定材料复审失败" }, "failed");
  await refresh();
  await expect(indicator).toHaveClass("task-status-dot failed");
  await openOverview();
  await expect(indicator).toHaveClass("task-status-dot failed");
  await page.locator(".workspace-overview .overview-task-link").filter({ hasText: objective }).click();
  await expect(taskLink).toHaveAccessibleName(/失败/);
  await expect(indicator).toHaveCount(0);
  await page.reload();
  await expect(taskLink).toHaveAccessibleName(/失败/);
  await expect(indicator).toHaveCount(0);

  await addRound(request, taskId, { instruction: "快速交付的新一轮" });
  await refresh();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
});

test("已有任务默认续最近的可恢复会话，新任务默认新会话", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 first-session");
  const taskApi = `${origin}/api/tasks/${taskId}`;
  const recent = await addRound(request, taskId, { instruction: "验证默认续聊 latest-session" });
  const invalid = await addRound(request, taskId, { instruction: "验证默认续聊 invalid-session" });
  const database = new DatabaseSync(join(directory, "tasks.sqlite"));
  try {
    expect(database.prepare("UPDATE assignment_sessions SET scope = ? WHERE assignment_id = ?")
      .run("old-tool-config", invalid).changes).toBe(1);
  } finally {
    database.close();
  }
  await addRound(request, taskId, { instruction: "这次交付没有会话 ID" });
  await page.goto(`${origin}/?task=${taskId}`);
  const instruction = input(page);
  await instruction.fill("沿用刚才的上下文");
  await instruction.press("Control+Enter");
  await expect(instruction).toHaveValue("沿用刚才的上下文\n");
  await page.keyboard.insertText("继续补充");
  expect(await instruction.evaluate(element => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const allowed = element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    return allowed;
  })).toBe(true);
  const received = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url() === `${taskApi}/assignments/recent`);
  await instruction.press("Enter");
  const response = await received;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: recent, toolId });
  await expect.poll(() => receivedPrompts.at(-1)).toBe("沿用刚才的上下文\n继续补充");
  await expect(input(page)).toHaveValue("");

  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await expect(sessionMode(page)).toHaveValue("new");
  await sessionMode(page).selectOption("recent");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await input(page).fill("验证默认续聊 fresh-session");
  const freshReceipt = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url() === `${taskApi}/assignments`);
  await send(page).click();
  const freshResponse = await freshReceipt;
  expect(freshResponse.status()).toBe(201);
  expect(freshResponse.request().postDataJSON()).not.toHaveProperty("resumeFromAssignmentId");
  await expect.poll(async () => {
    const task = await (await request.get(taskApi)).json();
    return task.assignments.at(-1).sessionId;
  }).toBe("fresh-session");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();

  await page.goto(`${origin}/?new`);
  await expect(sessionMode(page)).toHaveValue("new");
  await expect(send(page)).toBeEnabled();
});

test("不同会话执行中等待目标交付，原会话执行中可继续排队", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 session-a");
  const round = await addRound(request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("继续当前会话");
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();
  await input(page).press("Enter");
  await expect(input(page)).toHaveValue("继续当前会话");
  expect(await taskAssignments(request, taskId)).toHaveLength(2);

  sessionDelivery.resolve();
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).sessionId).toBe("session-b");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(input(page)).toHaveValue("继续当前会话");
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(resume).toBeEnabled();
  const posted = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  expect((await posted).postDataJSON()).toMatchObject({ resumeFromAssignmentId: round });
  await expect(input(page)).toHaveValue("");
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).state).toBe("succeeded");

  sessionDelivery = Promise.withResolvers<void>();
  await addRound(request, taskId, { instruction: "等待会话交付", resumeFromAssignmentId: round }, "running");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(resume).toHaveAttribute("data-state", "running");
  await expect(resume).toBeEnabled();
  await page.mouse.move(0, 0);
  await expect(resume).toHaveCSS("background-color", "rgb(237, 187, 140)");
  await resume.hover();
  await expect(resume).toHaveCSS("background-color", "rgb(245, 205, 169)");
  await input(page).fill("在相同会话排队下一轮");
  const queued = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  expect((await queued).status()).toBe(201);
  expect((await taskAssignments(request, taskId)).at(-1).state).toBe("queued");
});

test("当前任务和新建任务选择已有会话时显示该会话的运行状态", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 session-a");
  await addRound(request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "session-a", title: "空闲会话" }, { sessionId: "session-b", title: "运行中会话" }],
  } }));
  const sessions = page.getByRole("combobox", { name: "已有会话", exact: true });
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  for (const route of [`?task=${taskId}`, "?new"]) {
    await page.goto(`${origin}/${route}`);
    await sessionMode(page).selectOption("existing");
    await sessions.selectOption("session-b");
    await expect(resume).toHaveAttribute("data-state", "running");
    await expect(resume).toBeEnabled();
    await sessions.selectOption("session-a");
    await expect(resume).toHaveAttribute("data-state", "ready");
  }
});

test("较早会话仍在执行时，任务显示执行中且可以续较新的交付", async ({ page, request }) => {
  const objective = "验证默认续聊 first-session";
  const taskId = await createDeliveredTask(request, objective);
  await addRound(request, taskId, { instruction: "等待会话交付", sessionId: "first-session" }, "running");
  const latest = await addRound(request, taskId, { instruction: "验证默认续聊 latest-session" });
  await page.goto(`${origin}/?task=${taskId}`);

  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await expect(sidebar.getByRole("link", { name: new RegExp(`^${objective}`) })).toHaveAccessibleName(/执行中/);
  await expect(page.locator(".workspace-meta")).toContainText("执行中");
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(resume).toHaveAttribute("data-state", "ready");
  await input(page).fill("继续已交付的会话");
  await expect(resume).toBeEnabled();
  const posted = page.waitForRequest(request => request.method() === "POST" &&
    request.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  expect((await posted).postDataJSON()).toMatchObject({ resumeFromAssignmentId: latest });
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).state).toBe("succeeded");
});

test("总览和工作机队列能定位跨任务的会话占用派发", async ({ page, request }) => {
  const source = await createDeliveredTask(request, "占用会话的任务");
  const target = await createDeliveredTask(request, "等待同一会话的任务");
  const active = await addRound(request, source, { instruction: "等待会话交付", sessionId: "shared-session" }, "running");
  await addRound(request, target, { instruction: "等待另一任务释放会话", sessionId: "shared-session" }, "queued");
  const href = `/?task=${source}#assignment-${active}`;

  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const row = overview.getByRole("listitem").filter({ hasText: "等待同一会话的任务" });
  await expect(row).toContainText("等待同一会话 · 占用派发执行中");
  const blocker = row.getByRole("link", { name: "查看占用派发" });
  await expect(blocker).toHaveAttribute("href", href);
  await blocker.click();
  await expect(page).toHaveURL(origin + href);
  await expect(page.locator(`#assignment-${active}`)).toBeVisible();

  await page.getByText(/工作机队列 · 1 条等待/).click();
  const queued = page.getByRole("list", { name: "工作机队列" }).getByRole("listitem")
    .filter({ hasText: "等待另一任务释放会话" });
  await expect(queued).toContainText("等待同一会话 · 占用派发执行中");
  await expect(queued.getByRole("link", { name: "查看占用派发" })).toHaveAttribute("href", href);
});

test("总览沿用旧工作机的待核对链接并打开折叠派发的核对表单", async ({ page, request }) => {
  const source = await createDeliveredTask(request, "验证默认续聊 old-session");
  const [old] = await taskAssignments(request, source);
  for (let index = 0; index < 24; index++) await addRound(request, source, { instruction: `较新的派发 ${index + 1}` });
  const target = await createDeliveredTask(request, "等待旧派发完成核对");
  using db = new DatabaseSync(join(directory, "tasks.sqlite"));
  db.prepare("DELETE FROM results WHERE assignment_id = ?").run(old.assignmentId);
  db.prepare("UPDATE assignments SET state = 'needs_check', error = ?, execution_session_id = ? WHERE id = ?")
    .run("原进程待核对", "old-session", old.assignmentId);
  await addRound(request, target, { instruction: "旧版应保留待核对阻塞", sessionId: "old-session" }, "queued");

  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const row = overview.getByRole("listitem").filter({ hasText: "等待旧派发完成核对" });
  await expect(row).toContainText("等待同一会话 · 占用派发待核对");
  await row.getByRole("link", { name: "查看阻塞此派发的待核对记录" }).click();
  await expect(page).toHaveURL(`${origin}/?task=${source}#assignment-${old.assignmentId}`);
  const original = page.locator(`#assignment-${old.assignmentId}`);
  await expect(original.getByRole("checkbox", { name: "已在工作机核对旧执行及其写操作均已停止" })).toBeVisible();
  await expect(original.getByRole("textbox", { name: "核对备注" })).toBeVisible();
});

test("待核对队列翻页后，核对数量不变也会刷新当前页", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "待核对分页");
  using db = new DatabaseSync(join(directory, "tasks.sqlite"));
  const insert = db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state)
    VALUES (?, ?, ?, ?, 'needs_check')`);
  for (let index = 1; index <= 13; index++) insert.run(`check-${index}`, taskId, toolId, `第 ${index} 条核对`);

  await page.goto(`${origin}/?new`);
  await page.getByText("工作机队列 · 0 条等待 · 13 条待核对").click();
  const queue = page.getByRole("list", { name: "工作机队列" });
  await expect(queue.getByRole("listitem")).toHaveCount(12);
  await page.getByRole("button", { name: "下一批待核对派发" }).click();
  await expect(queue.getByRole("link", { name: /第 13 条核对/ })).toBeVisible();
  db.exec("UPDATE assignments SET state = 'interrupted' WHERE id = 'check-13'");
  insert.run("check-14", taskId, toolId, "第 14 条核对");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(queue.getByRole("link", { name: /第 14 条核对/ })).toBeVisible();
  await expect(queue.getByRole("link", { name: /第 13 条核对/ })).toHaveCount(0);
});

for (const deniedRead of ["工作机信息", "任务状态"]) {
  test(`${deniedRead}失去访问后清除侧栏队列和原任务快照`, async ({ page, request }) => {
    const title = "工作机详情中的已交付任务";
    const taskId = await createDeliveredTask(request, title);
    using db = new DatabaseSync(join(directory, "tasks.sqlite"));
    db.prepare("INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, 'needs_check')")
      .run(randomUUID(), taskId, toolId, "权限变更前的核对记录");
    let status = 200;
    let statusDenied = false;
    await page.route(url => url.pathname === "/api/bootstrap", route => status === 200 ? route.continue() :
      route.fulfill({ status, json: { error: status === 403 ? "工作机访问已撤销" : "连接暂时中断" } }));
    await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, route => statusDenied
      ? route.fulfill({ status: 403, json: { error: "工作机访问已撤销" } }) : route.continue());
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));

    await page.goto(`${origin}/?task=${taskId}`);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const recent = sidebar.getByRole("link", { name: new RegExp(title) });
    await expect(recent).toBeVisible();
    await sidebar.getByText(/工作机队列 · 0 条等待/).click();
    const queue = sidebar.getByRole("list", { name: "工作机队列" });
    await expect(queue).toContainText("权限变更前的核对记录");

    status = 503;
    await refresh();
    await expect(sidebar.getByText(/上次同步.*当前任务状态未知/)).toBeVisible();
    await expect(queue).toContainText("权限变更前的核对记录");
    const deniedPath = deniedRead === "工作机信息" ? "/api/bootstrap" : `/api/tasks/${taskId}/status`;
    const denied = page.waitForResponse(response => response.status() === 403 && new URL(response.url()).pathname === deniedPath);
    if (deniedRead === "工作机信息") status = 403;
    else statusDenied = true;
    await refresh();
    await denied;
    await expect(queue).toHaveCount(0);
    await expect(recent).toHaveCount(0);
    await expect(page.getByRole("heading", { name: title, exact: true })).toHaveCount(0);

    status = 503;
    await refresh();
    await expect(page.getByText("连接暂时中断", { exact: true })).toBeVisible();
    await expect(recent).toHaveCount(0);
    status = 200;
    statusDenied = false;
    await refresh();
    await expect(recent).toBeVisible();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  });
}

test("其他窗口已切换会话时，旧页面的默认续聊保留草稿且不入队", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 session-a");
  const original = (await taskAssignments(request, taskId))[0];
  await page.goto(`${origin}/?task=${taskId}`);
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(resume).toBeEnabled();
  await input(page).fill("这条草稿需要先核对目标");

  const latest = await addRound(request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  const conflict = await posted;
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).errorCode).toBe("AUTO_RESUME_STALE");
  await expect(page.getByRole("alert")).toContainText("原请求仍待核对");
  await expect(input(page)).toHaveValue("这条草稿需要先核对目标");
  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toContainText("受理状态未知");
  await pending.getByRole("button", { name: "核对回执", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("暂未找到回执");
  await expect(pending).toContainText("受理状态未知");
  await Promise.all([
    page.waitForEvent("dialog").then(dialog => dialog.accept()),
    pending.getByRole("button", { name: "结束核对", exact: true }).click(),
  ]);
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(input(page)).toHaveValue("这条草稿需要先核对目标");
  expect(await taskAssignments(request, taskId)).toHaveLength(2);

  sessionDelivery.resolve();
  await expect.poll(async () => (await taskAssignments(request, taskId)).at(-1).state).toBe("succeeded");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator(`#assignment-${latest}`).getByText("查看正式原文", { exact: true }).click();
  await expect(page.locator(`#assignment-${latest} pre.result`)).toBeVisible();
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();
  await page.getByRole("button", { name: "继续最新会话", exact: true }).click();
  const latestResult = (await taskAssignments(request, taskId)).at(-1).result.resultId;
  await expect(page.locator("#dispatch .composer-source").getByRole("link")).toHaveAttribute("href", `#result-${latestResult}`);
  await page.locator(`#assignment-${original.assignmentId}`).getByRole("button", { name: "继续此会话", exact: true }).click();
  const explicit = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments`));
  await resume.click();
  const accepted = await explicit;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: original.assignmentId });
  expect(accepted.request().postDataJSON()).not.toHaveProperty("expectedTaskVersion");
});

test("其他窗口恢复项目后，无需重新打开任务即可默认续聊", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 restored-session");
  const projectPath = `${origin}/api/project-management/projects/${projectId}`;
  const archive = (archived: boolean) => request.post(projectPath, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived },
  });
  expect((await archive(true)).status()).toBe(200);
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(page.getByText("项目已归档。恢复项目后可继续派发。", { exact: false })).toBeVisible();
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();
  expect((await archive(false)).status()).toBe(200);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
});

test("只改变续聊资格修订号也会刷新当前任务", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 restored-scope");
  const path = `/api/tasks/${taskId}`;
  let eligible = false;
  await page.route(url => url.pathname === path || url.pathname === `${path}/status`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: {
      ...data, resumeRevision: eligible ? "available" : "unavailable",
      ...(data.assignments && { assignments: data.assignments.map(item => ({ ...item, canResume: eligible })) }),
    } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(page.getByRole("status").filter({ hasText: "暂无可续会话" })).toBeVisible();
  await input(page).fill("保留正在编辑的草稿");
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();

  eligible = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await expect(input(page)).toHaveValue("保留正在编辑的草稿");
  // Finish intercepted polls before the fixture closes the HTTP server.
  await page.unrouteAll({ behavior: "wait" });
});

for (const failure of [
  { status: 404, json: { error: "旧工作机暂不提供默认续聊" } },
  { status: 409, json: { error: "续聊资格暂时变化", errorCode: "AUTO_RESUME_STALE" } },
  { status: 400, json: { error: "工具暂不可用", errorCode: "DISPATCH_REJECTED" } },
  { status: 503, json: { error: "工作机服务处理失败", errorCode: "AUTO_RESUME_UNVERIFIED" } },
]) {
  test(`默认续聊重试返回 ${failure.status} 时保留原键，迟到回执可继续核对`, async ({ page, request }) => {
    const taskId = await createDeliveredTask(request, "验证默认续聊 pending-session");
    const path = `/api/tasks/${taskId}/assignments/recent`;
    const original = Promise.withResolvers<{ key: string; body: object }>();
    let posts = 0;
    await page.route(url => url.pathname === path, route => {
      if (++posts === 1) {
        original.resolve({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
        return route.abort("timedout");
      }
      return route.fulfill(failure);
    });

    await page.goto(`${origin}/?task=${taskId}`);
    await input(page).fill("核对迟到的续聊回执");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const pending = page.getByRole("region", { name: "待核对提交" });
    await expect(pending).toContainText("受理状态未知");
    await pending.getByRole("button", { name: "重试原请求" }).click();
    await expect(page.getByRole("alert")).toContainText("原请求仍待核对");
    if (failure.status === 503) await expect(page.getByRole("alert")).toContainText("暂时无法确认会话恢复能力");
    await expect(pending).toContainText("受理状态未知");
    await expect(page.locator("#dispatch .send-button")).toBeDisabled();

    const delayed = await original.promise;
    const accepted = await request.post(origin + path, { headers: { "Idempotency-Key": delayed.key }, data: delayed.body });
    expect(accepted.status()).toBe(201);
    await pending.getByRole("button", { name: "核对回执" }).click();
    await expect(pending).toHaveCount(0);
    await expect(input(page)).toHaveValue("");
    expect(await taskAssignments(request, taskId)).toHaveLength(2);
  });
}

for (const outcome of ["回执丢失", "首发拒绝前收到回执", "首发拒绝后收到回执"]) {
  test(`另一标签页同键重试已受理（${outcome}）时，首发页仍可核对`, async ({ page, request }) => {
    const taskId = await createDeliveredTask(request, "验证默认续聊 shared-session");
    const url = `${origin}/?task=${taskId}`;
    const path = `/api/tasks/${taskId}/assignments/recent`;
    const firstKey = Promise.withResolvers<string>();
    const releaseFirst = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<{ key: string; status: number }>();
    const releaseRetry = Promise.withResolvers<void>();
    const second = await page.context().newPage();
    try {
      await page.route(url => url.pathname === path, async route => {
        firstKey.resolve(route.request().headers()["idempotency-key"]);
        await releaseFirst.promise;
        await route.fulfill({ status: 404, json: { error: "旧工作机暂不提供默认续聊" } });
      });
      await second.route(url => url.pathname === path, async route => {
        const response = await route.fetch();
        retried.resolve({ key: route.request().headers()["idempotency-key"], status: response.status() });
        if (outcome === "回执丢失") await route.abort("connectionreset");
        else {
          if (outcome === "首发拒绝后收到回执") await releaseRetry.promise;
          await route.fulfill({ response });
        }
      });
      await page.goto(url);
      await input(page).fill("两个标签页共用同一次派发");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      const key = await firstKey.promise;

      await second.goto(url);
      const secondPending = second.getByRole("region", { name: "待核对提交" });
      await secondPending.getByRole("button", { name: "重试原请求", exact: true }).click();
      expect(await retried.promise).toEqual({ key, status: 201 });
      if (outcome === "首发拒绝前收到回执") await expect(secondPending).toHaveCount(0);

      releaseFirst.resolve();
      const firstPending = page.getByRole("region", { name: "待核对提交" });
      await expect(page.getByRole("alert")).toContainText("原请求仍待核对");
      releaseRetry.resolve();
      if (outcome === "回执丢失") await expect(secondPending).toContainText("受理状态未知");
      else await expect(secondPending).toHaveCount(0);
      await expect(firstPending).toContainText("受理状态未知");
      await expect(input(page)).toHaveValue("两个标签页共用同一次派发");
      await expect(page.locator("#dispatch .send-button")).toBeDisabled();

      await firstPending.getByRole("button", { name: "核对回执", exact: true }).click();
      await expect(firstPending).toHaveCount(0);
      await expect(secondPending).toHaveCount(0);
      await expect(input(page)).toHaveValue("");
      expect(await taskAssignments(request, taskId)).toHaveLength(2);
    } finally {
      releaseFirst.resolve();
      releaseRetry.resolve();
      await second.close();
    }
  });
}

test("切回最近会话后跟随新交付，移除交接恢复之前的会话方式", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 session-a");
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await sessionMode(page).selectOption("recent");

  const round = await addRound(request, taskId, { instruction: "验证默认续聊 session-b" });
  const latest = (await taskAssignments(request, taskId)).at(-1);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const source = page.locator("#dispatch .composer-source").getByRole("link");
  await expect(source).toHaveAttribute("href", `#result-${latest.result.resultId}`);
  const handoff = page.locator(`#assignment-${round}`).getByRole("button", { name: "用此结果交接", exact: true });
  const remove = page.locator("#dispatch").getByRole("button", { name: "移除", exact: true });
  await handoff.click();
  await remove.click();
  await expect(source).toHaveAttribute("href", `#result-${latest.result.resultId}`);

  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await handoff.click();
  await remove.click();
  await expect(sessionMode(page)).toHaveValue("new");
});

test("任务页独立显示并停止并行派发，保留下一轮草稿", async ({ page, request }) => {
  const active = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "等待手动停止" },
  });
  expect(active.status()).toBe(201);
  const { taskId, assignmentId } = await active.json();

  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  await input(page).fill("保留下一轮草稿");
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();
  await input(page).press("Enter");
  await sessionMode(page).selectOption("new");
  await expect(send(page)).toBeEnabled();
  await expect(send(page)).toHaveAttribute("data-state", "ready");
  const otherId = await addRound(request, taskId, { instruction: "等待会话交付" }, "running");
  const other = page.locator(`#assignment-${otherId}`);
  await expect(assignment.getByText("首条派发的实时输出", { exact: true })).toBeVisible();
  await expect(other.getByText("另一会话的实时输出", { exact: true })).toBeVisible();
  await assignment.getByRole("button", { name: "停止执行", exact: true }).click();

  await expect(assignment.getByText("已手动停止执行", { exact: true })).toBeVisible();
  await expect(assignment.getByRole("button", { name: "停止执行", exact: true })).toHaveCount(0);
  await expect(assignment.getByText("未执行", { exact: true })).toHaveCount(0);
  await expect(other.getByRole("button", { name: "停止执行", exact: true })).toBeVisible();
  await expect(other.getByText("另一会话的实时输出", { exact: true })).toBeVisible();
  await expect(input(page)).toHaveValue("保留下一轮草稿");
  await expect(send(page)).toHaveAttribute("data-state", "ready");
  expect((await taskAssignments(request, taskId)).map(item => item.state)).toEqual(["interrupted", "running"]);
});

test(timelineTestName, async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 820 });
  const first = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "实时消息顺序" },
  });
  expect(first.status()).toBe(201);
  const { taskId, assignmentId } = await first.json();
  const eventsPath = `/api/tasks/${taskId}/events`;
  let connections = 0;
  await page.route(`**${eventsPath}`, route => {
    if (++connections === 1) return route.fulfill({ status: 503, json: { error: "模拟 SSE 断开" } });
    return route.continue();
  });
  const eventResponse = page.waitForResponse(response => new URL(response.url()).pathname === eventsPath && response.ok());
  await page.goto(`${origin}/?task=${taskId}`);
  expect((await eventResponse).headers()["content-type"]).toContain("text/event-stream");
  expect(connections).toBe(2);

  const second = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId: "alternate", instruction: "另一工具并行输出" },
  });
  expect(second.status()).toBe(201);
  const other = page.locator(`#assignment-${(await second.json()).assignmentId}`);
  const original = page.locator(`#assignment-${assignmentId}`);
  await expect(original).toContainText(/先检查入口。.*读取.*再核对返回值。.*独立说明。/s);
  await expect(other.getByText("第二栏实时答复。", { exact: true })).toBeVisible();
  await expect.poll(async () => {
    const [firstBox, secondBox] = await Promise.all([original.boundingBox(), other.boundingBox()]);
    return Boolean(firstBox && secondBox && secondBox.x >= firstBox.x + firstBox.width - 1);
  }).toBe(true);

  sessionDelivery.resolve();
  await expect.poll(async () => (await taskAssignments(request, taskId)).map(item => item.state))
    .toEqual(["succeeded", "succeeded"]);
  await expect(original.getByText("独立说明。", { exact: true })).toBeVisible();

  await page.goto(`${origin}/?task=${taskId}&live=poll`);
  await expect(original.getByText("独立说明。", { exact: true })).toBeVisible();
  await expect(original.getByText("先检查入口。再核对返回值。", { exact: true })).toBeVisible();
  await expect(other.getByText("第二栏实时答复。", { exact: true })).toBeVisible();
  expect(connections).toBe(2);
  const showUsage = original.getByRole("button", { name: "本轮信息" });
  await showUsage.focus();
  await showUsage.press("Enter");
  const usage = page.getByRole("dialog", { name: "本轮信息" });
  await expect(usage).toContainText("上下文占用");
  await page.keyboard.press("Escape");
  await expect(usage).toBeHidden();
  await showUsage.hover();
  await expect(usage).toBeVisible();
  await page.keyboard.press("Escape");
  const selectAcrossMessages = () => original.locator("pre.result").evaluateAll(([firstPart, lastPart]) => {
    const range = document.createRange();
    range.setStart(firstPart.firstChild!, 6);
    range.setEnd(lastPart.firstChild!, 2);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await selectAcrossMessages();
  const more = original.getByRole("button", { name: "导出与分享" });
  await more.focus();
  await more.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "复制选段交接材料" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await selectAcrossMessages();
  await original.getByRole("button", { name: "引用选段", exact: true }).click();
  await expect(page.locator("#dispatch .source-preview")).toHaveText("再核对返回值。独立");

  await original.getByRole("button", { name: "继续此会话", exact: true }).click();
  const contextRing = page.locator(".composer-toolbar .composer-submit").getByRole("button", { name: "上下文占用 6%" });
  const contextDetails = page.getByRole("dialog", { name: "上下文占用" });
  await expect(contextRing).toBeVisible();
  await expect(contextRing.locator(".composer-context-ring")).toHaveCSS("width", "12px");
  await expect(contextDetails).toBeHidden();
  await contextRing.hover();
  await expect(contextDetails).toContainText("512 / 8,192 token");
  await input(page).hover();
  await expect(contextDetails).toBeHidden();
  await contextRing.focus();
  await page.keyboard.press("Enter");
  await expect(contextDetails).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(contextDetails).toBeHidden();
  await expect(contextRing).toBeFocused();

  await page.setViewportSize({ width: 320, height: 820 });
  await expect(contextRing).toBeInViewport();
  expect(await original.getByRole("group", { name: "回复操作" }).evaluate(element => {
    const bar = element.getBoundingClientRect();
    const buttons = Array.from(element.querySelectorAll("button"), button => button.getBoundingClientRect());
    return buttons.length >= 5 && buttons.every(button =>
      button.top === buttons[0].top && button.left >= bar.left && button.right <= bar.right);
  })).toBe(true);
  const columns = page.getByLabel("并行会话", { exact: true });
  await expect(columns).toHaveCSS("overflow-x", "auto");
  expect(await columns.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  await columns.evaluate(element => { element.scrollLeft = element.scrollWidth; });
  expect(await columns.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);
});

for (const prompt of [activityOnlyPrompt, activityAfterTextPrompt, longReplyPrompt]) {
  test(`轮询后${prompt}`, async ({ page, request }) => {
    const response = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction: prompt },
    });
    expect(response.status()).toBe(201);
    const { taskId, assignmentId } = await response.json();
    const statusResponse = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === `/api/tasks/${taskId}/status` && url.searchParams.has("liveParts") && response.ok();
    });
    await page.goto(`${origin}/?task=${taskId}&live=poll`);
    const liveSnapshot = (await (await statusResponse).json()).liveAssignments[0];
    expect(liveSnapshot.partsRevision).toEqual(expect.any(Number));
    expect(liveSnapshot).not.toHaveProperty("preview");
    const assignment = page.locator(`#assignment-${assignmentId}`);
    if (prompt !== longReplyPrompt) {
      await expect(assignment.locator("[data-activity-id]")).toBeVisible();
    } else {
      await expect(assignment.getByText("预览已截断，完成后查看完整结果。")).toBeVisible();
    }
    sessionDelivery.resolve();

    const messages = assignment.locator("pre.result");
    if (prompt === activityOnlyPrompt) {
      await expect(messages).toHaveText(["正式回复已交付。"]);
      await expect(assignment).toContainText(/读取已完成.*正式回复已交付。/s);
    } else if (prompt === activityAfterTextPrompt) {
      await expect(messages).toHaveText(["准备。", "正式回复已交付。"]);
      await expect(assignment).toContainText(/准备。.*读取已完成.*正式回复已交付。/s);
    } else {
      await expect(messages).toHaveText([longReplyText, nextReplyText]);
      await page.reload();
      await expect(messages).toHaveText([longReplyText, nextReplyText]);
    }
    await expect(assignment.getByText("查看正式原文", { exact: true })).toHaveCount(0);
  });
}

test("用量浮层随工作台加载，不单独请求可失败的脚本", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "查看本轮信息");
  let usageRequests = 0;
  await page.route(/\/assets\/message-usage-[^/]+\.js$/, route => {
    usageRequests++;
    return route.abort();
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "本轮信息" }).click();
  await expect(page.getByRole("dialog", { name: "本轮信息" })).toBeVisible();
  await expect(input(page)).toBeVisible();
  expect(usageRequests).toBe(0);
});

test("总览单台在线工作机直达指令，首次进入才加载工作台", async ({ page }) => {
  let contentRequests = 0;
  const content = Promise.withResolvers<void>();
  await page.route(/\/assets\/workstation-content-[^/]+\.js$/, async route => {
    contentRequests++;
    await content.promise;
    await route.continue();
  });

  try {
    await page.goto(origin);
    const overview = page.getByRole("region", { name: "工作机任务总览" });
    await expect(overview.getByRole("button", { name: "本机工作台 在线" })).toBeVisible();
    await expect(page.getByRole("link", { name: "新任务", exact: true })).toHaveAttribute("href", "/?new");
    expect(contentRequests).toBe(0);

    await overview.getByRole("button", { name: "新任务", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/?new`);
    await expect.poll(() => contentRequests).toBeGreaterThan(0);
    await expect(input(page)).toHaveCount(0);
    content.resolve();

    await expect(input(page)).toBeFocused();
    await expect(page.getByRole("group", { name: "工作机", exact: true })
      .getByRole("button", { name: "本机工作台 在线" })).toHaveAttribute("aria-pressed", "true");
  } finally {
    content.resolve();
  }
});

test("工作台分包首次加载失败后可重新加载原任务链接", async ({ page, request }) => {
  const objective = "重新加载后打开的任务";
  const taskId = await createDeliveredTask(request, objective);
  const [assignment] = await taskAssignments(request, taskId);
  const anchor = `result-${assignment.result.resultId}`;
  const taskUrl = `${origin}/?task=${taskId}#${anchor}`;
  const contentPath = /\/assets\/workstation-content-[^/]+\.js$/;
  await page.route(contentPath, route => route.abort());

  await page.goto(taskUrl);
  const failure = page.getByRole("alert").filter({ hasText: "工作台内容加载失败" });
  await expect(failure).toBeVisible();
  await page.unroute(contentPath);
  await failure.getByRole("button", { name: "重新加载", exact: true }).click();

  await expect(failure).toHaveCount(0);
  await expect(page).toHaveURL(taskUrl);
  await expect(page.getByRole("heading", { name: objective, exact: true })).toBeVisible();
  const result = page.locator(`#${anchor}`);
  await expect(result).toBeVisible();
  await expect(result).toContainText("测试结果 1");
});

for (const width of [320, 390, 768, 1280]) {
  test(`选机页和派发栏在 ${width}px 保留平铺按钮与草稿`, async ({ page }) => {
    const instances = Array.from({ length: 6 }, (_, i) => ({ id: `machine-${i + 1}`, name: `测试工作机 ${i + 1}` }));
    await page.setViewportSize({ width, height: 800 });
    await page.route(url => url.pathname === "/", async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
      await route.fulfill({ response, body });
    });
    await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
    await page.route("**/w/*/api/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/w/machine-2/api/overview") {
        await route.fulfill({ status: 502, json: { error: "测试工作机不可达" } });
        return;
      }
      url.pathname = url.pathname.replace(/^\/w\/[^/]+/, "");
      const response = await route.fetch({ url: url.href });
      await route.fulfill({ response });
    });

    await page.goto(origin);
    const overview = page.getByRole("region", { name: "工作机任务总览" });
    await expect(overview.getByRole("button", { name: "测试工作机 6 在线" })).toBeVisible();
    await overview.getByRole("button", { name: /新任务/ }).click();
    const chooser = page.getByRole("group", { name: "工作机", exact: true });
    const unavailable = chooser.getByRole("button", { name: "测试工作机 2 暂不可达" });
    await expect(unavailable).toBeDisabled();
    await expect(unavailable.locator(".workstation-status-dot")).toHaveAttribute("data-state", "offline");
    await expectPickerLayout(chooser, width);

    await page.getByRole("textbox", { name: "任务指令", exact: true }).fill("换工作机时带上这份草稿");
    await chooser.getByRole("button", { name: "测试工作机 6 在线" }).click();
    await expect(page).toHaveURL(`${origin}/w/machine-6/?new`);
    await expect(input(page)).toHaveValue("换工作机时带上这份草稿");
    await expect(input(page)).toBeFocused();
    await expect(chooser.getByRole("button", { name: "测试工作机 6 在线" })).toHaveAttribute("aria-pressed", "true");
    await expectPickerLayout(chooser, width);

    await chooser.getByRole("button", { name: "测试工作机 1 在线" }).click();
    await expect(page).toHaveURL(`${origin}/w/machine-1/?new`);
    await expect(input(page)).toHaveValue("换工作机时带上这份草稿");
  });
}

test("工作机已提交但回执丢失时，核对只读取原回执", async ({ page, request }) => {
  let posts = 0;
  let receipt: { taskId: string; assignmentId: string } | undefined;
  let key: string;
  await page.route("**/api/tasks", async route => {
    posts++;
    key = route.request().headers()["idempotency-key"];
    const response = await route.fetch();
    receipt = await response.json();
    await route.abort("connectionreset");
  });

  await page.goto(`${origin}/?new`);
  await submit(page, "服务已受理但浏览器丢失回执");
  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toContainText("受理状态未知");
  const lookup = page.waitForResponse(response => new URL(response.url()).pathname === `/api/commands/${key}`);
  await pending.getByRole("button", { name: "核对回执" }).click();
  expect(await (await lookup).json()).toEqual(receipt);
  await expect(page).toHaveURL(`${origin}/?task=${receipt?.taskId}`);
  await expect(page.getByRole("heading", { name: "服务已受理但浏览器丢失回执" })).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect.poll(() => executions).toBe(1);
  expect(posts).toBe(1);
  const { tasks } = await (await request.get(`${origin}/api/bootstrap`)).json();
  expect(tasks.map((task: { taskId: string }) => task.taskId)).toEqual([receipt?.taskId]);
});

test("明确未受理时，可以取回草稿且不产生任务", async ({ page, request }) => {
  let posts = 0;
  await page.route("**/api/tasks", async route => {
    posts++;
    // Give the real dispatch handler an obsolete project ID.
    const response = await route.fetch({ postData: { ...route.request().postDataJSON(), projectId: "unregistered" } });
    await route.fulfill({ response });
  });

  const instruction = "被工作机拒绝后仍能取回这份草稿";
  await page.goto(`${origin}/?new`);
  await submit(page, instruction);
  const pending = page.getByRole("region", { name: "待恢复派发" });
  await expect(pending).toContainText("工作机未受理");
  await input(page).fill("");
  await pending.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveValue(instruction);
  await expect(pending).toHaveCount(0);
  const { tasks } = await (await request.get(`${origin}/api/bootstrap`)).json();
  expect(tasks).toHaveLength(0);
  expect(executions).toBe(0);
  expect(posts).toBe(1);
});

test("迟到回执保留当前任务的地址、焦点和草稿，隐藏总览不生成任务卡片", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "返回这条已有任务");

  let releaseReceipt = () => {};
  const delayed = new Promise<void>(resolve => { releaseReceipt = resolve; });
  await page.route("**/api/tasks", async route => {
    const response = await route.fetch();
    await delayed;
    await route.fulfill({ response });
  });

  try {
    await page.goto(origin);
    const overviewCard = page.locator(".workspace-overview .overview-task-link").filter({ hasText: "返回这条已有任务" });
    await overviewCard.click();
    await expect(page.getByRole("heading", { name: "返回这条已有任务" })).toBeVisible();
    const taskUrl = page.url();
    expect(taskUrl).toContain(`?task=${taskId}#`);
    await expect(overviewCard).toHaveCount(0);
    await sessionMode(page).selectOption("new");
    await input(page).fill("这份草稿还没发送");

    await page.getByRole("link", { name: "新任务", exact: true }).click();
    await submit(page, "回执会迟到的新任务");
    await expect(send(page)).toHaveAttribute("aria-busy", "true");
    await expect(send(page)).toBeDisabled();
    await expect.poll(() => executions).toBe(2);
    await page.goBack();
    await expect(page).toHaveURL(taskUrl);
    await expect(input(page)).toHaveValue("这份草稿还没发送");
    await input(page).focus();

    const received = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks" && response.status() === 201);
    releaseReceipt();
    await received;
    await expect(send(page)).toBeEnabled();
    await expect(page).toHaveURL(taskUrl);
    await expect(input(page)).toBeFocused();
    await expect(input(page)).toHaveValue("这份草稿还没发送");
    await expect(overviewCard).toHaveCount(0);

    await page.goBack();
    await expect(overviewCard).toBeFocused();
  } finally {
    releaseReceipt();
  }
});

test("从任务返回总览时保留搜索结果和原有焦点", async ({ page, request }) => {
  await createDeliveredTask(request, "一条可以找到的任务");
  let searches = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/task-history/search" && request.postDataJSON()?.query === "可以找到") searches++;
  });

  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const crossSearch = sidebar.getByRole("button", { name: "跨机搜索" });
  const localHistory = sidebar.getByRole("button", { name: "本机历史" });
  const search = page.getByRole("search", { name: "跨机搜索" })
    .getByRole("searchbox", { name: "搜索任务、指令或结果" });
  await expect(crossSearch).toHaveAttribute("aria-keyshortcuts", "Meta+K Control+K");
  await page.keyboard.press("Control+k");
  await expect(search).toBeFocused();
  await search.fill("可以找到");
  await search.press("Enter");
  const results = page.locator('.workspace-overview [aria-label="搜索结果"]');
  const hit = results.getByRole("link", { name: /一条可以找到的任务/ });
  await hit.click();
  await expect(page.getByRole("heading", { name: "一条可以找到的任务" })).toBeVisible();
  await expect(results).toHaveCount(0);
  await expect(localHistory).toHaveAttribute("aria-keyshortcuts", "Meta+K Control+K");
  await page.keyboard.press("Control+k");
  const history = page.getByRole("dialog", { name: "本机历史" });
  await expect(history.getByRole("searchbox", { name: "历史关键词" })).toBeFocused();
  await history.getByRole("button", { name: "关闭历史" }).click();
  await page.goBack();
  await expect(search).toHaveValue("可以找到");
  await expect(hit).toBeFocused();
  expect(searches).toBe(1);
});

test("总览移动端收起筛选，收起后搜索只使用已应用条件", async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await createDeliveredTask(request, "用于筛选的已交付任务");
  await page.goto(origin);
  const search = page.getByRole("search", { name: "跨机搜索" });
  const toggle = search.getByRole("button", { name: "筛选", exact: true });
  const status = search.getByRole("combobox", { name: "任务状态" });
  const keyword = search.getByRole("searchbox");
  const result = page.getByRole("region", { name: "搜索结果" }).getByRole("link", { name: /用于筛选的已交付任务/ });
  async function submitSearch() {
    const submitted = page.waitForRequest(req => new URL(req.url()).pathname === "/api/task-history/search");
    await search.getByRole("button", { name: "搜索", exact: true }).click();
    return (await submitted).postDataJSON();
  }
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(status).toBeHidden();
  await toggle.click();
  await status.selectOption("failed");
  await toggle.click();
  await keyword.fill("用于筛选");
  expect(await submitSearch()).toEqual({ query: "用于筛选" });
  await expect(result).toBeVisible();

  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(status).toBeVisible();
  await status.selectOption("succeeded");
  expect(await submitSearch()).toEqual({ query: "用于筛选", status: "succeeded" });
  await expect(result).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(toggle).toHaveAccessibleDescription("已交付");
  await toggle.click();
  await expect(status).toHaveValue("succeeded");
  await status.selectOption("failed");
  await toggle.click();
  await expect(status).toBeHidden();
  await keyword.fill("已交付");
  expect(await submitSearch()).toEqual({ query: "已交付", status: "succeeded" });
  await expect(result).toBeVisible();
  await toggle.click();
  await expect(status).toHaveValue("failed");
  expect(await submitSearch()).toEqual({ query: "已交付", status: "failed" });
});

test("跨机项目筛选只搜索项目所在机器并接受空关键词", async ({ page, request }) => {
  await createDeliveredTask(request, "可筛选的历史任务");
  const instances = [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }];
  const queries: { instance: string; input: unknown }[] = [];
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    const [, , instance] = url.pathname.split("/");
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/, "");
    if (url.pathname === "/api/task-history/search") queries.push({ instance, input: route.request().postDataJSON() });
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  await expect(overview.getByRole("button", { name: "工作机 B 在线" })).toBeVisible();
  await overview.getByRole("combobox", { name: "项目和工具所在工作机" }).selectOption({ label: "工作机 A" });
  await overview.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await overview.getByRole("combobox", { name: "任务状态" }).selectOption("succeeded");
  await overview.getByRole("button", { name: "搜索", exact: true }).click();
  const result = overview.getByRole("region", { name: "搜索结果" }).getByRole("link", { name: /可筛选的历史任务/ });
  await expect(result).toHaveCount(1);
  await expect(result).toHaveAttribute("href", /^\/w\/alpha\//);
  expect(queries).toEqual([{ instance: "alpha", input: { query: "", status: "succeeded", projectId } }]);
});

test("历史检索失败后，工作机重连时自动补检", async ({ page, request }) => {
  const title = "重连后找到的历史任务";
  await createDeliveredTask(request, title);
  let offline = false;
  let searches = 0;
  await page.route("**/api/task-history/search", async route => {
    if (++searches === 1) {
      offline = true;
      await route.fulfill({ status: 503, json: { error: "检索连接中断" } });
    } else await route.continue();
  });
  await page.route(url => url.pathname === "/api/overview", async route => {
    if (offline) await route.fulfill({ status: 503, json: { error: "工作机离线" } });
    else await route.continue();
  });
  await page.goto(origin);
  const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果" });
  await search.fill(title);
  await search.press("Enter");
  const results = page.getByRole("region", { name: "搜索结果" });
  await expect(results.getByRole("button", { name: "重试检索" })).toBeVisible();
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(results.getByText("当前范围没有可检索的工作机。")).toBeVisible();
  offline = false;
  await page.evaluate(() => dispatchEvent(new Event("online")));
  await expect(results.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  expect(searches).toBe(2);
});

test("总览只重试选中的工作机并清除失去访问后的旧记录", async ({ page, request }) => {
  const title = "用于检查失联快照的任务";
  await createDeliveredTask(request, title);
  let statusB = 503;
  let held = false;
  let rateLimitedAt = 0;
  let nextReadB = 0;
  const reads = { alpha: 0, beta: 0 };
  const retryStarted = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances: [
    { id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" },
  ] } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    const [, , machine] = url.pathname.split("/") as [string, string, keyof typeof reads];
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/, "");
    if (url.pathname === "/api/overview") {
      reads[machine]++;
      if (machine === "beta") {
        if (held) {
          retryStarted.resolve();
          await releaseRetry.promise;
        }
        if (statusB !== 200) {
          if (statusB === 429) rateLimitedAt = Date.now();
          if (statusB === 503 && rateLimitedAt) nextReadB = Date.now();
          await route.fulfill({
            status: statusB, json: { error: "测试工作机连接状态" },
            ...(statusB === 429 ? { headers: { "Retry-After": "1" } } : {}),
          });
          return;
        }
      }
    }
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  try {
    await page.goto(origin);
    const overview = page.getByRole("region", { name: "工作机任务总览" });
    const unavailable = overview.getByRole("button", { name: "工作机 B 暂不可达" });
    await unavailable.click();
    await expect(overview.getByText("尚未同步。", { exact: true })).toBeVisible();
    const retry = overview.getByRole("button", { name: "重试连接" });
    const before = { ...reads };
    held = true;
    statusB = 200;
    await retry.click();
    await retryStarted.promise;
    await retry.dispatchEvent("click");
    releaseRetry.resolve();
    await expect(overview.getByRole("button", { name: "工作机 B 在线" })).toBeVisible();
    expect(reads).toEqual({ alpha: before.alpha, beta: before.beta + 1 });

    held = false;
    statusB = 429;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(overview.getByRole("button", { name: "工作机 B 请求繁忙" })).toBeVisible();
    const recent = overview.getByRole("region", { name: "最近交付" });
    await expect(recent.getByRole("link", { name: new RegExp(`${title}.*上次状态：已交付.*工作机 B.*上次同步`) }))
      .toBeVisible();

    statusB = 503;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(unavailable).toBeVisible();
    expect(nextReadB - rateLimitedAt).toBeGreaterThanOrEqual(1000);
    if (await unavailable.getAttribute("aria-expanded") !== "true") await unavailable.click();
    await expect(overview.getByText("当前任务状态未知。", { exact: true })).toBeVisible();
    await expect(overview.getByText(`${title} · 上次状态：已交付`, { exact: true })).toBeVisible();
    statusB = 403;
    await retry.click();
    await expect(overview.getByRole("button", { name: "工作机 B 访问受限" })).toBeVisible();
    await expect(overview.getByText(`${title} · 上次状态：已交付`, { exact: true })).toHaveCount(0);
    await expect(overview.getByRole("button", { name: "工作机 A 在线" })).toBeVisible();
  } finally {
    releaseRetry.resolve();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("旧派发正文按需加载并保留原结果深链", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "历史首轮正文");
  const taskUrl = `${origin}/api/tasks/${taskId}`;
  const first = (await (await request.get(taskUrl)).json()).assignments[0];
  for (let round = 1; round <= 24; round++) {
    const result = await request.post(`${taskUrl}/assignments`, { headers: { "Idempotency-Key": randomUUID() },
      data: { toolId, instruction: `长任务的后续轮次 ${round}` } });
    expect(result.status()).toBe(201);
  }
  await expect.poll(async () => (await (await request.get(taskUrl)).json()).assignments.at(-1).state).toBe("succeeded");
  const bodyReads: string[] = [];
  const detailViews: (string | null)[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    const query = url.searchParams;
    if (query.get("view") === "bodies") bodyReads.push(query.get("ids") ?? "");
    else if (url.pathname === `/api/tasks/${taskId}`) detailViews.push(query.get("view"));
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const article = page.locator(`#assignment-${first.assignmentId}`);
  await expect(article.getByText("测试结果 1", { exact: true })).toHaveCount(0);
  const openBody = article.getByRole("button", { name: "读取本轮正文" });
  await openBody.scrollIntoViewIfNeeded();
  await openBody.click();
  await expect(article.getByText("测试结果 1", { exact: true })).toBeVisible();
  expect(bodyReads).toEqual([first.assignmentId]);
  expect(detailViews[0]).toBe("compact");
  await page.goto(`${origin}/?task=${taskId}#result-${first.result.resultId}`);
  await expect(page.locator(`#result-${first.result.resultId}`)).toContainText("测试结果 1");
});

test("重新打开后按需恢复派发设置并保留待重新附加的截图标记", async ({ page }) => {
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("这一条需要恢复派发设置");
  await sessionMode(page).selectOption("existing");
  await page.locator('input[type="file"]').setInputFiles({
    name: "screen.png",
    mimeType: "image/png",
    buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64"),
  });
  await expect(page.getByRole("button", { name: "移除截图" })).toBeVisible();
  await expect.poll(() => page.evaluate(async () => {
    return await new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.open("windrose-text-drafts", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const saved = db.transaction("drafts").objectStore("drafts").get('windrose.dispatch-draft.v2.["project","browser"]');
        saved.onsuccess = () => { db.close(); resolve(saved.result?.some(item => item.dispatch.requireImage) === true); };
        saved.onerror = () => { db.close(); reject(saved.error); };
      };
    });
  })).toBe(true);
  await page.reload();
  await page.getByRole("button", { name: "派发选项" }).click();
  const saved = page.locator(".pwa-draft-version").filter({ hasText: "这一条需要恢复派发设置" });
  await expect(saved).toHaveCount(1);
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await expect(input(page)).toHaveValue("这一条需要恢复派发设置");
  await expect(sessionMode(page)).toHaveValue("existing");
  await expect(page.getByRole("button", { name: "改为纯文字派发" })).toBeVisible();
  await expect(page.locator('button[type="submit"].send-button')).toBeDisabled();
});

test("未输入指令也可恢复修改过的派发设置", async ({ page }) => {
  await page.goto(`${origin}/?new`);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await expect(page.locator(".pwa-draft-version")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await sessionMode(page).selectOption("existing");
  await options.click();
  await expect(page.locator(".pwa-draft-version")).toContainText("派发设置草稿");
  await page.reload();
  await options.click();
  await page.locator(".pwa-draft-version").getByRole("button", { name: "恢复", exact: true }).click();
  await expect(sessionMode(page)).toHaveValue("existing");
  await expect(input(page)).toHaveValue("");
  expect(executions).toBe(0);
});

test("未选项目的草稿转入项目后只保留目标修订，派发后两类草稿一并清理", async ({ page }) => {
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ response, json: { ...bootstrap, projects: [
      ...bootstrap.projects, { ...bootstrap.projects[0], id: "alternate", name: "另一个项目" },
    ] } });
  });
  await page.goto(`${origin}/?new`);
  const options = page.getByRole("button", { name: "派发选项" });
  const project = page.getByRole("combobox", { name: "项目", exact: true });
  const saved = page.locator(".pwa-draft-version");
  await expect(project).toHaveValue("");
  await options.click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("需要转入项目的草稿");
  await options.click();
  await expect(saved).toContainText("含派发设置");
  await page.keyboard.press("Escape");
  await project.selectOption(projectId);
  await expect(input(page)).toHaveValue("需要转入项目的草稿");
  await sessionMode(page).selectOption("existing");
  await sessionMode(page).selectOption("new");
  await options.click();
  await expect(saved).toHaveCount(1);
  await expect(saved).toContainText("含派发设置");
  await page.keyboard.press("Escape");
  await send(page).click();
  await expect(page).toHaveURL(/\?task=/);
  await page.goto(`${origin}/?new`);
  await options.click();
  await expect(saved).toHaveCount(0);
  await page.keyboard.press("Escape");
  await project.selectOption(projectId);
  await options.click();
  await expect(saved).toHaveText([/派发设置草稿/]);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

test("旧审批提醒保留原请求定位且不会批准同轮新请求", async ({ page, request }) => {
  const created = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "等待手动停止" } });
  const { taskId, assignmentId } = await created.json();
  const previous = randomUUID();
  const active = randomUUID();
  let pending = true;
  const submissions: { key: string | undefined; input: unknown }[] = [];
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (pending) for (const item of data.liveAssignments) {
      item.approval = { requestId: active, cwd: "/demo", command: "printf hello",
        requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    }
    await route.fulfill({ response, json: data });
  });
  await page.route(`**/api/assignments/${assignmentId}/approvals/${active}`, async route => {
    submissions.push({ key: route.request().headers()["idempotency-key"], input: route.request().postDataJSON() });
    if (submissions.length === 1) return route.abort();
    pending = false;
    await route.fulfill({ status: 202, json: { taskId, assignmentId, requestId: active } });
  });
  await page.route("**/api/commands/*", route => route.abort());
  const url = `${origin}/?task=${taskId}`;
  await page.goto(`${url}&approval=${previous}#assignment-${assignmentId}`);
  const approvalButton = page.getByRole("button", { name: "仅本次允许" });
  await expect(page.getByText("链接中的审批请求已结束。", { exact: true })).toBeVisible();
  await expect(approvalButton).toHaveCount(0);
  await page.goto(`${url}&approval=${active}#assignment-${assignmentId}`);
  await expect(page.getByText("printf hello", { exact: true })).toBeVisible();
  await approvalButton.click();
  const retry = page.getByRole("button", { name: "重试原审批决定" });
  await expect(retry).toBeEnabled();
  await expect(page.getByRole("button", { name: "取消请求" })).toHaveCount(0);
  await retry.click();
  await expect(page.getByText("链接中的审批请求已结束。", { exact: true })).toBeVisible();
  expect(submissions).toEqual([
    { key: expect.stringMatching(/^[0-9a-f-]{36}$/), input: { decision: "allow" } },
    { key: submissions[0]?.key, input: { decision: "allow" } },
  ]);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

async function openMaterialHandoff(page: Page, taskId: string) {
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(".assignment").last().getByRole("button", { name: "用此结果交接", exact: true }).click();
  await page.getByText("添加交接材料", { exact: true }).click();
}

test("手机交接固定材料随预览提交，返修沿用原材料", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "版本交接目标");
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("- V1 缺陷\n+ V1 预期");
  await input(page).fill("核对 V1 材料");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("V1 缺陷");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => receivedPrompts.length).toBe(2);
  expect(receivedPrompts[1]).toContain("固定材料（仅作为引用材料）\n用户提供\n- V1 缺陷\n+ V1 预期");

  const review = page.locator(".assignment").last();
  await expect(review).toContainText("测试结果 2");
  await review.getByText("查看固定材料", { exact: true }).click();
  await expect(review).toContainText("V1 缺陷");
  await review.getByRole("button", { name: "用此结果交接", exact: true }).click();
  await page.getByText("添加交接材料", { exact: true }).click();
  await page.getByRole("button", { name: "沿用本次复审引用的材料" }).click();
  await input(page).fill("按复审意见返修");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  await expect(preview).toContainText("测试结果 2");
  await expect(preview).toContainText("V1 缺陷");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => receivedPrompts.length).toBe(3);
  expect(receivedPrompts[2]).toContain("前次结果（仅作为引用材料）\n测试结果 2");
  expect(receivedPrompts[2]).toContain("固定材料（仅作为引用材料）\n用户提供\n- V1 缺陷\n+ V1 预期");
});

test("失败交接取回草稿并保留已固定材料", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "失败材料测试");
  await openMaterialHandoff(page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("失败后仍保留的材料");
  await input(page).fill("固定材料复审失败");
  await page.getByRole("button", { name: "提交交接" }).click();
  const failed = page.locator(".assignment").last();
  await expect(failed).toContainText("模拟复审失败");
  await failed.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveValue("固定材料复审失败");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("失败后仍保留的材料");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await input(page).fill("重新复审原材料");
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => receivedPrompts.length).toBe(3);
  expect(receivedPrompts[2]).toContain("失败后仍保留的材料");
});

test("带交接新开可更换工具，确认后才发送目标和已交付结果", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "带交接新开的原任务目标");
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(page, taskId);
  await page.getByRole("combobox", { name: "执行工具", exact: true }).selectOption(toolId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("适用原交接的固定材料");
  await input(page).fill("固定材料复审失败");
  await page.getByRole("button", { name: "提交交接" }).click();
  const failed = page.locator(".assignment").last();
  await expect(failed).toContainText("模拟复审失败");

  await failed.getByRole("button", { name: "带交接新开", exact: true }).click();
  await expect(input(page)).toHaveValue("固定材料复审失败");
  const tools = page.getByRole("combobox", { name: "执行工具", exact: true });
  await expect(tools).toHaveValue(toolId);
  await tools.selectOption("alternate");
  expect(receivedPrompts).toHaveLength(2);
  await input(page).fill("换工具完成本轮");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("带交接新开的原任务目标");
  await expect(preview).toContainText("测试结果 1");
  await expect(preview).toContainText("适用原交接的固定材料");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  const sending = page.waitForRequest(request => request.method() === "POST" &&
    request.url().endsWith("/assignments/material"));
  await page.getByRole("button", { name: "提交交接" }).click();
  expect((await sending).postDataJSON()).toMatchObject({ toolId: "alternate", instruction: "换工具完成本轮" });
  await expect.poll(() => receivedPrompts.length).toBe(3);
  expect(receivedPrompts[2].match(/带交接新开的原任务目标/g)).toHaveLength(1);
  expect(receivedPrompts[2]).toContain("测试结果 1");
  expect(receivedPrompts[2]).toContain("适用原交接的固定材料");
  expect(receivedPrompts[2]).not.toContain("模拟复审失败");
});

test("带交接新开在没有交付结果时仍携带原任务目标", async ({ page, request }) => {
  const objective = "无已交付结果的原目标";
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: `${objective}固定材料复审失败` },
  });
  const { taskId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(".assignment").last();
  await expect(failed).toContainText("模拟复审失败");
  await failed.getByRole("button", { name: "带交接新开", exact: true }).click();
  await expect(input(page)).toHaveValue(`${objective}固定材料复审失败`);
  await expect(page.getByText("会带入原任务目标。", { exact: false })).toBeVisible();
  await input(page).fill("尝试另一种方法");
  await page.getByRole("button", { name: "提交新会话", exact: true }).click();
  await expect.poll(() => receivedPrompts.length).toBe(2);
  expect(receivedPrompts[1]).toBe(`原始目标\n${objective}固定材料复审失败\n\n本次指令\n尝试另一种方法`);
});

async function startLockedForkTask(request: APIRequestContext): Promise<{ taskId: string; assignmentId: string }> {
  const initialResponse = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "original-session", instruction: "在原会话核对失败原因" },
  });
  expect(initialResponse.status()).toBe(201);
  return initialResponse.json();
}

test("分叉续聊从写锁失败卡片确认后提交，回执丢失时只核对原请求", async ({ page, request }) => {
  const { taskId, assignmentId } = await startLockedForkTask(request);
  let posts = 0;
  let key = "";
  let body: unknown;
  let receipt: unknown;
  await page.route("**/assignments/fork", async route => {
    posts++;
    key = route.request().headers()["idempotency-key"];
    body = route.request().postDataJSON();
    const response = await route.fetch();
    expect(response.status()).toBe(201);
    receipt = await response.json();
    await route.abort("connectionreset");
  });

  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(`#assignment-${assignmentId}`);
  await expect(failed).toContainText("原会话被另一个客户端占用");
  await expect(failed.locator(".actions").first().getByRole("button").first()).toHaveText("复制历史并继续");
  await failed.getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await expect(page.getByText("两条会话共用项目目录。", { exact: false })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "执行工具", exact: true })).toBeDisabled();
  await expect(input(page)).toHaveValue("在原会话核对失败原因");
  expect(posts).toBe(0);
  await input(page).fill("在分支核对失败原因");
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toContainText("受理状态未知");
  expect(body).toEqual({ toolId: "codex", instruction: "在分支核对失败原因", forkFromAssignmentId: assignmentId });
  const lookup = page.waitForResponse(response => new URL(response.url()).pathname === `/api/commands/${key}`);
  await pending.getByRole("button", { name: "重试原请求" }).click();
  expect(await (await lookup).json()).toEqual(receipt);
  await expect(pending).toHaveCount(0);
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
  expect(posts).toBe(1);
});

test("分叉续聊已建立的分支时提交所选失败派发", async ({ page, request }) => {
  const { taskId, assignmentId } = await startLockedForkTask(request);
  const forkPath = `${origin}/api/tasks/${taskId}/assignments/fork`;
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(`#assignment-${assignmentId}`)
    .getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await input(page).fill("分支首次指令被拒绝");
  const accepted = page.waitForResponse(response => response.url() === forkPath && response.status() === 201);
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const { assignmentId: failedBranchId } = await (await accepted).json();
  expect(failedBranchId).not.toBe(assignmentId);
  const failedBranch = page.locator(`#assignment-${failedBranchId}`);
  await expect(failedBranch).toContainText("工具未正常交付（refusal）");
  await failedBranch.getByRole("button", { name: "继续已建立的分支", exact: true }).click();
  await expect(input(page)).toHaveValue("分支首次指令被拒绝");
  await input(page).fill("在原分支重新尝试");
  const sending = page.waitForRequest(request => request.url() === forkPath && request.method() === "POST");
  await page.getByRole("button", { name: "发送到分支", exact: true }).click();
  expect((await sending).postDataJSON()).toEqual({
    toolId: "codex", instruction: "在原分支重新尝试", forkFromAssignmentId: failedBranchId,
  });
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
});

test("分叉续聊受理不明且工作机降级时可确认取回原分叉草稿", async ({ page, request }) => {
  const { taskId, assignmentId } = await startLockedForkTask(request);
  const forkKeys: string[] = [];
  let unsupported = false;
  let ordinaryPosts = 0;
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", async route => {
    if (!unsupported) return route.continue();
    const response = await route.fetch();
    const detail = await response.json();
    delete detail.assignments[0].canFork;
    return route.fulfill({ response, json: detail });
  });
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { choices: [{ value: "kept-model", label: "原分叉模型" }] }, reasoning: null, extras: [],
  } }));
  await page.route("**/assignments/fork", async route => {
    forkKeys.push(route.request().headers()["idempotency-key"]);
    if (forkKeys.length === 1) return route.abort("connectionreset");
    if (forkKeys.length > 2) return route.continue();
    unsupported = true;
    await route.fulfill({ status: 404, json: { error: "Not Found" } });
  });
  await page.route("**/assignments", route => {
    if (route.request().method() === "POST") ordinaryPosts++;
    return route.continue();
  });

  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(`#assignment-${assignmentId}`);
  await failed.getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await input(page).fill("分叉请求断网后保留文字");
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("kept-model");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toContainText("受理状态未知");

  await pending.getByRole("button", { name: "重试原请求" }).click();
  await expect(page.getByRole("alert")).toContainText("暂未找到回执");
  await expect(pending).toContainText("受理状态未知");
  await expect(page.getByRole("region", { name: "待恢复派发" })).toHaveCount(0);
  expect(forkKeys).toHaveLength(2);
  expect(forkKeys[1]).toBe(forkKeys[0]);

  const restore = pending.getByRole("button", { name: "取回分叉草稿" });
  await Promise.all([page.waitForEvent("dialog").then(dialog => dialog.dismiss()), restore.click()]);
  await expect(restore).toBeEnabled();
  await Promise.all([
    page.waitForEvent("dialog").then(async dialog => {
      expect(dialog.message()).toContain("原派发可能已受理或执行");
      await dialog.accept();
    }),
    restore.click(),
  ]);
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("原派发的受理状态仍未确认");
  await expect(input(page)).toHaveValue("分叉请求断网后保留文字");
  const restored = page.getByRole("region", { name: "分叉续聊" });
  await expect(restored.getByRole("link")).toHaveAttribute("href", `#assignment-${assignmentId}`);
  await expect(restored.locator('input[name="modelId"]')).toHaveValue("kept-model");
  await expect(restored.getByRole("button", { name: "确认分叉并发送", exact: true })).toBeDisabled();
  await expect(restored.getByText("原分叉来源暂不可用。", { exact: true })).toBeVisible();
  await input(page).fill("工作机恢复后保留已编辑的指令");
  const { version } = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  unsupported = false;
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === `/api/tasks/${taskId}`);
  await restored.getByRole("button", { name: "重新检查分叉来源", exact: true }).click();
  const latest = await (await refreshed).json();
  expect(latest.version).toBe(version);
  expect(latest.assignments[0].canFork).toBe(true);
  await expect(input(page)).toHaveValue("工作机恢复后保留已编辑的指令");
  await expect(restored.locator('input[name="modelId"]')).toHaveValue("kept-model");
  const sending = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/assignments/fork"));
  await restored.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  expect((await sending).postDataJSON()).toEqual({
    toolId: "codex", instruction: "工作机恢复后保留已编辑的指令", forkFromAssignmentId: assignmentId, modelId: "kept-model",
  });
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
  expect(ordinaryPosts).toBe(0);
});

for (const rejection of [
  { label: "旧入口", status: 404, json: { error: "Not Found" } },
  { label: "并发冲突", status: 409, json: { error: "已有分叉派发在执行", errorCode: "FORK_REJECTED" } },
]) test(`分叉续聊遇到${rejection.label}可保留草稿，改用新会话前不会发送普通派发`, async ({ page, request }) => {
  const { taskId, assignmentId } = await startLockedForkTask(request);
  let unsupported = false;
  let ordinaryPosts = 0;
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", async route => {
    if (!unsupported) return route.continue();
    const response = await route.fetch();
    const detail = await response.json();
    delete detail.assignments[0].canFork;
    return route.fulfill({ response, json: detail });
  });
  await page.route("**/assignments/fork", async route => {
    unsupported = true;
    await route.fulfill({ status: rejection.status, json: rejection.json });
  });
  await page.route("**/assignments", route => {
    if (route.request().method() === "POST") ordinaryPosts++;
    return route.continue();
  });

  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(`#assignment-${assignmentId}`);
  await failed.getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await input(page).fill("旧入口拒绝后仍保留这段文字");
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const pending = page.getByRole("region", { name: "待恢复派发" });
  await expect(pending).toContainText("工作机未受理");
  await pending.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveValue("旧入口拒绝后仍保留这段文字");
  await expect(page.getByRole("button", { name: "确认分叉并发送", exact: true })).toBeDisabled();
  expect(ordinaryPosts).toBe(0);
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await expect(input(page)).toHaveValue("旧入口拒绝后仍保留这段文字");
  await expect(send(page)).toBeEnabled();
  expect(ordinaryPosts).toBe(0);
});

test("报告差异同文件片段能按需查看和选择", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "报告差异测试", true);
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(page, taskId);
  await page.getByRole("button", { name: "读取工具报告的差异" }).click();
  await page.getByText("查看片段 2", { exact: true }).click();
  await expect(page.getByText("第二处差异", { exact: true })).toBeVisible();
  await page.getByRole("checkbox", { name: "选入片段 2 · demo.txt" }).check();
  await input(page).fill("审查选中的片段");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("第二处差异");
  await expect(preview).not.toContainText("第一处差异");
  await expect(preview).toContainText("工具报告可能不完整或已截断");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => receivedPrompts.length).toBe(2);
  expect(receivedPrompts[1]).toContain("本轮工具报告 · demo.txt\n第二处差异");
  expect(receivedPrompts[1]).not.toContain("第一处差异");
});

test("报告差异取回后切换来源，不会沿用另一来源的同名候选", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "原候选来源", true);
  const second = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() }, data: { toolId: "codex", instruction: "换源后的候选", collectDiffs: true },
  });
  expect(second.status()).toBe(201);
  await expect.poll(async () => {
    const task = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    return task.assignments[1].state;
  }).toBe("succeeded");

  await page.route("**/assignments/material", route => route.abort("connectionreset"));
  await page.goto(`${origin}/?task=${taskId}`);
  const assignments = page.locator(".assignment");
  await expect(assignments).toHaveCount(2);
  const first = assignments.nth(0);
  const last = assignments.nth(1);
  const resultButton = (assignment: Locator) => assignment.getByRole("button", { name: "用此结果交接", exact: true });
  await resultButton(first).click();
  await page.getByText("添加交接材料", { exact: true }).click();
  await page.getByRole("button", { name: "读取工具报告的差异" }).click();
  await page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" }).check();
  await input(page).fill("已有草稿");
  await page.getByRole("button", { name: "提交交接" }).click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "取回交接草稿" }).click();
  await expect(page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" })).toBeChecked();

  await resultButton(last).click();
  await expect(page.getByText("交接来源已更换。请重新选择材料，或明确移除材料。")).toBeVisible();
  await expect(page.getByRole("button", { name: "提交交接" })).toBeDisabled();
  await page.getByRole("button", { name: "读取工具报告的差异" }).click();
  await expect(page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" }).check();
  await page.getByRole("button", { name: "查看交接内容" }).click();
  await expect(page.getByRole("dialog", { name: "交接内容预览" })).toContainText("另一来源的差异");
});

test("关闭草稿保留时，刷新只核对材料派发回执", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "材料回执测试");
  let submissions = 0;
  await page.route("**/assignments/material", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    return route.abort("connectionreset");
  });
  await openMaterialHandoff(page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("材料原文不得进入本地存储");
  await input(page).fill("派发待核对");
  await page.getByRole("button", { name: "提交交接" }).click();
  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("材料原文不得进入本地存储");
  await page.reload();
  await expect(pending).toBeVisible();
  await expect(pending.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  await pending.getByRole("button", { name: "核对回执" }).click();
  await expect(pending).toContainText("暂未找到回执");
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("原派发可能已受理或执行");
    await dialog.accept();
  });
  await pending.getByRole("button", { name: "取回交接草稿" }).click();
  await expect(input(page)).toHaveValue("派发待核对");
  await expect(page.getByText("原材料正文未保留。请重新输入材料，或明确移除材料。")).toBeVisible();
  await expect(page.getByRole("button", { name: "提交交接" })).toBeDisabled();
  expect(submissions).toBe(1);
});

test("材料派发晚于首次回执查询到达时，仍能核对原提交", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "迟到的材料回执");
  let submissions = 0;
  let original: { url: string; key: string; body: string | null } | undefined;
  await page.route("**/assignments/material", route => {
    const submission = route.request();
    submissions++;
    original = { url: submission.url(), key: submission.headers()["idempotency-key"], body: submission.postData() };
    return route.abort("connectionreset");
  });
  await openMaterialHandoff(page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("原材料");
  await input(page).fill("核对迟到的派发");
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => submissions).toBe(1);
  await page.reload();

  const pending = page.getByRole("region", { name: "待核对提交" });
  const key = original!.key;
  const lookup = () => page.waitForResponse(response => new URL(response.url()).pathname === `/api/commands/${key}`);
  const missing = lookup();
  await pending.getByRole("button", { name: "核对回执" }).click();
  expect((await missing).status()).toBe(404);
  await expect(pending).toContainText("暂未找到回执");
  await expect(page.getByRole("region", { name: "待恢复派发" })).toHaveCount(0);

  // Let the original submission arrive after the first query, with its original key and body.
  const accepted = await request.post(original!.url, {
    headers: { "Idempotency-Key": key, "Content-Type": "application/json" }, data: original!.body!,
  });
  expect(accepted.status()).toBe(201);
  const found = lookup();
  await pending.getByRole("button", { name: "核对回执" }).click();
  expect(await (await found).json()).toEqual(await accepted.json());
  await expect(pending).toHaveCount(0);
  await expect.poll(() => executions).toBe(2);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  expect(detail.assignments).toHaveLength(2);
  expect(submissions).toBe(1);
});

test("会话答复按需预览，换会话后不沿用旧答复", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "会话预览测试");
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "known-session", title: "已保存会话" }, { sessionId: "external-session", title: "外部会话" }],
  } }));
  let previewRequests = 0;
  let delayKnown = false;
  let releaseKnown!: () => void;
  const holdKnown = new Promise<void>(resolve => { releaseKnown = resolve; });
  await page.route("**/api/sessions/preview?**", async route => {
    previewRequests++;
    if (delayKnown && new URL(route.request().url()).searchParams.get("sessionId") === "known-session") {
      const response = await route.fetch();
      await holdKnown;
      await route.fulfill({ response }).catch(() => {});
    } else await route.continue();
  });
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await page.getByRole("combobox", { name: "会话方式", exact: true }).selectOption("existing");
  const list = page.getByRole("combobox", { name: "已有会话", exact: true });
  await list.selectOption("known-session");
  expect(previewRequests).toBe(0);
  await page.getByRole("button", { name: "预览最近答复" }).click();
  await expect(page.getByText("测试结果 1", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "来源派发" })).toBeVisible();
  await list.selectOption("external-session");
  await expect(page.getByText("测试结果 1", { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "预览最近答复" }).click();
  await expect(page.getByText("Windrose 暂无此会话的已保存答复。")).toBeVisible();
  delayKnown = true;
  await list.selectOption("known-session");
  await page.getByRole("button", { name: "预览最近答复" }).click();
  await expect(page.getByText("正在读取最近答复…")).toBeVisible();
  await expect.poll(() => previewRequests).toBe(3);
  await list.selectOption("external-session");
  await page.getByRole("button", { name: "预览最近答复" }).click();
  await expect(page.getByText("Windrose 暂无此会话的已保存答复。")).toBeVisible();
  releaseKnown();
  await expect(page.getByText("测试结果 1", { exact: true })).toHaveCount(0);
  expect(previewRequests).toBe(4);
  expect(executions).toBe(1);

  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "default", choices: [{ value: "requested", label: "测试模型" }] },
    reasoning: { currentValue: "normal", choices: [{ value: "high", label: "高" }] },
  } }));
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "继续此会话", exact: true }).click();
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  const reasoning = page.getByRole("group", { name: "推理强度", exact: true });
  const inheritedReasoning = reasoning.getByRole("radio", { name: "当前", exact: true });
  await expect(inheritedReasoning).toBeVisible();
  await expect(inheritedReasoning).toBeDisabled();
  await expect(inheritedReasoning).toBeChecked();
  await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("requested");
  await expect(reasoning.getByRole("radio", { name: "高", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  await input(page).fill("保留这份指令");
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/?task=${taskId}`);
  await expect(input(page)).toHaveValue("保留这份指令");
  await expect(send(page)).toBeEnabled();
});

test("续聊操作栏显示已知的推理简称与 Fast，弹窗保留完整档位名称", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "验证默认续聊 compact-settings");
  await page.route("**/api/sessions/telemetry?**", route => route.fulfill({ json: {
    modelId: "observed", telemetry: { sessionSettings: {
      source: "ACP", modelId: "observed", reasoningEffort: "xhigh", fastMode: "on",
    } },
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "observed", choices: [{ value: "observed", label: "当前测试模型" }] },
    reasoning: { currentValue: "medium", choices: [
      { value: "medium", label: "中" }, { value: "xhigh", label: "极高" },
    ] },
    extras: [{ id: "fast-mode", currentValue: "off", choices: [
      { value: "off", label: "普通" }, { value: "on", label: "快速" },
    ] }],
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/?task=${taskId}`);
  const toolbar = page.locator(".composer-toolbar");
  const model = toolbar.getByRole("button", { name: /^模型与推理/ });
  await expect(model).toHaveText(/XH ·\s*当前测试模型/);
  await expect(model).toHaveAccessibleName("模型与推理 · 推理 极高 · 当前测试模型");
  await expect(toolbar.getByRole("button", { name: "关闭快速模式", pressed: true })).toBeVisible();

  await model.click();
  const reasoning = page.getByRole("group", { name: "推理强度", exact: true });
  const current = reasoning.getByRole("radio", { name: "当前 · 极高", exact: true });
  await expect(current).toBeChecked();
  await expect(current.locator("..", { hasText: "当前 · XH" })).toBeVisible();
  await expect(reasoning.getByRole("radio", { name: "中", exact: true }).locator("..")).toHaveText("M");
});

test("自选模型目录不改变默认模型标签，桌面操作栏显示派发模式", async ({ page }) => {
  const modelChoices = [{ value: "base", label: "项目默认模型" },
    { value: "chosen", label: "较长的自选模型名称 · 自选模型提供者" }];
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: new URL(route.request().url()).searchParams.get("modelId") ?? "base", choices: modelChoices },
    reasoning: null,
    extras: [{ id: "collaboration_mode", currentValue: "default", choices: [
      { value: "default", label: "常规" }, { value: "plan", label: "计划" },
    ] }, { id: "fast-mode", currentValue: "off", choices: [
      { value: "off", label: "普通" }, { value: "on", label: "快速" }, { value: "turbo", label: "极速" },
    ] }],
  } }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const toolbar = page.locator(".composer-toolbar");
  const trigger = toolbar.getByRole("button", { name: /^模型与推理/ });
  await trigger.click();
  const model = page.getByRole("combobox", { name: "模型", exact: true });
  const defaultOption = model.locator("option[value='']");
  await expect(defaultOption).toHaveText("默认 · 项目默认模型");
  await model.selectOption("chosen");
  await expect(page.getByRole("combobox", { name: "协作模式" })).toBeVisible();
  await expect(defaultOption).toHaveText("默认");
  await page.getByRole("combobox", { name: "协作模式" }).selectOption("plan");
  await page.getByRole("combobox", { name: "速度档" }).selectOption("turbo");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  for (const label of ["协作模式 计划", "速度 极速"]) {
    const option = trigger.getByText(label);
    await expect(option).toBeVisible();
    expect(await option.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }

  await trigger.click();
  await model.selectOption("");
  await expect(defaultOption).toHaveText("默认 · 项目默认模型");
  await expect(trigger).toContainText("项目默认模型");
});

const touchLayoutTest = test.extend({ hasTouch: true });
touchLayoutTest("窄屏取回缺少截图的草稿后仍可点击派发选项", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "恢复截图草稿布局");
  const instruction = "固定材料复审失败";
  const assignmentId = await addRound(request, taskId, { instruction }, "failed");
  const db = new DatabaseSync(join(directory, "tasks.sqlite"));
  try {
    db.prepare(`INSERT INTO input_images (id, project_id, name, mime_type, byte_length, expires_at, assignment_id)
      VALUES (?, ?, 'screen.png', 'image/png', 1, ?, ?)`).run(randomUUID(), projectId, Date.now() + 60_000, assignmentId);
  } finally {
    db.close();
  }
  await page.setViewportSize({ width: 280, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "取回派发草稿", exact: true }).click();
  await expect(input(page)).toHaveValue(instruction);
  const textOnly = page.getByRole("button", { name: "改为纯文字派发" });
  await expect(textOnly).toBeVisible();
  const options = page.getByRole("button", { name: "派发选项", exact: true });
  const panel = page.getByRole("group", { name: "派发选项" });
  for (const width of [280, 300, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const optionBox = (await options.boundingBox())!;
    const textOnlyBox = (await textOnly.boundingBox())!;
    const overlap = optionBox.x < textOnlyBox.x + textOnlyBox.width &&
      textOnlyBox.x < optionBox.x + optionBox.width &&
      optionBox.y < textOnlyBox.y + textOnlyBox.height &&
      textOnlyBox.y < optionBox.y + optionBox.height;
    expect(overlap).toBe(false);
    await options.click();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
  await textOnly.click();
  await expect(textOnly).toBeHidden();
});

test("桌面侧栏在分隔线右侧调宽并放行组合键", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?new`);
  const handle = page.getByRole("separator", { name: "调整任务侧栏宽度" });
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await expect(handle).toHaveAttribute("aria-valuenow", "264");
  const sidebarBounds = (await sidebar.boundingBox())!;
  const handleBounds = (await handle.boundingBox())!;
  expect(handleBounds.x).toBe(sidebarBounds.x + sidebarBounds.width);

  await handle.focus();
  for (const key of ["Alt+ArrowLeft", "Control+ArrowLeft", "Meta+ArrowLeft", "Shift+ArrowLeft"]) {
    await page.keyboard.press(key);
    await expect(handle).toHaveAttribute("aria-valuenow", "264");
  }
  await page.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "280");
});

test("切换页面时侧栏筛选持续生效且导航位置稳定", async ({ page, request }) => {
  const taskId = await createDeliveredTask(request, "ALPHA 侧栏筛选任务");
  await createDeliveredTask(request, "另一条侧栏任务");
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/tasks", async route => {
    const response = await route.fetch({ postData: { ...route.request().postDataJSON(), projectId: "unregistered" } });
    await route.fulfill({ response });
  });

  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const filter = sidebar.getByRole("searchbox", { name: "筛选最近任务" });
  const match = sidebar.getByRole("link", { name: /^ALPHA 侧栏筛选任务/ });
  const other = sidebar.getByRole("link", { name: /^另一条侧栏任务/ });
  const position = () => sidebar.evaluate(element => {
    const filter = element.querySelector(".task-search");
    const scroll = element.querySelector(".sidebar-scroll")!;
    return [filter?.getBoundingClientRect().top, scroll.getBoundingClientRect().top];
  });

  await page.goto(`${origin}/?new`);
  await expect(other).toBeVisible();
  await submit(page, "待恢复的侧栏测试派发");
  await expect(page.getByRole("region", { name: "待恢复派发" })).toBeVisible();
  await filter.fill(" alpha ");
  await expect(match).toBeVisible();
  await expect(other).toHaveCount(0);
  const initialPosition = await position();

  await sidebar.getByRole("link", { name: "总览", exact: true }).click();
  await expect(match).toBeVisible();
  await expect(other).toHaveCount(0);
  await expect(page.getByRole("main").getByRole("link", { name: /^另一条侧栏任务/ })).toBeVisible();
  const shortcut = sidebar.locator(".sidebar-scroll").getByRole("link", { name: /恢复派发草稿/ });
  await expect(shortcut).toHaveAttribute("href", "/?new#pending-recovery");
  await expect(filter).toHaveValue(" alpha ");
  expect(await position()).toEqual(initialPosition);

  await sidebar.getByRole("link", { name: "工具", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/?tools`);
  expect(await position()).toEqual(initialPosition);
  await match.click();
  await expect(page).toHaveURL(`${origin}/?task=${taskId}`);
  await expect(filter).toHaveValue(" alpha ");
  expect(await position()).toEqual(initialPosition);

  await sidebar.getByRole("link", { name: "总览", exact: true }).click();
  await filter.fill("无匹配任务");
  await expect(sidebar.getByText("没有匹配的任务")).toBeVisible();
  await filter.clear();
  await expect(other).toBeVisible();
  await shortcut.click();
  await expect(page).toHaveURL(`${origin}/?new#pending-recovery`);
  await expect(page.getByRole("region", { name: "待恢复派发" })).toBeVisible();
});

for (const width of [320, 390, 768, 1280]) {
  const layoutTest = width <= 390 ? touchLayoutTest : test;
  layoutTest(`在 ${width}px 打开派发浮层时保持输入、提交和阅读位置`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 });
    const taskId = await createDeliveredTask(request, "浮层布局测试");
    const pendingModel = Promise.withResolvers<void>();
    const pendingFiles = Promise.withResolvers<void>();
    let firstModelRequest = true;
    await page.route("**/api/tool-options?**", async route => {
      if (new URL(route.request().url()).searchParams.has("prefetch")) {
        return route.fulfill({ status: 503, json: { error: "后台预取不可用" } });
      }
      if (firstModelRequest) {
        firstModelRequest = false;
        await pendingModel.promise;
        return route.fulfill({ status: 422, json: { error: "模型选项测试错误" } });
      }
      return route.fulfill({ json: {
        model: { currentValue: "default", choices: [{ value: "requested", label: "测试模型" }] },
        reasoning: { currentValue: "normal", choices: [{ value: "high", label: "高" }] },
        extras: [{ id: "fast-mode", currentValue: "off", choices: [
          { value: "off", label: "普通" }, { value: "on", label: "快速" },
        ] }],
      } });
    });
    await page.route("**/api/projects/*/files?**", async route => {
      await pendingFiles.promise;
      return route.fulfill({ json: {
        entries: Array.from({ length: 36 }, (_, index) => ({ kind: "file", path: `src/file-${index}.ts` })),
      } });
    });
    await page.goto(`${origin}/?task=${taskId}`);
    const instruction = input(page);
    const draft = "请检查这里的实现";
    await instruction.fill(draft);
    await instruction.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(3, 5));
    const records = page.getByRole("region", { name: "派发记录" });
    const scroll = records.locator("xpath=ancestor::div[contains(@class,'workspace-scroll')]");
    await scroll.evaluate(element => { element.scrollTop = Math.round(element.scrollHeight / 2); });
    const measure = () => page.evaluate(() => {
      const rect = (selector: string) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return [box.x, box.y, box.width, box.height].map(value => Math.round(value * 10) / 10);
      };
      return {
        instruction: rect("textarea[name=instruction]"),
        submit: rect("#dispatch .send-button"),
        readingAnchor: rect(".assignment pre.result").slice(0, 2),
        scroll: document.querySelector(".workspace-scroll")!.scrollTop,
        pageScroll: window.scrollY,
      };
    });
    const baseline = await measure();
    expect(baseline.scroll).toBeGreaterThan(0);
    expect(baseline.instruction[3]).toBeLessThanOrEqual(54);
    const measureToolbar = () => page.locator(".composer-toolbar").evaluate(element => {
      const bar = element.getBoundingClientRect();
      const controls = [...element.querySelectorAll("button, select")].map(control => control.getBoundingClientRect());
      const add = element.querySelector(".prompt-add")!.getBoundingClientRect();
      const submit = element.querySelector(".send-button")!.getBoundingClientRect();
      return {
        height: bar.height,
        panelWidth: element.closest(".dispatch-form")!.clientWidth,
        rows: new Set(controls.map(control => control.top)).size,
        fits: controls.every(control => control.left >= bar.left && control.right <= bar.right),
        shortest: Math.min(...controls.map(control => control.height)),
        aligned: add.top === submit.top && add.left < submit.left,
      };
    });
    const toolbar = await measureToolbar();
    expect(toolbar).toMatchObject({ fits: true, aligned: true });
    expect(toolbar.rows).toBe(toolbar.panelWidth > 350 ? 1 : 2);
    expect(toolbar.height).toBeLessThanOrEqual(toolbar.panelWidth > 350 ? 57 : 106);
    expect(toolbar.shortest).toBeGreaterThanOrEqual(width <= 390 ? 44 : 34);
    await expect(send(page)).toHaveText("");
    await expect(send(page).locator("svg")).toHaveCount(1);
    await expect(instruction).toHaveAttribute("data-slot", "input-group-control");
    await expect(send(page)).toHaveAttribute("data-slot", "button");
    const stable = async () => { expect(await measure()).toEqual(baseline); };

    const model = page.getByRole("button", { name: /^模型与推理/ });
    const modelPanel = page.getByRole("group", { name: "模型与推理设置" });
    const modelOpensAbove = async () => {
      const panel = await modelPanel.boundingBox();
      const trigger = await model.boundingBox();
      const textarea = await instruction.boundingBox();
      expect(panel!.y + panel!.height).toBeLessThan(trigger!.y);
      expect(panel!.y + panel!.height).toBeLessThanOrEqual(textarea!.y);
    };
    await model.click();
    try {
      await expect(page.getByText("正在读取可用选项…", { exact: true })).toBeVisible();
      await modelOpensAbove();
      await stable();
    } finally {
      pendingModel.resolve();
    }
    await expect(page.getByText("模型选项测试错误", { exact: true })).toBeVisible();
    await stable();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "模型", exact: true })).toBeVisible();
    await modelOpensAbove();
    await stable();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("combobox", { name: "模型", exact: true })).toBeHidden();
    await expect(model).toBeFocused();
    await stable();

    const options = page.getByRole("button", { name: "派发选项" });
    const optionsPanel = page.getByRole("group", { name: "派发选项" });
    await options.click();
    await expect(optionsPanel.getByRole("checkbox", { name: "保留文本草稿" })).toBeVisible();
    await stable();
    await page.keyboard.press("Escape");
    await expect(optionsPanel).toBeHidden();
    await expect(options).toBeFocused();

    const add = page.getByRole("button", { name: "添加输入", exact: true });
    const reference = page.getByRole("menuitem", { name: "引用项目文件", exact: true });
    await add.focus();
    await add.press("Enter");
    await expect(reference).toBeVisible();
    await stable();
    await page.keyboard.press("Escape");
    await expect(reference).toBeHidden();
    await expect(add).toBeFocused();
    await stable();

    await add.click();
    await reference.click();
    const candidates = page.getByRole("listbox", { name: "项目文件候选" });
    try {
      await expect(page.getByText("正在读取项目文件…", { exact: true })).toBeVisible();
      await stable();
    } finally {
      pendingFiles.resolve();
    }
    await expect(candidates.getByRole("option", { name: "src/file-35.ts" })).toBeAttached();
    await expect(instruction).toHaveValue(draft);
    await stable();
    await page.keyboard.press("Escape");
    await expect(candidates).toBeHidden();
    await expect(instruction).toHaveValue(draft);
    expect(await instruction.evaluate((element: HTMLTextAreaElement) =>
      [element.selectionStart, element.selectionEnd])).toEqual([3, 5]);
    await stable();

    if (width === 390) {
      await add.click();
      await reference.click();
      await candidates.getByRole("option", { name: "src/file-0.ts", exact: true }).click();
      await expect(instruction).toHaveValue("请检查 src/file-0.ts 的实现");
      await expect(candidates).toBeHidden();

      await instruction.fill("引用 @");
      await expect(candidates.getByRole("option", { name: "src/file-0.ts", exact: true })).toBeVisible();
      await instruction.press("Enter");
      await expect(instruction).toHaveValue("引用 src/file-0.ts");
      await expect(candidates).toBeHidden();

      await instruction.fill("核对 @");
      await expect(candidates).toBeVisible();
      await expect(instruction).toBeFocused();
      await instruction.press("Escape");
      await expect(candidates).toBeHidden();
      await expect(instruction).toHaveValue("核对 @");

      await page.setViewportSize({ width: 320, height: 800 });
      await model.click();
      await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("requested");
      await page.getByRole("group", { name: "推理强度", exact: true }).getByRole("radio", { name: "高", exact: true }).check();
      await expect(modelOpensAbove).toPass({ timeout: 2_000 });
      const enableFast = page.getByRole("button", { name: "开启快速模式", exact: true });
      const disableFast = page.locator(".composer-toolbar").getByRole("button", { name: "关闭快速模式", pressed: true });
      await enableFast.click();
      await expect(modelPanel).toBeHidden();
      await expect(disableFast).toBeVisible();
      await disableFast.click();
      await expect(disableFast).toBeHidden();
      await model.click();
      await enableFast.click();
      const configuredToolbar = await measureToolbar();
      expect(configuredToolbar).toMatchObject({ rows: 2, fits: true, aligned: true });
      expect(configuredToolbar.height).toBeLessThanOrEqual(106);
      expect(configuredToolbar.shortest).toBeGreaterThanOrEqual(44);
      await expect(model).toHaveText(/H ·\s*测试模型/);
      await expect(model).toHaveAccessibleName("模型与推理 · 推理 高 · 测试模型");
      await page.setViewportSize({ width: 1280, height: 800 });
      const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
      await sidebar.getByRole("link", { name: "工具", exact: true }).click();
      await expect(page).toHaveURL(`${origin}/?tools`);
      await sidebar.getByRole("link", { name: /^浮层布局测试/ }).click();
      await expect(model).toHaveAccessibleName("模型与推理 · 推理 高 · 测试模型");
      await expect(disableFast).toBeVisible();
      await page.setViewportSize({ width, height: 800 });
      await sessionMode(page).selectOption("new");
      const accepted = page.waitForResponse(response =>
        response.request().method() === "POST" && response.url().endsWith(`/api/tasks/${taskId}/assignments`));
      await send(page).click();
      const response = await accepted;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        modelId: "requested", reasoningEffort: "high", sessionOptions: { "fast-mode": "on" },
      });

      await page.goto(`${origin}/?new`);
      const project = page.getByRole("combobox", { name: "项目", exact: true });
      const tool = page.getByRole("combobox", { name: "执行工具", exact: true });
      await project.selectOption(projectId);
      for (const viewportWidth of [320, 1280, width]) {
        await page.setViewportSize({ width: viewportWidth, height: 800 });
        const projectBounds = (await project.boundingBox())!;
        const toolBounds = (await tool.boundingBox())!;
        const editorBounds = (await instruction.boundingBox())!;
        expect(projectBounds.y).toBe(toolBounds.y);
        expect(projectBounds.x + projectBounds.width).toBeLessThan(toolBounds.x);
        expect(toolBounds.x + toolBounds.width).toBeLessThan(editorBounds.x + editorBounds.width);
        expect(projectBounds.width + toolBounds.width).toBeLessThan(editorBounds.width / (viewportWidth >= 1280 ? 2 : 1));
      }
      await model.click();
      await expect(modelPanel).toBeVisible();
      await modelOpensAbove();
    }
  });
}
