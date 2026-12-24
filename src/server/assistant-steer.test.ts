import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { assistantProjectId } from "../assistant-id.ts";
import { createApp, type ServiceConfig } from "./main.ts";

// Keep the ordinary turn active while the test changes its directory and sends
// corrections through the actual service and ACP adapter.
const agent = String.raw`
  import { appendFileSync, existsSync } from "node:fs";
  import { createInterface } from "node:readline";
  import { setTimeout as delay } from "node:timers/promises";
  const [wire, release, supportsAdditional] = process.argv.slice(1);
  let sessionId;
  const send = fields => console.log(JSON.stringify({ jsonrpc: "2.0", ...fields }));
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    const reply = result => send({ id, result });
    if (method === "initialize") {
      if (existsSync(release + ".hold-init")) {
        appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
        while (!existsSync(release + ".init")) await delay(10);
      }
      reply({ protocolVersion: 1, agentInfo: { name: "fixture", version: "1.0.0" },
        agentCapabilities: { sessionCapabilities: { resume: {}, list: {},
          ...(supportsAdditional === "yes" ? { additionalDirectories: {} } : {}) } },
        _meta: { steering: { supported: true } } });
    } else if (method === "session/list") {
      reply({ sessions: [{ sessionId: process.cwd(), cwd: process.cwd() }] });
    } else if (method === "session/new") {
      sessionId = params.cwd;
      reply({ sessionId });
    } else if (method === "session/resume") {
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      sessionId = params.sessionId;
      reply({});
    } else if (method === "session/prompt") {
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "执行中" },
      } } });
      if (params.prompt[0].text === "准备助理") {
        reply({ stopReason: "end_turn" });
      } else {
        const timer = setInterval(() => {
          if (!existsSync(release)) return;
          clearInterval(timer);
          reply({ stopReason: "end_turn" });
        }, 20);
      }
    } else if (method === "_session/steering") {
      appendFileSync(wire, JSON.stringify({ method, params }) + "\n");
      if (params.prompt[0].text.includes("自动续排")) {
        while (!existsSync(release + ".steer")) await delay(10);
        reply({ outcome: "promptRequired" });
      } else reply({ outcome: "injected" });
    }
  }
`;

async function fixture(t: TestContext, { supportsAdditional = true, configureAdditional = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-assistant-steer-")));
  const assistant = join(root, "assistant");
  const ordinary = join(root, "ordinary");
  const additional = join(root, "additional");
  const wire = join(root, "wire.jsonl");
  const release = join(root, "release");
  await mkdir(ordinary);
  await mkdir(additional);
  const config: ServiceConfig = {
    port: 0, timeoutMs: 5000, databasePath: join(root, "main.sqlite"), pushNotifications: false,
    projects: [{ id: "ordinary", name: "普通项目", cwd: ordinary, additionalDirectories: configureAdditional ? [additional] : [] }],
    memory: { enabled: false },
    tools: [{ id: "one", name: "one", acpVersion: 1, command: process.execPath,
      args: ["--input-type=module", "-e", agent, wire, release, supportsAdditional ? "yes" : "no"] }],
  };
  let app = createApp(config, { assistantCwd: assistant });
  t.after(async () => {
    await writeFile(release, "");
    await writeFile(release + ".steer", "");
    await writeFile(release + ".init", "");
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  let host = await app.listen({ host: "127.0.0.1", port: 0 });
  async function restart(additionalDirectories?: string[]) {
    await app.close();
    if (additionalDirectories) config.projects[0].additionalDirectories = additionalDirectories;
    app = createApp(config, { assistantCwd: assistant });
    host = await app.listen({ host: "127.0.0.1", port: 0 });
  }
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
  const steers = async () => (await requests()).filter(request => request.method === "_session/steering")
    .map(request => request.params.prompt[0].text);
  async function until(predicate: () => Promise<boolean>, message: string) {
    for (let attempt = 0; attempt < 300; attempt++) {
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
  const steerPath = `/api/assignments/${task.assignmentId}/steer`;
  await until(async () => (await requests()).some(request => request.method === "session/prompt" &&
    request.params.sessionId === ordinary), "普通任务未启动");
  return { assistant, ordinary, additional, release, post, assignments, requests, steers, until, task, steerPath, restart };
}

for (const path of ["primary", "additional"] as const) {
  test(`普通项目${path === "primary" ? "主目录" : "附加目录"}在执行中换向助理后拒绝新纠偏，保留已受理回执`, async t => {
    const { assistant, ordinary, additional, release, post, assignments, steers, until, task, steerPath } = await fixture(t);
    const initial = { instruction: "正常纠偏" };
    const key = randomUUID();
    const accepted = await post(steerPath, initial, key);
    assert.equal(accepted.status, 200);
    const receipt = await accepted.json();
    assert.equal(receipt.outcome, "injected");
    assert.deepEqual(await steers(), [initial.instruction]);

    const replaced = path === "primary" ? ordinary : additional;
    const saved = replaced + ".saved";
    await rename(replaced, saved);
    await symlink(assistant, replaced, "junction");
    assert.equal(await realpath(replaced), assistant);
    const conflicting = await post("/api/tasks", { projectId: "ordinary", toolId: "one", instruction: "另一个任务" });
    assert.equal(conflicting.status, 400);
    assert.equal((await conflicting.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    const replay = await post(steerPath, initial, key);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), receipt);
    const rejected = await post(steerPath, { instruction: "换向后纠偏" });
    const rejectedBody = await rejected.json();
    assert.deepEqual(await steers(), [initial.instruction], "目录冲突时不得发送新的纠偏请求");
    assert.equal(rejected.status, 409, JSON.stringify(rejectedBody));
    assert.equal(rejectedBody.errorCode, "STEER_FAILED");
    assert.match(rejectedBody.error, /目录/);
    assert.equal((await assignments(task.taskId)).length, 1, "不得排队补发");

    await unlink(replaced);
    await rename(saved, replaced);
    const restored = await post(steerPath, { instruction: "恢复后正常纠偏" });
    assert.equal(restored.status, 200, await restored.text());
    assert.deepEqual(await steers(), [initial.instruction, "恢复后正常纠偏"]);
    await writeFile(release, "");
    await until(async () => (await assignments(task.taskId))[0]?.state === "succeeded", "普通任务未完成");
  });
}

for (const path of ["primary", "additional"] as const) {
  test(`普通项目${path === "primary" ? "主目录" : "附加目录"}在纠偏等待期间被替换时禁止自动续排`, async t => {
    const { ordinary, additional, release, post, assignments, steers, until, task, steerPath } = await fixture(t);
    const replaced = path === "primary" ? ordinary : additional;
    const saved = replaced + ".saved";
    const instruction = { instruction: "等待自动续排" };
    const key = randomUUID();
    const pending = post(steerPath, instruction, key);
    await until(async () => (await steers()).includes(instruction.instruction), "工具尚未收到纠偏");
    await rename(replaced, saved);
    await mkdir(replaced);
    await writeFile(release + ".steer", "");
    const rejected = await pending;
    assert.equal(rejected.status, 409, await rejected.text());
    assert.equal((await assignments(task.taskId)).length, 1, "禁止因纠偏创建续聊派发");

    const retry = await post(steerPath, instruction, key);
    assert.equal(retry.status, 409, await retry.text());
    assert.deepEqual(await steers(), [instruction.instruction], "重复请求不得重发纠偏");
    assert.equal((await assignments(task.taskId)).length, 1);

    await rm(replaced, { recursive: true });
    await rename(saved, replaced);
    const normal = { instruction: "正常自动续排" };
    const normalKey = randomUUID();
    const queued = await post(steerPath, normal, normalKey);
    assert.equal(queued.status, 202);
    const receipt = await queued.json();
    assert.equal(receipt.outcome, "queued");
    assert.equal((await assignments(task.taskId)).length, 2);
    await rename(replaced, saved);
    await mkdir(replaced);
    const replay = await post(steerPath, normal, normalKey);
    assert.equal(replay.status, 202);
    assert.deepEqual(await replay.json(), receipt);
    assert.deepEqual(await steers(), [instruction.instruction, normal.instruction]);
    assert.equal((await assignments(task.taskId)).length, 2);
    await rm(replaced, { recursive: true });
    await rename(saved, replaced);
    await writeFile(release, "");
    await until(async () => (await assignments(task.taskId))[1]?.state === "succeeded", "正常续排未完成");
  });
}

for (const path of ["primary", "additional"] as const) {
  for (const restartService of [false, true]) {
    test(`自动续排${restartService ? "重启后" : ""}不得进入排队期间重建的${path === "primary" ? "主目录" : "附加目录"}`, async t => {
      const { ordinary, additional, release, post, assignments, requests, until, task, steerPath, restart } = await fixture(t);
      const instruction = { instruction: "正常自动续排" };
      const key = randomUUID();
      await writeFile(release + ".steer", "");
      const queued = await post(steerPath, instruction, key);
      assert.equal(queued.status, 202);
      const receipt = await queued.json();
      assert.deepEqual((await assignments(task.taskId)).map(item => item.state), ["running", "queued"]);

      const replaced = path === "primary" ? ordinary : additional;
      await rename(replaced, replaced + ".saved");
      await mkdir(replaced);
      if (restartService) await restart();
      await writeFile(release, "");
      await until(async () => !["queued", "starting", "running"].includes((await assignments(task.taskId))[1]?.state), "续排未进入终态");
      const result = (await assignments(task.taskId))[1];
      assert.equal(result.state, "failed");
      assert.match(result.error, /目录/);
      const sent = await requests();
      assert.equal(sent.filter(request => request.method === "session/resume").length, 0);
      assert.equal(sent.filter(request => request.method === "session/prompt").length, 2,
        "只允许准备助理和原普通任务的正文");
      const replay = await post(steerPath, instruction, key);
      assert.equal(replay.status, 202);
      assert.deepEqual(await replay.json(), receipt);
      assert.equal((await assignments(task.taskId)).length, 2);
    });
  }
}

test("自动续排重启后原目录未变化时继续执行", async t => {
  const { release, post, assignments, requests, until, task, steerPath, restart } = await fixture(t);
  const instruction = { instruction: "正常自动续排" };
  await writeFile(release + ".steer", "");
  const queued = await post(steerPath, instruction);
  assert.equal(queued.status, 202);
  await restart();
  await writeFile(release, "");
  await until(async () => (await assignments(task.taskId))[1]?.state === "succeeded", "续排未完成");
  assert.equal((await requests()).filter(request => request.method === "session/resume").length, 1);
});

test("自动续排握手期间附加目录被重建时拒绝恢复会话", async t => {
  const { additional, release, post, assignments, requests, until, task, steerPath } = await fixture(t);
  await writeFile(release + ".steer", "");
  const queued = await post(steerPath, { instruction: "正常自动续排" });
  assert.equal(queued.status, 202);
  await writeFile(release + ".hold-init", "");
  await writeFile(release, "");
  await until(async () => (await requests()).some(request => request.method === "initialize"), "未进入续排握手");
  await rename(additional, additional + ".saved");
  await mkdir(additional);
  await writeFile(release + ".init", "");
  await until(async () => (await assignments(task.taskId))[1]?.state === "failed", "续排未失败");
  assert.match((await assignments(task.taskId))[1].error, /目录/);
  const sent = await requests();
  assert.equal(sent.filter(request => request.method === "session/resume").length, 0);
  assert.equal(sent.filter(request => request.method === "session/prompt").length, 2);
});

test("自动续排不得获得原会话未授权的新附加目录", async t => {
  const { additional, release, post, assignments, requests, until, task, steerPath, restart } =
    await fixture(t, { configureAdditional: false });
  await writeFile(release + ".steer", "");
  const queued = await post(steerPath, { instruction: "正常自动续排" });
  assert.equal(queued.status, 202);
  await restart([additional]);
  await writeFile(release, "");
  await until(async () => (await assignments(task.taskId))[1]?.state === "failed", "续排未拒绝新授权");
  assert.match((await assignments(task.taskId))[1].error, /目录/);
  const sent = await requests();
  assert.equal(sent.filter(request => request.method === "session/resume").length, 0);
  assert.equal(sent.filter(request => request.method === "session/prompt").length, 2);
});

test("不支持附加目录的工具自动续排只绑定实际使用的主目录", async t => {
  const { additional, release, post, assignments, requests, until, task, steerPath } =
    await fixture(t, { supportsAdditional: false });
  await writeFile(release + ".steer", "");
  const queued = await post(steerPath, { instruction: "正常自动续排" });
  assert.equal(queued.status, 202);
  await rename(additional, additional + ".saved");
  await mkdir(additional);
  await writeFile(release, "");
  await until(async () => (await assignments(task.taskId))[1]?.state === "succeeded", "续排未完成");
  const resumed = (await requests()).filter(request => request.method === "session/resume");
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].params.additionalDirectories, undefined);
});
