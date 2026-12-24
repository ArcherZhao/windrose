import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { input, isBoundRequest, send } from "./helpers.ts";

const assistantReview = test.extend({ assistantEnabled: true, noProjects: true, workstationMode: "review" });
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

assistantReview("升级前同 ID 的普通项目审稿偏好不会在刷新后应用到助理", async ({ page, workstation, request }) => {
  const { origin } = workstation;
  const { assistant, workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.projects = [{ id: assistant.id, name: "旧普通项目" }];
    delete data.assistant;
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/tool-options?**", route => route.fulfill({
    json: new URL(route.request().url()).searchParams.get("kind") === "assistant" ? assistantCatalog : legacyCatalog,
  }));
  await page.goto(origin + "/?new");
  const picker = page.getByRole("combobox", { name: "项目", exact: true });
  await expect(picker.locator("option:checked")).toHaveText("旧普通项目");
  const composerTrigger = page.locator("#dispatch").getByRole("button", { name: "审稿设置", exact: true });
  const settings = page.getByRole("group", { name: "审稿设置", exact: true });
  await composerTrigger.click();
  await settings.getByRole("combobox", { name: "审稿工具" }).selectOption("fixture");
  await settings.getByRole("combobox", { name: "审稿模型", exact: true }).selectOption("legacyModel");
  await settings.getByRole("combobox", { name: "审稿推理强度" }).selectOption("high");
  await settings.getByRole("button", { name: "保存审稿设置" }).click();
  const legacyKey = `windrose.review.preference.${JSON.stringify([workstationUuid, assistant.id])}`;
  const legacyPreference = { toolId: "fixture", modelId: "legacyModel", reasoningEffort: "high" };
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), legacyKey)).toEqual(legacyPreference);
  await page.unroute("**/api/bootstrap");
  await page.reload();
  await expect(picker.locator("option:checked")).toHaveText("个人助理");
  await input(page).fill("助理需要独立审稿的任务");
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  const dispatched = await accepted;
  expect(dispatched.status()).toBe(201);
  expect(dispatched.request().postDataJSON()).toMatchObject({ kind: "assistant", projectId: assistant.id, toolId: "fixture" });
  expect(dispatched.request().postDataJSON()).not.toHaveProperty("autoReview");
  const { taskId, assignmentId } = await dispatched.json();
  const reviewAction = page.locator(`#assignment-${assignmentId}`).getByRole("button", { name: "审稿", exact: true });
  const manualReview = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), `/api/tasks/${taskId}/assignments/${assignmentId}/review`));
  await reviewAction.click();
  const reviewed = await manualReview;
  expect(reviewed.status()).toBe(201);
  expect(reviewed.request().postDataJSON()).toEqual({ toolId: "alternate" });
  // Assistant settings persist independently, without affecting the ordinary project's saved key.
  await composerTrigger.click();
  await settings.getByRole("combobox", { name: "审稿模型", exact: true }).selectOption("newModel");
  await settings.getByRole("combobox", { name: "审稿推理强度" }).selectOption("medium");
  await settings.getByRole("button", { name: "保存审稿设置" }).click();
  expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), legacyKey)).toEqual(legacyPreference);
  await page.reload();
  await expect(composerTrigger).toHaveAccessibleDescription(/模型 newModel · 推理 medium/);
});

assistantReview("升级前同 ID 的审稿设置浮层和迟到模型目录不污染助理", async ({ page, workstation, request }) => {
  const { origin } = workstation;
  const { assistant } = await (await request.get(origin + "/api/bootstrap")).json();
  let oldProject = true;
  let legacyReads = 0;
  let assistantReads = 0;
  const releaseOld = Promise.withResolvers<void>();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (oldProject) {
      data.projects = [{ id: assistant.id, name: "旧普通项目" }];
      delete data.assistant;
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/tool-options?**", async route => {
    if (oldProject) {
      legacyReads++;
      await releaseOld.promise;
      await route.fulfill({ json: legacyCatalog });
    } else {
      assistantReads++;
      await route.fulfill({ json: assistantCatalog });
    }
  });
  try {
    await page.goto(origin + "/?new");
    const picker = page.getByRole("combobox", { name: "项目", exact: true });
    await expect(picker.locator("option:checked")).toHaveText("旧普通项目");
    const trigger = page.locator("#dispatch").getByRole("button", { name: "审稿设置", exact: true });
    const settings = page.getByRole("group", { name: "审稿设置", exact: true });
    await trigger.click();
    await expect.poll(() => legacyReads).toBe(1);
    await input(page).fill("保留旧项目草稿");
    oldProject = false;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(page.getByText("原项目不可用，请重新选择目标。草稿已保留。")).toBeVisible();
    await picker.selectOption(assistant.id);
    await expect(settings).toBeHidden();
    await trigger.click();
    await expect.poll(() => assistantReads).toBeGreaterThan(0);
    const models = settings.getByRole("combobox", { name: "审稿模型", exact: true });
    await expect(models.getByRole("option", { name: "助理模型", exact: true })).toBeAttached();
    const oldResponse = page.waitForResponse(response => response.url().includes("/api/tool-options") &&
      !new URL(response.url()).searchParams.has("kind"));
    releaseOld.resolve();
    expect((await oldResponse).status()).toBe(200);
    await expect(models.getByRole("option", { name: "旧项目模型", exact: true })).toHaveCount(0);
  } finally {
    releaseOld.resolve();
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});
