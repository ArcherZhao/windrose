import type { ToolCommand } from "./adapter.ts";

const workstationKeys = ["WINDROSE_PROXY_SECRET", "TESSERA_PROXY_SECRET", "WINDROSE_DREAM_API_KEY", "WINDROSE_PA_API_KEY"];
// Multiple local app instances in a process may be active concurrently (tests
// and embedded service). Never remove a private key while another app uses it.
const configuredPrivateKeys = new Set<string>();

export function configurePrivateEnvironmentKeys(keys: readonly (string | undefined)[]) {
  for (const key of keys) if (key) configuredPrivateKeys.add(key);
}

export function filterPrivateEnvironment(environment: NodeJS.ProcessEnv = process.env,
  privateEnvKeys: readonly string[] = [], platform: NodeJS.Platform = process.platform) {
  const env = { ...environment };
  const keys = [...workstationKeys, ...configuredPrivateKeys, ...privateEnvKeys];
  if (platform === "win32") {
    const reserved = new Set(keys.map(key => key.toUpperCase()));
    for (const key of Object.keys(env)) if (reserved.has(key.toUpperCase())) delete env[key];
  } else {
    for (const key of keys) delete env[key];
  }
  return env;
}

// Process probes can execute before configuration is loaded. They do not need
// inherited application credentials, and use absolute executable paths.
export function processProbeEnvironment() {
  return filterPrivateEnvironment({ LC_ALL: "C" });
}

export function toolEnvironment(tool: Pick<ToolCommand, "env" | "privateEnvKeys">) {
  return filterPrivateEnvironment({ ...process.env, ...tool.env }, tool.privateEnvKeys);
}
