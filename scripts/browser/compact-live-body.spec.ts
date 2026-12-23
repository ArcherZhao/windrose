import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

for (const takeOver of [false, true]) {
  test(takeOver ? "等待活跃派发正文时编辑接管定位" : "活跃派发结果深链定位补读后的正式结果", async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "活跃派发结果深链");
    const taskPath = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + taskPath)).json();
    const { assignmentId, result } = detail.assignments[0];
    const read = Promise.withResolvers<void>();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route(url => url.pathname === taskPath, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        await read.promise;
        return route.fulfill({ json: { version: detail.version, bodies: [{
          assignmentId, instruction: "长指令 ".repeat(1000), result,
        }] } });
      }
      return route.fulfill({ json: { ...detail, view: "compact", assignments: [{
        ...detail.assignments[0], state: "running", bodiesLoaded: false,
        instruction: undefined, result: { resultId: result.resultId },
      }] } });
    });
    const card = page.locator(`#assignment-${assignmentId}`);
    const draft = page.getByRole("textbox", { name: "指令" });
    try {
      await page.goto(`${origin}/?task=${taskId}#result-${result.resultId}`);
      await expect(card.getByRole("button", { name: /正在读取正文/ })).toBeVisible();
      if (takeOver) await draft.fill("保留编辑焦点");
    } finally {
      read.resolve();
    }
    const formal = card.locator(`#result-${result.resultId}.dispatch-messages`);
    const text = formal.locator("[data-rendered-result]");
    await expect(text).toContainText(result.text);
    if (takeOver) {
      await expect(draft).toBeFocused();
      await expect(draft).toHaveText("保留编辑焦点");
      await expect(text).not.toBeInViewport();
    } else {
      await expect(text).toBeInViewport();
      await expect(formal).toBeFocused();
    }
  });
}

for (const scenario of ["retry", "approval", "editing"] as const) {
  test({
    retry: "父回复已交付、子审批待处理时，紧凑缺失正文可重试",
    approval: "超预算正文补读后审批深链仍在视口且保留焦点",
    editing: "超预算正文补读时审批深链尊重用户编辑",
  }[scenario], async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "子 Agent 待审批");
    const taskPath = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + taskPath)).json();
    const [assignment] = detail.assignments;
    const { assignmentId, result } = assignment;
    const approvalId = randomUUID();
    let bodyReads = 0;
    const release = Promise.withResolvers<void>();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true, taskEvents: false } });
    });
    const status = await (await request.get(origin + taskPath + "/status")).json();
    await page.route(url => url.pathname === taskPath + "/status", route => {
      const serverTime = new Date().toISOString();
      return route.fulfill({ json: { ...status, version: detail.version,
        liveAssignments: [{
          assignmentId, revision: 1, stage: "running", parentDelivered: true, startedAt: serverTime, serverTime,
          parts: [], truncated: false,
          subagents: [{ childKey: "child", title: "核对子任务", generation: 1, state: "requires_action" }],
          approvals: [{ requestId: approvalId, childKey: "child", command: "printf ready", cwd: "/demo",
            expiresAt: new Date(Date.now() + 120_000).toISOString() }],
        }],
      } });
    });
    await page.route(url => url.pathname === taskPath, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        bodyReads++;
        if (scenario === "retry" && bodyReads === 1) return route.fulfill({ status: 503, json: { error: "正文暂时不可用" } });
        if (scenario !== "retry") await release.promise;
        const instruction = scenario === "retry" ? assignment.instruction : "长指令 ".repeat(6000);
        const reply = scenario === "retry" ? result : { ...result, text: result.text + "\n\n" + "长结果 ".repeat(30000) };
        return route.fulfill({ json: { version: detail.version, bodies: [{ assignmentId, instruction, result: reply }] } });
      }
      return route.fulfill({ json: { ...detail, view: "compact", assignments: [
        { ...assignment, state: "running", bodiesLoaded: false, instruction: undefined, result: { resultId: result.resultId } },
      ] } });
    });
    const card = page.locator(`#assignment-${assignmentId}`);
    const approval = card.locator(`#approval-${assignmentId}-${approvalId}`);
    const approve = approval.getByRole("button", { name: "仅本次允许" });
    const draft = page.getByRole("textbox", { name: "指令" });
    try {
      const link = scenario === "retry" ? `#assignment-${assignmentId}` : `&approval=${approvalId}&assignment=${assignmentId}`;
      await page.goto(`${origin}/?task=${taskId}${link}`);
      await expect(approve).toBeEnabled();
      if (scenario === "retry") {
        await expect(card).toContainText("正文暂时不可用");
        await card.getByRole("button", { name: /重试读取正文/ }).click();
      } else {
        await expect(approve).toBeInViewport();
        await expect(approval).toBeFocused();
        if (scenario === "editing") await draft.fill("保留编辑焦点");
      }
    } finally {
      release.resolve();
    }
    await expect(card.locator("[data-rendered-result]").first()).toContainText(result.text);
    await expect(approve).toBeEnabled();
    if (scenario === "approval") {
      await expect(approve).toBeInViewport();
      await expect(approval).toBeFocused();
    } else if (scenario === "editing") {
      await expect(draft).toBeFocused();
      await expect(draft).toHaveText("保留编辑焦点");
    }
    expect(bodyReads).toBe(scenario === "retry" ? 2 : 1);
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}

test("仅正文补读取得子项终态时，结算取消与通知待核对", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "子 Agent 终态补读");
  const taskPath = `/api/tasks/${taskId}`;
  const detail = await (await request.get(origin + taskPath)).json();
  const [assignment] = detail.assignments;
  const { assignmentId, result } = assignment;
  const canceled = { childKey: randomUUID(), title: "待停止子项", generation: 3, state: "running", cancelSupported: true };
  const notified = { childKey: randomUUID(), title: "待通知子项", generation: 4, state: "idle", stopReason: "cancelled", canNotifyParent: true };
  let finished = false;
  let fingerprint: string;
  const archiveRead = Promise.withResolvers<void>();
  const publishArchive = Promise.withResolvers<void>();
  const version = () => finished ? "f".repeat(64) : detail.version;
  const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
  const status = await (await request.get(origin + taskPath + "/status")).json();

  await page.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, taskEvents: false } }));
  await page.route(url => url.pathname === taskPath + "/status", route => {
    const serverTime = new Date().toISOString();
    return route.fulfill({ json: { ...status, version: version(),
      liveAssignments: finished ? [] : [{
        assignmentId, revision: 1, stage: "running", startedAt: serverTime, serverTime,
        parts: [], truncated: false, subagents: [canceled, notified],
      }],
    } });
  });
  await page.route(url => url.pathname === taskPath, async route => {
    if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
      expect(finished).toBe(true);
      archiveRead.resolve();
      await publishArchive.promise;
      return route.fulfill({ json: { version: version(), bodies: [{ assignmentId, instruction: assignment.instruction, result,
        processFeedback: { subagents: [
          { ...canceled, state: "idle", stopReason: "cancelled", cancelSupported: false },
          { ...notified, canNotifyParent: false, parentNotification: "injected", parentNotificationFingerprint: fingerprint },
        ] },
      }] } });
    }
    const record = finished
      ? { ...assignment, state: "succeeded", bodiesLoaded: false, result: { resultId: result.resultId }, instruction: undefined }
      : { ...assignment, state: "running", bodiesLoaded: true, result: undefined };
    return route.fulfill({ json: { ...detail, version: version(), view: "compact", assignments: [record] } });
  });
  await page.route(`**/api/assignments/${assignmentId}/subagents/${canceled.childKey}/cancel`, route =>
    route.abort("connectionreset"));
  await page.route(`**/api/assignments/${assignmentId}/subagents/${notified.childKey}/notify-parent`, route => {
    fingerprint = createHash("sha256").update("windrose-parent-notification-v1:" + route.request().headers()["idempotency-key"]).digest("hex");
    return route.abort("connectionreset");
  });

  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const reminder = page.getByLabel("待审批提醒");
  await card.getByText("子 Agent · 1/2 活跃", { exact: true }).click();
  await card.getByRole("button", { name: "停止此子 Agent 的当前工作" }).click();
  await expect(reminder).toContainText("1 项待核对");
  await card.getByRole("button", { name: "通知父会话", exact: true }).click();
  await expect(reminder).toContainText("2 项待核对");
  finished = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await archiveRead.promise;
  await expect(reminder).toContainText("2 项待核对");
  publishArchive.resolve();
  await expect(card.locator("[data-rendered-result]").first()).toContainText(result.text);
  await expect(reminder).toHaveCount(0);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});
