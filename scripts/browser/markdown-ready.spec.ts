import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { markdownReplyPrompt, markdownResult, projectId, toolId, test } from "./fixtures.ts";
import { addRound, createDeliveredTask, input, taskAssignments } from "./helpers.ts";

const markdownScriptPath = /\/dispatch-markdown-[^/]+\.js$/;
const timelineTest = test.extend({ workstationMode: "timeline" });

async function delayMarkdown(page: Page) {
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requestCount = 0;
  await page.route(markdownScriptPath, async route => {
    requestCount++;
    requested.resolve();
    await release.promise;
    await route.continue();
  });
  return {
    requested: requested.promise,
    async release() {
      const response = page.waitForResponse(response => markdownScriptPath.test(new URL(response.url()).pathname));
      release.resolve();
      const loaded = await response;
      await loaded.finished();
      return loaded.url();
    },
    get requestCount() { return requestCount; },
  };
}

test("跨结果原生选区保留到解除保护，无需新消息也能恢复排版", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 selection-session");
  const first = (await taskAssignments(origin, request, taskId))[0];
  const secondId = await addRound(origin, request, taskId, {
    instruction: "继续第 2 轮", resumeFromAssignmentId: first.assignmentId,
  });
  await addRound(origin, request, taskId, {
    instruction: "继续第 3 轮", resumeFromAssignmentId: secondId,
  });
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  await markdown.requested;
  const fallbacks = page.locator(".message-markdown > .message-markdown-fallback");
  await expect(fallbacks).toHaveCount(3);
  const selectedText = await fallbacks.evaluateAll(elements => {
    const range = document.createRange();
    range.setStart(elements[0].firstChild!, 0);
    range.setEnd(elements[1].firstChild!, elements[1].textContent!.length);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return selection.toString();
  });
  expect(selectedText).toContain("测试结果 1");
  expect(selectedText).toContain("测试结果 2");
  await expect(page.getByRole("toolbar", { name: "选段操作" })).toHaveCount(0);
  await markdown.release();

  // 第三轮没有相交，是模块已经就绪且其他片段能够升级的证据。
  await expect(page.locator(".message-markdown").last().locator("p")).toHaveText("测试结果 3");
  await expect(fallbacks).toHaveCount(2);
  expect(await page.evaluate(() => document.getSelection()!.toString())).toBe(selectedText);
  await page.evaluate(() => document.getSelection()!.removeAllRanges());
  await expect(fallbacks).toHaveCount(0);
  await expect(page.locator(".message-markdown p")).toHaveText(["测试结果 1", "测试结果 2", "测试结果 3"]);
  expect(markdown.requestCount).toBe(1);
});

test("选段工具栏持有折叠选区，移焦后清除旧引用并恢复排版", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "验证默认续聊 toolbar-session");
  const first = (await taskAssignments(origin, request, taskId))[0];
  await addRound(origin, request, taskId, { instruction: "选段等待排版", resumeFromAssignmentId: first.assignmentId });
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  const firstMessage = page.locator(".message-markdown").first();
  const fallback = firstMessage.locator(".message-markdown-fallback");
  await expect(fallback).toHaveText("测试结果 1");
  await fallback.scrollIntoViewIfNeeded();
  await fallback.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  const toolbar = page.getByRole("toolbar", { name: "选段操作" });
  const quote = toolbar.getByRole("button", { name: "引用选段", exact: true });
  await expect(quote).toBeEnabled();
  await quote.focus();
  await page.evaluate(() => document.getSelection()!.collapseToEnd());
  await expect(quote).toBeFocused();
  await expect(toolbar).toBeVisible();
  await markdown.release();
  // 另一条消息已经升级，证明模块确实就绪。
  await expect(page.locator(".message-markdown").last().locator("p")).toHaveText("测试结果 2");
  await expect(fallback).toHaveCount(1);
  await expect(quote).toBeEnabled();
  await input(page).focus();
  await expect(toolbar).toHaveCount(0);
  await expect(firstMessage.locator("p")).toHaveText("测试结果 1");
  await expect(input(page)).toBeFocused();
});

test("按住鼠标待拖选期间到达模块，拖选结束后才允许升级", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "拖选等待排版");
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  const fallback = page.locator(".message-markdown > .message-markdown-fallback");
  await expect(fallback).toHaveText("测试结果 1");
  await fallback.scrollIntoViewIfNeeded();
  const bounds = (await fallback.boundingBox())!;
  await page.mouse.move(bounds.x + 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  const url = await markdown.release();
  await page.evaluate(async url => {
    // 等同一个已在途模块真正完成执行，再让就绪更新有机会运行。
    await import(url);
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, url);
  await expect(fallback).toHaveCount(1);
  // 拖选仍在开始点时不能丢失 DOM，松开且没有选区则可以升级。
  await page.mouse.up();
  await expect(page.locator(".message-markdown p")).toHaveText("测试结果 1");
});

test("切换任务后共享加载只升级仍挂载的当前结果", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const previousTask = await createDeliveredTask(origin, request, "切走的任务");
  const currentTask = await createDeliveredTask(origin, request, "继续的任务");
  const oldAssignment = (await taskAssignments(origin, request, previousTask))[0].assignmentId;
  const markdown = await delayMarkdown(page);
  await page.addInitScript(() => {
    const upgrades: string[] = [];
    Object.assign(window, { markdownUpgrades: upgrades });
    document.addEventListener("windrose:before-markdown", event => {
      const target = event.target as Element;
      upgrades.push(target.closest("article[data-assignment]")?.id ?? "");
    });
  });
  await page.goto(`${origin}/?task=${previousTask}`);
  const fallback = page.locator(".message-markdown > .message-markdown-fallback");
  await expect(fallback).toHaveText("测试结果 1");
  await page.locator(`#task-sidebar a[href*="task=${currentTask}"]`).first().click();
  await expect(fallback).toHaveText("测试结果 2");
  await markdown.release();
  await expect(page.locator(".message-markdown p")).toHaveText("测试结果 2");
  expect(await page.evaluate(() => (window as typeof window & { markdownUpgrades: string[] }).markdownUpgrades)).not.toContain(`assignment-${oldAssignment}`);
  expect(markdown.requestCount).toBe(1);
});

timelineTest("模块迟到时使用最新正式交付，旧预览不被写回", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId, instruction: markdownReplyPrompt },
  });
  expect(response.status()).toBe(201);
  const { taskId, assignmentId } = await response.json();
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  const assignment = page.locator(`#assignment-${assignmentId}`);
  const fallback = assignment.locator(".message-markdown > .message-markdown-fallback");
  await expect(fallback).toContainText("**粗体**");
  workstation.releaseDelivery();
  await expect(fallback).toHaveText(markdownResult);
  await markdown.release();
  await expect(assignment.getByRole("heading", { name: "正式交付" })).toBeVisible();
  await expect(fallback).toHaveCount(0);
  await expect(assignment.getByText("粗体", { exact: true })).toHaveCount(1);
  await expect(assignment.getByText("查看正式原文", { exact: true })).toBeVisible();
  expect(markdown.requestCount).toBe(1);
});

test("全量详情优先排版视口内的末轮，屏外片段分帧就绪且不重复升级", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "分批排版");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignments = Array.from({length:64}, (_, i) => ({
    ...base, assignmentId: randomUUID(), turn:i + 1, sessionId:"A", conversationKey:"A",
    result: {...base.result, resultId:randomUUID(), text:`批量内容 ${i + 1}`},
  }));
  await page.route(url + "?**", route => route.fulfill({json:{...data, assignments}}));
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  await markdown.requested;
  const last = page.locator(".message-markdown").last();
  await expect(last.locator(".message-markdown-fallback")).toBeInViewport();
  await page.evaluate(() => {
    const frames: string[][] = [];
    (window as any).upgrades = frames;
    let batch: string[] | undefined;
    document.addEventListener("windrose:before-markdown", event => {
      if (!batch) {
        batch = [];
        frames.push(batch);
        requestAnimationFrame(() => { batch = undefined; });
      }
      batch.push((event.target as HTMLElement).dataset.renderedResult!);
    });
  });
  await markdown.release();
  await expect(page.locator(".message-markdown p")).toHaveCount(assignments.length);
  await expect(last.locator("p")).toBeInViewport();
  const frames: string[][] = await page.evaluate(() => (window as any).upgrades);
  expect(frames[0]).toContain(assignments.at(-1)!.result.resultId);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.flat().sort()).toEqual(assignments.map(row => row.result.resultId).sort());
});

test("大量消息片段分帧就绪，布局读取不随剩余队列重复增长", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "多片段分批排版");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const fragments = 20;
  const assignments = Array.from({ length: 24 }, (_, i) => ({
    ...base, bodiesLoaded: true, assignmentId: randomUUID(), turn: i + 1, sessionId: "A", conversationKey: "A",
    result: {
      ...base.result, resultId: randomUUID(), text: "正文A".repeat(fragments),
      messageBoundaries: Array.from({ length: fragments }, (_, index) => ({
        id: String(index), start: index * 3, end: (index + 1) * 3,
      })),
    },
  }));
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, view: "compact", assignments } }));
  await page.setViewportSize({ width: 1440, height: 820 });
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  const count = assignments.length * fragments;
  await expect(page.locator(".message-markdown-fallback")).toHaveCount(count);
  await page.evaluate(() => {
    const probe = { reads: 0, upgrades: 0 };
    Object.assign(window, { markdownProbe: probe });
    const original = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (this.className === "message-markdown") probe.reads++;
      return original.call(this);
    };
    document.addEventListener("windrose:before-markdown", () => probe.upgrades++);
  });
  await markdown.release();
  await expect(page.locator(".message-markdown p")).toHaveCount(count);
  const probe = await page.evaluate(() => (window as any).markdownProbe);
  expect(probe.upgrades).toBe(count);
  // Allow other layout work, including reading position compensation.
  expect(probe.reads).toBeLessThanOrEqual(count * 4);
});

test("排版升级期间输入法组合继续持有焦点和草稿，回车不发送", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "组合输入期间排版");
  const markdown = await delayMarkdown(page);
  await page.goto(`${origin}/?task=${taskId}`);
  await markdown.requested;
  const editor = input(page);
  await editor.fill("保留正在组合的内容");
  await editor.evaluate(element => element.dispatchEvent(new CompositionEvent("compositionstart", {bubbles:true})));
  await markdown.release();
  await expect(page.locator(".message-markdown p")).toHaveText("测试结果 1");
  await expect(editor).toBeFocused();
  expect(await editor.evaluate(element => {
    const allowed = element.dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true, cancelable:true}));
    element.dispatchEvent(new CompositionEvent("compositionend", {bubbles:true}));
    return allowed;
  })).toBe(true);
  await expect(editor).toHaveText("保留正在组合的内容");
  expect(await taskAssignments(origin, request, taskId)).toHaveLength(1);
});

for (const leave of [false, true]) {
  test(`Markdown 省略的长源码区域${leave ? "历史返回" : "就绪后"}仍可按原行阅读，并能切回排版`, async ({page, request, workstation}) => {
    const {origin} = workstation;
    const taskId = await createDeliveredTask(origin, request, "阅读源码");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const base = data.assignments[0];
    const source = "# 正文开头\n\n<!--\n" + Array.from({length:135}, (_,i)=>`省略内容第${i+1}行`).join("\n") + "\n-->\n\n最后一段";
    const otherId = randomUUID();
    const assignments = [
      {...base, conversationKey:"A", sessionId:"A", result:{...base.result, text:source}},
      {...base, assignmentId:otherId, turn:2, conversationKey:"B", sessionId:"B", result:{resultId:randomUUID(), text:"分支答复"}},
    ];
    await page.route(url+"?**",route=>route.fulfill({json:{...data,assignments}}));
    await page.setViewportSize({width:1440,height:900});
    const markdown = await delayMarkdown(page);
    await page.goto(`${origin}/?task=${taskId}#assignment-${base.assignmentId}`);
    const raw = page.locator(".message-markdown-fallback");
    const offset = (position = false) => raw.evaluate((element, position) => {
      const root = element.closest(".workspace-scroll")!;
      const text = element.firstChild!;
      const at = text.textContent!.indexOf("省略内容第86行");
      const range = document.createRange();
      range.setStart(text,at);
      range.setEnd(text,at+1);
      const distance = () => range.getBoundingClientRect().top - root.getBoundingClientRect().top;
      if (position) root.scrollTop += distance() + 2;
      return distance();
    },position);
    await expect(raw).toContainText("省略内容第86行");
    const initial = await offset(true);
    if (leave) {
      await page.locator("#collaboration-node-" + otherId).click();
      await expect(raw).toHaveText("分支答复");
    }
    await markdown.release();
    if (leave) {
      await expect(page.locator(".message-markdown p")).toHaveText("分支答复");
      await page.goBack();
    }
    const show = page.getByRole("button", {name:"切换到排版视图"});
    await expect(show).toBeVisible();
    await expect.poll(async()=>Math.abs(await offset() - initial)).toBeLessThanOrEqual(2);
    await show.click();
    await expect(page.locator(".message-markdown p")).toHaveText("最后一段");
    await expect(raw).toHaveCount(0);
  });
}

test("Mermaid 默认绘图，可查看源码和全屏，错误图保留源码", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "图表展示");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  data.assignments[0].result.text = [
    "```mermaid", "flowchart LR", "A[开始] --> B[结束]", "```", "",
    "```mermaid", "broken diagram", "```",
  ].join("\n");
  await page.route(url + "?**", route => route.fulfill({ json: data }));
  await page.goto(`${origin}/?task=${taskId}`);
  const diagram = page.locator(".message-diagram").first();
  const image = diagram.getByRole("img");
  await expect(image).toBeVisible({ timeout: 15000 });
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await diagram.getByText("查看源码").click();
  await expect(diagram.locator("pre")).toContainText("flowchart LR");
  await diagram.getByText("查看图表").click();
  await diagram.getByText("全屏查看").click();
  await expect(page.getByRole("dialog").getByRole("img")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const failed = page.locator(".message-diagram").last();
  await expect(failed).toContainText("图表渲染失败");
  await expect(failed.locator("pre")).toContainText("broken diagram");
});

test("Mermaid 多行和空格标签正常解码，竖图保持原尺寸，图片加载失败回退源码", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "图表尺寸");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const charts = [
    "flowchart TD\nA --> B --> C --> D --> E --> F",
    "flowchart LR\nA[第一行<br/>第二行] --> B[结束]",
    'flowchart LR\nA --> B["x&nbsp;y"]',
  ];
  data.assignments[0].result.text = charts.map(chart => ["```mermaid", chart, "```"].join("\n")).join("\n\n");
  await page.route(url + "?**", route => route.fulfill({ json: data }));
  await page.goto(`${origin}/?task=${taskId}`);
  const diagrams = page.locator(".message-diagram");
  const images = diagrams.locator(":scope > img");
  await expect(images).toHaveCount(charts.length, { timeout: 15000 });
  await expect.poll(() => images.evaluateAll(nodes => nodes.map(node => {
    const img = node as HTMLImageElement;
    return img.complete && img.naturalWidth > 0;
  }))).toEqual([true, true, true]);
  const size = await images.first().evaluate((img: HTMLImageElement) => ({
    width: img.getBoundingClientRect().width, natural: img.naturalWidth,
  }));
  expect(size.width).toBeLessThanOrEqual(size.natural + 1);
  expect(size.width).toBeLessThan(250);
  await images.first().evaluate((img: HTMLImageElement) => { img.src = "data:image/svg+xml,invalid"; });
  await expect(diagrams.first()).toContainText("图表渲染失败");
  await expect(diagrams.first().locator("pre")).toContainText("A --> B");
});
