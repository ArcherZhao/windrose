import { isAbsolute } from "node:path";

export type ApprovalDecision = "allow" | "cancel";
export type ToolApproval = { command: string; cwd: string };

export function isSupportedCodex(name: unknown, version: unknown) {
  return name === "@agentclientprotocol/codex-acp" && version === "2.16.1";
}

function record(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(field => fields.includes(field));
}

function printable(value: unknown, limit: number, multiline = false): value is string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || Buffer.byteLength(value) > limit) return false;
  const displayed = multiline ? value.replace(/[\n\t]/g, "") : value;
  return !/[\p{Cc}\p{Cf}]/u.test(displayed);
}

export function readCommandApproval(value: unknown, sessionId: string): ToolApproval | undefined {
  if (!record(value, ["sessionId", "toolCall", "options"]) || value.sessionId !== sessionId) return;
  const { toolCall, options } = value;
  if (!record(toolCall, ["toolCallId", "name", "kind", "status", "title", "rawInput", "locations", "content"]) ||
    toolCall.kind !== "execute" || toolCall.status !== "pending" || !printable(toolCall.toolCallId, 256) ||
    (toolCall.content !== undefined && (!Array.isArray(toolCall.content) || toolCall.content.length !== 0)) ||
    (toolCall.locations !== undefined && (!Array.isArray(toolCall.locations) || toolCall.locations.length > 32 ||
      toolCall.locations.some(location => !record(location, ["path"]) || !printable(location.path, 4096))))) return;
  const raw = toolCall.rawInput;
  if (!record(raw, ["command", "cwd"]) || !printable(raw.command, 8192, true) ||
    !printable(raw.cwd, 4096) || !isAbsolute(raw.cwd)) return;
  if (!Array.isArray(options) || options.length > 8 || !options.every(option =>
    record(option, ["optionId", "kind", "name"]) && printable(option.optionId, 128) && printable(option.kind, 32))) return;
  if (options.filter(option => option.optionId === "allow_once" || option.kind === "allow_once").length !== 1 ||
    !options.some(option => option.optionId === "allow_once" && option.kind === "allow_once")) return;
  return { command: raw.command, cwd: raw.cwd };
}
