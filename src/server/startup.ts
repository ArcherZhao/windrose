import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { hasPairingProfile } from "../../scripts/remote-pairing.ts";
import { pairingFingerprint, readPairingRevocation, readPaths } from "../../scripts/remote-runtime.ts";
import { remoteConfigOverride, serviceConfigPath } from "../config-path.ts";
import { loadRemoteConfig } from "../remote-config.ts";
import { loadConfig } from "./service-config.ts";

export function warnRemoteDisabled(reason: string) {
  console.warn(`远程入口已停用（${reason}），本机入口继续可用`);
}

function stopManagedTunnel(directory: string) {
  const uid = process.getuid?.();
  try {
    const state = lstatSync(directory, { throwIfNoEntry: false });
    if (!state?.isDirectory() || state.uid !== uid || state.mode & 0o077) return;
    const control = lstatSync(resolve(directory, "control"), { throwIfNoEntry: false });
    if (!control?.isSocket() || control.uid !== uid) return;
  } catch {
    return;
  }
  execFile("/usr/bin/ssh", ["-F", "/dev/null", "-S", "control", "-O", "exit", "--", "windrose-relay"], {
    cwd: directory, timeout: 1500,
  }, (error, _stdout, stderr) => {
    if (error && !stderr.includes("Control socket connect")) {
      console.warn("未能停止已建立的 Windrose 隧道，请检查连接状态");
    }
  });
}

export async function startWorkstation(createApp: typeof import("./main.ts").createApp) {
  const configPath = serviceConfigPath();
  const config = loadConfig(configPath);
  const remotePath = remoteConfigOverride()?.path;
  const stateDirectory = resolve(dirname(resolve(configPath)), "var/remote");
  const managedProfile = resolve(stateDirectory, "workstation.json");
  const useManagedProfile = remotePath === undefined || remotePath === managedProfile;
  const configuredRemote = config.publicOrigin !== undefined || config.remotePort !== undefined ||
    ["WINDROSE_PROXY_SECRET", "WINDROSE_TLS_CERT", "WINDROSE_TLS_KEY"].some(name => process.env[name] !== undefined);
  let remoteProfileLoaded = false;
  let proxySecret = process.env.WINDROSE_PROXY_SECRET;
  try {
    const remote = loadRemoteConfig(remotePath ?? managedProfile,
      remotePath === undefined);
    const revoked = remote && useManagedProfile && await readPairingRevocation(readPaths(), pairingFingerprint(remote));
    if (remote && !revoked) {
      config.publicOrigin = remote.publicOrigin;
      config.remotePort = remote.remotePort;
      proxySecret = remote.proxySecret;
      remoteProfileLoaded = true;
    } else if (revoked) {
      delete config.publicOrigin;
      delete config.remotePort;
      proxySecret = undefined;
    }
  } catch {
    delete config.publicOrigin;
    delete config.remotePort;
    proxySecret = undefined;
    warnRemoteDisabled("远程配置文件缺失、权限不符或内容无效");
  }
  const certPath = process.env.WINDROSE_TLS_CERT;
  const keyPath = process.env.WINDROSE_TLS_KEY;
  const materialDirectory = dirname(resolve(remotePath ?? managedProfile));
  const remoteTls = certPath !== undefined || keyPath !== undefined
    ? certPath && keyPath ? { certPath, keyPath } : undefined
    : remoteProfileLoaded ? {
      certPath: resolve(materialDirectory, "workstation.crt"),
      keyPath: resolve(materialDirectory, "workstation.key"),
    } : undefined;
  const pairingPaths = useManagedProfile && !configuredRemote ? readPaths() : undefined;
  const resumePairing = Boolean(pairingPaths && remoteProfileLoaded && await hasPairingProfile(pairingPaths).catch(() => false));
  const app = createApp(config, {
    proxySecret,
    remoteTls,
    pairingPaths,
    resumePairing,
    additionalRemoteFiles: remotePath !== undefined ? [remotePath] : undefined,
    onFatal: () => { process.exitCode = 1; },
    onAvailable: remoteListening => {
      console.log(`Windrose http://127.0.0.1:${config.port}`);
      if (useManagedProfile && !resumePairing && (!remoteProfileLoaded || !remoteListening)) stopManagedTunnel(stateDirectory);
    },
    onRemoteDisabled: useManagedProfile ? () => stopManagedTunnel(stateDirectory) : undefined,
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void app.close());
  }
  await app.listen({ host: "127.0.0.1", port: config.port }).catch(async error => {
    await app.close();
    throw error;
  });
}
