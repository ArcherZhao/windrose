import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { projectId, test } from "./fixtures.ts";
import { addRound, createDeliveredTask, taskAssignments } from "./helpers.ts";

test.use({ workstationMode: "organize" });

const banner = (page: Page) => page.getByRole("region", { name: "PA 整理建议" });
const notice = (page: Page, text: string | RegExp) => page.locator(".workspace-notice", { hasText: text });

async function titled(origin: string, request: APIRequestContext, instruction: string, title: string) {
  const taskId = await createDeliveredTask(origin, request, instruction);
  const { workstationUuid } = await (await request.get(`${origin}/api/bootstrap`)).json();
  const response = await request.post(`${origin}/api/tasks/${taskId}/title`, {
    headers: { "Idempotency-Key": randomUUID(), "x-windrose-expected-workstation": workstationUuid },
    data: { title, expectedTitle: null },
  });
  expect(response.status()).toBe(200);
  return taskId;
}

// Task A holds sessions move-a and move-b; B is the target; C should be merged into B.
async function seed(origin: string, request: APIRequestContext) {
  const sourceId = await titled(origin, request, "验证默认续聊 move-a", "来源任务 A");
  const second = await addRound(origin, request, sourceId, { instruction: "验证默认续聊 move-b" });
  const targetId = await titled(origin, request, "目标任务内容", "目标任务 B");
  const mergeId = await titled(origin, request, "要并入的任务内容", "要并入的任务");
  return { sourceId, second, targetId, mergeId };
}

const pending = async (origin: string, request: APIRequestContext) =>
  (await (await request.get(`${origin}/api/pa/organize/proposals?projectId=${projectId}`)).json()).proposals;

test("任务页提示条：确认后按建议移动并重置到来源任务，拒绝后不再显示", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { sourceId, second, targetId, mergeId } = await seed(origin, request);
  const run = await request.post(`${origin}/api/pa/organize/run`, { data: { projectId } });
  expect((await run.json()).proposals).toHaveLength(2);

  await page.goto(`${origin}/?task=${sourceId}`);
  const moveItem = banner(page).getByRole("listitem");
  await expect(moveItem).toHaveCount(1);
  await expect(moveItem).toContainText("从任务「来源任务 A」移到任务「目标任务 B」");
  await expect(moveItem).toContainText("会话二在处理目标任务 B 的问题");
  await expect(moveItem.getByRole("link", { name: "查看" })).toHaveAttribute("href", new RegExp(targetId));
  await moveItem.getByRole("button", { name: "确认" }).click();
  await expect(notice(page, /已按 PA 建议将会话/)).toBeVisible();
  await expect(notice(page, /已按 PA 建议将会话/).getByRole("link", { name: "前往" })).toHaveAttribute("href", new RegExp(targetId));
  await expect(banner(page)).toHaveCount(0);
  await expect(page.locator(`#assignment-${second}`)).toHaveCount(0);
  expect((await taskAssignments(origin, request, targetId)).map((item: { assignmentId: string }) => item.assignmentId)).toContain(second);

  await page.goto(`${origin}/?task=${mergeId}`);
  const mergeItem = banner(page).getByRole("listitem");
  await expect(mergeItem).toContainText("把任务「要并入的任务」并入任务「目标任务 B」");
  await mergeItem.getByRole("button", { name: "拒绝" }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await pending(origin, request)).toEqual([]);
  await page.reload();
  await expect(page.getByRole("region", { name: "派发记录" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  expect(await taskAssignments(origin, request, mergeId)).toHaveLength(1);
});

test("项目菜单「让 PA 整理此项目」立即整理并列出建议，可在列表中确认；关闭的提示条不再显示", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { mergeId, targetId } = await seed(origin, request);
  // Opened on the merge target: the confirmation notice has nowhere else to go.
  await page.goto(`${origin}/?task=${targetId}`);
  await expect(banner(page)).toHaveCount(0);
  const heading = page.getByRole("complementary", { name: "任务侧栏" }).locator(".group-heading", { hasText: "浏览器测试项目" });
  await heading.click({ button: "right" });
  await page.getByRole("menuitem", { name: "让 PA 整理此项目" }).click();
  const dialog = page.locator("dialog.pa-organize-dialog");
  const list = dialog.getByRole("list", { name: "待处理的整理建议" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const merge = list.getByRole("listitem").filter({ hasText: "并入任务" });
  await merge.getByRole("button", { name: "确认" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(notice(page, /已按 PA 建议将任务/)).toBeVisible();
  await expect(notice(page, /已按 PA 建议将任务/).getByRole("link", { name: "前往" })).toHaveCount(0);
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${mergeId}`)).json()).lifecycle).toBe("archived");
  expect(await taskAssignments(origin, request, targetId)).toHaveLength(2);
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(dialog).toHaveCount(0);

  // The merge changed task B, so the remaining suggestion shows as expired and can be hidden.
  const item = banner(page).getByRole("listitem");
  await expect(item).toContainText("移到任务「目标任务 B」");
  await expect(item).toContainText("已过期");
  await expect(item.getByRole("button", { name: "确认" })).toBeDisabled();
  await item.getByRole("button", { name: "关闭此建议" }).click();
  await expect(banner(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("region", { name: "派发记录" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
  expect(await pending(origin, request)).toHaveLength(1);
});

test("PA 右侧栏「需要你处理」：展示整理建议、确认后刷新过期状态，窄屏显示计数并可拒绝", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { sourceId, targetId, mergeId } = await seed(origin, request);
  const run = await request.post(`${origin}/api/pa/organize/run`, { data: { projectId } });
  expect((await run.json()).proposals).toHaveLength(2);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?pa`);
  const rail = page.getByRole("complementary", { name: "跟进" });
  const needsYou = rail.getByRole("region", { name: "需要你处理" });
  await expect(needsYou.locator("h3")).toContainText("2");
  await expect(needsYou.getByRole("listitem")).toHaveCount(2);

  const mergeItem = needsYou.getByRole("listitem").filter({ hasText: "并入任务" });
  await expect(mergeItem).toContainText("浏览器测试项目");
  await expect(mergeItem).toContainText("两个任务在做同一件事");
  await expect(mergeItem.getByRole("link", { name: "来源任务" })).toHaveAttribute("href", new RegExp(mergeId));
  await expect(mergeItem.getByRole("link", { name: "目标任务" })).toHaveAttribute("href", new RegExp(targetId));

  const moveItem = needsYou.getByRole("listitem").filter({ hasText: "移到任务" });
  await expect(moveItem.getByRole("link", { name: "来源任务" })).toHaveAttribute("href", new RegExp(sourceId));
  await expect(moveItem.getByRole("link", { name: "目标任务" })).toHaveAttribute("href", new RegExp(targetId));

  await mergeItem.getByRole("button", { name: "确认" }).click();
  await expect(notice(page, /已按 PA 建议将任务/)).toBeVisible();
  await expect(notice(page, /已按 PA 建议将任务/).getByRole("link", { name: "前往" })).toHaveAttribute("href", new RegExp(targetId));
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${mergeId}`)).json()).lifecycle).toBe("archived");
  expect(await taskAssignments(origin, request, targetId)).toHaveLength(2);

  // Confirming the merge changed task B, so the remaining move suggestion refreshes to expired immediately.
  await expect(needsYou.locator("h3")).toContainText("1");
  await expect(needsYou.getByRole("listitem")).toHaveCount(1);
  await expect(moveItem).toContainText("已过期");
  await expect(moveItem).toContainText("拒绝后将不再推荐相同操作");
  await expect(moveItem.getByRole("button", { name: "确认" })).toBeDisabled();

  // Narrow viewport: badge shows the pending organize suggestion count and drawer allows rejecting it.
  await page.setViewportSize({ width: 390, height: 844 });
  const railButton = page.getByRole("region", { name: "个人助理对话" }).getByRole("button", { name: /^跟进/ });
  await expect(railButton).toContainText("1");
  await railButton.click();
  await expect(rail).toBeVisible();
  const mobileNeedsYou = rail.getByRole("region", { name: "需要你处理" });
  await expect(mobileNeedsYou.getByRole("listitem")).toHaveCount(1);
  await mobileNeedsYou.getByRole("button", { name: "拒绝" }).click();
  await expect(mobileNeedsYou).toHaveCount(0);
  await expect(railButton).not.toContainText("1");
  expect(await pending(origin, request)).toEqual([]);
});

test("PA 右侧栏：同 ID 建议重扫更新版本后，确认旧视图被 409 拦截并刷新为新版本", async ({ page, request, workstation }) => {
  const { origin } = workstation;
  const { targetId, mergeId } = await seed(origin, request);
  const firstRun = await (await request.post(`${origin}/api/pa/organize/run`, { data: { projectId } })).json();
  const oldMerge = firstRun.proposals.find((item: { kind: string }) => item.kind === "merge");
  expect(oldMerge?.version).toBeTruthy();

  let freezeEvents = false;
  let initialSnapshot: Record<string, unknown> | null = null;
  let countingAfterConfirm = false;
  let eventsAfterConfirm = 0;
  await page.route("**/api/pa/events*", async route => {
    if (countingAfterConfirm) eventsAfterConfirm += 1;
    if (freezeEvents && initialSnapshot) {
      await route.fulfill({ json: initialSnapshot });
      return;
    }
    const response = await route.fetch();
    const json = await response.json();
    if (!initialSnapshot) initialSnapshot = json;
    await route.fulfill({ response, json });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/?pa`);
  const rail = page.getByRole("complementary", { name: "跟进" });
  const needsYou = rail.getByRole("region", { name: "需要你处理" });
  const mergeItem = needsYou.getByRole("listitem").filter({ hasText: "并入任务" });
  await expect(mergeItem).toBeVisible();

  // Freeze stale UI snapshot, add a new session to mergeId, and rescan so the same proposal ID updates its version.
  freezeEvents = true;
  await addRound(origin, request, mergeId, { instruction: "重扫前新增的会话" });
  const secondRun = await (await request.post(`${origin}/api/pa/organize/run`, { data: { projectId } })).json();
  const updatedMerge = secondRun.proposals.find((item: { kind: string }) => item.kind === "merge");
  expect(updatedMerge.id).toBe(oldMerge.id);
  expect(updatedMerge.version).not.toBe(oldMerge.version);

  // Unfreeze right when the stale confirm is sent so the error-triggered refresh fetches the updated version.
  const staleResponse = page.waitForResponse(res => res.url().includes(`/api/pa/organize/proposals/${oldMerge.id}/decide`));
  const refreshedEvents = page.waitForResponse(async res => {
    if (!res.url().includes("/api/pa/events") || freezeEvents) return false;
    const data = await res.json().catch(() => null);
    return data?.organizeProposals?.some((item: { id: string; version: string }) =>
      item.id === updatedMerge.id && item.version === updatedMerge.version);
  });
  await page.route("**/api/pa/organize/proposals/*/decide", async route => {
    freezeEvents = false;
    await route.continue();
  });

  await mergeItem.getByRole("button", { name: "确认" }).click();
  expect((await staleResponse).status()).toBe(409);
  const staleAt = Date.now();
  await expect(mergeItem.getByRole("alert")).toContainText("建议已更新");
  expect((await (await request.get(`${origin}/api/tasks/${mergeId}`)).json()).lifecycle).toBe("active");
  await refreshedEvents;
  // Immediate wake on 409, well before the 2.5s periodic poll interval.
  expect(Date.now() - staleAt).toBeLessThan(1500);

  // Confirming again uses the refreshed version, succeeds, and triggers exactly one immediate /api/pa/events refresh.
  countingAfterConfirm = true;
  const confirmResponse = page.waitForResponse(res => res.url().includes(`/api/pa/organize/proposals/${updatedMerge.id}/decide`));
  const postConfirmEvents = page.waitForResponse(res => res.url().includes("/api/pa/events"));
  await mergeItem.getByRole("button", { name: "确认" }).click();
  expect((await confirmResponse).status()).toBe(200);
  await postConfirmEvents;
  await expect(notice(page, /已按 PA 建议将任务/)).toBeVisible();
  await page.waitForTimeout(400);
  expect(eventsAfterConfirm).toBe(1);
  await expect.poll(async () => (await (await request.get(`${origin}/api/tasks/${mergeId}`)).json()).lifecycle).toBe("archived");
  expect(await taskAssignments(origin, request, targetId)).toHaveLength(3);
});
