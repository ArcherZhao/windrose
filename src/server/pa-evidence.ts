import { assignmentStatus, delivery } from "./pa-results.ts";
import { check, digest, type PaRecords } from "./storage/pa.ts";

export type PaEvidenceDependency = {
  reference: string;
  version: string;
  grantId: string;
  scope: string;
};
export type PaActionEvidence = PaEvidenceDependency[];
type TaskStatusFacts = {
  taskId: string; projectId: string; assignmentId: string; state: string;
  title?: string; tool?: string; resultGrant?: string;
};

export function actionDigest(
  id: string, mandateId: string, revision: number, scope: string,
  payload: unknown, snapshot: unknown, recipient: string, evidence: PaActionEvidence = [],
) {
  const parts = [id, mandateId, revision, scope, payload, snapshot, recipient];
  return digest(evidence.length ? [...parts, evidence] : parts);
}

export function summaryVersion(row: Record<string, any>) {
  return digest([row.id, row.scope, row.type, row.text, row.data, row.grantId]);
}

export function readTaskStatusEvidence(records: PaRecords, assignmentId: string, grantId: string,
  scope: string, projection: "project" | "linked" | "assignment", observedState?: string) {
  const row = records.get(`SELECT t.id AS taskId,t.project_id AS projectId,t.title,
      a.id AS assignmentId,a.state,a.tool_id AS tool
    FROM assignments a JOIN tasks t ON t.id=a.task_id
    WHERE a.id=? AND t.lifecycle<>'deleted'`, assignmentId);
  check(row, "PA 任务状态来源已失效");
  let value: TaskStatusFacts;
  if (projection === "project") {
    value = { taskId: row.taskId, projectId: row.projectId, title: row.title, assignmentId, state: row.state, tool: row.tool };
  } else if (projection === "assignment") {
    value = { taskId: row.taskId, projectId: row.projectId, assignmentId, state: row.state };
  } else {
    const link = records.get(`SELECT l.resultGrant FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId
      WHERE l.scope=? AND l.grantId=? AND l.taskId=? AND l.assignmentId=? AND g.active=1 AND g.recipient=?`,
      scope, grantId, row.taskId, assignmentId, records.recipient);
    check(link, "PA 任务状态授权已失效");
    value = { taskId: row.taskId, projectId: row.projectId, assignmentId, state: row.state, resultGrant: link.resultGrant };
  }
  if (observedState !== undefined) value.state = observedState;
  const version = digest(value);
  return {
    ...value, version, reference: `status:${assignmentId}:${projection}:${value.state}:${version}`,
    source: { taskId: row.taskId, assignmentId },
  };
}

export function parseTaskStatusReference(reference: string) {
  const match = /^status:([^:]+):(project|linked|assignment):([^:]+):([a-f0-9]{64})$/.exec(reference);
  return match ? { assignmentId: match[1], projection: match[2] as "project" | "linked" | "assignment", observedState: match[3], version: match[4] } : undefined;
}

/** Reuse historical state while still checking that the source exists. */
export function readTaskStatusReference(records: PaRecords, item: PaEvidenceDependency) {
  const reference = parseTaskStatusReference(item.reference);
  check(reference && item.version === reference.version, "PA 任务状态来源不可核对");
  const live = readTaskStatusEvidence(records, reference.assignmentId, item.grantId, item.scope, reference.projection);
  return { ...live, reference: item.reference, version: item.version, state: reference.observedState,
    historical: true, changed: live.state !== reference.observedState };
}

export function actionHasStatusContext(evidence: unknown) {
  return Array.isArray(evidence) && evidence.some(item => typeof item?.reference === "string" &&
    item.reference.startsWith("status:"));
}

/**
 * Recheck exactly the evidence frozen with an action. Every entry retains its
 * issuing grant and scope. Revoked or deleted material is unusable, as is a
 * delivery whose content changed after the preview was generated. Task state
 * observations remain advisory while their sources and grants remain valid.
 */
export function assertActionEvidence(records: PaRecords, actionScope: string, dependencies: PaActionEvidence) {
  check(Array.isArray(dependencies), "PA 行动依据不可核对");
  for (const item of dependencies) {
    check(item && typeof item.reference === "string" && typeof item.version === "string" &&
      typeof item.grantId === "string" && typeof item.scope === "string", "PA 行动依据不可核对");
    const source = records.get(`SELECT 1 FROM pa_sources s JOIN pa_grants g ON g.id=s.grantId
      WHERE s.scope=? AND s.source=? AND s.version=? AND g.id=? AND g.scope=? AND g.active=1 AND g.recipient=?`,
      actionScope, item.reference, item.version, item.grantId, item.scope, records.recipient);
    check(source && records.valid(item.scope), "PA 行动依据授权已变化，请重新核对");
    if (item.reference.startsWith("summary:")) {
      const row = records.get(`SELECT * FROM pa_events WHERE id=? AND scope=? AND grantId=?
        AND type='answer' AND status='done'`, item.reference.split(":")[1], item.scope, item.grantId);
      check(row && summaryVersion(row) === item.version &&
        item.reference === "summary:" + row.id + ":" + item.version, "PA 行动依据版本已变化，请重新核对");
    } else if (item.reference.startsWith("status:")) {
      readTaskStatusReference(records, item);
    } else {
      const value = delivery(records, item.grantId, item.scope);
      check(value.reference === item.reference && value.version === item.version,
        "PA 行动依据版本已变化，请重新核对");
    }
  }
}

function originalSource(records: PaRecords, event: Record<string, any>, reference: string) {
  const source = records.get(`SELECT s.version,g.id AS grantId,g.scope FROM pa_sources s
    JOIN pa_grants g ON g.id=s.grantId AND g.active=1 AND g.recipient=?
    WHERE s.scope=? AND s.source=?`, records.recipient, event.scope, reference);
  if (!source || !records.valid(source.scope)) return;
  try {
    if (reference.startsWith("status:")) {
      const value = readTaskStatusReference(records, { reference, version: source.version,
        grantId: source.grantId, scope: source.scope });
      return value.changed ? undefined : value.source;
    }
    const value = delivery(records, source.grantId, source.scope);
    if (value.reference === reference && value.version === source.version) return value.source;
  } catch { /* evidence no longer available */ }
}

export function eventEvidenceChanged(records: PaRecords, event: Record<string, any>) {
  if (event.status === "revoked" || !records.valid(event.scope)) return false;
  const data = JSON.parse(event.data ?? "{}");
  if ([...(Array.isArray(data.originalSources) ? data.originalSources : []),
    ...(Array.isArray(data.statusSources) ? data.statusSources : [])]
    .some((reference: unknown) => typeof reference !== "string" || !originalSource(records, event, reference))) return true;
  const visited = new Set<string>();
  const changed = (scope: string, references: unknown, depth: number): boolean => {
    if (!Array.isArray(references) || depth > 8) return true;
    return references.some(reference => {
      if (typeof reference !== "string" || visited.size >= 24) return true;
      // The event stores the directly quoted versions. Verify each edge even
      // when the raw report is unchanged, since an intermediate answer may
      // have changed too. The same reference in another scope must be checked.
      const key = scope + ":" + reference;
      if (visited.has(key)) return false;
      visited.add(key);
      const source = records.get(`SELECT s.source AS reference,s.version,s.grantId,g.scope
        FROM pa_sources s JOIN pa_grants g ON g.id=s.grantId
        WHERE s.scope=? AND s.source=? AND g.active=1 AND g.recipient=?`, scope, reference, records.recipient);
      if (!source) return true;
      try {
        assertActionEvidence(records, scope, [source as PaEvidenceDependency]);
        if (reference.startsWith("summary:")) {
          const summary = records.get("SELECT data FROM pa_events WHERE id=?", reference.split(":")[1]);
          if (!summary) return true;
          const detail = JSON.parse(summary.data);
          if (Array.isArray(detail.statusSources) && detail.statusSources.some((ref: string) =>
            !originalSource(records, { scope: source.scope }, ref))) return true;
          if (changed(source.scope, detail.references, depth + 1)) return true;
        }
        return false;
      } catch { return true; }
    });
  };
  return data.references !== undefined && changed(event.scope, data.references, 0);
}

/** Only link visible, current result identities, without returning any body. */
export function eventSourceRefs(records: PaRecords, event: Record<string, any>) {
  if (event.status === "revoked" || !event.grantId || !records.valid(event.scope)) return [];
  const grant = records.get("SELECT 1 FROM pa_grants WHERE id=? AND active=1 AND recipient=?",
    event.grantId, records.recipient);
  if (!grant) return [];
  const data = JSON.parse(event.data ?? "{}");
  const result = new Map<string, Record<string, any>>();
  const add = (taskId: string, assignmentId: string) => {
    const status = assignmentStatus(records, assignmentId);
    if (status) result.set(assignmentId, { taskId, assignmentId, resultId: status.resultId });
  };
  // Explicitly attached notification or manual handback.
  if (typeof data.taskId === "string" && typeof data.assignmentId === "string" &&
    records.get(`SELECT 1 FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId
      WHERE l.scope=? AND l.taskId=? AND l.assignmentId=? AND g.active=1 AND g.recipient=?`,
      event.scope, data.taskId, data.assignmentId, records.recipient)) add(data.taskId, data.assignmentId);
  for (const reference of [...(Array.isArray(data.originalSources) ? data.originalSources : []),
    ...(Array.isArray(data.statusSources) ? data.statusSources : [])]) {
    if (typeof reference !== "string") continue;
    const statusRef = parseTaskStatusReference(reference);
    if (statusRef) {
      // Keep the exact task/assignment link for an authorized historical
      // status observation even when the state subsequently changed.
      const row = records.get(`SELECT s.taskId,g.scope FROM pa_sources s JOIN pa_grants g ON g.id=s.grantId
        JOIN assignments a ON a.id=? AND a.task_id=s.taskId JOIN tasks t ON t.id=s.taskId
        WHERE s.scope=? AND s.source=? AND g.active=1 AND g.recipient=? AND t.lifecycle<>'deleted'`,
        statusRef.assignmentId, event.scope, reference, records.recipient);
      if (row && records.valid(row.scope) && !result.has(statusRef.assignmentId)) {
        result.set(statusRef.assignmentId, { taskId: row.taskId, assignmentId: statusRef.assignmentId,
          kind: "status", observedState: statusRef.observedState });
      }
    } else {
      const source = originalSource(records, event, reference);
      if (source) add(source.taskId, source.assignmentId);
    }
  }
  return [...result.values()];
}

/** Resolve only the latest applicable confirmed action for a manual follow-up.
 * Once selected in the link transaction its identity is pinned. If its
 * authorization or goal changes, the caller must request explicit conditions. */
export function currentAcceptanceAction(records: PaRecords, mandate: Record<string, any>, taskId: string,
  beforeAssignmentId: string, actionId?: string) {
  if (!records.valid(mandate.scope)) return;
  const origin = records.get(`SELECT p.*,i.text AS userText,i.grantId AS inputGrant,i.decision AS inputDecision,
      i.status AS inputStatus,g.active AS inputActive,g.recipient AS inputRecipient,g.version AS inputGrantVersion,
      l.scope AS linkScope,og.active AS linkActive,og.recipient AS linkRecipient
    FROM pa_actions p JOIN assignments a ON a.id=p.assignmentId AND a.task_id=p.taskId
    JOIN assignments target ON target.id=? AND target.task_id=p.taskId AND a.rowid<=target.rowid
    LEFT JOIN pa_task_links l ON l.actionId=p.id AND l.assignmentId=p.assignmentId AND l.taskId=p.taskId
    LEFT JOIN pa_grants og ON og.id=l.grantId
    LEFT JOIN pa_events i ON i.id=p.inputId AND i.scope=p.scope AND i.mandateId=p.mandateId AND i.type='input'
    LEFT JOIN pa_grants g ON g.id=i.grantId
    WHERE p.mandateId=? AND p.taskId=? AND p.assignmentId IS NOT NULL
      AND (? IS NULL OR p.id=?)
    ORDER BY p.revision DESC,a.rowid DESC LIMIT 1`,
    beforeAssignmentId, mandate.id, taskId, actionId ?? null, actionId ?? null);
  // Select the latest action before checking validity. A revoked origin
  // cannot silently fall back to an older accepted goal.
  if (!origin || origin.status !== "accepted" || origin.scope !== mandate.scope || origin.linkScope !== mandate.scope ||
    origin.linkActive !== 1 || origin.linkRecipient !== records.recipient || origin.inputStatus !== "done" ||
    origin.inputActive !== 1 || origin.inputRecipient !== records.recipient ||
    !Number.isSafeInteger(mandate.goalRevision) || origin.revision < mandate.goalRevision ||
    origin.revision > mandate.revision) return;
  try {
    const payload = JSON.parse(origin.payload);
    const snapshot = JSON.parse(origin.snapshot);
    const evidence = JSON.parse(origin.evidence ?? "[]");
    if (origin.digest !== actionDigest(origin.id, origin.mandateId, origin.revision, origin.scope,
      payload, snapshot, records.recipient, evidence) || typeof payload.instruction !== "string" ||
      !payload.instruction.trim()) return;
    assertActionEvidence(records, mandate.scope, evidence);
    const inputSource = records.get(`SELECT version FROM pa_sources WHERE scope=? AND source=? AND grantId=? AND requestId=?`,
      mandate.scope, origin.inputId, origin.inputGrant, origin.inputId);
    if (!inputSource || inputSource.version !== digest(origin.userText)) return;
    return origin;
  } catch { /* unavailable origin */ }
}
