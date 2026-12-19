import assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedCodex, readPermissionApproval, resolveApprovalOutcome } from "./approval.ts";

test("isSupportedCodex 仅放行锁定版本 2.16.1，拒绝旧版本与其他适配器", () => {
  assert.equal(isSupportedCodex("@agentclientprotocol/codex-acp", "2.16.1"), true);
  assert.equal(isSupportedCodex("@agentclientprotocol/codex-acp", "2.9.0"), false);
  assert.equal(isSupportedCodex("@agentclientprotocol/claude-agent-acp", "0.118.1"), false);
});

test("readPermissionApproval 放行 Codex 2.16.1 普通命令审批、提取 locations，并拒绝网络或额外权限扩展", () => {
  const base = {
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "item-1",
      kind: "execute",
      status: "pending",
      title: "cat a; cat b",
      rawInput: { command: "/bin/zsh -lc 'cat a; cat b'", cwd: "/tmp/work" },
      locations: [{ path: "/tmp/work/a" }],
    },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Yes, proceed" },
      { optionId: "allow_for_session", kind: "allow_always", name: "Yes, and don't ask again" },
      { optionId: "decline", kind: "reject_once", name: "No, continue without running it" },
    ],
  };
  const parsed = readPermissionApproval(base, "sess-1", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.ok(parsed);
  assert.equal(parsed.kind, "command");
  assert.equal(parsed.command, "/bin/zsh -lc 'cat a; cat b'");
  assert.equal(parsed.cwd, "/tmp/work");
  assert.deepEqual(parsed.locations, ["/tmp/work/a"]);

  // Network approval adds url + content -> rejected to needsInteraction.
  assert.equal(readPermissionApproval({
    ...base,
    toolCall: {
      ...base.toolCall,
      rawInput: { ...base.toolCall.rawInput, url: "https://example.com" },
      content: [{ type: "content", content: { type: "text", text: "https access to example.com" } }],
    },
  }, "sess-1", "@agentclientprotocol/codex-acp", "2.16.1", "codex"), undefined);

  // Additional permissions add additionalPermissions -> rejected.
  assert.equal(readPermissionApproval({
    ...base,
    toolCall: {
      ...base.toolCall,
      rawInput: { ...base.toolCall.rawInput, additionalPermissions: { network: true } },
    },
  }, "sess-1", "@agentclientprotocol/codex-acp", "2.16.1", "codex"), undefined);

  // Codex file edit approval preserves locations with optional line numbers.
  const fileEdit = readPermissionApproval({
    sessionId: "sess-1",
    toolCall: {
      toolCallId: "edit-1",
      kind: "edit",
      status: "pending",
      title: "Edit files",
      locations: [{ path: "/tmp/work/a.ts", line: 12 }, { path: "/tmp/work/b.ts" }, { path: "/tmp/work/a.ts", line: 12 }],
    },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Yes, proceed" },
      { optionId: "decline", kind: "reject_once", name: "No" },
    ],
  }, "sess-1", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.ok(fileEdit);
  assert.equal(fileEdit.kind, "tool");
  assert.equal(fileEdit.title, "Edit files");
  assert.deepEqual(fileEdit.locations, ["/tmp/work/a.ts:12", "/tmp/work/b.ts"]);
});

test("readPermissionApproval 按工具限制 optionId 作用域并拦截提权与持久化逃逸", () => {
  // 1. Claude ExitPlanMode: keeps plan_default/plan_accept_edits/plan_auto/reject, strictly strips exit-plan-bypass.
  const claudePlan = readPermissionApproval({
    sessionId: "s-cl",
    toolCall: {
      toolCallId: "plan-1",
      name: "ExitPlanMode",
      kind: "switch_mode",
      status: "pending",
      title: "Exit plan mode?",
      rawInput: { plan: "1. Edit a.ts\n2. Run tests" },
    },
    options: [
      { optionId: "exit-plan-bypass", name: "Yes, and bypass permissions", kind: "allow_always" },
      { optionId: "exit-plan-auto", name: "Yes, and use auto mode", kind: "allow_always" },
      { optionId: "exit-plan-accept-edits", name: "Yes, auto-accept edits", kind: "allow_always" },
      { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
      { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
    ],
  }, "s-cl", "@agentclientprotocol/claude-agent-acp", "0.118.1", "claude");
  assert.ok(claudePlan);
  assert.equal(claudePlan.kind, "plan");
  assert.equal(claudePlan.plan, "1. Edit a.ts\n2. Run tests");
  assert.deepEqual(claudePlan.options?.map(o => [o.optionId, o.scope]), [
    ["exit-plan-auto", "plan_auto"],
    ["exit-plan-accept-edits", "plan_accept_edits"],
    ["exit-plan-default", "plan_default"],
    ["reject", "reject"],
  ]);
  // Selecting forbidden/unlisted optionId falls back safely to cancelled.
  assert.deepEqual(resolveApprovalOutcome(claudePlan, { outcome: "selected", optionId: "exit-plan-bypass" }), { outcome: "cancelled" });
  assert.deepEqual(resolveApprovalOutcome(claudePlan, { outcome: "selected", optionId: "exit-plan-accept-edits" }),
    { outcome: "selected", optionId: "exit-plan-accept-edits" });
  // Legacy "allow" only maps to unambiguous allow_once/plan_default, never elevated plan_auto.
  assert.deepEqual(resolveApprovalOutcome(claudePlan, "allow"), { outcome: "selected", optionId: "exit-plan-default" });

  // 2. Claude ordinary tool: persistent rules gated behind allowPersistentOptions.
  const claudeBash = {
    sessionId: "s-cl",
    toolCall: { toolCallId: "t-1", name: "Bash", kind: "execute", status: "pending", title: "npm test", rawInput: { command: "npm test" } },
    options: [
      { optionId: "allow-once", name: "Yes", kind: "allow_once" },
      { optionId: "allow-with-updates", name: "Yes, and don't ask again", kind: "allow_always" },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ],
  };
  const defaultPolicy = readPermissionApproval(claudeBash, "s-cl", "@agentclientprotocol/claude-agent-acp", "0.118.1", "claude");
  assert.deepEqual(defaultPolicy?.options?.map(o => o.optionId), ["allow-once", "reject"]);
  const persistentPolicy = readPermissionApproval(claudeBash, "s-cl", "@agentclientprotocol/claude-agent-acp", "0.118.1", "claude",
    { allowPersistentOptions: true });
  assert.deepEqual(persistentPolicy?.options?.map(o => o.optionId), ["allow-once", "allow-with-updates", "reject"]);

  // 3. Codex PlanReviewReporter + execpolicy amendment blocking.
  const codexPlan = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: { toolCallId: "plan-review:1", kind: "switch_mode", status: "pending", title: "Implement this plan?", rawInput: { plan: "Step 1" } },
    options: [
      { optionId: "implement_plan", name: "Yes, implement this plan", kind: "allow_once" },
      { optionId: "revise_plan", name: "No, and tell Codex what to do differently", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(codexPlan?.kind, "plan");
  assert.deepEqual(codexPlan?.options?.map(o => o.optionId), ["implement_plan", "revise_plan"]);

  const codexCmd = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: { toolCallId: "cmd-1", kind: "execute", status: "pending", title: "ls", rawInput: { command: "ls", cwd: "/tmp" } },
    options: [
      { optionId: "allow_once", name: "Yes", kind: "allow_once" },
      { optionId: "accept_execpolicy_amendment", name: "Always allow prefix", kind: "allow_always" },
      { optionId: "decline", name: "No", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex", { allowPersistentOptions: true });
  // Even with allowPersistentOptions, execpolicy amendment is strictly blocked!
  assert.deepEqual(codexCmd?.options?.map(o => o.optionId), ["allow_once", "decline"]);

  // 4. Claude EnterPlanMode uses kind: "switch_mode" with allow-once/reject and must NOT be stripped as ExitPlanMode.
  const claudeEnterPlan = readPermissionApproval({
    sessionId: "s-cl",
    toolCall: {
      toolCallId: "enter-plan-1",
      name: "EnterPlanMode",
      kind: "switch_mode",
      status: "pending",
      title: "Enter plan mode?",
    },
    options: [
      { optionId: "allow-once", name: "Yes, enter plan mode", kind: "allow_once" },
      { optionId: "reject", name: "No", kind: "reject_once" },
    ],
  }, "s-cl", "@agentclientprotocol/claude-agent-acp", "0.118.1", "claude");
  assert.ok(claudeEnterPlan);
  assert.equal(claudeEnterPlan.kind, "tool");
  assert.deepEqual(claudeEnterPlan.options?.map(o => [o.optionId, o.scope]), [
    ["allow-once", "once"],
    ["reject", "reject"],
  ]);

  // 5. Codex 2.16.1 MCP confirmation preserves serverName + description detail, and rejects opaque prompts without detail.
  const mcpA = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "mcp-1",
      kind: "other",
      status: "pending",
      title: "Question from MCP server",
      rawInput: { serverName: "github", description: "Allow deleting branch main?" },
    },
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Deny", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  const mcpB = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "mcp-2",
      kind: "other",
      status: "pending",
      title: "Question from MCP server",
      rawInput: { serverName: "jira", description: "Update ticket #42?" },
    },
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Deny", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.ok(mcpA?.detail && mcpB?.detail);
  assert.match(mcpA.detail, /github/);
  assert.match(mcpA.detail, /Allow deleting branch main\?/);
  assert.notEqual(mcpA.detail, mcpB.detail);
  const opaqueMcp = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: { toolCallId: "mcp-3", kind: "other", status: "pending", title: "Question from MCP server" },
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Deny", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(opaqueMcp, undefined);

  // MCP confirmation with valid serverName but oversized (>8KiB) or invalid-control question body MUST be rejected, never silently dropped to serverName only.
  const oversizedMcp = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "mcp-4",
      kind: "other",
      status: "pending",
      title: "Question from MCP server",
      rawInput: { serverName: "github", description: "x".repeat(9000) },
    },
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Deny", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(oversizedMcp, undefined);

  const serverOnlyMcp = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "mcp-5",
      kind: "other",
      status: "pending",
      title: "Question from MCP server",
      rawInput: { serverName: "github" },
    },
    options: [
      { optionId: "accept", name: "Allow", kind: "allow_once" },
      { optionId: "decline", name: "Deny", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(serverOnlyMcp, undefined);

  // 6. Plan text with composite ZWJ emoji is preserved; BiDi spoofing controls are rejected (not silently dropped).
  const emojiPlan = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "plan-emoji",
      kind: "switch_mode",
      status: "pending",
      title: "Implement this plan?",
      rawInput: { plan: "👨‍💻 步骤一：更新审批解析\n🧑‍🔧 步骤二：补齐测试" },
    },
    options: [
      { optionId: "implement_plan", name: "Yes", kind: "allow_once" },
      { optionId: "revise_plan", name: "No", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(emojiPlan?.plan, "👨‍💻 步骤一：更新审批解析\n🧑‍🔧 步骤二：补齐测试");

  const bidiPlan = readPermissionApproval({
    sessionId: "s-cx",
    toolCall: {
      toolCallId: "plan-bidi",
      kind: "switch_mode",
      status: "pending",
      title: "Implement this plan?",
      rawInput: { plan: "safe \u202e spoofed" },
    },
    options: [
      { optionId: "implement_plan", name: "Yes", kind: "allow_once" },
      { optionId: "revise_plan", name: "No", kind: "reject_once" },
    ],
  }, "s-cx", "@agentclientprotocol/codex-acp", "2.16.1", "codex");
  assert.equal(bidiPlan, undefined);
});
