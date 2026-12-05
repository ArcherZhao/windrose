import { expect } from "@playwright/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectId, test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

test.use({ workstationMode: "memory" });

test("提案状态查询失败时提示重试，成功确认后才显示无提案", async ({ page, workstation }) => {
  let unavailable = true;
  await page.route(url => url.pathname === "/api/memory/inbox" && url.searchParams.has("proposalId"), route =>
    unavailable ? route.fulfill({ status: 503, json: { error: "暂时无法核对提案" } }) : route.continue());
  await page.goto(`${workstation.origin}/?memory&proposal=unavailable`);
  const inbox = page.getByRole("region", { name: "待审收件箱" });
  await expect(inbox.getByRole("alert")).toHaveText("暂时无法核对提案");
  await expect(inbox.getByText("当前工作机无此待审提案。")).toHaveCount(0);
  unavailable = false;
  await inbox.getByRole("button", { name: "重新读取" }).click();
  await expect(inbox.getByText("当前工作机无此待审提案。")).toBeVisible();
});

test("记忆中心可编辑和标记项目意图，保留文件中未登记的同名旧意图", async ({ page, request, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const project = join(memoryRoot, "projects", projectKey);
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "local", projectId, workstationUuid }));
  const location = join(memoryRoot, "intentions");
  await mkdir(location);
  const file = join(location, "active.yaml");
  const previous = "- id: shared\n  scope: project:git~historical~a1a1a1a1a1a1\n  intent: 保留旧原件 # 旧注释\n  trigger: {type: project_open}\n";
  await writeFile(file, `- id: shared\n  intent: 可编辑意图\n  scope: project:${projectKey}\n  trigger: {type: project_open}\n` + previous);
  await page.goto(`${origin}/?memory`);
  await page.getByRole("combobox", { name: "记忆范围" }).selectOption(projectId);
  await page.getByRole("button", { name: "查看意图：可编辑意图" }).click();
  const editor = page.getByRole("textbox", { name: "意图正文" });
  await expect(editor).toHaveValue(/可编辑意图/u);
  const content = await editor.inputValue();
  expect(content).not.toContain("保留旧原件");
  await editor.fill(content.replace("可编辑意图", "已经编辑"));
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  await expect(page.getByText("已保存记忆文件。")).toBeVisible();
  await page.getByRole("button", { name: "查看意图：已经编辑" }).click();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "标为过时" }).click();
  await expect(page.getByText("已将意图标为过时。")).toBeVisible();
  const final = await readFile(file, "utf8");
  expect(final).toContain("status: superseded");
  expect(final.endsWith(previous)).toBe(true);
});

test("收件箱只发送证据引用，在点击时才读取来源正文", async ({ page, request, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const taskId = await createDeliveredTask(origin, request, "用于审批的证据");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { resultId, text } = detail.assignments[0].result;
  const ref = `wr://${workstationUuid}/result/${resultId}#chars=0-${text.length}`;
  const proposalId = "browser-evidence";
  const path = `projects/${projectKey}/facts/${proposalId}.md`;
  const inboxPath = join(memoryRoot, "inbox");
  await mkdir(inboxPath, { recursive: true });
  await writeFile(join(inboxPath, `${proposalId}.json`), JSON.stringify({ proposalId,
    sourceWorkstationUuid: workstationUuid, path, createdAt: new Date().toISOString(), expectedTargetEtag: null,
    content: `---\nid: ${proposalId}\nkind: fact\ntrust: tool_output\nevidence_refs: ["${ref}"]\n---\n待审事实。\n`,
    evidenceRefs: [ref],
  }));
  const response = await request.get(`${origin}/api/memory/inbox`);
  expect(response.ok()).toBe(true);
  const [proposal] = (await response.json()).items;
  expect(proposal).toHaveProperty("evidenceRefs", [ref]);
  expect(proposal).not.toHaveProperty("evidence");
  const reads: string[] = [];
  page.on("request", event => {
    if (new URL(event.url()).pathname === "/api/memory/evidence") reads.push(event.url());
  });
  await page.goto(`${origin}/?memory&proposal=${proposalId}`);
  const reference = page.getByText(ref, { exact: true });
  await expect(reference).toHaveCount(1);
  expect(reads).toHaveLength(0);
  await reference.click();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  expect(reads).toHaveLength(1);
});

test("刷新后短期差异消失，仍可用原引用重试并按原机拒绝回执结清", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "短期差异引用");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { resultId } = detail.assignments[0].result;
  const candidateId = "expired-candidate";
  const privateText = "差异正文不随待办保存";
  const keys: string[] = [];
  await page.route(`**/api/tasks/${taskId}/results/${resultId}/material-candidates`, route => route.fulfill({
    json: { candidates: [{ id: candidateId, path: "temporary.md", text: privateText }] },
  }));
  await page.route("**/api/memory/evidence/clip", async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length === 1) return route.abort("connectionreset");
    expect(route.request().postDataJSON()).toEqual({ taskId, resultId, candidateId });
    await route.continue();
  });

  await page.goto(`${origin}/?memory`);
  await page.getByRole("button", { name: "显式摘录", exact: true }).click();
  await page.getByRole("combobox", { name: "摘录来源" }).selectOption("candidate");
  await page.getByRole("combobox", { name: "任务", exact: true }).selectOption(taskId);
  await page.getByRole("combobox", { name: "结果", exact: true }).selectOption(resultId);
  await page.getByRole("combobox", { name: "差异候选" }).selectOption(candidateId);
  await expect(page.getByText(privateText)).toBeVisible();
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "保存摘录" }).click();
  const pending = page.getByRole("region", { name: "待核对记忆写入" });
  await expect(pending.getByRole("button", { name: "用原引用重试摘录" })).toBeVisible();
  const stored = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  expect(stored).toContain(candidateId);
  expect(stored).not.toContain(privateText);

  await page.unroute(`**/api/tasks/${taskId}/results/${resultId}/material-candidates`);
  await page.reload();
  await pending.getByRole("button", { name: "用原引用重试摘录" }).click();
  await expect(pending.getByRole("alert")).toHaveText("工具差异片段已失效");
  await expect(pending.getByRole("button", { name: "用原引用重试摘录" })).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[1]).toBe(keys[0]);
});
