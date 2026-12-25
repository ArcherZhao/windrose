import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { projectId, test, toolId } from "./fixtures.ts";
import { createDeliveredTask, mockTaskEvents, readTaskSnapshot } from "./helpers.ts";

for (const localApprovalUnlock of [false, true]) test(`本机审批摘要共享远端定位，旧深链不会切换为另一项审批（本机授权入口 ${localApprovalUnlock}）`, async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const created = await request.post(origin + "/api/tasks", {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: "等待手动停止" },
  });
  const { taskId, assignmentId } = await created.json();
  const { workstationUuid } = await (await request.get(origin + "/api/bootstrap")).json();
  const requestId = randomUUID(), previous = randomUUID(), locator = randomUUID();
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  let lookups = 0;
  const submissions: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && req.url().includes("/approvals/")) submissions.push(req.url());
  });
  await page.route("**/api/remote-workstations", route => route.fulfill({ json: {
    configured: true, shareOrigin: "https://approval.example",
    instances: [{ id: "mac", name: "测试工作机", targetBinding: "a".repeat(64) }],
  } }));
  await page.route("**/w/mac/api/overview", route => {
    lookups++;
    return route.fulfill({ json: { workstationUuid, pendingApprovals: [
      { taskId, assignmentId, requestId, locator, expiresAt },
    ] } });
  });
  let liveSnapshot!: Record<string, any>;
  await expect.poll(async () => {
    liveSnapshot = await readTaskSnapshot(origin, taskId);
    return liveSnapshot.liveAssignments.length;
  }).toBeGreaterThan(0);
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: false, localApprovalUnlock } });
  });
  await mockTaskEvents(page, taskId, () => {
    const serverTime = new Date().toISOString();
    return {
      ...liveSnapshot,
      liveAssignments: liveSnapshot.liveAssignments.map((item: Record<string, any>) => ({
        ...item,
        serverTime,
        approvalPending: { count: 1, expiresAt, locator },
      })),
    };
  });
  const reminder = page.locator(".task-approval-reminder").getByRole("link", { name: /处理审批/ });
  const summary = page.getByLabel("审批摘要");
  const destination = new RegExp(`approval=${requestId}`);
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(reminder).toHaveAttribute("href", destination);
  await expect(page.getByRole("button", { name: "允许此页面处理审批" })).toHaveCount(localApprovalUnlock ? 1 : 0);
  await expect(summary.getByRole("link")).toHaveAttribute("href", destination);
  expect(lookups).toBe(1);

  await page.goto(`${origin}/?task=${taskId}&approval=${previous}&assignment=${assignmentId}`);
  await expect(reminder).toHaveAttribute("href", destination);
  await expect(summary.getByRole("link")).toHaveCount(0);
  await expect(summary).toContainText("无法核对链接中的原审批请求");
  expect(lookups).toBe(2);
  expect(submissions).toEqual([]);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

for (const { allowed, delayed } of [
  { allowed: false, delayed: false }, { allowed: false, delayed: true }, { allowed: true, delayed: true },
]) {
  test(`断线审批待核对跨分支定位${allowed ? "指定明细" : "本机摘要"}${delayed ? "并保留补读焦点" : ""}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "审批等待定位");
    const path = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + path)).json();
    const [assignment] = detail.assignments;
    const { assignmentId, result } = assignment;
    const requestId = randomUUID(), locator = randomUUID();
    const other = { ...assignment, assignmentId: randomUUID(), conversationKey: "other", sessionId: "other",
      result: { ...result, resultId: randomUUID() }, turn: 2, bodiesLoaded: true };
    const instruction = "很长的用户指令。".repeat(400);
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const release = Promise.withResolvers<void>();
    const requestedBody = Promise.withResolvers<void>();
    let polls = 0, bodyReads = 0;
    const submissions: string[] = [];
    page.on("request", req => {
      if (req.method() === "POST" && req.url().includes("/approvals/")) submissions.push(req.url());
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
    await page.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, toolApprovals: allowed } }));
    const snapshot = await readTaskSnapshot(origin, taskId);
    const events = await mockTaskEvents(page, taskId, () => {
      if (polls++ > 0) return { status: 503, json: { error: "暂时掉线" } };
      const serverTime = new Date().toISOString();
      return {
        ...snapshot,
        version: detail.version,
        resumeRevision: detail.resumeRevision,
        active: true,
        liveAssignments: [{
          assignmentId, revision: 1, stage: "running", startedAt: serverTime, serverTime,
          parts: [], truncated: false, approvalPending: { count: 1, expiresAt, locator },
          ...(allowed ? { approvals: [{ requestId, expiresAt, cwd: "/demo", command: "printf approved" }] } : {}),
        }],
      };
    });
    await page.route(url => url.pathname === path, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        bodyReads++;
        requestedBody.resolve();
        await release.promise;
        return route.fulfill({ json: { version: detail.version, bodies: [{ assignmentId, instruction, result: null }] } });
      }
      return route.fulfill({ json: { ...detail, view: "compact", assignments: [
        { ...assignment, state: "running", bodiesLoaded: !delayed, instruction: delayed ? undefined : instruction, result: null }, other,
      ] } });
    });
    const card = page.locator(`#assignment-${assignmentId}`);
    const target = card.locator(allowed ? `#approval-${assignmentId}-${requestId}` : `#approvals-${assignmentId}`);
    try {
      await page.goto(`${origin}/?task=${taskId}#assignment-${other.assignmentId}`);
      await expect(page.locator(".task-approval-reminder")).toBeVisible();
      await events.close();
      await page.getByRole("button", { name: "查看待核对" }).click();
      if (delayed) await requestedBody.promise;
      await expect(target).toContainText("审批状态待确认");
      await expect(target).toBeInViewport();
      await expect(target).toBeFocused();
      if (!allowed) {
        await expect(target.getByLabel("审批摘要")).toBeVisible();
        await expect(card.getByRole("button", { name: "仅本次允许" })).toHaveCount(0);
        await expect(card.getByText("printf approved", { exact: true })).toHaveCount(0);
      }
    } finally {
      release.resolve();
    }
    if (delayed) {
      await expect(card.getByText(instruction, { exact: true })).toBeVisible();
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
    }
    expect(bodyReads).toBe(delayed ? 1 : 0);
    expect(submissions).toEqual([]);
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}
