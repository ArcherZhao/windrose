import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { ToolOptions, SubagentSnapshot } from "../tools/adapter.ts";
import { createV2Updates } from "../tools/acp-v2-updates.ts";
import { Subagents } from "../tools/session-observations.ts";
import { trackToolActivity } from "../tools/tool-activity.ts";
import { createDispatchRuntime, dispatchProgress } from "./dispatch-runtime.ts";
import { ProjectCatalog } from "./project-management.ts";
import { createPushService } from "./push-service.ts";
import { Store } from "./store.ts";

async function running(t: TestContext, version: 1 | 2 = 1, followUp = true) {
  const store = new Store(":memory:", false);
  const project = { id: "test", name: "测试", cwd: process.cwd() };
  const push = createPushService(store.push, undefined, async () => assert.fail("不应发送推送"));
  const started = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const runtime = createDispatchRuntime({
    store, projects: new ProjectCatalog([project], store), push,
    config: { tools: [{ id: "fixture", name: "测试工具", command: process.execPath, args: [], acpVersion: version }],
      timeoutMs: 2000, personalAgent: { enabled: true, followUp } },
    log: { warn: () => {} }, approvalEnabled: true,
    isClosing: () => false, isRemoteClosing: () => false, notifyTaskEvent: () => {},
    stopAfterStorageFailure: error => { errors.push(error); started.reject(error); },
    execute: async (_tool, options) => {
      options.onProtocol?.(version);
      options.onSession?.("session");
      started.resolve(options);
      await finish.promise;
      return { text: "正文", sessionId: "session" };
    },
  });
  t.after(async () => {
    finish.resolve();
    await runtime.waitForIdle();
    await push.close();
    store.close();
    assert.deepEqual(errors, []);
  });
  const { assignmentId } = store.createTask(project.id, "fixture", "测试巡检");
  runtime.schedule();
  const options = await started.promise;
  const current = runtime.assignments.get(assignmentId)!;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const advance = () => now += 60_000;
  const read = () => dispatchProgress(current);
  const send = () => {
    options.onReady?.();
    options.onStage?.("running");
    options.onPromptAttempt?.(options.cwd, "session");
    options.onPromptSent?.();
  };
  return { options, current, runtime, read, advance, send, finish };
}

test("B08 关闭跟进时不挂接额外的适配器进展回调", async t => {
  const { options, read, send } = await running(t, 1, false);
  send();
  assert.equal(options.onExecutionProgress, undefined);
  assert.equal(read(), null);
});

test("B03 巡检只观察已开始的执行，失联、首答和收尾有独立状态", async t => {
  assert.equal(dispatchProgress(undefined), undefined);
  const { options, read, advance, current, runtime, finish } = await running(t);
  assert.equal(read(), null);
  options.onReady?.();
  options.onStage?.("running");
  assert.equal(read(), null);
  options.onPromptAttempt?.(options.cwd, "session");
  assert.equal(read(), null);
  const start = advance();
  options.onPromptSent?.();
  const initial = read()!;
  assert.ok(initial.executionId);
  assert.deepEqual(initial, { executionId: initial.executionId, lastProgressAt: start, waiting: false });
  advance();
  assert.deepEqual(read(), initial);
  options.onPromptTerminal?.("end_turn");
  assert.equal(read(), null);
  await options.onParentDelivered!({ text: "已交付", sessionId: "session" });
  options.onBackgroundWork?.(2);
  assert.equal(read(), null);
  finish.resolve();
  await runtime.waitForIdle();
  assert.equal(dispatchProgress(runtime.assignments.get(current.assignmentId)), undefined);
});

test("B03 ACP v2 等待接收、未核实状态、审批和解除后的起算时间", async t => {
  const { options, read, advance, send } = await running(t, 2);
  send();
  assert.equal(read(), null);
  options.onPromptAccepted?.("user-id");
  assert.equal(read(), null);
  options.onPromptState?.("running");
  const start = read()!;
  assert.ok(start.executionId);
  options.onPromptState?.("requires_action");
  assert.equal(read()?.waiting, true);
  const resumed = advance();
  options.onPromptState?.("running");
  assert.deepEqual(read(), { ...start, lastProgressAt: resumed });
  advance();
  options.onPromptState?.("running");
  assert.equal(read()?.lastProgressAt, resumed);
  options.onPromptState?.("unknown");
  assert.equal(read(), undefined);
  options.onPromptState?.("idle");
  assert.equal(read(), null);
});

test("B03 并发审批和表单解除后重新起算，巡检间隔内的交互也要计入", async t => {
  const { options, read, advance, send, current } = await running(t);
  send();
  const approval = () => options.onApproval!({ command: "pwd", cwd: options.cwd }, options.signal!);
  const first = approval();
  const form = options.onElicitation!({ message: "输入", fields: [] }, options.signal!);
  assert.equal(read()?.waiting, true);
  advance();
  current.approvals!.values().next().value!.settle("cancel");
  assert.equal(read()?.waiting, true);
  const released = advance();
  current.elicitations!.values().next().value!.settle({ action: "cancel" });
  await Promise.all([first, form]);
  assert.equal(read()?.waiting, false);
  assert.equal(read()?.lastProgressAt, released);
  const brief = approval();
  const briefEnd = advance();
  current.approvals!.values().next().value!.settle("cancel");
  await brief;
  advance();
  assert.equal(read()?.lastProgressAt, briefEnd);
});

test("B04 仅真实阶段、正文、工具和子任务进展更新时钟", async t => {
  const { options, read, advance, send } = await running(t);
  send();
  const executionId = read()!.executionId;
  const changed = (event: () => void) => {
    const when = advance();
    event();
    assert.deepEqual(read(), { executionId, lastProgressAt: when, waiting: false });
  };
  const unchanged = (event: () => void) => {
    const previous = read();
    advance();
    event();
    assert.deepEqual(read(), previous);
  };
  unchanged(() => options.onLiveTelemetry?.({}));
  unchanged(() => options.onStage?.("running"));
  unchanged(() => options.onThought?.("思考"));
  changed(() => options.onVisibleText?.("新正文"));
  unchanged(() => options.onVisibleText?.(""));
  const { observe } = createV2Updates({ cwd: options.cwd, telemetry: {}, callbacks: options });
  const message = { sessionUpdate: "agent_message", messageId: "a", content: [{ type: "text", text: "新答复" }] };
  changed(() => observe(message));
  unchanged(() => observe({ ...message }));
  unchanged(() => observe({ ...message, sessionUpdate: "agent_thought" }));
  const activity = { id: "tool", kind: "read" as const, status: "in_progress" as const, at: "1" };
  const tool = { sessionUpdate: "tool_call_update", toolCallId: "tool", kind: "read", status: "in_progress" };
  changed(() => observe(tool));
  unchanged(() => observe({ ...tool, at: "2" }));
  changed(() => observe({ ...tool, status: "completed" }));
  const child: SubagentSnapshot = { childKey: "child", sessionId: "child", parentId: "session", generation: 1,
    state: "running", text: "", cancelSupported: false, activities: [activity] };
  changed(() => options.onSubagents?.([child]));
  unchanged(() => options.onSubagents?.([{ ...child, activities: [{ ...activity, at: "2" }] }]));
  changed(() => options.onSubagents?.([{ ...child, text: "新报告" }]));
  changed(() => options.onSubagents?.([{ ...child, text: "新报告", state: "idle" }]));
  changed(() => options.onBackgroundWork?.(1));
  unchanged(() => options.onBackgroundWork?.(1));
  changed(() => options.onBackgroundWork?.(0));
  options.onStage?.("finishing");
  assert.equal(read(), null);
});

test("B03 ACP v2 先报告运行再确认插入时，保留首次运行时间", async t => {
  const { options, read, advance, send } = await running(t, 2);
  send();
  options.onPromptState?.("running");
  const start = read();
  assert.ok(start);
  advance();
  options.onPromptAccepted?.("user-id");
  assert.deepEqual(read(), start);
});

test("B04 预览截断后继续接收正文，追加仍算进展", async t => {
  const { options, read, advance, send, current } = await running(t);
  send();
  options.onVisibleText?.("x".repeat(32 * 1024));
  assert.equal(current.truncated, true);
  const next = advance();
  options.onVisibleText?.("继续输出");
  assert.equal(read()?.lastProgressAt, next);
  advance();
  options.onVisibleText?.("");
  assert.equal(read()?.lastProgressAt, next);
  const edit = advance();
  const { observe } = createV2Updates({ cwd: options.cwd, telemetry: {}, callbacks: options });
  observe({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text: "新增正文" } });
  assert.equal(read()?.lastProgressAt, edit);
});

test("B03 停止请求立即退出巡检", async t => {
  const { current, runtime, read, send } = await running(t);
  send();
  assert.ok(read());
  runtime.requestStop(current);
  assert.equal(read(), null);
});

test("B03 超时收尾立即退出巡检", async t => {
  const { options, read, send } = await running(t);
  send();
  assert.ok(read());
  await options.onTimeout?.();
  assert.equal(read(), null);
  options.onPromptState?.("running");
  assert.equal(read(), null);
});

test("B04 ACP v2 预览满后整段替换、独立消息与子任务实际更新仍刷新进展", async t => {
  const { options, read, advance, send, current } = await running(t, 2);
  send();
  options.onPromptState?.("running");
  const { observe } = createV2Updates({ cwd: options.cwd, telemetry: {}, callbacks: options });
  const prefix = "x".repeat(25 * 1024);
  const answer = (text: string, messageId = "a") => ({
    sessionUpdate: "agent_message", messageId, content: [{ type: "text", text }],
  });
  observe(answer(prefix));
  const preview = current.preview;
  assert.ok(current.truncated);
  const children = new Subagents(options.onSubagents!, options.onBackgroundWork, undefined, options.onExecutionProgress);
  children.setRoot("session");
  children.observe("session", { sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" } });
  children.observe("child", answer(prefix));
  const background = (terminalId: string) => children.observe("session", {
    sessionUpdate: "state_update", state: "running", background: [{ type: "terminal", terminalId }],
  });
  for (const update of [
    (suffix: string) => observe(answer(prefix + suffix)),
    (id: string) => observe(answer("新增消息", id)),
    (suffix: string) => children.observe("child", answer(prefix + suffix)),
    background,
  ]) {
    for (let i = 0; i < 22; i++) {
      const now = advance();
      update(String(i));
      assert.equal(read()?.lastProgressAt, now);
    }
    const prior = read();
    advance();
    update("21");
    assert.deepEqual(read(), prior);
  }
  assert.equal(current.preview, preview);
});

for (const version of [1, 2] as const) {
  test("B04 ACP v" + version + " 第 64 个工具后仍跟进新调用，重复终态不重置时钟", async t => {
    const { options, read, advance, send, current } = await running(t, version);
    send();
    if (version === 2) options.onPromptState?.("running");
    const v2 = createV2Updates({ cwd: options.cwd, telemetry: {}, callbacks: options });
    const v1 = trackToolActivity(options.onActivitiesTruncated, options.onExecutionProgress);
    function update(toolCallId: string, status: "in_progress" | "completed") {
      if (version === 2) {
        v2.observe({ sessionUpdate: "tool_call_update", toolCallId, kind: "execute", status });
      } else {
        const activity = v1(status === "in_progress"
          ? { sessionUpdate: "tool_call", toolCallId, title: "检查", kind: "execute", status }
          : { sessionUpdate: "tool_call_update", toolCallId, status });
        if (activity) options.onActivity?.(activity);
      }
    }
    for (let i = 0; i < 86; i++) {
      for (const status of ["in_progress", "completed"] as const) {
        const now = advance();
        update(String(i), status);
        assert.equal(read()?.lastProgressAt, now);
        advance();
        update(String(i), status);
        assert.equal(read()?.lastProgressAt, now);
      }
    }
    assert.equal(current.parts.filter(part => part.type === "data-activity").length, 86);
    assert.equal(current.activitiesTruncated, undefined);
  });
}
