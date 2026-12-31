import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../server/request-error.ts";
import { writeTransaction } from "../server/storage/sqlite.ts";
import { contentHash } from "./fs-store.ts";
import { buildProjectIndex } from "./index-builder.ts";
import { memoryLocation } from "./markdown-store.ts";
import { checkProjectIdentity } from "./project-key.ts";
import { atomicText, checkedPath, readText, removeText, withRootOwner, type WriteIdentity } from "./root-owner.ts";
import type { ProjectIdentity } from "./types.ts";

export type ChangeActor = "consolidator" | "pa" | "user" | "revert";
/** `expectedEtag` is the hash the change was based on; null means the file did not exist. */
export type MemoryChange = { path: string; content: string | null; expectedEtag?: string | null };
type ChangedFile = { path: string; beforeContent: string | null; afterContent: string | null };
type ChangeRow = { id: string; created_at: string; actor: ChangeActor; project_key: string | null; summary: string; files_json: string };
export type MemoryTarget = { db: DatabaseSync; root: string; identity: WriteIdentity };

const retained = 100;

export class MemoryFileChanged extends RequestError {
  constructor() { super(409, "记忆文件已被修改，请重新读取后再保存", "MEMORY_FILE_CHANGED"); }
}

function put(root: string, path: string, content: string | null) {
  const filename = checkedPath(root, path, content !== null);
  if (content === null) removeText(filename);
  else atomicText(filename, content);
}

function rebuildIndexes(root: string, paths: string[]) {
  for (const key of new Set(paths.flatMap(path => memoryLocation(path)?.projectKey ?? []))) {
    put(root, `projects/${key}/INDEX.md`, buildProjectIndex(root, key) || null);
  }
}

/** Writes files, rebuilds INDEX.md and records the change. `settle` commits with the record. */
export function commitMemory({ db, root, identity }: MemoryTarget, input: {
  actor: ChangeActor; summary: string; changes: MemoryChange[]; project?: ProjectIdentity; projectKey?: string;
}, settle?: () => void) {
  return withRootOwner(root, identity, canonical => {
    const files = input.changes.map(({ path, content, expectedEtag }): ChangedFile => {
      const location = memoryLocation(path);
      if (!location || location.kind === "index") throw new RequestError(422, "不支持写入此记忆文件", "MEMORY_PATH_INVALID");
      if (location.kind === "user" && (input.actor === "consolidator" || input.actor === "pa")) {
        throw new RequestError(403, "USER.md 仅能由用户修改", "MEMORY_USER_RULES_PROTECTED");
      }
      const before = readText(checkedPath(canonical, path)) ?? null;
      if (expectedEtag !== undefined && (before === null ? null : contentHash(before)) !== expectedEtag) throw new MemoryFileChanged();
      return { path, beforeContent: before, afterContent: content };
    }).filter(file => file.beforeContent !== file.afterContent);
    const id = randomUUID();
    const record = () => {
      if (files.length) {
        db.prepare("INSERT INTO memory_changelog VALUES (?, ?, ?, ?, ?, ?)").run(id, new Date().toISOString(), input.actor,
          input.project?.key ?? input.projectKey ?? null, input.summary, JSON.stringify(files));
        db.prepare(`DELETE FROM memory_changelog WHERE rowid NOT IN
          (SELECT rowid FROM memory_changelog ORDER BY rowid DESC LIMIT ?)`).run(retained);
      }
      settle?.();
    };
    if (input.project) {
      const { exists, valid, warning } = checkProjectIdentity(canonical, input.project);
      if (!valid) throw new RequestError(409, warning ?? "项目记忆身份冲突", "MEMORY_PROJECT_MISMATCH");
      if (!exists && files.some(file => memoryLocation(file.path)?.projectKey)) {
        put(canonical, `projects/${input.project.key}/project.meta.json`, JSON.stringify(input.project.metadata, null, 2) + "\n");
      }
    }
    const paths = files.map(file => file.path);
    try {
      for (const file of files) put(canonical, file.path, file.afterContent);
      rebuildIndexes(canonical, paths);
      if (db.isTransaction) record();
      else writeTransaction(db, record);
    } catch (error) {
      // The files are the source of truth, so an unrecorded change must not remain on disk.
      for (const file of files) put(canonical, file.path, file.beforeContent);
      rebuildIndexes(canonical, paths);
      throw error;
    }
    return files.length ? { id } : undefined;
  });
}

const fileKey = "json_extract(f.value, '$.path')";
const listed = 30;

/** The projects behind the rows `listChanges` returns, without loading file contents. */
export function listedProjectKeys(db: DatabaseSync) {
  const rows = db.prepare("SELECT project_key FROM memory_changelog ORDER BY rowid DESC LIMIT ?").all(listed) as Pick<ChangeRow, "project_key">[];
  return new Set(rows.flatMap(row => row.project_key ?? []));
}

export function listChanges(db: DatabaseSync, limit = listed) {
  const rows = db.prepare("SELECT * FROM memory_changelog ORDER BY rowid DESC LIMIT ?").all(limit) as ChangeRow[];
  const laterCount = db.prepare(`SELECT count(DISTINCT later.rowid) AS count FROM memory_changelog later, json_each(later.files_json) f
    WHERE later.rowid > (SELECT rowid FROM memory_changelog WHERE id = ?1) AND ${fileKey} IN
      (SELECT ${fileKey} FROM memory_changelog own, json_each(own.files_json) f WHERE own.id = ?1)`);
  return rows.map(row => ({ id: row.id, createdAt: row.created_at, actor: row.actor, projectKey: row.project_key, summary: row.summary,
    files: JSON.parse(row.files_json) as ChangedFile[], laterChanges: Number(laterCount.get(row.id)!.count) }));
}

export function revertChange(target: MemoryTarget, id: string) {
  const row = target.db.prepare("SELECT * FROM memory_changelog WHERE id = ?").get(id) as ChangeRow | undefined;
  if (!row) throw new RequestError(404, "找不到此变更记录", "MEMORY_CHANGE_MISSING");
  const files = JSON.parse(row.files_json) as ChangedFile[];
  return commitMemory(target, { actor: "revert", projectKey: row.project_key ?? undefined, summary: `撤回：${row.summary}`,
    changes: files.map(file => ({ path: file.path, content: file.beforeContent })) });
}
