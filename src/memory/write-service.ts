import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { stringify } from "yaml";
import { RequestError } from "../server/request-error.ts";
import type { DreamingConfig } from "./config.ts";
import { autoApprovalComparisonsCurrent, autoApprovalContent, eligibleAutoApproval, isAutoApprovalRecord,
  sameAutoRevisionMetadata } from "./dream-auto-approve.ts";
import { presentReview, reviewDreamProposal, reviewContentKey, reviewReasons, sameReviewContent, type DreamReview,
  type ReadyReview } from "./dream-review.ts";
import { Dreamer, dreamRetryInterval, type DreamProposal, type DreamSourceEvidence } from "./dreamer.ts";
import { isDreamingConfigurationError, isRetryableDreamingError, type requestDream } from "./dreamer-runner.ts";
import { listMemoryDirectories, listMemoryFiles, memoryPath, memoryReadByteLimit, readMemoryFile, readMemoryMarkdownHeader } from "./fs-store.ts";
import { projectRegistrationConflicts } from "./legacy-migration.ts";
import { ineffectiveness, intentionsPath as intentPath, memoryFileCanChangeScope, memoryMarkdownPath, parseIntention, parseIntentions,
  parseMemoryMarkdown, parseMemoryScope, parseMemoryYaml, replaceIntention, splitMemoryMarkdown, validEvidenceRef } from "./markdown-store.ts";
import { checkProjectIdentity, checkTrajectoryProject } from "./project-key.ts";
import { checkedPath, readBytes, rootOwner, uuidV4, withRootOwner, type WriteIdentity } from "./root-owner.ts";
import type { MemoryItem, MemoryScope, ProjectIdentity } from "./types.ts";
import type { TasteDraft, TasteSource } from "./trajectory-types.ts";
import { hasDirectTasteEvidence } from "./trajectory-taste.ts";
import { bytesHash, clipReceipt, dreamAutoActor, hasMemoryWriteIntent, makeClip, memoryEtag, MemoryWriteIntents, readClip, requestDigest,
  writeMemoryCommand, type ClipSource, type FileGuard, type WritePlan } from "./write-intent.ts";

export type { DreamEvidence } from "./dreamer-runner.ts";

type WriteOptions = {
  db: DatabaseSync;
  root: string;
  backupRoot: string;
  identity: WriteIdentity;
  readOnly: boolean;
  dreaming: DreamingConfig;
  isIdle: () => boolean;
  evidence: (after: number) => DreamSourceEvidence[];
  project: (key: string) => ProjectIdentity | undefined;
  legacyMigrationProject?: (projectId: string) => ProjectIdentity | undefined;
  onError?: (error: unknown) => void;
  requestDream?: typeof requestDream;
  taste?: TasteSource;
  review?: {
    resolveProject: (refs: string[], key: string, cache: Map<string, ProjectIdentity | undefined>) => ProjectIdentity | undefined;
    evidence: (ref: string, project: ProjectIdentity, allowedProjects?: ReadonlySet<string>,
      cache?: Map<string, ProjectIdentity | undefined>) =>
      { text: string; projectId: string; projectName: string } | undefined;
    candidates: (project: ProjectIdentity, proposal: MemoryItem, relatedOnly?: boolean) => MemoryItem[];
    duplicateLookup?: (project: ProjectIdentity) => (proposal: MemoryItem) => MemoryItem | undefined;
  };
};
type Input = Record<string, unknown>;
type AutoRevisionReview = { status: "attempted" } | { status: "ready"; model: string; result: ReadyReview };
type StoredReadyReview = ReadyReview & { autoUpgrade?: "failed" | { retryAt: number }; autoRevision?: AutoRevisionReview };
type StoredReview = StoredReadyReview | Exclude<DreamReview, ReadyReview> |
  { status: "pending"; retryAt: number };
type SavedReview = { model: string; raw: string; result: StoredReview };
type InboxItem = NonNullable<ReturnType<typeof inboxRecord>>;
type TasteBatch = {
  lookupByProject: Map<string, (proposal: MemoryItem) => MemoryItem | undefined>;
  pending?: Map<string, Set<string>>;
};
const ownerActor = "owner";
const proposalName = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const maximumContent = 256 * 1024;
const inboxPath = (id: string) => `inbox/${id}.json`;
const autoRequestId = (item: InboxItem) => `auto:${item.proposalId}:${item.etag.slice(0, 16)}`;
const isTasteProposal = (id: string) => /^dream-taste-[a-f0-9]{32}$/u.test(id);

function invalid(message: string) {
  return new RequestError(422, message, "MEMORY_CONTENT_INVALID");
}

function requiredText(value: unknown, name: string, max = 256) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > max) throw invalid(`${name} 无效`);
  return value;
}

function etag(value: unknown, name: string): string | null {
  if (value === null || (typeof value === "string" && /^[0-9a-f]{64}$/.test(value))) return value;
  throw invalid(`${name} 必须为有效 ETag 或 null`);
}

function comparisonFileEtag(root: string, path: string): string | null {
  try { return memoryEtag(root, path); }
  catch (error) {
    if (error instanceof RequestError && ["MEMORY_PATH_INVALID", "MEMORY_FILE_LIMIT", "MEMORY_CONTENT_INVALID"].includes(error.errorCode ?? "")) {
      return null;
    }
    if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) return null;
    throw error;
  }
}

function proposalId(value: string) {
  if (!proposalName.test(value)) throw invalid("提案 ID 无效");
  return value;
}

function approvedContent(path: string, content: string) {
  const location = memoryMarkdownPath(path);
  if (location?.kind !== "record") throw invalid("Dreaming 仅能提议项目决策与事实记忆");
  const [item] = parseItems(path, content);
  if (!["decision", "pitfall", "fact", "preference"].includes(item.kind) ||
      item.trust !== "tool_output" || !item.evidenceRefs.length || item.confidence > 0.7) {
    throw invalid("Dreaming 提案必须保留工具来源、有效证据与信念度上限");
  }
  return item;
}

function automaticRevision(original: MemoryItem, content: string) {
  try {
    const revised = approvedContent(original.path, content);
    if (sameAutoRevisionMetadata(original, revised)) return revised;
  } catch (error) {
    if (!(error instanceof RequestError && error.errorCode === "MEMORY_CONTENT_INVALID")) throw error;
  }
}

function inboxRecord(root: string, id: string) {
  const file = readMemoryFile(root, inboxPath(proposalId(id)), maximumContent);
  if (!file) return;
  let proposal: DreamProposal;
  try { proposal = JSON.parse(file.content); }
  catch { throw invalid("提案 JSON 无效"); }
  if (proposal?.proposalId !== id || !uuidV4(proposal.sourceWorkstationUuid) ||
      typeof proposal.createdAt !== "string" || !Number.isFinite(Date.parse(proposal.createdAt)) ||
      typeof proposal.path !== "string" || typeof proposal.content !== "string" ||
      !Array.isArray(proposal.evidenceRefs) || !proposal.evidenceRefs.length || proposal.evidenceRefs.length > 8 ||
      !proposal.evidenceRefs.every(ref => typeof ref === "string" && validEvidenceRef(ref))) {
    throw invalid("提案格式无效");
  }
  etag(proposal.expectedTargetEtag, "expectedTargetEtag");
  const item = approvedContent(proposal.path, proposal.content);
  if (item.id !== id || JSON.stringify(item.evidenceRefs) !== JSON.stringify(proposal.evidenceRefs)) {
    throw invalid("提案正文的身份或证据与记录不符");
  }
  return {
    proposalId: id, path: proposal.path, content: proposal.content,
    title: item.title, kind: item.kind, projectKey: item.scope.slice(8),
    ...(typeof proposal.projectName === "string" && proposal.projectName.trim() ? { projectName: proposal.projectName } : {}),
    sourceWorkstationUuid: proposal.sourceWorkstationUuid, evidenceRefs: proposal.evidenceRefs,
    expectedTargetEtag: proposal.expectedTargetEtag, createdAt: proposal.createdAt, etag: file.etag,
  };
}

function listRecords(root: string) {
  const paths = [
    ...listMemoryFiles(root, "system").map(name => `system/${name}`),
    ...listMemoryDirectories(root, "skills").map(name => `skills/${name}/SKILL.md`),
  ];
  for (const key of listMemoryDirectories(root, "projects")) {
    paths.push(`projects/${key}/CONVENTIONS.md`);
    for (const folder of ["decisions", "facts"]) {
      const location = `projects/${key}/${folder}`;
      paths.push(...listMemoryFiles(root, location).map(name => `${location}/${name}`));
    }
  }
  return [...paths.filter(memoryMarkdownPath), intentPath];
}

function parseItems(path: string, content: string) {
  try {
    if (path === intentPath) return parseIntentions(path, content);
    return [parseMemoryMarkdown(path, content)];
  } catch (error) { throw invalid((error as Error).message); }
}

function projectKeys(items: MemoryItem[]) {
  return new Set(items.flatMap(item => item.scope === "global" ? [] : [item.scope.slice(8)]));
}

function intentionChanges(previous: MemoryItem[], items: MemoryItem[]) {
  const group = (rows: MemoryItem[]) => {
    const byIdentity = new Map<string, MemoryItem[]>();
    for (const item of rows) {
      const key = JSON.stringify([item.scope, item.id]);
      const group = byIdentity.get(key) ?? [];
      group.push(item);
      byIdentity.set(key, group);
    }
    return byIdentity;
  };
  const before = group(previous);
  const after = group(items);
  const removed: MemoryItem[] = [];
  const changed: MemoryItem[] = [];
  const added: MemoryItem[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const oldRows = before.get(key) ?? [];
    const newRows = after.get(key) ?? [];
    if (oldRows.length === newRows.length && oldRows.every((item, index) => item.content === newRows[index].content)) continue;
    removed.push(...oldRows);
    changed.push(...newRows);
    if (!oldRows.length) added.push(...newRows);
  }
  return { removed, changed, added };
}

function overlaps(item: MemoryItem, other: MemoryItem) {
  return item.id === other.id && (item.scope === other.scope || item.scope === "global" || other.scope === "global");
}

function writeScope(value: unknown) {
  if (value === undefined) return;
  try { return parseMemoryScope(value); }
  catch (error) { throw invalid((error as Error).message); }
}

function supersedeContent(item: MemoryItem, content: string, supersededBy: string | null, position: number) {
  const now = new Date().toISOString();
  if (item.validFrom && item.validFrom > now) throw invalid("仅可将已生效的记忆标为过时");
  const metadata = { status: "superseded", valid_until: item.validUntil && item.validUntil < now ? item.validUntil : now,
    superseded_by: supersededBy };
  if (item.path === intentPath) {
    return replaceIntention(content, position, { ...parseMemoryYaml(item.content) as Input, ...metadata });
  }
  const markdown = splitMemoryMarkdown(content);
  return `---\n${stringify({ ...markdown.metadata, ...metadata })}---\n${markdown.body}`;
}

export class MemoryWriteService {
  private readonly options: WriteOptions;
  private readonly intents: MemoryWriteIntents;
  private readonly dream: Dreamer;
  private readonly selectReview: StatementSync;
  private readonly autoProjects: Set<string>;
  private readonly rejectedAutoReviews = new WeakMap<InboxItem, string>();
  private inboxCache = new Map<string, { version: string; item: ReturnType<typeof inboxRecord> }>();
  private recoveryTimer?: ReturnType<typeof setInterval>;
  private tasteBatch?: TasteBatch;

  constructor(options: WriteOptions) {
    this.options = options;
    this.autoProjects = new Set(options.dreaming.autoApproveProjectIds);
    this.intents = new MemoryWriteIntents(options.db, options.identity.dbUuid, options.backupRoot, options.legacyMigrationProject);
    this.selectReview = options.db.prepare(`SELECT result, model FROM memory_dream_reviews
      WHERE source_workstation_uuid = ? AND proposal_id = ? AND proposal_etag = ?`);
    if (!options.readOnly && lstatSync(options.root, { throwIfNoEntry: false })) this.own(() => {});
    this.dream = new Dreamer({
      db: options.db,
      config: options.dreaming,
      workstationUuid: options.identity.workstationUuid,
      isIdle: options.isIdle,
      evidence: options.evidence,
      publish: proposal => this.publish(proposal),
      onError: error => options.onError?.(error),
      request: options.requestDream,
      taste: options.taste && {
        ...options.taste,
        writable: () => this.writable,
        beginBatch: () => this.beginTasteBatch(),
        publish: (draft, project) => this.publishTaste(draft, project),
      },
      review: options.review && (signal => this.advanceDreamReview(signal)),
    });
  }

  get writable() {
    if (this.options.readOnly) return false;
    try {
      const owner = rootOwner(this.options.root);
      return !owner || owner.dbUuid === this.options.identity.dbUuid && owner.workstationUuid === this.options.identity.workstationUuid;
    } catch { return false; }
  }

  get autoDismissDuplicatesEnabled() {
    return this.options.dreaming.enabled && this.options.dreaming.autoDismissDuplicates && this.autoProjects.size > 0 &&
      Boolean(this.options.review?.duplicateLookup) && this.writable;
  }

  private own<T>(action: (root: string, rootUuid: string) => T): T {
    if (this.options.readOnly) throw new RequestError(403, "记忆根为只读", "MEMORY_READ_ONLY");
    return withRootOwner(this.options.root, this.options.identity, action);
  }

  start({ dream = true }: { dream?: boolean } = {}) {
    if (this.options.readOnly) return;
    if (!this.recoveryTimer) {
      this.recover();
      this.recoveryTimer = setInterval(() => this.recover(), 30_000).unref();
    }
    if (dream) this.dream.start();
  }

  private recover() {
    try {
      if (!lstatSync(this.options.root, { throwIfNoEntry: false })) return;
      this.own((root, rootUuid) => this.intents.recover(root, rootUuid, error => this.options.onError?.(error)));
    } catch (error) { this.options.onError?.(error); }
  }

  async close() {
    clearInterval(this.recoveryTimer);
    await this.dream.close();
  }

  noteDispatchActivity() {
    this.dream.noteDispatchActivity();
  }

  overview() {
    let owner: ReturnType<typeof rootOwner>;
    let root: string | undefined;
    try {
      owner = rootOwner(this.options.root);
      root = realpathSync(this.options.root);
    } catch { /* Keep status available while a local root is inaccessible. */ }
    return {
      writable: this.writable, workstationUuid: this.options.identity.workstationUuid,
      ownerDbUuid: owner?.dbUuid ?? null, ownerWorkstationUuid: owner?.workstationUuid ?? null,
      writeIntents: this.intents.list([ownerActor, dreamAutoActor], root, owner?.rootUuid),
      dreaming: { ...this.dream.overview(), enabled: this.writable && this.options.dreaming.enabled },
    };
  }

  clipText(ref: string) {
    try { return readClip(this.options.root, ref); }
    catch { return undefined; }
  }

  decision(id: string) {
    return this.options.db.prepare(`SELECT proposal_id AS proposalId, decision, decided_at AS decidedAt
      FROM memory_inbox_decisions WHERE proposal_id = ?`).get(proposalId(id)) as {
        proposalId: string; decision: "approve" | "reject" | "abandoned"; decidedAt: string;
      } | undefined;
  }

  private inboxRecords(updateCount = false) {
    let names: string[];
    let directory: string;
    try {
      directory = memoryPath(this.options.root, "inbox");
      names = listMemoryFiles(this.options.root, "inbox").filter(path => path.endsWith(".json"));
    } catch {
      if (updateCount) this.inboxCache.clear();
      return [];
    }
    const cache = new Map<string, { version: string; item: ReturnType<typeof inboxRecord> }>();
    const items = names.flatMap(path => {
      try {
        const id = path.slice(0, -5);
        if (!updateCount) {
          const item = inboxRecord(this.options.root, id);
          return item ? [item] : [];
        }
        const stat = lstatSync(join(directory, path), { bigint: true, throwIfNoEntry: false });
        if (!stat?.isFile() || stat.nlink !== 1n || stat.size > maximumContent) return [];
        const version = `${stat.dev}:${stat.ino}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`;
        let entry = this.inboxCache.get(id);
        if (entry?.version !== version) {
          let item: ReturnType<typeof inboxRecord>;
          try { item = inboxRecord(this.options.root, id); } catch { /* Invalid proposals are ignored until edited. */ }
          entry = { version, item };
        }
        cache.set(id, entry);
        return entry.item ? [entry.item] : [];
      } catch { return []; }
    });
    if (updateCount) this.inboxCache = cache;
    return items;
  }

  private decisions(records: NonNullable<ReturnType<typeof inboxRecord>>[]) {
    if (!records.length) return new Map<string, string>();
    const rows = this.options.db.prepare(`SELECT proposal_id AS id, decision
      FROM memory_inbox_decisions WHERE proposal_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(records.map(({ proposalId }) => proposalId)));
    return new Map(rows.map(row => [String(row.id), String(row.decision)]));
  }

  private savedReview(item: InboxItem): SavedReview | undefined {
    const row = this.selectReview.get(item.sourceWorkstationUuid, item.proposalId, item.etag);
    return row ? { model: String(row.model), raw: String(row.result), result: JSON.parse(String(row.result)) as StoredReview } : undefined;
  }

  private async advanceDreamReview(signal: AbortSignal) {
    const review = this.options.review;
    if (!review || !this.writable) return;
    const records = this.inboxRecords(true);
    const decisions = this.decisions(records);
    const pending = records.filter(item => item.sourceWorkstationUuid === this.options.identity.workstationUuid &&
      !decisions.has(item.proposalId) && !isTasteProposal(item.proposalId));
    if (!pending.length) return;
    const cache = new Map<string, ProjectIdentity | undefined>();
    const projects = new Map<InboxItem, ProjectIdentity | undefined>();
    const getProject = (item: InboxItem) => {
      if (!projects.has(item)) projects.set(item, review.resolveProject(item.evidenceRefs, item.projectKey, cache));
      return projects.get(item);
    };
    const reviews = new Map<InboxItem, SavedReview | undefined>();
    const getReview = (item: InboxItem) => {
      if (!reviews.has(item)) reviews.set(item, this.savedReview(item));
      return reviews.get(item);
    };
    if (await this.autoAdmitOne(signal, getProject, pending, getReview)) return;
    if (this.dismissDuplicateOne(signal, getProject, pending)) return;
    await this.reviewOne(signal, getProject, cache, pending, getReview);
  }

  private attemptedAutoRequests() {
    return this.options.db.prepare(`
      SELECT 1 FROM memory_write_intents WHERE actor = '${dreamAutoActor}' AND request_id = ?
      UNION ALL SELECT 1 FROM command_receipts WHERE actor = '${dreamAutoActor}' AND request_id = ? LIMIT 1`);
  }

  private async autoAdmitOne(signal: AbortSignal, getProject: (item: InboxItem) => ProjectIdentity | undefined,
    pending: InboxItem[], getReview: (item: InboxItem) => SavedReview | undefined) {
    if (!this.autoProjects.size || this.intents.autoApprovalQuotaFull(this.options.dreaming.autoApproveDailyLimit)) return false;
    const attempted = this.attemptedAutoRequests();
    for (const item of pending) {
      if (signal.aborted) return false;
      const saved = getReview(item);
      if (!saved || saved.result.status !== "ready" || !saved.result.riskTier ||
          this.rejectedAutoReviews.get(item) === saved.raw) continue;
      const second = saved.result.autoRevision;
      if (second?.status === "attempted") continue;
      const requestId = autoRequestId(item);
      if (attempted.get(requestId, requestId)) continue;
      let proposal = approvedContent(item.path, item.content);
      let review: ReadyReview = saved.result;
      let model = saved.model;
      if (this.options.dreaming.autoApproveRevised && review.recommendation === "revise" &&
          review.suggestedContent && isAutoApprovalRecord(proposal) && item.expectedTargetEtag === null) {
        const revised = automaticRevision(proposal, review.suggestedContent);
        if (!revised) {
          this.rejectedAutoReviews.set(item, saved.raw);
          continue;
        }
        if (!second) {
          const project = getProject(item);
          if (project && await this.reviewRevision(signal, item, project, saved, saved.result, revised)) return true;
          continue;
        }
        ({ result: review, model } = second);
        proposal = revised;
      }
      if (!eligibleAutoApproval(proposal, review)) {
        this.rejectedAutoReviews.set(item, saved.raw);
        continue;
      }
      const project = getProject(item);
      if (!project) continue;
      let result: ReturnType<MemoryWriteService["admitReady"]>;
      try {
        if (!this.authorizedEvidence(item, project)) continue;
        result = this.own((root, rootUuid) =>
          this.admitReady(root, rootUuid, signal, item, project, proposal, review, model, saved.raw, requestId));
      } catch (error) {
        if (error instanceof RequestError && error.errorCode === "MEMORY_RESOURCE_RESERVED") continue;
        throw error;
      }
      if (result && (result.status < 300 || result.body.errorCode === "MEMORY_WRITE_NEEDS_REVIEW")) return true;
      if (result?.body.errorCode === "MEMORY_AUTO_APPROVE_QUOTA_FULL") return false;
      if (result?.body.linkError && result.body.linkError !== "EEXIST") {
        this.options.onError?.(new Error(`文件系统不支持自动记忆入库：${item.path}`));
      }
    }
    return false;
  }

  private authorizedEvidence(item: InboxItem, project: ProjectIdentity) {
    const evidence = [];
    // A fresh cache for each check, including the final verification inside the write lock.
    const cache = new Map<string, ProjectIdentity | undefined>();
    for (const ref of item.evidenceRefs) {
      const record = this.options.review!.evidence(ref, project, this.autoProjects, cache);
      if (!record || !this.autoProjects.has(record.projectId)) return;
      evidence.push({ ref, ...record });
    }
    return evidence;
  }

  private currentAutoProposal(root: string, signal: AbortSignal, item: InboxItem, project: ProjectIdentity) {
    if (signal.aborted || this.decision(item.proposalId)) return;
    const current = inboxRecord(root, item.proposalId);
    if (current?.etag !== item.etag || current.sourceWorkstationUuid !== this.options.identity.workstationUuid) return;
    const verified = checkProjectIdentity(root, project);
    if (!verified.metadataEtag) return;
    return { current, metadataEtag: verified.metadataEtag };
  }

  private async reviewRevision(signal: AbortSignal, item: InboxItem, project: ProjectIdentity, saved: SavedReview,
    first: StoredReadyReview, revised: MemoryItem) {
    const root = this.options.root;
    if (!this.currentAutoProposal(root, signal, item, project)) return false;
    const evidence = this.authorizedEvidence(item, project);
    if (!evidence) return false;
    const store = this.options.db.prepare(`UPDATE memory_dream_reviews SET result = ?
      WHERE source_workstation_uuid = ? AND proposal_id = ? AND proposal_etag = ? AND result = ?`);
    const update = (autoRevision: AutoRevisionReview, raw: string) => {
      const result = JSON.stringify({ ...first, autoRevision });
      const updated = store.run(result, item.sourceWorkstationUuid, item.proposalId, item.etag, raw);
      return updated.changes ? result : undefined;
    };
    // Persist the attempt before calling the model so a restart cannot repeat the second review.
    const attempted = update({ status: "attempted" }, saved.raw);
    if (!attempted) return false;
    const config = this.options.dreaming;
    const model = config.model;
    let result: ReadyReview;
    try {
      result = await reviewDreamProposal(config, revised, evidence, this.options.review!.candidates(project, revised), signal);
    } catch (error) {
      if (isDreamingConfigurationError(error)) {
        // Configuration rejection did not complete a second review. Restore
        // the original suggestion so a corrected configuration can retry.
        store.run(saved.raw, item.sourceWorkstationUuid, item.proposalId, item.etag, attempted);
        throw error;
      }
      // The original review stays available for a human when the second review fails or is interrupted.
      return true;
    }
    if (this.writable && this.currentAutoProposal(root, signal, item, project)) {
      update({ status: "ready", model, result }, attempted);
    }
    return true;
  }

  private admitReady(root: string, rootUuid: string, signal: AbortSignal, item: InboxItem, project: ProjectIdentity,
    proposal: MemoryItem, review: ReadyReview, model: string, raw: string, requestId: string) {
    const current = this.currentAutoProposal(root, signal, item, project)?.current;
    if (!current || current.expectedTargetEtag !== null) return;
    const source = this.options.review!;
    const evidence = this.authorizedEvidence(current, project);
    if (!evidence) return;
    const firstSource = evidence[0];
    const singleSource = firstSource && evidence.every(record => record.projectId === firstSource.projectId) ? firstSource : undefined;
    const related = source.candidates(project, proposal, true);
    if (!autoApprovalComparisonsCurrent(proposal, review, related, path => comparisonFileEtag(root, path))) {
      this.rejectedAutoReviews.set(item, raw);
      return;
    }
    const input = { decision: "approve", content: autoApprovalContent(proposal, model),
      expectedProposalEtag: current.etag, expectedTargetEtag: null };
    const digest = requestDigest(`/internal/memory/dream/auto/${item.proposalId}`, input);
    return this.intents.run(dreamAutoActor, requestId, digest, "decide", root, rootUuid, () => {
      const target = this.decide(root, item.proposalId, input);
      if (!target?.file || target.metadata?.length) return null;
      // Keep the reviewed comparison versions bound to the write plan during recovery.
      const guards = review.compared!.map(({ path, etag: expectedEtag }) => ({ path, expectedEtag }));
      return { ...target, file: { ...target.file, createOnly: true }, guards: [...target.guards ?? [], ...guards],
        receipt: { status: 200, body: { ...target.receipt.body, proposalEtag: item.etag, reviewReason: review.reason,
          ...(singleSource ? { sourceProjectId: singleSource.projectId, projectName: singleSource.projectName } : {}) } } };
    }, undefined, { dailyLimit: this.options.dreaming.autoApproveDailyLimit });
  }

  private dismissDuplicateOne(signal: AbortSignal, getProject: (item: InboxItem) => ProjectIdentity | undefined, pending: InboxItem[]) {
    if (!this.autoDismissDuplicatesEnabled) return false;
    const attempted = this.attemptedAutoRequests();
    const duplicateLookup = this.options.review!.duplicateLookup!;
    const lookupByProject = new Map<string, ReturnType<typeof duplicateLookup>>();
    for (const item of pending) {
      if (signal.aborted) return false;
      if (item.expectedTargetEtag !== null) continue;
      const requestId = autoRequestId(item);
      if (attempted.get(requestId, requestId)) continue;
      const project = getProject(item);
      if (!project) continue;
      const proposal = approvedContent(item.path, item.content);
      let lookup = lookupByProject.get(project.key);
      if (!lookup) {
        lookup = duplicateLookup(project);
        lookupByProject.set(project.key, lookup);
      }
      const candidate = lookup(proposal);
      if (!candidate || memoryMarkdownPath(candidate.path)?.kind !== "record") continue;
      if (!this.authorizedEvidence(item, project)) continue;
      try {
        const result = this.own((root, rootUuid) => {
          const verified = this.currentAutoProposal(root, signal, item, project);
          if (!verified) return;
          let current;
          try { current = readMemoryFile(root, candidate.path); }
          catch { return; }
          if (!current || current.etag !== candidate.etag) return;
          const duplicate = parseItems(candidate.path, current.content)[0];
          if (ineffectiveness(duplicate, new Date().toISOString()) || !sameReviewContent(duplicate, proposal)) return;
          const input = { decision: "reject", expectedProposalEtag: item.etag };
          const digest = requestDigest(`/internal/memory/dream/duplicates/${item.proposalId}`, input);
          return this.intents.run(dreamAutoActor, requestId, digest, "decide", root, rootUuid, () => {
            const target = this.decide(root, item.proposalId, input);
            return target && { ...target, guards: [
              { path: `projects/${project.key}/project.meta.json`, expectedEtag: verified.metadataEtag },
              { path: candidate.path, expectedEtag: current.etag, ...(duplicate.validUntil ? { validUntil: duplicate.validUntil } : {}) },
            ] };
          });
        });
        if (result && (result.status < 300 || result.body.errorCode === "MEMORY_WRITE_NEEDS_REVIEW")) return true;
      } catch (error) {
        if (!(error instanceof RequestError && ["MEMORY_RESOURCE_RESERVED", "MEMORY_PATH_INVALID", "MEMORY_CONTENT_INVALID",
          "MEMORY_FILE_LIMIT"].includes(error.errorCode ?? ""))) throw error;
      }
    }
    return false;
  }

  private async reviewOne(signal: AbortSignal, getProject: (item: InboxItem) => ProjectIdentity | undefined,
    cache: Map<string, ProjectIdentity | undefined>, pending: InboxItem[], getReview: (item: InboxItem) => SavedReview | undefined) {
    if (signal.aborted) return;
    const review = this.options.review!;
    for (const item of pending) {
      const saved = getReview(item);
      const previous = saved?.result;
      const upgrading = previous?.status === "ready" && !previous.riskTier && this.autoProjects.size > 0;
      if (upgrading ? previous.autoUpgrade === "failed" || (previous.autoUpgrade?.retryAt ?? 0) > Date.now()
        : previous && (previous.status !== "pending" || Date.now() < previous.retryAt)) continue;
      const project = getProject(item);
      if (!project) continue;
      let result: StoredReview;
      try {
        const evidence = item.evidenceRefs.map(ref =>
          ({ ref, record: review.evidence(ref, project, upgrading ? this.autoProjects : undefined, cache) }));
        if (upgrading && !evidence.every(({ record }) => record && this.autoProjects.has(record.projectId))) continue;
        const proposal = approvedContent(item.path, item.content);
        const candidates = review.candidates(project, proposal);
        result = await reviewDreamProposal(this.options.dreaming, proposal,
          evidence.flatMap(({ ref, record }) => record ? [{ ref, text: record.text }] : []), candidates, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (isDreamingConfigurationError(error)) throw error;
        const retryAt = Date.now() + dreamRetryInterval;
        result = upgrading ? { ...previous, autoUpgrade: !previous.autoUpgrade && isRetryableDreamingError(error)
          ? { retryAt } : "failed" } : !previous && isRetryableDreamingError(error)
          ? { status: "pending", retryAt }
          : { status: "unavailable", reason: "无法读取审核材料，或模型未返回有效建议。" };
      }
      if (!signal.aborted && this.writable && !this.decision(item.proposalId) &&
        inboxRecord(this.options.root, item.proposalId)?.etag === item.etag) {
        this.options.db.prepare(`INSERT INTO memory_dream_reviews
          (source_workstation_uuid, proposal_id, proposal_etag, model, result) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(source_workstation_uuid, proposal_id, proposal_etag) DO UPDATE SET
            model = excluded.model, result = excluded.result
          WHERE memory_dream_reviews.result = ?`)
          .run(item.sourceWorkstationUuid, item.proposalId, item.etag,
            upgrading && !("riskTier" in result) ? saved!.model : this.options.dreaming.model,
            JSON.stringify(result), saved?.raw ?? null);
      }
      return;
    }
  }

  inboxCount() {
    const records = this.inboxRecords(true);
    return records.length - this.decisions(records).size;
  }

  inboxDecisionRevision() {
    const row = this.options.db.prepare("SELECT rowid AS revision FROM memory_inbox_decisions ORDER BY rowid DESC LIMIT 1").get();
    return Number(row?.revision ?? 0);
  }

  autoDismissedDuplicatesCount() {
    const row = this.options.db.prepare(`SELECT count(*) AS total FROM memory_inbox_decisions
      WHERE actor = ? AND decision = 'reject'`).get(dreamAutoActor);
    return Number(row?.total ?? 0);
  }

  recentAutoAdmissions() {
    const rows = this.options.db.prepare(`SELECT decision.proposal_id AS id, decision.decided_at AS decidedAt,
        json_extract(receipt.body, '$.path') AS path, json_extract(receipt.body, '$.sourceProjectId') AS projectId,
        json_extract(receipt.body, '$.projectName') AS projectName,
        coalesce(json_extract(receipt.body, '$.reviewReason'), json_extract(review.result, '$.reason')) AS reviewReason
      FROM memory_inbox_decisions AS decision
      JOIN command_receipts AS receipt ON receipt.actor = decision.actor AND receipt.request_id = decision.request_id
      LEFT JOIN memory_dream_reviews AS review ON review.source_workstation_uuid = ?
        AND review.proposal_id = decision.proposal_id AND review.proposal_etag = json_extract(receipt.body, '$.proposalEtag')
      WHERE decision.actor = ? AND (decision.decision = 'approve' OR
        (decision.decision = 'abandoned' AND json_extract(receipt.body, '$.autoAdmissionRetained') = 1))
      ORDER BY decision.decided_at DESC, decision.proposal_id DESC`)
      .iterate(this.options.identity.workstationUuid, dreamAutoActor);
    const admissions = [];
    const scopes = new Map<string, boolean>();
    for (const row of rows) {
      if (typeof row.path !== "string") continue;
      const location = memoryMarkdownPath(row.path);
      if (location?.kind !== "record" || !location.projectKey) continue;
      const { projectKey } = location;
      if (!scopes.has(projectKey)) scopes.set(projectKey, this.registeredScope(this.options.root, `project:${projectKey}`));
      if (!scopes.get(projectKey)) continue;
      try {
        const file = readMemoryFile(this.options.root, row.path, maximumContent);
        if (!file) continue;
        const item = parseMemoryMarkdown(row.path, file.content, file.etag);
        if (item.id !== row.id || item.status !== "active") continue;
        const { id, path, scope, title, kind, etag, evidenceRefs, admittedModel, admittedBy, trust } = item;
        admissions.push({ id, path, scope, title, kind, etag, evidenceRefs, decidedAt: row.decidedAt,
          admittedModel, admittedBy, trust,
          ...(typeof row.projectId === "string" ? { projectId: row.projectId } : {}),
          ...(typeof row.projectName === "string" ? { projectName: row.projectName } : {}),
          ...(typeof row.reviewReason === "string" ? { reviewReason: row.reviewReason } : {}) });
        if (admissions.length === 30) break;
      } catch { /* A decision can outlive a file or its parseable format. */ }
    }
    return admissions;
  }

  inbox(id?: string): { items: (InboxItem & { decision?: string; review?: DreamReview | { status: "pending" } })[] } {
    let records: NonNullable<ReturnType<typeof inboxRecord>>[];
    if (id === undefined) records = this.inboxRecords();
    else {
      const item = inboxRecord(this.options.root, id);
      records = item ? [item] : [];
    }
    const decisions = this.decisions(records);
    const reviewer = this.options.review && this.options.dreaming.enabled && this.writable ? this.options.review : undefined;
    const cache = new Map<string, ProjectIdentity | undefined>();
    return { items: records.map(item => {
      const decision = decisions.get(item.proposalId);
      if (!decision && item.sourceWorkstationUuid === this.options.identity.workstationUuid && isTasteProposal(item.proposalId)) {
        return { ...item, decision, review: {
          status: "ready" as const, recommendation: "confirm" as const, riskTier: "high" as const,
          reason: reviewReasons.taste,
          createdAt: item.createdAt,
        } };
      }
      if (decision || item.sourceWorkstationUuid !== this.options.identity.workstationUuid || !reviewer) return { ...item, decision };
      if (!reviewer.resolveProject(item.evidenceRefs, item.projectKey, cache)) {
        return { ...item, decision, review: {
          status: "ready" as const, recommendation: "check" as const, riskTier: "high" as const,
          reason: reviewReasons.unverifiedEvidence,
          createdAt: item.createdAt,
        } };
      }
      const saved = this.savedReview(item)?.result;
      if (!saved || saved.status === "pending") return { ...item, decision, review: { status: "pending" as const } };
      if (saved.status === "unavailable") return { ...item, decision, review: saved };
      const { autoUpgrade: _autoUpgrade, autoRevision: _autoRevision, ...review } = saved;
      return { ...item, decision, review: presentReview(review, item.kind) };
    }) };
  }

  private checkProject(root: string, key: string, requireExisting: boolean) {
    const identity = this.options.project(key);
    if (!identity || identity.key !== key) {
      throw new RequestError(409, "无法核对记忆文件涉及的项目身份", "MEMORY_PROJECT_MISMATCH");
    }
    const checked = checkProjectIdentity(root, identity);
    if (!checked.valid || requireExisting && !checked.exists) {
      throw new RequestError(409, "无法核对记忆文件涉及的项目身份", "MEMORY_PROJECT_MISMATCH");
    }
    return { identity, exists: checked.exists };
  }

  readFile(path: string, projectKey?: string, intentionId?: string) {
    if (path !== intentPath && !memoryMarkdownPath(path)) throw invalid("不支持此记忆文件路径");
    const content = readBytes(checkedPath(this.options.root, path), memoryReadByteLimit);
    if (content === undefined) return;
    const items = parseItems(path, content);
    if (intentionId !== undefined) {
      if (path !== intentPath) throw invalid("此文件不支持按条读取");
      const scope = projectKey === undefined ? "global" : `project:${projectKey}`;
      const matches = items.filter(item => item.id === intentionId && item.scope === scope);
      if (!matches.length) return;
      if (matches.length !== 1) throw new RequestError(409, "无法唯一定位意图条目", "MEMORY_ITEM_AMBIGUOUS");
      if (projectKey !== undefined) this.checkProject(this.options.root, projectKey, true);
      return { path, content: matches[0].content, etag: bytesHash(content) };
    }
    const keys = projectKeys(items);
    if (projectKey !== undefined && [...keys].some(key => key !== projectKey)) {
      throw new RequestError(403, "文件包含当前项目范围外的记忆", "MEMORY_PROJECT_SCOPE");
    }
    for (const key of keys) this.checkProject(this.options.root, key, true);
    return { path, content, etag: bytesHash(content) };
  }

  private projectFiles(root: string, items: MemoryItem[], previous: MemoryItem[], projectKey: unknown,
    changed = items, removed = previous) {
    const keys = projectKeys(items);
    const previousKeys = projectKeys(previous);
    if (projectKey !== undefined && !keys.has(requiredText(projectKey, "projectKey"))) {
      throw invalid("项目记忆作用域与请求不符");
    }
    const metadata: NonNullable<WritePlan["metadata"]> = [];
    const guards: FileGuard[] = [];
    for (const key of projectKeys([...removed, ...changed])) {
      const { identity, exists } = this.checkProject(root, key, previousKeys.has(key));
      const path = `projects/${key}/project.meta.json`;
      if (!exists) {
        if (projectRegistrationConflicts(root, key, changed).length) {
          throw new RequestError(409, "注册项目会激活未认领的旧记忆，请先核对", "MEMORY_PROJECT_MISMATCH");
        }
        metadata.push({ path, content: JSON.stringify(identity.metadata, null, 2) + "\n", expectedEtag: null });
      } else {
        const expectedEtag = memoryEtag(root, path);
        if (expectedEtag === null || !checkProjectIdentity(root, identity).valid) {
          throw new RequestError(409, "项目身份文件已改变", "MEMORY_PROJECT_MISMATCH");
        }
        guards.push({ path, expectedEtag });
      }
    }
    return { metadata, guards };
  }

  private itemPlan(root: string, input: Input): WritePlan | null {
    const path = requiredText(input.path, "path", 512);
    let submitted = requiredText(input.content, "content", maximumContent);
    const expectedEtag = etag(input.expectedEtag, "expectedEtag");
    if (input.endorseAutoAdmission !== undefined && typeof input.endorseAutoAdmission !== "boolean") {
      throw invalid("人工背书确认必须为布尔值");
    }
    const endorse = input.endorseAutoAdmission === true;
    let prior: MemoryItem | undefined;
    if (expectedEtag !== null && memoryMarkdownPath(path)?.kind === "record") {
      try {
        const header = readMemoryMarkdownHeader(root, path);
        if (header !== undefined) prior = parseMemoryMarkdown(path, header);
      } catch { /* Keep malformed existing files editable with their ETag. */ }
    }
    if (endorse && prior?.admittedBy !== "auto_review") throw invalid("仅可背书已有的自动入库记忆");
    if (prior?.admittedBy === "auto_review" || prior?.admittedModel !== undefined) {
      try {
        const { metadata, body } = splitMemoryMarkdown(submitted);
        metadata.id = prior.id;
        if (prior.admittedBy === "auto_review") {
          metadata.trust = endorse ? "user_explicit" : prior.trust;
          metadata.confidence = endorse ? 1 : prior.confidence;
          if (endorse) delete metadata.admitted_by;
          else metadata.admitted_by = prior.admittedBy;
        }
        if (prior.admittedModel !== undefined) metadata.admitted_model = prior.admittedModel;
        else delete metadata.admitted_model;
        submitted = `---\n${stringify(metadata)}---\n${body}`;
      } catch (error) { throw invalid((error as Error).message); }
    }
    return this.buildItemPlan(root, path, submitted, expectedEtag, input);
  }

  private buildItemPlan(root: string, path: string, submitted: string, expectedEtag: string | null, input?: Input): WritePlan | null {
    const limit = path === intentPath ? memoryReadByteLimit : maximumContent;
    const mutableScope = memoryFileCanChangeScope(path);
    const original = mutableScope ? readBytes(checkedPath(root, path), limit) : undefined;
    if (mutableScope && (original === undefined ? null : bytesHash(original)) !== expectedEtag) return null;
    const previous = original === undefined ? [] : parseItems(path, original);
    let content = submitted;
    const editsOneIntention = input?.intentionId !== undefined || input?.scope !== undefined;
    if (editsOneIntention) {
      if (path !== intentPath || original === undefined) throw invalid("仅支持编辑已有意图条目");
      const id = requiredText(input?.intentionId, "intentionId");
      const scope = writeScope(input?.scope);
      const positions = previous.flatMap((item, index) => item.id === id && item.scope === scope ? [index] : []);
      if (positions.length !== 1) throw new RequestError(409, "无法唯一定位意图条目", "MEMORY_ITEM_AMBIGUOUS");
      try {
        const metadata = parseMemoryYaml(submitted);
        const item = parseIntention(metadata);
        if (item.id !== id || item.scope !== scope) throw invalid("编辑意图条目时须保留 ID 和作用域");
        content = replaceIntention(original, positions[0], metadata);
      } catch (error) { throw invalid((error as Error).message); }
    }
    if (Buffer.byteLength(content) > limit) throw invalid("记忆文件超过长度上限");
    const items = parseItems(path, content);
    const changes = path === intentPath ? intentionChanges(previous, items) : undefined;
    const replacesIntentionsFile = input !== undefined && path === intentPath && !editsOneIntention;
    const { metadata, guards } = this.projectFiles(root, items, previous, input?.projectKey, changes?.changed,
      replacesIntentionsFile ? previous : changes?.removed);
    if (changes?.changed.length) this.checkIntentionConflicts(root, items, changes);
    const intentionGuard = path === intentPath ? undefined : this.markdownIntentionGuard(root, items[0], expectedEtag, previous[0]);
    if (intentionGuard) guards.push(intentionGuard);
    return { file: { path, content, expectedEtag }, metadata, guards, ...(mutableScope ? { priorScopesVerified: true } : {}),
      resources: [path, ...metadata.map(file => file.path)],
      receipt: { status: expectedEtag === null ? 201 : 200, body: { path, etag: bytesHash(content), ids: items.map(item => item.id) } } };
  }

  private markdownIntentionGuard(root: string, item: MemoryItem, expectedEtag: string | null, previous?: MemoryItem): FileGuard | undefined {
    if (!previous && expectedEtag !== null) {
      try {
        const header = readMemoryMarkdownHeader(root, item.path);
        if (header !== undefined) previous = parseMemoryMarkdown(item.path, header);
      } catch { /* A malformed original has no visible ID. */ }
    }
    if (previous?.id === item.id && previous.scope === item.scope) return;

    const intentions = readMemoryFile(root, intentPath);
    let candidates: MemoryItem[] = [];
    if (intentions) {
      try { candidates = parseIntentions(intentPath, intentions.content); }
      catch { /* The index also skips an invalid intentions file. */ }
    }
    if (candidates.some(other => overlaps(item, other) &&
        (other.scope === item.scope || this.registeredScope(root, other.scope)))) {
      throw invalid("记忆的可见作用域存在重复条目 ID");
    }
    return { path: intentPath, expectedEtag: intentions?.etag ?? null };
  }

  private registeredScope(root: string, scope: MemoryScope) {
    if (scope === "global") return true;
    const key = scope.slice(8);
    const identity = this.options.project(key);
    const verified = identity?.key === key ? checkProjectIdentity(root, identity) : undefined;
    return Boolean(verified?.exists && verified.valid);
  }

  private checkIntentionConflicts(root: string, items: MemoryItem[], { changed, added }: ReturnType<typeof intentionChanges>) {
    const visible = new Map<MemoryScope, boolean>([["global", true], ...changed.map(item => [item.scope, true] as const)]);
    const scopeIsVisible = (scope: MemoryScope) => {
      if (!visible.has(scope)) {
        visible.set(scope, this.registeredScope(root, scope));
      }
      return visible.get(scope);
    };
    if (changed.some(item => items.some(other => other !== item && overlaps(item, other) && scopeIsVisible(other.scope)))) {
      throw invalid("记忆文件的可见作用域存在重复条目 ID");
    }
    if (!added.length) return;
    const matchesScope = (scope: MemoryScope) => scopeIsVisible(scope) && added.some(item =>
      scope === "global" || item.scope === "global" || item.scope === scope);
    for (const path of listRecords(root)) {
      const location = memoryMarkdownPath(path);
      if (!location || location.kind !== "skill" && !matchesScope(location.projectKey ? `project:${location.projectKey}` : "global")) continue;
      let other: MemoryItem | undefined;
      try {
        const header = readMemoryMarkdownHeader(root, path);
        if (header !== undefined) other = parseMemoryMarkdown(path, header);
      } catch { continue; }
      if (other && added.some(item => overlaps(item, other)) && scopeIsVisible(other.scope)) {
        throw invalid("记忆的可见作用域存在重复条目 ID");
      }
    }
  }

  private supersede(root: string, id: string, input: Input): WritePlan | null {
    const requested = requiredText(id, "id", 256);
    const scope = writeScope(input.scope);
    const expectedEtag = etag(input.expectedEtag, "expectedEtag");
    if (expectedEtag === null) throw invalid("标为过时需提供当前 ETag");
    const supersededBy = input.supersededBy === undefined || input.supersededBy === null ? null :
      requiredText(input.supersededBy, "supersededBy");
    if (requested === supersededBy) throw invalid("替代条目不能指向自身");
    const paths = input.path === undefined ? listRecords(root) : [requiredText(input.path, "path", 512)];
    const matches = paths.flatMap(path => {
      if (!memoryMarkdownPath(path) && path !== intentPath) return [];
      try {
        const file = readMemoryFile(root, path, path === intentPath ? memoryReadByteLimit : maximumContent);
        return file ? parseItems(path, file.content).flatMap((item, position) =>
          item.id === requested && (scope === undefined || item.scope === scope) ? [{ item, position, content: file.content }] : []) : [];
      } catch { return []; }
    });
    if (matches.length !== 1) throw new RequestError(409, "无法唯一定位记忆条目", "MEMORY_ITEM_AMBIGUOUS");
    const { item, content, position } = matches[0];
    if (item.etag !== expectedEtag) return null;
    return this.buildItemPlan(root, item.path, supersedeContent(item, content, supersededBy, position), expectedEtag);
  }

  private decide(root: string, id: string, input: Input): WritePlan | null {
    const proposal = inboxRecord(root, proposalId(id));
    if (!proposal) throw new RequestError(404, "未找到提案", "MEMORY_PROPOSAL_MISSING");
    if (proposal.sourceWorkstationUuid !== this.options.identity.workstationUuid) {
      throw new RequestError(403, "请在提案来源工作机处理", "MEMORY_PROPOSAL_FOREIGN");
    }
    const decision = input.decision;
    if (decision !== "approve" && decision !== "reject") throw invalid("请选择批准或驳回");
    const expectedProposalEtag = etag(input.expectedProposalEtag, "expectedProposalEtag");
    if (expectedProposalEtag === null) throw invalid("处理提案需提供当前 ETag");
    const path = inboxPath(id);
    const common = {
      remove: { path, expectedEtag: expectedProposalEtag },
      resources: [path, `proposal:${id}`],
      inbox: { proposalId: id, decision },
      receipt: { status: 200, body: { proposalId: id, decision, path: proposal.path } },
    } satisfies WritePlan;
    if (decision === "reject") return common;
    const expectedEtag = etag(input.expectedTargetEtag, "expectedTargetEtag");
    if (expectedEtag !== proposal.expectedTargetEtag) {
      throw new RequestError(409, "审批目标 ETag 与提案记录不符", "MEMORY_FILE_CONFLICT");
    }
    const content = input.content === undefined ? proposal.content : requiredText(input.content, "content", maximumContent);
    const item = approvedContent(proposal.path, content);
    if (item.id !== id || JSON.stringify(item.evidenceRefs) !== JSON.stringify(proposal.evidenceRefs)) {
      throw invalid("编辑提案须保留提案 ID 与原证据");
    }
    if (isTasteProposal(id)) {
      if (item.kind !== "preference") throw invalid("轨迹偏好提案须保留 preference 类型");
      this.checkTasteApprovalEvidence(root, proposal);
    }
    const target = this.itemPlan(root, { path: proposal.path, content, expectedEtag });
    if (!target) return null;
    return { ...target, ...common, resources: [...common.resources, ...target.resources] };
  }

  private checkTasteApprovalEvidence(root: string, proposal: InboxItem) {
    const direct = /^wr:\/\/([^/]+)\/task\/([^/]+)\/assignment\/([^/]+)$/u.exec(proposal.evidenceRefs[0]);
    const taste = this.options.taste;
    const task = direct?.[1] === this.options.identity.workstationUuid
      ? taste?.read(taste.locate?.(direct[3]) ?? direct[2]) : undefined;
    if (!task || !direct || task.project.key !== proposal.projectKey ||
        !checkTrajectoryProject(root, task.project) ||
        !hasDirectTasteEvidence(task, direct[3])) {
      throw new RequestError(409, "轨迹偏好的用户纠偏证据已失效，请核对后驳回提案", "MEMORY_EVIDENCE_MISSING");
    }
  }

  private beginTasteBatch() {
    const batch: TasteBatch = { lookupByProject: new Map() };
    this.tasteBatch = batch;
    return () => {
      if (this.tasteBatch === batch) this.tasteBatch = undefined;
    };
  }

  private pendingTasteKeys() {
    const now = new Date().toISOString();
    const pending = new Map<string, Set<string>>();
    const records = this.inboxRecords(true);
    const decisions = this.decisions(records);
    for (const record of records) {
      if (record.kind !== "preference" || decisions.has(record.proposalId)) continue;
      const existing = approvedContent(record.path, record.content);
      if (ineffectiveness(existing, now)) continue;
      const key = reviewContentKey(existing);
      let ids = pending.get(key);
      if (!ids) pending.set(key, ids = new Set());
      ids.add(record.proposalId);
    }
    return pending;
  }

  private duplicateTaste(root: string, project: ProjectIdentity, item: MemoryItem) {
    const batch: TasteBatch = this.tasteBatch ?? { lookupByProject: new Map() };
    let lookup = batch.lookupByProject.get(project.key);
    if (!lookup) {
      lookup = this.options.review?.duplicateLookup?.(project);
      if (!lookup) throw new RequestError(503, "项目偏好索引暂不可用，请稍后重试", "MEMORY_INDEX_UNAVAILABLE");
      batch.lookupByProject.set(project.key, lookup);
    }
    const now = new Date().toISOString();
    const duplicate = lookup(item);
    if (duplicate) {
      const current = readMemoryFile(root, duplicate.path);
      if (current?.etag === duplicate.etag && !ineffectiveness(duplicate, now)) return true;
    }

    // The batch shares a single snapshot. Recheck only exact matches before
    // suppressing a proposal since an external sync may have edited the files.
    const pending = batch.pending ??= this.pendingTasteKeys();
    const key = reviewContentKey(item);
    for (const id of pending.get(key) ?? []) {
      if (this.decision(id)) continue;
      let current: InboxItem | undefined;
      try { current = inboxRecord(root, id); }
      catch { continue; }
      if (!current) continue;
      const existing = approvedContent(current.path, current.content);
      if (!ineffectiveness(existing, now) && sameReviewContent(existing, item)) return true;
    }
    return false;
  }

  private rememberTastePublication(item: MemoryItem) {
    const pending = this.tasteBatch?.pending;
    if (!pending) return;
    const key = reviewContentKey(item);
    let ids = pending.get(key);
    if (!ids) pending.set(key, ids = new Set());
    ids.add(item.id);
  }

  private proposalWritePlan(root: string, proposal: Omit<DreamProposal, "expectedTargetEtag">): WritePlan {
    const path = inboxPath(proposal.proposalId);
    const content = JSON.stringify({ ...proposal, expectedTargetEtag: memoryEtag(root, proposal.path) }, null, 2) + "\n";
    return {
      resources: [path, `proposal:${proposal.proposalId}`], file: { path, expectedEtag: null, content },
      receipt: { status: 201, body: { proposalId: proposal.proposalId } },
    };
  }

  private publishTaste(draft: TasteDraft, project: ProjectIdentity): "done" | "skip" | "review" {
    const { requestId, directId: _directId, reviewIds: _reviewIds, ...proposal } = draft;
    const digest = requestDigest("/internal/memory/dream/proposal", proposal);
    const prior = this.intents.prior(ownerActor, requestId, digest);
    if (prior) return prior.status < 300 ? "done" : "skip";
    return this.own((root, rootUuid) => {
      const item = approvedContent(proposal.path, proposal.content);
      if (!isTasteProposal(proposal.proposalId) || item.id !== proposal.proposalId || item.kind !== "preference" ||
          proposal.sourceWorkstationUuid !== this.options.identity.workstationUuid ||
          item.scope !== `project:${project.key}` || proposal.path !== `projects/${project.key}/facts/${item.id}.md` ||
          JSON.stringify(item.evidenceRefs) !== JSON.stringify(proposal.evidenceRefs)) throw invalid("轨迹偏好提案无效");
      if (!hasMemoryWriteIntent(this.options.db, ownerActor, requestId)) {
        if (!checkTrajectoryProject(root, project)) return "skip";
        if (this.decision(proposal.proposalId)) return "done";
        const existing = inboxRecord(root, proposal.proposalId);
        if (existing?.sourceWorkstationUuid === proposal.sourceWorkstationUuid && existing.path === proposal.path) return "done";
        if (existing || this.duplicateTaste(root, project, item)) return "skip";
      }
      const result = this.intents.run(ownerActor, requestId, digest, "dream_proposal", root, rootUuid,
        () => this.proposalWritePlan(root, proposal));
      if (result.status < 300) this.rememberTastePublication(item);
      if (result.body.errorCode === "MEMORY_WRITE_NEEDS_REVIEW") return "review";
      return result.status < 300 ? "done" : "skip";
    });
  }

  private publish(draft: Omit<DreamProposal, "expectedTargetEtag"> & { requestId?: string }) {
    this.own((root, rootUuid) => {
      const item = approvedContent(draft.path, draft.content);
      const identity = this.options.project(item.scope.slice(8));
      if (!identity || !checkProjectIdentity(root, identity).valid) return;
      if (this.decision(draft.proposalId)) return;
      const { requestId = draft.proposalId, ...proposal } = draft;
      const digest = requestDigest("/internal/memory/dream/proposal", proposal);
      const result = this.intents.run(ownerActor, requestId, digest, "dream_proposal", root, rootUuid, () => {
        const existing = inboxRecord(root, draft.proposalId);
        if (existing?.sourceWorkstationUuid === draft.sourceWorkstationUuid && existing.path === draft.path) {
          return { resources: [], receipt: { status: 200, body: { proposalId: draft.proposalId } } };
        }
        return this.proposalWritePlan(root, proposal);
      });
      if (result.body.errorCode === "MEMORY_WRITE_NEEDS_REVIEW") {
        throw new RequestError(409, "Dreaming 提案写入待核对", "MEMORY_WRITE_NEEDS_REVIEW");
      }
    });
  }

  execute(actor: string, requestId: string, target: string, input: Input, resolveClip?: () => ClipSource) {
    const digest = requestDigest(target, input);
    const prior = this.intents.prior(actor, requestId, digest);
    if (prior) return prior;
    return this.own((root, rootUuid) => {
      if (target === "/api/memory/dream") {
        if (!this.options.dreaming.enabled) throw new RequestError(409, "Dreaming 未启用", "MEMORY_DREAM_DISABLED");
        const response = writeMemoryCommand(this.options.db, actor, requestId, digest, () => {
          const paused = this.dream.requestRun();
          if (paused) return { status: 503, body: { error: paused, errorCode: "DREAMING_CONFIGURATION_ERROR" } };
          return { status: 202, body: { requestId } };
        });
        if (response.status === 202) queueMicrotask(() => this.dream.wake());
        return response;
      }
      const route = /^\/api\/memory\/(items|inbox|write-intents)\/([^/]+)\/(supersede|decide|resolve)$/.exec(target);
      const id = route?.[2] ? decodeURIComponent(route[2]) : undefined;
      if (route?.[1] === "write-intents" && route[3] === "resolve") {
        const resolution = input.resolution;
        if (resolution !== "applied" && resolution !== "keep_current") {
          return writeMemoryCommand(this.options.db, actor, requestId, digest, () => ({ status: 422,
            body: { error: "请选择人工结清结果", errorCode: "MEMORY_CONTENT_INVALID" } }));
        }
        const originalActor = input.originalActor === undefined ? actor : input.originalActor;
        if (originalActor !== actor && originalActor !== dreamAutoActor) throw invalid("不支持结清该操作者的记忆写入");
        return this.intents.resolve(actor, requestId, digest, id!, resolution, root, rootUuid, originalActor);
      }
      if (target === "/api/memory/items") {
        return this.intents.run(actor, requestId, digest, "item", root, rootUuid, () => this.itemPlan(root, input));
      }
      if (target === "/api/memory/evidence/clip") {
        return this.intents.run(actor, requestId, digest, "clip", root, rootUuid, () => {
          const source = resolveClip?.() ?? { content: requiredText(input.content, "content", 32 * 1024), trust: "user_explicit" };
          if (source.evidenceRefs?.some(ref => !validEvidenceRef(ref))) throw invalid("无效的摘录证据");
          const clip = makeClip(actor, requestId, source, this.options.identity.workstationUuid, this.options.identity.dbUuid);
          return { resources: ["l0/external.jsonl"], clip, receipt: clipReceipt(clip) };
        });
      }
      if (route?.[1] === "items" && route[3] === "supersede") {
        return this.intents.run(actor, requestId, digest, "supersede", root, rootUuid, () => this.supersede(root, id!, input));
      }
      if (route?.[1] === "inbox" && route[3] === "decide") {
        return this.intents.run(actor, requestId, digest, "decide", root, rootUuid, () => {
          const decided = this.decision(id!);
          if (decided) {
            const result = { status: 409, body: { error: "提案已处理",
              errorCode: "MEMORY_PROPOSAL_DECIDED", decision: decided.decision } };
            return { resources: [], receipt: result };
          }
          this.intents.requireUnreserved(`proposal:${proposalId(id!)}`);
          return this.decide(root, id!, input);
        });
      }
      throw new RequestError(404, "未知记忆写入操作");
    });
  }
}
