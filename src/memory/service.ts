import { setImmediate as nextTurn } from "node:timers/promises";
import { compileContext } from "./context-compiler.ts";
import type { EffectiveMemoryConfig } from "./config.ts";
import { reviewContentKey, sameReviewContent } from "./dream-review.ts";
import { readMemoryGit } from "./fs-store.ts";
import { openMemoryIndex } from "./index-db.ts";
import { MemoryIndexer } from "./indexer.ts";
import { ineffectiveness, intentionsPath, memoryMarkdownPath, parseIntentions, parseMemoryMarkdown } from "./markdown-store.ts";
import { getProjectIdentity, matchingProjectMetadata } from "./project-key.ts";
import type { CompileContextInput, MemoryItem, MemoryProject, MemoryScope, MemorySource, ProjectIdentity, ProjectMetadata } from "./types.ts";

export class MemoryService {
  private readonly index: ReturnType<typeof openMemoryIndex>;
  private readonly indexer: MemoryIndexer;
  private readonly pending = new Set<string>();
  private readonly observedProjects = new Map<string, MemoryProject>();
  private scheduled?: NodeJS.Immediate;
  private reconciling = false;
  private closed = false;
  private readonly config: EffectiveMemoryConfig;
  private readonly source: MemorySource;
  private readonly options: { privatePaths?: string[]; projects?: () => MemoryProject[]; onError?: (error: unknown) => void };

  constructor(config: EffectiveMemoryConfig, source: MemorySource, options: {
    privatePaths?: string[]; projects?: () => MemoryProject[]; onError?: (error: unknown) => void; recover?: boolean;
  } = {}) {
    this.config = config;
    this.source = source;
    this.options = options;
    this.index = openMemoryIndex(config, source.memoryIdentity(), options.privatePaths, { recover: options.recover });
    try {
      this.indexer = new MemoryIndexer(this.index.db, config.root, source);
    } catch (error) {
      this.index.close();
      throw error;
    }
  }

  private identity(project: MemoryProject) {
    this.observedProjects.set(project.id, project);
    try { return { identity: getProjectIdentity(project, this.source.memoryIdentity().workstationUuid) }; }
    catch { return { warning: "无法确认项目记忆身份，请检查 Git origin 或配置 project.memoryKey" }; }
  }

  compile(input: CompileContextInput) {
    const { identity, warning } = this.identity(input.project);
    const state = identity && input.context?.enabled !== false && input.taskId ? this.taskState(input.taskId, identity) : null;
    return compileContext(this.config, this.indexer, identity, input,
      state?.projectId === input.project.id ? state : null, warning);
  }

  items(project?: MemoryProject, query = "") {
    const { identity, warning } = project ? this.identity(project) : {};
    const { items, warnings } = this.indexer.read(identity);
    if (warning) warnings.unshift(warning);
    const filter = query.trim().toLocaleLowerCase();
    const summaries = items.filter(item => !filter || [item.path, item.title, item.body, item.content]
      .some(value => value.toLocaleLowerCase().includes(filter)))
      .map(({ body: _body, content: _content, ...summary }) => summary);
    return { items: summaries, warnings, ...(identity ? { projectKey: identity.key } : {}) };
  }

  private reviewRecords(identity: ProjectIdentity) {
    const now = new Date().toISOString();
    const { items } = this.indexer.read(identity);
    return items.filter(item => item.scope === `project:${identity.key}` &&
      memoryMarkdownPath(item.path)?.kind === "record" && !ineffectiveness(item, now));
  }

  duplicateLookup(identity: ProjectIdentity) {
    const candidates = new Map(this.reviewRecords(identity).map(item => [reviewContentKey(item), item]));
    return (proposal: MemoryItem) => candidates.get(reviewContentKey(proposal));
  }

  reviewCandidates(identity: ProjectIdentity, proposal: MemoryItem, relatedOnly = false) {
    const related = proposal.scope === `project:${identity.key}` ? this.reviewRecords(identity) : [];
    const duplicate = related.find(item => sameReviewContent(item, proposal));
    if (duplicate) return [duplicate];
    if (!related.length) return related;
    const { lexical, vector } = this.indexer.ranks(related, proposal.body, proposal.scope);
    const score = (item: MemoryItem) => (lexical.get(item.id) ?? 0) + (vector.get(item.id) ?? 0);
    const compared = related.sort((left, right) => score(right) - score(left)).slice(0, 4);
    return relatedOnly ? compared.filter(item => lexical.has(item.id) || (vector.get(item.id) ?? 0) >= 0.18) : compared;
  }

  git() {
    let resolved: Map<string, ProjectMetadata> | undefined;
    const identities = () => resolved ??= new Map(this.identities(this.options.projects?.() ?? [...this.observedProjects.values()])
      .map(({ key, metadata }) => [key, metadata]));
    return readMemoryGit(this.config.root, (path, version, snapshot) => {
      const { content } = version;
      function canReadScope(scope: MemoryScope) {
        if (scope === "global") return true;
        const key = scope.slice("project:".length);
        const expected = identities().get(key);
        if (!expected) return false;
        const metadataPath = `projects/${key}/project.meta.json`;
        const metadata = metadataPath === path ? version : snapshot(metadataPath);
        return metadata !== undefined && matchingProjectMetadata(metadata.content, expected);
      }

      if (path === "l0/external.jsonl") return true;
      if (path === intentionsPath) return parseIntentions(path, content).every(item => canReadScope(item.scope));
      const projectFile = /^projects\/([^/]+)\/(project\.meta\.json|relations\.yaml)$/u.exec(path);
      if (projectFile) return canReadScope(`project:${projectFile[1]}`);
      if (memoryMarkdownPath(path)) return canReadScope(parseMemoryMarkdown(path, content).scope);
      if (/^inbox\/[a-z0-9_-]+\.json$/iu.test(path)) {
        const proposal = JSON.parse(content);
        return typeof proposal?.path === "string" && typeof proposal.content === "string" &&
          memoryMarkdownPath(proposal.path)?.kind === "record" &&
          canReadScope(parseMemoryMarkdown(proposal.path, proposal.content).scope);
      }
      return false;
    });
  }

  taskState(taskId: string, identity?: ProjectIdentity) {
    this.indexer.projectTask(taskId);
    return this.indexer.state(taskId, identity);
  }

  scheduleTask(taskId: string) {
    if (this.closed) return;
    this.pending.add(taskId);
    if (this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = undefined;
      const pending = [...this.pending];
      this.pending.clear();
      for (const id of pending) {
        try { this.indexer.projectTask(id); } catch (error) { this.options.onError?.(error); }
      }
    }).unref();
  }

  reconcile() {
    this.indexer.reconcile();
    if (this.options.projects) {
      this.indexer.readProjects(this.identities(this.options.projects()));
    }
  }

  async reconcileInBackground() {
    if (this.closed || this.reconciling) return;
    this.reconciling = true;
    try {
      this.indexer.reconcile();
      if (!this.options.projects) return;
      const identities: ProjectIdentity[] = [];
      for (const project of this.options.projects()) {
        // A Git project can require several synchronous commands. Let requests run between projects.
        await nextTurn();
        if (this.closed) return;
        const { identity } = this.identity(project);
        if (identity) identities.push(identity);
      }
      this.indexer.readProjects(identities);
    } finally {
      this.reconciling = false;
    }
  }

  private identities(projects: MemoryProject[]) {
    return projects.flatMap(project => {
      const { identity } = this.identity(project);
      return identity ? [identity] : [];
    });
  }

  reindex() {
    this.index.validate();
    this.indexer.rebuild(this.identities(this.options.projects?.() ?? [...this.observedProjects.values()]));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.pending.clear();
    this.index.close();
  }
}
