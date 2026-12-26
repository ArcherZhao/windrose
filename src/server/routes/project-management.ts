import type { FastifyInstance, FastifyRequest } from "fastify";
import { discoverToolDirectories } from "../../tools/adapter.ts";
import { directoryReader } from "../../tools/working-directory.ts";
import { projectDirectoryPresentation, readAdditionalDirectoryPaths, type ProjectCatalog } from "../project-management.ts";
import { RequestError } from "../request-error.ts";
import { body, text } from "../request-input.ts";
import type { ServiceConfig, Tool } from "../service-config.ts";
import type { Store } from "../store.ts";

export const projectManagementPath = "/api/project-management";

type Receipt = ReturnType<Store["command"]>;

export function registerProjectManagementRoutes(app: FastifyInstance, { projects, requireTool, config, discoveryCwd, write, replay }: {
  projects: ProjectCatalog;
  requireTool: (toolId: string) => Tool;
  config: Pick<ServiceConfig, "timeoutMs">;
  discoveryCwd: string;
  write: (request: FastifyRequest, target: string, input: object, action: () => Receipt) => Receipt;
  replay: (request: FastifyRequest, target: string, input: object) => Receipt | undefined;
}) {
  const directoryProbes = new Map<string, ReturnType<typeof discoverToolDirectories>>();

  async function writePrepared(request: FastifyRequest, target: string, input: object, status: number,
    prepare: () => Promise<() => string>) {
    const prior = replay(request, target, input);
    if (prior) return prior;
    let commit;
    try {
      commit = await prepare();
    } catch (error) {
      // Another attempt with the same key may have committed while validation was waiting on disk.
      const prior = replay(request, target, input);
      if (prior) return prior;
      throw error;
    }
    return write(request, target, input, () => ({ status, body: { projectId: commit() } }));
  }

  app.get(projectManagementPath, async () => {
    const read = directoryReader();
    const targets = projects.list();
    const assistant = projects.pendingAssistantConfirmation(targets, read);
    const present = (project: typeof targets[number]) => {
      const { id, name, archived, source, additionalDirectories } = project;
      return { id, name, ...projectDirectoryPresentation(project, projects.platform, read),
        ...(additionalDirectories?.length ? { additionalDirectories } : {}), ...(archived ? { archived } : {}), source };
    };
    return {
      additionalDirectoriesSupported: true,
      projectDeletionSupported: true,
      projects: targets.map(present),
      ...(assistant?.assistantDirectoryCandidate ? { assistantDirectory: present(assistant) } : {}),
    };
  });

  app.post(projectManagementPath + "/projects", async (request, reply) => {
    const input = body(request);
    const cwd = text(input.cwd, "项目目录", 4096);
    const name = input.name === undefined ? undefined : text(input.name, "项目名称", 256).trim();
    if (Object.keys(input).some(key => !["cwd", "name", "additionalDirectories"].includes(key))) {
      throw new RequestError(400, "未知的项目字段");
    }
    const additionalDirectories = input.additionalDirectories === undefined ? undefined : readAdditionalDirectoryPaths(input.additionalDirectories);
    const receipt = await writePrepared(request, projectManagementPath + "/projects", { cwd, name, additionalDirectories },
      201, () => projects.prepareAdd(cwd, name, additionalDirectories ?? []));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>(projectManagementPath + "/projects/:id", async (request, reply) => {
    const id = text(request.params.id, "项目 ID", 128);
    const input = body(request);
    const keys = Object.keys(input);
    if (keys.length !== 1 || !["name", "archived", "confirmDirectory", "additionalDirectories", "delete"].includes(keys[0]!)) {
      throw new RequestError(400, "请选择改名、修改额外目录、归档、恢复、删除或确认目录");
    }
    const target = projectManagementPath + "/projects/" + encodeURIComponent(id);
    if (keys[0] === "additionalDirectories") {
      const additionalDirectories = readAdditionalDirectoryPaths(input.additionalDirectories);
      const receipt = await writePrepared(request, target, { additionalDirectories }, 200,
        () => projects.prepareAdditionalDirectoriesUpdate(id, additionalDirectories));
      return reply.code(receipt.status).send(receipt.body);
    }
    let change;
    if (keys[0] === "name") change = { name: text(input.name, "项目名称", 256).trim() };
    else if (keys[0] === "delete" && input.delete === true) change = { delete: true as const };
    else if (typeof input.archived === "boolean") change = { archived: input.archived };
    else if (typeof input.confirmDirectory === "string" && /^[a-f0-9]{64}$/.test(input.confirmDirectory)) {
      change = { confirmDirectory: input.confirmDirectory };
    } else throw new RequestError(400, "无效的项目操作");
    const receipt = write(request, target, change, () => ({
      status: 200, body: { projectId: projects.update(id, change) },
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post(projectManagementPath + "/discover", async request => {
    const tool = requireTool(text(body(request).toolId, "工具 ID", 128));
    let workspace;
    try { workspace = projects.systemToolWorkspace(discoveryCwd); workspace.check(); }
    catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : "系统探测目录不可用", "PROJECT_DISCOVERY_FAILED");
    }
    const key = JSON.stringify([tool.id, workspace.key]);
    let probe = directoryProbes.get(key);
    if (!probe) {
      if (directoryProbes.size >= 2) throw new RequestError(409, "正在发现项目目录，请稍后重试");
      probe = discoverToolDirectories(tool, { toolId: tool.id, cwd: workspace.path, workspace, timeoutMs: Math.min(config.timeoutMs, 6500) })
        .finally(() => directoryProbes.delete(key));
      directoryProbes.set(key, probe);
    }
    const result = await probe.catch((error: unknown) => {
      throw new RequestError(422, error instanceof Error ? error.message : "读取工具目录失败", "PROJECT_DISCOVERY_FAILED");
    });
    try { workspace.check(); }
    catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : "系统探测目录不可用", "PROJECT_DISCOVERY_FAILED");
    }
    if (!result.supported) throw new RequestError(422, "工具不支持列出会话目录", "PROJECT_DISCOVERY_UNSUPPORTED");
    return { directories: projects.excludeReservedDirectories(result.directories), truncated: result.truncated };
  });
}
