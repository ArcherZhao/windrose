import type { ToolCommand } from "./adapter.ts";

const workstationKeys = ["WINDROSE_PROXY_SECRET", "TESSERA_PROXY_SECRET", "WINDROSE_DREAM_API_KEY"];

export function toolEnvironment(tool: Pick<ToolCommand, "env" | "privateEnvKeys">) {
  const env = { ...process.env, ...tool.env };
  const keys = [...workstationKeys, ...(tool.privateEnvKeys ?? [])];
  if (process.platform === "win32") {
    const reserved = new Set(keys.map(key => key.toUpperCase()));
    for (const key of Object.keys(env)) if (reserved.has(key.toUpperCase())) delete env[key];
  } else {
    for (const key of keys) delete env[key];
  }
  return env;
}
