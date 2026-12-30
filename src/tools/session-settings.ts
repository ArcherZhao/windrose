import type { NewSessionResponse, SessionConfigOption } from "@agentclientprotocol/sdk";

export interface DispatchSettings {
  composerSettings?: true;
  modelId?: string;
  reasoningEffort?: string;
  sessionOptions?: Record<string, string>;
  expectedSessionModelId?: string;
}

export const sessionOptionLabels = {
  "fast-mode": "速度档",
  mode: "权限模式",
  collaboration_mode: "协作模式",
} as const;
export type SessionOptionId = keyof typeof sessionOptionLabels;

// Allowlists exclude unrestricted/bypass modes (Codex agent-full-access, Claude bypassPermissions).
// Phase 2 unlocks `plan` mode synchronously with optionId-bound plan approval.
const allowedModesByAgent = new Map<string, readonly string[]>([
  ["@agentclientprotocol/codex-acp", ["read-only", "workspace-write", "agent"]],
  ["codex-acp", ["read-only", "workspace-write", "agent"]],
  ["@agentclientprotocol/claude-agent-acp", ["default", "acceptEdits", "auto", "plan"]],
  ["claude-agent-acp", ["default", "acceptEdits", "auto", "plan"]],
  ["Antigravity ACP Server", ["default", "accept-edits", "auto", "plan"]],
  ["hermes-agent", ["ask", "workspace_session", "session", "default", "accept_edits", "dont_ask"]],
]);

const allowedModesByToolId = new Map<string, readonly string[]>([
  ["codex", ["read-only", "workspace-write", "agent"]],
  ["claude", ["default", "acceptEdits", "auto", "plan"]],
  ["antigravity", ["default", "accept-edits", "auto", "plan"]],
  ["hermes", ["ask", "workspace_session", "session", "default", "accept_edits", "dont_ask"]],
]);

const hermesModeToPolicy = new Map<string, string>([
  ["default", "ask"],
  ["accept_edits", "workspace_session"],
  ["dont_ask", "session"],
]);

export function hermesModeToPolicyValue(modeId: string): string | undefined {
  return hermesModeToPolicy.get(modeId);
}

const allSafeModeValues = new Set([...allowedModesByToolId.values()].flat());

// Codex exposes `plan` through `collaboration_mode` (`default` | `plan`).
const allowedCollaborationModes = new Set(["default", "plan"]);

const reasoningConfigIdByAgent = new Map<string, string>([
  ["@agentclientprotocol/claude-agent-acp", "effort"],
  ["claude-agent-acp", "effort"],
  ["Antigravity ACP Server", "thought_level"],
]);

const reasoningConfigIdByToolId = new Map<string, string>([
  ["claude", "effort"],
  ["antigravity", "thought_level"],
]);

export function initialReasoningConfigId(agentName?: string, toolId?: string) {
  if (agentName && reasoningConfigIdByAgent.has(agentName)) return reasoningConfigIdByAgent.get(agentName)!;
  if (toolId && reasoningConfigIdByToolId.has(toolId)) return reasoningConfigIdByToolId.get(toolId)!;
  return "reasoning_effort";
}

export function isAllowedCollaborationModeValue(value: string, allowPlanMode = false) {
  if (value === "plan") return allowPlanMode;
  return allowedCollaborationModes.has(value);
}

export function allowedModeValues(agentName?: string, toolId?: string, allowPlanMode = false): readonly string[] {
  const raw = agentName ? (allowedModesByAgent.get(agentName) ?? [])
    : toolId ? (allowedModesByToolId.get(toolId) ?? []) : [];
  return allowPlanMode ? raw : raw.filter(value => value !== "plan");
}

export function isAllowedModeValue(value: string, agentName?: string, toolId?: string, allowPlanMode = false) {
  return allowedModeValues(agentName, toolId, allowPlanMode).includes(value);
}

/** Validates mode values at the HTTP boundary before agentName is known; runtime still enforces agentName allowlist. */
export function isAllowedDispatchMode(value: string, toolId?: string, allowPlanMode = false) {
  if (value === "plan" && !allowPlanMode) return false;
  const known = toolId ? allowedModesByToolId.get(toolId) : undefined;
  return known ? known.includes(value) : allSafeModeValues.has(value);
}

export interface SettingsChoice {
  value: string;
  label: string;
}

export interface SettingsOption {
  currentValue: string;
  choices: SettingsChoice[];
}

export type ToolSettingsCatalog = {
  model: SettingsOption | null;
  reasoning: SettingsOption | null;
  extras: (SettingsOption & { id: SessionOptionId; label: string })[];
  sessionScoped?: true;
};

type LegacyModels = {
  currentModelId: string;
  availableModels: { modelId: string; name: string }[];
};

export type SessionModes = {
  currentModeId: string;
  availableModes: { id: string; name: string }[];
};

export type SessionSetup = Omit<NewSessionResponse, "sessionId"> & {
  sessionId?: string;
  models?: LegacyModels | null;
  modes?: SessionModes | null;
};
export type Selector = SessionConfigOption & { type: "select" };
export type InitialConfigOption = { configId: string; value: string };
export const settingLimit = 1024;

export function sessionSelector(setup: SessionSetup, category: "model" | "thought_level"): Selector | undefined {
  const aliases = category === "model" ? ["model"] : ["reasoning_effort", "effort", "thought_level"];
  return setup.configOptions?.find((option): option is Selector =>
    option.type === "select" && (option.category === category || aliases.includes(option.id)));
}

export function sessionModeSelector(setup: SessionSetup): Selector | undefined {
  return setup.configOptions?.find((option): option is Selector =>
    option.type === "select" && option.category === "mode");
}

function validChoices(choices: SettingsChoice[]) {
  return [...new Map(choices.filter(({ value }) => typeof value === "string" && value.trim() &&
    value.length <= settingLimit).map(choice => [choice.value, choice] as const)).values()];
}

export function optionFromSelector(selector: Selector): SettingsOption {
  return {
    currentValue: selector.currentValue,
    choices: validChoices(selector.options.flatMap(option => "options" in option
      ? option.options.map(item => ({ value: item.value, label: `${item.name} · ${option.name}` }))
      : [{ value: option.value, label: option.name }])),
  };
}

export function modeOption(setup: SessionSetup, agentName?: string, toolId?: string, allowPlanMode = false): SettingsOption | null {
  const allowed = new Set(allowedModeValues(agentName, toolId, allowPlanMode));
  if (!allowed.size) return null;
  const selector = sessionModeSelector(setup);
  if (selector) {
    const option = optionFromSelector(selector);
    const choices = option.choices.filter(choice => allowed.has(choice.value));
    return choices.length ? { currentValue: option.currentValue, choices } : null;
  }
  if (setup.modes?.availableModes?.length) {
    const choices = validChoices(setup.modes.availableModes.map(item => ({ value: item.id, label: item.name })))
      .filter(choice => allowed.has(choice.value));
    return choices.length ? { currentValue: setup.modes.currentModeId, choices } : null;
  }
  return null;
}

export function normalizeSpeedOptionValue(value: string, choices: readonly SettingsChoice[]) {
  if (value === "on" && !choices.some(choice => choice.value === "on") && choices.some(choice => choice.value === "fast")) {
    return "fast";
  }
  return value;
}

export function buildInitialConfigOptions(requested?: DispatchSettings, agentName?: string, toolId?: string, allowPlanMode = false): InitialConfigOption[] {
  if (!requested) return [];
  const entries: InitialConfigOption[] = [];
  const seen = new Set<string>();
  const add = (configId: string, value: string | undefined) => {
    if (!value || seen.has(configId)) return;
    seen.add(configId);
    entries.push({ configId, value });
  };
  // Submit in dependency order: model -> reasoning effort -> remaining session options.
  add("model", requested.modelId);
  add(initialReasoningConfigId(agentName, toolId), requested.reasoningEffort);
  const isCodex = agentName === "@agentclientprotocol/codex-acp" || agentName === "codex-acp" || toolId === "codex";
  const isHermes = agentName === "hermes-agent" || (!agentName && toolId === "hermes");
  for (const [id, value] of Object.entries(requested.sessionOptions ?? {})) {
    if (!Object.hasOwn(sessionOptionLabels, id)) continue;
    if (id === "mode" && !isAllowedModeValue(value, agentName, toolId, allowPlanMode)) continue;
    if (id === "collaboration_mode" && !isAllowedCollaborationModeValue(value, allowPlanMode)) continue;
    if (id === "mode" && isHermes) {
      add("edit_approval_policy", hermesModeToPolicyValue(value) ?? value);
      continue;
    }
    add(id, id === "fast-mode" && isCodex && value === "on" ? "fast" : value);
  }
  return entries;
}

export function settingsCatalog(setup: SessionSetup, agentName?: string, toolId?: string, allowPlanMode = false): ToolSettingsCatalog {
  const model = sessionSelector(setup, "model");
  const reasoning = sessionSelector(setup, "thought_level");
  return {
    model: model ? optionFromSelector(model) : setup.models ? {
      currentValue: setup.models.currentModelId,
      choices: validChoices(setup.models.availableModels.map(item => ({ value: item.modelId, label: item.name }))),
    } : null,
    reasoning: reasoning ? optionFromSelector(reasoning) : null,
    extras: (Object.keys(sessionOptionLabels) as SessionOptionId[]).flatMap((id): ToolSettingsCatalog["extras"] => {
      if (id === "mode") {
        const mode = modeOption(setup, agentName, toolId, allowPlanMode);
        return mode ? [{ id, label: sessionOptionLabels[id], ...mode }] : [];
      }
      const selector = setup.configOptions?.find(option => option.type === "select" && option.id === id);
      if (selector?.type !== "select") return [];
      const option = optionFromSelector(selector);
      if (id === "collaboration_mode") {
        const choices = option.choices.filter(choice => isAllowedCollaborationModeValue(choice.value, allowPlanMode));
        return choices.length ? [{ id, label: sessionOptionLabels[id], currentValue: option.currentValue, choices }] : [];
      }
      return [{ id, label: sessionOptionLabels[id], ...option }];
    }),
  };
}
