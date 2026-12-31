import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test, toolId } from "./fixtures.ts";
import { addRound, chooseSessionMode, createDeliveredTask, input, pickFork, sessionToolbar, taskAssignments } from "./helpers.ts";

const tabs = (page: Page) => page.getByRole("tablist", { name: "任务会话" });
const tab = (page: Page, name: string) => tabs(page).getByRole("tab", { name: new RegExp(`^${name} ·`) });
const moveDialog = (page: Page) => page.locator("dialog.task-move");
const notice = (page: Page, text: string | RegExp) => page.locator(".workspace-notice", { hasText: text });

async function rename(origin: string, request: APIRequestContext, taskId: string, title: string) {
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const response = await request.post(`${origin}/api/tasks/${taskId}/title`, {
    headers: { "Idempotency-Key": randomUUID(), "x-windrose-expected-workstation": workstationUuid },
    data: { title, expectedTitle: null },
  });
  expect(response.status()).toBe(200);
}

// Task A holds two native sessions; task B is another task of the same project.
async function twoSessionTask(origin: string, request: APIRequestContext) {
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 move-a");
  await rename(origin, request, taskId, "来源任务 A");
  const second = await addRound(origin, request, taskId, { instruction: "验证默认续聊 move-b" });
  const [first] = await taskAssignments(origin, request, taskId);
  const targetId = await createDeliveredTask(origin, request, "目标任务内容");
  await rename(origin, request, targetId, "目标任务 B");
  return { taskId, targetId, first, second };
}

async function chooseTarget(page: Page, title: string) {
  const dialog = moveDialog(page);
  await dialog.locator(".task-history-item", { hasText: title }).getByRole("button", { name: "选择" }).click();
}

test("从会话标签和回复菜单移到已有任务与新任务，两边更新，发送目标重置且草稿保留", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId, first, second } = await twoSessionTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);

  await input(page).fill("移动后仍保留的草稿");
  await tab(page, "会话 2").click();
  const secondCard = page.locator(`#assignment-${second}`);
  await secondCard.getByRole("button", { name: "用此结果交接" }).click();
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toBeVisible();

  await tab(page, "会话 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移到任务…" }).click();
  const dialog = moveDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".task-history-item", { hasText: "目标任务 B" })).toBeVisible();
  await expect(dialog.locator(".task-history-item", { hasText: "来源任务 A" })).toHaveCount(0);
  const segments = dialog.getByRole("group", { name: "要移动的会话" });
  await expect(segments.getByRole("checkbox", { name: /会话 2/ })).toBeChecked();
  await expect(segments.getByRole("checkbox", { name: /会话 1/ })).not.toBeChecked();
  await chooseTarget(page, "目标任务 B");
  const versionReads: (string | null)[] = [];
  page.on("request", sent => {
    const url = new URL(sent.url());
    if (url.pathname === "/api/tasks/versions") versionReads.push(url.searchParams.get("ids"));
  });
  await dialog.getByRole("button", { name: "移动", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(versionReads).toEqual([`${taskId},${targetId}`]);

  await expect(notice(page, "已移到任务「目标任务 B」")).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  await expect(page.locator(`#assignment-${second}`)).toHaveCount(0);
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toHaveCount(0);
  await expect(input(page)).toHaveText("移动后仍保留的草稿");
  expect((await taskAssignments(origin, request, taskId)).map((item: { assignmentId: string }) => item.assignmentId)).toEqual([first.assignmentId]);
  expect((await taskAssignments(origin, request, targetId)).map((item: { assignmentId: string }) => item.assignmentId)).toContain(second);

  // The last session leaves through the reply's "more" menu into a new task.
  const firstCard = page.locator(`#assignment-${first.assignmentId}`);
  await firstCard.getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "将本会话移到任务…" }).click();
  await dialog.getByRole("button", { name: "新建任务" }).click();
  await dialog.getByRole("textbox", { name: "新任务标题" }).fill("新建的目标任务");
  await dialog.getByRole("button", { name: "移动", exact: true }).click();
  await expect(notice(page, "已移到任务「新建的目标任务」")).toBeVisible();
  await expect(notice(page, "此任务已没有会话")).toBeVisible();
  const go = notice(page, "已移到任务「新建的目标任务」").getByRole("link", { name: "前往" });
  await expect(go).toBeVisible();
  expect(await taskAssignments(origin, request, taskId)).toEqual([]);

  page.once("dialog", dialog => void dialog.accept());
  await notice(page, "此任务已没有会话").getByRole("button", { name: "归档" }).click();
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).lifecycle).toBe("archived");
});

test("侧栏任务行菜单并入其他任务后来源归档", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const sourceId = await createDeliveredTask(origin, request, "要并入的任务内容");
  await rename(origin, request, sourceId, "要并入的任务");
  const targetId = await createDeliveredTask(origin, request, "并入目标内容");
  await rename(origin, request, targetId, "并入目标");
  await page.goto(`${origin}/?task=${sourceId}`);
  const row = page.getByRole("complementary", { name: "任务侧栏" }).locator(".task-list-row").filter({ hasText: "要并入的任务" });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "并入任务…" }).click();
  const dialog = moveDialog(page);
  await expect(dialog.getByRole("heading", { name: "将「要并入的任务」并入任务" })).toBeVisible();
  await expect(dialog.getByRole("group", { name: "要移动的会话" })).toHaveCount(0);
  await chooseTarget(page, "并入目标");
  await dialog.getByRole("button", { name: "并入", exact: true }).click();
  await expect(notice(page, "已并入任务「并入目标」")).toBeVisible();
  await expect(page.locator(".workspace-meta")).toContainText("已归档");
  await expect(row).toHaveCount(0);
  const source = await (await request.get(`${origin}/api/tasks/${sourceId}`)).json();
  expect(source.lifecycle).toBe("archived");
  expect(source.assignments).toEqual([]);
  expect(await taskAssignments(origin, request, targetId)).toHaveLength(2);
});

test("进行中的会话置灰并写明原因，被工作机拒绝时在对话框内显示原因", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId } = await twoSessionTask(origin, request);
  const running = await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
  await page.goto(`${origin}/?task=${taskId}`);
  await tab(page, "会话 1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移到任务…" }).click();
  const dialog = moveDialog(page);
  const segments = dialog.getByRole("group", { name: "要移动的会话" });
  const blocked = segments.locator("label", { has: page.locator(`input[type=checkbox]:disabled`) });
  await expect(blocked).toHaveCount(1);
  await expect(blocked).toContainText("会话进行中，结束后再移动");

  const reason = "有未结束的交接引用这些会话的答复，结束后再移动";
  await page.route("**/sessions/move", route => route.fulfill({ status: 409, json: { error: reason, errorCode: "SESSION_MOVE_REJECTED" } }));
  await chooseTarget(page, "目标任务 B");
  await dialog.getByRole("button", { name: "移动", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(reason);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await taskAssignments(origin, request, targetId))).toHaveLength(1);
  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).find((item: { assignmentId: string }) =>
    item.assignmentId === running)?.state).toBe("succeeded");
});

test("跨任务的交接来源链接到所在任务，旧派发链接按派发定位跳转", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 origin-session");
  await rename(origin, request, taskId, "交接所在任务");
  const [first] = await taskAssignments(origin, request, taskId);
  const response = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { toolId, instruction: "验证默认续聊 handoff-session", sourceResultId: first.result.resultId },
  });
  expect(response.status()).toBe(201);
  const { assignmentId: handoff } = await response.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");
  const targetId = await createDeliveredTask(origin, request, "来源被移到这里");
  await rename(origin, request, targetId, "来源新家");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const target = await (await request.get(`${origin}/api/tasks/${targetId}`)).json();
  const moved = await request.post(`${origin}/api/tasks/${taskId}/sessions/move`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { sessionKeys: [first.conversationKey], target: { taskId: targetId, expectedTaskVersion: target.resumeVersion },
      expectedTaskVersion: detail.resumeVersion },
  });
  expect(moved.status()).toBe(200);

  await page.goto(`${origin}/?task=${taskId}#assignment-${handoff}`);
  const card = page.locator(`#assignment-${handoff}`);
  const link = card.locator(".collaboration-source-row", { hasText: "交接来源" }).getByRole("link", { name: "任务「来源新家」 · 查看" });
  await expect(link).toBeVisible();
  await expect(card).not.toContainText("来源不可定位");
  await link.click();
  await expect(page).toHaveURL(new RegExp(`\\?task=${targetId}#result-${first.result.resultId}`));
  await expect(page.locator(`#assignment-${first.assignmentId}`)).toBeVisible();

  await page.goto(`${origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  await expect(page).toHaveURL(new RegExp(`\\?task=${targetId}#assignment-${first.assignmentId}`));
  await expect(page.locator(`#assignment-${first.assignmentId}`)).toBeVisible();
});

test("定点分叉可选新任务或已有任务，恢复型分叉不显示目标；改目标是另一份草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId } = await twoSessionTask(origin, request);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [original] = detail.assignments;
  const failed = { ...original, assignmentId: randomUUID(), state: "failed", result: null, sessionId: null, conversationKey: null,
    canResume: false, canFork: true, error: "模拟失败" };
  const points = [{ cursorId: "after-answer", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "a" } }];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...original, forkPoints: points }, ...detail.assignments.slice(1), failed] } }));
  const submitted: Record<string, any>[] = [];
  await page.route(`**/api/tasks/${taskId}/assignments/fork`, route => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill({ status: 201, json: { taskId: targetId, assignmentId: randomUUID() } });
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${failed.assignmentId}`);
  await page.locator(`#assignment-${failed.assignmentId}`).getByRole("button", { name: "复制历史并继续" }).click();
  await expect(page.locator("#dispatch .source", { hasText: "复制历史并继续" })).toBeVisible();
  await expect(page.locator("#dispatch .fork-target")).toHaveCount(0);
  await page.locator("#dispatch .source-actions").getByRole("button", { name: "改用新会话" }).click();

  await page.goto(`${origin}/?task=${taskId}#assignment-${original.assignmentId}`);
  const card = page.locator(`#assignment-${original.assignmentId}`);
  await pickFork(page, card, /答复之后.*从此分叉/);
  const targetMenu = page.getByRole("button", { name: /^分叉到：/ });
  await expect(targetMenu).toHaveAccessibleName("分叉到：当前任务");
  await input(page).fill("分叉到新任务的指令");
  await targetMenu.click();
  await page.getByRole("menuitem", { name: "新建任务" }).click();
  await expect(targetMenu).toHaveAccessibleName("分叉到：新任务");
  await expect(input(page)).toHaveText("分叉到新任务的指令");
  await input(page).fill("只在新任务草稿里");
  // Back to the current task: that draft kept the text from before the switch.
  await targetMenu.click();
  await page.getByRole("menuitem", { name: "当前任务" }).click();
  await expect(input(page)).toHaveText("分叉到新任务的指令");
  await targetMenu.click();
  await page.getByRole("menuitem", { name: "新建任务" }).click();
  await expect(input(page)).toHaveText("只在新任务草稿里");
  await page.getByRole("textbox", { name: "新任务标题" }).fill("分叉出的新任务");
  await expect(input(page)).toHaveText("只在新任务草稿里");
  await page.getByRole("button", { name: "确认分叉并发送" }).click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({ forkFromAssignmentId: original.assignmentId, cursorId: "after-answer",
    instruction: "只在新任务草稿里", target: { new: { title: "分叉出的新任务" } } });
  await expect(notice(page, /^已分叉到任务「/)).toBeVisible();
  await expect(notice(page, /^已分叉到任务「/).getByRole("link", { name: "前往" })).toHaveAttribute("href", new RegExp(`task=${targetId}`));
  await expect(page).toHaveURL(new RegExp(`task=${taskId}`));

  await pickFork(page, card, /答复之后.*从此分叉/);
  await targetMenu.click();
  await page.getByRole("menuitem", { name: "选择已有任务…" }).click();
  const dialog = moveDialog(page);
  await expect(dialog.getByRole("heading", { name: "分叉到已有任务" })).toBeVisible();
  await chooseTarget(page, "目标任务 B");
  await dialog.getByRole("button", { name: "选择", exact: true }).click();
  await expect(targetMenu).toHaveAccessibleName("分叉到：任务「目标任务 B」");
  await input(page).fill("分叉到已有任务");
  await page.getByRole("button", { name: "确认分叉并发送" }).click();
  await expect.poll(() => submitted.length).toBe(2);
  expect(submitted[1]).toMatchObject({ instruction: "分叉到已有任务", target: { taskId: targetId } });
  await expect(notice(page, "已分叉到任务「目标任务 B」")).toBeVisible();
});

test("任务选择器快速输入时防抖，只发最后一次检索且不触发 429", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId } = await twoSessionTask(origin, request);
  for (const title of ["检索甲", "检索乙"]) await rename(origin, request, await createDeliveredTask(origin, request, title), title);
  const searches: string[] = [];
  const statuses: number[] = [];
  page.on("request", item => {
    if (item.url().endsWith("/api/task-history/search") && item.method() === "POST") searches.push(item.postDataJSON().query);
  });
  page.on("response", item => {
    if (item.url().endsWith("/api/task-history/search")) statuses.push(item.status());
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await tab(page, "会话 1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移到任务…" }).click();
  const dialog = moveDialog(page);
  await expect(dialog.locator(".task-history-item")).toHaveCount(3);
  await dialog.getByRole("searchbox", { name: "搜索同项目任务" }).pressSequentially("检索乙", { delay: 40 });
  await expect(dialog.locator(".task-history-item")).toHaveCount(1);
  await expect(dialog.locator(".task-history-item")).toContainText("检索乙");
  expect(searches).toEqual(["", "检索乙"]);
  expect(statuses.every(status => status === 200)).toBe(true);
});

test("对话框只属于打开它的任务，浏览器后退即关闭", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId } = await twoSessionTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
  await page.getByRole("complementary", { name: "任务侧栏" }).locator(".task-list-row").filter({ hasText: "目标任务 B" }).locator("a").click();
  await expect(page).toHaveURL(new RegExp(`task=${targetId}`));
  const [only] = await taskAssignments(origin, request, targetId);
  await page.locator(`#assignment-${only.assignmentId}`).getByRole("button", { name: "更多" }).click();
  await page.getByRole("menuitem", { name: "将本会话移到任务…" }).click();
  await expect(moveDialog(page)).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}`));
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
  await expect(moveDialog(page)).toHaveCount(0);
  await page.goForward();
  await expect(page).toHaveURL(new RegExp(`task=${targetId}`));
  await expect(page.locator(`#assignment-${only.assignmentId}`)).toBeVisible();
  await expect(moveDialog(page)).toHaveCount(0);
});

test("移走分叉所在的会话后回到分叉前的发送目标，分叉草稿并入任务草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId, first, second } = await twoSessionTask(origin, request);
  const points = [{ cursorId: "after-answer", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "a" } }];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", async route => {
    const response = await route.fetch();
    const detail = await response.json();
    await route.fulfill({ response, json: { ...detail, assignments: detail.assignments?.map((item: object) => ({ ...item, forkPoints: points })) } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("原来的任务草稿");
  await tab(page, "会话 1").click();
  await page.locator(`#assignment-${first.assignmentId}`).getByRole("button", { name: "用此结果交接" }).click();
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toBeVisible();
  await tab(page, "会话 2").click();
  await pickFork(page, page.locator(`#assignment-${second}`), /答复之后.*从此分叉/);
  await expect(page.locator("#dispatch .fork-target")).toBeVisible();
  await input(page).fill("分叉里写的草稿");

  await tab(page, "会话 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移到任务…" }).click();
  await chooseTarget(page, "目标任务 B");
  await moveDialog(page).getByRole("button", { name: "移动", exact: true }).click();
  await expect(notice(page, "已移到任务「目标任务 B」")).toBeVisible();
  await expect(page.locator("#dispatch .fork-target")).toHaveCount(0);
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toBeVisible();
  await expect(input(page)).toHaveText(/^原来的任务草稿\s*分叉里写的草稿$/);
  expect((await taskAssignments(origin, request, targetId)).map((item: { assignmentId: string }) => item.assignmentId)).toContain(second);
});

test("在会话菜单手动选中的已有会话被移走后，发送目标回到默认且草稿保留", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, second } = await twoSessionTask(origin, request);
  const moving = (await taskAssignments(origin, request, taskId)).find((item: { assignmentId: string }) => item.assignmentId === second);
  const staying = (await taskAssignments(origin, request, taskId))[0];
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: staying.sessionId, title: "留下的会话" }, { sessionId: moving.sessionId, title: "要移走的会话" }],
  } }));
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("手动选会话后的草稿");
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption(moving.sessionId);
  await page.keyboard.press("Escape");
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "existing");

  await tab(page, "会话 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "移到任务…" }).click();
  await chooseTarget(page, "目标任务 B");
  await moveDialog(page).getByRole("button", { name: "移动", exact: true }).click();
  await expect(notice(page, "已移到任务「目标任务 B」")).toBeVisible();
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "recent");
  await expect(input(page)).toHaveText("手动选会话后的草稿");
});

test("别处移走发送目标所在的会话，刷新详情后同样重置", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId, second } = await twoSessionTask(origin, request);
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("另一个标签页移走后的草稿");
  await tab(page, "会话 2").click();
  await page.locator(`#assignment-${second}`).getByRole("button", { name: "用此结果交接" }).click();
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toBeVisible();
  const moving = (await taskAssignments(origin, request, taskId)).find((item: { assignmentId: string }) => item.assignmentId === second);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const target = await (await request.get(`${origin}/api/tasks/${targetId}`)).json();
  const moved = await request.post(`${origin}/api/tasks/${taskId}/sessions/move`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { sessionKeys: [moving.conversationKey], target: { taskId: targetId, expectedTaskVersion: target.resumeVersion },
      expectedTaskVersion: detail.resumeVersion },
  });
  expect(moved.status()).toBe(200);
  await expect(page.locator(`#assignment-${second}`)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator("#dispatch .source", { hasText: "交接结果" })).toHaveCount(0);
  await expect(page.locator("#dispatch")).not.toContainText("原分叉来源暂不可用");
  await expect(input(page)).toHaveText("另一个标签页移走后的草稿");
});

test("概览侧栏的任务行也能并入任务，打开该任务后用同一个对话框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const sourceId = await createDeliveredTask(origin, request, "概览并入来源内容");
  await rename(origin, request, sourceId, "概览并入来源");
  const targetId = await createDeliveredTask(origin, request, "概览并入目标内容");
  await rename(origin, request, targetId, "概览并入目标");
  await page.goto(origin);
  const row = page.getByRole("complementary", { name: "任务侧栏" }).locator(".task-list-row").filter({ hasText: "概览并入来源" });
  await row.locator("a").click({ button: "right" });
  await page.getByRole("menuitem", { name: "并入任务…" }).click();
  await expect(page).toHaveURL(new RegExp(`task=${sourceId}`));
  await expect(page).not.toHaveURL(/merge=/);
  const dialog = moveDialog(page);
  await expect(dialog.getByRole("heading", { name: "将「概览并入来源」并入任务" })).toBeVisible();
  await chooseTarget(page, "概览并入目标");
  await dialog.getByRole("button", { name: "并入", exact: true }).click();
  await expect(notice(page, "已并入任务「概览并入目标」")).toBeVisible();
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${sourceId}`)).json()).lifecycle).toBe("archived");
  expect(await taskAssignments(origin, request, targetId)).toHaveLength(2);
});

test("一个派发引用两个其他任务时，协作图列出两个来源任务并各自链接", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 引用两处来源");
  await addRound(origin, request, taskId, { instruction: "验证默认续聊 另一个会话" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [first, item] = detail.assignments;
  const sourceTasks = { handoff: { taskId: "task-p", title: "任务甲" }, revision: { taskId: "task-q", title: "任务乙" } };
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [first, { ...item, sourceResultId: "result-elsewhere", revisionOfReviewId: "review-elsewhere", sourceTasks }] } }));
  await page.goto(`${origin}/?task=${taskId}#assignment-${item.assignmentId}`);
  await expect(page.locator(`#collaboration-node-${item.assignmentId}`)).toContainText("来自任务「任务甲」、「任务乙」");
  const card = page.locator(`#assignment-${item.assignmentId}`);
  const handoff = card.locator(".collaboration-source-row", { hasText: "交接来源" }).getByRole("link", { name: "任务「任务甲」 · 查看" });
  await expect(handoff).toHaveAttribute("href", /task=task-p#result-result-elsewhere/);
  const revision = card.locator(".collaboration-source-row", { hasText: "审稿来源" }).getByRole("link", { name: "任务「任务乙」 · 查看" });
  await expect(revision).toHaveAttribute("href", /task=task-q#assignment-review-elsewhere/);
  await expect(card).not.toContainText("来源不可定位");
});

test("别处移走分叉所在的会话，刷新详情后分叉草稿并入任务草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, targetId, second } = await twoSessionTask(origin, request);
  const points = [{ cursorId: "after-answer", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "a" } }];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", async route => {
    const response = await route.fetch();
    const detail = await response.json();
    await route.fulfill({ response, json: { ...detail, assignments: detail.assignments?.map((item: object) => ({ ...item, forkPoints: points })) } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("任务草稿");
  await tab(page, "会话 2").click();
  await pickFork(page, page.locator(`#assignment-${second}`), /答复之后.*从此分叉/);
  await input(page).fill("别处移走前的分叉草稿");
  const moving = (await taskAssignments(origin, request, taskId)).find((item: { assignmentId: string }) => item.assignmentId === second);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const target = await (await request.get(`${origin}/api/tasks/${targetId}`)).json();
  const moved = await request.post(`${origin}/api/tasks/${taskId}/sessions/move`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { sessionKeys: [moving.conversationKey], target: { taskId: targetId, expectedTaskVersion: target.resumeVersion },
      expectedTaskVersion: detail.resumeVersion },
  });
  expect(moved.status()).toBe(200);
  await expect(page.locator(`#assignment-${second}`)).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator("#dispatch .fork-target")).toHaveCount(0);
  await expect(input(page)).toHaveText(/^任务草稿\s*别处移走前的分叉草稿$/);
});
