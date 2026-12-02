import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, stat as fileStat } from "node:fs/promises";
import { type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { isIP } from "node:net";
import { basename, dirname, resolve, isAbsolute } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DataUIPart, TextUIPart } from "ai";
import Fastify, { type FastifyReply, type FastifyRequest, type FastifyServerFactoryHandler } from "fastify";
import { remoteConfigOverride, serviceConfigPath } from "../config-path.ts";
import { handoffMaterialByteLimit, isSourceRange } from "../handoff.ts";
import { acquireProcessLock } from "../process-lock.ts";
import { isRemoteOrigin, loadRemoteCertificate, loadRemoteConfig, loadRemotePrivateKey, remoteHealthProof,
  validRemotePort } from "../remote-config.ts";
import { activePreviousCwd, discoverToolDirectories, listToolSessions, readToolHandshake, readToolSettings,
  runTool, ToolAbortError, toolLaunchIdentity, UnconfirmedExitError,
  type ToolActivity, type ToolCommand, type ToolFailureStage, type ToolStage } from "../tools/adapter.ts";
import { sessionOptionLabels, settingLimit, type DispatchSettings } from "../tools/session-settings.ts";
import { sessionCursorLimit } from "../tools/session-list-cursor.ts";
import { readProviderStatus, type StatusSection } from "../tools/status-providers.ts";
import type { LiveToolTelemetry, ToolTelemetry } from "../tools/telemetry.ts";
import type { ApprovalDecision } from "../tools/approval.ts";
import { toolActivityLimit } from "../tools/tool-activity.ts";
import { inputImageByteLimit, isInputImageMimeType, readInputImage } from "./input-image.ts";
import { completeProjectFiles } from "./project-files.ts";
import { projectAvailability, projectDirectoryPresentation, ProjectCatalog, type Project } from "./project-management.ts";
import { createBrowserPushTransport, createPushService, readPushSubscription, type PushTransport } from "./push-service.ts";
import { pwaShareTarget, registerPwa } from "./pwa.ts";
import { isLocalWorkstationRoute, isRemoteWorkstationCredentialFile, isRemoteWorkstationCredentialPath, localWorkstationImagePath,
  readRemoteWorkstationConfig, registerRemoteWorkstations, type RemoteWorkstationConfig } from "./remote-workstations.ts";
import { forkSessionScope, forkUnknownMessage, readOverviewQuery, RequestError, Store, taskBodiesLimit,
  type HandoffMaterialSelection, type ToolPreferences } from "./store.ts";
import { HistoryReader } from "./task-history-reader.ts";
import { readHistoryQuery } from "./task-history.ts";
import { createTaskEventStreams } from "./task-event-stream.ts";
import { createDispatchApproval } from "./dispatch-approvals.ts";

type Tool = ToolCommand & {
  id: string;
  name: string;
  previousLaunchPaths?: Record<string, string>;
};
const livePreviewLimit = 24 * 1024;
const livePartLimit = 128;
const maxConcurrentExecutions = 4;
const candidateSweepMs = 60 * 60_000;
const failureStages: readonly ToolFailureStage[] = ["starting", "creating_session", "resuming_session",
  "configuring_session", "running", "finishing"];
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type LivePart = (TextUIPart & { id: string; messageId: string }) |
  (DataUIPart<{ activity: Omit<ToolActivity, "id"> }> & { id: string });

type LiveDispatch = {
  taskId: string;
  assignmentId: string;
  stage: ToolStage;
  startedAt: string;
  revision: number;
  partsRevision: number;
  truncated: boolean;
  preview: string;
  activity?: ToolActivity;
  telemetry?: LiveToolTelemetry;
  session?: { projectId: string; toolId: string; scope: string; id: string };
  stopController?: AbortController;
  gracefulStopController?: AbortController;
  stopRequested?: true;
  approval?: ReturnType<typeof createDispatchApproval> & { projectId: string; toolId: string; objective: string };
  bytes: number;
  pendingSurrogate: string;
  pendingMessageId?: string;
  parts: LivePart[];
  activitiesTruncated?: true;
};

function appendLiveText(live: LiveDispatch, text: string, upstreamMessageId?: string | null) {
  if (!text || live.truncated) return;
  const requestedId = upstreamMessageId ? `acp:${upstreamMessageId}` : undefined;
  if (live.pendingSurrogate && live.pendingMessageId !== requestedId) {
    const pendingId = live.pendingMessageId;
    live.pendingSurrogate = "";
    appendLiveText(live, "�", pendingId?.slice(4));
    if (live.truncated) return;
  }
  const combined = live.pendingSurrogate + text;
  const last = combined.charCodeAt(combined.length - 1);
  live.pendingSurrogate = last >= 0xd800 && last <= 0xdbff ? combined.slice(-1) : "";
  live.pendingMessageId = requestedId;
  const end = combined.length - live.pendingSurrogate.length;
  const remaining = livePreviewLimit - live.bytes;
  let part = combined.slice(0, Math.min(end, remaining + 1));
  let bytes = Buffer.byteLength(part);
  if (bytes > remaining) {
    let chars = 0;
    bytes = 0;
    for (const char of part) {
      const size = Buffer.byteLength(char);
      if (bytes + size > remaining) break;
      chars += char.length;
      bytes += size;
    }
    part = part.slice(0, chars);
  }
  live.truncated = part.length < end;
  if (!part && !live.truncated) return;
  const lastPart = live.parts.at(-1);
  const messageId = requestedId ?? (lastPart?.type === "text" && lastPart.messageId.startsWith("local:")
    ? lastPart.messageId : `local:${live.parts.length}`);
  const merge = lastPart?.type === "text" && lastPart.messageId === messageId;
  if (!merge && live.parts.length >= livePartLimit) {
    live.truncated = true;
    live.revision++;
    return;
  }
  const content = live.truncated ? Buffer.from(part).toString("utf8") : part.toWellFormed();
  live.preview += content;
  if (content) {
    if (merge) live.parts[live.parts.length - 1] = { ...lastPart, text: lastPart.text + content };
    else live.parts.push({ type: "text", id: `text:${live.parts.length}`, messageId, text: content });
    live.partsRevision++;
  }
  live.bytes += bytes;
  live.revision++;
}

function appendLiveActivity(live: LiveDispatch, { id, ...activity }: ToolActivity) {
  live.activity = activity;
  const partId = id ? `tool:acp:${id}` : `tool:local:${live.parts.length}`;
  const index = live.parts.findIndex(part => part.id === partId);
  const part: LivePart = { type: "data-activity", id: partId, data: activity };
  if (index !== -1) {
    live.parts[index] = part;
    live.partsRevision++;
  } else if (live.parts.length < livePartLimit && live.parts.filter(item => item.type === "data-activity").length < toolActivityLimit) {
    live.parts.push(part);
    live.partsRevision++;
  } else {
    live.activitiesTruncated = true;
  }
  live.revision++;
}

type LiveProjection = "legacy" | "parts";

function liveSnapshot(current: LiveDispatch, serverTime: string, projection: LiveProjection, knownRevision?: unknown,
  includeApproval = false) {
  const { assignmentId, stage, startedAt, revision, partsRevision, truncated, preview, parts, activity, telemetry,
    stopRequested, activitiesTruncated } = current;
  const legacy = projection === "legacy";
  const unchanged = knownRevision === (legacy ? revision : partsRevision);
  return {
    assignmentId, stage, startedAt, revision, truncated, serverTime,
    ...(legacy ? {} : { partsRevision }),
    ...(activity ? { activity } : {}),
    ...(activitiesTruncated ? { activitiesTruncated } : {}),
    ...(telemetry ? { telemetry } : {}),
    ...(stopRequested ? { stopRequested } : {}),
    ...(includeApproval && current.approval?.active() ? { approval: current.approval.notice } : {}),
    ...(unchanged ? {} : legacy ? { preview } : { parts: parts.slice() }),
  };
}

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
};

type ToolStatusSnapshot = { checkedAt: string; sections: StatusSection[]; imagePrompt?: boolean; imagePromptExpiresAt?: number };
type HandshakeSnapshot = {
  section: StatusSection; imagePrompt?: boolean; sessionList?: boolean; sessionFork?: boolean; sessionResume?: boolean;
};
const toolStatusTtlMs = 60_000;
type ToolSettingsSnapshot = Awaited<ReturnType<typeof readToolSettings>>;
const toolSettingsTtlMs = 60_000;
const toolSettingsMaxAgeMs = 5 * 60_000;
const maxConcurrentSettingsProbes = 4;
const toolSnapshotCacheLimit = 64;
const imageUploadPath = "/api/projects/:id/input-images";
const projectManagementPath = "/api/project-management";

function cacheToolSnapshot<T>(snapshots: Map<string, T>, key: string, snapshot: T) {
  snapshots.delete(key);
  if (snapshots.size >= toolSnapshotCacheLimit) {
    const oldest = snapshots.keys().next();
    if (!oldest.done) snapshots.delete(oldest.value);
  }
  snapshots.set(key, snapshot);
}

function text(value: unknown, name: string, limit = 64_000) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new RequestError(400, `无效的 ${name}`);
  }
  return value;
}

function readCollectDiffs(value: unknown, toolId: string) {
  if (value === undefined || value === false) return undefined;
  if (value === true && toolId === "codex") return true;
  throw new RequestError(400, "仅支持为 Codex 派发启用差异片段采集");
}

function readHandoffMaterial(value: unknown): HandoffMaterialSelection {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "无效的交接材料");
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["text", "candidateIds", "includeTests", "inherit", "reuseFromAssignmentId"].includes(key)) ||
    (input.inherit !== undefined && typeof input.inherit !== "boolean") ||
    (input.includeTests !== undefined && typeof input.includeTests !== "boolean")) {
    throw new RequestError(400, "无效的交接材料");
  }
  const manualText = input.text === undefined ? undefined : text(input.text, "material.text", handoffMaterialByteLimit);
  if (manualText && (!manualText.isWellFormed() || Buffer.byteLength(manualText) > handoffMaterialByteLimit)) {
    throw new RequestError(400, "固定材料需要有效的 UTF-8 文本且不超过 32 KiB");
  }
  let candidateIds: string[] | undefined;
  if (input.candidateIds !== undefined) {
    if (!Array.isArray(input.candidateIds) || !input.candidateIds.length || input.candidateIds.length > 16) {
      throw new RequestError(400, "无效的差异片段选择");
    }
    candidateIds = input.candidateIds.map(id => text(id, "material.candidateIds", 128));
    if (new Set(candidateIds).size !== candidateIds.length) throw new RequestError(400, "差异片段不能重复选择");
  }
  const reuseFromAssignmentId = input.reuseFromAssignmentId === undefined ? undefined :
    text(input.reuseFromAssignmentId, "material.reuseFromAssignmentId", 128);
  const inherit = input.inherit === true;
  const includeTests = input.includeTests === true;
  if ((inherit && reuseFromAssignmentId) || ((inherit || reuseFromAssignmentId) && (manualText || candidateIds || includeTests)) ||
    (manualText && candidateIds) || (!inherit && !reuseFromAssignmentId && !manualText && !candidateIds && !includeTests)) {
    throw new RequestError(400, "请选择一个有效的固定材料来源");
  }
  return {
    ...(manualText ? { text: manualText } : {}), ...(candidateIds ? { candidateIds } : {}),
    ...(includeTests ? { includeTests: true } : {}), ...(inherit ? { inherit: true } : {}),
    ...(reuseFromAssignmentId ? { reuseFromAssignmentId } : {}),
  };
}

function readSettings(input: Record<string, unknown>): DispatchSettings {
  const settings: DispatchSettings = {};
  if (input.modelId != null) settings.modelId = text(input.modelId, "modelId", settingLimit);
  if (input.expectedSessionModelId != null) {
    settings.expectedSessionModelId = text(input.expectedSessionModelId, "expectedSessionModelId", settingLimit);
  }
  if (input.reasoningEffort != null) {
    settings.reasoningEffort = text(input.reasoningEffort, "reasoningEffort", settingLimit);
  }
  if (input.sessionOptions != null) {
    const raw = input.sessionOptions;
    if (typeof raw !== "object" || Array.isArray(raw)) throw new RequestError(400, "无效的 sessionOptions");
    if (Object.keys(raw).some(key => !Object.hasOwn(sessionOptionLabels, key))) {
      throw new RequestError(400, "未知的会话选项");
    }
    const selected: Record<string, string> = {};
    for (const key of Object.keys(sessionOptionLabels)) {
      if (Object.hasOwn(raw, key)) {
        selected[key] = text((raw as Record<string, unknown>)[key], "sessionOptions." + key, settingLimit);
      }
    }
    if (Object.keys(selected).length) settings.sessionOptions = selected;
  }
  return settings;
}

function readPreferences(input: Record<string, unknown>): ToolPreferences {
  if (input.sessionOptions != null) throw new RequestError(400, "额外会话选项请随派发设置");
  const { modelId, reasoningEffort } = readSettings(input);
  const timeoutMs = input.timeoutMs ?? undefined;
  if (timeoutMs !== undefined &&
      (typeof timeoutMs !== "number" || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647)) {
    throw new RequestError(400, "无效的 timeoutMs");
  }
  return { modelId, reasoningEffort, timeoutMs: timeoutMs as number | undefined };
}

function body(request: FastifyRequest) {
  const value = request.body;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "需要 JSON 对象");
  }
  return value as Record<string, unknown>;
}

function available(tool: Tool) {
  const { command } = tool;
  const candidates = command.includes("/") ? [command] : (tool.env?.PATH ?? process.env.PATH ?? "").split(":")
    .filter(Boolean).map(path => resolve(path, command));
  return candidates.some(path => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

function sessionDirectory(project: Project) {
  let cwd: string;
  try { cwd = realpathSync(project.cwd); } catch { throw new RequestError(400, "项目目录不可用"); }
  return { cwd, previousCwd: activePreviousCwd(cwd, project.previousCwd) };
}

function sessionScopes(project: Project, tool: Tool, { cwd, previousCwd } = sessionDirectory(project)) {
  const scopeFor = (directory: string, command: string, args: string[]) =>
    createHash("sha256").update(JSON.stringify([directory, ...toolLaunchIdentity({ ...tool, command, args })])).digest("hex");
  const scope = scopeFor(cwd, tool.command, tool.args);
  if ((project.previousCwd && !previousCwd) || (!previousCwd && !tool.previousLaunchPaths)) return { scope };
  const formerPath = (value: string) => {
    const paths = tool.previousLaunchPaths;
    return paths && Object.hasOwn(paths, value) ? paths[value]! : value;
  };
  const previousScope = scopeFor(previousCwd ?? cwd, formerPath(tool.command), tool.args.map(formerPath));
  return { scope, previousScope };
}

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
  };
}

function resolveDatabasePath(path: string) {
  if (path === ":memory:") return path;
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  if (!lstatSync(path, { throwIfNoEntry: false })) return resolve(realpathSync(directory), basename(path));
  const realPath = realpathSync(path);
  const info = statSync(realPath);
  if (!info.isFile()) throw new Error("任务数据库必须是普通文件");
  if (info.nlink > 1) throw new Error("数据库文件不得通过多个硬链接打开");
  return realPath;
}

function warnRemoteDisabled(reason: string) {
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

function remoteEndpoint(config: ServiceConfig, proxySecret: string | undefined) {
  if (config.publicOrigin === undefined && config.remotePort === undefined) return undefined;
  const port = config.remotePort === undefined ? 4318 : config.remotePort;
  if (!isRemoteOrigin(config.publicOrigin)) {
    warnRemoteDisabled("publicOrigin 需要有效的 HTTPS 来源");
  } else if (!proxySecret || !/^[!-~]+$/.test(proxySecret)) {
    warnRemoteDisabled("WINDROSE_PROXY_SECRET 缺失或格式无效");
  } else if (!validRemotePort(port) || port === config.port) {
    warnRemoteDisabled("remotePort 必须是与本机端口不同的有效端口");
  } else {
    return { origin: config.publicOrigin, port, secret: Buffer.from(proxySecret) };
  }
}

function pushSubject(config: ServiceConfig, remoteOrigin: string | undefined) {
  if (config.pushNotifications === false) return;
  const value = config.pushVapidSubject;
  if (value === undefined) return remoteOrigin?.startsWith("https:") ? remoteOrigin : undefined;
  if (typeof value === "string" && !/[\s\x00-\x1f\x7f\\]/u.test(value)) {
    const url = URL.parse(value);
    if (url && !url.search && !url.hash) {
      if (url.protocol === "https:" && /^https:\/\/[^/]/i.test(value) && !url.username && !url.password) return value;
      if (url.protocol === "mailto:" && /^[^@/?#,]+@[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(url.pathname)) return value;
    }
  }
  console.warn("已暂停推送通知，pushVapidSubject 需要无凭据的 HTTPS URL 或 mailto 地址");
}

function isBusy(error: unknown) {
  const sqlite = error as { code?: string; errcode?: number } | null;
  return sqlite?.code === "ERR_SQLITE_ERROR" && sqlite.errcode !== undefined &&
    (sqlite.errcode & 0xff) === 5;
}

async function retryBusy<T>(action: () => T): Promise<T> {
  const backoffs = [50, 150, 300];
  for (const backoff of backoffs) {
    try { return action(); } catch (error) { if (!isBusy(error)) throw error; }
    await delay(backoff);
  }
  return action();
}

function imageUploadLimiter() {
  let active = false;
  return (reply: FastifyReply) => {
    if (active) {
      reply.header("Connection", "close");
      throw new RequestError(409, "正在接收另一张截图，请稍后重试");
    }
    active = true;
    reply.raw.once("close", () => { active = false; });
  };
}

export function createApp(config: ServiceConfig, options: {
  dev?: {
    databasePath: string;
    indexPath: string;
    transformIndex: (url: string, html: string) => Promise<string>;
    createServer: (
      handler: FastifyServerFactoryHandler,
      isPrivateFile: (filename: string) => Promise<boolean>,
    ) => Server;
  };
  proxySecret?: string;
  remoteTls?: { certPath: string; keyPath: string };
  execute?: typeof runTool;
  readHandshake?: typeof readToolHandshake;
  sendPush?: PushTransport;
  onFatal?: () => void;
  onAvailable?: (remoteListening: boolean) => void;
  onRemoteDisabled?: () => void;
} = {}) {
  const dev = options.dev;
  const databasePath = resolveDatabasePath(dev?.databasePath ?? config.databasePath);
  const databaseFiles = new Set([databasePath, config.databasePath].filter(path => path !== ":memory:")
    .flatMap(path => ["", "-wal", "-shm", "-journal"].map(suffix => path + suffix)));
  async function isPrivateWebFile(filename: string, metadata?: Awaited<ReturnType<typeof fileStat>>) {
    if (databaseFiles.has(resolve(filename)) ||
        await isRemoteWorkstationCredentialFile(config.remoteWorkstations, filename, metadata)) return true;
    try {
      const candidate = metadata ?? await fileStat(filename);
      for (const path of databaseFiles) {
        const database = await fileStat(path).catch(() => null);
        if (database?.dev === candidate.dev && database.ino === candidate.ino) return true;
      }
    } catch {
      // Missing files are handled by the static route.
    }
    return false;
  }

  const remote = remoteEndpoint(config, options.proxySecret);
  const app = Fastify({
    bodyLimit: 512 * 1024,
    serverFactory: dev && (handler => dev.createServer(handler, isPrivateWebFile)),
  });
  const remoteRequests = new WeakSet<IncomingMessage>();
  let remoteListener: ReturnType<typeof createHttpsServer> | undefined;
  if (remote) {
    try {
      if (!options.remoteTls) throw new Error("远程 TLS 证书和私钥必须配对配置");
      remoteListener = createHttpsServer({
        cert: loadRemoteCertificate(options.remoteTls.certPath),
        key: loadRemotePrivateKey(options.remoteTls.keyPath),
        keepAliveTimeout: app.server.keepAliveTimeout,
        handshakeTimeout: 10_000,
      }, (request, response) => {
        remoteRequests.add(request);
        app.routing(request, response);
      });
    } catch {
      warnRemoteDisabled("TLS 证书或私钥缺失、无效或不匹配");
    }
  }
  const remoteStartup = remoteListener ? new AbortController() : undefined;
  const pushTransport = options.sendPush ?? createBrowserPushTransport(config.pushDnsServer);
  // Reserve the task database before running migrations or recovery, even when another port is used.
  const releaseDatabase = databasePath === ":memory:" ? undefined :
    acquireProcessLock(`${databasePath}.service-lock`, "同一数据库已有 Windrose 实例");
  let openedStore: Store | undefined;
  let projects: ProjectCatalog;
  let history: HistoryReader | null;
  const vapidSubject = pushSubject(config, remote?.origin);
  try {
    openedStore = new Store(databasePath, vapidSubject !== undefined);
    projects = new ProjectCatalog(config.projects, openedStore);
    history = databasePath === ":memory:" ? null : new HistoryReader(databasePath);
  } catch (error) {
    try { openedStore?.close(); } finally { releaseDatabase?.(); }
    throw error;
  }
  const store = openedStore;
  const approvalEnabled = Boolean(remoteListener && config.remoteToolApprovals === true);
  const push = createPushService(store.push, vapidSubject, pushTransport,
    approvalEnabled && config.approvalPushNotifications === true);
  const execute = options.execute ?? runTool;
  const settingsProbes = new Map<string, ReturnType<typeof readToolSettings>>();
  const settingsSnapshots = new Map<string, { checkedAt: number; snapshot: ToolSettingsSnapshot }>();
  const sessionListProbes = new Map<string, ReturnType<typeof listToolSessions>>();
  const directoryProbes = new Map<string, ReturnType<typeof discoverToolDirectories>>();
  const discoveryCwd = process.cwd();
  let closing = false;
  let recovered = false;
  let wakeRequested = false;
  const reserveDirectImageUpload = imageUploadLimiter();
  const live = new Map<string, LiveDispatch>();
  const taskEvents = config.taskEvents === true ? createTaskEventStreams() : undefined;
  const eventTimers = new Map<string, NodeJS.Timeout>();
  const eventResumeRevisions = new Map<string, { checkedAt: number; revision: string }>();
  const executions = new Set<Promise<void>>();
  let scheduler: Promise<void> | undefined;
  let closingRemote: Promise<void> | undefined;
  const statusProbes = new Map<string, Promise<ToolStatusSnapshot>>();
  const handshakeSnapshots = new Map<string, { expiresAt: number; snapshot: HandshakeSnapshot }>();
  const resumeCapabilities = new Map<string, { supported: boolean; expiresAt: number; retryAt: number }>();
  const handshakeProbes = new Map<string, Promise<HandshakeSnapshot>>();
  let candidateSweep: NodeJS.Timeout | undefined;

  const handshakeKey = (toolId: string, cwd: string, projectId?: string) => JSON.stringify([toolId, projectId, cwd]);

  function toolHandshake(tool: Tool, cwd: string, projectId?: string, refresh = false): Promise<HandshakeSnapshot> {
    const key = handshakeKey(tool.id, cwd, projectId);
    const ongoing = handshakeProbes.get(key);
    if (ongoing) return ongoing;
    const cached = handshakeSnapshots.get(key);
    if (!refresh && cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.snapshot);
    const handshake: StatusSection = { title: "工具握手", source: "ACP initialize", state: "unavailable", metrics: [] };
    const failed = (): HandshakeSnapshot => ({
      section: { ...handshake, state: "failed", checkedAt: new Date().toISOString() },
    });
    if (handshakeProbes.size >= 4) return Promise.resolve(failed());
    const probe = (options.readHandshake ?? readToolHandshake)(tool, { cwd, timeoutMs: Math.min(config.timeoutMs, 8000) }).then(result => {
      const now = Date.now();
      const snapshot: HandshakeSnapshot = {
        imagePrompt: result.imagePrompt, sessionFork: result.sessionFork, sessionResume: result.sessionResume,
        sessionList: result.sessionList,
        section: { ...handshake, state: "available", checkedAt: new Date(now).toISOString(), metrics: [
          ...(result.version ? [{ label: "适配器版本", value: result.version }] : []),
          { label: "ACP 版本", value: String(result.protocolVersion) },
          { label: "认证入口数", value: String(result.authMethods) },
          { label: "会话列表", value: result.sessionList ? "支持" : "未声明" },
          { label: "会话恢复", value: result.sessionResume ? "支持" : "未声明" },
          { label: "会话关闭", value: result.sessionClose ? "支持" : "未声明" },
          { label: "会话分叉", value: result.sessionFork ? "支持" : "未声明" },
          { label: "图像输入", value: result.imagePrompt ? "支持" : "未声明" },
        ] },
      };
      cacheToolSnapshot(handshakeSnapshots, key, { expiresAt: now + toolStatusTtlMs, snapshot });
      cacheToolSnapshot(resumeCapabilities, key, {
        supported: result.sessionResume, expiresAt: now + toolStatusTtlMs, retryAt: now + toolStatusTtlMs,
      });
      return snapshot;
    }, () => {
      handshakeSnapshots.delete(key);
      return failed();
    }).finally(() => handshakeProbes.delete(key));
    handshakeProbes.set(key, probe);
    return probe;
  }

  function stopAfterFatalError(message: string, error: unknown) {
    if (closing) return;
    closing = true;
    console.error(message, error);
    options.onFatal?.();
    void app.close().catch(closeError => console.error("关闭工作机服务失败", closeError));
  }

  function stopAfterStorageFailure(error: unknown) {
    stopAfterFatalError("工作机存储不可用，服务将退出", error);
  }

  function closeRemote() {
    const listener = remoteListener;
    if (listener) closingRemote ??= new Promise(resolve => { listener.close(() => resolve()); });
  }

  function disableRemote(error: unknown) {
    if (closing || closingRemote) return;
    const reason = (error as NodeJS.ErrnoException)?.code === "EADDRINUSE" ? "远程端口已占用" : "远程端口无法监听";
    warnRemoteDisabled(reason);
    closeRemote();
    for (const current of live.values()) current.approval?.settle("cancel");
    if (recovered) options.onRemoteDisabled?.();
  }
  remoteListener?.on("error", disableRemote);

  function taskLiveSnapshots(taskId: string, serverTime: string, projection: LiveProjection,
    known: Record<string, unknown> = {}, includeApproval = false) {
    return Array.from(live.values())
      .filter(current => current.taskId === taskId)
      .map(current => liveSnapshot(current, serverTime, projection, known[current.assignmentId], includeApproval));
  }

  const approvalEventKey = (taskId: string) => `approvals:${taskId}`;

  function taskEventSnapshot(taskId: string, terminal?: LiveDispatch, includeApproval = false) {
    const state = store.taskStatus(taskId);
    const now = Date.now();
    let access = eventResumeRevisions.get(state.projectId);
    if (!access || now - access.checkedAt >= 1500) {
      access = { checkedAt: now, revision: taskResumeAccess(state.projectId).resumeRevision };
      cacheToolSnapshot(eventResumeRevisions, state.projectId, access);
    }
    const serverTime = new Date(now).toISOString();
    return {
      type: "snapshot", version: state.version, active: state.active,
      resumeRevision: access.revision,
      liveAssignments: taskLiveSnapshots(taskId, serverTime, "parts", undefined, includeApproval),
      ...(terminal ? { terminalAssignments: [liveSnapshot(terminal, serverTime, "parts")] } : {}),
    };
  }

  function notifyTaskEvent(taskId: string, terminal?: LiveDispatch) {
    const protectedKey = approvalEventKey(taskId);
    if (closing || !taskEvents || (!taskEvents.hasSubscribers(taskId) && !taskEvents.hasSubscribers(protectedKey))) return;
    function publish() {
      try {
        const end = { terminal: terminal !== undefined };
        if (taskEvents?.hasSubscribers(taskId)) taskEvents.publish(taskId, taskEventSnapshot(taskId, terminal), end);
        if (taskEvents?.hasSubscribers(protectedKey)) {
          taskEvents.publish(protectedKey, taskEventSnapshot(taskId, terminal, true), end);
        }
      } catch (error) {
        app.log.warn({ err: error, taskId }, "无法读取任务实时快照");
      }
    }
    const queued = eventTimers.get(taskId);
    if (terminal) {
      clearTimeout(queued);
      eventTimers.delete(taskId);
      publish();
    } else if (!queued) {
      eventTimers.set(taskId, setTimeout(() => {
        eventTimers.delete(taskId);
        publish();
      }, 80).unref());
    }
  }

  async function executeAssignment(assignment: NonNullable<ReturnType<Store["claim"]>>) {
    const { assignmentId } = assignment;
    const stopController = new AbortController();
    const current: LiveDispatch = {
      taskId: assignment.taskId, assignmentId, stage: "starting", startedAt: assignment.startedAt!,
      revision: 0, partsRevision: 0, truncated: false, preview: "", bytes: 0, pendingSurrogate: "", parts: [], stopController,
    };
    live.set(assignmentId, current);
    const notify = () => notifyTaskEvent(assignment.taskId);
    const reportChange = () => { current.revision++; notify(); };
    notify();
    let accepting = true;
    let result: Awaited<ReturnType<typeof runTool>>;
    let scope: string;
    let telemetry: ToolTelemetry | undefined;
    let collectDiffs = false;
    let unresolvedFork = false;
    let resumeConflict = false;
    function recordCheckpoint(checkpoint: Parameters<Store["recordExecutionCheckpoint"]>[1]) {
      if (!accepting) return;
      try {
        store.recordExecutionCheckpoint(assignmentId, checkpoint);
      } catch (error) {
        app.log.warn({ err: error, assignmentId }, "无法记录派发诊断");
      }
    }
    try {
      const task = store.task(assignment.taskId);
      const project = projects.requireActive(task.projectId);
      const tool = config.tools.find(tool => tool.id === assignment.toolId);
      if (!tool) throw new Error("工作机配置中已找不到本次派发所需的工具");
      if (tool.id === "codex" && config.codexGracefulStop === true && execute === runTool) {
        current.gracefulStopController = new AbortController();
      }
      const scopes = sessionScopes(project, tool);
      scope = scopes.scope;
      const session = store.assignmentSession(assignmentId);
      const { timeoutMs, collectDiffs: requestedDiffs, ...settings } = store.assignmentSettings(assignmentId) ?? {};
      collectDiffs = requestedDiffs === true && tool.id === "codex";
      const forkRoot = session?.forkFromAssignmentId;
      const requestedScope = forkRoot ? forkSessionScope(scope) : scope;
      const requestedPreviousScope = forkRoot && scopes.previousScope
        ? forkSessionScope(scopes.previousScope) : scopes.previousScope;
      if (session && session.scope !== requestedScope && session.scope !== requestedPreviousScope) {
        throw new Error("会话所属的项目目录或工具配置已变更");
      }
      if (forkRoot && tool.id !== "codex") throw new Error("此工具尚未开放复制会话历史");
      const attempt = forkRoot ? store.forkAttempt(forkRoot) : undefined;
      if (attempt && !attempt.branchSessionId) throw new Error(forkUnknownMessage);
      const fork = forkRoot && !attempt ? {
        onRequest: () => {
          store.beginFork(forkRoot, assignmentId);
          unresolvedFork = true;
        },
        onCreated: (branchSessionId: string) => {
          store.recordFork(forkRoot, assignmentId, branchSessionId);
          unresolvedFork = false;
          schedule();
        },
      } : undefined;
      const requestedSessionId = attempt?.branchSessionId ?? session?.requestedSessionId;
      const markLiveSession = (id: string) => { current.session = { projectId: project.id, toolId: tool.id, scope, id }; };
      if (requestedSessionId && !fork) markLiveSession(requestedSessionId);
      const resume = session && requestedSessionId ? {
        sessionId: requestedSessionId,
        previouslyDelivered: Boolean(forkRoot ? session.forkDeliveredFromAssignmentId : session.resumeFromAssignmentId) &&
          !attempt?.branchSessionId,
        requireListed: Boolean(forkRoot) || !session.resumeFromAssignmentId ||
          !store.hasLocallyStartedSession(task.taskId, tool.id, requestedSessionId,
            session.resumeFromAssignmentId, scopes),
      } : undefined;
      const image = store.assignmentImage(assignmentId);
      result = await execute(tool, {
        cwd: project.cwd, previousCwd: project.previousCwd,
        prompt: resume ? assignment.instruction : store.prompt(assignment, task.objective),
        resume,
        ...(fork ? { fork } : {}),
        timeoutMs: timeoutMs ?? config.timeoutMs,
        unlimitedExecution: true,
        signal: stopController.signal,
        gracefulStopSignal: current.gracefulStopController?.signal,
        settings,
        ...(collectDiffs ? { collectDiffs: true } : {}),
        ...(image ? { image } : {}),
        onSpawn: pid => {
          store.setPid(assignmentId, pid);
          recordCheckpoint({ stage: "starting" });
        },
        onSession: sessionId => {
          store.setExecutionSession(assignmentId, sessionId, scope);
          markLiveSession(sessionId);
          notify();
        },
        onReady: () => { store.setRunning(assignmentId); notify(); },
        onPromptAttempt: () => store.recordExecutionCheckpoint(assignmentId, { stage: "running", promptAttempted: true }),
        onPromptTerminal: stopReason => {
          current.approval?.settle("cancel");
          recordCheckpoint({ stage: "finishing", stopReason });
        },
        onApproval: approvalEnabled && tool.id === "codex" ? (details, signal) => {
          if (!accepting || closing || closingRemote || current.stopRequested || signal.aborted || current.approval) {
            return Promise.resolve("cancel");
          }
          const approval = createDispatchApproval(details, signal, () => {
            current.approval = undefined;
            push.cancelApproval(approval.notice.requestId);
            reportChange();
          });
          current.approval = { ...approval, projectId: project.id, toolId: tool.id, objective: task.objective.slice(0, 240).toWellFormed() };
          reportChange();
          push.queueApproval({ requestId: approval.notice.requestId, assignmentId, taskId: assignment.taskId,
            expiresAt: approval.expiresAt }, approval.active);
          return approval.promise;
        } : undefined,
        onStage: stage => {
          if (accepting && current.stage !== stage) {
            current.stage = stage;
            if (stage === "creating_session" || stage === "resuming_session") {
              recordCheckpoint({ stage });
            }
            reportChange();
          }
        },
        onVisibleText: (chunk, messageId) => {
          if (!accepting) return;
          const revision = current.revision;
          appendLiveText(current, chunk, messageId);
          if (current.revision !== revision) notify();
        },
        onActivity: activity => { if (accepting) { appendLiveActivity(current, activity); notify(); } },
        onActivitiesTruncated: () => {
          if (!accepting || current.activitiesTruncated) return;
          current.activitiesTruncated = true;
          reportChange();
        },
        onLiveTelemetry: sample => { if (accepting) { current.telemetry = sample; reportChange(); } },
        onTelemetry: sample => { telemetry = sample; },
        onResumeFailure: diagnostic => {
          resumeConflict = diagnostic.kind === "thread_active_writer" &&
            (diagnostic.method === "session/resume" || diagnostic.method === "session/load");
          console.warn(JSON.stringify({ event: "acp_resume_failed", at: new Date().toISOString(), assignmentId, ...diagnostic }));
        },
      });
    } catch (error) {
      accepting = false;
      current.approval?.settle("cancel");
      current.stopController = undefined;
      const failure = error as { mayStillBeRunning?: boolean; requiresCheck?: boolean; stage?: ToolFailureStage } | null;
      const unconfirmed = Boolean(failure?.mayStillBeRunning || failure?.requiresCheck);
      const failureStage = failure?.stage && failureStages.includes(failure.stage) ? failure.stage : undefined;
      const stopped = (current.stopRequested || stopController.signal.aborted) &&
        (error instanceof ToolAbortError || (error instanceof Error && error.name === "AbortError"));
      let message = error instanceof Error ? error.message : "工具执行失败";
      if (stopped) {
        message = current.stopRequested ? "已手动停止执行" : "工作机关闭时已停止执行";
        if (unconfirmed) message += "，请核对本轮操作";
      } else if (current.stopRequested && unconfirmed) {
        message = `已请求停止执行，${message}`;
      }
      if (unresolvedFork) message = error instanceof UnconfirmedExitError
        ? `${error.message}。${forkUnknownMessage}` : forkUnknownMessage;
      await retryBusy(() => {
        store.fail(assignmentId, message.slice(0, 4_096), unconfirmed, telemetry, failureStage,
          stopped ? "interrupted" : "failed", resumeConflict);
        live.delete(assignmentId);
      });
      notifyTaskEvent(assignment.taskId, current);
      push.wake();
      return;
    }
    accepting = false;
    current.approval?.settle("cancel");
    current.stopController = undefined;
    const session = result.sessionId ? { id: result.sessionId, scope } : undefined;
    await retryBusy(() => {
      store.succeed(assignmentId, result.text, session, telemetry, result.deliveryEvidence, result.messageBoundaries,
        collectDiffs ? result.diffCandidates : undefined);
      live.delete(assignmentId);
    });
    notifyTaskEvent(assignment.taskId, current);
    push.wake();
  }

  async function drain() {
    while (!closing && executions.size < maxConcurrentExecutions) {
      const assignment = await retryBusy(() => closing ? undefined : store.claim());
      if (!assignment || closing) return;
      const execution = executeAssignment(assignment).catch(stopAfterStorageFailure).finally(() => {
        executions.delete(execution);
        schedule();
      });
      executions.add(execution);
    }
  }

  function schedule() {
    if (closing) return;
    wakeRequested = true;
    if (scheduler) return;
    scheduler = Promise.resolve().then(() => {
      wakeRequested = false;
      return drain();
    }).catch(stopAfterStorageFailure).finally(() => {
      scheduler = undefined;
      if (wakeRequested) schedule();
    });
  }

  app.addHook("onRequest", async (request, reply) => {
    const throughRemote = remoteRequests.has(request.raw);
    const route = request.routeOptions.url;
    const localWorkstation = isLocalWorkstationRoute(route);
    const nativePush = route === "/api/push" || route?.startsWith("/api/push/");
    if (localWorkstation || route?.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    if (localWorkstation) {
      reply.header("X-Content-Type-Options", "nosniff");
      if (throughRemote) throw new RequestError(404, "未找到入口");
    }
    let localHosts: string[] = [];
    if (throughRemote) {
      const received = request.headers["x-windrose-proxy-secret"];
      const actual = Buffer.from(typeof received === "string" ? received : "");
      if (!remote || actual.length !== remote.secret.length || !timingSafeEqual(actual, remote.secret)) {
        const nonce = request.headers["x-windrose-health-nonce"];
        if (remote && recovered && !closing && !closingRemote && request.method === "GET" &&
            request.routeOptions.url === "/api/health" && typeof nonce === "string" && /^[a-f0-9]{32}$/i.test(nonce)) {
          reply.header("x-windrose-health-proof", remoteHealthProof(remote.secret, nonce));
          reply.header("Cache-Control", "no-store");
        }
        throw new RequestError(401, "请求需要通过已认证的入口");
      }
    } else {
      const port = request.socket.localPort || config.port;
      localHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (port === 80) localHosts.push("127.0.0.1", "localhost");
      if (!localHosts.includes(request.headers.host ?? "")) throw new RequestError(403, "请求主机不受信任");
    }
    if (!recovered || closing || (throughRemote && closingRemote)) throw new RequestError(503, "工作机调度不可用");
    const origin = request.headers.origin;
    if (route === projectManagementPath || route?.startsWith(projectManagementPath + "/")) {
      if (!canManageProjects(request)) throw new RequestError(403, "此入口未启用项目管理", "PROJECT_MANAGEMENT_DISABLED");
      requireTrustedRead(request);
      if (!throughRemote && (request.method === "POST" || origin !== undefined) && origin !== `http://${request.headers.host}`) {
        throw new RequestError(403, "请求来源不受信任");
      }
      if (throughRemote && origin !== undefined && origin !== remote?.origin) {
        throw new RequestError(403, "请求来源不受信任");
      }
    }
    if (localWorkstation || (nativePush && !throughRemote)) {
      requireTrustedRead(request);
      if ((request.method === "POST" || origin !== undefined) && origin !== `http://${request.headers.host}`) {
        throw new RequestError(403, "请求来源不受信任");
      }
    }
    if (request.method === "POST") {
      const originMismatch = throughRemote ? origin !== remote?.origin :
        origin && !localHosts.some(host => origin === `http://${host}`);
      if (originMismatch) {
        throw new RequestError(403, "请求来源不受信任");
      }
      if (request.url.split("?", 1)[0] === pwaShareTarget) return;
      const contentType = request.headers["content-type"];
      if (route === imageUploadPath || route === localWorkstationImagePath) {
        if (!isInputImageMimeType(contentType)) throw new RequestError(415, "仅支持 PNG 或 JPEG 截图");
      } else if (!/^application\/json(?:\s*;|$)/i.test(contentType ?? "")) {
        throw new RequestError(415, "需要 application/json 请求");
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const route = request.routeOptions.url;
    if (route === imageUploadPath || route === localWorkstationImagePath) {
      if (error.code === "FST_ERR_HANDLER_TIMEOUT") {
        return reply.header("Connection", "close").code(408).send({ error: "截图上传超时，请重试" });
      }
      if (error.statusCode === 413) {
        return reply.code(413).send({ error: `截图不能超过 ${inputImageByteLimit / 1024} KiB，请裁剪或选择较小文件` });
      }
    }
    const status = error instanceof RequestError ? error.status : isBusy(error) ? 503 : error.statusCode ?? 500;
    const relayError = isLocalWorkstationRoute(route) && error instanceof RequestError && error.errorCode;
    if (status >= 500 && !relayError) app.log.error(error);
    return reply.code(status).send({
      error: status >= 500 && !relayError ? "工作机服务处理失败" : error.message,
      ...(error instanceof RequestError && error.errorCode ? { errorCode: error.errorCode } : {}),
    });
  });

  // The trusted entry admits a single owner. The fixed key also scopes local requests.
  const actor = "owner";

  function requireTrustedRead(request: FastifyRequest) {
    const fetchSite = request.headers["sec-fetch-site"];
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw new RequestError(403, "请求来源不受信任");
    }
  }

  function canManageProjects(request: FastifyRequest) {
    return !remoteRequests.has(request.raw) || config.remoteProjectManagement === true;
  }
  function canApprove(request: FastifyRequest) {
    return approvalEnabled && !closingRemote && remoteRequests.has(request.raw);
  }
  function write(request: FastifyRequest, target: string, input: object, action: () => {
    status: number; body: Record<string, unknown>;
  }) {
    const requestId = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
    const result = store.command(actor, requestId, target, input, () => {
      if (closing) throw new RequestError(503, "工作机调度不可用");
      return action();
    });
    if (typeof result.body.taskId === "string") notifyTaskEvent(result.body.taskId);
    schedule();
    return result;
  }

  function writeDispatch(...[request, target, input, action]: Parameters<typeof write>) {
    return write(request, target, input, () => {
      try {
        return action();
      } catch (error) {
        if (error instanceof RequestError && !error.errorCode && (error.status === 400 || error.status === 404)) {
          throw new RequestError(error.status, error.message, "DISPATCH_REJECTED");
        }
        throw error;
      }
    });
  }

  function findTool(toolId: string) {
    const tool = config.tools.find(tool => tool.id === toolId);
    if (!tool) throw new RequestError(400, "请选择已登记的工具");
    return tool;
  }

  function requireTool(toolId: string) {
    const tool = findTool(toolId);
    if (!available(tool)) throw new RequestError(400, "工具启动入口不可用");
    return tool;
  }

  function taskResumeAccess(projectId: string) {
    const scopes = new Map<string, ReturnType<typeof sessionScopes>>();
    let project: Project | undefined;
    let directory: ReturnType<typeof sessionDirectory> | undefined;
    try {
      project = projects.requireActive(projectId);
      directory = sessionDirectory(project);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
      project = undefined;
    }
    let forkAccess: (ReturnType<typeof sessionScopes> & { toolId: string }) | undefined;
    if (project && directory) {
      for (const tool of config.tools) {
        if (!available(tool) || resumeCapabilities.get(handshakeKey(tool.id, project.cwd, project.id))?.supported === false) continue;
        const scope = sessionScopes(project, tool, directory);
        scopes.set(tool.id, scope);
        if (tool.id === "codex") forkAccess = { toolId: tool.id, ...scope };
      }
    }
    const resumeRevision = createHash("sha256").update(JSON.stringify([...scopes])).digest("hex");
    return { project, directory, forkAccess, resumeRevision, scopes };
  }

  function unconfirmedResumeTools(taskId: string, project: Project) {
    const now = Date.now();
    return config.tools.flatMap(tool => {
      const key = handshakeKey(tool.id, project.cwd, project.id);
      const known = resumeCapabilities.get(key);
      const ongoing = handshakeProbes.get(key);
      if (known?.supported !== false || (!ongoing && known.expiresAt > now) ||
        !available(tool) || !store.hasDeliveredSession(taskId, tool.id)) return [];
      return [{ tool, known, ongoing }];
    });
  }

  function refreshDeniedResumeAccess(taskId: string, project: Project) {
    const now = Date.now();
    const probes = unconfirmedResumeTools(taskId, project).flatMap(({ tool, known, ongoing }) => {
      if (ongoing) return [ongoing];
      if (known.retryAt > now) return [];
      // Keep a previous denial while the tool cannot be queried. Retry on a later active task poll.
      known.retryAt = now + toolStatusTtlMs;
      return [toolHandshake(tool, project.cwd, project.id, true)];
    });
    if (probes.length) return Promise.all(probes);
  }

  app.get("/api/health", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { status: "ready" };
  });

  app.get("/api/push", { exposeHeadRoute: false }, async request => {
    const { approvalNotifications, ...status } = push.status();
    return { ...status, ...(approvalNotifications && canApprove(request) ? { approvalNotifications } : {}) };
  });
  app.post("/api/push/subscriptions", async request => {
    const subscription = readPushSubscription(body(request));
    if (subscription.approvalNotifications && !canApprove(request)) throw new RequestError(403, "此入口未启用审批通知");
    return push.subscribe(subscription);
  });
  app.post("/api/push/subscriptions/revoke", async request => {
    const id = text(body(request).id, "设备订阅 ID", 36);
    return push.revoke(id);
  });

  app.get("/api/bootstrap", async request => {
    const now = Date.now();
    const queue = store.queueSummary();
    const entries = projects.list();
    return {
      projectManagement: canManageProjects(request),
      handoffMaterials: true,
      sessionPreview: true,
      sessionTelemetry: true,
      assignmentStopping: true,
      taskDetailCompact: true,
      ...(canApprove(request) ? { toolApprovals: true } : {}),
      ...(taskEvents ? { taskEvents: true } : {}),
      projects: entries.map(project => {
        const { id, name, previousId, archived } = project;
        return { id, name, ...(previousId ? { previousId } : {}), ...(archived ? { archived } : {}),
          ...projectAvailability(project) };
      }),
      tools: config.tools.map(tool => {
        const cachedEntries = entries.flatMap(project => {
          if (project.archived) return [];
          const cached = handshakeSnapshots.get(handshakeKey(tool.id, project.cwd, project.id));
          if (!cached || cached.expiresAt <= now || cached.snapshot.imagePrompt === undefined) return [];
          return [[project.id, cached] as const];
        });
        return {
          id: tool.id, name: tool.name, available: available(tool),
          ...(cachedEntries.length ? {
            imagePromptByProject: Object.fromEntries(cachedEntries.map(([id, cached]) => [id, cached.snapshot.imagePrompt])),
            imagePromptExpiresByProject: Object.fromEntries(cachedEntries.map(([id, cached]) => [id, cached.expiresAt])),
          } : {}),
        };
      }),
      tasks: store.recentTasks(),
      queue,
    };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/queue/needs-check", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const cursor = request.query.cursor;
    if (typeof cursor !== "string" || !/^[1-9]\d{0,15}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))) {
      throw new RequestError(400, "无效的待核对分页游标");
    }
    return store.queueNeedsCheck(Number(cursor));
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/queue/session", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { toolId, sessionId } = request.query;
    return { state: store.queueSessionState(text(toolId, "toolId", 128), text(sessionId, "sessionId", 1024)) ?? null };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/overview", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const query = readOverviewQuery(request.query);
    const entries = projects.list();
    const overviewProjects = entries.map(({ id, name }) => ({ id, name }));
    const overviewTools = config.tools.map(({ id, name }) => ({ id, name }));
    const projectNames = new Map(overviewProjects.map(({ id, name }) => [id, name]));
    const toolNames = new Map(overviewTools.map(({ id, name }) => [id, name]));
    const recoverableProjectIds = entries
      .filter(project => !project.archived && !projectAvailability(project).directoryUnavailable)
      .map(project => project.id);
    const snapshot = store.overview(query, recoverableProjectIds);
    const sections = Object.fromEntries(Object.entries(snapshot.sections).map(([section, { items, nextCursor }]) => [
      section, { nextCursor, items: items.map(item => ({ ...item,
        projectName: projectNames.get(item.projectId) ?? item.projectId,
        toolName: toolNames.get(item.toolId) ?? item.toolId,
      })) },
    ]));
    const pendingApprovals = canApprove(request) && !query.section ? Array.from(live.values()).flatMap(current => {
      const approval = current.approval;
      if (!approval?.active()) return [];
      const { requestId, requestedAt, expiresAt } = approval.notice;
      const { projectId, toolId, objective } = approval;
      return [{ taskId: current.taskId, assignmentId: current.assignmentId, requestId, projectId, toolId, objective,
        requestedAt, expiresAt, projectName: projectNames.get(projectId) ?? projectId, toolName: toolNames.get(toolId) ?? toolId }];
    }) : undefined;
    return { ...snapshot, sections, projects: overviewProjects, tools: overviewTools,
      ...(pendingApprovals === undefined ? {} : { pendingApprovals }) };
  });

  app.get(projectManagementPath, async () => ({
    projects: projects.list().map(project => {
      const { id, name, archived, source } = project;
      return { id, name, ...projectDirectoryPresentation(project),
        ...(archived ? { archived } : {}), source };
    }),
  }));

  app.post(projectManagementPath + "/projects", async (request, reply) => {
    const input = body(request);
    const cwd = text(input.cwd, "项目目录", 4096);
    const name = input.name === undefined ? undefined : text(input.name, "项目名称", 256).trim();
    if (Object.keys(input).some(key => key !== "cwd" && key !== "name")) throw new RequestError(400, "未知的项目字段");
    const receipt = write(request, projectManagementPath + "/projects", { cwd, name }, () => ({
      status: 201, body: { projectId: projects.add(cwd, name) },
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>(projectManagementPath + "/projects/:id", async (request, reply) => {
    const id = text(request.params.id, "项目 ID", 128);
    const input = body(request);
    const keys = Object.keys(input);
    if (keys.length !== 1 || !["name", "archived", "confirmDirectory"].includes(keys[0]!)) {
      throw new RequestError(400, "请选择改名、归档、恢复或确认目录");
    }
    let change;
    if (keys[0] === "name") change = { name: text(input.name, "项目名称", 256).trim() };
    else if (typeof input.archived === "boolean") change = { archived: input.archived };
    else if (typeof input.confirmDirectory === "string" && /^[a-f0-9]{64}$/.test(input.confirmDirectory)) {
      change = { confirmDirectory: input.confirmDirectory };
    } else throw new RequestError(400, "无效的项目操作");
    const receipt = write(request, projectManagementPath + "/projects/" + encodeURIComponent(id), change, () => ({
      status: 200, body: { projectId: projects.update(id, change) },
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post(projectManagementPath + "/discover", async request => {
    const tool = requireTool(text(body(request).toolId, "工具 ID", 128));
    let probe = directoryProbes.get(tool.id);
    if (!probe) {
      if (directoryProbes.size >= 2) throw new RequestError(409, "正在发现项目目录，请稍后重试");
      probe = discoverToolDirectories(tool, { cwd: discoveryCwd, timeoutMs: Math.min(config.timeoutMs, 6500) })
        .finally(() => directoryProbes.delete(tool.id));
      directoryProbes.set(tool.id, probe);
    }
    const result = await probe.catch((error: unknown) => {
      throw new RequestError(422, error instanceof Error ? error.message : "读取工具目录失败", "PROJECT_DISCOVERY_FAILED");
    });
    if (!result.supported) throw new RequestError(422, "工具不支持列出会话目录", "PROJECT_DISCOVERY_UNSUPPORTED");
    return { directories: projects.excludeReservedDirectories(result.directories), truncated: result.truncated };
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/api/projects/:id/files", async (request, reply) => {
      requireTrustedRead(request);
      reply.header("Cache-Control", "no-store");
      const project = projects.requireActive(request.params.id);
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once("close", cancel);
      try {
        return await completeProjectFiles(project.cwd, request.query.q ?? "", controller.signal);
      } finally {
        reply.raw.off("close", cancel);
      }
    },
  );

  app.register(async uploads => {
    uploads.addContentTypeParser(["image/png", "image/jpeg"], { parseAs: "buffer", bodyLimit: inputImageByteLimit },
      (_request, data, done) => done(null, data));
    uploads.post<{ Params: { id: string }; Querystring: Record<string, unknown>; Body: Buffer }>(imageUploadPath, {
      handlerTimeout: 30_000,
      onRequest: async (request, reply) => {
        projects.requireActive(request.params.id);
        reserveDirectImageUpload(reply);
      },
    }, async (request, reply) => {
      projects.requireActive(request.params.id);
      const name = text(request.query.name, "图片文件名", 256);
      if (/[\\/\u0000-\u001f\u007f]/u.test(name)) throw new RequestError(400, "无效的图片文件名");
      const mimeType = request.headers["content-type"];
      if (!isInputImageMimeType(mimeType) || !Buffer.isBuffer(request.body) || !readInputImage(request.body, mimeType)) {
        throw new RequestError(422, "截图格式无效或像素数超过 1200 万，请裁剪或重新选择");
      }
      const image = store.uploadImage(request.params.id, name, mimeType, request.body);
      return reply.code(201).send(image);
    });
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/api/tools/:id/status", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      requireTrustedRead(request);
      const tool = findTool(text(request.params.id, "toolId", 128));
      const projectId = request.query.projectId == null ? undefined : text(request.query.projectId, "projectId", 128);
      const project = projectId ? projects.requireActive(projectId) : projects.defaultProject();
      const cwd = project?.cwd ?? discoveryCwd;
      const toolDescription = { id: tool.id, name: tool.name, available: available(tool) };
      const sections = (): Promise<ToolStatusSnapshot> => {
        const handshake: StatusSection = { title: "工具握手", source: "ACP initialize", state: "unavailable", metrics: [] };
        if (!toolDescription.available) {
          const checkedAt = new Date().toISOString();
          return Promise.resolve({ checkedAt, sections: [{ ...handshake, checkedAt }] });
        }
        const key = JSON.stringify([tool.id, project?.id, cwd]);
        const ongoing = statusProbes.get(key);
        if (ongoing) return ongoing;
        if (statusProbes.size >= 4) throw new RequestError(409, "正在读取工具状态，请稍后重试");
        const transport = toolHandshake(tool, cwd, project?.id, request.query.refresh === "1");
        // The account behind a native tool can change without changing its launch arguments.
        const provider = readProviderStatus(tool, cwd).catch((): StatusSection[] => [
          { title: "提供商状态", source: "原生工具接口", state: "failed", checkedAt: new Date().toISOString(), metrics: [] },
        ]);
        const probe = Promise.all([transport, provider]).then(([local, native]): ToolStatusSnapshot => ({
          checkedAt: new Date().toISOString(), sections: [local.section, ...native],
          ...(typeof local.imagePrompt === "boolean" && local.section.checkedAt ? {
            imagePrompt: local.imagePrompt, imagePromptExpiresAt: Date.parse(local.section.checkedAt) + toolStatusTtlMs,
          } : {}),
        })).finally(() => statusProbes.delete(key));
        statusProbes.set(key, probe);
        return probe;
      };
      const native = await sections();
      return {
        tool: toolDescription,
        ...store.toolActivity(tool.id, projectId),
        preferences: projectId ? store.toolPreferences(projectId, tool.id) : {},
        ...native,
      };
    },
  );

  app.post<{ Params: { id: string } }>("/api/tools/:id/preferences", async (request, reply) => {
    const toolId = text(request.params.id, "toolId", 128);
    const value = body(request);
    const projectId = text(value.projectId, "projectId", 128);
    const preferences = readPreferences(value);
    const receipt = write(request, `/api/tools/${toolId}/preferences`, { projectId, ...preferences }, () => {
      const project = projects.requireActive(projectId, true);
      findTool(toolId);
      return { status: 200, body: { preferences: store.saveToolPreferences(project.id, toolId, preferences) } };
    });
    return reply.code(receipt.status).send(receipt.body);
  });

  app.get<{ Params: { id: string }; Querystring: { liveRevisions?: string; liveParts?: string } }>(
    "/api/tasks/:id/status", async (request, reply) => {
      requireTrustedRead(request);
      reply.header("Cache-Control", "no-store");
      const { id } = request.params;
      let state = store.taskStatus(id);
      let access = taskResumeAccess(state.projectId);
      const refresh = access.project && refreshDeniedResumeAccess(id, access.project);
      if (refresh) {
        await refresh;
        state = store.taskStatus(id);
        access = taskResumeAccess(state.projectId);
      }
      const status = { version: state.version, active: state.active, resumeRevision: access.resumeRevision };
      const { liveRevisions, liveParts } = request.query;
      const projection = typeof liveParts === "string" ? "parts" : "legacy";
      const revisions = projection === "parts" ? liveParts : liveRevisions;
      let known: Record<string, unknown> = {};
      if (typeof revisions === "string") {
        try {
          const parsed = JSON.parse(revisions);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) known = parsed;
        } catch {
          // Send the full projection when the client's revision hints are invalid.
        }
      }
      return { ...status, liveAssignments: taskLiveSnapshots(id, new Date().toISOString(), projection, known, canApprove(request)) };
    },
  );
  if (taskEvents) {
    app.get<{ Params: { id: string } }>("/api/tasks/:id/events", { exposeHeadRoute: false }, async (request, reply) => {
      requireTrustedRead(request);
      const { id } = request.params;
      const includeApproval = canApprove(request);
      taskEvents.subscribe(includeApproval ? approvalEventKey(id) : id, reply,
        () => taskEventSnapshot(id, undefined, includeApproval));
      return reply;
    });
  }
  app.post("/api/task-history/search", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    if (closing) return reply.code(503).send({ error: "工作机正在停止" });
    requireTrustedRead(request);
    const query = readHistoryQuery(body(request));
    if (!query) throw new RequestError(400, "无效的历史检索条件");
    if (!history) return store.searchHistory(query);
    try {
      const result = history.search(query);
      if (result) return await result;
    } catch {
      throw new RequestError(503, "历史检索暂不可用，请重试");
    }
    reply.header("Retry-After", "1");
    throw new RequestError(429, "正在处理另一条历史检索，请稍后重试");
  });
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>("/api/tasks/:id", async request => {
    const { id } = request.params;
    const { view, ids, anchorId } = request.query;
    if (view === "bodies") {
      requireTrustedRead(request);
      if (typeof ids !== "string" || ids.length > taskBodiesLimit * 37) {
        throw new RequestError(400, "无效的派发正文选择");
      }
      const assignmentIds = ids.split(",");
      if (assignmentIds.length > taskBodiesLimit || assignmentIds.some(assignmentId => !uuidPattern.test(assignmentId))) {
        throw new RequestError(400, "无效的派发正文选择");
      }
      return store.taskBodies(id, assignmentIds);
    }
    let compact: { anchorId?: string } | undefined;
    if (view === "compact") {
      requireTrustedRead(request);
      if (anchorId !== undefined && (typeof anchorId !== "string" || !uuidPattern.test(anchorId))) {
        throw new RequestError(400, "无效的任务锚点");
      }
      compact = typeof anchorId === "string" ? { anchorId } : {};
    } else if (view !== undefined) throw new RequestError(400, "无效的任务读取方式");
    const projectId = store.task(id).projectId;
    const access = taskResumeAccess(projectId);
    const tool = config.tools.find(item => item.id === "codex");
    const detail = { ...store.taskDetail(id, access.forkAccess, toolId => access.scopes.get(toolId), compact),
      resumeRevision: access.resumeRevision };
    if (!tool || !access.project || !detail.assignments.some(item => item.canFork)) return detail;
    requireTrustedRead(request);
    const capabilities = await toolHandshake(tool, access.project.cwd, projectId);
    const updated = taskResumeAccess(projectId);
    const current = store.taskDetail(id, updated.forkAccess, toolId => updated.scopes.get(toolId), compact);
    return {
      ...current, resumeRevision: updated.resumeRevision, assignments: current.assignments.map(item => item.canFork &&
        (!capabilities?.sessionList || !capabilities.sessionResume ||
          (item.forkStatus !== "created" && !capabilities.sessionFork))
        ? { ...item, canFork: undefined } : item),
    };
  });
  app.get<{ Params: { id: string; assignmentId: string } }>(
    "/api/tasks/:id/assignments/:assignmentId/material", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      requireTrustedRead(request);
      const material = store.material(request.params.id, request.params.assignmentId);
      if (!material) throw new RequestError(404, "找不到固定材料");
      return { material };
    },
  );
  app.get<{ Params: { id: string; resultId: string } }>(
    "/api/tasks/:id/results/:resultId/material-candidates", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      requireTrustedRead(request);
      const { id, resultId } = request.params;
      if (!store.sourceAssignment(id, resultId)) throw new RequestError(404, "找不到可引用的来源结果");
      return store.materialCandidates(id, resultId) ?? { candidates: [], truncated: false };
    },
  );
  app.get<{ Params: { requestId: string } }>("/api/commands/:requestId", async request => {
    const receipt = store.receipt(actor, request.params.requestId);
    if (!receipt) throw new RequestError(404, "未找到已提交回执", "COMMAND_RECEIPT_MISSING");
    return receipt.body;
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions/preview", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, sessionId } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const { scope, previousScope } = sessionScopes(project, tool);
    return { preview: store.sessionPreview(project.id, tool.id, scope, text(sessionId, "sessionId", 1024), previousScope) };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions/telemetry", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, sessionId } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const { scope, previousScope } = sessionScopes(project, tool);
    const id = text(sessionId, "sessionId", 1024);
    const state = store.queueSessionState(tool.id, id, true) ?? null;
    const active = state === "running" || state === "starting" ? [...live.values()].find(item => {
      const target = item.session;
      return target?.id === id && target.projectId === project.id && target.toolId === tool.id &&
        (target.scope === scope || target.scope === previousScope);
    }) : undefined;
    return { ...store.sessionTelemetry(project.id, tool.id, scope, id, previousScope), state,
      ...(active ? { live: active.telemetry ?? null, liveStartedAt: active.startedAt } : {}) };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, cursor } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const page = cursor == null ? undefined : text(cursor, "cursor", sessionCursorLimit);
    const key = JSON.stringify([project.id, project.cwd, project.previousCwd, tool.id, page]);
    let probe = sessionListProbes.get(key);
    if (!probe) {
      if (sessionListProbes.size >= 4) throw new RequestError(409, "正在读取会话列表，请稍后重试");
      probe = listToolSessions(tool, {
        cwd: project.cwd, previousCwd: project.previousCwd, cursor: page, timeoutMs: Math.min(config.timeoutMs, 8000),
      }).finally(() => sessionListProbes.delete(key));
      sessionListProbes.set(key, probe);
    }
    try {
      return await probe;
    } catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : "读取会话列表失败");
    }
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/tool-options", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, modelId, useProjectDefaults, prefetch } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const explicitModel = modelId == null ? undefined : text(modelId, "modelId", settingLimit);
    const defaults = useProjectDefaults === "1" ? store.toolPreferences(project.id, tool.id) : undefined;
    const defaultModel = explicitModel === undefined ? defaults?.modelId : undefined;
    const model = explicitModel ?? defaultModel;
    const projectReasoningEffort = model === defaults?.modelId ? defaults?.reasoningEffort : undefined;
    const response = (snapshot: ToolSettingsSnapshot) => projectReasoningEffort === undefined
      ? snapshot : { ...snapshot, projectReasoningEffort };
    const key = JSON.stringify([project.id, project.cwd, tool.id, model]);
    const cached = settingsSnapshots.get(key);
    const now = Date.now();
    if (cached && now - cached.checkedAt < toolSettingsTtlMs) return response(cached.snapshot);
    const stale = cached && now - cached.checkedAt < toolSettingsMaxAgeMs ? cached.snapshot : undefined;
    let probe = settingsProbes.get(key);
    // Start speculative work only when nothing else is probing. The remaining slots serve interactive requests.
    const speculative = prefetch === "1" || Boolean(stale);
    if (!probe && !closing && settingsProbes.size < (speculative ? 1 : maxConcurrentSettingsProbes)) {
      probe = readToolSettings(tool, {
        cwd: project.cwd, modelId: model, timeoutMs: Math.min(config.timeoutMs, 8000),
      }).then(snapshot => {
        cacheToolSnapshot(settingsSnapshots, key, { checkedAt: Date.now(), snapshot });
        return snapshot;
      }, error => {
        settingsSnapshots.delete(key);
        throw error;
      }).finally(() => settingsProbes.delete(key));
      settingsProbes.set(key, probe);
      if (stale) void probe.catch(() => {});
    }
    if (stale) return response(stale);
    if (!probe) throw new RequestError(409, "正在读取工具选项，请稍后重试");
    try {
      return response(await probe);
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取工具选项失败";
      throw new RequestError(422, defaultModel ? `${message}。可在「工具」页调整项目默认模型` : message);
    }
  });

  app.post("/api/tasks", async (request, reply) => {
    const value = body(request);
    if (Object.hasOwn(value, "expectedTaskVersion")) {
      throw new RequestError(400, "任务版本仅用于默认续聊入口");
    }
    const projectId = text(value.projectId, "projectId", 128);
    const toolId = text(value.toolId, "toolId", 128);
    const collectDiffs = readCollectDiffs(value.collectDiffs, toolId);
    const instruction = text(value.instruction, "instruction");
    const imageId = value.imageId == null ? undefined : text(value.imageId, "imageId", 128);
    const sessionId = value.sessionId == null ? null : text(value.sessionId, "sessionId", 1024);
    if (value.resumeFromAssignmentId != null || value.sourceResultId != null || Object.hasOwn(value, "forkFromAssignmentId") ||
      Object.hasOwn(value, "sourceRange") || Object.hasOwn(value, "material")) {
      throw new RequestError(400, "新任务可以选择已有会话，派发记录与结果来源限当前任务");
    }
    const session = sessionId ? { sessionId } : {};
    const settings = readSettings(value);
    const receipt = writeDispatch(request, "/api/tasks", {
      projectId, toolId, instruction, ...session, ...settings, ...(imageId ? { imageId } : {}),
      ...(collectDiffs ? { collectDiffs: true } : {}),
    }, () => {
      const project = projects.requireActive(projectId, true);
      const tool = requireTool(toolId);
      const resume = sessionId ? { sessionId, resumeFromAssignmentId: null, ...sessionScopes(project, tool) } : undefined;
      return { status: 201,
        body: store.createTask(project.id, toolId, instruction, resume, settings, config.timeoutMs, imageId, collectDiffs) };
    });
    return reply.code(receipt.status).send(receipt.body);
  });

  async function assign(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply,
    mode: "normal" | "recent" | "excerpt" | "material" | "fork") {
    const { id } = request.params;
    const value = body(request);
    const toolId = text(value.toolId, "toolId", 128);
    const collectDiffs = readCollectDiffs(value.collectDiffs, toolId);
    const instruction = text(value.instruction, "instruction");
    const imageId = value.imageId == null ? undefined : text(value.imageId, "imageId", 128);
    const sourceResultId = value.sourceResultId == null ? null : text(value.sourceResultId, "sourceResultId", 128);
    const sessionId = value.sessionId == null ? null : text(value.sessionId, "sessionId", 1024);
    const resumeFromAssignmentId = value.resumeFromAssignmentId == null
      ? null : text(value.resumeFromAssignmentId, "resumeFromAssignmentId", 128);
    const expectedTaskVersion = mode === "recent" ? text(value.expectedTaskVersion, "expectedTaskVersion", 64) : undefined;
    if (expectedTaskVersion !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(expectedTaskVersion)) throw new RequestError(400, "无效的 expectedTaskVersion");
      if (!resumeFromAssignmentId || Object.hasOwn(value, "sourceResultId") || Object.hasOwn(value, "sessionId")) {
        throw new RequestError(400, "默认续聊只接受本任务的已交付派发来源");
      }
    } else if (Object.hasOwn(value, "expectedTaskVersion")) {
      throw new RequestError(400, "任务版本仅用于默认续聊入口");
    }
    if (mode !== "fork" && Object.hasOwn(value, "forkFromAssignmentId")) {
      throw new RequestError(400, "分叉来源只用于分叉续聊入口");
    }
    const forkFromAssignmentId = mode === "fork" ? text(value.forkFromAssignmentId, "forkFromAssignmentId", 128) : undefined;
    if (mode === "fork" && toolId !== "codex") throw new RequestError(400, "此工具尚未开放复制会话历史");
    let sourceRange;
    if (mode === "excerpt" || (mode === "material" && Object.hasOwn(value, "sourceRange"))) {
      if (!sourceResultId || !isSourceRange(value.sourceRange)) {
        throw new RequestError(400, "选段交接需要来源结果和有效选段范围");
      }
      sourceRange = { start: value.sourceRange.start, end: value.sourceRange.end };
    } else if (Object.hasOwn(value, "sourceRange")) {
      throw new RequestError(400, "选段范围只用于选段交接入口");
    }
    if (mode !== "material" && Object.hasOwn(value, "material")) {
      throw new RequestError(400, "固定材料只用于材料交接入口");
    }
    if ([sourceResultId, sessionId, resumeFromAssignmentId, forkFromAssignmentId].filter(Boolean).length > 1) {
      throw new RequestError(400, "请选择一种续聊或交接来源");
    }
    if (mode === "material" && !sourceResultId) throw new RequestError(400, "材料交接需要来源结果");
    const material = mode === "material" ? readHandoffMaterial(value.material) : undefined;
    const session = sessionId ? { sessionId } : resumeFromAssignmentId ? { resumeFromAssignmentId }
      : forkFromAssignmentId ? { forkFromAssignmentId } : {};
    const settings = readSettings(value);
    const target = `/api/tasks/${id}/assignments${mode === "normal" ? "" : "/" + mode}`;
    let recentScopes: ReturnType<typeof sessionScopes> | undefined;
    let recentUnverified = false;
    if (expectedTaskVersion && resumeFromAssignmentId) {
      const requestId = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      // Replays need no tool access. The transaction still verifies the receipt digest.
      if (!store.receipt(actor, requestId) && store.taskVersion(id) === expectedTaskVersion) {
        const projectId = store.task(id).projectId;
        let access = taskResumeAccess(projectId);
        let selectedUnverified = false;
        const candidate = config.tools.find(tool => tool.id === toolId);
        if (access.project && (execute === runTool || options.readHandshake)) {
          const project = access.project;
          const checkSelected = candidate && access.scopes.has(toolId);
          const [selected] = await Promise.all([
            checkSelected ? toolHandshake(candidate, project.cwd, project.id) : undefined,
            refreshDeniedResumeAccess(id, project),
          ]);
          access = taskResumeAccess(projectId);
          selectedUnverified = Boolean(checkSelected && selected?.sessionResume === undefined);
        }
        const matches = (scopes: typeof access.scopes) =>
          store.recentResumeMatches(id, expectedTaskVersion, toolId, resumeFromAssignmentId, tool => scopes.get(tool));
        const unconfirmed = access.project ? unconfirmedResumeTools(id, access.project) : [];
        if (access.project && access.directory && (selectedUnverified || unconfirmed.length)) {
          // Allowing the requested tool and excluding uncertain alternatives is the most favorable case.
          // For admission, require the same selection even if only the alternatives become available.
          const favorable = new Map(access.scopes);
          const conservative = new Map(access.scopes);
          if (selectedUnverified) conservative.delete(toolId);
          for (const item of unconfirmed) {
            const scope = sessionScopes(access.project, item.tool, access.directory);
            if (item.tool.id === toolId) {
              favorable.set(toolId, scope);
              conservative.delete(toolId);
            } else {
              conservative.set(item.tool.id, scope);
            }
          }
          if (matches(conservative)) recentScopes = access.scopes.get(toolId);
          else recentUnverified = matches(favorable);
        } else if (matches(access.scopes)) {
          recentScopes = access.scopes.get(toolId);
        }
      }
    }
    const receipt = writeDispatch(request, target, {
      toolId, instruction, sourceResultId, ...session, ...settings, ...(expectedTaskVersion ? { expectedTaskVersion } : {}),
      ...(imageId ? { imageId } : {}),
      ...(sourceRange ? { sourceRange } : {}),
      ...(material ? { material } : {}), ...(collectDiffs ? { collectDiffs: true } : {}),
    }, () => {
      const project = projects.requireActive(store.task(id).projectId);
      if (expectedTaskVersion) {
        const changed = store.taskVersion(id) !== expectedTaskVersion;
        if (!changed && recentUnverified) throw new RequestError(503, "暂时无法确认会话恢复能力，请稍后重试", "AUTO_RESUME_UNVERIFIED");
        if (changed || !recentScopes) throw new RequestError(409, "任务已更新，请确认当前会话后再发送", "AUTO_RESUME_STALE");
      }
      const tool = requireTool(toolId);
      const resume = sessionId || resumeFromAssignmentId || forkFromAssignmentId ? {
        sessionId, resumeFromAssignmentId, ...(forkFromAssignmentId ? { forkFromAssignmentId } : {}),
        ...(recentScopes ?? sessionScopes(project, tool)),
      } : undefined;
      return {
        status: 201,
        body: store.enqueue(id, toolId, instruction, sourceResultId, resume, settings, config.timeoutMs, imageId, sourceRange, {
          collectDiffs, material,
        }),
      };
    });
    return reply.code(receipt.status).send(receipt.body);
  }

  app.post<{ Params: { id: string } }>("/api/tasks/:id/assignments", (request, reply) => assign(request, reply, "normal"));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/assignments/recent", (request, reply) => assign(request, reply, "recent"));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/assignments/excerpt", (request, reply) => assign(request, reply, "excerpt"));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/assignments/material", (request, reply) => assign(request, reply, "material"));
  app.post<{ Params: { id: string } }>("/api/tasks/:id/assignments/fork", (request, reply) => assign(request, reply, "fork"));

  app.post<{ Params: { id: string } }>("/api/assignments/:id/cancel", async (request, reply) => {
    const { id } = request.params;
    const input = body(request);
    if (Object.keys(input).length) throw new RequestError(400, "取消排队请求需要空 JSON 对象");
    const receipt = write(request, `/api/assignments/${id}/cancel`, input, () => ({
      status: 200, body: store.cancelQueued(id),
    }));
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>("/api/assignments/:id/stop", async (request, reply) => {
    const { id } = request.params;
    const input = body(request);
    if (Object.keys(input).length) throw new RequestError(400, "停止执行请求需要空 JSON 对象");
    const current = live.get(id);
    const receipt = write(request, `/api/assignments/${id}/stop`, input, () => {
      if (!current?.stopController) {
        if (!store.hasAssignment(id)) throw new RequestError(404, "找不到派发");
        throw new RequestError(409, "派发当前未执行，无法停止");
      }
      return { status: 202, body: { taskId: current.taskId, assignmentId: id } };
    });
    // Stop only after the receipt commits, and only signal this exact execution.
    if (current?.stopController && !current.stopRequested) {
      current.stopRequested = true;
      current.approval?.settle("cancel");
      current.revision++;
      notifyTaskEvent(current.taskId);
      (current.gracefulStopController ?? current.stopController).abort();
    }
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string; requestId: string } }>("/api/assignments/:id/approvals/:requestId", async (request, reply) => {
    if (!canApprove(request)) throw new RequestError(403, "此入口未启用工具审批");
    requireTrustedRead(request);
    const { id, requestId } = request.params;
    const input = body(request);
    const decision: unknown = input.decision;
    if (!uuidPattern.test(id) || !uuidPattern.test(requestId) || Object.keys(input).length !== 1 ||
        (decision !== "allow" && decision !== "cancel")) throw new RequestError(400, "无效的审批决定");
    let settle: ((decision: ApprovalDecision) => void) | undefined;
    const receipt = write(request, `/api/assignments/${id}/approvals/${requestId}`, { decision }, () => {
      const current = live.get(id);
      if (!current || current.stopRequested || current.approval?.notice.requestId !== requestId || !current.approval.active()) {
        throw new RequestError(409, "审批已结束或已处理", "TOOL_APPROVAL_INACTIVE");
      }
      settle = current.approval.settle;
      return { status: 202, body: { taskId: current.taskId, assignmentId: id, requestId } };
    });
    settle?.(decision);
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>("/api/assignments/:id/resolve", async (request, reply) => {
    const { id } = request.params;
    const value = body(request);
    const note = text(value.note, "note", 4_096);
    if (value.confirmedStopped !== true) throw new RequestError(400, "请确认旧执行已停止");
    const receipt = write(request, `/api/assignments/${id}/resolve`, { note }, () => ({
      status: 200, body: store.resolve(id, note),
    }));
    push.wake();
    return reply.code(receipt.status).send(receipt.body);
  });

  app.addHook("onListen", async () => {
    if (closing) return;
    if (remoteListener && remote) {
      try {
        remoteListener.listen(remote.port, "127.0.0.1");
        await once(remoteListener, "listening", { signal: remoteStartup?.signal });
      } catch (error) {
        disableRemote(error);
      }
    }
    try {
      await retryBusy(() => { if (!closing) store.recover(); });
      if (!closing) {
        recovered = true;
        candidateSweep = setInterval(() => {
          void retryBusy(() => { if (!closing) store.pruneMaterialCandidates(); }).catch(error => {
            app.log.warn({ err: error }, "无法清理到期差异片段");
          });
        }, candidateSweepMs).unref();
        push.wake();
        schedule();
        options.onAvailable?.(!!remoteListener && !closingRemote);
      }
    } catch (error) {
      stopAfterStorageFailure(error);
    }
  });
  app.addHook("preClose", async () => {
    closing = true;
    clearInterval(candidateSweep);
    taskEvents?.close();
    for (const timer of eventTimers.values()) clearTimeout(timer);
    eventTimers.clear();
    for (const current of live.values()) {
      current.approval?.settle("cancel");
      current.stopController?.abort();
    }
    remoteStartup?.abort();
    closeRemote();
    await push.close();
    await history?.close();
  });
  app.addHook("onClose", async () => {
    try {
      await closingRemote;
      await scheduler;
      await Promise.all(executions);
      await Promise.allSettled(settingsProbes.values());
    } finally {
      try { store.close(); } finally { releaseDatabase?.(); }
    }
  });
  async function renderIndex(url: string) {
    const filename = dev?.indexPath ?? resolve(config.webRoot!, "index.html");
    if (await isPrivateWebFile(filename)) throw new RequestError(404, "未找到工作台静态页面");
    const html = await readFile(filename, "utf8");
    return dev ? dev.transformIndex(url, html) : html;
  }
  if (dev) {
    for (const path of ["/", "/index.html"]) {
      app.get(path, async (request, reply) => reply.type("text/html; charset=utf-8").send(await renderIndex(request.url)));
    }
  }
  // The ECS route can return to this same process through its native upload endpoint.
  registerRemoteWorkstations(app, config.remoteWorkstations, config.webRoot, imageUploadLimiter(), renderIndex);
  registerPwa(app, config.webRoot, request => remoteRequests.has(request.raw));
  if (config.webRoot) {
    app.register(import("@fastify/static"), {
      root: config.webRoot,
      allowedPath(pathname, root) {
        const filename = resolve(root ?? config.webRoot!, pathname.replace(/^\/+/, ""));
        return !databaseFiles.has(filename) && !isRemoteWorkstationCredentialPath(config.remoteWorkstations, filename);
      },
      async onFile(filename, metadata) {
        if (await isPrivateWebFile(filename, metadata)) throw new RequestError(404, "未找到工作台静态文件");
      },
    });
  }
  return app;
}

if (import.meta.main) {
  const configPath = serviceConfigPath();
  const config = loadConfig(configPath);
  const remotePath = remoteConfigOverride()?.path;
  const stateDirectory = resolve(dirname(resolve(configPath)), "var/remote");
  const managedProfile = resolve(stateDirectory, "workstation.json");
  const useManagedProfile = remotePath === undefined || remotePath === managedProfile;
  let remoteProfileLoaded = false;
  let proxySecret = process.env.WINDROSE_PROXY_SECRET;
  try {
    const remote = loadRemoteConfig(remotePath ?? managedProfile,
      remotePath === undefined);
    if (remote) {
      config.publicOrigin = remote.publicOrigin;
      config.remotePort = remote.remotePort;
      proxySecret = remote.proxySecret;
      remoteProfileLoaded = true;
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
  const app = createApp(config, {
    proxySecret,
    remoteTls,
    onFatal: () => { process.exitCode = 1; },
    onAvailable: remoteListening => {
      console.log(`Windrose http://127.0.0.1:${config.port}`);
      if (useManagedProfile && (!remoteProfileLoaded || !remoteListening)) stopManagedTunnel(stateDirectory);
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
