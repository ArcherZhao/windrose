import { randomUUID } from "node:crypto";
import { expect, type Locator } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

const viewportSelector = '.workspace-scroll[aria-label="任务内容"]';
const repeated = "同一段重复文字，仅靠文字匹配无法恢复位置。";
const markdown = Array.from({ length: 48 }, (_, index) =>
  `## 阅读章节 ${index + 1}\n\n${repeated}\n\n- 项目 ${index + 1}\n\n\`\`\`js\nconst number = ${index + 1};\n\`\`\``).join("\n\n");

async function takeOverReading(fallback: Locator) {
  const page = fallback.page();
  const viewport = page.locator(viewportSelector);
  const before = await viewport.evaluate(element => element.scrollTop);
  const box = (await viewport.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, before > 200 ? -300 : 300);
  await expect.poll(() => viewport.evaluate(element => element.scrollTop)).not.toBe(before);
}

async function placeSourceLine(fallback: Locator, source: string, occurrence: number) {
  return fallback.evaluate((element, { source, occurrence, viewportSelector }) => {
    const text = element.firstChild!;
    let start = -1;
    for (let i = 0; i <= occurrence; i++) start = text.textContent!.indexOf(source, start + 1);
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + 1);
    const viewport = document.querySelector(viewportSelector)!;
    // Put the first line just above the viewport top so the visible text
    // position belongs to this repeated paragraph, rather than a blank gap.
    viewport.scrollTop += range.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 2;
    const readOffset = () => range.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    // Observe the exact raw coordinate immediately before the delayed
    // formatter replaces it, rather than assuming the scroll never changed.
    element.closest(".message-markdown")!.addEventListener("windrose:before-markdown", () => {
      (window as any).__sourceBeforeMarkdown = { offset: readOffset(), scrollTop: viewport.scrollTop };
    }, { once: true });
    return { offset: readOffset(), start };
  }, { source, occurrence, viewportSelector });
}

async function textLineOffset(paragraph: Locator) {
  return paragraph.evaluate((element, viewportSelector) => {
    const text = element.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    return range.getBoundingClientRect().top - document.querySelector(viewportSelector)!.getBoundingClientRect().top;
  }, viewportSelector);
}

const codeLines = Array.from({ length: 140 }, (_, index) => `const value_${index} = ${index};`);
const longCode = "# 代码前文\n\n" + "说明文字。\n\n".repeat(12) + "\`\`\`js\n" +
  codeLines.join("\n") + "\n\`\`\`\n\n" + "代码之后。\n\n".repeat(50);
const longList = "# 列表前文\n\n" + "- 同一列表项\n".repeat(140) + "\n" + "列表之后。\n\n".repeat(50);

const longMixedTail = "**粗体开头**\n" + Array.from({ length: 135 }, (_, index) => `单换行正文第 ${index + 1} 行`).join("\n");

const cases = [
  { name: "重复段落", markdown, raw: repeated, occurrence: 24, heading: "阅读章节 25" },
  { name: "超长代码", markdown: longCode, raw: codeLines[85], occurrence: 0, heading: "代码前文" },
  { name: "超长列表", markdown: longList, raw: "- 同一列表项", occurrence: 84, heading: "列表前文" },
  { name: "粗体开头的单换行长段落", markdown: longMixedTail, raw: "单换行正文第 86 行", occurrence: 0, heading: "" },
];

for (const fixture of cases) for (const navigate of [false, true]) {
  test(`Markdown 延迟就绪时${navigate ? "离开再返回" : "原地升级"}恢复${fixture.name}的源位置`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "跨排版阅读恢复");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const base = data.assignments[0];
    const records = [
      { ...base, conversationKey: "A", sessionId: "A", result: { resultId: randomUUID(), text: fixture.markdown } },
      { ...base, assignmentId: randomUUID(), turn: 2, conversationKey: "B", sessionId: "B", result: { resultId: randomUUID(), text: "另一个会话" } },
    ];
    await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments: records } }));
    const gate = Promise.withResolvers<void>();
    await page.route(/\/dispatch-markdown-[^/]+\.js$/, async route => {
      await gate.promise;
      await route.continue();
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    try {
      await page.goto(`${origin}/?task=${taskId}#assignment-${base.assignmentId}`, { waitUntil: "domcontentloaded" });
      const card = page.locator("#assignment-" + base.assignmentId);
      const fallback = card.locator(".message-markdown-fallback");
      await expect(fallback).toContainText(fixture.raw);
      const desired = await placeSourceLine(fallback, fixture.raw, fixture.occurrence);
      const target = fixture.name === "重复段落" ? card.getByText(repeated, { exact: true }).nth(fixture.occurrence)
        : fixture.name === "超长代码" ? card.locator('[data-streamdown="code-block-body"] pre code > span').nth(85)
        : fixture.name === "超长列表" ? card.getByRole("listitem").nth(fixture.occurrence)
        : card.locator(".message-markdown p");
      if (navigate) {
        await page.locator("#collaboration-node-" + records[1].assignmentId).click();
        await expect(page.locator("#assignment-" + records[1].assignmentId)).toBeVisible();
        gate.resolve();
        await expect(page.locator("#assignment-" + records[1].assignmentId + " p").getByText("另一个会话", { exact: true })).toBeVisible();
        await page.goBack();
        const saved = await page.evaluate(() => history.state.taskReading.saved);
        expect(saved.part).toMatchObject({ resultId: records[0].result.resultId, source: desired.start });
        expect(JSON.stringify(saved)).not.toContain(fixture.raw);
      } else gate.resolve();
      if (fixture.heading) await expect(card.getByRole("heading", { name: fixture.heading })).toBeVisible();
      await expect(target).toBeAttached();
      const offset = () => fixture.name === "重复段落" ? textLineOffset(target)
        : fixture.name === "粗体开头的单换行长段落" ? target.evaluate((element, { raw, viewportSelector }) => {
          const node = element.lastChild!;
          const start = node.textContent!.indexOf(raw);
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + 1);
          return range.getBoundingClientRect().top - document.querySelector(viewportSelector)!.getBoundingClientRect().top;
        }, { raw: fixture.raw, viewportSelector })
        : target.evaluate((element, viewportSelector) => element.getBoundingClientRect().top -
          document.querySelector(viewportSelector)!.getBoundingClientRect().top, viewportSelector);
      await expect.poll(async () => Math.abs(await offset() - desired.offset)).toBeLessThanOrEqual(2);
      await expect(target).toBeInViewport();
      if (fixture.name === "超长代码") {
        await expect.poll(() => card.locator('[data-streamdown="code-block-body"]').evaluate(element => element.scrollTop)).toBeGreaterThan(0);
        await expect(target).toHaveText(fixture.raw);
      }
    } finally {
      gate.resolve();
    }
  });
}


const mixedLines = Array.from({ length: 135 }, (_, index) =>
  index % 3 === 0 ? `**粗体第${index + 1}行** 附加 [链接](https://example.com) 和 \`代码\``
    : index % 3 === 1 ? `[链接第${index + 1}行](https://example.com) 附加 **粗体** 和 \`代码\``
    : `\`代码第${index + 1}行\` 附加 [链接](https://example.com) 和 **粗体**`);
const mixedMarkdown = mixedLines.join("\n");
const mixedTargets = [
  { raw: "**粗体第85行**", shown: "粗体第85行" },
  { raw: "[链接第86行](https://example.com)", shown: "链接第86行" },
  { raw: "`代码第87行`", shown: "代码第87行" },
];

for (const live of [false, true]) for (const navigate of [false, true]) {
  test(`${live ? "流式预览" : "正式正文"}混排行内标记${navigate ? "离开再返回" : "原地升级"}保持长段落中部位置`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "行内排版阅读恢复");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const base = data.assignments[0];
    const records = [
      { ...base, conversationKey: "A", sessionId: "A", ...(live
        ? { state: "running", finishedAt: null, result: null }
        : { result: { resultId: randomUUID(), text: mixedMarkdown } }) },
      { ...base, assignmentId: randomUUID(), turn: 2, conversationKey: "B", sessionId: "B", result: { resultId: randomUUID(), text: "另一个会话" } },
    ];
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), taskEvents: false } });
    });
    await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments: records } }));
    await page.route(url + "/status**", route => route.fulfill({ json: { ...data,
      version: data.version, resumeRevision: data.resumeRevision, liveAssignments: live ? [{
        assignmentId: base.assignmentId, stage: "running", revision: 1, serverTime: new Date().toISOString(),
        preview: mixedMarkdown, partsRevision: 1, parts: [{ type: "text", id: "mixed", messageId: "mixed", text: mixedMarkdown }],
      }] : [] } }));
    const gate = Promise.withResolvers<void>();
    await page.route(/\/dispatch-markdown-[^/]+\.js$/, async route => {
      await gate.promise;
      await route.continue();
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    try {
      await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${base.assignmentId}`, { waitUntil: "domcontentloaded" });
      const card = page.locator("#assignment-" + base.assignmentId);
      const fallback = card.locator(".message-markdown-fallback");
      const anchor = mixedTargets[1];
      await expect(fallback).toContainText(anchor.raw);
      if (live) await takeOverReading(fallback);
      const desired = await placeSourceLine(fallback, anchor.raw, 0);
      async function switchAway() {
        await page.locator("#collaboration-node-" + records[1].assignmentId).click();
        await expect(page.locator("#assignment-" + records[1].assignmentId)).toBeVisible();
      }
      if (navigate) {
        await switchAway();
        gate.resolve();
        await expect(page.locator("#assignment-" + records[1].assignmentId + " p").getByText("另一个会话", { exact: true })).toBeVisible();
        await page.goBack();
        const saved = await page.evaluate(() => history.state.taskReading.saved.part);
        expect(Math.abs(saved.offset - desired.offset)).toBeLessThanOrEqual(2);
        expect(saved.source).toBe(desired.start);
      } else gate.resolve();
      const target = card.getByText(anchor.shown, { exact: true });
      await expect(target).toBeAttached();
      if (!navigate) {
        const before = await page.evaluate(() => (window as any).__sourceBeforeMarkdown);
        expect(before).toBeDefined();
        expect(Math.abs(before.offset - desired.offset), `升级前 scrollTop=${before.scrollTop}`).toBeLessThanOrEqual(2);
      }
      await expect.poll(async () => Math.abs(await textLineOffset(target) - desired.offset)).toBeLessThanOrEqual(2);
      await expect(target).toBeInViewport();

      // Once formatted, reading positions inside each inline component must
      // also survive history navigation without relying on matching text.
      for (const candidate of mixedTargets) {
        const formatted = card.getByText(candidate.shown, { exact: true });
        const offset = await formatted.evaluate((element, viewportSelector) => {
          const range = document.createRange();
          range.setStart(element.firstChild!, 0);
          range.setEnd(element.firstChild!, 1);
          const viewport = document.querySelector(viewportSelector)!;
          viewport.scrollTop += range.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 2;
          return range.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        }, viewportSelector);
        await switchAway();
        await page.goBack();
        await expect(formatted).toBeAttached();
        await expect.poll(async () => Math.abs(await textLineOffset(formatted) - offset)).toBeLessThanOrEqual(2);
        await expect(formatted).toBeInViewport();
      }
    } finally {
      gate.resolve();
    }
  });
}

const repeatLine = "重复长正文行，用出现次数严格定位。";
const normalizedCases = [
  { name: "流式 CRLF", live: true, text: Array.from({length: 135}, () => repeatLine).join("\r\n") },
  { name: "正式图片后的段落", live: false, text: "![插图](https://example.com/img)\n" + Array.from({length: 135}, () => repeatLine).join("\n") },
  { name: "正式转义与实体后的段落", live: false, text: "说明\\_x &amp; &#x4e2d;\n" + Array.from({length: 135}, () => repeatLine).join("\n") },
];

for (const fixture of normalizedCases) for (const navigate of [false, true]) {
  test(`${fixture.name}${navigate ? "离开再返回" : "原地升级"}恢复重复正文的第86行`, async ({ page, request, workstation }) => {
    const { origin } = workstation;
    const taskId = await createDeliveredTask(origin, request, "行坐标恢复");
    const url = `${origin}/api/tasks/${taskId}`;
    const data = await (await request.get(url)).json();
    const base = data.assignments[0];
    const records = [
      { ...base, conversationKey: "A", sessionId: "A", ...(fixture.live
        ? { state: "running", finishedAt: null, result: null }
        : { result: { resultId: randomUUID(), text: fixture.text } }) },
      { ...base, assignmentId: randomUUID(), turn: 2, conversationKey: "B", sessionId: "B", result: { resultId: randomUUID(), text: "另一个会话" } },
    ];
    await page.route("**/api/bootstrap", async route => {
      const response = await route.fetch();
      await route.fulfill({ json: { ...await response.json(), taskEvents: false } });
    });
    await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments: records } }));
    await page.route(url + "/status**", route => route.fulfill({ json: { ...data,
      version: data.version, resumeRevision: data.resumeRevision, liveAssignments: fixture.live ? [{
        assignmentId: base.assignmentId, stage: "running", revision: 1, serverTime: new Date().toISOString(),
        preview: fixture.text, partsRevision: 1, parts: [{ type: "text", id: "line", messageId: "line", text: fixture.text }],
      }] : [] } }));
    const gate = Promise.withResolvers<void>();
    await page.route(/\/dispatch-markdown-[^/]+\.js$/, async route => {
      await gate.promise;
      await route.continue();
    });
    await page.setViewportSize({ width: 1440, height: 1000 });
    try {
      await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${base.assignmentId}`, { waitUntil: "domcontentloaded" });
      const card = page.locator("#assignment-" + base.assignmentId);
      const fallback = card.locator(".message-markdown-fallback");
      await expect(fallback).toContainText(repeatLine);
      if (fixture.live) await takeOverReading(fallback);
      const desired = await placeSourceLine(fallback, repeatLine, 85);
      if (navigate) {
        await page.locator("#collaboration-node-" + records[1].assignmentId).click();
        await expect(page.locator("#assignment-" + records[1].assignmentId)).toBeVisible();
        gate.resolve();
        await expect(page.locator("#assignment-" + records[1].assignmentId + " p").getByText("另一个会话", { exact: true })).toBeVisible();
        await page.goBack();
        const saved = await page.evaluate(() => history.state.taskReading.saved.part);
        expect(saved.source).toBe(desired.start);
        expect(Math.abs(saved.offset - desired.offset)).toBeLessThanOrEqual(2);
      } else gate.resolve();
      const target = card.locator(".message-markdown p").filter({ hasText: repeatLine });
      await expect(target).toBeVisible();
      if (!navigate) {
        const before = await page.evaluate(() => (window as any).__sourceBeforeMarkdown);
        expect(before).toBeDefined();
        expect(Math.abs(before.offset - desired.offset), `升级前 scrollTop=${before.scrollTop}`).toBeLessThanOrEqual(2);
      }
      const offset = () => target.evaluate((element, { repeatLine, viewportSelector }) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let count = 0, current;
        while ((current = walker.nextNode())) {
          let index = -1;
          while ((index = current.textContent!.indexOf(repeatLine, index + 1)) !== -1) {
            if (count++ !== 85) continue;
            const range = document.createRange();
            range.setStart(current, index);
            range.setEnd(current, index + 1);
            return range.getBoundingClientRect().top - document.querySelector(viewportSelector)!.getBoundingClientRect().top;
          }
        }
        throw Error("目标重复行缺失");
      }, { repeatLine, viewportSelector });
      await expect.poll(async () => Math.abs(await offset() - desired.offset)).toBeLessThanOrEqual(2);
    } finally {
      gate.resolve();
    }
  });
}

test("跨会话定位后移除显式锚点，沿用本任务新选中轮并可回到原会话", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "任务内阅读记忆");
  const url = origin + "/api/tasks/" + taskId;
  const task = await (await request.get(url)).json();
  const base = task.assignments[0];
  const assignments = ["A", "B", "A"].map((sessionId, i) => ({
    ...base, turn: i + 1, sessionId, conversationKey: sessionId, assignmentId: randomUUID(),
    result: { ...base.result, resultId: randomUUID(), text: "阅读记忆第 " + (i + 1) + " 轮" },
  }));
  await page.route(url + "?**", route => route.fulfill({ json: { ...task, assignments } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + "/?task=" + taskId);
  const point = (index: number) => page.locator("#collaboration-node-" + assignments[index].assignmentId);
  await expect(point(2)).toHaveAttribute("aria-current", "location");
  await point(1).click();
  await expect(page.locator("#assignment-" + assignments[1].assignmentId)).toBeFocused();
  await expect(page.getByRole("button", { name: "返回原位置" })).toBeVisible();
  await page.evaluate(() => { location.hash = ""; });
  await expect(page.getByRole("button", { name: "返回原位置" })).toHaveCount(0);
  await expect(point(1)).toHaveAttribute("aria-current", "location");
  await expect(page.getByText("阅读记忆第 2 轮", { exact: true })).toBeInViewport();
  await page.goBack();
  await expect(page.getByRole("button", { name: "返回原位置" })).toBeVisible();
  await page.goBack();
  await expect(point(2)).toHaveAttribute("aria-current", "location");
  await expect(point(1)).toBeFocused();
});

test("返回原会话恢复已折叠的父会话后续工作，保留其他后续工作的展开状态", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "后续工作阅读恢复");
  const url = origin + "/api/tasks/" + taskId;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const assignments = ["B", "A"].map((sessionId, index) => ({ ...base, assignmentId: randomUUID(),
    turn: index + 1, instruction: "指令 " + sessionId, conversationKey: sessionId, sessionId,
    result: { ...base.result, resultId: randomUUID(), text: "正文 " + sessionId } }));
  const [b, a] = assignments;
  a.processFeedback = { parts: [], subagents: ["一", "二"].map((label, i) => ({
    childKey: "followup-" + i, sessionId: "root", parentId: "root",
    title: "父会话后续工作" + label, text: "日志内容\n".repeat(60),
    state: "idle", generation: 1, cancelSupported: false,
  })) };
  await page.route(url + "?**", route => route.fulfill({ json: { ...data, assignments } }));
  await page.setViewportSize({ width: 1440, height: 820 });
  await page.goto(origin + "/?task=" + taskId);
  const closed = page.locator("details.handoff-history", { hasText: "父会话后续工作一" });
  const opened = page.locator("details.handoff-history", { hasText: "父会话后续工作二" });
  await expect(closed).toHaveJSProperty("open", true);
  await expect(opened).toHaveJSProperty("open", true);
  await closed.locator("summary").click();
  await expect(closed).toHaveJSProperty("open", false);
  await page.locator("#collaboration-node-" + b.assignmentId).click();
  await expect(page.locator("#assignment-" + b.assignmentId)).toBeVisible();
  await page.getByRole("button", { name: "返回原位置" }).click();
  await expect(closed).toHaveJSProperty("open", false);
  await expect(opened).toHaveJSProperty("open", true);
});
