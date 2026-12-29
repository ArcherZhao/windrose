import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page } from "@playwright/test";
import { projectId, toolId, test } from "./fixtures.ts";
import { addRound, chooseSessionMode, createDeliveredTask, input, mockTaskEvents, openPendingNotice, readTaskSnapshot, send, submit } from "./helpers.ts";

function setVisualViewport(page: Page, event: "resize" | "scroll", height: number, offsetTop: number, scale = 1) {
  return page.evaluate(({ event, height, offsetTop, scale }) => {
    const viewport = window.visualViewport!;
    Object.defineProperties(viewport, {
      height: { configurable: true, value: height },
      offsetTop: { configurable: true, value: offsetTop },
      pageTop: { configurable: true, get: () => window.scrollY + offsetTop },
      scale: { configurable: true, value: scale },
    });
    viewport.dispatchEvent(new Event(event));
  }, { event, height, offsetTop, scale });
}

function denyClipboard(page: Page) {
  return page.addInitScript(() => {
    navigator.clipboard.writeText = async () => {
      throw new DOMException("剪贴板权限被拒绝", "NotAllowedError");
    };
  });
}

function installTestLaunchQueue(page: Page) {
  return page.addInitScript(() => {
    Object.defineProperty(window, "launchQueue", { value: {
      setConsumer(launch: (parameters: { targetURL: string }) => Promise<void>) {
        window.addEventListener("windrose-test-launch", event => {
          void launch({ targetURL: (event as CustomEvent<string>).detail });
        });
        document.documentElement.setAttribute("data-test-launch-ready", "");
      },
    } });
  });
}

// The ring spans the toolbar and the editor, so it is drawn by a pseudo-element on each.
const composerRing = (editor: Locator) => editor.evaluate(element => getComputedStyle(element, "::before").boxShadow);

test("鼠标点击隐藏焦点轮廓，键盘切换焦点时显示", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.goto(`${origin}/?new`);
  const instruction = input(page);
  const editor = page.locator(".composer-editor");
  await instruction.click();
  await expect(instruction).toBeFocused();
  await instruction.pressSequentially("test");
  await expect.poll(() => composerRing(editor)).toBe("none");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(instruction).toBeFocused();
  await expect.poll(() => composerRing(editor)).not.toBe("none");
  await instruction.click();
  await expect.poll(() => composerRing(editor)).toBe("none");

  await page.goto(origin);
  const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果", exact: true });
  await search.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "none");
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS("outline-style", "solid");

  await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true }).click();
  await expect(instruction).toBeFocused();
  await expect.poll(() => composerRing(editor)).toBe("none");
});

test("打字、回车或程序移交焦点后不显示焦点轮廓", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "焦点轮廓回归");
  const heading = page.locator(".task-workspace .workspace-title");
  const editor = page.locator(".composer-editor");

  // Opening a task focuses its heading before any pointer input.
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(heading).toBeFocused();
  await expect(heading).toHaveCSS("outline-style", "none");

  // Typing keeps pointer mode, so focus re-entering the field shows no ring.
  const instruction = input(page);
  await instruction.click();
  await instruction.pressSequentially("abc");
  await page.evaluate(() => {
    const active = document.activeElement as HTMLElement;
    active.blur();
    active.focus();
  });
  await expect(instruction).toBeFocused();
  await expect.poll(() => composerRing(editor)).toBe("none");

  // Saving the title with Enter returns focus to the title button without a ring.
  const titleButton = page.locator(".task-title-button");
  await titleButton.click();
  await page.keyboard.type("x");
  await page.keyboard.press("Enter");
  await expect(titleButton).toBeFocused();
  await expect(titleButton).toHaveCSS("outline-style", "none");

  // Tab still switches to keyboard mode.
  await page.keyboard.press("Tab");
  const tabbed = page.locator(":focus");
  await expect(tabbed).toHaveCSS("outline-style", "solid");
});

for (const theme of ["light", "dark"] as const) {
  test(`命令菜单在${theme === "light" ? "浅色" : "深色"}主题下按输入方式更新组合控件焦点样式`, async ({ page, workstation }) => {
    const { origin } = workstation;
    await page.emulateMedia({ colorScheme: theme });
    await page.goto(origin);
    await page.getByRole("button", { name: "搜索与命令" }).click();
    const dialog = page.getByRole("dialog", { name: "命令菜单" });
    const search = dialog.getByRole("combobox", { name: "搜索命令" });
    const group = dialog.locator(".workspace-command-input");
    await expect(search).toBeFocused();
    const pointerBorder = await group.evaluate(element => getComputedStyle(element).borderColor);

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(search).toBeFocused();
    await expect(group).not.toHaveCSS("border-color", pointerBorder);

    // Pointer input in an already focused field must update its enclosing group.
    await search.click();
    await expect(group).toHaveCSS("border-color", pointerBorder);
    await search.pressSequentially("搜索");
    await expect(group).toHaveCSS("border-color", pointerBorder);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
}

test("触屏聚焦及键盘导航切换焦点样式，强制颜色模式仍保留轮廓", async ({ browser, workstation }) => {
  const context = await browser.newContext({ hasTouch: true, forcedColors: "active" });
  try {
    const page = await context.newPage();
    await page.goto(workstation.origin);
    const search = page.getByRole("searchbox", { name: "搜索任务、指令或结果", exact: true });
    await search.tap();
    await expect(search).toBeFocused();
    await expect(search).toHaveCSS("outline-style", "none");

    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(search).toBeFocused();
    await expect(search).toHaveCSS("outline-style", "solid");
    await search.tap();
    await expect(search).toHaveCSS("outline-style", "none");
  } finally {
    await context.close();
  }
});

test("派发入口展示快捷键，拒绝派发保留草稿，剪贴板失败显示可关闭的 Toast", async ({ page, workstation }) => {
  const { origin } = workstation;
  const instruction = "仍可取回或复制的派发";
  await denyClipboard(page);
  await page.route("**/api/tasks", route => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { error: "当前设置无效", errorCode: "DISPATCH_REJECTED" } })
    : route.continue());
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill(instruction);
  await expect(send(page)).toBeEnabled();
  await expect(send(page)).toHaveAccessibleDescription(/Enter.*Ctrl\+Enter 换行/);
  await send(page).hover();
  const tooltip = page.getByRole("tooltip", { name: /Ctrl\+Enter 换行/ });
  await expect(tooltip).toContainText("Ctrl+Enter 换行");
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await input(page).hover();
  await page.getByRole("button", { name: "派发选项", exact: true }).focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "派发选项", exact: true })).toHaveAttribute("aria-expanded", "false");
  await expect(input(page)).toBeFocused();
  await page.getByRole("button", { name: /^模型与推理/ }).focus();
  await page.keyboard.press("Tab");
  await expect(send(page)).toBeFocused();
  await expect(tooltip).toBeVisible();
  await expect(send(page)).toHaveAccessibleDescription(/Enter.*Ctrl\+Enter 换行/);
  await send(page).click();

  const rejection = page.getByRole("alert").filter({ hasText: "当前设置无效" });
  await expect(rejection).toContainText("可取回原派发草稿");
  await expect(input(page)).toHaveText(instruction);
  const pending = await openPendingNotice(page, "待恢复派发");
  await expect(pending.getByRole("button", { name: "取回派发草稿" })).toBeEnabled();
  const copy = pending.getByRole("button", { name: "复制原指令" });
  await copy.click();
  const toast = page.getByRole("dialog", { name: /无法写入剪贴板/ });
  await expect(toast).toBeVisible();
  await copy.click();
  await expect(toast).toHaveCount(1);
  await expect(rejection).toBeVisible();
  await toast.hover();
  await copy.evaluate(button => button.click());
  await expect(toast).toHaveCount(1);
  await page.waitForTimeout(6200);
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "关闭提示" }).press("Enter");
  await expect(toast).toHaveCount(0);
  await expect(copy).toBeFocused();

  await copy.click();
  await expect(toast).toBeVisible();
  await page.evaluate(() => { navigator.clipboard.writeText = async () => {}; });
  await copy.click();
  await expect(page.getByRole("status").filter({ hasText: "已复制原指令。" })).toBeVisible();
  await expect(toast).toHaveCount(0);
  await expect(rejection).toBeVisible();

  await page.evaluate(() => {
    navigator.clipboard.writeText = () => new Promise((_, reject) => {
      document.addEventListener("windrose-reject-copy", () => reject(new Error("测试剪贴板失败")), { once: true });
    });
  });
  await copy.click();
  await page.keyboard.press("Control+k");
  await page.evaluate(() => { document.dispatchEvent(new Event("windrose-reject-copy")); });
  const commandMenu = page.getByRole("dialog", { name: "命令菜单", exact: true });
  await expect(commandMenu.getByRole("dialog", { name: /无法写入剪贴板/ })).toBeVisible();
  await commandMenu.getByRole("button", { name: "关闭提示" }).press("Enter");
  await expect(commandMenu.getByRole("dialog", { name: /无法写入剪贴板/ })).toHaveCount(0);
  await expect(commandMenu.getByRole("combobox", { name: "搜索命令" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(commandMenu).toBeHidden();
  await expect(rejection).toBeVisible();
});

test("复制提示只采用最后一次请求的结果", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.addInitScript(() => {
    let next = 0;
    navigator.clipboard.writeText = () => new Promise((resolve, reject) => {
      document.addEventListener(`windrose-copy-${next++}`, event => {
        if ((event as CustomEvent<boolean>).detail) resolve();
        else reject(new Error("测试剪贴板失败"));
      }, { once: true });
    });
  });
  await page.route("**/api/tasks", route => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { error: "当前设置无效", errorCode: "DISPATCH_REJECTED" } })
    : route.continue());
  await page.goto(`${origin}/?new`);
  await submit(page, "复制顺序测试");
  const copy = (await openPendingNotice(page, "待恢复派发")).getByRole("button", { name: "复制原指令" });
  const toast = page.getByRole("dialog", { name: /无法写入剪贴板/ });
  const success = page.getByRole("status").filter({ hasText: "已复制原指令。" });
  async function finishCopy(index: number, succeeded: boolean) {
    await page.evaluate(async ([index, detail]) => {
      document.dispatchEvent(new CustomEvent(`windrose-copy-${index}`, { detail }));
      await new Promise(requestAnimationFrame);
    }, [index, succeeded] as const);
  }

  await copy.press("Enter");
  await copy.press("Enter");
  await finishCopy(1, false);
  await expect(toast).toBeVisible();
  await finishCopy(0, true);
  await expect(toast).toBeVisible();
  await expect(success).toHaveCount(0);

  await copy.press("Enter");
  await copy.press("Enter");
  await finishCopy(3, true);
  await expect(success).toBeVisible();
  await expect(toast).toHaveCount(0);
  await finishCopy(2, false);
  await expect(success).toBeVisible();
  await expect(toast).toHaveCount(0);
});

test("同批 Toast 都进入播报区，移入模态框后正常消失", async ({ page, workstation }) => {
  const { origin } = workstation;
  const releaseSave = Promise.withResolvers<void>();
  await page.clock.install();
  await page.addInitScript(() => {
    navigator.clipboard.writeText = () => new Promise((_, reject) => {
      document.addEventListener("windrose-reject-copy", () => reject(new Error("测试剪贴板失败")), { once: true });
    });
  });
  await page.route("**/api/tasks", route => route.request().method() === "POST"
    ? route.fulfill({ status: 400, json: { error: "当前设置无效", errorCode: "DISPATCH_REJECTED" } })
    : route.continue());
  await page.route(`**/api/tools/${toolId}/status?**`, route => route.fulfill({ json: {
    tool: { id: toolId, name: "测试工具", available: true }, sections: [], preferences: {},
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: { model: null, reasoning: null, extras: [] } }));
  await page.route(`**/api/tools/${toolId}/preferences`, async route => {
    await releaseSave.promise;
    await route.fulfill({ status: 422, json: { error: "工作机拒绝保存当前设置" } });
  });
  try {
    await page.goto(`${origin}/?new`);
    await submit(page, "批量提示测试");
    await (await openPendingNotice(page, "待恢复派发")).getByRole("button", { name: "复制原指令" }).click();
    await page.getByRole("link", { name: "工具", exact: true }).click();
    const preferences = page.locator("#tool-dispatch-preferences");
    await preferences.getByRole("button", { name: "编辑默认设置" }).click();
    await preferences.getByRole("spinbutton").fill("2500");
    await Promise.all([
      page.waitForRequest(`**/api/tools/${toolId}/preferences`),
      preferences.getByRole("button", { name: "保存默认设置" }).click(),
    ]);
    await page.getByRole("link", { name: "新任务", exact: true }).click();
    await expect(page).toHaveURL(`${origin}/?new`);
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2000));
    releaseSave.resolve();
    await expect(page.getByRole("dialog", { name: /工作机拒绝保存当前设置/ })).toBeVisible();
    await page.evaluate(() => { document.dispatchEvent(new Event("windrose-reject-copy")); });
    const copyToast = page.getByRole("dialog", { name: /无法写入剪贴板/ });
    await expect(copyToast).toBeVisible();
    await page.clock.runFor(64);
    const live = page.locator('[aria-live="polite"][aria-atomic="true"]');
    await expect(live).toContainText("工作机拒绝保存当前设置");
    await expect(live).toContainText("无法写入剪贴板");

    const instruction = input(page);
    const closeToast = copyToast.getByRole("button", { name: "关闭提示" });
    await instruction.focus();
    await closeToast.focus();
    await page.keyboard.press("Control+k");
    const menu = page.getByRole("dialog", { name: "命令菜单", exact: true });
    await expect(menu.getByRole("dialog", { name: /无法写入剪贴板/ })).toBeVisible();
    const search = menu.getByRole("combobox", { name: "搜索命令" });
    await expect(search).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(instruction).toBeFocused();

    await closeToast.focus();
    await page.keyboard.press("Control+k");
    await expect(menu.getByRole("dialog", { name: /无法写入剪贴板/ })).toBeVisible();
    await page.clock.fastForward(6100);
    await expect(copyToast).toHaveCount(0);
    await expect(search).toBeFocused();
  } finally {
    releaseSave.resolve();
  }
});

test("长归档错误可展开完整内容，阅读时暂停自动关闭", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const title = "归档失败提示测试";
  const taskId = await createDeliveredTask(origin, request, title);
  const error = `暂时无法归档。${"工作机仍有待处理交付。".repeat(6)}请先核对原回执。`;
  await page.clock.install();
  await page.route(url => url.pathname.endsWith(`/api/tasks/${taskId}/lifecycle`), route =>
    route.fulfill({ status: 422, json: { error } }));
  await page.goto(`${origin}/?task=${taskId}`);
  const row = page.getByRole("complementary", { name: "任务侧栏" }).locator(".task-list-row").filter({ hasText: title });
  await row.hover();
  page.once("dialog", dialog => dialog.accept());
  await row.locator(".task-list-row-actions").getByRole("button", { name: "归档", exact: true }).click();
  const toast = page.getByRole("region", { name: "操作提示", exact: true }).getByRole("dialog", { name: error, exact: true });
  const expand = toast.getByRole("button", { name: "查看提示详情", exact: true });
  await expand.click();
  const collapse = toast.getByRole("button", { name: "收起提示详情", exact: true });
  const detailId = await collapse.getAttribute("aria-controls");
  expect(detailId).toBeTruthy();
  const details = toast.locator(`[id="${detailId}"]`);
  await expect(details).toBeVisible();
  await expect(details).toHaveText(error);
  await page.mouse.move(0, 0);
  await input(page).focus();
  await page.clock.fastForward(6100);
  await expect(details).toBeVisible();

  await collapse.click();
  await page.mouse.move(0, 0);
  await input(page).focus();
  await page.clock.fastForward(6100);
  await expect(toast).toHaveCount(0);
});

test("空浮层不扫描普通节点，启动失败首条提示出现在已打开的模态框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
  await installTestLaunchQueue(page);
  await page.goto(`${origin}/?task=${taskId}`);
  const viewport = page.getByRole("region", { name: "任务内容", exact: true });
  await expect(input(page)).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-test-launch-ready", "");

  const queries = await viewport.evaluate(async element => {
    const container = document.createElement("div");
    const original = Element.prototype.querySelector;
    let scans = 0;
    element.append(container);
    await new Promise(requestAnimationFrame);
    Element.prototype.querySelector = function (selector) {
      if (selector === "dialog[open]" && this.parentElement === container) scans++;
      return original.call(this, selector);
    };
    try {
      for (let index = 0; index < 10; index++) container.append(document.createElement("span"));
      await new Promise(requestAnimationFrame);
      return scans;
    } finally {
      Element.prototype.querySelector = original;
      container.remove();
    }
  });
  expect(queries).toBe(0);

  const text = "无法打开该任务的工作机，请检查远端连接。";
  await page.keyboard.press("Control+k");
  const menu = page.getByRole("dialog", { name: "命令菜单", exact: true });
  await expect(menu.getByRole("combobox", { name: "搜索命令" })).toBeFocused();
  await page.evaluate(targetURL => window.dispatchEvent(new CustomEvent("windrose-test-launch", { detail: targetURL })),
    `${origin}/w/missing-workstation/?task=${taskId}`);
  await expect(menu.getByRole("region", { name: "操作提示", exact: true }).getByRole("button", { name: text })).toBeVisible();
  await expect(menu.getByRole("combobox", { name: "搜索命令" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(page.getByRole("region", { name: "操作提示", exact: true }).getByRole("button", { name: text })).toBeVisible();
  await expect(viewport.getByText(text)).toHaveCount(0);
});

test("冷启动与后续 PWA 错误在历史弹窗内分别保留和关闭", async ({ page, workstation }) => {
  const url = `${workstation.origin}/?new&history`;
  await installTestLaunchQueue(page);
  await page.goto(`${url}&pwa-notice=share-invalid`);
  const history = page.getByRole("dialog", { name: "本机历史", exact: true });
  const notices = history.getByRole("region", { name: "操作提示", exact: true });
  const notice = (text: string) => notices.locator(".workspace-notice")
    .filter({ has: page.getByRole("status").filter({ hasText: text }) });
  const invalid = notice("无法接收分享。可在工作台粘贴文字或选择文件。");
  const changed = notice("通知的工作机绑定已变化或当前无法核对。请重新选择目标。");
  const search = history.getByRole("searchbox", { name: "历史关键词" });
  await expect(invalid).toBeVisible();
  await expect(page.locator("#windrose-pwa-notice")).toHaveCount(0);
  await expect(search).toBeFocused();

  await page.evaluate(targetURL => {
    window.dispatchEvent(new CustomEvent("windrose-test-launch", { detail: targetURL }));
    window.dispatchEvent(new CustomEvent("windrose-test-launch", { detail: targetURL }));
  }, `${url}&pwa-notice=target-changed`);
  await expect(invalid).toBeVisible();
  await expect(changed).toHaveCount(1);
  await invalid.getByRole("button", { name: "关闭提示", exact: true }).click();
  await expect(invalid).toHaveCount(0);
  await expect(changed).toBeVisible();
  await expect(search).toBeFocused();

  await changed.getByRole("button", { name: "关闭提示", exact: true }).click();
  await expect(changed).toHaveCount(0);
  await expect(history).toBeVisible();
  await expect(search).toBeFocused();
});

test("交接材料复制失败后仍可手动复制", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "交接复制提示");
  await denyClipboard(page);
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(".assignment").getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "复制整段交接材料" }).click();
  await expect(page.getByRole("alert")).toContainText("剪贴板不可用，请手动复制下方材料");
  const material = page.getByRole("textbox", { name: "手动复制的交接材料" });
  await expect(material).toHaveValue(/测试结果 1/u);
  await expect(page.getByRole("button", { name: "关闭提示" })).toHaveCount(0);
  await page.getByRole("button", { name: "关闭手动复制" }).click();
  await expect(material).toHaveCount(0);
});

test.extend({ assistantEnabled: true, noProjects: true })(
  "同 ID 切换为助理后清除旧项目偏好编辑状态，保存时明确目标类型", async ({ page, workstation }) => {
    const id = "@windrose-assistant";
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      const data = await response.json();
      data.projects = [{ id, name: "旧普通项目" }];
      delete data.assistant;
      await route.fulfill({ response, json: data });
    });
    await page.route(`**/api/tools/${toolId}/status?**`, route => route.fulfill({ json: {
      tool: { id: toolId, name: "测试工具", available: true }, sections: [], preferences: {},
    } }));
    await page.route("**/api/tool-options?**", route => route.fulfill({ json: { model: null, reasoning: null, extras: [] } }));
    await page.goto(workstation.origin + "/?tools");
    const preferences = page.locator("#tool-dispatch-preferences");
    const edit = preferences.getByRole("button", { name: "编辑默认设置" });
    const timeout = preferences.getByRole("spinbutton");
    await edit.click();
    await timeout.fill("123");
    await page.unroute("**/api/bootstrap");
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByRole("combobox", { name: "项目", exact: true }).locator("option:checked")).toHaveText("个人助理");
    await expect(edit).toBeVisible();
    await edit.click();
    await expect(timeout).toHaveValue("");
    await timeout.fill("2500");
    const saved = page.waitForResponse(response => new URL(response.url()).pathname === `/api/tools/${toolId}/preferences`);
    await preferences.getByRole("button", { name: "保存默认设置" }).click();
    const response = await saved;
    expect(response.request().postDataJSON()).toMatchObject({ kind: "assistant", projectId: id, timeoutMs: 2500 });
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ preferences: { timeoutMs: 2500 } });
  },
);

test("保存工具默认设置失败在设置区域提示并保留输入", async ({ page, workstation }) => {
  const { origin } = workstation;
  let statusFails = false;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.projects.push({ ...data.projects[0], id: "other-project", name: "另一项目" });
    await route.fulfill({ response, json: data });
  });
  await page.route(`**/api/tools/${toolId}/status?**`, route => route.fulfill(statusFails &&
    new URL(route.request().url()).searchParams.get("projectId") === projectId
    ? { status: 503, json: { error: "工作机状态读取失败" } } : { json: {
    tool: { id: toolId, name: "测试工具", available: true },
    checkedAt: new Date().toISOString(), sections: [], preferences: {},
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: null, reasoning: null, extras: [],
  } }));
  await page.route(`**/api/tools/${toolId}/preferences`, route =>
    route.fulfill({ status: 422, json: { error: "工作机拒绝保存当前设置" } }));
  await page.goto(`${origin}/?tools`);
  const preferences = page.locator("#tool-dispatch-preferences");
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  const timeout = preferences.getByRole("spinbutton");
  await timeout.fill("2500");
  await preferences.getByRole("button", { name: "保存默认设置" }).click();
  await expect(preferences.getByRole("alert")).toHaveText("工作机拒绝保存当前设置");
  await expect(timeout).toHaveValue("2500");
  await expect(page.getByRole("button", { name: "关闭提示" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption("other-project");
  const originalError = page.getByRole("alert").filter({ hasText: "浏览器测试项目 · 测试工具" });
  await expect(originalError).toBeVisible();
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await preferences.getByRole("button", { name: "取消", exact: true }).click();
  await expect(originalError).toBeVisible();
  statusFails = true;
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await expect(preferences).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "工作机状态读取失败" })).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "工作机拒绝保存当前设置" })).toBeVisible();
  statusFails = false;
  await page.getByRole("button", { name: "刷新状态" }).click();
  await expect(preferences.getByRole("alert")).toHaveText("工作机拒绝保存当前设置");
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await preferences.getByRole("button", { name: "取消", exact: true }).click();
  await expect(preferences.getByRole("alert")).toHaveCount(0);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption("other-project");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await preferences.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await expect(timeout).toHaveValue("");
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption("other-project");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await timeout.fill("2500");
  await preferences.getByRole("button", { name: "保存默认设置" }).click();
  await expect(preferences.getByRole("alert")).toHaveText("工作机拒绝保存当前设置");
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption("other-project");
  await expect(preferences.getByRole("alert")).toHaveCount(0);
  await expect(page.getByRole("alert")).toContainText("浏览器测试项目 · 测试工具");
});

test("工具设置待核对请求在任务页重试失败时显示错误", async ({ page, workstation }) => {
  const { origin } = workstation;
  let failures = 0;
  await page.route(`**/api/tools/${toolId}/preferences`, route => {
    failures++;
    return route.fulfill(failures === 1 ? { status: 503, json: { error: "暂时无法保存" } }
      : { status: 422, json: { error: "重试后仍被拒绝" } });
  });
  await page.goto(`${origin}/?tools`);
  const preferences = page.locator("#tool-dispatch-preferences");
  await preferences.getByRole("button", { name: "编辑默认设置" }).click();
  await preferences.getByRole("spinbutton").fill("2500");
  await preferences.getByRole("button", { name: "保存默认设置" }).click();
  await expect(page.getByRole("region", { name: "待核对提交" })).toBeVisible();
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await pending.getByRole("button", { name: "重试原请求" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "重试后仍被拒绝" })).toBeVisible();
  await expect(pending).toHaveCount(0);
});

test("保存项目和名称失败时提示留在各自表单", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/project-management/projects", route =>
    route.fulfill({ status: 422, json: { error: "不能登记这个目录" } }));
  await page.route(`**/api/project-management/projects/${projectId}`, route =>
    route.fulfill({ status: 422, json: { error: "不能使用这个名称" } }));
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "项目管理", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "项目管理", exact: true });
  await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
  const add = dialog.getByRole("region", { name: "添加项目", exact: true });
  const cwd = add.getByRole("textbox", { name: "工作目录" });
  await cwd.fill("/some-project");
  await add.getByRole("button", { name: "保存项目", exact: true }).click();
  await expect(add.getByRole("alert")).toHaveText("不能登记这个目录");
  await expect(cwd).toHaveValue("/some-project");
  await add.getByRole("button", { name: "取消", exact: true }).click();

  await dialog.getByRole("button", { name: "改名", exact: true }).click();
  const rename = dialog.locator("form.project-rename");
  await rename.getByRole("textbox", { name: "新名称" }).fill("新项目名");
  await rename.getByRole("button", { name: "保存名称", exact: true }).click();
  await expect(rename.getByRole("alert")).toHaveText("不能使用这个名称");
  await expect(rename.getByRole("textbox", { name: "新名称" })).toHaveValue("新项目名");
});

test("普通项目同卷设备号变化免确认，异卷须确认主目录", async ({ page, workstation, request }) => {
  test.skip(process.platform !== "darwin", "仅 macOS 支持卷身份核验");
  const { databasePath, origin } = workstation;
  const root = await realpath(dirname(databasePath));
  const cwd = join(root, "managed");
  const extra = join(root, "shared");
  await Promise.all([mkdir(cwd), mkdir(extra)]);
  const created = await request.post(`${origin}/api/project-management/projects`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { cwd, name: "卷核验项目", additionalDirectories: [extra] },
  });
  expect(created.status()).toBe(201);
  const { projectId } = await created.json();
  using db = new DatabaseSync(databasePath);
  const read = () => db.prepare("SELECT directory_identity,volume_uuid,additional_directories FROM project_registrations WHERE id=?").get(projectId)!;
  const original = read();
  test.skip(!original.volume_uuid, "当前文件系统未提供卷 UUID");
  const stale = String(original.directory_identity).replace(/^\d+/, device => String(BigInt(device) + 1n));
  db.prepare("UPDATE project_registrations SET directory_identity=? WHERE id=?").run(stale, projectId);
  const open = async () => {
    await page.goto(`${origin}/?new`);
    await page.getByRole("button", { name: "项目管理", exact: true }).click();
  };
  const row = page.locator(".project-list > li").filter({ hasText: "卷核验项目" });
  const confirm = row.getByRole("button", { name: "确认原目录" });
  await open();
  await expect(row).toBeVisible();
  await expect(confirm).toHaveCount(0);
  expect(read().directory_identity).toBe(stale);
  db.prepare("UPDATE project_registrations SET directory_identity=?,volume_uuid=? WHERE id=?")
    .run(original.directory_identity, randomUUID().replaceAll("-", ""), projectId);
  await open();
  await expect(row.getByText(/项目主目录所在卷已变化/)).toBeVisible();
  page.once("dialog", prompt => prompt.accept());
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  expect(read()).toEqual(original);
});

test("在项目管理中登记、编辑和清空额外目录", async ({ page, workstation }) => {
  const root = await realpath(dirname(workstation.databasePath));
  const [cwd, shared, docs] = ["managed", "shared with spaces", "docs"].map(name => join(root, name));
  await Promise.all([cwd, shared, docs].map(path => mkdir(path)));
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("button", { name: "项目管理", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "项目管理", exact: true });
  await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
  const add = dialog.getByRole("region", { name: "添加项目", exact: true });
  await add.getByRole("textbox", { name: "工作目录" }).fill(cwd);
  await add.getByRole("textbox", { name: "项目名称" }).fill("多目录项目");
  await add.getByRole("textbox", { name: "额外目录" }).fill(`${shared}\n\n${docs}`);
  await add.getByRole("button", { name: "保存项目", exact: true }).click();

  const row = dialog.locator(".project-list > li").filter({ hasText: "多目录项目" });
  const directories = row.getByRole("list", { name: "额外目录" });
  await expect(directories.getByRole("listitem")).toHaveText([shared, docs]);
  await row.getByRole("button", { name: "编辑额外目录" }).click();
  const editor = row.getByRole("textbox", { name: "额外目录" });
  await expect(editor).toHaveValue(`${shared}\n${docs}`);
  await editor.fill(docs);
  await row.getByRole("button", { name: "保存额外目录" }).click();
  await expect(directories.getByRole("listitem")).toHaveText([docs]);

  await row.getByRole("button", { name: "编辑额外目录" }).click();
  await editor.fill("");
  await row.getByRole("button", { name: "保存额外目录" }).click();
  await expect(directories).toHaveCount(0);
  await expect(row.getByText(cwd, { exact: true })).toBeVisible();
});

test("iOS 主屏幕模式为页头和抽屉留出顶部空间", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 390, height: 844 });
  const shell = page.locator(".workspace-shell");
  await page.goto(origin);
  await expect(shell).toHaveCSS("padding-top", "0px");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute("content", "black");

  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await page.reload();
  await expect(shell).toHaveCSS("padding-top", "24px");
  const menu = page.getByRole("button", { name: "工作台菜单" });
  await expect(menu).toHaveCSS("min-height", "38px");
  await menu.click();
  await expect(page.getByRole("complementary", { name: "任务侧栏" })).toHaveCSS("top", "24px");

  const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
  await page.goto(`${origin}/?task=${taskId}`);
  const header = page.locator(".task-workspace .workspace-topbar");
  const surface = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.background = "var(--surface)";
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  });
  await expect(header).toHaveCSS("background-color", surface);
  await expect(header.getByRole("link", { name: /总览/ })).toHaveCSS("min-height", "38px");
  const scroller = page.locator(".task-workspace .workspace-scroll");
  await expect.poll(() => scroller.evaluate(view => view.scrollHeight - view.clientHeight)).toBeGreaterThan(0);
  await scroller.evaluate(view => { view.scrollTop = view.scrollHeight; });
  expect((await header.boundingBox())?.y).toBe(24);

  const notification = header.locator("summary");
  await expect(notification).toHaveCSS("min-height", "38px");
  await notification.click();
  await expect(header.locator("details")).toHaveAttribute("open", "");
});

test("任务页头在窄屏保留两行标题、项目、工作机和通知入口", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const objective = "核对长任务标题与工作机入口的布局".repeat(8);
  const taskId = await createDeliveredTask(origin, request, objective);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const header = page.locator(".task-workspace .workspace-topbar");
  const heading = header.getByRole("heading", { name: objective, exact: true });
  const context = header.locator(".workspace-task-context");
  const badge = header.getByText("已交付", { exact: true });
  const notification = header.locator("summary[aria-label='工作机通知']");
  await expect(context).toContainText("浏览器测试项目");
  await expect(context).toContainText("本机工作台");
  await expect(notification.locator("svg")).toHaveCount(1);
  await expect(heading).toHaveAttribute("title", objective);
  const titleLines = () => heading.evaluate(element =>
    Math.round(element.getBoundingClientRect().height / parseFloat(getComputedStyle(element).lineHeight)));
  await expect.poll(titleLines).toBe(2);

  const mobileHeading = (await heading.boundingBox())!;
  const mobileContext = (await context.boundingBox())!;
  const mobileNotification = (await notification.boundingBox())!;
  expect(mobileNotification.y + mobileNotification.height).toBeLessThanOrEqual(mobileHeading.y);
  expect(mobileHeading.y + mobileHeading.height).toBeLessThanOrEqual(mobileContext.y);
  await notification.click();
  await expect(header.getByText("工作机已暂停推送，仍可撤销已有设备。", { exact: true })).toBeVisible();
  const panel = (await header.locator(".pwa-notification-panel").boundingBox())!;
  expect(panel.x).toBeGreaterThanOrEqual(0);
  expect(panel.x + panel.width).toBeLessThanOrEqual(320);

  await notification.click();
  await page.setViewportSize({ width: 1280, height: 800 });
  const desktopHeading = (await heading.boundingBox())!;
  const desktopBadge = (await badge.boundingBox())!;
  const desktopNotification = (await notification.boundingBox())!;
  expect(desktopHeading.x + desktopHeading.width).toBeLessThan(desktopBadge.x);
  expect(desktopBadge.x + desktopBadge.width).toBeLessThan(desktopNotification.x);
});

test("iOS 输入聚焦后工作区跟随键盘造成的视口偏移", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  const taskId = await createDeliveredTask(origin, request, "键盘布局测试");
  await page.goto(`${origin}/?task=${taskId}`);
  const instruction = input(page);
  await instruction.fill("键盘打开时继续输入");
  await expect(instruction).toBeFocused();
  await expect(instruction).toHaveCSS("font-size", "16px");

  const edges = () => page.evaluate(() => {
    const workspace = document.querySelector(".workspace-shell")!.getBoundingClientRect();
    const composer = document.querySelector(".task-workspace .composer-dock")!.getBoundingClientRect();
    return { top: workspace.top, bottom: workspace.bottom, composerBottom: composer.bottom };
  });

  await setVisualViewport(page, "resize", 490, 0);
  await expect.poll(edges).toEqual({ top: 0, bottom: 490, composerBottom: 490 });
  await setVisualViewport(page, "scroll", 490, 160);
  await expect.poll(edges, { timeout: 1500 }).toEqual({ top: 160, bottom: 650, composerBottom: 650 });
  await expect(instruction).toBeFocused();
  await expect(input(page)).toHaveText("键盘打开时继续输入");

  await page.getByRole("button", { name: "任务列表", exact: true }).click();
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  const search = sidebar.getByRole("searchbox", { name: "筛选最近任务" });
  await search.focus();
  await expect(search).toHaveCSS("font-size", "16px");
  await expect.poll(async () => {
    const box = await sidebar.boundingBox();
    return box && [box.y, box.y + box.height];
  }).toEqual([184, 650]);
  await search.blur();

  await setVisualViewport(page, "resize", 844, 0);
  await expect.poll(edges).toEqual({ top: 0, bottom: 844, composerBottom: 844 });

  await setVisualViewport(page, "resize", 420, 80, 1.5);
  await expect.poll(edges).toEqual({ top: 0, bottom: 844, composerBottom: 844 });
});

for (const { label, width, height, keyboardOffset } of [
  { label: "桌面", width: 1280, height: 800, keyboardOffset: 0 },
  { label: "手机键盘弹起", width: 390, height: 844, keyboardOffset: 160 },
]) {
  test.describe(label, () => {
    test.use({ viewport: { width, height }, isMobile: Boolean(keyboardOffset), hasTouch: Boolean(keyboardOffset) });

    test("聊天顶部和原底部提示合并，保留阅读位置和输入焦点", async ({ page, request, workstation }) => {
      const { origin } = workstation;
      const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
      if (keyboardOffset) await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
      const initialSnapshot = await readTaskSnapshot(origin, taskId);
      const events = await mockTaskEvents(page, taskId, () => initialSnapshot);
      await page.goto(`${origin}/?task=${taskId}`);
      const instruction = input(page);
      const sendMessage = send(page);
      const viewport = page.locator(".task-workspace .workspace-scroll");
      const notices = page.getByRole("region", { name: "操作提示", exact: true });
      const pending = notices.getByRole("region", { name: "待恢复派发", exact: true });
      const syncFailure = notices.getByRole("alert").filter({ hasText: "同步失败" });

      await page.route(`**/api/tasks/${taskId}/assignments`, route => route.fulfill({
        status: 400, json: { error: "模拟派发拒绝", errorCode: "DISPATCH_REJECTED" },
      }));
      await chooseSessionMode(page, "new");
      await instruction.fill("待恢复的原底部派发");
      await sendMessage.click();
      await expect(pending).toBeVisible();
      await expect(viewport.getByText("模拟派发拒绝")).toHaveCount(0);
      await expect(page.locator(".composer-dock").getByText("模拟派发拒绝")).toHaveCount(0);
      await instruction.fill("键盘打开时保留新输入");
      if (keyboardOffset) {
        await setVisualViewport(page, "resize", 490, 0);
        await setVisualViewport(page, "scroll", 490, keyboardOffset);
        await expect(page.locator(".workspace-shell")).toHaveCSS("height", "490px");
      }
      const readingPosition = 200;
      await viewport.evaluate(async (element, { touch, top }) => {
        // Let the keyboard resize and MessageScroller's resize callback finish.
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        // A synthetic gesture signals user intent but does not scroll the browser.
        element.dispatchEvent(touch ? new Event("touchmove", { bubbles: true })
          : new WheelEvent("wheel", { bubbles: true, deltaY: top - element.scrollTop }));
        element.scrollTop = top;
        await new Promise(requestAnimationFrame);
      }, { touch: Boolean(keyboardOffset), top: readingPosition });
      expect(await viewport.evaluate(element => element.scrollTop)).toBe(readingPosition);
      const before = await sendMessage.boundingBox();

      await page.route(url => url.pathname === `/api/tasks/${taskId}`, route => route.abort("connectionreset"));
      await events.waitForConnection();
      await events.push({ ...initialSnapshot, version: `${initialSnapshot.version}-fail` });
      await expect(syncFailure).toBeVisible();
      await expect(pending).toBeVisible();
      await expect(instruction).toBeFocused();
      await expect(instruction).toHaveText("键盘打开时保留新输入");
      await expect(sendMessage).toBeEnabled();
      expect(await sendMessage.boundingBox()).toEqual(before);
      expect(await viewport.evaluate(element => element.scrollTop)).toBe(readingPosition);
      await sendMessage.click({ trial: true });

      await openPendingNotice(page, "待恢复派发");
      const restore = pending.getByRole("button", { name: "取回派发草稿" });
      await restore.click({ trial: true });
      const popup = (await notices.boundingBox())!;
      expect(popup.y).toBeGreaterThanOrEqual(keyboardOffset);
      expect(popup.y + popup.height).toBeLessThan(before!.y);
      expect(popup.x + popup.width).toBeLessThanOrEqual(width);
      await expect(notices).toHaveCSS("overflow-y", "auto");
      expect(await viewport.evaluate(element => element.scrollTop)).toBe(readingPosition);

      await restore.focus();
      const noticeScroll = await notices.evaluate(element => element.scrollTop);
      await page.keyboard.press("Control+k");
      const menu = page.getByRole("dialog", { name: "命令菜单", exact: true });
      const modalNotices = menu.getByRole("region", { name: "操作提示", exact: true });
      await expect(modalNotices.getByRole("button", { name: "取回派发草稿" })).toBeVisible();
      const search = menu.getByRole("combobox", { name: "搜索命令" });
      await expect(search).toBeFocused();
      await search.click({ trial: true });
      await menu.getByRole("option", { name: /键盘快捷键/ }).click({ trial: true, timeout: 5000 });
      const modalPopup = (await modalNotices.boundingBox())!;
      expect(modalPopup.y).toBeGreaterThanOrEqual(keyboardOffset);
      expect(modalPopup.y + modalPopup.height).toBeLessThanOrEqual(keyboardOffset ? keyboardOffset + 490 : height);

      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await expect(restore).toBeFocused();
      expect(await notices.evaluate(element => element.scrollTop)).toBe(noticeScroll);
      expect(await viewport.evaluate(element => element.scrollTop)).toBe(readingPosition);

      if (keyboardOffset) {
        await page.getByRole("button", { name: "任务列表", exact: true }).click();
        const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
        await sidebar.getByRole("button", { name: "本机历史", exact: true }).click();
        const history = page.getByRole("dialog", { name: "本机历史", exact: true });
        await expect(history.getByRole("region", { name: "待恢复派发", exact: true })).toBeVisible();
        await history.getByRole("button", { name: "关闭历史", exact: true }).click({ trial: true });
        await history.getByRole("button", { name: "搜索", exact: true }).click({ trial: true });
        await history.getByRole("button", { name: "关闭历史", exact: true }).click();
        await expect(history).toBeHidden();
      }
    });
  });
}

for (const name of ["本机历史", "项目管理"]) {
  test(`iOS 键盘打开时${name}的操作留在可视视口`, async ({ page, workstation }) => {
    const { origin } = workstation;
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
    await page.goto(`${origin}/?new`);
    await page.getByRole("button", { name: "任务列表", exact: true }).click();
    await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("button", { name, exact: true }).click();
    const dialog = page.getByRole("dialog", { name, exact: true });
    const history = name === "本机历史";
    if (!history) await dialog.getByRole("button", { name: "添加项目", exact: true }).click();
    const field = history ? dialog.getByRole("searchbox", { name: "历史关键词" })
      : dialog.getByRole("textbox", { name: "工作目录" });
    await expect(field).toBeFocused();

    const action = history ? dialog.getByRole("button", { name: "下一页", exact: true })
      : dialog.getByRole("button", { name: "保存项目", exact: true });
    const layout = () => action.evaluate(control => {
      const box = control.closest("dialog")!.getBoundingClientRect();
      const action = control.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, actionFits: action.top >= box.top && action.bottom <= box.bottom };
    });
    await expect.poll(layout).toEqual({ top: 0, bottom: 844, actionFits: true });
    await setVisualViewport(page, "resize", 490, 0);
    await expect.poll(layout).toEqual({ top: 0, bottom: 490, actionFits: true });

    await page.evaluate(() => {
      document.body.style.minHeight = "1500px";
      window.scrollTo(0, 90);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(90);
    await setVisualViewport(page, "scroll", 490, 160);
    await expect.poll(layout).toEqual({ top: 160, bottom: 650, actionFits: true });
    await expect(field).toBeFocused();

    await page.evaluate(() => window.scrollTo(0, 0));
    await setVisualViewport(page, "resize", 844, 0);
    await expect.poll(layout).toEqual({ top: 0, bottom: 844, actionFits: true });
  });
}

test("视口事件按帧合并，页面滚动后浮层仍贴合锚点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 390, height: 844 });
  const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: { model: null, reasoning: null } }));
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(input(page)).toBeVisible();
  const layoutReads = await page.evaluate(async () => {
    const viewport = window.visualViewport!;
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!.get!;
    let reads = 0;
    let height = 490;
    Object.defineProperty(document.documentElement, "clientHeight", {
      configurable: true, get() { reads++; return clientHeight.call(this); },
    });
    Object.defineProperties(viewport, {
      height: { configurable: true, get: () => height },
      offsetTop: { configurable: true, value: 0 },
      pageTop: { configurable: true, get: () => window.scrollY },
    });
    document.body.style.minHeight = "1500px";
    try {
      for (let i = 0; i < 120; i++) {
        height = i % 2 === 0 ? 491 : 490;
        viewport.dispatchEvent(new Event("resize"));
      }
      const synchronous = reads;
      await new Promise(resolve => requestAnimationFrame(resolve));
      return { synchronous, inFrame: reads - synchronous };
    } finally {
      Reflect.deleteProperty(document.documentElement, "clientHeight");
    }
  });
  expect(layoutReads).toEqual({ synchronous: 0, inFrame: 1 });
  await expect(page.locator(".workspace-shell")).toHaveCSS("height", "490px");
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  await expect(page.getByRole("group", { name: "模型与推理设置" })).toBeVisible();
  const edges = () => page.evaluate(() => ({
    scroll: window.scrollY,
    shellTop: document.querySelector(".workspace-shell")!.getBoundingClientRect().top,
    gap: Math.min(document.querySelector(".model-picker-toggle")!.getBoundingClientRect().top,
      document.querySelector(".instruction-editor-control")!.getBoundingClientRect().top) -
      document.querySelector(".model-picker-panel")!.getBoundingClientRect().bottom,
  }));
  await expect.poll(edges).toEqual({ scroll: 0, shellTop: 0, gap: 6 });
  await page.evaluate(() => window.scrollTo(0, 120));
  await expect.poll(edges).toEqual({ scroll: 120, shellTop: 0, gap: 6 });
});

test("用量浮层随工作台加载，不单独请求可失败的脚本", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "查看本轮信息");
  let usageRequests = 0;
  await page.route(/\/assets\/message-usage-[^/]+\.js$/, route => {
    usageRequests++;
    return route.abort();
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "本轮信息", exact: true }).click();
  const usage = page.getByRole("dialog", { name: "本轮信息" });
  await expect(usage).toBeVisible();
  await expect(input(page)).toBeVisible();
  expect(usageRequests).toBe(0);
  // Hover popovers share the dropdown menu surface.
  const surface = (element: Element) => {
    const style = getComputedStyle(element);
    return [style.backgroundColor, style.borderRadius, style.boxShadow];
  };
  const usageSurface = await usage.evaluate(surface);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "更多", exact: true }).first().click();
  expect(await page.getByRole("menu").evaluate(surface)).toEqual(usageSurface);
});

test("长指令默认折叠，可展开收起", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const instruction = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 行指令`).join("\n");
  const taskId = await createDeliveredTask(origin, request, instruction);
  await page.goto(`${origin}/?task=${taskId}`);
  const bubble = page.locator(".message-user .instruction").first();
  const toggle = page.locator(".message-user").first().getByRole("button", { name: "展开" });
  await expect(toggle).toBeVisible();
  const folded = await bubble.evaluate(element => element.clientHeight);
  await toggle.click();
  await expect.poll(() => bubble.evaluate(element => element.clientHeight)).toBeGreaterThan(folded);
  await page.locator(".message-user").first().getByRole("button", { name: "收起" }).click();
  await expect(toggle).toBeVisible();
});

const touchLayoutTest = test.extend({ hasTouch: true });
touchLayoutTest("窄屏取回缺少截图的草稿后仍可点击派发选项", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const taskId = await createDeliveredTask(origin, request, "恢复截图草稿布局");
  const instruction = "固定材料复审失败";
  const assignmentId = await addRound(origin, request, taskId, { instruction }, "failed");
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(`INSERT INTO input_images (id, project_id, name, mime_type, byte_length, expires_at, assignment_id)
      VALUES (?, ?, 'screen.png', 'image/png', 1, ?, ?)`).run(randomUUID(), projectId, Date.now() + 60_000, assignmentId);
  } finally {
    db.close();
  }
  await page.setViewportSize({ width: 280, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "取回派发草稿", exact: true }).click();
  await expect(input(page)).toHaveText(instruction);
  const textOnly = page.getByRole("button", { name: "改为纯文字派发" });
  await expect(textOnly).toBeVisible();
  const options = page.getByRole("button", { name: "派发选项", exact: true });
  const panel = page.getByRole("group", { name: "派发选项" });
  for (const width of [280, 300, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const optionBox = (await options.boundingBox())!;
    const textOnlyBox = (await textOnly.boundingBox())!;
    const overlap = optionBox.x < textOnlyBox.x + textOnlyBox.width &&
      textOnlyBox.x < optionBox.x + optionBox.width &&
      optionBox.y < textOnlyBox.y + textOnlyBox.height &&
      textOnlyBox.y < optionBox.y + optionBox.height;
    expect(overlap).toBe(false);
    await options.click();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
  await textOnly.click();
  await expect(textOnly).toBeHidden();
});

test("桌面侧栏在分隔线右侧调宽并放行组合键", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${origin}/?new`);
  const handle = page.getByRole("separator", { name: "调整任务侧栏宽度" });
  const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
  await expect(handle).toHaveAttribute("aria-valuenow", "264");
  const sidebarBounds = (await sidebar.boundingBox())!;
  const handleBounds = (await handle.boundingBox())!;
  expect(handleBounds.x).toBe(sidebarBounds.x + sidebarBounds.width);

  // A new task focuses its input once the composer has loaded.
  await expect(input(page)).toBeFocused();
  await handle.focus();
  for (const key of ["Alt+ArrowLeft", "Control+ArrowLeft", "Meta+ArrowLeft", "Shift+ArrowLeft"]) {
    await page.keyboard.press(key);
    await expect(handle).toHaveAttribute("aria-valuenow", "264");
  }
  await page.keyboard.press("ArrowRight");
  await expect(handle).toHaveAttribute("aria-valuenow", "280");
});

for (const width of [320, 390, 768, 1280]) {
  const layoutTest = width <= 390 ? touchLayoutTest : test;
  layoutTest(`在 ${width}px 打开派发浮层时保持输入、提交和阅读位置`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    await page.setViewportSize({ width, height: 800 });
    const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
    const pendingModel = Promise.withResolvers<void>();
    const pendingFiles = Promise.withResolvers<void>();
    const { fileReferenceBinding } = await (await request.get(`${origin}/api/projects/${projectId}/files`)).json();
    let firstModelRequest = true;
    await page.route("**/api/tool-options?**", async route => {
      if (new URL(route.request().url()).searchParams.has("prefetch")) {
        return route.fulfill({ status: 503, json: { error: "后台预取不可用" } });
      }
      if (firstModelRequest) {
        firstModelRequest = false;
        await pendingModel.promise;
        return route.fulfill({ status: 422, json: { error: "模型选项测试错误" } });
      }
      return route.fulfill({ json: {
        model: { currentValue: "default", choices: [{ value: "requested", label: "测试模型" }] },
        reasoning: { currentValue: "normal", choices: [{ value: "high", label: "高" }] },
        extras: [{ id: "fast-mode", currentValue: "off", choices: [
          { value: "off", label: "普通" }, { value: "fast", label: "快速" },
        ] }],
      } });
    });
    await page.route("**/api/projects/*/files?**", async route => {
      await pendingFiles.promise;
      return route.fulfill({ json: {
        fileReferenceBinding,
        entries: Array.from({ length: 36 }, (_, index) => ({ kind: "file", path: `src/file-${index}.ts` })),
      } });
    });
    await page.goto(`${origin}/?task=${taskId}`);
    const instruction = input(page);
    const draft = "请检查这里的实现";
    await instruction.fill(draft);
    await instruction.evaluate(element => {
      const text = element.querySelector("[data-lexical-text]")!.firstChild!;
      element.ownerDocument.getSelection()!.setBaseAndExtent(text, 3, text, 5);
    });
    const records = page.getByRole("region", { name: "派发记录" });
    const scroll = records.locator("xpath=ancestor::div[contains(@class,'workspace-scroll')]");
    // Complete Markdown layout before measuring the position held by the composer popovers.
    await expect(records.locator(".message-markdown p")).toContainText("用于核对阅读位置的第 1 行");
    await scroll.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await scroll.evaluate(element => { element.scrollTop = Math.round(element.scrollHeight / 2); });
    const measure = () => page.evaluate(() => {
      const rect = (selector: string) => {
        const box = document.querySelector(selector)!.getBoundingClientRect();
        return [box.x, box.y, box.width, box.height].map(value => Math.round(value * 10) / 10);
      };
      return {
        instruction: rect(".instruction-editor-control"),
        submit: rect("#dispatch .send-button"),
        readingAnchor: rect(".assignment .message-markdown").slice(0, 2),
        scroll: document.querySelector(".workspace-scroll")!.scrollTop,
        pageScroll: window.scrollY,
      };
    });
    const baseline = await measure();
    expect(baseline.scroll).toBeGreaterThan(0);
    expect(baseline.instruction[3]).toBeLessThanOrEqual(54);
    const measureToolbar = () => page.locator(".composer-toolbar").evaluate(element => {
      const bar = element.getBoundingClientRect();
      const controls = [...element.querySelectorAll("button, select")].map(control => control.getBoundingClientRect());
      const add = element.querySelector(".prompt-add")!.getBoundingClientRect();
      const submit = element.querySelector(".send-button")!.getBoundingClientRect();
      return {
        height: bar.height,
        panelWidth: element.closest(".dispatch-form")!.clientWidth,
        rows: new Set(controls.map(control => control.top)).size,
        fits: controls.every(control => control.left >= bar.left && control.right <= bar.right),
        shortest: Math.min(...controls.map(control => control.height)),
        aligned: add.top === submit.top && add.left < submit.left,
      };
    });
    const toolbar = await measureToolbar();
    expect(toolbar).toMatchObject({ fits: true, aligned: true });
    expect(toolbar.rows).toBe(toolbar.panelWidth > 350 ? 1 : 2);
    expect(toolbar.height).toBeLessThanOrEqual(toolbar.panelWidth > 350 ? 57 : 106);
    expect(toolbar.shortest).toBeGreaterThanOrEqual(width <= 390 ? 38 : 34);
    const toolPicker = page.getByRole("group", { name: "派发工具栏" }).getByRole("combobox", { name: "执行工具", exact: true });
    const toolPickerSize = width <= 390 ? 38 : 34;
    await expect(toolPicker).toHaveCSS("width", `${toolPickerSize}px`);
    await expect(toolPicker).toHaveCSS("height", `${toolPickerSize}px`);
    await expect(page.locator(".composer-tool-initial")).toBeVisible();
    await toolPicker.click();
    const toolOption = page.getByRole("option", { name: "测试工具", selected: true });
    await expect(toolOption).toContainText("测试工具");
    const optionBounds = await toolOption.boundingBox();
    expect(optionBounds?.width).toBeGreaterThanOrEqual(toolPickerSize);
    expect(optionBounds?.height).toBeGreaterThanOrEqual(toolPickerSize);
    await page.keyboard.press("Escape");
    await expect(toolOption).toBeHidden();
    await expect(send(page)).toHaveText("");
    await expect(send(page).locator("svg")).toHaveCount(1);
    await expect(instruction).toHaveAttribute("data-slot", "input-group-control");
    await expect(send(page)).toHaveAttribute("data-slot", "button");
    const stable = async () => { expect(await measure()).toEqual(baseline); };

    const model = page.getByRole("button", { name: /^模型与推理/ });
    const modelPanel = page.getByRole("group", { name: "模型与推理设置" });
    const modelOpensAbove = async () => {
      const panel = await modelPanel.boundingBox();
      const trigger = await model.boundingBox();
      const textarea = await instruction.boundingBox();
      expect(panel!.y + panel!.height).toBeLessThan(trigger!.y);
      expect(panel!.y + panel!.height).toBeLessThanOrEqual(textarea!.y);
    };
    await model.click();
    try {
      await expect(page.getByText("正在读取可用选项…", { exact: true })).toBeVisible();
      await modelOpensAbove();
      await stable();
    } finally {
      pendingModel.resolve();
    }
    await expect(page.getByText("模型选项测试错误", { exact: true })).toBeVisible();
    await stable();
    await page.getByRole("button", { name: "重试", exact: true }).click();
    await expect(page.getByRole("combobox", { name: "模型", exact: true })).toBeVisible();
    await modelOpensAbove();
    await stable();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("combobox", { name: "模型", exact: true })).toBeHidden();
    await expect(model).toBeFocused();
    await stable();

    const options = page.getByRole("button", { name: "派发选项" });
    const optionsPanel = page.getByRole("group", { name: "派发选项" });
    await options.click();
    await expect(optionsPanel.getByRole("checkbox", { name: "保留文本草稿" })).toBeVisible();
    await stable();
    await page.keyboard.press("Escape");
    await expect(optionsPanel).toBeHidden();
    await expect(options).toBeFocused();

    const add = page.getByRole("button", { name: "添加输入", exact: true });
    const reference = page.getByRole("menuitem", { name: "引用文件", exact: true });
    await add.focus();
    await add.press("Enter");
    await expect(reference).toBeVisible();
    await stable();
    await page.keyboard.press("Escape");
    await expect(reference).toBeHidden();
    await expect(add).toBeFocused();
    await stable();

    await add.click();
    await reference.click();
    const candidates = page.getByRole("listbox", { name: "文件候选" });
    try {
      await expect(page.getByText("正在读取文件…", { exact: true })).toBeVisible();
      await stable();
    } finally {
      pendingFiles.resolve();
    }
    await expect(candidates.getByRole("option", { name: "src/file-35.ts" })).toBeAttached();
    await expect(input(page)).toHaveText(draft);
    await stable();
    await page.keyboard.press("Escape");
    await expect(candidates).toBeHidden();
    await expect(input(page)).toHaveText(draft);
    await expect.poll(() => instruction.evaluate(element => element.ownerDocument.getSelection()?.toString())).toBe("这里");
    await stable();

    if (width === 390) {
      await add.click();
      await reference.click();
      await candidates.getByRole("option", { name: "src/file-0.ts", exact: true }).click();
      await expect(input(page)).toHaveText("请检查 src/file-0.ts 的实现");
      await expect(instruction.locator('[data-project-file="src/file-0.ts"]')).toHaveText("src/file-0.ts");
      await expect(candidates).toBeHidden();

      await instruction.fill("引用 @");
      await expect(candidates.getByRole("option", { name: "src/file-0.ts", exact: true })).toBeVisible();
      await instruction.press("Enter");
      await expect(input(page)).toHaveText("引用 src/file-0.ts");
      await expect(candidates).toBeHidden();

      await instruction.fill("核对 @");
      await expect(candidates).toBeVisible();
      await expect(instruction).toBeFocused();
      await instruction.press("Escape");
      await expect(candidates).toBeHidden();
      await expect(input(page)).toHaveText("核对 @");

      await page.setViewportSize({ width: 320, height: 800 });
      await model.click();
      await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("requested");
      await page.getByRole("group", { name: "推理强度", exact: true }).getByRole("radio", { name: "高", exact: true }).check();
      await expect(modelOpensAbove).toPass({ timeout: 2_000 });
      const enableFast = page.getByRole("button", { name: "开启快速模式", exact: true });
      const disableFast = page.locator(".composer-toolbar").getByRole("button", { name: "关闭快速模式", pressed: true });
      await enableFast.click();
      await expect(modelPanel).toBeHidden();
      await expect(disableFast).toBeVisible();
      await disableFast.click();
      await expect(disableFast).toBeHidden();
      await model.click();
      await enableFast.click();
      const configuredToolbar = await measureToolbar();
      expect(configuredToolbar).toMatchObject({ rows: 2, fits: true, aligned: true });
      expect(configuredToolbar.height).toBeLessThanOrEqual(106);
      expect(configuredToolbar.shortest).toBeGreaterThanOrEqual(38);
      await expect(model).toHaveText(/H ·\s*测试模型/);
      await expect(model).toHaveAccessibleName("模型与推理 · 推理 高 · 测试模型 · 快速模式 开启");
      await page.setViewportSize({ width: 1280, height: 800 });
      const sidebar = page.getByRole("complementary", { name: "任务侧栏" });
      await sidebar.getByRole("link", { name: "工具", exact: true }).click();
      await expect(page).toHaveURL(`${origin}/?tools`);
      await sidebar.getByRole("link", { name: /^浮层布局测试/ }).click();
      await expect(model).toHaveAccessibleName("模型与推理 · 推理 高 · 测试模型 · 快速模式 开启");
      await expect(disableFast).toBeVisible();
      await page.setViewportSize({ width, height: 800 });
      await chooseSessionMode(page, "new");
      const accepted = page.waitForResponse(response =>
        response.request().method() === "POST" && response.url().endsWith(`/api/tasks/${taskId}/assignments`));
      await send(page).click();
      const response = await accepted;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        modelId: "requested", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" },
      });

      await page.goto(`${origin}/?new`);
      const project = page.getByRole("combobox", { name: "项目", exact: true });
      const tool = page.getByRole("combobox", { name: "执行工具", exact: true });
      await project.selectOption(projectId);
      for (const viewportWidth of [320, 1280, width]) {
        await page.setViewportSize({ width: viewportWidth, height: 800 });
        const projectBounds = (await project.boundingBox())!;
        const toolBounds = (await tool.boundingBox())!;
        const editorBounds = (await instruction.boundingBox())!;
        expect(toolBounds.width).toBe(38);
        expect(toolBounds.height).toBe(38);
        expect(projectBounds.y + projectBounds.height / 2).toBeCloseTo(toolBounds.y + toolBounds.height / 2);
        expect(projectBounds.x + projectBounds.width).toBeLessThan(toolBounds.x);
        expect(toolBounds.x + toolBounds.width).toBeLessThan(editorBounds.x + editorBounds.width);
        expect(projectBounds.width + toolBounds.width).toBeLessThan(editorBounds.width / (viewportWidth >= 1280 ? 2 : 1));
      }
      await model.click();
      await expect(modelPanel).toBeVisible();
      await modelOpensAbove();
    }
  });
}
