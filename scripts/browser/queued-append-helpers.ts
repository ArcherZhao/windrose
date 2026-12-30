import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";

export function queuedMessageFor(assignment: {
  toolId: string; sessionId?: string | null; targetSessionId?: string | null; conversationKey?: string;
}, instruction: string, turn: number) {
  const targetSessionId = assignment.sessionId ?? assignment.targetSessionId;
  return {
    assignmentId: randomUUID(), turn, toolId: assignment.toolId, instruction, state: "queued",
    targetSessionId, conversationKey: assignment.conversationKey ?? JSON.stringify([assignment.toolId, targetSessionId]),
  };
}

export const queuedMessages = (page: Page) => page.getByRole("region", { name: "排队消息" });

export function appendQueuedMessage(page: Page, assignmentId?: string) {
  const region = queuedMessages(page);
  return (assignmentId ? region.locator(`#assignment-${assignmentId}`) : region)
    .getByRole("button", { name: "立即追加", exact: true });
}
