import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { readMemoryConfig, type MemoryConfig } from "../memory/config.ts";
import { validateMemoryKey } from "../memory/project-key.ts";
import { text } from "./request-input.ts";
import type { Project } from "./project-management.ts";
import { readRemoteWorkstationConfig, type RemoteWorkstationConfig } from "./remote-workstations.ts";
import type { ToolCommand } from "../tools/adapter.ts";

export type Tool = ToolCommand & {
  id: string;
  name: string;
  previousLaunchPaths?: Record<string, string>;
};

export type ServiceConfig = {
  port: number;
  databasePath: string;
  timeoutMs: number;
  projects: Project[];
  tools: Tool[];
  publicOrigin?: string;
  remotePort?: number;
  webRoot?: string;
  remoteWorkstations?: RemoteWorkstationConfig;
  remoteProjectManagement?: boolean;
  taskEvents?: boolean;
  pushNotifications?: boolean;
  pushVapidSubject?: string;
  pushDnsServer?: string;
  remoteToolApprovals?: boolean;
  approvalPushNotifications?: boolean;
  codexGracefulStop?: boolean;
  memory?: Partial<MemoryConfig>;
};

function previousProjectPath(value: unknown) {
  const path = text(value, "project.previousCwd");
  if (!isAbsolute(path) || resolve(path) === "/") throw new Error("project.previousCwd 必须是旧项目的绝对路径");
  return resolve(path);
}

function readPreviousLaunchPaths(input: unknown, launch: string[]) {
  if (input === undefined) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("tool.previousLaunchPaths 必须是工具启动路径映射");
  }
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([path, former]) =>
    !launch.includes(path) || !isAbsolute(path) || typeof former !== "string" ||
    !isAbsolute(former) || path === former)) {
    throw new Error("tool.previousLaunchPaths 需要明确对应当前启动命令或参数中的绝对路径及原路径");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function loadConfig(filename: string): ServiceConfig {
  const location = resolve(filename);
  const root = dirname(location);
  const raw = JSON.parse(readFileSync(location, "utf8")) as ServiceConfig;
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535 ||
      !Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > 2_147_483_647 ||
      !Array.isArray(raw.projects) || !Array.isArray(raw.tools)) {
    throw new Error("配置需要有效的 port、timeoutMs、projects 与 tools");
  }
  if (raw.pushNotifications !== undefined && typeof raw.pushNotifications !== "boolean") {
    throw new Error("pushNotifications 必须是布尔值");
  }
  if (raw.pushDnsServer !== undefined && (typeof raw.pushDnsServer !== "string" || !isIP(raw.pushDnsServer))) {
    throw new Error("pushDnsServer 必须是 DNS 服务器的 IP 地址");
  }
  if (raw.remoteProjectManagement !== undefined && typeof raw.remoteProjectManagement !== "boolean") {
    throw new Error("remoteProjectManagement 必须是布尔值");
  }
  if (raw.taskEvents !== undefined && typeof raw.taskEvents !== "boolean") {
    throw new Error("taskEvents 必须是布尔值");
  }
  for (const option of ["remoteToolApprovals", "approvalPushNotifications", "codexGracefulStop"] as const) {
    if (raw[option] !== undefined && typeof raw[option] !== "boolean") throw new Error(`${option} 必须是布尔值`);
  }
  const database = text(raw.databasePath, "databasePath");
  const projects = raw.projects.map(project => ({
    id: text(project.id, "project.id", 128),
    name: text(project.name, "project.name", 256),
    cwd: resolve(root, text(project.cwd, "project.cwd")),
    ...(project.previousCwd === undefined ? {} : { previousCwd: previousProjectPath(project.previousCwd) }),
    ...(project.previousId === undefined ? {} : { previousId: text(project.previousId, "project.previousId", 128) }),
    ...(project.memoryKey === undefined ? {} : { memoryKey: validateMemoryKey(project.memoryKey) }),
  }));
  const tools = raw.tools.map(tool => {
    const configuredCommand = text(tool.command, "tool.command");
    const command = configuredCommand.includes("/") && !isAbsolute(configuredCommand)
      ? resolve(root, configuredCommand) : configuredCommand;
    if (!Array.isArray(tool.args) || !tool.args.every(arg => typeof arg === "string")) {
      throw new Error("tool.args 必须是字符串数组");
    }
    if (tool.env !== undefined && (tool.env === null || typeof tool.env !== "object" ||
        Array.isArray(tool.env) || Object.values(tool.env).some(value => typeof value !== "string"))) {
      throw new Error("tool.env 必须是字符串映射");
    }
    return {
      id: text(tool.id, "tool.id", 128),
      name: text(tool.name, "tool.name", 256),
      command,
      args: tool.args,
      env: tool.env,
      previousLaunchPaths: readPreviousLaunchPaths(tool.previousLaunchPaths, [command, ...tool.args]),
    };
  });
  const projectIds = projects.flatMap(project => project.previousId ? [project.id, project.previousId] : [project.id]);
  const priorPaths = projects.flatMap(project => project.previousCwd ? [project.previousCwd] : []);
  if (new Set(priorPaths).size !== priorPaths.length ||
      priorPaths.some(path => projects.some(project => project.cwd === path))) {
    throw new Error("旧项目路径不能与已登记的项目路径重复");
  }
  if (new Set(projectIds).size !== projectIds.length ||
      new Set(tools.map(x => x.id)).size !== tools.length) {
    throw new Error("项目与工具 ID 各自必须唯一");
  }
  return {
    ...raw, databasePath: database === ":memory:" ? database : resolve(root, database), projects, tools,
    webRoot: raw.webRoot ? resolve(root, raw.webRoot) : undefined,
    remoteWorkstations: readRemoteWorkstationConfig(raw.remoteWorkstations, root),
    memory: readMemoryConfig(raw.memory, root),
  };
}
