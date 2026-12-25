import assert from "node:assert/strict";
import { test } from "node:test";
import { createV2Updates } from "./acp-v2-updates.ts";
import { observeV2PromptUsage, type ToolTelemetry } from "./telemetry.ts";
import type { ToolActivity } from "./tool-activity.ts";
import { workspacePathLocation } from "./workspace-paths.ts";

const text = (value: string) => ({ type: "text", text: value });
const agentName = "@agentclientprotocol/codex-acp";
const cwd = "/work/project";

test("B04 v2 按原始正文变化识别进展，预览满后仍识别后缀和新消息", () => {
  let progress = 0;
  const { observe, finish } = createV2Updates({ cwd, telemetry: {}, callbacks: {
    onExecutionProgress: () => { progress++; },
  } });
  const prefix = "x".repeat(24 * 1024);
  const replace = (messageId: string, body: string) =>
    observe({ sessionUpdate: "agent_message", messageId, content: [text(body)] });
  replace("first", prefix + "A");
  replace("first", prefix + "A");
  assert.equal(progress, 1);
  replace("first", prefix + "B");
  replace("second", "独立消息");
  replace("second", "独立消息");
  observe({ sessionUpdate: "agent_message_chunk", messageId: "second", content: text("追加") });
  observe({ sessionUpdate: "agent_message_chunk", messageId: "second", content: text("") });
  observe({ sessionUpdate: "agent_thought_chunk", messageId: "thought", content: text("思考") });
  observe({ sessionUpdate: "usage_update", used: 23, size: 1000 });
  assert.equal(progress, 4);
  assert.equal(finish().text, prefix + "B独立消息追加");
});

test("B04 v2 工具活动去掉 64 条上限，500 次调用全部输出，标题省略/null/替换及 content chunk 语义正确", () => {
  const activities: ToolActivity[] = [];
  let progress = 0;
  let truncated = 0;
  const telemetry: ToolTelemetry = {};
  const { observe } = createV2Updates({ cwd, telemetry, callbacks: {
    onExecutionProgress: () => { progress++; },
    onActivity: activity => activities.push(activity),
    onActivitiesTruncated: () => { truncated++; },
  } });
  // Title semantics: string sets/replaces, omitted keeps, content chunk keeps, null clears.
  observe({ sessionUpdate: "tool_call_update", toolCallId: "titled", kind: "execute", status: "in_progress", title: "npm test" });
  assert.equal(activities.at(-1)?.title, "npm test");
  assert.equal(progress, 1);
  // Content chunk must not clear title or emit duplicate activity.
  const countBeforeChunk = activities.length;
  observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "titled", content: text("输出") });
  assert.equal(activities.length, countBeforeChunk);
  // Title-only replacement pushes update without counting as execution progress.
  observe({ sessionUpdate: "tool_call_update", toolCallId: "titled", title: "npm test -- --run" });
  assert.equal(activities.at(-1)?.title, "npm test -- --run");
  assert.equal(progress, 1);
  // Omitted title preserves existing title on status change.
  observe({ sessionUpdate: "tool_call_update", toolCallId: "titled", status: "completed" });
  assert.equal(activities.at(-1)?.title, "npm test -- --run");
  assert.equal(progress, 2);
  // Null clears title without counting as execution progress.
  observe({ sessionUpdate: "tool_call_update", toolCallId: "titled", title: null });
  assert.equal(activities.at(-1)?.title, undefined);
  assert.equal(Object.hasOwn(activities.at(-1)!, "title"), false);
  assert.equal(progress, 2);

  const baseProgress = progress;
  const baseActivities = activities.length;
  for (let i = 0; i < 500; i++) {
    const id = "call-" + i;
    observe({ sessionUpdate: "tool_call_update", toolCallId: id, kind: "execute", status: "in_progress", title: "cmd " + i });
    observe({ sessionUpdate: "tool_call_update", toolCallId: id, kind: "execute", status: "in_progress" });
    observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: id, content: text("输出") });
    assert.equal(progress, baseProgress + 2 * i + 1);
    observe({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
    observe({ sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
    assert.equal(progress, baseProgress + 2 * i + 2);
  }
  assert.equal(truncated, 0);
  assert.equal(telemetry.toolCalls, 501);
  assert.equal(activities.length - baseActivities, 1000);
  assert.equal(activities.at(-1)?.title, "cmd 499");
});

test("v2 消息按 ID 和类型独立追加、替换和清除，交付顺序以首次出现为准", () => {
  const edits: unknown[][] = [];
  const { observe, finish } = createV2Updates({ cwd, telemetry: {}, callbacks: {
    onMessageEdit: (...args) => edits.push(args),
    onVisibleText: () => assert.fail("旧正文回调重复发出"),
    onThought: () => assert.fail("旧思考回调重复发出"),
  } });
  observe({ sessionUpdate: "agent_message", messageId: "a" });
  observe({ sessionUpdate: "agent_message_chunk", messageId: "b", content: text("第二") });
  observe({ sessionUpdate: "agent_message_chunk", messageId: "a", content: text("待修改") });
  observe({ sessionUpdate: "agent_thought_chunk", messageId: "a", content: text("思考") });
  observe({ sessionUpdate: "agent_message", messageId: "a", content: [text("第一")] });
  observe({ sessionUpdate: "agent_message", messageId: "b", content: null });
  observe({ sessionUpdate: "agent_message_chunk", messageId: "b", content: text("三") });
  observe({ sessionUpdate: "agent_thought", messageId: "a", content: [] });
  observe({ sessionUpdate: "user_message_chunk", messageId: "a", content: text("不能进入正文") });
  assert.deepEqual(finish(), { text: "第一三", messageBoundaries: [
    { id: "acp:a", start: 0, end: 2 }, { id: "acp:b", start: 2, end: 3 },
  ] });
  assert.deepEqual(edits, [
    ["text", "a", "", false], ["text", "b", "第二", false], ["text", "a", "待修改", false],
    ["thought", "a", "思考", false], ["text", "a", "第一", true], ["text", "b", "", true],
    ["text", "b", "三", false], ["thought", "a", "", true],
  ]);
  assert.equal(observe({ sessionUpdate: "config_option_update", configOptions: [] }), false);
});

test("v2 工具块先到只生成一次调用，状态和最终差异内容分别更新", () => {
  const activities: ToolActivity[] = [];
  const telemetry: ToolTelemetry = {};
  const { observe, finish } = createV2Updates({ cwd, agentName, telemetry, callbacks: {
    onActivity: activity => activities.push(activity),
  }, collectDiffs: true });
  const change = { type: "diff", changes: [{ operation: "add", path: cwd + "/file.txt" }] };
  observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "one", content: change });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "one", kind: "edit", status: "paused" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "one", status: "paused" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "two", status: "completed", content: [change] });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "two", content: null });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "three", status: "cancelled", content: [
    { type: "diff", changes: [{ operation: "add", path: cwd + "/cancelled.txt" }] },
  ] });
  assert.equal(telemetry.toolCalls, 3);
  assert.deepEqual(activities.slice(0, 3).map(({ kind, status }) => ({ kind, status })), [
    { kind: "other", status: "pending" }, { kind: "edit", status: "paused" }, { kind: "edit", status: "completed" },
  ]);
  assert.equal(activities.at(-1)?.status, "cancelled");
  assert.equal(activities.filter(activity => activity.id === "one").length, 3);
  assert.deepEqual(finish().deliveryEvidence?.files, ["file.txt"]);
  assert.equal(finish().diffCandidates?.truncated, true);
});

test("结构化文件变更确认移动和复制路径，补丁缺失或跨文件时只保存文件证据", () => {
  const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, collectDiffs: true, callbacks: {} });
  const goodPatch = "diff --git /work/project/a.txt /work/project/a.txt\n--- /work/project/a.txt\n+++ /work/project/a.txt\n@@ -1 +1 @@\n-old\n+new\n";
  observe({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", status: "completed", content: [
    { type: "diff", changes: [{ operation: "modify", path: cwd + "/a.txt" }], patch: { format: "git_patch", text: goodPatch } },
    { type: "diff", changes: [{ operation: "move", oldPath: cwd + "/before", path: cwd + "/after" },
      { operation: "copy", oldPath: cwd + "/source", path: cwd + "/target" },
      { operation: "copy", oldPath: "/elsewhere/source", path: cwd + "/outside" }],
      patch: { format: "git_patch", text: goodPatch.repeat(2) } },
    { type: "diff", changes: [{ operation: "modify", path: cwd + "/wrong.txt" }], patch: { format: "git_patch", text: goodPatch } },
    { type: "diff", changes: [{ operation: "delete", path: cwd + "/delete.txt" }] },
  ] });
  const result = finish();
  assert.deepEqual(result.deliveryEvidence?.files, ["a.txt", "before", "after", "target", "wrong.txt", "delete.txt"]);
  assert.equal(result.diffCandidates?.truncated, true);
  assert.deepEqual(result.diffCandidates?.candidates.map(({ path, text }) => ({ path, text })), [
    { path: "a.txt", text: goodPatch },
  ]);
});

test("Codex v2 附加目录的绝对路径补丁与文件证据使用同一目录标签", () => {
  const { observe, finish } = createV2Updates({ cwd, additionalDirectories: ["/work/extra"],
    telemetry: {}, agentName, collectDiffs: true, callbacks: {} });
  const path = "/work/extra/a.txt";
  const patch = `diff --git ${path} ${path}\n--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-old\n+new\n`;
  observe({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", status: "completed", content: [
    { type: "diff", changes: [{ operation: "modify", path }], patch: { format: "git_patch", text: patch } },
  ] });
  const { deliveryEvidence, diffCandidates } = finish();
  const label = deliveryEvidence?.files[0];
  assert.ok(label);
  assert.deepEqual(workspacePathLocation(cwd, ["/work/extra"], label), { root: "/work/extra", relativePath: "a.txt" });
  assert.equal(diffCandidates?.truncated, false);
  assert.deepEqual(diffCandidates?.candidates.map(({ path, text }) => ({ path, text })), [{ path: label, text: patch }]);
});

test("失败或取消的调用释放 diff 片段与字节预算，重复状态、替换和分块不再次占用", () => {
  const block = (name: string, length: number) => {
    const path = cwd + "/" + name;
    return { type: "diff", changes: [{ operation: "modify", path }], patch: {
      format: "git_patch",
      text: `diff --git ${path} ${path}\n--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-old\n+${"新".repeat(length)}\n`,
    } };
  };
  for (const status of ["failed", "cancelled"]) {
    for (const [count, length] of [[16, 1], [1, 9000]]) {
      const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, collectDiffs: true, callbacks: {} });
      const failed = Array.from({ length: count }, (_, index) => block(`failed-${index}.txt`, length));
      const succeeded = Array.from({ length: count }, (_, index) => block(`success-${index}.txt`, length));
      const extra = block("extra.txt", length);
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", kind: "edit", status: "in_progress", content: failed });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", status });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "success", kind: "edit", status: "completed", content: succeeded });
      assert.equal(finish().diffCandidates?.candidates.length, count);
      assert.equal(finish().diffCandidates?.truncated, false);
      observe({ sessionUpdate: "tool_call_update", toolCallId: "success", content: null });

      // If the Agent revises the failed status, retain structural file evidence
      // but do not claim the released patch is complete.
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", status: "completed" });
      assert.deepEqual(finish().deliveryEvidence?.files, failed.slice(0, 8).map((_, index) => `failed-${index}.txt`));
      assert.deepEqual(finish().diffCandidates, { candidates: [], truncated: true });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", status });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", content: null });
      observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "failed", content: failed[0] });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "failed", status, content: failed });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "success", kind: "edit", status: "completed", content: succeeded });
      assert.deepEqual(finish().diffCandidates?.candidates.map(({ text }) => text), succeeded.map(item => item.patch.text));
      assert.equal(finish().diffCandidates?.truncated, false);
      assert.deepEqual(finish().deliveryEvidence?.files, succeeded.slice(0, 8).map((_, index) => `success-${index}.txt`));

      // The live budget still excludes extra material. Clearing the completed
      // content must not retroactively restore an overflowed fragment.
      observe({ sessionUpdate: "tool_call_update", toolCallId: "extra", kind: "edit", status: "completed", content: [extra] });
      observe({ sessionUpdate: "tool_call_update", toolCallId: "success", content: null });
      assert.deepEqual(finish().diffCandidates, { candidates: [], truncated: true });
      assert.deepEqual(finish().deliveryEvidence?.files, ["extra.txt"]);
      observe({ sessionUpdate: "tool_call_update", toolCallId: "extra", content: [extra] });
      assert.deepEqual(finish().diffCandidates?.candidates.map(({ text }) => text), [extra.patch.text]);
      assert.equal(finish().diffCandidates?.truncated, false);
    }
  }
});

test("终端退出更新可以早于工具调用，无退出码、关联不明确和信号不算测试通过", () => {
  const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, callbacks: {} });
  for (const [terminalId, command, exitStatus] of [
    ["ok", "npm test", { exitCode: 0 }], ["bad", "pytest", { exitCode: 3 }], ["signal", "npm test", { exitCode: 0, signal: "SIGTERM" }],
    ["unknown", "npm test", {}], ["different", "echo test", { exitCode: 0 }],
  ] as const) {
    observe({ sessionUpdate: "terminal_update", terminalId, command, exitStatus });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "tool-" + terminalId, kind: "execute", status: "completed",
      rawInput: { command: command === "echo test" ? "npm test" : command },
      content: [{ type: "terminal", terminalId }],
    });
  }
  observe({ sessionUpdate: "tool_call_update", toolCallId: "uncorrelated", kind: "execute", status: "completed",
    rawInput: { command: "pnpm test" } });
  assert.deepEqual(finish().deliveryEvidence?.tests, [
    { label: "npm test", status: "completed", exitCode: 0 }, { label: "pytest", status: "failed", exitCode: 3 },
  ]);
  observe({ sessionUpdate: "terminal_update", terminalId: "ok", exitStatus: null });
  assert.deepEqual(finish().deliveryEvidence?.tests, [{ label: "pytest", status: "failed", exitCode: 3 }]);
});

test("终端退出只能归属唯一的工具调用，按最终引用重新判断归属", () => {
  const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, callbacks: {} });
  const terminal = { type: "terminal", terminalId: "shared" };
  observe({ sessionUpdate: "terminal_update", terminalId: "shared", exitStatus: { exitCode: 0 } });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "first", kind: "execute", status: "completed",
    rawInput: { command: "pnpm test" }, content: [terminal, terminal] });
  assert.deepEqual(finish().deliveryEvidence?.tests, [{ label: "pnpm test", status: "completed", exitCode: 0 }]);

  observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "second", content: terminal });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "second", kind: "execute", status: "completed",
    rawInput: { command: "pytest" } });
  assert.deepEqual(finish().deliveryEvidence?.tests ?? [], []);
  // Even identical labels do not make the shared reference attributable.
  observe({ sessionUpdate: "terminal_update", terminalId: "shared", command: "pnpm test" });
  observe({ sessionUpdate: "tool_call_update", toolCallId: "second", rawInput: { command: "pnpm test" } });
  assert.deepEqual(finish().deliveryEvidence?.tests ?? [], []);

  observe({ sessionUpdate: "tool_call_update", toolCallId: "second", content: null });
  assert.deepEqual(finish().deliveryEvidence?.tests, [{ label: "pnpm test", status: "completed", exitCode: 0 }]);
  observe({ sessionUpdate: "tool_call_update", toolCallId: "second", content: [{ type: "terminal", terminalId: "other" }],
    rawInput: { command: "pytest" } });
  observe({ sessionUpdate: "terminal_update", terminalId: "other", command: "pytest", exitStatus: { exitCode: 1 } });
  assert.deepEqual(finish().deliveryEvidence?.tests, [
    { label: "pnpm test", status: "completed", exitCode: 0 }, { label: "pytest", status: "failed", exitCode: 1 },
  ]);
});

test("工具内容截断时不推断终端唯一归属，完整替换后恢复测试证据", () => {
  const terminal = { type: "terminal", terminalId: "shared" };
  const filler = { type: "content", content: text("其他内容") };
  for (const chunked of [false, true]) {
    const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, callbacks: {} });
    observe({ sessionUpdate: "terminal_update", terminalId: "shared", exitStatus: { exitCode: 0 } });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", kind: "execute", status: "completed",
      rawInput: { command: "pnpm test" }, content: [terminal] });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", status: "completed",
      content: [{ type: "diff", changes: [{ operation: "add", path: cwd + "/file.txt" }] }] });
    const blocks = [...Array.from({ length: 16 }, () => filler), terminal];
    observe({ sessionUpdate: "tool_call_update", toolCallId: "second", kind: "execute", status: "completed",
      rawInput: { command: "pytest" }, ...(chunked ? {} : { content: blocks }) });
    if (chunked) {
      for (const block of blocks) observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "second", content: block });
    }
    assert.deepEqual(finish().deliveryEvidence, { files: ["file.txt"], tests: [], truncated: true });
    // A complete replacement makes every final reference observable again.
    observe({ sessionUpdate: "tool_call_update", toolCallId: "second", content: [] });
    assert.deepEqual(finish().deliveryEvidence, {
      files: ["file.txt"], tests: [{ label: "pnpm test", status: "completed", exitCode: 0 }], truncated: false,
    });
  }
});

test("工具调用数量或 ID 超出采集上限时保留文件证据，停止推断测试归属", () => {
  const terminal = { type: "terminal", terminalId: "shared" };
  for (const tooManyCalls of [false, true]) {
    const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, callbacks: {} });
    observe({ sessionUpdate: "terminal_update", terminalId: "shared", exitStatus: { exitCode: 0 } });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", kind: "execute", status: "completed",
      rawInput: { command: "pnpm test" }, content: [terminal] });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "edit", kind: "edit", status: "completed",
      content: [{ type: "diff", changes: [{ operation: "add", path: cwd + "/file.txt" }] }] });
    if (tooManyCalls) {
      for (let i = 0; i < 62; i++) observe({ sessionUpdate: "tool_call_update", toolCallId: "other-" + i, status: "completed" });
    }
    assert.deepEqual(finish().deliveryEvidence, {
      files: ["file.txt"], tests: [{ label: "pnpm test", status: "completed", exitCode: 0 }], truncated: false,
    });
    observe({ sessionUpdate: "tool_call_update", toolCallId: tooManyCalls ? "second" : "x".repeat(129),
      kind: "execute", status: "completed", rawInput: { command: "pytest" }, content: [terminal] });
    assert.deepEqual(finish().deliveryEvidence, { files: ["file.txt"], tests: [], truncated: true });
  }
});

test("超长终端引用使当前调用归属不完整，其他调用及文件证据仍可确认", () => {
  const shortId = "x".repeat(128);
  const longId = shortId + "x";
  const short = { type: "terminal", terminalId: shortId };
  const long = { type: "terminal", terminalId: longId };
  const file = { type: "diff", changes: [{ operation: "add", path: cwd + "/file.txt" }] };
  for (const chunked of [false, true]) {
    const { observe, finish } = createV2Updates({ cwd, telemetry: {}, agentName, callbacks: {} });
    observe({ sessionUpdate: "terminal_update", terminalId: shortId, exitStatus: { exitCode: 0 } });
    observe({ sessionUpdate: "terminal_update", terminalId: longId, exitStatus: { exitCode: 1 } });
    observe({ sessionUpdate: "terminal_update", terminalId: "other", exitStatus: { exitCode: 0 }, command: "pytest" });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", kind: "execute", status: "completed",
      rawInput: { command: "pnpm test" }, content: [short, file] });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "second", kind: "execute", status: "completed",
      rawInput: { command: "pytest" }, content: [{ type: "terminal", terminalId: "other" }] });
    const fullEvidence = { files: ["file.txt"], tests: [
      { label: "pnpm test", status: "completed", exitCode: 0 }, { label: "pytest", status: "completed", exitCode: 0 },
    ], truncated: false };
    const partialEvidence = { files: ["file.txt"], tests: [
      { label: "pytest", status: "completed", exitCode: 0 },
    ], truncated: true };
    assert.deepEqual(finish().deliveryEvidence, fullEvidence);
    observe(chunked ? { sessionUpdate: "tool_call_content_chunk", toolCallId: "first", content: long }
      : { sessionUpdate: "tool_call_update", toolCallId: "first", content: [short, file, long] });
    assert.deepEqual(finish().deliveryEvidence, partialEvidence);
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", content: [file, long] });
    assert.deepEqual(finish().deliveryEvidence, partialEvidence);
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", content: null });
    assert.deepEqual(finish().deliveryEvidence, { files: [], tests: partialEvidence.tests, truncated: false });
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", content: [short, file] });
    assert.deepEqual(finish().deliveryEvidence, fullEvidence);
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", content: [short, file, long] });
    assert.deepEqual(finish().deliveryEvidence, partialEvidence);
    observe({ sessionUpdate: "tool_call_update", toolCallId: "first", content: [short, file] });
    assert.deepEqual(finish().deliveryEvidence, fullEvidence);
    observe({ sessionUpdate: "tool_call_content_chunk", toolCallId: "first", content: { type: "terminal", terminalId: "" } });
    assert.deepEqual(finish().deliveryEvidence, partialEvidence);
  }
});

test("v2 仅将明确列出的共享更新交给通用处理器，未知及旧版本更新安全忽略", () => {
  const telemetry: ToolTelemetry = {};
  const { observe, finish } = createV2Updates({ cwd, telemetry, callbacks: {
    onActivity: () => assert.fail("未知更新产生工具活动"),
  } });
  for (const sessionUpdate of ["config_option_update", "notice", "compaction_update", "compaction_summary_chunk"]) {
    assert.equal(observe({ sessionUpdate }), false, sessionUpdate);
  }
  for (const sessionUpdate of ["_future", "tool_call", "current_mode_update", "state_update", "plan_update"]) {
    assert.equal(observe({ sessionUpdate, toolCallId: "old", kind: "execute", status: "completed",
      rawInput: { command: "pnpm test" } }), true, sessionUpdate);
  }
  assert.equal(observe(null), true);
  assert.deepEqual(telemetry, {});
  assert.deepEqual(finish(), { text: "" });
});

test("v2 上下文与成本独立采用 patch 语义，前台 token 用量确认后只计一次", () => {
  const telemetry: ToolTelemetry = {};
  const { observe } = createV2Updates({ cwd, telemetry, callbacks: {} });
  observe({ sessionUpdate: "usage_update", size: 1000 });
  observe({ sessionUpdate: "usage_update", used: 15, cost: { amount: 1, currency: "USD" } });
  assert.deepEqual(telemetry.context, { used: 15, size: 1000 });
  observe({ sessionUpdate: "usage_update", used: null });
  assert.equal(telemetry.contextInvalidated, true);
  assert.equal(telemetry.context, undefined);
  assert.deepEqual(telemetry.cost, { amount: 1, currency: "USD", scope: "session" });
  observe({ sessionUpdate: "usage_update", used: 23, cost: null });
  assert.deepEqual(telemetry.context, { used: 23, size: 1000 });
  assert.equal(telemetry.contextInvalidated, undefined);
  assert.equal(telemetry.cost, undefined);
  const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 };
  assert.equal(observe({ sessionUpdate: "state_update", state: "idle", usage }), true);
  assert.equal(telemetry.tokens, undefined);
  observeV2PromptUsage(telemetry, usage);
  observeV2PromptUsage(telemetry, usage);
  assert.deepEqual(telemetry.tokens, usage);
  assert.equal(telemetry.tokenScope, "turn");
});

test("v2 token_usage 按模型调用累加为本轮用量，提示结果带 usage 时以其为准", () => {
  // An earlier attempt's tokens do not carry into this turn's sum.
  const telemetry: ToolTelemetry = { tokens: { totalTokens: 999 }, tokenScope: "turn" };
  const { observe } = createV2Updates({ cwd, agentName, telemetry, callbacks: {} });
  assert.equal(observe({ sessionUpdate: "token_usage", usage: {
    totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 80, thoughtTokens: 5,
  } }), true);
  assert.equal(observe({ sessionUpdate: "token_usage", usage: {
    totalTokens: 60, inputTokens: 50, outputTokens: 10, cachedReadTokens: 40, cachedWriteTokens: 0,
  } }), true);
  observe({ sessionUpdate: "token_usage", usage: { totalTokens: -1, inputTokens: "x" } });
  observe({ sessionUpdate: "token_usage" });
  assert.deepEqual(telemetry.tokens, {
    totalTokens: 180, inputTokens: 150, outputTokens: 30, cachedReadTokens: 120, cachedWriteTokens: 0, thoughtTokens: 5,
  });
  assert.equal(telemetry.tokenScope, "turn");
  // Codex 2.18 omits prompt usage on v2; an agent that still sends it reports the turn total.
  observeV2PromptUsage(telemetry, undefined);
  assert.equal(telemetry.tokens?.totalTokens, 180);
  observeV2PromptUsage(telemetry, { inputTokens: 7, outputTokens: 3, totalTokens: 10 });
  assert.deepEqual(telemetry.tokens, { inputTokens: 7, outputTokens: 3, totalTokens: 10 });
});
