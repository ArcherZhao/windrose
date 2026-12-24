import { readFileSync } from "node:fs";
import { serviceConfigPath } from "../src/config-path.ts";
import { configurePrivateEnvironmentKeys } from "../src/tools/tool-environment.ts";

export function registerPaPrivateEnvironment(config: { personalAgent?: { apiKeyEnv?: unknown } } | null | undefined) {
  const name = config?.personalAgent?.apiKeyEnv;
  if (typeof name === "string") configurePrivateEnvironmentKeys([name]);
}

// Standalone commands can work without a workstation config. When one is
// present, register its private variable even if its PA feature is disabled.
export function readPaPrivateEnvironment(filename = serviceConfigPath()) {
  try {
    registerPaPrivateEnvironment(JSON.parse(readFileSync(filename, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error("工作机配置无效");
  }
}
