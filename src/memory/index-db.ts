import {
  closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  readdirSync, readFileSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync, type BigIntStats,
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
const SQLITE_CORRUPT = 11;
export type MemoryIndexRecoveryAction = "rebuild" | "reopen";

export class MemoryIndexOpenError extends Error {
  readonly action?: MemoryIndexRecoveryAction;

  constructor(message: string, action?: MemoryIndexRecoveryAction, options?: ErrorOptions) {
    super(message, options);
    this.action = action;
  }

  get canRecover() { return this.action !== undefined; }
}

export class MemoryIndexVerificationError extends MemoryIndexOpenError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, undefined, options);
  }
}

function sqliteCode(error: unknown) {
  const sqlite = error as { code?: string; errcode?: number } | undefined;
  return sqlite?.code === "ERR_SQLITE_ERROR" ? (sqlite.errcode ?? 0) & 255 : undefined;
}

function isCorrupt(error: unknown) {
  return sqliteCode(error) === SQLITE_CORRUPT;
}

export function isIndexBusy(error: unknown) {
  return [5, 6].includes(sqliteCode(error instanceof MemoryIndexOpenError ? error.cause : error) ?? 0);
}

function reopenable(error: unknown) {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  return [3, 5, 6, 8, 10, 13, 14].includes(sqliteCode(cause) ?? 0) ||
    ["EACCES", "ENOSPC", "EIO", "EROFS", "EMFILE", "ENFILE"].includes((cause as NodeJS.ErrnoException | null)?.code ?? "");
}

export function runIndexSql<T>(operation: () => T): T {
  try { return operation(); }
  catch (cause) {
    if (sqliteCode(cause) === undefined) throw cause;
    throw new MemoryIndexOpenError("派生索引 SQLite 操作失败", reopenable(cause) ? "reopen" : undefined, { cause });
  }
}

function sameFile(a: { dev: bigint; ino: bigint }, b: { dev: bigint; ino: bigint }) {
  return a.dev === b.dev && a.ino === b.ino;
}

const fileInfo = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const inode = (file: string) => statSync(file, { bigint: true, throwIfNoEntry: false });

function regularFile(path: string, allowPublishedLink = false) {
  const info = fileInfo(path);
  if (info && (!info.isFile() || info.nlink !== 1n && !allowPublishedLink)) {
    throw new MemoryIndexVerificationError("派生索引路径存在不安全的文件或硬链接");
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
        throw new MemoryIndexVerificationError("派生索引与私有记忆目录路径重叠");
      }
      // Compare ancestor inodes as well as path spellings (case-insensitive volumes).
      const dirInode = inode(canonical);
      if (dirInode) for (let ancestor = dirname(path); ; ancestor = dirname(ancestor)) {
        const actual = inode(ancestor);
        if (actual && sameFile(dirInode, actual)) throw new MemoryIndexVerificationError("派生索引位于私有记忆目录别名下");
        if (dirname(ancestor) === ancestor) break;
      }
    }
    for (const file of files) {
      const canonical = canonicalPath(file);
      const protectedInfo = info && inode(file);
      if (pathInside(file, path) || pathInside(canonical, path) ||
          (info && protectedInfo && sameFile(info, protectedInfo))) {
        throw new MemoryIndexVerificationError("派生索引路径与主库或私有数据路径冲突");
      }
    }
  }
}

function readOwner(db: DatabaseSync, identity: MemoryIdentity) {
  let owner;
  try {
    owner = db.prepare("SELECT schema_kind, owner_db_uuid, owner_db_realpath FROM windrose_memory_index_meta").all();
  } catch (cause) {
    if (isCorrupt(cause)) throw cause;
    const message = "无法读取现有文件的 Windrose 派生索引所有权标记";
    if (sqliteCode(cause) === 1 || sqliteCode(cause) === 26) throw new MemoryIndexVerificationError(message, { cause });
    throw new MemoryIndexOpenError(message, reopenable(cause) ? "reopen" : undefined, { cause });
  }
  if (owner.length !== 1 || owner[0].schema_kind !== schemaKind || owner[0].owner_db_uuid !== identity.dbUuid ||
      typeof owner[0].owner_db_realpath !== "string") {
    throw new MemoryIndexVerificationError("现有派生索引归属与当前主库不匹配");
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

function verifyBaseOwner(target: string, identity: MemoryIdentity) {
  const db = new DatabaseSync(pathToFileURL(target).href + "?immutable=1", { readOnly: true });
  try { readOwner(db, identity); } finally { db.close(); }
}

function assertSameSource(expected: BigIntStats | undefined, current: BigIntStats | undefined) {
  if (!expected && !current) return;
  if (!expected || !current || !current.isFile() || current.nlink !== 1n || !sameFile(expected, current) ||
      expected.size !== current.size || expected.ctimeNs !== current.ctimeNs || expected.mtimeNs !== current.mtimeNs) {
    throw new Error("恢复期间派生索引文件已变化");
  }
}

function archiveSource(source: string, destination: string, expected: BigIntStats) {
  const input = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assertSameSource(expected, fstatSync(input, { bigint: true }));
    const output = openSync(destination, "wx", 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      let remaining = expected.size;
      while (remaining > 0) {
        const bytes = readSync(input, buffer, 0, Number(remaining < 65536n ? remaining : 65536n), null);
        if (!bytes) throw new Error("备份时派生索引文件提前结束");
        for (let offset = 0; offset < bytes;) {
          const written = writeSync(output, buffer, offset, bytes - offset);
          if (!written) throw new Error("无法完成派生索引备份写入");
          offset += written;
        }
        remaining -= BigInt(bytes);
      }
      assertSameSource(expected, fstatSync(input, { bigint: true }));
      fsyncSync(output);
    } finally { closeSync(output); }
  } finally { closeSync(input); }
}

function recoveryBackupRoot(config: EffectiveMemoryConfig, privatePaths: string[]) {
  const parent = canonicalPath(dirname(config.backupsPath));
  const root = join(parent, basename(config.backupsPath));
  const privateRoots = [config.root, ...privatePaths].map(canonicalPath);
  if (privateRoots.some(path => pathInside(path, root) || pathInside(root, path))) {
    throw new Error("派生索引备份目录与其他私有路径重叠");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = fileInfo(root);
  const uid = process.getuid?.();
  if (!info?.isDirectory() || uid !== undefined && info.uid !== BigInt(uid) ||
      process.platform !== "win32" && (info.mode & 0o022n) !== 0n) {
    throw new Error("派生索引备份目录不安全");
  }
  return root;
}

function verifyWalIndex(db: DatabaseSync, identity: MemoryIdentity) {
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") {
    throw new MemoryIndexVerificationError("无法确认派生索引的 WAL 日志模式");
  }
  readOwner(db, identity);
}

function repairFromWal(target: string, config: EffectiveMemoryConfig, identity: MemoryIdentity, privatePaths: string[],
  files: readonly (BigIntStats | undefined)[]) {
  const root = recoveryBackupRoot(config, privatePaths);
  const backup = mkdtempSync(join(root, "index-recovery-"));
  const archive = join(backup, tempFile);
  let retained = false;
  try {
    sqliteSidecars.forEach((suffix, index) => {
      const expected = files[index];
      if (expected) archiveSource(target + suffix, archive + suffix, expected);
    });

    // Replay only a disposable copy until we have verified the old index's ownership and integrity.
    const probe = mkdtempSync(join(backup, "probe-"));
    try {
      const copy = join(probe, tempFile);
      for (const suffix of ["", "-wal"]) copyFileSync(archive + suffix, copy + suffix, constants.COPYFILE_EXCL);
      const db = new DatabaseSync(copy, { readOnly: true });
      try {
        verifyWalIndex(db, identity);
        if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
          throw new MemoryIndexVerificationError("派生索引和 WAL 合并后未通过完整性检查");
        }
      } catch (cause) {
        if (isCorrupt(cause)) throw new MemoryIndexVerificationError("派生索引和 WAL 合并后仍损坏", { cause });
        throw cause;
      } finally { db.close(); }
    } finally { rmSync(probe, { recursive: true, force: true }); }
    syncDirectory(backup);
    syncDirectory(root);
    syncDirectory(dirname(root));

    assertIsolatedPath(target, config, privatePaths);
    sqliteSidecars.forEach((suffix, index) => assertSameSource(files[index], regularFile(target + suffix)));
    retained = true;
    const reader = new DatabaseSync(target, { readOnly: true });
    try {
      function assertLiveWalPair() {
        assertSameSource(files[0], regularFile(target));
        assertSameSource(files[1], regularFile(target + "-wal"));
        assertSameSource(undefined, regularFile(target + "-journal"));
      }
      verifyWalIndex(reader, identity);
      assertLiveWalPair();
      // Keep a read-only connection while validating the writer so closing it after an error
      // cannot trigger SQLite's automatic last-connection checkpoint.
      const db = new DatabaseSync(target);
      try {
        verifyWalIndex(db, identity);
        assertLiveWalPair();
        const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (checkpoint?.busy !== 0 || checkpoint.log !== 0 || checkpoint.checkpointed !== 0) {
          throw new Error("无法完整整理派生索引的 WAL");
        }
      } finally { db.close(); }
    } finally { reader.close(); }

    verifyBaseOwner(target, identity);
    return basename(backup);
  } finally {
    if (!retained) rmSync(backup, { recursive: true, force: true });
  }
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

type OpenedMemoryIndex = { db: DatabaseSync; validate: () => void; close: () => void; backupName?: string };

export function openMemoryIndex(config: EffectiveMemoryConfig, identity: MemoryIdentity, privatePaths: string[] = [],
  { recover = false }: { recover?: boolean } = {}): OpenedMemoryIndex {
  try {
    return openIndex(config, identity, privatePaths, recover);
  } catch (cause) {
    if (cause instanceof MemoryIndexOpenError) throw cause;
    throw new MemoryIndexOpenError(cause instanceof Error ? cause.message : "无法打开派生索引",
      reopenable(cause) ? "reopen" : undefined, { cause });
  }
}

function openIndex(config: EffectiveMemoryConfig, identity: MemoryIdentity, privatePaths: string[], recover: boolean): OpenedMemoryIndex {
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
      if (sidecars.some(Boolean)) throw new MemoryIndexVerificationError("派生索引目标缺失且存在 SQLite 边车文件");
      publishIndex(target, identity, currentMainPath);
    }
    const expected = regularFile(target)!;
    let backupName: string | undefined;
    // Ownership is initialized in the base file before WAL. Immutable validation cannot
    // replay or create foreign sidecars while inspecting an unowned path.
    try {
      verifyBaseOwner(target, identity);
    } catch (cause) {
      if (!isCorrupt(cause)) throw cause;
      const [wal, , journal] = sidecars;
      const canRecover = wal !== undefined && wal.size > 32n && !journal;
      if (!canRecover) throw new MemoryIndexVerificationError("派生索引基文件损坏", { cause });
      if (!recover) throw new MemoryIndexOpenError("派生索引基文件损坏", "rebuild", { cause });
      backupName = repairFromWal(target, config, identity, privatePaths, [expected, ...sidecars]);
    }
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
      verifyBaseOwner(target, identity);
      readOwner(connection, identity);
    };
    return { db: connection, validate, close: () => { try { connection.close(); } finally { release(); } }, backupName };
  } catch (error) {
    try { db?.close(); } finally { release(); }
    throw error;
  }
}
