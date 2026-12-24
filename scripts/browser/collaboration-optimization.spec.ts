import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask, input } from "./helpers.ts";

test("工作机轮询更新真实工具名称与会话可继续性", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 first-session");
  const url = `${origin}/api/tasks/${taskId}`;
  const bootstrapUrl = `${origin}/api/bootstrap`;
  const detail = await (await request.get(url)).json();
  const base = detail.assignments[0];
  const former = { ...base, sessionId: "first-session", conversationKey: "first", canResume: true };
  const latter = { ...base, assignmentId: randomUUID(), turn: 2, sessionId: "second-session",
    conversationKey: "second", result: { ...base.result, resultId: randomUUID() }, canResume: true };
  await page.route(url + "?**", route => route.fulfill({ json: { ...detail, assignments: [former, latter] } }));
  let name = "原工具", available = true;
  await page.route(bootstrapUrl, async route => {
    const response = await route.fetch();
    const json = await response.json();
    await route.fulfill({ response, json: { ...json, tools: json.tools.map(tool =>
      tool.id === base.toolId ? { ...tool, name, available } : tool) } });
  });
  await page.clock.install();
  await page.goto(`${origin}/?task=${taskId}#assignment-${former.assignmentId}`);
  const tab = page.getByRole("tablist", { name: "任务会话" }).getByRole("tab", { name: /^会话 1 ·/ });
  const continuation = page.getByRole("button", { name: "继续会话 1" });
  await expect(tab).toHaveAccessibleName("会话 1 · 原工具");
  await expect(continuation).toBeVisible();
  const nextBootstrap = async () => {
    const response = page.waitForResponse(result => result.url() === bootstrapUrl);
    await page.clock.fastForward(13_000);
    await response;
  };
  name = "已改名工具";
  await nextBootstrap();
  await expect(tab).toHaveAccessibleName("会话 1 · 已改名工具");
  await expect(continuation).toBeVisible();
  available = false;
  await nextBootstrap();
  await expect(continuation).toHaveCount(0);
  available = true;
  await nextBootstrap();
  await expect(continuation).toBeVisible();
});

test("长会话返回恢复离开时的段落和分支焦点，即使选中轮远在首轮", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "远处的交接");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignments = Array.from({ length: 201 }, (_, i) => ({
    ...base, assignmentId: randomUUID(), turn: i + 1, conversationKey: "A", sessionId: "A",
    instruction: `指令 ${i + 1}`, result: { ...base.result, resultId: randomUUID(), text: `正文段落 ${i + 1}\n\n补充说明。` },
  }));
  const parent = assignments[199];
  const child = {
    ...base, assignmentId: randomUUID(), turn: 202, conversationKey: "B", sessionId: "B",
    sourceResultId: parent.result.resultId, sourceRange: null, result: { ...base.result, resultId: randomUUID(), text: "接手结果" },
  };
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments: [...assignments, child] } }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignments[0].assignmentId}`);
  await expect(page.locator("#assignment-" + assignments[0].assignmentId)).toBeFocused();

  const branch = page.locator("#assignment-" + parent.assignmentId).getByRole("button", { name: /交接给/ });
  const viewport = page.getByRole("region", { name: "任务内容" });
  const paragraph = page.getByText("正文段落 199", { exact: true });
  await paragraph.evaluate(element => element.scrollIntoView({ block: "start" }));
  await expect(branch).toBeInViewport();
  const offset = () => paragraph.evaluate(element => element.getBoundingClientRect().top -
    document.querySelector('.workspace-scroll[aria-label="任务内容"]')!.getBoundingClientRect().top);
  const before = await offset();
  await branch.click();
  await expect(page.getByText("接手结果", { exact: true })).toBeVisible();
  await page.goBack();
  await expect(branch).toBeFocused();
  const saved = await page.evaluate(() => history.state.taskReading.saved);
  expect(saved.selectedId).toBe(assignments[0].assignmentId);
  expect(saved.id).not.toBe("assignment-" + assignments[0].assignmentId);
  expect(saved.id).not.toBe("assignment-" + parent.assignmentId);
  expect(saved.owner).toBe("assignment-" + parent.assignmentId);
  await expect.poll(() => offset()).toBeCloseTo(before, 0);
  await expect(viewport).toBeVisible();
});

for (const failed of [false, true]) {
  test(`首轮正文延迟${failed ? "失败" : "返回"}后自动定位且焦点仅恢复一次`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "延迟正文");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const base = data.assignments[0];
    const delayed = Promise.withResolvers<void>();
    let reads = 0;
    const assignment = { ...base, bodiesLoaded: false, instruction: undefined, result: { resultId: base.result.resultId } };
    await page.route(url + "?**", async route => {
      if (new URL(route.request().url()).searchParams.get("view") !== "bodies")
        return route.fulfill({ json: { ...data, view: "compact", assignments: [assignment] } });
      reads++;
      await delayed.promise;
      const bodies = failed ? [] : [{ assignmentId: base.assignmentId, instruction: "本轮指令", result: { ...base.result, text: "延迟返回后正文" } }];
      return route.fulfill({ json: { version: data.version, bodies } });
    });
    const card = page.locator("#assignment-" + base.assignmentId);
    try {
      await page.goto(`${origin}/?task=${taskId}#assignment-${base.assignmentId}`);
      await expect.poll(() => reads).toBe(1);
      await expect(card.getByText("正在读取正文…")).toBeVisible();
    } finally {
      delayed.resolve();
    }
    if (failed) {
      await expect(card.getByRole("button", { name: "重试读取正文" })).toBeEnabled();
      await expect(card).toContainText("工作机未返回匹配");
      expect(reads).toBe(2);
    } else {
      await expect(card.getByText("延迟返回后正文")).toBeInViewport();
      expect(reads).toBe(1);
    }
    await expect(card).toBeFocused();
  });
}

test("历史子 Agent 随缺失正文补齐而显示图入口，并可从图定位已交付的子项", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "历史子工作");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const child = { childKey: randomUUID(), title: "归档验证子 Agent", state: "completed", generation: 1 };
  const delayed = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(url + "?**", async route => {
    if (new URL(route.request().url()).searchParams.get("view") !== "bodies") {
      return route.fulfill({ json: { ...data, view: "compact", assignments: [{
        ...base, bodiesLoaded: false, instruction: undefined, result: { resultId: base.result.resultId }, processFeedback: undefined,
      }] } });
    }
    reads++;
    await delayed.promise;
    return route.fulfill({ json: { version: data.version, bodies: [{
      assignmentId: base.assignmentId, instruction: "历史指令", result: base.result, processFeedback: { parts: [], subagents: [child] },
    }] } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  const toggle = page.locator("#task-graph-toggle");
  try {
    await page.goto(`${origin}/?task=${taskId}#assignment-${base.assignmentId}`);
    await expect.poll(() => reads).toBe(1);
    await expect(toggle).toHaveCount(0);
  } finally {
    delayed.resolve();
  }
  await expect(toggle).toBeVisible();
  await page.locator(`#collaboration-child-${base.assignmentId}-${child.childKey}`).click();
  const subagent = page.locator(`#subagent-${base.assignmentId}-${child.childKey}`);
  await expect(subagent).toContainText(child.title);
  await expect(subagent).toBeInViewport();
  await expect(subagent).toBeFocused();
  expect(reads).toBe(1);
});

test("活跃轮正文尚在读取时定位指定审批，后来正文返回不抢焦点", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "审批先于正文");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignmentId = base.assignmentId;
  const requestId = randomUUID();
  const startedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 120000).toISOString();
  const delayed = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), toolApprovals: true, taskEvents: false } });
  });
  await page.route(url + "?**", async route => {
    if (new URL(route.request().url()).searchParams.get("view") !== "bodies") {
      return route.fulfill({ json: { ...data, view: "compact", assignments: [{
        ...base, state: "running", startedAt, result: null, instruction: undefined, bodiesLoaded: false, finishedAt: undefined,
      }] } });
    }
    reads++;
    await delayed.promise;
    return route.fulfill({ json: { version: data.version, bodies: [{ assignmentId, instruction: "补齐活跃轮指令", result: null }] } });
  });
  await page.route(url + "/status**", async route => {
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...await response.json(), version: data.version, resumeRevision: data.resumeRevision, liveAssignments: [{
      assignmentId, stage: "running", startedAt, serverTime: new Date().toISOString(), revision: 1, truncated: false,
      parts: [], approvals: [{ requestId, expiresAt, cwd: "/demo", command: "printf approved" }],
    }] } });
  });
  const approval = page.locator(`#approval-${assignmentId}-${requestId}`);
  const button = approval.getByRole("button", { name: "仅本次允许" });
  try {
    await page.goto(`${origin}/?task=${taskId}&approval=${requestId}&assignment=${assignmentId}`);
    await expect.poll(() => reads).toBe(1);
    await expect(button).toBeEnabled();
    await expect(approval).toBeFocused();
    await button.focus();
  } finally {
    delayed.resolve();
  }
  await expect(page.getByText("补齐活跃轮指令", { exact: true })).toBeVisible();
  await expect(button).toBeFocused();
  expect(reads).toBe(1);
});

test("已缓存目标不重复预读视口外邻居，滚动到缺项后自动读取一次", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "邻近正文");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const records = Array.from({ length: 8 }, (_, i) => ({
    ...base, assignmentId: randomUUID(), turn: i + 1, sessionId: i === 7 ? "B" : "A",
    conversationKey: i === 7 ? "B" : "A", instruction: `指令 ${i + 1}`,
    result: { ...base.result, resultId: randomUUID(), text: `可见段落 ${i + 1}\n\n` + "长段落。\n\n".repeat(40) },
  }));
  const reads: string[][] = [];
  await page.route(url + "?**", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("view") !== "bodies") {
      const assignments = records.map((item, i) => i === 7 ? { ...item, bodiesLoaded: true } :
        { ...item, instruction: undefined, result: { resultId: item.result.resultId }, bodiesLoaded: false });
      return route.fulfill({ json: { ...data, view: "compact", assignments } });
    }
    const ids = params.get("ids")!.split(",");
    reads.push(ids);
    const bodies = ids.map(id => {
      const { assignmentId, instruction, result } = records.find(item => item.assignmentId === id)!;
      return { assignmentId, instruction, result };
    });
    return route.fulfill({ json: { version: data.version, bodies } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}#assignment-${records[1].assignmentId}`);
  await expect(page.getByText("可见段落 2", { exact: true })).toBeInViewport();
  const firstBatch = [1, 0, 2].map(i => records[i].assignmentId);
  expect(reads).toEqual([firstBatch]);
  for (const index of [7, 2]) {
    await page.locator("#collaboration-node-" + records[index].assignmentId).click();
    await expect(page.getByText(`可见段落 ${index + 1}`, { exact: true })).toBeInViewport();
  }
  const fourth = page.locator("#assignment-" + records[3].assignmentId);
  await expect(fourth).not.toBeInViewport();
  expect(reads).toEqual([firstBatch]);
  await fourth.evaluate(element => element.scrollIntoView({ block: "end" }));
  await expect(fourth.getByText("可见段落 4", { exact: true })).toBeInViewport();
  // A fifth card can be in the 64 px margin of the viewport.
  expect(reads).toHaveLength(2);
  expect(reads.flat().filter(id => id === records[3].assignmentId)).toHaveLength(1);
});

function optimizationRecords(base, size) {
  return Array.from({ length: size }, (_, i) => ({
    ...base, assignmentId: randomUUID(), turn: i + 1, sessionId: i === 0 ? "B" : "A",
    conversationKey: i === 0 ? "B" : "A", instruction: `本轮指令 ${i}`,
    result: { ...base.result, resultId: randomUUID(), text: `正文结果 ${i}` }, bodiesLoaded: true,
  }));
}

function compactRecords(records, missing: Set<number>) {
  return records.map((item, i) => missing.has(i) ?
    { ...item, instruction: undefined, result: { resultId: item.result.resultId }, bodiesLoaded: false } : item);
}

function requestedBodies(records, ids: string[]) {
  return ids.map(id => {
    const { assignmentId, instruction, result } = records.find(item => item.assignmentId === id)!;
    return { assignmentId, instruction, result };
  });
}

for (const status of [401, 403]) {
  test(`正文请求 ${status} 后清除任务内容并停止剩余读取`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "正文访问权限");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const records = optimizationRecords(data.assignments[0], 42);
    const assignments = compactRecords(records, new Set(Array.from({ length: 17 }, (_, i) => i + 1)));
    const reads: string[][] = [];
    await page.route(url + "?**", route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("view") !== "bodies")
        return route.fulfill({ json: { ...data, view: "compact", assignments } });
      reads.push(params.get("ids")!.split(","));
      return route.fulfill({ status, json: { error: "工作机访问已撤销" } });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${records[0].assignmentId}`);
    await expect(page.getByText("正文结果 0", { exact: true })).toBeInViewport();
    await page.locator("#collaboration-node-" + records[8].assignmentId).click();
    await expect.poll(() => reads.length).toBe(1);
    await expect(page.locator("article[data-assignment]")).toHaveCount(0);
    await expect(page.locator("#task-graph-toggle")).toHaveCount(0);
    await expect(page.getByText("正文结果 40", { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "本机历史", exact: true })).toBeDisabled();
    expect(reads).toHaveLength(1);
  });
}

test("已离开旧任务后旧正文 403 不影响新任务当前访问", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "旧任务权限");
  const other = await createDeliveredTask(origin, request, "仍有权限的新任务");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const records = optimizationRecords(data.assignments[0], 2);
  const gate = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(url + "?**", async route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("view") !== "bodies")
      return route.fulfill({ json: { ...data, view: "compact", assignments: compactRecords(records, new Set([1])) } });
    reads++;
    await gate.promise;
    try { await route.fulfill({ status: 403, json: { error: "旧任务权限已撤销" } }); }
    catch { /* 导航中止旧 HTTP 后，浏览器可能已不再接收响应。 */ }
    finally { settled.resolve(); }
  });
  await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${records[0].assignmentId}`);
  try {
    await page.locator("#collaboration-node-" + records[1].assignmentId).click();
    await expect.poll(() => reads).toBe(1);
    await page.getByRole("link", { name: /仍有权限的新任务/ }).click();
    await expect(page).toHaveURL(new RegExp("task=" + other));
    await expect(page.getByRole("heading", { name: "仍有权限的新任务", exact: true })).toBeVisible();
  } finally {
    gate.resolve();
  }
  await settled.promise;
  await expect(page.getByRole("heading", { name: "仍有权限的新任务", exact: true })).toBeVisible();
  await expect(page.locator("article[data-assignment]")).toHaveCount(1);
  await expect(page.getByRole("button", { name: "本机历史", exact: true })).toBeEnabled();
});

test("同任务切换后轮询新增视口上方的交接关系，不改变当前段落偏移", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "轮询更新交接");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const records = optimizationRecords(data.assignments[0], 20);
  const startedAt = new Date().toISOString();
  const live = { ...records[19], state: "running", startedAt, result: null, finishedAt: undefined };
  const branch = { ...records[0], assignmentId: randomUUID(), turn: 21, sessionId: "C", conversationKey: "C",
    sourceResultId: records[4].result.resultId, sourceRange: null, result: { ...records[0].result, resultId: randomUUID() } };
  let version = "1", revision = 0;
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, version, view: "compact",
    assignments: [...records.slice(0, 19), live, ...(version === "2" ? [branch] : [])] } }));
  await page.route(url + "/status**", route => route.fulfill({ json: { ...data, version, resumeRevision: data.resumeRevision, liveAssignments: [{
    assignmentId: live.assignmentId, stage: "running", startedAt, revision: ++revision, serverTime: new Date().toISOString(),
    parts: [], preview: "live",
  }] } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${records[0].assignmentId}`);
  await page.locator("#collaboration-node-" + records[12].assignmentId).click();
  const card = page.locator("#assignment-" + records[12].assignmentId);
  await expect(card).toBeFocused();
  const paragraph = card.getByText("正文结果 12", { exact: true });
  const offset = () => paragraph.evaluate(element => element.getBoundingClientRect().top -
    document.querySelector('.workspace-scroll[aria-label="任务内容"]')!.getBoundingClientRect().top);
  await expect(paragraph).toBeInViewport();
  const before = await offset();
  version = "2";
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator("#collaboration-node-" + branch.assignmentId)).toBeVisible();
  await expect.poll(async () => Math.abs(await offset() - before)).toBeLessThanOrEqual(2);
  await expect(paragraph).toBeInViewport();
});

for (const intervention of ["编辑", "滚动"]) {
  test(`慢目标读取中用户主动${intervention}后继续当前动作`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "慢目标主动接管");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const records = optimizationRecords(data.assignments[0], 42);
    const assignments = compactRecords(records, new Set(Array.from({ length: 17 }, (_, i) => i + 1)));
    const gate = Promise.withResolvers<void>();
    const reads: string[][] = [];
    const target = records[8].assignmentId;
    await page.route(url + "?**", async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.get("view") !== "bodies")
        return route.fulfill({ json: { ...data, view: "compact", assignments } });
      const ids = params.get("ids")!.split(",");
      reads.push(ids);
      if (ids.includes(target)) await gate.promise;
      return route.fulfill({ json: { version: data.version, bodies: requestedBodies(records, ids) } });
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${records[0].assignmentId}`);
    const editor = input(page);
    try {
      await page.locator("#collaboration-node-" + target).click();
      await expect.poll(() => reads.some(ids => ids.includes(target))).toBe(true);
      await expect(page.locator("#assignment-" + target)).toHaveAttribute("data-body-pending", "true");
      if (intervention === "编辑") {
        await editor.click();
        await editor.fill("正在输入的指令");
        await expect(editor).toBeFocused();
      } else {
        await page.getByRole("region", { name: "任务内容" }).hover();
        await page.mouse.wheel(0, 700);
        await expect.poll(() => reads.some(ids => !ids.includes(target) &&
          [4, 5, 6].some(i => ids.includes(records[i].assignmentId)))).toBe(true);
      }
    } finally {
      gate.resolve();
    }
    await expect(page.getByText("正文结果 8", { exact: true })).toHaveCount(1);
    if (intervention === "编辑") {
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText("正在输入的指令");
    }
  });
}

test("边缘预读失败后进入实际视口仅自动升级一次，明确失败后不反复读取", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "预读错误升级");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const records = optimizationRecords(data.assignments[0], 24);
  const target = records[8].assignmentId;
  let calls = 0;
  await page.route(url + "?**", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("view") !== "bodies")
      return route.fulfill({ json: { ...data, view: "compact", assignments: compactRecords(records, new Set([8])) } });
    const ids = params.get("ids")!.split(",");
    if (ids.includes(target)) {
      calls++;
      return route.abort("failed");
    }
    return route.fulfill({ json: { version: data.version, bodies: requestedBodies(records, ids) } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${records[1].assignmentId}`);
  const viewport = page.getByRole("region", { name: "任务内容" });
  const card = page.locator("#assignment-" + target);
  const retry = card.getByRole("button", { name: "重试读取正文" });
  await expect(card).toBeAttached();
  // Place the missing card 30px beyond the actual viewport but inside the 64px margin.
  await card.evaluate(element => {
    const root = document.querySelector('.workspace-scroll[aria-label="任务内容"]')!;
    root.scrollTop += element.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight - 30;
  });
  await expect(retry).toBeEnabled();
  await expect(card).not.toBeInViewport();
  expect(calls).toBe(1);
  await viewport.evaluate(element => element.scrollTop += 180);
  await expect(card).toBeInViewport();
  await expect.poll(() => calls).toBe(2);
  await expect(retry).toBeEnabled();
  await viewport.evaluate(element => element.scrollTop -= 180);
  await expect(card).not.toBeInViewport();
  await viewport.evaluate(element => element.scrollTop += 180);
  await expect(card).toBeInViewport();
  await expect(retry).toBeEnabled();
  expect(calls).toBe(2);
});
