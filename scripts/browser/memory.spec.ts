import { randomUUID } from "node:crypto";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Dialog } from "@playwright/test";
import { projectId, test } from "./fixtures.ts";
import { chooseSessionMode, input, isBoundRequest, openPendingNotice, send, sessionToolbar } from "./helpers.ts";

const memoryDisabled = { error: "工作机未启用上下文编译", errorCode: "MEMORY_DISABLED" };

/** The bootstrap of the same workstation after a restart with memory disabled. */
function withoutMemory(bootstrap) {
  const { contextCompiler, memoryWrites, ...capabilities } = bootstrap.capabilities;
  return { ...bootstrap, capabilities };
}

test.use({ workstationMode: "memory" });

test("收起透视只接收上下文统计，展开后仍提供待确认的完整原文", async ({ page, workstation }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem("testPreviewFormData", "0");
    const OriginalFormData = window.FormData;
    window.FormData = class extends OriginalFormData {
      constructor(form?: HTMLFormElement, submitter?: HTMLElement | null) {
        super(form, submitter);
        if (form?.classList.contains("dispatch-form")) {
          const count = Number(sessionStorage.getItem("testPreviewFormData"));
          sessionStorage.setItem("testPreviewFormData", String(count + 1));
        }
      }
    };
  });
  await page.goto(`${workstation.origin}/?new`);
  const previewResponse = () => page.waitForResponse(response => new URL(response.url()).pathname === "/api/context/preview");
  const compact = previewResponse();
  await input(page).fill("核对本次上下文");
  const compactBody = await (await compact).json();
  expect(compactBody.summary.memoryTokens).toBeGreaterThan(0);
  expect(compactBody.summary.includedCount).toBeGreaterThan(0);
  expect(compactBody).not.toHaveProperty("compiledPrompt");
  expect(compactBody).not.toHaveProperty("previewDigest");
  const button = page.getByRole("button", { name: "打开上下文透视" });
  await expect(button).toHaveAttribute("title", /上下文 · \d+ 项/);
  expect(Number(await page.evaluate(() => sessionStorage.getItem("testPreviewFormData")))).toBeLessThanOrEqual(1);

  const full = previewResponse();
  await button.click();
  const fullBody = await (await full).json();
  expect(fullBody.compiledPrompt).toContain("核对本次上下文");
  expect(fullBody.previewDigest).toMatch(/^[a-f0-9]{64}$/);
  await expect(page.getByRole("button", { name: "确认本次上下文" })).toBeVisible();
});

test("导入 CRLF 交接草稿后仍可确认并发送预览原文", async ({ page, workstation }) => {
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("button", { name: "派发选项", exact: true }).click();
  await page.getByLabel("导入交接文件").setInputFiles({ name: "handoff.txt", mimeType: "text/plain",
    buffer: Buffer.from("第一行不会变\r\n第二行仍保留\r第三行正常发送") });
  await page.getByRole("button", { name: "填入草稿", exact: true }).click();
  const normalized = "第一行不会变\n第二行仍保留\n第三行正常发送";
  await expect(input(page)).toHaveText(normalized, { useInnerText: true });
  await page.getByRole("button", { name: "打开上下文透视", exact: true }).click();
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  await expect(page.getByRole("dialog", { name: "上下文透视" })).toBeHidden({ timeout: 1500 });
  const accepted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks/context") && response.status() === 201);
  await send(page).click();
  expect((await accepted).request().postDataJSON()).toMatchObject({ instruction: normalized,
    context: { previewDigest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
});

test.describe("记忆关闭的工作机仍绑定普通派发", () => {
  test.use({ workstationMode: "default" });

  test("重试普通派发沿用原键，迟到的原请求只执行一次", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    let original: { key: string; input: unknown; mediaType: string } | undefined;
    let allowLateRequest = false;
    let receiptReads = 0;
    const retries: string[] = [];
    await page.route("**/api/tasks", route => {
      if (route.request().method() !== "POST") return route.continue();
      const key = route.request().headers()["idempotency-key"];
      if (original) {
        retries.push(key);
        return route.continue();
      }
      original = { key, input: route.request().postDataJSON(), mediaType: route.request().headers()["content-type"] };
      return route.abort("connectionreset");
    });
    await page.route("**/api/commands/*", async route => {
      receiptReads++;
      const receipt = await route.fetch();
      if (allowLateRequest && original && route.request().url().endsWith(`/api/commands/${original.key}`)) {
        expect(receipt.status()).toBe(404);
        const late = await request.post(`${origin}/api/tasks`, {
          headers: { "Idempotency-Key": original.key, "Content-Type": original.mediaType }, data: original.input,
        });
        expect(late.status()).toBe(201);
      }
      await route.fulfill({ response: receipt });
    });

    const instruction = "同一请求只执行一次";
    await page.goto(`${origin}/?new`);
    await input(page).fill(instruction);
    await send(page).click();
    const pending = await openPendingNotice(page, "待核对提交");
    const retry = pending.getByRole("button", { name: "重试原请求" });
    await expect.poll(() => receiptReads).toBe(1);
    await expect(retry).toBeEnabled();
    allowLateRequest = true;
    await retry.click();
    await expect(page.getByRole("heading", { name: instruction, exact: true })).toBeVisible();
    await expect(pending).toHaveCount(0);
    expect(retries).toEqual([original?.key]);
    await expect.poll(() => workstation.executions).toBe(1);
    // A bootstrap read still being forwarded must not outlive the server.
    await page.unrouteAll({ behavior: "ignoreErrors" });
  });

  test("正文提交和原回执核对使用同一个 UUID", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const data = await (await request.get(`${origin}/api/bootstrap`)).json();
    expect(data.capabilities?.contextCompiler).toBeUndefined();
    let dispatches = 0;
    await page.route("**/api/tasks", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const url = new URL(route.request().url());
      expect(url.pathname).toBe(`/api/workstations/${data.workstationUuid}/api/tasks`);
      expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(data.workstationUuid);
      dispatches++;
      const receipt = await route.fetch();
      expect(receipt.status()).toBe(201);
      await route.abort("connectionreset");
    });
    await page.goto(`${origin}/?new`);
    await input(page).fill("首次普通派发保留身份");
    const receipt = page.waitForRequest(value => new URL(value.url()).pathname.startsWith(`/api/workstations/${data.workstationUuid}/api/commands/`));
    await send(page).click();
    expect((await receipt).headers()["x-windrose-expected-workstation"]).toBe(data.workstationUuid);
    await page.getByRole("link", { name: "查看已受理任务" }).click();
    await expect(page.getByRole("heading", { name: "首次普通派发保留身份", exact: true })).toBeVisible();
    expect(dispatches).toBe(1);
  });

  test("首次普通派发的截图上传在目标换机时拒绝", async ({ page, workstation }) => {
    const originalWorkstation = randomUUID();
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), workstationUuid: originalWorkstation } });
    });
    await page.route("**/api/composer-defaults?*", async route => {
      const headers = route.request().headers();
      delete headers["x-windrose-expected-workstation"];
      await route.fulfill({ response: await route.fetch({ headers }) });
    });
    await page.goto(`${workstation.origin}/?new`);
    await input(page).fill("截图只交给页面所见的工作机");
    await page.locator('input[type="file"]').setInputFiles({ name: "private.png", mimeType: "image/png",
      buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64") });
    const upload = page.waitForResponse(value => new URL(value.url()).pathname.endsWith(`/api/projects/${projectId}/input-images`));
    await send(page).click();
    const rejected = await upload;
    expect(new URL(rejected.url()).pathname).toBe(`/api/workstations/${originalWorkstation}/api/projects/${projectId}/input-images`);
    expect(rejected.request().headers()["x-windrose-expected-workstation"]).toBe(originalWorkstation);
    expect(rejected.status()).toBe(409);
    await expect(input(page)).toHaveText("截图只交给页面所见的工作机");
    expect(workstation.executions).toBe(0);
    await page.unrouteAll({ behavior: "wait" });
  });
});

test("确认原文后绑定预览摘要，外部修改提示重确认，交付显示冻结快照", async ({ page, workstation }) => {
  const { origin, memoryRoot, receivedPrompts } = workstation;
  const userRules = join(memoryRoot, "system", "USER.md");
  const stableTime = new Date("2026-12-01T00:00:00Z");
  await utimes(userRules, stableTime, stableTime);
  await page.goto(`${origin}/?new`);
  await input(page).fill("检查原始证据");
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  const dialog = page.getByRole("dialog", { name: "上下文透视" });
  await expect(dialog.getByText("始终保留原始证据。", { exact: false })).toBeVisible();
  await dialog.getByRole("button", { name: "确认本次上下文" }).click();
  await expect(dialog).toBeHidden();

  const original = await readFile(userRules, "utf8");
  const updated = original.replace("保留", "核对");
  const before = await stat(userRules);
  expect(Buffer.byteLength(updated)).toBe(Buffer.byteLength(original));
  await writeFile(userRules, updated);
  await utimes(userRules, before.atime, before.mtime);
  expect((await stat(userRules)).mtimeMs).toBe(before.mtimeMs);
  const stale = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks/context") && response.status() === 409);
  await send(page).click();
  expect((await (await stale).json()).errorCode).toBe("CONTEXT_PREVIEW_STALE");
  await expect(dialog.getByText("始终核对原始证据。", { exact: false })).toBeVisible();
  expect(workstation.executions).toBe(0);
  await dialog.getByRole("button", { name: "关闭透视" }).click();
  await send(page).click();
  await expect(dialog.getByRole("button", { name: "确认本次上下文" })).toBeVisible();
  expect(workstation.executions).toBe(0);

  await dialog.getByRole("button", { name: "确认本次上下文" }).click();
  const accepted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks/context") && response.status() === 201);
  await send(page).click();
  expect((await accepted).request().postDataJSON().context.previewDigest).toMatch(/^[a-f0-9]{64}$/);
  await expect.poll(() => receivedPrompts.at(-1)).toContain("始终核对原始证据。");
  const assignment = page.locator(".assignment");
  await expect(assignment).toContainText("测试结果 1");
  await expect(page.getByText("本轮上下文", { exact: true })).toHaveCount(0);
  await expect(assignment.getByText("查看冻结正文", { exact: true })).toHaveCount(0);
  await assignment.getByRole("button", { name: "更多", exact: true }).click();
  await page.getByRole("menuitem", { name: "交付核对", exact: true }).click();
  const audit = page.getByRole("complementary", { name: "交付核对" });
  await audit.getByText("查看冻结正文", { exact: true }).click();
  await expect(audit.getByText("查看冻结正文 · 已确认交付", { exact: true })).toBeVisible();
  await expect(audit.locator(".memory-history").getByText("始终核对原始证据。", { exact: false })).toBeVisible();
});

for (const received of [false, true]) {
  test(`工作机关闭记忆后只查询原回执，${received ? "恢复已受理派发" : "保留未入库草稿"}`, async ({ page, workstation }) => {
    const { origin } = workstation;
    let memoryOff = false;
    let contextPosts = 0;
    let plainPosts = 0;
    let receiptReads = 0;
    let key = "";
    await page.route("**/api/bootstrap", async route => {
      if (!memoryOff) return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: withoutMemory(await response.json()) });
    });
    await page.route("**/api/tasks/context", async route => {
      key = route.request().headers()["idempotency-key"];
      contextPosts++;
      if (received) expect((await route.fetch()).status()).toBe(201);
      await route.abort("connectionreset");
    });
    await page.route("**/api/tasks", route => {
      if (route.request().method() === "POST") plainPosts++;
      return route.continue();
    });
    await page.route("**/api/commands/*", route => {
      if (!memoryOff) return route.fulfill({ status: 503 });
      if (route.request().url().endsWith(key)) receiptReads++;
      return route.continue();
    });
    const instruction = received ? "原上下文已执行" : "关闭记忆仍保留原草稿";
    await page.goto(`${origin}/?new`);
    await input(page).fill(instruction);
    const initialLookup = page.waitForResponse(response => response.url().endsWith(`/api/commands/${key}`) &&
      response.status() === 503);
    await send(page).click();
    await initialLookup;
    const pending = await openPendingNotice(page, "待核对提交");
    await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
    memoryOff = true;
    await page.reload();
    if (received) {
      await page.getByRole("link", { name: "查看已受理任务" }).click();
      await expect(page.getByRole("heading", { name: instruction, exact: true })).toBeVisible();
      await expect(pending).toHaveCount(0);
      await expect.poll(() => workstation.executions).toBe(1);
    } else {
      const recovery = await openPendingNotice(page, "待恢复派发");
      await expect(recovery).toContainText("工作机已关闭记忆且原请求未入库");
      await expect.poll(() => workstation.executions).toBe(0);
      page.once("dialog", dialog => dialog.accept());
      await recovery.getByRole("button", { name: "取回派发草稿" }).click();
      await expect(input(page)).toHaveText(instruction);
      await expect(recovery).toHaveCount(0);
    }
    expect(receiptReads).toBe(1);
    expect(contextPosts).toBe(1);
    expect(plainPosts).toBe(0);
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("上下文入口返回记忆未启用时保留草稿，用户明确恢复后仍绑定目标工作机", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { workstationUuid } = bootstrap;
  let targetUuid = workstationUuid;
  let plainPosts = 0;
  let receiptReads = 0;
  await page.route("**/api/bootstrap", route => targetUuid === workstationUuid
    ? route.continue()
    : route.fulfill({ json: { ...bootstrap, workstationUuid: targetUuid } }));
  await page.route("**/api/composer-defaults?*", async route => {
    if (targetUuid === workstationUuid) return route.continue();
    const headers = route.request().headers();
    delete headers["x-windrose-expected-workstation"];
    return route.fulfill({ response: await route.fetch({ headers }) });
  });
  await page.route("**/api/tasks/context", route => route.fulfill({ status: 404, json: memoryDisabled }));
  await page.route("**/api/commands/*", route => {
    receiptReads++;
    return route.continue();
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() === "POST") plainPosts++;
    return route.continue();
  });
  await page.goto(`${origin}/?new`);
  await input(page).fill("明确切换为普通派发");
  await send(page).click();
  const recovery = await openPendingNotice(page, "待恢复派发");
  await expect(recovery).toContainText("工作机已关闭记忆且原请求未入库");
  expect(receiptReads).toBe(1);
  expect(plainPosts).toBe(0);
  page.once("dialog", dialog => dialog.accept());
  await recovery.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("明确切换为普通派发");
  await expect(page.getByRole("button", { name: "打开上下文透视" })).toHaveCount(0);
  targetUuid = randomUUID();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const consent = page.getByRole("button", { name: "确认不带上下文" });
  await expect(consent).toBeVisible();
  await send(page).click();
  expect(plainPosts).toBe(0);
  targetUuid = workstationUuid;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(consent).toHaveCount(0);
  const accepted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks") && response.status() === 201);
  await send(page).click();
  const response = await accepted;
  expect(response.request().postDataJSON()).not.toHaveProperty("context");
  expect(response.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
  expect(plainPosts).toBe(1);
  await page.unrouteAll({ behavior: "wait" });
});

test("绑定的工作机 UUID 变化，待确认请求停止重放", async ({ page, workstation }) => {
  const { origin } = workstation;
  let newUuid: string | undefined;
  let posts = 0;
  let reads = 0;
  await page.route("**/api/bootstrap", async route => {
    if (!newUuid) return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), workstationUuid: newUuid } });
  });
  await page.route("**/api/tasks/context", route => {
    posts++;
    return route.abort("connectionreset");
  });
  await page.route("**/api/commands/*", route => {
    if (!newUuid) return route.fulfill({ status: 503 });
    reads++;
    return route.continue();
  });
  await page.goto(`${origin}/?new`);
  await input(page).fill("目标更换后保留待确认派发");
  const unavailable = page.waitForResponse(response => new URL(response.url()).pathname.includes("/api/commands/") &&
    response.status() === 503);
  await send(page).click();
  await unavailable;
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  newUuid = randomUUID();
  await page.reload();
  await expect(page.getByRole("region", { name: "待恢复派发" })).toContainText("工作机身份已变化");
  expect(posts).toBe(1);
  expect(reads).toBe(0);
  await page.unrouteAll({ behavior: "wait" });
});

const touchMemoryTest = test.extend({ hasTouch: true });
touchMemoryTest("手机触屏记忆中心栏目按钮不低于 38px，编辑框保持多行高度", async ({ page, workstation }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${workstation.origin}/?memory`);
  const tabs = page.getByRole("navigation", { name: "记忆中心栏目" }).getByRole("button");
  await expect(tabs.first()).toBeVisible();
  const heights = await tabs.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height));
  expect(heights.length).toBeGreaterThan(0);
  for (const height of heights) expect(height).toBeGreaterThanOrEqual(38);
  await tabs.filter({ hasText: "记忆文件" }).tap();
  await page.getByRole("button", { name: "USER.md" }).tap();
  const body = page.getByRole("textbox", { name: "USER.md" });
  await expect(body).toBeVisible();
  // The editor's 8rem floor, not the single-line 32px one.
  expect((await body.boundingBox())!.height).toBeGreaterThanOrEqual(100);
});

test("记忆中心按 ETag 编辑，冲突后保留编辑正文，放弃后读到新版本", async ({ page, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const userRules = join(memoryRoot, "system", "USER.md");
  await page.goto(`${origin}/?new`);
  await page.getByRole("link", { name: "记忆", exact: true }).click();
  await expect(page.getByRole("heading", { name: "记忆中心" })).toBeVisible();
  await page.getByRole("button", { name: "记忆文件" }).click();
  await page.getByRole("button", { name: "USER.md" }).click();
  const editor = page.getByRole("textbox", { name: "USER.md" });
  await expect(editor).toHaveValue(/始终保留原始证据/);
  await editor.fill("# 私人规则\n\n本次编辑草稿\n");
  await writeFile(userRules, "# 私人规则\n\n外部编辑版本\n");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText(/记忆文件已被修改/);
  await expect(editor).toHaveValue(/本次编辑草稿/);
  expect(await readFile(userRules, "utf8")).toContain("外部编辑版本");

  // Switching files or sections keeps the unsaved text.
  await page.getByRole("button", { name: "近期动态" }).click();
  await page.getByRole("button", { name: "记忆文件" }).click();
  await expect(editor).toHaveValue(/本次编辑草稿/);
  await page.getByRole("button", { name: "放弃修改" }).click();
  await expect(editor).toHaveValue(/外部编辑版本/);
});

test("新建主题、查看差异、撤销较早的变更，且撤销本身可再撤销", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.goto(`${origin}/?memory`);
  await expect(page.getByText("还没有记忆变更", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "记忆文件" }).click();
  await page.getByRole("combobox", { name: "记忆范围" }).selectOption(projectId);
  await page.getByRole("textbox", { name: "新主题" }).fill("session-fork");
  await page.getByRole("button", { name: "新建", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "topics/session-fork.md" });
  for (const text of ["第一版约束", "第二版约束"]) {
    await editor.fill(`# 会话分叉\n> 摘要：${text}\n\n正文\n`);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("已保存。")).toBeVisible();
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  }
  await page.getByRole("button", { name: "INDEX.md" }).click();
  const index = page.getByRole("textbox", { name: "INDEX.md" });
  await expect(index).toHaveValue(/topics\/session-fork\.md：第二版约束/);
  await expect(index).not.toBeEditable();

  await page.getByRole("button", { name: "近期动态" }).click();
  const changes = page.getByRole("region", { name: "近期动态" }).getByRole("listitem");
  await expect(changes).toHaveCount(2);
  await changes.first().getByText("编辑 topics/session-fork.md").click();
  await expect(changes.first().locator("del")).toContainText("第一版约束");
  await expect(changes.first().locator("ins")).toContainText("第二版约束");
  await changes.last().getByRole("button", { name: "恢复到此次变更前（将覆盖之后 1 次更新）" }).click();
  await expect(changes).toHaveCount(3);
  const { projectKey } = await (await request.get(`${origin}/api/memory/files?projectId=${projectId}`)).json();
  const file = `${origin}/api/memory/file?${new URLSearchParams({ projectId, path: `projects/${projectKey}/topics/session-fork.md` })}`;
  expect((await (await request.get(file)).json()).etag).toBeNull();
  await changes.first().getByRole("button", { name: "撤销", exact: true }).click();
  await expect(changes).toHaveCount(4);
  expect((await (await request.get(file)).json()).content).toContain("第二版约束");
  await changes.first().getByText("撤回：", { exact: false }).click();
  await changes.first().getByRole("button", { name: "编辑文件" }).click();
  await expect(editor).toHaveValue(/第二版约束/);
});

test("整编模型配置错误时提示暂停，刷新后恢复手动触发", async ({ page, workstation }) => {
  let paused = true;
  const reason = "整编模型配置错误，请检查配置并重启工作机。";
  await page.route("**/api/memory/overview", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), consolidator: { enabled: true, running: false, lastRunAt: null,
      stalledProjects: paused ? 0 : 1, pausedReason: paused ? reason : undefined } } });
  });
  await page.goto(`${workstation.origin}/?memory`);
  await page.getByRole("button", { name: "状态与维护" }).click();
  const run = page.getByRole("button", { name: "立即整编一次" });
  await expect(page.getByText(reason)).toBeVisible();
  await expect(run).toBeDisabled();
  paused = false;
  await page.getByRole("button", { name: "刷新状态" }).click();
  await expect(page.getByText(/1 个项目连续失败/)).toBeVisible();
  await expect(run).toBeEnabled();
  await expect(page.getByText(reason)).toHaveCount(0);
});

test("切换栏目等待概览时沿用只读权限，不短暂出现写入按钮", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const saved = await request.post(`${origin}/api/memory/file`, { headers: { "Idempotency-Key": randomUUID() },
    data: { path: "system/observed-preferences.md", content: "- 使用中文\n", expectedEtag: null } });
  expect(saved.status()).toBe(200);
  const held = Promise.withResolvers<void>();
  let overviews = 0;
  await page.route("**/api/memory/overview", async route => {
    if (++overviews > 1) await held.promise;
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), writable: false } });
  });
  await page.goto(`${origin}/?memory`);
  await expect(page.getByRole("region", { name: "近期动态" }).getByRole("listitem")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "撤销", exact: true })).toHaveCount(0);
  const settled = overviews;
  // Record every write button that is ever attached, however briefly.
  await page.evaluate(() => {
    const seen: string[] = (window as any).writeButtons = [];
    new MutationObserver(() => {
      for (const button of document.querySelectorAll(".memory-center button")) {
        if (["撤销", "保存", "立即整编一次"].includes(button.textContent!.trim())) seen.push(button.textContent!);
      }
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByRole("button", { name: "记忆文件" }).click();
  await page.getByRole("button", { name: "USER.md" }).click();
  await expect(page.getByRole("textbox", { name: "USER.md" })).not.toBeEditable();
  await page.getByRole("button", { name: "状态与维护" }).click();
  await expect(page.getByText("· 只读")).toBeVisible();
  await page.getByRole("button", { name: "近期动态" }).click();
  await expect(page.getByRole("region", { name: "近期动态" }).getByRole("listitem")).toHaveCount(1);
  expect(overviews).toBeGreaterThan(settled);
  held.resolve();
  await expect(page.getByRole("button", { name: "撤销", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).writeButtons)).toEqual([]);
  await page.unrouteAll({ behavior: "wait" });
});

test("仅维护页读取 Git，读取慢或失败不影响概览和整编，离开时取消", async ({ page, workstation }) => {
  let held = Promise.withResolvers<void>();
  let reply: { status: number; json: object } = { status: 503, json: { error: "Git 暂时不可用" } };
  let gitReads = 0;
  await page.route("**/api/memory/git", async route => {
    gitReads++;
    await held.promise;
    await route.fulfill(reply).catch(() => {});
  });
  await page.route("**/api/memory/overview", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(),
      consolidator: { enabled: true, running: false, lastRunAt: null, stalledProjects: 0 } } });
  });
  await page.route("**/api/memory/dream", route => route.fulfill({ status: 202, json: { accepted: true } }));
  await page.goto(`${workstation.origin}/?memory`);
  await expect(page.getByText("还没有记忆变更", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "记忆文件" }).click();
  await expect(page.getByRole("button", { name: "USER.md" })).toBeVisible();
  expect(gitReads).toBe(0);

  const maintenance = page.getByRole("button", { name: "状态与维护" });
  const git = page.getByRole("group", { name: "Git 状态" });
  await maintenance.click();
  await expect(page.getByText("· 可读写")).toBeVisible();
  await expect.poll(() => gitReads).toBe(1);
  await expect(git).toHaveCount(0);
  await page.getByRole("button", { name: "立即整编一次" }).click();
  await expect(page.getByText("已开始整编", { exact: false })).toBeVisible();

  const cancelled = page.waitForEvent("requestfailed", request => request.url().endsWith("/api/memory/git"));
  await page.getByRole("button", { name: "近期动态" }).click();
  await cancelled;
  held.resolve();
  await maintenance.click();
  await expect(git.getByRole("alert")).toHaveText("Git 暂时不可用");
  await expect(page.getByRole("button", { name: "立即整编一次" })).toBeEnabled();
  reply = { status: 200, json: { available: true, status: "?? system/draft.md", log: "abc1234 2026-12-31" } };
  await git.getByRole("button", { name: "重新读取" }).click();
  await git.getByText("日志").click();
  await expect(git).toContainText("abc1234 2026-12-31");
  await expect(git.getByRole("alert")).toHaveCount(0);
  reply = { status: 200, json: { available: false, status: "", log: "" } };
  await page.getByRole("button", { name: "刷新状态" }).click();
  await expect(git).toHaveCount(0);
  await page.unrouteAll({ behavior: "wait" });
});

for (const confirmed of [true, false]) {
  test(`${confirmed ? "预览确认" : "未确认的记忆开关"}后首次发送前工作机关闭记忆，保留原草稿并要求明确同意普通派发`, async ({ page, workstation }) => {
    const { origin } = workstation;
    let memoryOff = false;
    let plainPosts = 0;
    await page.route("**/api/bootstrap", async route => {
      if (!memoryOff) return route.continue();
      const response = await route.fetch();
      await route.fulfill({ response, json: withoutMemory(await response.json()) });
    });
    await page.route("**/api/tasks", route => {
      if (route.request().method() === "POST") plainPosts++;
      return route.continue();
    });
    const instruction = "确认后关闭记忆，保留本次指令";
    await page.goto(`${origin}/?new`);
    await input(page).fill(instruction);
    const capsule = page.getByRole("button", { name: "打开上下文透视" });
    await capsule.click();
    const inspector = page.getByRole("dialog", { name: "上下文透视" });
    if (confirmed) await inspector.getByRole("button", { name: "确认本次上下文" }).click();
    else {
      await inspector.getByRole("checkbox", { name: "本次装配记忆" }).uncheck();
      await inspector.getByRole("button", { name: "关闭透视" }).click();
    }
    memoryOff = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(capsule).toHaveCount(0);
    await send(page).click();
    await expect(input(page)).toHaveText(instruction);
    expect(plainPosts).toBe(0);
    await page.getByRole("button", { name: "确认不带上下文" }).click();
    const accepted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks") && response.status() === 201);
    await send(page).click();
    const response = await accepted;
    expect(response.request().postDataJSON()).not.toHaveProperty("context");
    expect(plainPosts).toBe(1);
    await expect(page.locator(".assignment")).toContainText("测试结果 1");
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("恢复另一标签页的已保存草稿时，关闭记忆后仍须同意普通派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const instruction = "另存并确认带上下文的指令";
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill(instruction);
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  const disabledBootstrap = withoutMemory(await (await request.get(`${origin}/api/bootstrap`)).json());
  const { workstationUuid } = disabledBootstrap;
  await expect.poll(() => page.evaluate(async projectId => new Promise(resolve => {
    const request = indexedDB.open("windrose-text-drafts", 1);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction("drafts").objectStore("drafts").get(`windrose.draft.${JSON.stringify(["project", projectId])}`);
      read.onsuccess = () => { db.close(); resolve(read.result?.at(-1)?.contextReview ?? null); };
    };
  }), projectId)).toEqual({ workstationUuid });

  const next = await page.context().newPage();
  let plainPosts = 0;
  await next.route("**/api/bootstrap", route => route.fulfill({ json: disabledBootstrap }));
  await next.route("**/api/tasks", route => {
    if (route.request().method() === "POST") plainPosts++;
    return route.continue();
  });
  try {
    await next.goto(`${origin}/?new`);
    expect(await next.evaluate(() => Object.keys(sessionStorage).some(key => key.includes("context.review")))).toBe(false);
    await next.getByRole("button", { name: "派发选项" }).click();
    await next.locator(".pwa-draft-version").filter({ hasText: instruction }).getByRole("button", { name: "恢复" }).click();
    await next.keyboard.press("Escape");
    await expect(input(next)).toHaveText(instruction);
    await expect(next.getByRole("button", { name: "确认不带上下文" })).toBeVisible();
    await send(next).click();
    expect(plainPosts).toBe(0);
  } finally {
    await next.close();
  }
});

for (const [preference, reloadBeforeRecovery, changeSessionMode] of [
  ["保留文本草稿", false, false], ["保留派发设置", false, false], ["保留派发设置", true, false],
  ["保留派发设置", false, true],
] as const) {
  const scenario = changeSessionMode ? "待取回时显式切换会话方式" : reloadBeforeRecovery ? "刷新后取回" : "直接取回";
  test(`工作机关闭记忆后的自动上下文草稿再次确认才发送（${preference}，${scenario}）`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const disabledBootstrap = withoutMemory(await (await request.get(`${origin}/api/bootstrap`)).json());
    let memoryOff = false;
    let originalKey: string | undefined;
    const instruction = "自动上下文派发遇到工作机关闭记忆";
    await page.route("**/api/bootstrap", route => memoryOff
      ? route.fulfill({ json: disabledBootstrap }) : route.continue());
    await page.route(url => isBoundRequest(url.href, "/api/tasks/context"), route => {
      originalKey = route.request().headers()["idempotency-key"];
      memoryOff = true;
      return route.fulfill({ status: 404, json: memoryDisabled });
    });
    await page.goto(`${origin}/?new`);
    await page.getByRole("button", { name: "派发选项" }).click();
    await page.getByRole("checkbox", { name: preference }).check();
    await page.keyboard.press("Escape");
    await input(page).fill(instruction);
    const independentDraft = "另一标签页的独立派发草稿";
    if (preference === "保留派发设置") {
      const alternate = await page.context().newPage();
      try {
        await alternate.goto(`${origin}/?new`);
        await input(alternate).fill(independentDraft);
        await alternate.getByRole("button", { name: "派发选项" }).click();
        await expect(alternate.locator(".pwa-draft-version").filter({ hasText: independentDraft })).toBeVisible();
      } finally { await alternate.close(); }
    }
    await send(page).click();
    await expect(page.getByRole("region", { name: "待恢复派发", exact: true })).toBeVisible();
    if (changeSessionMode) {
      await page.route("**/api/sessions?**", route => route.fulfill({ json: {
        sessions: [{ sessionId: "restored-session", title: "已有会话" }],
      } }));
      await chooseSessionMode(page, "existing");
      await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("restored-session");
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "派发选项" }).click();
      await expect(page.locator(".pwa-draft-version").filter({ hasText: instruction })).toBeVisible();
      await page.keyboard.press("Escape");
    }
    if (reloadBeforeRecovery) {
      await page.reload();
    }
    async function recoverOriginal() {
      const recovery = await openPendingNotice(page, "待恢复派发");
      await expect(recovery).toContainText("工作机已关闭记忆且原请求未入库");
      const accept = (dialog: Dialog) => dialog.accept();
      page.on("dialog", accept);
      try {
        await recovery.getByRole("button", { name: "取回派发草稿" }).click();
        await expect(recovery).toHaveCount(0);
        await expect(input(page)).toHaveText(instruction);
      } finally { page.off("dialog", accept); }
    }
    if (!changeSessionMode) await recoverOriginal();

    const next = await page.context().newPage();
    const ordinaryKeys: string[] = [];
    try {
      await next.route("**/api/bootstrap", route => route.fulfill({ json: disabledBootstrap }));
      await next.route(url => isBoundRequest(url.href, "/api/tasks"), route => {
        if (route.request().method() === "POST") ordinaryKeys.push(route.request().headers()["idempotency-key"]);
        return route.continue();
      });
      await next.goto(`${origin}/?new`);
      await next.getByRole("button", { name: "派发选项" }).click();
      const saved = next.locator(".pwa-draft-version").filter({ hasText: instruction });
      await expect(saved).toHaveCount(1);
      if (preference === "保留派发设置") {
        await expect(next.locator(".pwa-draft-version").filter({ hasText: independentDraft })).toBeVisible();
      }
      await saved.getByRole("button", { name: "恢复" }).click();
      await next.keyboard.press("Escape");
      await expect(input(next)).toHaveText(instruction);
      if (changeSessionMode) {
        await expect(sessionToolbar(next)).toHaveAttribute("data-session-mode", "existing");
        await recoverOriginal();
        await expect(sessionToolbar(page)).toHaveAttribute("data-session-mode", "new");
        await chooseSessionMode(next, "new");
      }
      const consent = next.getByRole("button", { name: "确认不带上下文" });
      await expect(consent).toBeVisible();
      await send(next).click();
      expect(ordinaryKeys).toEqual([]);
      await consent.click();
      const accepted = next.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks") && response.status() === 201);
      await send(next).click();
      const sent = (await accepted).request();
      expect(sent.postDataJSON()).not.toHaveProperty("context");
      expect(ordinaryKeys).toEqual([sent.headers()["idempotency-key"]]);
      expect(ordinaryKeys[0]).not.toBe(originalKey);
      await expect(next.locator(".assignment")).toContainText("测试结果 1");
    } finally {
      await next.unrouteAll({ behavior: "wait" });
      await next.close();
      await page.unrouteAll({ behavior: "wait" });
    }
  });
}

for (const kind of ["记忆编辑", "上下文派发"]) {
  test(`首次${kind}绑定页面所见工作机，目标替换时拒绝`, async ({ page, workstation }) => {
    const { origin, memoryRoot } = workstation;
    const oldIdentity = randomUUID();
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...(await response.json()), workstationUuid: oldIdentity } });
    });
    await page.route("**/api/composer-defaults?*", async route => {
      const headers = route.request().headers();
      delete headers["x-windrose-expected-workstation"];
      await route.fulfill({ response: await route.fetch({ headers }) });
    });
    const edit = kind === "记忆编辑";
    const userRules = join(memoryRoot, "system", "USER.md");
    const original = await readFile(userRules, "utf8");
    await page.goto(`${origin}/?${edit ? "memory" : "new"}`);
    const instruction = "旧页面原本要发送的正文";
    if (edit) {
      await page.getByRole("button", { name: "记忆文件" }).click();
      await page.getByRole("button", { name: "USER.md" }).click();
      await expect(page.getByRole("textbox", { name: "USER.md" })).toHaveValue(original);
      await page.getByRole("textbox", { name: "USER.md" }).fill(instruction);
    } else await input(page).fill(instruction);
    const path = edit ? "/api/memory/file" : "/api/tasks/context";
    const rejected = page.waitForResponse(response => (edit ? response.url() === origin + path : isBoundRequest(response.url(), path)) &&
      response.request().method() === "POST");
    await (edit ? page.getByRole("button", { name: "保存", exact: true }) : send(page)).click();
    const response = await rejected;
    expect(response.request().headers()["x-windrose-expected-workstation"]).toBe(oldIdentity);
    expect(response.status()).toBe(409);
    expect((await response.json()).errorCode).toBe("WORKSTATION_IDENTITY_CHANGED");
    if (edit) {
      await expect(page.getByRole("textbox", { name: "USER.md" })).toHaveValue(instruction);
      expect(await readFile(userRules, "utf8")).toBe(original);
    } else {
      await expect(input(page)).toHaveText(instruction);
      await expect(page.getByRole("alert").filter({ hasText: /工作机身份已变化。原请求已保留/ })).toBeVisible();
      expect(workstation.executions).toBe(0);
    }
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("不带上下文的同意绑定当时 UUID，错机及重试也保留原身份", async ({ page, workstation }) => {
  const { origin } = workstation;
  const priorWorkstation = randomUUID();
  let memoryOff = false;
  let posts = 0;
  let receiptLookups = 0;
  await page.route("**/api/bootstrap", async route => {
    if (!memoryOff) return route.continue();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...withoutMemory(await response.json()), workstationUuid: priorWorkstation } });
  });
  await page.route("**/api/composer-defaults?*", async route => {
    const headers = route.request().headers();
    delete headers["x-windrose-expected-workstation"];
    await route.fulfill({ response: await route.fetch({ headers }) });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    if (++posts === 1) return route.abort("connectionreset");
    return route.continue();
  });
  await page.route("**/api/commands/*", route => ++receiptLookups === 1
    ? route.fulfill({ status: 503 }) : route.continue());
  await page.goto(`${origin}/?new`);
  const instruction = "仍已绑定同意时的工作机";
  await input(page).fill(instruction);
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  memoryOff = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.getByRole("button", { name: "确认不带上下文" }).click();
  const first = page.waitForRequest(request => isBoundRequest(request.url(), "/api/tasks") && request.method() === "POST");
  await send(page).click();
  const started = await first;
  expect(started.headers()["x-windrose-expected-workstation"]).toBe(priorWorkstation);
  expect(started.postDataJSON()).not.toHaveProperty("context");
  const pending = await openPendingNotice(page, "待核对提交");
  const checked = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${started.headers()["idempotency-key"]}`) &&
    response.status() === 409);
  await pending.getByRole("button", { name: "重试原请求" }).click();
  expect((await checked).request().headers()["x-windrose-expected-workstation"]).toBe(priorWorkstation);
  // Receipt verification is also bound, so the new workstation rejects before a replayed POST.
  await expect(page.getByRole("alert").filter({ hasText: /工作机身份已变化。原请求已保留/ })).toBeVisible();
  expect(posts).toBe(1);
  await expect(input(page)).toHaveText(instruction);
  expect(workstation.executions).toBe(0);
  await page.unrouteAll({ behavior: "wait" });
});

test("恢复草稿时丢弃上一草稿的上下文覆盖，并重新预览所选草稿", async ({ page, workstation }) => {
  const { origin } = workstation;
  const oldText = "先保存使用记忆的草稿";
  const newText = "后来关闭记忆的另一份草稿";
  async function toggleMemory(activePage, enabled: boolean) {
    await activePage.getByRole("button", { name: "打开上下文透视" }).click();
    const inspector = activePage.getByRole("dialog", { name: "上下文透视" });
    const toggle = inspector.getByRole("checkbox", { name: "本次装配记忆" });
    await toggle.setChecked(!enabled);
    await toggle.setChecked(enabled);
    await inspector.getByRole("button", { name: "关闭透视" }).click();
  }

  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill(oldText);
  await toggleMemory(page, true);
  await expect.poll(() => page.evaluate(async id => new Promise(resolve => {
    const request = indexedDB.open("windrose-text-drafts", 1);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction("drafts").objectStore("drafts").get(`windrose.draft.${JSON.stringify(["project", id])}`);
      read.onsuccess = () => { db.close(); resolve(read.result?.at(-1)?.contextReview?.overrides ?? false); };
    };
  }), projectId)).toBe(true);

  const next = await page.context().newPage();
  try {
    await next.goto(`${origin}/?new`);
    await input(next).fill(newText);
    await toggleMemory(next, false);
    await next.getByRole("button", { name: "派发选项" }).click();
    next.once("dialog", dialog => dialog.accept());
    await next.locator(".pwa-draft-version").filter({ hasText: oldText }).getByRole("button", { name: "恢复" }).click();
    await next.keyboard.press("Escape");
    await expect(input(next)).toHaveText(oldText);
    await send(next).click();
    const inspector = next.getByRole("dialog", { name: "上下文透视" });
    await expect(inspector.getByRole("button", { name: "确认本次上下文" })).toBeEnabled();
    await expect(inspector.getByRole("checkbox", { name: "本次装配记忆" })).toBeChecked();
    expect(workstation.executions).toBe(0);
  } finally {
    await next.close();
  }
});
