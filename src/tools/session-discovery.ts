import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { methods, RequestError, type AgentCapabilities } from "@agentclientprotocol/sdk";
import { hasCodexSession } from "./codex-sessions.ts";
import { hermesPageSize, readHermesSessions, readRecentHermesSessionDirectories } from "./hermes-sessions.ts";
import { encodeSessionCursor, nativeSessionCursorLimit, type SessionListCursor } from "./session-list-cursor.ts";
import { ToolFailure } from "./tool-failure.ts";
import type { ToolWorkspace } from "./tool-workspace.ts";
import { directoryIdentity, identifyProjectDirectory, isDirectDirectoryCaseVariant } from "./working-directory.ts";

type Agent = Pick<import("./acp-protocol.ts").GuardedAgent, "request">;
type SessionQueryState = {
  cwd: string;
  workspace: ToolWorkspace;
  protocolVersion?: 1 | 2;
  finishing: boolean;
  needsInteraction: boolean;
  hermesDatabase?: string;
  codexDatabase?: string;
};

export type SessionLookupProgress = {
  method: "session/list" | "session/resume" | "session/load" | "session/fork" | null;
  lookupScope: "project" | "previous_project" | "global" | null;
  directedLookupTimedOut: boolean;
  globalLookupTimedOut: boolean;
  methodStartedAt?: number;
};

export function sessionIdIsValid(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && sessionId.trim().length > 0 && sessionId.length <= 1024;
}

export function activePreviousCwd(cwd: string, previousCwd: string | undefined) {
  if (!previousCwd || !isAbsolute(previousCwd) || previousCwd === cwd) return;
  try {
    if (!lstatSync(previousCwd, { throwIfNoEntry: false })) return previousCwd;
    const current = directoryIdentity(cwd);
    if (current && directoryIdentity(previousCwd) === current) return previousCwd;
  } catch {
    // An inaccessible or dangling path does not establish project ownership.
  }
}

function sessionDirectoryMatcher(cwd: string, previousCwd?: string, previouslyDelivered = false) {
  const canonical = realpathSync.native(cwd);
  const identity = directoryIdentity(canonical);
  const activePrevious = activePreviousCwd(cwd, previousCwd);
  const checked = new Map<string, boolean>();
  return (directory: unknown) => {
    if (typeof directory !== "string" || !isAbsolute(directory)) return false;
    if (directory === canonical || directory === activePrevious) return true;
    const cached = checked.get(directory);
    if (cached !== undefined) return cached;
    const matches = !!identity && (isDirectDirectoryCaseVariant(directory, canonical, identity) ||
      (previouslyDelivered && resolve(directory) === directory && directoryIdentity(directory) === identity));
    if (checked.size < 512) checked.set(directory, matches);
    return matches;
  };
}

/** The git worktree containing `directory` (a real path) and its repository's common git dir. */
function gitWorktree(directory: string) {
  for (let current = directory; ; current = dirname(current)) {
    const marker = join(current, ".git");
    const stats = lstatSync(marker, { throwIfNoEntry: false });
    if (stats?.isDirectory()) return { root: current, commonDir: realpathSync.native(marker) };
    if (stats?.isFile()) {
      const gitDir = /^gitdir:\s*(.+)$/m.exec(readFileSync(marker, "utf8"))?.[1]?.trim();
      if (!gitDir) return;
      const linked = resolve(current, gitDir);
      let commonDir = linked;
      try {
        commonDir = resolve(linked, readFileSync(join(linked, "commondir"), "utf8").trim());
      } catch {
        // Without `commondir` the git dir is the common dir.
      }
      return { root: current, commonDir: realpathSync.native(commonDir) };
    }
    if (dirname(current) === current) return;
  }
}

/**
 * Whether `directory` is the project's counterpart in another worktree of the project's repository,
 * inside the project directory (as Claude Code's `.claude/worktrees/<name>`). Claude Code moves a
 * session into a worktree it enters mid-turn, and its adapter then lists the session under that
 * worktree; the session still belongs to the project that delivered it.
 */
function isWorktreeCounterpart(directory: unknown, cwd: string) {
  if (typeof directory !== "string" || !isAbsolute(directory)) return false;
  try {
    const projectPath = realpathSync.native(cwd);
    const sessionPath = realpathSync.native(directory);
    if (!sessionPath.startsWith(projectPath + sep)) return false;
    const project = gitWorktree(projectPath);
    const session = gitWorktree(sessionPath);
    return !!project && !!session && project.root !== session.root &&
      project.commonDir === session.commonDir &&
      relative(project.root, projectPath) === relative(session.root, sessionPath);
  } catch {
    return false;
  }
}

/** The project's counterparts in the linked worktrees of its repository that `isWorktreeCounterpart` accepts. */
function worktreeCounterparts(cwd: string) {
  try {
    const projectPath = realpathSync.native(cwd);
    const project = gitWorktree(projectPath);
    if (!project) return [];
    const offset = relative(project.root, projectPath);
    const worktrees = join(project.commonDir, "worktrees");
    return readdirSync(worktrees).slice(0, 64).flatMap(name => {
      try {
        const gitFile = readFileSync(join(worktrees, name, "gitdir"), "utf8").trim();
        const directory = join(dirname(resolve(worktrees, name, gitFile)), offset);
        return isWorktreeCounterpart(directory, projectPath) ? [realpathSync.native(directory)] : [];
      } catch {
        return [];
      }
    }).slice(0, 8);
  } catch {
    return [];
  }
}

function scopedSessions(sessions: {
  sessionId: string; cwd: string; title?: string | null; updatedAt?: string | null;
}[], matchesDirectory: (directory: unknown, sessionId: string) => boolean) {
  return sessions.filter(session => sessionIdIsValid(session.sessionId) && matchesDirectory(session.cwd, session.sessionId))
    .map(({ sessionId, title, updatedAt }) => ({
      sessionId,
      title: typeof title === "string" ? title.slice(0, 512) : undefined,
      updatedAt: typeof updatedAt === "string" ? updatedAt.slice(0, 100) : undefined,
    }));
}

async function sessionPage(agent: Agent, execution: SessionQueryState, cwd: string, previousCwd: string | undefined, cursor?: string,
  mode: "all" | "native-cwd" | "aliases" = "all", previouslyDelivered = false,
  request?: { signal: AbortSignal; listCwd?: string; worktreeSessionId?: string }) {
  const { sessions, nextCursor } = await agent.request(methods.agent.session.list, {
    ...(cursor !== undefined ? { cursor } : {}), ...(mode === "native-cwd" ? { cwd: request?.listCwd ?? cwd } : {}),
  }, request ? { cancellationSignal: request.signal, stopWaitingOnCancel: true } : undefined);
  execution.workspace.check();
  const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd, previouslyDelivered);
  return {
    sessions: scopedSessions(sessions, (directory, sessionId) => (mode !== "aliases" || directory !== cwd) &&
      (matchesDirectory(directory) || (sessionId === request?.worktreeSessionId && isWorktreeCounterpart(directory, cwd)))),
    nextCursor: execution.protocolVersion === 2 ? (nextCursor ?? undefined) : nextCursor || undefined,
  };
}

const startAliasPages = encodeSessionCursor({ stage: "aliases" });

function validateNativeSessionCursor(nextCursor?: string) {
  if (nextCursor && nextCursor.length > nativeSessionCursorLimit) {
    throw new ToolFailure("工具返回的会话游标超出长度限制");
  }
  return nextCursor;
}

async function aliasSessionPage(agent: Agent, execution: SessionQueryState, cwd: string, cursor?: string) {
  const page = await sessionPage(agent, execution, cwd, undefined, cursor, "aliases");
  const token = validateNativeSessionCursor(page.nextCursor);
  if (token !== undefined && token === cursor) throw new ToolFailure("工具返回了重复的会话分页");
  return { ...page, nextCursor: token !== undefined ? encodeSessionCursor({ stage: "aliases", token }) : undefined };
}

export async function discoverSessionDirectories(agent: Agent, capabilities: AgentCapabilities,
  execution: SessionQueryState, pagingDeadline: number) {
  if (!capabilities.sessionCapabilities?.list) return { supported: false } as const;

  const directories = new Map<string, { cwd: string }>();
  const inspected = new Set<string>();
  const pageLimit = 4;
  const sessionLimit = 200;
  const directoryLimit = 100;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let remaining = sessionLimit;
  let truncated = false;
  function add(rows: { sessionId?: unknown; cwd?: unknown }[]) {
    for (const row of rows) {
      if (!sessionIdIsValid(row.sessionId) || typeof row.cwd !== "string" || inspected.has(row.cwd)) continue;
      inspected.add(row.cwd);
      const directory = identifyProjectDirectory(row.cwd);
      if (directory && !directories.has(directory.identity)) {
        directories.set(directory.identity, { cwd: directory.cwd });
      }
    }
  }

  for (let page = 0; page < pageLimit; page++) {
    const pagingBudget = Math.floor(pagingDeadline - performance.now());
    if (cursor !== undefined && pagingBudget <= 0) {
      truncated = true;
      break;
    }
    // Leave room before the total deadline so a slow later page cannot discard earlier results.
    const signal = cursor !== undefined ? AbortSignal.timeout(pagingBudget) : undefined;
    const result = await agent.request(methods.agent.session.list, cursor !== undefined ? { cursor } : {},
      signal ? { cancellationSignal: signal, stopWaitingOnCancel: true } : undefined).catch(error => {
      if (signal?.aborted) return null;
      throw error;
    });
    if (execution.finishing) throw new ToolFailure("工具发现项目目录超时");
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    if (!result) {
      truncated = true;
      break;
    }
    const { sessions, nextCursor } = result;
    add(sessions.slice(0, remaining));
    truncated ||= sessions.length > remaining;
    remaining -= Math.min(sessions.length, remaining);
    if (nextCursor == null || (execution.protocolVersion !== 2 && !nextCursor)) break;
    if (!remaining || page + 1 === pageLimit || cursors.has(nextCursor) || nextCursor.length > nativeSessionCursorLimit) {
      truncated = true;
      break;
    }
    cursors.add(nextCursor);
    cursor = nextCursor;
  }

  if (execution.hermesDatabase && performance.now() < pagingDeadline) {
    execution.workspace.check();
    const supplemental = readRecentHermesSessionDirectories(execution.hermesDatabase, sessionLimit + 1);
    truncated ||= supplemental.length > sessionLimit;
    add(supplemental.slice(0, sessionLimit));
  } else if (execution.hermesDatabase) {
    truncated = true;
  }
  return {
    supported: true as const,
    directories: [...directories.values()].slice(0, directoryLimit),
    truncated: truncated || directories.size > directoryLimit,
  };
}

function hermesSessionPage(workspace: ToolWorkspace, database: string, cwd: string, previousCwd: string | undefined, offset: number) {
  workspace.check();
  const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd);
  const rows = readHermesSessions(database, offset, matchesDirectory);
  return {
    sessions: scopedSessions(rows.slice(0, hermesPageSize), matchesDirectory),
    nextCursor: rows.length > hermesPageSize && Number.isSafeInteger(offset + hermesPageSize)
      ? encodeSessionCursor({ stage: "hermes", offset: offset + hermesPageSize }) : undefined,
  };
}

export async function readSessionListPage(agent: Agent, capabilities: AgentCapabilities, execution: SessionQueryState,
  options: { cwd: string; previousCwd?: string }, cursor?: SessionListCursor) {
  if (!capabilities.sessionCapabilities?.resume && !capabilities.loadSession) {
    throw new ToolFailure("工具不支持恢复会话");
  }
  if (!capabilities.sessionCapabilities?.list) throw new ToolFailure("工具不支持列出会话");
  const cwd = execution.cwd;
  const { previousCwd } = options;
  const searchAliases = cwd === options.cwd && !activePreviousCwd(cwd, previousCwd);
  if (cursor?.stage === "aliases") {
    if (!searchAliases) throw new ToolFailure("当前项目目录配置已变更，请重新打开会话列表");
    const page = await aliasSessionPage(agent, execution, cwd, cursor.token);
    if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
    return page;
  }
  if (cursor?.stage === "hermes") {
    if (!execution.hermesDatabase) throw new ToolFailure("当前 Hermes 档案不可用，请重新打开会话列表");
    const page = hermesSessionPage(execution.workspace, execution.hermesDatabase, cwd, previousCwd, cursor.offset);
    return { ...page, nextCursor: page.nextCursor ?? (searchAliases ? startAliasPages : undefined) };
  }
  const mode = searchAliases ? "native-cwd" : "all";
  if (cursor && cursor.mode !== mode) throw new ToolFailure("当前项目目录配置已变更，请重新打开会话列表");
  const page = await sessionPage(agent, execution, cwd, previousCwd, cursor?.token, mode);
  if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
  const token = validateNativeSessionCursor(page.nextCursor);
  if (token !== undefined && token === cursor?.token) throw new ToolFailure("工具返回了重复的会话分页");
  if (token !== undefined) return { ...page, nextCursor: encodeSessionCursor({ stage: "native", mode, token }) };
  if (execution.hermesDatabase) {
    const supplemental = hermesSessionPage(execution.workspace, execution.hermesDatabase, cwd, previousCwd, 0);
    const listed = new Set(page.sessions.map(session => session.sessionId));
    page.sessions.push(...supplemental.sessions.filter(session => !listed.has(session.sessionId)));
    page.nextCursor = supplemental.nextCursor;
  }
  if (!searchAliases || page.nextCursor) return page;
  if (page.sessions.length || cursor) return { ...page, nextCursor: startAliasPages };
  const aliases = await aliasSessionPage(agent, execution, cwd);
  if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
  return aliases;
}

type SessionLookupOutcome = "found" | "exhausted" | "timed_out" | "page_limit";

export const directedColdStartLookupTimeoutMs = 10000;

export function directedLookupTimeoutMs(preparationDeadlineAt: number | undefined, now = performance.now()) {
  const lookupTimeoutMs = 1500;
  if (preparationDeadlineAt === undefined) return lookupTimeoutMs;
  // Adapters can bootstrap auth or backend services on the first list request (Antigravity takes 3-4s per process).
  // Leave time for the global lookup and resume within the preparation budget.
  const remainingMs = Math.floor(preparationDeadlineAt - now);
  const resumeReserveMs = 1500;
  return Math.max(lookupTimeoutMs, Math.min(directedColdStartLookupTimeoutMs, remainingMs - lookupTimeoutMs - resumeReserveMs));
}

export async function validateListedSession(agent: Agent, execution: SessionQueryState & {
  preparationDeadlineAt?: number; resumeProgress?: SessionLookupProgress;
},
  cwd: string, previousCwd: string | undefined, resume: { sessionId: string; previouslyDelivered?: boolean }) {
  const progress = execution.resumeProgress;
  execution.workspace.check();
  if (sessionIdIsValid(resume.sessionId) && hasCodexSession(execution.codexDatabase, resume.sessionId,
    sessionDirectoryMatcher(cwd, previousCwd, resume.previouslyDelivered))) return;
  // Some adapters accept or create missing IDs rather than rejecting the resume.
  async function findListedSession(signal: AbortSignal, pageLimit: number, listCwd?: string): Promise<SessionLookupOutcome> {
    const cursors = new Set<string>();
    let cursor: string | undefined;
    function observeLookupTimeout() {
      if (!progress || !signal.aborted) return;
      if (listCwd) progress.directedLookupTimedOut = true;
      else progress.globalLookupTimedOut = true;
    }
    for (let index = 0; index < pageLimit; index++) {
      if (signal.aborted) {
        observeLookupTimeout();
        return "timed_out";
      }
      if (progress) {
        progress.method = "session/list";
        progress.lookupScope = listCwd === cwd ? "project" : listCwd ? "previous_project" : "global";
        progress.methodStartedAt = performance.now();
      }
      let rejectedRemovedDir = false;
      const page = await sessionPage(agent, execution, cwd, previousCwd, cursor, listCwd ? "native-cwd" : "all",
        resume.previouslyDelivered,
        { signal, listCwd, worktreeSessionId: resume.previouslyDelivered ? resume.sessionId : undefined })
        .catch(error => {
          if (signal.aborted) {
            observeLookupTimeout();
            return;
          }
          // An adapter can reject a removed directory even if it still catalogs sessions from it.
          if (listCwd && listCwd !== cwd && error instanceof RequestError &&
              (error.code === -32002 || error.code === -32602)) {
            rejectedRemovedDir = true;
            return;
          }
          throw error;
        });
      if (execution.finishing) throw new ToolFailure("工具启动已结束");
      if (execution.needsInteraction) throw new ToolFailure("工具需要人工处理");
      if (!page) return rejectedRemovedDir ? "exhausted" : "timed_out";
      if (page.sessions.some(item => item.sessionId === resume.sessionId)) return "found";
      cursor = validateNativeSessionCursor(page.nextCursor);
      if (cursor === undefined) return "exhausted";
      if (cursors.has(cursor)) throw new ToolFailure("工具返回了重复的会话分页");
      cursors.add(cursor);
    }
    return "page_limit";
  }
  // Verification holds the dispatch slot. The directed probes share one limit and the global fallback has its own.
  const lookupTimeoutMs = 1500;
  const directed = AbortSignal.timeout(directedLookupTimeoutMs(execution.preparationDeadlineAt));
  let listed = await findListedSession(directed, 16, cwd);
  const prior = activePreviousCwd(cwd, previousCwd);
  if (listed !== "found" && prior) listed = await findListedSession(directed, 4, prior);
  // Adapters list a session moved into a worktree under that worktree only, so look there directly
  // rather than relying on the global fallback's short budget.
  if (listed !== "found" && resume.previouslyDelivered) {
    for (const worktree of worktreeCounterparts(cwd)) {
      // A worktree probe is best effort: a failing list falls through to the global lookup.
      listed = await findListedSession(directed, 4, worktree).catch(error => {
        if (error instanceof RequestError) return "exhausted" as const;
        throw error;
      });
      if (listed === "found") break;
    }
  }
  if (listed !== "found") {
    execution.workspace.check();
    const matchesDirectory = sessionDirectoryMatcher(cwd, previousCwd, resume.previouslyDelivered);
    const supplemental = readHermesSessions(execution.hermesDatabase, resume.sessionId, matchesDirectory);
    if (scopedSessions(supplemental, matchesDirectory).length > 0) listed = "found";
  }
  if (listed !== "found") {
    const found = await findListedSession(AbortSignal.timeout(lookupTimeoutMs), 8);
    if (found === "timed_out") throw new ToolFailure("会话验证超时");
    if (found === "page_limit") throw new ToolFailure("会话验证超出查找限制");
    if (found === "exhausted") throw new ToolFailure("会话不在当前项目的会话列表中");
  }
}
