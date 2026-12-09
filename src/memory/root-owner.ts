import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { acquireProcessLock } from "../process-lock.ts";
import { RequestError } from "../server/request-error.ts";
import { readGit } from "./fs-store.ts";

export type WriteIdentity = { dbUuid: string; workstationUuid: string };
type RootOwnership = WriteIdentity & { rootUuid: string };
type DirectoryProof = { dev: string; ino: string; birthtimeNs: string };
export type MemoryRootProof = DirectoryProof & { rootUuid?: string };

function filePath(root: string, path: string, createParents: boolean, syncParents = false): string {
  const parts = path.split("/");
  if (!path || isAbsolute(path) || parts.some(part => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part))) {
    throw new RequestError(422, "记忆文件路径无效", "MEMORY_PATH_INVALID");
  }
  let filename = root;
  for (const part of parts.slice(0, -1)) {
    filename = resolve(filename, part);
    let info = lstatSync(filename, { throwIfNoEntry: false });
    if (!info && createParents) {
      mkdirSync(filename, { mode: 0o700 });
      if (syncParents) syncDir(dirname(filename));
      info = lstatSync(filename);
    }
    if (info && !info.isDirectory()) throw new RequestError(422, "记忆路径包含非目录或别名", "MEMORY_PATH_INVALID");
  }
  return resolve(filename, parts.at(-1)!);
}

export function checkedPath(root: string, path: string, createParents = false): string {
  const filename = filePath(root, path, createParents);
  regularFile(filename);
  return filename;
}

function regularFile(filename: string) {
  const info = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1n)) {
    throw new RequestError(422, "记忆文件必须为单链接普通文件", "MEMORY_PATH_INVALID");
  }
  return info;
}

export function readBytes(filename: string, maxBytes = 16 * 1024 * 1024): string | undefined {
  const expected = regularFile(filename);
  if (!expected) return undefined;
  if (expected.size > BigInt(maxBytes)) throw new RequestError(413, "记忆文件超过大小上限", "MEMORY_FILE_LIMIT");
  const descriptor = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (before.dev !== expected.dev || before.ino !== expected.ino || before.nlink !== 1n) {
      throw new RequestError(422, "读取期间记忆文件已变化", "MEMORY_PATH_INVALID");
    }
    const buffer = readFileSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size ||
        after.nlink !== 1n || buffer.length > maxBytes) {
      throw new RequestError(422, "读取期间记忆文件已变化", "MEMORY_PATH_INVALID");
    }
    try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer); }
    catch { throw new RequestError(422, "记忆文件包含无效 UTF-8", "MEMORY_CONTENT_INVALID"); }
  } finally { closeSync(descriptor); }
}

function syncDir(path: string) {
  if (process.platform === "win32") return;
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

export function atomicText(filename: string, content: string, verify?: () => void) {
  const temporary = resolve(dirname(filename), `.windrose-write-${randomUUID()}.tmp`);
  const descriptor = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(descriptor, content, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    regularFile(filename);
    verify?.();
    renameSync(temporary, filename);
    syncDir(dirname(filename));
  } finally {
    try { unlinkSync(temporary); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

export class AtomicCreateConflict extends Error {}

const rejectedLinks = new Set(["EEXIST", "ENOTSUP", "EXDEV", "EPERM", "EACCES"]);

function unlinkStaging(staging: string) {
  unlinkSync(staging);
  syncDir(dirname(staging));
}

export function atomicCreateText(root: string, stagingPath: string, path: string, content: string) {
  const staging = filePath(root, stagingPath, true, true);
  const filename = filePath(root, path, true, true);
  const descriptor = openSync(staging, "wx", 0o600);
  let safeToClean = true;
  try {
    try {
      writeFileSync(descriptor, content, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    syncDir(dirname(staging));
    safeToClean = false;
    try {
      linkSync(staging, filename);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (!code || !rejectedLinks.has(code)) throw error;
      throw new AtomicCreateConflict(code, { cause: error });
    }
    syncDir(dirname(filename));
    safeToClean = true;
  } finally {
    if (safeToClean) unlinkStaging(staging);
  }
}

// The intent owns the private staging name. Reconciliation never creates a public name.
export function reconcileCreateStaging(root: string, stagingPath: string, path: string, recordOccupiedTarget: () => void) {
  const staging = filePath(root, stagingPath, false);
  const stored = lstatSync(staging, { bigint: true, throwIfNoEntry: false });
  if (!stored) return;
  const filename = filePath(root, path, false);
  const target = lstatSync(filename, { bigint: true, throwIfNoEntry: false });
  const published = target?.isFile() && stored.dev === target.dev && stored.ino === target.ino;
  if (!stored.isFile() || stored.nlink !== (published ? 2n : 1n)) {
    throw new RequestError(422, "记忆暂存文件具有意外的链接", "MEMORY_PATH_INVALID");
  }
  if (published) syncDir(dirname(filename));
  else if (target) recordOccupiedTarget();
  unlinkStaging(staging);
}

export function removeText(filename: string) {
  if (!regularFile(filename)) return;
  unlinkSync(filename);
  syncDir(dirname(filename));
}

export function memoryEntryExists(root: string, path: string) {
  return lstatSync(filePath(root, path, false), { throwIfNoEntry: false }) !== undefined;
}

export function moveInboxRemoval(root: string, source: string, receipt: string, verify: () => boolean) {
  const filename = filePath(root, source, false);
  const privateFile = filePath(root, receipt, true);
  // Retry the parent sync even if a previous attempt already created the directory.
  syncDir(dirname(dirname(privateFile)));
  if (!verify()) return false;
  try { renameSync(filename, privateFile); }
  catch (error) {
    if (["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  return true;
}

export function syncInboxRemoval(root: string, source: string, receipt: string) {
  syncDir(dirname(filePath(root, receipt, false)));
  const directory = dirname(filePath(root, source, false));
  try { syncDir(directory); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || directory !== resolve(root, "inbox") ||
        lstatSync(directory, { throwIfNoEntry: false })) throw error;
    // A checkout can remove the empty Inbox. Sync its absence without recreating it.
    syncDir(root);
  }
}

function git(root: string, args: string[]) {
  const result = readGit(root, args);
  if (result.status !== 0) throw new RequestError(409, "无法读取记忆仓库的 Git 本地状态", "MEMORY_OWNER_INVALID");
  return result.stdout.trim();
}

function gitExclude(root: string) {
  if (!lstatSync(resolve(root, ".git"), { throwIfNoEntry: false })) return;
  if (git(root, ["ls-files", "--", ".windrose-local", ":(glob)**/.windrose-write-*.tmp"])) {
    throw new RequestError(409, "请先停止 Git 跟踪 .windrose-local", "MEMORY_OWNER_TRACKED");
  }
  const filename = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  const gitDirectory = realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  if (resolve(filename) !== resolve(gitDirectory, "info", "exclude")) {
    throw new RequestError(409, "无法确认 Git 本地忽略文件", "MEMORY_OWNER_INVALID");
  }
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  if (realpathSync(dirname(filename)) !== dirname(filename)) {
    throw new RequestError(409, "Git 本地忽略目录使用文件别名", "MEMORY_OWNER_INVALID");
  }
  const previous = readBytes(filename) ?? "";
  const missing = ["/.windrose-local/", ".windrose-write-*.tmp"].filter(line => !previous.split(/\r?\n/).includes(line));
  if (!missing.length) return;
  atomicText(filename, `${previous}${previous && !previous.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, () => {
    if ((readBytes(filename) ?? "") !== previous) throw new RequestError(409, "Git 本地忽略文件已变化", "MEMORY_OWNER_INVALID");
  });
}

export function rootOwner(root: string) {
  const info = lstatSync(root, { throwIfNoEntry: false });
  if (!info) return undefined;
  const canonical = realpathSync(root);
  const owner = readBytes(checkedPath(canonical, ".windrose-local/owner.json"));
  if (owner === undefined) return undefined;
  let value: RootOwnership;
  try { value = JSON.parse(owner); }
  catch { throw new RequestError(409, "记忆根所有权记录损坏", "MEMORY_OWNER_INVALID"); }
  if (!uuidV4(value?.dbUuid) || !uuidV4(value?.workstationUuid) || !uuidV4(value?.rootUuid)) {
    throw new RequestError(409, "记忆根所有权记录损坏", "MEMORY_OWNER_INVALID");
  }
  return value;
}

export function uuidV4(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function physicalDirectory(root: string): DirectoryProof | undefined {
  const stat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isDirectory()) throw new RequestError(409, "无法确认记忆根目录", "MEMORY_OWNER_INVALID");
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}

function samePhysicalDirectory(left: DirectoryProof | undefined, right: DirectoryProof) {
  return Boolean(left && left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs);
}

export function memoryRootProof(root: string): MemoryRootProof | undefined {
  if (!lstatSync(root, { throwIfNoEntry: false })) return undefined;
  const canonical = realpathSync(root);
  const proof = physicalDirectory(canonical);
  if (!proof) return undefined;
  const owner = rootOwner(canonical);
  if (!samePhysicalDirectory(physicalDirectory(canonical), proof)) throw rootMismatch();
  return owner ? { ...proof, rootUuid: owner.rootUuid } : proof;
}

export function matchesMemoryRootProof(root: string, expected: MemoryRootProof) {
  const actual = memoryRootProof(root);
  return Boolean(actual && actual.rootUuid === expected.rootUuid && samePhysicalDirectory(actual, expected));
}

function withRootWriteLock<T>(root: string, action: (canonical: string, owner: RootOwnership | undefined) => T) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(root);
  const lock = checkedPath(canonical, ".windrose-local/write-lock.sqlite", true);
  for (const suffix of ["-journal", "-wal", "-shm"]) regularFile(lock + suffix);
  const release = acquireProcessLock(lock, "记忆根正在处理另一笔写入");
  try {
    return action(canonical, rootOwner(canonical));
  } finally {
    release();
  }
}

function checkOwner(owner: RootOwnership | undefined, identity: WriteIdentity | undefined) {
  if (owner && (!identity || owner.dbUuid !== identity.dbUuid || owner.workstationUuid !== identity.workstationUuid)) {
    throw new RequestError(409, "此记忆根归属其他主库，请使用只读模式", "MEMORY_OWNER_MISMATCH");
  }
}

function rootMismatch() {
  return new RequestError(409, "原操作对应的记忆根身份已变化", "MEMORY_OWNER_MISMATCH");
}

export function withRootOwner<T>(root: string, identity: WriteIdentity, action: (canonical: string, rootUuid: string) => T,
  expected?: string | MemoryRootProof) {
  if (expected !== undefined && (typeof expected === "string"
    ? rootOwner(root)?.rootUuid !== expected : !matchesMemoryRootProof(root, expected))) throw rootMismatch();
  return withRootWriteLock(root, (canonical, owner) => {
    checkOwner(owner, identity);
    if (expected !== undefined && (typeof expected === "string" ? owner?.rootUuid !== expected :
      owner?.rootUuid !== expected.rootUuid || !samePhysicalDirectory(physicalDirectory(canonical), expected))) {
      throw rootMismatch();
    }
    gitExclude(canonical);
    const ownership = owner ?? { ...identity, rootUuid: randomUUID() };
    if (!owner) atomicText(checkedPath(canonical, ".windrose-local/owner.json"), JSON.stringify(ownership) + "\n");
    return action(canonical, ownership.rootUuid);
  });
}

export function withScaffoldRoot<T>(root: string, identity: WriteIdentity | undefined, action: (canonical: string) => T) {
  return withRootWriteLock(root, (canonical, owner) => {
    checkOwner(owner, identity);
    gitExclude(canonical);
    return action(canonical);
  });
}

export function ensureBackupRoot(root: string, backupRoot: string, dbUuid: string) {
  const canonicalRoot = realpathSync(root);
  const intended = resolve(backupRoot, dbUuid);
  let ancestor = intended;
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const canonical = resolve(realpathSync(ancestor), intended.slice(ancestor.length).replace(/^[/\\]+/, ""));
  if (canonical === canonicalRoot || canonical.startsWith(canonicalRoot + sep)) {
    throw new RequestError(409, "记忆备份目录必须位于同步根之外", "MEMORY_BACKUP_INVALID");
  }
  mkdirSync(canonical, { recursive: true, mode: 0o700 });
  return canonical;
}
