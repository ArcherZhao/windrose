import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, parse, resolve } from "node:path";

function readDirectoryIdentity(value: string) {
  try {
    const metadata = statSync(value, { bigint: true });
    if (metadata.isDirectory()) {
      return {
        identity: `${metadata.dev}:${metadata.ino}`,
        directoryGeneration: metadata.birthtimeNs > 0n ? metadata.birthtimeNs.toString() : undefined,
      };
    }
  } catch {
    return;
  }
}

export function directoryIdentity(value: string) {
  return readDirectoryIdentity(value)?.identity;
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
