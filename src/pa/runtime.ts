import { normalizeContext, type Message, type ToolCall } from "@earendil-works/pi-ai";
import { paLimits, paTurnBudgetMs } from "./config.ts";
import { boundPaToolResult, buildPaInput, PA_MEMORY_PROMPT, PA_SYSTEM_PROMPT, paContextBudget, jsonBytes } from "./context.ts";
import { makePaModel, makePaStream, paRequestByteLimit, type PaModelConfig } from "./model.ts";
import { isPaProposal, makePaTools, validatePaToolArgs, type PaMemoryAccess } from "./tools.ts";

type Args = Record<string, unknown>;
export const PA_TOOL_LIMIT = 24;

export interface PaTurnOptions {
  config: PaModelConfig;
  apiKey?: string;
  signal?: AbortSignal;
  text: string;
  context: Record<string, unknown>;
  memory?: PaMemoryAccess;
  evaluationPrompt?: string;
  toolLimit?: number;
  deadlineAt?: number;
  historyCleared?: () => boolean;
  beforeRequest: () => void;
  beforeTool: () => void;
  onToolRejected?: (name: string, reason: string) => void;
  query: (name: string, args: Args, maxBytes: number, signal: AbortSignal) => unknown;
  /** Synchronous so the host can guard and save a proposal in one transaction. */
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

/** Only explicit, safe tool errors are sent back to the model. */
export class PaToolRejection extends Error {}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item);
}

export async function runPaTurn(options: PaTurnOptions): Promise<PaTurnResult> {
  const model = makePaModel(options.config);
  const limits = paLimits(options.config);
  const deadline = Math.min(options.deadlineAt ?? Infinity, Date.now() + paTurnBudgetMs(options.config));
  const timeout = deadline - Date.now();
  if (timeout <= 0) throw new Error("PA 整轮请求超时");
  const timer = AbortSignal.timeout(timeout);
  const signal = AbortSignal.any([timer, ...(options.signal ? [options.signal] : [])]);
  const active = () => {
    if (options.signal?.aborted) throw new Error("PA 请求已取消");
    if (timer.aborted) throw new Error("PA 整轮请求超时");
  };
  const budget = paContextBudget(options.config);
  const requestBytes = paRequestByteLimit(options.config);
  const evaluation = options.evaluationPrompt !== undefined;
  const tools = makePaTools(options.memory, evaluation);
  const finalTools = evaluation ? tools.filter(tool => tool.name === "decide") : [];
  const prompt = options.evaluationPrompt ?? (options.memory ? PA_SYSTEM_PROMPT + "\n" + PA_MEMORY_PROMPT : PA_SYSTEM_PROMPT);
  const messages: Message[] = [{
    role: "user", content: buildPaInput(options.text, options.context, budget.initialInputBytes), timestamp: Date.now(),
  }];
  let requestCount = 0;
  let toolCount = 0;
  const toolLimit = Math.min(options.toolLimit ?? PA_TOOL_LIMIT, PA_TOOL_LIMIT);
  let remainingBytes = budget.toolResultsBytes;
  let usageKnown = true;
  let responseUsageKnown = false;
  const usage = { inputTokens: 0, outputTokens: 0 };
  let failure: string | undefined;
  let closing: string | undefined;
  let previousQueries: string | undefined;
  let lastDecisionRejection: string | undefined;
  let decisionRejections = 0;
  const seenIds = new Set<string>();
  const finish = (text: string, proposal = false): PaTurnResult => ({
    text, usage: usageKnown ? usage : null, requestCount, toolCount, proposal, stopReason: proposal ? "proposal" : "stop",
  });
  const stream = makePaStream(model, options.config, options.apiKey, signal, {
    fail: reason => { failure ??= reason; },
    startResponse: () => { responseUsageKnown = false; },
    reportUsage: () => { responseUsageKnown = true; },
    beforeSend: () => {
      active();
      try {
        options.beforeRequest();
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("PA ")) failure = error.message;
        throw error;
      }
      requestCount++;
    },
  });

  const timeForTools = () => deadline - Date.now() > Math.min(limits.requestTimeoutMs, Math.floor(timeout / 2));
  while (requestCount < limits.maxSteps) {
    active();
    if (requestCount && options.historyCleared?.()) {
      messages[0] = { role:"user", content:buildPaInput(options.text, {...options.context,conversation:[]},budget.initialInputBytes),timestamp:Date.now() };
    }
    if (requestCount + 1 === limits.maxSteps) closing ??= "模型请求次数即将用完";
    if (toolCount >= toolLimit - Number(evaluation)) closing ??= "工具调用额度已用完";
    if (remainingBytes <= 0) closing ??= "工具结果字节预算已用完";
    if (requestCount && !timeForTools()) closing ??= "整轮时限即将用完";
    const closingInstruction = evaluation ? "只调用 decide，基于已有证据决定。" : "用已有信息回答用户，并说明缺少的信息。不要请求工具。";
    const systemPrompt = closing ? `${prompt}\n${closing}。${closingInstruction}` : prompt;
    const requestTimer = AbortSignal.timeout(limits.requestTimeoutMs);
    const response = await (await stream(model, normalizeContext({ systemPrompt, messages, tools: closing ? finalTools : tools }),
      { signal: requestTimer })).result();
    active();
    if (requestTimer.aborted) throw new Error("PA 单次模型请求超时");
    if (failure) throw new Error(failure);
    if (response.stopReason === "aborted") throw new Error("PA 单次模型请求超时");
    if (response.stopReason === "error") throw new Error("PA 模型端点或响应失败");
    if (response.stopReason === "length") throw new Error("PA 模型输出被截断");

    if (responseUsageKnown) {
      usage.inputTokens += response.usage.input + response.usage.cacheRead + response.usage.cacheWrite;
      usage.outputTokens += response.usage.output;
    } else usageKnown = false;

    const calls = response.content.filter(block => block.type === "toolCall");
    if (!calls.length && response.stopReason === "stop") {
      if (evaluation) {
        if (closing) throw new Error(lastDecisionRejection ?? "PA 验收未提交决定");
        closing = "上次未调用 decide";
        continue;
      }
      const answer = response.content.flatMap(block => block.type === "text" ? [block.text] : []).join("");
      if (answer.trim()) return finish(answer);
      throw new Error("PA 模型未返回可显示的答复");
    }
    if (closing && (!evaluation || calls.length !== 1 || calls[0].name !== "decide")) {
      throw new Error(lastDecisionRejection ?? "PA 模型未按要求完成答复");
    }
    if (!calls.length || response.stopReason !== "toolUse") throw new Error("PA 模型未按要求完成答复");
    const hasDecision = evaluation && calls.some(call => call.name === "decide");
    const exceedsBudget = calls.length > toolLimit - toolCount - Number(evaluation && !hasDecision);
    if (exceedsBudget || (!closing && !timeForTools() && !hasDecision)) {
      if (closing) throw new Error(lastDecisionRejection ?? "PA 工具调用额度已用完");
      closing = exceedsBudget ? "工具批次超出剩余额度" : "整轮时限即将用完";
      options.onToolRejected?.("batch", closing);
      continue;
    }

    // Replay each raw call exactly once. An invalid call ID cannot be replayed safely.
    for (const call of calls) {
      const id = model.api === "openai-responses" ? call.id.split("|", 1)[0] : call.id;
      if (!id?.trim() || seenIds.has(id)) throw new Error("PA 工具调用 ID 重复或缺失");
      seenIds.add(id);
    }
    if (!closing && jsonBytes([...messages, response]) + calls.length * 512 > requestBytes - 4096) {
      closing = "模型请求接近上下文预算";
      continue;
    }
    messages.push(response);
    const rejected = (call: ToolCall, reason: string) => {
      const name = /^[a-zA-Z0-9_-]{1,64}$/.test(call.name) ? call.name : "无效工具名";
      options.onToolRejected?.(name, reason);
      if (evaluation && name === "decide") {
        lastDecisionRejection = `PA 验收决定无效，${reason}`;
        if (++decisionRejections >= 2 || closing) throw new Error(lastDecisionRejection);
      }
      return { text: JSON.stringify({ error: reason }), failed: true };
    };
    const proposals = calls.filter(call => isPaProposal(call.name));
    let hadRejection = false;
    for (const call of calls) {
      active();
      options.beforeTool();
      toolCount++;
      const result = await (async () => {
        let args: Args;
        try {
          if (call.argumentsError) throw new Error("PA 工具参数解析失败");
          args = validatePaToolArgs(call.name, call.arguments, options.memory, evaluation);
        } catch (error) {
          return rejected(call, (error as Error).message);
        }
        try {
          if (isPaProposal(call.name)) {
            if (proposals.length !== 1 || call !== calls.at(-1) || (hadRejection && !evaluation)) {
              throw new PaToolRejection(evaluation ? "每批只允许一个末尾决定" : "派发草稿需要前置查询成功，且每批只允许一个末尾草稿");
            }
            options.propose(call.name, args);
            return null;
          }
          const wireRoom = Math.floor((requestBytes - jsonBytes(messages) - 4096 - calls.length * 512) / 2);
          const maxBytes = Math.max(0, Math.min(budget.toolResultBytes, remainingBytes, wireRoom));
          if (maxBytes < 256) {
            closing = "工具结果超出剩余上下文预算";
            return rejected(call, closing);
          }
          const value = await options.query(call.name, args, maxBytes, signal);
          active();
          const bounded = boundPaToolResult(value, maxBytes);
          remainingBytes -= bounded.bytes;
          if (bounded.budgetExhausted) {
            closing = "工具结果超出剩余上下文预算";
            return rejected(call, closing);
          }
          return { text: bounded.text, failed: false };
        } catch (error) {
          active();
          return rejected(call, error instanceof PaToolRejection ? error.message : "PA 工具执行失败");
        }
      })();
      if (result === null) return finish(evaluation ? "验收决定已核对。" : "已保存派发草稿，请核对并确认。", true);
      hadRejection ||= result.failed;
      messages.push({
        role: "toolResult", toolName: call.name, toolCallId: call.id, content: [{ type: "text", text: result.text }],
        isError: result.failed, timestamp: Date.now(),
      });
      if (closing || !timeForTools()) {
        closing ??= "整轮时限即将用完";
        for (const pending of calls.slice(calls.indexOf(call) + 1)) {
          messages.push({
            role: "toolResult", toolName: pending.name, toolCallId: pending.id,
            content: [{ type: "text", text: closing }], isError: true, timestamp: Date.now(),
          });
        }
        break;
      }
    }
    const signature = canonicalJson(calls.map(({ name, arguments: args }) => ({ name, args })));
    if (previousQueries === signature) closing ??= "连续两批查询相同";
    previousQueries = signature;
  }
  throw new Error(lastDecisionRejection ?? "PA 模型请求预算已耗尽");
}
