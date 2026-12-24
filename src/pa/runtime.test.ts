import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { runPaTurn, type PaTurnOptions } from "./runtime.ts";
import { boundPaToolResult } from "./context.ts";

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
      config: { provider: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, model: "local" },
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
      assert(Buffer.byteLength(item.content) <= 4096);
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
  const result = boundPaToolResult({ summary: "大正文".repeat(5000), reference: "r".repeat(5000) });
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
  const body = "\u0000".repeat(640) + "定位😀原文" + "文".repeat(30);
  let delivered = "";
  let requestsSeen: any[] = [];
  await withEndpoint(async (options, requests) => {
    requestsSeen = requests;
    options.query = (_name, args) => {
      const start = Number(args.cursor);
      const end = Math.min(start + 650, body.length);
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
      assert(first.text.length < 650);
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
