import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionKey } from "./conversation-layout.js";

test("显式空会话键与未确认目标不按旧会话字段归组", () => {
  const legacy = { toolId: "codex", sessionId: "first" };
  assert.equal(sessionKey({ ...legacy, conversationKey: null }), null);
  assert.equal(sessionKey({ ...legacy, sessionTargetUnconfirmed: true }), null);
  assert.equal(sessionKey({ ...legacy, conversationKey: "confirmed" }), "confirmed");
  assert.equal(sessionKey(legacy), sessionKey({ toolId: "codex", targetSessionId: "first" }));
  assert.notEqual(sessionKey(legacy), sessionKey({ ...legacy, toolId: "other" }));
});
