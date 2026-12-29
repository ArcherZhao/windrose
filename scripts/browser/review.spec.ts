import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { projectId, test } from "./fixtures.ts";
import { createDeliveredTask, input, isBoundRequest, openPendingNotice, send, taskAssignments } from "./helpers.ts";

const reviewTest = test.extend({ workstationMode: "review" });

const touchLayoutTest = test.extend({ hasTouch: true, workstationMode: "memory" });

touchLayoutTest("输入框上方的触屏工具栏在窄屏不溢出并显示状态", async ({ page, request, workstation }) => {
  await page.goto(`${workstation.origin}/?new`);
  await input(page).fill("检查派发栏状态与布局");
  const targets = page.getByRole("group", { name: "派发工具栏" });
  const project = targets.getByRole("combobox", { name: "项目", exact: true });
  const tool = targets.getByRole("combobox", { name: "执行工具", exact: true });
  const sessionPicker = targets.getByRole("button", { name: "切换会话", exact: true });
  const reviewSettings = targets.getByRole("button", { name: "审稿设置", exact: true });
  const context = targets.getByRole("button", { name: "打开上下文透视", exact: true });
  const options = targets.getByRole("button", { name: "派发选项", exact: true });
  await expect(targets.getByText("项目", { exact: true })).toHaveCount(0);
  await expect(targets.getByRole("checkbox", { name: "自动审稿", exact: true })).toHaveCount(0);
  await expect(context).toHaveAccessibleDescription(/上下文 · \d+ 项/);
  await expect(context).toHaveText("");
  for (const width of [280, 320, 390, 560, 700, 900, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    // Sample all edges together so responsive layout cannot shift between reads.
    const handles = await Promise.all([targets, input(page), project, tool, sessionPicker, reviewSettings, context, options]
      .map(locator => locator.elementHandle()));
    const [toolbar, editor, ...controls] = await page.evaluate(elements => elements.map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }), handles);
    await Promise.all(handles.map(handle => handle.dispose()));
    const [projectBounds, ...actions] = controls;
    const rows = width === 280 ? [[projectBounds], actions] : [controls];
    if (width === 280) expect(projectBounds.y + projectBounds.height).toBeLessThanOrEqual(actions[0].y);
    for (const row of rows) {
      let right = toolbar.x;
      for (const rect of row) {
        expect(rect.y + rect.height / 2, `${width}px 控件水平对齐`).toBeCloseTo(row[0].y + row[0].height / 2, 0);
        expect(rect.x, `${width}px 控件互不重叠`).toBeGreaterThanOrEqual(right);
        right = rect.x + rect.width;
        expect(right, `${width}px 控件位于工具栏内`).toBeLessThanOrEqual(toolbar.x + toolbar.width);
        expect(rect.y + rect.height).toBeLessThanOrEqual(editor.y);
      }
    }
    const [, , sessionButton, reviewButton, contextButton] = controls;
    expect(sessionButton.height).toBeGreaterThanOrEqual(38);
    expect(reviewButton.width).toBe(contextButton.width);
    expect(reviewButton.height).toBe(contextButton.height);
    await expect(context.locator(".lucide-layers")).toBeVisible();
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await page.route("**/api/sessions?**", route => route.fulfill({ json: {
    sessions: [{ sessionId: "touch-session", title: "触屏会话" }],
  } }));
  await sessionPicker.tap();
  await page.getByRole("button", { name: /^选择.*的已有会话…$/ }).tap();
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("touch-session");
  await page.keyboard.press("Escape");
  await expect(targets).toHaveAttribute("data-session-mode", "existing");
  expect(await targets.evaluate(element => {
    const toolbar = element.getBoundingClientRect();
    return [...element.children].every(control => control.getBoundingClientRect().right <= toolbar.right);
  })).toBe(true);
  await sessionPicker.tap();
  await page.getByRole("button", { name: "新会话", exact: true }).tap();
  await options.tap();
  await expect(page.getByRole("button", { name: /^自动审稿/ })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "保留文本草稿" })).toBeVisible();
  await page.keyboard.press("Escape");
  await context.tap();
  const inspector = page.getByRole("dialog", { name: "上下文透视" });
  await inspector.getByRole("checkbox", { name: "本次装配记忆" }).uncheck();
  await inspector.getByRole("button", { name: "关闭透视" }).tap();
  await expect(context).toHaveAccessibleDescription("上下文 · 已关闭");
  await expect(context.locator(".lucide-circle-off")).toBeVisible();
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks/context"));
  await send(page).tap();
  const dispatch = await accepted;
  expect(dispatch.status()).toBe(201);
  expect(dispatch.request().postDataJSON()).not.toHaveProperty("autoReview");

  const taskId = await createDeliveredTask(workstation.origin, request, "验证默认续聊 toolbar-session");
  await page.setViewportSize({ width: 280, height: 800 });
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  await sessionPicker.tap();
  await page.getByRole("button", { name: "新会话", exact: true }).tap();
  await expect(sessionPicker).toHaveAttribute("data-kind", "new");
  expect(await targets.evaluate(element => {
    const toolbar = element.getBoundingClientRect();
    return [...element.children].every(control => control.getBoundingClientRect().right <= toolbar.right);
  })).toBe(true);
});

reviewTest("已确认下线的审稿模型不能重新保存或直接派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "检查已下线审稿模型");
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  await page.addInitScript(({ key }) => localStorage.setItem(key, JSON.stringify({
    toolId: "fixture", modelId: "obsolete", reasoningEffort: "old",
  })), { key: `windrose.review.preference.${JSON.stringify([workstationUuid, projectId])}` });
  await page.route("**/api/tool-options?**", route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("modelId") === "obsolete") {
      return route.fulfill({ status: 422, json: { error: "模型已下线" } });
    }
    return route.fulfill({ json: {
      model: { currentValue: "m2", choices: [{ value: "m2", label: "M2" }] },
      reasoning: null, extras: [],
    } });
  });
  let dispatched = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/review")) dispatched++;
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator("#dispatch").getByRole("button", { name: "审稿设置", exact: true }).click();
  const settings = page.getByRole("group", { name: "审稿设置", exact: true });
  await expect(settings.getByRole("alert")).toContainText("已不可用");
  await expect(settings.getByRole("button", { name: "保存审稿设置" })).toBeDisabled();
  await page.keyboard.press("Escape");
  const result = page.locator(".assignment").first();
  await result.getByRole("button", { name: "审稿", exact: true }).click();
  await expect(result.getByRole("alert")).toContainText("已不可用");
  expect(dispatched).toBe(0);
});

reviewTest("输入框保存手动审稿设置，结果卡直发审稿，裁决和理由刷新后保留，可续聊原会话", async ({ page, workstation, request }) => {
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ response, json: { ...bootstrap, reviewDefaults: {
      ...bootstrap.reviewDefaults, toolOverrides: { fixture: { modelId: "standard", reasoningEffort: "medium" } },
    } } });
  });
  await page.route("**/api/tool-options?**", route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("toolId") !== "fixture") return route.continue();
    expect(query.get("projectId")).toBe(projectId);
    const modelId = query.get("modelId") ?? "standard";
    const critic = modelId === "critic-model";
    return route.fulfill({ json: {
      model: { currentValue: modelId, choices: [
        { value: "standard", label: "标准模型" }, { value: "critic-model", label: "审稿专用模型" },
      ] },
      reasoning: { currentValue: "low", choices: [
        { value: "low", label: "低" }, critic ? { value: "high", label: "高" } : { value: "medium", label: "中" },
      ] },
    } });
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const settings = page.getByRole("group", { name: "审稿设置", exact: true });
  await page.locator("#dispatch").getByRole("button", { name: "审稿设置", exact: true }).click();
  const tool = settings.getByRole("combobox", { name: "审稿工具" });
  await expect(tool).toHaveValue("alternate");
  await tool.selectOption("fixture");
  const model = page.getByRole("combobox", { name: "审稿模型", exact: true });
  const reasoning = page.getByRole("combobox", { name: "审稿推理强度" });
  await expect(page.getByRole("textbox", { name: /审稿模型|审稿推理强度/ })).toHaveCount(0);
  await expect(model.getByRole("option", { name: "默认 · 标准模型" })).toBeAttached();
  await expect(reasoning.getByRole("option", { name: "默认 · 中" })).toBeAttached();
  await reasoning.selectOption("medium");
  await model.selectOption({ label: "审稿专用模型" });
  await expect(reasoning).toHaveValue("");
  await expect(reasoning.getByRole("option", { name: "默认 · 低" })).toBeAttached();
  await expect(reasoning.getByRole("option", { name: "中", exact: true })).toHaveCount(0);
  await reasoning.selectOption({ label: "高" });
  await settings.getByRole("button", { name: "保存审稿设置", exact: true }).click();
  await expect(settings).toBeHidden();
  await input(page).fill("验证默认续聊 review-source");
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  const dispatch = await accepted;
  expect(dispatch.status()).toBe(201);
  expect(dispatch.request().postDataJSON()).not.toHaveProperty("autoReview");
  const { taskId, assignmentId } = await dispatch.json();
  const original = page.locator(`#assignment-${assignmentId}`);
  const replyActions = original.getByRole("group", { name: "回复操作", exact: true });
  const reviewAction = replyActions.getByRole("button", { name: "审稿", exact: true });
  await expect(reviewAction).toHaveText("审稿");
  await expect(replyActions.locator('button[aria-label="复制结果"] + button[aria-label="审稿"] + button[aria-label="审稿设置"]'))
    .toHaveCount(1);
  await expect(reviewAction).toBeEnabled();
  await expect(original.getByRole("group", { name: "快捷裁决", exact: true })).toHaveCount(0);
  await expect(original.getByRole("button", { name: /^(采纳|需返工|弃用)$/ })).toHaveCount(0);
  await page.reload();
  await expect(reviewAction).toBeEnabled();
  const reviewAccepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/review`));
  await reviewAction.click();
  const manualReview = await reviewAccepted;
  expect(manualReview.status()).toBe(201);
  expect(manualReview.request().postDataJSON()).toEqual({
    toolId: "fixture", modelId: "critic-model", reasoningEffort: "high",
  });
  await original.locator(".collaboration-branch").filter({ hasText: /请 .* 审稿/ }).click();
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await expect(review.locator(".review-badges")).toContainText("CONCERNS");
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await review.getByRole("textbox", { name: "裁决理由（可选）" }).fill("影响已经过核对");
  await review.getByRole("button", { name: "保存理由" }).click();
  await expect(review.getByRole("textbox", { name: "裁决理由（可选）" })).toBeHidden();
  await page.reload();
  await expect(review.getByRole("button", { name: "采纳原实现" })).toHaveAttribute("aria-pressed", "true");
  await expect(review.getByText("原派发裁决理由 · 影响已经过核对", { exact: true })).toBeVisible();
  const reasonWrites: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/verdict")) reasonWrites.push(request.url());
  });
  await review.getByRole("button", { name: "编辑原派发理由" }).click();
  await expect(review.getByRole("textbox", { name: "裁决理由（可选）" })).toHaveValue("影响已经过核对");
  await review.getByRole("button", { name: "关闭", exact: true }).click();
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await expect(review.getByRole("textbox", { name: "裁决理由（可选）" })).toBeVisible();
  await review.getByRole("button", { name: "关闭", exact: true }).click();
  expect(reasonWrites).toHaveLength(0);
  const reviewId = await review.getAttribute("data-assignment");
  const revision = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${reviewId}/verdict`));
  const acceptReplacement = dialog => dialog.accept();
  page.on("dialog", acceptReplacement);
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  expect((await revision).status()).toBe(200);
  expect((await taskAssignments(workstation.origin, request, taskId)).find(item =>
    item.assignmentId === assignmentId)?.verdict?.verdict).toBe("revised");
  await expect(input(page)).toHaveText(/补充边界测试/);
  page.off("dialog", acceptReplacement);
  await review.getByRole("button", { name: "补充原派发理由" }).click();
  await review.getByRole("textbox", { name: "裁决理由（可选）" }).fill("补上原派发的返工原因");
  const revisedReason = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/verdict`));
  await review.getByRole("button", { name: "保存理由" }).click();
  const savedReason = await revisedReason;
  expect(savedReason.status()).toBe(200);
  expect(savedReason.request().postDataJSON()).toEqual({
    verdict: "revised", reasonTags: [], note: "补上原派发的返工原因", reasonOnly: true,
  });
  await expect(review.getByText("原派发裁决理由 · 补上原派发的返工原因", { exact: true })).toBeVisible();
  const resumed = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const continuation = (await resumed).request().postDataJSON();
  expect(continuation.resumeFromAssignmentId).toBe(assignmentId);
  expect(continuation.revisionOfReviewId).toBe(reviewId);
  const reviewed = (await taskAssignments(workstation.origin, request, taskId)).find(item => item.assignmentId === reviewId);
  expect(continuation.instruction.slice(continuation.revisionQuoteRange.start, continuation.revisionQuoteRange.end)).toBe(reviewed.result.text);
  expect(continuation).not.toHaveProperty("autoReview");
  await page.unrouteAll({ behavior: "wait" });
});

reviewTest("审稿卡的旧理由无法覆盖其他客户端保存的新裁决", async ({ page, workstation, request }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "核对审稿裁决的并发写入");
  const [{ assignmentId }] = await taskAssignments(origin, request, taskId);
  await page.goto(`${origin}/?task=${taskId}`);
  const original = page.locator(`#assignment-${assignmentId}`);
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await original.getByRole("button", { name: "审稿", exact: true }).click();
  await original.locator(".collaboration-branch").filter({ hasText: /请 .* 审稿/ }).click();
  await expect(review.locator(".review-badges")).toContainText("CONCERNS");
  await review.getByRole("button", { name: "带意见回原会话修订", exact: true }).click();
  await review.getByRole("button", { name: "补充原派发理由", exact: true }).click();
  const oldReason = review.getByRole("textbox", { name: "裁决理由（可选）" });
  await oldReason.fill("这条理由属于旧的返工裁决");
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const verdictPath = `/api/tasks/${taskId}/assignments/${assignmentId}/verdict`;
  const updated = await request.post(`${origin}${verdictPath}`, {
    headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
    data: { verdict: "accepted" },
  });
  expect(updated.status()).toBe(200);
  const conflict = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), verdictPath));
  await review.getByRole("button", { name: "保存理由" }).click();
  const rejected = await conflict;
  expect(rejected.status()).toBe(409);
  expect((await rejected.json()).errorCode).toBe("VERDICT_CHANGED");
  await expect(review.getByRole("alert")).toContainText("裁决已");
  await expect(oldReason).toHaveValue("这条理由属于旧的返工裁决");
  expect((await taskAssignments(workstation.origin, request, taskId))[0].verdict).toMatchObject({
    verdict: "accepted", note: null,
  });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(review.getByRole("button", { name: "采纳原实现" })).toHaveAttribute("aria-pressed", "true");
  await review.getByRole("button", { name: "补充原派发理由" }).click();
  await expect(oldReason).toHaveValue("");
});

reviewTest("手动审稿显示工作区变化，驳回记录与无会话交接草稿可用", async ({ page, workstation, request }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "检测文件改动");
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const [source] = await taskAssignments(workstation.origin, request, taskId);
  const original = page.locator(`#assignment-${source.assignmentId}`);
  await original.getByRole("button", { name: "审稿", exact: true }).click();
  await original.locator(".collaboration-branch").filter({ hasText: /请 .* 审稿/ }).click();
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await expect(review.getByRole("alert")).toContainText("审稿期间检测到项目工作区发生变化");
  await expect(review.getByRole("alert")).toContainText("review-write.txt");
  await review.getByRole("button", { name: "驳回审稿意见" }).click();
  await expect(review.getByRole("textbox", { name: "裁决理由（可选）" })).toBeFocused();
  await review.getByRole("textbox", { name: "裁决理由（可选）" }).fill("此处允许这样做");
  await review.getByRole("button", { name: "保存理由" }).click();
  await expect(review.getByText("审稿裁决理由 · 此处允许这样做", { exact: true })).toBeVisible();
  await expect(review.getByRole("button", { name: "驳回审稿意见" })).toHaveAttribute("aria-pressed", "true");
  const publishedReview = (await taskAssignments(workstation.origin, request, taskId)).find(item => item.review);
  {
    using database = new DatabaseSync(workstation.databasePath);
    database.prepare("UPDATE assignment_reviews SET parsed_verdict = 'PASS' WHERE assignment_id = ?").run(publishedReview.assignmentId);
  }
  await page.reload();
  await expect(review.locator(".review-badges")).toContainText("PASS");
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await review.getByRole("button", { name: "补充原派发理由" }).click();
  await review.getByRole("textbox", { name: "裁决理由（可选）" }).fill("原结果已有验证");
  await review.getByRole("button", { name: "保存理由" }).click();
  await expect(review.getByText("原派发裁决理由 · 原结果已有验证", { exact: true })).toBeVisible();
  await page.goto(`${workstation.origin}/?task=${taskId}#assignment-${source.assignmentId}`);
  await expect(original).toBeAttached();
  await expect(original.getByRole("button", { name: "编辑理由", exact: true })).toHaveCount(0);
  await original.locator(".collaboration-branch").filter({ hasText: /请 .* 审稿/ }).click();
  await review.getByRole("button", { name: "编辑原派发理由", exact: true }).click();
  await review.getByRole("textbox", { name: "裁决理由（可选）" }).fill("原结果已有完整验证");
  await review.getByRole("button", { name: "保存理由" }).click();
  await expect(review.getByText("原派发裁决理由 · 原结果已有完整验证", { exact: true })).toBeVisible();
  await page.reload();
  await expect(review.getByText("原派发裁决理由 · 原结果已有完整验证", { exact: true })).toBeVisible();
  await expect(review.getByText("审稿裁决理由 · 此处允许这样做", { exact: true })).toBeVisible();
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  await expect(page.getByRole("region", { name: "交接结果", exact: true })).toBeVisible();
  await expect(input(page)).toHaveText(/根据以下独立审稿意见/);
  const handoff = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "提交交接", exact: true }).click();
  expect((await handoff).request().postDataJSON()).toMatchObject({
    sourceResultId: publishedReview.result.resultId, revisionOfReviewId: publishedReview.assignmentId,
  });
});

const touchReviewTest = reviewTest.extend({ hasTouch: true });
touchReviewTest("手机触屏下审稿裁决占满整行，按钮不低于 38px", async ({ page, workstation, request }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "触屏裁决按钮");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const original = page.locator(".assignment").first();
  await original.getByRole("button", { name: "审稿", exact: true }).tap();
  await original.locator(".collaboration-branch").filter({ hasText: /请 .* 审稿/ }).tap();
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await expect(review.getByRole("button", { name: "驳回审稿意见" })).toBeVisible();
  await expect(page.getByRole("group", { name: "快捷裁决", exact: true })).toHaveCount(0);
  const group = review.getByRole("group", { name: "审稿裁决", exact: true });
  await expect(group).toBeVisible();
  const sizes = await group.evaluate(element => ({
    group: element.getBoundingClientRect().width,
    row: element.closest(".agent-turn")!.getBoundingClientRect().width,
    buttons: [...element.querySelectorAll("button")].map(button => button.getBoundingClientRect().height),
  }));
  expect(sizes.group).toBeGreaterThanOrEqual(sizes.row - 1);
  expect(sizes.buttons).toHaveLength(3);
  for (const height of sizes.buttons) expect(height).toBeGreaterThanOrEqual(38);
});

reviewTest("旧版查无手动审稿回执后可派发其他任务，恢复支持时用原请求重新确认", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  let downgraded = false;
  let reviewStatus: number | undefined;
  const attempts: { key?: string; input: unknown }[] = [];
  const taskId = await createDeliveredTask(origin, request, "原交付");
  const bootstrap = await (await page.request.get(origin + "/api/bootstrap")).json();
  await page.route("**/api/bootstrap", route => downgraded
    ? route.fulfill({ json: { ...bootstrap, capabilities: { ...bootstrap.capabilities, independentReview: false } } })
    : route.continue());
  await page.route("**/review", async route => {
    attempts.push({ key: route.request().headers()["idempotency-key"], input: route.request().postDataJSON() });
    if (attempts.length > 1) reviewStatus = (await route.fetch()).status();
    await route.abort("failed");
  });
  await page.route("**/api/tool-options?**", route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("toolId") !== "alternate") return route.continue();
    expect(query.get("projectId")).toBe(projectId);
    if (!query.has("refresh") && !query.has("modelId")) {
      return route.fulfill({ status: 503, json: { error: "暂时无法读取选项" } });
    }
    return route.fulfill({ json: {
      model: { currentValue: "default", choices: [{ value: "保留模型", label: "保留模型" }] },
      reasoning: null,
    } });
  });
  await page.goto(origin + "/?task=" + taskId);
  await page.locator(".assignment").first().getByRole("button", { name: "审稿设置", exact: true }).click();
  const settings = page.getByRole("group", { name: "独立审稿设置" });
  await expect(settings.getByRole("status")).toHaveText("审稿选项读取失败：暂时无法读取选项");
  await settings.getByRole("button", { name: "重试", exact: true }).click();
  await expect(settings.getByRole("status")).toHaveText("当前模型未提供可选推理强度。");
  await expect(settings.getByRole("combobox", { name: "审稿推理强度" })).toBeDisabled();
  await expect(settings.getByRole("textbox", { name: /审稿模型|审稿推理强度/ })).toHaveCount(0);
  await settings.getByRole("combobox", { name: "审稿模型", exact: true }).selectOption("保留模型");
  await page.getByRole("textbox", { name: "补充关注点" }).fill("保留关注点");
  await page.getByRole("button", { name: "发起审稿" }).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  downgraded = true;
  await pending.getByRole("button", { name: "重试原请求" }).click();
  const recovery = await openPendingNotice(page, "待恢复派发");
  const retry = recovery.getByRole("button", { name: "重新确认原审稿请求" });
  await expect(retry).toBeDisabled();
  expect(attempts).toHaveLength(1);
  await page.goto(origin + "/?new");
  await openPendingNotice(page, "待恢复派发");
  await input(page).fill("继续派发其他任务");
  await expect(send(page)).toBeEnabled();
  await expect(recovery.getByText("保留关注点")).toBeVisible();
  await expect(recovery.getByText("保留模型")).toBeVisible();
  await recovery.locator("summary").click();
  const unrelated = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  expect((await unrelated).status()).toBe(201);
  expect(attempts).toHaveLength(1);
  downgraded = false;
  await page.reload();
  await openPendingNotice(page, "待恢复派发");
  await expect(retry).toBeEnabled();
  const recovered = page.waitForResponse(response => response.status() === 200 &&
    isBoundRequest(response.url(), `/api/commands/${attempts[0].key}`));
  await retry.click();
  await expect.poll(() => reviewStatus).toBe(201);
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  await recovered;
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  expect(attempts).toHaveLength(2);
  const rows = await taskAssignments(origin, request, taskId);
  expect(rows.filter(row => row.review)).toHaveLength(1);
});
