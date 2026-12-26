import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PaOrganizer } from "../pa-organize.ts";
import type { PersonalAgent } from "../pa-service.ts";
import { body, text } from "../request-input.ts";
import { RequestError } from "../request-error.ts";

export function registerPaRoutes(app: FastifyInstance, pa: PersonalAgent, local: (request: FastifyRequest) => void, organizer?: PaOrganizer) {
  app.get("/api/pa/events", (request) => {
    local(request);
    const { after, window, snapshot, older } = request.query as Record<string, unknown>;
    if (window !== undefined || snapshot !== undefined || older !== undefined) {
      if (window !== "1" || after !== undefined ||
          (snapshot !== undefined && (typeof snapshot !== "string" || !/^[a-f0-9-]{36}$/.test(snapshot))) ||
          (older !== undefined && (older !== "1" || !snapshot))) {
        throw new RequestError(400, "无效的 PA 历史分页参数");
      }
      return pa.eventWindow(snapshot as string | undefined, older === "1", organizer && (() => organizer.list()));
    }
    let view;
    if (after === undefined) {
      view = pa.view();
    } else {
      if (typeof after !== "string" || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) {
        throw new RequestError(400, "无效的 PA 事件游标");
      }
      view = pa.view(Number(after));
    }
    return organizer ? { ...view, organizeProposals: view.enabled ? organizer.list() : [] } : view;
  });
  app.get<{ Params: { id: string } }>("/api/pa/mandates/:id", (request) => {
    local(request);
    const mandate = pa.view().mandates.find((item) => item.id === request.params.id);
    if (!mandate) throw new RequestError(404, "未找到 PA 委托");
    return mandate;
  });
  app.post("/api/pa/inputs", (request, reply) => {
    local(request);
    const result = pa.command("inputs", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post("/api/pa/standing", (request, reply) => {
    local(request);
    const result = pa.command("standing", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post("/api/pa/chat/clear", (request, reply) => {
    local(request);
    const result = pa.command("clear-chat", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post("/api/pa/attention/dismiss", (request, reply) => {
    local(request);
    const result = pa.command("dismiss", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  const routes = [
    ["grants", "revoke"],
    ["mandates", "control"],
    ["mandates", "links"],
    ["actions", "decision"],
    ["actions", "preview"],
  ] as const;
  for (const [section, operation] of routes) {
    app.post<{ Params: { id: string } }>(`/api/pa/${section}/:id/${operation}`, (request, reply) => {
      local(request);
      const result = pa.command(operation, request.params.id, body(request));
      return reply.code(result.status).send(result.body);
    });
  }
}

export function registerPaOrganizeRoutes(app: FastifyInstance, organizer: PaOrganizer, local: (request: FastifyRequest) => void) {
  app.get("/api/pa/organize/proposals", (request) => {
    local(request);
    const { projectId, taskId } = request.query as { projectId?: unknown; taskId?: unknown };
    if ((projectId === undefined) === (taskId === undefined)) throw new RequestError(400, "请选择项目或任务");
    return { proposals: organizer.list(taskId !== undefined ? { taskId: text(taskId, "任务 ID", 128) }
      : { projectId: text(projectId, "项目 ID", 128) }) };
  });
  app.post("/api/pa/organize/run", async (request) => {
    local(request);
    const input = body(request);
    const projectId = text(input.projectId, "项目 ID", 128);
    const result = await organizer.runNow(projectId);
    return { ...result, proposals: organizer.list({ projectId }) };
  });
  app.post<{ Params: { id: string } }>("/api/pa/organize/proposals/:id/decide", (request) => {
    local(request);
    const input = body(request);
    const { decision } = input;
    if (decision !== "confirm" && decision !== "reject") throw new RequestError(400, "无效的决定");
    const expectedVersion = decision === "confirm" ? text(input.expectedVersion, "建议版本", 128) : undefined;
    return organizer.decide(text(request.params.id, "建议 ID", 128), decision, expectedVersion);
  });
}
