import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { runPaTurn, type PaTurnOptions } from "./runtime.ts";
import { PA_MIN_CONTEXT_TOKENS } from "./config.ts";
import { boundPaToolResult, paContextBudget } from "./context.ts";

type Call = { id: string; name: string; arguments: string };
const call = (id: string, name: string, args: unknown): Call => ({ id, name, arguments: JSON.stringify(args) });

function events(calls: Call[] = [], finish = calls.length ? "tool_calls" : "stop", text = "已完成查询") {
  return [
    { choices: [{ index: 0, delta: { role: "assistant", ...(calls.length ? {
      tool_calls: calls.map((tool, index) => ({ index, id: tool.id, type: "function",
        function: { name: tool.name, arguments: tool.arguments } })),
    } : { content: text }) }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { choices: [], usage: { prompt_tokens: 19, completion_tokens: 6, total_tokens: 25 } },
  ];
}

async function withEndpoint(run: (options: PaTurnOptions, requests: any[]) => Promise<void>,
  replies: (() => Promise<unknown[]> | unknown[] | number)[]) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const reply = await replies[requests.length - 1]?.();
    if (typeof reply === "number") {
      res.writeHead(reply, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ error: { message: "PRIVATE_RAW_PROVIDER_ERROR" } }));
      return;
    }
    if (!reply) {
      res.writeHead(500); res.end(); return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of reply) {
      res.write("data: " + JSON.stringify({ id: "completion", object: "chat.completion.chunk", created: 1, model: "local", ...(event as object) }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    await run({
      config: { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, model: "local", maxContextTokens: 5_120 },
      apiKey: "test-private-key",
      text: "查询进度",
      context: {},
      beforeRequest: () => {},
      beforeTool: () => {},
      query: () => ({ ok: true }),
      propose: () => ({ draftId: "draft-1" }),
    }, requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("Pi 实际端点请求及用量，声明工具但无派发", async () => {
  let sends = 0;
  await withEndpoint(async (options, requests) => {
    options.beforeRequest = () => { sends++; };
    const result = await runPaTurn(options);
    assert.equal(result.text, "已完成查询");
    assert.deepEqual(result.usage, { inputTokens: 19, outputTokens: 6 });
    assert.equal(result.proposal, false);
    assert.equal(sends, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].store ?? false, false);
    assert.equal(requests[0].prompt_cache_key, undefined);
    assert.equal(requests[0].reasoning_effort, undefined);
    assert.equal(requests[0].max_completion_tokens ?? requests[0].max_tokens, 2048);
    assert(!requests[0].tools.some((tool: any) => tool.function.name === "dispatch"));
  }, [() => events()]);
});

test("OpenAI Terra 声明工具时显式关闭推理", async t => {
  const transport = t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(String(input), "https://api.openai.com/v1/chat/completions");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.reasoning_effort, "none");
    assert(body.tools.length > 0);
    const stream = events().map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
    return new Response(stream + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const result = await runPaTurn({
    config: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra" },
    apiKey: "test-private-key",
    text: "查询进度",
    context: {},
    beforeRequest: () => {},
    beforeTool: () => {},
    query: () => assert.fail("不应执行查询"),
    propose: () => assert.fail("不应生成提案"),
  });
  assert.equal(result.text, "已完成查询");
  assert.equal(transport.mock.callCount(), 1);
});

test("OpenAI Terra 开启推理且声明工具时走 Responses API，透传强度与输出上限且不泄露思考正文", async t => {
  const responsesEvents = [
    { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    { type: "response.output_item.added", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } },
    { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "PRIVATE_REASONING_SUMMARY" },
    { type: "response.output_item.done", output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [{ type: "summary_text", text: "PRIVATE_REASONING_SUMMARY" }], encrypted_content: "enc_1" } },
    { type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", content: [] } },
    { type: "response.output_text.delta", output_index: 1, delta: "已完成深度核对" },
    { type: "response.output_item.done", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "已完成深度核对" }] } },
    { type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 120, output_tokens: 45, total_tokens: 165 } } },
  ];
  const transport = t.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(String(input), "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "gpt-6.1-terra");
    assert.equal(body.store, false);
    assert.equal(body.max_output_tokens, 16384);
    assert.equal(body.reasoning?.effort, "high");
    assert.deepEqual(body.include, ["reasoning.encrypted_content"]);
    assert(body.tools.length > 0);
    const stream = responsesEvents.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  const result = await runPaTurn({
    config: {
      provider: "openai",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6.1-terra",
      reasoningEffort: "high",
      maxOutputTokens: 16384,
      requestTimeoutMs: 180000,
    },
    apiKey: "sk-test-private-key",
    text: "核对进度",
    context: {},
    beforeRequest: () => {},
    beforeTool: () => {},
    query: () => assert.fail("不应执行查询"),
    propose: () => assert.fail("不应生成提案"),
  });
  assert.equal(result.text, "已完成深度核对");
  assert.doesNotMatch(result.text, /PRIVATE_REASONING_SUMMARY/);
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 45 });
  assert.equal(transport.mock.callCount(), 1);
});

test("OpenAI-compatible 模型按配置透传 reasoning_effort 与提高后的 max_completion_tokens", async () => {
  for (const effort of ["none", "high", "xhigh"] as const) {
    await withEndpoint(async (options, requests) => {
      options.config = { ...options.config, reasoningEffort: effort, maxOutputTokens: 16384, requestTimeoutMs: 180000 };
      const result = await runPaTurn(options);
      assert.equal(result.text, "已完成查询");
      assert.equal(requests[0].reasoning_effort, effort);
      assert.equal(requests[0].max_completion_tokens ?? requests[0].max_tokens, 16384);
    }, [() => events()]);
  }
});

test("直接调用 PA 时超限配置与读取配置采用相同默认值", async () => {
  await withEndpoint(async (options, requests) => {
    options.config = { ...options.config, maxOutputTokens: 65_537, maxSteps: 17 };
    await assert.rejects(runPaTurn(options), /PA 推理或上下文预算已耗尽/);
    assert.equal(requests.length, 4);
    assert.equal(requests[0].max_completion_tokens ?? requests[0].max_tokens, 2048);
  }, Array.from({ length: 5 }, (_, index) => () => events([call("id" + index, "getTask", { taskId: "task-" + index })])));
});

const openAiOptions = (): PaTurnOptions => ({
  config: { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-6.1-terra", reasoningEffort: "high" },
  apiKey: "sk-test-private-key",
  text: "核对进度",
  context: {},
  beforeRequest: () => {},
  beforeTool: () => {},
  query: (_name, args) => ({ taskId: args.taskId }),
  propose: () => assert.fail("不应生成提案"),
});

test("已知不支持推理的模型省略关闭参数，显式请求不支持的推理档位时发送前拒绝", async t => {
  const requests: any[] = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const stream = events().map(event => "data: " + JSON.stringify(event) + "\n\n").join("");
    return new Response(stream + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  });
  for (const model of ["gpt-4o", "gpt-4.1", "gpt-4.1-2025-04-14"]) {
    for (const reasoningEffort of [undefined, "none"] as const) {
      const options = openAiOptions();
      options.config = { ...options.config, model, reasoningEffort };
      await runPaTurn(options);
      assert.equal(requests.at(-1).reasoning_effort, undefined);
    }
  }
  for (const [model, reasoningEffort] of [["gpt-4o", "high"], ["gpt-5", "xhigh"]] as const) {
    const options = openAiOptions();
    options.config = { ...options.config, model, reasoningEffort };
    await assert.rejects(runPaTurn(options), /不支持.*推理/);
  }
  assert.equal(requests.length, 6);
  const options = openAiOptions();
  options.config = { ...options.config, model: "gpt-5.2", reasoningEffort: "xhigh" };
  await runPaTurn(options);
  assert.equal(requests.at(-1).reasoning_effort, "xhigh");
});

function mockResponses(t: TestContext, rounds: { call_id?: string | null; id: string }[][],
  change?: (events: any[]) => void) {
  const requests: any[] = [];
  t.mock.method(globalThis, "fetch", async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const calls = rounds[requests.length - 1] ?? [];
    const items = calls.length ? calls.map((ids, index) => ({
      ...ids, type: "function_call", name: "getTask", arguments: JSON.stringify({ taskId: "task-" + index }),
    })) : [{ type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text: "已核对" }] }];
    const output = items.flatMap((item, output_index) => [
      { type: "response.output_item.added", output_index, item },
      { type: "response.output_item.done", output_index, item },
    ]);
    const frames = [...output, { type: "response.completed", response: { id: "resp_1", status: "completed", output: items } }]
      .map(frame => structuredClone(frame));
    change?.(frames);
    const stream = frames
      .map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    return new Response(stream, { headers: { "content-type": "text/event-stream" } });
  });
  return requests;
}

test("Responses 流中工具身份变化或终态不一致时整批零执行", async t => {
  for (const [name, change] of Object.entries({
    "结束时重复 ID": (frames: any[]) => {
      frames[3].item.call_id = frames[4].response.output[1].call_id = "call_1";
    },
    "草稿被替换": (frames: any[]) => {
      frames[2].item.name = "proposeDispatch";
      frames[3].item.arguments = JSON.stringify({ kind: "project", projectId: "p", tool: "codex", instruction: "检查" });
    },
    "工具类型变化": (frames: any[]) => { frames[3].item.type = "custom_tool_call"; },
    "条目 ID 变化": (frames: any[]) => { frames[3].item.id = "fc_new"; },
    "缺少起始事件": (frames: any[]) => { frames.splice(2, 1); },
    "缺少结束事件": (frames: any[]) => { frames.splice(3, 1); },
    "终态重复 ID": (frames: any[]) => { frames[4].response.output[1].call_id = "call_1"; },
    "终态漏项": (frames: any[]) => { frames[4].response.output.pop(); },
    "终态多项": (frames: any[]) => { frames[4].response.output.push(frames[4].response.output[0]); },
  })) await t.test(name, async t => {
    const requests = mockResponses(t, [[{ call_id: "call_1", id: "fc_1" }, { call_id: "call_2", id: "fc_2" }]], change);
    const options = openAiOptions();
    let effects = 0;
    options.query = options.propose = () => { effects++; return {}; };
    await assert.rejects(runPaTurn(options), /PA/);
    assert.equal(effects, 0);
    assert.equal(requests.length, 1);
  });
});

test("Responses 低于 16 token 时发送前拒绝，合法调用按原始 ID 及顺序回放", async t => {
  const requests = mockResponses(t, [[{ call_id: "call_1", id: "fc_1" }, { call_id: "call_2", id: "fc_2" }]]);
  const options = openAiOptions();
  options.config.maxOutputTokens = 15;
  await assert.rejects(runPaTurn(options), /至少.*16/);
  assert.equal(requests.length, 0);
  options.config.maxOutputTokens = 16;
  const result = await runPaTurn(options);
  assert.equal(result.text, "已核对");
  assert.equal(result.toolCount, 2);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_output_tokens, 16);
  const replay = requests[1].input.filter((item: any) => item.type === "function_call");
  assert.deepEqual(replay.map((item: any) => [item.call_id, item.id]), [["call_1", "fc_1"], ["call_2", "fc_2"]]);
  const results = requests[1].input.filter((item: any) => item.type === "function_call_output");
  assert.deepEqual(results.map((item: any) => [item.call_id, JSON.parse(item.output).taskId]),
    [["call_1", "task-0"], ["call_2", "task-1"]]);
});

test("Responses 预检拒绝空缺、非法或重复的原始调用 ID，跨轮重复也不执行整批", async t => {
  const first = { call_id: "call_1", id: "fc_1" };
  const duplicate = { call_id: "call_1", id: "fc_2" };
  for (const call_id of [undefined, null, "", " ", "call_2|extra", "call_1"]) {
    await t.test(String(call_id), async t => {
      const requests = mockResponses(t, [[first, { call_id, id: "fc_2" }]]);
      const options = openAiOptions();
      let effects = 0;
      options.query = () => { effects++; return {}; };
      await assert.rejects(runPaTurn(options), /PA 工具调用 ID/);
      assert.equal(effects, 0);
      assert.equal(requests.length, 1);
    });
  }
  await t.test("跨轮", async t => {
    const requests = mockResponses(t, [[first], [{ call_id: "call_2", id: "fc_3" }, duplicate]]);
    const options = openAiOptions();
    let effects = 0;
    options.query = () => { effects++; return {}; };
    await assert.rejects(runPaTurn(options), /PA 工具调用 ID/);
    assert.equal(effects, 1);
    assert.equal(requests.length, 2);
  });
});

test("Responses 部分查询失败时展示安全的原始调用 ID，隐藏内部 ID 和不安全字符", async t => {
  const requests = mockResponses(t, [[{ call_id: "call_ok", id: "fc_1" }, { call_id: "call_bad", id: "fc_2" },
    { call_id: "private:raw", id: "fc_3" }]]);
  const options = openAiOptions();
  options.query = (_name, args) => {
    if (args.taskId === "task-1") throw new Error("private");
    return { ok: true };
  };
  await assert.rejects(runPaTurn(options), (error: Error) => {
    assert.match(error.message, /成功查询 call_ok/);
    assert.match(error.message, /失败调用 call_bad/);
    assert.doesNotMatch(error.message, /fc_|private/);
    return true;
  });
  assert.equal(requests.length, 1);
});

test("整批原始调用预检，非法、未知、参数截断、多提案、重复 ID 全部零执行和零续轮", async t => {
  const good = call("one", "getTask", { taskId: "task-1" });
  const draft = (id: string) => call(id, "proposeDispatch", {
    kind: "assistant", projectId: "@windrose-assistant", tool: "codex", instruction: "整理行程",
  });
  const cases = [
    { name: "后项缺参数", calls: [good, call("two", "getResult", { taskId: "task-1" })] },
    { name: "后项未知", calls: [good, call("two", "unknown", {})] },
    { name: "后项 JSON 未闭合", calls: [good, { id: "two", name: "getResult", arguments: '{"taskId":' }] },
    { name: "全部调用未进入前置钩子", calls: [call("one", "unknown", {}), call("two", "getResult", {})] },
    { name: "类型错误不做隐式转换", calls: [good, call("two", "listTasks", { limit: "1" })] },
    { name: "多草稿", calls: [draft("one"), draft("two")] },
    { name: "重复 ID", calls: [good, call("one", "listTasks", {})] },
    { name: "生成截断", calls: [good, draft("two")], stop: "length" },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    let effects = 0;
    await withEndpoint(async (options, requests) => {
      options.query = options.propose = () => { effects++; return { ok: true }; };
      await assert.rejects(runPaTurn(options), /PA/);
      assert.equal(effects, 0);
      assert.equal(requests.length, 1);
    }, [() => events(item.calls, item.stop)]);
  });
});

test("整批持久剩余额度与任一项权限预检，均在第一项执行前生效", async t => {
  for (const kind of ["local-budget", "host-budget", "permission"]) await t.test(kind, async () => {
    let effects = 0;
    await withEndpoint(async (options, requests) => {
      options.query = () => { effects++; return {}; };
      if (kind === "local-budget") options.toolLimit = 1;
      if (kind === "host-budget") options.beforeBatch = calls => { assert.equal(calls.length, 2); throw Error("budget"); };
      if (kind === "permission") options.beforeTool = (name, _args, phase) => {
        if (name === "getTask" && phase === "preflight") throw Error("denied");
      };
      await assert.rejects(runPaTurn(options), /PA/);
      assert.equal(effects, 0);
      assert.equal(requests.length, 1);
    }, [() => events([call("one", "listTasks", {}), call("two", "getTask", { taskId: "x" })])]);
  });
});

test("乱序查询结果按原调用 ID 顺序回填，中文结果裁剪且保留引用", async () => {
  const done: string[] = [];
  await withEndpoint(async (options, requests) => {
    options.query = async (_name, args) => {
      const id = String(args.taskId);
      if (id === "slow") await new Promise(resolve => setTimeout(resolve, 30));
      done.push(id);
      return { reference: "ref-" + id, sections: ["report"], version: 1, summary: "大正文\n".repeat(5000) };
    };
    const result = await runPaTurn(options);
    assert.deepEqual(done, ["fast", "slow"]);
    assert.equal(result.requestCount, 2);
    assert.equal(result.toolCount, 2);
    assert.deepEqual(result.usage, { inputTokens: 38, outputTokens: 12 });
    const tools = requests[1].messages.filter((m: any) => m.role === "tool");
    assert.deepEqual(tools.map((m: any) => m.tool_call_id), ["one", "two"]);
    for (const [i, item] of tools.entries()) {
      assert(Buffer.byteLength(item.content) <= 1280);
      assert(!item.content.includes("\ufffd"));
      assert.equal(JSON.parse(item.content).reference, "ref-" + (i === 0 ? "slow" : "fast"));
      assert.equal(JSON.parse(item.content).truncated, true);
    }
  }, [() => events([call("one", "getTask", { taskId: "slow" }), call("two", "getTask", { taskId: "fast" })]),
    () => events()]);
});

test("查询失败阻止末尾草稿，草稿成功后不追加模型请求", async t => {
  for (const failed of [true, false]) await t.test(String(failed), async () => {
    const actions: string[] = [];
    await withEndpoint(async (options, requests) => {
      options.query = () => { actions.push("query"); if (failed) throw Error("secret"); return {}; };
      options.propose = () => { actions.push("proposal"); return { draftId: "d" }; };
      if (failed) {
        await assert.rejects(runPaTurn(options), /PA 查询失败/);
        assert.deepEqual(actions, ["query"]);
      } else {
        const result = await runPaTurn(options);
        assert.equal(result.proposal, true);
        assert.deepEqual(actions, ["query", "proposal"]);
      }
      assert.equal(requests.length, 1);
    }, [() => events([call("one", "listTasks", {}), call("two", "proposeDispatch", {
      kind: "assistant", projectId: "@windrose-assistant", tool: "codex", instruction: "整理行程",
    })])]);
  });
});

test("派发执行前再次授权，取消后的模型迟到不执行，端点失败不重试或泄露错误", async t => {
  await t.test("执行前撤权", async () => {
    let effects = 0;
    await withEndpoint(async (options, requests) => {
      options.beforeTool = (_name, _args, phase) => { if (phase === "execute") throw Error("secret"); };
      options.query = () => { effects++; return {}; };
      await assert.rejects(runPaTurn(options), /PA 工具执行前领取或授权已失效/);
      assert.equal(effects, 0);
      assert.equal(requests.length, 1);
    }, [() => events([call("one", "listTasks", {})])]);
  });
  await t.test("发送前撤权", async () => {
    await withEndpoint(async (options, requests) => {
      options.beforeRequest = () => { throw Error("secret"); };
      await assert.rejects(runPaTurn(options), /PA 请求预算、领取或授权已失效/);
      assert.equal(requests.length, 0);
    }, [() => events()]);
  });
  await t.test("取消", async () => {
    const controller = new AbortController();
    let effects = 0;
    await withEndpoint(async options => {
      options.signal = controller.signal;
      options.query = () => { effects++; return {}; };
      await assert.rejects(runPaTurn(options), /PA 已取消或超时/);
      assert.equal(effects, 0);
    }, [async () => { controller.abort(); return events([call("one", "listTasks", {})]); }]);
  });
  await t.test("HTTP 429", async () => {
    await withEndpoint(async (options, requests) => {
      await assert.rejects(runPaTurn(options), error => error instanceof Error &&
        /PA/.test(error.message) && !error.message.includes("PRIVATE_RAW_PROVIDER_ERROR"));
      assert.equal(requests.length, 1);
    }, [() => 429]);
  });
});

test("超长的引用不截断、不伪造，返回明确预算不足", () => {
  const result = boundPaToolResult({ summary: "大正文".repeat(5000), reference: "r".repeat(5000) }, 4096);
  assert.equal(result.budgetExhausted, true);
  assert.deepEqual(JSON.parse(result.text), { status: "budget_exhausted" });
});

test("多字节证据分页按实际送达内容推进，预算不够则明确失败", () => {
  const body = ('中😀"\\\n').repeat(650);
  let cursor = 0;
  let delivered = "";
  while (cursor < body.length) {
    const end = Math.min(body.length, cursor + 650);
    const safeEnd = /[\uD800-\uDBFF]/.test(body[end - 1]) ? end - 1 : end;
    const bounded = boundPaToolResult({
      reference: "r", version: "v", section: "first", cursor: String(cursor),
      text: body.slice(cursor, safeEnd), truncated: safeEnd < body.length,
      nextCursor: safeEnd < body.length ? String(safeEnd) : undefined,
    }, 360);
    assert.equal(bounded.budgetExhausted, false);
    assert(bounded.bytes <= 360);
    const page = JSON.parse(bounded.text);
    assert.equal(page.cursor, String(cursor));
    assert.equal(page.text, body.slice(cursor, cursor + page.text.length));
    assert(page.text.length > 0);
    delivered += page.text;
    cursor += page.text.length;
    assert.equal(page.nextCursor, cursor < body.length ? String(cursor) : undefined);
  }
  assert.equal(delivered, body);
  const exhausted = boundPaToolResult({ reference: "r", section: "first", cursor: "0", text: "中", version: "v" }, 45);
  assert.equal(exhausted.budgetExhausted, true);
});

test("部分查询失败显示具体调用及已返回引用，末尾提案不保存", async () => {
  const reference = 'a'.repeat(64);
  await withEndpoint(async (options, requests) => {
    options.query = (_name, args) => {
      if (args.taskId === "failure") throw new Error("PRIVATE_PROVIDER_DETAIL");
      return { reference, summary: "PRIVATE_RESULT_BODY" };
    };
    let proposed = false;
    options.propose = () => { proposed = true; return {}; };
    await assert.rejects(runPaTurn(options), (error: unknown) => {
      assert(error instanceof Error);
      assert.match(error.message, /成功查询 query_ok/);
      assert(error.message.includes(reference));
      assert.match(error.message, /失败调用 query_failure/);
      assert.doesNotMatch(error.message, /PRIVATE_PROVIDER_DETAIL|PRIVATE_RESULT_BODY/);
      return true;
    });
    assert.equal(proposed, false);
    assert.equal(requests.length, 1);
  }, [() => events([
    call("query_ok", "getTask", { taskId: "ok" }),
    call("query_failure", "getTask", { taskId: "failure" }),
    call("proposal", "proposeDispatch", { kind: "project", projectId: "p", tool: "codex", instruction: "检查" }),
  ])]);
});

test("Pi 出站选段按裁剪后的游标连续回读 UTF8 与 JSON 转义字符", async () => {
  const body = "\u0000".repeat(150) + "定位😀原文" + "文".repeat(30);
  let delivered = "";
  let requestsSeen: any[] = [];
  await withEndpoint(async (options, requests) => {
    requestsSeen = requests;
    options.query = (_name, args) => {
      const start = Number(args.cursor);
      const end = Math.min(start + 160, body.length);
      return {
        reference: "a".repeat(64), section: "first", cursor: String(start), version: "v".repeat(64),
        source: { taskId: "t".repeat(36), assignmentId: "a".repeat(36), resultId: "r".repeat(36) },
        sections: ["first"], truncated: end < body.length, text: body.slice(start, end),
        nextCursor: end < body.length ? String(end) : undefined,
      };
    };
    const result = await runPaTurn(options);
    assert.equal(result.requestCount, 3);
    assert.equal(delivered, body);
  }, [
    () => events([call("first", "readResultSection", { reference: "a".repeat(64), section: "first", cursor: "0" })]),
    () => {
      const first = JSON.parse(requestsSeen[1].messages.at(-1).content);
      assert(first.text.length < 160);
      assert.equal(first.nextCursor, String(first.text.length));
      delivered += first.text;
      return events([call("next", "readResultSection", { reference: "a".repeat(64), section: "first", cursor: first.nextCursor })]);
    },
    () => {
      const second = JSON.parse(requestsSeen[2].messages.at(-1).content);
      assert.equal(second.cursor, String(delivered.length));
      assert.equal(second.nextCursor, undefined);
      delivered += second.text;
      return events();
    },
  ]);
});

test("列表裁剪保留完整项目，游标指向实际送达的最后一项", () => {
  const items = Array.from({ length: 8 }, (_, index) => ({
    id: String(index),
    title: ('中😀"\\\n').repeat(45),
    assignments: Array.from({ length: 8 }, (_, n) => ({ id: String(n), state: "queued" })),
  }));
  const value = boundPaToolResult({ items, nextCursor: "7" }, 2200);
  assert.equal(value.budgetExhausted, false);
  const page = JSON.parse(value.text);
  assert(page.items.length > 0 && page.items.length < items.length);
  assert.deepEqual(page.items, items.slice(0, page.items.length));
  assert.equal(page.nextCursor, page.items.at(-1).id);
  assert(value.bytes <= 2200);
  const noRoom = boundPaToolResult({ items, nextCursor: "7" }, 100);
  assert.equal(noRoom.budgetExhausted, true);
  const finalPage = boundPaToolResult({ items }, 2200);
  assert.equal(JSON.parse(finalPage.text).nextCursor, JSON.parse(finalPage.text).items.at(-1).id);
});

test("重复相同查询即使调用 ID 不同也在无进展时终止", async () => {
  let queries = 0;
  await withEndpoint(async (options, requests) => {
    options.query = () => { queries++; return { items: [{ id: "same" }] }; };
    await assert.rejects(runPaTurn(options), /重复查询没有取得新进展/);
    assert.equal(queries, 2);
    assert.equal(requests.length, 2);
  }, [
    () => events([call("first", "listTasks", {})]),
    () => events([call("second", "listTasks", {})]),
  ]);
});

test("输入和工具结果上限随 maxContextTokens 变化，最小档位仍能完成查询", async () => {
  for (const [maxContextTokens, resultBytes] of [[5_120, 1_280], [10_240, 2_560]]) {
    await withEndpoint(async (options, requests) => {
      options.config.maxContextTokens = maxContextTokens;
      options.context = {};
      options.query = () => ({ reference: "r", summary: "x".repeat(20_000) });
      options.text = "x".repeat(maxContextTokens);
      await assert.rejects(runPaTurn(options), /超出上下文预算/);
      assert.equal(requests.length, 0);
      options.text = "x".repeat(maxContextTokens - 200);
      assert.equal((await runPaTurn(options)).toolCount, 1);
      options.text = "查询";
      await runPaTurn(options);
      for (const request of requests) assert.equal(request.max_completion_tokens ?? request.max_tokens, 2048);
      const size = Buffer.byteLength(requests[3].messages.at(-1).content);
      assert(size <= resultBytes && size > resultBytes / 2, String(size));
    }, [1, 2].flatMap(() => [() => events([call("one", "getTask", { taskId: "t" })]), () => events()]));
  }
});

test("配置允许的最小档位能装下带 24 条引用的摘要选段", () => {
  const budget = paContextBudget({ maxContextTokens: PA_MIN_CONTEXT_TOKENS });
  const references = Array.from({ length: 24 }, (_, index) => String(index).padStart(64, "a"));
  const result = boundPaToolResult({ reference: "summary:" + "e".repeat(101), version: "v".repeat(64), section: "summary",
    cursor: "0", text: "长".repeat(budget.pageChars), references, originalSources: references }, budget.toolResultBytes);
  assert.equal(result.budgetExhausted, false);
  assert.ok(JSON.parse(result.text).text.length > 0);
});
