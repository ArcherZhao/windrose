import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute, parse, resolve } from "node:path";
import { ToolFailure } from "../tools/tool-failure.ts";
import { directoryIdentity, directoryIdentityAsync, identifyProjectDirectory, identifyProjectDirectoryAsync,
  isDirectDirectoryCaseVariant, isDirectDirectoryCaseVariantAsync } from "../tools/working-directory.ts";
import { RequestError } from "./request-error.ts";
import type { ProjectDirectoryBinding, ProjectRegistration, Store } from "./store.ts";

export type Project = {
  id: string; name: string; cwd: string; additionalDirectories?: string[];
  previousCwd?: string; previousId?: string; memoryKey?: string;
};
type RegisteredProject = Project & {
  archived?: true; source: "config" | "managed"; directoryIdentity?: string;
  additionalDirectoryBindings?: ProjectDirectoryBinding[];
};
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

async function bindAdditionalDirectories(primaryIdentity: string | undefined, paths: readonly string[],
  existing?: readonly ProjectDirectoryBinding[]) {
  const identities = new Set([primaryIdentity]);
  const bindings = new Map(existing?.map(binding => [binding.cwd, binding]));
  const checked: ProjectDirectoryBinding[] = [];
  for (let start = 0; start < paths.length; start += directoryReadConcurrency) {
    const batch = await Promise.all(paths.slice(start, start + directoryReadConcurrency).map(async path => {
      const directory = await identifyProjectDirectoryAsync(path);
      const binding = bindings.get(path) ?? (directory && bindings.get(directory.cwd));
      if (!directory || (binding && (binding.identity !== registrationIdentity(directory) ||
        (binding.cwd !== directory.cwd && !await isDirectDirectoryCaseVariantAsync(binding.cwd, directory.cwd, directory.identity))))) {
        throw new RequestError(400, `额外目录不可用或已变化：${path}`, "PROJECT_ADDITIONAL_DIRECTORY_UNAVAILABLE");
      }
      return { path, directory };
    }));
    for (const { path, directory } of batch) {
      if (identities.has(directory.identity)) throw new RequestError(400, `额外目录与主目录或另一额外目录重复：${path}`);
      identities.add(directory.identity);
      checked.push({ cwd: directory.cwd, identity: registrationIdentity(directory) });
    }
  }
  return checked;
}

export function projectDirectorySettings(project?: RegisteredProject) {
  return project && JSON.stringify([project.cwd, project.directoryIdentity, project.archived,
    project.additionalDirectoryBindings ?? project.additionalDirectories]);
}

function observeManagedDirectory(project: RegisteredProject) {
  const directory = identifyProjectDirectory(project.cwd);
  if (!directory || (directory.cwd !== project.cwd &&
      !isDirectDirectoryCaseVariant(project.cwd, directory.cwd, directory.identity))) return;
  return directory;
}

function registrationIdentity(directory: ObservedDirectory) {
  return directory.directoryGeneration ? directory.identity + ":" + directory.directoryGeneration : directory.identity;
}

export function projectDirectoryBinding(path: string): ProjectDirectoryBinding | undefined {
  const directory = identifyProjectDirectory(path, { allowFilesystemRoot: true });
  if (directory) return { cwd: directory.cwd, identity: registrationIdentity(directory) };
}

function directoryStillRegistered(project: RegisteredProject) {
  if (project.source === "config") return true;
  const directory = project.directoryIdentity && observeManagedDirectory(project);
  return Boolean(directory && registrationIdentity(directory) === project.directoryIdentity);
}

function directoryConfirmationToken(project: RegisteredProject, identity: string) {
  return createHash("sha256").update(JSON.stringify([project.id, project.cwd, identity])).digest("hex");
}

export function projectDirectoryPresentation(project: RegisteredProject) {
  if (project.source === "config") return { cwd: identifyProjectDirectory(project.cwd)?.cwd ?? project.cwd };
  const directory = observeManagedDirectory(project);
  if (directory) {
    const identity = registrationIdentity(directory);
    if (!project.directoryIdentity) {
      return { cwd: directory.cwd, directoryUnavailable: true as const,
        directoryConfirmationToken: directoryConfirmationToken(project, identity) };
    }
    if (identity === project.directoryIdentity) return { cwd: directory.cwd };
  }
  return { cwd: project.cwd, directoryUnavailable: true as const };
}

export function projectAvailability(project: RegisteredProject) {
  if (project.source === "config") return {};
  if (project.directoryIdentity) return directoryStillRegistered(project) ? {} : { directoryUnavailable: true };
  return { directoryUnavailable: true, ...(observeManagedDirectory(project) ? { needsDirectoryConfirmation: true } : {}) };
}

function directoryMatches(cwd: string, identity: string | undefined, other: string) {
  return cwd === other || (identity !== undefined && directoryIdentity(other) === identity);
}

function activeCrossSourceConflict(project: RegisteredProject, projects: RegisteredProject[]) {
  if (!directoryStillRegistered(project)) return;
  const identity = directoryIdentity(project.cwd);
  return projects.find(other => other.source !== project.source && !other.archived &&
    directoryStillRegistered(other) && directoryMatches(project.cwd, identity, other.cwd));
}

function reservedDirectory(cwd: string, identity: string | undefined, projects: RegisteredProject[]) {
  return projects.find(project => project.previousCwd && directoryMatches(cwd, identity, project.previousCwd));
}

function managedReservationConflict(project: RegisteredProject, projects: RegisteredProject[]) {
  if (project.source !== "managed" || !directoryStillRegistered(project)) return;
  return reservedDirectory(project.cwd, directoryIdentity(project.cwd), projects);
}

function reservedDirectoryError(owner: RegisteredProject, status: number) {
  return new RequestError(status, `此目录保留给项目「${owner.name}」的旧会话。请选择其他目录，或请工作机管理员核对 previousCwd 配置。`,
    status === 409 ? "PROJECT_DIRECTORY_RESERVED" : undefined);
}

export function registeredProjects(config: Project[], registrations: ProjectRegistration[]): RegisteredProject[] {
  const overrides = new Map(registrations.filter(row => row.cwd === null && !row.deleted).map(row => [row.id, row]));
  const projects: RegisteredProject[] = config.map(project => {
    const override = overrides.get(project.id);
    return {
      ...project, name: override?.name ?? project.name, source: "config",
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
    });
  }
  return projects;
}

export function requireActiveProject(projects: RegisteredProject[], id: string, allowPreviousId = false) {
  const project = projects.find(item => item.id === id || (allowPreviousId && item.previousId === id));
  if (!project) throw new RequestError(400, "请选择已登记的项目");
  if (project.archived) throw new RequestError(400, "项目已归档，请恢复后再派发");
  if (project.source === "managed" && !project.directoryIdentity) {
    throw new RequestError(400, "旧项目需在项目管理中确认目录身份后再继续");
  }
  if (!directoryStillRegistered(project)) {
    throw new RequestError(400, "项目目录不可用或已指向其他位置");
  }
  const reserved = managedReservationConflict(project, projects);
  if (reserved) throw reservedDirectoryError(reserved, 400);
  if (activeCrossSourceConflict(project, projects)) {
    throw new RequestError(400, "该目录存在两个启用的项目，请先归档其中一项");
  }
  return project;
}

export class ProjectCatalog {
  private readonly config: Project[];
  private readonly store: Store;
  private readonly reservedIds: Set<string>;

  constructor(config: Project[], store: Store) {
    this.config = config;
    this.store = store;
    this.reservedIds = new Set(config.flatMap(project =>
      project.previousId ? [project.id, project.previousId] : [project.id]));
    if (store.projectRegistrations().some(project => project.cwd !== null && this.reservedIds.has(project.id))) {
      throw new Error("配置项目 ID 或旧 ID 与已登记的 Windrose 项目冲突");
    }
    const projects = this.list();
    for (const project of projects) {
      if (project.source !== "managed" || project.archived) continue;
      const reserved = managedReservationConflict(project, projects);
      if (reserved) {
        throw new Error(`网页登记项目「${project.id}」的目录保留给配置项目「${reserved.id}」的旧会话。请调整 previousCwd，或在恢复原配置后归档网页登记项目。`);
      }
      const conflict = activeCrossSourceConflict(project, projects);
      if (conflict) {
        throw new Error(`配置项目「${conflict.id}」与网页登记项目「${project.id}」指向同一目录。请从配置移除重复条目，或在恢复原配置后归档要停用的项目。`);
      }
    }
  }

  list(): RegisteredProject[] {
    return registeredProjects(this.config, this.store.projectRegistrations());
  }

  requireActive(id: string, allowPreviousId = false) {
    return requireActiveProject(this.list(), id, allowPreviousId);
  }

  async additionalDirectoriesForSession(id: string, expectedSettings?: string) {
    const project = this.find(id);
    if (!project || project.archived || (project.source === "managed" && !project.directoryIdentity)) {
      throw new ToolFailure("项目目录配置不可用，请重新选择项目");
    }
    const settings = projectDirectorySettings(project);
    if (expectedSettings !== undefined && settings !== expectedSettings) throw new ToolFailure(additionalDirectoriesChanged);
    const assertCurrent = () => {
      if (projectDirectorySettings(this.find(id)) !== settings) throw new ToolFailure(additionalDirectoriesChanged);
    };
    const paths = project.additionalDirectories ?? [];
    if (!paths.length) return { directories: [], bindings: [], assertCurrent };
    let bindings;
    try {
      bindings = await bindAdditionalDirectories(await directoryIdentityAsync(project.cwd), paths,
        project.additionalDirectoryBindings);
    } catch (error) {
      assertCurrent();
      if (error instanceof RequestError) throw new ToolFailure(error.message);
      throw error;
    }
    assertCurrent();
    return { directories: bindings.map(directory => directory.cwd), bindings, assertCurrent };
  }

  private find(id: string) {
    const configured = this.config.find(project => project.id === id);
    const registration = this.store.projectRegistration(id);
    return registeredProjects(configured ? [configured] : [], registration ? [registration] : [])[0];
  }

  defaultProject() {
    const projects = this.list();
    return projects.find(project => !project.archived && directoryStillRegistered(project) &&
      !managedReservationConflict(project, projects) && !activeCrossSourceConflict(project, projects));
  }

  async prepareAdd(cwdInput: string, name: string | undefined, paths: readonly string[]) {
    if (!paths.length) return () => this.add(cwdInput, name, []);
    const directory = await identifyProjectDirectoryAsync(cwdInput);
    if (!directory) throw new RequestError(400, "请选择可访问的绝对目录，不能使用文件系统根目录");
    const bindings = await bindAdditionalDirectories(directory.identity, paths);
    return () => this.add(cwdInput, name, bindings, directory);
  }

  private add(cwdInput: string, name: string | undefined, bindings: ProjectDirectoryBinding[], prepared?: ObservedDirectory) {
    const directory = identifyProjectDirectory(cwdInput);
    if (!directory) throw new RequestError(400, "请选择可访问的绝对目录，不能使用文件系统根目录");
    if (prepared && (prepared.cwd !== directory.cwd || registrationIdentity(prepared) !== registrationIdentity(directory))) {
      throw new RequestError(409, "项目主目录已变化，请核对后重试", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    }
    const { cwd, identity } = directory;
    const projects = this.list();
    const reserved = reservedDirectory(cwd, identity, projects);
    if (reserved) throw reservedDirectoryError(reserved, 409);
    if (projects.some(project => (!project.archived && project.cwd === cwd) ||
        (directoryStillRegistered(project) && directoryMatches(cwd, identity, project.cwd)))) {
      throw new RequestError(409, "此目录已登记，请在项目列表中查看", "PROJECT_DIRECTORY_EXISTS");
    }
    // Reserve configured IDs and aliases separately from generated IDs.
    let id: string;
    do { id = randomUUID(); } while (this.reservedIds.has(id) || this.store.projectRegistration(id));
    this.store.addProjectRegistration(id, name ?? basename(cwd), cwd, registrationIdentity(directory), bindings);
    return id;
  }

  async prepareAdditionalDirectoriesUpdate(id: string, paths: readonly string[]) {
    const project = this.find(id);
    if (!project) throw new RequestError(404, "未找到要修改的项目");
    if (project.source === "config") throw new RequestError(400, "请在工作机配置中修改此项目的额外目录");
    const settings = projectDirectorySettings(project);
    const bindings = paths.length ? await bindAdditionalDirectories(await directoryIdentityAsync(project.cwd), paths,
      project.additionalDirectoryBindings) : [];
    return () => {
      if (projectDirectorySettings(this.find(id)) !== settings) {
        throw new RequestError(409, additionalDirectoriesChanged, "PROJECT_ADDITIONAL_DIRECTORIES_CHANGED");
      }
      this.store.setProjectAdditionalDirectories(id, bindings);
      return id;
    };
  }

  update(id: string, change: { name: string } | { archived: boolean } | { confirmDirectory: string } | { delete: true }) {
    const projects = this.list();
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
      if (!change.archived && project.source === "managed" && !project.directoryIdentity) {
        throw new RequestError(409, "请先确认旧项目的目录身份", "PROJECT_DIRECTORY_CONFIRMATION_REQUIRED");
      }
      if (!change.archived && !directoryStillRegistered(project)) {
        throw new RequestError(409, "原登记目录已不可用或已指向其他位置。请恢复原目录，或将新目录登记为新项目。",
          "PROJECT_DIRECTORY_UNAVAILABLE");
      }
      const reserved = !change.archived && managedReservationConflict(project, projects);
      if (reserved) throw reservedDirectoryError(reserved, 409);
      if (!change.archived && activeCrossSourceConflict(project, projects)) {
        throw new RequestError(409, "该目录已有启用的项目，请在项目列表归档另一项后再恢复", "PROJECT_DIRECTORY_CONFLICT");
      }
      this.store.setProjectArchived(project.id, change.archived);
    }
    return project.id;
  }

  private confirmDirectory(project: RegisteredProject, projects: RegisteredProject[], token: string) {
    if (project.source !== "managed" || project.directoryIdentity) {
      throw new RequestError(409, "该项目无需确认目录", "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
    }
    const directory = observeManagedDirectory(project);
    const identity = directory && registrationIdentity(directory);
    if (!directory || !identity || directoryConfirmationToken(project, identity) !== token) {
      throw new RequestError(409, "项目目录已变化，请刷新项目列表后核对目录", "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    }
    const reserved = reservedDirectory(directory.cwd, directory.identity, projects);
    if (reserved) throw reservedDirectoryError(reserved, 409);
    if (projects.some(other => other.id !== project.id && directoryStillRegistered(other) &&
        (other.source === "managed" || !other.archived) && directoryMatches(directory.cwd, directory.identity, other.cwd))) {
      throw new RequestError(409, "此目录已由其他项目登记", "PROJECT_DIRECTORY_CONFLICT");
    }
    this.store.confirmProjectDirectory(project.id, identity);
  }

  excludeReservedDirectories(directories: { cwd: string }[]) {
    const reservedPaths = this.config.flatMap(project => project.previousCwd ? [project.previousCwd] : []);
    if (!reservedPaths.length) return directories;
    const reservedIdentities = new Set(reservedPaths.map(directoryIdentity).filter(identity => identity !== undefined));
    return directories.filter(({ cwd }) => {
      const identity = directoryIdentity(cwd);
      return !reservedPaths.includes(cwd) && (identity === undefined || !reservedIdentities.has(identity));
    });
  }
}
