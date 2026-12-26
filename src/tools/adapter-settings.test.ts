import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { type ActiveTurnHandle, type AvailableCommandSummary, type ResumeFailureDiagnostic, type SessionCompactionSummary, type SessionNoticeSummary } from "./adapter.ts";
import type { ToolApproval } from "./approval.ts";
import type { ToolTelemetry } from "./telemetry.ts";
import { listToolSessions, options, readToolHandshake, readToolSettings, runTool } from "./adapter.test-fixture.ts";

function settingsTool(mode: "native" | "refused" | "hermes" | "hermes-deferred" | "telemetry" | "legacy" | "private-settings", log?: string) {
  const script = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [, mode, log] = process.argv;
    const isHermes = mode.startsWith("hermes");
    let model = mode === "private-settings" ? "sk-secret-fixture" : "quick";
    let reasoning = "low";
    let fast = "off";
    const choices = values => values.map(value => ({ value, name: value }));
    const config = () => [
      { id: "provider_model", name:"Model", category: "model", type: "select", currentValue: model,
        options: [{ group: "provider", name: "Provider", options: choices(["quick", "think"]) }] },
      { id: "thinking", name:"Thinking", category: "thought_level", type: "select", currentValue: reasoning,
        options: choices(model === "quick" ? ["low"] : ["high", "max"]) },
      ...(mode === "telemetry" || mode === "speed-resets-effort" ? [
        { id:"fast-mode", name:"Speed", type:"select", currentValue:fast, options:choices(["off","fast","ultrafast"]) },
        { id:"mode", name:"权限", type:"select", currentValue:"normal", options:choices(["normal","full"]) },
      ] : []),
    ];
    const setup = () => isHermes || mode === "legacy" ? { models: { currentModelId:"demo:" + model,
      availableModels:[
        { modelId:"demo:quick", name:isHermes ? "Demo Provider · quick" : "quick" },
        { modelId:"demo:think", name:isHermes ? "Demo Provider · think" : "think" },
        ...(isHermes ? [{ modelId:"custom:local:qwen3:32b", name:"qwen3:32b" }] : []),
      ],
    } } : {configOptions:config()};
    let sessionId = "fresh";
    const send = message => console.log(JSON.stringify({jsonrpc:"2.0",...message}));
    const message = text => send({method:"session/update",params:{
      sessionId, update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}},
    }});
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      const reply = result => send({id,result});
      if (log) appendFileSync(log, method + " " + (params?.value ?? params?.prompt?.[0]?.text ?? "") + "\n");
      if (method === "initialize") reply({
        protocolVersion:1, agentInfo:isHermes ? {name:"hermes-agent",version:"0.22.3"}
          : mode === "telemetry" ? {name:"@agentclientprotocol/codex-acp",version:"2.18.0"} : undefined,
        agentCapabilities:{sessionCapabilities:{list:{},resume:{},close:{}}},
      });
      if (method === "session/new") reply({sessionId,...setup()});
      if (method === "session/close") reply({});
      if (method === "session/list") reply({sessions:[{sessionId:"selected",cwd:process.cwd()}]});
      if (method === "session/resume") {
        sessionId = params.sessionId;
        model = "think";
        reasoning = isHermes ? "none" : "high";
        reply(setup());
      }
      if (method === "session/set_config_option") {
        if (mode !== "refused") {
          if (params.configId === "provider_model") {
            model = params.value;
            reasoning = model === "quick" ? "low" : "high";
          } else if (params.configId === "fast-mode") {
            fast = params.value;
            if (mode === "speed-resets-effort") reasoning = "high";
          }
          else reasoning = params.value;
        }
        message("配置确认，不属于正文");
        reply({configOptions:config()});
      }
      if (method === "session/set_model") {
        if (mode !== "hermes-deferred") model = params.modelId.split(":")[1];
        message("模型确认，不属于正文");
        reply({});
      }
      if (method === "session/prompt") {
        const input = params.prompt[0].text;
        if (mode === "telemetry") {
          const update = value => send({method:"session/update",params:{sessionId,update:value}});
          update({sessionUpdate:"usage_update",used:800,size:4000});
          update({sessionUpdate:"usage_update",used:125,size:4000,cost:{amount:0.02,currency:"USD"}});
          update({sessionUpdate:"tool_call",toolCallId:"id1",title:"状态测试",status:"completed"});
          message(fast);
          reply({stopReason:"end_turn",usage:{inputTokens:100,outputTokens:25,totalTokens:125,
            cachedReadTokens:80,thoughtTokens:3,private:"SECRET"}});
          continue;
        }
        switch (input) {
          case "/model":
            message("Current model: " + model + "\nProvider: demo\n");
            break;
          case "/reasoning":
            message("**Effort:** " + String.fromCharCode(96) + (reasoning === "none" ? "none (disabled)" : reasoning) + String.fromCharCode(96) +
              " /reasoning <none|minimal|low|medium|high|xhigh|max|ultra|reset|show|hide>");
            break;
          case "/reasoning high":
            reasoning = "high";
            message("Reasoning effort set to " + String.fromCharCode(96) + reasoning + String.fromCharCode(96) + " (session only)");
            break;
          default: message(model + "/" + reasoning + " " + sessionId);
        }
        reply({stopReason:"end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, mode, log ?? ""] };
}

test("读取分组模型和模型对应的推理强度，关闭空会话且不发送任务", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-settings-check-"));
  try {
    const log = join(directory, "calls");
    const tool = settingsTool("native", log);
    const catalog = await readToolSettings(tool, { ...options, modelId: "think" });
    assert.deepEqual(catalog, {
      model: { currentValue: "think", choices: [
        { value: "quick", label: "quick · Provider" }, { value: "think", label: "think · Provider" },
      ] },
      reasoning: { currentValue: "high", choices: [{ value: "high", label: "high" }, { value: "max", label: "max" }] },
      extras: [],
    });
    assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"), [
      "initialize ", "session/new ", "session/set_config_option think", "session/close",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("DeepSeek 模型探测隔离会话存储并保留原有启动参数", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-dsh-settings-"));
  try {
    const bin = join(directory, "lib", "bin.js");
    const storage = join(directory, "sessions");
    const log = join(directory, "launch");
    mkdirSync(dirname(bin));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh", type: "module", bin: { dsh: "lib/bin.js" },
    }));
    const script = String.raw`#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const legacy = process.env.DSH_FIXTURE_STORAGE;
const patchIndex = args.lastIndexOf("--patch");
const patch = patchIndex > 1 ? args[patchIndex + 1] : undefined;
const store = patch ? JSON.parse(readFileSync(patch, "utf8").match(/^    root: (.*)$/m)[1]) : legacy;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
  const session = join(store, "probe");
  if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{},close:{}}}});
  if (method === "session/new") {
    writeFileSync(process.env.DSH_FIXTURE_LOG, JSON.stringify({args,store,patch,cwd:params.cwd}));
    mkdirSync(store, {recursive:true});
    writeFileSync(session, params.cwd);
    reply({sessionId:"probe",configOptions:[{id:"model",category:"model",name:"Model",type:"select",
      currentValue:"demo",options:[{value:"demo",name:"Demo"}]}]});
  }
  if (method === "session/list") reply({sessions:existsSync(session) ? [{sessionId:"probe",cwd:readFileSync(session,"utf8")}] : []});
  if (method === "session/close") reply({});
}
`;
    writeFileSync(bin, script, { mode: 0o755 });
    const tool = {
      acpVersion: 1 as const, command: bin,
      args: ["acp", "--patch", "existing.yml", "--", "inner-option"],
      env: { DSH_FIXTURE_STORAGE: storage, DSH_FIXTURE_LOG: log },
    };
    // macOS may spend several seconds checking the freshly created executable.
    const probeOptions = { ...options, cwd: directory, timeoutMs: 5000 };
    const settings = await readToolSettings(tool, probeOptions);
    assert.equal(settings.model?.currentValue, "demo");
    assert.deepEqual((await listToolSessions(tool, probeOptions)).sessions, []);
    const call = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(call.cwd, realpathSync(directory));
    assert.deepEqual(call.args, ["acp", "--patch", "existing.yml", "--patch", call.patch, "--", "inner-option"]);
    assert.equal(existsSync(dirname(call.store)), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("额外会话选择只暴露允许项，实际应用后采集轮次用量和上下文", async () => {
  const tool = settingsTool("telemetry");
  const { extras } = await readToolSettings(tool, options);
  assert.deepEqual(extras, [{
    id: "fast-mode", label: "速度档", currentValue: "off",
    choices: [{ value: "off", label: "off" }, { value: "fast", label: "fast" }, { value: "ultrafast", label: "ultrafast" }],
  }]);
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { sessionOptions: { "fast-mode": "fast" } },
    onTelemetry: sample => { telemetry = sample; },
  }), { text: "fast", sessionId: "fresh" });
  assert.ok(telemetry);
  const { firstOutputMs, ...usage } = telemetry;
  assert.ok(firstOutputMs !== undefined && firstOutputMs >= 0);
  assert.deepEqual(usage, {
    context: { used: 125, size: 4000 },
    cost: { amount: 0.02, currency: "USD", scope: "session" },
    toolCalls: 1, tokenScope: "turn",
    tokens: { inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 80, thoughtTokens: 3 },
    sessionSettings: { modelId: "quick", reasoningEffort: "low", fastMode: "fast", source: "ACP" },
  });
  // Legacy "on" value smoothly normalizes to "fast" when the catalog exposes off/fast/ultrafast.
  let legacyTelemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { composerSettings: true, modelId: "quick", reasoningEffort: "low", sessionOptions: { "fast-mode": "on" } },
    onTelemetry: sample => { legacyTelemetry = sample; },
  }), { text: "fast", sessionId: "fresh" });
  assert.equal(legacyTelemetry?.sessionSettings?.fastMode, "fast");
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { sessionOptions: { "fast-mode": "ultrafast" } },
  }), { text: "ultrafast", sessionId: "fresh" });
  await assert.rejects(runTool(tool, {
    ...options, settings: { sessionOptions: { mode: "full" } },
  }), /所选会话选项在当前工具中不可用/);
});

test("按模型后强度的顺序配置新会话，省略选项时沿用恢复的设置", async () => {
  const tool = settingsTool("native");
  const settings = { modelId: "think", reasoningEffort: "max" };
  assert.deepEqual(await runTool(tool, { ...options, settings }), { text: "think/max fresh", sessionId: "fresh" });
  const resume = { sessionId: "selected", requireListed: true };
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, { ...options, resume, onTelemetry: sample => { telemetry = sample; } }),
    { text: "think/high selected", sessionId: "selected" });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "think", reasoningEffort: "high", source: "ACP" });
  assert.deepEqual(await runTool(tool, { ...options, resume, settings: { reasoningEffort: "max" } }),
    { text: "think/max selected", sessionId: "selected" });
});

test("未知模型、不适用的强度或未确认的写入都不会投递任务正文", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-settings-rejected-"));
  try {
    const log = join(directory, "calls");
    await assert.rejects(runTool(settingsTool("native", log), {
      ...options, settings: { modelId: "unlisted" },
    }), /所选模型在当前工具会话中不可用/);
    await assert.rejects(runTool(settingsTool("native", log), {
      ...options, settings: { modelId: "think", reasoningEffort: "low" },
    }), /所选推理强度在当前会话模型中不可用/);
    await assert.rejects(runTool(settingsTool("refused", log), {
      ...options, settings: { modelId: "think" },
    }), /工具未确认已应用选项/);
    assert.doesNotMatch(readFileSync(log, "utf8"), /session\/prompt/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Hermes 同会话模型与推理控制不进入任务结果", async () => {
  const tool = settingsTool("hermes");
  const catalog = await readToolSettings(tool, options);
  assert.deepEqual(catalog.model, { currentValue: "demo:quick", choices: [
    { value: "demo:quick", label: "quick · Demo Provider" },
    { value: "demo:think", label: "think · Demo Provider" },
    { value: "custom:local:qwen3:32b", label: "qwen3:32b" },
  ] });
  assert.equal(catalog.reasoning?.currentValue, "low");
  assert.ok(catalog.reasoning?.choices.some(choice => choice.value === "high"));
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options, settings: { modelId: "demo:think", reasoningEffort: "high" },
    onTelemetry: sample => { telemetry = sample; },
  }), { text: "think/high fresh", sessionId: "fresh" });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "demo:think", reasoningEffort: "high", source: "ACP" });
  assert.deepEqual(await runTool(tool, {
    ...options, resume: { sessionId: "selected", requireListed: true }, settings: { reasoningEffort: "high" },
  }), { text: "think/high selected", sessionId: "selected" });
  await assert.rejects(runTool(tool, {
    ...options, settings: { reasoningEffort: "high --global" },
  }), /所选推理强度在当前会话模型中不可用/);
  await assert.rejects(runTool(settingsTool("hermes-deferred"), {
    ...options, settings: { modelId: "demo:think" },
  }), /Hermes 未确认已应用所选模型/);
});

test("输入框派发在最后一次写入后核对具体选项，并在真正发送时报告快照", async t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-composer-settings-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "calls");
  const settings = { composerSettings: true as const, modelId: "think", reasoningEffort: "max",
    sessionOptions: { "fast-mode": "fast" } };
  const sent: (ToolTelemetry["sessionSettings"] | undefined)[] = [];
  await assert.rejects(runTool(settingsTool("speed-resets-effort", log), {
    ...options, settings, onPromptSent: applied => sent.push(applied),
  }), /推理强度/);
  await assert.rejects(runTool(settingsTool("legacy", log), {
    ...options, settings: { composerSettings: true, modelId: "demo:think" },
  }), /模型/);
  assert.doesNotMatch(readFileSync(log, "utf8"), /session\/prompt/);
  assert.deepEqual(sent, []);
  await runTool(settingsTool("speed-resets-effort"), {
    ...options, settings: { ...settings, reasoningEffort: "high" }, onPromptSent: applied => sent.push(applied),
  });
  await runTool(settingsTool("native"), {
    ...options, settings: { composerSettings: true }, onPromptSent: applied => sent.push(applied),
  });
  assert.deepEqual(sent, [
    { source: "ACP", modelId: "think", reasoningEffort: "high", fastMode: "fast" },
    { source: "ACP", modelId: "quick", reasoningEffort: "low" },
  ]);
});

test("旧版接口未确认的模型切换和疑似凭据的设置不会被记录", async () => {
  let telemetry: ToolTelemetry | undefined;
  const onTelemetry = (sample: ToolTelemetry) => { telemetry = sample; };
  await runTool(settingsTool("legacy"), { ...options, onTelemetry });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "demo:quick", source: "ACP" });
  await runTool(settingsTool("legacy"), { ...options, onTelemetry, settings: { modelId: "demo:think" } });
  assert.equal(telemetry?.sessionSettings, undefined);
  await runTool(settingsTool("private-settings"), { ...options, onTelemetry });
  assert.deepEqual(telemetry?.sessionSettings, { reasoningEffort: "low", source: "ACP" });
});

test("session/options 预检默认模型与已有会话时不建空会话，指定非默认模型保留切模型路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-session-options-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "m-default";
      let reasoning = "medium";
      const optionsFor = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "m-default", name: "Default" }, { value: "m-deep", name: "Deep" }] },
        { id: "reasoning_effort", name: "Reasoning", category: "thought_level", type: "select", currentValue: reasoning,
          options: (model === "m-deep" ? ["high", "xhigh"] : ["low", "medium"]).map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {}, close: {} } },
        });
        else if (method === "session/options") {
          if (params.sessionId === "existing-s") model = "m-deep";
          reply({ configOptions: optionsFor() });
        } else if (method === "session/new") {
          reply({ sessionId: "probe-s", configOptions: optionsFor() });
        } else if (method === "session/set_config_option") {
          if (params.configId === "model") {
            model = params.value;
            reasoning = model === "m-deep" ? "high" : "medium";
          }
          reply({ configOptions: optionsFor() });
        } else if (method === "session/close") {
          reply({});
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };

    // 1. Default model preflight uses session/options without session/new or session/close.
    const defaultCatalog = await readToolSettings(tool, options);
    assert.equal(defaultCatalog.model?.currentValue, "m-default");
    assert.deepEqual(defaultCatalog.reasoning?.choices.map(c => c.value), ["low", "medium"]);
    const firstCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(firstCalls.map(c => c.method), ["initialize", "session/options"]);
    assert.equal(firstCalls[1].params.sessionId, undefined);

    // 2. Existing sessionId preflight passes sessionId to session/options.
    writeFileSync(log, "");
    const sessionCatalog = await readToolSettings(tool, { ...options, sessionId: "existing-s" });
    assert.equal(sessionCatalog.model?.currentValue, "m-deep");
    assert.deepEqual(sessionCatalog.reasoning?.choices.map(c => c.value), ["high", "xhigh"]);
    const secondCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(secondCalls.map(c => c.method), ["initialize", "session/options"]);
    assert.equal(secondCalls[1].params.sessionId, "existing-s");

    // 3. Explicit non-default modelId keeps session/new + set_config_option + session/close.
    writeFileSync(log, "");
    const deepCatalog = await readToolSettings(tool, { ...options, modelId: "m-deep" });
    assert.equal(deepCatalog.model?.currentValue, "m-deep");
    assert.deepEqual(deepCatalog.reasoning?.choices.map(c => c.value), ["high", "xhigh"]);
    const thirdCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(thirdCalls.map(c => c.method), ["initialize", "session/new", "session/set_config_option", "session/close"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("初始 configOptions 按依赖顺序提交并跳过冗余写入，静默忽略时阻止发送 prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-initial-config-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log, behavior] = process.argv;
      let model = "m1", reasoning = "low", fast = "off", mode = "agent";
      const config = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
        { id: "reasoning_effort", name: "Reasoning", category: "thought_level", type: "select", currentValue: reasoning,
          options: (model === "m2" ? ["high", "xhigh"] : ["low"]).map(v => ({ value: v, name: v })) },
        { id: "fast-mode", name: "Speed", type: "select", currentValue: fast,
          options: ["off", "fast", "ultrafast"].map(v => ({ value: v, name: v })) },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
          options: ["read-only", "workspace-write", "agent", "agent-full-access"].map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {} } },
        });
        else if (method === "session/new") {
          if (behavior === "apply" && Array.isArray(params.configOptions)) {
            for (const item of params.configOptions) {
              if (item.configId === "model") { model = item.value; reasoning = model === "m2" ? "high" : "low"; }
              if (item.configId === "reasoning_effort") reasoning = item.value;
              if (item.configId === "fast-mode") fast = item.value;
              if (item.configId === "mode") mode = item.value;
            }
          }
          reply({ sessionId: "s-init", configOptions: config() });
        } else if (method === "session/set_config_option") {
          // In "silent-ignore" mode, reject/ignore changes without raising RPC error.
          reply({ configOptions: config() });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "s-init",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [model, reasoning, fast, mode].join("/") } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;

    // 1. Accepted initial configOptions: zero set_config_option calls needed, exact dependency order verified.
    let telemetry: ToolTelemetry | undefined;
    const applyTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "apply"] };
    const result = await runTool(applyTool, {
      ...options,
      settings: {
        modelId: "m2", reasoningEffort: "xhigh",
        sessionOptions: { "fast-mode": "fast", mode: "workspace-write" },
      },
      onTelemetry: sample => { telemetry = sample; },
    });
    assert.deepEqual(result, { text: "m2/xhigh/fast/workspace-write", sessionId: "s-init" });
    assert.equal(telemetry?.sessionSettings?.mode, "workspace-write");
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.method), ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(calls[1].params.configOptions, [
      { configId: "model", value: "m2" },
      { configId: "reasoning_effort", value: "xhigh" },
      { configId: "fast-mode", value: "fast" },
      { configId: "mode", value: "workspace-write" },
    ]);

    // 2. Silently ignored initial configOptions: blocks immediately WITHOUT serial set_config_option fallback or session/prompt.
    writeFileSync(log, "");
    const ignoreTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "silent-ignore"] };
    await assert.rejects(runTool(ignoreTool, {
      ...options,
      settings: { modelId: "m2", reasoningEffort: "xhigh" },
    }), /工具未确认初始模型配置，已阻止发送任务/);
    const ignoredCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(ignoredCalls.map(c => c.method), ["initialize", "session/new"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readToolHandshake 读取 ACP auth/status 与 quota/status（含标准 auth/status_update 推送）并区分部分池耗尽与整户耗尽", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") {
        reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: {
            auth: { status: {} },
            quota: {},
            sessionCapabilities: { options: {}, list: {}, resume: {}, fork: {} },
          },
        });
      } else if (method === "quota/status") {
        reply({
          pools: [
            {
              poolId: "codex", label: "订阅额度", state: "exhausted",
              meters: [
                { meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-01-01T05:00:00.000Z" },
                { meterId: "primary", label: "周窗口", usedPercent: 100, status: "exceeded", window: "P7D", resetsAt: "2099-01-02T03:04:05.000Z" },
              ],
            },
            {
              poolId: "credits", label: "Credits", state: "available",
              meters: [{ meterId: "balance", remaining: 12.5, unit: "USD" }],
            },
          ],
        });
      } else if (method === "auth/status") {
        reply({ state: "unknown" });
        setTimeout(() => {
          send({
            method: "auth/status_update",
            params: {
              state: "authenticated",
              accounts: [
                { label: "ChatGPT Pro", description: "OAuth", active: true },
                { label: "sk-secret-must-drop", active: true },
              ],
            },
          });
        }, 40);
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true });
  assert.equal(handshake.sessionOptions, true);
  assert.equal(handshake.authStatus, true);
  assert.equal(handshake.quotaStatus, true);
  // Credits pool is still available -> partialQuotaExhausted (not whole-account quotaExhausted),
  // and within the exhausted pool the LATEST exceeded meter reset time wins.
  assert.deepEqual(handshake.accountSummary, {
    authState: "authenticated",
    quotaExhausted: false,
    partialQuotaExhausted: true,
    quotaResetsAt: "2099-01-02T03:04:05.000Z",
    quotaRemainingSummary: "5小时窗口剩余 0% · 周窗口剩余 0% · Credits剩余 12.5 USD",
  });
  const authSection = handshake.accountSections?.find(s => s.title === "ACP 认证状态");
  const quotaSection = handshake.accountSections?.find(s => s.title === "ACP 账户额度");
  assert.ok(authSection && quotaSection);
  assert.ok(authSection.metrics.some(m => m.label === "登录状态" && m.value === "已认证"));
  assert.ok(authSection.metrics.some(m => m.label === "当前账户" && m.value === "ChatGPT Pro（OAuth）"));
  assert.ok(!JSON.stringify(authSection).includes("sk-secret-must-drop"));
  assert.ok(quotaSection.metrics.some(m => m.label === "订阅额度 · 状态" && m.value === "已用尽"));
  assert.ok(quotaSection.metrics.some(m => m.label === "Credits · balance剩余" && m.value === "12.5 USD"));
});

test("派发遇到 ACP -32003 额度用尽和 -32000 未认证错误时返回准确诊断与重置时间", async () => {
  const makeErrorTool = (code: number, data?: unknown) => ({
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
        else if (method === "session/new") send({ id, result: { sessionId: "s1" } });
        else send({ id, error: { code: ${code}, message: "raw provider detail", ...( ${JSON.stringify(data ?? null)} ? { data: ${JSON.stringify(data ?? null)} } : {}) } });
      }
    `],
  });

  await assert.rejects(runTool(makeErrorTool(-32003, { poolId: "codex", resetsAt: "2099-05-06T07:08:09Z" }), options),
    /账户额度已用尽，预计重置时间 2099-05-06T07:08:09\.000Z/);
  await assert.rejects(runTool(makeErrorTool(-32000), options), /需要身份认证/);

  const diagnostics: ResumeFailureDiagnostic[] = [];
  await assert.rejects(runTool(makeErrorTool(-32003, { poolId: "codex" }), {
    ...options,
    resume: { sessionId: "s1", requireListed: false },
    onResumeFailure: diagnostic => diagnostics.push(diagnostic),
  }), /账户额度已用尽/);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].kind, "quota_exceeded");
  assert.equal(diagnostics[0].rpcCode, -32003);
});

test("受控模式切换按工具白名单过滤高危与 plan 模式，并支持 session/set_mode 回退路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-mode-switch-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log, variant] = process.argv;
      let currentMode = variant === "codex" ? "agent-full-access" : "default";
      const agentName = variant === "codex" ? "@agentclientprotocol/codex-acp"
        : variant === "claude-modes-only" ? "@agentclientprotocol/claude-agent-acp"
        : "Antigravity ACP Server";
      const codexModes = ["read-only", "workspace-write", "agent", "agent-full-access"];
      const claudeModes = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
      const agyModes = ["default", "accept-edits", "auto", "plan"];
      const modeIds = variant === "codex" ? codexModes : variant === "claude-modes-only" ? claudeModes : agyModes;
      const setup = () => variant === "claude-modes-only"
        ? { modes: { currentModeId: currentMode, availableModes: modeIds.map(id => ({ id, name: id })) } }
        : { configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode,
            options: modeIds.map(v => ({ value: v, name: v })) }] };
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: agentName, version: "1.0.0" },
          agentCapabilities: { sessionCapabilities: { close: {} } } });
        else if (method === "session/new") reply({ sessionId: "m-s", ...setup() });
        else if (method === "session/close") reply({});
        else if (method === "session/set_config_option") {
          currentMode = params.value;
          reply({ configOptions: setup().configOptions });
        } else if (method === "session/set_mode") {
          currentMode = params.modeId;
          reply({});
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "m-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mode:" + currentMode } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;

    // 1. Codex exposes only safe modes (excludes agent-full-access) and rejects agent-full-access & plan.
    const codexTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "codex"] };
    const codexCatalog = await readToolSettings(codexTool, options);
    const codexModeExtra = codexCatalog.extras.find(e => e.id === "mode");
    assert.deepEqual(codexModeExtra?.choices.map(c => c.value), ["read-only", "workspace-write", "agent"]);
    await assert.rejects(runTool(codexTool, { ...options, settings: { sessionOptions: { mode: "agent-full-access" } } }),
      /所选会话选项在当前工具中不可用/);
    await assert.rejects(runTool(codexTool, { ...options, settings: { sessionOptions: { mode: "plan" } } }),
      /所选会话选项在当前工具中不可用/);

    // 2. Claude without category:"mode" configOption falls back to session/set_mode, gates plan behind allowPlanMode, and excludes bypassPermissions.
    writeFileSync(log, "");
    const claudeTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "claude-modes-only"] };
    const claudeCatalogNoApproval = await readToolSettings(claudeTool, options);
    assert.deepEqual(claudeCatalogNoApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "acceptEdits", "auto"]);
    await assert.rejects(runTool(claudeTool, { ...options, settings: { sessionOptions: { mode: "plan" } } }),
      /所选会话选项在当前工具中不可用/);
    const claudeCatalogWithApproval = await readToolSettings(claudeTool, { ...options, allowPlanMode: true });
    assert.deepEqual(claudeCatalogWithApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "acceptEdits", "plan", "auto"]);
    let telemetry: ToolTelemetry | undefined;
    writeFileSync(log, "");
    const claudeRes = await runTool(claudeTool, {
      ...options, settings: { sessionOptions: { mode: "acceptEdits" } },
      onTelemetry: sample => { telemetry = sample; },
    });
    assert.equal(claudeRes.text, "mode:acceptEdits");
    assert.equal(telemetry?.sessionSettings?.mode, "acceptEdits");
    const claudeCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(claudeCalls.some(c => c.method === "session/set_mode" && c.params.modeId === "acceptEdits"));
    await assert.rejects(runTool(claudeTool, { ...options, settings: { sessionOptions: { mode: "bypassPermissions" } } }),
      /所选会话选项在当前工具中不可用/);

    // 3. Antigravity gates plan behind allowPlanMode as well.
    const agyTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "antigravity"] };
    const agyCatalogNoApproval = await readToolSettings(agyTool, options);
    assert.deepEqual(agyCatalogNoApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "accept-edits", "auto"]);
    const agyCatalogWithApproval = await readToolSettings(agyTool, { ...options, allowPlanMode: true });
    assert.deepEqual(agyCatalogWithApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "accept-edits", "auto", "plan"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("按需声明 notices/compaction 能力并消费思考、自动标题、命令列表、提示与压缩事件", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-observability-"));
  try {
    const capFile = join(root, "caps.json");
    const script = String.raw`
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, capFile] = process.argv;
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") {
          writeFileSync(capFile, JSON.stringify(params.clientCapabilities));
          reply({ protocolVersion: 1, agentCapabilities: {} });
        } else if (method === "session/new") {
          reply({ sessionId: "obs-s" });
        } else if (method === "session/prompt") {
          const update = u => send({ method: "session/update", params: { sessionId: "obs-s", update: u } });
          update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "内部思考" } });
          update({ sessionUpdate: "session_info_update", title: "  自动生成的标题  " });
          update({ sessionUpdate: "available_commands_update", availableCommands: [
            { name: "/compact", description: "压缩上下文" },
            { name: "review", description: "发起代码审查", input: { hint: "分支名" } },
          ] });
          update({ sessionUpdate: "notice", severity: "warning", title: "模型回退", description: "已切换备用模型" });
          update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正式答复" } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, capFile] };

    // Without onNotice/onCompaction, clientCapabilities stays empty {}.
    await runTool(tool, options);
    assert.deepEqual(JSON.parse(readFileSync(capFile, "utf8")), {});

    // With callbacks wired, clientCapabilities declares only consumed capabilities and delivers every update.
    const thoughts: string[] = [];
    const titles: string[] = [];
    let commands: AvailableCommandSummary[] = [];
    const notices: SessionNoticeSummary[] = [];
    const compactions: SessionCompactionSummary[] = [];
    const res = await runTool(tool, {
      ...options,
      onThought: chunk => thoughts.push(chunk),
      onSessionInfo: info => { if (info.title) titles.push(info.title); },
      onAvailableCommands: list => { commands = list; },
      onNotice: notice => notices.push(notice),
      onCompaction: compaction => compactions.push(compaction),
    });
    assert.equal(res.text, "正式答复");
    assert.deepEqual(JSON.parse(readFileSync(capFile, "utf8")), { session: { notices: {}, compaction: {} } });
    assert.deepEqual(thoughts, ["内部思考"]);
    assert.deepEqual(titles, ["自动生成的标题"]);
    assert.deepEqual(commands, [
      { name: "compact", description: "压缩上下文" },
      { name: "review", description: "发起代码审查", hint: "分支名" },
    ]);
    assert.deepEqual(notices, [{ severity: "warning", title: "模型回退", description: "已切换备用模型" }]);
    assert.deepEqual(compactions, [{ compactionId: "c1", status: "completed" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readToolHandshake 动态重算状态预算，auth/status 卡住不拖垮主握手与已成功额度，且优先取超限重置时间", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") {
        reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { auth: { status: {} }, quota: {}, sessionCapabilities: { resume: {} } },
        });
      } else if (method === "quota/status") {
        await delay(500);
        reply({
          pools: [{
            poolId: "codex", state: "exhausted",
            meters: [
              { meterId: "expired", usedPercent: 100, resetsAt: "2020-01-01T00:00:00.000Z" },
              { meterId: "short", usedPercent: 20, status: "ok", resetsAt: "2099-01-01T00:00:00.000Z" },
              { meterId: "weekly", usedPercent: 100, status: "exceeded", resetsAt: "2099-02-01T00:00:00.000Z" },
            ],
          }],
        });
      } else if (method === "auth/status") {
        // Stall intentionally past remaining budget.
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 1400, includeAccountStatus: true });
  assert.equal(handshake.version, "2.18.0");
  assert.equal(handshake.accountSections?.find(s => s.title === "ACP 账户额度")?.state, "available");
  assert.equal(handshake.accountSections?.find(s => s.title === "ACP 认证状态")?.state, "failed");
  assert.deepEqual(handshake.accountSummary, {
    quotaExhausted: true,
    quotaResetsAt: "2099-02-01T00:00:00.000Z",
    quotaRemainingSummary: "codex short剩余 80% · codex weekly剩余 0%",
  });
});

test("同时返回 configOptions 与 modes 时，轮次中的 current_mode_update 仍实时更新遥测模式", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") {
        reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} });
      } else if (method === "session/new") {
        reply({
          sessionId: "cm-1",
          modes: { currentModeId: "read-only", availableModes: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace" }] },
          configOptions: [{
            id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "read-only",
            options: [{ value: "read-only", name: "Read-only" }, { value: "workspace-write", name: "Workspace" }],
          }],
        });
      } else if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "cm-1", update: { sessionUpdate: "current_mode_update", currentModeId: "workspace-write" } } });
        send({ method: "session/update", params: { sessionId: "cm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const liveModes: (string | undefined)[] = [];
  let finalTelemetry: ToolTelemetry | undefined;
  await runTool(tool, {
    ...options,
    onLiveTelemetry: sample => liveModes.push(sample.sessionSettings?.mode),
    onTelemetry: sample => { finalTelemetry = sample; },
  });
  assert.deepEqual(liveModes, ["read-only", "workspace-write"]);
  assert.equal(finalTelemetry?.sessionSettings?.mode, "workspace-write");
});

test("Claude 初始推理配置使用 effort 避免串行补写，且 Codex collaboration_mode=plan 在 Phase 1 被拦截", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-claude-effort-"));
  try {
    const log = join(root, "rpc.log");
    const claudeScript = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "sonnet", effort = "medium";
      const config = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] },
        { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort,
          options: ["low", "medium", "high"].map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {} } },
        });
        else if (method === "session/new") {
          for (const item of params.configOptions ?? []) {
            if (item.configId === "model") model = item.value;
            if (item.configId === "effort") effort = item.value;
          }
          reply({ sessionId: "c-s", configOptions: config() });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "c-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: model + "/" + effort } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const claudeTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", claudeScript, log] };
    const result = await runTool(claudeTool, { ...options, settings: { modelId: "opus", reasoningEffort: "high" } });
    assert.deepEqual(result, { text: "opus/high", sessionId: "c-s" });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.method), ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(calls[1].params.configOptions, [
      { configId: "model", value: "opus" },
      { configId: "effort", value: "high" },
    ]);

    // Codex collaboration_mode unlocks plan in Phase 2 while rejecting unknown values.
    const codexScript = String.raw`
      import { createInterface } from "node:readline";
      let collab = "default";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        const cfg = () => [{ id: "collaboration_mode", name: "Collaboration", category: "collaboration_mode", type: "select",
          currentValue: collab, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] }];
        if (method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { sessionCapabilities: { options: {}, close: {} } } });
        else if (method === "session/options") reply({ configOptions: cfg() });
        else if (method === "session/new") {
          collab = params.configOptions?.find(c => c.configId === "collaboration_mode")?.value ?? "default";
          reply({ sessionId: "cx-s", configOptions: cfg() });
        } else if (method === "session/close") reply({});
        else if (method === "session/prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "collab:" + collab } } } }));
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const codexTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", codexScript] };
    const catalogNoApproval = await readToolSettings(codexTool, options);
    assert.deepEqual(catalogNoApproval.extras.find(e => e.id === "collaboration_mode")?.choices.map(c => c.value), ["default"]);
    await assert.rejects(runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "plan" } },
    }), /所选会话选项在当前工具中不可用/);
    const catalogWithApproval = await readToolSettings(codexTool, { ...options, allowPlanMode: true });
    assert.deepEqual(catalogWithApproval.extras.find(e => e.id === "collaboration_mode")?.choices.map(c => c.value), ["default", "plan"]);
    // Legal collaboration_mode=default succeeds always; collaboration_mode=plan succeeds only when approval is active.
    const okCollab = await runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "default" } },
    });
    assert.equal(okCollab.text, "collab:default");
    const okPlan = await runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "plan" } },
      onApproval: async () => ({ outcome: "cancelled" }),
    });
    assert.equal(okPlan.text, "collab:plan");
    await assert.rejects(runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "bypass" } },
      onApproval: async () => ({ outcome: "cancelled" }),
    }), /所选会话选项在当前工具中不可用/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("建会阶段发出的 available_commands_update 与 session_info_update 不会在 attachSession 前丢失，且不混入建会期正文", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (method === "session/new") {
        // Emit commands, title, and a setup-time message BEFORE replying to session/new!
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "压缩" }] } } });
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "session_info_update", title: "建会期标题" } } });
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "不应混入正文" } } } });
        reply({ sessionId: "early-s" });
      } else if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "本轮答复" } } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const titles: string[] = [];
  let commands: AvailableCommandSummary[] = [];
  const res = await runTool(tool, {
    ...options,
    onSessionInfo: info => { if (info.title) titles.push(info.title); },
    onAvailableCommands: list => { commands = list; },
  });
  assert.equal(res.text, "本轮答复");
  assert.deepEqual(titles, ["建会期标题"]);
  assert.deepEqual(commands, [{ name: "compact", description: "压缩" }]);
});

test("/compact 仅返回压缩完成与摘要流（无正文）时正常交付，且运行期消费 quota/status_update", async () => {
  const makeCompactTool = (withSummary: boolean) => ({
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
        else if (method === "session/new") reply({ sessionId: "cmp-s" });
        else if (method === "session/prompt") {
          send({ method: "quota/status_update", params: {
            pools: [{ poolId: "claude", state: "exhausted",
              meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2099-03-01T00:00:00.000Z" }] }],
          } });
          send({ method: "session/update", params: { sessionId: "cmp-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" } } });
          if (${JSON.stringify(withSummary)}) {
            send({ method: "session/update", params: { sessionId: "cmp-s",
              update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "压缩摘要：" } } } });
            send({ method: "session/update", params: { sessionId: "cmp-s",
              update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "保留关键结论" } } } });
          }
          send({ method: "session/update", params: { sessionId: "cmp-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `],
  });

  const observedCompactions: SessionCompactionSummary[] = [];
  let observedQuotaPools = 0;
  const withSum = await runTool(makeCompactTool(true), {
    ...options,
    prompt: "/compact",
    onCompaction: item => observedCompactions.push(item),
    onQuotaStatusUpdate: status => { observedQuotaPools = status.pools.length; },
  });
  assert.equal(withSum.text, "压缩摘要：保留关键结论");
  assert.equal(observedQuotaPools, 1);
  assert.equal(observedCompactions.at(-1)?.summary, "压缩摘要：保留关键结论");

  const withoutSum = await runTool(makeCompactTool(false), {
    ...options,
    prompt: "/compact",
    onCompaction: () => {},
  });
  assert.equal(withoutSum.text, "已完成上下文压缩。");

  // Ordinary prompt that auto-compacts with empty visible text MUST still fail (not treat compaction summary as answer).
  await assert.rejects(runTool(makeCompactTool(true), {
    ...options,
    prompt: "重构认证模块",
    onCompaction: () => {},
  }), /工具未返回可交付文字/);

  // Explicit null on compaction_update.summary / error clears previously observed values.
  const clearTool = {
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (method === "session/new") send({ id, result: { sessionId: "cl-s" } });
        else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "failed",
              summary: [{ type: "text", text: "旧摘要" }], error: "旧错误" } } });
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed",
              summary: null, error: null } } });
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ id, result: { stopReason: "end_turn" } });
        }
      }
    `],
  };
  const cleared: SessionCompactionSummary[] = [];
  await runTool(clearTool, { ...options, onCompaction: item => cleared.push(item) });
  assert.deepEqual(cleared.at(-1), { compactionId: "c1", status: "completed" });
});

test("已过期重置窗口的耗尽池不再误报账户耗尽，工具中心状态也同步为等待新窗口读数", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
      else if (method === "quota/status") reply({
        pools: [{ poolId: "codex", state: "exhausted",
          meters: [{ meterId: "5h", usedPercent: 100, remaining: 0, used: 100, limit: 100, unit: "credits", status: "exceeded", resetsAt: "2020-01-01T00:00:00.000Z" }] }],
      });
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true });
  assert.equal(handshake.accountSummary?.quotaExhausted, false);
  assert.equal(handshake.accountSummary?.quotaResetsAt, undefined);
  assert.equal(handshake.accountSummary?.quotaRemainingSummary, undefined);
  const quotaSection = handshake.accountSections?.find(section => section.title === "ACP 账户额度");
  assert.ok(quotaSection);
  assert.ok(quotaSection.metrics.some(metric => metric.label === "codex · 状态" && metric.value === "等待新窗口读数"));
  assert.ok(!quotaSection.metrics.some(metric => metric.value === "已用尽"));
  assert.ok(!quotaSection.metrics.some(metric => metric.label.endsWith("剩余") || metric.label.endsWith("用量")));

  // Multi-pool: one pool still exhausted + another pool only expired (pending reset) MUST NOT claim available pools exist.
  const multiScript = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
      else if (method === "quota/status") reply({
        pools: [
          { poolId: "active-exhausted", state: "exhausted",
            meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2099-01-01T00:00:00.000Z" }] },
          { poolId: "pending-reset", state: "exhausted",
            meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2020-01-01T00:00:00.000Z" }] },
        ],
      });
    }
  `;
  const multi = await readToolHandshake(
    { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", multiScript] },
    { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true },
  );
  assert.equal(multi.accountSummary?.quotaExhausted, true);
  assert.equal(multi.accountSummary?.partialQuotaExhausted, undefined);
});

test("readToolSettings 传入 sessionId 且命中会话当前模型时不建空会话，切换其他模型时回退到切模型路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-session-preflight-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "m-default";
      const cfg = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model,
        options: [{ value: "m-default", name: "Default" }, { value: "m-session", name: "Session" }, { value: "m-other", name: "Other" }] }];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, method + "\n");
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "initialize") reply({ protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {}, close: {} } } });
        else if (method === "session/options") {
          if (params.sessionId === "s-active") model = "m-session";
          reply({ configOptions: cfg() });
        } else if (method === "session/new") reply({ sessionId: "probe", configOptions: cfg() });
        else if (method === "session/set_config_option") { model = params.value; reply({ configOptions: cfg() }); }
        else if (method === "session/close") reply({});
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    // Matching session model returns directly from session/options without session/new.
    const same = await readToolSettings(tool, { ...options, sessionId: "s-active", modelId: "m-session" });
    assert.equal(same.model?.currentValue, "m-session");
    assert.equal(same.sessionScoped, true);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/options"]);

    // Switching to another model falls back to session/new + set_config_option + session/close.
    writeFileSync(log, "");
    const switched = await readToolSettings(tool, { ...options, sessionId: "s-active", modelId: "m-other" });
    assert.equal(switched.model?.currentValue, "m-other");
    assert.equal(switched.sessionScoped, undefined);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"),
      ["initialize", "session/options", "session/new", "session/set_config_option", "session/close"]);

    // The first probe may have yielded while the workspace changed.
    writeFileSync(log, "");
    let checks = 0;
    await assert.rejects(readToolSettings(tool, {
      ...options, sessionId: "s-active", modelId: "m-other",
      onSessionWorkspace() {
        if (++checks === 2) throw new Error("目录已变化");
      },
    }));
    assert.equal(checks, 2);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/options"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 历史 fast-mode=on 在初始 configOptions 中提前归一化为 fast，避免额外 set_config_option", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-codex-fast-norm-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, configOptions: params?.configOptions }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { sessionCapabilities: { options: {} } } } });
        else if (method === "session/new") {
          const fast = params.configOptions?.find(c => c.configId === "fast-mode")?.value ?? "off";
          send({ id, result: { sessionId: "s-fast", configOptions: [
            { id: "fast-mode", name: "Service Tier", type: "select", currentValue: fast,
              options: [{ value: "off", name: "Standard" }, { value: "fast", name: "Fast" }, { value: "flex", name: "Flex" }] },
          ] } });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "s-fast",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ id, result: { stopReason: "end_turn" } });
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    await runTool(tool, { ...options, toolId: "codex", settings: { composerSettings: true, sessionOptions: { "fast-mode": "on" } } });
    const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const sessionNew = entries.find(entry => entry.method === "session/new");
    assert.deepEqual(sessionNew?.configOptions, [{ configId: "fast-mode", value: "fast" }]);
    assert.ok(!entries.some(entry => entry.method === "session/set_config_option"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 2：握手识别 _meta.steering，运行中句柄固定携带 idleBehavior=promptRequired 并精确区分 injected / promptRequired / unknown", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    let promptId = null;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" },
          agentCapabilities: { sessionCapabilities: { resume: {} } }, _meta: { steering: { supported: true } } } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "steer-s1" } });
      } else if (method === "session/prompt") {
        promptId = id;
        send({ method: "session/update", params: { sessionId: "steer-s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "running..." } } } });
      } else if (method === "_session/steering") {
        const text = params.prompt?.[0]?.text;
        if (params._meta?.steering?.idleBehavior !== "promptRequired") {
          send({ id, error: { code: -32602, message: "missing idleBehavior" } });
          continue;
        }
        if (text === "inject-me") {
          send({ id, result: { outcome: "injected" } });
        } else if (text === "queue-me") {
          send({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
        } else if (text === "unknown-me") {
          send({ id, result: { outcome: "mystery" } });
        } else if (text === "finish-now") {
          send({ id, result: { outcome: "injected" } });
          send({ id: promptId, result: { stopReason: "end_turn" } });
        } else if (text === "finish-before-steer") {
          // Turn finishes BEFORE _session/steering responds 25ms later with promptRequired.
          send({ id: promptId, result: { stopReason: "end_turn" } });
          setTimeout(() => send({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } }), 25);
        }
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000 });
  assert.equal(handshake.steering, true);

  let activeHandle: ActiveTurnHandle | undefined;
  const ready = Promise.withResolvers<ActiveTurnHandle>();
  const runPromise = runTool(tool, {
    ...options,
    onTurnHandle: handle => {
      activeHandle = handle;
      if (handle) ready.resolve(handle);
    },
  });
  const handle = await ready.promise;
  assert.equal(handle.steeringSupported, true);
  assert.deepEqual(await handle.steer("inject-me"), { outcome: "injected" });
  assert.deepEqual(await handle.steer("queue-me"), { outcome: "promptRequired", reason: "noRunningTurn" });
  assert.equal((await handle.steer("unknown-me")).outcome, "unknown");
  assert.deepEqual(await handle.steer("finish-before-steer"), { outcome: "promptRequired", reason: "noRunningTurn" });
  const result = await runPromise;
  assert.equal(result.text, "running...");
  assert.equal(activeHandle, undefined);
});

test("Phase 2：按 optionId 精准回传计划审批、按需声明 elicitation.form 表单问答与 cursor_update 定点分叉", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-phase2-acp-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let nextClientReq = 100;
      const pending = new Map();
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const askClient = (method, params) => new Promise((resolve, reject) => {
        const id = nextClientReq++;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.method === undefined && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result);
          continue;
        }
        const { id, method, params } = msg;
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        if (method === "initialize") {
          send({ id, result: { protocolVersion: 1,
            agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
            agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, fork: {} } } } });
        } else if (method === "session/list") {
          send({ id, result: { sessions: [{ sessionId: "s-parent", cwd: process.cwd() }] } });
        } else if (method === "session/new") {
          send({ id, result: { sessionId: "s-parent" } });
        } else if (method === "session/fork") {
          send({ id, result: { sessionId: "s-forked" } });
        } else if (method === "session/prompt") {
          (async () => {
            if (params.sessionId === "s-parent") {
              const perm = await askClient("session/request_permission", {
                sessionId: "s-parent",
                toolCall: { toolCallId: "ep-1", name: "ExitPlanMode", kind: "switch_mode", status: "pending",
                  title: "Approve plan?", rawInput: { plan: "Plan body" } },
                options: [
                  { optionId: "exit-plan-bypass", name: "Bypass", kind: "allow_always" },
                  { optionId: "exit-plan-accept-edits", name: "Auto-accept edits", kind: "allow_always" },
                  { optionId: "exit-plan-default", name: "Manual", kind: "allow_once" },
                  { optionId: "reject", name: "Keep planning", kind: "reject_once" },
                ],
              });
              const form = await askClient("elicitation/create", {
                sessionId: "s-parent",
                mode: "form",
                message: "Confirm target",
                requestedSchema: {
                  type: "object",
                  properties: {
                    env: { type: "string", enum: ["dev", "staging"] },
                    dryRun: { type: "boolean" },
                  },
                  required: ["env"],
                },
              });
              const urlRes = await askClient("elicitation/create", {
                sessionId: "s-parent", mode: "url", elicitationId: "u1", url: "https://example.test", message: "Open URL",
              });
              // Incremental cursor_update:
              // 1. New cursor omitting capabilities defaults to non-forkable (canFork = false).
              // 2. Omit anchor on follow-up preserves "before".
              // 3. Capabilities revocation falls back to earlier forkable cursor.
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "before:msg-1", capabilities: { fork: {} },
                  anchor: { type: "agent_message", position: "before" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "before:msg-1", capabilities: { fork: {} } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:no-caps",
                  anchor: { type: "agent_message", position: "after" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:msg-revoked", capabilities: { fork: {} },
                  anchor: { type: "agent_message", position: "after" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:msg-revoked", capabilities: {} } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
                  text: JSON.stringify({ perm: perm.outcome, form, urlRes }) } } } });
            } else {
              send({ method: "session/update", params: { sessionId: params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "forked-ok" } } } });
            }
            send({ id, result: { stopReason: "end_turn" } });
          })();
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    const seenApprovalOptions: string[][] = [];
    const res = await runTool(tool, {
      ...options,
      toolId: "claude",
      onApproval: async approval => {
        seenApprovalOptions.push(approval.options?.map(o => o.optionId) ?? []);
        return { outcome: "selected", optionId: "exit-plan-accept-edits" };
      },
      onElicitation: async elicitation => {
        assert.equal(elicitation.message, "Confirm target");
        return { action: "accept", content: { env: "staging", dryRun: true } };
      },
      onCursor: () => {},
    });
    assert.deepEqual(seenApprovalOptions, [["exit-plan-accept-edits", "exit-plan-default", "reject"]]);
    const payload = JSON.parse(res.text);
    assert.deepEqual(payload.perm, { outcome: "selected", optionId: "exit-plan-accept-edits" });
    assert.deepEqual(payload.form, { action: "accept", content: { env: "staging", dryRun: true } });
    assert.deepEqual(payload.urlRes, { action: "cancel" });
    assert.deepEqual(res.cursor, { cursorId: "before:msg-1", position: "before" });

    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const initCall = calls.find(c => c.method === "initialize");
    assert.deepEqual(initCall.params.clientCapabilities.elicitation, { form: {} });
    assert.deepEqual(initCall.params.clientCapabilities.session?.cursors, {});

    writeFileSync(log, "");
    let createdBranch = "";
    const forked = await runTool(tool, {
      ...options,
      toolId: "claude",
      resume: { sessionId: "s-parent", requireListed: true, cursorId: "before:msg-1" },
      fork: { onRequest: () => {}, onCreated: id => { createdBranch = id; } },
    });
    assert.equal(createdBranch, "s-forked");
    assert.equal(forked.text, "forked-ok");
    const forkCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const initNoCallbacks = forkCalls.find(c => c.method === "initialize");
    assert.equal(initNoCallbacks.params.clientCapabilities.elicitation, undefined);
    assert.equal(initNoCallbacks.params.clientCapabilities.session?.cursors, undefined);
    const forkReq = forkCalls.find(c => c.method === "session/fork");
    assert.equal(forkReq.params.cursorId, "before:msg-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hermes 支持 edit_approval_policy 模式切换、current_mode_update 映射、编辑审批，且只读握手不受脱组清理子进程误伤", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-hermes-acp-"));
  const pidFile = join(root, "detached.pid");
  const envFile = join(root, "env.json");
  try {
    const script = String.raw`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, pidFile, envFile] = process.argv;
      writeFileSync(envFile, JSON.stringify({ lazy: process.env.HERMES_DISABLE_LAZY_INSTALLS ?? null }));
      // Simulate Hermes boot-time detached background housekeeping (e.g. hourly scratch prune).
      const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore" });
      bg.unref();
      writeFileSync(pidFile, String(bg.pid));
      let policy = "ask";
      let nextClientReq = 1;
      const pending = new Map();
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const askClient = (method, params) => new Promise(resolve => {
        const id = nextClientReq++;
        pending.set(id, resolve);
        send({ id, method, params });
      });
      const cfg = () => [{
        id: "edit_approval_policy", category: "mode", name: "Edits", type: "select", currentValue: policy,
        options: [
          { value: "ask", name: "Default" },
          { value: "workspace_session", name: "Accept Edits" },
          { value: "session", name: "Don't Ask" },
        ],
      }];
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.method === undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result);
          continue;
        }
        const { id, method, params } = msg;
        if (id === undefined) continue;
        if (method === "initialize") {
          send({ id, result: {
            protocolVersion: 1,
            agentInfo: { name: "hermes-agent", version: "1.0.7" },
            agentCapabilities: { sessionCapabilities: { fork: {}, list: {}, resume: {} } },
          } });
        } else if (method === "session/new") {
          send({ id, result: {
            sessionId: "hm-1",
            configOptions: cfg(),
            modes: { currentModeId: "default", availableModes: [
              { id: "default", name: "Default" },
              { id: "accept_edits", name: "Accept Edits" },
              { id: "dont_ask", name: "Don't Ask" },
            ] },
          } });
        } else if (method === "session/set_config_option") {
          if (params.configId === "edit_approval_policy") policy = params.value;
          send({ id, result: { configOptions: cfg() } });
        } else if (method === "session/prompt") {
          (async () => {
            const perm = await askClient("session/request_permission", {
              sessionId: "hm-1",
              toolCall: {
                toolCallId: "edit-approval-1", kind: "edit", status: "pending", title: "Approve edit: /tmp/a.ts",
                content: [{ type: "diff", path: "/tmp/a.ts", oldText: "old", newText: "new" }],
              },
              options: [
                { optionId: "allow_once", kind: "allow_once", name: "Allow edit" },
                { optionId: "deny", kind: "reject_once", name: "Deny" },
              ],
            });
            send({ method: "session/update", params: { sessionId: "hm-1",
              update: { sessionUpdate: "current_mode_update", currentModeId: "dont_ask" } } });
            send({ method: "session/update", params: { sessionId: "hm-1",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ policy, perm: perm.outcome }) } } } });
            send({ id, result: { stopReason: "end_turn" } });
          })();
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, pidFile, envFile] };

    // 1. Read-only handshake & tool settings succeed cleanly despite boot-time detached housekeeping process,
    //    and default HERMES_DISABLE_LAZY_INSTALLS=1 when toolId is "hermes".
    const hs = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, toolId: "hermes" });
    assert.equal(hs.agent, "hermes-agent");
    assert.equal(hs.sessionFork, true);
    assert.deepEqual(JSON.parse(readFileSync(envFile, "utf8")), { lazy: "1" });
    const detachedHandshakePid = Number(readFileSync(pidFile, "utf8"));
    try { process.kill(detachedHandshakePid, "SIGTERM"); } catch {}

    const catalog = await readToolSettings(tool, { ...options, toolId: "hermes" });
    assert.deepEqual(catalog.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["ask", "workspace_session", "session"]);
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch {}

    // 2. Real turn applies edit_approval_policy, forwards edit approval with diff location, and maps current_mode_update.
    const cleanScript = script.replace('const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore" });\n      bg.unref();\n      writeFileSync(pidFile, String(bg.pid));', "");
    const cleanTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", cleanScript, pidFile, envFile] };
    for (const [mode, policy] of [
      ["workspace_session", "workspace_session"],
      ["default", "ask"], ["accept_edits", "workspace_session"], ["dont_ask", "session"],
    ]) {
      const seenApprovals: ToolApproval[] = [];
      let finalTelemetry: ToolTelemetry | undefined;
      const res = await runTool(cleanTool, {
        ...options,
        toolId: "hermes",
        settings: { composerSettings: true, sessionOptions: { mode } },
        onApproval: async approval => {
          seenApprovals.push(approval);
          return { outcome: "selected", optionId: "allow_once" };
        },
        onTelemetry: sample => { finalTelemetry = sample; },
      });
      assert.deepEqual(JSON.parse(res.text), { policy, perm: { outcome: "selected", optionId: "allow_once" } });
      assert.deepEqual(seenApprovals[0]?.locations, ["/tmp/a.ts"]);
      assert.equal(finalTelemetry?.sessionSettings?.mode, "session");
    }
  } finally {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
});
