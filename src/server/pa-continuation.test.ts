import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runTool } from "../tools/adapter.ts";
import { createDispatchRuntime } from "./dispatch-runtime.ts";
import { sessionScopes } from "./dispatch-session.ts";
import { PaDispatch } from "./pa-dispatch.ts";

import { ProjectCatalog } from "./project-management.ts";
import { createPushService } from "./push-service.ts";
import type { Tool } from "./service-config.ts";

import { Store } from "./store.ts";

const agent = `
  import { appendFileSync, existsSync } from "node:fs";
  import { createInterface } from "node:readline";
  import { setTimeout as delay } from "node:timers/promises";
  const [trace, scenario] = process.argv.slice(1);
  const send = body => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const update = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
  const v2 = scenario.startsWith("v2-");
  const modes = { currentModeId: "workspace-write", availableModes: [{ id: "workspace-write", name: "Workspace" }] };
  const settings = v2 ? { configOptions: [{ configId: "mode", type: "select", category: "mode",
    name: "Mode", currentValue: "workspace-write", options: [{ value: "workspace-write", name: "Workspace" }] }] } : { modes };
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    appendFileSync(trace, JSON.stringify({ method, params }) + "\\n");
    const reply = result => send({ id, result });
    if (method === "initialize") {
      reply(v2 ? { protocolVersion: 2, info: { name: "codex-acp", version: "1" }, capabilities: { session: {} } } :
        { protocolVersion: 1, agentInfo: { name: "codex-acp" },
        agentCapabilities: { sessionCapabilities: { resume: {}, ...(scenario.startsWith("fork-") ? { fork: {}, list: {} } : {}) } } });
    } else if (method === "session/new") {
      if (v2) update("pa-session", { sessionUpdate: "state_update", state: "idle" });
      reply({ sessionId: "pa-session", ...settings });
    } else if (method === "session/list") {
      reply({ sessions: (scenario.startsWith("fork-") ? ["pa-session", "pa-branch"] : ["pa-session"])
        .map(sessionId => ({ sessionId, cwd: process.cwd() })) });
    } else if (method === "session/fork") {
      reply({ sessionId: "pa-branch", ...settings });
    } else if (method === "session/resume") {
      if (scenario === "fork-recovery" && params.sessionId === "pa-session") {
        send({ id, error: { code: -32600, message: "已有写入方", data: { reason: "thread_active_writer" } } });
        continue;
      }
      if (scenario === "pause-resume") {
        while (!existsSync(trace + ".resume")) await delay(20);
      }
      const rewind = () => update(params.sessionId, { sessionUpdate: "session_rewound", cursorId: "rewound" });
      if (scenario === "rewound" || scenario === "v2-rewound-during-replay") rewind();
      if (v2) {
        update(params.sessionId, { sessionUpdate: "replay_complete" });
        update(params.sessionId, { sessionUpdate: "state_update", state: "idle" });
      }
      if (scenario === "v2-rewound-after-replay") rewind();
      reply({ sessionId: scenario === "wrong-session" ? "another-session" : params.sessionId, ...settings });
    } else if (method === "session/prompt") {
      if (v2) {
        update(params.sessionId, { sessionUpdate: "state_update", state: "running" });
        update(params.sessionId, { sessionUpdate: "user_message", messageId: "prompt", content: params.prompt });
        reply({ messageId: "prompt" });
      }
      if (scenario === "v2-rewound-first" ||
          (scenario === "v2-rewound-after-send" && params.prompt.some(block => block.text === "check again"))) {
        update(params.sessionId, { sessionUpdate: "session_rewound", cursorId: "rewound" });
      }
      update(params.sessionId, { sessionUpdate: "agent_message_chunk", ...(v2 ? { messageId: "answer" } : {}),
        content: { type: "text", text: "verified" } });
      if (v2) update(params.sessionId, { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
      else reply({ stopReason: "end_turn" });
    } else if (method === "session/close") reply({});
  }
`;

function fixture(t: TestContext, scenario = "normal", additional = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-continuation-")));
  const one = join(root, "one"), two = join(root, "two"), extra = join(root, "extra"), trace = join(root, "wire");
  for (const path of [one, two, extra]) mkdirSync(path);
  const file = join(root, "store.sqlite");
  const tool: Tool = {
    id: "codex", name: "Fixture", command: process.execPath, acpVersion: scenario.startsWith("v2-") ? 2 : 1,
    defaultMode: "workspace-write",
    args: ["--input-type=module", "-e", agent, trace, scenario],
  };
  const configured = [{ id: "one", name: "One", cwd: one, ...(additional ? { additionalDirectories: [extra] } : {}) },
    { id: "two", name: "Two", cwd: two }];
  const config = { port: 0, databasePath: file, timeoutMs: 4000, projects: configured, tools: [tool] };
  let store: Store, projects: ProjectCatalog, pa: PaDispatch;
  const open = () => {
    store = new Store(file, false);
    projects = new ProjectCatalog(configured, store);
    pa = new PaDispatch({ store, projects, config, requireTool: () => tool, approvalEnabled: () => false, schedule() {} }, "fixture");
  };
  open();
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const reopen = () => { store.close(); open(); };
  const createMandate = () => {
    const id=randomUUID();
    pa.run("INSERT INTO pa_mandates(id,title,status) VALUES(?,?,'active')",id,"mandate");
    const input=pa.event(id,id,"input","task");
    return { id, input };
  };
  const draft = (m: ReturnType<typeof createMandate>, raw: Record<string, any>) =>
    pa.draft(m.input,raw,m.id);
  const confirm = (action: ReturnType<typeof draft>, requestId = randomUUID()) =>
    store.command("owner", requestId, "confirm", action, () => ({
      status: 200, body: pa.action(action.actionId, { revision: 1, digest: action.digest, decision: "confirm" }, false),
    })).body;
  const newDraft = (m: ReturnType<typeof createMandate>, projectId = "one") =>
    draft(m, { kind: "project", projectId, tool: "codex", instruction: "first" });
  const continueDraft = (m: ReturnType<typeof createMandate>, taskId: string, assignmentId: string) =>
    draft(m, { projectId:"one",tool:"codex",taskId, assignmentId, instruction: "check again" });
  const run = async () => {
    const errors: unknown[] = [];
    const runtime = createDispatchRuntime({ store, projects, config, execute: runTool,
      push: createPushService(store.push, undefined, async () => assert.fail("push disabled")),
      log: { warn() {} }, approvalEnabled: false, isClosing: () => false, isRemoteClosing: () => false,
      notifyTaskEvent() {}, stopAfterStorageFailure: error => errors.push(error),
      validatePaAssignment: (assignment, action) => pa.validateAssignment(assignment, action),
    });
    runtime.schedule();
    await runtime.waitForIdle();
    assert.deepEqual(errors, []);
  };
  const wire = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const newRoot = async () => {
    const mandate = createMandate();
    const linked = confirm(newDraft(mandate)) as { taskId: string; assignmentId: string };
    await run();
    assert.equal(store.taskDetail(linked.taskId).assignments[0].state, "succeeded");
    return { mandate, ...linked };
  };
  const appendManual = (taskId: string, assignmentId: string) =>
    store.enqueue(taskId, tool.id, "manual", null, {
      sessionId: null, resumeFromAssignmentId: assignmentId, ...sessionScopes(projects.requireActive("one"), tool),
    });
  const appendCursorFork = (taskId: string, assignmentId: string, forkCursorId: string, elsewhere: boolean) =>
    store.enqueue(taskId, tool.id, "fork", null, {
      sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: assignmentId, forkCursorId,
      ...sessionScopes(projects.requireActive("one"), tool),
    }, undefined, undefined, undefined, undefined, elsewhere ? { target: { new: { title: "fork" } } } : undefined);
  const appendRecoveryFork = (taskId: string, assignmentId: string) =>
    store.enqueue(taskId, tool.id, "fork", null, {
      sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: assignmentId,
      ...sessionScopes(projects.requireActive("one"), tool),
    });
  return { get scope() { return sessionScopes(projects.requireActive("one"), tool).scope; },
    get store() { return store; }, get pa() { return pa; }, one, two, extra, appendCursorFork, appendRecoveryFork,
    releaseResume: () => writeFileSync(trace + ".resume", ""),
    createMandate, newDraft, continueDraft, confirm, newRoot, appendManual, run, wire, reopen };
}

test("A23 PA 专用会话无外部末端证明，双页确认及重启后只向原任务追加一次", async t => {
  const f = fixture(t);
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const continuation = f.continueDraft(mandate, taskId, assignmentId);
  const requestId = randomUUID();
  const accepted = f.confirm(continuation, requestId);
  assert.equal(accepted.taskId, taskId);
  assert.notEqual(accepted.assignmentId, assignmentId);
  assert.deepEqual(f.confirm(continuation, requestId), accepted);
  assert.equal(f.confirm(continuation).assignmentId, accepted.assignmentId);
  f.reopen();
  assert.deepEqual(f.confirm(continuation, requestId), accepted);
  await f.run();
  const assignments = f.store.taskDetail(taskId).assignments;
  assert.equal(assignments.length, 2);
  assert.ok(assignments.every(item => item.state === "succeeded"), JSON.stringify(assignments));
  assert.equal(f.wire().filter(event => event.method === "session/new").length, 1);
  const restores = f.wire().filter(event => event.method === "session/resume");
  assert.equal(restores.length, 1);
  assert.equal(restores[0].params.sessionId, "pa-session");
  const prompts = f.wire().filter(event => event.method === "session/prompt");
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[1].params.prompt, [{ type: "text", text: "check again" }]);
});

for (const outcome of ["accepted", "unknown"] as const) {
  test(`A23 PA 运行中立即追加（${outcome}），交付后仍能从原轮续聊`, async t => {
    const f = fixture(t, "v2-normal");
    const mandate = f.createMandate();
    const { taskId, assignmentId } = f.confirm(f.newDraft(mandate)) as { taskId: string; assignmentId: string };
    assert.equal(f.store.claim(false, (id, action) => f.pa.validateAssignment(id, action))?.assignmentId, assignmentId);
    const session = { id: "pa-session", scope: f.scope };
    f.store.setExecutionSession(assignmentId, session.id, session.scope);
    f.store.setRunning(assignmentId);
    const queued = f.appendManual(taskId, assignmentId).assignmentId;
    f.store.beginQueuedAppend("owner", "append", `/api/assignments/${queued}/append`, queued, taskId, assignmentId);
    f.store.finishAppend("owner", "append", outcome);
    f.store.succeed(assignmentId, "verified", session);
    const next = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
    await f.run();
    assert.deepEqual(f.store.taskDetail(taskId).assignments.map(a => [a.assignmentId, a.state]),
      [[assignmentId, "succeeded"], [next.assignmentId, "succeeded"]]);
  });
}

test("A23 已有新手动轮次使旧草稿失效，A24 手动纳入最新同会话派发后续聊", async t => {
  const f = fixture(t);
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const stale = f.continueDraft(mandate, taskId, assignmentId);
  const manual = f.appendManual(taskId, assignmentId);
  assert.throws(() => f.confirm(stale), /未结算|历史|更新|变化/);
  await f.run();
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "succeeded");
  assert.throws(() => f.continueDraft(mandate, taskId, assignmentId), /更新轮次|历史|变化/);
  const latest = f.continueDraft(mandate, taskId, manual.assignmentId);
  const accepted = f.confirm(latest);
  await f.run();
  const assignments = f.store.taskDetail(taskId).assignments;
  assert.equal(assignments.length, 3);
  assert.equal(assignments.find(item => item.assignmentId === accepted.assignmentId)?.state, "succeeded");
});

test("A23 续聊确认入队后发现新本机会话轮次，重启领取不发送旧指令", async t => {
  const f = fixture(t);
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
  const manual = f.appendManual(taskId, assignmentId);
  f.reopen();
  const claim = f.store.claim(false, (assignment, action) => f.pa.validateAssignment(assignment, action));
  assert.equal(claim?.assignmentId, manual.assignmentId);
  assert.equal(f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId)?.state, "failed");
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 1);
});

test("A23 ACP 恢复期间插入同一会话的新轮次，发指令前重新核对历史", async t => {
  const f = fixture(t, "pause-resume");
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
  const execution = f.run();
  try {
    const deadline = Date.now() + 3000;
    while (!f.wire().some(event => event.method === "session/resume") && Date.now() < deadline) await delay(20);
    assert.ok(f.wire().some(event => event.method === "session/resume"), "未进入 ACP 恢复阶段");
    f.appendManual(taskId, assignmentId);
  } finally {
    f.releaseResume();
    await execution;
  }
  const denied = f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId);
  assert.equal(denied?.state, "failed");
  assert.match(denied?.error ?? "", /未结算|历史|变化/);
  assert.ok(!f.wire().filter(event => event.method === "session/prompt")
    .some(event => event.params.prompt.some(block => block.text === "check again")));
});

for (const scenario of ["wrong-session", "rewound", "v2-rewound-after-replay"]) {
  test(`A23 恢复时工具报告会话变化（${scenario}），不发送新指令`, async t => {
    const f = fixture(t, scenario);
    const { mandate, taskId, assignmentId } = await f.newRoot();
    const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
    await f.run();
    const denied = f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId);
    assert.equal(denied?.state, "failed");
    assert.match(denied?.error ?? "", /会话/);
    assert.equal(f.wire().filter(event => event.method === "session/resume").length, 1);
    assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 1);
    if (scenario.includes("rewound")) {
      assert.match(denied?.error ?? "", /回退/);
      assert.equal(f.pa.get("SELECT sessionRewound FROM pa_actions WHERE assignmentId=?", accepted.assignmentId)?.sessionRewound, 1);
      f.reopen();
      assert.throws(() => f.continueDraft(mandate, taskId, assignmentId), /回退/);
    }
  });
}

test("A23 恢复期间历史回放中的回退事件不阻止当前续聊", async t => {
  const f = fixture(t, "v2-rewound-during-replay");
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
  await f.run();
  assert.equal(f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId)?.state, "succeeded");
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 2);
});

test("A23 指令发出后观察到会话回退，重启后不以该派发为续聊来源", async t => {
  const f = fixture(t, "v2-rewound-after-send");
  const { mandate, taskId, assignmentId } = await f.newRoot();
  const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
  await f.run();
  assert.equal(f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId)?.state, "succeeded");
  assert.equal(f.pa.get("SELECT sessionRewound FROM pa_actions WHERE assignmentId=?", accepted.assignmentId)?.sessionRewound, 1);
  f.reopen();
  assert.throws(() => f.continueDraft(mandate, taskId, String(accepted.assignmentId)), /回退/);
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 2);
});

test("A23 PA 新建首轮收到回退后正常交付，重启后仍不可从该轮续聊", async t => {
  const f = fixture(t, "v2-rewound-first");
  const { mandate, taskId, assignmentId } = await f.newRoot();
  f.reopen();
  assert.throws(() => f.continueDraft(mandate, taskId, assignmentId), /回退/);
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 1);
  const manual = f.appendManual(taskId, assignmentId);
  await f.run();
  assert.equal(f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === manual.assignmentId)?.state, "succeeded");
  assert.equal(f.store.isPaOriginated(manual.assignmentId), false);
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 2);
});

for (const stage of ["confirm", "claim"]) for (const directory of ["primary", "additional"]) {
  test(`A27 现有 PA 运行目录搬移并重建旧路径，${stage}（${directory}）拒绝新重叠派发`, t => {
    const f = fixture(t, "normal", directory === "additional");
    const first = f.confirm(f.newDraft(f.createMandate()));
    assert.equal(f.store.claim(false, (assignment, action) => f.pa.validateAssignment(assignment, action))?.assignmentId, first.assignmentId);
    f.store.setRunning(String(first.assignmentId));
    const second = f.newDraft(f.createMandate(), "two");
    const queued = stage === "claim" ? f.confirm(second) : undefined;
    const occupied = directory === "primary" ? f.one : f.extra;
    renameSync(occupied, join(f.two, "child"));
    mkdirSync(occupied);
    if (queued) {
      assert.equal(f.store.claim(false, (assignment, action) => f.pa.validateAssignment(assignment, action)), undefined);
      assert.equal(f.store.taskDetail(String(queued.taskId)).assignments[0].state, "failed");
    } else {
      assert.throws(()=>f.confirm(second),/目录/);
    }
  });
}

for (const elsewhere of [false, true]) {
  for (const stage of ["queued", "starting", "running"] as const) {
    test(`A23 原会话的定点分叉（${elsewhere ? "其他任务" : "同一任务"}，${stage}）不阻止 PA 确认并执行续聊原会话`, async t => {
      const f = fixture(t);
      const { mandate, taskId, assignmentId } = await f.newRoot();
      f.store.recordForkPoints(assignmentId, "pa-session", [{ cursorId: "root-end", position: "after", boundary: "after",
        canFork: true, anchor: { type: "agent_message", position: "after", messageId: "root-end" } }]);
      const fork = f.appendCursorFork(taskId, assignmentId, "root-end", elsewhere);
      assert.equal(fork.taskId !== taskId, elsewhere);
      if (stage !== "queued") assert.equal(f.store.claim()?.assignmentId, fork.assignmentId);
      if (stage === "running") f.store.setRunning(fork.assignmentId);
      const forkState = () => f.store.taskDetail(fork.taskId).assignments.find(item => item.assignmentId === fork.assignmentId)?.state;
      assert.equal(forkState(), stage);
      // Preview and confirmation both happen while the fork shares the project directory.
      const accepted = f.confirm(f.continueDraft(mandate, taskId, assignmentId));
      assert.equal(accepted.error, undefined);
      assert.equal(forkState(), stage);
      await f.run();
      assert.equal(f.store.taskDetail(taskId).assignments.find(item => item.assignmentId === accepted.assignmentId)?.state,
        "succeeded");
      const prompts = f.wire().filter(event => event.method === "session/prompt");
      assert.deepEqual(prompts.at(-1)?.params.prompt, [{ type: "text", text: "check again" }]);
      assert.equal(prompts.at(-1)?.params.sessionId, "pa-session");
    });
  }
}

test("恢复时已撤销且未写出的补派不阻断同会话后续续接",async t=>{
  const f=fixture(t);
  const {mandate,taskId,assignmentId}=await f.newRoot();
  const old=f.confirm(f.continueDraft(mandate,taskId,assignmentId));
  const claim=f.store.claim(true,(id,action)=>f.pa.validateAssignment(id,action))!;
  assert.equal(claim.assignmentId,old.assignmentId);
  f.store.recordExecutionCheckpoint(claim.assignmentId,{executionToken:"pa-test-abandoned"});
  f.pa.run("UPDATE pa_actions SET status='obsolete' WHERE assignmentId=?",claim.assignmentId);
  f.reopen();
  f.store.recover();
  const oldExecution=f.store.checkedExecutions(claim.assignmentId)[0];
  if(oldExecution)f.store.finishRecoveredExecution(oldExecution);
  assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?",claim.assignmentId)?.state,"interrupted");
  const next=f.confirm(f.continueDraft(mandate,taskId,assignmentId));
  await f.run();
  assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?",next.assignmentId)?.state,"succeeded");
});


for (const kind of ["recovery", "cursor", "cursor-cross-task"] as const) {
  test(`PA 续接已交付的本机分支（${kind}）时只向分支写出`, async t => {
    const f = fixture(t, kind === "recovery" ? "fork-recovery" : "fork-cursor");
    const { taskId, assignmentId } = await f.newRoot();
    let fork: ReturnType<typeof f.appendCursorFork>;
    if (kind === "recovery") {
      const failed = f.appendManual(taskId, assignmentId);
      await f.run();
      assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?", failed.assignmentId)?.state, "failed");
      fork = f.appendRecoveryFork(taskId, failed.assignmentId);
    } else {
      f.store.recordForkPoints(assignmentId, "pa-session", [{ cursorId: "root-end", position: "after", boundary: "after",
        canFork: true, anchor: { type: "agent_message", position: "after", messageId: "root-end" } }]);
      fork = f.appendCursorFork(taskId, assignmentId, "root-end", kind === "cursor-cross-task");
    }
    // The queued fork uses its special scope. Delivery promotes only the new branch to the ordinary scope.
    assert.equal(f.pa.get("SELECT scope FROM assignment_sessions WHERE assignment_id=?", fork.assignmentId)?.scope, "fork:" + f.scope);
    await f.run();
    const forkSession = f.store.assignmentSession(fork.assignmentId);
    assert.equal(forkSession?.scope, f.scope);
    assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?", fork.assignmentId)?.state, "succeeded");
    assert.equal(forkSession?.requestedSessionId, "pa-session");
    const delivered = f.pa.get("SELECT session_id AS id FROM assignment_sessions WHERE assignment_id=?", fork.assignmentId);
    assert.equal(delivered?.id, "pa-branch");
    f.reopen();
    const mandate = f.createMandate();
    const accepted = f.confirm(f.continueDraft(mandate, fork.taskId, fork.assignmentId));
    await f.run();
    assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?", accepted.assignmentId)?.state, "succeeded");
    const resumes = f.wire().filter(event => event.method === "session/resume");
    const prompts = f.wire().filter(event => event.method === "session/prompt");
    assert.equal(resumes.at(-1)?.params.sessionId, "pa-branch");
    assert.deepEqual(prompts.at(-1)?.params.prompt, [{ type: "text", text: "check again" }]);
    assert.equal(prompts.at(-1)?.params.sessionId, "pa-branch");

    const descendant = f.confirm(f.continueDraft(mandate, fork.taskId, accepted.assignmentId));
    await f.run();
    assert.equal(f.pa.get("SELECT state FROM assignments WHERE id=?", descendant.assignmentId)?.state, "succeeded");
    assert.equal(f.wire().filter(event => event.method === "session/prompt").at(-1)?.params.sessionId, "pa-branch");
    if (kind !== "recovery") {
      const pending = f.appendManual(fork.taskId, descendant.assignmentId);
      assert.throws(() => f.continueDraft(mandate, fork.taskId, descendant.assignmentId), /未结算/);
      f.store.cancelQueued(pending.assignmentId);
      assert.ok(f.continueDraft(mandate, taskId, assignmentId), "分支新轮不使父会话失效");
    }
  });
}
