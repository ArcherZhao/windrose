import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import { realpathSync } from "node:fs";
import { ToolFailure } from "./tool-failure.ts";
import { directoryReader, identifyProjectDirectory, registeredDirectoryIdentity, type DirectoryReader } from "./working-directory.ts";

const workspaces = new WeakSet<object>();

export type CheckSessionDirectories = (read?: DirectoryReader, verifiedSettings?: string) => void;
type Validate = (cwd: string, directories: readonly string[] | undefined, read: DirectoryReader) => string | void;
type Scope = "project" | "system" | "standalone";
type DirectoryBinding = { cwd: string; identity: string };
export type SessionWorkspaceBinding = { primary: DirectoryBinding; additional: DirectoryBinding[] };

export function workspaceKey(projectId: string, binding: { cwd: string; identity: string }) {
  return JSON.stringify([projectId, binding.cwd, binding.identity]);
}

// A workspace belongs to one operation. Protocol retries keep the original
// process directory. Additional directories are selected after the handshake.
function createWorkspace(path: string, kind: Scope, id: string, validate: Validate, initialRead?: DirectoryReader) {
  let cwd: string;
  try { cwd = realpathSync(path); } catch { throw new ToolFailure("项目目录不可用"); }
  const initial = initialRead ? initialRead(cwd) : identifyProjectDirectory(cwd, { allowFilesystemRoot: true });
  if (!initial) throw new ToolFailure("项目目录不可用");
  const identity = registeredDirectoryIdentity(initial);
  const primary = { cwd: initial.cwd, identity };
  const key = workspaceKey(id, primary);
  let session: { directories: readonly string[]; bindings?: DirectoryBinding[]; assertCurrent?: CheckSessionDirectories } | undefined;
  function checkDirectories() {
    const read = directoryReader();
    const matches = (candidate: string) => {
      const current = read(candidate);
      return current?.cwd === primary.cwd && registeredDirectoryIdentity(current) === identity;
    };
    if (!matches(path) || (path !== cwd && !matches(cwd))) throw new ToolFailure("项目目录已变更，请重试");
    const verifiedSettings = validate(cwd, session?.directories, read);
    session?.assertCurrent?.(read, verifiedSettings || undefined);
    return read;
  }
  function check() { checkDirectories(); }
  function bindSession(requestCwd: string, directories: readonly string[], assertCurrent?: CheckSessionDirectories,
    bindings?: readonly DirectoryBinding[]) {
    if (requestCwd !== cwd) throw new ToolFailure("会话目录与工具工作目录不一致");
    session ??= { directories: [...directories], bindings: bindings?.map(binding => ({ ...binding })) ??
      (directories.length ? undefined : []), assertCurrent };
    if (session.directories.length !== directories.length ||
        directories.some((directory, index) => session!.directories[index] !== directory)) {
      throw new ToolFailure("项目额外目录配置已变化，请重试");
    }
    check();
  }
  // Only an automatic follow-up needs to persist the binding of the active turn.
  function captureSessionBinding(): SessionWorkspaceBinding {
    if (!session?.bindings) throw new ToolFailure("原会话目录上下文缺失，请重新发起任务");
    const read = checkDirectories();
    if (session.bindings.length !== session.directories.length || session.bindings.some((binding, index) => {
      const observed = read(session!.directories[index]!);
      return observed?.cwd !== binding.cwd || registeredDirectoryIdentity(observed) !== binding.identity;
    })) throw new ToolFailure("项目额外目录配置已变化，请重试");
    return { primary: { ...primary }, additional: session.bindings.map(binding => ({ ...binding })) };
  }
  const workspace = Object.freeze({ path, cwd, kind, key, check, bindSession, captureSessionBinding });
  workspaces.add(workspace);
  return workspace;
}

export type ToolWorkspace = ReturnType<typeof createWorkspace>;

export function projectWorkspace(path: string, projectId: string, validate: Validate, initialRead?: DirectoryReader) {
  return createWorkspace(path, "project", projectId, validate, initialRead);
}

export function systemWorkspace(path: string, validate: (cwd: string) => void) {
  return createWorkspace(path, "system", "", validate);
}

// Only standalone scripts and test fixtures run without a project catalog.
export function standaloneWorkspace(path: string) {
  return createWorkspace(path, "standalone", "", () => {});
}

export function requireWorkspace(workspace: ToolWorkspace, scope: "project" | "system" | "any" = "project") {
  if (!workspaces.has(workspace) ||
      (scope !== "any" && workspace.kind !== scope && workspace.kind !== "standalone")) {
    throw new ToolFailure("工具工作目录上下文无效");
  }
  workspace.check();
  return workspace;
}

export function spawnTool(workspace: ToolWorkspace, command: string, args: readonly string[],
  options: Omit<SpawnOptions, "cwd">): ChildProcessWithoutNullStreams {
  requireWorkspace(workspace, "any");
  return spawn(command, args, { ...options, cwd: workspace.cwd }) as ChildProcessWithoutNullStreams;
}
