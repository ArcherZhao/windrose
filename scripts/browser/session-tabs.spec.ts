import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { chooseSessionMode, createDeliveredTask, input, isBoundRequest, mockTaskEvents } from "./helpers.ts";

type Item = Record<string, any>;

// One real delivered task, served with a fixed assignment list: session 1 (a1, a2),
// session 2 (b1) and an independent review of a1 that belongs to neither session.
async function sessionsTask(page: Page, request: any, origin: string, extra: (base: Item) => Item[] = () => []) {
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 session-tabs");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const turn = (id: string, session: string, n: number, more: Item = {}) => ({
    ...base, assignmentId: id, turn: n, sessionId: session, conversationKey: JSON.stringify([base.toolId, session]), canResume: true,
    instruction: `指令 ${id}`, result: { ...base.result, resultId: randomUUID(), text: `结果 ${id}` }, ...more,
  });
  const a1 = turn(randomUUID(), "one", 1);
  const b1 = turn(randomUUID(), "two", 2);
  const review = turn(randomUUID(), "reviewer", 3, { sessionId: "reviewer", conversationKey: "reviewer", canResume: false,
    review: { sourceAssignmentId: a1.assignmentId, sourceResultId: a1.result.resultId, parsedVerdict: "CONCERNS", evidenceKind: "text_only" } });
  const a2 = turn(randomUUID(), "one", 4);
  const assignments = [a1, b1, review, a2, ...extra(base)];
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments } }));
  return { taskId, url, detail, base, a1, a2, b1, review, assignments };
}

const tabs = (page: Page) => page.getByRole("tablist", { name: "任务会话" });
const tab = (page: Page, name: string) => tabs(page).getByRole("tab", { name: new RegExp(`^${name} ·`) });
const target = (page: Page, name: string) => tab(page, name).locator(".session-tab-target");

test("标签切换阅读和发送目标，审稿并入被审会话，后退焦点回到标签", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1, a2, b1, review } = await sessionsTask(page, request, origin);
  await page.setViewportSize({ width: 900, height: 900 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${review.assignmentId}`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(2);
  await expect(tab(page, "会话 1")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => page.locator(".conversation-messages article[data-assignment]").evaluateAll(nodes =>
    nodes.map(node => (node as HTMLElement).dataset.assignment))).toEqual([a1.assignmentId, review.assignmentId, a2.assignmentId]);
  await expect(page.locator(`#assignment-${review.assignmentId}`)).toHaveAttribute("data-inline-review", "");
  await expect(target(page, "会话 1")).toHaveCount(1);

  await input(page).fill("切换标签时保留的草稿");
  await tab(page, "会话 2").click();
  await expect(tab(page, "会话 2")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(`#assignment-${b1.assignmentId}`)).toBeVisible();
  await expect(page.locator(`#assignment-${a1.assignmentId}`)).toHaveCount(0);
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(input(page)).toHaveText("切换标签时保留的草稿");
  await page.goBack();
  await expect(tab(page, "会话 2")).toBeFocused();
  // The latest session goes back to following the latest turn.
  await tab(page, "会话 1").click();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await expect(input(page)).toHaveText("切换标签时保留的草稿");
});

test("输入框挂着交接时只切阅读，由「继续会话」显式切换并聚焦输入框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1, b1 } = await sessionsTask(page, request, origin);
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  await page.locator(`#assignment-${a1.assignmentId}`).getByRole("button", { name: "用此结果交接" }).click();
  await tab(page, "会话 2").click();
  await expect(page.locator(`#assignment-${b1.assignmentId}`)).toBeVisible();
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  const proceed = page.getByRole("button", { name: "继续会话 2" });
  await proceed.click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(proceed).toHaveCount(0);
  await expect(input(page)).toBeFocused();
});

test("最近会话之后另有派发在等待时，点最近会话显式固定", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const waiting = { assignmentId: randomUUID() };
  const { taskId } = await sessionsTask(page, request, origin, base => [{
    ...base, ...waiting, turn: 5, sessionId: null, conversationKey: null, targetSessionId: null, result: null,
    state: "queued", finishedAt: null, instruction: "排队中的新会话",
  }]);
  await page.goto(`${origin}/?task=${taskId}`);
  // Session 1 holds the latest resumable turn, but a newer dispatch is still waiting.
  // The composer says so once it has loaded; until then a tab only changes what is read.
  await expect(page.getByText("等待最近一轮确认会话", { exact: false })).toBeVisible();
  await expect(tabs(page).getByRole("tab")).toHaveCount(3);
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  await tab(page, "会话 1").click();
  await expect(target(page, "会话 1")).toHaveCount(1);
});

test("待确认派发排队时从历史会话切回最近会话仍显式固定，新会话完成后不切目标且按原目标派发", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证待确认时切回最近会话");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const turn = (id: string, session: string, n: number, more: Item = {}) => ({
    ...base, assignmentId: id, turn: n, sessionId: session, conversationKey: JSON.stringify([base.toolId, session]), canResume: true,
    instruction: `指令 ${id}`, result: { ...base.result, resultId: randomUUID(), text: `结果 ${id}` }, ...more,
  });
  const a1 = turn(randomUUID(), "one", 1);
  const b1 = turn(randomUUID(), "two", 2);
  const a2 = turn(randomUUID(), "one", 3);
  const cId = randomUUID();
  let completed = false;
  const currentVersion = () => completed ? `${detail.version}-done` : detail.version;
  const currentAssignments = () => [
    a1, b1, a2,
    completed
      ? turn(cId, "three", 4, { instruction: "排队中的新会话" })
      : {
          ...base, assignmentId: cId, turn: 4, sessionId: null, conversationKey: null, targetSessionId: null,
          result: null, state: "queued", finishedAt: null, instruction: "排队中的新会话",
        },
  ];
  const dispatches: Array<{ url: string; body: Record<string, any> }> = [];
  await page.route(url + "?**", route => route.fulfill({
    json: { ...detail, version: currentVersion(), assignments: currentAssignments() },
  }));
  const events = await mockTaskEvents(page, taskId, () => ({
    version: currentVersion(),
    resumeRevision: detail.resumeRevision,
    active: !completed,
    liveAssignments: [],
  }));
  await page.route(`**/api/tasks/${taskId}/assignments**`, async route => {
    if (route.request().method() !== "POST") return route.fallback();
    dispatches.push({
      url: route.request().url(),
      body: route.request().postDataJSON() as Record<string, any>,
    });
    await route.fulfill({ status: 202, json: { taskId, assignmentId: randomUUID(), state: "queued" } });
  });

  await page.goto(`${origin}/?task=${taskId}`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(3);
  await expect(page.locator(".session-tab-target")).toHaveCount(0);

  await input(page).fill("准备发给会话 1 的草稿");
  await tab(page, "会话 2").click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(input(page)).toHaveText("准备发给会话 1 的草稿");

  await tab(page, "会话 1").click();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await expect(input(page)).toHaveText("准备发给会话 1 的草稿");

  completed = true;
  await events.push({
    version: currentVersion(),
    resumeRevision: detail.resumeRevision,
    active: false,
    liveAssignments: [],
  });
  await expect(tab(page, "会话 3")).toBeVisible();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await expect(target(page, "会话 3")).toHaveCount(0);
  await expect(input(page)).toHaveText("准备发给会话 1 的草稿");

  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => dispatches.length).toBe(1);
  expect(isBoundRequest(dispatches[0].url, `/api/tasks/${taskId}/assignments`) ||
    new URL(dispatches[0].url).pathname === `/api/tasks/${taskId}/assignments`).toBe(true);
  expect(dispatches[0].body.resumeFromAssignmentId).toBe(a2.assignmentId);
  expect(dispatches[0].body.instruction).toBe("准备发给会话 1 的草稿");
});

test("通过已有会话选择本任务会话时，标签栏同步显示发送箭头并隐藏继续会话按钮", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1, b1 } = await sessionsTask(page, request, origin);
  await page.route("**/api/sessions?**", route => route.fulfill({
    json: {
      sessions: [
        { sessionId: "two", title: "任务内会话二" },
        { sessionId: "outside-99", title: "外部会话" },
      ],
      nextCursor: "",
    },
  }));
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  await expect(target(page, "会话 1")).toHaveCount(1);

  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("two");
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(target(page, "会话 1")).toHaveCount(0);

  await tab(page, "会话 2").click();
  await expect(page.locator(`#assignment-${b1.assignmentId}`)).toBeVisible();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "继续会话 2" })).toHaveCount(0);

  // The composer already continues a task session, so tabs switch the target again.
  await tab(page, "会话 1").click();
  await expect(page.locator(`#assignment-${a1.assignmentId}`)).toBeVisible();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "继续会话 1" })).toHaveCount(0);

  await chooseSessionMode(page, "existing");
  await page.getByRole("combobox", { name: "已有会话", exact: true }).selectOption("outside-99");
  await page.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "继续会话 1" })).toBeVisible();
});

test("选了新会话时点标签只切阅读；续上任务会话后点标签恢复同步切换", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1, b1 } = await sessionsTask(page, request, origin);
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  await chooseSessionMode(page, "new");
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  await tab(page, "会话 2").click();
  await expect(page.locator(`#assignment-${b1.assignmentId}`)).toBeVisible();
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  await page.getByRole("button", { name: "继续会话 2" }).click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await tab(page, "会话 1").click();
  await expect(target(page, "会话 1")).toHaveCount(1);
});

test("最新一轮失败、输入框隐藏时，点标签只切阅读，不唤出输入框", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1 } = await sessionsTask(page, request, origin, base => [{
    ...base, assignmentId: randomUUID(), turn: 5, sessionId: "two", conversationKey: JSON.stringify([base.toolId, "two"]),
    result: null, state: "failed", error: "执行失败", instruction: "失败的一轮",
  }]);
  await page.goto(`${origin}/?task=${taskId}`);
  await expect(tab(page, "会话 2")).toHaveAttribute("aria-selected", "true");
  await expect(input(page)).toHaveCount(0);
  // With no composer there is no send target to mark.
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  await tab(page, "会话 1").click();
  await expect(page.locator(`#assignment-${a1.assignmentId}`)).toBeVisible();
  await expect(input(page)).toHaveCount(0);
  await expect(page.locator(".session-tab-target")).toHaveCount(0);
  // Continuing is still an explicit choice.
  await page.getByRole("button", { name: "继续会话 1" }).click();
  await expect(input(page)).toBeVisible();
  await expect(target(page, "会话 1")).toHaveCount(1);
});

test("方向键只移动焦点，回车才切换；正文读取中的方向键不放弃定位", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, url, detail, a2, b1, assignments } = await sessionsTask(page, request, origin);
  const bodies = Promise.withResolvers<void>();
  const { instruction, result, ...unread } = a2;
  await page.route(url + "?**", async route => {
    if (new URL(route.request().url()).searchParams.get("view") !== "bodies") return route.fulfill({ json: { ...detail, view: "compact",
      assignments: assignments.map(item => item === a2
        ? { ...unread, bodiesLoaded: false, result: { ...result, text: undefined } } : { ...item, bodiesLoaded: true }) } });
    await bodies.promise;
    return route.fulfill({ json: { version: detail.version, bodies: [{ assignmentId: a2.assignmentId, instruction, result }] } });
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${a2.assignmentId}`);
  const card = page.locator(`#assignment-${a2.assignmentId}`);
  await expect(card).toHaveAttribute("data-body-pending");
  await tab(page, "会话 1").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "会话 2")).toBeFocused();
  bodies.resolve();
  // Locating the turn finishes by moving the focus to it.
  await expect(card).toBeFocused();

  await tab(page, "会话 1").focus();
  await page.keyboard.press("ArrowRight");
  await expect(tab(page, "会话 2")).toBeFocused();
  await expect(tab(page, "会话 1")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(tab(page, "会话 2")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(`#assignment-${b1.assignmentId}`)).toBeFocused();
  await tab(page, "会话 2").focus();
  await page.keyboard.press("Home");
  await expect(tab(page, "会话 1")).toBeFocused();
});

test("窄屏溢出时，被遮住的标签有待处理事项会在边缘提示", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1 } = await sessionsTask(page, request, origin, base => Array.from({ length: 5 }, (_, index) => ({
    ...base, assignmentId: randomUUID(), turn: 10 + index, sessionId: `more-${index}`, conversationKey: `more-${index}`,
    canResume: true, result: index === 4 ? null : { ...base.result, resultId: randomUUID() },
    state: index === 4 ? "needs_check" : "succeeded",
  })));
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  await expect(tabs(page).getByRole("tab")).toHaveCount(7);
  const strip = page.locator(".session-tabs-strip");
  await expect(strip).toHaveAttribute("data-pending-right", "");
  await expect(strip).toHaveAttribute("data-overflow-right", "");
  await expect(strip).not.toHaveAttribute("data-overflow-left", "");
  await page.locator(".session-tabs-scroller").evaluate(element => { element.scrollLeft = element.scrollWidth; });
  await expect(strip).not.toHaveAttribute("data-pending-right", "");
  await expect(strip).not.toHaveAttribute("data-overflow-right", "");
  await expect(strip).toHaveAttribute("data-overflow-left", "");
});

test("长按标签显示详情且不切换；悬停显示同样的详情", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1 } = await sessionsTask(page, request, origin);
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  const second = tab(page, "会话 2");
  await second.dispatchEvent("pointerdown", { pointerType: "touch", isPrimary: true });
  const detail = page.locator(".session-tab-detail");
  await expect(detail).toContainText("会话 2");
  await second.dispatchEvent("pointerup", { pointerType: "touch", isPrimary: true });
  // A touch click carries detail 1; detail 0 is a keyboard click and always switches.
  await second.dispatchEvent("click", { detail: 1 });
  await expect(tab(page, "会话 1")).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(detail).toHaveCount(0);
  await tab(page, "会话 1").hover();
  await expect(detail).toContainText("会话 1");
  await expect(detail).toContainText("2 轮");
});

test("悬停详情跟随深浅色主题，鼠标可移入并点击移到任务，移开后关闭", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1 } = await sessionsTask(page, request, origin);
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  const detail = page.locator(".session-tab-detail");
  const lightness = () => detail.evaluate(element => {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const read = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return (r + g + b) / 3;
    };
    const style = getComputedStyle(element);
    return { background: read(style.backgroundColor), text: read(style.color) };
  });
  await tab(page, "会话 1").hover();
  await expect(detail).toContainText("会话 1");
  await page.emulateMedia({ colorScheme: "light" });
  let colors = await lightness();
  expect(colors.background).toBeGreaterThan(200);
  expect(colors.text).toBeLessThan(100);
  await page.emulateMedia({ colorScheme: "dark" });
  colors = await lightness();
  expect(colors.background).toBeLessThan(100);
  expect(colors.text).toBeGreaterThan(150);

  // Cross the gap in small steps, then rest longer than the closing delay.
  const move = detail.getByRole("button", { name: "移到任务…" });
  const box = (await move.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await page.waitForTimeout(500);
  await expect(detail).toBeVisible();
  await page.mouse.move(700, 500);
  await expect(detail).toHaveCount(0);

  await tab(page, "会话 1").hover();
  await expect(detail).toBeVisible();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 12 });
  await page.mouse.down();
  await page.mouse.up();
  await expect(page.locator("dialog.task-move")).toBeVisible();
  await expect(detail).toHaveCount(0);
});

test("被审轮次上方的审稿持续输出时，正文位置不跳动", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 inline-review");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const a1 = { ...base, sessionId: "one", conversationKey: "one", canResume: true };
  const a2 = { ...base, assignmentId: randomUUID(), turn: 3, sessionId: "one", conversationKey: "one", canResume: true,
    result: { ...base.result, resultId: randomUUID(), text: "第二轮正文\n\n".repeat(60) } };
  const live = { ...base, assignmentId: randomUUID(), turn: 2, sessionId: "rev", conversationKey: "rev", result: null,
    state: "running", finishedAt: null, review: { sourceAssignmentId: a1.assignmentId, sourceResultId: a1.result.resultId } };
  const other = { ...base, assignmentId: randomUUID(), turn: 4, sessionId: "two", conversationKey: "two", canResume: true,
    result: { ...base.result, resultId: randomUUID() } };
  const finished = { ...live, state: "succeeded", finishedAt: new Date().toISOString(),
    result: { ...base.result, resultId: randomUUID(), text: "审稿结论\n\n".repeat(90) + "审稿完成" } };
  const finishedVersion = detail.version.replace(/.$/, last => last === "0" ? "1" : "0");
  let revision = 1;
  let done = false;
  const startedAt = new Date().toISOString();
  const buildSnapshot = () => {
    const text = "审稿输出\n\n".repeat(20 * revision) + "审稿第" + revision + "段";
    return done
      ? { version: finishedVersion, resumeRevision: detail.resumeRevision, active: false, liveAssignments: [] }
      : {
          version: detail.version,
          resumeRevision: detail.resumeRevision,
          active: true,
          liveAssignments: [{
            assignmentId: live.assignmentId,
            revision,
            stage: "running",
            startedAt,
            serverTime: new Date().toISOString(),
            truncated: false,
            partsRevision: revision,
            parts: [{ type: "text", id: "a", messageId: "a", text }],
          }],
        };
  };
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, version: done ? finishedVersion : detail.version,
    assignments: [a1, done ? finished : live, a2, other] } }));
  const events = await mockTaskEvents(page, taskId, buildSnapshot);
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${a2.assignmentId}`);
  const viewport = page.getByRole("region", { name: "任务内容" });
  await expect(viewport).toContainText("审稿第1段");
  const card = page.locator(`#assignment-${a2.assignmentId}`);
  const offset = () => card.evaluate(element => element.getBoundingClientRect().top);
  await expect(card).toContainText("第二轮正文");
  // A real scroll takes over from the navigation's own anchor compensation; then
  // read inside the second turn, with the live review wholly above the viewport.
  await viewport.dispatchEvent("wheel");
  await viewport.evaluate((element, id) => {
    const target = document.getElementById(id)!;
    element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top + 40;
  }, `assignment-${a2.assignmentId}`);
  const before = await offset();
  const top = await viewport.evaluate(element => element.getBoundingClientRect().top);
  expect(Math.abs(before - top + 40)).toBeLessThan(2);
  revision++;
  await events.push(buildSnapshot());
  await expect(viewport).toContainText("审稿第2段");
  await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(1);
  // Finishing swaps the live output for the result in a detail update, which the
  // reading anchor already corrects; the review observer must not add it again.
  done = true;
  await events.push(buildSnapshot());
  await expect(viewport).toContainText("审稿完成");
  // Two corrections have each been rounded to a whole scroll pixel by now.
  await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(2);
});

for (const focused of [false, true]) test(`审稿增高后立即更新正文，${focused ? "正在操作的子 Agent " : "阅读位置"}不跳动`, async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 review-growth");
  const url = `${origin}/api/tasks/${taskId}`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const a1 = { ...base, sessionId: "one", conversationKey: "one", canResume: true };
  const review = { ...base, assignmentId: randomUUID(), turn: 2, sessionId: "rev", conversationKey: "rev",
    result: { ...base.result, resultId: randomUUID(), text: "审稿结论\n\n".repeat(60) },
    review: { sourceAssignmentId: a1.assignmentId, sourceResultId: a1.result.resultId } };
  const a2 = { ...base, assignmentId: randomUUID(), turn: 3, sessionId: "one", conversationKey: "one", canResume: true,
    result: { ...base.result, resultId: randomUUID(), text: "第二轮正文\n\n".repeat(60) },
    processFeedback: { hasProcess: false, subagents: [{ childKey: "child", title: "子任务", state: "idle", generation: 1, text: "子任务输出" }] } };
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments: [a1, review, a2] } }));
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${a2.assignmentId}`);
  const viewport = page.getByRole("region", { name: "任务内容" });
  await expect(viewport.locator("article[data-inline-review]")).toContainText("审稿结论");
  await viewport.getByText(/^子 Agent · /).click();
  const branch = viewport.locator(".subagent-branch");
  await expect(branch).toBeVisible();
  await viewport.dispatchEvent("wheel");
  // Two frames let the size observer record the current review height.
  const moved = await viewport.evaluate(async (element, focus) => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const target = element.querySelector<HTMLElement>(".subagent-branch")!;
    const inline = element.querySelector<HTMLElement>("article[data-inline-review]")!;
    const offset = () => target.getBoundingClientRect().top - element.getBoundingClientRect().top;
    element.scrollTop += offset() - 100;
    if (focus) target.focus({ preventScroll: true });
    else (document.activeElement as HTMLElement | null)?.blur();
    await frame();
    await frame();
    const before = offset();
    const above = inline.getBoundingClientRect().bottom <= element.getBoundingClientRect().top;
    inline.style.paddingBottom = "200px"; // Small enough to keep the target in view.
    element.dispatchEvent(new Event("windrose:before-markdown"));
    target.append(document.createElement("span"));
    await frame();
    await frame();
    return { above, focused: document.activeElement === target, distance: Math.abs(offset() - before) };
  }, focused);
  expect(moved).toMatchObject({ above: true, focused });
  expect(moved.distance).toBeLessThan(2);
});

test("点协作图中的会话或审稿节点同步发送目标，点来源链接不改", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { taskId, a1, b1, review } = await sessionsTask(page, request, origin);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${a1.assignmentId}`);
  await page.locator(`#collaboration-node-${b1.assignmentId}`).click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await page.locator(`#collaboration-node-${review.assignmentId}`).click();
  await expect(target(page, "会话 1")).toHaveCount(1);
  await expect(tab(page, "会话 1")).toHaveAttribute("aria-selected", "true");
  await tab(page, "会话 2").click();
  await expect(target(page, "会话 2")).toHaveCount(1);
  await page.locator(`#collaboration-source-${review.assignmentId}-review`).click();
  await expect(tab(page, "会话 1")).toHaveAttribute("aria-selected", "true");
  await expect(target(page, "会话 2")).toHaveCount(1);
});
