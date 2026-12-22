import assert from "node:assert/strict";
import test from "node:test";
import { readMemoryConfig } from "./config.ts";

const readDreaming = (dreaming?: Record<string, unknown>) => readMemoryConfig({ dreaming }, process.cwd()).dreaming;

test("Dreaming 默认关闭，兼容 Provider 为正式配置项", () => {
  const defaults = readDreaming();
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.provider, "openai-compatible");
  assert.equal(defaults.baseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(defaults.model, "qwen2.5:14b");
  assert.equal(defaults.apiKeyEnv, "WINDROSE_DREAM_API_KEY");
  assert.equal(defaults.maxOutputTokens, 8192);
  assert.equal(defaults.structuredOutput, "text");
  assert.deepEqual(readDreaming({ provider: "openai-compatible" }), defaults);
});

test("结构化输出模式显式选择，非法值在配置加载时拒绝", () => {
  for (const provider of ["openai", "openai-compatible"]) {
    for (const structuredOutput of ["text", "json_object", "json_schema"]) {
      assert.equal(readDreaming({ provider, model: "fixture-model", structuredOutput }).structuredOutput, structuredOutput);
    }
  }
  for (const structuredOutput of [null, "", "auto", "json", true]) {
    assert.throws(() => readDreaming({structuredOutput}), /structuredOutput/);
  }
});

test("OpenAI Provider 使用官方默认地址和凭据变量，并保留全项目授权", () => {
  const config = readDreaming({
    provider: "openai", model: "fixture-model", reviewProjectIds: ["*"], trajectoryTasteEnabled: true,
  });
  assert.equal(config.provider, "openai");
  assert.equal(config.baseUrl, "https://api.openai.com/v1");
  assert.equal(config.apiKeyEnv, "WINDROSE_DREAM_API_KEY");
  assert.equal(config.model, "fixture-model");
  assert.equal(config.maxOutputTokens, 16384);
  assert.deepEqual(config.reviewProjectIds, ["*"]);
  assert.equal(config.trajectoryTasteEnabled, true);
  assert.deepEqual(config.autoApproveProjectIds, []);
  assert.equal(readDreaming({
    provider: "openai", model: "fixture-model", baseUrl: "https://api.openai.com/v1/",
  }).apiKeyEnv, "WINDROSE_DREAM_API_KEY");
});

test("OpenAI Provider 自定义基础地址必须显式选择凭据变量", () => {
  for (const baseUrl of ["https://proxy.example/v1", "https://api.openai.com.example/v1", "http://api.openai.com/v1"]) {
    assert.throws(() => readDreaming({ provider: "openai", model: "fixture-model", baseUrl }), /apiKeyEnv/);
  }
  const config = readDreaming({
    provider: "openai", model: "fixture-model", baseUrl: "https://proxy.example/v1/", apiKeyEnv: "PROXY_KEY",
  });
  assert.equal(config.baseUrl, "https://proxy.example/v1");
  assert.equal(config.apiKeyEnv, "PROXY_KEY");
});

test("OpenAI Provider 要求显式模型并校验地址及凭据变量", () => {
  assert.throws(() => readDreaming({ provider: "openai" }), /model/);
  assert.throws(() => readDreaming({ provider: "openai", model: "" }), /model/);
  assert.throws(() => readDreaming({ provider: "unsupported" }), /provider/);
  assert.throws(() => readDreaming({ provider: "openai", model: "fixture-model", apiKeyEnv: "bad-var" }), /apiKeyEnv/);
  assert.throws(() => readDreaming({ provider: "openai", model: "fixture-model",
    baseUrl: "https://user:password@example.com/v1", apiKeyEnv: "PROXY_KEY" }), /baseUrl/);
});

test("模型输出 token 上限允许显式设置正安全整数", () => {
  for (const provider of ["openai", "openai-compatible"]) {
    for (const invalid of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1000"]) {
      assert.throws(() => readDreaming({ provider, model: "fixture-model", maxOutputTokens: invalid }), /maxOutputTokens/);
    }
    assert.equal(readDreaming({ provider, model: "fixture-model", maxOutputTokens: 4096 }).maxOutputTokens, 4096);
    assert.equal(readDreaming({
      provider, model: "fixture-model", maxOutputTokens: Number.MAX_SAFE_INTEGER,
    }).maxOutputTokens, Number.MAX_SAFE_INTEGER);
  }
});

test("启用 Dreaming 须显式选择 Provider，并禁止混用全项目通配符", () => {
  assert.throws(() => readDreaming({ enabled: true }), /provider/);
  assert.equal(readDreaming({ enabled: true, provider: "openai-compatible" }).enabled, true);
  assert.throws(() => readDreaming({ provider: "openai-compatible", reviewProjectIds: ["*", "a"] }), /reviewProjectIds/);
  assert.throws(() => readDreaming({ provider: "openai", model: "fixture-model", reviewProjectIds: ["a", "*"] }), /reviewProjectIds/);
  assert.deepEqual(readDreaming({ reviewProjectIds: ["*"], autoApproveProjectIds: ["a"] }).reviewProjectIds, ["*"]);
  assert.throws(() => readDreaming({ reviewProjectIds: ["*"], autoApproveProjectIds: ["*"] }), /autoApproveProjectIds/);
});

test("推理强度默认不指定，超时按毫秒校验", () => {
  assert.equal(readDreaming().reasoningEffort, undefined);
  assert.equal(readDreaming().requestTimeoutMs, 180000);
  for (const reasoningEffort of ["none", "low", "medium", "high", "xhigh"]) {
    assert.equal(readDreaming({ reasoningEffort }).reasoningEffort, reasoningEffort);
  }
  for (const value of ["", "auto", "minimal", "max", null, 1]) {
    assert.throws(() => readDreaming({ reasoningEffort: value }), /reasoningEffort/);
  }
  for (const value of [1_000, 180_000, 1_800_000]) {
    assert.equal(readDreaming({ requestTimeoutMs: value }).requestTimeoutMs, value);
  }
  for (const value of [0, 999, 1_000.5, 1_800_001, "180000"]) {
    assert.throws(() => readDreaming({ requestTimeoutMs: value }), /requestTimeoutMs/);
  }
});
