import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, input } from "./helpers.ts";

for (const branch of ["提问", "子 Agent", "提问编辑", "用户接管"] as const) {
  test(`补读长正文时保留阅读焦点 · ${branch}`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "子 Agent 需要填表");
    const path = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + path)).json();
    const [assignment] = detail.assignments;
    const { assignmentId, result } = assignment;
    const requestId = randomUUID();
    const other = { ...assignment, assignmentId: randomUUID(), conversationKey: "other", sessionId: "other",
      result: { ...result, resultId: randomUUID() }, turn: 2, bodiesLoaded: true };
    const releaseBody = Promise.withResolvers<void>();
    const requestedBody = Promise.withResolvers<void>();
    let bodyReads = 0;
    await page.setViewportSize({ width: 1440, height: 900 });
    const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
    await page.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, toolApprovals: true, taskEvents: false } }));
    const status = await (await request.get(origin + path + "/status")).json();
    await page.route(url => url.pathname === path + "/status", route => {
      const serverTime = new Date().toISOString();
      return route.fulfill({ json: { ...status, version: detail.version,
        liveAssignments: [{
          assignmentId, revision: 1, stage: "running", parentDelivered: true, startedAt: serverTime, serverTime,
          parts: [], truncated: false,
          subagents: [{ childKey: "child", title: "核对子任务", generation: 1, state: "requires_action" }],
          elicitations: [{ requestId, childKey: "child", message: "请说明要求",
            fields: [{ type: "string", name: "note", title: "验证说明", required: true }],
            expiresAt: new Date(Date.now() + 120_000).toISOString() }],
        }],
      } });
    });
    await page.route(url => url.pathname === path, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        bodyReads++;
        requestedBody.resolve();
        await releaseBody.promise;
        const instruction = "长指令 ".repeat(4000);
        const reply = { ...result, text: result.text + "\n\n" + "长结果 ".repeat(35000) };
        return route.fulfill({ json: { version: detail.version, bodies: [{ assignmentId, instruction, result: reply }] } });
      }
      return route.fulfill({ json: { ...detail, view: "compact", assignments: [
        { ...assignment, state: "running", bodiesLoaded: false, instruction: undefined, result: { resultId: result.resultId } }, other,
      ] } });
    });
    const card = page.locator(`#assignment-${assignmentId}`);
    const target = card.locator(branch === "子 Agent" ? `#subagent-${assignmentId}-child` : `#elicitation-${assignmentId}-${requestId}`);
    const field = target.getByRole("textbox", { name: /验证说明/ });
    const draft = input(page);
    const focusTarget = branch === "提问编辑" ? field : target;
    const readOffset = () => focusTarget.evaluate(element =>
      element.getBoundingClientRect().top - element.closest(".workspace-scroll")!.getBoundingClientRect().top);
    let offset: number;
    try {
      await page.goto(`${origin}/?task=${taskId}#assignment-${other.assignmentId}`);
      if (branch === "子 Agent") await page.locator(`#collaboration-child-${assignmentId}-child`).click();
      else await page.getByText("处理提问", { exact: true }).click();
      await requestedBody.promise;
      await expect(target).toBeInViewport();
      await expect(target).toBeFocused();
      if (branch === "用户接管") {
        await draft.fill("继续编辑当前草稿");
        await expect(draft).toBeFocused();
      } else if (branch === "提问编辑") {
        await field.fill("保留已填写的内容");
        await expect(field).toBeFocused();
      }
      if (branch !== "用户接管") offset = await readOffset();
    } finally {
      releaseBody.resolve();
    }
    await expect(card.locator("[data-rendered-result]").first()).toContainText(result.text);
    if (branch === "用户接管") {
      await expect(draft).toBeFocused();
      await expect(draft).toHaveText("继续编辑当前草稿");
    } else if (branch === "提问编辑") {
      await expect(field).toBeInViewport();
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("保留已填写的内容");
    } else {
      await expect(target).toBeInViewport();
      await expect(target).toBeFocused();
    }
    if (branch !== "用户接管") {
      await expect(card.locator("[data-rendered-result] .message-markdown-fallback")).toHaveCount(0);
      await expect.poll(async () => Math.abs(await readOffset() - offset)).toBeLessThanOrEqual(2);
    }
    expect(bodyReads).toBe(1);
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const reopen of [true, false]) test(reopen
  ? "协作图重新挂载后历史返回恢复深层后续和来源焦点"
  : "协作图来源入口卸载后历史返回回退至派发焦点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "跨层协作图");
  const path = `/api/tasks/${taskId}`;
  const detail = await (await request.get(origin + path)).json();
  const [first] = detail.assignments;
  const branch = (name: string, turn: number, source?: typeof first) => ({
    ...first, assignmentId: randomUUID(), turn, instruction: name, conversationKey: name, sessionId: name,
    sourceResultId: source?.result.resultId ?? null, sourceRange: null,
    result: { ...first.result, resultId: randomUUID() },
  });
  const child = branch("接手一层", 2, first);
  const deeper = branch("接手二层", 3, child);
  const assignments = [first, child, deeper, ...Array.from({ length: 20 }, (_, index) => branch(`独立轮次 ${index}`, index + 4))];
  await page.route(url => url.pathname === path, route => route.fulfill({ json: { ...detail, assignments } }));
  await page.setViewportSize({ width: 1440, height: 700 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${first.assignmentId}`);
  const graph = page.getByRole("complementary", { name: "协作图" });
  const further = graph.locator(`#collaboration-further-${child.assignmentId}`);
  await further.locator("summary").click();
  const next = further.locator(`#collaboration-next-${deeper.assignmentId}`);
  await next.scrollIntoViewIfNeeded();
  await graph.evaluate(element => { element.scrollTop += 50; });
  const saved = await graph.evaluate(element => element.scrollTop);
  expect(saved).toBeGreaterThan(0);
  await next.click();
  await expect(page.locator(`#assignment-${deeper.assignmentId}`)).toBeVisible();
  await page.locator("#task-graph-toggle").click();
  await expect(graph).not.toBeVisible();
  if (reopen) {
    await page.locator("#task-graph-toggle").click();
    await expect(graph).toBeVisible();
  }
  await page.goBack();
  const original = page.locator(`#assignment-${first.assignmentId}`);
  await expect(original).toBeVisible();
  if (reopen) {
    await expect(further).toHaveJSProperty("open", true);
    await expect(next).toBeFocused();
    await expect(next).toBeInViewport();
    await expect.poll(() => graph.evaluate(element => element.scrollTop)).toBeCloseTo(saved, 0);
  } else {
    await expect(graph).not.toBeVisible();
    await expect(original).toBeFocused();
  }
});
