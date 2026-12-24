import { accessSync, constants, lstatSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, parse, resolve } from "node:path";

function directoryIdentityFromStat(metadata: BigIntStats) {
  if (metadata.isDirectory()) {
    return {
      identity: `${metadata.dev}:${metadata.ino}`,
      directoryGeneration: metadata.birthtimeNs > 0n ? metadata.birthtimeNs.toString() : undefined,
    };
  }
}

function readDirectoryIdentity(value: string) {
  try { return directoryIdentityFromStat(statSync(value, { bigint: true })); } catch { return; }
}

export function directoryIdentity(value: string) {
  return readDirectoryIdentity(value)?.identity;
}

export async function directoryIdentityAsync(value: string) {
  try { return directoryIdentityFromStat(await stat(value, { bigint: true }))?.identity; } catch { return; }
}

export function registeredDirectoryIdentity(directory: NonNullable<ReturnType<typeof directoryIdentityFromStat>>) {
  return directory.directoryGeneration ? `${directory.identity}:${directory.directoryGeneration}` : directory.identity;
}

export function onlyDirectoryDeviceChanged(previous: { cwd: string; identity: string },
  current: { cwd: string; identity: string }, platform: NodeJS.Platform) {
  if (platform !== "darwin" || previous.cwd !== current.cwd) return false;
  const identity = /^(0|[1-9][0-9]*):([1-9][0-9]*:[1-9][0-9]*)$/u;
  const previousParts = identity.exec(previous.identity);
  const currentParts = identity.exec(current.identity);
  return Boolean(previousParts && currentParts && previousParts[1] !== currentParts[1] && previousParts[2] === currentParts[2]);
}

function validProjectPath(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && value.length <= 4096 &&
    !/[\u0000-\u001f\u007f]/u.test(value);
}

export function identifyProjectDirectory(value: unknown, { allowFilesystemRoot = false } = {}) {
  if (!validProjectPath(value)) return;
  try {
    const cwd = realpathSync.native(value);
    if (!validProjectPath(cwd) || (!allowFilesystemRoot && cwd === parse(cwd).root)) return;
    const identity = readDirectoryIdentity(cwd);
    if (!identity) return;
    accessSync(cwd, constants.R_OK | constants.X_OK);
    return { cwd, ...identity };
  } catch {
    return;
  }
}

export type DirectoryReader = (path: string) => ReturnType<typeof identifyProjectDirectory>;

// Share observations only within one synchronous workspace check. Different
// aliases still require separate observations, including their canonical paths.
export function directoryReader(): DirectoryReader {
  const observed = new Map<string, ReturnType<typeof identifyProjectDirectory>>();
  return path => {
    if (!observed.has(path)) observed.set(path, identifyProjectDirectory(path, { allowFilesystemRoot: true }));
    return observed.get(path);
  };
}

export async function identifyProjectDirectoryAsync(value: unknown, { allowFilesystemRoot = false } = {}) {
  if (!validProjectPath(value)) return;
  try {
    const cwd = await realpath(value);
    if (!validProjectPath(cwd) || (!allowFilesystemRoot && cwd === parse(cwd).root)) return;
    const identity = directoryIdentityFromStat(await stat(cwd, { bigint: true }));
    if (!identity) return;
    await access(cwd, constants.R_OK | constants.X_OK);
    return { cwd, ...identity };
  } catch {
    return;
  }
}

export function isDirectDirectoryCaseVariant(directory: string, canonical: string, identity: string) {
  if (directory.toLowerCase() !== canonical.toLowerCase() || resolve(directory) !== directory ||
      directoryIdentity(directory) !== identity) return false;
  try {
    for (let current = directory; current !== parse(current).root; current = dirname(current)) {
      if (!lstatSync(current).isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function isDirectDirectoryCaseVariantAsync(directory: string, canonical: string, identity: string) {
  if (directory.toLowerCase() !== canonical.toLowerCase() || resolve(directory) !== directory ||
      await directoryIdentityAsync(directory) !== identity) return false;
  try {
    for (let current = directory; current !== parse(current).root; current = dirname(current)) {
      if (!(await lstat(current)).isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}
