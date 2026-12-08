import { createHash, randomBytes } from "node:crypto";
import { link, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { command, owner, privateFile, shortTimeout, type Paths } from "./remote-runtime.ts";

const defaultEntrypoint = fileURLToPath(new URL("./remote.ts", import.meta.url));
const controlCharacters = /[\u0000-\u001f\u007f]/;
type Platform = "darwin" | "linux";

function supervisorId(paths: Paths, pairingId?: string) {
  return createHash("sha256").update(paths.dir + (pairingId ? "\0" + pairingId : "")).digest("hex").slice(0, 16);
}

function xml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function systemdArg(value: string, expandEnvironment = true) {
  const escaped = value.replaceAll("%", "%%");
  return JSON.stringify(expandEnvironment ? escaped.replaceAll("$", "$$") : escaped);
}

function renderUnit(platform: Platform, id: string, config: string, executable: string, entrypoint: string,
  pairingId?: string, escapeExecutable = false) {
  const argv = [executable, entrypoint, "run"];
  if (pairingId) argv.push("--pairing-id", pairingId);
  if (platform === "darwin") return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>com.windrose.tunnel.${id}</string>
<key>ProgramArguments</key><array>${argv.map(arg => `<string>${xml(arg)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict><key>WINDROSE_CONFIG</key><string>${xml(config)}</string></dict>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>10</integer>
</dict></plist>
`;
  return `[Unit]
Description=Windrose reverse SSH tunnel

[Service]
Environment=${systemdArg("WINDROSE_CONFIG=" + config, false)}
ExecStart=${argv.map((arg, index) => systemdArg(arg, index !== 0 || escapeExecutable)).join(" ")}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function existingExecutable(platform: Platform, content: string, escapeExecutable: boolean) {
  if (platform === "darwin") {
    return /^<key>ProgramArguments<\/key><array><string>([^<]*)<\/string>/m.exec(content)?.[1]
      .replace(/&(amp|lt|gt);/g, (_, entity: "amp" | "lt" | "gt") => ({ amp: "&", lt: "<", gt: ">" })[entity]);
  }
  const value = /^ExecStart=("(?:[^"\\]|\\.)*") /m.exec(content)?.[1];
  const decoded = value && (JSON.parse(value) as string).replaceAll("%%", "%");
  return escapeExecutable ? decoded?.replaceAll("$$", "$") : decoded;
}

async function writeUnit(file: string, platform: Platform, id: string, config: string, entrypoint: string,
  pairingId: string | undefined, stop: () => Promise<void>) {
  const content = renderUnit(platform, id, config, process.execPath, entrypoint, pairingId);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const existing = await privateFile(file, true);
  if (existing === content) return;
  if (existing !== undefined) {
    if (!ownedUnit(platform, id, config, entrypoint, existing, pairingId)) throw new Error("现有隧道服务配置与本次绑定不同");
    await stop();
  }

  const temporary = `${file}.tmp-${randomBytes(8).toString("hex")}`;
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    if (existing === undefined) await link(temporary, file);
    else {
      if (await privateFile(file, true) !== existing) throw new Error("现有隧道服务配置在更新期间已变更");
      await rename(temporary, file);
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

function ownedUnit(platform: Platform, id: string, config: string, entrypoint: string, existing: string, pairingId?: string) {
  return [false, true].some(escapeExecutable => {
    try {
      const executable = existingExecutable(platform, existing, escapeExecutable);
      return executable && isAbsolute(executable) && !controlCharacters.test(executable) &&
        (renderUnit(platform, id, config, executable, entrypoint, pairingId, escapeExecutable) === existing ||
          pairingId && renderUnit(platform, id, config, executable, entrypoint, undefined, escapeExecutable) === existing);
    } catch {
      return false;
    }
  });
}

function systemdUnitPath(unit: string) {
  const configHome = process.env.XDG_CONFIG_HOME;
  return join(configHome && isAbsolute(configHome) ? configHome : join(homedir(), ".config"), "systemd", "user", unit);
}

export async function installTunnelSupervisor(paths: Paths, { entrypoint = defaultEntrypoint, signal, pairingId }: {
  entrypoint?: string;
  signal?: AbortSignal;
  pairingId?: string;
} = {}) {
  const id = supervisorId(paths, pairingId);
  if ([process.execPath, entrypoint, paths.config].some(value => controlCharacters.test(value))) {
    throw new Error("当前工作机路径包含不支持的控制字符");
  }
  async function manage(file: string, args: string[], timeout = shortTimeout) {
    const result = await command(file, args, { signal, timeout });
    signal?.throwIfAborted();
    return result;
  }

  if (process.platform === "darwin") {
    const label = `com.windrose.tunnel.${id}`;
    const domain = `gui/${owner}`;
    const service = `${domain}/${label}`;
    if (!(await manage("launchctl", ["print-disabled", domain])).ok) return;
    const print = () => manage("launchctl", ["print", service]);
    const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const current = pairingId ? await print() : undefined;
    if (current?.ok && !launchdUsesFile(current.stdout, path)) throw new Error("同名 launchd 服务来自其他配置");
    await writeUnit(path, "darwin", id, paths.config, entrypoint, pairingId, async () => {
      if ((await print()).ok && !(await manage("launchctl", ["bootout", service])).ok) {
        throw new Error("launchd 未能停止旧隧道，原托管配置仍保留");
      }
    });
    if (!(await print()).ok && !(await manage("launchctl", ["bootstrap", domain, path])).ok && !(await print()).ok) {
      throw new Error("launchd 未能托管隧道。可先用 pnpm remote run 前台连接");
    }
    return { async mainPid() {
      const result = await print();
      return result.ok ? /^\s*pid = ([1-9]\d*)\s*$/m.exec(result.stdout)?.[1] : undefined;
    } };
  }
  if (process.platform !== "linux" || !(await manage("systemctl", ["--user", "show", "--property=Version", "--value"])).ok) return;
  const unit = `windrose-tunnel-${id}.service`;
  const path = systemdUnitPath(unit);
  if (pairingId) {
    const fragment = await manage("systemctl", ["--user", "show", "--property=FragmentPath", "--value", unit]);
    if (fragment.ok && fragment.stdout.trim() && fragment.stdout.trim() !== path) throw new Error("同名 systemd 服务来自其他配置");
  }
  await writeUnit(path, "linux", id, paths.config, entrypoint, pairingId, async () => {
    if (!(await manage("systemctl", ["--user", "stop", unit])).ok) {
      throw new Error("systemd 未能停止旧隧道，原托管配置仍保留");
    }
  });
  if (!(await manage("systemctl", ["--user", "daemon-reload"])).ok ||
      !(await manage("systemctl", ["--user", "enable", "--now", unit], 10_000)).ok) {
    throw new Error("systemd 未能托管隧道。可先用 pnpm remote run 前台连接");
  }
  return { async mainPid() {
    const result = await manage("systemctl", ["--user", "show", "--property=MainPID", "--value", unit]);
    const pid = result.stdout.trim();
    return result.ok && /^[1-9]\d*$/.test(pid) ? pid : undefined;
  } };
}

function launchdUsesFile(output: string, path: string) {
  return output.split("\n").some(line => line.trim() === "path = " + path);
}

export async function stopInstalledTunnelSupervisor(paths: Paths, pairingId: string) {
  const id = supervisorId(paths, pairingId);
  async function owned(path: string, platform: Platform) {
    const content = await privateFile(path, true);
    return content && ownedUnit(platform, id, paths.config, defaultEntrypoint, content, pairingId) ? content : undefined;
  }
  if (process.platform === "darwin") {
    const label = `com.windrose.tunnel.${id}`;
    const service = `gui/${owner}/${label}`;
    const path = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
    const content = await owned(path, "darwin");
    if (!content) return;
    const running = await command("launchctl", ["print", service]);
    if (!running.ok) {
      if (running.exitCode !== 113 || !running.stderr.includes(`Could not find service "${label}"`)) {
        throw new Error("无法核对本次登记的 launchd 隧道");
      }
    } else {
      if (!/^\s*path = .+$/m.test(running.stdout)) throw new Error("无法核对本次登记的 launchd 配置");
      if (launchdUsesFile(running.stdout, path) && !(await command("launchctl", ["bootout", service])).ok) {
        throw new Error("无法关闭本次登记的 launchd 隧道");
      }
    }
    if (await privateFile(path, true) === content) await rm(path, { force: true });
    return;
  }
  if (process.platform === "linux") {
    const unit = `windrose-tunnel-${id}.service`;
    const path = systemdUnitPath(unit);
    const content = await owned(path, "linux");
    if (!content) return;
    const running = await command("systemctl", ["--user", "show", "--property=LoadState,ActiveState,FragmentPath", unit]);
    const loadState = /^LoadState=(.+)$/m.exec(running.stdout)?.[1];
    const activeState = /^ActiveState=(.+)$/m.exec(running.stdout)?.[1];
    const fragment = /^FragmentPath=([^\n]*)$/m.exec(running.stdout)?.[1];
    const absent = loadState === "not-found" && activeState === "inactive" && fragment === "";
    if (!running.ok || !absent && (loadState !== "loaded" || !activeState || !fragment || !isAbsolute(fragment))) {
      throw new Error("无法核对本次登记的 systemd 隧道");
    }
    if (fragment === path &&
        !(await command("systemctl", ["--user", "disable", "--now", unit])).ok) {
      throw new Error("无法关闭本次登记的 systemd 隧道");
    }
    if (await privateFile(path, true) === content) {
      await rm(path, { force: true });
      await command("systemctl", ["--user", "daemon-reload"]);
    }
  }
}
