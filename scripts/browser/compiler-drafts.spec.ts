import { expect } from "@playwright/test";
import { projectId, test } from "./fixtures.ts";
import { createDeliveredTask, input, send } from "./helpers.ts";

const screenshot = {
  name: "screen.png", mimeType: "image/png",
  buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64"),
};

test("截图上传失败后原草稿重试，上传期间清除旧错误，再次失败仍能派发", async ({ page, workstation }) => {
  let uploads = 0;
  const retry = Promise.withResolvers<void>();
  await page.route(url => url.pathname.endsWith(`/api/projects/${projectId}/input-images`), async route => {
    const attempt = ++uploads;
    if (attempt === 2) await retry.promise;
    if (attempt > 2) return route.continue();
    await route.fulfill({ status: 422, json: { error: `上传错误 ${attempt}` } });
  });
  await page.goto(workstation.origin + "/?new");
  await input(page).fill("带截图重试");
  await page.locator('input[type="file"]').setInputFiles(screenshot);
  const remove = page.getByRole("button", { name: "移除截图" });
  await expect(remove).toBeVisible();
  const failure = page.getByText(/截图上传失败/);
  await send(page).click();
  await expect(failure).toContainText("上传错误 1");
  try {
    await send(page).click();
    await expect(page.getByText("正在上传截图…")).toBeVisible();
    await expect(failure).toHaveCount(0);
  } finally {
    retry.resolve();
  }
  await expect(failure).toContainText("上传错误 2");
  await expect(remove).toBeVisible();
  await expect(input(page)).toHaveText("带截图重试");
  expect(workstation.executions).toBe(0);
  await send(page).click();
  await expect(page).toHaveURL(/\?task=/);
  await expect.poll(() => workstation.executions).toBe(1);
  expect(uploads).toBe(3);
  await expect(remove).toHaveCount(0);
  await expect(failure).toHaveCount(0);
});

test("同项目连续恢复两个派发版本，旧浮层和迟到截图不能污染新版本", async ({ page, workstation }) => {
  const options = page.getByRole("button", { name: "派发选项" });
  const version = (text: string) => page.locator(".pwa-draft-version").filter({ hasText: text });
  await page.goto(workstation.origin + "/?new");
  await options.click();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  for (const text of ["第一个版本", "第二个版本"]) {
    await input(page).fill(text);
    await options.click();
    await expect(version(text)).toContainText("含派发设置");
    await page.reload();
  }
  page.on("dialog", dialog => dialog.accept());
  const restore = async (text: string) => {
    await options.click();
    await version(text).getByRole("button", { name: "恢复", exact: true }).click();
    await expect(input(page)).toHaveText(text);
    await expect(options).toHaveAttribute("aria-expanded", "false");
  };
  await restore("第一个版本");
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      const result = await read.call(this);
      document.documentElement.dataset.readingImage = "yes";
      await new Promise(resolve => window.addEventListener("finish-image", resolve, { once: true }));
      return result;
    };
  });
  await page.locator('input[type="file"]').setInputFiles(screenshot);
  await expect(page.locator("html")).toHaveAttribute("data-reading-image", "yes");
  await restore("第二个版本");
  await page.evaluate(() => window.dispatchEvent(new Event("finish-image")));
  await expect(send(page)).toBeEnabled();
  await input(page).press("End");
  await page.keyboard.type("!");
  await expect(input(page)).toHaveText("第二个版本!");
  await expect(page.getByRole("button", { name: "移除截图" })).toHaveCount(0);
});

const timelineTest = test.extend({ workstationMode: "timeline" });

timelineTest("同页离开任务时取消实时流，返回后重新订阅且保留草稿", async ({ page, request, workstation }) => {
  const id = await createDeliveredTask(workstation.origin, request, "切换流的任务");
  await page.addInitScript(path => {
    const fetch = window.fetch;
    window.fetch = (input, init) => {
      if (new URL(String(input), location.href).pathname === path) {
        const root = document.documentElement.dataset;
        root.streamStarts = String(Number(root.streamStarts ?? 0) + 1);
        init?.signal?.addEventListener("abort", () => {
          root.streamStops = String(Number(root.streamStops ?? 0) + 1);
        }, { once: true });
      }
      return fetch(input, init);
    };
  }, `/api/tasks/${id}/events`);
  await page.goto(`${workstation.origin}/?task=${id}`);
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-stream-starts", "1");
  await input(page).fill("切换前的输入");
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await expect(root).toHaveAttribute("data-stream-stops", "1");
  await expect(input(page)).toHaveText("");
  await page.goBack();
  await expect(root).toHaveAttribute("data-stream-starts", "2");
  await expect(input(page)).toHaveText("切换前的输入");
  await expect(root).toHaveAttribute("data-stream-stops", "1");
});
