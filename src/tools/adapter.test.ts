import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import * as adapter from "./adapter.ts";
import { standaloneWorkspace, type ToolWorkspace } from "./tool-workspace.ts";
import { toolLaunchIdentity,
  UnconfirmedExitError, type ActiveTurnHandle, type AvailableCommandSummary, type ResumeFailureDiagnostic, type SessionCompactionSummary,
  type SessionNoticeSummary, type ToolActivity } from "./adapter.ts";
import type { ToolApproval } from "./approval.ts";
import { readHermesSessions } from "./hermes-sessions.ts";
import { directedColdStartLookupTimeoutMs, directedLookupTimeoutMs } from "./session-discovery.ts";
import { supportsManagedProcessIdentity } from "./managed-execution.ts";
import type { ToolTelemetry } from "./telemetry.ts";
import { identifyProjectDirectory } from "./working-directory.ts";
import { createDispatchApproval } from "../server/dispatch-approvals.ts";

// Each invocation owns its own session bindings, even when fixtures reuse options.
function standalone<T extends { cwd: string; workspace: ToolWorkspace }, R>(
  invoke: (tool: adapter.ToolCommand, options: T) => R,
) {
  return (tool: adapter.ToolCommand, options: Omit<T, "workspace">) =>
    invoke(tool, { ...options, workspace: standaloneWorkspace(options.cwd) } as T);
}
const runTool = standalone(adapter.runTool);
const readToolSettings = standalone(adapter.readToolSettings);
const readToolHandshake = standalone(adapter.readToolHandshake);
const listToolSessions = standalone(adapter.listToolSessions);
const discoverToolDirectories = standalone(adapter.discoverToolDirectories);

test("工具启动标识包含生效的工具配置目录", () => {
  for (const [id, variable] of [["codex", "CODEX_HOME"], ["hermes", "HERMES_HOME"]]) {
    const tool = { id, command: id, args: [] };
    const first = { [variable]: "/profile/first" };
    const second = { [variable]: "/profile/second" };
    assert.notDeepEqual(toolLaunchIdentity(tool, first), toolLaunchIdentity(tool, second));
    const explicit = { ...tool, env: { [variable]: "/profile/explicit" } };
    assert.deepEqual(toolLaunchIdentity(explicit, first), toolLaunchIdentity(explicit, second));
  }
});

function fakeTool(scenario: "normal" | "truncated" | "permission" | "permission_stall" | "timeout" | "startup_exit" |
  "turn_exit" | "inherited_exit" | "missing_key" | "detached" | "detached_stop" | "helper" | "unmarked" | "orphaned" | "image" | "image_refused" | "messages" |
  "many_activities" | "slow_init", pidFile?: string) {
  const script = `
    import { spawn } from "node:child_process";
    import { writeFileSync } from "node:fs";
    import readline from "node:readline";
    const output = message => console.log(JSON.stringify({jsonrpc:"2.0",...message}));
    const mode = ${JSON.stringify(scenario)};
    if (process.env.TESSERA_PROXY_SECRET || process.env.WINDROSE_PROXY_SECRET) process.exit(10);
    if (mode === "startup_exit") {
      console.error("PRIVATE_TOKEN=sensitive_fixture");
      process.exit(7);
    }
    for await (const line of readline.createInterface({input:process.stdin})) {
      const request = JSON.parse(line);
      const reply = result => output({id:request.id,result});
      const update = (sessionUpdate, content, messageId) => output({
        method:"session/update",params:{sessionId:"session",update:{sessionUpdate,content,messageId}}
      });
      if (request.method === "initialize" && mode === "slow_init") await new Promise(resolve => setTimeout(resolve, 300));
      if (request.method === "initialize") reply({protocolVersion:1,agentCapabilities:
        mode.startsWith("image") ? {promptCapabilities:{image:true}} : {}});
      if (request.method === "session/new") reply({sessionId:"session"});
      if (request.method === "session/prompt") {
        const [text, image, extra] = request.params.prompt;
        if (text?.type !== "text" || text.text !== ${JSON.stringify(options.prompt)}) process.exit(9);
        if (mode.startsWith("image")) {
          if (extra || image?.type !== "image" || image.mimeType !== "image/png" || image.data !== "AP+A") process.exit(9);
          if (mode === "image_refused") {
            output({id:request.id,error:{code:-32603,message:"Route refused the image"}});
            continue;
          }
        } else if (image) {
          process.exit(9);
        }
        if (mode === "inherited_exit") {
          spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
        }
        if (mode === "turn_exit" || mode === "inherited_exit") process.exit(8);
        if (mode === "missing_key") {
          output({id:request.id,error:{code:-32603,message:"no API key for provider sensitive_fixture"}});
          continue;
        }
        if (mode === "detached" || mode === "detached_stop") {
          const child = spawn(process.execPath, ["-e","setTimeout(()=>{},10000)"], { detached:true, stdio:"ignore",
            ...(mode === "detached_stop" ? { env: {} } : {}) });
          child.unref();
          writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
          if (mode === "detached_stop") {
            update("agent_message_chunk", { type: "text", text: "ready" });
            continue;
          }
        }
        if (mode === "unmarked") {
          const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { env: {}, stdio: "ignore" });
          helper.unref();
        }
        if (mode === "orphaned") {
          const intermediate = spawn(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { env: {}, stdio: 'ignore' }).unref()"],
            { env: {}, stdio: "ignore" });
          await new Promise(resolve => intermediate.once("exit", resolve));
        }
        if (mode === "helper") {
          const helper = spawn(process.execPath, ["-e", "process.stdin.resume()"],
            { detached: true, stdio: ["pipe", "ignore", "ignore"] });
          helper.unref();
        }
        if (mode === "timeout") continue;
        if (mode === "empty") {
          reply({stopReason:"end_turn"});
          continue;
        }
        if (mode === "permission" || mode === "permission_stall") {
          output({id:"permission",method:"session/request_permission",params:{
            sessionId:"session",toolCall:{toolCallId:"tool",title:"Write",kind:"edit"},
            options:[{kind:"allow_once",name:"Allow",optionId:"allow"}]
          }});
          if (mode === "permission_stall") continue;
          for await (const answer of readline.createInterface({input:process.stdin})) {
            const response = JSON.parse(answer);
            if (response.result?.outcome?.outcome !== "cancelled") process.exit(2);
            break;
          }
        }
        if (mode === "many_activities") {
          const updateActivity = update => output({method:"session/update",params:{sessionId:"session",update}});
          for (let i = 0; i < 64; i++) {
            updateActivity({sessionUpdate:"tool_call",toolCallId:"missing-kind-"+i,title:"读取",status:"completed"});
          }
          updateActivity({sessionUpdate:"tool_call",toolCallId:"first",title:"读取",kind:"read",status:"in_progress"});
          for (let i = 1; i < 66; i++) {
            updateActivity({sessionUpdate:"tool_call",toolCallId:"later-"+i,title:"读取",kind:"read",status:"completed"});
          }
          updateActivity({sessionUpdate:"tool_call_update",toolCallId:"first",status:"completed"});
        }
        update("agent_message_chunk",{type:"text",text:"Hello"}, mode === "messages" ? "first" : undefined);
        update("agent_thought_chunk",{type:"text",text:"Hidden"});
        update("agent_message_chunk",{type:"text",text:" world"}, mode === "messages" ? "second" : undefined);
        if (mode === "messages") update("agent_message_chunk",{type:"text",text:"🙂"}, "second");
        reply({stopReason:mode === "truncated" ? "max_tokens" : "end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

const options = { cwd: process.cwd(), prompt: "Say hello\n\nKeep it short.", timeoutMs: 2_000 };

function codexApprovalFixture(mode: "allow" | "disabled" | "unknown-range" | "stop" | "finish-on-stop") {
  const script = `
    import { createInterface } from "node:readline";
    const mode = ${JSON.stringify(mode)};
    const send = fields => console.log(JSON.stringify({ jsonrpc: "2.0", ...fields }));
    let prompt;
    let permissionCancelled = false;
    let turnCancelled = false;
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      if (request.method === "initialize") send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {},
        agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" } } });
      if (request.method === "session/new") send({ id: request.id, result: { sessionId: "session" } });
      if (request.method === "session/prompt") {
        prompt = request.id;
        send({ method: "session/request_permission", id: "permit", params: { sessionId: "session", toolCall: {
          toolCallId: "one", kind: "execute", status: "pending",
          title: "pwd", rawInput: { command: "/bin/zsh -lc 'pwd'", cwd: process.cwd() },
          ...(mode === "unknown-range" ? { unknownScope: "outside" } : {}),
        }, options: [{ optionId: "allow_once", kind: "allow_once", name: "Yes, proceed" }] } });
      }
      if (request.method === "session/cancel" && request.params.sessionId === "session") turnCancelled = true;
      if (request.id === "permit") {
        const outcome = request.result?.outcome;
        const accepted = outcome?.outcome === "selected" && outcome.optionId === "allow_once";
        if ((mode === "allow" && !accepted) || (mode !== "allow" && outcome?.outcome !== "cancelled")) process.exit(9);
        permissionCancelled = !accepted;
      }
      if (mode === "stop" && permissionCancelled && turnCancelled) {
        send({ id: prompt, result: { stopReason: "cancelled" } });
      } else if ((mode === "finish-on-stop" && permissionCancelled && turnCancelled) ||
          ((mode === "allow" || mode === "disabled" || mode === "unknown-range") && request.id === "permit")) {
        send({ method: "session/update", params: { sessionId: "session", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "受控结果" },
        } } });
        send({ id: prompt, result: { stopReason: "end_turn" } });
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

test("锁定 Codex ACP 原样校验许可请求，允许一次后同轮完成", async () => {
  const terminal: string[] = [];
  const allowed = await runTool(codexApprovalFixture("allow"), {
    ...options, unlimitedExecution: true,
    onApproval: async details => {
      assert.equal(details.kind, "command");
      assert.equal(details.command, "/bin/zsh -lc 'pwd'");
      assert.equal(details.cwd, options.cwd);
      assert.deepEqual(details.options?.map(o => o.optionId), ["allow_once"]);
      return "allow";
    },
    onPromptTerminal: reason => terminal.push(reason),
  });
  assert.equal(allowed.text, "受控结果");
  assert.deepEqual(terminal, ["end_turn"]);
  await assert.rejects(runTool(codexApprovalFixture("unknown-range"), {
    ...options, unlimitedExecution: true,
    onApproval: async () => { throw new Error("未知字段不应通过审批筛选"); },
  }), /需要人工处理/);
});

test("在途 Codex 轮次按许可请求到达时的远端能力处理", async () => {
  let available = false;
  let approvals = 0;
  const result = await runTool(codexApprovalFixture("allow"), {
    ...options, unlimitedExecution: true,
    onPromptSent: () => { available = true; },
    isApprovalAvailable: () => available,
    onApproval: async () => { approvals++; return "allow"; },
  });
  assert.equal(result.text, "受控结果");
  assert.equal(approvals, 1);

  await assert.rejects(runTool(codexApprovalFixture("disabled"), {
    ...options, unlimitedExecution: true, isApprovalAvailable: () => false,
    onApproval: async () => { assert.fail("未启用的审批不能交给远端"); },
  }), /需要人工处理/);
});

test("协作停止取消活跃审批并等待同一 ACP 轮次终态", async () => {
  const stop = new AbortController();
  const terminal: string[] = [];
  await assert.rejects(runTool(codexApprovalFixture("stop"), {
    ...options, unlimitedExecution: true, gracefulStopSignal: stop.signal,
    onApproval: (_details, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve("cancel"), { once: true });
      stop.abort();
    }),
    onPromptTerminal: reason => terminal.push(reason),
  }), { message: "工具执行已中止", requiresCheck: false });
  assert.deepEqual(terminal, ["cancelled"]);
});

test("协作停止和自然终态同时发生时保存已确认的答复", async () => {
  const stop = new AbortController();
  const completed = await runTool(codexApprovalFixture("finish-on-stop"), {
    ...options, unlimitedExecution: true, gracefulStopSignal: stop.signal,
    onApproval: (_details, signal) => new Promise(resolve => {
      signal.addEventListener("abort", () => resolve("cancel"), { once: true });
      stop.abort();
    }),
  });
  assert.equal(completed.text, "受控结果");
});

function antigravityApprovalFixture(mode: "empty" | "cancelled" | "stall" | "answer" | "retry" | "error" | "exit" | "child") {
  const script = `
    import { createInterface } from "node:readline";
    const mode = ${JSON.stringify(mode)};
    const send = fields => console.log(JSON.stringify({ jsonrpc: "2.0", ...fields }));
    let prompt;
    const requestApproval = (id, sessionId = "session") => send({ method: "session/request_permission", id, params: {
      sessionId, toolCall: { toolCallId: id, kind: "execute", status: "pending", title: "读取仓库状态" },
      options: [{ optionId: "once", kind: "allow_once", name: "Allow" }] } });
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      if (request.method === "initialize") send({ id: request.id, result: { protocolVersion: 1, agentCapabilities: {},
        agentInfo: { name: "Antigravity ACP Server", version: "1.6.1" } } });
      if (request.method === "session/new") send({ id: request.id, result: { sessionId: "session" } });
      if (request.method === "session/prompt") {
        prompt = request.id;
        if (mode === "child") {
          send({ method: "session/update", params: { sessionId: "session", update: {
            sessionUpdate: "subagent_update", sessionId: "child", state: { state: "running" },
          } } });
          requestApproval("first", "child");
        } else requestApproval("first");
      }
      if (request.id === "first") {
        if (request.result?.outcome?.outcome !== "cancelled") process.exit(9);
        if (mode === "stall") continue;
        if (mode === "exit") process.exit(13);
        if (mode === "child") send({ method: "session/update", params: { sessionId: "session", update: {
          sessionUpdate: "subagent_update", sessionId: "child", state: { state: "idle", stopReason: "cancelled" },
        } } });
        if (mode === "retry") { requestApproval("second"); continue; }
        if (mode === "answer") send({ method: "session/update", params: { sessionId: "session", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "未执行命令，已提供答复" },
        } } });
        if (mode === "error") { send({ id: prompt, result: { stopReason: "max_tokens" } }); continue; }
        send({ id: prompt, result: { stopReason: mode === "cancelled" ? "cancelled" : "end_turn" } });
      }
      if (request.id === "second") {
        if (request.result?.outcome?.outcome !== "selected" || request.result.outcome.optionId !== "once") process.exit(10);
        send({ id: prompt, result: { stopReason: "end_turn" } });
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

test("Antigravity 根审批到期后保留原因，按真实终态判定是否需要核对", async t => {
  const expiredMessage = "工具审批超时（5 分钟内未收到决定），本次请求已取消";
  for (const mode of ["empty", "cancelled", "stall", "answer", "retry", "error", "exit", "child"] as const) {
    await t.test(mode, async t => {
      let approvals = 0;
      const run = runTool(antigravityApprovalFixture(mode), {
        ...options, unlimitedExecution: true, toolId: "antigravity",
        ...(mode === "child" ? { onSubagents() {} } : {}),
        onApproval: async (details, signal, childKey) => {
          assert.equal(Boolean(childKey), mode === "child");
          approvals++;
          t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
          try {
            const approval = createDispatchApproval(details, signal, () => {});
            t.mock.timers.tick(299_999);
            assert.equal(approval.active(), true);
            if (approvals === 2) approval.settle({ outcome: "selected", optionId: "once" });
            else t.mock.timers.tick(1);
            const decision = await approval.promise;
            assert.equal(approval.active(), false);
            return decision;
          } finally { t.mock.timers.reset(); }
        },
      });
      if (mode === "answer") assert.equal((await run).text, "未执行命令，已提供答复");
      else if (mode === "retry" || mode === "child") await assert.rejects(run, { message: "工具未返回可交付文字", requiresCheck: false });
      else if (mode === "error") await assert.rejects(run, { message: "工具未正常交付（max_tokens）", requiresCheck: false });
      else if (mode === "exit") await assert.rejects(run, {
        message: "工具执行失败（退出码 13），此前" + expiredMessage,
        stage: "running", requiresCheck: true,
      });
      else if (mode === "stall") await assert.rejects(run, {
        message: expiredMessage + "，等待工具返回执行终态超时", stage: "running", requiresCheck: true,
      });
      else await assert.rejects(run, { message: expiredMessage, stage: "finishing", requiresCheck: false });
      assert.equal(approvals, mode === "retry" ? 2 : 1);
    });
  }
});

test("主动取消或审批撤回不报告审批超时", async t => {
  for (const reason of ["operator", "withdrawn"] as const) {
    await t.test(reason, async t => {
      await assert.rejects(runTool(antigravityApprovalFixture("empty"), {
        ...options, unlimitedExecution: true, toolId: "antigravity",
        onApproval: async (details, signal) => {
          const controller = new AbortController();
          t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
          try {
            const approval = createDispatchApproval(details, AbortSignal.any([signal, controller.signal]), () => {});
            t.mock.timers.tick(299_999);
            if (reason === "operator") approval.settle("cancel");
            else controller.abort();
            t.mock.timers.tick(1);
            const decision = await approval.promise;
            assert.equal(decision, "cancel");
            return decision;
          } finally { t.mock.timers.reset(); }
        },
      }), { message: "工具未返回可交付文字", requiresCheck: false });
    });
  }
});

test("保留 ACP 助手消息 ID 和完整正文的 UTF-16 边界", async () => {
  const observed: Array<[string, string | null | undefined]> = [];
  const result = await runTool(fakeTool("messages"), {
    ...options, onVisibleText: (chunk, id) => observed.push([chunk, id]),
  });
  assert.deepEqual(observed, [["Hello", "first"], [" world", "second"], ["🙂", "second"]]);
  assert.equal(result.text, "Hello world🙂");
  assert.deepEqual(result.messageBoundaries, [
    { id: "acp:first", start: 0, end: 5 },
    { id: "acp:second", start: 5, end: 13 },
  ]);
});

test("超过 64 条工具活动不截断，较早和较晚活动的终态都正常报告", async () => {
  const activities: ToolActivity[] = [];
  let truncations = 0;
  await runTool(fakeTool("many_activities"), {
    ...options, onActivity: activity => activities.push(activity), onActivitiesTruncated: () => { truncations++; },
  });
  assert.equal(truncations, 0);
  assert.ok(new Set(activities.map(activity => activity.id)).size > 64);
  assert.deepEqual(activities.filter(activity => activity.id === "first").map(activity => activity.status),
    ["in_progress", "completed"]);
});

function editFixtureTool(interrupt: boolean) {
  const fixture = readFileSync(new URL("./testdata/codex-acp-2.9.0-edit.json", import.meta.url), "utf8");
  const script = `
    import { createInterface } from "node:readline";
    const fixture = ${fixture.trim()};
    const interrupt = ${interrupt};
    const send = message => new Promise(resolve =>
      process.stdout.write(JSON.stringify({jsonrpc:"2.0",...message}) + "\\n", resolve));
    for await (const line of createInterface({input:process.stdin})) {
      const {id, method} = JSON.parse(line);
      const reply = result => send({id,result});
      const update = update => send({method:"session/update",params:{sessionId:"session",update}});
      if (method === "initialize") await reply({
        protocolVersion:1, agentInfo:{name:fixture.agent,version:fixture.adapterVersion},
      });
      if (method === "session/new") await reply({sessionId:"session"});
      if (method !== "session/prompt") continue;
      await update({sessionUpdate:"tool_call_update",toolCallId:"unseen",kind:"move",status:"completed"});
      for (const event of fixture.updates.slice(0, interrupt ? 3 : undefined)) {
        await update(event);
        if (event.sessionUpdate === "tool_call") {
          await update({sessionUpdate:"tool_call_update",toolCallId:event.toolCallId,title:"updated\u202Etitle"});
        }
        if (event.status === "completed") {
          await update({sessionUpdate:"tool_call_update",toolCallId:event.toolCallId,status:"in_progress"});
        }
      }
      if (interrupt) {
        await new Promise(resolve => setTimeout(resolve, 30));
        process.exit(8);
      }
      await update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"FIXTURE_DONE"}});
      await reply({stopReason:fixture.stopReason});
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

test("用真实 Codex ACP 样本报告无正文期间的工具活动、标题规范化与部分状态更新", async () => {
  const activity: ToolActivity[] = [];
  const order: string[] = [];
  const result = await runTool(editFixtureTool(false), {
    ...options,
    onActivity: event => { activity.push(event); order.push(event.status); },
    onVisibleText: text => order.push(text),
  });
  assert.equal(result.text, "FIXTURE_DONE");
  assert.equal(result.diffCandidates, undefined);
  assert.deepEqual(order, [
    "in_progress", "in_progress", "completed",
    "in_progress", "in_progress", "completed",
    "in_progress", "in_progress", "completed",
    "FIXTURE_DONE",
  ]);
  assert.deepEqual(activity.map(({ kind, status, at }) => {
    assert.ok(Number.isFinite(Date.parse(at)));
    return { kind, status };
  }), [
    { kind: "read", status: "in_progress" }, { kind: "read", status: "in_progress" }, { kind: "read", status: "completed" },
    { kind: "edit", status: "in_progress" }, { kind: "edit", status: "in_progress" }, { kind: "edit", status: "completed" },
    { kind: "read", status: "in_progress" }, { kind: "read", status: "in_progress" }, { kind: "read", status: "completed" },
  ]);
  assert.equal(activity[1].title, "updated title");
  assert.equal(activity[2].title, "updated title");
  for (const event of activity) {
    assert.deepEqual(Object.keys(event).sort(), ["at", "id", "kind", "status", "title"]);
    assert.ok(event.id);
  }
  assert.equal(activity[0].id, activity[2].id);
  assert.notEqual(activity[0].id, activity[3].id);
});

test("Codex 同意采集后，完成编辑的差异片段随成功派发返回", async () => {
  const result = await runTool(editFixtureTool(false), { ...options, collectDiffs: true });
  assert.equal(result.diffCandidates?.truncated, false);
  assert.deepEqual(result.diffCandidates?.candidates.map(({ path, text }) => ({ path, text })), [
    { path: "fixture.txt", text: "修改前\nalpha\n\n\n修改后\nbeta\n" },
  ]);
});

test("工具上报活动后中断仍需核对，记录执行阶段且不发布正文", async () => {
  const activity: ToolActivity[] = [];
  await assert.rejects(runTool(editFixtureTool(true), {
    ...options, onActivity: event => activity.push(event), onVisibleText: () => assert.fail("工具未返回正文"),
  }), { stage: "running", requiresCheck: true });
  assert.deepEqual(activity.map(event => [event.kind, event.status]), [
    ["read", "in_progress"], ["read", "in_progress"], ["read", "completed"], ["edit", "in_progress"], ["edit", "in_progress"],
  ]);
});

test("工具子进程不继承旧版和新版代理密钥", async () => {
  const tool = { ...fakeTool("normal"), env: {
    TESSERA_PROXY_SECRET: "old-private-proxy", WINDROSE_PROXY_SECRET: "new-private-proxy",
  } };
  assert.equal((await runTool(tool, options)).text, "Hello world");
});

test("截图派发传递文本和图片块，未声明能力时在发送前中止", async () => {
  const image = { mimeType: "image/png" as const, data: Uint8Array.of(9, 0, 255, 128, 9).subarray(1, 4) };
  assert.equal((await runTool(fakeTool("image"), { ...options, image })).text, "Hello world");
  await assert.rejects(runTool(fakeTool("normal"), {
    ...options, image, onReady: () => assert.fail("不应启动派发"),
  }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /未声明支持图片输入/);
    assert.notEqual((error as { requiresCheck?: boolean }).requiresCheck, true);
    return true;
  });
  await assert.rejects(runTool(fakeTool("image_refused"), { ...options, image }), error => {
    assert.ok(error instanceof Error);
    assert.equal((error as { requiresCheck?: boolean }).requiresCheck, true);
    return true;
  });
});

function resumableTool(scenario: "load" | "resume" | "rejected" | "active_writer" | "exit" | "different" | "hermes") {
  const script = `
    import { dirname } from "node:path";
    import { createInterface } from "node:readline";
    const scenario = ${JSON.stringify(scenario)};
    const send = message => console.log(JSON.stringify({jsonrpc: "2.0", ...message}));
    let sessionId;
    const message = text => send({method: "session/update", params: {
      sessionId, update: {sessionUpdate: "agent_message_chunk", content: {type: "text", text}},
    }});
    for await (const line of createInterface({input: process.stdin})) {
      const {id, method, params} = JSON.parse(line);
      const reply = result => send({id, result});
      if (method === "initialize") reply({protocolVersion: 1,
        agentInfo: scenario === "hermes" ? {name: "hermes-agent", version: "fixture"} : undefined,
        agentCapabilities: {
        loadSession: true,
        sessionCapabilities: scenario === "load" ? {list: {}} : {list: {}, resume: {}},
      }});
      if (method === "session/list") {
        reply(params.cursor === "next" || scenario === "hermes" ? {sessions: [
          {sessionId: "prior", cwd: params.cwd ?? process.cwd(), title: "已有会话", updatedAt: "2026-11-23T00:00:00Z"},
        ]} : {sessions: [{sessionId: "outside", cwd: dirname(process.cwd()), title: "其他项目"}], nextCursor: "next"});
      }
      if (method === "session/new") {
        sessionId = "new";
        reply({sessionId});
      }
      if (method === "session/load" || method === "session/resume") {
        if ((scenario === "load") !== (method === "session/load")) process.exit(2);
        if (scenario === "exit") process.exit(7);
        if (scenario === "rejected") {
          send({id, error: {code: -32603, message: "provider secret must not be in output", data: {secret: "private credential"}}});
          continue;
        }
        if (scenario === "active_writer") {
          send({id, error: {code: -32600, message: "Invalid request", data: {
            reason: "thread_active_writer", details: "private active owner", threadId: "private thread",
          }}});
          continue;
        }
        sessionId = params.sessionId;
        message("历史答复");
        reply(scenario === "different" ? {sessionId: "unexpected"} : {});
      }
      if (method === "session/prompt") {
        if (params.sessionId !== sessionId) process.exit(3);
        message(sessionId === "new" ? "新会话" : "续聊结果");
        reply({stopReason: "end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

test("列出项目匹配会话、保留分页，并验证所选会话的目录", async () => {
  const tool = resumableTool("resume");
  const first = await listToolSessions(tool, options);
  assert.deepEqual(first.sessions, []);
  assert.ok(first.nextCursor);
  assert.notEqual(first.nextCursor, "next");
  const next = await listToolSessions(tool, { ...options, cursor: first.nextCursor });
  assert.deepEqual(next.sessions, [{ sessionId: "prior", title: "已有会话", updatedAt: "2026-11-23T00:00:00Z" }]);
  assert.ok(next.nextCursor);
  const aliases = await listToolSessions(tool, { ...options, cursor: next.nextCursor });
  assert.deepEqual(aliases.sessions, []);
  assert.deepEqual(await runTool(tool, options), { text: "新会话", sessionId: "new" });
  const preview: string[] = [];
  assert.deepEqual(await runTool(tool, {
    ...options, resume: { sessionId: "prior", requireListed: true }, onVisibleText: text => preview.push(text),
  }),
    { text: "续聊结果", sessionId: "prior" });
  assert.deepEqual(preview, ["续聊结果"]);
  for (const requireListed of [true, false]) {
    await assert.rejects(runTool(tool, { ...options, resume: { sessionId: "outside", requireListed } }),
      /会话不在当前项目/);
  }
});

function workspaceTool(sessionCapabilities: object, loadSession = false) {
  const script = `
    import { createInterface } from "node:readline";
    const send = fields => console.log(JSON.stringify({jsonrpc: "2.0", ...fields}));
    let setup;
    let sessionId;
    for await (const line of createInterface({input: process.stdin})) {
      const {id, method, params} = JSON.parse(line);
      const reply = result => send({id, result});
      if (method === "initialize") {
        reply({protocolVersion: 1, agentCapabilities: ${JSON.stringify({ sessionCapabilities, loadSession })}});
      }
      if (["session/new", "session/resume", "session/load", "session/fork"].includes(method)) {
        setup = {method, params};
        sessionId = method === "session/fork" ? "forked" : params.sessionId ?? "new";
        if (method === "session/new") {
          reply({sessionId, models: {currentModelId: "fixture", availableModels: [
            {modelId: "fixture", name: JSON.stringify(setup)},
          ]}});
        } else {
          reply(method === "session/fork" ? {sessionId} : {});
        }
      }
      if (method === "session/prompt") {
        send({method: "session/update", params: {sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: {type: "text", text: JSON.stringify(setup)},
        }}});
        reply({stopReason: "end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
}

test("ACP 会话携带主目录和声明支持的完整额外目录列表", async () => {
  const cwd = realpathSync(options.cwd);
  const additionalDirectories = [join(dirname(cwd), "shared"), join(dirname(cwd), "docs")];
  const resume = { sessionId: "prior", requireListed: false };
  for (const method of ["new", "resume", "load", "fork"] as const) {
    const events: string[] = [];
    const fork = { onRequest: () => { events.push("fork"); }, onCreated() {} };
    const capabilities = {
      additionalDirectories: {},
      ...(method === "resume" || method === "fork" ? { resume: {} } : {}),
      ...(method === "fork" ? { fork: {} } : {}),
    };
    const result = await runTool(workspaceTool(capabilities, method === "load"), {
      ...options,
      onSessionWorkspace(directories, actualCwd) {
        assert.equal(actualCwd, cwd);
        assert.deepEqual(directories, additionalDirectories);
        events.push("workspace");
      },
      additionalDirectories: async () => {
        events.push("directories");
        return { directories: additionalDirectories, assertCurrent: () => { events.push("check"); } };
      },
      ...(method === "new" ? {} : { resume }),
      ...(method === "fork" ? { fork } : {}),
    });
    const checks = ["directories", "workspace", "check"];
    assert.deepEqual(events.slice(0, checks.length), checks);
    assert.deepEqual(events.slice(checks.length).filter(event => event !== "check"), method === "fork" ? ["fork"] : []);
    assert.ok(events.filter(event => event === "check").length >= 2, "会话建立和任务发送均要复核");
    assert.deepEqual(JSON.parse(result.text), {
      method: `session/${method}`,
      params: { cwd, mcpServers: [], additionalDirectories, ...(method === "new" ? {} : { sessionId: "prior" }) },
    });
  }
});

test("ACP 附加目录为空或能力未声明时省略请求字段", async () => {
  const cwd = realpathSync(options.cwd);
  let checked = false;
  const unsupported = await runTool(workspaceTool({ resume: {} }), {
    ...options, additionalDirectories: () => { throw new Error("Agent 未声明额外目录能力"); },
    onSessionWorkspace(directories, actualCwd) {
      assert.equal(actualCwd, cwd);
      assert.deepEqual(directories, []);
      checked = true;
    },
    resume: { sessionId: "prior", requireListed: false },
  });
  assert.ok(checked);
  assert.deepEqual(JSON.parse(unsupported.text), {
    method: "session/resume", params: { sessionId: "prior", cwd, mcpServers: [] },
  });
  const empty = await runTool(workspaceTool({ additionalDirectories: {} }), { ...options, additionalDirectories: [] });
  assert.deepEqual(JSON.parse(empty.text), { method: "session/new", params: { cwd, mcpServers: [] } });
});

test("ACP 模型设置探测使用项目额外目录", async () => {
  const cwd = realpathSync(options.cwd);
  const additionalDirectories = [join(dirname(cwd), "shared")];
  const checked: unknown[] = [];
  const settings = await readToolSettings(workspaceTool({ additionalDirectories: {} }), {
    ...options, cwd, additionalDirectories,
    onSessionWorkspace(directories, actualCwd) {
      checked.push({ cwd: actualCwd, additionalDirectories: directories });
    },
  });
  assert.deepEqual(checked, [{ cwd, additionalDirectories }]);
  const model = settings.model?.choices[0];
  assert.ok(model);
  assert.deepEqual(JSON.parse(model.label), { method: "session/new", params: { cwd, mcpServers: [], additionalDirectories } });
});

test("已交付派发可恢复工具中途移入同仓库 worktree 的会话", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-worktree-session-")));
  try {
    const cwd = join(root, "repo");
    const worktree = join(cwd, ".claude", "worktrees", "feat");
    const other = join(root, "other");
    const git = (dir: string, ...args: string[]) => promisify(execFile)("git", ["-C", dir, ...args]);
    for (const dir of [cwd, other]) {
      mkdirSync(dir);
      await git(dir, "init", "-q");
      await git(dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init");
    }
    await git(cwd, "worktree", "add", "-q", "-b", "feat", worktree);
    await git(cwd, "worktree", "add", "-q", "-b", "outside", join(root, "outside"));
    mkdirSync(join(worktree, "sub"));
    const script = String.raw`
      import { createInterface } from "node:readline";
      const [, canonical, worktree, other, outside, failWorktreeList] = process.argv;
      let sessionId;
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}));
        const reply = result => send({id,result});
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}});
        if (method === "session/list" && failWorktreeList && params.cwd === worktree) send({id,error:{code:-32603,message:"boom"}});
        else if (method === "session/list") reply({sessions:[
          {sessionId:"moved",cwd:worktree,global:!!failWorktreeList}, {sessionId:"nested",cwd:worktree + "/sub"},
          {sessionId:"foreign",cwd:other}, {sessionId:"outside",cwd:outside},
        ].filter(entry => params.cwd === undefined ? entry.global !== false : entry.cwd === params.cwd)});
        if (method === "session/resume") {
          if (params.cwd !== canonical) process.exit(3);
          sessionId = params.sessionId;
          reply({sessionId});
        }
        if (method === "session/prompt") {
          send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:sessionId}}}});
          reply({stopReason:"end_turn"});
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script,
      cwd, worktree, other, join(root, "outside")] };
    const projectOptions = { ...options, cwd };
    const delivered = (sessionId: string) => ({ sessionId, requireListed: false, previouslyDelivered: true });
    assert.equal((await runTool(tool, { ...projectOptions, resume: delivered("moved") })).sessionId, "moved");
    assert.deepEqual((await listToolSessions(tool, projectOptions)).sessions, []);
    await assert.rejects(runTool(tool, { ...projectOptions, resume: { sessionId: "moved", requireListed: true } }),
      /会话不在当前项目/);
    await assert.rejects(runTool(tool, { ...projectOptions, resume: delivered("nested") }), /会话不在当前项目/);
    await assert.rejects(runTool(tool, { ...projectOptions, resume: delivered("foreign") }), /会话不在当前项目/);
    await assert.rejects(runTool(tool, { ...projectOptions, resume: delivered("outside") }), /会话不在当前项目/);
    const failingList = { ...tool, args: [...tool.args, "fail"] };
    assert.equal((await runTool(failingList, { ...projectOptions, resume: delivered("moved") })).sessionId, "moved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("仅显式旧目录或仍同属原项目的已交付派发可恢复符号链接会话", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-linked-project-")));
  try {
    const cwd = join(root, "project");
    const linked = join(root, "linked");
    const ancestorLink = join(root, "ancestor-alias");
    const other = join(root, "other");
    mkdirSync(cwd);
    mkdirSync(other);
    mkdirSync(join(cwd, "child"));
    mkdirSync(join(other, "child"));
    symlinkSync(cwd, linked);
    symlinkSync(cwd, ancestorLink);
    const script = String.raw`
      import { createInterface } from "node:readline";
      const [, canonical, previous, other, aliasChild] = process.argv;
      let sessionId;
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}));
        const reply = result => send({id,result});
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}});
        if (method === "session/list") reply({sessions:[
          {sessionId:"prior",cwd:previous}, {sessionId:"outside",cwd:other}, {sessionId:"parent-alias",cwd:aliasChild},
        ]
          .filter(entry => params.cwd === undefined || entry.cwd === params.cwd)});
        if (method === "session/resume" || method === "session/new") {
          if (params.cwd !== canonical) process.exit(3);
          sessionId = params.sessionId ?? "new";
          reply({sessionId});
        }
        if (method === "session/prompt") {
          send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:sessionId}}}});
          reply({stopReason:"end_turn"});
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script,
      cwd, linked, other, join(ancestorLink, "child")] };
    const linkedOptions = { ...options, cwd: linked };
    const movedOptions = { ...options, cwd, previousCwd: linked };
    const external = { sessionId: "prior", requireListed: true };
    const previouslyDelivered = { sessionId: "prior", requireListed: false, previouslyDelivered: true };
    assert.deepEqual((await listToolSessions(tool, linkedOptions)).sessions, []);
    await assert.rejects(runTool(tool, { ...linkedOptions, resume: external }), /会话不在当前项目/);
    assert.deepEqual((await listToolSessions(tool, movedOptions)).sessions.map(item => item.sessionId), ["prior"]);
    assert.equal((await runTool(tool, {
      ...movedOptions, resume: external,
    })).sessionId, "prior");
    assert.equal((await runTool(tool, {
      ...options, cwd, resume: previouslyDelivered,
    })).sessionId, "prior");
    await assert.rejects(runTool(tool, {
      ...linkedOptions, resume: { sessionId: "outside", requireListed: true },
    }), /会话不在当前项目/);
    assert.equal((await runTool(tool, linkedOptions)).sessionId, "new");
    unlinkSync(linked);
    assert.deepEqual((await listToolSessions(tool, { ...options, cwd })).sessions, []);
    assert.deepEqual((await listToolSessions(tool, movedOptions)).sessions.map(item => item.sessionId), ["prior"]);
    assert.equal((await runTool(tool, {
      ...movedOptions, resume: { sessionId: "prior", requireListed: true },
    })).sessionId, "prior");

    symlinkSync(other, linked);
    unlinkSync(ancestorLink);
    symlinkSync(other, ancestorLink);
    const retargeted = { ...options, cwd: other };
    assert.deepEqual((await listToolSessions(tool, retargeted)).sessions.map(item => item.sessionId), ["outside"]);
    assert.deepEqual((await listToolSessions(tool, { ...options, cwd: join(other, "child") })).sessions, []);
    await assert.rejects(runTool(tool, { ...retargeted, resume: external }), /会话不在当前项目/);
    await assert.rejects(runTool(tool, { ...options, cwd: join(other, "child"),
      resume: { sessionId: "parent-alias", requireListed: true } }), /会话不在当前项目/);
    assert.deepEqual((await listToolSessions(tool, movedOptions)).sessions, []);
    await assert.rejects(runTool(tool, { ...movedOptions, resume: external }), /会话不在当前项目/);
    await assert.rejects(runTool(tool, { ...movedOptions, resume: previouslyDelivered }), /会话不在当前项目/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("仅有 load 能力时恢复会话，旧答复不计入本轮结果", async () => {
  assert.deepEqual(await runTool(resumableTool("load"), {
    ...options, resume: { sessionId: "prior", requireListed: false },
  }), { text: "续聊结果", sessionId: "prior" });
});

test("迁移项目先定向查找当前和旧目录，旧目录不可查询时继续验证", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "windrose-resume-moved-")));
  try {
    const cwd = join(root, "project");
    const alias = join(root, "linked-project");
    const missing = join(root, "previous-project");
    mkdirSync(cwd);
    symlinkSync(cwd, alias);
    const script = String.raw`
      import { createInterface } from "node:readline";
      const [, canonical, previous, missing, target] = process.argv;
      const entry = sessionId => ({sessionId, cwd: sessionId === "canonical" ? canonical : sessionId === "linked" ? previous : missing});
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
        const reply = result => send({id,result});
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}});
        if (method === "session/list") {
          if (params.cwd === canonical) reply({sessions:[entry("canonical")]});
          else if (params.cwd === previous) reply({sessions:[entry("linked")]});
          else if (params.cwd === missing) send({id,error:{code:-32002,message:"Resource not found"}});
          else {
            const page = Number(params.cursor ?? 1);
            const found = target === "moved" || page === 9;
            reply(found ? {sessions:[entry(target)]} : {sessions:[],nextCursor:String(page+1)});
          }
        }
        if (method === "session/resume") {
          if (params.cwd !== canonical || params.sessionId !== target) process.exit(2);
          reply({sessionId:target});
        }
        if (method === "session/prompt") {
          send({method:"session/update",params:{sessionId:target,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:target}}}});
          reply({stopReason:"end_turn"});
        }
      }
    `;
    for (const [sessionId, previousCwd] of [["canonical", alias], ["linked", alias], ["moved", missing]]) {
      const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, cwd, alias, missing, sessionId] };
      assert.deepEqual(await runTool(tool, {
        ...options, cwd, previousCwd, resume: { sessionId, requireListed: true },
      }), { sessionId, text: sessionId });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function resumeLookupFixture(scenario: "cold" | "paged" | "stalled", previousCwd = "", log = "",
  agentName = "@agentclientprotocol/codex-acp") {
  const script = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const [, scenario, previousCwd, log, agentName] = process.argv;
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      if (id === undefined) continue;
      if (log) appendFileSync(log, method + "\n");
      const send = packet => console.log(JSON.stringify({jsonrpc:"2.0",...packet}));
      const reply = result => send({id,result});
      if (method === "initialize") reply({protocolVersion:1,
        agentInfo:{name:agentName,version:"1.0.0"},
        agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}});
      if (method === "session/list") {
        if (scenario === "cold" && params.cwd) {
          await delay(2000);
          reply({sessions:[{sessionId:"existing",cwd:process.cwd()}]});
        }
        if (scenario === "paged") {
          if (params.cwd === process.cwd()) {
            await delay(450);
            reply({sessions:[],nextCursor:String(Number(params.cursor ?? 0) + 1)});
          } else if (params.cwd) reply({sessions:[]});
          else reply({sessions:[{sessionId:"existing",cwd:previousCwd}]});
        }
      }
      if (method === "session/resume") {
        if (params.sessionId !== "existing") throw new Error("Unexpected session id");
        reply({sessionId:"existing"});
      }
      if (method === "session/prompt") {
        send({method:"session/update",params:{sessionId:"existing",update:{
          sessionUpdate:"agent_message_chunk",content:{type:"text",text:"resumed"},
        }}});
        reply({stopReason:"end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, scenario, previousCwd, log, agentName] };
}

test("Codex 准备总时限为 4 秒时仍能全局查找旧项目会话并续聊", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-codex-resume-"));
  try {
    const previousCwd = join(root, "previous-project");
    assert.deepEqual(await runTool(resumeLookupFixture("paged", previousCwd), {
      ...options, timeoutMs: 4000, previousCwd, resume: { sessionId: "existing", requireListed: true },
    }), { sessionId: "existing", text: "resumed" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 首次项目会话查找可等待账户检查完成", async () => {
  assert.deepEqual(await runTool(resumeLookupFixture("cold"), {
    ...options, timeoutMs: 8000, resume: { sessionId: "existing", requireListed: true },
  }), { sessionId: "existing", text: "resumed" });
});

test("非 Codex 适配器的首次项目会话查找同样在准备总时限内享有冷启动预算", async () => {
  assert.deepEqual(await runTool(resumeLookupFixture("cold", "", "", "Antigravity ACP Server"), {
    ...options, timeoutMs: 8000, resume: { sessionId: "existing", requireListed: true },
  }), { sessionId: "existing", text: "resumed" });
});

test("Codex 会话查找达到准备总时限时不恢复会话或发送正文", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-codex-resume-deadline-"));
  try {
    const log = join(root, "requests.log");
    let promptAttempted = false;
    await assert.rejects(runTool(resumeLookupFixture("stalled", "", log), {
      ...options, timeoutMs: 1000, unlimitedExecution: true,
      resume: { sessionId: "existing", requireListed: true },
      onPromptAttempt: () => { promptAttempted = true; },
    }), { message: "工具恢复会话超时", stage: "resuming_session", requiresCheck: false });
    assert.equal(promptAttempted, false);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/list"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("首轮会话查找冷启动预算封顶为 10 秒并保留全局与恢复余量", () => {
  const now = 10_000;
  assert.equal(directedColdStartLookupTimeoutMs, 10_000);
  assert.equal(directedLookupTimeoutMs(undefined, now), 1500);
  assert.equal(directedLookupTimeoutMs(now + 120_000, now), 10_000);
  assert.equal(directedLookupTimeoutMs(now + 10_000, now), 7000);
  assert.equal(directedLookupTimeoutMs(now + 4000, now), 1500);
});

test("恢复会话时限制全局分页和单次查询时间，并区分超时与分页上限", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-resume-limit-"));
  try {
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { dirname } from "node:path";
      import { createInterface } from "node:readline";
      const [, log, scenario] = process.argv;
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        if (id === undefined) continue;
        const reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
        appendFileSync(log, method + "\n");
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{}}}});
        if (method === "session/list") {
          if (params.cwd) reply({sessions:[]});
          else if (scenario === "paged") {
            const page = Number(params.cursor ?? 0);
            reply({sessions:[{sessionId:"missing",cwd:dirname(process.cwd())}],nextCursor:page === 200 ? undefined : String(page + 1)});
          }
        }
      }
    `;
    for (const scenario of ["paged", "stalled"]) {
      const log = join(root, scenario);
      const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, scenario] };
      const diagnostics: ResumeFailureDiagnostic[] = [];
      await assert.rejects(runTool(tool, {
        ...options, timeoutMs: 5000, resume: { sessionId: "missing", requireListed: true },
        onResumeFailure: diagnostic => diagnostics.push(diagnostic),
      }), scenario === "stalled" ? /会话验证超时/ : /会话验证超出查找限制/);
      assert.equal(diagnostics.length, 1);
      assert.equal(diagnostics[0].method, "session/list");
      assert.equal(diagnostics[0].kind, scenario === "stalled" ? "lookup_timeout" : "lookup_limit");
      assert.equal(diagnostics[0].lookupScope, "global");
      assert.equal(diagnostics[0].globalLookupTimedOut, scenario === "stalled");
      const requests = readFileSync(log, "utf8").trim().split("\n");
      assert.ok(requests.length < 20);
      assert.ok(requests.slice(1).every(method => method === "session/list"));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 续聊优先用本地状态库验证项目归属，避开 session/list 阻塞并保持边界隔离", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "windrose-codex-state-db-")));
  try {
    const projectCwd = join(root, "project");
    const otherCwd = join(root, "other");
    const previousCwd = join(root, "moved");
    const linkedCwd = join(root, "linked");
    const codexHome = join(root, "codex-home");
    mkdirSync(projectCwd);
    mkdirSync(otherCwd);
    mkdirSync(codexHome);
    symlinkSync(otherCwd, linkedCwd);
    const threadsSchema = "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT NOT NULL, " +
      "updated_at INTEGER NOT NULL, archived INTEGER NOT NULL, source TEXT NOT NULL, preview TEXT NOT NULL DEFAULT '', " +
      "attached_thread_parent_id TEXT)";
    const insertThread = "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
    // A newer state DB from another Codex install sharing CODEX_HOME must be ignored; the bundled Codex writes state_5.
    const newerDb = new DatabaseSync(join(codexHome, "state_6.sqlite"));
    try {
      newerDb.exec(threadsSchema);
      newerDb.prepare(insertThread).run("newer-db-only", projectCwd, "其他版本库", 100, 0, "vscode", "预览", null);
    } finally {
      newerDb.close();
    }
    const db = new DatabaseSync(join(codexHome, "state_5.sqlite"));
    try {
      db.exec(threadsSchema);
      const add = db.prepare(insertThread);
      add.run("active-session", projectCwd, "当前项目", 200, 0, "vscode", "预览", null);
      add.run("moved-session", previousCwd, "迁移项目", 190, 0, "cli", "预览", null);
      add.run("archived-session", projectCwd, "已归档", 180, 1, "vscode", "预览", null);
      add.run("subagent-session", projectCwd, "子代理", 170, 0,
        JSON.stringify({ subagent: { thread_spawn: { parent_thread_id: "active-session" } } }), "预览", null);
      add.run("exec-session", projectCwd, "无头执行", 160, 0, "exec", "预览", null);
      add.run("other-project", otherCwd, "其他项目", 150, 0, "vscode", "预览", null);
      add.run("retargeted-link", linkedCwd, "重定向别名", 140, 0, "vscode", "预览", null);
      add.run("empty-session", projectCwd, "空会话", 130, 0, "vscode", "", null);
      add.run("attached-session", projectCwd, "附属线程", 120, 0, "vscode", "预览", "active-session");
    } finally {
      db.close();
    }
    const log = join(root, "requests.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log, agentName, listBehavior] = process.argv;
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, method + "\n");
        const send = packet => console.log(JSON.stringify({ jsonrpc: "2.0", ...packet }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({ protocolVersion: 1,
          agentInfo: { name: agentName, version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
        if (method === "session/list" && listBehavior === "empty") reply({ sessions: [] });
        if (method === "session/resume") reply({ sessionId: params.sessionId });
        if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: params.sessionId, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok:" + params.sessionId },
          } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const stalledListCodex = (extraEnv: Record<string, string> = {}) => ({
      acpVersion: 1 as const,
      command: process.execPath,
      args: ["--input-type=module", "-e", script, log, "@agentclientprotocol/codex-acp", "stall"],
      env: { CODEX_HOME: codexHome, ...extraEnv },
    });
    const emptyListCodex = (agentName = "@agentclientprotocol/codex-acp", extraEnv: Record<string, string> = {}) => ({
      acpVersion: 1 as const,
      command: process.execPath,
      args: ["--input-type=module", "-e", script, log, agentName, "empty"],
      env: { CODEX_HOME: codexHome, ...extraEnv },
    });

    // Even when session/list stalls indefinitely, local state_5.sqlite verifies active and moved sessions without calling session/list.
    assert.deepEqual(await runTool(stalledListCodex(), {
      ...options, cwd: projectCwd, timeoutMs: 2500, resume: { sessionId: "active-session", requireListed: true },
    }), { text: "ok:active-session", sessionId: "active-session" });
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/resume", "session/prompt"]);

    assert.deepEqual(await runTool(stalledListCodex(), {
      ...options, cwd: projectCwd, previousCwd, timeoutMs: 2500, resume: { sessionId: "moved-session", requireListed: true },
    }), { text: "ok:moved-session", sessionId: "moved-session" });

    // Newer-DB-only, archived, subagent, exec, other project, retargeted symlink, empty and attached sessions must not pass local verification.
    for (const sessionId of ["newer-db-only", "archived-session", "subagent-session", "exec-session", "other-project", "retargeted-link", "empty-session", "attached-session"]) {
      await assert.rejects(runTool(emptyListCodex(), {
        ...options, cwd: projectCwd, resume: { sessionId, requireListed: true },
      }), /会话不在当前项目/);
    }

    // Custom MODEL_PROVIDER, CODEX_CONFIG, relocated CODEX_SQLITE_HOME, replaced CODEX_PATH, or non-absolute CODEX_HOME falls back to native session/list.
    for (const extraEnv of [
      { MODEL_PROVIDER: "custom" },
      { CODEX_SQLITE_HOME: codexHome },
      { CODEX_PATH: process.execPath },
      { CODEX_CONFIG: '{"model_provider":"custom"}' },
      { CODEX_HOME: "~/.codex-non-canonical" },
    ]) {
      await assert.rejects(runTool(emptyListCodex("@agentclientprotocol/codex-acp", extraEnv), {
        ...options, cwd: projectCwd, resume: { sessionId: "active-session", requireListed: true },
      }), /会话不在当前项目/);
    }

    // Non-Codex adapters must not use Codex's local state DB.
    await assert.rejects(runTool(emptyListCodex("other-acp"), {
      ...options, cwd: projectCwd, resume: { sessionId: "active-session", requireListed: true },
    }), /会话不在当前项目/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("项目发现对每种原始路径只读取一次，并合并同目录别名", async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "windrose-discovery-paths-")));
  try {
    const cwd = join(root, "project");
    const alias = join(root, "alias");
    const missing = join(root, "missing");
    mkdirSync(cwd);
    symlinkSync(cwd, alias);
    const script = String.raw`
      import { createInterface } from "node:readline";
      const paths = process.argv.slice(1);
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method,params} = JSON.parse(line);
        const reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{}}}});
        if (method === "session/list") reply({
          sessions:Array.from({length:90}, (_,i) => ({sessionId:(params.cursor ?? "first")+i,cwd:paths[i % paths.length]})),
          nextCursor:params.cursor ? undefined : "next",
        });
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, cwd, alias, missing] };
    const native = realpathSync.native;
    const calls = t.mock.method(realpathSync, "native", (...args: Parameters<typeof native>) => native(...args)).mock;
    assert.deepEqual(await discoverToolDirectories(tool, options), {
      supported: true, directories: [{ cwd }], truncated: false,
    });
    assert.deepEqual(calls.calls.map(call => call.arguments[0]).filter(path => [cwd, alias, missing].includes(String(path))),
      [cwd, alias, missing]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("拒绝指向非法规范路径的合法项目别名", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-invalid-canonical-"));
  try {
    const invalid = join(root, "invalid\nproject");
    const alias = join(root, "alias");
    mkdirSync(invalid);
    symlinkSync(invalid, alias);
    assert.equal(identifyProjectDirectory(alias), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hermes 仅对不同的存储路径调用目录匹配器", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-hermes-distinct-"));
  const database = join(root, "state.db");
  try {
    const db = new DatabaseSync(database);
    try {
      db.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY, cwd TEXT, source TEXT, created_source TEXT, title TEXT,
        started_at REAL, last_activity_at REAL, hidden INTEGER, archived INTEGER,
        message_count INTEGER, parent_session_id TEXT
      );
      WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM rows WHERE n < 1000)
      INSERT INTO sessions SELECT n, '/project/' || (n % 10), 'local', 'acp', 'title', n, n, 0, 0, 1, NULL FROM rows;
      INSERT INTO sessions VALUES
        ('hidden', '/project/2', 'local', 'acp', 'hidden', 2000, 2000, 1, 0, 1, NULL),
        ('archived', '/project/2', 'local', 'acp', 'archived', 2000, 2000, 0, 1, 1, NULL),
        ('child', '/project/2', 'local', 'acp', 'child', 2000, 2000, 0, 0, 1, '12'),
        ('outside', '/project/2', 'local', 'cli', 'outside', 2000, 2000, 0, 0, 1, NULL),
        ('case', '/Project/2', 'local', 'acp', 'case', 2000, 2000, 0, 0, 1, NULL),
        ('null-path', NULL, 'local', 'acp', 'null path', 2000, 2000, 0, 0, 1, NULL);`);
    } finally {
      db.close();
    }
    const checked: unknown[] = [];
    const matchesDirectory = (cwd: unknown) => {
      checked.push(cwd);
      return typeof cwd === "string" && cwd.toLowerCase() === "/project/2";
    };
    const rows = readHermesSessions(database, 0, matchesDirectory);
    assert.equal(rows.length, 51);
    assert.deepEqual(rows.slice(0, 2).map(row => row.sessionId), ["case", "992"]);
    assert.equal(checked.length, 11);
    assert.equal(new Set(checked).size, 11);
    const second = readHermesSessions(database, 50, matchesDirectory);
    const indexedDb = new DatabaseSync(database);
    try {
      indexedDb.exec(`CREATE INDEX idx_sessions_source ON sessions (source);
        CREATE INDEX "cwd ""fixture" ON sessions (cwd DESC, started_at);`);
    } finally {
      indexedDb.close();
    }
    checked.length = 0;
    assert.deepEqual(readHermesSessions(database, 0, matchesDirectory), rows);
    assert.equal(checked.length, 11);
    assert.equal(new Set(checked).size, 11);
    assert.deepEqual(readHermesSessions(database, 50, matchesDirectory), second);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("恢复出错或工具返回其他会话时停止，不新开会话", async () => {
  const resume = { sessionId: "prior", requireListed: false };
  const diagnostics: ResumeFailureDiagnostic[] = [];
  const attached = { ...options, resume, onResumeFailure: (diagnostic: ResumeFailureDiagnostic) => diagnostics.push(diagnostic) };
  await assert.rejects(runTool(resumableTool("rejected"), attached), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /恢复会话失败/);
    assert.doesNotMatch(error.message, /provider secret/);
    assert.notEqual((error as { requiresCheck?: boolean }).requiresCheck, true);
    return true;
  });
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].method, "session/resume");
  assert.equal(diagnostics[0].lookupScope, "project");
  assert.equal(diagnostics[0].kind, "request_rejected");
  assert.equal(diagnostics[0].rpcCode, -32603);
  assert.equal(diagnostics[0].exitCode, null);
  assert.equal(diagnostics[0].signal, null);
  assert.ok(diagnostics[0].elapsedMs >= diagnostics[0].methodElapsedMs!);
  assert.doesNotMatch(JSON.stringify(diagnostics[0]), /provider secret|private credential|Say hello|prior/);
  await runTool(resumableTool("load"), attached);
  await assert.rejects(runTool(resumableTool("resume"), {
    ...attached,
    onReady() { throw new Error("恢复成功后终止探测"); },
  }));
  assert.equal(diagnostics.length, 1);
  await assert.rejects(runTool(resumableTool("different"), { ...options, resume }), /工具恢复了不同的会话/);
});

test("恢复时 ACP 退出保留进程状态，诊断记录失败也不影响页面错误", async () => {
  const diagnostics: ResumeFailureDiagnostic[] = [];
  await assert.rejects(runTool(resumableTool("exit"), {
    ...options, resume: { sessionId: "prior", requireListed: true },
    onResumeFailure(diagnostic) {
      diagnostics.push(diagnostic);
      throw new Error("诊断写入失败");
    },
  }), /工具恢复会话失败（退出码 7）/);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].method, "session/resume");
  assert.equal(diagnostics[0].kind, "connection_closed");
  assert.equal(diagnostics[0].exitCode, 7);
  assert.equal(diagnostics[0].rpcCode, null);
});

test("恢复失败时只记录 active writer 的白名单类别，不记录原始详情", async () => {
  const diagnostics: ResumeFailureDiagnostic[] = [];
  await assert.rejects(runTool(resumableTool("active_writer"), {
    ...options, resume: { sessionId: "prior", requireListed: true },
    onResumeFailure: diagnostic => diagnostics.push(diagnostic),
  }), /工具恢复会话失败（ACP 通信失败）/);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].kind, "thread_active_writer");
  assert.equal(diagnostics[0].method, "session/resume");
  assert.equal(diagnostics[0].rpcCode, -32600);
  assert.doesNotMatch(JSON.stringify(diagnostics), /private active owner|private thread|Invalid request/);
});

test("Hermes 补列同档案、同项目的 ACP 会话，过滤归档、隐藏及其他入口", async () => {
  const profile = mkdtempSync(join(tmpdir(), "windrose-hermes-profile-"));
  const database = join(profile, "state.db");
  try {
    const db = new DatabaseSync(database);
    const previousCwd = join(profile, "moved-project");
    const excludedCwd = join(profile, "excluded-project");
    const linkedCwd = join(profile, "alias-project");
    mkdirSync(excludedCwd);
    symlinkSync(excludedCwd, linkedCwd);
    const caseVariant = options.cwd.toUpperCase();
    const stableCwd = existsSync(caseVariant) && realpathSync.native(caseVariant) === realpathSync.native(options.cwd)
      ? caseVariant : options.cwd;
    try {
      db.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY, cwd TEXT, source TEXT, created_source TEXT, title TEXT,
        started_at REAL, last_activity_at REAL, hidden INTEGER, archived INTEGER,
        message_count INTEGER, parent_session_id TEXT
      )`);
      const add = db.prepare("INSERT INTO sessions VALUES (?, ?, 'local', ?, ?, 1, ?, ?, ?, 2, NULL)");
      // Unrelated newer rows must not consume the project's pagination.
      for (let index = 0; index < 51; index++) {
        add.run(`other-${index}`, dirname(options.cwd), "acp", "其他项目", 100 + index, 0, 0);
      }
      for (let index = 0; index < 50; index++) {
        add.run(`local-${index}`, index === 0 ? stableCwd : options.cwd, "acp", "本地会话", 10 + index, 0, 0);
      }
      add.run("retargeted", linkedCwd, "acp", "曾属于另一个项目的别名", 201, 0, 0);
      add.run("moved-session", previousCwd, "acp", "旧路径会话", 99, 0, 0);
      add.run("prior", options.cwd, "acp", "原生列表已返回", 99, 0, 0);
      add.run("archived", options.cwd, "acp", "归档", 99, 0, 1);
      add.run("hidden", options.cwd, "acp", "隐藏", 99, 1, 0);
      add.run("unrelated", options.cwd, "cli", "其他入口", 99, 0, 0);
      add.run("archived-project", excludedCwd, "acp", "归档项目", 200, 0, 1);
      add.run("hidden-project", excludedCwd, "acp", "隐藏项目", 200, 1, 0);
      add.run("other-entry", excludedCwd, "cli", "其他入口项目", 200, 0, 0);
    } finally {
      db.close();
    }
    const env = { HERMES_HOME: profile };
    const tool = { ...resumableTool("hermes"), env };
    const discovery = await discoverToolDirectories(tool, options);
    assert.deepEqual(discovery, { supported: true,
      directories: [{ cwd: realpathSync.native(options.cwd) }, { cwd: realpathSync.native(excludedCwd) },
        { cwd: realpathSync.native(dirname(options.cwd)) }],
      truncated: false });
    const pointedAt = { ...options, cwd: realpathSync.native(excludedCwd) };
    assert.ok(!(await listToolSessions(tool, pointedAt)).sessions.some(session => session.sessionId === "retargeted"));
    await assert.rejects(runTool(tool, { ...pointedAt, resume: { sessionId: "retargeted", requireListed: true } }),
      /会话不在当前项目/);
    const first = await listToolSessions(tool, options);
    assert.equal(first.sessions.length, 50);
    assert.equal(first.sessions[0].title, "已有会话");
    assert.ok(first.nextCursor);
    const next = await listToolSessions(tool, { ...options, cursor: first.nextCursor });
    assert.deepEqual(next.sessions.map(item => item.sessionId), ["local-0"]);
    assert.ok(next.nextCursor);
    assert.deepEqual(await listToolSessions(tool, { ...options, cursor: next.nextCursor }), {
      sessions: [], nextCursor: undefined,
    });
    assert.deepEqual(await runTool(tool, {
      ...options, resume: { sessionId: "local-0", requireListed: true },
    }), { text: "续聊结果", sessionId: "local-0" });
    for (const sessionId of ["other-0", "archived", "hidden", "unrelated"]) {
      await assert.rejects(runTool(tool, { ...options, resume: { sessionId, requireListed: true } }),
        /会话不在当前项目/);
    }
    const movedOptions = { ...options, previousCwd };
    assert.ok((await listToolSessions(tool, movedOptions)).sessions.some(session => session.sessionId === "moved-session"));
    assert.equal((await runTool(tool, {
      ...movedOptions, resume: { sessionId: "moved-session", requireListed: true },
    })).sessionId, "moved-session");
    const foreignAgent = { ...resumableTool("resume"), env };
    await assert.rejects(runTool(foreignAgent, {
      ...options, resume: { sessionId: "local-0", requireListed: true },
    }), /会话不在当前项目/);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

function settingsTool(mode: "native" | "refused" | "hermes" | "hermes-deferred" | "telemetry" | "legacy" | "private-settings", log?: string) {
  const script = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [, mode, log] = process.argv;
    const isHermes = mode.startsWith("hermes");
    let model = mode === "private-settings" ? "sk-secret-fixture" : "quick";
    let reasoning = "low";
    let fast = "off";
    const choices = values => values.map(value => ({ value, name: value }));
    const config = () => [
      { id: "provider_model", name:"Model", category: "model", type: "select", currentValue: model,
        options: [{ group: "provider", name: "Provider", options: choices(["quick", "think"]) }] },
      { id: "thinking", name:"Thinking", category: "thought_level", type: "select", currentValue: reasoning,
        options: choices(model === "quick" ? ["low"] : ["high", "max"]) },
      ...(mode === "telemetry" || mode === "speed-resets-effort" ? [
        { id:"fast-mode", name:"Speed", type:"select", currentValue:fast, options:choices(["off","fast","ultrafast"]) },
        { id:"mode", name:"权限", type:"select", currentValue:"normal", options:choices(["normal","full"]) },
      ] : []),
    ];
    const setup = () => isHermes || mode === "legacy" ? { models: { currentModelId:"demo:" + model,
      availableModels:[
        { modelId:"demo:quick", name:isHermes ? "Demo Provider · quick" : "quick" },
        { modelId:"demo:think", name:isHermes ? "Demo Provider · think" : "think" },
        ...(isHermes ? [{ modelId:"custom:local:qwen3:32b", name:"qwen3:32b" }] : []),
      ],
    } } : {configOptions:config()};
    let sessionId = "fresh";
    const send = message => console.log(JSON.stringify({jsonrpc:"2.0",...message}));
    const message = text => send({method:"session/update",params:{
      sessionId, update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}},
    }});
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line);
      const reply = result => send({id,result});
      if (log) appendFileSync(log, method + " " + (params?.value ?? params?.prompt?.[0]?.text ?? "") + "\n");
      if (method === "initialize") reply({
        protocolVersion:1, agentInfo:isHermes ? {name:"hermes-agent",version:"0.22.3"}
          : mode === "telemetry" ? {name:"@agentclientprotocol/codex-acp",version:"2.16.1"} : undefined,
        agentCapabilities:{sessionCapabilities:{list:{},resume:{},close:{}}},
      });
      if (method === "session/new") reply({sessionId,...setup()});
      if (method === "session/close") reply({});
      if (method === "session/list") reply({sessions:[{sessionId:"selected",cwd:process.cwd()}]});
      if (method === "session/resume") {
        sessionId = params.sessionId;
        model = "think";
        reasoning = isHermes ? "none" : "high";
        reply(setup());
      }
      if (method === "session/set_config_option") {
        if (mode !== "refused") {
          if (params.configId === "provider_model") {
            model = params.value;
            reasoning = model === "quick" ? "low" : "high";
          } else if (params.configId === "fast-mode") {
            fast = params.value;
            if (mode === "speed-resets-effort") reasoning = "high";
          }
          else reasoning = params.value;
        }
        message("配置确认，不属于正文");
        reply({configOptions:config()});
      }
      if (method === "session/set_model") {
        if (mode !== "hermes-deferred") model = params.modelId.split(":")[1];
        message("模型确认，不属于正文");
        reply({});
      }
      if (method === "session/prompt") {
        const input = params.prompt[0].text;
        if (mode === "telemetry") {
          const update = value => send({method:"session/update",params:{sessionId,update:value}});
          update({sessionUpdate:"usage_update",used:800,size:4000});
          update({sessionUpdate:"usage_update",used:125,size:4000,cost:{amount:0.02,currency:"USD"}});
          update({sessionUpdate:"tool_call",toolCallId:"id1",title:"状态测试",status:"completed"});
          message(fast);
          reply({stopReason:"end_turn",usage:{inputTokens:100,outputTokens:25,totalTokens:125,
            cachedReadTokens:80,thoughtTokens:3,private:"SECRET"}});
          continue;
        }
        switch (input) {
          case "/model":
            message("Current model: " + model + "\nProvider: demo\n");
            break;
          case "/reasoning":
            message("**Effort:** " + String.fromCharCode(96) + (reasoning === "none" ? "none (disabled)" : reasoning) + String.fromCharCode(96) +
              " /reasoning <none|minimal|low|medium|high|xhigh|max|ultra|reset|show|hide>");
            break;
          case "/reasoning high":
            reasoning = "high";
            message("Reasoning effort set to " + String.fromCharCode(96) + reasoning + String.fromCharCode(96) + " (session only)");
            break;
          default: message(model + "/" + reasoning + " " + sessionId);
        }
        reply({stopReason:"end_turn"});
      }
    }
  `;
  return { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, mode, log ?? ""] };
}

test("读取分组模型和模型对应的推理强度，关闭空会话且不发送任务", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-settings-check-"));
  try {
    const log = join(directory, "calls");
    const tool = settingsTool("native", log);
    const catalog = await readToolSettings(tool, { ...options, modelId: "think" });
    assert.deepEqual(catalog, {
      model: { currentValue: "think", choices: [
        { value: "quick", label: "quick · Provider" }, { value: "think", label: "think · Provider" },
      ] },
      reasoning: { currentValue: "high", choices: [{ value: "high", label: "high" }, { value: "max", label: "max" }] },
      extras: [],
    });
    assert.deepEqual(readFileSync(log, "utf8").trimEnd().split("\n"), [
      "initialize ", "session/new ", "session/set_config_option think", "session/close",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("DeepSeek 模型探测隔离会话存储并保留原有启动参数", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-dsh-settings-"));
  try {
    const bin = join(directory, "lib", "bin.js");
    const storage = join(directory, "sessions");
    const log = join(directory, "launch");
    mkdirSync(dirname(bin));
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name: "@deepseek-ai/dsh", type: "module", bin: { dsh: "lib/bin.js" },
    }));
    const script = String.raw`#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
const legacy = process.env.DSH_FIXTURE_STORAGE;
const patchIndex = args.lastIndexOf("--patch");
const patch = patchIndex > 1 ? args[patchIndex + 1] : undefined;
const store = patch ? JSON.parse(readFileSync(patch, "utf8").match(/^    root: (.*)$/m)[1]) : legacy;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  const reply = result => console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
  const session = join(store, "probe");
  if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{sessionCapabilities:{list:{},resume:{},close:{}}}});
  if (method === "session/new") {
    writeFileSync(process.env.DSH_FIXTURE_LOG, JSON.stringify({args,store,patch,cwd:params.cwd}));
    mkdirSync(store, {recursive:true});
    writeFileSync(session, params.cwd);
    reply({sessionId:"probe",configOptions:[{id:"model",category:"model",name:"Model",type:"select",
      currentValue:"demo",options:[{value:"demo",name:"Demo"}]}]});
  }
  if (method === "session/list") reply({sessions:existsSync(session) ? [{sessionId:"probe",cwd:readFileSync(session,"utf8")}] : []});
  if (method === "session/close") reply({});
}
`;
    writeFileSync(bin, script, { mode: 0o755 });
    const tool = {
      acpVersion: 1 as const, command: bin,
      args: ["acp", "--patch", "existing.yml", "--", "inner-option"],
      env: { DSH_FIXTURE_STORAGE: storage, DSH_FIXTURE_LOG: log },
    };
    // macOS may spend several seconds checking the freshly created executable.
    const probeOptions = { ...options, cwd: directory, timeoutMs: 5000 };
    const settings = await readToolSettings(tool, probeOptions);
    assert.equal(settings.model?.currentValue, "demo");
    assert.deepEqual((await listToolSessions(tool, probeOptions)).sessions, []);
    const call = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(call.cwd, realpathSync(directory));
    assert.deepEqual(call.args, ["acp", "--patch", "existing.yml", "--patch", call.patch, "--", "inner-option"]);
    assert.equal(existsSync(dirname(call.store)), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("额外会话选择只暴露允许项，实际应用后采集轮次用量和上下文", async () => {
  const tool = settingsTool("telemetry");
  const { extras } = await readToolSettings(tool, options);
  assert.deepEqual(extras, [{
    id: "fast-mode", label: "速度档", currentValue: "off",
    choices: [{ value: "off", label: "off" }, { value: "fast", label: "fast" }, { value: "ultrafast", label: "ultrafast" }],
  }]);
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { sessionOptions: { "fast-mode": "fast" } },
    onTelemetry: sample => { telemetry = sample; },
  }), { text: "fast", sessionId: "fresh" });
  assert.ok(telemetry);
  const { firstOutputMs, ...usage } = telemetry;
  assert.ok(firstOutputMs !== undefined && firstOutputMs >= 0);
  assert.deepEqual(usage, {
    context: { used: 125, size: 4000 },
    cost: { amount: 0.02, currency: "USD", scope: "session" },
    toolCalls: 1, tokenScope: "turn",
    tokens: { inputTokens: 100, outputTokens: 25, totalTokens: 125, cachedReadTokens: 80, thoughtTokens: 3 },
    sessionSettings: { modelId: "quick", reasoningEffort: "low", fastMode: "fast", source: "ACP" },
  });
  // Legacy "on" value smoothly normalizes to "fast" when the catalog exposes off/fast/ultrafast.
  let legacyTelemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { composerSettings: true, modelId: "quick", reasoningEffort: "low", sessionOptions: { "fast-mode": "on" } },
    onTelemetry: sample => { legacyTelemetry = sample; },
  }), { text: "fast", sessionId: "fresh" });
  assert.equal(legacyTelemetry?.sessionSettings?.fastMode, "fast");
  assert.deepEqual(await runTool(tool, {
    ...options,
    settings: { sessionOptions: { "fast-mode": "ultrafast" } },
  }), { text: "ultrafast", sessionId: "fresh" });
  await assert.rejects(runTool(tool, {
    ...options, settings: { sessionOptions: { mode: "full" } },
  }), /所选会话选项在当前工具中不可用/);
});

test("按模型后强度的顺序配置新会话，省略选项时沿用恢复的设置", async () => {
  const tool = settingsTool("native");
  const settings = { modelId: "think", reasoningEffort: "max" };
  assert.deepEqual(await runTool(tool, { ...options, settings }), { text: "think/max fresh", sessionId: "fresh" });
  const resume = { sessionId: "selected", requireListed: true };
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, { ...options, resume, onTelemetry: sample => { telemetry = sample; } }),
    { text: "think/high selected", sessionId: "selected" });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "think", reasoningEffort: "high", source: "ACP" });
  assert.deepEqual(await runTool(tool, { ...options, resume, settings: { reasoningEffort: "max" } }),
    { text: "think/max selected", sessionId: "selected" });
});

test("未知模型、不适用的强度或未确认的写入都不会投递任务正文", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-settings-rejected-"));
  try {
    const log = join(directory, "calls");
    await assert.rejects(runTool(settingsTool("native", log), {
      ...options, settings: { modelId: "unlisted" },
    }), /所选模型在当前工具会话中不可用/);
    await assert.rejects(runTool(settingsTool("native", log), {
      ...options, settings: { modelId: "think", reasoningEffort: "low" },
    }), /所选推理强度在当前会话模型中不可用/);
    await assert.rejects(runTool(settingsTool("refused", log), {
      ...options, settings: { modelId: "think" },
    }), /工具未确认已应用选项/);
    assert.doesNotMatch(readFileSync(log, "utf8"), /session\/prompt/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Hermes 同会话模型与推理控制不进入任务结果", async () => {
  const tool = settingsTool("hermes");
  const catalog = await readToolSettings(tool, options);
  assert.deepEqual(catalog.model, { currentValue: "demo:quick", choices: [
    { value: "demo:quick", label: "quick · Demo Provider" },
    { value: "demo:think", label: "think · Demo Provider" },
    { value: "custom:local:qwen3:32b", label: "qwen3:32b" },
  ] });
  assert.equal(catalog.reasoning?.currentValue, "low");
  assert.ok(catalog.reasoning?.choices.some(choice => choice.value === "high"));
  let telemetry: ToolTelemetry | undefined;
  assert.deepEqual(await runTool(tool, {
    ...options, settings: { modelId: "demo:think", reasoningEffort: "high" },
    onTelemetry: sample => { telemetry = sample; },
  }), { text: "think/high fresh", sessionId: "fresh" });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "demo:think", reasoningEffort: "high", source: "ACP" });
  assert.deepEqual(await runTool(tool, {
    ...options, resume: { sessionId: "selected", requireListed: true }, settings: { reasoningEffort: "high" },
  }), { text: "think/high selected", sessionId: "selected" });
  await assert.rejects(runTool(tool, {
    ...options, settings: { reasoningEffort: "high --global" },
  }), /所选推理强度在当前会话模型中不可用/);
  await assert.rejects(runTool(settingsTool("hermes-deferred"), {
    ...options, settings: { modelId: "demo:think" },
  }), /Hermes 未确认已应用所选模型/);
});

test("输入框派发在最后一次写入后核对具体选项，并在真正发送时报告快照", async t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-composer-settings-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = join(directory, "calls");
  const settings = { composerSettings: true as const, modelId: "think", reasoningEffort: "max",
    sessionOptions: { "fast-mode": "fast" } };
  const sent: (ToolTelemetry["sessionSettings"] | undefined)[] = [];
  await assert.rejects(runTool(settingsTool("speed-resets-effort", log), {
    ...options, settings, onPromptSent: applied => sent.push(applied),
  }), /推理强度/);
  await assert.rejects(runTool(settingsTool("legacy", log), {
    ...options, settings: { composerSettings: true, modelId: "demo:think" },
  }), /模型/);
  assert.doesNotMatch(readFileSync(log, "utf8"), /session\/prompt/);
  assert.deepEqual(sent, []);
  await runTool(settingsTool("speed-resets-effort"), {
    ...options, settings: { ...settings, reasoningEffort: "high" }, onPromptSent: applied => sent.push(applied),
  });
  await runTool(settingsTool("native"), {
    ...options, settings: { composerSettings: true }, onPromptSent: applied => sent.push(applied),
  });
  assert.deepEqual(sent, [
    { source: "ACP", modelId: "think", reasoningEffort: "high", fastMode: "fast" },
    { source: "ACP", modelId: "quick", reasoningEffort: "low" },
  ]);
});

test("旧版接口未确认的模型切换和疑似凭据的设置不会被记录", async () => {
  let telemetry: ToolTelemetry | undefined;
  const onTelemetry = (sample: ToolTelemetry) => { telemetry = sample; };
  await runTool(settingsTool("legacy"), { ...options, onTelemetry });
  assert.deepEqual(telemetry?.sessionSettings, { modelId: "demo:quick", source: "ACP" });
  await runTool(settingsTool("legacy"), { ...options, onTelemetry, settings: { modelId: "demo:think" } });
  assert.equal(telemetry?.sessionSettings, undefined);
  await runTool(settingsTool("private-settings"), { ...options, onTelemetry });
  assert.deepEqual(telemetry?.sessionSettings, { reasoningEffort: "low", source: "ACP" });
});

test("collects visible answer chunks and reports startup", async () => {
  const lifecycle: (string | number)[] = [];
  const result = await runTool(fakeTool("normal"), {
    ...options,
    onSpawn: pid => lifecycle.push(pid),
    onReady: () => lifecycle.push("ready"),
    onStage: stage => lifecycle.push(stage),
    onPromptAttempt: () => lifecycle.push("attempt"),
    onPromptSent: () => lifecycle.push("sent"),
    onVisibleText: text => lifecycle.push(text),
  });
  assert.equal(result.text, "Hello world");
  assert.equal(typeof lifecycle[0], "number");
  assert.deepEqual(lifecycle.slice(1), ["creating_session", "ready", "running", "attempt", "sent", "Hello", " world", "finishing"]);
});

test("does not publish a truncated answer", async () => {
  await assert.rejects(runTool(fakeTool("truncated"), options), /max_tokens/);
});

test("发送前检查拒绝指令时不记录实际发送", async () => {
  const events: string[] = [];
  await assert.rejects(runTool(fakeTool("normal"), {
    ...options,
    onPromptAttempt: () => {
      events.push("attempt");
      throw new Error("指令未通过发送前检查");
    },
    onPromptSent: () => events.push("sent"),
  }));
  assert.deepEqual(events, ["attempt"]);
});

test("结束轮次后空正文记作收尾失败，不要求核对执行终态", async () => {
  const stages: string[] = [];
  await assert.rejects(runTool(fakeTool("empty"), { ...options, onStage: value => stages.push(value) }), {
    message: "工具未返回可交付文字", stage: "finishing", requiresCheck: false,
  });
  assert.equal(stages.at(-1), "finishing");
});

test("denies native permission requests requiring a person", async () => {
  await assert.rejects(runTool(fakeTool("permission"), options), /需要人工处理/);
});

test("不限时执行仍在请求人工处理时有界停止", { timeout: 5_000 }, async () => {
  await assert.rejects(runTool(fakeTool("permission_stall"), {
    ...options, unlimitedExecution: true, timeoutMs: 700,
  }), { message: "工具需要人工处理", stage: "running", requiresCheck: true });
});

test("不限时执行在适配器退出且子进程仍持有输出管道时仍可结束", { timeout: 5_000 }, async () => {
  let pid = 0;
  await assert.rejects(runTool(fakeTool("inherited_exit"), {
    ...options, unlimitedExecution: true, onSpawn: value => { pid = value; },
  }), { message: "工具执行失败（退出码 8）", stage: "running", requiresCheck: true });
  assert.ok(pid > 0);
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
});

test("times out and cleans up a stalled ACP process", async () => {
  let pid = 0;
  await assert.rejects(runTool(fakeTool("timeout"), {
    ...options, timeoutMs: 300, onSpawn: value => { pid = value; },
  }), /执行超时/);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
});

test("reports startup exit code without forwarding stderr", async () => {
  await assert.rejects(runTool(fakeTool("startup_exit"), options), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /初始化.*退出码 7/);
    assert.equal((error as { stage?: string }).stage, "starting");
    assert.doesNotMatch(error.message, /sensitive_fixture/);
    assert.notEqual((error as { requiresCheck?: boolean }).requiresCheck, true);
    return true;
  });
});

test("requires review after a prompt was sent and the tool exited before its protocol result", async () => {
  await assert.rejects(runTool(fakeTool("turn_exit"), options), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /执行.*退出码 8/);
    assert.equal((error as { requiresCheck?: boolean }).requiresCheck, true);
    assert.equal((error as { stage?: string }).stage, "running");
    return true;
  });
});

test("reports a missing provider key without returning provider error details", async () => {
  await assert.rejects(runTool(fakeTool("missing_key"), options), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /需要身份认证/);
    assert.doesNotMatch(error.message, /sensitive_fixture/);
    assert.equal((error as { requiresCheck?: boolean }).requiresCheck, true);
    return true;
  });
});

test("requires review when a still-attributable descendant detached from the tool group", async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-adapter-check-"));
  const pidFile = join(directory, "pid");
  try {
    await assert.rejects(runTool(fakeTool("detached", pidFile), options), error => {
      assert.ok(error instanceof Error);
      assert.equal((error as { requiresCheck?: boolean }).requiresCheck, true);
      assert.equal((error as { stage?: string }).stage, "finishing");
      assert.ok(error.message.includes(readFileSync(pidFile, "utf8")));
      // The turn was delivered before cleanup: the answer travels with the error.
      assert.deepEqual((error as UnconfirmedExitError).delivered, { text: "Hello world" });
      return true;
    });
  } finally {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("明确停止时已确认的脱组无标记子进程也被终止", {
  skip: !supportsManagedProcessIdentity(),
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-adapter-stop-"));
  const pidFile = join(directory, "pid");
  const abort = new AbortController();
  try {
    await assert.rejects(runTool(fakeTool("detached_stop", pidFile), { ...options, signal: abort.signal,
      onVisibleText: () => abort.abort() }), error => {
      assert.equal((error as Error).constructor.name, "ToolAbortError");
      return true;
    });
    const pid = Number(readFileSync(pidFile, "utf8"));
    // A zombie has already exited and can no longer execute writes.
    const { readManagedProcess } = await import("./managed-execution.ts");
    assert.equal(await readManagedProcess(pid), undefined);
  } finally {
    // The fixture child exits on its own even if cleanup fails.
    rmSync(directory, { recursive: true, force: true });
  }
});

test("超时先保存停止意图，再按停止处理已确认的脱组子进程", {
  skip: !supportsManagedProcessIdentity(),
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-adapter-timeout-"));
  const pidFile = join(directory, "pid");
  let aliveAtTimeout = false;
  try {
    await assert.rejects(runTool(fakeTool("detached_stop", pidFile), { ...options, timeoutMs: 800,
      onTimeout: async () => {
        await delay(20);
        try { process.kill(Number(readFileSync(pidFile, "utf8")), 0); aliveAtTimeout = true; } catch { /* checked below */ }
      } }), error => {
      assert.match((error as Error).message, /执行超时/);
      assert.equal((error as Error).constructor.name, "ToolFailure");
      return true;
    });
    assert.equal(aliveAtTimeout, true);
    const { readManagedProcess } = await import("./managed-execution.ts");
    assert.equal(await readManagedProcess(Number(readFileSync(pidFile, "utf8"))), undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("等待保存超时停止意图期间不再发送正文，也不会成功结算", async () => {
  let promptAttempted = false;
  let promptSent = false;
  await assert.rejects(runTool(fakeTool("slow_init"), { ...options, timeoutMs: 100,
    // A busy database delays the stop intent while the tool answers initialize.
    onTimeout: () => delay(600),
    onPromptAttempt: () => { promptAttempted = true; },
    onPromptSent: () => { promptSent = true; },
  }), error => {
    assert.equal((error as Error).constructor.name, "ToolFailure");
    assert.match((error as Error).message, /超时/);
    return true;
  });
  assert.equal(promptAttempted, false);
  assert.equal(promptSent, false);
});

test("停止证据写入失败时保留完整证据并移交待核对", {
  skip: !supportsManagedProcessIdentity(),
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-adapter-observation-"));
  const pidFile = join(directory, "pid");
  const abort = new AbortController();
  const { readManagedProcess, stopAttributedProcess, sameManagedProcess } = await import("./managed-execution.ts");
  let child: Awaited<ReturnType<typeof readManagedProcess>>;
  try {
    await assert.rejects(runTool(fakeTool("detached_stop", pidFile), {
      ...options, signal: abort.signal,
      onVisibleText: () => abort.abort(),
      onObservedProcesses() { throw new Error("test store failure"); },
    }), error => {
      const pid = Number(readFileSync(pidFile, "utf8"));
      assert.ok(error instanceof UnconfirmedExitError);
      assert.equal(error.requiresCheck, true);
      child = error.descendantIdentities.find(identity => identity.pid === pid);
      assert.ok(child);
      return true;
    });
    const current = await readManagedProcess(child!.pid);
    assert.ok(current && sameManagedProcess(current, child!), "证据尚未持久化时不应停止已观察子进程");
  } finally {
    if (child) await stopAttributedProcess(child, "SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
});

test("同组已确认子进程不再保留执行标记时仍可正常清理", async () => {
  assert.deepEqual(await runTool(fakeTool("unmarked"), options), { text: "Hello world" });
});

test("停止期间新发现的真实子进程仍先获得 TERM 退出机会", {
  skip: !supportsManagedProcessIdentity(),
  timeout: 6_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-adapter-late-stop-"));
  const doneFile = join(directory, "done");
  const late = `
    const { writeFileSync } = require("node:fs");
    process.on("SIGTERM", () => setTimeout(() => { writeFileSync(process.argv[1], "graceful"); process.exit(0); }, 200));
    setTimeout(() => process.exit(0), 4000);
  `;
  const fixture = `
    const { spawn } = require("node:child_process");
    const { createInterface } = require("node:readline");
    process.once("SIGTERM", () => setTimeout(() => {
      spawn(process.execPath, ["-e", ${JSON.stringify(late)}, process.argv[1]], { stdio: "ignore" }).unref();
    }, 300));
    const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    createInterface({ input: process.stdin }).on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
      if (msg.method === "session/new") reply(msg.id, { sessionId: "s" });
      if (msg.method === "session/prompt") {
        setTimeout(() => process.exit(), 4000);
        console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready" } }
        }}));
      }
    });
  `;
  const abort = new AbortController();
  try {
    await assert.rejects(runTool({ acpVersion: 1 as const, command: process.execPath, args: ["-e", fixture, doneFile] }, {
      ...options, signal: abort.signal, onVisibleText: () => abort.abort(),
    }), { name: "Error", message: "工具执行已中止" });
    assert.equal(readFileSync(doneFile, "utf8"), "graceful");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const scanDelay of [100, 5000]) test(`进程扫描失败或超时(${scanDelay}ms)也按时间预算升级停止信号并进入待核对`, {
  skip: !supportsManagedProcessIdentity(),
  timeout: 9_000,
}, async () => {
  const script = `
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    import { readFileSync, mkdtempSync, rmSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    const exec = childProcess.execFile;
    let scans = 0;
    childProcess.execFile = (file, args, options, cb) => {
      if (file !== "/bin/ps") return exec(file, args, options, cb);
      scans++;
      return exec(process.execPath, ["-e", "setTimeout(() => process.exit(1), ${scanDelay})"], options, cb);
    };
    syncBuiltinESMExports();
    const { standaloneWorkspace } = await import(${JSON.stringify(new URL("./tool-workspace.ts", import.meta.url).href)});
    const { runTool } = await import(${JSON.stringify(new URL("./adapter.ts", import.meta.url).href)});
    const rootDir = mkdtempSync(join(tmpdir(), "windrose-adapter-budget-"));
    const termFile = join(rootDir, "term");
    const fixture = \`
      const { writeFileSync } = require("node:fs");
      const { createInterface } = require("node:readline");
      process.on("SIGTERM", () => writeFileSync(process.argv[1], String(Date.now())));
      const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      const lines = createInterface({ input: process.stdin });
      lines.on("line", line => {
        const msg = JSON.parse(line);
        if (msg.method === "initialize") reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });
        if (msg.method === "session/new") reply(msg.id, { sessionId: "s" });
        if (msg.method === "session/prompt") {
          setTimeout(() => process.exit(), 6000);
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ready" } }
          }}));
        }
      });
    \`;
    let pid = 0, aborted = 0, gone = 0, outcome = "";
    const abort = new AbortController();
    const poll = setInterval(() => {
      if (!pid || gone) return;
      try { process.kill(pid, 0); }
      catch (error) { if (error.code === "ESRCH") gone = Date.now(); }
    }, 10);
    try {
      await runTool({ acpVersion: 1, command: process.execPath, args: ["-e", fixture, termFile] }, {
        cwd: process.cwd(), workspace: standaloneWorkspace(process.cwd()), prompt: "stop", timeoutMs: 2000,
        signal: abort.signal, onSpawn(value) { pid = value; },
        onVisibleText() { aborted = Date.now(); abort.abort(); },
      });
    } catch (error) { outcome = error.requiresCheck ? "needs_check" : error.message; }
    finally { clearInterval(poll); }
    const term = Number(readFileSync(termFile, "utf8"));
    console.log(JSON.stringify({ outcome, elapsed: Date.now() - aborted, killDelay: gone - term, scans }));
    rmSync(rootDir, { recursive: true, force: true });
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 8_000 });
  const result = JSON.parse(stdout) as { outcome: string; elapsed: number; killDelay: number; scans: number };
  assert.equal(result.outcome, "needs_check");
  assert.ok(result.killDelay >= 0 && result.killDelay < 1_100, JSON.stringify(result));
  assert.ok(result.elapsed < 3_400, JSON.stringify(result));
  assert.ok(result.scans <= 4, JSON.stringify(result));
});

test("原组长身份仍存活时可清理已重挂且无标记的同组进程", async () => {
  assert.deepEqual(await runTool(fakeTool("orphaned"), options), { text: "Hello world" });
});

test("publishes the answer after a detached helper closes with the tool", async () => {
  assert.deepEqual(await runTool(fakeTool("helper"), options), { text: "Hello world" });
});

test("session/options 预检默认模型与已有会话时不建空会话，指定非默认模型保留切模型路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-session-options-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "m-default";
      let reasoning = "medium";
      const optionsFor = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "m-default", name: "Default" }, { value: "m-deep", name: "Deep" }] },
        { id: "reasoning_effort", name: "Reasoning", category: "thought_level", type: "select", currentValue: reasoning,
          options: (model === "m-deep" ? ["high", "xhigh"] : ["low", "medium"]).map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {}, close: {} } },
        });
        else if (method === "session/options") {
          if (params.sessionId === "existing-s") model = "m-deep";
          reply({ configOptions: optionsFor() });
        } else if (method === "session/new") {
          reply({ sessionId: "probe-s", configOptions: optionsFor() });
        } else if (method === "session/set_config_option") {
          if (params.configId === "model") {
            model = params.value;
            reasoning = model === "m-deep" ? "high" : "medium";
          }
          reply({ configOptions: optionsFor() });
        } else if (method === "session/close") {
          reply({});
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };

    // 1. Default model preflight uses session/options without session/new or session/close.
    const defaultCatalog = await readToolSettings(tool, options);
    assert.equal(defaultCatalog.model?.currentValue, "m-default");
    assert.deepEqual(defaultCatalog.reasoning?.choices.map(c => c.value), ["low", "medium"]);
    const firstCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(firstCalls.map(c => c.method), ["initialize", "session/options"]);
    assert.equal(firstCalls[1].params.sessionId, undefined);

    // 2. Existing sessionId preflight passes sessionId to session/options.
    writeFileSync(log, "");
    const sessionCatalog = await readToolSettings(tool, { ...options, sessionId: "existing-s" });
    assert.equal(sessionCatalog.model?.currentValue, "m-deep");
    assert.deepEqual(sessionCatalog.reasoning?.choices.map(c => c.value), ["high", "xhigh"]);
    const secondCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(secondCalls.map(c => c.method), ["initialize", "session/options"]);
    assert.equal(secondCalls[1].params.sessionId, "existing-s");

    // 3. Explicit non-default modelId keeps session/new + set_config_option + session/close.
    writeFileSync(log, "");
    const deepCatalog = await readToolSettings(tool, { ...options, modelId: "m-deep" });
    assert.equal(deepCatalog.model?.currentValue, "m-deep");
    assert.deepEqual(deepCatalog.reasoning?.choices.map(c => c.value), ["high", "xhigh"]);
    const thirdCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(thirdCalls.map(c => c.method), ["initialize", "session/new", "session/set_config_option", "session/close"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("初始 configOptions 按依赖顺序提交并跳过冗余写入，静默忽略时阻止发送 prompt", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-initial-config-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log, behavior] = process.argv;
      let model = "m1", reasoning = "low", fast = "off", mode = "agent";
      const config = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
        { id: "reasoning_effort", name: "Reasoning", category: "thought_level", type: "select", currentValue: reasoning,
          options: (model === "m2" ? ["high", "xhigh"] : ["low"]).map(v => ({ value: v, name: v })) },
        { id: "fast-mode", name: "Speed", type: "select", currentValue: fast,
          options: ["off", "fast", "ultrafast"].map(v => ({ value: v, name: v })) },
        { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: mode,
          options: ["read-only", "workspace-write", "agent", "agent-full-access"].map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {} } },
        });
        else if (method === "session/new") {
          if (behavior === "apply" && Array.isArray(params.configOptions)) {
            for (const item of params.configOptions) {
              if (item.configId === "model") { model = item.value; reasoning = model === "m2" ? "high" : "low"; }
              if (item.configId === "reasoning_effort") reasoning = item.value;
              if (item.configId === "fast-mode") fast = item.value;
              if (item.configId === "mode") mode = item.value;
            }
          }
          reply({ sessionId: "s-init", configOptions: config() });
        } else if (method === "session/set_config_option") {
          // In "silent-ignore" mode, reject/ignore changes without raising RPC error.
          reply({ configOptions: config() });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "s-init",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: [model, reasoning, fast, mode].join("/") } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;

    // 1. Accepted initial configOptions: zero set_config_option calls needed, exact dependency order verified.
    let telemetry: ToolTelemetry | undefined;
    const applyTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "apply"] };
    const result = await runTool(applyTool, {
      ...options,
      settings: {
        modelId: "m2", reasoningEffort: "xhigh",
        sessionOptions: { "fast-mode": "fast", mode: "workspace-write" },
      },
      onTelemetry: sample => { telemetry = sample; },
    });
    assert.deepEqual(result, { text: "m2/xhigh/fast/workspace-write", sessionId: "s-init" });
    assert.equal(telemetry?.sessionSettings?.mode, "workspace-write");
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.method), ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(calls[1].params.configOptions, [
      { configId: "model", value: "m2" },
      { configId: "reasoning_effort", value: "xhigh" },
      { configId: "fast-mode", value: "fast" },
      { configId: "mode", value: "workspace-write" },
    ]);

    // 2. Silently ignored initial configOptions: blocks immediately WITHOUT serial set_config_option fallback or session/prompt.
    writeFileSync(log, "");
    const ignoreTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "silent-ignore"] };
    await assert.rejects(runTool(ignoreTool, {
      ...options,
      settings: { modelId: "m2", reasoningEffort: "xhigh" },
    }), /工具未确认初始模型配置，已阻止发送任务/);
    const ignoredCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(ignoredCalls.map(c => c.method), ["initialize", "session/new"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readToolHandshake 读取 ACP auth/status 与 quota/status（含标准 auth/status_update 推送）并区分部分池耗尽与整户耗尽", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") {
        reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: {
            auth: { status: {} },
            quota: {},
            sessionCapabilities: { options: {}, list: {}, resume: {}, fork: {} },
          },
        });
      } else if (method === "quota/status") {
        reply({
          pools: [
            {
              poolId: "codex", label: "订阅额度", state: "exhausted",
              meters: [
                { meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-01-01T05:00:00.000Z" },
                { meterId: "primary", label: "周窗口", usedPercent: 100, status: "exceeded", window: "P7D", resetsAt: "2099-01-02T03:04:05.000Z" },
              ],
            },
            {
              poolId: "credits", label: "Credits", state: "available",
              meters: [{ meterId: "balance", remaining: 12.5, unit: "USD" }],
            },
          ],
        });
      } else if (method === "auth/status") {
        reply({ state: "unknown" });
        setTimeout(() => {
          send({
            method: "auth/status_update",
            params: {
              state: "authenticated",
              accounts: [
                { label: "ChatGPT Pro", description: "OAuth", active: true },
                { label: "sk-secret-must-drop", active: true },
              ],
            },
          });
        }, 40);
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true });
  assert.equal(handshake.sessionOptions, true);
  assert.equal(handshake.authStatus, true);
  assert.equal(handshake.quotaStatus, true);
  // Credits pool is still available -> partialQuotaExhausted (not whole-account quotaExhausted),
  // and within the exhausted pool the LATEST exceeded meter reset time wins.
  assert.deepEqual(handshake.accountSummary, {
    authState: "authenticated",
    quotaExhausted: false,
    partialQuotaExhausted: true,
    quotaResetsAt: "2099-01-02T03:04:05.000Z",
    quotaRemainingSummary: "5小时窗口剩余 0% · 周窗口剩余 0% · Credits剩余 12.5 USD",
  });
  const authSection = handshake.accountSections?.find(s => s.title === "ACP 认证状态");
  const quotaSection = handshake.accountSections?.find(s => s.title === "ACP 账户额度");
  assert.ok(authSection && quotaSection);
  assert.ok(authSection.metrics.some(m => m.label === "登录状态" && m.value === "已认证"));
  assert.ok(authSection.metrics.some(m => m.label === "当前账户" && m.value === "ChatGPT Pro（OAuth）"));
  assert.ok(!JSON.stringify(authSection).includes("sk-secret-must-drop"));
  assert.ok(quotaSection.metrics.some(m => m.label === "订阅额度 · 状态" && m.value === "已用尽"));
  assert.ok(quotaSection.metrics.some(m => m.label === "Credits · balance剩余" && m.value === "12.5 USD"));
});

test("派发遇到 ACP -32003 额度用尽和 -32000 未认证错误时返回准确诊断与重置时间", async () => {
  const makeErrorTool = (code: number, data?: unknown) => ({
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
        else if (method === "session/new") send({ id, result: { sessionId: "s1" } });
        else send({ id, error: { code: ${code}, message: "raw provider detail", ...( ${JSON.stringify(data ?? null)} ? { data: ${JSON.stringify(data ?? null)} } : {}) } });
      }
    `],
  });

  await assert.rejects(runTool(makeErrorTool(-32003, { poolId: "codex", resetsAt: "2099-05-06T07:08:09Z" }), options),
    /账户额度已用尽，预计重置时间 2099-05-06T07:08:09\.000Z/);
  await assert.rejects(runTool(makeErrorTool(-32000), options), /需要身份认证/);

  const diagnostics: ResumeFailureDiagnostic[] = [];
  await assert.rejects(runTool(makeErrorTool(-32003, { poolId: "codex" }), {
    ...options,
    resume: { sessionId: "s1", requireListed: false },
    onResumeFailure: diagnostic => diagnostics.push(diagnostic),
  }), /账户额度已用尽/);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].kind, "quota_exceeded");
  assert.equal(diagnostics[0].rpcCode, -32003);
});

test("受控模式切换按工具白名单过滤高危与 plan 模式，并支持 session/set_mode 回退路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-mode-switch-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log, variant] = process.argv;
      let currentMode = variant === "codex" ? "agent-full-access" : "default";
      const agentName = variant === "codex" ? "@agentclientprotocol/codex-acp"
        : variant === "claude-modes-only" ? "@agentclientprotocol/claude-agent-acp"
        : "Antigravity ACP Server";
      const codexModes = ["read-only", "workspace-write", "agent", "agent-full-access"];
      const claudeModes = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
      const agyModes = ["default", "accept-edits", "auto", "plan"];
      const modeIds = variant === "codex" ? codexModes : variant === "claude-modes-only" ? claudeModes : agyModes;
      const setup = () => variant === "claude-modes-only"
        ? { modes: { currentModeId: currentMode, availableModes: modeIds.map(id => ({ id, name: id })) } }
        : { configOptions: [{ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode,
            options: modeIds.map(v => ({ value: v, name: v })) }] };
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: agentName, version: "1.0.0" },
          agentCapabilities: { sessionCapabilities: { close: {} } } });
        else if (method === "session/new") reply({ sessionId: "m-s", ...setup() });
        else if (method === "session/close") reply({});
        else if (method === "session/set_config_option") {
          currentMode = params.value;
          reply({ configOptions: setup().configOptions });
        } else if (method === "session/set_mode") {
          currentMode = params.modeId;
          reply({});
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "m-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mode:" + currentMode } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;

    // 1. Codex exposes only safe modes (excludes agent-full-access) and rejects agent-full-access & plan.
    const codexTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "codex"] };
    const codexCatalog = await readToolSettings(codexTool, options);
    const codexModeExtra = codexCatalog.extras.find(e => e.id === "mode");
    assert.deepEqual(codexModeExtra?.choices.map(c => c.value), ["read-only", "workspace-write", "agent"]);
    await assert.rejects(runTool(codexTool, { ...options, settings: { sessionOptions: { mode: "agent-full-access" } } }),
      /所选会话选项在当前工具中不可用/);
    await assert.rejects(runTool(codexTool, { ...options, settings: { sessionOptions: { mode: "plan" } } }),
      /所选会话选项在当前工具中不可用/);

    // 2. Claude without category:"mode" configOption falls back to session/set_mode, gates plan behind allowPlanMode, and excludes bypassPermissions.
    writeFileSync(log, "");
    const claudeTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "claude-modes-only"] };
    const claudeCatalogNoApproval = await readToolSettings(claudeTool, options);
    assert.deepEqual(claudeCatalogNoApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "acceptEdits", "auto"]);
    await assert.rejects(runTool(claudeTool, { ...options, settings: { sessionOptions: { mode: "plan" } } }),
      /所选会话选项在当前工具中不可用/);
    const claudeCatalogWithApproval = await readToolSettings(claudeTool, { ...options, allowPlanMode: true });
    assert.deepEqual(claudeCatalogWithApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "acceptEdits", "plan", "auto"]);
    let telemetry: ToolTelemetry | undefined;
    writeFileSync(log, "");
    const claudeRes = await runTool(claudeTool, {
      ...options, settings: { sessionOptions: { mode: "acceptEdits" } },
      onTelemetry: sample => { telemetry = sample; },
    });
    assert.equal(claudeRes.text, "mode:acceptEdits");
    assert.equal(telemetry?.sessionSettings?.mode, "acceptEdits");
    const claudeCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.ok(claudeCalls.some(c => c.method === "session/set_mode" && c.params.modeId === "acceptEdits"));
    await assert.rejects(runTool(claudeTool, { ...options, settings: { sessionOptions: { mode: "bypassPermissions" } } }),
      /所选会话选项在当前工具中不可用/);

    // 3. Antigravity gates plan behind allowPlanMode as well.
    const agyTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log, "antigravity"] };
    const agyCatalogNoApproval = await readToolSettings(agyTool, options);
    assert.deepEqual(agyCatalogNoApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "accept-edits", "auto"]);
    const agyCatalogWithApproval = await readToolSettings(agyTool, { ...options, allowPlanMode: true });
    assert.deepEqual(agyCatalogWithApproval.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["default", "accept-edits", "auto", "plan"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("按需声明 notices/compaction 能力并消费思考、自动标题、命令列表、提示与压缩事件", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-observability-"));
  try {
    const capFile = join(root, "caps.json");
    const script = String.raw`
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, capFile] = process.argv;
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") {
          writeFileSync(capFile, JSON.stringify(params.clientCapabilities));
          reply({ protocolVersion: 1, agentCapabilities: {} });
        } else if (method === "session/new") {
          reply({ sessionId: "obs-s" });
        } else if (method === "session/prompt") {
          const update = u => send({ method: "session/update", params: { sessionId: "obs-s", update: u } });
          update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "内部思考" } });
          update({ sessionUpdate: "session_info_update", title: "  自动生成的标题  " });
          update({ sessionUpdate: "available_commands_update", availableCommands: [
            { name: "/compact", description: "压缩上下文" },
            { name: "review", description: "发起代码审查", input: { hint: "分支名" } },
          ] });
          update({ sessionUpdate: "notice", severity: "warning", title: "模型回退", description: "已切换备用模型" });
          update({ sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" });
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "正式答复" } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, capFile] };

    // Without onNotice/onCompaction, clientCapabilities stays empty {}.
    await runTool(tool, options);
    assert.deepEqual(JSON.parse(readFileSync(capFile, "utf8")), {});

    // With callbacks wired, clientCapabilities declares only consumed capabilities and delivers every update.
    const thoughts: string[] = [];
    const titles: string[] = [];
    let commands: AvailableCommandSummary[] = [];
    const notices: SessionNoticeSummary[] = [];
    const compactions: SessionCompactionSummary[] = [];
    const res = await runTool(tool, {
      ...options,
      onThought: chunk => thoughts.push(chunk),
      onSessionInfo: info => { if (info.title) titles.push(info.title); },
      onAvailableCommands: list => { commands = list; },
      onNotice: notice => notices.push(notice),
      onCompaction: compaction => compactions.push(compaction),
    });
    assert.equal(res.text, "正式答复");
    assert.deepEqual(JSON.parse(readFileSync(capFile, "utf8")), { session: { notices: {}, compaction: {} } });
    assert.deepEqual(thoughts, ["内部思考"]);
    assert.deepEqual(titles, ["自动生成的标题"]);
    assert.deepEqual(commands, [
      { name: "compact", description: "压缩上下文" },
      { name: "review", description: "发起代码审查", hint: "分支名" },
    ]);
    assert.deepEqual(notices, [{ severity: "warning", title: "模型回退", description: "已切换备用模型" }]);
    assert.deepEqual(compactions, [{ compactionId: "c1", status: "completed" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readToolHandshake 动态重算状态预算，auth/status 卡住不拖垮主握手与已成功额度，且优先取超限重置时间", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") {
        reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { auth: { status: {} }, quota: {}, sessionCapabilities: { resume: {} } },
        });
      } else if (method === "quota/status") {
        await delay(500);
        reply({
          pools: [{
            poolId: "codex", state: "exhausted",
            meters: [
              { meterId: "expired", usedPercent: 100, resetsAt: "2020-01-01T00:00:00.000Z" },
              { meterId: "short", usedPercent: 20, status: "ok", resetsAt: "2099-01-01T00:00:00.000Z" },
              { meterId: "weekly", usedPercent: 100, status: "exceeded", resetsAt: "2099-02-01T00:00:00.000Z" },
            ],
          }],
        });
      } else if (method === "auth/status") {
        // Stall intentionally past remaining budget.
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 1400, includeAccountStatus: true });
  assert.equal(handshake.version, "2.16.1");
  assert.equal(handshake.accountSections?.find(s => s.title === "ACP 账户额度")?.state, "available");
  assert.equal(handshake.accountSections?.find(s => s.title === "ACP 认证状态")?.state, "failed");
  assert.deepEqual(handshake.accountSummary, {
    quotaExhausted: true,
    quotaResetsAt: "2099-02-01T00:00:00.000Z",
    quotaRemainingSummary: "codex short剩余 80% · codex weekly剩余 0%",
  });
});

test("同时返回 configOptions 与 modes 时，轮次中的 current_mode_update 仍实时更新遥测模式", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") {
        reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" }, agentCapabilities: {} });
      } else if (method === "session/new") {
        reply({
          sessionId: "cm-1",
          modes: { currentModeId: "read-only", availableModes: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace" }] },
          configOptions: [{
            id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "read-only",
            options: [{ value: "read-only", name: "Read-only" }, { value: "workspace-write", name: "Workspace" }],
          }],
        });
      } else if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "cm-1", update: { sessionUpdate: "current_mode_update", currentModeId: "workspace-write" } } });
        send({ method: "session/update", params: { sessionId: "cm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const liveModes: (string | undefined)[] = [];
  let finalTelemetry: ToolTelemetry | undefined;
  await runTool(tool, {
    ...options,
    onLiveTelemetry: sample => liveModes.push(sample.sessionSettings?.mode),
    onTelemetry: sample => { finalTelemetry = sample; },
  });
  assert.deepEqual(liveModes, ["read-only", "workspace-write"]);
  assert.equal(finalTelemetry?.sessionSettings?.mode, "workspace-write");
});

test("Claude 初始推理配置使用 effort 避免串行补写，且 Codex collaboration_mode=plan 在 Phase 1 被拦截", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-claude-effort-"));
  try {
    const log = join(root, "rpc.log");
    const claudeScript = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "sonnet", effort = "medium";
      const config = () => [
        { id: "model", name: "Model", category: "model", type: "select", currentValue: model,
          options: [{ value: "sonnet", name: "Sonnet" }, { value: "opus", name: "Opus" }] },
        { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: effort,
          options: ["low", "medium", "high"].map(v => ({ value: v, name: v })) },
      ];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({
          protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.118.1" },
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {} } },
        });
        else if (method === "session/new") {
          for (const item of params.configOptions ?? []) {
            if (item.configId === "model") model = item.value;
            if (item.configId === "effort") effort = item.value;
          }
          reply({ sessionId: "c-s", configOptions: config() });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "c-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: model + "/" + effort } } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const claudeTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", claudeScript, log] };
    const result = await runTool(claudeTool, { ...options, settings: { modelId: "opus", reasoningEffort: "high" } });
    assert.deepEqual(result, { text: "opus/high", sessionId: "c-s" });
    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.method), ["initialize", "session/new", "session/prompt"]);
    assert.deepEqual(calls[1].params.configOptions, [
      { configId: "model", value: "opus" },
      { configId: "effort", value: "high" },
    ]);

    // Codex collaboration_mode unlocks plan in Phase 2 while rejecting unknown values.
    const codexScript = String.raw`
      import { createInterface } from "node:readline";
      let collab = "default";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        const cfg = () => [{ id: "collaboration_mode", name: "Collaboration", category: "collaboration_mode", type: "select",
          currentValue: collab, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] }];
        if (method === "initialize") reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { options: {}, close: {} } } });
        else if (method === "session/options") reply({ configOptions: cfg() });
        else if (method === "session/new") {
          collab = params.configOptions?.find(c => c.configId === "collaboration_mode")?.value ?? "default";
          reply({ sessionId: "cx-s", configOptions: cfg() });
        } else if (method === "session/close") reply({});
        else if (method === "session/prompt") {
          console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "cx-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "collab:" + collab } } } }));
          reply({ stopReason: "end_turn" });
        }
      }
    `;
    const codexTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", codexScript] };
    const catalogNoApproval = await readToolSettings(codexTool, options);
    assert.deepEqual(catalogNoApproval.extras.find(e => e.id === "collaboration_mode")?.choices.map(c => c.value), ["default"]);
    await assert.rejects(runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "plan" } },
    }), /所选会话选项在当前工具中不可用/);
    const catalogWithApproval = await readToolSettings(codexTool, { ...options, allowPlanMode: true });
    assert.deepEqual(catalogWithApproval.extras.find(e => e.id === "collaboration_mode")?.choices.map(c => c.value), ["default", "plan"]);
    // Legal collaboration_mode=default succeeds always; collaboration_mode=plan succeeds only when approval is active.
    const okCollab = await runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "default" } },
    });
    assert.equal(okCollab.text, "collab:default");
    const okPlan = await runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "plan" } },
      onApproval: async () => ({ outcome: "cancelled" }),
    });
    assert.equal(okPlan.text, "collab:plan");
    await assert.rejects(runTool(codexTool, {
      ...options, settings: { sessionOptions: { collaboration_mode: "bypass" } },
      onApproval: async () => ({ outcome: "cancelled" }),
    }), /所选会话选项在当前工具中不可用/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("建会阶段发出的 available_commands_update 与 session_info_update 不会在 attachSession 前丢失，且不混入建会期正文", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (method === "session/new") {
        // Emit commands, title, and a setup-time message BEFORE replying to session/new!
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "压缩" }] } } });
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "session_info_update", title: "建会期标题" } } });
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "不应混入正文" } } } });
        reply({ sessionId: "early-s" });
      } else if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "early-s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "本轮答复" } } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const titles: string[] = [];
  let commands: AvailableCommandSummary[] = [];
  const res = await runTool(tool, {
    ...options,
    onSessionInfo: info => { if (info.title) titles.push(info.title); },
    onAvailableCommands: list => { commands = list; },
  });
  assert.equal(res.text, "本轮答复");
  assert.deepEqual(titles, ["建会期标题"]);
  assert.deepEqual(commands, [{ name: "compact", description: "压缩" }]);
});

test("/compact 仅返回压缩完成与摘要流（无正文）时正常交付，且运行期消费 quota/status_update", async () => {
  const makeCompactTool = (withSummary: boolean) => ({
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        const reply = result => send({ id, result });
        if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
        else if (method === "session/new") reply({ sessionId: "cmp-s" });
        else if (method === "session/prompt") {
          send({ method: "quota/status_update", params: {
            pools: [{ poolId: "claude", state: "exhausted",
              meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2099-03-01T00:00:00.000Z" }] }],
          } });
          send({ method: "session/update", params: { sessionId: "cmp-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress" } } });
          if (${JSON.stringify(withSummary)}) {
            send({ method: "session/update", params: { sessionId: "cmp-s",
              update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "压缩摘要：" } } } });
            send({ method: "session/update", params: { sessionId: "cmp-s",
              update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text: "保留关键结论" } } } });
          }
          send({ method: "session/update", params: { sessionId: "cmp-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed" } } });
          reply({ stopReason: "end_turn" });
        }
      }
    `],
  });

  const observedCompactions: SessionCompactionSummary[] = [];
  let observedQuotaPools = 0;
  const withSum = await runTool(makeCompactTool(true), {
    ...options,
    prompt: "/compact",
    onCompaction: item => observedCompactions.push(item),
    onQuotaStatusUpdate: status => { observedQuotaPools = status.pools.length; },
  });
  assert.equal(withSum.text, "压缩摘要：保留关键结论");
  assert.equal(observedQuotaPools, 1);
  assert.equal(observedCompactions.at(-1)?.summary, "压缩摘要：保留关键结论");

  const withoutSum = await runTool(makeCompactTool(false), {
    ...options,
    prompt: "/compact",
    onCompaction: () => {},
  });
  assert.equal(withoutSum.text, "已完成上下文压缩。");

  // Ordinary prompt that auto-compacts with empty visible text MUST still fail (not treat compaction summary as answer).
  await assert.rejects(runTool(makeCompactTool(true), {
    ...options,
    prompt: "重构认证模块",
    onCompaction: () => {},
  }), /工具未返回可交付文字/);

  // Explicit null on compaction_update.summary / error clears previously observed values.
  const clearTool = {
    acpVersion: 1 as const, command: process.execPath,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) continue;
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (method === "session/new") send({ id, result: { sessionId: "cl-s" } });
        else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "failed",
              summary: [{ type: "text", text: "旧摘要" }], error: "旧错误" } } });
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "completed",
              summary: null, error: null } } });
          send({ method: "session/update", params: { sessionId: "cl-s",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ id, result: { stopReason: "end_turn" } });
        }
      }
    `],
  };
  const cleared: SessionCompactionSummary[] = [];
  await runTool(clearTool, { ...options, onCompaction: item => cleared.push(item) });
  assert.deepEqual(cleared.at(-1), { compactionId: "c1", status: "completed" });
});

test("已过期重置窗口的耗尽池不再误报账户耗尽，工具中心状态也同步为等待新窗口读数", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
      else if (method === "quota/status") reply({
        pools: [{ poolId: "codex", state: "exhausted",
          meters: [{ meterId: "5h", usedPercent: 100, remaining: 0, used: 100, limit: 100, unit: "credits", status: "exceeded", resetsAt: "2020-01-01T00:00:00.000Z" }] }],
      });
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true });
  assert.equal(handshake.accountSummary?.quotaExhausted, false);
  assert.equal(handshake.accountSummary?.quotaResetsAt, undefined);
  assert.equal(handshake.accountSummary?.quotaRemainingSummary, undefined);
  const quotaSection = handshake.accountSections?.find(section => section.title === "ACP 账户额度");
  assert.ok(quotaSection);
  assert.ok(quotaSection.metrics.some(metric => metric.label === "codex · 状态" && metric.value === "等待新窗口读数"));
  assert.ok(!quotaSection.metrics.some(metric => metric.value === "已用尽"));
  assert.ok(!quotaSection.metrics.some(metric => metric.label.endsWith("剩余") || metric.label.endsWith("用量")));

  // Multi-pool: one pool still exhausted + another pool only expired (pending reset) MUST NOT claim available pools exist.
  const multiScript = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line);
      if (id === undefined) continue;
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { quota: {} } });
      else if (method === "quota/status") reply({
        pools: [
          { poolId: "active-exhausted", state: "exhausted",
            meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2099-01-01T00:00:00.000Z" }] },
          { poolId: "pending-reset", state: "exhausted",
            meters: [{ meterId: "5h", usedPercent: 100, status: "exceeded", resetsAt: "2020-01-01T00:00:00.000Z" }] },
        ],
      });
    }
  `;
  const multi = await readToolHandshake(
    { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", multiScript] },
    { cwd: process.cwd(), timeoutMs: 5000, includeAccountStatus: true },
  );
  assert.equal(multi.accountSummary?.quotaExhausted, true);
  assert.equal(multi.accountSummary?.partialQuotaExhausted, undefined);
});

test("readToolSettings 传入 sessionId 且命中会话当前模型时不建空会话，切换其他模型时回退到切模型路径", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-session-preflight-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let model = "m-default";
      const cfg = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: model,
        options: [{ value: "m-default", name: "Default" }, { value: "m-session", name: "Session" }, { value: "m-other", name: "Other" }] }];
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, method + "\n");
        const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "initialize") reply({ protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { options: {}, resume: {}, close: {} } } });
        else if (method === "session/options") {
          if (params.sessionId === "s-active") model = "m-session";
          reply({ configOptions: cfg() });
        } else if (method === "session/new") reply({ sessionId: "probe", configOptions: cfg() });
        else if (method === "session/set_config_option") { model = params.value; reply({ configOptions: cfg() }); }
        else if (method === "session/close") reply({});
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    // Matching session model returns directly from session/options without session/new.
    const same = await readToolSettings(tool, { ...options, sessionId: "s-active", modelId: "m-session" });
    assert.equal(same.model?.currentValue, "m-session");
    assert.equal(same.sessionScoped, true);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/options"]);

    // Switching to another model falls back to session/new + set_config_option + session/close.
    writeFileSync(log, "");
    const switched = await readToolSettings(tool, { ...options, sessionId: "s-active", modelId: "m-other" });
    assert.equal(switched.model?.currentValue, "m-other");
    assert.equal(switched.sessionScoped, undefined);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"),
      ["initialize", "session/options", "session/new", "session/set_config_option", "session/close"]);

    // The first probe may have yielded while the workspace changed.
    writeFileSync(log, "");
    let checks = 0;
    await assert.rejects(readToolSettings(tool, {
      ...options, sessionId: "s-active", modelId: "m-other",
      onSessionWorkspace() {
        if (++checks === 2) throw new Error("目录已变化");
      },
    }));
    assert.equal(checks, 2);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["initialize", "session/options"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex 历史 fast-mode=on 在初始 configOptions 中提前归一化为 fast，避免额外 set_config_option", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-codex-fast-norm-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, configOptions: params?.configOptions }) + "\n");
        const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
        if (method === "initialize") send({ id, result: { protocolVersion: 1,
          agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { options: {} } } } });
        else if (method === "session/new") {
          const fast = params.configOptions?.find(c => c.configId === "fast-mode")?.value ?? "off";
          send({ id, result: { sessionId: "s-fast", configOptions: [
            { id: "fast-mode", name: "Service Tier", type: "select", currentValue: fast,
              options: [{ value: "off", name: "Standard" }, { value: "fast", name: "Fast" }, { value: "flex", name: "Flex" }] },
          ] } });
        } else if (method === "session/prompt") {
          send({ method: "session/update", params: { sessionId: "s-fast",
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });
          send({ id, result: { stopReason: "end_turn" } });
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    await runTool(tool, { ...options, toolId: "codex", settings: { composerSettings: true, sessionOptions: { "fast-mode": "on" } } });
    const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const sessionNew = entries.find(entry => entry.method === "session/new");
    assert.deepEqual(sessionNew?.configOptions, [{ configId: "fast-mode", value: "fast" }]);
    assert.ok(!entries.some(entry => entry.method === "session/set_config_option"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Phase 2：握手识别 _meta.steering，运行中句柄固定携带 idleBehavior=promptRequired 并精确区分 injected / promptRequired / unknown", async () => {
  const script = String.raw`
    import { createInterface } from "node:readline";
    let promptId = null;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      if (method === "initialize") {
        send({ id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
          agentCapabilities: { sessionCapabilities: { resume: {} } }, _meta: { steering: { supported: true } } } });
      } else if (method === "session/new") {
        send({ id, result: { sessionId: "steer-s1" } });
      } else if (method === "session/prompt") {
        promptId = id;
        send({ method: "session/update", params: { sessionId: "steer-s1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "running..." } } } });
      } else if (method === "_session/steering") {
        const text = params.prompt?.[0]?.text;
        if (params._meta?.steering?.idleBehavior !== "promptRequired") {
          send({ id, error: { code: -32602, message: "missing idleBehavior" } });
          continue;
        }
        if (text === "inject-me") {
          send({ id, result: { outcome: "injected" } });
        } else if (text === "queue-me") {
          send({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
        } else if (text === "unknown-me") {
          send({ id, result: { outcome: "mystery" } });
        } else if (text === "finish-now") {
          send({ id, result: { outcome: "injected" } });
          send({ id: promptId, result: { stopReason: "end_turn" } });
        } else if (text === "finish-before-steer") {
          // Turn finishes BEFORE _session/steering responds 25ms later with promptRequired.
          send({ id: promptId, result: { stopReason: "end_turn" } });
          setTimeout(() => send({ id, result: { outcome: "promptRequired", reason: "noRunningTurn" } }), 25);
        }
      }
    }
  `;
  const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script] };
  const handshake = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000 });
  assert.equal(handshake.steering, true);

  let activeHandle: ActiveTurnHandle | undefined;
  const ready = Promise.withResolvers<ActiveTurnHandle>();
  const runPromise = runTool(tool, {
    ...options,
    onTurnHandle: handle => {
      activeHandle = handle;
      if (handle) ready.resolve(handle);
    },
  });
  const handle = await ready.promise;
  assert.equal(handle.steeringSupported, true);
  assert.deepEqual(await handle.steer("inject-me"), { outcome: "injected" });
  assert.deepEqual(await handle.steer("queue-me"), { outcome: "promptRequired", reason: "noRunningTurn" });
  assert.equal((await handle.steer("unknown-me")).outcome, "unknown");
  assert.deepEqual(await handle.steer("finish-before-steer"), { outcome: "promptRequired", reason: "noRunningTurn" });
  const result = await runPromise;
  assert.equal(result.text, "running...");
  assert.equal(activeHandle, undefined);
});

test("Phase 2：按 optionId 精准回传计划审批、按需声明 elicitation.form 表单问答与 cursor_update 定点分叉", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-phase2-acp-"));
  try {
    const log = join(root, "rpc.log");
    const script = String.raw`
      import { appendFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, log] = process.argv;
      let nextClientReq = 100;
      const pending = new Map();
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const askClient = (method, params) => new Promise((resolve, reject) => {
        const id = nextClientReq++;
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.method === undefined && pending.has(msg.id)) {
          const { resolve } = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result);
          continue;
        }
        const { id, method, params } = msg;
        if (id === undefined) continue;
        appendFileSync(log, JSON.stringify({ method, params }) + "\n");
        if (method === "initialize") {
          send({ id, result: { protocolVersion: 1,
            agentInfo: { name: "@agentclientprotocol/claude-agent-acp", version: "0.118.1" },
            agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, fork: {} } } } });
        } else if (method === "session/list") {
          send({ id, result: { sessions: [{ sessionId: "s-parent", cwd: process.cwd() }] } });
        } else if (method === "session/new") {
          send({ id, result: { sessionId: "s-parent" } });
        } else if (method === "session/fork") {
          send({ id, result: { sessionId: "s-forked" } });
        } else if (method === "session/prompt") {
          (async () => {
            if (params.sessionId === "s-parent") {
              const perm = await askClient("session/request_permission", {
                sessionId: "s-parent",
                toolCall: { toolCallId: "ep-1", name: "ExitPlanMode", kind: "switch_mode", status: "pending",
                  title: "Approve plan?", rawInput: { plan: "Plan body" } },
                options: [
                  { optionId: "exit-plan-bypass", name: "Bypass", kind: "allow_always" },
                  { optionId: "exit-plan-accept-edits", name: "Auto-accept edits", kind: "allow_always" },
                  { optionId: "exit-plan-default", name: "Manual", kind: "allow_once" },
                  { optionId: "reject", name: "Keep planning", kind: "reject_once" },
                ],
              });
              const form = await askClient("elicitation/create", {
                sessionId: "s-parent",
                mode: "form",
                message: "Confirm target",
                requestedSchema: {
                  type: "object",
                  properties: {
                    env: { type: "string", enum: ["dev", "staging"] },
                    dryRun: { type: "boolean" },
                  },
                  required: ["env"],
                },
              });
              const urlRes = await askClient("elicitation/create", {
                sessionId: "s-parent", mode: "url", elicitationId: "u1", url: "https://example.test", message: "Open URL",
              });
              // Incremental cursor_update:
              // 1. New cursor omitting capabilities defaults to non-forkable (canFork = false).
              // 2. Omit anchor on follow-up preserves "before".
              // 3. Capabilities revocation falls back to earlier forkable cursor.
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "before:msg-1", capabilities: { fork: {} },
                  anchor: { type: "agent_message", position: "before" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "before:msg-1", capabilities: { fork: {} } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:no-caps",
                  anchor: { type: "agent_message", position: "after" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:msg-revoked", capabilities: { fork: {} },
                  anchor: { type: "agent_message", position: "after" } } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "cursor_update", cursorId: "after:msg-revoked", capabilities: {} } } });
              send({ method: "session/update", params: { sessionId: "s-parent",
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
                  text: JSON.stringify({ perm: perm.outcome, form, urlRes }) } } } });
            } else {
              send({ method: "session/update", params: { sessionId: params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "forked-ok" } } } });
            }
            send({ id, result: { stopReason: "end_turn" } });
          })();
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, log] };
    const seenApprovalOptions: string[][] = [];
    const res = await runTool(tool, {
      ...options,
      toolId: "claude",
      onApproval: async approval => {
        seenApprovalOptions.push(approval.options?.map(o => o.optionId) ?? []);
        return { outcome: "selected", optionId: "exit-plan-accept-edits" };
      },
      onElicitation: async elicitation => {
        assert.equal(elicitation.message, "Confirm target");
        return { action: "accept", content: { env: "staging", dryRun: true } };
      },
      onCursor: () => {},
    });
    assert.deepEqual(seenApprovalOptions, [["exit-plan-accept-edits", "exit-plan-default", "reject"]]);
    const payload = JSON.parse(res.text);
    assert.deepEqual(payload.perm, { outcome: "selected", optionId: "exit-plan-accept-edits" });
    assert.deepEqual(payload.form, { action: "accept", content: { env: "staging", dryRun: true } });
    assert.deepEqual(payload.urlRes, { action: "cancel" });
    assert.deepEqual(res.cursor, { cursorId: "before:msg-1", position: "before" });

    const calls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const initCall = calls.find(c => c.method === "initialize");
    assert.deepEqual(initCall.params.clientCapabilities.elicitation, { form: {} });
    assert.deepEqual(initCall.params.clientCapabilities.session?.cursors, {});

    writeFileSync(log, "");
    let createdBranch = "";
    const forked = await runTool(tool, {
      ...options,
      toolId: "claude",
      resume: { sessionId: "s-parent", requireListed: true, cursorId: "before:msg-1" },
      fork: { onRequest: () => {}, onCreated: id => { createdBranch = id; } },
    });
    assert.equal(createdBranch, "s-forked");
    assert.equal(forked.text, "forked-ok");
    const forkCalls = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const initNoCallbacks = forkCalls.find(c => c.method === "initialize");
    assert.equal(initNoCallbacks.params.clientCapabilities.elicitation, undefined);
    assert.equal(initNoCallbacks.params.clientCapabilities.session?.cursors, undefined);
    const forkReq = forkCalls.find(c => c.method === "session/fork");
    assert.equal(forkReq.params.cursorId, "before:msg-1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Hermes 支持 edit_approval_policy 模式切换、current_mode_update 映射、编辑审批，且只读握手不受脱组清理子进程误伤", async () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-hermes-acp-"));
  const pidFile = join(root, "detached.pid");
  const envFile = join(root, "env.json");
  try {
    const script = String.raw`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      const [, pidFile, envFile] = process.argv;
      writeFileSync(envFile, JSON.stringify({ lazy: process.env.HERMES_DISABLE_LAZY_INSTALLS ?? null }));
      // Simulate Hermes boot-time detached background housekeeping (e.g. hourly scratch prune).
      const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore" });
      bg.unref();
      writeFileSync(pidFile, String(bg.pid));
      let policy = "ask";
      let nextClientReq = 1;
      const pending = new Map();
      const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
      const askClient = (method, params) => new Promise(resolve => {
        const id = nextClientReq++;
        pending.set(id, resolve);
        send({ id, method, params });
      });
      const cfg = () => [{
        id: "edit_approval_policy", category: "mode", name: "Edits", type: "select", currentValue: policy,
        options: [
          { value: "ask", name: "Default" },
          { value: "workspace_session", name: "Accept Edits" },
          { value: "session", name: "Don't Ask" },
        ],
      }];
      for await (const line of createInterface({ input: process.stdin })) {
        const msg = JSON.parse(line);
        if (msg.method === undefined && pending.has(msg.id)) {
          const resolve = pending.get(msg.id);
          pending.delete(msg.id);
          resolve(msg.result);
          continue;
        }
        const { id, method, params } = msg;
        if (id === undefined) continue;
        if (method === "initialize") {
          send({ id, result: {
            protocolVersion: 1,
            agentInfo: { name: "hermes-agent", version: "1.0.7" },
            agentCapabilities: { sessionCapabilities: { fork: {}, list: {}, resume: {} } },
          } });
        } else if (method === "session/new") {
          send({ id, result: {
            sessionId: "hm-1",
            configOptions: cfg(),
            modes: { currentModeId: "default", availableModes: [
              { id: "default", name: "Default" },
              { id: "accept_edits", name: "Accept Edits" },
              { id: "dont_ask", name: "Don't Ask" },
            ] },
          } });
        } else if (method === "session/set_config_option") {
          if (params.configId === "edit_approval_policy") policy = params.value;
          send({ id, result: { configOptions: cfg() } });
        } else if (method === "session/prompt") {
          (async () => {
            const perm = await askClient("session/request_permission", {
              sessionId: "hm-1",
              toolCall: {
                toolCallId: "edit-approval-1", kind: "edit", status: "pending", title: "Approve edit: /tmp/a.ts",
                content: [{ type: "diff", path: "/tmp/a.ts", oldText: "old", newText: "new" }],
              },
              options: [
                { optionId: "allow_once", kind: "allow_once", name: "Allow edit" },
                { optionId: "deny", kind: "reject_once", name: "Deny" },
              ],
            });
            send({ method: "session/update", params: { sessionId: "hm-1",
              update: { sessionUpdate: "current_mode_update", currentModeId: "dont_ask" } } });
            send({ method: "session/update", params: { sessionId: "hm-1",
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ policy, perm: perm.outcome }) } } } });
            send({ id, result: { stopReason: "end_turn" } });
          })();
        }
      }
    `;
    const tool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", script, pidFile, envFile] };

    // 1. Read-only handshake & tool settings succeed cleanly despite boot-time detached housekeeping process,
    //    and default HERMES_DISABLE_LAZY_INSTALLS=1 when toolId is "hermes".
    const hs = await readToolHandshake(tool, { cwd: process.cwd(), timeoutMs: 5000, toolId: "hermes" });
    assert.equal(hs.agent, "hermes-agent");
    assert.equal(hs.sessionFork, true);
    assert.deepEqual(JSON.parse(readFileSync(envFile, "utf8")), { lazy: "1" });
    const detachedHandshakePid = Number(readFileSync(pidFile, "utf8"));
    try { process.kill(detachedHandshakePid, "SIGTERM"); } catch {}

    const catalog = await readToolSettings(tool, { ...options, toolId: "hermes" });
    assert.deepEqual(catalog.extras.find(e => e.id === "mode")?.choices.map(c => c.value), ["ask", "workspace_session", "session"]);
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch {}

    // 2. Real turn applies edit_approval_policy, forwards edit approval with diff location, and maps current_mode_update.
    const cleanScript = script.replace('const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { detached: true, stdio: "ignore" });\n      bg.unref();\n      writeFileSync(pidFile, String(bg.pid));', "");
    const cleanTool = { acpVersion: 1 as const, command: process.execPath, args: ["--input-type=module", "-e", cleanScript, pidFile, envFile] };
    for (const [mode, policy] of [
      ["workspace_session", "workspace_session"],
      ["default", "ask"], ["accept_edits", "workspace_session"], ["dont_ask", "session"],
    ]) {
      const seenApprovals: ToolApproval[] = [];
      let finalTelemetry: ToolTelemetry | undefined;
      const res = await runTool(cleanTool, {
        ...options,
        toolId: "hermes",
        settings: { composerSettings: true, sessionOptions: { mode } },
        onApproval: async approval => {
          seenApprovals.push(approval);
          return { outcome: "selected", optionId: "allow_once" };
        },
        onTelemetry: sample => { finalTelemetry = sample; },
      });
      assert.deepEqual(JSON.parse(res.text), { policy, perm: { outcome: "selected", optionId: "allow_once" } });
      assert.deepEqual(seenApprovals[0]?.locations, ["/tmp/a.ts"]);
      assert.equal(finalTelemetry?.sessionSettings?.mode, "session");
    }
  } finally {
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
});
