import assert from "node:assert/strict";
import test from "node:test";
import * as runner from "./dreamer-runner.ts";
const { isRetryableDreamingError, requestDreamCompletion } = runner;

const config = { provider: "openai" as const, baseUrl: "https://api.openai.com/v1", model: "gpt-5-mini", apiKeyEnv: "WINDROSE_TEST_DREAM_API_KEY", requestTimeoutMs: 5000, maxOutputTokens: 1024 };
const instructions = "Only return JSON";
const prompt = "Return JSON";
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
const schema = {
  type: "object", properties: { proposals: { type: "array", items: { type: "string" } } },
  required: ["proposals"], additionalProperties: false,
};

test("两种 Provider 均按配置发送显式结构化输出模式和严格 Schema", async t => {
  const formats: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    formats.push(body.response_format);
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] });
  });
  for (const provider of ["openai", "openai-compatible"] as const) {
    for (const structuredOutput of ["text", "json_object", "json_schema"] as const) {
      assert.deepEqual(await requestDreamCompletion({ ...config, provider, structuredOutput }, instructions, prompt, t.signal, schema), answer);
    }
  }
  const expected = [undefined, { type: "json_object" }, {
    type: "json_schema", json_schema: { name: "dreaming", strict: true, schema },
  }];
  assert.deepEqual(formats, [...expected, ...expected]);
});

test("模型明确拒绝或未执行结构化约束时作为配置错误且不降级重发", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({error: {
    code: "unsupported_parameter", param: "response_format.type", message: "fixture-private-content",
  }}, {status: 400}));
  for (const provider of ["openai", "openai-compatible"] as const) {
    for (const structuredOutput of ["json_object", "json_schema"] as const) {
      const structured = { ...config, provider, structuredOutput };
      fetch.mock.mockImplementation(async () => Response.json({error: {
        code: "unsupported_parameter", param: "response_format.type", message: "fixture-private-content",
      }}, {status: 400}));
      await assert.rejects(requestDreamCompletion(structured, instructions, prompt, t.signal, schema),
        error => runner.isDreamingConfigurationError(error) && !String(error).includes("fixture-private-content"));
      const warning = structuredOutput === "json_schema" ? "response_format strict json_schema not enforced" : "response_format not enforced";
      fetch.mock.mockImplementation(async () => Response.json({
        choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }],
      }, {headers: {Warning: `199 omlx "${warning}; fixture-private-content"`}}));
      await assert.rejects(requestDreamCompletion(structured, instructions, prompt, t.signal, schema),
        error => runner.isDreamingConfigurationError(error) && !String(error).includes("fixture-private-content"));
    }
  }
  assert.equal(fetch.mock.callCount(), 8);
});

test("结构化模式的参数校验错误与单次输入错误分别处理", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({
    detail: [{ loc: ["body", "response_format", "type"], msg: "fixture-private-content" }],
  }, { status: 422 }));
  const structured = { ...config, structuredOutput: "json_schema" as const };
  await assert.rejects(requestDreamCompletion(structured, instructions, prompt, t.signal, schema),
    runner.isDreamingConfigurationError);
  fetch.mock.mockImplementation(async () => Response.json({
    error: { code: "context_length_exceeded", param: "response_format" },
  }, { status: 400 }));
  await assert.rejects(requestDreamCompletion(structured, instructions, prompt, t.signal, schema),
    error => error instanceof runner.DreamingInputRejected);
  assert.equal(fetch.mock.callCount(), 2);
});

test("提案生成调用使用独立 Schema", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const { response_format: format } = JSON.parse(String(options.body));
    assert.equal(format.type, "json_schema");
    assert.equal(format.json_schema.strict, true);
    const proposal = format.json_schema.schema.properties.proposals.items;
    assert.equal(proposal.properties.projectKey.type, "string");
    assert.equal(proposal.properties.evidenceRefs.type, "array");
    assert.deepEqual(proposal.properties.kind.enum, ["decision", "pitfall", "fact", "preference"]);
    return Response.json({choices: [{index: 0, message: {content: JSON.stringify(answer)}, finish_reason: "stop"}]});
  });
  assert.deepEqual(await runner.requestDream({ ...config, structuredOutput: "json_schema", enabled: true, idleMinutes: 5 }, [], t.signal), answer);
  assert.equal(fetch.mock.callCount(), 1);
});

test("严格结构化模式拒绝缺少 Schema、非对象及附加解释的输出", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [
    { index: 0, message: { content: "[]" }, finish_reason: "stop" },
  ] }));
  await assert.rejects(requestDreamCompletion({ ...config, structuredOutput: "json_schema" }, instructions, prompt, t.signal),
    runner.isDreamingConfigurationError);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(requestDreamCompletion({ ...config, structuredOutput: "json_object" }, instructions, prompt, t.signal), /JSON/);
  fetch.mock.mockImplementation(async () => Response.json({ choices: [
    { index: 0, message: { content: '{"proposals":[]}\nThis is a fixture-private-explanation.' }, finish_reason: "stop" },
  ] }));
  await assert.rejects(requestDreamCompletion({ ...config, structuredOutput: "json_schema" }, instructions, prompt, t.signal, schema),
    error => error instanceof Error && /JSON/.test(error.message) && !String(error).includes("fixture-private-explanation"));
  fetch.mock.mockImplementation(async () => Response.json({ choices: [
    { index: 0, message: { content: '{"proposals":[' }, finish_reason: "length" },
  ] }));
  await assert.rejects(requestDreamCompletion({ ...config, structuredOutput: "json_schema" }, instructions, prompt, t.signal, schema),
    /token 上限/);
  assert.equal(fetch.mock.callCount(), 3);
});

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
  assert.deepEqual(await requestDreamCompletion(config, instructions, prompt, t.signal), answer);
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
    assert.deepEqual(await requestDreamCompletion({ ...config, provider: "openai-compatible", baseUrl }, instructions, prompt, t.signal), answer);
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("OpenAI 官方响应达到 token 上限或缺少文本时不接受不完整结果", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ choices: [{ index: 0, message: { content: "" }, finish_reason: "length" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), /token 上限/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "length" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), /token 上限/);
  fetch.mock.mockImplementation(async () =>
    Response.json({ choices: [{ index: 0, message: { content: " " }, finish_reason: "stop" }] }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), /缺少文本/);
  assert.equal(fetch.mock.callCount(), 3);
});

test("OpenAI 官方错误保留现有重试分类，单次调用不额外重发", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("bad request", { status: 400 }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), error =>
    error instanceof Error && error.message.includes("HTTP 400") && !isRetryableDreamingError(error));
  for (const status of [401, 403]) {
    fetch.mock.mockImplementation(async () => new Response("fixture-private-error-body", { status }));
    await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), error =>
      error instanceof Error && error.message.includes(`HTTP ${status}`) &&
      !String(error).includes("fixture-private-error-body") && !isRetryableDreamingError(error));
  }
  fetch.mock.mockImplementation(async () => new Response("rate limited", { status: 429 }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), error =>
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
  await assert.rejects(requestDreamCompletion(proxy, instructions, prompt, t.signal), /缺少.*凭据/);
  assert.equal(fetch.mock.callCount(), 0);
  process.env[config.apiKeyEnv] = "fixture-configured-key";
  assert.deepEqual(await requestDreamCompletion(proxy, instructions, prompt, t.signal), answer);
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
  assert.deepEqual(await requestDreamCompletion(local, instructions, prompt, t.signal), answer);
  assert.equal(fetch.mock.callCount(), 1);
});

test("SDK 传输保持响应大小限制、禁重定向及任务内容脱敏", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    assert.equal(options.redirect, "manual");
    return new Response("x".repeat(64 * 1024 + 1));
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), /响应超过上限/);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: "https://other.example" } }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), /HTTP 302/);
  fetch.mock.mockImplementation(async () => Response.json({ secret: "fixture-secret-response" }));
  await assert.rejects(requestDreamCompletion(config, instructions, "fixture-secret-evidence", t.signal),
    error => error instanceof Error && error.message.includes("响应结构不兼容") &&
      !JSON.stringify(error).includes("fixture-secret-") && error.cause === undefined);
  fetch.mock.mockImplementation(async () => Response.json({
    choices: [{ index: 0, message: { content: "fixture-secret-not-json" } }],
  }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal),
    error => error instanceof Error && error.message.includes("有效 JSON") && !String(error).includes("fixture-secret-"));
  assert.equal(fetch.mock.callCount(), 4);
});

test("SDK 单次请求保留网络错误分类及上层取消", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), isRetryableDreamingError);
  const controller = new AbortController();
  const reason = new DOMException("fixture-abort", "AbortError");
  fetch.mock.mockImplementation(async (_url: URL, options: RequestInit) => {
    controller.abort(reason);
    options.signal?.throwIfAborted();
    throw new Error("expected abort");
  });
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, controller.signal), error => error === reason);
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
  await assert.rejects(requestDreamCompletion({ ...config, requestTimeoutMs: 5 }, instructions, prompt, t.signal),
    error => error instanceof DOMException && error.name === "TimeoutError" && isRetryableDreamingError(error));
  assert.equal(fetch.mock.callCount(), 1);
});

test("两种 Provider 均传递显式推理强度，不同时设置温度", async t => {
  const efforts = ["none", "low", "medium", "high", "xhigh"] as const;
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.temperature, undefined);
    seen.push(body.reasoning_effort);
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] });
  });
  for (const provider of ["openai", "openai-compatible"] as const) {
    for (const reasoningEffort of efforts) {
      await requestDreamCompletion({ ...config, provider, model: "gpt-6.1-terra", reasoningEffort }, instructions, prompt, t.signal);
    }
  }
  assert.deepEqual(seen, [...efforts, ...efforts]);
});

test("OpenAI 推理档位按模型能力映射，兼容性警告不记录请求或模型标识", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const seen: (string | undefined)[] = [];
  t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    seen.push(body.reasoning_effort);
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] });
  });
  const cases = [
    { model: "gpt-6-astra", reasoningEffort: "none" },
    { model: "gpt-4.1-mini", reasoningEffort: "high" },
    { model: "gpt-4.1-mini-2025-04-14", reasoningEffort: "high" },
    { model: "gpt-6.1-terra", reasoningEffort: "high" },
  ] as const;
  for (const item of cases) {
    await requestDreamCompletion({ ...config, ...item }, instructions, "fixture-private-body", t.signal);
  }
  assert.deepEqual(seen, ["low", undefined, undefined, "high"]);
  const logged = warnings.mock.calls.map(call => call.arguments.join(" ")).join("\n");
  assert.match(logged, /none.*low/);
  assert.match(logged, /high.*不支持/);
  assert.doesNotMatch(logged, /fixture-private-body|gpt-/);
});

test("永久模型配置错误分类明确，单次输入和未知错误不暂停其他任务", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null));
  const cases = [
    { status: 400, code: "unsupported_value", param: "reasoning_effort", expected: true },
    { status: 400, code: "unsupported_parameter", param: "reasoning_effort", expected: true },
    { status: 400, code: "model_not_found", expected: true },
    { status: 400, code: "context_length_exceeded", param: "max_tokens", expected: false },
    { status: 400, code: "content_policy_violation", expected: false },
    { status: 400, code: "unsupported_parameter", param: "messages", expected: false },
    { status: 403, code: "content_policy_violation", expected: false },
    { status: 422, param: "reasoning_effort", expected: true },
    { status: 400, expected: false },
    { status: 401, expected: true },
    { status: 403, expected: true },
    { status: 404, expected: true },
    { status: 422, code: "unsupported_parameter", param: "max_completion_tokens", expected: true },
    { status: 422, expected: false },
    { status: 429, expected: false },
    { status: 503, expected: false },
  ];
  for (const { status, code, param, expected } of cases) {
    fetch.mock.mockImplementation(async () => Response.json({
      error: { code, param, message: "fixture-private-error-content" },
    }, { status }));
    await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), error =>
      error instanceof Error && runner.isDreamingConfigurationError(error) === expected &&
      !String(error).includes("fixture-private-error-content") &&
      !JSON.stringify(error).includes("fixture-private-error-content") && error.cause === undefined);
  }
  fetch.mock.mockImplementation(async () => new Response("x".repeat(4096 + 1), { status: 400 }));
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), error =>
    !runner.isDreamingConfigurationError(error));
  delete process.env[config.apiKeyEnv];
  await assert.rejects(requestDreamCompletion(config, instructions, prompt, t.signal), runner.isDreamingConfigurationError);
  assert.equal(fetch.mock.callCount(), cases.length + 1);
});

test("仅 Responses 模型明确拒绝，未知型号别名交给 SDK 适配", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: URL, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    assert.equal(body.reasoning_effort, "high");
    return Response.json({ choices: [{ index: 0, message: { content: JSON.stringify(answer) }, finish_reason: "stop" }] });
  });
  await assert.rejects(requestDreamCompletion({ ...config, model: "gpt-5-pro" }, instructions, prompt, t.signal),
    error => runner.isDreamingConfigurationError(error) && String(error).includes("Chat Completions"));
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await requestDreamCompletion({ ...config, model: "proxy-alias", reasoningEffort: "high" },
    instructions, prompt, t.signal), answer);
  assert.equal(fetch.mock.callCount(), 1);
});
