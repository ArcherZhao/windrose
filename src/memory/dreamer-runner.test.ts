import assert from "node:assert/strict";
import test from "node:test";
import { isRetryableDreamingError, requestDreamCompletion } from "./dreamer-runner.ts";

const config = { provider: "openai" as const, baseUrl: "https://api.openai.com/v1", model: "gpt-5-mini", apiKeyEnv: "WINDROSE_TEST_DREAM_API_KEY", maxOutputTokens: 1024 };
const instructions = "Only return JSON";
const prompt = "Return JSON";
const timeoutMs = 5000;
const openaiMessages = [{ role: "developer", content: instructions }, { role: "user", content: prompt }];
const compatibleMessages = [{ role: "system", content: instructions }, { role: "user", content: prompt }];

let previousKey: string | undefined;
test.beforeEach(() => {
  previousKey = process.env[config.apiKeyEnv];
  process.env[config.apiKeyEnv] = "fixture-test-key";
});
test.afterEach(() => {
  if (previousKey === undefined) delete process.env[config.apiKeyEnv];
  else process.env[config.apiKeyEnv] = previousKey;
});
const answer = { proposals: [] };

test("OpenAI 官方请求使用 completion token 上限，不设置温度，且正常解析 JSON", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(url.href, "https://api.openai.com/v1/chat/completions");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "manual");
    assert.deepEqual(JSON.parse(String(options.body)), {
      model: config.model, max_completion_tokens: 1024, messages: openaiMessages,
    });
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] });
  });
  assert.deepEqual(await requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), answer);
  assert.equal(fetch.mock.callCount(), 1);
});

test("其他 OpenAI-compatible 端点保留 max_tokens 和确定性温度", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.deepEqual(JSON.parse(String(options.body)), {
      model: config.model, max_tokens: 1024, temperature: 0, messages: compatibleMessages,
    });
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) } }] });
  });
  for (const baseUrl of ["http://127.0.0.1:11434/v1", "https://api.openai.com.example/v1"]) {
    assert.deepEqual(await requestDreamCompletion({ ...config, provider: "openai-compatible", baseUrl }, instructions, prompt, t.signal, timeoutMs), answer);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("OpenAI 官方响应达到 token 上限或缺少文本时不接受不完整结果", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ index: 0, message: { content: "" }, finish_reason: "length" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), /token 上限/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "length" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), /token 上限/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ choices: [{ index: 0, message: { content: " " }, finish_reason: "stop" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), /缺少文本/);
  assert.equal(fetch.mock.callCount(), 3);
});

test("OpenAI 官方错误保留现有重试分类，单次调用不额外重发", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("bad request", { status: 400 }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), error =>
    error instanceof Error && error.message.includes("HTTP 400") && !isRetryableDreamingError(error));
  for (const status of [401, 403]) {
    fetch.mock.mockImplementation(async () => new Response("fixture-private-error-body", { status }));
    await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), error =>
      error instanceof Error && error.message.includes(`HTTP ${status}`) &&
      !String(error).includes("fixture-private-error-body") && !isRetryableDreamingError(error));
  }
  fetch.mock.mockImplementation(async () => new Response("rate limited", { status: 429 }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), error =>
    error instanceof Error && error.message.includes("HTTP 429") && isRetryableDreamingError(error));
  assert.equal(fetch.mock.callCount(), 4);
});

test("仅发送配置的凭据，显式 provider 与域名无关", async t => {
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "fixture-unconfigured-key";
  delete process.env[config.apiKeyEnv];
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  const fetch = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.max_completion_tokens, 2048);
    assert.equal(body.temperature, undefined);
    assert.equal(url.href, "https://proxy.example/v1/chat/completions");
    const auth = new Headers(options.headers).get("authorization");
    assert.equal(auth, process.env[config.apiKeyEnv] ? "Bearer fixture-configured-key" : null);
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) } }] });
  });
  const proxy = { ...config, baseUrl: "https://proxy.example/v1", maxOutputTokens: 2048 };
  await assert.rejects(requestDreamCompletion(proxy, instructions, prompt, t.signal, timeoutMs), /缺少.*凭据/);
  assert.equal(fetch.mock.callCount(), 0);
  process.env[config.apiKeyEnv] = "fixture-configured-key";
  assert.deepEqual(await requestDreamCompletion(proxy, instructions, prompt, t.signal, timeoutMs), answer);
  assert.equal(fetch.mock.callCount(), 1);
});

test("兼容 Provider 可使用未经认证的本地服务且保留自定义输出额度", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.max_tokens, 4096);
    assert.equal(new Headers(options.headers).has("authorization"), false);
    assert.equal(body.temperature, 0);
    assert.equal(body.max_completion_tokens, undefined);
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  });
  delete process.env[config.apiKeyEnv];
  const local = { ...config, provider: "openai-compatible" as const, baseUrl: "http://127.0.0.1:11434/v1", maxOutputTokens: 4096 };
  assert.deepEqual(await requestDreamCompletion(local, instructions, prompt, t.signal, timeoutMs), answer);
  assert.equal(fetch.mock.callCount(), 1);
});

test("SDK 传输保持响应大小限制、禁重定向及任务内容脱敏", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    assert.equal(options.redirect, "manual");
    return new Response("x".repeat(64 * 1024 + 1));
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), /响应超过上限/);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: "https://other.example" } }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), /HTTP 302/);
  fetch.mock.mockImplementation(async () => Response.json({ secret: "fixture-secret-response" }));
  await assert.rejects(requestDreamCompletion(config, instructions, "fixture-secret-evidence", t.signal, timeoutMs),
    error => error instanceof Error && error.message.includes("响应结构不兼容") &&
      !JSON.stringify(error).includes("fixture-secret-") && error.cause === undefined);
  fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ index: 0, message: { content: "fixture-secret-not-json" } }],
  }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs),
    error => error instanceof Error && error.message.includes("有效 JSON") && !String(error).includes("fixture-secret-"));
  assert.equal(fetch.mock.callCount(), 4);
});

test("SDK 单次请求保留网络错误分类及上层取消", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, timeoutMs), isRetryableDreamingError);
  const controller = new AbortController();
  const reason = new DOMException("fixture-abort", "AbortError");
  fetch.mock.mockImplementation(async (_url: URL, options: RequestInit) => {
    controller.abort(reason);
    options.signal?.throwIfAborted();
    throw new Error("expected abort");
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, controller.signal, timeoutMs), error => error === reason);
  assert.equal(fetch.mock.callCount(), 2);
});

test("SDK 请求超时仍为可重试错误", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fixture expected timeout")), 1000);
      options.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(options.signal?.reason);
      }, { once: true });
    }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal, 5),
    error => error instanceof DOMException && error.name === "TimeoutError" && isRetryableDreamingError(error));
  assert.equal(fetch.mock.callCount(), 1);
});
