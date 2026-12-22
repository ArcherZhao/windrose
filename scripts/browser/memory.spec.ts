import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Dialog } from "@playwright/test";
import { projectId, test } from "./fixtures.ts";
import { chooseSessionMode, createDeliveredTask, input, isBoundRequest, openPendingNotice, send, sessionToolbar } from "./helpers.ts";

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
  expect(compactBody.summary.staticTokens).toBeGreaterThan(0);
  expect(compactBody).not.toHaveProperty("compiledPrompt");
  expect(compactBody).not.toHaveProperty("previewDigest");
  const button = page.getByRole("button", { name: "打开上下文透视" });
  await expect(button).toHaveAttribute("title", /上下文 · 静态 \d+/);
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

  test("同一旧机重试普通派发沿用原键，迟到的原请求只执行一次", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    let original: { key: string; input: unknown; mediaType: string } | undefined;
    let allowLateRequest = false;
    let receiptReads = 0;
    const retries: string[] = [];
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      const { workstationUuid, ...oldBootstrap } = await response.json();
      await route.fulfill({ response, json: oldBootstrap });
    });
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

    const instruction = "同一旧机只执行一次";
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

  for (const existingRecord of [false, true]) {
    test(`旧机断线后切到新机，${existingRecord ? "已有缺字段" : "新保存"}请求只核对回执`, async ({ page, workstation }) => {
      let newWorkstation = false;
      let requestKey = "";
      let newSubmissions = 0;
      await page.route("**/api/bootstrap", async route => {
        if (newWorkstation) return route.continue();
        const response = await route.fetch();
        const { workstationUuid, ...oldBootstrap } = await response.json();
        await route.fulfill({ response, json: oldBootstrap });
      });
      await page.route("**/api/tasks", route => {
        if (route.request().method() !== "POST") return route.continue();
        if (newWorkstation) {
          newSubmissions++;
          return route.continue();
        }
        requestKey = route.request().headers()["idempotency-key"];
        return route.abort("connectionreset");
      });

      await page.goto(`${workstation.origin}/?new`);
      await input(page).fill("原指令只面向旧工作机");
      await send(page).click();
      const pending = page.getByRole("region", { name: "待核对提交" });
      await expect(pending).toBeVisible();
      const originalIdentity = await page.evaluate(({ requestKey, existingRecord }) => {
        const key = `windrose.pending.${requestKey}`;
        const command = JSON.parse(localStorage.getItem(key)!);
        const identity = command.workstationUuid;
        if (existingRecord) {
          delete command.workstationUuid;
          localStorage.setItem(key, JSON.stringify(command));
        }
        return identity;
      }, { requestKey, existingRecord });

      newWorkstation = true;
      const lookup = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(`/api/commands/${requestKey}`));
      await page.reload();
      expect((await lookup).status()).toBe(404);
      const recovery = await openPendingNotice(page, "待恢复派发");
      await expect(recovery).toBeVisible();
      expect(newSubmissions).toBe(0);
      expect(workstation.executions).toBe(0);
      if (!existingRecord) expect(originalIdentity).toBeNull();
      page.once("dialog", dialog => dialog.accept());
      await recovery.getByRole("button", { name: "取回派发草稿" }).click();
      await expect(input(page)).toHaveText("原指令只面向旧工作机");
    });
  }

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
  test(`工作机降级后只查询原回执，${received ? "恢复已受理派发" : "保留未入库草稿"}`, async ({ page, workstation }) => {
    const { origin } = workstation;
    let downgrade = false;
    let contextPosts = 0;
    let legacyPosts = 0;
    let receiptReads = 0;
    let key = "";
    await page.route("**/api/bootstrap", async route => {
      if (!downgrade) return route.continue();
      const response = await route.fetch();
      const { capabilities, workstationUuid, memory, ...data } = await response.json();
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/tasks/context", async route => {
      key = route.request().headers()["idempotency-key"];
      contextPosts++;
      if (received) expect((await route.fetch()).status()).toBe(201);
      await route.abort("connectionreset");
    });
    await page.route("**/api/tasks", route => {
      if (route.request().method() === "POST") legacyPosts++;
      return route.continue();
    });
    await page.route("**/api/commands/*", route => {
      if (!downgrade) return route.fulfill({ status: 503 });
      if (route.request().url().endsWith(key)) receiptReads++;
      return route.continue();
    });
    const instruction = received ? "原上下文已执行" : "工作机降级仍保留原草稿";
    await page.goto(`${origin}/?new`);
    await input(page).fill(instruction);
    const initialLookup = page.waitForResponse(response => response.url().endsWith(`/api/commands/${key}`) &&
      response.status() === 503);
    await send(page).click();
    await initialLookup;
    const pending = await openPendingNotice(page, "待核对提交");
    await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
    downgrade = true;
    await page.reload();
    if (received) {
      await page.getByRole("link", { name: "查看已受理任务" }).click();
      await expect(page.getByRole("heading", { name: instruction, exact: true })).toBeVisible();
      await expect(pending).toHaveCount(0);
      await expect.poll(() => workstation.executions).toBe(1);
    } else {
      const recovery = await openPendingNotice(page, "待恢复派发");
      await expect(recovery).toContainText("工作机已降级且原请求未入库");
      await expect.poll(() => workstation.executions).toBe(0);
      page.once("dialog", dialog => dialog.accept());
      await recovery.getByRole("button", { name: "取回派发草稿" }).click();
      await expect(input(page)).toHaveText(instruction);
      await expect(recovery).toHaveCount(0);
    }
    expect(receiptReads).toBe(1);
    expect(contextPosts).toBe(1);
    expect(legacyPosts).toBe(0);
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("版本化入口返回 404 时保留草稿，用户明确恢复后仍绑定目标工作机", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { workstationUuid } = bootstrap;
  let targetUuid = workstationUuid;
  let legacyPosts = 0;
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
  await page.route("**/api/tasks/context", route => route.fulfill({ status: 404, json: { error: "Route not found" } }));
  await page.route("**/api/commands/*", route => {
    receiptReads++;
    return route.continue();
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() === "POST") legacyPosts++;
    return route.continue();
  });
  await page.goto(`${origin}/?new`);
  await input(page).fill("明确切换为普通派发");
  await send(page).click();
  const recovery = await openPendingNotice(page, "待恢复派发");
  await expect(recovery).toContainText("工作机已降级且原请求未入库");
  expect(receiptReads).toBe(1);
  expect(legacyPosts).toBe(0);
  page.once("dialog", dialog => dialog.accept());
  await recovery.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("明确切换为普通派发");
  await expect(page.getByRole("button", { name: "打开上下文透视" })).toHaveCount(0);
  targetUuid = randomUUID();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const consent = page.getByRole("button", { name: "确认不带上下文" });
  await expect(consent).toBeVisible();
  await send(page).click();
  expect(legacyPosts).toBe(0);
  targetUuid = workstationUuid;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(consent).toHaveCount(0);
  const accepted = page.waitForResponse(response => isBoundRequest(response.url(), "/api/tasks") && response.status() === 201);
  await send(page).click();
  const response = await accepted;
  expect(response.request().postDataJSON()).not.toHaveProperty("context");
  expect(response.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
  expect(legacyPosts).toBe(1);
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
touchMemoryTest("手机触屏记忆中心栏目按钮不低于 44px，摘录正文框保持多行高度", async ({ page, workstation }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${workstation.origin}/?memory`);
  const tabs = page.getByRole("navigation", { name: "记忆中心栏目" }).getByRole("button");
  await expect(tabs.first()).toBeVisible();
  const heights = await tabs.evaluateAll(buttons => buttons.map(button => button.getBoundingClientRect().height));
  expect(heights.length).toBeGreaterThan(0);
  for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
  await tabs.filter({ hasText: "显式摘录" }).tap();
  await page.getByRole("combobox", { name: "摘录来源" }).selectOption("manual");
  const body = page.getByRole("textbox", { name: "摘录正文" });
  await expect(body).toBeVisible();
  // The editor's 8rem floor, not the single-line 32px one.
  expect((await body.boundingBox())!.height).toBeGreaterThanOrEqual(100);
});

test("记忆中心按 ETag 编辑，冲突后保留编辑正文", async ({ page, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const userRules = join(memoryRoot, "system", "USER.md");
  await page.goto(`${origin}/?new`);
  await page.getByRole("link", { name: "记忆", exact: true }).click();
  await expect(page.getByRole("heading", { name: "记忆中心" })).toBeVisible();
  await page.getByRole("button", { name: "USER.md" }).click();
  const editor = page.getByRole("textbox", { name: "文件正文" });
  await expect(editor).toHaveValue(/始终保留原始证据/);
  await editor.fill("# 私人规则\n\n本次编辑草稿\n");
  await writeFile(userRules, "# 私人规则\n\n外部编辑版本\n");
  const conflict = page.waitForResponse(response => response.url() === `${origin}/api/memory/items` && response.request().method() === "POST");
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  expect((await conflict).status()).toBe(409);
  await expect(editor).toHaveValue(/本次编辑草稿/);
  expect(await readFile(userRules, "utf8")).toContain("外部编辑版本");
});

test("自动入库可查证据、普通编辑、显式背书及标为过时", async ({ page, request, workstation }) => {
  const { origin, memoryRoot, databasePath } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const taskId = await createDeliveredTask(origin, request, "作为自动入库证据的工具交付");
  const { assignments: [assignment] } = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const evidence = `wr://${workstationUuid}/result/${assignment.result.resultId}#chars=0-6`;
  const entries = [
    { id: "dream-auto-editor", title: "保留夹具证据" },
    { id: "dream-auto-supersede", title: "淘汰旧环境依赖" },
  ];
  const reason = "证据可追溯";
  const model = "reviewed-browser-model";
  const scope = `project:${projectKey}`;
  const projectRoot = join(memoryRoot, "projects", projectKey);
  await mkdir(join(projectRoot, "facts"), { recursive: true });
  await writeFile(join(projectRoot, "project.meta.json"), JSON.stringify({ kind: "local", projectId, workstationUuid }));
  const db = new DatabaseSync(databasePath);
  try {
    for (const { id, title } of entries) {
      const path = `projects/${projectKey}/facts/${id}.md`;
      const content = `---\nid: ${id}\nkind: fact\nscope: ${scope}\nstatus: active\ntrust: tool_output\nconfidence: 0.65\n` +
        `admitted_by: auto_review\nadmitted_model: ${model}\nevidence_refs: ["${evidence}"]\nentities: [${title}]\n---\n# ${title}\n`;
      await writeFile(join(memoryRoot, path), content);
      const proposalEtag = createHash("sha256").update(id).digest("hex");
      const requestId = `auto:${id}:${proposalEtag.slice(0, 16)}`;
      const acceptedAt = new Date().toISOString();
      db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, 'approve', 'dream-auto', ?, ?)").run(id, requestId, acceptedAt);
      db.prepare("INSERT INTO command_receipts VALUES ('dream-auto', ?, ?, 200, ?)").run(requestId, proposalEtag,
        JSON.stringify({ proposalId: id, decision: "approve", path, proposalEtag, sourceProjectId: projectId, projectName: "浏览器项目" }));
      db.prepare("INSERT INTO memory_dream_reviews VALUES (?, ?, ?, ?, ?)").run(workstationUuid, id, proposalEtag, model,
        JSON.stringify({ status: "ready", recommendation: "approve", riskTier: "low", reason, createdAt: acceptedAt }));
    }
  } finally { db.close(); }
  const [editEntry, retiredEntry] = entries;

  await page.goto(`${origin}/?new`);
  await input(page).fill(editEntry.title);
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  const inspector = page.getByRole("dialog", { name: "上下文透视" });
  const included = inspector.locator("section").filter({ has: page.getByRole("heading", { name: "已挂载记忆" }) });
  const includedEntry = included.getByRole("listitem").filter({ hasText: editEntry.title });
  await expect(includedEntry).toContainText(/工具报告.*自动入库/);
  await inspector.getByRole("button", { name: "关闭透视" }).click();

  await page.getByRole("link", { name: "记忆", exact: true }).click();
  const inboxTab = page.getByRole("button", { name: "待审收件箱", exact: true });
  await inboxTab.click();
  const recent = page.getByRole("region", { name: "近期自动入库" });
  await expect(page.getByText(/已自动清理重复提案/)).toHaveCount(0);
  const editable = recent.getByRole("listitem").filter({ hasText: editEntry.title });
  await expect(editable).toContainText("浏览器项目");
  await expect(editable).toContainText(reason);
  await expect(editable).toContainText(model);
  await editable.getByText(evidence, { exact: true }).click();
  await expect(editable.getByRole("link", { name: "打开来源任务" })).toBeVisible();

  await editable.getByRole("button", { name: "打开编辑" }).click();
  const editor = page.getByRole("textbox", { name: "文件正文" });
  await expect(editor).toHaveValue(new RegExp(editEntry.title));
  const edited = (await editor.inputValue()).replace("trust: tool_output", "trust: user_explicit").replace("admitted_by: auto_review\n", "");
  await editor.fill(`${edited}\n补正一处说明。\n`);
  await expect(page.getByRole("button", { name: "确认为人工背书" })).toBeDisabled();
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存记忆文件" })).toBeVisible();
  const editablePath = join(projectRoot, "facts", `${editEntry.id}.md`);
  const saved = await readFile(editablePath, "utf8");
  expect(saved).toContain("补正一处说明。");
  expect(saved).toContain("trust: tool_output");
  expect(saved).toContain("admitted_by: auto_review");

  await inboxTab.click();
  await editable.getByRole("button", { name: "打开编辑" }).click();
  await expect(editor).toHaveValue(/补正一处说明/);
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "确认为人工背书" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已确认人工背书" })).toBeVisible();
  const endorsed = await readFile(editablePath, "utf8");
  expect(endorsed).toContain("trust: user_explicit");
  expect(endorsed).not.toContain("admitted_by:");

  await inboxTab.click();
  const retired = recent.getByRole("listitem").filter({ hasText: retiredEntry.title });
  page.once("dialog", dialog => dialog.accept());
  await retired.getByRole("button", { name: "标为过时" }).click();
  await expect(retired).toHaveCount(0);
  expect(await readFile(join(projectRoot, "facts", `${retiredEntry.id}.md`), "utf8")).toContain("status: superseded");
});

test.describe("自动清理重复提案", () => {
  test.use({ autoDismissDuplicates: true });

  test("收件箱折叠显示自动清理数，人工驳回不计入", async ({ page, workstation }) => {
    await page.goto(`${workstation.origin}/?memory`);
    await page.getByRole("button", { name: "待审收件箱", exact: true }).click();
    const inbox = page.getByRole("region", { name: "待审收件箱" });
    const summary = inbox.getByText(/已自动清理重复提案 \d+ 条/);
    await expect(summary).toHaveText("已自动清理重复提案 0 条");

    const db = new DatabaseSync(workstation.databasePath);
    try {
      const insert = db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, 'reject', ?, ?, ?)");
      const now = new Date().toISOString();
      insert.run("duplicate-proposal", "dream-auto", "auto:duplicate-proposal:fixture", now);
      insert.run("human-rejection", "owner", "human-request", now);
    } finally { db.close(); }

    const refresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/bootstrap" && response.ok());
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect((await (await refresh).json()).memory.inboxCount).toBe(0);
    await expect(summary).toHaveText("已自动清理重复提案 1 条");
    const description = inbox.getByText("仅清理了与同项目已有有效记忆完全重复的提案。");
    await expect(description).toBeHidden();
    await summary.click();
    await expect(description).toBeVisible();
  });
});

test("模型配置错误时维护页提示暂停，刷新后恢复手动触发", async ({ page, workstation }) => {
  let paused = true;
  let deliveryPaused = false;
  const reason = "Dreaming 模型配置错误，请检查配置并重启工作机。";
  await page.route("**/api/memory/overview", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(),
      dreaming: { enabled: true, running: false, deliveryPaused, pausedReason: paused ? reason : undefined } } });
  });
  await page.goto(`${workstation.origin}/?memory`);
  await page.getByRole("button", { name: "索引与维护" }).click();
  const run = page.getByRole("button", { name: "手动触发 Dreaming" });
  await expect(page.getByText(reason)).toBeVisible();
  await expect(run).toBeDisabled();
  paused = false;
  deliveryPaused = true;
  await page.getByRole("button", { name: "刷新维护状态" }).click();
  await expect(page.getByText(/已暂停交付复盘/)).toBeVisible();
  await expect(run).toBeEnabled();
  await expect(page.getByText(reason)).toHaveCount(0);
});

test("维护页标明自动准入意图并可保留现状结清", async ({ page, request, workstation }) => {
  const { origin, memoryRoot, databasePath } = workstation;
  const { ownerDbUuid } = await (await request.get(`${origin}/api/memory/overview`)).json();
  const { rootUuid } = JSON.parse(await readFile(join(memoryRoot, ".windrose-local", "owner.json"), "utf8"));
  const requestId = "auto:dream-needs-review:fixture";
  const resource = "proposal:dream-needs-review";
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(`INSERT INTO memory_write_intents
      (actor, request_id, request_digest, operation, db_uuid, root, plan, state, updated_at)
      VALUES ('dream-auto', ?, ?, 'decide', ?, ?, ?, 'needs_review', ?)`).run(requestId, "fixture-digest", ownerDbUuid, rootUuid,
      JSON.stringify({ resources: [resource], receipt: { status: 200, body: {} } }), new Date().toISOString());
    db.prepare("INSERT INTO memory_write_resources VALUES (?, 'dream-auto', ?)").run(resource, requestId);
    await page.goto(`${origin}/?memory`);
    await page.getByRole("button", { name: "索引与维护" }).click();
    const intent = page.getByRole("listitem").filter({ hasText: requestId });
    await expect(intent).toContainText("后台自动准入");
    const response = page.waitForResponse(value => value.url().endsWith("/resolve") && value.request().method() === "POST");
    page.once("dialog", dialog => dialog.accept());
    await intent.getByRole("button", { name: "保留现状并结清" }).click();
    const resolved = await response;
    expect(resolved.status()).toBe(200);
    expect(resolved.request().postDataJSON()).toEqual({ resolution: "keep_current", originalActor: "dream-auto" });
    await expect(intent).toHaveCount(0);
    expect(db.prepare("SELECT resource FROM memory_write_resources WHERE resource = ?").get(resource)).toBeUndefined();
  } finally { db.close(); }
});

test("低相关记忆可手动固定，失效条目保持只读", async ({ page, request, workstation }) => {
  const { origin, memoryRoot, receivedPrompts } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const projectRoot = join(memoryRoot, "projects", projectKey);
  const facts = join(projectRoot, "facts");
  await mkdir(facts, { recursive: true });
  await writeFile(join(projectRoot, "project.meta.json"), JSON.stringify({ kind: "local", projectId, workstationUuid }));
  for (const [id, status, content] of [
    ["stable-pin", "active", "石榴配色使用独立样板。"],
    ["retired-pin", "archived", "核对账单应按旧规执行。"],
  ]) {
    await writeFile(join(facts, `${id}.md`), `---
id: ${id}
kind: fact
scope: project:${projectKey}
status: ${status}
trust: user_explicit
---
# ${id}

${content}
`);
  }
  await page.goto(`${origin}/?new`);
  await input(page).fill("核对账单");
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  const dialog = page.getByRole("dialog", { name: "上下文透视" });
  const ineffective = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "尚未生效或已失效" }) });
  await expect(ineffective.getByText("retired-pin", { exact: true })).toBeVisible();
  await expect(ineffective.getByRole("button", { name: "固定", exact: true })).toHaveCount(0);
  const lowRelevance = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "相关度不足" }) });
  await lowRelevance.getByRole("button", { name: "固定", exact: true }).click();
  const included = dialog.locator("section").filter({ has: page.getByRole("heading", { name: "已挂载记忆" }) });
  await expect(included.getByText("stable-pin", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "确认本次上下文" }).click();
  const post = page.waitForRequest(response => isBoundRequest(response.url(), "/api/tasks/context"));
  await send(page).click();
  expect((await post).postDataJSON().context.pinIds).toEqual(["stable-pin"]);
  await expect.poll(() => receivedPrompts.at(-1)).toContain("石榴配色使用独立样板。");
  expect(receivedPrompts.at(-1)).not.toContain("旧规执行");
});

for (const confirmed of [true, false]) {
  test(`${confirmed ? "预览确认" : "未确认的手动剔除"}后首次发送前降级，保留原草稿并要求明确同意普通派发`, async ({ page, workstation }) => {
    const { origin } = workstation;
    let downgrade = false;
    let legacyPosts = 0;
    await page.route("**/api/bootstrap", async route => {
      if (!downgrade) return route.continue();
      const response = await route.fetch();
      const { capabilities, workstationUuid, memory, ...data } = await response.json();
      await route.fulfill({ response, json: data });
    });
    await page.route("**/api/tasks", route => {
      if (route.request().method() === "POST") legacyPosts++;
      return route.continue();
    });
    const instruction = "确认后降级，保留本次指令";
    await page.goto(`${origin}/?new`);
    await input(page).fill(instruction);
    const capsule = page.getByRole("button", { name: "打开上下文透视" });
    await capsule.click();
    const inspector = page.getByRole("dialog", { name: "上下文透视" });
    if (confirmed) await inspector.getByRole("button", { name: "确认本次上下文" }).click();
    else {
      await inspector.getByRole("button", { name: "本次剔除", exact: true }).click();
      await expect(inspector.getByRole("button", { name: "撤销剔除" })).toBeVisible();
      await inspector.getByRole("button", { name: "关闭透视" }).click();
    }
    downgrade = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(capsule).toHaveCount(0);
    await send(page).click();
    await expect(input(page)).toHaveText(instruction);
    expect(legacyPosts).toBe(0);
    await page.getByRole("button", { name: "确认不带上下文" }).click();
    const accepted = page.waitForResponse(response => response.url() === `${origin}/api/tasks` && response.status() === 201);
    await send(page).click();
    const response = await accepted;
    expect(response.request().postDataJSON()).not.toHaveProperty("context");
    expect(response.request().headers()["x-windrose-expected-workstation"]).toBeUndefined();
    expect(legacyPosts).toBe(1);
    await expect(page.locator(".assignment")).toContainText("测试结果 1");
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("摘录回包中断后刷新，先查原回执并只保留一份正文", async ({ page, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const content = "仅保留在原摘录中的私人文字";
  const keys: string[] = [];
  let receiptReads = 0;
  await page.route("**/api/memory/evidence/clip", async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    if (keys.length !== 1) return route.continue();
    expect((await route.fetch()).status()).toBe(201);
    await route.abort("connectionreset");
  });
  await page.route(url => url.pathname === "/api/memory/write-receipts", route => {
    if (new URL(route.request().url()).searchParams.get("requestId") === keys[0]) receiptReads++;
    return route.continue();
  });
  async function enterClip() {
    await page.getByRole("button", { name: "显式摘录", exact: true }).click();
    await page.getByRole("combobox", { name: "摘录来源" }).selectOption("manual");
    await page.getByRole("textbox", { name: "摘录正文" }).fill(content);
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "保存摘录" }).click();
  }
  await page.goto(`${origin}/?memory`);
  await enterClip();
  await expect(page.getByRole("region", { name: "显式摘录" }).getByRole("alert")).toBeVisible();
  const persisted = await page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  expect(persisted).toContain(keys[0]);
  expect(persisted).not.toContain(content);
  await page.reload();
  await enterClip();
  await expect(page.getByRole("status").filter({ hasText: "已保存摘录" })).toBeVisible();
  expect(receiptReads).toBe(1);
  expect(keys).toHaveLength(1);
  const lines = (await readFile(join(memoryRoot, "l0", "external.jsonl"), "utf8")).trim().split("\n");
  expect(lines.map(line => JSON.parse(line).content)).toEqual([content]);
});

test("选择摘录任务只读取结果清单，选段按需读取指定正文", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "留待按需摘录的结果");
  const taskPath = `/api/tasks/${taskId}`;
  const requests: URL[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === taskPath) requests.push(url);
  });
  await page.goto(`${origin}/?memory`);
  await page.getByRole("button", { name: "显式摘录", exact: true }).click();
  await page.getByRole("combobox", { name: "摘录来源" }).selectOption("candidate");
  const metadata = page.waitForResponse(response => response.url() === `${origin}${taskPath}?view=compact&bodies=none`);
  await page.getByRole("combobox", { name: "任务", exact: true }).selectOption(taskId);
  const { assignments: [assignment] } = await (await metadata).json();
  expect(assignment.result).not.toHaveProperty("text");
  const candidates = page.waitForResponse(response => response.url().endsWith(`/results/${assignment.result.resultId}/material-candidates`));
  await page.getByRole("combobox", { name: "结果", exact: true }).selectOption(assignment.result.resultId);
  expect((await candidates).status()).toBe(200);
  expect(requests.map(url => url.searchParams.get("view"))).toEqual(["compact"]);
  await page.getByRole("combobox", { name: "摘录来源" }).selectOption("result");
  await expect(page.getByRole("textbox", { name: "选中要摘录的正文" })).toHaveValue("测试结果 1");
  expect(requests.map(url => [url.searchParams.get("view"), url.searchParams.get("ids")])).toEqual([
    ["compact", null], ["bodies", assignment.assignmentId],
  ]);
});

test("意图清单只含当前项目条目，显式查看后按完整文件 ETag 保存", async ({ page, request, workstation }) => {
  const { origin, memoryRoot } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const { projectKey } = await (await request.get(`${origin}/api/memory/items?projectId=${projectId}`)).json();
  const projectRoot = join(memoryRoot, "projects", projectKey);
  await mkdir(projectRoot, { recursive: true });
  await writeFile(join(projectRoot, "project.meta.json"), JSON.stringify({ kind: "local", projectId, workstationUuid }));
  const intentions = join(memoryRoot, "intentions");
  const file = join(intentions, "active.yaml");
  const content = `- id: global-check
  intent: 核对全局规则
  scope: global
  trigger: {type: keyword, value: 检查}
- id: project-check
  intent: 核对项目步骤
  scope: project:${projectKey}
  trigger: {type: keyword, value: 检查}
`;
  await mkdir(intentions);
  await writeFile(file, content);
  const list = await (await request.get(`${origin}/api/memory/items`)).json();
  expect(JSON.stringify(list)).not.toContain("核对项目步骤");
  let fileReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/memory/file") fileReads++; });
  await page.goto(`${origin}/?memory`);
  await page.getByRole("combobox", { name: "记忆范围" }).selectOption(projectId);
  const active = page.getByRole("button", { name: "active.yaml" });
  await expect(active).toBeVisible();
  expect(fileReads).toBe(0);
  await active.click();
  const editor = page.getByRole("textbox", { name: "文件正文" });
  await expect(editor).toHaveValue(content);
  expect(fileReads).toBe(1);
  const updated = content.replace("核对项目步骤", "核对项目验收步骤");
  await editor.fill(updated);
  const save = page.waitForResponse(response => response.url() === `${origin}/api/memory/items` && response.request().method() === "POST");
  await page.getByRole("button", { name: "保存记忆文件" }).click();
  const response = await save;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).not.toHaveProperty("projectKey");
  expect(await readFile(file, "utf8")).toBe(updated);
});

test("恢复另一标签页的已保存草稿时，降级仍须同意普通派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const instruction = "另存并确认带上下文的指令";
  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill(instruction);
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  const { capabilities, workstationUuid, memory, ...legacyBootstrap } = await (await request.get(`${origin}/api/bootstrap`)).json();
  await expect.poll(() => page.evaluate(async projectId => new Promise(resolve => {
    const request = indexedDB.open("windrose-text-drafts", 1);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction("drafts").objectStore("drafts").get(`windrose.draft.${JSON.stringify(["project", projectId])}`);
      read.onsuccess = () => { db.close(); resolve(read.result?.at(-1)?.contextReview ?? null); };
    };
  }), projectId)).toEqual({ workstationUuid });

  const next = await page.context().newPage();
  let legacyPosts = 0;
  await next.route("**/api/bootstrap", route => route.fulfill({ json: legacyBootstrap }));
  await next.route("**/api/tasks", route => {
    if (route.request().method() === "POST") legacyPosts++;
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
    expect(legacyPosts).toBe(0);
  } finally {
    await next.close();
  }
});

for (const [preference, reloadBeforeRecovery, changeSessionMode] of [
  ["保留文本草稿", false, false], ["保留派发设置", false, false], ["保留派发设置", true, false],
  ["保留派发设置", false, true],
] as const) {
  const scenario = changeSessionMode ? "待取回时显式切换会话方式" : reloadBeforeRecovery ? "刷新后取回" : "直接取回";
  test(`旧机降级的自动上下文草稿再次确认才发送（${preference}，${scenario}）`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { capabilities, workstationUuid, memory, ...legacyBootstrap } = await (await request.get(`${origin}/api/bootstrap`)).json();
    let downgraded = false;
    let originalKey: string | undefined;
    const instruction = "自动上下文派发遇到真正旧工作机";
    await page.route("**/api/bootstrap", route => downgraded
      ? route.fulfill({ json: legacyBootstrap }) : route.continue());
    await page.route(url => isBoundRequest(url.href, "/api/tasks/context"), route => {
      originalKey = route.request().headers()["idempotency-key"];
      downgraded = true;
      return route.fulfill({ status: 404, json: { error: "Route not found" } });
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
      await expect(recovery).toContainText("工作机已降级且原请求未入库");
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
      await next.route("**/api/bootstrap", route => route.fulfill({ json: legacyBootstrap }));
      await next.route(url => url.pathname === "/api/tasks", route => {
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
      const accepted = next.waitForResponse(response => response.url() === `${origin}/api/tasks` && response.status() === 201);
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

for (const kind of ["记忆摘录", "上下文派发"]) {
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
    const clip = kind === "记忆摘录";
    await page.goto(`${origin}/?${clip ? "memory" : "new"}`);
    const instruction = "旧页面原本要发送的正文";
    if (clip) {
      await page.getByRole("button", { name: "显式摘录", exact: true }).click();
      await page.getByRole("combobox", { name: "摘录来源" }).selectOption("manual");
      await page.getByRole("textbox", { name: "摘录正文" }).fill(instruction);
      page.once("dialog", dialog => dialog.accept());
    } else await input(page).fill(instruction);
    const path = clip ? "/api/memory/evidence/clip" : "/api/tasks/context";
    const rejected = page.waitForResponse(response => (clip ? response.url() === origin + path : isBoundRequest(response.url(), path)) &&
      response.request().method() === "POST");
    await (clip ? page.getByRole("button", { name: "保存摘录" }) : send(page)).click();
    const response = await rejected;
    expect(response.request().headers()["x-windrose-expected-workstation"]).toBe(oldIdentity);
    expect(response.status()).toBe(409);
    expect((await response.json()).errorCode).toBe("WORKSTATION_IDENTITY_CHANGED");
    if (clip) {
      await expect(page.getByRole("textbox", { name: "摘录正文" })).toHaveValue(instruction);
      await expect(readFile(join(memoryRoot, "l0", "external.jsonl"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      await expect(input(page)).toHaveText(instruction);
      await expect(page.getByRole("alert").filter({ hasText: /工作机身份已变化。原请求已保留/ })).toBeVisible();
      expect(workstation.executions).toBe(0);
    }
    await page.unrouteAll({ behavior: "wait" });
  });
}

test.describe("派生索引恢复", () => {
  test.use({ workstationMode: "memory-recovery" });

  test("本机通过记忆页修复带 WAL 的损坏索引，其他已打开页面同步恢复", async ({ page, context, request, workstation }) => {
    const { origin, memoryRoot } = workstation;
    const rulesPath = join(memoryRoot, "system", "USER.md");
    const rules = await readFile(rulesPath);
    expect((await request.get(`${origin}/api/health`)).ok()).toBe(true);
    const otherTab = await context.newPage();
    await otherTab.goto(`${origin}/?memory`);
    await expect(otherTab.getByRole("button", { name: "备份并重建索引" })).toBeVisible();
    await page.goto(`${origin}/?memory`);
    await expect(page.getByRole("heading", { name: "记忆索引暂不可用" })).toBeVisible();
    await page.getByRole("button", { name: "备份并重建索引" }).click();
    await expect(page.getByText("索引已重建，记忆搜索已恢复。")).toBeVisible();
    await expect(page.getByRole("button", { name: "USER.md" })).toBeVisible();
    const bootstrap = await (await request.get(`${origin}/api/bootstrap`)).json();
    expect(bootstrap.capabilities.contextCompiler).toBe(true);
    expect(await readFile(rulesPath)).toEqual(rules);
    await otherTab.bringToFront();
    await otherTab.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(otherTab.getByRole("button", { name: "USER.md" })).toBeVisible();
    await expect(otherTab.getByRole("button", { name: "备份并重建索引" })).toHaveCount(0);
  });

  test("索引故障期间仍能查原写入回执和结束核对", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
    const path = "/api/memory/evidence/clip";
    const retry = { taskId: "task-id", resultId: "result-id", candidateId: "candidate-id" };
    const digest = createHash("sha256").update(JSON.stringify(["POST", path, retry])).digest("hex");
    const pendingKey = `windrose.memory.pending.${workstationUuid}.${digest}`;
    await page.addInitScript(({ pendingKey, path, retry }) => {
      localStorage.setItem(pendingKey, JSON.stringify({ path, key: "pending-clip", retry }));
    }, { pendingKey, path, retry });
    await page.goto(`${origin}/?memory`);
    const pending = page.getByRole("region", { name: "待核对记忆写入" });
    await expect(pending.getByRole("button", { name: "用原引用重试摘录" })).toHaveCount(0);
    await pending.getByRole("button", { name: "查询原回执" }).click();
    await expect(pending.getByRole("status")).toContainText("尚无最终回执");
    page.once("dialog", dialog => dialog.accept());
    await pending.getByRole("button", { name: "结束核对" }).click();
    await expect(pending.getByRole("status")).toContainText("原请求未受理，已结束核对");
    expect(await page.evaluate(key => localStorage.getItem(key), pendingKey)).toBeNull();
  });
});

test("引导重建失败后可重试，成功后恢复文件搜索", async ({ page, workstation }) => {
  const { origin } = workstation;
  const recoveryId = randomUUID();
  const indexProblem = { message: "记忆索引损坏。任务仍可使用。", canRecover: true, recoveryId, action: "rebuild" };
  let broken = false;
  let failed = true;
  const attempts: string[] = [];
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/bootstrap", async route => {
    if (!broken) return route.continue();
    const response = await route.fetch();
    const { capabilities, memory, ...data } = await response.json();
    const { contextCompiler, memoryWrites, ...available } = capabilities;
    await route.fulfill({ response, json: { ...data, capabilities: available, memory: { ...memory, indexProblem } } });
  });
  await page.route("**/api/memory/overview", async route => {
    if (!broken) return route.continue();
    await route.fulfill({ json: { writable: false, indexProblem, canReindex: true } });
  });
  await page.route("**/api/memory/index-recovery", async route => {
    attempts.push(route.request().postDataJSON().recoveryId);
    expect(route.request().headers()["idempotency-key"]).toBeUndefined();
    if (failed) {
      failed = false;
      started.resolve();
      await release.promise;
      return route.fulfill({ status: 503, json: { error: "请检查索引文件权限后重试。" } });
    }
    broken = false;
    await route.fulfill({ json: { recovered: true } });
  });
  try {
    await page.goto(origin);
    await page.getByRole("link", { name: "记忆", exact: true }).click();
    await expect(page.getByRole("button", { name: "USER.md" })).toBeVisible();
    broken = true;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const repair = page.getByRole("button", { name: "备份并重建索引" });
    await expect(page.getByRole("heading", { name: "记忆索引暂不可用" })).toBeVisible();
    await expect(repair).toBeEnabled();
    expect(attempts).toHaveLength(0);
    await repair.click();
    await started.promise;
    await expect(repair).toBeDisabled();
    release.resolve();
    await expect(page.getByText("请检查索引文件权限后重试。")).toBeVisible();
    await repair.click();
    await expect(page.getByText("索引已重建，记忆搜索已恢复。")).toBeVisible();
    await expect(page.getByRole("button", { name: "USER.md" })).toBeVisible();
    expect(attempts).toEqual([recoveryId, recoveryId]);
    expect(await page.evaluate(() => Object.values(localStorage).some(value => value.includes("/api/memory/index-recovery"))))
      .toBe(false);
  } finally {
    release.resolve();
  }
});

test("缺少 Map.groupBy 仍按正文搜索，点击文件时才读取完整正文", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.addInitScript(() => { Reflect.deleteProperty(Map, "groupBy"); });
  let fileReads = 0;
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/memory/file") fileReads++; });
  await page.goto(`${origin}/?memory`);
  const rule = page.getByRole("button", { name: "USER.md" });
  await expect(rule).toBeVisible();
  const search = page.getByRole("searchbox", { name: "查找文件" });
  await search.fill("从未出现的内容");
  await expect(rule).toHaveCount(0);
  const matchingList = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/memory/items" && url.searchParams.get("q") === "保留原始证据";
  });
  await search.fill("保留原始证据");
  const list = await (await matchingList).json();
  expect(list.items).toHaveLength(1);
  expect(list.items[0]).not.toHaveProperty("content");
  expect(list.items[0]).not.toHaveProperty("body");
  await expect(rule).toBeVisible();
  expect(fileReads).toBe(0);
  await rule.click();
  await expect(page.getByRole("textbox", { name: "文件正文" })).toHaveValue(/始终保留原始证据/);
  expect(fileReads).toBe(1);
});

test("普通派发的降级同意绑定当时 UUID，错机及重试也保留原身份", async ({ page, workstation }) => {
  const { origin } = workstation;
  const priorWorkstation = randomUUID();
  let downgraded = false;
  let posts = 0;
  let receiptLookups = 0;
  await page.route("**/api/bootstrap", async route => {
    if (!downgraded) return route.continue();
    const response = await route.fetch();
    const { capabilities, ...payload } = await response.json();
    await route.fulfill({ response, json: { ...payload, workstationUuid: priorWorkstation } });
  });
  await page.route("**/api/tasks", route => {
    if (route.request().method() !== "POST") return route.continue();
    if (++posts === 1) return route.abort("connectionreset");
    return route.continue();
  });
  await page.route("**/api/commands/*", route => ++receiptLookups === 1
    ? route.fulfill({ status: 503 }) : route.continue());
  await page.goto(`${origin}/?new`);
  const instruction = "仍已绑定降级时的工作机";
  await input(page).fill(instruction);
  await page.getByRole("button", { name: "打开上下文透视" }).click();
  await page.getByRole("button", { name: "确认本次上下文" }).click();
  downgraded = true;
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

for (const withScreenshot of [true, false]) {
  test(`已知工作机切换到旧服务，${withScreenshot ? "截图" : "普通降级"}请求不触达旧写入口`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const data = await (await request.get(`${origin}/api/bootstrap`)).json();
    const { capabilities, memory, workstationUuid, ...legacyBootstrap } = data;
    let oldTarget = false;
    let contextUnavailable = false;
    let boundKey: string | undefined;
    const legacyWrites: string[] = [];
    const transmittedPaths: string[] = [];
    await page.route("**/api/bootstrap", route => {
      if (oldTarget) return route.fulfill({ json: legacyBootstrap });
      return contextUnavailable ? route.fulfill({ json: { ...legacyBootstrap, workstationUuid } }) : route.continue();
    });
    const nativeImagePath = `/api/projects/${projectId}/input-images`;
    await page.route(url => url.pathname.startsWith("/api/workstations/"), route => {
      if (!oldTarget) return route.continue();
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === "POST") {
        transmittedPaths.push(path);
        boundKey = route.request().headers()["idempotency-key"];
      }
      // The old workbench's JSON-only preflight rejects an unknown binary path before route lookup.
      const status = path.endsWith(nativeImagePath) ? 415 : 404;
      return route.fulfill({ status, json: { error: status === 415 ? "需要 application/json 请求" : "Route not found" } });
    });
    await page.route(url => ["/api/tasks", nativeImagePath].includes(url.pathname), route => {
      if (oldTarget && route.request().method() === "POST") {
        legacyWrites.push(new URL(route.request().url()).pathname);
        return route.fulfill({ status: 201, json: { taskId: "wrong-target", imageId: "wrong-target" } });
      }
      return route.continue();
    });
    await page.goto(`${origin}/?new`);
    const instruction = "仅发送给确认的工作机";
    await input(page).fill(instruction);
    if (withScreenshot) {
      await page.locator('input[type="file"]').setInputFiles({ name: "private.png", mimeType: "image/png",
        buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64") });
    } else {
      await page.getByRole("button", { name: "打开上下文透视" }).click();
      await page.getByRole("button", { name: "确认本次上下文" }).click();
      contextUnavailable = true;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.getByRole("button", { name: "确认不带上下文" }).click();
    }
    oldTarget = true;
    await send(page).click();
    if (withScreenshot) {
      await expect(page.getByText(/截图上传失败/)).toBeVisible();
      await expect(page.getByRole("button", { name: "确认不带上下文" })).toBeVisible();
    } else {
      const recovery = await openPendingNotice(page, "待恢复派发");
      await expect(recovery).toContainText("工作机已降级且原请求未入库");
      const refreshed = page.waitForResponse(response => response.url() === `${origin}/api/bootstrap`);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      expect((await (await refreshed).json()).workstationUuid).toBeUndefined();
      page.once("dialog", dialog => dialog.accept());
      await recovery.getByRole("button", { name: "取回派发草稿" }).click();
      await expect(page.getByRole("button", { name: "确认不带上下文" })).toBeVisible();
    }
    await expect(input(page)).toHaveText(instruction);
    expect(transmittedPaths).toEqual([`/api/workstations/${workstationUuid}${withScreenshot ? nativeImagePath : "/api/tasks"}`]);
    expect(legacyWrites).toEqual([]);
    expect(workstation.executions).toBe(0);
    if (!withScreenshot) {
      expect(boundKey).toBeTruthy();
      await page.getByRole("button", { name: "确认不带上下文" }).click();
      const ordinary = page.waitForRequest(value => value.url() === `${origin}/api/tasks` && value.method() === "POST");
      await send(page).click();
      const submitted = await ordinary;
      expect(submitted.headers()["idempotency-key"]).not.toBe(boundKey);
      expect(submitted.headers()["x-windrose-expected-workstation"]).toBeUndefined();
    }
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("恢复草稿时丢弃上一草稿的上下文覆盖，并重新预览所选草稿", async ({ page, workstation }) => {
  const { origin, memoryRoot } = workstation;
  await writeFile(join(memoryRoot, "system", "GLOSSARY.md"), "# 术语\n\n区分待核对派发。\n");
  const oldText = "先保存剔除个人规则的草稿";
  const newText = "后来剔除术语表的另一份草稿";
  async function exclude(activePage, file: string) {
    await activePage.getByRole("button", { name: "打开上下文透视" }).click();
    const inspector = activePage.getByRole("dialog", { name: "上下文透视" });
    const memory = inspector.locator("li").filter({ hasText: file }).first();
    await memory.getByRole("button", { name: "本次剔除", exact: true }).click();
    await expect(memory.getByRole("button", { name: "撤销剔除" })).toBeVisible();
    await inspector.getByRole("button", { name: "关闭透视" }).click();
  }

  await page.goto(`${origin}/?new`);
  await page.getByRole("button", { name: "派发选项" }).click();
  await page.getByRole("checkbox", { name: "保留文本草稿" }).check();
  await page.keyboard.press("Escape");
  await input(page).fill(oldText);
  await exclude(page, "system/USER.md");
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
    await exclude(next, "system/GLOSSARY.md");
    await next.getByRole("button", { name: "派发选项" }).click();
    next.once("dialog", dialog => dialog.accept());
    await next.locator(".pwa-draft-version").filter({ hasText: oldText }).getByRole("button", { name: "恢复" }).click();
    await next.keyboard.press("Escape");
    await expect(input(next)).toHaveText(oldText);
    await send(next).click();
    const inspector = next.getByRole("dialog", { name: "上下文透视" });
    await expect(inspector.getByRole("button", { name: "确认本次上下文" })).toBeEnabled();
    await expect(inspector.getByRole("button", { name: "撤销剔除" })).toHaveCount(0);
    expect(workstation.executions).toBe(0);
  } finally {
    await next.close();
  }
});
