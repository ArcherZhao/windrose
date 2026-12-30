import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import { composerSettingsMediaType } from "../../src/instruction-parts.ts";
import { projectId, toolId, test } from "./fixtures.ts";
import { addRound, chooseSessionMode, createDeliveredTask, input, isBoundRequest, keepInstructionsUnfolded, mockTaskEvents, openPendingNotice, openWorkstationPanel, openSessionMenu, readTaskSnapshot, send, sessionSwitch, sessionToolbar, submit, taskAssignments } from "./helpers.ts";

const defaultToolTest = test.extend({ workstationMode: "default-tool" });
const forkTest = test.extend({ workstationMode: "fork" });

defaultToolTest("新任务直接使用默认工具发送，也可改选其他工具", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/tool-options?**", route => {
    const requestedTool = new URL(route.request().url()).searchParams.get("toolId");
    if (requestedTool === toolId) return route.fulfill({ json: {
      model: { currentValue: "base", choices: [{ value: "base", label: "默认工具模型" }] },
      reasoning: { currentValue: "medium", choices: [{ value: "medium", label: "中" }, { value: "high", label: "高" }] },
      extras: [{ id: "fast-mode", currentValue: "off", choices: [
        { value: "off", label: "普通" }, { value: "fast", label: "快速" },
      ] }],
    } });
    if (requestedTool === "hermes") return route.fulfill({ json: {
      model: { currentValue: "alternate-model", choices: [{ value: "alternate-model", label: "接手工具模型" }] },
      reasoning: null,
      extras: [],
    } });
    return route.abort();
  });
  await page.goto(`${origin}/?new`);
  const picker = page.getByRole("combobox", { name: "执行工具", exact: true });
  const toolList = page.getByRole("listbox", { name: "执行工具", exact: true });
  await expect(picker).toHaveAccessibleDescription("测试工具");
  await expect(picker.locator(".composer-tool-initial")).toHaveText("测");
  await picker.click();
  await expect(toolList.getByRole("option", { name: "测试工具", selected: true })).toBeVisible();
  const availableOption = toolList.getByRole("option", { name: "接手工具" });
  await expect(availableOption).toBeEnabled();
  await expect(availableOption).toHaveText("接手工具");
  await expect(availableOption.locator("img")).toHaveAttribute("src", /\/hermes-[^/]+\.png$/);
  const unavailableOption = toolList.getByRole("option", { name: "不可用工具" });
  await expect(unavailableOption).toBeDisabled();
  await expect(unavailableOption).toHaveText("不可用工具 · 入口不可用");
  await expect(unavailableOption.locator("img")).toHaveAttribute("src", /\/deepseek-[^/]+\.png$/);
  await page.keyboard.press("Escape");
  await expect(toolList).toBeHidden();

  const modelTrigger = page.locator(".composer-toolbar").getByRole("button", { name: /^模型与推理/ });
  const model = page.getByRole("combobox", { name: "模型", exact: true });
  const reasoning = page.getByRole("group", { name: "推理强度", exact: true });
  const fastMode = page.getByRole("button", { name: "开启快速模式", exact: true });
  const closeModelSettings = page.getByRole("button", { name: "关闭模型设置", exact: true });
  await modelTrigger.click();
  await expect(model.getByRole("option", { name: "默认工具模型", exact: true })).toBeAttached();
  await expect(reasoning.getByRole("radio", { name: "高", exact: true })).toBeVisible();
  await expect(fastMode).toBeEnabled();
  await closeModelSettings.click();

  const responseForTask = () => page.waitForResponse(response =>
    response.request().method() === "POST" && isBoundRequest(response.url(), "/api/tasks"));
  const instruction = "直接用默认工具发送";
  await input(page).fill(instruction);
  await expect(send(page)).toBeEnabled();
  const [first] = await Promise.all([responseForTask(), send(page).click()]);
  expect(first.status()).toBe(201);
  expect(first.request().postDataJSON()).toMatchObject({ projectId, toolId, instruction });
  await expect(page.locator(".assignment").last()).toContainText("测试结果 1");

  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await picker.press("Enter");
  await expect(toolList.getByRole("option", { name: "测试工具", selected: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(availableOption).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toolList).toBeHidden();
  const toolIcon = picker.locator("img");
  await expect(toolIcon).toHaveAttribute("src", /\/hermes-[^/]+\.png$/);
  await toolIcon.evaluate((image: HTMLImageElement) => image.decode());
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
  expect(second.request().postDataJSON()).toMatchObject({ projectId, toolId: "hermes", instruction: alternateInstruction });
  await expect(page.locator(".assignment").last()).toContainText("测试结果 2");
});

test("已有任务默认续最近的可恢复会话，新任务默认新会话", async ({ page, request, workstation }) => {
  const { origin, databasePath, receivedPrompts } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 first-session");
  const taskApi = `${origin}/api/tasks/${taskId}`;
  const recent = await addRound(origin, request, taskId, { instruction: "验证默认续聊 latest-session" });
  const invalid = await addRound(origin, request, taskId, { instruction: "验证默认续聊 invalid-session" });
  const database = new DatabaseSync(databasePath);
  try {
    expect(database.prepare("UPDATE assignment_sessions SET scope = ? WHERE assignment_id = ?")
      .run("old-tool-config", invalid).changes).toBe(1);
  } finally {
    database.close();
  }
  await addRound(origin, request, taskId, { instruction: "这次交付没有会话 ID" });
  await page.goto(`${origin}/?task=${taskId}`);
  const instruction = input(page);
  await instruction.fill("沿用刚才的上下文");
  await instruction.press("Control+Enter");
  await expect(instruction.locator("br")).toHaveCount(2);
  await page.keyboard.insertText("继续补充");
  expect(await instruction.evaluate(element => {
    element.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    const allowed = element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    element.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    return allowed;
  })).toBe(true);
  const received = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/recent`));
  await instruction.press("Enter");
  const response = await received;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: recent, toolId });
  await expect.poll(() => receivedPrompts.at(-1)).toBe("沿用刚才的上下文\n继续补充");
  await expect(input(page)).toHaveText("");

  await chooseSessionMode(page, "new");
  await chooseSessionMode(page, "recent");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await chooseSessionMode(page, "new");
  await input(page).fill("验证默认续聊 fresh-session");
  const freshReceipt = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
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
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
  await expect(send(page)).toBeEnabled();
});

test.extend({ workstationMode: "timeline" })("交接首轮建立会话后，连续发送均排到交接会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 old-session");
  const [first] = await taskAssignments(origin, request, taskId);
  const response = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId: "alternate", sourceResultId: first.result.resultId, instruction: "另一工具并行输出" },
  });
  expect(response.status()).toBe(201);
  const { assignmentId } = await response.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[1]?.canQueueResume).toBe(true);
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const queue = page.getByRole("region", { name: "排队消息" });
  for (const text of ["跟进甲", "跟进乙"]) {
    await input(page).fill(text);
    await input(page).press("Enter");
    await expect(queue).toContainText(text);
    await expect(page.locator(".conversation-messages")).not.toContainText(text);
    expect((await taskAssignments(origin, request, taskId)).at(-1)).toMatchObject({
      state: "queued", targetSessionId: "second-conversation", resumeFromAssignmentId: assignmentId,
    });
  }
  await expect(queue.getByRole("listitem")).toHaveCount(2);
  workstation.releaseDelivery();
  await expect(queue).toHaveCount(0);
  await expect(page.locator(".conversation-messages")).toContainText("跟进乙");
});

test("运行中的会话可以在首次交付前排队，交付后继续原会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  const round = await addRound(origin, request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  await page.goto(`${origin}/?task=${taskId}`);
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await input(page).fill("继续当前会话");
  await expect(resume).toBeEnabled();
  const posted = page.waitForRequest(req => req.method() === "POST" && req.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await input(page).press("Enter");
  expect((await posted).postDataJSON()).toMatchObject({ resumeFromAssignmentId: round });
  const queue = page.getByRole("region", { name: "排队消息" });
  await expect(queue).toContainText("继续当前会话");
  await expect(queue).toContainText("会话 2");
  await expect(page.locator(".conversation-messages")).not.toContainText("继续当前会话");
  await expect(input(page)).toHaveText("");
  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");
  await expect(queue).toHaveCount(0);
  await expect(page.locator(".conversation-messages")).toContainText("继续当前会话");

  workstation.resetDelivery();
  await addRound(origin, request, taskId, { instruction: "等待会话交付", resumeFromAssignmentId: round }, "running");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(resume).toHaveAttribute("data-state", "running");
  await expect(resume).toBeEnabled();
  // Resolve the theme tokens in the page so the check follows the design system.
  const tokenColor = (value: string) => page.evaluate(background => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.background = background;
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, value);
  await page.mouse.move(0, 0);
  await expect(resume).toHaveCSS("background-color", await tokenColor("var(--warning)"));
  await resume.hover();
  await expect(resume).toHaveCSS("background-color", await tokenColor("color-mix(in srgb, var(--warning) 85%, var(--surface))"));
  await input(page).fill("在相同会话排队下一轮");
  const queued = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  expect((await queued).status()).toBe(201);
  expect((await taskAssignments(origin, request, taskId)).at(-1).state).toBe("queued");
});

test("关闭未选择的会话列表保留原派发和模型设置", async ({ page, workstation }) => {
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "m1", choices: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }] },
    reasoning: null, extras: [],
  } }));
  await page.goto(`${workstation.origin}/?new`);
  await input(page).fill("仍在原会话派发");
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("m2");
  await page.keyboard.press("Escape");
  await chooseSessionMode(page, "existing");
  await expect(page.getByRole("combobox", { name: "已有会话", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
  await expect(page.locator('input[name="modelId"]')).toHaveValue("m2");
  await expect(send(page)).toBeEnabled();
});

test("当前任务和新建任务选择已有会话时显示该会话的运行状态", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  await addRound(origin, request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "session-a", title: "空闲会话" }, { sessionId: "session-b", title: "运行中会话" }],
  } }));
  const sessions = page.getByRole("combobox", { name: "已有会话", exact: true });
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  for (const route of [`?task=${taskId}`, "?new"]) {
    await page.goto(`${origin}/${route}`);
    await expect(page.getByRole("combobox", { name: "会话方式", exact: true })).toHaveCount(0);
    const picker = sessionSwitch(page);
    await chooseSessionMode(page, "existing");
    await expect(picker).toHaveAttribute("aria-expanded", "true");
    await expect(sessions).toBeVisible();
    await sessions.selectOption("session-b");
    await expect(resume).toHaveAttribute("data-state", "running");
    await expect(resume).toBeEnabled();
    await sessions.selectOption("session-a");
    await expect(resume).toHaveAttribute("data-state", "ready");
  }
  await page.keyboard.press("Escape");
  await expect(sessions).toBeHidden();
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "existing");
  await input(page).fill("关闭选会话浮层后继续派发");
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await resume.click();
  const dispatched = await accepted;
  expect(dispatched.status()).toBe(201);
  expect(dispatched.request().postDataJSON()).toMatchObject({ sessionId: "session-a" });
});

test("较早会话仍在执行时，任务显示执行中且可以续较新的交付", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "验证默认续聊 first-session";
  const taskId = await createDeliveredTask(origin, request, objective);
  await addRound(origin, request, taskId, { instruction: "等待会话交付", sessionId: "first-session" }, "running");
  const latest = await addRound(origin, request, taskId, { instruction: "验证默认续聊 latest-session" });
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
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");
});

test("从较早的回复继续指定会话，刷新恢复草稿后仍发送到该会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 first-session");
  const [first] = await taskAssignments(origin, request, taskId);
  await addRound(origin, request, taskId, { instruction: "验证默认续聊 second-session" });
  await page.goto(`${origin}/?task=${taskId}`);

  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("继续第一条会话");
  await page.locator(`#collaboration-node-${first.assignmentId}`).click();
  const firstReply = page.locator(`[data-assignment="${first.assignmentId}"]`);
  await firstReply.getByRole("button", { name: "继续此会话", exact: true }).click();
  await expect(input(page)).toBeFocused();
  await expect(input(page)).toHaveText("继续第一条会话");
  await options.click();
  const saved = page.locator(".pwa-draft-version").filter({ hasText: /继续第一条会话.*含派发设置/ });
  await expect(saved).toBeVisible();
  await page.reload();
  await options.click();
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await expect(input(page)).toHaveText("继续第一条会话");
  await page.keyboard.press("Escape");
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const response = await accepted;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: first.assignmentId });
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1)).toMatchObject({
    state: "succeeded", sessionId: "first-session",
  });
});

test("总览和工作机队列能定位跨任务的会话占用派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "占用会话的任务");
  const target = await createDeliveredTask(origin, request, "等待同一会话的任务");
  const active = await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "shared-session" }, "running");
  await addRound(origin, request, target, { instruction: "等待另一任务释放会话", sessionId: "shared-session" }, "queued");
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

  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  const queued = page.getByRole("list", { name: "工作机队列" }).getByRole("listitem")
    .filter({ hasText: "等待另一任务释放会话" });
  await expect(queued).toContainText("等待同一会话 · 占用派发执行中");
  await expect(queued.getByRole("link", { name: "查看占用派发" })).toHaveAttribute("href", href);
});

test("取消排队后指令回到输入框并保留原会话，消息流只去掉该条", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "占用会话");
  const target = await createDeliveredTask(origin, request, "等待会话的原有回复");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "cancel-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "排队中的指令", sessionId: "cancel-session" }, "queued");

  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "cancel-session", title: "原会话" }],
  } }));
  await page.goto(`${origin}/?task=${target}`);
  const card = page.locator(`#assignment-${queued}`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(input(page)).toHaveText("排队中的指令");
  await expect(page.locator('form [name="sessionId"]')).toHaveValue("cancel-session");
  await expect(page.getByText("已取消排队派发。")).toBeVisible();
  expect((await taskAssignments(origin, request, target)).at(-1)).toMatchObject({ assignmentId: queued, state: "interrupted" });
  const messages = page.getByRole("region", { name: "任务内容" });
  await expect(messages.getByText("等待会话的原有回复", { exact: true })).toBeVisible();
  // The task summary skips the cancelled entry like the conversation does.
  const summary = (await (await request.get(`${origin}/api/bootstrap`)).json()).tasks.find(entry => entry.taskId === target);
  expect(summary).toMatchObject({ latestState: "succeeded", latestCancelledAt: null });

  // The default reading target skips the cancelled entry after a reload.
  await page.reload();
  await expect(messages.getByText("等待会话的原有回复", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);
});

test("取消排队前读不到原指令或拒绝替换草稿时，排队保持不变", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "保持排队占用会话");
  const target = await createDeliveredTask(origin, request, "保持排队等待会话");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "keep-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "保持排队的指令", sessionId: "keep-session" }, "queued");
  let cancels = 0;
  await page.route(`**/api/assignments/${queued}/cancel`, route => { cancels++; return route.continue(); });

  // From another task the instruction must be read first; a failed read leaves the queue alone.
  await page.goto(`${origin}/?task=${source}`);
  await page.route(url => url.pathname === `/api/tasks/${target}` && !url.search, route =>
    route.fulfill({ status: 503, json: { error: "暂时不可用" } }), { times: 1 });
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  const row = page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "保持排队的指令" });
  await row.getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(page.getByText(/未能读取原指令，排队未取消/)).toBeVisible();

  // Declining to replace a different draft keeps the queue entry too.
  await page.goto(`${origin}/?task=${target}`);
  await input(page).fill("另一份草稿");
  page.once("dialog", dialog => dialog.dismiss());
  await page.locator(`#assignment-${queued}`).getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(page.getByText("已保留排队，输入框未改动。")).toBeVisible();
  await expect(input(page)).toHaveText("另一份草稿");
  await expect(page.locator(`#assignment-${queued}`)).toBeVisible();
  expect(cancels).toBe(0);

  // A refused cancel (the entry already left the queue) leaves the composer as it was, even after a confirmed replace.
  await page.route(`**/api/assignments/${queued}/cancel`, route =>
    route.fulfill({ status: 409, json: { error: "派发已离开队列，无法取消排队" } }), { times: 1 });
  page.once("dialog", dialog => dialog.accept());
  await page.locator(`#assignment-${queued}`).getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(page.getByText(/派发已离开队列，无法取消排队/)).toBeVisible();
  await expect(input(page)).toHaveText("另一份草稿");
  await expect(page.locator(`#assignment-${queued}`)).toBeVisible();
  expect((await taskAssignments(origin, request, target)).at(-1)).toMatchObject({ assignmentId: queued, state: "queued" });
});

test("从工作机队列取消其他任务的排队，回到原任务并取回指令", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "队列占用会话");
  const target = await createDeliveredTask(origin, request, "队列等待会话");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "queue-cancel-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "队列里的指令", sessionId: "queue-cancel-session" }, "queued");

  await page.goto(`${origin}/?task=${source}`);
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  await page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "队列里的指令" })
    .getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`task=${target}`));
  await expect(input(page)).toHaveText("队列里的指令");
  await expect.poll(async () => (await taskAssignments(origin, request, target)).at(-1)?.state).toBe("interrupted");
  await expect(page.locator(`#assignment-${queued}`)).toHaveCount(0);
});

test("取消回执丢失后由后台核对确认时，原指令写回原任务且不跳转当前页面", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "回执丢失占用会话");
  const target = await createDeliveredTask(origin, request, "回执丢失等待会话");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "lost-receipt-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "回执丢失的指令", sessionId: "lost-receipt-session" }, "queued");
  // The cancel reaches the server, but its response never reaches the page.
  await page.route(`**/api/assignments/${queued}/cancel`, async route => {
    await route.fetch();
    await route.abort("connectionreset");
  }, { times: 1 });

  await page.goto(`${origin}/?task=${source}`);
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  await page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "回执丢失的指令" })
    .getByRole("button", { name: "取消排队", exact: true }).click();
  await expect.poll(async () => (await taskAssignments(origin, request, target)).at(-1)?.state).toBe("interrupted");

  // The background receipt check confirms the cancel; the draft goes to the original task while this page stays.
  await expect(page.getByText("已取消排队派发，原指令已放回原任务的输入框。")).toBeVisible();
  await expect(input(page)).not.toHaveText("回执丢失的指令");
  await expect(page).toHaveURL(new RegExp(`task=${source}`));
  await page.getByRole("navigation").getByRole("link", { name: /^回执丢失等待会话/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`task=${target}`));
  await expect(input(page)).toHaveText("回执丢失的指令");
  await expect(page.locator(`#assignment-${queued}`)).toHaveCount(0);
});

test("取消排队等待响应期间输入新草稿时，不覆盖新草稿并保留取回入口", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "等待响应占用会话");
  const target = await createDeliveredTask(origin, request, "等待响应目标任务");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "inflight-draft-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "原排队指令", sessionId: "inflight-draft-session" }, "queued");
  const releaseCancel = Promise.withResolvers<void>();
  const cancelSent = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "inflight-draft-session", title: "原会话" }],
  } }));
  await page.route(`**/api/assignments/${queued}/cancel`, async route => {
    cancelSent.resolve();
    await releaseCancel.promise;
    await route.continue();
  }, { times: 1 });

  await page.goto(`${origin}/?task=${target}`);
  const card = page.locator(`#assignment-${queued}`);
  await card.getByRole("button", { name: "取消排队", exact: true }).click();
  await cancelSent.promise;
  // User types a new draft while the cancel request is in flight.
  await input(page).fill("刚输入的新草稿");
  releaseCancel.resolve();

  await expect(card).toHaveCount(0);
  await expect(input(page)).toHaveText("刚输入的新草稿");
  const retrieve = page.getByRole("button", { name: "取回原指令", exact: true });
  await expect(retrieve).toBeVisible();

  // Declining replace keeps both the new draft and the recovery entry.
  page.once("dialog", dialog => dialog.dismiss());
  await retrieve.click();
  await expect(input(page)).toHaveText("刚输入的新草稿");
  await expect(retrieve).toBeVisible();

  // Clearing the new draft lets the user retrieve the original instruction without losing anything.
  await input(page).fill("");
  await retrieve.click();
  await expect(input(page)).toHaveText("原排队指令");
  await expect(page.locator('form [name="sessionId"]')).toHaveValue("inflight-draft-session");
  await expect(retrieve).toHaveCount(0);
});

test("取消回执延迟确认后读取原指令失败时，保留恢复记录并支持刷新后重试取回并重发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const source = await createDeliveredTask(origin, request, "延迟读取占用会话");
  const target = await createDeliveredTask(origin, request, "延迟读取目标任务");
  await addRound(origin, request, source, { instruction: "等待会话交付", sessionId: "delayed-read-session" }, "running");
  const queued = await addRound(origin, request, target, { instruction: "延迟恢复的指令", sessionId: "delayed-read-session" }, "queued");
  let failTargetReads = false;
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "delayed-read-session", title: "延迟恢复会话" }],
  } }));
  await page.route(`**/api/assignments/${queued}/cancel`, async route => {
    await route.fetch();
    failTargetReads = true;
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.route(url => url.pathname === `/api/tasks/${target}` && !url.search, route =>
    failTargetReads ? route.fulfill({ status: 503, json: { error: "目标任务暂时不可用" } }) : route.continue());

  await page.goto(`${origin}/?task=${source}`);
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  await page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "延迟恢复的指令" })
    .getByRole("button", { name: "取消排队", exact: true }).click();
  await expect.poll(async () => (await taskAssignments(origin, request, target)).at(-1)?.state).toBe("interrupted");

  // Delayed receipt confirmation fails to read the original instruction, but keeps a retryable recovery notice.
  const retrieve = page.getByRole("button", { name: "取回原指令", exact: true });
  await expect(retrieve).toBeVisible();
  await expect(page.getByText("已取消排队，但未能读取原指令")).toBeVisible();

  // Recovery survives reload; once the server is reachable again, clicking restores both text and original session,
  // and the user can immediately resend to that session.
  failTargetReads = false;
  await page.reload();
  await expect(retrieve).toBeVisible();
  await retrieve.click();
  await expect(page).toHaveURL(new RegExp(`task=${target}`));
  await expect(input(page)).toHaveText("延迟恢复的指令");
  await expect(page.locator('form [name="sessionId"]')).toHaveValue("delayed-read-session");
  await expect(retrieve).toHaveCount(0);

  const submitButton = page.locator('#dispatch button[type="submit"]');
  const resent = page.waitForRequest(req => req.method() === "POST" && isBoundRequest(req.url(), `/api/tasks/${target}/assignments`));
  await expect(submitButton).toBeEnabled();
  await submitButton.click();
  expect((await resent).postDataJSON()).toMatchObject({
    instruction: "延迟恢复的指令",
    sessionId: "delayed-read-session",
  });
});

forkTest("跨任务定点分叉取消排队后回到来源任务并保留目标任务，经真实服务端重发并交付到目标任务", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  // Probe the real codex session scope via a failed resume, then seed a delivered cursor-fork source in sourceTask.
  const probe = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "original-session", instruction: "初始化分叉作用域" },
  });
  expect(probe.status()).toBe(201);
  const { taskId: sourceTask, assignmentId: probeId } = await probe.json();
  await expect.poll(async () => (await taskAssignments(origin, request, sourceTask))[0].state).toBe("failed");

  const targetCreated = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "forked-session", instruction: "跨任务分叉目标" },
  });
  expect(targetCreated.status()).toBe(201);
  const { taskId: targetTask } = await targetCreated.json();
  await expect.poll(async () => (await taskAssignments(origin, request, targetTask))[0].state).toBe("succeeded");

  const originRoundId = randomUUID();
  const originResultId = randomUUID();
  const queuedForkId = randomUUID();
  const points = [{ cursorId: "after-answer", boundary: "after", canFork: true,
    anchor: { type: "agent_message", position: "after", messageId: "a" } }];
  using db = new DatabaseSync(databasePath);
  const { scope } = db.prepare("SELECT scope FROM assignment_sessions WHERE assignment_id = ?")
    .get(probeId) as { scope: string };
  db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, 'codex', '来源首轮', 'succeeded')`)
    .run(originRoundId, sourceTask);
  db.prepare(`INSERT INTO results (id, assignment_id, text) VALUES (?, ?, '来源交付结果')`)
    .run(originResultId, originRoundId);
  db.prepare(`INSERT INTO assignment_sessions (assignment_id, scope, session_id, cursor_id, cursor_position, fork_points)
    VALUES (?, ?, 'original-session', 'after-answer', 'after', ?)`)
    .run(originRoundId, scope, JSON.stringify(points));
  db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, 'codex', '跨任务分叉重发指令', 'queued')`)
    .run(queuedForkId, targetTask);
  db.prepare(`INSERT INTO assignment_sessions
    (assignment_id, scope, requested_session_id, fork_from_assignment_id, fork_delivered_from_assignment_id, fork_cursor_id)
    VALUES (?, ?, 'original-session', ?, ?, 'after-answer')`)
    .run(queuedForkId, `fork:${scope}`, queuedForkId, originRoundId);

  await page.goto(`${origin}/?task=${targetTask}`);
  const card = page.locator(`#assignment-${queuedForkId}`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "取消排队", exact: true }).click();

  // Recovery navigates to the fork's origin task, preserves targetTask, and resends via the real /assignments/fork API.
  await expect(page).toHaveURL(new RegExp(`task=${sourceTask}`));
  await expect(page.locator("#dispatch")).toHaveAttribute("aria-label", "分叉续聊");
  await expect(page.locator("#dispatch")).toContainText("跨任务分叉目标");
  await expect(input(page)).toHaveText("跨任务分叉重发指令");
  const confirmFork = page.getByRole("button", { name: "确认分叉并发送", exact: true });
  await expect(confirmFork).toBeEnabled();
  await confirmFork.click();

  await expect.poll(async () => {
    const items = await taskAssignments(origin, request, targetTask);
    const delivered = items.find((item: { assignmentId: string; state: string; instruction: string }) =>
      item.assignmentId !== queuedForkId && item.instruction === "跨任务分叉重发指令");
    return delivered && {
      state: delivered.state,
      sessionId: delivered.sessionId,
      forkDeliveredFromAssignmentId: delivered.forkDeliveredFromAssignmentId,
      forkCursorId: delivered.forkCursorId,
    };
  }).toEqual({
    state: "succeeded",
    sessionId: "forked-session",
    forkDeliveredFromAssignmentId: originRoundId,
    forkCursorId: "after-answer",
  });
});

forkTest("恢复型分叉取消排队后保留分叉来源，即时取消和延迟取回均经真实分叉接口重发至新分支", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const firstCreated = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "original-session", instruction: "即时恢复型分叉原失败" },
  });
  expect(firstCreated.status()).toBe(201);
  const { taskId, assignmentId: failedId } = await firstCreated.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("failed");

  // Block original-session so the real recovery fork stays queued.
  const blockerId = randomUUID();
  using db = new DatabaseSync(databasePath);
  db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
    VALUES (?, ?, 'codex', '会话占位', 'needs_check', 'original-session')`).run(blockerId, taskId);
  const enqueued = await request.post(`${origin}/api/tasks/${taskId}/assignments/fork`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId: "codex", instruction: "即时恢复型分叉指令", forkFromAssignmentId: failedId },
  });
  expect(enqueued.status()).toBe(201);
  const { assignmentId: queuedForkId } = await enqueued.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))
    .find((item: { assignmentId: string }) => item.assignmentId === queuedForkId)?.state).toBe("queued");

  // Immediate cancel preserves fork source (not plain existing parent session).
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${queuedForkId}`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "取消排队", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.locator("#dispatch")).toHaveAttribute("aria-label", "分叉续聊");
  await expect(input(page)).toHaveText("即时恢复型分叉指令");
  await expect(page.locator('form [name="sessionId"]')).toHaveCount(0);

  // Release blocker and resend via real /assignments/fork -> delivers on forked-session.
  db.prepare("UPDATE assignments SET state = 'interrupted' WHERE id = ?").run(blockerId);
  const confirmFork = page.getByRole("button", { name: "确认分叉并发送", exact: true });
  await expect(confirmFork).toBeEnabled();
  await confirmFork.click();
  await expect.poll(async () => {
    const resent = (await taskAssignments(origin, request, taskId))
      .find((item: { assignmentId: string; instruction: string }) =>
        item.assignmentId !== queuedForkId && item.instruction === "即时恢复型分叉指令");
    return resent && { state: resent.state, sessionId: resent.sessionId, forkFromAssignmentId: resent.forkFromAssignmentId };
  }).toEqual({ state: "succeeded", sessionId: "forked-session", forkFromAssignmentId: failedId });

  // Delayed receipt confirmation after failed read + reload also preserves recovery fork source.
  const secondCreated = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: "codex", sessionId: "original-session", instruction: "延迟恢复型分叉原失败" },
  });
  expect(secondCreated.status()).toBe(201);
  const { taskId: task2, assignmentId: failed2 } = await secondCreated.json();
  await expect.poll(async () => (await taskAssignments(origin, request, task2))[0].state).toBe("failed");

  const blocker2 = randomUUID();
  db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
    VALUES (?, ?, 'codex', '延迟占位', 'needs_check', 'original-session')`).run(blocker2, task2);
  const enqueued2 = await request.post(`${origin}/api/tasks/${task2}/assignments/fork`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId: "codex", instruction: "延迟恢复型分叉指令", forkFromAssignmentId: failed2 },
  });
  expect(enqueued2.status()).toBe(201);
  const { assignmentId: queuedFork2 } = await enqueued2.json();

  let failTask2 = false;
  await page.route(`**/api/assignments/${queuedFork2}/cancel`, async route => {
    await route.fetch();
    failTask2 = true;
    await route.abort("connectionreset");
  }, { times: 1 });
  await page.route(url => url.pathname === `/api/tasks/${task2}` && !url.search, route =>
    failTask2 ? route.fulfill({ status: 503, json: { error: "暂时不可用" } }) : route.continue());

  await page.goto(`${origin}/?task=${taskId}`);
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  await page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "延迟恢复型分叉指令" })
    .getByRole("button", { name: "取消排队", exact: true }).click();
  await expect.poll(async () => (await taskAssignments(origin, request, task2))
    .find((item: { assignmentId: string }) => item.assignmentId === queuedFork2)?.state).toBe("interrupted");

  const retrieve = page.getByRole("button", { name: "取回原指令", exact: true });
  await expect(retrieve).toBeVisible();
  failTask2 = false;
  db.prepare("UPDATE assignments SET state = 'interrupted' WHERE id = ?").run(blocker2);
  await page.reload();
  await expect(retrieve).toBeVisible();
  await retrieve.click();

  await expect(page).toHaveURL(new RegExp(`task=${task2}`));
  await expect(page.locator("#dispatch")).toHaveAttribute("aria-label", "分叉续聊");
  await expect(input(page)).toHaveText("延迟恢复型分叉指令");
  await expect(confirmFork).toBeEnabled();
  await confirmFork.click();
  await expect.poll(async () => {
    const resent = (await taskAssignments(origin, request, task2))
      .find((item: { assignmentId: string; instruction: string }) =>
        item.assignmentId !== queuedFork2 && item.instruction === "延迟恢复型分叉指令");
    return resent && { state: resent.state, sessionId: resent.sessionId, forkFromAssignmentId: resent.forkFromAssignmentId };
  }).toEqual({ state: "succeeded", sessionId: "forked-session", forkFromAssignmentId: failed2 });
});

test("跨工作机交接取消排队后恢复完整材料到新任务，重发经真实服务端保留交接正文", async ({ page, request, workstation }) => {
  const { origin, receivedPrompts } = workstation;
  // Hold all 4 concurrent execution slots so the real external-handoff task stays queued.
  for (let index = 0; index < 4; index++) {
    const hold = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction: "等待会话交付" },
    });
    expect(hold.status()).toBe(201);
    const { taskId: holdTask } = await hold.json();
    await expect.poll(async () => (await taskAssignments(origin, request, holdTask))[0].state).toBe("running");
  }
  const externalMaterial = {
    kind: "external",
    source: {
      workstationUuid: randomUUID(),
      projectId: "remote-project",
      taskId: "remote-task",
      assignmentId: "remote-assignment",
      resultId: "remote-result",
      label: "远端开发机",
    },
    quote: { objective: "远端原始目标", text: "远端交付的关键上下文正文" },
    evidence: { text: "远端核对差异证据" },
  };
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const created = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
    data: { projectId, toolId, instruction: "跨机续办指令", material: externalMaterial },
  });
  expect(created.status()).toBe(201);
  const { taskId: externalTask, assignmentId: queuedExternalId } = await created.json();
  await expect.poll(async () => (await taskAssignments(origin, request, externalTask))[0].state).toBe("queued");

  await page.goto(`${origin}/?task=${externalTask}`);
  const card = page.locator(`#assignment-${queuedExternalId}`);
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "取消排队", exact: true }).click();

  // Cancelling restores the full external handoff material and instruction into the new-task composer.
  await expect(page).toHaveURL(/\/\?new/);
  await expect(input(page)).toHaveText("跨机续办指令");
  await expect(page.locator("#dispatch")).toContainText("远端开发机");
  await expect(page.locator("#dispatch")).toContainText("远端交付的关键上下文正文");
  await expect(page.locator("#dispatch")).toContainText("远端核对差异证据");

  workstation.releaseDelivery();
  const createdResent = page.waitForResponse(res => res.request().method() === "POST" &&
    isBoundRequest(res.url(), "/api/tasks") && res.status() === 201);
  const submitButton = page.locator('#dispatch button[type="submit"]');
  await expect(submitButton).toBeEnabled();
  await submitButton.click();
  const { taskId: resentTaskId } = await (await createdResent).json();
  expect(resentTaskId).not.toBe(externalTask);
  await expect.poll(async () => (await taskAssignments(origin, request, resentTaskId))[0].state).toBe("succeeded");
  const [resentAssignment] = await taskAssignments(origin, request, resentTaskId);
  expect(resentAssignment.externalHandoff).toEqual(externalMaterial);
  expect(receivedPrompts.some(prompt =>
    prompt.includes("远端交付的关键上下文正文") && prompt.includes("远端核对差异证据") && prompt.includes("跨机续办指令"),
  )).toBe(true);
});

test("后台核对确认其他任务的分叉取消时，不改动当前任务的输入框和分叉来源", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const currentTask = await createDeliveredTask(origin, request, "当前停留任务");
  const otherTask = await createDeliveredTask(origin, request, "验证默认续聊 后台分叉目标任务");
  const [otherRound] = await taskAssignments(origin, request, otherTask);
  const queuedForkId = randomUUID();
  const points = [{ cursorId: "other-after", boundary: "after", canFork: true,
    anchor: { type: "agent_message", position: "after", messageId: "b" } }];
  using db = new DatabaseSync(databasePath);
  db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, 'queued')`)
    .run(queuedForkId, otherTask, toolId, "后台分叉原指令");
  db.prepare(`INSERT INTO assignment_sessions
    (assignment_id, scope, requested_session_id, fork_from_assignment_id, fork_delivered_from_assignment_id, fork_cursor_id)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run(queuedForkId, "fork-scope", "fork-session", queuedForkId, otherRound.assignmentId, "other-after");

  await page.route(url => url.pathname === `/api/tasks/${otherTask}` && url.searchParams.get("view") !== "bodies", async route => {
    const response = await route.fetch();
    const detail = await response.json();
    await route.fulfill({ response, json: {
      ...detail,
      assignments: detail.assignments?.map((item: { assignmentId: string }) =>
        item.assignmentId === otherRound.assignmentId ? { ...item, forkPoints: points } : item),
    } });
  });
  await page.route(`**/api/assignments/${queuedForkId}/cancel`, async route => {
    await route.fetch();
    await route.abort("connectionreset");
  }, { times: 1 });

  await page.goto(`${origin}/?task=${currentTask}`);
  await input(page).fill("当前任务的草稿");
  await openWorkstationPanel(page);
  await page.getByText(/工作机队列 · 1 条等待/).click();
  await page.getByRole("list", { name: "工作机队列" }).getByRole("listitem").filter({ hasText: "后台分叉原指令" })
    .getByRole("button", { name: "取消排队", exact: true }).click();
  await expect.poll(async () => (await taskAssignments(origin, request, otherTask)).at(-1)?.state).toBe("interrupted");

  // Background check restores otherTask's fork without disturbing currentTask's composer or fork source.
  await expect(page.getByText("已取消排队派发，原指令已放回原任务的输入框。")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`task=${currentTask}`));
  await expect(page.locator("#dispatch")).not.toHaveAttribute("aria-label", "分叉续聊");
  await expect(input(page)).toHaveText("当前任务的草稿");

  // Opening otherTask shows its restored fork source and instruction.
  await page.getByRole("navigation").getByRole("link", { name: /^验证默认续聊 后台分叉目标任务/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`task=${otherTask}`));
  await expect(page.locator("#dispatch")).toHaveAttribute("aria-label", "分叉续聊");
  await expect(input(page)).toHaveText("后台分叉原指令");
});

test("从总览打开阻塞派发，可远程停止旧执行或只取回草稿", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const source = await createDeliveredTask(origin, request, "验证默认续聊 old-session");
  const [old] = await taskAssignments(origin, request, source);
  for (let index = 0; index < 24; index++) await addRound(origin, request, source, { instruction: `较新的派发 ${index + 1}` });
  const target = await createDeliveredTask(origin, request, "等待旧派发完成核对");
  using db = new DatabaseSync(databasePath);
  db.prepare("DELETE FROM results WHERE assignment_id = ?").run(old.assignmentId);
  db.prepare("UPDATE assignments SET state = 'needs_check', error = ?, execution_session_id = ? WHERE id = ?")
    .run("原进程待核对", "old-session", old.assignmentId);
  db.prepare("UPDATE assignment_sessions SET requested_session_id = ? WHERE assignment_id = ?").run("old-session", old.assignmentId);
  await addRound(origin, request, target, { instruction: "旧版应保留待核对阻塞", sessionId: "old-session" }, "queued");

  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const row = overview.getByRole("listitem").filter({ hasText: "等待旧派发完成核对" });
  await expect(row).toContainText("等待同一会话 · 占用派发待核对");
  await row.getByRole("link", { name: "查看阻塞此派发的待核对记录" }).click();
  await expect(page).toHaveURL(`${origin}/?task=${source}#assignment-${old.assignmentId}`);
  const original = page.locator(`#assignment-${old.assignmentId}`);
  await expect(original.getByRole("checkbox", { name: "已在工作机核对旧执行及其写操作均已停止" })).toHaveCount(0);
  await expect(original.getByRole("textbox", { name: "核对备注" })).toHaveCount(0);
  const stopPath = `/api/assignments/${old.assignmentId}/stop`;
  const outbound = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === stopPath);
  await original.getByRole("button", { name: "停止旧执行", exact: true }).click();
  const stop = await outbound;
  expect(stop.postDataJSON()).toEqual({});
  expect(stop.headers()["idempotency-key"]).toBeTruthy();
  expect(stop.headers()["x-windrose-expected-workstation"]).toBeTruthy();
  const rejected = await stop.response();
  expect(rejected?.status()).toBe(409);
  const { error } = await rejected!.json();
  expect(error).toContain("旧执行没有可验证的进程归属");
  await expect(page.getByRole("alert").filter({ hasText: error })).toBeVisible();

  const writes: string[] = [];
  page.on("request", request => { if (request.method() === "POST") writes.push(request.url()); });
  await original.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("验证默认续聊 old-session");
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
  await expect(page.getByRole("status").filter({ hasText: "已取回派发草稿。旧执行可能仍在修改原项目。" })).toBeVisible();
  expect(writes).toEqual([]);
  expect((await taskAssignments(origin, request, source)).find(item => item.assignmentId === old.assignmentId)?.state).toBe("needs_check");
  expect((await taskAssignments(origin, request, target)).at(-1)?.state).toBe("queued");

  const confirm = original.getByRole("button", { name: "在本机确认已停止", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await confirm.click();
  expect(writes).toEqual([]);

  page.once("dialog", dialog => dialog.accept());
  const confirmed = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/assignments/${old.assignmentId}/confirm-stopped`));
  await confirm.click();
  expect((await confirmed).status()).toBe(200);
  await expect.poll(async () => (await taskAssignments(origin, request, target)).at(-1)?.state).toBe("succeeded");
  expect((await taskAssignments(origin, request, source)).find(item => item.assignmentId === old.assignmentId)?.state).toBe("failed");
  await expect(input(page)).toHaveText("验证默认续聊 old-session");
});

test("取回旧执行的草稿时沿用同一交接来源的固定材料", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const taskId = await createDeliveredTask(origin, request, "交付原结果");
  const [{ result }] = await taskAssignments(origin, request, taskId);
  const path = `/api/tasks/${taskId}/assignments/material`;
  const instruction = "检查此前的交接材料";
  const material = "原轮固定的交接材料";
  const accepted = await request.post(origin + path, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId, instruction, sourceResultId: result.resultId, material: { text: material } },
  });
  expect(accepted.status()).toBe(201);
  const { assignmentId } = await accepted.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1)?.state).toBe("succeeded");
  using db = new DatabaseSync(databasePath);
  db.prepare("DELETE FROM results WHERE assignment_id = ?").run(assignmentId);
  db.prepare("UPDATE assignments SET state = 'needs_check' WHERE id = ?").run(assignmentId);

  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  await page.locator(`#assignment-${assignmentId}`).getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText(instruction);
  expect(workstation.executions).toBe(2);
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText(material);
  await preview.getByRole("button", { name: "关闭预览" }).click();
  const sending = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
  await page.getByRole("button", { name: "提交交接" }).click();
  const submitted = await sending;
  expect(submitted.status()).toBe(201);
  expect(submitted.request().postDataJSON()).toMatchObject({
    sourceResultId: result.resultId, material: { reuseFromAssignmentId: assignmentId },
  });
});

test("待核对队列翻页后，核对数量不变也会刷新当前页", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const taskId = await createDeliveredTask(origin, request, "待核对分页");
  using db = new DatabaseSync(databasePath);
  const insert = db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state)
    VALUES (?, ?, ?, ?, 'needs_check')`);
  for (let index = 1; index <= 13; index++) insert.run(`check-${index}`, taskId, toolId, `第 ${index} 条核对`);

  await page.goto(`${origin}/?new`);
  await openWorkstationPanel(page);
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
  test(`${deniedRead}失去访问后清除侧栏队列和原任务快照`, async ({ page, request, workstation }) => {
    const { origin, databasePath } = workstation;
    const title = "工作机详情中的已交付任务";
    const taskId = await createDeliveredTask(origin, request, title);
    using db = new DatabaseSync(databasePath);
    db.prepare("INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, 'needs_check')")
      .run(randomUUID(), taskId, toolId, "权限变更前的核对记录");
    let status = 200;
    let statusDenied = false;
    let resolveDenied: (() => void) | undefined;
    const deniedEvent = new Promise<void>(resolve => { resolveDenied = resolve; });
    const initialSnapshot = await readTaskSnapshot(origin, taskId);
    const events = await mockTaskEvents(page, taskId, () => {
      if (statusDenied) {
        resolveDenied?.();
        return { status: 403, json: { error: "工作机访问已撤销" } };
      }
      return { snapshot: initialSnapshot };
    });
    await page.route(url => url.pathname === "/api/bootstrap", route => status === 200 ? route.continue() :
      route.fulfill({ status, json: { error: status === 403 ? "工作机访问已撤销" : "连接暂时中断" } }));
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));

    await page.goto(`${origin}/?task=${taskId}`);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const recent = sidebar.getByRole("link", { name: new RegExp(title) });
    await expect(recent).toBeVisible();
    await openWorkstationPanel(page);
    await sidebar.getByText(/工作机队列 · 0 条等待/).click();
    const queue = sidebar.getByRole("list", { name: "工作机队列" });
    await expect(queue).toContainText("权限变更前的核对记录");

    status = 503;
    await refresh();
    await expect(sidebar.getByText(/上次同步.*当前任务状态未知/)).toBeVisible();
    await expect(queue).toContainText("权限变更前的核对记录");
    if (deniedRead === "工作机信息") {
      const denied = page.waitForResponse(response => response.status() === 403 && new URL(response.url()).pathname === "/api/bootstrap");
      status = 403;
      await refresh();
      await denied;
    } else {
      await events.waitForConnection();
      statusDenied = true;
      await events.close();
      await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50)));
      await refresh();
      await deniedEvent;
    }
    await expect(queue).toHaveCount(0);
    await expect(recent).toHaveCount(0);
    await expect(page.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
    const history = sidebar.getByRole("button", { name: "本机历史", exact: true });
    const commandMenu = page.getByRole("dialog", { name: "命令菜单", exact: true });
    await expect(history).toBeDisabled();
    await page.keyboard.press("Control+k");
    await expect(commandMenu).toBeVisible();
    await expect(commandMenu.getByRole("option", { name: "本机历史" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    status = 503;
    await refresh();
    const notices = page.getByRole("region", { name: "操作提示", exact: true });
    await notices.getByRole("button", { name: "连接中断", exact: true }).click();
    await expect(notices.getByText("连接暂时中断", { exact: true })).toBeVisible();
    await expect(recent).toHaveCount(0);
    status = 200;
    statusDenied = false;
    await refresh();
    await expect(recent).toBeVisible();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(history).toBeEnabled();
    await page.keyboard.press("Control+k");
    await expect(commandMenu.getByRole("option", { name: "本机历史" })).toBeVisible();
  });
}

test("其他窗口已切换会话时，旧页面的默认续聊保留草稿且不入队", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  await page.goto(`${origin}/?task=${taskId}`);
  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(resume).toBeEnabled();
  await input(page).fill("这条草稿需要先核对目标");

  // Hold background task detail reloads so this page stays on the stale session
  // until after it attempts the default resume.
  let holdDetail = true;
  const heldRoutes: Array<() => Promise<void>> = [];
  const taskDetailMatcher = (url: URL) => url.pathname === `/api/tasks/${taskId}`;
  await page.route(taskDetailMatcher, async route => {
    if (holdDetail && route.request().method() === "GET") {
      await new Promise<void>(resolve => heldRoutes.push(async () => {
        await route.continue().catch(() => {});
        resolve();
      }));
      return;
    }
    await route.continue();
  });

  const latest = await addRound(origin, request, taskId, { instruction: "等待会话交付", sessionId: "session-b" }, "running");
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  const lookup = page.waitForResponse(response => response.request().method() === "GET" &&
    new URL(response.url()).pathname.includes("/api/commands/"));
  await resume.click();
  const conflict = await posted;
  expect(conflict.status()).toBe(409);
  expect((await conflict.json()).errorCode).toBe("AUTO_RESUME_STALE");
  holdDetail = false;
  await page.unroute(taskDetailMatcher);
  await Promise.all(heldRoutes.splice(0).map(release => release()));
  const originalKey = conflict.request().headers()["idempotency-key"];
  const missingReceipt = await lookup;
  expect(missingReceipt.url()).toMatch(new RegExp(`/api/commands/${originalKey}$`));
  expect((await missingReceipt.json()).errorCode).toBe("COMMAND_RECEIPT_MISSING");
  await expect(input(page)).toHaveText("这条草稿需要先核对目标");
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  await Promise.all([
    page.waitForEvent("dialog").then(dialog => dialog.accept()),
    pending.getByRole("button", { name: "结束核对", exact: true }).click(),
  ]);
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(input(page)).toHaveText("这条草稿需要先核对目标");
  expect(await taskAssignments(origin, request, taskId)).toHaveLength(2);

  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.locator(`#assignment-${latest}`)).toHaveCount(0);
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();
  await page.getByRole("button", { name: "继续最新会话", exact: true }).click();
  await expect(input(page)).toHaveText("这条草稿需要先核对目标");
  // Clicking the node of the session already targeted only moves the reading position.
  await page.locator(`#collaboration-node-${latest}`).click();
  const delivered = page.locator(`#assignment-${latest}`);
  await expect(delivered.locator("[id^='result-'] .message-markdown")).toHaveText("测试结果 2");
  await delivered.getByText("过程消息", { exact: true }).click();
  await expect(delivered.getByText("正式结果", { exact: true })).toBeVisible();
  await expect(delivered.locator("[id^='result-'] .message-markdown")).toHaveText("测试结果 2");
  await delivered.getByText("查看正式原文", { exact: true }).click();
  await expect(delivered.locator("pre.result")).toHaveText("测试结果 2");
  const retried = page.waitForResponse(response => response.request().method() === "POST" &&
    response.url().endsWith(`/api/tasks/${taskId}/assignments/recent`));
  await resume.click();
  const accepted = await retried;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON()).toMatchObject({
    resumeFromAssignmentId: latest,
    expectedTaskVersion: expect.stringMatching(/^[\da-f]{64}$/),
  });
});

test("其他窗口恢复项目后，无需重新打开任务即可默认续聊", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 restored-session");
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

test("只改变续聊资格修订号也会刷新当前任务", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 restored-scope");
  const path = `/api/tasks/${taskId}`;
  let eligible = false;
  const initialSnapshot = await readTaskSnapshot(origin, taskId);
  await page.route(url => url.pathname === path, async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: {
      ...data, resumeRevision: eligible ? "available" : "unavailable",
      ...(data.assignments && { assignments: data.assignments.map(item => ({ ...item, canResume: eligible })) }),
    } });
  });
  const events = await mockTaskEvents(page, taskId, () => ({
    ...initialSnapshot,
    resumeRevision: eligible ? "available" : "unavailable",
  }));
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(page.getByRole("status").filter({ hasText: "暂无可续会话" })).toBeVisible();
  await input(page).fill("保留正在编辑的草稿");
  await expect(page.locator("#dispatch .send-button")).toBeDisabled();

  eligible = true;
  await events.waitForConnection();
  await events.push({ ...initialSnapshot, resumeRevision: "available" });
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await expect(input(page)).toHaveText("保留正在编辑的草稿");
  await page.unrouteAll({ behavior: "wait" });
});

for (const failure of [
  { status: 404, json: { error: "旧工作机暂不提供默认续聊" } },
  { status: 409, json: { error: "续聊资格暂时变化", errorCode: "AUTO_RESUME_STALE" } },
  { status: 400, json: { error: "工具暂不可用", errorCode: "DISPATCH_REJECTED" } },
  { status: 503, json: { error: "工作机服务处理失败", errorCode: "AUTO_RESUME_UNVERIFIED" } },
]) {
  test(`默认续聊重试返回 ${failure.status} 时保留原键，迟到回执可继续核对`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "验证默认续聊 pending-session");
    const path = `/api/tasks/${taskId}/assignments/recent`;
    const original = Promise.withResolvers<{ key: string; body: object; mediaType: string }>();
    const submittedAt = "2026-12-07T04:03:02.000Z";
    let posts = 0;
    await page.route(url => isBoundRequest(url, path), async route => {
      if (++posts === 1) {
        const submission = route.request();
        original.resolve({ key: submission.headers()["idempotency-key"], body: submission.postDataJSON(),
          mediaType: submission.headers()["content-type"] });
        return route.abort("timedout");
      }
      expect(route.request().postDataJSON()).toEqual((await original.promise).body);
      return route.fulfill(failure);
    });

    await page.goto(`${origin}/?task=${taskId}`);
    await input(page).fill("核对迟到的续聊回执");
    await page.clock.setFixedTime(new Date(submittedAt));
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    const pending = await openPendingNotice(page, "待核对提交");
    await expect(pending).toContainText("暂未找到回执");
    await page.clock.setFixedTime(new Date("2026-12-07T04:04:05.000Z"));
    await pending.getByRole("button", { name: "重试原请求" }).click();
    await expect(page.getByRole("alert")).toContainText("原请求仍待核对");
    if (failure.status === 503) await expect(page.getByRole("alert")).toContainText("暂时无法确认会话恢复能力");
    await expect(pending).toContainText("原指令已保留");
    await expect(page.locator("#dispatch .send-button")).toBeDisabled();

    const delayed = await original.promise;
    expect(delayed.body).toHaveProperty("clientSubmittedAt", submittedAt);
    const accepted = await request.post(origin + path, {
      headers: { "Idempotency-Key": delayed.key, "Content-Type": delayed.mediaType }, data: delayed.body,
    });
    expect(accepted.status()).toBe(201);
    await pending.getByRole("button", { name: "核对回执" }).click();
    await expect(pending).toHaveCount(0);
    await expect(input(page)).toHaveText("");
    const rows = await taskAssignments(origin, request, taskId);
    expect(rows).toHaveLength(2);
    expect(rows.at(-1).clientSubmittedAt).toBe(submittedAt);
  });
}

for (const outcome of ["回执丢失", "首发拒绝前收到回执", "首发拒绝后收到回执"]) {
  test(`另一标签页同键重试已受理（${outcome}）时，首发页仍可核对`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "验证默认续聊 shared-session");
    const url = `${origin}/?task=${taskId}`;
    const path = `/api/tasks/${taskId}/assignments/recent`;
    const firstKey = Promise.withResolvers<string>();
    const releaseFirst = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<{ key: string; status: number }>();
    const releaseRetry = Promise.withResolvers<void>();
    const second = await page.context().newPage();
    try {
      await page.route(url => isBoundRequest(url, path), async route => {
        firstKey.resolve(route.request().headers()["idempotency-key"]);
        await releaseFirst.promise;
        await route.fulfill({ status: 404, json: { error: "旧工作机暂不提供默认续聊" } });
      });
      await second.route(url => isBoundRequest(url, path), async route => {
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
      const secondPending = await openPendingNotice(second, "待核对提交");
      await secondPending.getByRole("button", { name: "重试原请求", exact: true }).click();
      expect(await retried.promise).toEqual({ key, status: 201 });
      if (outcome === "首发拒绝前收到回执") await expect(secondPending).toHaveCount(0);

      await expect(input(page)).toHaveText("两个标签页共用同一次派发");
      const lookup = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${key}`));
      releaseFirst.resolve();
      releaseRetry.resolve();
      expect((await lookup).status()).toBe(200);
      await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
      await expect(secondPending).toHaveCount(0);
      await expect(input(page)).toHaveText("");
      expect(await taskAssignments(origin, request, taskId)).toHaveLength(2);
    } finally {
      releaseFirst.resolve();
      releaseRetry.resolve();
      await second.close();
    }
  });
}

test("切回最近会话后跟随新交付，移除交接恢复之前的会话方式", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  await page.goto(`${origin}/?task=${taskId}`);
  const toolbar = page.getByRole("group", { name: "派发工具栏" });
  const target = sessionSwitch(page);
  await expect(target).toHaveAttribute("data-kind", "resume");
  await expect(target).toContainText("续聊");
  await expect(toolbar.getByRole("link", { name: "续聊来源", exact: true })).toHaveCount(0);
  await expect(page.locator("#dispatch .composer-source")).toHaveCount(0);
  const switchPosition = await target.boundingBox();
  await input(page).fill("切换会话时保留草稿");
  await chooseSessionMode(page, "new");
  await expect(target).toHaveAttribute("data-kind", "new");
  expect((await target.boundingBox())?.x).toBe(switchPosition?.x);
  await chooseSessionMode(page, "recent");
  await expect(target).toHaveAttribute("data-kind", "resume");
  await expect(input(page)).toHaveText("切换会话时保留草稿");
  await input(page).fill("");

  const round = await addRound(origin, request, taskId, { instruction: "验证默认续聊 session-b" });
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.locator(`#collaboration-node-${round}`).click();
  const handoff = page.locator(`#assignment-${round}`).getByRole("button", { name: "用此结果交接", exact: true });
  const remove = page.locator("#dispatch").getByRole("button", { name: "移除", exact: true });
  await handoff.click();
  await remove.click();
  await expect(target).toHaveAttribute("data-kind", "resume");

  await input(page).fill("从交接切回后继续最新会话");
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/recent`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const renewed = await posted;
  expect(renewed.status()).toBe(201);
  expect(renewed.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: round });
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");

  await chooseSessionMode(page, "new");
  await handoff.click();
  await remove.click();
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
});

test("多个会话时续聊框标明目标会话，可在菜单中切换、定位，窄屏只保留会话名", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-a");
  const [{ assignmentId: first }] = await taskAssignments(origin, request, taskId);
  const second = await addRound(origin, request, taskId, { instruction: "验证默认续聊 session-b" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const target = sessionSwitch(page);
  const name = target.locator(".composer-session-name");
  const detail = target.locator(".composer-session-detail");
  await expect(target).toHaveAttribute("data-kind", "resume");
  await expect(target).toHaveAttribute("data-emphasis", "true");
  await expect(name).toHaveText("会话 2");
  await expect(detail).toHaveText("最近 · 第 2 次派发");
  await expect(target).toHaveAccessibleDescription("下一条发送到 会话 2 · 最近 · 第 2 次派发");
  await expect(page.locator(`#assignment-${first}`)).toHaveCount(0);
  await expect(page.locator(`#assignment-${second} .session-tag`)).toHaveText("会话 2");
  await expect(page.locator(`#collaboration-node-${second}`)).toHaveAttribute("aria-current", "location");

  let menu = await openSessionMenu(page);
  await expect(menu.getByRole("button", { name: "继续会话 2", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(menu.locator(".session-menu-row").first()).toContainText("最近");
  await menu.getByRole("link", { name: "在对话中定位会话 1", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#assignment-${first}$`));
  await expect(page.locator(`#assignment-${first} .session-tag`)).toHaveText("会话 1");
  await expect(page.locator(`#assignment-${second}`)).toHaveCount(0);
  await expect(name).toHaveText("会话 2");

  menu = await openSessionMenu(page);
  await menu.getByRole("button", { name: "继续会话 1", exact: true }).click();
  await expect(menu).toBeHidden();
  await expect(input(page)).toBeFocused();
  await expect(name).toHaveText("会话 1");
  await expect(detail).toHaveText("第 1 次派发");

  await page.setViewportSize({ width: 360, height: 800 });
  await expect(detail).toBeHidden();
  await expect(name).toHaveText("会话 1");
  const toolbar = sessionToolbar(page);
  expect(await toolbar.evaluate(element => {
    const bounds = element.getBoundingClientRect();
    return [...element.children].every(control => control.getBoundingClientRect().right <= bounds.right + 0.5);
  })).toBe(true);

  await input(page).fill("发给第一个会话");
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const accepted = await posted;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: first });

  menu = await openSessionMenu(page);
  await menu.getByRole("button", { name: "新会话", exact: true }).click();
  await expect(target).toHaveAttribute("data-kind", "new");
  await expect(name).toHaveText("新会话");
});

test("任务页独立显示并停止并行派发，保留下一轮草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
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
  await chooseSessionMode(page, "new");
  await expect(send(page)).toBeEnabled();
  await expect(send(page)).toHaveAttribute("data-state", "ready");
  const otherId = await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
  const other = page.locator(`#assignment-${otherId}`);
  await expect(assignment.getByText("首条派发的实时输出", { exact: true })).toBeVisible();
  await page.locator(`#collaboration-node-${otherId}`).click();
  await expect(other.getByText("另一会话的实时输出", { exact: true })).toBeVisible();
  await page.goBack();
  await assignment.getByRole("button", { name: "停止执行", exact: true }).click();

  await expect(assignment.getByText("已手动停止执行", { exact: true })).toBeVisible();
  await expect(assignment.getByRole("button", { name: "停止执行", exact: true })).toHaveCount(0);
  await expect(assignment.getByText("未执行", { exact: true })).toHaveCount(0);
  await page.locator(`#collaboration-node-${otherId}`).click();
  await expect(other.getByRole("button", { name: "停止执行", exact: true })).toBeVisible();
  await expect(other.getByText("另一会话的实时输出", { exact: true })).toBeVisible();
  await expect(input(page)).toHaveText("保留下一轮草稿");
  await expect(send(page)).toHaveAttribute("data-state", "ready");
  expect((await taskAssignments(origin, request, taskId)).map(item => item.state)).toEqual(["interrupted", "running"]);

  await page.reload();
  await page.locator(`#collaboration-node-${assignmentId}`).click();
  await expect(assignment.getByText("已手动停止执行", { exact: true })).toBeVisible();
  const partialReply = assignment.getByText("首条派发的实时输出", { exact: true });
  await expect(partialReply).toHaveCount(0);
  await assignment.getByText("过程消息", { exact: true }).click();
  await expect(partialReply).toBeVisible();
  await expect(assignment.getByText("查看正式原文", { exact: true })).toHaveCount(0);
});

test("工作机已提交但回执丢失时，自动核对只读取原回执", async ({ page, request, workstation }) => {
  const { origin } = workstation;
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
  const lookup = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${key}`));
  await submit(page, "服务已受理但浏览器丢失回执");
  expect(await (await lookup).json()).toEqual(receipt);
  await expect(page).toHaveURL(`${origin}/?new`);
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  await expect(page.getByText("未收到派发回执")).toHaveCount(0);
  await page.getByRole("link", { name: "查看已受理任务" }).click();
  await expect(page).toHaveURL(`${origin}/?task=${receipt?.taskId}`);
  await expect(page.getByRole("heading", { name: "服务已受理但浏览器丢失回执" })).toBeVisible();
  await expect.poll(() => workstation.executions).toBe(1);
  expect(posts).toBe(1);
  const { tasks } = await (await request.get(`${origin}/api/bootstrap`)).json();
  expect(tasks.map((task: { taskId: string }) => task.taskId)).toEqual([receipt?.taskId]);
});

test("旧续聊暂未找到回执时，相同指令可明确改发新会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 same-text-new-session");
  const assignmentPath = `/api/tasks/${taskId}/assignments`;
  let oldSubmissions = 0;
  await page.route(url => isBoundRequest(url, `${assignmentPath}/recent`), route => {
    oldSubmissions++;
    return route.abort("connectionreset");
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const original = "继续核对结果";
  await input(page).fill(original);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(await openPendingNotice(page, "待核对提交")).toContainText("暂未找到回执");
  const submitMessage = page.locator("#dispatch .send-button");
  await expect(submitMessage).toBeDisabled();

  await chooseSessionMode(page, "new");
  await expect(input(page)).toHaveText(original);
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), assignmentPath));
  await submitMessage.click();
  const response = await posted;
  expect(response.status()).toBe(201);
  const body = response.request().postDataJSON();
  expect(body.instruction).toBe(original);
  expect(body).not.toHaveProperty("resumeFromAssignmentId");
  expect(body).not.toHaveProperty("sessionId");
  expect(oldSubmissions).toBe(1);
});

test("明确未受理时，可以取回草稿且不产生任务", async ({ page, request, workstation }) => {
  const { origin } = workstation;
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
  const pending = await openPendingNotice(page, "待恢复派发");
  await expect(pending).toContainText("工作机未受理");
  await input(page).fill("");
  await pending.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText(instruction);
  await expect(pending).toHaveCount(0);
  const { tasks } = await (await request.get(`${origin}/api/bootstrap`)).json();
  expect(tasks).toHaveLength(0);
  expect(workstation.executions).toBe(0);
  expect(posts).toBe(1);
});

test("迟到回执保留当前任务的地址、焦点和草稿，隐藏总览不生成任务卡片", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "返回这条已有任务");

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
    await chooseSessionMode(page, "new");
    await input(page).fill("这份草稿还没发送");

    await page.getByRole("link", { name: "新任务", exact: true }).click();
    await submit(page, "回执会迟到的新任务");
    await expect(send(page)).toHaveAttribute("aria-busy", "true");
    await expect(send(page)).toBeDisabled();
    await expect.poll(() => workstation.executions).toBe(2);
    await page.goBack();
    await expect(page).toHaveURL(taskUrl);
    await expect(input(page)).toHaveText("这份草稿还没发送");
    await input(page).focus();

    const received = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks") && response.status() === 201);
    releaseReceipt();
    await received;
    await expect(send(page)).toBeEnabled();
    await expect(page).toHaveURL(taskUrl);
    await expect(input(page)).toBeFocused();
    await expect(input(page)).toHaveText("这份草稿还没发送");
    await expect(overviewCard).toHaveCount(0);

    await page.goBack();
    await expect(overviewCard).toBeFocused();
  } finally {
    releaseReceipt();
  }
});

test("重新打开后按需恢复派发设置并保留待重新附加的截图标记", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("这一条需要恢复派发设置");
  await page.route("**/api/sessions?**", route => route.fulfill({ json: {
    sessions: [{ sessionId: "saved-session", title: "保存的会话" }],
  } }));
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("saved-session");
  await page.keyboard.press("Escape");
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
  await expect(input(page)).toHaveText("这一条需要恢复派发设置");
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "existing");
  await expect(page.getByRole("button", { name: "改为纯文字派发" })).toBeVisible();
  await expect(page.locator('button[type="submit"].send-button')).toBeDisabled();
});

test("未输入指令也可恢复修改过的派发设置", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.goto(`${origin}/?new`);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await expect(page.locator(".pwa-draft-version")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.route("**/api/sessions?**", route => route.fulfill({ json: {
    sessions: [{ sessionId: "saved-session", title: "保存的会话" }],
  } }));
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("saved-session");
  await page.keyboard.press("Escape");
  await options.click();
  await expect(page.locator(".pwa-draft-version")).toContainText("派发设置草稿");
  await page.reload();
  await options.click();
  await page.locator(".pwa-draft-version").getByRole("button", { name: "恢复", exact: true }).click();
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "existing");
  await expect(input(page)).toHaveText("");
  expect(workstation.executions).toBe(0);
});

test("未选项目的草稿转入项目后只保留目标修订，派发后两类草稿一并清理", async ({ page, workstation }) => {
  const { origin } = workstation;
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
  await expect(input(page)).toHaveText("需要转入项目的草稿");
  await page.route("**/api/sessions?**", route => route.fulfill({ json: {
    sessions: [{ sessionId: "target-session", title: "目标项目会话" }],
  } }));
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("target-session");
  await page.keyboard.press("Escape");
  await chooseSessionMode(page, "new");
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

for (const legacy of [false, true]) {
  test(`${legacy ? "旧版" : "新版"}审批链接收到 401 后点击重新登录会请求原审批页面`, async ({ page, workstation }) => {
    const { origin } = workstation;
    const assignment = randomUUID();
    const query = new URLSearchParams({ task: randomUUID(), approval: randomUUID() });
    if (!legacy) {
      query.set("assignment", assignment);
      query.set("workstation", randomUUID());
    }
    await page.route("**/api/bootstrap", route => route.fulfill({ status: 401, json: { error: "登录已失效" } }));
    await page.goto(`${origin}/?${query}#assignment-${assignment}`);
    const login = page.getByRole("link", { name: "重新登录", exact: true });
    await expect(login).toBeVisible();
    // 只有真正发到网关的文档请求才能重新鉴权，片段不会随请求发送。
    await page.route(url => url.pathname === "/", route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: "<h1>网关登录</h1>",
    }));
    await login.click();
    await expect(page.getByRole("heading", { name: "网关登录" })).toBeVisible();
    query.set("assignment", assignment);
    expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual(Object.fromEntries(query));
  });
}

for (const editing of [false, true]) {
  test(editing ? "审批深链状态迟到不能打断用户编辑或滚动" : "手机打开长指令审批深链时，异步到达的原审批卡片进入视口", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    await page.setViewportSize({ width: 390, height: 844 });
    const instruction = "长指令".repeat(1000) + "\n本次指令\n等待会话交付";
    await keepInstructionsUnfolded(page);
    const created = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction } });
    const { taskId, assignmentId } = await created.json();
    const requestId = randomUUID();
    const ready = Promise.withResolvers<void>();
    let title = "请求审批";
    let liveSnapshot!: Record<string, any>;
    await expect.poll(async () => {
      liveSnapshot = await readTaskSnapshot(origin, taskId);
      return liveSnapshot.liveAssignments.length;
    }).toBeGreaterThan(0);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const buildSnapshot = () => {
      const serverTime = new Date().toISOString();
      return {
        ...liveSnapshot,
        liveAssignments: liveSnapshot.liveAssignments.map((item: Record<string, any>) => ({
          ...item,
          serverTime,
          approval: { requestId, title, cwd: "/demo", command: "printf hello", requestedAt: serverTime, expiresAt },
        })),
      };
    };
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true } });
    });
    const events = await mockTaskEvents(page, taskId, async () => {
      await ready.promise;
      return buildSnapshot();
    });
    const viewport = page.getByRole("region", { name: "任务内容" });
    let position = 0;
    try {
      await page.goto(`${origin}/?task=${taskId}&approval=${requestId}&assignment=${assignmentId}`);
      await expect(page.locator(`#assignment-${assignmentId} .instruction`)).toBeVisible();
      if (editing) {
        await input(page).fill("保留编辑焦点");
        position = await viewport.evaluate(node => node.scrollTop);
      }
    } finally {
      ready.resolve();
    }
    const approve = page.getByRole("button", { name: "仅本次允许" });
    if (editing) {
      await expect(approve).toBeAttached();
      await expect(input(page)).toBeFocused();
      await expect(approve).not.toBeInViewport();
      expect(await viewport.evaluate(node => node.scrollTop)).toBe(position);
    } else {
      await expect(approve).toBeInViewport();
      const open = page.locator("#side-panel-toggle");
      const drawer = page.getByRole("dialog", { name: "协作图" });
      await page.locator(`#assignment-${assignmentId} .instruction`).evaluate(node => node.scrollIntoView());
      await expect(approve).not.toBeInViewport();
      const readingTop = await viewport.evaluate(node => node.scrollTop);
      await open.click();
      await expect(drawer).toBeVisible();
      await drawer.getByRole("button", { name: "关闭右侧栏" }).click();
      await expect(drawer).toHaveCount(0);
      await expect(open).toBeFocused();
      await expect(approve).not.toBeInViewport();
      await expect.poll(() => viewport.evaluate(node => node.scrollTop)).toBe(readingTop);
    }
    // 切回指令后，用户仍可以通过顶部入口再次定位同一个请求。
    await page.locator(`#assignment-${assignmentId} .instruction`).evaluate(node => node.scrollIntoView());
    await expect(approve).not.toBeInViewport();
    title = "轮询已更新";
    await events.push(buildSnapshot());
    await expect(page.locator(".dispatch-approvals")).toContainText(title);
    await expect(approve).not.toBeInViewport();
    await page.getByLabel("待审批提醒").getByRole("link", { name: "处理审批" }).click();
    await expect(approve).toBeInViewport();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("旧审批提醒保留原请求定位且不会批准同轮新请求", async ({ page, request, workstation, browserName }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "等待手动停止" } });
  const { taskId, assignmentId } = await created.json();
  const previous = randomUUID();
  const active = randomUUID();
  let pending = true;
  let previousPending = true;
  const submissions: { key: string | undefined; input: unknown }[] = [];
  let liveSnapshot!: Record<string, any>;
  await expect.poll(async () => {
    liveSnapshot = await readTaskSnapshot(origin, taskId);
    return liveSnapshot.liveAssignments.length;
  }).toBeGreaterThan(0);
  let revision = 1;
  const buildSnapshot = () => {
    const serverTime = new Date().toISOString();
    return {
      ...liveSnapshot,
      liveAssignments: liveSnapshot.liveAssignments.map((item: Record<string, any>) => {
        const base = { ...item, revision: Math.max(item.revision ?? 0, revision), serverTime };
        if (!pending) return base;
        const approval = { requestId: active, cwd: "/demo", command: "printf hello",
          requestedAt: serverTime, expiresAt: new Date(Date.now() + 60_000).toISOString() };
        return {
          ...base,
          approval,
          approvals: previousPending
            ? [{ ...approval, requestId: previous, command: "printf first" }, approval]
            : [approval],
        };
      }),
    };
  };
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true } });
  });
  const events = await mockTaskEvents(page, taskId, buildSnapshot);
  await page.route(`**/api/assignments/${assignmentId}/approvals/${active}`, async route => {
    submissions.push({ key: route.request().headers()["idempotency-key"], input: route.request().postDataJSON() });
    if (submissions.length === 1) return route.abort();
    pending = false;
    revision++;
    await route.fulfill({ status: 202, json: { taskId, assignmentId, requestId: active } });
    await events.push(buildSnapshot());
  });
  await page.route("**/api/commands/*", route => route.abort());
  const url = `${origin}/?task=${taskId}`;
  const approvalButton = page.getByRole("button", { name: "仅本次允许" });
  await page.goto(`${url}&approval=${previous}&assignment=${assignmentId}`);
  await expect(page.getByText("printf first", { exact: true })).toBeVisible();
  await expect(approvalButton).toHaveCount(1);
  await expect(page.getByText("printf hello", { exact: true })).toHaveCount(0);
  previousPending = false;
  await page.goto(`${url}&approval=${previous}#assignment-${assignmentId}`);
  await expect(page.getByText("链接中的审批请求已结束。", { exact: true })).toBeVisible();
  await expect(approvalButton).toHaveCount(0);
  // 登录表单只能回传查询，浏览器不会将 URL 片段发给网关。
  await page.route(url => url.pathname === "/login", async route => {
    if (route.request().method() === "POST") {
      const next = new URLSearchParams(route.request().postData() ?? "").get("next");
      // WebKit 的路由拦截不支持合成 303，仍按登录表单回传的地址重新加载。
      if (browserName === "webkit") {
        await route.fulfill({ contentType: "text/html", body: `<script>location.replace(${JSON.stringify(next)})</script>` });
        return;
      }
      await route.fulfill({ status: 303, headers: { Location: next! } });
      return;
    }
    const next = new URL(route.request().url()).searchParams.get("next");
    await route.fulfill({ contentType: "text/html; charset=utf-8", body: `<form method="post" action="/login"><input type="hidden" name="next" value="${next}"><button>登录</button></form>` });
  });
  const oldAfterLogin = `/?task=${taskId}&approval=${previous}&assignment=${assignmentId}`;
  await page.goto(`${origin}/login?next=${encodeURIComponent(oldAfterLogin)}#assignment-${assignmentId}`);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByText("链接中的审批请求已结束。", { exact: true })).toBeVisible();
  await expect(approvalButton).toHaveCount(0);

  const reminder = page.getByLabel("待审批提醒");
  await expect(reminder).toContainText("1 项待审批");
  await reminder.getByRole("link", { name: "处理审批" }).click();
  const actualUuid = (await (await request.get(`${origin}/api/bootstrap`)).json()).workstationUuid;
  await expect(page).toHaveURL(`${url}&approval=${active}&assignment=${assignmentId}&workstation=${actualUuid}#assignment-${assignmentId}`);
  await expect(approvalButton).toBeInViewport();
  expect(submissions).toHaveLength(0);
  for (const suffix of [
    `&approval=${active}`,
    `&approval=${active}&assignment=${assignmentId}#assignment-${randomUUID()}`,
    `&approval=${active}&assignment=${assignmentId}&workstation=${randomUUID()}`,
  ]) {
    await page.goto(url + suffix);
    await expect(page.locator(`#assignment-${assignmentId}`)).toBeVisible();
    await expect(approvalButton).toHaveCount(0);
    await expect(page.getByText(/审批链接|链接中的审批请求/).first()).toBeVisible();
  }
  await page.goto(`${url}&approval=${active}&assignment=${assignmentId}&workstation=${actualUuid}`);
  await expect(page.getByText("printf hello", { exact: true })).toBeVisible();
  await expect(approvalButton).toBeVisible();
  await approvalButton.click();
  const retry = page.getByRole("button", { name: "重试原审批决定" });
  await expect(retry).toBeEnabled();
  await expect(page.getByRole("button", { name: "取消请求" })).toHaveCount(0);
  await retry.click();
  await expect(page.getByText("链接中的审批请求已结束。", { exact: true })).toBeVisible();
  await expect(reminder).toHaveCount(0);
  expect(submissions).toEqual([
    { key: expect.stringMatching(/^[0-9a-f-]{36}$/), input: { decision: "allow" } },
    { key: submissions[0]?.key, input: { decision: "allow" } },
  ]);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

for (const entry of ["local", "proxy"] as const) {
  test(`审批提醒从 ${entry} 入口复用同一远程认证页并在原页同步结束`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const created = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction: "等待手动停止" } });
    const { taskId, assignmentId } = await created.json();
    const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
    const requestId = randomUUID();
    const locator = randomUUID();
    const shareOrigin = "https://approval.example";
    const targetBinding = "a".repeat(64);
    const requestedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    let pending = true;
    let localSubmissions = 0;
    page.on("request", req => {
      if (req.method() === "POST" && req.url().includes("/approvals/")) localSubmissions++;
    });
    const instances = [{ id: "mac", name: "已登记工作机", targetBinding }];
    await page.route("**/api/remote-workstations", route => route.fulfill({ json: {
      configured: true, shareOrigin, instances,
    } }));
    const publicApproval = { requestId, locator, taskId, assignmentId, projectId, toolId, objective: "待核对",
      requestedAt, expiresAt };
    const approvalDetails = { requestId, locator, command: "printf fixture", cwd: "/demo", requestedAt, expiresAt };
    let liveSnapshot!: Record<string, any>;
    await expect.poll(async () => {
      liveSnapshot = await readTaskSnapshot(origin, taskId);
      return liveSnapshot.liveAssignments.length;
    }).toBeGreaterThan(0);
    let revision = 1;
    const buildSnapshot = () => {
      const serverTime = new Date().toISOString();
      return {
        ...liveSnapshot,
        liveAssignments: liveSnapshot.liveAssignments.map((item: Record<string, any>) => {
          const base = { ...item, revision: Math.max(item.revision ?? 0, revision), serverTime };
          if (!pending) return base;
          return {
            ...base,
            approvalPending: { count: 1, expiresAt, locator },
            ...(entry === "proxy" ? { approval: approvalDetails, approvals: [approvalDetails] } : {}),
          };
        }),
      };
    };
    const events = await mockTaskEvents(page, taskId, buildSnapshot);
    // 代理的读请求通过远程目录路由，同时保留其设备绑定。
    await page.route(url => url.pathname.startsWith("/w/mac/"), async route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith("/w/mac/api/")) {
        expect(route.request().headers()["x-windrose-target-binding"]).toBe(targetBinding);
      }
      url.pathname = url.pathname.replace(/^\/w\/mac/, "");
      const response = await route.fetch({ url: url.href });
      if (url.pathname === "/") {
        const html = (await response.text()).replace("</head>",
          `<meta name="windrose-target-binding" content="${targetBinding}"><meta name="windrose-share-origin" content="${shareOrigin}"></head>`);
        await route.fulfill({ response, body: html });
      } else if (url.pathname === "/api/overview") {
        await route.fulfill({ response, json: { ...await response.json(), workstationUuid,
          pendingApprovals: pending ? [publicApproval] : [] } });
      } else if (url.pathname === "/api/bootstrap") {
        await route.fulfill({ response, json: { ...await response.json(), workstationUuid, toolApprovals: true } });
      } else await route.fulfill({ response });
    });
    await page.context().route(`${shareOrigin}/**`, route => route.fulfill({
      contentType: "text/html; charset=utf-8", body: "<html><body>远程认证入口</body></html>",
    }));
    const destination = `${shareOrigin}/w/mac/?task=${taskId}&approval=${requestId}&assignment=${assignmentId}&workstation=${workstationUuid}#assignment-${assignmentId}`;
    const slow = Promise.withResolvers<void>();
    if (entry === "local") {
      await page.goto(origin);
      const overviewAction = page.getByRole("region", { name: "待审批" }).getByRole("link", { name: /处理审批/ });
      await expect(overviewAction).toHaveAttribute("href", destination);
      await expect(overviewAction).toHaveAttribute("target", "_blank");
      // 任务页冷启动时另一台工作机一直未响应，原审批入口仍须可用。
      instances.push({ id: "slow", name: "响应慢的工作机", targetBinding: "b".repeat(64) });
      await page.route("**/w/slow/api/overview", async route => {
        await slow.promise;
        await route.abort();
      });
    }
    await page.goto(`${origin}${entry === "proxy" ? "/w/mac/" : "/"}?task=${taskId}`);
    const reminder = page.locator(".task-approval-reminder");
    await expect(reminder).toContainText("1 项待审批");
    const action = reminder.getByRole("link", { name: "处理审批" });
    try {
      await expect(action).toHaveAttribute("href", destination);
    } finally {
      slow.resolve();
    }
    await expect(action).toHaveAttribute("target", "_blank");
    await expect(page.getByRole("button", { name: "仅本次允许" })).toHaveCount(0);
    const opening = page.waitForEvent("popup");
    await action.click();
    const popup = await opening;
    await expect(popup).toHaveURL(destination);
    await expect(popup.getByText("远程认证入口")).toBeVisible();
    expect(localSubmissions).toBe(0);
    pending = false;
    revision++;
    await popup.close();
    await events.push(buildSnapshot());
    await expect(reminder).toHaveCount(0, { timeout: 10_000 });
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
    await page.context().unroute(`${shareOrigin}/**`);
  });
}

test("会话答复按需预览，换会话后不沿用旧答复", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "会话预览测试");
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
  await chooseSessionMode(page, "existing");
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
  expect(workstation.executions).toBe(1);

  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "default", choices: [{ value: "default", label: "默认模型" }, { value: "requested", label: "测试模型" }] },
    reasoning: { currentValue: "normal", choices: [{ value: "normal", label: "普通" }, { value: "high", label: "高" }] },
  } }));
  await page.goto(`${origin}/?task=${taskId}`);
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
  await chooseSessionMode(page, "new");
  await expect(page).toHaveURL(`${origin}/?task=${taskId}`);
  await expect(input(page)).toHaveText("保留这份指令");
  await expect(send(page)).toBeEnabled();
});

test("续聊操作栏显示已知的推理简称与 Fast，弹窗保留完整档位名称", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 compact-settings");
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
      { value: "off", label: "普通" }, { value: "fast", label: "快速" },
    ] }],
  } }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/?task=${taskId}`);
  const toolbar = page.locator(".composer-toolbar");
  const model = toolbar.getByRole("button", { name: /^模型与推理/ });
  await expect(model).toHaveText(/XH ·\s*observed/);
  await expect(model).toHaveAccessibleName(/ · 快速$/);
  await expect(toolbar.getByRole("button", { name: "关闭快速模式" })).toHaveCount(0);
  await model.click();
  await expect(model).toHaveAccessibleName("模型与推理 · 推理 极高 · 当前测试模型 · 快速模式 开启");
  await expect(toolbar.getByRole("button", { name: "关闭快速模式", pressed: true })).toBeVisible();
  const reasoning = page.getByRole("group", { name: "推理强度", exact: true });
  const current = reasoning.getByRole("radio", { name: "当前 · 极高", exact: true });
  await expect(current).toBeChecked();
  await expect(current.locator("..", { hasText: "当前 · XH" })).toBeVisible();
  await expect(reasoning.getByRole("radio", { name: "中", exact: true }).locator("..")).toHaveText("M");

  await page.getByRole("button", { name: "关闭模型设置" }).click();
  await input(page).fill("保持会话设置");
  const submitted = page.waitForRequest(candidate => candidate.method() === "POST" &&
    isBoundRequest(candidate.url(), `/api/tasks/${taskId}/assignments/recent`));
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const payload = (await submitted).postDataJSON();
  expect(payload).toMatchObject({ composerSettings: true });
  expect(payload).not.toHaveProperty("modelId");
  expect(payload).not.toHaveProperty("reasoningEffort");
  expect(payload).not.toHaveProperty("sessionOptions");
});

test("自选模型目录不改变默认模型标签，桌面操作栏显示派发模式", async ({ page, workstation }) => {
  const { origin } = workstation;
  const modelChoices = [{ value: "base", label: "项目默认模型" },
    { value: "chosen", label: "较长的自选模型名称 · 自选模型提供者" }];
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: new URL(route.request().url()).searchParams.get("modelId") ?? "base", choices: modelChoices },
    reasoning: null,
    extras: [{ id: "collaboration_mode", currentValue: "default", choices: [
      { value: "default", label: "常规" }, { value: "plan", label: "计划" },
    ] }, { id: "fast-mode", currentValue: "off", choices: [
      { value: "off", label: "普通" }, { value: "fast", label: "快速" }, { value: "ultrafast", label: "极速" },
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
  await page.getByRole("combobox", { name: "速度档" }).selectOption("ultrafast");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  for (const label of ["协作模式 计划", "极速"]) {
    const option = trigger.getByText(label);
    await expect(option).toBeVisible();
    expect(await option.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  }

  await trigger.click();
  await model.selectOption("");
  await expect(defaultOption).toHaveText("默认 · 项目默认模型");
  await expect(trigger).toContainText("项目默认模型");
});


test("模型目录按需刷新，等待和失败时保留上次成功的档位", async ({ page, workstation }) => {
  const { origin } = workstation;
  const refresh = Promise.withResolvers<void>();
  let reads = 0;
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "demo", reasoningEffort: "medium" },
  } }));
  await page.route("**/api/tool-options?**", async route => {
    const read = ++reads;
    if (read === 2) await refresh.promise;
    if (read === 3) return route.fulfill({ status: 503, json: { error: "目录暂不可用" } });
    return route.fulfill({ json: {
      model: { currentValue: "demo", choices: [{ value: "demo", label: "测试模型" }] },
      reasoning: { currentValue: "medium", choices: [
        { value: "medium", label: "中" },
        read === 1 ? { value: "high", label: "高" } : { value: "xhigh", label: "极高" },
      ] },
      extras: [],
    } });
  });
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  const panel = page.getByRole("group", { name: "模型与推理设置", exact: true });
  const close = panel.getByRole("button", { name: "关闭模型设置", exact: true });
  const high = panel.getByRole("radio", { name: "高", exact: true });
  const extraHigh = panel.getByRole("radio", { name: "极高", exact: true });
  try {
    await page.goto(`${origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    await expect(trigger).toHaveAccessibleName(/推理 medium · demo/);
    await page.clock.fastForward(31_000);
    expect(reads).toBe(0);

    await trigger.click();
    await expect(high).toBeVisible();
    expect(reads).toBe(1);
    await page.clock.fastForward(31_000);
    expect(reads).toBe(1);

    await close.click();
    await trigger.click();
    await expect.poll(() => reads).toBe(2);
    await expect(high).toBeVisible();
    refresh.resolve();
    await expect(extraHigh).toBeVisible();
    await expect(high).toHaveCount(0);

    await close.click();
    await page.clock.fastForward(31_000);
    expect(reads).toBe(2);
    await trigger.click();
    await expect(panel.getByRole("alert")).toContainText("目录暂不可用");
    await expect(extraHigh).toBeVisible();
  } finally {
    refresh.resolve();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("模型缓存回归：目录过期后刷新失败，派发仍沿用显示的模型和档位", async ({ page, workstation }) => {
  let reads = 0;
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => ++reads === 1 ? route.fulfill({ json: {
    model: { currentValue: "cached", choices: [{ value: "cached", label: "缓存模型" }] },
    reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] },
    extras: [],
  } }) : route.fulfill({ status: 503, json: { error: "目录暂不可用" } }));

  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  const close = page.getByRole("button", { name: "关闭模型设置" });
  await trigger.click();
  await expect(page.getByRole("radio", { name: "高", exact: true })).toBeVisible();
  await close.click();
  await page.clock.fastForward(31_000);
  await trigger.click();
  await expect(page.getByRole("alert")).toContainText("目录暂不可用");
  await close.click();
  await expect(trigger).toHaveAccessibleName(/推理 高 · 缓存模型/);

  await input(page).fill("沿用操作栏显示的缓存档位");
  const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
    isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
  expect(submitted.postDataJSON()).toMatchObject({ modelId: "cached", reasoningEffort: "high" });
});

test("模型缓存回归：目录移除已选档位后保留指令并要求重选", async ({ page, workstation }) => {
  const refresh = Promise.withResolvers<void>();
  let reads = 0;
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "demo", reasoningEffort: "medium" },
  } }));
  await page.route("**/api/tool-options?**", async route => {
    const read = ++reads;
    if (read === 2) await refresh.promise;
    return route.fulfill({ json: {
      model: { currentValue: "demo", choices: [{ value: "demo", label: "测试模型" }] },
      reasoning: { currentValue: "medium", choices: [
        { value: "medium", label: "中" },
        read === 1 ? { value: "high", label: "高" } : { value: "xhigh", label: "极高" },
      ] },
      extras: [],
    } });
  });
  try {
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const trigger = page.getByRole("button", { name: /^模型与推理/ });
    await expect(trigger).toHaveAccessibleName(/推理 medium · demo/);
    const close = page.getByRole("button", { name: "关闭模型设置" });
    const high = page.getByRole("radio", { name: "高", exact: true });
    const extraHigh = page.getByRole("radio", { name: "极高", exact: true });
    const instruction = "保留这条尚未发送的指令";
    await input(page).fill(instruction);
    await trigger.click();
    await expect(high).toBeVisible();
    await close.click();
    await page.clock.fastForward(31_000);
    await trigger.click();
    await expect.poll(() => reads).toBe(2);
    await high.check();
    refresh.resolve();
    await expect(extraHigh).toBeVisible();
    await expect(high).toHaveCount(0);
    await close.click();
    await expect(send(page)).toBeDisabled();
    await expect(input(page)).toHaveText(instruction);
    await trigger.click();
    await extraHigh.check();
    await close.click();
    const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
    expect(submitted.postDataJSON()).toMatchObject({ instruction, modelId: "demo", reasoningEffort: "xhigh" });
  } finally {
    refresh.resolve();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("模型缓存回归：新目录明确无模型选项时清除旧列表", async ({ page, workstation }) => {
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => {
    const selected = new URL(route.request().url()).searchParams.has("modelId");
    return route.fulfill({ json: {
      model: selected ? null : { currentValue: "base", choices: [
        { value: "base", label: "默认模型" }, { value: "other", label: "旧列表中的模型" },
      ] },
      reasoning: null, extras: [],
    } });
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  const model = page.getByRole("combobox", { name: "模型", exact: true });
  await expect(model.getByRole("option", { name: "旧列表中的模型", exact: true })).toBeAttached();
  await page.clock.fastForward(31_000);
  await model.selectOption("other");
  await expect(model).toHaveCount(0);
  await expect(page.getByText("工具未提供模型与推理选项。", { exact: true })).toBeVisible();
});

test("模型缓存回归：未打开模型面板时显示由工具决定且不读目录", async ({ page, workstation }) => {
  let reads = 0;
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => {
    reads++;
    return route.fulfill({ json: { model: null, reasoning: null, extras: [] } });
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await expect(trigger).toHaveAccessibleName(/推理 由工具决定/);
  await page.clock.fastForward(31_000);
  expect(reads).toBe(0);
  await trigger.click();
  await expect(page.getByText("工具未提供模型与推理选项。", { exact: true })).toBeVisible();
  expect(reads).toBe(1);
});

test("模型方案回归：同一入口更换工作机后，旧模型目录不能进入派发", async ({ page, workstation }) => {
  let replacement = false;
  let defaultsReads = 0;
  await page.clock.install();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (replacement) json.workstationUuid = "80000000-1234-4321-a876-234567890123";
    await route.fulfill({ response, json });
  });
  await page.route("**/api/composer-defaults?**", route => {
    defaultsReads++;
    return route.fulfill({ json: { source: "tool", settings: {} } });
  });
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "old", choices: [{ value: "old", label: "旧机模型" }] },
    reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] }, extras: [],
  } }));
  try {
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const trigger = page.getByRole("button", { name: /^模型与推理/ });
    await trigger.click();
    await expect(trigger).toHaveAccessibleName(/推理 高 · 旧机模型/);
    await page.getByRole("button", { name: "关闭模型设置" }).click();
    const initialReads = defaultsReads;
    replacement = true;
    await page.clock.fastForward(31_000);
    await expect.poll(() => defaultsReads).toBeGreaterThan(initialReads);
    await expect(trigger).toHaveAccessibleName(/推理 由工具决定/);
    await input(page).fill("换工作机后由新工具决定模型");
    const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
    expect(submitted.postDataJSON()).not.toHaveProperty("modelId");
    expect(submitted.postDataJSON()).not.toHaveProperty("reasoningEffort");
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

for (const retired of [true, false]) {
  test(`模型方案回归：指定模型返回 422 后读基础目录${retired ? "并重选已下架的模型" : "，保留仍可用的模型"}`, async ({ page, workstation }) => {
    let failProbe = false;
    let refreshedBaseReads = 0;
    await page.clock.install();
    await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
    await page.route("**/api/tool-options?**", route => {
      const params = new URL(route.request().url()).searchParams;
      const modelId = params.get("modelId");
      const freshBase = !modelId && params.get("refresh") === "1";
      if (freshBase) refreshedBaseReads++;
      if (modelId === "a" && failProbe) return route.fulfill({ status: 422, json: { error: "指定模型目录读取失败" } });
      const choices = retired && failProbe ? [{ value: "b", label: "替代模型" }]
        : [{ value: "a", label: "原模型" }, { value: "b", label: "替代模型" }];
      return route.fulfill({ json: { model: { currentValue: modelId ?? choices[0].value, choices }, reasoning: null, extras: [] } });
    });
    try {
      await page.goto(`${workstation.origin}/?new`);
      await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
      const trigger = page.getByRole("button", { name: /^模型与推理/ });
      const model = page.getByRole("combobox", { name: "模型", exact: true });
      const close = page.getByRole("button", { name: "关闭模型设置" });
      const note = "刷新目录时保留这条指令";
      await input(page).fill(note);
      await trigger.click();
      const selectedCatalog = page.waitForResponse(response => response.url().includes("/api/tool-options") &&
        new URL(response.url()).searchParams.get("modelId") === "a");
      await model.selectOption("a");
      await selectedCatalog;
      await close.click();
      failProbe = true;
      await page.clock.fastForward(31_000);
      await trigger.click();
      await expect.poll(() => refreshedBaseReads).toBe(1);
      if (retired) {
        await expect(model.getByRole("option", { name: "原模型", exact: true })).toHaveCount(0);
        await expect(send(page)).toBeDisabled();
        await expect(input(page)).toHaveText(note);
        await model.selectOption("b");
      } else {
        await expect(model.getByRole("option", { name: "原模型", exact: true })).toBeAttached();
        await expect(model).toHaveValue("a");
      }
      await close.click();
      const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
        isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
      expect(submitted.postDataJSON()).toMatchObject({ instruction: note, modelId: retired ? "b" : "a" });
    } finally {
      await page.goto("about:blank");
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });
}

test("模型方案回归：直接开启快速模式时保留已显示的推理强度", async ({ page, workstation }) => {
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "base", choices: [{ value: "base", label: "默认模型" }] },
    reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] },
    extras: [{ id: "fast-mode", currentValue: "off", choices: [{ value: "off", label: "普通" }, { value: "fast", label: "快速" }] }],
  } }));
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await trigger.click();
  await expect(trigger).toHaveAccessibleName(/推理 高 · 默认模型/);
  await page.getByRole("button", { name: "开启快速模式", exact: true }).click();
  await expect(trigger).toHaveAccessibleName(/推理 高 · 默认模型/);
  await input(page).fill("只切换快速模式");
  const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
    isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
  expect(submitted.postDataJSON()).toMatchObject({ modelId: "base", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" } });
});

for (const source of ["recent", "project"]) {
  test(`模型方案回归：${source} 默认档位失效时阻止派发并允许恢复工具设置`, async ({ page, workstation }) => {
    await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source, settings: { modelId: "demo", reasoningEffort: "high" } } }));
    await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
      model: { currentValue: "demo", choices: [{ value: "demo", label: "测试模型" }] },
      reasoning: { currentValue: "medium", choices: [{ value: "medium", label: "中" }] }, extras: [],
    } }));
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const instruction = "失效默认档位不会丢掉当前草稿";
    await input(page).fill(instruction);
    await page.getByRole("button", { name: /^模型与推理/ }).click();
    await expect(page.getByRole("radio", { name: "中", exact: true })).toBeVisible();
    await expect(send(page)).toBeDisabled();
    await expect(input(page)).toHaveText(instruction);
    await page.getByRole("button", { name: "使用工具当前设置", exact: true }).click();
    await page.getByRole("button", { name: "关闭模型设置" }).click();
    const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
    expect(submitted.postDataJSON()).toMatchObject({ instruction });
    expect(submitted.postDataJSON()).not.toHaveProperty("reasoningEffort");
  });
}

test("模型证据回归：目录初读和 422 补读都绑定工作机，换机响应不污染旧缓存", async ({ page, request, workstation }) => {
  const originalUuid = (await (await request.get(workstation.origin + "/api/bootstrap")).json()).workstationUuid;
  const replacementUuid = "80000000-1234-4321-a876-234567890123";
  let targetUuid = originalUuid;
  let reportReplacement = false;
  const reads: Array<{ modelId: string | null; refresh: string | null; uuid: string | undefined }> = [];
  await page.clock.install();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (reportReplacement) json.workstationUuid = replacementUuid;
    await route.fulfill({ response, json });
  });
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "recent", settings: { modelId: "a" } } }));
  await page.route("**/api/tool-options?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const modelId = params.get("modelId");
    const uuid = route.request().headers()["x-windrose-expected-workstation"];
    reads.push({ modelId, refresh: params.get("refresh"), uuid });
    if (reads.length === 1) {
      targetUuid = replacementUuid;
      return route.fulfill({ status: 422, json: { error: "无法读取原工作机模型" } });
    }
    if (uuid && uuid !== targetUuid) return route.fulfill({
      status: 409, json: { errorCode: "WORKSTATION_IDENTITY_CHANGED", error: "工作机身份已变化" },
    });
    const model = targetUuid === originalUuid ? { value: "a", label: "原工作机模型" }
      : { value: "replacement", label: "新工作机模型" };
    return route.fulfill({ json: {
      model: { currentValue: model.value, choices: [model] },
      reasoning: null, extras: [],
    } });
  });
  try {
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const trigger = page.getByRole("button", { name: /^模型与推理/ });
    await expect(trigger).toHaveAccessibleName(/ · a$/);
    const rejectedRecovery = page.waitForResponse(response => response.status() === 409 &&
      new URL(response.url()).searchParams.get("refresh") === "1");
    await trigger.click();
    await expect.poll(() => reads).toEqual([
      { modelId: "a", refresh: null, uuid: originalUuid },
      { modelId: null, refresh: "1", uuid: originalUuid },
    ]);
    await rejectedRecovery;
    await expect(page.getByRole("alert").filter({ hasText: "工作机身份已变化" })).toBeVisible();
    await expect(page.getByRole("option", { name: "新工作机模型" })).toHaveCount(0);
    targetUuid = originalUuid;
    const retry = page.waitForResponse(response => response.status() === 200 && response.url().includes("/api/tool-options"));
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await retry;
    await expect(page.getByRole("alert").filter({ hasText: "工作机身份已变化" })).toHaveCount(0);
    await expect(page.getByRole("option", { name: "原工作机模型", exact: true })).toBeAttached();
    await page.getByRole("button", { name: "关闭模型设置" }).click();
    targetUuid = replacementUuid;
    reportReplacement = true;
    const replacement = page.waitForResponse(response => response.url().endsWith("/api/bootstrap"));
    await page.clock.fastForward(31_000);
    expect((await (await replacement).json()).workstationUuid).toBe(replacementUuid);
    await trigger.click();
    await expect(page.getByRole("option", { name: "新工作机模型" })).toBeAttached();
    expect(reads.at(-1)?.uuid).toBe(replacementUuid);
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("模型证据回归：一个模型的 422 补读也能拦住已下架的旧默认模型", async ({ page, workstation }) => {
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "recent", settings: { modelId: "a" } } }));
  await page.route("**/api/tool-options?**", route => {
    const model = new URL(route.request().url()).searchParams.get("modelId");
    if (model === "c") return route.fulfill({ status: 422, json: { error: "模型不可用" } });
    const choices = model === "a" ? ["a", "b", "c"] : ["b"];
    return route.fulfill({ json: {
      model: { currentValue: model ?? "b", choices: choices.map(value => ({ value, label: value.toUpperCase() })) },
      reasoning: null, extras: [],
    } });
  });
  try {
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const note = "切回默认模型时保留这条指令";
    await input(page).fill(note);
    const trigger = page.getByRole("button", { name: /^模型与推理/ });
    await expect(trigger).toHaveAccessibleName(/ · a$/);
    await trigger.click();
    const model = page.getByRole("combobox", { name: "模型", exact: true });
    await model.selectOption("c");
    await expect(page.getByText("模型不可用", { exact: true })).toBeVisible();
    await expect(model.getByRole("option", { name: "A", exact: true })).toHaveCount(0);
    await model.selectOption("");
    await expect(model.getByRole("option", { name: "A", exact: true })).toHaveCount(0);
    await expect(send(page)).toBeDisabled();
    await expect(input(page)).toHaveText(note);
    await model.selectOption("b");
    await page.getByRole("button", { name: "关闭模型设置" }).click();
    const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
    expect(submitted.postDataJSON()).toMatchObject({ instruction: note, modelId: "b" });
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("模型证据回归：开启 Fast 保留同模型较新的基础目录档位", async ({ page, workstation }) => {
  let refreshed = false;
  await page.clock.install();
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => {
    const model = new URL(route.request().url()).searchParams.get("modelId");
    return route.fulfill({ json: {
      model: { currentValue: "a", choices: [{ value: "a", label: "测试模型" }] },
      reasoning: { currentValue: !model && refreshed ? "high" : "medium", choices: [
        { value: "medium", label: "中" }, { value: "high", label: "高" },
      ] },
      extras: [{ id: "fast-mode", currentValue: "off", choices: [{ value: "off", label: "普通" }, { value: "fast", label: "快速" }] }],
    } });
  });
  try {
    await page.goto(`${workstation.origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    const trigger = page.getByRole("button", { name: /^模型与推理/ });
    const close = page.getByRole("button", { name: "关闭模型设置" });
    await trigger.click();
    const model = page.getByRole("combobox", { name: "模型", exact: true });
    const exactRead = page.waitForResponse(response => new URL(response.url()).searchParams.get("modelId") === "a");
    await model.selectOption("a");
    await exactRead;
    await expect(page.getByRole("radio", { name: "默认 · 中", exact: true })).toBeVisible();
    await model.selectOption("");
    await close.click();
    refreshed = true;
    await page.clock.fastForward(31_000);
    await trigger.click();
    await expect(page.getByRole("radio", { name: "默认 · 高", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "开启快速模式", exact: true }).click();
    await expect(trigger).toHaveAccessibleName(/推理 高/);
    await input(page).fill("开启快速模式并保留高档");
    const [submitted] = await Promise.all([page.waitForRequest(candidate => candidate.method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks")), send(page).click()]);
    expect(submitted.postDataJSON()).toMatchObject({ modelId: "a", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" } });
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("等待默认设置和目录时可立即提交，未显示的值不随请求发送", async ({ page, workstation }) => {
  const { origin } = workstation;
  const defaults = Promise.withResolvers<void>();
  const catalog = Promise.withResolvers<void>();
  let readingDefaults = false;
  await page.route("**/api/composer-defaults?**", async route => {
    readingDefaults = true;
    await defaults.promise;
    await route.fulfill({ json: { source: "recent", settings: { modelId: "delayed", fastMode: "fast" } } });
  });
  await page.route("**/api/tool-options?**", async route => {
    await catalog.promise;
    await route.fulfill({ json: { model: null, reasoning: null, extras: [] } });
  });
  try {
    await page.goto(`${origin}/?new`);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    await expect.poll(() => readingDefaults).toBe(true);
    await input(page).fill("设置未加载时发送");
    await expect(send(page)).toBeEnabled();
    const response = page.waitForResponse(candidate => candidate.request().method() === "POST" &&
      isBoundRequest(candidate.url(), "/api/tasks"));
    await send(page).click();
    const submitted = await response;
    expect(submitted.status()).toBe(201);
    const payload = submitted.request().postDataJSON();
    expect(payload).toMatchObject({ instruction: "设置未加载时发送", composerSettings: true });
    expect(payload).not.toHaveProperty("modelId");
    expect(payload).not.toHaveProperty("reasoningEffort");
    expect(payload).not.toHaveProperty("sessionOptions");
  } finally {
    defaults.resolve();
    catalog.resolve();
  }
});

test("最近使用的模型和已关闭快速模式独立于目录探测，并随派发提交", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "last-used", reasoningEffort: "high", fastMode: "off" },
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ status: 503, json: { error: "目录暂不可用" } }));
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await expect(page.getByRole("button", { name: "模型与推理 · 推理 high · last-used · 普通" })).toBeVisible();
  await input(page).fill("沿用上次设置");
  const response = page.waitForResponse(candidate => candidate.request().method() === "POST" &&
    isBoundRequest(candidate.url(), "/api/tasks"));
  await send(page).click();
  const submitted = await response;
  expect(submitted.status()).toBe(201);
  expect(submitted.request().postDataJSON()).toMatchObject({
    composerSettings: true, modelId: "last-used", reasoningEffort: "high", sessionOptions: { "fast-mode": "off" },
  });
});

test("最近使用的快速模式已不可用时可改用工具当前设置", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "single", reasoningEffort: "high", fastMode: "off" },
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "single", choices: [{ value: "single", label: "唯一模型" }] },
    reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] },
    extras: [],
  } }));
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  const model = page.getByRole("button", { name: /^模型与推理/ });
  await model.click();
  await expect(model).toHaveAccessibleName("模型与推理 · 推理 高 · 唯一模型 · 普通");
  await page.getByRole("button", { name: "使用工具当前设置" }).click();
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await expect(trigger).toContainText("工具当前设置");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  await options.click();
  const saved = page.locator(".pwa-draft-version").filter({ hasText: "派发设置草稿" });
  await expect(saved).toBeVisible();
  await page.reload();
  await options.click();
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await expect(trigger).toContainText("工具当前设置");
  await input(page).fill("快速档移除后继续发送");
  const response = page.waitForResponse(candidate => candidate.request().method() === "POST" &&
    isBoundRequest(candidate.url(), "/api/tasks"));
  await send(page).click();
  const submitted = await response;
  expect(submitted.status()).toBe(201);
  const payload = submitted.request().postDataJSON();
  expect(payload).toMatchObject({ composerSettings: true });
  expect(payload).not.toHaveProperty("modelId");
  expect(payload).not.toHaveProperty("reasoningEffort");
  expect(payload).not.toHaveProperty("sessionOptions");
});

defaultToolTest("取回失败派发时恢复本轮设置，换工具后按新工具解析", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID(), "Content-Type": composerSettingsMediaType },
    data: { projectId, toolId, instruction: "固定材料复审失败", composerSettings: true, modelId: "original",
      reasoningEffort: "high", sessionOptions: { "fast-mode": "off" } },
  });
  expect(created.status()).toBe(201);
  const { taskId } = await created.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("failed");

  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
  await page.route("**/api/tool-options?**", route => {
    const query = new URL(route.request().url()).searchParams;
    const models = query.get("toolId") === "hermes" ? { alternate: "新工具模型" }
      : { original: "原派发模型", draft: "草稿模型" };
    const choices = Object.entries(models).map(([value, label]) => ({ value, label }));
    return route.fulfill({ json: {
      model: { currentValue: query.get("modelId") ?? choices[0].value, choices },
      reasoning: { currentValue: "low", choices: [{ value: "low", label: "低" }, { value: "high", label: "高" }] },
      extras: [],
    } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const restore = page.getByRole("button", { name: "取回派发草稿" });
  await restore.click();
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await trigger.click();
  await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("draft");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  await expect(trigger).toContainText("草稿模型");

  await restore.click();
  await trigger.click();
  await expect(trigger).toContainText("原派发模型");
  await expect(trigger).toHaveAccessibleName("模型与推理 · 推理 高 · 原派发模型 · 普通");
  await page.getByRole("button", { name: "关闭模型设置" }).click();
  const picker = page.getByRole("combobox", { name: "执行工具", exact: true });
  await picker.click();
  await page.getByRole("option", { name: "接手工具", exact: true }).click();
  await trigger.click();
  await expect(trigger).toContainText("新工具模型");
  await expect(trigger).toHaveAccessibleName("模型与推理 · 推理 低 · 新工具模型");
});

test("快速模式档位已读到但当前值未知时明确显示由工具决定", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "single" },
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "single", choices: [{ value: "single", label: "唯一模型" }] },
    extras: [{ id: "fast-mode", currentValue: "fast", choices: [
      { value: "off", label: "普通" }, { value: "fast", label: "快速" },
    ] }],
  } }));
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await trigger.click();
  const speed = page.getByRole("combobox", { name: "速度档", exact: true });
  await expect(speed).toHaveValue("");
  await expect(speed.getByRole("option", { name: "由工具决定" })).toBeAttached();
  await expect(page.getByRole("button", { name: "开启快速模式" })).toHaveCount(0);
  await speed.selectOption("off");
  await expect(trigger).toHaveAccessibleName(/快速模式 关闭/);
});

test("三档速度自动切为下拉框，且历史 fastMode on 归一为 fast 提交", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: {
    source: "recent", settings: { modelId: "codex-5", reasoningEffort: "high", fastMode: "on" },
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "codex-5", choices: [{ value: "codex-5", label: "Codex 5" }] },
    reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] },
    extras: [{ id: "fast-mode", currentValue: "off", choices: [
      { value: "off", label: "Standard" }, { value: "fast", label: "Fast" }, { value: "ultrafast", label: "Ultrafast" },
    ] }],
  } }));
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  const trigger = page.getByRole("button", { name: /^模型与推理/ });
  await trigger.click();
  await expect(page.getByRole("button", { name: /快速模式/ })).toHaveCount(0);
  const speed = page.getByRole("combobox", { name: "速度档", exact: true });
  await expect(speed).toBeVisible();
  await expect(speed.locator("option[value='']")).toHaveText("默认 · Fast");
  await expect(page.getByRole("alert")).toHaveCount(0);

  // Submitting default inherits normalized "fast" (not legacy "on").
  await input(page).fill("沿用归一后的快速档");
  const [firstSubmitted] = await Promise.all([
    page.waitForRequest(candidate => candidate.method() === "POST" && isBoundRequest(candidate.url(), "/api/tasks")),
    send(page).click(),
  ]);
  expect(firstSubmitted.postDataJSON()).toMatchObject({
    composerSettings: true, modelId: "codex-5", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" },
  });

  // Choosing ultrafast submits "ultrafast".
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await trigger.click();
  await speed.selectOption("off");
  await expect(trigger.locator(".model-picker-extras")).toHaveText("· Standard");
  await speed.selectOption("ultrafast");
  await expect(trigger).toHaveAccessibleName(/ · Ultrafast$/);
  await input(page).fill("切换到极速档");
  const [secondSubmitted] = await Promise.all([
    page.waitForRequest(candidate => candidate.method() === "POST" && isBoundRequest(candidate.url(), "/api/tasks")),
    send(page).click(),
  ]);
  expect(secondSubmitted.postDataJSON()).toMatchObject({
    composerSettings: true, modelId: "codex-5", reasoningEffort: "high", sessionOptions: { "fast-mode": "ultrafast" },
  });
});

test("恢复已有会话草稿时，目标会话不在首页或列表失败可在发送区直接重试和加载更多", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("需要从第二页恢复已有会话");
  let phase = "save";
  await page.route("**/api/sessions?**", route => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    if (phase === "save") {
      return route.fulfill({ json: { sessions: [{ sessionId: "session-page-2", title: "第二页会话" }] } });
    }
    if (phase === "fail") {
      phase = "paged";
      return route.fulfill({ status: 502, json: { error: "会话列表暂时不可用" } });
    }
    if (cursor === "page-2") {
      return route.fulfill({ json: { sessions: [{ sessionId: "session-page-2", title: "第二页会话" }] } });
    }
    return route.fulfill({ json: {
      sessions: [{ sessionId: "session-page-1", title: "首页会话" }],
      nextCursor: "page-2",
    } });
  });
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("session-page-2");
  await page.keyboard.press("Escape");
  await expect.poll(() => page.evaluate(async () => {
    return await new Promise<boolean>((resolve, reject) => {
      const request = indexedDB.open("windrose-text-drafts", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const saved = db.transaction("drafts").objectStore("drafts").get('windrose.dispatch-draft.v2.["project","browser"]');
        saved.onsuccess = () => { db.close(); resolve(saved.result?.some(item => item.dispatch.sessionId === "session-page-2") === true); };
        saved.onerror = () => { db.close(); reject(saved.error); };
      };
    });
  })).toBe(true);

  phase = "fail";
  await page.reload();
  await page.getByRole("button", { name: "派发选项" }).click();
  const saved = page.locator(".pwa-draft-version").filter({ hasText: "需要从第二页恢复已有会话" });
  await saved.getByRole("button", { name: "恢复", exact: true }).click();
  await page.keyboard.press("Escape");

  const resume = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(resume).toBeDisabled();
  await expect(page.locator(".composer-input-note")).toContainText("无法读取已有会话：会话列表暂时不可用");
  await page.getByRole("button", { name: "重试", exact: true }).click();

  await expect(resume).toBeDisabled();
  await expect(page.locator(".composer-input-note")).toContainText("当前列表未显示原会话");
  await page.getByRole("button", { name: "加载更多", exact: true }).click();

  await expect(resume).toBeEnabled();
  await expect(page.locator(".composer-input-note")).toHaveCount(0);
  const posted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await resume.click();
  const dispatched = await posted;
  expect(dispatched.status()).toBe(201);
  expect(dispatched.request().postDataJSON()).toMatchObject({ sessionId: "session-page-2" });
});

for (const deleted of [false, true]) test(deleted ? "取回交接选段时正文确认任务删除，立即隐藏原任务"
  : "取回超出紧凑预算的交接选段时单独读取来源", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "大结果交接");
  const [original] = await taskAssignments(origin, request, taskId);
  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  const db = new DatabaseSync(workstation.databasePath);
  try {
    db.prepare("UPDATE results SET text=? WHERE id=?").run("选段内容" + "大正文".repeat(30000), original.result.resultId);
  } finally {
    db.close();
  }
  const path = `/api/tasks/${taskId}`;
  const task = await (await request.get(`${origin}${path}?view=compact&anchorId=${original.result.resultId}`)).json();
  expect(task.assignments[0].bodiesLoaded).toBe(false);
  await page.addInitScript(command => localStorage.setItem("windrose.pending." + command.key, JSON.stringify(command)), {
    key: randomUUID(), workstationUuid, path: path + "/assignments/excerpt", label: "交接",
    input: { toolId, instruction: "检查选段", sourceResultId: original.result.resultId, sourceRange: { start: 0, end: 4 } },
  });
  await page.goto(origin + "/?task=" + taskId);
  page.on("dialog", dialog => dialog.accept());
  const pending = await openPendingNotice(page, "待核对提交");
  const card = page.locator("#assignment-" + original.assignmentId);
  if (deleted) {
    await expect(card.locator("[data-rendered-result]").first()).toBeAttached();
    await page.route(url => url.pathname === path && url.searchParams.get("view") === "bodies", route =>
      route.fulfill({ status: 404, json: { error: "找不到任务", errorCode: "TASK_NOT_FOUND" } }));
  }
  await pending.getByRole("button", { name: "取回交接草稿" }).click();
  if (deleted) {
    await expect(page.getByText("找不到任务", { exact: true }).first()).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(pending).toBeVisible();
    return;
  }
  await expect(input(page)).toHaveText("检查选段");
  await page.getByRole("button", { name: "查看交接内容" }).click();
  const preview = page.getByRole("dialog", { name: "交接内容预览" });
  await expect(preview).toContainText("选段内容");
  await expect(preview).not.toContainText("大正文");
});
