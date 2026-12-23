import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { collectSessionForkPoints, openSessionReader, type SessionReader, type SessionUpdateEvent } from "../../tools/adapter.ts";
import type { ToolWorkspace } from "../../tools/tool-workspace.ts";
import { ToolFailure } from "../../tools/tool-failure.ts";
import { sessionDirectory, sessionScopes } from "../dispatch-session.ts";
import type { ProjectCatalog } from "../project-management.ts";
import type { Store } from "../store.ts";
import type { Tool } from "../service-config.ts";
import { RequestError } from "../request-error.ts";
import { body, text } from "../request-input.ts";

type ReadEvent = { id: string; role: "user" | "assistant" | "tool"; text: string };
type Page = {
  readerId: string; revision: number; mode: "replace" | "append"; events: ReadEvent[];
  hasCursor: boolean; truncated: boolean; syncedAt: string;
};
type ForkLookup = { taskId: string; assignmentId: string };
type Reader = {
  id: string; access: object; projectId: string; toolId: string; sessionId: string; scope: string;
  lookup?: ForkLookup;
  workspace: ToolWorkspace;
  lifetime: AbortController; handle: Promise<SessionReader>; timeout?: NodeJS.Timeout;
  revision: number; cursor?: string; snapshot: ReadEvent[]; last?: Page; pending?: Promise<Page>;
};
const maxBytes = 2 * 1024 * 1024;
const maxEntries = 500;

function blockText(content: unknown): string {
  if (Array.isArray(content)) return content.map(blockText).join("");
  if (!content || typeof content !== "object") return "";
  const block = content as Record<string, unknown>;
  return block.type === "text" && typeof block.text === "string" ? block.text : "";
}

// Keep message revisions and tool titles only. Hidden reasoning, raw tool input/output and
// approval payloads must not enter the read view. Anonymous v1 chunks retain wire order.
export function renderReadBatch(source: SessionUpdateEvent[], sessionId: string, revision: number, previous: ReadEvent[]) {
  const messages = new Map(previous.map(item => [item.id, item]));
  const changed = new Set<string>();
  for (const [index, event] of source.entries()) {
    if (event.sessionId !== sessionId) continue;
    const u = event.update;
    const tag = u.sessionUpdate;
    const role = tag === "user_message" || tag === "user_message_chunk" ? "user" :
      tag === "agent_message" || tag === "agent_message_chunk" ? "assistant" :
      tag === "tool_call" || tag === "tool_call_update" ? "tool" : undefined;
    if (!role) continue;
    const key = role === "tool" ? u.toolCallId : u.messageId;
    const id = typeof key === "string" && key.length && key.length <= 1024
      ? role + ":" + key : `anonymous:${revision}:${index}`;
    const old = messages.get(id);
    let value: string;
    if (role === "tool") {
      const title = typeof u.title === "string" ? u.title.slice(0, 512) : old?.text.split(" · ")[0] ?? "工具调用";
      value = typeof u.status === "string" ? title + " · " + u.status.slice(0, 64) : title;
    } else {
      if (u.content === undefined) continue;
      const part = blockText(u.content);
      const chunk = tag === "user_message_chunk" || tag === "agent_message_chunk";
      if (!part && (chunk || !old)) continue;
      value = (chunk ? old?.text ?? "" : "") + part;
    }
    messages.set(id, { id, role, text: value });
    changed.add(id);
  }
  const items = Array.from(messages.values()).slice(-maxEntries);
  let truncated = items.length !== messages.size;
  let remaining = maxBytes;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const size = Buffer.byteLength(item.text);
    if (size > remaining) {
      truncated = true;
      if (i === items.length - 1) {
        items[i] = { ...item, text: "… " + item.text.slice(-Math.floor((remaining - 8) / 3)).toWellFormed() };
        items.splice(0, i);
      } else items.splice(0, i + 1);
      break;
    }
    remaining -= size;
  }
  return { items, truncated, delta: items.filter(item => changed.has(item.id)) };
}

type Options = {
  projects: ProjectCatalog; store: Store; requireTool(id: string): Tool;
  requireTrustedRead(request: FastifyRequest): void;
  access(request: FastifyRequest): object | undefined;
  openReader?: typeof openSessionReader; timeoutMs: number;
};

export function registerSessionReaders(app: FastifyInstance, options: Options) {
  const { projects, store, requireTool, access, requireTrustedRead, openReader = openSessionReader } = options;
  const readers = new Map<string, Reader>();
  const closing = new Set<Promise<void>>();
  function close(entry: Reader) {
    if (!readers.delete(entry.id)) return;
    clearTimeout(entry.timeout);
    entry.lifetime.abort();
    const done = entry.handle.then(handle => handle.close(), () => {}).catch(() => {
      app.log.warn("只读会话清理未确认");
    }).finally(() => closing.delete(done));
    closing.add(done);
    return done;
  }

  function target(projectId: string, toolId: string, sessionId: string, lookup?: ForkLookup) {
    const project = projects.requireActive(projectId);
    if (project.kind === "assistant" && !lookup) throw new RequestError(400, "个人助理不支持跟看外部会话");
    const tool = requireTool(toolId);
    const directory = sessionDirectory(project);
    const scopes = sessionScopes(project, tool, directory);
    if (lookup) store.verifyForkHistorySource(projectId, lookup.taskId, lookup.assignmentId, toolId, sessionId, scopes);
    return { tool, directory, scopes };
  }

  function verify(entry: Reader, request: FastifyRequest) {
    try {
      if (!entry.lifetime.signal.aborted && entry.access === access(request)) {
        const { scopes } = target(entry.projectId, entry.toolId, entry.sessionId, entry.lookup);
        entry.workspace.check();
        if (scopes.scope === entry.scope) return scopes;
      }
    } catch (error) {
      if (!(error instanceof RequestError || error instanceof ToolFailure)) throw error;
    }
    void close(entry);
    throw new RequestError(403, "只读会话的访问范围已变化");
  }

  async function read(entry: Reader, request: FastifyRequest): Promise<Page> {
    const handle = await entry.handle;
    verify(entry, request);
    let replace = !entry.cursor;
    let batch;
    try { batch = await handle.read(entry.cursor); }
    catch (error) {
      if (!entry.cursor || (error as { data?: { reason?: string } })?.data?.reason !== "invalid_cursor") throw error;
      replace = true;
      batch = await handle.read();
    }
    const scopes = verify(entry, request);
    const revision = entry.revision + 1;
    const lookup = entry.lookup;
    const next = renderReadBatch(lookup ? [] : batch.events, entry.sessionId, revision, replace ? [] : entry.snapshot);
    const forkPoints = lookup && store.reconcileForkHistory(lookup.taskId, entry.toolId, entry.sessionId, scopes,
      collectSessionForkPoints(batch.events, entry.sessionId), false, lookup.assignmentId);
    replace ||= next.truncated;
    const page: Page = {
      readerId: entry.id, revision, syncedAt: new Date().toISOString(), mode: replace ? "replace" : "append",
      events: lookup ? [] : replace ? next.items : next.delta, hasCursor: Boolean(batch.cursorId),
      truncated: next.truncated || (!replace && Boolean(entry.last?.truncated)), ...(forkPoints ? { forkPoints } : {}),
    };
    entry.cursor = batch.cursorId;
    entry.revision = revision;
    entry.snapshot = next.items;
    entry.last = page;
    return page;
  }

  function authorize(request: FastifyRequest) {
    requireTrustedRead(request);
    const owner = access(request);
    if (!owner) throw new RequestError(403, "当前入口未启用只读跟看");
    return owner;
  }

  app.post("/api/sessions/read/close", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const owner = authorize(request);
    const entry = readers.get(text(body(request).readerId, "readerId", 64));
    if (entry?.access === owner) await close(entry);
    return reply.code(204).send();
  });

  app.post("/api/sessions/read", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    const owner = authorize(request);
    const input = body(request);
    let entry: Reader;
    if (input.readerId === undefined) {
      const projectId = text(input.projectId, "projectId", 128);
      const toolId = text(input.toolId, "toolId", 128);
      const sessionId = text(input.sessionId, "sessionId", 1024);
      let lookup: ForkLookup | undefined;
      if (input.taskId !== undefined || input.assignmentId !== undefined) {
        lookup = { taskId: text(input.taskId, "taskId", 128), assignmentId: text(input.assignmentId, "assignmentId", 128) };
      }
      if (readers.size + closing.size >= 4) throw new RequestError(429, "当前跟看会话太多，请稍后重试");
      const { tool, directory, scopes } = target(projectId, toolId, sessionId, lookup);
      const lifetime = new AbortController();
      const workspace = projects.toolWorkspace(projectId);
      entry = { workspace, id: randomUUID(), projectId, toolId, sessionId, scope: scopes.scope, lookup, access: owner, lifetime,
        revision: 0, snapshot: [], handle: openReader(tool, {
          toolId, ...directory, workspace, sessionId, timeoutMs: options.timeoutMs, signal: lifetime.signal,
        }) };
      readers.set(entry.id, entry);
    } else {
      const found = readers.get(text(input.readerId, "readerId", 64));
      if (!found || found.access !== owner || found.lookup) throw new RequestError(410, "只读连接已过期");
      entry = found;
      const revision = input.revision;
      if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || revision > entry.revision) {
        throw new RequestError(409, "无效的读取修订号");
      }
      verify(entry, request);
      if (entry.last && revision < entry.revision) {
        return revision === entry.revision - 1 ? entry.last : { ...entry.last, mode: "replace", events: entry.snapshot };
      }
    }
    if (entry.pending) return entry.pending;
    clearTimeout(entry.timeout);
    // Share the classified result (including errors) between concurrent requests.
    const pending = read(entry, request).catch(async error => {
      await close(entry);
      if (error instanceof RequestError) throw error;
      const reason = error?.data?.reason;
      if (reason === "session_already_open") throw new RequestError(410, "工具正忙，稍后重新打开只读会话");
      if (error instanceof ToolFailure && /不支持|未授权|需要身份认证|不在当前项目|需要人工处理|超出读取上限|无效/.test(error.message)) {
        throw new RequestError(422, error.message);
      }
      if (error?.code === -32601) throw new RequestError(422, "工具未提供只读跟看");
      // Losing the reader is recoverable. Keep the last successful view on the client
      // while it backs off, revalidates the session and opens a new connection.
      throw new RequestError(410, "只读连接中断，稍后重新同步", "SESSION_READ_RESTART");
    });
    entry.pending = pending;
    try {
      return await pending;
    } finally {
      entry.pending = undefined;
      if (entry.lookup) await close(entry);
      else if (readers.has(entry.id)) entry.timeout = setTimeout(() => void close(entry), 30_000).unref();
    }
  });

  async function closeFor(owner?: object) {
    for (const reader of readers.values()) if (!owner || reader.access === owner) void close(reader);
    await Promise.allSettled([...closing]);
  }
  return { closeFor, closeAll: () => closeFor(), allowed: (request: FastifyRequest) => Boolean(access(request)) };
}
