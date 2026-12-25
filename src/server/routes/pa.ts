import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PersonalAgent } from "../pa-service.ts";
import { body } from "../request-input.ts";
import { RequestError } from "../request-error.ts";

export function registerPaRoutes(app: FastifyInstance, pa: PersonalAgent, local: (request: FastifyRequest) => void) {
  app.get("/api/pa/events", (request) => {
    local(request);
    const { after } = request.query as { after?: unknown };
    if (after === undefined) return pa.view();
    if (typeof after !== "string" || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after))) {
      throw new RequestError(400, "无效的 PA 事件游标");
    }
    return pa.view(Number(after));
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
