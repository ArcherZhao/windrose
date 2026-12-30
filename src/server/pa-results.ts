import { type PaRecords } from "./storage/pa.ts";

const assignmentStatusColumns = `a.state,a.resolution,a.settlement_kind AS settlementKind,a.cancelled_at,
      r.id AS resultId,json_extract(f.process_feedback,'$.background.outcome') AS outcome,
      (a.pa_action_id IS NOT NULL OR a.pa_execution_snapshot IS NOT NULL OR
        EXISTS (SELECT 1 FROM pa_actions p WHERE p.assignmentId=a.id) OR
        EXISTS (SELECT 1 FROM pa_task_links l WHERE l.assignmentId=a.id AND l.actionId IS NOT NULL)) AS paOriginated`;

function statusFacts(row: Record<string, any>) {
  const sessionReleased = ["succeeded", "failed", "interrupted"].includes(row.state);
  const delivered = !!row.resultId;
  const settlement = row.settlementKind ?? (row.resolution !== null && delivered
    ? (row.resolution === "" ? "automatic_check" : "legacy_unverified")
    : "normal");
  const interrupted = settlement === "shutdown_interrupted";
  const checked = ["automatic_check", "manual_stop", "automatic_stop", "automatic_timeout"].includes(settlement) ||
    interrupted && sessionReleased && row.resolution !== null;
  const stopped = !!row.cancelled_at || settlement === "manual_stop" || settlement === "automatic_stop" ||
    row.outcome === "stopped" || interrupted && sessionReleased;
  const unverified = settlement === "background_retained" || settlement === "legacy_unverified" || row.state === "needs_check";
  const background = unverified ? "unknown" :
    !sessionReleased ? "pending" :
      settlement === "automatic_timeout" || row.outcome === "timeout" ? "timeout" : stopped ? "stopped" : "settled";
  return {
    state: row.state,
    resultId: row.resultId,
    delivery: delivered ? "delivered" : sessionReleased ? "missing" : "pending",
    background,
    sessionReleased,
    directoryHeld: !!row.paOriginated && !sessionReleased,
    settlement,
    checked,
    stopped,
  };
}

/** Status only, safe for the owner UI. */
export function assignmentStatus(records: PaRecords, assignmentId: string) {
  const row = records.get(
    `SELECT ${assignmentStatusColumns} FROM assignments a JOIN tasks t ON t.id=a.task_id AND t.lifecycle<>'deleted'
      LEFT JOIN results r ON r.assignment_id=a.id LEFT JOIN assignment_metrics f ON f.assignment_id=a.id
      WHERE a.id=?`, assignmentId,
  );
  return row ? statusFacts(row) : undefined;
}
