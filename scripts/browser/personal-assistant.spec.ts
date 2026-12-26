import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "@playwright/test";
import { projectId, toolId, test } from "./fixtures.ts";
import { chooseSessionMode, input, isBoundRequest, openSessionMenu, openPendingNotice, send, sessionToolbar, taskAssignments } from "./helpers.ts";

const assistantId = "@windrose-assistant";
const assistantOnly = test.extend({ assistantEnabled: true, noProjects: true });
const withProject = test.extend({ assistantEnabled: true });

assistantOnly("助理目录同卷设备号变化时可直接派发，异卷时提示核对", async ({ page, workstation, request }) => {
  test.skip(process.platform !== "darwin", "仅 macOS 支持卷身份核验");
  const { origin, databasePath } = workstation;
  await page.goto(`${origin}/?new`);
  const dispatch = async (instruction: string) => {
    await input(page).fill(instruction);
    const response = page.waitForResponse(res => res.status() === 201 && isBoundRequest(res.url(), "/api/tasks"));
    await send(page).click();
    const { taskId } = await (await response).json();
    await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("succeeded");
  };
  await dispatch("首次绑定");
  using db = new DatabaseSync(databasePath);
  const binding = db.prepare("SELECT directory_identity,volume_uuid FROM assistant_workspace");
  const original = binding.get()!;
  test.skip(!original.volume_uuid, "当前文件系统未提供卷 UUID");
  const { dev, ino, birthtimeNs } = await stat(join(dirname(databasePath), "assistant"), { bigint: true });
  const stale = `${dev + 1n}:${ino}:${birthtimeNs}`;
  db.prepare("UPDATE assistant_workspace SET directory_identity = ?").run(stale);
  await page.goto(`${origin}/?new`);
  await input(page).fill("同卷派发");
  await expect(send(page)).toBeEnabled();
  expect(binding.get()?.directory_identity).toBe(stale);
  await dispatch("同卷派发");
  expect(binding.get()).toEqual(original);
  db.prepare("UPDATE assistant_workspace SET volume_uuid = ?").run("a".repeat(32));
  await page.goto(`${origin}/?new`);
  await input(page).fill("异卷派发");
  await expect(send(page)).toBeDisabled();
  await expect(page.getByText(/个人助理目录所在卷已变化/)).toBeVisible();
  await page.getByRole("button", { name: "项目管理", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "项目管理", exact: true });
  await expect(dialog.getByText(/个人助理目录所在卷已变化/)).toBeVisible();
  page.once("dialog", prompt => prompt.accept());
  await dialog.getByRole("button", { name: "确认原目录" }).click();
  await expect(dialog.getByRole("button", { name: "确认原目录" })).toHaveCount(0);
  expect(binding.get()).toEqual(original);
});

assistantOnly("助理目录设备号变化后须在项目管理中人工确认才能派发", async ({ page, workstation, request }) => {
  test.skip(process.platform !== "darwin", "仅 macOS 支持确认设备号变化");
  const { origin, databasePath } = workstation;
  const first = await request.post(`${origin}/api/tasks`, {
    headers: { Origin: origin, "Idempotency-Key": randomUUID() },
    data: { projectId: assistantId, kind: "assistant", toolId, instruction: "首次绑定" },
  });
  expect(first.status()).toBe(201);
  const { taskId } = await first.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("succeeded");
  const cwd = join(dirname(databasePath), "assistant");
  const { dev, ino, birthtimeNs } = await stat(cwd, { bigint: true });
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare("UPDATE assistant_workspace SET directory_identity = ?, volume_uuid = NULL").run(`${dev + 1n}:${ino}:${birthtimeNs}`);
  } finally { db.close(); }
  await page.goto(`${origin}/?new`);
  await input(page).fill("保留草稿");
  await expect(send(page)).toBeDisabled();
  await expect(page.getByText(/个人助理目录设备号已变化/)).toBeVisible();
  await page.getByRole("button", { name: "项目管理", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "项目管理", exact: true });
  const row = dialog.locator(`[data-project-id="${assistantId}"]`);
  await expect(row).toContainText(cwd);
  await expect(row.getByRole("button")).toHaveCount(1);
  const confirm = row.getByRole("button", { name: "确认原目录" });
  page.once("dialog", prompt => prompt.dismiss());
  await confirm.click();
  await expect(confirm).toBeVisible();
  page.once("dialog", prompt => prompt.accept());
  await confirm.click();
  await expect(row).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(input(page)).toHaveText("保留草稿");
  await expect(send(page)).toBeEnabled();
});

assistantOnly("零项目仍能创建独立助理会话并续聊", async ({ page, workstation, request }) => {
  await page.goto(`${workstation.origin}/?new`);
  const targets = page.getByRole("combobox", { name: "项目", exact: true });
  await expect(targets).toHaveValue(assistantId);
  await expect(targets.locator(`option[value="${assistantId}"]`)).toHaveText("个人助理");
  await expect(page.getByText("同一工作机的助理任务共享文件", { exact: false })).toBeVisible();
  await expect(page.getByText("添加项目后即可派发。")).toHaveCount(0);
  const menu = await openSessionMenu(page);
  await expect(menu.getByRole("button", { name: /已有会话/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  const dispatch = async (instruction: string) => {
    await input(page).fill(instruction);
    const responsePromise = page.waitForResponse(response =>
      response.status() === 201 && isBoundRequest(response.url(), "/api/tasks"));
    await send(page).click();
    const response = await responsePromise;
    const payload = response.request().postDataJSON();
    expect(payload.projectId).toBe(assistantId);
    expect(payload.kind).toBe("assistant");
    expect(payload).not.toHaveProperty("sessionId");
    const { taskId } = await response.json();
    await expect.poll(async () => (await taskAssignments(workstation.origin, request, taskId))[0].state).toBe("succeeded");
    return taskId;
  };
  const first = await dispatch("验证默认续聊 assistant-one");
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await expect(targets).toHaveValue(assistantId);
  const second = await dispatch("验证默认续聊 assistant-two");
  const [a, b] = await Promise.all([taskAssignments(workstation.origin, request, first), taskAssignments(workstation.origin, request, second)]);
  expect(a[0].sessionId).toBe("assistant-one");
  expect(b[0].sessionId).toBe("assistant-two");
  await page.getByRole("link", { name: /验证默认续聊 assistant-one/ }).click();
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "recent");
  const taskMenu = await openSessionMenu(page);
  await expect(taskMenu.getByRole("button", { name: /已有会话/ })).toHaveCount(0);
  await expect(taskMenu.getByRole("button", { name: /^继续会话/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await input(page).fill("继续我的第一项助理任务");
  const next = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), `/api/tasks/${first}/assignments/recent`));
  await page.getByRole("button", { name: "发送消息" }).click();
  expect((await next).request().postDataJSON()).toMatchObject({ resumeFromAssignmentId: a[0].assignmentId });
});

withProject("助理和项目分组新建保留各自草稿，顶部入口重置目标", async ({ page, workstation }) => {
  await page.goto(`${workstation.origin}/?new`);
  const picker = page.getByRole("combobox", { name: "项目", exact: true });
  await expect(picker).toHaveValue(assistantId);
  await input(page).fill("助理草稿");
  await picker.selectOption(projectId);
  await input(page).fill("普通项目草稿");
  const menu = await openSessionMenu(page);
  await expect(menu.getByRole("button", { name: /已有会话/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await expect(picker).toHaveValue(assistantId);
  await expect(input(page)).toHaveText("助理草稿");
  await picker.selectOption(projectId);
  await expect(input(page)).toHaveText("普通项目草稿");
  await send(page).click();
  await expect(page.locator(".assignment").last()).toContainText("测试结果");
  await page.getByRole("button", { name: "在浏览器测试项目新建任务" }).click();
  await expect(picker).toHaveValue(projectId);
  await page.getByRole("button", { name: "在个人助理新建任务" }).click();
  await expect(picker).toHaveValue(assistantId);
  await expect(input(page)).toHaveText("助理草稿");
});

assistantOnly("移动端零项目新建默认助理", async ({ page, workstation }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${workstation.origin}/?new`);
  await expect(page.getByRole("combobox", { name: "项目", exact: true })).toHaveValue(assistantId);
  await input(page).fill("移动端助理草稿");
  await expect(send(page)).toBeEnabled();
});

withProject("普通项目的已有会话和模型不泄漏到助理", async ({ page, workstation }) => {
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: {
    sessions: [{ sessionId: "project-session", title: "普通项目会话" }],
  } }));
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "m1", choices: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }] },
    reasoning: null, extras: [],
  } }));
  await page.goto(`${workstation.origin}/?new`);
  const picker = page.getByRole("combobox", { name: "项目", exact: true });
  await picker.selectOption(projectId);
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("project-session");
  await page.keyboard.press("Escape");
  await expect(page.locator('input[name="sessionId"]')).toHaveValue("project-session");
  await page.getByRole("button", { name: /^模型与推理/ }).click();
  await page.getByRole("combobox", { name: "模型", exact: true }).selectOption("m2");
  await page.keyboard.press("Escape");
  await expect(page.locator('input[name="modelId"]')).toHaveValue("m2");
  await picker.selectOption(assistantId);
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
  await expect(page.locator('input[name="sessionId"]')).toHaveCount(0);
  await expect(page.locator('input[name="modelId"][value="m2"]')).toHaveCount(0);
  const sessionMenu = await openSessionMenu(page);
  await expect(sessionMenu.getByRole("button", { name: /已有会话/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await picker.selectOption(projectId);
  await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("project-session");
  await page.keyboard.press("Escape");
  await input(page).fill("普通项目仍可续接已有会话");
  const next = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), "/api/tasks"));
  await page.getByRole("button", { name: "发送消息" }).click();
  expect((await next).request().postDataJSON()).toMatchObject({ projectId, sessionId: "project-session" });
});

withProject("从已删除项目分组新建时保留原目标并阻止派发", async ({ page, workstation, request }) => {
  const { origin, databasePath } = workstation;
  const cwd = join(dirname(databasePath), "removed-project");
  await mkdir(cwd);
  const collection = `${origin}/api/project-management/projects`;
  const headers = () => ({ Origin: origin, "Idempotency-Key": randomUUID() });
  const created = await request.post(collection, { headers: headers(), data: { cwd, name: "已删除测试项目" } });
  expect(created.status()).toBe(201);
  const { projectId: removedId } = await created.json();
  const task = await request.post(`${origin}/api/tasks`, {
    headers: headers(), data: { projectId: removedId, toolId, instruction: "已删除项目的历史任务" },
  });
  expect(task.status()).toBe(201);
  const { taskId } = await task.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId))[0].state).toBe("succeeded");
  const path = `${collection}/${removedId}`;
  expect((await request.post(path, { headers: headers(), data: { archived: true } })).ok()).toBe(true);
  expect((await request.post(path, { headers: headers(), data: { delete: true } })).ok()).toBe(true);
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "在已删除测试项目新建任务" }).click();
  await expect(page.getByRole("combobox", { name: "项目", exact: true })).not.toHaveValue(assistantId);
  await expect(page.getByText("项目已删除。请重新选择目标，草稿已保留。")).toBeVisible();
  await input(page).fill("不要提交到助理");
  await expect(send(page)).toBeDisabled();
});

assistantOnly("同一入口的工作机身份变化不复用助理草稿", async ({ page, workstation }) => {
  let replacement = false;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const json = await response.json();
    if (replacement) json.workstationUuid = "80000000-1234-4321-a876-234567890123";
    await route.fulfill({ response, json });
  });
  await page.goto(`${workstation.origin}/?new`);
  await input(page).fill("旧工作机助理草稿");
  const originalKey = await input(page).getAttribute("data-draft-key");
  replacement = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(input(page)).not.toHaveAttribute("data-draft-key", originalKey!);
  await expect(input(page)).toHaveText("");
  await input(page).fill("新工作机助理草稿");
  replacement = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(input(page)).toHaveAttribute("data-draft-key", originalKey!);
  await expect(input(page)).toHaveText("旧工作机助理草稿");
});

const assistantMemory = test.extend({ assistantEnabled: true, noProjects: true, workstationMode: "memory" });
assistantMemory("记忆中心和工具中心接受助理目标，项目管理仍无普通项目", async ({ page, workstation, request }) => {
  const { origin } = workstation;
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${assistantId}&kind=assistant`)).json();
  await page.goto(`${origin}/?memory`);
  await page.getByRole("combobox", { name: "记忆范围" }).selectOption(assistantId);
  await page.getByRole("button", { name: "新建文件" }).click();
  const path = `projects/${projectKey}/facts/preference.md`;
  await page.getByRole("textbox", { name: "文件路径" }).fill(path);
  await page.getByRole("textbox", { name: "文件正文" }).fill(
    `---\nid: trip-preference\nkind: preference\nscope: project:${projectKey}\nstatus: active\ntrust: user_explicit\ntitle: 旅行预算\n---\n旅行预算使用人民币\n`);
  const save = page.waitForResponse(response => response.request().method() === "POST" &&
    new URL(response.url()).pathname === "/api/memory/items");
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  const written = await save;
  expect(written.status()).toBe(201);
  expect(written.request().postDataJSON()).toMatchObject({ path, projectKey });
  await page.getByRole("link", { name: "工具", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "项目", exact: true })).toHaveValue(assistantId);
  await page.getByRole("button", { name: "项目管理" }).click();
  await expect(page.getByRole("dialog", { name: "项目管理" }).getByText("个人助理", { exact: true })).toHaveCount(0);
});

assistantOnly("旧普通项目草稿不会因相同 ID 自动转为助理草稿", async ({ page, workstation }) => {
  let oldProject = true;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (oldProject) {
      data.projects = [{ id: assistantId, name: "旧普通项目" }];
      delete data.assistant;
    }
    await route.fulfill({ response, json: data });
  });
  await page.goto(`${workstation.origin}/?new`);
  const picker = page.getByRole("combobox", { name: "项目", exact: true });
  await expect(picker).toHaveValue(assistantId);
  await input(page).fill("旧项目的原始指令");
  oldProject = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("原项目不可用，请重新选择目标。草稿已保留。")).toBeVisible();
  await expect(input(page)).toHaveText("旧项目的原始指令");
  await expect(send(page)).toBeDisabled();
  await picker.selectOption(assistantId);
  await expect(input(page)).toHaveText("");
});

assistantMemory("刷新后恢复助理派发设置，预览及受理请求都携带目标类型", async ({ page, workstation }) => {
  await page.goto(`${workstation.origin}/?new`);
  const options = page.getByRole("button", { name: "派发选项" });
  await options.click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.getByRole("checkbox", { name: "保留派发设置" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill("恢复后仍发往个人助理");
  await options.click();
  await expect(page.locator(".pwa-draft-version")).toContainText("含派发设置");
  await page.reload();
  await options.click();
  await page.locator(".pwa-draft-version").filter({ hasText: "恢复后仍发往个人助理" })
    .getByRole("button", { name: "恢复", exact: true }).click();
  await expect(input(page)).toHaveText("恢复后仍发往个人助理");
  await page.keyboard.press("Escape");
  const preview = page.waitForResponse(response => new URL(response.url()).pathname === "/api/context/preview" &&
    response.request().postDataJSON()?.input?.kind === "assistant");
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  const response = await preview;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().input).toMatchObject({ projectId: assistantId, kind: "assistant" });
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  const accepted = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), "/api/tasks/context"));
  await send(page).click();
  expect((await accepted).request().postDataJSON()).toMatchObject({ projectId: assistantId, kind: "assistant" });
});

assistantOnly("助理断线原请求核对回执，重试保持类型和原幂等键", async ({ page, workstation }) => {
  const writes: {key: string; input: any}[] = [];
  await page.route(url => isBoundRequest(url, "/api/tasks"), async route => {
    if (route.request().method() !== "POST") return route.continue();
    writes.push({ key: route.request().headers()["idempotency-key"], input: route.request().postDataJSON() });
    if (writes.length === 1) return route.abort("connectionreset");
    await route.continue();
  });
  await page.goto(`${workstation.origin}/?new`);
  await input(page).fill("断线后按原绑定重试");
  await send(page).click();
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  const accepted = page.waitForResponse(response => response.status() === 201 && isBoundRequest(response.url(), "/api/tasks"));
  await pending.getByRole("button", { name: "重试原请求" }).click();
  await accepted;
  expect(writes).toHaveLength(2);
  expect(writes[0].input).toMatchObject({ projectId: assistantId, kind: "assistant" });
  expect(writes[1]).toEqual(writes[0]);
});

assistantOnly("工作机 UUID 变化后旧图片能力与迟到检查结果不覆盖新机", async ({ page, workstation }) => {
  let replacement = false;
  const checked = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let checks = 0;
  const secondUuid = randomUUID();
  const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (replacement) {
      data.workstationUuid = secondUuid;
      for (const tool of data.tools) {
        tool.imagePromptByProject = { [assistantId]: true };
        tool.imagePromptExpiresByProject = { [assistantId]: Date.now() + 30_000 };
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/tools/*/status?**", async route => {
    if (route.request().url().includes("refresh=1")) {
      if (++checks === 2) {
        checked.resolve();
        await delayed.promise;
      }
      await route.fulfill({ json: { imagePrompt: false, imagePromptExpiresAt: Date.now() + 120_000 } }).catch(() => {});
      if (checks === 2) finished.resolve();
    } else await route.continue();
  });
  const attach = () => page.locator('input[type="file"]').setInputFiles({ name: "screen.png", mimeType: "image/png", buffer: screenshot });
  try {
    await page.goto(`${workstation.origin}/?new`);
    await input(page).fill("第一台的图片草稿");
    await attach();
    await page.getByRole("button", { name: "检查连接" }).click();
    await expect(page.getByText("连接未声明图片能力。请换工具或移除截图。")).toBeVisible();
    await page.getByRole("button", { name: "检查连接" }).click();
    await checked.promise;
    replacement = true;
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(input(page)).toHaveText("");
    await input(page).fill("第二台的图片草稿");
    await attach();
    await expect(page.getByText("连接声明支持图片。当前模型能力以执行为准。")).toBeVisible();
    delayed.resolve();
    await finished.promise;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByText("连接声明支持图片。当前模型能力以执行为准。")).toBeVisible();
  } finally {
    delayed.resolve();
  }
});

assistantOnly("同工作机同 ID 的普通项目图片检查结果不复用于助理", async ({ page, workstation }) => {
  let oldProject = true;
  const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    if (oldProject) {
      data.projects = [{ id: assistantId, name: "旧普通项目" }];
      delete data.assistant;
    } else {
      for (const tool of data.tools) {
        tool.imagePromptByProject = { [assistantId]: true };
        tool.imagePromptExpiresByProject = { [assistantId]: Date.now() + 30_000 };
      }
    }
    await route.fulfill({ response, json: data });
  });
  await page.route("**/api/tools/*/status?**", async route => {
    if (route.request().url().includes("refresh=1")) {
      await route.fulfill({ json: { imagePrompt: false, imagePromptExpiresAt: Date.now() + 60_000 } });
    } else await route.continue();
  });
  const attach = () => page.locator('input[type="file"]').setInputFiles({ name: "screen.png", mimeType: "image/png", buffer: screenshot });
  await page.goto(`${workstation.origin}/?new`);
  const picker = page.getByRole("combobox", { name: "项目", exact: true });
  await expect(picker).toHaveValue(assistantId);
  await input(page).fill("旧项目图片草稿");
  await attach();
  await page.getByRole("button", { name: "检查连接" }).click();
  await expect(page.getByText("连接未声明图片能力。请换工具或移除截图。")).toBeVisible();

  oldProject = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("原项目不可用，请重新选择目标。草稿已保留。")).toBeVisible();
  await picker.selectOption(assistantId);
  await expect(input(page)).toHaveText("");
  await input(page).fill("助理图片草稿");
  await attach();
  await expect(page.getByText("连接声明支持图片。当前模型能力以执行为准。")).toBeVisible();
  await expect(send(page)).toBeEnabled();
});

assistantOnly("旧普通项目待核对请求不补写助理类型，取回后保留原记录", async ({ page, workstation, request }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const command = { key: randomUUID(), workstationUuid, path: "/api/tasks", label: "旧普通项目派发",
    input: { projectId: assistantId, toolId, instruction: "旧普通项目待核对指令" } };
  await page.addInitScript(command => {
    localStorage.setItem(`windrose.pending.${command.key}`, JSON.stringify(command));
  }, command);
  await page.goto(`${origin}/?new`);
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  const rejected = page.waitForResponse(response => response.status() === 400 && isBoundRequest(response.url(), "/api/tasks"));
  await pending.getByRole("button", { name: "重试原请求" }).click();
  const response = await rejected;
  expect(response.request().postDataJSON()).toEqual(command.input);
  expect(response.request().headers()["idempotency-key"]).toBe(command.key);
  const recovery = await openPendingNotice(page, "待恢复派发");
  await recovery.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(page.getByRole("region", { name: "操作提示" })).toContainText("原项目类型或归属已变化。可复制原指令并重新选择目标。");
  await expect(input(page)).toHaveText("");
  await expect(recovery).toContainText("旧普通项目派发");
  expect(workstation.executions).toBe(0);
});
