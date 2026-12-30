import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PaOrganizer } from "../pa-organize.ts";
import type { PersonalAgent } from "../pa-service.ts";
import { body, text } from "../request-input.ts";
import { RequestError } from "../request-error.ts";

const actionRoutes = [
  ["grants", "revoke"],
  ["mandates", "control"],
  ["mandates", "links"],
  ["actions", "decision"],
  ["actions", "preview"],
] as const;

const paPaths = {
  events: "/api/pa/events",
  mandate: "/api/pa/mandates/:id",
  proposals: "/api/pa/organize/proposals",
  inputs: "/api/pa/inputs",
  standing: "/api/pa/standing",
  clearChat: "/api/pa/chat/clear",
  dismiss: "/api/pa/attention/dismiss",
  organize: "/api/pa/organize/run",
  decide: "/api/pa/organize/proposals/:id/decide",
};
export const paReadPaths = [paPaths.events, paPaths.mandate, paPaths.proposals];
export const paMutationPaths = [
  paPaths.inputs, paPaths.standing, paPaths.clearChat, paPaths.dismiss,
  ...actionRoutes.map(([section, operation]) => `/api/pa/${section}/:id/${operation}`),
  paPaths.organize, paPaths.decide,
];

function visibleState<T extends object>(state: T, local: boolean) {
  if (local) return state;
  const { deletedPaChecks, ...remoteState } = state as T & { deletedPaChecks?: unknown };
  return remoteState;
}

export function registerPaRoutes(app: FastifyInstance, pa: PersonalAgent, access: (request: FastifyRequest) => boolean, organizer?: PaOrganizer) {
  app.get(paPaths.events, (request) => {
    const local = access(request);
    const { after, window, snapshot, older } = request.query as Record<string, unknown>;
    if (window !== undefined || snapshot !== undefined || older !== undefined) {
      if (window !== "1" || after !== undefined ||
          (snapshot !== undefined && (typeof snapshot !== "string" || !/^[a-f0-9-]{36}$/.test(snapshot))) ||
          (older !== undefined && (older !== "1" || !snapshot))) {
        throw new RequestError(400, "无效的 PA 历史分页参数");
      }
      const state = pa.eventWindow(snapshot as string | undefined, older === "1", organizer && (() => organizer.list()));
      return visibleState(state, local);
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
    const state = organizer ? { ...view, organizeProposals: view.enabled ? organizer.list() : [] } : view;
    return visibleState(state, local);
  });
  app.get<{ Params: { id: string } }>(paPaths.mandate, (request) => {
    access(request);
    const mandate = pa.view().mandates.find((item) => item.id === request.params.id);
    if (!mandate) throw new RequestError(404, "未找到 PA 委托");
    return mandate;
  });
  app.post(paPaths.inputs, (request, reply) => {
    access(request);
    const result = pa.command("inputs", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post(paPaths.standing, (request, reply) => {
    access(request);
    const result = pa.command("standing", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post(paPaths.clearChat, (request, reply) => {
    access(request);
    const result = pa.command("clear-chat", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  app.post(paPaths.dismiss, (request, reply) => {
    access(request);
    const result = pa.command("dismiss", "", body(request));
    return reply.code(result.status).send(result.body);
  });
  for (const [section, operation] of actionRoutes) {
    app.post<{ Params: { id: string } }>(`/api/pa/${section}/:id/${operation}`, (request, reply) => {
      access(request);
      const result = pa.command(operation, request.params.id, body(request));
      return reply.code(result.status).send(result.body);
    });
  }
}

export function registerPaOrganizeRoutes(app: FastifyInstance, organizer: PaOrganizer, access: (request: FastifyRequest) => void) {
  app.get(paPaths.proposals, (request) => {
    access(request);
    const { projectId, taskId } = request.query as { projectId?: unknown; taskId?: unknown };
    if ((projectId === undefined) === (taskId === undefined)) throw new RequestError(400, "请选择项目或任务");
    return { proposals: organizer.list(taskId !== undefined ? { taskId: text(taskId, "任务 ID", 128) }
      : { projectId: text(projectId, "项目 ID", 128) }) };
  });
  app.post(paPaths.organize, async (request) => {
    access(request);
    const input = body(request);
    const projectId = text(input.projectId, "项目 ID", 128);
    const result = await organizer.runNow(projectId);
    return { ...result, proposals: organizer.list({ projectId }) };
  });
  app.post<{ Params: { id: string } }>(paPaths.decide, (request) => {
    access(request);
    const input = body(request);
    const { decision } = input;
    if (decision !== "confirm" && decision !== "reject") throw new RequestError(400, "无效的决定");
    const expectedVersion = decision === "confirm" ? text(input.expectedVersion, "建议版本", 128) : undefined;
    return organizer.decide(text(request.params.id, "建议 ID", 128), decision, expectedVersion);
  });
}
