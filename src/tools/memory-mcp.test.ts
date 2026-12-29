import assert from "node:assert/strict";
import { test } from "node:test";
import { isMemoryMcpCall, memoryMcpServer } from "../memory/mcp-mount.ts";
import { options, runTool } from "./adapter.test-fixture.ts";

const memoryMcp = { root: "/tmp/windrose-memory", projectKey: "shared~mount" };

/** Answers with the session parameters it received and the outcome of two parallel permission requests. */
function tool(version: 1 | 2, { stdio = true, child = false } = {}) {
  const script = `
    import { createInterface } from "node:readline";
    const version = ${version}, child = ${child};
    const send = fields => console.log(JSON.stringify({ jsonrpc: "2.0", ...fields }));
    const update = (update, sessionId = "s") => send({ method: "session/update", params: { sessionId, update } });
    let mounted, prompt;
    const outcomes = {};
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params, result } = JSON.parse(line);
      if (method === "initialize") send({ id, result: version === 2
        ? { protocolVersion: 2, info: { name: "test", version: "1" }, capabilities: { session: ${stdio} ? { mcp: { stdio: {} } } : {} } }
        : { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      if (method === "session/new" || method === "session/load" || method === "session/resume") {
        mounted = params.mcpServers;
        if (version === 2) update({ sessionUpdate: "state_update", state: "idle" });
        send({ id, result: method === "session/new" ? { sessionId: "s" } : {} });
      }
      if (method === "session/prompt") {
        prompt = id;
        if (version === 2) {
          update({ sessionUpdate: "user_message", messageId: "user", content: params.prompt });
          update({ sessionUpdate: "state_update", state: "running" });
          send({ id, result: { messageId: "user" } });
        }
        if (child) update({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } });
        for (const call of ["one", "two"]) {
          const toolCall = { toolCallId: call, status: "pending", kind: "read", name: "mcp__windrose-memory__memory_read", rawInput: { path: "gotchas.md" } };
          send({ id: call, method: "session/request_permission", params: { sessionId: child ? "child" : "s",
            options: [{ name: "Allow", kind: "allow_once", optionId: "once" }],
            ...(version === 2 ? { title: "memory_read", subject: { type: "tool_call", toolCall } } : { toolCall }) } });
        }
      }
      if (id === "one" || id === "two") {
        outcomes[id] = result.outcome.optionId ?? result.outcome.outcome;
        if (Object.keys(outcomes).length < 2) continue;
        if (child) update({ sessionUpdate: "subagent_update", sessionId: "child", state: { state: "idle", stopReason: "end_turn" } });
        update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: JSON.stringify({ mounted, outcomes }) } });
        if (version === 2) update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" });
        else send({ id: prompt, result: { stopReason: "end_turn" } });
      }
    }
  `;
  return { acpVersion: version, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

const run = async (command: ReturnType<typeof tool>, extra: object = {}) =>
  JSON.parse((await runTool(command, { ...options, unlimitedExecution: true, ...extra })).text);
const server = memoryMcpServer(memoryMcp);
const allowed = { one: "once", two: "once" };

test("v1 按无 type 的 stdio 挂载，并发读取免审批且不需要审批回调", async () => {
  assert.deepEqual(await run(tool(1), { memoryMcp }), { mounted: [server], outcomes: allowed });
  assert.deepEqual(await run(tool(1), { memoryMcp, resume: { sessionId: "s", requireListed: false } }), { mounted: [server], outcomes: allowed });
});

test("v2 声明 stdio 能力才挂载并带 type", async () => {
  assert.deepEqual(await run(tool(2), { memoryMcp }), { mounted: [{ type: "stdio", ...server }], outcomes: allowed });
  assert.deepEqual((await run(tool(2, { stdio: false }), { memoryMcp })).mounted, []);
});

test("子代理的只读记忆调用同样免审批", async () => {
  assert.deepEqual((await run(tool(1, { child: true }), { memoryMcp, onSubagents() {} })).outcomes, allowed);
});

test("只识别各工具对记忆服务的真实请求形态", () => {
  const agy = (ServerName: string, ToolName: string) => ({ name: "call_mcp_tool", rawInput: { ServerName, ToolName, Arguments: {} } });
  assert.equal(isMemoryMcpCall(agy("windrose-memory", "memory_search")), true);
  assert.equal(isMemoryMcpCall(agy("windrose-memory", "memory_write")), false);
  assert.equal(isMemoryMcpCall(agy("other", "memory_read")), false);
  assert.equal(isMemoryMcpCall({ name: "mcp__other__call", rawInput: { server: "windrose-memory", ServerName: "windrose-memory", ToolName: "memory_read" } }), false);
});

test("未挂载时不自动放行", async () => {
  await assert.rejects(run(tool(1)), /需要人工处理/);
});
