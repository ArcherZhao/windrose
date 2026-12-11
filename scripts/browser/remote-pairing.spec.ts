import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { openWorkstationPanel } from "./helpers.ts";

test("首次读取状态收到 503 或断网时可重试，404 保持隐藏", async ({ page, workstation }) => {
  let reads = 0;
  await page.route(workstation.origin + "/api/remote-pairing", async route => {
    reads++;
    if (reads === 1) await route.fulfill({ status: 503 });
    else if (reads === 2) await route.abort("internetdisconnected");
    else if (reads === 3) await route.fulfill({ json: { state: "idle" } });
    else await route.fulfill({ status: 404 });
  });
  const retry = page.getByRole("button", { name: "重试", exact: true });
  const bind = page.getByRole("button", { name: "绑定远端", exact: true });
  const open = async () => {
    await page.goto(workstation.origin);
    await openWorkstationPanel(page);
    await page.getByText("远端工作机", { exact: true }).click();
  };
  await open();
  await expect(retry).toBeVisible();
  await retry.click();
  await expect.poll(() => reads).toBe(2);
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(bind).toBeVisible();
  await open();
  await expect.poll(() => reads).toBe(4);
  await expect(retry).toHaveCount(0);
  await expect(bind).toHaveCount(0);
});

test("只有公网会话入口显示退出登录，提交同源 POST", async ({ page, workstation }) => {
  const logout = page.getByRole("button", { name: "退出登录" });
  await page.goto(workstation.origin);
  await openWorkstationPanel(page);
  await expect(page.getByText("远端工作机", { exact: true })).toBeVisible();
  await expect(logout).toHaveCount(0);

  await page.route(workstation.origin + "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ headers: { "X-Windrose-Session": "1" }, json: { instances: [] } }));
  await page.route("**/logout", route => route.fulfill({ body: "已退出" }));
  await page.goto(workstation.origin);
  await expect(logout).toBeVisible();
  const submitting = page.waitForRequest(request => request.url() === workstation.origin + "/logout");
  await logout.click();
  const logoutRequest = await submitting;
  expect(logoutRequest.method()).toBe("POST");
  expect(logoutRequest.headers().origin).toBe(workstation.origin);
});

test("侧栏每次展开只查询一次目录，就绪状态变化后再刷新", async ({ page, workstation }) => {
  await page.clock.install();
  let reads = 0;
  let ready = true;
  await page.route(workstation.origin + "/api/remote-workstations", async route => {
    reads++;
    await route.fulfill({ json: { configured: false, instances: [] } });
  });
  await page.route(workstation.origin + "/api/remote-pairing", route => route.fulfill({ json: ready
    ? { state: "ready", connection: "online", directoryReady: true }
    : { state: "withdrawn" } }));

  await page.goto(workstation.origin);
  await expect.poll(() => reads).toBe(1);
  await openWorkstationPanel(page);
  const toggle = page.getByText("远端工作机", { exact: true });
  const joined = page.getByText("工作机已加入", { exact: true });
  for (const expected of [2, 3]) {
    await toggle.click();
    await expect(joined).toBeVisible();
    await expect.poll(() => reads).toBe(expected);
    await page.clock.runFor(500);
    expect(reads).toBe(expected);
    if (expected === 2) {
      await toggle.click();
      await expect(joined).toHaveCount(0);
    }
  }
  ready = false;
  await page.clock.runFor(31_000);
  await expect(page.getByText("绑定已撤销，本机文件待清理。", { exact: true })).toBeVisible();
  await expect.poll(() => reads).toBe(4);
});

test("空闲绑定面板暂停轮询，进行中的请求串行且允许放弃", async ({ page, workstation }) => {
  await page.clock.install();
  const url = workstation.origin + "/api/remote-pairing";
  const firstPendingRead = Promise.withResolvers<void>();
  const releaseFirstPendingRead = Promise.withResolvers<void>();
  const requests: string[] = [];
  const invite = `windrose-invite-v1 https://ecs.example.com ${"1".repeat(32)}.${"2".repeat(64)}`;
  let state = "idle";
  await page.route(url, async route => {
    const request = route.request();
    if (request.method() === "POST") {
      const payload = request.postDataJSON();
      const action = payload.action;
      if (action === undefined) expect(payload).toEqual({ invite, name: "Mac" });
      state = action === "abandon" ? "idle" : "starting";
      requests.push(action ?? "start");
      await route.fulfill({ json: { state, canAbandon: state === "starting" } });
      return;
    }
    requests.push("read");
    if (state === "starting") {
      firstPendingRead.resolve();
      await releaseFirstPendingRead.promise;
    }
    await route.fulfill({ json: { state, canAbandon: state === "starting" } });
  });
  try {
    await page.goto(workstation.origin);
    await openWorkstationPanel(page);
    await page.getByText("远端工作机", { exact: true }).click();
    const bind = page.getByRole("button", { name: "绑定远端", exact: true });
    await expect(bind).toBeVisible();
    await page.clock.runFor(8_000);
    expect(requests).toEqual(["read"]);

    await bind.click();
    await page.getByLabel("邀请码").fill(invite);
    await page.getByRole("textbox", { name: "工作机名称" }).fill("Mac");
    await page.getByRole("button", { name: "加入" }).click();
    const abandon = page.getByRole("button", { name: "放弃申请" });
    await expect(abandon).toBeVisible();
    await page.clock.runFor(3_000);
    await firstPendingRead.promise;
    await page.clock.runFor(8_000);
    expect(requests).toEqual(["read", "start", "read"]);

    await abandon.click();
    await expect(bind).toBeVisible();
    releaseFirstPendingRead.resolve();
    await page.clock.runFor(8_000);
    await expect(bind).toBeVisible();
    expect(requests).toEqual(["read", "start", "read", "abandon"]);
  } finally {
    releaseFirstPendingRead.resolve();
  }
});
