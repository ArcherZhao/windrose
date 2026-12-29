import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "@playwright/test";
import { echoAnswerPrefix, projectId, test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ff" +
  "ff3f0005fe02fea7d6a4b30000000049454e44ae426082", "hex");

test("结果卡列出本轮产物，可预览图片、Markdown 和沙箱中的 HTML", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  // The browser fixture's project directory also holds its database.
  const project = dirname(databasePath);
  await writeFile(join(project, "shot.png"), png);
  await writeFile(join(project, "notes.md"), "# 产物说明\n\n正文段落\n");
  await writeFile(join(project, "page.html"), "<!doctype html><title>页</title><script>parent.leaked = 1</script><p>沙箱页面</p>");
  const answer = "截图 ![](./shot.png)，说明 `./notes.md`，页面 [打开](./page.html)，库 [db](./tasks.sqlite)，代码 `src/x.ts:12`。";
  const taskId = await createDeliveredTask(origin, request, echoAnswerPrefix + answer);
  await page.goto(`${origin}/?task=${taskId}`);

  const artifacts = page.getByRole("region", { name: "本轮产物" });
  await expect(artifacts.getByRole("heading", { name: "本轮产物 (4)" })).toBeVisible();
  await expect(artifacts.locator("img.result-artifact-thumb")).toHaveAttribute("src", /^blob:/u);
  const database = artifacts.locator(".result-artifact", { hasText: "tasks.sqlite" });
  await expect(database).toHaveAttribute("data-status", "outside");
  await expect(database).toContainText("不在可查看范围");
  await expect(artifacts).not.toContainText("x.ts");

  await artifacts.getByRole("button", { name: /^notes\.md/u }).click();
  const preview = page.getByRole("complementary", { name: "notes.md" });
  await expect(preview.getByRole("heading", { name: "产物说明" })).toBeVisible();
  await preview.getByRole("button", { name: "关闭右侧栏" }).click();
  await expect(preview).toBeHidden();

  await artifacts.getByRole("button", { name: /^page\.html/u }).click();
  const html = page.getByRole("dialog", { name: "page.html" });
  await expect(html.locator(".result-artifact-text")).toContainText("<script>parent.leaked = 1</script>");
  await html.getByRole("button", { name: "沙箱渲染" }).click();
  const frame = html.locator("iframe.result-artifact-frame");
  await expect(frame).toHaveAttribute("sandbox", "");
  await expect(frame).toHaveAttribute("srcdoc", /^<!doctype html><meta http-equiv="Content-Security-Policy"/u);
  await expect(frame.contentFrame().getByText("沙箱页面")).toBeVisible();
  expect(await page.evaluate(() => "leaked" in window)).toBe(false);
  await html.getByRole("button", { name: "关闭" }).click();

  await artifacts.getByRole("button", { name: /^shot\.png/u }).click();
  await expect(page.getByRole("dialog", { name: "shot.png" }).getByRole("img", { name: "shot.png" })).toHaveAttribute("src", /^blob:/u);

  const archived = await request.post(`${origin}/api/project-management/projects/${projectId}`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() }, data: { archived: true },
  });
  expect(archived.status()).toBe(200);
  await page.reload();
  await expect(artifacts).toBeVisible();
  // An archived project cannot be browsed.
  await expect(page.locator("#side-panel-toggle")).toHaveCount(0);
  await artifacts.getByRole("button", { name: /^notes\.md/u }).click();
  await expect(preview.getByRole("heading", { name: "产物说明" })).toBeVisible();
});
