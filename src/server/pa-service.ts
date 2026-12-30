import { taskActionReceipt, type CommittedEffect } from "./pa-task-action.ts";
import { MandateRunner, manualTurn, mandateView, control, proposeMandate, verifyAutomatic } from "./pa-mandates.ts";
import { randomUUID } from "node:crypto";
import { paTurnBudgetMs, type PaConfig } from "../pa/config.ts";
import { PaDispatch, type PaHost } from "./pa-dispatch.ts";
import { check, digest } from "./storage/pa.ts";
import { writeTransaction } from "./storage/sqlite.ts";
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

export class PersonalAgent extends PaDispatch {
  readonly runner = new MandateRunner();
  mandateView(id: string) {
    return mandateView(this, id);
  }
  proposeMandate(inputId: string, args: Row, watch = false) {
    return proposeMandate(this, inputId, args, watch);
  }
  override validateAssignment(assignment: string, action: string) {
    super.validateAssignment(assignment, action);
    const m = this.get("SELECT mandateId FROM pa_actions WHERE id=?", action);
    if (m?.mandateId) verifyAutomatic(this, m.mandateId, assignment);
  }
  config: PaConfig;
  active = new Map<string, { abort: AbortController; work: Promise<void>; background: boolean }>();
  timer?: NodeJS.Timeout;
  closed = false;
  chatRevision = 0;
  constructor(host: PaHost, config: PaConfig) {
    super(
      host,
      digest([host.store.memoryIdentity().workstationUuid, "openai-compatible", config.baseUrl, config.model]),
    );
    this.config = config;
    if (!this.blocked.length) host.store.onManualTurn = (taskId) => manualTurn(this, taskId);
    if (this.blocked.length) host.log?.warn("请处理未结束的 PA 派发后重启迁移：" + this.blocked.join("、"));
  }
  info() {
    const { enabled, baseUrl, model, apiKeyEnv } = this.config;
    const ready = !!(enabled && baseUrl && model && process.env[apiKeyEnv]?.trim());
    return {
      enabled: enabled && !this.blocked.length,
      baseUrl,
      model,
      ready: ready && !this.blocked.length,
      configured: ready,
      recipient: this.recipient,
      blocked: this.blocked,
    };
  }
  start() {
    if (!this.info().enabled) return;
    writeTransaction(this.db, () => {
      this.run(
        `UPDATE pa_events SET status='failed',error='模型接收方已变更，请确认后重试',lease=NULL
        WHERE status IN ('running','pending') AND recipient IS NOT ?`,
        this.recipient,
      );
      this.recover();
    });
    this.timer = setInterval(() => this.wake(), 1500).unref();
    this.wake();
  }
  private recover() {
    this.run(`UPDATE pa_events SET status=CASE WHEN retries>=2 THEN 'failed' ELSE 'pending' END,
      error=CASE WHEN retries>=2 THEN '服务多次中断，请手动重试' END, retries=retries+1,
      requests=0,calls=0,deadline=NULL,expires=NULL,lease=NULL WHERE status='running'`);
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.runner.current?.abort.abort();
    await this.runner.current?.work;

    for (const turn of this.active.values()) turn.abort.abort();
    await Promise.allSettled([...this.active.values()].map((x) => x.work));
    const { closePaTaskReader } = await import("./pa-reader.ts");
    await closePaTaskReader(this.host.store);
  }
  private readonly snapshots = new Map<string, EventSnapshot>();

  private metadata() {
    const info = this.info();
    const deletedPaChecks = this.host.store.deletedPaChecks();
    const mandates: Row[] = info.enabled
      ? this.all("SELECT id FROM pa_mandates ORDER BY rowid").map((m) => this.mandateView(m.id))
      : [];
    const actions = info.enabled
      ? this.all(
          `SELECT a.*, e.mandateId AS displayMandateId FROM pa_actions a JOIN pa_events e ON e.id=a.inputId
          WHERE a.mandateId IS NULL AND a.status<>'obsolete' ORDER BY a.rowid`,
        ).map((a) => {
          const payload = JSON.parse(a.payload);
          const snapshot = JSON.parse(a.snapshot);
          const receipt = a.status === "accepted" && payload.operation ? taskActionReceipt(this, a.id, snapshot) : {};
          return { ...a, ...receipt, payload, snapshot };
        })
      : [];
    return {
      ...info,
      deletedPaChecks,
      mandates,
      actions,
      targets: info.enabled ? this.targets() : [],
      tools: info.enabled ? this.tools() : [],
      cursor: info.enabled ? this.get("SELECT coalesce(max(seq),0) AS n FROM pa_events")!.n : 0,
    };
  }
  private projectEvent(row: Row) {
    return { ...row, data: JSON.parse(row.data) };
  }
  view(after = 0) {
    const meta = this.metadata();
    check(after <= meta.cursor, "事件游标已失效，请重新获取完整快照");
    const events = meta.enabled
      ? this.all(
          `SELECT id,seq,mandateId,type,text,status,createdAt,data,error
      FROM pa_events WHERE seq>? ORDER BY rowid`,
          after,
        ).map((row) => this.projectEvent(row))
      : [];
    return { ...meta, events };
  }

  /** A snapshot holds only hashes and a history boundary, never message bodies.
   * A lost token (e.g. restart) starts a new window. The client replaces its
   * cache on reset, including any messages subsequently cleared or revoked. */
  eventWindow(snapshot?: string, older = false, proposals?: () => unknown) {
    const read = () => this.readWindow(snapshot, older, proposals);
    if (this.db.isTransaction) return read();

    this.db.exec("BEGIN");
    try {
      return read();
    } finally {
      this.db.exec("ROLLBACK");
    }
  }

  private readWindow(snapshot?: string, older = false, proposals?: () => unknown) {
    const meta = this.metadata();
    const state = { ...meta, ...(proposals ? { organizeProposals: meta.enabled ? proposals() : [] } : {}) };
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
      const rows = this.all(
        `SELECT rowid AS position FROM pa_events
        ${previous ? "WHERE rowid<?" : ""} ORDER BY rowid DESC LIMIT ?`,
        ...(previous ? [first] : []),
        pageSize + 1,
      );
      first = rows.length > pageSize ? rows[pageSize - 1].position : 0;
    }
    const hasOlder = first > 0 && !!this.get("SELECT 1 FROM pa_events WHERE rowid<? LIMIT 1", first);
    if (!hasOlder) first = 0;

    const rows = this.all(
      `SELECT rowid AS position,id,seq,mandateId,type,status,createdAt,data,error
      FROM pa_events WHERE rowid>=? OR status IN ('pending','running') ORDER BY rowid`,
      first,
    );
    const hashes = new Map<string, string>();
    const events: Row[] = [];
    for (const row of rows) {
      const event = this.projectEvent(row);
      const contextOnly = row.position < first && !["pending", "running"].includes(row.status);
      const projection = { ...event, ...(contextOnly ? { contextOnly } : {}) };
      const hash = digest(projection);
      hashes.set(row.id, hash);
      if (previous?.hashes.get(row.id) !== hash) events.push(projection);
    }
    const removed = previous ? [...previous.hashes.keys()].filter((id) => !hashes.has(id)) : [];
    if (previous && previous.metadata === metadata && previous.first === first && !events.length && !removed.length) {
      previous.database = database;
      return { unchanged: true, snapshot };
    }
    if (events.length) {
      const texts = new Map(
        this.all(
          `SELECT id,text FROM pa_events WHERE id IN (SELECT value FROM json_each(?))`,
          JSON.stringify(events.map((event) => event.id)),
        ).map((row) => [row.id, row.text]),
      );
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
    check(ref, "派发引用不可用", 400);
    return ref;
  }
  mutate(operation: string, id: string, raw: Row, effects: CommittedEffect[] = []): Row {
    if (operation === "control") return control(this, id, raw);
    if (operation === "clear-chat") {
      const cleared = this.run(`UPDATE pa_events SET text='',data='{}',error=NULL,status='cleared'
        WHERE mandateId IS NULL AND status NOT IN ('pending','running','cleared')
        AND id NOT IN (SELECT json_extract(data,'$.quoteId') FROM pa_events
          WHERE status IN ('pending','running') AND json_type(data,'$.quoteId')='text')`);
      this.chatRevision++;
      return { cleared: cleared.changes };
    }
    if (operation === "inputs") {
      if (raw.cancelId) {
        check(
          this.run(
            `UPDATE pa_events SET status='cancelled',lease=NULL,error='用户已取消'
          WHERE id=? AND type='input' AND status IN ('pending','running')`,
            text(raw.cancelId, "cancelId", 128),
          ).changes,
        );
        return { inputId: raw.cancelId };
      }
      check(this.info().ready, "请先配置个人助理模型和密钥");
      if (raw.retryId) {
        check(
          this.run(
            `UPDATE pa_events SET status='pending',requests=0,calls=0,retries=0,error=NULL,recipient=?
          WHERE id=? AND type='input' AND status IN ('failed','cancelled') AND (mandateId IS NULL OR mandateId IN (SELECT id FROM pa_mandates WHERE status NOT IN ('completed','stopped')))`,
            this.recipient,
            text(raw.retryId, "retryId", 128),
          ).changes,
        );
        return { inputId: raw.retryId };
      }
      const data: Row = {};
      if (raw.reference) data.reference = this.reference(raw.reference);
      if (raw.quoteId) {
        data.quoteId = text(raw.quoteId, "quoteId", 128);
        check(this.get("SELECT 1 FROM pa_events WHERE id=? AND text<>''", data.quoteId), "引用已清除");
      }
      const mandateId = raw.mandateId ? text(raw.mandateId, "委托", 128) : null;
      if (mandateId)
        check(
          this.get("SELECT 1 FROM pa_mandates WHERE id=? AND status NOT IN ('completed','stopped')", mandateId),
          "委托已结束",
        );
      return { inputId: this.event(mandateId ?? "chat", mandateId, "input", text(raw.text, "消息"), data, "pending") };
    }
    check(operation === "preview" || operation === "decision", "未知操作", 400);
    return this.action(id, raw, operation === "preview", effects);
  }
  command(operation: string, id: string, raw: Row) {
    check(this.info().enabled, "个人 Agent 未启用", 403);
    check(raw.recipient === this.recipient, "模型接收方或工作机已变化，请刷新");
    const effects: CommittedEffect[] = [];
    const receipt = this.host.store.command(
      "pa:owner",
      text(raw.requestId, "requestId", 128),
      operation + "/" + id,
      raw,
      () => ({ status: 200, body: this.mutate(operation, id, raw, effects) }),
    );
    for (const effect of effects) effect(receipt.body);
    if (operation === "decision" && receipt.body.operation === "append")
      receipt.body = taskActionReceipt(this, id, receipt.body);
    if (typeof receipt.body.taskId === "string") this.host.notifyTask?.(receipt.body.taskId);
    this.wake();
    if (receipt.body.assignmentId) this.host.schedule();
    return receipt;
  }
  wake() {
    if (this.closed || !this.info().enabled) return;
    try {
      for (const [key, turn] of this.active) {
        if (!this.get("SELECT 1 FROM pa_events WHERE lease=? AND status='running' AND expires>?", key, Date.now()))
          turn.abort.abort();
      }
      this.runner.tick(this);
      if (!this.info().ready || this.active.size) return;
      const event = writeTransaction(this.db, () => this.claim());
      if (!event) return;
      const abort = new AbortController();
      const work = import("./pa-turn.ts")
        .then(({ runClaim }) => runClaim(this, event, abort.signal))
        .catch((error) => {
          if (this.closed) return;
          const reason =
            error instanceof RequestError || (error instanceof Error && /^PA [一-龥]/.test(error.message))
              ? error.message
              : "模型或工具请求未完成，请检查配置或重试";
          this.host.log?.warn("PA 输入 " + event.id + " 失败：" + reason);
          this.run(
            "UPDATE pa_events SET status='failed',error=?,lease=NULL WHERE id=? AND lease=?",
            reason,
            event.id,
            event.lease,
          );
        })
        .catch(() => this.host.log?.warn("PA 状态写入失败"))
        .finally(() => {
          this.active.delete(event.lease);
          if (!this.closed) setImmediate(() => this.wake());
        });
      this.active.set(event.lease, { abort, work, background: false });
    } catch (err) {
      this.host.log?.warn("PA 暂时无法读取任务状态：" + String(err));
    }
  }
  claim() {
    const e = this.get(
      "SELECT * FROM pa_events WHERE status='pending' AND type='input' AND recipient=? ORDER BY rowid LIMIT 1",
      this.recipient,
    );
    if (!e) return;
    e.lease = randomUUID();
    e.deadline = Date.now() + paTurnBudgetMs(this.config);
    this.run(
      "UPDATE pa_events SET status='running',lease=?,expires=?,deadline=? WHERE id=?",
      e.lease,
      e.deadline,
      e.deadline,
      e.id,
    );
    return e;
  }
}
