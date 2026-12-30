import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";

test.use({ workstationMode: "organize" });

for (const relay of [false, true]) {
  test(`远程 PA 通过${relay ? "绑定中继" : "登录入口"}打开并向选定工作机提交清除闲聊`, async ({ page, workstation, request }) => {
    const { origin } = workstation;
    const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
    const prefix = "/w/alpha";
    const binding = "a".repeat(64);
    const instances = [{ id: "alpha", name: "工作机 A", ...(relay ? { targetBinding: binding, shareOrigin: origin } : {}) }];
    await page.route("**/api/instances", route => route.fulfill({ json: { instances } }));
    await page.route("**/w/alpha/**", async route => {
      const url = new URL(route.request().url());
      url.pathname = url.pathname.slice(prefix.length);
      const response = await route.fetch({ url: url.href });
      if (url.pathname !== "/" || !relay) return route.fulfill({ response });
      const meta = `<meta name="windrose-target-binding" content="${binding}"><meta name="windrose-share-origin" content="${origin}">`;
      await route.fulfill({ response, body: (await response.text()).replace("<head>", "<head>" + meta) });
    });
    const paRequests: string[] = [];
    page.on("request", req => {
      const path = new URL(req.url()).pathname;
      if (path.includes("/pa/")) paRequests.push(path);
    });
    await page.goto(origin + prefix + "/?new");
    await page.getByRole("link", { name: "交给 PA", exact: true }).click();
    await expect(page).toHaveURL(origin + prefix + "/?pa");
    await page.reload();
    await expect(page.getByRole("heading", { name: "个人助理 · PA" })).toBeVisible();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("region", { name: "PA 设置" });
    await expect(settings.getByText(/PA 可查看本机所有任务/)).toBeVisible();
    await settings.getByText("清除闲聊记录", { exact: true }).click();
    const saved = page.waitForResponse(r => r.url().endsWith("/pa/chat/clear"));
    await settings.getByRole("button", { name: "确认清除" }).click();
    const response = await saved;
    expect(response.ok()).toBeTruthy();
    const headers = response.request().headers();
    expect(headers["x-windrose-instance"]).toBe("alpha");
    if (relay) expect(headers["x-windrose-target-binding"]).toBe(binding);
    expect(headers["x-windrose-expected-workstation"] ?? response.url()).toContain(workstationUuid);
    await expect(settings).toBeHidden();
    expect(paRequests.some(path => path.endsWith("/pa/events"))).toBeTruthy();
    expect(paRequests.every(path => path.startsWith(prefix + "/api/"))).toBeTruthy();
    // The PA page keeps polling. Finish its routed requests before the workstation closes.
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}
