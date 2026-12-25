import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, input } from "./helpers.ts";

const appMenu = (page: Page) => page.locator("[data-context-menu]");

async function menuItems(page: Page) {
  await expect(appMenu(page)).toBeVisible();
  return appMenu(page).getByRole("menuitem").allInnerTexts();
}

async function confirmNext(page: Page, action: () => Promise<void>) {
  const prompt = page.waitForEvent("dialog").then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  const [message] = await Promise.all([prompt, action()]);
  return message;
}

const renameBox = (page: Page) => page.getByRole("complementary", { name: "任务侧栏" }).getByRole("textbox", { name: "任务标题" });

function sidebarRow(page: Page, title: string): Locator {
  return page.getByRole("complementary", { name: "任务侧栏" }).locator(".task-list-row").filter({ hasText: title });
}

test("工作机侧栏右键：菜单项、行内重命名、删除活动任务", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const keep = await createDeliveredTask(origin, request, "右键菜单保留的任务");
  await createDeliveredTask(origin, request, "右键菜单要删除的任务");
  await page.goto(`${origin}/?task=${keep}`);

  const row = sidebarRow(page, "右键菜单保留的任务");
  await row.locator("a").click({ button: "right" });
  expect(await menuItems(page)).toEqual(["打开", "在新标签页打开", "复制任务链接", "置顶", "重命名",
    expect.stringMatching(/^在「.+」新建任务$/), "并入任务…", "归档", "删除…"]);

  await appMenu(page).getByRole("menuitem", { name: "重命名" }).click();
  await expect(appMenu(page)).toBeHidden();
  const title = renameBox(page);
  await expect(title).toBeFocused();
  await title.fill("右键改过的标题");
  await title.press("Enter");
  await expect(sidebarRow(page, "右键改过的标题").locator("a")).toBeFocused();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("右键改过的标题");
  expect((await (await request.get(`${origin}/api/tasks/${keep}`)).json()).title).toBe("右键改过的标题");

  // Escape leaves the title as it was.
  await sidebarRow(page, "右键改过的标题").locator("a").click({ button: "right" });
  await appMenu(page).getByRole("menuitem", { name: "重命名" }).click();
  await renameBox(page).fill("不保存");
  await page.keyboard.press("Escape");
  await expect(sidebarRow(page, "右键改过的标题")).toBeVisible();

  const doomed = sidebarRow(page, "右键菜单要删除的任务");
  await doomed.locator("a").click({ button: "right" });
  const message = await confirmNext(page, () => appMenu(page).getByRole("menuitem", { name: "删除…" }).click());
  expect(message).toContain("先归档再删除");
  await expect(doomed).toHaveCount(0);
  const archived = await (await request.post(`${origin}/api/task-history/search`, {
    data: { query: "", lifecycle: "archived" } })).json();
  expect(archived.items.map((item: { objective: string }) => item.objective)).not.toContain("右键菜单要删除的任务");
});

test("Shift+右键保留浏览器菜单；Esc 关闭应用菜单", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "原生菜单逃生口");
  await page.goto(`${origin}/?task=${taskId}`);
  const link = sidebarRow(page, "原生菜单逃生口").locator("a");
  const defaultPrevented = page.evaluate(() => new Promise(resolve => {
    document.addEventListener("contextmenu", event => setTimeout(() => resolve(event.defaultPrevented)), { once: true });
  }));
  await link.click({ button: "right", modifiers: ["Shift"] });
  expect(await defaultPrevented).toBe(false);
  await expect(appMenu(page)).toBeHidden();

  await link.click({ button: "right" });
  await expect(appMenu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(appMenu(page)).toBeHidden();
});

test("总览卡片与总览侧栏右键：重命名与删除跨工作机写入", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "总览右键任务");
  await createDeliveredTask(origin, request, "总览右键删除");
  await page.goto(origin);

  const sideRow = sidebarRow(page, "总览右键任务");
  await sideRow.locator("a").click({ button: "right" });
  expect(await menuItems(page)).toContain("重命名");
  await appMenu(page).getByRole("menuitem", { name: "重命名" }).click();
  const input = renameBox(page);
  await input.fill("总览改名");
  await input.press("Enter");
  await expect(sidebarRow(page, "总览改名")).toBeVisible();
  expect((await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).title).toBe("总览改名");

  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const card = overview.locator(".overview-task").filter({ hasText: "总览右键删除" });
  await card.locator(".overview-task-link").click({ button: "right" });
  expect(await menuItems(page)).toEqual(expect.arrayContaining(["打开", "复制任务链接", "归档", "删除…"]));
  await confirmNext(page, () => appMenu(page).getByRole("menuitem", { name: "删除…" }).click());
  await expect(card).toHaveCount(0);
});

function mockClipboard(page: Page) {
  return page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => sessionStorage.setItem("copied", text) },
    });
  });
}

const copied = (page: Page) => page.evaluate(() => sessionStorage.getItem("copied"));

test("回复区右键：整段操作、选段操作、指令气泡", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await mockClipboard(page);
  const instruction = "右键回复区的任务";
  const taskId = await createDeliveredTask(origin, request, instruction);
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [{ assignmentId, result }] = detail.assignments;
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const rendered = card.locator("[data-rendered-result]");
  await expect(rendered).toBeVisible();

  await rendered.click({ button: "right" });
  expect(await menuItems(page)).toEqual(expect.arrayContaining(["复制回答", "复制本轮链接", "交接此结果", "交付核对"]));
  await appMenu(page).getByRole("menuitem", { name: "复制回答" }).click();
  await expect.poll(() => copied(page)).toBe(result.text);

  await rendered.click({ button: "right" });
  await appMenu(page).getByRole("menuitem", { name: "复制本轮链接" }).click();
  await expect.poll(() => copied(page)).toContain(`result-${result.resultId}`);

  // Text selected in the result: the menu offers only selection actions.
  const word = await rendered.evaluate(element => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode()) && !node.textContent!.trim()) { /* skip blanks */ }
    const text = node!.textContent!;
    const start = text.search(/\S/);
    const range = document.createRange();
    range.setStart(node!, start);
    range.setEnd(node!, Math.min(text.length, start + 4));
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const rect = range.getBoundingClientRect();
    return { text: range.toString(), x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(word.x, word.y, { button: "right" });
  expect(await menuItems(page)).toEqual(["复制", "引用选段"]);
  await appMenu(page).getByRole("menuitem", { name: "引用选段" }).click();
  await expect(input(page)).toContainText(word.text);

  // The instruction bubble.
  await input(page).fill("");
  const bubble = card.locator(".message-user .instruction");
  await bubble.click({ button: "right" });
  expect(await menuItems(page)).toEqual(expect.arrayContaining(["复制指令", "复用这条指令"]));
  await appMenu(page).getByRole("menuitem", { name: "复用这条指令" }).click();
  await expect(input(page)).toHaveText(instruction);
  await expect(input(page)).toBeFocused();
});

test("会话标签右键：仅查看不切换发送目标", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "会话标签右键");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const turn = (session: string, n: number) => ({
    ...base, assignmentId: crypto.randomUUID(), turn: n, sessionId: session, conversationKey: JSON.stringify([base.toolId, session]),
    canResume: true, instruction: `指令 ${n}`, result: { ...base.result, resultId: crypto.randomUUID(), text: `结果 ${n}` },
  });
  const assignments = [turn("one", 1), turn("two", 2), turn("one", 3)];
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments } }));
  await page.goto(`${origin}/?task=${taskId}`);
  const tabs = page.getByRole("tablist", { name: "任务会话" });
  const tab = (name: string) => tabs.getByRole("tab", { name: new RegExp(`^${name} ·`) });
  await expect(tab("会话 1").locator(".session-tab-target")).toHaveCount(1);

  await tab("会话 2").click({ button: "right" });
  expect(await menuItems(page)).toEqual(["切换到此会话", "仅查看，不切换发送目标", "继续会话 2", "复制会话 ID", "查看会话详情",
    "移到任务…"]);
  await appMenu(page).getByRole("menuitem", { name: "仅查看，不切换发送目标" }).click();
  await expect(tab("会话 2")).toHaveAttribute("aria-selected", "true");
  await expect(tab("会话 1").locator(".session-tab-target")).toHaveCount(1);
  await expect(tab("会话 2").locator(".session-tab-target")).toHaveCount(0);
});

test("归档列表行右键恢复", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "归档列表右键恢复");
  await request.post(`${origin}/api/tasks/${taskId}/lifecycle`, {
    headers: { "Idempotency-Key": crypto.randomUUID() }, data: { action: "archive" } });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("button", { name: "已归档任务", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "已归档任务" });
  const row = dialog.getByRole("listitem").filter({ hasText: "归档列表右键恢复" });
  await row.click({ button: "right" });
  expect(await menuItems(page)).toEqual(["打开", "恢复", "删除…"]);
  await appMenu(page).getByRole("menuitem", { name: "恢复" }).click();
  await expect(row).toHaveCount(0);
  expect((await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).lifecycle).toBe("active");
});

test("窄屏触屏长按任务行打开同一菜单，可置顶且不会打开任务", async ({ browser, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "触屏长按的任务");
  await createDeliveredTask(origin, request, "当前打开的任务");
  const context = await browser.newContext({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/?new`);
    await page.getByRole("button", { name: "任务列表" }).click();
    const link = sidebarRow(page, "触屏长按的任务").locator("a");
    await expect(link).toBeVisible();
    await link.click({ trial: true });
    const box = (await link.boundingBox())!;
    const touch = await context.newCDPSession(page);
    const point = { x: Math.round(box.x + 40), y: Math.round(box.y + box.height / 2) };
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.waitForTimeout(700);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    expect(await menuItems(page)).toContain("置顶");
    expect(new URL(page.url()).searchParams.get("task")).not.toBe(taskId);
    await appMenu(page).getByRole("menuitem", { name: "置顶" }).click();
    await expect(page.getByRole("region", { name: "置顶任务" }).or(page.locator(".sidebar-pinned-tasks"))
      .filter({ hasText: "触屏长按的任务" })).toBeVisible();
  } finally {
    await context.close();
  }
});

test("键盘菜单键在聚焦的任务行下方打开菜单", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "键盘打开菜单");
  await page.goto(`${origin}/?task=${taskId}`);
  const link = sidebarRow(page, "键盘打开菜单").locator("a");
  await link.focus();
  await page.keyboard.press("ContextMenu");
  await expect(appMenu(page)).toBeVisible();
  const [menu, row] = await Promise.all([appMenu(page).boundingBox(), link.boundingBox()]);
  expect(Math.abs(menu!.y - (row!.y + row!.height))).toBeLessThan(12);
  await page.keyboard.press("ArrowDown");
  await expect(appMenu(page).getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(link).toBeFocused();
});

test("侧栏改名期间收到其他窗口的新标题时保留对方的修改", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "并发编辑的任务");
  await page.goto(`${origin}/?task=${taskId}`);
  await sidebarRow(page, "并发编辑的任务").locator("a").click({ button: "right" });
  await appMenu(page).getByRole("menuitem", { name: "重命名" }).click();
  const editor = renameBox(page);
  await editor.fill("本窗口的草稿");

  const detailUrl = `${origin}/api/tasks/${taskId}`;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const path = `/api/workstations/${workstationUuid}/api/tasks/${taskId}/title`;
  const response = await request.post(origin + path, {
    headers: { "Idempotency-Key": crypto.randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
    data: { title: "其他窗口的新标题", expectedTitle: null },
  });
  expect(response.status()).toBe(200);
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("其他窗口的新标题", { timeout: 15000 });
  await editor.press("Enter");
  await expect(editor).toHaveAttribute("aria-invalid", "true");
  await expect(editor).toHaveValue("本窗口的草稿");
  expect((await (await request.get(detailUrl)).json()).title).toBe("其他窗口的新标题");
});

test("从任务返回上一任务时关闭旧指令菜单", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const first = await createDeliveredTask(origin, request, "返回的任务");
  await createDeliveredTask(origin, request, "打开菜单的任务");
  await page.goto(`${origin}/?task=${first}`);
  await sidebarRow(page, "打开菜单的任务").locator("a").click();
  await page.locator(".message-user .instruction").filter({ hasText: "打开菜单的任务" }).click({ button: "right" });
  await expect(appMenu(page)).toBeVisible();
  await page.goBack();
  await expect(page.locator(".message-user .instruction").filter({ hasText: "返回的任务" })).toBeVisible();
  await expect(appMenu(page)).toHaveCount(0);
});
