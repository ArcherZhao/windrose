import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, mockTaskEvents } from "./helpers.ts";

for (const acpVersion of [1, 2]) {
  test(`ACP v${acpVersion} 子工作取消后仅手动通知父会话，同一代次禁止重复送达`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "父会话等待子 Agent");
    const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    const { assignmentId } = detail.assignments[0];
    const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
    const child = { childKey: "child-a", title: "子工作 A", state: "running", generation: 3,
      stopReason: undefined as string | undefined, cancelSupported: true, canNotifyParent: false,
      parentNotification: undefined as string | undefined };
    const live = {
      assignmentId, stage: "running", startedAt: new Date().toISOString(), revision: 1, partsRevision: 1,
      truncated: false, serverTime: new Date().toISOString(), acpVersion, parts: [], subagents: [child],
    };
    await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
      route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], state: "running" }] } }));
    const events = await mockTaskEvents(page, taskId, () => ({
      version: detail.version,
      resumeRevision: detail.resumeRevision,
      active: true,
      liveAssignments: [live],
    }));
    await page.route(`**/api/assignments/${assignmentId}/subagents/child-a/cancel`, async route => {
      child.state = "idle";
      child.stopReason = "cancelled";
      child.canNotifyParent = true;
      child.cancelSupported = false;
      live.revision++;
      live.serverTime = new Date().toISOString();
      await route.fulfill({ status: 202, json: { assignmentId } });
      await events.push({ version: detail.version, resumeRevision: detail.resumeRevision, active: true, liveAssignments: [live] });
    });
    const responseGate = Promise.withResolvers<void>();
    let notifications = 0;
    await page.route(`**/api/assignments/${assignmentId}/subagents/child-a/notify-parent`, async route => {
      expect(route.request().postDataJSON()).toEqual({ generation: 3 });
      expect(route.request().headers()["idempotency-key"]).toBeTruthy();
      expect(route.request().headers()["x-windrose-expected-workstation"]).toEqual(workstationUuid);
      notifications++;
      child.parentNotification = "sending";
      live.revision++;
      live.serverTime = new Date().toISOString();
      await events.push({ version: detail.version, resumeRevision: detail.resumeRevision, active: true, liveAssignments: [live] });
      await responseGate.promise;
      child.parentNotification = "injected";
      child.canNotifyParent = false;
      live.revision++;
      live.serverTime = new Date().toISOString();
      await route.fulfill({ json: { outcome: "injected" } });
      await events.push({ version: detail.version, resumeRevision: detail.resumeRevision, active: true, liveAssignments: [live] });
    });
    await page.setViewportSize({ width: 390, height: 780 });
    await page.goto(`${origin}/?task=${taskId}`);
    const card = page.locator(`#assignment-${assignmentId}`);
    await card.getByText("子 Agent · 1/1 活跃", { exact: true }).click();
    const notify = card.getByRole("button", { name: "通知父会话", exact: true });
    await expect(notify).toHaveCount(0);
    await card.getByRole("button", { name: "停止此子 Agent 的当前工作" }).click();
    await expect(notify).toBeEnabled();
    expect(notifications).toBe(0);
    await expect(card).toContainText("父会话可能仍在等待");
    await notify.click();
    await expect.poll(() => notifications).toBe(1);
    await expect(card).toContainText("正在通知父会话");
    try {
      await expect(notify).toBeDisabled();
    } finally {
      responseGate.resolve();
    }
    await expect(card).toContainText("通知已送达父会话");
    await expect(notify).toHaveCount(0);
    expect(notifications).toBe(1);
  });
}

test("仅在服务端重新允许时手动重试失败，未知结果与历史记录不可重发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "等待被取消的子任务");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { assignmentId } = detail.assignments[0];
  const child = { childKey: "child-a", title: "子工作 A", state: "idle", generation: 3,
    stopReason: "cancelled", canNotifyParent: true, parentNotification: undefined as string | undefined };
  const live = {
    assignmentId, stage: "running", startedAt: new Date().toISOString(), revision: 1, partsRevision: 1,
    truncated: false, serverTime: new Date().toISOString(), acpVersion: 2, parts: [], subagents: [child],
  };
  let executionActive = true;
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0],
      state: executionActive ? "running" : "succeeded",
      processFeedback: { hasProcess: false, subagents: [child] },
    }] } }));
  const events = await mockTaskEvents(page, taskId, () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: executionActive,
    liveAssignments: executionActive ? [live] : [],
  }));
  const keys: string[] = [];
  await page.route(`**/api/assignments/${assignmentId}/subagents/child-a/notify-parent`, async route => {
    keys.push(route.request().headers()["idempotency-key"]);
    expect(route.request().postDataJSON()).toEqual({ generation: 3 });
    child.canNotifyParent = false;
    live.revision++;
    live.serverTime = new Date().toISOString();
    if (keys.length === 1) {
      child.parentNotification = "failed";
      await route.fulfill({ json: { outcome: "failed" } });
      await events.push({ version: detail.version, resumeRevision: detail.resumeRevision, active: executionActive, liveAssignments: [live] });
      return;
    }
    child.parentNotification = "unknown";
    await route.abort("connectionreset");
    await events.push({ version: detail.version, resumeRevision: detail.resumeRevision, active: executionActive, liveAssignments: [live] });
  });
  const card = page.locator(`#assignment-${assignmentId}`);
  const notify = card.getByRole("button", { name: "通知父会话", exact: true });
  async function openTree() {
    await page.goto(`${origin}/?task=${taskId}`);
    await card.getByText("子 Agent · 0/1 活跃", { exact: true }).click();
  }

  await openTree();
  await notify.click();
  await expect(card).toContainText("通知父会话失败");
  await expect(notify).toHaveCount(0);
  expect(keys).toHaveLength(1);
  child.canNotifyParent = true;
  live.revision++;
  await openTree();
  await expect(notify).toBeEnabled();
  await notify.click();
  await expect(card).toContainText("通知结果未知");
  await expect(notify).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[0]).not.toEqual(keys[1]);
  await openTree();
  await expect(card).toContainText("通知结果未知");
  await expect(notify).toHaveCount(0);

  executionActive = false;
  child.canNotifyParent = true;
  child.parentNotification = undefined;
  await openTree();
  await expect(notify).toHaveCount(0);
  expect(keys).toHaveLength(2);
});
