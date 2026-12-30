import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, parse, resolve } from "node:path";
import { projectWorkspace, systemWorkspace, workspaceKey, type CheckSessionDirectories } from "../tools/tool-workspace.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { directoryIdentity, directoryIdentityAsync, identifyProjectDirectory, identifyProjectDirectoryAsync,
  isDirectDirectoryCaseVariant, isDirectDirectoryCaseVariantAsync,
  registeredDirectoryIdentity as registrationIdentity, directoryReader, type DirectoryReader } from "../tools/working-directory.ts";
import { inspectDirectoryBinding, readDirectoryVolume } from "../tools/directory-binding.ts";
import { RequestError } from "./request-error.ts";
import type { ProjectDirectoryBinding, ProjectRegistration, Store } from "./store.ts";
import { AssistantWorkspace, assistantDirectoryMatcher, assistantProjectId, conflictsWithAssistantDirectory,
  hasReservedProjectMemory, type AssistantDirectoryCandidate, type AssistantWorkspaceOptions } from "./assistant-workspace.ts";

export type Project = {
  id: string; name: string; cwd: string; additionalDirectories?: string[];
  previousCwd?: string; previousId?: string; memoryKey?: string;
  kind?: "project" | "assistant";
};
export type RegisteredProject = Project & {
  archived?: true; source: "config" | "managed" | "assistant"; directoryIdentity?: string;
  volumeUuid?: string;
  additionalDirectoryBindings?: ProjectDirectoryBinding[];
  assistantUnavailableReason?: string;
  assistantDirectoryCandidate?: AssistantDirectoryCandidate;
};
type WorkspaceCheck = (active: RegisteredProject, readBinding: (path: string) => ProjectDirectoryBinding | undefined) => void;
type ObservedDirectory = NonNullable<ReturnType<typeof identifyProjectDirectory>>;
const directoryReadConcurrency = 8;
const additionalDirectoriesChanged = "项目额外目录配置已变化，请重试";

export function readAdditionalDirectoryPaths(value: unknown, configRoot?: string): string[] {
  if (!Array.isArray(value)) {
    throw new RequestError(400, "额外目录必须是路径数组");
  }
  return value.map(entry => {
    if (typeof entry !== "string" || !entry.trim() || entry.length > 4096 || /[\u0000-\u001f\u007f]/u.test(entry) ||
        (configRoot === undefined && !isAbsolute(entry))) {
      throw new RequestError(400, "额外目录路径无效。请填写工作机上的绝对路径");
    }
    const path = configRoot === undefined ? entry : resolve(configRoot, entry);
    if (resolve(path) === parse(path).root) throw new RequestError(400, "额外目录不能使用文件系统根目录");
    return path;
  });
}

function observedBinding(directory: ObservedDirectory, platform: NodeJS.Platform): ProjectDirectoryBinding {
  const volumeUuid = readDirectoryVolume(directory.cwd, platform);
  return { cwd: directory.cwd, identity: registrationIdentity(directory), ...(volumeUuid ? { volumeUuid } : {}) };
}

function physicalBinding({ cwd, identity }: ProjectDirectoryBinding) {
  return { cwd, identity };
}

async function bindAdditionalDirectories(primaryIdentity: string | undefined, paths: readonly string[],
  existing?: readonly ProjectDirectoryBinding[], platform?: NodeJS.Platform) {
  const identities = new Set([primaryIdentity]);
  const bindings = new Map(existing?.map(binding => [binding.cwd, binding]));
  const checked: ProjectDirectoryBinding[] = [];
  const unreadableVolumes = new Set<string>();
  for (let start = 0; start < paths.length; start += directoryReadConcurrency) {
    const batch = await Promise.all(paths.slice(start, start + directoryReadConcurrency).map(async path => {
      const directory = await identifyProjectDirectoryAsync(path);
      const binding = bindings.get(path) ?? (directory && bindings.get(directory.cwd));
      const current: ProjectDirectoryBinding | undefined = directory && (platform ? observedBinding(directory, platform) :
        { cwd: directory.cwd, identity: registrationIdentity(directory) });
      const valid = directory && current && (!binding || (
        (binding.cwd === directory.cwd || await isDirectDirectoryCaseVariantAsync(binding.cwd, directory.cwd, directory.identity)) &&
        ["match", "recover"].includes(inspectDirectoryBinding(binding, current, platform ?? process.platform))));
      if (!valid) {
        const guidance = binding ? "。请在完整项目管理中点击「编辑额外目录」，移除失配路径并保存，核对后重新添加。" : "";
        throw new RequestError(400, `额外目录不可用或已变化：${path}${guidance}`, "PROJECT_ADDITIONAL_DIRECTORY_UNAVAILABLE");
      }
      if (binding?.volumeUuid && !current.volumeUuid) {
        unreadableVolumes.add(current.cwd);
        current.volumeUuid = binding.volumeUuid;
      }
      return { path, directory, current };
    }));
    for (const { path, directory, current } of batch) {
      if (identities.has(directory.identity)) throw new RequestError(400, `额外目录与主目录或另一额外目录重复：${path}`);
      identities.add(directory.identity);
      checked.push(current);
    }
  }
  return { bindings: checked, unreadableVolumes };
}

export function projectDirectorySettings(project?: RegisteredProject) {
  return project && JSON.stringify([project.cwd, project.directoryIdentity, project.archived,
    project.additionalDirectoryBindings?.map(physicalBinding) ?? project.additionalDirectories]);
}

function observeManagedDirectory(project: RegisteredProject, read: DirectoryReader = identifyProjectDirectory) {
  const directory = read(project.cwd);
  if (!directory || directory.cwd === parse(directory.cwd).root || (directory.cwd !== project.cwd &&
      !isDirectDirectoryCaseVariant(project.cwd, directory.cwd, directory.identity))) return;
  return directory;
}

export function projectDirectoryBinding(path: string, read?: DirectoryReader): ProjectDirectoryBinding | undefined {
  const directory = read ? read(path) : identifyProjectDirectory(path, { allowFilesystemRoot: true });
  if (directory) return { cwd: directory.cwd, identity: registrationIdentity(directory) };
}

export function projectDirectoriesKey(project: RegisteredProject, read?: DirectoryReader) {
  return JSON.stringify([projectDirectorySettings(project),
    (project.additionalDirectories ?? []).map(path => projectDirectoryBinding(path, read))]);
}

function inspectManaged(project: RegisteredProject, platform: NodeJS.Platform, read?: DirectoryReader) {
  const directory = observeManagedDirectory(project, read);
  if (!directory) return;
  const current = observedBinding(directory, platform);
  const state = project.directoryIdentity ? inspectDirectoryBinding({ cwd: project.cwd, identity: project.directoryIdentity,
    volumeUuid: project.volumeUuid }, current, platform) : "confirm";
  return { directory, current, state };
}

function effectiveProject(project: RegisteredProject, platform: NodeJS.Platform, read?: DirectoryReader) {
  if (project.source !== "managed") return project;
  const observed = inspectManaged(project, platform, read);
  if (observed?.state === "match") return project;
  if (observed?.state === "recover") return { ...project, directoryIdentity: observed.current.identity };
}

function directoryStillRegistered(project: RegisteredProject, read?: DirectoryReader, platform = process.platform) {
  return Boolean(effectiveProject(project, platform, read));
}

function directoryConfirmationToken(project: RegisteredProject, { cwd, identity, volumeUuid }: ProjectDirectoryBinding) {
  const input = project.directoryIdentity ?
    [project.id, project.cwd, project.directoryIdentity, cwd, identity] : [project.id, project.cwd, identity];
  const previousVolumeUuid = project.assistantDirectoryCandidate?.previousVolumeUuid ?? project.volumeUuid;
  input.push(previousVolumeUuid ?? "", volumeUuid ?? "");
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function projectDirectoryPresentation(project: RegisteredProject, platform = process.platform,
  read: DirectoryReader = identifyProjectDirectory) {
  if (project.source === "config") return { cwd: read(project.cwd)?.cwd ?? project.cwd };
  if (project.source === "assistant") {
    const candidate = project.assistantDirectoryCandidate;
    return { cwd: project.cwd, ...(project.assistantUnavailableReason ? { directoryUnavailable: true as const } : {}),
      ...(candidate ? { ...(candidate.identity !== project.directoryIdentity ? { directoryDeviceChanged: true as const } :
        { directoryVolumeChanged: true as const }),
        directoryConfirmationToken: directoryConfirmationToken(project, candidate) } : {}) };
  }
  const observed = inspectManaged(project, platform, read);
  if (observed) {
    const { current, state } = observed;
    if (state === "match" || state === "recover") return { cwd: current.cwd };
    if (state === "confirm") {
      return { cwd: current.cwd, directoryUnavailable: true as const,
        directoryConfirmationToken: directoryConfirmationToken(project, current),
        ...(project.directoryIdentity ? current.identity === project.directoryIdentity ?
          { directoryVolumeChanged: true as const } : { directoryDeviceChanged: true as const } : {}) };
    }
  }
  return { cwd: project.cwd, directoryUnavailable: true as const };
}

export type ProjectAvailability = {
  directoryUnavailable?: true; directoryUnavailableReason?: string; needsDirectoryConfirmation?: true;
};

export function projectAvailability(project: RegisteredProject, platform = process.platform): ProjectAvailability {
  if (project.source === "assistant") return project.assistantUnavailableReason ?
    { directoryUnavailable: true, directoryUnavailableReason: project.assistantUnavailableReason,
      ...(project.assistantDirectoryCandidate ? { needsDirectoryConfirmation: true } : {}) } : {};
  if (project.source === "config") return {};
  const observed = inspectManaged(project, platform);
  if (observed?.state === "match" || observed?.state === "recover") return {};
  return { directoryUnavailable: true,
    ...(observed?.state === "confirm" ? { needsDirectoryConfirmation: true } : {}) };
}

function observedIdentity(path: string, read?: DirectoryReader) {
  return read?.(path)?.identity ?? directoryIdentity(path);
}

function directoryMatches(cwd: string, identity: string | undefined, other: string, read?: DirectoryReader) {
  return cwd === other || (identity !== undefined && observedIdentity(other, read) === identity);
}

function activeDirectoryConflict(project: RegisteredProject, projects: RegisteredProject[], read?: DirectoryReader, platform = process.platform) {
  const identity = observedIdentity(project.cwd, read);
  return projects.find(other => other.id !== project.id && !other.archived &&
    (other.source !== project.source || project.source === "managed") &&
    directoryMatches(project.cwd, identity, other.cwd, other.source === "managed" ? read : undefined) &&
    directoryStillRegistered(other, read, platform));
}

function reservedDirectory(cwd: string, identity: string | undefined, projects: RegisteredProject[]) {
  return projects.find(project => project.previousCwd && directoryMatches(cwd, identity, project.previousCwd));
}

function managedReservationConflict(project: RegisteredProject, projects: RegisteredProject[], read?: DirectoryReader) {
  if (project.source !== "managed" || !projects.some(item => item.previousCwd)) return;
  return reservedDirectory(project.cwd, observedIdentity(project.cwd, read), projects);
}

function reservedDirectoryError(owner: RegisteredProject, status: number) {
  return new RequestError(status, `此目录保留给项目「${owner.name}」的旧会话。请选择其他目录，或请工作机管理员核对 previousCwd 配置。`,
    status === 409 ? "PROJECT_DIRECTORY_RESERVED" : undefined);
}

export function registeredProjects(config: Project[], registrations: ProjectRegistration[]): RegisteredProject[] {
  const overrides = new Map(registrations.filter(row => row.cwd === null && !row.deleted).map(row => [row.id, row]));
  const projects: RegisteredProject[] = config.map(project => {
    const override = overrides.get(project.id);
    const { kind: _kind, ...configuration } = project;
    return {
      ...configuration, name: override?.name ?? project.name, source: "config",
      ...(override?.archived ? { archived: true } : {}),
    };
  });
  for (const row of registrations) {
    if (row.deleted || row.cwd === null || row.name === null) continue;
    projects.push({
      id: row.id, name: row.name, cwd: row.cwd, source: "managed",
      ...(row.additionalDirectoryBindings?.length ? {
        additionalDirectories: row.additionalDirectoryBindings.map(directory => directory.cwd),
        additionalDirectoryBindings: row.additionalDirectoryBindings,
      } : {}),
      ...(row.archived ? { archived: true } : {}),
      ...(row.directoryIdentity ? { directoryIdentity: row.directoryIdentity } : {}),
      ...(row.volumeUuid ? { volumeUuid: row.volumeUuid } : {}),
    });
  }
  return projects;
}

export function requireActiveProject(projects: RegisteredProject[], id: string, allowPreviousId = false,
  read?: DirectoryReader, platform = process.platform) {
  const project = projects.find(item => item.id === id || (allowPreviousId && item.previousId === id));
  if (!project) throw new RequestError(400, "请选择已登记的项目");
  if (project.archived) throw new RequestError(400, "项目已归档，请恢复后再派发");
  if (project.source === "managed" && !project.directoryIdentity) {
    throw new RequestError(400, "旧项目需在项目管理中确认目录身份后再继续");
  }
  const active = effectiveProject(project, platform, read);
  if (!active) {
    throw new RequestError(400, "项目目录不可用或已指向其他位置");
  }
  const reserved = managedReservationConflict(project, projects, read);
  if (reserved) throw reservedDirectoryError(reserved, 400);
  if (activeDirectoryConflict(project, projects, read, platform)) {
    throw new RequestError(400, "该目录存在两个启用的项目，请先归档其中一项");
  }
  return active;
}

export class ProjectCatalog {
  private readonly config: Project[];
  private readonly store: Store;
  private readonly reservedIds: Set<string>;
  private readonly assistantWorkspace?: AssistantWorkspace;
  private readonly assistantDirectory?: string;
  readonly assistantConflict: boolean = false;
  readonly platform: NodeJS.Platform;

  constructor(config: Project[], store: Store, platform = process.platform, assistant?: AssistantWorkspaceOptions) {
    this.config = config;
    this.store = store;
    this.platform = platform;
    this.reservedIds = new Set(config.flatMap(project =>
      project.previousId ? [project.id, project.previousId] : [project.id]));
    if (this.reservedIds.has(assistantProjectId)) throw new Error("项目 ID 不能使用个人助理的保留值 " + assistantProjectId);
    const existing = store.assistantWorkspace();
    if (store.projectRegistrations().some(project => project.cwd !== null && this.reservedIds.has(project.id))) {
      throw new Error("配置项目 ID 或旧 ID 与已登记的 Windrose 项目冲突");
    }
    const projects = this.list();
    const read = directoryReader();
    const managed = projects.filter(project => project.source === "managed" && !project.archived);
    const reservedPaths = new Map<string, RegisteredProject>();
    const activePaths = new Map<string, RegisteredProject>();
    for (const project of projects) {
      if (!managed.length || project.source !== "config") continue;
      const index = (path: string, paths: Map<string, RegisteredProject>) => {
        paths.set(path, project);
        const identity = directoryIdentity(path);
        if (identity) paths.set(identity, project);
      };
      if (project.previousCwd) index(project.previousCwd, reservedPaths);
      if (!project.archived) index(project.cwd, activePaths);
    }
    const recoveries = [];
    const owners = new Map<string, number>();
    for (const project of managed) {
      const observed = inspectManaged(project, platform, read);
      if (observed?.state !== "match" && observed?.state !== "recover") continue;
      const { directory, current } = observed;
      const reserved = reservedPaths.get(project.cwd) ?? reservedPaths.get(directory.identity);
      if (reserved) {
        throw new Error(`网页登记项目「${project.id}」的目录保留给配置项目「${reserved.id}」的旧会话。请调整 previousCwd，或在恢复原配置后归档网页登记项目。`);
      }
      const conflict = activePaths.get(project.cwd) ?? activePaths.get(directory.identity);
      if (conflict) {
        throw new Error(`配置项目「${conflict.id}」与网页登记项目「${project.id}」指向同一目录。请从配置移除重复条目，或在恢复原配置后归档要停用的项目。`);
      }
      owners.set(directory.identity, (owners.get(directory.identity) ?? 0) + 1);
      if (directory.directoryGeneration && current.volumeUuid && (observed.state === "recover" || !project.volumeUuid)) {
        recoveries.push({ project, current, identity: directory.identity });
      }
    }
    const idConflict = store.projectRegistration(assistantProjectId) !== undefined;
    if (existing?.projectId === assistantProjectId && idConflict) throw new Error("普通项目 ID 与内置个人助理冲突");
    if (assistant && !idConflict &&
        (existing?.projectId === assistantProjectId || !hasReservedProjectMemory(assistant, store)) &&
        store.initializeAssistantWorkspace(assistantProjectId)) {
      this.assistantWorkspace = new AssistantWorkspace(assistant, store, platform);
    } else if (assistant) {
      this.assistantConflict = true;
    }
    if (existing?.cwd) {
      this.assistantDirectory = assistant?.cwd ?? existing.cwd;
      const matches = assistantDirectoryMatcher(this.assistantDirectory, existing, read);
      if (projects.some(project => conflictsWithAssistantDirectory(project, matches))) {
        throw new Error("普通项目目录与内置个人助理冲突");
      }
      this.assistantWorkspace?.reconcileVolume(projects, read);
    } else if (this.assistantWorkspace) {
      this.assistantDirectory = assistant?.cwd;
    }
    for (const { project, current, identity } of recoveries) {
      if (owners.get(identity) === 1) this.persistManagedBinding(project, current);
    }
  }

  private persistManagedBinding(project: RegisteredProject, current: ProjectDirectoryBinding) {
    const verified = inspectManaged(project, this.platform);
    if (!verified || verified.current.cwd !== current.cwd || verified.current.identity !== current.identity ||
        verified.current.volumeUuid !== current.volumeUuid ||
        !this.store.confirmProjectDirectory(project.id, current.identity, project.directoryIdentity ?? null,
          { previous: project.volumeUuid, current: current.volumeUuid })) {
      throw new RequestError(409, "项目目录绑定已变化，请刷新项目列表后核对目录", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    }
  }

  async initializeAdditionalBindings(timeoutMs = 500) {
    if (this.platform !== "darwin") return;
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(); }, timeoutMs);
    });
    try {
      await Promise.race([this.backfillAdditionalBindings(() => expired), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async backfillAdditionalBindings(expired: () => boolean) {
    for (const project of this.list()) {
      if (expired()) return;
      const previous = project.additionalDirectoryBindings;
      if (project.archived || !previous?.some(binding => !binding.volumeUuid)) continue;
      const next = previous.slice();
      for (let offset = 0; offset < previous.length; offset += directoryReadConcurrency) {
        await Promise.all(previous.slice(offset, offset + directoryReadConcurrency).map(async (binding, index) => {
          if (binding.volumeUuid) return;
          const directory = await identifyProjectDirectoryAsync(binding.cwd);
          if (expired() || !directory?.directoryGeneration || directory.cwd !== binding.cwd ||
              registrationIdentity(directory) !== binding.identity) return;
          const volumeUuid = readDirectoryVolume(binding.cwd, this.platform);
          if (!volumeUuid) return;
          const verified = await identifyProjectDirectoryAsync(binding.cwd);
          if (!expired() && verified?.cwd === binding.cwd && registrationIdentity(verified) === binding.identity) {
            next[offset + index] = { ...binding, volumeUuid };
          }
        }));
        if (expired()) return;
      }
      if (next.some((binding, index) => binding !== previous[index])) {
        this.store.replaceProjectAdditionalDirectories(project.id, previous, next);
      }
    }
  }

  private reservedAssistantDirectory(boundOnly = false, read?: DirectoryReader) {
    if (!this.assistantDirectory) return;
    const binding = this.store.assistantWorkspace();
    if (!boundOnly || binding?.cwd) return assistantDirectoryMatcher(this.assistantDirectory, binding, read);
  }

  list(): RegisteredProject[] {
    return registeredProjects(this.config, this.store.projectRegistrations())
      .filter(project => project.id !== assistantProjectId);
  }

  assistant() {
    return this.assistantWorkspace?.project(this.list());
  }

  isAssistantTarget(id: string): boolean {
    return id === assistantProjectId && this.assistantWorkspace !== undefined;
  }

  pendingAssistantConfirmation(projects: RegisteredProject[], read: DirectoryReader) {
    return this.assistantWorkspace?.pendingConfirmation(projects, read);
  }

  listDispatchTargets(): RegisteredProject[] {
    const projects = this.list();
    return this.assistantWorkspace ? [this.assistantWorkspace.project(projects), ...projects] : projects;
  }

  requireActive(id: string, allowPreviousId = false) {
    return this.activeProject(id, allowPreviousId).project;
  }

  activateForDispatch(id: string) {
    if (id === assistantProjectId && this.assistantWorkspace) {
      const projects = this.list();
      this.assistantWorkspace.reconcileVolume(projects, directoryReader());
      return this.assistantWorkspace.requireActive(projects);
    }
    const read = directoryReader();
    const { project } = this.activeProject(id, false, read);
    if (project.source === "managed" && this.platform === "darwin") {
      const previous = this.find(id);
      if (!previous || previous.archived) throw new RequestError(409, "项目目录配置已变化，请重试");
      const observed = inspectManaged(previous, this.platform, read);
      if (observed?.directory.directoryGeneration && observed.current.volumeUuid &&
          (observed.state === "recover" || (observed.state === "match" && !previous.volumeUuid))) {
        this.persistManagedBinding(previous, observed.current);
        return { ...project, volumeUuid: observed.current.volumeUuid };
      }
    }
    return project;
  }

  toolOptionsTarget(id: string) {
    // A first assistant request can create the directory during activation.
    const read = directoryReader();
    const { project, reserved } = this.activeProject(id, false, id === assistantProjectId ? undefined : read);
    const workspace = this.createToolWorkspace(project, projectDirectorySettings(project), undefined, read);
    const configured = projectDirectoryBinding(project.cwd, read);
    if (!configured || workspaceKey(project.id, configured) !== workspace.key ||
        (project.kind === "assistant" && configured.identity !== project.directoryIdentity) ||
        (project.cwd !== workspace.cwd && reserved?.(workspace.cwd))) {
      throw new RequestError(422, "项目目录已变更，请重试");
    }
    return { project, workspace, directoriesKey: projectDirectoriesKey(project, read) };
  }

  private activeProject(id: string, allowPreviousId = false, read?: DirectoryReader) {
    const projects = this.list();
    if (id === assistantProjectId && this.assistantWorkspace) return { project: this.assistantWorkspace.requireActive(projects, read) };
    const project = requireActiveProject(projects, id, allowPreviousId, read, this.platform);
    const reserved = this.reservedAssistantDirectory(true, read);
    if (reserved && conflictsWithAssistantDirectory(project, reserved)) {
      throw new RequestError(400, "项目目录与个人助理冲突", "PROJECT_DIRECTORY_CONFLICT");
    }
    return { project, reserved };
  }

  private assertSessionWorkspace(id: string, cwd: string, directories: readonly string[], expectedSettings: string | undefined,
    read: DirectoryReader) {
    try {
      const { project, reserved } = this.activeProject(id, false, read);
      const settings = projectDirectorySettings(project);
      if (expectedSettings !== undefined && expectedSettings !== settings) throw new ToolFailure(additionalDirectoriesChanged);
      if (project.kind === "assistant" && directories.length) throw new ToolFailure("个人助理目录不可用或已变化，请恢复原目录");
      if (reserved && [cwd, ...directories].some(reserved)) throw new ToolFailure("项目目录与个人助理冲突");
      const actual = projectDirectoryBinding(cwd, read);
      const primary = project.kind === "assistant" ? { cwd: project.cwd, identity: project.directoryIdentity } :
        projectDirectoryBinding(project.cwd, read);
      if (!primary || actual?.cwd !== primary.cwd || actual.identity !== primary.identity) {
        throw new ToolFailure(project.kind === "assistant" ? "个人助理目录不可用或已变化，请恢复原目录" : "项目目录不可用或已变化，请重试");
      }
      return { project, settings };
    } catch (error) {
      if (error instanceof RequestError) throw new ToolFailure(error.message);
      throw error;
    }
  }

  private assertResolvedSessionDirectoriesAvailable(paths: readonly string[], read?: DirectoryReader) {
    const reserved = this.reservedAssistantDirectory(true, read);
    if (reserved && paths.some(reserved)) throw new ToolFailure("项目目录与个人助理冲突");
  }

  async additionalDirectoriesForSession(id: string, expectedSettings?: string) {
    if (id === assistantProjectId && this.assistantWorkspace) {
      const settings = projectDirectorySettings(this.requireActive(id));
      if (expectedSettings !== undefined && settings !== expectedSettings) throw new ToolFailure(additionalDirectoriesChanged);
      const assertCurrent: CheckSessionDirectories = (_read, verifiedSettings) => {
        if ((verifiedSettings ?? projectDirectorySettings(this.requireActive(id))) !== settings) {
          throw new ToolFailure(additionalDirectoriesChanged);
        }
      };
      return { directories: [], bindings: [], assertCurrent };
    }
    const project = this.sessionProject(id);
    if (!project || project.archived || (project.source === "managed" && !project.directoryIdentity)) {
      throw new ToolFailure("项目目录配置不可用，请重新选择项目");
    }
    let settings = projectDirectorySettings(project);
    if (expectedSettings !== undefined && settings !== expectedSettings) throw new ToolFailure(additionalDirectoriesChanged);
    const paths = project.additionalDirectories ?? [];
    let bindings: ProjectDirectoryBinding[] = [];
    let verifiedBindings: ProjectDirectoryBinding[] = [];
    const assertCurrent: CheckSessionDirectories = (read = directoryReader(), verifiedSettings) => {
      if ((verifiedSettings ?? projectDirectorySettings(this.sessionProject(id, read))) !== settings) {
        throw new ToolFailure(additionalDirectoriesChanged);
      }
      // Workspace validation already checked the active settings and reserved
      // paths. Standalone authorization checks still check them here.
      if (verifiedSettings === undefined) this.assertResolvedSessionDirectoriesAvailable(bindings.map(binding => binding.cwd), read);
      if (bindings.some((binding, index) => {
        const configured = projectDirectoryBinding(paths[index]!, read);
        if (configured?.identity !== binding.identity || configured.cwd !== binding.cwd ||
          projectDirectoryBinding(binding.cwd, read)?.identity !== binding.identity) return true;
        const expected = verifiedBindings[index]?.volumeUuid;
        const current = expected && readDirectoryVolume(binding.cwd, this.platform);
        return Boolean(current && current !== expected);
      })) {
        throw new ToolFailure(additionalDirectoriesChanged);
      }
    };
    if (!paths.length) return { directories: [], bindings: [], assertCurrent };
    try {
      const result = await bindAdditionalDirectories(await directoryIdentityAsync(project.cwd), paths,
        project.additionalDirectoryBindings, project.source === "managed" ? this.platform : undefined);
      verifiedBindings = result.bindings;
      bindings = verifiedBindings.map(physicalBinding);
    } catch (error) {
      assertCurrent();
      if (error instanceof RequestError) throw new ToolFailure(error.message);
      throw error;
    }
    const previous = project.additionalDirectoryBindings;
    if (previous && expectedSettings === undefined && JSON.stringify(previous) !== JSON.stringify(verifiedBindings)) {
      const target = { ...project, additionalDirectoryBindings: verifiedBindings };
      const nextSettings = projectDirectorySettings(target);
      const alreadyUpdated = () => {
        const observed = this.sessionProject(id);
        return observed && projectDirectorySettings(observed) === nextSettings && observed.volumeUuid === project.volumeUuid &&
          JSON.stringify(observed.additionalDirectoryBindings) === JSON.stringify(verifiedBindings);
      };
      const converged = alreadyUpdated();
      if (converged) settings = nextSettings;
      assertCurrent();
      if (!converged) {
        if (!this.store.replaceProjectAdditionalDirectories(id, previous, verifiedBindings) && !alreadyUpdated()) {
          throw new ToolFailure(additionalDirectoriesChanged);
        }
        settings = nextSettings;
      }
    } else {
      assertCurrent();
    }
    return { directories: bindings.map(directory => directory.cwd), bindings, assertCurrent };
  }

  private sessionProject(id: string, read?: DirectoryReader) {
    const project = this.find(id);
    if (project?.source !== "managed" || project.archived || !project.directoryIdentity) return project;
    const active = effectiveProject(project, this.platform, read);
    if (active) return active;
    throw new ToolFailure("项目目录不可用或已指向其他位置");
  }

  private find(id: string) {
    if (id === assistantProjectId) return;
    const configured = this.config.find(project => project.id === id);
    const registration = this.store.projectRegistration(id);
    return registeredProjects(configured ? [configured] : [], registration ? [registration] : [])[0];
  }

  toolWorkspace(id: string, expectedSettings?: string, onCheck?: WorkspaceCheck) {
    return this.createToolWorkspace(this.requireActive(id), expectedSettings, onCheck);
  }

  private createToolWorkspace(project: RegisteredProject, expectedSettings?: string,
    onCheck?: WorkspaceCheck, initialRead?: DirectoryReader) {
    let settings = expectedSettings;
    try {
      return projectWorkspace(project.cwd, project.id, (cwd, directories, read) => {
        const { project: active, settings: verifiedSettings } = this.assertSessionWorkspace(project.id, cwd, directories ?? [], settings, read);
        if (directories !== undefined) settings ??= verifiedSettings;
        onCheck?.(active, path => projectDirectoryBinding(path, read));
        return verifiedSettings;
      }, initialRead);
    } catch (error) {
      if (error instanceof ToolFailure) throw new RequestError(422, error.message);
      throw error;
    }
  }

  systemToolWorkspace(path: string) {
    return systemWorkspace(path, cwd => {
      if (!this.excludeReservedDirectories([{ cwd }]).length) {
        throw new ToolFailure("系统探测目录与项目保留目录冲突");
      }
    });
  }

  defaultProject() {
    for (const project of this.list()) {
      if (!projectDirectoryBinding(project.cwd)) continue;
      try { return this.requireActive(project.id); }
      catch (error) { if (!(error instanceof RequestError)) throw error; }
    }
  }

  async prepareAdd(cwdInput: string, name: string | undefined, paths: readonly string[]) {
    if (!paths.length) return () => this.add(cwdInput, name, []);
    const directory = await identifyProjectDirectoryAsync(cwdInput);
    if (!directory) throw new RequestError(400, "请选择可访问的绝对目录，不能使用文件系统根目录");
    const prepared = observedBinding(directory, this.platform);
    const { bindings } = await bindAdditionalDirectories(directory.identity, paths, undefined, this.platform);
    return () => this.add(cwdInput, name, bindings, prepared);
  }

  private add(cwdInput: string, name: string | undefined, bindings: ProjectDirectoryBinding[] = [], prepared?: ProjectDirectoryBinding) {
    const directory = identifyProjectDirectory(cwdInput);
    if (!directory) throw new RequestError(400, "请选择可访问的绝对目录，不能使用文件系统根目录");
    const current = observedBinding(directory, this.platform);
    if (prepared && (prepared.cwd !== current.cwd || prepared.identity !== current.identity ||
        prepared.volumeUuid !== current.volumeUuid)) {
      throw new RequestError(409, "项目主目录已变化，请核对后重试", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    }
    const { cwd, identity } = directory;
    this.assertAssistantDirectoriesAvailable([cwd, ...bindings.map(binding => binding.cwd)]);
    const projects = this.list();
    const reserved = reservedDirectory(cwd, identity, projects);
    if (reserved) throw reservedDirectoryError(reserved, 409);
    if (projects.some(project => (!project.archived && project.cwd === cwd) ||
        (directoryStillRegistered(project, undefined, this.platform) && directoryMatches(cwd, identity, project.cwd)))) {
      throw new RequestError(409, "此目录已登记，请在项目列表中查看", "PROJECT_DIRECTORY_EXISTS");
    }
    // Reserve configured IDs and aliases separately from generated IDs.
    let id: string;
    do { id = randomUUID(); } while (this.reservedIds.has(id) || this.store.projectRegistration(id));
    this.verifyAdditionalBindings(bindings);
    this.store.addProjectRegistration(id, name ?? basename(cwd), cwd, current.identity, bindings, current.volumeUuid);
    return id;
  }

  async prepareAdditionalDirectoriesUpdate(id: string, paths: readonly string[]) {
    const project = this.find(id);
    if (!project) throw new RequestError(404, "未找到要修改的项目");
    if (project.source === "config") throw new RequestError(400, "请在工作机配置中修改此项目的额外目录");
    const settings = projectDirectorySettings(project);
    const { bindings, unreadableVolumes } = paths.length ? await bindAdditionalDirectories(await directoryIdentityAsync(project.cwd), paths,
      project.additionalDirectoryBindings, this.platform) : { bindings: [], unreadableVolumes: new Set<string>() };
    return () => {
      if (projectDirectorySettings(this.find(id)) !== settings) {
        throw new RequestError(409, additionalDirectoriesChanged, "PROJECT_ADDITIONAL_DIRECTORIES_CHANGED");
      }
      this.assertAssistantDirectoriesAvailable(bindings.map(binding => binding.cwd));
      this.verifyAdditionalBindings(bindings, unreadableVolumes);
      if (!this.store.replaceProjectAdditionalDirectories(id, project.additionalDirectoryBindings ?? [], bindings)) {
        throw new RequestError(409, additionalDirectoriesChanged, "PROJECT_ADDITIONAL_DIRECTORIES_CHANGED");
      }
      return id;
    };
  }

  private verifyAdditionalBindings(bindings: ProjectDirectoryBinding[], unreadableVolumes?: Set<string>) {
    for (const binding of bindings) {
      const directory = identifyProjectDirectory(binding.cwd);
      const volumeUuid = binding.volumeUuid && readDirectoryVolume(binding.cwd, this.platform);
      if (!directory || directory.cwd !== binding.cwd || registrationIdentity(directory) !== binding.identity ||
          (binding.volumeUuid && binding.volumeUuid !== volumeUuid && (volumeUuid || !unreadableVolumes?.has(binding.cwd)))) {
        throw new RequestError(409, additionalDirectoriesChanged, "PROJECT_ADDITIONAL_DIRECTORIES_CHANGED");
      }
    }
  }

  update(id: string, change: { name: string } | { archived: boolean } | { confirmDirectory: string } | { delete: true }) {
    const projects = this.list();
    if (id === assistantProjectId && this.assistantWorkspace && "confirmDirectory" in change) {
      const project = this.assistantWorkspace.project(projects, directoryReader());
      if (!project.assistantUnavailableReason) {
        throw new RequestError(409, "该项目无需确认目录", "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
      }
      const candidate = project.assistantDirectoryCandidate;
      if (!candidate || !project.directoryIdentity || directoryConfirmationToken(project, candidate) !== change.confirmDirectory ||
          !this.assistantWorkspace.confirmDirectory(candidate, project.directoryIdentity)) {
        throw new RequestError(409, "个人助理目录已变化，请刷新项目列表后核对目录", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
      }
      return id;
    }
    const project = projects.find(item => item.id === id);
    if (!project) throw new RequestError(404, "未找到要修改的项目");
    if ("name" in change) this.store.renameProjectRegistration(project.id, change.name);
    else if ("confirmDirectory" in change) this.confirmDirectory(project, projects, change.confirmDirectory);
    else if ("delete" in change) {
      if (project.source !== "managed") {
        throw new RequestError(409, "请在工作机配置中移除此项目", "PROJECT_CONFIG_MANAGED");
      }
      if (!project.archived) throw new RequestError(409, "请先归档项目", "PROJECT_NOT_ARCHIVED");
      this.store.markProjectDeleted(project.id);
    } else {
      if (!change.archived) this.assertAssistantDirectoriesAvailable([project.cwd, ...(project.additionalDirectories ?? [])]);
      if (!change.archived && project.source === "managed" && !project.directoryIdentity) {
        throw new RequestError(409, "请先确认旧项目的目录身份", "PROJECT_DIRECTORY_CONFIRMATION_REQUIRED");
      }
      if (!change.archived && !directoryStillRegistered(project, undefined, this.platform)) {
        throw new RequestError(409, "原登记目录已不可用或已指向其他位置。请恢复原目录，或将新目录登记为新项目。",
          "PROJECT_DIRECTORY_UNAVAILABLE");
      }
      const reserved = !change.archived && managedReservationConflict(project, projects);
      if (reserved) throw reservedDirectoryError(reserved, 409);
      if (!change.archived && activeDirectoryConflict(project, projects, undefined, this.platform)) {
        throw new RequestError(409, "该目录已有启用的项目，请在项目列表归档另一项后再恢复", "PROJECT_DIRECTORY_CONFLICT");
      }
      this.store.setProjectArchived(project.id, change.archived);
    }
    return project.id;
  }

  private confirmDirectory(project: RegisteredProject, projects: RegisteredProject[], token: string) {
    if (project.source !== "managed") {
      throw new RequestError(409, "该项目无需确认目录", "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
    }
    const observed = inspectManaged(project, this.platform);
    if (observed?.state === "match" || observed?.state === "recover") {
      throw new RequestError(409, "该项目无需确认目录", "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
    }
    if (!observed || observed.state !== "confirm" || directoryConfirmationToken(project, observed.current) !== token) {
      throw new RequestError(409, "项目目录已变化，请刷新项目列表后核对目录", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    }
    const { directory, current } = observed;
    this.assertAssistantDirectoriesAvailable([directory.cwd, ...(project.additionalDirectories ?? [])]);
    const reserved = reservedDirectory(directory.cwd, directory.identity, projects);
    if (reserved) throw reservedDirectoryError(reserved, 409);
    if (projects.some(other => other.id !== project.id && directoryStillRegistered(other, undefined, this.platform) &&
        (other.source === "managed" || !other.archived) && directoryMatches(directory.cwd, directory.identity, other.cwd))) {
      throw new RequestError(409, "此目录已由其他项目登记", "PROJECT_DIRECTORY_CONFLICT");
    }
    this.persistManagedBinding(project, current);
  }

  excludeReservedDirectories(directories: { cwd: string }[]) {
    const reservedPaths = this.config.flatMap(project => project.previousCwd ? [project.previousCwd] : []);
    const reserved = this.reservedAssistantDirectory();
    if (!reservedPaths.length && !reserved) return directories;
    const reservedIdentities = new Set(reservedPaths.map(directoryIdentity).filter(identity => identity !== undefined));
    return directories.filter(({ cwd }) => {
      const identity = directoryIdentity(cwd);
      return !reserved?.(cwd) &&
        !reservedPaths.includes(cwd) && (identity === undefined || !reservedIdentities.has(identity));
    });
  }

  private assertAssistantDirectoriesAvailable(paths: string[]) {
    const reserved = this.reservedAssistantDirectory();
    if (reserved && paths.some(reserved)) {
      throw new RequestError(409, "此目录保留给个人助理", "PROJECT_DIRECTORY_RESERVED");
    }
  }
}
