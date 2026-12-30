import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { projectId, test, toolId } from "./fixtures.ts";
import { chooseSessionMode, createDeliveredTask, input, isBoundRequest, openPendingNotice, send, submit, taskAssignments } from "./helpers.ts";

const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1sAAAAASUVORK5CYII=", "base64");

async function rememberPending(page: Page, command: {
  key: string;
  path: string;
  workstationUuid: string;
  input: { projectId?: string; toolId: string; instruction: string };
}) {
  await page.addInitScript(command => {
    localStorage.setItem(`windrose.pending.${command.key}`, JSON.stringify({
      ...command, label: "续聊",
    }));
  }, command);
}

test("长会话底部显示待核对提交，权威回执缺失后保留原指令并允许新派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "浮层布局测试");
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  const original = "手机原来发送的指令";
  await rememberPending(page, {
    key, workstationUuid, path: `/api/tasks/${taskId}/assignments`,
    input: { toolId, instruction: original },
  });
  const allowReceipt = Promise.withResolvers<void>();
  let writes = 0;
  page.on("request", req => { if (req.method() === "POST") writes++; });
  await page.route(`**/api/commands/${key}`, async route => {
    await allowReceipt.promise;
    await route.continue();
  });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(`${origin}/?task=${taskId}`);
  const viewport = page.locator('[aria-label="任务内容"]');
  const pending = page.getByRole("region", { name: "待核对提交" });
  const model = page.getByRole("button", { name: /^模型与推理/ });
  await expect(model).toBeDisabled();
  await expect.poll(() => viewport.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(100);
  await viewport.evaluate(node => { node.scrollTop = 0; });
  await expect(pending).toBeInViewport();
  expect(await pending.evaluate(card => Boolean(card.compareDocumentPosition(document.querySelector("#dispatch")!) &
    Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  const checked = page.waitForResponse(response => response.url().endsWith(`/api/commands/${key}`));
  allowReceipt.resolve();
  expect((await checked).status()).toBe(404);
  await expect(pending).toContainText("原指令已保留");
  await expect(model).toBeEnabled();
  const record = await page.evaluate(key => JSON.parse(localStorage.getItem(`windrose.pending.${key}`)!), key);
  expect(record).toMatchObject({ key, input: { instruction: original } });
  const resume = page.locator("#dispatch .send-button");
  await chooseSessionMode(page, "new");
  await expect(resume).toBeEnabled();
  await input(page).fill(original);
  await expect(resume).toBeDisabled();
  await page.locator(".dispatch-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await input(page).fill("编辑后的另一条指令");
  await expect(resume).toBeEnabled();
  expect(writes).toBe(0);

  await page.getByRole("button", { name: "任务列表" }).click();
  await page.getByRole("link", { name: "新任务", exact: true }).click();
  await submit(page, "现在发送的新任务");
  await expect(page.locator(".assignment").first()).toContainText("现在发送的新任务");
  expect(writes).toBe(1);
});

test("打开新任务自动收敛已受理请求，不跳回旧任务或重发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  const commandInput = { projectId, toolId, instruction: "原先已被工作机受理" };
  const accepted = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": key }, data: commandInput,
  });
  expect(accepted.status()).toBe(201);
  const { taskId } = await accepted.json();
  await rememberPending(page, { key, workstationUuid, path: "/api/tasks", input: commandInput });
  let writes = 0;
  page.on("request", req => { if (req.method() === "POST") writes++; });
  const checked = page.waitForResponse(response => response.url().endsWith(`/api/commands/${key}`));
  await page.goto(`${origin}/?new`);
  expect((await checked).ok()).toBe(true);
  await expect(page.getByText("已查到原回执，工作机已受理。")).toBeVisible();
  await expect(page.getByRole("link", { name: "查看已受理任务" })).toHaveAttribute("href", `/?task=${taskId}`);
  await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
  await expect(page).toHaveURL(`${origin}/?new`);
  const receiptLink = page.getByRole("link", { name: "查看已受理任务" });
  await receiptLink.click();
  await expect(page).toHaveURL(`${origin}/?task=${taskId}`);
  await expect(receiptLink).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(`${origin}/?new`);
  await expect(input(page)).toBeVisible();
  await expect(receiptLink).toHaveCount(0);
  expect(writes).toBe(0);
});

test("暂未找到后自动接收迟到的回执，后台核对期间可继续编辑和发送", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  const commandInput = { projectId, toolId, instruction: "受理稍后才持久化" };
  await rememberPending(page, { key, workstationUuid, path: "/api/tasks", input: commandInput });
  const lateLookup = Promise.withResolvers<void>();
  const allowLookup = Promise.withResolvers<void>();
  let lookups = 0;
  let writes = 0;
  page.on("request", req => { if (req.method() === "POST") writes++; });
  await page.route(`**/api/commands/${key}`, async route => {
    if (++lookups === 2) {
      lateLookup.resolve();
      await allowLookup.promise;
    }
    await route.continue();
  });
  try {
    await page.goto(`${origin}/?new`);
    const pending = page.getByRole("region", { name: "待核对提交" });
    await expect(pending).toContainText("原指令已保留");
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    await input(page).fill("正在编辑的另一项任务");
    await lateLookup.promise;
    await expect(send(page)).toBeEnabled();

    const accepted = await request.post(`${origin}/api/tasks`, {
      headers: { "Idempotency-Key": key }, data: commandInput,
    });
    expect(accepted.status()).toBe(201);
    allowLookup.resolve();
    await expect(pending).toHaveCount(0);
    await expect(input(page)).toHaveText("正在编辑的另一项任务");
    await expect(page).toHaveURL(`${origin}/?new`);
    expect(writes).toBe(0);
  } finally {
    allowLookup.resolve();
  }
});

test("观察标签页收到缺失回执后，不会复活在另一标签页结束的续聊记录", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 shared-session");
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  await rememberPending(page, {
    key, workstationUuid, path: `/api/tasks/${taskId}/assignments/recent`,
    input: { toolId, instruction: "共享待核对续聊" },
  });
  await page.route(`**/api/commands/${key}`, route => route.fulfill({ status: 502, body: "首个页面暂未连接" }));
  const observer = await page.context().newPage();
  try {
    await page.goto(`${origin}/?new`);
    await observer.goto(`${origin}/?new`);
    const pending = observer.getByRole("region", { name: "待核对提交" });
    await expect(pending).toContainText("原指令已保留");
    page.once("dialog", dialog => dialog.accept());
    await (await openPendingNotice(page, "待核对提交")).getByRole("button", { name: "结束核对" }).click();
    await expect(pending).toHaveCount(0);
    expect(await observer.evaluate(key => localStorage.getItem(`windrose.pending.${key}`), key)).toBeNull();
  } finally {
    await observer.close();
  }
});

test("另一标签页已受理续聊时，首发页复查迟到的缺失回执", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 shared-session");
  const path = `/api/tasks/${taskId}/assignments/recent`;
  const firstLookup = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  let key = "";
  let lookups = 0;
  await page.route(url => isBoundRequest(url, path), async route => {
    key = route.request().headers()["idempotency-key"];
    await route.abort("connectionreset");
  });
  await page.route(url => Boolean(key) && isBoundRequest(url, `/api/commands/${key}`), async route => {
    const response = await route.fetch();
    if (++lookups === 1) {
      expect(response.status()).toBe(404);
      firstLookup.resolve();
      await releaseLookup.promise;
    }
    await route.fulfill({ response });
  });

  const other = await page.context().newPage();
  try {
    await page.goto(`${origin}/?task=${taskId}`);
    await input(page).fill("只按原键受理这条续聊");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await firstLookup.promise;

    await other.goto(`${origin}/?new`);
    const pending = await openPendingNotice(other, "待核对提交");
    await expect(pending).toContainText("暂未找到回执");
    const posted = other.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
    await pending.getByRole("button", { name: "重试原请求" }).click();
    const accepted = await posted;
    expect(accepted.status()).toBe(201);
    expect(accepted.request().headers()["idempotency-key"]).toBe(key);
    await expect(pending).toHaveCount(0);

    releaseLookup.resolve();
    await expect(page.getByText("已查到原回执，工作机已受理。")).toBeVisible();
    await expect(page.getByRole("region", { name: "待恢复派发" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
    expect(lookups).toBe(2);
  } finally {
    releaseLookup.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await other.close();
  }
});

test("另一标签页先查到新任务回执时，首发页清空草稿并提示已受理", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const instruction = "回执由另一标签页查到";
  let key = "";
  let posts = 0;
  const releaseLookup = Promise.withResolvers<void>();
  await page.route("**/api/tasks", async route => {
    posts++;
    key = route.request().headers()["idempotency-key"];
    expect((await route.fetch()).status()).toBe(201);
    await route.abort("connectionreset");
  });
  // Hold the first tab's own lookup until the other tab has settled the shared record.
  await page.route(url => Boolean(key) && isBoundRequest(url, `/api/commands/${key}`), async route => {
    await releaseLookup.promise;
    await route.continue();
  });

  const other = await page.context().newPage();
  try {
    await other.goto(`${origin}/?new`);
    await expect(input(other)).toBeVisible();
    await page.goto(`${origin}/?new`);
    await submit(page, instruction);
    await expect.poll(() => key).not.toBe("");
    await other.bringToFront();
    await expect.poll(() => other.evaluate(key => localStorage.getItem(`windrose.pending.${key}`), key)).toBeNull();
    releaseLookup.resolve();

    await page.bringToFront();
    await expect(page.getByText("已查到原回执，工作机已受理。")).toBeVisible();
    await expect(page.getByText("未收到派发回执")).toHaveCount(0);
    await expect(input(page)).toHaveText("");
    await expect(page.getByRole("region", { name: "待核对提交" })).toHaveCount(0);
    const { tasks } = await (await request.get(`${origin}/api/bootstrap`)).json();
    await expect(page.getByRole("link", { name: "查看已受理任务" })).toHaveAttribute("href", `/?task=${tasks[0].taskId}`);
    expect(tasks).toHaveLength(1);
    expect(posts).toBe(1);
  } finally {
    releaseLookup.resolve();
    await page.unrouteAll({ behavior: "wait" });
    await other.close();
  }
});

test("刷新后同字节截图仍匹配原请求，同名不同字节可发新请求", async ({ page, workstation }) => {
  const { origin } = workstation;
  const posts: { key: string; imageId: string }[] = [];
  await page.route(url => isBoundRequest(url, "/api/tasks"), async route => {
    if (route.request().method() !== "POST") return route.continue();
    posts.push({ key: route.request().headers()["idempotency-key"], imageId: route.request().postDataJSON().imageId });
    if (posts.length === 1) await route.abort("connectionreset");
    else await route.continue();
  });
  const replacement = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64");
  const attach = (buffer: Buffer) => page.locator('input[type="file"]').setInputFiles({ name: "screen.png", mimeType: "image/png", buffer });
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill("查看这张截图");
  await attach(screenshot);
  await expect(page.getByRole("button", { name: "移除截图" })).toBeVisible();
  await send(page).click();

  const pending = page.getByRole("region", { name: "待核对提交" });
  await expect(pending).toContainText("原指令已保留");
  await expect(send(page)).toBeDisabled();
  expect(posts).toHaveLength(1);
  expect(posts[0].imageId).toBeTruthy();

  await page.reload();
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill("查看这张截图");
  await attach(screenshot);
  await expect(page.getByRole("button", { name: "移除截图" })).toBeVisible();
  await expect(send(page)).toBeDisabled();
  await attach(replacement);
  await page.getByRole("button", { name: "确认替换" }).click();
  await expect(send(page)).toBeEnabled();
  const accepted = page.waitForResponse(response => response.request().method() === "POST" &&
    isBoundRequest(response.url(), "/api/tasks"));
  await send(page).click();
  expect((await accepted).status()).toBe(201);
  expect(posts).toHaveLength(2);
  expect(posts[1].key).not.toBe(posts[0].key);
  expect(posts[1].imageId).toBeTruthy();
  expect(posts[1].imageId).not.toBe(posts[0].imageId);
});

test("中继错误保留待核对锁定，退避和重新联网均自动查同一个原回执", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  await rememberPending(page, {
    key, workstationUuid, path: "/api/tasks",
    input: { projectId, toolId, instruction: "连接恢复后再核对的指令" },
  });
  let lookups = 0;
  await page.route(`**/api/commands/${key}`, route => {
    lookups++;
    return lookups <= 2 ? route.fulfill({ status: 502, body: "代理临时断开" }) : route.continue();
  });
  let writes = 0;
  page.on("request", req => { if (req.method() === "POST") writes++; });
  await page.goto(`${origin}/?new`);
  const pending = await openPendingNotice(page, "待核对提交");
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  await expect.poll(() => lookups).toBe(1);
  await expect(page.getByRole("button", { name: /^模型与推理/ })).toBeDisabled();
  await expect(pending).not.toContainText("原指令已保留");
  await expect.poll(() => lookups).toBe(2);
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeEnabled();
  await expect(pending).not.toContainText("原指令已保留");

  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(pending).toContainText("原指令已保留");
  await input(page).fill("另一项任务");
  await expect(send(page)).toBeEnabled();
  expect(lookups).toBe(3);
  expect(writes).toBe(0);
});

for (const legacy of [false, true]) {
  test(`${legacy ? "旧" : "新"}续聊记录保护手选的同一会话，原请求晚到只受理一次`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const sessionId = "shared-session";
    const taskId = await createDeliveredTask(origin, request, `验证默认续聊 ${sessionId}`);
    const path = `/api/tasks/${taskId}/assignments`;
    const captured = Promise.withResolvers<{ url: string; key: string; contentType: string; body: string }>();
    let posts = 0;
    page.on("request", req => {
      if (req.method() === "POST" && [path, `${path}/recent`].some(candidate => isBoundRequest(req.url(), candidate))) posts++;
    });
    await page.route(url => isBoundRequest(url, `${path}/recent`), route => {
      const req = route.request();
      captured.resolve({ url: req.url(), key: req.headers()["idempotency-key"],
        contentType: req.headers()["content-type"], body: req.postData()! });
      return route.abort("connectionreset");
    });
    await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: { sessions: [
      { sessionId, title: "原会话" }, { sessionId: "another-session", title: "另一个会话" },
    ] } }));

    const instruction = "只在原会话执行一次";
    const pending = page.getByRole("region", { name: "待核对提交" });
    const dispatch = page.locator("#dispatch .send-button");
    await page.goto(`${origin}/?task=${taskId}`);
    await input(page).fill(instruction);
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(pending).toContainText("暂未找到回执");
    const original = await captured.promise;
    if (legacy) {
      await page.evaluate(key => {
        const storageKey = `windrose.pending.${key}`;
        const previous = JSON.parse(localStorage.getItem(storageKey)!);
        delete previous.dispatchIdentity;
        localStorage.setItem(storageKey, JSON.stringify(previous));
      }, original.key);
      await page.reload();
      await input(page).fill(instruction);
    }
    await chooseSessionMode(page, "new");
    await chooseSessionMode(page, "existing");
    const sessions = page.getByRole("combobox", { name: "已有会话", exact: true });
    await sessions.selectOption("another-session");
    await expect(dispatch).toBeEnabled();
    await sessions.selectOption(sessionId);
    await expect(input(page)).toHaveText(instruction);
    await expect(dispatch).toBeDisabled();
    await page.locator(".dispatch-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
    expect(posts).toBe(1);

    const accepted = await request.post(original.url, {
      headers: { "Content-Type": original.contentType, "Idempotency-Key": original.key }, data: original.body,
    });
    expect(accepted.status()).toBe(201);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(pending).toHaveCount(0);
    expect((await taskAssignments(origin, request, taskId)).filter(row => row.instruction === instruction)).toHaveLength(1);
    expect(posts).toBe(1);
  });
}

test("不同交接材料可用同一正文发新请求，浏览器只持久化摘要", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "为交接准备原结果");
  const path = `/api/tasks/${taskId}/assignments/material`;
  const keys: string[] = [];
  await page.route(url => isBoundRequest(url, path), route => {
    keys.push(route.request().headers()["idempotency-key"]);
    return keys.length === 1 ? route.abort("connectionreset") : route.continue();
  });
  await page.goto(`${origin}/?task=${taskId}`);
  await page.locator(".assignment").last().getByRole("button", { name: "用此结果交接", exact: true }).click();
  await page.getByText("添加交接材料", { exact: true }).click();
  const material = page.getByRole("textbox", { name: "材料文字或 diff" });
  const draft = "核对交接材料";
  await material.fill("旧材料需要保持私有");
  await input(page).fill(draft);
  const dispatch = page.getByRole("button", { name: "提交交接", exact: true });
  await dispatch.click();
  await expect(page.getByRole("region", { name: "待核对提交" })).toContainText("暂未找到回执");
  await expect(dispatch).toBeDisabled();
  const stored = await page.evaluate(key => localStorage.getItem(`windrose.pending.${key}`), keys[0]);
  expect(stored).not.toContain("旧材料需要保持私有");
  expect(JSON.parse(stored!).dispatchIdentity.materialDigest).toMatch(/^[\da-f]{64}$/u);
  const second = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
  await material.fill("明确换成新材料");
  await expect(input(page)).toHaveText(draft);
  await expect(dispatch).toBeEnabled();
  await dispatch.click();
  const accepted = await second;
  expect(accepted.status()).toBe(201);
  expect(accepted.request().postDataJSON().material.text).toBe("明确换成新材料");
  expect(new Set(keys).size).toBe(2);
});

test("自动收敛已受理的工具设置，并恢复新任务发送", async ({ page, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await page.request.get(`${origin}/api/bootstrap`)).json();
  const savedKey = Promise.withResolvers<string>();
  const releaseReceipt = Promise.withResolvers<void>();
  let preferenceWrites = 0;
  await page.route(`**/api/tools/${toolId}/preferences`, async route => {
    preferenceWrites++;
    expect(new URL(route.request().url()).pathname).toBe(`/api/tools/${toolId}/preferences`);
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    const result = await route.fetch();
    expect(result.status()).toBe(200);
    savedKey.resolve(route.request().headers()["idempotency-key"]);
    await route.abort("connectionreset");
  });
  await page.route("**/api/commands/*", async route => {
    await releaseReceipt.promise;
    await route.continue();
  });
  try {
    await page.goto(`${origin}/?tools`);
    const preferences = page.locator("#tool-dispatch-preferences");
    await preferences.getByRole("button", { name: "编辑默认设置" }).click();
    await preferences.getByRole("spinbutton").fill("2500");
    await preferences.getByRole("button", { name: "保存默认设置" }).click();
    const key = await savedKey.promise;
    const pending = page.getByRole("region", { name: "待核对提交" });
    await expect(pending).toBeVisible();
    await page.getByRole("link", { name: "新任务", exact: true }).click();
    const receipt = page.waitForResponse(response => isBoundRequest(response.url(), `/api/commands/${key}`));
    releaseReceipt.resolve();
    expect((await receipt).status()).toBe(200);
    await expect(pending).toHaveCount(0);
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    await input(page).fill("可以发新的任务");
    await expect(send(page)).toBeEnabled();
    expect(preferenceWrites).toBe(1);
  } finally {
    releaseReceipt.resolve();
  }
});

test("重试时来源结果已不存在，工作机明确拒绝后可取回草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "来源缺失测试");
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const path = `/api/tasks/${taskId}/assignments/excerpt`;
  await page.addInitScript(command => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(`windrose.pending.${command.key}`, JSON.stringify(command));
  }, { key: randomUUID(), workstationUuid, path, label: "交接",
    input: { toolId, instruction: "交接已删除的结果", sourceResultId: randomUUID(), sourceRange: { start: 0, end: 2 } } });
  await page.goto(`${origin}/?task=${taskId}`);
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("暂未找到回执");
  const rejected = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), path));
  await pending.getByRole("button", { name: "重试原请求" }).click();
  expect((await (await rejected).json()).errorCode).toBe("DISPATCH_REJECTED");
  await expect(pending).toHaveCount(0);
  await expect(page.getByRole("region", { name: "待恢复派发" })).toContainText("工作机未受理");
});

test("旧工作机已更换，原工具设置保留且不锁新任务", async ({ page, workstation }) => {
  const { origin } = workstation;
  const key = randomUUID();
  const path = `/api/tools/${toolId}/preferences`;
  await page.addInitScript(command => {
    localStorage.setItem(`windrose.pending.${command.key}`, JSON.stringify(command));
  }, { key, path, input: { projectId, timeoutMs: 2500 }, workstationUuid: randomUUID(), label: "保存默认设置" });
  let writes = 0;
  page.on("request", request => { if (request.method() === "POST") writes++; });
  await page.goto(`${origin}/?new`);
  await expect(page.getByText("工作机身份已变化", { exact: false }).first()).toBeVisible();
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill("新工作机的任务");
  await expect(send(page)).toBeEnabled();
  expect(await page.evaluate(key => localStorage.getItem(`windrose.pending.${key}`), key)).not.toBeNull();
  await expect(page.getByRole("button", { name: "取回派发草稿" })).toHaveCount(0);
  expect(writes).toBe(0);
});

for (const withScreenshot of [false, true]) {
  test(`换库后保留原指令的恢复确认，同一项目${withScreenshot ? "添加截图" : "更换指令"}可以派发`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const originalKey = randomUUID();
    const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
    const original = "旧工作机的待核对指令";
    await page.addInitScript(command => {
      localStorage.setItem(`windrose.pending.${command.key}`, JSON.stringify(command));
    }, { key: originalKey, path: "/api/tasks/context", workstationUuid: randomUUID(), label: "派发",
      input: { projectId, toolId, instruction: original, context: { enabled: true } },
      draft: { key: JSON.stringify(["project", projectId]), revision: randomUUID() } });
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && request.url().includes("/api/tasks")) writes.push(request.headers()["idempotency-key"]);
    });
    await page.goto(`${origin}/?new`);
    const recovery = page.getByRole("region", { name: "待恢复派发" });
    await expect(recovery).toContainText("工作机身份已变化");
    await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
    await input(page).fill(original);
    await send(page).click();
    await expect(page.getByText("请先取回原上下文派发草稿，再重新确认发送。")).toBeVisible();
    expect(writes).toHaveLength(0);

    const posted = page.waitForResponse(response => response.request().method() === "POST" && isBoundRequest(response.url(), "/api/tasks"));
    if (withScreenshot) {
      await page.locator('input[type="file"]').setInputFiles({ name: "new.png", mimeType: "image/png", buffer: screenshot });
      await expect(page.getByRole("button", { name: "移除截图" })).toBeVisible();
    } else {
      await input(page).fill("新工作机上的独立新任务");
    }
    await send(page).click();
    const accepted = await posted;
    expect(accepted.status()).toBe(201);
    if (withScreenshot) expect(accepted.request().postDataJSON().imageId).toBeTruthy();
    expect(accepted.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    expect(writes).toHaveLength(1);
    expect(writes[0]).not.toBe(originalKey);
    await expect(recovery).toContainText("工作机身份已变化");
    expect(await page.evaluate(key => localStorage.getItem(`windrose.pending.${key}`), originalKey)).not.toBeNull();
  });
}

test("重开八条已查无回执的记录，每条只查一次且共用工作机信息", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const keys = Array.from({ length: 8 }, () => randomUUID());
  await page.addInitScript(({ keys, workstationUuid, projectId, toolId }) => {
    for (const key of keys) {
      localStorage.setItem(`windrose.pending.${key}`, JSON.stringify({ key, workstationUuid, label: "派发", path: "/api/tasks",
        input: { projectId, toolId, instruction: "已保留的请求" } }));
      localStorage.setItem(`windrose.pending-receipt-missing.${key}`, "1");
    }
  }, { keys, workstationUuid, projectId, toolId });
  const reads: string[] = [];
  let bootstraps = 0;
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/bootstrap") bootstraps++;
    const receipt = /\/api\/commands\/([^/]+)$/.exec(pathname)?.[1];
    if (receipt) reads.push(receipt);
  });
  await page.clock.install();
  await page.goto(`${origin}/?new`);
  await expect.poll(() => reads.length).toBe(keys.length);
  await expect(page.getByText("正在自动核对原回执…")).toHaveCount(0);
  await page.clock.runFor(3500);
  expect(reads.toSorted()).toEqual(keys.toSorted());
  expect(bootstraps).toBeLessThanOrEqual(2);
});
