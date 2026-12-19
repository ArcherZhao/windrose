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
  collaboration_mode: "协作模式",
} as const;
export type SessionOptionId = keyof typeof sessionOptionLabels;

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
};

type LegacyModels = {
  currentModelId: string;
  availableModels: { modelId: string; name: string }[];
};

export type SessionSetup = NewSessionResponse & { models?: LegacyModels | null };
export type Selector = SessionConfigOption & { type: "select" };
export const settingLimit = 1024;

export function sessionSelector(setup: SessionSetup, category: "model" | "thought_level"): Selector | undefined {
  const alias = category === "model" ? "model" : "reasoning_effort";
  return setup.configOptions?.find((option): option is Selector =>
    option.type === "select" && (option.category === category || option.id === alias));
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

export function normalizeSpeedOptionValue(value: string, choices: readonly SettingsChoice[]) {
  if (value === "on" && !choices.some(choice => choice.value === "on") && choices.some(choice => choice.value === "fast")) {
    return "fast";
  }
  return value;
}

export function settingsCatalog(setup: SessionSetup): ToolSettingsCatalog {
  const model = sessionSelector(setup, "model");
  const reasoning = sessionSelector(setup, "thought_level");
  return {
    model: model ? optionFromSelector(model) : setup.models ? {
      currentValue: setup.models.currentModelId,
      choices: validChoices(setup.models.availableModels.map(item => ({ value: item.modelId, label: item.name }))),
    } : null,
    reasoning: reasoning ? optionFromSelector(reasoning) : null,
    extras: (Object.keys(sessionOptionLabels) as SessionOptionId[]).flatMap(id => {
      const selector = setup.configOptions?.find(option => option.type === "select" && option.id === id);
      return selector?.type === "select"
        ? [{ id, label: sessionOptionLabels[id], ...optionFromSelector(selector) }]
        : [];
    }),
  };
}
