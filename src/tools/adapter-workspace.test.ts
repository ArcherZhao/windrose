import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readToolSettings, runTool } from "./adapter.ts";
import { standaloneWorkspace } from "./tool-workspace.ts";

const script = String.raw`
  import { appendFileSync, symlinkSync, unlinkSync } from "node:fs";
  import { createInterface } from "node:readline";
  const [wire, alias, replacement, phase] = process.argv.slice(1);
  const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
    const reply = result => send({ id, result });
    if (method === "initialize") reply({ protocolVersion: 1,
      agentInfo: { name: "hermes-agent", version: "0.22.3" },
      agentCapabilities: { sessionCapabilities: { close: {} } } });
    else if (method === "session/new") {
      if (phase === "new") {
        unlinkSync(alias);
        symlinkSync(replacement, alias, "junction");
      }
      reply({ sessionId: "test" });
    } else if (method === "session/prompt") {
      if (phase === "control") {
        unlinkSync(alias);
        symlinkSync(replacement, alias, "junction");
      }
      send({ method: "session/update", params: { sessionId: "test", update: {
        sessionUpdate: "agent_message_chunk", content: {
          type: "text", text: "**Effort:** \`low\` /reasoning <none|minimal|low|medium|high|xhigh|max|ultra|",
        },
      } } });
      reply({ stopReason: "end_turn" });
    } else if (method === "session/close") reply({});
  }
`;

function fixture(t: TestContext, phase: "new" | "control" | "normal") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-acp-workspace-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = join(root, "ordinary");
  const replacement = join(root, "replacement");
  const cwd = join(root, "alias");
  const wire = join(root, "wire");
  mkdirSync(original);
  mkdirSync(replacement);
  symlinkSync(original, cwd, "junction");
  const tool = { acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", script, wire, cwd, replacement, phase] };
  const options = { cwd, workspace: standaloneWorkspace(cwd), timeoutMs: 5000 };
  const methods = () => readFileSync(wire, "utf8").trim().split("\n").map(line => JSON.parse(line).method);
  return { tool, options, methods, replacement };
}

for (const phase of ["new", "control"] as const) {
  test(`Hermes 模型探测 ${phase} 响应前目录换向，拒绝返回结果并正常关闭会话`, async t => {
    const { tool, options, methods, replacement } = fixture(t, phase);
    await assert.rejects(readToolSettings(tool, options), /目录/);
    assert.equal(realpathSync(options.cwd), replacement);
    assert.deepEqual(methods(), phase === "new"
      ? ["initialize", "session/new", "session/close"]
      : ["initialize", "session/new", "session/prompt", "session/close"]);
  });
}

test("Hermes 正常模型探测发送推理查询并关闭会话", async t => {
  const { tool, options, methods } = fixture(t, "normal");
  const result = await readToolSettings(tool, options);
  assert.equal(result.reasoning?.currentValue, "low");
  assert.deepEqual(methods(), ["initialize", "session/new", "session/prompt", "session/close"]);
});

test("Hermes 派发的推理设置在会话建立后换向不得发送控制命令", async t => {
  const { tool, options, methods } = fixture(t, "new");
  await assert.rejects(runTool(tool, { ...options, prompt: "任务", settings: { reasoningEffort: "high" } }), /目录/);
  assert.deepEqual(methods(), ["initialize", "session/new"]);
});

test("目录身份规范化不改变会话使用的工作路径", t => {
  const { options } = fixture(t, "normal");
  const original = realpathSync(options.cwd);
  const alternate = join(original, "..", "ORDINARY");
  const path = existsSync(alternate) ? alternate : options.cwd;
  const workspace = standaloneWorkspace(path);
  workspace.check();
  assert.equal(workspace.cwd, realpathSync(path));
  assert.equal(workspace.key, options.workspace.key);
});

test("发送记账后目录换向，实际发送入口仍拒绝正文", async t => {
  const { tool, options, methods, replacement } = fixture(t, "normal");
  let attempted = false;
  await assert.rejects(runTool(tool, {
    ...options, prompt: "任务",
    onPromptAttempt() {
      attempted = true;
      unlinkSync(options.cwd);
      symlinkSync(replacement, options.cwd, "junction");
    },
  }), /目录/);
  assert.equal(attempted, true);
  assert.deepEqual(methods(), ["initialize", "session/new"]);
});

const interactionScript = String.raw`
  import { createInterface } from "node:readline";
  const scenario = process.argv[1];
  let taskId;
  const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, result } = JSON.parse(line);
    const reply = value => send({ id, result: value });
    if (method === "initialize") reply({ protocolVersion: 1,
      agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.118.1" },
      agentCapabilities: {} });
    else if (method === "session/new") reply({ sessionId: "test" });
    else if (method === "session/prompt") {
      taskId = id;
      if (scenario === "form") send({ id: "interaction", method: "elicitation/create", params: {
        sessionId: "test", mode: "form", message: "Confirm target",
        requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      } });
      else send({ id: "interaction", method: "session/request_permission", params: {
        sessionId: "test",
        toolCall: { toolCallId: "ep-1", name: "ExitPlanMode", kind: "switch_mode", status: "pending",
          title: "Approve plan?", rawInput: { plan: "Plan body" } },
        options: [
          { optionId: "exit-plan-default", name: "Manual", kind: "allow_once" },
          { optionId: "reject", name: "Keep planning", kind: "reject_once" },
        ],
      } });
    } else if (id === "interaction") {
      send({ method: "session/update", params: { sessionId: "test", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(result) },
      } } });
      send({ id: taskId, result: { stopReason: "end_turn" } });
    }
  }
`;

for (const scenario of ["approve", "reject", "form"] as const) {
  test(`用户决定后目录换向，${scenario} 仅允许安全回复`, async t => {
    const { options, replacement } = fixture(t, "normal");
    const tool = { acpVersion: 1 as const, command: process.execPath,
      args: ["--input-type=module", "-e", interactionScript, scenario] };
    let interacted = false;
    const redirect = () => {
      interacted = true;
      unlinkSync(options.cwd);
      symlinkSync(replacement, options.cwd, "junction");
    };
    const result = await runTool(tool, {
      ...options, toolId: "claude", prompt: "任务",
      onApproval: async () => {
        redirect();
        return { outcome: "selected", optionId: scenario === "approve" ? "exit-plan-default" : "reject" };
      },
      onElicitation: async () => {
        redirect();
        return { action: "accept", content: { name: "test" } };
      },
    });
    assert.equal(interacted, true);
    assert.equal(realpathSync(options.cwd), replacement);
    assert.deepEqual(JSON.parse(result.text), scenario === "form" ? { action: "cancel" } :
      { outcome: scenario === "reject" ? { outcome: "selected", optionId: "reject" } : { outcome: "cancelled" } });
  });
}
