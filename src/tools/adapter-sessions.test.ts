import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { promisify } from "node:util";
import * as adapter from "./adapter.ts";
import { type ResumeFailureDiagnostic } from "./adapter.ts";
import { readHermesSessions } from "./hermes-sessions.ts";
import { directedColdStartLookupTimeoutMs, directedLookupTimeoutMs } from "./session-discovery.ts";
import { identifyProjectDirectory } from "./working-directory.ts";
import { listToolSessions, options, readToolSettings, runTool, standalone } from "./adapter.test-fixture.ts";

const discoverToolDirectories = standalone(adapter.discoverToolDirectories);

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
          agentInfo: { name: agentName, version: "2.18.0" },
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
