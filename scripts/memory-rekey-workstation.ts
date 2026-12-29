import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { isUuid4 } from "../src/memory/project-key.ts";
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
        if (!isUuid4(previous?.workstationUuid) || !isUuid4(previous?.dbUuid)) throw new Error("目标副本工作机身份无效");
        if (db.prepare("SELECT 1 FROM assignments WHERE state IN ('queued','starting','running','needs_check')").get()) {
          throw new Error("目标副本仍有活动派发，不能重签");
        }
        db.exec(`
          CREATE TABLE IF NOT EXISTS workstation_evidence_origins (
            workstation_uuid TEXT PRIMARY KEY, last_assignment_rowid INTEGER NOT NULL, last_result_rowid INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS archived_command_receipts (
            source_db_uuid TEXT NOT NULL, actor TEXT NOT NULL, request_id TEXT NOT NULL, digest TEXT NOT NULL,
            status INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(source_db_uuid, actor, request_id)
          );
        `);
        db.prepare(`INSERT INTO workstation_evidence_origins
          SELECT ?, COALESCE((SELECT MAX(rowid) FROM assignments), 0), COALESCE((SELECT MAX(rowid) FROM results), 0)`)
          .run(previous.workstationUuid);
        db.prepare(`INSERT INTO archived_command_receipts
          SELECT ?, actor, request_id, digest, status, body FROM command_receipts`).run(previous.dbUuid);
        db.exec("DELETE FROM command_receipts");
        // The copy owns no memory yet. Results before the new origin are never consolidated.
        for (const table of ["memory_consolidate_cursor", "memory_changelog"]) {
          if (hasTable.get(table)) db.exec(`DELETE FROM ${table}`);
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
