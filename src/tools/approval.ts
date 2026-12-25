import { isAbsolute } from "node:path";

export type ApprovalOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";
export type ApprovalOptionScope =
  | "once"
  | "session"
  | "persistent"
  | "plan_default"
  | "plan_accept_edits"
  | "plan_auto"
  | "reject";

export type ApprovalOption = {
  optionId: string;
  name: string;
  kind: ApprovalOptionKind;
  scope: ApprovalOptionScope;
  elevated?: boolean;
};

export type ToolApproval = {
  kind?: "command" | "plan" | "tool";
  title?: string;
  detail?: string;
  command?: string;
  cwd?: string;
  plan?: string;
  locations?: string[];
  toolKind?: string;
  options?: ApprovalOption[];
};

export type ApprovalDecision =
  | "allow"
  | "cancel"
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

// Only the local approval timer produces this additional result.
export type ApprovalResolution = ApprovalDecision | "expired";

export type ApprovalPolicy = {
  allowPersistentOptions?: boolean;
};

export function isSupportedCodex(name: unknown, version: unknown) {
  return name === "@agentclientprotocol/codex-acp" && version === "2.18.0";
}

function isClaudeAgent(name: unknown, toolId?: string) {
  return name === "@agentclientprotocol/claude-agent-acp" || name === "claude-agent-acp" ||
    (!name && toolId === "claude");
}

function isAntigravityAgent(name: unknown, toolId?: string) {
  return name === "Antigravity ACP Server" || (!name && toolId === "antigravity");
}

function isHermesAgent(name: unknown, toolId?: string) {
  return name === "hermes-agent" || (!name && toolId === "hermes");
}

export function isSupportedApprovalAgent(name: unknown, version: unknown, toolId?: string) {
  return isSupportedCodex(name, version) || isClaudeAgent(name, toolId) || isAntigravityAgent(name, toolId) ||
    isHermesAgent(name, toolId);
}

function record(value: unknown, fields?: string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return !fields || Object.keys(value).every(field => fields.includes(field));
}

function printable(value: unknown, limit: number, multiline = false): value is string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || Buffer.byteLength(value) > limit) return false;
  // Allow Unicode Zero-Width Joiner (U+200D) for composite emoji sequences while still rejecting all
  // control characters and remaining format controls (including BiDi spoofing overrides/isolates).
  const displayed = (multiline ? value.replace(/[\r\n\t]/g, "") : value).replace(/\u200d/g, "");
  return !/[\p{Cc}\p{Cf}]/u.test(displayed);
}

function extractDiffPaths(value: unknown): { paths: string[]; invalid?: boolean } {
  if (value === undefined) return { paths: [] };
  if (!Array.isArray(value)) return { paths: [], invalid: true };
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!record(item) || item.type !== "diff") continue;
    if (typeof item.path !== "string" || !item.path.trim() || !printable(item.path, 4096)) {
      return { paths: [], invalid: true };
    }
    const normalized = item.path.trim();
    if (!seen.has(normalized) && paths.length < 32) {
      seen.add(normalized);
      paths.push(normalized);
    }
  }
  return { paths };
}

function extractContentText(value: unknown): { text?: string; invalid?: boolean } {
  if (value === undefined) return {};
  if (!Array.isArray(value)) return { invalid: true };
  const parts: string[] = [];
  for (const item of value) {
    if (!record(item)) continue;
    let raw: unknown;
    if (item.type === "content" && record(item.content) && item.content.type === "text") raw = item.content.text;
    else if (item.type === "text") raw = item.text;
    if (typeof raw === "string" && raw.trim()) {
      if (!printable(raw, 8192, true)) return { invalid: true };
      parts.push(raw.trim());
    }
  }
  const combined = parts.join("\n").trim();
  if (!combined) return {};
  if (Buffer.byteLength(combined) > 8192) return { invalid: true };
  return { text: combined };
}

function isOversizedHermesCommandEcho(command: string | undefined, description: unknown, content: unknown) {
  if (!command || typeof description !== "string" ||
    (description !== "" && !printable(description, 8192, true)) || !Array.isArray(content) || content.length !== 1) return false;
  const [item] = content;
  if (!record(item) || item.type !== "content" || !record(item.content) || item.content.type !== "text") return false;
  // Hermes echoes the separately displayed command and description as one text block.
  const expected = description ? `${description}\n$ ${command}` : `$ ${command}`;
  return Buffer.byteLength(expected) > 8192 && item.content.text === expected;
}

function buildApprovalDetail(rawInput: Record<string, unknown> | undefined, content: unknown): {
  detail?: string;
  hasBody: boolean;
  invalid?: boolean;
} {
  const parts: string[] = [];
  let hasBody = false;
  if (rawInput && typeof rawInput.serverName === "string" && rawInput.serverName.trim()) {
    if (!printable(rawInput.serverName, 256)) return { hasBody: false, invalid: true };
    parts.push(`MCP 服务：${rawInput.serverName.trim()}`);
  }
  let description: string | undefined;
  if (rawInput && typeof rawInput.description === "string" && rawInput.description.trim()) {
    if (!printable(rawInput.description, 8192, true)) return { hasBody: false, invalid: true };
    description = rawInput.description.trim();
  } else if (rawInput && typeof rawInput.message === "string" && rawInput.message.trim()) {
    if (!printable(rawInput.message, 8192, true)) return { hasBody: false, invalid: true };
    description = rawInput.message.trim();
  }
  const contentResult = extractContentText(content);
  if (contentResult.invalid) return { hasBody: false, invalid: true };
  const body = description ?? contentResult.text;
  if (body) {
    parts.push(body);
    hasBody = true;
  }
  if (rawInput && typeof rawInput.url === "string" && rawInput.url.trim()) {
    if (!printable(rawInput.url, 2048)) return { hasBody: false, invalid: true };
    parts.push(`URL：${rawInput.url.trim()}`);
    hasBody = true;
  }
  const combined = parts.join("\n").trim();
  if (!combined) return { hasBody: false };
  if (Buffer.byteLength(combined) > 10_240) return { hasBody: false, invalid: true };
  return { detail: combined, hasBody };
}

function validOptionKind(value: unknown): value is ApprovalOptionKind {
  return value === "allow_once" || value === "allow_always" || value === "reject_once" || value === "reject_always";
}

type RawOption = { optionId: string; name: string; kind: ApprovalOptionKind };

function parseRawOptions(options: unknown): RawOption[] | undefined {
  if (!Array.isArray(options) || options.length === 0 || options.length > 12) return;
  const parsed: RawOption[] = [];
  const seen = new Set<string>();
  for (const option of options) {
    if (!record(option) || !printable(option.optionId, 128) || !printable(option.name, 256) || !validOptionKind(option.kind)) {
      return;
    }
    if (seen.has(option.optionId)) return;
    seen.add(option.optionId);
    parsed.push({ optionId: option.optionId, name: option.name, kind: option.kind });
  }
  return parsed;
}

function parseLocations(value: unknown, strictFields = false): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) return null;
  const locations: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const allowedFields = strictFields ? ["path"] : ["path", "line"];
    if (!record(item, allowedFields) || !printable(item.path, 4096)) return null;
    if (item.line !== undefined && (typeof item.line !== "number" || !Number.isInteger(item.line) || item.line < 0)) return null;
    const formatted = item.line !== undefined ? `${item.path}:${item.line}` : item.path;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      locations.push(formatted);
    }
  }
  return locations.length ? locations : undefined;
}

// Explicitly blocked escalation / bypass / persistent-policy mutation option IDs across all agents.
const forbiddenOptionIds = new Set([
  "exit-plan-bypass",
  "bypassPermissions",
  "agent-full-access",
  "accept_execpolicy_amendment",
  "apply_network_policy_amendment",
  "allow_permissions_turn",
  "allow_permissions_turn_strict_auto_review",
  "allow_permissions_session",
]);

function isForbiddenOption(option: RawOption) {
  if (forbiddenOptionIds.has(option.optionId)) return true;
  const normalized = `${option.optionId} ${option.name}`.toLowerCase();
  return normalized.includes("bypass") || normalized.includes("full-access") || normalized.includes("full_access");
}

function classifyCodexOption(option: RawOption, isExitPlan: boolean, policy?: ApprovalPolicy): ApprovalOption | undefined {
  if (isForbiddenOption(option)) return;
  if (isExitPlan) {
    if (option.optionId === "implement_plan" && option.kind === "allow_once") {
      return { ...option, scope: "plan_default" };
    }
    if (option.optionId === "revise_plan" && (option.kind === "reject_once" || option.kind === "reject_always")) {
      return { ...option, scope: "reject" };
    }
    return;
  }
  if ((option.optionId === "allow_once" || option.optionId === "accept") && option.kind === "allow_once") {
    return { ...option, scope: "once" };
  }
  if ((option.optionId === "allow_for_session" || option.optionId === "allow_session") && option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "session", elevated: true } : undefined;
  }
  if (option.optionId === "allow_always" && option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "persistent", elevated: true } : undefined;
  }
  if ((option.optionId === "decline" || option.optionId === "cancel" || option.optionId === "reject_once" ||
      option.optionId === "reject_permissions") && (option.kind === "reject_once" || option.kind === "reject_always")) {
    return { ...option, scope: "reject" };
  }
  return;
}

function classifyClaudeOption(option: RawOption, isExitPlan: boolean, policy?: ApprovalPolicy): ApprovalOption | undefined {
  if (isForbiddenOption(option)) return;
  if (isExitPlan) {
    if (option.optionId === "exit-plan-default" && option.kind === "allow_once") {
      return { ...option, scope: "plan_default" };
    }
    if (option.optionId === "exit-plan-accept-edits" && option.kind === "allow_always") {
      return { ...option, scope: "plan_accept_edits", elevated: true };
    }
    if (option.optionId === "exit-plan-auto" && option.kind === "allow_always") {
      return { ...option, scope: "plan_auto", elevated: true };
    }
    if (option.optionId === "reject" && (option.kind === "reject_once" || option.kind === "reject_always")) {
      return { ...option, scope: "reject" };
    }
    return;
  }
  if ((option.optionId === "allow-once" || option.optionId === "allow_once") && option.kind === "allow_once") {
    return { ...option, scope: "once" };
  }
  if ((option.optionId === "allow-with-updates" || option.optionId === "allow-skill-exact" ||
      option.optionId === "allow-skill-prefix") && option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "persistent", elevated: true } : undefined;
  }
  if ((option.optionId === "reject" || option.optionId === "reject_once") &&
      (option.kind === "reject_once" || option.kind === "reject_always")) {
    return { ...option, scope: "reject" };
  }
  return;
}

function classifyAntigravityOption(option: RawOption, isExitPlan: boolean, policy?: ApprovalPolicy): ApprovalOption | undefined {
  if (isForbiddenOption(option)) return;
  if (option.kind === "allow_once") {
    return { ...option, scope: isExitPlan ? "plan_default" : "once" };
  }
  if (option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "persistent", elevated: true } : undefined;
  }
  if (option.kind === "reject_once" || option.kind === "reject_always") {
    return { ...option, scope: "reject" };
  }
  return;
}

function classifyHermesOption(option: RawOption, policy?: ApprovalPolicy): ApprovalOption | undefined {
  if (isForbiddenOption(option)) return;
  if (option.optionId === "allow_once" && option.kind === "allow_once") {
    return { ...option, scope: "once" };
  }
  if (option.optionId === "allow_session" && option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "session", elevated: true } : undefined;
  }
  if (option.optionId === "allow_always" && option.kind === "allow_always") {
    return policy?.allowPersistentOptions ? { ...option, scope: "persistent", elevated: true } : undefined;
  }
  if ((option.optionId === "deny" || option.optionId === "deny_always") &&
      (option.kind === "reject_once" || option.kind === "reject_always")) {
    return { ...option, scope: "reject" };
  }
  return;
}

export function isCodexCommandInput(rawInput: unknown) {
  return record(rawInput) && ["command", "cwd", "additionalPermissions", "network", "networkApprovalContext"]
    .some(field => Object.hasOwn(rawInput, field));
}

export function readPermissionApproval(
  value: unknown,
  sessionId: string,
  agentName?: unknown,
  agentVersion?: unknown,
  toolId?: string,
  policy?: ApprovalPolicy,
  protocolVersion?: 1 | 2,
): ToolApproval | undefined {
  if (!isSupportedApprovalAgent(agentName, agentVersion, toolId)) return;
  if (!record(value) || value.sessionId !== sessionId) return;
  const { toolCall } = value;
  if (!record(toolCall) || toolCall.status !== "pending" || !printable(toolCall.toolCallId, 256)) return;
  const rawOptions = parseRawOptions(value.options);
  if (!rawOptions) return;

  const toolKind = printable(toolCall.kind, 64) ? toolCall.kind : undefined;
  const rawInput = record(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const toolName = printable(toolCall.name, 128) ? toolCall.name : undefined;
  const title = printable(toolCall.title, 256) ? toolCall.title : toolName ?? "权限审批";

  const description = protocolVersion === 2 && value.description != null && value.description !== "" ? value.description : undefined;
  if (description !== undefined && !printable(description, 8192, true)) return;

  const isCodex = isSupportedCodex(agentName, agentVersion);
  const isClaude = isClaudeAgent(agentName, toolId);
  const isHermes = isHermesAgent(agentName, toolId);
  // Distinguish exit-plan approval (Codex implement_plan / Claude ExitPlanMode) from EnterPlanMode
  // (which also uses kind: "switch_mode" but offers ordinary allow-once / reject options).
  const isExitPlan = toolName === "ExitPlanMode" ||
    rawOptions.some(option => option.optionId === "implement_plan" || option.optionId.startsWith("exit-plan-"));

  // Preserve strict Codex execute rawInput validation so network/extra-permission escalations are rejected.
  if (isCodex && (toolKind === "execute" || protocolVersion === 2 && isCodexCommandInput(rawInput))) {
    if (!record(value, ["sessionId", "toolCall", "options", ...(protocolVersion === 2 ? ["description"] : [])])) return;
    if (!record(toolCall, ["toolCallId", "name", "kind", "status", "title", "rawInput", "locations", "content"]) ||
      (toolCall.content !== undefined && (!Array.isArray(toolCall.content) || toolCall.content.length !== 0))) return;
    const locations = parseLocations(toolCall.locations, true);
    if (locations === null) return;
    if (!rawInput || !record(rawInput, ["command", "cwd"]) || !printable(rawInput.command, 8192, true) ||
      !printable(rawInput.cwd, 4096) || !isAbsolute(rawInput.cwd)) return;
    const allowedOptions = rawOptions.flatMap(option => {
      const classified = classifyCodexOption(option, false, policy);
      return classified ? [classified] : [];
    });
    if (!allowedOptions.some(option => option.scope === "once")) return;
    return {
      kind: "command",
      title,
      ...(description ? { detail: description } : {}),
      command: rawInput.command,
      cwd: rawInput.cwd,
      ...(locations ? { locations } : {}),
      toolKind,
      options: allowedOptions,
    };
  }

  const rawLocations = parseLocations(toolCall.locations, false);
  if (rawLocations === null) return;
  const diffPaths = extractDiffPaths(toolCall.content);
  if (diffPaths.invalid) return;
  const mergedLocations = [...new Set([...(rawLocations ?? []), ...diffPaths.paths])].slice(0, 32);
  const locations = mergedLocations.length ? mergedLocations : undefined;

  const allowedOptions = rawOptions.flatMap(option => {
    const classified = isCodex ? classifyCodexOption(option, isExitPlan, policy)
      : isClaude ? classifyClaudeOption(option, isExitPlan, policy)
      : isHermes ? classifyHermesOption(option, policy)
      : classifyAntigravityOption(option, isExitPlan, policy);
    return classified ? [classified] : [];
  });
  if (!allowedOptions.length) return;

  if (isExitPlan) {
    const hasRawPlan = typeof rawInput?.plan === "string" && rawInput.plan.trim().length > 0;
    const planText = rawInput && printable(rawInput.plan, 64 * 1024, true) ? rawInput.plan : undefined;
    if (hasRawPlan && !planText) return;
    return {
      kind: "plan",
      title,
      ...(planText ? { plan: planText } : {}),
      ...(description ? { detail: description } : {}),
      ...(locations ? { locations } : {}),
      ...(toolKind ? { toolKind } : {}),
      options: allowedOptions,
    };
  }

  const command = rawInput && printable(rawInput.command, 8192, true) ? rawInput.command : undefined;
  const cwd = rawInput && printable(rawInput.cwd, 4096) && isAbsolute(rawInput.cwd) ? rawInput.cwd : undefined;
  const oversizedEcho = isHermes && toolKind === "execute" &&
    isOversizedHermesCommandEcho(command, rawInput?.description, toolCall.content);
  const detailInfo = buildApprovalDetail(rawInput, oversizedEcho ? undefined : toolCall.content);
  if (detailInfo.invalid) return;
  const isOpaqueMcpPrompt = isCodex && (
    title === "Question from MCP server" ||
    title === "MCP server requests to open a URL" ||
    title === "MCP tool call approval" ||
    rawInput?.serverName !== undefined
  );
  if (isOpaqueMcpPrompt && !detailInfo.hasBody && !description) return;
  const detail = [...new Set([description, detailInfo.detail].filter(Boolean))].join("\n");
  if (Buffer.byteLength(detail) > 10_240) return;
  return {
    kind: command && cwd ? "command" : "tool",
    title,
    ...(detail ? { detail } : {}),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(locations ? { locations } : {}),
    ...(toolKind ? { toolKind } : {}),
    options: allowedOptions,
  };
}

export function resolveApprovalOutcome(
  approval: ToolApproval,
  decision: ApprovalResolution,
): { outcome: "selected"; optionId: string } | { outcome: "cancelled" } {
  if (decision === "expired" || decision === "cancel" || (typeof decision === "object" && decision.outcome === "cancelled")) {
    return { outcome: "cancelled" };
  }
  const options = approval.options ?? [];
  if (typeof decision === "object" && decision.outcome === "selected") {
    const matched = options.find(option => option.optionId === decision.optionId);
    return matched ? { outcome: "selected", optionId: matched.optionId } : { outcome: "cancelled" };
  }
  // Legacy binary "allow": only resolves to an unambiguous single allow_once option (never elevated/persistent).
  const onceOptions = options.filter(option =>
    option.kind === "allow_once" && (option.scope === "once" || option.scope === "plan_default"));
  if (onceOptions.length === 1) return { outcome: "selected", optionId: onceOptions[0].optionId };
  if (!options.length && approval.command && approval.cwd) return { outcome: "selected", optionId: "allow_once" };
  return { outcome: "cancelled" };
}
