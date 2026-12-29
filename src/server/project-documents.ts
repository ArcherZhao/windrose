import { lstat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { readVisibleFile, type ArtifactPrivacy } from "./artifacts.ts";
import { projectDirectoryPath, projectDocumentPath } from "./project-document-routes.ts";
import { listProjectDirectory, resolveProjectPath } from "./project-files.ts";
import { projectAvailability, type ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";

const documentLimit = 1 << 20;
const documentTypes = new Set([".md", ".markdown"]);

export function registerProjectDocumentRoutes(app: FastifyInstance, { projects, requireTrustedRead, isPrivate }: {
  projects: ProjectCatalog; requireTrustedRead: (request: FastifyRequest) => void; isPrivate: ArtifactPrivacy;
}) {
  type DocumentRequest = FastifyRequest<{ Params: { id: string }; Querystring: { path?: unknown } }>;

  function locate(request: DocumentRequest) {
    const project = projects.requireActive(request.params.id);
    if (project.source === "assistant") throw new RequestError(404, "个人助理没有项目目录");
    if (projectAvailability(project, projects.platform).directoryUnavailable) throw new RequestError(409, "项目目录不可用");
    const path = request.query.path ?? "";
    if (typeof path !== "string") throw new RequestError(400, "请输入项目内的相对路径");
    return { cwd: project.cwd, path };
  }

  app.get<{ Params: { id: string }; Querystring: { path?: unknown } }>(projectDirectoryPath, async (request, reply) => {
    requireTrustedRead(request);
    reply.header("Cache-Control", "no-store");
    const { cwd, path } = locate(request);
    const { root, target } = await resolveProjectPath(cwd, path);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    reply.raw.once("close", cancel);
    try {
      const { entries, truncated } = await listProjectDirectory(target, path, controller.signal);
      const hardLinks = new Map<number, Set<number>>();
      const visible = [];
      for (const entry of entries) {
        controller.signal.throwIfAborted();
        const filename = join(root, entry.path);
        const info = await lstat(filename).catch(() => undefined);
        // A file that vanished or cannot be checked is left out.
        if (!info || await isPrivate(filename, info, [root], hardLinks).catch(() => true)) continue;
        visible.push({ name: entry.path.slice(path ? path.length + 1 : 0), kind: entry.kind });
      }
      return { entries: visible, truncated };
    } finally {
      reply.raw.off("close", cancel);
    }
  });

  app.get<{ Params: { id: string }; Querystring: { path?: unknown } }>(projectDocumentPath, async (request, reply) => {
    requireTrustedRead(request);
    reply.header("Cache-Control", "no-store");
    const { cwd, path } = locate(request);
    // Listing shows every name, so the type check is what keeps files such as .env unread.
    if (!documentTypes.has(extname(path).toLowerCase())) throw new RequestError(415, "只能阅读 Markdown 文件");
    const { root, target } = await resolveProjectPath(cwd, path);
    const data = await readVisibleFile(target, documentLimit, [root], isPrivate);
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(data) };
    } catch {
      throw new RequestError(415, "文件不是 UTF-8 编码，无法显示");
    }
  });
}
