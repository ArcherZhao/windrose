import {
  closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmdirSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { acquireProcessLock } from "../process-lock.ts";
import { pathInside, sqliteSidecars, type EffectiveMemoryConfig } from "./config.ts";
import { canonicalPath, indexTempPrefix } from "./fs-store.ts";
import type { MemoryIdentity } from "./types.ts";

const schemaKind = "windrose_memory_derived_index";
const tempFile = "index.sqlite";
const tempMarker = "owner.json";

function sameFile(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) {
  return a.dev === b.dev && a.ino === b.ino;
}

const fileInfo = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const inode = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });

function regularFile(path: string, allowPublishedLink = false) {
  const info = fileInfo(path);
  if (info && (!info.isFile() || info.nlink !== 1n && !allowPublishedLink)) {
    throw new Error("派生索引路径存在不安全的文件或硬链接");
  }
  return info;
}

function assertIsolatedPath(target: string, config: EffectiveMemoryConfig, privatePaths: string[]) {
  const main = config.databasePath;
  const files = [...sqliteSidecars.map(suffix => main + suffix),
    ...sqliteSidecars.map(suffix => main + ".service-lock" + suffix), ...privatePaths].map(path => resolve(path));
  const directories = [config.root, config.backupsPath];
  for (const path of [...sqliteSidecars.map(suffix => target + suffix),
    ...sqliteSidecars.map(suffix => target + ".lock" + suffix)]) {
    const info = fileInfo(path);
    for (const directory of directories) {
      const canonical = canonicalPath(directory);
      if (pathInside(directory, path) || pathInside(canonical, path) || pathInside(path, canonical)) {
        throw new Error("派生索引与私有记忆目录路径重叠");
      }
      // Compare ancestor inodes as well as path spellings (case-insensitive volumes).
      const dirInode = inode(canonical);
      if (dirInode) for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
        const actual = inode(ancestor);
        if (actual && sameFile(dirInode, actual)) throw new Error("派生索引位于私有记忆目录别名下");
        if (dirname(ancestor) === ancestor) break;
      }
    }
    for (const file of files) {
      const canonical = canonicalPath(file);
      const protectedInfo = info && inode(file);
      if (pathInside(file, path) || pathInside(canonical, path) ||
          (info && protectedInfo && sameFile(info, protectedInfo))) {
        throw new Error("派生索引路径与主库或私有数据路径冲突");
      }
    }
  }
}

function readOwner(db: DatabaseSync, identity: MemoryIdentity) {
  let owner;
  try {
    owner = db.prepare("SELECT schema_kind, owner_db_uuid, owner_db_realpath FROM windrose_memory_index_meta").all();
  } catch {
    throw new Error("现有文件缺少 Windrose 派生索引所有权标记");
  }
  if (owner.length !== 1 || owner[0].schema_kind !== schemaKind || owner[0].owner_db_uuid !== identity.dbUuid ||
      typeof owner[0].owner_db_realpath !== "string") {
    throw new Error("现有派生索引归属与当前主库不匹配");
  }
  return owner[0].owner_db_realpath;
}

function initializeOwner(db: DatabaseSync, identity: MemoryIdentity, databasePath: string) {
  db.exec(`
    PRAGMA journal_mode = DELETE;
    BEGIN IMMEDIATE;
    CREATE TABLE windrose_memory_index_meta (
      schema_kind TEXT NOT NULL, owner_db_uuid TEXT NOT NULL, owner_db_realpath TEXT NOT NULL
    );
  `);
  try {
    db.prepare("INSERT INTO windrose_memory_index_meta VALUES (?, ?, ?)")
      .run(schemaKind, identity.dbUuid, databasePath);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function cleanStage(stage: string) {
  for (const name of [tempFile, ...sqliteSidecars.slice(1).map(suffix => tempFile + suffix), tempMarker]) {
    const file = join(stage, name);
    if (fileInfo(file)) unlinkSync(file);
  }
  rmdirSync(stage);
}

function recoverStages(target: string, identity: MemoryIdentity) {
  const parent = dirname(target);
  const stages = readdirSync(parent, { withFileTypes: true });
  for (const entry of stages) {
    if (!entry.isDirectory() || !entry.name.startsWith(indexTempPrefix(target))) continue;
    const stage = join(parent, entry.name);
    const stageInfo = fileInfo(stage);
    if (!stageInfo?.isDirectory() || process.platform !== "win32" && (stageInfo.mode & 0o077n) !== 0n) continue;
    const marker = fileInfo(join(stage, tempMarker));
    if (!marker?.isFile() || marker.nlink !== 1n || marker.size > 4096n) continue;
    let owner;
    try { owner = JSON.parse(readFileSync(join(stage, tempMarker), "utf8")); } catch { continue; }
    if (owner?.target !== basename(target) || owner?.dbUuid !== identity.dbUuid) continue;
    const names = readdirSync(stage);
    const supported = [tempMarker, ...sqliteSidecars.map(suffix => tempFile + suffix)];
    if (!names.every(name => supported.includes(name) && fileInfo(join(stage, name))?.isFile())) continue;
    const temporary = fileInfo(join(stage, tempFile));
    const published = fileInfo(target);
    // Only unlink a shared temporary inode when its other name is the intended formal file.
    if (temporary && temporary.nlink > 1n && (!published || !sameFile(temporary, published))) continue;
    cleanStage(stage);
  }
}

function syncDirectory(path: string) {
  if (process.platform === "win32") return;
  const directory = openSync(path, "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function publishIndex(target: string, identity: MemoryIdentity, mainPath: string) {
  const stage = mkdtempSync(join(dirname(target), indexTempPrefix(target)));
  const temporary = join(stage, tempFile);
  try {
    writeFileSync(join(stage, tempMarker), JSON.stringify({ target: basename(target), dbUuid: identity.dbUuid }),
      { flag: "wx", mode: 0o600 });
    writeFileSync(temporary, "", { flag: "wx", mode: 0o600 });
    const db = new DatabaseSync(temporary);
    try { initializeOwner(db, identity, mainPath); } finally { db.close(); }
    if (sqliteSidecars.slice(1).some(suffix => fileInfo(temporary + suffix))) {
      throw new Error("派生索引初始化暂存库存在边车文件");
    }
    if (sqliteSidecars.slice(1).some(suffix => fileInfo(target + suffix))) {
      throw new Error("派生索引目标缺失且存在 SQLite 边车文件");
    }
    linkSync(temporary, target);
    syncDirectory(dirname(target));
  } finally {
    cleanStage(stage);
  }
}

export function openMemoryIndex(config: EffectiveMemoryConfig, identity: MemoryIdentity, privatePaths: string[] = []) {
  if (config.indexDatabasePath === ":memory:") {
    const db = new DatabaseSync(":memory:");
    try { initializeOwner(db, identity, config.databasePath); } catch (error) { db.close(); throw error; }
    return { db, validate: () => { readOwner(db, identity); }, close: () => db.close() };
  }
  const input = resolve(config.indexDatabasePath);
  const target = join(canonicalPath(dirname(input)), basename(input));
  assertIsolatedPath(target, config, privatePaths);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const lock = target + ".lock";
  for (const suffix of sqliteSidecars) regularFile(lock + suffix);
  const release = acquireProcessLock(lock, "派生索引已有 Windrose 实例");
  let db: DatabaseSync | undefined;
  try {
    assertIsolatedPath(target, config, privatePaths);
    recoverStages(target, identity);
    const existing = regularFile(target);
    const sidecars = sqliteSidecars.slice(1).map(suffix => regularFile(target + suffix));
    const currentMainPath = canonicalPath(config.databasePath);
    if (!existing) {
      if (sidecars.some(Boolean)) throw new Error("派生索引目标缺失且存在 SQLite 边车文件");
      publishIndex(target, identity, currentMainPath);
    }
    const expected = regularFile(target)!;
    // Ownership is initialized in the base file before WAL. Immutable validation cannot
    // replay or create foreign sidecars while inspecting an unowned path.
    const readonly = new DatabaseSync(pathToFileURL(target).href + "?immutable=1", { readOnly: true });
    try { readOwner(readonly, identity); } finally { readonly.close(); }
    if (!sameFile(expected, regularFile(target)!)) throw new Error("派生索引文件身份已变化");
    db = new DatabaseSync(target);
    const formerPath = readOwner(db, identity);
    if (!sameFile(expected, regularFile(target)!)) throw new Error("派生索引文件身份已变化");
    const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
    if (mode !== "wal") throw new Error("派生索引无法开启 WAL");
    if (formerPath !== currentMainPath) {
      db.prepare("UPDATE windrose_memory_index_meta SET owner_db_realpath = ?").run(currentMainPath);
    }
    const connection = db;
    const validate = () => {
      const current = regularFile(target);
      if (!current || !sameFile(expected, current)) throw new Error("派生索引文件身份已变化");
      for (const suffix of sqliteSidecars.slice(1)) regularFile(target + suffix);
      const base = new DatabaseSync(pathToFileURL(target).href + "?immutable=1", { readOnly: true });
      try { readOwner(base, identity); } finally { base.close(); }
      readOwner(connection, identity);
    };
    return { db: connection, validate, close: () => { try { connection.close(); } finally { release(); } } };
  } catch (error) {
    try { db?.close(); } finally { release(); }
    throw error;
  }
}
