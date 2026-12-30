import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type { AgentCapabilities, ContentBlock as LegacyContentBlock } from "@agentclientprotocol/sdk";
import { normalizeAuthStatus, normalizeQuotaStatus, type AcpAuthStatus, type AcpQuotaStatus } from "./acp-status.ts";
import { isMemoryMcpCall } from "../memory/mcp-mount.ts";
import { ToolFailure } from "./tool-failure.ts";
import { isCodexCommandInput, isSupportedCodex } from "./approval.ts";

import type { Agent } from "./acp-protocol.ts";
type RecordValue = Record<string, unknown>;
type V2State = "idle" | "running" | "requires_action" | "unknown";

/** The only Claude adapter version verified for native append and protocol cancellation. */
export const isSupportedClaude = (name: unknown, version: unknown) =>
  name === "@agentclientprotocol/claude-agent-acp" && version === "0.119.2";

export const supportsNativeAppend = (name: unknown, version: unknown) =>
  isSupportedCodex(name, version) || isSupportedClaude(name, version);

export type NativeAppendResult = { outcome: "accepted" | "rejected" | "unknown" };

export type V2Hooks = {
  timeoutMs: number;
  assignmentId?: string;
  /** This session was given the read-only memory server. */
  memoryMcp?: boolean;
  onPromptAccepted?(messageId: string): void | Promise<void>;
  onPromptRejected?(code: number, message: string): void | Promise<void>;
  onPromptState?(state: string): void;
  onTimeout?(): void;
  onCanSteer?(enabled: boolean): void;
  beforeAppendWrite?(): void;
  onAppendPending?(pending: boolean): void;
  onAppendResolved?(key: string, attributed: boolean): void;
  onSessionUpdate?(id: string, update: RecordValue): void;
  onPermission(params: unknown, signal: AbortSignal): Promise<unknown>;
  onForm(params: unknown, signal: AbortSignal): Promise<unknown>;
  onAuthStatusUpdate?(status: AcpAuthStatus): void;
  onQuotaStatusUpdate?(status: AcpQuotaStatus): void;
  onSessionMetadataUpdate?(sessionId: string, update: RecordValue): void;
  isChildInteraction?(sessionId: unknown): boolean;
  onParentTerminalObserved?(): void;
};

const cancelled = { outcome: { outcome: "cancelled" } } as const;
const record = (value: unknown): value is RecordValue => Boolean(value && typeof value === "object" && !Array.isArray(value));
const allowed = (value: RecordValue, keys: string[]) => Object.keys(value).every(key => keys.includes(key));
const stringId = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const noMeta = (value: unknown) => value === undefined || value === null || record(value) && Object.keys(value).length === 0;
const running = (state: V2State) => state === "running" || state === "requires_action";

export function v2ConfigOptions(options: unknown) {
  if (!Array.isArray(options)) return [];
  return options.filter(option => record(option) && option.type === "select" && Array.isArray(option.options))
    .map(({ configId, options, ...option }) => ({
      ...option, id: configId, options: options.map((item: RecordValue) => {
        if ("groupId" in item) {
          const { groupId, ...rest } = item;
          return { ...rest, group: groupId };
        }
        return item;
      }),
    }));
}

function v2Commands(commands: unknown) {
  if (!Array.isArray(commands)) return [];
  return commands.filter(command => record(command) && command.type === "command").map(({ type: _, input, ...command }) =>
    ({ ...command, ...(record(input) && input.type === "text" ? { input } : {}) }));
}

function setupView(response: RecordValue) {
  return {
    ...response,
    configOptions: v2ConfigOptions(response.configOptions),
    availableCommands: v2Commands(response.availableCommands),
  };
}

export function v2Capabilities(caps: acp.AgentCapabilities | undefined): AgentCapabilities {
  const session = caps?.session;
  return {
    ...(session != null ? {
      sessionCapabilities: {
        list: {}, resume: {}, close: {},
        ...(session.fork != null ? { fork: {} } : {}),
        ...(session.options != null ? { options: {} } : {}),
        ...(session.additionalDirectories != null ? { additionalDirectories: {} } : {}),
      },
      promptCapabilities: { image: session.prompt?.image != null },
    } : {}),
    ...(session?.mcp?.stdio != null ? { mcpCapabilities: { stdio: true } } : {}),
    ...(caps?.auth?.status != null ? { auth: { status: {} } } : {}),
    ...(caps?.quota != null ? { quota: {} } : {}),
  } as AgentCapabilities;
}

type SessionObservation = {
  state: V2State;
  activity: number;
  observed: boolean;
  calls: Set<string>;
  terminals: Set<string>;
  toolCalls: Map<string, RecordValue>;
  terminalReferences: Map<string, Set<string>>;
  oldCalls: Set<string>;
  oldTerminals: Set<string>;
  commandCalls: Set<string>;
  userMessages: Set<string>;
  usage: RecordValue;
  model?: { id: string; value: string };
};

function makeSession(): SessionObservation {
  return {
    state: "idle", activity: 0, observed: false, calls: new Set(), terminals: new Set(),
    toolCalls: new Map(), terminalReferences: new Map(), oldCalls: new Set(), oldTerminals: new Set(),
    commandCalls: new Set(), userMessages: new Set(), usage: {},
  };
}

function updateToolCall(observation: SessionObservation, patch: RecordValue) {
  if (!stringId(patch.toolCallId)) return;
  const id = patch.toolCallId;
  observation.calls.add(id);
  if (patch.kind === "execute" || isCodexCommandInput(patch.rawInput)) observation.commandCalls.add(id);
  const merged = { ...(observation.toolCalls.get(id) ?? { toolCallId: id, status: "pending", kind: "other" }) };
  for (const [key, value] of Object.entries(patch)) {
    if (key === "sessionUpdate" || key === "toolCallId") continue;
    // Permission checks only need the presence of output, never its full contents.
    if (key === "rawOutput" && value != null) {
      merged.rawOutput = true;
      continue;
    }
    if (key === "content") {
      if (patch.sessionUpdate === "tool_call_content_chunk") {
        // Retain bounded approval content separately from delivery evidence. An
        // incomplete list cannot be safely used as the basis for an approval.
        const previous = merged.content ?? [];
        if (!Array.isArray(previous) || previous.length >= 128) merged.content = false;
        else {
          previous.push(value);
          merged.content = previous;
        }
      } else if (Array.isArray(value)) {
        merged.content = value.length > 128 ? false : [...value];
      } else if (value === null) delete merged.content;
      else if (value !== undefined) merged.content = false;
      continue;
    }
    if (value === null) {
      if (key === "kind") merged.kind = "other";
      else if (key === "status") merged.status = "pending";
      else delete merged[key];
    } else if (value !== undefined) merged[key] = value;
  }
  observation.toolCalls.set(id, merged);
  const content = patch.sessionUpdate === "tool_call_content_chunk" ? [patch.content] : patch.content;
  if (Array.isArray(content)) {
    const terminals = observation.terminalReferences.get(id) ?? new Set<string>();
    for (const item of content) if (record(item) && item.type === "terminal" && stringId(item.terminalId)) {
      terminals.add(item.terminalId);
      if (observation.oldCalls.has(id)) observation.oldTerminals.add(item.terminalId);
      if (observation.oldTerminals.has(item.terminalId)) observation.oldCalls.add(id);
    }
    observation.terminalReferences.set(id, terminals);
  }
  return merged;
}

function observeModel(observation: SessionObservation, options: ReturnType<typeof v2ConfigOptions>) {
  const model = options.find(option => option.category === "model" || option.id === "model");
  const next = model && stringId(model.id) && stringId(model.currentValue)
    ? { id: model.id, value: model.currentValue } : undefined;
  if (observation.model && observation.model.value !== next?.value) {
    Object.assign(observation.usage, { used: null, size: null });
  }
  observation.model = next;
}

function oldUpdate(observation: SessionObservation, update: RecordValue) {
  if (stringId(update.toolCallId) && observation.oldCalls.has(update.toolCallId)) return true;
  if (stringId(update.terminalId) && observation.oldTerminals.has(update.terminalId)) return true;
  return false;
}

function finishedToolCall(observation: SessionObservation, toolCallId: string) {
  const status = observation.toolCalls.get(toolCallId)?.status;
  return status === "completed" || status === "failed" || status === "cancelled";
}

type TurnResponse = { stopReason: string; usage?: unknown; error?: unknown };
type TurnMessage = { kind: "session_update"; update: RecordValue } | { kind: "stop"; response: TurnResponse; stopReason: string };

type Turn = {
  id: string;
  result: PromiseWithResolvers<TurnResponse>;
  queue: TurnMessage[];
  wake: PromiseWithResolvers<void>;
  submitted: boolean;
  accepted: boolean;
  messageId?: string;
  earlyEchoes: Set<string>;
  rejected?: Error;
  activitySeen: boolean;
  terminal?: TurnResponse;
  ambiguous: boolean;
  interruptedState: boolean;
  done: boolean;
  pendingInteractions: number;
  appendUnknown?: true;
  deadline?: NodeJS.Timeout;
  waitKind?: string;
};

type PendingAppend = {
  key: string;
  echoes: Map<string, number>;
  result: PromiseWithResolvers<NativeAppendResult>;
  requestId?: acp.JsonRpcId;
  wireResponse?: "error" | "other";
  messageId?: string;
};

function validErrorResponse(message: RecordValue) {
  return message.jsonrpc === "2.0" && !("method" in message) && !("result" in message) &&
    record(message.error) && Number.isInteger(message.error.code) && typeof message.error.message === "string";
}

export function connectV2(stream: acp.Stream, hooks: V2Hooks) {
  let active: Turn | undefined;
  let caps: acp.AgentCapabilities | undefined;
  let codex = false;
  let claude = false;
  let pendingAppend: PendingAppend | undefined;
  let connectionClosed = false;
  let promptRequestId: unknown;
  let promptWireError: boolean | undefined;
  const sessions = new Map<string, SessionObservation>();
  const getSession = (id: string) => {
    const existing = sessions.get(id);
    if (existing) return existing;
    const value = makeSession();
    sessions.set(id, value);
    return value;
  };

  const associated = (turn: Turn) => turn.messageId !== undefined && turn.earlyEchoes.has(turn.messageId);

  function acceptsInteraction(turn: Turn | undefined): turn is Turn {
    return Boolean(turn && turn === active && turn.submitted && !turn.done && !turn.terminal &&
      !turn.rejected && promptWireError !== true && !turn.interruptedState);
  }

  function acceptsSteering(turn: Turn | undefined): turn is Turn {
    return acceptsInteraction(turn) && turn.accepted && associated(turn) && !turn.pendingInteractions &&
      getSession(turn.id).state === "running";
  }

  const canSteer = () => hooks.onCanSteer?.(!connectionClosed && acceptsSteering(active) && !pendingAppend && !active.appendUnknown);

  function finishAppend(append: PendingAppend, outcome: NativeAppendResult["outcome"], attributed = false) {
    if (pendingAppend !== append) return;
    if (outcome === "unknown" && active) active.appendUnknown = true;
    pendingAppend = undefined;
    append.result.resolve({ outcome });
    hooks.onAppendResolved?.(append.key, attributed);
    hooks.onAppendPending?.(false);
    canSteer();
  }

  function checkAppend(observation: SessionObservation) {
    const append = pendingAppend;
    if (!append?.messageId) return;
    const activity = append.echoes.get(append.messageId);
    if (activity !== undefined && observation.activity >= activity) finishAppend(append, "accepted", true);
  }

  function abandonAppend() {
    if (pendingAppend) finishAppend(pendingAppend, pendingAppend.messageId ? "accepted" : "unknown");
  }

  function enqueue(turn: Turn, message: TurnMessage) {
    turn.queue.push(message);
    turn.wake.resolve();
  }
  function settle(turn: Turn, error?: unknown) {
    if (turn.done) return;
    turn.done = true;
    clearTimeout(turn.deadline);
    canSteer();
    if (error !== undefined) turn.result.reject(error);
    else if (turn.terminal) {
      enqueue(turn, { kind: "stop", response: turn.terminal, stopReason: turn.terminal.stopReason });
      turn.result.resolve(turn.terminal);
    }
    turn.wake.resolve();
  }
  function checkTurn(turn: Turn) {
    if (turn.done) return;
    if (turn.rejected && (!turn.activitySeen || turn.terminal)) {
      settle(turn, turn.rejected);
      return;
    }
    if (turn.terminal && turn.accepted) {
      if (turn.ambiguous || turn.interruptedState || !["end_turn", "cancelled", "max_tokens", "max_turn_requests", "refusal", "error"].includes(turn.terminal.stopReason)) {
        settle(turn, new ToolFailure("无法确认本轮前台活动的终态", true));
      } else if (associated(turn)) {
        settle(turn);
      } else {
        settle(turn, new ToolFailure("无法确认本轮前台活动的归属", true));
      }
      return;
    }
    // Wait is bounded whenever no foreground activity can make progress.
    const waitKind = turn.rejected ? "rejected" : turn.terminal ? "terminal" : turn.interruptedState ? "unknown" : !turn.activitySeen ? "initial" : undefined;
    if (turn.waitKind !== waitKind) {
      turn.waitKind = waitKind;
      clearTimeout(turn.deadline);
      if (waitKind) turn.deadline = setTimeout(() => {
        hooks.onTimeout?.();
        settle(turn, new ToolFailure("工具未确认指令或执行终态", true));
      }, hooks.timeoutMs);
    }
  }

  const app = acp.client({ name: "windrose" })
    .onRequest("*", async ctx => {
      if (ctx.method !== acp.methods.client.session.requestPermission) throw acp.RequestError.methodNotFound(ctx.method);
      const params = ctx.params;
      const turn = active;
      const child = record(params) && hooks.isChildInteraction?.(params.sessionId);
      const root = acceptsInteraction(turn) && record(params) && params.sessionId === turn.id;
      if (!record(params) || !allowed(params, ["sessionId", "title", "description", "subject", "options", "_meta"]) ||
          (!child && !root) || !stringId(params.sessionId) ||
          ctx.signal.aborted || !record(params.subject) || params.subject.type !== "tool_call" ||
          !allowed(params.subject, ["type", "toolCall", "_meta"]) ||
          !record(params.subject.toolCall) || !Array.isArray(params.options) || params.options.length === 0 ||
          !params.options.every(option => record(option) && allowed(option, ["name", "kind", "optionId", "_meta"])) ||
          !stringId(params.title) || (params.description != null && typeof params.description !== "string")) return cancelled;
      const patch = params.subject.toolCall;
      if (!allowed(patch, ["toolCallId", "title", "name", "kind", "status", "rawInput", "rawOutput", "content", "locations", "capabilities", "_meta"]) ||
          !stringId(patch.toolCallId)) return cancelled;
      const observation = getSession(params.sessionId);
      const toolCallId = patch.toolCallId;
      // Unknown metadata may change what an approval means. Tools always attach some to MCP calls, so the mounted
      // read-only memory server is recognized by name instead.
      const memoryRead = hooks.memoryMcp === true && isMemoryMcpCall({ ...observation.toolCalls.get(toolCallId), ...patch });
      if (!memoryRead && ![params, params.subject, patch, ...params.options].every(item => noMeta(item._meta))) return cancelled;
      if (oldUpdate(observation, patch) || finishedToolCall(observation, toolCallId)) return cancelled;
      const previousStatus = observation.toolCalls.get(toolCallId)?.status;
      const call = updateToolCall(observation, patch);
      if (!call || oldUpdate(observation, patch) || finishedToolCall(observation, toolCallId) ||
          (!memoryRead && !noMeta(call._meta)) || !noMeta(call.capabilities)) return cancelled;
      const { capabilities: _, _meta: __, rawOutput: ___, ...view } = call;
      if (call.content === false) return cancelled;
      // Once seen as a command, a tool call must continue to satisfy command
      // authorization checks regardless of later kind patches.
      if (codex && observation.commandCalls.has(patch.toolCallId)) view.kind = "execute";
      if (call.rawOutput != null) view.rawOutput = true;
      // Codex 2.16.1 requests approval for an already-started command without
      // repeating its status or terminal display reference. Adapt only the
      // permission view; the observed activity stays in_progress.
      if (codex && view.kind === "execute" && previousStatus === "in_progress" &&
          patch.status === undefined && patch.content === undefined && isCodexCommandInput(patch.rawInput)) {
        view.status = "pending";
        if (Array.isArray(view.content) && view.content.length === 1) {
          const item = view.content[0];
          if (record(item) && item.type === "terminal" && stringId(item.terminalId) &&
              allowed(item, ["type", "terminalId"])) delete view.content;
        }
      }
      if (Array.isArray(view.content)) {
        view.content = view.content.flatMap(item => {
          if (!record(item) || item.type !== "diff" || !Array.isArray(item.changes)) return [item];
          if (!item.changes.length || !item.changes.every(change => record(change) && stringId(change.path))) {
            return [{ type: "diff", path: null }];
          }
          return item.changes.map(change => ({ type: "diff", path: change.path }));
        });
      }
      if (root && turn) enqueue(turn, { kind: "session_update", update: { ...patch, sessionUpdate: "tool_call_update" } });
      if (turn) turn.pendingInteractions++;
      canSteer();
      try {
        const response = await hooks.onPermission({
          sessionId: params.sessionId, toolCall: { ...view, title: params.title }, options: params.options,
          ...(params.description != null ? { description: params.description } : {}),
        }, ctx.signal);
        if (!(child ? hooks.isChildInteraction?.(params.sessionId) : acceptsInteraction(turn)) || finishedToolCall(observation, toolCallId) ||
            ctx.signal.aborted || !record(response) || !record(response.outcome)) return cancelled;
        const outcome = response.outcome;
        if (outcome.outcome === "selected" && params.options.some(option => option.optionId === outcome.optionId)) {
          return { outcome: { outcome: "selected", optionId: outcome.optionId } };
        }
        return cancelled;
      } finally {
        if (turn) turn.pendingInteractions--;
        canSteer();
      }
    })
    .onRequest(acp.methods.client.elicitation.create, async ctx => {
      const turn = active;
      const fields = ctx.params;
      if (!("sessionId" in fields) || !stringId(fields.sessionId) || ctx.signal.aborted || fields.mode !== "form") return { action: "cancel" };
      const child = hooks.isChildInteraction?.(fields.sessionId);
      if ((!child && (!acceptsInteraction(turn) || fields.sessionId !== turn.id)) ||
          ("toolCallId" in fields && getSession(fields.sessionId).oldCalls.has((fields.toolCallId as string | null | undefined) ?? ""))) return { action: "cancel" };
      if (turn) turn.pendingInteractions++;
      canSteer();
      try {
        const response = await hooks.onForm(fields, ctx.signal) as acp.CreateElicitationResponse;
        return (child ? hooks.isChildInteraction?.(fields.sessionId) : acceptsInteraction(turn)) && !ctx.signal.aborted ? response : { action: "cancel" };
      } finally {
        if (turn) turn.pendingInteractions--;
        canSteer();
      }
    })
    .onNotification(acp.methods.client.auth.statusUpdate, ctx => {
      const status = normalizeAuthStatus(ctx.params);
      if (status) hooks.onAuthStatusUpdate?.(status);
    })
    .onNotification(acp.methods.client.quota.statusUpdate, ctx => {
      const status = normalizeQuotaStatus(ctx.params);
      if (status) hooks.onQuotaStatusUpdate?.(status);
    })
    .onNotification(acp.methods.client.session.update, ctx => {
      const { sessionId, update } = ctx.params;
      const raw = update as RecordValue;
      const observation = getSession(sessionId);
      const root = active?.id === sessionId && active.submitted ? active : undefined;
      const turn = root && !root.done ? root : undefined;
      if (raw.sessionUpdate === "state_update") {
        const previous = observation.state;
        observation.observed = true;
        observation.state = raw.state === "idle" || raw.state === "running" || raw.state === "requires_action" ? raw.state : "unknown";
        if (running(observation.state) && !running(previous)) observation.activity++;
        if (!turn && Array.isArray(raw.background)) for (const item of raw.background) {
          if (!record(item)) continue;
          if (item.type === "tool_call" && stringId(item.toolCallId)) observation.calls.add(item.toolCallId);
          if (item.type === "terminal" && stringId(item.terminalId)) observation.terminals.add(item.terminalId);
        }
        if (turn) {
          if (observation.state === "unknown" && !turn.terminal) turn.interruptedState = true;
          if (running(observation.state)) {
            if (turn.terminal && (!hooks.onParentTerminalObserved || !turn.earlyEchoes.size)) turn.ambiguous = true;
            turn.activitySeen = true;
          }
          if (observation.state === "idle" && running(previous) && !turn.terminal) {
            turn.terminal = { stopReason: typeof raw.stopReason === "string" ? raw.stopReason : "", usage: raw.usage, error: raw.error };
            if (hooks.onParentTerminalObserved && turn.earlyEchoes.size && turn.terminal.stopReason === "end_turn") {
              // The next foreground cycle can arrive before the insertion response.
              // Keep root work after this boundary out of the initial result.
              for (const id of observation.calls) observation.oldCalls.add(id);
              hooks.onParentTerminalObserved();
            }
          }
        }
        hooks.onSessionUpdate?.(sessionId, raw);
        if (root) checkAppend(observation);
        if (turn) {
          hooks.onPromptState?.(observation.state);
          canSteer();
          checkTurn(turn);
        }
        return;
      }
      hooks.onSessionUpdate?.(sessionId, raw);
      if (raw.sessionUpdate === "user_message" || raw.sessionUpdate === "user_message_chunk") {
        if (stringId(raw.messageId)) {
          if (!observation.userMessages.has(raw.messageId)) {
            if (turn && !turn.terminal) turn.earlyEchoes.add(raw.messageId);
            // An echo observed while idle belongs to the following activity, if it starts.
            if (root && pendingAppend?.requestId !== undefined) {
              pendingAppend.echoes.set(raw.messageId, observation.activity + Number(!running(observation.state)));
            }
          }
          observation.userMessages.add(raw.messageId);
        }
        if (root) checkAppend(observation);
        if (turn) {
          checkTurn(turn);
          canSteer();
        }
        return;
      }
      if (raw.sessionUpdate === "config_option_update" && !turn) {
        observeModel(observation, v2ConfigOptions(raw.configOptions));
      }
      if (raw.sessionUpdate === "usage_update" && !turn) {
        for (const field of ["used", "size", "cost"]) {
          if (raw[field] !== undefined) observation.usage[field] = raw[field];
        }
        return;
      }
      if (raw.sessionUpdate === "cursor_update") {
        return;
      }
      if (raw.sessionUpdate === "available_commands_update") {
        hooks.onSessionMetadataUpdate?.(sessionId, { ...raw, availableCommands: v2Commands(raw.availableCommands) });
        return;
      }
      if (raw.sessionUpdate === "session_info_update") {
        hooks.onSessionMetadataUpdate?.(sessionId, raw);
        return;
      }
      if (raw.sessionUpdate === "tool_call_update" || raw.sessionUpdate === "tool_call_content_chunk") updateToolCall(observation, raw);
      if (stringId(raw.terminalId)) observation.terminals.add(raw.terminalId);
      if (!turn || oldUpdate(observation, raw) || turn.terminal) return;
      const mapped = raw.sessionUpdate === "config_option_update"
        ? { ...raw, configOptions: v2ConfigOptions(raw.configOptions) } : raw;
      enqueue(turn, { kind: "session_update", update: mapped });
    });

  let readerController: TransformStreamDefaultController<acp.AnyMessage>;
  const readable = stream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>({
    start(controller) { readerController = controller; },
    transform(message, controller) {
      const append = pendingAppend;
      if (append?.requestId !== undefined && append.wireResponse === undefined && record(message) &&
          !("method" in message) && message.id === append.requestId) {
        append.wireResponse = validErrorResponse(message) ? "error" : "other";
      }
      if (promptRequestId !== undefined && record(message) && !("method" in message) && message.id === promptRequestId &&
          promptWireError === undefined) promptWireError = validErrorResponse(message);
      controller.enqueue(message);
    },
  }));
  const writable = new WritableStream<acp.AnyMessage>({
    async write(message) {
      if ("method" in message && "id" in message && message.method === acp.methods.agent.session.prompt) {
        const append = pendingAppend;
        const params = message.params as RecordValue | undefined;
        if (append && params?.idempotencyKey === append.key) {
          try {
            if (!acceptsSteering(active) || connectionClosed) throw new ToolFailure("当前轮次不接受补充指令");
            hooks.beforeAppendWrite?.();
            append.requestId = message.id;
          } catch {
            // Resolve the SDK's matching request locally without closing the transport.
            readerController.enqueue({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "指令未发送" } });
            return;
          }
        } else {
          promptRequestId = message.id;
          promptWireError = undefined;
        }
      }
      const writer = stream.writable.getWriter();
      try { await writer.write(message); }
      finally { writer.releaseLock(); }
    },
    close: () => stream.writable.close(),
    abort: reason => stream.writable.abort(reason),
  });
  const connection = app.connect({ readable, writable });
  void connection.closed.then(() => {
    connectionClosed = true;
    abandonAppend();
    if (active) settle(active, new ToolFailure("ACP 连接已关闭，执行结果未知", true));
  });

  function assertIdle(id: string) {
    if (getSession(id).state !== "idle") throw new ToolFailure("会话前台状态未确认空闲，无法发送任务");
  }

  async function request(method: string, params: RecordValue = {}, opts?: acp.SendRequestOptions): Promise<unknown> {
    const { agent } = connection;
    switch (method) {
      case "initialize": {
        const v1 = record(params.clientCapabilities) ? params.clientCapabilities : {};
        const capabilities: acp.ClientCapabilities = {
          ...(record(v1.elicitation) && v1.elicitation.form != null ? { elicitation: { form: {} } } : {}),
          ...(record(v1.auth) && v1.auth.terminal ? { auth: { terminal: {} } } : {}),
        };
        const initialized = await agent.request(acp.methods.agent.initialize, {
          protocolVersion: 2, info: { name: "windrose", version: "0.1.0" },
          capabilities,
        });
        caps = initialized.capabilities;
        codex = isSupportedCodex(initialized.info.name, initialized.info.version);
        claude = isSupportedClaude(initialized.info.name, initialized.info.version);
        return { protocolVersion: 2, agentInfo: initialized.info,
          agentCapabilities: v2Capabilities(caps), authMethods: initialized.authMethods ?? [], _meta: initialized._meta };
      }
      case "authenticate": return agent.request(acp.methods.agent.auth.login, { methodId: String(params.methodId ?? "") }, opts);
      case "logout": return agent.request(acp.methods.agent.auth.logout, {}, opts);
      case "auth/status": return agent.request(acp.methods.agent.auth.status, {}, opts);
      case "quota/status": return agent.request(acp.methods.agent.quota.status, {}, opts);
    }
    if ((method.startsWith("session/") || method === "_session/steering") && caps?.session == null) {
      throw new ToolFailure("工具未声明支持会话");
    }
    switch (method) {
      case "_session/read": return agent.request("_session/read", params, opts);
      case "session/list": return agent.request(acp.methods.agent.session.list, params, opts);
      case "session/options": return setupView(await agent.request(acp.methods.agent.session.options, params as acp.SessionOptionsRequest, opts));
      case "session/new":
      case "session/fork": {
        const input = { ...params };
        if (Array.isArray(input.configOptions)) input.configOptions = input.configOptions.map(option => ({ ...option, type: "id" }));
        const response = method === "session/new"
          ? await agent.request(acp.methods.agent.session.new, input as acp.NewSessionRequest, opts)
          : await agent.request(acp.methods.agent.session.fork, input as acp.ForkSessionRequest, opts);
        const result = setupView(response);
        observeModel(getSession(response.sessionId), result.configOptions);
        hooks.onSessionMetadataUpdate?.(response.sessionId, { sessionUpdate: "available_commands_update", availableCommands: result.availableCommands });
        return result;
      }
      case "session/resume": {
        const { configOptions: _, ...input } = params;
        if (!stringId(input.sessionId)) throw new ToolFailure("会话 ID 不正确");
        sessions.delete(input.sessionId);
        try {
          const response = await agent.request(acp.methods.agent.session.resume, input as acp.ResumeSessionRequest, opts);
          if (!getSession(input.sessionId).observed) throw new ToolFailure("工具未报告恢复后的会话状态");
          assertIdle(input.sessionId);
          const result = setupView({ ...response, sessionId: input.sessionId });
          observeModel(getSession(input.sessionId), result.configOptions);
          hooks.onSessionMetadataUpdate?.(input.sessionId, { sessionUpdate: "available_commands_update", availableCommands: result.availableCommands });
          return result;
        } catch (error) {
          sessions.delete(input.sessionId);
          throw error;
        }
      }
      case "session/close": return agent.request(acp.methods.agent.session.close, params as acp.CloseSessionRequest, opts);
      case "session/set_config_option": {
        if (!stringId(params.sessionId) || !stringId(params.value)) throw new ToolFailure("所选会话选项不可用");
        assertIdle(params.sessionId);
        const observation = getSession(params.sessionId);
        if (params.configId === "model" || params.configId === observation.model?.id) {
          // Preserve cumulative cost while discarding context from the old model.
          Object.assign(observation.usage, { used: null, size: null });
          if (observation.model) observation.model.value = params.value;
        }
        const result = setupView(await agent.request(acp.methods.agent.session.setConfigOption,
          { sessionId: params.sessionId, configId: String(params.configId), value: params.value, type: "id" }, opts));
        observeModel(observation, result.configOptions);
        return result;
      }
      case "_session/steering": {
        const turn = active;
        if (!acceptsSteering(turn) || pendingAppend || turn.appendUnknown || params.sessionId !== turn.id) {
          return { outcome: "failed", message: "当前轮次不接受纠偏" };
        }
        return agent.request("_session/steering", params, opts);
      }
      default: throw acp.RequestError.methodNotFound(method);
    }
  }

  function attachSession(setup: { sessionId: string }) {
    assertIdle(setup.sessionId);
    if (active) throw new ToolFailure("不可重复开启同一 ACP v2 派发");
    const observation = getSession(setup.sessionId);
    const turn: Turn = {
      id: setup.sessionId, result: Promise.withResolvers<TurnResponse>(), queue: [], wake: Promise.withResolvers<void>(),
      submitted: false, accepted: false, earlyEchoes: new Set(), activitySeen: false, ambiguous: false, interruptedState: false, done: false, pendingInteractions: 0,
    };
    turn.result.promise.catch(() => {});
    active = turn;
    return {
      sessionId: setup.sessionId,
      async prompt(blocks: LegacyContentBlock[]) {
        if (turn.submitted || turn.done) throw new ToolFailure("不可重复发送 ACP v2 主指令");
        assertIdle(turn.id);
        // Capture all old work, including observations arriving before prompt write.
        observation.oldCalls = new Set(observation.calls);
        observation.oldTerminals = new Set(observation.terminals);
        for (const id of observation.oldCalls) for (const terminal of observation.terminalReferences.get(id) ?? []) observation.oldTerminals.add(terminal);
        turn.submitted = true;
        if (Object.keys(observation.usage).length) {
          enqueue(turn, { kind: "session_update", update: { sessionUpdate: "usage_update", ...observation.usage } });
        }
        checkTurn(turn);
        void connection.agent.request(acp.methods.agent.session.prompt, {
          sessionId: turn.id, prompt: blocks as acp.ContentBlock[],
          ...(hooks.assignmentId ? { idempotencyKey: hooks.assignmentId } : {}),
        }).then(async response => {
          await hooks.onPromptAccepted?.(response.messageId);
          turn.accepted = true;
          turn.messageId = response.messageId;
          canSteer();
          checkTurn(turn);
        }, async error => {
          if (error instanceof acp.RequestError && promptWireError === true) {
            canSteer();
            await hooks.onPromptRejected?.(error.code, error.message);
            turn.rejected = error;
            checkTurn(turn);
          } else settle(turn, error);
        }).catch(error => settle(turn, error));
        return turn.result.promise;
      },
      async nextUpdate() {
        while (!turn.queue.length && !turn.done) {
          const wake = turn.wake;
          await wake.promise;
          if (turn.wake === wake) turn.wake = Promise.withResolvers<void>();
        }
        const message = turn.queue.shift();
        if (message) return message;
        await turn.result.promise;
        throw new ToolFailure("ACP v2 前台活动已结束");
      },
      [Symbol.dispose]() {
        if (!turn.done) settle(turn, new ToolFailure("ACP v2 派发已结束"));
      },
    };
  }

  function append(sessionId: string, text: string, key: string): Promise<NativeAppendResult> {
    const turn = active;
    if (connectionClosed || !acceptsSteering(turn) || pendingAppend || turn.appendUnknown || sessionId !== turn.id ||
        caps?.session == null || !(codex || claude) || key === hooks.assignmentId) return Promise.resolve({ outcome: "rejected" });
    const attempt: PendingAppend = { key, echoes: new Map(), result: Promise.withResolvers<NativeAppendResult>() };
    pendingAppend = attempt;
    hooks.onAppendPending?.(true);
    canSteer();
    void connection.agent.request(acp.methods.agent.session.prompt, {
      sessionId, prompt: [{ type: "text", text }], idempotencyKey: key,
    }).then(response => {
      if (pendingAppend !== attempt) return;
      if (!stringId(response.messageId)) {
        finishAppend(attempt, "unknown");
        return;
      }
      attempt.messageId = response.messageId;
      attempt.result.resolve({ outcome: "accepted" });
      checkAppend(getSession(sessionId));
    }, error => {
      if (pendingAppend !== attempt) return;
      if (attempt.requestId === undefined) finishAppend(attempt, "rejected");
      else if (attempt.wireResponse !== undefined) {
        const agentError = attempt.wireResponse === "error" && error instanceof acp.RequestError ? error : undefined;
        const lifecycle = record(agentError?.data) ? agentError.data.lifecycle : undefined;
        const discarded = claude && agentError?.code === -32603 && (lifecycle === "discarded" || lifecycle === "refused");
        finishAppend(attempt, discarded && attempt.echoes.size === 0 ? "rejected" : "unknown");
      }
      // Without a matching response, settle uncertainty when the connection closes.
    });
    return attempt.result.promise;
  }

  const facade = {
    request, attachSession,
    notify: async (method: string, params: acp.CancelSessionNotification) => {
      if (method !== acp.methods.agent.session.cancel) throw acp.RequestError.methodNotFound(method);
      return connection.agent.notify(acp.methods.agent.session.cancel, params);
    },
  };
  return {
    agent: facade as unknown as Agent, append, closed: connection.closed,
    close() {
      connectionClosed = true;
      connection.close();
      abandonAppend();
    },
  };
}
