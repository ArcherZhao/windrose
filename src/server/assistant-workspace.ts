import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { assistantProjectId } from "../assistant-id.ts";
import { localProjectIdentity } from "../memory/project-key.ts";
import { directoryIdentity, identifyProjectDirectory, onlyDirectoryDeviceChanged, registeredDirectoryIdentity, type DirectoryReader } from "../tools/working-directory.ts";
import type { RegisteredProject } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import type { Store } from "./store.ts";

export { assistantProjectId } from "../assistant-id.ts";
export type AssistantWorkspaceOptions = { cwd: string; memoryRoot: string; privatePaths: string[] };

export function hasReservedProjectMemory(options: AssistantWorkspaceOptions, store: Store) {
  // Refuse to claim an ID already present in the ordinary project namespace.
  const identity = localProjectIdentity(assistantProjectId, store.memoryIdentity().workstationUuid);
  try {
    lstatSync(join(options.memoryRoot, "projects", identity.key));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

// Resolve existing ancestors as well, so a not-yet-created workspace cannot
// alias a reserved path through a symlink in one of its parent directories.
function canonicalPath(path: string): string {
  try { return realpathSync.native(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return resolve(canonicalPath(parent), basename(path));
  }
}

function containsPath(parent: string, child: string) {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path));
}

// A stored binding still reserves its directory when the assistant cannot dispatch.
export function assistantDirectoryMatcher(cwd: string, binding: ReturnType<Store["assistantWorkspace"]>, read?: DirectoryReader) {
  const previous = binding?.cwd;
  const paths = new Set([cwd, ...(previous ? [previous] : [])]);
  const unboundIdentity = binding?.identity ? undefined : directoryIdentity(cwd);
  if (!binding?.identity) {
    try { paths.add(canonicalPath(cwd)); } catch { /* Keep the configured path reserved. */ }
  }
  return (path: string) => {
    if ([...paths].some(reserved => relative(reserved, path) === "")) return true;
    const directory = binding?.identity ? (read ?? identifyProjectDirectory)(path) : undefined;
    if (binding?.identity) {
      // A replaced assistant path may point at an ordinary project. Only the
      // persisted identity and original paths remain reserved after binding.
      if (directory && registeredDirectoryIdentity(directory) === binding.identity) return true;
    } else if (unboundIdentity && directoryIdentity(path) === unboundIdentity) {
      return true;
    }
    try {
      const canonical = directory?.cwd ?? canonicalPath(path);
      return [...paths].some(reserved => relative(reserved, canonical) === "");
    } catch { return false; }
  };
}

export function conflictsWithAssistantDirectory(project: RegisteredProject, matches: (path: string) => boolean) {
  return [project.cwd, project.previousCwd, ...(project.additionalDirectories ?? [])]
    .some(path => path !== undefined && matches(path));
}

export class AssistantWorkspace {
  private readonly options: AssistantWorkspaceOptions;
  private readonly store: Store;
  private readonly platform: NodeJS.Platform;

  constructor(options: AssistantWorkspaceOptions, store: Store, platform: NodeJS.Platform = process.platform) {
    this.options = options;
    this.store = store;
    this.platform = platform;
  }

  private pathIssue(projects: RegisteredProject[], binding: ReturnType<Store["assistantWorkspace"]>, read?: DirectoryReader) {
    try {
      const cwd = canonicalPath(this.options.cwd);
      const overlaps = (path: string) => {
        const canonical = canonicalPath(path);
        return containsPath(cwd, canonical) || containsPath(canonical, cwd);
      };
      if (overlaps(this.options.memoryRoot) || this.options.privatePaths.some(overlaps)) {
        return "个人助理目录与工作机私有文件或记忆目录重叠";
      }
      const matches = assistantDirectoryMatcher(this.options.cwd, binding, read);
      if (projects.some(project => conflictsWithAssistantDirectory(project, matches))) {
        return "个人助理目录已被普通项目占用，请核对项目配置";
      }
    } catch {
      return "个人助理目录不可用，请在工作机核对目录";
    }
  }

  private deviceChange(row: ReturnType<Store["assistantWorkspace"]>, directory: ReturnType<DirectoryReader>) {
    if (!row?.cwd || !row.identity || !directory) return;
    const candidate = { cwd: directory.cwd, identity: registeredDirectoryIdentity(directory) };
    if (onlyDirectoryDeviceChanged({ cwd: row.cwd, identity: row.identity }, candidate, this.platform)) return candidate;
  }

  pendingConfirmation(projects: RegisteredProject[], read: DirectoryReader) {
    if (this.platform !== "darwin") return;
    const row = this.store.assistantWorkspace();
    if (!row?.cwd || !row.identity) return;
    const candidate = this.deviceChange(row, read(this.options.cwd));
    if (!candidate || this.pathIssue(projects, { ...row, identity: candidate.identity }, read)) return;
    return {
      id: assistantProjectId, name: "个人助理", source: "assistant" as const, cwd: row.cwd,
      directoryIdentity: row.identity, assistantDirectoryCandidate: candidate,
      assistantUnavailableReason: "个人助理目录设备号已变化，请在项目管理中核对并确认原目录",
    };
  }

  project(projects: RegisteredProject[], read?: DirectoryReader): RegisteredProject {
    const directory = (read ?? identifyProjectDirectory)(this.options.cwd);
    const row = this.store.assistantWorkspace();
    const identity = directory && registeredDirectoryIdentity(directory);
    const changed = row?.cwd && (row.cwd !== directory?.cwd || row.identity !== identity);
    let candidate: RegisteredProject["assistantDirectoryCandidate"];
    let issue: string | undefined;
    if (changed) {
      const next = this.deviceChange(row, directory);
      if (next) {
        issue = this.pathIssue(projects, { ...row, identity: next.identity }, read);
        if (!issue) {
          candidate = next;
          issue = "个人助理目录设备号已变化，请在项目管理中核对并确认原目录";
        }
      } else {
        issue = "个人助理目录不可用或已变化，请恢复原目录";
      }
    } else {
      issue = this.pathIssue(projects, row, read);
    }
    if (!issue && !directory) {
      try {
        lstatSync(this.options.cwd);
        issue = "个人助理目录不可用，请在工作机核对目录";
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") issue = "个人助理目录不可用，请在工作机核对目录";
      }
    }
    return {
      id: assistantProjectId, name: "个人助理", kind: "assistant", source: "assistant",
      cwd: row?.cwd ?? directory?.cwd ?? this.options.cwd,
      ...(row?.identity ? { directoryIdentity: row.identity } : {}),
      ...(issue ? { assistantUnavailableReason: issue } : {}),
      ...(candidate ? { assistantDirectoryCandidate: candidate } : {}),
    };
  }

  requireActive(projects: RegisteredProject[], read?: DirectoryReader): RegisteredProject {
    const project = this.project(projects, read);
    if (project.assistantUnavailableReason) throw new RequestError(400, project.assistantUnavailableReason, "ASSISTANT_DIRECTORY_UNAVAILABLE");
    if (project.directoryIdentity) return project;
    try {
      mkdirSync(this.options.cwd, { recursive: true, mode: 0o700 });
    } catch {
      throw new RequestError(400, "个人助理目录无法创建，请在工作机核对目录", "ASSISTANT_DIRECTORY_UNAVAILABLE");
    }
    const directory = identifyProjectDirectory(this.options.cwd);
    const issue = this.pathIssue(projects, this.store.assistantWorkspace());
    if (!directory || issue) throw new RequestError(400, issue ?? "个人助理目录不可用", "ASSISTANT_DIRECTORY_UNAVAILABLE");
    const binding = { cwd: directory.cwd, identity: registeredDirectoryIdentity(directory) };
    const row = this.store.bindAssistantWorkspace(binding);
    if (row?.cwd !== binding.cwd || row.identity !== binding.identity) {
      throw new RequestError(400, "个人助理目录已变化，请恢复原目录", "ASSISTANT_DIRECTORY_UNAVAILABLE");
    }
    return { ...project, cwd: binding.cwd, directoryIdentity: binding.identity };
  }
}
