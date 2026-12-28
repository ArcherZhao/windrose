import { openaiModelCapabilities } from "@ai-sdk/openai";
import { streamSimple as streamCompletionsSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { streamSimple as streamResponsesSimple } from "@earendil-works/pi-ai/api/openai-responses";
import {
  createAssistantMessageEventStream,
  type Model,
  type ModelThinkingLevel,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { paLimits, type PaReasoningEffort } from "./config.ts";
import { paContextBudget } from "./context.ts";

export interface PaModelConfig {
  provider?: string;
  baseUrl: string;
  model: string;
  reasoningEffort?: PaReasoningEffort;
  requestTimeoutMs?: number;
  maxSteps?: number;
  maxOutputTokens?: number;
  maxContextTokens?: number;
}

export type PaModel = Model<"openai-completions"> | Model<"openai-responses">;

/** Extra wire headroom when multi-turn reasoning carries encrypted/thinking replay items. */
const REASONING_REPLAY_BYTES = 208 * 1024;

export function paThinkingLevel(effort?: PaReasoningEffort): ModelThinkingLevel {
  return !effort || effort === "none" ? "off" : effort;
}

export function paRequestByteLimit(config: Pick<PaModelConfig, "reasoningEffort" | "maxContextTokens">): number {
  return paContextBudget(config).requestBytes +
    (paThinkingLevel(config.reasoningEffort) !== "off" ? REASONING_REPLAY_BYTES : 0);
}

const RESPONSES_MIN_OUTPUT_TOKENS = 16;

export function makePaModel(config: PaModelConfig): PaModel {
  if (config.provider !== undefined && config.provider !== "openai" && config.provider !== "openai-compatible") {
    throw new Error("PA 仅支持 OpenAI 或 OpenAI-compatible 模型");
  }
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new Error("PA 模型地址无效");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("PA 模型地址必须为不含凭据的 HTTP(S) 基础地址");
  }
  if (!config.model?.trim()) throw new Error("PA 模型名称缺失");

  const baseModel = config.model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const isOpenAi = config.provider === "openai" || url.origin === "https://api.openai.com";
  const capabilities = isOpenAi
    ? (openaiModelCapabilities(config.model) ?? (baseModel !== config.model ? openaiModelCapabilities(baseModel) : undefined))
    : undefined;
  const chat = capabilities?.endpoints.chat?.capabilities;
  const responses = capabilities?.endpoints.responses?.capabilities;
  const effort = config.reasoningEffort;
  const activeReasoning = effort !== undefined && effort !== "none";
  // Models such as gpt-6.1-terra reject reasoning + function tools on Chat Completions,
  // but support both on OpenAI Responses. Route them to Responses when reasoning is enabled,
  // and keep explicit reasoning_effort: "none" on Chat Completions when reasoning is off.
  const supportsReasoning = (endpoint: typeof chat | typeof responses) =>
    effort !== undefined && endpoint?.reasoning.support === true && endpoint.tools.withReasoning &&
    (!endpoint.reasoning.efforts || endpoint.reasoning.efforts.includes(effort));
  const useChatReasoning = activeReasoning && supportsReasoning(chat);
  const useResponses = activeReasoning && !useChatReasoning && supportsReasoning(responses);
  if (capabilities && activeReasoning && !useResponses && !useChatReasoning) {
    throw new Error("PA 模型不支持所选推理强度与工具同时使用");
  }
  if (capabilities && !chat && !useResponses) throw new Error("PA 模型不支持 Chat Completions 接口");
  const needsExplicitOff = !activeReasoning && chat?.reasoning.support !== false &&
    (effort === "none" || (chat?.reasoning.support === true && !chat.tools.withReasoning));
  if (needsExplicitOff && chat?.reasoning.efforts && !chat.reasoning.efforts.includes("none")) {
    throw new Error("PA 模型不支持关闭推理");
  }
  const reasoning = activeReasoning || needsExplicitOff;
  const thinkingLevelMap = needsExplicitOff ? { off: "none" } : effort === "xhigh" ? { xhigh: "xhigh" } : undefined;
  const maxTokens = paLimits(config).maxOutputTokens;
  if (useResponses && maxTokens < RESPONSES_MIN_OUTPUT_TOKENS) {
    throw new Error(`PA Responses maxOutputTokens 至少为 ${RESPONSES_MIN_OUTPUT_TOKENS}`);
  }
  const base = {
    id: config.model,
    name: config.model,
    baseUrl: url.href.replace(/\/+$/, ""),
    reasoning,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Zero stops Pi from shrinking max_tokens by its own input estimate and
    // fixed 4096-token margin. The request byte limit already bounds the input.
    contextWindow: 0,
    maxTokens,
  };
  if (useResponses) {
    return { ...base, api: "openai-responses", provider: "openai" };
  }
  return {
    ...base,
    api: "openai-completions",
    provider: "openai-compatible",
    compat: { supportsFinishReason: true },
  };
}

type StreamState = {
  beforeSend: () => void;
  fail: (message: string) => void;
  startResponse: () => void;
  reportUsage: () => void;
};

const RESPONSE_LIMIT_BYTES = 4 * 1024 * 1024;

type ResponseItem = { type?: string; id?: unknown; call_id?: unknown; name?: unknown };
type ProviderEvent = {
  type?: string; output_index?: number; item?: ResponseItem;
  usage?: unknown; choices?: { usage?: unknown }[]; response?: { usage?: unknown; output?: ResponseItem[] };
};

// Pi takes the tool identity from added, but replaces its arguments from done.
function validateResponseCalls(reject: (message: string) => never) {
  const calls = new Map<number, { item: ResponseItem; done: boolean }>();
  const invalid = () => reject("PA 工具调用身份不一致");
  const isTool = (item?: ResponseItem) => item?.type === "function_call" || item?.type === "custom_tool_call";
  const matches = (a: ResponseItem, b?: ResponseItem) =>
    !!b && a.type === b.type && a.id === b.id && a.call_id === b.call_id && a.name === b.name;
  return (event: ProviderEvent) => {
    if (event.type === "response.completed") {
      const output = event.response?.output;
      for (const [index, call] of calls) {
        if (!call.done || (output !== undefined && !matches(call.item, output?.[index]))) invalid();
      }
      if (output !== undefined && (!Array.isArray(output) ||
          output.some((item, index) => isTool(item) && !calls.has(index)))) invalid();
      return;
    }
    if (event.type !== "response.output_item.added" && event.type !== "response.output_item.done") return;
    const { item, output_index: index } = event;
    if (!isTool(item) && (index === undefined || !calls.has(index))) return;
    if (index === undefined || !Number.isSafeInteger(index) || index < 0 || !item) return invalid();
    const previous = calls.get(index);
    if (event.type === "response.output_item.done") {
      if (!previous || previous.done || !matches(previous.item, item)) return invalid();
      previous.done = true;
      return;
    }
    if (previous || typeof item.id !== "string" || !item.id.trim() || item.id.includes("|") ||
        typeof item.name !== "string" || !item.name.trim()) invalid();
    const id = item.call_id;
    if (typeof id !== "string" || !id.trim() || id.includes("|")) reject("PA 工具调用 ID 重复或缺失");
    calls.set(index, { item, done: false });
  };
}

/** Use only Pi's configured OpenAI adapters. Enforce send-time checks in its
 * injected fetch, after SDK payload construction and immediately before transport. */
export function makePaStream(model: PaModel, config: PaModelConfig,
  apiKey: string | undefined, signal: AbortSignal, state: StreamState): StreamFn {
  const endpoint = new URL(model.baseUrl + (model.api === "openai-responses" ? "/responses" : "/chat/completions")).href;
  const timeoutMs = paLimits(config).requestTimeoutMs;
  const requestByteLimit = paRequestByteLimit(config);
  const thinkingLevel = paThinkingLevel(config.reasoningEffort);
  return (_model, context, options) => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs),
      ...(options?.signal ? [options.signal] : [])]);
    state.startResponse();
    const reject = (message: string): never => {
      state.fail(message);
      throw new Error(message);
    };
    const providerFetch: typeof fetch = (input, init) => {
      if (requestSignal.aborted) reject("PA 模型请求已取消或超时");
      const requestUrl = input instanceof Request ? input.url : String(input);
      if (requestUrl !== endpoint) reject("PA 模型接收地址发生变化");
      if (typeof init?.body !== "string" || Buffer.byteLength(init.body) > requestByteLimit) {
        reject("PA 模型请求超出上下文预算");
      }
      try {
        state.beforeSend();
      } catch {
        reject("PA 请求预算、领取或授权已失效");
      }
      // No async gap between the host guard and fetch. Deny redirect, including
      // same-origin redirect, because any different recipient requires authorization.
      return fetch(input, { ...init, redirect: "error", signal: requestSignal }).then(async response => {
        if (!response.ok) {
          await response.body?.cancel();
          return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers });
        }
        if (!response.body) return response;
        let received = 0;
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            received += chunk.byteLength;
            if (received > RESPONSE_LIMIT_BYTES) {
              state.fail("PA 模型响应超出大小限制");
              controller.error(new Error("PA 模型响应超出大小限制"));
            } else controller.enqueue(chunk);
          },
        }));
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
      });
    };
    try {
      // pi-ai's OpenAI client reads OPENAI_LOG from process.env. It has no
      // per-call logger option and debug mode can expose raw model payloads.
      if (process.env.OPENAI_LOG === "debug") reject("PA 需要关闭 OpenAI SDK debug 日志");
      const validateCalls = model.api === "openai-responses" ? validateResponseCalls(reject) : undefined;
      const streamOptions: SimpleStreamOptions = {
        apiKey: apiKey?.trim() ? apiKey : "windrose-pa-local",
        signal: requestSignal,
        timeoutMs,
        maxRetries: 0,
        cacheRetention: "none",
        disableContinuation: true,
        maxTokens: model.maxTokens,
        ...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
        identity: { attribution: null, client: "windrose-pa" },
        fetch: providerFetch,
        onProviderStreamEvent: chunk => {
          const event = chunk as ProviderEvent;
          validateCalls?.(event);
          if (event.usage || event.choices?.[0]?.usage || event.response?.usage) state.reportUsage();
        },
      };
      return model.api === "openai-responses"
        ? streamResponsesSimple(model, context, streamOptions)
        : streamCompletionsSimple(model, context, streamOptions);
    } catch {
      state.fail("PA 模型请求失败");
      // StreamFn must encode setup failures into the returned stream.
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: "error", reason: requestSignal.aborted ? "aborted" : "error",
        error: {
          role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(), stopReason: requestSignal.aborted ? "aborted" : "error",
          errorMessage: "PA 模型请求失败",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      });
      stream.end();
      return stream;
    }
  };
}
