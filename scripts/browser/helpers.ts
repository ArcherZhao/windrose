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

// Scroll-position tests use very long instructions to push content off-screen; keep them at full height.
export async function keepInstructionsUnfolded(page: Page) {
  await page.addInitScript(() => document.addEventListener("DOMContentLoaded", () => {
    const style = document.createElement("style");
    style.textContent = ".instruction[data-folded] { max-block-size: none !important; }";
    document.head.append(style);
  }));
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

export async function readTaskSnapshot(origin: string, taskId: string, headers?: Record<string, string>) {
  const response = await fetch(`${origin}/api/tasks/${encodeURIComponent(taskId)}/events`, {
    headers: { Accept: "text/event-stream", ...headers },
    signal: AbortSignal.timeout(5000),
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`事件流在首帧快照前关闭: ${taskId}`);
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const frame = JSON.parse(line.slice(6));
        if (frame.type === "snapshot") return frame;
      }
      const last = buffer.lastIndexOf("\n");
      if (last >= 0) buffer = buffer.slice(last + 1);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export type MockTaskEventResult =
  | { status: number; json?: unknown; headers?: Record<string, string> }
  | { abort: true }
  | { snapshot: Record<string, unknown> }
  | Record<string, unknown>;

/**
 * Intercepts GET /api/tasks/:taskId/events in the page with a controllable SSE stream
 * that stays open (avoiding stale disconnect banners) and supports dynamic pushes/closes.
 * Call before page.goto().
 */
export async function mockTaskEvents(
  page: Page,
  taskId: string,
  initialHandler?: () => Promise<MockTaskEventResult> | MockTaskEventResult,
) {
  const id = randomUUID().replace(/-/g, "").slice(0, 12);
  const callbackName = `__windroseMockEvents_${id}`;
  let handler = initialHandler;
  let connections = 0;

  await page.exposeFunction(callbackName, async () => {
    connections++;
    if (!handler) return { passThrough: true };
    const result = await handler();
    if (result && typeof result === "object" && ("status" in result || "abort" in result || "snapshot" in result)) {
      return result;
    }
    return { snapshot: result };
  });

  await page.addInitScript(({ taskId: targetTaskId, callbackName: cbName, key }) => {
    const suffix = `/api/tasks/${encodeURIComponent(targetTaskId)}/events`;
    const originalFetch = window.fetch.bind(window);
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const encoder = new TextEncoder();
    const api = {
      push(snapshot: Record<string, unknown>) {
        const payload = encoder.encode(`data: ${JSON.stringify({ type: "snapshot", ...snapshot })}\n\n`);
        for (const controller of streams) {
          try { controller.enqueue(payload); } catch { /* closed */ }
        }
      },
      close() {
        for (const controller of [...streams]) {
          streams.delete(controller);
          try { controller.close(); } catch { /* closed */ }
        }
      },
      count() { return streams.size; },
    };
    (window as Record<string, unknown>)[key] = api;
    window.fetch = async (inputArg, init) => {
      const url = new URL(inputArg instanceof Request ? inputArg.url : String(inputArg), location.href);
      if (url.pathname === suffix || url.pathname.endsWith(suffix)) {
        const result = await (window as Record<string, () => Promise<Record<string, unknown>>>)[cbName]();
        if (result?.passThrough) return originalFetch(inputArg, init);
        if (result?.abort) throw new TypeError("Failed to fetch");
        if (typeof result?.status === "number") {
          return new Response(result.json !== undefined ? JSON.stringify(result.json) : null, {
            status: result.status,
            headers: {
              ...(result.json !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}),
              ...((result.headers as Record<string, string>) ?? {}),
            },
          });
        }
        const snapshot = result?.snapshot as Record<string, unknown> | undefined;
        let activeController: ReadableStreamDefaultController<Uint8Array> | undefined;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            activeController = controller;
            streams.add(controller);
            if (snapshot) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: "snapshot", ...snapshot })}\n\n`));
            }
          },
          cancel() {
            if (activeController) streams.delete(activeController);
          },
        });
        init?.signal?.addEventListener("abort", () => {
          if (activeController) {
            streams.delete(activeController);
            try { activeController.close(); } catch { /* closed */ }
          }
        }, { once: true });
        return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
      }
      return originalFetch(inputArg, init);
    };
  }, { taskId, callbackName, key: `__windroseMockEventsCtrl_${id}` });

  const ctrlKey = `__windroseMockEventsCtrl_${id}`;
  return {
    setHandler(next: () => Promise<MockTaskEventResult> | MockTaskEventResult) { handler = next; },
    get connections() { return connections; },
    async waitForConnection() {
      await expect.poll(() => page.evaluate(k => ((window as Record<string, { count(): number }>)[k]?.count() ?? 0), ctrlKey)).toBeGreaterThan(0);
    },
    async push(snapshot: Record<string, unknown>) {
      await page.evaluate(({ k, s }) => (window as Record<string, { push(v: Record<string, unknown>): void }>)[k]?.push(s), { k: ctrlKey, s: snapshot });
    },
    async close() {
      await page.evaluate(k => (window as Record<string, { close(): void }>)[k]?.close(), ctrlKey);
    },
  };
}
