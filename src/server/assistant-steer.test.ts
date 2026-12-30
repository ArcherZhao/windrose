import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { enqueueAppend, eventSnapshot } from "./main.test-fixture.ts";
import { assistantProjectId } from "../assistant-id.ts";
import { createApp, type ServiceConfig } from "./main.ts";
import { runTool } from "../tools/adapter.ts";

// Keep the ordinary turn active while the test changes its directory and sends
// corrections through the actual service and ACP adapter.
const agent = String.raw`
  import { appendFileSync, existsSync, writeFileSync } from "node:fs";
  import { createInterface } from "node:readline";
  import { setTimeout as delay } from "node:timers/promises";
  const [wire, release, mode] = process.argv.slice(1);
  let sessionId, count = 0;
  const send = fields => console.log(JSON.stringify({ jsonrpc: "2.0", ...fields }));
  const update = update => send({ method: "session/update", params: { sessionId, update } });
  const state = (state, stopReason, background) => update({ sessionUpdate: "state_update", state, stopReason, background });
  const message = (messageId, text) => update({ sessionUpdate: "agent_message", messageId, content: [{ type:"text", text }] });
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = result => send({ id, result });
    if (method === "initialize") {
      reply({ protocolVersion: 2, info: mode.startsWith("codex-")
        ? { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }
        : { name: "@agentclientprotocol/claude-agent-acp", version: "0.119.2" },
        capabilities: { session: { additionalDirectories: {} } } });
    } else if (method === "session/new") {
      sessionId = params.cwd;
      reply({ sessionId });
    } else if (method === "session/list") {
      reply({ sessions: [{ sessionId: process.cwd(), cwd: process.cwd() }] });
    } else if (method === "session/resume") {
      sessionId = params.sessionId;
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      state("idle");
      reply({});
    } else if (method === "session/prompt") {
      const messageId = "user-" + ++count;
      const echo = () => update({ sessionUpdate: "user_message", messageId, content: params.prompt });
      if (params.prompt[0].text === "验证同会话续聊") {
        echo();
        reply({ messageId });
        state("running");
        message("c", "续聊答复");
        state("idle", "end_turn");
      } else if (count === 1) {
        echo();
        reply({ messageId });
        state("running");
        message("a", "主答复");
        if (params.prompt[0].text === "准备助理") state("idle", "end_turn");
        else if (mode === "ordinary") {
          const timer = setInterval(() => {
            if (!existsSync(release)) return;
            clearInterval(timer);
            state("idle", "end_turn");
          }, 20);
        }
      } else if (mode === "codex-next-unrecorded") {
        const background = [{ type: "tool_call", toolCallId: "work" }];
        state("idle", "end_turn", background);
        state("running", undefined, background);
        send({ id, error: { code: -32603, message: "new turn failed before recording" } });
        state("idle", "error", background);
        while (!existsSync(release)) await delay(20);
        writeFileSync(release + ".completed", "");
        message("background", "后台完成");
        state("idle", undefined, []);
      } else if (mode.startsWith("codex-")) {
        const idleFirst = mode !== "codex-before";
        if (idleFirst) state("idle", "end_turn");
        if (mode === "codex-malformed") reply({});
        else send({ id, error: { code: -32603, message: "unrecorded" } });
        if (!idleFirst) state("idle", "end_turn");
        // Leave the transport open. The host must settle without waiting for EOF.
      } else if (mode === "cross") {
        state("idle", "end_turn");
        // Deliver the main answer before echoing the pending append.
        await delay(300);
        echo();
        state("running");
        message("b", "后续答复");
        state("idle", "end_turn");
        await delay(50);
        reply({ messageId });
      } else if (mode === "ordinary" && params.prompt[0].text === "明确拒绝的补充" && count === 2) {
        send({ id, error: { code: -32603, message: "discarded", data: { lifecycle: "discarded" } } });
      } else {
        reply({ messageId });
        echo();
      }
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
    } else if (method === "_session/steering") throw Error("manual append used extension");
    else reply({});
  }
`;

async function fixture(t: TestContext, mode = "ordinary") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-steer-")));
  const assistant = join(root, "assistant");
  const ordinary = join(root, "ordinary");
  const additional = join(root, "additional");
  const wire = join(root, "wire.jsonl");
  const release = join(root, "release");
  await mkdir(ordinary);
  await mkdir(additional);
  const config: ServiceConfig = {
    port: 0, timeoutMs: 15000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: [{ id: "ordinary", name: "普通项目", cwd: ordinary, additionalDirectories: [additional] }],
    memory: { enabled: false },
    tools: [{ id: "one", name: "one", acpVersion: 2, command: process.execPath,
      args: ["--input-type=module", "-e", agent, wire, release, mode] }],
  };
  const startup: string[] = [];
  const app = createApp(config, { assistantCwd: assistant, execute: (tool, options) => runTool(tool, {
    ...options,
    onAppendSupported() { startup.push("append"); options.onAppendSupported?.(); },
    onStage(stage) { startup.push(stage); options.onStage?.(stage); },
  }) });
  t.after(async () => {
    await writeFile(release, "");
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  const post = (url: string, body: object, key = randomUUID()) => fetch(host + url, {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  const assignments = async (taskId: string) => {
    const response = await fetch(host + "/api/tasks/" + taskId);
    assert.equal(response.status, 200);
    return (await response.json()).assignments;
  };
  const requests = async () => (await readFile(wire, "utf8").catch(() => "")).split("\n")
    .filter(Boolean).map(line => JSON.parse(line));
  const steers = async () => (await requests()).filter(request => request.method === "session/prompt").slice(2)
    .map(request => request.params.prompt[0].text);
  async function until(predicate: () => Promise<boolean>, message: string) {
    for (let attempt = 0; attempt < 900; attempt++) {
      if (await predicate()) return;
      await delay(20);
    }
    assert.fail(message);
  }
  const prepare = await post("/api/tasks", {
    projectId: assistantProjectId, kind: "assistant", toolId: "one", instruction: "准备助理",
  });
  assert.equal(prepare.status, 201);
  const first = await prepare.json();
  await until(async () => (await assignments(first.taskId))[0]?.state === "succeeded", "未准备助理目录");
  const create = await post("/api/tasks", { projectId: "ordinary", toolId: "one", instruction: "普通任务" });
  assert.equal(create.status, 201);
  const task = await create.json();
  const enqueue = (instruction: string) => enqueueAppend(post, task, instruction);
  await until(async () => (await requests()).some(request => request.method === "session/prompt" &&
    request.params.sessionId === ordinary), "普通任务未启动");
  const get = async (path: string) => (await fetch(host + path)).json();
  const receiptFor = async (key: string) => {
    const path = "/api/commands/" + key;
    await until(async () => (await get(path)).outcome !== "pending", "未结算补充");
    return get(path);
  };
  await until(async () => (await eventSnapshot(host, task.taskId)).liveAssignments[0]?.canSteer, "补充入口未开启");
  // Clients wait for startup to end, so support has to be known before the running stage.
  assert.deepEqual(startup.slice(startup.lastIndexOf("creating_session")).slice(0, 3), ["creating_session", "append", "running"]);
  return { assistant, ordinary, additional, release, post, assignments, requests, steers, until, task, enqueue, receiptFor, get };
}

test("交给当前轮的排队消息拒绝后仍可取消，接受后仅向工具发送一次", async t => {
  const { release, task, enqueue, post, assignments, steers, until, receiptFor, get } = await fixture(t);
  const bootstrap = await get("/api/bootstrap");
  const input = { runningAssignmentId: task.assignmentId };
  const appendPath = (id: string) => `/api/assignments/${id}/append`;
  const { queuedAssignmentId: rejected } = await enqueue("明确拒绝的补充");
  assert.equal((await assignments(task.taskId)).find(item => item.assignmentId === rejected)?.state, "queued");
  const rejectedKey = randomUUID();
  const rejectedAppend = await post(appendPath(rejected), input, rejectedKey);
  assert.equal(rejectedAppend.status, 202, await rejectedAppend.text());
  assert.equal((await receiptFor(rejectedKey)).outcome, "rejected");
  assert.equal((await assignments(task.taskId)).find(item => item.assignmentId === rejected)?.state, "queued");
  assert.equal((await post(`/api/assignments/${rejected}/cancel`, {})).status, 200);

  const instruction = "从队列立即追加";
  const { queuedAssignmentId: queued } = await enqueue(instruction);
  const key = randomUUID();
  const bound = `/api/workstations/${bootstrap.workstationUuid}${appendPath(queued)}`;
  const append = await post(bound, input, key);
  assert.equal(append.status, 202, await append.clone().text());
  assert.deepEqual(await append.json(), {
    outcome: "pending", taskId: task.taskId, assignmentId: task.assignmentId, queuedAssignmentId: queued,
  });
  const receipt = await receiptFor(key);
  assert.equal(receipt.outcome, "accepted");
  assert.deepEqual(await (await post(appendPath(queued), input, key)).json(), receipt);
  assert.equal((await post(appendPath(queued), input)).status, 409);
  assert.equal((await post(`/api/assignments/${queued}/cancel`, {})).status, 409);
  assert.equal((await assignments(task.taskId)).some(item => item.assignmentId === queued), false);
  await writeFile(release, "");
  await until(async () => (await assignments(task.taskId))[0]?.state === "succeeded", "主答复未交付");
  assert.deepEqual(await steers(), ["明确拒绝的补充", instruction]);
});

for (const path of ["primary", "additional"] as const) {
  test(`普通项目${path === "primary" ? "主目录" : "附加目录"}在执行中换向助理后拒绝新纠偏，保留已受理回执`, async t => {
    const { assistant, ordinary, additional, release, post, assignments, steers, until, task, enqueue, receiptFor } = await fixture(t);
    const instruction = "正常纠偏";
    const initial = await enqueue(instruction);
    const next = await enqueue("目录恢复后追加");
    const key = randomUUID();
    const accepted = await post(initial.url, initial.input, key);
    assert.equal(accepted.status, 202);
    const receipt = await receiptFor(key);
    assert.equal(receipt.outcome, "accepted");
    assert.deepEqual(await steers(), [instruction]);

    const replaced = path === "primary" ? ordinary : additional;
    const saved = replaced + ".saved";
    await rename(replaced, saved);
    await symlink(assistant, replaced, "junction");
    assert.equal(await realpath(replaced), assistant);
    const conflicting = await post("/api/tasks", { projectId: "ordinary", toolId: "one", instruction: "另一个任务" });
    assert.equal(conflicting.status, 400);
    assert.equal((await conflicting.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    const replay = await post(initial.url, initial.input, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), receipt);
    const rejected = await post(next.url, next.input);
    const rejectedBody = await rejected.json();
    assert.deepEqual(await steers(), [instruction], "目录冲突时不得发送新的纠偏请求");
    assert.equal(rejected.status, 409, JSON.stringify(rejectedBody));
    assert.equal(rejectedBody.errorCode, "STEER_FAILED");
    assert.match(rejectedBody.error, /目录/);
    assert.equal((await assignments(task.taskId)).find(item => item.assignmentId === next.queuedAssignmentId)?.state, "queued");

    await unlink(replaced);
    await rename(saved, replaced);
    const restoreKey = randomUUID();
    const restored = await post(next.url, next.input, restoreKey);
    assert.equal(restored.status, 202, await restored.text());
    assert.equal((await receiptFor(restoreKey)).outcome, "accepted");
    assert.deepEqual(await steers(), [instruction, "目录恢复后追加"]);
    await writeFile(release, "");
    await until(async () => (await assignments(task.taskId))[0]?.state === "succeeded", "普通任务未完成");
  });
}

test("ACP v2 主轮先结束，补充回执晚于后续轮结束，答复和指令均只保存一次", async t => {
  const { task, enqueue, post, receiptFor, until, assignments, requests, get } = await fixture(t, "cross");
  const key = randomUUID();
  const { url, input } = await enqueue("继续处理");
  const res = await post(url, input, key);
  assert.equal(res.status, 202);
  assert.equal((await receiptFor(key)).outcome, "accepted");
  await until(async () => (await assignments(task.taskId))[0].state === "succeeded", "会话未正常收尾");
  const rows = await assignments(task.taskId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].result.text, "主答复");
  assert.equal(rows[0].processFeedback.appendUncertain, undefined);
  assert.deepEqual(rows[0].processFeedback.subagents.map(child => child.text), ["后续答复"]);
  const { parts } = await get(`/api/tasks/${task.taskId}/assignments/${task.assignmentId}/process-parts`);
  assert.deepEqual(parts.filter(part => part.type === "data-steer").map(part => part.data.text), ["继续处理"]);
  const calls = (await requests()).slice(1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.sessionId, calls[1].params.sessionId);
  assert.notEqual(calls[0].params.idempotencyKey, calls[1].params.idempotencyKey);
});

for (const mode of ["codex-before", "codex-after", "codex-malformed"]) {
  test(`补充终结响应不明确时释放会话，主答复不记为后台超时：${mode}`, async t => {
    const { task, enqueue, post, receiptFor, until, assignments, steers } = await fixture(t, mode);
    const key = randomUUID();
    const instruction = "不要重发";
    const { url, input } = await enqueue(instruction);
    assert.equal((await post(url, input, key)).status, 202);
    const receipt = await receiptFor(key);
    assert.equal(receipt.outcome, "unknown");
    await until(async () => (await assignments(task.taskId))[0].state === "succeeded", "补充未释放会话");
    const [row] = await assignments(task.taskId);
    assert.equal(row.result.text, "主答复");
    assert.equal(row.processFeedback.appendUncertain, true);
    assert.equal(row.processFeedback.background, undefined);
    assert.deepEqual(await (await post(url, input, key)).json(), receipt);
    assert.deepEqual(await steers(), [instruction]);
  });
}


test("Codex 补充另起一轮但未记录即失败，后台工作结束后同会话可续聊", async t => {
  const { task, ordinary, release, enqueue, post, receiptFor, until, assignments, requests } =
    await fixture(t, "codex-next-unrecorded");
  const key = randomUUID();
  const instruction = "未记录的补充";
  const { url, input } = await enqueue(instruction);
  assert.equal((await post(url, input, key)).status, 202);
  const receipt = await receiptFor(key);
  assert.equal(receipt.outcome, "unknown");
  await until(async () => Boolean((await assignments(task.taskId))[0].result), "主答复未交付");
  // Hold past the normal 5 second grace period. A live background
  // operation must keep the session occupied.
  await delay(5200);
  assert.equal((await assignments(task.taskId))[0].state, "running");
  assert.equal((await requests()).filter(entry => entry.method === "session/resume").length, 0);
  await writeFile(release, "");
  await until(async () => (await assignments(task.taskId))[0].state === "succeeded", "后台结束后会话未释放");
  const continuation = await post(`/api/tasks/${task.taskId}/assignments`, {
    toolId: "one", instruction: "验证同会话续聊", resumeFromAssignmentId: task.assignmentId,
  });
  assert.equal(continuation.status, 201, await continuation.text());
  await until(async () => (await assignments(task.taskId))[1]?.state === "succeeded", "同会话未续聊");
  const [first, next] = await assignments(task.taskId);
  assert.equal(first.state, "succeeded");
  assert.equal(first.result.text, "主答复");
  assert.equal(first.processFeedback.appendUncertain, true);
  assert.equal(first.processFeedback.background, undefined);
  assert.ok(first.processFeedback.subagents.some(child => child.text === "后台完成"));
  assert.equal(next.result.text, "续聊答复");
  assert.equal(await readFile(release + ".completed", "utf8"), "");
  assert.deepEqual(await (await post(url, input, key)).json(), receipt);
  assert.deepEqual((await requests()).filter(entry => entry.method === "session/resume").map(entry => entry.params.sessionId), [ordinary]);
  assert.deepEqual((await requests()).filter(entry => entry.method === "session/prompt").slice(2)
    .map(entry => entry.params.prompt[0].text), [instruction, "验证同会话续聊"]);
});
