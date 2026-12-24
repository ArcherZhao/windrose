import { randomUUID } from "node:crypto";
import { currentAcceptanceAction, eventEvidenceChanged } from "./pa-evidence.ts";
import { assignmentStatus } from "./pa-results.ts";
import type { PersonalAgent } from "./pa-service.ts";

type Reason = "needs_check" | "failed" | "interrupted" | "stopped" | "timeout" | "missing" |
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
  canRetest: boolean;
};

type Link = Record<string, any>;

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
export function syncAttention(pa: PersonalAgent, ready: boolean, { checkRetest = true } = {}): AttentionItem[] {
  const links = pa.all(`
    SELECT l.mandateId,l.scope,l.grantId,l.taskId,l.assignmentId,l.resultGrant,l.actionId,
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
    ORDER BY a.rowid
  `, pa.recipient);
  const previous = new Map(pa.all("SELECT * FROM pa_attention").map(row => [row.grantId, row]));
  const items: AttentionItem[] = [];
  for (const link of links) {
    const prior = previous.get(link.grantId);
    if (link.mandateStatus === "paused") {
      previous.delete(link.grantId);
      continue;
    }
    const status = assignmentStatus(pa, link.assignmentId);
    if (!status) continue;
    const reason = reasonFor(link, status, ready);
    if (!reason || !pa.valid(link.scope)) continue;
    const summary = link.eventId && link.summaryGoal === link.goalRevision && !eventEvidenceChanged(pa, link);
    if ((reason === "gap" || reason === "needs_review") && !summary) continue;

    const eventId = reason === "summary_failed" ? link.failureId : summary ? link.eventId : undefined;
    const sourceId = reason === "gap" || reason === "needs_review" ? link.eventId :
      reason === "summary_failed" ? link.failureId ?? link.noticeId :
      reason === "model_unavailable" ? link.noticeId : status.resultId ?? link.assignmentId;
    previous.delete(link.grantId);
    let current = prior;
    if (!current || current.reason !== reason || current.sourceId !== sourceId) {
      current = { id: randomUUID(), createdAt: new Date().toISOString() };
      pa.run(`INSERT INTO pa_attention(id,grantId,reason,sourceId,createdAt) VALUES(?,?,?,?,?)
        ON CONFLICT(grantId) DO UPDATE SET id=excluded.id,reason=excluded.reason,sourceId=excluded.sourceId,
          createdAt=excluded.createdAt,dismissedAt=NULL`, current.id, link.grantId, reason, sourceId, current.createdAt);
    }
    if (current.dismissedAt) continue;
    items.push({
      id: current.id, createdAt: current.createdAt, reason,
      mandateId: link.mandateId, taskId: link.taskId, assignmentId: link.assignmentId,
      transient: reason === "needs_check" || reason === "model_unavailable" || reason === "summary_failed",
      ...(status.resultId ? { resultId: status.resultId } : {}),
      ...(eventId ? { eventId } : {}),
      ...(reason === "summary_failed" ? { retryOf: link.noticeId } : {}),
      canRetest: Boolean(checkRetest && summary && link.acceptance === "evidence_summary" && canRetest(pa, link)),
    });
  }
  for (const row of previous.values()) pa.run("DELETE FROM pa_attention WHERE id=?", row.id);
  return items;
}

export function dismissAttention(pa: PersonalAgent, ids: string[], ready: boolean): string[] {
  const visible = new Set(syncAttention(pa, ready, { checkRetest: false }).map(item => item.id));
  const current = [...new Set(ids)].filter(id => visible.has(id));
  const now = new Date().toISOString();
  for (const id of current) pa.run("UPDATE pa_attention SET dismissedAt=? WHERE id=?", now, id);
  return current;
}
