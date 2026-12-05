import { lstatSync, realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { serviceConfigPath } from "../src/config-path.ts";
import { isValidSourceRange, type SourceRange } from "../src/handoff.ts";
import { effectiveMemoryConfig, type MemoryConfig } from "../src/memory/config.ts";
import { contentHash, memoryRootPath } from "../src/memory/fs-store.ts";
import { inventoryLegacyMemory, planLegacyMigration, type LegacyClaim, type LegacyMigrationContext } from "../src/memory/legacy-migration.ts";
import { validEvidenceRef } from "../src/memory/markdown-store.ts";
import { getProjectIdentity, isProjectKey } from "../src/memory/project-key.ts";
import { matchesMemoryRootProof, memoryRootProof, rootOwner, uuidV4, withRootOwner,
  type MemoryRootProof, type WriteIdentity } from "../src/memory/root-owner.ts";
import { inspectMemoryWrite, legacyMigrationOperation as operation, MemoryWriteIntents, requestDigest } from "../src/memory/write-intent.ts";
import { acquireProcessLock } from "../src/process-lock.ts";
import { registeredProjects, requireActiveProject } from "../src/server/project-management.ts";
import { loadConfig, type ServiceConfig } from "../src/server/service-config.ts";
import { readProjectRegistrations } from "../src/server/store.ts";

const actor = "owner";
const fallbackWorkstationUuid = "00000000-0000-4000-8000-000000000000";
const usage = `pnpm run memory:migrate-legacy [--] list
pnpm run memory:migrate-legacy [--] preview --source <旧项目键> --project <项目 ID> --entry <条目> [--entry <条目> ...]
pnpm run memory:migrate-legacy [--] apply --source <旧项目键> --project <项目 ID> --entry <条目> [--entry <条目> ...] --confirm <预览摘要>`;

type Selection = Parameters<typeof planLegacyMigration>[1];
type MigrationConfig = ReturnType<typeof effectiveMemoryConfig>;

function commandLine(args: string[]) {
  const { values, positionals } = parseArgs({ args: args[0] === "--" ? args.slice(1) : args, allowPositionals: true,
    options: { source: { type: "string" }, project: { type: "string" }, entry: { type: "string", multiple: true },
      confirm: { type: "string" }, help: { type: "boolean", short: "h" } } });
  if (values.help) return { action: "help" } as const;
  const [action = "list"] = positionals;
  if (positionals.length > 1 || !["list", "preview", "apply"].includes(action)) throw new Error(usage);
  if (action === "list") {
    if (Object.keys(values).length) throw new Error(usage);
    return { action } as const;
  }
  if (!values.source || !values.project || !values.entry?.length ||
      (action === "apply" ? !/^[a-f0-9]{64}$/u.test(values.confirm ?? "") : values.confirm !== undefined)) {
    throw new Error(usage);
  }
  const selection: Selection = { sourceKey: values.source, projectId: values.project, entries: [...values.entry].sort() };
  return action === "apply" ? { action, selection, confirmation: values.confirm! } as const :
    { action: "preview", selection } as const;
}

function regularFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw new Error("主库及其边车必须是单链接普通文件");
  return stat;
}

function existingDatabase(path: string) {
  if (path === ":memory:" || !lstatSync(path, { throwIfNoEntry: false })) return;
  const canonical = realpathSync(path);
  if (!regularFile(canonical)) throw new Error("无法确认任务主库文件");
  return canonical;
}

class UnstableDatabase extends Error {}

function immutableSignature(path: string) {
  const main = regularFile(path);
  if (!main) throw new UnstableDatabase("无法确认任务主库，请重新预览");
  // Opening a WAL database normally from a read-only connection may still create -wal and -shm.
  // The immutable URI avoids these writes but cannot observe pages in an uncheckpointed WAL.
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = regularFile(path + suffix);
    if (sidecar && sidecar.size > 0n) {
      throw new UnstableDatabase("主库存在未归并的 WAL 或日志，请正常停止工作机服务后重新预览");
    }
  }
  return [main.dev, main.ino, main.ctimeNs, main.mtimeNs, main.size].join(":");
}

function withReadOnlyDatabase<T>(path: string, action: (db: DatabaseSync) => T) {
  const before = immutableSignature(path);
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  const db = new DatabaseSync(uri, { readOnly: true });
  try { return action(db); }
  finally {
    db.close();
    if (immutableSignature(path) !== before) throw new UnstableDatabase("读取期间主库已变化，请重新预览");
  }
}

function hasTable(db: DatabaseSync, table: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));
}

function readIdentity(db: DatabaseSync): WriteIdentity | undefined {
  if (!hasTable(db, "workstation_identity")) return;
  const identity = db.prepare(`SELECT db_uuid AS dbUuid, workstation_uuid AS workstationUuid
    FROM workstation_identity WHERE singleton = 1`).get();
  if (uuidV4(identity?.dbUuid) && uuidV4(identity?.workstationUuid)) {
    return { dbUuid: identity.dbUuid, workstationUuid: identity.workstationUuid };
  }
}

function evidenceLookup(db: DatabaseSync, identity: WriteIdentity): LegacyMigrationContext["evidenceBatch"] {
  if (!["results", "assignments", "tasks"].every(table => hasTable(db, table))) return;
  const hasProof = hasTable(db, "result_memory_projects");
  const hasOrigins = hasTable(db, "workstation_evidence_origins");
  function query(byResult: boolean) {
    const counter = byResult ? "last_result_rowid >= r.rowid" : "last_assignment_rowid >= a.rowid";
    const origin = byResult ? "last_result_rowid" : "last_assignment_rowid";
    const issuer = hasOrigins ? `coalesce((SELECT workstation_uuid FROM workstation_evidence_origins WHERE ${counter}
        ORDER BY ${origin}, rowid LIMIT 1), ?)` : "?";
    return db.prepare(`SELECT t.project_id AS projectId, ${hasProof ? "p.project_key" : "NULL"} AS projectKey
        ${byResult ? ", r.text" : ""}, ${issuer} AS workstationUuid
      FROM results r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
      ${hasProof ? "LEFT JOIN result_memory_projects p ON p.result_id = r.id" : ""}
      WHERE a.state = 'succeeded' AND ${byResult ? "r.id = ?" : "t.id = ? AND a.id = ?"}`);
  }
  const assignment = query(false);
  const result = query(true);
  type ResultReference = { ref: string; workstationUuid: string; range: SourceRange };

  function read(statement: typeof result, ...ids: string[]) {
    try { return statement.get(identity.workstationUuid, ...ids); }
    catch { return undefined; }
  }

  function evidenceProject(row: ReturnType<typeof result.get>) {
    if (typeof row?.projectId !== "string") return;
    return { projectId: row.projectId,
      ...(typeof row.projectKey === "string" && isProjectKey(row.projectKey) ? { projectKey: row.projectKey } : {}) };
  }

  return refs => {
    const resolved = new Map<string, NonNullable<ReturnType<typeof evidenceProject>>>();
    const results = new Map<string, ResultReference[]>();
    for (const ref of new Set(refs)) {
      if (!validEvidenceRef(ref)) continue;
      const url = new URL(ref);
      if (!uuidV4(url.hostname)) continue;
      try {
        const parts = url.pathname.slice(1).split("/").map(decodeURIComponent);
        if (parts[0] === "result") {
          const [start, end] = url.hash.slice("#chars=".length).split("-").map(Number);
          const group = results.get(parts[1]) ?? [];
          group.push({ ref, workstationUuid: url.hostname, range: { start, end } });
          results.set(parts[1], group);
        } else {
          const row = read(assignment, parts[1], parts[3]);
          const project = evidenceProject(row);
          if (project && row?.workstationUuid === url.hostname) resolved.set(ref, project);
        }
      } catch { continue; }
    }
    // Only metadata survives each group. Never retain several full result texts.
    for (const [id, group] of results) {
      const row = read(result, id);
      const project = evidenceProject(row);
      if (!project || typeof row?.text !== "string") continue;
      for (const { ref, workstationUuid, range } of group) {
        if (row.workstationUuid === workstationUuid && isValidSourceRange(row.text, range)) resolved.set(ref, project);
      }
    }
    return resolved;
  };
}

function migrationClaims(root: string, db: DatabaseSync, identity: WriteIdentity): LegacyClaim[] {
  const owner = rootOwner(root);
  if (!owner || owner.dbUuid !== identity.dbUuid || owner.workstationUuid !== identity.workstationUuid ||
      !["command_receipts", "memory_write_intents"].every(table => hasTable(db, table))) return [];
  const rows = db.prepare(`WITH claims AS (
      SELECT CASE i.state WHEN 'completed' THEN r.body WHEN 'conflict' THEN json_extract(r.body, '$.retainedMigrationClaims')
        ELSE json_extract(i.plan, '$.receipt.body') END AS body,
        CASE i.state WHEN 'completed' THEN 'completed' WHEN 'conflict' THEN 'retained' ELSE 'inflight' END AS state
      FROM memory_write_intents i LEFT JOIN command_receipts r ON r.actor = i.actor AND r.request_id = i.request_id
      WHERE i.actor = ? AND i.operation = ? AND i.db_uuid = ? AND i.root = ?
        AND (i.state IN ('pending', 'applying', 'needs_review', 'conflict') OR (i.state = 'completed' AND r.status BETWEEN 200 AND 299))
    ) SELECT DISTINCT json_extract(body, '$.sourceKey') AS sourceKey, json_extract(body, '$.targetKey') AS targetKey,
        json_extract(change.value, '$.entry') AS entry, json_extract(change.value, '$.sourceId') AS sourceId,
        json_extract(change.value, '$.stableSourceId') AS stableSourceId, json_extract(change.value, '$.targetId') AS targetId,
        json_extract(change.value, '$.targetPath') AS targetPath, json_extract(change.value, '$.sourceProof.etag') AS sourceEtag,
        json_extract(change.value, '$.sourceProof.dev') AS sourceDev, json_extract(change.value, '$.sourceProof.ino') AS sourceIno, state
      FROM claims, json_each(body, '$.changes') change WHERE change.type = 'object'`)
    .all(actor, operation, identity.dbUuid, owner.rootUuid);
  return rows.flatMap(({ sourceKey, targetKey, entry, state, sourceId, stableSourceId, targetId, targetPath,
    sourceEtag, sourceDev, sourceIno }) => {
    if (typeof sourceKey !== "string" || !sourceKey.startsWith("git~") || !isProjectKey(sourceKey) ||
        typeof targetKey !== "string" || !isProjectKey(targetKey) || typeof entry !== "string" || !entry || entry.length > 512 ||
        state !== "completed" && state !== "retained" && state !== "inflight") return [];
    return [{ sourceKey, targetKey, entry, state,
      ...(typeof sourceId === "string" ? { sourceId } : {}), ...(typeof stableSourceId === "string" ? { stableSourceId } : {}),
      ...(typeof targetId === "string" ? { targetId } : {}), ...(typeof targetPath === "string" ? { targetPath } : {}),
      ...(typeof sourceEtag === "string" && /^[a-f0-9]{64}$/u.test(sourceEtag) &&
          typeof sourceDev === "string" && typeof sourceIno === "string"
        ? { sourceProof: { etag: sourceEtag, dev: sourceDev, ino: sourceIno } } : {}) }];
  });
}

function migrationProjects(config: ServiceConfig, db: DatabaseSync | undefined) {
  const registrations = db && hasTable(db, "project_registrations") &&
    db.prepare("PRAGMA table_info(project_registrations)").all().some(column => column.name === "directory_identity")
    ? readProjectRegistrations(db) : [];
  return registeredProjects(config.projects, registrations);
}

function migrationContext(root: string, config: ServiceConfig, db: DatabaseSync | undefined, identity: WriteIdentity | undefined) {
  const warnings: string[] = [];
  const projects = migrationProjects(config, db);
  const matches = new Map<string, number>();
  for (const { id } of projects) matches.set(id, (matches.get(id) ?? 0) + 1);
  const targets = projects.flatMap(project => {
    if (project.archived) return [];
    try {
      if (matches.get(project.id) !== 1) throw new Error("项目 ID 登记冲突");
      const active = requireActiveProject(projects, project.id);
      const projectIdentity = getProjectIdentity(active, identity?.workstationUuid ?? fallbackWorkstationUuid);
      if (projectIdentity.metadata.kind === "local" && !identity) return [];
      return [{ projectId: active.id, name: active.name, identity: projectIdentity }];
    } catch {
      warnings.push(`无法确认项目 ${project.id} 的当前身份，已从候选中跳过。`);
      return [];
    }
  });
  const context: LegacyMigrationContext = { root, targets };
  if (db && identity) {
    context.evidenceBatch = evidenceLookup(db, identity);
    context.claims = migrationClaims(root, db, identity);
  }
  return { context, warnings };
}

function boundDigest(path: string, root: string, identity: WriteIdentity, proof: MemoryRootProof, digest: string) {
  return contentHash(JSON.stringify(["windrose-legacy-migration-v2", path, root, identity.dbUuid, identity.workstationUuid,
    proof.dev, proof.ino, proof.birthtimeNs, proof.rootUuid ?? null, digest]));
}

function applyMigration(path: string, root: string, config: ServiceConfig, memory: MigrationConfig, selection: Selection,
  confirmation: string) {
  if (!memory.enabled || memory.readOnly) throw new Error("记忆已停用或为只读，无法迁移");
  const lock = path + ".service-lock";
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    if (suffix) regularFile(path + suffix);
    regularFile(lock + suffix);
  }
  const release = acquireProcessLock(lock, "请先停止使用此主库的 Windrose 服务");
  try {
    const uri = pathToFileURL(path);
    uri.searchParams.set("mode", "rw");
    const db = new DatabaseSync(uri);
    try {
      db.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=50");
      const identity = readIdentity(db);
      if (!identity || !["command_receipts", "memory_write_intents", "memory_write_resources", "project_registrations"]
        .every(table => hasTable(db, table))) throw new Error("任务主库未完成当前版本初始化");
      if (memoryRootPath(memory.root) !== root) throw new Error("记忆根已变化，请重新预览");
      const requestId = `${operation}:${confirmation}`;
      const digest = requestDigest(operation, { path, root, identity, selection, confirmation });
      const prior = inspectMemoryWrite(db, actor, requestId, digest);
      const initialRootProof = memoryRootProof(root);
      if (!initialRootProof) throw new Error("无法确认记忆根实体，请重新预览");
      const owner = rootOwner(root);
      if (owner && (owner.workstationUuid !== identity.workstationUuid || owner.dbUuid !== identity.dbUuid)) {
        throw new Error("记忆根归属其他主库，无法迁移");
      }
      if (prior.state === "settled" && prior.receipt.body.rootProof !== undefined) {
        const proof = prior.receipt.body.rootProof as MemoryRootProof;
        if (!uuidV4(proof?.rootUuid) || !matchesMemoryRootProof(root, proof)) {
          throw new Error("原迁移的记忆根实体已变化，无法在当前记忆根核对回执");
        }
        return prior.receipt;
      }
      let expectedRoot: string | MemoryRootProof = initialRootProof;
      if (prior.state !== "unconfirmed") {
        const original = db.prepare(`SELECT root, json_extract(plan, '$.legacyMigrationRoot') AS rootProof
          FROM memory_write_intents WHERE actor = ? AND request_id = ? AND operation = ? AND db_uuid = ?`)
          .get(actor, requestId, operation, identity.dbUuid);
        if (!uuidV4(original?.root) || initialRootProof.rootUuid !== original.root) {
          throw new Error("原迁移的记忆根身份已变化，无法在当前记忆根恢复或核对回执");
        }
        const recordedProof = typeof original.rootProof === "string" ? JSON.parse(original.rootProof) as MemoryRootProof : undefined;
        if (recordedProof && !matchesMemoryRootProof(root, recordedProof)) {
          throw new Error("原迁移的记忆根实体已变化，无法在当前记忆根恢复或核对回执");
        }
        if (prior.state === "settled") return prior.receipt;
        expectedRoot = recordedProof ?? original.root;
      }
      const verifyPlan = () => {
        const latestRoot = memoryRootPath(memory.root);
        if (latestRoot !== root) throw new Error("记忆根已变化，请重新预览");
        const { context } = migrationContext(root, config, db, identity);
        const plan = planLegacyMigration(context, selection);
        if (boundDigest(path, root, identity, initialRootProof, plan.preview.digest) !== confirmation) {
          throw new Error("确认摘要已失效，请重新预览");
        }
        if (plan.preview.conflicts.length) throw new Error(`请先处理预览中的冲突：${plan.preview.conflicts.join("；")}`);
        return plan;
      };
      if (prior.state === "unconfirmed") verifyPlan();
      const intents = new MemoryWriteIntents(db, identity.dbUuid, memory.backupsPath, projectId => {
        const projects = migrationProjects(config, db);
        if (projects.filter(project => project.id === projectId).length !== 1) return undefined;
        return getProjectIdentity(requireActiveProject(projects, projectId), identity.workstationUuid);
      });
      return withRootOwner(root, identity, (canonical, rootUuid) => {
        const rootProof = memoryRootProof(canonical);
        if (!rootProof || rootProof.rootUuid !== rootUuid) throw new Error("无法确认锁内记忆根身份，请重新预览");
        return intents.run(actor, requestId, digest, operation, canonical, rootUuid, () => {
          const { files, guards, preview, recovery } = verifyPlan();
          return {
            files, guards, priorScopesVerified: true, legacyMigration: recovery, legacyMigrationRoot: rootProof,
            resources: files.map(file => file.path),
            receipt: { status: 200, body: { ...preview, requestId, digest: confirmation, rootProof, applied: files.map(file => file.path) } },
          };
        }, rootProof);
      }, expectedRoot);
    } finally { db.close(); }
  } finally { release(); }
}

function run() {
  const command = commandLine(process.argv.slice(2));
  if (command.action === "help") { console.log(usage); return; }
  const config = loadConfig(serviceConfigPath());
  const memory = effectiveMemoryConfig(config.memory as MemoryConfig, config.databasePath);
  const root = memoryRootPath(memory.root);
  const path = existingDatabase(config.databasePath);

  if (command.action === "list") {
    const list = (db?: DatabaseSync, extraWarning?: string) => {
      const identity = db && readIdentity(db);
      const { context, warnings } = migrationContext(root, config, db, identity);
      if (extraWarning) warnings.unshift(extraWarning);
      else if (!identity) warnings.unshift("未找到已初始化的主库工作机身份，候选仅供核对。");
      return { inventory: inventoryLegacyMemory(context), warnings };
    };
    let result;
    try { result = path ? withReadOnlyDatabase(path, list) : list(); }
    catch (error) {
      if (!(error instanceof UnstableDatabase)) throw error;
      result = list(undefined, `${error.message}。本次盘点暂未读取主库项目登记或历史证据。`);
    }
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (!path) throw new Error("预览和应用迁移需要已初始化的持久任务主库");
  if (command.action === "preview") {
    const preview = withReadOnlyDatabase(path, db => {
      const identity = readIdentity(db);
      if (!identity) throw new Error("任务主库缺少可核实的工作机身份");
      const rootProof = memoryRootProof(root);
      if (!rootProof) throw new Error("无法确认记忆根实体，请重新预览");
      const { context, warnings } = migrationContext(root, config, db, identity);
      const { preview } = planLegacyMigration(context, command.selection);
      if (!matchesMemoryRootProof(root, rootProof)) throw new Error("读取期间记忆根实体已变化，请重新预览");
      return { ...preview, digest: boundDigest(path, root, identity, rootProof, preview.digest),
        warnings: [...new Set([...warnings, ...preview.warnings])] };
    });
    console.log(JSON.stringify(preview, null, 2));
    return;
  }

  const result = applyMigration(path, root, config, memory, command.selection, command.confirmation);
  console.log(JSON.stringify(result.body, null, 2));
  if (result.status >= 400) {
    if (typeof result.body.error === "string") console.error(result.body.error);
    process.exitCode = 1;
  }
}

try { run(); } catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
