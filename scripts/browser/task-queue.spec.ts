import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, input, mockTaskEvents } from "./helpers.ts";

test.use({ hasTouch: true, workstationMode: "handoff" });

test("全任务排队消息留在输入框上方，追加到所属会话并显示结果", async ({ page, request, workstation }) => {
  const taskId = await createDeliveredTask(workstation.origin, request, "任务队列");
  const detail = await (await request.get(`${workstation.origin}/api/tasks/${taskId}`)).json();
  const base = detail.assignments[0];
  const key = (sessionId: string) => JSON.stringify([base.toolId, sessionId]);
  const first = { ...base, sessionId: "original", conversationKey: key("original"), canResume: true };
  const running = {
    ...first, assignmentId: randomUUID(), state: "running", result: null, canResume: false,
    instruction: "执行交接任务", sessionId: null, targetSessionId: "handoff", conversationKey: key("handoff"),
  };
  const waitingFirst = {
    ...first, assignmentId: randomUUID(), state: "queued", result: null, canResume: false,
    instruction: "原会话下一轮", targetSessionId: first.sessionId, conversationKey: key(first.sessionId),
  };
  const waitingHandoff = {
    ...waitingFirst, assignmentId: randomUUID(), instruction: "交给运行中的会话" + "核对长消息内容".repeat(30),
    activeSessionOccupant: { taskId, assignmentId: running.assignmentId, state: "running" },
    sessionId: null, targetSessionId: "handoff", conversationKey: key("handoff"),
  };
  let appended = false;
  let blockedByApproval = false;
  let supported = true;
  let revision = 1;
  const snapshot = () => ({
    version: appended ? "appended" : detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId: running.assignmentId, stage: "running", acpVersion: 2, revision,
      startedAt: running.startedAt, serverTime: new Date().toISOString(),
      truncated: false, parts: [], canSteer: supported && !blockedByApproval, steerSupported: supported,
      ...(blockedByApproval ? { approvalPending: {
        count: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(), locator: "queue-test",
      } } : {}),
    }],
  });
  const events = await mockTaskEvents(page, taskId, snapshot);
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, version: snapshot().version,
      assignments: [first, running, waitingFirst, ...(appended ? [] : [waitingHandoff])] } }));
  await page.route(`**/api/assignments/${waitingHandoff.assignmentId}/append`, async route => {
    expect(route.request().postDataJSON()).toEqual({ runningAssignmentId: running.assignmentId });
    appended = true;
    await route.fulfill({ json: { taskId, assignmentId: running.assignmentId, outcome: "accepted" } });
    await events.push(snapshot());
  });

  await page.goto(`${workstation.origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  const originalTab = page.getByRole("tab", { name: /^会话 1 ·/ });
  await page.setViewportSize({ width: 390, height: 420 });
  await expect(page.getByRole("region", { name: "排队消息" })).toBeVisible();
  await expect(page.locator("#dispatch .send-button")).toBeInViewport({ ratio: 1 });
  await originalTab.press("Enter");
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await expect(originalTab).toHaveAttribute("aria-selected", "true");
  const queue = page.getByRole("region", { name: "排队消息" });
  const firstRow = queue.locator(`#assignment-${waitingFirst.assignmentId}`);
  const handoffRow = queue.locator(`#assignment-${waitingHandoff.assignmentId}`);
  await expect(firstRow).toContainText("会话 1");
  await expect(firstRow).toContainText("原会话下一轮");
  await expect(handoffRow).toContainText("会话 2");
  await expect(handoffRow).toContainText("交给运行中的会话");
  await expect(page.getByRole("region", { name: "任务内容" }).getByText("原会话下一轮", { exact: true })).toHaveCount(0);
  await expect(firstRow.getByRole("button", { name: "立即追加" })).toHaveCount(0);
  await input(page).fill("仍在编写的草稿");
  for (const [width, height] of [[1440, 900], [390, 844], [320, 600], [390, 420]]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator("#dispatch .send-button")).toBeInViewport({ ratio: 1 });
    await expect(firstRow.getByRole("button", { name: "展开" })).toHaveCount(0);
    for (const row of [firstRow, handoffRow]) {
      expect(await row.evaluate(el => el.clientHeight + el.clientTop)).toBeGreaterThanOrEqual(56);
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    for (const control of await handoffRow.locator("button, a").all()) {
      const box = await control.boundingBox();
      expect(box?.height).toBeGreaterThanOrEqual(38);
      expect(box?.width).toBeGreaterThanOrEqual(38);
    }
    const text = handoffRow.locator(".task-queue-instruction");
    await handoffRow.getByRole("button", { name: "展开" }).tap();
    await expect(text).not.toHaveAttribute("data-folded", "true");
    expect(await text.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    await handoffRow.getByRole("button", { name: "收起" }).press("Enter");
    await expect(text).toHaveAttribute("data-folded", "true");
    await expect(page.locator("#dispatch .send-button")).toBeInViewport({ ratio: 1 });
  }
  const append = handoffRow.getByRole("button", { name: "立即追加" });
  await expect(append).toBeEnabled();
  supported = false;
  revision++;
  await events.push(snapshot());
  await expect(append).toHaveCount(0);
  supported = true;
  blockedByApproval = true;
  revision++;
  await events.push(snapshot());
  await expect(append).toBeDisabled();
  await expect(append).toHaveAccessibleDescription("等待当前轮审批");
  await expect(handoffRow.getByText("等待当前轮审批", { exact: true })).toBeVisible();
  blockedByApproval = false;
  revision++;
  await events.push(snapshot());
  await expect(append).toBeEnabled();
  await append.click();
  await expect(handoffRow).toHaveCount(0);
  await expect(page.getByRole("region", { name: "操作提示" })).toContainText("会话 2 · 已加入会话");
  await expect(queue.getByRole("group", { name: "补充结果" })).toHaveCount(0);
  await expect(input(page)).toHaveText("仍在编写的草稿");
});
