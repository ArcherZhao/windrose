import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, projectId, toolId } from "./fixtures.ts";
import { createDeliveredTask, input, send, taskAssignments } from "./helpers.ts";

// Migrated to the redesigned PA (web/src/pa/*, docs/pa-redesign-plan.md).
// Dropped or replaced scenarios:
// - "本机查询的项目、任务和委托选择不转授给模型": the mode dropdown, per-message
//   project checkboxes and the local-query target selector are gone. Replaced by
//   "@ 引用任务查看状态只在本机读取" which checks the same isolation for the @ chip.
// - Recipient change no longer freezes the page or needs "重新打开 PA"; both
//   recipient scenarios now assert the banner and that old chips / retries are cleared.
// - Per-message project / task-status checkboxes, the manual task/assignment ID form
//   and per-bubble revoke buttons are gone (standing scope, @ picker, rail detail).

const assistant = test.extend({ assistantEnabled: true });
const assistantId = "@windrose-assistant";
const poll = { timeout: 8000 };

function fixtureState() {
  return {
    enabled: true, ready: true, recipient: "a".repeat(64), model: "fixture-model", baseUrl: "https://example.invalid/v1",
    targets: [{ kind: "assistant", projectId: assistantId, name: "个人助理" },
      { kind: "project", projectId, name: "浏览器测试项目" }],
    standing: { projectIds: [assistantId], allowTasks: false, configured: true } as Record<string, unknown>,
    tools: [{ id: toolId, modes: ["default"] }], events: [] as any[], mandates: [] as any[], actions: [] as any[],
  };
}

async function interceptPa(page: Page, state: ReturnType<typeof fixtureState>, onWrite: (path: string, body: any) => { status?: number; json?: any; abort?: boolean }) {
  await page.route(url => url.pathname === "/api/bootstrap", async route => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, personalAgent: { enabled: true, configured: true, ready: state.ready, model: state.model, baseUrl: state.baseUrl } } });
  });
  await page.route(url => url.pathname.startsWith("/api/pa/"), async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/pa/events") { await route.fulfill({ json: state }); return; }
    const body = route.request().postDataJSON();
    expect(typeof body.requestId).toBe("string");
    expect(body.recipient).toMatch(/^[a-f0-9]{64}$/);
    const result = onWrite(path, body);
    if (result.abort) await route.abort();
    else await route.fulfill({ status: result.status ?? 200, json: result.json ?? { ok: true } });
  });
}

const region = (page: Page) => page.getByRole("region", { name: "个人助理对话" });
const box = (page: Page) => region(page).getByLabel("发给 PA 的消息");
const rail = (page: Page) => page.getByRole("complementary", { name: "跟进" });
const following = (page: Page) => rail(page).getByRole("region", { name: "在跟进" });
const needsYou = (page: Page) => rail(page).getByRole("region", { name: "需要你处理" });
const mandateRow = (page: Page, title: string) => rail(page).getByRole("button", { name: new RegExp("^" + title) });

async function pickTask(page: Page, title: string) {
  await box(page).fill("@");
  await page.getByRole("listbox", { name: "引用任务" }).getByRole("option").filter({ hasText: title }).first().click();
}

assistant("PA 未启用时保留原直接派发入口且不请求 PA", async ({ page, workstation }) => {
  const paRequests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname.startsWith("/api/pa/")) paRequests.push(request.url());
  });
  await page.goto(`${workstation.origin}/?new`);
  await expect(page.getByRole("combobox", { name: "项目", exact: true })).toHaveValue(assistantId);
  await expect(page.getByRole("link", { name: "交给 PA", exact: true })).toHaveCount(0);
  await input(page).fill("旧入口仍然可发送");
  await expect(send(page)).toBeEnabled();
  expect(paRequests).toHaveLength(0);
});

assistant("单一输入自动分流、右栏回复委托及失败重试", async ({ page, workstation }) => {
  const state = fixtureState();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (sent.length === 1) {
      state.events.push({ id: "input1", type: "input", status: "consumed", text: body.text },
        { id: "answer1", type: "answer", status: "done", text: "现在有一项待处理工作" });
      state.mandates.push({ id: "m1", title: "检查恢复逻辑", status: "active", phase: "running", revision: 2, links: [] });
    } else if (sent.length === 2) {
      state.events.push({ id: "input2", mandateId: "m1", type: "input", status: "failed", text: body.text });
    } else state.events[2].status = "consumed";
    return {};
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("link", { name: "交给 PA", exact: true }).click();
  const pa = region(page);
  await expect(pa.getByLabel("输入方式")).toHaveCount(0);
  await box(page).fill("今天还有哪些待办？");
  await box(page).press("Enter");
  await expect(pa.getByText("现在有一项待处理工作")).toBeVisible();
  expect(sent[0]).toMatchObject({ recipient: state.recipient, mode: "auto", text: "今天还有哪些待办？" });
  for (const key of ["mandateId", "projectIds", "allowTasks"]) expect(sent[0]).not.toHaveProperty(key);
  await expect(box(page)).toHaveValue("");

  await mandateRow(page, "检查恢复逻辑").click();
  await expect(pa.getByText("只看：检查恢复逻辑")).toBeVisible();
  await expect(pa.getByRole("button", { name: "移除：回复：检查恢复逻辑" })).toBeVisible();
  await box(page).fill("只看重启测试");
  await pa.getByRole("button", { name: "发送", exact: true }).click();
  await expect(pa.getByText("处理失败", { exact: true })).toBeVisible();
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: "m1", revision: 2, text: "只看重启测试" });
  await pa.getByRole("button", { name: "重试", exact: true }).click();
  await expect(pa.getByRole("button", { name: "重试", exact: true })).toHaveCount(0);
  expect(sent[2]).toMatchObject({ retryOf: "input2" });
});

assistant("窄屏派发草稿、目录冲突后重新预览及回流入口", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "原任务测试");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const mandate = { id: "m1", title: "检查恢复逻辑", status: "active", phase: "attention", revision: 1, links: [] as any[] };
  state.mandates.push(mandate);
  const cwd = "/test/workspace/" + "directory-".repeat(15);
  const snapshot = {
    workstationUuid: randomUUID(), targetKind: "project", targetId: projectId, toolId, mode: "default", modeSource: "configured",
    workspace: { primary: { cwd, identity: "directory-1" }, additional: [{ cwd: "/test/extra", identity: "directory-2" }] },
    readOnly: false,
  };
  const action = {
    id: "a1", mandateId: "m1", revision: 1, status: "pending", digest: "d1", available: false, conflicts: [] as any[],
    payload: { projectId, kind: "project", tool: toolId, mode: "default", instruction: "检查恢复逻辑，只出报告", resultGrant: "first" },
    snapshot,
  } as any;
  state.actions.push(action);
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    if (path === "/api/pa/actions/a1/decision") {
      action.status = "conflict";
      action.conflicts = [{ taskId, assignmentId: assignment.assignmentId, kind: "manual" }];
      return { status: 409, json: { error: "目录暂被占用" } };
    }
    if (path.endsWith("/preview")) {
      // The server retires earlier drafts of the mandate when it previews a new one.
      for (const item of state.actions) if (item.status === "pending" || item.status === "conflict") item.status = "obsolete";
      mandate.revision++;
      state.actions.push({ ...action, revision: mandate.revision, id: "a" + mandate.revision, digest: "d" + mandate.revision,
        status: "pending", available: true, conflicts: [], payload: body.payload });
      return {};
    }
    const latest = state.actions.at(-1);
    expect(path).toBe(`/api/pa/actions/${latest.id}/decision`);
    Object.assign(latest, { status: "accepted", taskId, assignmentId: assignment.assignmentId });
    mandate.phase = "done";
    mandate.links.push({ taskId, assignmentId: assignment.assignmentId, state: "succeeded", phase: "done", resultGrant: "full",
      grantId: "result", grantVersion: 1, active: 1, toolId });
    return {};
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  const card = pa.getByRole("article", { name: "派发草稿" });
  await expect(card.getByText("检查恢复逻辑，只出报告")).toBeVisible();
  await expect(card.locator(`[title="${cwd}"]`)).toBeVisible();
  await expect(card.getByText("可能写入文件", { exact: true })).toBeVisible();
  await expect(card.getByRole("combobox")).toHaveValue("first");
  await card.getByText("更多信息", { exact: true }).click();
  await expect(card.getByText("/test/extra", { exact: true })).toBeVisible();
  await expect(card.getByText("普通项目中的派发可能进入项目复盘。已发送的内容无法收回。")).toBeVisible();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);

  await card.getByRole("button", { name: "确认派发" }).click();
  await expect(card.getByText("目录被占用", { exact: true })).toBeVisible();
  await expect(card.getByText(/目录正被其他任务使用/)).toBeVisible();
  await expect(card.getByRole("link", { name: "查看占用的任务" })).toHaveAttribute("href", new RegExp(`task=${taskId}`));
  await expect(card.getByRole("button", { name: "确认派发" })).toHaveCount(0);
  expect(sent[0].body).toMatchObject({ decision: "confirm", revision: 1, digest: "d1" });

  action.available = true;
  action.conflicts = [];
  await expect(card.getByText("目录已空闲，请重新预览后确认。")).toBeVisible(poll);
  await card.getByRole("button", { name: "修改" }).click();
  await card.getByRole("textbox", { name: "编辑指令" }).fill("检查重启恢复");
  await card.getByRole("button", { name: "保存修改" }).click();
  await expect(pa.getByText("草稿已被新版本替代")).toBeVisible();
  await expect(card.getByText("检查重启恢复", { exact: true })).toBeVisible();
  expect(sent[1].body).toMatchObject({ revision: 1, payload: { instruction: "检查重启恢复", resultGrant: "first" } });
  await card.getByRole("combobox").selectOption("full");
  await expect.poll(() => sent.length).toBe(3);
  expect(sent[2].body).toMatchObject({ revision: 2, payload: { instruction: "检查重启恢复", resultGrant: "full" } });
  await expect(card.getByRole("combobox")).toHaveValue("full");
  await card.getByRole("button", { name: "确认派发" }).click();
  await expect(card.getByRole("link", { name: "打开任务" })).toBeVisible();
  expect(sent[3]).toMatchObject({ path: "/api/pa/actions/a3/decision", body: { decision: "confirm", digest: "d3" } });
  await page.reload();
  await expect(card.getByRole("link", { name: "打开任务" })).toBeVisible();
  await expect(card.getByRole("button", { name: "确认派发" })).toHaveCount(0);
  await card.getByRole("link", { name: "打开任务" }).click();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}`));
});

assistant("删除来源后移除派生正文，未知提交按原请求重试", async ({ page, workstation }) => {
  const state = fixtureState();
  state.events.push({ id: "reply", type: "answer", status: "done", text: "已授权的原报告正文" });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return sent.length === 1 ? { abort: true } : {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await expect(pa.getByText("已授权的原报告正文")).toBeVisible();
  await box(page).fill("一条问题");
  await box(page).press("Enter");
  await expect(pa.getByRole("button", { name: "重试原请求" })).toBeVisible();
  await pa.getByRole("button", { name: "重试原请求" }).click();
  await expect(pa.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  expect(sent[0]).toEqual(sent[1]);
  state.events = [];
  await expect(pa.getByText("已授权的原报告正文")).toHaveCount(0, poll);
});

assistant("总结失败可重试，撤权派发可在委托详情中重新纳入并选择结果授权", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "待重新授权的任务");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const link = { taskId, assignmentId: assignment.assignmentId, state: "succeeded", phase: "done", resultGrant: "status",
    grantId: "g1", grantVersion: 2, active: 0, toolId };
  state.mandates.push({ id: "m1", title: "核对总结", revision: 2, status: "active", phase: "attention", links: [link] });
  state.events.push({ id: "notice1", seq: 37, type: "notice", status: "failed", mandateId: "m1", text: "未生成跟进总结" });
  const writes: any[] = [];
  await interceptPa(page, state, (path, body) => {
    writes.push({ path, body });
    if (path === "/api/pa/inputs") state.events[0].status = "done";
    else {
      expect(path).toBe("/api/pa/mandates/m1/links");
      Object.assign(link, { active: 1, grantId: "g2", grantVersion: 1, resultGrant: body.resultGrant });
    }
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const notice = region(page).locator("#pa-event-notice1");
  await expect(notice.getByText(/未生成跟进总结/)).toBeVisible();
  await notice.getByRole("button", { name: "重试" }).click();
  await expect(notice.getByRole("button", { name: "重试" })).toHaveCount(0);
  expect(writes[0]).toMatchObject({ path: "/api/pa/inputs", body: { retryOf: "notice1", retrySeq: 37 } });

  await mandateRow(page, "核对总结").click();
  const detail = rail(page).locator(".pa-detail");
  await expect(detail.getByText(/授权已撤回/)).toBeVisible();
  await detail.getByRole("button", { name: "纳入已有派发" }).click();
  await detail.getByLabel("选择派发").selectOption(assignment.assignmentId);
  await detail.getByLabel("结果授权").selectOption("full");
  await detail.getByPlaceholder("本次验收条件").fill("核对重启后的测试报告");
  await detail.getByRole("button", { name: "纳入", exact: true }).click();
  await expect(detail.getByRole("button", { name: "停止读取结果" })).toBeVisible();
  expect(writes[1]).toMatchObject({ path: "/api/pa/mandates/m1/links", body: {
    taskId, assignmentId: assignment.assignmentId, resultGrant: "full", revision: 2, acceptance: "核对重启后的测试报告",
  } });
  await detail.getByRole("button", { name: "停止读取结果" }).click();
  await expect.poll(() => writes.length).toBe(3);
  expect(writes[2]).toMatchObject({ path: "/api/pa/mandates/m1/links", body: {
    taskId, assignmentId: assignment.assignmentId, resultGrant: "status" } });
});

assistant("轮询撤权后移除旧派发草稿和未提交编辑内容", async ({ page, workstation }) => {
  const state = fixtureState();
  const mandate = { id: "m1", title: "研究材料", revision: 1, status: "active", phase: "attention", links: [] };
  state.mandates.push(mandate);
  const original = {
    id: "a1", mandateId: "m1", revision: 1, status: "pending", digest: "d1",
    payload: { kind: "project", projectId, tool: toolId, instruction: "原始私人资料", resultGrant: "first" },
  };
  state.actions.push(original);
  await interceptPa(page, state, () => { throw new Error("旧编辑不得提交"); });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  const card = pa.getByRole("article", { name: "派发草稿" });
  await card.getByRole("button", { name: "修改" }).click();
  await card.getByRole("textbox", { name: "编辑指令" }).fill("未提交的私人资料");
  // Another page revokes the grant: the server drops the draft and bumps the mandate.
  state.actions = [];
  mandate.revision = 2;
  await expect(card).toHaveCount(0, poll);
  await expect(pa.getByText("原始私人资料")).toHaveCount(0);
  await expect(pa.getByRole("textbox", { name: "编辑指令" })).toHaveCount(0);
  // A later generation never restores the previous editor's unsent body.
  state.actions = [{ ...original, revision: 2, payload: { ...original.payload, instruction: "新授权的材料" } }];
  await card.getByRole("button", { name: "修改" }).click(poll);
  await expect(card.getByRole("textbox", { name: "编辑指令" })).toHaveValue("新授权的材料");
});

assistant("模型接收方切换后提示，旧引用不延续，新消息发往新接收方", async ({ page, workstation }) => {
  const state = fixtureState();
  const oldRecipient = state.recipient;
  state.events.push({ id: "answer", type: "answer", status: "done", text: "旧接收方的受限材料" });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (body.recipient !== state.recipient) return { status: 409, json: { error: "接收方发生变化" } };
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pa.locator("#pa-event-answer").getByRole("button", { name: "引用" }).click();
  await expect(pa.getByRole("button", { name: /^移除：引用：旧接收方/ })).toBeVisible();
  await box(page).fill("仅供旧模型读取");
  const newRecipient = "b".repeat(64);
  state.recipient = newRecipient;
  state.model = "new-model";
  state.baseUrl = "https://new.example.invalid/v1";
  state.events = [];
  // Submitting from a page that still shows the old endpoint.
  await box(page).press("Enter");
  await expect(pa.getByText("接收方发生变化")).toBeVisible();
  await expect(pa.getByText(/PA 使用的模型已更换为 new-model/)).toBeVisible(poll);
  await expect(pa.getByText("旧接收方的受限材料")).toHaveCount(0);
  await expect(pa.getByRole("button", { name: /^移除：引用：/ })).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ recipient: oldRecipient, text: "仅供旧模型读取", referenceInputId: "answer" });
  await box(page).fill("发送给新的接收方");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ recipient: newRecipient, text: "发送给新的接收方", mode: "auto" });
  expect(sent[1]).not.toHaveProperty("referenceInputId");
});

assistant("接收方不同的轮询结果不会恢复旧的重试请求", async ({ page, workstation }) => {
  const state = fixtureState();
  const sent: any[] = [];
  await interceptPa(page, state, (_path, body) => { sent.push(body); return { abort: true }; });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await box(page).fill("等待核对的旧请求");
  await box(page).press("Enter");
  await expect(pa.getByRole("button", { name: "重试原请求" })).toBeVisible();
  state.recipient = "c".repeat(64);
  state.baseUrl = "https://different.example.invalid/v1";
  await expect(pa.getByText(/PA 使用的模型已更换/)).toBeVisible(poll);
  await expect(pa.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  expect(sent).toHaveLength(1);
});

assistant("PA 原生派发隐藏保留后台进程操作，普通派发保留入口", async ({ page, workstation, request }) => {
  const paTaskId = await createDeliveredTask(workstation.origin, request, "PA 派发已交付");
  const manualTaskId = await createDeliveredTask(workstation.origin, request, "普通派发已交付");
  const [paAssignment] = await taskAssignments(workstation.origin, request, paTaskId);
  const [manualAssignment] = await taskAssignments(workstation.origin, request, manualTaskId);
  using db = new DatabaseSync(workstation.databasePath);
  db.prepare("UPDATE assignments SET state='needs_check',pa_action_id=? WHERE id=?").run(randomUUID(), paAssignment.assignmentId);
  db.prepare("UPDATE assignments SET state='needs_check' WHERE id=?").run(manualAssignment.assignmentId);
  await page.goto(`${workstation.origin}/?task=${paTaskId}#assignment-${paAssignment.assignmentId}`);
  const pa = page.locator(`#assignment-${paAssignment.assignmentId}`);
  await expect(pa.getByRole("button", { name: "在本机确认已停止" })).toBeVisible();
  await expect(pa.getByRole("button", { name: "保留后台进程并释放会话" })).toHaveCount(0);
  await page.goto(`${workstation.origin}/?task=${manualTaskId}#assignment-${manualAssignment.assignmentId}`);
  const manual = page.locator(`#assignment-${manualAssignment.assignmentId}`);
  await expect(manual.getByRole("button", { name: "保留后台进程并释放会话" })).toBeVisible();
});

assistant("跨委托引用、同名项目 ID 及旧草稿提示", async ({ page, workstation }) => {
  const state = fixtureState();
  state.targets.push({ kind: "project", projectId: "other-project", name: "浏览器测试项目" });
  state.mandates.push(
    { id: "m1", title: "检查恢复 A", status: "active", phase: "running", revision: 1, links: [] },
    { id: "m2", title: "检查恢复 B", status: "active", phase: "attention", revision: 2, links: [] },
  );
  state.events.push({ id: "a-summary", type: "answer", status: "done", mandateId: "m1", text: "A 的获准结论" });
  const payload = { projectId, kind: "project", tool: toolId, instruction: "旧指令", resultGrant: "first" };
  state.actions.push(
    { id: "old", mandateId: "m2", revision: 1, status: "obsolete", digest: "old", payload },
    { id: "new", mandateId: "m2", revision: 2, status: "pending", digest: "new", payload: { ...payload, instruction: "当前指令" } },
  );
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (sent.length === 1) state.events.push({ id: "b-answer", type: "answer", status: "done", text: "独立转述" });
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pa.getByRole("button", { name: "设置" }).click();
  await expect(pa.getByRole("region", { name: "PA 设置" }).getByRole("checkbox", { name: /浏览器测试项目.*other-project/ })).toBeVisible();
  await pa.getByRole("region", { name: "PA 设置" }).getByRole("button", { name: "关闭" }).click();
  await expect(pa.getByText("草稿已被新版本替代")).toBeVisible();
  await expect(pa.getByRole("article", { name: "派发草稿" })).toHaveCount(1);
  await expect(pa.getByText("旧指令")).toHaveCount(0);

  await pa.locator("#pa-event-a-summary").getByRole("button", { name: "引用" }).click();
  await expect(pa.getByRole("button", { name: "移除：引用：A 的获准结论" })).toBeVisible();
  await box(page).fill("转述这条获准信息");
  await box(page).press("Enter");
  await expect(pa.getByText("独立转述")).toBeVisible();
  expect(sent[0]).toMatchObject({ mode: "auto", referenceInputId: "a-summary" });
  expect(sent[0]).not.toHaveProperty("mandateId");

  await pa.locator("#pa-event-b-answer").getByRole("button", { name: "引用" }).click();
  await mandateRow(page, "检查恢复 B").click();
  await box(page).fill("为 B 核对该转述");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: "m2", revision: 2, referenceInputId: "b-answer" });
});

// UI bug: page.jsx send() spreads the task reference only when
// `taskRef && target !== owner`. With no reply chip and an unowned task both are
// undefined, so an unbound @ reference is sent as plain `mode: "auto"` without
// taskId/assignmentId and the server can never locate the owning mandate.
assistant("@ 引用未纳入的任务时随消息发送引用，服务端定位委托后切换为回复", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "已经受理的派发");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const assignmentId = assignment.assignmentId;
  const mandate = { id: "m1", title: "已有事项", revision: 1, status: "active", phase: "attention",
    links: [{ taskId, assignmentId, active: 0, state: "needs_check", phase: "attention", resultGrant: "status", toolId }] };
  state.mandates.push(mandate);
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push(body);
    return body.mode === "auto" ? { json: { binding: { mandateId: mandate.id, revision: mandate.revision } } } : {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pickTask(page, "已经受理的派发");
  await box(page).fill("需要补测恢复");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ mode: "auto", taskId, assignmentId });
  await expect(pa.getByText("这项任务已归属一个委托，已切换为回复该委托。确认后再发送一次。")).toBeVisible();
  await expect(pa.getByRole("button", { name: "移除：回复：已有事项" })).toBeVisible();
  await expect(box(page)).toHaveValue("需要补测恢复");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: "m1", revision: 1 });
});

assistant("@ 选择已属于某个委托的任务时，输入框改为回复该委托", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "早先的派发");
  const [first] = await taskAssignments(workstation.origin, request, taskId);
  // The mandate follows an earlier dispatch, not the task's latest one.
  state.mandates.push({ id: "m1", title: "已有事项", revision: 2, status: "active", phase: "running", links: [
    { taskId, assignmentId: "older-" + first.assignmentId, active: 1, state: "running", phase: "running", resultGrant: "status", toolId }] });
  const sent: any[] = [];
  await interceptPa(page, state, (_path, body) => { sent.push(body); return {}; });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pickTask(page, "早先的派发");
  await expect(pa.getByRole("button", { name: "移除：回复：已有事项" })).toBeVisible();
  await expect(pa.getByText(/这个任务属于委托「已有事项」/)).toBeVisible();
  await box(page).fill("继续跟进");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ mode: "bound", mandateId: "m1", revision: 2, text: "继续跟进" });
  for (const key of ["taskId", "assignmentId"]) expect(sent[0]).not.toHaveProperty(key);
});

assistant("@ 引用已纳入委托的任务时直接回复该委托，回复其他委托时提示", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "已经受理的派发");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  state.mandates.push(
    { id: "m1", title: "已有事项", revision: 2, status: "active", phase: "attention", links: [
      { taskId, assignmentId: assignment.assignmentId, active: 1, state: "needs_check", phase: "attention", resultGrant: "status", toolId }] },
    { id: "m2", title: "另一件事", revision: 1, status: "active", phase: "running", links: [] },
  );
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await mandateRow(page, "另一件事").click();
  await pickTask(page, "已经受理的派发");
  await box(page).fill("混在一起的要求");
  await box(page).press("Enter");
  await expect(pa.getByText("引用的任务属于另一个委托。请移除引用，或改为回复那个委托。")).toBeVisible();
  expect(sent).toHaveLength(0);
  await pa.getByRole("button", { name: "移除：回复：另一件事" }).click();
  await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ mode: "bound", mandateId: "m1", revision: 2, text: "混在一起的要求" });
  for (const key of ["taskId", "assignmentId"]) expect(sent[0]).not.toHaveProperty(key);
});

assistant("回复委托后提示仍在执行的派发，回执链接定位到派发", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "已经受理的派发");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const assignmentId = assignment.assignmentId;
  const mandate = { id: "m1", title: "已有事项", revision: 2, status: "active", phase: "running", links: [
    { taskId, assignmentId, active: 1, state: "running", phase: "running", resultGrant: "first", toolId }] };
  state.mandates.push(mandate);
  await interceptPa(page, state, () => {
    mandate.revision++;
    return { json: { revision: mandate.revision, acceptedAssignments: [
      { taskId, assignmentId, state: "running", stopUrl: `/api/assignments/${assignmentId}/stop` },
      { taskId, assignmentId: "finished", state: "succeeded" },
    ] } };
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await mandateRow(page, "已有事项").click();
  await box(page).fill("顺便再检查一下日志");
  await box(page).press("Enter");
  const receipt = pa.getByRole("status", { name: "已受理派发回执" });
  await expect(receipt).toContainText("新消息不会停止已在执行的派发");
  const link = receipt.getByRole("link");
  await expect(link).toHaveCount(1);
  await expect(link).toHaveAttribute("href", `/?task=${taskId}#assignment-${assignmentId}`);
  await link.click();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}#assignment-${assignmentId}`));
});

assistant("模型未就绪仍可在右栏刷新状态，来源链接对应各自派发", async ({ page, workstation, request }) => {
  const state = fixtureState();
  state.ready = false;
  const taskId = await createDeliveredTask(workstation.origin, request, "源任务");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const item = {
    taskId, assignmentId: assignment.assignmentId, resultId: assignment.result.resultId,
    state: "needs_check", delivery: "delivered", background: "unknown", directoryHeld: true, sessionReleased: false,
  };
  state.mandates.push({ id: "m1", title: "后台跟进", status: "active", phase: "attention", revision: 2,
    links: [{ ...item, active: 1, phase: "attention", resultGrant: "status", toolId, taskTitle: "源任务" }] });
  state.events.push(
    { id: "a", type: "answer", status: "done", mandateId: "m1", text: "第一次总结", sourceRefs: [item] },
    { id: "b", type: "answer", status: "done", mandateId: "m1", text: "第二次总结", sourceRefs: [{ ...item, taskId: "other-task", assignmentId: "second", resultId: "second-result" }] },
  );
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return { json: { statusItems: [item] } };
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await expect(pa.getByText(/模型配置或凭据尚未就绪/)).toBeVisible();
  await expect(box(page)).toBeDisabled();
  await expect(pa.locator("#pa-event-a").getByRole("link", { name: "查看来源任务" })).toHaveAttribute("href", new RegExp(`task=${taskId}`));
  await expect(pa.locator("#pa-event-b").getByRole("link", { name: "查看来源任务" })).toHaveAttribute("href", /task=other-task/);
  await mandateRow(page, "后台跟进").click();
  const detail = rail(page).locator(".pa-detail");
  await detail.getByRole("button", { name: "刷新状态" }).click();
  await expect(detail.getByText("当前 · 待核对")).toBeVisible();
  expect(sent[0]).toMatchObject({ mode: "status", mandateId: "m1", revision: 2 });
  await pa.locator("#pa-event-a").getByRole("link", { name: "查看来源任务" }).click();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}.*#result-${item.resultId}`));
});

assistant("状态答复保留查询时间和来源入口，材料变化提示", async ({ page, workstation }) => {
  const state = fixtureState();
  state.events.push({ id: "answer", type: "answer", text: "仍在排队", status: "done", statusQuery: true,
    createdAt: "2026-01-01T10:00:00.000Z",
    sourceRefs: [{ kind: "status", taskId: "task", assignmentId: "old", observedState: "queued" }] });
  await interceptPa(page, state, () => { throw new Error("只读操作"); });
  await page.goto(`${workstation.origin}/?pa`);
  const answer = region(page).locator("#pa-event-answer");
  await expect(answer.getByText("状态为当时快照")).toBeVisible();
  await expect(answer.locator("time")).toHaveAttribute("datetime", "2026-01-01T10:00:00.000Z");
  await expect(answer.getByRole("link", { name: "查看来源任务" })).toHaveAttribute("href", /task=task/);
  state.events[0].evidenceChanged = true;
  await expect(answer.getByText("原始材料已变化，以下为历史答复。")).toBeVisible(poll);
});

assistant("只有跟进中的委托提供手动纳入，暂停和取消仍可查看派发", async ({ page, workstation }) => {
  const state = fixtureState();
  for (const status of ["paused", "cancelled", "active"]) {
    state.mandates.push({ id: status, title: "委托" + status, status, phase: status === "cancelled" ? "stopped" : "done", revision: 1, links: [
      { taskId: status, assignmentId: status, state: "succeeded", phase: "done", active: 1, resultGrant: "status", toolId, taskTitle: "任务" + status },
    ] });
  }
  await interceptPa(page, state, () => { throw new Error("不应写入"); });
  await page.goto(`${workstation.origin}/?pa`);
  await expect(following(page).getByRole("button", { name: /^委托paused/ })).toBeVisible();
  await expect(following(page).getByRole("button", { name: /^委托cancelled/ })).toHaveCount(0);
  await rail(page).getByRole("button", { name: /^已结束/ }).click();
  for (const status of ["paused", "cancelled", "active"]) {
    await mandateRow(page, "委托" + status).click();
    const detail = rail(page).locator(".pa-detail");
    await expect(detail.getByRole("link", { name: "任务" + status })).toBeVisible();
    await expect(detail.getByRole("button", { name: "纳入已有派发" })).toHaveCount(status === "active" ? 1 : 0);
  }
});

assistant("@ 引用任务查看状态只在本机读取，不随消息发出", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "本机进度任务");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return body.mode === "status" ? { json: { statusItems: [{ taskId, assignmentId: assignment.assignmentId, state: "succeeded" }] } } : {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pickTask(page, "本机进度任务");
  await pa.getByRole("button", { name: "查看状态" }).click();
  await expect(pa.getByText(/已交付（仅本机读取）/)).toBeVisible();
  expect(sent[0]).toMatchObject({ mode: "status", taskId, assignmentId: assignment.assignmentId });
  await pa.getByRole("button", { name: "移除任务引用" }).click();
  await expect(pa.getByText(/仅本机读取/)).toHaveCount(0);
  await box(page).fill("独立问题");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ mode: "auto", text: "独立问题" });
  for (const key of ["taskId", "assignmentId", "mandateId", "projectIds", "allowTasks"]) expect(sent[1]).not.toHaveProperty(key);
});

// UI bug: page.jsx passes `disabled={readOnly}` to Rail and readOnly includes
// `!data.enabled`, so with PA disabled (recoveryOnly) the deleted-task check
// buttons in rail.jsx are always disabled. The stop request also shows no receipt.
assistant("关闭 PA 仍能本机核对已删除任务的遗留占用", async ({ page, workstation }) => {
  await page.route(url => url.pathname === "/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), personalAgent: { enabled: false, recoveryOnly: true } } });
  });
  const deletedPaChecks = [{ taskId: "old", assignmentId: "past", canRequestStop: true, settlementKind: "shutdown_interrupted" }];
  await page.route("**/api/pa/events*", route => route.fulfill({ json: { enabled: false, mandates: [], deletedPaChecks } }));
  const stops: unknown[] = [];
  await page.route("**/api/assignments/past/stop", async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBeTruthy();
    expect(route.request().headers()["idempotency-key"]).toBeTruthy();
    stops.push(route.request().postDataJSON());
    await route.fulfill({ status: 202, json: { assignmentId: "past", taskId: "old" } });
  });
  await page.route("**/api/assignments/past/confirm-stopped", async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBeTruthy();
    expect(route.request().headers()["idempotency-key"]).toBeTruthy();
    expect(route.request().postDataJSON()).toEqual({ confirmedStopped: true, note: "已在本机核实" });
    deletedPaChecks.length = 0;
    await route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${workstation.origin}/?pa`);
  await expect(box(page)).toHaveCount(0);
  const checks = needsYou(page);
  await checks.getByRole("button", { name: "请求停止旧执行" }).click();
  await expect.poll(() => stops).toEqual([{}]);
  await checks.getByLabel("本机核对备注").fill("已在本机核实");
  await checks.getByRole("button", { name: "确认已停止并释放" }).click();
  await expect(page.getByText("已删除的任务仍占用目录")).toHaveCount(0, poll);
  expect(deletedPaChecks).toHaveLength(0);
});

assistant("续接卡展示原会话，确认只回传摘要，闲聊记录可在设置中清除", async ({ page, workstation }) => {
  const state = fixtureState();
  state.mandates.push({ id: "m", title: "重启补测", status: "active", phase: "attention", revision: 2, links: [] });
  state.events.push({ id: "i", type: "input", text: "已完成的独立问题", grantId: "g", grantVersion: 1, status: "consumed" });
  state.actions.push({
    id: "continue", mandateId: "m", revision: 2, status: "pending", digest: "frozen", available: true, statusContext: true,
    snapshot: { continuation: { sessionId: "dedicated-session" }, mode: "default" },
    payload: { projectId, kind: "project", taskId: "t", assignmentId: "a", tool: toolId, instruction: "补测重启", resultGrant: "first" },
  });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    if (path === "/api/pa/chat/clear") state.events = [];
    else state.actions = [];
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  const card = pa.getByRole("article", { name: "派发草稿" });
  await expect(card.locator(".pa-dispatch-title").getByText(/^续接/)).toBeVisible();
  await expect(card.getByText("草稿参考了当时的任务状态，进度可能已变化。")).toBeVisible();
  await card.getByText("更多信息", { exact: true }).click();
  await expect(card.getByText(/dedicated-session/)).toBeVisible();
  await card.getByRole("button", { name: "确认续接" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ path: "/api/pa/actions/continue/decision", body: { digest: "frozen", decision: "confirm" } });
  for (const key of ["sessionId", "payload", "taskId"]) expect(sent[0].body).not.toHaveProperty(key);
  await pa.getByRole("button", { name: "设置" }).click();
  const settings = pa.getByRole("region", { name: "PA 设置" });
  await settings.getByText("清除闲聊记录", { exact: true }).click();
  await settings.getByRole("button", { name: "确认清除" }).click();
  await expect(pa.getByText("已完成的独立问题")).toHaveCount(0);
  expect(sent[1]).toMatchObject({ path: "/api/pa/chat/clear" });
  expect(sent).toHaveLength(2);
  // The mandate created earlier is untouched.
  await expect(mandateRow(page, "重启补测")).toBeVisible();
});

function followUpFixture() {
  const state = {
    ...fixtureState(), followUp: true,
    attention: ["a1", "a2"].map((assignmentId, index) => ({
      id: "item-" + assignmentId, assignmentId, taskId: "task", mandateId: "m", reason: "gap",
      createdAt: "2026-01-01T10:00:00Z", transient: false, resultId: "report-" + assignmentId,
      eventId: "answer-" + assignmentId as string | undefined, canRetest: index === 0, retryOf: undefined as string | undefined,
    })) as any[],
  };
  state.mandates.push({ id: "m", title: "检查重启恢复", revision: 3, status: "active", phase: "attention",
    links: state.attention.map(item => ({ ...item, resultGrant: "full", active: 1, state: "succeeded", phase: "attention", toolId })) });
  for (const item of state.attention) state.events.push({
    id: item.eventId, type: "answer", status: "done", mandateId: "m", text: "缺少重启后首次写入验证 " + item.assignmentId,
  });
  return state;
}

assistant("B01 补测引用获准总结，只发送补测来源和委托版本", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    return { json: { revision: 4 } };
  });
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await pa.getByRole("button", { name: /^跟进/ }).click();
  const attention = needsYou(page);
  await expect(attention.getByText("验收缺项 · 2 项")).toBeVisible();
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(1);
  expect(await attention.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  await attention.getByRole("button", { name: "准备补测" }).click();
  await expect(box(page)).toHaveValue("请根据本次核对结果准备补测草稿");
  await expect(pa.getByRole("button", { name: "移除：补测：检查重启恢复" })).toBeVisible();
  expect(sent).toHaveLength(0);
  await box(page).fill("仅补测首次写入");
  await box(page).press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].path).toBe("/api/pa/inputs");
  expect(sent[0].body).toMatchObject({
    mode: "bound", mandateId: "m", revision: 3, referenceInputId: "answer-a1", retestAttentionId: "item-a1", text: "仅补测首次写入",
  });
  for (const key of ["taskId", "assignmentId", "replaceEarlier", "projectIds", "allowTasks"]) expect(sent[0].body).not.toHaveProperty(key);
  await expect(pa.getByRole("button", { name: /^移除：补测：/ })).toHaveCount(0);
});

// UI gap: prepareRetest in page.jsx overwrites the composer draft and cancelling
// clears it instead of restoring; there is no client-side check that the retest
// source is still current, so send stays enabled after the attention is
// dismissed or the mandate revision changes.
assistant("B01/B05 准备补测保留原草稿，补测来源失效后保留编辑且禁止发送", async ({ page, workstation }) => {
  const state = followUpFixture();
  await interceptPa(page, state, (_path, body) => {
    state.attention = state.attention.filter(item => !body.ids?.includes(item.id));
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await box(page).fill("原稿");
  await needsYou(page).getByRole("button", { name: "准备补测" }).first().click();
  await expect(box(page)).toHaveValue("请根据本次核对结果准备补测草稿");
  await box(page).fill("正在编辑的补测内容");
  state.mandates[0].revision++;
  await expect(pa.getByText(/补测来源或委托版本已变化/)).toBeVisible(poll);
  await expect(box(page)).toHaveValue("正在编辑的补测内容");
  await expect(pa.getByRole("button", { name: "发送", exact: true })).toBeDisabled();
  await pa.getByRole("button", { name: /^移除：补测/ }).click();
  await expect(box(page)).toHaveValue("原稿");
});

assistant("B01 补测发送后恢复原草稿", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    return { json: { revision: state.mandates[0].revision + 1 } };
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = region(page);
  await box(page).fill("还没发的普通草稿");
  await needsYou(page).getByRole("button", { name: "准备补测" }).first().click();
  await box(page).fill("仅补测首次写入");
  await pa.getByRole("button", { name: "发送", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].body).toMatchObject({ mode: "bound", mandateId: "m", referenceInputId: "answer-a1", retestAttentionId: "item-a1", text: "仅补测首次写入" });
  await expect(box(page)).toHaveValue("还没发的普通草稿");
});

assistant("B05 合并提醒整组处理时提交该组全部 ID", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = state.attention.filter(item => !body.ids.includes(item.id));
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const section = needsYou(page);
  await expect(section.getByText("验收缺项 · 2 项")).toBeVisible();
  await expect(section.getByText("缺少重启后首次写入验证 a2")).toBeVisible();
  await expect(section.getByRole("link", { name: /查看原结果/ }).first()).toHaveAttribute("href", /#result-report-a1$/);
  await section.getByRole("button", { name: "全部已处理", exact: true }).click();
  await expect(section).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: "/api/pa/attention/dismiss", body: { ids: ["item-a1", "item-a2"] } });
});

assistant("B02 暂不可用和总结失败分组处理，关闭主动跟进隐藏待处理区", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.ready = false;
  Object.assign(state.attention[0], { reason: "model_unavailable", transient: true, eventId: undefined, canRetest: false });
  Object.assign(state.attention[1], { reason: "summary_failed", transient: true, eventId: undefined, retryOf: "notice" });
  state.events.push({ id: "notice", type: "notice", status: "failed", mandateId: "m", text: "未能生成总结" });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = state.attention.filter(item => !body.ids?.includes(item.id));
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const attention = needsYou(page);
  const unavailable = attention.locator("li").filter({ hasText: "模型未就绪，暂无法总结" });
  const failed = attention.locator("li").filter({ hasText: "总结失败" });
  await expect(failed.getByRole("button", { name: "重试" })).toBeDisabled();
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(0);
  await unavailable.getByRole("button", { name: "忽略本次", exact: true }).click();
  expect(sent[0].body.ids).toEqual(["item-a1"]);
  await expect(unavailable).toHaveCount(0);
  state.ready = true;
  await expect(failed.getByRole("button", { name: "重试" })).toBeEnabled(poll);
  await failed.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ path: "/api/pa/inputs", body: { retryOf: "notice" } });
  state.followUp = false;
  await expect(attention).toHaveCount(0, poll);
});

assistant("B02b 同委托两次总结失败，按派发显示原因且重试只更新对应项", async ({ page, workstation }) => {
  const state = followUpFixture();
  for (const item of state.attention) {
    const id = item.assignmentId;
    Object.assign(item, { reason: "summary_failed", transient: true, canRetest: false, eventId: "error-" + id, retryOf: "notice-" + id });
    state.events.push(
      { id: item.retryOf, seq: id === "a1" ? 41 : 45, type: "notice", status: "failed", mandateId: "m", text: "等待核对" },
      { id: item.eventId, type: "notice", status: "done", mandateId: "m", text: id === "a1" ? "PA 总结缺少核对说明" : "模型请求未完成" },
    );
  }
  const retries: any[] = [];
  await interceptPa(page, state, (_path, body) => { retries.push(body); return {}; });
  await page.goto(`${workstation.origin}/?pa`);
  const attention = needsYou(page);
  await expect(attention).toContainText("PA 总结缺少核对说明");
  await expect(attention).toContainText("模型请求未完成");
  await expect(attention.getByRole("button", { name: "重试" })).toHaveCount(2);
  await attention.locator(".pa-attention-item").filter({ hasText: "PA 总结缺少核对说明" }).getByRole("button", { name: "重试" }).click();
  await expect.poll(() => retries.length).toBe(1);
  expect(retries[0]).toMatchObject({ retryOf: "notice-a1", retrySeq: 41 });
});

assistant("B05 同委托新停滞加入后，忽略旧项只发送该项 ID", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.events = [];
  state.attention = state.attention.map(item => ({ ...item, reason: "stalled", transient: true, canRetest: false, eventId: undefined }));
  const sent: string[][] = [];
  await interceptPa(page, state, (_path, body) => { sent.push(body.ids); return {}; });
  await page.goto(`${workstation.origin}/?pa`);
  await needsYou(page).locator(".pa-attention-item").first().getByRole("button", { name: "忽略本次" }).click();
  await expect.poll(() => sent).toEqual([["item-a1"]]);
});

assistant("B03 仅对无法判断进展的执行显示提示", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.attention = [];
  state.mandates[0].links = [
    { assignmentId: "waiting", taskId: "task", active: 1, resultGrant: "status", state: "running", phase: "running", toolId, taskTitle: "等待" },
    { assignmentId: "unknown", taskId: "task", active: 1, resultGrant: "status", state: "running", phase: "running", toolId, taskTitle: "未知", progressUnknown: true },
  ];
  await interceptPa(page, state, () => ({}));
  await page.goto(`${workstation.origin}/?pa`);
  await mandateRow(page, "检查重启恢复").click();
  await expect(rail(page).getByText(/暂无法判断/)).toHaveCount(1);
});

assistant("B04 无进展提醒只允许忽略本次，恢复后消失，再次停滞可独立忽略", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.ready = false;
  state.events = [];
  const stalled = {
    ...state.attention[0], reason: "stalled", transient: true, eventId: undefined, resultId: undefined,
    canRetest: false, lastProgressAt: "2026-01-01T09:40:00Z", waitedMs: 20 * 60_000,
  };
  state.attention = [stalled];
  state.mandates[0].links = [{ ...stalled, state: "running", phase: "attention", active: 1, resultGrant: "status", toolId }];
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = [];
    return {};
  });
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto(`${workstation.origin}/?pa`);
  await region(page).getByRole("button", { name: /^跟进/ }).click();
  const attention = needsYou(page);
  const item = attention.locator("li").filter({ hasText: "长时间没有进展" });
  await expect(item).toContainText("检查重启恢复");
  await expect(item.getByRole("button", { name: "忽略本次" })).toBeEnabled();
  await expect(item.locator(".pa-actions").getByRole("button")).toHaveCount(1);
  expect(await attention.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  state.attention = [];
  await expect(attention).toHaveCount(0, poll);
  state.attention = [{ ...stalled, id: "again", lastProgressAt: "2026-01-01T10:02:00Z" }];
  await attention.getByRole("button", { name: "忽略本次" }).click(poll);
  await expect(attention).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: "/api/pa/attention/dismiss", body: { ids: ["again"] } });
});

assistant("B04 无进展提醒展示最后进展时间和等待时长", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.events = [];
  state.attention = [{ ...state.attention[0], reason: "stalled", transient: true, canRetest: false, eventId: undefined,
    lastProgressAt: "2026-01-01T09:40:00Z", waitedMs: 20 * 60_000 }];
  await interceptPa(page, state, () => ({}));
  await page.goto(`${workstation.origin}/?pa`);
  const attention = needsYou(page);
  await expect(attention.locator("time")).toHaveAttribute("datetime", "2026-01-01T09:40:00Z");
  await expect(attention).toContainText("已等待 20 分钟");
});
