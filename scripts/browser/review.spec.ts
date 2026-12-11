import { expect } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { projectId, test } from "./fixtures.ts";
import { createDeliveredTask, input, isBoundRequest, openPendingNotice, send, sessionMode, taskAssignments } from "./helpers.ts";

const reviewTest = test.extend({ workstationMode: "review" });

test.describe("自动审稿叠加上下文", () => {
  test.use({ workstationMode: "memory" });

  test("确认冻结提示词后仍走审稿版本化路由", async ({ page, workstation }) => {
    await page.goto(`${workstation.origin}/?new`);
    await input(page).fill("带上下文与自动审稿的派发");
    await page.getByRole("checkbox", { name: "自动审稿" }).check();
    await page.getByRole("button", { name: "打开上下文透视", exact: true }).click();
    await page.getByRole("button", { name: "确认本次上下文" }).click();
    const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
      isBoundRequest(response.url(), "/api/tasks/reviewable"));
    await send(page).click();
    const dispatch = await accepted;
    expect(dispatch.status()).toBe(201);
    expect(dispatch.request().postDataJSON()).toMatchObject({
      autoReview: { toolId: "fixture" },
      context: { previewDigest: expect.stringMatching(/^[a-f0-9]{64}$/) },
    });
  });
});

const touchLayoutTest = test.extend({ hasTouch: true, workstationMode: "memory" });

touchLayoutTest("新任务输入框上方的触屏工具栏单行排布并显示状态", async ({ page, workstation }) => {
  await page.goto(`${workstation.origin}/?new`);
  await input(page).fill("检查派发栏状态与布局");
  const targets = page.getByRole("group", { name: "派发工具栏" });
  const project = targets.getByRole("combobox", { name: "项目", exact: true });
  const tool = targets.getByRole("combobox", { name: "执行工具", exact: true });
  const automatic = targets.getByRole("checkbox", { name: "自动审稿" });
  const context = targets.getByRole("button", { name: "打开上下文透视", exact: true });
  const options = targets.getByRole("button", { name: "派发选项", exact: true });
  await expect(targets.getByText("项目", { exact: true })).toHaveCount(0);
  await automatic.check();
  const reviewSettings = targets.getByRole("button", { name: /^审稿 · / });
  await expect(context).toHaveText(/上下文 · 静态/);
  for (const width of [280, 320, 390, 560, 700, 900, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    // Sample all edges together so responsive layout cannot shift between reads.
    const handles = await Promise.all([targets, input(page), project, tool, automatic, reviewSettings, context, options]
      .map(locator => locator.elementHandle()));
    const [toolbar, editor, ...controls] = await page.evaluate(elements => elements.map(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    }), handles);
    await Promise.all(handles.map(handle => handle.dispose()));
    let right = toolbar.x;
    for (const rect of controls) {
      expect(rect.y + rect.height / 2, `${width}px 控件位于同一行`).toBeCloseTo(toolbar.y + toolbar.height / 2, 0);
      expect(rect.x, `${width}px 控件互不重叠`).toBeGreaterThanOrEqual(right);
      right = rect.x + rect.width;
      expect(right, `${width}px 控件位于工具栏内`).toBeLessThanOrEqual(toolbar.x + toolbar.width);
      expect(rect.y + rect.height).toBeLessThanOrEqual(editor.y);
    }
    if (width === 700) {
      const summary = context.getByText(/上下文 · 静态/);
      await expect(summary).toBeVisible();
      const { scrollWidth, clientWidth } = await summary.evaluate(node => ({
        scrollWidth: node.scrollWidth, clientWidth: node.clientWidth,
      }));
      expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
    }
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(reviewSettings).toHaveAccessibleDescription("与执行工具相同");
  await expect(reviewSettings.locator(".lucide-triangle-alert")).toBeVisible();
  await reviewSettings.tap();
  await expect(page.getByText("当前与执行工具相同，建议切换异构工具以增强独立性。")).toBeVisible();
  await page.keyboard.press("Escape");
  await options.tap();
  await expect(page.getByRole("checkbox", { name: "保留文本草稿" })).toBeVisible();
  await page.keyboard.press("Escape");
  await context.tap();
  const inspector = page.getByRole("dialog", { name: "上下文透视" });
  await inspector.getByRole("checkbox", { name: "本次装配记忆" }).uncheck();
  await inspector.getByRole("button", { name: "关闭透视" }).tap();
  await expect(context).toHaveAccessibleDescription("上下文 · 已关闭");
  await expect(context.locator(".lucide-circle-off")).toBeVisible();
});

reviewTest("自动审稿走版本化派发，裁决和理由刷新后保留，可续聊原会话", async ({ page, workstation, request }) => {
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ response, json: { ...bootstrap, reviewDefaults: {
      ...bootstrap.reviewDefaults, toolOverrides: { alternate: { modelId: "standard", reasoningEffort: "medium" } },
    } } });
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const automatic = page.getByRole("checkbox", { name: "自动审稿" });
  await expect(automatic).not.toBeChecked();
  await automatic.check();
  await page.getByRole("button", { name: "审稿 · 接手工具 (medium)" }).click();
  await expect(page.getByRole("textbox", { name: "审稿推理强度" })).toHaveAttribute("placeholder", "medium");
  await page.getByRole("textbox", { name: "审稿模型" }).fill("critic-model");
  await expect(page.getByRole("textbox", { name: "审稿推理强度" })).toHaveAttribute("placeholder", "使用项目或工具默认值");
  await expect(page.getByRole("button", { name: "审稿 · 接手工具", exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "审稿推理强度" }).fill("high");
  await expect(page.getByRole("button", { name: "审稿 · 接手工具 (high)" })).toBeVisible();
  await input(page).fill("验证默认续聊 review-source");
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks/reviewable"));
  await send(page).click();
  const dispatch = await accepted;
  expect(dispatch.status()).toBe(201);
  expect(dispatch.request().postDataJSON().autoReview).toEqual({
    toolId: "alternate", modelId: "critic-model", reasoningEffort: "high",
  });
  const { taskId, assignmentId } = await dispatch.json();
  const original = page.locator(`#assignment-${assignmentId}`);
  await expect(original.getByRole("link", { name: "查看审稿" })).toBeVisible({ timeout: 15_000 });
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
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  expect((await revision).status()).toBe(200);
  expect((await taskAssignments(workstation.origin, request, taskId)).find(item =>
    item.assignmentId === assignmentId)?.verdict?.verdict).toBe("revised");
  await expect(input(page)).toHaveText(/补充边界测试/);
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
  expect((await resumed).request().postDataJSON().resumeFromAssignmentId).toBe(assignmentId);
  await page.unrouteAll({ behavior: "wait" });
});

reviewTest("旧理由表单无法覆盖另一张卡片保存的新裁决", async ({ page, workstation, request }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "核对两张卡片的裁决");
  const [{ assignmentId }] = await taskAssignments(workstation.origin, request, taskId);
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const original = page.locator(`#assignment-${assignmentId}`);
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await original.getByRole("button", { name: "独立审稿", exact: true }).click();
  await expect(review.locator(".review-badges")).toContainText("CONCERNS");
  await original.getByRole("button", { name: "需返工", exact: true }).click();
  const oldReason = original.getByRole("textbox", { name: "裁决理由（可选）" });
  await oldReason.fill("这条理由属于旧的返工裁决");
  await review.getByRole("button", { name: "采纳原实现" }).click();
  await expect(review.getByRole("button", { name: "采纳原实现" })).toHaveAttribute("aria-pressed", "true");
  const conflict = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/verdict`));
  await original.getByRole("button", { name: "保存理由" }).click();
  const rejected = await conflict;
  expect(rejected.status()).toBe(409);
  expect((await rejected.json()).errorCode).toBe("VERDICT_CHANGED");
  await expect(original.getByRole("alert")).toContainText("裁决已");
  await expect(oldReason).toHaveValue("这条理由属于旧的返工裁决");
  expect((await taskAssignments(workstation.origin, request, taskId))[0].verdict).toMatchObject({
    verdict: "accepted", note: null,
  });
});

reviewTest("手动审稿显示工作区变化，驳回记录与无会话交接草稿可用", async ({ page, workstation, request }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "检测文件改动");
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const original = page.locator(".assignment").first();
  await original.getByRole("button", { name: "独立审稿", exact: true }).click();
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
  await expect(original.getByText("裁决理由 · 原结果已有验证", { exact: true })).toBeVisible();
  await original.getByRole("button", { name: "编辑理由", exact: true }).click();
  await original.getByRole("button", { name: "精准", exact: true }).click();
  await original.getByRole("button", { name: "保存理由" }).click();
  await expect(original.getByText("裁决理由 · 精准 · 原结果已有验证", { exact: true })).toBeVisible();
  await page.reload();
  await expect(review.getByText("原派发裁决理由 · 精准 · 原结果已有验证", { exact: true })).toBeVisible();
  await expect(review.getByText("审稿裁决理由 · 此处允许这样做", { exact: true })).toBeVisible();
  await review.getByRole("button", { name: "带意见回原会话修订" }).click();
  await expect(page.getByRole("region", { name: "交接结果", exact: true })).toBeVisible();
  await expect(input(page)).toHaveText(/根据以下独立审稿意见/);
  const handoff = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "提交交接", exact: true }).click();
  expect((await handoff).request().postDataJSON().sourceResultId).toBe(publishedReview.result.resultId);
});

const touchReviewTest = reviewTest.extend({ hasTouch: true });
touchReviewTest("手机触屏下快捷裁决和审稿裁决都占满整行，按钮不低于 44px", async ({ page, workstation, request }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "触屏裁决按钮");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  await page.locator(".assignment").first().getByRole("button", { name: "独立审稿", exact: true }).tap();
  const review = page.locator(".assignment").filter({ has: page.locator(".review-badges") });
  await expect(review.getByRole("button", { name: "驳回审稿意见" })).toBeVisible();
  for (const name of ["快捷裁决", "审稿裁决"]) {
    const group = page.getByRole("group", { name, exact: true }).first();
    await expect(group).toBeVisible();
    const sizes = await group.evaluate(element => ({
      group: element.getBoundingClientRect().width,
      row: element.closest(".agent-turn")!.getBoundingClientRect().width,
      buttons: [...element.querySelectorAll("button")].map(button => button.getBoundingClientRect().height),
    }));
    expect(sizes.group, name).toBeGreaterThanOrEqual(sizes.row - 1);
    expect(sizes.buttons.length, name).toBe(3);
    for (const height of sizes.buttons) expect(height, name).toBeGreaterThanOrEqual(44);
  }
});

reviewTest("自动审稿请求遇到降级只核对回执，保留草稿并要求明确移除选项", async ({ page, workstation }) => {
  const { origin } = workstation;
  let downgraded = false;
  let receipts = 0;
  const posted: string[] = [];
  await page.route("**/api/bootstrap", async route => {
    if (!downgraded) return route.continue();
    const response = await route.fetch();
    const bootstrap = await response.json();
    await route.fulfill({ response, json: { ...bootstrap,
      capabilities: { ...bootstrap.capabilities, independentReview: false } } });
  });
  await page.route("**/api/tasks/reviewable", async route => {
    posted.push(new URL(route.request().url()).pathname);
    await route.abort("failed");
  });
  await page.route("**/api/commands/*", route => {
    receipts++;
    return route.continue();
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() === "POST") posted.push(new URL(route.request().url()).pathname);
    return route.continue();
  });
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await page.getByRole("checkbox", { name: "自动审稿" }).check();
  await input(page).fill("等待核对的审稿草稿");
  await send(page).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  downgraded = true;
  await pending.getByRole("button", { name: "重试原请求" }).click();
  const recovery = await openPendingNotice(page, "待恢复派发");
  const restore = recovery.getByRole("button", { name: "取回派发草稿" });
  await expect(restore).toBeEnabled();
  expect(posted).toHaveLength(1);
  expect(receipts).toBeGreaterThan(0);
  await restore.click();
  await expect(input(page)).toHaveText("等待核对的审稿草稿");
  await expect(page.getByRole("checkbox", { name: "自动审稿" })).toBeHidden();
  await expect(send(page)).toBeDisabled();
  await expect(page.getByRole("button", { name: "移除自动审稿" })).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
});

const memoryReviewTest = test.extend({ workstationMode: "memory" });

memoryReviewTest("自动审稿和上下文同时降级时分别确认，取回后保留原指令", async ({ page, workstation }) => {
  const { origin } = workstation;
  let downgraded = false;
  let posts = 0;
  const bootstrap = await (await page.request.get(origin + "/api/bootstrap")).json();
  await page.route("**/api/bootstrap", route => downgraded
    ? route.fulfill({ json: { ...bootstrap, capabilities: { ...bootstrap.capabilities, independentReview: false, contextCompiler: false } } })
    : route.continue());
  await page.route("**/api/tasks/reviewable", route => {
    posts++;
    expect(route.request().postDataJSON()).toMatchObject({ context: { enabled: true }, autoReview: { toolId: "fixture" } });
    return route.abort("failed");
  });
  await page.goto(origin + "/?new");
  await input(page).fill("保留双降级草稿");
  await page.getByRole("checkbox", { name: "自动审稿" }).check();
  await send(page).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  downgraded = true;
  await pending.getByRole("button", { name: "重试原请求" }).click();
  const recovery = await openPendingNotice(page, "待恢复派发");
  await recovery.getByRole("button", { name: "取回派发草稿" }).click();
  await page.getByRole("button", { name: "移除自动审稿" }).click();
  await expect(input(page)).toHaveText("保留双降级草稿");
  const consent = page.getByRole("button", { name: "确认不带上下文" });
  await expect(consent).toBeVisible();
  await send(page).click();
  await expect(consent).toBeVisible();
  await consent.click();
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  const response = await posted;
  expect(response.status()).toBe(201);
  const body = response.request().postDataJSON();
  expect(body).toMatchObject({ projectId, toolId: "fixture", instruction: "保留双降级草稿", clientSubmittedAt: expect.any(String) });
  expect(body).not.toHaveProperty("context");
  expect(body).not.toHaveProperty("autoReview");
  expect(posts).toBe(1);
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
  await page.goto(origin + "/?task=" + taskId);
  await page.getByRole("button", { name: "审稿设置", exact: true }).click();
  await page.getByRole("textbox", { name: "审稿模型" }).fill("保留模型");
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

reviewTest("切换任务保留未发送草稿的审稿覆写，成功发送后清除", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 草稿来源");
  const automatic = page.getByRole("checkbox", { name: "自动审稿" });
  await page.goto(origin + "/?task=" + taskId);
  await input(page).fill("切页后继续审稿");
  await automatic.check();
  await page.getByRole("button", { name: /^审稿 · / }).click();
  await page.getByRole("combobox", { name: "审稿工具" }).selectOption("alternate");
  await page.getByRole("textbox", { name: "审稿模型" }).fill("草稿模型");
  await page.getByRole("textbox", { name: "审稿推理强度" }).fill("high");
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await expect(automatic).not.toBeChecked();
  await page.goBack();
  await expect(input(page)).toHaveText("切页后继续审稿");
  await expect(automatic).toBeChecked();
  await sessionMode(page).selectOption("new");
  await page.getByRole("combobox", { name: "执行工具", exact: true }).click();
  await page.getByRole("option", { name: "测试工具", exact: true }).click();
  const posted = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/reviewable"));
  await send(page).click();
  const accepted = await posted;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON().autoReview).toEqual({ toolId: "alternate", modelId: "草稿模型", reasoningEffort: "high" });
  await expect(input(page)).toHaveText("");
  await expect(automatic).not.toBeChecked();
});
