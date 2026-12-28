import { check, digest, type PaRecords } from "./storage/pa.ts";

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

/** Status only, safe for the owner UI and status-level grants. */
export function assignmentStatus(records: PaRecords, assignmentId: string) {
  const row = records.get(
    `SELECT ${assignmentStatusColumns} FROM assignments a JOIN tasks t ON t.id=a.task_id AND t.lifecycle<>'deleted'
      LEFT JOIN results r ON r.assignment_id=a.id LEFT JOIN assignment_metrics f ON f.assignment_id=a.id
      WHERE a.id=?`, assignmentId,
  );
  return row ? statusFacts(row) : undefined;
}

export function delivery(records: PaRecords, grant: string, scope: string) {
  const row = records.get(
    `SELECT l.taskId,l.assignmentId,l.resultGrant,${assignmentStatusColumns},
      CASE WHEN l.resultGrant<>'status' THEN r.text END AS first,
      CASE WHEN l.resultGrant='full' THEN f.process_feedback END AS feedback,s.session_id AS root,
      json_extract(f.process_feedback,'$.truncated') AS truncated,
      (SELECT count(*) FROM json_each(f.process_feedback,'$.subagents') child
        WHERE s.session_id<>'' AND child.value->>'sessionId'=s.session_id AND child.value->>'parentId'=s.session_id
          AND length(child.value->>'text')>0) AS followups
    FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId AND g.active=1
    JOIN assignments a ON a.id=l.assignmentId AND a.task_id=l.taskId JOIN tasks t ON t.id=l.taskId
    LEFT JOIN results r ON r.assignment_id=a.id LEFT JOIN assignment_sessions s ON s.assignment_id=a.id
    LEFT JOIN assignment_metrics f ON f.assignment_id=a.id
    WHERE t.lifecycle<>'deleted' AND l.grantId=? AND l.scope=?`,
    grant,
    scope,
  );
  check(row, records.get(`SELECT 1 FROM pa_task_links l JOIN tasks t ON t.id=l.taskId
    WHERE l.grantId=? AND l.scope=? AND t.lifecycle='deleted'`, grant, scope)
    ? "原任务已删除，无法再读取这次派发" : "派发或授权已失效");
  const feedback = JSON.parse(row.feedback ?? "{}") ?? {};
  const parents =
    row.root && Array.isArray(feedback.subagents)
      ? feedback.subagents.filter((entry: any) => entry?.sessionId === row.root && entry.parentId === row.root)
      : [];
  const followup = parents.length === 1 && typeof parents[0].text === "string" ? parents[0].text : undefined;
  const content = { first: row.first ?? undefined, followup };
  const source = { taskId: row.taskId, assignmentId: row.assignmentId, resultId: row.resultId };
  const facts = {
    source,
    ...statusFacts(row),
    resultGrant: row.resultGrant,
    followupPresent: row.followups > 0,
    followupRestricted: row.followups > 0 && row.resultGrant !== "full",
    truncated: !!(row.truncated || parents[0]?.truncated),
    followupVerified: !!followup,
  };
  // The UI and model still see the observed execution state. Only the
  // evidence version treats a delivered result and its normal settlement alike.
  const awaitingNormalSettlement = facts.delivery === "delivered" && facts.settlement === "normal" &&
    !facts.stopped && !row.outcome && ["starting", "running"].includes(facts.state);
  const versionFacts = awaitingNormalSettlement
    ? { ...facts, state: "succeeded", background: "settled", sessionReleased: true, directoryHeld: false }
    : facts;
  const version = digest([versionFacts, content]);
  return {
    ...facts,
    version,
    content,
    reference: digest([scope, grant, version]),
    sections: Object.keys(content).filter((key) => content[key as keyof typeof content] !== undefined),
  };
}

export function resultPage(record: ReturnType<typeof delivery>, maxChars: number, section = "first", cursor = "0") {
  check(section === "first" || section === "followup", "无效区段");
  const { content, ...header } = record;
  const body = content[section];
  const start = Number(cursor);
  check(
    typeof body === "string" && /^\d+$/.test(cursor) && Number.isSafeInteger(start) && start <= body.length,
    "选段不存在",
  );
  check(!(start > 0 && start < body.length && /[\uD800-\uDBFF]/.test(body[start - 1]) &&
    /[\uDC00-\uDFFF]/.test(body[start])), "选段起点不能分割字符");
  let end = Math.min(start + maxChars, body.length);
  if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
  return {
    ...header,
    section,
    cursor: String(start),
    text: body.slice(start, end),
    truncated: header.truncated || end < body.length,
    nextCursor: end < body.length ? String(end) : undefined,
  };
}

export function scanSettled(db: PaRecords) {
  const rows = db.all(`SELECT l.*,a.state,r.id AS resultId FROM pa_task_links l
    JOIN assignments a ON a.id=l.assignmentId JOIN pa_mandates m ON m.id=l.mandateId AND m.scope=l.scope
    JOIN pa_grants g ON g.id=l.grantId AND g.active=1 LEFT JOIN results r ON r.assignment_id=a.id
    WHERE l.settledKey IS NULL AND m.status<>'cancelled' AND a.state IN ('succeeded','failed','interrupted')`);
  for (const l of rows) {
    const status = assignmentStatus(db, l.assignmentId);
    if (!status) continue;
    const key = JSON.stringify([
      l.assignmentId,
      l.resultId ? "settled" : "ended_without_result",
      l.resultId ?? l.state,
    ]);
    if (!db.get("SELECT 1 FROM pa_events WHERE sourceKey=?", key)) {
      const summarize = l.resultId && l.resultGrant !== "status" && status.background !== "unknown";
      db.event(
        l.scope,
        l.mandateId,
        "notice",
        !l.resultId
          ? "执行结束，未取得答复，请核对原任务"
          : status.background === "unknown"
            ? "答复已交付，后台是否结束未核实，验收待核对"
            : status.settlement === "shutdown_interrupted"
              ? "答复已交付，服务中断后台工作，未完成事项的验收待核对"
            : summarize
              ? "答复已交付，等待核对证据"
              : "答复已交付，未授权读取正文，验收待核对",
        { assignmentId: l.assignmentId, taskId: l.taskId },
        l.grantId,
        summarize ? "pending" : "done",
        key,
      );
    }
    db.run("UPDATE pa_task_links SET settledKey=? WHERE grantId=?", key, l.grantId);
  }
}
