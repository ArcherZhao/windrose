import { readPaConfig } from "../pa/config.ts";
import { configurePrivateEnvironmentKeys } from "../tools/tool-environment.ts";
import { PersonalAgent } from "./pa-service.ts";
import { PaOrganizer, type OrganizeMove } from "./pa-organize.ts";
import { registerPaOrganizeRoutes, registerPaRoutes } from "./routes/pa.ts";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { readFile, realpath, stat as fileStat } from "node:fs/promises";
import { type IncomingMessage, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { setImmediate as yieldToRequests, setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyReply, type FastifyRequest, type FastifyServerFactoryHandler } from "fastify";
import { serviceConfigPath } from "../config-path.ts";
import { externalHandoffDigestInput, formatExternalHandoffPrompt, handoffMaterialByteLimit, handoffPromptByteLimit,
  isSourceRange, normalizeExternalHandoff, type ExternalHandoff } from "../handoff.ts";
import { allowsReviewProject, effectiveMemoryConfig, readMemoryConfig } from "../memory/config.ts";
import { isMemoryPrivateFile } from "../memory/fs-store.ts";
import { isIndexBusy, MemoryIndexOpenError, MemoryIndexVerificationError } from "../memory/index-db.ts";
import { MemoryIndexRefresh } from "../memory/indexer.ts";
import { checkProjectIdentity, checkTrajectoryProject, getProjectIdentity, isUuid4 } from "../memory/project-key.ts";
import { MemoryService } from "../memory/service.ts";
import type { CompiledContext, ContextOptions, ProjectIdentity, ProjectMetadata } from "../memory/types.ts";
import { MemoryWriteService } from "../memory/write-service.ts";
import { acquireProcessLock } from "../process-lock.ts";
import { composerSettingsMediaType, instructionPartsMediaType, projectFilePaths, sameFileReferenceBinding,
  type FileReferenceBinding } from "../instruction-parts.ts";
import { FileReferenceBindingChanged, identifyFileReferenceDirectory, ProjectFileReferenceError, readInstructionParts, resolveProjectFileReferences,
  type FileReferenceInput } from "../project-file-references.ts";
import { isRemoteOrigin, loadRemoteCertificate, loadRemotePrivateKey, remoteHealthProof,
  validRemotePort } from "../remote-config.ts";
import { listToolSessions, readToolHandshake, readToolSettings, runTool, runToolAgentAuth, type AvailableCommandSummary } from "../tools/adapter.ts";
import { runToolTerminalAuth, type AcpAuthMethod, type ToolAuthCapability } from "../tools/acp-auth.ts";
import {
  authStatusSection, quotaStatusSection, summarizeAcpAccount,
  type AcpAccountSummary, type AcpAuthStatus, type AcpQuotaStatus,
} from "../tools/acp-status.ts";
import {
  isAllowedCollaborationModeValue, isAllowedDispatchMode, sessionOptionLabels, settingLimit, type DispatchSettings,
} from "../tools/session-settings.ts";
import { sessionCursorLimit } from "../tools/session-list-cursor.ts";
import { workspaceKey, type ToolWorkspace } from "../tools/tool-workspace.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { readProviderStatus, type StatusSection } from "../tools/status-providers.ts";
import type { ApprovalDecision } from "../tools/approval.ts";
import { validateElicitationContent, type ElicitationDecision } from "../tools/elicitation.ts";
import { inputImageByteLimit, isInputImageMimeType, readInputImage } from "./input-image.ts";
import { completeProjectFiles, completeWorkstationFiles, isWorkstationFileQuery } from "./project-files.ts";
import { projectDirectoriesKey, projectDirectoryBinding, projectDirectorySettings, projectAvailability, ProjectCatalog, type Project } from "./project-management.ts";
import { createBrowserPushTransport, createPushService, readPushSubscription, type PushTransport } from "./push-service.ts";
import { pwaShareTarget, registerPwa } from "./pwa.ts";
import { isImageUploadRoute, isLocalWorkstationRoute, isRemoteWorkstationCredentialFile, isRemoteWorkstationCredentialPath,
  registerRemoteWorkstations } from "./remote-workstations.ts";
import { isRemotePrivateFile } from "./remote-private-files.ts";
import { createArtifactReader, inside, registerArtifactRoutes, type ArtifactPrivacy } from "./artifacts.ts";
import { isProjectChangesFailure, registerProjectChangeRoutes } from "./project-changes.ts";
import { registerSessionReaders } from "./routes/session-read.ts";
import { registerRemotePairing } from "./routes/remote-pairing.ts";
import { requireCurrentPairingBinding } from "../../scripts/remote-pairing.ts";
import { sameMemoryProjectIdentity, Store, taskBodiesLimit, type ForkTarget, type FreezeContext, type HandoffMaterialSelection, type MoveTarget,
  type ToolPreferences } from "./store.ts";
import { readOverviewQuery } from "./storage/workspace-queries.ts";
import { HistoryReader } from "./task-history-reader.ts";
import { readHistoryQuery } from "./task-history.ts";
import { createTaskEventStreams } from "./task-event-stream.ts";
import { acquireSteering, appendLiveSteer, buildPartsPatch, canNotifyParent, createDispatchRuntime, dispatchProgress, liveSnapshot,
  snapshotPartRevisions, stoppedFeedback, type LiveDispatch } from "./dispatch-runtime.ts";
import { createExecutionRecovery } from "./execution-recovery.ts";
import { sessionDirectory, sessionScopes } from "./dispatch-session.ts";
import { RequestError } from "./request-error.ts";
import { body, boundWorkstationPath, boundWorkstationPrefix, commandReceiptPath, expectedWorkstationHeader, imageUploadPath,
  assignmentLocatePath, sessionMovePath, taskLifecyclePath, taskMergePath, taskTitlePath, text } from "./request-input.ts";
import { projectManagementPath, registerProjectManagementRoutes } from "./routes/project-management.ts";
import { assignmentModes, assignmentPath, contextPreviewPath, newContextPath, readContextOptions,
  registerMemoryRoutes, resolveResultEvidence, resolveResultOrigin, type AssignmentRouteMode } from "./routes/memory.ts";
import { registerReviewRoutes } from "./routes/review.ts";
import { createReviewService } from "./review-service.ts";
import type { ServiceConfig, Tool } from "./service-config.ts";
import { isBusy, retryBusy } from "./sqlite-retry.ts";
import {
  announceLocalApprovalCode, createLocalApprovalGate, localApprovalHeader, systemLocalApprovalDialog,
  type LocalApprovalDialog, type LocalApprovalScope,
} from "./local-approval.ts";
import { createToolAuthRuntime } from "./tool-auth.ts";
import { startWorkstation, warnRemoteDisabled } from "./startup.ts";

export { loadConfig, type ServiceConfig } from "./service-config.ts";

const candidateSweepMs = 60 * 60_000;
const memoryReconcileMs = 60_000;
const taskSidebarLimit = 50;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type ToolStatusSnapshot = {
  checkedAt: string; sections: StatusSection[]; imagePrompt?: boolean; imagePromptExpiresAt?: number;
  accountSummary?: AcpAccountSummary; auth?: ToolAuthCapability;
};
type HandshakeSnapshot = {
  section: StatusSection; imagePrompt?: boolean; sessionList?: boolean; sessionFork?: boolean; sessionResume?: boolean;
  additionalDirectories?: boolean; sessionOptions?: boolean; authStatus?: boolean; quotaStatus?: boolean; steering?: boolean;
  accountStatusChecked?: boolean; accountSeq?: number; auth?: AcpAuthStatus; quota?: AcpQuotaStatus;
  accountSections?: StatusSection[]; accountSummary?: AcpAccountSummary;
  authMethodList?: AcpAuthMethod[]; canLogout?: boolean; authCapability?: ToolAuthCapability;
};
type ObservedAccountSnapshot = {
  auth?: AcpAuthStatus;
  authCheckedAt?: string;
  authSeq?: number;
  quota?: AcpQuotaStatus;
  quotaCheckedAt?: string;
  quotaSeq?: number;
};
const toolStatusTtlMs = 60_000;
type ToolSettingsSnapshot = Awaited<ReturnType<typeof readToolSettings>>;
type TimedToolSettings = { checkedAt: number; snapshot: ToolSettingsSnapshot };
const toolSettingsTtlMs = 60_000;
const toolSettingsMaxAgeMs = 5 * 60_000;
const maxConcurrentSettingsProbes = 4;
const toolSnapshotCacheLimit = 64;

function cacheToolSnapshot<T>(snapshots: Map<string, T>, key: string, snapshot: T) {
  snapshots.delete(key);
  if (snapshots.size >= toolSnapshotCacheLimit) {
    const oldest = snapshots.keys().next();
    if (!oldest.done) snapshots.delete(oldest.value);
  }
  snapshots.set(key, snapshot);
}

function readCollectDiffs(value: unknown, toolId: string) {
  if (value === undefined || value === false) return undefined;
  if (value === true && toolId === "codex") return true;
  throw new RequestError(400, "仅支持为 Codex 派发启用差异片段采集");
}

function readClientSubmittedAt(value: unknown) {
  if (typeof value !== "string" || value.length !== 24) return;
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value) return value;
}

const invalidReferenceBindingMessage = "缺少有效的文件引用来源，请重新选择文件";

function readDispatchInstruction(value: Record<string, unknown>): { instruction: string; fileReferenceInput?: FileReferenceInput } {
  try {
    const parsed = readInstructionParts(text(value.instruction, "instruction"), value.instructionParts);
    if (!parsed.instructionParts) {
      if (value.instructionParts !== undefined || value.fileReferenceBinding !== undefined) {
        throw new ProjectFileReferenceError("结构化指令必须包含项目文件引用");
      }
      return { instruction: parsed.instruction, fileReferenceInput: undefined };
    }
    const binding = value.fileReferenceBinding;
    if (!binding || typeof binding !== "object" || Array.isArray(binding) || Object.keys(binding).length !== 3) {
      throw new ProjectFileReferenceError(invalidReferenceBindingMessage);
    }
    const { workstationUuid, projectId, directoryToken } = binding as Record<string, unknown>;
    if (typeof workstationUuid !== "string" || !isUuid4(workstationUuid) ||
      typeof projectId !== "string" || !projectId.trim() || projectId.length > 128 ||
      typeof directoryToken !== "string" || !/^[a-f0-9]{64}$/u.test(directoryToken)) {
      throw new ProjectFileReferenceError(invalidReferenceBindingMessage);
    }
    return { instruction: parsed.instruction, fileReferenceInput: { instructionParts: parsed.instructionParts,
      fileReferenceBinding: { workstationUuid: workstationUuid.toLowerCase(), projectId, directoryToken } } };
  } catch (error) {
    if (error instanceof ProjectFileReferenceError) throw new RequestError(400, error.message, "DISPATCH_REJECTED");
    throw error;
  }
}

function referenceBindingChanged() {
  return new RequestError(409, new FileReferenceBindingChanged().message, "FILE_REFERENCE_BINDING_CHANGED");
}

function admitProjectFileReferences(project: Project, workstationUuid: string, input: FileReferenceInput): FileReferenceInput {
  const { fileReferenceBinding } = input;
  if (fileReferenceBinding.workstationUuid !== workstationUuid || fileReferenceBinding.projectId !== project.id) {
    throw referenceBindingChanged();
  }
  try {
    resolveProjectFileReferences(project.cwd, input);
    return input;
  } catch (error) {
    if (error instanceof FileReferenceBindingChanged) throw referenceBindingChanged();
    if (error instanceof ProjectFileReferenceError) throw new RequestError(400, error.message, "DISPATCH_REJECTED");
    throw error;
  }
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

function readSettings(input: Record<string, unknown>, toolId?: string, allowPlanMode = false): DispatchSettings {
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
        const value = text((raw as Record<string, unknown>)[key], "sessionOptions." + key, settingLimit);
        if (key === "mode" && !isAllowedDispatchMode(value, toolId, allowPlanMode)) {
          throw new RequestError(400, "不允许的权限模式");
        }
        if (key === "collaboration_mode" && !isAllowedCollaborationModeValue(value, allowPlanMode)) {
          throw new RequestError(400, "不允许的协作模式");
        }
        selected[key] = value;
      }
    }
    if (Object.keys(selected).length) settings.sessionOptions = selected;
  }
  return settings;
}

function readDispatchTargetKind(value: unknown) {
  const kind = value === undefined ? "project" : value;
  if (kind !== "project" && kind !== "assistant") {
    throw new RequestError(400, "无效的派发目标类型", "DISPATCH_REJECTED");
  }
  return kind;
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

function mediaType(request: FastifyRequest) {
  return request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
}

function readDispatchSettings(request: FastifyRequest, input: Record<string, unknown>, preview: boolean,
  toolId?: string, allowPlanMode = false): DispatchSettings {
  if (Object.hasOwn(input, "composerSettings") && input.composerSettings !== true) {
    throw new RequestError(400, "无效的 composerSettings");
  }
  if (!preview && (input.composerSettings === true) !== (mediaType(request) === composerSettingsMediaType)) {
    throw new RequestError(415, "输入框派发需要匹配的设置协议", "COMPOSER_SETTINGS_MEDIA_TYPE_REQUIRED");
  }
  return { ...readSettings(input, toolId, allowPlanMode), ...(input.composerSettings === true ? { composerSettings: true } : {}) };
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

export function createApp(inputConfig: ServiceConfig, options: {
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
  pairingPaths?: Parameters<typeof registerRemotePairing>[1]["paths"];
  registerPairing?: (...args: Parameters<typeof registerRemotePairing>) => ReturnType<typeof registerRemotePairing> | void;
  resumePairing?: boolean;
  pairingRecoveryOnly?: boolean;
  additionalRemoteFiles?: string[];
  execute?: typeof runTool;
  /** Test override. Production and dev always use separate, fixed paths. */
  assistantCwd?: string | false;
  projectDirectoryPlatform?: NodeJS.Platform;
  readHandshake?: typeof readToolHandshake;
  readSettings?: typeof readToolSettings;
  runAgentAuth?: typeof runToolAgentAuth;
  runTerminalAuth?: typeof runToolTerminalAuth;
  toolAuthTimeouts?: { loginMs?: number; logoutMs?: number };
  openReader?: typeof import("../tools/adapter.ts").openSessionReader;
  sendPush?: PushTransport;
  onFatal?: () => void;
  onAvailable?: (remoteListening: boolean) => void;
  onRemoteDisabled?: () => void;
  /** Replace the system dialog (null forces the terminal code) and the terminal announcement. */
  localApproval?: { dialog?: LocalApprovalDialog | null; announce?: (code: string, expiresAt: Date) => void };
  /** Replace the PA organize model call (tests). */
  paOrganizeRequest?: (material: unknown, signal: AbortSignal) => Promise<unknown>;
} = {}) {
  const dev = options.dev;
  const databasePath = resolveDatabasePath(dev?.databasePath ?? inputConfig.databasePath);
  const memoryConfig = readMemoryConfig(inputConfig.memory, process.cwd());
  const paConfig = readPaConfig(inputConfig.personalAgent, inputConfig.tools);
  configurePrivateEnvironmentKeys([memoryConfig.dreaming.apiKeyEnv,paConfig.apiKeyEnv]);
  const config = {
    ...inputConfig,
    tools: inputConfig.tools.map(tool => ({
      ...tool, privateEnvKeys: [...(tool.privateEnvKeys ?? []), memoryConfig.dreaming.apiKeyEnv, paConfig.apiKeyEnv],
    })),
  };
  const effectiveMemory = effectiveMemoryConfig(memoryConfig, databasePath, Boolean(dev));
  const privateMemoryConfigs = [effectiveMemory];
  if (dev) privateMemoryConfigs.push(effectiveMemoryConfig(memoryConfig, config.databasePath));
  const databaseFiles = new Set([databasePath, config.databasePath].filter(path => path !== ":memory:")
    .flatMap(path => ["", "-wal", "-shm", "-journal", ".service-lock", ".service-lock-journal"].map(suffix => path + suffix)));
  const remoteStateDirectory = config.remoteStateDirectory ?? options.pairingPaths?.dir;
  const remoteFiles = [...(options.additionalRemoteFiles ?? []),
    ...(options.remoteTls ? [options.remoteTls.certPath, options.remoteTls.keyPath] : [])].map(path => resolve(path));
  async function isPrivateWorkstationFile(filename: string, metadata?: Awaited<ReturnType<typeof fileStat>>,
    memoryHardLinks?: Map<number, Set<number>>) {
    if (databaseFiles.has(resolve(filename)) ||
        await isRemoteWorkstationCredentialFile(config.remoteWorkstations, filename, metadata)) return true;
    try {
      if (await isRemotePrivateFile(filename, remoteStateDirectory, remoteFiles, metadata) ||
          isMemoryPrivateFile(privateMemoryConfigs, filename, metadata, memoryHardLinks)) return true;
    }
    catch { return true; }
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

  // Artifacts also exclude database copies and config backups next to the live files.
  const privateDatabaseDirectories = [...new Set([databasePath, config.databasePath].filter(path => path !== ":memory:"))]
    .map(path => ({ directory: dirname(resolve(path)), prefix: basename(path) }));
  // This part needs only the path, so it also covers deleted files.
  async function isPrivateLocation(realPath: string, roots: string[]) {
    for (const { directory, prefix } of privateDatabaseDirectories) {
      const real = await realpath(directory).catch(() => undefined);
      if (!real || !inside(real, realPath)) continue;
      // A database directory that is or contains a readable root keeps only the database family private.
      if (!roots.some(root => inside(real, root)) || (dirname(realPath) === real && basename(realPath).startsWith(prefix))) return true;
    }
    // Every launcher reads the same config file; its backups share its name.
    const configFile = serviceConfigPath();
    const configDirectory = await realpath(dirname(configFile)).catch(() => undefined);
    if (configDirectory && dirname(realPath) === configDirectory) {
      const name = basename(realPath);
      if (name.startsWith(basename(configFile)) || /^(?:windrose|tessera)\.local\.json/iu.test(name)) return true;
    }
    return false;
  }
  const isPrivateArtifact: ArtifactPrivacy = async (realPath, info, roots, hardLinks) =>
    await isPrivateWorkstationFile(realPath, info, hardLinks) || isPrivateLocation(realPath, roots);

  const configuredRemote = remoteEndpoint(config, options.proxySecret);
  const app = Fastify({
    bodyLimit: 512 * 1024,
    ...(dev ? { serverFactory: (handler: FastifyServerFactoryHandler) => dev.createServer(handler, isPrivateWorkstationFile) } : {}),
  });
  app.addContentTypeParser([instructionPartsMediaType, composerSettingsMediaType],
    { parseAs: "string" }, app.getDefaultJsonParser("error", "error"));
  type RemoteEndpoint = NonNullable<ReturnType<typeof remoteEndpoint>>;
  type RemoteListener = {
    endpoint: RemoteEndpoint;
    listener: ReturnType<typeof createHttpsServer>;
    sockets: Set<Socket>;
    abort: AbortController;
    pairingId?: string;
    ready: Promise<void>;
  };
  const remoteRequests = new WeakMap<IncomingMessage, RemoteListener>();
  let activeRemote: RemoteListener | undefined;
  const pushTransport = options.sendPush ?? createBrowserPushTransport(config.pushDnsServer);
  // Reserve the task database before running migrations or recovery, even when another port is used.
  const releaseDatabase = databasePath === ":memory:" ? undefined :
    acquireProcessLock(`${databasePath}.service-lock`, "同一数据库已有 Windrose 实例");
  let openedStore: Store | undefined;
  let projects: ProjectCatalog;
  let history: HistoryReader | null;
  let memory: MemoryService | undefined;
  let indexFailure: { error: MemoryIndexOpenError; id: string } | undefined;
  let completedRecoveryId: string | undefined;
  let memoryWriter: MemoryWriteService | undefined;
  let memoryProjectIdentity: (project: Project) => ProjectIdentity | undefined;
  let memoryIdle = () => false;
  const vapidSubject = pushSubject(config, configuredRemote?.origin);
  const fallbackVapidSubject = config.pushVapidSubject === undefined ? undefined : vapidSubject;
  const initialVapidSubject = options.resumePairing ? fallbackVapidSubject : vapidSubject;
  const privatePaths = [...databaseFiles, ...remoteFiles, ...(remoteStateDirectory ? [remoteStateDirectory] : []),
    ...(config.remoteWorkstations ? [config.remoteWorkstations.credentialsFile] : [])];
  function openMemory(store: Store, recover = false) {
    return new MemoryService(effectiveMemory, store, {
      privatePaths,
      projects: () => projects.listDispatchTargets().filter(project => !project.archived),
      onError: error => app.log.warn({ err: error }, "无法更新任务工作记忆"),
      recover,
    });
  }
  function noteIndexFailure(error: MemoryIndexOpenError) {
    indexFailure = { error, id: randomUUID() };
    console.warn("记忆索引暂不可用，请打开本机记忆中心查看恢复选项。", error);
  }
  function getMemory(requireIndex = false) {
    if (requireIndex && indexFailure) {
      throw new RequestError(503, "记忆索引暂不可用，请打开记忆中心查看恢复选项", "MEMORY_INDEX_UNAVAILABLE");
    }
    return memory;
  }
  try {
    openedStore = new Store(databasePath, initialVapidSubject !== undefined, options.resumePairing);
    const protectedPaths = new Set([...privatePaths, serviceConfigPath()]);
    for (const memory of privateMemoryConfigs) {
      if (memory.root !== effectiveMemory.root) protectedPaths.add(memory.root);
      if (memory.indexDatabasePath !== ":memory:") protectedPaths.add(memory.indexDatabasePath);
      protectedPaths.add(memory.backupsPath);
    }
    projects = new ProjectCatalog(config.projects, openedStore, options.projectDirectoryPlatform,
      options.assistantCwd === false ? undefined : {
        cwd: options.assistantCwd ?? resolve(homedir(), ".windrose", dev ? "assistant.dev" : "assistant"),
        memoryRoot: effectiveMemory.root,
        privatePaths: [...protectedPaths],
      });
    if (projects.assistantConflict) console.warn("个人助理未启用，无法确认其保留 ID 及记忆目录可用");
    const store = openedStore;
    const identity = store.memoryIdentity();
    function projectIdentity(project: Project) {
      try { return getProjectIdentity(project, identity.workstationUuid); }
      catch { return undefined; }
    }
    function verifiedProjectIdentity(project: Project) {
      const current = projectIdentity(project);
      return current && checkProjectIdentity(effectiveMemory.root, current).valid ? current : undefined;
    }
    memoryProjectIdentity = effectiveMemory.enabled ? verifiedProjectIdentity : projectIdentity;
    if (effectiveMemory.enabled) {
      const reviewIds = effectiveMemory.dreaming.reviewProjectIds;
      function reviewSource(evidence: NonNullable<ReturnType<Store["memoryResult"]>>, key: string,
        cache?: Map<string, ProjectIdentity | undefined>, allowed?: ReadonlySet<string>) {
        const { projectId, projectKey, projectMetadata } = evidence;
        if (projectKey !== key || !projectMetadata || !allowsReviewProject(reviewIds, projectId) ||
            (allowed && !allowed.has(projectId))) return;
        const source = projects.list().find(item => item.id === projectId && !item.archived);
        if (!source) return;
        let metadata: ProjectMetadata;
        try { metadata = JSON.parse(projectMetadata) as ProjectMetadata; }
        catch { return; }
        const current = cache?.has(projectId) ? cache.get(projectId) : verifiedProjectIdentity(source);
        cache?.set(projectId, current);
        if (current && sameMemoryProjectIdentity({ key, metadata }, current)) return { source, current };
      }
      try { memory = openMemory(store); }
      catch (error) {
        if (!(error instanceof MemoryIndexOpenError)) throw error;
        noteIndexFailure(error);
      }
      memoryWriter = new MemoryWriteService({
        db: store.memoryWriteDatabase(), root: effectiveMemory.root, backupRoot: effectiveMemory.backupsPath, identity,
        readOnly: effectiveMemory.readOnly || (databasePath === ":memory:" &&
          memoryConfig.root === readMemoryConfig(undefined, process.cwd()).root),
        dreaming: effectiveMemory.dreaming, isIdle: () => memoryIdle(),
        project: key => {
          for (const project of projects.listDispatchTargets()) {
            const match = projectIdentity(project);
            if (match?.key === key) return match;
          }
        },
        legacyMigrationProject: id => id === projects.assistant()?.id ? undefined : projectIdentity(projects.requireActive(id)),
        taste: {
          candidates: (cutoff, allowedIds) => store.memoryTrajectoryCandidates(cutoff,
            projects.list().filter(project => !project.archived && allowsReviewProject(allowedIds, project.id)).map(project => project.id)),
          read: taskId => store.memoryTaskTrajectory(taskId, projectId => {
            const project = projects.list().find(item => item.id === projectId && !item.archived);
            if (!project) return;
            const current = projectIdentity(project);
            if (!current) throw new RequestError(503, "项目身份暂时无法核对，请稍后重试", "MEMORY_PROJECT_UNAVAILABLE");
            return checkTrajectoryProject(effectiveMemory.root, current) ? current : undefined;
          }),
          locate: assignmentId => store.assignmentTaskId(assignmentId),
        },
        review: reviewIds.length ? {
          resolveProject: (refs, key, cache) => {
            let project: ProjectIdentity | undefined;
            for (const ref of refs) {
              const origin = resolveResultOrigin(store, ref, { metadataOnly: true });
              const match = origin && reviewSource(origin.evidence, key, cache);
              if (!match || (project && !sameMemoryProjectIdentity(project, match.current))) return;
              project = match.current;
            }
            return project;
          },
          evidence: (ref, project, allowedProjects, cache) => {
            const resolved = resolveResultEvidence(store, ref);
            if (!resolved) return;
            const { evidence, range } = resolved;
            const match = reviewSource(evidence, project.key, cache, allowedProjects);
            if (match && sameMemoryProjectIdentity(project, match.current)) {
              return { text: evidence.text.slice(range.start, Math.min(range.end, range.start + 4_000)).toWellFormed(),
                projectId: match.source.id, projectName: match.source.name };
            }
          },
          candidates: (project, proposal, relatedOnly) => memory!.reviewCandidates(project, proposal, relatedOnly),
          duplicateLookup: project => memory?.duplicateLookup(project) ?? (() => undefined),
        } : undefined,
        evidence: afterRevision => {
          const delivered = store.memoryDeliveryEvidence(afterRevision);
          if (!delivered.length) return [];
          const used = new Set(delivered.map(item => item.projectId));
          // Only ordinary projects are eligible. Keep skipped revisions so the Dreamer cursor advances.
          const candidates = new Map(projects.list().filter(project => !project.archived && used.has(project.id))
            .map(project => [project.id, { name: project.name, identity: verifiedProjectIdentity(project) }]));
          return delivered.map(({ revision, projectId, resultId, text, files, projectIdentity: deliveredProject }) => {
            const candidate = candidates.get(projectId);
            return { revision, text, ref: `wr://${identity.workstationUuid}/result/${resultId}#chars=0-${text.length}`, files,
              ...(candidate && sameMemoryProjectIdentity(deliveredProject, candidate.identity)
                ? { projectKey: deliveredProject.key, projectName: candidate.name } : {}),
            };
          });
        },
        onError: error => app.log.warn({ err: error }, "记忆复盘未完成"),
      });
    }
    history = databasePath === ":memory:" ? null : new HistoryReader(databasePath);
  } catch (error) {
    try { memory?.close(); } finally {
      try { openedStore?.close(); } finally { releaseDatabase?.(); }
    }
    throw error;
  }
  const store = openedStore;
  const remoteApprovalEnabled = () => Boolean(activeRemote?.listener.listening && config.remoteToolApprovals === true);
  const localToolApprovalsEnabled = config.localToolApprovals === true;
  const localToolAuthEnabled = config.localToolAuth ?? localToolApprovalsEnabled;
  const localGateScope: LocalApprovalScope = localToolApprovalsEnabled && localToolAuthEnabled
    ? "both" : localToolAuthEnabled ? "auth" : "approval";
  const localGate = (localToolApprovalsEnabled || localToolAuthEnabled) ? createLocalApprovalGate({
    dialog: options.localApproval?.dialog === null
      ? undefined : options.localApproval?.dialog ?? systemLocalApprovalDialog(process.platform, process.env, localGateScope),
    announce: options.localApproval?.announce ?? ((code, expiresAt) => announceLocalApprovalCode(code, expiresAt, localGateScope)),
  }) : undefined;
  // Tools wait for a decision when either approval entry can answer; localToolAuth alone never enables approvals.
  const approvalEnabled = () => remoteApprovalEnabled() || localToolApprovalsEnabled;
  const authEpochs = new Map<string, number>();
  const toolAuthEpoch = (toolId: string) => authEpochs.get(toolId) ?? 0;
  const push = createPushService(store.push, initialVapidSubject, pushTransport,
    false);
  const execute = options.execute ?? runTool;
  const settingsProbes = new Map<string, Promise<TimedToolSettings>>();
  const settingsSnapshots = new Map<string, TimedToolSettings>();
  const toolCommandsCache = new Map<string, AvailableCommandSummary[]>();
  const observedAccountCache = new Map<string, ObservedAccountSnapshot>();
  const sessionListProbes = new Map<string, ReturnType<typeof listToolSessions>>();
  const discoveryCwd = process.cwd();
  let closing = false;
  let recovered = false;
  const reserveDirectImageUpload = imageUploadLimiter();
  const taskEvents = createTaskEventStreams();
  const eventTimers = new Map<string, NodeJS.Timeout>();
  const eventResumeRevisions = new Map<string, { checkedAt: number; revision: string; project?: Project }>();
  const lastTaskEventState = new Map<string, { version: string; resumeRevision: string; alertsKey: string }>();
  let taskEventSweep: NodeJS.Timeout | undefined;
  let closingRemote: Promise<void> | undefined;
  const statusProbes = new Map<string, Promise<ToolStatusSnapshot>>();
  const handshakeSnapshots = new Map<string, { expiresAt: number; snapshot: HandshakeSnapshot }>();
  const resumeCapabilities = new Map<string, { supported: boolean; expiresAt: number; retryAt: number }>();
  const handshakeProbes = new Map<string, Promise<HandshakeSnapshot>>();
  let candidateSweep: NodeJS.Timeout | undefined;
  let executionSweep: NodeJS.Timeout | undefined;
  let memorySweep: NodeJS.Timeout | undefined;
  const reviews = createReviewService({ config, store, projects, getMemory, requireTool, toolAvailable: available,
    isPrivatePath: isPrivateWorkstationFile,
    supportsAdditionalDirectories: async (tool, project) => {
      const snapshot = await projectHandshake(tool, project.id);
      if (snapshot.section.state !== "available") throw new RequestError(422, "无法确认审稿工具的额外目录能力，请重试");
      return snapshot.additionalDirectories === true;
    },
    onMemoryError: error => app.log.warn({ err: error }, "无法编译审稿记忆上下文"),
  });
  let accountObservationSeq = 0;

  function recordObservedAccount(toolId: string, update: { auth?: AcpAuthStatus; quota?: AcpQuotaStatus; preserveQuota?: boolean },
    source: "probe" | "update", fixedSeq?: number) {
    const previous = observedAccountCache.get(toolId) ?? {};
    const now = new Date().toISOString();
    const seq = fixedSeq ?? ++accountObservationSeq;
    const next: ObservedAccountSnapshot = { ...previous };
    let changed = false;
    if (update.auth && (source === "update" || (update.auth.state !== "unknown" && (previous.authSeq ?? 0) <= seq))) {
      next.auth = update.auth;
      next.authCheckedAt = now;
      next.authSeq = seq;
      changed = true;
      if (!update.preserveQuota && update.auth.state === "unauthenticated" && (source === "update" || (previous.quotaSeq ?? 0) <= seq)) {
        next.quota = { pools: [] };
        next.quotaCheckedAt = now;
        next.quotaSeq = seq;
      }
    }
    if (update.quota && (source === "update" || (update.quota.pools.length > 0 && (previous.quotaSeq ?? 0) <= seq))) {
      next.quota = update.quota;
      next.quotaCheckedAt = now;
      next.quotaSeq = seq;
      changed = true;
    }
    if (changed) cacheToolSnapshot(observedAccountCache, toolId, next);
    return seq;
  }

  function invalidateToolAccountCaches(toolId: string) {
    authEpochs.set(toolId, toolAuthEpoch(toolId) + 1);
    for (const key of [...handshakeSnapshots.keys()]) {
      try {
        if (JSON.parse(key)[0] === toolId) handshakeSnapshots.delete(key);
      } catch { /* Ignore non-JSON keys. */ }
    }
    for (const key of [...settingsSnapshots.keys()]) {
      try {
        if (JSON.parse(key)[1] === toolId) settingsSnapshots.delete(key);
      } catch { /* Ignore non-JSON keys. */ }
    }
  }

  function mergedToolAccount(toolId: string, local?: HandshakeSnapshot): {
    sections: StatusSection[];
    summary?: AcpAccountSummary;
  } {
    const observed = observedAccountCache.get(toolId);
    const localSeq = local?.accountSeq ?? 0;
    const localCheckedAt = local?.section.checkedAt;
    const useObservedAuth = Boolean(observed?.auth && observed.auth.state !== "unknown" &&
      (!local?.auth || local.auth.state === "unknown" || (observed.authSeq ?? 0) >= localSeq));
    const useObservedQuota = Boolean(observed?.quota && (
      (observed.quotaSeq ?? 0) > localSeq ||
      ((observed.quotaSeq ?? 0) === localSeq && !local?.quota?.pools.length) ||
      (!local?.quota?.pools.length && observed.quota.pools.length > 0)
    ));
    const effectiveAuth = useObservedAuth ? observed!.auth : local?.auth;
    const effectiveQuota = useObservedQuota ? observed!.quota : local?.quota;
    const effectiveAuthAt = useObservedAuth ? observed!.authCheckedAt : localCheckedAt;
    const effectiveQuotaAt = useObservedQuota ? observed!.quotaCheckedAt : localCheckedAt;

    const localSections = local?.accountSections ?? [];
    const sections: StatusSection[] = [];
    let hasAuthSection = false;
    let hasQuotaSection = false;
    for (const item of localSections) {
      if (item.title === "ACP 账户额度") {
        hasQuotaSection = true;
        if (useObservedQuota && observed?.quota && observed.quotaCheckedAt) {
          sections.push(quotaStatusSection(observed.quota, observed.quotaCheckedAt, "ACP quota/status_update · 最近运行观测"));
          continue;
        }
        if (local?.quota && localCheckedAt) {
          sections.push(quotaStatusSection(local.quota, localCheckedAt, item.source));
          continue;
        }
      }
      if (item.title === "ACP 认证状态") {
        hasAuthSection = true;
        if (useObservedAuth && observed?.auth && observed.authCheckedAt) {
          sections.push(authStatusSection(observed.auth, observed.authCheckedAt, "ACP auth/status_update · 最近运行观测"));
          continue;
        }
      }
      sections.push(item);
    }
    if (!hasQuotaSection && useObservedQuota && observed?.quota?.pools.length && observed.quotaCheckedAt) {
      sections.push(quotaStatusSection(observed.quota, observed.quotaCheckedAt, "ACP quota/status_update · 最近运行观测"));
    }
    if (!hasAuthSection && useObservedAuth && observed?.auth && observed.authCheckedAt) {
      sections.push(authStatusSection(observed.auth, observed.authCheckedAt, "ACP auth/status_update · 最近运行观测"));
    }
    const summary = effectiveAuth || effectiveQuota
      ? summarizeAcpAccount(effectiveAuth, effectiveQuota, {
        authCheckedAt: effectiveAuthAt,
        quotaCheckedAt: effectiveQuotaAt,
      })
      : local?.accountSummary;
    return { sections, summary };
  }

  function cachedTaskAccountAlerts(toolIds: readonly string[], project?: Project): Record<string, AcpAccountSummary> {
    const alerts: Record<string, AcpAccountSummary> = {};
    const now = Date.now();
    for (const toolId of toolIds) {
      const cached = project ? handshakeSnapshots.get(handshakeKey(toolId, project.cwd, project.id)) : undefined;
      const local = cached && cached.expiresAt > now ? cached.snapshot : undefined;
      const { summary } = mergedToolAccount(toolId, local);
      if (summary && (summary.authState === "unauthenticated" || summary.quotaExhausted ||
          summary.partialQuotaExhausted || summary.quotaRemainingSummary)) {
        alerts[toolId] = summary;
      }
    }
    return alerts;
  }

  const pa = new PersonalAgent({config,store,projects,requireTool,approvalEnabled,log:app.log,
    progress: id => dispatchProgress(live.get(id)),
    queueAttention: (id, resolve) => push.queueAttention(id, resolve),
    schedule: () => schedule()},paConfig);
  const organizer = new PaOrganizer({
    db: store.memoryWriteDatabase(), config: paConfig, ready: () => pa.info().ready, isIdle: () => dispatchIdle(),
    candidates: (projectId, since) => store.organizeCandidates(projectId, since),
    taskState: taskId => {
      try {
        const task = store.task(taskId);
        return { version: store.resumeVersion(taskId), title: task.title, objective: task.objective, active: task.lifecycle === "active" };
      } catch (error) {
        if (error instanceof RequestError) return;
        throw error;
      }
    },
    move: (move, settle) => moveCommand(move, settle).body,
    request: options.paOrganizeRequest,
    onError: error => app.log.warn({ err: error }, "PA 整理建议运行失败"),
  });
  let toolAuth!: ReturnType<typeof createToolAuthRuntime>;
  const dispatch = createDispatchRuntime({
    validatePaAssignment: (assignment,action) => pa.validateAssignment(assignment,action),
    config, store, projects, push, execute, log: app.log, approvalEnabled, memoryProjectIdentity,
    isPrivateReviewPath: isPrivateWorkstationFile,
    isClosing: () => closing,
    // With local approvals, a closed remote entry no longer leaves requests unanswerable.
    isRemoteClosing: () => !localToolApprovalsEnabled && !activeRemote?.listener.listening,
    notifyTaskEvent, stopAfterStorageFailure,
    blockedToolIds: () => toolAuth.activeToolIds(),
    onToolCommands: (projectId, workspace, toolId, commands) => {
      const project = projects.requireActive(projectId);
      cacheToolSnapshot(toolCommandsCache, JSON.stringify([workspace.key, toolId, projectDirectoriesKey(project)]), commands);
    },
    onToolAccountStatus: (toolId, update) => {
      recordObservedAccount(toolId, update, "update");
    },
    onToolAuthFailed: toolId => {
      invalidateToolAccountCaches(toolId);
    },
    onSettled: (taskId, unconfirmed) => {
      pa.wake();
      memory?.scheduleTask(taskId);
      memoryWriter?.noteDispatchActivity();
      if (unconfirmed) executionRecovery.wake(true);
    },
  });
  const { assignments: live, schedule } = dispatch;
  toolAuth = createToolAuthRuntime({
    isClosing: () => closing,
    hasBusyDispatch: toolId => [...live.values()].some(item => item.toolId === toolId) || store.hasPendingAssignmentsForTool(toolId),
    resolveCapabilities: async (tool, workspace) => {
      const snap = await toolHandshake(tool, workspace, false, false);
      // A busy or failed probe says nothing about the tool's auth methods.
      if (snap.section.state !== "available") {
        throw new RequestError(503, "暂时无法读取工具的认证能力，请稍后重试", "TOOL_AUTH_CAPABILITIES_UNAVAILABLE");
      }
      return {
        methods: snap.authMethodList ?? [],
        canLogout: snap.canLogout === true,
        hasAuthStatus: snap.authStatus === true,
      };
    },
    onAccountChanged: (toolId, update) => {
      invalidateToolAccountCaches(toolId);
      // Drop any previous account's observed auth/quota before recording the new account state.
      observedAccountCache.delete(toolId);
      if (update.auth || update.quota) {
        recordObservedAccount(toolId, { auth: update.auth, quota: update.quota }, "update");
      } else if (update.loggedOut && update.hasAuthStatus) {
        recordObservedAccount(toolId, { auth: { state: "unauthenticated", accounts: [] } }, "update");
      }
    },
    onFinished: () => { schedule(); },
    readHandshake: options.readHandshake,
    runAgentAuth: options.runAgentAuth,
    runTerminalAuth: options.runTerminalAuth,
    loginTimeoutMs: options.toolAuthTimeouts?.loginMs,
    logoutTimeoutMs: options.toolAuthTimeouts?.logoutMs,
  });
  const executionRecovery = createExecutionRecovery(store, taskId => {
    notifyTaskEvent(taskId);
    memory?.scheduleTask(taskId);
    schedule();
    push.wake();
  }, () => closing);
  const dispatchIdle = () => recovered && !closing && live.size === 0 && !store.hasQueuedDispatches();
  memoryIdle = () => Boolean(memory) && dispatchIdle();

  const handshakeKey = (toolId: string, cwd: string, projectId?: string) => {
    const binding = projectDirectoryBinding(cwd);
    return JSON.stringify([toolId, binding && workspaceKey(projectId ?? "", binding)]);
  };

  const handshakeSection: StatusSection = { title: "工具握手", source: "ACP initialize", state: "unavailable", metrics: [] };
  function failedHandshake(): HandshakeSnapshot {
    return { section: { ...handshakeSection, state: "failed", checkedAt: new Date().toISOString() } };
  }

  function projectHandshake(tool: Tool, projectId: string, refresh = false): Promise<HandshakeSnapshot> {
    try { return toolHandshake(tool, projects.toolWorkspace(projectId), refresh); }
    catch (error) {
      if (!(error instanceof ToolFailure || error instanceof RequestError)) throw error;
      return Promise.resolve(failedHandshake());
    }
  }

  function toolHandshake(tool: Tool, workspace: ToolWorkspace, refresh = false,
    includeAccountStatus = false): Promise<HandshakeSnapshot> {
    workspace.check();
    const key = JSON.stringify([tool.id, workspace.key]);
    // A probe started before an auth change must not answer for the new account.
    const startedEpoch = toolAuthEpoch(tool.id);
    const probeKey = `${startedEpoch}:${includeAccountStatus ? `${key}:account` : key}`;
    const accountProbeKey = `${startedEpoch}:${key}:account`;
    const ongoing = handshakeProbes.get(probeKey) ?? (!includeAccountStatus ? handshakeProbes.get(accountProbeKey) : undefined);
    if (ongoing) return ongoing.then(result => {
      try { workspace.check(); return result; } catch { return failedHandshake(); }
    });
    const cached = handshakeSnapshots.get(key);
    if (!refresh && cached && cached.expiresAt > Date.now() && (!includeAccountStatus || cached.snapshot.accountStatusChecked)) {
      return Promise.resolve(cached.snapshot);
    }
    if (handshakeProbes.size >= 4) return Promise.resolve(failedHandshake());
    const probeStartedSeq = includeAccountStatus ? ++accountObservationSeq : undefined;
    const probe = (options.readHandshake ?? readToolHandshake)(tool, {
      toolId: tool.id, cwd: workspace.path, workspace, timeoutMs: Math.min(config.timeoutMs, 8000), ...(includeAccountStatus ? { includeAccountStatus: true } : {}),
    }).then(result => {
      workspace.check();
      const now = Date.now();
      const staleEpoch = startedEpoch !== toolAuthEpoch(tool.id);
      const accountSeq = !staleEpoch && includeAccountStatus && (result.auth || result.quota)
        ? recordObservedAccount(tool.id, { auth: result.auth, quota: result.quota }, "probe", probeStartedSeq)
        : probeStartedSeq;
      const snapshot: HandshakeSnapshot = {
        imagePrompt: result.imagePrompt, sessionFork: result.sessionFork, sessionResume: result.sessionResume,
        sessionList: result.sessionList, additionalDirectories: result.additionalDirectories,
        sessionOptions: result.sessionOptions, authStatus: result.authStatus, quotaStatus: result.quotaStatus,
        steering: result.steering,
        ...(result.authMethodList ? { authMethodList: result.authMethodList } : {}),
        ...(result.canLogout !== undefined ? { canLogout: result.canLogout } : {}),
        ...(result.authCapability ? { authCapability: result.authCapability } : {}),
        ...(includeAccountStatus ? { accountStatusChecked: true } : {}),
        ...(accountSeq !== undefined ? { accountSeq } : {}),
        ...(result.auth ? { auth: result.auth } : {}),
        ...(result.quota ? { quota: result.quota } : {}),
        ...(result.accountSections ? { accountSections: result.accountSections } : {}),
        ...(result.accountSummary ? { accountSummary: result.accountSummary } : {}),
        section: { ...handshakeSection, state: "available", checkedAt: new Date(now).toISOString(), metrics: [
          ...(result.version ? [{ label: "适配器版本", value: result.version }] : []),
          { label: "ACP 版本", value: String(result.protocolVersion) },
          { label: "认证入口数", value: String(result.authMethods) },
          { label: "会话列表", value: result.sessionList ? "支持" : "未声明" },
          { label: "会话恢复", value: result.sessionResume ? "支持" : "未声明" },
          { label: "会话关闭", value: result.sessionClose ? "支持" : "未声明" },
          { label: "会话分叉", value: result.sessionFork ? "支持" : "未声明" },
          ...(result.sessionOptions ? [{ label: "会话选项预检", value: "支持" }] : []),
          ...(result.authStatus ? [{ label: "ACP 认证状态", value: "支持" }] : []),
          ...(result.quotaStatus ? [{ label: "ACP 额度查询", value: "支持" }] : []),
          ...(result.steering ? [{ label: "运行中纠偏", value: "支持" }] : result.protocolVersion === 2
            ? [{ label: "运行中纠偏", value: "当前 ACP v2 未启用扩展纠偏" }] : []),
          { label: "图像输入", value: result.imagePrompt ? "支持" : "未声明" },
        ] },
      };
      if (!staleEpoch) {
        cacheToolSnapshot(handshakeSnapshots, key, { expiresAt: now + toolStatusTtlMs, snapshot });
      }
      cacheToolSnapshot(resumeCapabilities, key, {
        supported: result.sessionResume, expiresAt: now + toolStatusTtlMs, retryAt: now + toolStatusTtlMs,
      });
      return snapshot;
    }).catch(() => {
      if (startedEpoch === toolAuthEpoch(tool.id)) handshakeSnapshots.delete(key);
      return failedHandshake();
    }).finally(() => handshakeProbes.delete(probeKey));
    handshakeProbes.set(probeKey, probe);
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
    const generation = activeRemote;
    if (!generation) return closingRemote;
    activeRemote = undefined;
    generation.abort.abort();
    closingRemote = new Promise<void>(resolve => generation.listener.close(() => resolve())).finally(() => {
      closingRemote = undefined;
    });
    for (const socket of generation.sockets) socket.destroy();
    // Local pages can still answer pending requests after the remote entry closes.
    if (!localToolApprovalsEnabled) dispatch.cancelApprovals();
    void readers.closeFor(generation);
    push.setOptions(fallbackVapidSubject, false);
    return closingRemote;
  }

  async function openRemote(endpoint: RemoteEndpoint, tls: NonNullable<typeof options.remoteTls>, pairingId?: string) {
    await closingRemote;
    if (closing) throw new Error("工作机正在关闭");
    if (activeRemote) {
      const current = activeRemote.endpoint;
      if (activeRemote.pairingId !== pairingId || current.origin !== endpoint.origin ||
          current.port !== endpoint.port || !current.secret.equals(endpoint.secret)) {
        throw new Error("已有工作机远程入口使用其他绑定");
      }
      await activeRemote.ready;
      return;
    }
    const sockets = new Set<Socket>();
    const abort = new AbortController();
    const listener = createHttpsServer({
      cert: loadRemoteCertificate(tls.certPath), key: loadRemotePrivateKey(tls.keyPath),
      keepAliveTimeout: app.server.keepAliveTimeout, handshakeTimeout: 10_000,
    }, (request, response) => {
      remoteRequests.set(request, generation);
      app.routing(request, response);
    });
    listener.on("connection", socket => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
    });
    const ready = once(listener, "listening", { signal: abort.signal }).then(() => {});
    const generation: RemoteListener = { endpoint, listener, sockets, abort, pairingId, ready };
    activeRemote = generation;
    // Once the listener has started, a later error disables only this generation.
    listener.on("error", () => {
      if (activeRemote !== generation) return;
      if (listener.listening) warnRemoteDisabled("远程端口无法继续监听");
      void closeRemote();
      if (recovered && !generation.pairingId) options.onRemoteDisabled?.();
    });
    try {
      listener.listen(endpoint.port, "127.0.0.1");
      await ready;
      if (closing || activeRemote !== generation) throw new Error("远程入口已关闭");
      push.setOptions(pushSubject(config, endpoint.origin), remoteApprovalEnabled() && config.approvalPushNotifications === true);
    } catch (error) {
      if (activeRemote === generation) await closeRemote();
      await ready.catch(() => {});
      throw error;
    }
  }

  const approvalEventKey = (taskId: string) => `approvals:${taskId}`;
  const hasTaskSubscribers = (taskId: string) =>
    taskEvents.hasSubscribers(taskId) || taskEvents.hasSubscribers(approvalEventKey(taskId));

  function taskEventFrame(taskId: string, terminal?: LiveDispatch, includeApproval = false) {
    const state = store.taskStatus(taskId);
    const now = Date.now();
    let access = eventResumeRevisions.get(state.projectId);
    if (!access || now - access.checkedAt >= 1500) {
      const resolved = taskResumeAccess(state.projectId);
      access = { checkedAt: now, revision: resolved.resumeRevision, project: resolved.project };
      cacheToolSnapshot(eventResumeRevisions, state.projectId, access);
    }
    const accountAlerts = cachedTaskAccountAlerts(store.taskToolIds(taskId), access.project);
    const serverTime = new Date(now).toISOString();
    const partRevisions = new Map<string, number[]>();
    const liveAssignments = Array.from(live.values())
      .filter(current => current.taskId === taskId)
      .map(current => {
        partRevisions.set(current.assignmentId, snapshotPartRevisions(current));
        return liveSnapshot(current, serverTime, includeApproval);
      });
    const terminalAssignments = terminal
      ? (partRevisions.set(terminal.assignmentId, snapshotPartRevisions(terminal)), [liveSnapshot(terminal, serverTime)])
      : undefined;
    lastTaskEventState.set(taskId, {
      version: state.version,
      resumeRevision: access.revision,
      alertsKey: JSON.stringify(accountAlerts),
    });
    return {
      snapshot: {
        type: "snapshot", version: state.version, resumeVersion: state.resumeVersion, active: state.active,
        resumeRevision: access.revision,
        ...(Object.keys(accountAlerts).length ? { accountAlerts } : {}),
        liveAssignments,
        ...(terminalAssignments ? { terminalAssignments } : {}),
      },
      partRevisions,
    };
  }

  function checkSubscribedTasks() {
    if (closing) return;
    const activeIds = new Set<string>();
    for (const key of taskEvents.subscribedKeys()) {
      activeIds.add(key.startsWith("approvals:") ? key.slice("approvals:".length) : key);
    }
    if (!activeIds.size) {
      clearInterval(taskEventSweep);
      taskEventSweep = undefined;
      lastTaskEventState.clear();
      return;
    }
    for (const taskId of lastTaskEventState.keys()) {
      if (!activeIds.has(taskId)) lastTaskEventState.delete(taskId);
    }
    const accessByProject = new Map<string, ReturnType<typeof taskResumeAccess>>();
    const resumeAccessFor = (projectId: string) => {
      let resolved = accessByProject.get(projectId);
      if (!resolved) {
        resolved = taskResumeAccess(projectId);
        accessByProject.set(projectId, resolved);
      }
      return resolved;
    };
    for (const taskId of activeIds) {
      try {
        const state = store.taskStatus(taskId);
        const access = resumeAccessFor(state.projectId);
        const refresh = access.project && refreshDeniedResumeAccess(taskId, access.project);
        if (refresh) {
          void refresh.then(() => {
            if (closing || !hasTaskSubscribers(taskId)) return;
            const nextAccess = taskResumeAccess(state.projectId);
            const prior = lastTaskEventState.get(taskId);
            if (prior && prior.resumeRevision !== nextAccess.resumeRevision) {
              eventResumeRevisions.delete(state.projectId);
              notifyTaskEvent(taskId);
            }
          }, () => {});
        }
        const accountAlerts = cachedTaskAccountAlerts(store.taskToolIds(taskId), access.project);
        const alertsKey = JSON.stringify(accountAlerts);
        const prior = lastTaskEventState.get(taskId);
        if (!prior || prior.version !== state.version || prior.resumeRevision !== access.resumeRevision || prior.alertsKey !== alertsKey) {
          eventResumeRevisions.delete(state.projectId);
          notifyTaskEvent(taskId);
        }
      } catch (error) {
        if (error instanceof RequestError && error.errorCode === "TASK_NOT_FOUND") {
          taskEvents.disconnect(taskId);
          taskEvents.disconnect(approvalEventKey(taskId));
          lastTaskEventState.delete(taskId);
        } else {
          app.log.warn({ err: error, taskId }, "无法检查任务实时状态变化");
        }
      }
    }
  }

  function ensureTaskEventSweep() {
    if (!closing && !taskEventSweep) {
      taskEventSweep = setInterval(checkSubscribedTasks, 2000).unref();
    }
  }

  function stripAssignmentApprovals<T extends Record<string, unknown>>(item: T) {
    const { approval: _approval, approvals: _approvals, ...rest } = item;
    return rest;
  }

  function stripApprovalFromFrame(frame: ReturnType<typeof taskEventFrame>) {
    return {
      partRevisions: frame.partRevisions,
      snapshot: {
        ...frame.snapshot,
        liveAssignments: frame.snapshot.liveAssignments.map(item => stripAssignmentApprovals(item)),
      },
    };
  }

  function notifyTaskEvent(taskId: string, terminal?: LiveDispatch) {
    const protectedKey = approvalEventKey(taskId);
    if (closing || !hasTaskSubscribers(taskId)) return;
    function publish() {
      try {
        const end = { terminal: terminal !== undefined };
        const hasPublic = taskEvents.hasSubscribers(taskId);
        const hasProtected = taskEvents.hasSubscribers(protectedKey);
        if (!hasPublic && !hasProtected) return;
        const frame = taskEventFrame(taskId, terminal, hasProtected);
        if (hasProtected) taskEvents.publish(protectedKey, frame, end);
        if (hasPublic) taskEvents.publish(taskId, hasProtected ? stripApprovalFromFrame(frame) : frame, end);
      } catch (error) {
        if (error instanceof RequestError && error.errorCode === "TASK_NOT_FOUND") {
          taskEvents.disconnect(taskId);
          taskEvents.disconnect(protectedKey);
          lastTaskEventState.delete(taskId);
          return;
        }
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

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Content-Security-Policy", "frame-ancestors 'none'");
    const remoteRequest = remoteRequests.get(request.raw);
    const throughRemote = remoteRequest !== undefined;
    const remote = remoteRequest?.endpoint;
    const route = request.routeOptions.url;
    const localWorkstation = isLocalWorkstationRoute(route) || route === "/api/remote-pairing";
    const nativePush = route === "/api/push" || route?.startsWith("/api/push/");
    if (localWorkstation || route?.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    if (localWorkstation) {
      reply.header("X-Content-Type-Options", "nosniff");
      if (throughRemote) throw new RequestError(404, "未找到入口");
    }
    let localHosts: string[] = [];
    if (throughRemote) {
      if (remoteRequest !== activeRemote) throw new RequestError(503, "远程入口已关闭");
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
    if (!recovered || closing) throw new RequestError(503, "工作机调度不可用");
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
      if (isImageUploadRoute(route)) {
        if (!isInputImageMimeType(contentType)) throw new RequestError(415, "仅支持 PNG 或 JPEG 截图");
      } else if (!/^application\/json(?:\s*;|$)/i.test(contentType ?? "") &&
        ![instructionPartsMediaType, composerSettingsMediaType].includes(mediaType(request) ?? "")) {
        throw new RequestError(415, "需要 application/json 请求");
      }
    }
    const expectedWorkstation = request.headers[expectedWorkstationHeader];
    // A local relay authenticates the selected instance binding. Only the receiving workstation can verify
    // its persistent UUID. Keep the header optional for older API callers.
    if (!localWorkstation && route?.startsWith("/api/")) {
      const boundRoute = route.startsWith(boundWorkstationPrefix + "/");
      const boundUuid = boundRoute ? (request.params as { workstationUuid?: string })?.workstationUuid : undefined;
      if ((boundRoute && !isUuid4(boundUuid)) || (expectedWorkstation !== undefined && !isUuid4(expectedWorkstation))) {
        throw new RequestError(400, "无效的预期工作机 UUID");
      }
      const actual = boundUuid || expectedWorkstation ? store.memoryIdentity().workstationUuid : undefined;
      if ((boundUuid && boundUuid.toLowerCase() !== actual) ||
          (typeof expectedWorkstation === "string" && expectedWorkstation.toLowerCase() !== actual)) {
        throw new RequestError(409, "工作机身份已变化，请在当前工作机重新确认", "WORKSTATION_IDENTITY_CHANGED");
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    const route = request.routeOptions.url;
    if (isImageUploadRoute(route)) {
      if (error.code === "FST_ERR_HANDLER_TIMEOUT") {
        return reply.header("Connection", "close").code(408).send({ error: "截图上传超时，请重试" });
      }
      if (error.statusCode === 413) {
        return reply.code(413).send({ error: `截图不能超过 ${inputImageByteLimit / 1024} KiB，请裁剪或选择较小文件` });
      }
    }
    const status = error instanceof RequestError ? error.status : isBusy(error) || isIndexBusy(error) ? 503 : error.statusCode ?? 500;
    const publicError = error instanceof RequestError &&
      (error.errorCode === "MEMORY_INDEX_UNAVAILABLE" || isProjectChangesFailure(error.errorCode) || isLocalWorkstationRoute(route) && error.errorCode);
    if (status >= 500 && !publicError) app.log.error(error);
    return reply.code(status).send({
      error: status >= 500 && !publicError ? "工作机服务处理失败" : error.message,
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
  function canApproveRemotely(request: FastifyRequest) {
    return remoteApprovalEnabled() && remoteRequests.get(request.raw) === activeRemote;
  }
  // The page keeps the token in origin-scoped storage and sends it as a header. Unlike a cookie it never
  // reaches other ports on this host, and a cross-site page cannot attach it without a CORS preflight.
  function localApprovalToken(request: FastifyRequest) {
    return request.headers[localApprovalHeader];
  }
  function canApprove(request: FastifyRequest) {
    if (remoteRequests.has(request.raw)) return canApproveRemotely(request);
    return localToolApprovalsEnabled && Boolean(localGate?.valid(localApprovalToken(request)));
  }
  function isLocalRequest(request: FastifyRequest) {
    return !remoteRequests.has(request.raw);
  }
  function toolAuthCapabilityFor(request: FastifyRequest): {
    enabled: boolean;
    reason?: "local_only" | "local_disabled" | "local_unlock_required";
  } {
    if (!isLocalRequest(request)) return { enabled: false, reason: "local_only" };
    if (!localToolAuthEnabled) return { enabled: false, reason: "local_disabled" };
    if (!localGate?.valid(localApprovalToken(request))) return { enabled: false, reason: "local_unlock_required" };
    return { enabled: true };
  }
  function requireLocalToolAuth(request: FastifyRequest, requireExpectedWorkstation = false) {
    requireTrustedRead(request);
    if (!isLocalRequest(request)) {
      throw new RequestError(403, "工具认证仅支持在工作机本机操作", "TOOL_AUTH_LOCAL_ONLY");
    }
    if (!localToolAuthEnabled) {
      throw new RequestError(403, "工作机未开启本机工具认证，请在配置中设置 localToolAuth: true（或 localToolApprovals: true）", "LOCAL_TOOL_AUTH_DISABLED");
    }
    if (!localGate?.valid(localApprovalToken(request))) {
      throw new RequestError(403, "请先通过本机确认码授权此页面后再操作工具认证", "LOCAL_APPROVAL_REQUIRED");
    }
    if (requireExpectedWorkstation) {
      const expected = request.headers[expectedWorkstationHeader];
      if (typeof expected !== "string" || !isUuid4(expected)) {
        throw new RequestError(400, "缺少有效的预期工作机 UUID");
      }
    }
  }
  function canWriteMemoryRemotely(request: FastifyRequest) {
    return isLocalRequest(request) || memoryConfig.remoteWrites;
  }
  function memoryIndexProblem(request: FastifyRequest) {
    if (!indexFailure) return;
    const { action, canRecover } = indexFailure.error;
    const message = !canRecover ? "暂时无法安全重建记忆索引。请在本机核对启动日志及 memory.indexDatabasePath。也可将该配置指向新的空路径，再重启工作台。"
      : !isLocalRequest(request) ? "记忆索引暂不可用。请在该工作机的本机工作台打开记忆中心进行恢复。"
        : action === "reopen" ? "记忆索引暂时无法打开。处理占用或文件权限后，可在这里重新打开索引。"
          : "记忆索引暂不可用。可以在这里备份旧索引并重建。";
    return { message, canRecover, recoveryId: indexFailure.id, ...(action ? { action } : {}) };
  }
  function startMemorySweep() {
    if (!memory || memorySweep) return;
    memorySweep = setInterval(() => {
      if (closing) return;
      void memory?.reconcileInBackground().catch(error => {
        app.log.warn({ err: error }, "无法更新派生记忆索引");
      });
    }, memoryReconcileMs).unref();
  }
  function recoverMemoryIndex(recoveryId: string) {
    if (!indexFailure && completedRecoveryId === recoveryId) return;
    if (indexFailure?.id !== recoveryId) {
      throw new RequestError(409, "索引状态已变化，请刷新后重新确认", "MEMORY_INDEX_RECOVERY_STALE");
    }
    const blocked = () => new RequestError(409, "无法安全恢复索引，请改用独立的空索引路径后重启工作台",
      "MEMORY_INDEX_RECOVERY_BLOCKED");
    const { action } = indexFailure.error;
    if (!action) throw blocked();
    let candidate: MemoryService | undefined;
    try {
      candidate = openMemory(store, action === "rebuild");
      if (action === "rebuild") candidate.reindex();
      else candidate.reconcile();
    } catch (error) {
      candidate?.close();
      console.warn("无法恢复派生记忆索引。", error);
      if (error instanceof MemoryIndexVerificationError) {
        indexFailure = { error, id: recoveryId };
        throw blocked();
      }
      if (error instanceof MemoryIndexOpenError && error.action === "rebuild" && action !== "rebuild") {
        noteIndexFailure(error);
        throw new RequestError(409, "索引状态已变化，请刷新后重新确认", "MEMORY_INDEX_RECOVERY_STALE");
      }
      throw new RequestError(503, "记忆索引恢复未完成，请查看本机启动日志后重试", "MEMORY_INDEX_UNAVAILABLE");
    }
    memory = candidate;
    indexFailure = undefined;
    completedRecoveryId = recoveryId;
    memoryWriter?.start();
    startMemorySweep();
  }

  async function reconcileMemoryAtStartup() {
    // Only index-side locks are retryable here. A failure from the authoritative store stays fatal.
    for (const backoff of [50, 150]) {
      if (closing) return;
      try { memory?.reconcile(); return; }
      catch (error) { if (!(error instanceof MemoryIndexOpenError) || !isIndexBusy(error)) throw error; }
      await sleep(backoff);
    }
    if (!closing) memory?.reconcile();
  }
  function write(request: FastifyRequest, target: string, input: object, action: () => {
    status: number; body: Record<string, unknown>;
  }) {
    return writeCommand(text(request.headers["idempotency-key"], "Idempotency-Key", 128), target, input, action);
  }

  function writeCommand(requestId: string, target: string, input: object, action: () => {
    status: number; body: Record<string, unknown>;
  }) {
    const result = store.command(actor, requestId, target, input, () => {
      if (closing) throw new RequestError(503, "工作机调度不可用");
      return action();
    });
    if (typeof result.body.taskId === "string") {
      notifyTaskEvent(result.body.taskId);
      memory?.scheduleTask(result.body.taskId);
    }
    schedule();
    return result;
  }

  async function writeDispatch(...[request, target, input, action]: Parameters<typeof write>) {
    const dispatchAction = () => {
      try {
        return action();
      } catch (error) {
        if (error instanceof RequestError && (error.status === 400 || error.status === 404) && !error.errorCode) {
          throw new RequestError(error.status, error.message, "DISPATCH_REJECTED");
        }
        throw error;
      }
    };
    for (let attempt = 0; ; attempt++) {
      try {
        return write(request, target, input, dispatchAction);
      } catch (error) {
        if (error instanceof MemoryIndexRefresh) {
          if (attempt === 2) throw new RequestError(409, "记忆文件持续变化，请重新预览", "CONTEXT_PREVIEW_STALE");
          // The failed admission has rolled back. Refresh only derived data, then re-read live files and check the
          // command receipt again before freezing anything.
          error.apply();
          await yieldToRequests();
          continue;
        }
        throw error;
      }
    }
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
    if (project && directory) {
      for (const tool of config.tools) {
        if (!available(tool) || resumeCapabilities.get(handshakeKey(tool.id, project.cwd, project.id))?.supported === false) continue;
        const scope = sessionScopes(project, tool, directory);
        scopes.set(tool.id, scope);
      }
    }
    const resumeRevision = createHash("sha256").update(JSON.stringify([...scopes])).digest("hex");
    return { project, directory, resumeRevision, scopes };
  }

  function unconfirmedResumeTools(taskId: string, project: Project) {
    const now = Date.now();
    return config.tools.flatMap(tool => {
      const key = handshakeKey(tool.id, project.cwd, project.id);
      const known = resumeCapabilities.get(key);
      const epoch = toolAuthEpoch(tool.id);
      const ongoing = handshakeProbes.get(`${epoch}:${key}`) ?? handshakeProbes.get(`${epoch}:${key}:account`);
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
      return [projectHandshake(tool, project.id, true)];
    });
    if (probes.length) return Promise.all(probes);
  }

  app.get("/api/health", async (_request, reply) => {
    reply.header("Cache-Control", "no-store");
    return { status: "ready" };
  });

  app.get("/api/push", { exposeHeadRoute: false }, async request => {
    const { approvalNotifications, ...status } = push.status();
    if (isLocalRequest(request) && status.publicKey && paConfig.enabled && paConfig.followUp) {
      const selected = new Set(store.push.paSubscriptionIds());
      return { ...status, paNotifications: true, subscriptions: status.subscriptions.map(device =>
        selected.has(String(device.id)) ? { ...device, paNotifications: true } : device) };
    }
    return { ...status, ...(approvalNotifications && canApproveRemotely(request) ? { approvalNotifications } : {}) };
  });
  app.post("/api/push/subscriptions", async request => {
    const subscription = readPushSubscription(body(request));
    if (subscription.approvalNotifications && !canApproveRemotely(request)) throw new RequestError(403, "此入口未启用审批通知");
    return push.subscribe(subscription);
  });
  app.post("/api/push/subscriptions/revoke", async request => {
    const id = text(body(request).id, "设备订阅 ID", 36);
    return push.revoke(id);
  });

  registerArtifactRoutes(app, {
    reader: createArtifactReader({ store, projects, artifactRoots: config.artifactRoots, isPrivate: isPrivateArtifact }),
    requireTrustedRead,
  });
  registerProjectChangeRoutes(app, {
    projects, requireTrustedRead, canReadOutsideProject: canManageProjects,
    isPrivateFile: isPrivateWorkstationFile, isPrivateLocation,
  });

  const readers = registerSessionReaders(app, {
    projects, store, requireTool, requireTrustedRead,
    access: request => remoteRequests.has(request.raw)
      ? (config.remoteSessionRead && activeRemote && remoteRequests.get(request.raw) === activeRemote ? activeRemote : undefined)
      : app,
    openReader: options.openReader, timeoutMs: Math.min(14_000, config.timeoutMs),
  });

  function requirePaAccess(request: FastifyRequest) {
    const remote = remoteRequests.get(request.raw);
    if (remote && !paConfig.enabled) throw new RequestError(404, "未找到入口");
    requireTrustedRead(request);
    const origin = remote?.endpoint.origin ?? `http://${request.headers.host}`;
    if (request.headers.origin && request.headers.origin !== origin) {
      throw new RequestError(403, "请求来源不受信任");
    }
    return !remote;
  }
  registerPaRoutes(app, pa, requirePaAccess, organizer);
  registerPaOrganizeRoutes(app, organizer, requirePaAccess);
  app.post("/api/pa/attention/device", async request => {
    if (!isLocalRequest(request)) throw new RequestError(404, "未找到入口");
    requirePaAccess(request);
    const { id, enabled, subscription } = body(request);
    if (typeof enabled !== "boolean" || !subscription || typeof subscription !== "object" || Array.isArray(subscription))
      throw new RequestError(400, "请提供当前浏览器的推送订阅和提醒选择");
    if (enabled && (!paConfig.enabled || !paConfig.followUp || !push.status().publicKey))
      throw new RequestError(409, "请先启用 PA 主动跟进和工作机推送");
    const proof = readPushSubscription(subscription as Record<string, unknown>);
    if (!store.push.setPaSubscription(text(id, "设备订阅 ID", 36), proof, enabled))
      throw new RequestError(409, "当前设备的订阅已变化，请刷新并重新确认");
    return { enabled };
  });

  app.get("/api/bootstrap", async request => {
    const now = Date.now();
    const queue = store.queueSummary();
    const targets = projects.listDispatchTargets();
    const entries = targets.filter(project => project.kind !== "assistant");
    const assistant = targets.find(project => project.kind === "assistant");
    const hasImageCapabilities = handshakeSnapshots.values().some(entry =>
      entry.expiresAt > now && entry.snapshot.imagePrompt !== undefined);
    const imageCapabilities = !hasImageCapabilities ? [] : targets.flatMap(project => {
      if (project.archived || (project.kind === "assistant" && !project.directoryIdentity)) return [];
      const binding = projectDirectoryBinding(project.cwd);
      if (!binding) return [];
      const key = workspaceKey(project.id, binding);
      const cachedEntries = config.tools.flatMap(tool => {
        const cached = handshakeSnapshots.get(JSON.stringify([tool.id, key]));
        return cached && cached.expiresAt > now && cached.snapshot.imagePrompt !== undefined ? [[tool.id, cached] as const] : [];
      });
      if (!cachedEntries.length) return [];
      try { projects.requireActive(project.id); }
      catch (error) {
        if (error instanceof RequestError) return [];
        throw error;
      }
      return [{ id: project.id, tools: new Map(cachedEntries) }];
    });
    return {
      ...(paConfig.enabled ? { personalAgent: { ...pa.info(),
        ...(organizer.projectIds().length ? { organizeProjectIds: organizer.projectIds() } : {}) } }
        : isLocalRequest(request) && store.deletedPaChecks().length ? { personalAgent: { enabled: false, recoveryOnly: true } } : {}),
      ...(assistant ? { assistant: { id: assistant.id, kind: assistant.kind, name: assistant.name,
        ...projectAvailability(assistant, projects.platform) } } : {}),
      ...(projects.assistantConflict ? { assistantConflict: true } : {}),
      workstationUuid: store.memoryIdentity().workstationUuid,
      capabilities: {
        independentReview: true, reviewRevision: true, projectFileReferences: true, composerSettings: true,
        taskLifecycle: true, taskTitleEditing: true, sessionMove: true,
        sessionRead: readers.allowed(request), externalHandoff: true,
        assignmentRecovery: true, localExecutionConfirmation: isLocalRequest(request),
        toolAuth: toolAuthCapabilityFor(request), ...(memory ? {
        contextCompiler: true, memoryWrites: Boolean(memoryWriter?.writable && canWriteMemoryRemotely(request)),
      } : {}) },
      ...(memory ? { memory: {
        inboxCount: memoryWriter?.inboxCount() ?? 0,
        inboxDecisionRevision: memoryWriter?.inboxDecisionRevision() ?? 0,
      } }
        : indexFailure ? { memory: { inboxCount: 0, indexProblem: memoryIndexProblem(request) } } : {}),
      reviewDefaults: reviews.defaults(),
      projectManagement: canManageProjects(request),
      handoffMaterials: true,
      sessionPreview: true,
      sessionTelemetry: true,
      assignmentStopping: true,
      taskDetailCompact: true,
      ...(canApprove(request) ? { toolApprovals: true }
        : localToolApprovalsEnabled && isLocalRequest(request) ? { localApprovalUnlock: true } : {}),
      projects: [...entries.map(project => {
        const { id, name, previousId, archived } = project;
        return { id, name, ...(previousId ? { previousId } : {}), ...(archived ? { archived } : {}),
          ...projectAvailability(project, projects.platform) };
      }), ...store.deletedProjectNames().map(project => ({ ...project, archived: true }))],
      tools: config.tools.map(tool => {
        const cachedEntries = imageCapabilities.flatMap(project => {
          const cached = project.tools.get(tool.id);
          return cached ? [[project.id, cached] as const] : [];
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

  app.get<{ Querystring: Record<string, unknown> }>("/api/tasks/sidebar", { exposeHeadRoute: false }, async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { ids } = request.query;
    if (typeof ids !== "string" || ids.length > taskSidebarLimit * 37 - 1) {
      throw new RequestError(400, "无效的侧栏任务 ID");
    }
    const taskIds = ids.split(",");
    if (taskIds.some(id => !uuidPattern.test(id))) throw new RequestError(400, "无效的侧栏任务 ID");
    return { workstationUuid: store.memoryIdentity().workstationUuid, ...store.sidebarTasks(taskIds) };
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
    const entries = projects.listDispatchTargets();
    const overviewProjects = [...entries.map(({ id, name, kind }) => ({ id, name, ...(kind ? { kind } : {}) })), ...store.deletedProjectNames()];
    const overviewTools = config.tools.map(({ id, name }) => ({ id, name }));
    const assistant = entries.find(entry => entry.kind === "assistant");
    const projectNames = new Map(overviewProjects.map(({ id, name }) =>
      [id, assistant && id !== assistant.id && name === assistant.name ? name + "（项目）" : name]));
    const toolNames = new Map(overviewTools.map(({ id, name }) => [id, name]));
    const recoverableProjectIds = entries
      .filter(project => !project.archived && !projectAvailability(project, projects.platform).directoryUnavailable)
      .map(project => project.id);
    const snapshot = store.overview(query, recoverableProjectIds);
    const sections = Object.fromEntries(Object.entries(snapshot.sections).map(([section, { items, nextCursor }]) => [
      section, { nextCursor, items: items.map(item => ({ ...item,
        projectName: projectNames.get(item.projectId) ?? item.projectId,
        toolName: toolNames.get(item.toolId) ?? item.toolId,
      })) },
    ]));
    const pendingApprovals = canApprove(request) && !query.section ? Array.from(live.values()).flatMap(current => {
      if (current.stopRequested || !current.approvals) return [];
      return Array.from(current.approvals.values()).filter(approval => approval.active()).map(approval => {
        const { requestId, requestedAt, expiresAt } = approval.notice;
        const { projectId, toolId, objective, childKey, locator } = approval;
        const childTitle = childKey && current.subagents?.find(item => item.childKey === childKey)?.title;
        return { taskId: current.taskId, assignmentId: current.assignmentId, requestId, locator, projectId, toolId, objective,
          ...(childKey ? { childKey, childTitle } : {}), requestedAt, expiresAt,
          projectName: projectNames.get(projectId) ?? projectId, toolName: toolNames.get(toolId) ?? toolId };
      });
    }) : undefined;
    return { ...snapshot, sections, projects: overviewProjects, tools: overviewTools,
      workstationUuid: store.memoryIdentity().workstationUuid, capabilities: { taskLifecycle: true, taskTitleEditing: true, sessionMove: true },
      projectManagement: canManageProjects(request),
      // The sidebar lists every active task by its last message; a section page needs only its own rows.
      ...(query.section ? {} : { tasks: store.recentTasks() }),
      ...(pendingApprovals === undefined ? {} : { pendingApprovals }) };
  });

  registerProjectManagementRoutes(app, { projects, requireTool, config, discoveryCwd, write,
    replay: (request, target, input) => store.commandReplay(actor, text(request.headers["idempotency-key"], "Idempotency-Key", 128),
      target, input),
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/api/projects/:id/files", async (request, reply) => {
      requireTrustedRead(request);
      reply.header("Cache-Control", "no-store");
      const project = projects.requireActive(request.params.id);
      const query = request.query.q ?? "";
      const outsideProject = isWorkstationFileQuery(query);
      if (outsideProject && !canManageProjects(request)) {
        throw new RequestError(403, "此入口未启用项目管理，不能浏览项目外的文件", "PROJECT_MANAGEMENT_DISABLED");
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      reply.raw.once("close", cancel);
      try {
        const { root, fileReferenceBinding } = identifyFileReferenceDirectory(project.cwd, store.memoryIdentity().workstationUuid,
          project.id);
        try {
          const candidates = outsideProject ? await completeWorkstationFiles(query, controller.signal)
            : await completeProjectFiles(root, query, controller.signal);
          return { ...candidates, fileReferenceBinding };
        } finally {
          if (!controller.signal.aborted) {
            const current = identifyFileReferenceDirectory(projectForFileReferences(project.id, fileReferenceBinding).cwd,
              store.memoryIdentity().workstationUuid, project.id);
            if (!sameFileReferenceBinding(fileReferenceBinding, current.fileReferenceBinding)) throw referenceBindingChanged();
          }
        }
      } catch (error) {
        if (error instanceof FileReferenceBindingChanged) throw referenceBindingChanged();
        throw error;
      } finally {
        reply.raw.off("close", cancel);
      }
    },
  );

  app.register(async uploads => {
    uploads.addContentTypeParser(["image/png", "image/jpeg"], { parseAs: "buffer", bodyLimit: inputImageByteLimit },
      (_request, data, done) => done(null, data));
    for (const path of [imageUploadPath, boundWorkstationPath(imageUploadPath)]) {
      uploads.post<{ Params: { id: string }; Querystring: Record<string, unknown>; Body: Buffer }>(path, {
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
    }
  });

  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/api/tools/:id/status", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      requireTrustedRead(request);
      const tool = findTool(text(request.params.id, "toolId", 128));
      const projectId = request.query.projectId == null ? undefined : text(request.query.projectId, "projectId", 128);
      const project = projectId ? projects.requireActive(projectId) : projects.defaultProject();
      let workspace: ToolWorkspace;
      try {
        workspace = project ? projects.toolWorkspace(project.id) : projects.systemToolWorkspace(discoveryCwd);
        workspace.check();
      } catch (error) {
        throw new RequestError(422, error instanceof Error ? error.message : "工具目录不可用");
      }
      const toolDescription = { id: tool.id, name: tool.name, available: available(tool) };
      const sections = (): Promise<ToolStatusSnapshot> => {
        const handshake: StatusSection = { title: "工具握手", source: "ACP initialize", state: "unavailable", metrics: [] };
        if (!toolDescription.available) {
          const checkedAt = new Date().toISOString();
          return Promise.resolve({ checkedAt, sections: [{ ...handshake, checkedAt }] });
        }
        const startedEpoch = toolAuthEpoch(tool.id);
        const key = JSON.stringify([startedEpoch, tool.id, workspace.key]);
        const ongoing = statusProbes.get(key);
        if (ongoing) return ongoing;
        if (statusProbes.size >= 4) throw new RequestError(409, "正在读取工具状态，请稍后重试");
        const transport = toolHandshake(tool, workspace, request.query.refresh === "1", true);
        // The account behind a native tool can change without changing its launch arguments.
        const provider = readProviderStatus(tool, workspace).catch((error): StatusSection[] => {
          if (error instanceof ToolFailure) throw error;
          return [{ title: "提供商状态", source: "原生工具接口", state: "failed", checkedAt: new Date().toISOString(), metrics: [] }];
        });
        const probe = Promise.all([transport, provider]).then(([local, native]): ToolStatusSnapshot => {
          workspace.check();
          const account = mergedToolAccount(tool.id, local);
          return {
            checkedAt: new Date().toISOString(), sections: [local.section, ...account.sections, ...native],
            ...(account.summary ? { accountSummary: account.summary } : {}),
            ...(local.authCapability ? { auth: local.authCapability } : {}),
            ...(typeof local.imagePrompt === "boolean" && local.section.checkedAt ? {
              imagePrompt: local.imagePrompt, imagePromptExpiresAt: Date.parse(local.section.checkedAt) + toolStatusTtlMs,
            } : {}),
          };
        }).finally(() => statusProbes.delete(key));
        statusProbes.set(key, probe);
        return probe;
      };
      let native: ToolStatusSnapshot;
      try { native = await sections(); workspace.check(); }
      catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(422, error instanceof Error ? error.message : "工具目录不可用");
      }
      return {
        tool: toolDescription,
        ...store.toolActivity(tool.id, projectId),
        preferences: projectId ? store.toolPreferences(projectId, tool.id) : {},
        ...native,
      };
    },
  );

  app.get<{ Params: { id: string } }>("/api/tools/:id/auth", async request => {
    requireLocalToolAuth(request);
    const tool = findTool(text(request.params.id, "toolId", 128));
    const operation = toolAuth.get(tool.id);
    const { summary } = mergedToolAccount(tool.id);
    return {
      ...(operation ? { operation } : {}),
      ...(summary ? { accountSummary: summary } : {}),
    };
  });

  // Auth runs in the same directory the tool status was read from.
  function authWorkspace(projectId?: string): ToolWorkspace {
    const project = projectId ? projects.requireActive(projectId) : projects.defaultProject();
    try {
      const workspace = project ? projects.toolWorkspace(project.id) : projects.systemToolWorkspace(discoveryCwd);
      workspace.check();
      return workspace;
    } catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : "工具目录不可用");
    }
  }

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/login", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    if (!available(tool)) throw new RequestError(409, "当前工具入口不可用，无法发起认证", "TOOL_UNAVAILABLE");
    const input = body(request);
    for (const key of Object.keys(input)) {
      if (key !== "methodId" && key !== "projectId" && key !== "switchAccount") {
        throw new RequestError(400, "无效的认证请求参数");
      }
    }
    const methodId = text(input.methodId, "methodId", 128);
    const projectId = input.projectId === undefined ? undefined : text(input.projectId, "projectId", 128);
    if (input.switchAccount !== undefined && typeof input.switchAccount !== "boolean") {
      throw new RequestError(400, "switchAccount 必须是布尔值");
    }
    const operation = await toolAuth.startLogin(tool, {
      workspace: authWorkspace(projectId), methodId, switchAccount: input.switchAccount === true,
    });
    return reply.code(202).send({ operation });
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/logout", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    if (!available(tool)) throw new RequestError(409, "当前工具入口不可用，无法退出登录", "TOOL_UNAVAILABLE");
    const input = body(request);
    for (const key of Object.keys(input)) {
      if (key !== "projectId") throw new RequestError(400, "无效的退出登录参数");
    }
    const projectId = input.projectId === undefined ? undefined : text(input.projectId, "projectId", 128);
    const operation = await toolAuth.startLogout(tool, { workspace: authWorkspace(projectId) });
    return reply.code(202).send({ operation });
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/auth/cancel", async (request, reply) => {
    requireLocalToolAuth(request, true);
    const tool = findTool(text(request.params.id, "toolId", 128));
    const input = body(request);
    if (Object.keys(input).length !== 1 || typeof input.operationId !== "string" || !uuidPattern.test(input.operationId)) {
      throw new RequestError(400, "无效的认证操作 ID");
    }
    const operation = await toolAuth.cancel(tool.id, input.operationId);
    return reply.send({ operation });
  });

  app.post<{ Params: { id: string } }>("/api/tools/:id/preferences", async (request, reply) => {
    const toolId = text(request.params.id, "toolId", 128);
    const value = body(request);
    const projectId = text(value.projectId, "projectId", 128);
    const kind = readDispatchTargetKind(value.kind);
    const preferences = readPreferences(value);
    const receipt = write(request, `/api/tools/${toolId}/preferences`, {
      ...(kind === "assistant" ? { kind } : {}), projectId, ...preferences,
    }, () => {
      requireDispatchTargetKind(projectId, kind);
      const project = projects.requireActive(projectId, true);
      findTool(toolId);
      return { status: 200, body: { preferences: store.saveToolPreferences(project.id, toolId, preferences) } };
    });
    return reply.code(receipt.status).send(receipt.body);
  });

  for (const path of [taskLifecyclePath, boundWorkstationPath(taskLifecyclePath)]) {
    app.post<{ Params: { id: string } }>(path, (request, reply) => {
      requireTrustedRead(request);
      const id = text(request.params.id, "任务 ID", 128);
      const input = body(request);
      const { action } = input;
      if (Object.keys(input).length !== 1 || (action !== "archive" && action !== "unarchive" && action !== "delete")) {
        throw new RequestError(400, "请选择归档、恢复或删除任务");
      }
      const receipt = write(request, taskLifecyclePath.replace(":id", encodeURIComponent(id)), { action }, () => ({
        status: 200, body: store.changeTaskLifecycle(id, action),
      }));
      return reply.code(receipt.status).send(receipt.body);
    });
  }

  for (const path of [taskTitlePath, boundWorkstationPath(taskTitlePath)]) {
    app.post<{ Params: { id: string } }>(path, (request, reply) => {
      requireTrustedRead(request);
      if (path === taskTitlePath && request.headers[expectedWorkstationHeader] === undefined) {
        throw new RequestError(400, "修改任务标题需要绑定工作机 UUID");
      }
      const id = text(request.params.id, "任务 ID", 128);
      const input = body(request);
      const { expectedTitle } = input;
      if (Object.keys(input).length !== 2 || (expectedTitle !== null && typeof expectedTitle !== "string")) {
        throw new RequestError(400, "需要标题和原自定义标题");
      }
      const title = typeof input.title === "string" ? input.title.trim() : input.title;
      if (typeof title === "string" && /[\x00-\x1f\x7f\u0085\u2028\u2029]/u.test(title)) {
        throw new RequestError(400, "任务标题必须为单行");
      }
      const normalized = { title: text(title, "任务标题", 160), expectedTitle };
      const receipt = write(request, taskTitlePath.replace(":id", encodeURIComponent(id)), normalized, () => ({
        status: 200, body: store.renameTask(id, normalized.title, expectedTitle),
      }));
      return reply.code(receipt.status).send(receipt.body);
    });
  }

  function readTaskVersion(value: unknown, name = "expectedTaskVersion") {
    const version = text(value, name, 64);
    if (!/^[a-f0-9]{64}$/.test(version)) throw new RequestError(400, `无效的 ${name}`);
    return version;
  }

  function readTaskTarget(value: unknown, versioned: true): MoveTarget;
  function readTaskTarget(value: unknown, versioned: false): ForkTarget;
  function readTaskTarget(value: unknown, versioned: boolean): MoveTarget | ForkTarget {
    const target = value as Record<string, unknown> | null;
    if (!target || typeof target !== "object" || Array.isArray(target)) throw new RequestError(400, "需要目标任务");
    const keys = Object.keys(target);
    if (keys.length === 1 && keys[0] === "new") {
      const created = target.new as Record<string, unknown> | null;
      if (!created || typeof created !== "object" || Array.isArray(created) || Object.keys(created).some(key => key !== "title")) {
        throw new RequestError(400, "无效的新任务");
      }
      const title = typeof created.title === "string" ? created.title.trim() : created.title;
      if (title === undefined || title === "") return { new: {} };
      if (typeof title === "string" && /[\x00-\x1f\x7f\u0085\u2028\u2029]/u.test(title)) {
        throw new RequestError(400, "任务标题必须为单行");
      }
      return { new: { title: text(title, "任务标题", 160) } };
    }
    const taskId = text(target.taskId, "目标任务 ID", 128);
    if (keys.length !== (versioned ? 2 : 1)) throw new RequestError(400, "无效的目标任务");
    return versioned ? { taskId, expectedTaskVersion: readTaskVersion(target.expectedTaskVersion, "目标任务版本") } : { taskId };
  }

  /** The single move path for the move/merge routes and confirmed PA organize suggestions. */
  function moveCommand(move: OrganizeMove, inTransaction?: () => void) {
    const { requestId, sourceTaskId, merge, sessionKeys, target, expectedTaskVersion } = move;
    const normalized = { ...(sessionKeys ? { sessionKeys } : {}), target, expectedTaskVersion };
    const route = (merge ? taskMergePath : sessionMovePath).replace(":id", encodeURIComponent(sourceTaskId));
    const receipt = writeCommand(requestId, route, normalized, () => {
      const body = store.moveSessions(sourceTaskId, sessionKeys ?? "all", target, expectedTaskVersion);
      inTransaction?.();
      return { status: 200, body };
    });
    // writeCommand() refreshes the source task. The destination changed in the same transaction.
    const { targetTaskId } = receipt.body;
    if (typeof targetTaskId === "string") {
      notifyTaskEvent(targetTaskId);
      memory?.scheduleTask(targetTaskId);
    }
    return receipt;
  }

  for (const [route, merge] of [[sessionMovePath, false], [taskMergePath, true]] as const) {
    for (const path of [route, boundWorkstationPath(route)]) {
      app.post<{ Params: { id: string } }>(path, (request, reply) => {
        requireTrustedRead(request);
        const id = text(request.params.id, "任务 ID", 128);
        const input = body(request);
        const fields = merge ? ["target", "expectedTaskVersion"] : ["sessionKeys", "target", "expectedTaskVersion"];
        if (Object.keys(input).some(key => !fields.includes(key))) {
          throw new RequestError(400, merge ? "合并任务只接受目标任务和任务版本" : "移动会话只接受会话、目标任务和任务版本");
        }
        let sessionKeys: string[] | undefined;
        if (!merge) {
          if (!Array.isArray(input.sessionKeys) || !input.sessionKeys.length || input.sessionKeys.length > 256) {
            throw new RequestError(400, "请选择要移动的会话");
          }
          sessionKeys = [...new Set(input.sessionKeys.map(key => text(key, "会话", 2048)))].sort();
        }
        const target = readTaskTarget(input.target, true);
        const expectedTaskVersion = readTaskVersion(input.expectedTaskVersion);
        const receipt = moveCommand({ requestId: text(request.headers["idempotency-key"], "Idempotency-Key", 128),
          sourceTaskId: id, merge, sessionKeys, target, expectedTaskVersion });
        return reply.code(receipt.status).send(receipt.body);
      });
    }
  }

  app.get<{ Params: { id: string } }>(assignmentLocatePath, async request => {
    requireTrustedRead(request);
    const taskId = store.assignmentTaskId(text(request.params.id, "派发 ID", 128));
    if (!taskId) throw new RequestError(404, "找不到派发");
    return { taskId };
  });

  app.get<{ Params: { id: string } }>("/api/tasks/:id/events", { exposeHeadRoute: false }, async (request, reply) => {
    requireTrustedRead(request);
    const { id } = request.params;
    const includeApproval = canApprove(request);
    const sentParts = new Map<string, number>();
    const sentSubagents = new Map<string, number>();
    function project(rawFrame: unknown) {
      const { snapshot, partRevisions } = rawFrame as ReturnType<typeof taskEventFrame>;
      const dropApprovals = includeApproval && !canApprove(request);
      function projectAssignment(item: ReturnType<typeof liveSnapshot>, isTerminal: boolean) {
        let projected: Record<string, unknown> = dropApprovals ? stripAssignmentApprovals(item) : item;
        const knownParts = sentParts.get(item.assignmentId);
        if (knownParts === undefined || knownParts > item.partsRevision) {
          if (!isTerminal) sentParts.set(item.assignmentId, item.partsRevision);
        } else if (knownParts === item.partsRevision) {
          const { parts: _parts, ...rest } = projected;
          projected = rest;
        } else {
          const revisions = partRevisions.get(item.assignmentId);
          if (revisions) {
            const { parts: _parts, ...rest } = projected;
            projected = { ...rest, partsPatch: buildPartsPatch(item.parts, revisions, knownParts) };
          }
          if (!isTerminal) sentParts.set(item.assignmentId, item.partsRevision);
        }
        if (item.subagentsRevision !== undefined && item.subagents) {
          if (sentSubagents.get(item.assignmentId) === item.subagentsRevision) {
            const { subagents: _subagents, ...rest } = projected;
            projected = rest;
          } else if (!isTerminal) {
            sentSubagents.set(item.assignmentId, item.subagentsRevision);
          }
        }
        if (isTerminal) {
          sentParts.delete(item.assignmentId);
          sentSubagents.delete(item.assignmentId);
        }
        return projected;
      }
      const activeIds = new Set(snapshot.liveAssignments.map(item => item.assignmentId));
      const terminalIds = new Set((snapshot.terminalAssignments ?? []).map(item => item.assignmentId));
      for (const assignmentId of sentParts.keys()) {
        if (!activeIds.has(assignmentId) && !terminalIds.has(assignmentId)) {
          sentParts.delete(assignmentId);
          sentSubagents.delete(assignmentId);
        }
      }
      return {
        ...snapshot,
        liveAssignments: snapshot.liveAssignments.map(item => projectAssignment(item, false)),
        ...(snapshot.terminalAssignments ? {
          terminalAssignments: snapshot.terminalAssignments.map(item => projectAssignment(item, true)),
        } : {}),
      };
    }
    taskEvents.subscribe(includeApproval ? approvalEventKey(id) : id, reply,
      () => taskEventFrame(id, undefined, includeApproval), project);
    ensureTaskEventSweep();
    return reply;
  });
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
    const { view, ids, anchorId, bodies } = request.query;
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
    let compact: { anchorId?: string; includeBodies?: boolean } | undefined;
    if (view === "compact") {
      requireTrustedRead(request);
      if (anchorId !== undefined && (typeof anchorId !== "string" || !uuidPattern.test(anchorId))) {
        throw new RequestError(400, "无效的任务锚点");
      }
      if (bodies !== undefined && bodies !== "none") throw new RequestError(400, "无效的正文加载选项");
      compact = { anchorId, ...(bodies === "none" ? { includeBodies: false } : {}) };
    } else if (view !== undefined) throw new RequestError(400, "无效的任务读取方式");
    const projectId = store.task(id).projectId;
    const access = taskResumeAccess(projectId);
    const scopeLookup = (toolId: string) => access.scopes.get(toolId);
    const rawDetail = store.taskDetail(id, scopeLookup, scopeLookup, compact);
    const taskToolIds = [...new Set(rawDetail.assignments.map(item => item.toolId))];
    const accountAlerts = cachedTaskAccountAlerts(taskToolIds, access.project);
    const now = Date.now();
    const cachedCapabilities = (toolId: string, cwd: string) => {
      const entry = handshakeSnapshots.get(handshakeKey(toolId, cwd, projectId));
      return entry && entry.expiresAt > now ? entry.snapshot : undefined;
    };
    const filterCursorFork = (assignments: typeof rawDetail.assignments, cwd?: string,
      checked?: Map<string, HandshakeSnapshot | undefined>) => assignments.map(item => {
      if (!item.canCursorFork) return item;
      const capabilities = checked?.get(item.toolId) ?? (cwd ? cachedCapabilities(item.toolId, cwd) : undefined);
      if (capabilities && (capabilities.sessionList === false || capabilities.sessionFork === false)) {
        return { ...item, canCursorFork: undefined, forkPoints: [] };
      }
      return item;
    });
    const detail = {
      ...rawDetail,
      assignments: filterCursorFork(rawDetail.assignments, access.project?.cwd),
      resumeRevision: access.resumeRevision,
      ...(Object.keys(accountAlerts).length ? { accountAlerts } : {}),
    };
    const forkToolIds = [...new Set(detail.assignments.filter(item => item.canFork).map(item => item.toolId))];
    if (!access.project || !forkToolIds.length) return detail;
    requireTrustedRead(request);
    const projectCwd = access.project.cwd;
    const beforeWorkspaceKey = handshakeKey("", projectCwd, projectId);
    const checked = new Map(await Promise.all(forkToolIds.map(async toolId => {
      const tool = config.tools.find(item => item.id === toolId);
      const capabilities = tool ? await projectHandshake(tool, projectId) : undefined;
      return [toolId, capabilities] as const;
    })));
    const updated = taskResumeAccess(projectId);
    if (!updated.project || handshakeKey("", updated.project.cwd, projectId) !== beforeWorkspaceKey) checked.clear();
    const updatedLookup = (toolId: string) => updated.scopes.get(toolId);
    const current = store.taskDetail(id, updatedLookup, updatedLookup, compact);
    const updatedAlerts = cachedTaskAccountAlerts([...new Set(current.assignments.map(item => item.toolId))], updated.project);
    return {
      ...current,
      resumeRevision: updated.resumeRevision,
      ...(Object.keys(updatedAlerts).length ? { accountAlerts: updatedAlerts } : {}),
      assignments: filterCursorFork(current.assignments, updated.project?.cwd, checked).map(item => {
        if (!item.canFork) return item;
        const capabilities = checked.get(item.toolId);
        if (!capabilities?.sessionList || !capabilities.sessionResume ||
            (item.forkStatus !== "created" && !capabilities.sessionFork)) {
          return { ...item, canFork: undefined };
        }
        return item;
      }),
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
  app.get<{ Params: { id: string; assignmentId: string } }>(
    "/api/tasks/:id/assignments/:assignmentId/process-parts", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      requireTrustedRead(request);
      return store.processParts(request.params.id, request.params.assignmentId);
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
  for (const path of [commandReceiptPath, boundWorkstationPath(commandReceiptPath)]) {
    app.get<{ Params: { requestId: string } }>(path, async request => {
      const receipt = store.receipt(actor, request.params.requestId);
      if (!receipt) throw new RequestError(404, "未找到已提交回执", "COMMAND_RECEIPT_MISSING");
      return receipt.body;
    });
  }

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions/preview", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, sessionId } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    requireExternalSessions(project);
    const tool = requireTool(text(toolId, "toolId", 128));
    const { scope, previousScopes } = sessionScopes(project, tool);
    return { preview: store.sessionPreview(project.id, tool.id, scope, text(sessionId, "sessionId", 1024), previousScopes) };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions/telemetry", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, sessionId } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const { scope, previousScopes } = sessionScopes(project, tool);
    const id = text(sessionId, "sessionId", 1024);
    const state = store.queueSessionState(tool.id, id, true) ?? null;
    const active = state === "running" || state === "starting" ? [...live.values()].find(item => {
      const target = item.session;
      return target?.id === id && target.projectId === project.id && target.toolId === tool.id &&
        (target.scope === scope || previousScopes.includes(target.scope));
    }) : undefined;
    return { ...store.sessionTelemetry(project.id, tool.id, scope, id, previousScopes), state,
      ...(active ? { live: active.telemetry ?? null, liveStartedAt: active.startedAt } : {}) };
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/sessions", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, cursor } = request.query;
    const project = projects.requireActive(text(projectId, "projectId", 128));
    requireExternalSessions(project);
    const tool = requireTool(text(toolId, "toolId", 128));
    const page = cursor == null ? undefined : text(cursor, "cursor", sessionCursorLimit);
    const settings = projectDirectorySettings(project);
    const workspace = projects.toolWorkspace(project.id, settings);
    const key = JSON.stringify([workspace.key, settings, project.previousCwd, tool.id, page]);
    let probe = sessionListProbes.get(key);
    if (!probe) {
      if (sessionListProbes.size >= 4) throw new RequestError(409, "正在读取会话列表，请稍后重试");
      probe = listToolSessions(tool, {
        toolId: tool.id, cwd: project.cwd, previousCwd: project.previousCwd, cursor: page, timeoutMs: Math.min(config.timeoutMs, 8000),
        workspace,
      }).finally(() => sessionListProbes.delete(key));
      sessionListProbes.set(key, probe);
    }
    try {
      const result = await probe;
      workspace.check();
      return result;
    } catch (error) {
      throw new RequestError(422, error instanceof Error ? error.message : "读取会话列表失败");
    }
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/composer-defaults", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const project = projects.requireActive(text(request.query.projectId, "projectId", 128));
    const tool = requireTool(text(request.query.toolId, "toolId", 128));
    return store.composerDefaults(project.id, tool.id);
  });

  app.get<{ Querystring: Record<string, unknown> }>("/api/tool-options", async (request, reply) => {
    reply.header("Cache-Control", "no-store");
    requireTrustedRead(request);
    const { projectId, toolId, modelId, sessionId, useProjectDefaults, prefetch, refresh } = request.query;
    const { project, workspace, directoriesKey: initialDirectories } = projects.toolOptionsTarget(text(projectId, "projectId", 128));
    const tool = requireTool(text(toolId, "toolId", 128));
    const explicitModel = modelId == null ? undefined : text(modelId, "modelId", settingLimit);
    const explicitSessionId = sessionId == null ? undefined : text(sessionId, "sessionId", 1024);
    if (project.kind === "assistant" && explicitSessionId &&
        !store.hasDeliveredProjectSession(project.id, tool.id, explicitSessionId, sessionScopes(project, tool))) {
      throw new RequestError(400, "个人助理仅支持从任务历史续聊");
    }
    const defaults = useProjectDefaults === "1" ? store.toolPreferences(project.id, tool.id) : undefined;
    const defaultModel = explicitModel === undefined ? defaults?.modelId : undefined;
    const model = explicitModel ?? defaultModel;
    const projectReasoningEffort = model === defaults?.modelId ? defaults?.reasoningEffort : undefined;
    const cachedCommands = toolCommandsCache.get(JSON.stringify([workspace.key, tool.id, initialDirectories]));
    const response = ({ snapshot, checkedAt }: TimedToolSettings) => {
      return {
        ...snapshot, catalogCheckedAt: checkedAt,
        ...(projectReasoningEffort === undefined ? {} : { projectReasoningEffort }),
        ...(tool.defaultMode ? { defaultMode: tool.defaultMode } : {}),
        ...(cachedCommands?.length ? { availableCommands: cachedCommands } : {}),
      };
    };
    const allowPlanMode = approvalEnabled();
    const key = JSON.stringify([workspace.key, tool.id, model, explicitSessionId, initialDirectories, allowPlanMode]);
    const startedEpoch = toolAuthEpoch(tool.id);
    const probeKey = JSON.stringify([startedEpoch, key]);
    const forceRefresh = refresh === "1";
    const cached = forceRefresh ? undefined : settingsSnapshots.get(key);
    const now = Date.now();
    if (cached && now - cached.checkedAt < toolSettingsTtlMs) return response(cached);
    const directorySettings = projectDirectorySettings(project);
    const assertCurrent = () => {
      workspace.check();
      if (projectDirectoriesKey(project) !== initialDirectories) throw new ToolFailure("项目额外目录配置已变化，请重试");
    };
    const stale = cached && now - cached.checkedAt < toolSettingsMaxAgeMs ? cached : undefined;
    let probe = settingsProbes.get(probeKey);
    // Start speculative work only when nothing else is probing. The remaining slots serve interactive requests.
    const speculative = !forceRefresh && (prefetch === "1" || Boolean(stale));
    if (!probe && !closing && settingsProbes.size < (speculative ? 1 : maxConcurrentSettingsProbes)) {
      probe = (options.readSettings ?? readToolSettings)(tool, {
        toolId: tool.id, cwd: project.cwd, modelId: model, sessionId: explicitSessionId,
        allowPlanMode,
        timeoutMs: Math.min(config.timeoutMs, 8000),
        workspace,
        additionalDirectories: () => projects.additionalDirectoriesForSession(project.id, directorySettings),
      }).then(snapshot => {
        assertCurrent();
        const observed = { checkedAt: Date.now(), snapshot };
        if (startedEpoch === toolAuthEpoch(tool.id)) cacheToolSnapshot(settingsSnapshots, key, observed);
        return observed;
      }).catch(error => {
        if (startedEpoch === toolAuthEpoch(tool.id)) settingsSnapshots.delete(key);
        throw error;
      }).finally(() => settingsProbes.delete(probeKey));
      settingsProbes.set(probeKey, probe);
      if (stale) void probe.catch(() => {});
    }
    if (stale) {
      try { assertCurrent(); }
      catch (error) { throw new RequestError(422, error instanceof Error ? error.message : "工具目录不可用"); }
      return response(stale);
    }
    if (!probe) throw new RequestError(409, "正在读取工具选项，请稍后重试", "TOOL_OPTIONS_BUSY");
    try {
      const observed = await probe;
      assertCurrent();
      return response(observed);
    } catch (error) {
      const message = error instanceof Error ? error.message : "读取工具选项失败";
      throw new RequestError(422, defaultModel ? `${message}。可在「工具」页调整项目默认模型` : message);
    }
  });

  type PreviewView = "summary" | "full";
  function publicContextPreview({ compiledPrompt, previewDigest, manifest }: CompiledContext, view: PreviewView,
    fileReferenceInput?: FileReferenceInput) {
    if (view === "full") return { compiledPrompt, previewDigest, manifest,
      ...(fileReferenceInput ? { fileReferences: projectFilePaths(fileReferenceInput.instructionParts) } : {}) };
    return { summary: {
      mode: manifest.mode, staticTokens: manifest.staticTokens, memoryTokens: manifest.memoryTokens,
      includedCount: manifest.included.length, dynamicCount: manifest.included.filter(item => !item.static).length,
    } };
  }

  function contextFreezer(project: Project, toolId: string, instruction: string, context: ContextOptions,
    preview: boolean, fileReferenceInput?: FileReferenceInput, external?: ExternalHandoff,
    revision?: { revisionOfReviewId: string; revisionQuoteRange?: { start: number; end: number } }): FreezeContext {
    return draft => {
      const memory = getMemory(true);
      if (!memory) throw new RequestError(404, "工作机未启用上下文编译", "MEMORY_DISABLED");
      let compiled;
      try {
        const { previewDigest: _previewDigest, ...options } = context;
        compiled = memory.compile({ ...draft, project, toolId, query: instruction,
          context: options, deferIndexWrites: !preview });
        if (external) {
          const previewDigest = createHash("sha256")
            .update(JSON.stringify(["windrose-external-v1", compiled.previewDigest, external])).digest("hex");
          compiled = { ...compiled, previewDigest };
        }
        if (revision) {
          const previewDigest = createHash("sha256")
            .update(JSON.stringify(["windrose-review-revision-v1", compiled.previewDigest, revision])).digest("hex");
          compiled = { ...compiled, previewDigest };
        }
        if (fileReferenceInput) {
          const previewDigest = createHash("sha256")
            .update(JSON.stringify(["windrose-file-references-v1", compiled.previewDigest, fileReferenceInput])).digest("hex");
          compiled = { ...compiled, previewDigest };
        }
      } catch (error) {
        if (!preview && context.previewDigest && error instanceof RequestError && error.status === 422) {
          throw new RequestError(409, "上下文已变化，请重新预览后确认", "CONTEXT_PREVIEW_STALE");
        }
        throw error;
      }
      if (!preview && context.previewDigest && compiled.previewDigest !== context.previewDigest) {
        throw new RequestError(409, "上下文已变化，请重新预览后确认", "CONTEXT_PREVIEW_STALE");
      }
      return compiled;
    };
  }

  type DispatchVariant = "legacy" | "context";
  const dispatchSuffix = (variant: DispatchVariant) => variant === "legacy" ? "" : "/" + variant;

  function requireExternalSessions(project: Project) {
    if (project.kind === "assistant") throw new RequestError(400, "个人助理仅支持从任务历史续聊");
  }

  function projectForFileReferences(projectId: string, binding?: FileReferenceBinding, allowPreviousId = false) {
    try {
      return projects.requireActive(projectId, allowPreviousId);
    } catch (error) {
      if (binding && error instanceof RequestError && error.status === 400) throw referenceBindingChanged();
      throw error;
    }
  }

  function requireDispatchTargetKind(projectId: string, kind: ReturnType<typeof readDispatchTargetKind>) {
    // Replay receipts before checking today's target. Never resolve a stale
    // request in a different workspace that has since acquired the same ID.
    if ((kind === "assistant") !== projects.isAssistantTarget(projectId)) {
      throw new RequestError(400, "派发目标类型已变化，请重新选择项目或个人助理", "DISPATCH_REJECTED");
    }
  }

  async function dispatchNew(request: FastifyRequest, value: Record<string, unknown>, variant: DispatchVariant,
    preview: PreviewView | false = false) {
    const context = readContextOptions(value, Boolean(preview) || variant === "context");
    if (Object.hasOwn(value, "expectedTaskVersion")) {
      throw new RequestError(400, "任务版本仅用于默认续聊入口");
    }
    const projectId = text(value.projectId, "projectId", 128);
    const kind = readDispatchTargetKind(value.kind);
    const toolId = text(value.toolId, "toolId", 128);
    const collectDiffs = readCollectDiffs(value.collectDiffs, toolId);
    const { instruction, fileReferenceInput } = readDispatchInstruction(value);
    const imageId = value.imageId == null ? undefined : text(value.imageId, "imageId", 128);
    const sessionId = value.sessionId == null ? null : text(value.sessionId, "sessionId", 1024);
    let externalHandoff: ExternalHandoff | undefined;
    if (Object.hasOwn(value, "material")) {
      if ((value.material as { kind?: string } | null)?.kind !== "external") {
        throw new RequestError(400, "新任务可以选择已有会话，派发记录与结果来源限当前任务");
      }
      if (sessionId || imageId || fileReferenceInput) throw new RequestError(400, "跨机交接仅支持新会话和文字材料");
      if (!request.headers[expectedWorkstationHeader] && !request.routeOptions.url?.startsWith(boundWorkstationPrefix + "/")) {
        throw new RequestError(400, "跨机交接需要指定目标工作机");
      }
      try {
        externalHandoff = normalizeExternalHandoff(value.material);
        if (Buffer.byteLength(formatExternalHandoffPrompt(instruction, externalHandoff)) > handoffPromptByteLimit) {
          throw new Error("交接正文超过 128 KiB");
        }
      } catch (error) { throw new RequestError(400, error instanceof Error ? error.message : "无效交接材料"); }
    }
    if (value.resumeFromAssignmentId != null || value.sourceResultId != null || Object.hasOwn(value, "forkFromAssignmentId") ||
      Object.hasOwn(value, "sourceRange") || Object.hasOwn(value, "cursorId") ||
      Object.hasOwn(value, "revisionOfReviewId") || Object.hasOwn(value, "revisionQuoteRange")) {
      throw new RequestError(400, "新任务可以选择已有会话，派发记录与结果来源限当前任务");
    }
    const session = sessionId ? { sessionId } : {};
    const settings = readDispatchSettings(request, value, Boolean(preview), toolId, approvalEnabled());
    const action = () => {
      requireDispatchTargetKind(projectId, kind);
      const project = projectForFileReferences(projectId, fileReferenceInput?.fileReferenceBinding, true);
      if (sessionId) requireExternalSessions(project);
      const tool = requireTool(toolId);
      const fileReferences = fileReferenceInput && admitProjectFileReferences(project, store.memoryIdentity().workstationUuid, fileReferenceInput);
      const resume = sessionId ? { sessionId, resumeFromAssignmentId: null, ...sessionScopes(project, tool) } : undefined;
      const freezeContext = context && contextFreezer(project, toolId, instruction, context, Boolean(preview), fileReferences, externalHandoff);
      if (preview) return { status: 200,
        body: publicContextPreview(store.previewDispatch({ projectId: project.id }, toolId, instruction, null, resume, settings,
          undefined, { freezeContext: freezeContext!, externalHandoff }), preview, fileReferences) };
      return { status: 201,
        body: store.createTask(project.id, toolId, instruction, resume, settings, config.timeoutMs, imageId,
          collectDiffs, freezeContext, fileReferences,
          readClientSubmittedAt(value.clientSubmittedAt), externalHandoff) };
    };
    if (preview) return action();
    const payload = {
      ...(externalHandoff ? { material: externalHandoff } : {}),
      ...(kind === "assistant" ? { kind } : {}),
      projectId, toolId, instruction, ...session, ...settings, ...(imageId ? { imageId } : {}),
      ...fileReferenceInput,
      ...(collectDiffs ? { collectDiffs: true } : {}), ...(context ? { context } : {}),
    };
    return writeDispatch(request, "/api/tasks" + dispatchSuffix(variant),
      externalHandoff ? externalHandoffDigestInput(payload) as object : payload, action);
  }

  async function assign(request: FastifyRequest, id: string, value: Record<string, unknown>, mode: AssignmentRouteMode,
    variant: DispatchVariant, preview: PreviewView | false = false) {
    const context = readContextOptions(value, Boolean(preview) || variant === "context");
    const toolId = text(value.toolId, "toolId", 128);
    const collectDiffs = readCollectDiffs(value.collectDiffs, toolId);
    const { instruction, fileReferenceInput } = readDispatchInstruction(value);
    const imageId = value.imageId == null ? undefined : text(value.imageId, "imageId", 128);
    const sourceResultId = value.sourceResultId == null ? null : text(value.sourceResultId, "sourceResultId", 128);
    const sessionId = value.sessionId == null ? null : text(value.sessionId, "sessionId", 1024);
    const resumeFromAssignmentId = value.resumeFromAssignmentId == null
      ? null : text(value.resumeFromAssignmentId, "resumeFromAssignmentId", 128);
    const revisionOfReviewId = value.revisionOfReviewId === undefined
      ? undefined : text(value.revisionOfReviewId, "revisionOfReviewId", 128);
    let revisionQuoteRange: { start: number; end: number } | undefined;
    if (value.revisionQuoteRange !== undefined) {
      if (!revisionOfReviewId || !resumeFromAssignmentId || !isSourceRange(value.revisionQuoteRange)) {
        throw new RequestError(400, "审稿引用范围只用于带归因的续聊");
      }
      revisionQuoteRange = { start: value.revisionQuoteRange.start, end: value.revisionQuoteRange.end };
    }
    const revision = revisionOfReviewId ? { revisionOfReviewId, ...(revisionQuoteRange ? { revisionQuoteRange } : {}) } : undefined;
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
    if (mode !== "fork" && Object.hasOwn(value, "cursorId")) {
      throw new RequestError(400, "分叉游标只用于分叉续聊入口");
    }
    const forkFromAssignmentId = mode === "fork" ? text(value.forkFromAssignmentId, "forkFromAssignmentId", 128) : undefined;
    const forkCursorId = mode === "fork" && value.cursorId !== undefined ? text(value.cursorId, "cursorId", 1024) : undefined;
    let forkTarget: ForkTarget | undefined;
    if (Object.hasOwn(value, "target")) {
      // Recovery forks root at a failed turn in this task. Only a cursor fork starts a branch of its own.
      if (!forkCursorId) throw new RequestError(400, "只有定点分叉可以选择目标任务");
      forkTarget = readTaskTarget(value.target, false);
    }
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
      : forkFromAssignmentId ? { forkFromAssignmentId, ...(forkCursorId ? { cursorId: forkCursorId } : {}) } : {};
    const settings = readDispatchSettings(request, value, Boolean(preview), toolId, approvalEnabled());
    const target = assignmentPath(id, mode) + dispatchSuffix(variant);
    let recentScopes: ReturnType<typeof sessionScopes> | undefined;
    let recentUnverified = false;
    if (expectedTaskVersion && resumeFromAssignmentId) {
      const requestId = preview ? undefined : text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      // Replays need no tool access. The transaction still verifies the receipt digest.
      if ((!requestId || !store.receipt(actor, requestId)) && store.resumeVersion(id) === expectedTaskVersion) {
        const projectId = store.writableTask(id).projectId;
        let access = taskResumeAccess(projectId);
        let selectedUnverified = false;
        const candidate = config.tools.find(tool => tool.id === toolId);
        if (access.project && (execute === runTool || options.readHandshake)) {
          const project = access.project;
          const checkSelected = candidate && access.scopes.has(toolId);
          const [selected] = await Promise.all([
            checkSelected ? projectHandshake(candidate, project.id) : undefined,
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
    const action = () => {
      const project = projectForFileReferences(store.writableTask(id).projectId, fileReferenceInput?.fileReferenceBinding);
      if (expectedTaskVersion) {
        const changed = store.resumeVersion(id) !== expectedTaskVersion;
        if (!changed && recentUnverified) throw new RequestError(503, "暂时无法确认会话恢复能力，请稍后重试", "AUTO_RESUME_UNVERIFIED");
        if (changed || !recentScopes) throw new RequestError(409, "任务已更新，请确认当前会话后再发送", "AUTO_RESUME_STALE");
      }
      if (sessionId) requireExternalSessions(project);
      const tool = requireTool(toolId);
      const fileReferences = fileReferenceInput && admitProjectFileReferences(project, store.memoryIdentity().workstationUuid, fileReferenceInput);
      const resume = sessionId || resumeFromAssignmentId || forkFromAssignmentId ? {
        sessionId, resumeFromAssignmentId,
        ...(forkFromAssignmentId ? { forkFromAssignmentId } : {}),
        ...(forkCursorId ? { forkCursorId } : {}),
        ...(recentScopes ?? sessionScopes(project, tool)),
      } : undefined;
      const freezeContext = context && contextFreezer(project, toolId, instruction, context, Boolean(preview), fileReferences, undefined, revision);
      if (preview) return { status: 200, body: publicContextPreview(store.previewDispatch(id, toolId, instruction,
        sourceResultId, resume, settings, sourceRange, { material, freezeContext: freezeContext!, revision }), preview, fileReferences) };
      return {
        status: 201,
        body: store.enqueue(id, toolId, instruction, sourceResultId, resume, settings, config.timeoutMs, imageId, sourceRange, {
          collectDiffs, material, freezeContext, fileReferenceInput: fileReferences, revision,
          clientSubmittedAt: readClientSubmittedAt(value.clientSubmittedAt), target: forkTarget,
        }),
      };
    };
    if (preview) return action();
    return writeDispatch(request, target, {
      toolId, instruction, sourceResultId, ...session, ...settings, ...(expectedTaskVersion ? { expectedTaskVersion } : {}),
      ...fileReferenceInput, ...revision,
      ...(imageId ? { imageId } : {}), ...(sourceRange ? { sourceRange } : {}),
      ...(material ? { material } : {}), ...(collectDiffs ? { collectDiffs: true } : {}), ...(context ? { context } : {}),
      ...(forkTarget ? { target: forkTarget } : {}),
    }, action);
  }

  for (const variant of ["legacy", "context"] as const) {
    for (const bind of [false, true]) {
      const route = (path: string) => bind ? boundWorkstationPath(path) : path;
      app.post(route("/api/tasks" + dispatchSuffix(variant)), async (request, reply) => {
        const receipt = await dispatchNew(request, body(request), variant);
        return reply.code(receipt.status).send(receipt.body);
      });
      for (const mode of assignmentModes) {
        app.post<{ Params: { id: string } }>(route(assignmentPath(":id", mode) + dispatchSuffix(variant)), async (request, reply) => {
          const receipt = await assign(request, request.params.id, body(request), mode, variant);
          return reply.code(receipt.status).send(receipt.body);
        });
      }
    }
  }

  app.post(contextPreviewPath, async request => {
    requireTrustedRead(request);
    if (!getMemory(true)) throw new RequestError(404, "工作机未启用上下文编译", "MEMORY_DISABLED");
    const { target, input, view = "full" } = body(request);
    if (view !== "full" && view !== "summary") throw new RequestError(400, "无效的上下文预览视图");
    const route = text(target, "target", 256);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new RequestError(400, "需要 input 对象");
    const value = input as Record<string, unknown>;
    if (route === newContextPath || route === "/api/tasks") {
      return (await dispatchNew(request, value, "context", view)).body;
    }
    const match = /^\/api\/tasks\/([^/?#]+)\/assignments(?:\/(recent|excerpt|material|fork))?(?:\/context)?$/.exec(route);
    if (!match) throw new RequestError(400, "上下文预览仅支持派发入口");
    const [, id, mode = "normal"] = match;
    return (await assign(request, id, value, mode as AssignmentRouteMode, "context", view)).body;
  });
  registerReviewRoutes(app, { store, write, readSettings, prepare: reviews.prepareManual,
    replay: (request, target, input) =>
      store.commandReplay(actor, text(request.headers["idempotency-key"], "Idempotency-Key", 128), target, input),
  });
  registerMemoryRoutes(app, { actor, store, projects, getMemory, writer: memoryWriter, requireTrustedRead,
    isLocalRequest, memoryIndexProblem, recoverMemoryIndex, canWriteRemotely: canWriteMemoryRemotely,
    isClosing: () => closing, write });

  app.post<{ Params: { id: string } }>("/api/assignments/:id/cancel", async (request, reply) => {
    const { id } = request.params;
    const input = body(request);
    if (Object.keys(input).length) throw new RequestError(400, "取消排队请求需要空 JSON 对象");
    const receipt = write(request, `/api/assignments/${id}/cancel`, input, () => ({
      status: 200, body: store.cancelQueued(id),
    }));
    push.wake();
    return reply.code(receipt.status).send(receipt.body);
  });

  app.post<{ Params: { id: string } }>("/api/assignments/:id/stop", async (request, reply) => {
    const { id } = request.params;
    const input = body(request);
    if (Object.keys(input).length) throw new RequestError(400, "停止执行请求需要空 JSON 对象");
    const current = live.get(id);
    let backgroundStopped = false;
    const receipt = write(request, `/api/assignments/${id}/stop`, input, () => {
      if (!current?.stopController) return store.requestCheckedExecutionStop(id);
      store.recordLiveStop(id);
      // A delivered dispatch keeps only its background work running. Record that outcome with the receipt.
      if (current.parentDelivered && !current.stopRequested) {
        const feedback = stoppedFeedback(current);
        if (feedback) store.saveProcessFeedback(id, feedback);
        backgroundStopped = true;
      }
      return { status: 202, body: { taskId: current.taskId, assignmentId: id } };
    });
    // Stop only after the receipt commits, and only signal this exact execution.
    if (backgroundStopped) current!.background = { outcome: "stopped" };
    dispatch.requestStop(current);
    executionRecovery.wake(true);
    return reply.code(receipt.status).send(receipt.body);
  });

  const executionConfirmationPath = "/api/assignments/:id/confirm-stopped";
  for (const path of [executionConfirmationPath, boundWorkstationPath(executionConfirmationPath)]) {
    app.post<{ Params: { id: string } }>(path, async (request, reply) => {
      requireTrustedRead(request);
      if (!isLocalRequest(request)) throw new RequestError(403, "请在该工作机本机核对旧执行");
      if (path === executionConfirmationPath && request.headers[expectedWorkstationHeader] === undefined) {
        throw new RequestError(400, "核对旧执行需要绑定工作机 UUID");
      }
      const id = text(request.params.id, "派发 ID", 128);
      const value = body(request);
      // keepRunning releases the session of a delivered turn and leaves its background processes running.
      const keepRunning = value.keepRunning === true;
      if (Object.keys(value).length !== 2 || value.confirmedStopped !== true && !keepRunning) {
        throw new RequestError(400, "请确认旧执行及其写操作已停止");
      }
      const note = text(value.note, "本机核对备注", 4_096).trim();
      const input = keepRunning ? { keepRunning: true, note } : { confirmedStopped: true, note };
      const target = executionConfirmationPath.replace(":id", encodeURIComponent(id));
      const requestId = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      if (keepRunning && store.isPaOriginated(id)) throw new RequestError(409, "PA 派发须确认后台实际停止后才能释放会话");
      const prior = store.commandReplay(actor, requestId, target, input);
      if (prior) return reply.code(prior.status).send(prior.body);
      const execution = store.checkedExecutions(id)[0];
      if (!execution) throw new RequestError(409, "派发当前不在待核对状态");
      if (keepRunning && !store.hasDeliveredResult(id)) throw new RequestError(409, "只有已交付的派发可以保留后台进程");
      const receipt = await executionRecovery.confirmStopped(execution, () => write(request, target, input, () => {
        const result = store.finishCheckedExecution(execution, note, keepRunning);
        if (!result) throw new RequestError(409, "待核对派发状态已变化，请刷新");
        return { status: 200, body: result };
      }), keepRunning).catch(error => {
        const replayed = store.commandReplay(actor, requestId, target, input);
        if (replayed) return replayed;
        throw error;
      });
      push.wake();
      return reply.code(receipt.status).send(receipt.body);
    });
  }

  app.post<{ Params: { id: string; requestId: string } }>("/api/assignments/:id/approvals/:requestId", async (request, reply) => {
    if (!canApprove(request)) throw new RequestError(403, "此入口未启用工具审批");
    requireTrustedRead(request);
    const { id, requestId } = request.params;
    const input = body(request);
    const keys = Object.keys(input);
    const rawDecision: unknown = input.decision;
    const rawOptionId: unknown = input.optionId;
    if (!uuidPattern.test(id) || !uuidPattern.test(requestId)) throw new RequestError(400, "无效的审批决定");
    let parsedDecision: ApprovalDecision;
    let digestPayload: Record<string, unknown>;
    if (keys.length === 1 && (rawDecision === "allow" || rawDecision === "cancel")) {
      parsedDecision = rawDecision;
      digestPayload = { decision: rawDecision };
    } else if (keys.length === 2 && rawDecision === "select" && typeof rawOptionId === "string" &&
        rawOptionId.trim().length > 0 && rawOptionId.length <= 128) {
      parsedDecision = { outcome: "selected", optionId: rawOptionId };
      digestPayload = { decision: "select", optionId: rawOptionId };
    } else {
      throw new RequestError(400, "无效的审批决定");
    }
    let settle: ((decision: ApprovalDecision) => void) | undefined;
    const receipt = write(request, `/api/assignments/${id}/approvals/${requestId}`, digestPayload, () => {
      const current = live.get(id);
      const approval = current?.approvals?.get(requestId);
      if (!current || current.stopRequested || !approval?.active()) {
        throw new RequestError(409, "审批已结束或已处理", "TOOL_APPROVAL_INACTIVE");
      }
      if (typeof parsedDecision === "object" && parsedDecision.outcome === "selected") {
        const allowed = approval.notice.options?.some(option => option.optionId === parsedDecision.optionId);
        if (!allowed) throw new RequestError(400, "所选审批选项不在允许范围内", "TOOL_APPROVAL_OPTION_FORBIDDEN");
      }
      settle = approval.settle;
      return {
        status: 202,
        body: {
          taskId: current.taskId, assignmentId: id, requestId,
          ...(typeof parsedDecision === "object" && parsedDecision.outcome === "selected" ? { optionId: parsedDecision.optionId } : {}),
        },
      };
    });
    settle?.(parsedDecision);
    return reply.code(receipt.status).send(receipt.body);
  });

  function requireLocalApproval(request: FastifyRequest) {
    if (!localGate || !isLocalRequest(request)) throw new RequestError(404, "未找到入口");
    requireTrustedRead(request);
    return localGate;
  }

  app.post("/api/local-approval/challenge", async (request, reply) => {
    const gate = requireLocalApproval(request);
    const started = gate.start(`http://${request.headers.host}`);
    if (!started.ok) {
      throw started.reason === "busy"
        ? new RequestError(409, "已有授权请求等待填写确认码。如果系统确认框不是你发起的，请点「拒绝」后重试。", "LOCAL_APPROVAL_BUSY")
        : new RequestError(429, "授权请求过于频繁，请稍后再试", "LOCAL_APPROVAL_LIMITED");
    }
    const { ok: _ok, ...challenge } = started;
    return reply.code(201).send(challenge);
  });

  app.post<{ Params: { id: string } }>("/api/local-approval/challenge/:id", async (request, reply) => {
    const gate = requireLocalApproval(request);
    const { id } = request.params;
    const input = body(request);
    if (!uuidPattern.test(id) || Object.keys(input).length !== 1 || typeof input.code !== "string" || input.code.length > 32) {
      throw new RequestError(400, "无效的授权确认");
    }
    // The grant lasts until the service restarts; tokens live only in memory.
    const result = gate.settle(id, input.code);
    if (result.status === "allowed") return reply.send(result);
    if (result.status === "denied") throw new RequestError(403, "授权已被拒绝", "LOCAL_APPROVAL_DENIED");
    if (result.status === "expired") throw new RequestError(409, "授权请求已结束，请重新发起", "LOCAL_APPROVAL_EXPIRED");
    return reply.send(result);
  });

  app.delete<{ Params: { id: string } }>("/api/local-approval/challenge/:id", async (request, reply) => {
    const gate = requireLocalApproval(request);
    if (!uuidPattern.test(request.params.id)) throw new RequestError(400, "无效的授权请求");
    return reply.send({ status: gate.cancel(request.params.id) ? "cancelled" : "expired" });
  });

  app.delete("/api/local-approval", async (request, reply) => {
    const gate = requireLocalApproval(request);
    gate.revoke(localApprovalToken(request));
    return reply.send({ status: "revoked" });
  });

  for (const path of ["/api/assignments/:id/elicitations/:requestId", boundWorkstationPath("/api/assignments/:id/elicitations/:requestId")]) {
    app.post<{ Params: { id: string; requestId: string } }>(path, async (request, reply) => {
      requireTrustedRead(request);
      const { id, requestId } = request.params;
      const input = body(request);
      const action: unknown = input.action;
      if (!uuidPattern.test(id) || !uuidPattern.test(requestId) ||
          (action !== "accept" && action !== "decline" && action !== "cancel")) {
        throw new RequestError(400, "无效的表单回复");
      }
      if (action !== "accept" && Object.keys(input).length !== 1) throw new RequestError(400, "无效的表单回复");
      if (action === "accept" && (!Object.hasOwn(input, "content") || Object.keys(input).length !== 2)) {
        throw new RequestError(400, "提交表单需要 content 对象");
      }
      const normalized = action === "accept" ? { action, content: input.content } : { action };
      let settle: ((decision: ElicitationDecision) => void) | undefined;
      let resolvedDecision: ElicitationDecision = action === "decline" ? { action: "decline" } : { action: "cancel" };
      const receipt = write(request, `/api/assignments/${id}/elicitations/${requestId}`, normalized, () => {
        const current = live.get(id);
        const elicitation = current?.elicitations?.get(requestId);
        if (!current || current.stopRequested || !elicitation?.active()) {
          throw new RequestError(409, "提问表单已结束或已处理", "TOOL_ELICITATION_INACTIVE");
        }
        if (action === "accept") {
          const checked = validateElicitationContent(elicitation.notice, input.content);
          if (!checked.ok) throw new RequestError(400, checked.error);
          resolvedDecision = { action: "accept", content: checked.content };
        }
        settle = elicitation.settle;
        return { status: 202, body: { taskId: current.taskId, assignmentId: id, requestId, action } };
      });
      settle?.(resolvedDecision);
      return reply.code(receipt.status).send(receipt.body);
    });
  }

  const cancelChild = "/api/assignments/:id/subagents/:childKey/cancel";
  for (const path of [cancelChild, boundWorkstationPath(cancelChild)]) {
    app.post<{ Params: { id: string; childKey: string } }>(path, async (request, reply) => {
      requireTrustedRead(request);
      const { id, childKey } = request.params;
      const input = body(request);
      if (path === cancelChild && !request.headers[expectedWorkstationHeader]) throw new RequestError(400, "请指定目标工作机");
      const generation = input.generation;
      if (!uuidPattern.test(id) || !uuidPattern.test(childKey) || Object.keys(input).length !== 1 ||
          typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
        throw new RequestError(400, "无效的子 Agent 停止请求");
      }
      let accepted: LiveDispatch | undefined;
      const receipt = write(request, `/api/assignments/${id}/subagents/${childKey}/cancel`, { generation }, () => {
        const current = live.get(id);
        const child = current?.subagents?.find(item => item.childKey === childKey);
        if (!current?.subagentHandle || current.stopRequested || child?.generation !== generation ||
            !child.cancelSupported || (child.state !== "running" && child.state !== "requires_action")) {
          throw new RequestError(409, "子 Agent 当前工作已变化或不支持停止");
        }
        accepted = current;
        return { status: 202, body: { taskId: current.taskId, assignmentId: id, childKey, generation } };
      });
      if (accepted) dispatch.cancelSubagent(accepted, childKey, generation);
      return reply.code(receipt.status).send(receipt.body);
    });
  }

  const notifyParent = "/api/assignments/:id/subagents/:childKey/notify-parent";
  for (const path of [notifyParent, boundWorkstationPath(notifyParent)]) {
    app.post<{ Params: { id: string; childKey: string } }>(path, async (request, reply) => {
      requireTrustedRead(request);
      const { id, childKey } = request.params;
      if (path === notifyParent && !request.headers[expectedWorkstationHeader]) throw new RequestError(400, "请指定目标工作机");
      const input = body(request);
      const generation = input.generation;
      if (!uuidPattern.test(id) || !uuidPattern.test(childKey) || Object.keys(input).length !== 1 ||
          typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) {
        throw new RequestError(400, "无效的父会话通知请求");
      }
      const key = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      const target = `/api/assignments/${id}/subagents/${childKey}/notify-parent`;
      const payload = { generation };
      const prior = store.commandReplay(actor, key, target, payload);
      if (prior) return reply.code(prior.status).send(prior.body);
      const current = live.get(id);
      if (!current) throw new RequestError(409, "父会话当前轮已结束");
      const initial = current.parentNotifications?.get(childKey);
      // An overlapping click joins the original attempt even if it is rejected
      // while waiting for the shared steer lock. Only a later click can retry.
      const joinedAttempt = initial?.outcome === "sending";
      const release = await acquireSteering(current);
      try {
        const replay = store.commandReplay(actor, key, target, payload);
        if (replay) return reply.code(replay.status).send(replay.body);
        const child = current.subagents?.find(item => item.childKey === childKey);
        if (!child || child.generation !== generation || current.steerOutcomes?.has(key)) {
          throw new RequestError(409, "子 Agent 工作已变化或请求标识冲突");
        }
        const cached = current.parentNotifications?.get(childKey);
        let outcome;
        if (cached?.generation === generation && (cached.requestId === key || cached !== initial || joinedAttempt ||
            cached.outcome === "injected" || cached.outcome === "unknown")) {
          outcome = cached.outcome;
        } else {
          if (closing || live.get(id) !== current || !canNotifyParent(current, child)) {
            throw new RequestError(409, "尚未确认子任务取消，或父会话当前不可通知");
          }
          outcome = await dispatch.notifyParent(current, child, key);
        }
        const receipt = write(request, target, payload, () => ({
          status: 200, body: { outcome, taskId: current.taskId, assignmentId: id, childKey, generation },
        }));
        return reply.code(receipt.status).send(receipt.body);
      } finally {
        release();
      }
    });
  }

  for (const path of ["/api/assignments/:id/steer", boundWorkstationPath("/api/assignments/:id/steer")]) {
    app.post<{ Params: { id: string } }>(path, async (request, reply) => {
      requireTrustedRead(request);
      const { id } = request.params;
      if (!uuidPattern.test(id)) throw new RequestError(400, "无效的派发 ID");
      const input = body(request);
      if (Object.keys(input).length !== 1) throw new RequestError(400, "中途纠偏仅接受 instruction 字段");
      const instruction = text(input.instruction, "instruction", 32_768);
      const requestId = text(request.headers["idempotency-key"], "Idempotency-Key", 128);
      const target = `/api/assignments/${id}/steer`;
      const normalized = { instruction };

      const replayed = store.commandReplay(actor, requestId, target, normalized);
      if (replayed) return reply.code(replayed.status).send(replayed.body);

      const current = live.get(id);
      if (!current) throw new RequestError(409, "当前派发已不在执行中，请直接发起新一轮派发", "ASSIGNMENT_NOT_RUNNING");
      if (!current.steerOutcomes?.has(requestId)) {
        if (current.stopRequested) throw new RequestError(409, "当前执行已请求停止，禁止中途纠偏或自动续排", "ASSIGNMENT_STOPPING");
        if (!current.turnHandle?.steeringSupported) {
          throw new RequestError(409, "当前工具连接不支持运行中纠偏", "STEERING_UNSUPPORTED");
        }
      }

      const release = await acquireSteering(current);
      try {
        const racedReplay = store.commandReplay(actor, requestId, target, normalized);
        if (racedReplay) return reply.code(racedReplay.status).send(racedReplay.body);
        const digest = JSON.stringify(normalized);
        const cachedOutcome = current.steerOutcomes?.get(requestId);
        if (cachedOutcome && cachedOutcome.digest !== digest) {
          throw new RequestError(409, "同一幂等键不能用于不同的纠偏指令", "IDEMPOTENCY_KEY_CONFLICT");
        }
        let steerResult = cachedOutcome?.result;
        let handle = current.turnHandle;
        if (!steerResult) {
          if (current.stopRequested) {
            throw new RequestError(409, "当前执行已请求停止，禁止中途纠偏或自动续排", "ASSIGNMENT_STOPPING");
          }
          if (!handle || !handle.steeringSupported) {
            throw new RequestError(409, "当前轮次已结束，请直接发起新一轮派发", "ASSIGNMENT_NOT_RUNNING");
          }
          steerResult = await handle.steer(instruction);
          current.steerOutcomes ??= new Map();
          if (current.steerOutcomes.size >= 64) {
            const oldestKey = current.steerOutcomes.keys().next().value;
            if (oldestKey !== undefined) current.steerOutcomes.delete(oldestKey);
          }
          current.steerOutcomes.set(requestId, { digest, result: steerResult });
        }
        const trackedOutcome = current.steerOutcomes?.get(requestId);
        if (steerResult.outcome === "injected") {
          if (trackedOutcome && !trackedOutcome.liveAppended) {
            appendLiveSteer(current, instruction);
            trackedOutcome.liveAppended = true;
          }
          const receipt = write(request, target, normalized, () => ({
            status: 200,
            body: { outcome: "injected", taskId: current.taskId, assignmentId: id },
          }));
          current.steerOutcomes?.delete(requestId);
          return reply.code(receipt.status).send(receipt.body);
        }
        if (steerResult.outcome === "promptRequired") {
          const receipt = write(request, target, normalized, () => {
            if (current.stopRequested) {
              throw new RequestError(409, "原执行已停止，已取消自动排队续发", "ASSIGNMENT_STOPPING");
            }
            // A promptRequired outcome is kept for idempotent retries even when
            // this transaction fails. Every enqueue must recheck the original
            // turn's workspace, rather than bind the replacement directory.
            let steerWorkspace;
            try {
              if (!current.workspace) throw new ToolFailure("原执行目录上下文缺失，请重新发起任务");
              steerWorkspace = current.workspace.captureSessionBinding();
            } catch (error) {
              if (!(error instanceof ToolFailure || error instanceof RequestError)) throw error;
              throw new RequestError(409, error.message, "STEER_FAILED");
            }
            const task = store.writableTask(current.taskId);
            const project = projects.requireActive(task.projectId);
            const tool = requireTool(current.toolId);
            const scopes = sessionScopes(project, tool);
            const sessionId = current.session?.id ?? handle?.sessionId;
            if (!sessionId) {
              throw new RequestError(409, "当前轮次已结束，请直接发起新一轮派发", "ASSIGNMENT_NOT_RUNNING");
            }
            const queued = store.enqueue(current.taskId, tool.id, instruction, null, {
              sessionId, resumeFromAssignmentId: null, ...scopes, steerWorkspace,
            }, undefined, config.timeoutMs);
            return {
              status: 202,
              body: {
                outcome: "queued",
                reason: steerResult.reason ?? "promptRequired",
                taskId: current.taskId,
                assignmentId: queued.assignmentId,
                sourceAssignmentId: id,
              },
            };
          });
          current.steerOutcomes?.delete(requestId);
          return reply.code(receipt.status).send(receipt.body);
        }
        if (steerResult.outcome === "failed") {
          const receipt = write(request, target, normalized, () => ({
            status: 409,
            body: {
              outcome: "failed",
              error: steerResult.message ?? "工具未能应用该条中途纠偏",
              errorCode: "STEER_FAILED",
            },
          }));
          current.steerOutcomes?.delete(requestId);
          return reply.code(receipt.status).send(receipt.body);
        }
        const receipt = write(request, target, normalized, () => ({
          status: 503,
          body: {
            outcome: "unknown",
            error: steerResult.message ?? "中途纠偏结果未知，已停止自动重发",
            errorCode: "STEER_OUTCOME_UNKNOWN",
          },
        }));
        current.steerOutcomes?.delete(requestId);
        return reply.code(receipt.status).send(receipt.body);
      } finally {
        release();
      }
    });
  }

  app.addHook("onReady", async () => projects.initializeAdditionalBindings());
  app.addHook("onListen", async () => {
    if (closing) return;
    if (configuredRemote && !options.resumePairing) {
      try {
        if (!options.remoteTls) throw new Error("远程 TLS 证书和私钥必须配对配置");
        await openRemote(configuredRemote, options.remoteTls);
      } catch (error) {
        if (!closing) warnRemoteDisabled((error as NodeJS.ErrnoException)?.code === "EADDRINUSE" ?
          "远程端口已占用" : "远程 TLS 配置无效或端口无法监听");
      }
    }
    try {
      await retryBusy(() => { if (!closing) store.recover(); });
      if (!closing) {
        try { await reconcileMemoryAtStartup(); }
        catch (error) {
          if (!(error instanceof MemoryIndexOpenError)) throw error;
          memory?.close();
          memory = undefined;
          noteIndexFailure(error);
        }
        if (!closing) await memoryWriter?.start({ dream: Boolean(memory) });
      }
      if (!closing) {
        pa.start();
        organizer.start();
        recovered = true;
        candidateSweep = setInterval(() => {
          void retryBusy(() => { if (!closing) store.pruneMaterialCandidates(); }).catch(error => {
            app.log.warn({ err: error }, "无法清理到期差异片段");
          });
        }, candidateSweepMs).unref();
        startMemorySweep();
        executionRecovery.wake();
        executionSweep = setInterval(executionRecovery.wake, 2000).unref();
        push.wake();
        schedule();
        options.onAvailable?.(Boolean(activeRemote?.listener.listening));
      }
    } catch (error) {
      stopAfterStorageFailure(error);
    }
  });
  app.addHook("preClose", async () => {
    closing = true;
    clearInterval(candidateSweep);
    clearInterval(executionSweep);
    clearInterval(memorySweep);
    clearInterval(taskEventSweep);
    taskEventSweep = undefined;
    taskEvents.close();
    lastTaskEventState.clear();
    for (const timer of eventTimers.values()) clearTimeout(timer);
    eventTimers.clear();
    toolAuth.abortAll();
    dispatch.abort();
    await pa.close();
    await organizer.close();
    await readers.closeAll();
    void closeRemote();
    await memoryWriter?.close();
    await push.close();
    await history?.close();
    localGate?.close();
  });
  app.addHook("onClose", async () => {
    try {
      await closingRemote;
      await toolAuth.close();
      await dispatch.waitForIdle();
      await executionRecovery.close();
      await Promise.allSettled(settingsProbes.values());
    } finally {
      try { memory?.close(); } finally {
        try { store.close(); } finally { releaseDatabase?.(); }
      }
    }
  });
  async function renderIndex(url: string) {
    const filename = dev?.indexPath ?? resolve(config.webRoot!, "index.html");
    if (await isPrivateWorkstationFile(filename)) throw new RequestError(404, "未找到工作台静态页面");
    const html = await readFile(filename, "utf8");
    return dev ? dev.transformIndex(url, html) : html;
  }
  if (dev) {
    for (const path of ["/", "/index.html"]) {
      app.get(path, async (request, reply) => reply.type("text/html; charset=utf-8").send(await renderIndex(request.url)));
    }
  }
  const pairingPaths = options.pairingPaths;
  let managedDeviceConnection: ReturnType<typeof registerRemotePairing> | void;
  if (pairingPaths && !dev) {
    managedDeviceConnection = (options.registerPairing ?? registerRemotePairing)(app, {
      paths: pairingPaths,
      origin: config.remoteWorkstations?.origin,
      isAvailable: () => recovered && !closing,
      recoveryOnly: options.pairingRecoveryOnly,
      isListening: id => Boolean(activeRemote?.pairingId === id && activeRemote.listener.listening),
      activate: async binding => {
        const { profile } = await requireCurrentPairingBinding(pairingPaths, binding);
        const endpoint = remoteEndpoint({ ...config, ...profile }, profile.proxySecret);
        if (!endpoint) throw new Error("工作机远程配置无效");
        await openRemote(endpoint, { certPath: resolve(pairingPaths.dir, "workstation.crt"),
          keyPath: resolve(pairingPaths.dir, "workstation.key") }, binding.id);
      },
      deactivate: async id => {
        if (activeRemote?.pairingId === id) await closeRemote();
      },
    });
  }
  // The ECS route can return to this same process through its native upload endpoint.
  registerRemoteWorkstations(app, config.remoteWorkstations, config.webRoot, imageUploadLimiter(), renderIndex,
    managedDeviceConnection || undefined);
  registerPwa(app, config.webRoot, request => remoteRequests.has(request.raw));
  if (config.webRoot) {
    app.register(import("@fastify/static"), {
      root: config.webRoot,
      allowedPath(pathname, root) {
        const filename = resolve(root ?? config.webRoot!, pathname.replace(/^\/+/, ""));
        return !databaseFiles.has(filename) && !isRemoteWorkstationCredentialPath(config.remoteWorkstations, filename);
      },
      async onFile(filename, metadata) {
        if (await isPrivateWorkstationFile(filename, metadata)) throw new RequestError(404, "未找到工作台静态文件");
      },
    });
  }
  return app;
}

if (import.meta.main) await startWorkstation(createApp);
