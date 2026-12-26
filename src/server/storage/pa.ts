import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../request-error.ts";

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function check(condition: unknown, message = "内容已变化，请刷新后重试", status = 409): asserts condition {
  if (!condition) throw new RequestError(status, message);
}

export function initializePa(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pa_mandates (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, goalRevision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'active', scope TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS pa_standing (
      id INTEGER PRIMARY KEY CHECK(id=1), projectIds TEXT NOT NULL, allowTasks INTEGER NOT NULL,
      recipient TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pa_grants (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, recipient TEXT NOT NULL, purpose TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS pa_grants_scope ON pa_grants(scope,active);
    CREATE TABLE IF NOT EXISTS pa_events (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, mandateId TEXT REFERENCES pa_mandates(id),
      type TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL, createdAt TEXT NOT NULL,
      grantId TEXT REFERENCES pa_grants(id), status TEXT NOT NULL, sourceKey TEXT UNIQUE,
      lease TEXT, expires INTEGER, deadline INTEGER, pausedBudgetMs INTEGER, requests INTEGER DEFAULT 0, calls INTEGER DEFAULT 0,
      decision TEXT, usage TEXT, seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS pa_events_ready ON pa_events(status,mandateId);
    CREATE INDEX IF NOT EXISTS pa_events_scope ON pa_events(scope);
    CREATE INDEX IF NOT EXISTS pa_events_seq ON pa_events(seq);
    CREATE INDEX IF NOT EXISTS pa_input_decision ON pa_events(decision) WHERE type='input' AND decision IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS pa_event_insert AFTER INSERT ON pa_events BEGIN
      UPDATE pa_events SET seq=(SELECT max(seq)+1 FROM pa_events) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS pa_event_update AFTER UPDATE OF status,text,mandateId ON pa_events BEGIN
      UPDATE pa_events SET seq=(SELECT max(seq)+1 FROM pa_events) WHERE id=NEW.id;
    END;
    CREATE TABLE IF NOT EXISTS pa_actions (
      id TEXT PRIMARY KEY, mandateId TEXT NOT NULL REFERENCES pa_mandates(id), revision INTEGER NOT NULL,
      scope TEXT NOT NULL, inputId TEXT NOT NULL REFERENCES pa_events(id), payload TEXT NOT NULL,
      snapshot TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, taskId TEXT, assignmentId TEXT UNIQUE,
      evidence TEXT NOT NULL DEFAULT '[]', confirmedThroughEvent INTEGER, sessionRewound INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS pa_pending ON pa_actions(mandateId) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS pa_task_links (
      mandateId TEXT NOT NULL REFERENCES pa_mandates(id), scope TEXT NOT NULL,
      taskId TEXT NOT NULL, assignmentId TEXT NOT NULL, actionId TEXT UNIQUE REFERENCES pa_actions(id),
      grantId TEXT NOT NULL REFERENCES pa_grants(id), resultGrant TEXT NOT NULL, settledKey TEXT,
      acceptance TEXT, acceptanceRevision INTEGER, acceptanceActionId TEXT,
      PRIMARY KEY(mandateId,assignmentId)
    );
    CREATE TABLE IF NOT EXISTS pa_sources (
      scope TEXT NOT NULL, source TEXT NOT NULL, version TEXT NOT NULL, taskId TEXT,
      grantId TEXT NOT NULL REFERENCES pa_grants(id), requestId TEXT NOT NULL,
      PRIMARY KEY(scope,source,grantId,requestId)
    );
    CREATE TABLE IF NOT EXISTS pa_attention (
      id TEXT PRIMARY KEY, grantId TEXT NOT NULL UNIQUE REFERENCES pa_grants(id),
      reason TEXT NOT NULL, sourceId TEXT NOT NULL, createdAt TEXT NOT NULL, dismissedAt TEXT, batchId TEXT
    );
    CREATE INDEX IF NOT EXISTS pa_source_tasks ON pa_sources(taskId);
    CREATE INDEX IF NOT EXISTS pa_source_grants ON pa_sources(grantId,scope);
    -- Revoke the entire generation and its dependants, including scope-only
    -- candidate references. UNION removes cycles without recursive triggers.
    CREATE TRIGGER IF NOT EXISTS pa_revoke AFTER UPDATE OF active ON pa_grants
    WHEN OLD.active=1 AND NEW.active=0 BEGIN
      UPDATE pa_grants SET active=0, version=version+1 WHERE active=1 AND scope IN (
        WITH RECURSIVE affected(scope) AS (
          SELECT NEW.scope UNION SELECT s.scope FROM affected a
          JOIN pa_grants g ON g.scope=a.scope JOIN pa_sources s ON s.grantId=g.id
        ) SELECT scope FROM affected
      );
      UPDATE pa_events SET text='', data='{}', status='revoked', lease=NULL,sourceKey=NULL
        WHERE scope IN (SELECT scope FROM pa_grants WHERE active=0) AND status<>'revoked';
      UPDATE pa_actions SET payload='{}', status='revoked'
        WHERE scope IN (SELECT scope FROM pa_grants WHERE active=0) AND status<>'revoked';
      UPDATE pa_mandates SET title='材料已失效', revision=revision+1, scope=lower(hex(randomblob(16)))
        WHERE scope IN (SELECT scope FROM pa_grants WHERE active=0) AND status<>'revoked';
    END;
    -- Deleting a task no longer revokes PA grants: earlier conversation stays
    -- as it was, and later reads of the deleted task explain that it is gone.
    DROP TRIGGER IF EXISTS pa_task_deleted;
  `);
  const attentionColumns = db.prepare("PRAGMA table_info(pa_attention)").all();
  if (!attentionColumns.some(column => column.name === "batchId")) {
    db.exec("ALTER TABLE pa_attention ADD COLUMN batchId TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS pa_attention_batch ON pa_attention(batchId,createdAt,id)
    WHERE reason='stalled' AND dismissedAt IS NULL`);
  const actionColumns = db.prepare("PRAGMA table_info(pa_actions)").all();
  if (!actionColumns.some(column => column.name === "evidence")) {
    db.exec("ALTER TABLE pa_actions ADD COLUMN evidence TEXT NOT NULL DEFAULT '[]'");
    // Legacy actions did not include the evidence set in the preview digest.
    // Recover known evidence from the input claim. Non-empty legacy sets
    // require a fresh preview before starting; the old digest cannot attest it.
    db.exec(`UPDATE pa_actions SET evidence=coalesce((
      SELECT json_group_array(json_object('reference',source,'version',version,'grantId',grantId,'scope',grantScope))
      FROM (SELECT DISTINCT s.source,s.version,s.grantId,g.scope AS grantScope FROM pa_sources s
        JOIN pa_grants g ON g.id=s.grantId
        WHERE s.scope=pa_actions.scope AND s.requestId=pa_actions.inputId
          AND (s.source LIKE 'summary:%' OR s.source LIKE 'status:%' OR (length(s.source)=64 AND s.source NOT GLOB '*[^0-9a-f]*'))
        ORDER BY s.source,s.grantId)), '[]')`);
  }
  if (!actionColumns.some(column => column.name === "confirmedThroughEvent")) {
    db.exec("ALTER TABLE pa_actions ADD COLUMN confirmedThroughEvent INTEGER");
    // No exact confirmation event exists for legacy actions. Do not inject
    // potentially superseded history automatically; users can still cite it.
    db.exec(`UPDATE pa_actions SET confirmedThroughEvent=(SELECT max(rowid) FROM pa_events
      WHERE scope=pa_actions.scope) WHERE status='accepted'`);
  }
  if (!actionColumns.some(column => column.name === "sessionRewound")) db.exec("ALTER TABLE pa_actions ADD COLUMN sessionRewound INTEGER NOT NULL DEFAULT 0");
  const linkColumns = db.prepare("PRAGMA table_info(pa_task_links)").all();
  if (!linkColumns.some(column => column.name === "acceptance")) db.exec("ALTER TABLE pa_task_links ADD COLUMN acceptance TEXT");
  if (!linkColumns.some(column => column.name === "acceptanceRevision")) db.exec("ALTER TABLE pa_task_links ADD COLUMN acceptanceRevision INTEGER");
  if (!linkColumns.some(column => column.name === "acceptanceActionId")) db.exec("ALTER TABLE pa_task_links ADD COLUMN acceptanceActionId TEXT");
  db.exec(`
    DROP TRIGGER IF EXISTS pa_revoke_link_acceptance;
    CREATE TRIGGER pa_revoke_link_acceptance AFTER UPDATE OF active ON pa_grants
    WHEN OLD.active=1 AND NEW.active=0 BEGIN
      UPDATE pa_task_links SET acceptance=NULL,acceptanceRevision=NULL,acceptanceActionId=NULL WHERE scope IN (
        WITH RECURSIVE affected(scope) AS (
          SELECT NEW.scope UNION SELECT s.scope FROM affected a
          JOIN pa_grants g ON g.scope=a.scope JOIN pa_sources s ON s.grantId=g.id
        ) SELECT scope FROM affected
      );
    END;
  `);
}

export class PaRecords {
  db: DatabaseSync;
  recipient: string;
  constructor(db: DatabaseSync, recipient: string) {
    this.db = db;
    this.recipient = recipient;
    initializePa(db);
  }
  get(sql: string, ...params: (string | number | null)[]) {
    return this.db.prepare(sql).get(...params) as Record<string, any> | undefined;
  }
  all(sql: string, ...params: (string | number | null)[]) {
    return this.db.prepare(sql).all(...params) as Record<string, any>[];
  }
  run(sql: string, ...params: (string | number | null)[]) {
    return this.db.prepare(sql).run(...params);
  }
  grant(scope: string, purpose: string) {
    const id = randomUUID();
    this.run("INSERT INTO pa_grants(id,scope,recipient,purpose) VALUES(?,?,?,?)", id, scope, this.recipient, purpose);
    return id;
  }
  event(
    scope: string,
    mandate: string | null,
    type: string,
    text: string,
    data: object = {},
    grant: string | null = null,
    status = "done",
    key: string | null = null,
  ) {
    const id = randomUUID();
    this.run(
      `INSERT INTO pa_events(id,scope,mandateId,type,text,data,createdAt,grantId,status,sourceKey)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      id,
      scope,
      mandate,
      type,
      text,
      JSON.stringify(data),
      new Date().toISOString(),
      grant,
      status,
      key,
    );
    return id;
  }
  source(scope: string, grantId: string, request: string, source: string, version: string, task: string | null = null) {
    this.run(
      "INSERT OR IGNORE INTO pa_sources(scope,source,version,taskId,grantId,requestId) VALUES(?,?,?,?,?,?)",
      scope,
      source,
      version,
      task,
      grantId,
      request,
    );
  }
  valid(scope: string) {
    return (
      !!this.get("SELECT 1 FROM pa_grants WHERE scope=? AND active=1", scope) &&
      !this.get(
        `SELECT 1 FROM pa_grants g WHERE (g.scope=? OR g.id IN (SELECT grantId FROM pa_sources WHERE scope=?))
        AND (g.active=0 OR g.recipient<>?)`,
        scope,
        scope,
        this.recipient,
      )
    );
  }
  mandate(id: string, revision?: number) {
    const row = this.get("SELECT * FROM pa_mandates WHERE id=?", id);
    check(row && (revision === undefined || row.revision === revision), "委托已变化或不存在，请刷新");
    return row;
  }
  revise(id: string, revision: number, status = "active", goalChanged = false) {
    const m = this.mandate(id, revision);
    check(m.status !== "cancelled", "委托已取消");
    // Control commands invalidate stale claims, but only a new user requirement
    // invalidates the acceptance goal of an already confirmed assignment.
    this.run("UPDATE pa_mandates SET revision=revision+1,goalRevision=?,status=? WHERE id=?",
      goalChanged ? revision + 1 : m.goalRevision, status, id);
    if (status === "paused") {
      this.run(`UPDATE pa_events SET pausedBudgetMs=max(0,deadline-?),deadline=NULL
        WHERE mandateId=? AND status IN ('pending','running') AND deadline IS NOT NULL`, Date.now(),id);
    }
    this.run("UPDATE pa_actions SET status='obsolete' WHERE mandateId=? AND status='pending'", id);
    this.run(
      "UPDATE pa_events SET status=?,lease=NULL WHERE mandateId=? AND status IN ('running','pending')",
      status === "cancelled" ? "cancelled" : "pending",
      id,
    );
    return this.mandate(id);
  }
}
