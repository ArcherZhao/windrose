import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, openSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquireProcessLock } from "../src/process-lock.ts";

// One-time cleanup: the previous memory release stored rejected candidates in manifest.filtered. Nothing reads them now.
const stale = "json_type(manifest, '$.filtered') IS NOT NULL";
const pruned = `CASE WHEN ${stale} THEN json_remove(manifest, '$.filtered') ELSE manifest END`;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Digest every row with its rowid. Dispatch order and memory cursors store rowids, which VACUUM may renumber. */
function digests(db: DatabaseSync) {
  const result = new Map<string, string>();
  for (const { name, wr } of db.prepare("SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name <> 'sqlite_schema' ORDER BY name").all()) {
    const table = String(name);
    const columns = db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(row => String(row.name));
    const fields = columns.map(column => table === "assignment_contexts" && column === "manifest" ? pruned : quote(column));
    if (!wr) fields.unshift("rowid");
    const statement = db.prepare(`SELECT ${fields.join(", ")} FROM ${quote(table)} ORDER BY ${wr ? fields.join(", ") : "rowid"}`);
    statement.setReturnArrays(true);
    statement.setReadBigInts(true);
    const hash = createHash("sha256");
    for (const row of statement.iterate() as Iterable<unknown>) {
      hash.update(JSON.stringify(row, (_key, value: unknown) => typeof value === "bigint" ? `${value}n`
        : value instanceof Uint8Array ? Buffer.from(value).toString("base64") : value) + "\n");
    }
    result.set(table, hash.digest("hex"));
  }
  result.set("(schema)", JSON.stringify(db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all()));
  return result;
}

const input = process.argv[2];
if (!input || process.argv.length > 3) throw new Error("用法：node scripts/memory-prune-contexts.ts <数据库路径>");
const path = realpathSync(resolve(input));
const release = acquireProcessLock(`${path}.service-lock`, "请先停止使用此数据库的 Windrose 服务再清理");
const backup = `${path}.before-prune-${new Date().toISOString().replace(/[:.]/g, "-")}`;
const working = `${path}.pruning`;
try {
  if (existsSync(working)) throw new Error(`存在上次未完成的临时文件，请核对后删除：${working}`);
  let before: Map<string, string>;
  let count: number;
  {
    using source = new DatabaseSync(path);
    count = Number(source.prepare(`SELECT count(*) AS count FROM assignment_contexts WHERE ${stale}`).get()!.count);
    if (count) source.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    before = count ? digests(source) : new Map();
  }
  if (!count) console.log("没有需要清理的旧记忆数据。");
  else {
    // Closing the last connection removes the WAL. A remaining one means someone else has the database open.
    if (existsSync(`${path}-wal`)) throw new Error("数据库仍被其他程序打开，请关闭后重试。原库未改动。");
    try {
      copyFileSync(path, working, constants.COPYFILE_EXCL);
      {
        using db = new DatabaseSync(working);
        db.exec(`PRAGMA journal_mode = DELETE; UPDATE assignment_contexts SET manifest = ${pruned} WHERE ${stale}; VACUUM; PRAGMA journal_mode = WAL`);
        const integrity = db.prepare("PRAGMA integrity_check").get()!.integrity_check;
        if (integrity !== "ok") throw new Error(`清理后的副本未通过完整性检查：${integrity}。原库未改动。`);
        const after = digests(db);
        const changed = [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name) !== after.get(name));
        if (changed.length) throw new Error(`清理后的内容或行号不一致：${changed.join("、")}。原库未改动。`);
      }
      const file = openSync(working, "r+");
      try { fsyncSync(file); } finally { closeSync(file); }
      const sizes = [path, working].map(name => (statSync(name).size / 1e6).toFixed(1));
      // Keep the original inode as the backup, then replace the path atomically.
      linkSync(path, backup);
      renameSync(working, path);
      console.log(`已清理 ${count} 条记录，数据库从 ${sizes[0]} MB 降到 ${sizes[1]} MB，其余内容和行号逐行核对一致。\n原库备份：${backup}`);
    } finally {
      for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(working + suffix, { force: true });
    }
  }
} finally {
  release();
}
