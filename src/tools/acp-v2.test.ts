import assert from "node:assert/strict";
import test from "node:test";
import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { connectV2, type V2Hooks } from "./acp-v2.ts";

function fixture(t: { after(fn: () => void): void }, hooks: Partial<V2Hooks> = {}) {
  const sent = new TransformStream<acp.AnyMessage>();
  const received = new TransformStream<acp.AnyMessage>();
  const reader = sent.readable.getReader();
  const writer = received.writable.getWriter();
  const connection = connectV2({ readable: received.readable, writable: sent.writable }, {
    timeoutMs: 120, assignmentId: "assignment-123",
    onPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
    onForm: async () => ({ action: "cancel" }),
    ...hooks,
  });
  t.after(connection.close);
  const next = async () => (await reader.read()).value as acp.AnyRequest;
  const nextResult = async () => ((await next()) as unknown as { result: unknown }).result;
  const send = (message: acp.AnyMessage) => writer.write(message);
  const reply = (id: acp.JsonRpcId, result: unknown) => send({ jsonrpc: "2.0", id, result });
  const update = (update: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "s", update } });
  const state = (state: string, stopReason?: string, background?: unknown) =>
    update({ sessionUpdate: "state_update", state, ...(stopReason ? { stopReason } : {}), ...(background ? { background } : {}) });
  const start = async (tool = "@agentclientprotocol/codex-acp", version = "2.18.0") => {
    const request = connection.agent.request("initialize", { protocolVersion: 1 });
    const message = await next();
    assert.equal(message.method, "initialize");
    assert.equal((message.params as Record<string, unknown>).protocolVersion, 2);
    await reply(message.id, { protocolVersion: 2, info: { name: tool, version }, capabilities: { session: {} } });
    return request;
  };
  const resume = async () => {
    const request = connection.agent.request("session/resume", { sessionId: "s", cwd: "/tmp", mcpServers: [] });
    const message = await next();
    return { request, message };
  };
  const echo = (messageId = "user") => update({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text: "test" } });
  return { ...connection, start, resume, next, nextResult, send, reply, update, state, echo, endInput: () => writer.close() };
}

test("v2 duplicate old idle does not settle prompt, accepts response after real terminal", async t => {
  const accepted: string[] = [];
  const f = fixture(t, { onPromptAccepted: id => { accepted.push(id); } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle", "end_turn");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const message = await f.next();
  assert.equal((message.params as Record<string, unknown>).idempotencyKey, "assignment-123");
  await f.state("idle", "end_turn");
  await f.state("requires_action");
  await f.echo();
  await f.state("running");
  await f.update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "hello" } });
  await f.state("idle", "end_turn");
  await f.reply(message.id, { messageId: "user" });
  assert.equal((await pending).stopReason, "end_turn");
  assert.deepEqual(accepted, ["user"]);
  assert.equal((await session.nextUpdate()).kind, "session_update");
  assert.equal((await session.nextUpdate()).kind, "stop");
});

test("v2 reports verified rejection but malformed response is unknown", async t => {
  for (const malformed of [false, true]) {
    const rejects: number[] = [];
    const f = fixture(t, { onPromptRejected: code => { rejects.push(code); } });
    await f.start();
    const opened = await f.resume();
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    const rejection = assert.rejects(pending);
    const message = await f.next();
    await f.send(malformed ? { jsonrpc: "2.0", id: message.id } as acp.AnyMessage :
      { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "Agent rejected" } });
    await rejection;
    assert.deepEqual(rejects, malformed ? [] : [-32600]);
    f.close();
  }
});

test("v2 restore isolates old tools and old approvals without consuming current slot", async t => {
  const calls: unknown[] = [];
  const metadataSeen = Promise.withResolvers<void>();
  const titles: unknown[] = [];
  const f = fixture(t, {
    onSessionMetadataUpdate: (_id, update) => {
      if (update.sessionUpdate !== "session_info_update") return;
      titles.push(update.title);
      if (update.title === "before prompt") metadataSeen.resolve();
    },
    onPermission: async params => {
      calls.push(params);
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    },
  });
  await f.start();
  const opened = await f.resume();
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "old", kind: "execute",
    content: [{ type: "terminal", terminalId: "old-terminal" }] });
  await f.state("idle", undefined, [{ type: "terminal", terminalId: "old-terminal" }]);
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "before-prompt", kind: "execute",
    content: [{ type: "terminal", terminalId: "before-terminal" }] });
  await f.update({ sessionUpdate: "session_info_update", title: "before prompt" });
  await metadataSeen.promise;
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  for (const toolCallId of ["old", "before-prompt", "new"]) {
    await f.send({ jsonrpc: "2.0", id: toolCallId, method: "session/request_permission",
      params: { sessionId: "s", title: "run", subject: { type: "tool_call", toolCall: { toolCallId, status: "pending",
        kind: "execute", rawInput: { command: "echo ok", cwd: "/tmp" } } },
        options: [{ name: "allow", optionId: "allow_once", kind: "allow_once" }] } });
    const response = await f.next() as unknown as { result: unknown };
    assert.deepEqual(response.result, toolCallId !== "new" ? { outcome: { outcome: "cancelled" } } :
      { outcome: { outcome: "selected", optionId: "allow_once" } });
  }
  assert.equal(calls.length, 1);
  await f.update({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" });
  await f.update({ sessionUpdate: "terminal_update", terminalId: "before-terminal", exitStatus: { exitCode: 0 } });
  await f.update({ sessionUpdate: "session_info_update", title: "during turn" });
  await f.update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } });
  await f.state("idle", "end_turn");
  await pending;
  const call = await session.nextUpdate();
  assert.equal(call.kind === "session_update" && (call.update as unknown as Record<string, unknown>).toolCallId, "new");
  const message = await session.nextUpdate();
  assert.equal(message.kind, "session_update");
  assert.equal(message.kind === "session_update" && message.update.sessionUpdate, "agent_message_chunk");
  assert.equal((await session.nextUpdate()).kind, "stop");
  assert.deepEqual(titles, ["before prompt", "during turn"]);
});

test("v2 unknown foreground state cannot be turned into success by a later idle", async t => {
  const f = fixture(t, { timeoutMs: 25 });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const rejected = assert.rejects(pending, /无法确认|未确认/);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  await f.state("unknown");
  await f.state("idle", "end_turn");
  await rejected;
});

test("v2 resume never writes initial options and rejects active restored session", async t => {
  const f = fixture(t);
  await f.start();
  const pending = f.agent.request("session/resume", { sessionId: "s", cwd: "/tmp", mcpServers: [],
    configOptions: [{ configId: "model", value: "test" }] } as never);
  const rejected = assert.rejects(pending, /未确认空闲/);
  const message = await f.next();
  assert.equal(Object.hasOwn(message.params as object, "configOptions"), false);
  await f.state("running");
  await f.reply(message.id, {});
  await rejected;
});

test("v2 approval callback waiting does not block notifications or cancellation", async t => {
  const sawState = Promise.withResolvers<void>();
  let permissionSignal: AbortSignal | undefined;
  const f = fixture(t, {
    onPromptState: state => { if (state === "requires_action") sawState.resolve(); },
    onPermission: async (_, signal) => {
      permissionSignal = signal;
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { outcome: { outcome: "cancelled" } };
    },
  });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  await f.send({ jsonrpc: "2.0", id: 49, method: "session/request_permission",
    params: { sessionId: "s", title: "request", subject: { type: "tool_call", toolCall: { toolCallId: "call",
      rawInput: { command: "ls", cwd: "/tmp" }, kind: "execute", status: "pending" } },
      options: [{ name: "allow", optionId: "allow_once", kind: "allow_once" }] } });
  await f.state("requires_action");
  await sawState.promise;
  await f.send({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 49 } });
  const response = await f.next() as unknown as { result: unknown };
  assert.deepEqual(response.result, { outcome: { outcome: "cancelled" } });
  assert.ok(permissionSignal?.aborted);
  await f.state("idle", "cancelled");
  assert.equal((await pending).stopReason, "cancelled");
});

test("v2 审批保留未知字段并拒绝额外权限，未注册请求返回 -32601", async t => {
  const { readPermissionApproval } = await import("./approval.ts");
  const approved: { command: string; detail?: string }[] = [];
  const f = fixture(t, { onPermission: async params => {
    const approval = readPermissionApproval(params, "s", "@agentclientprotocol/codex-acp", "2.18.0", "codex", undefined, 2);
    if (!approval) return { outcome: { outcome: "cancelled" } };
    approved.push({ command: approval.command!, detail: approval.detail });
    return { outcome: { outcome: "selected", optionId: "allow_once" } };
  } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  const options = [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }];
  const call = { toolCallId: "call", kind: "execute", rawInput: { command: "pwd", cwd: "/tmp" } };
  const params = { sessionId: "s", title: "执行 pwd", options, subject: { type: "tool_call", toolCall: call } };
  for (const [index, request] of [
    { ...params, network: true },
    { ...params, subject: { type: "command", command: "pwd" } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, extraPermissions: {} } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, rawInput: { ...call.rawInput, network: true } } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, kind: undefined, rawInput: { ...call.rawInput, additionalPermissions: { network: true } }, toolCallId: "missing-kind" } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, toolCallId: "missing-kind", kind: "other", rawInput: null } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, kind: null, rawInput: { ...call.rawInput, additionalPermissions: { network: true } }, toolCallId: "null-kind" } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, kind: "other", rawInput: { ...call.rawInput, additionalPermissions: { network: true } } } } },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, kind: "other", rawInput: null } } },
    { ...params, description: "需要查看当前目录\u202e" },
    { ...params, subject: { type: "tool_call", toolCall: { ...call, content: [{ type: "diff", changes: [] }] } } },
    { ...params, description: "需要查看当前目录",
      subject: { type: "tool_call", toolCall: { ...call, content: null } } },
  ].entries()) {
    await f.send({ jsonrpc: "2.0", id: 50 + index, method: "session/request_permission", params: request });
    const response = await f.next() as unknown as { result: unknown };
    assert.deepEqual(response.result, { outcome: index === 11
      ? { outcome: "selected", optionId: "allow_once" } : { outcome: "cancelled" } });
  }
  assert.deepEqual(approved, [{ command: "pwd", detail: "需要查看当前目录" }]);
  await f.send({ jsonrpc: "2.0", id: 60, method: "_unrecognized", params: {} });
  assert.equal((await f.next() as unknown as { error: { code: number } }).error.code, -32601);
  await f.state("idle", "end_turn");
  await pending;
});

test("Codex v2 已启动命令的审批省略状态与终端引用，仍校验本次授权范围", async t => {
  const { readPermissionApproval } = await import("./approval.ts");
  const approved: unknown[] = [];
  const f = fixture(t, { onPermission: async params => {
    const approval = readPermissionApproval(params, "s", "@agentclientprotocol/codex-acp", "2.18.0", "codex", undefined, 2);
    if (!approval) return { outcome: { outcome: "cancelled" } };
    approved.push(approval);
    return { outcome: { outcome: "selected", optionId: "allow_once" } };
  } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  const terminal = { type: "terminal", terminalId: "exec-abc" };
  const rawInput = { command: "/bin/zsh -lc pwd", cwd: "/tmp" };
  const options = [
    { optionId: "allow_once", name: "Yes, proceed", kind: "allow_once" },
    { optionId: "accept_execpolicy_amendment", name: "Yes, and don't ask again for commands that start with pwd", kind: "allow_always" },
    { optionId: "cancel", name: "No, and tell Codex what to do differently", kind: "reject_once" },
  ];
  const scenarios = [
    { status: "in_progress", content: [terminal], patch: {}, expected: "selected" },
    { status: "in_progress", content: [terminal], patch: { rawInput: { ...rawInput, additionalPermissions: {} } }, expected: "cancelled" },
    { status: "in_progress", content: [terminal], patch: { content: [terminal] }, expected: "cancelled" },
    { status: "in_progress", content: [terminal, { type: "terminal", terminalId: "other" }], patch: {}, expected: "cancelled" },
    { status: "in_progress", content: [terminal, { type: "content", content: { type: "text", text: "extra" } }], patch: {}, expected: "cancelled" },
    { status: "completed", content: [terminal], patch: {}, expected: "cancelled" },
    { status: "failed", content: [terminal], patch: { status: "pending", content: null }, expected: "cancelled" },
  ];
  const results: unknown[] = [];
  for (const [index, scenario] of scenarios.entries()) {
    const toolCallId = String(index);
    await f.update({ sessionUpdate: "tool_call_update", toolCallId, kind: "execute", title: "pwd", status: scenario.status,
      content: scenario.content });
    await f.state("requires_action");
    await f.send({ jsonrpc: "2.0", id: 101 + index, method: "session/request_permission",
      params: { sessionId: "s", title: "Run command?", description: "Allow this pwd approval test?", options,
        subject: { type: "tool_call", toolCall: { toolCallId, title: "pwd", kind: "execute", rawInput, ...scenario.patch } } } });
    results.push(await f.nextResult());
    await f.state("running");
  }
  await f.state("idle", "end_turn");
  await pending;
  assert.deepEqual(results, scenarios.map(scenario => ({ outcome: scenario.expected === "selected"
    ? { outcome: "selected", optionId: "allow_once" } : { outcome: "cancelled" } })));
  assert.deepEqual(approved, [{
    kind: "command", title: "Run command?", detail: "Allow this pwd approval test?", ...rawInput, toolKind: "execute",
    options: [{ ...options[0], scope: "once" }, { ...options[2], scope: "reject" }],
  }]);
  const update = await session.nextUpdate();
  assert.equal(update.kind === "session_update" && update.update.status, "in_progress");
  const requestUpdate = await session.nextUpdate();
  assert.ok(requestUpdate.kind === "session_update" && requestUpdate.update.status === undefined);
});

test("Codex v2 在途命令审批返回时验证最新工具调用状态", async t => {
  const { readPermissionApproval } = await import("./approval.ts");
  const results: unknown[] = [];
  for (const status of ["in_progress", "completed", "failed", "cancelled"]) {
    const entered = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const decision = Promise.withResolvers<void>();
    const f = fixture(t, {
      onPromptState: state => { if (state === "running") observed.resolve(); },
      onPermission: async params => {
        const approval = readPermissionApproval(params, "s", "@agentclientprotocol/codex-acp", "2.18.0", "codex", undefined, 2);
        entered.resolve();
        await decision.promise;
        return approval ? { outcome: { outcome: "selected", optionId: "allow_once" } } : { outcome: { outcome: "cancelled" } };
      },
    });
    await f.start();
    const opened = await f.resume();
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    const main = await f.next();
    await f.reply(main.id, { messageId: "user" });
    await f.echo();
    await f.state("requires_action");
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: "cmd", kind: "execute", status: "in_progress",
      content: [{ type: "terminal", terminalId: "exec-abc" }] });
    await f.send({ jsonrpc: "2.0", id: 201, method: "session/request_permission", params: {
      sessionId: "s", title: "Run command?", subject: { type: "tool_call", toolCall: { toolCallId: "cmd", kind: "execute",
        rawInput: { command: "pwd", cwd: "/tmp" } } }, options: [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }],
    } });
    await entered.promise;
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: "cmd", status });
    await f.state("running");
    await observed.promise;
    decision.resolve();
    results.push(await f.nextResult());
    await f.state("idle", "end_turn");
    await pending;
  }
  assert.deepEqual(results, [{ outcome: { outcome: "selected", optionId: "allow_once" } },
    ...Array.from({ length: 3 }, () => ({ outcome: { outcome: "cancelled" } }))]);
});

test("v2 首次匹配的用户回显晚于其他活动终态，不能交付此前正文", async t => {
  const accepted: string[] = [];
  const f = fixture(t, { onPromptAccepted: id => { accepted.push(id); } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const rejected = assert.rejects(pending, /无法确认|未确认/);
  const main = await f.next();
  await f.state("running");
  await f.echo("unrelated");
  await f.update({ sessionUpdate: "agent_message_chunk", messageId: "other", content: { type: "text", text: "不相关" } });
  await f.state("idle", "end_turn");
  await f.echo();
  await f.reply(main.id, { messageId: "user" });
  await rejected;
  assert.deepEqual(accepted, ["user"]);
});

test("v2 已知插入但没有活动时调用统一超时入口", async t => {
  let timeouts = 0;
  const f = fixture(t, { timeoutMs: 30, onTimeout: () => { timeouts++; } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const rejected = assert.rejects(pending, /未确认/);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await rejected;
  assert.equal(timeouts, 1);
});

test("v2 恢复阶段用量按会话合并，模型调整不沿用旧窗口", async t => {
  for (const changeModel of [false, true]) {
    const f = fixture(t);
    await f.start();
    const opened = await f.resume();
    await f.update({ sessionUpdate: "usage_update", size: 16384, cost: { amount: 42, currency: "USD" } });
    await f.update({ sessionUpdate: "usage_update", used: 4 });
    await f.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "unrelated",
      update: { sessionUpdate: "usage_update", size: 99, used: 99, cost: null } } });
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    if (changeModel) {
      const setting = f.agent.request("session/set_config_option", { sessionId: "s", configId: "model", value: "new-model" });
      const request = await f.next();
      await f.reply(request.id, { configOptions: [] });
      await setting;
    }
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    const main = await f.next();
    await f.reply(main.id, { messageId: "user" });
    await f.echo();
    await f.state("running");
    const usage = await session.nextUpdate();
    assert.equal(usage.kind, "session_update");
    assert.deepEqual(usage.update, { sessionUpdate: "usage_update", size: changeModel ? null : 16384,
      used: changeModel ? null : 4, cost: { amount: 42, currency: "USD" } });
    await f.state("idle", "end_turn");
    await pending;
  }
});

function permissionRequest(id: number): acp.AnyMessage {
  return { jsonrpc: "2.0", id, method: "session/request_permission", params: {
    sessionId: "s", title: "run", subject: { type: "tool_call", toolCall: { toolCallId: "call-" + id,
      kind: "execute", status: "pending", rawInput: { command: "pwd", cwd: "/tmp" } } },
    options: [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }],
  } };
}

function formRequest(id: number): acp.AnyMessage {
  return { jsonrpc: "2.0", id, method: "elicitation/create", params: {
    sessionId: "s", mode: "form", message: "Choose a value",
    requestedSchema: { type: "object", properties: { value: { type: "string" } } },
  } };
}

test("v2 终态、拒绝或同步中断后不再受理审批和表单", async t => {
  for (const boundary of ["terminal", "rejection", "unknown"]) {
    const rejectedSeen = Promise.withResolvers<void>();
    let approvals = 0, forms = 0;
    const f = fixture(t, {
      onPromptRejected: () => rejectedSeen.resolve(),
      onPermission: async () => {
        approvals++;
        return { outcome: { outcome: "selected", optionId: "allow_once" } };
      },
      onForm: async () => {
        forms++;
        return { action: "accept", content: { value: "ok" } };
      },
    });
    await f.start();
    const opened = await f.resume();
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    const rejected = assert.rejects(pending);
    const main = await f.next();
    await f.state("requires_action");
    // Requests may legitimately precede the main prompt response and even its echo.
    await f.send(permissionRequest(101));
    assert.deepEqual(await f.nextResult(), { outcome: { outcome: "selected", optionId: "allow_once" } });
    await f.send(formRequest(102));
    assert.deepEqual(await f.nextResult(), { action: "accept", content: { value: "ok" } });
    await f.echo();
    await f.state("running");
    if (boundary === "terminal") {
      await f.state("idle", "end_turn");
    } else if (boundary === "rejection") {
      await f.send({ jsonrpc: "2.0", id: main.id, error: { code: -32602, message: "Invalid prompt" } });
      await rejectedSeen.promise;
    } else {
      await f.state("unknown");
    }
    await f.state("requires_action");
    await f.send(permissionRequest(103));
    assert.deepEqual(await f.nextResult(), { outcome: { outcome: "cancelled" } }, boundary);
    await f.send(formRequest(104));
    assert.deepEqual(await f.nextResult(), { action: "cancel" }, boundary);
    assert.equal(approvals, 1);
    assert.equal(forms, 1);
    if (boundary !== "rejection") await f.reply(main.id, { messageId: "user" });
    await f.state("idle", "end_turn");
    await rejected;
  }
});

test("v2 在途审批和表单跨终态、拒绝或同步中断时只允许取消", async t => {
  for (const boundary of ["terminal", "rejection", "unknown"]) {
    const approvalStarted = Promise.withResolvers<void>();
    const formStarted = Promise.withResolvers<void>();
    const approval = Promise.withResolvers<unknown>();
    const form = Promise.withResolvers<unknown>();
    const boundarySeen = Promise.withResolvers<void>();
    const rejectionRecorded = Promise.withResolvers<void>();
    const f = fixture(t, {
      onPromptState: state => {
        if (boundary === "terminal" && state === "idle" || boundary === "unknown" && state === "unknown") {
          boundarySeen.resolve();
        }
      },
      onPromptRejected: async () => {
        boundarySeen.resolve();
        await rejectionRecorded.promise;
      },
      onPermission: async () => { approvalStarted.resolve(); return approval.promise; },
      onForm: async () => { formStarted.resolve(); return form.promise; },
    });
    await f.start();
    const opened = await f.resume();
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    const rejected = boundary === "terminal" ? undefined : assert.rejects(pending);
    const main = await f.next();
    await f.echo();
    await f.state("requires_action");
    await f.send(permissionRequest(201));
    await approvalStarted.promise;
    await f.send(formRequest(202));
    await formStarted.promise;
    if (boundary === "terminal") await f.state("idle", "end_turn");
    else if (boundary === "unknown") await f.state("unknown");
    else await f.send({ jsonrpc: "2.0", id: main.id, error: { code: -32602, message: "Invalid prompt" } });
    await boundarySeen.promise;
    approval.resolve({ outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.deepEqual(await f.nextResult(), { outcome: { outcome: "cancelled" } }, boundary);
    form.resolve({ action: "accept", content: { value: "ok" } });
    assert.deepEqual(await f.nextResult(), { action: "cancel" }, boundary);
    if (boundary !== "rejection") await f.reply(main.id, { messageId: "user" });
    else rejectionRecorded.resolve();
    if (boundary === "terminal") assert.equal((await pending).stopReason, "end_turn");
    else {
      await f.state("running");
      await f.state("idle", "end_turn");
      await rejected;
    }
  }
});

test("v2 同步中断后运行通知不重新开放纠偏", async t => {
  let steerEnabled = false;
  const firstEnabled = Promise.withResolvers<void>();
  let runningSeen = Promise.withResolvers<void>();
  const f = fixture(t, {
    onCanSteer: enabled => { steerEnabled = enabled; if (enabled) firstEnabled.resolve(); },
    onPromptState: state => { if (state === "running") runningSeen.resolve(); },
  });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const rejected = assert.rejects(pending);
  const main = await f.next();
  await f.reply(main.id, { messageId: "user" });
  await f.echo();
  await f.state("running");
  await firstEnabled.promise;
  assert.equal(steerEnabled, true);
  runningSeen = Promise.withResolvers<void>();
  await f.state("unknown");
  await f.state("running");
  await runningSeen.promise;
  const enabledAfterUnknown = steerEnabled;
  const steering = f.agent.request("_session/steering", { sessionId: "s", prompt: [{ type: "text", text: "correction" }] });
  const sent = await Promise.race([f.next(), steering.then(() => undefined)]);
  if (sent) await f.reply(sent.id, { outcome: "injected" });
  const result = await steering;
  assert.equal(enabledAfterUnknown, false);
  assert.equal(sent, undefined);
  assert.equal(result.outcome, "failed");
  await f.state("idle", "end_turn");
  await rejected;
});

test("v2 空选项与审批 patch 终态均不进入人工交互", async t => {
  let approvals = 0;
  const f = fixture(t, { onPermission: async () => {
    approvals++;
    return { outcome: { outcome: "selected", optionId: "allow_once" } };
  } });
  await f.start();
  const opened = await f.resume();
  await f.state("idle");
  await f.reply(opened.message.id, {});
  await opened.request;
  using session = f.agent.attachSession({ sessionId: "s" });
  const pending = session.prompt([{ type: "text", text: "test" }]);
  const main = await f.next();
  await f.echo();
  await f.state("running");
  await f.send({ ...permissionRequest(901), params: {
    sessionId: "s", title: "run", subject: { type: "tool_call", toolCall: { toolCallId: "empty", kind: "execute" } },
    options: [],
  } });
  const empty = await f.nextResult();
  await f.send({ ...permissionRequest(902), params: {
    sessionId: "s", title: "run", subject: { type: "tool_call", toolCall: { toolCallId: "ended", status: "completed", kind: "execute" } },
    options: [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }],
  } });
  const ended = await f.nextResult();
  await f.state("idle", "end_turn");
  await f.reply(main.id, { messageId: "user" });
  assert.equal((await pending).stopReason, "end_turn");
  assert.deepEqual([empty, ended], Array.from({ length: 2 }, () => ({ outcome: { outcome: "cancelled" } })));
  assert.equal(approvals, 0);
});


test("v2 原生追加独立等待跨轮回显，主指令和补充回执不串线", async t => {
  const pending: boolean[] = [];
  const attributed: [string, boolean][] = [];
  const accepted: string[] = [];
  const ready = Promise.withResolvers<void>();
  const f = fixture(t, {
    onAppendPending: value => pending.push(value),
    onAppendResolved: (key, value) => attributed.push([key, value]),
    onCanSteer: value => { if (value) ready.resolve(); },
    onParentTerminalObserved() {},
    onPromptAccepted: value => { accepted.push(value); },
  });
  await f.start();
  using session = f.agent.attachSession({ sessionId: "s" });
  const main = session.prompt([{ type: "text", text: "A" }]);
  const a = await f.next();
  await f.reply(a.id, { messageId: "a" });
  await f.echo("a");
  await f.state("running");
  await ready.promise;
  const extra = f.append("s", "B", "append-b");
  const b = await f.next();
  assert.equal(b.method, "session/prompt");
  assert.deepEqual(b.params, { sessionId: "s", prompt: [{ type: "text", text: "B" }], idempotencyKey: "append-b" });
  assert.deepEqual(await f.append("s", "重复", "other"), { outcome: "rejected" });
  assert.deepEqual(await f.agent.request("_session/steering", { sessionId: "s", prompt: [{ type: "text", text: "通知" }] }),
    { outcome: "failed", message: "当前轮次不接受纠偏" });
  await f.state("idle", "end_turn");
  assert.equal((await main).stopReason, "end_turn");
  assert.deepEqual(pending, [true]);
  await f.echo("b");
  await f.state("running");
  await f.echo("b");
  await f.state("idle", "end_turn");
  assert.deepEqual(pending, [true]);
  await f.reply(b.id, { messageId: "b" });
  assert.deepEqual(await extra, { outcome: "accepted" });
  assert.deepEqual(accepted, ["a"]);
  assert.deepEqual(pending, [true, false]);
  assert.deepEqual(attributed, [["append-b", true]]);
  assert.equal((await session.nextUpdate()).kind, "stop");
});

test("v2 原生追加先确认插入时保持占用，断连后立即结算未归属", async t => {
  const pending: boolean[] = [];
  const attributed: boolean[] = [];
  const ready = Promise.withResolvers<void>();
  const f = fixture(t, {
    onAppendPending: value => pending.push(value),
    onAppendResolved: (_key, value) => attributed.push(value),
    onCanSteer: value => { if (value) ready.resolve(); },
  });
  await f.start();
  using session = f.agent.attachSession({ sessionId: "s" });
  const main = session.prompt([{ type: "text", text: "A" }]);
  const a = await f.next();
  await f.reply(a.id, { messageId: "a" });
  await f.echo("a");
  await f.state("running");
  await ready.promise;
  const extra = f.append("s", "B", "append-b");
  const b = await f.next();
  await f.reply(b.id, { messageId: "b" });
  assert.deepEqual(await extra, { outcome: "accepted" });
  assert.deepEqual(pending, [true]);
  await f.state("idle", "end_turn");
  assert.equal((await main).stopReason, "end_turn");
  f.close();
  assert.deepEqual(pending, [true, false]);
  assert.deepEqual(attributed, [false]);
});

for (const [name, version, code, data, outcome] of [
  ["@agentclientprotocol/codex-acp", "2.18.0", -32603, undefined, "unknown"],
  ["@agentclientprotocol/claude-agent-acp", "0.119.2", -32603, { lifecycle: "discarded" }, "rejected"],
  ["@agentclientprotocol/claude-agent-acp", "0.119.2", -32603, { lifecycle: "refused" }, "rejected"],
  ["@agentclientprotocol/claude-agent-acp", "0.119.2", -32800, undefined, "unknown"],
] as const) {
  test(`v2 原生追加按终结响应和结构化证据分类 ${name.split("/")[1]} ${code} ${data?.lifecycle ?? "-"} ${outcome}`, async t => {
    const pending: boolean[] = [];
    const ready = Promise.withResolvers<void>();
    let canSteer = false;
    const f = fixture(t, {
      onAppendPending: value => pending.push(value),
      onCanSteer: value => { canSteer = value; if (value) ready.resolve(); },
      onPromptRejected() { assert.fail("补充失败不可当作主指令被拒绝"); },
    });
    await f.start(name, version);
    using session = f.agent.attachSession({ sessionId: "s" });
    const main = session.prompt([{ type: "text", text: "A" }]);
    const a = await f.next();
    await f.reply(a.id, { messageId: "a" });
    await f.echo("a");
    await f.state("running");
    await ready.promise;
    const extra = f.append("s", "B", "append-b");
    const b = await f.next();
    await f.send({ jsonrpc: "2.0", id: b.id, error: { code, message: "same error", data } });
    assert.deepEqual(await extra, { outcome });
    assert.deepEqual(pending, [true, false]);
    assert.equal(canSteer, outcome === "rejected");
    if (outcome === "rejected") {
      const retry = f.append("s", "B after confirmed rejection", "retry-b");
      const retryWire = await f.next();
      assert.notEqual(retryWire.id, b.id);
      assert.equal((retryWire.params as Record<string, unknown>).idempotencyKey, "retry-b");
      await f.echo("retry");
      await f.reply(retryWire.id, { messageId: "retry" });
      assert.deepEqual(await retry, { outcome: "accepted" });
    }
    await f.state("idle", "end_turn");
    assert.equal((await main).stopReason, "end_turn");
  });
}

for (const [label, fields] of [
  ["缺少消息 ID", { result: {} }],
  ["消息 ID 类型错误", { result: { messageId: 42 } }],
  ["消息 ID 为空", { result: { messageId: "" } }],
  ["响应缺少结果和错误", {}],
] as const) {
  test(`v2 原生追加收到异常回执后立即解除等待：${label}`, { timeout: 1000 }, async t => {
    const pending: boolean[] = [];
    const resolved: [string, boolean][] = [];
    const ready = Promise.withResolvers<void>();
    const f = fixture(t, {
      onAppendPending: value => pending.push(value),
      onAppendResolved: (key, attributed) => resolved.push([key, attributed]),
      onCanSteer: value => { if (value) ready.resolve(); },
      onPromptRejected() { assert.fail("补充失败不可当作主指令被拒绝"); },
    });
    await f.start();
    using session = f.agent.attachSession({ sessionId: "s" });
    const main = session.prompt([{ type: "text", text: "A" }]);
    const a = await f.next();
    await f.reply(a.id, { messageId: "a" });
    await f.echo("a");
    await f.state("running");
    await ready.promise;
    const extra = f.append("s", "B", "append-b");
    const b = await f.next();
    await f.state("idle", "end_turn");
    assert.equal((await main).stopReason, "end_turn");
    assert.deepEqual(pending, [true]);
    await f.send({ jsonrpc: "2.0", id: b.id, ...fields } as acp.AnyMessage);
    assert.deepEqual(await extra, { outcome: "unknown" });
    assert.deepEqual(pending, [true, false]);
    assert.deepEqual(resolved, [["append-b", false]]);
  });
}

test("v2 原生追加未收到回执时保留占用，传输结束后结算未知", async t => {
  const pending: boolean[] = [];
  const ready = Promise.withResolvers<void>();
  const f = fixture(t, {
    onAppendPending: value => pending.push(value),
    onCanSteer: value => { if (value) ready.resolve(); },
  });
  await f.start();
  using session = f.agent.attachSession({ sessionId: "s" });
  const main = session.prompt([{ type: "text", text: "A" }]);
  const a = await f.next();
  await f.reply(a.id, { messageId: "a" });
  await f.echo("a");
  await f.state("running");
  await ready.promise;
  const extra = f.append("s", "B", "append-b");
  await f.next();
  await f.state("idle", "end_turn");
  assert.equal((await main).stopReason, "end_turn");
  assert.deepEqual(pending, [true]);
  await f.endInput();
  assert.deepEqual(await extra, { outcome: "unknown" });
  assert.deepEqual(pending, [true, false]);
});

test("v2 原生追加写出前目录检查失败，保持主轮连接", async t => {
  const ready = Promise.withResolvers<void>();
  const f = fixture(t, {
    onCanSteer: value => { if (value) ready.resolve(); },
    beforeAppendWrite() { throw Error("workspace changed"); },
  });
  await f.start();
  using session = f.agent.attachSession({ sessionId: "s" });
  const main = session.prompt([{ type: "text", text: "A" }]);
  const a = await f.next();
  await f.reply(a.id, { messageId: "a" });
  await f.echo("a");
  await f.state("running");
  await ready.promise;
  const extra = f.append("s", "B", "append-b");
  const sent = await Promise.race([f.next(), extra.then(() => undefined)]);
  assert.equal(sent, undefined);
  assert.deepEqual(await extra, { outcome: "rejected" });
  await f.state("idle", "end_turn");
  assert.equal((await main).stopReason, "end_turn");
});

test("v2 在途追加可在子任务审批中结算，审批结束前禁止新追加", { timeout: 3000 }, async t => {
  const ready = Promise.withResolvers<void>();
  const requested = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const child = { sessionUpdate: "subagent_update", sessionId: "child", capabilities: { cancel: {} },
    state: { state: "running", background: [{ type: "terminal", terminalId: "t" }] } };
  const events: unknown[] = [];
  const f = fixture(t, {
    onCanSteer: enabled => { if (enabled) ready.resolve(); },
    onSessionUpdate: (id, update) => {
      if (id === "s" && update.sessionUpdate === "subagent_update") events.push(update);
    },
    isChildInteraction: id => id === "child",
    onPermission: async () => {
      requested.resolve();
      await release.promise;
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    },
  });
  await f.start();
  using session = f.agent.attachSession({ sessionId: "s" });
  const main = session.prompt([{ type: "text", text: "A" }]);
  await f.reply((await f.next()).id, { messageId: "a" });
  await f.echo("a");
  await f.state("running");
  await ready.promise;
  const inflight = f.append("s", "B", "before-approval");
  const b = await f.next();
  await f.update(child);
  await f.send({ jsonrpc: "2.0", id: 55, method: "session/request_permission",
    params: { sessionId: "child", title: "request", subject: { type: "tool_call", toolCall: {
      toolCallId: "call", rawInput: { command: "ls", cwd: "/tmp" }, kind: "execute", status: "pending" } },
      options: [{ name: "allow", optionId: "allow_once", kind: "allow_once" }] } });
  await requested.promise;
  assert.deepEqual(events, [child]);
  await f.echo("b");
  await f.reply(b.id, { messageId: "b" });
  assert.deepEqual(await inflight, { outcome: "accepted" });
  assert.deepEqual(await f.append("s", "B", "busy"), { outcome: "rejected" });
  release.resolve();
  assert.deepEqual(await f.nextResult(), { outcome: { outcome: "selected", optionId: "allow_once" } });
  const extra = f.append("s", "B", "after-approval");
  const c = await f.next();
  await f.echo("c");
  await f.reply(c.id, { messageId: "c" });
  assert.deepEqual(await extra, { outcome: "accepted" });
  await f.state("idle", "end_turn");
  assert.equal((await main).stopReason, "end_turn");
});

test("已挂载记忆服务时，带 _meta 的只读记忆调用可以送审，其他带 _meta 的请求仍取消", async t => {
  for (const memoryMcp of [true, false]) {
    const seen: string[] = [];
    const f = fixture(t, { memoryMcp, onPermission: async params => {
      seen.push((params as { toolCall: { toolCallId: string } }).toolCall.toolCallId);
      return { outcome: { outcome: "selected", optionId: "allow_once" } };
    } });
    await f.start();
    const opened = await f.resume();
    await f.state("idle");
    await f.reply(opened.message.id, {});
    await opened.request;
    using session = f.agent.attachSession({ sessionId: "s" });
    const pending = session.prompt([{ type: "text", text: "test" }]);
    await f.reply((await f.next()).id, { messageId: "user" });
    await f.echo();
    await f.state("running");
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: "linked", kind: "execute", status: "in_progress",
      rawInput: { server: "windrose-memory", tool: "memory_read", arguments: { path: "gotchas.md" } } });
    await f.update({ sessionUpdate: "tool_call_update", toolCallId: "foreign", kind: "execute", status: "in_progress",
      rawInput: { server: "other", tool: "memory_read", arguments: {} } });
    const approval = { _meta: { is_mcp_tool_approval: true } };
    const requests: [object, object, boolean][] = [
      [{ toolCallId: "linked", kind: "execute", status: "pending" }, approval, true],
      [{ toolCallId: "unlinked", kind: "execute", status: "pending", rawInput: { serverName: "windrose-memory", description: "Allow?" } }, approval, true],
      [{ toolCallId: "claude", kind: "read", name: "mcp__windrose-memory__memory_search", rawInput: { query: "x" }, _meta: { claudeCode: {} } }, {}, true],
      [{ toolCallId: "foreign", kind: "execute", status: "pending" }, approval, false],
      [{ toolCallId: "write", kind: "other", name: "mcp__windrose-memory__memory_write", _meta: { claudeCode: {} } }, {}, false],
      [{ toolCallId: "spoofed", kind: "other", name: "mcp__other__call", rawInput: { server: "windrose-memory", tool: "memory_read" } }, approval, false],
      [{ toolCallId: "command", kind: "execute", rawInput: { serverName: "windrose-memory", command: "pwd" } }, approval, false],
    ];
    for (const [i, [toolCall, extra, allowed]] of requests.entries()) {
      await f.send({ jsonrpc: "2.0", id: 70 + i, method: "session/request_permission", params: { sessionId: "s", title: "MCP",
        subject: { type: "tool_call", toolCall }, options: [{ name: "Allow", kind: "allow_once", optionId: "allow_once" }], ...extra } });
      assert.deepEqual(await f.nextResult(), { outcome: memoryMcp && allowed
        ? { outcome: "selected", optionId: "allow_once" } : { outcome: "cancelled" } }, JSON.stringify(toolCall));
    }
    assert.deepEqual(seen, memoryMcp ? ["linked", "unlinked", "claude"] : []);
    await f.state("idle", "end_turn");
    await pending;
  }
});
