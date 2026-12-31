import type { FastifyInstance, FastifyRequest } from "fastify";
import { isValidSourceRange } from "../../handoff.ts";
import { isUuid4 } from "../../memory/project-key.ts";
import type { MemoryService } from "../../memory/service.ts";
import type { ContextOptions } from "../../memory/types.ts";
import { assistantProjectId } from "../assistant-workspace.ts";
import type { ProjectCatalog } from "../project-management.ts";
import { RequestError } from "../request-error.ts";
import { body, text } from "../request-input.ts";
import type { Store } from "../store.ts";

export const assignmentContextPath = "/api/tasks/:id/assignments/:assignmentId/context";
export const contextPreviewPath = "/api/context/preview";
export const newContextPath = "/api/tasks/context";
export const assignmentModes = ["normal", "recent", "excerpt", "material", "fork"] as const;
export type AssignmentRouteMode = typeof assignmentModes[number];
export const assignmentPath = (id: string, mode: AssignmentRouteMode) =>
  `/api/tasks/${id}/assignments${mode === "normal" ? "" : `/${mode}`}`;
export const memoryReadPaths = ["/api/memory/overview", "/api/memory/git", "/api/memory/files", "/api/memory/file", "/api/memory/changelog",
  "/api/memory/evidence"] as const;
export const memoryMutationPaths = ["/api/memory/file", "/api/memory/changelog/:id/revert", "/api/memory/dream"] as const;

export function readContextOptions(value: Record<string, unknown>, versioned: boolean): ContextOptions | undefined {
  if (!versioned) {
    if (Object.hasOwn(value, "context")) throw new RequestError(400, "上下文派发需要版本化入口");
    return;
  }
  const input = value.context;
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError(400, "需要 context 对象");
  const { enabled, previewDigest, ...unknown } = input as Record<string, unknown>;
  if (Object.keys(unknown).length || (enabled !== undefined && typeof enabled !== "boolean") ||
      (previewDigest !== undefined && (typeof previewDigest !== "string" || !/^[a-f\d]{64}$/.test(previewDigest)))) {
    throw new RequestError(400, "上下文选项无效");
  }
  return { enabled, previewDigest } as ContextOptions;
}

function resolveResultEvidence(store: Store, ref: string) {
  const result = /^wr:\/\/([^/]+)\/result\/([^/#]+)#chars=(\d+)-(\d+)$/.exec(ref);
  if (!result || !isUuid4(result[1])) return;
  const evidence = store.memoryResult(result[2]);
  const range = { start: Number(result[3]), end: Number(result[4]) };
  if (evidence?.workstationUuid === result[1] && isValidSourceRange(evidence.text, range)) return { evidence, range };
}

export function readEvidence(store: Store, ref: string) {
  const task = /^wr:\/\/([^/]+)\/task\/([^/]+)\/assignment\/([^/#]+)$/.exec(ref);
  if (task && isUuid4(task[1])) {
    const evidence = store.memoryAssignment(task[3]);
    if (evidence?.workstationUuid === task[1]) {
      const { taskId, instruction, state, error, resultText } = evidence;
      return { ref, taskId, assignmentId: task[3],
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

export function registerMemoryRoutes(app: FastifyInstance, { store, projects, memory, requireTrustedRead, canWriteRemotely, write }: {
  store: Store; projects: ProjectCatalog; memory?: MemoryService;
  requireTrustedRead: (request: FastifyRequest) => void; canWriteRemotely: (request: FastifyRequest) => boolean;
  write: (request: FastifyRequest, target: string, input: object, action: () => { status: number; body: Record<string, unknown> }) =>
    { status: number; body: Record<string, unknown> };
}) {
  function activeMemory() {
    if (!memory) throw new RequestError(404, "工作机未启用记忆", "MEMORY_DISABLED");
    return memory;
  }

  function memoryProject(input: unknown) {
    if (input === undefined) return;
    const id = text(input, "projectId", 128);
    if (id !== assistantProjectId) return projects.requireActive(id, true);
    const assistant = projects.assistant();
    if (!assistant) throw new RequestError(400, "个人助理不可用");
    return assistant;
  }

  app.get<{ Params: { id: string; assignmentId: string } }>(assignmentContextPath, request => {
    requireTrustedRead(request);
    const snapshot = store.assignmentContext(request.params.id, request.params.assignmentId);
    if (!snapshot) throw new RequestError(404, "找不到冻结的派发上下文", "CONTEXT_SNAPSHOT_MISSING");
    return snapshot;
  });
  app.get("/api/memory/overview", request => {
    requireTrustedRead(request);
    return { ...activeMemory().overview(), workstationUuid: store.memoryIdentity().workstationUuid,
      writable: activeMemory().writable && canWriteRemotely(request) };
  });
  app.get("/api/memory/git", request => {
    requireTrustedRead(request);
    return activeMemory().git();
  });
  app.get<{ Querystring: { projectId?: string } }>("/api/memory/files", request => {
    requireTrustedRead(request);
    return activeMemory().files(memoryProject(request.query.projectId));
  });
  app.get<{ Querystring: { path?: string; projectId?: string } }>("/api/memory/file", request => {
    requireTrustedRead(request);
    return activeMemory().readFile(text(request.query.path, "path", 512), memoryProject(request.query.projectId));
  });
  app.get("/api/memory/changelog", async request => {
    requireTrustedRead(request);
    const active = () => projects.listDispatchTargets().filter(project => !project.archived);
    const changes = await activeMemory().changes(active());
    // A project can be archived or removed while Git runs.
    const current = new Set(active().map(project => project.id));
    return { changes: changes.map(change => change.projectId && !current.has(change.projectId) ? { ...change, projectId: null } : change) };
  });
  app.get<{ Querystring: { ref?: string } }>("/api/memory/evidence", request => {
    requireTrustedRead(request);
    activeMemory();
    const evidence = readEvidence(store, text(request.query.ref, "ref", 512));
    if (!evidence) throw new RequestError(404, "此工作机未找到该证据", "MEMORY_EVIDENCE_MISSING");
    return evidence;
  });

  function requireWrite(request: FastifyRequest) {
    requireTrustedRead(request);
    if (!canWriteRemotely(request)) throw new RequestError(403, "远程入口未启用记忆写入", "MEMORY_REMOTE_WRITES_DISABLED");
    return activeMemory();
  }

  app.post("/api/memory/file", (request, reply) => {
    const active = requireWrite(request);
    const input = body(request);
    const { path, content, expectedEtag, projectId, ...unknown } = input;
    if (Object.keys(unknown).length || (content !== null && typeof content !== "string") ||
        (expectedEtag !== null && (typeof expectedEtag !== "string" || !/^[a-f\d]{64}$/.test(expectedEtag)))) {
      throw new RequestError(400, "记忆文件内容或版本无效");
    }
    const result = write(request, "/api/memory/file", input, () => ({ status: 200, body: active.saveFile(
      { path: text(path, "path", 512), content, expectedEtag, actor: "user" }, memoryProject(projectId)) }));
    return reply.code(result.status).send(result.body);
  });
  app.post<{ Params: { id: string } }>("/api/memory/changelog/:id/revert", (request, reply) => {
    const active = requireWrite(request);
    const { id } = request.params;
    const result = write(request, `/api/memory/changelog/${encodeURIComponent(id)}/revert`, body(request),
      () => ({ status: 200, body: active.revert(id) }));
    return reply.code(result.status).send(result.body);
  });
  app.post("/api/memory/dream", (request, reply) => {
    const result = requireWrite(request).requestRun();
    return reply.code(202).send(result);
  });
}
