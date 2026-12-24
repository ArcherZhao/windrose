import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, projectId, toolId } from "./fixtures.ts";
import { chooseSessionMode, openPendingNotice, input, createDeliveredTask, addRound, send, pickFork } from "./helpers.ts";

test("只读跟看读取空历史、自动追加正文，关闭后释放读取器且保留普通草稿", async ({ page, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, capabilities: { ...data.capabilities, sessionRead: true } } });
  });
  await page.route(url => url.pathname === "/api/sessions", route => route.fulfill({ json: { sessions: [{ sessionId: "read-session", title: "终端任务", updatedAt: new Date().toISOString() }] } }));
  let reads = 0, closes = 0;
  await page.route("**/api/sessions/read/close", route => {
    expect(route.request().postDataJSON()).toEqual({ readerId: "reader" });
    closes++;
    return route.fulfill({ json: { closed: true } });
  });
  await page.route("**/api/sessions/read", route => {
    const body = route.request().postDataJSON();
    if (reads === 0) expect(body).toEqual({ projectId, toolId, sessionId: "read-session" });
    else expect(body).toEqual({ readerId: "reader", revision: 1 });
    reads++;
    return route.fulfill({ json: { readerId: "reader", revision: reads, hasCursor: reads !== 1, mode: reads === 1 ? "replace" : "append",
      events: reads === 1 ? [] : [{ id: "reply", role: "assistant", text: "终端已经写入答复" }], syncedAt: new Date().toISOString() } });
  });
  await page.goto(`${origin}/?new`);
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill("本机草稿");
  await chooseSessionMode(page, "existing");
  await page.getByLabel("只读跟看会话").selectOption("read-session");
  await page.getByRole("button", { name: "只读跟看", exact: true }).click();
  const panel = page.getByRole("dialog", { name: "只读跟看" });
  await expect(panel).toContainText("暂无新记录");
  await expect(panel).toContainText("终端已经写入答复", { timeout: 14000 });
  await panel.getByRole("button", { name: "关闭", exact: true }).click();
  await expect.poll(() => closes).toBe(1);
  await expect(input(page)).toHaveText("本机草稿");
});

test("精简跨机待核对记录刷新后仅提供查回执与结束核对", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const key = randomUUID();
  await page.addInitScript(({ key, workstationUuid }) => {
    localStorage.setItem(`windrose.pending.${key}`, JSON.stringify({ key, workstationUuid, path: "/api/tasks",
      label: "跨机交接", externalDigest: "digest-only" }));
  }, { key, workstationUuid });
  let writes = 0;
  page.on("request", req => { if (req.method() === "POST" && req.url().endsWith("/api/tasks")) writes++; });
  await page.goto(`${origin}/?new`);
  const pending = await openPendingNotice(page, "待核对提交");
  await expect(pending).toContainText("本机仅保留核对信息");
  await expect(pending.getByRole("button", { name: "复制原指令" })).toHaveCount(0);
  await expect(pending.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  await expect(pending.getByRole("button", { name: "核对回执" })).toBeVisible();
  expect(writes).toBe(0);
});

test("父轮已有正文仍显示子 Agent 审批与独立停止", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "先交付正文");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { assignmentId } = detail.assignments[0];
  const requestId = randomUUID();
  const live = {
    assignmentId, stage: "running", startedAt: new Date().toISOString(), revision: 1, partsRevision: 1,
    truncated: false, serverTime: new Date().toISOString(), parentDelivered: true, parts: [],
    subagentsRevision: 1, subagents: [{ childKey: "child-a", title: "后台核对", state: "requires_action", cancelSupported: true, generation: 3, text: "需要用户确认", truncated: true }],
    approvals: [{ requestId, childKey: "child-a", childTitle: "后台核对", command: "pwd", cwd: "/demo",
      requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }],
  };
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true } });
  });
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [{ ...detail.assignments[0], state: "running" }] } }));
  let deltas = 0;
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    const known = JSON.parse(new URL(route.request().url()).searchParams.get("liveSubagents") ?? "{}");
    const entry = known[assignmentId] === live.subagentsRevision ? { ...live, subagents: undefined } : live;
    if (!entry.subagents) deltas++;
    await route.fulfill({ response, json: { ...await response.json(), version: detail.version, resumeRevision: detail.resumeRevision, active: true, liveAssignments: [entry] } });
  });
  let cancellations = 0;
  await page.route(`**/api/assignments/${assignmentId}/subagents/child-a/cancel`, route => {
    expect(route.request().postDataJSON()).toEqual({ generation: 3 });
    expect(route.request().headers()["idempotency-key"]).toBeTruthy();
    cancellations++;
    return route.fulfill({ status: 202, json: { assignmentId } });
  });
  let approvals = 0;
  await page.route(`**/api/assignments/${assignmentId}/approvals/${requestId}`, route => {
    expect(route.request().postDataJSON()).toEqual({ decision: "allow" });
    approvals++;
    return route.fulfill({ status: 202, json: { assignmentId, requestId } });
  });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignmentId}`);
  await expect(card).toContainText(detail.assignments[0].result.text);
  await card.getByText("子 Agent · 1/1 活跃", { exact: true }).click();
  await expect(card).toContainText("需要用户确认");
  await expect(card).toContainText("部分正文或工具活动已省略");
  await expect.poll(() => deltas).toBeGreaterThan(0);
  await expect(card).toContainText("需要用户确认");
  await card.getByRole("button", { name: "仅本次允许" }).click();
  await card.getByRole("button", { name: "停止此子 Agent 的当前工作" }).click();
  await expect.poll(() => approvals).toBe(1);
  await expect.poll(() => cancellations).toBe(1);
  await expect(card.getByRole("button", { name: "停止后台工作", exact: true })).toBeVisible();
  await expect(card).toContainText(detail.assignments[0].result.text);
  // A status poll still in flight must not fetch from the workstation while it shuts down.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

for (const width of [1280, 390]) test(`后台等待显示数量、展开后续轮、确认后停止，排队和结果卡说明后台状态（${width}px）`, async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "后台跑测试");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [first] = detail.assignments;
  const queuedId = randomUUID();
  const live = {
    assignmentId: first.assignmentId, stage: "running", startedAt: new Date().toISOString(), revision: 1, partsRevision: 1,
    truncated: false, serverTime: new Date().toISOString(), parentDelivered: true, backgroundCount: 2, parts: [], subagentsRevision: 1,
    subagents: [{ childKey: "followup", sessionId: "root", parentId: "root", title: "父会话后续工作", state: "running", generation: 1, cancelSupported: false, text: "测试全部通过" }],
  };
  let settled = false;
  const queued = { ...first, assignmentId: queuedId, state: "queued", result: null, processFeedback: undefined,
    activeSessionOccupant: { taskId, assignmentId: first.assignmentId, state: "running", backgroundWaiting: true } };
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: settled
      ? [{ ...first, processFeedback: { parts: [], subagents: [{ ...live.subagents[0], state: "idle" }], background: { outcome: "timeout", limitMs: 300_000 } } }]
      : [{ ...first, state: "running" }, queued] } }));
  await page.route(url => url.pathname === `/api/tasks/${taskId}/status`, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), version: detail.version, resumeRevision: detail.resumeRevision,
      active: !settled, liveAssignments: settled ? [] : [live] } });
  });
  let stops = 0;
  await page.route(`**/api/assignments/${first.assignmentId}/stop`, route => {
    stops++;
    return route.fulfill({ status: 202, json: { taskId, assignmentId: first.assignmentId } });
  });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${first.assignmentId}`);
  await expect(page.locator(`#assignment-${queuedId}`)).toContainText("等待同一会话 · 上一条派发的后台工作运行中");
  await expect(page.locator(`#assignment-${queuedId}`).getByRole("link", { name: "查看并停止后台工作" }))
    .toHaveAttribute("href", `#assignment-${first.assignmentId}`);
  await page.locator(`#assignment-${queuedId}`).getByRole("link", { name: "查看并停止后台工作" }).click();
  await expect(card).toContainText("父答复已交付 · 2 项后台工作运行中");
  await expect(card.locator(".followup-work", { hasText: "父会话后续工作" }).locator(".message-markdown")).toContainText("测试全部通过");
  const stop = card.getByRole("button", { name: "停止后台工作", exact: true });
  page.once("dialog", dialog => dialog.dismiss());
  await stop.click();
  expect(stops).toBe(0);
  page.once("dialog", dialog => { expect(dialog.message()).toContain("已交付的答复会保留"); return dialog.accept(); });
  await stop.click();
  await expect.poll(() => stops).toBe(1);
  settled = true;
  await page.reload();
  await expect(card).toContainText("后台工作等待超过 5 分钟，已停止");
  await expect(card.locator(".followup-work", { hasText: "父会话后续工作" }).locator(".message-markdown")).toContainText("测试全部通过");
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("编辑历史问题后分叉带正确游标，原任务草稿独立保留", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "原始历史问题");
  await addRound(origin, request, taskId, { instruction: "另一会话原问题" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignment = detail.assignments[0];
  const points = [
    { cursorId: "before-user", boundary: "before", canFork: true, anchor: { type: "user_message", position: "before", messageId: "m" } },
    { cursorId: "after-answer", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "a" } },
  ];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: detail.assignments.map(item => ({ ...item, forkPoints: points })) } }));
  let submitted: unknown;
  await page.route(`**/api/tasks/${taskId}/assignments/fork`, route => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 409, json: { error: "测试已拦截请求" } });
  });
  await page.route("**/api/tool-options?**", route => route.fulfill({ json: {
    model: { currentValue: "m1", choices: [{ value: "m1", label: "M1" }, { value: "m2", label: "M2" }] },
    reasoning: null, extras: [],
  } }));
  async function selectModel(value: string) {
    await page.getByRole("button", { name: /^模型与推理/ }).click();
    await page.getByRole("combobox", { name: "模型", exact: true }).selectOption(value);
    await page.getByRole("button", { name: "关闭模型设置" }).click();
  }
  await page.goto(`${origin}/?task=${taskId}`);
  await input(page).fill("未提交的普通草稿");
  await page.locator(`#collaboration-node-${assignment.assignmentId}`).click();
  const card = page.locator(`#assignment-${assignment.assignmentId}`);
  await card.getByRole("button", { name: "历史分叉", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /位置 .*从此分叉/ })).toHaveCount(2);
  await page.getByRole("menuitem", { name: /编辑并分叉/ }).click();
  await expect(input(page)).toHaveText("原始历史问题");
  await expect(input(page)).toBeFocused();
  await page.locator("#dispatch .source-actions").getByRole("button", { name: "返回原草稿" }).click();
  await expect(input(page)).toHaveText("未提交的普通草稿");
  await card.getByRole("button", { name: "用此结果交接" }).click();
  await page.getByText("添加交接材料", { exact: true }).click();
  await page.getByLabel("材料文字或 diff").fill("未提交的手工材料");
  await pickFork(page, card, /答复之后.*从此分叉/);
  await page.locator("#dispatch .source-actions").getByRole("button", { name: "返回原草稿" }).click();
  await expect(input(page)).toHaveText("未提交的普通草稿");
  await expect(page.getByLabel("材料文字或 diff")).toHaveValue("未提交的手工材料");
  await pickFork(page, card, /答复之后.*从此分叉/);
  await expect(input(page)).toBeFocused();
  await input(page).fill("分叉新指令");
  await selectModel("m2");
  const other = page.locator(`#assignment-${detail.assignments[1].assignmentId}`);
  await page.locator(`#collaboration-node-${detail.assignments[1].assignmentId}`).click();
  await pickFork(page, other, /答复之后.*从此分叉/);
  await expect(input(page)).toBeEmpty();
  await input(page).fill("另一会话分叉草稿");
  await selectModel("m1");
  await page.goBack();
  await pickFork(page, card, /答复之后.*从此分叉/);
  await expect(input(page)).toHaveText("分叉新指令");
  await expect(page.locator('input[name="modelId"]')).toHaveValue("m2");
  await page.getByRole("button", { name: "确认分叉并发送" }).click();
  await expect.poll(() => submitted).toMatchObject({ toolId, instruction: "分叉新指令", modelId: "m2", forkFromAssignmentId: assignment.assignmentId, cursorId: "after-answer" });
});

test("补查历史分叉点时菜单保持打开，显示进度、补到的位置、无新位置与失败", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, capabilities: { ...data.capabilities, sessionRead: true } } });
  });
  const taskId = await createDeliveredTask(origin, request, "旧会话问题");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const assignment = detail.assignments[0];
  // Stands in for the server storing what the lookup found, so a later poll keeps the points.
  let stored: unknown[] = [];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: detail.assignments.map(item => ({ ...item, sessionId: "old-session", canResume: true, forkPoints: stored })) } }));
  let found = [{ cursorId: "after-answer", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "a" } }];
  const gate = Promise.withResolvers<void>();
  await page.route("**/api/sessions/read/close", route => route.fulfill({ json: { closed: true } }));
  let mode: "slow" | "ok" | "fail" = "slow";
  await page.route("**/api/sessions/read", async route => {
    if (mode === "fail") return route.fulfill({ status: 500, json: { error: "会话历史读取失败" } });
    if (mode === "slow") await gate.promise;
    stored = found;
    return route.fulfill({ json: { readerId: "reader", forkPoints: found } });
  });
  await page.goto(`${origin}/?task=${taskId}`);
  const card = page.locator(`#assignment-${assignment.assignmentId}`);
  await card.getByRole("button", { name: "历史分叉", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: /从此分叉/ })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "补查历史分叉点" }).click();
  await expect(page.getByRole("menuitem", { name: "正在补查…" })).toBeDisabled();
  gate.resolve();
  await expect(page.getByRole("menuitem", { name: /位置 1 · 本轮答复之后 · 从此分叉/ })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "已补到 1 个分叉位置。" })).toBeVisible();

  mode = "ok";
  await page.getByRole("menuitem", { name: "补查历史分叉点" }).click();
  await expect(page.getByRole("status").filter({ hasText: "未找到新的可分叉位置。" })).toBeVisible();

  found = [{ ...found[0], cursorId: "replacement" }];
  await page.getByRole("menuitem", { name: "补查历史分叉点" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已补到 1 个分叉位置。" })).toBeVisible();

  mode = "fail";
  await page.getByRole("menuitem", { name: "补查历史分叉点" }).click();
  await expect(page.getByRole("status").filter({ hasText: "会话历史读取失败" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /位置 1 · 本轮答复之后 · 从此分叉/ })).toBeVisible();
});

test("恢复派发草稿后可从历史分叉切回指定会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 first-session");
  await addRound(origin, request, taskId, { instruction: "固定材料复审失败" }, "failed");
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const [assignment, failed] = detail.assignments;
  assignment.forkPoints = [
    { cursorId: "before-user", boundary: "before", canFork: true, anchor: { type: "user_message", position: "before", messageId: "m" } },
  ];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: detail }));
  await page.goto(`${origin}/?task=${taskId}`);

  await page.locator(`#assignment-${failed.assignmentId}`).getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("固定材料复审失败");
  await page.locator(`#collaboration-node-${assignment.assignmentId}`).click();
  const card = page.locator(`#assignment-${assignment.assignmentId}`);
  await pickFork(page, card, /编辑并分叉/);
  await input(page).fill("未发送的分叉草稿");
  await card.getByRole("button", { name: "继续此会话", exact: true }).click();
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  await expect(input(page)).toHaveText("固定材料复审失败");
  await pickFork(page, card, /编辑并分叉/);
  await expect(input(page)).toHaveText("未发送的分叉草稿");
});

async function prepareTransfer({ page, request, workstation }: {
  page: import("@playwright/test").Page;
  request: import("@playwright/test").APIRequestContext;
  workstation: { origin: string };
}, destinationProject = projectId) {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "跨机来源目标");
  const source = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const targetUuid = randomUUID();
  let currentTargetUuid = targetUuid;
  let pauseTarget = false;
  const resumeCheck = Promise.withResolvers<void>();
  const targetTaskId = randomUUID();
  const targetWrites: { path: string; uuid: string; key: string; input: any }[] = [];
  await page.route(origin + "/", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace("<html ", '<html data-windrose-portal="workspace" ') });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: {
    instances: [{ id: "alpha", name: "工作机 A" }, { id: "beta", name: "工作机 B" }],
  } }));
  await page.route(/\/w\/(?:alpha|beta)\/api\//, async route => {
    const target = new URL(route.request().url());
    const beta = target.pathname.startsWith("/w/beta/");
    const path = target.pathname;
    target.pathname = target.pathname.replace(/^\/w\/[^/]+/, "");
    if (beta && route.request().method() === "POST" && target.pathname.endsWith("/api/tasks")) {
      targetWrites.push({ path, uuid: route.request().headers()["x-windrose-expected-workstation"], key: route.request().headers()["idempotency-key"], input: route.request().postDataJSON() });
      if (targetWrites.length === 1) return route.abort("connectionreset");
      return route.fulfill({ status: 201, json: { taskId: targetTaskId, assignmentId: randomUUID(), state: "queued" } });
    }
    if (beta) target.pathname = target.pathname.replace(`/api/workstations/${targetUuid}/`, `/api/workstations/${workstationUuid}/`);
    const headers = { ...route.request().headers() };
    if (beta && headers["x-windrose-expected-workstation"]) headers["x-windrose-expected-workstation"] = workstationUuid;
    const response = await route.fetch({ url: target.href, headers });
    if (beta && pauseTarget && target.pathname === "/api/bootstrap") await resumeCheck.promise;
    if (beta && ["/api/bootstrap", "/api/overview"].includes(target.pathname)) {
      const json = await response.json();
      return route.fulfill({ response, json: { ...json, workstationUuid: currentTargetUuid,
        capabilities: { ...json.capabilities, externalHandoff: true } } });
    }
    if (beta) {
      const json = await response.json().catch(() => null);
      if (json?.workstationUuid === workstationUuid) return route.fulfill({ response, json: { ...json, workstationUuid: targetUuid } });
    }
    await route.fulfill({ response });
  });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(origin);
  await page.getByRole("link", { name: /跨机来源目标.*工作机 A/ }).click();
  const card = page.locator(`#assignment-${source.assignments[0].assignmentId}`);
  await card.getByRole("button", { name: "交给其他工作机" }).click();
  const dialog = page.getByRole("dialog", { name: "交给其他工作机" });
  await expect(dialog).toContainText(source.assignments[0].result.text);
  await dialog.getByRole("combobox", { name: "工作机", exact: true }).selectOption({ label: "工作机 B" });
  await dialog.getByRole("combobox", { name: "目标项目" }).selectOption(destinationProject);
  await dialog.getByRole("combobox", { name: "目标工具" }).selectOption(toolId);
  return { origin, source, taskId, workstationUuid, targetUuid, targetWrites, card, dialog, resumeCheck,
    changeTarget(uuid: string, pause = false) { currentTargetUuid = uuid; pauseTarget = pause; } };
}

test("主动新建普通任务不能自动附上目标机暂存的旧交接", async ({ page, request, workstation }) => {
  const { dialog, targetWrites } = await prepareTransfer({ page, request, workstation });
  await dialog.getByRole("button", { name: "带到 工作机 B 的项目" }).click();
  await expect(page.locator("#dispatch")).toContainText("跨机交接");
  await page.goBack();
  await expect(page).toHaveURL(/\/w\/alpha/);
  await page.goBack();
  const overview = page.getByRole("region", { name: "工作机任务总览" });
  await overview.getByRole("button", { name: "新任务", exact: true }).click();
  const ordinary = page.getByRole("textbox", { name: "任务指令", exact: true });
  await ordinary.fill("独立的普通请求");
  const chooseB = page.getByRole("group", { name: "工作机", exact: true }).getByRole("button", { name: /工作机 B/ });
  page.once("dialog", prompt => prompt.dismiss());
  await chooseB.click();
  await expect(ordinary).toHaveValue("独立的普通请求");
  page.once("dialog", prompt => prompt.accept());
  await chooseB.click();
  await expect(input(page)).toHaveText("独立的普通请求");
  await expect(page.locator("#dispatch")).not.toContainText("跨机交接");
  await page.getByRole("button", { name: "提交派发", exact: true }).click();
  await expect.poll(() => targetWrites.length).toBe(1);
  expect(targetWrites[0].input.instruction).toBe("独立的普通请求");
  expect(targetWrites[0].input).not.toHaveProperty("material");
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});

test("窄屏跨机预览先留在来源，确认后目标机派发带冻结材料", async ({ page, request, workstation }) => {
  const { origin, source, taskId, workstationUuid, targetUuid, targetWrites, card, dialog, resumeCheck, changeTarget } =
    await prepareTransfer({ page, request, workstation });
  expect(targetWrites).toHaveLength(0);
  changeTarget(randomUUID(), true);
  await dialog.getByRole("button", { name: "带到 工作机 B 的项目" }).click();
  await expect(dialog.getByRole("combobox", { name: "工作机", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("checkbox", { name: "完整结果" })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "关闭" })).toBeEnabled();
  resumeCheck.resolve();
  await expect(dialog).toContainText("交接材料已保留");
  await expect(dialog).toContainText(source.assignments[0].result.text);
  expect(targetWrites).toHaveLength(0);
  changeTarget(targetUuid);
  await dialog.getByRole("button", { name: "带到 工作机 B 的项目" }).click();
  await expect(page).toHaveURL(/\/w\/beta\/\?new/);
  await expect(page.locator("#dispatch")).toContainText("跨机交接");
  await input(page).fill("请在 B 核对");
  await page.goBack();
  await expect(page).toHaveURL(/\/w\/alpha/);
  await page.goForward();
  await expect(page).toHaveURL(/\/w\/beta\/\?new/);
  await expect(page.locator("#dispatch")).toContainText("跨机交接");
  await expect(input(page)).toHaveText("请在 B 核对");
  await page.getByRole("button", { name: "提交派发", exact: true }).click();
  await expect.poll(() => targetWrites.length).toBe(1);
  expect(targetWrites[0].uuid).toBe(targetUuid);
  expect(targetWrites[0].input).toMatchObject({ projectId, toolId, instruction: "请在 B 核对",
    material: { kind: "external", source: { workstationUuid, taskId, assignmentId: source.assignments[0].assignmentId },
      quote: { objective: "跨机来源目标", text: source.assignments[0].result.text } } });
  await expect.poll(async () => await page.evaluate(key => {
    const record = Object.values(localStorage).find(value => value.includes(key));
    if (!record) return null;
    const parsed = JSON.parse(record);
    return Boolean(parsed.externalDigest && !parsed.input && !parsed.draft);
  }, targetWrites[0].key)).toBe(true);
  // Browser reload loses the imported material. Reconstruct the same request
  // from the original workbench and use its previously stored idempotency key.
  await page.goto(origin);
  await page.getByRole("link", { name: /跨机来源目标.*工作机 A/ }).click();
  await card.getByRole("button", { name: "交给其他工作机" }).click();
  await dialog.getByRole("combobox", { name: "工作机", exact: true }).selectOption({ label: "工作机 B" });
  await dialog.getByRole("combobox", { name: "目标项目" }).selectOption(projectId);
  await dialog.getByRole("combobox", { name: "目标工具" }).selectOption(toolId);
  await dialog.getByRole("button", { name: "带到 工作机 B 的项目" }).click();
  await expect(page).toHaveURL(/\/w\/beta\/\?new/);
  await input(page).fill("请在 B 核对");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "提交派发", exact: true }).click();
  await expect.poll(() => targetWrites.length).toBe(2);
  expect(targetWrites[1].key).toBe(targetWrites[0].key);
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});


test("被明确拒绝的历史分叉可取回原指令后重新选择位置", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "原会话");
  await addRound(origin, request, taskId, { instruction: "失败分叉指令" });
  const detail = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
  const original = detail.assignments[0];
  const rejected = detail.assignments[1];
  const points = [
    { cursorId: "invalid-point", boundary: "after", canFork: false, anchor: { type: "agent_message", position: "after", messageId: "a" } },
    { cursorId: "valid-point", boundary: "after", canFork: true, anchor: { type: "agent_message", position: "after", messageId: "b" } },
  ];
  await page.route(url => url.pathname === `/api/tasks/${taskId}` && url.searchParams.get("view") !== "bodies", route =>
    route.fulfill({ json: { ...detail, assignments: [
      { ...original, forkPoints: points },
      { ...rejected, state: "failed", result: null, forkStatus: "rejected", forkCursorId: "invalid-point",
        forkFromAssignmentId: rejected.assignmentId, forkDeliveredFromAssignmentId: original.assignmentId },
    ] } }));
  await page.goto(`${origin}/?task=${taskId}`);
  const failed = page.locator(`#assignment-${rejected.assignmentId}`);
  await expect(failed).toContainText("分叉位置已失效");
  await expect(failed).not.toContainText("分叉结果待核对");
  await failed.getByRole("button", { name: "取回派发草稿" }).click();
  await expect(input(page)).toHaveText("失败分叉指令");
  await expect(page.getByRole("button", { name: "确认分叉并发送" })).toBeDisabled();
  await page.locator(`#collaboration-node-${original.assignmentId}`).click();
  const card = page.locator(`#assignment-${original.assignmentId}`);
  await pickFork(page, card, /答复之后.*从此分叉/);
  await expect(input(page)).toHaveText("失败分叉指令");
  await expect(page.getByRole("button", { name: "确认分叉并发送" })).toBeEnabled();
});

const assistantTransfer = test.extend({ assistantEnabled: true });
assistantTransfer("从普通项目跨机交接到个人助理携带目标类型", async ({ page, request, workstation }) => {
  const { dialog, targetUuid, targetWrites, source } = await prepareTransfer({ page, request, workstation }, "@windrose-assistant");
  await dialog.getByRole("button", { name: "带到 工作机 B 的项目" }).click();
  await expect(page).toHaveURL(/\/w\/beta\/\?new/);
  await expect(page.locator("#dispatch")).toContainText("跨机交接");
  await input(page).fill("交给另一工作机的个人助理");
  await send(page).click();
  await expect.poll(() => targetWrites.length).toBe(1);
  expect(targetWrites[0].uuid).toBe(targetUuid);
  expect(targetWrites[0].input).toMatchObject({ projectId: "@windrose-assistant", kind: "assistant",
    material: { kind: "external", quote: { text: source.assignments[0].result.text } } });
  await page.goto("about:blank");
  await page.unrouteAll({ behavior: "wait" });
});
