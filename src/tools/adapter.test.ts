import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { toolLaunchIdentity, UnconfirmedExitError, type ToolActivity } from "./adapter.ts";
import { supportsManagedProcessIdentity } from "./managed-execution.ts";
import { createDispatchApproval } from "../server/dispatch-approvals.ts";
import { options, runTool } from "./adapter.test-fixture.ts";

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
        agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" } } });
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

test("进程清单短暂读取失败或变慢后恢复时，只读探测仍能确认退出", {
  skip: !supportsManagedProcessIdentity(),
  timeout: 12_000,
}, async () => {
  const probe = async (nativeIdentity: boolean) => {
    const script = `
      import childProcess from "node:child_process";
      import { syncBuiltinESMExports } from "node:module";
      import { promisify } from "node:util";
      const exec = childProcess.execFile;
      let failedFinal = false;
      // Inventories during a signal grace period get at most 500ms. The first one given the
      // remaining budget has no signal left to wait for, so only a retry survives its failure.
      // The fallback waits for a single slow inventory.
      const execFile = (file, args, options, cb) => {
        if (file !== "/bin/ps") return exec(file, args, options, cb);
        if (${nativeIdentity}) {
          if (failedFinal) return exec(file, args, options, cb);
          failedFinal = options.timeout > 500;
          return exec("/usr/bin/false", [], options, cb);
        }
        return exec("/bin/sh", ["-c", 'sleep 1.5; exec /bin/ps "$@"', "sh", ...args], options, cb);
      };
      execFile[promisify.custom] = (file, args, options) => new Promise((resolve, reject) =>
        execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr })));
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      const { standaloneWorkspace } = await import(${JSON.stringify(new URL("./tool-workspace.ts", import.meta.url).href)});
      const { readToolHandshake } = await import(${JSON.stringify(new URL("./adapter.ts", import.meta.url).href)});
      if (!${nativeIdentity}) Object.defineProperty(process.versions, "node", { value: "25.0.0" });
      const agent = \`require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } }));
      });\`;
      const { protocolVersion } = await readToolHandshake({ acpVersion: 1, command: process.execPath, args: ["-e", agent] },
        { cwd: process.cwd(), workspace: standaloneWorkspace(process.cwd()), timeoutMs: 4000 });
      console.log(protocolVersion);
    `;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 });
    return stdout.trim();
  };
  assert.deepEqual(await Promise.all([probe(true), probe(false)]), ["1", "1"]);
});

test("原组长身份仍存活时可清理已重挂且无标记的同组进程", async () => {
  assert.deepEqual(await runTool(fakeTool("orphaned"), options), { text: "Hello world" });
});

test("publishes the answer after a detached helper closes with the tool", async () => {
  assert.deepEqual(await runTool(fakeTool("helper"), options), { text: "Hello world" });
});
