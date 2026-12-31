import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolve } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isRemoteOrigin, readPrivateLocalFile } from "../remote-config.ts";
import { artifactContentLimit, artifactContentPath, artifactContentPolicy, artifactContentTypes, artifactListPath } from "./artifact-routes.ts";
import { projectDirectoryPath, projectDocumentPath } from "./project-document-routes.ts";
import { projectChangedFilePath, projectChangesPath } from "./project-changes-routes.ts";
import { inputImageByteLimit } from "./input-image.ts";
import { RequestError } from "./request-error.ts";
import { assignmentLocatePath, boundWorkstationPath, commandReceiptPath, expectedWorkstationHeader, imageUploadPath, sessionMovePath,
  taskLifecyclePath, taskMergePath, taskTitlePath } from "./request-input.ts";
import { assignmentContextPath, assignmentModes, assignmentPath, contextPreviewPath, memoryMutationPaths,
  memoryReadPaths, newContextPath } from "./routes/memory.ts";

import { paMutationPaths, paReadPaths } from "./routes/pa.ts";
import { assignmentVerdictPath, manualReviewPath } from "./routes/review.ts";

type FileConnection = { origin: string; credentialsFile: string };
export type ManagedDeviceConnection = { origin: string; token: string };
type Connection = FileConnection | ManagedDeviceConnection;
export type RemoteWorkstationConfig = FileConnection | null | undefined;
const instanceIdPattern = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const prefix = "/w/:instanceId";
const imageUploadPaths = [imageUploadPath, boundWorkstationPath(imageUploadPath)];
export const isImageUploadRoute = (route: string | undefined) => route !== undefined &&
  imageUploadPaths.some(path => route === path || route === prefix + path);
const directoryPath = "/api/remote-workstations";
const bindingHeader = "x-windrose-target-binding";
const taskEventsPath = "/api/tasks/:id/events";
const approvalSubscriptionPath = "/api/push/subscriptions";
const eventStreamType = /^text\/event-stream(?:\s*;|$)/i;

const dispatchRoutes = ["/api/tasks", newContextPath, manualReviewPath, assignmentVerdictPath, ...assignmentModes.flatMap(mode => {
  const path = assignmentPath(":id", mode);
  return [path, path + "/context"];
})];

// The relay forwards explicit browser routes, including aliases the receiving workstation must verify.
const workspaceRoutes = {
  GET: ["/api/bootstrap", "/api/overview", "/api/queue/needs-check", "/api/queue/session",
    "/api/projects/:id/files", projectChangesPath, projectChangedFilePath, projectDirectoryPath, projectDocumentPath, "/api/tools/:id/status",
    "/api/tasks/:id", "/api/tasks/sidebar", "/api/tasks/versions", commandReceiptPath, boundWorkstationPath(commandReceiptPath), "/api/sessions",
    "/api/composer-defaults", "/api/tool-options", "/api/push",
    "/api/project-management", "/api/sessions/preview", "/api/sessions/telemetry",
    "/api/tasks/:id/assignments/:assignmentId/material",
    "/api/tasks/:id/assignments/:assignmentId/process-parts",
    "/api/tasks/:id/results/:resultId/material-candidates", artifactListPath, artifactContentPath,
    assignmentContextPath, assignmentLocatePath, ...memoryReadPaths, ...paReadPaths],
  POST: ["/api/tools/:id/preferences", "/api/task-history/search", ...dispatchRoutes, ...dispatchRoutes.map(boundWorkstationPath),
    taskLifecyclePath, boundWorkstationPath(taskLifecyclePath), taskTitlePath, boundWorkstationPath(taskTitlePath),
    sessionMovePath, boundWorkstationPath(sessionMovePath), taskMergePath, boundWorkstationPath(taskMergePath),
    "/api/assignments/:id/cancel", "/api/assignments/:id/stop",
    "/api/sessions/read", "/api/sessions/read/close",
    "/api/assignments/:id/subagents/:childKey/cancel", boundWorkstationPath("/api/assignments/:id/subagents/:childKey/cancel"),
    "/api/assignments/:id/subagents/:childKey/notify-parent", boundWorkstationPath("/api/assignments/:id/subagents/:childKey/notify-parent"),
    "/api/assignments/:id/append", boundWorkstationPath("/api/assignments/:id/append"),
    "/api/assignments/:id/elicitations/:requestId", boundWorkstationPath("/api/assignments/:id/elicitations/:requestId"),
    approvalSubscriptionPath, "/api/push/subscriptions/revoke", "/api/project-management/projects",
    "/api/project-management/projects/:id", "/api/project-management/discover", contextPreviewPath, ...memoryMutationPaths, ...paMutationPaths],
} as const;

export const deviceWorkstationRoutes = [
  ...workspaceRoutes.GET.map(path => ({ method: "GET", path })),
  { method: "GET", path: taskEventsPath },
  ...workspaceRoutes.POST.map(path => path === approvalSubscriptionPath
    ? { method: "POST", path, rejectApprovalNotifications: true }
    : { method: "POST", path }),
  ...imageUploadPaths.map(path => ({ method: "POST", path })),
];

export function isLocalWorkstationRoute(url: string | undefined) {
  return url === directoryPath || url?.startsWith(`${prefix}/`) === true;
}

export function readRemoteWorkstationConfig(value: unknown, directory: string): RemoteWorkstationConfig {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { origin, credentialsFile } = value as Partial<FileConnection>;
  return typeof credentialsFile === "string" && credentialsFile.trim() && !credentialsFile.includes("\0")
    ? { origin: typeof origin === "string" ? origin : "", credentialsFile: resolve(directory, credentialsFile) } : null;
}

export function isRemoteWorkstationCredentialPath(config: RemoteWorkstationConfig, filename: string) {
  return !!config && resolve(filename) === resolve(config.credentialsFile);
}

export async function isRemoteWorkstationCredentialFile(config: RemoteWorkstationConfig, filename: string, fileStat?: Stats) {
  if (!config) return false;
  if (isRemoteWorkstationCredentialPath(config, filename)) return true;
  try {
    // Also protect aliases into the static root through symbolic or hard links.
    const [credential, candidate] = await Promise.all([stat(config.credentialsFile), fileStat ?? stat(filename)]);
    return credential.dev === candidate.dev && credential.ino === candidate.ino;
  } catch {
    return false;
  }
}

function requireConnection(config: Connection | null | undefined): Connection {
  if (config && isRemoteOrigin(config.origin)) return config;
  throw config === undefined
    ? new RequestError(404, "尚未配置远端工作机连接", "ECS_CONNECTION_UNCONFIGURED")
    : new RequestError(503, "远端工作机连接配置无效", "ECS_CONNECTION_INVALID");
}

async function authorization(connection: Connection) {
  const message = "本机 ECS 登录凭据无效，请检查凭据文件";
  if ("token" in connection) return `Bearer ${connection.token}`;
  try {
    const bytes = await readPrivateLocalFile(connection.credentialsFile, message);
    const parsed = JSON.parse(bytes.toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(message);
    const { email, password, token, origin, instanceId } = parsed;
    if (Object.hasOwn(parsed, "token")) {
      if (typeof token === "string" && /^[a-f0-9]{64}$/.test(token) &&
          (origin === undefined || origin === connection.origin) &&
          (instanceId === undefined || typeof instanceId === "string" && instanceIdPattern.test(instanceId))) {
        return `Bearer ${token}`;
      }
      throw new Error(message);
    }
    if (typeof email === "string" && /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email) &&
        typeof password === "string" && password) {
      return `Basic ${Buffer.from(`${email}:${password}`).toString("base64")}`;
    }
  } catch {
    // Keep the local credential path and contents out of responses and logs.
  }
  throw new RequestError(503, message, "ECS_CONNECTION_INVALID");
}

function binding(connection: Connection, instanceId: string) {
  return createHash("sha256").update("windrose-local-workspace-v1\0").update(connection.origin).update("\0").update(instanceId).digest("hex");
}

function requireInstanceId(id: string) {
  if (!instanceIdPattern.test(id)) throw new RequestError(404, "未找到 Windrose 实例");
}

function invalidResponse() {
  return new RequestError(502, "ECS 返回了无效的响应", "ECS_INVALID_RESPONSE");
}

async function requestGateway(url: URL, headers: OutgoingHttpHeaders, reply: FastifyReply, payload?: Buffer,
  streamingShutdown?: AbortSignal, binary = false) {
  const timeout = new AbortController();
  const timeoutTimer = setTimeout(() => timeout.abort(), 15_000);
  timeoutTimer.unref();
  const disconnected = new AbortController();
  const onClose = () => { clearTimeout(timeoutTimer); disconnected.abort(); };
  if (reply.raw.destroyed) onClose();
  reply.raw.once("close", onClose);
  const encrypted = url.protocol === "https:";
  try {
    return await new Promise<IncomingMessage>((accept, reject) => {
      const upstream = (encrypted ? httpsRequest : httpRequest)(url, {
        method: payload === undefined ? "GET" : "POST",
        headers: { "Accept-Encoding": "identity", ...headers },
        signal: AbortSignal.any([timeout.signal, disconnected.signal, ...(streamingShutdown ? [streamingShutdown] : [])]),
        ...(encrypted ? { rejectUnauthorized: true } : {}),
      }, response => {
        // Some responses are discarded by the caller after headers arrive.
        response.on("error", () => {});
        if (streamingShutdown && response.statusCode === 200 && eventStreamType.test(response.headers["content-type"] ?? "")) {
          clearTimeout(timeoutTimer);
          response.setTimeout(45_000, () => response.destroy());
        } else if (binary && response.statusCode === 200) {
          // The deadline covers headers; a large file only has to keep arriving.
          clearTimeout(timeoutTimer);
          response.setTimeout(30_000, () => response.destroy());
        }
        accept(response);
      });
      upstream.once("error", reject);
      upstream.end(payload);
    });
  } catch {
    clearTimeout(timeoutTimer);
    reply.raw.off("close", onClose);
    throw timeout.signal.aborted
      ? new RequestError(504, "连接 ECS 超时", "ECS_TIMEOUT")
      : new RequestError(502, "无法连接 ECS", "ECS_UNREACHABLE");
  }
}

function gatewayStatus(response: IncomingMessage, reply: FastifyReply) {
  const status = response.statusCode ?? 502;
  const retryAfter = response.headers["retry-after"];
  if (retryAfter) reply.header("Retry-After", retryAfter);
  if (status === 401 && /^(?:Basic|Bearer)(?:\s|$)/i.test(response.headers["www-authenticate"] ?? "")) {
    response.destroy();
    throw new RequestError(401, "ECS 鉴权失败，请检查本机连接凭据", "ECS_AUTH_REQUIRED");
  }
  if (status >= 300 && status < 400) {
    response.destroy();
    throw invalidResponse();
  }
  return status;
}

function isJson(response: IncomingMessage) {
  return /^application\/json(?:\s*;|$)/i.test(response.headers["content-type"] ?? "");
}

async function directory(connection: Connection, reply: FastifyReply) {
  const response = await requestGateway(new URL("/api/instances", connection.origin), {
    Authorization: await authorization(connection), Accept: "application/json",
  }, reply);
  const status = gatewayStatus(response, reply);
  if (status !== 200) {
    response.destroy();
    throw new RequestError(status, "无法读取 ECS 实例列表", "ECS_DIRECTORY_UNAVAILABLE");
  }
  try {
    if (!isJson(response)) throw invalidResponse();
    let bytes = 0;
    const parts: Buffer[] = [];
    for await (const part of response) {
      bytes += part.length;
      if (bytes > 512 * 1024) throw invalidResponse();
      parts.push(part);
    }
    const { instances } = JSON.parse(Buffer.concat(parts).toString("utf8"));
    if (!Array.isArray(instances)) throw invalidResponse();
    const ids = new Set<string>();
    return instances.map(entry => {
      const { id, name } = entry ?? {};
      if (typeof id !== "string" || !instanceIdPattern.test(id) || ids.has(id) || typeof name !== "string" || !name.trim()) {
        throw invalidResponse();
      }
      ids.add(id);
      return { id, name, targetBinding: binding(connection, id) };
    });
  } catch {
    response.destroy();
    throw invalidResponse();
  }
}

type WorkspaceRequest = FastifyRequest<{ Params: Record<string, string> }>;

async function forward(connection: Connection, route: string, request: WorkspaceRequest, reply: FastifyReply,
  streamingShutdown?: AbortSignal) {
  if (route === approvalSubscriptionPath &&
      (request.body as { approvalNotifications?: unknown } | null)?.approvalNotifications === true) {
    throw new RequestError(403, "请通过经过授权的远程入口开启审批通知");
  }
  const { instanceId } = request.params;
  const path = `/w/${instanceId}${route.replace(/:(\w+)/g, (_match, key) => encodeURIComponent(request.params[key]))}`;
  const url = new URL(path, connection.origin);
  if (url.pathname !== path) throw new RequestError(400, "无效的远端工作机请求路径");
  const queryOffset = request.url.indexOf("?");
  if (queryOffset >= 0) url.search = request.url.slice(queryOffset);
  const headers: OutgoingHttpHeaders = { Authorization: await authorization(connection),
    Accept: streamingShutdown ? "text/event-stream" : "application/json" };
  const expectedWorkstation = request.headers[expectedWorkstationHeader];
  if (expectedWorkstation !== undefined) headers[expectedWorkstationHeader] = expectedWorkstation;
  let payload: Buffer | undefined;
  if (request.method === "POST") {
    headers.Origin = connection.origin;
    headers["X-Windrose-Instance"] = instanceId;
    const commandKey = request.headers["idempotency-key"];
    if (commandKey !== undefined) headers["Idempotency-Key"] = commandKey;
    headers["Content-Type"] = request.headers["content-type"];
    payload = Buffer.isBuffer(request.body) ? request.body : Buffer.from(JSON.stringify(request.body));
    headers["Content-Length"] = payload.length;
  }
  const binary = route === artifactContentPath;
  const response = await requestGateway(url, headers, reply, payload, streamingShutdown, binary);
  const status = gatewayStatus(response, reply);
  if (binary && status === 200) {
    const type = response.headers["content-type"] ?? "";
    const length = Number(response.headers["content-length"]);
    if (!artifactContentTypes.has(type) || (response.headers["content-encoding"] ?? "identity") !== "identity" ||
        !Number.isSafeInteger(length) || length < 0 || length > artifactContentLimit) {
      response.destroy();
      throw invalidResponse();
    }
    return reply.header("X-Windrose-Response-Source", "workstation").header("Content-Length", length)
      .header("X-Content-Type-Options", "nosniff").header("Content-Security-Policy", artifactContentPolicy)
      .type(type).send(response);
  }
  if (streamingShutdown && status === 200 && eventStreamType.test(response.headers["content-type"] ?? "")) {
    if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
      response.destroy();
      throw invalidResponse();
    }
    return reply.header("X-Windrose-Response-Source", "workstation")
      .header("Cache-Control", "no-store, no-transform").header("X-Accel-Buffering", "no")
      .type("text/event-stream; charset=utf-8").send(response);
  }
  if (status === 204) {
    response.destroy();
    return reply.code(status).send();
  }
  if (!isJson(response)) {
    response.destroy();
    if (status < 400) throw invalidResponse();
    throw new RequestError(status, "远端工作机请求失败", "ECS_UPSTREAM_NON_JSON");
  }
  return reply.code(status).header("X-Windrose-Response-Source", "workstation")
    .type("application/json; charset=utf-8").send(response);
}

function htmlAttribute(value: string) {
  return value.replace(/[&"<>]/g, char => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[char]!);
}

export function registerRemoteWorkstations(app: FastifyInstance, config: RemoteWorkstationConfig,
  webRoot: string | undefined, reserveImageUpload: (reply: FastifyReply) => void,
  renderIndex: (url: string) => Promise<string>, managed?: () => ManagedDeviceConnection | undefined) {
  const selected = () => managed?.() ?? config;
  app.get(directoryPath, { exposeHeadRoute: false }, async (_request, reply) => {
    const current = selected();
    if (current === undefined) return { configured: false, instances: [] };
    const connection = requireConnection(current);
    return { configured: true, shareOrigin: connection.origin, instances: await directory(connection, reply) };
  });

  if (webRoot) {
    app.get<{ Params: { instanceId: string } }>(`${prefix}/`, async (request, reply) => {
      const connection = requireConnection(selected());
      const { instanceId } = request.params;
      requireInstanceId(instanceId);
      const index = await renderIndex(request.url);
      if (!/<\/head>/i.test(index)) throw new RequestError(500, "工作台静态页面缺少 head");
      const meta = `<meta name="windrose-target-binding" content="${binding(connection, instanceId)}">\n` +
        `<meta name="windrose-share-origin" content="${htmlAttribute(connection.origin)}">\n`;
      return reply.type("text/html; charset=utf-8").send(index.replace(/<\/head>/i, close => meta + close));
    });
    app.get<{ Params: { instanceId: string; asset: string } }>(`${prefix}/assets/:asset`, (request, reply) => {
      requireConnection(selected());
      requireInstanceId(request.params.instanceId);
      const { asset } = request.params;
      if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(asset)) throw new RequestError(404, "未找到工作台静态文件");
      return reply.sendFile(`assets/${asset}`);
    });
  }

  const connections = new WeakMap<WorkspaceRequest, Connection>();
  const requireBinding = async (request: WorkspaceRequest) => {
    const { instanceId } = request.params;
    requireInstanceId(instanceId);
    const connection = requireConnection(selected());
    if (request.headers[bindingHeader] !== binding(connection, instanceId)) {
      throw new RequestError(409, "远端工作机的绑定已变化，请重新打开目标工作台", "TARGET_BINDING_CHANGED");
    }
    connections.set(request, connection);
  };
  const authorized = (request: WorkspaceRequest) => {
    const connection = requireConnection(selected());
    const previous = connections.get(request);
    if (!previous || connection.origin !== previous.origin ||
        ("token" in connection ? !("token" in previous) || connection.token !== previous.token
          : !("credentialsFile" in previous) || connection.credentialsFile !== previous.credentialsFile)) {
      throw new RequestError(409, "远端工作机的绑定已变化，请重新打开目标工作台", "TARGET_BINDING_CHANGED");
    }
    return connection;
  };

  const streamingShutdown = new AbortController();
  app.addHook("preClose", async () => { streamingShutdown.abort(); });
  app.get<{ Params: Record<string, string> }>(`${prefix}${taskEventsPath}`, {
    onRequest: requireBinding, exposeHeadRoute: false,
  }, (request, reply) => forward(authorized(request), taskEventsPath, request, reply, streamingShutdown.signal));

  for (const method of ["GET", "POST"] as const) {
    for (const route of workspaceRoutes[method]) {
      app.route<{ Params: Record<string, string> }>({ method, url: `${prefix}${route}`, onRequest: requireBinding,
        ...(method === "GET" ? { exposeHeadRoute: false } : {}),
        handler: (request, reply) => forward(authorized(request), route, request, reply) });
    }
  }
  app.register(async uploads => {
    uploads.addContentTypeParser(["image/png", "image/jpeg"], { parseAs: "buffer", bodyLimit: inputImageByteLimit },
      (_request, data, done) => done(null, data));
    for (const route of imageUploadPaths) {
      uploads.post<{ Params: Record<string, string> }>(prefix + route, {
        onRequest: [requireBinding, async (_request, reply) => { reserveImageUpload(reply); }],
        bodyLimit: inputImageByteLimit, handlerTimeout: 30_000,
      }, (request, reply) => forward(authorized(request), route, request, reply));
    }
  });
}
