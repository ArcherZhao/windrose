import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { uuidV4 } from "../src/memory/root-owner.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { writeTransaction } from "../src/server/storage/sqlite.ts";

function plainFile(filename: string, required = false) {
  const info = lstatSync(filename, { throwIfNoEntry: false });
  if ((!info && required) || (info && (!info.isFile() || info.nlink !== 1))) {
    throw new Error("仅可重签由单一文件路径引用的现有主库");
  }
}

export function rekeyWorkstation(filename: string) {
  if (filename === ":memory:") throw new Error("离线重签需要目标副本文件");
  const path = realpathSync(filename);
  plainFile(path, true);
  const lockPath = path + ".service-lock";
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (suffix) plainFile(path + suffix);
    plainFile(lockPath + suffix);
  }
  const release = acquireProcessLock(lockPath, "目标主库仍有 Windrose 实例运行");
  try {
    const db = new DatabaseSync(path);
    try {
      const hasTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
      if (!hasTable.get("workstation_identity")) throw new Error("目标副本缺少工作机身份");
      const old = db.prepare("SELECT workstation_uuid AS workstationUuid, db_uuid AS dbUuid FROM workstation_identity WHERE singleton = 1");
      return writeTransaction(db, () => {
        const previous = old.get();
        if (!uuidV4(previous?.workstationUuid) || !uuidV4(previous?.dbUuid)) throw new Error("目标副本工作机身份无效");
        if (db.prepare("SELECT 1 FROM assignments WHERE state IN ('queued','starting','running','needs_check')").get()) {
          throw new Error("目标副本仍有活动派发，不能重签");
        }
        if (hasTable.get("assignment_review_plans") && db.prepare(`SELECT 1 FROM assignment_review_plans
          WHERE status IN ('armed','pending_enqueue')`).get()) {
          throw new Error("目标副本仍有未结清的自动审稿计划，不能重签");
        }
        if (hasTable.get("memory_write_intents") && db.prepare(`SELECT 1 FROM memory_write_intents
          WHERE state IN ('pending','applying','needs_review')`).get()) {
          throw new Error("目标副本仍有未结清的记忆写意图，不能重签");
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS workstation_evidence_origins (
            workstation_uuid TEXT PRIMARY KEY, last_assignment_rowid INTEGER NOT NULL, last_result_rowid INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS archived_command_receipts (
            source_db_uuid TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
            status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(source_db_uuid, actor, request_id)
          );
          CREATE TABLE IF NOT EXISTS archived_memory_write_intents (
            source_db_uuid TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL, request_digest TEXT NOT NULL,
            operation TEXT NOT NULL, db_uuid TEXT NOT NULL, root TEXT NOT NULL, plan TEXT, state TEXT NOT NULL,
            updated_at TEXT NOT NULL, PRIMARY KEY(source_db_uuid, actor, request_id)
          );
          CREATE TABLE IF NOT EXISTS archived_memory_inbox_decisions (
            source_db_uuid TEXT NOT NULL, proposal_id TEXT NOT NULL, decision TEXT NOT NULL,
            actor TEXT NOT NULL, request_id TEXT NOT NULL, decided_at TEXT NOT NULL, PRIMARY KEY(source_db_uuid, proposal_id)
          );
        `);
        db.prepare(`INSERT INTO workstation_evidence_origins
          SELECT ?, COALESCE((SELECT MAX(rowid) FROM assignments), 0), COALESCE((SELECT MAX(rowid) FROM results), 0)`)
          .run(previous.workstationUuid);
        db.prepare(`INSERT INTO archived_command_receipts
          SELECT ?, actor, request_id, digest, status, body FROM command_receipts`).run(previous.dbUuid);
        db.exec("DELETE FROM command_receipts");
        if (hasTable.get("memory_write_intents")) {
          db.prepare(`INSERT INTO archived_memory_write_intents
            SELECT ?, actor, request_id, request_digest, operation, db_uuid, root, plan, state, updated_at
            FROM memory_write_intents`).run(previous.dbUuid);
          db.exec("DELETE FROM memory_write_resources; DELETE FROM memory_write_intents");
        }
        if (hasTable.get("memory_inbox_decisions")) {
          db.prepare(`INSERT INTO archived_memory_inbox_decisions
            SELECT ?, proposal_id, decision, actor, request_id, decided_at FROM memory_inbox_decisions`).run(previous.dbUuid);
          db.exec("DELETE FROM memory_inbox_decisions");
        }
        if (hasTable.get("memory_auto_approve_quota")) db.exec("DELETE FROM memory_auto_approve_quota");
        if (hasTable.get("memory_dream_state")) {
          db.exec(`UPDATE memory_dream_state SET through_revision = COALESCE((SELECT MAX(rowid) FROM results), 0),
            requested = 0, last_run_at = NULL, batch = NULL WHERE singleton = 1`);
        }
        const identity = { workstationUuid: randomUUID(), dbUuid: randomUUID() };
        db.prepare("UPDATE workstation_identity SET workstation_uuid = ?, db_uuid = ? WHERE singleton = 1")
          .run(identity.workstationUuid, identity.dbUuid);
        return { previous, ...identity };
      });
    } finally {
      db.close();
    }
  } finally {
    release();
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(process.argv[2] === "--" ? 3 : 2);
    const { values } = parseArgs({ args, options: { database: { type: "string" } } });
    if (!values.database) throw new Error("使用 pnpm run memory:rekey-workstation -- --database <目的副本路径>");
    console.log(JSON.stringify(rekeyWorkstation(values.database), null, 2));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
