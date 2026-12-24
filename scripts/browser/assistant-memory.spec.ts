import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { createApp, type ServiceConfig } from "../../src/server/main.ts";
import { test } from "./fixtures.ts";

const oldId = "windrose-assistant";
const assistantId = "@windrose-assistant";

async function memoryWorkstation(webRoot: string) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-memory-switch-")));
  const cwd = join(directory, "ordinary");
  await mkdir(cwd);
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(directory, "tasks.sqlite"), webRoot, pushNotifications: false,
    projects: [{ id: oldId, name: "旧普通项目", cwd }],
    tools: [{ id: "one", name: "测试工具", command: process.execPath, args: [] }],
    memory: { enabled: true, root: join(directory, "memory") },
  };
  let app: ReturnType<typeof createApp> | undefined;
  let origin: string;
  const connections = new Set<Socket>();
  let closing = false;
  async function start() {
    closing = false;
    app = createApp(config, { assistantCwd: join(directory, "assistant") });
    app.server.on("connection", socket => {
      if (closing) {
        socket.destroy();
        return;
      }
      connections.add(socket);
      socket.once("close", () => connections.delete(socket));
    });
    origin = await app.listen({ host: "127.0.0.1", port: origin ? Number(new URL(origin).port) : 0 });
    return origin;
  }
  async function stop() {
    closing = true;
    const closed = app?.close();
    // Chromium can preconnect without sending HTTP, leaving idle sockets open.
    for (const socket of connections) {
      if (socket.bytesRead === 0 && socket.bytesWritten === 0) socket.destroy();
    }
    await closed;
    app = undefined;
  }
  try {
    await start();
    return {
      origin: origin!,
      async removeProject() {
        await stop();
        config.projects = [];
        await start();
      },
      async close() {
        try { await stop(); } finally { await rm(directory, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    try { await stop(); } finally { await rm(directory, { recursive: true, force: true }); }
    throw error;
  }
}

test("普通项目移除后旧页面搜索不会取得助理记忆键", async ({ page, browserBuild, request }) => {
  const workstation = await memoryWorkstation(browserBuild);
  try {
    const { origin } = workstation;
    await page.goto(origin + "/?memory");
    const scope = page.getByRole("combobox", { name: "记忆范围" });
    await scope.selectOption(oldId);
    const create = page.getByRole("button", { name: "新建文件" });
    await expect(create).toBeVisible();
    const boot = await (await request.get(origin + "/api/bootstrap")).json();
    const { projectKey: oldKey } = await (await request.get(origin + "/api/memory/items?projectId=" + oldId)).json();
    // Hold only bootstrap metadata to simulate the normal interval before the next refresh.
    // The memory request itself reaches the restarted workstation without interception.
    await page.route("**/api/bootstrap", route => route.fulfill({ json: boot }));
    await workstation.removeProject();
    const read = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/memory/items" && url.searchParams.get("q") === "旅行预算";
    });
    await page.getByRole("searchbox", { name: "查找文件" }).fill("旅行预算");
    const response = await read;
    expect(response.ok()).toBe(false);
    expect(await response.json()).not.toHaveProperty("projectKey");
    await expect(scope).toHaveValue(oldId);
    await expect(create).toBeHidden();
    const current = await (await request.get(origin + "/api/memory/items?kind=assistant&projectId=" + assistantId)).json();
    expect(current.projectKey).not.toBe(oldKey);
    await page.unroute("**/api/bootstrap");
  } finally { await page.close(); await workstation.close(); }
});

test("记忆范围移除后保留原草稿，明示选择助理才能创建新记忆", async ({ page, browserBuild, request }) => {
  const workstation = await memoryWorkstation(browserBuild);
  try {
    const { origin } = workstation;
    await page.goto(origin + "/?memory");
    const scope = page.getByRole("combobox", { name: "记忆范围" });
    await scope.selectOption(oldId);
    const create = page.getByRole("button", { name: "新建文件" });
    await create.click();
    const filePath = page.getByLabel("文件路径");
    const content = page.getByLabel("文件正文");
    const oldPath = await filePath.inputValue();
    await content.fill("旧项目草稿");
    await workstation.removeProject();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(scope.locator("option:checked")).toHaveText("原项目不可用");
    await expect(create).toBeHidden();
    await expect(filePath).toHaveValue(oldPath);
    await expect(content).toHaveValue("旧项目草稿");
    await expect(page.getByRole("button", { name: "保存记忆文件" })).toBeDisabled();
    page.once("dialog", dialog => dialog.accept());
    await scope.selectOption(assistantId);
    await expect(content).toBeHidden();
    const { projectKey } = await (await request.get(origin + "/api/memory/items?kind=assistant&projectId=" + assistantId)).json();
    await create.click();
    await expect(filePath).toHaveValue(`projects/${projectKey}/facts/`);
    await filePath.fill(`projects/${projectKey}/facts/preference.md`);
    await content.fill(`---\nid: ${randomUUID()}\nkind: preference\nscope: project:${projectKey}\nstatus: active\ntrust: user_explicit\ntitle: 旅行预算\n---\n旅行预算使用人民币\n`);
    const saved = page.waitForResponse(response => response.url() === origin + "/api/memory/items" && response.request().method() === "POST");
    await page.getByRole("button", { name: "保存记忆文件" }).click();
    expect((await saved).status()).toBe(201);
    await expect(page.getByRole("button", { name: "preference.md" })).toBeVisible();
    await page.getByRole("button", { name: "preference.md" }).click();
    await expect(content).toHaveValue(/旅行预算使用人民币/);
  } finally { await page.close(); await workstation.close(); }
});
