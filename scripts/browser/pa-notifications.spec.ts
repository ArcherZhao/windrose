import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";

test("B07 当前设备单独选择 PA 提醒，旧版通知服务不能开启", async ({ page, workstation }) => {
  const device = { id: "device", label: "当前设备", createdAt: "2026-01-01T00:00:00Z" };
  const subscription = { endpoint: "https://push.example/device", keys: { p256dh: "key", auth: "auth" } };
  await page.addInitScript(({ id, subscription }) => {
    localStorage.setItem("windrose.push.device", JSON.stringify({ id }));
    Object.defineProperty(window, "PushManager", { value: class {} });
    Object.defineProperty(window, "Notification", { value: { permission: "granted" } });
    const worker = {
      state: "activated",
      postMessage(_message: unknown, [port]: MessagePort[]) {
        port.postMessage({ approvalNotifications: true, paNotifications: localStorage.getItem("new-worker") === "yes" });
      },
    };
    Object.defineProperty(navigator, "serviceWorker", { value: {
      register: async () => ({ addEventListener() {} }),
      getRegistration: async (scope: string) => ({
        scope, active: worker, update: async () => localStorage.setItem("new-worker", "yes"),
        pushManager: { getSubscription: async () => ({ toJSON: () => subscription }) },
      }),
    } });
  }, { id: device.id, subscription });
  let enabled = false;
  let available = true;
  const writes: unknown[] = [];
  await page.route("**/api/push**", async route => {
    if (route.request().method() !== "GET") {
      writes.push(route.request().url());
      return route.abort();
    }
    await route.fulfill({ json: {
      publicKey: "key", paNotifications: available,
      subscriptions: [{ ...device, paNotifications: enabled }, { ...device, id: "other", paNotifications: true }],
    } });
  });
  await page.route("**/api/pa/attention/device", async route => {
    const body = route.request().postDataJSON();
    writes.push(body);
    enabled = body.enabled;
    await route.fulfill({ json: { enabled } });
  });
  await page.goto(workstation.origin + "/?new");
  const panel = page.locator(".pwa-notifications");
  const open = panel.locator("summary");
  await open.click();
  const enable = panel.getByRole("button", { name: "开启此设备的 PA 提醒" });
  await enable.click();
  await expect(panel).toContainText("请更新并重开工作台");
  expect(writes).toEqual([]);
  await enable.click();
  const disable = panel.getByRole("button", { name: "关闭此设备的 PA 提醒" });
  await disable.click();
  await expect(enable).toBeVisible();
  expect(writes).toEqual([true, false].map(enabled => ({
    enabled, id: device.id, subscription: { ...subscription, label: device.label },
  })));
  available = false;
  await open.click();
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/push"));
  await open.click();
  await refreshed;
  await expect(enable).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "在此设备开启" })).toBeVisible();
});

test("B08 普通通知设备未绑定到当前浏览器时不提供 PA 开关", async ({ page, workstation }) => {
  await page.route("**/api/push", route => route.fulfill({ json: {
    publicKey: "key", paNotifications: true,
    subscriptions: [{ id: "other", label: "另一设备", createdAt: "2026-01-01T00:00:00Z", paNotifications: true }],
  } }));
  await page.goto(workstation.origin + "/?new");
  const panel = page.locator(".pwa-notifications");
  await panel.locator("summary").click();
  await expect(panel).toContainText("另一设备");
  await expect(panel.getByRole("button", { name: /PA 提醒/ })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "撤销设备" })).toBeVisible();
});
