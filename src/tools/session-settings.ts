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

// Phase 1 allowlists exclude unrestricted/bypass modes (e.g. Codex agent-full-access,
// Claude bypassPermissions) and defer `plan` mode until Phase 2 plan approval lands.
const allowedModesByAgent = new Map<string, readonly string[]>([
  ["@agentclientprotocol/codex-acp", ["read-only", "workspace-write", "agent"]],
  ["codex-acp", ["read-only", "workspace-write", "agent"]],
  ["@agentclientprotocol/claude-agent-acp", ["default", "acceptEdits", "auto"]],
  ["claude-agent-acp", ["default", "acceptEdits", "auto"]],
  ["Antigravity ACP Server", ["default", "accept-edits", "auto"]],
]);

const allowedModesByToolId = new Map<string, readonly string[]>([
  ["codex", ["read-only", "workspace-write", "agent"]],
  ["claude", ["default", "acceptEdits", "auto"]],
  ["antigravity", ["default", "accept-edits", "auto"]],
]);

const allSafeModeValues = new Set([...allowedModesByToolId.values()].flat());

// Phase 1 also excludes `collaboration_mode=plan` until Phase 2 plan approval lands.
const allowedCollaborationModes = new Set(["default"]);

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

export function isAllowedCollaborationModeValue(value: string) {
  return allowedCollaborationModes.has(value);
}

export function allowedModeValues(agentName?: string, toolId?: string): readonly string[] {
  if (agentName) return allowedModesByAgent.get(agentName) ?? [];
  if (toolId) return allowedModesByToolId.get(toolId) ?? [];
  return [];
}

export function isAllowedModeValue(value: string, agentName?: string, toolId?: string) {
  return allowedModeValues(agentName, toolId).includes(value);
}

/** Validates mode values at the HTTP boundary before agentName is known; runtime still enforces agentName allowlist. */
export function isAllowedDispatchMode(value: string, toolId?: string) {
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

export function modeOption(setup: SessionSetup, agentName?: string, toolId?: string): SettingsOption | null {
  const allowed = new Set(allowedModeValues(agentName, toolId));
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

export function buildInitialConfigOptions(requested?: DispatchSettings, agentName?: string, toolId?: string): InitialConfigOption[] {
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
  for (const [id, value] of Object.entries(requested.sessionOptions ?? {})) {
    if (!Object.hasOwn(sessionOptionLabels, id)) continue;
    if (id === "mode" && !isAllowedModeValue(value, agentName, toolId)) continue;
    if (id === "collaboration_mode" && !isAllowedCollaborationModeValue(value)) continue;
    add(id, id === "fast-mode" && isCodex && value === "on" ? "fast" : value);
  }
  return entries;
}

export function settingsCatalog(setup: SessionSetup, agentName?: string, toolId?: string): ToolSettingsCatalog {
  const model = sessionSelector(setup, "model");
  const reasoning = sessionSelector(setup, "thought_level");
  return {
    model: model ? optionFromSelector(model) : setup.models ? {
      currentValue: setup.models.currentModelId,
      choices: validChoices(setup.models.availableModels.map(item => ({ value: item.modelId, label: item.name }))),
    } : null,
    reasoning: reasoning ? optionFromSelector(reasoning) : null,
    extras: (Object.keys(sessionOptionLabels) as SessionOptionId[]).flatMap(id => {
      if (id === "mode") {
        const mode = modeOption(setup, agentName, toolId);
        return mode ? [{ id, label: sessionOptionLabels[id], ...mode }] : [];
      }
      const selector = setup.configOptions?.find(option => option.type === "select" && option.id === id);
      if (selector?.type !== "select") return [];
      const option = optionFromSelector(selector);
      if (id === "collaboration_mode") {
        const choices = option.choices.filter(choice => isAllowedCollaborationModeValue(choice.value));
        return choices.length ? [{ id, label: sessionOptionLabels[id], currentValue: option.currentValue, choices }] : [];
      }
      return [{ id, label: sessionOptionLabels[id], ...option }];
    }),
  };
}
