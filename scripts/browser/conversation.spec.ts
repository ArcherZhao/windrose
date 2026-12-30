import { appendQueuedMessage, queuedMessageFor } from "./queued-append-helpers.ts";
import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { activityAfterTextPrompt, activityAfterTruncationPrompt, activityOnlyPrompt, betweenRepliesPrompt, failedLongReplyPrompt, interleavedLongReplyPrompt, interleavedMarkdownPrompt, longReplyPrompt, longReplyText, markdownImageUrl, markdownReplyPrompt, markdownResult,
  nextReplyText, projectId, repeatedFootnotePrompt, toolId, test } from "./fixtures.ts";
import { addRound, chooseSessionMode, createDeliveredTask, input, isBoundRequest, mockTaskEvents, openPendingNotice, openSessionMenu, readTaskSnapshot, send, sessionSwitch, taskAssignments } from "./helpers.ts";

const timelineTest = test.extend({ workstationMode: "timeline" });
const switchToolTest = test.extend({ workstationMode: "switch-tool" });
const handoffTest = test.extend({ workstationMode: "handoff" });
const forkTest = test.extend({ workstationMode: "fork" });
const diffCandidatesTest = test.extend({ workstationMode: "diff-candidates" });
const markdownScriptPath = /\/dispatch-markdown-[^/]+\.js$/;

timelineTest("实时预览和正式结果渲染 Markdown，原文选段保留标记", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  let imageRequests = 0;
  await page.route(markdownImageUrl, route => {
    imageRequests++;
    return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>' });
  });
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: markdownReplyPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  await expect(assignment.getByRole("heading", { name: "Markdown 标题" })).toBeVisible();
  await expect(assignment.locator('[data-streamdown="strong"]')).toHaveText("粗体");
  await expect(assignment.getByRole("listitem")).toHaveText("条目");
  await expect(assignment.locator("pre code")).toContainText("const answer = 42;");
  await expect(assignment.getByText("查看正式原文")).toHaveCount(0);
  const website = assignment.getByText("测试网站", { exact: true });
  await expect(website).toHaveCSS("display", "inline");
  await expect(website).toHaveCSS("padding", "0px");
  await expect(website).toHaveCSS("border-top-width", "0px");
  await expect(website).toHaveCSS("text-decoration-line", "underline");
  await website.hover();
  await expect(website).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const showImage = assignment.getByRole("button", { name: "加载图片：测试图" });
  await expect(showImage).toBeVisible();
  await expect(assignment.getByRole("img", { name: "测试图" })).toHaveCount(0);
  expect(imageRequests).toBe(0);
  const requestedImage = page.waitForRequest(markdownImageUrl);
  await showImage.click();
  expect((await requestedImage).resourceType()).toBe("image");
  await expect(assignment.getByRole("img", { name: "测试图" })).toBeVisible();

  workstation.releaseDelivery();
  await expect(assignment.getByRole("heading", { name: "正式交付" })).toBeVisible();
  await page.reload();
  await expect(assignment.getByRole("heading", { name: "正式交付" })).toBeVisible();
  await expect(assignment.getByText("过程消息", { exact: true })).toHaveCount(0);
  await expect(assignment.locator("pre code")).toContainText("const answer = 42;");
  await expect(website).toHaveCSS("display", "inline");
  await expect(showImage).toBeVisible();
  expect(imageRequests).toBe(1);

  await assignment.getByText("查看正式原文", { exact: true }).click();
  const original = assignment.locator("pre.result");
  await expect(original).toBeVisible();
  expect(await original.textContent()).toBe(markdownResult);
  await original.evaluate(element => {
    const text = element.firstChild!;
    const start = text.textContent!.indexOf("**粗体**");
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + "**粗体**".length);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const quote = page.getByRole("toolbar").getByRole("button", { name: "引用选段", exact: true });
  await expect(quote).toBeEnabled();
  await quote.click();
  await expect(page.locator("#dispatch .source-preview")).toHaveText("**粗体**");
});

timelineTest("结果选段浮动栏在选区旁显示，可引用和复制 Markdown 文案", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 1320, height: 860 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => sessionStorage.setItem("selected-copy", text) },
    });
  });
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: markdownReplyPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  workstation.releaseDelivery();
  const assignment = page.locator(`#assignment-${assignmentId}`);
  await expect(assignment.getByRole("heading", { name: "正式交付" })).toBeVisible();
  const text = assignment.getByText("粗体", { exact: true });
  const selectText = async () => {
    await text.scrollIntoViewIfNeeded();
    await text.evaluate(element => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
  };

  const toolbar = page.getByRole("toolbar").filter({ has: page.getByRole("button", { name: "引用选段", exact: true }) });
  await expect(toolbar).toBeHidden();
  await text.scrollIntoViewIfNeeded();
  const beforeSelection = await text.boundingBox();
  await selectText();
  await expect(toolbar).toBeVisible();
  await expect(toolbar).toHaveCSS("position", /^(absolute|fixed)$/);
  const [selectedBounds, toolbarBounds] = await Promise.all([text.boundingBox(), toolbar.boundingBox()]);
  expect(selectedBounds).not.toBeNull();
  expect(toolbarBounds).not.toBeNull();
  expect(selectedBounds).toEqual(beforeSelection);
  expect(toolbarBounds!.x).toBeLessThan(selectedBounds!.x + selectedBounds!.width);
  expect(toolbarBounds!.x + toolbarBounds!.width).toBeGreaterThan(selectedBounds!.x);
  expect(Math.min(
    Math.abs(toolbarBounds!.y + toolbarBounds!.height - selectedBounds!.y),
    Math.abs(toolbarBounds!.y - selectedBounds!.y - selectedBounds!.height),
  )).toBeLessThan(24);
  const quote = toolbar.getByRole("button", { name: "引用选段", exact: true });
  const copy = toolbar.getByRole("button", { name: "复制", exact: true });
  await expect(quote).toBeEnabled();
  await copy.click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("selected-copy"))).toBe("粗体");

  await input(page).fill("原任务草稿");
  await selectText();
  await quote.click();
  await expect(input(page)).toContainText("原任务草稿");
  await expect(input(page)).toContainText("粗体");
  await expect(toolbar).toBeHidden();
});

timelineTest("工具活动穿插同一消息时，正式 Markdown 与刷新后相同", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: interleavedMarkdownPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  const activities = assignment.locator("[data-activity-id]");
  await expect(activities).toHaveText([/读取已完成/, /编辑已完成/]);
  await expect(activities.first()).toBeVisible();
  workstation.releaseDelivery();
  const markdown = assignment.locator('[id^="result-"] .message-markdown');
  const verifyMarkdown = async () => {
    await expect(markdown).toHaveCount(1);
    await expect(markdown.getByRole("heading", { name: "正式交付" })).toBeVisible();
    await expect(markdown.locator('[data-streamdown="strong"]')).toHaveText("粗体");
    await expect(markdown.locator("pre code")).toContainText("const answer = 42;");
  };
  await verifyMarkdown();
  const process = assignment.getByText("过程消息", { exact: true });
  await expect(process).toBeVisible();
  await expect(activities.first()).toBeHidden();
  await process.click();
  await expect(activities).toHaveText([/读取已完成/, /编辑已完成/]);
  await expect(activities.first()).toBeVisible();
  await process.click();
  await expect(activities.first()).toBeHidden();
  await assignment.getByRole("button", { name: "本轮信息" }).click();
  await expect(page.getByRole("dialog", { name: "本轮信息" }).locator(".collaboration-turn-meta")).toContainText(/开始于.*结束于.*总耗时/s);
  await page.reload();
  await verifyMarkdown();
  await expect(process).toBeVisible();
  await expect(activities).toHaveCount(0);
  await process.click();
  await expect(activities).toHaveText([/读取已完成/, /编辑已完成/]);
  await verifyMarkdown();
});

test("首次打开已完成的任务也能展开过程消息", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  workstation.releaseDelivery();
  const taskId = await createDeliveredTask(origin, request, activityOnlyPrompt);
  await page.goto(`${origin}/?task=${taskId}`);

  const assignment = page.locator(".assignment");
  const process = assignment.locator(".message-process");
  const summary = process.locator("summary");
  const activity = assignment.locator("[data-activity-id]");
  await expect(assignment.getByText("正式回复已交付。", { exact: true })).toBeVisible();
  await expect(summary).toHaveText("过程消息");
  await expect(process).not.toHaveAttribute("open", "");
  await expect(activity).toHaveCount(0);
  await summary.click();
  await expect(activity).toBeVisible();
  await expect(activity).toHaveText(/读取已完成/);
  await summary.click();
  await expect(activity).toHaveCount(0);
});

test("失败后展开截断预览时提示本轮已截断", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: failedLongReplyPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("failed");
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  await expect(assignment.getByText("模拟回复中断", { exact: true })).toBeVisible();
  await assignment.getByText("过程消息", { exact: true }).click();
  await expect(assignment.getByText("本轮预览已截断。", { exact: true })).toBeVisible();
  await expect(assignment.getByText("查看正式原文", { exact: true })).toHaveCount(0);
});

test("成功后展开被工具活动打断的长预览时提示截断", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, interleavedLongReplyPrompt);
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(".assignment");
  const process = assignment.locator(".message-process");
  await expect(assignment.getByText("正式交付结束。", { exact: true })).toBeVisible();
  await expect(process.getByText("本轮预览已截断。", { exact: true })).toHaveCount(0);
  await process.locator("summary").click();
  await expect(process.getByText("准备。", { exact: true })).toBeVisible();
  await expect(process.locator("[data-activity-id]")).toHaveText(/读取已完成/);
  await expect(process.getByText("本轮预览已截断。", { exact: true })).toBeVisible();
  await expect(assignment.getByText("正式交付结束。", { exact: true })).toBeVisible();
});

test("截断后的活动单独展示，保留完整正式回复顺序", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, activityAfterTruncationPrompt);
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(".assignment");
  const process = assignment.locator(".message-process");
  await expect(assignment.getByText(nextReplyText, { exact: true })).toBeVisible();
  await process.locator("summary").click();
  await expect(process.locator("[data-activity-id]")).toHaveText(/读取已完成/);
  await expect(process.getByText("本轮预览已截断。", { exact: true })).toBeVisible();
  const result = assignment.locator('[id^="result-"]');
  await expect(result.locator("[data-activity-id]")).toHaveCount(0);
  await expect(result.locator("[data-message-part]").last()).toHaveText(nextReplyText);
});

timelineTest("展开过程时工具活动仍在两条正式回复之间", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: betweenRepliesPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  const activity = assignment.locator("[data-activity-id]");
  await expect(activity).toBeVisible();
  workstation.releaseDelivery();
  const process = assignment.getByText("过程消息", { exact: true });
  const messages = assignment.locator("[data-message-part]");
  await expect(process).toBeVisible();
  await expect(activity).toHaveCount(0);
  await expect(messages).toHaveText(["第一条正式回复。", "第二条正式回复。"]);
  const first = await messages.first().elementHandle();
  await process.click();
  await expect(assignment.locator("[data-message-part], [data-activity-id]"))
    .toHaveText(["第一条正式回复。", /读取已完成/, "第二条正式回复。"]);
  await process.click();
  await expect(activity).toHaveCount(0);
  expect(await first?.evaluate(node => node.isConnected)).toBe(true);
});

test("同名 Markdown 脚注和返链只在各自回复内跳转", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, repeatedFootnotePrompt);
  await page.goto(`${origin}/?task=${taskId}`);

  const messages = page.locator(".message-markdown");
  await expect(messages).toHaveCount(2);
  const firstNote = messages.first().getByRole("listitem");
  const second = messages.last();
  const secondNote = second.getByRole("listitem");
  await expect(firstNote).toContainText("第一条脚注。");
  await expect(secondNote).toContainText("第二条脚注。");
  const firstId = await firstNote.getAttribute("id");
  const secondId = await secondNote.getAttribute("id");
  expect(firstId).toBeTruthy();
  expect(secondId).toBeTruthy();
  expect(secondId).not.toBe(firstId);

  const reference = second.getByRole("link", { name: "1", exact: true });
  await expect(reference).toHaveAttribute("href", `#${secondId}`);
  await reference.click();
  await expect(secondNote).toBeFocused();
  const backlink = secondNote.getByRole("link", { name: "Back to reference 1" });
  await backlink.click();
  await expect(reference).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("Markdown 脚本加载失败时仍可查看正式原文", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "脚本加载失败测试");
  let blocked = false;
  await page.route(markdownScriptPath, route => {
    blocked = true;
    return route.abort();
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await expect.poll(() => blocked).toBe(true);
  const assignment = page.locator(".assignment");
  await expect(assignment.locator(".message-markdown")).toHaveText("测试结果 1");
  await assignment.getByText("查看正式原文", { exact: true }).click();
  await expect(assignment.locator("pre.result")).toHaveText("测试结果 1");
});

timelineTest("并行会话通过 SSE 各自连续阅读，断线重连与刷新后保留消息边界", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 1280, height: 820 });
  const first = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "实时消息顺序" },
  });
  expect(first.status()).toBe(201);
  const { taskId, assignmentId } = await first.json();
  const eventsPath = `/api/tasks/${taskId}/events`;
  let connections = 0;
  await page.route(url => url.pathname === eventsPath, route => {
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
  const secondId = (await second.json()).assignmentId;
  const other = page.locator(`#assignment-${secondId}`);
  const original = page.locator(`#assignment-${assignmentId}`);
  await expect(original).toContainText(/先检查入口。.*读取.*再核对返回值。.*独立说明。/s);
  await expect(other).toHaveCount(0);
  await page.locator(`#collaboration-node-${secondId}`).click();
  await expect(other.getByText("第二栏实时答复。", { exact: true })).toBeVisible();
  await expect(original).toHaveCount(0);
  await page.getByRole("button", { name: "返回原位置" }).click();
  await expect(original).toContainText("独立说明。");

  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).map(item => item.state))
    .toEqual(["succeeded", "succeeded"]);
  await expect(original.getByText("独立说明。", { exact: true })).toBeVisible();

  await page.goto("about:blank");
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(other.getByText("第二栏实时答复。", { exact: true })).toBeVisible();
  await page.locator(`#collaboration-node-${assignmentId}`).click();
  await expect(original.getByText("独立说明。", { exact: true })).toBeVisible();
  await expect(original.getByText("先检查入口。再核对返回值。", { exact: true })).toBeVisible();
  await expect(other).toHaveCount(0);
  await expect.poll(() => connections).toBe(3);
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
  await original.getByText("查看正式原文", { exact: true }).click();
  const originalParts = original.locator("pre.result");
  await expect(originalParts).toHaveCount(2);
  const selectAcrossMessages = () => originalParts.evaluateAll(([firstPart, lastPart]) => {
    const range = document.createRange();
    range.setStart(firstPart.firstChild!, 6);
    range.setEnd(lastPart.firstChild!, 2);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await selectAcrossMessages();
  const more = original.getByRole("button", { name: "更多", exact: true });
  await more.focus();
  await more.press("Enter");
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: "复制选段交接材料" })).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await selectAcrossMessages();
  await page.getByRole("toolbar").getByRole("button", { name: "引用选段", exact: true }).click();
  await expect(page.locator("#dispatch .source-preview")).toHaveText("再核对返回值。独立");

  const continueSession = original.getByRole("button", { name: "继续此会话", exact: true });
  await expect(continueSession).toBeEnabled();
  await page.locator("#dispatch .source-actions").getByRole("button", { name: "移除", exact: true }).click();
  await chooseSessionMode(page, "new");
  await page.getByRole("combobox", { name: "执行工具", exact: true }).click();
  await page.getByRole("option", { name: "测试工具", exact: true }).click();
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "first-conversation", title: "原会话" }],
  } }));
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("first-conversation");
  await page.keyboard.press("Escape");
  const contextRing = page.locator(".composer-toolbar .composer-submit").getByRole("button", { name: "上下文占用 6%" });
  const contextDetails = page.getByRole("dialog", { name: "上下文占用" });
  await expect(contextRing).toBeVisible();
  await expect(contextRing.locator(".composer-context-ring")).toHaveCSS("width", "12px");
  await expect(contextDetails).toBeHidden();
  await contextRing.hover();
  await expect(contextDetails).toContainText("512 / 8,192 token");
  await expect(contextDetails.getByRole("button", { name: "压缩上下文", exact: true })).toBeVisible();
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
    return buttons.length === 8 && buttons.every(button =>
      button.top === buttons[0].top && button.left >= bar.left && button.right <= bar.right);
  })).toBe(true);
  await expect(page.locator(".parallel-conversations")).toHaveCount(0);
  const toggle = page.locator("#side-panel-toggle");
  await toggle.click();
  const drawer = page.getByRole("dialog", { name: "协作图" });
  await expect(drawer).toBeVisible();
  await drawer.locator(`#collaboration-node-${secondId}`).click();
  await expect(drawer).toBeHidden();
  await expect(other).toBeVisible();
  await expect(other.getByRole("button", { name: "用此结果交接" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await page.goBack();
  await expect(original).toBeVisible();
  await expect(toggle).toBeFocused();
});

for (const prompt of [activityOnlyPrompt, activityAfterTextPrompt, longReplyPrompt]) {
  test(`事件流后${prompt}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const response = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction: prompt, clientSubmittedAt: "2026-01-01T12:00:00.000Z" },
    });
    expect(response.status()).toBe(201);
    const { taskId, assignmentId } = await response.json();
    const statusRequests: string[] = [];
    const markdownScripts: string[] = [];
    if (prompt === activityOnlyPrompt) {
      await page.addInitScript(() => {
        navigator.clipboard.writeText = async text => sessionStorage.setItem("copiedInstruction", text);
      });
    }
    page.on("request", request => {
      const pathname = new URL(request.url()).pathname;
      if (pathname.endsWith(`/api/tasks/${taskId}/status`)) statusRequests.push(request.url());
      if (markdownScriptPath.test(pathname)) markdownScripts.push(request.url());
    });
    await page.goto(`${origin}/?task=${taskId}`);
    const assignment = page.locator(`#assignment-${assignmentId}`);
    if (prompt !== longReplyPrompt) {
      await expect(assignment.locator("[data-activity-id]")).toBeVisible();
    } else {
      await expect(assignment.getByText("预览已截断，完成后查看完整结果。")).toBeVisible();
    }
    const liveSnapshot = (await readTaskSnapshot(origin, taskId)).liveAssignments[0];
    expect(liveSnapshot.partsRevision).toEqual(expect.any(Number));
    expect(liveSnapshot).not.toHaveProperty("preview");
    expect(statusRequests).toHaveLength(0);
    if (prompt === activityOnlyPrompt) expect(markdownScripts).toHaveLength(0);
    workstation.releaseDelivery();

    const messages = assignment.locator(".message-markdown");
    if (prompt === activityOnlyPrompt) {
      await expect(messages).toHaveText(["正式回复已交付。"]);
      expect(markdownScripts).toHaveLength(1);
      await assignment.getByRole("button", { name: "本轮信息" }).click();
      const sent = page.getByRole("dialog", { name: "本轮信息" }).locator(".collaboration-turn-meta");
      await expect(sent).toContainText(/发起于.*发出于/s);
      const saved = (await taskAssignments(origin, request, taskId)).find(item => item.assignmentId === assignmentId);
      await expect(sent.locator("time").first()).toHaveAttribute("datetime", "2026-01-01T12:00:00.000Z");
      await expect(sent.locator("span").filter({ hasText: "发出于" }).locator("time")).toHaveAttribute("datetime", saved.promptSentAt);
      await assignment.getByRole("button", { name: "复制本轮指令" }).click();
      expect(await page.evaluate(() => sessionStorage.getItem("copiedInstruction"))).toBe(prompt);
    } else if (prompt === activityAfterTextPrompt) {
      await expect(messages).toHaveText(["准备。正式回复已交付。"]);
      const delivered = assignment.locator('[id^="result-"] .message-markdown');
      await expect(delivered).toHaveText("准备。正式回复已交付。");
    } else {
      await expect(messages).toHaveText([longReplyText, nextReplyText]);
      await page.reload();
      await expect(messages).toHaveText([longReplyText, nextReplyText]);
    }
    if (prompt !== longReplyPrompt) {
      const activity = assignment.locator("[data-activity-id]");
      await expect(activity).toHaveCount(0);
      await assignment.getByText("过程消息", { exact: true }).click();
      await expect(activity).toBeVisible();
      await expect(assignment).toContainText(prompt === activityOnlyPrompt ? /读取已完成.*正式回复已交付。/s
        : /准备。.*读取已完成.*正式回复已交付。/s);
    }
    await expect(assignment.getByText("查看正式原文", { exact: true })).toBeVisible();
    await expect(assignment.locator("pre.result")).toHaveCount(0);
    if (prompt === activityAfterTextPrompt) {
      await page.reload();
      await expect(assignment.locator('[id^="result-"] .message-markdown')).toHaveText("准备。正式回复已交付。");
    }
  });
}

test("旧派发正文按需加载并保留原结果深链", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "历史首轮正文");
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
  await page.locator(`#collaboration-node-${first.assignmentId}`).click();
  await expect(article.getByText("测试结果 1", { exact: true })).toBeVisible();
  expect(bodyReads).toEqual([first.assignmentId]);
  expect(detailViews[0]).toBe("compact");
  await page.goto(`${origin}/?task=${taskId}#result-${first.result.resultId}`);
  await expect(page.locator(`#result-${first.result.resultId}`)).toContainText("测试结果 1");
});

async function openMaterialHandoff(origin: string, page: Page, taskId: string) {
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(".assignment").last().getByRole("button", { name: "用此结果交接", exact: true }).click();
  await page.getByText("添加交接材料", { exact: true }).click();
}

test("手机交接固定材料随预览提交，返修沿用原材料", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
  const taskId = await createDeliveredTask(origin, request, "版本交接目标");
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(origin, page, taskId);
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

test("失败交接取回草稿并保留已固定材料", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
  const taskId = await createDeliveredTask(origin, request, "失败材料测试");
  await openMaterialHandoff(origin, page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("失败后仍保留的材料");
  await input(page).fill("固定材料复审失败");
  await page.getByRole("button", { name: "提交交接" }).click();
  const failed = page.locator(".assignment").last();
  await expect(failed).toContainText("模拟复审失败");
  await failed.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("固定材料复审失败");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("失败后仍保留的材料");
  await preview.getByRole("button", { name: "关闭预览" }).click();
  await input(page).fill("重新复审原材料");
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => receivedPrompts.length).toBe(3);
  expect(receivedPrompts[2]).toContain("失败后仍保留的材料");
});

switchToolTest("带交接新开可更换工具，确认后才发送目标和已交付结果", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
  const taskId = await createDeliveredTask(origin, request, "带交接新开的原任务目标");
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(origin, page, taskId);
  const tools = page.getByRole("combobox", { name: "执行工具", exact: true });
  const toolList = page.getByRole("listbox", { name: "执行工具", exact: true });
  await tools.click();
  await toolList.getByRole("option", { name: "测试工具", exact: true }).click();
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("适用原交接的固定材料");
  await input(page).fill("固定材料复审失败");
  await page.getByRole("button", { name: "提交交接" }).click();
  const failed = page.locator(".assignment").last();
  await expect(failed).toContainText("模拟复审失败");

  await failed.getByRole("button", { name: "带交接新开", exact: true }).click();
  await expect(input(page)).toHaveText("固定材料复审失败");
  await expect(tools).toHaveAccessibleDescription("测试工具");
  await expect(tools.locator(".composer-tool-initial")).toHaveText("测");
  const toolIcon = tools.locator("img");
  for (const id of ["codex", "hermes", "deepseek", "antigravity"]) {
    await tools.click();
    const option = toolList.getByRole("option", { name: id, exact: true });
    const source = new RegExp(`/${id}-[^/]+\\.png$`);
    await expect(option).toHaveText(id);
    await expect(option.locator("img")).toHaveAttribute("src", source);
    await option.click();
    await expect(toolIcon).toHaveAttribute("src", source);
    await toolIcon.evaluate((image: HTMLImageElement) => image.decode());
  }
  await tools.click();
  await toolList.getByRole("option", { name: "接手工具", exact: true }).click();
  await expect(tools.locator(".composer-tool-initial")).toHaveText("接");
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

handoffTest("带交接新开在没有交付结果时仍携带原任务目标", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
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
  await expect(input(page)).toHaveText(`${objective}固定材料复审失败`);
  await expect(page.getByText("会带入原任务目标。", { exact: false })).toBeVisible();
  await input(page).fill("尝试另一种方法");
  await page.getByRole("button", { name: "提交新会话", exact: true }).click();
  await expect.poll(() => receivedPrompts.length).toBe(2);
  expect(receivedPrompts[1]).toBe(`原始目标\n${objective}固定材料复审失败\n\n本次指令\n尝试另一种方法`);
});

async function startLockedForkTask(origin: string, request: APIRequestContext): Promise<{ taskId: string; assignmentId: string }> {
  const initialResponse = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "original-session", instruction: "在原会话核对失败原因" },
  });
  expect(initialResponse.status()).toBe(201);
  return initialResponse.json();
}

forkTest("分叉续聊从写锁失败卡片确认后提交，回执丢失时自动核对原请求", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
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
  await expect(input(page)).toHaveText("在原会话核对失败原因");
  expect(posts).toBe(0);
  await input(page).fill("在分支核对失败原因");
  const lookup = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${key}`));
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  expect(await (await lookup).json()).toEqual(receipt);
  expect(body).toEqual({ toolId: "codex", instruction: "在分支核对失败原因", forkFromAssignmentId: assignmentId,
    clientSubmittedAt: expect.any(String), composerSettings: true });
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  await expect(failed).toBeVisible();
  await page.getByRole("link", { name: "查看已受理派发" }).click();
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
  expect(posts).toBe(1);
});

forkTest("分叉续聊已建立的分支时提交所选失败派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
  const forkPath = `/api/tasks/${taskId}/assignments/fork`;
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(`#assignment-${assignmentId}`)
    .getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await input(page).fill("分支首次指令被拒绝");
  const accepted = page.waitForResponse(response => isBoundRequest(response.url(), forkPath) && response.status() === 201);
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const { assignmentId: failedBranchId } = await (await accepted).json();
  expect(failedBranchId).not.toBe(assignmentId);
  const failedBranch = page.locator(`#assignment-${failedBranchId}`);
  await expect(failedBranch).toContainText("工具未正常交付（refusal）");
  await failedBranch.getByRole("button", { name: "继续已建立的分支", exact: true }).click();
  await expect(input(page)).toHaveText("分支首次指令被拒绝");
  await input(page).fill("在原分支重新尝试");
  const sending = page.waitForRequest(request => isBoundRequest(request.url(), forkPath) && request.method() === "POST");
  await page.getByRole("button", { name: "发送到分支", exact: true }).click();
  expect((await sending).postDataJSON()).toEqual({
    toolId: "codex", instruction: "在原分支重新尝试", forkFromAssignmentId: failedBranchId, clientSubmittedAt: expect.any(String),
    composerSettings: true,
  });
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
});

forkTest("已建立分支从真实会话列表复选，同一指令仍只受理一次", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
  const path = `/api/tasks/${taskId}/assignments`;
  const forkPath = `${path}/fork`;
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(`#assignment-${assignmentId}`).getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await input(page).fill("分支首次指令被拒绝");
  const created = page.waitForResponse(response => isBoundRequest(response.url(), forkPath) && response.status() === 201);
  await page.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  const { assignmentId: failed } = await (await created).json();
  await page.locator(`#assignment-${failed}`).getByRole("button", { name: "继续已建立的分支", exact: true }).click();

  const command = Promise.withResolvers<{ url: string; contentType: string; key: string; body: string }>();
  const writes: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && [path, forkPath].some(candidate => isBoundRequest(req.url(), candidate))) {
      writes.push(req.headers()["idempotency-key"]);
    }
  });
  await page.route(url => isBoundRequest(url, forkPath), async route => {
    const req = route.request();
    command.resolve({ url: req.url(), contentType: req.headers()["content-type"], key: req.headers()["idempotency-key"], body: req.postData()! });
    await route.abort("connectionreset");
  });
  const instruction = "分支上的原指令";
  await input(page).fill(instruction);
  await page.getByRole("button", { name: "发送到分支", exact: true }).click();
  const original = await command.promise;
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await chooseSessionMode(page, "existing");
  const sessions = page.getByRole("combobox", { name: "已有会话", exact: true });
  await sessions.selectOption("original-session");
  const dispatch = page.locator("#dispatch .send-button");
  await expect(dispatch).toBeEnabled();
  await sessions.selectOption("forked-session");
  await expect(input(page)).toHaveText(instruction);
  await expect(dispatch).toBeDisabled();
  await page.locator(".dispatch-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(writes).toEqual([original.key]);

  const accepted = await request.post(original.url, {
    headers: { "Idempotency-Key": original.key, "Content-Type": original.contentType }, data: original.body,
  });
  expect(accepted.status()).toBe(201);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(pending).toHaveCount(0);
  const matching = (await taskAssignments(origin, request, taskId)).filter(row => row.instruction === instruction);
  expect(matching).toHaveLength(1);
  expect(writes).toEqual([original.key]);
});

forkTest("分叉续聊受理不明且工作机降级时可确认取回原分叉草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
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
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");

  await pending.getByRole("button", { name: "重试原请求" }).click();
  await expect(page.getByRole("alert")).toContainText("暂未找到回执");
  await expect(pending).toContainText("原指令已保留");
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
  await expect(input(page)).toHaveText("分叉请求断网后保留文字");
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
  await expect(input(page)).toHaveText("工作机恢复后保留已编辑的指令");
  await expect(restored.locator('input[name="modelId"]')).toHaveValue("kept-model");
  const sending = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/assignments/fork"));
  await restored.getByRole("button", { name: "确认分叉并发送", exact: true }).click();
  expect((await sending).postDataJSON()).toEqual({
    toolId: "codex", instruction: "工作机恢复后保留已编辑的指令", forkFromAssignmentId: assignmentId, modelId: "kept-model",
    clientSubmittedAt: expect.any(String), composerSettings: true,
  });
  await expect(page.locator(".assignment").last()).toContainText("分支工具已答复");
  expect(ordinaryPosts).toBe(0);
});

for (const rejection of [
  { label: "旧入口", status: 404, json: { error: "Not Found" } },
  { label: "并发冲突", status: 409, json: { error: "已有分叉派发在执行", errorCode: "FORK_REJECTED" } },
]) forkTest(`分叉续聊遇到${rejection.label}可保留草稿，改用新会话前不会发送普通派发`, async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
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
  const pending = await openPendingNotice(page, "待恢复派发");
  await expect(pending).toContainText("工作机未受理");
  await pending.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("旧入口拒绝后仍保留这段文字");
  await expect(page.getByRole("button", { name: "确认分叉并发送", exact: true })).toBeDisabled();
  expect(ordinaryPosts).toBe(0);
  await page.getByRole("button", { name: "改用新会话", exact: true }).click();
  await expect(input(page)).toHaveText("旧入口拒绝后仍保留这段文字");
  await expect(send(page)).toBeEnabled();
  expect(ordinaryPosts).toBe(0);
});

diffCandidatesTest("报告差异同文件片段能按需查看和选择", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
  const taskId = await createDeliveredTask(origin, request, "报告差异测试", true);
  await page.setViewportSize({ width: 390, height: 800 });
  await openMaterialHandoff(origin, page, taskId);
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

diffCandidatesTest("报告差异取回后切换来源，不会沿用另一来源的同名候选", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "原候选来源", true);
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
  const [firstEntry, lastEntry] = await taskAssignments(origin, request, taskId);
  const first = page.locator(`#assignment-${firstEntry.assignmentId}`);
  const last = page.locator(`#assignment-${lastEntry.assignmentId}`);
  await page.locator(`#collaboration-node-${firstEntry.assignmentId}`).click();
  const resultButton = (assignment: Locator) => assignment.getByRole("button", { name: "用此结果交接", exact: true });
  await resultButton(first).click();
  await page.getByText("添加交接材料", { exact: true }).click();
  await page.getByRole("button", { name: "读取工具报告的差异" }).click();
  await page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" }).check();
  await input(page).fill("已有草稿");
  await page.getByRole("button", { name: "提交交接" }).click();
  const pending = await openPendingNotice(page, "待核对提交");
  page.once("dialog", dialog => dialog.accept());
  await pending.getByRole("button", { name: "取回交接草稿" }).click();
  await expect(page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" })).toBeChecked();

  await page.locator(`#collaboration-node-${lastEntry.assignmentId}`).click();
  await resultButton(last).click();
  await expect(page.getByText("交接来源已更换。请重新选择材料，或明确移除材料。")).toBeVisible();
  await expect(page.getByRole("button", { name: "提交交接" })).toBeDisabled();
  await page.getByRole("button", { name: "读取工具报告的差异" }).click();
  await expect(page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" })).not.toBeChecked();
  await page.getByRole("checkbox", { name: "选入片段 1 · demo.txt" }).check();
  await page.getByRole("button", { name: "查看交接内容" }).click();
  await expect(page.getByRole("dialog", { name: "交接内容预览" })).toContainText("另一来源的差异");
});

test("关闭草稿保留时，刷新只核对材料派发回执", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "材料回执测试");
  let submissions = 0;
  await page.route("**/assignments/material", route => {
    if (route.request().method() !== "POST") return route.continue();
    submissions++;
    return route.abort("connectionreset");
  });
  await openMaterialHandoff(origin, page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("材料原文不得进入本地存储");
  await input(page).fill("派发待核对");
  await page.getByRole("button", { name: "提交交接" }).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("材料原文不得进入本地存储");
  await page.reload();
  await openPendingNotice(page, "待核对提交");
  await expect(pending.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  await pending.getByRole("button", { name: "核对回执" }).click();
  await expect(pending).toContainText("暂未找到回执");
  page.once("dialog", async dialog => {
    expect(dialog.message()).toContain("原派发可能已受理或执行");
    await dialog.accept();
  });
  await pending.getByRole("button", { name: "取回交接草稿" }).click();
  await expect(input(page)).toHaveText("派发待核对");
  await expect(page.getByText("原材料正文未保留。请重新输入材料，或明确移除材料。")).toBeVisible();
  await expect(page.getByRole("button", { name: "提交交接" })).toBeDisabled();
  expect(submissions).toBe(1);
});

test("材料派发晚于首次回执查询到达时，仍能自动核对原提交", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "迟到的材料回执");
  let submissions = 0;
  let original: { url: string; key: string; body: string | null; mediaType: string } | undefined;
  await page.route("**/assignments/material", route => {
    const submission = route.request();
    submissions++;
    original = { url: submission.url(), key: submission.headers()["idempotency-key"], body: submission.postData(),
      mediaType: submission.headers()["content-type"] };
    return route.abort("connectionreset");
  });
  await openMaterialHandoff(origin, page, taskId);
  await page.getByRole("textbox", { name: "材料文字或 diff" }).fill("原材料");
  await input(page).fill("核对迟到的派发");
  const missing = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${original?.key}`));
  await page.getByRole("button", { name: "提交交接" }).click();
  await expect.poll(() => submissions).toBe(1);
  expect((await missing).status()).toBe(404);
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  await page.reload();

  const key = original!.key;
  await expect(pending).toContainText("暂未找到回执");
  await expect(page.getByRole("region", { name: "待恢复派发" })).toHaveCount(0);

  // Let the original submission arrive after the first query, with its original key and body.
  const found = page.waitForResponse(response => response.status() === 200 && isBoundRequest(response.url(), `/api/commands/${key}`));
  const accepted = await request.post(original!.url, {
    headers: { "Idempotency-Key": key, "Content-Type": original!.mediaType }, data: original!.body!,
  });
  expect(accepted.status()).toBe(201);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect(await (await found).json()).toEqual(await accepted.json());
  await expect(pending).toHaveCount(0);
  await expect.poll(() => workstation.executions).toBe(2);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  expect(detail.assignments).toHaveLength(2);
  expect(submissions).toBe(1);
});

forkTest("已打开任务卡片随事件流更新账户告警，首次分叉预检确认模型后调整推理不触发额外探测", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, assignmentId } = await startLockedForkTask(origin, request);
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("failed");
  const initialDetail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const accountAlerts = {
    codex: {
      authState: "authenticated",
      quotaExhausted: true,
      quotaRemainingSummary: "5小时窗口剩余 0%",
      quotaCheckedAt: "2026-12-19T10:00:00.000Z",
      authCheckedAt: "2026-12-19T12:00:00.000Z",
      checkedAt: "2026-12-19T12:00:00.000Z",
    },
  };
  let alertActive = true;
  const optionRequests: string[] = [];
  const eventsSnapshot = () => ({
    version: initialDetail.version,
    resumeRevision: initialDetail.resumeRevision,
    active: false,
    liveAssignments: [],
    ...(alertActive ? { accountAlerts } : {}),
  });
  const events = await mockTaskEvents(page, taskId, () => eventsSnapshot());

  const matchPath = (url: URL, path: string) => isBoundRequest(url, path) || url.pathname === path;
  await page.route(url => matchPath(url, `/api/tasks/${taskId}`), async route => {
    const response = await route.fetch();
    const detail = await response.json();
    if (alertActive) detail.accountAlerts = accountAlerts;
    return route.fulfill({ response, json: detail });
  });
  await page.route("**/api/tool-options?**", async route => {
    optionRequests.push(route.request().url());
    await route.fulfill({
      json: {
        sessionScoped: true,
        model: {
          currentValue: "gpt-5.4",
          choices: [
            { value: "gpt-5.4", label: "GPT-5.4" },
            { value: "o3", label: "o3" },
          ],
        },
        reasoning: {
          currentValue: "high",
          choices: [
            { value: "medium", label: "中等" },
            { value: "high", label: "高" },
            { value: "xhigh", label: "极高" },
          ],
        },
        extras: [],
      },
    });
  });

  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(`#assignment-${assignmentId}`);
  await expect(failed).toContainText("当前工具账户额度已用尽");
  await events.waitForConnection();

  // Account recovers without task version changing -> event stream clears the open card's alert.
  alertActive = false;
  await events.push(eventsSnapshot());
  await expect(failed).not.toContainText("当前工具账户额度已用尽");

  // First-time fork preflight passes parent sessionId, unlocks reasoning immediately, and avoids extra /api/tool-options probe.
  await failed.getByRole("button", { name: "复制历史并继续", exact: true }).click();
  await page.locator(".model-picker-toggle").click();
  await expect.poll(() => optionRequests.length).toBe(1);
  expect(new URL(optionRequests[0]).searchParams.get("sessionId")).toBe("original-session");
  expect(new URL(optionRequests[0]).searchParams.get("modelId")).toBeNull();
  const reasoningGroup = page.getByRole("group", { name: "推理强度" });
  await expect(reasoningGroup).toBeVisible();
  await expect(reasoningGroup).not.toContainText("先选模型");
  const xhigh = page.getByRole("radio", { name: "极高" });
  await expect(xhigh).toBeEnabled();
  await xhigh.click();
  await page.waitForTimeout(150);
  expect(optionRequests).toHaveLength(1);
});

test("普通续聊已有模型记录时，仅调整推理强度保留 sessionId 缓存且不触发额外探测", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 resume-preflight");

  const optionRequests: string[] = [];
  await page.route("**/api/sessions/telemetry?**", route => route.fulfill({
    json: {
      state: "succeeded",
      telemetry: { sessionSettings: { modelId: "gpt-5.4", reasoningEffort: "high" } },
    },
  }));
  await page.route("**/api/tool-options?**", async route => {
    optionRequests.push(route.request().url());
    await route.fulfill({
      json: {
        sessionScoped: true,
        model: {
          currentValue: "gpt-5.4",
          choices: [
            { value: "gpt-5.4", label: "GPT-5.4" },
            { value: "o3", label: "o3" },
          ],
        },
        reasoning: {
          currentValue: "high",
          choices: [
            { value: "medium", label: "中等" },
            { value: "high", label: "高" },
            { value: "xhigh", label: "极高" },
          ],
        },
        extras: [],
      },
    });
  });

  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(".model-picker-toggle").click();
  await expect.poll(() => optionRequests.length).toBe(1);
  const firstUrl = new URL(optionRequests[0]);
  expect(firstUrl.searchParams.get("sessionId")).toBeTruthy();
  expect(firstUrl.searchParams.get("modelId")).toBe("gpt-5.4");
  const xhigh = page.getByRole("radio", { name: "极高" });
  await expect(xhigh).toBeEnabled();
  await xhigh.click();
  await page.waitForTimeout(150);
  expect(optionRequests).toHaveLength(1);
});

for (const replyAfterEnd of [true, false]) {
  test(replyAfterEnd ? "原轮结束后迟到的未知纠偏可结束核对" : "纠偏结果未知后原轮结束，仍可结束核对", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "验证 Steer 结果未知提示不被卸载");
    const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    const assignmentId = detail.assignments[0].assignmentId;

    const first = detail.assignments[0];
    const session = { targetSessionId: first.sessionId, conversationKey: JSON.stringify([first.toolId, first.sessionId]) };
    const queued = queuedMessageFor({ ...first, ...session }, "改成只修改接口层", 2);

    let running = true;
    let unknown = false;
    const version = () => (running ? "v-running" : "v-done") + (unknown ? "-unknown" : "");
    const startedAt = new Date().toISOString();
    const steerGate = Promise.withResolvers<void>();
    const steerReceived = Promise.withResolvers<void>();
    let steerRequests = 0;
    const liveSnapshot = () => ({
      version: version(),
      resumeRevision: detail.resumeRevision,
      active: true,
      liveAssignments: [{
        assignmentId,
        stage: "running",
        startedAt,
        revision: 1,
        partsRevision: 1,
        truncated: false,
        serverTime: new Date().toISOString(),
        canSteer: true,
        parts: [],
      }],
    });
    const doneSnapshot = () => ({
      version: version(),
      resumeRevision: detail.resumeRevision,
      active: false,
      liveAssignments: [],
    });
    const events = await mockTaskEvents(page, taskId, () => running ? liveSnapshot() : doneSnapshot());
    await page.route(url => isBoundRequest(url, `/api/assignments/${queued.assignmentId}/append`) || url.pathname === `/api/assignments/${queued.assignmentId}/append`, async route => {
      steerRequests++;
      steerReceived.resolve();
      await steerGate.promise;
      unknown = true;
      await route.fulfill({
        status: 200,
        json: { outcome: "unknown", taskId, assignmentId, queuedAssignmentId: queued.assignmentId },
      });
    });

    await page.route(url => isBoundRequest(url, `/api/tasks/${taskId}`) || url.pathname === `/api/tasks/${taskId}`, async route => {
      const turn = unknown ? { ...first, unknownAppendText: queued.instruction } : first;
      const body = running ? {
        ...detail,
        version: version(),
        assignments: [{ ...turn, ...session, state: "running", result: null }, ...detail.assignments.slice(1), ...(steerRequests ? [] : [queued])],
      } : { ...detail, version: version(), assignments: [
        turn, ...detail.assignments.slice(1),
      ] };
      await route.fulfill({ json: body });
    });

    await page.goto(`${origin}/?task=${taskId}`);
    const turn = page.locator(`#assignment-${assignmentId}`);
    const steer = appendQueuedMessage(page, queued.assignmentId);
    await expect(steer).toBeVisible();
    await steer.click();
    await steerReceived.promise;
    const reminder = page.getByLabel("待审批提醒");
    const alert = turn.getByRole("alert");
    if (!replyAfterEnd) {
      steerGate.resolve();
      await expect(alert).toContainText("补充结果未知，请先查看会话");
      await expect(reminder).toContainText("1 项待核对");
    }

    running = false;
    await events.push(doneSnapshot());
    await expect(steer).toHaveCount(0);
    if (replyAfterEnd) {
      await expect(turn).toContainText("正在确认补充结果");
      steerGate.resolve();
    }

    const result = turn.getByLabel("补充结果");
    await expect(result.getByRole("alert")).toContainText("补充结果未知，请先查看会话");
    await expect(result).toContainText("改成只修改接口层");
    await expect(reminder).toContainText("1 项待核对");
    await result.getByRole("button", { name: "结束本次核对" }).click();
    await expect(result.getByRole("status")).toHaveText("这条追加的结果未确认，已保留原文。");
    await expect(result.getByRole("alert")).toHaveCount(0);
    await expect(result).toContainText(queued.instruction);
    await expect(result.getByRole("button", { name: "复制追加原文" })).toBeVisible();
    await expect(reminder).toHaveCount(0);
    expect(steerRequests).toBe(1);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });
}

timelineTest("ACP v2 同时展示插入回执和等待状态，消息修订与暂停、取消活动可见", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "v2 消息修订" },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  await expect(assignment).toContainText("指令已加入会话");
  await expect(assignment).toContainText("等待操作");
  const group = assignment.locator("details.activity-group");
  await expect(group.locator("summary.activity-group-summary")).toContainText("编辑已取消");
  await group.locator("summary.activity-group-summary").click();
  await expect(group.locator(".activity-group-list")).toContainText("读取已暂停");
  await expect(group.locator(".activity-group-list")).toContainText("编辑已取消");
  await expect(assignment).toContainText("修订后的正文");
  await expect(assignment).not.toContainText("已撤回正文");
  workstation.releaseDelivery();
  await expect(assignment.locator('[id^="result-"]')).toContainText("修订后的正文");
  await page.reload();
  await expect(assignment).toContainText("修订后的正文");
  await expect(assignment).not.toContainText("已撤回正文");
});

for (const [instruction, receipt, activity] of [
  ["v2 等待执行", "指令已加入会话", "等待执行"],
  ["v2 前置处理拒绝", "指令被拒绝", "执行中"],
]) {
  timelineTest(`ACP ${instruction} 时独立显示提交与前台状态`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const response = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() }, data: { projectId, toolId, instruction },
    });
    expect(response.status()).toBe(201);
    const { taskId, assignmentId } = await response.json();
    await page.goto(`${origin}/?task=${taskId}`);
    const stage = page.locator(`#assignment-${assignmentId} .dispatch-stage`);
    await expect(stage).toContainText(receipt);
    await expect(stage.getByRole("status")).toHaveText(activity);
    workstation.releaseDelivery();
  });
}

handoffTest("续聊另一工具的会话时，从菜单选已有会话会直接打开该工具的会话列表", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  await addRound(origin, request, taskId, { instruction: "验证默认续聊 session-b", toolId: "alternate" });
  const listed: string[] = [];
  await page.route(url => url.pathname === "/api/sessions", route => {
    listed.push(new URL(route.request().url()).searchParams.get("toolId") ?? "");
    return route.fulfill({ json: { sessions: [{ sessionId: "session-b", title: "接手会话" }] } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const target = sessionSwitch(page);
  await expect(target.locator(".composer-session-name")).toHaveText("会话 2");
  const menu = await openSessionMenu(page);
  await menu.getByRole("button", { name: "选择 接手工具 的已有会话…", exact: true }).click();
  const sessions = page.getByRole("combobox", { name: "已有会话", exact: true });
  await expect(sessions).toBeVisible();
  await expect(target).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("combobox", { name: "执行工具", exact: true })).toHaveAccessibleDescription("接手工具");
  expect(listed.length).toBeGreaterThan(0);
  expect(new Set(listed)).toEqual(new Set(["alternate"]));
  await sessions.selectOption("session-b");
  await expect(target.locator(".composer-session-name")).toHaveText("会话 2");
});

test("连续工具活动折叠展示最新标题，展开后实时追加保持展开并按位置跟随滚动", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "连续活动折叠测试");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignment = detail.assignments[0];
  const { assignmentId } = assignment;
  const startedAt = new Date().toISOString();
  const makeActivity = (id: string, kind: string, title: string, status: string) => ({
    type: "data-activity",
    id,
    data: { kind, title, status, at: new Date().toISOString() },
  });
  const initialParts = [
    makeActivity("act-1", "read", "Read src/index.ts", "completed"),
    { type: "data-thought", id: "thought-mid", data: { text: "先核对依赖关系" } },
    ...Array.from({ length: 18 }, (_, i) => makeActivity(`act-${i + 2}`, "execute", `echo step-${i + 2}`, "completed")),
    makeActivity("act-20", "execute", "npm test -- --run", "in_progress"),
  ];
  const events = await mockTaskEvents(page, taskId, () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId,
      stage: "running",
      startedAt,
      serverTime: new Date().toISOString(),
      revision: 1,
      partsRevision: 1,
      truncated: false,
      parts: initialParts,
    }],
  }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}`, route => route.fulfill({
    json: {
      ...detail,
      assignments: [{ ...assignment, state: "running", result: null, finishedAt: null }],
    },
  }));

  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const group = card.locator("details.activity-group");
  const summary = group.locator("summary.activity-group-summary");
  const list = group.locator(".activity-group-list");

  await expect(group).toHaveAttribute("data-activity-id", "act-1");
  await expect(group).toHaveJSProperty("open", false);
  await expect(summary.locator(".activity-kind")).toHaveText("执行命令");
  await expect(summary.locator(".activity-title")).toHaveText("npm test -- --run");
  await expect(summary.locator(".activity-title")).toHaveAttribute("title", "npm test -- --run");
  await expect(summary.locator(".activity-meta")).toContainText("进行中");
  await expect(list).toHaveCount(0);
  await expect(card.getByText("Read src/index.ts", { exact: true })).toHaveCount(0);

  await summary.click();
  await expect(group).toHaveJSProperty("open", true);
  await expect(list).toBeVisible();
  await expect(list.locator("[data-activity-id]")).toHaveCount(20);
  await expect(list).toContainText("Read src/index.ts");
  await expect(list).toContainText("思考过程");
  await expect(list).toContainText("npm test -- --run");
  await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect.poll(() => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(24);

  // Append via incremental partsPatch while scrolled at bottom -> stays open & auto-scrolls.
  await events.push({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId,
      stage: "running",
      startedAt,
      serverTime: new Date().toISOString(),
      revision: 2,
      partsRevision: 2,
      truncated: false,
      partsPatch: {
        base: 1,
        length: 22,
        upserts: [
          { index: 20, part: makeActivity("act-20", "execute", "npm test -- --run", "completed") },
          { index: 21, part: makeActivity("act-21", "execute", "git status --short", "in_progress") },
        ],
      },
    }],
  });
  await expect(group).toHaveJSProperty("open", true);
  await expect(summary.locator(".activity-title")).toHaveText("git status --short");
  await expect(summary.locator(".activity-meta")).toContainText("进行中");
  await expect(list.locator("[data-activity-id]")).toHaveCount(21);
  await expect.poll(() => list.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThanOrEqual(24);

  // Scroll up away from bottom -> subsequent append keeps scrollTop without jumping.
  await list.evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => list.evaluate(el => el.scrollTop)).toBe(0);
  await events.push({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId,
      stage: "running",
      startedAt,
      serverTime: new Date().toISOString(),
      revision: 3,
      partsRevision: 3,
      truncated: false,
      partsPatch: {
        base: 2,
        length: 23,
        upserts: [
          { index: 21, part: makeActivity("act-21", "execute", "git status --short", "completed") },
          { index: 22, part: makeActivity("act-22", "search", "rg activity-group web/src", "completed") },
        ],
      },
    }],
  });
  await expect(group).toHaveJSProperty("open", true);
  await expect(summary.locator(".activity-title")).toHaveText("rg activity-group web/src");
  await expect(list.locator("[data-activity-id]")).toHaveCount(22);
  expect(await list.evaluate(el => el.scrollTop)).toBe(0);
});

test("跨折叠工具活动组选区时阻止引用正式结果", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "跨折叠活动选区测试");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignment = detail.assignments[0];
  const { assignmentId } = assignment;
  const firstText = "第一段正式回复。";
  const secondText = "第二段正式回复。";
  const result = {
    ...assignment.result,
    text: firstText + secondText,
    messageBoundaries: [
      { id: "part-a", start: 0, end: firstText.length },
      { id: "part-b", start: firstText.length, end: firstText.length + secondText.length },
    ],
  };
  const at = new Date().toISOString();
  await page.route(url => url.pathname === `/api/tasks/${taskId}`, route => route.fulfill({
    json: {
      ...detail,
      assignments: [{
        ...assignment,
        result,
        processFeedback: { hasProcess: true, partsVersion: "v1" },
      }],
    },
  }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}/assignments/${assignmentId}/process-parts`, route => route.fulfill({
    json: {
      partsVersion: "v1",
      parts: [
        { type: "result-text", id: "part-a", start: 0, end: firstText.length },
        { type: "data-activity", id: "act-1", data: { kind: "read", title: "Read src/a.ts", status: "completed", at } },
        { type: "data-activity", id: "act-2", data: { kind: "edit", title: "Edit src/b.ts", status: "completed", at } },
        { type: "result-text", id: "part-b", start: firstText.length, end: firstText.length + secondText.length },
      ],
    },
  }));

  await page.setViewportSize({ width: 1320, height: 860 });
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const toolbar = page.getByRole("toolbar").filter({ has: page.getByRole("button", { name: "引用选段", exact: true }) });
  await card.getByText("过程消息", { exact: true }).click();
  const group = card.locator("details.activity-group");
  await expect(group).toBeVisible();
  await expect(group.locator("summary.activity-group-summary")).toContainText("Edit src/b.ts");

  const blocks = card.locator(".message-markdown");
  await expect(blocks).toHaveCount(2);
  // Selecting inside the first result block shows the quote toolbar.
  await blocks.first().evaluate(el => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode()!;
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await expect(toolbar).toBeVisible();

  // Selecting across the collapsed activity group hides the quote toolbar.
  const selectAcrossGroup = () => blocks.evaluateAll(([firstEl, secondEl]) => {
    const firstNode = document.createTreeWalker(firstEl, NodeFilter.SHOW_TEXT).nextNode()!;
    const secondNode = document.createTreeWalker(secondEl, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    range.setStart(firstNode, 0);
    range.setEnd(secondNode, secondNode.textContent!.length);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await selectAcrossGroup();
  await expect(toolbar).toBeHidden();

  // Selecting across the expanded activity group also keeps the quote toolbar hidden.
  await group.locator("summary.activity-group-summary").click();
  await expect(group).toHaveJSProperty("open", true);
  await selectAcrossGroup();
  await expect(toolbar).toBeHidden();
});

test("已完成轮次收起时不请求过程片段，展开过程消息后按需加载并缓存", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, interleavedLongReplyPrompt);
  const processPartsRequests: string[] = [];
  page.on("request", req => {
    if (new URL(req.url()).pathname.endsWith("/process-parts")) processPartsRequests.push(req.url());
  });

  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(".assignment");
  const process = assignment.locator(".message-process");
  const summary = process.locator("summary");
  const activity = assignment.locator("[data-activity-id]");

  await expect(assignment.getByText("正式交付结束。", { exact: true })).toBeVisible();
  await expect(summary).toHaveText("过程消息");
  await expect(assignment.getByText("正式结果", { exact: true })).toHaveCount(0);
  await expect(activity).toHaveCount(0);
  expect(processPartsRequests).toHaveLength(0);

  await summary.click();
  await expect(activity).toBeVisible();
  await expect(activity).toHaveText(/读取已完成/);
  await expect(assignment.getByText("正式结果", { exact: true })).toBeVisible();
  expect(processPartsRequests).toHaveLength(1);

  await summary.click();
  await expect(activity).toHaveCount(0);
  await expect(assignment.getByText("正式结果", { exact: true })).toHaveCount(0);
  await summary.click();
  await expect(activity).toBeVisible();
  await expect(assignment.getByText("正式结果", { exact: true })).toBeVisible();
  expect(processPartsRequests).toHaveLength(1);
});

test("未升级旧工作机事件流返回普通 404 时提示升级且不清理任务", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "旧工作机事件流测试");
  const events = await mockTaskEvents(page, taskId, () => ({
    status: 404,
    json: { message: `Route GET:/api/tasks/${taskId}/events not found`, error: "Not Found", statusCode: 404 },
  }));

  await page.goto(`${origin}/?task=${taskId}`);
  await expect(page.locator(".assignment")).toContainText("测试结果 1");
  const noticeButton = page.getByRole("button", { name: "同步失败", exact: true });
  await expect(noticeButton).toBeVisible();
  await noticeButton.click();
  await expect(page.getByText("该工作机不支持实时更新，请升级", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}`));
  await expect(page.locator(".assignment")).toContainText("测试结果 1");
  await page.waitForTimeout(200);
  expect(events.connections).toBe(1);
});

timelineTest("上下文占用浮层可压缩当前续聊会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "实时消息顺序" },
  });
  const { taskId } = await created.json();
  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).map(item => item.state)).toEqual(["succeeded"]);
  const [{ sessionId }] = await taskAssignments(origin, request, taskId);
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId, title: "原会话" }],
  } }));
  await page.goto(`${origin}/?task=${taskId}`);
  await chooseSessionMode(page, "new");
  await page.getByRole("combobox", { name: "执行工具", exact: true }).click();
  await page.getByRole("option", { name: "测试工具", exact: true }).click();
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption(sessionId);
  await page.keyboard.press("Escape");
  const contextRing = page.locator(".composer-toolbar .composer-submit").getByRole("button", { name: /^上下文占用/ });
  const details = page.getByRole("dialog", { name: "上下文占用" });
  const compact = details.getByRole("button", { name: "压缩上下文", exact: true });

  // Tapping the ring only opens the details; nothing is sent until the button is pressed.
  let sent = 0;
  page.on("request", request => {
    if (request.method() === "POST" && isBoundRequest(request.url(), `/api/tasks/${taskId}/assignments`)) sent++;
  });
  await contextRing.click();
  await expect(compact).toBeVisible();
  expect(sent).toBe(0);
  await page.keyboard.press("Escape");

  await input(page).fill("还没发出的草稿");
  await contextRing.click();
  await compact.click();
  await expect(details.getByRole("alert")).toHaveText("输入框已有内容，请先发送或清空后再压缩。");
  await expect(input(page)).toHaveText("还没发出的草稿");
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();

  await input(page).fill("");
  const sending = page.waitForRequest(request => request.method() === "POST" &&
    isBoundRequest(request.url(), `/api/tasks/${taskId}/assignments`));
  await contextRing.click();
  await compact.click();
  expect((await sending).postDataJSON()).toMatchObject({ instruction: "/compact" });
  await expect(details).toBeHidden();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).map(item => item.instruction))
    .toEqual(["实时消息顺序", "/compact"]);
});
