import type { DeliveryEvidence } from "../tools/delivery-evidence.ts";

export type MemoryIdentity = { workstationUuid: string; dbUuid: string };
export type MemoryProject = { id: string; cwd: string; memoryKey?: string; kind?: "project" | "assistant" };
export type ProjectMetadata =
  | { kind: "shared"; memoryKey: string }
  | { kind: "git"; canonicalOriginUrl: string }
  | { kind: "local"; workstationUuid: string; projectId: string };
export type ProjectIdentity = { key: string; metadata: ProjectMetadata; legacyKeys?: string[] };

export type MemoryScope = "global" | `project:${string}`;

type AssignmentObservation = { assignmentId: string; toolId: string; evidenceRef: string };
type AttemptObservation = AssignmentObservation & { summary: string; error: string | null };
export type TaskWorkingState = {
  taskId: string; projectId: string; objective: string;
  reportedDelivery: (AssignmentObservation & DeliveryEvidence & { recordedAt: string })[];
  failedAttempts: (AttemptObservation & { failureStage: string | null })[];
  interruptedAttempts: (AttemptObservation & { resolution: string | null })[];
  pendingVerification: AttemptObservation[];
  lastAssignmentId: string | null; updatedAt: string;
};

export type MemoryTask = {
  task: { taskId: string; projectId: string; objective: string; createdAt: string };
  assignments: {
    assignmentId: string; toolId: string; state: string; instruction: string;
    error: string | null; cancelledAt: string | null; resolution: string | null;
    sourceWorkstationUuid?: string; failureStage: string | null; startedAt: string | null; finishedAt: string | null;
    projectIdentity?: ProjectIdentity;
    deliveryEvidence?: DeliveryEvidence | null;
  }[];
};

export type MemorySource = {
  memoryIdentity(): MemoryIdentity;
  memoryTask(taskId: string): MemoryTask | null | undefined;
};

export type ContextMode = "new" | "handoff" | "resume" | "fork" | "review";
export type ContextOptions = { enabled?: boolean; previewDigest?: string };
export type ContextItem = {
  id: string; title: string; scope: MemoryScope; tokens: number;
  etag?: string; path?: string; evidenceRefs?: string[]; truncated?: boolean;
};
export type ContextManifest = {
  mode: ContextMode; enabled: boolean; included: ContextItem[]; warnings: string[];
  memoryTokenBudget: number; memoryTokens: number; protectedBytes: number;
  /** The read-only memory server is offered to this session when the tool supports it. */
  memoryMcp?: boolean;
};
/** Ordered from the oldest ancestor session to the latest turn. */
export type ContextHistory = { included: Pick<ContextItem, "id" | "etag">[]; uncertain?: boolean };
export type CompileContextInput = {
  project: MemoryProject; toolId: string; mode: ContextMode; prompt: string; taskId?: string;
  hasMaterial?: boolean; context?: ContextOptions; history?: ContextHistory[];
};
export type CompiledContext = {
  compiledPrompt: string; previewDigest: string; manifest: ContextManifest; projectProof?: ProjectIdentity;
};
