import type { LiveToolTelemetry } from "./tools/telemetry.ts";

export function validSessionContext(context: LiveToolTelemetry["context"]): context is NonNullable<LiveToolTelemetry["context"]> {
  return context != null && Number.isSafeInteger(context.used) && context.used >= 0 &&
    Number.isSafeInteger(context.size) && context.size > 0;
}

// Samples arrive newest first. An older model is a boundary, even if the session later switches back.
export function latestSessionTelemetry(samples: Iterable<LiveToolTelemetry>):
  (LiveToolTelemetry & { contextModelId?: string | null }) | null {
  let sessionSettings: LiveToolTelemetry["sessionSettings"];
  let context: LiveToolTelemetry["context"];
  let contextModelId: string | null | undefined;
  let contextInvalidated: true | undefined;
  for (const sample of samples) {
    const settings = sample.sessionSettings?.source === "ACP" ? sample.sessionSettings : undefined;
    if (sessionSettings && settings?.modelId && settings.modelId !== sessionSettings.modelId) break;
    sessionSettings ??= settings;
    if (!context && !contextInvalidated) {
      if (validSessionContext(sample.context) && (!sessionSettings?.modelId || settings?.modelId === sessionSettings.modelId)) {
        context = sample.context;
        contextModelId = settings?.modelId ?? null;
      } else if (sample.contextInvalidated) contextInvalidated = true;
    }
    if ((sessionSettings && context) || contextInvalidated) break;
  }
  return sessionSettings || context || contextInvalidated ? { sessionSettings, context, contextModelId, contextInvalidated } : null;
}
