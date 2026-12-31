import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DispatchTiming } from "../tools/dispatch-timing.ts";
import { eventSnapshot, fixture, launch, readState } from "./main.test-fixture.ts";

const wait = 250;

/** One ACP agent for both protocols. `slow` names the request that is answered late. */
const script = `
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
const { slow, mode, only } = JSON.parse(process.argv[1]);
const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
const update = update => send({ method: "session/update", params: { sessionId: "s", update } });
const state = (state, extra) => update({ sessionUpdate: "state_update", state, ...extra });
const text = text => update({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text } });
let version;
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (slow === method) await delay(${wait});
  if (method === "initialize") {
    version = only ?? params.protocolVersion;
    if (version === 1) reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
    else reply({ protocolVersion: 2, info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" }, capabilities: { session: {} } });
  } else if (method === "session/list") reply({ sessions: [{ sessionId: "s", cwd: process.cwd() }] });
  else if (method === "session/new") reply({ sessionId: "s" });
  else if (method === "session/resume") { if (version === 2) state("idle"); reply({}); }
  else if (method === "session/cancel") { if (version === 2) state("idle", { stopReason: "cancelled" }); }
  else if (method === "session/prompt") {
    if (mode === "reject") { send({ id, error: { code: -32602, message: "私密拒绝原因" } }); continue; }
    if (version === 2) {
      reply({ messageId: "user" });
      update({ sessionUpdate: "user_message_chunk", messageId: "user", content: { type: "text", text: "x" } });
      state("running");
    }
    if (slow === "output") await delay(${wait});
    text("私密答复");
    if (mode === "exit") process.exit(3);
    if (mode === "hang") continue;
    if (version === 1) { reply({ stopReason: "end_turn" }); continue; }
    if (mode !== "background" && mode !== "endless") { state("idle", { stopReason: "end_turn" }); continue; }
    state("idle", { stopReason: "end_turn", background: [{ type: "terminal", terminalId: "t" }] });
    if (mode === "endless") continue;
    await delay(${wait});
    state("idle", { background: [] });
  }
}
`;

async function workstation(t: TestContext, enabled = true) {
  const lines: string[] = [];
  // Node reports its own warnings through the same method.
  t.mock.method(console, "error", (line: string) => { if (String(line).includes("dispatch_timing")) lines.push(line); });
  const previous = process.env.WINDROSE_DISPATCH_TIMING;
  if (enabled) process.env.WINDROSE_DISPATCH_TIMING = "1";
  else delete process.env.WINDROSE_DISPATCH_TIMING;
  t.after(() => {
    if (previous === undefined) delete process.env.WINDROSE_DISPATCH_TIMING;
    else process.env.WINDROSE_DISPATCH_TIMING = previous;
  });
  const config = await fixture(t);
  config.timeoutMs = 10_000;
  const tool = (id: string, acpVersion: 1 | 2 | "auto", behavior: object) =>
    ({ id, name: id, command: process.execPath, args: ["--input-type=module", "-e", script, JSON.stringify(behavior)], acpVersion });
  return { lines, config, tool };
}

type Workstation = Awaited<ReturnType<typeof workstation>>;

async function dispatch({ lines, config }: Workstation, service: Awaited<ReturnType<typeof launch>>, toolId: string,
  { expected = "succeeded", input = {}, during }: { expected?: string; input?: object; during?: (assignmentId: string, taskId: string) => Promise<void> } = {}) {
  const before = lines.length;
  const response = await service.request("/api/tasks", { projectId: "test", toolId, instruction: "私密指令", ...input }, toolId + before);
  assert.equal(response.status, 201);
  const { taskId, assignmentId } = await response.json();
  await during?.(assignmentId, taskId);
  await readState(service, taskId, 0, expected);
  for (const deadline = Date.now() + 5_000; lines.length === before && Date.now() < deadline;) await delay(10);
  assert.equal(lines.length, before + 1);
  const line = lines.at(-1)!;
  assert.doesNotMatch(line, /私密|\n/);
  for (const secret of [assignmentId, taskId, config.projects[0].cwd, process.execPath]) assert.equal(line.includes(secret), false);
  return JSON.parse(line);
}

const slowed = (ms: Record<string, number | null>, names: string[]) =>
  names.filter(name => ms[name] !== null && ms[name]! >= wait - 10);

test("注入的延迟归到对应阶段，未经过的阶段留空", { timeout: 60_000 }, async t => {
  const f = await workstation(t);
  const slow = { init: "initialize", list: "session/list", resume: "session/resume", create: "session/new", insert: "session/prompt", output: "output" };
  f.config.tools = Object.entries(slow).flatMap(([name, method]) =>
    [f.tool(name + "-1", 1, { slow: method }), f.tool(name + "-2", 2, { slow: method })]);
  const service = await launch(f.config);
  t.after(() => service.close());
  const stages = ["prepare", "launch", "discover", "open", "configure", "write", "insert"];
  for (const [protocol, name, resume, expected] of [
    ...[1, 2].flatMap(protocol => [
      [protocol, "init", false, ["initialize"]], [protocol, "list", true, ["discover"]],
      [protocol, "resume", true, ["open"]], [protocol, "create", false, ["open"]], [protocol, "output", false, ["firstOutput"]],
    ] as const),
    [1, "insert", false, ["firstOutput"]], [2, "insert", false, ["insert", "firstOutput"]],
  ] as const) {
    const label = `${name} v${protocol}`;
    const report = await dispatch(f, service, `${name}-${protocol}`, { input: resume ? { sessionId: "s" } : {} });
    const { ms, ...rest } = report;
    assert.deepEqual(rest, { event: "dispatch_timing", tool: "other", protocol, session: resume ? "resume" : "new",
      result: "succeeded", reached: "terminal", launches: 1 }, label);
    // Process start-up is part of initialize, so only an injected delay there is compared with the baseline below.
    assert.deepEqual(slowed(ms, stages.concat("firstOutput")), expected.filter(stage => stage !== "initialize"), label);
    if (name === "init") assert.ok(ms.initialize >= wait, label);
    assert.equal(ms.discover === null, !resume, label);
    assert.equal(ms.insert === null, protocol === 1, label);
    assert.equal(ms.background, null, label);
    for (const stage of ["prepare", "launch", "initialize", "open", "configure", "write", "firstOutput", "turn", "afterReached"]) {
      assert.ok(ms[stage] >= 0, `${label} ${stage}`);
    }
    assert.ok(ms.total >= ms.initialize + ms.open + ms.turn, label);
  }
});

test("协议回退、失败、拒绝、停止和后台工作各输出一条，缺失时点不填零", { timeout: 60_000 }, async t => {
  const f = await workstation(t);
  const missing = join(f.config.projects[0].cwd, "missing-tool");
  await writeFile(missing, "#!/nonexistent/interpreter\n", { mode: 0o755 });
  f.config.tools = [f.tool("codex", "auto", { only: 1 }), f.tool("reject", 2, { mode: "reject" }), f.tool("exit-1", 1, { mode: "exit" }),
    f.tool("exit-2", 2, { mode: "exit" }), f.tool("hang-1", 1, { mode: "hang" }), f.tool("hang-2", 2, { mode: "hang" }),
    f.tool("background", 2, { mode: "background" }), f.tool("endless", 2, { mode: "endless" }), { ...f.tool("missing", 1, {}), command: missing }];
  const service = await launch(f.config);
  t.after(() => service.close());

  const fallback = await dispatch(f, service, "codex");
  assert.deepEqual([fallback.tool, fallback.protocol, fallback.launches, fallback.result], ["codex", 1, 2, "succeeded"]);

  const rejected = await dispatch(f, service, "reject", { expected: "failed" });
  assert.deepEqual([rejected.result, rejected.reached, rejected.ms.insert, rejected.ms.firstOutput, rejected.ms.turn],
    ["rejected", "written", null, null, null]);

  const unavailable = await dispatch(f, service, "missing", { expected: "failed" });
  assert.deepEqual([unavailable.result, unavailable.reached, unavailable.launches, unavailable.protocol, unavailable.ms.launch,
    unavailable.ms.initialize], ["failed", "prepared", 0, null, null, null]);

  // The tool died mid-turn. Whether its output belongs to this instruction is unknown.
  for (const id of ["exit-1", "exit-2"]) {
    const failed = await dispatch(f, service, id, { expected: "failed" });
    assert.deepEqual([failed.result, failed.ms.firstOutput, failed.ms.turn], ["failed", null, null], id);
  }

  const stop = (state: string) => async (assignmentId: string, taskId: string) => {
    for (const deadline = Date.now() + 5_000; ; await delay(10)) {
      const task = JSON.stringify(await eventSnapshot(service, taskId));
      if (task.includes("私密答复") && task.includes(state)) break;
      assert.ok(Date.now() < deadline, "未开始输出");
    }
    assert.equal((await service.request(`/api/assignments/${assignmentId}/stop`, {}, "stop-" + assignmentId)).status, 202);
  };
  for (const id of ["hang-1", "hang-2"]) {
    const stopped = await dispatch(f, service, id, { expected: "interrupted", during: stop("running") });
    assert.deepEqual([stopped.result, stopped.ms.turn, stopped.ms.background], ["stopped", null, null], id);
  }

  const background = await dispatch(f, service, "background");
  assert.deepEqual([background.result, background.reached], ["succeeded", "delivered"]);
  assert.ok(background.ms.background >= wait - 10);
  const interrupted = await dispatch(f, service, "endless", { during: stop("backgroundCount") });
  assert.deepEqual([interrupted.result, interrupted.reached], ["background_interrupted", "delivered"]);
  assert.equal(typeof interrupted.ms.turn, "number");
});

test("未开启时不输出，也不向适配器挂接计时回调", async t => {
  const f = await workstation(t, false);
  let attached: boolean | undefined;
  const service = await launch(f.config, { execute: async (_tool, options) => {
    attached = "onTiming" in options;
    return { text: "完成" };
  } });
  t.after(() => service.close());
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "x" }, "off")).json();
  await readState(service, taskId, 0, "succeeded");
  assert.equal(attached, false);
  assert.deepEqual(f.lines, []);
});

test("写出指令前的输出、归属未知和未确认插入的 v2 输出都不计为首条输出", () => {
  const run = (marks: Parameters<DispatchTiming["mark"]>[0][], protocol: 1 | 2, resultUnknown = false) => {
    const timing = new DispatchTiming();
    for (const mark of marks) timing.mark(mark);
    return timing.summary({ toolId: "claude", protocol, session: "resume", result: "failed", resultUnknown });
  };
  assert.equal(typeof run(["written", "output"], 1).ms.firstOutput, "number");
  assert.equal(typeof run(["written", "output", "inserted"], 2).ms.firstOutput, "number");
  assert.equal(run(["output", "written", "output"], 1).ms.firstOutput, null);
  assert.equal(run(["written", "output"], 2).ms.firstOutput, null);
  assert.equal(run(["written", "output"], 1, true).ms.firstOutput, null);
  assert.equal(run(["prepared"], 1).ms.launch, null);
});
