import { fileURLToPath } from "node:url";

export const memoryMcpName = "windrose-memory";
const memoryMcpTools = ["memory_read", "memory_search"];
export type MemoryMcp = { root: string; projectKey: string };

const script = fileURLToPath(new URL("./mcp-server.ts", import.meta.url));

export function memoryMcpServer({ root, projectKey }: MemoryMcp) {
  return { name: memoryMcpName, command: process.execPath, args: [script, "--root", root, "--project", projectKey], env: [] };
}

const antigravityName = "call_mcp_tool";
const claudeNames = new Set(memoryMcpTools.map(tool => `mcp__${memoryMcpName}__${tool}`));

/**
 * Whether a permission request is for the mounted memory server. Claude names every tool, so its name decides: the
 * input of another tool may hold any server name. Codex leaves the name out and reports only the server when several
 * calls are pending, which is enough because both of its tools are read-only. Antigravity sends every MCP call as
 * `call_mcp_tool`.
 */
export function isMemoryMcpCall(toolCall: unknown) {
  if (!toolCall || typeof toolCall !== "object") return false;
  const { name, rawInput } = toolCall as { name?: unknown; rawInput?: unknown };
  if (typeof name === "string" && name !== antigravityName) return claudeNames.has(name);
  if (!rawInput || typeof rawInput !== "object" || "command" in rawInput) return false;
  const { server, serverName, ServerName, ToolName } = rawInput as Record<string, unknown>;
  if (name === antigravityName) return ServerName === memoryMcpName && memoryMcpTools.includes(String(ToolName));
  return (server ?? serverName) === memoryMcpName;
}

/** Only ever a one-time approval. Without that option the request takes the normal path. */
export function memoryMcpApproval(params: unknown) {
  const { toolCall, options } = (params ?? {}) as { toolCall?: unknown; options?: unknown };
  if (!Array.isArray(options) || !isMemoryMcpCall(toolCall)) return;
  const option = options.find(item => item?.kind === "allow_once" && typeof item.optionId === "string");
  return option && { outcome: { outcome: "selected" as const, optionId: option.optionId as string } };
}
