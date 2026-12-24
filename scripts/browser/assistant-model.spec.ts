import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { input, isBoundRequest, send } from "./helpers.ts";

const assistantOnly = test.extend({ assistantEnabled: true, noProjects: true });

for (const scenario of [
  { label: "旧助理 ID", sameId: false, delayed: false },
  { label: "升级前同名项目 ID", sameId: true, delayed: false },
  { label: "升级前同名项目 ID 的迟到响应", sameId: true, delayed: true },
]) {
  assistantOnly(`${scenario.label} 不污染新助理任务的模型设置`, async ({ page, workstation, request }) => {
    const { assistant } = await (await request.get(workstation.origin + "/api/bootstrap")).json();
    const oldId = scenario.sameId ? assistant.id : "windrose-assistant";
    let oldProject = true;
    let oldReads = 0;
    let assistantReads = 0;
    const releaseOld = Promise.withResolvers<void>();
    const legacyCatalog = {
      model: { currentValue: "legacyModel", choices: [{ value: "legacyModel", label: "旧项目模型" }] },
      reasoning: { currentValue: "high", choices: [{ value: "high", label: "高" }] },
      extras: [],
    };
    const assistantCatalog = {
      model: { currentValue: "newModel", choices: [{ value: "newModel", label: "助理模型" }] },
      reasoning: { currentValue: "medium", choices: [{ value: "medium", label: "中" }] },
      extras: [],
    };
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      const data = await response.json();
      if (oldProject) {
        data.projects = [{ id: oldId, name: "旧普通项目" }];
        delete data.assistant;
      }
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/composer-defaults?**", route => route.fulfill({ json: { source: "tool", settings: {} } }));
    await page.route("**/api/tool-options?**", async route => {
      if (oldProject) {
        oldReads++;
        if (scenario.delayed) await releaseOld.promise;
        await route.fulfill({ json: legacyCatalog });
      } else {
        assistantReads++;
        await route.fulfill({ json: assistantCatalog });
      }
    });
    try {
      await page.goto(workstation.origin + "/?new");
      const picker = page.getByRole("combobox", { name: "项目", exact: true });
      const trigger = page.getByRole("button", { name: /^模型与推理/ });
      await expect(picker).toHaveValue(oldId);
      await trigger.click();
      await expect.poll(() => oldReads).toBe(1);
      if (scenario.delayed) {
        await expect(page.getByText("正在读取可用选项…")).toBeVisible();
      } else {
        await expect(trigger).toContainText("旧项目模型");
        await expect(trigger).toHaveAccessibleName(/推理 高/);
      }
      await page.getByRole("button", { name: "关闭模型设置" }).click();
      await input(page).fill("旧项目草稿");
      oldProject = false;
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByText("原项目不可用，请重新选择目标。草稿已保留。")).toBeVisible();
      await picker.selectOption(assistant.id);
      await expect(input(page)).toHaveText("");
      await trigger.click();
      await expect.poll(() => assistantReads).toBeGreaterThan(0);
      await expect(trigger).toContainText("助理模型");
      await expect(trigger).toHaveAccessibleName(/推理 中/);
      if (scenario.delayed) {
        const oldResponse = page.waitForResponse(response => response.url().includes("/api/tool-options") &&
          !new URL(response.url()).searchParams.has("kind"));
        releaseOld.resolve();
        expect((await oldResponse).status()).toBe(200);
        await expect(trigger).toContainText("助理模型");
      }
      await page.getByRole("button", { name: "关闭模型设置" }).click();
      await input(page).fill("助理新任务");
      const dispatch = page.waitForResponse(response => response.request().method() === "POST" &&
        isBoundRequest(response.url(), "/api/tasks"));
      await send(page).click();
      const response = await dispatch;
      expect(response.status()).toBe(201);
      expect(response.request().postDataJSON()).toMatchObject({
        kind: "assistant", projectId: assistant.id, modelId: "newModel", reasoningEffort: "medium",
      });
    } finally {
      releaseOld.resolve();
      await page.goto("about:blank");
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  });
}
