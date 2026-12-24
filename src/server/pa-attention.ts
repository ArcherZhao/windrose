import { randomUUID, randomBytes } from "node:crypto";
import { currentAcceptanceAction, eventEvidenceChanged } from "./pa-evidence.ts";
import { assignmentStatus } from "./pa-results.ts";
import type { PersonalAgent } from "./pa-service.ts";

type Reason = "stalled" | "needs_check" | "failed" | "interrupted" | "stopped" | "timeout" | "missing" |
  "summary_failed" | "model_unavailable" | "needs_review" | "gap";

export type AttentionItem = {
  id: string;
  mandateId: string;
  taskId: string;
  assignmentId: string;
  reason: Reason;
  createdAt: string;
  transient: boolean;
  resultId?: string;
  eventId?: string;
  retryOf?: string;
  lastProgressAt?: string;
  waitedMs?: number;
  canRetest: boolean;
};

type Link = Record<string, any>;

type Observation = {
  mandateId: string;
  executionId: string;
  lastProgressAt: number;
  since: number;
  stalled: boolean;
};

type Inspection = {
  nextScan: number;
  observations: Map<string, Observation>;
  unknown: Set<string>;
};

const inspections = new WeakMap<PersonalAgent, Inspection>();

export function inspectionUnknown(pa: PersonalAgent): Set<string> {
  return inspections.get(pa)?.unknown ?? new Set();
}

export function resetInspection(pa: PersonalAgent, mandateId?: string) {
  if (!mandateId) {
    inspections.delete(pa);
    return;
  }
  const state = inspections.get(pa);
  if (!state) return;
  for (const [grantId, observation] of state.observations) {
    if (observation.mandateId === mandateId) state.observations.delete(grantId);
  }
}

const inspectionInterval = 60_000;
const stalledAfter = 20 * 60_000;

function observe(pa: PersonalAgent, state: Inspection, link: Link, now: number, due: boolean) {
  const progress = pa.host.progress?.(link.assignmentId);
  const previous = state.observations.get(link.grantId);
  if (progress === undefined || (progress && (!Number.isFinite(progress.lastProgressAt) || progress.lastProgressAt > now))) {
    state.unknown.add(link.assignmentId);
    return;
  }
  if (!progress || progress.waiting) return;
  // Restart and resumption start with a fresh observation. Subsequent genuine
  // progress is timestamped by the dispatch, even between two inspections.
  const sameExecution = previous?.executionId === progress.executionId;
  const unchanged = sameExecution && previous.lastProgressAt === progress.lastProgressAt;
  const since = !sameExecution ? now : unchanged ? previous.since : Math.max(previous.since, progress.lastProgressAt);
  const continuing = unchanged && previous.stalled;
  const stalled = continuing || (due && now - since >= stalledAfter);
  if (stalled && !continuing) {
    const current = pa.host.progress?.(link.assignmentId);
    if (current === undefined) state.unknown.add(link.assignmentId);
    if (!current || current.waiting || current.executionId !== progress.executionId ||
        current.lastProgressAt !== progress.lastProgressAt) return;
  }
  const observation = {
    mandateId: link.mandateId, executionId: progress.executionId, lastProgressAt: progress.lastProgressAt, since, stalled,
  };
  state.observations.set(link.grantId, observation);
  return { ...observation, sourceId: JSON.stringify([progress.executionId, progress.lastProgressAt]) };
}

function reasonFor(link: Link, status: NonNullable<ReturnType<typeof assignmentStatus>>, ready: boolean): Reason | undefined {
  if (status.background === "unknown") return "needs_check";
  if (status.background === "timeout") return "timeout";
  if (status.settlement === "shutdown_interrupted") return "interrupted";
  if (status.stopped) return "stopped";
  if (status.state === "failed" || status.state === "interrupted") return status.state;
  if (!status.resultId) return "missing";
  if (link.resultGrant === "status") return;
  if (link.noticeStatus === "failed") return "summary_failed";
  if (link.noticeStatus === "pending" && !ready) return "model_unavailable";
  if (link.acceptance === "needs_review") return "needs_review";
  if (link.followUpNeeded === 1) return "gap";
}

function canRetest(pa: PersonalAgent, link: Link) {
  const mandate = pa.mandate(link.mandateId);
  // An explicit acceptance condition supersedes the historical dispatch action.
  if (link.condition != null) {
    if (link.acceptanceRevision !== mandate.goalRevision || link.sourceGoal != null) return false;
  } else {
    const origin = link.actionId ?? link.acceptanceActionId;
    if (!origin || (link.acceptanceActionId && link.acceptanceRevision !== mandate.goalRevision)) return false;
    if (link.sourceGoal !== origin || !currentAcceptanceAction(pa, mandate, link.taskId, link.assignmentId, origin))
      return false;
  }
  try {
    // Use the same scope, tool and history checks as an actual continuation.
    pa.prepare({ taskId: link.taskId, assignmentId: link.assignmentId, instruction: "准备补测" }, mandate);
    return true;
  } catch {
    return false;
  }
}

/** Run after scanSettled in the caller's write transaction. Store identity and
 * dismissal only. The original event remains the sole source of summary text. */
export function syncAttention(pa: PersonalAgent, ready: boolean, {
  checkRetest = true, inspect = false, batches,
}: { checkRetest?: boolean; inspect?: boolean; batches?: string[] } = {}): AttentionItem[] {
  const now = pa.host.now?.() ?? Date.now();
  let state = inspections.get(pa);
  if (!state) {
    state = { nextScan: now, observations: new Map(), unknown: new Set() };
    inspections.set(pa, state);
  }
  const due = inspect && now >= state.nextScan;
  const checkRunning = due || !inspect;
  if (due) state.nextScan = now + inspectionInterval;
  if (checkRunning) state.unknown.clear();
  const links = pa.all(`
    SELECT a.state,l.mandateId,l.scope,l.grantId,l.taskId,l.assignmentId,l.resultGrant,l.actionId,
      l.acceptance AS condition,l.acceptanceActionId,l.acceptanceRevision,m.goalRevision,m.status AS mandateStatus,
      n.id AS noticeId,n.status AS noticeStatus,f.id AS failureId,e.id AS eventId,e.data,
      json_extract(e.data,'$.acceptance') AS acceptance,
      json_extract(e.data,'$.followUpNeeded') AS followUpNeeded,
      json_extract(e.data,'$.sourceGoal') AS sourceGoal,
      json_extract(e.data,'$.goalRevision') AS summaryGoal
    FROM pa_task_links l
    JOIN pa_mandates m ON m.id=l.mandateId AND m.scope=l.scope AND m.status IN ('active','paused')
    JOIN pa_grants g ON g.id=l.grantId AND g.scope=l.scope AND g.active=1 AND g.recipient=?
    JOIN tasks t ON t.id=l.taskId AND t.lifecycle<>'deleted'
    JOIN assignments a ON a.id=l.assignmentId AND a.task_id=t.id
    LEFT JOIN pa_events n ON n.sourceKey=l.settledKey AND n.grantId=l.grantId AND n.type='notice'
    LEFT JOIN pa_events f ON n.status='failed' AND f.id=json_extract(n.data,'$.failureEventId')
      AND f.scope=l.scope AND f.mandateId=l.mandateId AND f.type='notice' AND f.status='done'
    LEFT JOIN pa_events e ON e.id=n.decision AND e.grantId=l.grantId AND e.scope=l.scope
      AND e.type='answer' AND e.status='done'
    WHERE a.state IN ('needs_check','failed','interrupted','succeeded')
      OR (a.state='running' ${checkRunning ? "" : "AND l.grantId IN (SELECT grantId FROM pa_attention WHERE reason='stalled')"})
    ORDER BY a.rowid
  `, pa.recipient);
  const previous = new Map(pa.all("SELECT * FROM pa_attention").map(row => [row.grantId, row]));
  const observed = new Set<string>();
  const groups = new Map<string, { batchId?: string; continuing: boolean; unassigned: string[] }>();
  // A handoff in one scan never passes through an empty committed group.
  if (due) for (const link of links) {
    const prior = previous.get(link.grantId);
    if (prior?.reason === "stalled") {
      groups.set(link.scope, { batchId: prior.batchId, continuing: true, unassigned: [] });
    }
  }
  const items: AttentionItem[] = [];
  for (const link of links) {
    const prior = previous.get(link.grantId);
    // Between scans only retain still-linked running reminders. Revocation,
    // cancellation and deletion must remove them even between inspections.
    if (link.mandateStatus === "paused" || (!checkRunning && link.state === "running")) {
      previous.delete(link.grantId);
      continue;
    }
    const status = assignmentStatus(pa, link.assignmentId);
    if (!status) continue;
    const running = status.state === "running" && status.background === "pending";
    const terminalReason = running ? undefined : reasonFor(link, status, ready);
    if ((!running && !terminalReason) || !pa.valid(link.scope)) continue;
    const progress = running && !status.resultId && !status.stopped ? observe(pa, state, link, now, due) : undefined;
    if (progress) observed.add(link.grantId);
    if (running && !progress?.stalled) {
      // A missing signal cannot establish recovery. Preserve a dismissal for
      // the same source while a fresh observation period is under way.
      if (prior?.reason === "stalled" && (state.unknown.has(link.assignmentId) || prior.sourceId === progress?.sourceId)) {
        previous.delete(link.grantId);
      }
      continue;
    }
    const reason = progress?.stalled ? "stalled" : terminalReason;
    if (!reason) continue;
    const summary = link.eventId && link.summaryGoal === link.goalRevision && !eventEvidenceChanged(pa, link);
    if ((reason === "gap" || reason === "needs_review") && !summary) continue;

    const eventId = reason === "summary_failed" ? link.failureId : summary ? link.eventId : undefined;
    const sourceId = progress?.sourceId ?? (reason === "gap" || reason === "needs_review" ? link.eventId :
      reason === "summary_failed" ? link.failureId ?? link.noticeId :
      reason === "model_unavailable" ? link.noticeId : status.resultId ?? link.assignmentId);
    previous.delete(link.grantId);
    let current = prior;
    if (!current || current.reason !== reason || current.sourceId !== sourceId) {
      current = { id: randomUUID(), createdAt: new Date(now).toISOString() };
      pa.run(`INSERT INTO pa_attention(id,grantId,reason,sourceId,createdAt) VALUES(?,?,?,?,?)
        ON CONFLICT(grantId) DO UPDATE SET id=excluded.id,reason=excluded.reason,sourceId=excluded.sourceId,
          createdAt=excluded.createdAt,dismissedAt=NULL,batchId=NULL`, current.id, link.grantId, reason, sourceId, current.createdAt);
    }
    if (due && reason === "stalled" && !current.batchId) {
      const group = groups.get(link.scope) ?? { continuing: false, unassigned: [] };
      group.unassigned.push(link.grantId);
      groups.set(link.scope, group);
    }
    if (current.dismissedAt) continue;
    items.push({
      id: current.id, createdAt: current.createdAt, reason,
      mandateId: link.mandateId, taskId: link.taskId, assignmentId: link.assignmentId,
      transient: reason === "stalled" || reason === "needs_check" || reason === "model_unavailable" || reason === "summary_failed",
      ...(progress ? { lastProgressAt: new Date(progress.lastProgressAt).toISOString(), waitedMs: now - progress.since } : {}),
      ...(status.resultId ? { resultId: status.resultId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(reason === "summary_failed" ? { retryOf: link.noticeId } : {}),
      canRetest: Boolean(checkRetest && summary && link.acceptance === "evidence_summary" && canRetest(pa, link)),
    });
  }
  if (checkRunning) {
    for (const id of state.observations.keys()) {
      if (!observed.has(id)) state.observations.delete(id);
    }
  }
  for (const row of previous.values()) pa.run("DELETE FROM pa_attention WHERE id=?", row.id);
  // Resolve groups after all members have been checked, including hidden ones.
  for (const group of groups.values()) {
    if (!group.unassigned.length) continue;
    const batchId = group.batchId ?? randomBytes(16).toString("hex");
    for (const grantId of group.unassigned) {
      pa.run("UPDATE pa_attention SET batchId=? WHERE grantId=?", batchId, grantId);
    }
    // Existing rows from before the migration have no batch. Adopt them silently.
    if (!group.continuing) batches?.push(batchId);
  }
  return items;
}

export function dismissAttention(pa: PersonalAgent, ids: string[], ready: boolean): string[] {
  const visible = new Set(syncAttention(pa, ready, { checkRetest: false }).map(item => item.id));
  const current = [...new Set(ids)].filter(id => visible.has(id));
  const now = new Date(pa.host.now?.() ?? Date.now()).toISOString();
  for (const id of current) pa.run("UPDATE pa_attention SET dismissedAt=? WHERE id=?", now, id);
  return current;
}

/** Recheck a queued batch without changing the inspection clock or alert state. */
export function attentionTarget(pa: PersonalAgent, batchId: string) {
  if (pa.closed || !pa.config.enabled || !pa.config.followUp) return;
  const state = inspections.get(pa);
  if (!state) return;
  const now = pa.host.now?.() ?? Date.now();
  const rows = pa.all(`
    SELECT l.taskId,l.assignmentId,l.scope,l.grantId,a.sourceId
    FROM pa_attention a JOIN pa_task_links l ON l.grantId=a.grantId
    JOIN pa_mandates m ON m.id=l.mandateId AND m.scope=l.scope AND m.status='active'
    JOIN pa_grants g ON g.id=l.grantId AND g.scope=l.scope AND g.active=1 AND g.recipient=?
    JOIN tasks t ON t.id=l.taskId AND t.lifecycle<>'deleted'
    WHERE a.batchId=? AND a.reason='stalled' AND a.dismissedAt IS NULL
    ORDER BY a.createdAt,a.id
  `, pa.recipient, batchId);
  for (const row of rows) {
    const observed = state.observations.get(row.grantId);
    if (!observed?.stalled || now - observed.since < stalledAfter || !pa.valid(row.scope)) continue;
    const status = assignmentStatus(pa, row.assignmentId);
    if (status?.state !== "running" || status.background !== "pending" || status.resultId || status.stopped) continue;
    const progress = pa.host.progress?.(row.assignmentId);
    if (!progress || progress.waiting || progress.executionId !== observed.executionId ||
        progress.lastProgressAt !== observed.lastProgressAt ||
        row.sourceId !== JSON.stringify([progress.executionId, progress.lastProgressAt])) continue;
    return { taskId: row.taskId as string, assignmentId: row.assignmentId as string };
  }
}
