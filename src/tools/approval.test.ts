import assert from "node:assert/strict";
import { test } from "node:test";
import { isSupportedCodex, readCommandApproval } from "./approval.ts";

test("isSupportedCodex 仅放行锁定版本 2.16.1，拒绝旧版本与其他适配器", () => {
  assert.equal(isSupportedCodex("@agentclientprotocol/codex-acp", "2.16.1"), true);
  assert.equal(isSupportedCodex("@agentclientprotocol/codex-acp", "2.9.0"), false);
  assert.equal(isSupportedCodex("@agentclientprotocol/claude-agent-acp", "0.118.1"), false);
});

test("readCommandApproval 放行 2.16.1 含 shell 包装的普通命令审批并拒绝网络或额外权限扩展", () => {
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
  assert.deepEqual(readCommandApproval(base, "sess-1"), {
    command: "/bin/zsh -lc 'cat a; cat b'",
    cwd: "/tmp/work",
  });

  // Network approval adds url + content -> rejected to needsInteraction.
  assert.equal(readCommandApproval({
    ...base,
    toolCall: {
      ...base.toolCall,
      rawInput: { ...base.toolCall.rawInput, url: "https://example.com" },
      content: [{ type: "content", content: { type: "text", text: "https access to example.com" } }],
    },
  }, "sess-1"), undefined);

  // Additional permissions add additionalPermissions -> rejected.
  assert.equal(readCommandApproval({
    ...base,
    toolCall: {
      ...base.toolCall,
      rawInput: { ...base.toolCall.rawInput, additionalPermissions: { network: true } },
    },
  }, "sess-1"), undefined);
});
