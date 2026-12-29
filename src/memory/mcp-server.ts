import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { generatedNotice } from "./dialects.ts";
import { readMemoryFile } from "./fs-store.ts";
import { memoryPathForName } from "./markdown-store.ts";
import { memoryMcpName } from "./mcp-mount.ts";
import { isProjectKey } from "./project-key.ts";
import { readMemoryDocuments, searchMemory } from "./search.ts";

const readLimit = 32 * 1024;
const protocolVersions = ["2025-06-18", "2025-03-26", "2024-11-05"];
const annotations = { readOnlyHint: true, openWorldHint: false };
const tools = [
  { name: "memory_read", annotations,
    description: "读取一篇项目记忆：USER.md、observed-preferences.md、INDEX.md、active-threads.md、gotchas.md 或 topics/<slug>.md。",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "索引中列出的文件名，如 topics/session-fork.md" } },
      required: ["path"], additionalProperties: false } },
  { name: "memory_search", annotations,
    description: "按关键词检索当前项目记忆和协作偏好，返回文件名、标题与命中片段。",
    inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 10 } },
      required: ["query"], additionalProperties: false } },
];

function clipBytes(text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= readLimit) return text;
  // A cut inside a character decodes to a replacement character.
  return `${bytes.subarray(0, readLimit).toString("utf8").replace(/\uFFFD+$/u, "")}\n（文件过长，后续内容已截断）`;
}

function callTool(root: string, projectKey: string, name: unknown, input: Record<string, unknown>) {
  if (name === "memory_read") {
    const path = typeof input.path === "string" ? memoryPathForName(input.path, projectKey) : undefined;
    if (!path) throw new Error("只能读取索引中列出的记忆文件");
    const file = readMemoryFile(root, path);
    if (!file) throw new Error("找不到此记忆文件");
    return input.path === "USER.md" ? clipBytes(file.content) : `${generatedNotice}\n\n${clipBytes(file.content)}`;
  }
  if (name === "memory_search") {
    if (typeof input.query !== "string" || !input.query.trim()) throw new Error("需要检索词");
    const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit as number, 1), 10) : 5;
    const hits = searchMemory(readMemoryDocuments(root, projectKey), input.query.slice(0, 512), limit);
    return hits.length ? `${generatedNotice}\n\n${hits.map(hit => `- ${hit.path}（${hit.title}）：${hit.snippet}`).join("\n")}` : "没有匹配的记忆。";
  }
  throw new Error("未知工具");
}

type Request = { id?: string | number; method?: string; params?: Record<string, unknown> };

export function handleMcpRequest(root: string, projectKey: string, { id, method, params = {} }: Request) {
  // Notifications have no reply.
  if (id === undefined || !method) return;
  const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    const requested = String(params.protocolVersion);
    return reply({ protocolVersion: protocolVersions.includes(requested) ? requested : protocolVersions[0],
      capabilities: { tools: {} }, serverInfo: { name: memoryMcpName, version: "1.0.0" } });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools });
  if (method === "tools/call") {
    try {
      const input = params.arguments && typeof params.arguments === "object" ? params.arguments as Record<string, unknown> : {};
      return reply({ content: [{ type: "text", text: callTool(root, projectKey, params.name, input) }] });
    } catch (error) {
      return reply({ content: [{ type: "text", text: error instanceof Error ? error.message : "读取失败" }], isError: true });
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

if (import.meta.main) {
  const { values: { root, project } } = parseArgs({ options: { root: { type: "string" }, project: { type: "string" } } });
  if (!root || !project || !isProjectKey(project)) throw new Error("需要 --root 与 --project");
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    let request: Request;
    try { request = JSON.parse(line); } catch { return; }
    const response = request && typeof request === "object" ? handleMcpRequest(root, project, request) : undefined;
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  });
  // The session owns this process, so it must not outlive its input.
  lines.on("close", () => process.exit(0));
}
