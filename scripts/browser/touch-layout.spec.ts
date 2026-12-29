import { expect, type Locator, type Page } from "@playwright/test";
import { echoAnswerPrefix, projectId, test as base, toolId } from "./fixtures.ts";
import { createDeliveredTask, input } from "./helpers.ts";

const touchTarget = 38;
const test = base.extend({ hasTouch: true });

async function expectTouchTargets(controls: Locator) {
  await expect(controls.first()).toBeVisible();
  const sizes = await controls.evaluateAll(elements => elements.filter(element => element.checkVisibility()).map(element => {
    const { width, height } = element.getBoundingClientRect();
    return { name: element.getAttribute("aria-label") || element.textContent, width, height };
  }));
  for (const { name, width, height } of sizes) {
    expect(width, `${name} 宽度`).toBeGreaterThanOrEqual(touchTarget);
    expect(height, `${name} 高度`).toBeGreaterThanOrEqual(touchTarget);
  }
}

async function openPortal(page: Page, origin: string) {
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: {
    instances: [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }],
  } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/u, "");
    if (url.pathname.endsWith("/events")) return route.continue({ url: url.href });
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  await page.goto(origin);
}

test("手机上长标题的工具活动行不超出屏幕", async ({ page, request, workstation }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const taskId = await createDeliveredTask(workstation.origin, request, "长标题工具活动");
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  await page.locator(".message-process > summary").first().tap();
  const lines = page.locator(".message-process .activity-line");
  await expect(lines.first()).toBeVisible();
  expect(await lines.count()).toBeGreaterThan(1);
  for (const right of await lines.evaluateAll(items => items.map(item => item.getBoundingClientRect().right))) {
    expect(right).toBeLessThanOrEqual(390);
  }
  await expect(lines.last().locator(".activity-meta")).toBeInViewport({ ratio: 1 });
});

for (const { width, live } of [390, 1440].flatMap(width => [false, true].map(live => ({ width, live }))))
  test(`${width}px 下${live ? "执行中" : "已交付"}的连续长命令省略显示，展开后也不超出会话容器`, async ({ page, request, workstation }) => {
    await page.setViewportSize({ width, height: 844 });
    let taskId: string;
    if (live) {
      const response = await request.post(`${workstation.origin}/api/tasks`, {
        headers: { "Idempotency-Key": crypto.randomUUID() }, data: { projectId, toolId, instruction: "连续长命令执行中" },
      });
      expect(response.ok()).toBe(true);
      ({ taskId } = await response.json());
    } else taskId = await createDeliveredTask(workstation.origin, request, "连续长命令");
    await page.goto(`${workstation.origin}/?task=${taskId}`);
    if (!live) await page.locator(".message-process > summary").click();
    const group = page.locator(".activity-group");
    await group.locator("> summary").click();
    const list = group.locator(".activity-group-list");
    await expect(list.locator(".activity-line")).toHaveCount(3);
    const container = (await page.locator(".assignment").first().boundingBox())!;
    for (const line of await group.locator(".activity-line").all()) {
      const box = (await line.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(container.x + container.width);
      const title = line.locator(".activity-title");
      expect(await title.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
      await expect(title).toHaveCSS("text-overflow", "ellipsis");
      const meta = (await line.locator(".activity-meta").boundingBox())!;
      expect(meta.x + meta.width).toBeLessThanOrEqual(container.x + container.width);
    }
    expect(await list.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
    workstation.releaseDelivery();
  });

test("子 Agent 里的长命令不撑宽会话容器", async ({ page, request, workstation }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const taskId = await createDeliveredTask(workstation.origin, request, "子 Agent 长命令");
  const activity = (id: string) => ({ id, kind: "execute", status: "completed", at: new Date().toISOString(),
    title: `node --test ${"src/server/a-very-long-test-file-name.test.ts ".repeat(12)}` });
  const child = (childKey: string, count: number, extra = {}) => ({ childKey, title: childKey, state: "idle", generation: 1,
    activities: Array.from({ length: count }, (_, index) => activity(`${childKey}-${index}`)), ...extra });
  await page.route(`${workstation.origin}/api/tasks/${taskId}?**`, async route => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.assignments[0].processFeedback = { ...detail.assignments[0].processFeedback, hasProcess: false,
      subagents: [child("单条", 1), child("多条", 3)] };
    await route.fulfill({ response, json: detail });
  });
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  await page.getByText(/^子 Agent · /).click();
  await page.locator(".subagent-branch .activity-group > summary").click();
  const lines = page.locator(".subagent-branch .activity-line");
  await expect(lines).toHaveCount(5);
  const container = (await page.locator(".assignment").first().boundingBox())!;
  for (const line of await lines.all()) {
    const box = (await line.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(container.x + container.width);
  }
});

test("手机触屏的回复操作、代码按钮、右键菜单和总览筛选不小于 38px", async ({ page, request, workstation }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const taskId = await createDeliveredTask(workstation.origin, request,
    `${echoAnswerPrefix}核对尺寸\n\n| 列 | 值 |\n| --- | --- |\n| a | [b](https://example.com) |\n\n\`\`\`js\nconst answer = 42;\n\`\`\``);
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const answer = page.locator(".message-markdown").last();
  await expect(answer.getByRole("button", { name: "复制代码" })).toBeVisible();
  for (const name of ["下载文件", "复制表格", "下载表格", "全屏查看"]) await expect(answer.getByRole("button", { name })).toBeVisible();
  await expectTouchTargets(answer.locator('button:not([data-streamdown="link"])'));
  const tableLink = await answer.locator('td [data-streamdown="link"]').boundingBox();
  expect(tableLink!.height).toBeLessThan(touchTarget);
  expect(tableLink!.width).toBeLessThan(touchTarget);
  await expectTouchTargets(page.locator(".assignment .reply-action"));
  const actions = answer.locator('[data-streamdown="code-block-actions"]');
  const colors = await actions.evaluate(element => ({ border: getComputedStyle(element).borderColor, text: getComputedStyle(element).color }));
  expect(colors.border).not.toBe(colors.text);

  await answer.getByText("核对尺寸").click({ button: "right" });
  const items = page.locator("[data-context-menu]").getByRole("menuitem");
  await expect(items.first()).toBeVisible();
  // The opening animation scales the menu.
  await expect.poll(() => items.evaluateAll(rows => Math.min(...rows.map(row => row.getBoundingClientRect().height))))
    .toBeGreaterThanOrEqual(touchTarget);

  await page.goto(workstation.origin);
  await page.getByRole("button", { name: "筛选", exact: true }).tap();
  await expectTouchTargets(page.locator(".overview-search-filters label"));
});

test("手机触屏的过程折叠标题不小于 38px，点标题边缘不会误开相邻折叠", async ({ page, request, workstation }) => {
  // Tall enough to never scroll: expanding at the bottom otherwise follows the new content,
  // which moves the titles between measuring them and tapping.
  await page.setViewportSize({ width: 390, height: 1400 });
  const taskId = await createDeliveredTask(workstation.origin, request, "连续活动开头");
  await page.goto(`${workstation.origin}/?task=${taskId}`);
  const process = page.locator(".message-process");
  const group = process.locator(".activity-group");
  const thought = group.locator(".message-thought");
  const tapEdge = async (details: Locator, edge: "top" | "bottom") => {
    const box = (await details.locator("> summary").boundingBox())!;
    await page.touchscreen.tap(box.x + 24, edge === "top" ? box.y + 1 : box.y + box.height - 1);
  };
  await tapEdge(process, "bottom");
  await expect(process).toHaveJSProperty("open", true);
  await expect(group).toHaveJSProperty("open", false);
  await tapEdge(process, "bottom");
  await expect(process).toHaveJSProperty("open", false);
  await tapEdge(process, "top");
  await tapEdge(group, "top");
  await expect(group).toHaveJSProperty("open", true);
  await tapEdge(group, "bottom");
  await expect(group).toHaveJSProperty("open", false);
  await tapEdge(group, "bottom");
  await tapEdge(thought, "top");
  await expect(thought).toHaveJSProperty("open", true);
  await expect(group).toHaveJSProperty("open", true);
  expect(await page.getByRole("region", { name: "任务内容" }).evaluate(element => element.scrollHeight - element.clientHeight)).toBe(0);
  for (const details of [process, group, thought]) await expectTouchTargets(details.locator("> summary"));
});

test("选机页沿用新任务页样式，侧栏项目名保持单行", async ({ page, request, workstation }) => {
  await createDeliveredTask(workstation.origin, request, "侧栏任务");
  await page.setViewportSize({ width: 1280, height: 800 });
  await openPortal(page, workstation.origin);
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await sidebar.getByRole("link", { name: "新任务", exact: true }).click();
  const chooser = page.locator(".target-picker-page");
  await expect(chooser.getByRole("heading", { name: "要派发什么任务？" })).toBeVisible();
  const chooserTitle = await chooser.getByRole("heading", { name: "新任务", exact: true }).evaluate(element => getComputedStyle(element).fontSize);
  await chooser.getByRole("button", { name: /^工作机 A / }).click();
  const title = page.locator(".new-task-workspace").getByRole("heading", { name: "新任务", exact: true });
  await expect(title).toHaveCSS("font-size", chooserTitle);

  const heading = sidebar.locator(".group-heading").filter({ hasText: "浏览器测试项目" });
  const rows = await heading.evaluate(element => {
    const lineHeight = (node: Element) => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).fontSize);
    return [...element.querySelectorAll(".group-heading-name, small")].map(lineHeight);
  });
  expect(rows).toHaveLength(2);
  for (const ratio of rows) expect(ratio).toBeLessThan(2);
  // Requests still being forwarded would fail once the workstation closes.
  await page.unrouteAll({ behavior: "wait" });
});

test("键盘焦点框包住整张新任务输入卡，快捷键帮助的焦点框不被裁切", async ({ page, workstation }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${workstation.origin}/?new`);
  await input(page).focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(input(page)).toBeFocused();
  const rings = () => page.locator(".dispatch-form").evaluate(form => [".dispatch-targets", ".composer-editor"].map(selector =>
    getComputedStyle(form.querySelector(selector)!, "::before").boxShadow));
  const [top, bottom] = await rings();
  expect(top).toContain("3px");
  expect(bottom).toBe(top);
  await expect(page.locator(".dispatch-form > .composer-editor")).toHaveCSS("box-shadow", "none");
  await input(page).click();
  expect(await rings()).toEqual(["none", "none"]);

  await page.keyboard.press("Control+/");
  const list = page.locator(".workspace-shortcut-list");
  await expect(list).toBeFocused();
  await expect(list).toHaveCSS("outline-offset", "-2px");
});
