import assert from "node:assert/strict";
import test from "node:test";
import { readPaConfig } from "./config.ts";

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
