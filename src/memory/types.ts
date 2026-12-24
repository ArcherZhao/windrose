import type { DeliveryEvidence } from "../tools/delivery-evidence.ts";

export type MemoryIdentity = { workstationUuid: string; dbUuid: string };
export type MemoryProject = { id: string; cwd: string; memoryKey?: string; kind?: "project" | "assistant" };
export type ProjectMetadata =
  | { kind: "shared"; memoryKey: string }
  | { kind: "git"; canonicalOriginUrl: string }
  | { kind: "local"; workstationUuid: string; projectId: string };
export type ProjectIdentity = { key: string; metadata: ProjectMetadata; legacyKeys?: string[] };

export type MemoryTrust = "user_explicit" | "local_code" | "tool_output" | "external_web";
export type MemoryStatus = "active" | "superseded" | "archived";
export type MemoryKind = "iron_rule" | "decision" | "pitfall" | "fact" | "preference" | "skill" | "intention"
  | "glossary" | "conventions" | "repo_agents" | "task_state";
export type MemoryScope = "global" | `project:${string}`;
export type IntentionTrigger = { type: "project_open" | "file_touch" | "keyword" | "after_date"; value?: string };

export type MemoryItem = {
  id: string; title: string; kind: MemoryKind; scope: MemoryScope; status: MemoryStatus;
  validFrom: string | null; validUntil: string | null; supersededBy: string | null;
  confidence: number; trust: MemoryTrust; evidenceRefs: string[];
  paths: string[]; entities: string[]; tags: string[];
  path: string; etag: string; content: string; body: string;
  admittedBy?: "auto_review";
  admittedModel?: string;
  fingerprint?: string;
  staticName?: string;
  maxTokens?: number;
  triggers?: { keywords: string[]; paths: string[]; tools: string[] };
  intentionTrigger?: IntentionTrigger;
};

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
  revision: number;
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
  memoryTaskRevisions(): { taskId: string; revision: number }[];
  memoryTaskRevision(taskId: string): number | null;
  memoryTask(taskId: string): MemoryTask | null | undefined;
};

export type ContextMode = "new" | "handoff" | "resume" | "fork" | "review";
export type ContextOptions = { enabled?: boolean; pinIds?: string[]; excludeIds?: string[]; previewDigest?: string };
export type ContextItem = {
  id: string; title: string; scope: MemoryScope; layer: "L1" | "L2" | "L3";
  trust: MemoryTrust; evidenceRefs: string[]; tokens: number; etag?: string; status?: MemoryStatus; reason?: string;
  admittedBy?: "auto_review";
  path?: string; pinned?: boolean; static?: boolean; fingerprint?: string;
};
export type ContextFiltered = {
  lowRelevance: ContextItem[]; untrusted: ContextItem[]; budgetExceeded: ContextItem[];
  ineffective: ContextItem[]; excluded: ContextItem[];
};
export type ContextManifest = {
  mode: ContextMode; enabled: boolean; included: ContextItem[]; filtered: ContextFiltered; warnings: string[];
  memoryTokenBudget: number; memoryTokens: number; protectedBytes: number; staticTokens: number;
};
export type ContextHistory = { included: Pick<ContextItem, "id" | "etag" | "fingerprint">[]; uncertain?: boolean };
export type CompileContextInput = {
  project: MemoryProject; toolId: string; mode: ContextMode; prompt: string; query: string; taskId?: string;
  hasMaterial?: boolean; context?: ContextOptions; history?: ContextHistory[]; deferIndexWrites?: boolean;
  reviewChangedPaths?: string[];
};
export type CompiledContext = {
  compiledPrompt: string; previewDigest: string; manifest: ContextManifest; projectProof?: ProjectIdentity;
};
