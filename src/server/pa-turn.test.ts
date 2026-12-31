import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { ProjectCatalog } from "./project-management.ts";
import { PersonalAgent } from "./pa-service.ts";
import type { PaHost } from "./pa-dispatch.ts";
import { runClaim } from "./pa-turn.ts";
import { evaluateMandate } from "./pa-evaluate.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { readPaConfig } from "../pa/config.ts";

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: unknown): Call => ({
  id,
  type: "function",
  function: { name, arguments: JSON.stringify(args) },
});
const draft = call("draft", "proposeDispatch", { kind: "project", projectId: "p", tool: "codex", instruction: "补测" });

async function fixture(
  t: TestContext,
  reply: (pa: PersonalAgent, request: any, count: number) => Call[] | string | Promise<Call[] | string>,
) {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-pa-turn-"));
  const store = new Store(":memory:", false);
  const projects = new ProjectCatalog([{ id: "p", name: "Project", cwd }], store);
  const tool = {
    id: "codex",
    name: "Codex",
    command: process.execPath,
    args: [],
    defaultMode: "workspace-write",
    acpVersion: 1,
  };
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
    const delta = calls.length
      ? { tool_calls: calls.map((call, index) => ({ index, ...call })) }
      : { content: typeof response === "string" ? response : "继续提供信息。" };
    const events = [
      { choices: [{ delta: { role: "assistant", ...delta }, index: 0, finish_reason: null }] },
      { choices: [{ delta: {}, index: 0, finish_reason: calls.length ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events)
      res.write(
        "data: " +
          JSON.stringify({
            id: "x",
            object: "chat.completion.chunk",
            model: "local",
            created: 1,
            ...event,
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  pa = new PersonalAgent(
    {
      store,
      projects,
      requireTool: () => tool,
      approvalEnabled: () => false,
      schedule() {},
      config: { tools: [tool], timeoutMs: 1000 },
      log: { warn: (message) => warnings.push(message) },
    } as PaHost,
    readPaConfig({
      enabled: true,
      provider: "openai-compatible",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      model: "local",
      apiKeyEnv: key,
      requestTimeoutMs: 2000,
      maxContextTokens: 16_384,
    }),
  );
  t.after(async () => {
    await pa.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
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

test("一次性草稿和消息完成原子提交，同一领取不再生成草稿", async (t) => {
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

test("引用可读取未关联委托的归档结果，单个任务拒绝仍可继续", async (t) => {
  const f = await fixture(t, (_pa, request, count) => {
    if (count === 1) {
      const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
      assert.equal(input.authorizedContext.reference.assignmentId, "turn");
      return [
        call("missing", "readTask", { taskId: "missing" }),
        call("result", "readTurn", { taskId: "task", assignmentId: "turn" }),
      ];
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

test("失败消息及原因和明确引用作为后续输入，已清除消息正文不发送", async (t) => {
  const f = await fixture(t, (_pa, request) => {
    const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
    const context = input.authorizedContext;
    assert.deepEqual(context.conversation, [
      { type: "input", text: "找结果", error: "PA 单次模型请求超时" },
      { type: "answer", text: "先前答复", error: null },
    ]);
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

test("模型首批工具请求后清除闲聊，下一次请求不再附带历史", async (t) => {
  const f = await fixture(t, (pa, wire, count) => {
    if (count === 1) {
      assert.match(JSON.stringify(wire), /待清除的历史/);
      pa.mutate("clear-chat", "", {});
      return [call("targets", "listTargets", {})];
    }
    assert.doesNotMatch(JSON.stringify(wire), /待清除的历史/);
    return "继续";
  });
  f.pa.event("chat", null, "answer", "待清除的历史");
  f.submit();
  await f.run();
  assert.equal(f.requests.length, 2);
});

const evaluationCard = { goal: "完成检查", criteria: ["项目检查通过"], targets: [{ taskId: "task" }] };
const passEvaluation = {
  next: "done",
  verdicts: [{ criterionId: 1, status: "pass", assignmentId: "turn", quote: "已通过检查" }],
};

test("独立验收拒绝编造引用，将原因交还模型，允许纠正", async (t) => {
  const f = await fixture(t, (_pa, request, round) => {
    const tools = request.tools.map((tool: any) => tool.function.name);
    if (round === 1) {
      assert.deepEqual(tools, ["readTurn", "decide"]);
      return [
        call("first", "decide", {
          ...passEvaluation,
          verdicts: [{ ...passEvaluation.verdicts[0], quote: "编造证据" }],
        }),
      ];
    }
    assert.deepEqual(tools, ["decide"]);
    assert.match(toolOutput(request, "first").error, /未出现在该轮答复/);
    return [call("second", "decide", passEvaluation)];
  });
  seedTask(f.pa);
  f.pa.config.maxSteps = 2;
  const result = await evaluateMandate(f.pa, evaluationCard, {}, new AbortController().signal);
  assert.deepEqual(result.decision, {
    next: "done",
    verdicts: [{ criterion: evaluationCard.criteria[0], status: "pass", assignmentId: "turn", quote: "已通过检查" }],
  });
  assert.deepEqual(result.usage, { inputTokens: 20, outputTokens: 8 });
});

test("独立验收拒绝读取其他任务，使用没有新轮次的用户答复", async (t) => {
  const f = await fixture(t, (_pa, request, round) => {
    if (round === 1) {
      const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
      assert.equal(input.authorizedContext.question, "运行慢测试还是快测试？");
      assert.equal(input.authorizedContext.answer, "用快测试");
      assert.deepEqual(input.authorizedContext.turns, []);
      return [call("outside", "readTurn", { taskId: "outside", assignmentId: "other" })];
    }
    assert.match(toolOutput(request, "outside").error, /只可读取本委托/);
    return [
      call("second", "decide", {
        next: "dispatch",
        instruction: "运行快测试",
        taskId: "task",
        question: "补派时丢弃此字段",
        verdicts: [{ criterionId: 1, status: "missing", assignmentId: null, quote: "" }],
      }),
    ];
  });
  seedTask(f.pa);
  const result = await evaluateMandate(
    f.pa,
    evaluationCard,
    {
      turns: [],
      question: "运行慢测试还是快测试？",
      answer: "用快测试",
    },
    new AbortController().signal,
  );
  assert.equal(result.decision.next, "dispatch");
  assert.equal(result.decision.instruction, "运行快测试");
  assert.equal(result.decision.question, undefined);
  assert.deepEqual(result.decision.verdicts, [{ criterion: "项目检查通过", status: "missing" }]);
});

test("长验收条件完整发送，以编号提交并保存原文", async (t) => {
  const longCriterion = "按项目原指令逐项检查。".repeat(120);
  assert(longCriterion.length > 1024);
  const f = await fixture(t, (_pa, request) => {
    const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
    assert.deepEqual(input.authorizedContext.criteria, [{ criterionId: 1, criterion: longCriterion }]);
    return [call("long", "decide", passEvaluation)];
  });
  seedTask(f.pa);
  const decision = await evaluateMandate(
    f.pa,
    { ...evaluationCard, criteria: [longCriterion] },
    {},
    new AbortController().signal,
  );
  assert.equal(decision.decision.verdicts[0].criterion, longCriterion);
});

test("独立验收两次非法结论后交还错误", async (t) => {
  const f = await fixture(t, (_pa, _request, round) => [
    call("invalid-" + round, "decide", { next: "done", verdicts: [{ criterionId: 1, status: "fail" }] }),
  ]);
  seedTask(f.pa);
  await assert.rejects(evaluateMandate(f.pa, evaluationCard, {}, new AbortController().signal), /全部条件通过/);
  assert.equal(f.requests.length, 2);
});

test("闲聊起草委托后，原消息和答复归入同一委托，确认前不派发", async (t) => {
  const f = await fixture(t, () => [
    call("mandate", "proposeMandate", {
      goal: "检查项目",
      criteria: ["报告检查结果"],
      targets: [],
      projectId: "p",
      tool: "codex",
      rounds: 2,
    }),
  ]);
  const id = f.submit();
  await f.run();
  const input = f.pa.get("SELECT scope,mandateId,status FROM pa_events WHERE id=?", id)!;
  assert.equal(input.status, "done");
  assert.equal(input.scope, input.mandateId);
  assert.equal(f.pa.get("SELECT mandateId FROM pa_events WHERE type='answer'")?.mandateId, input.mandateId);
  const view = f.pa.mandateView(input.mandateId);
  assert.equal(view.status, "pending");
  assert.equal(view.card.rounds, 2);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 0);
});

test("跟进已有任务直接建立零轮委托，验收条件用原指令", async (t) => {
  const f = await fixture(t, () => [
    call("watch", "watchTask", {
      goal: "跟进任务",
      criteria: ["模型提出的条件"],
      targets: [{ taskId: "task", assignmentId: "turn" }],
    }),
  ]);
  seedTask(f.pa);
  f.pa.run("UPDATE tasks SET lifecycle='active' WHERE id='task'");
  const id = f.submit();
  await f.run();
  const input = f.pa.get("SELECT mandateId FROM pa_events WHERE id=?", id)!;
  const view = f.pa.mandateView(input.mandateId);
  assert.equal(view.status, "active");
  assert.equal(view.card.rounds, 0);
  assert.deepEqual(view.card.criteria, ["执行检查"]);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 1);
});

test("零轮跟进等待手动轮结束，再独立验收且不创建新派发", async (t) => {
  const f = await fixture(t, () => [
    call("accept", "decide", {
      next: "done",
      verdicts: [{ criterionId: 1, status: "pass", assignmentId: "turn", quote: "已通过检查" }],
    }),
  ]);
  seedTask(f.pa);
  f.pa.run("UPDATE tasks SET lifecycle='active'");
  const input = f.pa.event("chat", null, "input", "跟进");
  const { mandateId } = f.pa.proposeMandate(input, { targets: [{ taskId: "task" }] }, true);
  f.pa.wake();
  await f.pa.runner.current?.work;
  assert.equal(f.pa.mandateView(mandateId).status, "completed");
  assert.equal(f.pa.all("SELECT id FROM assignments").length, 1);
});

test("验收中其他任务手动派发入队后取消，旧结论失效且不补派", async (t) => {
  const f = await fixture(t, (pa) => {
    const a = pa.host.store.enqueue("other", "codex", "手动新轮", null);
    pa.host.store.cancelQueued(a.assignmentId);
    return [
      call("stale", "decide", {
        next: "dispatch",
        instruction: "过期的补派",
        verdicts: [{ criterionId: 1, status: "missing" }],
      }),
    ];
  });
  seedTask(f.pa);
  f.pa.run("UPDATE tasks SET lifecycle='active'");
  f.pa.run("INSERT INTO tasks(id,project_id,objective,created_at) VALUES('other','p','另一任务','2026')");
  f.pa.run(
    "INSERT INTO assignments(id,task_id,tool_id,instruction,state) VALUES('other-input','other','codex','手动','succeeded')",
  );
  const input = f.pa.event("chat", null, "input", "跟进");
  const { mandateId } = f.pa.proposeMandate(input, {
    targets: [{ taskId: "task" }, { taskId: "other" }],
    criteria: ["验收"],
    rounds: 2,
  });
  f.pa.mutate("control", mandateId, { revision: 1, operation: "confirm" });
  f.pa.wake();
  await f.pa.runner.current?.work;
  assert.equal(f.pa.mandateView(mandateId).used, 0);
  assert.equal(f.pa.mandateView(mandateId).verdicts, undefined);
  assert.equal(f.pa.all("SELECT id FROM pa_actions").length, 0);
  assert.equal(f.requests.length, 1);
});

test("待答问题与用户选择在无新轮次时重新提交，成功后消耗回答", async (t) => {
  const f = await fixture(t, (_pa, wire, n) => {
    if (n === 1)
      return [
        call("ask", "decide", {
          next: "ask",
          question: "使用哪份报告",
          verdicts: [{ criterionId: 1, status: "missing" }],
        }),
      ];
    assert.match(JSON.stringify(wire), /使用哪份报告/);
    assert.match(JSON.stringify(wire), /选择第二份/);
    return [
      call("done", "decide", {
        next: "done",
        verdicts: [{ criterionId: 1, status: "pass", assignmentId: "turn", quote: "已通过检查" }],
      }),
    ];
  });
  seedTask(f.pa);
  f.pa.run("UPDATE tasks SET lifecycle='active'");
  const input = f.pa.event("chat", null, "input", "跟进");
  const { mandateId } = f.pa.proposeMandate(input, { targets: [{ taskId: "task" }] }, true);
  f.pa.wake();
  await f.pa.runner.current?.work;
  const view = f.pa.mandateView(mandateId);
  assert.equal(view.status, "needs_user");
  f.pa.mutate("control", mandateId, { revision: view.revision, operation: "answer", answer: "选择第二份" });
  f.pa.wake();
  await f.pa.runner.current?.work;
  assert.equal(f.pa.mandateView(mandateId).status, "completed");
  assert.equal(f.pa.mandateView(mandateId).answer, undefined);
});

test("目录占用期间暂存补派，暂停作废后不提交旧结论或计入无进展", async (t) => {
  const f = await fixture(t, () => [
    call("wait", "decide", {
      next: "dispatch",
      instruction: "补充",
      verdicts: [{ criterionId: 1, status: "missing" }],
    }),
  ]);
  seedTask(f.pa);
  const pa = f.pa;
  pa.run("UPDATE tasks SET lifecycle='active'");
  const input = pa.event("chat", null, "input", "派发");
  const a = pa.draft(input, { projectId: "p", tool: "codex", instruction: "占用" });
  writeTransaction(pa.db, () => pa.action(a.actionId, { digest: a.digest, decision: "confirm" }, false));
  const { mandateId } = pa.proposeMandate(input, { targets: [{ taskId: "task" }], criteria: ["检查"], rounds: 2 });
  pa.mutate("control", mandateId, { operation: "confirm", revision: 1 });
  pa.wake();
  await pa.runner.current?.work;
  const waiting = pa.mandateView(mandateId);
  assert.ok(waiting.waitingFor);
  assert.equal(waiting.verdicts, undefined);
  pa.mutate("control", mandateId, { operation: "pause", revision: waiting.revision });
  assert.equal(pa.mandateView(mandateId).stalls, 0);
  assert.equal(pa.mandateView(mandateId).waitingFor, undefined);
  assert.equal(pa.all("SELECT id FROM pa_events WHERE type='notice'").length, 0);
});

test("审稿可读，引用审稿时选择被审会话，委托内失败消息可重试", async (t) => {
  const f = await fixture(t, () => "回答");
  const pa = f.pa;
  seedTask(pa);
  pa.run("UPDATE tasks SET lifecycle='active'");
  pa.run(
    "INSERT INTO assignments(id,task_id,tool_id,instruction,state) VALUES('review','task','codex','审稿','succeeded')",
  );
  pa.run(
    "INSERT INTO assignment_reviews(assignment_id,source_assignment_id,source_result_id,evidence_kind) VALUES('review','turn','result','text_only')",
  );
  const input = pa.event("chat", null, "input", "跟进", { reference: { taskId: "task", assignmentId: "review" } });
  const { mandateId } = pa.proposeMandate(input, { targets: [{ taskId: "task" }] }, true);
  const m = pa.mandateView(mandateId);
  assert.equal(m.card.targets[0].assignmentId, "turn");
  assert.equal(m.links.length, 2);
  const retryId = pa.event(mandateId, mandateId, "input", "继续", {}, "failed");
  pa.mutate("inputs", "", { retryId });
  await f.run();
  assert.equal(pa.get("SELECT status FROM pa_events WHERE id=?", retryId)?.status, "done");
});

test("PA 按 @ 所指轮次保存取消排队草稿，等待用户确认", async (t) => {
  const f = await fixture(t, (_pa, request) => {
    const input = JSON.parse(request.messages.find((message: any) => message.role === "user").content);
    const { taskId, assignmentId } = input.authorizedContext.reference;
    assert.equal(assignmentId, "queued-turn");
    assert(request.tools.some((tool: any) => tool.function.name === "proposeTaskAction"));
    return [call("cancel", "proposeTaskAction", { operation: "cancel", taskId, assignmentId })];
  });
  seedTask(f.pa);
  f.pa.run("UPDATE tasks SET lifecycle='active' WHERE id='task'");
  f.pa.run(`INSERT INTO assignments(id,task_id,tool_id,instruction,state)
    VALUES('queued-turn','task','codex','等待检查','queued')`);
  const id = f.submit({ reference: { taskId: "task", assignmentId: "queued-turn", projectId: "p" } });
  await f.run();
  const draft = f.pa.get("SELECT payload,status FROM pa_actions WHERE inputId=?", id)!;
  assert.equal(draft.status, "pending");
  const payload = JSON.parse(draft.payload);
  assert.equal(payload.operation, "cancel");
  assert.equal(payload.taskId, "task");
  assert.equal(payload.assignmentId, "queued-turn");
  assert.equal(f.pa.get("SELECT state FROM assignments WHERE id='queued-turn'")?.state, "queued");
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE type='answer'")?.text, "已保存任务操作草稿，请核对并确认。");
});

test("续聊和追加缺少指令时不生成草稿，模型仍可回复", async (t) => {
  const f = await fixture(t, (_pa, request, round) => {
    if (round === 1) return ["continue", "append"].map(operation =>
      call(operation, "proposeTaskAction", { operation, taskId: "task", assignmentId: "turn" }));
    assert.match(toolOutput(request, "continue").error, /须提供 instruction/);
    assert.match(toolOutput(request, "append").error, /须提供 instruction/);
    return "请提供需要发送的指令";
  });
  seedTask(f.pa);
  const id = f.submit();
  await f.run();
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions WHERE inputId=?", id)?.n, 0);
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE type='answer'")?.text, "请提供需要发送的指令");
});

test("分叉未交付时确认，验收后只向交付的分支补派", async (t) => {
  const { pa } = await fixture(t, () => [call("follow", "decide", {
    next: "dispatch", instruction: "补充检查", verdicts: [{ criterionId: 1, status: "missing" }],
  })]);
  const { store, projects, requireTool } = pa.host;
  const scopes = sessionScopes(projects.requireActive("p"), requireTool("codex"));
  const root = store.createTask("p", "codex", "父会话");
  store.succeed(root.assignmentId, "父结果", { id: "parent", scope: scopes.scope });
  store.recordForkPoints(root.assignmentId, "parent", [{ cursorId: "end", position: "after", boundary: "after",
    canFork: true, anchor: { type: "agent_message", position: "after", messageId: "end" } }]);
  const branch = store.enqueue(root.taskId, "codex", "分支", null,
    { ...scopes, sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: root.assignmentId, forkCursorId: "end" });
  const input = pa.event("chat", null, "input", "跟进分支");
  const { mandateId } = pa.proposeMandate(input, { targets: [branch], criteria: ["检查"], rounds: 1 });
  pa.mutate("control", mandateId, { operation: "confirm", revision: 1 });
  assert.equal(store.claim()?.assignmentId, branch.assignmentId);
  const forkRoot = pa.get("SELECT fork_from_assignment_id AS id FROM assignment_sessions WHERE assignment_id=?", branch.assignmentId)!.id;
  store.beginFork(forkRoot, branch.assignmentId);
  store.recordFork(forkRoot, branch.assignmentId, "branch");
  store.succeed(branch.assignmentId, "分支结果", { id: "branch", scope: scopes.scope });
  pa.wake();
  await pa.runner.current?.work;
  const view = pa.mandateView(mandateId);
  assert.equal(view.used, 1, view.reason);
  const next = view.links.at(-1).assignmentId;
  assert.equal(pa.get("SELECT requested_session_id AS id FROM assignment_sessions WHERE assignment_id=?", next)?.id, "branch");
  assert.equal(store.claim(false, (id, action) => pa.validateAssignment(id, action))?.assignmentId, next);
});

test("委托回复中的逐次操作卡按原消息展示，保留手动身份", async (t) => {
  const { pa, run } = await fixture(t, () => [
    call("cancel", "proposeTaskAction", { operation: "cancel", taskId: "task", assignmentId: "queued-turn" }),
  ]);
  seedTask(pa);
  pa.run("UPDATE tasks SET lifecycle='active'");
  pa.run("INSERT INTO assignments(id,task_id,tool_id,instruction,state) VALUES('queued-turn','task','codex','检查','queued')");
  const input = pa.event("chat", null, "input", "跟进");
  const { mandateId } = pa.proposeMandate(input, { targets: [{ taskId: "task" }] }, true);
  pa.event(mandateId, mandateId, "input", "取消排队", {}, "pending");
  await run();
  const [card] = pa.view().actions;
  assert.equal(card.displayMandateId, mandateId);
  assert.equal(card.mandateId, null);
  assert.equal(card.status, "pending");
});

test("引用轮次首次查询接受空游标，错误游标提示模型省略后重试", async (t) => {
  const ref = { taskId: "task", assignmentId: "turn" };
  const f = await fixture(t, (_pa, request, count) => {
    if (count === 1) return [
      call("task", "readTask", { taskId: ref.taskId, cursor: "0" }),
      call("result", "readTurn", { ...ref, cursor: "null" }),
      call("invalid", "readTurn", { ...ref, cursor: "wrong" }),
    ];
    if (count === 2) {
      assert.equal(toolOutput(request, "task").items[0].state, "succeeded");
      assert.equal(toolOutput(request, "result").content, "归档项目已通过检查");
      assert.match(toolOutput(request, "invalid").error, /省略 cursor.*nextCursor/);
      return [call("retry", "readTurn", ref)];
    }
    assert.equal(toolOutput(request, "retry").state, "succeeded");
    return "正常结束";
  });
  seedTask(f.pa);
  f.submit({ reference: { ...ref, projectId: "p" } });
  await f.run();
  assert.equal(f.requests.length, 3);
  assert.equal(f.warnings.length, 1);
});
