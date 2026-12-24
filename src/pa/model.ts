import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { createAssistantMessageEventStream, type Model, type StreamOptions } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { PA_REQUEST_BYTES } from "./context.ts";

export interface PaModelConfig {
  provider?: string;
  baseUrl: string;
  model: string;
  requestTimeoutMs?: number;
  maxSteps?: number;
  maxOutputTokens?: number;
}

function limit(value: number | undefined, maximum: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? Math.min(maximum, value!) : maximum;
}

export function makePaModel(config: PaModelConfig): Model<"openai-completions"> {
  // Both providers use the same Chat Completions transport.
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
  // Terra requires an explicit "none" when Chat Completions declares function tools.
  const terra = url.origin === "https://api.openai.com" && config.model === "gpt-6.1-terra";
  return {
    id: config.model,
    name: config.model,
    api: "openai-completions",
    provider: "openai-compatible",
    baseUrl: url.href.replace(/\/+$/, ""),
    reasoning: terra,
    ...(terra ? { thinkingLevelMap: { off: "none" } } : {}),
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32768,
    maxTokens: limit(config.maxOutputTokens, 2048),
    compat: { supportsFinishReason: true },
  };
}

type StreamState = {
  beforeSend: () => void;
  fail: (message: string) => void;
  startResponse: () => void;
  reportUsage: () => void;
};

const RESPONSE_LIMIT_BYTES = 1024 * 1024;

/** Use only Pi's configured completions adapter. Enforce send-time checks in its
 * injected fetch, after SDK payload construction and immediately before transport. */
export function makePaStream(model: Model<"openai-completions">, config: PaModelConfig,
  apiKey: string | undefined, signal: AbortSignal, state: StreamState): StreamFn {
  const endpoint = new URL(model.baseUrl + "/chat/completions").href;
  return (_model, context, options) => {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(limit(config.requestTimeoutMs, 30000)),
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
      if (typeof init?.body !== "string" || Buffer.byteLength(init.body) > PA_REQUEST_BYTES) {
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
      const streamOptions: StreamOptions = {
        apiKey: apiKey?.trim() ? apiKey : "windrose-pa-local",
        signal: requestSignal,
        timeoutMs: limit(config.requestTimeoutMs, 30000),
        maxRetries: 0,
        cacheRetention: "none",
        disableContinuation: true,
        maxTokens: model.maxTokens,
        identity: { attribution: null, client: "windrose-pa" },
        fetch: providerFetch,
        onProviderStreamEvent: chunk => {
          const event = chunk as { usage?: unknown; choices?: { usage?: unknown }[] };
          if (event.usage || event.choices?.[0]?.usage) state.reportUsage();
        },
      };
      return streamSimple(model, context, streamOptions);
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
