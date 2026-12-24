import { createHash, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { addRound, createDeliveredTask } from "./helpers.ts";

test.use({ workstationMode: "handoff" });

test("跨会话保留表单编辑和未知审批决定，仅原请求按原键重试", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const taskId = await createDeliveredTask(origin, request, "需要处理的会话");
  const otherId = await addRound(origin, request, taskId, { toolId: "alternate", instruction: "独立会话" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignmentId = detail.assignments[0].assignmentId;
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

  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true, taskEvents: false } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], conversationKey: "A", state: "running", result: undefined }, { ...detail.assignments[1], conversationKey: "B" }] } }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), version: detail.version,
      resumeRevision: detail.resumeRevision, liveAssignments: [{
        assignmentId, stage: "running", startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
        revision: 1, truncated: false, canSteer: true, parts: [],
        approvals: [
          { requestId: firstApprovalId, expiresAt, cwd: "/demo", command: "printf first", childKey: "child-a" },
          ...(attempts.length < 2 ? [{ requestId: approvalId, expiresAt, cwd: "/demo", command: "printf review", childKey: "child-a" }] : []),
        ],
        subagents: [{ childKey: "child-a", title: "验证 Agent", state: "requires_action", generation: 3 }],
        elicitations: answers.length < 2 ? [{ requestId: questionId, message: "请填写验证说明", expiresAt, childKey: "child-a",
          fields: [{ type: "string", name: "note", title: "验证说明", required: true }] }] : [],
      }] } });
  });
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
  await page.route(`**/api/assignments/${assignmentId}/steer`, async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    steers++;
    await steerResponse.promise;
    return route.fulfill({ status: 503, json: { error: "中途纠偏结果未知", errorCode: "STEER_OUTCOME_UNKNOWN" } });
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
  const steerInput = card.getByLabel("中途纠偏内容");
  await steerInput.fill("请缩小验证范围");
  await card.getByRole("button", { name: "发送纠偏" }).click();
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
  await expect(steerInput).toHaveValue("请缩小验证范围");
  await expect(card.getByRole("button", { name: "发送纠偏" })).toBeDisabled();
  await expect(card).toContainText("纠偏结果未知");
  expect(steers).toBe(1);
  await card.getByRole("button", { name: "重试原回复" }).click();
  await expect.poll(() => answers.length).toBe(2);
  expect(answers[0]).toEqual(answers[1]);
  expect(answers[0].body).toEqual({ action: "accept", content: { note: "继续验证边界" } });
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("纠偏仅在明确拒绝后允许重新发送，损坏成功回执保留原文待核对", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "需要中途纠偏的会话");
  const otherId = await addRound(origin, request, taskId, { toolId: "alternate", instruction: "独立会话" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignmentId = detail.assignments[0].assignmentId;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const attempts: { key: string; body: unknown }[] = [];
  const rejected = "工具未能应用该条中途纠偏";
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), taskEvents: false } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], conversationKey: "A", state: "running", result: undefined }, { ...detail.assignments[1], conversationKey: "B" }] } }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), version: detail.version,
      resumeRevision: detail.resumeRevision, liveAssignments: [{
        assignmentId, stage: "running", startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
        revision: 1, canSteer: true, parts: [],
      }] } });
  });
  await page.route(`**/api/assignments/${assignmentId}/steer`, route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBe(workstationUuid);
    attempts.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (attempts.length === 1) return route.fulfill({ status: 409, json: { error: rejected, errorCode: "STEER_FAILED" } });
    const status = [200, 202, 409][attempts.length - 2];
    return route.fulfill({ status, contentType: "application/json", body: '{"outcome":' });
  });
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  const reminder = page.getByLabel("待审批提醒");
  const field = card.getByLabel("中途纠偏内容");
  const send = card.getByRole("button", { name: "发送纠偏" });
  await field.fill("先明确失败");
  await send.click();
  await expect(card).toContainText(rejected);
  await expect(field).toHaveValue("先明确失败");
  await expect(send).toBeEnabled();
  await expect(reminder).toHaveCount(0);

  for (const [index, status] of [200, 202, 409].entries()) {
    const instruction = `核对 HTTP ${status} 的未完整回执`;
    await field.fill(instruction);
    await send.click();
    await expect(reminder).toContainText("1 项待核对");
    await expect(field).toHaveValue(instruction);
    await expect(send).toBeDisabled();
    await page.locator(`#collaboration-node-${otherId}`).click();
    await expect(card).toHaveCount(0);
    await expect(reminder).toContainText("1 项待核对");
    await page.locator(`#collaboration-node-${assignmentId}`).click();
    await expect(field).toHaveValue(instruction);
    await expect(send).toBeDisabled();
    await expect(card).toContainText("纠偏结果未知");
    expect(attempts).toHaveLength(index + 2);
    expect(attempts.at(-1)?.body).toEqual({ instruction });
    await card.getByRole("button", { name: "结束本次核对" }).click();
    await expect(reminder).toHaveCount(0);
    await expect(field).toBeEnabled();
    await expect(field).toHaveValue("");
  }
  expect(new Set(attempts.map(item => item.key)).size).toBe(4);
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
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), taskEvents: false } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], state: "running" }] } }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), version: detail.version,
      resumeRevision: detail.resumeRevision, liveAssignments: [{
        assignmentId, stage: "running", startedAt: new Date().toISOString(), serverTime: new Date().toISOString(),
        revision, truncated: false, parts: [], subagents: [child],
      }] } });
  });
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
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  child.parentNotificationFingerprint = notificationFingerprints[0];
  child.title = "验证 Agent · 旧标识";
  revision++;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  // A matching fingerprint with an unresolved outcome still cannot unlock.
  child.parentNotificationFingerprint = notificationFingerprints[1];
  child.parentNotification = "unknown";
  child.canNotifyParent = false;
  child.title = "验证 Agent · 未确认";
  revision++;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(card).toContainText(child.title);
  await expect(reminder).toContainText("1 项待核对");
  await expect(notify).toHaveCount(0);

  child.parentNotification = "unavailable";
  child.canNotifyParent = true;
  child.title = "验证 Agent · 已确认未注入";
  revision++;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
    const status = await (await request.get(origin + taskPath + "/status")).json();
    await page.route("**/api/bootstrap", route => route.fulfill({ json: { ...bootstrap, taskEvents: false, taskDetailCompact: compact } }));
    await page.route(url => url.pathname === taskPath + "/status", route => {
      const serverTime = new Date().toISOString();
      return route.fulfill({ json: { ...status, version: version(), liveAssignments: finished ? [] : [{
        assignmentId, revision: 1, stage: "running", startedAt: serverTime, serverTime, parts: [], subagents: [child],
      }] } });
    });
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
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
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
