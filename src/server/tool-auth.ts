import { randomUUID } from "node:crypto";
import { runToolTerminalAuth, type AcpAuthMethod } from "../tools/acp-auth.ts";
import type { AcpAccountSummary, AcpAuthStatus, AcpQuotaStatus } from "../tools/acp-status.ts";
import { readToolHandshake, runToolAgentAuth, ToolAbortError, type ToolHandshakeResult } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import type { ToolWorkspace } from "../tools/tool-workspace.ts";
import { RequestError } from "./request-error.ts";
import type { Tool } from "./service-config.ts";

export type ToolAuthOperationState = "running" | "succeeded" | "failed" | "cancelled";

export type ToolAuthOperationView = {
  operationId: string;
  toolId: string;
  action: "login" | "logout" | "switch";
  methodId?: string;
  methodName?: string;
  state: ToolAuthOperationState;
  startedAt: string;
  updatedAt: string;
  expiresAt?: string;
  loggedOutPrevious?: boolean;
  error?: string;
  authSummary?: AcpAccountSummary;
};

type ActiveOperation = {
  view: ToolAuthOperationView;
  controller: AbortController;
  done: Promise<void>;
  finishedAt?: number;
};

const defaultLoginTimeoutMs = 5 * 60_000;
const defaultLogoutTimeoutMs = 15_000;
const retainedTerminalMs = 60_000;

export type ToolAuthRuntimeOptions = {
  isClosing: () => boolean;
  hasBusyDispatch: (toolId: string) => boolean;
  resolveCapabilities: (tool: Tool, workspace: ToolWorkspace) => Promise<{
    methods: AcpAuthMethod[];
    canLogout: boolean;
    hasAuthStatus: boolean;
  }>;
  onAccountChanged: (toolId: string, update: {
    auth?: AcpAuthStatus;
    quota?: AcpQuotaStatus;
    loggedOut?: boolean;
    hasAuthStatus?: boolean;
  }) => void;
  onFinished: (toolId: string) => void;
  readHandshake?: typeof readToolHandshake;
  runAgentAuth?: typeof runToolAgentAuth;
  runTerminalAuth?: typeof runToolTerminalAuth;
  loginTimeoutMs?: number;
  logoutTimeoutMs?: number;
  now?: () => number;
};

export function createToolAuthRuntime(options: ToolAuthRuntimeOptions) {
  const now = options.now ?? Date.now;
  const loginTimeoutMs = options.loginTimeoutMs ?? defaultLoginTimeoutMs;
  const logoutTimeoutMs = options.logoutTimeoutMs ?? defaultLogoutTimeoutMs;
  const runAgent = options.runAgentAuth ?? runToolAgentAuth;
  const runTerminal = options.runTerminalAuth ?? runToolTerminalAuth;
  const probeHandshake = options.readHandshake ?? readToolHandshake;

  const operations = new Map<string, ActiveOperation>();
  const startingTools = new Set<string>();

  function pruneIfExpired(toolId: string) {
    const entry = operations.get(toolId);
    if (!entry || entry.view.state === "running") return entry;
    if (entry.finishedAt !== undefined && now() - entry.finishedAt >= retainedTerminalMs) {
      operations.delete(toolId);
      return undefined;
    }
    return entry;
  }

  function isActive(toolId: string) {
    if (startingTools.has(toolId)) return true;
    return operations.get(toolId)?.view.state === "running";
  }

  function activeToolIds(): string[] {
    const ids = new Set<string>(startingTools);
    for (const [toolId, entry] of operations) {
      if (entry.view.state === "running") ids.add(toolId);
    }
    return [...ids];
  }

  function get(toolId: string): ToolAuthOperationView | undefined {
    const entry = pruneIfExpired(toolId);
    return entry ? { ...entry.view } : undefined;
  }

  function assertStartable(toolId: string) {
    if (options.isClosing()) throw new RequestError(503, "工作机正在关闭");
    if (isActive(toolId)) throw new RequestError(409, "该工具正在进行认证操作，请等待完成或取消后再试", "TOOL_AUTH_BUSY");
    if (options.hasBusyDispatch(toolId)) {
      throw new RequestError(409, "该工具当前有排队、运行中或待核对的派发，请先完成或停止后再操作认证", "TOOL_AUTH_DISPATCH_ACTIVE");
    }
  }

  function settle(entry: ActiveOperation, next: Partial<ToolAuthOperationView> & { state: ToolAuthOperationState }) {
    entry.view = {
      ...entry.view,
      ...next,
      updatedAt: new Date(now()).toISOString(),
    };
    entry.finishedAt = now();
  }

  async function prepareCapabilities(tool: Tool, workspace: ToolWorkspace) {
    assertStartable(tool.id);
    startingTools.add(tool.id);
    try {
      const capabilities = await options.resolveCapabilities(tool, workspace);
      startingTools.delete(tool.id);
      assertStartable(tool.id);
      return capabilities;
    } catch (error) {
      startingTools.delete(tool.id);
      options.onFinished(tool.id);
      throw error;
    }
  }

  async function startLogin(tool: Tool, params: {
    workspace: ToolWorkspace;
    methodId: string;
    switchAccount?: boolean;
  }): Promise<ToolAuthOperationView> {
    const capabilities = await prepareCapabilities(tool, params.workspace);
    let started = false;
    try {
      const method = capabilities.methods.find(item => item.id === params.methodId);
      if (!method || (method.executionMode !== "local_agent" && method.executionMode !== "local_terminal_browser")) {
        throw new RequestError(400, "所选认证方式不支持在页面一键触发", "TOOL_AUTH_METHOD_UNSUPPORTED");
      }
      if (method.envConfigured === false) {
        throw new RequestError(409, "工作机未配置该认证方式所需的环境变量，未执行认证操作", "TOOL_AUTH_ENV_MISSING");
      }
      if (params.switchAccount && !capabilities.canLogout) {
        throw new RequestError(409, "当前工具不支持退出登录，无法切换账号", "TOOL_AUTH_LOGOUT_UNSUPPORTED");
      }
      if (method.executionMode === "local_terminal_browser" && (!method.args || !method.args.length)) {
        throw new RequestError(400, "所选终端认证方式缺少有效参数", "TOOL_AUTH_METHOD_UNSUPPORTED");
      }

      const startedMs = now();
      const controller = new AbortController();
      const view: ToolAuthOperationView = {
        operationId: randomUUID(),
        toolId: tool.id,
        action: params.switchAccount ? "switch" : "login",
        methodId: method.id,
        methodName: method.name,
        state: "running",
        startedAt: new Date(startedMs).toISOString(),
        updatedAt: new Date(startedMs).toISOString(),
        expiresAt: new Date(startedMs + loginTimeoutMs).toISOString(),
      };

      const entry: ActiveOperation = {
        view,
        controller,
        done: Promise.resolve(),
      };

      const markLoggedOutPrevious = () => {
        entry.view = {
          ...entry.view,
          loggedOutPrevious: true,
          updatedAt: new Date(now()).toISOString(),
        };
        options.onAccountChanged(tool.id, { loggedOut: true, hasAuthStatus: capabilities.hasAuthStatus });
      };

      entry.done = (async () => {
        try {
          if (method.executionMode === "local_agent") {
            const result = await runAgent(tool, {
              toolId: tool.id,
              cwd: params.workspace.path, workspace: params.workspace,
              timeoutMs: loginTimeoutMs,
              signal: controller.signal,
              action: "login",
              methodId: method.id,
              switchAccount: params.switchAccount,
              logoutTimeoutMs,
              onLoggedOutPrevious: markLoggedOutPrevious,
            });
            options.onAccountChanged(tool.id, {
              auth: result.auth,
              quota: result.quota,
              loggedOut: false,
              hasAuthStatus: capabilities.hasAuthStatus,
            });
            settle(entry, {
              state: "succeeded",
              ...(result.accountSummary ? { authSummary: result.accountSummary } : {}),
              ...(result.loggedOutPrevious ? { loggedOutPrevious: true } : {}),
            });
            return;
          }

          // local_terminal_browser (e.g., Claude CLI OAuth)
          if (params.switchAccount) {
            await runAgent(tool, {
              toolId: tool.id,
              cwd: params.workspace.path, workspace: params.workspace,
              timeoutMs: logoutTimeoutMs,
              signal: controller.signal,
              action: "logout",
            });
            markLoggedOutPrevious();
          }
          await runTerminal(tool, method.args!, {
            workspace: params.workspace,
            timeoutMs: loginTimeoutMs,
            signal: controller.signal,
          });
          let refreshed: ToolHandshakeResult | undefined;
          if (!controller.signal.aborted && !options.isClosing()) {
            refreshed = await probeHandshake(tool, {
              toolId: tool.id,
              cwd: params.workspace.path, workspace: params.workspace,
              timeoutMs: 8000,
              signal: controller.signal,
              includeAccountStatus: true,
            }).catch(() => undefined);
          }
          options.onAccountChanged(tool.id, {
            auth: refreshed?.auth,
            quota: refreshed?.quota,
            loggedOut: false,
            hasAuthStatus: capabilities.hasAuthStatus,
          });
          settle(entry, {
            state: "succeeded",
            ...(refreshed?.accountSummary ? { authSummary: refreshed.accountSummary } : {}),
          });
        } catch (error) {
          const cancelled = controller.signal.aborted || error instanceof ToolAbortError;
          const baseError = error instanceof ToolFailure || error instanceof Error ? error.message : "工具认证失败";
          const detail = entry.view.loggedOutPrevious
            ? `原账号已退出，新登录未完成，当前处于未登录状态${!cancelled && baseError ? `（${baseError}）` : ""}`
            : cancelled ? "认证已取消" : baseError;
          settle(entry, {
            state: cancelled ? "cancelled" : "failed",
            error: detail,
          });
        } finally {
          options.onFinished(tool.id);
        }
      })();

      operations.set(tool.id, entry);
      started = true;
      return { ...entry.view };
    } finally {
      if (!started) options.onFinished(tool.id);
    }
  }

  async function startLogout(tool: Tool, params: {
    workspace: ToolWorkspace;
  }): Promise<ToolAuthOperationView> {
    const capabilities = await prepareCapabilities(tool, params.workspace);
    let started = false;
    try {
      if (!capabilities.canLogout) {
        throw new RequestError(409, "当前工具不支持退出登录", "TOOL_AUTH_LOGOUT_UNSUPPORTED");
      }

      const startedMs = now();
      const controller = new AbortController();
      const view: ToolAuthOperationView = {
        operationId: randomUUID(),
        toolId: tool.id,
        action: "logout",
        state: "running",
        startedAt: new Date(startedMs).toISOString(),
        updatedAt: new Date(startedMs).toISOString(),
        expiresAt: new Date(startedMs + logoutTimeoutMs).toISOString(),
      };

      const entry: ActiveOperation = {
        view,
        controller,
        done: Promise.resolve(),
      };

      entry.done = (async () => {
        try {
          const result = await runAgent(tool, {
            toolId: tool.id,
            cwd: params.workspace.path, workspace: params.workspace,
            timeoutMs: logoutTimeoutMs,
            signal: controller.signal,
            action: "logout",
          });
          options.onAccountChanged(tool.id, {
            auth: result.auth,
            loggedOut: true,
            hasAuthStatus: capabilities.hasAuthStatus,
          });
          settle(entry, {
            state: "succeeded",
            ...(result.accountSummary ? { authSummary: result.accountSummary } : {}),
          });
        } catch (error) {
          const cancelled = controller.signal.aborted || error instanceof ToolAbortError;
          const message = cancelled ? "退出登录已取消"
            : error instanceof Error ? error.message : "退出登录失败";
          settle(entry, {
            state: cancelled ? "cancelled" : "failed",
            error: message,
          });
        } finally {
          options.onFinished(tool.id);
        }
      })();

      operations.set(tool.id, entry);
      started = true;
      return { ...entry.view };
    } finally {
      if (!started) options.onFinished(tool.id);
    }
  }

  async function cancel(toolId: string, operationId: string): Promise<ToolAuthOperationView> {
    const entry = pruneIfExpired(toolId);
    if (!entry || entry.view.operationId !== operationId || entry.view.state !== "running") {
      throw new RequestError(409, "该认证操作已结束或不存在", "TOOL_AUTH_INACTIVE");
    }
    entry.controller.abort();
    await entry.done;
    return { ...entry.view };
  }

  function abortAll() {
    for (const entry of operations.values()) {
      if (entry.view.state === "running") entry.controller.abort();
    }
  }

  async function close() {
    abortAll();
    await Promise.allSettled([...operations.values()].map(entry => entry.done));
  }

  return {
    isActive,
    activeToolIds,
    get,
    startLogin,
    startLogout,
    cancel,
    abortAll,
    close,
  };
}
