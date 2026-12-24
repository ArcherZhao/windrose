import type { ProjectIdentity } from "./types.ts";
import type { DraftProposal } from "./dream-proposal.ts";

export const tasteScanLimit = 32;

export type TasteTurn = {
  id: string; rowid: number; instruction: string; resultId?: string; resultText?: string; files: string[];
  sourceResultId?: string; resumeFromId?: string;
  review?: { sourceId: string; parsedVerdict?: string };
  verdict?: { verdict: string; reasonTags: string[]; note?: string };
};
export type TasteTask = {
  taskId: string; revision: number; projectId: string; project: ProjectIdentity; turns: TasteTurn[];
};
export type TasteDraft = DraftProposal & { directId: string; reviewIds: string[] };
export type TasteSource = {
  candidates: (cutoff: string, allowedIds: string[]) => { taskId: string; revision: number; projectId: string }[];
  read: (taskId: string) => TasteTask | undefined;
  /** The task holding an assignment now. Evidence references keep the task ID from extraction time. */
  locate?: (assignmentId: string) => string | undefined;
};
export type TasteHooks = TasteSource & {
  beginBatch?: () => (() => void) | void;
  writable: () => boolean;
  publish: (draft: TasteDraft, project: ProjectIdentity) => "done" | "skip" | "review";
};
