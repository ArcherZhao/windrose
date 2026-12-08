import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";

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

test("空闲绑定面板暂停轮询，进行中的请求串行且允许放弃", async ({ page, workstation }) => {
  await page.clock.install();
  const url = workstation.origin + "/api/remote-pairing";
  const firstPendingRead = Promise.withResolvers<void>();
  const releaseFirstPendingRead = Promise.withResolvers<void>();
  const requests: string[] = [];
  let state = "idle";
  await page.route(url, async route => {
    const request = route.request();
    if (request.method() === "POST") {
      const action = request.postDataJSON().action;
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
    await page.getByText("远端工作机", { exact: true }).click();
    const bind = page.getByRole("button", { name: "绑定远端", exact: true });
    await expect(bind).toBeVisible();
    await page.clock.runFor(8_000);
    expect(requests).toEqual(["read"]);

    await bind.click();
    await page.getByRole("textbox", { name: "ECS 入口" }).fill("ecs.example.com");
    await page.getByRole("textbox", { name: "工作机名称" }).fill("Mac");
    await page.getByRole("button", { name: "发起绑定" }).click();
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
