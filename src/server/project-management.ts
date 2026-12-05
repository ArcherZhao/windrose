import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import { directoryIdentity, identifyProjectDirectory, isDirectDirectoryCaseVariant } from "../tools/working-directory.ts";
import { RequestError } from "./request-error.ts";
import type { ProjectRegistration, Store } from "./store.ts";

export type Project = { id: string; name: string; cwd: string; previousCwd?: string; previousId?: string; memoryKey?: string };
type RegisteredProject = Project & { archived?: true; source: "config" | "managed"; directoryIdentity?: string };

function observeManagedDirectory(project: RegisteredProject) {
  const directory = identifyProjectDirectory(project.cwd);
  if (!directory || (directory.cwd !== project.cwd &&
      !isDirectDirectoryCaseVariant(project.cwd, directory.cwd, directory.identity))) return;
  return directory;
}

function registrationIdentity(directory: NonNullable<ReturnType<typeof identifyProjectDirectory>>) {
  return directory.directoryGeneration ? directory.identity + ":" + directory.directoryGeneration : directory.identity;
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
  const overrides = new Map(registrations.filter(row => row.cwd === null).map(row => [row.id, row]));
  const projects: RegisteredProject[] = config.map(project => {
    const override = overrides.get(project.id);
    return {
      ...project, name: override?.name ?? project.name, source: "config",
      ...(override?.archived ? { archived: true } : {}),
    };
  });
  for (const row of registrations) {
    if (row.cwd === null || row.name === null) continue;
    projects.push({
      id: row.id, name: row.name, cwd: row.cwd, source: "managed",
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

  defaultProject() {
    const projects = this.list();
    return projects.find(project => !project.archived && directoryStillRegistered(project) &&
      !managedReservationConflict(project, projects) && !activeCrossSourceConflict(project, projects));
  }

  add(cwdInput: string, name?: string) {
    const directory = identifyProjectDirectory(cwdInput);
    if (!directory) throw new RequestError(400, "请选择可访问的绝对目录，不能使用文件系统根目录");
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
    do { id = randomUUID(); } while (this.reservedIds.has(id) || projects.some(project => project.id === id));
    this.store.addProjectRegistration(id, name ?? basename(cwd), cwd, registrationIdentity(directory));
    return id;
  }

  update(id: string, change: { name: string } | { archived: boolean } | { confirmDirectory: string }) {
    const projects = this.list();
    const project = projects.find(item => item.id === id);
    if (!project) throw new RequestError(404, "未找到要修改的项目");
    if ("name" in change) this.store.renameProjectRegistration(project.id, change.name);
    else if ("confirmDirectory" in change) this.confirmDirectory(project, projects, change.confirmDirectory);
    else {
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
