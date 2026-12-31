import type { DatabaseSync } from "node:sqlite";
import { RequestError } from "../server/request-error.ts";
import { commitMemory, listChanges, listedProjectKeys, revertChange, type ChangeActor, type MemoryTarget } from "./changelog.ts";
import type { EffectiveMemoryConfig } from "./config.ts";
import { Consolidator, type ConsolidationBatch, type ConsolidationRequest } from "./consolidator.ts";
import { compileContext } from "./context-compiler.ts";
import { readMemoryFile, readMemoryGit } from "./fs-store.ts";
import { listTopics } from "./index-builder.ts";
import { projectTaskWorkingState, visibleTaskWorkingState } from "./l1-projector.ts";
import { memoryLocation, memoryPathForName, userRulesPath } from "./markdown-store.ts";
import { checkProjectIdentity, getProjectIdentity, readProjectIdentity } from "./project-key.ts";
import { rootOwner } from "./root-owner.ts";
import { readMemoryDocuments, searchMemory } from "./search.ts";
import type { CompileContextInput, ContextOptions, MemoryProject, MemorySource, ProjectIdentity } from "./types.ts";

const unverifiedProject = "无法确认项目记忆身份，请检查 Git origin 或配置 project.memoryKey";
const fileByteLimit = 64 * 1024;
const identityBatch = 2;

export class MemoryService {
  private readonly config: EffectiveMemoryConfig;
  private readonly source: MemorySource;
  private readonly target: MemoryTarget;
  private readonly readOnly: boolean;
  private readonly consolidator?: Consolidator;

  constructor(config: EffectiveMemoryConfig, source: MemorySource & { memoryWriteDatabase(): DatabaseSync }, options: {
    readOnly?: boolean; isIdle?: () => boolean; onError?: (error: unknown) => void;
    nextBatch?: (skip: ReadonlySet<string>) => ConsolidationBatch | undefined; request?: ConsolidationRequest;
  } = {}) {
    this.config = config;
    this.source = source;
    this.target = { db: source.memoryWriteDatabase(), root: config.root, identity: source.memoryIdentity() };
    const { nextBatch, isIdle = () => false, onError = () => {}, request } = options;
    let foreign = false;
    try {
      const owner = rootOwner(config.root);
      foreign = Boolean(owner && owner.dbUuid !== this.target.identity.dbUuid);
    } catch (error) { foreign = true; onError(error); }
    this.readOnly = config.readOnly || options.readOnly === true || foreign;
    if (nextBatch && !this.readOnly) {
      this.consolidator = new Consolidator({ config: config.dreaming, target: this.target, isIdle, onError, nextBatch, request });
    }
  }

  get writable() { return !this.readOnly; }

  start() { this.consolidator?.start(); }
  noteDispatchActivity() { this.consolidator?.noteDispatchActivity(); }
  async close() { await this.consolidator?.close(); }

  private identity(project: MemoryProject) {
    try { return getProjectIdentity(project, this.target.identity.workstationUuid); } catch { return; }
  }

  private requireIdentity(project: MemoryProject) {
    const identity = this.identity(project);
    if (!identity) throw new RequestError(422, unverifiedProject, "MEMORY_PROJECT_UNVERIFIED");
    const { valid, warning } = checkProjectIdentity(this.config.root, identity);
    if (!valid) throw new RequestError(409, warning ?? unverifiedProject, "MEMORY_PROJECT_MISMATCH");
    return identity;
  }

  /** Resolve before opening a write transaction, then pass the result to `compile`. */
  async resolveIdentity(project: MemoryProject, context?: ContextOptions) {
    // A disabled context never uses project memory.
    if (context?.enabled === false) return;
    try { return await readProjectIdentity(project, this.target.identity.workstationUuid); } catch { return; }
  }

  compile(input: CompileContextInput, identity: ProjectIdentity | undefined) {
    const state = identity && input.context?.enabled !== false && input.taskId ? this.taskState(input.taskId, identity) : null;
    return compileContext(this.config, identity, input, state?.projectId === input.project.id ? state : null,
      identity ? undefined : unverifiedProject);
  }

  private taskState(taskId: string, identity?: ProjectIdentity) {
    const task = this.source.memoryTask(taskId);
    return task ? visibleTaskWorkingState(projectTaskWorkingState(task, this.target.identity.workstationUuid), identity) : null;
  }

  /** The files a scope can hold. Standard files are listed before they exist so they can be created. */
  files(project?: MemoryProject) {
    if (!project) {
      return { files: ["USER.md", "observed-preferences.md"].map(name => this.fileSummary(memoryPathForName(name)!)) };
    }
    const { key } = this.requireIdentity(project);
    return { projectKey: key, files: ["INDEX.md", "active-threads.md", "gotchas.md", ...listTopics(this.config.root, key).map(topic => topic.name)]
      .map(name => this.fileSummary(memoryPathForName(name, key)!)) };
  }

  private fileSummary(path: string) {
    const { name, kind } = memoryLocation(path)!;
    const file = readMemoryFile(this.config.root, path);
    return { path, name, exists: Boolean(file), editable: this.writable && kind !== "index",
      title: file && /^#\s+(.+?)\s*$/mu.exec(file.content)?.[1] };
  }

  readFile(path: string, project?: MemoryProject) {
    this.checkScope(path, project);
    const file = readMemoryFile(this.config.root, path);
    return { path, content: file?.content ?? "", etag: file?.etag ?? null };
  }

  private checkScope(path: string, project?: MemoryProject) {
    const location = memoryLocation(path);
    if (!location) throw new RequestError(422, "不支持此记忆文件", "MEMORY_PATH_INVALID");
    const identity = location.projectKey && project ? this.requireIdentity(project) : undefined;
    if (location.projectKey && location.projectKey !== identity?.key) {
      throw new RequestError(403, "记忆文件不属于所选项目", "MEMORY_PROJECT_MISMATCH");
    }
    return { location, identity };
  }

  private requireWritable() {
    if (!this.writable) throw new RequestError(403, "记忆根为只读", "MEMORY_READ_ONLY");
  }

  /** `content: null` deletes the file. */
  saveFile(input: { path: string; content: string | null; expectedEtag: string | null; actor: ChangeActor; summary?: string },
    project?: MemoryProject) {
    this.requireWritable();
    const { location, identity } = this.checkScope(input.path, project);
    if (input.content !== null && Buffer.byteLength(input.content) > fileByteLimit) {
      throw new RequestError(413, "记忆文件不能超过 64 KiB", "MEMORY_FILE_LIMIT");
    }
    const change = commitMemory(this.target, { actor: input.actor, project: identity,
      summary: input.summary ?? `${input.content === null ? "删除" : "编辑"} ${location.name}`,
      changes: [{ path: input.path, content: input.content, expectedEtag: input.expectedEtag }] });
    return { ...this.readFile(input.path, project), changeId: change?.id ?? null };
  }

  userRules() {
    return readMemoryFile(this.config.root, userRulesPath)?.content ?? "";
  }

  pathFor(name: string, project?: MemoryProject) {
    const path = memoryPathForName(name, project && this.requireIdentity(project).key);
    if (!path) throw new RequestError(422, "不支持此记忆文件", "MEMORY_PATH_INVALID");
    return path;
  }

  /** Reads by short name, for the assistant. Returns undefined when the file does not exist. */
  readNamed(name: string, project?: MemoryProject) {
    const path = this.pathFor(name, project);
    const file = readMemoryFile(this.config.root, path);
    return file && { path, content: file.content, etag: file.etag };
  }

  search(query: string, projects: MemoryProject[], limit = 5) {
    const documents = [...readMemoryDocuments(this.config.root).map(document => ({ ...document, projectId: undefined as string | undefined })),
      ...projects.flatMap(project => {
        const identity = this.identity(project);
        if (!identity || !checkProjectIdentity(this.config.root, identity).valid) return [];
        return readMemoryDocuments(this.config.root, identity.key, false).map(document => ({ ...document, projectId: project.id }));
      })];
    return searchMemory(documents, query, limit).map(({ content: _content, ...hit }) => hit);
  }

  /** Resolves each change to a listed project, so the page can open its files. */
  async changes(projects: MemoryProject[]) {
    const unresolved = listedProjectKeys(this.target.db);
    const known = new Map<string, MemoryProject>();
    for (let start = 0; unresolved.size && start < projects.length; start += identityBatch) {
      const batch = projects.slice(start, start + identityBatch);
      const identities = await Promise.all(batch.map(project => this.resolveIdentity(project)));
      // The first listed project wins, whichever finished first.
      for (const [index, identity] of identities.entries()) {
        if (identity && unresolved.delete(identity.key)) known.set(identity.key, batch[index]);
      }
    }
    // Read after the last await, so a change saved meanwhile is listed and counted in `laterChanges`.
    return listChanges(this.target.db).map(change => {
      const project = change.projectKey ? known.get(change.projectKey) : undefined;
      return { ...change, projectId: project?.id ?? null };
    });
  }

  revert(id: string) {
    this.requireWritable();
    return { changeId: revertChange(this.target, id)?.id ?? null };
  }

  requestRun() {
    this.requireWritable();
    if (!this.config.dreaming.enabled || !this.consolidator) throw new RequestError(409, "未启用后台整编", "MEMORY_DREAMING_DISABLED");
    const paused = this.consolidator.requestRun();
    if (paused) throw new RequestError(409, paused, "MEMORY_DREAMING_PAUSED");
    return { accepted: true };
  }

  overview() {
    return { root: this.config.root, consolidator: this.consolidator?.overview() ?? { enabled: false, running: false, lastRunAt: null, stalledProjects: 0 } };
  }

  git() { return readMemoryGit(this.config.root); }
}
