import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync,
  readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { acquireProcessLock } from "../process-lock.ts";
import { RequestError } from "../server/request-error.ts";
import { readGit } from "./fs-store.ts";
import { isUuid4 } from "./project-key.ts";

export type WriteIdentity = { dbUuid: string; workstationUuid: string };

function regularFile(filename: string) {
  const info = lstatSync(filename, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) {
    throw new RequestError(422, "记忆文件必须为单链接普通文件", "MEMORY_PATH_INVALID");
  }
  return info;
}

export function checkedPath(root: string, path: string, createParents = false): string {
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
      info = lstatSync(filename);
    }
    if (info && !info.isDirectory()) throw new RequestError(422, "记忆路径包含非目录或别名", "MEMORY_PATH_INVALID");
  }
  filename = resolve(filename, parts.at(-1)!);
  regularFile(filename);
  return filename;
}

export function readText(filename: string): string | undefined {
  return regularFile(filename) && readFileSync(filename, "utf8");
}

function syncDir(path: string) {
  if (process.platform === "win32") return;
  const descriptor = openSync(path, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

export function atomicText(filename: string, content: string) {
  const temporary = resolve(dirname(filename), `.windrose-write-${randomUUID()}.tmp`);
  try {
    const descriptor = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(descriptor, content, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, filename);
    syncDir(dirname(filename));
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The rename may already have consumed it. */ }
    throw error;
  }
}

export function removeText(filename: string) {
  if (!regularFile(filename)) return;
  unlinkSync(filename);
  syncDir(dirname(filename));
}

function git(root: string, args: string[]) {
  const result = readGit(root, args);
  if (result.status !== 0) throw new RequestError(409, "无法读取记忆仓库的 Git 本地状态", "MEMORY_OWNER_INVALID");
  return result.stdout.trim();
}

/** Owner and lock files are local to one workstation and must not be synced with the memory repository. */
function gitExclude(root: string) {
  if (!lstatSync(resolve(root, ".git"), { throwIfNoEntry: false })) return;
  if (git(root, ["ls-files", "--", ".windrose-local"])) {
    throw new RequestError(409, "请先停止 Git 跟踪 .windrose-local", "MEMORY_OWNER_TRACKED");
  }
  const filename = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const previous = readText(filename) ?? "";
  const missing = ["/.windrose-local/", ".windrose-write-*.tmp"].filter(line => !previous.split(/\r?\n/).includes(line));
  if (!missing.length) return;
  atomicText(filename, `${previous}${previous && !previous.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
}

export function rootOwner(root: string): WriteIdentity | undefined {
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  const owner = readText(checkedPath(realpathSync(root), ".windrose-local/owner.json"));
  if (owner === undefined) return;
  let value: WriteIdentity | undefined;
  try { value = JSON.parse(owner); } catch { /* Reported below. */ }
  if (!isUuid4(value?.dbUuid) || !isUuid4(value?.workstationUuid)) {
    throw new RequestError(409, "记忆根所有权记录损坏", "MEMORY_OWNER_INVALID");
  }
  return value;
}

/** Two writable workstations would each apply their own cursor and changelog, so a root belongs to one database. */
function withRootLock<T>(root: string, identity: WriteIdentity | undefined,
  action: (canonical: string, owner: WriteIdentity | undefined) => T) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const canonical = realpathSync(root);
  const release = acquireProcessLock(checkedPath(canonical, ".windrose-local/write-lock.sqlite", true), "记忆根正在处理另一笔写入");
  try {
    const owner = rootOwner(canonical);
    if (owner && (owner.dbUuid !== identity?.dbUuid || owner.workstationUuid !== identity.workstationUuid)) {
      throw new RequestError(409, "此记忆根归属其他主库，请使用只读模式", "MEMORY_OWNER_MISMATCH");
    }
    gitExclude(canonical);
    return action(canonical, owner);
  } finally {
    release();
  }
}

export function withRootOwner<T>(root: string, identity: WriteIdentity, action: (canonical: string) => T) {
  return withRootLock(root, identity, (canonical, owner) => {
    if (!owner) {
      const { dbUuid, workstationUuid } = identity;
      atomicText(checkedPath(canonical, ".windrose-local/owner.json"), JSON.stringify({ dbUuid, workstationUuid }) + "\n");
    }
    return action(canonical);
  });
}

export function withScaffoldRoot<T>(root: string, identity: WriteIdentity | undefined, action: (canonical: string) => T) {
  return withRootLock(root, identity, action);
}

export function ensureBackupRoot(root: string, backupRoot: string) {
  const canonicalRoot = realpathSync(root);
  let ancestor = resolve(backupRoot);
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
  const canonical = resolve(realpathSync(ancestor), resolve(backupRoot).slice(ancestor.length).replace(/^[/\\]+/, ""));
  if (canonical === canonicalRoot || canonical.startsWith(canonicalRoot + sep)) {
    throw new RequestError(409, "记忆备份目录必须位于记忆根之外", "MEMORY_BACKUP_INVALID");
  }
  mkdirSync(canonical, { recursive: true, mode: 0o700 });
  return canonical;
}
