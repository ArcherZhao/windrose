import { directoryVolumeUuid } from "./volume-uuid.ts";
import { onlyDirectoryDeviceChanged } from "./working-directory.ts";

export type DirectoryBinding = { cwd: string; identity: string; volumeUuid?: string };

function validVolume(uuid?: string) {
  return typeof uuid === "string" && /^[a-f0-9]{32}$/.test(uuid) && uuid !== "0".repeat(32) ? uuid : undefined;
}

export function readDirectoryVolume(cwd: string, platform: NodeJS.Platform, reader = directoryVolumeUuid) {
  return platform === "darwin" ? validVolume(reader(cwd)) : undefined;
}

/** Callers validate path aliases before comparing identities. A device change
 * additionally requires the exact registered path and a verified volume. */
export function inspectDirectoryBinding(previous: DirectoryBinding, current: DirectoryBinding, platform: NodeJS.Platform) {
  const sameIdentity = previous.identity === current.identity;
  if (!sameIdentity && !onlyDirectoryDeviceChanged(previous, current, platform)) return "reject";
  if (platform !== "darwin") return "match";
  const before = validVolume(previous.volumeUuid);
  const after = validVolume(current.volumeUuid);
  if (sameIdentity) return before && after && before !== after ? "confirm" : "match";
  return before && before === after ? "recover" : "confirm";
}
