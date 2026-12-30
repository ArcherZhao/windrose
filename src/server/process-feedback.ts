import type { DataUIPart, TextUIPart } from "ai";
import type { SessionCompactionSummary, SessionNoticeSummary, SubagentSnapshot, ToolActivity } from "../tools/adapter.ts";

export type LivePart = (TextUIPart & { id: string; messageId: string }) |
  (DataUIPart<{ activity: Omit<ToolActivity, "id"> }> & { id: string }) |
  (DataUIPart<{ thought: { text: string } }> & { id: string }) |
  (DataUIPart<{ notice: SessionNoticeSummary }> & { id: string }) |
  (DataUIPart<{ compaction: SessionCompactionSummary }> & { id: string }) |
  (DataUIPart<{ steer: { text: string; at: string; truncated?: true } }> & { id: string });

export type ProcessPart = LivePart | { type: "result-text"; id: string; start: number; end: number };
// Windrose stopped the background work of a delivered dispatch. limitMs is the wait limit that expired.
// A normal finish is not recorded.
export type BackgroundOutcome = { outcome: "timeout" | "stopped"; limitMs?: number };
export type ProcessFeedback = { parts?: ProcessPart[]; hasProcess?: boolean; partsVersion?: string;
  subagents?: SubagentSnapshot[]; truncated?: true; activitiesTruncated?: true;
  steersTruncated?: true; appendUncertain?: true; background?: BackgroundOutcome };

export function hasProcessContent(feedback: Pick<ProcessFeedback, "parts" | "truncated" | "activitiesTruncated" | "steersTruncated">) {
  const parts = (feedback.parts ?? []).filter(part => {
    if (part.type === "text") return part.text.length > 0;
    if (part.type === "data-thought") return part.data.text.length > 0;
    if (part.type === "result-text") return part.end > part.start;
    return true;
  });
  if (feedback.activitiesTruncated || feedback.steersTruncated) return true;
  if (parts.some(part => part.type !== "result-text")) return true;
  return Boolean(feedback.truncated && !parts.some(part => part.type === "result-text"));
}
