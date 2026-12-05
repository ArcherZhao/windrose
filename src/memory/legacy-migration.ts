import { lstatSync, readdirSync, type Dirent } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isMap, isSeq, parseDocument, stringify } from "yaml";
import { contentHash, memoryPath, readMemoryFile, readMemoryMarkdownHeader } from "./fs-store.ts";
import { intentionsPath, memoryMarkdownPath, parseIntentions, parseMemoryMarkdown, parseMemoryRelations, parseMemoryYaml,
  splitMemoryMarkdown } from "./markdown-store.ts";
import { isCurrentGitProjectKey, isProjectKey, matchingProjectMetadata, projectMetadataByteLimit } from "./project-key.ts";
import type { MemoryItem, ProjectIdentity } from "./types.ts";
import type { FileGuard } from "./write-intent.ts";

export type LegacyMigrationTarget = { projectId: string; name: string; identity: ProjectIdentity };
export type LegacySourceProof = { etag: string; dev: string; ino: string };
export type LegacyClaim = { sourceKey: string; entry: string; targetKey: string;
  sourceId?: string; stableSourceId?: string; targetId?: string; targetPath?: string;
  sourceProof?: LegacySourceProof; state?: "completed" | "inflight" | "retained" };
type ScopeItem = Pick<MemoryItem, "path" | "id" | "scope" | "fingerprint">;
export type LegacyMigrationRecovery = { projectId: string; targetIdentity: Pick<ProjectIdentity, "key" | "metadata">;
  registersProject: boolean; entries: { path: string; id?: string; replacement?: ScopeItem }[] };
type EvidenceProject = { projectId: string; projectKey?: string };
export type LegacyMigrationContext = {
  root: string;
  targets: LegacyMigrationTarget[];
  evidence?: (ref: string) => EvidenceProject | undefined;
  evidenceBatch?: (refs: Iterable<string>) => ReadonlyMap<string, EvidenceProject>;
  claims?: LegacyClaim[];
};
type MigrationRequest = { sourceKey: string; projectId: string; entries: string[] };
type MemoryFile = NonNullable<ReturnType<typeof readMemoryFile>>;
type PlannedFile = FileGuard & { content: string };
type Entry = { entry: string; file: MemoryFile; item?: MemoryItem };
type Evidence = EvidenceProject & { ref: string };
type MigrationChange = {
  entry: string; sourcePath: string; targetPath: string; sourceScope: string; targetScope: string;
  sourceId?: string; stableSourceId?: string; targetId?: string; evidenceRefs: string[];
  sourceProof?: LegacySourceProof; claimedTargetKeys: string[];
  sourceSupersededBy?: string; targetSupersededBy?: string;
  status: "create" | "append" | "unchanged";
};

const maxEntries = 32;
const writtenFileLimit = 2 * 1024 * 1024;
const scanFileLimit = 4096;
const scanByteLimit = 32 * 1024 * 1024;
const writeByteLimit = 8 * 1024 * 1024;
const metadataName = "project.meta.json";
const relationsName = "relations.yaml";
const systemPaths = ["system/USER.md", "system/PREFERENCES.md", "system/GLOSSARY.md"];

const isGitKey = (key: string) => key.startsWith("git~") && isProjectKey(key);
const scoped = (key: string) => `project:${key}` as const;
const projectRelative = (key: string, path: string) => `projects/${key}/${path}`;

class ScanLimit extends Error {}

class MemoryScan {
  readonly warnings = new Set<string>();
  readonly files = new Map<string, MemoryFile | undefined | Error>();
  private readonly headers = new Map<string, MemoryItem | undefined | Error>();
  private readBytes = 0;
  private visited = 0;
  private readonly root: string;

  constructor(root: string) { this.root = root; }

  read(path: string) {
    if (!this.files.has(path)) {
      if (this.files.size >= scanFileLimit) throw new ScanLimit("旧记忆盘点超出文件数量上限");
      let value: MemoryFile | undefined | Error;
      try { value = readMemoryFile(this.root, path, path.endsWith(`/${metadataName}`) ? projectMetadataByteLimit : undefined,
        this.reserveBytes); }
      catch (error) { value = error instanceof Error ? error : new Error("记忆文件读取失败"); }
      this.files.set(path, value);
    }
    const result = this.files.get(path);
    if (result instanceof Error) throw result;
    return result;
  }

  header(path: string) {
    if (!this.headers.has(path)) {
      try {
        const result = this.files.has(path) ? this.read(path)?.content : readMemoryMarkdownHeader(this.root, path, this.reserveBytes);
        this.headers.set(path, result === undefined ? undefined : parseMemoryMarkdown(path, result));
      } catch (error) {
        this.headers.set(path, error instanceof Error ? error : new Error("记忆文件头读取失败"));
      }
    }
    const result = this.headers.get(path);
    if (result instanceof Error) throw result;
    return result;
  }

  private reserveBytes = (size: number) => {
    if (this.readBytes + size > scanByteLimit) throw new ScanLimit("旧记忆盘点超出文件内容总量上限");
    this.readBytes += size;
  };

  directory(path: string): Dirent[] {
    const filename = memoryPath(this.root, path);
    const stat = lstatSync(filename, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory()) throw new Error("记忆目录无效");
    const members = readdirSync(filename, { withFileTypes: true });
    this.visited += members.length;
    if (this.visited > scanFileLimit * 2) throw new ScanLimit("旧记忆盘点超出目录条目上限");
    return members.sort((left, right) => left.name.localeCompare(right.name, "en"));
  }

  existsDirectory(path: string) {
    const stat = lstatSync(memoryPath(this.root, path), { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error("记忆目录无效");
    return Boolean(stat);
  }

  attempt<T>(path: string, read: () => T): T | undefined {
    try { return read(); }
    catch (error) {
      if (error instanceof ScanLimit) throw error;
      this.warnings.add(`无法安全读取或解析：${path}`);
    }
  }
}

function projectEntries(scan: MemoryScan, key: string) {
  const directory = `projects/${key}`;
  const members = scan.attempt(directory, () => scan.directory(directory)) ?? [];
  const supported = new Set([metadataName, relationsName, "CONVENTIONS.md", "decisions", "facts"]);
  for (const member of members) {
    if (!supported.has(member.name)) scan.warnings.add(`未识别的项目记忆路径：${directory}/${member.name}`);
  }
  const paths = ["CONVENTIONS.md", relationsName];
  for (const section of ["decisions", "facts"]) {
    const path = `${directory}/${section}`;
    for (const member of scan.attempt(path, () => scan.directory(path)) ?? []) {
      const entry = `${section}/${member.name}`;
      if (!member.isFile() || !memoryMarkdownPath(`${directory}/${entry}`)) {
        scan.warnings.add(`未识别或不安全的项目记忆路径：${directory}/${entry}`);
        continue;
      }
      paths.push(entry);
    }
  }
  return paths;
}

function commonMarkdownPaths(scan: MemoryScan) {
  const common = [...systemPaths];
  for (const member of scan.attempt("skills", () => scan.directory("skills")) ?? []) {
    const path = `skills/${member.name}/SKILL.md`;
    if (member.isDirectory() && memoryMarkdownPath(path)) common.push(path);
    else scan.warnings.add(`未识别或不安全的技能路径：skills/${member.name}`);
  }
  return common;
}

function loadEntry(scan: MemoryScan, entry: string, path: string): Entry[] {
  return scan.attempt(path, () => {
    const file = scan.read(path);
    if (!file) return [];
    if (entry === relationsName) {
      parseMemoryRelations(file.content);
      return [{ entry, file }];
    }
    return [{ entry, file, item: parseMemoryMarkdown(path, file.content, file.etag) }];
  }) ?? [];
}

function intentionEntries(scan: MemoryScan): Entry[] {
  return scan.attempt(intentionsPath, () => {
    const file = scan.read(intentionsPath);
    return file ? parseIntentions(intentionsPath, file.content, file.etag)
      .map(item => ({ entry: `${intentionsPath}#${item.id}`, file, item })) : [];
  }) ?? [];
}

function records(scan: MemoryScan, key: string): Entry[] {
  return projectEntries(scan, key).flatMap(entry => loadEntry(scan, entry, projectRelative(key, entry)));
}

function* evidenceReferences(entries: Iterable<Entry>) {
  for (const entry of entries) yield* entry.item?.evidenceRefs ?? [];
}

function evidenceFor(context: LegacyMigrationContext, entries: Iterable<Entry>): LegacyMigrationContext["evidence"] {
  const batch = context.evidenceBatch?.(evidenceReferences(entries));
  return batch ? ref => batch.get(ref) : context.evidence;
}

function evidenceOf(entry: Entry, lookup: LegacyMigrationContext["evidence"]): Evidence[] {
  if (!lookup) return [];
  return (entry.item?.evidenceRefs ?? []).flatMap(ref => {
    const evidence = lookup(ref);
    return evidence ? [{ ref, ...evidence }] : [];
  });
}

function entryClass(entry: string) {
  if (entry.startsWith("skills/")) return "skill";
  if (entry.startsWith(`${intentionsPath}#`)) return "intention";
  if (entry === "CONVENTIONS.md" || entry === relationsName) return entry;
  return "record";
}

function stableEntryId(entry: Entry) {
  if (entry.item?.kind === "intention" || entryClass(entry.entry) === "record") return entry.item?.id;
  if (entry.item?.kind === "skill" && Object.hasOwn(splitMemoryMarkdown(entry.file.content).metadata, "id")) return entry.item.id;
}

function sourceProof({ etag, dev, ino }: MemoryFile): LegacySourceProof {
  return { etag, dev, ino };
}

function recordedStableId(claim: LegacyClaim) {
  if (claim.stableSourceId) return claim.stableSourceId;
  const kind = entryClass(claim.entry);
  if (kind === "record" || kind === "intention") return claim.sourceId;
  if (kind === "skill" && claim.sourceId !== `skill:${memoryMarkdownPath(claim.entry)?.slug}`) return claim.sourceId;
}

function claimedEntries(claims: LegacyClaim[], entry: Entry, stableId: string | undefined) {
  return claims.filter(claim => claim.entry === entry.entry || Boolean(stableId && recordedStableId(claim) === stableId));
}

function claimedKeys(claims: LegacyClaim[]) {
  return [...new Set(claims.map(claim => claim.targetKey))].sort();
}

function sourceMetadata(scan: MemoryScan, key: string) {
  const path = projectRelative(key, metadataName);
  return scan.attempt(path, () => {
    const file = scan.read(path);
    if (!file) return "missing" as const;
    const metadata = JSON.parse(file.content);
    if (metadata?.kind !== "git" || typeof metadata.canonicalOriginUrl !== "string") {
      throw new Error("旧项目元数据无效");
    }
    return isCurrentGitProjectKey(key, metadata.canonicalOriginUrl) ? "verified-key" as const : "legacy" as const;
  }) ?? "invalid";
}

export function inventoryLegacyMemory(context: LegacyMigrationContext) {
  const scan = new MemoryScan(context.root);
  const claims = new Map<string, LegacyClaim[]>();
  for (const claim of context.claims ?? []) {
    const group = claims.get(claim.sourceKey) ?? [];
    group.push(claim);
    claims.set(claim.sourceKey, group);
  }
  const active = new Set(context.targets.map(target => target.identity.key));
  const keys = new Set<string>();
  for (const member of scan.attempt("projects", () => scan.directory("projects")) ?? []) {
    if (!isGitKey(member.name) || active.has(member.name)) continue;
    if (member.isDirectory()) keys.add(member.name);
    else scan.warnings.add(`无法安全盘点旧项目目录：projects/${member.name}`);
  }
  const common = new Map<string, Entry[]>();
  const legacyKey = (item?: MemoryItem) => {
    if (!item || item.scope === "global") return;
    const key = item.scope.slice(8);
    if (isGitKey(key) && !active.has(key)) return key;
  };
  const scopedSkills = commonMarkdownPaths(scan).flatMap(path => {
    if (!legacyKey(scan.attempt(path, () => scan.header(path)))) return [];
    return loadEntry(scan, path, path);
  });
  for (const entry of [...scopedSkills, ...intentionEntries(scan)]) {
    const key = legacyKey(entry.item);
    if (!key) continue;
    keys.add(key);
    const found = common.get(key) ?? [];
    found.push(entry);
    common.set(key, found);
  }
  const discovered = [...keys].sort().map(sourceKey => ({ sourceKey, metadata: sourceMetadata(scan, sourceKey),
    entries: [...records(scan, sourceKey), ...(common.get(sourceKey) ?? [])] }));
  const lookupEvidence = evidenceFor(context, discovered.flatMap(source => source.entries));
  const sources = discovered.map(({ sourceKey, metadata, entries: sourceEntries }) => {
    const entries = sourceEntries.map(entry => ({
      entry: entry.entry, path: entry.file.path, id: entry.item?.id, kind: entry.item?.kind ?? "relations",
      evidence: evidenceOf(entry, lookupEvidence), evidenceRefs: entry.item?.evidenceRefs ?? [],
      claimedTargetKeys: claimedKeys(claimedEntries(claims.get(sourceKey) ?? [], entry, stableEntryId(entry))),
    }));
    const evidenceByRef = new Map(entries.flatMap(entry => entry.evidence.map(item => [item.ref, item] as const)));
    const observations = [...evidenceByRef.values()];
    const candidates = context.targets.flatMap(({ projectId, name, identity }) => {
      const evidence = observations.filter(item => item.projectKey && item.projectKey !== sourceKey
        ? item.projectKey === identity.key : item.projectId === projectId);
      const keyHint = identity.legacyKeys?.includes(sourceKey) ?? false;
      return keyHint || evidence.length ? [{ projectId, name, projectKey: identity.key, keyHint, evidence }] : [];
    }).sort((a, b) => a.projectId.localeCompare(b.projectId, "en"));
    const proven = new Set(observations.flatMap(item => item.projectKey && item.projectKey !== sourceKey ? [item.projectKey] : []));
    return { sourceKey, metadata, eligibleForClaim: metadata !== "verified-key", candidates, entries,
      ambiguousCandidates: new Set(candidates.map(item => item.projectKey)).size > 1,
      mixedEvidence: proven.size > 1 || new Set(candidates.filter(item => item.evidence.length).map(item => item.projectKey)).size > 1 ||
        candidates.some(item => proven.size > 0 && !proven.has(item.projectKey)) };
  });
  return { sources, warnings: [...scan.warnings] };
}

function copiedIdentity(sourceKey: string, targetKey: string, entry: Entry) {
  const hash = contentHash(JSON.stringify([sourceKey, targetKey, entry.entry, entry.item?.id])).slice(0, 32);
  const slug = `migrated-${hash}`;
  if (entry.item?.kind === "skill") return { path: `skills/${slug}/SKILL.md`, id: `skill:${slug}` };
  if (entry.item?.kind === "intention") return { path: intentionsPath, id: slug };
  const path = projectRelative(targetKey, entry.entry);
  const id = entry.item?.staticName === "CONVENTIONS" && !Object.hasOwn(splitMemoryMarkdown(entry.file.content).metadata, "id")
    ? `conventions:${contentHash(targetKey).slice(0, 16)}` : entry.item?.id;
  return { path, id };
}

function copiedMarkdown(entry: Entry, scope: string, id: string | undefined, supersededBy: string | undefined) {
  const { metadata, body } = splitMemoryMarkdown(entry.file.content);
  const rewriteScope = entry.item?.kind === "skill" || Object.hasOwn(metadata, "scope");
  if (!rewriteScope && supersededBy === (entry.item?.supersededBy ?? undefined)) return entry.file.content;
  if (entry.item!.kind === "skill") metadata.id = id;
  if (rewriteScope) metadata.scope = scope;
  if (supersededBy !== undefined) metadata.superseded_by = supersededBy;
  const eol = entry.file.content.startsWith("---\r\n") ? "\r\n" : "\n";
  const frontmatter = stringify(metadata, { lineWidth: 0 }).replaceAll("\n", eol);
  return `---${eol}${frontmatter}---${eol}${body}`;
}

function appendIntentions(content: string, additions: Record<string, unknown>[]) {
  const document = parseDocument(content, { keepSourceTokens: true });
  const seq = isSeq(document.contents) ? document.contents : isMap(document.contents) ? document.get("intentions", true) : undefined;
  if (!isSeq(seq) || !seq.range || !seq.items.length) throw new Error("无法安全定位意图列表");
  if (seq.flow) {
    const last = seq.items.at(-1);
    if (!isMap(last) || !last.range) throw new Error("无法安全定位意图条目");
    const end = seq.range[1] - 1;
    const tail = content.slice(last.range[1], end);
    const separator = tail.replace(/#[^\r\n]*/gu, "").includes(",") ? "" : ",";
    const copies = additions.map(item => JSON.stringify(item)).join(", ");
    return content.slice(0, last.range[1]) + separator + tail + " " + copies + content.slice(end);
  }
  const offset = seq.range[1];
  const before = content.slice(0, offset);
  const lineStart = content.lastIndexOf("\n", seq.range[0] - 1) + 1;
  const indent = content.slice(lineStart, seq.range[0]);
  if (!/^ *$/u.test(indent)) throw new Error("无法安全定位意图列表缩进");
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const copies = stringify(additions, { lineWidth: 0 }).trimEnd().split("\n").map(line => indent + line).join(eol);
  return before + (before.endsWith("\n") ? "" : eol) + copies + eol + content.slice(offset);
}

function scopeMarkdownPaths(scan: MemoryScan, key: string, commonPaths: string[]) {
  return [...commonPaths, ...projectEntries(scan, key).filter(entry => entry !== relationsName)
    .map(entry => projectRelative(key, entry))];
}

function scopeItems(scan: MemoryScan, paths: string[], intentions: MemoryItem[], targetScope: string, proposed: PlannedFile[] = []) {
  const overrides = new Map(proposed.filter(file => memoryMarkdownPath(file.path)).map(file => [file.path, file.content]));
  const visible = (item: MemoryItem) => item.scope === targetScope || item.scope === "global";
  const result = new Map<string, MemoryItem[]>();
  function add(item: MemoryItem) {
    if (!visible(item)) return;
    const matches = result.get(item.id) ?? [];
    matches.push(item);
    result.set(item.id, matches);
  }
  for (const path of new Set([...paths, ...overrides.keys()])) {
    const content = overrides.get(path);
    const item = content === undefined ? scan.attempt(path, () => scan.header(path)) : parseMemoryMarkdown(path, content);
    if (item) add(item);
  }
  const intentCopy = proposed.find(file => file.path === intentionsPath);
  for (const item of intentCopy ? parseIntentions(intentionsPath, intentCopy.content) : intentions) add(item);
  return result;
}

type RegistrationEntry = Pick<LegacyMigrationRecovery["entries"][number], "path" | "id">;

function registrationConflicts(existing: Map<string, MemoryItem[]>, targetScope: string, entries: RegistrationEntry[]) {
  const selectedIds = new Set(entries.map(({ path, id }) => JSON.stringify([path, id])));
  return [...existing.values()].flatMap(items => items.filter(item => item.scope === targetScope &&
    !selectedIds.has(JSON.stringify([item.path, item.id]))));
}

export function projectRegistrationConflicts(root: string, key: string, selected: RegistrationEntry[]) {
  const scan = new MemoryScan(root);
  const scope = scoped(key);
  const paths = scopeMarkdownPaths(scan, key, commonMarkdownPaths(scan));
  const intentions = intentionEntries(scan).map(entry => entry.item!);
  return registrationConflicts(scopeItems(scan, paths, intentions, scope), scope, selected);
}

export function verifyLegacyMigrationScope(root: string, recovery: LegacyMigrationRecovery, files: PlannedFile[]) {
  const scan = new MemoryScan(root);
  const { targetIdentity, registersProject, entries } = recovery;
  const scope = scoped(targetIdentity.key);
  const path = projectRelative(targetIdentity.key, metadataName);
  const metadata = files.find(file => file.path === path)?.content ?? scan.read(path)?.content;
  if (!metadata || !matchingProjectMetadata(metadata, targetIdentity.metadata)) return false;
  const paths = scopeMarkdownPaths(scan, targetIdentity.key, commonMarkdownPaths(scan));
  const intentions = intentionEntries(scan).map(entry => entry.item!);
  const prospective = scopeItems(scan, paths, intentions, scope, files);
  if (registersProject && registrationConflicts(prospective, scope, entries).length) return false;
  return entries.every(entry => {
    const matches = entry.id ? prospective.get(entry.id) : undefined;
    if (entry.id && (matches?.length !== 1 || matches[0].path !== entry.path || matches[0].scope !== scope)) return false;
    if (!entry.replacement) return true;
    const { id, path, scope: replacementScope, fingerprint } = entry.replacement;
    const replacements = prospective.get(id);
    if (path === intentionsPath && !fingerprint && !entries.some(item => item.id === id && item.path === path)) return false;
    return replacements?.length === 1 && replacements[0].path === path && replacements[0].scope === replacementScope &&
      (fingerprint === undefined || replacements[0].fingerprint === fingerprint);
  });
}

export function planLegacyMigration(context: LegacyMigrationContext, request: MigrationRequest) {
  const { sourceKey, projectId } = request;
  if (!isGitKey(sourceKey)) throw new Error("来源必须是旧 Git 项目键");
  if (context.targets.some(target => target.identity.key === sourceKey)) throw new Error("已登记的项目键不能作为旧记忆来源");
  const target = context.targets.find(target => target.projectId === projectId);
  if (!target) throw new Error("目标项目归属未确认或项目未启用");
  const targetKey = target.identity.key;
  if (!request.entries.length || request.entries.length > maxEntries || new Set(request.entries).size !== request.entries.length) {
    throw new Error(`请选择 1–${maxEntries} 个不同的旧记忆条目`);
  }
  const scan = new MemoryScan(context.root);
  const claims = (context.claims ?? []).filter(claim => claim.sourceKey === sourceKey && isProjectKey(claim.targetKey));
  const selected = [...request.entries].sort();
  const conflicts: string[] = [];
  const changes: MigrationChange[] = [];
  const proposed: PlannedFile[] = [];
  const intentCopies: Record<string, unknown>[] = [];
  const sourceScope = scoped(sourceKey);
  const targetScope = scoped(targetKey);
  const recovery: LegacyMigrationRecovery = { projectId, targetIdentity: { key: targetKey, metadata: target.identity.metadata },
    registersProject: false, entries: [] };
  scan.existsDirectory(`projects/${sourceKey}`);
  if (sourceMetadata(scan, sourceKey) === "verified-key") throw new Error("已具有当前编码归属的 Git 项目不能作为旧记忆来源");

  const commonPaths = commonMarkdownPaths(scan);
  const skillPaths = new Set(commonPaths.filter(path => path.startsWith("skills/")));
  const intentions = intentionEntries(scan);
  const projectPaths = new Set(projectEntries(scan, sourceKey));
  const guardPaths = new Set([projectRelative(sourceKey, metadataName)]);
  const physicalGuards = new Set<string>();
  const selectedEntries = selected.flatMap(selector => {
    const localPath = projectRelative(sourceKey, selector);
    const entries = projectPaths.has(selector) ? loadEntry(scan, selector, localPath)
      : skillPaths.has(selector) ? loadEntry(scan, selector, selector).filter(entry => entry.item?.scope === sourceScope)
      : intentions.filter(entry => selector === entry.entry && entry.item?.scope === sourceScope);
    if (entries.length === 1) {
      guardPaths.add(entries[0].file.path);
      return entries;
    }
    conflicts.push(`${selector}：条目不存在、无法安全读取或不唯一`);
    return [];
  });
  const targetMetadataPath = projectRelative(targetKey, metadataName);
  guardPaths.add(targetMetadataPath);
  const targetMetadata = scan.attempt(targetMetadataPath, () => scan.read(targetMetadataPath));
  const hasTargetDirectory = scan.attempt(`projects/${targetKey}`, () => scan.existsDirectory(`projects/${targetKey}`));
  if (hasTargetDirectory === undefined || (hasTargetDirectory && (!targetMetadata || !scan.attempt(targetMetadataPath,
    () => matchingProjectMetadata(targetMetadata.content, target.identity.metadata))))) {
    conflicts.push(`${targetMetadataPath}：目标项目元数据缺失或归属不匹配`);
  }
  const diskIntentions = intentions.map(entry => entry.item!);
  const existing = scopeItems(scan, scopeMarkdownPaths(scan, targetKey, commonPaths), diskIntentions, targetScope);
  let originalItems: Map<string, MemoryItem[]> | undefined;
  const originals = () => originalItems ??= scopeItems(scan,
    [...commonPaths, ...[...projectPaths].filter(entry => entry !== relationsName).map(entry => projectRelative(sourceKey, entry))],
    diskIntentions, sourceScope);
  const lookupOriginal = (id: string) => originals().get(id)?.filter(item => item.scope === sourceScope) ?? [];
  const lookupEvidence = evidenceFor(context, selectedEntries);
  const evidence = selectedEntries.flatMap(entry => evidenceOf(entry, lookupEvidence).map(item => ({ entry: entry.entry, ...item })));
  for (const item of evidence) {
    if (item.projectKey && item.projectKey !== sourceKey && item.projectKey !== targetKey) {
      conflicts.push(`${item.entry}：已有交付证据属于其他项目（${item.projectKey}）`);
    }
  }
  function stillAtClaimedPath(claim: LegacyClaim) {
    // A path-derived ID would also match an unrelated file later installed under that path.
    if (!claim.sourceProof || !claim.sourceId || !skillPaths.has(claim.entry)) return false;
    const [witness] = loadEntry(scan, claim.entry, claim.entry);
    if (!witness || witness.item?.scope !== sourceScope || witness.item.id !== claim.sourceId ||
      !isDeepStrictEqual(sourceProof(witness.file), claim.sourceProof)) return false;
    guardPaths.add(witness.file.path);
    physicalGuards.add(witness.file.path);
    return true;
  }
  const destinations = selectedEntries.map(entry => {
    const stableId = stableEntryId(entry);
    const related = claimedEntries(claims, entry, stableId);
    const claimedTargetKeys = claimedKeys(related);
    const otherClaims = claimedTargetKeys.filter(key => key !== targetKey);
    if (otherClaims.length) conflicts.push(`${entry.entry}：已认领到其他项目（${otherClaims.join("、")}）`);
    if (related.some(claim => claim.entry === entry.entry &&
      ((claim.sourceId !== undefined && claim.sourceId !== entry.item?.id) ||
        (claim.stableSourceId !== undefined && claim.stableSourceId !== stableId)))) {
      conflicts.push(`${entry.entry}：旧认领路径的源 ID 已变更，请核对`);
    }
    const kind = entryClass(entry.entry);
    if (stableId && lookupOriginal(stableId).length > 1) conflicts.push(`${entry.entry}：旧项目源 ID 不唯一（${stableId}）`);
    if ((kind === "record" || kind === "skill" || kind === "intention") && !related.length &&
      claims.some(claim => entryClass(claim.entry) === kind && !recordedStableId(claim) && !stillAtClaimedPath(claim))) {
      conflicts.push(`${entry.entry}：旧的路径认领缺少稳定 ID，无法确认是否改名，请核对`);
    }
    const derived = copiedIdentity(sourceKey, targetKey, entry);
    const known = related.filter(claim => claim.targetKey === targetKey && claim.targetPath);
    const mappings = new Map(known.map(claim => [JSON.stringify([claim.targetPath, claim.targetId]), claim]));
    if (mappings.size > 1 || (mappings.size === 0 && related.some(claim => claim.targetKey === targetKey && claim.entry !== entry.entry))) {
      conflicts.push(`${entry.entry}：历史目标映射无法确认，请核对`);
    }
    if (kind === "skill" && related.some(claim => claim.targetKey === targetKey && claim.state &&
      !claim.sourceId && !claim.stableSourceId && !claim.targetPath)) {
      conflicts.push(`${entry.entry}：历史技能认领只有路径，无法确认目标身份，请核对`);
    }
    const prior = mappings.values().next().value;
    if (!prior?.targetPath) return { entry, ...derived, stableId, claimedTargetKeys };
    const path = prior.targetPath;
    const location = memoryMarkdownPath(path);
    if (entry.item && !prior.targetId || (kind === "intention" ? path !== intentionsPath
      : kind === "skill" ? location?.kind !== "skill"
      : kind === "record" ? location?.kind !== "record" || location.projectKey !== targetKey : path !== derived.path)) {
      conflicts.push(`${entry.entry}：历史目标路径或 ID 无效，请核对`);
      return { entry, ...derived, stableId, claimedTargetKeys };
    }
    return { entry, path, id: prior.targetId, stableId, claimedTargetKeys };
  });
  const idMap = new Map<string, ScopeItem>();
  for (const { entry, id, path } of destinations) {
    if (!entry.item || !id) continue;
    if (idMap.has(entry.item.id)) conflicts.push(`${entry.entry}：所选条目有重复的原 ID（${entry.item.id}）`);
    idMap.set(entry.item.id, { id, path, scope: targetScope });
  }
  const plannedIds = new Set<string>();

  function existingReplacement(id: string, path?: string, mustBeTarget = false): ScopeItem | undefined {
    const matches = existing.get(id);
    if (matches?.length !== 1) return;
    const item = matches[0];
    if ((path && item.path !== path) || (mustBeTarget && item.scope !== targetScope)) return;
    if (item.path !== intentionsPath) {
      const [body] = loadEntry(scan, item.path, item.path);
      if (body?.item?.id !== item.id || body?.item.scope !== item.scope) return;
      guardPaths.add(item.path);
    }
    return { id: item.id, path: item.path, scope: item.scope, ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}) };
  }

  function replacementFor(supersededBy: string) {
    const inBatch = idMap.get(supersededBy);
    if (inBatch) return inBatch;
    const historical = claims.filter(claim => claim.sourceId === supersededBy || recordedStableId(claim) === supersededBy);
    const sameTarget = historical.filter(claim => claim.targetKey === targetKey);
    if (historical.length) {
      const known = new Map(sameTarget.filter(claim => claim.state === "completed" && claim.targetId && claim.targetPath)
        .map(claim => [JSON.stringify([claim.targetId, claim.targetPath]), claim]));
      if (known.size !== 1) return;
      const matched = known.values().next().value!;
      return existingReplacement(matched.targetId!, matched.targetPath, true);
    }
    if (lookupOriginal(supersededBy).length) return;
    // Global entries were also visible to the source project. A target-only ID needs a recorded mapping.
    return existing.get(supersededBy)?.[0]?.scope === "global" ? existingReplacement(supersededBy) : undefined;
  }

  for (const { entry, path, id, claimedTargetKeys, stableId } of destinations) {
    const { item } = entry;
    const supersededBy = item?.supersededBy ?? undefined;
    const replacement = supersededBy ? replacementFor(supersededBy) : undefined;
    const newReference = replacement?.id;
    if (supersededBy && (!replacement || newReference === id)) {
      conflicts.push(`${entry.entry}：目标项目没有可确认的替代条目 ${supersededBy}`);
    }
    if (id && plannedIds.has(id)) conflicts.push(`${entry.entry}：多条旧记忆会写入同一个 ID（${id}）`);
    if (id) plannedIds.add(id);
    if (id && existing.get(id)?.some(other => other.path !== path || other.scope !== targetScope)) {
      conflicts.push(`${entry.entry}：目标项目或全局记忆已有相同 ID（${id}）`);
    }
    const change: MigrationChange = { entry: entry.entry, sourcePath: entry.file.path, targetPath: path,
      sourceScope, targetScope, evidenceRefs: item?.evidenceRefs ?? [], claimedTargetKeys,
      ...(item ? { sourceId: item.id, targetId: id } : {}), ...(stableId ? { stableSourceId: stableId } : {}),
      ...(item?.kind === "skill" && !stableId ? { sourceProof: sourceProof(entry.file) } : {}),
      ...(supersededBy ? { sourceSupersededBy: supersededBy, targetSupersededBy: newReference } : {}),
      status: path === intentionsPath ? "append" : "create" };
    changes.push(change);
    recovery.entries.push({ path, ...(id ? { id } : {}), ...(replacement ? { replacement } : {}) });
    try {
      if (path === intentionsPath && item) {
        const data = { ...parseMemoryYaml(item.content) as Record<string, unknown>, id, scope: targetScope,
          ...(newReference ? { superseded_by: newReference } : {}) };
        const colliding = existing.get(id!)?.filter(other => other.path === path) ?? [];
        if (colliding.length) {
          if (colliding.length === 1 && isDeepStrictEqual(parseMemoryYaml(colliding[0].content), data)) {
            change.status = "unchanged";
            guardPaths.add(path);
          }
          else conflicts.push(`${entry.entry}：目标意图 ID ${id} 已存在且内容不一致`);
        } else intentCopies.push(data);
        continue;
      }
      const content = item ? copiedMarkdown(entry, targetScope, id, newReference) : entry.file.content;
      if (item) {
        const copy = parseMemoryMarkdown(path, content);
        if (copy.scope !== targetScope || copy.id !== id) throw new Error("复制后的作用域或 ID 无效");
      }
      const prior = scan.read(path);
      if (prior?.content === content) { change.status = "unchanged"; guardPaths.add(path); }
      else if (prior) conflicts.push(`${path}：目标文件已存在且内容不一致，请先人工合并`);
      else proposed.push({ path, expectedEtag: null, content });
    } catch (error) {
      if (error instanceof ScanLimit) throw error;
      conflicts.push(`${path}：无法验证目标文件或转换后的条目`);
    }
  }
  if (intentCopies.length) {
    const intentions = scan.read(intentionsPath)!;
    try {
      const converted = appendIntentions(intentions.content, intentCopies);
      const previous = diskIntentions;
      const parsed = parseIntentions(intentionsPath, converted);
      if (parsed.length !== previous.length + intentCopies.length ||
        previous.some((item, index) => parsed[index].content !== item.content) ||
        intentCopies.some((item, index) => !isDeepStrictEqual(parseMemoryYaml(parsed[previous.length + index].content), item))) {
        throw new Error("附加意图后的内容无法验证");
      }
      proposed.push({ path: intentionsPath, expectedEtag: intentions.etag, content: converted });
    } catch {
      conflicts.push(`${intentionsPath}：无法在完整保留原意图的情况下追加条目`);
    }
  }
  if (recovery.entries.length && hasTargetDirectory === false) {
    recovery.registersProject = true;
    for (const item of registrationConflicts(existing, targetScope, recovery.entries)) {
      conflicts.push(`${item.path}（${item.id}）：注册目标项目会激活未选条目，请先核对`);
    }
    proposed.unshift({ path: targetMetadataPath, expectedEtag: null, content: JSON.stringify(target.identity.metadata, null, 2) + "\n" });
  }
  if (proposed.some(file => Buffer.byteLength(file.content) > writtenFileLimit) ||
    proposed.reduce((total, file) => total + Buffer.byteLength(file.content), 0) > writeByteLimit) {
    conflicts.push("本次迁移超过文件大小或总量上限，请减少条目");
  }
  const files = conflicts.length ? [] : proposed;
  const changedPaths = new Set(files.map(file => file.path));
  const guards = [...guardPaths].flatMap(path => {
    const file = scan.files.get(path);
    return file instanceof Error || changedPaths.has(path) ? [] : [{ path, expectedEtag: file?.etag ?? null,
      ...(file && physicalGuards.has(path) ? { expectedDev: file.dev, expectedIno: file.ino } : {}) }];
  })
    .sort((a, b) => a.path.localeCompare(b.path, "en"));
  const writes = files.map(({ path, expectedEtag, content }) => ({ path, expectedEtag, contentSha256: contentHash(content) }));
  const digest = contentHash(JSON.stringify(["windrose-legacy-migration-v2", sourceKey, selected,
    changes, conflicts, guards, writes, evidence, recovery]));
  return { preview: { sourceKey, projectId, targetKey, digest, conflicts, changes, writes, evidence, warnings: [...scan.warnings] },
    files, guards, recovery };
}
