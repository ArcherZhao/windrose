import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { projectId, toolId, test } from "./fixtures.ts";
import { mockTaskEvents, readTaskSnapshot } from "./helpers.ts";

test("本机审批授权：填写确认码后请求附带令牌，刷新后保留挑战，可重新发起被关闭的确认框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(`${origin}/api/tasks`, { headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "等待手动停止" } });
  const { taskId, assignmentId } = await created.json();
  const token = "browser-local-approval-token";
  const code = "K7QH-M2XD";
  const challenges = [randomUUID(), randomUUID()];
  const cancelled: string[] = [];
  const statusHeaders: (string | undefined)[] = [];
  const requestId = randomUUID();
  const granted = (headers: Record<string, string>) => headers["x-windrose-local-approval"] === token;

  let liveSnapshot!: Record<string, any>;
  await expect.poll(async () => {
    liveSnapshot = await readTaskSnapshot(origin, taskId);
    return liveSnapshot.liveAssignments.length;
  }).toBeGreaterThan(0);

  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const extra = granted(route.request().headers()) ? { toolApprovals: true } : { localApprovalUnlock: true };
    await route.fulfill({ response, json: { ...data, ...extra } });
  });
  await mockTaskEvents(page, taskId, () => {
    const serverTime = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const approved = statusHeaders.at(-1) === token;
    return {
      ...liveSnapshot,
      liveAssignments: liveSnapshot.liveAssignments.map((item: Record<string, any>) => ({
        ...item,
        serverTime,
        approvalPending: { count: 1, expiresAt, locator: randomUUID() },
        ...(approved ? { approval: { requestId, cwd: "/demo", command: "printf local", requestedAt: serverTime, expiresAt } } : {}),
      })),
    };
  });
  await page.exposeFunction("__recordLocalApprovalEventHeader", (header: string | null) => {
    statusHeaders.push(header ?? undefined);
  });
  await page.addInitScript(({ taskId: targetTaskId }) => {
    const suffix = `/api/tasks/${encodeURIComponent(targetTaskId)}/events`;
    const wrappedFetch = window.fetch.bind(window);
    window.fetch = async (inputArg, init) => {
      const url = new URL(inputArg instanceof Request ? inputArg.url : String(inputArg), location.href);
      if (url.pathname === suffix || url.pathname.endsWith(suffix)) {
        const headers = new Headers(inputArg instanceof Request ? inputArg.headers : init?.headers);
        await (window as Record<string, (value: string | null) => Promise<void>>).__recordLocalApprovalEventHeader(
          headers.get("x-windrose-local-approval"),
        );
      }
      return wrappedFetch(inputArg, init);
    };
  }, { taskId });
  let started = 0;
  await page.route("**/api/local-approval/challenge", async route => {
    expect(route.request().headers()["x-windrose-local-approval"]).toBeUndefined();
    await route.fulfill({ status: 201, json: { challengeId: challenges[started++], expiresAt: new Date(Date.now() + 180_000).toISOString() } });
  });
  await page.route("**/api/local-approval/challenge/*", async route => {
    const id = route.request().url().split("/").pop()!;
    if (route.request().method() === "DELETE") {
      cancelled.push(id);
      return route.fulfill({ json: { status: "cancelled" } });
    }
    const input = route.request().postDataJSON();
    // The server normalises case and separators the same way.
    await route.fulfill({ json: input.code.toUpperCase() === code && id === challenges[1]
      ? { status: "allowed", token } : { status: "mismatch", remainingAttempts: 4 } });
  });

  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const reminder = page.getByLabel("待审批提醒");
  await reminder.getByRole("button", { name: "允许此页面处理审批" }).click();
  const input = reminder.getByPlaceholder("XXXX-XXXX");
  await expect(input).toBeVisible();

  // A reload keeps the page's own challenge, so it can still be answered or cancelled.
  await page.reload();
  await expect(input).toBeVisible();

  // The dialog was closed before the code was noted: restart cancels the page's own challenge first.
  await reminder.getByRole("button", { name: "重新发起" }).click();
  await expect.poll(() => cancelled).toEqual([challenges[0]]);
  await expect(input).toBeVisible();
  await input.fill("AAAA-AAAA");
  await reminder.getByRole("button", { name: "确认" }).click();
  await expect(reminder).toContainText("确认码不正确，还可尝试 4 次。");
  await input.fill(code.toLowerCase());
  await reminder.getByRole("button", { name: "确认" }).click();

  await expect(page.getByRole("button", { name: "仅本次允许" })).toBeVisible();
  await expect(page.getByText("printf local", { exact: true })).toBeVisible();
  expect(statusHeaders.at(-1)).toBe(token);
  expect(await page.evaluate(() => Object.values(localStorage).includes("browser-local-approval-token"))).toBe(true);
  expect(await page.evaluate(() => Object.keys(sessionStorage).some(key => key.endsWith("localApprovalChallenge")))).toBe(false);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});
