import { randomUUID } from "node:crypto";
import { runPaTurn } from "../pa/runtime.ts";
import { boundPaToolResult, buildPaInput, jsonBytes, paContextBudget } from "../pa/context.ts";
import type { PersonalAgent } from "./pa-service.ts";
import { check, digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { paMemoryContext, runPaMemoryTool } from "./pa-memory.ts";
import { isPaMemoryTool } from "../pa/tools.ts";
import { delivery, resultPage } from "./pa-results.ts";
import { actionDigest, assertActionEvidence, currentAcceptanceAction, readTaskStatusEvidence, readTaskStatusReference, summaryVersion, type PaActionEvidence, type PaEvidenceDependency } from "./pa-evidence.ts";
import { RequestError } from "./request-error.ts";
import { dispatchHistoryTurn } from "./task-history.ts";

const CHAT_HISTORY_MESSAGES = 100;

type Row = Record<string, any>;
type Args = Record<string, unknown>;

function compact(value: string | null | undefined, length = 300) {
  if (typeof value !== "string") return undefined;
  const end = value.length > length && /[\uD800-\uDBFF]/u.test(value[length - 1]) ? length - 1 : length;
  return value.slice(0, end);
}

function page<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)?.id : undefined };
}

/** A claim owns the model exchange, but SQLite remains the authority on every
 * actual read, request, proposal and final decision. */
export async function runClaim(pa: PersonalAgent, e: Row, signal: AbortSignal) {
  const config = { ...pa.config };
  const budget = paContextBudget(config);
  const configVersion = digest(config);
  const apiKey = process.env[config.apiKeyEnv];
  const data = JSON.parse(e.data);
  const notice = e.type === "notice";
  const mode = notice ? "notice" : data.mode;
  check(notice || ["question", "auto", "bound", "new"].includes(mode), "PA 输入归属无效");
  let mandate = e.mandateId ? pa.mandate(e.mandateId) : undefined;
  const revision = mandate?.revision;
  const goalRevision = mandate?.goalRevision;
  const grantId = e.grantId as string;
  check(grantId, "PA 输入授权缺失");
  // Retain the explicit authorization decisions of interrupted supplements
  // as well as their user text when processing the replacement claim.
  const supplements = !notice && mode === "bound" ? pa.all(`SELECT id,text,data,grantId FROM pa_events
    WHERE scope=? AND status='superseded' AND decision=? ORDER BY rowid`, e.scope, e.id)
    .map(row => ({ ...row, data: JSON.parse(row.data) })) : [];
  const inputMaterials: Row[] = notice ? [] : [...supplements, { id: e.id, grantId, data }];
  // A pending retest can be carried into a bound supplement before the model runs.
  const retestTarget = inputMaterials.findLast(item => item.data.retestTarget)?.data.retestTarget;
  const allowed = new Set<string>(inputMaterials.flatMap(item => Array.isArray(item.data.projectIds) ? item.data.projectIds : []));
  const allowedTasks = new Set<string>(inputMaterials.flatMap(item =>
    item.data.allowTasks === true && Array.isArray(item.data.projectIds) ? item.data.projectIds : []));
  const allowTasks = allowedTasks.size > 0;
  const watched = new Map<string, { version: string; current?: () => string }>();
  const evidenceRefs = new Set<string>();
  const statusEvidenceRefs = new Set<string>();
  const actionEvidence = new Map<string, PaEvidenceDependency>();
  const freezeEvidence = () => [...actionEvidence.values()].sort((a,b) => a.reference.localeCompare(b.reference));
  let evidenceChanged: RequestError | undefined;
  const changed = (): never => {
    const error = new RequestError(409, "PA 来源版本已变化，请重新核对", notice ? "PA_EVIDENCE_CHANGED" : undefined);
    // Pi translates guard failures into error events. Preserve the original
    // reason only for a genuine observed version change within this claim.
    if (notice) evidenceChanged = error;
    throw error;
  };

  const guard = () => {
    check(!signal.aborted && !pa.closed && pa.config.enabled && digest(pa.config) === configVersion &&
      process.env[config.apiKeyEnv] === apiKey && !!apiKey?.trim(), "PA 请求已取消或模型接收方已变化");
    check(pa.valid(e.scope) && Date.now() < e.deadline, "PA 授权或预算已失效");
    const current = pa.get("SELECT * FROM pa_events WHERE id=?", e.id);
    check(current && current.scope === e.scope && current.status === "running" && current.lease === e.lease &&
      current.expires > Date.now() && !current.decision, "PA 领取已失效");
    if (e.mandateId) {
      const m = pa.mandate(e.mandateId, revision);
      check(m.scope === e.scope && m.status === "active" && m.goalRevision === goalRevision, "PA 委托已变化");
    }
    for (const { version, current: readVersion } of watched.values()) {
      if (readVersion && readVersion() !== version) changed();
    }
    return current;
  };

  const remember = (source: string, version: string, current: (() => string) | undefined,
    grant = grantId, task: string | null = null) => {
    const existing = watched.get(source);
    if (existing && existing.version !== version) changed();
    const g = pa.get("SELECT active,recipient FROM pa_grants WHERE id=?", grant);
    check(g?.active === 1 && g.recipient === pa.recipient, "PA 来源授权已失效");
    pa.source(e.scope, grant, e.id, source, version, task);
    watched.set(source, { version, current });
  };

  // A consumed input may have incorporated interrupted supplements.
  // Rebuild the same chronological intent for later questions and acceptance,
  // verifying the persisted source of every included message.
  const readInputBundle = (id: string) => {
    const rows = pa.all(`SELECT i.id,i.text,i.grantId,i.status
      FROM pa_events i JOIN pa_grants g ON g.id=i.grantId AND g.active=1 AND g.recipient=?
      WHERE i.scope=? AND i.type='input'
        AND ((i.id=? AND i.status='done') OR (i.decision=? AND i.status='superseded'))
      ORDER BY i.rowid`, pa.recipient, e.scope, id, id);
    const latest = rows.at(-1);
    check(latest?.id === id && latest.status === "done", "PA 原始用户要求不可核对");
    const sources = rows.map(row => {
      const version = digest(row.text);
      check(pa.get(`SELECT 1 FROM pa_sources WHERE scope=? AND grantId=? AND requestId=? AND source=? AND version=?`,
        e.scope, row.grantId, row.id, row.id, version), "PA 原始用户要求的来源不可核对");
      return { id: row.id, version };
    });
    const text = rows.length === 1 ? latest.text : JSON.stringify({
      earlierInputs: rows.slice(0, -1).map(row => row.text),
      latestInput: latest.text,
      rule: "按先后顺序理解补充要求，冲突以最新要求为准，不确定时请求澄清",
    });
    return { text, sources };
  };

  // The input snapshot can only narrow: a standing scope reduced after the
  // message was accepted applies to this claim as well.
  const targets = () => {
    const standing = pa.standing();
    return pa.targets().filter(target => allowed.has(target.projectId) && standing.projectIds.includes(target.projectId));
  };
  const links = () => pa.all(`SELECT l.taskId,l.assignmentId,l.grantId,l.resultGrant,a.state,t.project_id AS projectId
      FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId AND g.active=1 AND g.recipient=?
      JOIN assignments a ON a.id=l.assignmentId AND a.task_id=l.taskId JOIN tasks t ON t.id=l.taskId
      WHERE l.scope=? AND t.lifecycle<>'deleted'
      ${notice ? "AND l.taskId=? AND l.assignmentId=? AND l.grantId=?" : ""}
      ORDER BY a.rowid DESC`, pa.recipient, e.scope,
      ...(notice ? [data.taskId, data.assignmentId, grantId] : []));
  const projectAllowed = (id: string) => allowedTasks.has(id) && pa.standing().allowTasks &&
    targets().some(target => target.projectId === id);

  // Acceptance judges one result against one goal, so memory stays out of it.
  const { memory } = pa.host;
  const memoryAccess = !memory || notice ? undefined : pa.host.memoryWritable ? "write" : "read";
  // Project memory is distilled from tasks, so it needs the same permission.
  const memoryProjects = () => {
    const ids = new Set(targets().map(target => target.projectId).filter(projectAllowed));
    return pa.host.projects.listDispatchTargets().filter(project => ids.has(project.id));
  };

  // Material that is gone is explained, not silently missing (plan §5.0).
  const taskDeleted = (taskId: unknown) => !!pa.get("SELECT 1 FROM tasks WHERE id=? AND lifecycle='deleted'", taskId as string);
  const taskMetadata = (taskId: string) => {
    const task = pa.get("SELECT id,project_id AS projectId,title FROM tasks WHERE id=? AND lifecycle<>'deleted'", taskId);
    check(task, taskDeleted(taskId) ? "原任务已删除，无法再读取" : "PA 任务不可用");
    const linked = links().filter(l => l.taskId === taskId);
    const project = projectAllowed(task.projectId);
    check(project || linked.length > 0, "该任务不在 PA 的可见范围内，也未关联到本委托");
    const visible = project
      ? pa.all(`SELECT id AS assignmentId,state,tool_id AS tool FROM assignments
        WHERE task_id=? AND ${dispatchHistoryTurn()} ORDER BY rowid DESC LIMIT 10`, taskId)
      : linked.map(({ assignmentId, state }) => ({ assignmentId, state }));
    return { id: task.id as string, projectId: task.projectId as string,
      title: project ? compact(task.title) : undefined, assignments: visible,
      grant: project ? grantId : linked[0].grantId as string };
  };

  let statusQuery = false;
  const rememberStatus = (taskId: string, assignmentId: string, grant: string,
    projection: "project" | "linked" | "assignment", observedState?: string) => {
    statusQuery = true;
    const g = pa.get("SELECT scope FROM pa_grants WHERE id=? AND active=1 AND recipient=?", grant, pa.recipient);
    check(g, "PA 任务状态授权已失效");
    const value = readTaskStatusEvidence(pa, assignmentId, grant, g.scope, projection, observedState);
    check(value.taskId === taskId, "PA 任务状态来源不可核对");
    remember(value.reference, value.version, undefined, grant, taskId);
    statusEvidenceRefs.add(value.reference);
    actionEvidence.set(value.reference, { reference: value.reference, version: value.version, grantId: grant, scope: g.scope });
    return value;
  };

  const readTask = (taskId: string) => {
    const { grant: _grant, ...value } = taskMetadata(taskId);
    return value;
  };

  // The runtime calls this after budget clipping. We freeze only full list
  // entries that will enter Pi history under the current authorization.
  const recordTaskStatuses = (value: Row) => {
    const taskId = value.id;
    check(typeof taskId === "string" && Array.isArray(value.assignments), "PA 任务状态结果不完整");
    const current = taskMetadata(taskId);
    check(value.projectId === current.projectId, "PA 任务状态来源已失效");
    if (!value.assignments.length) {
      remember("task:" + taskId, digest([taskId, value.projectId]), undefined, current.grant, taskId);
    }
    for (const assignment of value.assignments) {
      if (projectAllowed(value.projectId))
        rememberStatus(taskId, assignment.assignmentId, grantId, "project", assignment.state);
      else {
        const link = links().find(l => l.taskId === taskId && l.assignmentId === assignment.assignmentId);
        check(link, "PA 任务状态授权已失效");
        rememberStatus(taskId, assignment.assignmentId, link.grantId, "linked", assignment.state);
      }
    }
  };

  const getLink = (taskId: unknown, assignmentId: unknown) => {
    const link = links().find(l => l.taskId === taskId && l.assignmentId === assignmentId);
    check(link, taskDeleted(taskId) ? "原任务已删除，无法再读取这次派发" : "PA 派发不可用或没有结果授权");
    return link;
  };

  const readDelivery = (link: Row) => {
    const value = delivery(pa, link.grantId, e.scope);
    remember(value.reference, value.version,
      () => delivery(pa, link.grantId, e.scope).version, link.grantId, link.taskId);
    evidenceRefs.add(value.reference);
    actionEvidence.set(value.reference, { reference: value.reference, version: value.version, grantId: link.grantId, scope: link.scope ?? e.scope });
    return value;
  };

  // Derived summaries carry direct references. Resolve and verify each edge
  // in the issuing generation before exposing either the summary or a leaf.
  const summaryRef = (row: Row) => "summary:" + row.id + ":" + summaryVersion(row);
  type Evidence = {
    reference: string;
    version: string;
    grantId: string;
    taskId: string | null;
    scope: string;
    current?: () => string;
    originalSources: string[];
    summary?: string;
    references?: string[];
    value?: ReturnType<typeof delivery>;
    statusValue?: ReturnType<typeof readTaskStatusReference>;
  };
  const readSummary = (id: string) => {
    const row = pa.get(`SELECT e.* FROM pa_events e JOIN pa_grants g ON g.id=e.grantId
      WHERE e.id=? AND e.type='answer' AND e.status='done' AND g.active=1 AND g.recipient=?`, id, pa.recipient);
    check(row && pa.valid(row.scope), "PA 摘要来源已失效");
    return row;
  };
  const resolveReference = (reference: string, originScope = e.scope, ancestors = new Set<string>(),
    resolved = new Map<string, Evidence>()): Evidence => {
    check(!ancestors.has(reference) && ancestors.size < 8 && (reference.startsWith("status:") ||
      [...resolved.values()].filter(item => !item.statusValue).length < 24), "PA 引用循环或回读层级超出预算");
    check(pa.valid(originScope), "PA 引用代次已失效");
    const source = pa.get(`SELECT s.*,g.scope AS grantScope FROM pa_sources s JOIN pa_grants g ON g.id=s.grantId
      WHERE s.scope=? AND s.source=? AND g.active=1 AND g.recipient=?`, originScope, reference, pa.recipient);
    check(source && pa.valid(source.grantScope), "PA 原文引用不可用");
    if (!ancestors.size && originScope === e.scope && source.grantScope !== e.scope) {
      // Inherited scope dependencies protect revocation. They do not alone
      // authorize sibling references; the claim must have exposed an edge.
      check(watched.has(reference), "PA 跨代引用尚未获授权");
    }
    const cached = resolved.get(reference);
    if (cached) {
      check(cached.version === source.version && cached.grantId === source.grantId, "PA 原文版本已变化");
      return cached;
    }
    if (reference.startsWith("summary:")) {
      check(!notice, "PA 当前通知不能读取其他摘要");
      const id = reference.split(":")[1];
      const row = readSummary(id);
      check(row.scope === source.grantScope && row.grantId === source.grantId && summaryRef(row) === reference &&
        summaryVersion(row) === source.version, "PA 摘要版本已变化");
      return resolveSummary(row, reference, ancestors, resolved);
    }
    if (reference.startsWith("status:")) {
      const dependency = { reference, version: source.version, grantId: source.grantId, scope: source.grantScope };
      const statusValue = readTaskStatusReference(pa, dependency);
      check(!notice || (statusValue.taskId === data.taskId && statusValue.assignmentId === data.assignmentId &&
        source.grantId === grantId), "PA 当前通知不能读取其他派发");
      const result = { ...dependency, taskId: statusValue.taskId, statusValue,
        originalSources: [reference] };
      resolved.set(reference, result);
      return result;
    }
    const link = pa.get(`SELECT taskId,assignmentId,scope,grantId FROM pa_task_links
      WHERE grantId=? AND scope=? AND taskId=?`, source.grantId, source.grantScope, source.taskId);
    check(link && (!notice || (link.taskId === data.taskId && link.assignmentId === data.assignmentId &&
      link.grantId === grantId)), "PA 原文引用已失效");
    const value = delivery(pa, link.grantId, link.scope);
    check(value.reference === reference && value.version === source.version, "PA 原文版本已变化");
    const result = { reference, version: value.version, grantId: link.grantId, scope: link.scope,
      taskId: link.taskId, value, originalSources: [reference],
      current: () => delivery(pa, link.grantId, link.scope).version };
    resolved.set(reference, result);
    return result;
  };

  const resolveSummary = (row: Row, reference: string, ancestors: Set<string>, resolved: Map<string, Evidence>) => {
    const detail = JSON.parse(row.data);
    const references: string[] = detail.references;
    check(Array.isArray(references) && references.length <= 24 && references.every(ref => typeof ref === "string"), "PA 摘要来源不可核对");
    const path = new Set([...ancestors, reference]);
    const leaves = references.flatMap(ref => resolveReference(ref, row.scope, path, resolved).originalSources);
    const originalSources = [...new Set(leaves)].sort();
    if (detail.originalSources !== undefined)
      check(digest(originalSources) === digest(detail.originalSources), "PA 摘要原始来源不可核对");
    if (Array.isArray(detail.statusSources)) {
      for (const stateRef of detail.statusSources) {
        check(typeof stateRef === "string" && stateRef.startsWith("status:"), "PA 摘要状态来源不可核对");
        // Keep status leaves in the checked set for host-side verification.
        // They are omitted from model-facing summary references.
        resolveReference(stateRef, row.scope, path, resolved);
      }
    }
    const result = { reference, version: summaryVersion(row), scope: row.scope, grantId: row.grantId,
      taskId: null, summary: row.text, references, originalSources, current: () => summaryVersion(readSummary(row.id)) };
    resolved.set(reference, result);
    return result;
  };

  const recordEvidence = (evidence: Evidence, checked: Map<string, Evidence>) => {
    for (const item of checked.values()) {
      remember(item.reference, item.version, item.current, item.grantId, item.taskId);
      actionEvidence.set(item.reference, {
        reference: item.reference, version: item.version, grantId: item.grantId, scope: item.scope,
      });
      if (item.statusValue) statusEvidenceRefs.add(item.reference);
    }
    if (evidence.statusValue) statusEvidenceRefs.add(evidence.reference);
    else evidenceRefs.add(evidence.reference);
  };

  const recall = (reference: string, record = false) => {
    const checked = new Map<string, Evidence>();
    const evidence = resolveReference(reference, e.scope, new Set(), checked);
    if (record) recordEvidence(evidence, checked);
    return evidence;
  };

  const recordFrozenEvidence = (dependencies: PaActionEvidence) => {
    assertActionEvidence(pa, e.scope, dependencies);
    for (const item of dependencies) {
      const taskId = pa.get("SELECT taskId FROM pa_sources WHERE scope=? AND source=? AND grantId=?",
        e.scope, item.reference, item.grantId)?.taskId ?? null;
      const isStatus = item.reference.startsWith("status:");
      remember(item.reference, item.version, isStatus ? undefined : () => {
        assertActionEvidence(pa, e.scope, [item]);
        return item.version;
      }, item.grantId, taskId);
      actionEvidence.set(item.reference, item);
      if (isStatus) statusEvidenceRefs.add(item.reference);
      else evidenceRefs.add(item.reference);
    }
  };

  const summaryPage = (value: Evidence, section = "summary", cursor = "0") => {
    const body = value.summary;
    const start = Number(cursor);
    check(section === "summary" && typeof body === "string" && /^\d+$/.test(cursor) &&
      Number.isSafeInteger(start) && start <= body.length && !/[\uDC00-\uDFFF]/.test(body[start] ?? ""), "PA 摘要选段不可用");
    let end = Math.min(start + budget.pageChars, body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    return { reference: value.reference, version: value.version, section, cursor: String(start),
      text: body.slice(start, end), references: value.references, originalSources: value.originalSources,
      historical: true, rule: "历史答复。任务状态需按当前查询核对。",
      truncated: end < body.length, nextCursor: end < body.length ? String(end) : undefined };
  };

  const evidencePage = (value: Evidence, args: Args) => {
    const section = typeof args.section === "string" ? args.section : undefined;
    const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
    if (value.statusValue) {
      check(section === undefined || section === "status", "PA 任务状态选段不可用");
      const { source, version, reference, assignmentId, state, projectId } = value.statusValue;
      return { source, reference, version, section: "status", assignmentId, state, projectId, historical: true };
    }
    return value.value ? resultPage(value.value, budget.pageChars, section, cursor) : summaryPage(value, section, cursor);
  };

  const exposeSummary = (row: Row, length = 1000, onRetained?: Array<() => void>) => {
    const reference = summaryRef(row);
    const checked = new Map<string, Evidence>();
    const item = resolveSummary(row, reference, new Set(), checked);
    const record = () => {
      if (JSON.parse(row.data).statusQuery === true) statusQuery = true;
      recordEvidence(item, checked);
    };
    if (onRetained) onRetained.push(record);
    else record();
    const text = compact(row.text, length)!;
    return { id: row.id, type: row.type, createdAt: row.createdAt, text,
      historical: true, rule: "历史答复。任务状态需按当前查询核对，不能据此认定当前状态。",
      reference, version: item.version, sections: ["summary"], references: item.references,
      originalSources: item.originalSources, truncated: text.length < row.text.length,
      cursor: "0", nextCursor: text.length < row.text.length ? String(text.length) : undefined };
  };

  const validate = (name: string, args: Args) => {
    switch (name) {
      case "listTargets": case "listTasks": case "listPending":
      case "memoryRead": case "memorySearch": case "memoryNote": return;
      case "getTask": taskMetadata(String(args.taskId)); return;
      case "getResult": getLink(args.taskId, args.assignmentId); return;
      case "readResultSection": {
        evidencePage(recall(String(args.reference)), args);
        return;
      }
      case "getMandate":
        check(mandate && (!args.mandateId || args.mandateId === mandate.id), "PA 委托不可用");
        return;
      case "proposeDispatch": {
        check(!retestTarget, "PA 补测只能续聊本次核对的派发");
        check(mode === "auto" || mode === "bound" || mode === "new", "PA 当前输入不能创建派发");
        check(targets().some(t => t.projectId === args.projectId && t.kind === args.kind), "PA 派发目标不可用");
        check(pa.tools().some(t => t.id === args.tool), "PA 派发工具不可用");
        return;
      }
      case "proposeContinuation": {
        check(mode === "bound" && mandate, "PA 请先选择原委托");
        getLink(args.taskId, args.assignmentId);
        return;
      }
      default: throw new Error("PA 工具不受支持");
    }
  };

  const listTasks = (args: Args, pending: boolean) => {
    const limit = Math.min(Number(args.limit ?? 8), 8);
    const cursor = String(args.cursor ?? "");
    const projectIds = targets().filter(t => projectAllowed(t.projectId)).map(t => t.projectId);
    const linked = links();
    const linkedIds = [...new Set(linked.map(l => l.taskId))] as string[];
    if (!projectIds.length && !linkedIds.length) return { items: [] };
    // Scope project IDs and individual linked task IDs independently.
    const conditions: string[] = [];
    const params: (string | number)[] = [cursor];
    if (projectIds.length) {
      conditions.push(`t.project_id IN (${projectIds.map(() => "?").join(",")})`);
      params.push(...projectIds);
    }
    if (linkedIds.length) {
      conditions.push(`t.id IN (${linkedIds.map(() => "?").join(",")})`);
      params.push(...linkedIds);
    }
    let pendingClause = "";
    if (pending) {
      const visible: string[] = [];
      if (projectIds.length) {
        visible.push(`t.project_id IN (${projectIds.map(() => "?").join(",")})`);
        params.push(...projectIds);
      }
      if (linked.length) {
        visible.push(`a.id IN (${linked.map(() => "?").join(",")})`);
        params.push(...linked.map(l => l.assignmentId));
      }
      pendingClause = `AND EXISTS (SELECT 1 FROM assignments a WHERE a.task_id=t.id
        AND a.state IN ('queued','starting','running','needs_check') AND (${visible.join(" OR ")}))`;
    }
    params.push(limit + 1);
    const rows = pa.all(`SELECT t.id FROM tasks t WHERE t.lifecycle<>'deleted' AND t.id>?
      AND (${conditions.join(" OR ")}) ${pendingClause} ORDER BY t.id LIMIT ?`, ...params)
      .map(t => ({ id: t.id as string }));
    const result = page(rows, limit);
    // Bind actual returned task metadata to their respective grants and avoid
    // exposing complete task bodies or unlinked assignment history.
    return { items: result.items.map(t => readTask(t.id)), nextCursor: result.nextCursor };
  };

  // A confirmed action gives the current execution goal its canonical
  // instruction. Earlier conversational drafts remain in the audit record.
  const confirmedGoal = () => {
    const row = pa.get(`SELECT a.*,i.grantId AS inputGrant,i.decision,
        coalesce(a.confirmedThroughEvent, d.rowid, i.rowid) AS historyBoundary
      FROM pa_actions a JOIN pa_events i ON i.id=a.inputId AND i.scope=a.scope AND i.status='done'
      JOIN pa_grants g ON g.id=i.grantId AND g.active=1 AND g.recipient=?
      LEFT JOIN pa_events d ON d.id=i.decision
      WHERE a.scope=? AND a.mandateId=? AND a.status='accepted'
      ORDER BY a.revision DESC,a.rowid DESC LIMIT 1`, pa.recipient, e.scope, mandate?.id ?? null);
    if (!row) return { historyBoundary: 0, goal: undefined, inputGrant: grantId };
    const payload = JSON.parse(row.payload);
    const snapshot = JSON.parse(row.snapshot);
    if (row.digest !== actionDigest(row.id, row.mandateId, row.revision, row.scope, payload, snapshot, pa.recipient,
      JSON.parse(row.evidence ?? "[]"))) {
      return { historyBoundary: row.historyBoundary, inputGrant: row.inputGrant,
        goal: { actionId: row.id, unavailable: "PA 历史确认目标无法核对，请明确当前要求。" } };
    }
    const goal: Row = {
      actionId: row.id, revision: row.revision, confirmedInstruction: payload.instruction,
      rule: "最近已确认的执行要求。当前用户输入中的修订优先。",
    };
    try {
      assertActionEvidence(pa, e.scope, JSON.parse(row.evidence ?? "[]"));
    } catch {
      // Do not inject old evidence-derived instructions into a new draft.
      // The previous confirmed action remains visible in the owner UI.
      return { historyBoundary: row.historyBoundary, inputGrant: row.inputGrant,
        goal: { actionId: row.id, unavailable: "原目标的执行依据已变化，请核对当前结果并明确新要求。" } };
    }
    const decision = row.decision && pa.get("SELECT data FROM pa_events WHERE id=? AND type='proposal' AND status='done'", row.decision);
    // Re-preview can replace the instruction independently of the original
    // user input. Only use that input when the original proposed action won.
    if (decision && JSON.parse(decision.data).actionId === row.id) {
      goal.userRequirements = readInputBundle(row.inputId).text;
    }
    return { historyBoundary: row.historyBoundary, goal, inputGrant: row.inputGrant };
  };

  const mandateFootprint = () => {
    check(mandate, "PA 委托不可用");
    const linked = links().slice(0, 10).map(item => {
      const { taskId, assignmentId, state, resultGrant } = item;
      if (!notice) rememberStatus(taskId, assignmentId, item.grantId, "linked");
      return { taskId, assignmentId, state, resultGrant };
    });
    const pending = !notice && pa.get(`SELECT id FROM pa_actions WHERE mandateId=? AND scope=? AND status='pending'`,
      mandate.id, e.scope);
    const confirmed = !notice ? confirmedGoal() : undefined;
    if (confirmed?.goal) {
      remember("confirmed-goal:" + confirmed.goal.actionId, digest(confirmed), () => digest(confirmedGoal()), confirmed.inputGrant);
      if (!confirmed.goal.unavailable) {
        const source = pa.get("SELECT evidence FROM pa_actions WHERE id=?", confirmed.goal.actionId)!;
        const dependencies: PaActionEvidence = JSON.parse(source.evidence ?? "[]");
        recordFrozenEvidence(dependencies);
      }
    }
    return { id: mandate.id, revision: mandate.revision, ...(confirmed?.goal ? { goal: confirmed.goal } : {}),
      status: mandate.status, linked,
      currentStep: pending ? "pending_confirmation" : linked.find(item =>
        ["queued", "starting", "running", "needs_check"].includes(item.state))?.state ?? linked[0]?.state ?? "planning",
      pendingDecision: pending ? { actionId: pending.id } : undefined };
  };

  const query = (name: string, args: Args) => {
    if (!isPaMemoryTool(name)) return queryTasks(name, args);
    // Memory commits its own files and record together, so it cannot run inside another transaction.
    guard();
    return runPaMemoryTool(memory!, name, args, { projects: memoryProjects(), pageChars: budget.pageChars });
  };
  const queryTasks = (name: string, args: Args) => writeTransaction(pa.db, () => {
    guard();
    validate(name, args);
    switch (name) {
      case "listTargets": {
        const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
        const values = targets().map(t => ({ ...t, id: t.projectId })).sort((a, b) => compare(a.id, b.id));
        const result = page(values.filter(t => compare(t.id, String(args.cursor ?? "")) > 0), Math.min(Number(args.limit ?? 8), 8));
        // Same as at claim: what the model saw is recorded, but narrowing the
        // scope later in the turn must not fail it.
        if (!watched.has("targets")) remember("targets", digest(targets()), undefined);
        return result;
      }
      case "listTasks": case "listPending":
        statusQuery = true;
        return listTasks(args, name === "listPending");
      case "getTask":
        statusQuery = true;
        return readTask(String(args.taskId));
      case "getResult": {
        const link = getLink(args.taskId, args.assignmentId);
        const result = delivery(pa, link.grantId, e.scope);
        if (!result.sections.length) {
          const status = rememberStatus(link.taskId, link.assignmentId, link.grantId, "linked");
          const { content, ...header } = result;
          return { ...header, reference: status.reference, version: status.version, historical: true };
        }
        const { content, ...header } = readDelivery(link);
        const available = Object.keys(content).filter(key => content[key as keyof typeof content] !== undefined);
        const summary = available.map(key => compact(String(content[key as keyof typeof content]), 280)).join("\n");
        return { ...header, sections: available, summary, truncated: header.truncated ||
          available.some(key => String(content[key as keyof typeof content]).length > 280) };
      }
      case "readResultSection": {
        return evidencePage(recall(String(args.reference), true), args);
      }
      case "getMandate":
        statusQuery = true;
        return mandateFootprint();
      default: throw new Error("PA 查询工具不可用");
    }
  });

  const complete = (type: string, text: string, detail: Row, usage: unknown = null) => {
    if (type === "answer") {
      if (notice && config.followUp) {
        const marker = /^\[需核对\][ \t]*(?:\r?\n|$)/.exec(text);
        if (marker) {
          text = text.slice(marker[0].length);
          check(text.trim(), "PA 总结缺少核对说明");
        }
        detail = { ...detail, goalRevision, followUpNeeded: Boolean(marker) || detail.acceptance === "needs_review" };
      }
      const references = [...evidenceRefs].sort();
      const originalSources = [...new Set(references.flatMap(reference => recall(reference).originalSources))].sort();
      const statusSources = [...statusEvidenceRefs].sort();
      detail = { ...detail, references, originalSources, ...(statusQuery || statusSources.length
        ? { statusQuery: true, statusSources } : {}) };
    }
    const decision = pa.event(e.scope, mandate?.id ?? null, type, text, detail, grantId);
    check(pa.run(`UPDATE pa_events SET mandateId=?,status='done',decision=?,usage=?,lease=NULL
      WHERE id=? AND lease=? AND status='running' AND decision IS NULL`,
      mandate?.id ?? null, decision, JSON.stringify(usage), e.id, e.lease).changes === 1, "PA 领取已失效");
    return decision;
  };
  let proposalDecision: string | undefined;
  const propose = (name: string, args: Args) => writeTransaction(pa.db, () => {
    guard();
    validate(name, args);
    if (name === "proposeContinuation") {
      if (retestTarget && (args.taskId !== retestTarget.taskId || args.assignmentId !== retestTarget.assignmentId)) {
        proposalDecision = complete("answer", "补测目标与本次核对的派发不一致，未生成草稿。请查看原任务，或回复本委托说明要补测的派发。",
          { clarification: "retest", ...retestTarget });
        return { clarification: true };
      }
      // The host derives the session from the associated, settled dispatch.
      // If its identity or local history cannot be verified, keep the advice.
      let action;
      try {
        action = pa.draft(mandate!, e.id, args, freezeEvidence());
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        const detail = { taskId: args.taskId, assignmentId: args.assignmentId, instruction: args.instruction };
        proposalDecision = complete("answer",
          `${error.message} 请从原任务手动续聊或核对后重新预览。\n任务：${args.taskId}\n派发：${args.assignmentId}\n补充指令：\n${args.instruction}`, detail);
        return { manual: true, ...detail };
      }
      proposalDecision = complete("proposal", "已保存原任务续聊草稿，请核对并确认。", action);
      return action;
    }
    const candidates = mode === "auto" ? candidateFootprints() : [];
    if (candidates.length > 0) {
      const ids = [...new Set(candidates.map(item => item.id))];
      proposalDecision = complete("answer", "已有可能相关的委托。请选择现有委托，或明确选择新委托后再派发。",
        { clarification: "mandate", candidates: ids });
      return { clarification: true, candidates: ids };
    }
    const target = targets().find(t => t.projectId === args.projectId && t.kind === args.kind)!;
    const sameName = targets().filter(t => t.name === target.name);
    if (sameName.length > 1) {
      proposalDecision = complete("answer",
        "有多个同名目标，请在目标列表选择唯一目标后再派发。",
        { clarification: "target", candidates: sameName.map(({ projectId, kind }) => ({ projectId, kind })) });
      return { clarification: true };
    }
    // If the requested mode cannot be represented as a verified execution
    // snapshot, preserve the user's instruction as a manual handback. Never
    // substitute a more permissive mode or a different tool.
    const requestedMode = pa.tools().find(t => t.id === args.tool);
    if (args.strictReadOnly === true || (args.mode !== undefined && !requestedMode?.modes.includes(String(args.mode))) ||
        (args.mode === undefined && (!requestedMode?.defaultMode || !requestedMode.modes.includes(requestedMode.defaultMode)))) {
      const reason = args.strictReadOnly === true ? "PA 尚无已验证的严格只读执行能力。" : "PA 无法核实所选权限模式。";
      proposalDecision = complete("answer", `${reason} 请手动使用合适工具。\n原指令：\n${args.instruction}`, {
        target: { kind: args.kind, projectId: args.projectId }, tool: args.tool, mode: args.mode, instruction: args.instruction,
      });
      return { manual: true, reason };
    }
    if (!mandate) {
      check(mode === "auto" || mode === "new", "PA 独立问答不能创建委托");
      const id = randomUUID();
      const title = compact(e.text.trim(), 100) || "新委托";
      pa.run("INSERT INTO pa_mandates(id,title,scope) VALUES(?,?,?)", id, title, e.scope);
      mandate = pa.mandate(id);
    }
    const action = pa.draft(mandate, e.id, args, freezeEvidence());
    proposalDecision = complete("proposal", "已保存派发草稿，请核对并确认。", action);
    return action;
  });

  const candidateFootprints = (reference?: Row, onRetained?: Array<() => void>) => {
    if (mode !== "auto" || !allowTasks) return [];
    const ids = targets().filter(t => projectAllowed(t.projectId)).map(t => t.projectId);
    if (!ids.length) return [];
    const read = () => pa.all(`SELECT m.id,m.revision,m.scope,m.status,l.taskId,l.assignmentId,l.grantId,a.state
      FROM pa_task_links l JOIN pa_mandates m ON m.id=l.mandateId AND m.scope=l.scope
      JOIN pa_grants g ON g.id=l.grantId AND g.active=1 AND g.recipient=?
      JOIN assignments a ON a.id=l.assignmentId AND a.task_id=l.taskId JOIN tasks t ON t.id=l.taskId
      WHERE t.lifecycle<>'deleted' AND m.status='active' AND t.project_id IN (${ids.map(() => "?").join(",")})
      ${reference ? "AND l.taskId=? AND l.assignmentId=?" : ""}
      ORDER BY m.id,l.assignmentId LIMIT 8`, pa.recipient, ...ids,
      ...(reference ? [reference.taskId, reference.assignmentId] : [])).filter(item => pa.valid(item.scope)).map((item): Row => {
        const { scope: _scope, state, ...rest } = item;
        return { ...rest, state, currentStep: state };
      });
    const items = read();
    onRetained?.push(() => {
      for (const item of items) {
        // Keep routing identity and material authorization separate from changing progress.
        const identityVersion = ({ state, currentStep, ...identity }: Row) => digest(identity);
        const source = "candidate:" + item.id + ":" + item.assignmentId;
        remember(source, identityVersion(item), () => identityVersion(read().find(row =>
          row.id === item.id && row.assignmentId === item.assignmentId) ?? {}), item.grantId, item.taskId);
        rememberStatus(item.taskId, item.assignmentId, item.grantId, "linked");
      }
    });

    return items.map(({ grantId: _grant, ...item }) => item);
  };

  // A settled notification is scoped to exactly one result. The task's
  // confirmed action supplies acceptance requirements; arbitrary assignment
  // instruction text and neighboring conversation history are never sources.
  const acceptanceGoal = () => {
    const read = () => {
      const unavailable = (reason: string, confirmedRevision?: number) => ({
        sourceGrant: grantId,
        goal: { status: "needs_review", reason, mandateRevision: revision, goalRevision, confirmedRevision },
      });
      const linked = pa.get(`SELECT actionId,acceptance,acceptanceRevision,acceptanceActionId FROM pa_task_links WHERE scope=? AND mandateId=?
        AND taskId=? AND assignmentId=? AND grantId=?`, e.scope, e.mandateId, data.taskId, data.assignmentId, grantId);
      if (!linked) return unavailable("当前派发目标无法核对");
      if (linked.acceptance !== null && linked.acceptance !== undefined) {
        if (linked.acceptanceRevision !== goalRevision || typeof linked.acceptance !== "string" || !linked.acceptance.trim())
          return unavailable("手动关联的验收要求已变化，请重新核对");
        const goal = {
          status: "current_confirmed", sourceKind: "explicit_manual_link_goal", mandateRevision: revision, goalRevision,
          confirmedRevision: revision, confirmedInstruction: linked.acceptance,
        };
        if (jsonBytes(goal) > budget.goalBytes) return unavailable("已确认要求超出当前核对预算");
        return { sourceGrant: grantId, goal };
      }
      if (linked.acceptanceActionId && linked.acceptanceRevision !== goalRevision)
        return unavailable("手动关联的验收目标已修订，请重新核对");
      const origin = currentAcceptanceAction(pa, mandate!, data.taskId, data.assignmentId,
        linked.actionId ?? linked.acceptanceActionId ?? undefined);
      if (!origin) return unavailable("已确认目标的来源不可核对，或委托已修订");
      try {
        const payload = JSON.parse(origin.payload);
        const decision = pa.get("SELECT data FROM pa_events WHERE id=? AND scope=? AND type='proposal' AND status='done'",
          origin.inputDecision, e.scope);
        // A user-edited/reopened preview is itself confirmed, but its original
        // input might belong to an older revision. Use only the explicit
        // confirmed payload in that case.
        const sameProposal = decision && JSON.parse(decision.data).actionId === origin.id;
        const goal = {
          status: "current_confirmed",
          sourceKind: linked.actionId ? "confirmed_assignment" : "confirmed_mandate_goal_for_manual_link",
          mandateRevision: revision,
          goalRevision,
          confirmedRevision: origin.revision,
          sourceActionId: origin.id,
          sourceInputId: origin.inputId,
          sourceGrantVersion: origin.inputGrantVersion,
          userRequirements: sameProposal ? readInputBundle(origin.inputId).text : undefined,
          confirmedInstruction: payload.instruction,
        };
        // Preserve necessary constraints intact, or explicitly mark their
        // absence. Truncating an instruction could hide a negative constraint.
        if (jsonBytes(goal) > budget.goalBytes) return unavailable("已确认要求超出当前核对预算");
        return { sourceGrant: origin.inputGrant as string, goal };
      } catch {
        return unavailable("无法解析已确认目标");
      }
    };
    const record = read();
    remember("notice-goal:" + data.assignmentId, digest(record), () => digest(read()), record.sourceGrant, data.taskId);
    return record.goal;
  };

  const context = writeTransaction(pa.db, () => {
    guard();
    const targetList = targets();
    // Not re-checked: narrowing the scope mid-turn must not fail the turn.
    // Every read still goes through the live targets() and projectAllowed().
    remember("targets", digest(targetList), undefined);
    const tools = notice || mode === "question" ? [] : pa.tools();
    if (tools.length) remember("tools", digest(tools), () => digest(pa.tools()));
    const result: Row = { mode, targets: targetList, tools };
    if (memoryAccess) result.memory = paMemoryContext(memory!, memoryProjects());
    if (retestTarget) result.retestTarget = retestTarget;
    const retainedHistory: Array<() => void> = [];
    const retainedCandidates: Array<() => void> = [];
    // Stage optional provenance until the same input budget used by Pi keeps it.
    const finalizeContext = () => {
      if (!result.clarification && (retainedHistory.length || retainedCandidates.length)) {
        const wire = JSON.parse(buildPaInput(e.text, result, budget.initialInputBytes)).authorizedContext;
        if (wire.history !== undefined) retainedHistory.forEach(record => record());
        if (wire.candidates !== undefined) retainedCandidates.forEach(record => record());
      }
      return result;
    };
    if (mandate) {
      result.mandate = mandateFootprint();
      // Earlier inputs remain historical user intent, never current instructions.
      if (!notice) {
        const historyBoundary = confirmedGoal().historyBoundary;
        result.history = pa.all(`SELECT * FROM pa_events
          WHERE scope=? AND id<>? AND status='done' AND type IN ('input','answer','notice')
          AND rowid>? AND rowid<(SELECT rowid FROM pa_events WHERE id=?) ORDER BY rowid DESC LIMIT 6`,
          e.scope, e.id, historyBoundary, e.id).reverse().map(row => {
          if (row.type === "answer") {
            try { return exposeSummary(readSummary(row.id), 1000, retainedHistory); }
            // The cited result may be gone (task deleted, result reads stopped).
            // Keep what PA said; it just cannot serve as evidence any more.
            catch {
              return { id: row.id, type: row.type, createdAt: row.createdAt, text: compact(row.text, 1000), historical: true,
                rule: "历史答复。所引用的结果已不可再读取（原任务已删除或已停止读取结果），不能作为行动依据。" };
            }
          }
          if (row.type === "input") {
            try {
              const bundle = readInputBundle(row.id);
              retainedHistory.push(() => remember("historical-input:" + row.id, digest(bundle),
                () => digest(readInputBundle(row.id)), row.grantId));
              return { type: row.type, text: bundle.text, createdAt: row.createdAt, sources: bundle.sources };
            } catch {
              return { type: row.type, text: row.text, createdAt: row.createdAt,
                note: "当时引用的材料已不可再读取，以下只有用户原话" };
            }
          }
          return { type: row.type, text: compact(row.text, 1000), createdAt: row.createdAt };
        });
        const readDraft = () => pa.get(`SELECT a.*,g.id AS inputGrant FROM pa_actions a
          JOIN pa_events i ON i.id=a.inputId AND i.scope=a.scope AND i.status='done'
          JOIN pa_grants g ON g.id=i.grantId AND g.active=1 AND g.recipient=?
          WHERE a.scope=? AND a.mandateId=? AND a.status IN ('pending','obsolete','conflict','accepted')
          ORDER BY a.rowid DESC LIMIT 1`, pa.recipient, e.scope, mandate!.id);
        const prior = readDraft();
        if (prior) {
          const payload = JSON.parse(prior.payload);
          const snapshot = JSON.parse(prior.snapshot);
          if (prior.digest === actionDigest(prior.id, prior.mandateId, prior.revision, prior.scope, payload, snapshot, pa.recipient, JSON.parse(prior.evidence ?? "[]"))) {
            remember("preview:" + prior.id, digest(prior), () => digest(readDraft() ?? null), prior.inputGrant);
            const dependencies: PaActionEvidence = JSON.parse(prior.evidence ?? "[]");
            let readable = true;
            try {
              assertActionEvidence(pa, e.scope, dependencies);
              // A previous pending draft exposes its exact versioned inputs
              // whenever its instruction is supplied to this claim.
              if (prior.status !== "accepted") {
                recordFrozenEvidence(dependencies);
              }
            } catch { readable = false; }
            result.previousDraft = {
              actionId: prior.id, revision: prior.revision, status: prior.status,
              target: { kind: snapshot.targetKind, projectId: snapshot.targetId },
              tool: snapshot.toolId, mode: snapshot.mode, modeSource: snapshot.modeSource,
              modelId: snapshot.modelId, reasoningEffort: snapshot.reasoningEffort, protocol: snapshot.protocol,
              strictReadOnly: snapshot.strictReadOnly, readOnly: snapshot.readOnly,
              additionalDirectoryCount: snapshot.workspace.additional.length, resultGrant: payload.resultGrant,
              previousInstruction: readable ? compact(payload.instruction, 2000) : undefined,
              previousInstructionTruncated: readable && payload.instruction.length > 2000,
              evidenceUnavailable: readable ? undefined : "历史执行依据已变化，请重新核对并生成新草稿。",
              rule: "历史预览，仅用于回答参数及理解未被替代的要求，不恢复已废弃指令或旧授权",
            };
          }
        }
      }
    }
    // Read at claim time. Unbound inputs are claimed one at a time (see
    // claim()), so a message sent while PA was still answering the previous
    // one is claimed after that answer and sees it.
    const chatHistory: Row[] = mandate || notice || data.retestTarget ? [] : pa.all(
      `SELECT * FROM pa_events WHERE mandateId IS NULL AND type IN ('input','answer') AND status='done'
        AND id<>? ORDER BY rowid DESC LIMIT ${CHAT_HISTORY_MESSAGES}`, e.id,
    );
    if (chatHistory.length) {
      // Earlier unbound exchanges of the single conversation, as context only.
      // They are not recorded as sources, so revoking one never cascades into
      // later messages; it just leaves the context of the next turn. Entries
      // are passed verbatim. When they exceed the budget, the oldest whole
      // entries are dropped and the model is told so; nothing is rewritten.
      const usable = (row: Row) => {
        if (!pa.valid(row.scope)) return false;
        const grant = pa.get("SELECT active,recipient FROM pa_grants WHERE id=?", row.grantId);
        return grant?.active === 1 && grant.recipient === pa.recipient;
      };
      const rows = chatHistory.filter(usable);
      const kept: Row[] = [];
      let bytes = 0;
      for (const row of rows) {
        const size = jsonBytes({ type: row.type, text: row.text, createdAt: row.createdAt });
        if (bytes + size > budget.chatHistoryBytes) break;
        bytes += size;
        kept.unshift(row);
      }
      // Context only: not watched, so clearing or revoking an earlier message
      // never fails the turn that is already using it.
      if (kept.length) result.conversation = kept.map(row => ({ type: row.type, text: row.text, createdAt: row.createdAt }));
      if (kept.length < rows.length) result.earlierConversationOmitted = rows.length - kept.length;
    }
    if (notice) {
      const value = readDelivery(getLink(data.taskId, data.assignmentId));
      const { content, ...header } = value;
      const pages = value.sections.map(section => resultPage(value, budget.pageChars, section));
      result.evidence = [header, ...pages].map(item => JSON.parse(boundPaToolResult(item, budget.toolResultBytes).text));
      result.acceptanceGoal = acceptanceGoal();
      result.hasReadableEvidence = value.sessionReleased && value.background !== "unknown" &&
        value.background !== "pending" && Object.values(content).some(text => typeof text === "string" && text.trim());
      if (!value.sessionReleased || value.background === "unknown" || value.background === "pending") {
        result.evidenceUnavailableReason = "后台执行状态尚未核实";
      }
      result.followUp = "仅依据本次派发的授权证据及当前已确认目标逐项核对，区分已交付、后台结算、已验证要求和缺少证据。" +
        "若目标要求与报告内容不匹配、正文受限或证据不完整，明确列出未验证条件及需用户核对的事项，不宣称验收成功。" +
        "手动关联仅提供原委托已确认目标，不能假定本次手工指令等同该目标。";
      if (config.followUp) {
        result.followUp += "用约百字说明结论、缺项和建议。确有具体缺项需用户核对时，首行单独写[需核对]，从第二行开始说明原因和下一步。其他情况直接给出总结。";
      }
      // buildPaInput can normally shed optional evidence to fit its initial
      // request budget. For acceptance evidence is mandatory: never silently
      // drop it and then ask the model to judge the confirmed goal.
      if (jsonBytes({ userInput: e.text, authorizedContext: result }) > budget.initialInputBytes) {
        result.hasReadableEvidence = false;
        result.evidenceUnavailableReason = "验收目标和证据超出当前上下文预算";
      }
    } else {
      const explicit = inputMaterials.filter(item => item.data.reference);
      const references = [...new Map(explicit.map(item => [
        item.data.reference.assignmentId, { grantId: item.grantId, ...item.data.reference },
      ])).values()];
      if (references.length > 1) {
        result.clarification = { reason: "补充输入指向不同派发，请明确选择本次目标。",
          references: references.map(({ taskId, assignmentId }) => ({ taskId, assignmentId })) };
      }
      const referenceInputs = inputMaterials.filter(item => typeof item.data.referenceInputId === "string");
      const cited = referenceInputs.map(item => {
        const id = item.data.referenceInputId;
        const parent = pa.get("SELECT * FROM pa_events WHERE id=? AND status='done'", id);
        check(parent && pa.valid(parent.scope), "PA 引用输入已失效");
        const version = (row: Row) => digest([row.id, row.scope, row.type, row.text, row.data, row.decision]);
        check(pa.get("SELECT 1 FROM pa_sources WHERE scope=? AND grantId=? AND requestId=? AND source=? AND version=?",
          e.scope, parent.grantId, item.id, parent.id, version(parent)),
          "PA 引用输入未获授权或版本已变化");
        remember("input-reference:" + parent.id, version(parent), () => {
          const current = pa.get("SELECT * FROM pa_events WHERE id=? AND status='done'", parent.id);
          check(current, "PA 引用输入已失效");
          return version(current);
        }, parent.grantId);
        if (parent.type === "answer") return exposeSummary(readSummary(parent.id), 800);
        check(parent.type === "input", "PA 引用事件不可用");
        // An explicitly selected user input may contain an applicable
        // constraint anywhere in its body. Preserve it in full; the input
        // budget rejects the whole request if necessary material cannot fit.
        return { id: parent.id, type: parent.type, text: parent.text };
      });
      if (cited.length) result.referencedInputs = [...new Map(cited.map(item => [item.id, item])).values()];
      if (supplements.length) result.supplementScopes = inputMaterials.map(item => ({
        inputId: item.id, projectIds: item.data.projectIds, allowTasks: item.data.allowTasks,
        reference: item.data.reference, referenceInputId: item.data.referenceInputId,
      }));
      if (references.length !== 1) {
        if (mode === "auto") result.candidates = candidateFootprints(undefined, retainedCandidates);
        return finalizeContext();
      }
      // An explicit reference authorizes exactly this assignment.
      const reference = references[0];
      const current = pa.get(`SELECT t.id AS taskId,t.project_id AS projectId,a.id AS assignmentId,a.state
        FROM tasks t JOIN assignments a ON t.id=a.task_id WHERE t.lifecycle<>'deleted' AND t.id=? AND a.id=?`,
        reference.taskId, reference.assignmentId);
      check(current && current.projectId === reference.projectId, "PA 派发引用已失效");
      rememberStatus(current.taskId, current.assignmentId, reference.grantId, "assignment");
      result.reference = current;
      result.candidates = candidateFootprints(current, retainedCandidates);
    }
    return finalizeContext();
  });

  if (context.clarification) {
    writeTransaction(pa.db, () => {
      guard();
      complete("answer", context.clarification.reason, {
        clarification: "reference", candidates: context.clarification.references,
      });
    });
    return;
  }
  if (notice && (context.acceptanceGoal.status !== "current_confirmed" || !context.hasReadableEvidence)) {
    // Without a verified goal or readable body, publishing a model judgment
    // could turn task completion into an unsupported acceptance conclusion.
    writeTransaction(pa.db, () => {
      guard();
      const reason = context.acceptanceGoal.status === "current_confirmed"
        ? context.evidenceUnavailableReason ?? "缺少可核对的授权正文" : context.acceptanceGoal.reason;
      complete("answer", `答复已交付，${reason}，验收待用户核对。请查看原任务及当前要求。`,
        { taskId: data.taskId, assignmentId: data.assignmentId, acceptance: "needs_review" });
    });
    return;
  }
  const result = await runPaTurn({
    config, apiKey, signal, text: e.text, context, memory: memoryAccess,
    requestLimit: Math.max(0, config.maxSteps - Number(e.requests ?? 0)),
    toolLimit: Math.max(0, 8 - Number(e.calls ?? 0)), deadlineAt: e.deadline,
    beforeRequest: () => writeTransaction(pa.db, () => {
      const current = guard();
      check(current.requests < config.maxSteps, "PA 模型请求预算已耗尽");
      pa.run("UPDATE pa_events SET requests=requests+1 WHERE id=? AND lease=?", e.id, e.lease);
    }),
    beforeBatch: calls => {
      const current = guard();
      check(current.calls + calls.length <= 8, "PA 工具请求预算已耗尽");
    },
    beforeTool: (name, args, phase) => writeTransaction(pa.db, () => {
      const current = guard();
      validate(name, args);
      if (phase === "execute") {
        check(current.calls < 8, "PA 工具请求预算已耗尽");
        pa.run("UPDATE pa_events SET calls=calls+1 WHERE id=? AND lease=?", e.id, e.lease);
      }
    }),
    query, propose,
    afterQuery: (name, serialized) => {
      if (name !== "getTask" && name !== "listTasks" && name !== "listPending") return;
      writeTransaction(pa.db, () => {
        guard();
        const value = JSON.parse(serialized);
        if (name === "getTask") recordTaskStatuses(value);
        else {
          check(Array.isArray(value.items), "PA 任务列表结果不完整");
          for (const item of value.items) recordTaskStatuses(item);
        }
      });
    },
  }).catch(error => {
    if (evidenceChanged) throw evidenceChanged;
    throw error;
  });
  if (evidenceChanged) throw evidenceChanged;
  writeTransaction(pa.db, () => {
    if (proposalDecision) {
      // Proposal and consumption already committed atomically. Usage is optional
      // evidence and cannot reopen that input or publish another decision.
      pa.run("UPDATE pa_events SET usage=? WHERE id=? AND decision=? AND status='done'",
        JSON.stringify(result.usage), e.id, proposalDecision);
      return;
    }
    guard();
    complete("answer", result.text, notice ? {
      taskId: data.taskId, assignmentId: data.assignmentId,
      acceptance: "evidence_summary", sourceGoal: context.acceptanceGoal.sourceActionId,
    } : {}, result.usage);
  });
}
