import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, input, mockTaskEvents } from "./helpers.ts";

test.use({ workstationMode: "handoff" });

type Live = Record<string, unknown>;

// Session 1 is delivered; session 2 has a delivered turn and one still running. Both can be continued.
async function runningTask(page: Page, request: APIRequestContext, origin: string, firstSnapshot?: Promise<void>) {
  const taskId = await createDeliveredTask(origin, request, "补充发送目标");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const base = detail.assignments[0];
  const turn = (session: string, n: number, more: object = {}) => ({
    ...base, assignmentId: randomUUID(), turn: n, sessionId: session, targetSessionId: session,
    conversationKey: JSON.stringify([base.toolId, session]), canResume: true, instruction: `指令 ${n}`,
    result: { ...base.result, resultId: randomUUID(), text: `结果 ${n}` }, ...more,
  });
  const one = turn("one", 1), two = turn("two", 2);
  const running = turn("two", 3, { state: "running", canResume: false, result: null, finishedAt: null });
  const startedAt = new Date().toISOString();
  let revision = 1;
  let live: Live = { canSteer: true, steerSupported: true };
  const snapshot = () => ({
    version: detail.version, resumeRevision: detail.resumeRevision, active: true,
    liveAssignments: [{ assignmentId: running.assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      acpVersion: 2, revision, truncated: false, parts: [], ...live }],
  });
  const events = await mockTaskEvents(page, taskId, async () => {
    await firstSnapshot;
    return snapshot();
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [one, two, running] } }));
  const steers: string[] = [];
  const dispatches: Record<string, unknown>[] = [];
  await page.route(`**/api/assignments/*/append`, async route => {
    steers.push(route.request().postDataJSON().runningAssignmentId);
    return route.fulfill({ status: 400, json: { error: "测试不受理直接追加" } });
  });
  await page.route(url => url.pathname.includes(`/api/tasks/${taskId}/assignments`), route => {
    if (route.request().method() !== "POST") return route.fallback();
    dispatches.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "测试不受理派发" } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  return {
    one, steers, dispatches,
    async update(next: Live) {
      live = next;
      revision++;
      await events.push(snapshot());
    },
  };
}

const tab = (page: Page, name: string) => page.getByRole("tablist", { name: "任务会话" }).getByRole("tab", { name: new RegExp(`^${name} ·`) });
const target = (page: Page, name: string) => tab(page, name).locator(".session-tab-target");
const steer = (page: Page) => page.getByRole("button", { name: "发送补充" });
const next = (page: Page) => page.getByRole("button", { name: "发送消息", exact: true });

for (const mode of ["支持追加", "等待审批", "尚无实时快照"] as const) {
  test(`运行中按 Enter 始终向发送目标派发 · ${mode}`, async ({ page, request, workstation }) => {
    const first = Promise.withResolvers<void>();
    const task = await runningTask(page, request, workstation.origin, mode === "尚无实时快照" ? first.promise : undefined);
    try {
      await expect(target(page, "会话 2")).toHaveCount(1);
      if (mode === "等待审批") {
        const expiresAt = new Date(Date.now() + 120_000).toISOString();
        await task.update({ steerSupported: true, approvalPending: { count: 1, expiresAt, locator: "x" } });
      }
      await input(page).fill("交给下一轮");
      await expect(next(page)).toBeEnabled();
      await expect(steer(page)).toHaveCount(0);
      await input(page).press("Enter");
      await expect.poll(() => task.dispatches.length).toBe(1);
      expect(task.dispatches[0]).toMatchObject({ instruction: "交给下一轮" });
      expect(task.steers).toEqual([]);
    } finally {
      first.resolve();
    }
  });
}

test("仅查看其他运行会话时，按已有的发送目标派发", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await tab(page, "会话 1").click();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await tab(page, "会话 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "仅查看，不切换发送目标" }).click();
  await expect(tab(page, "会话 2")).toHaveAttribute("aria-selected", "true");
  await expect(target(page, "会话 1")).toHaveCount(1);
  await input(page).fill("只给会话 1");
  await next(page).click();
  await expect.poll(() => task.dispatches.length).toBe(1);
  expect(task.dispatches[0]).toMatchObject({ instruction: "只给会话 1", resumeFromAssignmentId: task.one.assignmentId });
  expect(task.steers).toEqual([]);
});
