import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../request-error.ts";

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function check(condition: unknown, message = "内容已变化，请刷新后重试", status = 409): asserts condition {
  if (!condition) throw new RequestError(status, message);
}

import { writeTransaction } from "./sqlite.ts";

export function initializePa(db: DatabaseSync) {
  const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pa_grants'").get();
  if (legacy) {
    const busy = db
      .prepare(
        `SELECT id FROM assignments WHERE state IN ('queued','starting','running','needs_check')
      AND (pa_action_id IS NOT NULL OR pa_execution_snapshot IS NOT NULL OR id IN (SELECT assignmentId FROM pa_actions))`,
      )
      .all();
    if (busy.length) return busy.map((row) => String(row.id));
  }
  writeTransaction(db, () => {
    if (legacy)
      db.exec(`
      DROP TRIGGER IF EXISTS pa_task_deleted;
      DROP TRIGGER IF EXISTS pa_revoke;
      DROP TRIGGER IF EXISTS pa_revoke_link_acceptance;
      DROP TRIGGER IF EXISTS pa_event_insert;
      DROP TRIGGER IF EXISTS pa_event_update;
      DROP TABLE pa_attention;
      DROP TABLE pa_sources;
      DROP TABLE pa_standing;
      ALTER TABLE pa_task_links RENAME TO old_links;
      ALTER TABLE pa_actions RENAME TO old_actions;
      ALTER TABLE pa_events RENAME TO old_events;
      ALTER TABLE pa_mandates RENAME TO old_mandates;
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS pa_mandates (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS pa_events (
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, mandateId TEXT REFERENCES pa_mandates(id),
        type TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL, createdAt TEXT NOT NULL,
        status TEXT NOT NULL, lease TEXT, expires INTEGER, deadline INTEGER,
        requests INTEGER DEFAULT 0, calls INTEGER DEFAULT 0, usage TEXT, seq INTEGER NOT NULL DEFAULT 0,
        error TEXT, retries INTEGER NOT NULL DEFAULT 0, recipient TEXT
      );
      CREATE TABLE IF NOT EXISTS pa_actions (
        id TEXT PRIMARY KEY, mandateId TEXT REFERENCES pa_mandates(id),
        inputId TEXT NOT NULL REFERENCES pa_events(id), payload TEXT NOT NULL,
        snapshot TEXT NOT NULL, digest TEXT NOT NULL, status TEXT NOT NULL, taskId TEXT, assignmentId TEXT UNIQUE,
        sessionRewound INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS pa_task_links (
        mandateId TEXT NOT NULL REFERENCES pa_mandates(id), taskId TEXT NOT NULL,
        assignmentId TEXT NOT NULL, actionId TEXT UNIQUE REFERENCES pa_actions(id),
        PRIMARY KEY(mandateId,assignmentId)
      );
    `);
    if(!db.prepare("PRAGMA table_info(pa_mandates)").all().some(c=>c.name==="data")) {
      db.exec("ALTER TABLE pa_mandates ADD COLUMN data TEXT NOT NULL DEFAULT '{}'");
    }
    if (legacy)
      db.exec(`
      INSERT INTO pa_mandates(id,title,status) SELECT id,title,'stopped' FROM old_mandates;
      INSERT INTO pa_events(id,scope,mandateId,type,text,data,createdAt,status,requests,calls,usage,seq,error)
        SELECT id,coalesce(mandateId,'chat'),mandateId,type,text,
          CASE WHEN json_type(data,'$.reference')='object' THEN json_object('reference',json_extract(data,'$.reference')) ELSE '{}' END,
          createdAt,CASE WHEN status IN ('pending','running') THEN 'failed' ELSE status END,requests,calls,usage,seq,
          CASE WHEN status IN ('pending','running') THEN '升级前的处理已停止，请重新发送' END FROM old_events ORDER BY rowid;
      INSERT INTO pa_events(id,scope,mandateId,type,text,data,createdAt,status,seq)
        SELECT lower(hex(randomblob(16))),a.mandateId,a.mandateId,'notice',json_extract(a.payload,'$.instruction'),'{}',e.createdAt,'done',
        (SELECT coalesce(max(seq),0) FROM old_events)+row_number() OVER (ORDER BY a.rowid)
        FROM old_actions a JOIN old_events e ON e.id=a.inputId
        WHERE a.status IN ('pending','conflict') AND json_extract(a.payload,'$.instruction') IS NOT NULL;
      INSERT INTO pa_actions(id,mandateId,inputId,payload,snapshot,digest,status,taskId,assignmentId,sessionRewound)
        SELECT id,mandateId,inputId,json_remove(payload,'$.resultGrant'),snapshot,digest,status,taskId,assignmentId,sessionRewound
        FROM old_actions WHERE assignmentId IS NOT NULL;
      INSERT INTO pa_task_links SELECT mandateId,taskId,assignmentId,
        CASE WHEN actionId IN (SELECT id FROM pa_actions) THEN actionId END FROM old_links;
      DROP TABLE old_links;
      DROP TABLE old_actions;
      DROP TABLE old_events;
      DROP TABLE old_mandates;
      DROP TABLE pa_grants;
    `);
    db.exec(`
      CREATE INDEX IF NOT EXISTS pa_events_ready ON pa_events(status,mandateId);
      CREATE INDEX IF NOT EXISTS pa_events_seq ON pa_events(seq);
      CREATE INDEX IF NOT EXISTS pa_links_assignment ON pa_task_links(assignmentId);
      CREATE TRIGGER IF NOT EXISTS pa_event_insert AFTER INSERT ON pa_events BEGIN
        UPDATE pa_events SET seq=(SELECT max(seq)+1 FROM pa_events) WHERE id=NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS pa_event_update AFTER UPDATE OF status,text,mandateId ON pa_events BEGIN
        UPDATE pa_events SET seq=(SELECT max(seq)+1 FROM pa_events) WHERE id=NEW.id;
      END;
    `);
  });
  return [];
}

export class PaRecords {
  readonly blocked: string[];
  db: DatabaseSync;
  recipient: string;
  constructor(db: DatabaseSync, recipient: string) {
    this.db = db;
    this.recipient = recipient;
    this.blocked = initializePa(db);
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
  event(scope: string, mandate: string | null, type: string, text: string, data: object = {}, status = "done") {
    const id = randomUUID();
    this.run(
      `INSERT INTO pa_events(id,scope,mandateId,type,text,data,createdAt,status,recipient)
      VALUES(?,?,?,?,?,?,?,?,?)`,
      id,
      scope,
      mandate,
      type,
      text,
      JSON.stringify(data),
      new Date().toISOString(),
      status,
      this.recipient,
    );
    return id;
  }
}
