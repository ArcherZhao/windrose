import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { composerSettingsMediaType, instructionPartLimit, instructionPartsMediaType, projectFileReferenceLimit } from "../../src/instruction-parts.ts";
import { projectId, test } from "./fixtures.ts";
import { input, isBoundRequest, openPendingNotice, send } from "./helpers.ts";

const path = "说明 #%.md";
const instruction = `检查 ${path}`;
const instructionParts = [{ type: "text", text: "检查 " }, { type: "project_file", path }];
const fileToken = (page: Page) => input(page).locator("[data-project-file]");

async function appendFileReferences(page: Page, count: number) {
  const editor = input(page);
  await editor.focus();
  for (let index = 0; index < count; index += 1) {
    await page.keyboard.insertText(` @${path}`);
    await expect(page.getByRole("option", { name: path, exact: true })).toBeVisible();
    await editor.press("Enter");
    await expect(fileToken(page)).toHaveCount(index + 1);
  }
}

async function selectProjectFile(page: Page) {
  await input(page).fill("检查 @说明");
  await expect(page.getByRole("option", { name: path, exact: true })).toBeVisible();
  await input(page).press("Enter");
  await expect(fileToken(page)).toHaveText(path);
  await expect(input(page)).toHaveText(instruction);
}

test("行内文件引用可整体删除和撤销，恢复草稿后仍按结构化形式派发", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  const { fileReferenceBinding } = await (await request.get(`${origin}/api/projects/${projectId}/files`)).json();
  expect(fileReferenceBinding).toMatchObject({ workstationUuid: expect.any(String), projectId, directoryToken: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await selectProjectFile(page);
  await expect(page.getByText("工具可能读取引用文件，正文或图片可能随提示发送。", { exact: true })).toBeVisible();

  await input(page).press("Backspace");
  await expect(fileToken(page)).toHaveCount(0);
  await expect(input(page)).toHaveJSProperty("textContent", "检查 ");
  await input(page).press("ControlOrMeta+z");
  await expect(fileToken(page)).toHaveText(path);
  await page.getByRole("button", { name: "派发选项" }).click();
  await expect(page.getByRole("button", { name: "恢复", exact: true })).toBeDisabled();

  await page.reload();
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("button", { name: "恢复", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(fileToken(page)).toHaveText(path);
  const submission = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  const response = await submission;
  expect(response.status()).toBe(201);
  expect(response.request().headers()["content-type"]).toBe(composerSettingsMediaType);
  expect(response.request().postDataJSON()).toMatchObject({ instruction, instructionParts, fileReferenceBinding });
  const { taskId } = await response.json();
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  expect(detail.assignments[0]).toMatchObject({ instruction, instructionParts, fileReferenceBinding });
});

test("限制不同引用文件的数量，允许重复引用和替换选区内的文件", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  const paths = Array.from({ length: projectFileReferenceLimit + 1 }, (_, index) =>
    `引用-${String(index + 1).padStart(2, "0")}.md`);
  await Promise.all(paths.map(path => writeFile(join(dirname(databasePath), path), "浏览器夹具正文")));
  await page.goto(`${origin}/?new`);
  const editor = input(page);
  const token = (path: string) => editor.locator(`[data-project-file="${path}"]`);
  const option = (path: string) => page.getByRole("option", { name: path, exact: true });
  const addReference = async (path: string) => {
    await page.keyboard.insertText(` @${path}`);
    await expect(option(path)).toBeVisible();
    await editor.press("Enter");
  };
  await editor.focus();
  for (const path of paths.slice(0, -1)) {
    await addReference(path);
    await expect(token(path)).toHaveCount(1);
  }
  const repeated = paths[1];
  await addReference(repeated);
  await expect(token(repeated)).toHaveCount(2);

  const excess = paths.at(-1)!;
  await addReference(excess);
  await expect(token(excess)).toHaveCount(0);
  await expect(page.getByText(`每条指令最多引用 ${projectFileReferenceLimit} 个不同的项目文件。`)).toBeVisible();
  await editor.press("Escape");

  await token(paths[0]).evaluate(node => {
    const range = node.ownerDocument.createRange();
    range.selectNode(node);
    const selection = node.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("button", { name: "添加输入", exact: true }).click();
  await page.getByRole("menuitem", { name: "引用文件", exact: true }).click();
  await page.getByRole("combobox", { name: "搜索文件" }).fill(excess);
  await option(excess).click();
  await expect(token(paths[0])).toHaveCount(0);
  await expect(token(excess)).toHaveCount(1);
  await expect(fileToken(page)).toHaveCount(projectFileReferenceLimit + 1);
});

test("项目外文件可逐级浏览，选中后以绝对路径文字派发", async ({ page, request, workstation }) => {
  const { origin, databasePath } = workstation;
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-outside-")));
  try {
    const file = join(root, "资料 1", "报告.pdf");
    await mkdir(dirname(file));
    await writeFile(file, "浏览器夹具正文");
    expect(file.startsWith(dirname(databasePath) + "/")).toBe(false);
    const option = (name: string) => page.getByRole("option", { name, exact: true });
    await page.goto(`${origin}/?new`);

    await input(page).fill(`检查 @${root}/`);
    await option(`${dirname(file)}/`).click();
    await option(file).click();
    await expect(input(page)).toHaveText(`检查 \`${file}\``);
    await expect(fileToken(page)).toHaveCount(0);

    await input(page).fill("");
    await page.getByRole("button", { name: "添加输入", exact: true }).click();
    await page.getByRole("menuitem", { name: "引用文件", exact: true }).click();
    await page.getByRole("combobox", { name: "搜索文件" }).fill(`${root}/`);
    await option(`${dirname(file)}/`).click();
    await option(file).click();
    await expect(input(page)).toHaveText(`\`${file}\``);

    const submission = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), "/api/tasks"));
    await send(page).click();
    const response = await submission;
    expect(response.status()).toBe(201);
    const { taskId } = await response.json();
    const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    expect(detail.assignments[0].instruction).toBe(`\`${file}\``);
    expect(detail.assignments[0].instructionParts).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("重复引用导致片段超限时即时提示，删减到上限后可提交", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  await page.goto(`${origin}/?new`);
  const references = Math.floor(instructionPartLimit / 2) + 1;
  await appendFileReferences(page, references);

  const notice = page.getByText(`指令超过 ${instructionPartLimit} 个片段。`, { exact: false });
  await expect(notice).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await input(page).press("Backspace");
  await expect(fileToken(page)).toHaveCount(references - 1);
  await expect(notice).toBeHidden();
  const submission = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  const accepted = await submission;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON().instructionParts).toHaveLength(instructionPartLimit);
});

test("两个同来源草稿合并后片段超限时分别保留", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  const instances = [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }];
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/u, "");
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });

  await page.goto(origin);
  await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true }).click();
  const picker = page.getByRole("group", { name: "工作机", exact: true });
  await picker.getByRole("button", { name: "工作机 A 在线" }).click();
  const left = Math.floor(instructionPartLimit / 4);
  const right = Math.floor(instructionPartLimit / 2) + 1 - left;
  await appendFileReferences(page, left);
  await picker.getByRole("button", { name: /^工作机 B / }).click();
  await expect(page).toHaveURL(`${origin}/w/beta/?new`);
  await expect(fileToken(page)).toHaveCount(left);
  await input(page).fill("");
  await appendFileReferences(page, right);
  await picker.getByRole("button", { name: /^工作机 A / }).click();
  await expect(page.getByText(`两份草稿合并后超过 ${instructionPartLimit} 个指令片段。两份草稿均已保留。`)).toBeVisible();
  await expect(fileToken(page)).toHaveCount(left);
  await expect(send(page)).toBeEnabled();
  await picker.getByRole("button", { name: /^工作机 B / }).click();
  await expect(fileToken(page)).toHaveCount(right);
  await expect(send(page)).toBeEnabled();
  // Switching workstations can leave a composer-defaults request in flight.
  await page.unrouteAll({ behavior: "wait" });
});

test("同地址换工作机后恢复旧草稿，转换及撤销均保留绑定约束", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  let replaced = false;
  const replacementUuid = randomUUID();
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    if (!replaced) return route.fulfill({ response });
    const json = await response.json();
    return route.fulfill({ response, json: { ...json, workstationUuid: replacementUuid } });
  });
  await page.route("**/api/composer-defaults?*", async route => {
    if (!replaced) return route.continue();
    const headers = route.request().headers();
    delete headers["x-windrose-expected-workstation"];
    return route.fulfill({ response: await route.fetch({ headers }) });
  });
  const submissions: string[] = [];
  await page.route("**/api/tasks", route => {
    if (route.request().method() === "POST") submissions.push(route.request().url());
    return route.continue();
  });
  await page.goto(`${origin}/?new`);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await selectProjectFile(page);
  await options.click();
  await expect(page.getByRole("button", { name: "恢复", exact: true })).toBeDisabled();

  replaced = true;
  await page.reload();
  await options.click();
  await page.getByRole("button", { name: "恢复", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(fileToken(page)).toHaveText(path);
  await expect(page.getByText(/文件引用不属于当前工作机或项目/)).toBeVisible();
  await expect(send(page)).toBeDisabled();

  await page.getByRole("button", { name: "将文件引用转为路径文字" }).click();
  await expect(fileToken(page)).toHaveCount(0);
  await expect(send(page)).toBeEnabled();
  await input(page).press("ControlOrMeta+z");
  await expect(fileToken(page)).toHaveText(path);
  await expect(send(page)).toBeDisabled();
  expect(submissions).toHaveLength(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("切换工作机保留文件引用，直到用户显式转换才可发送", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  const instances = [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }];
  const targetUuid = randomUUID();
  await page.route(url => url.pathname === "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
  await page.route("**/w/*/api/**", async route => {
    const url = new URL(route.request().url());
    const targetBootstrap = url.pathname === "/w/beta/api/bootstrap";
    const targetFiles = url.pathname === `/w/beta/api/projects/${projectId}/files`;
    const targetDefaults = url.pathname === "/w/beta/api/composer-defaults";
    url.pathname = url.pathname.replace(/^\/w\/[^/]+/u, "");
    const headers = route.request().headers();
    if (targetFiles || targetDefaults) delete headers["x-windrose-expected-workstation"];
    const response = await route.fetch({ url: url.href, headers });
    if (!targetBootstrap && !targetFiles) return route.fulfill({ response });
    const json = await response.json();
    if (targetBootstrap) json.workstationUuid = targetUuid;
    else json.fileReferenceBinding.workstationUuid = targetUuid;
    return route.fulfill({ response, json });
  });

  await page.goto(origin);
  await page.getByRole("complementary", { name: "任务侧栏" }).getByRole("link", { name: "新任务", exact: true }).click();
  const picker = page.getByRole("group", { name: "工作机", exact: true });
  await picker.getByRole("button", { name: "工作机 A 在线" }).click();
  await selectProjectFile(page);

  await picker.getByRole("button", { name: /^工作机 B / }).click();
  await expect(page).toHaveURL(`${origin}/w/beta/?new`);
  await expect(fileToken(page)).toHaveText(path);
  await expect(page.getByText(/文件引用不属于当前工作机或项目/)).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await page.getByRole("button", { name: "将文件引用转为路径文字" }).click();
  await expect(fileToken(page)).toHaveCount(0);
  await expect(input(page)).toHaveText(instruction);
  await expect(send(page)).toBeEnabled();

  await selectProjectFile(page);
  await picker.getByRole("button", { name: /^工作机 A / }).click();
  await expect(page).toHaveURL(`${origin}/w/alpha/?new`);
  await expect(page.getByText(/两份草稿的文件引用来源不同/)).toBeVisible();
  await expect(fileToken(page)).toHaveText(path);
  await expect(input(page)).toHaveText(instruction);
  await expect(send(page)).toBeEnabled();
  await page.unrouteAll({ behavior: "wait" });
});

test("旧工作机拒绝结构化请求后保留文件引用，用户可明确转为路径再发送", async ({ page, workstation }) => {
  const { origin, databasePath } = workstation;
  await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
  let downgraded = false;
  const mediaTypes: string[] = [];
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    if (!downgraded) return route.fulfill({ response });
    const json = await response.json();
    delete json.capabilities.projectFileReferences;
    delete json.capabilities.composerSettings;
    return route.fulfill({ response, json });
  });
  await page.route("**/api/tasks", async route => {
    const mediaType = route.request().headers()["content-type"];
    mediaTypes.push(mediaType);
    if (mediaType === composerSettingsMediaType) {
      downgraded = true;
      return route.fulfill({ status: 415, json: { error: "需要 application/json 请求" } });
    }
    expect(route.request().postDataJSON()).not.toHaveProperty("instructionParts");
    await route.continue();
  });
  await page.goto(`${origin}/?new`);
  await selectProjectFile(page);
  await send(page).click();
  const pending = await openPendingNotice(page, "待恢复派发");
  await pending.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(fileToken(page)).toHaveText(path);
  await expect(send(page)).toBeDisabled();
  expect(mediaTypes).toEqual([composerSettingsMediaType]);

  await page.getByRole("button", { name: "将文件引用转为路径文字" }).click();
  await expect(fileToken(page)).toHaveCount(0);
  await expect(input(page)).toHaveText(instruction);
  await send(page).click();
  await expect(page).toHaveURL(/\?task=/);
  expect(mediaTypes).toEqual([composerSettingsMediaType, "application/json"]);
  await page.unrouteAll({ behavior: "wait" });
});

test.describe("启用上下文的工作机", () => {
  test.use({ workstationMode: "memory" });

  test("上下文预览列出引用，确认后随同一请求发送片段", async ({ page, workstation }) => {
    const { origin, databasePath } = workstation;
    await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
    await page.goto(`${origin}/?new`);
    await selectProjectFile(page);
    const preview = page.waitForResponse(response => new URL(response.url()).pathname === "/api/context/preview" &&
      !response.request().postDataJSON().view);
    await page.getByRole("button", { name: "打开上下文透视" }).click();
    const response = await preview;
    expect(response.request().headers()["content-type"]).toBe(instructionPartsMediaType);
    const data = await response.json();
    expect(data.fileReferences).toEqual([path]);
    const inspector = page.getByRole("dialog", { name: "上下文透视" });
    await expect(inspector.getByRole("listitem").filter({ hasText: path })).toHaveCount(1);
    await inspector.getByRole("button", { name: "确认本次上下文" }).click();
    const submitted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks/context"));
    await send(page).click();
    const accepted = await submitted;
    expect(accepted.status()).toBe(201);
    expect(accepted.request().postDataJSON()).toMatchObject({ instruction, instructionParts,
      context: { previewDigest: data.previewDigest } });
  });

  test("工作机同时降级上下文和文件引用时，转换路径后仍需确认不带上下文", async ({ page, workstation }) => {
    const { origin, databasePath } = workstation;
    await writeFile(join(dirname(databasePath), path), "浏览器夹具正文");
    let downgraded = false;
    let submissions = 0;
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      if (!downgraded) return route.fulfill({ response });
      const json = await response.json();
      delete json.capabilities.projectFileReferences;
      delete json.capabilities.contextCompiler;
      return route.fulfill({ response, json });
    });
    await page.route("**/api/tasks/context", route => {
      submissions++;
      return route.abort("connectionreset");
    });
    await page.route("**/api/tasks", route => {
      submissions++;
      return route.continue();
    });
    await page.goto(`${origin}/?new`);
    await selectProjectFile(page);
    await send(page).click();
    const unchecked = await openPendingNotice(page, "待核对提交");
    await expect(unchecked).toContainText("暂未找到回执");
    downgraded = true;
    await unchecked.getByRole("button", { name: "重试原请求" }).click();
    const pending = await openPendingNotice(page, "待恢复派发");
    await expect(pending).toContainText("原上下文请求未入库");
    let confirmation = "";
    page.once("dialog", async dialog => {
      confirmation = dialog.message();
      await dialog.accept();
    });
    await pending.getByRole("button", { name: "取回派发草稿" }).click();
    await expect(fileToken(page)).toHaveText(path);
    expect(confirmation).toContain("不带上下文");
    await expect(send(page)).toBeDisabled();
    expect(submissions).toBe(1);
    await page.getByRole("button", { name: "将文件引用转为路径文字" }).click();
    await expect(page.getByText("已取回原草稿。本次发送不带上下文。", { exact: true })).toBeVisible();
    await send(page).click();
    await expect(page).toHaveURL(/\?task=/);
    expect(submissions).toBe(2);
    await page.unrouteAll({ behavior: "wait" });
  });
});
