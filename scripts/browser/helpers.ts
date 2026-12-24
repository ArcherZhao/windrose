import { randomUUID } from "node:crypto";
import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { projectId, toolId } from "./fixtures.ts";

export const input = (page: Page) => page.getByRole("textbox", { name: "指令", exact: true });
export const send = (page: Page) => page.getByRole("button", { name: "提交派发", exact: true });
export const sessionToolbar = (page: Page) => page.getByRole("group", { name: "派发工具栏", exact: true });

export const sessionSwitch = (page: Page) => sessionToolbar(page).getByRole("button", { name: "切换会话", exact: true });

export async function openSessionMenu(page: Page) {
  const menu = page.getByRole("group", { name: "切换会话", exact: true });
  if (!await menu.isVisible()) await sessionSwitch(page).click();
  await expect(menu).toBeVisible();
  return menu;
}

export async function chooseSessionMode(page: Page, mode: "new" | "recent" | "existing") {
  const toolbar = sessionToolbar(page);
  await expect(toolbar).toBeVisible();
  if (mode === "existing") {
    if (await page.getByRole("combobox", { name: "已有会话", exact: true }).isVisible()) return;
    await (await openSessionMenu(page)).getByRole("button", { name: /^选择.*的已有会话…$/ }).click();
    return;
  }
  if (mode === "new") {
    if (await sessionSwitch(page).getAttribute("data-kind") !== "new") {
      await (await openSessionMenu(page)).getByRole("button", { name: "新会话", exact: true }).click();
    }
  } else {
    await (await openSessionMenu(page)).locator(".session-menu-row:has(.session-menu-badge) .session-menu-option").click();
  }
  await expect(toolbar).toHaveAttribute("data-session-mode", mode);
}

// 远端工作机和工作机队列收在侧栏的工作机切换面板里。
export async function openWorkstationPanel(page: Page) {
  const panel = page.locator("#task-sidebar .sidebar-workstation");
  await expect(panel).toBeVisible();
  if (!await panel.evaluate(element => (element as HTMLDetailsElement).open)) {
    await panel.locator("summary.sidebar-workstation-switch").click();
  }
}

export async function openPendingNotice(page: Page, name: "待核对提交" | "待恢复派发") {
  const notice = page.getByRole("region", { name, exact: true });
  await expect(notice).toBeVisible();
  const toggle = notice.locator("summary");
  if (await toggle.isVisible() && !await toggle.evaluate(element => element.closest("details")?.open)) {
    await toggle.click();
  }
  return notice;
}

export function isBoundRequest(url: string | URL, path: string) {
  return /^\/api\/workstations\/[a-f\d-]+(\/api\/.*)$/i.exec(new URL(url).pathname)?.[1] === path;
}

export async function submit(page: Page, instruction: string) {
  await page.getByRole("combobox", { name: "项目", exact: true }).selectOption(projectId);
  await input(page).fill(instruction);
  await send(page).click();
}

export async function createDeliveredTask(origin: string, request: APIRequestContext, instruction: string, collectDiffs = false) {
  const response = await request.post(`${origin}/api/tasks`, {
    headers: { "Idempotency-Key": randomUUID() },
    data: { projectId, toolId: collectDiffs ? "codex" : toolId, instruction, ...(collectDiffs ? { collectDiffs: true } : {}) },
  });
  expect(response.status()).toBe(201);
  const { taskId } = await response.json();
  await expect.poll(async () => {
    const task = await (await request.get(`${origin}/api/tasks/${taskId}`)).json();
    return task.assignments[0].state;
  }).toBe("succeeded");
  return taskId;
}

export async function taskAssignments(origin: string, request: APIRequestContext, taskId: string) {
  return (await (await request.get(`${origin}/api/tasks/${taskId}`)).json()).assignments;
}

export async function addRound(origin: string, request: APIRequestContext, taskId: string,
  fields: { instruction: string; sessionId?: string; resumeFromAssignmentId?: string; toolId?: string }, state = "succeeded") {
  const response = await request.post(`${origin}/api/tasks/${taskId}/assignments`, {
    headers: { "Idempotency-Key": randomUUID() }, data: { toolId, ...fields },
  });
  expect(response.status()).toBe(201);
  const { assignmentId } = await response.json();
  await expect.poll(async () => (await taskAssignments(origin, request, taskId)).at(-1).state).toBe(state);
  return assignmentId;
}

/** Opens the fork menu in a reply toolbar and picks one fork point (the menu renders outside the card). */
export async function pickFork(page: Page, card: Locator, name: string | RegExp) {
  await card.getByRole("button", { name: "历史分叉", exact: true }).click();
  await page.getByRole("menuitem", { name }).click();
}
