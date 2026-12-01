import { lstatSync } from "node:fs";
import { resolve } from "node:path";

export function serviceConfigPath() {
  const configured = process.env.WINDROSE_CONFIG ?? process.env.TESSERA_CONFIG;
  if (configured !== undefined) return resolve(configured);
  const current = resolve("windrose.local.json");
  const previous = resolve("tessera.local.json");
  return lstatSync(current, { throwIfNoEntry: false }) || !lstatSync(previous, { throwIfNoEntry: false })
    ? current : previous;
}

export function remoteConfigOverride() {
  for (const name of ["WINDROSE_REMOTE_CONFIG", "TESSERA_REMOTE_CONFIG"]) {
    const value = process.env[name];
    if (value !== undefined) return { name, path: resolve(value) };
  }
}
