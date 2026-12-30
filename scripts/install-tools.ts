import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serviceConfigPath } from "../src/config-path.ts";
import { loadConfig, type PreviousLaunchPathMap, type PreviousLaunchPaths, type ServiceConfig } from "../src/server/service-config.ts";

export type ManagedAdapter = {
  id: "codex" | "claude";
  label: string;
  dir: string;
  relativeDir: string;
  relativeCommand: string;
  commandPath: string;
  legacyCommandPath: string;
};

export type LegacyPathNotice = {
  toolId: string;
  adapter: ManagedAdapter;
  oldPath: string;
  newPath: string;
  previousLaunchPaths?: PreviousLaunchPaths;
};

export type InstallPlan = {
  adapters: ManagedAdapter[];
  legacyTools: LegacyPathNotice[];
};

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function normalizePath(path: string) {
  let current = resolve(path);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    tail.unshift(current.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...tail);
  } catch {
    return resolve(path);
  }
}

export function managedAdapters(repoRoot = defaultRepoRoot): ManagedAdapter[] {
  const root = resolve(repoRoot);
  return [
    {
      id: "codex",
      label: "Codex ACP",
      dir: resolve(root, "adapters/codex"),
      relativeDir: "adapters/codex",
      relativeCommand: "./adapters/codex/node_modules/.bin/codex-acp",
      commandPath: resolve(root, "adapters/codex/node_modules/.bin/codex-acp"),
      legacyCommandPath: resolve(root, "node_modules/.bin/codex-acp"),
    },
    {
      id: "claude",
      label: "Claude Agent ACP",
      dir: resolve(root, "adapters/claude"),
      relativeDir: "adapters/claude",
      relativeCommand: "./adapters/claude/node_modules/.bin/claude-agent-acp",
      commandPath: resolve(root, "adapters/claude/node_modules/.bin/claude-agent-acp"),
      legacyCommandPath: resolve(root, "node_modules/.bin/claude-agent-acp"),
    },
  ];
}

function sameCommandPath(candidate: string, target: string) {
  const resolvedCandidate = resolve(candidate);
  const resolvedTarget = resolve(target);
  if (resolvedCandidate === resolvedTarget) return true;
  return normalizePath(resolvedCandidate) === normalizePath(resolvedTarget);
}

function siblingAdapterPath(oldPath: string, adapter: ManagedAdapter) {
  // Preserve the caller's path spelling (e.g., symlinked repo root) so the suggested
  // previousLaunchPaths key matches what loadConfig() resolves for the updated command.
  const oldRoot = dirname(dirname(dirname(resolve(oldPath))));
  return resolve(oldRoot, adapter.relativeCommand);
}

export function planToolInstalls(config: Pick<ServiceConfig, "tools">, repoRoot = defaultRepoRoot): InstallPlan {
  const catalog = managedAdapters(repoRoot);
  const selected = new Map<ManagedAdapter["id"], ManagedAdapter>();
  const legacyTools: LegacyPathNotice[] = [];

  for (const tool of config.tools) {
    if (!isAbsolute(tool.command)) continue;
    for (const adapter of catalog) {
      if (sameCommandPath(tool.command, adapter.commandPath)) {
        selected.set(adapter.id, adapter);
        break;
      }
      if (sameCommandPath(tool.command, adapter.legacyCommandPath)) {
        const oldPath = tool.command;
        legacyTools.push({
          toolId: tool.id,
          adapter,
          oldPath,
          newPath: siblingAdapterPath(oldPath, adapter),
          ...(tool.previousLaunchPaths ? { previousLaunchPaths: tool.previousLaunchPaths } : {}),
        });
        break;
      }
    }
  }

  return { adapters: [...selected.values()], legacyTools };
}

export type CommandRunner = (adapter: ManagedAdapter) => { status: number | null; error?: Error };

export type InstallOptions = {
  configPath?: string;
  repoRoot?: string;
  runner?: CommandRunner;
  log?: (line: string) => void;
  error?: (line: string) => void;
};

function defaultRunner(adapter: ManagedAdapter) {
  const result = spawnSync("pnpm", ["--dir", adapter.dir, "install", "--frozen-lockfile"], {
    stdio: "inherit",
    env: process.env,
  });
  return { status: result.status, error: result.error };
}

function buildMigratedPreviousLaunchPaths(
  existing: PreviousLaunchPaths | undefined,
  oldPath: string,
  resolvedNewCommand: string,
): PreviousLaunchPaths {
  const direct: PreviousLaunchPathMap = { [resolvedNewCommand]: oldPath };
  if (!existing) return direct;
  const existingMaps = Array.isArray(existing) ? existing : [existing];
  const merged: PreviousLaunchPathMap[] = [direct];
  const seen = new Set<string>([JSON.stringify(Object.entries(direct).sort())]);
  for (const map of existingMaps) {
    const rewritten: PreviousLaunchPathMap = {};
    let hadCommand = false;
    for (const [key, value] of Object.entries(map as PreviousLaunchPathMap)) {
      if (key === oldPath) {
        hadCommand = true;
        if (value !== resolvedNewCommand) rewritten[resolvedNewCommand] = value;
      } else {
        rewritten[key] = value;
      }
    }
    if (!hadCommand) rewritten[resolvedNewCommand] = oldPath;
    if (!Object.keys(rewritten).length) continue;
    const digest = JSON.stringify(Object.entries(rewritten).sort());
    if (!seen.has(digest)) {
      seen.add(digest);
      merged.push(rewritten);
    }
  }
  return merged.length === 1 ? merged[0]! : merged;
}

export function installConfiguredTools(options: InstallOptions = {}): number {
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const configPath = resolve(options.configPath ?? serviceConfigPath());
  const repoRoot = options.repoRoot ?? defaultRepoRoot;

  if (!existsSync(configPath)) {
    error(`未找到工作机配置文件：${configPath}`);
    error("请先复制 windrose.example.json 为 windrose.local.json（或通过 WINDROSE_CONFIG 指定配置路径）并登记需要的工具，再重新运行 pnpm tools:install。");
    return 1;
  }

  let config: ServiceConfig;
  try {
    config = loadConfig(configPath);
  } catch (caught) {
    error(`无法解析工作机配置 ${configPath}：${caught instanceof Error ? caught.message : String(caught)}`);
    return 1;
  }

  const { adapters, legacyTools } = planToolInstalls(config, repoRoot);

  if (legacyTools.length) {
    const configDir = dirname(configPath);
    const configInRepoRoot = normalizePath(configDir) === normalizePath(repoRoot);
    error(`配置 ${configPath} 中仍在使用旧的项目根适配器路径，请先完成配置迁移：`);
    for (const notice of legacyTools) {
      const suggestedCommand = configInRepoRoot ? notice.adapter.relativeCommand : notice.newPath;
      const resolvedNewCommand = suggestedCommand.includes("/") && !isAbsolute(suggestedCommand)
        ? resolve(configDir, suggestedCommand) : resolve(suggestedCommand);
      const suggestedMappings = buildMigratedPreviousLaunchPaths(
        notice.previousLaunchPaths, notice.oldPath, resolvedNewCommand,
      );
      error(`- 工具 ${notice.toolId} (${notice.adapter.label})：`);
      error(`  1. 将 command 更新为 "${suggestedCommand}"`);
      if (notice.previousLaunchPaths) {
        error(`  2. 将 tools[].previousLaunchPaths 替换为（替换失效旧键并保留既有历史）：${JSON.stringify(suggestedMappings)}`);
      } else {
        error(`  2. 为保留历史会话，在 tools[].previousLaunchPaths 中添加映射：${JSON.stringify(suggestedMappings)}`);
      }
    }
    error("完成配置迁移后重新运行 pnpm tools:install。");
    return 1;
  }

  if (!adapters.length) {
    log(`配置 ${configPath} 未登记项目管理的 ACP 适配器，无需额外安装。`);
    return 0;
  }

  const run = options.runner ?? defaultRunner;
  for (const adapter of adapters) {
    log(`正在安装 ${adapter.label}（${adapter.relativeDir}）...`);
    const result = run(adapter);
    if (result.error || result.status !== 0) {
      const reason = result.error ? result.error.message : `退出码 ${result.status ?? "unknown"}`;
      error(`安装 ${adapter.label}（${adapter.relativeDir}）失败：${reason}。可修复环境后重新运行 pnpm tools:install 重试。`);
      return result.status && result.status > 0 ? result.status : 1;
    }
  }

  log(`已完成 ${adapters.map(adapter => adapter.label).join("、")} 的冻结安装。`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(installConfiguredTools());
}
