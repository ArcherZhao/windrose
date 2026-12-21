import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { addRound, createDeliveredTask } from "./helpers.ts";

test.use({ timezoneId: "UTC" });

async function wakeOverview(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}

test("总览刷新时同任务 ID 跨机隔离，归档菜单响应权限及工作机身份变化", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "总览跨机任务目标";
  const taskId = await createDeliveredTask(origin, request, objective);
  const siblingTaskId = await createDeliveredTask(origin, request, "另一条定时刷新的任务");
  let betaUuid = randomUUID();
  let betaArchive = true;
  let betaLifecycle = true;
  let betaTitle: string | undefined = "工作机 B 的显示标题";
  let revision = 1;
  let taskRevisionDelta = 1;
  let siblingTitle = "另一条定时刷新的任务";
  const lifecycleRequests: { path: string; uuid: string | undefined; input: unknown }[] = [];

  await page.route(origin + "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: {
    instances: [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }],
  } }));
  await page.route(/\/w\/(?:alpha|beta)\/api\//, async route => {
    const original = new URL(route.request().url());
    const target = new URL(original);
    const beta = original.pathname.startsWith("/w/beta/");
    target.pathname = target.pathname.replace(/^\/w\/[^/]+/, "");
    if (target.pathname.endsWith("/lifecycle") && route.request().method() === "POST") {
      lifecycleRequests.push({
        path: original.pathname,
        uuid: route.request().headers()["x-windrose-expected-workstation"],
        input: route.request().postDataJSON(),
      });
      return route.fulfill({ status: 409, json: { errorCode: "TASK_BUSY", error: "任务有待处理项" } });
    }
    const response = await route.fetch({ url: target.href });
    if (beta && target.pathname === "/api/overview") {
      const json = await response.json();
      json.workstationUuid = betaUuid;
      json.capabilities.taskLifecycle = betaLifecycle;
      json.snapshotRevision = String(revision);
      const item = json.sections.delivered.items.find(row => row.taskId === taskId);
      item.canArchive = betaArchive;
      item.taskRevision += taskRevisionDelta;
      const sibling = json.sections.delivered.items.find(row => row.taskId === siblingTaskId);
      sibling.title = siblingTitle;
      sibling.taskRevision += revision;
      if (betaTitle === undefined) delete item.title;
      else item.title = betaTitle;
      return route.fulfill({ response, json });
    }
    await route.fulfill({ response });
  });

  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const cardFor = (machine: string) => overview.locator(".overview-task").filter({
    has: page.locator(`a[href^="/w/${machine}/?task=${taskId}"]`),
  });
  const alpha = cardFor("alpha");
  const beta = cardFor("beta");
  const sidebarRow = (machine: string, id: string) => page.locator(".overview-side-tasks .task-list-row").filter({
    has: page.locator(`a[href^="/w/${machine}/?task=${id}"]`),
  });
  const betaSide = sidebarRow("beta", taskId);
  const sideArchive = betaSide.locator('.task-list-row-actions button[aria-label^="归档"]');
  const menuTrigger = beta.getByRole("button", { name: "任务操作" });
  const archive = page.getByRole("menuitem", { name: "归档", exact: true });

  await expect(alpha.locator(".overview-task-title")).toHaveText(objective);
  await expect(beta.locator(".overview-task-title")).toHaveText(betaTitle);
  await expect(sidebarRow("alpha", taskId).locator(".task-link-title")).toHaveText(objective);
  await expect(betaSide.locator(".task-link-title")).toHaveText(betaTitle);
  await expect(sideArchive).toBeEnabled();
  await beta.hover();
  await menuTrigger.click();
  await expect(archive).toBeEnabled();
  await archive.focus();

  // A fresh snapshot changes another row only. Keep the original menu and focus.
  siblingTitle = "另一条任务已刷新";
  revision++;
  await wakeOverview(page);
  await expect(overview.locator(".overview-task").filter({
    has: page.locator(`a[href^="/w/beta/?task=${siblingTaskId}"]`),
  }).locator(".overview-task-title")).toHaveText(siblingTitle);
  await expect(sidebarRow("beta", siblingTaskId).locator(".task-link-title")).toHaveText(siblingTitle);
  await expect(betaSide.locator(".task-link-title")).toHaveText(betaTitle);
  await expect(archive).toBeEnabled();
  await expect(archive).toBeFocused();

  // Preserve the same row key and task ID. Change permission while its menu is open.
  betaArchive = false;
  revision++;
  taskRevisionDelta++;
  await wakeOverview(page);
  await expect(page.getByRole("menuitem", { name: "归档（有待处理项）", exact: true })).toBeDisabled();
  await expect(sideArchive).toBeDisabled();
  expect(lifecycleRequests).toEqual([]);

  betaArchive = true;
  revision++;
  taskRevisionDelta++;
  await wakeOverview(page);
  await expect(archive).toBeEnabled();
  await expect(sideArchive).toBeEnabled();
  await page.keyboard.press("Escape");
  await expect(menuTrigger).toBeFocused();

  // Replace the target identity and temporarily remove the lifecycle capability.
  betaUuid = randomUUID();
  betaLifecycle = false;
  revision++;
  await wakeOverview(page);
  await expect(menuTrigger).toHaveCount(0);
  await expect(betaSide).toHaveCount(1);
  await expect(sideArchive).toHaveCount(0);
  await expect(alpha.getByRole("button", { name: "任务操作" })).toHaveCount(1);

  betaLifecycle = true;
  betaTitle = undefined;
  revision++;
  taskRevisionDelta++;
  await wakeOverview(page);
  await expect(beta.locator(".overview-task-title")).toHaveText(objective);
  await expect(betaSide.locator(".task-link-title")).toHaveText(objective);
  await expect(sideArchive).toBeEnabled();
  await beta.hover();
  await menuTrigger.click();
  await expect(archive).toBeEnabled();
  const confirmation = page.waitForEvent("dialog").then(async dialog => {
    const message = dialog.message();
    await dialog.accept();
    return message;
  });
  // The mocked 409 triggers a follow-up overview request. Drain it before
  // the workstation fixture shuts down its HTTP listener.
  const refreshed = page.waitForResponse(response =>
    lifecycleRequests.length === 1 && response.url() === origin + "/w/beta/api/overview");
  await archive.click();
  expect(await confirmation).toContain(`任务「${objective}」`);
  await expect.poll(() => lifecycleRequests).toEqual([{
    path: `/w/beta/api/workstations/${betaUuid}/api/tasks/${taskId}/lifecycle`,
    uuid: betaUuid,
    input: { action: "archive" },
  }]);
  expect((await refreshed).ok()).toBe(true);
  await page.unrouteAll({ behavior: "wait" });
});

test("总览同一任务跨年恢复可见时更新日期标签，无需等待新快照", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "跨年保持更新时间不变的任务";
  const taskId = await createDeliveredTask(origin, request, objective);
  const updatedAt = "2026-12-31T23:45:00.000Z";
  const initialTime = new Date("2026-12-31T23:59:00.000Z");
  await page.clock.setFixedTime(initialTime);

  let holdRefresh = false;
  const release = Promise.withResolvers<void>();
  await page.route(origin + "/api/overview", async route => {
    const response = await route.fetch();
    const json = await response.json();
    const item = json.sections.delivered.items.find(row => row.taskId === taskId);
    item.updatedAt = updatedAt;
    if (holdRefresh) await release.promise;
    await route.fulfill({ response, json });
  });
  try {
    await page.goto(origin);
    const time = page.getByRole("region", { name: "工作机任务总览" })
      .locator(".overview-task").filter({ hasText: objective }).locator("time");
    const expected = await page.evaluate(value => {
      const date = new Date(value);
      const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
      const day = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric" }).format(date);
      return { clock, previousYear: `${day} ${clock}` };
    }, updatedAt);
    await expect(time).toHaveText(expected.clock);
    await expect(time).toHaveAttribute("datetime", updatedAt);
    const title = await time.getAttribute("title");

    // Simulate returning from a background tab while the overview read is pending.
    holdRefresh = true;
    await page.clock.setFixedTime(new Date("2027-01-01T00:01:00.000Z"));
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(time).toHaveText(expected.previousYear);
    await expect(time).toHaveAttribute("datetime", updatedAt);
    await expect(time).toHaveAttribute("title", title!);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

for (const state of ["failed", "succeeded"] as const) {
  test(`其他标签页查看${state === "failed" ? "失败" : "交付"}任务后总览同步已读，新一轮仍提醒`, async ({ page, context, request, workstation }) => {
    const { origin } = workstation;
    const objective = "跨标签页查看任务";
    const taskId = await createDeliveredTask(origin, request, objective);
    const other = await context.newPage();
    const sidebar = (tab: Page) => tab.getByRole("complementary", { name: "任务侧栏" });
    const taskLink = (tab: Page) => sidebar(tab).getByRole("link", { name: new RegExp(`^${objective}`) });
    const indicator = (tab: Page) => taskLink(tab).locator(".task-status-dot");

    try {
      await page.goto(origin);
      await other.goto(origin);
      for (const tab of [page, other]) {
        await expect(taskLink(tab)).toBeVisible();
        await expect(indicator(tab)).toHaveCount(0);
      }

      const assignmentId = await addRound(origin, request, taskId, {
        instruction: state === "failed" ? "固定材料复审失败" : "快速交付的新一轮",
      }, state);
      for (const tab of [page, other]) {
        await wakeOverview(tab);
        await expect(indicator(tab)).toHaveClass(`task-status-dot ${state}`);
      }

      await other.getByRole("region", { name: "工作机任务总览" })
        .locator(".overview-task-link").filter({ hasText: objective }).click();
      await expect(other).toHaveURL(new RegExp(`\\?task=${taskId}`));
      await expect.poll(() => page.evaluate(assignmentId => Object.entries(localStorage).some(
        ([key, value]) => key.endsWith("task-status.dismissed." + assignmentId) && value === "1",
      ), assignmentId)).toBe(true);
      await expect(indicator(page)).toHaveCount(0);
      await expect(indicator(other)).toHaveCount(0);

      await sidebar(other).getByRole("link", { name: "总览", exact: true }).click();
      await addRound(origin, request, taskId, { instruction: "下一轮新的交付" });
      for (const tab of [page, other]) {
        await wakeOverview(tab);
        await expect(indicator(tab)).toHaveClass("task-status-dot succeeded");
      }
    } finally {
      await other.close();
    }
  });
}

test("侧栏筛选跨总览与任务页保留，匹配列表和置顶操作跟随当前筛选", async ({ page, request, workstation }) => {
  const first = "Alpha 的任务";
  const second = "Beta 的任务";
  const taskId = await createDeliveredTask(workstation.origin, request, first);
  await createDeliveredTask(workstation.origin, request, second);
  await page.goto(workstation.origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const filter = sidebar.getByPlaceholder("筛选最近任务");
  const row = (name: string) => sidebar.locator(".task-list-row").filter({ hasText: name });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  await expect(row(second)).toBeVisible();
  await filter.fill(" ALPHA ");
  await expect(row(second)).toHaveCount(0);
  await row(first).hover();
  await row(first).getByRole("button", { name: "置顶", exact: true }).click();
  await expect(pinned).toContainText(first);
  await row(first).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`\\?task=${taskId}`));
  await expect(filter).toHaveValue(" ALPHA ");
  await expect(pinned).toContainText(first);
  await expect(row(second)).toHaveCount(0);
  await filter.fill("beta");
  await expect(row(second)).toBeVisible();
  await expect(row(first)).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("region", { name: "工作机任务总览" })).toBeVisible();
  await expect(filter).toHaveValue("beta");
  await expect(row(first)).toHaveCount(0);
  await filter.clear();
  await expect(pinned).toContainText(first);
  await row(first).hover();
  await row(first).getByRole("button", { name: "取消置顶", exact: true }).click();
  await expect(pinned).toHaveCount(0);
  await expect(row(first)).toHaveCount(1);
});

test("同一任务的置顶摘要比总览更新时，侧栏使用新的状态和归档权限", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "置顶先看到新一轮";
  const taskId = await createDeliveredTask(origin, request, title);
  const siblingId = await createDeliveredTask(origin, request, "同一次轮询的另一行");
  const oldOverview = await (await request.get(origin + "/api/overview")).json();
  await page.route("**/api/overview", route => route.fulfill({ json: oldOverview }));
  await page.goto(origin);
  const sidebar = page.locator(".overview-side-tasks");
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const archive = row.locator('.task-list-row-actions button[aria-label^="归档"]');
  await expect(archive).toBeEnabled();
  await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
  await row.hover();
  await row.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(row.locator(".task-status-dot")).toHaveClass("task-status-dot running");
  await expect(archive).toBeDisabled();
  // Wait for the stale overview to actually reach both lists before checking the winner.
  oldOverview.snapshotRevision += "-next";
  oldOverview.sections.delivered.items.find(item => item.taskId === siblingId).title = "已接收迟到的总览";
  await wakeOverview(page);
  await expect(sidebar.getByText("已接收迟到的总览", { exact: true })).toBeVisible();
  await expect(page.locator(".overview-task").filter({ hasText: title }).locator(".overview-task-state")).toHaveAttribute("data-state", "succeeded");
  await expect(row.locator(".task-status-dot")).toHaveClass("task-status-dot running");
  await expect(archive).toBeDisabled();
});
