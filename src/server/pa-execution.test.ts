import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { assistantProjectId } from "../assistant-id.ts";
import { PaDispatch } from "./pa-dispatch.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createDispatchRuntime } from "./dispatch-runtime.ts";
import { createPaExecutionSnapshot, assertPaExecutionSnapshot } from "./pa-execution.ts";
import { ProjectCatalog } from "./project-management.ts";
import { createPushService } from "./push-service.ts";
import { Store } from "./store.ts";
import { runTool, readToolHandshake } from "../tools/adapter.ts";
import { configurePrivateEnvironmentKeys, filterPrivateEnvironment, processProbeEnvironment, toolEnvironment } from "../tools/tool-environment.ts";
import type { Tool } from "./service-config.ts";

const agent = `
  import { appendFileSync, symlinkSync, unlinkSync } from "node:fs";
  import { createInterface } from "node:readline";
  const [trace, scenario, alias, replacement] = process.argv.slice(1);
  appendFileSync(trace, JSON.stringify({ method: "spawn", environment: {
    pa: process.env.WINDROSE_PA_API_KEY, custom: process.env.FIXTURE_PA_PRIVATE,
    allowed: process.env.FIXTURE_TOOL_KEY,
  } }) + "\\n");
  const send = body => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
  const selectors = [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "native-default",
      options: ["native-default", "preferred", "new-preferred"].map(value => ({ value, name: value })) },
    { id: "reasoning_effort", name: "Reasoning", category: "thought_level", type: "select", currentValue: "low",
      options: ["low", "high"].map(value => ({ value, name: value })) },
  ];
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    appendFileSync(trace, JSON.stringify({ method, params }) + "\\n");
    const reply = result => send({ id, result });
    if (method === "initialize") {
      if (scenario === "replace") {
        unlinkSync(alias);
        symlinkSync(replacement, alias, "junction");
      }
      reply({ protocolVersion: 1, agentInfo: { name: "codex-acp" },
        agentCapabilities: scenario === "unsupported-additional" ? {} : { sessionCapabilities: { additionalDirectories: {} } } });
    } else if (method === "session/new") {
      reply({ sessionId: "fixture", configOptions: selectors,
        modes: scenario === "unknown-mode" ? undefined : {
          currentModeId: scenario === "legacy-switch" ? "read-only" : "workspace-write",
          availableModes: [{ id: "workspace-write", name: "Workspace" }, { id: "read-only", name: "Read" }],
        } });
    } else if (method === "session/set_config_option") {
      selectors.find(option => option.id === params.configId).currentValue = params.value;
      reply({ configOptions: selectors });
    } else if (method === "session/prompt") {
      if (scenario === "lost") process.exit(9);
      send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "verified" } } } });
      reply({ stopReason: "end_turn" });
    } else if (method === "session/close") reply({});
  }`;

function fixture(t: TestContext, scenario: string, additional = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-exec-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const original = join(root, "original");
  const replacement = join(root, "replacement");
  const alias = join(root, "alias");
  const trace = join(root, "wire");
  for (const path of [cwd, original, replacement]) mkdirSync(path);
  symlinkSync(original, alias, "junction");
  const database = scenario === "restart" ? join(root,"state.sqlite") : ":memory:";
  const store = new Store(database, false);
  t.after(() => store.close());
  const configured = { id: "project", name: "Project", cwd, ...(additional ? { additionalDirectories: [alias] } : {}) };
  const projects = new ProjectCatalog([configured], store, process.platform, {
    cwd: join(root, "assistant"), memoryRoot: join(root, "memory"), privatePaths: [],
  });
  const tool: Tool = { id: "codex", name: "Codex fixture", command: process.execPath,
    acpVersion: scenario === "fallback" ? "auto" : 1,
    args: ["--input-type=module", "-e", agent, trace, scenario, alias, replacement],
    defaultMode: "workspace-write",
    env: { WINDROSE_PA_API_KEY: "marker", FIXTURE_PA_PRIVATE: "custom-marker", FIXTURE_TOOL_KEY: "available" },
  };
  const input = { workstationUuid: store.memoryIdentity().workstationUuid, project: projects.requireActive(configured.id),
    tool, approvalEnabled: false };
  const snapshot = createPaExecutionSnapshot(input);
  const enqueue = () => store.command("local", "fixture", "pa", {}, () => {
    const result = store.createTask(configured.id, tool.id, "task");
    store.markPaAssignment(result.assignmentId, "action", snapshot);
    return { status: 201, body: result };
  }).body as { assignmentId: string; taskId: string };
  const wire = () => existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const run = async (validatePaAssignment = (_id: string, actionId: string) => assert.equal(actionId, "action"),
    storeOverride = store, catalog = projects) => {
    const errors: unknown[] = [];
    const runtime = createDispatchRuntime({
      store:storeOverride, projects:catalog,
      push: createPushService(storeOverride.push, undefined, async () => assert.fail("push disabled")),
      config: { tools: [tool], timeoutMs: 4_000, memory: { enabled: false } },
      execute: runTool, log: { warn() {} }, approvalEnabled: false,
      isClosing: () => false, isRemoteClosing: () => false, notifyTaskEvent() {},
      stopAfterStorageFailure: error => errors.push(error), validatePaAssignment,
    });
    runtime.schedule();
    await runtime.waitForIdle();
    assert.deepEqual(errors, []);
  };
  return { input, snapshot, store, tool, enqueue, run, wire, cwd, projects, configured, database, alias };
}

test("PA 模式或目录范围在确认后变化，禁止启动", async t => {
  const f = fixture(t, "normal");
  const { taskId } = f.enqueue();
  f.tool.defaultMode = "read-only";
  await f.run();
  assert.deepEqual(f.wire(), []);
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "failed");
  assert.throws(() => assertPaExecutionSnapshot(f.snapshot, f.input), /授权/);
  assert.throws(() => createPaExecutionSnapshot({ ...f.input, strictReadOnly: true }), /严格只读/);
});

for (const scenario of ["replace", "unsupported-additional", "unknown-mode", "legacy-switch"] as const) {
  test(`PA 工具 ${scenario} 在握手后不可核实范围或权限时无任务指令`, async t => {
    const f = fixture(t, scenario, scenario === "replace" || scenario === "unsupported-additional");
    const { taskId } = f.enqueue();
    await f.run();
    const methods = f.wire().map(event => event.method);
    assert.ok(methods.includes("initialize"));
    assert.ok(!methods.includes("session/prompt"));
    assert.equal(f.store.taskDetail(taskId).assignments[0].state, "failed");
  });
}

test("合法 PA 指令发送一次，私有模型凭据从启动和探测环境过滤", async t => {
  configurePrivateEnvironmentKeys(["FIXTURE_PA_PRIVATE"]);
  const f = fixture(t, "normal");
  const { taskId } = f.enqueue();
  await f.run();
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "succeeded");
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 1);
  await readToolHandshake(f.tool, { cwd: f.cwd, workspace: f.projects.toolWorkspace(f.configured.id), timeoutMs: 4_000 });
  const launches = f.wire().filter(event => event.method === "spawn");
  assert.equal(launches.length, 2);
  for (const launch of launches) assert.deepEqual(launch.environment, { allowed: "available" });
  assert.deepEqual(filterPrivateEnvironment({ windrose_pa_api_key: "marker", fixture_pa_private: "marker", allowed: "ok" }, [], "win32"), { allowed: "ok" });
  assert.equal(toolEnvironment(f.tool).FIXTURE_TOOL_KEY, "available");
  assert.equal(processProbeEnvironment().FIXTURE_PA_PRIVATE, undefined);
});

test("PA 队列领取拒绝授权已撤销项后，普通派发仍能领取", t => {
  const f = fixture(t, "normal");
  const { taskId } = f.enqueue();
  const ordinary = f.store.createTask(f.configured.id, f.tool.id, "ordinary");
  const claimed = f.store.claim(false, () => { throw new Error("revoked"); });
  assert.equal(claimed?.assignmentId, ordinary.assignmentId);
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "failed");
  assert.deepEqual(f.wire(), []);
});


test("PA 协议回退时再次核验授权，撤回后不启动第二个进程", async t => {
  const f = fixture(t, "fallback");
  const { taskId } = f.enqueue();
  await f.run(() => {
    if (f.wire().some(event => event.method === "initialize")) throw new Error("revoked");
  });
  assert.equal(f.wire().filter(event => event.method === "spawn").length, 1);
  assert.ok(!f.wire().some(event => event.method === "session/prompt"));
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "failed");
});

test("PA 协议回退正常时两次启动但只发送一次指令", async t => {
  const f = fixture(t, "fallback");
  const { taskId } = f.enqueue();
  await f.run();
  assert.equal(f.wire().filter(event => event.method === "spawn").length, 2);
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length, 1);
  assert.equal(f.store.taskDetail(taskId).assignments[0].state, "succeeded");
});

test("传输队列实际写指令前撤回授权，不向工具发送正文", async t => {
  const f = fixture(t, "normal");
  let writeChecked = false;
  await assert.rejects(runTool(f.tool, {
    cwd: f.cwd, workspace: f.projects.toolWorkspace(f.configured.id), timeoutMs: 4_000, prompt: "do not send",
    beforePromptWrite() { writeChecked = true; throw new Error("revoked"); },
  }));
  assert.ok(writeChecked);
  assert.ok(!f.wire().some(event => event.method === "session/prompt"));
});


for (const kind of ["project", "assistant"] as const) {
  test(`PA ${kind} 的默认模型及推理强度冻结到草稿、确认和实际 ACP 设置`, async t => {
    const f = fixture(t, "preferences");
    const projectId = kind === "assistant" ? assistantProjectId : f.configured.id;
    f.store.saveToolPreferences(projectId, f.tool.id, { modelId: "preferred", reasoningEffort: "low" });
    const pa = new PaDispatch({
      store: f.store, projects: f.projects,
      config: { port: 0, databasePath: ":memory:", timeoutMs: 4_000, projects: [f.configured], tools: [f.tool] },
      requireTool: () => f.tool, approvalEnabled: () => false, schedule: () => {},
    }, "fixture");
    const mandateId = randomUUID(), scope = randomUUID();
    pa.run("INSERT INTO pa_mandates(id,title,scope) VALUES(?,?,?)", mandateId, "测试", scope);
    const grant = pa.grant(scope, "input");
    const input = pa.event(scope, mandateId, "input", "task", {}, grant);
    pa.source(scope, grant, input, input, "1");
    const draft = (revision: number) => pa.draft(pa.mandate(mandateId, revision), input, {
      kind, projectId, tool: f.tool.id, instruction: "task", resultGrant: "full",
    });
    const confirm = (action: { actionId: string; digest: string }) => f.store.command("owner", randomUUID(), "confirm", action, () => ({
      status: 200, body: pa.action(action.actionId, { revision: 1, digest: action.digest, decision: "confirm" }, false),
    })).body as { taskId: string; assignmentId: string };
    const first = draft(1);
    const preview = JSON.parse(pa.get("SELECT snapshot FROM pa_actions WHERE id=?", first.actionId)!.snapshot);
    assert.equal(preview.modelId, "preferred");
    assert.equal(preview.reasoningEffort, "low");

    f.store.saveToolPreferences(projectId, f.tool.id, { modelId: "new-preferred", reasoningEffort: "low" });
    assert.throws(() => confirm(first), /执行设置变化/);
    assert.equal(pa.all("SELECT id FROM assignments").length, 0);
    const changedModel = draft(1);
    f.store.saveToolPreferences(projectId, f.tool.id, { modelId: "new-preferred", reasoningEffort: "high" });
    assert.throws(() => confirm(changedModel), /执行设置变化/);
    assert.equal(pa.all("SELECT id FROM assignments").length, 0);

    const next = draft(1);
    const { taskId, assignmentId } = confirm(next);
    assert.equal(f.store.assignmentSettings(assignmentId)?.modelId, "new-preferred");
    assert.equal(f.store.assignmentSettings(assignmentId)?.reasoningEffort, "high");
    assert.equal(f.store.paAssignment(assignmentId)?.snapshot.modelId, "new-preferred");
    assert.equal(f.store.paAssignment(assignmentId)?.snapshot.reasoningEffort, "high");

    // Later tool preference changes do not change a confirmed dispatch's frozen options.
    f.store.saveToolPreferences(projectId, f.tool.id, { modelId: "preferred", reasoningEffort: "low" });
    await f.run((assignment, action) => pa.validateAssignment(assignment, action));
    const execution = f.store.taskDetail(taskId).assignments[0];
    assert.equal(execution.state, "succeeded", execution.error ?? undefined);
    const writes = f.wire().filter(entry => entry.method === "session/set_config_option");
    assert.ok(writes.some(entry => entry.params.configId === "model" && entry.params.value === "new-preferred"));
    assert.ok(writes.some(entry => entry.params.configId === "reasoning_effort" && entry.params.value === "high"));
    assert.ok(!writes.some(entry => entry.params.configId === "model" && entry.params.value === "preferred"));
    assert.equal(f.wire().filter(entry => entry.method === "session/prompt").length, 1);
  });
}

test("A10 重启读取已确认的空附加目录，配置新增可写路径时零启动", async t => {
  const f = fixture(t, "restart");
  const {taskId} = f.enqueue();
  const restored = new Store(f.database, false);
  t.after(()=>restored.close());
  const changed = new ProjectCatalog([{...f.configured,additionalDirectories:[f.alias]}],restored);
  await f.run(undefined,restored,changed);
  assert.deepEqual(f.wire(),[]);
  assert.equal(restored.taskDetail(taskId).assignments[0].state,"failed");
});

test("A6 ACP 收到指令后断开，结果未知不自动重新发送", async t => {
  const f = fixture(t, "lost");
  const {taskId} = f.enqueue();
  await f.run();
  await f.run();
  assert.equal(f.wire().filter(event => event.method === "session/prompt").length,1);
  const [assignment] = f.store.taskDetail(taskId).assignments;
  assert.ok(["failed","needs_check","interrupted"].includes(assignment.state));
  assert.ok(!assignment.result);
});
