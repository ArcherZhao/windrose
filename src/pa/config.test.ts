import assert from "node:assert/strict";
import test from "node:test";
import { paTurnBudgetMs, readPaConfig } from "./config.ts";

test("personalAgent 默认按 openai-compatible 解析，未填地址时不就绪", () => {
  const config = readPaConfig({ enabled: true, model: "local" });
  assert.equal(config.provider, "openai-compatible");
  assert.equal(config.baseUrl, "");
  assert.equal(config.apiKeyEnv, "WINDROSE_PA_API_KEY");
});

test("personalAgent 的 openai provider 与 memory.dreaming 规则一致", () => {
  const official = readPaConfig({ enabled: true, provider: "openai", model: "gpt-x", apiKeyEnv: "WINDROSE_DREAM_API_KEY" });
  assert.equal(official.provider, "openai");
  assert.equal(official.baseUrl, "https://api.openai.com/v1");
  assert.equal(official.apiKeyEnv, "WINDROSE_DREAM_API_KEY");

  assert.equal(readPaConfig({ provider: "openai", model: "gpt-x" }).apiKeyEnv, "WINDROSE_PA_API_KEY");
  assert.equal(
    readPaConfig({ provider: "openai", model: "gpt-x", baseUrl: "https://api.openai.com/v1/" }).baseUrl,
    "https://api.openai.com/v1",
  );
  assert.throws(() => readPaConfig({ enabled: true, provider: "openai" }), /须显式填写 model/);
  assert.throws(() => readPaConfig({ enabled: true, provider: "openai", model: "  " }), /须显式填写 model/);
  assert.throws(
    () => readPaConfig({ provider: "openai", model: "gpt-x", baseUrl: "https://proxy.example.com/v1" }),
    /须显式填写 apiKeyEnv/,
  );
  assert.throws(
    () => readPaConfig({ provider: "openai", model: "gpt-x", baseUrl: "https://proxy.example.com/v1", apiKeyEnv: null as never }),
    /须显式填写 apiKeyEnv/,
  );
  assert.equal(
    readPaConfig({ provider: "openai", model: "gpt-x", baseUrl: "https://proxy.example.com/v1", apiKeyEnv: "PROXY_KEY" }).baseUrl,
    "https://proxy.example.com/v1",
  );
});

test("personalAgent 拒绝未知 provider 和不安全地址", () => {
  assert.throws(() => readPaConfig({ provider: "anthropic" as never }), /必须是 openai 或 openai-compatible/);
  assert.throws(() => readPaConfig({ baseUrl: "http://model.example.com/v1" }), /模型地址和协议/);
  assert.throws(() => readPaConfig({ baseUrl: "not a url" }), /模型地址和协议/);
  assert.equal(readPaConfig({ baseUrl: "http://127.0.0.1:11434/v1" }).baseUrl, "http://127.0.0.1:11434/v1");
});

test("personalAgent.organize 默认关闭，校验项目列表和扫描间隔", () => {
  assert.deepEqual(readPaConfig({}).organize, { enabled: false, projectIds: [], intervalMinutes: 30 });
  assert.deepEqual(readPaConfig({ organize: { enabled: true, projectIds: ["a", "a", "b"], intervalMinutes: 60 } }).organize,
    { enabled: true, projectIds: ["a", "b"], intervalMinutes: 60 });
  assert.throws(() => readPaConfig({ organize: [] as never }), /organize 必须是对象/);
  assert.throws(() => readPaConfig({ organize: { projectIds: "a" } as never }), /projectIds/);
  assert.throws(() => readPaConfig({ organize: { intervalMinutes: 1 } }), /intervalMinutes/);
  assert.throws(() => readPaConfig({ organize: { auto: true } as never }), /未知配置项/);
});

test("personalAgent 支持 reasoningEffort 与提高后的超时、输出和步数上限", () => {
  const defaults = readPaConfig({});
  assert.equal(defaults.reasoningEffort, undefined);
  assert.equal(defaults.requestTimeoutMs, 30_000);
  assert.equal(defaults.maxSteps, 8);
  assert.equal(defaults.maxOutputTokens, 2048);
  assert.equal(readPaConfig({ maxSteps: 1 }).maxSteps, 2);
  assert.equal(paTurnBudgetMs(defaults), 240_000);

  for (const effort of ["none", "low", "medium", "high", "xhigh"] as const) {
    assert.equal(readPaConfig({ reasoningEffort: effort }).reasoningEffort, effort);
  }
  assert.throws(() => readPaConfig({ reasoningEffort: "ultra" as never }), /reasoningEffort/);

  const raised = readPaConfig({
    provider: "openai",
    model: "gpt-6.1-terra",
    reasoningEffort: "high",
    requestTimeoutMs: 180_000,
    maxOutputTokens: 16_384,
    maxSteps: 12,
  });
  assert.equal(raised.reasoningEffort, "high");
  assert.equal(raised.requestTimeoutMs, 180_000);
  assert.equal(raised.maxOutputTokens, 16_384);
  assert.equal(raised.maxSteps, 12);
  assert.equal(paTurnBudgetMs({ requestTimeoutMs: 180_000, maxSteps: 4 }), 720_000);
  assert.equal(paTurnBudgetMs({ requestTimeoutMs: 1_800_000, maxSteps: 16 }), 1_800_000);

  const overLimit = readPaConfig({ requestTimeoutMs: 1_800_001, maxOutputTokens: 65_537, maxSteps: 17 });
  assert.equal(overLimit.requestTimeoutMs, 30_000);
  assert.equal(overLimit.maxOutputTokens, 2048);
  assert.equal(overLimit.maxSteps, 8);
});

test("personalAgent.maxContextTokens 默认 128K，超出范围时报错而不是放大到默认值", () => {
  assert.equal(readPaConfig({}).maxContextTokens, 131_072);
  assert.equal(readPaConfig({ maxContextTokens: 16_384 }).maxContextTokens, 16_384);
  for (const value of [0, 5_120, 16_383, 1_000_001, 16_384.5, "16384", null]) {
    assert.throws(() => readPaConfig({ maxContextTokens: value as never }), /maxContextTokens 必须是/);
  }
});
