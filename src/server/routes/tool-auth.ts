import type { FastifyInstance, FastifyRequest } from "fastify";
import type { AcpAccountSummary } from "../../tools/acp-status.ts";
import type { ToolWorkspace } from "../../tools/tool-workspace.ts";
import { RequestError } from "../request-error.ts";
import { body, text, uuidPattern } from "../request-input.ts";
import type { Tool } from "../service-config.ts";
import type { createToolAuthRuntime } from "../tool-auth.ts";

export function registerToolAuthRoutes(app: FastifyInstance, { toolAuth, requireLocalToolAuth, findTool, available,
  toolStatusWorkspace, accountSummary }: {
  toolAuth: ReturnType<typeof createToolAuthRuntime>;
  requireLocalToolAuth: (request: FastifyRequest, requireExpectedWorkstation?: boolean) => void;
  findTool: (toolId: string) => Tool;
  available: (tool: Tool) => boolean;
  toolStatusWorkspace: (projectId?: string) => ToolWorkspace;
  accountSummary: (toolId: string) => AcpAccountSummary | undefined;
}) {
  app.get<{ Params: { id: string } }>("/api/tools/:id/auth", async request => {
    requireLocalToolAuth(request);
    const tool = findTool(text(request.params.id, "toolId", 128));
    const operation = toolAuth.get(tool.id);
    const summary = accountSummary(tool.id);
    return {
      ...(operation ? { operation } : {}),
      ...(summary ? { accountSummary: summary } : {}),
    };
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/login", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    if (!available(tool)) throw new RequestError(409, "当前工具入口不可用，无法发起认证", "TOOL_UNAVAILABLE");
    const input = body(request);
    for (const key of Object.keys(input)) {
      if (key !== "methodId" && key !== "projectId" && key !== "switchAccount") {
        throw new RequestError(400, "无效的认证请求参数");
      }
    }
    const methodId = text(input.methodId, "methodId", 128);
    const projectId = input.projectId === undefined ? undefined : text(input.projectId, "projectId", 128);
    if (input.switchAccount !== undefined && typeof input.switchAccount !== "boolean") {
      throw new RequestError(400, "switchAccount 必须是布尔值");
    }
    const operation = await toolAuth.startLogin(tool, {
      workspace: toolStatusWorkspace(projectId), methodId, switchAccount: input.switchAccount === true,
    });
    return reply.code(202).send({ operation });
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/logout", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    if (!available(tool)) throw new RequestError(409, "当前工具入口不可用，无法退出登录", "TOOL_UNAVAILABLE");
    const input = body(request);
    for (const key of Object.keys(input)) {
      if (key !== "projectId") throw new RequestError(400, "无效的退出登录参数");
    }
    const projectId = input.projectId === undefined ? undefined : text(input.projectId, "projectId", 128);
    const operation = await toolAuth.startLogout(tool, { workspace: toolStatusWorkspace(projectId) });
    return reply.code(202).send({ operation });
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/cancel", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    const input = body(request);
    if (Object.keys(input).length !== 1 || typeof input.operationId !== "string" || !uuidPattern.test(input.operationId)) {
      throw new RequestError(400, "无效的认证操作 ID");
    }
    const operation = await toolAuth.cancel(tool.id, input.operationId);
    return reply.send({ operation });
  });
}
