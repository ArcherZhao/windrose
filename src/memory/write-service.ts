import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import { RequestError } from "../server/request-error.ts";
import type { DreamingConfig } from "./config.ts";
import { reviewDreamProposal, type DreamReview } from "./dream-review.ts";
import { Dreamer, dreamRetryInterval, type DreamProposal, type DreamSourceEvidence } from "./dreamer.ts";
import { isRetryableDreamingError, type requestDream } from "./dreamer-runner.ts";
import { listMemoryDirectories, listMemoryFiles, memoryPath, memoryReadByteLimit, readMemoryFile, readMemoryMarkdownHeader } from "./fs-store.ts";
import { projectRegistrationConflicts } from "./legacy-migration.ts";
import { intentionsPath as intentPath, memoryFileCanChangeScope, memoryMarkdownPath, parseIntention, parseIntentions,
  parseMemoryMarkdown, parseMemoryScope, parseMemoryYaml, replaceIntention, splitMemoryMarkdown, validEvidenceRef } from "./markdown-store.ts";
import { checkProjectIdentity } from "./project-key.ts";
import { checkedPath, readBytes, rootOwner, uuidV4, withRootOwner, type WriteIdentity } from "./root-owner.ts";
import type { MemoryItem, MemoryScope, ProjectIdentity } from "./types.ts";
import { bytesHash, clipReceipt, makeClip, memoryEtag, MemoryWriteIntents, readClip, requestDigest,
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
  review?: {
    projects: () => ProjectIdentity[];
    evidence: (ref: string, project: ProjectIdentity) => string | undefined;
    candidates: (project: ProjectIdentity, proposal: MemoryItem) => MemoryItem[];
  };
};
type Input = Record<string, unknown>;
type StoredReview = DreamReview | { status: "pending"; retryAt: number };
const ownerActor = "owner";
const proposalName = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const maximumContent = 256 * 1024;
const inboxPath = (id: string) => `inbox/${id}.json`;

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
  private inboxCache = new Map<string, { version: string; item: ReturnType<typeof inboxRecord> }>();
  private recoveryTimer?: ReturnType<typeof setInterval>;

  constructor(options: WriteOptions) {
    this.options = options;
    this.intents = new MemoryWriteIntents(options.db, options.identity.dbUuid, options.backupRoot, options.legacyMigrationProject);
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
      review: options.review && (signal => this.reviewOne(signal)),
    });
  }

  get writable() {
    if (this.options.readOnly) return false;
    try {
      const owner = rootOwner(this.options.root);
      return !owner || owner.dbUuid === this.options.identity.dbUuid && owner.workstationUuid === this.options.identity.workstationUuid;
    } catch { return false; }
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
      writeIntents: this.intents.list(ownerActor, root, owner?.rootUuid),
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

  private savedReview(item: NonNullable<ReturnType<typeof inboxRecord>>): StoredReview | undefined {
    const row = this.options.db.prepare(`SELECT result FROM memory_dream_reviews
      WHERE source_workstation_uuid = ? AND proposal_id = ? AND proposal_etag = ?`)
      .get(item.sourceWorkstationUuid, item.proposalId, item.etag);
    return row ? JSON.parse(String(row.result)) as StoredReview : undefined;
  }

  private async reviewOne(signal: AbortSignal) {
    const review = this.options.review;
    if (!review || !this.writable) return;
    const projects = new Map(review.projects().map(project => [project.key, project]));
    if (!projects.size) return;
    const records = this.inboxRecords(true);
    const decisions = this.decisions(records);
    for (const item of records) {
      const project = projects.get(item.projectKey);
      if (!project || item.sourceWorkstationUuid !== this.options.identity.workstationUuid || decisions.has(item.proposalId)) continue;
      const saved = this.savedReview(item);
      if (saved && (saved.status !== "pending" || Date.now() < saved.retryAt)) continue;
      let result: StoredReview;
      try {
        const proposal = approvedContent(item.path, item.content);
        const evidence = item.evidenceRefs.flatMap(ref => {
          const text = review.evidence(ref, project);
          return text === undefined ? [] : [{ ref, text }];
        });
        const candidates = review.candidates(project, proposal);
        result = await reviewDreamProposal(this.options.dreaming, proposal, evidence, candidates, signal);
      } catch (error) {
        if (signal.aborted) return;
        result = !saved && isRetryableDreamingError(error)
          ? { status: "pending", retryAt: Date.now() + dreamRetryInterval }
          : { status: "unavailable", reason: "无法读取审核材料，或模型未返回有效建议。" };
      }
      if (!signal.aborted && this.writable && !this.decision(item.proposalId) &&
        inboxRecord(this.options.root, item.proposalId)?.etag === item.etag) {
        this.options.db.prepare(`INSERT INTO memory_dream_reviews
          (source_workstation_uuid, proposal_id, proposal_etag, model, result) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(source_workstation_uuid, proposal_id, proposal_etag) DO UPDATE SET
            model = excluded.model, result = excluded.result
          WHERE json_extract(memory_dream_reviews.result, '$.status') = 'pending'`)
          .run(item.sourceWorkstationUuid, item.proposalId, item.etag, this.options.dreaming.model, JSON.stringify(result));
      }
      return;
    }
  }

  inboxCount() {
    const records = this.inboxRecords(true);
    return records.length - this.decisions(records).size;
  }

  inbox(id?: string) {
    let records: NonNullable<ReturnType<typeof inboxRecord>>[];
    if (id === undefined) records = this.inboxRecords();
    else {
      const item = inboxRecord(this.options.root, id);
      records = item ? [item] : [];
    }
    const decisions = this.decisions(records);
    const reviewKeys = this.options.review && this.options.dreaming.enabled && this.writable
      ? new Set(this.options.review.projects().map(project => project.key)) : undefined;
    return { items: records.map(item => {
      const decision = decisions.get(item.proposalId);
      const enabled = !decision && item.sourceWorkstationUuid === this.options.identity.workstationUuid && reviewKeys?.has(item.projectKey);
      if (!enabled) return { ...item, decision };
      const saved = this.savedReview(item);
      return { ...item, decision, review: saved && saved.status !== "pending" ? saved : { status: "pending" as const } };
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
    const submitted = requiredText(input.content, "content", maximumContent);
    const expectedEtag = etag(input.expectedEtag, "expectedEtag");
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
    const target = this.itemPlan(root, { path: proposal.path, content, expectedEtag });
    if (!target) return null;
    return { ...target, ...common, resources: [...common.resources, ...target.resources] };
  }

  private publish(draft: Omit<DreamProposal, "expectedTargetEtag"> & { requestId?: string }) {
    this.own((root, rootUuid) => {
      const item = approvedContent(draft.path, draft.content);
      const identity = this.options.project(item.scope.slice(8));
      if (!identity || !checkProjectIdentity(root, identity).valid) return;
      const path = inboxPath(draft.proposalId);
      if (this.decision(draft.proposalId)) return;
      const { requestId = draft.proposalId, ...proposal } = draft;
      const digest = requestDigest("/internal/memory/dream/proposal", proposal);
      const result = this.intents.run(ownerActor, requestId, digest, "dream_proposal", root, rootUuid, () => {
        const existing = inboxRecord(root, draft.proposalId);
        if (existing?.sourceWorkstationUuid === draft.sourceWorkstationUuid && existing.path === draft.path) {
          return { resources: [], receipt: { status: 200, body: { proposalId: draft.proposalId } } };
        }
        const content = JSON.stringify({ ...proposal, expectedTargetEtag: memoryEtag(root, proposal.path) }, null, 2) + "\n";
        return {
          resources: [path, `proposal:${draft.proposalId}`], file: { path, expectedEtag: null, content },
          receipt: { status: 201, body: { proposalId: draft.proposalId } },
        };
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
          this.dream.requestRun();
          return { status: 202, body: { requestId } };
        });
        queueMicrotask(() => this.dream.wake());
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
        return this.intents.resolve(actor, requestId, digest, id!, resolution, root, rootUuid);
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
