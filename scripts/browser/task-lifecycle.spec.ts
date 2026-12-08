import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

test("总览主区从桌面菜单归档，并可在总览删除", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "验证总览任务操作菜单";
  const taskId = await createDeliveredTask(origin, request, title);
  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const card = overview.locator(".overview-task").filter({ hasText: title });
  await card.hover();
  await card.getByRole("button", { name: "任务操作" }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  await expect(card).toHaveCount(0);

  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await sidebar.getByRole("button", { name: "已归档任务", exact: true }).click();
  const archives = page.getByRole("dialog", { name: "已归档任务" });
  const row = archives.getByRole("listitem").filter({ hasText: title });
  page.once("dialog", dialog => dialog.dismiss());
  await row.getByRole("button", { name: "删除" }).click();
  await expect(row).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await row.getByRole("button", { name: "删除" }).click();
  await expect(row).toHaveCount(0);
  expect((await request.get(`${origin}/api/tasks/${taskId}`)).status()).toBe(404);
});

test("从侧栏归档后，总览重新搜索原关键词", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "需要刷新搜索结果的任务";
  await createDeliveredTask(origin, request, title);
  await page.goto(origin);
  const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果" });
  await search.fill(title);
  await search.press("Enter");
  const results = page.getByRole("region", { name: "搜索结果" });
  const hit = results.getByRole("link", { name: new RegExp(title) });
  await expect(hit).toBeVisible();

  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  await row.hover();
  await row.getByRole("button", { name: "任务操作" }).click();
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/task-history/search") &&
    response.request().postDataJSON()?.query === title);
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  expect((await refreshed).ok()).toBe(true);
  await expect(hit).toHaveCount(0);
  await expect(search).toHaveValue(title);
});

test("归档回执丢失后，重试不会覆盖另一窗口随后完成的恢复", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "归档回执丢失后的任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const path = `/api/workstations/${workstationUuid}/api/tasks/${taskId}/lifecycle`;
  const keys: string[] = [];
  await page.route(origin + path, async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length !== 1) return route.continue();
    expect((await route.fetch()).ok()).toBe(true);
    await route.abort();
  });
  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const card = overview.locator(".overview-task").filter({ hasText: title });
  await card.hover();
  await card.getByRole("button", { name: "任务操作" }).click();
  await page.getByRole("menuitem", { name: "归档", exact: true }).click();
  const retry = page.getByRole("button", { name: "重试原操作" });
  await expect(retry).toBeVisible();

  const receiptPath = `/api/workstations/${workstationUuid}/api/commands/${keys[0]}`;
  const headers = { "X-Windrose-Expected-Workstation": workstationUuid };
  expect((await request.get(origin + receiptPath, { headers })).ok()).toBe(true);
  await page.evaluate(key => localStorage.removeItem(`windrose.pending.${key}`), keys[0]);
  expect((await request.post(origin + path, {
    headers: { ...headers, "Idempotency-Key": randomUUID() }, data: { action: "unarchive" },
  })).ok()).toBe(true);

  const response = page.waitForResponse(response => new URL(response.url()).pathname === receiptPath);
  await retry.click();
  expect((await response).ok()).toBe(true);
  await expect(retry).toHaveCount(0);
  expect(keys).toHaveLength(1);
  const task = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  expect(task.lifecycle).toBe("active");
});

test("手机总览左滑归档，并从远程工作机恢复和删除", async ({ browser, request, workstation }) => {
  const { origin } = workstation;
  const title = "验证远程任务归档与删除";
  const taskId = await createDeliveredTask(origin, request, title);
  const path = `/api/tasks/${taskId}`;
  const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
  const lifecyclePath = `/w/alpha/api/workstations/${bootstrap.workstationUuid}${path}/lifecycle`;
  const writes: { path: string; target: string | undefined; action: string }[] = [];
  const archiveIds: (string | undefined)[] = [];
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  try {
    await page.route(url => url.pathname === "/" || url.pathname === "/w/alpha/", async route => {
      const response = await route.fetch({ url: origin });
      const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
      await route.fulfill({ response, body });
    });
    await page.route("**/api/instances", route => route.fulfill({ json: {
      instances: [{ id: "alpha", name: "远程工作机 A" }],
    } }));
    await page.route("**/w/alpha/api/**", async route => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.pathname.endsWith("/lifecycle")) {
        writes.push({ path: target.pathname, target: request.headers()["x-windrose-instance"], action: request.postDataJSON().action });
      }
      if (target.pathname.endsWith("/api/task-history/search") && request.postDataJSON()?.lifecycle === "archived") {
        archiveIds.push(request.headers()["x-windrose-expected-workstation"]);
      }
      target.pathname = target.pathname.replace(/^\/w\/alpha/, "");
      await route.fulfill({ response: await route.fetch({ url: target.href }) });
    });

    await page.goto(origin);
    await page.getByRole("button", { name: "工作台菜单" }).click();
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const row = sidebar.locator(".task-list-row").filter({ hasText: title });
    const link = row.getByRole("link", { name: new RegExp(title) });
    await link.click({ trial: true });
    const box = (await link.boundingBox())!;
    const touch = await context.newCDPSession(page);
    const x = Math.round(box.x + box.width * 0.75);
    const y = Math.round(box.y + box.height / 2);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (const distance of [16, 32, 48, 64]) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - distance, y }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(row).toHaveAttribute("data-archive-open", "true");
    await row.getByRole("button", { name: "归档", exact: true }).click();
    await expect(row).toHaveCount(0);
    await expect.poll(async () => (await (await request.get(origin + path)).json()).lifecycle).toBe("archived");

    await sidebar.getByRole("button", { name: "已归档任务", exact: true }).click();
    const archives = page.getByRole("dialog", { name: "已归档任务" });
    const archivedRow = archives.getByRole("listitem").filter({ hasText: title });
    await expect(archivedRow).toBeVisible();
    expect(archiveIds[0]).toBe(bootstrap.workstationUuid);
    await archivedRow.getByRole("button", { name: "恢复" }).click();
    await expect(archivedRow).toHaveCount(0);
    await archives.getByRole("button", { name: "关闭归档列表" }).click();
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/w\/alpha\/\?task=/);

    await page.setViewportSize({ width: 1200, height: 844 });
    const workstationRow = sidebar.locator(".task-list-row").filter({ hasText: title });
    await workstationRow.hover();
    await workstationRow.getByRole("button", { name: "任务操作" }).click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    await expect(workstationRow).toHaveCount(0);
    await sidebar.getByRole("button", { name: "已归档任务", exact: true }).click();
    page.once("dialog", dialog => dialog.accept());
    await archivedRow.getByRole("button", { name: "删除" }).click();
    await expect(archivedRow).toHaveCount(0);
    expect((await request.get(origin + path)).status()).toBe(404);
    expect(writes).toEqual(["archive", "unarchive", "archive", "delete"].map(action => ({
      path: lifecyclePath, target: "alpha", action,
    })));
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await context.close();
  }
});

test("总览搜索与切换已归档工作机共用同一历史读取队列", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "两个入口共用的归档任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const lifecycle = `/api/workstations/${workstationUuid}/api/tasks/${taskId}/lifecycle`;
  expect((await request.post(origin + lifecycle, {
    headers: { "Idempotency-Key": randomUUID() }, data: { action: "archive" },
  })).ok()).toBe(true);

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holding = false;
  const archivedAt: string[] = [];
  const overlaps: string[] = [];
  await page.route(origin + "/", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
    await route.fulfill({ response, body });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: {
    instances: [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }],
  } }));
  await page.route(/\/w\/(?:alpha|beta)\/api\//, async route => {
    const target = new URL(route.request().url());
    const [, , machine] = target.pathname.split("/");
    target.pathname = target.pathname.replace(/^\/w\/[^/]+/, "");
    if (target.pathname === "/api/task-history/search") {
      const archived = route.request().postDataJSON()?.lifecycle === "archived";
      if (archived) archivedAt.push(machine);
      if (holding) {
        overlaps.push(machine);
        return route.fulfill({ status: 429, json: { error: "正在处理另一条历史检索" } });
      }
      if (machine === "alpha" && !archived) {
        holding = true;
        started.resolve();
        await release.promise;
        holding = false;
      }
    }
    await route.fulfill({ response: await route.fetch({ url: target.href }) });
  });

  try {
    await page.goto(origin);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const openArchives = sidebar.getByRole("button", { name: "已归档任务" });
    const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果" });
    await expect(openArchives).toBeVisible();
    await search.fill(title);
    await search.press("Enter");
    await started.promise;
    await openArchives.click();
    const archives = page.getByRole("dialog", { name: "已归档任务" });
    await archives.getByRole("combobox", { name: "工作机", exact: true }).selectOption({ label: "工作机 B" });
    await expect(archives.getByText("正在读取已归档任务…")).toBeVisible();
    release.resolve();
    await expect(archives.getByRole("link", { name: title })).toBeVisible();
    expect(archivedAt).toEqual(["beta"]);
    expect(overlaps).toEqual([]);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("总览归档成功及冲突仅刷新目标工作机", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "只刷新归档目标的任务";
  await createDeliveredTask(origin, request, title);
  const reads = { alpha: 0, beta: 0 };
  const betaUuid = randomUUID();
  let rejection = true;
  await page.route(origin + "/", async route => {
    const response = await route.fetch();
    const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
    await route.fulfill({ response, body });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: {
    instances: [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }],
  } }));
  await page.route(/\/w\/(?:alpha|beta)\/api\//, async route => {
    const target = new URL(route.request().url());
    const [, , machine] = target.pathname.split("/") as [string, string, "alpha" | "beta"];
    target.pathname = target.pathname.replace(/^\/w\/[^/]+/, "");
    if (target.pathname === "/api/overview") reads[machine] += 1;
    if (target.pathname.endsWith("/lifecycle") && rejection) {
      rejection = false;
      return route.fulfill({ status: 409, json: { errorCode: "TASK_BUSY", error: "任务有待处理项" } });
    }
    const response = await route.fetch({ url: target.href });
    if (machine === "beta" && target.pathname === "/api/overview") {
      await route.fulfill({ response, json: { ...await response.json(), workstationUuid: betaUuid } });
      return;
    }
    await route.fulfill({ response });
  });

  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const cardFor = (machine: string) => overview.locator(".overview-task").filter({
    has: page.locator(`a[href^="/w/${machine}/?task="]`),
  });
  const alpha = cardFor("alpha");
  await expect(alpha).toBeVisible();
  await expect(cardFor("beta")).toBeVisible();
  const originalBetaReads = reads.beta;

  for (const expectedAlphaReads of [reads.alpha + 1, reads.alpha + 2]) {
    await alpha.hover();
    await alpha.getByRole("button", { name: "任务操作" }).click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    await expect.poll(() => reads.alpha).toBe(expectedAlphaReads);
    expect(reads.beta).toBe(originalBetaReads);
  }
  await expect(alpha).toHaveCount(0);
  await expect(cardFor("beta")).toBeVisible();
});

for (const destination of ["总览", "工作机详情"]) {
  test(`同库入口归档后刷新搜索，删除后刷新${destination}的归档列表`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const title = "同库入口共用的任务";
    const taskId = await createDeliveredTask(origin, request, title);
    const searches: string[] = [];
    const overviewReads: string[] = [];
    const deleting = Promise.withResolvers<void>();
    const releaseDelete = Promise.withResolvers<void>();
    await page.route(origin + "/", async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ');
      await route.fulfill({ response, body });
    });
    await page.route("**/api/instances", route => route.fulfill({ json: {
      instances: [{ id: "alpha", name: "入口 A" }, { id: "beta", name: "入口 B" }],
    } }));
    await page.route(/\/w\/(?:alpha|beta)\/api\//, async route => {
      const target = new URL(route.request().url());
      const [, , machine] = target.pathname.split("/");
      target.pathname = target.pathname.replace(/^\/w\/[^/]+/, "");
      if (target.pathname === "/api/tool-options") {
        return route.fulfill({ json: { model: null, reasoning: null } });
      }
      if (target.pathname === "/api/overview") overviewReads.push(machine);
      if (target.pathname === "/api/task-history/search") searches.push(machine);
      if (machine === "alpha" && target.pathname.endsWith("/lifecycle") &&
          route.request().postDataJSON()?.action === "delete") {
        deleting.resolve();
        await releaseDelete.promise;
      }
      await route.fulfill({ response: await route.fetch({ url: target.href }) });
    });

    await page.goto(origin);
    const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果" });
    await search.fill(title);
    await search.press("Enter");
    const results = page.getByRole("region", { name: "搜索结果" });
    const hits = results.getByRole("link", { name: new RegExp(title) });
    await expect(hits).toHaveCount(2);
    overviewReads.length = 0;
    searches.length = 0;

    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const row = sidebar.locator(".task-list-row").filter({
      has: page.locator(`a[href^="/w/alpha/?task=${taskId}"]`),
    });
    await row.getByRole("button", { name: "任务操作" }).click();
    await page.getByRole("menuitem", { name: "归档", exact: true }).click();
    await expect(hits).toHaveCount(0);
    await expect.poll(() => [...searches].sort()).toEqual(["alpha", "beta"]);
    await expect.poll(() => [...overviewReads].sort()).toEqual(["alpha", "beta"]);
    await expect(search).toHaveValue(title);

    const openArchives = sidebar.getByRole("button", { name: "已归档任务" });
    const archives = page.getByRole("dialog", { name: "已归档任务" });
    const archivedRow = archives.getByRole("listitem").filter({ hasText: title });
    try {
      await openArchives.click();
      await expect(archives.getByRole("combobox", { name: "工作机" })).toHaveValue("windrose.instance.alpha.");
      page.once("dialog", dialog => dialog.accept());
      await archivedRow.getByRole("button", { name: "删除" }).click();
      await deleting.promise;
      await archives.getByRole("button", { name: "关闭归档列表" }).click();
      await page.getByRole("button", { name: "入口 B 在线" }).click();
      if (destination === "工作机详情") {
        await page.getByRole("region", { name: "工作机任务总览" }).getByRole("button", { name: "新任务" }).click();
        await expect(page).toHaveURL(/\/w\/beta\/\?new/);
      }
      const openedUrl = page.url();
      await openArchives.click();
      const picker = archives.getByRole("combobox", { name: "工作机" });
      if (destination === "总览") await expect(picker).toHaveValue("windrose.instance.beta.");
      else await expect(picker).toHaveCount(0);
      await expect(archivedRow).toBeVisible();
      releaseDelete.resolve();
      await expect.poll(async () => (await request.get(`${origin}/api/tasks/${taskId}`)).status()).toBe(404);
      await expect(archives.getByText("暂无已归档任务。")).toBeVisible();
      await expect(page).toHaveURL(openedUrl);
    } finally {
      releaseDelete.resolve();
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
    }
  });
}
