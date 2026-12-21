import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../server/request-error.ts";
import { writeTransaction } from "../server/storage/sqlite.ts";
import { listMemoryFiles, readMemoryFile } from "./fs-store.ts";
import { verifyLegacyMigrationScope, type LegacyMigrationRecovery } from "./legacy-migration.ts";
import { memoryFileCanChangeScope } from "./markdown-store.ts";
import { matchingProjectMetadata } from "./project-key.ts";
import { AtomicCreateConflict, atomicCreateText, atomicText, checkedPath, ensureBackupRoot, matchesMemoryRootProof,
  memoryEntryExists, moveInboxRemoval, readBytes, reconcileCreateStaging, removeText, syncInboxRemoval, uuidV4,
  type MemoryRootProof } from "./root-owner.ts";
import type { ProjectIdentity } from "./types.ts";

export type WriteReceipt = { status: number; body: Record<string, unknown> };
export type Trust = "user_explicit" | "local_code" | "tool_output" | "external_web";
export type ClipSource = { content: string; trust: Trust; evidenceRefs?: string[] };
export type ClipRecord = ClipSource & {
  clipId: string; sourceWorkstationUuid: string; operationId: string; contentSha256: string; createdAt: string;
};
type State = "pending" | "applying" | "needs_review" | "completed" | "conflict";
export const legacyMigrationOperation = "legacy-migration";
export const dreamAutoActor = "dream-auto";
type WriteReconciliation = { state: "settled"; receipt: WriteReceipt } |
  { state: "unconfirmed" | Extract<State, "pending" | "applying" | "needs_review"> };
export type FileGuard = { path: string; expectedEtag: string | null; expectedDev?: string; expectedIno?: string; validUntil?: string };
type DesiredFile = FileGuard & { content: string; createOnly?: boolean; stagingPath?: string };
type InboxDecision = { proposalId: string; decision: "approve" | "reject" };
export type WritePlan = {
  resources: string[];
  file?: DesiredFile;
  files?: DesiredFile[];
  metadata?: DesiredFile[];
  guards?: FileGuard[];
  priorScopesVerified?: true;
  remove?: FileGuard;
  inboxRemovalPath?: string;
  clip?: ClipRecord;
  inbox?: InboxDecision;
  createLinkError?: string;
  legacyMigration?: LegacyMigrationRecovery;
  legacyMigrationRoot?: MemoryRootProof;
  receipt: WriteReceipt;
};
type IntentRow = {
  actor: string;
  requestId: string;
  digest: string;
  operation: string;
  plan: string | null;
  dbUuid: string;
  state: State;
  updatedAt: string;
  root: string;
};

export function initializeMemoryWrites(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_write_intents (
      actor TEXT NOT NULL, request_id TEXT NOT NULL, request_digest TEXT NOT NULL,
      operation TEXT NOT NULL, db_uuid TEXT NOT NULL, root TEXT NOT NULL, plan TEXT,
      state TEXT NOT NULL CHECK(state IN ('pending','applying','needs_review','completed','conflict')),
      updated_at TEXT NOT NULL, PRIMARY KEY(actor, request_id)
    );
    CREATE TABLE IF NOT EXISTS memory_write_resources (
      resource TEXT PRIMARY KEY, actor TEXT NOT NULL, request_id TEXT NOT NULL,
      FOREIGN KEY(actor, request_id) REFERENCES memory_write_intents(actor, request_id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS memory_inbox_decisions (
      proposal_id TEXT PRIMARY KEY, decision TEXT NOT NULL CHECK(decision IN ('approve','reject','abandoned')),
      actor TEXT NOT NULL, request_id TEXT NOT NULL, decided_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_inbox_auto_approvals_recent
      ON memory_inbox_decisions(decided_at DESC, proposal_id DESC)
      WHERE actor = '${dreamAutoActor}';
    CREATE TABLE IF NOT EXISTS memory_dream_trajectories (
      task_id TEXT PRIMARY KEY,
      processed_revision INTEGER NOT NULL DEFAULT -1,
      last_processed_assignment_rowid INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('pending', 'skipped', 'extracted', 'failed')),
      batch TEXT,
      batch_revision INTEGER,
      attempt_revision INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_memory_dream_trajectories_batch
      ON memory_dream_trajectories (updated_at) WHERE batch IS NOT NULL;
    CREATE TABLE IF NOT EXISTS memory_dream_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      through_revision INTEGER NOT NULL DEFAULT 0,
      requested INTEGER NOT NULL DEFAULT 0,
      last_run_at TEXT, batch TEXT
    );
    CREATE TABLE IF NOT EXISTS memory_dream_reviews (
      source_workstation_uuid TEXT NOT NULL, proposal_id TEXT NOT NULL, proposal_etag TEXT NOT NULL,
      model TEXT NOT NULL, result TEXT NOT NULL,
      PRIMARY KEY (source_workstation_uuid, proposal_id, proposal_etag)
    );
    CREATE TABLE IF NOT EXISTS memory_auto_approve_quota (
      request_id TEXT PRIMARY KEY,
      quota_day TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('reserved','committed','released')),
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_auto_approve_quota_day ON memory_auto_approve_quota(quota_day, state);
    INSERT OR IGNORE INTO memory_dream_state (singleton) VALUES (1);
  `);
}

export function hasMemoryWriteIntent(db: DatabaseSync, actor: string, requestId: string) {
  return Boolean(db.prepare("SELECT 1 FROM memory_write_intents WHERE actor = ? AND request_id = ?").get(actor, requestId));
}

export function requestDigest(target: string, input: object) {
  return createHash("sha256").update(JSON.stringify(["POST", target, input])).digest("hex");
}

export function bytesHash(content: string) {
  return createHash("sha256").update(content).digest("hex");
}

function priorReceipt(db: DatabaseSync, actor: string, requestId: string, digest: string): WriteReceipt | undefined {
  const row = db.prepare("SELECT digest, status, body FROM command_receipts WHERE actor = ? AND request_id = ?")
    .get(actor, requestId);
  if (!row) return;
  requireDigest(String(row.digest), digest);
  return { status: Number(row.status), body: JSON.parse(String(row.body)) };
}

function requireDigest(expected: string, digest: string) {
  if (expected !== digest) throw new RequestError(409, "请求标识已用于不同操作", "MEMORY_KEY_CONFLICT");
}

function recordReceipt(db: DatabaseSync, actor: string, requestId: string, digest: string, result: WriteReceipt) {
  db.prepare("INSERT INTO command_receipts VALUES (?, ?, ?, ?, ?)")
    .run(actor, requestId, digest, result.status, JSON.stringify(result.body));
  return result;
}

export function writeMemoryCommand(db: DatabaseSync, actor: string, requestId: string, digest: string, action: () => WriteReceipt) {
  return writeTransaction(db, () => {
    const receipt = priorReceipt(db, actor, requestId, digest);
    if (receipt) return receipt;
    if (hasMemoryWriteIntent(db, actor, requestId)) throw new RequestError(409, "请求标识已用于记忆写入", "MEMORY_KEY_CONFLICT");
    return recordReceipt(db, actor, requestId, digest, action());
  });
}

function getIntent(db: DatabaseSync, actor: string, requestId: string) {
  return db.prepare(`SELECT actor, request_id AS requestId, request_digest AS digest, operation,
    db_uuid AS dbUuid, root, plan, state, updated_at AS updatedAt FROM memory_write_intents WHERE actor = ? AND request_id = ?`)
    .get(actor, requestId) as IntentRow | undefined;
}

export function inspectMemoryWrite(db: DatabaseSync, actor: string, requestId: string, digest: string): WriteReconciliation {
  const receipt = priorReceipt(db, actor, requestId, digest);
  if (receipt) return { state: "settled", receipt };
  const row = getIntent(db, actor, requestId);
  if (!row) return { state: "unconfirmed" };
  requireDigest(row.digest, digest);
  if (row.state === "completed" || row.state === "conflict") {
    throw new Error("已结清的记忆写入缺少原回执");
  }
  return { state: row.state };
}

export function abandonMemoryWrite(db: DatabaseSync, actor: string, requestId: string, digest: string): WriteReconciliation {
  return writeTransaction(db, () => {
    const current = inspectMemoryWrite(db, actor, requestId, digest);
    if (current.state !== "unconfirmed") return current;
    const receipt = recordReceipt(db, actor, requestId, digest, { status: 409, body: {
      error: "原请求未受理，已结束核对", errorCode: "MEMORY_WRITE_ABANDONED", requestId,
    } });
    return { state: "settled", receipt };
  });
}

function preflightRejection(error: unknown): WriteReceipt | undefined {
  if (!(error instanceof RequestError)) return;
  const { status, message, errorCode } = error;
  if (status !== 400 && errorCode !== "MEMORY_CLIP_INVALID" && errorCode !== "MEMORY_EVIDENCE_MISSING" &&
      errorCode !== "MEMORY_PROPOSAL_MISSING" &&
      errorCode !== "MEMORY_CONTENT_INVALID") return;
  return { status, body: { error: message, ...(errorCode ? { errorCode } : {}) } };
}

function changeState(db: DatabaseSync, row: IntentRow, state: State) {
  db.prepare("UPDATE memory_write_intents SET state = ?, updated_at = ? WHERE actor = ? AND request_id = ?")
    .run(state, new Date().toISOString(), row.actor, row.requestId);
}

function conflict(requestId: string): WriteReceipt {
  return { status: 409, body: { error: "记忆文件已变化，请重新读取后确认", errorCode: "MEMORY_FILE_CONFLICT", requestId } };
}

function withMigrationRootProof(operation: string, rootUuid: string, receipt: WriteReceipt, proof?: MemoryRootProof) {
  if (operation !== legacyMigrationOperation || proof?.rootUuid !== rootUuid) return receipt;
  return { ...receipt, body: { ...receipt.body, rootProof: proof } };
}

function keepCurrentReceipt(row: IntentRow, plan: WritePlan) {
  const receipt = conflict(row.requestId);
  if (row.operation !== legacyMigrationOperation) return receipt;
  const { sourceKey, targetKey, changes } = plan.receipt.body;
  if (typeof sourceKey === "string" && typeof targetKey === "string" && Array.isArray(changes)) {
    // A manually retained partial publication can already be active in the target scope.
    const entries = changes.flatMap(change => {
      if (typeof change?.entry !== "string") return [];
      const { entry, sourceId, stableSourceId, targetPath, targetId, sourceProof } = change;
      return [{ entry, ...(typeof sourceId === "string" ? { sourceId } : {}),
        ...(typeof stableSourceId === "string" ? { stableSourceId } : {}),
        ...(typeof targetPath === "string" ? { targetPath } : {}), ...(typeof targetId === "string" ? { targetId } : {}),
        ...(typeof sourceProof?.etag === "string" && typeof sourceProof.dev === "string" && typeof sourceProof.ino === "string"
          ? { sourceProof: { etag: sourceProof.etag, dev: sourceProof.dev, ino: sourceProof.ino } } : {}) }];
    });
    receipt.body.retainedMigrationClaims = { sourceKey, targetKey, changes: entries };
  }
  return receipt;
}

function review(requestId: string): WriteReceipt {
  return { status: 409, body: { error: "记忆写入效果待核对", errorCode: "MEMORY_WRITE_NEEDS_REVIEW", requestId } };
}

function currentEtag(filename: string) {
  const current = readBytes(filename);
  return current === undefined ? null : bytesHash(current);
}

export function memoryEtag(root: string, path: string) {
  return currentEtag(checkedPath(root, path));
}

const excerptFile = "l0/external.jsonl";
const clipFileLimit = 16 * 1024 * 1024;
const trust = new Set(["user_explicit", "local_code", "tool_output", "external_web"]);

function validClip(value: ClipRecord) {
  return value && uuidV4(value.clipId) && uuidV4(value.sourceWorkstationUuid) &&
    /^[a-f0-9]{64}$/.test(value.operationId) && trust.has(value.trust) &&
    typeof value.createdAt === "string" && Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.content === "string" && bytesHash(value.content) === value.contentSha256 &&
    (value.evidenceRefs === undefined || (Array.isArray(value.evidenceRefs) &&
      value.evidenceRefs.every(ref => typeof ref === "string")));
}

class UncertainWrite extends Error {}

function loadClips(root: string) {
  const filename = checkedPath(root, excerptFile);
  const info = lstatSync(filename, { throwIfNoEntry: false });
  if (info && info.size > clipFileLimit) throw new RequestError(413, "摘录文件超过容量上限", "MEMORY_CLIP_LIMIT");
  let content: string;
  try { content = readBytes(filename) ?? ""; }
  catch (error) {
    if (error instanceof RequestError && error.errorCode === "MEMORY_CONTENT_INVALID") {
      throw new UncertainWrite("摘录文件包含无效 UTF-8");
    }
    throw error;
  }
  const records: ClipRecord[] = [];
  const byId = new Set<string>();
  const byOperation = new Set<string>();
  try {
    if (content && !content.endsWith("\n")) throw new Error();
    for (const line of content.split("\n").slice(0, -1)) {
      const row: ClipRecord = JSON.parse(line);
      if (!validClip(row)) throw new Error();
      const operation = row.sourceWorkstationUuid + ":" + row.operationId;
      if (byId.has(row.clipId) || byOperation.has(operation)) throw new Error();
      byId.add(row.clipId);
      byOperation.add(operation);
      records.push(row);
    }
  } catch {
    throw new UncertainWrite("摘录文件存在无法核对的记录");
  }
  return { content, records };
}

export function readClip(root: string, ref: string) {
  const id = ref.startsWith("wr://note/") ? ref.slice("wr://note/".length) : null;
  if (!uuidV4(id)) return;
  return loadClips(root).records.find(record => record.clipId === id)?.content;
}

export function makeClip(actor: string, requestId: string, source: ClipSource, workstationUuid: string, dbUuid: string): ClipRecord {
  if (!source.content.trim() || Buffer.byteLength(source.content) > 32 * 1024 || !trust.has(source.trust)) {
    throw new RequestError(422, "摘录必须为不超过 32 KiB 的有效文本", "MEMORY_CLIP_INVALID");
  }
  return {
    ...source, sourceWorkstationUuid: workstationUuid,
    clipId: randomUUID(),
    operationId: bytesHash(JSON.stringify([dbUuid, actor, requestId])),
    contentSha256: bytesHash(source.content),
    createdAt: new Date().toISOString(),
  };
}

export function clipReceipt(record: ClipRecord): WriteReceipt {
  return {
    status: 201,
    body: { clipId: record.clipId, operationId: record.operationId, evidenceRef: `wr://note/${record.clipId}` },
  };
}

function existingClip(records: ClipRecord[], clip: ClipRecord) {
  const current = records.find(record =>
    record.sourceWorkstationUuid === clip.sourceWorkstationUuid && record.operationId === clip.operationId);
  if (current && (current.contentSha256 !== clip.contentSha256 || current.content !== clip.content ||
      current.trust !== clip.trust || JSON.stringify(current.evidenceRefs ?? []) !== JSON.stringify(clip.evidenceRefs ?? []))) {
    throw new UncertainWrite("同一摘录操作已有不同的正文或来源");
  }
  return current;
}

function clipWouldExceedLimit(content: string, clip: ClipRecord) {
  return Buffer.byteLength(content) + Buffer.byteLength(JSON.stringify(clip)) + 1 > clipFileLimit;
}

function finish(db: DatabaseSync, row: IntentRow, plan: WritePlan, result: WriteReceipt,
  state: "completed" | "conflict", decision?: "approve" | "reject" | "abandoned",
  quotaStatus: "committed" | "released" = state === "completed" ? "committed" : "released") {
  const receipt = withMigrationRootProof(row.operation, row.root, result, plan.legacyMigrationRoot);
  const now = new Date().toISOString();
  recordReceipt(db, row.actor, row.requestId, row.digest, receipt);
  if (plan.inbox && decision) {
    db.prepare("INSERT INTO memory_inbox_decisions VALUES (?, ?, ?, ?, ?)")
      .run(plan.inbox.proposalId, decision, row.actor, row.requestId, now);
  }
  db.prepare(`UPDATE memory_write_intents SET state = ?, plan = NULL, updated_at = ?
    WHERE actor = ? AND request_id = ?`).run(state, now, row.actor, row.requestId);
  db.prepare("DELETE FROM memory_write_resources WHERE actor = ? AND request_id = ?").run(row.actor, row.requestId);
  if (row.actor === dreamAutoActor) {
    db.prepare("UPDATE memory_auto_approve_quota SET state = ?, updated_at = ? WHERE request_id = ? AND state = 'reserved'")
      .run(quotaStatus, now, row.requestId);
  }
  return receipt;
}

function backupFilename(root: string, backupRoot: string, row: IntentRow, path: string, create = false) {
  const directory = create ? ensureBackupRoot(root, backupRoot, row.dbUuid) : resolve(backupRoot, row.dbUuid);
  const identity = bytesHash(JSON.stringify([row.actor, row.requestId]));
  return checkedPath(directory, `${identity}-${bytesHash(path)}.bak`);
}

function preserve(root: string, backupRoot: string, row: IntentRow, path: string, current: string | undefined) {
  if (current === undefined) return;
  if (Buffer.byteLength(current) > clipFileLimit) throw new UncertainWrite("文件超过安全备份上限");
  const filename = backupFilename(root, backupRoot, row, path, true);
  const existing = readBytes(filename);
  if (existing !== undefined && existing !== current) throw new UncertainWrite("当前文件与写入前备份不一致");
  if (existing === undefined) atomicText(filename, current);
}

function similarFile(root: string, file: DesiredFile | undefined) {
  if (!file) return "done";
  const etag = memoryEtag(root, file.path);
  if (etag === bytesHash(file.content)) return "done";
  return etag === file.expectedEtag ? "expected" : "changed";
}

function removalState(root: string, file: FileGuard | undefined) {
  if (!file) return "done";
  const etag = memoryEtag(root, file.path);
  if (etag === null) return "done";
  return etag === file.expectedEtag ? "expected" : "changed";
}

function applyFile(root: string, backupRoot: string, row: IntentRow, file: DesiredFile | undefined) {
  if (file?.stagingPath) {
    atomicCreateText(root, file.stagingPath, file.path, file.content);
    return;
  }
  if (!file || similarFile(root, file) === "done") return;
  const filename = checkedPath(root, file.path, true);
  const prior = readBytes(filename);
  if ((prior === undefined ? null : bytesHash(prior)) !== file.expectedEtag) {
    throw new UncertainWrite("记忆文件在写入期间变化");
  }
  preserve(root, backupRoot, row, file.path, prior);
  atomicText(filename, file.content, () => {
    if (currentEtag(filename) !== file.expectedEtag) throw new UncertainWrite("记忆文件在替换前变化");
  });
}

function desiredFiles(plan: WritePlan) {
  return [...(plan.metadata ?? []), ...(plan.file ? [plan.file] : []), ...(plan.files ?? [])];
}

function isDuplicateRemoval(actor: string, plan: WritePlan) {
  return actor === dreamAutoActor && plan.inbox?.decision === "reject" && plan.remove !== undefined &&
    !plan.file && !plan.files?.length && !plan.metadata?.length;
}

const inboxRemovalsDirectory = ".windrose-local/inbox-removals";
const inboxRemovalFilename = /^([a-z0-9][a-z0-9_-]{0,95})\.([0-9a-f]{16})\.json$/u;
const proposalEtagFormat = /^[0-9a-f]{64}$/u;

function prepareDuplicateRemoval(plan: WritePlan): WritePlan {
  const proposalId = plan.inbox!.proposalId;
  const { expectedEtag: proposalEtag } = plan.remove!;
  const name = `${proposalId}.${proposalEtag?.slice(0, 16)}.json`;
  if (!proposalEtag || !proposalEtagFormat.test(proposalEtag) || !inboxRemovalFilename.test(name) ||
      plan.remove!.path !== `inbox/${proposalId}.json` || !plan.guards?.length) {
    throw new Error("自动驳回缺少原提案版本或核验条件");
  }
  const inboxRemovalPath = `${inboxRemovalsDirectory}/${name}`;
  return { ...plan, inboxRemovalPath, resources: [...plan.resources, inboxRemovalPath],
    receipt: { ...plan.receipt, body: { ...plan.receipt.body, proposalEtag } } };
}

type InboxRemovalStatus = "missing" | "matched" | "review";

function inboxRemovalStatus(root: string, remove: FileGuard, receipt: string): InboxRemovalStatus {
  try {
    const etag = memoryEtag(root, receipt);
    if (etag === null) return "missing";
    return etag === remove.expectedEtag && !memoryEntryExists(root, remove.path) ? "matched" : "review";
  } catch (error) {
    if (fileConflict(error)) return "review";
    throw error;
  }
}

function confirmInboxRemoval(root: string, remove: FileGuard, receipt: string): InboxRemovalStatus {
  const status = inboxRemovalStatus(root, remove, receipt);
  if (status !== "matched") return status;
  syncInboxRemoval(root, remove.path, receipt);
  // An external sync may have restored the Inbox entry during the directory syncs.
  return inboxRemovalStatus(root, remove, receipt);
}

function verifyDuplicateSource(root: string, plan: WritePlan) {
  let state: ReturnType<typeof removalState>;
  try { state = removalState(root, plan.remove); }
  catch (error) {
    if (fileConflict(error)) throw new UncertainWrite("重复提案在移除前变化");
    throw error;
  }
  if (state === "changed") throw new UncertainWrite("重复提案在移除前变化");
  return state === "expected" && validRemovalGuards(root, plan);
}

function applyPlan(root: string, backupRoot: string, row: IntentRow, plan: WritePlan): WriteReceipt {
  if (plan.clip) {
    const current = loadClips(root);
    const existing = existingClip(current.records, plan.clip);
    if (existing) return clipReceipt(existing);
    if (clipWouldExceedLimit(current.content, plan.clip)) throw new UncertainWrite("摘录文件追加上限已变化");
    const filename = checkedPath(root, excerptFile, true);
    const prior = readBytes(filename);
    if ((prior ?? "") !== current.content) throw new UncertainWrite("摘录文件在写入期间变化");
    preserve(root, backupRoot, row, excerptFile, prior);
    atomicText(filename, current.content + JSON.stringify(plan.clip) + "\n", () => {
      if (readBytes(filename) !== prior) throw new UncertainWrite("摘录文件在替换前变化");
    });
    return clipReceipt(plan.clip);
  }
  const files = desiredFiles(plan);
  const states = files.map(file => similarFile(root, file));
  const proposal = removalState(root, plan.remove);
  if (states.includes("changed") || proposal === "changed" || !validGuards(root, plan) ||
    (plan.remove && proposal === "done" && states.includes("expected"))) {
    throw new UncertainWrite("记忆文件或提案在写入期间变化");
  }
  for (const [index, file] of files.entries()) {
    if (!file.stagingPath || states[index] !== "done") applyFile(root, backupRoot, row, file);
  }
  if (plan.remove && proposal === "expected") {
    const filename = checkedPath(root, plan.remove.path);
    const current = readBytes(filename);
    if (current === undefined || bytesHash(current) !== plan.remove.expectedEtag) throw new UncertainWrite("提案在移除前变化");
    preserve(root, backupRoot, row, plan.remove.path, current);
    if (currentEtag(filename) !== plan.remove.expectedEtag) throw new UncertainWrite("提案在移除前变化");
    removeText(filename);
  }
  return plan.receipt;
}

function verifyPending(root: string, plan: WritePlan) {
  if (plan.clip) {
    const current = loadClips(root);
    return Boolean(existingClip(current.records, plan.clip)) || !clipWouldExceedLimit(current.content, plan.clip);
  }
  return validGuards(root, plan) && [...desiredFiles(plan), plan.remove]
    .every(file => !file || memoryEtag(root, file.path) === file.expectedEtag);
}

function fileConflict(error: unknown) {
  return error instanceof RequestError && ["MEMORY_PATH_INVALID", "MEMORY_CONTENT_INVALID", "MEMORY_FILE_LIMIT"].includes(error.errorCode ?? "");
}

function clipCapacityConflict(error: unknown) {
  return error instanceof RequestError && error.errorCode === "MEMORY_CLIP_LIMIT";
}

function matchesFileGuard(root: string, file: FileGuard) {
  if (file.validUntil && file.validUntil <= new Date().toISOString()) return false;
  if (file.expectedDev === undefined && file.expectedIno === undefined) return memoryEtag(root, file.path) === file.expectedEtag;
  try {
    const current = readMemoryFile(root, file.path);
    return Boolean(current && current.etag === file.expectedEtag && current.dev === file.expectedDev && current.ino === file.expectedIno);
  } catch {
    return false;
  }
}

function validGuards(root: string, plan: WritePlan) {
  return (plan.guards ?? []).every(file => matchesFileGuard(root, file));
}

function validRemovalGuards(root: string, plan: WritePlan) {
  try { return validGuards(root, plan); }
  catch (error) {
    if (fileConflict(error) || (error instanceof Error && "code" in error &&
      (error.code === "EACCES" || error.code === "EPERM"))) return false;
    throw error;
  }
}

function validMigrationTargetGuards(root: string, plan: WritePlan) {
  const targetPaths = new Set((plan.legacyMigration?.entries ?? []).flatMap(entry =>
    entry.replacement ? [entry.path, entry.replacement.path] : [entry.path]));
  return (plan.guards ?? []).every(file => !targetPaths.has(file.path) || matchesFileGuard(root, file));
}

function provenResult(root: string, plan: WritePlan) {
  if (plan.clip) {
    const { records } = loadClips(root);
    const record = existingClip(records, plan.clip);
    return record && clipReceipt(record);
  }
  if (desiredFiles(plan).every(file => similarFile(root, file) === "done") &&
      removalState(root, plan.remove) === "done") return plan.receipt;
}

function inspectBackups(root: string, backupRoot: string, row: IntentRow, plan: WritePlan) {
  return [...desiredFiles(plan), plan.remove, plan.clip && { path: excerptFile, expectedEtag: null }]
    .filter(file => file !== undefined).map(file => {
      const backup = readBytes(backupFilename(root, backupRoot, row, file.path));
      return { path: file.path, etag: backup === undefined ? null : bytesHash(backup), content: backup };
    });
}

function pruneBackups(db: DatabaseSync, backupRoot: string, dbUuid: string) {
  const directory = resolve(backupRoot, dbUuid);
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (info?.isDirectory() !== true) return;
  const open = db.prepare(`SELECT actor, request_id AS requestId FROM memory_write_intents
    WHERE db_uuid = ? AND state IN ('pending','applying','needs_review')`).all(dbUuid);
  const retained = new Set(open.map(row => bytesHash(JSON.stringify([row.actor, row.requestId]))));
  const backups = readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isFile() || !/^[0-9a-f]{64}-[0-9a-f]{64}\.bak$/.test(entry.name) || retained.has(entry.name.slice(0, 64))) return [];
    const path = checkedPath(directory, entry.name);
    const info = lstatSync(path, { throwIfNoEntry: false });
    return info ? [{ path, at: info.mtimeMs, bytes: info.size }] : [];
  }).sort((a, b) => b.at - a.at);
  let bytes = 0;
  for (const [index, backup] of backups.entries()) {
    bytes += backup.bytes;
    if (index >= 128 || bytes > 64 * 1024 * 1024) removeText(backup.path);
  }
}

const openStates = "'pending','applying','needs_review'";

function reservationKey(resource: string) {
  if (resource.startsWith("proposal:")) return resource;
  const path = resource.split("/").map(part => part.normalize("NFKC").toLowerCase().replace(/[. ]+$/u, "")).join("/");
  return `file:${path}`;
}

function sameFileReservation(root: string, left: string, right: string) {
  if (left === right) return true;
  try {
    let first = checkedPath(root, left);
    let second = checkedPath(root, right);
    while (first !== second) {
      const a = lstatSync(first, { bigint: true, throwIfNoEntry: false });
      const b = lstatSync(second, { bigint: true, throwIfNoEntry: false });
      if (a && b) return a.dev === b.dev && a.ino === b.ino;
      first = dirname(first);
      second = dirname(second);
    }
  } catch {
    // Until the paths can be verified, conflicting spellings stay reserved.
  }
  return true;
}

export function hasMemoryResourceReservation(db: DatabaseSync, root: string, resources: string[],
  current?: Pick<IntentRow, "actor" | "requestId">) {
  if (!resources.length) return false;
  const names = new Map<string, string[]>();
  for (const resource of resources) {
    const key = reservationKey(resource);
    const paths = names.get(key) ?? [];
    paths.push(resource);
    names.set(key, paths);
  }
  const rows = db.prepare("SELECT resource, actor, request_id AS requestId FROM memory_write_resources").all();
  return rows.some(row => {
    if (current && row.actor === current.actor && row.requestId === current.requestId) return false;
    const resource = String(row.resource);
    return names.get(reservationKey(resource))?.some(path => sameFileReservation(root, resource, path));
  });
}

export class MemoryWriteIntents {
  private readonly db: DatabaseSync;
  private readonly dbUuid: string;
  private readonly backupRoot: string;
  private readonly legacyMigrationProject?: (projectId: string) => ProjectIdentity | undefined;

  constructor(db: DatabaseSync, dbUuid: string, backupRoot: string,
    legacyMigrationProject?: (projectId: string) => ProjectIdentity | undefined) {
    this.db = db;
    this.dbUuid = dbUuid;
    this.backupRoot = backupRoot;
    this.legacyMigrationProject = legacyMigrationProject;
  }

  private requireOwner(row: IntentRow, rootUuid: string) {
    if (row.dbUuid !== this.dbUuid || row.root !== rootUuid) {
      throw new RequestError(409, "待结清操作归属的记忆根与当前配置不同", "MEMORY_OWNER_MISMATCH");
    }
  }

  private legacyMigrationIsCurrent(root: string, row: IntentRow, plan: WritePlan) {
    if (row.operation !== legacyMigrationOperation) return true;
    const { legacyMigration: recovery, legacyMigrationRoot: proof } = plan;
    // Older migration intents lack a scope snapshot. Preserve them for explicit settlement.
    if (!recovery || !proof || proof.rootUuid !== row.root) return false;
    try {
      if (!matchesMemoryRootProof(root, proof)) return false;
      const current = this.legacyMigrationProject?.(recovery.projectId);
      return Boolean(current && current.key === recovery.targetIdentity.key &&
        matchingProjectMetadata(JSON.stringify(current.metadata), recovery.targetIdentity.metadata) &&
        verifyLegacyMigrationScope(root, recovery, desiredFiles(plan)));
    } catch {
      return false;
    }
  }

  private recordCreateLinkError(row: IntentRow, plan: WritePlan, code: string) {
    if (plan.createLinkError) return;
    // Keep the failure on the intent before dropping the staging inode that proved it.
    writeTransaction(this.db, () => this.db.prepare(`UPDATE memory_write_intents SET plan = ?
      WHERE actor = ? AND request_id = ?`).run(JSON.stringify({ ...plan, createLinkError: code }), row.actor, row.requestId));
    plan.createLinkError = code;
  }

  private reconcilePlanStaging(root: string, row: IntentRow, plan: WritePlan) {
    const { file } = plan;
    if (file?.stagingPath) {
      reconcileCreateStaging(root, file.stagingPath, file.path, () => this.recordCreateLinkError(row, plan, "EEXIST"));
    }
  }

  private applyDuplicateRemoval(root: string, row: IntentRow, plan: WritePlan) {
    const { inboxRemovalPath, remove } = plan;
    const needsReview = () => {
      writeTransaction(this.db, () => changeState(this.db, row, "needs_review"));
      return review(row.requestId);
    };
    const settleConflict = () => writeTransaction(this.db, () =>
      finish(this.db, row, plan, conflict(row.requestId), "conflict"));
    // Older intents did not record an atomic removal receipt and must be checked by a person.
    if (!inboxRemovalPath || !remove) return needsReview();
    try {
      const proof = inboxRemovalStatus(root, remove, inboxRemovalPath);
      if (proof === "review" || (row.state === "pending" && proof === "matched")) return needsReview();
      if (proof === "missing") {
        if (!verifyDuplicateSource(root, plan)) return settleConflict();
        if (row.state === "pending") writeTransaction(this.db, () => changeState(this.db, row, "applying"));
        const moved = moveInboxRemoval(root, remove.path, inboxRemovalPath, () => {
          if (inboxRemovalStatus(root, remove, inboxRemovalPath) !== "missing") {
            throw new UncertainWrite("重复提案移除凭据已存在");
          }
          return verifyDuplicateSource(root, plan);
        });
        if (!moved) return settleConflict();
      }
      const confirmed = confirmInboxRemoval(root, remove, inboxRemovalPath);
      if (confirmed === "review") return needsReview();
      if (confirmed === "missing") return settleConflict();
      return writeTransaction(this.db, () => finish(this.db, row, plan, plan.receipt, "completed", "reject"));
    } catch (error) {
      if (!(error instanceof UncertainWrite) && !fileConflict(error)) throw error;
      return needsReview();
    }
  }

  private apply(root: string, rootUuid: string, row: IntentRow) {
    this.requireOwner(row, rootUuid);
    if (row.state === "needs_review") return review(row.requestId);
    const plan = JSON.parse(row.plan!) as WritePlan;
    const missingPriorScopeProof = !plan.priorScopesVerified && desiredFiles(plan).some(file =>
      file.expectedEtag !== null && memoryFileCanChangeScope(file.path));
    if (missingPriorScopeProof || hasMemoryResourceReservation(this.db, root, plan.resources, row) ||
      !this.legacyMigrationIsCurrent(root, row, plan)) {
      writeTransaction(this.db, () => changeState(this.db, row, "needs_review"));
      return review(row.requestId);
    }
    if (isDuplicateRemoval(row.actor, plan)) return this.applyDuplicateRemoval(root, row, plan);
    let applying = row.state === "applying";
    try {
      this.reconcilePlanStaging(root, row, plan);
      if (plan.createLinkError) throw new AtomicCreateConflict(plan.createLinkError);
      if (row.state === "pending") {
        if (!verifyPending(root, plan)) {
          return writeTransaction(this.db, () => finish(this.db, row, plan, conflict(row.requestId), "conflict"));
        }
        writeTransaction(this.db, () => changeState(this.db, row, "applying"));
        applying = true;
      }
      const result = applyPlan(root, this.backupRoot, row, plan);
      const receipt = writeTransaction(this.db, () => finish(this.db, row, plan, result, "completed", plan.inbox?.decision));
      this.pruneBackups();
      return receipt;
    } catch (error) {
      if (error instanceof AtomicCreateConflict) {
        this.recordCreateLinkError(row, plan, error.message);
        this.reconcilePlanStaging(root, row, plan);
        const result = conflict(row.requestId);
        result.body.linkError = plan.createLinkError;
        return writeTransaction(this.db, () => finish(this.db, row, plan, result, "conflict"));
      }
      const conflictAfterPreparation = fileConflict(error) || clipCapacityConflict(error);
      if (!applying && conflictAfterPreparation) {
        return writeTransaction(this.db, () => finish(this.db, row, plan, conflict(row.requestId), "conflict"));
      }
      if (!(error instanceof UncertainWrite) && !(applying && conflictAfterPreparation)) throw error;
      writeTransaction(this.db, () => changeState(this.db, row, "needs_review"));
      return review(row.requestId);
    }
  }

  run(actor: string, requestId: string, digest: string, operation: string, root: string, rootUuid: string,
    build: () => WritePlan | null, migrationRoot?: MemoryRootProof, autoApprove?: { dailyLimit: number }): WriteReceipt {
    const prior = priorReceipt(this.db, actor, requestId, digest);
    if (prior) return prior;
    let row = getIntent(this.db, actor, requestId);
    if (row) requireDigest(row.digest, digest);
    else {
      let prepared: WritePlan | null = null;
      let rejected: WriteReceipt | undefined;
      try { prepared = build(); }
      catch (error) {
        rejected = preflightRejection(error);
        if (!rejected) throw error;
      }
      if (autoApprove && prepared) {
        const file = prepared.file;
        if (actor !== dreamAutoActor || prepared.inbox?.decision !== "approve" ||
            !file?.createOnly || file.expectedEtag !== null || prepared.files?.length || prepared.metadata?.length) {
          throw new Error("自动准入只能独占创建单个目标记忆文件");
        }
        const stagingKey = bytesHash(JSON.stringify([actor, requestId, file.path])).slice(0, 32);
        prepared = { ...prepared, file: { ...file, stagingPath: `.windrose-local/staging/${stagingKey}.tmp` } };
      }
      const duplicateRemoval = prepared && isDuplicateRemoval(actor, prepared);
      if (prepared && duplicateRemoval) prepared = prepareDuplicateRemoval(prepared);
      let acceptable = Boolean(prepared);
      try { if (prepared && !duplicateRemoval) acceptable = verifyPending(root, prepared); }
      catch (error) {
        if (fileConflict(error)) acceptable = false;
        else if (!(error instanceof UncertainWrite)) throw error;
        // A damaged JSONL needs a persistent reservation and explicit resolution.
      }
      const recordTerminal = (receipt: WriteReceipt) => recordReceipt(this.db, actor, requestId, digest,
        withMigrationRootProof(operation, rootUuid, receipt, prepared?.legacyMigrationRoot ?? migrationRoot));
      const phaseA = writeTransaction(this.db, () => {
        const receipt = priorReceipt(this.db, actor, requestId, digest);
        if (receipt) return { receipt };
        const current = getIntent(this.db, actor, requestId);
        if (current) {
          requireDigest(current.digest, digest);
          return { row: current };
        }
        if (rejected) return { receipt: recordTerminal(rejected) };
        if (prepared?.inbox) {
          const decided = this.db.prepare("SELECT decision FROM memory_inbox_decisions WHERE proposal_id = ?")
            .get(prepared.inbox.proposalId);
          if (decided) return { receipt: recordTerminal({
            status: 409, body: { error: "提案已处理", errorCode: "MEMORY_PROPOSAL_DECIDED", decision: decided.decision },
          }) };
        }
        if (prepared && hasMemoryResourceReservation(this.db, root, prepared.resources)) {
          throw new RequestError(409, "相关记忆文件或提案已有待处理请求", "MEMORY_RESOURCE_RESERVED");
        }
        if (!acceptable || !prepared) {
          return { receipt: recordTerminal(conflict(requestId)) };
        }
        const acceptedAt = new Date().toISOString();
        const quotaDay = acceptedAt.slice(0, 10);
        if (autoApprove && this.autoApprovalQuotaFull(autoApprove.dailyLimit, quotaDay)) {
          return { receipt: { status: 409, body: { error: "当日自动准入配额已满", errorCode: "MEMORY_AUTO_APPROVE_QUOTA_FULL" } } };
        }
        this.db.prepare("INSERT INTO memory_write_intents VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)")
          .run(actor, requestId, digest, operation, this.dbUuid, rootUuid, JSON.stringify(prepared), acceptedAt);
        if (autoApprove) {
          this.db.prepare("INSERT INTO memory_auto_approve_quota VALUES (?, ?, 'reserved', ?)")
            .run(requestId, quotaDay, acceptedAt);
        }
        const reserve = this.db.prepare("INSERT INTO memory_write_resources VALUES (?, ?, ?)");
        for (const resource of new Set(prepared.resources)) reserve.run(resource, actor, requestId);
        return { row: getIntent(this.db, actor, requestId)! };
      });
      if (phaseA.receipt) return phaseA.receipt;
      row = phaseA.row;
    }
    return this.apply(root, rootUuid, row);
  }

  // A final receipt can be recovered even if the local checkout is temporarily inaccessible.
  prior(actor: string, requestId: string, digest: string) {
    return priorReceipt(this.db, actor, requestId, digest);
  }

  autoApprovalQuotaFull(dailyLimit: number, quotaDay = new Date().toISOString().slice(0, 10)) {
    const row = this.db.prepare(`SELECT count(*) AS total FROM memory_auto_approve_quota
      WHERE quota_day = ? AND state IN ('reserved','committed')`).get(quotaDay);
    return Number(row?.total) >= dailyLimit;
  }

  requireUnreserved(resource: string) {
    if (this.db.prepare("SELECT 1 FROM memory_write_resources WHERE resource = ?").get(resource)) {
      throw new RequestError(409, "相关记忆文件或提案已有待处理请求", "MEMORY_RESOURCE_RESERVED");
    }
  }

  private pruneBackups() {
    try { pruneBackups(this.db, this.backupRoot, this.dbUuid); }
    catch { /* Backup collection must never mask an already committed receipt. */ }
  }

  private resolveDuplicateRemoval(root: string, actor: string, requestId: string, digest: string, row: IntentRow,
    plan: WritePlan, resolution: "applied" | "keep_current") {
    const { inboxRemovalPath, remove } = plan;
    const confirmed = Boolean(inboxRemovalPath && remove && confirmInboxRemoval(root, remove, inboxRemovalPath) === "matched");
    if (resolution === "applied" && !confirmed) {
      throw new RequestError(409, "当前文件缺少已落盘效果", "MEMORY_INTENT_NOT_APPLIED");
    }
    return writeMemoryCommand(this.db, actor, requestId, digest, () => {
      const originalReceipt = confirmed
        ? finish(this.db, row, plan, plan.receipt, "completed", "reject")
        : finish(this.db, row, plan, conflict(row.requestId), "conflict");
      return { status: 200, body: { requestId, originalRequestId: row.requestId, resolution, originalReceipt } };
    });
  }

  resolve(actor: string, requestId: string, digest: string, original: string, resolution: "applied" | "keep_current",
    root: string, rootUuid: string, originalActor = actor) {
    const prior = priorReceipt(this.db, actor, requestId, digest);
    if (prior) return prior;
    const row = getIntent(this.db, originalActor, original);
    if (!row || row.state !== "needs_review") throw new RequestError(409, "没有该待核对的写操作", "MEMORY_INTENT_NOT_REVIEWABLE");
    this.requireOwner(row, rootUuid);
    const plan = JSON.parse(row.plan!) as WritePlan;
    if (isDuplicateRemoval(row.actor, plan)) return this.resolveDuplicateRemoval(root, actor, requestId, digest, row, plan, resolution);
    const proof = plan.legacyMigrationRoot;
    if (row.operation === legacyMigrationOperation && proof &&
      (proof.rootUuid !== row.root || !matchesMemoryRootProof(root, proof))) {
      throw new RequestError(409, "待结清操作归属的记忆根与当前配置不同", "MEMORY_OWNER_MISMATCH");
    }
    inspectBackups(root, this.backupRoot, row, plan);
    let confirmed: WriteReceipt | undefined;
    let targetUnpublished = false;
    let autoAdmissionRetained = false;
    try {
      this.reconcilePlanStaging(root, row, plan);
      if (plan.createLinkError) targetUnpublished = true;
      else {
        if (row.actor === dreamAutoActor && plan.file?.createOnly) {
          const target = similarFile(root, plan.file);
          targetUnpublished = target === "expected";
          autoAdmissionRetained = target === "done";
        }
        const result = provenResult(root, plan);
        if (result && (resolution !== "applied" || row.operation !== legacyMigrationOperation || validMigrationTargetGuards(root, plan))) {
          confirmed = result;
        }
      }
    }
    catch (error) {
      if (!(error instanceof UncertainWrite) && !fileConflict(error) && !clipCapacityConflict(error)) throw error;
    }
    if (resolution === "applied" && (!confirmed || !this.legacyMigrationIsCurrent(root, row, plan))) {
      throw new RequestError(409, "当前文件缺少已落盘效果", "MEMORY_INTENT_NOT_APPLIED");
    }
    const receipt = writeMemoryCommand(this.db, actor, requestId, digest, () => {
      const result = resolution === "applied" ? confirmed! : keepCurrentReceipt(row, plan);
      const quotaStatus = resolution === "applied" || !targetUnpublished ? "committed" : "released";
      if (resolution === "keep_current" && autoAdmissionRetained) {
        result.body = { ...plan.receipt.body, ...result.body, autoAdmissionRetained: true };
      }
      const originalReceipt = finish(this.db, row, plan, result, resolution === "applied" ? "completed" : "conflict",
        confirmed ? plan.inbox?.decision : plan.inbox && "abandoned", quotaStatus);
      return withMigrationRootProof(row.operation, row.root, {
        status: 200, body: { requestId, originalRequestId: original, resolution, originalReceipt },
      }, proof);
    });
    this.pruneBackups();
    return receipt;
  }

  recover(root: string, rootUuid: string, onError: (error: unknown) => void) {
    const rows = this.db.prepare(`SELECT actor, request_id AS requestId FROM memory_write_intents
      WHERE db_uuid = ? AND root = ? AND state IN ('pending','applying') ORDER BY rowid`).all(this.dbUuid, rootUuid);
    for (const row of rows) {
      try { this.apply(root, rootUuid, getIntent(this.db, String(row.actor), String(row.requestId))!); }
      catch (error) { onError(error); }
    }
    try { this.cleanupInboxRemovals(root, rootUuid, onError); }
    catch (error) { onError(error); }
  }

  private cleanupInboxRemovals(root: string, rootUuid: string, onError: (error: unknown) => void) {
    const names = listMemoryFiles(root, inboxRemovalsDirectory);
    if (!names.length) return;
    const completed = this.db.prepare(`SELECT json_extract(receipt.body, '$.proposalEtag') AS proposalEtag
      FROM memory_write_intents AS intent
      JOIN command_receipts AS receipt ON receipt.actor = intent.actor AND receipt.request_id = intent.request_id
      WHERE intent.actor = ? AND intent.request_id = ? AND intent.db_uuid = ? AND intent.root = ?
        AND intent.state = 'completed' AND intent.operation = 'decide'
        AND receipt.status BETWEEN 200 AND 299 AND json_extract(receipt.body, '$.decision') = 'reject'
        AND json_extract(receipt.body, '$.proposalId') = ?`);
    for (const name of names) {
      const match = inboxRemovalFilename.exec(name);
      if (!match) continue;
      const [, proposalId, etagPrefix] = match;
      const requestId = `auto:${proposalId}:${etagPrefix}`;
      const result = completed.get(dreamAutoActor, requestId, this.dbUuid, rootUuid, proposalId);
      const etag = result?.proposalEtag;
      if (typeof etag !== "string" || !proposalEtagFormat.test(etag) || !etag.startsWith(etagPrefix)) continue;
      const path = `${inboxRemovalsDirectory}/${name}`;
      try {
        if (memoryEtag(root, path) === etag) removeText(checkedPath(root, path));
      } catch (error) {
        if (!fileConflict(error)) onError(error);
      }
    }
  }

  list(actor: string | string[] = "owner", root?: string, rootUuid?: string) {
    const actors = Array.isArray(actor) ? actor : [actor];
    const rows = this.db.prepare(`SELECT actor, request_id AS requestId, request_digest AS digest, operation,
      db_uuid AS dbUuid, root, plan, state, updated_at AS updatedAt FROM memory_write_intents
      WHERE actor IN (SELECT value FROM json_each(?)) AND state IN (${openStates}) ORDER BY rowid`)
      .all(JSON.stringify(actors)) as IntentRow[];
    return rows.map(row => {
      const plan = JSON.parse(row.plan!) as WritePlan;
      let backups: ReturnType<typeof inspectBackups> = [];
      if (root && rootUuid === row.root && row.state === "needs_review") {
        try { backups = inspectBackups(root, this.backupRoot, row, plan); }
        catch { /* The intent is still listed when the filesystem is inaccessible. */ }
      }
      return { actor: row.actor, requestId: row.requestId, operation: row.operation, state: row.state, resources: plan.resources,
        updatedAt: row.updatedAt, backupAvailable: backups.some(file => file.etag !== null) };
    });
  }
}
