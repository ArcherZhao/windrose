import { expect, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test, projectId, toolId } from "./fixtures.ts";
import { createDeliveredTask, input, send, taskAssignments } from "./helpers.ts";

const assistant = test.extend({ assistantEnabled: true });
const assistantId = "@windrose-assistant";

function fixtureState() {
  return {
    enabled: true, ready: true, recipient: "a".repeat(64), model: "fixture-model", baseUrl: "https://example.invalid/v1",
    targets: [{ kind: "assistant", projectId: assistantId, name: "个人助理" },
      { kind: "project", projectId, name: "浏览器测试项目" }],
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

assistant("独立问答、绑定委托及失败重试使用明确的输入范围", async ({ page, workstation }) => {
  const state = fixtureState();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (sent.length === 1) {
      state.events.push({ id: "input1", type: "input", status: "consumed", text: body.text },
        { id: "answer1", type: "answer", text: "现在有一项待处理工作" });
      state.mandates.push({ id: "m1", title: "检查恢复逻辑", status: "active", revision: 2, links: [] });
    } else if (sent.length === 2) {
      state.events.push({ id: "input2", mandateId: "m1", type: "input", status: "failed", text: body.text });
    } else state.events[2].status = "consumed";
    return {};
  });
  await page.goto(`${workstation.origin}/?new`);
  await page.getByRole("link", { name: "交给 PA", exact: true }).click();
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await pa.getByLabel("输入方式").selectOption("question");
  await pa.getByRole("textbox", { name: "消息" }).fill("今天还有哪些待办？");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByText("现在有一项待处理工作")).toBeVisible();
  expect(sent[0]).toMatchObject({ recipient: state.recipient, mode: "question", text: "今天还有哪些待办？", projectIds: [], allowTasks: false });
  expect(sent[0]).not.toHaveProperty("mandateId");
  await pa.getByRole("button", { name: "回复委托", exact: true }).click();
  await expect(pa.getByLabel("目标委托")).toHaveValue("m1");
  await pa.getByRole("textbox", { name: "消息" }).fill("只看重启测试");
  await pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" }).check();
  await pa.getByRole("checkbox", { name: "任务列表与执行状态" }).check();
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByText("处理失败", { exact: true })).toBeVisible();
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: "m1", revision: 2, projectIds: [projectId], allowTasks: true });
  await pa.getByRole("button", { name: "重试处理" }).click();
  await expect(pa.getByRole("button", { name: "重试处理" })).toHaveCount(0);
  expect(sent[2]).toMatchObject({ retryOf: "input2" });
});

assistant("窄屏完整确认卡、冲突后生成新预览及回流入口", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "原任务测试");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const mandate = { id: "m1", title: "检查恢复逻辑", status: "active", revision: 1, links: [] as any[] };
  state.mandates.push(mandate);
  const snapshot = {
    workstationUuid: randomUUID(), targetKind: "project", targetId: projectId, toolId, mode: "default", modeSource: "configured",
    workspace: { primary: { cwd: "/test/workspace/" + "directory-".repeat(15), identity: "directory-1" },
      additional: [{ cwd: "/test/extra", identity: "directory-2" }] },
    readOnly: false,
  };
  const action = {
    id: "a1", mandateId: "m1", revision: 1, status: "pending", digest: "d1", available: false, conflicts: [] as any[],
    payload: { projectId, kind: "project", tool: toolId, mode: "default", instruction: "检查恢复逻辑，只出报告", resultGrant: "status" },
    snapshot,
  };
  state.actions.push(action);
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    if (path.endsWith("/a1/decision")) {
      action.status = "conflict";
      action.conflicts = [{ taskId, assignmentId: assignment.assignmentId, kind: "manual" }];
      return { status: 409, json: { error: "目录暂被占用" } };
    }
    if (path.endsWith("/a1/preview")) {
      mandate.revision = 2;
      state.actions.push({ ...action, revision: 2, id: "a2", digest: "d2", status: "pending", payload: body.payload });
      return {};
    }
    expect(path).toBe("/api/pa/actions/a2/decision");
    state.actions[1].status = "accepted";
    state.actions[1].taskId = taskId;
    state.actions[1].assignmentId = assignment.assignmentId;
    mandate.links.push({ taskId, assignmentId: assignment.assignmentId, state: "succeeded", resultGrant: "full", grantId: "result", grantVersion: 1 });
    return {};
  });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(`${workstation.origin}/?pa`);
  const card = page.getByRole("article", { name: "派发确认卡" }).first();
  await expect(card.getByText(snapshot.workspace.primary.cwd, { exact: true })).toBeVisible();
  await expect(card.getByText("/test/extra", { exact: true })).toBeVisible();
  await expect(card.getByText("可能写入目录内文件")).toBeVisible();
  await expect(card.getByText("检查恢复逻辑，只出报告")).toBeVisible();
  await expect(card.getByText("普通项目中的派发可能进入已有项目复盘。撤回授权无法撤回已发送的内容。")).toBeVisible();
  expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  await card.getByRole("button", { name: "确认派发" }).click();
  await expect(card.getByText("目录占用冲突", { exact: true })).toBeVisible();
  await expect(card.getByRole("link", { name: "查看冲突的普通派发" }))
    .toHaveAttribute("href", `/?task=${taskId}#assignment-${assignment.assignmentId}`);
  await expect(card.getByRole("button", { name: "确认派发" })).toHaveCount(0);
  expect(sent[0].body).toMatchObject({ decision: "confirm", revision: 1, digest: "d1" });
  action.available = true;
  action.conflicts = [];
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(card.getByText("目录已空闲，请重新预览、核对并确认。")).toBeVisible();
  await expect(card.getByRole("button", { name: "确认派发" })).toHaveCount(0);
  await card.getByRole("button", { name: "编辑与结果授权" }).click();
  await card.getByRole("textbox", { name: "编辑指令" }).fill("检查重启恢复");
  await card.getByRole("combobox", { name: /本次结果授权/ }).selectOption("full");
  await card.getByRole("button", { name: "生成新预览" }).click();
  const second = page.getByRole("article", { name: "派发确认卡" }).nth(1);
  await expect(second.getByText("检查重启恢复")).toBeVisible();
  expect(sent[1].body).toMatchObject({ revision: 1, payload: { resultGrant: "full", instruction: "检查重启恢复" } });
  await second.getByRole("button", { name: "确认派发" }).click();
  await expect(second.getByRole("link", { name: "查看原任务、审批或停止" })).toBeVisible();
  expect(sent[2].body).toMatchObject({ decision: "confirm", digest: "d2" });
  await page.getByText("纳入已手动发出的派发或重新授权").click();
  await page.getByLabel("派发 ID", { exact: true }).filter({ visible: true }).fill(assignment.assignmentId);
  await expect(page.getByRole("button", { name: "纳入本委托" })).toBeEnabled();
  await page.reload();
  await expect(second.getByRole("link", { name: "查看原任务、审批或停止" })).toBeVisible();
  await expect(second.getByRole("button", { name: "确认派发" })).toHaveCount(0);
  await second.getByRole("link", { name: "查看原任务、审批或停止" }).click();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}`));
});

assistant("删除来源后移除派生正文，未知提交按原请求重试", async ({ page, workstation }) => {
  const state = fixtureState();
  state.events.push({ id: "reply", type: "answer", text: "已授权的原报告正文" });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return sent.length === 1 ? { abort: true } : {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  await expect(page.getByText("已授权的原报告正文")).toBeVisible();
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await pa.getByRole("textbox", { name: "消息" }).fill("一条问题");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByRole("button", { name: "重试原请求" })).toBeVisible();
  await pa.getByRole("button", { name: "重试原请求" }).click();
  await expect(pa.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  expect(sent[0]).toEqual(sent[1]);
  state.events = [];
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByText("已授权的原报告正文")).toHaveCount(0);
});

assistant("总结失败可重试，撤权派发可以重新选择结果授权", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "待重新授权的任务");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const link = { taskId, assignmentId: assignment.assignmentId, state: "succeeded", resultGrant: "status", grantId: "g1", grantVersion: 2, active: 0 };
  state.mandates.push({ id: "m1", title: "核对总结", revision: 2, status: "active", links: [link] });
  state.events.push({ id: "notice1", seq: 37, type: "notice", status: "failed", mandateId: "m1", text: "未生成跟进总结" });
  const writes: any[] = [];
  await interceptPa(page, state, (path, body) => {
    writes.push({ path, body });
    if (path === "/api/pa/inputs") state.events[0].status = "done";
    else {
      expect(path).toBe("/api/pa/mandates/m1/links");
      link.active = 1;
      link.grantId = "g2";
      link.grantVersion = 1;
      link.resultGrant = body.resultGrant;
    }
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const notice = page.getByRole("article", { name: "跟进通知" });
  await expect(notice.getByText("未生成跟进总结")).toBeVisible();
  await notice.getByRole("button", { name: "重试处理" }).click();
  await expect(notice.getByRole("button", { name: "重试处理" })).toHaveCount(0);
  expect(writes[0]).toMatchObject({ path: "/api/pa/inputs", body: { retryOf: "notice1", retrySeq: 37 } });
  const mandate = page.getByRole("article", { name: "委托 核对总结" });
  await expect(mandate.getByText("授权已撤回", { exact: false })).toBeVisible();
  await mandate.getByText("纳入已手动发出的派发或重新授权", { exact: true }).click();
  await mandate.getByLabel("选择派发").selectOption(assignment.assignmentId);
  await mandate.getByRole("combobox", { name: /本次结果授权/ }).selectOption("full");
  await mandate.getByRole("textbox", { name: "本次验收条件" }).fill("核对重启后的测试报告");
  await mandate.getByRole("button", { name: "纳入本委托" }).click();
  await expect(mandate.getByRole("button", { name: "撤回授权" })).toBeVisible();
  expect(writes[1]).toMatchObject({ path: "/api/pa/mandates/m1/links", body: {
    taskId, assignmentId: assignment.assignmentId, resultGrant: "full", revision: 2, acceptance: "核对重启后的测试报告",
  } });
});

assistant("轮询撤权后移除旧确认卡和未提交编辑内容", async ({ page, workstation }) => {
  const state = fixtureState();
  const mandate = { id: "m1", title: "研究材料", revision: 1, status: "active", links: [] };
  state.mandates.push(mandate);
  state.actions.push({
    id: "a1", mandateId: "m1", revision: 1, status: "pending", digest: "d1",
    payload: { kind: "project", projectId, tool: toolId, instruction: "原始私人资料", resultGrant: "status" },
  });
  await interceptPa(page, state, () => { throw new Error("旧编辑不得提交"); });
  await page.goto(`${workstation.origin}/?pa`);
  const card = page.getByRole("article", { name: "派发确认卡" });
  await card.getByRole("button", { name: "编辑与结果授权" }).click();
  await card.getByRole("textbox", { name: "编辑指令" }).fill("未提交的私人资料");
  // Another page may change the response while the local editor is still open.
  state.actions[0].status = "revoked";
  mandate.revision = 2;
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("原始私人资料")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "编辑指令" })).toHaveCount(0);
  // A later generation never restores the previous editor's unsent body.
  state.actions = [{ ...state.actions[0], status: "pending", revision: 2, payload: { ...state.actions[0].payload, instruction: "新授权的材料" } }];
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await card.getByRole("button", { name: "编辑与结果授权" }).click();
  await expect(card.getByRole("textbox", { name: "编辑指令" })).toHaveValue("新授权的材料");
});

assistant("模型接收方切换时冻结旧页面，重开后才可重新发送", async ({ page, workstation }) => {
  const state = fixtureState();
  const oldRecipient = state.recipient;
  state.events.push({ id: "answer", type: "answer", text: "旧接收方的受限材料" });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (body.recipient !== state.recipient) return { status: 409, json: { error: "接收方发生变化" } };
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await expect(pa.getByText("旧接收方的受限材料")).toBeVisible();
  await pa.getByRole("textbox", { name: "消息" }).fill("仅供旧模型读取");
  await pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" }).check();
  const newRecipient = "b".repeat(64);
  state.recipient = newRecipient;
  state.model = "new-model";
  state.baseUrl = "https://new.example.invalid/v1";
  state.events = [];
  // Simulate submitting from a page that still shows the old endpoint.
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByText(/PA 材料接收方已变化/)).toBeVisible();
  await expect(pa.getByRole("textbox", { name: "消息" })).toHaveCount(0);
  await expect(pa.getByText("旧接收方的受限材料")).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ recipient: oldRecipient, text: "仅供旧模型读取", projectIds: [projectId] });
  await pa.getByRole("button", { name: "重新打开 PA" }).click();
  await expect(pa.getByText(/new-model/)).toBeVisible();
  await expect(pa.getByRole("textbox", { name: "消息" })).toHaveValue("");
  await expect(pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" })).not.toBeChecked();
  await pa.getByRole("textbox", { name: "消息" }).fill("发送给新的接收方");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ recipient: newRecipient, text: "发送给新的接收方", projectIds: [] });
});

assistant("接收方不同的轮询结果不会恢复旧草稿和旧重试请求", async ({ page, workstation }) => {
  const state = fixtureState();
  const sent: any[] = [];
  await interceptPa(page, state, (_path, body) => { sent.push(body); return { abort: true }; });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await pa.getByRole("textbox", { name: "消息" }).fill("等待核对的旧请求");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByRole("button", { name: "重试原请求" })).toBeVisible();
  state.recipient = "c".repeat(64);
  state.baseUrl = "https://different.example.invalid/v1";
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(pa.getByText(/PA 材料接收方已变化/)).toBeVisible();
  await expect(pa.getByRole("button", { name: "重试原请求" })).toHaveCount(0);
  await expect(pa.getByRole("textbox", { name: "消息" })).toHaveCount(0);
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

assistant("独立问答与跨委托引用、同名项目 ID 及旧草稿提示", async ({ page, workstation }) => {
  const state = fixtureState();
  state.targets.push({ kind: "project", projectId: "other-project", name: "浏览器测试项目" });
  state.mandates.push(
    { id: "m1", title: "检查恢复", status: "active", revision: 1, links: [] },
    { id: "m2", title: "检查恢复", status: "active", revision: 2, links: [] },
  );
  state.events.push({ id: "a-summary", type: "answer", status: "done", mandateId: "m1", text: "A 的获准结论" });
  const payload = { projectId, kind: "project", tool: toolId, instruction: "旧指令", resultGrant: "status" };
  state.actions.push(
    { id: "old", mandateId: "m2", revision: 1, status: "obsolete", digest: "old", payload },
    { id: "new", mandateId: "m2", revision: 2, status: "pending", digest: "new", payload: { ...payload, instruction: "当前指令" } },
  );
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (body.mode === "question") state.events.push({ id: "b-answer", type: "answer", status: "done", text: "独立转述" });
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await expect(pa.getByRole("checkbox", { name: /浏览器测试项目.*other-project/ })).toBeVisible();
  const old = pa.getByRole("article", { name: "派发确认卡" }).filter({ hasText: "旧指令" });
  await expect(old.getByText("已有更新草稿，请在当前草稿中编辑。")).toBeVisible();
  await expect(old.getByRole("button", { name: "按原参数重新预览" })).toHaveCount(0);
  await pa.getByRole("article", { name: "PA", exact: true }).filter({ hasText: "A 的获准结论" })
    .getByRole("button", { name: "引用此条" }).click();
  await expect(pa.getByLabel("输入方式")).toHaveValue("question");
  await pa.getByRole("button", { name: "查看引用的消息" }).click();
  await expect(pa.getByRole("article", { name: "PA", exact: true }).filter({ hasText: "A 的获准结论" })).toBeFocused();
  await pa.getByRole("textbox", { name: "消息" }).fill("转述这条获准信息");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByText("独立转述")).toBeVisible();
  expect(sent[0]).toMatchObject({ mode: "question", referenceInputId: "a-summary" });
  await pa.getByRole("article", { name: "PA", exact: true }).filter({ hasText: "独立转述" })
    .getByRole("button", { name: "引用此条" }).click();
  await pa.getByLabel("输入方式").selectOption("bound");
  await pa.getByLabel("目标委托").selectOption("m2");
  await pa.getByRole("textbox", { name: "消息" }).fill("为 B 核对该转述");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: "m2", revision: 2, referenceInputId: "b-answer" });
});

assistant("唯一引用只定位委托，用户再次绑定后提交，回执指向已受理派发", async ({ page, workstation, request }) => {
  const state = fixtureState();
  const taskId = await createDeliveredTask(workstation.origin, request, "已经受理的派发");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const assignmentId = assignment.assignmentId;
  const mandate = { id: "m1", title: "已有事项", revision: 1, status: "active", links: [
    { taskId, assignmentId, active: 1, state: "needs_check", resultId: assignment.result.resultId, delivery: "delivered", background: "unknown", directoryHeld: true, sessionReleased: false },
  ] };
  state.mandates.push(mandate);
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    if (body.mode === "auto") return { json: { binding: { mandateId: mandate.id, revision: mandate.revision } } };
    mandate.revision++;
    return { json: { revision: mandate.revision, acceptedAssignments: [{ taskId, assignmentId, stopUrl: `/api/assignments/${assignmentId}/stop` }] } };
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" }).check();
  await pa.getByRole("checkbox", { name: "任务列表与执行状态" }).check();
  await pa.getByText("指定已有任务或派发引用", { exact: true }).click();
  await pa.getByLabel("任务 ID", { exact: true }).fill(taskId);
  await pa.getByLabel("派发 ID", { exact: true }).fill(assignmentId);
  await pa.getByRole("textbox", { name: "消息" }).fill("需要补测恢复");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect(pa.getByText("已定位关联委托，请核对目标后再次提交消息。")).toBeVisible();
  await expect(pa.getByLabel("目标委托")).toHaveValue(mandate.id);
  await expect(pa.getByRole("textbox", { name: "消息" })).toHaveValue("需要补测恢复");
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ mode: "auto", taskId, assignmentId });
  mandate.revision++;
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(pa.getByText(/委托版本已变化/)).toBeVisible();
  await expect(pa.getByRole("button", { name: "发送给 PA" })).toBeDisabled();
  await pa.getByRole("button", { name: "选择当前版本" }).click();
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  const accepted = pa.getByRole("region", { name: "已受理派发回执" });
  const link = accepted.getByRole("link", { name: /查看已受理派发、审批或停止/ });
  await expect(link).toHaveAttribute("href", `/?task=${taskId}#assignment-${assignmentId}`);
  expect(sent[1]).toMatchObject({ mode: "bound", mandateId: mandate.id, revision: 2 });
  await link.click();
  await expect(page).toHaveURL(new RegExp(`task=${taskId}#assignment-${assignmentId}`));
});

assistant("模型未就绪仍可直接查询状态，结果链接区分不同派发及后台异常", async ({ page, workstation, request }) => {
  const state = fixtureState();
  state.ready = false;
  const taskId = await createDeliveredTask(workstation.origin, request, "源任务");
  const [assignment] = await taskAssignments(workstation.origin, request, taskId);
  const item = {
    taskId, assignmentId: assignment.assignmentId, resultId: assignment.result.resultId,
    state: "needs_check", delivery: "delivered", background: "unknown", directoryHeld: true, sessionReleased: false,
  };
  state.mandates.push({ id: "m1", title: "后台跟进", status: "active", revision: 2, links: [{ ...item, active: 1 }] });
  state.events.push(
    { id: "a", type: "answer", status: "done", mandateId: "m1", text: "第一次总结", sourceRefs: [item] },
    { id: "b", type: "answer", status: "done", mandateId: "m1", text: "第二次总结", sourceRefs: [{ ...item, assignmentId: "second", resultId: "second-result" }] },
  );
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    sent.push(body);
    return { json: { statusItems: [item] } };
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  await pa.getByLabel("输入方式").selectOption("status");
  await pa.getByLabel("目标委托").selectOption("m1");
  await pa.getByRole("button", { name: "查询状态" }).click();
  const receipt = pa.getByRole("region", { name: "任务状态查询结果" });
  await expect(receipt.getByText("后台停止情况待核对")).toBeVisible();
  await expect(receipt.getByText("会话未释放 · 目录仍占用")).toBeVisible();
  expect(sent[0]).toMatchObject({ mode: "status", mandateId: "m1", revision: 2 });
  await expect(pa.getByRole("article", { name: "PA", exact: true }).filter({ hasText: "第一次总结" })
    .getByRole("link", { name: "查看原结果" })).toHaveAttribute("href", `/?task=${taskId}#result-${item.resultId}`);
  await expect(pa.getByRole("article", { name: "PA", exact: true }).filter({ hasText: "第二次总结" })
    .getByRole("link", { name: "查看原结果" })).toHaveAttribute("href", `/?task=${taskId}#result-second-result`);
  state.mandates[0].links[0].active = 0;
  state.events = [];
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(receipt.getByText("暂无可查看的关联派发。")).toBeVisible();
  await expect(pa.getByText("第一次总结")).toHaveCount(0);
});

assistant("本机查询的项目、任务和委托选择不转授给模型", async ({ page, workstation }) => {
  const state = fixtureState();
  state.mandates.push({ id: "local", title: "本地进度", status: "active", revision: 1, links: [] });
  const sent: any[] = [];
  await interceptPa(page, state, (_, body) => { sent.push(body); return {}; });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const mode = pa.getByLabel("输入方式");
  await mode.selectOption("status");
  await pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" }).check();
  await pa.getByRole("checkbox", { name: "任务列表与执行状态" }).check();
  await pa.getByLabel("任务 ID", { exact: true }).fill("private-task");
  await pa.getByLabel("派发 ID", { exact: true }).fill("private-assignment");
  await pa.getByLabel("目标委托").selectOption("local");
  await mode.selectOption("bound");
  await expect(pa.getByLabel("目标委托")).toHaveValue("");
  await mode.selectOption("question");
  await pa.getByRole("textbox", { name: "消息" }).fill("独立问题");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ mode: "question", projectIds: [], allowTasks: false });
  for (const key of ["taskId", "assignmentId", "mandateId"]) expect(sent[0]).not.toHaveProperty(key);
  await mode.selectOption("status");
  await expect(pa.getByLabel("目标委托")).toHaveValue("local");
  await pa.getByLabel("目标委托").selectOption("");
  await expect(pa.getByLabel("任务 ID", { exact: true })).toHaveValue("private-task");
});

assistant("关闭 PA 仍能本机核对已删除任务的遗留占用", async ({ page, workstation }) => {
  await page.route(url => url.pathname === "/api/bootstrap", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), personalAgent: { enabled: false, recoveryOnly: true } } });
  });
  const deletedPaChecks = [{ taskId: "old", assignmentId: "past", canRequestStop: true, settlementKind: "shutdown_interrupted" }];
  await page.route("**/api/pa/events*", route => route.fulfill({ json: { enabled: false, mandates: [], deletedPaChecks } }));
  await page.route("**/api/assignments/past/stop", async route => {
    expect(route.request().headers()["x-windrose-expected-workstation"]).toBeTruthy();
    expect(route.request().headers()["idempotency-key"]).toBeTruthy();
    expect(route.request().postDataJSON()).toEqual({});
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
  await page.getByRole("button", { name: "请求停止旧执行" }).click();
  await expect(page.getByText(/停止请求已受理/)).toBeVisible();
  await page.getByLabel("本机核对备注").fill("已在本机核实");
  await expect(page.getByLabel("输入方式")).toHaveCount(0);
  await page.getByRole("button", { name: "确认已停止并释放占用" }).click();
  await expect(page.getByText("已删除任务仍占用目录")).toHaveCount(0);
  expect(deletedPaChecks).toHaveLength(0);
});

assistant("续聊卡展示原会话，确认只回传绑定摘要，已结束问答可清除", async ({ page, workstation }) => {
  const state = fixtureState();
  state.mandates.push({ id: "m", title: "重启补测", status: "active", revision: 2, links: [] });
  state.events.push({ id: "i", type: "input", text: "已完成的独立问题", grantId: "g", grantVersion: 1, status: "consumed" });
  state.actions.push({
    id: "continue", mandateId: "m", revision: 2, status: "pending", digest: "frozen", available: true, statusContext: true,
    snapshot: { continuation: { sessionId: "dedicated-session" }, mode: "default" },
    payload: { projectId, kind: "project", taskId: "t", assignmentId: "a", tool: toolId, instruction: "补测重启", resultGrant: "status" },
  });
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    if (path.endsWith("/revoke")) state.events = [];
    else state.actions = [];
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  await expect(page.getByText("dedicated-session", { exact: true })).toBeVisible();
  await expect(page.getByText(/外部改写可能无法检测/)).toBeVisible();
  await expect(page.getByText(/草稿参考了查询时的任务状态/)).toBeVisible();
  await page.getByRole("button", { name: "确认续聊" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ path: "/api/pa/actions/continue/decision", body: { digest: "frozen", decision: "confirm" } });
  for (const key of ["sessionId", "payload", "taskId"]) expect(sent[0].body).not.toHaveProperty(key);
  await page.getByText("清除对话", { exact: true }).click();
  await page.getByRole("button", { name: "确认撤权并清除" }).click();
  await expect(page.getByText("已完成的独立问题")).toHaveCount(0);
  expect(sent[1]).toMatchObject({ path: "/api/pa/grants/g/revoke", body: { version: 1 } });
});

assistant("状态答复保留查询时间和派发入口，任务变化提示重新核对", async ({ page, workstation }) => {
  const state = fixtureState();
  state.events.push({ id: "answer", type: "answer", text: "仍在排队", status: "done", statusQuery: true,
    createdAt: "2026-01-01T10:00:00Z",
    sourceRefs: [{ kind: "status", taskId: "task", assignmentId: "old", observedState: "queued" }] });
  await interceptPa(page, state, () => { throw new Error("只读操作"); });
  await page.goto(`${workstation.origin}/?pa`);
  const answer = page.getByRole("article", { name: "PA", exact: true });
  await expect(answer.getByText(/当时的状态快照/)).toBeVisible();
  await expect(answer.locator("time")).toHaveAttribute("datetime", "2026-01-01T10:00:00.000Z");
  await expect(answer.getByRole("link", { name: "原任务 · old" })).toHaveAttribute("href", "/?task=task#assignment-old");
  await expect(answer.getByText(/查询时 · /)).toBeVisible();
  state.events[0].evidenceChanged = true;
  await page.getByRole("region", { name: "个人助理对话" }).getByRole("button", { name: "刷新", exact: true }).click();
  await expect(answer.getByText(/原始证据已变化/)).toBeVisible();
});

assistant("只有跟进中的委托提供手动纳入，暂停和取消仍可查看派发", async ({ page, workstation }) => {
  const state = fixtureState();
  for (const status of ["paused", "cancelled", "active"]) {
    state.mandates.push({ id: status, title: status, status, revision: 1, links: [
      { taskId: status, assignmentId: status, state: "succeeded", active: 1, resultGrant: "status" },
    ] });
  }
  await interceptPa(page, state, () => { throw new Error("不应写入"); });
  await page.goto(`${workstation.origin}/?pa`);
  for (const status of ["paused", "cancelled", "active"]) {
    const card = page.getByRole("article", { name: "委托 " + status, exact: true });
    await expect(card.getByRole("link").first()).toBeVisible();
    await expect(card.getByText("纳入已手动发出的派发或重新授权")).toHaveCount(status === "active" ? 1 : 0);
  }
});

function followUpFixture() {
  const state = {
    ...fixtureState(), followUp: true,
    attention: ["a1", "a2"].map((assignmentId, index) => ({
      id: "item-" + assignmentId, assignmentId, taskId: "task", mandateId: "m", reason: "gap",
      createdAt: "2026-01-01T10:00:00Z", transient: false, resultId: "report-" + assignmentId,
      eventId: "answer-" + assignmentId, canRetest: index === 0, retryOf: undefined as string | undefined,
    })),
  };
  state.mandates.push({ id: "m", title: "检查重启恢复", revision: 3, status: "active",
    links: state.attention.map(item => ({ ...item, resultGrant: "full", active: 1, state: "succeeded" })) });
  for (const item of state.attention) state.events.push({
    id: item.eventId, type: "answer", status: "done", mandateId: "m", text: "缺少重启后首次写入验证 " + item.assignmentId,
  });
  return state;
}

assistant("B01 补测沿用获准总结，保留未发送草稿并隔离旧材料选择", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    return { json: { revision: 4 } };
  });
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const attention = pa.getByRole("region", { name: "待处理" });
  const message = pa.getByRole("textbox", { name: "消息" });
  await message.fill("还没发的普通草稿");
  await pa.getByRole("checkbox", { name: "浏览器测试项目（项目）" }).check();
  await pa.getByRole("checkbox", { name: "任务列表与执行状态" }).check();
  await pa.getByText("指定已有任务或派发引用", { exact: true }).click();
  await pa.getByLabel("任务 ID", { exact: true }).fill("old-task");
  await pa.getByLabel("派发 ID", { exact: true }).fill("old-assignment");
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(1);
  await expect(attention.getByRole("link", { name: "查看原结果" }).first()).toHaveAttribute("href", "/?task=task#result-report-a1");
  expect(await attention.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  await attention.getByRole("button", { name: "准备补测" }).click();
  await expect(message).toHaveValue("请根据本次核对结果准备补测草稿");
  await expect(pa.getByLabel("目标委托")).toHaveValue("m");
  await expect(pa.getByLabel("输入方式")).toHaveValue("bound");
  await expect(pa.getByRole("checkbox", { name: "任务列表与执行状态" })).toHaveCount(0);
  expect(sent).toHaveLength(0);
  await message.fill("仅补测首次写入");
  await pa.getByRole("button", { name: "发送给 PA" }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].path).toBe("/api/pa/inputs");
  expect(sent[0].body).toMatchObject({
    mode: "bound", mandateId: "m", revision: 3, referenceInputId: "answer-a1", retestAttentionId: "item-a1",
    text: "仅补测首次写入", projectIds: [], allowTasks: false,
  });
  for (const key of ["taskId", "assignmentId", "replaceEarlier"]) expect(sent[0].body).not.toHaveProperty(key);
  await expect(message).toHaveValue("还没发的普通草稿");
  await expect(pa.getByLabel("任务 ID", { exact: true })).toHaveValue("old-task");
});

assistant("B05 合并处理仅提交当前提醒，失效补测保留编辑且禁止发送", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = state.attention.filter(item => !body.ids.includes(item.id));
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const attention = pa.getByRole("region", { name: "待处理" });
  const message = pa.getByRole("textbox", { name: "消息" });
  await attention.getByRole("button", { name: "准备补测" }).click();
  await message.fill("需要保留的补测要求");
  await attention.getByRole("button", { name: "已处理", exact: true }).first().click();
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(0);
  expect(sent[0]).toMatchObject({ path: "/api/pa/attention/dismiss", body: { ids: ["item-a1"] } });
  await expect(message).toHaveValue("需要保留的补测要求");
  await expect(pa.getByRole("button", { name: "发送给 PA" })).toBeDisabled();
  await expect(attention.getByText("缺少重启后首次写入验证 a2")).toBeVisible();
  await attention.getByRole("button", { name: "已处理", exact: true }).click();
  await expect(attention).toHaveCount(0);
  expect(sent[1].body.ids).toEqual(["item-a2"]);
});

assistant("B02 暂不可用和总结失败允许独立处理，关闭主动跟进隐藏待处理区", async ({ page, workstation }) => {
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
  const attention = page.getByRole("region", { name: "待处理" });
  await expect(attention.getByRole("button", { name: "重试处理" })).toBeDisabled();
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(0);
  await attention.getByRole("button", { name: "忽略本次", exact: true }).first().click();
  expect(sent[0].body.ids).toEqual(["item-a1"]);
  state.ready = true;
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await attention.getByRole("button", { name: "重试处理" }).click();
  expect(sent[1]).toMatchObject({ path: "/api/pa/inputs", body: { retryOf: "notice" } });
  state.followUp = false;
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(attention).toHaveCount(0);
});

assistant("B02b 同委托两次总结失败，按派发显示原因且重试只更新对应卡片", async ({ page, workstation }) => {
  const state = followUpFixture();
  for (const item of state.attention) {
    const id = item.assignmentId;
    Object.assign(item, { reason: "summary_failed", transient: true, canRetest: false,
      eventId: "error-" + id, retryOf: "notice-" + id });
    state.events.push(
      { id: item.retryOf, seq: id === "a1" ? 41 : 45, type: "notice", status: "failed", mandateId: "m", text: "等待核对" },
      { id: item.eventId, type: "notice", status: "done", mandateId: "m",
        text: id === "a1" ? "PA 总结缺少核对说明" : "模型请求未完成" },
    );
  }
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/inputs");
    expect(body).toMatchObject({ retryOf: "notice-a1", retrySeq: 41 });
    state.events.push({ id: "new-error", type: "notice", status: "done", mandateId: "m", text: "PA 核对证据已变化" });
    state.attention[0].eventId = "new-error";
    state.attention[0].id = "new-failure";
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const attention = page.getByRole("region", { name: "待处理" });
  const card = (id: string) => attention.locator(".pa-linked").filter({ hasText: "原任务 · " + id });
  await expect(card("a1")).toContainText("PA 总结缺少核对说明");
  await expect(card("a2")).toContainText("模型请求未完成");
  await card("a1").getByRole("button", { name: "重试处理" }).click();
  await expect(card("a1")).toContainText("PA 核对证据已变化");
  await expect(attention).not.toContainText("PA 总结缺少核对说明");
  await expect(card("a2")).toContainText("模型请求未完成");
  await expect(attention.getByRole("button", { name: "准备补测" })).toHaveCount(0);
});

assistant("B05 合并卡折叠与整组处理，版本变化后保留补测文本并可返回原草稿", async ({ page, workstation }) => {
  const state = followUpFixture();
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = [];
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const section = pa.getByRole("region", { name: "待处理" });
  const message = pa.getByRole("textbox", { name: "消息" });
  await message.fill("原稿");
  const group = section.locator("summary");
  await expect(group).toHaveText("检查重启恢复 · 验收缺项 · 2 项");
  await group.click();
  await expect(section.getByRole("button", { name: "准备补测" })).toHaveCount(0);
  await group.click();
  await section.getByRole("button", { name: "准备补测" }).click();
  await message.fill("正在编辑的补测内容");
  await expect(pa.getByRole("button", { name: "回复委托", exact: true })).toBeDisabled();
  state.mandates[0].revision++;
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(pa.getByText(/补测来源或委托版本已变化/)).toBeVisible();
  await expect(message).toHaveValue("正在编辑的补测内容");
  await expect(pa.getByRole("button", { name: "发送给 PA" })).toBeDisabled();
  await pa.getByRole("button", { name: "取消补测" }).click();
  await expect(message).toHaveValue("原稿");
  await section.getByRole("button", { name: "整组已处理" }).click();
  await expect(section).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0].body.ids).toEqual(["item-a1", "item-a2"]);
});

assistant("B03 仅对无法判断进展的执行显示提示，保留后台与原任务入口", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.attention = [];
  state.events = [];
  const linked = (assignmentId: string, fields: { state?: string; progressUnknown?: boolean; delivery?: string; background?: string; resultId?: string }) => ({
    assignmentId, taskId: "task", active: 1, resultGrant: "status", state: "running", ...fields,
  });
  const links = [
    linked("queued", { state: "queued" }),
    linked("starting", { state: "starting" }),
    linked("waiting", {}),
    linked("unknown", { progressUnknown: true }),
    linked("background", { delivery: "delivered", background: "pending", resultId: "report" }),
  ];
  state.mandates[0].links = links;
  const sent: string[] = [];
  await interceptPa(page, state, path => { sent.push(path); return {}; });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const mandate = pa.getByRole("article", { name: "委托 检查重启恢复" });
  const unknown = mandate.locator(".pa-linked").filter({ hasText: "原任务 · unknown" });
  await expect(unknown).toContainText("暂无法判断");
  await expect(mandate.getByText(/暂无法判断/)).toHaveCount(1);
  await expect(mandate.getByRole("link", { name: "原任务 · waiting" })).toHaveAttribute("href", "/?task=task#assignment-waiting");
  await expect(mandate.getByText("后台工作未结束")).toBeVisible();
  await expect(mandate.getByRole("link", { name: "查看原结果" })).toHaveAttribute("href", "/?task=task#result-report");
  await expect(pa.getByRole("region", { name: "待处理" })).toHaveCount(0);
  links[3].progressUnknown = false;
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(unknown).not.toContainText("暂无法判断");
  expect(sent).toHaveLength(0);
});

assistant("B04 无进展提醒展示巡检时间和等待时长，恢复后消失，再次停滞可独立忽略", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.ready = false;
  state.events = [];
  const stalled = {
    ...state.attention[0], reason: "stalled", transient: true, eventId: undefined, resultId: undefined,
    canRetest: false, lastProgressAt: "2026-01-01T09:40:00Z", waitedMs: 20 * 60_000,
  };
  state.attention = [stalled];
  state.mandates[0].links = [{ ...stalled, state: "running", active: 1, resultGrant: "status" }];
  const sent: any[] = [];
  await interceptPa(page, state, (path, body) => {
    sent.push({ path, body });
    state.attention = [];
    return {};
  });
  await page.setViewportSize({ width: 320, height: 820 });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const attention = pa.getByRole("region", { name: "待处理" });
  const refresh = pa.getByRole("button", { name: "刷新", exact: true });
  await expect(attention.locator("summary")).toHaveText("检查重启恢复 · 未观察到进展 · 1 项");
  await expect(attention).toContainText("最后一次可见进展");
  await expect(attention.locator("time").last()).toHaveAttribute("datetime", stalled.lastProgressAt);
  await expect(attention).toContainText("已等待 20 分钟");
  await expect(attention.getByRole("link", { name: "原任务 · a1" })).toHaveAttribute("href", "/?task=task#assignment-a1");
  await expect(attention.getByRole("button")).toHaveCount(1);
  await expect(attention.getByRole("button", { name: "忽略本次" })).toBeEnabled();
  expect(await attention.evaluate(el => el.scrollWidth <= el.clientWidth + 2)).toBe(true);
  state.attention = [{ ...stalled, waitedMs: 21 * 60_000 }];
  await refresh.click();
  await expect(attention).toContainText("已等待 21 分钟");
  await expect(attention.getByRole("button")).toHaveCount(1);
  state.attention = [];
  await refresh.click();
  await expect(attention).toHaveCount(0);
  state.attention = [{ ...stalled, id: "again", lastProgressAt: "2026-01-01T10:02:00Z" }];
  await refresh.click();
  await attention.getByRole("button", { name: "忽略本次" }).click();
  await expect(attention).toHaveCount(0);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ path: "/api/pa/attention/dismiss", body: { ids: ["again"] } });
});

assistant("B05 同委托新停滞加入后，忽略旧项只发送该项 ID", async ({ page, workstation }) => {
  const state = followUpFixture();
  state.events = [];
  const items = state.attention.map((item, index) => ({
    ...item, reason: "stalled", transient: true, canRetest: false, eventId: undefined, resultId: undefined,
    lastProgressAt: "2026-01-01T09:40:00Z", waitedMs: (21 - index) * 60_000,
  }));
  state.attention = [items[0]];
  state.mandates[0].links = items.map(item => ({ ...item, state: "running", active: 1, resultGrant: "status" }));
  const sent: string[][] = [];
  await interceptPa(page, state, (path, body) => {
    expect(path).toBe("/api/pa/attention/dismiss");
    sent.push(body.ids);
    state.attention = state.attention.filter(item => !body.ids.includes(item.id));
    return {};
  });
  await page.goto(`${workstation.origin}/?pa`);
  const pa = page.getByRole("region", { name: "个人助理对话" });
  const attention = pa.getByRole("region", { name: "待处理" });
  await expect(attention.locator("summary")).toHaveText("检查重启恢复 · 未观察到进展 · 1 项");
  state.attention = items;
  await pa.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(attention.locator("summary")).toHaveText("检查重启恢复 · 未观察到进展 · 2 项");
  await attention.locator(".pa-linked").filter({ hasText: "原任务 · a1" }).getByRole("button", { name: "忽略本次" }).click();
  await expect(attention.getByRole("link", { name: "原任务 · a2" })).toBeVisible();
  await expect(attention.getByRole("link", { name: "原任务 · a1" })).toHaveCount(0);
  await expect(attention).toContainText("已等待 20 分钟");
  expect(sent).toEqual([["item-a1"]]);
});
