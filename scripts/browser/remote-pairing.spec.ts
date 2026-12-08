import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";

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
