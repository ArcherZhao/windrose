import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, type Locator, type Request } from "@playwright/test";
import { projectId, test, toolId } from "./fixtures.ts";
import { addRound, createDeliveredTask, input, isBoundRequest, openWorkstationPanel, submit, taskAssignments } from "./helpers.ts";

test("点击编辑任务标题，失焦保存并保留原始目标", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "原始目标保留用于派发";
  const title = "新的显示标题";
  const taskId = await createDeliveredTask(origin, request, objective);
  const path = `/api/tasks/${taskId}/title`;
  const writes: unknown[] = [];
  const isTitleWrite = (req: Request) => req.method() === "POST" && isBoundRequest(req.url(), path);
  page.on("request", req => {
    if (isTitleWrite(req)) writes.push(req.postDataJSON());
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const heading = page.locator("main.task-workspace:not([hidden]) h1.workspace-title");
  const edit = heading.getByRole("button", { name: objective, exact: true });
  const editor = heading.getByRole("textbox", { name: "任务标题", exact: true });
  await expect(heading).toHaveText(objective);

  await edit.click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue(objective);
  await input(page).click();
  await expect(heading).toHaveText(objective);
  expect(writes).toEqual([]);

  await edit.click();
  await editor.fill("取消这次修改");
  await editor.press("Escape");
  await expect(heading).toHaveText(objective);
  expect(writes).toEqual([]);

  await edit.click();
  await editor.fill("   ");
  await input(page).click();
  await expect(editor).toHaveAttribute("aria-invalid", "true");
  await expect(heading.getByRole("alert")).toContainText("任务标题不能为空");
  expect(writes).toEqual([]);

  await editor.fill(title);
  const saved = page.waitForResponse(response => isTitleWrite(response.request()));
  await input(page).click();
  expect((await saved).status()).toBe(200);
  await expect(heading).toHaveText(title);
  await expect(page.getByRole("complementary", { name: "任务侧栏" })
    .getByRole("link", { name: new RegExp(`^${title}`) })).toBeVisible();
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  expect(detail).toMatchObject({ objective, title });
  expect(detail.assignments[0].instruction).toBe(objective);

  await page.reload();
  await expect(heading).toHaveText(title);
  expect(writes).toEqual([{ title, expectedTitle: null }]);
});

test("标题回执丢失时，失焦不吞掉派发且核对后可以继续改名", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "验证默认续聊 title-race";
  const taskId = await createDeliveredTask(origin, request, objective);
  const path = `/api/tasks/${taskId}/title`;
  const sentTitle = Promise.withResolvers<void>();
  const releaseReply = Promise.withResolvers<void>();
  let titleWrites = 0;
  await page.route(url => isBoundRequest(url, path), async route => {
    if (++titleWrites !== 1) return route.continue();
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    sentTitle.resolve();
    await releaseReply.promise;
    await route.abort("connectionreset");
  });
  try {
    await page.goto(`${origin}/?task=${taskId}`);
    const heading = page.locator("main.task-workspace:not([hidden]) h1.workspace-title");
    await input(page).fill("改名时仍然续聊");
    await heading.getByRole("button", { name: objective, exact: true }).click();
    const editor = heading.getByRole("textbox", { name: "任务标题", exact: true });
    await editor.fill("第一次改名");
    const sent = page.waitForResponse(response => isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/recent`) &&
      response.request().method() === "POST");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await sentTitle.promise;
    expect((await sent).status()).toBe(201);
    releaseReply.resolve();
    await expect(editor).toHaveCount(0);
    await heading.getByRole("button", { name: "第一次改名", exact: true }).click();
    await editor.fill("第二次改名");
    const saved = page.waitForResponse(response => isBoundRequest(response.url(), path) && response.request().method() === "POST");
    await editor.press("Enter");
    expect((await saved).status()).toBe(200);
    await expect(heading).toHaveText("第二次改名");
    expect(titleWrites).toBe(2);
  } finally {
    releaseReply.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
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
    expect(layout.shortestButton).toBeGreaterThanOrEqual(38);
    await group.evaluate(strip => { strip.scrollLeft = strip.scrollWidth; });
    await expect.poll(() => group.evaluate(strip => strip.scrollLeft)).toBeGreaterThan(0);
  } else {
    expect(layout.overflow).toBe(false);
  }
}

test("任务侧栏区分历史交付、执行中和未查看的派发结果", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "验证任务状态提示";
  const taskId = await createDeliveredTask(origin, request, objective);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const taskLink = sidebar.getByRole("link", { name: new RegExp(`^${objective}`) });
  const indicator = taskLink.locator(".task-status-dot");
  const openOverview = () => sidebar.getByRole("link", { name: "总览", exact: true }).click();
  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

  await page.goto(`${origin}/?new`);
  await expect(taskLink).toBeVisible();
  await expect(indicator).toHaveCount(0);

  await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
  await refresh();
  await expect(taskLink).toHaveAccessibleName(/执行中/);
  await expect(indicator).toHaveCSS("animation-name", "spin");
  await expect(indicator).toHaveCSS("border-right-color", "rgba(0, 0, 0, 0)");
  await openOverview();
  await expect(indicator).toHaveClass("task-status-dot running");

  workstation.releaseDelivery();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe("succeeded");
  await refresh();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
  await page.reload();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
  await indicator.click();
  await expect(page).toHaveURL(new RegExp(`\\?task=${taskId}`));
  await expect(taskLink).toHaveAccessibleName(/已交付/);
  await expect(indicator).toHaveCount(0);

  await addRound(origin, request, taskId, { instruction: "固定材料复审失败" }, "failed");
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

  await addRound(origin, request, taskId, { instruction: "快速交付的新一轮" });
  await refresh();
  await expect(indicator).toHaveClass("task-status-dot succeeded");
});

test("总览单台在线工作机直达指令，首次进入才加载工作台", async ({ page, workstation }) => {
  const { origin } = workstation;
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

    await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true }).click();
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

test("工作台分包首次加载失败后可重新加载原任务链接", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "重新加载后打开的任务";
  const taskId = await createDeliveredTask(origin, request, objective);
  const [assignment] = await taskAssignments(origin, request, taskId);
  const anchor = `result-${assignment.result.resultId}`;
  const taskUrl = `${origin}/?task=${taskId}#${anchor}`;
  const contentPath = /\/assets\/workstation-content-[^/]+\.js$/;
  await page.route(contentPath, route => route.abort());

  await page.goto(taskUrl);
  const notices = page.getByRole("region", { name: "操作提示", exact: true });
  const failure = notices.getByRole("alert").filter({ hasText: "工作台内容加载失败" });
  await expect(failure).toBeVisible();
  await page.unroute(contentPath);
  await notices.getByRole("button", { name: "重新加载", exact: true }).click();

  await expect(failure).toHaveCount(0);
  await expect(page).toHaveURL(taskUrl);
  await expect(page.getByRole("heading", { name: objective, exact: true })).toBeVisible();
  const result = page.locator(`#${anchor}`);
  await expect(result).toBeVisible();
  await expect(result).toContainText("测试结果 1");
});

test("普通任务显示用量但不加载管理页代码，管理页加载失败后可重新加载", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "只加载任务内容");
  const managementPath = /\/assets\/(?:tool-center|memory-center|page)-[^/]+\.(?:js|css)$/;
  const loaded: string[] = [];
  page.on("request", sent => { if (managementPath.test(sent.url())) loaded.push(sent.url()); });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "本轮信息", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "本轮信息" })).toContainText("暂无运行统计");
  expect(loaded).toEqual([]);

  await page.route("**/api/tools/*/status?**", route => route.fulfill({ status: 503, json: { error: "本用例不读取工具状态" } }));
  const toolCenter = /\/assets\/tool-center-[^/]+\.js$/;
  await page.route(toolCenter, route => route.abort());
  await page.goto(`${origin}/?tools`);
  const notices = page.getByRole("region", { name: "操作提示", exact: true });
  const failure = notices.getByRole("alert").filter({ hasText: "工作台内容加载失败" });
  await expect(failure).toBeVisible();
  await page.unroute(toolCenter);
  await notices.getByRole("button", { name: "重新加载", exact: true }).click();
  await expect(failure).toHaveCount(0);
  await expect(page.getByRole("region", { name: "工具中心" })).toBeVisible();
});

for (const width of [320, 390, 768, 1280]) {
  test(`选机页和派发栏在 ${width}px 保留平铺按钮与草稿`, async ({ page, workstation }) => {
    const { origin } = workstation;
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

    try {
      await page.goto(origin);
      const overview = page.getByRole("region", { name: "工作机任务总览" });
      await expect(overview.getByRole("button", { name: "测试工作机 6 在线" })).toBeVisible();
      // Wide layouts start a task from the sidebar; phones keep the header button.
      await (width > 760 ? page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true })
        : overview.getByRole("button", { name: "新任务", exact: true })).click();
      const chooser = page.getByRole("group", { name: "工作机", exact: true });
      const unavailable = chooser.getByRole("button", { name: "测试工作机 2 暂不可达" });
      await expect(unavailable).toBeDisabled();
      await expect(unavailable.locator(".workstation-status-dot")).toHaveAttribute("data-state", "offline");
      await expectPickerLayout(chooser, width);

      await page.getByRole("textbox", { name: "任务指令", exact: true }).fill("换工作机时带上这份草稿");
      await chooser.getByRole("button", { name: "测试工作机 6 在线" }).click();
      await expect(page).toHaveURL(`${origin}/w/machine-6/?new`);
      await expect(input(page)).toHaveText("换工作机时带上这份草稿");
      await expect(input(page)).toBeFocused();
      await expect(chooser.getByRole("button", { name: "测试工作机 6 在线" })).toHaveAttribute("aria-pressed", "true");
      await expectPickerLayout(chooser, width);

      await chooser.getByRole("button", { name: "测试工作机 1 在线" }).click();
      await expect(page).toHaveURL(`${origin}/w/machine-1/?new`);
      await expect(input(page)).toHaveText("换工作机时带上这份草稿");
    } finally {
      await page.goto("about:blank");
      await page.unrouteAll({ behavior: "wait" });
    }
  });
}

test("选机页收起侧栏后可在原页展开，焦点在两个按钮间移动", async ({ page, workstation }) => {
  const { origin } = workstation;
  const instances = [{ id: "machine-1", name: "测试工作机 1" }, { id: "machine-2", name: "测试工作机 2" }];
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
    await route.fulfill({ response, body });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/, "");
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  try {
    await page.goto(origin);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    await sidebar.getByRole("link", { name: "新任务", exact: true }).click();
    await expect(page.getByRole("group", { name: "工作机", exact: true })).toBeVisible();
    await sidebar.getByRole("button", { name: "收起侧栏" }).click();
    await expect(sidebar).toBeHidden();
    const expand = page.locator(".target-picker-page").getByRole("button", { name: "任务列表" });
    await expect(expand).toBeFocused();
    await expand.click();
    await expect(sidebar).toBeVisible();
    await expect(sidebar.getByRole("button", { name: "收起侧栏" })).toBeFocused();
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  }
});

test("侧栏项目内按最后消息排序，超过 10 条折叠，展开状态跨总览与任务页保留", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const oldest = await createDeliveredTask(origin, request, "顺序 01");
  for (let index = 2; index <= 12; index++) {
    await createDeliveredTask(origin, request, `顺序 ${String(index).padStart(2, "0")}`);
  }
  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const titles = sidebar.locator(".task-list-row .task-link-title");
  const descending = (from: number) => Array.from({ length: from }, (_, index) => `顺序 ${String(from - index).padStart(2, "0")}`);
  await expect(titles).toHaveText(descending(12).slice(0, 10));

  await sidebar.getByPlaceholder("筛选最近任务").fill("顺序");
  await expect(titles).toHaveCount(12);
  await sidebar.getByPlaceholder("筛选最近任务").clear();
  await expect(titles).toHaveCount(10);

  await sidebar.getByRole("button", { name: "展开全部 12 条" }).click();
  await expect(titles).toHaveText(descending(12));
  await titles.last().click();
  await expect(page).toHaveURL(new RegExp(`[?]task=${oldest}`));
  await expect(titles).toHaveText(descending(12));
  await addRound(origin, request, oldest, { instruction: "老任务的新消息" });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(titles).toHaveText(["顺序 01", ...descending(12).slice(0, 11)]);
  await sidebar.getByRole("button", { name: "收起", exact: true }).click();
  await expect(titles).toHaveText(["顺序 01", ...descending(12).slice(0, 9)]);
});

test("直接打开折叠范围外的任务时，侧栏仍显示并高亮它，可直接归档", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const oldest = await createDeliveredTask(origin, request, "顺序 01");
  for (let index = 2; index <= 12; index++) {
    await createDeliveredTask(origin, request, `顺序 ${String(index).padStart(2, "0")}`);
  }
  await page.goto(`${origin}/?task=${oldest}`);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const rows = sidebar.locator(".task-list-row");
  await expect(rows).toHaveCount(11);
  await expect(sidebar.getByRole("button", { name: "展开全部 12 条" })).toBeVisible();
  const current = rows.last();
  await expect(current).toContainText("顺序 01");
  await expect(current.getByRole("link")).toHaveAttribute("aria-current", "page");
  await current.hover();
  page.once("dialog", dialog => dialog.accept());
  await current.getByRole("button", { name: "归档", exact: true }).click();
  await expect(rows.filter({ hasText: "顺序 01" })).toHaveCount(0);
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${oldest}`)).json()).lifecycle).toBe("archived");
});

test("侧栏项目顺序固定，可用菜单或拖动调整，刷新和跨页面后保留", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const directory = await realpath(dirname(databasePath));
  const ids = [projectId];
  for (const name of ["乙项目", "丙项目"]) {
    const cwd = join(directory, name);
    await mkdir(cwd);
    const created = await request.post(`${origin}/api/project-management/projects`, {
      headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { name, cwd },
    });
    expect(created.status()).toBe(201);
    ids.push((await created.json()).projectId);
  }
  // 最新消息在最后登记的项目里，也不改变默认的登记顺序。
  for (const id of ids) {
    const task = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() }, data: { projectId: id, toolId, instruction: `任务 ${id}` },
    });
    expect(task.status()).toBe(201);
  }
  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const names = sidebar.locator(".group-heading-name");
  const heading = (name: string) => sidebar.locator(".group-heading", { hasText: name });
  await expect(names).toHaveText(["浏览器测试项目", "乙项目", "丙项目"]);

  await heading("丙项目").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "下移项目" })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "上移项目" }).click();
  await expect(names).toHaveText(["浏览器测试项目", "丙项目", "乙项目"]);

  await heading("浏览器测试项目").dragTo(heading("乙项目"));
  await expect(names).toHaveText(["丙项目", "乙项目", "浏览器测试项目"]);
  await heading("乙项目").dragTo(heading("丙项目"));
  await expect(names).toHaveText(["乙项目", "丙项目", "浏览器测试项目"]);
  await expect(sidebar.locator("[data-dragging], [data-drop]")).toHaveCount(0);

  // 键盘从「⋯」按钮调整，移动后焦点仍在原项目上。
  const more = heading("浏览器测试项目").getByRole("button", { name: "项目操作" });
  await more.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "下移项目" })).toHaveAttribute("aria-disabled", "true");
  await page.getByRole("menuitem", { name: "上移项目" }).press("Enter");
  await expect(names).toHaveText(["乙项目", "浏览器测试项目", "丙项目"]);
  await expect(more).toBeFocused();
  await heading("浏览器测试项目").dragTo(heading("丙项目"));
  await expect(names).toHaveText(["乙项目", "丙项目", "浏览器测试项目"]);

  // 其他标签页实时同步；往返缓存恢复和首次数据返回前错过的改动会重读。
  const other = await page.context().newPage();
  const otherNames = other.getByRole("complementary", { name: "任务侧栏" }).locator(".group-heading-name");
  const overviewHeld = Promise.withResolvers<void>();
  const releaseOverview = Promise.withResolvers<void>();
  await other.route("**/api/overview", async route => {
    overviewHeld.resolve();
    await releaseOverview.promise;
    await route.continue();
  });
  await other.goto(origin);
  await overviewHeld.promise;
  await heading("丙项目").click({ button: "right" });
  await page.getByRole("menuitem", { name: "上移项目" }).click();
  await expect(names).toHaveText(["丙项目", "乙项目", "浏览器测试项目"]);
  releaseOverview.resolve();
  await expect(otherNames).toHaveText(["丙项目", "乙项目", "浏览器测试项目"]);
  await heading("丙项目").click({ button: "right" });
  await page.getByRole("menuitem", { name: "下移项目" }).click();
  await expect(otherNames).toHaveText(["乙项目", "丙项目", "浏览器测试项目"]);
  await other.close();
  await page.evaluate(order => {
    const key = Object.keys(localStorage).find(name => name.startsWith("windrose.sidebar-project-order.v1."))!;
    const saved = localStorage.getItem(key)!;
    localStorage.setItem(key, JSON.stringify(order));
    window.dispatchEvent(new Event("pageshow"));
    localStorage.setItem(key, saved);
  }, [...ids].reverse());
  await expect(names).toHaveText(["丙项目", "乙项目", "浏览器测试项目"]);

  await page.reload();
  await expect(names).toHaveText(["乙项目", "丙项目", "浏览器测试项目"]);
  await sidebar.locator(".task-list-row").first().getByRole("link").click();
  await expect(page).toHaveURL(/[?]task=/);
  await expect(names).toHaveText(["乙项目", "丙项目", "浏览器测试项目"]);
});

test("项目顺序写入失败时在本页跨页面保留并提示，触屏长按可调整", async ({ browser, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const cwd = join(await realpath(dirname(databasePath)), "乙项目");
  await mkdir(cwd);
  const created = await request.post(`${origin}/api/project-management/projects`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { name: "乙项目", cwd },
  });
  expect(created.status()).toBe(201);
  for (const id of [projectId, (await created.json()).projectId]) {
    const task = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": randomUUID() }, data: { projectId: id, toolId, instruction: "任务" },
    });
    expect(task.status()).toBe(201);
  }
  const context = await browser.newContext({ hasTouch: true, viewport: { width: 1280, height: 800 } });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("windrose.sidebar-project-order.")) throw new DOMException("Simulated quota", "QuotaExceededError");
        return setItem.call(this, key, value);
      };
    });
    await page.goto(origin);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const names = sidebar.locator(".group-heading-name");
    await expect(names).toHaveText(["浏览器测试项目", "乙项目"]);
    const box = (await names.last().boundingBox())!;
    const cdp = await context.newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 5, y: box.y + 5 }] });
    const up = page.getByRole("menuitem", { name: "上移项目" });
    await expect(up).toBeVisible();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await up.tap();
    await expect(names).toHaveText(["乙项目", "浏览器测试项目"]);
    await expect(page.locator(".toast-title", { hasText: "项目顺序暂存在此页面，刷新后可能丢失。" })).toBeVisible();
    await sidebar.locator(".task-list-row").first().getByRole("link").click();
    await expect(page).toHaveURL(/[?]task=/);
    await expect(names).toHaveText(["乙项目", "浏览器测试项目"]);

    // 另一标签页能正常写入，它保存的不同顺序不能冲掉本页暂存的顺序。
    await page.evaluate(() => {
      const orders: string[] = [];
      Object.assign(window, { receivedOrders: orders });
      window.addEventListener("storage", event => {
        if (event.key?.startsWith("windrose.sidebar-project-order.")) orders.push(event.newValue!);
      });
    });
    const other = await context.newPage();
    await other.goto(origin);
    const otherSidebar = other.getByRole("complementary", { name: "任务侧栏" });
    const otherNames = otherSidebar.locator(".group-heading-name");
    await expect(otherNames).toHaveText(["浏览器测试项目", "乙项目"]);
    for (const [action, order] of [["下移项目", ["乙项目", "浏览器测试项目"]], ["上移项目", ["浏览器测试项目", "乙项目"]]] as const) {
      await otherSidebar.locator(".group-heading", { hasText: "浏览器测试项目" }).click({ button: "right" });
      await other.getByRole("menuitem", { name: action }).click();
      await expect(otherNames).toHaveText([...order]);
    }
    await expect.poll(() => page.evaluate(() => (window as unknown as { receivedOrders: string[] }).receivedOrders.length)).toBe(2);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(names).toHaveText(["乙项目", "浏览器测试项目"]);
  } finally {
    await context.close();
  }
});

test("新任务页的最近交付按交付时间排序，老任务完成新一轮后排在最前", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const oldest = await createDeliveredTask(origin, request, "最早创建的任务");
  for (let index = 1; index <= 5; index++) await createDeliveredTask(origin, request, `较新的任务 ${index}`);
  await addRound(origin, request, oldest, { instruction: "最早任务的新一轮" });
  await page.goto(`${origin}/?new`);
  const items = page.getByRole("region", { name: "最近交付" }).getByRole("listitem");
  await expect(items).toHaveCount(4);
  await expect(items.first()).toContainText("最早创建的任务");
});

test("新任务页打开期间，老任务完成新一轮后会出现在最近交付", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const oldest = await createDeliveredTask(origin, request, "先创建的老任务");
  for (let index = 1; index <= 5; index++) await createDeliveredTask(origin, request, `较新的任务 ${index}`);
  await page.clock.install();
  await page.goto(`${origin}/?new`);
  const items = page.getByRole("region", { name: "最近交付" }).getByRole("listitem");
  await expect(items.first()).toContainText("较新的任务 5");
  await addRound(origin, request, oldest, { instruction: "老任务的新一轮" });
  // The new round may start and finish between two bootstrap reads, so the periodic check catches it.
  await page.clock.runFor(31_000);
  await expect(items.first()).toContainText("先创建的老任务");
});

test("折叠队列使用最新计数，暂时失联时保留，访问失效后清除", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  const started = Date.now();
  const snapshotAt = (offset: number) => new Date(started + offset).toISOString();
  let overviewStatus = 200;
  let overviewChecks = 0;
  let overviewOffset = 1;
  let bootstrapOffset = 0;
  let bootstrapReads = 0;
  const releaseBootstrap = Promise.withResolvers<void>();
  let holdBootstrap = false;
  await page.route(origin + "/api/bootstrap", async route => {
    bootstrapReads++;
    if (holdBootstrap) await releaseBootstrap.promise;
    const response = await route.fetch();
    const json = await response.json();
    json.queue.snapshotAt = snapshotAt(bootstrapOffset);
    await route.fulfill({ response, json });
  });
  await page.route(origin + "/api/overview", async route => {
    if (overviewStatus !== 200) {
      await route.fulfill({ status: overviewStatus, json: { error: "测试总览连接状态" } });
      return;
    }
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, snapshotAt: snapshotAt(overviewOffset), needsCheckCount: overviewChecks } });
  });
  const advanceOverview = async () => {
    const response = page.waitForResponse(result => result.url() === origin + "/api/overview" && result.status() === overviewStatus);
    await page.clock.runFor(13_000);
    await response;
  };
  try {
    await page.goto(origin);
    const switcher = page.locator("#task-sidebar .sidebar-workstation-switch");
    const badge = switcher.locator(".sidebar-workstation-checks");
    const queue = page.locator("#task-sidebar details.workstation-queue");
    const summary = queue.locator("summary");
    await expect(switcher).toBeVisible();
    await expect(page.getByRole("button", { name: "本机工作台 在线" })).toBeVisible();
    await switcher.click();
    await expect(summary).toBeVisible();
    await expect(badge).toHaveCount(0);
    const initialReads = bootstrapReads;

    overviewChecks = 2;
    await advanceOverview();
    await expect(switcher).toHaveAccessibleName(/2 条待核对/);
    await expect(badge).toHaveText("2 待核对");
    await expect(summary).toContainText("2 条待核对");

    overviewStatus = 503;
    await advanceOverview();
    await expect(switcher).toHaveAccessibleName(/2 条待核对.*上次同步/);
    await expect(badge).toHaveText("2 待核对");
    await expect(summary).toContainText("上次同步");
    expect(bootstrapReads).toBe(initialReads);

    overviewStatus = 200;
    await advanceOverview();
    await expect(switcher).not.toHaveAccessibleName(/上次同步/);
    await summary.click();
    await expect(queue.getByText("队列明细待同步。")).toBeVisible();
    await expect(queue.getByText("工作机空闲")).toHaveCount(0);
    await summary.click();

    bootstrapOffset = 2;
    const refreshed = page.waitForResponse(response => response.url() === origin + "/api/bootstrap");
    await summary.click();
    await refreshed;
    await expect(badge).toHaveCount(0);
    await summary.click();
    await expect(summary).not.toContainText("待核对");
    await expect(badge).toHaveCount(0);

    overviewStatus = 503;
    await advanceOverview();
    await expect(switcher).toHaveAccessibleName(/上次同步/);
    holdBootstrap = true;
    await summary.click();
    await expect(queue).toHaveAttribute("open", "");
    await expect(switcher).toHaveAccessibleName(/上次同步/);
    releaseBootstrap.resolve();
    await expect(switcher).not.toHaveAccessibleName(/上次同步/);
    await summary.click();

    overviewStatus = 200;
    overviewOffset = 3;
    await advanceOverview();
    await expect(badge).toHaveText("2 待核对");
    overviewStatus = 403;
    await advanceOverview();
    await expect(switcher).toHaveAccessibleName(/访问受限/);
    await expect(queue).toHaveCount(0);
    await expect(badge).toHaveCount(0);
  } finally {
    releaseBootstrap.resolve();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("手机上项目名很长时，最近交付仍显示任务标题", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "需要看得见的任务标题");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route(url => url.pathname === "/api/overview" && url.searchParams.get("section") === "delivered", async route => {
    const response = await route.fetch();
    const json = await response.json();
    for (const item of json.sections.delivered.items) item.projectName = "一个名字非常非常长的项目".repeat(6);
    await route.fulfill({ response, json });
  });
  try {
    await page.goto(`${origin}/?new`);
    const row = page.getByRole("region", { name: "最近交付" }).getByRole("listitem").first();
    await expect(row).toContainText("需要看得见的任务标题");
    const widths = await row.evaluate(item => ({
      row: item.getBoundingClientRect().width,
      title: item.querySelector(".new-task-recent-title")!.getBoundingClientRect().width,
      project: item.querySelector("small")!.getBoundingClientRect().width,
    }));
    expect(widths.title).toBeGreaterThanOrEqual(widths.row * 0.4);
    expect(widths.project).toBeLessThanOrEqual(widths.row * 0.41);
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("队列只在侧栏和工作机面板可见时跟随轮询", async ({ page, workstation }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  let reads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/bootstrap") reads++; });
  await page.goto(workstation.origin);
  await openWorkstationPanel(page);
  const queue = page.locator("#task-sidebar details.workstation-queue");
  const isOpen = () => queue.evaluate(element => (element as HTMLDetailsElement).open);
  // Let any read already in flight land before counting.
  const settle = () => page.waitForTimeout(300);
  const quiet = async () => {
    await settle();
    const before = reads;
    await page.clock.runFor(30_000);
    await settle();
    expect(reads).toBe(before);
  };
  // Following starts with an immediate read, then repeats on the idle 12s interval.
  const follows = async (before: number) => {
    await expect.poll(() => reads).toBeGreaterThan(before);
    await settle();
    const after = reads;
    await page.clock.runFor(13_000);
    await expect.poll(() => reads).toBeGreaterThan(after);
  };

  let before = reads;
  await queue.locator("summary").click();
  await follows(before);
  // Folding the workstation panel folds the queue and stops following it.
  await page.locator("#task-sidebar summary.sidebar-workstation-switch").click();
  await expect.poll(isOpen).toBe(false);
  await quiet();

  // Collapsing the whole sidebar stops it too, and expanding resumes.
  await openWorkstationPanel(page);
  before = reads;
  await queue.locator("summary").click();
  await follows(before);
  await page.getByRole("button", { name: "收起侧栏" }).click();
  await quiet();
  before = reads;
  await page.locator(".overview-mobile-nav .sidebar-toggle").click();
  await follows(before);
});

test("工作机面板收起后，进行中的远端绑定暂停轮询，展开时立即补读", async ({ page, workstation }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  let reads = 0;
  await page.route(workstation.origin + "/api/remote-pairing", route => {
    reads++;
    return route.fulfill({ json: { state: "starting", canAbandon: true } });
  });
  await page.goto(workstation.origin);
  await openWorkstationPanel(page);
  await page.getByText("远端工作机", { exact: true }).click();
  await expect.poll(() => reads).toBeGreaterThan(0);
  let before = reads;
  await page.clock.runFor(6_000);
  await expect.poll(() => reads).toBeGreaterThan(before);

  await page.locator("#task-sidebar summary.sidebar-workstation-switch").click();
  await page.waitForTimeout(300);
  before = reads;
  await page.clock.runFor(15_000);
  await page.waitForTimeout(300);
  expect(reads).toBe(before);
  await openWorkstationPanel(page);
  await expect.poll(() => reads).toBe(before + 1);
});

test("收起侧栏后，待核对队列第 2 页暂停请求，展开时立即补读", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  const check = { assignmentId: "check-1", taskId: "task-check", projectId: "project", toolId: "tool",
    instruction: "第一批待核对", state: "needs_check" };
  // A fresh snapshot time on every bootstrap read wakes the queue page, as a real refresh does.
  await page.route(origin + "/api/bootstrap", async route => {
    const response = await route.fetch();
    const json = await response.json();
    json.queue = { ...json.queue, needsCheckCount: 2, needsCheck: { items: [check], nextCursor: 1 }, snapshotAt: new Date().toISOString() };
    await route.fulfill({ response, json });
  });
  let reads = 0;
  await page.route(url => url.pathname === "/api/queue/needs-check", route => {
    reads++;
    return route.fulfill({ json: { items: [{ ...check, assignmentId: "check-2", instruction: "第二批待核对" }], nextCursor: null } });
  });
  try {
    await page.goto(`${origin}/?new`);
    await openWorkstationPanel(page);
    const queue = page.locator("#task-sidebar details.workstation-queue");
    await queue.locator("summary").click();
    await queue.getByRole("button", { name: "下一批待核对派发" }).click();
    await expect(queue.getByText("第二批待核对")).toBeVisible();

    await page.getByRole("button", { name: "收起侧栏" }).click();
    await page.waitForTimeout(300);
    const before = reads;
    await page.clock.runFor(60_000);
    await page.waitForTimeout(300);
    expect(reads).toBe(before);
    await page.locator('.sidebar-toggle[aria-controls="task-sidebar"]').filter({ visible: true }).first().click();
    await expect.poll(() => reads).toBe(before + 1);
  } finally {
    // A bootstrap read still being forwarded must not outlive the server.
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("远端绑定从空闲状态收起再展开时补读一次", async ({ page, workstation }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  let reads = 0;
  let state = "idle";
  await page.route(workstation.origin + "/api/remote-pairing", route => {
    reads++;
    return route.fulfill({ json: state === "idle" ? { state } : { state, canAbandon: true } });
  });
  await page.goto(workstation.origin);
  await openWorkstationPanel(page);
  await page.getByText("远端工作机", { exact: true }).click();
  await expect(page.getByRole("button", { name: "绑定远端" })).toBeVisible();
  await page.locator("#task-sidebar summary.sidebar-workstation-switch").click();
  // Another page starts pairing while this panel is folded.
  state = "starting";
  const before = reads;
  await openWorkstationPanel(page);
  await expect.poll(() => reads).toBe(before + 1);
  await expect(page.getByRole("button", { name: "绑定远端" })).toBeHidden();
});

test("手机选机页的任务抽屉可用 Escape 关闭并归还焦点", async ({ page, workstation }) => {
  const { origin } = workstation;
  const instances = [{ id: "machine-1", name: "测试工作机 1" }, { id: "machine-2", name: "测试工作机 2" }];
  await page.setViewportSize({ width: 390, height: 800 });
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
    await route.fulfill({ response, body });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/, "");
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  try {
    await page.goto(origin);
    await page.getByRole("region", { name: "工作机任务总览" }).getByRole("button", { name: "新任务", exact: true }).click();
    await expect(page.getByRole("group", { name: "工作机", exact: true })).toBeVisible();
    const toggle = page.locator(".target-picker-page").getByRole("button", { name: "任务列表" });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
  } finally {
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  }
});

const memoryTest = test.extend({ workstationMode: "memory" });
memoryTest("900px 收起侧栏后，交付核对面板铺满内容区", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "核对面板宽度");
  await page.addInitScript(() => localStorage.setItem("windrose.sidebar-collapsed", "1"));
  await page.setViewportSize({ width: 900, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(".assignment");
  await expect(assignment.getByRole("button", { name: "交付核对", exact: true })).toHaveCount(0);
  const more = assignment.getByRole("button", { name: "更多", exact: true });
  await more.click();
  await page.getByRole("menuitem", { name: "交付核对", exact: true }).click();
  const audit = page.getByRole("complementary", { name: "交付核对" });
  await expect(audit).toBeVisible();
  await expect(audit.getByRole("tab", { name: "交付核对" })).toBeFocused();
  expect((await audit.boundingBox())!.width).toBeGreaterThanOrEqual(899);
  await audit.getByRole("button", { name: "关闭右侧栏", exact: true }).click();
  await expect(more).toBeFocused();
});

const touchOverviewTest = test.extend({ hasTouch: true });
touchOverviewTest("手机触屏总览的任务行保持 64px 最小高度", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "短标题");
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(origin);
  const row = page.getByRole("region", { name: "工作机任务总览" }).locator(".overview-task-link").filter({ hasText: "短标题" });
  await expect(row).toBeVisible();
  // A refresh may replace the initial row between the visibility and layout reads.
  await expect.poll(async () => (await row.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(64);
});

test("本地存储写入失败时，主题切换在本页仍然生效", async ({ page, workstation }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "windrose.theme") throw new DOMException("QuotaExceededError", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.goto(workstation.origin);
  const toggle = page.getByRole("button", { name: /^外观：跟随系统/ });
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByRole("button", { name: /^外观：浅色/ })).toBeVisible();
});

test("本地存储写入失败时，其他标签页改无关存储项不会撤销本页主题", async ({ page, workstation }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "windrose.theme") throw new DOMException("QuotaExceededError", "QuotaExceededError");
      return setItem.call(this, key, value);
    };
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(workstation.origin);
  await page.getByRole("button", { name: /^外观：跟随系统/ }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  // Another tab writes an unrelated key.
  await page.evaluate(() => window.dispatchEvent(new StorageEvent("storage", { key: "windrose.sidebar-width", newValue: "300" })));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.getByRole("button", { name: /^外观：浅色/ })).toBeVisible();
});

// Text contrast of an element as painted: its background (often translucent) is laid over
// the nearest ancestor backgrounds on a canvas, which also reads any CSS colour space as sRGB.
function paintedContrast(locator: Locator) {
  return locator.evaluate(element => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const opaque = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3] === 255;
    };
    const layers: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      const background = getComputedStyle(node).backgroundColor;
      layers.unshift(background);
      if (opaque(background)) break;
    }
    const luminance = (colors: string[]) => {
      context.clearRect(0, 0, 1, 1);
      for (const color of colors) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [light, dark] = [luminance([...layers, getComputedStyle(element).color]), luminance(layers)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  });
}

test("深色主题下新任务按钮悬停时白字对比度不低于 4.5:1", async ({ page, workstation }) => {
  await page.addInitScript(() => localStorage.setItem("windrose.theme", "dark"));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(workstation.origin);
  const button = page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true });
  await button.hover();
  expect(await paintedContrast(button)).toBeGreaterThanOrEqual(4.5);
});

for (const theme of ["light", "dark"]) {
  test(`${theme === "light" ? "浅色" : "深色"}主题下悬停当前页的新任务入口，文字对比度不低于 4.5:1`, async ({ page, workstation }) => {
    await page.addInitScript(mode => localStorage.setItem("windrose.theme", mode), theme);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${workstation.origin}/?new`);
    const entry = page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true });
    await expect(entry).toHaveAttribute("aria-current", "page");
    await entry.hover();
    expect(await paintedContrast(entry)).toBeGreaterThanOrEqual(4.5);
  });
}

for (const theme of ["light", "dark"]) {
  test(`${theme === "light" ? "浅色" : "深色"}主题下侧栏新任务按钮的快捷键对比度不低于 4.5:1`, async ({ page, workstation }) => {
    await page.addInitScript(mode => localStorage.setItem("windrose.theme", mode), theme);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(workstation.origin);
    const entry = page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true });
    const hint = entry.locator("kbd");
    await expect(hint).toBeVisible();
    expect(await paintedContrast(hint), "普通态").toBeGreaterThanOrEqual(4.5);
    await entry.hover();
    expect(await paintedContrast(hint), "悬停态").toBeGreaterThanOrEqual(4.5);
  });
}

test("远端绑定从空闲状态补读失败后，面板可见时 30 秒后重试", async ({ page, workstation }) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 800 });
  let reads = 0;
  let mode: "idle" | "error" | "starting" = "idle";
  await page.route(workstation.origin + "/api/remote-pairing", route => {
    reads++;
    if (mode === "error") return route.fulfill({ status: 503, json: { error: "暂时不可用" } });
    return route.fulfill({ json: mode === "idle" ? { state: "idle" } : { state: mode, canAbandon: true } });
  });
  await page.goto(workstation.origin);
  await openWorkstationPanel(page);
  await page.getByText("远端工作机", { exact: true }).click();
  await expect(page.getByRole("button", { name: "绑定远端" })).toBeVisible();
  await page.locator("#task-sidebar summary.sidebar-workstation-switch").click();
  mode = "error";
  const before = reads;
  await openWorkstationPanel(page);
  await expect.poll(() => reads).toBe(before + 1);
  mode = "starting";
  await page.clock.runFor(31_000);
  await expect.poll(() => reads).toBe(before + 2);
  await expect(page.getByRole("button", { name: "绑定远端" })).toBeHidden();
});

test("从任务返回总览时保留搜索结果和原有焦点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "一条可以找到的任务");
  let searches = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/task-history/search" && request.postDataJSON()?.query === "可以找到") searches++;
  });

  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const commandMenu = page.getByRole("dialog", { name: "命令菜单" });
  const search = page.getByRole("search", { name: "跨机搜索" })
    .getByRole("searchbox", { name: "搜索任务、指令或结果" });
  await expect(sidebar.getByRole("button", { name: "搜索与命令" })).toHaveAttribute("aria-keyshortcuts", "Meta+K Control+K");
  await page.keyboard.press("Control+k");
  await expect(commandMenu.getByRole("option", { name: "跨机搜索", selected: true })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(search).toBeFocused();
  await search.fill("可以找到");
  await search.press("Enter");
  const results = page.locator('.workspace-overview [aria-label="搜索结果"]');
  const hit = results.getByRole("link", { name: /一条可以找到的任务/ });
  await hit.click();
  await expect(page.getByRole("heading", { name: "一条可以找到的任务" })).toBeVisible();
  await expect(results).toHaveCount(0);
  await page.keyboard.press("Meta+k");
  await expect(commandMenu.getByRole("option", { name: "本机历史", selected: true })).toBeVisible();
  await page.keyboard.press("Enter");
  const history = page.getByRole("dialog", { name: "本机历史" });
  await expect(history.getByRole("searchbox", { name: "历史关键词" })).toBeFocused();
  await page.keyboard.press("Control+k");
  await expect(commandMenu).toBeHidden();
  await expect(history).toBeVisible();
  await history.getByRole("button", { name: "关闭历史" }).click();
  await page.goBack();
  await expect(search).toHaveValue("可以找到");
  await expect(hit).toBeFocused();
  expect(searches).toBe(1);
});

test("命令菜单支持键盘导航、快捷键帮助和新任务，保留原任务草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "快捷键测试任务");
  await page.goto(`${origin}/?task=${taskId}`);
  const instruction = input(page);
  await instruction.fill("原任务的未发送草稿");
  await instruction.focus();
  const commandMenu = page.getByRole("dialog", { name: "命令菜单" });
  const commandSearch = commandMenu.getByRole("combobox", { name: "搜索命令" });
  const shortcuts = page.getByRole("dialog", { name: "键盘快捷键" });

  await instruction.dispatchEvent("keydown", { key: "k", ctrlKey: true, isComposing: true });
  await expect(commandMenu).toBeHidden();
  await page.keyboard.press("Meta+k");
  await expect(commandSearch).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(commandMenu.getByRole("option", { name: "新任务", selected: true })).toBeVisible();
  await commandSearch.fill("按键");
  await expect(commandMenu.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(shortcuts).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(instruction).toBeFocused();
  await expect(input(page)).toHaveText("原任务的未发送草稿");

  await page.keyboard.press("Control+/");
  await expect(shortcuts.getByText("打开命令菜单", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Alt+n");
  await expect(page).toHaveURL(`${origin}/?new`);
  await expect(page.getByRole("combobox", { name: "项目", exact: true })).toHaveValue(projectId);
  await expect(input(page)).toBeFocused();
  await input(page).press("Alt+Enter");
  await expect(input(page).locator("br")).toHaveCount(2);
  await expect.poll(() => workstation.executions).toBe(1);
  await page.goBack();
  await expect(input(page)).toHaveText("原任务的未发送草稿");
});

test("矮窗口的快捷键帮助支持翻页及键盘和系统关闭请求", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 390, height: 260 });
  await page.goto(origin);
  await page.keyboard.press("Control+/");
  const help = page.getByRole("dialog", { name: "键盘快捷键" });
  const list = help.locator("dl");
  await expect(list).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await help.evaluate((dialog: HTMLDialogElement) => dialog.requestClose());
  await expect(help).toBeHidden();
  await page.keyboard.press("Control+/");
  await expect(help).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();
});

test("总览移动端收起筛选，收起后搜索只使用已应用条件", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 390, height: 844 });
  await createDeliveredTask(origin, request, "用于筛选的已交付任务");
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

test("跨机项目筛选只搜索项目所在机器并接受空关键词", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "可筛选的历史任务");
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

test("历史检索失败后，工作机重连时自动补检", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "重连后找到的历史任务";
  await createDeliveredTask(origin, request, title);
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

test("总览只重试选中的工作机并清除失去访问后的旧记录", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "用于检查失联快照的任务";
  await createDeliveredTask(origin, request, title);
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

test("切换页面时侧栏筛选持续生效且导航位置稳定", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "ALPHA 侧栏筛选任务");
  await createDeliveredTask(origin, request, "另一条侧栏任务");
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
