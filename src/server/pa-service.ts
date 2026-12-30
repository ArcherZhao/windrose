import { syncAttention, dismissAttention, inspectionUnknown, resetInspection, attentionTarget } from "./pa-attention.ts";
import { actionDigest, actionHasStatusContext, eventSourceRefs, eventEvidenceChanged } from "./pa-evidence.ts";
import { randomUUID } from "node:crypto";
import { paTurnBudgetMs, type PaConfig } from "../pa/config.ts";
import { PaDispatch, type PaHost } from "./pa-dispatch.ts";
import { check, digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { assignmentStatus, scanSettled } from "./pa-results.ts";
import { RequestError } from "./request-error.ts";
import { text } from "./request-input.ts";

type Row = Record<string, any>;

const pageSize = 40;
type EventSnapshot = {
  first: number;
  database: string;
  metadata: string;
  hashes: Map<string, string>;
  superseded?: boolean;
};

/** Four user-facing phases. Raw states stay available for detail views. */
export function linkPhase(link: Row) {
  if (link.active === 0 || link.active === false || link.stopped === true) return "stopped";
  if (["queued", "starting", "running"].includes(link.state)) return "running";
  if (["needs_check", "failed", "interrupted"].includes(link.state)) return "attention";
  if (link.background === "pending") return "running";
  if (link.background === "unknown" || link.background === "timeout") return "attention";
  if (link.background === "stopped") return "stopped";
  if (link.delivery === "missing") return "attention";
  return "done";
}

function mandatePhase(m: Row, facts: { pendingAction: boolean; attention: boolean; busy: boolean; revoked: boolean }) {
  if (m.status !== "active" || facts.revoked) return "stopped";
  const phases = (m.links as Row[]).map((link) => link.phase);
  if (facts.pendingAction || facts.attention || phases.includes("attention")) return "attention";
  if (facts.busy || phases.includes("running")) return "running";
  // Only dispatches whose task was deleted: nothing finished, nothing to follow.
  const links = m.links as Row[];
  if (links.length && links.every((link) => link.taskDeleted)) return "stopped";
  // Nothing outstanding: every dispatch ended, or PA only answered.
  return "done";
}

export class PersonalAgent extends PaDispatch {
  config: PaConfig;
  active = new Map<string, { abort: AbortController; work: Promise<void>; background: boolean }>();
  timer?: NodeJS.Timeout;
  closed = false;
  constructor(host: PaHost, config: PaConfig) {
    // Both providers send the same Chat Completions request, so the provider label
    // does not change who receives material. Keep the original literal so existing
    // recipients (and their grants) survive switching between the two spellings.
    super(host, digest([host.store.memoryIdentity().workstationUuid, "openai-compatible", config.baseUrl, config.model]));
    this.config = config;
  }
  info() {
    const { enabled, baseUrl, model, apiKeyEnv } = this.config;
    const ready = !!(enabled && baseUrl && model && process.env[apiKeyEnv]?.trim());
    return { enabled, baseUrl, model, ready, configured: ready, recipient: this.recipient, ...(enabled && this.config.followUp ? { followUp: true } : {}) };
  }
  start() {
    if (!this.config.enabled) return;
    writeTransaction(this.db, () => {
      // The workstation lock guarantees earlier claims have lost their owner.
      this.run("UPDATE pa_events SET status='pending',lease=NULL WHERE status='running'");
      this.adoptRecipient();
    });
    this.timer = setInterval(() => this.wake(), 1500).unref();
    this.wake();
  }
  /** A model change keeps the conversation, scope and drafts: grants and
   * action digests move to the new recipient (plan §5.0). */
  adoptRecipient() {
    this.run("UPDATE pa_standing SET recipient=? WHERE recipient<>?", this.recipient, this.recipient);
    if (!this.get("SELECT 1 FROM pa_grants WHERE active=1 AND recipient<>?", this.recipient)) return false;
    this.run("UPDATE pa_grants SET recipient=? WHERE active=1 AND recipient<>?", this.recipient, this.recipient);
    // Action digests bind the recipient. Re-sign them so confirmed dispatches
    // still start, confirmed goals stay verifiable and drafts stay confirmable.
    for (const row of this.all("SELECT * FROM pa_actions WHERE status<>'revoked'")) {
      this.run("UPDATE pa_actions SET digest=? WHERE id=?", actionDigest(row.id, row.mandateId, row.revision, row.scope,
        JSON.parse(row.payload), JSON.parse(row.snapshot), this.recipient, JSON.parse(row.evidence ?? "[]")), row.id);
    }
    return true;
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    resetInspection(this);
    for (const turn of this.active.values()) turn.abort.abort();
    await Promise.allSettled([...this.active.values()].map((x) => x.work));
  }
  /** Standing material scope for the current recipient. A missing row or a
   * row stored for another recipient falls back to the built-in assistant. */
  standing() {
    const targets = this.targets();
    const row = this.get("SELECT * FROM pa_standing WHERE id=1");
    if (row && row.recipient === this.recipient) {
      const stored: unknown = JSON.parse(row.projectIds);
      const ids = Array.isArray(stored) ? stored.filter((id) => targets.some((t) => t.projectId === id)) : [];
      return { projectIds: ids as string[], allowTasks: row.allowTasks === 1, configured: true };
    }
    return {
      projectIds: targets.filter((t) => t.kind === "assistant").map((t) => t.projectId),
      allowTasks: false, configured: false, ...(row ? { recipientChanged: true } : {}),
    };
  }
  /** Mandates and accepted dispatches that revoking this grant would reach. */
  affectedBy(grantId: string) {
    return this.all(
        `WITH RECURSIVE affected(scope) AS (
          SELECT scope FROM pa_grants WHERE id=? AND active=1
          UNION SELECT s.scope FROM affected a JOIN pa_grants g ON g.scope=a.scope
            JOIN pa_sources s ON s.grantId=g.id
        ) SELECT m.id AS mandateId,p.taskId,p.assignmentId,
          (SELECT state FROM assignments WHERE id=p.assignmentId) AS state
          FROM affected a JOIN pa_mandates m ON m.scope=a.scope
          LEFT JOIN pa_actions p ON p.scope=a.scope AND p.status='accepted'`,
      grantId,
    );
  }
  /** Narrowing only limits later reads; it never revokes (plan §5.0). */
  setStanding(raw: Row) {
    const ids = raw.projectIds;
    check(
      Array.isArray(ids) && ids.length <= 50 &&
        ids.every((id) => typeof id === "string" && this.targets().some((t) => t.projectId === id)),
      "目标不存在", 400,
    );
    check(typeof raw.allowTasks === "boolean", "请选择是否允许读取任务状态", 400);
    this.run(
      `INSERT INTO pa_standing(id,projectIds,allowTasks,recipient,updatedAt) VALUES(1,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET projectIds=excluded.projectIds,allowTasks=excluded.allowTasks,
        recipient=excluded.recipient,updatedAt=excluded.updatedAt`,
      JSON.stringify([...new Set(ids)]), raw.allowTasks ? 1 : 0, this.recipient, new Date().toISOString(),
    );
    return { standing: this.standing() };
  }
  private readonly snapshots = new Map<string, EventSnapshot>();

  private metadata(windowed = false) {
    const info = this.info();
    const deletedPaChecks = this.host.store.deletedPaChecks();
    if (!info.enabled) {
      const disabled: { enabled: false; ready: false; mandates: Row[]; deletedPaChecks: typeof deletedPaChecks; attention?: undefined } =
        { enabled: false, ready: false, mandates: [], deletedPaChecks };
      return disabled;
    }
    const attention = info.followUp
      ? this.db.isTransaction ? syncAttention(this, info.ready) : writeTransaction(this.db, () => syncAttention(this, info.ready))
      : undefined;
    const unknown = info.followUp ? inspectionUnknown(this) : undefined;
    const mandates = this.all("SELECT * FROM pa_mandates ORDER BY rowid").map((m) => ({
      id: m.id,
      title: m.title,
      revision: m.revision,
      status: m.status,
      ...(windowed ? { inputGrant: this.get(`SELECT e.grantId,g.version AS grantVersion FROM pa_events e
        JOIN pa_grants g ON g.id=e.grantId WHERE e.scope=? AND e.mandateId=? AND e.type='input'
        AND e.status<>'revoked' AND g.active=1 AND g.recipient=? ORDER BY e.rowid LIMIT 1`, m.scope, m.id, this.recipient) } : {}),
      links: this.all(
        `SELECT l.taskId,l.assignmentId,l.resultGrant,l.grantId,g.version AS grantVersion,
          g.active,a.state,a.tool_id AS toolId,coalesce(nullif(t.title,''),substr(t.objective,1,60)) AS taskTitle,r.id AS resultId,
          t.lifecycle='deleted' AS taskDeleted FROM pa_task_links l JOIN pa_grants g ON g.id=l.grantId
          JOIN assignments a ON a.id=l.assignmentId LEFT JOIN results r ON r.assignment_id=a.id
          JOIN tasks t ON t.id=l.taskId WHERE l.mandateId=?`,
        m.id,
      ).map(({ taskTitle, taskDeleted, ...link }) => {
        if (taskDeleted) return { ...link, taskDeleted: true, phase: "stopped" };
        // A task created from revoked material carries that material in its
        // title. Only an active link may show it.
        const facts = { ...link, ...(link.active ? { taskTitle } : {}), ...assignmentStatus(this, link.assignmentId) };
        return {
          ...facts, phase: linkPhase(facts),
          ...(link.active && m.status === "active" && unknown?.has(link.assignmentId) ? { progressUnknown: true } : {}),
        };
      }),
    }));
    const cursor = Number(this.get("SELECT coalesce(max(seq),0) AS cursor FROM pa_events")!.cursor);
    const actions = this.all("SELECT id,mandateId,revision,inputId,payload,snapshot,digest,status,taskId,assignmentId,evidence FROM pa_actions WHERE status<>'revoked' ORDER BY rowid").map(({ evidence, ...a }): Row => {
      const snapshot = JSON.parse(a.snapshot);
      const conflicts = a.status === "conflict" ? this.conflicts(snapshot) : undefined;
      return {
        ...a,
        ...(a.status === "pending" && actionHasStatusContext(JSON.parse(evidence ?? "[]")) ? { statusContext: true } : {}),
        payload: JSON.parse(a.payload),
        snapshot,
        ...(conflicts ? { available: !conflicts.length, conflicts } : {}),
      };
    });
    const busy = new Set(this.all(
      "SELECT DISTINCT mandateId FROM pa_events WHERE mandateId IS NOT NULL AND status IN ('pending','running')",
    ).map((row) => row.mandateId));
    for (const m of mandates as Row[]) {
      m.phase = mandatePhase(m, {
        pendingAction: actions.some((a) => a.mandateId === m.id && a.revision === m.revision &&
          ["pending", "conflict"].includes(a.status)),
        // Revocation rotates the mandate scope, leaving it without an active grant.
        revoked: !this.get("SELECT 1 FROM pa_grants WHERE scope=(SELECT scope FROM pa_mandates WHERE id=?) AND active=1", m.id),
        attention: (attention ?? []).some((item: Row) => item.mandateId === m.id),
        busy: busy.has(m.id),
      });
    }
    return { ...info, enabled: true as const, ...(attention ? { attention } : {}), deletedPaChecks, cursor, standing: this.standing(),
      targets: this.targets(), tools: this.tools(), mandates, actions };
  }
  private projectEvent(row: Row) {
    const { scope, data, goalRevision, ...event } = row;
    const detail = JSON.parse(data ?? "{}");
    const previousGoal = this.config.followUp && event.type === "answer" && event.status === "done" &&
      detail.goalRevision != null && detail.goalRevision !== goalRevision;
    const sourceRefs = eventSourceRefs(this, row);
    const statusQuery = event.status !== "revoked" && (detail.statusQuery === true ||
      sourceRefs.some((ref) => ref.kind === "status"));
    // Routing hints let the page offer one-click choices. They carry IDs only.
    const routing = event.status === "done" && event.type === "answer" ? {
      ...(typeof detail.clarification === "string" ? { clarification: detail.clarification, candidates: detail.candidates } : {}),
      ...(detail.binding ? { binding: detail.binding } : {}),
    } : {};
    return {
      ...event, sourceRefs, evidenceChanged: eventEvidenceChanged(this, row),
      ...(previousGoal ? { previousGoal: true } : {}),
      ...(statusQuery ? { statusQuery } : {}),
      ...routing,
    };
  }

  view(after = 0) {
    const meta = this.metadata();
    if (!meta.enabled) return meta;
    check(after <= meta.cursor, "事件游标已失效，请重新获取完整快照");
    const events = this.all(
      `SELECT e.id,e.seq,e.mandateId,e.type,e.text,e.status,e.createdAt,e.grantId,g.version AS grantVersion,e.decision,
        e.scope,e.data,m.goalRevision
      FROM pa_events e LEFT JOIN pa_grants g ON g.id=e.grantId
      LEFT JOIN pa_mandates m ON m.id=e.mandateId
      WHERE e.seq>? ORDER BY e.rowid`,
      after,
    ).map(row => this.projectEvent(row));
    return { ...meta, events };
  }

  /** A snapshot holds only hashes and a history boundary, never message bodies.
   * A lost token (e.g. restart) starts a new window. The client replaces its
   * cache on reset, including any messages subsequently cleared or revoked. */
  eventWindow(snapshot?: string, older = false, proposals?: () => unknown) {
    const read = () => this.readWindow(snapshot, older, proposals);
    if (this.db.isTransaction) return read();
    if (this.config.followUp) return writeTransaction(this.db, read);
    this.db.exec("BEGIN");
    try {
      return read();
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private readWindow(snapshot?: string, older = false, proposals?: () => unknown) {
    const meta = this.metadata(true);
    const attention = meta.attention?.map(item => item.waitedMs === undefined ? item :
      { ...item, waitedMs: Math.round(item.waitedMs / 60_000) * 60_000 });
    const state = { ...meta, ...(attention ? { attention } : {}),
      ...(proposals ? { organizeProposals: meta.enabled ? proposals() : [] } : {}) };
    const previous = snapshot ? this.snapshots.get(snapshot) : undefined;
    const metadata = digest(state);
    const database = digest(this.get("SELECT total_changes() AS changes, data_version FROM pragma_data_version"));
    if (snapshot && previous) {
      // Keep active tabs in the bounded cache even if they have no new events.
      this.snapshots.delete(snapshot);
      this.snapshots.set(snapshot, previous);
      previous.superseded = false;
    }
    if (previous && !older && previous.metadata === metadata && (!meta.enabled || previous.database === database)) {
      return { unchanged: true, snapshot };
    }
    if (!meta.enabled) {
      const next = this.rememberSnapshot({ first: 0, database, metadata, hashes: new Map() }, previous);
      return { ...state, reset: true, snapshot: next };
    }

    // A sequence follows updates, so it cannot serve as a chronological cursor.
    let first = previous?.first ?? 0;
    if (!previous || (older && first)) {
      const rows = this.all(`SELECT rowid AS position FROM pa_events
        ${previous ? "WHERE rowid<?" : ""} ORDER BY rowid DESC LIMIT ?`,
        ...(previous ? [first] : []), pageSize + 1);
      first = rows.length > pageSize ? rows[pageSize - 1].position : 0;
    }
    const hasOlder = first > 0 && !!this.get("SELECT 1 FROM pa_events WHERE rowid<? LIMIT 1", first);
    if (!hasOlder) first = 0;

    // The attention rail and clarification choices need their original events,
    // even when those events precede the visible page.
    const references = (meta.attention ?? []).flatMap(item => [item.eventId, item.retryOf].filter(Boolean));
    const rows = this.all(`WITH visible AS (
        SELECT rowid AS position FROM pa_events WHERE rowid>=?
        UNION SELECT rowid FROM pa_events WHERE id IN (SELECT value FROM json_each(?))
        UNION SELECT rowid FROM pa_events WHERE status IN ('pending','running')
        UNION SELECT rowid FROM pa_events WHERE type='input' AND decision IN
          (SELECT id FROM pa_events WHERE rowid>=? AND type='answer')
      )
      SELECT e.rowid AS position,e.id,e.seq,e.mandateId,e.type,e.status,e.createdAt,e.grantId,
        g.version AS grantVersion,e.decision,e.scope,e.data,m.goalRevision
      FROM visible v JOIN pa_events e ON e.rowid=v.position
      LEFT JOIN pa_grants g ON g.id=e.grantId LEFT JOIN pa_mandates m ON m.id=e.mandateId
      ORDER BY e.rowid`, first, JSON.stringify(references), first);
    const hashes = new Map<string, string>();
    const events: Row[] = [];
    for (const row of rows) {
      const event = this.projectEvent(row);
      const contextOnly = row.position < first && !["pending", "running"].includes(row.status);
      const projection = { ...event, ...(contextOnly ? { contextOnly } : {}) };
      // The text update trigger advances seq. Reproject live source links and
      // goal revisions independently because those may change without a new seq.
      const hash = digest(projection);
      hashes.set(row.id, hash);
      if (previous?.hashes.get(row.id) !== hash) events.push(projection);
    }
    const removed = previous ? [...previous.hashes.keys()].filter(id => !hashes.has(id)) : [];
    if (previous && previous.metadata === metadata && previous.first === first && !events.length && !removed.length) {
      previous.database = database;
      return { unchanged: true, snapshot };
    }
    if (events.length) {
      const texts = new Map(this.all(`SELECT id,text FROM pa_events WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(events.map(event => event.id))).map(row => [row.id, row.text]));
      for (const event of events) event.text = texts.get(event.id);
    }
    const next = this.rememberSnapshot({ first, database, metadata, hashes }, previous);
    return { ...state, reset: !previous, snapshot: next, hasOlder, events, removed };
  }

  private rememberSnapshot(state: EventSnapshot, previous?: EventSnapshot) {
    const next = randomUUID();
    if (previous) previous.superseded = true;
    this.snapshots.set(next, state);
    if (this.snapshots.size > 16) {
      const superseded = [...this.snapshots].find(([, entry]) => entry.superseded);
      this.snapshots.delete(superseded?.[0] ?? this.snapshots.keys().next().value!);
    }
    return next;
  }

  private reference(raw: Row) {
    const ref = this.get(
      `SELECT t.id AS taskId,t.project_id AS projectId,a.id AS assignmentId
       FROM tasks t JOIN assignments a ON t.id=a.task_id WHERE t.lifecycle<>'deleted' AND t.id=? AND a.id=?`,
      text(raw.taskId, "taskId", 128),
      text(raw.assignmentId, "assignmentId", 128),
    );
    // An explicit reference authorizes this one assignment, independent of
    // the standing project scope.
    check(ref, "派发引用不可用", 400);
    return ref;
  }
  private status(raw: Row) {
    let rows;
    if (raw.mandateId) {
      check(Number.isSafeInteger(raw.revision) && !raw.taskId && !raw.assignmentId, "请选择单一查询目标", 400);
      const m = this.mandate(text(raw.mandateId, "mandateId", 128), raw.revision);
      rows = this.all(
        `SELECT l.taskId,l.assignmentId FROM pa_task_links l
        JOIN pa_grants g ON g.id=l.grantId AND g.active=1 AND g.recipient=?
        JOIN tasks t ON t.id=l.taskId AND t.lifecycle<>'deleted'
        WHERE l.mandateId=? AND l.scope=?`,
        this.recipient,
        m.id,
        m.scope,
      );
    } else {
      rows = [this.reference(raw)];
    }
    return {
      statusItems: rows.map(({ taskId, assignmentId }) => ({
        taskId,
        assignmentId,
        ...assignmentStatus(this, assignmentId),
      })),
    };
  }
  input(raw: Row) {
    let retestTarget: { taskId: string; assignmentId: string } | undefined;
    if (raw.retestAttentionId !== undefined) {
      check(this.config.followUp, "主动跟进未启用", 403);
      check(
        raw.mode === "bound" && !raw.retryOf && !raw.replaceEarlier && !raw.taskId && !raw.assignmentId &&
        !raw.allowTasks && (raw.projectIds === undefined || (Array.isArray(raw.projectIds) && !raw.projectIds.length)) &&
        typeof raw.referenceInputId === "string",
        "准备补测只能引用本次总结", 400,
      );
      const current = syncAttention(this, this.info().ready).find(item => item.id === raw.retestAttentionId);
      check(current?.canRetest && current.mandateId === raw.mandateId && current.eventId === raw.referenceInputId,
        "跟进结果已变化，请刷新后重新核对");
      retestTarget = { taskId: current.taskId, assignmentId: current.assignmentId };
    }
    if (raw.retryOf) {
      const e = this.get("SELECT * FROM pa_events WHERE id=? AND status='failed'", text(raw.retryOf, "retryOf", 128));
      check(e && this.valid(e.scope), "输入无法重试");
      if (e.type === "notice" && (this.config.followUp || raw.retrySeq !== undefined))
        check(raw.retrySeq === e.seq, "总结失败记录已更新，请刷新后核对");
      if (e.mandateId) {
        const m = this.mandate(e.mandateId);
        check(m.status === "active" && m.scope === e.scope);
        check(
          e.type !== "input" ||
            !this.get(
              `SELECT 1 FROM pa_events WHERE mandateId=? AND type='input'
          AND rowid>(SELECT rowid FROM pa_events WHERE id=?)`,
              m.id,
              e.id,
            ),
          "已有新要求，请直接回复委托",
        );
      }
      this.run(`UPDATE pa_events SET status='pending',deadline=NULL,requests=0,calls=0,
        data=CASE WHEN type='notice' THEN json_remove(data,'$.failureEventId') ELSE data END WHERE id=?`, e.id);
      return { inputId: e.id };
    }
    const mode = raw.mode ?? "auto";
    check(
      ["bound", "question", "auto", "new"].includes(mode) && (mode === "bound") === !!raw.mandateId,
      "无效的归属选择",
      400,
    );
    check(!raw.replaceEarlier || mode === "bound", "仅可替代同一委托的未处理输入", 400);
    const content = text(raw.text, "text", 16000);
    // Material scope comes from the standing setting; the snapshot is kept
    // for audit and is intersected with the current setting at claim time.
    const { projectIds: ids, allowTasks } = this.standing();
    let m;
    if (mode === "bound") {
      const id = text(raw.mandateId, "mandateId", 128);
      check(Number.isSafeInteger(raw.revision) && this.mandate(id, raw.revision).status === "active", "委托状态已变化");
      m = this.revise(id, raw.revision, "active", true);
    }
    const scope = m?.scope ?? randomUUID();
    const grant = this.grant(scope, "input");
    const reference = raw.taskId || raw.assignmentId ? this.reference(raw) : undefined;
    const referenceInputId = raw.referenceInputId ? text(raw.referenceInputId, "referenceInputId", 128) : undefined;
    const inputId = this.event(
      scope,
      m?.id ?? null,
      "input",
      content,
      { mode, projectIds: ids, allowTasks, reference, referenceInputId, retestTarget, replaceEarlier: raw.replaceEarlier,
 },
      grant,
      "pending",
    );
    this.source(scope, grant, inputId, inputId, digest(content), reference?.taskId);
    if (m) {
      if (raw.replaceEarlier)
        check(
          this.get(
            "SELECT 1 FROM pa_events WHERE id=? AND scope=? AND type='input' AND status='pending' AND id<>?",
            text(raw.replaceEarlier, "replaceEarlier", 128),
            scope,
            inputId,
          ),
          "待处理输入已变化，请核对后重新提交",
        );
      // The interrupted turn and its supplements share one allowance. Only
      // the current pending tip carries the cumulative counters.
      const interrupted = this.get(
        `SELECT sum(requests) AS requests, sum(calls) AS calls, min(deadline) AS deadline,
          min(pausedBudgetMs) AS pausedBudgetMs FROM pa_events
          WHERE scope=? AND type='input' AND status='pending' AND id<>? HAVING count(*)>0`,
        scope,
        inputId,
      );
      if (interrupted)
        this.run(
          "UPDATE pa_events SET requests=?,calls=?,deadline=?,pausedBudgetMs=? WHERE id=?",
          interrupted.requests,
          interrupted.calls,
          interrupted.deadline,
          interrupted.pausedBudgetMs,
          inputId,
        );
      // Never let an interrupted instruction publish an actionable card at the
      // new revision before the newer message has actually been considered.
      this.run(
        `UPDATE pa_events SET status=?,decision=?
        WHERE scope=? AND id<>? AND type='input' AND (status='pending' OR (status='superseded' AND decision IN (SELECT id FROM pa_events WHERE scope=? AND status='pending')))`,
        raw.replaceEarlier ? "replaced" : "superseded",
        inputId,
        scope,
        inputId,
        scope,
      );
    }
    if (referenceInputId) {
      const parent = this.get(
        "SELECT * FROM pa_events WHERE id=? AND type IN ('input','answer') AND status='done'",
        referenceInputId,
      );
      check(parent?.grantId && this.valid(parent.scope), "原输入已失效");
      // Pin the selected event before inheriting any older hash of that input.
      this.source(
        scope,
        parent.grantId,
        inputId,
        referenceInputId,
        digest([parent.id, parent.scope, parent.type, parent.text, parent.data, parent.decision]),
      );
      this.inherit(scope, parent.scope, inputId);
    }
    if (mode === "auto" && reference) {
      const candidates = this.all(
        `SELECT m.id AS mandateId,m.revision,m.status,l.grantId FROM pa_task_links l
        JOIN pa_mandates m ON m.id=l.mandateId AND m.scope=l.scope
        JOIN pa_grants g ON g.id=l.grantId AND g.active=1 AND g.recipient=?
        WHERE l.taskId=? AND l.assignmentId=?`,
        this.recipient,
        reference.taskId,
        reference.assignmentId,
      );
      // A revoked link proves prior ownership but grants no material.
      const known = candidates.length || this.get(
        "SELECT 1 FROM pa_task_links WHERE taskId=? AND assignmentId=?",
        reference.taskId, reference.assignmentId,
      );
      if (known) {
        for (const c of candidates)
          this.source(scope, c.grantId, inputId, reference.assignmentId, digest(c), reference.taskId);
        const binding =
          candidates.length === 1 && candidates[0].status === "active"
            ? { mandateId: candidates[0].mandateId, revision: candidates[0].revision }
            : undefined;
        const decision = this.event(
          scope,
          null,
          "answer",
          binding
            ? `已定位委托 ${binding.mandateId}。请在委托卡查看进度，修改前请核对目标。`
            : candidates.length > 1 ? "派发关联多个委托，请明确选择。"
            : candidates[0]?.status === "paused" ? "原委托已暂停，请先核对或恢复原委托。"
            : "原委托已取消或关联授权已失效。需要另建事项时请明确选择新建委托。",
          { binding, references: [], originalSources: [] },
          grant,
        );
        this.run("UPDATE pa_events SET status='done',decision=? WHERE id=?", decision, inputId);
        return { inputId, binding };
      }
    }
    const acceptedAssignments = m
      ? this.all(
          `SELECT p.taskId,p.assignmentId,a.state FROM pa_actions p JOIN assignments a ON a.id=p.assignmentId
           WHERE p.mandateId=? AND p.status='accepted' AND p.scope=?`,
          m.id,
          scope,
        ).map((row) => ({
          ...row,
          ...(["queued", "starting", "running", "needs_check"].includes(row.state)
            ? { stopUrl: `/api/assignments/${encodeURIComponent(row.assignmentId)}/${row.state === "queued" ? "cancel" : "stop"}` }
            : {}),
        }))
      : [];
    return { inputId, revision: m?.revision, mandateId: m?.id, acceptedAssignments };
  }
  inherit(scope: string, parent: string, request: string) {
    if (parent === scope) return;
    this.run(
      `INSERT OR IGNORE INTO pa_sources(scope,source,version,taskId,grantId,requestId)
      SELECT ?,source,version,taskId,grantId,? FROM pa_sources WHERE scope=?`,
      scope,
      request,
      parent,
    );
  }
  mutate(operation: string, id: string, raw: Row) {
    check(this.config.enabled, "个人 Agent 未启用", 403);
    if (operation === "dismiss") {
      check(this.config.followUp, "主动跟进未启用", 403);
      check(Array.isArray(raw.ids) && raw.ids.length && raw.ids.every((id: unknown) => typeof id === "string" && id.trim()),
        "请选择待处理项", 400);
      return { dismissedIds: dismissAttention(this, raw.ids, this.info().ready) };
    }
    if (operation === "revoke") {
      // Capture affected IDs before the revocation trigger rotates scopes.
      const affected = this.affectedBy(id);
      check(
        Number.isSafeInteger(raw.version) &&
          this.run(
            `UPDATE pa_grants SET active=0,version=version+1
        WHERE id=? AND version=? AND active=1`,
            id,
            raw.version,
          ).changes,
        "授权已更新",
      );
      return {
        revoked: true,
        affectedMandateIds: [...new Set(affected.map(row => row.mandateId))],
        acceptedAssignments: affected.filter(row => row.assignmentId),
      };
    }
    if (operation === "standing") return this.setStanding(raw);
    if (operation === "clear-chat") {
      // Clears only the text of messages outside any mandate. No grant is
      // revoked, so mandates created from the chat keep running; anything that
      // quoted a cleared message just finds it unavailable (plan §5.0).
      // Messages PA is still handling are left alone, and so are messages a
      // pending message quotes or an unconfirmed draft cites as evidence, so
      // clearing never breaks work in progress.
      // Keep everything work in progress may still read, transitively:
      // quotes of waiting messages, summaries a running or waiting turn has
      // read, evidence of unconfirmed drafts, and the summaries those cite.
      const cleared = this.run(`WITH RECURSIVE keep(id) AS (
          SELECT json_extract(i.data,'$.referenceInputId') FROM pa_events i
            WHERE i.status IN ('pending','running') AND json_extract(i.data,'$.referenceInputId') IS NOT NULL
          UNION SELECT s.source FROM pa_sources s JOIN pa_events i ON i.id=s.requestId
            WHERE i.status IN ('pending','running') AND s.source LIKE 'summary:%'
          UNION SELECT json_extract(j.value,'$.reference') FROM pa_actions a, json_each(a.evidence) j
            WHERE a.status IN ('pending','conflict','obsolete') AND json_extract(j.value,'$.reference') LIKE 'summary:%'
          UNION SELECT r.value FROM keep k JOIN pa_events e
            ON e.id=CASE WHEN k.id LIKE 'summary:%' THEN substr(k.id,9,instr(substr(k.id,9),':')-1) ELSE k.id END,
            json_each(e.data,'$.references') r WHERE r.value LIKE 'summary:%'
        ), kept(id) AS (
          SELECT CASE WHEN id LIKE 'summary:%' THEN substr(id,9,instr(substr(id,9),':')-1) ELSE id END FROM keep
        )
        UPDATE pa_events SET text='',data='{}',status='revoked',lease=NULL,sourceKey=NULL
        WHERE mandateId IS NULL AND status NOT IN ('pending','running','revoked')
        AND id NOT IN (SELECT id FROM kept WHERE id IS NOT NULL)`).changes;
      const kept = this.get(`SELECT count(*) AS n FROM pa_events WHERE mandateId IS NULL
        AND status NOT IN ('pending','running','revoked')`)!.n;
      return { cleared: Number(cleared), kept: Number(kept) };
    }
    if (operation === "inputs") {
      check(this.info().ready, "模型未配置", 400);
      return this.input(raw);
    }
    check(Number.isSafeInteger(raw.revision), "缺少版本", 400);
    if (operation === "preview" || operation === "decision") return this.action(id, raw, operation === "preview");
    const m = this.mandate(id, raw.revision);
    if (operation === "control") {
      const next = raw.action === "resume" ? "active" : raw.action === "pause" ? "paused" : "cancelled";
      check(
        raw.action === "cancel" ||
          (raw.action === "pause" && m.status === "active") ||
          (raw.action === "resume" && m.status === "paused"),
        "无效的委托操作",
      );
      const updated = this.revise(id, raw.revision, next);
      if (next !== "active") resetInspection(this, id);
      return { revision: updated.revision };
    }
    check(operation === "links" && m.status === "active");
    if (raw.resultGrant === "first" || raw.resultGrant === "full") {
      const supplied = typeof raw.acceptance === "string" && !!raw.acceptance.trim();
      check(supplied !== (raw.reuseAcceptance === true), "请填写本次验收条件或明确沿用有效的原条件", 400);
    }
    return this.link(
      m,
      text(raw.taskId, "taskId", 128),
      text(raw.assignmentId, "assignmentId", 128),
      raw.resultGrant,
      null,
      raw.acceptance,
    );
  }
  command(operation: string, id: string, raw: Row) {
    check(this.config.enabled, "个人 Agent 未启用", 403);
    check(raw.recipient === this.recipient, "模型接收方或工作机已变化，请刷新后重新检查授权");
    const request = text(raw.requestId, "requestId", 128);
    // A status read is a live projection. Never replay stale task or result IDs.
    if (operation === "inputs" && raw.mode === "status") {
      this.host.store.commandReplay("pa:owner", request, operation + "/" + id, raw);
      return { status: 200, body: this.status(raw) };
    }
    const receipt = this.host.store.command("pa:owner", request, operation + "/" + id, raw, () => {
      const result = this.mutate(operation, id, raw);
      return { status: "error" in result ? 409 : 200, body: result };
    });
    this.wake();
    if (receipt.body.assignmentId) this.host.schedule();
    return receipt;
  }
  wake() {
    if (this.closed || !this.config.enabled) return;
    try {
      for (const [key, turn] of this.active) {
        if (!this.get("SELECT 1 FROM pa_events WHERE lease=? AND status='running' AND expires>?", key, Date.now()))
          turn.abort.abort();
      }
      const batches: string[] = [];
      writeTransaction(this.db, () => {
        this.run("UPDATE pa_events SET status='pending',lease=NULL WHERE status='running' AND expires<=?", Date.now());
        scanSettled(this);
        if (this.config.followUp) syncAttention(this, this.info().ready, { checkRetest: false, inspect: true, batches });
      });
      // Only newly committed batches can initiate delivery. A failed push never reopens the batch.
      for (const id of batches) {
        try {
          this.host.queueAttention?.(id, () => attentionTarget(this, id));
        } catch {
          this.host.log?.warn("PA 设备提醒未能排队，本机待处理项仍可查看");
        }
      }
      while (this.info().ready && this.active.size < 2) {
        const background = ![...this.active.values()].some((x) => x.background);
        const event = writeTransaction(this.db, () => this.claim(background));
        if (!event) break;
        const abort = new AbortController();
        const work = import("./pa-turn.ts")
          .then(({ runClaim }) => runClaim(this, event, abort.signal))
          .catch((error) => {
            if (this.closed) return;
            writeTransaction(this.db, () => {
              if (
                event.type === "notice" &&
                error instanceof RequestError &&
                error.errorCode === "PA_EVIDENCE_CHANGED" &&
                this.run(
                  `UPDATE pa_events SET status='pending',lease=NULL WHERE id=? AND lease=?
                     AND requests<? AND deadline>? AND status='running'`,
                  event.id,
                  event.lease,
                  this.config.maxSteps,
                  Date.now(),
                ).changes
              )
                return;
              if (
                !this.run(
                  "UPDATE pa_events SET status='failed',lease=NULL WHERE id=? AND lease=?",
                  event.id,
                  event.lease,
                ).changes
              )
                return;
              const reason =
                error instanceof RequestError || (error instanceof Error && /^PA [\u4e00-\u9fff]/.test(error.message))
                  ? error.message
                  : "模型或工具请求未完成，请检查配置或重试";
              const failureId = this.event(event.scope, event.mandateId, "notice", reason);
              if (event.type === "notice" && this.config.followUp) {
                // Keep the retryable notice undecided. A later failure replaces only its error reference.
                this.run("UPDATE pa_events SET data=json_set(data,'$.failureEventId',?) WHERE id=?", failureId, event.id);
              }
            });
          })
          .catch(() => this.host.log?.warn("PA 状态写入失败，等待重新领取"))
          .finally(() => {
            this.active.delete(event.lease);
            if (!this.closed) setImmediate(() => this.wake());
          });
        this.active.set(event.lease, { abort, work, background: event.type === "notice" });
      }
    } catch {
      this.host.log?.warn("PA 暂时无法读取任务状态，将在下次扫描重试");
    }
  }
  claim(background: boolean) {
    const e = this.get(
      `SELECT e.* FROM pa_events e LEFT JOIN pa_mandates m ON m.id=e.mandateId
      WHERE e.status='pending' AND (e.mandateId IS NULL OR (m.status='active' AND m.scope=e.scope))
      AND (e.type='input' OR ?=1) AND NOT EXISTS (SELECT 1 FROM pa_events r WHERE r.scope=e.scope AND r.status='running')
      -- The free conversation is one thread: answer its messages in order.
      AND NOT (e.mandateId IS NULL AND EXISTS (SELECT 1 FROM pa_events r WHERE r.mandateId IS NULL AND r.status='running'))
      ORDER BY e.type='notice',e.rowid LIMIT 1`,
      Number(background),
    );
    if (!e) return;
    if (e.type === "input" && e.mandateId) {
      const previous = this.all(
        `SELECT text FROM pa_events WHERE scope=? AND status='superseded'
        AND decision=? ORDER BY rowid`,
        e.scope,
        e.id,
      );
      if (previous.length)
        e.text = JSON.stringify({
          earlierInputs: previous.map((row) => row.text),
          latestInput: e.text,
          rule: "按先后顺序理解补充要求，冲突以最新要求为准，不确定时请求澄清",
        });
    }
    e.lease = randomUUID();
    e.deadline ??= Date.now() + (e.pausedBudgetMs ?? paTurnBudgetMs(this.config));
    this.run(
      "UPDATE pa_events SET status='running',lease=?,expires=?,deadline=?,pausedBudgetMs=NULL WHERE id=?",
      e.lease,
      e.deadline,
      e.deadline,
      e.id,
    );
    return e;
  }
}
