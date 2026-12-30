import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { readMemoryConfig, type MemoryConfig } from "../memory/config.ts";
import { validateMemoryKey } from "../memory/project-key.ts";
import { text } from "./request-input.ts";
import { assistantProjectId } from "../assistant-id.ts";
import { readAdditionalDirectoryPaths, type Project } from "./project-management.ts";
import { readRemoteWorkstationConfig, type RemoteWorkstationConfig } from "./remote-workstations.ts";
import type { ToolCommand } from "../tools/adapter.ts";
import { allowedModeValues, isAllowedCollaborationModeValue, isAllowedDispatchMode, sessionOptionLabels, settingLimit, type DispatchSettings } from "../tools/session-settings.ts";

export const defaultReviewDiffByteLimit = 48 * 1024;
export type ReviewConfig = Pick<DispatchSettings, "modelId" | "reasoningEffort"> & {
  defaultToolId?: string;
  fallbackToolId?: string;
  diffByteLimit?: number;
  toolOverrides?: Record<string, Pick<DispatchSettings, "modelId" | "reasoningEffort" | "sessionOptions">>;
};

export type PreviousLaunchPathMap = Record<string, string>;
export type PreviousLaunchPaths = PreviousLaunchPathMap | readonly PreviousLaunchPathMap[];

export type Tool = ToolCommand & {
  id: string;
  name: string;
  previousLaunchPaths?: PreviousLaunchPaths;
  /** Permission mode applied to non-review dispatches that do not choose one. */
  defaultMode?: string;
  /** Cancel through the protocol before stopping the process. Codex, and Claude on ACP v2. */
  gracefulStop?: boolean;
};

function readDefaultMode(value: unknown, toolId: string) {
  if (value === undefined) return {};
  // Only tools with a known mode allowlist; startup then checks the same list the adapter enforces.
  const allowed = allowedModeValues(undefined, toolId);
  if (!allowed.length) throw new Error("tool.defaultMode 只能用于有内置权限模式列表的工具");
  const mode = text(value, "tool.defaultMode", settingLimit);
  if (!allowed.includes(mode)) throw new Error(`tool.defaultMode 含不允许的模式：${mode}`);
  return { defaultMode: mode };
}

function readGracefulStop(value: unknown, toolId: string) {
  if (value === undefined) return {};
  if (toolId !== "codex" && toolId !== "claude") throw new Error("tool.gracefulStop 只能用于 codex 和 claude");
  if (typeof value !== "boolean") throw new Error("tool.gracefulStop 必须是布尔值");
  return { gracefulStop: value };
}

export const defaultBackgroundWorkTimeoutMs = 3_600_000;

function readArtifactRoots(value: unknown) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || !isAbsolute(entry))) {
    throw new Error("artifactRoots 必须是绝对路径数组");
  }
  return value.map(entry => {
    const path = resolve(entry);
    if (dirname(path) === path) throw new Error("artifactRoots 不能使用文件系统根目录");
    return path;
  });
}

export type ServiceConfig = {
  port: number;
  databasePath: string;
  timeoutMs: number;
  /** How long a delivered dispatch may keep the tool running for its background work. */
  backgroundWorkTimeoutMs?: number;
  projects: Project[];
  tools: Tool[];
  publicOrigin?: string;
  remotePort?: number;
  webRoot?: string;
  remoteWorkstations?: RemoteWorkstationConfig;
  remoteStateDirectory?: string;
  remoteProjectManagement?: boolean;
  pushNotifications?: boolean;
  pushVapidSubject?: string;
  pushDnsServer?: string;
  remoteToolApprovals?: boolean;
  /** Let the local page answer tool approvals after a person confirms the grant outside the browser. */
  localToolApprovals?: boolean;
  /** Let the local page manage tool authentication (defaults to localToolApprovals when omitted). */
  localToolAuth?: boolean;
  remoteSessionRead?: boolean;
  /** Extra absolute directories whose files can be previewed as dispatch artifacts. */
  artifactRoots?: string[];
  allowPersistentToolApprovals?: boolean;
  approvalPushNotifications?: boolean;
  memory?: Partial<Omit<MemoryConfig, "dreaming">> & { dreaming?: Partial<MemoryConfig["dreaming"]> };
  personalAgent?: Partial<Omit<import("../pa/config.ts").PaConfig, "organize">> & { organize?: Partial<import("../pa/config.ts").PaConfig["organize"]> };
  review?: ReviewConfig;
};

function reviewObject(value: unknown, name: string, allowedKeys?: readonly string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
  const fields = value as Record<string, unknown>;
  const unknownKey = allowedKeys && Object.keys(fields).find(key => !allowedKeys.includes(key));
  if (unknownKey !== undefined) throw new Error(`未知审稿配置项 ${name}.${unknownKey}`);
  return fields;
}

function readReviewConfig(input: unknown, tools: Tool[]): ReviewConfig | undefined {
  if (input === undefined) return;
  const raw = reviewObject(input, "review", ["defaultToolId", "fallbackToolId", "modelId", "reasoningEffort", "diffByteLimit",
    "toolOverrides"]);
  if (raw.defaultToolId === undefined && (raw.modelId !== undefined || raw.reasoningEffort !== undefined)) {
    throw new Error("review.modelId 和 review.reasoningEffort 需要指定 review.defaultToolId");
  }
  const toolId = (value: unknown, name: string) => {
    const id = text(value, name, 128);
    if (!tools.some(tool => tool.id === id)) throw new Error(`${name} 必须对应已登记的工具`);
    return id;
  };
  const settings = (values: Record<string, unknown>, name: string) => ({
    ...(values.modelId === undefined ? {} : { modelId: text(values.modelId, `${name}.modelId`, settingLimit) }),
    ...(values.reasoningEffort === undefined ? {} : { reasoningEffort: text(values.reasoningEffort, `${name}.reasoningEffort`, settingLimit) }),
  });
  const diffByteLimit = raw.diffByteLimit === undefined ? defaultReviewDiffByteLimit : raw.diffByteLimit;
  if (typeof diffByteLimit !== "number" || !Number.isInteger(diffByteLimit) || diffByteLimit < 4096 || diffByteLimit > 98304) {
    throw new Error("review.diffByteLimit 必须为 4096 到 98304 字节的整数");
  }
  const toolOverrides = raw.toolOverrides === undefined ? undefined
    : Object.fromEntries(Object.entries(reviewObject(raw.toolOverrides, "review.toolOverrides")).map(([id, value]) => {
      const name = `review.toolOverrides.${id}`;
      toolId(id, name);
      const options = reviewObject(value, name, ["modelId", "reasoningEffort", "sessionOptions"]);
      const sessionOptions = options.sessionOptions === undefined ? undefined
        : Object.fromEntries(Object.entries(reviewObject(options.sessionOptions, `${name}.sessionOptions`)).map(([key, entry]) => {
          if (!Object.hasOwn(sessionOptionLabels, key)) throw new Error(`${name}.sessionOptions 含未知选项`);
          const parsed = text(entry, `${name}.sessionOptions.${key}`, settingLimit);
          if (key === "mode" && !isAllowedDispatchMode(parsed, id)) throw new Error(`${name}.sessionOptions.mode 含不允许的模式`);
          if (key === "collaboration_mode" && !isAllowedCollaborationModeValue(parsed)) {
            throw new Error(`${name}.sessionOptions.collaboration_mode 含不允许的模式`);
          }
          return [key, parsed];
        }));
      return [id, { ...settings(options, name), ...(sessionOptions ? { sessionOptions } : {}) }];
    }));
  return {
    ...settings(raw, "review"), diffByteLimit,
    ...(raw.defaultToolId === undefined ? {} : { defaultToolId: toolId(raw.defaultToolId, "review.defaultToolId") }),
    ...(raw.fallbackToolId === undefined ? {} : { fallbackToolId: toolId(raw.fallbackToolId, "review.fallbackToolId") }),
    ...(toolOverrides ? { toolOverrides } : {}),
  };
}

function previousProjectPath(value: unknown) {
  const path = text(value, "project.previousCwd");
  if (!isAbsolute(path) || resolve(path) === "/") throw new Error("project.previousCwd 必须是旧项目的绝对路径");
  return resolve(path);
}

function readPreviousLaunchPathMap(input: unknown, launch: string[]): PreviousLaunchPathMap {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("tool.previousLaunchPaths 必须是工具启动路径映射");
  }
  const entries = Object.entries(input);
  if (!entries.length || entries.some(([path, former]) =>
    !launch.includes(path) || !isAbsolute(path) || typeof former !== "string" ||
    !isAbsolute(former) || path === former)) {
    throw new Error("tool.previousLaunchPaths 需要明确对应当前启动命令或参数中的绝对路径及原路径");
  }
  return Object.fromEntries(entries) as PreviousLaunchPathMap;
}

function readPreviousLaunchPaths(input: unknown, launch: string[]): PreviousLaunchPaths | undefined {
  if (input === undefined) return;
  if (Array.isArray(input)) {
    if (!input.length) {
      throw new Error("tool.previousLaunchPaths 需要明确对应当前启动命令或参数中的绝对路径及原路径");
    }
    return input.map(item => readPreviousLaunchPathMap(item, launch));
  }
  return readPreviousLaunchPathMap(input, launch);
}

export function loadConfig(filename: string): ServiceConfig & { memory: MemoryConfig } {
  const location = resolve(filename);
  const root = dirname(location);
  const raw = JSON.parse(readFileSync(location, "utf8")) as ServiceConfig;
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535 ||
      !Number.isSafeInteger(raw.timeoutMs) || raw.timeoutMs < 1 || raw.timeoutMs > 2_147_483_647 ||
      !Array.isArray(raw.projects) || !Array.isArray(raw.tools)) {
    throw new Error("配置需要有效的 port、timeoutMs、projects 与 tools");
  }
  const { backgroundWorkTimeoutMs } = raw;
  if (backgroundWorkTimeoutMs !== undefined && (!Number.isSafeInteger(backgroundWorkTimeoutMs) ||
      backgroundWorkTimeoutMs < 1 || backgroundWorkTimeoutMs > 2_147_483_647)) {
    throw new Error("backgroundWorkTimeoutMs 必须是 1 至 2147483647 的整数");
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
  for (const option of ["remoteSessionRead", "remoteToolApprovals", "localToolApprovals", "localToolAuth", "allowPersistentToolApprovals", "approvalPushNotifications"] as const) {
    if (raw[option] !== undefined && typeof raw[option] !== "boolean") throw new Error(`${option} 必须是布尔值`);
  }
  for (const id of ["codex", "claude"]) {
    if (Object.hasOwn(raw, `${id}GracefulStop`)) {
      throw new Error(`${id}GracefulStop 已移除，请改为在 tools[] 的 ${id} 条目中设置 gracefulStop`);
    }
  }
  const database = text(raw.databasePath, "databasePath");
  const projects = raw.projects.map(project => ({
    id: text(project.id, "project.id", 128),
    name: text(project.name, "project.name", 256),
    cwd: resolve(root, text(project.cwd, "project.cwd")),
    ...(project.additionalDirectories === undefined ? {} : {
      additionalDirectories: readAdditionalDirectoryPaths(project.additionalDirectories, root),
    }),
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
    if (tool.acpVersion !== undefined && tool.acpVersion !== "auto" && tool.acpVersion !== 1 && tool.acpVersion !== 2) {
      throw new Error("tool.acpVersion 必须是 auto、1 或 2");
    }
    const id = text(tool.id, "tool.id", 128);
    return {
      ...(tool.acpVersion !== undefined ? { acpVersion: tool.acpVersion } : {}),
      id,
      name: text(tool.name, "tool.name", 256),
      command,
      args: tool.args,
      env: tool.env,
      previousLaunchPaths: readPreviousLaunchPaths(tool.previousLaunchPaths, [command, ...tool.args]),
      ...readDefaultMode(tool.defaultMode, id),
      ...readGracefulStop(tool.gracefulStop, id),
    };
  });
  const projectIds = projects.flatMap(project => project.previousId ? [project.id, project.previousId] : [project.id]);
  if (projectIds.includes("*")) throw new Error("项目 ID 不能使用审核名单的保留值 *");
  if (projectIds.includes(assistantProjectId)) throw new Error("项目 ID 不能使用个人助理的保留值 " + assistantProjectId);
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
    remoteStateDirectory: resolve(root, "var/remote"),
    artifactRoots: readArtifactRoots(raw.artifactRoots),
    memory: readMemoryConfig(raw.memory, root),
    review: readReviewConfig(raw.review, tools),
  };
}
