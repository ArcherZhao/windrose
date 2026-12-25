import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { projectId, toolId, test } from "./fixtures.ts";
import { mockTaskEvents, readTaskSnapshot } from "./helpers.ts";

test("本机工具认证：失败卡片直达、确认码解锁、登录/异步注销/切换账号并重置编辑中偏好，以及环境变量凭据留存提示", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "触发认证失败" },
  });
  const { taskId, assignmentId } = await created.json();
  const token = "browser-tool-auth-token";
  const code = "W4NP-9X2K";
  const challengeId = randomUUID();
  const granted = (headers: Record<string, string>) => headers["x-windrose-local-approval"] === token;

  let authState: "unauthenticated" | "authenticated" = "unauthenticated";
  let currentOp: Record<string, unknown> | null = null;
  let optionFetches = 0;
  let switchPollCount = 0;
  let logoutPollCount = 0;
  let envRetainedOnLogout = false;

  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).assignments[0].state).toBe("succeeded");
  const snapshot = await readTaskSnapshot(origin, taskId);
  await mockTaskEvents(page, taskId, () => ({
    ...snapshot,
    active: false,
    liveAssignments: [],
    accountAlerts: { [toolId]: { authState: "unauthenticated" } },
  }));

  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const unlocked = granted(route.request().headers());
    await route.fulfill({
      response,
      json: {
        ...data,
        capabilities: {
          ...data.capabilities,
          toolAuth: unlocked ? { enabled: true } : { enabled: false, reason: "local_unlock_required" },
        },
      },
    });
  });

  await page.route(url => url.pathname === `/api/tasks/${taskId}`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    // Simulate both a normal failed assignment AND a failed independent review assignment with auth error
    data.assignments = [
      {
        ...data.assignments[0],
        state: "failed",
        error: "工具执行失败（需要身份认证）",
        failureStage: "running",
      },
      {
        ...data.assignments[0],
        assignmentId: randomUUID(),
        state: "failed",
        error: "工具执行失败（需要身份认证）",
        failureStage: "running",
        review: { kind: "manual", sourceAssignmentId: assignmentId },
      },
    ];
    data.accountAlerts = { [toolId]: { authState: "unauthenticated" } };
    await route.fulfill({ response, json: data });
  });

  await page.route("**/api/local-approval/challenge", async route => {
    await route.fulfill({
      status: 201,
      json: { challengeId, expiresAt: new Date(Date.now() + 180_000).toISOString() },
    });
  });
  await page.route(`**/api/local-approval/challenge/${challengeId}`, async route => {
    const input = route.request().postDataJSON();
    await route.fulfill({
      json: input.code.toUpperCase() === code ? { status: "allowed", token } : { status: "mismatch", remainingAttempts: 4 },
    });
  });

  await page.route(`**/api/tools/${toolId}/status?**`, async route => {
    await route.fulfill({
      json: {
        tool: { id: toolId, name: "Fake", available: true },
        checkedAt: new Date().toISOString(),
        accountSummary: { authState },
        auth: {
          supported: true,
          canLogout: true,
          methods: [
            { id: "chat-gpt", name: "ChatGPT", description: "使用浏览器登录", kind: "agent", executionMode: "local_agent" },
            { id: "api-key", name: "API Key", kind: "agent", executionMode: "local_agent", envConfigured: false },
          ],
        },
        sections: [{ title: "ACP 认证状态", source: "ACP auth/status", state: "available", metrics: [{ label: "登录状态", value: authState === "authenticated" ? "已认证" : "未登录" }] }],
        preferences: {},
        recent: [],
      },
    });
  });

  await page.route("**/api/tool-options?**", async route => {
    optionFetches++;
    await route.fulfill({
      json: {
        model: { id: "model", name: "Model", current: "m1", choices: [{ value: "m1", label: "Model 1" }] },
        sessionOptions: [],
      },
    });
  });

  await page.route(`**/api/tools/${toolId}/auth`, async route => {
    if (currentOp?.action === "switch" && currentOp.state === "running") {
      switchPollCount++;
      if (switchPollCount >= 1) {
        authState = "authenticated";
        currentOp = { ...currentOp, state: "succeeded", updatedAt: new Date().toISOString() };
      }
    } else if (currentOp?.action === "logout" && currentOp.state === "running") {
      logoutPollCount++;
      if (logoutPollCount >= 1) {
        authState = envRetainedOnLogout ? "authenticated" : "unauthenticated";
        currentOp = { ...currentOp, state: "succeeded", updatedAt: new Date().toISOString() };
      }
    }
    await route.fulfill({
      json: {
        ...(currentOp ? { operation: currentOp } : {}),
        accountSummary: { authState },
      },
    });
  });

  await page.route(`**/api/tools/${toolId}/auth/login`, async route => {
    const input = route.request().postDataJSON();
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBeTruthy();
    if (input.switchAccount) {
      switchPollCount = 0;
      currentOp = {
        operationId: randomUUID(), toolId, action: "switch", methodId: input.methodId, methodName: "ChatGPT",
        state: "running", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      return route.fulfill({ status: 202, json: { operation: currentOp } });
    }
    authState = "authenticated";
    currentOp = {
      operationId: randomUUID(), toolId, action: "login", methodId: input.methodId, methodName: "ChatGPT",
      state: "succeeded", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await route.fulfill({ status: 202, json: { operation: currentOp } });
  });

  await page.route(`**/api/tools/${toolId}/auth/logout`, async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBeTruthy();
    logoutPollCount = 0;
    currentOp = {
      operationId: randomUUID(), toolId, action: "logout",
      state: "running", startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    await route.fulfill({ status: 202, json: { operation: currentOp } });
  });

  // 1. Open task page: BOTH normal failed assignment and review failed assignment show 「前往工具认证」
  await page.goto(`${origin}/?task=${taskId}`);
  const authLinks = page.getByRole("link", { name: "前往工具认证" });
  await expect(authLinks).toHaveCount(2);

  // 2. Click 「前往工具认证」 -> SPA navigates to ?tools&tool=...#tool-auth and focuses #tool-auth
  await authLinks.first().click();
  await expect(page).toHaveURL(new RegExp(`\\?tools&tool=${toolId}&project=${projectId}#tool-auth`));
  const authCard = page.locator("#tool-auth");
  await expect(authCard).toBeVisible();

  // 3. Local unlock via confirmation code
  await authCard.getByRole("button", { name: "允许此页面管理本机工具认证" }).click();
  await authCard.getByPlaceholder("XXXX-XXXX").fill(code);
  await authCard.getByRole("button", { name: "确认" }).click();

  // 4. Unauthenticated state: api-key disabled with env hint, chat-gpt clickable
  await expect(authCard).toContainText("使用工作机环境变量");
  await expect(authCard).toContainText("工作机未配置对应环境变量");
  const loginButtons = authCard.getByRole("button", { name: "发起登录" });
  await expect(loginButtons.nth(0)).toBeEnabled();
  await expect(loginButtons.nth(1)).toBeDisabled();

  // Click login -> completes and transitions to authenticated
  await loginButtons.nth(0).click();
  await expect(authCard.getByRole("button", { name: "退出登录" })).toBeVisible();
  await expect(authCard.getByRole("button", { name: "切换账号" })).toBeVisible();

  // 5. Open ToolPreferences editing, then switch account -> form resets and exits editing mode!
  await page.getByRole("button", { name: "编辑默认设置" }).click();
  await expect(page.getByRole("button", { name: "保存默认设置" })).toBeVisible();
  expect(optionFetches).toBeGreaterThanOrEqual(1);

  await authCard.getByRole("button", { name: "切换账号" }).click();
  await authCard.getByRole("button", { name: "选择此方式" }).first().click();
  await expect(authCard).toContainText("未保存的默认设置修改将被丢弃");
  await authCard.getByRole("button", { name: "确认切换账号" }).click();
  await expect(page.getByRole("button", { name: "编辑默认设置" })).toBeVisible();

  // 6. Async logout when env API key retains authentication -> shows explicit retention notice
  envRetainedOnLogout = true;
  await authCard.getByRole("button", { name: "退出登录" }).click();
  await authCard.getByRole("button", { name: "确认退出" }).click();
  await expect(authCard).toContainText("仍由工作机环境变量或密钥助手提供认证");

  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

test("远程只读视角：失败卡片提示查看认证状态，工具中心仅展示本机提示与命令且不请求 /auth", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "远程认证失败提示" },
  });
  const { taskId } = await created.json();
  let authApiCalls = 0;

  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({
      response,
      json: {
        ...data,
        capabilities: { ...data.capabilities, toolAuth: { enabled: false, reason: "local_only" } },
      },
    });
  });

  await page.route(url => url.pathname === `/api/tasks/${taskId}`, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.assignments[0] = { ...data.assignments[0], state: "failed", error: "工具执行失败（需要身份认证）" };
    await route.fulfill({ response, json: data });
  });

  await page.route(`**/api/tools/${toolId}/status?**`, async route => {
    await route.fulfill({
      json: {
        tool: { id: toolId, name: "Claude", available: true },
        checkedAt: new Date().toISOString(),
        accountSummary: { authState: "unauthenticated" },
        auth: {
          supported: true,
          canLogout: true,
          methods: [
            {
              id: "claude-ai-login", name: "Claude Subscription", kind: "terminal",
              executionMode: "local_terminal_browser",
              commandHint: "pnpm --dir adapters/claude exec claude-agent-acp --cli auth login --claudeai",
            },
          ],
        },
        sections: [],
        preferences: {},
        recent: [],
      },
    });
  });

  await page.route(`**/api/tools/${toolId}/auth`, async route => {
    authApiCalls++;
    await route.fulfill({ status: 403, json: { error: "仅支持本机操作", errorCode: "TOOL_AUTH_LOCAL_ONLY" } });
  });

  await page.goto(`${origin}/?task=${taskId}`);
  const link = page.getByRole("link", { name: "查看认证状态与本机命令" });
  await expect(link).toBeVisible();
  await link.click();

  const authCard = page.locator("#tool-auth");
  await expect(authCard).toContainText("工具认证仅支持在工作机本机操作");
  await expect(authCard).toContainText("pnpm --dir adapters/claude exec claude-agent-acp --cli auth login --claudeai");
  expect(authApiCalls).toBe(0);

  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});
