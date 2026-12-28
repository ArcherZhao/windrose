import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { discoverToolDirectories, listToolSessions, openSessionReader, readToolHandshake, readToolSettings, runTool, ToolAbortError,
  type ToolCommand } from "./adapter.ts";
import { projectWorkspace, standaloneWorkspace } from "./tool-workspace.ts";
import { readManagedProcess, supportsManagedProcessIdentity } from "./managed-execution.ts";
import { decodeSessionCursor, encodeSessionCursor } from "./session-list-cursor.ts";

const script = `
import { createInterface } from "node:readline";
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
const mode = process.argv[1];
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const update = update => send({ method: "session/update", params: { sessionId: "s", update } });
const state = (state, stopReason) => update({ sessionUpdate: "state_update", state, stopReason });
let version, promptId;
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync("calls", line + "\\n");
  const { method, id, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  const reject = () => send({ id, error: { code: -32602, message: "invalid input" } });
  switch (method) {
    case "initialize":
      version = mode === "legacy" ? 1 : params.protocolVersion;
      if (mode === "auth" || mode === "quota") send({ id, error: {
        code: mode === "auth" ? -32000 : -32003, message: "denied", data: { resetsAt: "2099-05-06T07:08:09.000Z" }
      } });
      else if (mode === "invalid") reject();
      else if (mode === "unrelated") {
        send({ id: "not-initialize", result: { protocolVersion: 1, agentCapabilities: {} } });
        reject();
      }
      else if (mode === "broken") reply({ protocolVersion: 2, capabilities: {} });
      else if (version === 1) reply({ protocolVersion: 1, agentCapabilities: {},
        ...(mode === "dual" ? { _meta: { steering: { supported: true } } } : {}) });
      else reply({ protocolVersion: 2, info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
        capabilities: { session: { options: {} } },
        ...(mode === "raw-reader" ? { _meta: { sessionRead: { supported: true } } } : {}) });
      break;
    case "session/list":
      reply(params.cursor === "" ? { sessions: [{ sessionId: "s", cwd: process.cwd() }] } :
        { sessions: [], nextCursor: "" });
      break;
    case "_session/read":
      update({ sessionUpdate: "agent_message_chunk", messageId: "first",
        content: { type: "text", text: "保留扩展" }, adapterField: { sequence: 1 } });
      update({ sessionUpdate: "agent_message_chunk", messageId: "second",
        content: { type: "text", text: 42 } });
      reply({ cursorId: "complete" });
      break;
    case "session/options": reply({ configOptions: [] }); break;
    case "session/new": reply({ sessionId: "s" }); break;
    case "session/resume":
      if (mode === "usage") update({ sessionUpdate: "usage_update", size: 16384, cost: { amount: 42, currency: "USD" } });
      state("idle"); reply({}); break;
    case "session/prompt":
      if (mode.startsWith("interaction-error")) {
        send({ id, result: { messageId: "user" } });
        update({ sessionUpdate: "user_message", messageId: "user", content: params.prompt });
        state("requires_action");
        send({ id: 900, method: "session/request_permission", params: {
          sessionId: "s", title: "Edit", subject: { type: "tool_call", toolCall: {
            toolCallId: "edit", status: "pending", kind: "edit", rawInput: { filePath: "/tmp/test.txt" } } },
          options: [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }],
        } });
        break;
      }
      if (mode === "reject") { reject(); break; }
      if (version === 2) {
        if (mode === "timeout") {
          const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
            detached: true, stdio: "ignore", env: {},
          });
          child.unref();
          appendFileSync("child", String(child.pid));
          reply({ messageId: "user" });
          break;
        }
        const echo = () => update({ sessionUpdate: "user_message", messageId: "user", content: params.prompt });
        if (["cancel-before", "cancel-active", "cancel-local"].includes(mode)) {
          promptId = id;
          if (mode === "cancel-active") state("running");
          break;
        }
        if (mode === "cancel-without-request") {
          send({ id, error: { code: -32800, message: "Cancelled" } });
          break;
        }
        if (mode === "missing-echo" || mode === "missing-echo-accepted") {
          if (mode === "missing-echo-accepted") reply({ messageId: "user" });
          state("running");
          state("idle", "end_turn");
          if (mode === "missing-echo") reply({ messageId: "user" });
          break;
        }
        if (mode.startsWith("turn-error")) {
          echo();
          state("running");
          const code = Number(mode.slice("turn-error".length));
          update({ sessionUpdate: "state_update", state: "idle", stopReason: "error",
            error: mode === "turn-error" ? undefined : { code, message: code === -32603 ? "probe failure\\u0000" + "x".repeat(3000) : "denied",
              data: { resetsAt: "2099-05-06T07:08:09.000Z" } } });
          reply({ messageId: "user" });
          break;
        }
        if (mode === "late") {
          state("running");
          update({ sessionUpdate: "agent_message_chunk", messageId: "old", content: { type: "text", text: "unrelated" } });
          state("idle", "end_turn");
          echo();
          reply({ messageId: "user" });
          break;
        }
        echo();
        state("running");
        if (mode === "usage") update({ sessionUpdate: "usage_update", used: 4 });
        if (mode === "foreign") update({ sessionUpdate: "tool_call", toolCallId: "old", kind: "execute",
          title: "test", rawInput: { command: "pnpm test" }, status: "completed" });
        if (mode === "compact") {
          update({ sessionUpdate: "compaction_update", compactionId: "c", status: "completed" });
          update({ sessionUpdate: "compaction_update", compactionId: "c", status: null });
          state("idle", "end_turn");
          reply({ messageId: "user" });
          break;
        }
      }
      if (mode === "cancel") { reply({ messageId: "user" }); break; }
      update({ sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "first" } });
      if (version === 1) { reply({ stopReason: "end_turn" }); break; }
      update({ sessionUpdate: "agent_message", messageId: "a", content: [{ type: "text", text: "final" }] });
      state("idle", "end_turn");
      reply({ messageId: "user" });
      break;
    case "session/cancel":
      if (mode.startsWith("cancel-")) {
        if (mode !== "cancel-local") send({ id: promptId, error: { code: -32800, message: "Cancelled" } });
        if (mode === "cancel-active") {
          await new Promise(resolve => setTimeout(resolve, 50));
          state("idle", "cancelled");
        }
      } else state("idle", "cancelled");
      break;
    default:
      if (mode.startsWith("interaction-error") && id === 900) {
        if (JSON.parse(line).result?.outcome?.outcome !== "cancelled") throw new Error("expected cancellation");
        state("running");
        if (mode === "interaction-error-end") {
          update({ sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "first" } });
          state("idle", "end_turn");
        } else if (mode === "interaction-error-unknown") {
          state("idle", "error");
        } else {
          const code = Number(mode.slice("interaction-error".length));
          update({ sessionUpdate: "state_update", state: "idle", stopReason: "error",
            error: { code, message: "probe failure", data: { resetsAt: "2099-05-06T07:08:09.000Z" } } });
        }
        break;
      }
      if (id != null) reply({});
  }
}
`;

function fixture(t: TestContext, mode: string, acpVersion?: ToolCommand["acpVersion"]) {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-dual-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pids: number[] = [];
  const tool = { command: process.execPath, args: ["--input-type=module", "-e", script, mode], acpVersion };
  const options = { cwd, workspace: standaloneWorkspace(cwd), timeoutMs: 6000, prompt: "hello", assignmentId: "assignment", onSpawn(pid: number) { pids.push(pid); } };
  const calls = (method: string) => readFileSync(join(cwd, "calls"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(call => call.method === method).map(call => call.params);
  return { tool, options, pids, calls };
}

for (const version of [undefined, "auto"] as const) test(`${version ?? "省略版本"} 只在握手明确选择 v1 后重启，重连后仅发送一次任务`, async t => {
  const { tool, options, calls, pids } = fixture(t, "legacy", version);
  assert.equal((await runTool(tool, options)).text, "first");
  assert.equal(new Set(pids).size, 2);
  const init = calls("initialize");
  assert.deepEqual(init.map(p => p.protocolVersion), [2, 1]);
  assert.equal(init[0].info.name, "windrose");
  assert.ok(init[1].clientCapabilities);
  assert.equal(calls("session/new").length, 1);
  assert.equal(calls("session/prompt").length, 1);
});

test("项目目录别名在协议回退前后均校验真实目录，会话使用同一目录", async t => {
  const { tool, options, calls } = fixture(t, "legacy", "auto");
  const cwd = realpathSync(options.cwd);
  const alias = join(cwd, "alias");
  symlinkSync(cwd, alias, "junction");
  let checked: string | undefined;
  const launched: (string | undefined)[] = [];
  await runTool(tool, {
    ...options, cwd: alias,
    workspace: projectWorkspace(alias, "test", path => { checked = path; }),
    onSpawn() {
      launched.push(checked);
      checked = undefined;
    },
  });
  assert.deepEqual(launched, [cwd, cwd]);
  assert.deepEqual(calls("session/new").map(params => params.cwd), [cwd]);
});

test("握手异常和强制版本不匹配不重试，锁 1 不探测 v2", async t => {
  for (const mode of ["invalid", "broken", "unrelated", "legacy"]) {
    const { tool, options, pids } = fixture(t, mode, mode === "legacy" ? 2 : undefined);
    await assert.rejects(readToolHandshake(tool, options));
    assert.equal(pids.length, 1);
  }
  const { tool, options, calls } = fixture(t, "dual", 1);
  assert.equal((await readToolHandshake(tool, options)).protocolVersion, 1);
  assert.deepEqual(calls("initialize").map(p => p.protocolVersion), [1]);
});

test("省略版本时五个入口均优先 v2，列表、发现和恢复保留空游标，终态早于回执仍交付修订后的消息", async t => {
  const { tool, options, calls, pids } = fixture(t, "dual");
  assert.equal((await readToolHandshake(tool, options)).protocolVersion, 2);
  await readToolSettings(tool, options);
  assert.equal(calls("session/options").length, 1);
  const page = await listToolSessions(tool, options);
  assert.ok(page.nextCursor);
  const next = await listToolSessions(tool, { ...options, cursor: page.nextCursor });
  assert.equal(next.sessions[0].sessionId, "s");
  const found = await discoverToolDirectories(tool, options);
  assert.ok(found.supported && found.directories.length === 1);
  const accepted: string[] = [];
  const result = await runTool(tool, { ...options, resume: { sessionId: "s", requireListed: true },
    onPromptAccepted: id => accepted.push(id) });
  assert.equal(result.text, "final");
  assert.deepEqual(accepted, ["user"]);
  assert.equal(calls("session/prompt")[0].idempotencyKey, "assignment");
  assert.equal(calls("session/list").filter(p => p.cursor === "").length, 3);
  assert.equal(pids.length, 6);
  assert.deepEqual(calls("initialize").map(p => p.protocolVersion), [2, 2, 2, 2, 2, 2]);
  assert.deepEqual(decodeSessionCursor(encodeSessionCursor({ stage: "aliases", token: "" })), { stage: "aliases", token: "" });
});

test("v2 只读历史按原始顺序保留扩展字段和 SDK 不接受的通知", async t => {
  const { tool, options, calls } = fixture(t, "raw-reader", 2);
  const reader = await openSessionReader(tool, { ...options, sessionId: "s" });
  try {
    assert.equal(reader.protocolVersion, 2);
    assert.deepEqual(await reader.read(), {
      cursorId: "complete",
      events: [
        { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "first",
          content: { type: "text", text: "保留扩展" }, adapterField: { sequence: 1 } } },
        { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", messageId: "second",
          content: { type: "text", text: 42 } } },
      ],
    });
    assert.equal(calls("_session/read").length, 1);
  } finally { await reader.close(); }
});

test("同一工具单独锁 1 不影响下一次默认协商，Claude v2 不开放扩展纠偏", async t => {
  const { tool, options, calls } = fixture(t, "dual");
  const locked = await readToolHandshake({ ...tool, acpVersion: 1 }, options);
  const automatic = await readToolHandshake(tool, options);
  assert.equal(locked.protocolVersion, 1);
  assert.equal(locked.steering, true);
  assert.equal(automatic.protocolVersion, 2);
  assert.equal(automatic.steering, undefined);
  assert.deepEqual(calls("initialize").map(p => p.protocolVersion), [1, 2]);
});

test("v2 对端明确拒绝后不提示结果未知，也不重新发送", async t => {
  const { tool, options, calls, pids } = fixture(t, "reject");
  const errors: number[] = [];
  await assert.rejects(runTool(tool, { ...options, onPromptRejected: code => errors.push(code) }), { requiresCheck: false });
  assert.deepEqual(errors, [-32602]);
  assert.equal(pids.length, 1);
  assert.equal(calls("session/prompt").length, 1);
});

test("Claude v2 优雅停止发送 session/cancel 并收到取消终态", async t => {
  const { tool, options, calls } = fixture(t, "cancel", 2);
  const stop = new AbortController();
  const terminal: string[] = [];
  await assert.rejects(runTool(tool, { ...options, gracefulStopSignal: stop.signal,
    onPromptState: state => { if (state === "running") stop.abort(); },
    onPromptTerminal: reason => terminal.push(reason) }), ToolAbortError);
  assert.equal(calls("session/cancel").length, 1);
  assert.deepEqual(terminal, ["cancelled"]);
});

test("初始化保留 v1 和 v2 的认证及额度重置提示，不以业务错误重连", async t => {
  for (const version of [1, "auto"] as const) {
    for (const mode of ["auth", "quota"]) {
      const { tool, options, pids } = fixture(t, mode, version);
      await assert.rejects(readToolHandshake(tool, options), mode === "auth"
        ? /需要身份认证/ : /账户额度已用尽，预计重置时间 2099-05-06T07:08:09.000Z/);
      assert.equal(pids.length, 1);
    }
  }
});

test("v2 已有活动结束后才回显本次指令，不交付旧正文或重发", async t => {
  const { tool, options, calls } = fixture(t, "late", 2);
  const events: string[] = [];
  await assert.rejects(runTool(tool, { ...options, onPromptAccepted: id => events.push(id),
    onPromptTerminal: reason => events.push(reason) }), { requiresCheck: true });
  assert.deepEqual(events, ["user"]);
  assert.equal(calls("session/prompt").length, 1);
});

test("v2 等待超时在清理脱组后代前记录停止意图", { skip: !supportsManagedProcessIdentity() }, async t => {
  const { tool, options } = fixture(t, "timeout", 2);
  const child = () => Number(readFileSync(join(options.cwd, "child"), "utf8"));
  const events: string[] = [];
  await assert.rejects(runTool(tool, { ...options, timeoutMs: 1000, unlimitedExecution: true,
    onPromptAccepted: id => events.push(id),
    onTimeout: async () => { if (await readManagedProcess(child())) events.push("timeout"); },
  }), { requiresCheck: true });
  assert.deepEqual(events, ["user", "timeout"]);
  assert.equal(await readManagedProcess(child()), undefined);
});

test("v2 未知 tool_call 不进入 v1 活动、遥测或测试证据", async t => {
  const { tool, options } = fixture(t, "foreign", 2);
  let count = 0;
  const activities: unknown[] = [];
  const result = await runTool(tool, { ...options, onActivity: item => activities.push(item),
    onTelemetry: sample => { count = sample.toolCalls ?? 0; } });
  assert.deepEqual(activities, []);
  assert.equal(count, 0);
  assert.equal(result.deliveryEvidence, undefined);
});

test("v2 压缩状态显式清空后不能用旧 completed 交付无正文的 /compact", async t => {
  const { tool, options } = fixture(t, "compact", 2);
  const statuses: string[] = [];
  await assert.rejects(runTool(tool, { ...options, prompt: "/compact", onCompaction: value => statuses.push(value.status) }),
    /未返回可交付文字/);
  assert.deepEqual(statuses, ["completed", "in_progress"]);
});

test("v2 恢复期间的窗口和累计费用与本轮增量合并", async t => {
  const { tool, options } = fixture(t, "usage", 2);
  let telemetry;
  await runTool(tool, { ...options, resume: { sessionId: "s", requireListed: true },
    onTelemetry: sample => { telemetry = sample; } });
  assert.deepEqual(telemetry?.context, { used: 4, size: 16384 });
  assert.deepEqual(telemetry?.cost, { amount: 42, currency: "USD", scope: "session" });
});

test("v2 已有回执和终态但没有回显时直接判归属未知", async t => {
  for (const mode of ["missing-echo", "missing-echo-accepted"]) {
    const { tool, options } = fixture(t, mode, 2);
    const events: string[] = [];
    await assert.rejects(runTool(tool, { ...options, timeoutMs: 1000, unlimitedExecution: true,
      onPromptAccepted: id => events.push(id), onTimeout: () => { events.push("timeout"); },
      onPromptTerminal: reason => events.push(reason) }), { requiresCheck: true, message: /归属/ });
    assert.deepEqual(events, ["user"]);
  }
});

test("v2 已确认的执行错误保留阶段和有界诊断", async t => {
  for (const code of [-32603, -32000, -32003, undefined]) {
    const { tool, options } = fixture(t, "turn-error" + (code ?? ""), 2);
    const terminals: string[] = [];
    const stages: string[] = [];
    const expected = code === undefined ? /未正常交付.*error/ : code === -32603 ? /执行失败.*-32603.*probe failure/ :
      code === -32000 ? /执行失败.*需要身份认证/ : /执行失败.*预计重置时间 2099-05-06T07:08:09.000Z/;
    await assert.rejects(runTool(tool, { ...options, unlimitedExecution: true,
      onPromptTerminal: reason => terminals.push(reason), onStage: stage => stages.push(stage),
    }), (error: Error & { stage?: string; requiresCheck?: boolean }) => {
      assert.equal(error.stage, "running");
      assert.equal(error.requiresCheck, false);
      assert.match(error.message, expected);
      assert.ok(error.message.length < 1200);
      assert.ok(!error.message.includes("\0"));
      return true;
    });
    assert.deepEqual(terminals, ["error"]);
    assert.ok(!stages.includes("finishing"));
  }
});

test("v2 对端确认插入前取消后不记录拒绝，前置活动继续等待终态", async t => {
  for (const mode of ["cancel-before", "cancel-active"]) {
    const { tool, options, calls } = fixture(t, mode, 2);
    const stop = new AbortController();
    const states: string[] = [];
    const rejected: number[] = [];
    const accepted: string[] = [];
    const terminals: string[] = [];
    await assert.rejects(runTool(tool, { ...options, gracefulStopSignal: stop.signal,
      onPromptSent: () => { if (mode === "cancel-before") stop.abort(); },
      onPromptState: state => { states.push(state); if (mode === "cancel-active" && state === "running") stop.abort(); },
      onPromptRejected: code => rejected.push(code), onPromptAccepted: id => accepted.push(id),
      onPromptTerminal: reason => terminals.push(reason),
    }), (error: Error & { requiresCheck?: boolean }) => error instanceof ToolAbortError && error.requiresCheck === false);
    assert.equal(calls("session/cancel").length, 1);
    assert.deepEqual(rejected, []);
    assert.deepEqual(accepted, []);
    assert.deepEqual(terminals, []);
    assert.deepEqual(states, mode === "cancel-active" ? ["running", "idle"] : []);
  }
});

test("v2 没有主动取消时对端 -32800 仍明确拒绝，本地中止不能确认未插入", async t => {
  const remote = fixture(t, "cancel-without-request", 2);
  const rejected: number[] = [];
  await assert.rejects(runTool(remote.tool, { ...remote.options, onPromptRejected: code => rejected.push(code) }),
    { requiresCheck: false, message: /拒绝指令（-32800）/ });
  assert.deepEqual(rejected, [-32800]);
  const local = fixture(t, "cancel-local", 2);
  const controller = new AbortController();
  await assert.rejects(runTool(local.tool, { ...local.options, signal: controller.signal,
    onPromptSent: () => controller.abort(), onPromptRejected: code => rejected.push(code),
  }), (error: Error & { requiresCheck?: boolean }) => error instanceof ToolAbortError && error.requiresCheck === true);
  assert.deepEqual(rejected, [-32800]);
});

test("v2 已取消人工审批后明确执行错误优先保留诊断", async t => {
  for (const code of [-32603, -32000, -32003, "end", "unknown"]) {
    const { tool, options, calls } = fixture(t, "interaction-error" + (typeof code === "number" ? code : "-" + code), 2);
    const terminals: string[] = [];
    const expected = code === -32603 ? /执行失败.*-32603.*probe failure/ :
      code === -32000 ? /执行失败.*需要身份认证/ :
      code === -32003 ? /执行失败.*预计重置时间 2099-05-06T07:08:09.000Z/ : /工具需要人工处理/;
    await assert.rejects(runTool(tool, { ...options, unlimitedExecution: true,
      onApproval: async () => { assert.fail("disabled approval must not be displayed"); },
      isApprovalAvailable: () => false, onPromptTerminal: reason => terminals.push(reason),
    }), { requiresCheck: false, stage: code === "end" ? "finishing" : "running", message: expected });
    assert.deepEqual(terminals, [code === "end" ? "end_turn" : "error"]);
    assert.equal(calls("session/prompt").length, 1);
  }
});
