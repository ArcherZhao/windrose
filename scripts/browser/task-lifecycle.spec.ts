import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { test, projectId, toolId } from "./fixtures.ts";
import { addRound, createDeliveredTask, mockTaskEvents } from "./helpers.ts";

const legacyPinsKey = "windrose.sidebar-task-pins";
const pinStoragePrefix = "windrose.sidebar-task-pin.v2.";
const deletedPinPrefix = "windrose.sidebar-task-deleted.v1.";

function seedSidebarPins(page: Page, taskIds: string[]) {
  return page.addInitScript(({ prefix, taskIds }) => {
    // Init scripts run on every navigation. Seed once so a removed pin stays removed.
    if (sessionStorage.getItem("seeded-pins")) return;
    sessionStorage.setItem("seeded-pins", "1");
    taskIds.forEach((id, index) => localStorage.setItem(`${prefix}windrose.task-pin.${id}`, String(taskIds.length - index)));
  }, { prefix: pinStoragePrefix, taskIds });
}

function wakeSidebarReads(page: Page) {
  return page.evaluate(() => window.dispatchEvent(new Event("online")));
}

// Simulates a main list that does not carry the task, so only its pinned summary can show it.
async function omitFromMainList(page: Page, path: "/api/overview" | "/api/bootstrap", taskId: string) {
  await page.route("**" + path, async route => {
    const response = await route.fetch();
    const json = await response.json();
    const without = items => items.filter(item => item.taskId !== taskId);
    if (json.tasks) json.tasks = without(json.tasks);
    for (const section of Object.values<{ items: unknown[] }>(json.sections ?? {})) section.items = without(section.items);
    await route.fulfill({ response, json }).catch(() => {});
  });
}

function sidebarResponse(page: Page, path: string) {
  return page.waitForResponse(response => new URL(response.url()).pathname === path);
}

async function respondToArchivePrompt(page: Page, trigger: Locator | (() => Promise<void>), accept = true) {
  const prompt = page.waitForEvent("dialog").then(async dialog => {
    const result = { type: dialog.type(), message: dialog.message() };
    if (accept) await dialog.accept();
    else await dialog.dismiss();
    return result;
  });
  const [{ type, message }] = await Promise.all([prompt, typeof trigger === "function" ? trigger() : trigger.click()]);
  expect(type).toBe("confirm");
  expect(message).toMatch(/^确认归档任务？/);
  return message;
}

async function swipeTaskLeft(page: Page, link: Locator) {
  await link.click({ trial: true });
  const box = (await link.boundingBox())!;
  const touch = await page.context().newCDPSession(page);
  const x = Math.round(box.x + box.width * 0.75);
  const y = Math.round(box.y + box.height / 2);
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  for (const distance of [16, 32, 48, 64]) {
    await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - distance, y }] });
  }
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

async function changeTaskInOtherEntry(request: APIRequestContext, origin: string, workstationUuid: string, taskId: string,
  action: "archive" | "unarchive" | "delete") {
  const response = await request.post(`${origin}/api/workstations/${workstationUuid}/api/tasks/${taskId}/lifecycle`, {
    headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
    data: { action },
  });
  expect(response.ok()).toBe(true);
  return response.json();
}

test("总览主区从桌面菜单归档，并可在总览删除", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "验证总览任务操作菜单";
  const taskId = await createDeliveredTask(origin, request, title);
  await page.goto(origin);
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  const card = overview.locator(".overview-task").filter({ hasText: title });
  await card.hover();
  await card.getByRole("button", { name: "任务操作" }).click();
  await respondToArchivePrompt(page, page.getByRole("menuitem", { name: "归档", exact: true }));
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

test("工作机和总览显示归档项目，确认删除保留原文件，回执丢失可核对", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const cwd = join(dirname(workstation.databasePath), "archive-project");
  await mkdir(cwd);
  const originalFile = join(cwd, "keep.txt");
  await writeFile(originalFile, "项目文件");
  const collection = `${origin}/api/project-management/projects`;
  let emptyProjectId = "";
  for (let index = 0; index < 20; index++) {
    const filler = join(dirname(workstation.databasePath), `archived-project-${index}`);
    await mkdir(filler);
    const created = await request.post(collection, { headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { cwd: filler } });
    expect(created.status()).toBe(201);
    const { projectId } = await created.json();
    if (index === 0) emptyProjectId = projectId;
    expect((await request.post(`${collection}/${projectId}`, {
      headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived: true },
    })).ok()).toBe(true);
  }
  const create = await request.post(collection, { headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { cwd, name: "待删除项目" } });
  expect(create.status()).toBe(201);
  const { projectId } = await create.json();
  const task = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "项目删除后应保留的任务" } });
  expect(task.status()).toBe(201);
  const { taskId } = await task.json();
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).assignments[0].state)
    .toBe("succeeded");
  const path = `${collection}/${projectId}`;
  const archive = await request.post(path, { headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived: true } });
  expect(archive.ok()).toBe(true);

  let reads = 0;
  const writes: unknown[] = [];
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  await page.route(`${origin}/api/project-management`, route => {
    reads++;
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    return route.continue();
  });
  await page.route(path, async route => {
    writes.push(route.request().postDataJSON());
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    const response = await route.fetch({ maxRedirects: 0 });
    if (writes.length === 1) {
      expect(response.status()).toBe(409);
      return route.fulfill({ response });
    }
    expect(response.ok()).toBe(true);
    await route.abort();
  });

  await page.goto(`${origin}/?new`);
  const openArchives = page.getByRole("button", { name: "已归档任务", exact: true });
  const tasks = page.getByRole("dialog", { name: "已归档任务" });
  const projects = page.getByRole("dialog", { name: "已归档项目" });
  await openArchives.click();
  await expect(tasks.getByText("暂无已归档任务。")).toBeVisible();
  expect(reads).toBe(0);
  await tasks.getByRole("button", { name: "项目", exact: true }).click();
  const row = projects.getByRole("listitem").filter({ hasText: "待删除项目" });
  await expect(row).toBeVisible();
  await projects.getByRole("button", { name: "关闭归档列表" }).click();

  await page.goto(origin);
  await openArchives.click();
  await tasks.getByRole("button", { name: "项目", exact: true }).click();
  const remove = row.getByRole("button", { name: "删除", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await remove.click();
  expect(writes).toEqual([]);
  await expect(row).toBeVisible();
  expect((await request.post(path, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived: false },
  })).ok()).toBe(true);
  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  const failure = projects.getByRole("alert");
  await expect(failure).toBeInViewport();
  await expect(failure.locator("..")).toBeFocused();
  expect((await request.post(path, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived: true },
  })).ok()).toBe(true);

  page.once("dialog", dialog => dialog.accept());
  await remove.click();
  const pending = projects.getByRole("region", { name: "待核对的项目操作" });
  const verify = pending.getByRole("button", { name: "核对回执" });
  await expect(verify).toBeInViewport();
  await expect(failure.locator("..")).toBeFocused();
  await verify.click();
  await expect(row).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  expect(writes).toEqual([{ delete: true }, { delete: true }]);
  expect(await readFile(originalFile, "utf8")).toBe("项目文件");
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(page.getByRole("status").filter({ hasText: "项目已删除。" })).toBeVisible();
  await expect(page.getByRole("complementary", { name: "任务侧栏" }).getByRole("heading", { name: /^待删除项目 · / })).toBeVisible();

  await page.goto(`${origin}/?new&history`);
  const historyFilter = page.getByRole("dialog", { name: "本机历史", exact: true }).getByRole("combobox", { name: "项目", exact: true });
  await historyFilter.selectOption(emptyProjectId);
  expect((await request.post(`${collection}/${emptyProjectId}`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { delete: true },
  })).ok()).toBe(true);
  await wakeSidebarReads(page);
  const previouslySelected = historyFilter.locator(`option[value="${emptyProjectId}"]`);
  await expect(previouslySelected).toHaveText("archived-project-0（已删除）");
  await expect(historyFilter).toHaveValue(emptyProjectId);
  await historyFilter.selectOption("");
  await expect(previouslySelected).toHaveCount(0);

  const recreated = await request.post(collection, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { cwd, name: "待删除项目" },
  });
  expect(recreated.status()).toBe(201);
  const { projectId: newProjectId } = await recreated.json();
  for (const url of [`${origin}/?new&history`, origin]) {
    await page.goto(url);
    if (url === origin) {
      const filters = page.getByRole("button", { name: "筛选", exact: true });
      if (await filters.getAttribute("aria-expanded") === "false") await filters.click();
      await page.getByRole("combobox", { name: "项目和工具所在工作机" }).selectOption({ label: "本机工作台" });
    }
    const context = url === origin ? page.getByRole("region", { name: "工作机任务总览" })
      : page.getByRole("dialog", { name: "本机历史", exact: true });
    const filter = context.getByRole("combobox", { name: "项目", exact: true });
    await expect(filter.locator(`option[value="${projectId}"]`)).toHaveText("待删除项目（已删除）");
    await expect(filter.locator(`option[value="${newProjectId}"]`)).toHaveText("待删除项目");
    await expect(filter.locator(`option[value="${emptyProjectId}"]`)).toHaveCount(0);
  }
});

test("总览归档项目按工作机隔离，兼容无管理权限和旧版服务", async ({ page, workstation }) => {
  const { origin } = workstation;
  const machineUuids = { alpha: randomUUID(), beta: randomUUID(), denied: randomUUID() };
  const requested: string[] = [];
  await page.route(`${origin}/`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances: [
    { id: "alpha", name: "新版工作机" }, { id: "beta", name: "旧版工作机" }, { id: "denied", name: "无管理权限" },
  ] } }));
  await page.route(/\/w\/(?:alpha|beta|denied)\/api\//, async route => {
    const url = new URL(route.request().url());
    const [, , machine] = url.pathname.split("/") as [string, string, keyof typeof machineUuids];
    const path = url.pathname.replace(`/w/${machine}`, "");
    const workstationUuid = machineUuids[machine];
    if (path === "/api/project-management") {
      requested.push(machine);
      expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
      return route.fulfill({ json: {
        projects: [{ id: "same-id", name: machine === "alpha" ? "新版归档项目" : "旧版归档项目",
          cwd: "/project", archived: true, source: "managed" }],
        ...(machine === "alpha" ? { projectDeletionSupported: true } : {}),
      } });
    }
    if (path === "/api/task-history/search") return route.fulfill({ json: { items: [] } });
    const response = await route.fetch({ url: origin + path + url.search });
    if (path !== "/api/overview") return route.fulfill({ response });
    return route.fulfill({ response, json: { ...await response.json(), workstationUuid, projectManagement: machine !== "denied" } });
  });

  await page.goto(origin);
  await page.getByRole("button", { name: "已归档任务", exact: true }).click();
  const archive = page.getByRole("dialog", { name: /已归档(任务|项目)/ });
  const picker = archive.getByRole("combobox", { name: "工作机" });
  const projectTab = archive.getByRole("button", { name: "项目", exact: true });
  await picker.selectOption({ label: "新版工作机" });
  await projectTab.click();
  await expect(archive.getByText("新版归档项目")).toBeVisible();
  await expect(archive.getByRole("button", { name: "删除", exact: true })).toBeVisible();
  await picker.selectOption({ label: "旧版工作机" });
  await expect(archive.getByText("新版归档项目")).toHaveCount(0);
  await projectTab.click();
  await expect(archive.getByText("旧版归档项目")).toBeVisible();
  await expect(archive.getByRole("button", { name: "恢复", exact: true })).toBeVisible();
  await expect(archive.getByRole("button", { name: "删除", exact: true })).toHaveCount(0);
  await picker.selectOption({ label: "无管理权限" });
  await expect(archive.getByText("旧版归档项目")).toHaveCount(0);
  await expect(projectTab).toHaveCount(0);
  expect(requested).toEqual(["alpha", "beta"]);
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
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/api/task-history/search") &&
    response.request().postDataJSON()?.query === title);
  await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }));
  expect((await refreshed).ok()).toBe(true);
  await expect(hit).toHaveCount(0);
  await expect(search).toHaveValue(title);
});

test("侧栏归档取消时不提交，确认后只提交一次", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "需要确认后才归档的任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const taskPath = `/api/tasks/${taskId}`;
  const archives: unknown[] = [];
  page.on("request", outgoing => {
    if (outgoing.method() === "POST" && new URL(outgoing.url()).pathname.endsWith(taskPath + "/lifecycle")) {
      archives.push(outgoing.postDataJSON());
    }
  });
  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const archive = row.getByRole("button", { name: "归档", exact: true });
  await row.hover();
  const message = await respondToArchivePrompt(page, archive, false);
  expect(message).toContain(title);
  await expect(row).toBeVisible();
  expect(archives).toEqual([]);
  expect((await (await request.get(origin + taskPath)).json()).lifecycle).toBe("active");

  await row.hover();
  await respondToArchivePrompt(page, archive);
  await expect(row).toHaveCount(0);
  expect(archives).toEqual([{ action: "archive" }]);
  expect((await (await request.get(origin + taskPath)).json()).lifecycle).toBe("archived");
});

test("桌面侧栏悬停显示置顶和归档图标，置顶跨页面和刷新保留", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "可置顶的旧任务";
  await createDeliveredTask(origin, request, title);
  await createDeliveredTask(origin, request, "较新的任务");
  await page.goto(origin);

  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const actions = row.locator(".task-list-row-actions");
  const link = row.getByRole("link");
  const menu = row.getByRole("button", { name: "任务操作" });
  const pin = row.getByRole("button", { name: "置顶", exact: true });
  const archive = row.getByRole("button", { name: "归档", exact: true });

  await expect(actions).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  await expect(menu).toHaveCSS("opacity", "0");
  expect((await pin.boundingBox())!.x).toBeLessThan((await archive.boundingBox())!.x);
  await expect(actions).toHaveText("");
  await page.mouse.move(0, 0);
  await expect(actions).toHaveCSS("opacity", "0");

  await row.hover();
  await pin.click();
  await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  await expect(sidebar.locator(".task-list-row").first()).toContainText(title);
  await expect(row).toHaveCount(1);
  await link.click();
  await expect(page).toHaveURL(/\?task=/);
  await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  await page.reload();
  await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();

  await page.mouse.move(0, 0);
  await link.focus();
  await page.keyboard.press("Tab");
  const unpin = row.getByRole("button", { name: "取消置顶", exact: true });
  await expect(unpin).toBeFocused();
  await expect(actions).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(pinned).toHaveCount(0);
  await expect(link).toBeVisible();
  await expect(pin).toBeFocused();
});

test("较旧的置顶任务在总览和任务页仍可打开，归档后可恢复并可永久清理", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "较旧的置顶任务";
  const taskId = await createDeliveredTask(origin, request, title);
  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  const link = pinned.getByRole("link", { name: new RegExp(title) });
  await row.hover();
  await row.getByRole("button", { name: "置顶", exact: true }).click();
  await expect(link).toBeVisible();

  for (let i = 1; i <= 30; i++) await createDeliveredTask(origin, request, `新任务 ${i}`);
  const overview = await (await request.get(origin + "/api/overview")).json();
  expect(overview.sections.delivered.items).toHaveLength(30);
  expect(overview.sections.delivered.items).not.toContainEqual(expect.objectContaining({ taskId }));
  await page.reload();
  await expect(link).toBeVisible();
  await expect(row).toHaveCount(1);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`[?]task=${taskId}`));
  await expect(link).toBeVisible();

  for (let i = 31; i <= 50; i++) await createDeliveredTask(origin, request, `新任务 ${i}`);
  const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
  expect(bootstrap.tasks).toHaveLength(51);
  await page.reload();
  await expect(link).toBeVisible();
  await expect(row).toHaveCount(1);
  await row.hover();
  await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }), false);
  expect((await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).lifecycle).toBe("active");
  await row.hover();
  await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }));
  await expect(link).toHaveCount(0);
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).lifecycle).toBe("archived");

  const archiveButton = sidebar.getByRole("button", { name: "已归档任务", exact: true });
  const archives = page.getByRole("dialog", { name: "已归档任务" });
  const archived = archives.getByRole("listitem").filter({ hasText: title });
  await archiveButton.click();
  await archived.getByRole("button", { name: "恢复" }).click();
  await expect(archived).toHaveCount(0);
  await archives.getByRole("button", { name: "关闭归档列表" }).click();
  await expect(link).toBeVisible();

  const staleLoaded = Promise.withResolvers<void>();
  const releaseStale = Promise.withResolvers<void>();
  await page.route("**/api/tasks/sidebar?*", async route => {
    const response = await route.fetch();
    expect((await response.json()).tasks).toContainEqual(expect.objectContaining({ taskId }));
    staleLoaded.resolve();
    await releaseStale.promise;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await staleLoaded.promise;
    await row.hover();
    await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }));
    await expect(link).toHaveCount(0);
    await archiveButton.click();
    page.once("dialog", dialog => dialog.accept());
    await archived.getByRole("button", { name: "删除" }).click();
    await expect(archived).toHaveCount(0);
    const pinKey = `${pinStoragePrefix}windrose.task-pin.${taskId}`;
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), pinKey)).toBeNull();
    expect((await request.get(`${origin}/api/tasks/${taskId}`)).status()).toBe(404);
  } finally {
    releaseStale.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
  await expect(pinned).toHaveCount(0);
  await page.reload();
  await expect(sidebar.getByText("新任务 50", { exact: true })).toBeVisible();
  await expect(pinned).toHaveCount(0);
});

test("置顶设置写入失败时保持当前页面的所有置顶并提示", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const first = "先置顶的任务";
  const second = "后置顶的任务";
  await createDeliveredTask(origin, request, first);
  await createDeliveredTask(origin, request, second);
  await page.goto(origin);
  await page.evaluate(prefix => {
    const setItem = Storage.prototype.setItem;
    let blocked = true;
    window.addEventListener("allow-test-pin-writes", () => { blocked = false; }, { once: true });
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(prefix) && blocked) {
        throw new DOMException("Simulated quota", "QuotaExceededError");
      }
      return setItem.call(this, key, value);
    };
  }, pinStoragePrefix);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  const row = (title: string) => sidebar.locator(".task-list-row").filter({ hasText: title });
  for (const title of [first, second]) {
    await row(title).hover();
    await row(title).getByRole("button", { name: "置顶", exact: true }).click();
  }
  await expect(pinned.getByRole("link")).toHaveText([new RegExp(second), new RegExp(first)]);
  await expect(page.getByRole("dialog", { name: "置顶设置暂存在此页面，刷新后可能丢失。" })).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new Event("allow-test-pin-writes")));
  await row(second).hover();
  await row(second).getByRole("button", { name: "取消置顶", exact: true }).click();
  await expect(pinned.getByRole("link")).toHaveText(new RegExp(first));
  await page.reload();
  await expect(pinned.getByRole("link")).toHaveText(new RegExp(first));
});

test("两个同源标签页同时置顶时分别持久化，跨页清除实时反映", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const titles = ["第一个标签页置顶", "第二个标签页置顶"];
  const ids = [];
  for (const title of titles) ids.push(await createDeliveredTask(origin, request, title));
  const second = await page.context().newPage();
  try {
    const tabs = [page, second];
    await Promise.all(tabs.map(tab => tab.goto(origin)));
    await Promise.all(tabs.map((tab, i) => tab.locator(".sidebar .task-list-row").filter({ hasText: titles[i] })
      .getByRole("button", { name: "置顶", exact: true }).evaluate(button => (button as HTMLButtonElement).click())));
    for (const tab of tabs) {
      const pinned = tab.getByRole("region", { name: "置顶任务" });
      await expect(pinned.getByRole("link")).toHaveCount(2);
      for (const title of titles) await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();
    }
    const keys = ids.map(id => `${pinStoragePrefix}windrose.task-pin.${id}`);
    expect(await page.evaluate(keys => keys.every(key => localStorage.getItem(key) !== null), keys)).toBe(true);
    await second.evaluate(() => localStorage.clear());
    await expect(page.getByRole("region", { name: "置顶任务" })).toHaveCount(0);
  } finally {
    await second.close();
  }
});

test("旧格式置顶一次性转换并保持原顺序，取消后刷新不会复活", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const [first, second, removed, recent] = await Promise.all(["旧格式第一条", "旧格式第二条", "早已取消的置顶", "较新的置顶"]
    .map(title => createDeliveredTask(origin, request, title)));
  const pinKey = (id: string) => `${pinStoragePrefix}windrose.task-pin.${id}`;
  await page.addInitScript(({ key, ids, removedKey, recentKey }) => {
    if (sessionStorage.getItem("seeded-pins")) return;
    sessionStorage.setItem("seeded-pins", "1");
    localStorage.setItem(key, JSON.stringify(ids.map(id => `windrose.task-pin.${id}`)));
    localStorage.setItem(removedKey, "-");
    localStorage.setItem(recentKey, String(Date.now()));
  }, { key: legacyPinsKey, ids: [first, removed, second], removedKey: pinKey(removed), recentKey: pinKey(recent) });
  await page.goto(origin);
  const pinned = page.getByRole("region", { name: "置顶任务" });
  await expect(pinned.getByRole("link")).toHaveText([/较新的置顶/, /旧格式第一条/, /旧格式第二条/]);
  expect(await page.evaluate(keys => keys.map(key => localStorage.getItem(key)), [legacyPinsKey, pinKey(removed)])).toEqual([null, null]);
  const row = pinned.locator(".task-list-row").filter({ hasText: "旧格式第一条" });
  await row.hover();
  await row.getByRole("button", { name: "取消置顶", exact: true }).click();
  await page.reload();
  await expect(pinned.getByRole("link")).toHaveText([/较新的置顶/, /旧格式第二条/]);
});

test("键盘从任务操作菜单置顶和取消置顶后焦点留在同一任务", async ({ browser, request, workstation }) => {
  const { origin } = workstation;
  const title = "键盘菜单置顶任务";
  await createDeliveredTask(origin, request, title);
  const context = await browser.newContext({ viewport: { width: 1200, height: 844 }, hasTouch: true, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await page.goto(origin);
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const row = sidebar.locator(".task-list-row").filter({ hasText: title });
    const menu = row.getByRole("button", { name: "任务操作" });
    const pinned = sidebar.getByRole("region", { name: "置顶任务" });
    await row.getByRole("link").focus();
    await page.keyboard.press("Tab");
    await expect(menu).toBeFocused();
    for (const action of ["置顶", "取消置顶"]) {
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menuitem", { name: "打开", exact: true })).toBeFocused();
      for (let index = 0; index < 3; index++) await page.keyboard.press("ArrowDown");
      await expect(page.getByRole("menuitem", { name: action, exact: true })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(pinned).toHaveCount(action === "置顶" ? 1 : 0);
      await expect(menu).toBeFocused();
    }
  } finally {
    await context.close();
  }
});

for (const [surface, path, basePath] of [
  ["总览", "/", "/api/overview"],
  ["工作台", "/?new", "/api/bootstrap"],
]) {
  test(`${surface}在置顶摘要挂起和被拒绝期间继续刷新普通任务`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const title = "能正常读取的近期任务";
    const newer = "摘要挂起期间创建的任务";
    await createDeliveredTask(origin, request, title);
    await seedSidebarPins(page, [randomUUID()]);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let lookups = 0;
    await page.route("**/api/tasks/sidebar?*", async route => {
      lookups++;
      started.resolve();
      await release.promise;
      await route.fulfill({ status: 403, json: { error: "仅置顶摘要不允许读取" } });
    });
    try {
      await page.goto(origin + path);
      await started.promise;
      const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
      await expect(sidebar.getByText(title, { exact: true })).toBeVisible();
      await createDeliveredTask(origin, request, newer);
      const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === basePath);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      expect((await refreshed).ok()).toBe(true);
      await expect(sidebar.getByText(newer, { exact: true })).toBeVisible();
      expect(lookups).toBe(1);
      const rejected = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar");
      release.resolve();
      expect((await rejected).status()).toBe(403);
      await expect(sidebar.getByText(title, { exact: true })).toBeVisible();
      if (surface === "总览") {
        await expect(page.getByRole("button", { name: "本机工作台 在线" })).toBeVisible();
      } else {
        await expect(sidebar.getByText("工作机已连接", { exact: true })).toBeVisible();
      }
    } finally {
      release.resolve();
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });
}

test("置顶摘要的 429 冷却不会暂停工作台主轮询", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "摘要被限流前的任务");
  await seedSidebarPins(page, [randomUUID()]);
  await page.route("**/api/tasks/sidebar?*", route => route.fulfill({
    status: 429, headers: { "Retry-After": "120" }, json: { error: "置顶摘要被限流" },
  }));
  const limited = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar");
  await page.goto(origin + "/?new");
  expect((await limited).status()).toBe(429);
  const later = "摘要被限流后创建的任务";
  await createDeliveredTask(origin, request, later);
  const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/bootstrap", { timeout: 5000 });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await refreshed).ok()).toBe(true);
  await expect(page.getByRole("complementary", { name: "任务侧栏" }).getByText(later, { exact: true })).toBeVisible();
});

test("旧版空摘要和身份不匹配的摘要均保留本地置顶记录", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = randomUUID();
  const title = "可读取的工作台近期任务";
  await createDeliveredTask(origin, request, title);
  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  await seedSidebarPins(page, [taskId]);
  let result: { workstationUuid: string; tasks: []; deletedTaskIds?: string[] } = { workstationUuid, tasks: [] };
  await page.route("**/api/tasks/sidebar?*", route => route.fulfill({ json: result }));
  const summary = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar");
  const initial = summary();
  await page.goto(origin + "/?new");
  expect((await initial).ok()).toBe(true);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await expect(sidebar.getByText(title, { exact: true })).toBeVisible();

  result = { workstationUuid: randomUUID(), tasks: [], deletedTaskIds: [taskId] };
  const mismatched = summary();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await mismatched).ok()).toBe(true);
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const key = `${pinStoragePrefix}windrose.task-pin.${taskId}`;
  expect(await page.evaluate(storageKey => localStorage.getItem(storageKey), key)).toBe("1");
  await expect(sidebar.getByText(title, { exact: true })).toBeVisible();
});

test("摘要暂时 503 保留已验证的出窗置顶，恢复后识别其他入口删除", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "摘要故障期间仍可见的旧任务";
  const taskId = await createDeliveredTask(origin, request, title);
  await omitFromMainList(page, "/api/overview", taskId);
  await seedSidebarPins(page, [taskId]);
  await page.goto(origin);
  const pinned = page.getByRole("region", { name: "置顶任务" });
  const row = pinned.locator(".task-list-row").filter({ hasText: title });
  const archivedButton = row.getByRole("button", { name: "归档", exact: true });
  await expect(row).toBeVisible();
  await row.hover();
  await expect(archivedButton).toBeEnabled();
  await page.route("**/api/tasks/sidebar?*", route => route.fulfill({ status: 503, json: { error: "暂时不可用" } }));
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await failed).status()).toBe(503);
  await expect(row).toBeVisible();
  await expect(archivedButton).toBeDisabled();
  await page.unrouteAll({ behavior: "ignoreErrors" });

  const recovered = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  expect((await recovered).ok()).toBe(true);
  await expect(archivedButton).toBeEnabled();

  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  const lifecycle = `${origin}/api/workstations/${workstationUuid}/api/tasks/${taskId}/lifecycle`;
  for (const action of ["archive", "delete"]) {
    const response = await request.post(lifecycle, {
      headers: { "Idempotency-Key": randomUUID(), "X-Windrose-Expected-Workstation": workstationUuid },
      data: { action },
    });
    expect(response.ok()).toBe(true);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(pinned).toHaveCount(0);
  const pinKey = `${pinStoragePrefix}windrose.task-pin.${taskId}`;
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), pinKey)).toBeNull();
});

test("迟到的旧主快照不能解除归档，更新的恢复版本可以", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "另一入口归档的置顶任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  await seedSidebarPins(page, [taskId]);
  const initial = sidebarResponse(page, "/api/tasks/sidebar");
  await page.goto(origin + "/?new");
  await initial;
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();

  const captured = Promise.withResolvers<void>();
  const releaseOld = Promise.withResolvers<void>();
  const releaseOther = Promise.withResolvers<void>();
  let first = true;
  await page.route("**/api/bootstrap", async route => {
    const old = first;
    first = false;
    const response = await route.fetch();
    if (old) {
      expect((await response.json()).tasks).toContainEqual(expect.objectContaining({ taskId }));
      captured.resolve();
      await releaseOld.promise;
    } else {
      await releaseOther.promise;
    }
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await wakeSidebarReads(page);
    await captured.promise;
    const archive = await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "archive");
    const checked = sidebarResponse(page, "/api/tasks/sidebar");
    await wakeSidebarReads(page);
    expect((await (await checked).json()).archivedTaskIds).toContain(taskId);
    await expect(row).toHaveCount(0);

    const outdated = sidebarResponse(page, "/api/bootstrap");
    releaseOld.resolve();
    await (await outdated).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(row).toHaveCount(0);

    const restore = await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "unarchive");
    expect(restore.taskRevision).toBeGreaterThan(archive.taskRevision);
    releaseOther.resolve();
    await wakeSidebarReads(page);
    await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  } finally {
    releaseOld.resolve();
    releaseOther.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("旧的已交付摘要不能覆盖新主快照的运行状态和归档资格", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "在出窗前开始新一轮的置顶任务";
  const taskId = await createDeliveredTask(origin, request, title);
  await seedSidebarPins(page, [taskId]);
  const initial = sidebarResponse(page, "/api/tasks/sidebar");
  await page.goto(origin + "/?new");
  const completed = (await (await initial).json()).tasks.find(item => item.taskId === taskId);
  expect(completed).toMatchObject({ latestState: "succeeded", canArchive: true });
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  const archive = row.getByRole("button", { name: /^归档/ });
  await row.hover();
  await expect(archive).toBeEnabled();

  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/tasks/sidebar?*", async route => {
    const response = await route.fetch();
    expect((await response.json()).tasks).toContainEqual(expect.objectContaining({ taskId, taskRevision: completed.taskRevision }));
    captured.resolve();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  }, { times: 1 });
  try {
    await wakeSidebarReads(page);
    await captured.promise;
    await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
    const running = sidebarResponse(page, "/api/bootstrap");
    await wakeSidebarReads(page);
    const current = (await (await running).json()).tasks.find(item => item.taskId === taskId);
    expect(current).toMatchObject({ latestState: "running", canArchive: false });
    expect(current.taskRevision).toBeGreaterThan(completed.taskRevision);
    await expect(row.getByText("执行中", { exact: true })).toHaveCount(1);
    await expect(archive).toBeDisabled();

    const newer = await request.post(origin + "/api/tasks", {
      headers: { "Idempotency-Key": randomUUID() },
      data: { projectId, toolId, instruction: "主列表缺少旧置顶时的新任务" },
    });
    expect(newer.status()).toBe(201);
    await omitFromMainList(page, "/api/bootstrap", taskId);
    const outside = sidebarResponse(page, "/api/bootstrap");
    await wakeSidebarReads(page);
    expect((await (await outside).json()).tasks).not.toContainEqual(expect.objectContaining({ taskId }));
    await expect(sidebar.getByText("主列表缺少旧置顶时的新任务", { exact: true })).toBeVisible();
    await expect(row.getByText("执行中", { exact: true })).toHaveCount(1);
    await expect(archive).toBeDisabled();
    const outdated = sidebarResponse(page, "/api/tasks/sidebar");
    release.resolve();
    await (await outdated).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(row.getByText("执行中", { exact: true })).toHaveCount(1);
    await expect(archive).toBeDisabled();
  } finally {
    release.resolve();
    workstation.releaseDelivery();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("摘要独立失权时保留已授权主列表中的任务入口并禁用旧状态", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "主列表可读取但置顶摘要失权的任务";
  const taskId = await createDeliveredTask(origin, request, title);
  await seedSidebarPins(page, [taskId]);
  await page.goto(origin + "/?new");
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.locator(".task-list-row").filter({ hasText: title });
  await expect(row).toBeVisible();

  const release = Promise.withResolvers<void>();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await addRound(origin, request, taskId, { instruction: "等待会话交付" }, "running");
    await wakeSidebarReads(page);
    await expect(row.getByText("执行中", { exact: true })).toHaveCount(1);
    await page.route("**/api/tasks/sidebar?*", route => route.fulfill({
      status: 403, json: { error: "只有置顶摘要不能读取" },
    }));
    const rejected = sidebarResponse(page, "/api/tasks/sidebar");
    await wakeSidebarReads(page);
    expect((await rejected).status()).toBe(403);
    await expect(row.getByRole("link")).toHaveAttribute("title", /状态待刷新/);
    await expect(row.getByText("执行中", { exact: true })).toHaveCount(0);
    await expect(row.getByText("已交付", { exact: true })).toHaveCount(0);
    await row.hover();
    await expect(row.getByRole("button", { name: /^归档/ })).toBeDisabled();
  } finally {
    release.resolve();
    workstation.releaseDelivery();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("永久删除最后一条置顶后，旧主快照也不能让任务混进普通列表", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "等待主快照追平的已删除任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  await seedSidebarPins(page, [taskId]);
  const initial = sidebarResponse(page, "/api/tasks/sidebar");
  await page.goto(origin + "/?new");
  await initial;
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const pinned = sidebar.getByRole("region", { name: "置顶任务" });
  await expect(pinned.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await release.promise;
    await route.fulfill({ response }).catch(() => {});
  });
  try {
    await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "archive");
    await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "delete");
    const checked = sidebarResponse(page, "/api/tasks/sidebar");
    await wakeSidebarReads(page);
    expect((await (await checked).json()).deletedTaskIds).toContain(taskId);
    const key = `${pinStoragePrefix}windrose.task-pin.${taskId}`;
    await expect.poll(() => page.evaluate(key => localStorage.getItem(key), key)).toBeNull();
    await expect(pinned).toHaveCount(0);
    await expect(sidebar.getByRole("link", { name: new RegExp(title) })).toHaveCount(0);
  } finally {
    release.resolve();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

test("同源另一页的旧快照和迟到置顶写入都受同 UUID 删除事实约束", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "跨页删除后仍出现在旧快照的任务";
  const taskId = await createDeliveredTask(origin, request, title);
  const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
  const { workstationUuid } = bootstrap;
  const summary = await (await request.get(`${origin}/api/tasks/sidebar?ids=${taskId}`)).json();
  await seedSidebarPins(page, [taskId]);
  const initial = sidebarResponse(page, "/api/tasks/sidebar");
  await page.goto(origin + "/?new");
  await initial;
  const pinnedIn = (tab: Page) => tab.getByRole("region", { name: "置顶任务" }).getByRole("link", { name: new RegExp(title) });
  const taskIn = (tab: Page) => tab.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: new RegExp(title) });
  const second = await page.context().newPage();
  let currentUuid = workstationUuid;
  try {
    await second.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, workstationUuid: currentUuid } }));
    await second.route("**/api/tasks/sidebar?*", route => route.fulfill({ json: { ...summary, workstationUuid: currentUuid } }));
    await second.goto(origin + "/?new");
    await expect(pinnedIn(page)).toBeVisible();
    await expect(pinnedIn(second)).toBeVisible();
    await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "archive");
    await changeTaskInOtherEntry(request, origin, workstationUuid, taskId, "delete");
    const deleted = sidebarResponse(page, "/api/tasks/sidebar");
    await wakeSidebarReads(page);
    expect((await (await deleted).json()).deletedTaskIds).toContain(taskId);
    const marker = `${deletedPinPrefix}${workstationUuid}.${taskId}`;
    await expect.poll(() => second.evaluate(key => localStorage.getItem(key), marker)).toBe("1");
    await expect(taskIn(page)).toHaveCount(0);
    await expect(taskIn(second)).toHaveCount(0);

    const preference = `${pinStoragePrefix}windrose.task-pin.${taskId}`;
    await page.evaluate(key => localStorage.setItem(key, String(Date.now())), preference);
    await expect(taskIn(second)).toHaveCount(0);
    currentUuid = randomUUID();
    await wakeSidebarReads(second);
    await expect(pinnedIn(second)).toBeVisible();
    currentUuid = workstationUuid;
    await wakeSidebarReads(second);
    await expect(taskIn(second)).toHaveCount(0);
  } finally {
    await second.close();
  }
});

test("总览暂时离线保留已确认的出窗置顶，明确失权时清除缓存", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "总览重连前已确认的出窗置顶";
  const taskId = await createDeliveredTask(origin, request, title);
  await createDeliveredTask(origin, request, "最近交付");
  await omitFromMainList(page, "/api/overview", taskId);
  await seedSidebarPins(page, [taskId]);
  await page.goto(origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const row = sidebar.getByRole("region", { name: "置顶任务" }).locator(".task-list-row").filter({ hasText: title });
  const archive = row.getByRole("button", { name: "归档", exact: true });
  await row.hover();
  await expect(archive).toBeEnabled();
  let primaryStatus = 503;
  let summaryDown = true;
  const unavailable = { status: 503, json: { error: "暂时不可达" } };
  await page.route("**/api/overview", route => primaryStatus ? route.fulfill({ ...unavailable, status: primaryStatus }) : route.fallback());
  await page.route("**/api/tasks/sidebar?*", route => summaryDown ? route.fulfill(unavailable) : route.continue());

  await wakeSidebarReads(page);
  await expect(page.getByRole("button", { name: "本机工作台 暂不可达" })).toBeVisible();
  primaryStatus = 0;
  const failed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/tasks/sidebar" && response.status() === 503);
  await wakeSidebarReads(page);
  await expect(page.getByRole("button", { name: "本机工作台 在线" })).toBeVisible();
  await failed;
  await expect(sidebar.getByText("最近交付", { exact: true })).toBeVisible();
  await expect(row).toBeVisible();
  await row.hover();
  await expect(archive).toBeDisabled();

  summaryDown = false;
  await wakeSidebarReads(page);
  await expect(archive).toBeEnabled();

  primaryStatus = 403;
  summaryDown = true;
  await wakeSidebarReads(page);
  await expect(page.getByRole("button", { name: "本机工作台 访问受限" })).toBeVisible();
  await expect(row).toHaveCount(0);
  primaryStatus = 0;
  const failedAfterDenial = page.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/tasks/sidebar" && response.status() === 503);
  await wakeSidebarReads(page);
  await failedAfterDenial;
  await expect(sidebar.getByText("最近交付", { exact: true })).toBeVisible();
  await expect(row).toHaveCount(0);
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
  await respondToArchivePrompt(page, page.getByRole("menuitem", { name: "归档", exact: true }));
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

test("手机工作台取消归档后保留左滑操作区和键盘焦点", async ({ browser, request, workstation }) => {
  const { origin } = workstation;
  const title = "左滑归档确认";
  const instruction = [title, ...Array.from({ length: 30 }, (_, index) => `任务指令第 ${index + 1} 行`)].join("\n");
  const taskId = await createDeliveredTask(origin, request, instruction);
  const path = `/api/tasks/${taskId}`;
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    let writes = 0;
    page.on("request", outgoing => {
      if (outgoing.method() === "POST" && new URL(outgoing.url()).pathname.endsWith(path + "/lifecycle")) writes++;
    });
    await page.goto(origin + "/?new");
    await page.getByRole("button", { name: "任务列表", exact: true }).click();
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const row = sidebar.locator(".task-list-row").filter({ hasText: title });
    await swipeTaskLeft(page, row.getByRole("link"));
    await expect(row).toHaveAttribute("data-archive-open", "true");
    const archive = row.getByRole("button", { name: "归档", exact: true });
    await archive.focus();

    const message = await respondToArchivePrompt(page, () => page.keyboard.press("Enter"), false);
    const lines = message.split("\n");
    expect(lines).toEqual(["确认归档任务？", "可在「已归档任务」中恢复。", "", expect.stringMatching(/^任务「左滑归档确认 .+…」$/)]);
    expect(Array.from(lines[3]).length).toBeLessThanOrEqual(40);
    await expect(row).toHaveAttribute("data-archive-open", "true");
    await expect(archive).toBeFocused();
    expect(writes).toBe(0);
    expect((await (await request.get(origin + path)).json()).lifecycle).toBe("active");

    await respondToArchivePrompt(page, () => page.keyboard.press("Enter"));
    await expect(row).toHaveCount(0);
    expect(writes).toBe(1);
    expect((await (await request.get(origin + path)).json()).lifecycle).toBe("archived");
  } finally {
    await context.close();
  }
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
      if (target.pathname.endsWith("/events")) return route.continue({ url: target.href });
      await route.fulfill({ response: await route.fetch({ url: target.href }) });
    });

    await page.goto(origin);
    await page.getByRole("button", { name: "工作台菜单" }).click();
    const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
    const row = sidebar.locator(".task-list-row").filter({ hasText: title });
    const link = row.getByRole("link", { name: new RegExp(title) });
    await swipeTaskLeft(page, link);
    await expect(row).toHaveAttribute("data-archive-open", "true");
    await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }));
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
    await respondToArchivePrompt(page, page.getByRole("menuitem", { name: "归档", exact: true }));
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
    await respondToArchivePrompt(page, page.getByRole("menuitem", { name: "归档", exact: true }));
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
    await row.hover();
    await respondToArchivePrompt(page, row.getByRole("button", { name: "归档", exact: true }));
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
        await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true }).click();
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

test("正文补读确认删除后立即清空已加载内容，迟到详情不能回填", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 compact-delete");
  const path = "/api/tasks/" + taskId;
  const original = await (await request.get(origin + path)).json();
  const first = original.assignments[0];
  const latestId = await addRound(origin, request, taskId, {
    instruction: "归档前已读内容", resumeFromAssignmentId: first.assignmentId,
  });
  const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
  await changeTaskInOtherEntry(request, origin, bootstrap.workstationUuid, taskId, "archive");
  const detail = await (await request.get(origin + path)).json();
  const compact = { ...detail, view: "compact", assignments: [
    { ...first, instruction: undefined, result: { resultId: first.result.resultId }, bodiesLoaded: false },
    detail.assignments[1],
  ] };
  const pendingDetail = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let initial = true;
  let retry = false;
  await page.route("**/api/bootstrap", route => route.fulfill({ json: bootstrap }));
  const events = await mockTaskEvents(page, taskId, () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: false,
    liveAssignments: [],
  }));
  await page.route(url => url.pathname === path, async route => {
    if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
      if (!retry) return route.fulfill({ status: 404, json: { error: "仅本轮正文暂不可读" } });
      return route.continue();
    }
    if (!initial) {
      pendingDetail.resolve();
      await release.promise;
    }
    initial = false;
    await route.fulfill({ json: compact });
  });
  await page.goto(origin + "/?task=" + taskId + "#assignment-" + latestId);
  const loaded = page.locator("#assignment-" + latestId);
  const read = page.getByRole("button", { name: /重试读取正文/ });
  await expect(read).toBeVisible();
  await expect(loaded).toContainText("归档前已读内容");
  await events.waitForConnection();
  await events.push({
    version: "new",
    resumeRevision: detail.resumeRevision,
    active: false,
    liveAssignments: [],
  });
  await pendingDetail.promise;
  try {
    await changeTaskInOtherEntry(request, origin, bootstrap.workstationUuid, taskId, "delete");
    retry = true;
    await read.click();
    await expect(loaded).toHaveCount(0);
    await expect(page.getByText("找不到任务", { exact: true }).first()).toBeVisible();
  } finally {
    release.resolve();
  }
  await wakeSidebarReads(page);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("[data-assignment]")).toHaveCount(0);
  await expect(read).toHaveCount(0);
});
