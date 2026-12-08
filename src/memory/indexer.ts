import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { listMemoryDirectories, listMemoryFiles, readMemoryFile, unchangedMemoryFile } from "./fs-store.ts";
import { runIndexSql } from "./index-db.ts";
import { projectTaskWorkingState, visibleTaskWorkingState, type ProjectedTaskWorkingState } from "./l1-projector.ts";
import { memoryMarkdownPath, parseIntentions, parseMemoryMarkdown, parseMemoryRelations } from "./markdown-store.ts";
import { checkProjectIdentity } from "./project-key.ts";
import { cjkTerms, codeTerms, codeTokens, ftsQuery } from "./tokenizer.ts";
import type { MemoryItem, MemorySource, ProjectIdentity } from "./types.ts";

type MemoryFile = NonNullable<ReturnType<typeof readMemoryFile>>;
type ReadMemory = { items: MemoryItem[]; warnings: string[]; relations: Map<string, Set<string>>;
  projectIdentityValid: boolean };
type SearchArtifact = { vector: Float32Array; paths: string; segmented: [string, string, string] };
type IndexedRow = { key: string; item: MemoryItem; file: MemoryFile; searchArtifact(): SearchArtifact };
type IndexedSource = { file: MemoryFile; rows: IndexedRow[] };
type LexicalDocument = { length: number; terms: Map<string, number> };
const artifactSchema = `
  CREATE TABLE IF NOT EXISTS memory_index_rows (
    id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, source_path TEXT NOT NULL,
    dev TEXT NOT NULL, ino TEXT NOT NULL, ctime_ns TEXT NOT NULL, mtime_ns TEXT NOT NULL,
    size INTEGER NOT NULL, sha256 TEXT NOT NULL, vector BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_index_scope ON memory_index_rows(scope);
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_code USING fts5(
    item_id UNINDEXED, scope UNINDEXED, title, body, paths,
    tokenize="unicode61 tokenchars '_-./'"
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_cjk USING fts5(
    item_id UNINDEXED, scope UNINDEXED, title, body, paths,
    tokenize="unicode61"
  );
  CREATE TABLE IF NOT EXISTS task_working_state (task_id TEXT PRIMARY KEY, state_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS indexed_task_revisions (task_id TEXT PRIMARY KEY, revision INTEGER NOT NULL);
`;
const vectorSize = 192;
const lexicalWeights = [4, 1, 5];

function searchPaths(item: MemoryItem) {
  return [...item.paths, ...item.entities, ...item.tags, item.path].join(" ");
}

function documentTerms(item: MemoryItem, tokenize: (text: string) => string[]): LexicalDocument {
  const terms = new Map<string, number>();
  let length = 0;
  for (const [index, text] of [item.title, item.body, searchPaths(item)].entries()) {
    const tokens = tokenize(text);
    length += tokens.length;
    for (const token of tokens) terms.set(token, (terms.get(token) ?? 0) + lexicalWeights[index]);
  }
  return { length, terms };
}

function localBm25(documents: Map<string, LexicalDocument>, query: string[]) {
  const corpus = [...documents.values()];
  const average = corpus.reduce((count, document) => count + document.length, 0) / corpus.length || 1;
  const weights = query.map(term => {
    const count = corpus.reduce((found, document) => found + Number(document.terms.has(term)), 0);
    return Math.log1p((corpus.length - count + 0.5) / (count + 0.5));
  });
  return (key: string) => {
    const { terms, length } = documents.get(key)!;
    const normalization = 1.2 * (0.25 + 0.75 * length / average);
    return query.reduce((score, term, index) => {
      const frequency = terms.get(term) ?? 0;
      return score + weights[index] * 2.2 * frequency / (frequency + normalization);
    }, 0);
  };
}

function featureVector(words: string[], code: string[]) {
  const vector = new Float32Array(vectorSize);
  for (const term of new Set([...code, ...words])) {
    let hash = 2166136261;
    for (const char of term) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
    vector[(hash >>> 1) % vector.length] += hash & 1 ? 1 : -1;
  }
  const length = Math.hypot(...vector);
  if (length) for (let index = 0; index < vector.length; index++) vector[index] /= length;
  return vector;
}

function cosine(left: Float32Array, right: Uint8Array) {
  if (right.byteLength !== left.byteLength) return 0;
  const view = new DataView(right.buffer, right.byteOffset, right.byteLength);
  let score = 0;
  for (const [index, value] of left.entries()) score += value * view.getFloat32(index * 4, true);
  return score;
}

function bytes(vector: Float32Array) {
  const buffer = Buffer.alloc(vector.byteLength);
  for (const [index, value] of vector.entries()) buffer.writeFloatLE(value, index * 4);
  return buffer;
}

function artifactKey(item: MemoryItem) {
  return JSON.stringify([item.scope, item.path, item.id]);
}

function transaction(db: DatabaseSync, callback: () => void) {
  if (db.isTransaction) { callback(); return; }
  runIndexSql(() => db.exec("BEGIN IMMEDIATE"));
  try {
    callback();
    runIndexSql(() => db.exec("COMMIT"));
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export class MemoryIndexRefresh extends Error {
  readonly apply: () => void;

  constructor(apply: () => void) {
    super("派生记忆索引需要刷新");
    this.apply = apply;
  }
}

export class MemoryIndexer {
  private readonly sources = new Map<string, IndexedSource>();
  private readonly lexicalDocuments = [new WeakMap<MemoryItem, LexicalDocument>(), new WeakMap<MemoryItem, LexicalDocument>()];

  constructor(privateDb: DatabaseSync, root: string, source: MemorySource) {
    this.db = privateDb;
    this.root = root;
    this.source = source;
    const layout = Number(runIndexSql(() => this.db.prepare("PRAGMA user_version").get())?.user_version);
    if (layout < 2) {
      // Previous FTS records had independently assigned rowids and L1 may have mislabelled revisions.
      transaction(this.db, () => runIndexSql(() => this.db.exec(`
        DROP TABLE IF EXISTS memory_index_rows;
        ${artifactSchema}
        DELETE FROM memory_fts_code;
        DELETE FROM memory_fts_cjk;
        DELETE FROM task_working_state;
        DELETE FROM indexed_task_revisions;
        PRAGMA user_version = 3;
      `)));
    } else {
      runIndexSql(() => this.db.exec(artifactSchema));
      if (layout < 3) transaction(this.db, () => runIndexSql(() => this.db.exec(`
        DELETE FROM task_working_state;
        DELETE FROM indexed_task_revisions;
        PRAGMA user_version = 3;
      `)));
    }
  }

  private readonly db: DatabaseSync;
  private readonly root: string;
  private readonly source: MemorySource;

  private readFile(path: string, parser: (file: MemoryFile) => MemoryItem[], background: boolean) {
    const prior = this.sources.get(path);
    if (background && prior && unchangedMemoryFile(this.root, path, prior.file)) return prior.rows;
    const file = readMemoryFile(this.root, path);
    if (!file) {
      this.sources.delete(path);
      return [];
    }
    if (prior && prior.file.etag === file.etag) {
      prior.file = file;
      prior.rows = prior.rows.map(row => ({ ...row, file }));
      return prior.rows;
    }
    const indexed = parser(file).map(item => {
      let artifact: SearchArtifact | undefined;
      return { key: artifactKey(item), item, file, searchArtifact(): SearchArtifact {
        if (artifact) return artifact;
        const hints = [...item.paths, ...item.entities, ...item.tags].join(" ");
        const title = cjkTerms(item.title);
        const body = cjkTerms(item.body);
        const hintTerms = cjkTerms(hints);
        artifact = {
          vector: featureVector([...title, ...body, ...hintTerms], codeTerms(`${item.title} ${item.body} ${hints}`)),
          paths: searchPaths(item),
          segmented: [title.join(" "), body.join(" "), [...hintTerms, ...cjkTerms(item.path)].join(" ")],
        };
        return artifact;
      } };
    });
    this.sources.set(path, { file, rows: indexed });
    return indexed;
  }

  private readSource(path: string, warnings: string[], parse: (file: MemoryFile) => MemoryItem[], background: boolean) {
    try { return this.readFile(path, parse, background); } catch {
      warnings.push(`无法读取或解析记忆文件：${path}`);
      this.sources.delete(path);
      return [];
    }
  }

  private readMarkdown(path: string, warnings: string[], background: boolean) {
    return this.readSource(path, warnings, file => [parseMemoryMarkdown(path, file.content, file.etag)], background);
  }

  private readCommon(background = false) {
    const warnings: string[] = [];
    let skills: string[] = [];
    try { skills = listMemoryDirectories(this.root, "skills"); }
    catch { warnings.push("无法读取记忆目录：skills"); }
    const markdown = ["system/USER.md", "system/PREFERENCES.md", "system/GLOSSARY.md", ...skills.map(name => `skills/${name}/SKILL.md`)]
      .filter(path => memoryMarkdownPath(path));
    const paths = new Set([...markdown, "intentions/active.yaml"]);
    for (const path of this.sources.keys()) {
      if (!path.startsWith("projects/") && !paths.has(path)) this.sources.delete(path);
    }
    const rows = markdown.flatMap(path => this.readMarkdown(path, warnings, background));
    rows.push(...this.readSource("intentions/active.yaml", warnings, file => parseIntentions(file.path, file.content, file.etag), background));
    return { rows, warnings };
  }

  read(identity?: ProjectIdentity, common = this.readCommon(), deferIndexWrites = false, background = false): ReadMemory {
    const warnings = [...common.warnings];
    const scope = identity ? `project:${identity.key}` : undefined;
    const projectRoot = identity ? `projects/${identity.key}` : undefined;
    const checked = identity ? checkProjectIdentity(this.root, identity) : undefined;
    if (checked?.warning) warnings.push(checked.warning);

    let missingReferencedProject = false;
    let rows = [...common.rows];
    const scopedPaths = new Set<string>();
    if (projectRoot && checked?.exists && checked.valid) {
      scopedPaths.add(`${projectRoot}/CONVENTIONS.md`);
      for (const section of ["decisions", "facts"]) {
        const directory = `${projectRoot}/${section}`;
        try {
          for (const name of listMemoryFiles(this.root, directory)) {
            const path = `${directory}/${name}`;
            if (memoryMarkdownPath(path)) scopedPaths.add(path);
          }
        } catch { warnings.push(`无法读取记忆目录：${directory}`); }
      }
      for (const path of scopedPaths) rows.push(...this.readMarkdown(path, warnings, background));
    } else if (scope && !checked?.exists && rows.some(row => row.item.scope === scope)) {
      missingReferencedProject = true;
      warnings.push(`项目记忆身份未登记：${identity!.key} 存在技能或意图引用，需先建立项目元数据`);
    }
    const stillMatches = checked?.exists && checked.valid && identity
      ? checkProjectIdentity(this.root, identity)
      : undefined;
    if (stillMatches?.warning && !warnings.includes(stillMatches.warning)) warnings.push(stillMatches.warning);
    if (stillMatches?.exists === false) warnings.push("项目记忆身份在读取期间发生变化");
    const projectAllowed = stillMatches?.exists && stillMatches.valid;
    if (projectRoot) for (const path of this.sources.keys()) {
      if (path.startsWith(projectRoot + "/") && (!projectAllowed || !scopedPaths.has(path))) this.sources.delete(path);
    }
    // Other project-scoped documents never participate in index updates or ranking here.
    rows = rows.filter(row => row.item.scope === "global" || (row.item.scope === scope && projectAllowed));
    const duplicateIds = new Set<string>();
    const ids = new Set<string>();
    for (const { item } of rows) {
      if (ids.has(item.id)) duplicateIds.add(item.id);
      ids.add(item.id);
    }
    for (const id of duplicateIds) warnings.push(`记忆 ID 重复：${id}`);
    this.synchronize(rows, scope, deferIndexWrites);
    const items = rows.filter(row => !duplicateIds.has(row.item.id)).map(row => row.item);
    let relations = new Map<string, Set<string>>();
    if (projectRoot && projectAllowed && !background) {
      try { relations = parseMemoryRelations(readMemoryFile(this.root, `${projectRoot}/relations.yaml`)?.content); }
      catch { warnings.push("无法读取项目实体关系"); }
    }
    const projectIdentityValid = checked?.valid === true &&
      (checked.exists ? projectAllowed === true : !missingReferencedProject);
    return { items, warnings, relations, projectIdentityValid };
  }

  readProjects(identities: ProjectIdentity[]) {
    const common = this.readCommon(true);
    if (!identities.length) this.read(undefined, common, false, true);
    else for (const identity of identities) this.read(identity, common, false, true);
  }

  snapshotReader() {
    const common = this.readCommon();
    const projects = new Map<string | undefined, { identity: ProjectIdentity | undefined; memory: ReadMemory }>();
    return (identity?: ProjectIdentity) => {
      const saved = projects.get(identity?.key);
      if (saved) {
        if (!isDeepStrictEqual(saved.identity?.metadata, identity?.metadata)) {
          throw new Error("同一次评测中发现不一致的项目记忆身份");
        }
        return saved.memory;
      }
      const memory = this.read(identity, common);
      projects.set(identity?.key, { identity, memory });
      return memory;
    };
  }

  private synchronize(rows: IndexedRow[], scope: string | undefined, deferIndexWrites: boolean) {
    const existing = runIndexSql(() => this.db.prepare(`
      SELECT id AS rowid, key, dev, ino, ctime_ns AS ctimeNs, mtime_ns AS mtimeNs, size, sha256 AS etag
      FROM memory_index_rows WHERE scope IN ('global', ?)
    `).all(scope ?? "")) as { rowid: number; key: string; dev: string; ino: string; ctimeNs: string; mtimeNs: string;
      size: number; etag: string }[];
    const original = new Map(existing.map(row => [row.key, row]));
    const incoming = new Map(rows.map(row => [row.key, row]));
    const removed = existing.filter(({ key }) => !incoming.has(key));
    const changed = [...incoming.values()].filter(({ key, file }) => {
      const before = original.get(key);
      return !before || before.dev !== file.dev || before.ino !== file.ino || before.ctimeNs !== file.ctimeNs ||
        before.mtimeNs !== file.mtimeNs || before.size !== file.size || before.etag !== file.etag;
    });
    if (!removed.length && !changed.length) return;
    const apply = () => transaction(this.db, () => runIndexSql(() => {
      const deleteItem = this.db.prepare("DELETE FROM memory_index_rows WHERE rowid = ?");
      const deleteCode = this.db.prepare("DELETE FROM memory_fts_code WHERE rowid = ?");
      const deleteCjk = this.db.prepare("DELETE FROM memory_fts_cjk WHERE rowid = ?");
      for (const { rowid } of removed) {
        deleteItem.run(rowid);
        deleteCode.run(rowid);
        deleteCjk.run(rowid);
      }
      const insert = this.db.prepare(`INSERT INTO memory_index_rows
        (key, scope, source_path, dev, ino, ctime_ns, mtime_ns, size, sha256, vector) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const updateIdentity = this.db.prepare(`UPDATE memory_index_rows SET dev=?, ino=?, ctime_ns=?, mtime_ns=?, size=? WHERE rowid=?`);
      const updateContent = this.db.prepare("UPDATE memory_index_rows SET sha256=?, vector=? WHERE rowid=?");
      const addCode = this.db.prepare("INSERT INTO memory_fts_code (rowid, item_id, scope, title, body, paths) VALUES (?, ?, ?, ?, ?, ?)");
      const addCjk = this.db.prepare("INSERT INTO memory_fts_cjk (rowid, item_id, scope, title, body, paths) VALUES (?, ?, ?, ?, ?, ?)");
      for (const { key, item, file, searchArtifact } of changed) {
        const identity = [file.dev, file.ino, file.ctimeNs, file.mtimeNs, file.size] as const;
        const before = original.get(key);
        let rowid: number | bigint;
        if (before) {
          rowid = before.rowid;
          updateIdentity.run(...identity, rowid);
          if (before.etag === file.etag) continue;
          updateContent.run(file.etag, bytes(searchArtifact().vector), rowid);
          deleteCode.run(rowid);
          deleteCjk.run(rowid);
        } else {
          rowid = insert.run(key, item.scope, file.path, ...identity, file.etag, bytes(searchArtifact().vector)).lastInsertRowid;
        }
        const { paths, segmented } = searchArtifact();
        addCode.run(rowid, key, item.scope, item.title, item.body, paths);
        addCjk.run(rowid, key, item.scope, ...segmented);
      }
    }));
    if (deferIndexWrites) throw new MemoryIndexRefresh(apply);
    apply();
  }

  ranks(items: MemoryItem[], query: string, scope?: string) {
    const allowed = new Map(items.map(item => [artifactKey(item), item]));
    const lexical = new Map<string, number>();
    const vector = new Map<string, number>();
    const exact = new Map<string, number>();
    const code = codeTerms(query);
    const segmented = cjkTerms(query);
    const queryTerms = [code, segmented].map(terms => [...new Set(terms)].slice(0, 192));
    for (const [index, table] of ["memory_fts_code", "memory_fts_cjk"].entries()) {
      if (!queryTerms[index].length) continue;
      const matches = (this.db.prepare(`SELECT item_id AS key
        FROM ${table} WHERE ${table} MATCH ? AND scope IN ('global', ?)`)
        .all(ftsQuery(queryTerms[index]), scope ?? "") as { key: string }[]).filter(({ key }) => allowed.has(key));
      if (!matches.length) continue;
      // FTS selects candidates. Frequency and length statistics only include the eligible documents.
      const cache = this.lexicalDocuments[index];
      const documents = new Map([...allowed].map(([key, item]) => {
        let document = cache.get(item);
        if (!document) {
          document = documentTerms(item, index === 0 ? codeTokens : cjkTerms);
          cache.set(item, document);
        }
        return [key, document] as const;
      }));
      const score = localBm25(documents, queryTerms[index]);
      const ranked = matches.map(({ key }) => ({ key, score: score(key) }))
        .sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : 1));
      for (const [rank, match] of ranked.entries()) {
        const id = allowed.get(match.key)!.id;
        lexical.set(id, Math.max(lexical.get(id) ?? 0, 1 / (1 + rank / 12)));
        exact.set(id, (exact.get(id) ?? 0) + 1);
      }
    }
    const embedding = featureVector(segmented, code);
    const vectors = this.db.prepare("SELECT key, vector FROM memory_index_rows WHERE scope IN ('global', ?)")
      .all(scope ?? "") as { key: string; vector: Uint8Array }[];
    for (const row of vectors) {
      const item = allowed.get(row.key);
      if (item) vector.set(item.id, cosine(embedding, row.vector));
    }
    return { lexical, vector, exact };
  }

  projectTask(taskId: string, revision = this.source.memoryTaskRevision(taskId)) {
    const indexed = runIndexSql(() => this.db.prepare("SELECT revision FROM indexed_task_revisions WHERE task_id = ?")
      .get(taskId))?.revision ?? null;
    if (indexed === revision) return;
    const current = revision === null ? null : this.source.memoryTask(taskId);
    const state = current ? projectTaskWorkingState(current, this.source.memoryIdentity().workstationUuid) : undefined;
    transaction(this.db, () => runIndexSql(() => {
      if (current) {
        this.db.prepare("INSERT OR REPLACE INTO task_working_state VALUES (?, ?)").run(taskId, JSON.stringify(state));
        this.db.prepare("INSERT OR REPLACE INTO indexed_task_revisions VALUES (?, ?)").run(taskId, current.revision);
      } else {
        this.db.prepare("DELETE FROM task_working_state WHERE task_id = ?").run(taskId);
        this.db.prepare("DELETE FROM indexed_task_revisions WHERE task_id = ?").run(taskId);
      }
    }));
  }

  reconcile() {
    const indexed = runIndexSql(() => this.db.prepare("SELECT task_id AS taskId, revision FROM indexed_task_revisions")
      .all()) as { taskId: string; revision: number }[];
    const existing = new Map(indexed.map(row => [row.taskId, row.revision]));
    const current = this.source.memoryTaskRevisions();
    for (const { taskId, revision } of current) {
      if (existing.get(taskId) !== revision) this.projectTask(taskId, revision);
      existing.delete(taskId);
    }
    for (const taskId of existing.keys()) this.projectTask(taskId, null);
  }

  state(taskId: string, identity?: ProjectIdentity) {
    const json = this.db.prepare("SELECT state_json AS state FROM task_working_state WHERE task_id = ?").get(taskId)?.state;
    return typeof json === "string" ? visibleTaskWorkingState(JSON.parse(json) as ProjectedTaskWorkingState, identity) : null;
  }

  rebuild(identities: ProjectIdentity[] = []) {
    this.sources.clear();
    transaction(this.db, () => {
      runIndexSql(() => this.db.exec(`
        DELETE FROM memory_fts_code;
        DELETE FROM memory_fts_cjk;
        DELETE FROM memory_index_rows;
        DELETE FROM task_working_state;
        DELETE FROM indexed_task_revisions;
      `));
      this.reconcile();
      this.readProjects(identities);
    });
  }
}
