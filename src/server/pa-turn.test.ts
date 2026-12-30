import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import { ProjectCatalog } from "./project-management.ts";
import { PersonalAgent } from "./pa-service.ts";
import type { PaHost } from "./pa-dispatch.ts";
import { runClaim } from "./pa-turn.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { readPaConfig } from "../pa/config.ts";

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: unknown): Call => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
});
const draft = call("draft", "proposeDispatch", { kind: "project", projectId: "p", tool: "codex", instruction: "补测" });

async function fixture(t: TestContext, reply: (pa: PersonalAgent, request: any, count: number) =>
  Call[] | string | Promise<Call[] | string>) {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-pa-turn-"));
  const store = new Store(":memory:", false);
  const projects = new ProjectCatalog([{ id: "p", name: "Project", cwd }], store);
  const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write", acpVersion: 1 };
  const requests: any[] = [];
  const key = "WINDROSE_PA_TURN_FIXTURE_KEY";
  const old = process.env[key];
  process.env[key] = "test-key";
  let pa: PersonalAgent;
  const warnings: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const wire = JSON.parse(body);
    requests.push(wire);
    const response = await reply(pa, wire, requests.length);
    const calls = typeof response === "string" ? [] : response;
    const delta = calls.length ? { tool_calls: calls.map((call, index) => ({ index, ...call })) }
      : { content: typeof response === "string" ? response : "继续提供信息。" };
    const events = [{ choices: [{ delta: { role: "assistant", ...delta }, index: 0, finish_reason: null }] },
      { choices: [{ delta: {}, index: 0, finish_reason: calls.length ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) res.write("data: " + JSON.stringify({
      id: "x", object: "chat.completion.chunk", model: "local", created: 1, ...event,
    }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  pa = new PersonalAgent({ store, projects, requireTool: () => tool, approvalEnabled: () => false, schedule() {},
    config: { tools: [tool], timeoutMs: 1000 }, log: { warn: message => warnings.push(message) } } as PaHost, readPaConfig({
    enabled: true, provider: "openai-compatible", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: "local", apiKeyEnv: key, requestTimeoutMs: 2000, maxContextTokens: 16_384,
  }));
  t.after(async () => {
    await pa.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
    if (old === undefined) delete process.env[key]; else process.env[key] = old;
  });
  const submit = (extra: Record<string, unknown> = {}) =>
    pa.event("chat", null, "input", "帮我跟进任务结果", extra, "pending");
  const claim = () => writeTransaction(pa.db, () => pa.claim()!);
  const run = (event = claim()) => runClaim(pa, event, new AbortController().signal);
  return { pa, requests, submit, claim, run, warnings };
}

function seedTask(pa: PersonalAgent) {
  pa.run(`INSERT INTO tasks(id,project_id,objective,title,created_at,lifecycle)
    VALUES('task','p','执行检查','项目检查','2026-12-30T00:00:00Z','archived')`);
  pa.run(`INSERT INTO assignments(id,task_id,tool_id,instruction,state)
    VALUES('turn','task','codex','执行检查','succeeded')`);
  pa.run("INSERT INTO results VALUES('result','turn','归档项目已通过检查')");
}

function toolOutput(request: any, id: string) {
  const message = request.messages.find((message: any) => message.role === "tool" && message.tool_call_id === id);
  return JSON.parse(message.content);
}

test("一次性草稿和消息完成原子提交，同一领取不再生成草稿", async t => {
  const f = await fixture(t, () => [draft]);
  const id = f.submit();
  const event = f.claim();
  await f.run(event);
  const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", id)!;
  assert.equal(saved.status, "done");
  assert.equal(saved.lease, null);
  assert.equal(saved.requests, 1);
  assert.equal(saved.calls, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 0);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions WHERE status='pending' AND inputId=?", id)?.n, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 0);
  assert.deepEqual(JSON.parse(saved.usage), { inputTokens: 10, outputTokens: 4 });
  await assert.rejects(f.run(event), /领取/);
  assert.equal(f.requests.length, 1);
});

test("引用可读取未关联委托的归档结果，单个任务拒绝仍可继续", async t => {
  const f = await fixture(t, (_pa, request, count) => {
    if (count === 1) {
      const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
      assert.equal(input.authorizedContext.reference.assignmentId, "turn");
      return [call("missing", "readTask", { taskId: "missing" }),
        call("result", "readTurn", { taskId: "task", assignmentId: "turn" })];
    }
    assert.match(toolOutput(request, "missing").error, /不存在|已删除/);
    assert.equal(toolOutput(request, "result").content, "归档项目已通过检查");
    return "归档项目已通过检查";
  });
  seedTask(f.pa);
  const id = f.submit({ reference: { taskId: "task", assignmentId: "turn", projectId: "p" } });
  await f.run();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", id)?.status, "done");
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE type='answer'")?.text, "归档项目已通过检查");
  assert.equal(f.warnings.length, 1);
  assert(f.warnings[0].includes(id) && f.warnings[0].includes("readTask"));
});

test("失败消息及原因和明确引用作为后续输入，已清除消息正文不发送", async t => {
  const f = await fixture(t, (_pa, request) => {
    const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
    const context = input.authorizedContext;
    assert.deepEqual(context.conversation, [{ type: "input", text: "找结果", error: "PA 单次模型请求超时" },
      { type: "answer", text: "先前答复", error: null }]);
    assert.equal(context.quotedMessage.text, "先前答复");
    assert(!JSON.stringify(input).includes("已清除原文"));
    return "上次模型请求超时";
  });
  const failure = f.pa.event("chat", null, "input", "找结果", {}, "failed");
  f.pa.run("UPDATE pa_events SET error=? WHERE id=?", "PA 单次模型请求超时", failure);
  const cleared = f.pa.event("chat", null, "answer", "已清除原文");
  f.pa.run("UPDATE pa_events SET text='' WHERE id=?", cleared);
  const quoteId = f.pa.event("chat", null, "answer", "先前答复");
  f.submit({ quoteId });
  await f.run();
  assert.equal(f.requests.length, 1);
});

test("模型首批工具请求后清除闲聊，下一次请求不再附带历史", async t => {
  const f = await fixture(t, (pa, wire, count) => {
    if (count === 1) {
      assert.match(JSON.stringify(wire), /待清除的历史/);
      pa.mutate("clear-chat", "", {});
      return [call("targets","listTargets",{})];
    }
    assert.doesNotMatch(JSON.stringify(wire), /待清除的历史/);
    return "继续";
  });
  f.pa.event("chat",null,"answer","待清除的历史");
  f.submit();
  await f.run();
  assert.equal(f.requests.length,2);
});
