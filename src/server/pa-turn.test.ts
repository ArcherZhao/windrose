import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import { ProjectCatalog } from "./project-management.ts";
import { PersonalAgent } from "./pa-service.ts";
import type { PaHost } from "./pa-dispatch.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "../memory/config.ts";
import { MemoryService } from "../memory/service.ts";
import { runClaim } from "./pa-turn.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { scanSettled } from "./pa-results.ts";
import { RequestError } from "./request-error.ts";
import { digest, initializePa } from "./storage/pa.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { actionHasStatusContext, assertActionEvidence, parseTaskStatusReference } from "./pa-evidence.ts";
import { readPaConfig } from "../pa/config.ts";

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: unknown): Call => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
});
const draft = call("draft", "proposeDispatch", { kind: "project", projectId: "p", tool: "codex", instruction: "补测" });

async function fixture(t: TestContext, reply: (pa: PersonalAgent, request: any, count: number) =>
  Call[] | string | Promise<Call[] | string>, sameName = false, otherId = "other") {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-pa-turn-"));
  const store = new Store(":memory:", false);
  const otherDir = join(cwd, "second");
  if (sameName) mkdirSync(otherDir);
  const projects = new ProjectCatalog([{ id: "p", name: "Project", cwd },
    ...(sameName ? [{ id: otherId, name: "Project", cwd: otherDir }] : [])], store);
  const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write", acpVersion: 1 };
  const requests: any[] = [];
  const key = "WINDROSE_PA_TURN_FIXTURE_KEY";
  const old = process.env[key];
  process.env[key] = "test-key";
  let pa: PersonalAgent;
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
    config: { tools: [tool], timeoutMs: 1000 } } as unknown as PaHost, {
    enabled: true, followUp: false, provider: "openai-compatible", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
    model: "local", apiKeyEnv: key, requestTimeoutMs: 1000, maxSteps: 4, maxOutputTokens: 2048, maxContextTokens: 5_120,
  });
  t.after(async () => {
    await pa.close();
    store.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(cwd, { recursive: true, force: true });
    if (old === undefined) delete process.env[key]; else process.env[key] = old;
  });
  // Tests model the standing scope in effect when each message is accepted.
  const setScope = (projectIds: string[], allowTasks: boolean) => pa.run(
    `INSERT INTO pa_standing(id,projectIds,allowTasks,recipient,updatedAt) VALUES(1,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET projectIds=excluded.projectIds,allowTasks=excluded.allowTasks`,
    JSON.stringify(projectIds), allowTasks ? 1 : 0, pa.recipient, new Date().toISOString());
  const submit = (mode = "auto", extra: { projectIds?: string[]; allowTasks?: boolean; [key: string]: unknown } = {}) =>
    writeTransaction(pa.db, () => {
      const { projectIds = ["p"], allowTasks = true, ...rest } = extra;
      setScope(projectIds, allowTasks);
      return pa.input({ text: "做检查", mode, ...rest });
    });
  const claim = () => writeTransaction(pa.db, () => pa.claim(true)!);
  const run = (event = claim()) => runClaim(pa, event, new AbortController().signal);
  return { pa, requests, submit, setScope, claim, run, store };
}

test("首次委托与草稿及输入决定原子保存，重放领取不再生成决定", async t => {
  const f = await fixture(t, () => [draft]);
  const { inputId } = f.submit();
  const e = f.claim();
  await f.run(e);
  const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", inputId)!;
  assert.equal(saved.status, "done");
  assert.equal(saved.lease, null);
  assert.equal(saved.requests, 1);
  assert.equal(saved.calls, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions WHERE status='pending'")?.n, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 0);
  assert.equal(f.pa.get("SELECT type FROM pa_events WHERE id=?", saved.decision)?.type, "proposal");
  assert.deepEqual(JSON.parse(saved.usage), { inputTokens: 10, outputTokens: 4 });
  await assert.rejects(f.run(e), /领取/);
  assert.equal(f.requests.length, 1);
});

test("独立问答只保存答复，未授权项目不发送", async t => {
  const f = await fixture(t, () => []);
  const { inputId } = f.submit("question", { projectIds: [], allowTasks: false });
  await f.run();
  const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", inputId)!;
  assert.equal(saved.status, "done");
  assert.equal(saved.mandateId, null);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 0);
  assert.equal(f.pa.get("SELECT type FROM pa_events WHERE id=?", saved.decision)?.type, "answer");
  assert(!JSON.stringify(f.requests[0]).includes("Project"));
});

test("撤权及其他领取的迟到结果不能生成决定", async t => {
  for (const scenario of ["revoke", "stale"]) await t.test(scenario, async t => {
    const f = await fixture(t, pa => {
      const running = pa.get("SELECT * FROM pa_events WHERE status='running'")!;
      if (scenario === "revoke") pa.run("UPDATE pa_grants SET active=0 WHERE id=?", running.grantId);
      else pa.run("UPDATE pa_events SET lease='new-claim' WHERE id=?", running.id);
      return [draft];
    });
    const { inputId } = f.submit();
    await assert.rejects(f.run(), /PA/);
    assert.equal(f.pa.get("SELECT decision FROM pa_events WHERE id=?", inputId)?.decision, null);
    assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, 0);
  });
});

test("持久剩余工具次数不足时整批零执行", async t => {
  const f = await fixture(t, () => [call("one", "listTasks", {}), draft]);
  const { inputId } = f.submit();
  f.pa.run("UPDATE pa_events SET calls=7 WHERE id=?", inputId);
  await assert.rejects(f.run(), /PA 工具预算/);
  const row = f.pa.get("SELECT * FROM pa_events WHERE id=?", inputId)!;
  assert.equal(row.calls, 7);
  assert.equal(row.decision, null);
  assert.equal(f.requests.length, 1);
});

test("严格只读不可核验时保留指令及原因，零派发草稿", async t => {
  const f = await fixture(t, () => [call("one", "proposeDispatch", {
    kind: "project", projectId: "p", tool: "codex", instruction: "只读核对", strictReadOnly: true,
  })]);
  const { inputId } = f.submit();
  await f.run();
  const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", inputId)!;
  const decision = f.pa.get("SELECT * FROM pa_events WHERE id=?", saved.decision)!;
  assert.match(decision.text, /严格只读/);
  assert.match(decision.text, /只读核对/);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, 0);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 0);
});


test("分页任务状态不包含未授权任务，正文不进入模型", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("one", "listTasks", { limit: 1 })] : []);
  f.store.createTask("p", "codex", "允许任务的完整指令");
  f.store.createTask("p", "codex", "第二个任务");
  const hidden = f.store.createTask("other", "codex", "隐藏内容");
  f.submit("question");
  await f.run();
  const resultMessage = f.requests[1].messages.find((m: any) => m.role === "tool");
  const page = JSON.parse(resultMessage.content);
  assert.equal(page.items.length, 1);
  assert.equal(typeof page.nextCursor, "string");
  assert(!JSON.stringify(page).includes(hidden.taskId));
  assert(!JSON.stringify(page).includes("完整指令"));
});

test("已签发结果引用回读后撤权清除同代旧决定", async t => {
  let taskId: string;
  let assignmentId: string;
  const f = await fixture(t, (_pa, wire, count) => {
    if (count === 1) return [call("draft", "proposeDispatch", {
      kind: "project", projectId: "p", tool: "codex", instruction: "做检查", resultGrant: "full",
    })];
    if (count === 2) return [call("result", "getResult", { taskId, assignmentId })];
    if (count === 3) {
      const result = JSON.parse(wire.messages.find((m: any) => m.role === "tool").content);
      assert.equal(result.truncated, true);
      return [call("section", "readResultSection", { reference: result.reference, section: "first", cursor: "0" })];
    }
    return [];
  });
  f.submit();
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  const action = f.pa.get("SELECT * FROM pa_actions")!;
  const linked = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: m.revision, decision: "confirm",
  }, false)) as { taskId: string; assignmentId: string; grantId: string };
  ({ taskId, assignmentId } = linked);
  f.store.succeed(assignmentId, "已核实的正文。".repeat(1000));
  const { inputId } = f.submit("bound", { mandateId: m.id, revision: m.revision });
  await f.run();
  const page = JSON.parse(f.requests[3].messages.filter((m: any) => m.role === "tool").at(-1).content);
  assert.match(page.text, /已核实的正文/);
  assert.equal(page.truncated, true);
  assert.equal(typeof page.nextCursor, "string");
  const oldDecision = f.pa.get("SELECT decision FROM pa_events WHERE id=?", inputId)!.decision;
  f.pa.run("UPDATE pa_grants SET active=0 WHERE id=?", linked.grantId);
  const row = f.pa.get("SELECT text,status FROM pa_events WHERE id=?", oldDecision)!;
  assert.equal(row.text, "");
  assert.equal(row.status, "revoked");
});


async function confirmedFixture(f: Awaited<ReturnType<typeof fixture>>) {
  f.submit();
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  const action = f.pa.get("SELECT * FROM pa_actions")!;
  const linked = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: m.revision, decision: "confirm",
  }, false)) as { taskId: string; assignmentId: string; grantId: string };
  return { m, linked };
}

const fullDraft = call("draft", "proposeDispatch", {
  kind: "project", projectId: "p", tool: "codex", instruction: "做检查", resultGrant: "full",
});

test("B01 后台报告失败后仅总结一次，绑定总结准备补测无需任务列表授权", async t => {
  let linked: { taskId: string; assignmentId: string };
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return "[需核对]\r\n重启测试失败，建议补测首次写入。";
    return [call("continue", "proposeContinuation", {
      taskId: linked.taskId, assignmentId: linked.assignmentId, instruction: "补测首次写入",
    })];
  });
  f.pa.config.followUp = true;
  const confirmed = await confirmedFixture(f);
  linked = confirmed.linked;
  const scope = sessionScopes(f.pa.host.projects.requireActive("p"), f.pa.host.requireTool("codex")).scope;
  f.pa.run("UPDATE assignments SET state='running' WHERE id=?", linked.assignmentId);
  f.store.succeed(linked.assignmentId, "已启动测试", { id: "pa-session", scope }, undefined, undefined,
    undefined, undefined, undefined, true, undefined, undefined, undefined, undefined, undefined, true);
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  assert.equal(f.claim(), undefined);
  f.store.finishDeliveredExecution(linked.assignmentId, {
    subagents: [{ sessionId: "pa-session", parentId: "pa-session", text: "重启测试失败" }],
  } as any);
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const notice = f.claim();
  await f.run(notice);
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  assert.equal(f.claim(), undefined);
  assert.equal(f.requests.length, 2);
  const wire = f.requests[1].messages.at(-1).content[0].text;
  assert.match(wire, /重启测试失败/);
  assert.match(JSON.parse(wire).authorizedContext.followUp, /\[需核对\]/);
  const answer = f.pa.get("SELECT * FROM pa_events WHERE type='answer'")!;
  const detail = JSON.parse(answer.data);
  assert.equal(answer.text, "重启测试失败，建议补测首次写入。");
  assert.equal(detail.followUpNeeded, true);
  assert.equal(detail.goalRevision, confirmed.m.goalRevision);
  assert.equal(detail.acceptance, "evidence_summary");
  const input = f.submit("bound", {
    mandateId: confirmed.m.id, revision: confirmed.m.revision, referenceInputId: answer.id,
    projectIds: [], allowTasks: false, text: "请根据本次核对结果准备补测草稿",
  });
  await f.run();
  const context = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext;
  assert.deepEqual(context.targets, []);
  assert.equal(context.referencedInputs[0].id, answer.id);
  assert.equal(context.referencedInputs[0].text, answer.text);
  const action = f.pa.get("SELECT * FROM pa_actions WHERE inputId=?", input.inputId)!;
  assert.equal(action.status, "pending");
  assert.equal(JSON.parse(action.payload).assignmentId, linked.assignmentId);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 1);
});

test("B01a 同一委托下准备 B 的补测，模型只能为 B 保存续聊草稿", async t => {
  for (const choice of ["A", "B", "补充要求后误选 A"]) await t.test(choice, async t => {
    let selected: { taskId: string; assignmentId: string };
    const f = await fixture(t, (_pa, _wire, count) => {
      if (count <= 2) return [fullDraft];
      if (count === 3) return "[需核对]\nB 的首次写入失败";
      return [call("continue", "proposeContinuation", {
        taskId: selected.taskId, assignmentId: selected.assignmentId, instruction: "补测首次写入",
      })];
    });
    f.pa.config.followUp = true;
    const { m, linked: a } = await confirmedFixture(f);
    const scope = sessionScopes(f.pa.host.projects.requireActive("p"), f.pa.host.requireTool("codex")).scope;
    f.store.succeed(a.assignmentId, "A 已完成", { id: "session-a", scope });
    f.submit("bound", { mandateId: m.id, revision: m.revision, text: "另建任务 B" });
    await f.run();
    const draftB = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
    const b = writeTransaction(f.pa.db, () => f.pa.action(draftB.id, {
      revision: draftB.revision, digest: draftB.digest, decision: "confirm",
    }, false)) as { taskId: string; assignmentId: string };
    f.store.succeed(b.assignmentId, "B 首次写入失败", { id: "session-b", scope });
    writeTransaction(f.pa.db, () => scanSettled(f.pa));
    await f.run();
    await f.run();
    assert.notEqual(a.taskId, b.taskId);
    const state = f.pa.view();
    const item = state.attention!.find(item => item.assignmentId === b.assignmentId)!;
    assert.equal(item.canRetest, true);
    selected = choice === "B" ? b : a;
    const retest = f.submit("bound", {
      mandateId: m.id, revision: state.mandates[0].revision, referenceInputId: item.eventId,
      retestAttentionId: item.id, projectIds: [], allowTasks: false, text: "请根据本次核对结果准备补测草稿",
    });
    const { inputId } = choice === "补充要求后误选 A" ? f.submit("bound", {
      mandateId: m.id, revision: f.pa.mandate(m.id).revision, text: "补充重启日志",
      projectIds: [], allowTasks: false,
    }) : retest;
    await f.run();
    const context = JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
    assert.deepEqual(context.retestTarget, { taskId: b.taskId, assignmentId: b.assignmentId });
    const action = f.pa.get("SELECT * FROM pa_actions WHERE inputId=?", inputId);
    if (choice !== "B") {
      assert.equal(action, undefined);
      const reply = f.pa.get("SELECT e.* FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", inputId)!;
      assert.equal(reply.type, "answer");
      assert.match(reply.text, /补测目标/);
    } else {
      assert.equal(action?.status, "pending");
      const payload = JSON.parse(action!.payload);
      assert.equal(payload.taskId, b.taskId);
      assert.equal(payload.assignmentId, b.assignmentId);
    }
    assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 2);
  });
});

test("B02 仅状态不请求正文，首答授权不发送后台报告", async t => {
  for (const resultGrant of ["status", "first"]) await t.test(resultGrant, async t => {
    const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("draft", "proposeDispatch", {
      kind: "project", projectId: "p", tool: "codex", instruction: "执行测试", resultGrant,
    })] : "仅核对可见报告。\n[需核对] 来自原始报告的标记");
    f.pa.config.followUp = true;
    const { linked } = await confirmedFixture(f);
    f.store.succeed(linked.assignmentId, "已启动测试", { id: "root", scope: "x" });
    f.store.saveProcessFeedback(linked.assignmentId, {
      subagents: [{ sessionId: "root", parentId: "root", text: "PRIVATE_FOLLOWUP" }],
    } as any);
    writeTransaction(f.pa.db, () => scanSettled(f.pa));
    if (resultGrant === "status") {
      assert.equal(f.claim(), undefined);
      assert.equal(f.requests.length, 1);
      assert.match(f.pa.get("SELECT text FROM pa_events WHERE type='notice'")!.text, /未授权读取正文/);
      return;
    }
    await f.run();
    const wire = f.requests[1].messages.at(-1).content[0].text;
    assert.match(wire, /已启动测试/);
    assert.doesNotMatch(wire, /PRIVATE_FOLLOWUP/);
    const answer = f.pa.get("SELECT * FROM pa_events WHERE type='answer'")!;
    assert.equal(JSON.parse(answer.data).followUpNeeded, false);
    assert.match(answer.text, /\n\[需核对\]/);
  });
});

test("B02 原报告没有正文时保留需核对原因，模型不可用时保留通知", async t => {
  const f = await fixture(t, () => [fullDraft]);
  f.pa.config.followUp = true;
  const { linked, m } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "  ");
  const model = f.pa.config.model;
  f.pa.config.model = "";
  f.pa.wake();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE type='notice'")?.status, "pending");
  assert.equal(f.requests.length, 1);
  f.pa.config.model = model;
  await f.run();
  const answer = f.pa.get("SELECT * FROM pa_events WHERE type='answer'")!;
  const detail = JSON.parse(answer.data);
  assert.equal(detail.acceptance, "needs_review");
  assert.equal(detail.followUpNeeded, true);
  assert.equal(detail.goalRevision, m.goalRevision);
  assert.match(answer.text, /缺少可核对的授权正文/);
  assert.equal(f.requests.length, 1);
});

test("B08 主动跟进只接受显式开启，关闭时原样保留模型答复", async t => {
  for (const followUp of [undefined, false, "true", 1]) {
    assert.equal(readPaConfig({ enabled: true, followUp }).followUp, false);
  }
  assert.equal(readPaConfig({ enabled: true, followUp: true }).followUp, true);
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : "[需核对]\n原始答复");
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "检查报告");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  // Acceptance must neither read memory nor offer its tools.
  Object.assign(f.pa.host, { memory: {}, memoryWritable: true });
  await f.run();
  assert(!f.requests[1].tools.some((tool: any) => tool.function.name.startsWith("memory")));
  const answer = f.pa.get("SELECT * FROM pa_events WHERE type='answer'")!;
  assert.equal(answer.text, "[需核对]\n原始答复");
  assert.equal(Object.hasOwn(JSON.parse(answer.data), "followUpNeeded"), false);
  assert.doesNotMatch(f.requests[1].messages.at(-1).content[0].text, /\[需核对\]/);
});

test("B02 总结只有标记时可重试，普通问答标记不生成跟进信息", async t => {
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return "[需核对]\n";
    return "[需核对]\n仍缺少重启报告";
  });
  f.pa.config.followUp = true;
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "检查报告");
  f.pa.wake();
  await Promise.all([...f.pa.active.values()].map(turn => turn.work));
  const failed = f.pa.get("SELECT * FROM pa_events WHERE type='notice' AND status='failed'")!;
  assert.equal(failed.decision, null);
  assert.equal(f.requests.length, 2);
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE type='notice' AND status='done'")?.text, "PA 总结缺少核对说明");
  f.submit("bound", { retryOf: failed.id, retrySeq: failed.seq });
  await f.run();
  const answer = f.pa.get("SELECT * FROM pa_events WHERE type='answer'")!;
  assert.equal(answer.text, "仍缺少重启报告");
  assert.equal(JSON.parse(answer.data).followUpNeeded, true);
  f.submit("question", { projectIds: [], allowTasks: false });
  await f.run();
  const plain = f.pa.get("SELECT * FROM pa_events WHERE type='answer' AND mandateId IS NULL")!;
  assert.equal(plain.text, "[需核对]\n仍缺少重启报告");
  assert.equal(Object.hasOwn(JSON.parse(plain.data), "followUpNeeded"), false);
});

test("同一委托两个派发先后结算，其他派发结算不影响当前派发总结", async t => {
  let taskId: string;
  let aId: string;
  let bId: string;
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) {
      // B completes while A's summary is awaiting the model response.
      f.store.succeed(bId, "B_ONLY_SECRET");
      writeTransaction(f.pa.db, () => scanSettled(f.pa));
      return [call("task-a", "getTask", { taskId })];
    }
    if (count === 4) return [call("task-b", "getTask", { taskId })];
    return [];
  });
  const { m, linked } = await confirmedFixture(f);
  taskId = linked.taskId;
  aId = linked.assignmentId;
  const b = writeTransaction(f.pa.db, () => f.store.enqueue(taskId, "codex", "手动补测", null));
  bId = b.assignmentId;
  writeTransaction(f.pa.db, () => f.pa.link(m, taskId, bId, "full"));
  f.store.succeed(aId, "A_ONLY_SECRET");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const a = f.claim();
  assert.equal(JSON.parse(a.data).assignmentId, aId);
  await f.run(a);
  const second = f.claim();
  assert.equal(JSON.parse(second.data).assignmentId, bId);
  await f.run(second);
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  assert.equal(f.claim(), undefined);
  const notices = f.pa.all("SELECT * FROM pa_events WHERE type='notice'");
  assert.equal(notices.length, 2);
  for (const n of notices) assert(n.status === "done" && n.decision);
  assert.notEqual(notices[0].decision, notices[1].decision);
  assert.equal(f.requests.length, 5);
  for (const wire of f.requests.slice(1, 3)) {
    const text = JSON.stringify(wire);
    assert(text.includes("A_ONLY_SECRET"));
    assert(!text.includes("B_ONLY_SECRET"));
    assert(!text.includes(bId));
  }
  for (const wire of f.requests.slice(3, 5)) {
    const text = JSON.stringify(wire);
    assert(text.includes("B_ONLY_SECRET"));
    assert(!text.includes("A_ONLY_SECRET"));
    assert(!text.includes(aId));
  }
});

test("实际证据版本变化穿过 Pi 错误转换，保留旧领取预算并可重读当前版本", async t => {
  let taskId: string;
  let assignmentId: string;
  const f = await fixture(t, (pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) {
      pa.run("UPDATE results SET text=? WHERE assignment_id=?", "最终证据修订版", assignmentId);
      return [call("changed", "getResult", { taskId, assignmentId })];
    }
    return [];
  });
  const { linked } = await confirmedFixture(f);
  ({ taskId, assignmentId } = linked);
  f.store.succeed(assignmentId, "最终证据初稿");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const notice = f.claim();
  await assert.rejects(f.run(notice), (error: unknown) => error instanceof RequestError &&
    error.errorCode === "PA_EVIDENCE_CHANGED");
  const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", notice.id)!;
  assert.equal(saved.decision, null);
  assert.equal(saved.requests, 1);
  assert.equal(saved.calls, 0);
  // Resume this same durable input, without resetting the model request count.
  f.pa.run("UPDATE pa_events SET status='pending',lease=NULL WHERE id=?", notice.id);
  const retry = f.claim();
  assert.equal(retry.id, notice.id);
  assert.equal(retry.deadline, saved.deadline);
  await f.run(retry);
  const done = f.pa.get("SELECT * FROM pa_events WHERE id=?", notice.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.requests, 2);
  assert(done.decision);
  assert(JSON.stringify(f.requests[2]).includes("最终证据修订版"));
  assert(!JSON.stringify(f.requests[2]).includes("最终证据初稿"));
});

test("巡检服务遇当前证据变化自动重领同一通知，仅提交新版本一次", async t => {
  let taskId: string;
  let assignmentId: string;
  const f = await fixture(t, (pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) {
      pa.run("UPDATE results SET text=? WHERE assignment_id=?", "更新后的最终证据", assignmentId);
      return [call("changed", "getResult", { taskId, assignmentId })];
    }
    return [];
  });
  const { linked } = await confirmedFixture(f);
  ({ taskId, assignmentId } = linked);
  f.store.succeed(assignmentId, "旧版最终证据");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const original = f.pa.get("SELECT id FROM pa_events WHERE type='notice'")!;
  f.pa.wake();
  let done: Record<string, any> | undefined;
  for (let attempt = 0; attempt < 100; attempt++) {
    done = f.pa.get("SELECT * FROM pa_events WHERE id=?", original.id);
    if (done?.status === "done" || done?.status === "failed") break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(done?.status, "done");
  assert(done?.decision);
  assert.equal(done?.requests, 2);
  assert.equal(f.requests.length, 3);
  assert(JSON.stringify(f.requests[2]).includes("更新后的最终证据"));
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_events WHERE type='notice'")?.n, 1);
});

test("仅首次答复的模型请求含后台异常及受限标记，排除后续正文", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("first", "proposeDispatch", {
    kind: "project", projectId: "p", tool: "codex", instruction: "执行测试", resultGrant: "first",
  })] : []);
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "测试已启动");
  f.pa.run("INSERT OR REPLACE INTO assignment_sessions(assignment_id,scope,session_id) VALUES(?,'x','root')",
    linked.assignmentId);
  const feedback = { background: {outcome: "timeout"}, subagents: [
    {sessionId: "root", parentId: "root", text: "PRIVATE_FOLLOWUP"},
  ] };
  f.pa.run("INSERT OR REPLACE INTO assignment_metrics(assignment_id,process_feedback) VALUES(?,?)",
    linked.assignmentId, JSON.stringify(feedback));
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  await f.run();
  const payload = f.requests[1].messages.at(-1).content[0].text;
  assert.match(payload, /测试已启动/);
  assert.match(payload, /"background":"timeout"/);
  assert.match(payload, /"followupRestricted":true/);
  assert.doesNotMatch(payload, /PRIVATE_FOLLOWUP/);
});


test("总结核对本次确认的重启要求，断网报告不能替代证据，邻接派发正文不进入模型", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("restart", "proposeDispatch", {
    kind: "project", projectId: "p", tool: "codex", resultGrant: "full", instruction: "仅检查实际重启，不检查断网。",
  })] : "当前报告只含断网检查，重启验证仍缺少证据，需用户核对。");
  f.submit("auto", { text: "只看重启，需要真实的重启测试证据。" });
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  const action = f.pa.get("SELECT * FROM pa_actions")!;
  const linked = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: m.revision, decision: "confirm",
  }, false)) as { taskId: string; assignmentId: string; grantId: string };
  const other = writeTransaction(f.pa.db, () => f.store.enqueue(linked.taskId, "codex", "PRIVATE_MANUAL_INSTRUCTION", null));
  writeTransaction(f.pa.db, () => f.pa.link(m, linked.taskId, other.assignmentId, "full"));
  f.store.succeed(linked.assignmentId, "断网测试通过");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  f.store.succeed(other.assignmentId, "PRIVATE_NEIGHBOR_REPORT");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));

  const current = f.claim();
  assert.equal(JSON.parse(current.data).assignmentId, linked.assignmentId);
  await f.run(current);
  const wire = f.requests[1].messages.at(-1).content[0].text;
  const context = JSON.parse(wire).authorizedContext;
  assert.equal(context.acceptanceGoal.status, "current_confirmed");
  assert.equal(context.acceptanceGoal.confirmedRevision, m.revision);
  assert.equal(context.acceptanceGoal.userRequirements, "只看重启，需要真实的重启测试证据。");
  assert.equal(context.acceptanceGoal.confirmedInstruction, "仅检查实际重启，不检查断网。");
  assert.match(wire, /断网测试通过/);
  assert.match(wire, /证据不完整/);
  assert.doesNotMatch(wire, /PRIVATE_NEIGHBOR_REPORT|PRIVATE_MANUAL_INSTRUCTION/);
  assert(!wire.includes(other.assignmentId));
  const state = f.pa.get("SELECT decision FROM pa_events WHERE id=?", current.id)!;
  const answer = f.pa.get("SELECT text FROM pa_events WHERE id=?", state.decision)!;
  assert.match(answer.text, /重启验证仍缺少证据/);

  const handoff = f.claim();
  assert.equal(JSON.parse(handoff.data).assignmentId, other.assignmentId);
  await f.run(handoff);
  const manualWire = f.requests[2].messages.at(-1).content[0].text;
  const manualGoal = JSON.parse(manualWire).authorizedContext.acceptanceGoal;
  assert.equal(manualGoal.sourceKind, "confirmed_mandate_goal_for_manual_link");
  assert.equal(manualGoal.confirmedInstruction, context.acceptanceGoal.confirmedInstruction);
  assert.doesNotMatch(manualWire, /PRIVATE_MANUAL_INSTRUCTION|断网测试通过/);
});

test("委托改口后拒绝用过期确认条件判定新目标", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : []);
  const { m, linked } = await confirmedFixture(f);
  f.submit("bound", { mandateId: m.id, revision: m.revision, text: "改为只看重启" });
  const revised = f.pa.mandate(m.id);
  assert.equal(revised.goalRevision, revised.revision);
  assert(revised.goalRevision > m.goalRevision);
  await f.run();
  f.store.succeed(linked.assignmentId, "旧检查通过");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const notice = f.claim();
  await f.run(notice);
  // Do not ask the model for an acceptance decision against an obsolete goal.
  assert.equal(f.requests.length, 2);
  const row = f.pa.get("SELECT decision FROM pa_events WHERE id=?", notice.id)!;
  const answer = f.pa.get("SELECT text,data FROM pa_events WHERE id=?", row.decision)!;
  assert.match(answer.text, /委托已修订/);
  assert.match(answer.text, /验收待用户核对/);
  assert.equal(JSON.parse(answer.data).acceptance, "needs_review");
});

test("目标来源丢失或没有有效正文时保留待核对，不调用模型作验收结论", async t => {
  for (const scenario of ["missing-goal", "missing-evidence"]) await t.test(scenario, async t => {
    const f = await fixture(t, () => [fullDraft]);
    const { linked } = await confirmedFixture(f);
    if (scenario === "missing-goal") {
      const action = f.pa.get("SELECT inputId FROM pa_actions")!;
      f.pa.run("DELETE FROM pa_sources WHERE source=? AND requestId=?", action.inputId, action.inputId);
    }
    f.store.succeed(linked.assignmentId, scenario === "missing-goal" ? "执行通过" : "   ");
    writeTransaction(f.pa.db, () => scanSettled(f.pa));
    const notice = f.claim();
    await f.run(notice);
    assert.equal(f.requests.length, 1);
    const row = f.pa.get("SELECT decision FROM pa_events WHERE id=?", notice.id)!;
    const answer = f.pa.get("SELECT text,data FROM pa_events WHERE id=?", row.decision)!;
    assert.match(answer.text, /验收待用户核对/);
    assert.equal(JSON.parse(answer.data).acceptance, "needs_review");
    assert.match(answer.text, scenario === "missing-goal" ? /来源不可核对/ : /缺少可核对的授权正文/);
  });
});


test("暂停期间两次派发交付，恢复后保留原验收目标且分别总结一次", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : "证据已到达，继续核对确认要求。");
  const { m, linked } = await confirmedFixture(f);
  const second = writeTransaction(f.pa.db, () => f.store.enqueue(linked.taskId, "codex", "手动续测", null));
  writeTransaction(f.pa.db, () => f.pa.link(m, linked.taskId, second.assignmentId, "full"));

  writeTransaction(f.pa.db, () => f.pa.mutate("control", m.id, { revision: m.revision, action: "pause" }));
  const paused = f.pa.mandate(m.id);
  assert.equal(paused.status, "paused");
  assert(paused.revision > m.revision);
  assert.equal(paused.goalRevision, m.goalRevision);
  f.store.succeed(linked.assignmentId, "PAUSE_REPORT_A");
  f.store.succeed(second.assignmentId, "PAUSE_REPORT_B");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_events WHERE type='notice' AND status='pending'")?.n, 2);
  assert.equal(f.claim(), undefined);
  assert.equal(f.requests.length, 1);

  writeTransaction(f.pa.db, () => f.pa.mutate("control", m.id, { revision: paused.revision, action: "resume" }));
  const resumed = f.pa.mandate(m.id);
  assert.equal(resumed.status, "active");
  assert(resumed.revision > paused.revision);
  assert.equal(resumed.goalRevision, m.goalRevision);

  const a = f.claim();
  await f.run(a);
  const b = f.claim();
  await f.run(b);
  assert.notEqual(a.id, b.id);
  assert.equal(f.claim(), undefined);
  assert.equal(f.requests.length, 3);
  for (const request of f.requests.slice(1)) {
    const context = JSON.parse(request.messages.at(-1).content[0].text).authorizedContext;
    assert.equal(context.acceptanceGoal.status, "current_confirmed");
    assert.equal(context.acceptanceGoal.confirmedRevision, m.revision);
    assert.equal(context.acceptanceGoal.goalRevision, m.goalRevision);
    assert.equal(context.acceptanceGoal.mandateRevision, resumed.revision);
  }
  const notices = f.pa.all("SELECT status,decision,requests FROM pa_events WHERE type='notice'");
  assert.equal(notices.length, 2);
  for (const notice of notices) {
    assert.equal(notice.status, "done");
    assert.equal(notice.requests, 1);
    assert(notice.decision);
  }
  assert.notEqual(notices[0].decision, notices[1].decision);
});

test("已有候选委托时 auto 无法误建第二事项，显式新委托仍可创建", async t => {
  const f = await fixture(t, () => [fullDraft]);
  await confirmedFixture(f);
  const auto = f.submit("auto", { text: "进展怎样" });
  await f.run();
  const autoDecision = f.pa.get("SELECT decision FROM pa_events WHERE id=?", auto.inputId)!;
  assert.match(f.pa.get("SELECT text FROM pa_events WHERE id=?", autoDecision.decision)!.text, /请选择现有委托/);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, 1);
  f.submit("new", { text: "新事项" });
  await f.run();
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 2);
});

test("被追问的草稿提供已预览实际权限，补充保留此前的显式派发引用", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("mode", "proposeDispatch", {
    kind: "project", projectId: "p", tool: "codex", mode: "read-only", instruction: "核对报告",
  })] : "当前草稿模式为 read-only");
  f.submit();
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  const task = f.store.createTask("p", "codex", "关联此派发");
  const old = f.submit("bound", { mandateId: m.id, revision: m.revision, ...task, text: "检查此派发" });
  f.submit("bound", { mandateId: m.id, revision: f.pa.mandate(m.id).revision,
    text: "并说明原草稿权限", projectIds: [], allowTasks: false });
  const claimed = f.claim();
  assert.notEqual(claimed.id, old.inputId);
  await f.run(claimed);
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.previousDraft.mode, "read-only");
  assert.equal(context.previousDraft.modeSource, "explicit");
  assert.equal(context.reference.assignmentId, task.assignmentId);
  assert.equal(context.supplementScopes[0].reference.assignmentId, task.assignmentId);
  assert.equal(context.supplementScopes[0].allowTasks, true);
  assert.equal(context.supplementScopes[1].allowTasks, false);
});

test("两条补充命令指向不同派发时宿主澄清，不增加模型请求", async t => {
  const f = await fixture(t, () => [fullDraft]);
  const { m, linked } = await confirmedFixture(f);
  const other = f.store.createTask("p", "codex", "另一个任务");
  f.submit("bound", { mandateId: m.id, revision: m.revision, taskId: linked.taskId, assignmentId: linked.assignmentId });
  const newer = f.submit("bound", { mandateId: m.id, revision: f.pa.mandate(m.id).revision, ...other });
  await f.run();
  const answer = f.pa.get("SELECT e.data FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", newer.inputId)!;
  assert.equal(JSON.parse(answer.data).clarification, "reference");
  assert.equal(f.requests.length, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, 1);
});

test("跨独立问答多级摘要回读核对原始版本，旧版本和撤权阻止发送", async t => {
  let summaryReference: string;
  let rawReference: string;
  const f = await fixture(t, (_pa, wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return "A级报告摘要";
    if (count === 3) {
      const result = JSON.parse(wire.messages.at(-1).content[0].text).authorizedContext.referencedInputs[0];
      assert.equal(result.text, "A级报告摘要");
      summaryReference = result.reference;
      assert.equal(result.references.length, 1);
      rawReference = result.originalSources[0];
      return [call("leaf", "readResultSection", { reference: rawReference, section: "first" })];
    }
    if (count === 4) {
      const page = JSON.parse(wire.messages.at(-1).content);
      assert.match(page.text, /原始正文/);
      return "B级报告摘要";
    }
    if (count === 5) {
      const result = JSON.parse(wire.messages.at(-1).content[0].text).authorizedContext.referencedInputs[0];
      assert.equal(result.text, "B级报告摘要");
      assert(result.references.includes(summaryReference));
      assert.deepEqual(result.originalSources, [rawReference]);
      return [call("summary", "readResultSection", { reference: summaryReference, section: "summary" })];
    }
    if (count === 6) {
      const page = JSON.parse(wire.messages.at(-1).content);
      assert.equal(page.text, "A级报告摘要");
      assert.deepEqual(page.originalSources, [rawReference]);
      return "C级报告摘要";
    }
    return "意外模型调用";
  });
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "原始正文");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const notice = f.claim();
  await f.run(notice);
  const answer = (id: string) => f.pa.get("SELECT decision FROM pa_events WHERE id=?", id)!.decision;
  const a = answer(notice.id);
  const b = f.submit("question", { referenceInputId: a, projectIds: [], allowTasks: false });
  await f.run();
  const c = f.submit("question", { referenceInputId: answer(b.inputId), projectIds: [], allowTasks: false });
  await f.run();
  const cAnswer = answer(c.inputId);
  assert.equal(f.requests.length, 6);
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE id=?", cAnswer)?.text, "C级报告摘要");

  f.pa.run("UPDATE results SET text='变更后的原始正文' WHERE assignment_id=?", linked.assignmentId);
  f.submit("question", { referenceInputId: cAnswer, projectIds: [], allowTasks: false });
  await assert.rejects(f.run(), /版本已变化/);
  assert.equal(f.requests.length, 6);
  f.pa.run("UPDATE pa_grants SET active=0 WHERE id=?", linked.grantId);
  for (const id of [a, answer(b.inputId), cAnswer])
    assert.deepEqual({ ...f.pa.get("SELECT text,status FROM pa_events WHERE id=?", id) }, { text: "", status: "revoked" });
});

test("同名项目时模型不能替用户确定目标，明确选择一个后才保存草稿", async t => {
  const f = await fixture(t, () => [draft], true);
  const first = f.submit("auto", { projectIds: ["p", "other"] });
  await f.run();
  const answer = f.pa.get("SELECT e.text,e.data FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", first.inputId)!;
  assert.match(answer.text, /同名目标/);
  assert.deepEqual(JSON.parse(answer.data).candidates.map((candidate: any) => candidate.projectId).sort(), ["other", "p"]);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_mandates")?.n, 0);
  f.submit("new", { projectIds: ["p"] });
  await f.run();
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions WHERE status='pending'")?.n, 1);
});

test("摘要引用在模型响应前换原始版本或撤权，迟到答复无法提交", async t => {
  for (const change of ["version", "revoke"]) await t.test(change, async t => {
    let assignmentId: string;
    let grantId: string;
    const f = await fixture(t, (pa, _wire, count) => {
      if (count === 1) return [fullDraft];
      if (count === 2) return "报告摘要";
      if (change === "version") pa.run("UPDATE results SET text='新报告' WHERE assignment_id=?", assignmentId);
      else pa.run("UPDATE pa_grants SET active=0 WHERE id=?", grantId);
      return "迟到答复不可提交";
    });
    const { linked } = await confirmedFixture(f);
    ({ assignmentId, grantId } = linked);
    f.store.succeed(assignmentId, "初始报告");
    writeTransaction(f.pa.db, () => scanSettled(f.pa));
    const notice = f.claim();
    await f.run(notice);
    const answer = f.pa.get("SELECT decision FROM pa_events WHERE id=?", notice.id)!.decision;
    const question = f.submit("question", { referenceInputId: answer, projectIds: [], allowTasks: false });
    await assert.rejects(f.run(), /PA/);
    assert.equal(f.pa.get("SELECT decision FROM pa_events WHERE id=?", question.inputId)!.decision, null);
    assert.equal(f.pa.get("SELECT 1 FROM pa_events WHERE text='迟到答复不可提交'"), undefined);
  });
});

test("修订后手动纳入 A2 使用用户重新确认的条件，A3 与旧目标不进入模型", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : "继续核对");
  const { m, linked } = await confirmedFixture(f);
  f.submit("bound", { mandateId: m.id, revision: m.revision, text: "改为只检查实际重启" });
  await f.run();
  const revised = f.pa.mandate(m.id);
  const a2 = f.store.enqueue(linked.taskId, "codex", "PRIVATE_MANUAL_A2", null);
  const a3 = f.store.enqueue(linked.taskId, "codex", "PRIVATE_MANUAL_A3", null);
  f.store.succeed(a2.assignmentId, "A2 重启验证结果");
  f.store.succeed(a3.assignmentId, "A3_UNAUTHORIZED_RESULT");
  writeTransaction(f.pa.db, () => f.pa.link(revised, linked.taskId, a2.assignmentId, "full", null, "要求实际重启记录"));
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  await f.run();
  const wire = f.requests[2].messages.at(-1).content[0].text;
  const goal = JSON.parse(wire).authorizedContext.acceptanceGoal;
  assert.equal(goal.sourceKind, "explicit_manual_link_goal");
  assert.equal(goal.confirmedInstruction, "要求实际重启记录");
  assert.match(wire, /A2 重启验证结果/);
  assert.doesNotMatch(wire, /A3_UNAUTHORIZED_RESULT|PRIVATE_MANUAL/);
});

test("两个背景总结与前台问答同时到达，后台只占一个槽位", async t => {
  const pending: { mode: string; finish: (value: string) => void }[] = [];
  let released = false;
  const f = await fixture(t, (_pa, wire, count) => {
    if (count <= 2) return [fullDraft];
    if (released) return "完成核对";
    const mode = JSON.parse(wire.messages.at(-1).content[0].text).authorizedContext.mode;
    return new Promise<string>(finish => pending.push({ mode, finish }));
  });
  t.after(() => {
    released = true;
    for (const started of pending) started.finish("完成核对");
  });
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "第一份报告");
  f.submit("new", { text: "第二个事项" });
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates ORDER BY rowid DESC LIMIT 1")!;
  const action = f.pa.get("SELECT * FROM pa_actions WHERE mandateId=?", m.id)!;
  const second = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: m.revision, decision: "confirm",
  }, false));
  f.store.succeed(second.assignmentId, "第二份报告");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const question = f.submit("question", { projectIds: [], allowTasks: false });
  f.pa.wake();
  const until = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("未达到预期调度状态");
  };
  await until(() => pending.length === 2);
  assert.deepEqual(pending.map(entry => entry.mode).sort(), ["notice", "question"]);
  assert.equal(f.pa.active.size, 2);
  assert.equal([...f.pa.active.values()].filter(active => active.background).length, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_events WHERE type='notice' AND status='pending'")?.n, 1);
  pending.find(entry => entry.mode === "question")!.finish("回答");
  await until(() => f.pa.get("SELECT status FROM pa_events WHERE id=?", question.inputId)?.status === "done" && f.pa.active.size === 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2);
  pending.find(entry => entry.mode === "notice")!.finish("第一份总结完成");
  await until(() => pending.length === 3);
  assert.equal(pending[2].mode, "notice");
  assert.equal(f.pa.active.size, 1);
  pending[2].finish("第二份总结完成");
  await until(() => f.pa.get("SELECT COUNT(*) AS n FROM pa_events WHERE type='notice' AND status='done'")?.n === 2);
});

test("答复、澄清、提案提交前领取丢失可重领，提交后重放不改变决定与预算", async t => {
  for (const type of ["answer", "clarification", "proposal"]) await t.test(type, async t => {
    const f = await fixture(t, pa => {
      const event = pa.get("SELECT * FROM pa_events WHERE status='running'")!;
      if (event.requests === 1) pa.run("UPDATE pa_events SET lease='old-lease-lost' WHERE id=?", event.id);
      return type === "answer" ? "正常回答" : [draft];
    }, type === "clarification");
    const input = f.submit(type === "answer" ? "question" : "auto",
      type === "clarification" ? { projectIds: ["p", "other"] } : {});
    const old = f.claim();
    await assert.rejects(f.run(old), /PA/);
    const interrupted = f.pa.get("SELECT * FROM pa_events WHERE id=?", input.inputId)!;
    assert.equal(interrupted.decision, null);
    assert.equal(interrupted.requests, 1);
    // Simulate reacquisition after the previous owner has died.
    f.pa.run("UPDATE pa_events SET status='pending',lease=NULL WHERE id=?", old.id);
    const recovered = f.claim();
    assert.equal(recovered.deadline, old.deadline);
    await f.run(recovered);
    const saved = f.pa.get("SELECT * FROM pa_events WHERE id=?", input.inputId)!;
    assert.equal(saved.status, "done");
    assert.equal(saved.requests, 2);
    assert(saved.decision);
    const decision = f.pa.get("SELECT * FROM pa_events WHERE id=?", saved.decision)!;
    assert.equal(decision.type, type === "proposal" ? "proposal" : "answer");
    if (type === "clarification") assert.equal(JSON.parse(decision.data).clarification, "target");
    assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, type === "proposal" ? 1 : 0);
    await assert.rejects(f.run(old), /领取/);
    await assert.rejects(f.run(recovered), /领取/);
    assert.equal(f.requests.length, 2);
    assert.equal(f.pa.get("SELECT decision FROM pa_events WHERE id=?", input.inputId)?.decision, saved.decision);
  });
});

test("摘要被改写为自引用后拒绝回读，循环或旧引用不会送入模型", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "独立摘要" : "意外模型调用");
  const q = f.submit("question", { projectIds: [], allowTasks: false });
  await f.run();
  const row = f.pa.get("SELECT e.* FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", q.inputId)!;
  const version = digest([row.id, row.scope, row.type, row.text, row.data, row.grantId]);
  const oldReference = "summary:" + row.id + ":" + version;
  f.pa.source(row.scope, row.grantId, row.id, oldReference, version);
  f.pa.run("UPDATE pa_events SET data=? WHERE id=?", JSON.stringify({ references: [oldReference], originalSources: [] }), row.id);
  f.submit("question", { referenceInputId: row.id, projectIds: [], allowTasks: false });
  await assert.rejects(f.run(), /摘要版本已变化/);
  assert.equal(f.requests.length, 1);
});

test("引用输入只投影选中的用户正文，引用答复才提供摘要及回读引用", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "ANSWER_ONLY_PRIVATE" : "已读取指定引用");
  const original = f.submit("question", { text: "INPUT_ONLY_PRIVATE", projectIds: [], allowTasks: false });
  await f.run();
  const answerId = f.pa.get("SELECT decision FROM pa_events WHERE id=?", original.inputId)!.decision;
  f.submit("question", { referenceInputId: original.inputId, projectIds: [], allowTasks: false });
  await f.run();
  const inputWire = f.requests[1].messages.at(-1).content[0].text;
  const input = JSON.parse(inputWire).authorizedContext.referencedInputs[0];
  assert.equal(input.id, original.inputId);
  assert.equal(input.type, "input");
  assert.equal(input.text, "INPUT_ONLY_PRIVATE");
  // The conversation history may carry the answer; the citation itself must not.
  assert.doesNotMatch(JSON.stringify(input), /ANSWER_ONLY_PRIVATE/);
  f.submit("question", { referenceInputId: answerId, projectIds: [], allowTasks: false });
  await f.run();
  const answerWire = f.requests[2].messages.at(-1).content[0].text;
  const answer = JSON.parse(answerWire).authorizedContext.referencedInputs[0];
  assert.equal(answer.id, answerId);
  assert.equal(answer.type, "answer");
  assert.equal(answer.text, "ANSWER_ONLY_PRIVATE");
  assert.match(answer.reference, /^summary:/);
  assert.doesNotMatch(JSON.stringify(answer), /INPUT_ONLY_PRIVATE/);
});

test("已消费的补充要求在后续追问和验收中保留完整适用输入", async t => {
  for (const checkType of ["history", "acceptance"]) await t.test(checkType, async t => {
    const f = await fixture(t, (_pa, _wire, count) => count <= 2 ? [fullDraft] : "继续核对");
    f.submit();
    await f.run();
    const m = f.pa.get("SELECT * FROM pa_mandates")!;
    f.submit("bound", { mandateId: m.id, revision: m.revision, text: "FIRST_REQUIREMENT 必须进行实际重启" });
    f.submit("bound", { mandateId: m.id, revision: f.pa.mandate(m.id).revision,
      text: "LATEST_REQUIREMENT 另外检查日志" });
    await f.run();
    const active = f.pa.mandate(m.id);
    if (checkType === "history") {
      f.submit("bound", { mandateId: m.id, revision: active.revision, text: "请问之前的要求是什么" });
    } else {
      const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
      const linked = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
        digest: action.digest, revision: active.revision, decision: "confirm",
      }, false));
      f.store.succeed(linked.assignmentId, "重启和日志报告");
      writeTransaction(f.pa.db, () => scanSettled(f.pa));
    }
    await f.run();
    const context = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext;
    const effectiveInput = checkType === "history"
      ? context.history.find((item: any) => item.type === "input" && item.text.includes("LATEST_REQUIREMENT")).text
      : context.acceptanceGoal.userRequirements;
    assert.match(effectiveInput, /FIRST_REQUIREMENT/);
    assert.match(effectiveInput, /LATEST_REQUIREMENT/);
  });
});

test("多派发任务列表与待办列表分页在真实 Pi 请求中无跳项", async t => {
  for (const tool of ["listTasks", "listPending"]) await t.test(tool, async t => {
    const pages: any[] = [];
    const f = await fixture(t, (_pa, wire, count) => {
      if (count === 1) return [call("page1", tool, { limit: 8 })];
      const page = JSON.parse(wire.messages.at(-1).content);
      pages.push(page);
      return page.nextCursor ? [call("page" + count, tool, { limit: 8, cursor: page.nextCursor })] : "查询结束";
    });
    const ids: string[] = [];
    for (let index = 0; index < 5; index++) {
      const task = f.store.createTask("p", "codex", "事项" + index);
      ids.push(task.taskId);
      for (let assignment = 1; assignment < 3; assignment++)
        f.store.enqueue(task.taskId, "codex", "补测", null);
    }
    f.submit("question");
    await f.run();
    assert(pages.length >= 2);
    assert(pages[0].items.length < ids.length);
    assert.deepEqual(pages.flatMap(page => page.items.map((item: any) => item.id)), ids.sort());
    for (const page of pages) {
      if (page.nextCursor) assert.equal(page.nextCursor, page.items.at(-1).id);
      for (const item of page.items) assert.equal(item.assignments.length, 3);
      assert(Buffer.byteLength(JSON.stringify(page)) <= 1280);
    }
  });
});

test("目标大小写混合时排序和游标使用相同顺序", async t => {
  const pages: any[] = [];
  const f = await fixture(t, (_pa, wire, count) => {
    if (count === 1) return [call("first", "listTargets", { limit: 1 })];
    const page = JSON.parse(wire.messages.at(-1).content);
    pages.push(page);
    return page.nextCursor ? [call("next", "listTargets", { limit: 1, cursor: page.nextCursor })] : "完成";
  }, true, "Z");
  f.submit("question", { projectIds: ["p", "Z"] });
  await f.run();
  assert.deepEqual(pages.flatMap(page => page.items.map((item: any) => item.id)), ["Z", "p"]);
});

test("无法核实本机会话身份时续聊保留原任务手动指引", async t => {
  let linked: any;
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : [
    call("continue", "proposeContinuation", { taskId: linked.taskId, assignmentId: linked.assignmentId, instruction: "补充重启验证" }),
  ]);
  const confirmed = await confirmedFixture(f);
  linked = confirmed.linked;
  f.store.succeed(linked.assignmentId, "已交付");
  const input = f.submit("bound", { mandateId: confirmed.m.id, revision: confirmed.m.revision, text: "补测" });
  await f.run();
  const answer = f.pa.get("SELECT e.* FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", input.inputId)!;
  assert.equal(answer.type, "answer");
  assert.match(answer.text, /原任务手动续聊/);
  assert.match(answer.text, /补充重启验证/);
  assert.equal(JSON.parse(answer.data).assignmentId, linked.assignmentId);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM pa_actions")?.n, 1);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 1);
});

test("明确替代未消费输入后旧要求和引用不会在追问及验收中复活", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count <= 2 ? [fullDraft] : "继续核对");
  f.submit();
  await f.run();
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  const task = f.store.createTask("p", "codex", "暂时引用");
  f.store.succeed(task.assignmentId, "引用任务完成");
  const old = f.submit("bound", { mandateId: m.id, revision: m.revision, text: "REPLACED_REQUIREMENT", ...task });
  f.submit("bound", { mandateId: m.id, revision: f.pa.mandate(m.id).revision,
    text: "REPLACEMENT_CURRENT", replaceEarlier: old.inputId });
  await f.run();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", old.inputId)?.status, "replaced");
  const wire = f.requests[1].messages.at(-1).content[0].text;
  assert.match(wire, /REPLACEMENT_CURRENT/);
  assert.doesNotMatch(wire, /REPLACED_REQUIREMENT/);
  assert(!wire.includes(task.assignmentId));
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const linked = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: f.pa.mandate(m.id).revision, decision: "confirm",
  }, false));
  f.store.succeed(linked.assignmentId, "当前验收报告");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  await f.run();
  const context = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.acceptanceGoal.userRequirements, "REPLACEMENT_CURRENT");
  f.submit("bound", { mandateId: m.id, revision: f.pa.mandate(m.id).revision, text: "之前的要求是什么" });
  await f.run();
  const historyWire = f.requests[3].messages.at(-1).content[0].text;
  assert.match(historyWire, /REPLACEMENT_CURRENT/);
  assert.doesNotMatch(historyWire, /REPLACED_REQUIREMENT/);
});

test("明确引用的用户输入末尾限制完整送到模型", async t => {
  const f = await fixture(t, () => "已读取");
  const originalText = "背景".repeat(500) + "不得修改配置";
  const original = f.submit("question", { text: originalText, projectIds: [], allowTasks: false });
  await f.run();
  f.submit("question", { text: "根据这条要求给出建议", referenceInputId: original.inputId,
    projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.referencedInputs[0].text, originalText);
  assert.match(context.referencedInputs[0].text, /不得修改配置$/);
});

test("明确引用输入与本次要求合计超预算时拒绝请求，尾部约束不静默裁剪", async t => {
  const f = await fixture(t, () => "已读取");
  const original = f.submit("question", { text: "甲".repeat(1000) + "不得修改配置", projectIds: [], allowTasks: false });
  await f.run();
  const next = f.submit("question", { text: "乙".repeat(700), referenceInputId: original.inputId,
    projectIds: [], allowTasks: false });
  await assert.rejects(f.run(), /当前输入及必要约束超出上下文预算/);
  assert.equal(f.requests.length, 1);
  const current = f.pa.get("SELECT requests,decision FROM pa_events WHERE id=?", next.inputId)!;
  assert.equal(current.requests, 0);
  assert.equal(current.decision, null);
});

test("V2.4.2 编辑并确认旧草稿后当前目标与后续请求不再包含被替代要求", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("draft", "proposeDispatch", {
    kind: "project", projectId: "p", tool: "codex", instruction: "OLD_WRITE_CONFIG",
  })] : "核对当前目标");
  f.submit("auto", { text: "OLD_WRITE_CONFIG" });
  await f.run();
  const old = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const edited = writeTransaction(f.pa.db, () => f.pa.action(old.id, {
    revision: old.revision, payload: { instruction: "ONLY_INSPECT_CONFIG" },
  }, true));
  const action = f.pa.get("SELECT * FROM pa_actions WHERE id=?", edited.actionId)!;
  writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false));
  f.submit("bound", { mandateId: action.mandateId, revision: action.revision, text: "现在目标是什么？" });
  await f.run();
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert.match(JSON.stringify(context), /ONLY_INSPECT_CONFIG/);
  assert.doesNotMatch(JSON.stringify(context), /OLD_WRITE_CONFIG/);
});

test("V2.4.2 任务状态授权不能读取其他委托的原始输入或标题", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [draft] : "已有任务");
  f.submit("auto", { text: "PRIVATE_USER_ONLY_NOTE" });
  await f.run();
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false));
  f.submit("auto", { text: "查询这个项目的状态" });
  await f.run();
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert(context.candidates.some((item: any) => item.id === action.mandateId));
  assert.doesNotMatch(JSON.stringify(context), /PRIVATE_USER_ONLY_NOTE/);
});

test("V2.5 首答后正常结算仍可确认，实质报告及异常变化阻止旧行动", async t => {
  for (const settlement of ["normal", "normal-repreview", "report", "stopped", "timeout", "unknown"] as const) {
    await t.test(settlement, async t => {
      let linked: any;
      const f = await fixture(t, (_pa, _wire, count) => {
        if (count === 1) return [fullDraft];
        if (count === 2) return [call("result", "getResult", { taskId: linked.taskId, assignmentId: linked.assignmentId })];
        return [call("next", "proposeDispatch", {
          kind: "project", projectId: "p", tool: "codex", instruction: "基于测试结果继续",
        })];
      });
      ({ linked } = await confirmedFixture(f));
      f.pa.run("UPDATE assignments SET state='running' WHERE id=?", linked.assignmentId);
      f.store.succeed(linked.assignmentId, "首次测试通过", { id: "root", scope: "x" }, undefined, undefined,
        undefined, undefined, undefined, true, undefined, undefined, undefined, undefined, undefined, true);
      const m = f.pa.get("SELECT * FROM pa_mandates")!;
      f.submit("bound", { mandateId: m.id, revision: m.revision });
      await f.run();
      const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
      const frozen = JSON.parse(action.evidence);
      assert.equal(frozen.filter((item: any) => !item.reference.startsWith("status:")).length, 1);
      assert(frozen.every((item: any) => item.grantId === linked.grantId));
      const feedback = settlement === "report"
        ? { parts: [], subagents: [{ sessionId: "root", parentId: "root", text: "后台复测失败" }] }
        : settlement === "stopped" || settlement === "timeout"
          ? { parts: [], background: { outcome: settlement } }
          : undefined;
      const observed = JSON.parse(f.requests[2].messages.find((message: any) => message.role === "tool").content);
      assert.equal(observed.state, "running");
      assert.equal(observed.background, "pending");
      const originalResult = f.pa.get("SELECT id,text FROM results WHERE assignment_id=?", linked.assignmentId);
      f.store.finishDeliveredExecution(linked.assignmentId, feedback as any, undefined, settlement === "unknown");
      assert.deepEqual(f.pa.get("SELECT id,text FROM results WHERE assignment_id=?", linked.assignmentId), originalResult);

      const repreview = () => writeTransaction(f.pa.db, () => f.pa.action(action.id, { revision: action.revision }, true));
      const confirm = (draft: Record<string, any>) => writeTransaction(f.pa.db, () => f.pa.action(draft.id, {
        revision: draft.revision, decision: "confirm", digest: draft.digest,
      }, false));
      if (settlement === "normal") {
        assert(confirm(action).assignmentId);
        return;
      }
      if (settlement === "normal-repreview") {
        const { actionId } = repreview();
        const current = f.pa.get("SELECT * FROM pa_actions WHERE id=?", actionId)!;
        assert(confirm(current).assignmentId);
        return;
      }
      assert.throws(repreview, /依据版本已变化/);
      assert.throws(() => confirm(action), /依据版本已变化/);
      assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 1);
    });
  }
});

test("V2.4.2 已确认行动在证据版本变化后仍可领取执行（确认时已核对）", async t => {
  let linked: any;
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return [call("result", "getResult", { taskId: linked.taskId, assignmentId: linked.assignmentId })];
    return [draft];
  });
  ({ linked } = await confirmedFixture(f));
  f.store.succeed(linked.assignmentId, "已验证", { id: "root", scope: "x" });
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  f.submit("bound", { mandateId: m.id, revision: m.revision });
  await f.run();
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false));
  const unrelated = f.store.createTask("p", "codex", "无关任务");
  f.store.succeed(unrelated.assignmentId, "无关结果");
  assert.doesNotThrow(() => f.pa.validateAssignment(accepted.assignmentId, action.id));
  f.store.saveProcessFeedback(linked.assignmentId, {
    subagents: [{ sessionId: "root", parentId: "root", text: "新报告：复测失败" }],
  } as any);
  assert.doesNotThrow(() => f.pa.validateAssignment(accepted.assignmentId, action.id));
});

test("V2.4.2 跨代转述可定位原结果，行动冻结原始和摘要版本", async t => {
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return "已结算的摘要";
    if (count === 3) return "引用后的摘要";
    return [draft];
  });
  const { linked } = await confirmedFixture(f);
  f.store.succeed(linked.assignmentId, "原始结果");
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  const notice = f.claim();
  await f.run(notice);
  const answer = (id: string) => f.pa.get("SELECT decision FROM pa_events WHERE id=?", id)!.decision;
  const question = f.submit("question", { referenceInputId: answer(notice.id), projectIds: [], allowTasks: false });
  await f.run();
  const referred = answer(question.inputId);
  assert.equal(f.pa.view().events.find((event: any) => event.id === referred).sourceRefs[0].assignmentId, linked.assignmentId);
  f.submit("new", { referenceInputId: referred });
  await f.run();
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const frozen = JSON.parse(action.evidence);
  assert(frozen.some((item: any) => item.grantId === linked.grantId));
  assert.equal(frozen.filter((item: any) => item.reference.startsWith("summary:")).length, 2);
  const earlier = answer(notice.id);
  f.pa.run("UPDATE pa_events SET text='摘要改动' WHERE id=?", earlier);
  assert.equal(f.pa.view().events.find((event: any) => event.id === referred).evidenceChanged, true);
  assert.throws(() => writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false)), /依据版本已变化/);
  f.pa.run("UPDATE pa_events SET text='已结算的摘要' WHERE id=?", earlier);
  const before = f.pa.eventWindow();
  f.pa.run("UPDATE results SET text='版本变化' WHERE assignment_id=?", linked.assignmentId);
  const changed = f.pa.eventWindow(before.snapshot);
  assert.equal(changed.cursor, before.cursor);
  const updated = changed.events!.find(event => event.id === referred)!;
  assert.deepEqual(updated.sourceRefs, []);
  assert.equal(updated.evidenceChanged, true);
  assert.throws(() => writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false)), /依据版本已变化/);
  const view = f.pa.view().events.find((event: any) => event.id === referred);
  assert.equal(view.evidenceChanged, true);
  assert.deepEqual(view.sourceRefs, []);
});

test("V2.4.2 无外部末端证明时可以生成可确认的原任务续聊草稿", async t => {
  let linked: any;
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : [
    call("continue", "proposeContinuation", { taskId: linked.taskId, assignmentId: linked.assignmentId, instruction: "补充重启验证" }),
  ]);
  const confirmed = await confirmedFixture(f);
  linked = confirmed.linked;
  const scope = sessionScopes(f.pa.host.projects.requireActive("p"), f.pa.host.requireTool("codex")).scope;
  f.store.succeed(linked.assignmentId, "完成首次测试", { id: "pa-session", scope });
  const input = f.submit("bound", { mandateId: confirmed.m.id, revision: confirmed.m.revision, text: "继续补测" });
  await f.run();
  const answer = f.pa.get("SELECT e.* FROM pa_events i JOIN pa_events e ON e.id=i.decision WHERE i.id=?", input.inputId)!;
  assert.equal(answer.type, "proposal");
  const action = f.pa.get("SELECT * FROM pa_actions WHERE id=?", JSON.parse(answer.data).actionId)!;
  assert.equal(JSON.parse(action.payload).taskId, linked.taskId);
  assert.equal(JSON.parse(action.payload).assignmentId, linked.assignmentId);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 1);
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false));
  assert.equal(accepted.taskId, linked.taskId);
  assert.notEqual(accepted.assignmentId, linked.assignmentId);
  assert.equal(f.pa.get("SELECT COUNT(*) AS n FROM assignments")?.n, 2);
});

test("V2.4.2 旧库行动仍能识别已记录的依赖并阻止旧确认", async t => {
  let linked: any;
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    if (count === 2) return [call("result", "getResult", { taskId: linked.taskId, assignmentId: linked.assignmentId })];
    return [draft];
  });
  ({ linked } = await confirmedFixture(f));
  f.store.succeed(linked.assignmentId, "旧结果");
  const m = f.pa.get("SELECT * FROM pa_mandates")!;
  f.submit("bound", { mandateId: m.id, revision: m.revision });
  await f.run();
  const pending = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const frozen = JSON.parse(pending.evidence);
  assert.equal(frozen.length, 2);
  const oldDigest = digest([pending.id, pending.mandateId, pending.revision, pending.scope,
    JSON.parse(pending.payload), JSON.parse(pending.snapshot), f.pa.recipient]);
  f.pa.run("UPDATE pa_actions SET digest=? WHERE id=?", oldDigest, pending.id);
  f.pa.db.exec("ALTER TABLE pa_actions DROP COLUMN evidence; ALTER TABLE pa_actions DROP COLUMN confirmedThroughEvent");
  initializePa(f.pa.db);
  assert.deepEqual(JSON.parse(f.pa.get("SELECT evidence FROM pa_actions WHERE id=?", pending.id)!.evidence), frozen);
  assert.throws(() => writeTransaction(f.pa.db, () => f.pa.action(pending.id, {
    revision: pending.revision, digest: oldDigest, decision: "confirm",
  }, false)), /执行设置变化/);
});

test("V2.4.2 A24 手动补测复用最近一次适用的已确认 PA 续聊条件", async t => {
  let linked: any;
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [fullDraft] : count === 2 ? [
    call("continue", "proposeContinuation", { taskId: linked.taskId, assignmentId: linked.assignmentId,
      instruction: "只验收A2重启验证", resultGrant: "full" }),
  ] : "根据当前条件验收");
  const confirmed = await confirmedFixture(f);
  linked = confirmed.linked;
  const scope = sessionScopes(f.pa.host.projects.requireActive("p"), f.pa.host.requireTool("codex")).scope;
  f.store.succeed(linked.assignmentId, "首次报告", { id: "pa-session", scope });
  f.submit("bound", { mandateId: confirmed.m.id, revision: confirmed.m.revision, text: "仅检查重启" });
  await f.run();
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    revision: action.revision, digest: action.digest, decision: "confirm",
  }, false));
  f.store.succeed(accepted.assignmentId, "完成PA续聊", { id: "pa-session", scope });
  const manual = f.store.enqueue(accepted.taskId, "codex", "手动补测私有指令", null);
  f.store.succeed(manual.assignmentId, "手动补测报告");
  const m = f.pa.mandate(confirmed.m.id);
  writeTransaction(f.pa.db, () => f.pa.link(m, accepted.taskId, manual.assignmentId, "full"));
  const pinned = f.pa.get("SELECT actionId,acceptanceActionId,acceptanceRevision FROM pa_task_links WHERE assignmentId=?",
    manual.assignmentId)!;
  assert.equal(pinned.actionId, null);
  assert.equal(pinned.acceptanceActionId, action.id);
  assert.equal(pinned.acceptanceRevision, m.goalRevision);
  writeTransaction(f.pa.db, () => scanSettled(f.pa));
  for (let i = 0; i < 3; i++) {
    const event = f.claim();
    if (!event) break;
    await f.run(event);
  }
  const manualRequest = f.requests.find(wire => JSON.stringify(wire).includes("手动补测报告"));
  assert(manualRequest);
  const goal = JSON.parse(manualRequest.messages.at(-1).content[0].text).authorizedContext.acceptanceGoal;
  assert.equal(goal.confirmedInstruction, "只验收A2重启验证");
  assert.equal(goal.sourceActionId, action.id);
  assert.doesNotMatch(JSON.stringify(manualRequest), /手动补测私有指令|首次报告/);
});

test("V2.4.2 A9/A30 状态查询答复保留历史链接、观察状态，源变化标记过期", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("tasks", "listTasks", {})] : "任务还在排队");
  const task = f.store.createTask("p", "codex", "任务");
  f.submit("question");
  await f.run();
  const answer = () => f.pa.view().events.find(e => e.type === "answer")!;
  assert.deepEqual(answer().sourceRefs, [{ taskId: task.taskId, assignmentId: task.assignmentId, kind: "status", observedState: "queued" }]);
  assert.equal(answer().evidenceChanged, false);
  f.store.succeed(task.assignmentId, "已完成");
  assert.equal(answer().sourceRefs[0].observedState, "queued");
  assert.equal(answer().evidenceChanged, true);
  f.submit("question", { referenceInputId: answer().id, projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.referencedInputs[0].historical, true);
});

test("V2.4.2 A30 空任务列表答复也标注历史查询", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("tasks", "listPending", {})] : "没有待办");
  f.submit("question");
  await f.run();
  const answer = f.pa.get("SELECT data FROM pa_events WHERE type='answer'")!;
  assert.equal(JSON.parse(answer.data).statusQuery, true);
  assert.deepEqual(JSON.parse(answer.data).statusSources, []);
});

test("V2.5 任务状态在模型调用及确认前变化时仍可生成、重预览并执行行动", async t => {
  let task: ReturnType<Store["createTask"]>;
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [call("task", "getTask", { taskId: task.taskId })];
    f.pa.run("UPDATE assignments SET state='starting' WHERE id=?", task.assignmentId);
    return [draft];
  });
  task = f.store.createTask("p", "codex", "实际读取");
  f.submit("new");
  await f.run();
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  assert(actionHasStatusContext(JSON.parse(action.evidence)));
  const projected = f.pa.view().actions.find(row => row.id === action.id)!;
  assert(projected.statusContext);
  assert(!Object.hasOwn(projected, "evidence"));
  f.pa.run("UPDATE assignments SET state='running' WHERE id=?", task.assignmentId);
  const preview = writeTransaction(f.pa.db, () => f.pa.action(action.id, { revision: action.revision }, true));
  f.store.succeed(task.assignmentId, "完成");
  const refreshed = f.pa.get("SELECT * FROM pa_actions WHERE id=?", preview.actionId)!;
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(refreshed.id, {
    revision: refreshed.revision, digest: refreshed.digest, decision: "confirm",
  }, false));
  assert.doesNotThrow(() => f.pa.validateAssignment(accepted.assignmentId, refreshed.id));
  const claimed = f.store.claim(false, (id, actionId) => f.pa.validateAssignment(id, actionId));
  assert.equal(claimed?.assignmentId, accepted.assignmentId);
  // Deleting the task whose status was the evidence does not block the confirmed dispatch.
  f.pa.run("UPDATE tasks SET lifecycle='deleted' WHERE id=?", task.taskId);
  assert.doesNotThrow(() => f.pa.validateAssignment(accepted.assignmentId, refreshed.id));
});

test("V2.4.2 A30 大列表状态来源可核对且跨代不向模型注入完整引用列表", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("tasks", "listTasks", { limit: 8 })] : "状态查询回答");
  // One page must carry more than 24 status references.
  f.pa.config.maxContextTokens = 12_288;
  for (let n = 0; n < 8; n++) {
    const task = f.store.createTask("p", "codex", "任务" + n);
    for (let i = 0; i < 8; i++) f.store.enqueue(task.taskId, "codex", "轮次" + i, null);
  }
  f.submit("question");
  await f.run();
  const answer = f.pa.view().events.find(e => e.type === "answer")!;
  assert(answer.sourceRefs.length > 24);
  assert.equal(answer.evidenceChanged, false);
  f.submit("question", { referenceInputId: answer.id, projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext;
  assert(!JSON.stringify(context).includes("statusSources"));
  assert.equal(context.referencedInputs[0].historical, true);
});

test("V2.5 分页只记录实际送达的状态，已送达状态变化也不阻断行动", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("tasks", "listTasks", { limit: 8 })] : [draft]);
  const allAssignmentIds: string[] = [];
  for (let n = 0; n < 8; n++) {
    const task = f.store.createTask("p", "codex", "任务" + n);
    allAssignmentIds.push(task.assignmentId);
    for (let i = 0; i < 9; i++) allAssignmentIds.push(f.store.enqueue(task.taskId, "codex", "轮次" + i, null).assignmentId);
  }
  f.submit("new");
  await f.run();
  const result = JSON.parse(f.requests[1].messages.find((message: any) => message.role === "tool").content);
  const deliveredIds = result.items.flatMap((item: any) => item.assignments.map((assignment: any) => assignment.assignmentId));
  assert(deliveredIds.length < allAssignmentIds.length);
  const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
  const evidence = JSON.parse(action.evidence);
  assert.deepEqual(evidence.map((item: any) => parseTaskStatusReference(item.reference)?.assignmentId).sort(),
    [...deliveredIds].sort());
  f.store.succeed(allAssignmentIds.find(id => !deliveredIds.includes(id))!, "未送达的记录变化");
  assert.doesNotThrow(() => assertActionEvidence(f.pa, action.scope, evidence));
  f.store.succeed(deliveredIds[0], "已送达的记录变化");
  assert.doesNotThrow(() => assertActionEvidence(f.pa, action.scope, evidence));
});

test("V2.5 初始预算裁剪历史时只给行动绑定实际发送的报告", async t => {
  for (const trimHistory of [false, true]) await t.test(trimHistory ? "历史被裁剪" : "历史保留", async t => {
    let linked: any;
    const f = await fixture(t, (_pa, _wire, count) => {
      if (count === 1) return [fullDraft];
      if (count === 2) return [call("result", "getResult", { taskId: linked.taskId, assignmentId: linked.assignmentId })];
      if (count === 3) return "原始报告".repeat(50);
      return [draft];
    });
    ({ linked } = await confirmedFixture(f));
    f.store.succeed(linked.assignmentId, "已验证", { id: "root", scope: "x" });
    const m = () => f.pa.get("SELECT * FROM pa_mandates")!;
    f.submit("bound", { mandateId: m().id, revision: m().revision });
    await f.run();
    f.submit("bound", { mandateId: m().id, revision: m().revision, text: trimHistory ? "x".repeat(2636) : "补测" });
    await f.run();

    const context = JSON.parse(f.requests[3].messages.at(-1).content[0].text).authorizedContext;
    const action = f.pa.get("SELECT * FROM pa_actions WHERE status='pending'")!;
    const evidence = JSON.parse(action.evidence);
    assert.equal(context.historyTruncated ?? false, trimHistory);
    assert.equal(evidence.some((item: any) => !item.reference.startsWith("status:")), !trimHistory);
    f.store.saveProcessFeedback(linked.assignmentId, {
      subagents: [{ sessionId: "root", parentId: "root", text: "追加报告：失败" }],
    } as any);
    const confirm = () => writeTransaction(f.pa.db, () => f.pa.action(action.id, {
      revision: action.revision, digest: action.digest, decision: "confirm",
    }, false));
    if (trimHistory) assert(confirm().assignmentId);
    else assert.throws(confirm, /依据版本已变化/);
  });
});

test("B02b 同一委托两次总结失败分别关联错误，重试后旧处理不能隐藏新失败", async t => {
  const f = await fixture(t, (_pa, _wire, count) => {
    if (count === 1) return [fullDraft];
    return count < 5 ? "[需核对]\n" : "验证完成";
  });
  f.pa.config.followUp = true;
  const { m, linked } = await confirmedFixture(f);
  const b = writeTransaction(f.pa.db, () => f.store.enqueue(linked.taskId, "codex", "手动补测", null));
  writeTransaction(f.pa.db, () => f.pa.link(m, linked.taskId, b.assignmentId, "full"));
  const processNext = async () => {
    f.pa.wake();
    await Promise.all([...f.pa.active.values()].map(turn => turn.work));
    return f.pa.view().attention!;
  };
  f.store.succeed(linked.assignmentId, "首次检查报告");
  const [first] = await processNext();
  f.store.succeed(b.assignmentId, "补测报告");
  const [same, second] = await processNext();
  assert.deepEqual(same, first);
  assert.notEqual(first.eventId, second.eventId);
  for (const item of [first, second]) {
    assert.equal(item.reason, "summary_failed");
    assert.equal(item.canRetest, false);
    const notice = f.pa.get("SELECT * FROM pa_events WHERE id=?", item.retryOf)!;
    assert.equal(JSON.parse(notice.data).assignmentId, item.assignmentId);
    assert.equal(notice.status, "failed");
    assert.equal(f.pa.get("SELECT text FROM pa_events WHERE id=?", item.eventId)?.text, "PA 总结缺少核对说明");
  }
  const retry = (item: typeof first) => ({
    retryOf: item.retryOf, retrySeq: f.pa.get("SELECT seq FROM pa_events WHERE id=?", item.retryOf)!.seq,
  });
  const oldPage = retry(first);
  f.submit("bound", oldPage);
  const [again, unchanged] = await processNext();
  assert.deepEqual(unchanged, second);
  assert.equal(again.retryOf, first.retryOf);
  assert.notEqual(again.id, first.id);
  assert.notEqual(again.eventId, first.eventId);
  assert.deepEqual(f.pa.mutate("dismiss", "", { ids: [first.id] }), { dismissedIds: [] });
  assert.deepEqual(f.pa.view().attention, [again, second]);
  const calls = f.requests.length;
  assert.throws(() => f.pa.command("inputs", "", {
    ...oldPage, recipient: f.pa.recipient, requestId: "second-tab-retry",
  }), /总结失败记录已更新/);
  assert.throws(() => f.submit("bound", { retryOf: again.retryOf }), /总结失败记录已更新/);
  assert.deepEqual(await processNext(), [again, second]);
  assert.equal(f.requests.length, calls);
  f.submit("bound", retry(again));
  assert.deepEqual(await processNext(), [second]);
  assert.equal(f.pa.all("SELECT id FROM pa_events WHERE text='PA 总结缺少核对说明'").length, 3);
});

test("长期授权默认只含个人助理，写入时校验目标，未迁移的旧接收方记录回到默认", async t => {
  const f = await fixture(t, () => "好的");
  const assistant = f.pa.targets().filter(target => target.kind === "assistant").map(target => target.projectId);
  assert.deepEqual(f.pa.standing(), { projectIds: assistant, allowTasks: false, configured: false });
  assert.throws(() => writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["missing"], allowTasks: false })), /目标不存在/);
  assert.throws(() => writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["p"] })), /任务状态/);
  writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["p"], allowTasks: true }));
  assert.deepEqual(f.pa.standing(), { projectIds: ["p"], allowTasks: true, configured: true });
  f.pa.run("UPDATE pa_standing SET recipient='old-recipient'");
  assert.deepEqual(f.pa.standing(), { projectIds: assistant, allowTasks: false, configured: false, recipientChanged: true });
  // Starting under the new model carries the scope over, even with no grants yet.
  writeTransaction(f.pa.db, () => f.pa.adoptRecipient());
  assert.deepEqual(f.pa.standing(), { projectIds: ["p"], allowTasks: true, configured: true });
});

test("更换模型后沿用对话、可见范围和草稿，已确认的派发仍可执行", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "FIRST_ANSWER" : count === 2 ? [draft] : "好的");
  f.submit("question", { text: "FIRST_TOPIC", projectIds: ["p"], allowTasks: true });
  await f.run();
  f.submit();
  await f.run();
  let view = f.pa.view();
  const confirmed = view.actions![0];
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(confirmed.id, {
    digest: confirmed.digest, revision: view.mandates[0].revision, decision: "confirm" }, false)) as any;
  // Simulate the previous model: grants, scope and action digests were bound to it.
  const real = f.pa.recipient;
  f.pa.recipient = "old-recipient";
  writeTransaction(f.pa.db, () => f.pa.adoptRecipient());
  f.pa.recipient = real;
  assert.throws(() => f.pa.validateAssignment(accepted.assignmentId, confirmed.id));
  assert.equal(writeTransaction(f.pa.db, () => f.pa.adoptRecipient()), true);
  assert.doesNotThrow(() => f.pa.validateAssignment(accepted.assignmentId, confirmed.id));
  assert.deepEqual(f.pa.standing(), { projectIds: ["p"], allowTasks: true, configured: true });
  f.submit("question", { text: "接着聊", projectIds: ["p"], allowTasks: true });
  await f.run();
  const context = JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
  assert.deepEqual(context.conversation.slice(0, 2).map((item: any) => item.text), ["FIRST_TOPIC", "FIRST_ANSWER"]);
});

test("停止读取某次派发的结果只收窄该链接，委托和对话保持不变", async t => {
  const f = await fixture(t, () => [draft]);
  f.submit();
  await f.run();
  let view = f.pa.view();
  const action = view.actions![0];
  writeTransaction(f.pa.db, () => f.pa.action(action.id, { digest: action.digest, revision: view.mandates[0].revision, decision: "confirm" }, false));
  view = f.pa.view();
  const m = view.mandates[0];
  const link = m.links[0];
  assert.equal(link.resultGrant, "first");
  const texts = () => f.pa.all("SELECT text FROM pa_events WHERE mandateId=? ORDER BY rowid", m.id).map(row => row.text);
  const before = texts();
  writeTransaction(f.pa.db, () => f.pa.mutate("links", m.id, { taskId: link.taskId, assignmentId: link.assignmentId, resultGrant: "status", revision: m.revision }));
  view = f.pa.view();
  assert.equal(view.mandates[0].links[0].resultGrant, "status");
  assert.equal(view.mandates[0].links[0].active, 1);
  assert.equal(view.mandates[0].title, m.title);
  assert.deepEqual(texts(), before);
});

test("清除闲聊只清空未归属委托的消息正文，由闲聊创建的委托照常保留", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "CHAT_ANSWER" : [draft]);
  f.submit("question", { text: "CHAT_TOPIC", projectIds: [], allowTasks: false });
  await f.run();
  f.submit();
  await f.run();
  const mandate = f.pa.view().mandates[0];
  const before = f.pa.all("SELECT text,status FROM pa_events WHERE mandateId=? ORDER BY rowid", mandate.id);
  const pending = writeTransaction(f.pa.db, () => f.pa.input({ mode: "question", text: "STILL_PENDING" }));
  const result = writeTransaction(f.pa.db, () => f.pa.mutate("clear-chat", "", {}));
  assert.ok(result.cleared >= 2);
  assert.equal(f.pa.all("SELECT 1 FROM pa_events WHERE text IN ('CHAT_TOPIC','CHAT_ANSWER')").length, 0);
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", pending.inputId)!.status, "pending");
  assert.deepEqual(f.pa.all("SELECT text,status FROM pa_events WHERE mandateId=? ORDER BY rowid", mandate.id), before);
  const view = f.pa.view();
  assert.equal(view.mandates[0].title, mandate.title);
  assert.equal(view.actions!.filter(a => a.status === "pending").length, 1);
});

test("闲聊消息按顺序领取，连续发送时后一条看到前一条的答复", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "FIRST_ANSWER" : "好的");
  f.submit("question", { text: "FIRST_TOPIC", projectIds: [], allowTasks: false });
  f.submit("question", { text: "接着刚才的", projectIds: [], allowTasks: false });
  const first = f.claim();
  assert.equal(writeTransaction(f.pa.db, () => f.pa.claim(true)), undefined);
  await f.run(first);
  await f.run();
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert.deepEqual(context.conversation.map((item: any) => item.text), ["FIRST_TOPIC", "FIRST_ANSWER"]);
});

test("回答进行中清除闲聊不会让这次回答失败；被未确认草稿引用的答复暂时保留", async t => {
  const f = await fixture(t, (pa, _wire, count) => {
    if (count === 2) writeTransaction(pa.db, () => pa.mutate("clear-chat", "", {}));
    return count === 1 ? "FIRST_ANSWER" : "SECOND_ANSWER";
  });
  f.submit("question", { text: "FIRST_TOPIC", projectIds: [], allowTasks: false });
  await f.run();
  const second = f.submit("question", { text: "SECOND_TOPIC", projectIds: [], allowTasks: false });
  await f.run();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", second.inputId)!.status, "done");
  assert.equal(f.pa.all("SELECT 1 FROM pa_events WHERE text='FIRST_TOPIC'").length, 0);
  // An unconfirmed draft citing a chat answer keeps that answer through a clear.
  const answer = f.pa.get("SELECT id FROM pa_events WHERE text='SECOND_ANSWER'")!.id;
  const m = f.pa.run("INSERT INTO pa_mandates(id,title,revision,status,scope,goalRevision) VALUES('mx','x',1,'active','sx',0)");
  assert.ok(m);
  f.pa.run(`INSERT INTO pa_actions(id,mandateId,revision,scope,inputId,payload,snapshot,digest,evidence,status)
    VALUES('ax','mx',1,'sx',?,'{}','{}','d',?,'pending')`, second.inputId, JSON.stringify([{ reference: `summary:${answer}:v`, version: "v" }]));
  const result = writeTransaction(f.pa.db, () => f.pa.mutate("clear-chat", "", {}));
  assert.equal(f.pa.get("SELECT text FROM pa_events WHERE id=?", answer)!.text, "SECOND_ANSWER");
  assert.ok(result.kept >= 1);
});

test("回答过程中缩小可见范围不会让这次回答失败", async t => {
  const f = await fixture(t, (pa, _wire, count) => {
    if (count === 1) {
      writeTransaction(pa.db, () => pa.setStanding({ projectIds: ["p"], allowTasks: true }));
      return [call("targets", "listTargets", {})];
    }
    return "好的";
  }, true);
  const sent = f.submit("question", { projectIds: ["p", "other"], allowTasks: true });
  await f.run();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", sent.inputId)!.status, "done");
});

test("清除闲聊会保留待处理消息间接引用的答复", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? "ANSWER_Y" : "ANSWER_X");
  f.submit("question", { text: "TOPIC_Y", projectIds: [], allowTasks: false });
  await f.run();
  f.submit("question", { text: "TOPIC_X", projectIds: [], allowTasks: false });
  await f.run();
  const id = (text: string) => f.pa.get("SELECT id FROM pa_events WHERE text=?", text)!.id;
  const y = id("ANSWER_Y"), x = id("ANSWER_X");
  f.pa.run("UPDATE pa_events SET data=json_set(data,'$.references',json_array(?)) WHERE id=?", `summary:${y}:v`, x);
  const waiting = f.submit("question", { text: "引用 X", projectIds: [], allowTasks: false });
  f.pa.run("UPDATE pa_events SET data=json_set(data,'$.referenceInputId',?) WHERE id=?", x, waiting.inputId);
  writeTransaction(f.pa.db, () => f.pa.mutate("clear-chat", "", {}));
  const text = (eventId: string) => f.pa.get("SELECT text FROM pa_events WHERE id=?", eventId)!.text;
  assert.deepEqual([text(x), text(y)], ["ANSWER_X", "ANSWER_Y"]);
  assert.equal(f.pa.all("SELECT 1 FROM pa_events WHERE text IN ('TOPIC_X','TOPIC_Y')").length, 0);
});

test("委托的派发全部指向已删除任务时显示已停止", async t => {
  const f = await fixture(t, () => [draft]);
  f.submit();
  await f.run();
  let view = f.pa.view();
  const action = view.actions![0];
  const accepted = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: view.mandates[0].revision, decision: "confirm" }, false)) as any;
  f.pa.run("UPDATE tasks SET lifecycle='deleted' WHERE id=?", accepted.taskId);
  view = f.pa.view();
  assert.equal(view.mandates[0].links[0].taskDeleted, true);
  assert.equal(view.mandates[0].phase, "stopped");
});

test("缩小长期范围不改动已有对话，之后（含已受理的消息）读不到被移除的项目", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count % 2 === 1 ? [call("list", "listTasks", {})] : "已列出", true);
  f.store.createTask("p", "codex", "P 任务");
  const first = f.submit("question", { projectIds: ["p", "other"], allowTasks: true });
  await f.run();
  const hidden = f.store.createTask("other", "codex", "OTHER 任务");
  const second = f.submit("question", { projectIds: ["p", "other"], allowTasks: true });
  await f.run();
  assert.match(JSON.stringify(f.requests[3]), new RegExp(hidden.taskId));
  writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["p"], allowTasks: true }));
  const status = (id: string) => f.pa.get("SELECT status FROM pa_events WHERE id=?", id)!.status;
  assert.equal(status(first.inputId), "done");
  assert.equal(status(second.inputId), "done");
  // A message accepted under the wider scope is claimed after narrowing.
  f.pa.run("UPDATE pa_standing SET projectIds=?", JSON.stringify(["p", "other"]));
  const third = writeTransaction(f.pa.db, () => f.pa.input({ mode: "question", text: "再列一次" }));
  writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["p"], allowTasks: true }));
  await f.run();
  assert.doesNotMatch(JSON.stringify(f.requests.slice(4)), new RegExp(hidden.taskId));
  assert.equal(status(third.inputId), "done");
});

test("未绑定委托的消息带上最近对话；撤回早先消息只把它移出上下文，不连带后续消息", async t => {
  const f = await fixture(t, () => "FIRST_ANSWER");
  const first = f.submit("question", { text: "FIRST_TOPIC", projectIds: [], allowTasks: false });
  await f.run();
  const second = f.submit("question", { text: "接着刚才的", projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests[1].messages.at(-1).content[0].text).authorizedContext;
  assert.deepEqual(context.conversation.map((item: any) => item.text), ["FIRST_TOPIC", "FIRST_ANSWER"]);
  const grant = f.pa.get("SELECT grantId FROM pa_events WHERE id=?", first.inputId)!.grantId;
  f.pa.run("UPDATE pa_grants SET active=0,version=version+1 WHERE id=?", grant);
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", second.inputId)!.status, "done");
  f.submit("question", { text: "第三条", projectIds: [], allowTasks: false });
  await f.run();
  const third = JSON.stringify(JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext.conversation);
  assert.doesNotMatch(third, /FIRST_TOPIC/);
  assert.match(third, /接着刚才的/);
});

test("读过项目材料的答复原样带入后续闲聊；缩小范围后对话不变", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("list", "listTasks", {})] : count === 2 ? "MATERIAL_ANSWER" : "好的", true);
  f.store.createTask("other", "codex", "OTHER_TASK");
  const first = f.submit("question", { projectIds: ["p", "other"], allowTasks: true });
  await f.run();
  f.submit("question", { text: "LATER_PLAIN", projectIds: ["p", "other"], allowTasks: true });
  await f.run();
  const history = JSON.parse(f.requests[2].messages.at(-1).content[0].text).authorizedContext.conversation;
  assert.ok(history.some((item: any) => item.type === "answer" && item.text === "MATERIAL_ANSWER"));
  writeTransaction(f.pa.db, () => f.pa.setStanding({ projectIds: ["p"], allowTasks: true }));
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", first.inputId)!.status, "done");
  f.submit("question", { text: "第三条", projectIds: ["p"], allowTasks: true });
  await f.run();
  const after = JSON.stringify(JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext.conversation);
  assert.match(after, /MATERIAL_ANSWER/);
  assert.match(after, /LATER_PLAIN/);
});

test("对话历史超出预算时整条丢弃最早的消息，不改写正文", async t => {
  const f = await fixture(t, () => "ok");
  const long = (tag: string) => tag + "长".repeat(450);
  for (const tag of ["OLD_A", "OLD_B", "OLD_C"]) {
    f.submit("question", { text: long(tag), projectIds: [], allowTasks: false });
    await f.run();
  }
  f.submit("question", { text: "现在", projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
  const texts = context.conversation.map((item: any) => item.text);
  assert.ok(!texts.some((text: string) => text.startsWith("OLD_A")));
  assert.ok(texts.includes(long("OLD_C")));
  assert.ok(context.earlierConversationOmitted >= 1);
});

test("@ 引用单个派发不要求项目在长期范围内，也不开放该项目的任务列表", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("list", "listTasks", {})] : "已核对", true);
  const outside = f.store.createTask("other", "codex", "范围外任务");
  f.store.createTask("other", "codex", "OTHER_SIBLING");
  f.submit("question", { projectIds: ["p"], allowTasks: false, ...outside });
  await f.run();
  const context = JSON.parse(f.requests[0].messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.reference.assignmentId, outside.assignmentId);
  assert.deepEqual(JSON.parse(f.requests[1].messages.find((m: any) => m.role === "tool").content).items, []);
});

test("草稿默认仅首次答复，视图给出四态与澄清选项", async t => {
  const f = await fixture(t, () => [draft]);
  f.submit();
  await f.run();
  let view = f.pa.view();
  const action = view.actions![0];
  assert.equal(action.payload.resultGrant, "first");
  assert.equal(view.mandates[0].phase, "attention");
  assert.deepEqual(view.standing, { projectIds: ["p"], allowTasks: true, configured: true });
  writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: view.mandates[0].revision, decision: "confirm",
  }, false));
  view = f.pa.view();
  assert.equal(view.mandates[0].links[0].phase, "running");
  assert.equal(view.mandates[0].phase, "running");
  const answer = f.pa.event("x", null, "answer", "请选择", { clarification: "mandate", candidates: ["m1"] }, null, "done");
  const shown = f.pa.view().events!.find(event => event.id === answer)!;
  assert.equal(shown.clarification, "mandate");
  assert.deepEqual(shown.candidates, ["m1"]);
});

test("取消排队的派发显示已停止；撤回后的委托显示已停止", async t => {
  const f = await fixture(t, () => [draft]);
  f.submit();
  await f.run();
  let view = f.pa.view();
  const action = view.actions![0];
  const { assignmentId } = writeTransaction(f.pa.db, () => f.pa.action(action.id, {
    digest: action.digest, revision: view.mandates[0].revision, decision: "confirm",
  }, false)) as any;
  f.store.cancelQueued(assignmentId);
  view = f.pa.view();
  assert.equal(view.mandates[0].links[0].phase, "stopped");
  assert.equal(view.mandates[0].phase, "done");
  const grant = f.pa.get("SELECT grantId FROM pa_events WHERE mandateId=? AND type='input'", view.mandates[0].id)!.grantId;
  f.pa.run("UPDATE pa_grants SET active=0,version=version+1 WHERE id=?", grant);
  assert.equal(f.pa.view().mandates[0].phase, "stopped");
});

test("当前消息很长时只丢弃最早的历史，不整段删除", async t => {
  const f = await fixture(t, () => "ok");
  for (const tag of ["OLD_A", "OLD_B", "OLD_C"]) {
    f.submit("question", { text: tag + "长".repeat(450), projectIds: [], allowTasks: false });
    await f.run();
  }
  f.submit("question", { text: "现".repeat(900), projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
  assert.ok(Array.isArray(context.conversation) && context.conversation.length > 0);
  assert.equal(context.conversation.at(-1).text, "ok");
  assert.ok(context.earlierConversationOmitted >= 2);
  assert.equal(context.conversationTruncated, undefined);
});

test("调高 maxContextTokens 后保留更多闲聊历史", async t => {
  const f = await fixture(t, () => "ok");
  for (const tag of ["OLD_A", "OLD_B", "OLD_C"]) {
    f.submit("question", { text: tag + "长".repeat(450), projectIds: [], allowTasks: false });
    await f.run();
  }
  const conversation = async () => {
    f.submit("question", { text: "现在", projectIds: [], allowTasks: false });
    await f.run();
    return JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
  };
  assert.ok((await conversation()).earlierConversationOmitted >= 1);
  f.pa.config.maxContextTokens = 10_240;
  const context = await conversation();
  assert.equal(context.earlierConversationOmitted, undefined);
  assert.ok(context.conversation[0].text.startsWith("OLD_A"));
});

test("闲聊历史按大小裁剪，不再止于 20 条", async t => {
  const f = await fixture(t, () => "ok");
  for (let index = 0; index < 12; index++) {
    f.submit("question", { text: "短消息" + index, projectIds: [], allowTasks: false });
    await f.run();
  }
  f.submit("question", { text: "现在", projectIds: [], allowTasks: false });
  await f.run();
  const context = JSON.parse(f.requests.at(-1).messages.at(-1).content[0].text).authorizedContext;
  assert.equal(context.conversation.length, 24);
  assert.equal(context.conversation[0].text, "短消息0");
});

test("启用记忆后注入规则并可记住和回读，关闭任务授权时看不到项目记忆", async t => {
  const f = await fixture(t, (_pa, _wire, count) => count === 1 ? [call("note", "memoryNote", { scope: "preference", action: "remember", content: "回答要简短" })]
    : count === 2 ? [call("a", "memoryRead", { path: "observed-preferences.md" }), call("b", "memoryRead", { path: "gotchas.md", projectId: "p" }),
      call("c", "memoryRead", { path: "topics/none.md", projectId: "p" })] : "记住了");
  const root = join(mkdtempSync(join(tmpdir(), "windrose-pa-turn-memory-")), "memory");
  t.after(() => rmSync(join(root, ".."), { recursive: true, force: true }));
  mkdirSync(join(root, "system"), { recursive: true });
  writeFileSync(join(root, "system", "USER.md"), "- 不要过度设计\n");
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, root), ":memory:"), f.store);
  Object.assign(f.pa.host, { memory, memoryWritable: true });
  const project = f.pa.host.projects.requireActive("p");
  memory.saveFile({ path: memory.pathFor("gotchas.md", project), content: "# 暗坑\n\n- 端口会冲突\n", expectedEtag: null, actor: "user" }, project);
  const results = (request: any) => request.messages.filter((m: any) => m.role === "tool").map((m: any) => JSON.parse(m.content));
  const input = (request: any) => JSON.stringify(request.messages);
  const { inputId } = f.submit("question");
  await f.run();
  assert.equal(f.pa.get("SELECT status FROM pa_events WHERE id=?", inputId)?.status, "done");
  assert.match(input(f.requests[0]), /不要过度设计/);
  assert.match(input(f.requests[0]), /端口会冲突/);
  const [saved, observed, gotchas, missing] = results(f.requests[2]);
  assert.equal(saved.saved, true);
  assert.match(observed.text, /回答要简短/);
  assert.match(gotchas.text, /端口会冲突/);
  assert.deepEqual(missing, { found: false });

  f.requests.length = 0;
  Object.assign(f.pa.host, { memoryWritable: false });
  f.submit("question", { allowTasks: false });
  await assert.rejects(f.run(), /PA/);
  assert(!f.requests[0].tools.some((tool: any) => tool.function.name === "memoryNote"));
  assert.match(input(f.requests[0]), /不要过度设计/);
  assert(!input(f.requests[0]).includes("端口会冲突"));
});
