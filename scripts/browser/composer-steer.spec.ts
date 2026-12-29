import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { chooseSessionMode, createDeliveredTask, input, mockTaskEvents } from "./helpers.ts";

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
  let finished = false;
  const snapshot = () => ({
    version: finished ? "finished" : detail.version, resumeRevision: detail.resumeRevision, active: !finished,
    liveAssignments: finished ? [] : [{ assignmentId: running.assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      acpVersion: 2, revision, truncated: false, parts: [], ...live }],
  });
  const events = await mockTaskEvents(page, taskId, async () => {
    await firstSnapshot;
    return snapshot();
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, version: finished ? "finished" : detail.version,
      assignments: [one, two, finished ? turn("two", 3, { assignmentId: running.assignmentId }) : running] } }));
  const steers: string[] = [];
  const dispatches: Record<string, unknown>[] = [];
  let respond = async () => "accepted";
  await page.route(`**/api/assignments/*/steer`, async route => {
    steers.push(route.request().postDataJSON().instruction);
    const outcome = await respond();
    return route.fulfill({ json: { taskId, assignmentId: running.assignmentId, outcome } });
  });
  await page.route(url => url.pathname.includes(`/api/tasks/${taskId}/assignments`), route => {
    if (route.request().method() !== "POST") return route.fallback();
    dispatches.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: "测试不受理派发" } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  if (!firstSnapshot) await expect(steer(page)).toBeEnabled();
  return {
    taskId, one, two, running, steers, dispatches, events,
    onSteer(next: () => Promise<string>) { respond = next; },
    async finish() {
      finished = true;
      await events.push(snapshot());
    },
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
const form = (page: Page) => page.locator(".dispatch-form");

for (const path of ["仅查看", "继续会话"] as const) {
  test(`发送目标是另一会话时按目标派发，不补充到正在查看的会话 · ${path}`, async ({ page, request, workstation }) => {
    const task = await runningTask(page, request, workstation.origin);
    await expect(target(page, "会话 2")).toHaveCount(1);
    await expect(steer(page)).toBeEnabled();
    if (path === "仅查看") {
      await tab(page, "会话 1").click();
      await expect(target(page, "会话 1")).toHaveCount(1);
      await tab(page, "会话 2").click({ button: "right" });
      await page.getByRole("menuitem", { name: "仅查看，不切换发送目标" }).click();
    } else {
      // An earlier choice for this turn does not follow the target to another session.
      await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
      await form(page).getByRole("button", { name: "改为补充当前轮" }).click();
      await tab(page, "会话 1").click({ button: "right" });
      await page.getByRole("menuitem", { name: "继续会话 1" }).click();
    }
    await expect(tab(page, "会话 2")).toHaveAttribute("aria-selected", "true");
    await expect(target(page, "会话 1")).toHaveCount(1);
    await expect(form(page)).toContainText("会话 2仍在运行，发送会派发到会话 1。");
    await input(page).fill("只给会话 1");
    await expect(next(page)).toBeEnabled();
    await input(page).press("Enter");
    await expect.poll(() => task.dispatches.length).toBe(1);
    expect(task.dispatches[0]).toMatchObject({ instruction: "只给会话 1", resumeFromAssignmentId: task.one.assignmentId });
    expect(task.steers).toEqual([]);
  });
}

test("发送目标是另一会话时，仍可明确改为补充当前轮", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await tab(page, "会话 1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "继续会话 1" }).click();
  await form(page).getByRole("button", { name: "改为补充当前轮" }).click();
  await expect(form(page)).toContainText("发送会补充到会话 2 的当前轮");
  await input(page).fill("明确补充");
  await input(page).press("Enter");
  await expect.poll(() => task.steers).toEqual(["明确补充"]);
  expect(task.dispatches).toEqual([]);
});

for (const cause of ["审批", "提问", "断线", "结果未知"] as const) {
  test(`暂不能补充时保持补充模式并说明原因，按 Enter 不产生派发 · ${cause}`, async ({ page, request, workstation }) => {
    const task = await runningTask(page, request, workstation.origin);
    await expect(steer(page)).toBeEnabled();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    if (cause === "结果未知") {
      task.onSteer(async () => "unknown");
      await input(page).fill("第一条");
      await input(page).press("Enter");
    }
    await input(page).fill("写到一半");
    if (cause === "审批") await task.update({ steerSupported: true, approvalPending: { count: 1, expiresAt, locator: "x" } });
    if (cause === "提问") await task.update({ steerSupported: true, elicitations: [{ requestId: randomUUID(), expiresAt, message: "请核对", fields: [] }] });
    if (cause === "断线") {
      task.events.setHandler(() => ({ abort: true }));
      await task.events.close();
    }
    await expect(form(page)).toContainText({ 审批: "等待审批，暂不能补充", 提问: "等待回答提问，暂不能补充",
      断线: "实时连接已中断，暂不能补充", 结果未知: "上一条补充结果未知，请先查看会话" }[cause]);
    await expect(steer(page)).toBeDisabled();
    await input(page).press("Enter");
    await expect(input(page)).toHaveText("写到一半");
    if (cause === "审批") {
      await task.update({ canSteer: true, steerSupported: true });
      await expect(steer(page)).toBeEnabled();
    }
    expect(task.dispatches).toEqual([]);
    expect(task.steers).toEqual(cause === "结果未知" ? ["第一条"] : []);
    // Only the user turns it into a dispatch.
    await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
    await input(page).press("Enter");
    await expect.poll(() => task.dispatches.length).toBe(1);
  });
}

test("工具不支持补充时照常派发，没有补充提示", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await expect(steer(page)).toBeVisible();
  await task.update({ acpVersion: 1 });
  await expect(next(page)).toBeVisible();
  await expect(form(page)).not.toContainText("补充");
});

test("空内容按补充提示", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await steer(page).click();
  await expect(form(page)).toContainText("请输入补充内容。");
  expect(task.steers).toEqual([]);
});

test("确认期间离开任务，被拒绝的原文在返回后退回输入框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await createDeliveredTask(origin, request, "另一个任务");
  const task = await runningTask(page, request, origin);
  const gate = Promise.withResolvers<string>();
  task.onSteer(() => gate.promise);
  await input(page).fill("离开前的补充");
  await input(page).press("Enter");
  await expect.poll(() => task.steers.length).toBe(1);
  const rail = page.getByRole("complementary", { name: "任务侧栏" });
  await rail.getByRole("link", { name: /另一个任务/ }).first().click();
  await expect(page).not.toHaveURL(new RegExp(task.taskId));
  await expect(input(page)).toHaveText("");
  const answered = page.waitForResponse("**/steer");
  gate.resolve("rejected");
  await answered;
  await page.goBack();
  await expect(input(page)).toHaveText("离开前的补充");
  await expect(form(page).getByRole("alert")).toContainText("补充指令未插入，可以重新提交。");
  expect(task.dispatches).toEqual([]);
});

test("已选定的派发不随轮次状态变成补充", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
  await input(page).fill("留给下一轮");
  await task.update({ stage: "starting", acpVersion: undefined });
  await task.update({ canSteer: true, steerSupported: true });
  await expect(form(page)).toContainText("会话 2仍在运行，发送会另行派发。");
  await input(page).press("Enter");
  await expect.poll(() => task.dispatches.length).toBe(1);
  expect(task.dispatches[0]).toMatchObject({ instruction: "留给下一轮" });
  expect(task.steers).toEqual([]);
});

for (const from of ["同一会话", "另一会话"] as const) {
  test(`补充写到一半时该轮结束，确认前不会变成派发 · 发送目标是${from}`, async ({ page, request, workstation }) => {
    const task = await runningTask(page, request, workstation.origin);
    await expect(steer(page)).toBeEnabled();
    if (from === "另一会话") {
      await tab(page, "会话 1").click({ button: "right" });
      await page.getByRole("menuitem", { name: "继续会话 1" }).click();
      await form(page).getByRole("button", { name: "改为补充当前轮" }).click();
    }
    await input(page).fill("只想补充");
    await task.update({ parentEnded: true });
    await expect(form(page)).toContainText("要补充的一轮已结束");
    await expect(steer(page)).toBeDisabled();
    await task.finish();
    await expect(page.getByText("结果 3")).toBeVisible();
    await expect(steer(page)).toBeDisabled();
    await input(page).press("Enter");
    await expect(input(page)).toHaveText("只想补充");
    expect(task.dispatches).toEqual([]);
    await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
    await expect(next(page)).toBeEnabled();
    await input(page).press("Enter");
    await expect.poll(() => task.dispatches.length).toBe(1);
    expect(task.dispatches[0]).toMatchObject({ instruction: "只想补充",
      resumeFromAssignmentId: from === "同一会话" ? task.two.assignmentId : task.one.assignmentId });
    expect(task.steers).toEqual([]);
  });
}

test("退回的原文合并后过长时不会被下一条补充覆盖，清空后取回", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  const gate = Promise.withResolvers<string>();
  task.onSteer(() => gate.promise);
  const first = "甲".repeat(40_000);
  await input(page).fill(first);
  await input(page).press("Enter");
  await expect.poll(() => task.steers.length).toBe(1);
  await input(page).fill("乙".repeat(30_000));
  gate.resolve("rejected");
  await expect(steer(page)).toBeEnabled();
  await input(page).press("Enter");
  await expect(form(page).getByRole("alert")).toContainText("清空输入框即可取回");
  expect(task.steers.length).toBe(1);
  await input(page).fill("");
  await expect(input(page)).toHaveText(first);
});

for (const typed of ["", "确认期间新写的"]) {
  test(`确认期间该轮结束后被拒，退回的原文不会变成派发${typed ? " · 已有新内容" : ""}`, async ({ page, request, workstation }) => {
    const task = await runningTask(page, request, workstation.origin);
    const gate = Promise.withResolvers<string>();
    task.onSteer(() => gate.promise);
    await input(page).fill("赶在结束前补充");
    await input(page).press("Enter");
    await expect.poll(() => task.steers.length).toBe(1);
    await expect(input(page)).toHaveText("");
    await task.finish();
    await expect(page.getByText("结果 3")).toBeVisible();
    if (typed) await input(page).fill(typed);
    gate.resolve("rejected");
    await expect(input(page)).toContainText("赶在结束前补充");
    await expect(form(page)).toContainText("要补充的一轮已结束");
    await expect(steer(page)).toBeDisabled();
    await input(page).press("Enter");
    await expect(input(page)).toContainText("赶在结束前补充");
    expect(task.dispatches).toEqual([]);
    await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
    await input(page).press("Enter");
    await expect.poll(() => task.dispatches.length).toBe(1);
    expect(task.steers.length).toBe(1);
  });
}

test("从新会话改为运行中的会话后，已有草稿重新按默认补充", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await expect(steer(page)).toBeEnabled();
  await chooseSessionMode(page, "new");
  await input(page).fill("先写给新会话");
  await expect(form(page)).toContainText("会话 2仍在运行，发送会另行派发。");
  await tab(page, "会话 2").click({ button: "right" });
  await page.getByRole("menuitem", { name: "继续会话 2" }).click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(input(page)).toHaveText("先写给新会话");
  await expect(form(page)).toContainText("发送会补充到会话 2 的当前轮");
  await expect(steer(page)).toBeEnabled();
  expect(task.dispatches).toEqual([]);
});

for (const choose of [false, true]) {
  test(`首个快照未到、工具启动中都先不发送${choose ? "，可明确改为派发" : "，可补充后按默认补充"}`, async ({ page, request, workstation }) => {
    const first = Promise.withResolvers<void>();
    const task = await runningTask(page, request, workstation.origin, first.promise);
    await expect(target(page, "会话 2")).toHaveCount(1);
    const waits = async () => {
      await expect(form(page)).toContainText("正在确认当前轮能否补充");
      await expect(next(page)).toBeDisabled();
      await input(page).press("Enter");
      await expect(input(page)).toHaveText("刚派发完就写");
      expect(task.dispatches).toEqual([]);
    };
    await input(page).fill("刚派发完就写");
    await waits();
    await task.update({ stage: "starting", acpVersion: undefined });
    first.resolve();
    // The stage shown on the turn proves the startup state arrived.
    await expect(page.locator(`#assignment-${task.running.assignmentId}`)).toContainText("启动工具");
    await waits();
    await task.update({ stage: "resuming_session" });
    await expect(page.locator(`#assignment-${task.running.assignmentId}`)).toContainText("恢复会话");
    await waits();
    if (choose) await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
    // Supported, but the tool has not taken the instruction yet.
    await task.update({ steerSupported: true });
    if (!choose) await expect(steer(page)).toBeDisabled();
    await task.update({ canSteer: true, steerSupported: true });
    if (choose) await expect(form(page)).toContainText("会话 2仍在运行，发送会另行派发。");
    else await expect(steer(page)).toBeEnabled();
    await input(page).press("Enter");
    await expect.poll(() => [task.steers.length, task.dispatches.length]).toEqual(choose ? [0, 1] : [1, 0]);
  });
}

test("启动中写的内容，工具不支持补充时进入执行阶段后照常派发", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await task.update({ stage: "starting", acpVersion: undefined });
  await expect(next(page)).toBeVisible();
  await input(page).fill("普通派发");
  await expect(next(page)).toBeDisabled();
  await task.update({ stage: "running", acpVersion: 1 });
  await expect(next(page)).toBeEnabled();
  await expect(form(page)).not.toContainText("补充");
  await input(page).press("Enter");
  await expect.poll(() => task.dispatches.length).toBe(1);
  expect(task.steers).toEqual([]);
});

test("启动中实时连接中断时说明原因，仍可改为派发", async ({ page, request, workstation }) => {
  const task = await runningTask(page, request, workstation.origin);
  await task.update({ stage: "starting", acpVersion: undefined });
  await expect(next(page)).toBeVisible();
  await input(page).fill("断线时写的");
  await expect(form(page)).toContainText("正在确认当前轮能否补充");
  task.events.setHandler(() => ({ abort: true }));
  await task.events.close();
  await expect(form(page)).toContainText("实时连接已中断，暂不能确认能否补充");
  await expect(next(page)).toBeDisabled();
  await input(page).press("Enter");
  await expect(input(page)).toHaveText("断线时写的");
  expect(task.dispatches).toEqual([]);
  await form(page).getByRole("button", { name: "改为下一轮派发" }).click();
  await input(page).press("Enter");
  await expect.poll(() => task.dispatches.length).toBe(1);
  expect(task.steers).toEqual([]);
});
