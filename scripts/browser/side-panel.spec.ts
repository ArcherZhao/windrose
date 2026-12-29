import { randomUUID } from "node:crypto";
import { expect, type Page, type APIRequestContext } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

/** Two sessions, the second continuing from the first, so that the task has a collaboration graph. */
async function openTask(page: Page, request: APIRequestContext, origin: string, width: number) {
  const taskId = await createDeliveredTask(origin, request, "右侧栏");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const [base] = data.assignments;
  const assignments = ["A", "B"].map((session, index) => ({ ...base, assignmentId: randomUUID(), turn: index + 1,
    instruction: `会话 ${session}`, conversationKey: session, sessionId: session,
    result: { ...base.result, resultId: randomUUID(), text: "正文段落\n\n".repeat(40) } }));
  Object.assign(assignments[1], { sourceResultId: assignments[0].result.resultId });
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments } }));
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  return assignments;
}

test("宽屏切换标签时栏宽、阅读位置和浏览历史不变，切换会话后侧栏仍打开", async ({ page, request, workstation }) => {
  await openTask(page, request, workstation.origin, 1440);
  const panel = page.locator("#side-panel");
  const tab = (name: string) => panel.getByRole("tab", { name, exact: true });
  const viewport = page.getByRole("region", { name: "任务内容" });
  await expect(tab("协作图")).toHaveAttribute("aria-selected", "true");
  const width = (await panel.boundingBox())!.width;
  await viewport.evaluate(element => { element.scrollTop = 200; });
  const before = await viewport.evaluate(element => element.scrollTop);
  const entries = await page.evaluate(() => history.length);

  await tab("diff").click();
  await expect(tab("diff")).toHaveAttribute("aria-selected", "true");
  expect((await panel.boundingBox())!.width).toBe(width);
  expect(await viewport.evaluate(element => element.scrollTop)).toBe(before);
  expect(await page.evaluate(() => history.length)).toBe(entries);

  await page.getByRole("tab", { name: "会话 1" }).click();
  await expect(tab("diff")).toHaveAttribute("aria-selected", "true");
  await tab("diff").press("ArrowLeft");
  await expect(tab("协作图")).toBeFocused();

  const toggle = page.locator("#side-panel-toggle");
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(toggle).toBeFocused();
  await toggle.click();
  await expect(tab("协作图")).toHaveAttribute("aria-selected", "true");
});

test("交付核对作为临时标签打开，关闭后回到原标签，切换会话时关闭", async ({ page, request, workstation }) => {
  await openTask(page, request, workstation.origin, 1440);
  const panel = page.locator("#side-panel");
  const openEvidence = async () => {
    await page.getByRole("button", { name: "更多", exact: true }).last().click();
    await page.getByRole("menuitem", { name: "交付核对", exact: true }).click();
  };
  await panel.getByRole("tab", { name: "diff" }).click();
  await openEvidence();
  await expect(panel.getByRole("tab", { name: "交付核对" })).toBeFocused();
  await panel.getByRole("button", { name: "关闭交付核对" }).click();
  await expect(panel.getByRole("tab", { name: "diff" })).toBeFocused();

  await openEvidence();
  await expect(panel.getByRole("tab", { name: "交付核对" })).toBeVisible();
  await page.getByRole("tab", { name: "会话 1" }).click();
  await expect(panel.getByRole("tab", { name: "交付核对" })).toHaveCount(0);
  await expect(panel.getByRole("tab", { name: "diff" })).toHaveAttribute("aria-selected", "true");
});

test("手机抽屉切换多个标签后，返回一次回到对话", async ({ page, request, workstation }) => {
  await openTask(page, request, workstation.origin, 390);
  const toggle = page.locator("#side-panel-toggle");
  const panel = page.locator("#side-panel");
  await toggle.click();
  await expect(panel.getByRole("tab", { name: "协作图" })).toBeFocused();
  expect((await panel.boundingBox())!.width).toBeGreaterThanOrEqual(389);
  await expect(panel.getByRole("separator")).toHaveCount(0);
  await panel.getByRole("tab", { name: "diff" }).click();
  await panel.getByRole("tab", { name: "协作图" }).click();
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(toggle).toBeFocused();
  // The drawer leaves no docked panel behind, and a docked panel does not turn into a drawer.
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(panel).toHaveCount(0);
});

test("拖动或键盘调整右侧栏宽度后保留，并给对话留出空间", async ({ page, request, workstation }) => {
  await openTask(page, request, workstation.origin, 1440);
  const handle = page.getByRole("separator", { name: "调整右侧栏宽度" });
  await expect(handle).toHaveAttribute("aria-valuenow", "420");
  await handle.press("ArrowLeft");
  await expect(handle).toHaveAttribute("aria-valuenow", "436");
  await handle.press("End");
  const main = (await page.locator("main.task-workspace").boundingBox())!;
  expect(main.width).toBeGreaterThanOrEqual(480);
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 3, 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 103, 400);
  await page.mouse.up();
  const width = await handle.getAttribute("aria-valuenow");
  await page.reload();
  await expect(handle).toHaveAttribute("aria-valuenow", width!);
});
