import { expect } from "@playwright/test";
import { projectId, test } from "./fixtures.ts";
import { input, send } from "./helpers.ts";

const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
const unknown = "图片连接待检查。当前模型能力以执行为准。";
const unsupported = "连接未声明图片能力。请换工具或移除截图。";
const supported = "连接声明支持图片。当前模型能力以执行为准。";

function status(imagePrompt: boolean) {
  const now = Date.now();
  return { imagePrompt, imagePromptExpiresAt: now + 60_000, checkedAt: new Date(now).toISOString() };
}

for (const [delayed, initialCapability] of [[false, true], [false, false], [true, true]]) {
  test(`同一项目 Bootstrap 撤销图片能力后${delayed ? "丢弃迟到状态" : "清除手动检查结果"}，${initialCapability ? "存在" : "缺少"}初始缓存时恢复后可重新检查`, async ({ page, workstation }) => {
    const responseReady = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let renamed: string | undefined;
    let checks = 0;
    let advertised: ReturnType<typeof status> | undefined = initialCapability ? status(false) : undefined;

    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      const data = await response.json();
      if (renamed) data.projects.find(project => project.id === projectId).name = renamed;
      for (const tool of data.tools) {
        if (advertised) {
          tool.imagePromptByProject = { [projectId]: advertised.imagePrompt };
          tool.imagePromptExpiresByProject = { [projectId]: advertised.imagePromptExpiresAt };
        } else {
          delete tool.imagePromptByProject;
          delete tool.imagePromptExpiresByProject;
        }
      }
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/tools/*/status?**", async route => {
      if (!route.request().url().includes("refresh=1")) return route.continue();
      const result = status(++checks !== 1);
      advertised = result;
      if (checks === 1 && delayed) {
        responseReady.resolve();
        await release.promise;
      }
      await route.fulfill({ json: result });
    });

    try {
      await page.goto(`${workstation.origin}/?new`);
      const projects = page.getByRole("combobox", { name: "项目", exact: true });
      await expect(projects).toHaveValue(projectId);
      await input(page).fill("同项目图片草稿");
      await page.locator('input[type="file"]').setInputFiles({ name: "screen.png", mimeType: "image/png", buffer: screenshot });
      await expect(page.getByText(initialCapability ? unsupported : unknown)).toBeVisible();

      const check = page.getByRole("button", { name: "检查连接" });
      await check.click();
      if (delayed) await responseReady.promise;
      else {
        await expect(page.getByText(unsupported)).toBeVisible();
        await expect(check).toBeEnabled();
      }

      advertised = undefined;
      renamed = "已刷新目录状态";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(projects.locator(`option[value="${projectId}"]`)).toHaveText("已刷新目录状态");
      if (delayed) {
        release.resolve();
        await expect(check).toBeEnabled();
      }
      await expect(page.getByText(unknown)).toBeVisible();
      await expect(send(page)).toBeEnabled();

      await check.click();
      await expect(page.getByText(supported)).toBeVisible();
      await expect(send(page)).toBeEnabled();
      renamed = "已恢复目录状态";
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(projects.locator(`option[value="${projectId}"]`)).toHaveText(renamed);
      await expect(page.getByText(supported)).toBeVisible();
    } finally {
      release.resolve();
    }
  });
}
