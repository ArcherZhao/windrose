import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { addRound, createDeliveredTask, input, mockTaskEvents } from "./helpers.ts";
import { appendQueuedMessage, queuedMessageFor, queuedMessages } from "./queued-append-helpers.ts";

test.use({ workstationMode: "handoff" });

test("跨会话保留表单编辑和未知审批决定，仅原请求按原键重试", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const taskId = await createDeliveredTask(origin, request, "需要处理的会话");
  const otherId = await addRound(origin, request, taskId, { toolId: "alternate", instruction: "独立会话" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignmentId = detail.assignments[0].assignmentId;
  const queued = queuedMessageFor({ ...detail.assignments[0], conversationKey: "A" }, "请缩小验证范围", 3);
  const firstApprovalId = randomUUID();
  const approvalId = randomUUID();
  const questionId = randomUUID();
  const expiresAt = new Date(Date.now() + 120_000).toISOString();
  const attempts: { key: string; body: unknown }[] = [];
  const approvalResponse = Promise.withResolvers<void>();
  const answerResponse = Promise.withResolvers<void>();
  const steerResponse = Promise.withResolvers<void>();
  const answers: { key: string; body: unknown }[] = [];
  let steers = 0;
  let consumed = false;

  const startedAt = new Date().toISOString();
  let revision = 1;
  const liveSnapshot = () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      revision, truncated: false, canSteer: true, parts: [],
      approvals: [
        { requestId: firstApprovalId, expiresAt, cwd: "/demo", command: "printf first", childKey: "child-a" },
        ...(attempts.length < 2 ? [{ requestId: approvalId, expiresAt, cwd: "/demo", command: "printf review", childKey: "child-a" }] : []),
      ],
      subagents: [{ childKey: "child-a", title: "验证 Agent", state: "requires_action", generation: 3 }],
      elicitations: answers.length < 2 ? [{ requestId: questionId, message: "请填写验证说明", expiresAt, childKey: "child-a",
        fields: [{ type: "string", name: "note", title: "验证说明", required: true }] }] : [],
    }],
  });
  const events = await mockTaskEvents(page, taskId, () => liveSnapshot());
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], conversationKey: "A", state: "running", result: undefined }, { ...detail.assignments[1], conversationKey: "B" }, ...(consumed ? [] : [queued])] } }));
  await page.route(`**/api/assignments/${assignmentId}/approvals/${approvalId}`, async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    attempts.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (attempts.length === 1) {
      await approvalResponse.promise;
      return route.abort();
    }
    return route.fulfill({ status: 202, json: { taskId, assignmentId, requestId: approvalId } });
  });
  await page.route(`**/api/assignments/${assignmentId}/elicitations/${questionId}`, async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    answers.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (answers.length === 1) {
      await answerResponse.promise;
      return route.abort();
    }
    return route.fulfill({ status: 202, json: { taskId, assignmentId, requestId: questionId } });
  });
  await page.route(`**/api/assignments/${queued.assignmentId}/append`, async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    expect(route.request().postDataJSON()).toEqual({ runningAssignmentId: assignmentId });
    steers++;
    await steerResponse.promise;
    consumed = true;
    return route.fulfill({ json: { outcome: "unknown", taskId, assignmentId, queuedAssignmentId: queued.assignmentId } });
  });
  await page.route("**/api/commands/*", route => route.abort());
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const field = card.getByRole("textbox", { name: "验证说明 *" });
  const other = page.locator(`#collaboration-node-${otherId}`);
  const original = page.locator(`#collaboration-node-${assignmentId}`);
  await expect(field).toBeVisible();
  await field.fill("继续验证边界");
  const firstApproval = card.locator(`#approval-${assignmentId}-${firstApprovalId}`);
  const secondApproval = card.locator(`#approval-${assignmentId}-${approvalId}`);
  await secondApproval.getByRole("button", { name: "仅本次允许" }).click();
  await expect.poll(() => attempts.length).toBe(1);
  try {
    await other.click();
    await expect(card).toHaveCount(0);
    await expect(page.getByLabel("待审批提醒")).toContainText("待回答");
  } finally {
    approvalResponse.resolve();
  }
  const reminder = page.getByLabel("待审批提醒");
  await expect(reminder).toContainText("1 项待核对");
  await expect(reminder).toContainText("1 项待审批");
  await reminder.getByText("查看待办", { exact: true }).click();
  await reminder.locator(`#task-feedback-${assignmentId}-approval-${approvalId}-3`).click();
  await expect(secondApproval.getByRole("button", { name: "重试原审批决定" })).toBeEnabled();
  await expect(field).toHaveValue("继续验证边界");
  await expect(secondApproval.getByRole("button", { name: "仅本次允许" })).toHaveCount(0);
  await expect(firstApproval.getByRole("button", { name: "仅本次允许" })).toBeEnabled();
  expect(attempts).toHaveLength(1);
  await card.getByRole("button", { name: "重试原审批决定" }).click();
  await expect.poll(() => attempts.length).toBe(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[0].body).toEqual({ decision: "allow" });
  revision++;
  await events.push(liveSnapshot());
  await appendQueuedMessage(page, queued.assignmentId).click();
  await card.getByRole("button", { name: "提交回复" }).click();
  try {
    await expect.poll(() => [answers.length, steers]).toEqual([1, 1]);
    await other.click();
    await expect(card).toHaveCount(0);
  } finally {
    answerResponse.resolve();
    steerResponse.resolve();
  }
  await original.click();
  await expect(card.getByRole("button", { name: "重试原回复" })).toBeEnabled();
  await expect(reminder).toContainText("2 项待核对");
  await expect(reminder).toContainText("1 项待审批");
  await expect(firstApproval.getByRole("button", { name: "仅本次允许" })).toBeEnabled();
  await expect(card.getByLabel("补充结果")).toContainText("请缩小验证范围");
  await expect(appendQueuedMessage(page, queued.assignmentId)).toHaveCount(0);
  await expect(card).toContainText("补充结果未知");
  expect(steers).toBe(1);
  await card.getByRole("button", { name: "重试原回复" }).click();
  await expect.poll(() => answers.length).toBe(2);
  expect(answers[0]).toEqual(answers[1]);
  expect(answers[0].body).toEqual({ action: "accept", content: { note: "继续验证边界" } });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("补充明确拒绝后可以再提交，刷新仅用原键查询回执", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "需要中途纠偏的会话");
  const otherId = await addRound(origin, request, taskId, { toolId: "alternate", instruction: "独立会话" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignmentId = detail.assignments[0].assignmentId;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const queued = queuedMessageFor({ ...detail.assignments[0], conversationKey: "A" }, "核对原回执", 3);
  const attempts: { key: string; body: unknown }[] = [];
  const rejected = "未能立即追加，消息已恢复排队。";
  const receiptKeys: string[] = [];
  let confirmed = false;
  let consumed = false;
  const startedAt = new Date().toISOString();
  await mockTaskEvents(page, taskId, () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      revision: 1, truncated: false, canSteer: true, parts: [],
    }],
  }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], conversationKey: "A", state: "running", result: undefined }, { ...detail.assignments[1], conversationKey: "B" }, ...(consumed ? [] : [queued])] } }));
  await page.route(`**/api/assignments/${queued.assignmentId}/append`, route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    attempts.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (attempts.length === 1) return route.fulfill({ json: { taskId, assignmentId, queuedAssignmentId: queued.assignmentId, outcome: "rejected" } });
    consumed = true;
    return route.fulfill({ status: 202, contentType: "application/json", body: '{"outcome":' });
  });
  await page.route("**/api/commands/*", route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    receiptKeys.push(new URL(route.request().url()).pathname.split("/").at(-1)!);
    return route.fulfill({ json: { taskId, assignmentId, queuedAssignmentId: queued.assignmentId, outcome: confirmed ? "accepted" : "pending" } });
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const reminder = page.getByLabel("待审批提醒");
  const field = input(page);
  const send = appendQueuedMessage(page, queued.assignmentId);
  await send.click();
  await expect(card.getByLabel("补充结果")).toContainText(rejected);
  await expect(queuedMessages(page)).toContainText(queued.instruction);
  await expect(field).toHaveText("");
  await expect(send).toBeEnabled();
  await expect(reminder).toHaveCount(0);

  await send.click();
  await expect(card).toContainText("正在确认补充结果");
  await expect(card.getByLabel("补充结果")).toContainText("核对原回执");
  await expect(field).toHaveText("");
  await expect.poll(() => receiptKeys.length).toBeGreaterThan(0);
  await expect(send).toBeDisabled();
  const key = attempts[1].key;
  const storage = () => page.evaluate(() => Object.entries(sessionStorage).filter(([slot]) => slot.startsWith("windrose.append.")));
  await expect.poll(async () => (await storage()).map(([, saved]) => saved)).toEqual([key]);

  const queryCount = receiptKeys.length;
  await page.reload();
  await expect(card).toContainText("正在确认补充结果");
  await expect(field).toHaveText("");
  await expect.poll(() => receiptKeys.length).toBeGreaterThan(queryCount);
  confirmed = true;
  await expect(card).toContainText("已加入会话，可能在下一轮处理。");
  await expect.poll(storage).toEqual([]);
  expect(new Set(receiptKeys)).toEqual(new Set([key]));
  expect(attempts).toHaveLength(2);
  expect(attempts[1].body).toEqual({ runningAssignmentId: assignmentId });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("同代子 Agent 取消结果未知以权威结束结算，父通知已送达后清理待核对", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "子 Agent 工作处理");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignmentId = detail.assignments[0].assignmentId;
  const childKey = randomUUID();
  const child = { childKey, generation: 3, title: "验证 Agent", state: "running", cancelSupported: true,
    stopReason: undefined as string | undefined, canNotifyParent: false, parentNotification: undefined as string | undefined,
    parentNotificationFingerprint: undefined as string | undefined };
  let revision = 1;
  let cancellations = 0;
  const notificationFingerprints: string[] = [];
  const startedAt = new Date().toISOString();
  const snapshot = () => ({
    version: detail.version,
    resumeRevision: detail.resumeRevision,
    active: true,
    liveAssignments: [{
      assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      revision, truncated: false, parts: [], subagents: [{ ...child }],
    }],
  });
  const events = await mockTaskEvents(page, taskId, () => snapshot());
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], state: "running" }] } }));
  await page.route(`**/api/assignments/${assignmentId}/subagents/${childKey}/cancel`, route => {
    cancellations++;
    expect(route.request().postDataJSON()).toEqual({ generation: 3 });
    if (cancellations === 1) return route.fulfill({ status: 409, json: { error: "停止请求未受理" } });
    return route.abort("connectionreset");
  });
  await page.route(`**/api/assignments/${assignmentId}/subagents/${childKey}/notify-parent`, route => {
    const key = route.request().headers()["idempotency-key"];
    notificationFingerprints.push(createHash("sha256").update("windrose-parent-notification-v1:" + key).digest("hex"));
    expect(route.request().postDataJSON()).toEqual({ generation: 3 });
    return route.abort("connectionreset");
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const reminder = page.getByLabel("待审批提醒");
  const stop = card.getByRole("button", { name: "停止此子 Agent 的当前工作" });
  await card.getByText("子 Agent · 1/1 活跃", { exact: true }).click();
  await stop.click();
  await expect(card).toContainText("停止请求未受理");
  await expect(stop).toBeEnabled();
  await expect(reminder).toHaveCount(0);
  await stop.click();
  await expect(reminder).toContainText("1 项待核对");
  await expect(stop).toBeDisabled();
  expect(cancellations).toBe(2);

  child.state = "idle";
  child.stopReason = "cancelled";
  child.cancelSupported = false;
  child.canNotifyParent = true;
  revision++;
  await events.push(snapshot());
  await expect(reminder).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  const notify = card.getByRole("button", { name: "通知父会话", exact: true });
  await expect(notify).toBeEnabled();
  await notify.click();
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  // Older server: the first attempt advances from no outcome to a fresh,
  // definitive failure. Manual retry is available again.
  child.parentNotification = "failed";
  child.title = "验证 Agent · 首次失败";
  revision++;
  await events.push(snapshot());
  await expect(card).toContainText(child.title);
  await expect(reminder).toHaveCount(0);
  await expect(card).toContainText("通知父会话失败");
  await expect(notify).toBeEnabled();
  expect(notificationFingerprints).toHaveLength(1);
  await notify.click();
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);
  expect(notificationFingerprints).toHaveLength(2);

  // An old failure without a fingerprint, even with a newer unrelated
  // projection revision, cannot settle the second attempt.
  child.title = "验证 Agent · 旧结果";
  revision++;
  await events.push(snapshot());
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  child.parentNotificationFingerprint = notificationFingerprints[0];
  child.title = "验证 Agent · 旧标识";
  revision++;
  await events.push(snapshot());
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  // A matching fingerprint with an unresolved outcome still cannot unlock.
  child.parentNotificationFingerprint = notificationFingerprints[1];
  child.parentNotification = "unknown";
  child.canNotifyParent = false;
  child.title = "验证 Agent · 未确认";
  revision++;
  await events.push(snapshot());
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  child.parentNotification = "unavailable";
  child.canNotifyParent = true;
  child.title = "验证 Agent · 已确认未注入";
  revision++;
  await events.push(snapshot());
  await expect(card).toContainText(child.title);
  await expect(reminder).toHaveCount(0);
  await expect(notify).toBeEnabled();
  expect(notificationFingerprints).toHaveLength(2);
  await notify.click();
  await expect(reminder).toContainText("1 项待核对");
  expect(notificationFingerprints).toHaveLength(3);
  child.parentNotification = "injected";
  child.parentNotificationFingerprint = notificationFingerprints[2];
  child.canNotifyParent = false;
  revision++;
  await events.push(snapshot());
  await expect(reminder).toHaveCount(0);
  await expect(card).toContainText("通知已送达父会话");
  await expect(notify).toHaveCount(0);
  expect(notificationFingerprints).toHaveLength(3);
  expect(cancellations).toBe(2);
});

for (const compact of [false, true]) {
  test(`错过子 Agent 换代实时帧后，${compact ? "补读" : "全量详情"}退役旧代待核对`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "子 Agent 结束前换代");
    const taskPath = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + taskPath)).json();
    const [assignment] = detail.assignments;
    const { assignmentId, result } = assignment;
    const child = { childKey: randomUUID(), generation: 3, title: "旧代子任务", state: "running", cancelSupported: true };
    const archive = { subagents: [{ ...child, title: "新代子任务", generation: 4, state: "idle", cancelSupported: false }] };
    let finished = false;
    const version = () => finished ? "f".repeat(64) : detail.version;
    const readArchive = Promise.withResolvers<void>();
    const releaseArchive = Promise.withResolvers<void>();
    const bootstrap = await (await request.get(origin + "/api/bootstrap")).json();
    const startedAt = new Date().toISOString();
    const liveSnapshot = () => {
      const serverTime = new Date().toISOString();
      return {
        version: version(),
        resumeRevision: detail.resumeRevision,
        active: !finished,
        liveAssignments: finished ? [] : [{
          assignmentId, revision: 1, stage: "running", startedAt, serverTime, truncated: false, parts: [], subagents: [child],
        }],
      };
    };
    const events = await mockTaskEvents(page, taskId, () => liveSnapshot());
    await page.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, taskDetailCompact: compact } }));
    await page.route(url => url.pathname === taskPath, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        expect(finished).toBe(true);
        readArchive.resolve();
        await releaseArchive.promise;
        return route.fulfill({ json: { version: version(), bodies: [{
          assignmentId, instruction: assignment.instruction, result, processFeedback: archive,
        }] } });
      }
      const record = !finished ? { ...assignment, state: "running", bodiesLoaded: true, result: undefined }
        : compact ? { ...assignment, bodiesLoaded: false, result: { resultId: result.resultId }, instruction: undefined }
        : { ...assignment, processFeedback: archive };
      return route.fulfill({ json: { ...detail, version: version(), view: compact ? "compact" : undefined, assignments: [record] } });
    });
    await page.route(`**/api/assignments/${assignmentId}/subagents/${child.childKey}/cancel`, route => {
      expect(route.request().postDataJSON()).toEqual({ generation: 3 });
      return route.abort("connectionreset");
    });
    await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
    const card = page.locator(`#assignment-${assignmentId}`);
    const reminder = page.getByLabel("待审批提醒");
    await card.getByText("子 Agent · 1/1 活跃", { exact: true }).click();
    await card.getByRole("button", { name: "停止此子 Agent 的当前工作" }).click();
    await expect(reminder).toContainText("1 项待核对");
    try {
      finished = true;
      await events.push(liveSnapshot());
      if (compact) {
        await readArchive.promise;
        await expect(reminder).toContainText("1 项待核对");
      }
    } finally {
      releaseArchive.resolve();
    }
    await expect(card.locator("[data-rendered-result]").first()).toContainText(result.text);
    await expect(card).toContainText("新代子任务");
    await expect(reminder).toHaveCount(0);
    await page.goto("about:blank");
    await page.unrouteAll({ behavior: "wait" });
  });
}

for (const { delivered, delayed } of [
  { delivered: false, delayed: false }, { delivered: true, delayed: false }, { delivered: true, delayed: true },
]) test(`跨会话待核对定位到${delivered ? "已交付的后台执行" : "未确认停止的执行"}${delayed ? "并保留正文补读及排版焦点" : ""}`, async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "核对旧执行");
  const path = `/api/tasks/${taskId}`;
  const detail = await (await request.get(origin + path)).json();
  const [base] = detail.assignments;
  const instruction = "很长的用户指令。\n".repeat(240);
  const result = delivered ? { ...base.result, text: "# 已交付结果\n\n" + "已交付正文。\n\n".repeat(80) } : null;
  const other = { ...base, turn: 2, assignmentId: randomUUID(), sessionId: "other", conversationKey: "other",
    result: { ...base.result, resultId: randomUUID(), text: "独立会话" }, bodiesLoaded: true };
  const bodyRequested = Promise.withResolvers<void>();
  const releaseBody = Promise.withResolvers<void>();
  const releaseMarkdown = Promise.withResolvers<void>();
  if (delayed) await page.route(/\/dispatch-markdown-[^/]+\.js$/, async route => {
    await releaseMarkdown.promise;
    await route.continue();
  });
  await page.route(url => url.pathname === path, async route => {
    if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
      bodyRequested.resolve();
      await releaseBody.promise;
      return route.fulfill({ json: { version: detail.version, bodies: [{ assignmentId: base.assignmentId, instruction, result }] } });
    }
    const record = { ...base, instruction: delayed ? undefined : instruction, state: "needs_check",
      result: delayed ? { resultId: result.resultId } : result, bodiesLoaded: !delayed };
    return route.fulfill({ json: { ...detail, view: delayed ? "compact" : undefined, assignments: [record, other] } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  try {
    await page.goto(`${origin}/?task=${taskId}#assignment-${other.assignmentId}`);
    await page.getByRole("button", { name: "查看待核对" }).click();
    if (delayed) {
      await bodyRequested.promise;
      releaseBody.resolve();
    }
    const card = page.locator(`#assignment-${base.assignmentId}`);
    const description = delivered ? "本轮已交付，工具启动的后台进程仍在运行。" : "工作机尚未确认旧执行已停止。";
    const target = card.getByText(description, { exact: false });
    await expect(target).toBeInViewport();
    await expect(target).toBeFocused();
    await expect(card.getByRole("button", { name: "在本机确认已停止" })).toBeInViewport();
    if (delayed) {
      await expect(card.locator(".message-markdown-fallback")).toContainText("# 已交付结果");
      releaseMarkdown.resolve();
      await expect(card.getByRole("heading", { name: "已交付结果" })).toBeAttached();
      await expect(target).toBeFocused();
      await expect(target).toBeInViewport();
      await expect(card.getByRole("button", { name: "在本机确认已停止" })).toBeInViewport();
    }
  } finally {
    releaseBody.resolve();
    releaseMarkdown.resolve();
  }
});

test("只有纯文本排队消息可以立即追加，失败保持队列和输入草稿", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "第一轮");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [delivered] = detail.assignments;
  const session = { sessionId: "S", targetSessionId: "S", conversationKey: JSON.stringify([delivered.toolId, "S"]) };
  const first = { ...delivered, ...session, canResume: true };
  // The running turn continues the delivered session, so a next dispatch could be queued as well.
  const running = { ...first, assignmentId: randomUUID(), turn: 2, instruction: "第二轮", state: "running", canResume: false,
    result: null, finishedAt: null };
  const command = queuedMessageFor(running, "/compact", 3);
  const queued = queuedMessageFor(running, "只改接口层", 4);
  const startedAt = new Date().toISOString();
  await mockTaskEvents(page, taskId, () => ({
    version: detail.version, resumeRevision: detail.resumeRevision, active: true,
    liveAssignments: [{ assignmentId: running.assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      revision: 1, truncated: false, canSteer: true, parts: [] }],
  }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [first, running, command, queued] } }));
  const gate = Promise.withResolvers<void>();
  const steers: unknown[] = [];
  let dispatches = 0;
  page.on("request", sent => {
    if (sent.method() === "POST" && new URL(sent.url()).pathname.includes(`/api/tasks/${taskId}/assignments`) &&
      !sent.url().endsWith("/context/preview")) dispatches++;
  });
  await page.route(`**/api/assignments/${queued.assignmentId}/append`, async route => {
    steers.push(route.request().postDataJSON());
    await gate.promise;
    return route.fulfill({ json: { taskId, assignmentId: running.assignmentId, queuedAssignmentId: queued.assignmentId, outcome: "rejected" } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const queue = queuedMessages(page);
  await expect(queue).toContainText("/compact");
  await expect(queue).toContainText("只改接口层");
  await expect(appendQueuedMessage(page, command.assignmentId)).toHaveCount(0);
  const append = appendQueuedMessage(page, queued.assignmentId);
  await expect(append).toBeEnabled();
  await input(page).fill("未提交的新草稿");
  await append.click();
  const feedback = page.locator(`#assignment-${running.assignmentId}`).getByLabel("补充结果");
  await expect(feedback).toContainText("正在确认补充结果");
  gate.resolve();

  await expect(feedback.getByRole("alert")).toContainText("未能立即追加，消息已恢复排队。");
  await expect(queue).toContainText("只改接口层");
  await expect(input(page)).toHaveText("未提交的新草稿");
  await expect(append).toBeEnabled();
  expect(steers).toEqual([{ runningAssignmentId: running.assignmentId }]);
  expect(dispatches).toBe(0);
  await page.unrouteAll({ behavior: "ignoreErrors" });
});
