import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, type Page, type APIRequestContext } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, mockTaskEvents } from "./helpers.ts";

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
  await page.getByRole("tab", { name: "会话 2" }).click();
  await expect(page.getByRole("tab", { name: "会话 2" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("tab", { name: "diff" })).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("tab", { name: "交付核对" })).toHaveCount(0);
});

test("排队时打开的交付核对，在派发取得会话 ID 后仍打开", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "排队时交付核对");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const queued = { ...detail.assignments[0], state: "queued", result: null, startedAt: null, finishedAt: null, hasContext: true,
    sessionId: null, targetSessionId: null, conversationKey: null };
  let version = "queued";
  let assignment = queued;
  const snapshot = () => ({ version, resumeRevision: detail.resumeRevision, active: true, liveAssignments: [] });
  const events = await mockTaskEvents(page, taskId, snapshot);
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, version, assignments: [assignment] } }));
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.getByRole("button", { name: "更多", exact: true }).last().click();
  await page.getByRole("menuitem", { name: "交付核对", exact: true }).click();
  const evidence = page.locator("#side-panel").getByRole("tab", { name: "交付核对" });
  await expect(evidence).toBeVisible();

  version = "running";
  assignment = { ...queued, state: "running", startedAt: new Date().toISOString(), sessionId: "new",
    conversationKey: JSON.stringify([queued.toolId, "new"]) };
  await events.push(snapshot());
  await expect(page.locator(`#assignment-${queued.assignmentId}`)).toContainText("执行中");
  await expect(evidence).toBeVisible();
});

for (const chosen of [true, false]) test(chosen
  ? "提问自动打开的宽屏侧栏，选过标签后不随提问消失而关闭"
  : "提问自动打开的宽屏侧栏，未操作时随提问消失而关闭", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "宽屏单会话提问");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const assignment = { ...detail.assignments[0], state: "running", result: null, finishedAt: null };
  const snapshot = (revision: number, asking: boolean) => ({
    version: detail.version, resumeRevision: detail.resumeRevision, active: true,
    liveAssignments: [{ assignmentId: assignment.assignmentId, revision, startedAt: assignment.startedAt,
      serverTime: new Date().toISOString(), stage: "running", canSteer: true, parts: [], truncated: false,
      elicitations: asking ? [{ requestId: randomUUID(), expiresAt: new Date(Date.now() + 120_000).toISOString(),
        message: "请核对", fields: [] }] : [] }],
  });
  const events = await mockTaskEvents(page, taskId, () => snapshot(1, true));
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments: [assignment] } }));
  await page.setViewportSize({ width: 1440, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const panel = page.locator("#side-panel");
  await expect(panel).toContainText("1 项待回答");
  if (chosen) await panel.getByRole("tab", { name: "目录" }).click();
  await events.push(snapshot(2, false));
  if (chosen) {
    await expect(panel.getByRole("tab", { name: "协作图" })).toHaveCount(0);
    await expect(panel.getByRole("tab", { name: "目录" })).toHaveAttribute("aria-selected", "true");
  } else await expect(panel).toHaveCount(0);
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

async function documents(databasePath: string) {
  const project = dirname(databasePath);
  await mkdir(join(project, "docs", "plans"), { recursive: true });
  await writeFile(join(project, "docs", "guide.md"), `---\nname: guide\n---\n# 指南\n\n[方案](plans/plan.md#目标) [源码](../src/a.ts) [外部](https://example.com/)\n\n${"段落\n\n".repeat(60)}[末尾方案](plans/plan.md)\n`);
  await writeFile(join(project, "docs", "plans", "plan.md"), `# 方案\n\n${"背景\n\n".repeat(60)}## 目标\n\n目标正文\n\n[回到指南](../guide.md)\n\n${"细节\n\n".repeat(40)}`);
  await writeFile(join(project, "docs", "notes.txt"), "notes");
}

test("从目录打开 Markdown，站内跳转、后退恢复位置，关闭后回到目录", async ({ page, request, workstation }) => {
  await documents(workstation.databasePath);
  await openTask(page, request, workstation.origin, 1440);
  const panel = page.locator("#side-panel");
  const body = panel.getByRole("tabpanel");
  await panel.getByRole("tab", { name: "目录" }).click();
  await panel.getByRole("button", { name: "docs", exact: true }).click();
  await expect(panel.getByText("notes.txt")).toBeVisible();
  await expect(panel.getByRole("button", { name: "notes.txt", exact: true })).toHaveCount(0);
  await expect(panel).not.toContainText(".sqlite");
  await panel.getByRole("button", { name: "guide.md", exact: true }).click();
  await expect(panel.getByRole("tab", { name: "guide.md" })).toBeFocused();
  await expect(body.getByRole("heading", { name: "指南" })).toBeVisible();
  await expect(body).toContainText("name: guide");
  await expect(body.getByTitle("不能在这里打开：src/a.ts")).toHaveText("源码");

  const url = page.url();
  await body.getByRole("link", { name: "方案", exact: true }).click();
  await expect(panel.getByRole("tab", { name: "plan.md" })).toBeVisible();
  await expect(body.getByRole("heading", { name: "目标" })).toBeInViewport();
  await body.getByRole("button", { name: "后退" }).click();
  await expect(body.getByRole("heading", { name: "指南" })).toBeInViewport();

  await body.getByRole("link", { name: "末尾方案" }).click();
  await expect(body.getByRole("heading", { name: "方案", exact: true })).toBeInViewport();
  await body.getByRole("button", { name: "后退" }).click();
  await expect(body.getByRole("link", { name: "末尾方案" })).toBeInViewport();
  // Leaving the tab and coming back keeps the document and its position.
  await panel.getByRole("tab", { name: "diff" }).click();
  await panel.getByRole("tab", { name: "guide.md" }).click();
  await expect(body.getByRole("link", { name: "末尾方案" })).toBeInViewport();
  expect(page.url()).toBe(url);

  await panel.getByRole("button", { name: "关闭guide.md" }).click();
  await expect(panel.getByRole("tab", { name: "目录" })).toBeFocused();
  await expect(panel.getByText("notes.txt")).toBeVisible();
});

test("阅读器可查看源码，刷新后显示新内容，读取失败可重试", async ({ page, request, workstation }) => {
  await documents(workstation.databasePath);
  const file = join(dirname(workstation.databasePath), "docs", "guide.md");
  await openTask(page, request, workstation.origin, 390);
  await page.locator("#side-panel-toggle").click();
  const panel = page.locator("#side-panel");
  await panel.getByRole("tab", { name: "目录" }).click();
  await panel.getByRole("button", { name: "docs", exact: true }).click();
  await panel.getByRole("button", { name: "guide.md", exact: true }).click();
  await panel.getByRole("button", { name: "源码" }).click();
  await expect(panel.locator("pre")).toContainText("# 指南");
  await panel.getByRole("button", { name: "源码" }).click();
  await writeFile(file, "# 新标题\n");
  await panel.getByRole("button", { name: "刷新" }).click();
  await expect(panel.getByRole("heading", { name: "新标题" })).toBeVisible();
  await rm(file);
  await panel.getByRole("button", { name: "刷新" }).click();
  await expect(panel.getByRole("alert")).toHaveText("文件或目录已不存在");
  await writeFile(file, "# 已恢复\n");
  await panel.getByRole("button", { name: "重试" }).click();
  await expect(panel.getByRole("heading", { name: "已恢复" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.goBack();
  await expect(panel).toHaveCount(0);
});
