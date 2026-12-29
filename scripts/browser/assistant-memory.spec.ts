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

test("记忆范围移除后保留原草稿且无法写入，选择助理后写入助理自己的记忆", async ({ page, browserBuild, request }) => {
  const workstation = await memoryWorkstation(browserBuild);
  try {
    const { origin } = workstation;
    await page.goto(origin + "/?memory");
    await page.getByRole("button", { name: "记忆文件" }).click();
    const scope = page.getByRole("combobox", { name: "记忆范围" });
    await scope.selectOption(oldId);
    const { projectKey: oldKey } = await (await request.get(`${origin}/api/memory/files?projectId=${oldId}`)).json();
    await page.getByRole("button", { name: "gotchas.md" }).click();
    const editor = page.getByRole("textbox", { name: "gotchas.md" });
    await editor.fill("旧项目草稿");
    await workstation.removeProject();
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await expect(scope.locator("option:checked")).toHaveText("原项目不可用");
    await expect(editor).toHaveValue("旧项目草稿");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(editor).toHaveValue("旧项目草稿");

    await scope.selectOption(assistantId);
    await page.getByRole("button", { name: "gotchas.md" }).click();
    await expect(editor).toHaveValue("");
    await editor.fill("旅行预算使用人民币");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByText("已保存。")).toBeVisible();
    const { projectKey } = await (await request.get(`${origin}/api/memory/files?projectId=${assistantId}`)).json();
    expect(projectKey).not.toBe(oldKey);
    const read = `${origin}/api/memory/file?${new URLSearchParams({ projectId: assistantId, path: `projects/${projectKey}/gotchas.md` })}`;
    expect((await (await request.get(read)).json()).content).toBe("旅行预算使用人民币");
  } finally { await page.close(); await workstation.close(); }
});
