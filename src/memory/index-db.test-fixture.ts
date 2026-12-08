import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export function corruptMemoryIndexBaseWithWal(indexPath: string) {
  const db = new DatabaseSync(indexPath, { readOnly: true });
  let page: number;
  try {
    page = Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'windrose_memory_index_meta'").get()?.rootpage);
  } finally { db.close(); }
  assert.ok(page > 1);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA wal_autocheckpoint=0; UPDATE windrose_memory_index_meta SET owner_db_realpath = owner_db_realpath || '/wal';");
    process.exit(0);
  `, indexPath], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  const encodedPageSize = readFileSync(indexPath).readUInt16BE(16);
  const pageSize = encodedPageSize === 1 ? 65536 : encodedPageSize;
  const fd = openSync(indexPath, "r+");
  try {
    assert.equal(writeSync(fd, Buffer.of(0), 0, 1, (page - 1) * pageSize), 1);
  } finally { closeSync(fd); }
}
