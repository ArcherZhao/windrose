import { constants, type Stats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, extname, isAbsolute, parse, relative, resolve, sep } from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { artifactListLimit, artifactSources, type ArtifactKind, type ArtifactSource } from "../artifact-sources.ts";
import { isProjectFileReferencePath } from "../project-file-references.ts";
import { projectAvailability, type ProjectCatalog } from "./project-management.ts";
import { artifactContentLimit, artifactContentPath, artifactContentPolicy, artifactListPath } from "./artifact-routes.ts";
import { RequestError } from "./request-error.ts";
import type { Store } from "./store.ts";

type Root = { written: string; real?: string };
type Candidate = ArtifactSource & { absolute?: string; fromBody: boolean };
export type ArtifactStatus = "ok" | "missing" | "outside" | "unresolved" | "unsupported";
export type ArtifactEntry = {
  source: string; name: string; kind: ArtifactKind; status: ArtifactStatus;
  size?: number; modifiedAt?: string; changedAfterResult?: boolean;
  /** Set for a file that the document reader can open: in the directory of a project that is in use. */
  projectPath?: string;
};
type HardLinks = Map<number, Set<number>>;
/** Decides privacy for a canonical path; extra workstation rules live with the caller. */
export type ArtifactPrivacy = (realPath: string, info: Stats, roots: string[], hardLinks: HardLinks) => Promise<boolean>;

const byteLimits: Partial<Record<ArtifactKind, number>> = { markdown: 1 << 20, text: 1 << 20, html: 1 << 20 };
const bitmapLimit = artifactContentLimit;
const imageTypes = new Map([[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
  [".gif", "image/gif"], [".webp", "image/webp"], [".svg", "image/svg+xml"]]);

function sizeLimit(kind: ArtifactKind, path: string) {
  if (kind === "image") return extname(path).toLowerCase() === ".svg" ? 1 << 20 : bitmapLimit;
  return byteLimits[kind];
}

export function inside(root: string, path: string) {
  const subpath = relative(root, path);
  return subpath === "" || (subpath !== ".." && !subpath.startsWith(".." + sep) && !isAbsolute(subpath));
}

async function readableRoots(directories: string[]): Promise<Root[]> {
  return Promise.all([...new Set(directories.map(directory => resolve(directory)))].map(async written =>
    ({ written, real: await realpath(written).catch(() => undefined) })))
    // A root that resolves to the filesystem root would expose the whole machine.
    .then(roots => roots.map(root => root.real && parse(root.real).root === root.real ? { ...root, real: undefined } : root));
}

function followupTexts(json: string | null) {
  if (!json) return [];
  try {
    const subagents = (JSON.parse(json) as { subagents?: unknown }).subagents;
    if (!Array.isArray(subagents)) return [];
    return subagents.flatMap(item => item && typeof item === "object" && item.sessionId === item.parentId &&
      typeof item.text === "string" && item.text ? [item.text as string] : []);
  } catch {
    return [];
  }
}

/** Reads a canonical path whole. Every check uses the opened file, so a replaced path cannot slip past them. */
export async function readVisibleFile(realPath: string, limit: number, realRoots: string[], isPrivate: ArtifactPrivacy) {
  let handle;
  try {
    handle = await open(realPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch {
    throw new RequestError(404, "文件已不存在或无法打开");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new RequestError(415, "只能预览普通文件");
    if (info.size > limit) throw new RequestError(413, "文件超过预览大小上限");
    if (await isPrivate(realPath, info, realRoots, new Map())) throw new RequestError(403, "文件不在可查看范围");
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset < data.length) throw new RequestError(409, "文件在读取时被修改，请重试");
    return data;
  } finally {
    await handle.close();
  }
}

export function createArtifactReader({ store, projects, artifactRoots = [], isPrivate, platform = process.platform }: {
  store: Store; projects: ProjectCatalog; artifactRoots?: string[]; isPrivate: ArtifactPrivacy; platform?: NodeJS.Platform;
}) {
  const tempRoots = [tmpdir(), ...(platform === "win32" ? [] : ["/tmp"])];

  async function load(taskId: string, resultId: string) {
    const result = store.artifactResult(taskId, resultId);
    if (!result) throw new RequestError(404, "找不到这条结果");
    // The personal assistant's workspace is not in the project list.
    const assistant = projects.assistant();
    const project = [...projects.list(), ...(assistant ? [assistant] : [])]
      .find(item => item.id === result.projectId || item.previousId === result.projectId);
    const cwd = project && !projectAvailability(project, projects.platform).directoryUnavailable ? project.cwd : undefined;
    const roots = await readableRoots([...(cwd ? [cwd, ...(project?.additionalDirectories ?? [])] : []),
      ...tempRoots, ...artifactRoots]);
    const resolvePath = (path: string) => path.startsWith("~/") ? resolve(homedir(), path.slice(2))
      : isAbsolute(path) ? resolve(path) : cwd ? resolve(cwd, path) : undefined;
    const merged = new Map<string, Candidate>();
    const add = (text: string, fromBody: boolean) => {
      for (const item of artifactSources(text)) {
        const absolute = resolvePath(item.path);
        const key = absolute ?? "\0" + item.source;
        if (!merged.has(key)) merged.set(key, { ...item, absolute, fromBody });
      }
    };
    add(result.text, true);
    for (const text of followupTexts(result.processFeedback)) add(text, false);
    const candidates = [...merged.values()];
    return { candidates: candidates.slice(0, artifactListLimit), truncated: candidates.length > artifactListLimit,
      roots, cwd, projectId: result.projectId, finishedAt: result.finishedAt ? Date.parse(result.finishedAt) : undefined };
  }

  // Text check first, so a path outside every root never reaches the filesystem.
  async function locate(candidate: Candidate, roots: Root[]) {
    if (!candidate.absolute) return { status: "unresolved" as const };
    const absolute = candidate.absolute;
    if (!roots.some(root => inside(root.written, absolute) || (root.real && inside(root.real, absolute)))) {
      return { status: "outside" as const };
    }
    let real: string;
    try {
      real = await realpath(absolute);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      return { status: code === "ENOENT" || code === "ENOTDIR" ? "missing" as const : "unsupported" as const };
    }
    const realRoots = roots.flatMap(root => root.real ? [root.real] : []);
    return realRoots.some(root => inside(root, real)) ? { status: "ok" as const, real, realRoots } : { status: "outside" as const };
  }

  // The document route accepts only projects in use. Results of an archived project stay readable as artifacts.
  function isActive(projectId: string) {
    try {
      projects.requireActive(projectId);
      return true;
    } catch (error) {
      if (error instanceof RequestError) return false;
      throw error;
    }
  }

  async function list(taskId: string, resultId: string) {
    const { candidates, truncated, roots, cwd, projectId, finishedAt } = await load(taskId, resultId);
    const projectRoot = cwd && isActive(projectId) && roots.find(root => root.written === resolve(cwd))?.real;
    const hardLinks: HardLinks = new Map();
    const artifacts: ArtifactEntry[] = [];
    for (const candidate of candidates) {
      const entry: ArtifactEntry = { source: candidate.source, name: basename(candidate.path), kind: candidate.kind, status: "ok" };
      artifacts.push(entry);
      const located = await locate(candidate, roots);
      if (located.status !== "ok") { entry.status = located.status; continue; }
      const info = await stat(located.real).catch(() => undefined);
      if (!info) { entry.status = "missing"; continue; }
      if (await isPrivate(located.real, info, located.realRoots, hardLinks)) { entry.status = "outside"; continue; }
      const limit = sizeLimit(candidate.kind, candidate.path);
      if (!info.isFile() || (limit !== undefined && info.size > limit)) { entry.status = "unsupported"; continue; }
      entry.size = info.size;
      entry.modifiedAt = info.mtime.toISOString();
      if (projectRoot && inside(projectRoot, located.real)) {
        const path = relative(projectRoot, located.real).split(sep).join("/");
        if (isProjectFileReferencePath(path)) entry.projectPath = path;
      }
      if (candidate.fromBody && finishedAt !== undefined) entry.changedAfterResult = info.mtimeMs > finishedAt;
    }
    return { artifacts, truncated };
  }

  async function read(taskId: string, resultId: string, source: string) {
    const { candidates, roots } = await load(taskId, resultId);
    const candidate = candidates.find(item => item.source === source);
    if (!candidate) throw new RequestError(404, "本轮产物中没有这个文件");
    if (candidate.kind === "other") throw new RequestError(415, "此类文件不支持预览");
    const located = await locate(candidate, roots);
    if (located.status === "missing") throw new RequestError(404, "文件已不存在");
    if (located.status !== "ok") throw new RequestError(403, "文件不在可查看范围");
    const data = await readVisibleFile(located.real, sizeLimit(candidate.kind, candidate.path) ?? 0, located.realRoots, isPrivate);
    const type = candidate.kind === "image" ? imageTypes.get(extname(candidate.path).toLowerCase())! : "text/plain; charset=utf-8";
    return { type, data };
  }

  return { list, read };
}

export function registerArtifactRoutes(app: FastifyInstance, { reader, requireTrustedRead }: {
  reader: ReturnType<typeof createArtifactReader>; requireTrustedRead: (request: FastifyRequest) => void;
}) {
  type Params = { id: string; resultId: string };
  app.get<{ Params: Params }>(artifactListPath, async request => {
    requireTrustedRead(request);
    return reader.list(request.params.id, request.params.resultId);
  });
  app.get<{ Params: Params; Querystring: { source?: unknown } }>(artifactContentPath, async (request, reply) => {
    requireTrustedRead(request);
    const { source } = request.query;
    if (typeof source !== "string" || !source || source.length > 4096) throw new RequestError(400, "缺少产物路径");
    const { type, data } = await reader.read(request.params.id, request.params.resultId, source);
    return reply.type(type).header("X-Content-Type-Options", "nosniff")
      .header("Content-Security-Policy", artifactContentPolicy).send(data);
  });
}
