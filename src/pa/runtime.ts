import { Agent } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { paLimits, paTurnBudgetMs } from "./config.ts";
import { boundPaToolResult, buildPaInput, PA_MEMORY_PROMPT, PA_SYSTEM_PROMPT, paContextBudget, jsonBytes } from "./context.ts";
import { makePaModel, makePaStream, paRequestByteLimit, paThinkingLevel, type PaModelConfig } from "./model.ts";
import { isPaProposal, makePaTools, validatePaToolArgs, type PaMemoryAccess } from "./tools.ts";

type Args = Record<string, unknown>;
type BatchCall = { name: string; args: Args };
export interface PaTurnOptions {
  config: PaModelConfig;
  apiKey?: string;
  signal?: AbortSignal;
  text: string;
  context: Record<string, unknown>;
  memory?: PaMemoryAccess;
  requestLimit?: number;
  toolLimit?: number;
  /** Absolute epoch-millisecond deadline for a recovered wake-up. */
  deadlineAt?: number;
  beforeRequest: () => void;
  beforeBatch?: (calls: readonly BatchCall[]) => void;
  beforeTool: (name: string, args: Args, phase: "preflight" | "execute") => void;
  query: (name: string, args: Args) => unknown;
  /** The exact, budget-bounded query result that will enter Pi history. */
  afterQuery?: (name: string, result: string) => void;
  propose: (name: string, args: Args) => unknown;
}

export interface PaTurnResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  requestCount: number;
  toolCount: number;
  stopReason: "stop" | "proposal";
  proposal: boolean;
}

type Batch = {
  valid: boolean;
  calls: { id: string; name: string; args: Args }[];
  failed: boolean;
  failedIds: Set<string>;
  results: Map<string, string>;
  resultBudget: number;
};

function nonnegativeLimit(value: number | undefined, ceiling: number): number {
  return Number.isSafeInteger(value) ? Math.max(0, Math.min(value!, ceiling)) : ceiling;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item);
}

/** Independent Agent for one persisted input/claim. No shared conversation or durable
 * tool state is owned here; host callbacks must validate capability and version. */
export async function runPaTurn(options: PaTurnOptions): Promise<PaTurnResult> {
  const model = makePaModel(options.config);
  const requestLimit = nonnegativeLimit(options.requestLimit, paLimits(options.config).maxSteps);
  const toolLimit = nonnegativeLimit(options.toolLimit, 8);
  const maxTurnMs = paTurnBudgetMs(options.config);
  const timeout = Math.min(maxTurnMs, (options.deadlineAt ?? Date.now() + maxTurnMs) - Date.now());
  const budget = paContextBudget(options.config);
  const requestByteLimit = paRequestByteLimit(options.config);
  if (timeout <= 0 || requestLimit <= 0) throw new Error("PA 唤醒预算已耗尽");
  const signal = AbortSignal.any([AbortSignal.timeout(timeout), ...(options.signal ? [options.signal] : [])]);
  const input = buildPaInput(options.text, options.context, budget.initialInputBytes);
  let requestCount = 0;
  let toolCount = 0;
  let remainingBytes = budget.toolResultsBytes;
  let failReason: string | undefined;
  const fail = (reason: string) => { failReason ??= reason; };
  let proposal = false;
  let answer = "";
  let usageKnown = true;
  let responseUsageKnown = false;
  const usage = { inputTokens: 0, outputTokens: 0 };
  const seenIds = new Set<string>();
  // Pi replays Responses calls as call_id|item.id, but the endpoint matches results by call_id alone.
  const callId = (id: string) => model.api === "openai-responses" ? id.split("|", 1)[0] : id;
  let lastQueryBatch: string | undefined;
  let current: Batch | undefined;
  const batches = new WeakMap<AssistantMessage, Batch>();

  const checkActive = () => {
    if (signal.aborted) throw new Error("PA 已取消或超时");
  };
  const preflight = (message: AssistantMessage, contextBytes: number): Batch => {
    const cached = batches.get(message);
    if (cached) return cached;
    // The tool result becomes a string inside the subsequent JSON request.
    // Reserve room for escaped content and protocol overhead.
    const resultBudget = Math.max(0, Math.floor((requestByteLimit - contextBytes - 4096) / 2));
    const batch: Batch = { valid: false, failed: false, failedIds: new Set(), calls: [], results: new Map(), resultBudget };
    batches.set(message, batch);
    current = batch;
    try {
      checkActive();
      if (message.stopReason !== "toolUse") throw new Error("PA 工具请求结束原因无效");
      const rawCalls = message.content.filter(block => block.type === "toolCall");
      if (!rawCalls.length || rawCalls.length > toolLimit - toolCount) {
        throw new Error("PA 工具预算不足");
      }
      const ids = new Set<string>();
      for (const call of rawCalls) {
        const id = callId(call.id);
        if (!id?.trim() || ids.has(id) || seenIds.has(id)) throw new Error("PA 工具调用 ID 重复或缺失");
        if (call.argumentsError) throw new Error("PA 工具参数解析失败");
        ids.add(id);
        batch.calls.push({ id: call.id, name: call.name, args: validatePaToolArgs(call.name, call.arguments, options.memory) });
      }
      const proposals = batch.calls.filter(call => isPaProposal(call.name));
      if (proposals.length > 1 || (proposals.length && proposals[0] !== batch.calls.at(-1))) {
        throw new Error("PA 每批只允许一个末尾派发草稿");
      }
      // Complete capability/budget preflight before allowing even the first tool.
      try {
        options.beforeBatch?.(batch.calls.map(({ name, args }) => ({ name, args })));
        for (const call of batch.calls) options.beforeTool(call.name, call.args, "preflight");
      } catch {
        throw new Error("PA 工具预算、目标或授权未通过预检");
      }
      for (const id of ids) seenIds.add(id);
      batch.valid = true;
    } catch (error) {
      fail(error instanceof Error ? error.message : "PA 工具批次未通过预检");
      batch.failed = true;
    }
    return batch;
  };

  const tools = makePaTools(async (name, id, args, toolSignal) => {
    const batch = current;
    const call = batch?.calls.find(item => item.id === id);
    const errorResult = (reason: string) => {
      if (batch) {
        batch.failed = true;
        batch.failedIds.add(id);
      }
      fail(reason);
      return { content: [{ type: "text" as const, text: reason }], details: undefined, isError: true };
    };
    if (!batch?.valid || !call || call.name !== name || batch.results.has(id)) {
      return errorResult("PA 工具未经批次预检");
    }
    if (isPaProposal(name) && (batch.failed || batch.results.size !== batch.calls.length - 1)) {
      return errorResult("PA 前置查询未成功，未保存草稿");
    }
    try {
      checkActive();
      if (toolSignal?.aborted || toolCount >= toolLimit) return errorResult("PA 工具已取消或预算不足");
      options.beforeTool(name, args, "execute");
    } catch {
      return errorResult("PA 工具执行前领取或授权已失效");
    }
    toolCount++;
    try {
      // A proposal callback is synchronous so its durable host transaction cannot
      // outlive the final guard. The host must reject stale versions in that transaction.
      const value = isPaProposal(name) ? options.propose(name, args) : await options.query(name, args);
      if (isPaProposal(name)) proposal = true;
      checkActive();
      const bounded = boundPaToolResult(value, Math.min(budget.toolResultBytes, remainingBytes, batch.resultBudget));
      remainingBytes -= bounded.bytes;
      batch.resultBudget -= bounded.bytes;
      if (bounded.budgetExhausted && !proposal) return errorResult("PA 查询结果超出剩余上下文预算");
      if (!isPaProposal(name)) options.afterQuery?.(name, bounded.text);
      batch.results.set(id, bounded.text);
      return {
        content: [{ type: "text", text: bounded.text }],
        details: undefined,
      };
    } catch {
      return errorResult(isPaProposal(name) ? "PA 草稿保存失败或结果待核对" : "PA 查询失败");
    }
  }, options.memory);

  const agent = new Agent({
    initialState: { model, systemPrompt: options.memory ? `${PA_SYSTEM_PROMPT}\n${PA_MEMORY_PROMPT}` : PA_SYSTEM_PROMPT, tools, thinkingLevel: paThinkingLevel(options.config.reasoningEffort) },
    identity: { attribution: null, client: "windrose-pa" },
    streamFn: makePaStream(model, options.config, options.apiKey, signal, {
      fail,
      startResponse: () => { responseUsageKnown = false; },
      reportUsage: () => { responseUsageKnown = true; },
      beforeSend: () => {
        checkActive();
        if (requestCount >= requestLimit || failReason) throw new Error("PA 模型请求预算已耗尽");
        options.beforeRequest();
        requestCount++;
      },
    }),
    prepareRequest: request => {
      checkActive();
      // The wire payload is checked again by model.ts. Do not silently drop
      // protocol tool IDs, active source references or user instructions.
      if (jsonBytes(request.context.messages) > requestByteLimit) {
        fail("PA 模型请求超出上下文预算");
        throw new Error("PA 模型请求超出上下文预算");
      }
    },
    beforeToolCall: ({ assistantMessage, toolCall, context }) => {
      const batch = preflight(assistantMessage, jsonBytes(context.messages));
      if (!batch.valid || !batch.calls.some(call => call.id === toolCall.id)) {
        return Promise.resolve({ block: true, reason: failReason ?? "PA 工具批次无效", terminate: true });
      }
      if (isPaProposal(toolCall.name) && batch.failed) {
        return Promise.resolve({ block: true, reason: "PA 前置查询未成功，未保存草稿", terminate: true });
      }
      return Promise.resolve(undefined);
    },
    // Tool execution has already bounded content. Keep only this model-facing
    // text and no details/structured payload that might contain source bodies.
    afterToolCall: ({ result, isError }) => Promise.resolve({
      content: result.content,
      details: undefined,
      isError,
    }),
    missingToolError: () => "PA 工具名不在允许列表",
    finishTurn: ({ message, toolResults }) => {
      if (responseUsageKnown) {
        usage.inputTokens += message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
        usage.outputTokens += message.usage.output;
      } else usageKnown = false;
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        fail(message.stopReason === "aborted" ? "PA 模型请求已取消或超时" : "PA 模型端点或响应失败");
        return { action: "end" };
      }
      const calls = message.content.filter(block => block.type === "toolCall");
      if (message.stopReason === "length") {
        fail("PA 模型输出被截断");
        return { action: "end" };
      }
      if (!calls.length) {
        if (message.stopReason !== "stop") fail("PA 模型结束原因无效");
        answer = message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
        if (!answer.trim()) fail("PA 模型未返回可显示的答复");
        return { action: "end" };
      }
      const batch = batches.get(message);
      if (!batch?.valid || batch.failed || toolResults.length !== calls.length ||
        calls.some((call, index) => toolResults[index]?.toolCallId !== call.id ||
          toolResults[index]?.isError || !batch.results.has(call.id))) {
        fail("PA 工具批次失败，未继续推理");
        return { action: "end" };
      }
      if (proposal) {
        // The action has already been saved by the host. No second inference
        // may alter or reinterpret the pending user confirmation.
        answer = "已生成待确认的派发草稿。";
        return { action: "end" };
      }
      const signature = canonicalJson(batch.calls.map(({ name, args, id }) =>
        ({ name, args, result: batch.results.get(id) })));
      if (lastQueryBatch === signature) {
        fail("PA 重复查询没有取得新进展");
        return { action: "end" };
      }
      lastQueryBatch = signature;
      if (requestCount >= requestLimit || remainingBytes <= 0) {
        fail("PA 推理或上下文预算已耗尽");
        return { action: "end" };
      }
      return { action: "continue" };
    },
  });
  const abort = () => agent.abort();
  signal.addEventListener("abort", abort, { once: true });
  try {
    checkActive();
    await agent.prompt(input);
    checkActive();
    if (agent.state.errorMessage) fail("PA 模型或运行时失败");
    if (failReason || !answer) {
      const message = failReason ?? "PA 未完成本次决定";
      const partial = !proposal && current?.valid && current.failed ? (() => {
        // Tool IDs originate in the provider. Render safe identifiers only,
        // and display host-issued references without returning source bodies.
        const label = (id: string) => {
          const publicId = callId(id);
          return /^[A-Za-z0-9_-]{1,80}$/.test(publicId) ? publicId : "未显示的调用 ID";
        };
        const completed = [...current.results].map(([id, encoded]) => {
          const reference = JSON.parse(encoded)?.reference;
          return label(id) + (typeof reference === "string" && /^[a-f0-9]{64}$/.test(reference) ? `（引用 ${reference}）` : "");
        });
        const failed = [...current.failedIds].map(label);
        return `（成功查询 ${completed.join("、") || "无"}，失败调用 ${failed.join("、") || "无"}，未保存派发草稿）`;
      })() : "";
      // Never surface provider errors, tool arguments or reasoning in durable events.
      throw new Error(message + partial);
    }
    return { text: answer, usage: usageKnown ? usage : null, requestCount, toolCount,
      stopReason: proposal ? "proposal" : "stop", proposal };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
