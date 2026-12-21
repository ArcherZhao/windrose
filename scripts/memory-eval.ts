import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serviceConfigPath } from "../src/config-path.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "../src/memory/config.ts";
import { createContextSnapshotCompiler, repeatedPinReason, reviewKindExcludedReason } from "../src/memory/context-compiler.ts";
import { listMemoryFiles, memoryRootPath, readMemoryFile } from "../src/memory/fs-store.ts";
import { MemoryIndexer } from "../src/memory/indexer.ts";
import { getProjectIdentity } from "../src/memory/project-key.ts";
import type { ContextManifest, ContextMode, MemoryIdentity, MemoryProject, MemorySource, ProjectIdentity } from "../src/memory/types.ts";
import { projectAvailability, registeredProjects } from "../src/server/project-management.ts";
import { loadConfig } from "../src/server/service-config.ts";
import { readProjectRegistrations, type ProjectRegistration } from "../src/server/store.ts";

export type GroupStats = {
  tasks: number;
  assignments: number;
  avgDispatchTurns: number | null;
  succeeded: number;
  successRate: number | null;
  medianInstructionChars: number | null;
  avgInstructionChars: number | null;
};

export type EvalStatsReport = {
  days: number | null;
  tasks: { total: number; withContext: GroupStats; withoutContext: GroupStats; unknownContext: GroupStats };
  context: {
    totalAssignments: number;
    enabledAssignments: number;
    sendStatus: Record<SendStatus, number>;
    avgMemoryTokens: number | null;
    avgStaticTokens: number | null;
    avgDynamicIncluded: number | null;
    silentRate: number | null;
    excludeAssignmentRate: number | null;
    totalExcludedItems: number;
    pinAssignmentRate: number | null;
    totalPinnedItems: number;
    totalPinRequests: number;
  };
  dreaming: {
    approve: number; reject: number; abandoned: number; acceptanceRate: number | null;
    auto: { approve: number; reject: number; superseded: number; supersededRate: number | null; excluded: number };
  };
  trajectory: { approve: number; reject: number; abandoned: number; automatic: number;
    acceptanceRate: number | null; pending: number | null };
  verdicts?: {
    eligibleTasks: number; annotatedTasks: number; taskCoverage: number | null;
    eligibleAssignments: number; annotatedAssignments: number; assignmentCoverage: number | null;
    distribution: { accepted: number; revised: number; rejected: number; review_dismissed: number };
    acceptanceRate: number | null;
    reviews: {
      total: number; completed: number; conclusions: { PASS: number; CONCERNS: number; BLOCK: number };
      reworked: number; reworkRate: number | null; dismissed: number; dismissalRate: number | null;
      worktreeWarnings: number;
    };
  };
};

export type GoldenCase = {
  id: string;
  kind?: string;
  projectId: string;
  toolId?: string;
  mode?: ContextMode;
  query: string;
  now?: string;
  expectIncluded?: string[];
  expectExcluded?: string[];
  expectSilent?: boolean;
};

export type GoldenSuite = {
  memoryRoot?: string;
  projects?: MemoryProject[];
  cases: GoldenCase[];
};

export type ReplayEntry = {
  assignmentId: string;
  taskId: string;
  projectId: string;
  toolId: string;
  createdAt: string;
  instructionPreview: string;
  dynamicIncluded: { id: string; title: string; layer: string; tokens: number }[];
  staticTokens: number;
  memoryTokens: number;
  nearMisses: { id: string; title: string }[];
  warnings: string[];
  status: "evaluated" | "unavailable";
};

export type ReplayReport = {
  mode: "new";
  threshold: number;
  total: number;
  evaluated: number;
  unavailable: number;
  nonSilentCount: number;
  silenceRate: number | null;
  avgDynamicIncluded: number | null;
  avgMemoryTokens: number | null;
  totalWarnings: number;
  entries: ReplayEntry[];
};

export type GoldenCaseResult = {
  id: string;
  kind: string;
  passed: boolean;
  unavailable: boolean;
  failures: string[];
  includedDynamicIds: string[];
  includedIds: string[];
  memoryTokens: number;
  warnings: string[];
};

type GoldenSummary = {
  total: number;
  passed: number;
  unavailable: number;
  recall: { hits: number; expected: number; rate: number | null };
  leakFree: { clean: number; checked: number; rate: number | null };
  silence: { correct: number; expected: number; rate: number | null };
};

export type GoldenReport = GoldenSummary & {
  threshold: number;
  failed: number;
  byKind: Record<string, GoldenSummary>;
  results: GoldenCaseResult[];
};

function hasTable(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db: DatabaseSync, name: string) {
  return new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map(row => row.name));
}

function notCancelled(db: DatabaseSync) {
  return tableColumns(db, "assignments").has("cancelled_at") ? "a.cancelled_at IS NULL" : "1";
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round(value: number | null, digits = 2) {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percent(value: number | null) {
  return value === null ? "N/A" : `${(value * 100).toFixed(1)}%`;
}

function dynamicItems(manifest: ContextManifest) {
  return manifest.included.filter(item => !item.static && item.layer !== "L1");
}

function parseManifest(raw: string): ContextManifest | undefined {
  try {
    const parsed = JSON.parse(raw) as ContextManifest;
    if (typeof parsed?.enabled !== "boolean" || !Number.isFinite(parsed.memoryTokens) || !Number.isFinite(parsed.staticTokens) ||
      !Array.isArray(parsed.included) || !parsed.filtered || typeof parsed.filtered !== "object") return;
    const arrays = [parsed.included, parsed.filtered.excluded ?? [], parsed.filtered.budgetExceeded ?? []];
    if (arrays.every(items => Array.isArray(items) && items.every(item => typeof item?.id === "string"))) return parsed;
  } catch { return undefined; }
}

type SendStatus = "delivered" | "attempted" | "frozen" | "unknown";
type AssignmentCounts = { assignments: number; succeeded: number; chars: number; lengths: Map<number, number> };
type Cohort = AssignmentCounts & { tasks: number };

const preSendStages = new Set(["starting", "creating_session", "resuming_session", "configuring_session"]);

function contextEvidence(db: DatabaseSync) {
  const columns = tableColumns(db, "assignment_contexts");
  return {
    available: columns.has("manifest"),
    attempted: columns.has("prompt_attempted_at") ? "c.prompt_attempted_at" : "NULL",
    delivered: columns.has("delivered_at") ? "c.delivered_at" : "NULL",
  };
}

function exclusions(manifest: ContextManifest) {
  return (manifest.filtered.excluded ?? []).filter(item =>
    item.reason !== repeatedPinReason && item.reason !== reviewKindExcludedReason);
}

function autoAdmissionCounts(db: DatabaseSync, cutoff: string | undefined) {
  if (!hasTable(db, "memory_write_intents") || !hasTable(db, "command_receipts")) return { approve: 0, superseded: 0 };
  const result = db.prepare(`
    WITH superseded AS (
      SELECT json_extract(r.body, '$.path') AS path, id.value AS proposal_id, max(w.updated_at) AS marked_at
      FROM memory_write_intents w
      JOIN command_receipts r ON r.actor = w.actor AND r.request_id = w.request_id
      JOIN json_each(r.body, '$.ids') id
      WHERE w.operation = 'supersede' AND w.state = 'completed'
      GROUP BY path, proposal_id
    )
    SELECT count(*) AS approve, coalesce(sum(s.marked_at >= d.decided_at), 0) AS superseded
    FROM memory_inbox_decisions d
    JOIN command_receipts r ON r.actor = d.actor AND r.request_id = d.request_id
    LEFT JOIN superseded s ON s.path = json_extract(r.body, '$.path') AND s.proposal_id = d.proposal_id
    WHERE d.actor = 'dream-auto'
      AND (d.decision = 'approve' OR (d.decision = 'abandoned' AND json_extract(r.body, '$.autoAdmissionRetained') = 1))
      ${cutoff ? "AND d.decided_at >= ?" : ""}
  `).get(...(cutoff ? [cutoff] : []));
  return { approve: Number(result?.approve ?? 0), superseded: Number(result?.superseded ?? 0) };
}

function pinRequests(manifest: ContextManifest, mounted: number) {
  return mounted + (manifest.filtered.budgetExceeded ?? []).filter(item => item.pinned).length +
    (manifest.filtered.excluded ?? []).filter(item => item.reason === repeatedPinReason).length;
}

function statsCohort(): Cohort {
  return { tasks: 0, assignments: 0, succeeded: 0, chars: 0, lengths: new Map() };
}

function summarizeGroup(group: Cohort): GroupStats {
  const { tasks, assignments, succeeded, chars, lengths } = group;
  let median = null;
  if (assignments) {
    const lower = Math.ceil(assignments / 2);
    const upper = Math.floor(assignments / 2) + 1;
    let seen = 0;
    let lowerValue: number | undefined;
    for (const [length, count] of [...lengths].sort(([left], [right]) => left - right)) {
      seen += count;
      if (seen >= lower) lowerValue ??= length;
      if (seen >= upper) {
        median = (lowerValue! + length) / 2;
        break;
      }
    }
  }
  return {
    tasks,
    assignments,
    avgDispatchTurns: tasks ? round(assignments / tasks) : null,
    succeeded,
    successRate: assignments ? round(succeeded / assignments, 4) : null,
    medianInstructionChars: round(median, 1),
    avgInstructionChars: assignments ? round(chars / assignments, 1) : null,
  };
}

function collectVerdictStats(db: DatabaseSync, cutoff: string | null): EvalStatsReport["verdicts"] {
  if (!hasTable(db, "assignment_verdicts") || !hasTable(db, "assignment_reviews")) return;
  const params = cutoff ? [cutoff] : [];
  const cohort = cutoff ? "AND t.created_at >= ?" : "";
  const { eligibleTasks, annotatedTasks, eligibleAssignments, annotatedAssignments, accepted, revised, rejected,
    review_dismissed } = db.prepare(`
    SELECT count(DISTINCT t.id) AS eligibleTasks,
      count(DISTINCT t.id) FILTER (WHERE v.assignment_id IS NOT NULL) AS annotatedTasks,
      count(*) AS eligibleAssignments, count(v.assignment_id) AS annotatedAssignments,
      count(*) FILTER (WHERE v.verdict = 'accepted') AS accepted,
      count(*) FILTER (WHERE v.verdict = 'revised') AS revised,
      count(*) FILTER (WHERE v.verdict = 'rejected') AS rejected,
      count(*) FILTER (WHERE v.verdict = 'review_dismissed') AS review_dismissed
    FROM assignments a JOIN tasks t ON t.id = a.task_id
    LEFT JOIN assignment_verdicts v ON v.assignment_id = a.id
    WHERE a.state = 'succeeded' ${cohort}`).get(...params)! as Record<string, number>;
  const reworkReceipts = ["command_receipts", "archived_command_receipts"].filter(table => hasTable(db, table))
    .map(table => `
      SELECT body ->> '$.reviewAssignmentId' AS assignment_id FROM ${table}
      WHERE status = 200 AND CASE WHEN json_valid(body) THEN body ->> '$.verdict' = 'revised' ELSE 0 END
    `).join(" UNION ALL ");
  const reworkedReviews = reworkReceipts || "SELECT NULL AS assignment_id WHERE 0";
  const { total, completed, PASS, CONCERNS, BLOCK, reworked, dismissed, worktreeWarnings } = db.prepare(`
    WITH reworked_reviews AS (SELECT DISTINCT assignment_id FROM (${reworkedReviews}))
    SELECT count(*) AS total, count(*) FILTER (WHERE a.state = 'succeeded') AS completed,
      count(*) FILTER (WHERE r.parsed_verdict = 'PASS') AS PASS,
      count(*) FILTER (WHERE r.parsed_verdict = 'CONCERNS') AS CONCERNS,
      count(*) FILTER (WHERE r.parsed_verdict = 'BLOCK') AS BLOCK,
      count(reworked.assignment_id) AS reworked,
      count(*) FILTER (WHERE a.state = 'succeeded' AND review_verdict.verdict = 'review_dismissed') AS dismissed,
      count(*) FILTER (WHERE r.worktree_mutated = 1) AS worktreeWarnings
    FROM assignment_reviews r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
    LEFT JOIN reworked_reviews reworked ON reworked.assignment_id = r.assignment_id
    LEFT JOIN assignment_verdicts review_verdict ON review_verdict.assignment_id = r.assignment_id
    WHERE 1 = 1 ${cohort}`).get(...params)! as Record<string, number>;
  const rate = (count: number, population: number) => population ? round(count / population, 4) : null;
  return {
    eligibleTasks, annotatedTasks, taskCoverage: rate(annotatedTasks, eligibleTasks),
    eligibleAssignments, annotatedAssignments, assignmentCoverage: rate(annotatedAssignments, eligibleAssignments),
    distribution: { accepted, revised, rejected, review_dismissed },
    acceptanceRate: rate(accepted, accepted + revised + rejected),
    reviews: {
      total, completed, conclusions: { PASS, CONCERNS, BLOCK }, reworked, reworkRate: rate(reworked, completed),
      dismissed, dismissalRate: rate(dismissed, completed), worktreeWarnings,
    },
  };
}

export function exportVerdictSamples(db: DatabaseSync, limit = 50, days?: number, now = Date.now()) {
  if (!hasTable(db, "assignment_verdicts") || !hasTable(db, "assignment_reviews") || limit <= 0) return [];
  const cutoff = days === undefined ? null : new Date(now - days * 86_400_000).toISOString();
  return db.prepare(`
    SELECT a.id AS assignmentId, t.id AS taskId, t.project_id AS projectId, a.tool_id AS toolId,
      r.source_assignment_id AS sourceAssignmentId, r.parsed_verdict AS parsedVerdict,
      v.verdict, v.reason_tags AS reasonTags, v.note, v.updated_at AS updatedAt
    FROM assignment_verdicts v JOIN assignments a ON a.id = v.assignment_id JOIN tasks t ON t.id = a.task_id
    LEFT JOIN assignment_reviews r ON r.assignment_id = a.id
    WHERE (json_array_length(v.reason_tags) > 0 OR length(trim(v.note)) > 0) ${cutoff ? "AND t.created_at >= ?" : ""}
    ORDER BY v.updated_at DESC, v.assignment_id LIMIT ?`).all(...(cutoff ? [cutoff, limit] : [limit]))
    .map(({ reasonTags, ...row }) => ({ ...row, reasonTags: JSON.parse(String(reasonTags)) as string[] }));
}

function trajectoryStats(db: DatabaseSync, cutoff: string | null, root?: string): EvalStatsReport["trajectory"] {
  const stats: EvalStatsReport["trajectory"] = {
    approve: 0, reject: 0, abandoned: 0, automatic: 0, pending: null, acceptanceRate: null,
  };
  if (!hasTable(db, "memory_inbox_decisions")) return stats;
  const automatic = tableColumns(db, "memory_inbox_decisions").has("actor") ? "actor = 'dream-auto'" : "0";
  const rows = db.prepare(`SELECT decision, ${automatic} AS automatic, count(*) AS n FROM memory_inbox_decisions
    WHERE proposal_id GLOB 'dream-taste-*' AND length(proposal_id)=44 AND substr(proposal_id,13) NOT GLOB '*[^0-9a-f]*'
    ${cutoff ? "AND decided_at >= ?" : ""} GROUP BY decision, automatic`).all(...(cutoff ? [cutoff] : []));
  for (const { decision, automatic, n } of rows) {
    if (automatic) stats.automatic += Number(n);
    else if (decision === "approve" || decision === "reject" || decision === "abandoned") stats[decision] += Number(n);
  }
  if (stats.approve + stats.reject) stats.acceptanceRate = round(stats.approve / (stats.approve + stats.reject), 4);
  if (root && hasTable(db, "workstation_identity")) {
    const uuid = db.prepare("SELECT workstation_uuid FROM workstation_identity WHERE singleton=1").get()?.workstation_uuid;
    const decided = db.prepare("SELECT 1 FROM memory_inbox_decisions WHERE proposal_id=?");
    try {
      let count = 0;
      for (const name of listMemoryFiles(root, "inbox")) {
        if (!/^dream-taste-[a-f0-9]{32}\.json$/.test(name)) continue;
        const id = name.slice(0, -5);
        if (decided.get(id)) continue;
        const file = readMemoryFile(root, "inbox/" + name, 256 * 1024);
        if (!file) continue;
        const proposal = JSON.parse(file.content);
        if (uuid && proposal.sourceWorkstationUuid === uuid && proposal.proposalId === id) count++;
      }
      stats.pending = count;
    } catch { /* An unavailable inbox cannot be counted as empty. */ }
  }
  return stats;
}

export function collectStats(db: DatabaseSync, options: { days?: number; now?: number; memoryRoot?: string } = {}): EvalStatsReport {
  const cutoff = options.days !== undefined
    ? new Date((options.now ?? Date.now()) - options.days * 86_400_000).toISOString() : null;
  const evidence = contextEvidence(db);
  const verdicts = collectVerdictStats(db, cutoff);
  const metricsAvailable = evidence.available && tableColumns(db, "assignment_metrics").has("failure_stage");
  const rows = db.prepare(`
    SELECT a.task_id AS taskId, a.state, length(a.instruction) AS instructionChars,
      ${evidence.available ? "c.manifest" : "NULL"} AS manifest,
      ${evidence.attempted} AS attemptedAt, ${evidence.delivered} AS deliveredAt,
      ${metricsAvailable ? "m.failure_stage" : "NULL"} AS failureStage
    FROM tasks t
    CROSS JOIN assignments a ON a.task_id = t.id
    ${evidence.available ? "LEFT JOIN assignment_contexts c ON c.assignment_id = a.id" : ""}
    ${metricsAvailable ? "LEFT JOIN assignment_metrics m ON m.assignment_id = a.id" : ""}
    WHERE ${notCancelled(db)} ${cutoff ? "AND t.created_at >= ?" : ""}
    ORDER BY t.created_at, t.id
  `).iterate(...(cutoff ? [cutoff] : [])) as Iterable<{
    taskId: string; state: string; instructionChars: number; manifest: string | null;
    attemptedAt: string | null; deliveredAt: string | null; failureStage: string | null;
  }>;

  const withContext = statsCohort();
  const withoutContext = statsCohort();
  const unknownContext = statsCohort();
  const sendStatus: Record<SendStatus, number> = { delivered: 0, attempted: 0, frozen: 0, unknown: 0 };
  let currentId: string | undefined;
  let task = statsCohort();
  let hasExposure = false;
  let uncertainExposure = false;
  const finishTask = () => {
    if (!task.assignments) return;
    const group = hasExposure ? withContext : uncertainExposure ? unknownContext : withoutContext;
    group.tasks++;
    group.assignments += task.assignments;
    group.succeeded += task.succeeded;
    group.chars += task.chars;
    for (const [length, count] of task.lengths) group.lengths.set(length, (group.lengths.get(length) ?? 0) + count);
  };

  let totalContextAssignments = 0;
  let enabledAssignments = 0;
  let memoryTokens = 0;
  let staticTokens = 0;
  let dynamicCount = 0;
  let newOrHandoffEnabled = 0;
  let silentCount = 0;
  let excludedAssignments = 0;
  let totalExcludedItems = 0;
  let autoExcludedItems = 0;
  let pinnedAssignments = 0;
  let totalPinnedItems = 0;
  let totalPinRequests = 0;
  for (const row of rows) {
    if (row.taskId !== currentId) {
      finishTask();
      currentId = row.taskId;
      task = statsCohort();
      hasExposure = false;
      uncertainExposure = false;
    }
    task.assignments++;
    task.succeeded += Number(row.state === "succeeded");
    task.chars += row.instructionChars;
    task.lengths.set(row.instructionChars, (task.lengths.get(row.instructionChars) ?? 0) + 1);
    if (row.manifest === null) continue;
    totalContextAssignments++;
    const status = row.deliveredAt ? "delivered" : row.attemptedAt ? "attempted"
      : row.state === "queued" || row.state === "starting" || row.failureStage && preSendStages.has(row.failureStage)
        ? "frozen" : "unknown";
    sendStatus[status]++;
    const manifest = parseManifest(row.manifest);
    if (manifest?.enabled === false || status === "frozen") continue;
    if (!manifest || status === "unknown") {
      uncertainExposure = true;
      continue;
    }
    hasExposure = true;
    enabledAssignments++;
    memoryTokens += manifest.memoryTokens;
    staticTokens += manifest.staticTokens;
    const dynamic = dynamicItems(manifest).length;
    dynamicCount += dynamic;
    if (manifest.mode === "new" || manifest.mode === "handoff") {
      newOrHandoffEnabled++;
      if (dynamic === 0) silentCount++;
    }
    const excluded = exclusions(manifest);
    if (excluded.length) excludedAssignments++;
    totalExcludedItems += excluded.length;
    autoExcludedItems += excluded.filter(item => item.admittedBy === "auto_review").length;
    const pinned = manifest.included.filter(item => item.pinned).length;
    const requested = pinRequests(manifest, pinned);
    if (requested) pinnedAssignments++;
    totalPinnedItems += pinned;
    totalPinRequests += requested;
  }
  finishTask();

  let approve = 0;
  let reject = 0;
  let abandoned = 0;
  let hasAutoPublications = false;
  let autoReject = 0;
  if (hasTable(db, "memory_inbox_decisions")) {
    const automatic = tableColumns(db, "memory_inbox_decisions").has("actor") ? "actor = 'dream-auto'" : "0";
    const decisions = db.prepare(`
      SELECT decision, ${automatic} AS automatic, count(*) AS total FROM memory_inbox_decisions
      ${cutoff ? "WHERE decided_at >= ?" : ""}
      GROUP BY decision, automatic
    `).all(...(cutoff ? [cutoff] : [])) as { decision: string; automatic: number; total: number }[];
    for (const row of decisions) {
      if (row.automatic) {
        if (row.decision === "reject") autoReject = Number(row.total);
        else hasAutoPublications = true;
      } else if (row.decision === "approve") approve = Number(row.total);
      else if (row.decision === "reject") reject = Number(row.total);
      else if (row.decision === "abandoned") abandoned = Number(row.total);
    }
  }
  const { approve: autoApprove, superseded } = hasAutoPublications ? autoAdmissionCounts(db, cutoff) : { approve: 0, superseded: 0 };
  return {
    days: options.days ?? null,
    tasks: {
      total: withContext.tasks + withoutContext.tasks + unknownContext.tasks,
      withContext: summarizeGroup(withContext),
      withoutContext: summarizeGroup(withoutContext),
      unknownContext: summarizeGroup(unknownContext),
    },
    context: {
      totalAssignments: totalContextAssignments,
      enabledAssignments,
      sendStatus,
      avgMemoryTokens: enabledAssignments ? round(memoryTokens / enabledAssignments, 1) : null,
      avgStaticTokens: enabledAssignments ? round(staticTokens / enabledAssignments, 1) : null,
      avgDynamicIncluded: enabledAssignments ? round(dynamicCount / enabledAssignments, 2) : null,
      silentRate: newOrHandoffEnabled ? round(silentCount / newOrHandoffEnabled, 4) : null,
      excludeAssignmentRate: enabledAssignments ? round(excludedAssignments / enabledAssignments, 4) : null,
      totalExcludedItems,
      pinAssignmentRate: enabledAssignments ? round(pinnedAssignments / enabledAssignments, 4) : null,
      totalPinnedItems,
      totalPinRequests,
    },
    dreaming: {
      approve,
      reject,
      abandoned,
      acceptanceRate: approve + reject ? round(approve / (approve + reject), 4) : null,
      auto: {
        approve: autoApprove, reject: autoReject, superseded,
        supersededRate: autoApprove ? round(superseded / autoApprove, 4) : null,
        excluded: autoExcludedItems,
      },
    },
    trajectory: trajectoryStats(db, cutoff, options.memoryRoot),
    ...(verdicts ? { verdicts } : {}),
  };
}

export function exportOverrideCases(db: DatabaseSync, limit = 50): GoldenCase[] {
  const evidence = contextEvidence(db);
  if (!evidence.available || limit <= 0) return [];
  const rows = db.prepare(`
    SELECT a.id AS assignmentId, t.project_id AS projectId, a.tool_id AS toolId,
      a.instruction, c.manifest
    FROM assignments a
    CROSS JOIN assignment_contexts c ON c.assignment_id = a.id
    JOIN tasks t ON t.id = a.task_id
    WHERE ${notCancelled(db)} AND (${evidence.attempted} IS NOT NULL OR ${evidence.delivered} IS NOT NULL)
    ORDER BY a.rowid DESC
  `).iterate() as Iterable<{ assignmentId: string; projectId: string; toolId: string; instruction: string; manifest: string }>;
  const cases: GoldenCase[] = [];
  for (const row of rows) {
    const manifest = parseManifest(row.manifest);
    if (!manifest?.enabled) continue;
    const expectIncluded = dynamicItems(manifest).filter(item => item.pinned).map(item => item.id);
    const expectExcluded = exclusions(manifest).filter(item => !item.static && item.layer !== "L1").map(item => item.id);
    if (!expectIncluded.length && !expectExcluded.length) continue;
    cases.push({
      id: `override-${row.assignmentId}`,
      kind: expectIncluded.length && expectExcluded.length ? "override-mixed"
        : expectIncluded.length ? "override-pin" : "override-exclude",
      projectId: row.projectId,
      toolId: row.toolId,
      mode: "new",
      query: row.instruction,
      ...(expectIncluded.length ? { expectIncluded } : {}),
      ...(expectExcluded.length ? { expectExcluded } : {}),
    });
    if (cases.length >= limit) break;
  }
  return cases;
}

function readOnlyIdentity(db?: DatabaseSync) {
  if (!db) return;
  const columns = tableColumns(db, "workstation_identity");
  if (!columns.has("workstation_uuid") || !columns.has("db_uuid")) return;
  return db.prepare("SELECT workstation_uuid AS workstationUuid, db_uuid AS dbUuid FROM workstation_identity WHERE singleton = 1")
    .get() as MemoryIdentity | undefined;
}

function readOnlySource(identity?: MemoryIdentity): MemorySource {
  return {
    memoryIdentity: () => {
      if (!identity) throw new Error("评估未连接具有工作机身份的主库");
      return identity;
    },
    memoryTaskRevisions: () => [],
    memoryTaskRevision: () => null,
    memoryTask: () => null,
  };
}

type EvalProject = MemoryProject & { managedRegistration?: ReturnType<typeof registeredProjects>[number] };

function readProjects(db: DatabaseSync | undefined, configured: MemoryProject[]) {
  const projects = new Map<string, EvalProject>();
  const registrations = db && hasTable(db, "project_registrations")
    ? tableColumns(db, "project_registrations").has("directory_identity")
      ? readProjectRegistrations(db)
      : db.prepare("SELECT id, name, cwd, archived, NULL AS directoryIdentity FROM project_registrations ORDER BY rowid")
        .all() as ProjectRegistration[]
    : [];
  for (const project of registeredProjects(configured.map(project => ({ name: project.id, ...project })), registrations)) {
    if (projects.has(project.id)) continue;
    const { id, cwd, memoryKey } = project;
    projects.set(id, project.source === "managed" ? { id, cwd, managedRegistration: project } : { id, cwd, memoryKey });
  }
  return projects;
}

function createEvalCompiler(memoryRoot: string, identity: MemoryIdentity | undefined, overrides: {
  tokenBudget?: number; silenceThreshold?: number; injectRepoAgentsMdTools?: string[];
} = {}) {
  const config = effectiveMemoryConfig(readMemoryConfig({
    enabled: true,
    root: memoryRoot,
    readOnly: true,
    ...overrides,
  }, process.cwd()), ":memory:");
  let rootWarning: string | undefined;
  try {
    config.root = memoryRootPath(config.root);
    if (!statSync(config.root, { throwIfNoEntry: false })?.isDirectory()) {
      rootWarning = `记忆根目录不存在：${config.root}`;
    }
  } catch {
    rootWarning = `无法读取记忆根目录：${config.root}`;
  }
  const indexDb = new DatabaseSync(":memory:");
  try {
    const indexer = new MemoryIndexer(indexDb, config.root, readOnlySource(identity));
    const compileSnapshot = createContextSnapshotCompiler(config, indexer);
    const identities = new Map<EvalProject, ProjectIdentity | string>();
    const runTime = new Date().toISOString();

    return {
      config,
      compile(project: EvalProject | undefined, input: { projectId: string; toolId: string; mode: ContextMode; query: string; now?: string }) {
        const unavailable = (warnings: string[]) => ({ status: "unavailable" as const, warnings });
        if (rootWarning) return unavailable([rootWarning]);
        if (!project) return unavailable([`找不到项目目录配置：${input.projectId}`]);
        let projectIdentity = identities.get(project);
        if (!projectIdentity) {
          try {
            if (project.managedRegistration && projectAvailability(project.managedRegistration).directoryUnavailable) {
              projectIdentity = "无法验证项目目录登记，目录身份缺失或已变更";
            } else if (!statSync(project.cwd, { throwIfNoEntry: false })?.isDirectory()) {
              projectIdentity = "项目目录不可用";
            } else projectIdentity = getProjectIdentity(project, identity?.workstationUuid ?? "");
          } catch {
            projectIdentity = "无法确认项目记忆身份，请检查工作机主库、项目目录、Git origin 或 project.memoryKey";
          }
          identities.set(project, projectIdentity);
        }
        if (typeof projectIdentity === "string") return unavailable([`${projectIdentity}（${project.id}）`]);
        const compiled = compileSnapshot(projectIdentity, {
          project, toolId: input.toolId, mode: input.mode, prompt: input.query, query: input.query,
        }, undefined, input.now === undefined ? runTime : new Date(Date.parse(input.now)).toISOString());
        const warnings = [...compiled.manifest.warnings];
        if (!compiled.projectProof && !warnings.length) warnings.push("无法验证项目记忆作用域");
        // Legacy directories explicitly left out of the visible scope do not invalidate that scope.
        if (!compiled.projectProof || warnings.some(warning => !warning.startsWith("已保留归属未确认的旧项目记忆："))) {
          return unavailable(warnings);
        }
        return { status: "evaluated" as const, manifest: compiled.manifest };
      },
      close() { indexDb.close(); },
    };
  } catch (error) {
    indexDb.close();
    throw error;
  }
}

export function replayHistory(db: DatabaseSync, options: {
  memoryRoot: string;
  projects: MemoryProject[];
  limit?: number;
  projectId?: string;
  toolId?: string;
  threshold?: number;
  tokenBudget?: number;
  injectRepoAgentsMdTools?: string[];
}): ReplayReport {
  const limit = options.limit ?? 20;
  const rows = db.prepare(`
    SELECT a.id AS assignmentId, a.task_id AS taskId, t.project_id AS projectId,
      a.tool_id AS toolId, a.instruction, coalesce(a.started_at, t.created_at) AS createdAt
    FROM assignments a
    JOIN tasks t ON t.id = a.task_id
    WHERE ${notCancelled(db)}
      AND ($projectId IS NULL OR t.project_id = $projectId)
      AND ($toolId IS NULL OR a.tool_id = $toolId)
    ORDER BY a.rowid DESC
    LIMIT $limit
  `).all({
    $projectId: options.projectId ?? null,
    $toolId: options.toolId ?? null,
    $limit: limit,
  }) as { assignmentId: string; taskId: string; projectId: string; toolId: string; instruction: string; createdAt: string }[];

  const identity = readOnlyIdentity(db);
  const projectMap = readProjects(db, options.projects);
  const compiler = createEvalCompiler(options.memoryRoot, identity, {
    silenceThreshold: options.threshold,
    tokenBudget: options.tokenBudget,
    injectRepoAgentsMdTools: options.injectRepoAgentsMdTools,
  });
  try {
    const entries: ReplayEntry[] = [];
    for (const { instruction, ...row } of rows) {
      const instructionPreview = instruction.replace(/\s+/gu, " ").trim().slice(0, 80);
      const result = compiler.compile(projectMap.get(row.projectId), {
        projectId: row.projectId, toolId: row.toolId, mode: "new", query: instruction,
      });
      if (result.status === "unavailable") {
        entries.push({
          ...row, instructionPreview, status: result.status, dynamicIncluded: [], staticTokens: 0,
          memoryTokens: 0, nearMisses: [], warnings: result.warnings,
        });
        continue;
      }
      const { manifest } = result;
      entries.push({
        ...row, instructionPreview, status: result.status,
        dynamicIncluded: dynamicItems(manifest).map(({ id, title, layer, tokens }) => ({ id, title, layer, tokens })),
        staticTokens: manifest.staticTokens, memoryTokens: manifest.memoryTokens,
        nearMisses: manifest.filtered.lowRelevance.slice(0, 3).map(({ id, title }) => ({ id, title })),
        warnings: manifest.warnings,
      });
    }
    const evaluated = entries.filter(entry => entry.status === "evaluated");
    const nonSilentCount = evaluated.filter(entry => entry.dynamicIncluded.length > 0).length;
    return {
      mode: "new",
      threshold: compiler.config.silenceThreshold,
      total: entries.length,
      evaluated: evaluated.length,
      unavailable: entries.length - evaluated.length,
      nonSilentCount,
      silenceRate: evaluated.length ? round((evaluated.length - nonSilentCount) / evaluated.length, 4) : null,
      avgDynamicIncluded: round(mean(evaluated.map(entry => entry.dynamicIncluded.length)), 2),
      avgMemoryTokens: round(mean(evaluated.map(entry => entry.memoryTokens)), 1),
      totalWarnings: entries.reduce((sum, entry) => sum + entry.warnings.length, 0),
      entries,
    };
  } finally {
    compiler.close();
  }
}

function assertGoldenCases(cases: unknown): asserts cases is GoldenCase[] {
  if (!Array.isArray(cases) || !cases.length) throw new Error("黄金集的 cases 至少需要一条用例");
  const stringIds = (value: unknown) =>
    value === undefined || Array.isArray(value) && value.every(id => typeof id === "string" && id.trim());
  for (const [index, item] of cases.entries()) {
    if (!item || typeof item.id !== "string" || !item.id.trim() ||
      typeof item.projectId !== "string" || !item.projectId.trim() || typeof item.query !== "string" ||
      item.kind !== undefined && (typeof item.kind !== "string" || !item.kind.trim()) ||
      item.toolId !== undefined && (typeof item.toolId !== "string" || !item.toolId.trim()) ||
      item.mode !== undefined && !["new", "resume", "fork", "handoff"].includes(item.mode) ||
      item.now !== undefined && (typeof item.now !== "string" || !Number.isFinite(Date.parse(item.now))) ||
      item.expectSilent !== undefined && typeof item.expectSilent !== "boolean" ||
      !stringIds(item.expectIncluded) || !stringIds(item.expectExcluded)) {
      throw new Error(`黄金集第 ${index + 1} 条用例字段无效`);
    }
  }
}

function emptyGoldenSummary(): GoldenSummary {
  return {
    total: 0, passed: 0, unavailable: 0,
    recall: { hits: 0, expected: 0, rate: null },
    leakFree: { clean: 0, checked: 0, rate: null },
    silence: { correct: 0, expected: 0, rate: null },
  };
}

function goldenSummaryRates(summary: GoldenSummary) {
  const { recall, leakFree, silence } = summary;
  if (recall.expected) recall.rate = round(recall.hits / recall.expected, 4);
  if (leakFree.checked) leakFree.rate = round(leakFree.clean / leakFree.checked, 4);
  if (silence.expected) silence.rate = round(silence.correct / silence.expected, 4);
  return summary;
}

export function evaluateGolden(suite: GoldenSuite, options: {
  memoryRoot: string;
  projects?: EvalProject[];
  identity?: MemoryIdentity;
  threshold?: number;
  tokenBudget?: number;
  injectRepoAgentsMdTools?: string[];
}): GoldenReport {
  assertGoldenCases(suite.cases);
  const projectMap = new Map<string, EvalProject>();
  for (const project of options.projects ?? []) projectMap.set(project.id, project);
  for (const { id, cwd, memoryKey } of suite.projects ?? []) projectMap.set(id, { id, cwd, memoryKey });
  const compiler = createEvalCompiler(suite.memoryRoot ?? options.memoryRoot, options.identity, {
    silenceThreshold: options.threshold,
    tokenBudget: options.tokenBudget,
    injectRepoAgentsMdTools: options.injectRepoAgentsMdTools,
  });
  try {
    const summary = emptyGoldenSummary();
    const byKind = new Map<string, GoldenSummary>();
    const results: GoldenCaseResult[] = [];

    for (const item of suite.cases) {
      const kind = item.kind ?? "general";
      const group = byKind.get(kind) ?? emptyGoldenSummary();
      byKind.set(kind, group);
      summary.total++;
      group.total++;

      const expectedIncluded = [...new Set(item.expectIncluded)];
      const expectedExcluded = [...new Set(item.expectExcluded)];
      const expectsSilence = item.expectSilent !== undefined;
      const defaultResult = { id: item.id, kind, passed: false, includedDynamicIds: [], includedIds: [], memoryTokens: 0 };
      if (!expectedIncluded.length && !expectedExcluded.length && !expectsSilence) {
        results.push({ ...defaultResult, unavailable: false, warnings: [], failures: ["用例没有评估断言"] });
        continue;
      }
      const evaluated = compiler.compile(projectMap.get(item.projectId), {
        projectId: item.projectId, toolId: item.toolId ?? "codex", mode: item.mode ?? "new", query: item.query, now: item.now,
      });
      if (evaluated.status === "unavailable") {
        summary.unavailable++;
        group.unavailable++;
        results.push({ ...defaultResult, unavailable: true, warnings: evaluated.warnings, failures: evaluated.warnings });
        continue;
      }

      const { manifest } = evaluated;
      const includedIds = manifest.included.map(entry => entry.id);
      const includedSet = new Set(includedIds);
      const includedDynamicIds = dynamicItems(manifest).map(entry => entry.id);
      const missing = expectedIncluded.filter(id => !includedSet.has(id));
      const leaked = expectedExcluded.filter(id => includedSet.has(id));
      const silent = includedDynamicIds.length === 0;
      const silenceCorrect = silent === item.expectSilent;
      const failures = missing.map(id => `漏召回：期望挂载 ${id}`);
      if (leaked.length) failures.push(`误泄露：不应挂载 ${leaked.join(", ")}`);
      if (expectsSilence && !silenceCorrect) {
        failures.push(silent ? "错误静默：期望挂载动态记忆" : `未静默：误挂载动态记忆 ${includedDynamicIds.join(", ")}`);
      }
      const passed = failures.length === 0;
      for (const counts of [summary, group]) {
        counts.passed += Number(passed);
        counts.recall.expected += expectedIncluded.length;
        counts.recall.hits += expectedIncluded.length - missing.length;
        if (expectedExcluded.length) {
          counts.leakFree.checked++;
          counts.leakFree.clean += Number(!leaked.length);
        }
        if (expectsSilence) {
          counts.silence.expected++;
          counts.silence.correct += Number(silenceCorrect);
        }
      }
      results.push({
        id: item.id, kind, passed, unavailable: false, failures, includedDynamicIds, includedIds,
        memoryTokens: manifest.memoryTokens, warnings: manifest.warnings,
      });
    }
    return {
      ...goldenSummaryRates(summary),
      threshold: compiler.config.silenceThreshold,
      failed: summary.total - summary.passed,
      byKind: Object.fromEntries([...byKind].map(([kind, counts]) => [kind, goldenSummaryRates(counts)])),
      results,
    };
  } finally {
    compiler.close();
  }
}

export function formatStatsMarkdown(report: EvalStatsReport) {
  const scope = report.days === null ? "全量历史" : `近 ${report.days} 天创建的任务`;
  const { context } = report;
  const { auto } = report.dreaming;
  const { delivered, attempted, frozen, unknown } = context.sendStatus;
  const groups: [string, GroupStats][] = [
    ["有启用上下文的发送证据", report.tasks.withContext],
    ["无上下文暴露", report.tasks.withoutContext],
    ["上下文暴露不确定", report.tasks.unknownContext],
  ];
  const lines = [
    `# Windrose 记忆在线统计（${scope}）`,
    "",
    "## 任务派发与指令长度",
    "同一任务有任一启用上下文的发送尝试或交付，即归入有暴露证据的组。派发轮次含首轮及其余未取消派发。",
    "",
    "| 分组 | 任务数 | 派发数 | 平均派发轮次 | 派发成功率 | 中位指令字数 | 平均指令字数 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...groups.map(([label, group]) => `| ${label} | ${group.tasks} | ${group.assignments} | ${group.avgDispatchTurns ?? "N/A"} | ${percent(group.successRate)} | ${group.medianInstructionChars ?? "N/A"} | ${group.avgInstructionChars ?? "N/A"} |`),
    "",
    "## 上下文挂载与人工干预",
    `- 上下文记录 ${context.totalAssignments} 条。已交付 ${delivered}，已尝试发送 ${attempted}，已冻结未发送 ${frozen}，未知 ${unknown}。`,
    `- 以下指标覆盖启用上下文且有发送证据的 ${context.enabledAssignments} 次派发。`,
    `- 平均 Token（总记忆 / 静态前缀）${context.avgMemoryTokens ?? "N/A"} / ${context.avgStaticTokens ?? "N/A"}。`,
    `- 平均动态记忆 ${context.avgDynamicIncluded ?? "N/A"} 条。新会话与交接静默率 ${percent(context.silentRate)}。`,
    `- 人工剔除（Exclude）派发占比 ${percent(context.excludeAssignmentRate)}，累计 ${context.totalExcludedItems} 条。`,
    `- 人工固定（Pin）派发占比 ${percent(context.pinAssignmentRate)}，记录请求 ${context.totalPinRequests} 条，其中挂载 ${context.totalPinnedItems} 条。`,
    "",
    "## Dreaming 提案采纳率",
    `- 人工审批：批准 ${report.dreaming.approve} · 驳回 ${report.dreaming.reject} · 搁置 ${report.dreaming.abandoned} · 采纳率 ${percent(report.dreaming.acceptanceRate)}`,
    `- 自动准入：入库 ${auto.approve} · 清理重复 ${auto.reject} · 事后标为过时 ${auto.superseded}（${percent(auto.supersededRate)}） · 派发中人工剔除 ${auto.excluded} 次。`,
  ];
  const taste = report.trajectory;
  lines.push(`- 轨迹偏好人工批准 ${taste.approve} · 驳回 ${taste.reject} · 采纳率 ${percent(taste.acceptanceRate)} · 搁置 ${taste.abandoned} · 自动处理 ${taste.automatic} · 当前待审 ${taste.pending ?? "N/A"}。`);
  if (report.verdicts) {
    const { verdicts } = report;
    const { distribution, reviews } = verdicts;
    lines.push(
      "",
      "## 裁决与审稿统计",
      `- 有裁决的任务 ${verdicts.annotatedTasks}/${verdicts.eligibleTasks}（${percent(verdicts.taskCoverage)}），派发 ${verdicts.annotatedAssignments}/${verdicts.eligibleAssignments}（${percent(verdicts.assignmentCoverage)}）。分母为有成功交付的任务及成功派发。`,
      `- 采纳 ${distribution.accepted}，需返工 ${distribution.revised}，弃用 ${distribution.rejected}。采纳率 ${percent(verdicts.acceptanceRate)}。`,
      `- 独立审稿 ${reviews.total} 次，成功交付 ${reviews.completed} 次。PASS ${reviews.conclusions.PASS}，CONCERNS ${reviews.conclusions.CONCERNS}，BLOCK ${reviews.conclusions.BLOCK}。`,
      `- 通过审稿卡片触发返工 ${reviews.reworked} 次（${percent(reviews.reworkRate)}，按审稿轮次去重），驳回审稿意见 ${reviews.dismissed} 次（${percent(reviews.dismissalRate)}），工作区变动告警 ${reviews.worktreeWarnings} 次。`,
    );
  }
  return lines.join("\n");
}

export function formatReplayMarkdown(report: ReplayReport) {
  const cell = (value: string) => value.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ");
  const lines = [
    `# Windrose 历史指令干跑体检（threshold=${report.threshold}）`,
    "",
    "使用历史指令测试当前新会话策略。汇总以可评估样本为分母。",
    "",
    `- 样本 ${report.total} 条，可评估 ${report.evaluated}，无法评估 ${report.unavailable}。动态挂载 ${report.nonSilentCount} 条，静默率 ${percent(report.silenceRate)}。`,
    `- 平均动态记忆 ${report.avgDynamicIncluded ?? "N/A"} 条，平均记忆 Token ${report.avgMemoryTokens ?? "N/A"}，警告 ${report.totalWarnings} 条。`,
    "",
    "| 项目 | 工具 | 历史指令摘要 | 动态挂载 | Token | 相关度不足（lowRelevance） | 警告 |",
    "| --- | --- | --- | --- | ---: | --- | --- |",
    ...report.entries.map(entry => {
      const unavailable = entry.status === "unavailable";
      const mounted = unavailable ? "无法评估" : entry.dynamicIncluded.map(item => `${item.id}(${item.tokens}t)`).join(", ") || "静默";
      const misses = entry.nearMisses.length ? entry.nearMisses.map(item => item.id).join(", ") : "-";
      return `| ${[entry.projectId, entry.toolId, entry.instructionPreview, mounted, unavailable ? "-" : String(entry.memoryTokens), misses, entry.warnings.join("；") || "-"].map(cell).join(" | ")} |`;
    }),
  ];
  return lines.join("\n");
}

export function formatGoldenMarkdown(report: GoldenReport) {
  const ratio = (hits: number, total: number, rate: number | null) => `${hits}/${total} (${percent(rate)})`;
  const rates = (summary: GoldenSummary) => [
    ratio(summary.recall.hits, summary.recall.expected, summary.recall.rate),
    ratio(summary.leakFree.clean, summary.leakFree.checked, summary.leakFree.rate),
    ratio(summary.silence.correct, summary.silence.expected, summary.silence.rate),
  ];
  const [recall, leakFree, silence] = rates(report);
  const lines = [
    `# Windrose 黄金集离线评测（threshold=${report.threshold}）`,
    "",
    `- 总计 ${report.total} 条，通过 ${report.passed}，无法评估 ${report.unavailable}。三项指标按已评估断言计算。`,
    `- 召回率（Recall）${recall}`,
    `- 零泄露率（Leak-free）${leakFree}`,
    `- 静默准确率（Silence）${silence}`,
    "",
    "## 分题型汇总",
    "| 题型 | 通过 / 总数 | 无法评估 | 召回率 | 零泄露率 | 静默准确率 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...Object.entries(report.byKind).map(([kind, counts]) => `| ${kind.replaceAll("|", "\\|").replaceAll(/\r?\n/gu, " ")} | ${counts.passed} / ${counts.total} | ${counts.unavailable} | ${rates(counts).join(" | ")} |`),
  ];
  const failed = report.results.filter(result => !result.passed);
  if (failed.length) {
    lines.push("", "## 未通过用例");
    for (const item of failed) {
      lines.push(`- **${item.id}** (${item.kind}): ${item.failures.join("；")} | 实际动态挂载：[${item.includedDynamicIds.join(", ")}]`);
    }
  }
  return lines.join("\n");
}

function openReadOnlyDb(path: string) {
  if (path === ":memory:") throw new Error("只读评估命令需要持久化主库文件，不能使用 :memory:");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new Error(`找不到任务数据库：${path}`);
  const real = realpathSync(path);
  return new DatabaseSync(real, { readOnly: true, timeout: 500 });
}

function parseOptionalNumber(raw: string | undefined, label: string, min: number, max: number, integer = false) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new Error(`参数 --${label} 无效：${raw}`);
  }
  return value;
}

function printHelp() {
  console.log([
    "用法：pnpm --silent run memory:eval -- <stats|replay|golden> [选项]",
    "",
    "主库只读打开，可与运行中的 Windrose 并发读取已提交数据，SQLite 可管理 -wal / -shm 边车。",
    "评估使用内存索引，记忆目录只读。",
    "  stats   [--days <N>] [--json]                         L3 线上指标，按任务创建时间取样",
    "  stats   --export-overrides [--limit <N>]             导出当前新会话自动召回的黄金集素材（JSON）",
    "  stats   --export-verdicts [--days <N>] [--limit <N>] 导出带理由的裁决样本（JSON）",
    "  replay  [--limit <N>] [--project <id>] [--tool <id>] [--threshold <0..1>] [--memory-root <dir>] [--json]",
    "                                                       L2a 用历史指令测试当前新会话策略（零 API 费用）",
    "  golden  --file <golden.json> [--memory-root <dir>] [--threshold <0..1>] [--json]",
    "                                                       L1 离线黄金集量化打分",
  ].join("\n"));
}

function run() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      days: { type: "string" },
      limit: { type: "string" },
      project: { type: "string" },
      tool: { type: "string" },
      threshold: { type: "string" },
      file: { type: "string" },
      "memory-root": { type: "string" },
      "export-overrides": { type: "boolean" },
      "export-verdicts": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    printHelp();
    return;
  }
  const config = loadConfig(serviceConfigPath());
  const threshold = parseOptionalNumber(values.threshold, "threshold", 0, 1);

  if (command === "stats") {
    const days = parseOptionalNumber(values.days, "days", 1, 3650, true);
    const limit = parseOptionalNumber(values.limit, "limit", 1, 500, true);
    const db = openReadOnlyDb(config.databasePath);
    try {
      if (values["export-overrides"] || values["export-verdicts"]) {
        console.log(JSON.stringify({
          ...(values["export-overrides"] ? { cases: exportOverrideCases(db, limit ?? 50) } : {}),
          ...(values["export-verdicts"] ? { verdicts: exportVerdictSamples(db, limit ?? 50, days) } : {}),
        }, null, 2));
        return;
      }
      const report = collectStats(db, { days, memoryRoot: values["memory-root"] ?? config.memory?.root });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatStatsMarkdown(report));
    } finally { db.close(); }
    return;
  }

  if (command === "replay") {
    const memoryRoot = values["memory-root"] ?? config.memory?.root;
    if (!memoryRoot) throw new Error("未配置 memory.root，请通过配置或 --memory-root 指定记忆目录");
    const limit = parseOptionalNumber(values.limit, "limit", 1, 200, true) ?? 20;
    const db = openReadOnlyDb(config.databasePath);
    try {
      const report = replayHistory(db, {
        memoryRoot,
        projects: config.projects,
        limit,
        projectId: values.project,
        toolId: values.tool,
        threshold: threshold ?? config.memory?.silenceThreshold,
        tokenBudget: config.memory?.tokenBudget,
        injectRepoAgentsMdTools: config.memory?.injectRepoAgentsMdTools,
      });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatReplayMarkdown(report));
    } finally { db.close(); }
    return;
  }

  if (command === "golden") {
    if (!values.file) throw new Error("golden 子命令需要 --file <path/to/golden.json>");
    const suite = JSON.parse(readFileSync(resolve(values.file), "utf8")) as GoldenSuite;
    if (!suite || !Array.isArray(suite.cases)) throw new Error("黄金集文件需要包含 cases 数组");
    const memoryRoot = values["memory-root"] ?? suite.memoryRoot ?? config.memory?.root;
    if (!memoryRoot) throw new Error("请通过配置、黄金集 memoryRoot 或 --memory-root 指定记忆目录");
    let db: DatabaseSync | undefined;
    try {
      if (config.databasePath !== ":memory:" && lstatSync(config.databasePath, { throwIfNoEntry: false })) {
        db = openReadOnlyDb(config.databasePath);
      }
      const projects = [...readProjects(db, config.projects).values()];
      const report = evaluateGolden({ ...suite, memoryRoot }, {
        memoryRoot,
        projects,
        identity: readOnlyIdentity(db),
        threshold: threshold ?? config.memory?.silenceThreshold,
        tokenBudget: config.memory?.tokenBudget,
        injectRepoAgentsMdTools: config.memory?.injectRepoAgentsMdTools,
      });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatGoldenMarkdown(report));
      if (report.failed > 0) process.exitCode = 1;
    } finally { db?.close(); }
    return;
  }

  throw new Error(`未知评估子命令：${command}（支持 stats、replay、golden）`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { run(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
