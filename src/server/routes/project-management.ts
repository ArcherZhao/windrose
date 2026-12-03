import type { FastifyInstance, FastifyRequest } from "fastify";
import { discoverToolDirectories } from "../../tools/adapter.ts";
import { projectDirectoryPresentation, type ProjectCatalog } from "../project-management.ts";
import { RequestError } from "../request-error.ts";
import { body, text } from "../request-input.ts";
import type { ServiceConfig, Tool } from "../service-config.ts";
import type { Store } from "../store.ts";

export const projectManagementPath = "/api/project-management";

type Receipt = ReturnType<Store["command"]>;

export function registerProjectManagementRoutes(app: FastifyInstance, { projects, requireTool, config, discoveryCwd, write }: {
  projects: ProjectCatalog;
  requireTool: (toolId: string) => Tool;
  config: Pick<ServiceConfig, "timeoutMs">;
  discoveryCwd: string;
  write: (request: FastifyRequest, target: string, input: object, action: () => Receipt) => Receipt;
}) {
  const directoryProbes = new Map<string, ReturnType<typeof discoverToolDirectories>>();

  app.get(projectManagementPath, async () => ({
    projects: projects.list().map(project => {
      const { id, name, archived, source } = project;
      return { id, name, ...projectDirectoryPresentation(project),
        ...(archived ? { archived } : {}), source };
    }),
  }));

  app.post(projectManagementPath + "/projects", async (request, reply) => {
    const input = body(request);
    const cwd = text(input.cwd, "项目目录", 4096);
    const name = input.name === undefined ? undefined : text(input.name, "项目名称", 256).trim();
    if (Object.keys(input).some(key => key !== "cwd" && key !== "name")) throw new RequestError(400, "未知的项目字段");
    const receipt = write(request, projectManagementPath + "/projects", { cwd, name }, () => ({
      status: 201, body: { projectId: projects.add(cwd, name) },
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>(projectManagementPath + "/projects/:id", async (request, reply) => {
    const id = text(request.params.id, "项目 ID", 128);
    const input = body(request);
    const keys = Object.keys(input);
    if (keys.length !== 1 || !["name", "archived", "confirmDirectory"].includes(keys[0]!)) {
      throw new RequestError(400, "请选择改名、归档、恢复或确认目录");
    }
    let change;
    if (keys[0] === "name") change = { name: text(input.name, "项目名称", 256).trim() };
    else if (typeof input.archived === "boolean") change = { archived: input.archived };
    else if (typeof input.confirmDirectory === "string" && /^[a-f0-9]{64}$/.test(input.confirmDirectory)) {
      change = { confirmDirectory: input.confirmDirectory };
    } else throw new RequestError(400, "无效的项目操作");
    const receipt = write(request, projectManagementPath + "/projects/" + encodeURIComponent(id), change, () => ({
      status: 200, body: { projectId: projects.update(id, change) },
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post(projectManagementPath + "/discover", async request => {
    const tool = requireTool(text(body(request).toolId, "工具 ID", 128));
    let probe = directoryProbes.get(tool.id);
    if (!probe) {
      if (directoryProbes.size >= 2) throw new RequestError(409, "正在发现项目目录，请稍后重试");
      probe = discoverToolDirectories(tool, { cwd: discoveryCwd, timeoutMs: Math.min(config.timeoutMs, 6500) })
        .finally(() => directoryProbes.delete(tool.id));
      directoryProbes.set(tool.id, probe);
    }
    const result = await probe.catch((error: unknown) => {
      throw new RequestError(422, error instanceof Error ? error.message : "读取工具目录失败", "PROJECT_DISCOVERY_FAILED");
    });
    if (!result.supported) throw new RequestError(422, "工具不支持列出会话目录", "PROJECT_DISCOVERY_UNSUPPORTED");
    return { directories: projects.excludeReservedDirectories(result.directories), truncated: result.truncated };
  });
}
