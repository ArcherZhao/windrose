import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test } from "./fixtures.ts";
import { createDeliveredTask } from "./helpers.ts";

test("compact 缓存命中行在补读、同会话前插和交接往返时保持业务身份", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const taskId = await createDeliveredTask(origin, request, "缓存行身份");
  const url = `${origin}/api/tasks/${taskId}`;
  const data = await (await request.get(url)).json();
  const base = data.assignments[0];
  const record = (session: string, instruction: string, turn: number, text: string) => ({
    ...base, assignmentId: randomUUID(), turn, sessionId: session, conversationKey: session, instruction,
    result: { ...base.result, resultId: randomUUID(), text },
  });
  // A long loaded row disables speculative adjacency in this fixture, so the
  // second request can be delivered independently of the first cached result.
  const first = record("A", "甲首轮", 1, "甲首轮正文\n\n" + "完整段落。".repeat(1000));
  const cached = record("A", "甲需缓存轮", 2, "甲缓存正文\n\n" + "甲段落。\n\n".repeat(36));
  // Keep the deferred row outside the prefetch margin while opening and
  // focusing the cached row's raw text, even with a busy render thread.
  const spacer = record("A", "甲中间长轮", 3, "甲中间正文\n\n" + "远处内容。".repeat(1200));
  const deferred = record("A", "甲局部到达轮", 4, "甲补读正文");
  const other = {
    ...record("B", "乙接手轮", 5, "乙接手正文"),
    sourceResultId: cached.result.resultId, sourceRange: { start: 0, end: 5 },
  };
  const startedAt = new Date().toISOString();
  const live = { ...record("B", "乙执行中", 6, ""), state: "running", startedAt, finishedAt: null, result: null };
  const inserted = record("A", "甲补入首轮", 1, "甲新增正文");
  const missing = new Set([cached.assignmentId, deferred.assignmentId, other.assignmentId]);
  let records = [first, cached, spacer, deferred, other, live];
  let version = "identity-1";
  let revision = 0;
  const details: string[] = [];
  const reads: string[] = [];
  const deferredBody = Promise.withResolvers<void>();
  await page.route(url + "?**", async route => {
    const query = new URL(route.request().url()).searchParams;
    if (query.get("view") !== "bodies") {
      expect(query.get("view")).toBe("compact");
      details.push(version);
      const assignments = records.map(item => missing.has(item.assignmentId) ?
        { ...item, instruction: undefined, result: { resultId: item.result.resultId }, bodiesLoaded: false } :
        { ...item, bodiesLoaded: true });
      return route.fulfill({ json: { ...data, version, view: "compact", assignments } });
    }
    const ids = query.get("ids")!.split(",");
    reads.push(...ids);
    if (ids.includes(deferred.assignmentId)) await deferredBody.promise;
    const bodies = ids.map(id => {
      const { assignmentId, instruction, result } = records.find(item => item.assignmentId === id)!;
      return { assignmentId, instruction, result };
    });
    return route.fulfill({ json: { version, bodies } });
  });
  await page.route(url + "/status**", route => route.fulfill({ json: {
    ...data, version, resumeRevision: data.resumeRevision, liveAssignments: [{
      assignmentId: live.assignmentId, stage: "running", startedAt, revision: ++revision,
      serverTime: new Date().toISOString(), preview: "乙执行反馈", parts: [],
    }],
  } }));
  await page.setViewportSize({ width: 1440, height: 900 });
  const card = (id: string) => page.locator("#assignment-" + id);
  const cards = page.locator("article[data-assignment]");
  const cardIds = () => cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-assignment")));
  const cachedCard = card(cached.assignmentId);
  const raw = cachedCard.locator(".message-result-original");
  const summary = raw.getByText("查看正式原文", { exact: true });

  try {
    await page.goto(`${origin}/?task=${taskId}&live=poll#assignment-${cached.assignmentId}`);
    await expect(cachedCard.getByText("甲缓存正文", { exact: true })).toBeInViewport();
    expect(reads.filter(id => id === cached.assignmentId)).toHaveLength(1);
    await summary.click();
    await expect(raw).toHaveJSProperty("open", true);
    const originalSummary = await summary.elementHandle();
    expect(reads).not.toContain(deferred.assignmentId);

    await page.locator("#collaboration-node-" + deferred.assignmentId).click();
    await expect.poll(() => reads.includes(deferred.assignmentId)).toBe(true);
    await expect(card(deferred.assignmentId)).toHaveAttribute("data-body-pending", "true");
    // Explicitly take over focus while the selected target is waiting. It
    // remains required even if the user scrolls back to the cached result.
    await summary.click();
    await summary.click();
    await expect(summary).toBeFocused();
    deferredBody.resolve();
    await expect(card(deferred.assignmentId).getByText("甲补读正文", { exact: true })).toBeVisible();
    await expect(summary).toBeFocused();
    await expect(raw).toHaveJSProperty("open", true);
    expect(await summary.evaluate((element, original) => element === original, originalSummary)).toBe(true);

    // The new compact detail still omits the already cached bodies. Move
    // their list positions without changing their assignment or result IDs.
    records = [inserted, ...records.map(item => ({ ...item, turn: item.turn + 1 }))];
    version = "identity-2";
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(cardIds).toEqual([inserted, first, cached, spacer, deferred].map(item => item.assignmentId));
    expect(details).toContain(version);
    expect(await summary.evaluate((element, original) => element === original, originalSummary)).toBe(true);
    await expect(summary).toBeFocused();
    await expect(raw).toHaveJSProperty("open", true);
    await expect(cachedCard.locator("#result-" + cached.result.resultId)).toHaveCount(1);
    expect(reads.filter(id => id === cached.assignmentId)).toHaveLength(1);
    expect(reads.filter(id => id === deferred.assignmentId)).toHaveLength(1);

    // The cached result is also the real handoff source. Its opened raw text
    // must remain tied to A, and history must restore the original branch.
    const branch = cachedCard.getByRole("button", { name: /交接给/ });
    await branch.click();
    const otherCard = card(other.assignmentId);
    await expect(otherCard.getByText("乙接手正文", { exact: true })).toBeInViewport();
    await expect(otherCard).toBeFocused();
    await expect(otherCard.locator(".message-result-original")).toHaveJSProperty("open", false);
    expect(await cardIds()).toEqual([other, live].map(item => item.assignmentId));
    await expect(cachedCard).toHaveCount(0);
    await page.goBack();
    await expect(branch).toBeFocused();
    await expect(raw).toHaveJSProperty("open", true);
    expect(await cardIds()).toEqual([inserted, first, cached, spacer, deferred].map(item => item.assignmentId));
    await expect(cachedCard.locator("#result-" + cached.result.resultId)).toHaveCount(1);
    await expect(otherCard).toHaveCount(0);

    await page.goForward();
    await expect(otherCard.getByText("乙接手正文", { exact: true })).toBeInViewport();
    await expect(otherCard).toBeFocused();
    await expect(otherCard.locator(".message-result-original")).toHaveJSProperty("open", false);
    await page.goBack();
    await expect(branch).toBeFocused();
    await expect(raw).toHaveJSProperty("open", true);
    const lastRevision = revision;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(() => revision).toBeGreaterThan(lastRevision);
    expect(reads.slice().sort()).toEqual([...missing].sort());
  } finally {
    deferredBody.resolve();
  }
});
