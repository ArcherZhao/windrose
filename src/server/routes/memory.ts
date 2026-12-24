import type { FastifyInstance, FastifyRequest } from "fastify";
import { isValidSourceRange } from "../../handoff.ts";
import type { MemoryIndexRecoveryAction } from "../../memory/index-db.ts";
import { getProjectIdentity, isUuid4 } from "../../memory/project-key.ts";
import type { MemoryService } from "../../memory/service.ts";
import type { ContextOptions } from "../../memory/types.ts";
import { abandonMemoryWrite, inspectMemoryWrite } from "../../memory/write-intent.ts";
import type { MemoryWriteService } from "../../memory/write-service.ts";
import { assistantProjectId } from "../assistant-workspace.ts";
import type { ProjectCatalog } from "../project-management.ts";
import { RequestError } from "../request-error.ts";
import { body, expectedWorkstationHeader, text } from "../request-input.ts";
import type { Store } from "../store.ts";

export const assignmentContextPath = "/api/tasks/:id/assignments/:assignmentId/context";
export const contextPreviewPath = "/api/context/preview";
export const newContextPath = "/api/tasks/context";
export const assignmentModes = ["normal", "recent", "excerpt", "material", "fork"] as const;
export type AssignmentRouteMode = typeof assignmentModes[number];
export const assignmentPath = (id: string, mode: AssignmentRouteMode) =>
  `/api/tasks/${id}/assignments${mode === "normal" ? "" : `/${mode}`}`;
const memoryReceiptPath = "/api/memory/write-receipts";
const memoryAbandonPath = `${memoryReceiptPath}/abandon`;
const memoryIndexRecoveryPath = "/api/memory/index-recovery";
export const memoryReadPaths = ["/api/memory/overview", "/api/memory/items", "/api/memory/file", "/api/memory/tasks/:taskId/state",
  "/api/memory/inbox", "/api/memory/evidence", memoryReceiptPath] as const;
const memoryWritePaths = ["/api/memory/items", "/api/memory/items/:id/supersede", "/api/memory/evidence/clip",
  "/api/memory/inbox/:id/decide", "/api/memory/write-intents/:requestId/resolve", "/api/memory/dream", "/api/memory/reindex"] as const;
export const memoryMutationPaths = [...memoryWritePaths, memoryAbandonPath] as const;

export function readContextOptions(value: Record<string, unknown>, versioned: boolean): ContextOptions | undefined {
  if (!versioned) {
    if (Object.hasOwn(value, "context")) throw new RequestError(400, "上下文派发需要版本化入口");
    return;
  }
  const input = value.context;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError(400, "需要 context 对象");
  const { enabled, pinIds, excludeIds, previewDigest, ...unknown } = input as Record<string, unknown>;
  function ids(value: unknown, label: string) {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length > 128) throw new RequestError(400, `无效的 ${label}`);
    return [...new Set(value.map(id => text(id, label, 256)))];
  }
  if (Object.keys(unknown).length || (enabled !== undefined && typeof enabled !== "boolean") ||
      (previewDigest !== undefined && (typeof previewDigest !== "string" || !/^[a-f\d]{64}$/.test(previewDigest)))) {
    throw new RequestError(400, "上下文选项无效");
  }
  return { enabled, pinIds: ids(pinIds, "pinIds"), excludeIds: ids(excludeIds, "excludeIds"), previewDigest } as ContextOptions;
}

export function resolveResultOrigin(store: Store, ref: string, options?: { metadataOnly: true }) {
  const result = /^wr:\/\/([^/]+)\/result\/([^/#]+)#chars=(\d+)-(\d+)$/.exec(ref);
  if (!result || !isUuid4(result[1])) return;
  const evidence = store.memoryResult(result[2], options);
  if (evidence?.workstationUuid !== result[1]) return;
  return { evidence, range: { start: Number(result[3]), end: Number(result[4]) } };
}

export function resolveResultEvidence(store: Store, ref: string) {
  const result = resolveResultOrigin(store, ref);
  if (result && isValidSourceRange(result.evidence.text, result.range)) return result;
}

export function readEvidence(store: Store, ref: string) {
  const task = /^wr:\/\/([^/]+)\/task\/([^/]+)\/assignment\/([^/#]+)$/.exec(ref);
  if (task && isUuid4(task[1])) {
    const evidence = store.memoryAssignment(task[2], task[3]);
    if (evidence?.workstationUuid === task[1]) {
      const { instruction, state, error, resultText } = evidence;
      return { ref, taskId: task[2], assignmentId: task[3],
        text: [instruction, state, error, resultText?.slice(0, 32_000).toWellFormed()].filter(Boolean).join("\n\n") };
    }
  }
  const resolved = resolveResultEvidence(store, ref);
  if (resolved) {
    const { evidence, range } = resolved;
    return { ref, taskId: evidence.taskId, assignmentId: evidence.assignmentId,
      text: evidence.text.slice(range.start, Math.min(range.end, range.start + 32_000)).toWellFormed() };
  }
}

function clip(store: Store, input: Record<string, unknown>) {
  if (Object.hasOwn(input, "content")) {
    if (["taskId", "resultId", "candidateId", "start", "end"].some(key => Object.hasOwn(input, key))) {
      throw new RequestError(422, "请只选择一个摘录来源", "MEMORY_CLIP_INVALID");
    }
    return { content: text(input.content, "content", 32_768), trust: "user_explicit" as const };
  }
  const taskId = text(input.taskId, "taskId", 128);
  const resultId = text(input.resultId, "resultId", 128);
  const result = store.memoryResult(resultId);
  if (!result || result.taskId !== taskId) throw new RequestError(404, "找不到摘录来源", "MEMORY_EVIDENCE_MISSING");
  if (Object.hasOwn(input, "candidateId")) {
    if (Object.hasOwn(input, "start") || Object.hasOwn(input, "end")) {
      throw new RequestError(422, "差异摘录不接受结果选段", "MEMORY_CLIP_INVALID");
    }
    const id = text(input.candidateId, "candidateId", 128);
    const candidate = store.materialCandidates(taskId, resultId)?.candidates.find(item => item.id === id);
    if (!candidate) throw new RequestError(404, "工具差异片段已失效", "MEMORY_EVIDENCE_MISSING");
    return { content: `${candidate.path}\n\n${candidate.text}`, trust: "tool_output" as const,
      evidenceRefs: [`wr://${result.workstationUuid}/task/${taskId}/assignment/${result.assignmentId}`] };
  }
  const range = { start: input.start, end: input.end };
  if (!isValidSourceRange(result.text, range) || range.end - range.start > 32_768) {
    throw new RequestError(422, "结果摘录范围无效或过长", "MEMORY_CLIP_INVALID");
  }
  const { start, end } = range;
  return { content: result.text.slice(start, end), trust: "tool_output" as const,
    evidenceRefs: [`wr://${result.workstationUuid}/result/${resultId}#chars=${start}-${end}`] };
}

export function registerMemoryRoutes(app: FastifyInstance, { actor, store, projects, getMemory, writer, requireTrustedRead,
  canWriteRemotely, isLocalRequest, memoryIndexProblem, recoverMemoryIndex, isClosing, write }: {
  actor: string; store: Store; projects: ProjectCatalog; writer?: MemoryWriteService;
  getMemory: (requireIndex?: boolean) => MemoryService | undefined;
  requireTrustedRead: (request: FastifyRequest) => void; canWriteRemotely: (request: FastifyRequest) => boolean;
  isLocalRequest: (request: FastifyRequest) => boolean;
  memoryIndexProblem: (request: FastifyRequest) => { message: string; canRecover: boolean; recoveryId: string;
    action?: MemoryIndexRecoveryAction } | undefined;
  recoverMemoryIndex: (recoveryId: string) => void;
  isClosing: () => boolean;
  write: (request: FastifyRequest, target: string, input: object, action: () => { status: number; body: Record<string, unknown> }) =>
    { status: number; body: Record<string, unknown> };
}) {
  function activeMemory() {
    const memory = getMemory(true);
    if (!memory) throw new RequestError(404, "工作机未启用记忆", "MEMORY_DISABLED");
    return memory;
  }

  function memoryProject(input: unknown, kind: unknown) {
    const id = text(input, "projectId", 128);
    if ((kind !== undefined && kind !== "project" && kind !== "assistant") ||
        (kind === "assistant") !== (id === assistantProjectId)) {
      throw new RequestError(409, "记忆范围的目标类型已变化，请重新选择", "MEMORY_PROJECT_MISMATCH");
    }
    if (id === assistantProjectId) {
      const assistant = projects.assistant();
      if (!assistant) throw new RequestError(400, "个人助理不可用");
      return assistant;
    }
    return projects.requireActive(id, true);
  }

  function requireLocalRecovery(request: FastifyRequest) {
    if (!isLocalRequest(request)) {
      throw new RequestError(403, "请在该工作机的本机工作台修复记忆索引", "MEMORY_INDEX_RECOVERY_LOCAL_ONLY");
    }
    if (request.headers.origin !== `http://${request.headers.host}`) {
      throw new RequestError(403, "请求来源不受信任");
    }
    if (!isUuid4(request.headers[expectedWorkstationHeader])) throw new RequestError(400, "需要当前工作机 UUID");
  }

  function requireReceiptIdentity(request: FastifyRequest, requestId: unknown, digest: unknown) {
    const expected = request.headers[expectedWorkstationHeader];
    if (!isUuid4(expected)) throw new RequestError(400, "需要原工作机 UUID");
    if (expected.toLowerCase() !== store.memoryIdentity().workstationUuid) {
      throw new RequestError(409, "工作机身份已变化，请在原工作机核对", "WORKSTATION_IDENTITY_CHANGED");
    }
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) {
      throw new RequestError(400, "无效的记忆写入标识");
    }
    return { requestId: text(requestId, "Idempotency-Key", 128), digest };
  }

  app.get<{ Params: { id: string; assignmentId: string } }>(assignmentContextPath, request => {
    requireTrustedRead(request);
    const snapshot = store.assignmentContext(request.params.id, request.params.assignmentId);
    if (!snapshot) throw new RequestError(404, "找不到冻结的派发上下文", "CONTEXT_SNAPSHOT_MISSING");
    return snapshot;
  });
  app.get("/api/memory/overview", request => {
    requireTrustedRead(request);
    const indexProblem = memoryIndexProblem(request);
    if (indexProblem) return { workstationUuid: store.memoryIdentity().workstationUuid, indexProblem, writable: false,
      canReindex: indexProblem.canRecover && isLocalRequest(request) };
    return { ...writer?.overview(), workstationUuid: store.memoryIdentity().workstationUuid, git: activeMemory().git(),
      writable: Boolean(writer?.writable && canWriteRemotely(request)), canReindex: canWriteRemotely(request) };
  });
  app.get<{ Querystring: { projectId?: string; kind?: string; q?: string } }>("/api/memory/items", request => {
    requireTrustedRead(request);
    const { projectId, kind, q } = request.query;
    if (q !== undefined && (typeof q !== "string" || q.length > 256)) throw new RequestError(400, "无效的记忆筛选词");
    const project = projectId === undefined ? undefined : memoryProject(projectId, kind);
    return activeMemory().items(project, q);
  });
  app.get<{ Querystring: { path?: string; projectId?: string; kind?: string; intentionId?: string } }>("/api/memory/file", request => {
    requireTrustedRead(request);
    activeMemory();
    const path = text(request.query.path, "path", 512);
    const { projectId, kind, intentionId } = request.query;
    let projectKey: string | undefined;
    if (projectId !== undefined) {
      const project = memoryProject(projectId, kind);
      try { projectKey = getProjectIdentity(project, store.memoryIdentity().workstationUuid).key; }
      catch { throw new RequestError(422, "无法确认项目记忆身份", "MEMORY_PROJECT_UNVERIFIED"); }
    }
    const file = writer?.readFile(path, projectKey,
      intentionId === undefined ? undefined : text(intentionId, "intentionId", 256));
    if (!file) throw new RequestError(404, "找不到记忆文件", "MEMORY_FILE_MISSING");
    return file;
  });
  app.get<{ Params: { taskId: string } }>("/api/memory/tasks/:taskId/state", request => {
    requireTrustedRead(request);
    store.task(request.params.taskId);
    return activeMemory().taskState(request.params.taskId);
  });
  app.get<{ Querystring: { proposalId?: string } }>("/api/memory/inbox", request => {
    requireTrustedRead(request);
    activeMemory();
    if (request.query.proposalId === undefined) {
      return {
        items: writer?.inbox().items ?? [],
        recentAutoAdmissions: writer?.recentAutoAdmissions() ?? [],
        ...(writer?.autoDismissDuplicatesEnabled ? { autoDismissedDuplicates: writer.autoDismissedDuplicatesCount() } : {}),
      };
    }
    const id = text(request.query.proposalId, "proposalId", 128);
    return { items: writer?.inbox(id).items ?? [], decision: writer?.decision(id) };
  });
  app.get<{ Querystring: { ref?: string } }>("/api/memory/evidence", request => {
    requireTrustedRead(request);
    activeMemory();
    const ref = text(request.query.ref, "ref", 512);
    const evidence = readEvidence(store, ref);
    if (evidence) return evidence;
    const excerpt = writer?.clipText(ref);
    if (excerpt !== undefined) return { ref, text: excerpt };
    throw new RequestError(404, "此工作机未找到该证据", "MEMORY_EVIDENCE_MISSING");
  });

  app.get<{ Querystring: { requestId?: string; digest?: string } }>(memoryReceiptPath, (request, reply) => {
    requireTrustedRead(request);
    reply.header("Cache-Control", "no-store");
    const { requestId, digest } = requireReceiptIdentity(request, request.query.requestId, request.query.digest);
    return inspectMemoryWrite(store.memoryWriteDatabase(), actor, requestId, digest);
  });
  app.post(memoryAbandonPath, (request, reply) => {
    requireTrustedRead(request);
    if (!canWriteRemotely(request)) throw new RequestError(403, "远程入口未启用记忆写入", "MEMORY_REMOTE_WRITES_DISABLED");
    if (isClosing()) throw new RequestError(503, "工作机调度不可用");
    reply.header("Cache-Control", "no-store");
    const input = body(request);
    const { requestId, digest } = requireReceiptIdentity(request, input.requestId, input.digest);
    return abandonMemoryWrite(store.memoryWriteDatabase(), actor, requestId, digest);
  });

  app.post(memoryIndexRecoveryPath, request => {
    requireTrustedRead(request);
    requireLocalRecovery(request);
    if (isClosing()) throw new RequestError(503, "工作机调度不可用");
    const input = body(request);
    if (!isUuid4(input.recoveryId) || Object.keys(input).length !== 1) {
      throw new RequestError(400, "需要有效的索引恢复标识");
    }
    // A completed recovery belongs to the index, independently of the main database's write lock.
    recoverMemoryIndex(input.recoveryId);
    return { recovered: true };
  });

  for (const path of memoryWritePaths) {
    app.post<{ Params: Record<string, string> }>(path, async (request, reply) => {
      requireTrustedRead(request);
      if (!canWriteRemotely(request)) throw new RequestError(403, "远程入口未启用记忆写入", "MEMORY_REMOTE_WRITES_DISABLED");
      if (isClosing()) throw new RequestError(503, "工作机调度不可用");
      const input = body(request);
      const target = path.replace(/:([A-Za-z]+)/g, (_, key: string) => encodeURIComponent(request.params[key]));
      const requestId = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      if (path === "/api/memory/reindex") {
        if (memoryIndexProblem(request)) throw new RequestError(409, "索引需要恢复，请打开本机记忆中心",
          "MEMORY_INDEX_RECOVERY_REQUIRED");
        const prior = store.commandReplay(actor, requestId, target, input);
        if (prior) {
          if (prior.body.recovered === true) requireLocalRecovery(request);
          return reply.code(prior.status).send(prior.body);
        }
        if (Object.keys(input).length) {
          const invalid = write(request, target, input, () => ({ status: 400, body: { error: "重建索引请求需要空 JSON 对象" } }));
          return reply.code(invalid.status).send(invalid.body);
        }
        // The rebuild is recoverable and uses its own database. Keep the main queue lock free during index work.
        activeMemory().reindex();
        const result = write(request, target, input, () => ({ status: 200, body: { rebuilt: true } }));
        return reply.code(result.status).send(result.body);
      }
      activeMemory();
      if (!writer) throw new RequestError(403, "记忆根为只读", "MEMORY_READ_ONLY");
      const result = await writer.execute(actor, requestId, target, input, () => clip(store, input));
      return reply.code(result.status).send(result.body);
    });
  }
}
