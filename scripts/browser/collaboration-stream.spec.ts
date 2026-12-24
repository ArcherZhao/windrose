import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { test } from "./fixtures.ts";
import { addRound, createDeliveredTask, taskAssignments } from "./helpers.ts";

test.use({ workstationMode: "handoff" });

type StreamProbe = {
  connections: number;
  publish(snapshot: unknown, phase: string): void;
  close(): void;
  watch(phase: string, selector: string, value: string, attribute?: string): void;
  events: { phase: string; type: string; ms: number }[];
};
type ProbeWindow = Window & { streamProbe: StreamProbe };

async function installProbe(page: Page, taskId: string) {
  await page.addInitScript(id => {
    const path = `/api/tasks/${id}`;
    const originalFetch = window.fetch.bind(window);
    const events: StreamProbe["events"] = [];
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    type Watch = { phase: string; selector: string; value: string; attribute?: string; committed: boolean };
    const watches: Watch[] = [];

    function event(phase: string, type: string) {
      events.push({ phase, type, ms: Math.round(performance.now() * 10) / 10 });
    }
    function matches(element: Element, watch: Watch) {
      return watch.attribute ? element.getAttribute(watch.attribute) === watch.value : element.textContent?.includes(watch.value);
    }
    function observe() {
      for (const watch of watches) {
        const element = document.querySelector(watch.selector);
        if (element && matches(element, watch) && !watch.committed) {
          watch.committed = true;
          event(watch.phase, "commit");
        }
      }
    }
    function frame() {
      observe();
      for (let i = watches.length - 1; i >= 0; i--) {
        const watch = watches[i];
        const element = document.querySelector(watch.selector);
        if (!element || !matches(element, watch)) continue;
        const rect = element.getBoundingClientRect();
        const viewport = element.closest(".workspace-scroll, .task-graph")?.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 &&
            rect.bottom > (viewport?.top ?? 0) && rect.top < (viewport?.bottom ?? innerHeight)) {
          event(watch.phase, "visible");
          watches.splice(i, 1);
        }
      }
      requestAnimationFrame(frame);
    }
    const observer = new MutationObserver(observe);
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
    requestAnimationFrame(frame);

    const probe: StreamProbe = {
      connections: 0,
      events,
      watch(phase, selector, value, attribute) {
        watches.push({ phase, selector, value, attribute, committed: false });
      },
      publish(snapshot, phase) {
        if (!stream) throw new Error("SSE stream is not connected");
        event(phase, "transport-publish");
        stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(snapshot)}\n\n`));
      },
      close() {
        stream?.close();
        stream = undefined;
      },
    };
    (window as ProbeWindow).streamProbe = probe;
    window.fetch = async (request, options) => {
      const url = new URL(request instanceof Request ? request.url : request, location.href);
      if (url.pathname === path + "/events") {
        probe.connections++;
        const body = new ReadableStream<Uint8Array>({
          start(controller) { stream = controller; },
          cancel() { stream = undefined; },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      }
      const response = await originalFetch(request, options);
      const phase = response.headers.get("x-stream-test-phase");
      if (phase) event(phase, "transport-publish");
      return response;
    };
  }, taskId);
}

for (const [transport, directTerminal] of [["sse", false], ["poll", false], ["poll", true]] as const) {
  test(`${transport} ${directTerminal ? "由等待直接进入归档终态" : "并发发布跨会话正文加载、待办与正式交付"}，不抢阅读焦点`, async ({ page, request, workstation }, testInfo) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "流式协作父会话");
    const otherId = await addRound(origin, request, taskId, { toolId: "alternate", instruction: "流式协作接手会话" });
    const path = `/api/tasks/${taskId}`;
    const detail = await (await request.get(origin + path)).json();
    const [parent, other] = await taskAssignments(origin, request, taskId);
    const parentId = parent.assignmentId;
    const firstApproval = randomUUID();
    const secondApproval = randomUUID();
    const childA = randomUUID();
    const childB = randomUUID();
    const endedChildren = [
      { childKey: childA, title: "第一验证 Agent", generation: 1, state: "idle" },
      { childKey: childB, parentKey: childA, title: "第二验证 Agent", generation: 1, state: "idle" },
    ];
    const startedAt = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 120_000).toISOString();
    const bodyGate = Promise.withResolvers<void>();
    let bodyReads = 0;
    let phase = "baseline";
    let terminal = false;
    let pollingFailure = false;
    let pollingFailures = 0;
    const live = (revision: number, text: string, withActions = false) => ({
      assignmentId: parentId, stage: "running", startedAt, serverTime: new Date().toISOString(),
      revision, partsRevision: revision, subagentsRevision: revision, truncated: false,
      parts: [{ type: "text", id: "reply", messageId: "reply", text }],
      approvals: withActions ? [
        { requestId: firstApproval, expiresAt, cwd: "/demo", command: "printf first", childKey: childA },
        { requestId: secondApproval, expiresAt, cwd: "/demo", command: "printf second", childKey: childA },
      ] : [],
      subagents: withActions ? [
        { childKey: childA, title: "第一验证 Agent", generation: 1, state: "requires_action" },
        { childKey: childB, parentKey: childA, title: "第二验证 Agent", generation: 1, state: "running" },
      ] : [],
    });
    let snapshot = { type: "snapshot", version: "stream-version-1", resumeRevision: detail.resumeRevision, active: true,
      liveAssignments: [live(1, "初始预览")] };
    const finalText = "正式交付结果";
    const watch = (name: string, selector: string, value: string, attribute?: string) =>
      page.evaluate(args => (window as ProbeWindow).streamProbe.watch(...args), [name, selector, value, attribute] as const);
    async function publish(name: string, next: typeof snapshot) {
      phase = name;
      snapshot = next;
      if (transport === "sse") {
        await page.evaluate(({ snapshot, phase }) => (window as ProbeWindow).streamProbe.publish(snapshot, phase), { snapshot, phase });
      } else {
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
      }
    }

    await installProbe(page, taskId);
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      return route.fulfill({ response, json: { ...await response.json(), toolApprovals: true, taskEvents: transport === "sse" } });
    });
    await page.route(url => url.pathname === path, async route => {
      if (new URL(route.request().url()).searchParams.get("view") === "bodies") {
        bodyReads++;
        await bodyGate.promise;
        return route.fulfill({ headers: { "x-stream-test-phase": "target-body" }, json: { version: snapshot.version, bodies: [{ assignmentId: otherId,
          instruction: other.instruction, result: other.result }] } });
      }
      return route.fulfill({ json: { ...detail, view: "compact", version: snapshot.version, assignments: [
        // Distinct sessions: dispatches without one are read together in the pending group.
        terminal ? { ...parent, conversationKey: "parent", bodiesLoaded: true, result: { ...parent.result, text: finalText },
          processFeedback: { ...parent.processFeedback, parts: [], subagents: endedChildren } } :
          { ...parent, conversationKey: "parent", bodiesLoaded: true, state: "running", result: null, startedAt, finishedAt: undefined },
        { ...other, conversationKey: "other", bodiesLoaded: false, instruction: undefined, result: { ...other.result, text: undefined } },
      ] } });
    });
    await page.route(url => url.pathname === path + "/status", async route => {
      if (pollingFailure) {
        pollingFailure = false;
        pollingFailures++;
        return route.fulfill({ status: 503, json: { error: "模拟断流" } });
      }
      return route.fulfill({ headers: { "x-stream-test-phase": phase }, json: snapshot });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    const parentSelector = `#assignment-${parentId}`;
    const otherSelector = `#assignment-${otherId}`;
    const parentCard = page.locator(parentSelector);
    const otherCard = page.locator(otherSelector);
    const parentNode = page.locator(`#collaboration-node-${parentId}`);
    const otherNode = page.locator(`#collaboration-node-${otherId}`);
    const reminder = page.getByLabel("待审批提醒");
    await page.goto(`${origin}/?task=${taskId}${transport === "poll" ? "&live=poll" : ""}#assignment-${parentId}`);
    await expect(parentCard).toContainText("初始预览");
    if (transport === "sse") await expect.poll(() => page.evaluate(() => (window as ProbeWindow).streamProbe.connections)).toBe(1);

    // 点击前的纯文本发布，等待主会话实际渲染。
    await watch("before-click", `${parentSelector} .message-markdown`, "点击前预览");
    await publish("before-click", { ...snapshot, liveAssignments: [live(2, "点击前预览")] });
    await expect(parentCard.locator(".message-markdown")).toContainText("点击前预览");

    try {
      await otherNode.click();
      await expect.poll(() => bodyReads).toBe(1);
      await expect(otherCard).toHaveAttribute("data-body-pending", /./i);
      await expect(parentCard).toHaveCount(0);
      const childSelector = `#collaboration-child-${parentId}-${childA}`;
      // 目标正文尚未释放，后台父会话两个审批与树关系立即发布。
      await watch("during-mount", childSelector, "等待操作");
      await publish("during-mount", { ...snapshot, liveAssignments: [live(3, "挂载期间预览", true)] });
      await expect(reminder).toContainText("2 项待审批");
      await expect(page.locator(childSelector)).toContainText("等待操作");
      await expect(page.locator(`#collaboration-child-${parentId}-${childB}`)).toBeVisible();
      await expect(otherCard).toHaveAttribute("data-body-missing", "");
      await watch("target-body", `${otherSelector} .message-markdown`, other.result.text);
    } finally {
      bodyGate.resolve();
    }
    await expect(otherCard.locator(".message-markdown")).toContainText(other.result.text);
    await expect(otherCard).toBeFocused();
    await expect(otherCard).toBeInViewport();
    const anchor = await otherCard.boundingBox();

    // 定位后后台文本更新不影响已选目标的阅读与待办。
    await publish("after-locate", { ...snapshot, liveAssignments: [live(4, "定位后预览", true)] });
    await expect.poll(() => page.evaluate(() => (window as ProbeWindow).streamProbe.events.some(event =>
      event.phase === "after-locate" && event.type === "transport-publish"))).toBe(true);
    await expect(otherCard).toBeFocused();
    await expect(reminder).toContainText("2 项待审批");
    await parentNode.click();
    await expect(parentCard.locator(".message-markdown")).toHaveText("定位后预览");
    await expect(parentCard.locator(`#approval-${parentId}-${firstApproval}`)).toBeVisible();
    await expect(parentCard.locator(`#approval-${parentId}-${secondApproval}`)).toBeVisible();
    await page.goBack();
    await expect(otherCard.locator(".message-markdown")).toHaveText(other.result.text);
    const returned = await otherCard.boundingBox();
    expect(Math.abs(returned!.y - anchor!.y)).toBeLessThanOrEqual(2);
    expect(bodyReads).toBe(1);
    await parentNode.click();
    await expect(parentCard.locator(".message-markdown")).toContainText("定位后预览");

    // 断开后旧版本的文本和待办不能覆盖当前状态。
    if (transport === "sse") {
      await page.evaluate(() => (window as ProbeWindow).streamProbe.close());
      await expect.poll(() => page.evaluate(() => (window as ProbeWindow).streamProbe.connections), { timeout: 10000 }).toBe(2);
    } else {
      pollingFailure = true;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect.poll(() => pollingFailures).toBe(1);
    }
    await watch("stale-text", `${parentSelector} .message-markdown`, "迟到的旧预览");
    await publish("late-revision", { ...snapshot, liveAssignments: [live(2, "迟到的旧预览")] });
    // 旧消息只能保留两个尚待核验的身份。断流后可能降级待核对，
    // 必须等新的权威快照才能再次处理。
    await expect.poll(() => page.evaluate(() => (window as ProbeWindow).streamProbe.events.some(event =>
      event.phase === "late-revision" && event.type === "transport-publish"))).toBe(true);
    await expect(parentCard.locator(".message-markdown")).toContainText("定位后预览");
    await expect(reminder).toContainText(/2 项待(?:审批|核对)/);
    await watch("reconnected", `${parentSelector} .message-markdown`, "重连后预览");
    await publish("reconnected", { ...snapshot, liveAssignments: [live(5, "重连后预览", true)] });
    await expect(parentCard.locator(".message-markdown")).toContainText("重连后预览");
    await expect(reminder).toContainText("2 项待审批");

    // 两个子工作先由权威快照确认结束，再由任务详情宣布正式交付。
    if (!directTerminal) {
      await publish("children-ended", { ...snapshot, liveAssignments: [
        { ...live(6, "子工作已结束"), subagents: endedChildren },
      ] });
      await expect(reminder).toHaveCount(0);
      await expect(page.locator(`#collaboration-child-${parentId}-${childA}`)).toContainText("已停止执行");
    }

    terminal = true;
    await watch("terminal", `${parentSelector} .message-markdown`, finalText);
    const terminalSnapshot = { ...snapshot, version: "stream-version-2", active: false, liveAssignments: [],
      ...(transport === "sse" ? { terminalAssignments: [{ ...live(7, "子工作已结束"), stage: "succeeded", subagents: endedChildren }] } : {}) };
    await publish("terminal", terminalSnapshot);
    await expect(parentCard.locator(".message-markdown")).toHaveText(finalText);
    await expect(parentCard.getByText("查看正式原文", { exact: true })).toBeVisible();
    await expect(reminder).toHaveCount(0);
    await expect(page.locator(`#collaboration-child-${parentId}-${childA}`)).toContainText("已停止执行");
    await expect(parentNode).toHaveAttribute("data-state", "done");
    await expect(parentCard).toBeFocused();

    const events = await page.evaluate(() => (window as ProbeWindow).streamProbe.events);
    for (const label of ["before-click", "during-mount", "target-body", "reconnected", "terminal"]) {
      expect(events.some(event => event.phase === label && event.type === "commit"), label).toBe(true);
    }
    expect(events.some(event => event.phase === "stale-text" && event.type === "commit")).toBe(false);
    // 仅记录实验阶段、传输/DOM 可见时点和时间戳，不保存消息与审批内容。
    const timingPath = testInfo.outputPath("collaboration-timing.json");
    await writeFile(timingPath, JSON.stringify(events, null, 2));
    await testInfo.attach("协作更新时序", { path: timingPath, contentType: "application/json" });
  });
}

test("同修订号小幅校时后无后续消息，审批操作、协作图和提醒按新截止时间同时失效", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "校时验证");
  await addRound(origin, request, taskId, { toolId:"alternate", instruction:"接手验证" });
  const path = `/api/tasks/${taskId}`;
  const detail = await (await request.get(origin + path)).json();
  const [first, second] = detail.assignments;
  const { assignmentId } = first;
  const requestId = randomUUID();
  const snapshot = {type:"snapshot", version:detail.version, resumeRevision:detail.resumeRevision, active:true};
  const now = Date.now();
  await page.clock.install({time:new Date(now)});
  await installProbe(page,taskId);
  await page.route("**/api/bootstrap", async route => {
    const response = await route.fetch();
    return route.fulfill({response, json:{...await response.json(), toolApprovals:true, taskEvents:true}});
  });
  await page.route(url => url.pathname === path, route => route.fulfill({json:{
    ...detail, assignments:[{...first,state:"running",result:null,finishedAt:undefined},second],
  }}));
  await page.route(url => url.pathname === path + "/status", route =>
    route.fulfill({json:{...snapshot,liveAssignments:[]}}));
  await page.setViewportSize({width:1440,height:900});
  await page.goto(`${origin}/?task=${taskId}#assignment-${assignmentId}`);
  const node = page.locator("#collaboration-node-" + assignmentId);
  await expect(node).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as ProbeWindow).streamProbe.connections)).toBe(1);
  await page.clock.pauseAt(new Date(now + 15_000));
  const publish = (offset:number) => page.evaluate(value =>
    (window as ProbeWindow).streamProbe.publish(value,"clock"), {
    ...snapshot, liveAssignments:[{assignmentId, revision:1, stage:"running", truncated:false,
      startedAt:new Date(now).toISOString(), serverTime:new Date(now + offset).toISOString(),
      approvals:[{requestId, cwd:"/demo", command:"printf clock", expiresAt:new Date(now + 2000).toISOString()}],
    }],
  });
  await publish(0);
  const approval = page.locator(`#approval-${assignmentId}-${requestId}`);
  const reminder = page.getByLabel("待审批提醒");
  await expect(approval.getByRole("button").first()).toBeEnabled();
  await expect(node).toContainText("1 项待审批");
  await expect(reminder).toContainText("1 项待审批");
  await page.clock.runFor(1000);
  await publish(1950);
  await page.clock.runFor(20);
  await expect(approval.getByRole("button").first()).toBeEnabled();
  await page.clock.runFor(130);
  await expect(approval).toContainText("审批等待已到期");
  await expect(approval.getByRole("button")).toHaveCount(0);
  await expect(node).not.toContainText("待审批");
  await expect(reminder).toHaveCount(0);
});
