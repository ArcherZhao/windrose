import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect as baseExpect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

// Each read starts several Git processes, which take seconds on a busy machine.
test.slow();
const expect = baseExpect.configure({ timeout: 15_000 });

const gitIn = (cwd: string) => (...args: string[]) => execFileSync("git",
  ["-C", cwd, "-c", "user.name=Windrose", "-c", "user.email=windrose@example.invalid", ...args], { stdio: "pipe" });

async function repository(databasePath: string) {
  const project = dirname(databasePath);
  const git = gitIn(project);
  git("init", "-q", "-b", "trunk");
  await writeFile(join(project, "app.js"), "one\ntwo\n");
  git("add", "app.js");
  git("commit", "-qm", "seed");
  const inner = join(project, ".worktrees", "feature");
  await mkdir(dirname(inner));
  git("worktree", "add", "-q", "-b", "feature", inner);
  await writeFile(join(inner, "done.js"), "done\n");
  gitIn(inner)("add", ".");
  gitIn(inner)("commit", "-qm", "work");
  await writeFile(join(project, "app.js"), "one\n<b>2</b>\n");
  await writeFile(join(project, "fresh.txt"), "fresh\n");
  return project;
}

test("改动面板可展开文件、切换工作树和对比，并记住选择", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  await repository(databasePath);
  const taskId = await createDeliveredTask(origin, request, "查看改动");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}`);
  const toggle = page.getByRole("button", { name: "diff", exact: true });
  await toggle.click();
  const panel = page.getByRole("complementary", { name: "改动" });
  await expect(panel.getByRole("heading", { name: "改动" })).toBeFocused();
  await expect(panel.locator(".change-total")).toContainText("+1 −1（不含未跟踪文件）");
  await expect(panel).not.toContainText(".sqlite");
  expect((await panel.boundingBox())!.width).toBeGreaterThanOrEqual(419);

  await panel.getByRole("button", { name: /app\.js/u }).click();
  await expect(panel.locator(".change-line[data-type=add]")).toHaveText("2+<b>2</b>");
  await expect(panel.locator(".change-line[data-type=remove]")).toHaveText("2−two");
  await panel.getByRole("button", { name: /fresh\.txt/u }).click();
  await expect(panel.getByText("fresh", { exact: true })).toBeVisible();

  const picker = panel.getByRole("combobox", { name: "目录" });
  await picker.selectOption({ label: "feature · feature" });
  await expect(panel.getByRole("button", { name: "相对 trunk", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByRole("button", { name: /done\.js/u })).toBeVisible();
  await expect(panel.locator(".change-total")).not.toContainText("未跟踪");
  await panel.getByRole("button", { name: "未提交", exact: true }).click();
  await expect(panel.getByText("没有未提交的改动。")).toBeVisible();

  await panel.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(panel).toBeHidden();
  await expect(toggle).toBeFocused();
  await toggle.click();
  await expect(panel.getByText("没有未提交的改动。")).toBeVisible();
  await panel.getByRole("button", { name: "查看相对 trunk 的改动" }).click();
  await expect(panel.getByRole("button", { name: /done\.js/u })).toBeVisible();
});

test("读取失败只请求一次并可重试，隐藏的工作树和已删除目录有说明", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const project = await repository(databasePath);
  const taskId = await createDeliveredTask(origin, request, "改动读取失败");
  let calls = 0;
  let mode = "timeout";
  await page.route(url => url.pathname.endsWith("/changes"), async route => {
    calls++;
    const root = new URL(route.request().url()).searchParams.get("root");
    if (mode === "timeout") return route.fulfill({ status: 503, json: { error: "读取 Git 改动超时，请稍后重试", errorCode: "PROJECT_CHANGES_TIMEOUT" } });
    if (mode === "broken" && root && root !== project) return route.fulfill({ status: 503, json: { error: "无法读取 Git 仓库", errorCode: "PROJECT_CHANGES_UNAVAILABLE" } });
    if (root && root !== project) return route.fulfill({ status: 404, json: { error: "所选目录已不存在", errorCode: "PROJECT_CHANGES_ROOT_MISSING" } });
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), hiddenWorktrees: 2 } });
  });
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${origin}/?task=${taskId}`);
  const toggle = page.getByRole("button", { name: "diff", exact: true });
  await expect(toggle).toBeVisible();
  await toggle.click();
  const drawer = page.getByRole("dialog", { name: "改动" });
  await expect(drawer.getByRole("alert")).toHaveText("读取 Git 改动超时，请稍后重试");
  await page.waitForTimeout(2500);
  expect(calls).toBe(1);
  mode = "ready";
  await drawer.getByRole("button", { name: "重试", exact: true }).click();
  await expect(drawer.getByText("另有 2 个项目目录外的工作树")).toBeVisible();
  expect((await drawer.boundingBox())!.width).toBeGreaterThanOrEqual(389);
  await drawer.getByRole("combobox", { name: "目录" }).selectOption({ label: "feature · feature" });
  await expect(drawer.getByText("所选目录已不存在，已回到项目目录。")).toBeVisible();
  await expect(drawer.getByRole("button", { name: /app\.js/u })).toBeVisible();

  // A remembered directory that cannot be read must not trap the reopened panel.
  mode = "broken";
  await drawer.getByRole("combobox", { name: "目录" }).selectOption({ label: "feature · feature" });
  await expect(drawer.getByRole("alert")).toHaveText("无法读取 Git 仓库");
  await page.goBack();
  await expect(drawer).toBeHidden();
  await expect(toggle).toBeFocused();
  await toggle.click();
  await expect(drawer.getByRole("alert")).toHaveText("无法读取 Git 仓库");
  await expect(drawer.getByRole("combobox", { name: "目录" })).toHaveCount(0);
  await drawer.getByRole("button", { name: "回到项目目录", exact: true }).click();
  await expect(drawer.getByRole("button", { name: /app\.js/u })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "回到项目目录", exact: true })).toHaveCount(0);
});

test("diff 按钮紧邻协作图且字号一致，宽屏可在两个侧栏间切换", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  await repository(databasePath);
  const taskId = await createDeliveredTask(origin, request, "两个侧栏");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const [base] = data.assignments;
  const assignments = ["A", "B"].map((session, index) => ({ ...base, assignmentId: randomUUID(), turn: index + 1,
    conversationKey: session, sessionId: session, result: { ...base.result, resultId: randomUUID() } }));
  Object.assign(assignments[1], { sourceResultId: assignments[0].result.resultId });
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}`);
  const graphToggle = page.locator("#task-graph-toggle");
  const toggle = page.locator("#task-graph-toggle + #task-changes-toggle");
  await expect(toggle).toHaveText("diff");
  const style = (element: Element) => {
    const { fontSize, fontWeight, height } = getComputedStyle(element);
    return { fontSize, fontWeight, height, top: element.getBoundingClientRect().top };
  };
  expect(await toggle.evaluate(style)).toEqual(await graphToggle.evaluate(style));

  const graph = page.getByRole("complementary", { name: "协作图" });
  const panel = page.getByRole("complementary", { name: "改动" });
  await expect(graph).toBeVisible();
  await toggle.click();
  await expect(panel.locator(".change-total")).toBeVisible();
  await expect(graph).toBeHidden();
  await graphToggle.click();
  await expect(graph).toBeVisible();
  await expect(panel).toBeHidden();
  await expect(graphToggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(graph).toBeHidden();
  await toggle.click();
  await expect(panel).toBeVisible();
  await graphToggle.click();
  await expect(graph).toBeVisible();
});
