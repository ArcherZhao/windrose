import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createECDH, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { utimesSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { createServer, get, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { connect as connectTls } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { composerSettingsMediaType, instructionPartsMediaType } from "../instruction-parts.ts";
import { corruptMemoryIndexBaseWithWal } from "../memory/index-db.test-fixture.ts";
import { loadRemoteCertificate, loadRemoteConfig, remoteHealthProof } from "../remote-config.ts";
import { inputImageByteLimit } from "./input-image.ts";
import { createApp, loadConfig, type ServiceConfig } from "./main.ts";
import { registerRemotePairing } from "./routes/remote-pairing.ts";
import { Store } from "./store.ts";
import { ToolAbortError, UnconfirmedExitError, type ToolOptions } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { pairingFingerprint, pairingRevocationFile } from "../../scripts/remote-runtime.ts";

const tools = ["one", "two"].map(id => ({ id, name: id, command: process.execPath, args: [], acpVersion: 1 as const }));
const tlsTestName = "windrose-workstation.internal";
const openssl = promisify(execFile).bind(undefined, "openssl");

async function tlsFixture(directory: string, name = tlsTestName, expired = false, edit?: (template: string) => string) {
  const location = await mkdtemp(join(directory, "tls-"));
  const certPath = join(location, "workstation.crt");
  const keyPath = join(location, "workstation.key");
  const template = fileURLToPath(new URL("../../deploy/workstation-tls.cnf", import.meta.url));
  let config = template;
  if (name !== tlsTestName || expired || edit) {
    config = join(location, "tls.cnf");
    let text = (await readFile(template, "utf8")).replaceAll(tlsTestName, name);
    if (edit) text = edit(text);
    if (expired) {
      text += `
[ca]
default_ca = signer
[signer]
database = index
serial = serial
new_certs_dir = .
default_md = sha256
policy = subject
x509_extensions = leaf
[subject]
commonName = supplied
`;
      await writeFile(join(location, "index"), "");
      await writeFile(join(location, "serial"), "01\n");
    }
    await writeFile(config, text);
  }
  const keyOptions = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", keyPath];
  if (!expired) {
    await openssl(["req", "-x509", ...keyOptions, "-days", "1", "-config", config, "-out", certPath]);
  } else {
    const requestPath = join(location, "workstation.csr");
    await openssl(["req", "-new", ...keyOptions, "-config", config, "-out", requestPath]);
    await openssl(["ca", "-selfsign", "-batch", "-notext", "-keyfile", keyPath, "-config", config,
      "-startdate", "200101000000Z", "-enddate", "200102000000Z", "-in", requestPath, "-out", certPath],
    { cwd: location });
  }
  await chmod(keyPath, 0o600);
  return { certPath, keyPath, cert: await readFile(certPath), key: await readFile(keyPath) };
}

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-workstation-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config: ServiceConfig = {
    port: 0, timeoutMs: 2000, databasePath: join(directory, "service.sqlite"),
    projects: [{ id: "test", name: "Test", cwd: directory }], tools, memory: { enabled: false },
  };
  return config;
}

function requests(host: string) {
  return (path: string, input?: object, key?: string, headers: Record<string, string> = {}) =>
    fetch(host + path, input ? {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key!, ...headers },
      body: JSON.stringify(input),
    } : { headers });
}

function remoteRequests(port: number, cert: Buffer, servername = tlsTestName) {
  return (path: string, input?: object, key?: string, headers: Record<string, string> = {}) => {
    const body = input && JSON.stringify(input);
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest({
        hostname: "127.0.0.1", port, path, ca: cert, servername, agent: false,
        method: body ? "POST" : "GET",
        headers: body ? {
          "Content-Type": "application/json", "Idempotency-Key": key!, "Content-Length": Buffer.byteLength(body), ...headers,
        } : headers,
        signal: AbortSignal.timeout(4000),
      }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.once("error", reject);
        response.once("end", () => resolve(new Response(Buffer.concat(chunks), {
          status: response.statusCode, headers: response.headers as Record<string, string>,
        })));
      });
      request.once("error", reject);
      request.end(body);
    });
  };
}

function liveText(entry: { parts?: { type: string; text?: string }[] } | undefined) {
  return (entry?.parts ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join("");
}

async function eventSnapshot(service: { host: string } | string, taskId: string, headers: Record<string, string> = {}) {
  const host = typeof service === "string" ? service : service.host;
  const response = await fetch(`${host}/api/tasks/${encodeURIComponent(taskId)}/events`, {
    headers: { Accept: "text/event-stream", ...headers },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`事件流在首帧快照前关闭: ${taskId}`);
      buffer += decoder.decode(value, { stream: true });
      for (const line of buffer.split("\n")) {
        if (!line.startsWith("data: ")) continue;
        const frame = JSON.parse(line.slice(6));
        if (frame.type === "snapshot") return frame;
      }
      const last = buffer.lastIndexOf("\n");
      if (last >= 0) buffer = buffer.slice(last + 1);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function openTaskEventStream(service: { host: string } | string, taskId: string, headers: Record<string, string> = {}) {
  const host = typeof service === "string" ? service : service.host;
  const response = await fetch(`${host}/api/tasks/${encodeURIComponent(taskId)}/events`, {
    headers: { Accept: "text/event-stream", ...headers },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const queue: unknown[] = [];
  let buffer = "";
  return {
    async nextSnapshot() {
      for (;;) {
        if (queue.length) return queue.shift() as ReturnType<typeof JSON.parse>;
        const { done, value } = await reader.read();
        assert.equal(done, false, "事件流意外关闭");
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === "snapshot") queue.push(frame);
        }
      }
    },
    async close() { await reader.cancel().catch(() => {}); },
  };
}

function remoteEventSnapshot(port: number, cert: Buffer, taskId: string, headers: Record<string, string> = {}, servername = tlsTestName) {
  return new Promise<ReturnType<typeof JSON.parse>>((resolve, reject) => {
    const req = httpsRequest({
      hostname: "127.0.0.1", port, path: `/api/tasks/${encodeURIComponent(taskId)}/events`,
      ca: cert, servername, agent: false, method: "GET",
      headers: { Accept: "text/event-stream", ...headers },
      signal: AbortSignal.timeout(5000),
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`remote events HTTP ${response.statusCode}`));
      }
      let buffer = "";
      let settled = false;
      response.on("data", chunk => {
        if (settled) return;
        buffer += chunk.toString("utf8");
        for (const line of buffer.split("\n")) {
          if (!line.startsWith("data: ")) continue;
          const frame = JSON.parse(line.slice(6));
          if (frame.type === "snapshot") {
            settled = true;
            req.destroy();
            resolve(frame);
            return;
          }
        }
        const last = buffer.lastIndexOf("\n");
        if (last >= 0) buffer = buffer.slice(last + 1);
      });
      response.once("error", err => { if (!settled) reject(err); });
      response.once("end", () => { if (!settled) reject(new Error("remote SSE ended before snapshot")); });
    });
    req.once("error", err => reject(err));
    req.end();
  });
}

async function launch(config: ServiceConfig, options?: Parameters<typeof createApp>[1]) {
  // Existing fixtures speak ACP v1. Tests exercising negotiation opt in explicitly.
  const app = createApp({ ...config, tools: config.tools.map(tool => ({ acpVersion: 1, ...tool })) }, options);
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    host,
    close: () => app.close(),
    request: requests(host),
  };
}

async function reservePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    }),
  };
}

async function readState(service: Pick<Awaited<ReturnType<typeof launch>>, "request">, task: string, index: number, state: string, attempts = 80) {
  let observed;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const response = await service.request(`/api/tasks/${task}`);
    assert.equal(response.status, 200);
    observed = (await response.json()).assignments[index];
    if (observed?.state === state) return observed;
    await delay(25);
  }
  assert.fail(`任务 ${task} 的派发 ${index} 未到达 ${state}，最后状态 ${observed?.state}，错误 ${observed?.error ?? "无"}`);
}

function setRecoveredExecutionFixture(db: DatabaseSync, assignmentId: string) {
  // The mock adapter did not spawn a process. Supply a managed PID which cannot exist on macOS or Linux.
  db.prepare("UPDATE assignments SET pid = 2147483647 WHERE id = ?").run(assignmentId);
  db.prepare(`INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, execution_token)
    VALUES (?, ?, ?) ON CONFLICT(assignment_id) DO UPDATE SET execution_token = excluded.execution_token`)
    .run(assignmentId, new Date().toISOString(), randomUUID());
}

test("任务标题可独立保存、检索和核对原回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => ({ text: "交付结果", sessionId: "title-session" }) });
  t.after(() => service.close());
  const objective = "保持原始派发目标";
  const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: objective }, "title-create");
  assert.equal(created.status, 201);
  const { taskId } = await created.json();
  await readState(service, taskId, 0, "succeeded");
  const path = `/api/tasks/${taskId}`;
  const detail = async () => (await service.request(path)).json();
  const original = await detail();
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.taskTitleEditing, true);
  assert.equal(bootstrap.capabilities.sessionMove, true);
  assert.equal(original.title, null);

  const titlePath = path + "/title";
  const bound = `/api/workstations/${bootstrap.workstationUuid}${titlePath}`;
  const input = { title: "  可以检索的标题  ", expectedTitle: null };
  assert.equal((await service.request(titlePath, input, "unbound-title")).status, 400);
  const wrongTarget = await service.request(
    bound.replace(bootstrap.workstationUuid, "99999999-9999-4999-8999-999999999999"), input, "wrong-title-target");
  assert.equal(wrongTarget.status, 409);
  assert.equal((await wrongTarget.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
  assert.equal((await service.request(bound, { ...input, title: "一行\n两行" }, "multi-line-title")).status, 400);
  const saved = await service.request(bound, input, "rename-title");
  assert.equal(saved.status, 200);
  const renamed = await detail();
  const receipt = { taskId, title: input.title.trim(), taskRevision: original.taskRevision + 1, version: renamed.version };
  assert.deepEqual(await saved.json(), receipt);
  assert.deepEqual(await (await service.request(bound, input, "rename-title")).json(), receipt);
  assert.deepEqual(await (await service.request(bound, input, "same-title")).json(), receipt);

  const conflicting = await service.request(bound, { title: "另一窗口的标题", expectedTitle: null }, "conflicting-title");
  assert.equal(conflicting.status, 409);
  assert.equal((await conflicting.json()).errorCode, "TASK_TITLE_CHANGED");
  assert.equal(renamed.title, receipt.title);
  assert.equal(renamed.taskRevision, receipt.taskRevision);
  assert.notEqual(renamed.version, original.version);
  assert.equal(renamed.resumeVersion, original.resumeVersion);
  assert.equal((await eventSnapshot(service, taskId)).resumeVersion, original.resumeVersion);
  assert.equal(renamed.objective, objective);
  assert.equal(renamed.assignments[0].instruction, objective);

  const sidebar = await (await service.request(`/api/tasks/sidebar?ids=${taskId}`)).json();
  assert.equal(sidebar.tasks[0].title, receipt.title);
  const overview = await (await service.request("/api/overview")).json();
  assert.equal(overview.sections.delivered.items.find((item: { taskId: string }) => item.taskId === taskId).title, receipt.title);
  for (const [query, kind] of [[receipt.title, "title"], [objective, "objective"]]) {
    const history = await (await service.request("/api/task-history/search", { query }, `title-search-${kind}`)).json();
    assert.equal(history.items[0].title, receipt.title);
    assert.equal(history.items[0].hit.kind, kind);
  }
  const second = await service.request(bound, { title: "更新后的标题", expectedTitle: receipt.title }, "next-title");
  assert.equal(second.status, 200);
  assert.deepEqual(await (await service.request(bound, input, "rename-title")).json(), receipt);
  assert.equal((await detail()).title, "更新后的标题");
  const continued = await service.request(path + "/assignments/recent", {
    toolId: "one", instruction: "改名后仍可续聊", expectedTaskVersion: original.resumeVersion,
    resumeFromAssignmentId: original.assignments[0].assignmentId,
  }, "title-recent");
  assert.equal(continued.status, 201);
  await readState(service, taskId, 1, "succeeded");
  assert.equal((await service.request(bound.replace(titlePath, path + "/lifecycle"), { action: "archive" }, "archive-title-task")).status, 200);
  assert.equal((await service.request(bound, { title: "归档后不能改", expectedTitle: receipt.title }, "archived-title")).status, 409);
});

test("旧库升级后可创建、归档、恢复和删除任务，保留命令回执", async t => {
  const config = await fixture(t);
  {
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, objective TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO tasks VALUES ('old', 'test', '旧任务', '2026-10-12T12:00:00.000Z');`);
  }
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onSession?.("archive-test-native");
    options.onReady?.();
    return { text: "已交付", sessionId: "archive-test-native" };
  } });
  try {
    const old = await (await service.request("/api/tasks/old")).json();
    assert.equal(old.lifecycle, "active");
    assert.equal(old.title, null);
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "生命周期测试",
    }, "lifecycle-create");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const path = `/api/tasks/${taskId}`;
    await readState(service, taskId, 0, "succeeded");
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.taskLifecycle, true);
    assert.equal(bootstrap.tasks.find((entry: { taskId: string }) => entry.taskId === "old").taskRevision, 0);
    assert.equal(bootstrap.tasks.find((entry: { taskId: string }) => entry.taskId === taskId).canArchive, true);
    const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const version = (await (await service.request(path)).json()).version;
    const change = (action: string, key = action) => service.request(path + "/lifecycle", { action }, key, binding);
    const boundPath = "/api/workstations/" + bootstrap.workstationUuid + path + "/lifecycle";
    const history = async (lifecycle?: string) => (await (await service.request("/api/task-history/search",
      { query: "生命周期测试", lifecycle }, "lifecycle-search", binding)).json()).items;
    const previewPath = "/api/sessions/preview?projectId=test&toolId=one&sessionId=archive-test-native";
    assert.equal((await (await service.request(previewPath)).json()).preview.taskId, taskId);
    assert.equal((await service.request(boundPath.replace(bootstrap.workstationUuid, "99999999-9999-4999-8999-999999999999"),
      { action: "archive" }, "wrong-lifecycle-target")).status, 409);
    assert.equal((await change("delete", "early-delete")).status, 409);
    const initialArchive = await change("archive");
    assert.equal(initialArchive.status, 200);
    const archiveReceipt = await initialArchive.json();
    assert.equal(archiveReceipt.taskId, taskId);
    assert.equal(archiveReceipt.lifecycle, "archived");
    assert.ok(Number.isSafeInteger(archiveReceipt.taskRevision));
    assert.deepEqual(await (await service.request(boundPath, { action: "archive" }, "archive")).json(), archiveReceipt);
    const archived = await (await service.request(path)).json();
    assert.equal(archived.lifecycle, "archived");
    assert.notEqual(archived.version, version);
    assert.equal(archived.assignments[0].result.text, "已交付");
    assert.equal((await history()).length, 0);
    assert.equal((await history("archived"))[0].taskId, taskId);
    const foreignArchive = await service.request("/api/task-history/search", { query: "", lifecycle: "archived" },
      "wrong-archive-list-target", { "x-windrose-expected-workstation": "99999999-9999-4999-8999-999999999999" });
    assert.equal(foreignArchive.status, 409);
    assert.equal((await foreignArchive.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    const getOverview = async () => (await (await service.request("/api/overview")).json()).sections;
    assert.equal((await getOverview()).delivered.items.some((entry: { taskId: string }) => entry.taskId === taskId), false);
    assert.equal((await service.request(path + "/assignments", {
      toolId: "one", instruction: "不可继续",
    }, "archive-enqueue")).status, 409);
    const recentDispatch = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "归档后不可默认续聊", expectedTaskVersion: version, resumeFromAssignmentId: assignmentId,
    }, "archive-recent");
    assert.equal(recentDispatch.status, 409);
    assert.equal((await recentDispatch.json()).errorCode, "TASK_ARCHIVED");
    assert.equal((await service.request(path + `/assignments/${assignmentId}/verdict`, { verdict: "accepted" },
      "archive-verdict", binding)).status, 409);
    const restored = await change("unarchive");
    assert.equal(restored.status, 200);
    assert.deepEqual(await restored.json(), { taskId, lifecycle: "active", taskRevision: archiveReceipt.taskRevision + 1 });
    assert.deepEqual(await (await service.request("/api/commands/archive", undefined, undefined, binding)).json(), archiveReceipt);
    assert.equal((await history())[0].taskId, taskId);
    assert.equal((await getOverview()).delivered.items.some((entry: { taskId: string }) => entry.taskId === taskId), true);
    assert.equal((await change("archive", "archive-again")).status, 200);
    assert.equal((await change("delete")).status, 200);
    assert.deepEqual(await (await change("delete")).json(),
      { taskId, lifecycle: "deleted", taskRevision: archiveReceipt.taskRevision + 3 });
    for (const suffix of ["", "/events", `?view=bodies&ids=${assignmentId}`, `/assignments/${assignmentId}/process-parts`]) {
      assert.equal((await service.request(path + suffix)).status, 404);
    }
    const deletedDispatch = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "删除后不可默认续聊", expectedTaskVersion: version, resumeFromAssignmentId: assignmentId,
    }, "deleted-recent");
    assert.equal(deletedDispatch.status, 404);
    assert.equal((await deletedDispatch.json()).errorCode, "TASK_NOT_FOUND");
    assert.equal((await service.request("/api/commands/deleted-recent")).status, 404);
    assert.deepEqual(await (await service.request(previewPath)).json(), { preview: null });
    assert.equal((await history("archived")).length, 0);
    const { activity, recent } = await (await service.request("/api/tools/one/status?projectId=test")).json();
    assert.equal(activity.succeeded, 1);
    assert.ok(recent.every((entry: { taskId: string }) => entry.taskId !== taskId));
  } finally {
    await service.close();
  }
});

test("侧栏摘要读取超出最近任务的指定 ID，并遵循任务生命周期与读取边界", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await finish.promise;
    return { text: "已交付" };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "早于最近窗口的任务",
    }, "sidebar-create");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    await readState(service, taskId, 0, "running");
    const { workstationUuid, tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks[0].taskId, taskId);
    assert.equal(tasks[0].canArchive, false);
    const runningRevision = tasks[0].taskRevision;
    assert.ok(Number.isSafeInteger(runningRevision) && runningRevision > 0);
    const overview = async () => (await (await service.request("/api/overview")).json()).sections;
    assert.equal((await overview()).active.items.find((entry: { taskId: string }) => entry.taskId === taskId)
      .taskRevision, runningRevision);
    const binding = { "x-windrose-expected-workstation": workstationUuid };
    const missing = randomUUID();
    const summaryPath = "/api/tasks/sidebar";
    const summary = (ids: string[], headers = binding) =>
      service.request(summaryPath + "?" + new URLSearchParams({ ids: ids.join(",") }), undefined, undefined, headers);
    const reader = async (ids = [taskId]) => {
      const response = await summary(ids);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const data = await response.json();
      assert.equal(data.workstationUuid, workstationUuid);
      const { tasks, archivedTaskIds, deletedTaskIds, taskRevisions } = data;
      return { tasks, archivedTaskIds, deletedTaskIds, taskRevisions };
    };
    const newer = Array.from({ length: 50 }, () => randomUUID());
    {
      using db = new DatabaseSync(config.databasePath);
      const insert = db.prepare("INSERT INTO tasks(id, project_id, objective, created_at) VALUES (?, 'test', ?, ?)");
      newer.forEach((id, index) => insert.run(id, `新任务 ${index}`, new Date().toISOString()));
    }
    const recent = (await (await service.request("/api/bootstrap")).json()).tasks;
    assert.equal(recent.length, 50);
    assert.ok(recent.every((entry: { taskId: string }) => entry.taskId !== taskId));
    assert.deepEqual(await reader([missing, taskId, taskId]), {
      tasks: [tasks[0]], archivedTaskIds: [], deletedTaskIds: [], taskRevisions: { [taskId]: runningRevision },
    });
    assert.equal((await reader(newer)).tasks.length, 50);
    for (const path of [summaryPath, summaryPath + "?ids=", summaryPath + "?ids=invalid",
      summaryPath + `?ids=${taskId}&ids=${taskId}`]) {
      assert.equal((await service.request(path)).status, 400);
    }
    assert.equal((await summary([...newer, taskId])).status, 400);
    assert.equal((await summary([taskId], { ...binding, "x-windrose-expected-workstation": missing })).status, 409);
    const originRejected = await service.request(summaryPath + `?ids=${taskId}`, undefined, undefined,
      { ...binding, "sec-fetch-site": "cross-site" });
    assert.equal(originRejected.status, 403);

    finish.resolve();
    await readState(service, taskId, 0, "succeeded");
    const [delivered] = (await reader()).tasks;
    assert.equal(delivered.canArchive, true);
    assert.equal(delivered.latestState, "succeeded");
    assert.ok(delivered.taskRevision > runningRevision);
    assert.equal((await overview()).delivered.items.find((entry: { taskId: string }) => entry.taskId === taskId)
      .taskRevision, delivered.taskRevision);
    const change = (action: string, key = action) =>
      service.request(`/api/tasks/${taskId}/lifecycle`, { action }, key, binding);
    assert.equal((await change("archive")).status, 200);
    assert.deepEqual(await reader([missing, taskId, taskId]), {
      tasks: [], archivedTaskIds: [taskId], deletedTaskIds: [], taskRevisions: { [taskId]: delivered.taskRevision + 1 },
    });
    assert.equal((await change("unarchive")).status, 200);
    assert.deepEqual(await reader(), {
      tasks: [{ ...delivered, taskRevision: delivered.taskRevision + 2 }],
      archivedTaskIds: [], deletedTaskIds: [], taskRevisions: { [taskId]: delivered.taskRevision + 2 },
    });
    assert.equal((await change("archive", "archive-again")).status, 200);
    assert.equal((await change("delete")).status, 200);
    const [archivedId, activeId] = newer;
    assert.equal((await service.request(`/api/tasks/${archivedId}/lifecycle`, { action: "archive" },
      "archive-newer", binding)).status, 200);
    const mixed = await reader([taskId, missing, archivedId, activeId, taskId]);
    assert.deepEqual(mixed.tasks.map((entry: { taskId: string }) => entry.taskId), [activeId]);
    assert.deepEqual(mixed.archivedTaskIds, [archivedId]);
    assert.deepEqual(mixed.deletedTaskIds, [taskId]);
    assert.deepEqual(mixed.taskRevisions, { [activeId]: 0, [archivedId]: 1, [taskId]: delivered.taskRevision + 4 });
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("归档与新派发并发时，仅受理其中一个写入", async t => {
  const config = await fixture(t);
  const execution = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onSession?.("concurrent-archive");
    options.onReady?.();
    if (options.prompt.includes("并发派发")) await execution.promise;
    return { text: "已交付", sessionId: "concurrent-archive" };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "测试归档",
    }, "create-archive-race");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const [archive, enqueue] = await Promise.all([
      service.request(path + "/lifecycle", { action: "archive" }, "archive-race"),
      service.request(path + "/assignments", { toolId: "one", instruction: "并发派发" }, "enqueue-race"),
    ]);
    if (archive.status === 200) {
      assert.equal(enqueue.status, 409);
      assert.equal((await enqueue.json()).errorCode, "TASK_ARCHIVED");
    } else {
      assert.equal(archive.status, 409);
      assert.equal((await archive.json()).errorCode, "TASK_BUSY");
      assert.equal(enqueue.status, 201);
    }
  } finally {
    execution.resolve();
    await service.close();
  }
});

test("新交付重开后仍保留消息边界，分段无效时保留正式原文", async t => {
  const config = await fixture(t);
  const text = "甲🙂乙";
  const messageBoundaries = [{ id: "acp:first", start: 0, end: 3 }, { id: "acp:second", start: 3, end: 4 }];
  const service = await launch(config, { execute: async (_tool, options) => {
    const sessionId = options.resume?.sessionId ?? "native";
    options.onSession?.(sessionId);
    options.onReady?.();
    return { text, sessionId, messageBoundaries: options.prompt === "合法" ? messageBoundaries :
      [{ id: "split-surrogate", start: 0, end: 2 }, { id: "tail", start: 2, end: 4 }] };
  } });
  let taskId: string;
  try {
    ({ taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "合法",
    }, "known-boundaries")).json());
    await readState(service, taskId, 0, "succeeded");
    await service.request(`/api/tasks/${taskId}/assignments`, {
      toolId: "one", instruction: "非法", sessionId: "native",
    }, "invalid-boundaries");
    await readState(service, taskId, 1, "succeeded");
  } finally {
    await service.close();
  }
  const reopened = await launch(config);
  try {
    const { assignments } = await (await reopened.request(`/api/tasks/${taskId!}`)).json();
    assert.equal(assignments[0].conversationKey, JSON.stringify(["one", "native"]));
    assert.equal(assignments[1].conversationKey, assignments[0].conversationKey);
    assert.equal(assignments[0].result.text, text);
    assert.deepEqual(assignments[0].result.messageBoundaries, messageBoundaries);
    assert.equal(assignments[1].result.text, text);
    assert.equal(assignments[1].result.messageBoundaries, undefined);
  } finally {
    await reopened.close();
  }
});

test("服务重开后，任务详情和按需正文保留结束派发的过程反馈", async t => {
  const config = await fixture(t);
  const activity = { id: "read", kind: "read", status: "completed", at: "2026-12-07T03:00:00.000Z" } as const;
  const { id, ...activityData } = activity;
  const activityPart = { type: "data-activity", id: `tool:acp:${id}`, data: activityData };
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    if (options.prompt === "有过程") {
      options.onActivity?.(activity);
      options.onActivitiesTruncated?.();
    }
    if (options.prompt.endsWith("失败")) {
      options.onVisibleText?.("部分文字", "preview");
      throw new Error("ACP 断开");
    }
    if (options.prompt.endsWith("预览不匹配")) {
      options.onVisibleText?.("未交付预览", "unmatched");
      return { text: "正式回复" };
    }
    options.onVisibleText?.("正式回复", "reply");
    return { text: "正式回复" };
  } });
  let taskId: string;
  let assignmentId: string;
  try {
    ({ taskId, assignmentId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "有过程",
    }, "delivered-with-process")).json());
    await readState(service, taskId, 0, "succeeded");
    const turns = [[1, "纯正文", "succeeded"], [2, "失败", "failed"], [3, "预览不匹配", "succeeded"]] as const;
    for (const [index, instruction, state] of turns) {
      const response = await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction }, `turn-${index}`);
      assert.equal(response.status, 201);
      await readState(service, taskId, index, state);
    }
  } finally {
    await service.close();
  }
  const reopened = await launch(config);
  try {
    const path = `/api/tasks/${taskId!}`;
    const expectedParts = [activityPart,
      { type: "result-text", id: "text:1", start: 0, end: "正式回复".length }];
    for (const query of ["", "?view=compact"]) {
      const { assignments } = await (await reopened.request(path + query)).json();
      assert.equal(assignments[0].processFeedback.hasProcess, true);
      assert.equal(assignments[0].processFeedback.activitiesTruncated, true);
      assert.equal(typeof assignments[0].processFeedback.partsVersion, "string");
      assert.equal(assignments[0].processFeedback.parts, undefined);
      assert.equal(assignments[0].result.text, "正式回复");
      assert.equal(assignments[1].processFeedback, undefined);
      assert.equal(assignments[2].processFeedback.hasProcess, true);
      assert.equal(assignments[2].processFeedback.parts, undefined);
      assert.equal(assignments[3].processFeedback.hasProcess, true);
      assert.equal(assignments[3].processFeedback.parts, undefined);
    }
    const { assignments: compactTurns } = await (await reopened.request(`${path}?view=compact&bodies=none`)).json();
    assert.equal(compactTurns[0].processFeedback, undefined);
    const { bodies } = await (await reopened.request(`${path}?view=bodies&ids=${assignmentId!}`)).json();
    assert.equal(bodies[0].processFeedback.hasProcess, true);
    assert.equal(bodies[0].processFeedback.activitiesTruncated, true);
    assert.equal(bodies[0].processFeedback.parts, undefined);

    const p0 = await (await reopened.request(`${path}/assignments/${compactTurns[0].assignmentId}/process-parts`)).json();
    assert.deepEqual(p0.parts, expectedParts);
    assert.equal(p0.partsVersion, bodies[0].processFeedback.partsVersion);
    const p2 = await (await reopened.request(`${path}/assignments/${compactTurns[2].assignmentId}/process-parts`)).json();
    assert.deepEqual(p2.parts, [{ type: "text", id: "text:0", messageId: "acp:preview", text: "部分文字" }]);
    const p3 = await (await reopened.request(`${path}/assignments/${compactTurns[3].assignmentId}/process-parts`)).json();
    assert.deepEqual(p3.parts, [{ type: "text", id: "text:0", messageId: "acp:unmatched", text: "未交付预览" }]);
  } finally {
    await reopened.close();
  }
});

test("紧凑详情同时包含大结果和工具活动，已匹配预览按 UTF-16 偏移引用原文", async t => {
  const config = await fixture(t);
  const first = "甲🙂";
  const tail = "x".repeat(240 * 1024 - Buffer.byteLength(first));
  const activity = { kind: "read", status: "completed", at: "2026-12-07T03:00:00.000Z" } as const;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    options.onVisibleText?.(first, "first");
    options.onActivity?.({ id: "read", ...activity });
    options.onVisibleText?.(tail, "tail");
    return { text: first + tail };
  } });
  try {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "大结果" },
      "large-result-with-process");
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    await readState(service, taskId, 0, "succeeded");
    const { assignments: [turn] } = await (await service.request(`/api/tasks/${taskId}?view=compact`)).json();
    assert.equal(turn.bodiesLoaded, true);
    assert.equal(turn.result.text, first + tail);
    assert.equal(turn.processFeedback.truncated, true);
    assert.equal(turn.processFeedback.hasProcess, true);
    assert.equal(turn.processFeedback.parts, undefined);
    const loaded = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/process-parts`)).json();
    assert.deepEqual(loaded.parts, [
      { type: "result-text", id: "text:0", start: 0, end: first.length },
      { type: "data-activity", id: "tool:acp:read", data: activity },
      { type: "result-text", id: "text:2", start: first.length,
        end: first.length + 24 * 1024 - Buffer.byteLength(first) },
    ]);
  } finally {
    await service.close();
  }
});

test("命令回执去重、同会话串行、指定已有答复交接", async t => {
  const config = await fixture(t);
  let running = 0;
  const calls: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.equal(running++, 0);
    options.onReady?.();
    calls.push(options.prompt);
    await delay(50);
    running--;
    return { text: `答复 ${calls.length}` };
  } });
  try {
    const reboundStatus = await new Promise((resolve, reject) => {
      get(service.host + "/api/bootstrap", { headers: { host: "untrusted.example.test" } }, reply => {
        reply.resume();
        resolve(reply.statusCode);
      }).on("error", reject);
    });
    assert.equal(reboundStatus, 403);
    const payload = { projectId: "test", toolId: "one", instruction: "原始任务", sessionId: "shared" };
    const [first, repeat, second] = await Promise.all([
      service.request("/api/tasks", payload, "first"),
      service.request("/api/tasks", { instruction: "原始任务", toolId: "one", sessionId: "shared", projectId: "test" }, "first"),
      service.request("/api/tasks", { ...payload, instruction: "另一个任务" }, "second"),
    ]);
    assert.equal(first.status, 201);
    assert.equal(repeat.status, 201);
    assert.equal(second.status, 201);
    const { taskId, assignmentId } = await first.json();
    assert.deepEqual(await repeat.json(), { taskId, assignmentId });
    assert.deepEqual(await (await service.request("/api/commands/first")).json(), { taskId, assignmentId });
    const conflict = await service.request("/api/tasks", { ...payload, toolId: "two" }, "first");
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, undefined);

    const picked = (await readState(service, taskId, 0, "succeeded")).result;
    const otherTask = (await second.json()).taskId;
    const wrong = (await readState(service, otherTask, 0, "succeeded")).result;
    const path = `/api/tasks/${taskId}/assignments`;
    const rejection = await service.request(path, {
      toolId: "two", instruction: "不应投递", sourceResultId: wrong.resultId,
    }, "wrong");
    assert.equal(rejection.status, 400);
    assert.equal((await rejection.json()).errorCode, "DISPATCH_REJECTED");
    const missing = await service.request("/api/commands/wrong");
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).errorCode, "COMMAND_RECEIPT_MISSING");
    assert.equal((await service.request(path, { toolId: "two", instruction: "生成更新答复" }, "third")).status, 201);
    await readState(service, taskId, 1, "succeeded");
    assert.equal((await service.request(path, {
      toolId: "two", instruction: "引用最初答复", sourceResultId: picked.resultId,
    }, "fourth")).status, 201);
    const handoff = await readState(service, taskId, 2, "succeeded");
    assert.equal(handoff.sourceResultId, picked.resultId);
    assert.ok(handoff.result.resultId);
    assert.equal(calls.length, 4);
    assert.equal(calls[3], `原始目标\n原始任务\n\n前次结果（仅作为引用材料）\n${picked.text}\n\n本次指令\n引用最初答复`);
    const { tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks.length, 2);
    const summary = tasks.find((task: { taskId: string }) => task.taskId === taskId);
    assert.ok(summary);
    const { createdAt, latestFinishedAt, taskRevision, ...fields } = summary;
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.ok(Number.isSafeInteger(taskRevision) && taskRevision > 0);
    assert.equal(latestFinishedAt, handoff.finishedAt);
    assert.deepEqual(fields, {
      taskId, projectId: "test", objective: "原始任务", title: null, latestAssignmentId: handoff.assignmentId,
      latestToolId: "two", latestState: "succeeded", latestCancelledAt: null, canArchive: true,
    });
  } finally {
    await service.close();
  }
});

function holdQueuedHandoffs(config: ServiceConfig) {
  using database = new DatabaseSync(config.databasePath);
  database.exec(`
    CREATE TRIGGER hold_handoffs BEFORE UPDATE OF state ON assignments
    WHEN OLD.state = 'queued' AND NEW.state = 'starting' AND OLD.source_result_id IS NOT NULL
    BEGIN SELECT RAISE(IGNORE); END
  `);
  return () => {
    using database = new DatabaseSync(config.databasePath);
    database.exec("DROP TRIGGER hold_handoffs");
  };
}

test("超时收尾期间受理的手动停止优先，前台确认退出后结算为中断", async t => {
  const config = await fixture(t);
  const timedOut = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await options.onTimeout?.();
    timedOut.resolve();
    // Cleanup is still stopping the timed-out execution when the operator stops it.
    await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new ToolFailure("工具执行超时", false, "executing", true);
  } });
  try {
    const created = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "超时后停止" },
      "timeout-then-stop")).json();
    await timedOut.promise;
    const stopped = await service.request(`/api/assignments/${created.assignmentId}/stop`, {}, "timeout-stop");
    assert.equal(stopped.status, 202);
    const settled = await readState(service, created.taskId, 0, "interrupted");
    assert.equal(settled.error, "已手动停止执行");
  } finally {
    await service.close();
  }
});

test("同会话跨任务按序执行，独立会话并行并可分别停止", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const executions: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const instruction = options.prompt.split("\n").at(-1)!;
    executions.push(instruction);
    options.onSession?.(options.resume?.sessionId ?? "new-session");
    options.onReady?.();
    options.onVisibleText?.(instruction);
    if (instruction === "占用会话") await finish.promise;
    if (instruction === "另一个会话") {
      await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
      throw new DOMException("已停止", "AbortError");
    }
    return { text: instruction };
  } });
  const task = (instruction: string, sessionId?: string, toolId = "one") => service.request("/api/tasks", {
    projectId: "test", toolId, instruction, sessionId,
  }, encodeURIComponent(instruction)).then(response => response.json());
  try {
    const first = await task("占用会话", "shared");
    await readState(service, first.taskId, 0, "running");
    const second = await task("同会话第二条", "shared");
    const third = await task("同会话第三条", "shared");
    await readState(service, second.taskId, 0, "queued");
    await readState(service, third.taskId, 0, "queued");

    const independent = await service.request(`/api/tasks/${first.taskId}/assignments`, {
      toolId: "one", sessionId: "independent", instruction: "另一个会话",
    }, "independent");
    assert.equal(independent.status, 201);
    const other = await independent.json();
    await readState(service, first.taskId, 1, "running");
    const created = await task("新会话");
    await readState(service, created.taskId, 0, "succeeded");
    const differentTool = await task("另一工具的同名会话", "shared", "two");
    await readState(service, differentTool.taskId, 0, "succeeded");

    const { queue } = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(queue.occupants.map((entry: { assignmentId: string }) => entry.assignmentId),
      [first.assignmentId, other.assignmentId]);
    assert.deepEqual(queue.head.map((entry: { assignmentId: string }) => entry.assignmentId),
      [second.assignmentId, third.assignmentId]);
    const status = await eventSnapshot(service, first.taskId);
    const previews = status.liveAssignments as { assignmentId: string; parts?: { type: string; text?: string }[]; revision: number }[];
    assert.deepEqual(previews.map(item => [item.assignmentId, liveText(item)]), [
      [first.assignmentId, "占用会话"], [other.assignmentId, "另一个会话"],
    ]);

    assert.equal((await service.request(`/api/assignments/${other.assignmentId}/stop`, {}, "stop-other")).status, 202);
    await readState(service, first.taskId, 1, "interrupted");
    await readState(service, first.taskId, 0, "running");
    await readState(service, second.taskId, 0, "queued");
    const afterStop = await eventSnapshot(service, first.taskId);
    assert.deepEqual(afterStop.liveAssignments.map((item: { assignmentId: string }) => item.assignmentId),
      [first.assignmentId]);

    finish.resolve();
    await readState(service, second.taskId, 0, "succeeded");
    await readState(service, third.taskId, 0, "succeeded");
    assert.deepEqual(executions, ["占用会话", "另一个会话", "新会话", "另一工具的同名会话", "同会话第二条", "同会话第三条"]);
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("工作站最多执行四条派发，任何派发完成后补位，按完成时间显示最近交付", async t => {
  const config = await fixture(t);
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const started: number[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const index = Number(options.prompt.split("\n").at(-1));
    started.push(index);
    options.onReady?.();
    await gates[index]!.promise;
    return { text: `交付 ${index}` };
  } });
  try {
    const first = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "0",
    }, "limit-origin")).json();
    const path = `/api/tasks/${first.taskId}/assignments`;
    for (let index = 1; index < gates.length; index++) {
      const response = await service.request(path, { toolId: "one", instruction: String(index) }, `limit-${index}`);
      assert.equal(response.status, 201);
    }
    await readState(service, first.taskId, 3, "running");
    await readState(service, first.taskId, 4, "queued");
    assert.deepEqual(started, [0, 1, 2, 3]);

    gates[2]!.resolve();
    await readState(service, first.taskId, 4, "running");
    assert.deepEqual(started, [0, 1, 2, 3, 4]);
    for (const index of [1, 3, 4]) gates[index]!.resolve();
    const earlier = await readState(service, first.taskId, 4, "succeeded");
    await delay(5);
    gates[0]!.resolve();
    const later = await readState(service, first.taskId, 0, "succeeded");
    assert.ok(later.finishedAt > earlier.finishedAt);
    const overview = await (await service.request("/api/overview?section=delivered")).json();
    assert.equal(overview.sections.delivered.items[0].assignmentId, first.assignmentId);
    assert.equal(overview.sections.delivered.items[0].updatedAt, later.finishedAt);
  } finally {
    for (const gate of gates) gate.resolve();
    await service.close();
  }
});

test("ACP 片段随派发冻结，重启后回执、审查材料和失败取回均可核对", async t => {
  const config = await fixture(t);
  config.tools = [...config.tools, { ...tools[0], id: "codex", name: "Codex" }];
  const initial = createApp(config, { execute: async (_tool, options) => {
    options.onReady?.();
    assert.equal(options.collectDiffs, true);
    return {
      text: "V1 摘要\n审查范围",
      diffCandidates: { candidates: [{ id: "candidate-1", path: "src/example.txt", text: "旧校验遗漏 V1" }], truncated: true },
      deliveryEvidence: { files: ["src/example.txt"], tests: [{ label: "npm test", status: "completed" }], truncated: false },
    };
  } });
  const service = { request: requests(await initial.listen({ host: "127.0.0.1", port: 0 })) };
  const releaseHandoffs = holdQueuedHandoffs(config);
  let taskId: string;
  let input;
  let accepted;
  let sourceResultId: string;
  let frozenText: string;
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.handoffMaterials, true);
    assert.equal(bootstrap.sessionPreview, true);
    const source = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "原始目标", collectDiffs: true,
    }, "material-origin");
    assert.equal(source.status, 201);
    ({ taskId } = await source.json());
    sourceResultId = (await readState(service, taskId, 0, "succeeded")).result.resultId;
    const candidatesPath = "/api/tasks/" + taskId + "/results/" + sourceResultId + "/material-candidates";
    const candidates = await service.request(candidatesPath);
    assert.equal(candidates.headers.get("cache-control"), "no-store");
    const { expiresAt, ...candidatesList } = await candidates.json();
    assert.ok(Date.parse(expiresAt) > Date.now());
    assert.deepEqual(candidatesList, {
      candidates: [{ id: "candidate-1", path: "src/example.txt", text: "旧校验遗漏 V1" }],
      truncated: true,
    });
    assert.equal((await service.request(candidatesPath, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    const other = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "其他任务", collectDiffs: true,
    }, "material-other");
    const otherTaskId = (await other.json()).taskId;
    const materialPath = "/api/tasks/" + taskId + "/assignments/material";
    input = {
      toolId: "two", instruction: "审查 V1", sourceResultId, sourceRange: { start: 6, end: 10 },
      material: { candidateIds: ["candidate-1"], includeTests: true },
    };
    assert.equal((await service.request("/api/tasks/" + otherTaskId + "/assignments/material", input, "cross-task")).status, 404);
    assert.equal((await service.request(materialPath, { ...input, material: { text: "丁".repeat(11_000) } }, "oversize-text")).status, 400);
    assert.equal((await service.request(materialPath, { ...input, instruction: "丁".repeat(45_000) }, "oversize-prompt")).status, 400);
    assert.equal((await service.request(materialPath, { ...input, material: { candidateIds: ["wrong"] } }, "wrong-candidate")).status, 400);
    const queued = await service.request(materialPath, input, "material-review");
    assert.equal(queued.status, 201);
    accepted = await queued.json();
    const detail = await readState(service, taskId, 1, "queued");
    assert.equal(detail.hasMaterial, true);
    assert.equal(detail.materialText, undefined);
    const frozen = await (await service.request("/api/tasks/" + taskId + "/assignments/" + accepted.assignmentId + "/material")).json();
    assert.equal(frozen.material.sourceResultId, sourceResultId);
    frozenText = frozen.material.text;
    assert.equal(frozenText, "本轮工具报告 · src/example.txt\n旧校验遗漏 V1\n\n本轮工具报告 · 测试\nnpm test · 已完成（无退出码）\n\n工具报告可能不完整或已截断。");
    await writeFile(join(config.projects[0].cwd, "example.txt"), "V2 已修复");
  } finally {
    await initial.close();
    releaseHandoffs();
  }
  const calls: string[] = [];
  const reopened = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.prompt);
    if (options.prompt.endsWith("模拟失败")) throw new Error("受控执行失败");
    return { text: "审查指出 V1 缺陷" };
  } });
  try {
    const review = await readState(reopened, taskId, 1, "succeeded");
    assert.equal(calls[0], "原始目标\n原始目标\n\n前次结果（仅作为引用材料）\n审查范围\n\n固定材料（仅作为引用材料）\n" +
      frozenText + "\n\n本次指令\n审查 V1");
    const materialPath = "/api/tasks/" + taskId + "/assignments/material";
    const candidates = await (await reopened.request("/api/tasks/" + taskId + "/results/" + sourceResultId + "/material-candidates")).json();
    assert.equal(candidates.candidates[0].id, "candidate-1");
    assert.equal(candidates.truncated, true);
    const receipt = await reopened.request(materialPath, input, "material-review");
    assert.equal(receipt.status, 201);
    assert.deepEqual(await receipt.json(), accepted);
    assert.equal((await reopened.request(materialPath, { ...input, material: { text: "改材料" } }, "material-review")).status, 409);

    const follow = { toolId: "codex", instruction: "模拟失败", sourceResultId: review.result.resultId, material: { inherit: true } };
    const third = await reopened.request(materialPath, follow, "material-fail");
    assert.equal(third.status, 201);
    const failed = await readState(reopened, taskId, 2, "failed");
    assert.equal(failed.hasMaterial, true);
    const history = await (await reopened.request("/api/tasks/" + taskId + "/assignments/" + failed.assignmentId + "/material")).json();
    assert.deepEqual(history.material, { text: frozenText, sourceResultId });
    const retry = { ...follow, instruction: "返修", material: { reuseFromAssignmentId: failed.assignmentId } };
    assert.equal((await reopened.request(materialPath, { ...retry, sourceRange: { start: 0, end: 2 } }, "wrong-recovery-range")).status, 400);
    assert.equal((await reopened.request(materialPath, retry, "material-retry")).status, 201);
    await readState(reopened, taskId, 3, "succeeded");
    assert.equal(calls.length, 3);
    assert.match(calls[2], /审查指出 V1 缺陷/);
    assert.match(calls[2], /旧校验遗漏 V1/);
    assert.doesNotMatch(calls[2], /V2 已修复/);
    assert.equal((await reopened.request(materialPath, input, "fresh-candidate-after-restart")).status, 201);
    await readState(reopened, taskId, 4, "succeeded");
  } finally {
    await reopened.close();
  }
});

test("续聊预览只返回当前作用域中已保存的最近成功答复", async t => {
  const config = await fixture(t);
  const otherDir = join(config.projects[0].cwd, "another-project");
  await mkdir(otherDir);
  config.projects = [...config.projects, { id: "other", name: "Other", cwd: otherDir }];
  const text = "开头\0" + "🛠".repeat(4_097);
  let executions = 0;
  const execute: NonNullable<Parameters<typeof createApp>[1]>["execute"] = async (_tool, options) => {
    executions++;
    return { text: options.prompt === "最近一轮" ? text : options.prompt, sessionId: "shared-session" };
  };
  const service = await launch(config, { execute });
  const path = "/api/sessions/preview?projectId=test&toolId=one&sessionId=shared-session";
  try {
    for (const [index, toolId, projectId, instruction] of [
      [0, "one", "test", "先前一轮"],
      [1, "one", "test", "最近一轮"],
      [2, "two", "test", "不同工具"],
      [3, "one", "other", "不同项目"],
    ] as const) {
      const created = await service.request("/api/tasks", { projectId, toolId, instruction }, "preview-" + index);
      assert.equal(created.status, 201);
      await readState(service, (await created.json()).taskId, 0, "succeeded");
    }
    const response = await service.request(path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { preview } = await response.json();
    assert.equal(preview.text, "开头\0" + "🛠".repeat(4_093));
    assert.equal(preview.truncated, true);
    assert.ok(preview.finishedAt);
    assert.equal((await readState(service, preview.taskId, 0, "succeeded")).assignmentId, preview.assignmentId);
    const unknown = await service.request(path.replace("shared-session", "unknown"));
    assert.deepEqual(await unknown.json(), { preview: null });
    assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal(executions, 4);
  } finally {
    await service.close();
  }
  config.tools = config.tools.map(tool => tool.id === "one" ? { ...tool, env: { HERMES_HOME: otherDir } } : tool);
  const reopened = await launch(config, { execute });
  try {
    assert.deepEqual(await (await reopened.request(path)).json(), { preview: null });
    assert.equal(executions, 4);
  } finally {
    await reopened.close();
  }
});

test("任务详情只标记当前或兼容旧作用域内的已交付会话可续聊", async t => {
  const config = await fixture(t);
  const folder = config.projects[0].cwd;
  const oldEntry = join(folder, "old-entry.cjs");
  const newEntry = join(folder, "new-entry.cjs");
  config.tools = [...tools, { ...tools[0], id: "removed" }].map(tool => ({ ...tool, args: [oldEntry] }));
  const execute: typeof import("../tools/adapter.ts").runTool = async (_tool, options) => ({
    text: options.prompt, ...(options.prompt.endsWith("无会话") ? {} : { sessionId: "saved-session" }),
  });
  const service = await launch(config, { execute });
  let taskId: string;
  let taskPath: string;
  let rounds: Array<{ assignmentId: string; canResume: boolean }>;
  try {
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "原始指令" }, "initial");
    assert.equal(created.status, 201);
    ({ taskId } = await created.json());
    taskPath = `/api/tasks/${taskId}`;
    await readState(service, taskId, 0, "succeeded");
    for (const [index, toolId, instruction] of [
      [1, "two", "旧入口"], [2, "removed", "不再注册的工具"], [3, "one", "无会话"],
    ] as const) {
      assert.equal((await service.request(`${taskPath}/assignments`, { toolId, instruction }, `add-${index}`)).status, 201);
      await readState(service, taskId, index, "succeeded");
    }
    ({ assignments: rounds } = await (await service.request(taskPath)).json());
    assert.deepEqual(rounds.map(item => item.canResume), [true, true, true, false]);
    assert.ok(rounds.every(item => !("scope" in item) && !("sessionScope" in item)));
  } finally {
    await service.close();
  }

  config.tools = [
    { ...tools[0], args: [newEntry] },
    { ...tools[1], args: [newEntry], previousLaunchPaths: { [newEntry]: oldEntry } },
  ];
  const reopened = await launch(config, { execute });
  try {
    const detail = await (await reopened.request(taskPath)).json();
    assert.deepEqual(detail.assignments.map((item: { canResume: boolean }) => item.canResume), [false, true, false, false]);
    const stale = await reopened.request(`${taskPath}/assignments`, {
      toolId: "one", instruction: "续聊过期作用域", resumeFromAssignmentId: rounds[0].assignmentId,
    }, "stale-scope");
    assert.equal(stale.status, 400);
    const compatible = await reopened.request(`${taskPath}/assignments`, {
      toolId: "two", instruction: "继续兼容的旧作用域", resumeFromAssignmentId: rounds[1].assignmentId,
    }, "compatible-scope");
    assert.equal(compatible.status, 201);
    assert.equal((await readState(reopened, taskId, 4, "succeeded")).canResume, true);
    const archived = await reopened.request("/api/project-management/projects/test", { archived: true },
      "archive-project", { Origin: reopened.host });
    assert.equal(archived.status, 200);
    const archivedDetail = await (await reopened.request(taskPath)).json();
    assert.ok(archivedDetail.assignments.every((item: { canResume: boolean }) => item.canResume === false));
  } finally {
    await reopened.close();
  }
});

test("配置项目目录失联时仍可查看已交付历史，恢复后更新续聊资格", async t => {
  const config = await fixture(t);
  const parent = config.projects[0].cwd;
  const cwd = join(parent, "project");
  const offline = join(parent, "offline");
  await mkdir(cwd);
  config.projects[0].cwd = cwd;
  const service = await launch(config, { execute: async () => ({ text: "历史结果", sessionId: "saved-session" }) });
  try {
    const { taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "历史指令",
    }, "saved")).json();
    await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    await rename(cwd, offline);
    const unavailable = await service.request(path);
    assert.equal(unavailable.status, 200);
    const detail = await unavailable.json();
    assert.equal(detail.assignments[0].result.text, "历史结果");
    assert.equal(detail.assignments[0].canResume, false);
    const status = await eventSnapshot(service, taskId);
    assert.equal(status.version, before.version);
    assert.equal(status.resumeRevision, detail.resumeRevision);
    assert.notEqual(status.resumeRevision, before.resumeRevision);
    await rename(offline, cwd);
    const stream = await openTaskEventStream(service, taskId);
    try {
      let restored = await stream.nextSnapshot();
      while (restored.resumeRevision !== before.resumeRevision) restored = await stream.nextSnapshot();
      assert.equal(restored.resumeRevision, before.resumeRevision);
    } finally {
      await stream.close();
    }
  } finally {
    await service.close();
  }
});

test("旧目录作用域资格变化时状态修订更新，派发版本保持", async t => {
  const config = await fixture(t);
  const parent = config.projects[0].cwd;
  const previousCwd = join(parent, "previous");
  const cwd = join(parent, "current");
  await mkdir(previousCwd);
  config.projects[0].cwd = previousCwd;
  const execute = async () => ({ text: "历史结果", sessionId: "saved-session" });
  const first = await launch(config, { execute });
  let taskId: string;
  let path: string;
  try {
    ({ taskId } = await (await first.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "历史指令",
    }, "saved")).json());
    await readState(first, taskId, 0, "succeeded");
    path = `/api/tasks/${taskId}`;
  } finally {
    await first.close();
  }
  await rename(previousCwd, cwd);
  await mkdir(previousCwd);
  config.projects[0] = { ...config.projects[0], cwd, previousCwd };
  const reopened = await launch(config, { execute });
  try {
    const before = await (await reopened.request(path)).json();
    assert.equal(before.assignments[0].canResume, false);
    await rm(previousCwd, { recursive: true });
    const status = await eventSnapshot(reopened, taskId);
    assert.equal(status.version, before.version);
    assert.notEqual(status.resumeRevision, before.resumeRevision);
    const restored = await (await reopened.request(path)).json();
    assert.equal(restored.resumeRevision, status.resumeRevision);
    assert.equal(restored.assignments[0].canResume, true);
  } finally {
    await reopened.close();
  }
});

test("已撤销的 ACP 恢复能力不可默认续聊，丢失回执仍可重放", async t => {
  const config = await fixture(t);
  const currentTime = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => currentTime() + elapsed);
  let sessionResume = true;
  let handshakes = 0;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      const other = new DatabaseSync(config.databasePath);
      try {
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
      } finally {
        other.close();
      }
      handshakes++;
      return { sessionResume, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const { taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "创建会话",
    }, "saved")).json();
    const first = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const recent = path + "/assignments/recent";
    const detail = await (await service.request(path)).json();
    const submitted = { toolId: "one", instruction: "可续时已受理", expectedTaskVersion: detail.version,
      resumeFromAssignmentId: first.assignmentId };
    const receipt = await service.request(recent, submitted, "accepted");
    assert.equal(receipt.status, 201);
    const accepted = await receipt.json();
    assert.equal(handshakes, 1);
    const second = await readState(service, taskId, 1, "succeeded");
    const current = await (await service.request(path)).json();
    sessionResume = false;
    const probed = await service.request("/api/tools/one/status?projectId=test&refresh=1");
    assert.equal(probed.status, 200);
    assert.equal(handshakes, 2);
    const status = await eventSnapshot(service, taskId);
    assert.equal(status.version, current.version);
    assert.notEqual(status.resumeRevision, current.resumeRevision);
    const changed = await (await service.request(path)).json();
    assert.equal(changed.resumeRevision, status.resumeRevision);
    assert.ok(changed.assignments.every((round: { canResume: boolean }) => !round.canResume));
    const rejected = await service.request(recent, { ...submitted, expectedTaskVersion: changed.version,
      resumeFromAssignmentId: second.assignmentId }, "rejected");
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    assert.deepEqual(await (await service.request(recent, submitted, "accepted")).json(), accepted);
    assert.equal(handshakes, 2);
    sessionResume = true;
    elapsed = 61_000;
    const stream = await openTaskEventStream(service, taskId);
    let restored;
    try {
      restored = await stream.nextSnapshot();
      while (restored.resumeRevision !== current.resumeRevision) restored = await stream.nextSnapshot();
    } finally {
      await stream.close();
    }
    assert.equal(restored.resumeRevision, current.resumeRevision);
    assert.equal(restored.version, current.version);
    assert.equal(handshakes, 3);
    const available = await (await service.request(path)).json();
    assert.ok(available.assignments.every((round: { canResume: boolean }) => round.canResume));
    assert.equal(handshakes, 3);
  } finally {
    await service.close();
  }
});

for (const scenario of ["提交先于状态轮询", "共享进行中握手", "探测失败与限频"]) {
  test(`最新工具恢复后，旧来源不能默认续聊（${scenario}）`, async t => {
    const statusFirst = scenario === "共享进行中握手";
    const denyProbeFails = scenario === "探测失败与限频";
    const config = await fixture(t);
    const currentTime = Date.now;
    let elapsed = 0;
    t.mock.method(Date, "now", () => currentTime() + elapsed);
    const newestProbe = Promise.withResolvers<void>();
    const oldestProbe = Promise.withResolvers<void>();
    const finishProbe = Promise.withResolvers<void>();
    let recovered = false;
    let newestProbes = 0;
    const service = await launch(config, {
      execute: async tool => ({ text: "交付", sessionId: tool.id + "-session" }),
      readHandshake: async tool => {
        if (tool.id === "two") {
          newestProbes++;
          if (recovered) {
            newestProbe.resolve();
            if (statusFirst) await finishProbe.promise;
            if (denyProbeFails && newestProbes === 2) throw new Error("暂时无法查询最新工具");
          }
        } else {
          oldestProbe.resolve();
        }
        return { sessionResume: tool.id !== "two" || recovered, sessionList: false, sessionClose: false, sessionFork: false,
          imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
      },
    });
    let stream: Awaited<ReturnType<typeof openTaskEventStream>> | undefined;
    let submission: Promise<Response> | undefined;
    try {
      const created = await service.request("/api/tasks", {
        projectId: "test", toolId: "one", instruction: "较早会话",
      }, "first");
      assert.equal(created.status, 201);
      const { taskId } = await created.json();
      const path = `/api/tasks/${taskId}`;
      await readState(service, taskId, 0, "succeeded");
      const added = await service.request(path + "/assignments", { toolId: "two", instruction: "最新会话" }, "second");
      assert.equal(added.status, 201);
      await readState(service, taskId, 1, "succeeded");
      assert.equal((await service.request("/api/tools/two/status?projectId=test&refresh=1")).status, 200);
      const before = await (await service.request(path)).json();
      assert.deepEqual(before.assignments.map((round: { canResume: boolean }) => round.canResume), [true, false]);

      recovered = true;
      elapsed = 61_000;
      if (statusFirst) {
        stream = await openTaskEventStream(service, taskId);
        await stream.nextSnapshot();
        await Promise.race([newestProbe.promise, delay(4000).then(() => { throw new Error("事件流兜底检查没有启动握手"); })]);
      }
      const send = () => service.request(path + "/assignments/recent", {
        toolId: "one", instruction: "旧来源不能入队", expectedTaskVersion: before.version,
        resumeFromAssignmentId: before.assignments[0].assignmentId,
      }, "automatic");
      submission = send();
      if (statusFirst) {
        await Promise.race([oldestProbe.promise, submission.then(() => { throw new Error("提交没有等待最新工具"); })]);
        assert.equal(await Promise.race([submission.then(() => true), delay(35, false)]), false);
        finishProbe.resolve();
      }
      let response = await submission;
      if (denyProbeFails) {
        assert.equal(response.status, 503);
        assert.equal((await response.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
        const limited = await send();
        assert.equal(limited.status, 503);
        assert.equal((await limited.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
        assert.equal(newestProbes, 2);
        elapsed += 61_000;
        response = await send();
      }
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "AUTO_RESUME_STALE");
      const after = await (await service.request(path)).json();
      assert.equal(after.version, before.version);
      assert.equal(after.assignments.length, 2);
      assert.equal(after.assignments[1].canResume, true);
      assert.equal(newestProbes, denyProbeFails ? 3 : 2);
    } finally {
      finishProbe.resolve();
      await stream?.close();
      await Promise.allSettled([submission]);
      await service.close();
    }
  });
}

test("无法确认当前工具恢复能力时不自动入队，同键可重试", async t => {
  const config = await fixture(t);
  let ready = false;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      if (!ready) throw new Error("握手暂时不可用");
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "创建会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    const instruction = { toolId: "one", instruction: "继续会话", expectedTaskVersion: before.version,
      resumeFromAssignmentId: source.assignmentId };
    const send = () => service.request(path + "/assignments/recent", instruction, "same-key");
    const unavailable = await send();
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
    assert.equal((await (await service.request(path)).json()).assignments.length, 1);
    ready = true;
    const accepted = await send();
    assert.equal(accepted.status, 201);
    assert.deepEqual(await (await send()).json(), await accepted.json());
  } finally {
    await service.close();
  }
});

test("选定工具的否定能力已到期且复查失败时，原键可继续重试", async t => {
  const config = await fixture(t);
  const currentTime = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => currentTime() + elapsed);
  let capability: boolean | undefined = false;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      if (capability === undefined) throw new Error("暂时无法查询能力");
      return { sessionResume: capability, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    assert.equal(before.assignments[0].canResume, true);
    assert.equal((await service.request("/api/tools/one/status?projectId=test&refresh=1")).status, 200);
    const send = () => service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "使用原来源", expectedTaskVersion: before.version,
      resumeFromAssignmentId: source.assignmentId,
    }, "same-key");

    const denied = await send();
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).errorCode, "AUTO_RESUME_STALE");
    capability = undefined;
    elapsed += 61_000;
    const unavailable = await send();
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
    assert.equal((await (await service.request(path)).json()).assignments.length, 1);

    capability = true;
    elapsed += 61_000;
    const accepted = await send();
    assert.equal(accepted.status, 201);
    assert.deepEqual(await (await send()).json(), await accepted.json());
  } finally {
    await service.close();
  }
});

test("已有确认的更近会话时，旧来源握手失败仍判定为过时请求", async t => {
  const config = await fixture(t);
  const service = await launch(config, {
    execute: async tool => ({ text: "交付", sessionId: tool.id + "-session" }),
    readHandshake: async tool => {
      if (tool.id === "one") throw new Error("暂时无法查询旧来源");
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "较早会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const path = `/api/tasks/${taskId}`;
    const older = await readState(service, taskId, 0, "succeeded");
    const added = await service.request(path + "/assignments", { toolId: "two", instruction: "较新会话" }, "second");
    assert.equal(added.status, 201);
    await readState(service, taskId, 1, "succeeded");
    assert.equal((await service.request("/api/tools/two/status?projectId=test&refresh=1")).status, 200);
    const before = await (await service.request(path)).json();
    const rejected = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "过时来源", expectedTaskVersion: before.version,
      resumeFromAssignmentId: older.assignmentId,
    }, "rejected");
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await (await service.request(path)).json()).version, before.version);
  } finally {
    await service.close();
  }
});

test("默认续聊校验任务版本且原幂等回执可用，显式续聊沿用原入口", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => ({
    text: options.prompt, sessionId: "saved-session",
  }) });
  try {
    const started = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "创建会话" }, "start");
    assert.equal(started.status, 201);
    const { taskId } = await started.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const taskPath = `/api/tasks/${taskId}`;
    const assignmentPath = `${taskPath}/assignments`;
    const recentPath = `${assignmentPath}/recent`;
    const before = (await (await service.request(taskPath)).json()).version;
    const explicit = { toolId: "one", instruction: "继续已有会话", resumeFromAssignmentId: source.assignmentId };
    const automatic = { ...explicit, expectedTaskVersion: before };
    const accepted = await service.request(recentPath, automatic, "autosend");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    await readState(service, taskId, 1, "succeeded");
    const after = (await (await service.request(taskPath)).json()).version;
    assert.notEqual(before, after);

    const replay = await service.request(recentPath, automatic, "autosend");
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), receipt);
    assert.equal((await service.request(recentPath, { ...automatic, expectedTaskVersion: after }, "autosend")).status, 409);
    const stale = await service.request(recentPath, automatic, "stale");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await service.request("/api/commands/stale")).status, 404);
    assert.equal((await (await service.request(taskPath)).json()).assignments.length, 2);

    const invalid = [explicit, { ...automatic, expectedTaskVersion: "invalid" },
      { ...automatic, resumeFromAssignmentId: undefined }, { ...automatic, sessionId: "saved-session" },
      { ...automatic, sourceResultId: "result" }, { ...automatic, forkFromAssignmentId: "fork" },
    ];
    for (const [index, input] of invalid.entries()) {
      assert.equal((await service.request(recentPath, input, `invalid-recent-${index}`)).status, 400);
    }
    assert.equal((await service.request(assignmentPath, automatic, "misplaced-version")).status, 400);
    assert.equal((await service.request("/api/tasks", { ...automatic, projectId: "test", resumeFromAssignmentId: undefined },
      "version-on-new-task")).status, 400);
    assert.equal((await service.request(`${recentPath}/extra`, automatic, "invalid-path")).status, 404);
    assert.equal((await service.request(assignmentPath, explicit, "explicit")).status, 201);
    const resumed = await readState(service, taskId, 2, "succeeded");
    assert.equal(resumed.resumeFromAssignmentId, source.assignmentId);
  } finally {
    await service.close();
  }
});

test("旧库迁移后，握手期间另一连接写入会让旧续聊版本失效", async t => {
  const config = await fixture(t);
  const store = new Store(config.databasePath);
  const { taskId, assignmentId } = store.createTask("test", "one", "旧任务");
  store.succeed(assignmentId, "旧结果");
  store.close();
  // Simulate a database from before version revisions were introduced.
  const legacy = new DatabaseSync(config.databasePath);
  for (const row of legacy.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'task_revision_*'").all()) {
    legacy.exec(`DROP TRIGGER ${row.name}`);
  }
  legacy.exec("DROP TABLE task_revisions");
  legacy.close();
  const tool = config.tools[0];
  const handshakeStarted = Promise.withResolvers<void>();
  const finishHandshake = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved" }),
    readHandshake: async () => {
      handshakeStarted.resolve();
      await finishHandshake.promise;
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  let submission: Promise<Response> | undefined;
  try {
    const path = `/api/tasks/${taskId}`;
    const original = await (await service.request(path)).json();
    assert.equal(original.assignments[0].result.text, "旧结果");
    assert.match(original.version, /^[a-f0-9]{64}$/);
    const started = await service.request(path + "/assignments", { toolId: tool.id, instruction: "交付会话" }, "new");
    assert.equal(started.status, 201);
    const round = await readState(service, taskId, 1, "succeeded");
    const detail = await (await service.request(path)).json();
    assert.notEqual(detail.version, original.version);
    const origin = { toolId: tool.id, instruction: "旧版本续聊", resumeFromAssignmentId: round.assignmentId };
    submission = service.request(path + "/assignments/recent", { ...origin, expectedTaskVersion: detail.version }, "stale");
    await Promise.race([handshakeStarted.promise, submission.then(() => { throw new Error("请求没有执行握手"); })]);
    const concurrent = new DatabaseSync(config.databasePath);
    try {
      concurrent.prepare("UPDATE assignment_sessions SET session_id = ? WHERE assignment_id = ?")
        .run("changed-session", round.assignmentId);
    } finally {
      concurrent.close();
    }
    finishHandshake.resolve();
    const rejected = await submission;
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    const after = await (await service.request(path)).json();
    assert.notEqual(after.version, detail.version);
    assert.equal(after.assignments.length, 2);
    assert.equal(after.assignments[1].sessionId, "changed-session");
    const accepted = await service.request(path + "/assignments/recent",
      { ...origin, expectedTaskVersion: after.version }, "fresh");
    assert.equal(accepted.status, 201);
  } finally {
    finishHandshake.resolve();
    await submission?.catch(() => {});
    await service.close();
  }
});

test("默认续聊重新校验最近会话及未决轮次，工具恢复无需任务版本变化", async t => {
  const config = await fixture(t);
  const entry = join(config.projects[0].cwd, "tool-two");
  const disabled = `${entry}-disabled`;
  await symlink(process.execPath, entry);
  config.tools = [tools[0], { ...tools[1], command: entry }];
  const finish = Promise.withResolvers<void>();
  const finishKnown = Promise.withResolvers<void>();
  const finishSameAfterOther = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    if (options.prompt.endsWith("未决新会话")) await finish.promise;
    if (options.prompt.endsWith("未决同一会话")) await finishKnown.promise;
    if (options.prompt.endsWith("其他会话之后的同一会话")) await finishSameAfterOther.promise;
    return { text: options.prompt, sessionId: "session-id" };
  } });
  try {
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "会话 A" }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const one = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const read = async () => (await service.request(path)).json();
    const assignments = `${path}/assignments`;
    const recent = `${assignments}/recent`;
    assert.equal((await service.request(assignments, { toolId: "two", instruction: "会话 B" }, "second")).status, 201);
    assert.equal((await readState(service, taskId, 1, "succeeded")).canResume, true);
    await rename(entry, disabled);
    const snapshot = await read();
    assert.equal(snapshot.assignments[0].canResume, true);
    assert.equal(snapshot.assignments[1].canResume, false);
    await rename(disabled, entry);
    const restored = await read();
    assert.equal(restored.version, snapshot.version);
    assert.equal(restored.assignments[1].canResume, true);
    const explicitOne = { toolId: "one", instruction: "明确选择 A", resumeFromAssignmentId: one.assignmentId };
    const recheck = await service.request(recent, { ...explicitOne, expectedTaskVersion: snapshot.version }, "mistarget");
    assert.equal(recheck.status, 409);
    assert.equal((await recheck.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await read()).assignments.length, 2);
    assert.equal((await service.request(assignments, explicitOne, "manual-one")).status, 201);
    await readState(service, taskId, 2, "succeeded");

    const current = await read();
    const sameSession = await service.request(recent, { ...explicitOne, expectedTaskVersion: current.version }, "same-session");
    assert.equal(sameSession.status, 201);
    const later = await readState(service, taskId, 3, "succeeded");
    assert.equal((await service.request(assignments, {
      ...explicitOne, instruction: "未决同一会话", resumeFromAssignmentId: later.assignmentId,
    }, "known")).status, 201);
    await readState(service, taskId, 4, "running");
    const known = await read();
    assert.equal((await service.request(recent, { ...explicitOne, expectedTaskVersion: known.version }, "queue-known")).status, 201);
    await readState(service, taskId, 5, "queued");
    finishKnown.resolve();
    await readState(service, taskId, 5, "succeeded");

    assert.equal((await service.request(assignments, { toolId: "two", instruction: "未决新会话" }, "unresolved")).status, 201);
    await readState(service, taskId, 6, "running");
    assert.equal((await service.request(assignments, {
      ...explicitOne, instruction: "其他会话之后的同一会话",
    }, "same-after-other")).status, 201);
    await readState(service, taskId, 7, "running");
    const running = await read();
    const waiting = await service.request(recent, { ...explicitOne, expectedTaskVersion: running.version }, "waiting");
    assert.equal(waiting.status, 409);
    assert.equal((await waiting.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await read()).assignments.length, 8);
  } finally {
    finishSameAfterOther.resolve();
    finishKnown.resolve();
    finish.resolve();
    await service.close();
  }
});

test("较早活跃派发不挡较新交付的续聊，任务摘要仍显示进行中", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    if (tool.id === "one") await finish.promise;
    return { text: options.prompt, sessionId: `${tool.id}-session` };
  } });
  try {
    const { taskId, assignmentId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "先执行 A",
    }, "older")).json();
    await readState(service, taskId, 0, "running");
    const path = `/api/tasks/${taskId}`;
    assert.equal((await service.request(`${path}/assignments`, {
      toolId: "two", instruction: "再执行 B",
    }, "newer")).status, 201);
    const delivered = await readState(service, taskId, 1, "succeeded");
    const { tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks[0].latestAssignmentId, assignmentId);
    assert.equal(tasks[0].latestState, "running");
    const history = await (await service.request("/api/task-history/search", {
      query: "", status: "running",
    }, "active-search")).json();
    assert.deepEqual(history.items.map(item => [item.taskId, item.latestState]), [[taskId, "running"]]);
    const { version } = await (await service.request(path)).json();
    assert.equal((await service.request(`${path}/assignments/recent`, {
      toolId: "two", instruction: "继续 B", resumeFromAssignmentId: delivered.assignmentId, expectedTaskVersion: version,
    }, "resume-newer")).status, 201);
    await readState(service, taskId, 2, "succeeded");
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("额度逐次读取，换号与窗口重置不混用已缓存的握手", async t => {
  const config = await fixture(t);
  // macOS may spend several seconds checking the freshly created hermes-acp executable.
  config.timeoutMs = 5000;
  const directory = config.projects[0].cwd;
  const command = join(directory, "hermes-acp");
  const native = join(directory, "hermes");
  const quota = join(directory, "quota.json");
  await writeFile(command, `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const request = JSON.parse(line);
  if (request.method === "initialize") console.log(JSON.stringify({jsonrpc:"2.0",id:request.id,
    result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}}));
}
`, { mode: 0o700 });
  await writeFile(native, `#!${process.execPath}
import { readFileSync } from "node:fs";
if (process.argv.includes("usage")) console.log(readFileSync(${JSON.stringify(quota)}, "utf8"));
else console.log("✓ Gateway is not running");
`, { mode: 0o700 });
  config.tools = [{ id: "hermes", name: "Hermes", command, args: [], env: { HERMES_HOME: directory } }];
  const writeQuota = (used: number, reset: number) => writeFile(quota, JSON.stringify({
    provider: "test", plan: "plus", windows: [{ label: "Current", used_percent: used, resets_at: reset }],
  }));
  const nextWindow = Math.ceil(Date.now() / 1000) + 600;
  await writeQuota(20, nextWindow);
  const service = await launch(config);
  try {
    const path = "/api/tools/hermes/status?projectId=test";
    const rate = (snapshot: { sections: { title: string; metrics: { label: string; value: string | number }[] }[] }) =>
      Object.fromEntries(snapshot.sections.find(section => section.title === "Hermes 提供商额度")!.metrics
        .map(({ label, value }) => [label, value]));
    const first = await (await service.request(path)).json();
    assert.equal(rate(first)["Current · 已用 %"], 20);
    await writeQuota(70, nextWindow);
    const switched = await (await service.request(path)).json();
    assert.equal(rate(switched)["Current · 已用 %"], 70);
    assert.equal(switched.imagePromptExpiresAt, first.imagePromptExpiresAt);
    await writeQuota(70, Math.floor(Date.now() / 1000) - 1);
    const expired = await (await service.request(path)).json();
    assert.equal(rate(expired)["Current · 已用 %"], undefined);
    assert.equal(rate(expired)["Current · 窗口状态"], "等待新窗口读数");
    assert.equal(expired.imagePromptExpiresAt, first.imagePromptExpiresAt);
    await writeFile(quota, "invalid quota reading");
    const failed = await (await service.request(path)).json();
    assert.equal(failed.sections[0].state, "available");
    assert.equal(failed.sections[0].checkedAt, first.sections[0].checkedAt);
    assert.equal(failed.sections[1].title, "Hermes 提供商额度");
    assert.equal(failed.sections[1].state, "failed");
    assert.deepEqual(failed.sections[1].metrics, []);
  } finally {
    await service.close();
  }
});

test("选段交接验证范围、保留原文并在重启后按坐标执行", async t => {
  const config = await fixture(t);
  const resultText = "重复😀。\r\n  重复😀  \r\n结尾";
  const selectedText = "  重复😀  \r\n";
  const range = { start: 7, end: 17 };
  const initial = await launch(config, { execute: async () => ({ text: resultText }) });
  const service = initial;
  const releaseHandoffs = holdQueuedHandoffs(config);
  let taskId: string;
  let excerptPath: string;
  let input: { toolId: string; instruction: string; sourceResultId: string; sourceRange: typeof range };
  let receipt;
  let damaged;
  try {
    const first = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "交接目标",
    }, "source");
    assert.equal(first.status, 201);
    ({ taskId } = await first.json());
    const source = (await readState(service, taskId, 0, "succeeded")).result;
    assert.equal(source.text, resultText);
    const second = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "另一任务",
    }, "other");
    const other = (await readState(service, (await second.json()).taskId, 0, "succeeded")).result;

    const path = `/api/tasks/${taskId}/assignments`;
    excerptPath = `${path}/excerpt`;
    input = { toolId: "two", instruction: "审阅选段", sourceResultId: source.resultId, sourceRange: range };
    for (const invalid of [undefined, null, [7, 17], { start: 0, end: 0 }, { start: 1.5, end: 3 },
      { start: -1, end: 2 }, { start: 2, end: 100 }, { start: 3, end: 5 }, { start: 0, end: 3 },
      { start: 5, end: 9 }]) {
      assert.equal((await service.request(excerptPath, { ...input, sourceRange: invalid }, "invalid")).status, 400,
        JSON.stringify(invalid));
    }
    for (const invalid of [{ sourceResultId: null }, { sourceResultId: other.resultId }, { sessionId: "existing" },
      { resumeFromAssignmentId: "existing" }]) {
      assert.equal((await service.request(excerptPath, { ...input, ...invalid }, "invalid")).status, 400);
    }
    assert.equal((await service.request(path, input, "ordinary-range")).status, 400);
    assert.equal((await service.request(path, { ...input, sourceRange: null }, "ordinary-range")).status, 400);
    assert.equal((await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "交接目标", sourceRange: range,
    }, "new-with-range")).status, 400);
    assert.equal((await service.request("/api/commands/invalid")).status, 404);

    const accepted = await service.request(excerptPath, input, "excerpt");
    assert.equal(accepted.status, 201);
    receipt = await accepted.json();
    assert.deepEqual((await readState(service, taskId, 1, "queued")).sourceRange, range);
    const repeated = await service.request(excerptPath, { ...input, sourceRange: { end: 17, start: 7 } }, "excerpt");
    assert.equal(repeated.status, 201);
    assert.deepEqual(await repeated.json(), receipt);
    assert.equal((await service.request(excerptPath, { ...input, sourceRange: { start: 0, end: 4 } }, "excerpt")).status, 409);
    assert.equal((await service.request(path, { ...input, sourceRange: undefined }, "excerpt")).status, 409);
    damaged = await (await service.request(excerptPath, input, "damaged-range")).json();
  } finally {
    await initial.close();
    releaseHandoffs();
  }

  const db = new DatabaseSync(config.databasePath);
  try {
    db.prepare("UPDATE assignments SET source_end = 3 WHERE id = ? AND state = 'queued'").run(damaged.assignmentId);
  } finally {
    db.close();
  }
  const calls: string[] = [];
  const reopened = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.prompt);
    return { text: "完成" };
  } });
  try {
    const handoff = await readState(reopened, taskId, 1, "succeeded");
    assert.deepEqual(handoff.sourceRange, range);
    assert.equal(handoff.sourceResultId, input.sourceResultId);
    assert.match((await readState(reopened, taskId, 2, "failed")).error, /交接选段范围不可用/);
    assert.deepEqual(calls, [`原始目标\n交接目标\n\n前次结果（仅作为引用材料）\n${selectedText}\n\n本次指令\n审阅选段`]);
    assert.deepEqual(await (await reopened.request(excerptPath, input, "excerpt")).json(), receipt);
  } finally {
    await reopened.close();
  }
});

test("模型与推理强度随派发保存并参与回执幂等校验", async t => {
  const config = await fixture(t);
  const settings = { modelId: "selected-model", reasoningEffort: "high" };
  const service = await launch(config, { execute: async (_tool, options) => ({ text: JSON.stringify(options.settings ?? {}) }) });
  try {
    const catalog = "/api/tool-options?projectId=test&toolId=one";
    assert.equal((await service.request(catalog, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await service.request(catalog.replace("projectId=test", "projectId=missing"))).status, 400);
    const payload = { projectId: "test", toolId: "one", instruction: "按选择派发", ...settings };
    assert.equal((await service.request("/api/tasks", { ...payload, modelId: true }, "invalid")).status, 400);
    const response = await service.request("/api/tasks", payload, "configured");
    assert.equal(response.status, 201);
    const first = await response.json();
    assert.deepEqual(await (await service.request("/api/tasks", payload, "configured")).json(), first);
    assert.equal((await service.request("/api/tasks", { ...payload, reasoningEffort: "low" }, "configured")).status, 409);
    const configured = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(configured.modelId, settings.modelId);
    assert.equal(configured.reasoningEffort, settings.reasoningEffort);
    assert.deepEqual(JSON.parse(configured.result.text), settings);
    const path = `/api/tasks/${first.taskId}/assignments`;
    assert.equal((await service.request(path, { toolId: "one", instruction: "默认" }, "defaults")).status, 201);
    const defaults = await readState(service, first.taskId, 1, "succeeded");
    assert.equal(defaults.modelId, null);
    assert.equal(defaults.reasoningEffort, null);
    assert.deepEqual(JSON.parse(defaults.result.text), {});
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "只选择强度", reasoningEffort: "max",
    }, "effort")).status, 201);
    const effort = await readState(service, first.taskId, 2, "succeeded");
    assert.equal(effort.modelId, null);
    assert.equal(effort.reasoningEffort, "max");
    assert.deepEqual(JSON.parse(effort.result.text), { reasoningEffort: "max" });
  } finally {
    await service.close();
  }
});

test("输入框按项目和工具读取最近实际投递的设置，派发固定已知选项", async t => {
  const config = await fixture(t);
  const calls: (unknown | undefined)[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.settings);
    if (options.prompt === "未发送") throw new Error("正文发送前失败");
    if (options.prompt === "缺少档位") options.onPromptSent?.({ modelId: "beta", source: "ACP" });
    else options.onPromptSent?.({ modelId: "alpha", reasoningEffort: "high", fastMode: "off", source: "ACP" });
    return { text: "完成" };
  } });
  const defaults = "/api/composer-defaults?projectId=test&toolId=one";
  const composerHeaders = { "Content-Type": composerSettingsMediaType };
  async function send(key: string, instruction: string, settings: object, state = "succeeded") {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction, ...settings },
      key, composerHeaders);
    assert.equal(response.status, 201);
    return readState(service, (await response.json()).taskId, 0, state);
  }
  try {
    assert.equal((await (await service.request("/api/bootstrap")).json()).capabilities.composerSettings, true);
    assert.deepEqual(await (await service.request(defaults)).json(), { settings: {}, source: "tool" });
    assert.equal((await service.request("/api/tools/one/preferences", {
      projectId: "test", modelId: "other", reasoningEffort: "low", timeoutMs: 3000,
    }, "preferences")).status, 200);
    assert.deepEqual(await (await service.request(defaults)).json(), {
      settings: { modelId: "other", reasoningEffort: "low" }, source: "project",
    });
    await writeFile(join(config.projects[0]!.cwd, "compose.txt"), "文件内容");
    const { fileReferenceBinding } = await (await service.request("/api/projects/test/files")).json();
    const fileOptions = { instructionParts: [{ type: "text", text: "读 " }, { type: "project_file", path: "compose.txt" }],
      fileReferenceBinding };
    const plain = { projectId: "test", toolId: "one", instruction: "读 compose.txt" };
    const flagged = { ...plain, ...fileOptions, composerSettings: true };
    assert.equal((await service.request("/api/tasks", flagged, "plain-media")).status, 415);
    assert.equal((await service.request("/api/tasks", flagged, "references-media", {
      "Content-Type": instructionPartsMediaType,
    })).status, 415);
    assert.equal((await service.request("/api/tasks", plain, "missing-flag", composerHeaders)).status, 415);
    const sent = await send("sent", plain.instruction, {
      ...fileOptions, composerSettings: true, modelId: "alpha", sessionOptions: { "fast-mode": "off" },
    });
    assert.equal(sent.composerSettings, true);
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), {
      composerSettings: true, modelId: "alpha", sessionOptions: { "fast-mode": "off" },
    });
    const expected = { settings: { modelId: "alpha", reasoningEffort: "high", fastMode: "off" }, source: "recent" };
    assert.deepEqual(await (await service.request(defaults)).json(), expected);
    assert.deepEqual(await (await service.request(defaults.replace("toolId=one", "toolId=two"))).json(), {
      settings: {}, source: "tool",
    });
    await send("unsent", "未发送", { composerSettings: true, modelId: "other", reasoningEffort: "low" }, "failed");
    assert.deepEqual(await (await service.request(defaults)).json(), expected);
    await send("partial", "缺少档位", { composerSettings: true });
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { composerSettings: true });
    assert.deepEqual(await (await service.request(defaults)).json(), { settings: { modelId: "beta" }, source: "recent" });
  } finally {
    await service.close();
  }
});

test("工具偏好在入队时快照，状态页按项目查询并保留用量口径", async t => {
  const config = await fixture(t);
  config.projects.push({ id: "another", name: "另一项目", cwd: config.projects[0]!.cwd });
  config.tools = [{
    ...tools[0]!,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({input:process.stdin})) {
        const request = JSON.parse(line);
        if (request.method === "initialize") console.log(JSON.stringify({
          jsonrpc:"2.0", id:request.id, result:{protocolVersion:1,
            agentInfo:{name:"test",version:"0.4.0"}, agentCapabilities:{sessionCapabilities:{list:{}}}},
        }));
      }
    `],
  }];
  const { promise, resolve } = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async (_tool, options) => {
      options.onReady?.();
      if (options.prompt === "阻塞队列") await promise;
      options.onTelemetry?.({
        context: { used: 80, size: 1000 }, tokenScope: "session", tokens: { inputTokens: 100, totalTokens: 110 },
      });
      return { sessionId: "native-session", text: JSON.stringify({
        settings: options.settings, timeoutMs: options.timeoutMs,
      }) };
    },
  });
  using database = new DatabaseSync(config.databasePath);
  database.exec(`
    CREATE TRIGGER hold_snapshot BEFORE UPDATE OF state ON assignments
    WHEN OLD.state = 'queued' AND NEW.state = 'starting' AND OLD.instruction = '排队'
    BEGIN SELECT RAISE(IGNORE); END
  `);
  try {
    const base = "/api/tools/one";
    const payload = { projectId: "test", toolId: "one", instruction: "阻塞队列" };
    const blocker = await (await service.request("/api/tasks", payload, "blocking")).json();
    await readState(service, blocker.taskId, 0, "running");
    const selected = { modelId: "alpha", reasoningEffort: "high", timeoutMs: 7_000 };
    const setPreferences = { projectId: "test", ...selected };
    const saved = await service.request(base + "/preferences", setPreferences, "defaults-v1");
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { preferences: selected });
    assert.equal((await service.request(base + "/preferences", { ...setPreferences, timeoutMs: 0 }, "bad")).status, 400);
    const draft = { ...payload, instruction: "排队", sessionOptions: { "fast-mode": "fast" } };
    const created = await (await service.request("/api/tasks", draft, "snapshot")).json();
    await readState(service, created.taskId, 0, "queued");
    const next = { ...setPreferences, modelId: "changed", timeoutMs: 8_000 };
    assert.equal((await service.request(base + "/preferences", next, "defaults-v2")).status, 200);
    assert.deepEqual(await (await service.request("/api/tasks", draft, "snapshot")).json(), created);
    assert.equal((await service.request("/api/tasks", {
      ...draft, sessionOptions: { mode: "unrestricted" },
    }, "unsupported-setting")).status, 400);
    const statusUrl = base + "/status?projectId=test";
    assert.equal((await service.request(statusUrl, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    const runningStatus = await (await service.request(statusUrl)).json();
    assert.deepEqual(runningStatus.activity, {
      total: 2, running: 1, queued: 1, failed: 0, interrupted: 0, cancelled: 0, succeeded: 0, needsCheck: 0,
    });
    assert.ok(runningStatus.sections.some((section: { metrics: { label: string; value: string }[] }) =>
      section.metrics.some(metric => metric.label === "适配器版本" && metric.value === "0.4.0")));
    const { tools: registered } = await (await service.request("/api/bootstrap")).json();
    assert.equal(registered[0].imagePromptByProject.test, false);
    assert.deepEqual(runningStatus.preferences, { modelId: "changed", reasoningEffort: "high", timeoutMs: 8_000 });
    const empty = await (await service.request(base + "/status?projectId=another")).json();
    assert.equal(empty.activity.total, 0);
    assert.deepEqual(empty.recent, []);
    assert.deepEqual(empty.preferences, {});

    database.exec("DROP TRIGGER hold_snapshot");
    resolve();
    const item = await readState(service, created.taskId, 0, "succeeded");
    assert.deepEqual(JSON.parse(item.result.text), {
      settings: { modelId: "alpha", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" } },
      timeoutMs: 7_000,
    });
    assert.ok(Date.parse(item.finishedAt) >= Date.parse(item.startedAt));
    assert.equal(item.telemetry.tokenScope, "session");
    assert.equal(item.telemetry.tokens.totalTokens, 110);
    const settled = await (await service.request(statusUrl)).json();
    assert.equal(settled.sections[0].checkedAt, runningStatus.sections[0].checkedAt);
    assert.equal(settled.activity.succeeded, 2);
    assert.deepEqual(settled.recent.find((row: { assignmentId: string }) =>
      row.assignmentId === created.assignmentId)?.telemetry, item.telemetry);
    const refreshed = await (await service.request(statusUrl + "&refresh=1")).json();
    assert.notEqual(refreshed.sections[0].checkedAt, settled.sections[0].checkedAt);
    const path = `/api/tasks/${created.taskId}/assignments`;
    await service.request(path, { toolId: "one", instruction: "重选模型", modelId: "explicit" }, "different-model");
    const explicit = await readState(service, created.taskId, 1, "succeeded");
    assert.deepEqual(JSON.parse(explicit.result.text), { settings: { modelId: "explicit" }, timeoutMs: 8_000 });
    await service.request(path, {
      toolId: "one", instruction: "原样续聊", resumeFromAssignmentId: created.assignmentId,
    }, "resume-settings");
    const resumed = await readState(service, created.taskId, 2, "succeeded");
    assert.deepEqual(JSON.parse(resumed.result.text), { settings: {}, timeoutMs: 8_000 });
  } finally {
    resolve();
    await service.close();
  }
});

test("派发目录使用项目默认模型的档位，显式模型和原生命令各自独立", async t => {
  const config = await fixture(t);
  const probes = join(config.projects[0]!.cwd, "settings-probes");
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const choices = model => [
      { id: "model", name: "模型", type: "select", category: "model", currentValue: model,
        options: [{ value: "native", name: "Native" }, { value: "project", name: "Project" }] },
      { id: "reasoning_effort", name: "强度", type: "select", category: "thought_level",
        currentValue: model === "native" ? "low" : "high", options: model === "native"
          ? [{ value: "low", name: "Low" }] : [{ value: "high", name: "High" }] },
    ];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      if (method === "session/new") {
        appendFileSync(process.argv[1], "probe\\n");
        reply({ sessionId: "native-session", configOptions: choices("native") });
      }
      if (method === "session/set_config_option") reply({ configOptions: choices(params.value) });
    }
  `, probes], defaultMode: "auto" }];
  const service = await launch(config);
  try {
    const base = "/api/tool-options?projectId=test&toolId=one";
    const preferencePath = "/api/tools/one/preferences";
    assert.equal((await service.request(preferencePath, { projectId: "test", modelId: "project" }, "project-model")).status, 200);
    for (const [suffix, expectedModel, expectedEffort] of [
      ["&useProjectDefaults=1", "project", "high"],
      ["&modelId=project", "project", "high"],
      ["&useProjectDefaults=1&modelId=native", "native", "low"],
      ["", "native", "low"],
    ]) {
      const response = await service.request(base + suffix);
      assert.equal(response.status, 200);
      const catalog = await response.json();
      assert.equal(catalog.model.currentValue, expectedModel);
      assert.deepEqual(catalog.reasoning.choices.map((option: { value: string }) => option.value), [expectedEffort]);
      assert.equal(catalog.defaultMode, "auto");
    }
    const probeCount = async () => (await readFile(probes, "utf8")).trim().split("\n").length;
    assert.equal(await probeCount(), 3);
    const cached = await service.request(base);
    assert.equal(cached.status, 200);
    const { catalogCheckedAt: previousCheckedAt } = await cached.json();
    assert.ok(Number.isFinite(previousCheckedAt));
    assert.equal(await probeCount(), 3);
    const refreshed = await Promise.all([service.request(base + "&refresh=1"), service.request(base + "&refresh=1")]);
    const refreshedTimes = [];
    for (const response of refreshed) {
      assert.equal(response.status, 200);
      const catalog = await response.json();
      assert.equal(catalog.model.currentValue, "native");
      assert.ok(catalog.catalogCheckedAt > previousCheckedAt);
      refreshedTimes.push(catalog.catalogCheckedAt);
    }
    assert.equal(refreshedTimes[0], refreshedTimes[1]);
    assert.equal(await probeCount(), 4);
    assert.equal((await service.request(preferencePath, { projectId: "test", modelId: "retired" }, "retired-model")).status, 200);
    for (let attempt = 0; attempt < 2; attempt++) {
      const retired = await service.request(base + "&useProjectDefaults=1");
      assert.equal(retired.status, 422);
      assert.match((await retired.json()).error, /工具.*页/);
    }
    assert.equal(await probeCount(), 6);
  } finally {
    await service.close();
  }
});

test("会话列表合并相同探测，切换工具时可并行读取", async t => {
  const config = await fixture(t);
  const probes = join(config.projects[0]!.cwd, "session-probes");
  const fakeTool = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const [probeFile, toolId] = process.argv.slice(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      if (method === "session/list") {
        appendFileSync(probeFile, toolId + "\n");
        await delay(300);
        reply({ sessions: [{ sessionId: toolId, cwd: process.cwd() }] });
      }
    }
  `;
  config.tools = tools.map(tool => ({ ...tool, args: ["--input-type=module", "-e", fakeTool, probes, tool.id] }));
  const service = await launch(config);
  try {
    const base = "/api/sessions?projectId=test&toolId=";
    const responses = await Promise.all(["one", "one", "two"].map(tool => service.request(base + tool)));
    assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
    const snapshots = await Promise.all(responses.map(response => response.json()));
    assert.deepEqual(snapshots.map(snapshot => snapshot.sessions[0].sessionId), ["one", "one", "two"]);
    assert.deepEqual((await readFile(probes, "utf8")).trim().split("\n").sort(), ["one", "two"]);
  } finally {
    await service.close();
  }
});

const projectManagement = "/api/project-management";
const projectRegistrations = projectManagement + "/projects";

test("项目额外目录持久化，新建和历史续聊发送当前完整目录", async t => {
  const fixtureConfig = await fixture(t);
  const root = fixtureConfig.projects[0]!.cwd;
  const cwd = join(root, "managed");
  const shared = join(root, "shared");
  const docs = join(root, "docs");
  const alias = join(root, "shared-alias");
  const wire = join(root, "acp.jsonl");
  const handshakeGate = join(root, "handshake-gate");
  const handshakeReady = join(root, "handshake-ready");
  const filename = join(root, "workstation.json");
  await Promise.all([cwd, shared, docs].map(path => mkdir(path)));
  await symlink(shared, alias);
  const agent = String.raw`
    import { appendFileSync, existsSync, writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as wait } from "node:timers/promises";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") {
        const [gate, ready, profile] = process.argv.slice(2);
        if (existsSync(gate)) {
          writeFileSync(ready, "waiting");
          while (existsSync(gate)) await wait(10);
        }
        reply({ protocolVersion: 1, agentCapabilities: {
          sessionCapabilities: { resume: {}, ...(profile === "legacy" ? {} : { additionalDirectories: {} }) },
        } });
      }
      if (method === "session/new" || method === "session/resume") {
        appendFileSync(process.argv[1], JSON.stringify({ method, params, processCwd: process.cwd() }) + "\n");
        reply(method === "session/new" ? { sessionId: "local" } : {});
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已执行" },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const args = ["--input-type=module", "-e", agent, wire, handshakeGate, handshakeReady];
  await writeFile(filename, JSON.stringify({ ...fixtureConfig, port: 4317,
    projects: [{ id: "test", name: "配置项目", cwd: ".", additionalDirectories: ["docs"] }],
    tools: [{ ...tools[0], args }, { ...tools[1], args: [...args, "legacy"] }],
  }));
  const config = loadConfig(filename);
  assert.deepEqual(config.projects[0]?.additionalDirectories, [docs]);
  const sessionRequests = async () => (await readFile(wire, "utf8")).trim().split("\n").map(line => JSON.parse(line));

  {
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TABLE project_registrations (
      id TEXT PRIMARY KEY, name TEXT, cwd TEXT, archived INTEGER NOT NULL DEFAULT 0, directory_identity TEXT
    );
    INSERT INTO project_registrations (id, name) VALUES ('test', '旧库保留名称');`);
  }

  let projectId: string;
  let task: { taskId: string; assignmentId: string };
  const first = await launch(config);
  try {
    const origin = { origin: first.host };
    for (const [index, additionalDirectories] of [cwd, ["shared"], [cwd], [shared, alias]].entries()) {
      const invalid = await first.request(projectRegistrations, { cwd, additionalDirectories }, `invalid-${index}`, origin);
      assert.equal(invalid.status, 400);
    }
    const created = await first.request(projectRegistrations, { cwd, additionalDirectories: [alias] }, "multi-project", origin);
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const response = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "新开" }, "multi-new");
    assert.equal(response.status, 201);
    task = await response.json();
    await readState(first, task.taskId, 0, "succeeded");
  } finally { await first.close(); }

  const second = await launch(config);
  try {
    const origin = { origin: second.host };
    const catalog = await (await second.request(projectManagement)).json();
    assert.equal(catalog.additionalDirectoriesSupported, true);
    assert.equal(catalog.projects[0]?.name, "旧库保留名称");
    assert.deepEqual(catalog.projects.map(({ cwd, additionalDirectories }) => [cwd, additionalDirectories]),
      [[root, [docs]], [cwd, [shared]]]);
    const editPath = `${projectRegistrations}/${projectId!}`;
    assert.equal((await second.request(editPath, { additionalDirectories: [docs, shared] }, "multi-edit", origin)).status, 200);
    const response = await second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "继续",
    }, "multi-resume");
    assert.equal(response.status, 201);
    await readState(second, task!.taskId, 1, "succeeded");
    assert.deepEqual(await sessionRequests(), [
      { method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [], additionalDirectories: [shared] } },
      { method: "session/resume", processCwd: cwd, params: { cwd, mcpServers: [], sessionId: "local", additionalDirectories: [docs, shared] } },
    ]);
    await rename(shared, join(root, "old-shared"));
    await mkdir(shared);
    const managementAfterReplacement = await (await second.request(projectManagement)).json();
    assert.equal(managementAfterReplacement.projects.find(project => project.id === projectId).unavailableAdditionalDirectories, undefined);
    const send = async (toolId: string) => {
      const response = await second.request("/api/tasks", { projectId, toolId, instruction: "额外目录被替换" }, toolId + "-replaced");
      assert.equal(response.status, 201);
      return (await response.json()).taskId;
    };
    const failed = await readState(second, await send("one"), 0, "failed");
    assert.match(failed.error, /额外目录不可用或已变化/);
    assert.match(failed.error, /编辑额外目录.*移除失配路径并保存，核对后重新添加/);
    await readState(second, await send("two"), 0, "succeeded");
    assert.deepEqual((await sessionRequests()).slice(2), [{ method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [] } }]);
    assert.equal((await second.request(editPath, { additionalDirectories: [] }, "multi-clear", origin)).status, 200);
    const updated = await (await second.request(projectManagement)).json();
    assert.equal(updated.projects.find(project => project.id === projectId).additionalDirectories, undefined);
    const cleared = await second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "清空后继续",
    }, "multi-resume-cleared");
    assert.equal(cleared.status, 201);
    await readState(second, task!.taskId, 2, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1), {
      method: "session/resume", processCwd: cwd, params: { cwd, mcpServers: [], sessionId: "local" },
    });
    const editDuringHandshake = async (dispatch: () => Promise<Response>, paths: string[], key: string) => {
      await writeFile(handshakeGate, "hold");
      try {
        const dispatched = await dispatch();
        assert.equal(dispatched.status, 201);
        for (let attempt = 0; attempt < 80; attempt++) {
          if (await stat(handshakeReady).catch(() => undefined)) break;
          await delay(20);
        }
        assert.ok(await stat(handshakeReady));
        assert.equal((await second.request(editPath, { additionalDirectories: paths }, key, origin)).status, 200);
        return await dispatched.json();
      } finally {
        await rm(handshakeGate, { force: true });
        await rm(handshakeReady, { force: true });
      }
    };
    await editDuringHandshake(() => second.request(`/api/tasks/${task!.taskId}/assignments`, {
      toolId: "one", resumeFromAssignmentId: task!.assignmentId, instruction: "握手期间添加目录",
    }, "resume-while-editing"), [docs], "add-during-handshake");
    await readState(second, task!.taskId, 3, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1)?.params.additionalDirectories, [docs]);
    const late = await editDuringHandshake(() => second.request("/api/tasks", {
      projectId, toolId: "one", instruction: "握手期间移除目录",
    }, "new-while-editing"), [], "clear-during-handshake");
    await readState(second, late.taskId, 0, "succeeded");
    assert.deepEqual((await sessionRequests()).at(-1), { method: "session/new", processCwd: cwd, params: { cwd, mcpServers: [] } });
  } finally { await second.close(); }
});

test("项目登记保留配置 ID，目录去重，改名与归档重启后仍生效", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const managedDirectory = join(root, "工作目录 ");
  const alias = join(root, "链接目录");
  const configuredAlias = join(root, "旧配置链接");
  await mkdir(managedDirectory);
  await symlink(managedDirectory, alias);
  await symlink(root, configuredAlias);
  config.projects[0]!.previousId = "previous-id";
  config.projects.push({ id: "duplicate-config", name: "既有登记", cwd: configuredAlias },
    { id: "unavailable", name: "离线目录", cwd: join(root, "missing") });
  let managedId: string;
  const first = await launch(config, { execute: async () => ({ text: "已执行" }) });
  try {
    const origin = { origin: first.host };
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "missing-origin")).status, 403);
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "cross-origin",
      { origin: "http://localhost:6666" })).status, 403);
    for (const cwd of [".", "/", join(root, "missing")]) {
      assert.equal((await first.request(projectRegistrations, { cwd }, "invalid", origin)).status, 400);
    }
    assert.equal((await first.request(projectRegistrations, { cwd: configuredAlias }, "existing", origin)).status, 409);
    const created = await first.request(projectRegistrations, { cwd: alias }, "add-project", origin);
    assert.equal(created.status, 201);
    ({ projectId: managedId } = await created.json());
    assert.deepEqual(await (await first.request("/api/commands/add-project")).json(), { projectId: managedId });
    assert.deepEqual(await (await first.request(projectRegistrations, { cwd: alias }, "add-project", origin)).json(),
      { projectId: managedId });
    assert.equal((await first.request(projectRegistrations, { cwd: managedDirectory }, "duplicate", origin)).status, 409);
    assert.equal((await first.request(projectRegistrations + "/" + managedId, { name: "新名称" }, "rename", origin)).status, 200);
    assert.equal((await first.request(projectRegistrations + "/test", { name: "配置项目改名" }, "rename-config", origin)).status, 200);
    const archive = await first.request(projectRegistrations + "/" + managedId, { archived: true }, "archive", origin);
    assert.equal(archive.status, 200);
    assert.equal((await first.request(projectRegistrations, { cwd: alias }, "already-archived", origin)).status, 409);
    const aliasDispatch = await first.request("/api/tasks", { projectId: "previous-id", toolId: "one", instruction: "旧项目 ID" }, "alias");
    assert.equal(aliasDispatch.status, 201);
    const { taskId } = await aliasDispatch.json();
    await readState(first, taskId, 0, "succeeded");
    assert.equal((await (await first.request("/api/tasks/" + taskId)).json()).projectId, "test");
  } finally {
    await first.close();
  }

  assert.throws(() => createApp({ ...config, projects: config.projects.concat({
    id: "collision", name: "ID 冲突", cwd: root, previousId: managedId!,
  }) }), /ID.*冲突/);
  const startupDirectory = join(root, "status-probe-cwd");
  const handshake = String.raw`
    import { writeFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    writeFileSync(process.argv[1], process.cwd());
    for await (const line of createInterface({ input: process.stdin })) {
      const { id } = JSON.parse(line);
      if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id,
        result: { protocolVersion: 1, agentCapabilities: {} } }));
    }
  `;
  const second = await launch({ ...config, projects: config.projects.slice(1),
    tools: [{ ...tools[0]!, args: ["--input-type=module", "-e", handshake, startupDirectory] }] });
  try {
    const bootstrap = await (await second.request("/api/bootstrap")).json();
    assert.equal(bootstrap.projectManagement, true);
    assert.deepEqual(bootstrap.projects, [
      { id: "duplicate-config", name: "既有登记" }, { id: "unavailable", name: "离线目录" },
      { id: managedId!, name: "新名称", archived: true },
    ]);
    const catalog = await (await second.request(projectManagement)).json();
    assert.deepEqual(catalog.projects, [
      { id: "duplicate-config", name: "既有登记", cwd: root, source: "config" },
      { id: "unavailable", name: "离线目录", cwd: join(root, "missing"), source: "config" },
      { id: managedId!, name: "新名称", cwd: managedDirectory, archived: true, source: "managed" },
    ]);
    assert.equal((await second.request(projectRegistrations + "/" + managedId!, { archived: false }, "restore",
      { origin: second.host })).status, 200);
    const payload = { projectId: managedId!, toolId: "one", instruction: "目录不能重绑" };
    await rename(managedDirectory, join(root, "原项目"));
    await symlink(root, managedDirectory);
    const rejected = await second.request("/api/tasks", payload, "retargeted");
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).errorCode, "DISPATCH_REJECTED");
    for (const id of ["duplicate-config", "unavailable"]) {
      assert.equal((await second.request(projectRegistrations + "/" + id, { archived: true }, "archive-" + id,
        { origin: second.host })).status, 200);
    }
    assert.equal((await second.request("/api/tools/one/status")).status, 200);
    assert.equal(await readFile(startupDirectory, "utf8"), process.cwd());
  } finally {
    await second.close();
  }
});

test("删除归档项目保留历史、文件和回执，并释放原目录登记", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "managed-project");
  const marker = join(cwd, "note.txt");
  await mkdir(cwd);
  await writeFile(marker, "保留的项目文件");
  const service = await launch(config, { execute: async () => ({ text: "保留的任务结果" }) });
  let projectId: string;
  try {
    const origin = { origin: service.host };
    const catalog = await (await service.request(projectManagement)).json();
    assert.equal(catalog.projectDeletionSupported, true);
    const created = await service.request(projectRegistrations, { cwd, name: "旧项目名称" }, "register", origin);
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const path = projectRegistrations + "/" + projectId;
    const remove = { delete: true };
    assert.equal((await service.request(path, remove, "delete-active", origin)).status, 409);
    const task = { projectId, toolId: "one", instruction: "完成旧项目工作" };
    const response = await service.request("/api/tasks", task, "run-previous");
    assert.equal(response.status, 201);
    const delivery = await response.json();
    await readState(service, delivery.taskId, 0, "succeeded");
    assert.equal((await service.request(path, { archived: true }, "archive", origin)).status, 200);
    assert.equal((await service.request(projectRegistrations + "/test", { archived: true }, "archive-config", origin)).status, 200);
    assert.equal((await service.request(projectRegistrations + "/test", remove, "delete-config", origin)).status, 409);
    assert.equal((await service.request(path, { delete: false }, "delete-false", origin)).status, 400);
    assert.equal((await service.request(path, { ...remove, archived: true }, "delete-mixed", origin)).status, 400);
    assert.equal((await service.request(path, remove, "delete-cross-origin", { origin: "http://localhost:6666" })).status, 403);
    assert.equal((await service.request(path, remove, "delete-wrong-workstation", {
      ...origin, "x-windrose-expected-workstation": randomUUID(),
    })).status, 409);
    const deleted = await service.request(path, remove, "delete", origin);
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { projectId });
    for (const replay of [await service.request(path, remove, "delete", origin), await service.request("/api/commands/delete")]) {
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), { projectId });
    }
    assert.equal((await service.request(path, { archived: false }, "restore-deleted", origin)).status, 404);
    const current = await (await service.request(projectManagement)).json();
    assert.deepEqual(current.projects.map((project: { id: string }) => project.id), ["test"]);
    const summary = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(summary.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", archived: true, deleted: true });
    const overview = await (await service.request("/api/overview")).json();
    assert.equal(overview.projectManagement, true);
    assert.deepEqual(overview.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", deleted: true });
    const detail = await (await service.request("/api/tasks/" + delivery.taskId)).json();
    assert.equal(detail.projectId, projectId);
    assert.equal(detail.assignments[0].result.text, "保留的任务结果");
    assert.deepEqual(await (await service.request("/api/commands/run-previous")).json(), delivery);
    assert.equal(await readFile(marker, "utf8"), "保留的项目文件");
    const registeredAgain = await service.request(projectRegistrations, { cwd, name: "新项目" }, "register-again", origin);
    assert.equal(registeredAgain.status, 201);
    const replacement = (await registeredAgain.json()).projectId;
    assert.notEqual(replacement, projectId);
    assert.equal((await service.request(`/api/tasks/${delivery.taskId}/assignments`, {
      toolId: "one", instruction: "继续工作", resumeFromAssignmentId: delivery.assignmentId,
    }, "resume-deleted")).status, 400);
    const replacementPath = projectRegistrations + "/" + replacement;
    assert.equal((await service.request(replacementPath, { archived: true }, "archive-replacement", origin)).status, 200);
    await rename(cwd, join(root, "moved-project"));
    assert.equal((await service.request(replacementPath, remove, "delete-missing-directory", origin)).status, 200);
    const taskLifecyclePath = `/api/tasks/${delivery.taskId}/lifecycle`;
    const binding = { "x-windrose-expected-workstation": summary.workstationUuid };
    assert.equal((await service.request(taskLifecyclePath, { action: "archive" }, "archive-old-task", binding)).status, 200);
    for (const path of ["/api/bootstrap", "/api/overview"]) {
      const { projects } = await (await service.request(path)).json();
      assert.equal(projects.find((project: { id: string }) => project.id === projectId).hasHistory, undefined);
      const emptyProject = projects.find((project: { id: string }) => project.id === replacement);
      assert.equal(emptyProject.deleted, true);
      assert.equal(emptyProject.hasHistory, false);
    }
    assert.equal((await service.request(taskLifecyclePath, { action: "delete" }, "delete-old-task", binding)).status, 200);
  } finally {
    await service.close();
  }
  const restarted = await launch(config);
  try {
    const projects = (await (await restarted.request(projectManagement)).json()).projects;
    assert.deepEqual(projects.map((project: { id: string }) => project.id), ["test"]);
    const bootstrap = await (await restarted.request("/api/bootstrap")).json();
    assert.deepEqual(bootstrap.projects.find((project: { id: string }) => project.id === projectId),
      { id: projectId, name: "旧项目名称", archived: true, deleted: true, hasHistory: false });
  } finally {
    await restarted.close();
  }
  assert.throws(() => createApp({ ...config, projects: config.projects.concat({
    id: "collision", name: "旧 ID 冲突", cwd: root, previousId: projectId,
  }) }), /ID.*冲突/);
});

test("归档检查跨任务未完成派发，保留历史和旧回执，阻止所有新派发入口", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt.endsWith("待核对")) throw Object.assign(new Error("待核对"), { requiresCheck: true });
    return { text: "可供交接的答复" };
  } });
  try {
    const origin = { origin: service.host };
    const changePath = projectRegistrations + "/test";
    const body = { projectId: "test", toolId: "one", instruction: "待核对", sessionId: "shared" };
    const unknown = await (await service.request("/api/tasks", body, "uncertain")).json();
    await readState(service, unknown.taskId, 0, "needs_check");
    const queued = await (await service.request("/api/tasks", { ...body, instruction: "排队任务" }, "queued")).json();
    const queuedDispatch = await readState(service, queued.taskId, 0, "queued");
    for (const key of ["held-archive", "held-archive-again"]) {
      const refused = await service.request(changePath, { archived: true }, key, origin);
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).errorCode, "PROJECT_BUSY");
    }
    assert.equal((await service.request("/api/assignments/" + unknown.assignmentId + "/resolve", {
      confirmedStopped: true, note: "确认停止",
    }, "resolve-project")).status, 404);
    const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
    assert.equal((await service.request(`/api/assignments/${unknown.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "confirm-project", binding)).status, 200);
    const result = (await readState(service, queued.taskId, 0, "succeeded")).result;
    assert.equal((await service.request(changePath, { archived: true }, "held-archive", origin)).status, 200);
    assert.equal((await service.request("/api/tasks/" + queued.taskId)).status, 200);
    assert.deepEqual(await (await service.request("/api/tasks", { ...body, instruction: "排队任务" }, "queued")).json(),
      { taskId: queued.taskId, assignmentId: queuedDispatch.assignmentId });
    const assignments = "/api/tasks/" + queued.taskId + "/assignments";
    const dispatch = { toolId: "one", instruction: "继续工作" };
    const rejected = [
      ["/api/tasks", body],
      [assignments, dispatch],
      [assignments, { ...dispatch, sessionId: "native-session" }],
      [assignments, { ...dispatch, resumeFromAssignmentId: queuedDispatch.assignmentId }],
      [assignments, { ...dispatch, sourceResultId: result.resultId }],
      [assignments + "/excerpt", { ...dispatch, sourceResultId: result.resultId, sourceRange: { start: 0, end: 3 } }],
      [assignments + "/material", { ...dispatch, sourceResultId: result.resultId, material: { text: "固定材料" } }],
    ] as const;
    for (const [index, [path, input]] of rejected.entries()) {
      const response = await service.request(path, input, "archive-rejection-" + index);
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "项目已归档，请恢复后再派发", errorCode: "DISPATCH_REJECTED" });
    }
    for (const path of ["/api/projects/test/files?q=a", "/api/sessions?projectId=test&toolId=one",
      "/api/sessions/preview?projectId=test&toolId=one&sessionId=shared-session",
      "/api/tool-options?projectId=test&toolId=one", "/api/tools/one/status?projectId=test"]) {
      assert.equal((await service.request(path)).status, 400);
    }
    assert.equal((await service.request(changePath, { archived: false }, "restore", origin)).status, 200);
    assert.equal((await service.request(assignments, dispatch, "archive-rejection-1")).status, 201);
    await readState(service, queued.taskId, 1, "succeeded");
  } finally {
    await service.close();
  }
});

test("本机显式核对无法自动验证的旧执行，释放会话并可重放原回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt.endsWith("无法验证的执行")) throw Object.assign(new Error("无法确认停止"), { requiresCheck: true });
    return { text: "下一轮完成" };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "无法验证的执行", sessionId: "checked-session",
  }, "before-check")).json();
  await readState(service, first.taskId, 0, "needs_check");
  const next = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "下一轮", sessionId: "checked-session",
  }, "after-check")).json();
  await readState(service, next.taskId, 0, "queued");
  const path = `/api/assignments/${first.assignmentId}/confirm-stopped`;
  const input = { confirmedStopped: true, note: "人工确认本机旧执行及写操作已经停止" };
  assert.equal((await service.request(path, input, "missing-binding")).status, 400);
  assert.equal((await service.request(path, { ...input, confirmedStopped: false }, "incomplete", binding)).status, 400);
  const result = await service.request(path, input, "confirm-local", binding);
  assert.equal(result.status, 200);
  const receipt = await result.json();
  assert.deepEqual(await (await service.request(path, input, "confirm-local", binding)).json(), receipt);
  const settled = await readState(service, first.taskId, 0, "failed");
  assert.equal(settled.resolution, input.note);
  await readState(service, next.taskId, 0, "succeeded");
});

test("项目发现只读近期 ACP 目录，规范化去重且明确截断和不支持", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  config.projects[0]!.cwd = join(root, "失效项目");
  const first = join(root, "one");
  const second = join(root, "two");
  const alias = join(root, "linked");
  await mkdir(first);
  await mkdir(second);
  await symlink(first, alias);
  const source = String.raw`
    import { createInterface } from "node:readline";
    const [fixed, first, second, alias, mode] = process.argv.slice(1);
    if (process.cwd() !== fixed) process.exit(67);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: mode === "list" ? { sessionCapabilities: { list: {} } } : {} });
      else if (method === "session/list" && !Object.hasOwn(params, "cwd")) {
        if (params.cursor === undefined) reply({ sessions: [
          {sessionId:"first", cwd:first}, {sessionId:"alias", cwd:alias},
          {sessionId:"relative", cwd:"."}, {sessionId:"missing", cwd:first + "/missing"},
          {sessionId:"root", cwd:"/"}, {sessionId:"", cwd:second},
        ], nextCursor: "second" });
        else if (params.cursor === "second") reply({ sessions: [
          {sessionId:"second", cwd:second, title:"不得回传的会话标题"},
        ], nextCursor: "second" });
        else process.exit(68);
      } else process.exit(69);
    }
  `;
  config.tools = tools.map((tool, index) => ({ ...tool, args: ["--input-type=module", "-e", source,
    process.cwd(), first, second, alias, index === 0 ? "list" : "unsupported"] }));
  const service = await launch(config);
  try {
    const origin = { origin: service.host };
    const input = { toolId: "one" };
    const [a, b] = await Promise.all([service.request(projectManagement + "/discover", input, "discovery-a", origin),
      service.request(projectManagement + "/discover", input, "discovery-b", origin)]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(await a.json(), { directories: [{ cwd: first }, { cwd: second }], truncated: true });
    assert.deepEqual(await b.json(), { directories: [{ cwd: first }, { cwd: second }], truncated: true });
    const unsupported = await service.request(projectManagement + "/discover", { toolId: "two" }, "unsupported", origin);
    assert.equal(unsupported.status, 422);
    assert.equal((await unsupported.json()).errorCode, "PROJECT_DISCOVERY_UNSUPPORTED");
  } finally {
    await service.close();
  }
});

test("Hermes 自定义启动命令在会话列表与项目发现中均禁用惰性安装", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const discovered = join(root, "discovered");
  await mkdir(discovered);
  const previous = process.env.HERMES_DISABLE_LAZY_INSTALLS;
  delete process.env.HERMES_DISABLE_LAZY_INSTALLS;
  t.after(() => {
    if (previous !== undefined) process.env.HERMES_DISABLE_LAZY_INSTALLS = previous;
    else delete process.env.HERMES_DISABLE_LAZY_INSTALLS;
  });
  const source = String.raw`
    import { createInterface } from "node:readline";
    const [project, discovered] = process.argv.slice(1);
    if (process.env.HERMES_DISABLE_LAZY_INSTALLS !== "1") process.exit(67);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      else if (method === "session/list") reply({ sessions: [
        { sessionId: "session", cwd: params.cwd ? project : discovered },
      ] });
    }
  `;
  config.tools = [{ id: "hermes", name: "Hermes", command: process.execPath,
    args: ["--input-type=module", "-e", source, root, discovered] }];
  const service = await launch(config);
  try {
    const sessions = await service.request("/api/sessions?projectId=test&toolId=hermes");
    assert.equal(sessions.status, 200, await sessions.clone().text());
    assert.equal((await sessions.json()).sessions[0].sessionId, "session");
    const directories = await service.request(projectManagement + "/discover", { toolId: "hermes" },
      "hermes-discover", { origin: service.host });
    assert.equal(directories.status, 200, await directories.clone().text());
    assert.deepEqual(await directories.json(), { directories: [{ cwd: discovered }], truncated: false });
  } finally {
    await service.close();
  }
});

test("项目发现后续页超时仍保留已读取的目录", async t => {
  const config = await fixture(t);
  config.timeoutMs = 900;
  const source = String.raw`
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } });
      if (method === "session/list" && !params.cursor) {
        reply({ sessions: [{ sessionId: "first", cwd: process.argv[1] }], nextCursor: "delayed" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", source, config.projects[0]!.cwd] }];
  const service = await launch(config);
  try {
    const response = await service.request(projectManagement + "/discover", { toolId: "one" }, "later-page-nonresponse",
      { origin: service.host });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { directories: [{ cwd: config.projects[0]!.cwd }], truncated: true });
  } finally {
    await service.close();
  }
});

test("发现可登记符号链接的规范目录，会话恢复只接受稳定目录和同目录大小写变体", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "MixedCase");
  const alternate = join(root, "mixedcase");
  const link = join(root, "link");
  const reserved = join(root, "Previous");
  const reservedAlias = join(root, "previous-link");
  await mkdir(directory);
  const sameDirectory = await realpath(alternate).then(() => true, () => false);
  if (!sameDirectory) await mkdir(alternate);
  await symlink(directory, link);
  await mkdir(reserved);
  await symlink(reserved, reservedAlias);
  config.projects[0]!.previousCwd = reserved;
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    const [link, alternate, reserved, actual] = process.argv.slice(1);
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    const sessions = [
      { sessionId: "linked", cwd: link },
      { sessionId: "alternate", cwd: alternate },
      { sessionId: "reserved", cwd: reserved },
    ];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      if (method === "session/list") reply({ sessions: sessions.filter(row => params.cwd === undefined || row.cwd === params.cwd) });
      if (method === "session/resume") {
        if (params.cwd !== actual || !["linked", "alternate"].includes(params.sessionId)) process.exit(23);
        reply({ sessionId: params.sessionId });
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: params.sessionId, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "已继续 " + params.sessionId },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", fakeTool, link, alternate, reservedAlias, directory] }];
  const service = await launch(config);
  try {
    const origin = { origin: service.host };
    const discovered = await service.request(projectManagement + "/discover", { toolId: "one" }, "discover", origin);
    assert.equal(discovered.status, 200);
    assert.deepEqual(await discovered.json(), {
      directories: [{ cwd: directory }, ...(!sameDirectory ? [{ cwd: alternate }] : [])], truncated: false,
    });
    const blocked = await service.request(projectRegistrations, { cwd: reservedAlias }, "reserved", origin);
    assert.equal(blocked.status, 409);
    assert.equal((await blocked.json()).errorCode, "PROJECT_DIRECTORY_RESERVED");
    const created = await service.request(projectRegistrations, { cwd: directory }, "from-discovery", origin);
    assert.equal(created.status, 201);
    const { projectId } = await created.json();
    const duplicate = await service.request(projectRegistrations, { cwd: alternate }, "alternate", origin);
    assert.equal(duplicate.status, sameDirectory ? 409 : 201);
    if (sameDirectory) assert.equal((await duplicate.json()).errorCode, "PROJECT_DIRECTORY_EXISTS");
    const sessions = await service.request("/api/sessions?toolId=one&projectId=" + projectId);
    assert.equal(sessions.status, 200);
    const visibleSessions = sameDirectory ? ["alternate"] : [];
    assert.deepEqual((await sessions.json()).sessions.map((session: { sessionId: string }) => session.sessionId), visibleSessions);
    for (const sessionId of visibleSessions) {
      const submitted = await service.request("/api/tasks", { projectId, toolId: "one", sessionId, instruction: "继续" }, sessionId);
      assert.equal(submitted.status, 201);
      assert.equal((await readState(service, (await submitted.json()).taskId, 0, "succeeded")).result.text, "已继续 " + sessionId);
    }
    const unproven = await service.request("/api/tasks", { projectId, toolId: "one", sessionId: "linked", instruction: "错误归属" }, "linked");
    assert.equal(unproven.status, 201);
    assert.match((await readState(service, (await unproven.json()).taskId, 0, "failed")).error, /会话不在当前项目/);
  } finally {
    await service.close();
  }
});

test("跨来源同目录启动时拒绝冲突，归档与恢复保留各自项目 ID", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "new");
  const alias = join(root, "configured-alias");
  await mkdir(directory);
  await symlink(directory, alias);
  const original = await launch(config, { execute: async () => ({ text: "完成" }) });
  let projectId: string;
  let taskId: string;
  try {
    const creation = await original.request(projectRegistrations, { cwd: directory, name: "网页项目" }, "create", { origin: original.host });
    assert.equal(creation.status, 201);
    ({ projectId } = await creation.json());
    const dispatched = await original.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    assert.equal(dispatched.status, 201);
    ({ taskId } = await dispatched.json());
    await readState(original, taskId, 0, "succeeded");
  } finally {
    await original.close();
  }
  const configured = { ...config, projects: [...config.projects, { id: "same-config", name: "配置项目", cwd: alias }] };
  assert.throws(() => createApp(configured), new RegExp(`same-config.*${projectId!}.*指向同一目录`));
  const archive = await launch(config);
  try {
    assert.equal((await archive.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive-managed",
      { origin: archive.host })).status, 200);
  } finally {
    await archive.close();
  }

  const restored = await launch(configured);
  try {
    const origin = { origin: restored.host };
    const conflict = await restored.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-managed", origin);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    const history = await restored.request("/api/tasks/" + taskId!);
    assert.equal((await history.json()).projectId, projectId!);
    assert.equal((await restored.request(projectRegistrations + "/same-config", { archived: true }, "archive-config", origin)).status, 200);
    assert.equal((await restored.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-managed", origin)).status, 200);
    const items = (await (await restored.request("/api/bootstrap")).json()).projects;
    assert.deepEqual(items.slice(1), [
      { id: "same-config", name: "配置项目", archived: true }, { id: projectId!, name: "网页项目" },
    ]);
  } finally {
    await restored.close();
  }
});

test("换向的网页登记保留历史但不阻断真实配置目录或该目录的新登记", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const original = join(root, "original");
  const target = join(root, "target");
  await mkdir(original);
  await mkdir(target);
  const execute = async () => ({ text: "完成" });
  const first = await launch(config, { execute });
  let projectId: string;
  let taskId: string;
  try {
    const creation = await first.request(projectRegistrations, { cwd: original }, "create", { origin: first.host });
    ({ projectId } = await creation.json());
    const dispatch = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    ({ taskId } = await dispatch.json());
    await readState(first, taskId, 0, "succeeded");
  } finally {
    await first.close();
  }
  await rename(original, join(root, "old-original"));
  await symlink(target, original);
  const configured = { ...config, projects: [...config.projects, { id: "live-config", name: "配置目录", cwd: target,
    previousCwd: original }] };
  const second = await launch(configured, { execute });
  try {
    const failed = await second.request("/api/tasks", { projectId: projectId!, toolId: "one", instruction: "拒绝换向" }, "stale");
    assert.equal(failed.status, 400);
    assert.equal((await failed.json()).errorCode, "DISPATCH_REJECTED");
    const healthy = await second.request("/api/tasks", { projectId: "live-config", toolId: "one", instruction: "允许配置" }, "healthy");
    assert.equal(healthy.status, 201);
    await readState(second, (await healthy.json()).taskId, 0, "succeeded");
    assert.equal((await (await second.request("/api/tasks/" + taskId!)).json()).projectId, projectId!);
  } finally {
    await second.close();
  }
  const third = await launch(config);
  try {
    const origin = { origin: third.host };
    const fresh = await third.request(projectRegistrations, { cwd: target }, "new-target", origin);
    assert.equal(fresh.status, 201);
    assert.notEqual((await fresh.json()).projectId, projectId!);
    const listed = await (await third.request(projectManagement)).json();
    assert.equal(listed.projects.find((project: { id: string }) => project.id === projectId!).cwd, original);
    assert.equal((await third.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive-stale", origin)).status, 200);
    const cannotRestore = await third.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore-stale", origin);
    assert.equal(cannotRestore.status, 409);
    assert.equal((await cannotRestore.json()).errorCode, "PROJECT_DIRECTORY_UNAVAILABLE");
    assert.equal((await (await third.request("/api/bootstrap")).json()).projects.find((item: { id: string }) => item.id === projectId!).archived, true);
  } finally {
    await third.close();
  }
});

test("历史重复网页项目阻止派发且可在项目管理归档冲突条目", async t => {
  const config = await fixture(t);
  const cwd = join(config.projects[0]!.cwd, "duplicate");
  await mkdir(cwd);
  const { dev, ino, birthtimeNs } = await stat(cwd, { bigint: true });
  const binding = birthtimeNs > 0n ? `${dev}:${ino}:${birthtimeNs}` : `${dev}:${ino}`;
  const seed = new Store(config.databasePath);
  try {
    seed.addProjectRegistration("first", "第一项", cwd, binding);
    seed.addProjectRegistration("second", "第二项", cwd, binding);
  } finally {
    seed.close();
  }
  const service = await launch(config, { execute: async () => ({ text: "完成" }) });
  try {
    const dispatch = (projectId: string, key: string) =>
      service.request("/api/tasks", { projectId, toolId: "one", instruction: "派发" }, key);
    for (const projectId of ["first", "second"]) {
      const response = await dispatch(projectId, projectId);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error, /该目录存在两个启用的项目/);
    }
    const origin = { origin: service.host };
    assert.equal((await service.request(projectRegistrations + "/second", { archived: true }, "archive-second", origin)).status, 200);
    const response = await dispatch("first", "after-archive");
    assert.equal(response.status, 201);
    await readState(service, (await response.json()).taskId, 0, "succeeded");
  } finally {
    await service.close();
  }
});

for (const platform of ["darwin", "linux"] as const) test(
  `网页项目仅在 macOS 可确认设备号变化，保留归档并核对目录与旧绑定（${platform}）`, async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "checkout");
  const formerCwd = join(root, "checkout-original");
  await mkdir(cwd);
  const metadata = await stat(cwd, { bigint: true });
  const oldBinding = (dev: bigint) => `${dev}:${metadata.ino}:${metadata.birthtimeNs}`;
  const service = await launch(config, { projectDirectoryPlatform: platform, execute: async () => ({ text: "完成" }) });
  using db = new DatabaseSync(config.databasePath);
  try {
    const origin = { origin: service.host };
    const created = await service.request(projectRegistrations, { cwd }, "register", origin);
    assert.equal(created.status, 201);
    const { projectId } = await created.json();
    const path = projectRegistrations + "/" + projectId;
    const updateBinding = db.prepare("UPDATE project_registrations SET directory_identity = ? WHERE id = ?");
    updateBinding.run(oldBinding(metadata.dev + 1n), projectId);
    const readProject = async (path: string) => (await (await service.request(path)).json()).projects
      .find((project: { id: string }) => project.id === projectId);
    const bootstrap = () => readProject("/api/bootstrap");
    const management = () => readProject(projectManagement);
    const dispatch = (key: string) => service.request("/api/tasks", { projectId, toolId: "one", instruction: "派发" }, key);
    assert.equal((await dispatch("before-confirmation")).status, 400);
    assert.equal((await bootstrap()).directoryUnavailable, true);
    if (platform !== "darwin") {
      assert.equal((await bootstrap()).needsDirectoryConfirmation, undefined);
      assert.equal((await management()).directoryConfirmationToken, undefined);
      const refused = await service.request(path, { confirmDirectory: "0".repeat(64) }, "unsupported-platform", origin);
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_STALE");
      return;
    }
    assert.equal((await bootstrap()).needsDirectoryConfirmation, true);
    assert.equal((await service.request(path, { archived: true }, "archive", origin)).status, 200);
    const project = await management();
    assert.equal(project.directoryDeviceChanged, true);
    const token = project.directoryConfirmationToken;
    assert.match(token, /^[0-9a-f]{64}$/);
    const confirm = { confirmDirectory: token };
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    assert.equal((await management()).directoryConfirmationToken, undefined);
    assert.equal((await service.request(path, confirm, "replaced-directory", origin)).status, 409);
    await rename(cwd, join(root, "replacement"));
    await rename(formerCwd, cwd);
    updateBinding.run(oldBinding(metadata.dev + 2n), projectId);
    assert.equal((await service.request(path, confirm, "stale-binding", origin)).status, 409);
    const confirmation = { confirmDirectory: (await management()).directoryConfirmationToken };
    const duplicate = await service.request(projectRegistrations, { cwd }, "new-registration", origin);
    assert.equal(duplicate.status, 201);
    const duplicateId = (await duplicate.json()).projectId;
    const duplicatePath = projectRegistrations + "/" + duplicateId;
    assert.equal((await service.request(duplicatePath, { archived: true }, "archive-duplicate", origin)).status, 200);
    const conflict = await service.request(path, confirmation, "occupied", origin);
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
    assert.equal((await service.request(duplicatePath, { delete: true }, "delete-duplicate", origin)).status, 200);
    const receipt = await service.request(path, confirmation, "confirmed", origin);
    assert.equal(receipt.status, 200);
    assert.deepEqual(await receipt.json(), { projectId });
    assert.deepEqual(await (await service.request(path, confirmation, "confirmed", origin)).json(), { projectId });
    const alreadyConfirmed = await service.request(path, confirmation, "fresh-request", origin);
    assert.equal(alreadyConfirmed.status, 409);
    assert.equal((await alreadyConfirmed.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_UNNECESSARY");
    assert.equal((await bootstrap()).archived, true);
    assert.equal((await bootstrap()).directoryUnavailable, undefined);
    assert.equal((await service.request(path, { archived: false }, "restore", origin)).status, 200);
    const dispatched = await dispatch("after-confirmation");
    assert.equal(dispatched.status, 201);
    await readState(service, (await dispatched.json()).taskId, 0, "succeeded");
    db.prepare("UPDATE project_registrations SET deleted = 0 WHERE id = ?").run(duplicateId);
    const restoreDuplicate = await service.request(duplicatePath, { archived: false }, "restore-duplicate", origin);
    assert.equal(restoreDuplicate.status, 409);
    assert.equal((await restoreDuplicate.json()).errorCode, "PROJECT_DIRECTORY_CONFLICT");
  } finally {
    await service.close();
  }
});

test("旧网页项目先确认目录，同路径替换阻止旧派发并可归档后使用新 ID", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const cwd = join(root, "checkout");
  const formerCwd = join(root, "checkout-original");
  const unblock = Promise.withResolvers<void>();
  const execute = async (_tool: unknown, options: ToolOptions) => {
    if (options.prompt === "暂时占用工作机") {
      options.onReady?.();
      await unblock.promise;
    }
    return { text: "目录交付", sessionId: "managed-session" };
  };
  await mkdir(cwd);
  const first = await launch(config, { execute });
  let projectId: string;
  let delivery: { taskId: string; assignmentId: string };
  try {
    const created = await first.request(projectRegistrations, { cwd }, "register", { origin: first.host });
    assert.equal(created.status, 201);
    ({ projectId } = await created.json());
    const dispatched = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "原任务" }, "original");
    assert.equal(dispatched.status, 201);
    delivery = await dispatched.json();
    await readState(first, delivery.taskId, 0, "succeeded");
  } finally {
    await first.close();
  }

  const db = new DatabaseSync(config.databasePath);
  try {
    db.exec(`
      ALTER TABLE project_registrations RENAME TO new_project_registrations;
      CREATE TABLE project_registrations (
        id TEXT PRIMARY KEY, name TEXT, cwd TEXT UNIQUE,
        archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
        CHECK (cwd IS NULL OR name IS NOT NULL)
      );
      INSERT INTO project_registrations (id, name, cwd, archived)
        SELECT id, name, cwd, archived FROM new_project_registrations;
      DROP TABLE new_project_registrations;
    `);
  } finally {
    db.close();
  }

  const next = await launch(config, { execute });
  try {
    const origin = { origin: next.host };
    const management = projectRegistrations + "/" + projectId;
    const task = "/api/tasks/" + delivery.taskId;
    const resume = { toolId: "one", instruction: "继续", resumeFromAssignmentId: delivery.assignmentId };
    const original = (await (await next.request("/api/bootstrap")).json()).projects.find((item: { id: string }) => item.id === projectId);
    assert.equal(original.directoryUnavailable, true);
    assert.equal(original.needsDirectoryConfirmation, true);
    assert.equal((await next.request(task + "/assignments", resume, "blocked-unverified")).status, 400);
    assert.equal((await next.request("/api/sessions?projectId=" + projectId + "&toolId=one")).status, 400);
    assert.equal((await (await next.request(task)).json()).projectId, projectId);

    const readManaged = async () => (await (await next.request(projectManagement)).json()).projects
      .find((item: { id: string }) => item.id === projectId);
    const confirm = { confirmDirectory: (await readManaged()).directoryConfirmationToken };
    assert.match(confirm.confirmDirectory, /^[0-9a-f]{64}$/);
    assert.equal((await next.request(management, confirm, "untrusted-confirm")).status, 403);
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    const stale = await next.request(management, confirm, "confirm", origin);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "PROJECT_DIRECTORY_CONFIRMATION_STALE");
    await rename(cwd, join(root, "first-replacement"));
    await rename(formerCwd, cwd);
    assert.equal((await next.request(management, confirm, "confirm", origin)).status, 200);
    assert.equal((await next.request(management, confirm, "confirm", origin)).status, 200);
    assert.equal((await readManaged()).directoryConfirmationToken, undefined);
    const accepted = await next.request(task + "/assignments", resume, "confirmed");
    assert.equal(accepted.status, 201);
    await readState(next, delivery.taskId, 1, "succeeded");

    const blocker = await (await next.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "暂时占用工作机", sessionId: "managed-session",
    }, "occupy")).json();
    await readState(next, blocker.taskId, 0, "running");
    const queued = await next.request(task + "/assignments", resume, "accepted-before-replacement");
    assert.equal(queued.status, 201);
    await readState(next, delivery.taskId, 2, "queued");
    await rename(cwd, formerCwd);
    await mkdir(cwd);
    unblock.resolve();
    assert.match((await readState(next, delivery.taskId, 2, "failed")).error, /项目目录不可用/);
    assert.equal((await readManaged()).directoryUnavailable, true);
    const overview = async () => (await (await next.request("/api/overview")).json());
    const missing = await overview();
    const hasTask = (items: { taskId: string }[]) => items.some(item => item.taskId === delivery.taskId);
    assert.equal(hasTask(missing.sections.attention.items), false);
    assert.equal(hasTask(missing.sections.delivered.items), true);
    const replacementCwd = join(root, "replacement");
    await rename(cwd, replacementCwd);
    await rename(formerCwd, cwd);
    const restored = await overview();
    assert.notEqual(restored.snapshotRevision, missing.snapshotRevision);
    assert.equal(hasTask(restored.sections.attention.items), true);
    assert.equal(hasTask(restored.sections.delivered.items), false);
    await rename(cwd, formerCwd);
    await rename(replacementCwd, cwd);
    assert.equal((await overview()).snapshotRevision, missing.snapshotRevision);
    assert.equal((await next.request(task + "/assignments", resume, "blocked-replaced")).status, 400);
    assert.equal((await next.request(projectRegistrations, { cwd }, "register-replacement", origin)).status, 409);
    assert.equal((await next.request(management, { archived: true }, "archive", origin)).status, 200);
    const replacement = await next.request(projectRegistrations, { cwd }, "register-replacement", origin);
    assert.equal(replacement.status, 201);
    const newProjectId = (await replacement.json()).projectId;
    assert.notEqual(newProjectId, projectId);
    const newDispatch = await next.request("/api/tasks", {
      projectId: newProjectId, toolId: "one", instruction: "新目录",
    }, "replace-dispatch");
    assert.equal(newDispatch.status, 201);
    const newTaskId = (await newDispatch.json()).taskId;
    await readState(next, newTaskId, 0, "succeeded");
    assert.equal((await next.request("/api/tasks/" + newTaskId + "/assignments", resume, "cross-project")).status, 400);
    assert.equal((await next.request(management, { archived: false }, "restore", origin)).status, 409);
    assert.equal((await (await next.request(task)).json()).projectId, projectId);
  } finally {
    unblock.resolve();
    await next.close();
  }
});

test("后续成为 previousCwd 的有效网页目录拒绝运行、重启和恢复，归档保留原项目", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const directory = join(root, "managed");
  const unrelated = join(root, "unrelated");
  const previous = join(root, "previous");
  await mkdir(directory);
  await mkdir(unrelated);
  await symlink(unrelated, previous);
  config.projects[0]!.previousCwd = previous;
  const first = await launch(config, { execute: async () => ({ text: "旧结果" }) });
  let projectId: string;
  let taskId: string;
  try {
    const created = await first.request(projectRegistrations, { cwd: directory }, "create", { origin: first.host });
    ({ projectId } = await created.json());
    const dispatch = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "保留历史" }, "dispatch");
    ({ taskId } = await dispatch.json());
    await readState(first, taskId, 0, "succeeded");
    await rm(previous);
    await symlink(directory, previous);
    const blocked = await first.request("/api/tasks", { projectId, toolId: "one", instruction: "归属冲突" }, "reserved-run");
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).errorCode, "DISPATCH_REJECTED");
  } finally {
    await first.close();
  }
  assert.throws(() => createApp(config), /网页登记项目.*保留给配置项目.*previousCwd/);
  const separate = { ...config, projects: [{ ...config.projects[0]!, previousCwd: undefined }] };
  const restored = await launch(separate);
  try {
    assert.equal((await restored.request(projectRegistrations + "/" + projectId!, { archived: true }, "archive",
      { origin: restored.host })).status, 200);
  } finally {
    await restored.close();
  }
  const archived = await launch(config);
  try {
    const origin = { origin: archived.host };
    const refused = await archived.request(projectRegistrations + "/" + projectId!, { archived: false }, "restore", origin);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).errorCode, "PROJECT_DIRECTORY_RESERVED");
    const history = await (await archived.request("/api/tasks/" + taskId!)).json();
    assert.equal(history.projectId, projectId!);
  } finally {
    await archived.close();
  }
});

test("工具失去列表能力后只续聊当前作用域内由 Windrose 新开的会话", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const current = join(root, "current");
  const other = join(root, "other");
  const alias = join(root, "previous");
  const disableList = join(root, "disable-list");
  await mkdir(current);
  await mkdir(other);
  await symlink(current, alias);
  config.projects = [{ id: "test", name: "Test", cwd: current, previousCwd: alias }];
  const fakeTool = String.raw`
    import { existsSync, realpathSync } from "node:fs";
    import { createInterface } from "node:readline";
    const [alias, disableList] = process.argv.slice(1);
    let answer = "Windrose 新会话";
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { resume: {}, ...(existsSync(disableList) ? {} : { list: {} }) },
      } });
      if (method === "session/list") reply({ sessions: [
        { sessionId: "external", cwd: alias }, { sessionId: "local", cwd: process.cwd() },
      ] });
      if (method === "session/new") reply({ sessionId: "local" });
      if (method === "session/resume") {
        answer = params.sessionId === "local" ? "继续 Windrose 会话" : realpathSync(alias);
        reply({ sessionId: params.sessionId });
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
        } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", fakeTool, alias, disableList] }];
  const service = await launch(config);
  try {
    const input = { projectId: "test", toolId: "one", instruction: "第一轮" };
    const external = await (await service.request("/api/tasks", { ...input, sessionId: "external" }, "external-new")).json();
    const local = await (await service.request("/api/tasks", input, "local-new")).json();
    assert.equal((await readState(service, external.taskId, 0, "succeeded")).sessionId, "external");
    assert.equal((await readState(service, local.taskId, 0, "succeeded")).sessionId, "local");
    // Selecting the same ID from the tool list does not establish local provenance.
    const picked = await (await service.request(`/api/tasks/${local.taskId}/assignments`, {
      toolId: "one", instruction: "从列表选择", sessionId: "local",
    }, "picked-local-id")).json();
    await readState(service, local.taskId, 1, "succeeded");
    await rm(alias);
    await symlink(other, alias);
    await writeFile(disableList, "");
    for (const [kind, source] of [["external", external], ["picked", picked], ["local", local]]) {
      const queued = await service.request(`/api/tasks/${source.taskId}/assignments`, {
        toolId: "one", instruction: "继续", resumeFromAssignmentId: source.assignmentId,
      }, `${kind}-resume`);
      assert.equal(queued.status, 201);
    }
    const refused = await readState(service, external.taskId, 1, "failed");
    assert.match(refused.error, /工具不支持验证所选会话/);
    assert.match((await readState(service, local.taskId, 2, "failed")).error, /工具不支持验证所选会话/);
    const continued = await readState(service, local.taskId, 3, "succeeded");
    assert.equal(continued.result.text, "继续 Windrose 会话");
  } finally {
    await service.close();
  }
});

test("选择项目会话建立任务，重启后可从已交付派发继续", async t => {
  const config = await fixture(t);
  const nativeSession = "existing-outside-windrose";
  const nativeToken = "v1:hermes:50";
  const fakeTool = String.raw`
    import { dirname } from "node:path";
    import { createInterface } from "node:readline";
    const [nativeSession, nativeToken] = process.argv.slice(1);
    let resumed = false;
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { list: {}, resume: {} },
      } });
      if (method === "session/list") reply(!params.cwd ? { sessions: [] } : params.cursor === nativeToken ?
        { sessions: [{ sessionId: nativeSession, cwd: process.cwd(), title: "已有会话" }] } :
        { sessions: [{ sessionId: "other", cwd: dirname(process.cwd()), title: "其他项目" }], nextCursor: nativeToken });
      if (method === "session/resume") {
        if (params.sessionId !== nativeSession) process.exit(8);
        resumed = true;
        reply({});
      }
      if (method === "session/new") reply({ sessionId: "fresh-session" });
      if (method === "session/prompt") {
        const prompt = params.prompt[0].text;
        const answer = resumed ? "继续 " + prompt : "新开 " + prompt;
        send({ method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
        } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = config.tools.map(tool => ({
    ...tool, args: ["--input-type=module", "-e", fakeTool, nativeSession, nativeToken],
  }));
  const sessions = "/api/sessions?projectId=test&toolId=one";
  const payload = { projectId: "test", toolId: "one", instruction: "使用已存在的上下文", sessionId: nativeSession,
    clientSubmittedAt: "2026-10-21T07:30:00.123Z" };
  const firstService = await launch(config);
  let first;
  try {
    const page = await firstService.request(sessions);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const firstPage = await page.json();
    assert.deepEqual(firstPage.sessions, []);
    assert.equal(typeof firstPage.nextCursor, "string");
    assert.notEqual(firstPage.nextCursor, nativeToken);
    const next = await firstService.request(sessions + "&cursor=" + encodeURIComponent(firstPage.nextCursor));
    const nativePage = await next.json();
    assert.deepEqual(nativePage.sessions, [{ sessionId: nativeSession, title: "已有会话" }]);
    assert.ok(nativePage.nextCursor);
    const aliases = await firstService.request(sessions + "&cursor=" + encodeURIComponent(nativePage.nextCursor));
    assert.deepEqual(await aliases.json(), { sessions: [] });
    assert.equal((await firstService.request(sessions, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);

    const accepted = await firstService.request("/api/tasks", payload, "external");
    assert.equal(accepted.status, 201);
    first = await accepted.json();
    const item = await readState(firstService, first.taskId, 0, "succeeded");
    assert.equal(item.sessionId, nativeSession);
    assert.equal(item.resumeFromAssignmentId, null);
    assert.equal(item.resumed, true);
    assert.equal(item.result.text, "继续 使用已存在的上下文");
    assert.equal(item.clientSubmittedAt, payload.clientSubmittedAt);
    assert.ok(Date.parse(item.startedAt) <= Date.parse(item.promptSentAt));
    assert.ok(Date.parse(item.promptSentAt) <= Date.parse(item.finishedAt));
    const compact = await (await firstService.request(`/api/tasks/${first.taskId}?view=compact&bodies=none`)).json();
    assert.equal(compact.assignments[0].clientSubmittedAt, payload.clientSubmittedAt);
    assert.equal(compact.assignments[0].promptSentAt, item.promptSentAt);
  } finally {
    await firstService.close();
  }

  const service = await launch(config);
  try {
    const replay = { ...payload, clientSubmittedAt: "2026-10-21T07:31:00.123Z" };
    assert.deepEqual(await (await service.request("/api/tasks", replay, "external")).json(), first);
    assert.equal((await readState(service, first.taskId, 0, "succeeded")).clientSubmittedAt, payload.clientSubmittedAt);
    assert.equal((await service.request("/api/tasks", { ...payload, sessionId: "other" }, "external")).status, 409);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const shortcut = { toolId: "one", instruction: "下一轮", resumeFromAssignmentId: first.assignmentId };
    assert.equal((await service.request(path, { ...shortcut, toolId: "two" }, "wrong-tool")).status, 400);
    assert.equal((await service.request(path, { ...shortcut, sessionId: nativeSession }, "both")).status, 400);
    const queuedShortcut = await service.request(path, { ...shortcut, clientSubmittedAt: "2026-02-30T00:00:00.000Z" }, "shortcut");
    assert.equal(queuedShortcut.status, 201);
    const continued = await readState(service, first.taskId, 1, "succeeded");
    assert.equal(continued.sessionId, nativeSession);
    assert.equal(continued.resumeFromAssignmentId, first.assignmentId);
    assert.equal(continued.resumed, true);
    assert.equal(continued.result.text, "继续 下一轮");
    assert.equal(continued.clientSubmittedAt, null);
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "选择项目外会话", sessionId: "other",
    }, "wrong-directory")).status, 201);
    const failed = await readState(service, first.taskId, 2, "failed");
    assert.equal(failed.sessionId, null);
    assert.equal(failed.result, null);
    assert.equal(failed.clientSubmittedAt, null);
    assert.equal(failed.promptSentAt, null);
    assert.match(failed.error, /会话不在当前项目/);
    assert.equal((await service.request(path, {
      toolId: "two", instruction: "另开一轮", sourceResultId: continued.result.resultId,
    }, "handoff")).status, 201);
    const handoff = await readState(service, first.taskId, 3, "succeeded");
    assert.equal(handoff.resumed, false);
    assert.equal(handoff.sessionId, "fresh-session");
    assert.equal(handoff.sourceResultId, continued.result.resultId);
  } finally {
    await service.close();
  }
});

test("ACP 恢复失败时标准错误记录派发、查找取消和方法，省略私密字段", async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  config.tools = [{ ...tools[0], args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", id, ...message }));
      if (method === "initialize") send({ result: {
        protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } },
      } });
      if (method === "session/list" && !params.cwd) send({ result: {
        sessions: [{ sessionId: "private-session-id", cwd: process.cwd() }],
      } });
      if (method === "session/resume") send({ error: {
        code: -32603, message: "private provider message", data: { token: "private credential" },
      } });
    }
  `] }];
  const stderr = t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const response = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", sessionId: "private-session-id", instruction: "private prompt",
    }, "resume-failure");
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    assert.equal((await readState(service, taskId, 0, "failed", 240)).error, "工具恢复会话失败（ACP 通信失败）");
    const entries = stderr.mock.calls.flatMap(call => call.arguments)
      .filter(value => typeof value === "string" && value.includes('"event":"acp_resume_failed"'));
    assert.equal(entries.length, 1);
    assert.doesNotMatch(entries[0], /private-session-id|private provider message|private credential|private prompt/);
    const { event, assignmentId: loggedId, method, lookupScope, directedLookupTimedOut, globalLookupTimedOut, kind, rpcCode } =
      JSON.parse(entries[0]);
    assert.deepEqual({ event, loggedId, method, lookupScope, directedLookupTimedOut, globalLookupTimedOut, kind, rpcCode }, {
      event: "acp_resume_failed", loggedId: assignmentId, method: "session/resume", lookupScope: "global",
      directedLookupTimedOut: true, globalLookupTimedOut: false, kind: "request_rejected", rpcCode: -32603,
    });
  } finally {
    await service.close();
  }
});

function forkFixture(config: ServiceConfig, behavior = "accept") {
  const trace = join(dirname(config.databasePath), "fork-trace");
  const release = join(dirname(config.databasePath), "fork-release");
  const branchLock = join(dirname(config.databasePath), "fork-branch-lock");
  const initializations = join(dirname(config.databasePath), "fork-initializations");
  const alias = join(dirname(config.databasePath), "fork-project-alias");
  const script = `
    import { createInterface } from "node:readline";
    import { appendFileSync, existsSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { setTimeout as delay } from "node:timers/promises";
    const [trace, database, release, behavior, branchLock, initializations, alias] = process.argv.slice(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", id, result: value }));
      if (method === "initialize") {
        appendFileSync(initializations, "initialize\\n");
        send({
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, ...(behavior === "unsupported" ? {} : { fork: {} }) } },
        });
      }
      if (method === "session/new") send({ sessionId: "parent" });
      if (method === "session/list") {
        const sessions = behavior === "alias" && existsSync(branchLock) ? ["branch", "branch-two"] : ["parent", "branch", "branch-two"];
        send({ sessions: sessions.map(sessionId =>
          ({ sessionId, cwd: behavior === "alias" && sessionId === "parent" ? alias : process.cwd() })) });
      }
      if (method === "session/resume") {
        appendFileSync(trace, "resume " + params.sessionId + "\\n");
        if (params.sessionId === "parent" || (params.sessionId === "branch" && existsSync(branchLock))) {
          console.log(JSON.stringify({ jsonrpc: "2.0", id,
            error: { code: -32600, message: "fixture", data: { reason: "thread_active_writer" } },
          }));
        } else send({ sessionId: params.sessionId });
      }
      if (method === "session/fork") {
        const before = new DatabaseSync(database, { readOnly: true });
        const started = before.prepare("SELECT count(*) AS n FROM session_forks WHERE branch_session_id IS NULL").get().n;
        before.close();
        appendFileSync(trace, "fork " + params.sessionId + " durable " + started + "\\n");
        if (behavior === "drop") process.exit(9);
        send({ sessionId: params.sessionId === "branch" ? "branch-two" : "branch" });
      }
      if (method === "session/prompt") {
        const before = new DatabaseSync(database, { readOnly: true });
        const branch = before.prepare("SELECT branch_session_id AS id FROM session_forks WHERE branch_session_id = ?")
          .get(params.sessionId)?.id;
        before.close();
        appendFileSync(trace, "prompt " + params.sessionId + " durable " + branch + "\\n");
        const text = params.prompt[0]?.text ?? "";
        if (text.includes("等待释放")) {
          for (let i = 0; i < 200 && !existsSync(release); i++) await delay(10);
        }
        if (!text.includes("缺答复")) console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
          sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "分支答复" } },
        } }));
        send({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [{ ...tools[0], id: "codex",
    args: ["--input-type=module", "-e", script, trace, config.databasePath, release, behavior, branchLock, initializations, alias] }, tools[1]];
  return { trace, release, branchLock, initializations, alias };
}

async function failedForkSource(service: Awaited<ReturnType<typeof launch>>, key: string) {
  const response = await service.request("/api/tasks", {
    toolId: "codex", projectId: "test", instruction: "原始目标", sessionId: "parent",
  }, key);
  assert.equal(response.status, 201);
  const { taskId, assignmentId } = await response.json();
  return { taskId, assignmentId, failed: await readState(service, taskId, 0, "failed") };
}

test("分叉核对来源与幂等键，先持久化分支再执行，失败后继续原分支", async t => {
  const config = await fixture(t);
  const { trace, release } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId, failed } = await failedForkSource(service, "fork-parent");
    assert.equal(failed.failureStage, "resuming_session");
    assert.equal(failed.resumeConflict, true);
    assert.equal(failed.canFork, true);
    assert.equal(failed.forkTargetSessionId, "parent");
    const path = `/api/tasks/${taskId}/assignments`;
    const forkPath = path + "/fork";
    const command = { toolId: "codex", instruction: "等待释放并模拟缺答复", forkFromAssignmentId: assignmentId };
    assert.equal((await service.request(path, command, "wrong-route")).status, 400);
    assert.equal((await service.request("/api/tasks", { ...command, projectId: "test" }, "new-route")).status, 400);
    assert.equal((await service.request(forkPath, { ...command, sessionId: "parent" }, "two-sources")).status, 400);
    assert.equal((await service.request(forkPath, { ...command, toolId: "two" }, "wrong-tool")).status, 400);
    const other = await failedForkSource(service, "fork-other-task");
    assert.equal((await service.request(forkPath, { ...command, forkFromAssignmentId: other.assignmentId }, "wrong-task")).status, 400);

    const accepted = await service.request(forkPath, command, "accepted-fork");
    assert.equal(accepted.status, 201);
    const pending = await accepted.json();
    await readState(service, taskId, 1, "running");
    assert.deepEqual(await (await service.request(forkPath, command, "accepted-fork")).json(), pending);
    const inFlight = await service.request(forkPath, command, "different-key-while-active");
    assert.equal(inFlight.status, 409);
    assert.equal((await inFlight.json()).errorCode, "FORK_REJECTED");
    const keyConflict = await service.request(forkPath, { ...command, instruction: "另一个命令" }, "accepted-fork");
    assert.equal(keyConflict.status, 409);
    assert.equal((await keyConflict.json()).errorCode, undefined);
    await writeFile(release, "");
    const failedBranch = await readState(service, taskId, 1, "failed");
    assert.equal(failedBranch.forkFromAssignmentId, assignmentId);
    assert.equal(failedBranch.forkStatus, "created");
    assert.equal(failedBranch.canFork, true);
    assert.equal(failedBranch.forkTargetSessionId, "branch");
    assert.equal((await service.request(forkPath, {
      ...command, instruction: "重试分支", forkFromAssignmentId: failedBranch.assignmentId,
    }, "retry-branch")).status, 201);
    const delivered = await readState(service, taskId, 2, "succeeded");
    assert.equal(delivered.sessionId, "branch");
    assert.equal(delivered.result.text, "分支答复");
    assert.equal(delivered.forkFromAssignmentId, assignmentId);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "resume parent", "fork parent durable 1", "prompt branch durable branch",
      "resume branch", "prompt branch durable branch",
    ]);
  } finally {
    await writeFile(release, "");
    await service.close();
  }
});

test("分叉回包丢失时重开服务仍要求先核对，旧失败来源和衍生卡片均不能重复创建", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config, "drop");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  let failed;
  try {
    source = await failedForkSource(service, "unknown-source");
    const path = `/api/tasks/${source.taskId}/assignments/fork`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "建立分支", forkFromAssignmentId: source.assignmentId,
    }, "unknown-fork")).status, 201);
    failed = await readState(service, source.taskId, 1, "failed");
    assert.match(failed.error, /分叉结果未确认/);
    assert.equal(failed.forkStatus, "unknown");
    assert.equal(failed.canFork, undefined);
  } finally {
    await service.close();
  }

  const reopened = await launch(config);
  try {
    const refreshed = await readState(reopened, source!.taskId, 0, "failed");
    assert.equal(refreshed.forkStatus, "unknown");
    assert.equal(refreshed.canFork, undefined);
    const path = `/api/tasks/${source!.taskId}/assignments/fork`;
    for (const forkFromAssignmentId of [source!.assignmentId, failed!.assignmentId]) {
      const retry = await reopened.request(path, { toolId: "codex", instruction: "仍要分叉", forkFromAssignmentId },
        "avoid-repeat-" + forkFromAssignmentId);
      assert.equal(retry.status, 409);
      const result = await retry.json();
      assert.match(result.error, /分叉结果未确认/);
      assert.equal(result.errorCode, "FORK_REJECTED");
    }
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent", "fork parent durable 1"]);
  } finally {
    await reopened.close();
  }
});

test("排队分叉与普通续聊的持久作用域隔离，旧工作机领取后不会恢复父会话", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  let queued;
  try {
    source = await failedForkSource(service, "rollback-original");
    using db = new DatabaseSync(config.databasePath);
    db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
      VALUES (?, ?, 'codex', '占位', 'needs_check', 'parent')
    `).run("rollback-blocker", source.taskId);
    const accepted = await service.request(`/api/tasks/${source.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "待分叉发送", forkFromAssignmentId: source.assignmentId,
    }, "rollback-queued");
    assert.equal(accepted.status, 201);
    queued = await accepted.json();
    await readState(service, source.taskId, 2, "queued");
  } finally {
    await service.close();
  }

  {
    using db = new DatabaseSync(config.databasePath);
    db.prepare("UPDATE assignments SET state = 'interrupted' WHERE id = 'rollback-blocker'").run();
    const readLegacySession = db.prepare(`
      SELECT scope, requested_session_id AS requestedSessionId, resume_from_assignment_id AS resumeFromAssignmentId
      FROM assignment_sessions WHERE assignment_id = ?
    `);
    const currentScope = readLegacySession.get(source!.assignmentId)?.scope;
    assert.equal(typeof currentScope, "string");
    const legacy = new Store(config.databasePath, false);
    try {
      assert.equal(legacy.claim()?.assignmentId, queued!.assignmentId);
      const session = readLegacySession.get(queued!.assignmentId);
      assert.equal(session?.requestedSessionId, "parent");
      // The prior work station validates a stored scope before invoking its ACP adapter.
      const previousScope = undefined;
      const legacyWouldExecute = session && (session.scope === currentScope || session.scope === previousScope);
      assert.equal(legacyWouldExecute, false, "旧工作机若接受该作用域，会向父会话发送普通续聊");
      legacy.fail(queued!.assignmentId, "会话所属的项目目录或工具配置已变更", false);
    } finally {
      legacy.close();
    }
  }
  assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent"]);

  const restored = await launch(config);
  try {
    const refused = await readState(restored, source!.taskId, 2, "failed");
    assert.equal(refused.canFork, true);
    assert.equal((await restored.request(`/api/tasks/${source!.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "回到新版后复制历史", forkFromAssignmentId: queued!.assignmentId,
    }, "rollback-retry")).status, 201);
    assert.equal((await readState(restored, source!.taskId, 3, "succeeded")).sessionId, "branch");
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "fork parent durable 1", "prompt branch durable branch",
    ]);
  } finally {
    await restored.close();
  }
});

test("已交付分支的普通续聊遇锁时，从该分支再复制历史，原根重试仍沿用原分支", async t => {
  const config = await fixture(t);
  const { trace, branchLock } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId } = await failedForkSource(service, "nested-original");
    const path = `/api/tasks/${taskId}/assignments`;
    const fork = (source: string, key: string) => service.request(path + "/fork", {
      toolId: "codex", instruction: "复制当前会话的历史", forkFromAssignmentId: source,
    }, key);
    assert.equal((await fork(assignmentId, "first-fork")).status, 201);
    const branch = await readState(service, taskId, 1, "succeeded");
    assert.equal(branch.sessionId, "branch");
    await writeFile(branchLock, "");
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "普通续聊", resumeFromAssignmentId: branch.assignmentId,
    }, "ordinary-resume")).status, 201);
    const lockedBranch = await readState(service, taskId, 2, "failed");
    assert.equal(lockedBranch.resumeConflict, true);
    assert.equal(lockedBranch.canFork, true);
    assert.equal(lockedBranch.forkStatus, undefined);
    assert.equal((await fork(lockedBranch.assignmentId, "nested-fork")).status, 201);
    const nextBranch = await readState(service, taskId, 3, "succeeded");
    assert.equal(nextBranch.forkFromAssignmentId, lockedBranch.assignmentId);
    assert.equal(nextBranch.sessionId, "branch-two");
    await rm(branchLock);
    assert.equal((await fork(assignmentId, "first-root-retry")).status, 201);
    const reused = await readState(service, taskId, 4, "succeeded");
    assert.equal(reused.forkFromAssignmentId, assignmentId);
    assert.equal(reused.sessionId, "branch");
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "resume parent", "fork parent durable 1", "prompt branch durable branch", "resume branch",
      "fork branch durable 1", "prompt branch-two durable branch-two", "resume branch", "prompt branch durable branch",
    ]);
  } finally {
    await service.close();
  }
});

test("跨站任务详情读取无权从冷缓存启动分叉 ACP 握手", async t => {
  const config = await fixture(t);
  const { initializations } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const accepted = await service.request("/api/tasks", {
      toolId: "codex", projectId: "test", instruction: "建立分叉候选", sessionId: "parent",
    }, "fork-cold-source");
    assert.equal(accepted.status, 201);
    const { taskId } = await accepted.json();
    const path = `/api/tasks/${taskId}`;
    let active = true;
    for (let attempt = 0; attempt < 80 && active; attempt++) {
      active = (await eventSnapshot(service, taskId)).active;
      if (active) await delay(25);
    }
    assert.equal(active, false);
    assert.equal(await readFile(initializations, "utf8"), "initialize\n");
    const crossed = await service.request(path, undefined, undefined, { "Sec-Fetch-Site": "cross-site" });
    assert.equal(crossed.status, 403);
    assert.equal(await readFile(initializations, "utf8"), "initialize\n");
    const trusted = await service.request(path, undefined, undefined, { "Sec-Fetch-Site": "same-origin" });
    assert.equal(trusted.status, 200);
    assert.equal((await trusted.json()).assignments[0].canFork, true);
    assert.equal(await readFile(initializations, "utf8"), "initialize\ninitialize\n");
  } finally {
    await service.close();
  }
});

test("分叉规范根与所选失败来源分别保留，沿用已交付来源的项目别名验证", async t => {
  const config = await fixture(t);
  const { trace, alias, branchLock } = forkFixture(config, "alias");
  await symlink(dirname(config.databasePath), alias, "dir");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const created = await service.request("/api/tasks", {
      toolId: "codex", projectId: "test", instruction: "先完成第一次派发",
    }, "alias-original");
    assert.equal(created.status, 201);
    const { taskId, assignmentId: deliveredId } = await created.json();
    assert.equal((await readState(service, taskId, 0, "succeeded")).sessionId, "parent");
    const path = `/api/tasks/${taskId}/assignments`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "直接选择父会话", sessionId: "parent",
    }, "alias-unproven")).status, 201);
    const unproven = await readState(service, taskId, 1, "failed");
    assert.match(unproven.error, /会话不在当前项目/);
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "从本任务的成功交付续聊", resumeFromAssignmentId: deliveredId,
    }, "alias-proven")).status, 201);
    const proven = await readState(service, taskId, 2, "failed");
    assert.equal(proven.resumeConflict, true);

    const fork = (sourceId: string, key: string) => service.request(path + "/fork", {
      toolId: "codex", instruction: "从确认过的来源分叉", forkFromAssignmentId: sourceId,
    }, key);
    await writeFile(branchLock, "");
    assert.equal((await fork(proven.assignmentId, "alias-fork")).status, 201);
    const temporarilyFailed = await readState(service, taskId, 3, "failed");
    assert.match(temporarilyFailed.error, /会话不在当前项目/);
    assert.equal(temporarilyFailed.conversationKey, null);
    assert.equal(temporarilyFailed.forkStatus, undefined);
    assert.equal(temporarilyFailed.resumeFromAssignmentId, null, "旧手机不得把分叉派发当成普通父会话续聊");
    assert.equal(temporarilyFailed.forkDeliveredFromAssignmentId, undefined);
    await rm(branchLock);
    assert.equal((await fork(temporarilyFailed.assignmentId, "alias-fork-retry")).status, 201);
    const branch = await readState(service, taskId, 4, "succeeded");
    assert.equal(branch.forkFromAssignmentId, unproven.assignmentId);
    assert.equal(branch.sessionId, "branch");
    assert.equal(branch.conversationKey, JSON.stringify(["codex", "branch"]));
    assert.equal((await readState(service, taskId, 3, "failed")).conversationKey, null);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), [
      "prompt parent durable undefined", "resume parent", "fork parent durable 1", "prompt branch durable branch",
    ]);
  } finally {
    await service.close();
  }
});

test("未知分叉与未确认脱组进程同时出现时保留核对 PID", async t => {
  const config = await fixture(t);
  forkFixture(config);
  const pidMessage = "发现工具的脱组子进程 PID 4321，请核对是否已停止";
  const service = await launch(config, { execute: async (_tool, options) => {
    if (!options.fork) throw Object.assign(new Error("恢复失败"), { stage: "resuming_session" });
    options.fork.onRequest();
    throw new UnconfirmedExitError(pidMessage);
  } });
  try {
    const { taskId, assignmentId } = await failedForkSource(service, "fork-needs-check");
    assert.equal((await service.request(`/api/tasks/${taskId}/assignments/fork`, {
      toolId: "codex", instruction: "复制历史", forkFromAssignmentId: assignmentId,
    }, "fork-needs-check-run")).status, 201);
    const stalled = await readState(service, taskId, 1, "needs_check");
    assert.match(stalled.error, /分叉结果未确认/);
    assert.ok(stalled.error.includes(pidMessage));
  } finally {
    await service.close();
  }
});

test("工具启动作用域变更后禁止使用原派发作为分叉来源", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config);
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  let source;
  try {
    source = await failedForkSource(service, "old-scope");
    assert.equal(source.failed.canFork, true);
  } finally {
    await service.close();
  }
  config.tools[0].args = [...config.tools[0].args, "changed-launch"];
  const reopened = await launch(config);
  try {
    assert.equal((await readState(reopened, source!.taskId, 0, "failed")).canFork, undefined);
    assert.equal((await reopened.request(`/api/tasks/${source!.taskId}/assignments/fork`, {
      toolId: "codex", instruction: "尝试沿用旧配置的会话", forkFromAssignmentId: source!.assignmentId,
    }, "changed-launch")).status, 400);
    assert.equal((await readFile(trace, "utf8")).trim(), "resume parent");
  } finally {
    await reopened.close();
  }
});

test("握手未声明分叉时隐藏入口，直接请求也不会发起分叉或执行指令", async t => {
  const config = await fixture(t);
  const { trace } = forkFixture(config, "unsupported");
  t.mock.method(console, "warn", () => {});
  const service = await launch(config);
  try {
    const { taskId, assignmentId, failed } = await failedForkSource(service, "unsupported-source");
    assert.equal(failed.resumeConflict, true);
    assert.equal(failed.canFork, undefined);
    const path = `/api/tasks/${taskId}/assignments/fork`;
    assert.equal((await service.request(path, {
      toolId: "codex", instruction: "尝试分叉", forkFromAssignmentId: assignmentId,
    }, "unsupported-fork")).status, 201);
    const failedFork = await readState(service, taskId, 1, "failed");
    assert.match(failedFork.error, /未声明支持复制会话历史/);
    assert.equal(failedFork.forkStatus, undefined);
    assert.deepEqual((await readFile(trace, "utf8")).trim().split("\n"), ["resume parent"]);
  } finally {
    await service.close();
  }
});

test("旧库任务与幂等回执可读取，未记录会话的旧派发不能直接续聊", async t => {
  const config = await fixture(t);
  const execution = { execute: async () => ({ text: "交付" }) };
  const payload = { projectId: "test", toolId: "one", instruction: "旧任务" };
  const firstService = await launch(config, execution);
  let first;
  let followup;
  try {
    first = await (await firstService.request("/api/tasks", payload, "legacy")).json();
    const prior = await readState(firstService, first.taskId, 0, "succeeded");
    const path = `/api/tasks/${first.taskId}/assignments`;
    followup = { toolId: "two", instruction: "旧交接", sourceResultId: prior.result.resultId };
    assert.equal((await firstService.request(path, followup, "legacy-handoff")).status, 201);
    await readState(firstService, first.taskId, 1, "succeeded");
  } finally {
    await firstService.close();
  }
  const db = new DatabaseSync(config.databasePath);
  try {
    db.exec(`DROP TABLE assignment_sessions;
      ALTER TABLE assignments DROP COLUMN client_submitted_at;
      ALTER TABLE assignments DROP COLUMN prompt_sent_at;
      ALTER TABLE assignments DROP COLUMN source_start;
      ALTER TABLE assignments DROP COLUMN source_end;
      ALTER TABLE assignment_options DROP COLUMN timeout_ms;
      ALTER TABLE assignment_options DROP COLUMN session_options;
      DROP TABLE assignment_metrics;
      DROP TABLE tool_preferences;`);
  } finally {
    db.close();
  }
  const service = await launch(config, execution);
  try {
    assert.deepEqual(await (await service.request("/api/tasks", payload, "legacy")).json(), first);
    const prior = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(prior.sessionId, null);
    assert.equal(prior.resumed, false);
    assert.equal(prior.finishedAt, null);
    assert.equal(prior.clientSubmittedAt, null);
    assert.equal(prior.promptSentAt, null);
    assert.equal(prior.telemetry, null);
    assert.equal((await readState(service, first.taskId, 1, "succeeded")).sourceRange, null);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const receipt = await (await service.request("/api/commands/legacy-handoff")).json();
    assert.deepEqual(await (await service.request(path, followup, "legacy-handoff")).json(), receipt);
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "续聊旧派发", resumeFromAssignmentId: first.assignmentId,
    }, "no-session")).status, 400);
  } finally {
    await service.close();
  }
});

test("所有工具执行不限时，确认停止后自动释放会话占用", { timeout: 12_000 }, async t => {
  const config = await fixture(t);
  config.timeoutMs = 900;
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const mode = process.argv[1];
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      const send = payload => console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
      const reply = result => send({ id: request.id, result });
      if (request.method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
      if (request.method === "session/new" && mode !== "setup") reply({ sessionId: "session" });
      if (request.method === "session/list") reply({ sessions: [{ sessionId: "session", cwd: request.params.cwd }] });
      if (request.method === "session/load") reply({});
      if (request.method !== "session/prompt") continue;
      if (request.params.prompt[0].text === "保持执行" || mode === "shutdown") continue;
      await delay(1200);
      send({ method: "session/update", params: { sessionId: "session", update: {
        sessionUpdate: "agent_message_chunk", content: { type: "text", text: "执行完成" },
      } } });
      reply({ stopReason: "end_turn" });
    }
  `;
  config.tools = ["run", "setup", "shutdown"].map(id => ({
    id, name: id, command: process.execPath, args: ["--input-type=module", "-e", fakeTool, id],
  }));
  const service = await launch(config);
  let closed = false;
  try {
    const start = async (toolId: string, key = toolId, instruction = "验证派发", sessionId?: string) => {
      const response = await service.request("/api/tasks", { projectId: "test", toolId, instruction, sessionId }, key);
      assert.equal(response.status, 201);
      return response.json();
    };
    const current = await start("run", "hold", "保持执行");
    const active = await readState(service, current.taskId, 0, "running");
    const next = await start("run", "finish", "验证派发", "session");
    await readState(service, next.taskId, 0, "queued");
    await delay(config.timeoutMs + 100);
    assert.equal((await readState(service, current.taskId, 0, "running")).pid, active.pid);

    const stop = (assignmentId: string, key: string) =>
      service.request(`/api/assignments/${assignmentId}/stop`, {}, key);
    assert.equal((await (await service.request("/api/bootstrap")).json()).assignmentStopping, true);
    assert.equal((await stop("unknown", "unknown-stop")).status, 404);
    assert.equal((await stop(next.assignmentId, "queued-stop")).status, 409);
    const stopped = await stop(current.assignmentId, "current-stop");
    assert.equal(stopped.status, 202);
    assert.deepEqual(await stopped.json(), current);
    const check = await readState(service, current.taskId, 0, "interrupted");
    assert.match(check.error, /已手动停止执行/);
    assert.match(check.error, /本轮结果未知/);
    assert.equal(check.cancelledAt, null);
    assert.throws(() => process.kill(-active.pid, 0), { code: "ESRCH" });
    assert.equal((await stop(current.assignmentId, "current-stop")).status, 202);
    assert.equal((await readState(service, next.taskId, 0, "succeeded")).result.text, "执行完成");
    assert.equal((await stop(current.assignmentId, "late-stop")).status, 200);

    const starting = await start("setup");
    await readState(service, starting.taskId, 0, "starting");
    assert.equal((await stop(starting.assignmentId, "setup-stop")).status, 202);
    const interrupted = await readState(service, starting.taskId, 0, "interrupted");
    assert.equal(interrupted.error, "已手动停止执行");
    assert.equal(interrupted.cancelledAt, null);
    assert.equal(interrupted.result, null);

    const startupTimeout = await start("setup", "setup-timeout");
    const timeout = await readState(service, startupTimeout.taskId, 0, "failed");
    assert.equal(timeout.error, "工具创建会话超时");
    assert.equal(timeout.failureStage, "creating_session");

    const shutdown = await start("shutdown");
    const atShutdown = await readState(service, shutdown.taskId, 0, "running");
    await service.close();
    closed = true;
    assert.throws(() => process.kill(-atShutdown.pid, 0), { code: "ESRCH" });
    using database = new DatabaseSync(config.databasePath, { readOnly: true });
    const persisted = database.prepare("SELECT state, error FROM assignments WHERE id = ?").get(shutdown.assignmentId);
    assert.equal(persisted?.state, "failed");
    assert.match(String(persisted?.error), /工作机关闭时已停止执行/);
  } finally {
    if (!closed) await service.close();
  }
});

for (const { remoteStop, strippedToken } of [
  { remoteStop: true, strippedToken: false },
  { remoteStop: false, strippedToken: false },
  { remoteStop: true, strippedToken: true },
]) test(`服务崩溃后${remoteStop ? "远程停止旧执行" : "自动发现旧执行退出"}并释放原会话${strippedToken ? "（工具清除执行标记）" : ""}`, { timeout: 15_000 }, async t => {
  const config = await fixture(t);
  const callsPath = join(dirname(config.databasePath), "tool-calls");
  const fakeTool = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    for await (const line of createInterface({ input: process.stdin })) {
      const request = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
      if (request.method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
      if (request.method === "session/new") reply({ sessionId: "test-session" });
      if (request.method === "session/list") reply({
        sessions: ["test-session", "independent-session"].map(sessionId => ({ sessionId, cwd: request.params.cwd })),
      });
      if (request.method === "session/load") reply({});
      if (request.method === "session/prompt") {
        const instruction = request.params.prompt[0].text;
        const hold = instruction === "等待核对";
        if (hold) setInterval(() => {}, 1000);
        appendFileSync(process.argv[1], JSON.stringify({ pid: process.pid, instruction }) + "\n");
        console.log(JSON.stringify({
          jsonrpc: "2.0", method: "session/update", params: {
            sessionId: request.params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: hold ? "重启前预览" : "排队任务完成" } },
          },
        }));
        if (hold) continue;
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const toolArgs = ["--input-type=module", "-e", fakeTool, callsPath];
  config.tools = [{ id: "run", name: "run", command: strippedToken ? "/usr/bin/env" : process.execPath,
    args: strippedToken ? ["-i", process.execPath, ...toolArgs] : toolArgs }];
  config.timeoutMs = 12_000;
  const serviceProgram = `
    import { createApp } from ${JSON.stringify(new URL("./main.ts", import.meta.url).href)};
    const app = createApp(JSON.parse(process.argv[1]));
    console.log(await app.listen({ host: "127.0.0.1", port: 0 }));
  `;
  const children: ReturnType<typeof spawn>[] = [];
  let holdStopped = false;
  const calls = async () => {
    const log = await readFile(callsPath, "utf8").catch(error => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return log.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; instruction: string });
  };
  const start = async () => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", serviceProgram, JSON.stringify(config)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    const output = createInterface({ input: child.stdout });
    const exited = once(child, "exit");
    const [host] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(3000) }),
      exited.then(([code, signal]) => { throw new Error(`测试服务提前退出 (${code ?? signal})`); }),
    ]);
    assert.match(host, /^http:\/\/127\.0\.0\.1:\d+$/);
    return { child, exited, host, request: requests(host) };
  };

  try {
    const firstService = await start();
    const payload = { projectId: "test", toolId: "run", instruction: "等待核对" };
    const first = await (await firstService.request("/api/tasks", payload, "first")).json();
    const active = await readState(firstService, first.taskId, 0, "running");
    assert.ok(active.pid > 0);
    for (let attempt = 0; attempt < 80 && (await calls()).length === 0; attempt++) await delay(25);
    assert.deepEqual(await calls(), [{ pid: active.pid, instruction: "等待核对" }]);
    let preview;
    for (let attempt = 0; attempt < 80; attempt++) {
      preview = liveText((await eventSnapshot(firstService, first.taskId)).liveAssignments[0]);
      if (preview) break;
      await delay(25);
    }
    assert.equal(preview, "重启前预览");
    const next = await (await firstService.request("/api/tasks", {
      ...payload, sessionId: "test-session", instruction: "排队",
    }, "next")).json();
    await readState(firstService, next.taskId, 0, "queued");

    firstService.child.kill("SIGKILL");
    assert.deepEqual(await firstService.exited, [null, "SIGKILL"]);
    const service = await start();
    const recovered = await readState(service, first.taskId, 0, "needs_check");
    assert.equal(recovered.executionCheckpoint.stage, "running");
    assert.equal(recovered.executionCheckpoint.promptAttempted, true);
    assert.equal(recovered.executionCheckpoint.stopReason, null);
    assert.equal(recovered.executionCheckpoint.pid, active.pid);
    assert.deepEqual((await eventSnapshot(service, first.taskId)).liveAssignments, []);
    await readState(service, next.taskId, 0, "queued");
    const { queue, workstationUuid } = await (await service.request("/api/bootstrap")).json();
    assert.equal(queue.head[0].blockerAssignmentId, first.assignmentId);
    assert.equal(queue.head[0].blockerTaskId, first.taskId);
    const confirmed = await service.request(`/api/assignments/${first.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "测试确认" }, "still-running", { "x-windrose-expected-workstation": workstationUuid });
    assert.equal(confirmed.status, 409);
    assert.match((await confirmed.json()).error, /仍有可确认的存活进程/);
    assert.deepEqual(await (await service.request("/api/tasks", payload, "first")).json(), first);
    const independent = await (await service.request("/api/tasks", {
      ...payload, sessionId: "independent-session", instruction: "并行",
    }, "independent")).json();
    await readState(service, independent.taskId, 0, "succeeded");
    await readState(service, next.taskId, 0, "queued");
    assert.deepEqual((await calls()).map(call => call.instruction), ["等待核对", "并行"]);

    if (remoteStop) {
      const stopPath = `/api/assignments/${first.assignmentId}/stop`;
      const relayPath = `/w/pc${stopPath}`;
      const gateway = await gatewayFixture(t, async (request, response) => {
        assert.equal(request.method, "POST");
        assert.equal(request.url, relayPath);
        assert.match(request.headers.authorization ?? "", /^Basic /);
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        const result = await service.request(stopPath, body, String(request.headers["idempotency-key"]));
        gatewayJson(response, result.status, await result.json());
      });
      const relay = await launch((await relayWorkspace(t, gateway)).config);
      t.after(() => relay.close());
      const { headers } = await readWorkspaceBinding(relay.host);
      for (let i = 0; i < 2; i++) {
        const stopped = await relay.request(relayPath, {}, "stop-recovered", { ...headers, origin: relay.host });
        assert.equal(stopped.status, 202);
        assert.deepEqual(await stopped.json(), first);
      }
    } else {
      process.kill(-active.pid, "SIGTERM");
      await delay(2100);
    }
    const settled = await readState(service, first.taskId, 0, remoteStop ? "interrupted" : "failed", 400);
    assert.match(settled.error, /旧执行已停止，本轮结果未知/);
    assert.throws(() => process.kill(-active.pid, 0), { code: "ESRCH" });
    holdStopped = true;
    assert.equal((await readState(service, next.taskId, 0, "succeeded")).result.text, "排队任务完成");
    assert.deepEqual((await calls()).map(call => call.instruction), ["等待核对", "并行", "排队"]);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
    }
    if (!holdStopped) {
      for (const call of await calls()) {
        if (call.instruction !== "等待核对") continue;
        try { process.kill(-call.pid, "SIGKILL"); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
  }
});

test("远程停止旧执行时，原 PID 上的无标记进程保持运行且原会话继续占用", async t => {
  const config = await fixture(t);
  const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
  await once(other, "spawn");
  t.after(async () => {
    if (other.exitCode === null && other.signalCode === null) {
      const exited = once(other, "exit");
      other.kill();
      await exited;
    }
  });
  const service = await launch(config, { execute: async () => { throw new UnconfirmedExitError("旧执行未知"); } });
  t.after(() => service.close());
  const payload = { projectId: "test", toolId: "one", instruction: "旧执行", sessionId: "same" };
  const old = await (await service.request("/api/tasks", payload, "old")).json();
  await readState(service, old.taskId, 0, "needs_check");
  using db = new DatabaseSync(config.databasePath);
  setRecoveredExecutionFixture(db, old.assignmentId);
  db.prepare("UPDATE assignments SET pid = ? WHERE id = ?").run(other.pid!, old.assignmentId);
  const next = await (await service.request("/api/tasks", { ...payload, instruction: "等待" }, "next")).json();
  await readState(service, next.taskId, 0, "queued");
  assert.equal((await service.request(`/api/assignments/${old.assignmentId}/stop`, {}, "stop-other")).status, 202);
  let pending = await readState(service, old.taskId, 0, "needs_check");
  for (let attempt = 0; attempt < 80 && !pending.error.includes("无法验证旧进程归属"); attempt++) {
    await delay(25);
    pending = await readState(service, old.taskId, 0, "needs_check");
  }
  assert.match(pending.error, /无法验证旧进程归属/);
  assert.doesNotThrow(() => process.kill(other.pid!, 0));
  await readState(service, next.taskId, 0, "queued");
});

test("网页登记动态启停监听，保留本机身份并校验每次绑定的秘密", async t => {
  const config = await fixture(t);
  config.remoteToolApprovals = true;
  config.tools = [{ ...config.tools[0], id: "codex" }, ...config.tools.slice(1)];
  const directory = config.projects[0].cwd;
  const tls = await tlsFixture(directory);
  const dir = join(directory, "var/remote");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const paths = { dir, config: join(directory, "windrose.local.json"),
    profile: join(dir, "workstation.json"), binding: join(dir, "connection.json") };
  await writeFile(join(dir, "workstation.crt"), tls.cert, { mode: 0o644 });
  await writeFile(join(dir, "workstation.key"), tls.key, { mode: 0o600 });
  const remote = await reservePort();
  let reservationClosed: Promise<void> | undefined;
  const stopReservation = () => reservationClosed ??= remote.close();
  t.after(stopReservation);
  const origin = "https://windrose.example.test";
  const execution = Promise.withResolvers<ToolOptions>();
  const releaseExecution = Promise.withResolvers<void>();
  type RegisterPairing = NonNullable<NonNullable<Parameters<typeof createApp>[1]>["registerPairing"]>;
  let pairing!: Parameters<RegisterPairing>[1];
  const service = await launch(config, {
    pairingPaths: paths,
    registerPairing(_app, options) { pairing = options; },
    execute: async (_tool, options) => {
      execution.resolve(options);
      await Promise.race([releaseExecution.promise, delay(5000, undefined, { signal: options.signal, ref: false })]);
      return { text: "绑定期间继续执行" };
    },
  });
  t.after(service.close);
  const localRequest = service.request;
  const remoteRequest = remoteRequests(remote.port, tls.cert);
  const localIdentity = (await (await localRequest("/api/bootstrap")).json()).workstationUuid;
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, null);
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const id = "c".repeat(32);
  const writeProfile = async (proxySecret: string) => {
    const binding = { host: "windrose.example.test", sshPort: 22, publicOrigin: origin, relayUser: "windrose-ws-1234567890ab", relayPort: 14318 };
    const enrollment = { ...binding, hostKey, proxySecret };
    const save = (name: string, value: object) => writeFile(name, JSON.stringify(value), { mode: 0o600 });
    await save(paths.binding, binding);
    await writeFile(join(dir, "known_hosts"), "windrose-relay " + hostKey + "\n", { mode: 0o600 });
    await save(paths.profile, { publicOrigin: origin, remotePort: remote.port, proxySecret });
    await save(join(dir, "pairing.json"), { id, name: "测试", origin, secret: "d".repeat(64), confirmation: "e".repeat(64),
      port: remote.port, state: "pending-tunnel", enrollment });
    return { id, port: remote.port, enrollment };
  };
  const firstSecret = "a".repeat(64);
  const nextSecret = "b".repeat(64);
  const authenticated = (proxySecret: string) => ({ "x-windrose-proxy-secret": proxySecret });
  const queued = await localRequest("/api/tasks", { projectId: "test", toolId: "codex", instruction: "继续本机任务" }, "before-binding");
  assert.equal(queued.status, 201);
  const { taskId } = await queued.json();
  const toolOptions = await execution.promise;
  assert.equal(toolOptions.isApprovalAvailable?.(), false);
  assert.equal(typeof toolOptions.onApproval, "function");
  const first = await writeProfile(firstSecret);
  assert.equal(pairing.isAvailable?.(), true);
  try {
    await assert.rejects(pairing.activate(first), { code: "EADDRINUSE" });
    assert.equal((await localRequest("/api/health")).status, 200);
  } finally { await stopReservation(); }
  await pairing.activate(first);
  await pairing.activate(first);
  assert.equal(toolOptions.isApprovalAvailable?.(), true);
  await assert.rejects(pairing.activate({ ...first, id: "f".repeat(32) }), /不匹配/);
  assert.equal((await remoteRequest("/api/health")).status, 401);
  assert.equal((await (await remoteRequest("/api/bootstrap", undefined, undefined,
    authenticated(firstSecret))).json()).workstationUuid, localIdentity);
  const publicKey = (await (await localRequest("/api/push")).json()).publicKey;
  assert.equal(typeof publicKey, "string");
  const oldSocket = connectTls({ host: "127.0.0.1", port: remote.port, ca: tls.cert, servername: tlsTestName });
  t.after(() => oldSocket.destroy());
  await once(oldSocket, "secureConnect");
  const disconnected = new Promise<void>(resolve => oldSocket.once("close", () => resolve()));
  oldSocket.on("error", error => assert.equal((error as NodeJS.ErrnoException).code, "ECONNRESET"));
  await pairing.deactivate(id);
  await disconnected;
  await assert.rejects(remoteRequest("/api/health"), { code: "ECONNREFUSED" });
  assert.equal((await localRequest("/api/health")).status, 200);
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, null);
  const next = await writeProfile(nextSecret);
  await assert.rejects(pairing.activate(first), /不匹配/);
  await pairing.activate(next);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(firstSecret))).status, 401);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(nextSecret))).status, 200);
  assert.equal((await (await localRequest("/api/push")).json()).publicKey, publicKey);
  releaseExecution.resolve();
  assert.equal((await readState(service, taskId, 0, "succeeded")).result.text, "绑定期间继续执行");
  await service.close();
  const cli = await launch({ ...config, publicOrigin: origin, remotePort: remote.port }, {
    proxySecret: nextSecret,
    remoteTls: { certPath: join(dir, "workstation.crt"), keyPath: join(dir, "workstation.key") },
    pairingPaths: paths,
    registerPairing(_app, options) { pairing = options; },
  });
  t.after(cli.close);
  assert.equal(pairing.isListening?.(id), false);
  await assert.rejects(pairing.activate(next), /已有工作机远程入口/);
  await pairing.deactivate(id);
  assert.equal((await remoteRequest("/api/health", undefined, undefined, authenticated(nextSecret))).status, 200);
});

test("绑定凭据和私钥不可通过静态根、符号链接或硬链接访问", async t => {
  const config = await fixture(t);
  const directory = config.projects[0].cwd;
  config.webRoot = directory;
  const dir = join(directory, "var/remote");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const secret = join(dir, "pairing.json.tmp-example");
  await writeFile(secret, "private payload", { mode: 0o600 });
  await symlink(secret, join(directory, "symlink.json"));
  await link(secret, join(directory, "hardlink.json"));
  const service = await launch(config, {
    pairingPaths: { dir, config: join(directory, "windrose.local.json"), profile: join(dir, "workstation.json"),
      binding: join(dir, "connection.json") },
  });
  t.after(service.close);
  for (const path of ["/var/remote/pairing.json.tmp-example", "/symlink.json", "/hardlink.json"]) {
    assert.equal((await service.request(path)).status, 404, path);
  }
  assert.equal((await service.request("/api/remote-pairing", undefined, undefined,
    { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await service.request("/api/remote-pairing")).status, 200);
});

test("本机与远程共用队列，且远程代理鉴权独立于请求头", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  config.remotePort = remote.port;
  config.publicOrigin = "https://windrose.example.test";
  config.webRoot = config.projects[0].cwd;
  await writeFile(join(config.webRoot, "index.html"), "Windrose 测试");
  const headers = { "x-windrose-proxy-secret": "sample-value" };
  await remote.close();
  const options = {
    remoteTls: tls, proxySecret: headers["x-windrose-proxy-secret"], execute: async () => ({ text: "完成" }),
  };
  const app = createApp(config, options);
  const local = await app.listen({ host: "127.0.0.1", port: 0 });
  const requestLocal = requests(local);
  const requestRemote = remoteRequests(remote.port, tls.cert);
  try {
    for (const path of ["/", "/index.html"]) {
      const localPage = await requestLocal(path);
      assert.equal(localPage.status, 200);
      assert.equal(localPage.headers.get("content-security-policy"), "frame-ancestors 'none'");
    }
    assert.deepEqual(await (await requestLocal("/api/health")).json(), { status: "ready" });
    const localPush = await (await requestLocal("/api/push")).json();
    assert.equal(typeof localPush.publicKey, "string");
    assert.deepEqual(await (await requestRemote("/api/push", undefined, undefined, headers)).json(), localPush);
    await assert.rejects(requests(`http://127.0.0.1:${remote.port}`)("/api/health", undefined, undefined, headers));
    await assert.rejects(remoteRequests(remote.port, tls.cert, "wrong.example.test")("/api/health"), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    const other = await tlsFixture(config.projects[0].cwd);
    await assert.rejects(remoteRequests(remote.port, other.cert)("/api/health"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    assert.equal((await requestRemote("/")).status, 401);
    assert.equal((await requestRemote("/api/health")).status, 401);
    const nonce = randomBytes(16).toString("hex");
    const challenge = { "x-windrose-health-nonce": nonce };
    const proof = await requestRemote("/api/health", undefined, undefined, challenge);
    assert.equal(proof.status, 401);
    assert.equal(proof.headers.get("cache-control"), "no-store");
    assert.equal(proof.headers.get("x-windrose-health-proof"), remoteHealthProof(headers["x-windrose-proxy-secret"], nonce));
    for (const response of [
      await requestLocal("/api/health", undefined, undefined, challenge),
      await requestRemote("/", undefined, undefined, challenge),
      await requestRemote("/api/health", undefined, undefined, { "x-windrose-health-nonce": "invalid" }),
    ]) assert.equal(response.headers.get("x-windrose-health-proof"), null);
    assert.equal((await requestRemote("/api/bootstrap", undefined, undefined, {
      "x-windrose-proxy-secret": "forged-value", "x-forwarded-host": new URL(local).host,
      "x-forwarded-for": "127.0.0.1",
    })).status, 401);
    assert.deepEqual(await (await requestRemote("/api/health", undefined, undefined, headers)).json(), { status: "ready" });
    const page = await requestRemote("/", undefined, undefined, headers);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(await page.text(), "Windrose 测试");
    const task = { projectId: "test", toolId: "one", instruction: "验证" };
    assert.equal((await requestRemote("/api/tasks", task, "one", headers)).status, 403);
    assert.equal((await requestRemote("/api/tasks", task, "one", { ...headers, origin: local })).status, 403);
    assert.equal((await requestLocal("/api/tasks", task, "one", { ...headers, origin: config.publicOrigin })).status, 403);
    const remoteReceipt = await requestRemote("/api/tasks", task, "one", { ...headers, origin: config.publicOrigin });
    assert.equal(remoteReceipt.status, 201);
    const receipt = await remoteReceipt.json();
    const localReceipt = await requestLocal("/api/tasks", task, "one", { origin: local });
    assert.equal(localReceipt.status, 201);
    assert.deepEqual(await localReceipt.json(), receipt);
    await readState({ request: requestLocal }, receipt.taskId, 0, "succeeded");
  } finally {
    await app.close();
  }
  await assert.rejects(requestRemote("/api/health"));
  await assert.rejects(requestLocal("/api/health"));
});

test("单次审批仅由已授权的远程入口处理，同一轮中旧回执不会回应新请求", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "approval-fixture-secret";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.tools = [{ ...tools[0], id: "codex" }];
  const decisions: string[] = [];
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret, execute: async (_tool, options) => {
    options.onReady?.();
    for (const command of ["pwd", "printf 'fixture'"]) {
      decisions.push(await options.onApproval!({ command, cwd: options.cwd }, options.signal!));
    }
    return { text: "已从同一轮继续" };
  } });
  t.after(() => service.close());
  const secured = remoteRequests(remote.port, tls.cert);
  const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const remoteCall = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);
  assert.equal((await (await remoteCall("/api/bootstrap")).json()).toolApprovals, true);
  assert.equal((await (await service.request("/api/bootstrap")).json()).toolApprovals, undefined);

  const start = await remoteCall("/api/tasks", { projectId: "test", toolId: "codex", instruction: "启动受控任务" }, "approval-start");
  assert.equal(start.status, 201);
  const { taskId, assignmentId } = await start.json();
  const approvalPath = `/api/assignments/${assignmentId}/approvals/`;

  async function pending(command: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      const snapshot = await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated);
      const approval = snapshot.liveAssignments[0]?.approval;
      if (approval?.command === command) return approval;
      await delay(20);
    }
    throw new Error(`未看到审批 ${command}`);
  }

  const first = await pending("pwd");
  const localStatus = await eventSnapshot(service, taskId);
  const local = localStatus.liveAssignments[0];
  const locator = local.approvalPending.locator;
  assert.match(locator, /^[a-f0-9-]{36}$/);
  assert.deepEqual(local.approvalPending, { count: 1, expiresAt: first.expiresAt, locator });
  assert.equal(local.approval, undefined);
  assert.equal(local.approvals, undefined);
  assert.ok(!JSON.stringify(local).includes(first.requestId));
  assert.ok(!JSON.stringify(local).includes(first.command));
  const overview = await (await remoteCall("/api/overview")).json();
  assert.equal(overview.pendingApprovals.length, 1);
  assert.equal(overview.pendingApprovals[0].requestId, first.requestId);
  assert.equal(overview.pendingApprovals[0].locator, locator);
  assert.equal((await remoteCall(approvalPath + locator, { decision: "allow" }, "approval-locator")).status, 409);
  assert.equal(overview.pendingApprovals[0].command, undefined);
  assert.equal((await service.request(approvalPath + first.requestId, { decision: "allow" }, "approval-local")).status, 403);
  assert.equal((await secured(approvalPath + first.requestId, { decision: "allow" }, "approval-unauth")).status, 401);
  const firstReply = await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-first");
  assert.equal(firstReply.status, 202);
  const second = await pending("printf 'fixture'");
  const delta = await eventSnapshot(service, taskId);
  const next = (await (await remoteCall("/api/overview")).json()).pendingApprovals[0];
  assert.notEqual(next.locator, locator);
  assert.deepEqual(delta.liveAssignments[0].approvalPending, { count: 1, expiresAt: second.expiresAt, locator: next.locator });
  const repeated = await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-first");
  assert.equal(repeated.status, 202);
  assert.deepEqual(await repeated.json(), await firstReply.json());
  assert.equal((await remoteCall(approvalPath + first.requestId, { decision: "allow" }, "approval-repeated")).status, 409);
  assert.equal((await remoteCall(approvalPath + second.requestId, { decision: "cancel" }, "approval-second")).status, 202);
  await readState(service, taskId, 0, "succeeded");
  assert.deepEqual(decisions, ["allow", "cancel"]);
});

test("任务紧凑读取保留旧锚点，超大原文可单独读取", async t => {
  const config = await fixture(t);
  const large = "结果📃".repeat(94_000);
  const service = await launch(config, { execute: async () => ({ text: large }) });
  t.after(() => service.close());
  const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "一轮" }, "compact-start");
  const { taskId, assignmentId } = await created.json();
  const complete = await readState(service, taskId, 0, "succeeded");
  const route = `/api/tasks/${taskId}`;
  const detail = await (await service.request(`${route}?view=compact&anchorId=${complete.result.resultId}`)).json();
  assert.equal(detail.view, "compact");
  assert.equal(detail.assignments[0].result.resultId, complete.result.resultId);
  assert.equal(detail.assignments[0].result.text, undefined);
  assert.equal(detail.assignments[0].bodiesLoaded, false);
  const raw = await (await service.request(`${route}?view=bodies&ids=${assignmentId}`)).json();
  assert.equal(raw.version, detail.version);
  assert.equal(raw.bodies[0].result.text, large);
  assert.equal((await service.request(`${route}?view=bodies&ids=invalid`)).status, 400);
  assert.equal((await service.request(`${route}?view=compact`, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
});

test("真实远端 TLS 入口默认关闭项目管理，目标明确开启后只允许可信同源操作", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const managedDirectory = join(root, "远端项目");
  await mkdir(managedDirectory);
  const tls = await tlsFixture(root);
  const proxySecret = "project-management-test-secret";
  const publicOrigin = "https://windrose.example.test";
  const authenticated = { "x-windrose-proxy-secret": proxySecret };
  const trusted = { ...authenticated, origin: publicOrigin, "sec-fetch-site": "same-origin" };
  let projectId: string | undefined;
  for (const enabled of [false, true]) {
    const reserved = await reservePort();
    await reserved.close();
    const service = await launch({
      ...config, publicOrigin, remotePort: reserved.port, ...(enabled ? { remoteProjectManagement: true } : {}),
    }, { remoteTls: tls, proxySecret });
    const request = remoteRequests(reserved.port, tls.cert);
    try {
      const remoteBootstrap = await request("/api/bootstrap", undefined, undefined, authenticated);
      const data = await remoteBootstrap.json();
      assert.equal(data.projectManagement, enabled);
      const overview = await request("/api/overview", undefined, undefined, authenticated);
      assert.equal((await overview.json()).projectManagement, enabled);
      assert.equal(data.projects.some((entry: object) => Object.hasOwn(entry, "cwd")), false);
      const forged = { ...trusted, "x-forwarded-for": "127.0.0.1", "x-forwarded-host": new URL(service.host).host };
      assert.equal((await request(projectManagement)).status, 401);
      assert.equal((await request(projectManagement, undefined, undefined,
        { ...authenticated, "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await request(projectRegistrations, { cwd: managedDirectory }, "missing-origin", authenticated)).status, 403);
      if (!enabled) {
        const denied = await request(projectManagement, undefined, undefined, forged);
        assert.equal(denied.status, 403);
        assert.equal((await denied.json()).errorCode, "PROJECT_MANAGEMENT_DISABLED");
        assert.equal((await request(projectRegistrations, { cwd: managedDirectory }, "disabled", forged)).status, 403);
        assert.equal((await request(projectRegistrations + "/test", { delete: true }, "delete-disabled", forged)).status, 403);
        assert.equal((await request(projectManagement + "/discover", { toolId: "one" }, "discover-disabled", forged)).status, 403);
        const local = await service.request(projectRegistrations, { cwd: managedDirectory }, "local-add",
          { origin: service.host });
        assert.equal(local.status, 201);
        ({ projectId } = await local.json());
        const receipt = await request("/api/commands/local-add", undefined, undefined, authenticated);
        assert.deepEqual(await receipt.json(), { projectId });
      } else {
        assert.equal((await request(projectRegistrations + "/" + projectId, { name: "远端已改名" }, "remote-rename", trusted)).status, 200);
        const listing = await request(projectManagement, undefined, undefined, trusted);
        assert.equal(listing.status, 200);
        assert.equal(listing.headers.get("cache-control"), "no-store");
        assert.deepEqual((await listing.json()).projects.at(-1),
          { id: projectId, name: "远端已改名", cwd: managedDirectory, source: "managed" });
        const project = projectRegistrations + "/" + projectId;
        assert.equal((await request(project, { archived: true }, "remote-archive", trusted)).status, 200);
        assert.equal((await request(project, { delete: true }, "remote-delete", trusted)).status, 200);
      }
    } finally {
      await service.close();
    }
  }
});

async function gatewayFixture(t: TestContext, receive: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer((request, response) => {
    void Promise.resolve().then(() => receive(request, response)).catch(error => response.destroy(error));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

function gatewayJson(response: ServerResponse, status: number, body: object,
  headers: Record<string, string> = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

async function relayWorkspace(t: TestContext, origin: string, config?: ServiceConfig) {
  config ??= await fixture(t);
  const directory = dirname(config.databasePath);
  const webRoot = join(directory, "bundle");
  const credentialsFile = join(webRoot, "ecs-credentials.json");
  await mkdir(join(webRoot, "assets"), { recursive: true });
  await writeFile(join(webRoot, "index.html"), '<!doctype html><html><head><script src="./assets/index.js"></script></head></html>');
  await writeFile(join(webRoot, "assets", "index.js"), "// 本机可信静态资源");
  await writeFile(credentialsFile, JSON.stringify({ email: "owner@example.test", password: "relay-private-password" }), { mode: 0o600 });
  config.webRoot = webRoot;
  config.remoteWorkstations = { origin, credentialsFile };
  return { config, webRoot, credentialsFile };
}

async function readWorkspaceBinding(host: string, instanceId = "pc") {
  const response = await fetch(`${host}/w/${instanceId}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  const value = /<meta name="windrose-target-binding" content="([a-f0-9]{64})">/.exec(html)?.[1];
  assert.ok(value);
  return { html, headers: { "X-Windrose-Target-Binding": value } };
}

test("本机通知代理只接受原目标绑定和本机来源，原样转发固定操作", async t => {
  const received: { path?: string; method?: string; origin?: string; instance?: string | string[] }[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    received.push({ path: request.url, method: request.method,
      origin: request.headers.origin, instance: request.headers["x-windrose-instance"] });
    gatewayJson(response, 200, { ok: true });
  });
  const { config, webRoot } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  assert.equal((await service.request("/w/pc/api/push", undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await service.request("/w/pc/api/push/subscriptions", {}, "push-1", { ...headers, Origin: gateway })).status, 403);
  const read = await service.request("/w/pc/api/push", undefined, undefined, headers);
  assert.equal(read.headers.get("cache-control"), "no-store");
  assert.equal(read.status, 200);
  const local = { ...headers, Origin: service.host };
  assert.equal((await service.request("/w/pc/api/push/subscriptions", {}, "push-1", local)).status, 200);
  assert.equal((await service.request("/w/pc/api/push/subscriptions/revoke", {}, "push-2", local)).status, 200);
  assert.deepEqual(received, [
    { path: "/w/pc/api/push", method: "GET", origin: undefined, instance: undefined },
    { path: "/w/pc/api/push/subscriptions", method: "POST", origin: gateway, instance: "pc" },
    { path: "/w/pc/api/push/subscriptions/revoke", method: "POST", origin: gateway, instance: "pc" },
  ]);
  await service.request("/api/push");
  await symlink(config.databasePath, join(webRoot, "assets", "state.js"));
  await symlink(config.databasePath + "-wal", join(webRoot, "assets", "wal.js"));
  for (const path of ["/assets/state.js", "/assets/wal.js", "/w/pc/assets/state.js", "/w/pc/assets/wal.js"]) {
    assert.equal((await service.request(path)).status, 404, path);
  }
  const share = await fetch(`${service.host}/pwa/share-target`, { method: "POST", body: new FormData() });
  assert.equal(share.status, 405);
  assert.equal(received.length, 3);
});

test("本机远端代理用原绑定和同源请求转发项目管理", async t => {
  const forwarded: { path?: string; instance?: string | string[]; origin?: string; key?: string | string[] }[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    forwarded.push({ path: request.url, instance: request.headers["x-windrose-instance"],
      origin: request.headers.origin, key: request.headers["idempotency-key"] });
    gatewayJson(response, 200, { ok: true });
  });
  const { config } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  const prefix = "/w/pc" + projectManagement;
  assert.equal((await service.request(prefix, undefined, undefined,
    { "X-Windrose-Target-Binding": "other" })).status, 409);
  assert.equal((await service.request(prefix + "/projects", { cwd: "/project" }, "wrong-origin",
    { ...headers, origin: gateway })).status, 403);
  assert.equal((await service.request(prefix, undefined, undefined, headers)).status, 200);
  const local = { ...headers, origin: service.host };
  assert.equal((await service.request(prefix + "/projects", { cwd: "/project" }, "remote-add", local)).status, 200);
  assert.equal((await service.request(prefix + "/projects/test", { archived: true }, "remote-archive", local)).status, 200);
  assert.equal((await service.request(prefix + "/discover", { toolId: "one" }, "remote-discover", local)).status, 200);
  assert.deepEqual(forwarded, [
    { path: prefix, instance: undefined, origin: undefined, key: undefined },
    { path: prefix + "/projects", instance: "pc", origin: gateway, key: "remote-add" },
    { path: prefix + "/projects/test", instance: "pc", origin: gateway, key: "remote-archive" },
    { path: prefix + "/discover", instance: "pc", origin: gateway, key: "remote-discover" },
  ]);
});

test("本机远端目录只返回必要字段，使用自己的 bundle 且静态路径不泄露凭据", async t => {
  const captured: { path?: string; authorization?: string }[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    captured.push({ path: request.url, authorization: request.headers.authorization });
    gatewayJson(response, 200, { instances: [
      { id: "pc", name: "工作机", relayPort: 9999 }, { id: "spare", name: "备用工作机" },
    ] }, { "set-cookie": "remote=1" });
  });
  const { config, webRoot, credentialsFile } = await relayWorkspace(t, origin);
  await symlink(credentialsFile, join(webRoot, "alias.json"));
  await link(credentialsFile, join(webRoot, "assets", "alias.json"));
  const service = await launch(config);
  t.after(() => service.close());
  const { html, headers } = await readWorkspaceBinding(service.host);
  const workstationPage = await fetch(service.host + "/w/pc/", { method: "HEAD" });
  assert.equal(workstationPage.status, 200);
  assert.equal(workstationPage.headers.get("content-security-policy"), "frame-ancestors 'none'");
  const spare = (await readWorkspaceBinding(service.host, "spare")).headers;
  assert.notEqual(headers["X-Windrose-Target-Binding"], spare["X-Windrose-Target-Binding"]);
  const directory = await service.request("/api/remote-workstations");
  assert.deepEqual(await directory.json(), { configured: true, shareOrigin: origin, instances: [
    { id: "pc", name: "工作机", targetBinding: headers["X-Windrose-Target-Binding"] },
    { id: "spare", name: "备用工作机", targetBinding: spare["X-Windrose-Target-Binding"] },
  ] });
  assert.equal(directory.headers.get("set-cookie"), null);
  assert.equal(directory.headers.get("cache-control"), "no-store");
  assert.deepEqual(captured, [{ path: "/api/instances", authorization: `Basic ${Buffer.from("owner@example.test:relay-private-password").toString("base64")}` }]);
  assert.ok(html.includes(`<meta name="windrose-share-origin" content="${origin}">`));
  assert.doesNotMatch(html, /relay-private-password/);
  assert.equal(await (await service.request("/w/pc/assets/index.js")).text(), "// 本机可信静态资源");
  for (const path of ["/ecs-credentials.json", "/alias.json", "/w/pc/assets/alias.json"]) {
    const response = await service.request(path, undefined, undefined, { Range: "bytes=0-20" });
    assert.equal(response.status, 404, path);
    assert.doesNotMatch(await response.text(), /relay-private-password/);
  }
  assert.equal(captured.length, 1);
  const replacement = join(dirname(webRoot), "rotating-credentials.json");
  await writeFile(replacement, JSON.stringify({ email: "owner@example.test", password: "rotated-password" }), { mode: 0o600 });
  await rename(replacement, credentialsFile);
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, headers)).status, 200);
  assert.deepEqual(captured[1], { path: "/w/pc/api/bootstrap", authorization: `Basic ${Buffer.from("owner@example.test:rotated-password").toString("base64")}` });
  await chmod(credentialsFile, 0o644);
  const invalidCredentials = await service.request("/api/remote-workstations");
  assert.equal(invalidCredentials.status, 503);
  assert.equal((await invalidCredentials.json()).errorCode, "ECS_CONNECTION_INVALID");
  assert.deepEqual(await (await service.request("/api/health")).json(), { status: "ready" });
  assert.equal(captured.length, 2);
  const target = join(webRoot, "assets", "private-target.json");
  await chmod(credentialsFile, 0o600);
  await rename(credentialsFile, target);
  await symlink(target, credentialsFile);
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, headers)).status, 503);
  assert.equal((await service.request("/w/pc/assets/private-target.json")).status, 404);
  assert.equal(captured.length, 2);
});

test("邀请获得的设备凭据无需重启即可加载目录和派单，停权后拒绝旧转发", async t => {
  const token = "4".repeat(64);
  const requests: { path?: string; authorization?: string; idempotencyKey?: string | string[] }[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    requests.push({ path: request.url, authorization: request.headers.authorization,
      idempotencyKey: request.headers["idempotency-key"] });
    gatewayJson(response, 200, request.url === "/api/instances" ? { instances: [{ id: "pc", name: "测试工作机" }] } : { ok: true });
  });
  const { config } = await relayWorkspace(t, origin);
  config.remoteWorkstations = undefined;
  const dir = join(dirname(config.databasePath), "var", "remote");
  let managed: { origin: string; token: string } | undefined;
  const service = await launch(config, {
    pairingPaths: { dir, config: join(dirname(config.databasePath), "service.json"),
      binding: join(dir, "connection.json"), profile: join(dir, "workstation.json") },
    registerPairing() { return () => managed; },
  });
  t.after(() => service.close());
  assert.deepEqual(await (await service.request("/api/remote-workstations")).json(), { configured: false, instances: [] });
  managed = { origin, token };
  const directory = await service.request("/api/remote-workstations");
  assert.equal(directory.status, 200);
  assert.doesNotMatch(await directory.text(), new RegExp(token));
  const { headers } = await readWorkspaceBinding(service.host);
  const dispatch = { projectId: "test", toolId: "one", instruction: "经设备凭据派单" };
  const requestHeaders = { ...headers, Origin: service.host };
  assert.equal((await service.request("/w/pc/api/tasks", dispatch, "device-command", requestHeaders)).status, 200);
  assert.deepEqual(requests, [
    { path: "/api/instances", authorization: `Bearer ${token}`, idempotencyKey: undefined },
    { path: "/w/pc/api/tasks", authorization: `Bearer ${token}`, idempotencyKey: "device-command" },
  ]);
  managed = undefined;
  assert.equal((await service.request("/w/pc/api/tasks", dispatch, "stale-device", requestHeaders)).status, 404);
  assert.equal(requests.length, 2);
});

test("ECS 运维签发的设备文件固定网关来源并拒绝无效令牌", async t => {
  const token = "5".repeat(64);
  const received: (string | undefined)[] = [];
  const origin = await gatewayFixture(t, (request, response) => {
    received.push(request.headers.authorization);
    gatewayJson(response, 401, { error: "登录凭据已撤销" }, { "www-authenticate": "Bearer" });
  });
  const { config, credentialsFile } = await relayWorkspace(t, origin);
  const service = await launch(config);
  t.after(() => service.close());
  await writeFile(credentialsFile, JSON.stringify({ token, origin: "https://wrong.example.test", instanceId: "ws-123456789abc" }));
  assert.equal((await service.request("/api/remote-workstations")).status, 503);
  await writeFile(credentialsFile, JSON.stringify({ token, origin, instanceId: "ws-123456789abc" }));
  const revoked = await service.request("/api/remote-workstations");
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).errorCode, "ECS_AUTH_REQUIRED");
  assert.deepEqual(received, [`Bearer ${token}`]);
});

test("远端配置相对主配置解析，配置无效时本机任务入口仍可用", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const local = await launch(config, { execute: async () => ({ text: "本机结果" }) });
  assert.deepEqual(await (await local.request("/api/remote-workstations")).json(), { configured: false, instances: [] });
  await local.close();
  const location = join(directory, "windrose.json");
  await writeFile(location, JSON.stringify({ ...config, port: 4317, remoteWorkstations: {
    origin: "https://entry.example.test/not-an-origin", credentialsFile: "./credentials.json",
  } }));
  const loaded = loadConfig(location);
  assert.equal(loaded.remoteWorkstations?.credentialsFile, join(directory, "credentials.json"));
  const invalid = await launch(loaded, { execute: async () => ({ text: "本机结果" }) });
  t.after(() => invalid.close());
  const remoteDirectory = await invalid.request("/api/remote-workstations");
  assert.equal(remoteDirectory.status, 503);
  assert.equal((await remoteDirectory.json()).errorCode, "ECS_CONNECTION_INVALID");
  const localTask = await invalid.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "只用本机" }, "local");
  assert.equal(localTask.status, 201);
  assert.equal((await readState(invalid, (await localTask.json()).taskId, 0, "succeeded")).result.text, "本机结果");
});

test("本机远端代理拦截陈旧绑定、非本机监听器和任意路径，保留既有本机可用性", async t => {
  const paths: string[] = [];
  const oldOrigin = await gatewayFixture(t, (_request, response) => gatewayJson(response, 200, {}));
  const origin = await gatewayFixture(t, (request, response) => {
    paths.push(request.url!);
    gatewayJson(response, 200, {});
  });
  const previous = await relayWorkspace(t, oldOrigin);
  const originalApp = await launch(previous.config);
  const stale = (await readWorkspaceBinding(originalApp.host)).headers;
  await originalApp.close();
  const current = await relayWorkspace(t, origin);
  const tls = await tlsFixture(dirname(current.config.databasePath));
  const remote = await reservePort();
  await remote.close();
  current.config.remotePort = remote.port;
  current.config.publicOrigin = "https://windrose.example.test";
  const service = await launch(current.config, { remoteTls: tls, proxySecret: "remote-fixture" });
  t.after(() => service.close());
  const active = (await readWorkspaceBinding(service.host)).headers;
  const destination = "/w/pc/api/tasks";
  const task = { projectId: "test", toolId: "one", instruction: "不能误派" };
  const oldRequest = await service.request(destination, task, "stale", { ...stale, origin: service.host });
  assert.equal(oldRequest.status, 409);
  assert.equal((await oldRequest.json()).errorCode, "TARGET_BINDING_CHANGED");
  assert.equal((await service.request("/w/pc/api/commands/old", undefined, undefined, stale)).status, 409);
  assert.equal((await service.request(destination, task, "missing-origin", active)).status, 403);
  assert.equal((await service.request(destination, task, "cross-site", { ...active, origin: service.host, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await service.request("/w/pc/api/not-allowed", undefined, undefined, active)).status, 404);
  const requestRemote = remoteRequests(remote.port, tls.cert);
  const headers = { "x-windrose-proxy-secret": "remote-fixture", ...active, origin: current.config.publicOrigin };
  assert.equal((await requestRemote(destination, task, "nested", headers)).status, 404);
  assert.equal((await requestRemote("/api/remote-workstations", undefined, undefined, headers)).status, 404);
  assert.equal((await requestRemote("/w/pc/", undefined, undefined, headers)).status, 404);
  assert.deepEqual(paths, []);
  assert.deepEqual(await (await service.request("/api/health")).json(), { status: "ready" });
  assert.equal((await service.request("/w/pc/api/bootstrap", undefined, undefined, active)).status, 200);
  assert.deepEqual(paths, ["/w/pc/api/bootstrap"]);
});

test("本机代理先限制截图并发，断线后可通过同一进程的原生入口上传", { timeout: 5_000 }, async t => {
  const firstPath = "/w/pc/api/projects/test/input-images?name=partial.png";
  let host: string;
  let forwarded = 0;
  const origin = await gatewayFixture(t, async (request, response) => {
    const bytes: Buffer[] = [];
    for await (const chunk of request) bytes.push(chunk);
    forwarded++;
    const result = await uploadScreenshot(host, Buffer.concat(bytes));
    gatewayJson(response, result.status, await result.json());
  });
  const { config } = await relayWorkspace(t, origin);
  const service = createApp(config);
  const entered = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  service.addHook("preParsing", async (request, reply) => {
    if (request.url === firstPath) {
      reply.raw.once("close", disconnected.resolve);
      entered.resolve();
    }
  });
  host = await service.listen({ host: "127.0.0.1", port: 0 });
  const { headers: binding } = await readWorkspaceBinding(host);
  const headers = { ...binding, Origin: host, "Content-Type": "image/png", "Content-Length": screenshot.length };
  const first = httpRequest(host + firstPath, { method: "POST", headers });
  first.on("error", () => {});
  first.write(screenshot.subarray(0, 8));
  try {
    await entered.promise;
    const nextPath = "/w/pc/api/projects/test/input-images?name=next.png";
    const rejected = await new Promise<number | undefined>((resolve, reject) => {
      const next = httpRequest(host + nextPath, { method: "POST", headers, signal: AbortSignal.timeout(1000) }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      next.on("error", reject);
      next.flushHeaders();
    });
    assert.equal(rejected, 409);
    assert.equal(forwarded, 0);
    assert.equal((await uploadScreenshot(host)).status, 201);
    first.destroy();
    await disconnected.promise;
    const released = await fetch(host + nextPath, { method: "POST", headers, body: screenshot });
    assert.equal(released.status, 201);
    assert.equal((await released.json()).byteLength, screenshot.length);
    assert.equal(forwarded, 1);
  } finally {
    first.destroy();
    await service.close();
  }
});

test("远端工作台按原字节上传大截图，派单断线后按原目标和幂等键查回执", async t => {
  const metadata = Buffer.alloc(600 * 1024, 0x61);
  metadata.writeUInt32BE(metadata.length - 12, 0);
  metadata.write("tEXtComment\0", 4, "ascii");
  metadata.writeUInt32BE(crc32(metadata.subarray(4, -4)), metadata.length - 4);
  const picture = Buffer.concat([screenshot.subarray(0, -12), metadata, screenshot.subarray(-12)]);
  assert.ok(picture.length > 512 * 1024 && picture.length < inputImageByteLimit);
  let runs = 0;
  const target = await launch(await fixture(t), { execute: async (_tool, options) => {
    if (options.prompt === "等待远端停止") {
      options.onReady?.();
      await delay(30_000, undefined, { signal: options.signal });
    }
    assert.ok(options.image);
    assert.deepEqual(Buffer.from(options.image.data), picture);
    if (runs === 1) assert.equal(options.resume?.sessionId, "relay-session");
    runs++;
    return { text: "远端结果", sessionId: "relay-session" };
  } });
  t.after(() => target.close());
  let writes = 0;
  const forwarded: string[] = [];
  const origin = await gatewayFixture(t, async (request, response) => {
    assert.ok(request.url?.startsWith("/w/pc/api/"));
    assert.match(request.headers.authorization ?? "", /^Basic /);
    assert.equal(request.headers["x-windrose-target-binding"], undefined);
    assert.equal(request.headers.cookie, undefined);
    const path = request.url!.slice("/w/pc".length);
    forwarded.push(path);
    const headers: Record<string, string> = {};
    let payload: Buffer | undefined;
    if (request.method === "POST") {
      assert.equal(request.headers.origin, origin);
      assert.equal(request.headers["x-windrose-instance"], "pc");
      headers.origin = target.host;
      headers["content-type"] = request.headers["content-type"]!;
      if (request.headers["idempotency-key"]) headers["idempotency-key"] = String(request.headers["idempotency-key"]);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      payload = Buffer.concat(chunks);
      if (path.startsWith("/api/projects/test/input-images")) assert.deepEqual(payload, picture);
    }
    const result = await fetch(target.host + path, { method: request.method, headers, body: payload });
    const output = Buffer.from(await result.arrayBuffer());
    if (path === "/api/tasks" && request.method === "POST" && ++writes === 1) {
      assert.equal(result.status, 201);
      response.destroy();
      return;
    }
    response.writeHead(result.status, { "content-type": result.headers.get("content-type")!, "set-cookie": "upstream=1" });
    response.end(output);
  });
  const expected = await relayWorkspace(t, origin);
  const local = await launch(expected.config);
  t.after(() => local.close());
  const { headers: binding } = await readWorkspaceBinding(local.host);
  const headers = { ...binding, origin: local.host, cookie: "local=1" };
  const uploadPath = "/w/pc/api/projects/test/input-images?name=%E6%88%AA%E5%9B%BE.png";
  const upload = (data: Buffer) => fetch(local.host + uploadPath, { method: "POST", headers: { ...headers, "content-type": "image/png" }, body: data });
  // The server rejects the declared length and closes before consuming the body.
  const oversized = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(local.host + uploadPath, {
      method: "POST", signal: AbortSignal.timeout(1000),
      headers: { ...headers, "Content-Type": "image/png", "Content-Length": inputImageByteLimit + 1 },
    }, response => {
      response.once("error", reject);
      response.once("end", () => resolve(response.statusCode));
      response.resume();
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(oversized, 413);
  assert.deepEqual(forwarded, []);
  const uploaded = await upload(picture);
  assert.equal(uploaded.status, 201);
  assert.equal(uploaded.headers.get("set-cookie"), null);
  const { imageId, byteLength } = await uploaded.json();
  assert.equal(byteLength, picture.length);
  const payload = { projectId: "test", toolId: "one", instruction: "带图派发", imageId };
  const path = "/w/pc/api/tasks";
  const lost = await local.request(path, payload, "original-key", headers);
  assert.equal(lost.status, 502);
  assert.equal((await lost.json()).errorCode, "ECS_UNREACHABLE");
  assert.equal(writes, 1);
  const receiptResult = await local.request("/w/pc/api/commands/original-key", undefined, undefined, binding);
  assert.equal(receiptResult.status, 200);
  const receipt = await receiptResult.json();
  const replay = await local.request(path, payload, "original-key", headers);
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), receipt);
  const completed = await readState(target, receipt.taskId, 0, "succeeded");
  assert.equal(completed.result.text, "远端结果");
  assert.equal(runs, 1);
  const nextUpload = await upload(picture);
  assert.equal(nextUpload.status, 201);
  const next = await local.request(`/w/pc/api/tasks/${receipt.taskId}/assignments`, {
    toolId: "one", instruction: "带图继续", resumeFromAssignmentId: receipt.assignmentId,
    imageId: (await nextUpload.json()).imageId,
  }, "resume-key", headers);
  assert.equal(next.status, 201);
  assert.equal((await readState(target, receipt.taskId, 1, "succeeded")).result.text, "远端结果");
  assert.equal(runs, 2);
  const background = await local.request(path, {
    projectId: "test", toolId: "one", instruction: "等待远端停止",
  }, "remote-background", headers);
  assert.equal(background.status, 201);
  const running = await background.json();
  await readState(target, running.taskId, 0, "running");
  const stopPath = `/api/assignments/${running.assignmentId}/stop`;
  const steerPath = `/api/assignments/${running.assignmentId}/steer`;
  const elicitPath = `/api/assignments/${running.assignmentId}/elicitations/00000000-0000-4000-8000-000000000001`;
  // Relay forwards steer & elicitation routes to the target workstation (business 409, NOT relay 404).
  assert.equal((await local.request("/w/pc" + steerPath, { instruction: "远端纠偏" }, "remote-steer", headers)).status, 409);
  assert.equal((await local.request("/w/pc" + elicitPath, { action: "cancel" }, "remote-elicit", headers)).status, 409);
  assert.ok(forwarded.includes(steerPath));
  assert.ok(forwarded.includes(elicitPath));
  const stopped = await local.request("/w/pc" + stopPath, {}, "remote-stop", headers);
  assert.equal(stopped.status, 202);
  assert.deepEqual(await stopped.json(), running);
  assert.ok(forwarded.includes(stopPath));
  assert.equal((await readState(target, running.taskId, 0, "interrupted")).error, "已手动停止执行");
  assert.deepEqual((await (await local.request("/api/bootstrap")).json()).tasks, []);
});

test("本机转发保留业务错误和限流提示，丢弃活动内容、认证挑战与重定向", async t => {
  let escaped = 0;
  const other = await gatewayFixture(t, (_request, response) => {
    escaped++;
    gatewayJson(response, 200, {});
  });
  const origin = await gatewayFixture(t, (request, response) => {
    switch (new URL(request.url!, "http://pointer.invalid").searchParams.get("case")) {
      case "redirect":
        response.writeHead(307, { Location: `${other}/collect` }).end();
        break;
      case "auth":
        response.writeHead(401, { "www-authenticate": "Basic realm=Windrose", "content-length": 4096 });
        response.flushHeaders();
        setImmediate(() => response.destroy());
        break;
      case "workstation-auth":
        gatewayJson(response, 401, { error: "请求需要通过已认证的入口" });
        break;
      case "missing-instance":
        response.writeHead(404, { "content-type": "text/plain" }).end("未找到 Windrose 实例");
        break;
      case "html":
        response.writeHead(503, { "content-type": "text/html", "set-cookie": "remote=1" }).end("<script>escape()</script>");
        break;
      default:
        gatewayJson(response, 429, { error: "请重试", errorCode: "WAIT" }, { "retry-after": "3" });
    }
  });
  const { config } = await relayWorkspace(t, origin);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const request = (mode: string) => local.request(`/w/pc/api/bootstrap?case=${mode}`, undefined, undefined, headers);
  const rejected = await request("redirect");
  assert.equal(rejected.status, 502);
  assert.equal(rejected.headers.get("location"), null);
  assert.equal(escaped, 0);
  const auth = await request("auth");
  assert.equal(auth.status, 401);
  assert.equal(auth.headers.get("www-authenticate"), null);
  assert.equal((await auth.json()).errorCode, "ECS_AUTH_REQUIRED");
  const workstationAuth = await request("workstation-auth");
  assert.equal(workstationAuth.status, 401);
  assert.equal(workstationAuth.headers.get("x-windrose-response-source"), "workstation");
  assert.deepEqual(await workstationAuth.json(), { error: "请求需要通过已认证的入口" });
  const missingInstance = await request("missing-instance");
  assert.equal(missingInstance.status, 404);
  assert.equal(missingInstance.headers.get("x-windrose-response-source"), null);
  assert.equal((await missingInstance.json()).errorCode, "ECS_UPSTREAM_NON_JSON");
  const inaccessible = await request("html");
  assert.equal(inaccessible.status, 503);
  assert.equal(inaccessible.headers.get("set-cookie"), null);
  assert.doesNotMatch(await inaccessible.text(), /<script>/);
  const limited = await request("limited");
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("retry-after"), "3");
  assert.deepEqual(await limited.json(), { error: "请重试", errorCode: "WAIT" });
});

test("连接向导的覆盖文件只接受私有文件、合法来源和代理密钥", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "remote.json");
  assert.equal(loadRemoteConfig(filename, true), undefined);
  assert.throws(() => loadRemoteConfig(filename), { code: "ENOENT" });
  const remote = { publicOrigin: "https://windrose.example.test", remotePort: 4318, proxySecret: "a".repeat(64) };
  await writeFile(filename, JSON.stringify({ ...remote, port: 1234 }), { mode: 0o600 });
  assert.deepEqual(loadRemoteConfig(filename), remote);
  await chmod(filename, 0o644);
  assert.throws(() => loadRemoteConfig(filename), /只允许该用户读取/);
  await chmod(filename, 0o600);
  await writeFile(filename, JSON.stringify({ ...remote, publicOrigin: "http://windrose.example.test" }));
  assert.throws(() => loadRemoteConfig(filename), /有效的 publicOrigin/);
  await writeFile(filename, JSON.stringify({ ...remote, proxySecret: "short-value" }));
  assert.throws(() => loadRemoteConfig(filename), /有效的 publicOrigin/);
});

test("TLS 证书必须明确允许服务端认证且只含固定名称", async t => {
  const config = await fixture(t);
  for (const edit of [
    (text: string) => text.replace("extendedKeyUsage = serverAuth\n", ""),
    (text: string) => text.replace(`DNS:${tlsTestName}`, `DNS:${tlsTestName},DNS:other.example.test`),
  ]) {
    const tls = await tlsFixture(config.projects[0].cwd, tlsTestName, false, edit);
    assert.throws(() => loadRemoteCertificate(tls.certPath), /远程 TLS 文件必须包含一张有效/);
  }
});

test("只有旧环境的代理密钥时，本机照常直接访问", async t => {
  const config = await fixture(t);
  const local = await launch(config, { proxySecret: "replace-with-shared-secret" });
  try {
    assert.deepEqual(await (await local.request("/api/health")).json(), { status: "ready" });
  } finally {
    await local.close();
  }
});

async function startWorkstationProcess(config: ServiceConfig, remoteEnv: NodeJS.ProcessEnv = {}) {
  const configPath = join(dirname(config.databasePath), "workstation.json");
  await writeFile(configPath, JSON.stringify({ ...config, tools: config.tools.map(tool => ({ acpVersion: 1, ...tool })) }));
  const env = { ...process.env, WINDROSE_CONFIG: configPath };
  delete env.WINDROSE_REMOTE_CONFIG;
  delete env.TESSERA_REMOTE_CONFIG;
  delete env.WINDROSE_PROXY_SECRET;
  delete env.WINDROSE_TLS_CERT;
  delete env.WINDROSE_TLS_KEY;
  Object.assign(env, remoteEnv);
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostic = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { diagnostic += chunk; });
  const closed = once(child, "close");
  return {
    closed,
    diagnostic: () => diagnostic,
    started: once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5000) }),
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    },
  };
}

test("重命名前的配置和数据仍可读取，旧派单可核对及续聊", async t => {
  const config = await fixture(t);
  const previousCwd = join(config.projects[0]!.cwd, "tessera");
  const cwd = join(config.projects[0]!.cwd, "windrose");
  await mkdir(previousCwd);
  const project = { id: "tessera", name: "Tessera", cwd: previousCwd };
  config.projects = [project];
  const fakeTool = String.raw`
    import { createInterface } from "node:readline";
    import { join } from "node:path";
    let resumed;
    const send = message => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {
        sessionCapabilities: { resume: {} },
      } });
      if (method === "session/resume") {
        if (params.sessionId !== "prior-session" || params.cwd !== process.cwd() ||
            process.argv[1] !== join(process.cwd(), "entry")) process.exit(23);
        resumed = params.sessionId;
        reply({});
      }
      if (method === "session/prompt") {
        if (params.sessionId !== resumed) process.exit(24);
        send({ method: "session/update", params: { sessionId: resumed, update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "新答复" },
        } } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  const args = ["--input-type=module", "-e", fakeTool];
  config.tools = [{ ...tools[0]!, args: [...args, join(previousCwd, "entry")] }];
  const assignmentInput = { projectId: project.id, toolId: "one", instruction: "原派单" };
  const old = await launch(config, { execute: async () => ({ text: "旧答复", sessionId: "prior-session" }) });
  let accepted;
  try {
    const response = await old.request("/api/tasks", assignmentInput, "old-key");
    assert.equal(response.status, 201);
    accepted = await response.json();
    await readState(old, accepted.taskId, 0, "succeeded");
  } finally {
    await old.close();
  }

  await rename(previousCwd, cwd);
  config.projects = [{ ...project, cwd, previousCwd }];
  config.tools = [{ ...tools[0]!, args: [...args, join(cwd, "entry")],
    previousLaunchPaths: { [join(cwd, "entry")]: join(previousCwd, "entry") } }];
  const moved = await launch(config);
  try {
    assert.deepEqual(await (await moved.request("/api/commands/old-key")).json(), accepted);
    assert.deepEqual(await (await moved.request("/api/tasks", assignmentInput, "old-key")).json(), accepted);
    const preview = await moved.request(`/api/sessions/preview?projectId=${project.id}&toolId=one&sessionId=prior-session`);
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).preview.text, "旧答复");
    const resumed = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
      toolId: "one", instruction: "续聊", resumeFromAssignmentId: accepted.assignmentId,
    }, "resume-old");
    assert.equal(resumed.status, 201);
    const firstFollowup = await readState(moved, accepted.taskId, 1, "succeeded");
    assert.equal(firstFollowup.result.text, "新答复");
    const continued = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
      toolId: "one", instruction: "接着上一轮", resumeFromAssignmentId: firstFollowup.assignmentId,
    }, "resume-again");
    assert.equal(continued.status, 201);
    assert.equal((await readState(moved, accepted.taskId, 2, "succeeded")).result.text, "新答复");
  } finally {
    await moved.close();
  }

  config.projects = [{ id: "windrose", previousId: "tessera", name: "Windrose", cwd, previousCwd }];
  const renamed = await launch(config, { execute: async () => ({ text: "新答复" }) });
  try {
    assert.deepEqual(await (await renamed.request("/api/commands/old-key")).json(), accepted);
    assert.deepEqual(await (await renamed.request("/api/tasks", assignmentInput, "old-key")).json(), accepted);
    const newRequest = await renamed.request("/api/tasks", assignmentInput, "unsubmitted-old-key");
    assert.equal(newRequest.status, 201);
    const { taskId } = await newRequest.json();
    assert.equal((await (await renamed.request(`/api/tasks/${taskId}`)).json()).projectId, "windrose");
  } finally {
    await renamed.close();
  }
});

test("工具安装目录和覆盖文件改名后，项目 cwd 不变时仍可续聊", async t => {
  const config = await fixture(t);
  const location = config.projects[0]!.cwd;
  const oldCommand = join(location, "tessera/node_modules/runner");
  const newCommand = join(location, "windrose/node_modules/runner");
  const oldOverlay = join(location, "tessera/tessera-account.overlay.yml");
  const newOverlay = join(location, "windrose/windrose-account.overlay.yml");
  const projectCwd = join(location, "business");
  await mkdir(projectCwd);
  config.projects[0]!.cwd = projectCwd;
  await mkdir(dirname(oldCommand), { recursive: true });
  await symlink(process.execPath, oldCommand);
  const oldTool = { ...tools[0]!, command: oldCommand, args: ["--profile", "acp", "--patch", oldOverlay] };
  config.tools = [oldTool];
  const old = await launch(config, { execute: async () => ({ text: "旧答复", sessionId: "prior-session" }) });
  let accepted;
  try {
    const response = await old.request("/api/tasks", {
      projectId: config.projects[0]!.id, toolId: oldTool.id, instruction: "原派单",
    }, "before-rename");
    assert.equal(response.status, 201);
    accepted = await response.json();
    await readState(old, accepted.taskId, 0, "succeeded");
  } finally {
    await old.close();
  }
  await rename(join(location, "tessera"), join(location, "windrose"));

  const newTool = { ...oldTool, command: "./windrose/node_modules/runner", args: ["--profile", "acp", "--patch", newOverlay] };
  const previousLaunchPaths = { [newCommand]: oldCommand, [newOverlay]: oldOverlay };
  const filename = join(location, "windrose.local.json");
  await writeFile(filename, JSON.stringify({ ...config, port: 4317,
    tools: [{ ...newTool, previousLaunchPaths: { acp: oldOverlay } }],
  }));
  assert.throws(() => loadConfig(filename), /previousLaunchPaths/);
  await writeFile(filename, JSON.stringify({ ...config, port: 4317, tools: [{ ...newTool, previousLaunchPaths }] }));
  const current = loadConfig(filename);
  for (const tool of [{ ...current.tools[0]!, args: ["--profile", "other", "--patch", newOverlay] }, current.tools[0]!]) {
    const moved = await launch({ ...current, tools: [tool] }, { execute: async (launched, options) => {
      assert.equal(launched.command, newCommand);
      assert.deepEqual(launched.args, newTool.args);
      assert.equal(options.cwd, projectCwd);
      assert.equal(options.resume?.sessionId, "prior-session");
      return { text: "新答复", sessionId: "prior-session" };
    } });
    try {
      const response = await moved.request(`/api/tasks/${accepted.taskId}/assignments`, {
        toolId: newTool.id, instruction: "继续", resumeFromAssignmentId: accepted.assignmentId,
      }, `resume-${tool.args[1]}`);
      if (tool.args[1] === "other") {
        assert.equal(response.status, 400);
      } else {
        assert.equal(response.status, 201);
        await readState(moved, accepted.taskId, 1, "succeeded");
      }
    } finally {
      await moved.close();
    }
  }
});

test("项目目录迁移后再拆分工具路径，且支持连续多次工具路径迁移而不丢历史会话", async t => {
  const config = await fixture(t);
  const location = config.projects[0]!.cwd;
  const cwd1 = join(location, "proj-old");
  const cwd2 = join(location, "proj-new");
  const cmd0 = join(location, "legacy/node_modules/.bin/codex-acp");
  const cmd1 = join(location, "root/node_modules/.bin/codex-acp");
  const cmd2 = join(location, "root/adapters/codex/node_modules/.bin/codex-acp");
  await mkdir(cwd1);
  for (const bin of [cmd0, cmd1, cmd2]) {
    await mkdir(dirname(bin), { recursive: true });
    await symlink(process.execPath, bin);
  }
  const project = { ...config.projects[0]!, cwd: cwd1 };
  const baseTool = { id: "codex", name: "Codex", command: cmd0, args: [] };

  // Step 1: session created at (cwd1, cmd0).
  config.projects = [project];
  config.tools = [baseTool];
  const step1 = await launch(config, { execute: async () => ({ text: "最旧答复", sessionId: "session-v0" }) });
  let firstTask;
  try {
    const response = await step1.request("/api/tasks", {
      projectId: project.id, toolId: "codex", instruction: "初始任务",
    }, "stack-v0");
    assert.equal(response.status, 201);
    firstTask = await response.json();
    await readState(step1, firstTask.taskId, 0, "succeeded");
  } finally {
    await step1.close();
  }

  // Step 2: move project cwd1 -> cwd2 and tool cmd0 -> cmd1, then create a second session at (cwd2, cmd1).
  await rename(cwd1, cwd2);
  config.projects = [{ ...project, cwd: cwd2, previousCwd: cwd1 }];
  config.tools = [{ ...baseTool, command: cmd1, previousLaunchPaths: { [cmd1]: cmd0 } }];
  const step2 = await launch(config, { execute: async () => ({ text: "中间答复", sessionId: "session-v1" }) });
  let secondTask;
  try {
    const response = await step2.request("/api/tasks", {
      projectId: project.id, toolId: "codex", instruction: "搬目录后任务",
    }, "stack-v1");
    assert.equal(response.status, 201);
    secondTask = await response.json();
    await readState(step2, secondTask.taskId, 0, "succeeded");
  } finally {
    await step2.close();
  }

  // Step 3: Phase 0A splits adapter to cmd2 with chained previousLaunchPaths snapshots.
  const filename = join(location, "windrose.stacked.json");
  await writeFile(filename, JSON.stringify({
    ...config,
    port: 4317,
    tools: [{ ...baseTool, command: cmd2, previousLaunchPaths: [] }],
  }));
  assert.throws(() => loadConfig(filename), /previousLaunchPaths/);
  await writeFile(filename, JSON.stringify({
    ...config,
    port: 4317,
    tools: [{ ...baseTool, command: cmd2, previousLaunchPaths: [{ [cmd2]: cmd1 }, { [cmd2]: cmd0 }] }],
  }));
  const loaded = loadConfig(filename);
  const step3 = await launch({ ...config, tools: loaded.tools }, {
    execute: async (_tool, options) => ({ text: `续聊-${options.resume?.sessionId}`, sessionId: options.resume?.sessionId }),
  });
  try {
    for (const [sessionId, expectedPreview, task] of [
      ["session-v0", "最旧答复", firstTask],
      ["session-v1", "中间答复", secondTask],
    ] as const) {
      const preview = await step3.request(`/api/sessions/preview?projectId=${project.id}&toolId=codex&sessionId=${sessionId}`);
      assert.equal(preview.status, 200);
      assert.equal((await preview.json()).preview.text, expectedPreview);
      const resumed = await step3.request(`/api/tasks/${task.taskId}/assignments`, {
        toolId: "codex", instruction: "升级后续聊", resumeFromAssignmentId: task.assignmentId,
      }, `resume-${sessionId}`);
      assert.equal(resumed.status, 201);
      const result = await readState(step3, task.taskId, 1, "succeeded");
      assert.equal(result.result.text, `续聊-${sessionId}`);
    }
  } finally {
    await step3.close();
  }
});

test("旧默认配置保留数据库路径，适用于从未迁移配置的工作机", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const local = await reservePort();
  const localPort = local.port;
  await local.close();
  config.port = localPort;
  config.databasePath = "./tessera.sqlite";
  await writeFile(join(directory, "tessera.local.json"), JSON.stringify(config));
  const env = { ...process.env };
  for (const key of ["WINDROSE_CONFIG", "TESSERA_CONFIG", "WINDROSE_REMOTE_CONFIG", "TESSERA_REMOTE_CONFIG"]) delete env[key];
  const child = spawn(process.execPath, [fileURLToPath(new URL("./main.ts", import.meta.url))], {
    cwd: directory, env, stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = once(child, "close");
  try {
    await once(createInterface({ input: child.stdout }), "line", { signal: AbortSignal.timeout(5_000) });
    const response = await requests(`http://127.0.0.1:${localPort}`)("/api/health");
    assert.equal(response.status, 200);
    const db = new DatabaseSync(join(directory, "tessera.sqlite"), { readOnly: true });
    try { assert.equal(Object.values(db.prepare("PRAGMA integrity_check").get()!)[0], "ok"); }
    finally { db.close(); }
  } finally {
    child.kill();
    await closed;
  }
});

test("重启后只有明确归属的 CLI 绑定可直接监听，无法核对网页绑定时本机继续启动", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const local = await reservePort();
  const remote = await reservePort();
  config.port = local.port;
  await local.close();
  await remote.close();
  const profile = { publicOrigin: "https://workstation.invalid", remotePort: remote.port, proxySecret: "a".repeat(64) };
  const state = join(config.projects[0].cwd, "var/remote");
  await mkdir(state, { recursive: true, mode: 0o700 });
  await writeFile(join(state, "workstation.json"), JSON.stringify(profile), { mode: 0o600 });
  await writeFile(join(state, "workstation.crt"), tls.cert, { mode: 0o644 });
  await writeFile(join(state, "workstation.key"), tls.key, { mode: 0o600 });
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const enrollment = { host: "workstation.invalid", sshPort: 22, publicOrigin: profile.publicOrigin,
    relayUser: "windrose-ws-1234567890ab", relayPort: 14318, proxySecret: profile.proxySecret, hostKey };
  const readRemote = remoteRequests(remote.port, tls.cert);
  for (const phase of ["pending-tunnel", "pending-explicit-port", "pending-explicit-tls", "expired", "different", "corrupt",
    "corrupt-explicit-port", "cancelling-explicit-port", "revoked"]) {
    const candidate = phase === "different" ? { ...enrollment, publicOrigin: "https://other-workstation.invalid" } : enrollment;
    const pairingFile = join(state, "pairing.json");
    const cancelling = phase === "cancelling-explicit-port";
    const pairing = JSON.stringify({ id: "c".repeat(32), name: "测试",
      origin: candidate.publicOrigin, secret: "d".repeat(64), confirmation: "e".repeat(64), port: profile.remotePort,
      state: cancelling ? "cancelling" : phase.startsWith("pending") ? "pending-tunnel" : phase === "expired" ? "expired" : "ready",
      instanceId: cancelling ? undefined : "ws-1234567890ab", enrollment: cancelling ? undefined : candidate });
    await writeFile(pairingFile, phase.startsWith("corrupt") ? "{" : pairing, { mode: 0o600 });
    if (phase === "revoked") {
      await link(join(state, "pairing.json"), join(state, "old-pairing-alias"));
      const fingerprint = pairingFingerprint(profile);
      await writeFile(pairingRevocationFile({ dir: state, config: "", profile: "", binding: "" }, fingerprint),
        JSON.stringify({ id: "c".repeat(32), fingerprint, phase: "cancelled" }), { mode: 0o600 });
    }
    const service = await startWorkstationProcess(phase.endsWith("explicit-port") ? { ...config, remotePort: remote.port } : config,
      phase === "pending-explicit-tls" ? { WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath } : {});
    try {
      await service.started;
      const localRequest = requests(`http://127.0.0.1:${config.port}`);
      assert.equal((await localRequest("/api/health")).status, 200);
      const readHealth = () => readRemote("/api/health", undefined, undefined, { "x-windrose-proxy-secret": profile.proxySecret });
      if (phase === "expired" || phase === "different" || cancelling) assert.equal((await readHealth()).status, 200);
      else await assert.rejects(readHealth(), { code: "ECONNREFUSED" });
      if (cancelling) {
        const response = await localRequest("/api/remote-pairing");
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { state: "cancelling", origin: profile.publicOrigin, committed: false });
      }
      if (phase === "corrupt-explicit-port") {
        assert.equal((await localRequest("/api/remote-pairing")).status, 503);
        await writeFile(pairingFile, pairing, { mode: 0o600 });
        const restored = await localRequest("/api/remote-pairing");
        assert.equal(restored.status, 200);
        const { state, workstationUrl } = await restored.json();
        assert.equal(state, "ready");
        assert.equal(workstationUrl, profile.publicOrigin + "/w/ws-1234567890ab/");
        await assert.rejects(readHealth(), { code: "ECONNREFUSED" });
      }
    } finally {
      await service.close();
    }
  }
});

test("本机绑定状态首次读取失败后，GET 恢复并继续后台核对原申请", async t => {
  const config = await fixture(t);
  const base = config.projects[0].cwd;
  const dir = join(base, "var/remote");
  const paths = { dir, config: join(base, "config.json"), profile: join(dir, "workstation.json"),
    binding: join(dir, "connection.json") };
  const id = "a".repeat(32);
  const secret = "b".repeat(64);
  const origin = "https://workstation.invalid";
  const port = 4318;
  const hostKey = "ssh-ed25519 " + Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    randomBytes(32)]).toString("base64");
  const enrollment = { host: "workstation.invalid", sshPort: 22, publicOrigin: origin,
    relayUser: "windrose-ws-1234567890ab", relayPort: 14318, proxySecret: "c".repeat(64), hostKey };
  const fingerprint = pairingFingerprint({ ...enrollment, remotePort: port });
  const marker = pairingRevocationFile(paths, fingerprint);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, "pairing.json"), JSON.stringify({ id, name: "测试", origin, secret, port, confirmation: "d".repeat(64),
    state: "pending-tunnel", enrollment }), { mode: 0o600 });
  await writeFile(marker, "{", { mode: 0o600 });
  const replies: unknown[] = [];
  const service = await launch(config, {
    pairingPaths: paths,
    registerPairing(app, options) {
      registerRemotePairing(app, { ...options, transport: async (origin, operation, credential, payload) => {
        replies.push({ origin, operation, credential, payload });
        throw new Error("模拟 ECS 暂不可达");
      } });
    },
  });
  try {
    assert.equal((await service.request("/api/remote-pairing")).status, 503);
    assert.deepEqual(replies, []);
    await rm(marker);
    const restored = await service.request("/api/remote-pairing");
    assert.equal(restored.status, 200);
    assert.equal((await restored.json()).state, "pending-tunnel");
    for (let attempt = 0; replies.length === 0 && attempt < 50; attempt++) await delay(20);
    assert.deepEqual(replies, [{ origin, operation: "status", credential: secret, payload: { id } }]);
  } finally { await service.close(); }
});

test("工作机支持向导 TLS 文件及显式 TLS 环境变量", async t => {
  for (const source of ["向导文件", "旧环境指定文件", "手动环境变量"]) {
    await t.test(source, async t => {
      const config = await fixture(t);
      const local = await reservePort();
      const remote = await reservePort();
      await local.close();
      await remote.close();
      config.port = local.port;
      const tls = await tlsFixture(config.projects[0].cwd);
      const profile = { publicOrigin: "https://windrose.example.test", remotePort: remote.port, proxySecret: "a".repeat(64) };
      let env: NodeJS.ProcessEnv = {};
      if (source !== "手动环境变量") {
        const legacyOverride = source === "旧环境指定文件";
        const state = join(config.projects[0].cwd, legacyOverride ? "custom-remote" : "var/remote");
        const profilePath = join(state, "workstation.json");
        await mkdir(state, { recursive: true });
        await writeFile(profilePath, JSON.stringify(profile), { mode: 0o600 });
        await writeFile(join(state, "workstation.crt"), tls.cert, { mode: 0o644 });
        await writeFile(join(state, "workstation.key"), tls.key, { mode: 0o600 });
        if (legacyOverride) env.TESSERA_REMOTE_CONFIG = profilePath;
      } else {
        config.publicOrigin = profile.publicOrigin;
        config.remotePort = profile.remotePort;
        env = { WINDROSE_PROXY_SECRET: profile.proxySecret, WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath };
      }
      const service = await startWorkstationProcess(config, env);
      try {
        await service.started;
        const localResponse = await requests(`http://127.0.0.1:${config.port}`)("/api/health");
        assert.deepEqual(await localResponse.json(), { status: "ready" });
        const remoteResponse = await remoteRequests(remote.port, tls.cert)("/api/health", undefined, undefined, {
          "x-windrose-proxy-secret": profile.proxySecret,
        });
        assert.deepEqual(await remoteResponse.json(), { status: "ready" });
      } finally {
        await service.close();
      }
    });
  }
});

test("CLI 的远程配置不可用时本机仍可启动和派单", async t => {
  for (const scenario of ["覆盖文件损坏", "状态目录不是目录", "显式文件缺失", "手动来源无效", "手动密钥缺失", "证书缺失",
    "仅设置一个 TLS 路径", "私钥权限过宽", "证书和私钥不匹配", "证书主机名错误", "证书过期", "远程端口已占用"]) {
    await t.test(scenario, async t => {
      const config = await fixture(t);
      const tls = await tlsFixture(config.projects[0].cwd, scenario === "证书主机名错误" ? "wrong.example.test" : tlsTestName,
        scenario === "证书过期");
      const local = await reservePort();
      const remote = await reservePort();
      t.after(() => local.close().catch(() => {}));
      t.after(() => remote.close().catch(() => {}));
      config.port = local.port;
      config.remotePort = remote.port;
      config.publicOrigin = "https://windrose.example.test";
      config.tools = [{ ...tools[0], args: ["-e", ""] }];
      const remoteEnv: NodeJS.ProcessEnv = {
        WINDROSE_PROXY_SECRET: "a".repeat(64), WINDROSE_TLS_CERT: tls.certPath, WINDROSE_TLS_KEY: tls.keyPath,
      };
      const state = join(dirname(config.databasePath), "var", "remote");
      if (scenario === "覆盖文件损坏") {
        await mkdir(state, { recursive: true });
        await writeFile(join(state, "workstation.json"), "{ invalid", { mode: 0o600 });
      } else if (scenario === "状态目录不是目录") {
        await writeFile(join(dirname(config.databasePath), "var"), "无目录");
        delete config.publicOrigin;
        delete config.remotePort;
        delete remoteEnv.WINDROSE_PROXY_SECRET;
        delete remoteEnv.WINDROSE_TLS_CERT;
        delete remoteEnv.WINDROSE_TLS_KEY;
      } else if (scenario === "显式文件缺失") {
        remoteEnv.WINDROSE_REMOTE_CONFIG = join(state, "missing.json");
      } else if (scenario === "手动来源无效") {
        config.publicOrigin = "invalid";
      } else if (scenario === "手动密钥缺失") {
        delete remoteEnv.WINDROSE_PROXY_SECRET;
      } else if (scenario === "证书缺失") {
        remoteEnv.WINDROSE_TLS_CERT = join(state, "missing.crt");
      } else if (scenario === "仅设置一个 TLS 路径") {
        delete remoteEnv.WINDROSE_TLS_KEY;
      } else if (scenario === "私钥权限过宽") {
        await chmod(tls.keyPath, 0o644);
      } else if (scenario === "证书和私钥不匹配") {
        remoteEnv.WINDROSE_TLS_KEY = (await tlsFixture(config.projects[0].cwd)).keyPath;
      } else if (scenario === "证书过期") {
        assert.throws(() => loadRemoteCertificate(tls.certPath), /远程 TLS 文件必须包含一张有效/);
      }
      await local.close();
      if (scenario !== "远程端口已占用") await remote.close();
      const service = await startWorkstationProcess(config, remoteEnv);
      try {
        const [line] = await Promise.race([
          service.started,
          service.closed.then(([code]) => { throw new Error(`工作机提前退出 (${code}) ${service.diagnostic()}`); }),
        ]);
        const origin = `http://127.0.0.1:${config.port}`;
        assert.equal(line, "Windrose " + origin);
        const request = requests(origin);
        assert.deepEqual(await (await request("/api/health")).json(), { status: "ready" });
        const receipt = await request("/api/tasks", {
          projectId: "test", toolId: "one", instruction: "继续本机派单",
        }, "local-after-remote-failure", { origin });
        assert.equal(receipt.status, 201, await receipt.text());
        if (scenario === "远程端口已占用") await remote.close();
        await assert.rejects(remoteRequests(remote.port, tls.cert)("/api/health", undefined, undefined, {
          "x-windrose-proxy-secret": "a".repeat(64),
        }), { code: "ECONNREFUSED" });
        await assert.rejects(requests(`http://127.0.0.1:${remote.port}`)("/api/health"));
      } finally {
        await service.close();
      }
      assert.match(service.diagnostic(), /远程入口已停用/);
      if (scenario === "远程端口已占用") assert.match(service.diagnostic(), /远程端口已占用/);
      assert.doesNotMatch(service.diagnostic(), /a{64}/);
    });
  }
});

test("同一数据库的第二个进程即使换端口也不能复原活动派发", async t => {
  const config = await fixture(t);
  let finish!: () => void;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await new Promise<void>(resolve => { finish = resolve; });
    return { text: "首个服务正常交付" };
  } });
  const first = await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "保持运行",
  }, "running");
  assert.equal(first.status, 201);
  const { taskId } = await first.json();
  const port = await reservePort();
  await port.close();
  const alias = join(dirname(config.databasePath), "alias.sqlite");
  await symlink(config.databasePath, alias);
  let second: Awaited<ReturnType<typeof startWorkstationProcess>> | undefined;
  try {
    await readState(service, taskId, 0, "running");
    second = await startWorkstationProcess({ ...config, port: port.port, databasePath: alias });
    const [code] = await Promise.race([
      second.closed,
      second.started.then(() => { throw new Error("第二个工作机错误启动"); }),
    ]);
    assert.equal(code, 1, second.diagnostic());
    assert.match(second.diagnostic(), /同一数据库已有 Windrose 实例/);
    await assert.rejects(requests(`http://127.0.0.1:${port.port}`)("/api/health"));
    await readState(service, taskId, 0, "running");
    finish();
    await readState(service, taskId, 0, "succeeded");
  } finally {
    finish?.();
    await second?.close();
    await service.close();
  }
});

test("结果写入遇到暂时锁库时仅重试持久化", async t => {
  const config = await fixture(t);
  const lock = new DatabaseSync(config.databasePath);
  let calls = 0;
  const service = await launch(config, { execute: async () => {
    calls++;
    lock.exec("BEGIN IMMEDIATE");
    setTimeout(() => lock.exec("ROLLBACK"), 160);
    return { text: "锁释放后交付" };
  } });
  try {
    const receipt = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "锁库验证",
    }, "locked")).json();
    assert.equal((await readState(service, receipt.taskId, 0, "succeeded")).result.text, "锁释放后交付");
    assert.equal(calls, 1);
    assert.equal(lock.prepare("SELECT COUNT(*) AS count FROM results").get()?.count, 1);
  } finally {
    await service.close();
    lock.close();
  }
});

test("首页摘要和阻塞入口独立于历史列表，状态查询不返回正文", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "占用名额") throw Object.assign(new Error("结果未知"), { requiresCheck: true });
    return { text: "正文".repeat(1000) };
  } });
  const post = (instruction: string, key: string) => service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction, sessionId: "shared",
  }, key).then(reply => reply.json());
  try {
    const first = await post("任务", "first");
    const detail = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(detail.result.text.length, 2000);
    const firstPath = "/api/tasks/" + first.taskId;
    const before = await eventSnapshot(service, first.taskId);
    const { version, resumeVersion, resumeRevision } = await (await service.request(firstPath)).json();
    assert.deepEqual(before, { type: "snapshot", version, resumeVersion, resumeRevision, active: false, liveAssignments: [] });
    const blocked = await post("占用名额", "blocked");
    await readState(service, blocked.taskId, 0, "needs_check");
    const waiting = await eventSnapshot(service, blocked.taskId);
    assert.equal(waiting.active, true);
    const queued = [];
    for (let index = 0; index < 50; index++) queued.push(await post("🙂".repeat(170), "pending-" + index));
    const home = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(home.tasks.map((task: { taskId: string }) => task.taskId), queued.reverse().map(task => task.taskId));
    assert.ok(!home.tasks.some((task: { taskId: string }) => task.taskId === blocked.taskId));
    assert.equal(home.tasks[0].objective, "🙂".repeat(160));
    assert.equal(home.tasks[0].latestToolId, "one");
    assert.equal(home.tasks[0].latestState, "queued");
    assert.equal(home.queue.needsCheckCount, 1);
    // The overview carries the same count, so a folded sidebar queue there stays current.
    const overview = await (await service.request("/api/overview?section=active")).json();
    assert.equal(overview.needsCheckCount, 1);
    assert.equal(overview.queuedCount, 50);
    assert.equal(home.queue.needsCheck.items[0].assignmentId, blocked.assignmentId);
    assert.equal(home.queue.needsCheck.items[0].state, "needs_check");
    assert.deepEqual(home.queue.occupants, []);
    assert.equal(home.queue.queuedCount, 50);
    assert.equal(home.queue.head.length, 12);
    assert.equal(home.queue.head[0].assignmentId, queued.at(-1).assignmentId);
    assert.equal(home.queue.head[0].instruction, "🙂".repeat(120));
    const refused = await service.request(`/api/assignments/${blocked.assignmentId}/stop`, {}, "legacy-stop");
    assert.equal(refused.status, 409);
    assert.match((await refused.json()).error, /没有可验证的进程归属/);
    assert.deepEqual(await eventSnapshot(service, blocked.taskId), waiting);
    const binding = { "x-windrose-expected-workstation": home.workstationUuid };
    assert.equal((await service.request(`/api/assignments/${blocked.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "resolved", binding)).status, 200);
    await readState(service, blocked.taskId, 0, "failed");
    const resolved = await eventSnapshot(service, blocked.taskId);
    assert.notEqual(resolved.version, waiting.version);
    assert.equal(resolved.active, false);
  } finally {
    await service.close();
  }
});

test("待核对队列有界分页，并可查询首批之外的会话占用", async t => {
  const config = await fixture(t);
  const service = await launch(config);
  try {
    const count = 27;
    using db = new DatabaseSync(config.databasePath);
    db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES ('checks', 'test', '核对', ?)").run(new Date().toISOString());
    const insert = db.prepare(`
      INSERT INTO assignments (id, task_id, tool_id, instruction, state, execution_session_id)
      VALUES (?, 'checks', 'one', '核对', 'needs_check', ?)
    `);
    for (let index = 0; index < count; index++) insert.run(`check-${index}`, `session-${index}`);
    const { queue } = await (await service.request("/api/bootstrap")).json();
    assert.equal(queue.needsCheckCount, count);
    assert.equal(queue.needsCheck.items.length, 12);
    assert.deepEqual(queue.occupants, []);
    const checks = [...queue.needsCheck.items];
    let cursor = queue.needsCheck.nextCursor;
    while (cursor !== null) {
      const page = await (await service.request(`/api/queue/needs-check?cursor=${cursor}`)).json();
      assert.ok(page.items.length <= 12);
      assert.notEqual(page.nextCursor, cursor);
      checks.push(...page.items);
      cursor = page.nextCursor;
    }
    assert.deepEqual(checks.map(item => item.assignmentId), Array.from({ length: count }, (_, index) => `check-${index}`));
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=one&sessionId=session-26")).json(),
      { state: "needs_check" });
    db.prepare("UPDATE assignments SET execution_session_id = NULL WHERE id = 'check-26'").run();
    db.prepare("INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id) VALUES (?, ?, ?)")
      .run("check-26", "test-scope", "session-26");
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=one&sessionId=session-26")).json(),
      { state: "needs_check" });
    assert.deepEqual(await (await service.request("/api/queue/session?toolId=two&sessionId=session-26")).json(),
      { state: null });
    assert.equal((await service.request("/api/queue/needs-check?cursor=0")).status, 400);
  } finally {
    await service.close();
  }
});

test("多机总览按相关派发展示旧任务，保留真实队列位置和分组游标", async t => {
  const config = await fixture(t);
  const archived = join(config.projects[0]!.cwd, "archived");
  await mkdir(archived);
  config.projects.push({ id: "archived", name: "已归档项目", cwd: archived });
  const store = new Store(config.databasePath);
  store.setProjectArchived("archived", true);
  store.close();
  const db = new DatabaseSync(config.databasePath);
  // Simulate the old overview index, including a stale winner for an out-of-order delivery.
  db.exec(`
    DROP TRIGGER overview_record_delivery_by_completion;
    CREATE TRIGGER overview_record_delivery AFTER UPDATE OF state ON assignments
      WHEN NEW.state = 'succeeded' BEGIN SELECT 1; END;
  `);
  const date = (index: number) => new Date(Date.UTC(2026, 1, 1, 0, 0, index)).toISOString();
  const createTask = db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)");
  const createAssignment = db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state, started_at)
    VALUES (?, ?, 'one', 'private-instruction', ?, ?)`);
  const resume = db.prepare(`INSERT INTO assignment_sessions (assignment_id, scope, requested_session_id)
    VALUES (?, 'legacy-scope', 'shared')`);
  const createResult = db.prepare("INSERT INTO results (id, assignment_id, text) VALUES (?, ?, 'private-result')");
  const finish = db.prepare("INSERT INTO assignment_metrics (assignment_id, finished_at) VALUES (?, ?)");
  const task = (id: string, project = "test", objective = id, createdAt = date(0)) =>
    createTask.run(id, project, objective, createdAt);
  const assignment = (id: string, state: string, taskId = id, startedAt: string | null = null) => {
    createAssignment.run(id, taskId, state, startedAt);
    if (state === "queued" || state === "needs_check") resume.run(id);
  };
  const delivery = (id: string, taskId: string, second: number) => {
    assignment(id, "succeeded", taskId, date(1));
    createResult.run("result-" + id, id);
    finish.run(id, date(second));
  };
  try {
    task("blocker");
    assignment("blocker-first", "needs_check", "blocker", date(1));
    assignment("blocker-queued", "queued", "blocker");
    task("old-delivery");
    task("failed");
    delivery("failed-past-delivery", "failed", 12);
    assignment("failed-now", "failed", "failed", date(13));
    finish.run("failed-now", date(14));
    task("archived-failure", "archived");
    assignment("archived-failure", "failed");
    task("superseded-failure");
    assignment("superseded-failure", "failed");
    assignment("superseded-interrupted", "interrupted", "superseded-failure");
    for (let index = 0; index < 58; index++) {
      task("queued-" + index, "test", "🙂".repeat(165));
      assignment("queued-" + index, "queued");
      if (index === 0) assignment("queued-repeat", "queued", "queued-0");
    }
    for (let index = 0; index < 32; index++) {
      task("delivered-" + index, "test", "交付", date(index + 2));
      delivery("delivered-" + index, "delivered-" + index, index + 20);
    }
    delivery("old-delivery-round-one", "old-delivery", 90);
    delivery("old-delivery-round-two", "old-delivery", 51);
    db.exec(`
      INSERT INTO overview_latest_deliveries (task_id, assignment_id, delivered_at, assignment_order)
      SELECT a.task_id, a.id, m.finished_at, a.rowid
      FROM assignments a JOIN assignment_metrics m ON m.assignment_id = a.id
      WHERE a.id = 'old-delivery-round-two'
    `);

    // Test equal timestamps across a cursor and a result without old metrics.
    task("no-metrics", "test", "旧交付", date(23));
    assignment("no-metrics", "succeeded");
    createResult.run("result-no-metrics", "no-metrics");
  } finally {
    db.close();
  }
  const service = await launch(config);
  t.after(() => service.close());
  const path = "/api/overview";
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.ok(!bootstrap.tasks.some((entry: { taskId: string }) => entry.taskId === "blocker"));

  const response = await service.request(path);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const overview = await response.json();
  assert.equal(overview.queuedCount, 60);
  assert.equal(overview.workstationUuid, bootstrap.workstationUuid);
  assert.equal(overview.capabilities.taskLifecycle, true);
  assert.equal(overview.capabilities.sessionMove, true);
  assert.deepEqual(overview.projects, [
    { id: "@windrose-assistant", name: "个人助理", kind: "assistant" },
    { id: "test", name: "Test" }, { id: "archived", name: "已归档项目" },
  ]);
  assert.deepEqual(overview.tools, [{ id: "one", name: "one" }, { id: "two", name: "two" }]);
  assert.match(overview.snapshotAt, /^\d{4}-\d{2}-\d{2}T/);
  const { attention, active, delivered } = overview.sections;
  assert.deepEqual(attention.items.map(({ assignmentId, state }: { assignmentId: string; state: string }) => [assignmentId, state]),
    [["blocker-first", "needs_check"], ["failed-now", "failed"]]);
  assert.equal(attention.items[0].canArchive, false);
  assert.equal(attention.items[1].canArchive, true);
  assert.equal(attention.items[1].updatedAt, date(14));
  assert.equal(attention.nextCursor, null);
  const { taskRevision: queuedRevision, ...firstQueued } = active.items[0];
  assert.ok(Number.isSafeInteger(queuedRevision) && queuedRevision > 0);
  assert.deepEqual(firstQueued, {
    taskId: "queued-0", assignmentId: "queued-0", projectId: "test", projectName: "Test",
    toolId: "one", toolName: "one", objective: "🙂".repeat(160), title: null, state: "queued", updatedAt: date(0),
    canArchive: false, queuePosition: 2, blockerTaskId: "blocker", blockerAssignmentId: "blocker-first",
  });
  assert.equal(active.items[1].queuePosition, 4);
  assert.equal(delivered.items[0].assignmentId, "old-delivery-round-one");
  assert.equal(delivered.items[0].resultId, "result-old-delivery-round-one");
  assert.equal(delivered.items[0].canArchive, true);
  assert.equal(delivered.items[0].updatedAt, date(90));
  assert.ok(!JSON.stringify(overview).includes("private-"));
  const readAll = async (section: string, first: { items: { taskId: string }[]; nextCursor: string | null }) => {
    assert.ok(first.nextCursor);
    const items = [...first.items];
    let cursor = first.nextCursor;
    while (cursor) {
      const response = await service.request(`${path}?section=${section}&cursor=${encodeURIComponent(cursor)}`);
      assert.equal(response.status, 200);
      const page = await response.json();
      assert.deepEqual(Object.keys(page.sections), [section]);
      items.push(...page.sections[section].items);
      assert.notEqual(page.sections[section].nextCursor, cursor);
      cursor = page.sections[section].nextCursor;
    }
    return items.map(item => item.taskId);
  };
  assert.deepEqual(await readAll("active", active), Array.from({ length: 58 }, (_, index) => "queued-" + index));
  assert.deepEqual(await readAll("delivered", delivered), [
    "old-delivery", ...Array.from({ length: 28 }, (_, index) => "delivered-" + (31 - index)),
    "no-metrics", "delivered-3", "delivered-2", "delivered-1", "delivered-0",
  ]);
  assert.equal((await service.request(`${path}?section=delivered&cursor=${active.nextCursor}`)).status, 400);
  assert.equal((await service.request(path + "?cursor=bad")).status, 400);
  assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);

  const readRevision = async () => (await (await service.request(path)).json()).snapshotRevision;
  assert.equal(typeof overview.snapshotRevision, "string");
  assert.equal(await readRevision(), overview.snapshotRevision);
  const external = new DatabaseSync(config.databasePath);
  try {
    external.prepare("UPDATE tasks SET objective = ? WHERE id = ?").run("另一个连接写入", "old-delivery");
  } finally {
    external.close();
  }
  const externalRevision = await readRevision();
  assert.notEqual(externalRevision, overview.snapshotRevision);
  const cancellation = await service.request("/api/assignments/queued-57/cancel", {}, "overview-cancel");
  assert.equal(cancellation.status, 200);
  assert.notEqual(await readRevision(), externalRevision);
});

test("总览保留正在运行的派发，即使同一任务的后续指令正在排队", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await finish.promise;
    return { text: "答复" };
  } });
  try {
    const { taskId, assignmentId } = await (await service.request("/api/tasks",
      { projectId: "test", toolId: "one", instruction: "正在运行", sessionId: "shared" }, "running")).json();
    await readState(service, taskId, 0, "running");
    const second = await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "后续", sessionId: "shared" }, "next");
    assert.equal(second.status, 201);
    const overview = await (await service.request("/api/overview?section=active")).json();
    assert.equal(overview.queuedCount, 1);
    assert.equal(overview.sections.active.items.length, 1);
    assert.equal(overview.sections.active.items[0].assignmentId, assignmentId);
    assert.equal(overview.sections.active.items[0].state, "running");

    finish.resolve();
    const first = await readState(service, taskId, 0, "succeeded");
    const last = await readState(service, taskId, 1, "succeeded");
    const delivered = (await (await service.request("/api/overview?section=delivered")).json()).sections.delivered;
    assert.equal(delivered.items.length, 1);
    assert.equal(delivered.items[0].assignmentId, last.assignmentId);
    assert.equal(delivered.items[0].resultId, last.result.resultId);
    assert.notEqual(delivered.items[0].resultId, first.result.resultId);
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("本机中继按目标绑定转发总览分组及游标参数", async t => {
  const received: (string | undefined)[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    received.push(request.url);
    gatewayJson(response, 200, { sections: {} });
  });
  const { config } = await relayWorkspace(t, gateway);
  const service = await launch(config);
  t.after(() => service.close());
  const { headers } = await readWorkspaceBinding(service.host);
  const paths = ["/w/pc/api/overview?section=active&cursor=sample_1",
    "/w/pc/api/queue/needs-check?cursor=12", "/w/pc/api/queue/session?toolId=one&sessionId=native%3A1"];
  for (const path of paths) {
    assert.equal((await service.request(path, undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
    assert.equal((await service.request(path, undefined, undefined, headers)).status, 200);
  }
  assert.deepEqual(received, paths);
});

test("本机中继对默认续聊、分叉、材料与会话预览路由校验目标绑定和派发来源", async t => {
  const received: { path: string; method: string; key?: string; body: string }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ path: request.url!, method: request.method!, key: request.headers["idempotency-key"] as string | undefined,
      body: Buffer.concat(chunks).toString("utf8") });
    gatewayJson(response, request.method === "POST" ? 201 : 200, {});
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const readPaths = [
    "/w/pc/api/tasks/task/assignments/assignment/material",
    "/w/pc/api/tasks/task/results/result/material-candidates",
    "/w/pc/api/sessions/preview?projectId=test&toolId=one&sessionId=native%3A1",
  ];
  for (const path of readPaths) {
    assert.equal((await local.request(path, undefined, undefined, { "X-Windrose-Target-Binding": "old" })).status, 409);
    const accepted = await local.request(path, undefined, undefined, headers);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.headers.get("cache-control"), "no-store");
  }
  const path = "/w/pc/api/tasks/task/assignments/material";
  const input = { toolId: "one", instruction: "复审", sourceResultId: "result", material: { text: "V1" } };
  assert.equal((await local.request(path, input, "material-command", headers)).status, 403);
  assert.equal((await local.request(path, input, "material-command", { ...headers, origin: local.host })).status, 201);
  const forkPath = "/w/pc/api/tasks/task/assignments/fork";
  const fork = { toolId: "codex", instruction: "复制历史", forkFromAssignmentId: "failed" };
  assert.equal((await local.request(forkPath, fork, "fork-command", { ...headers, origin: local.host })).status, 201);
  const recentPath = "/w/pc/api/tasks/task/assignments/recent";
  const recent = { toolId: "one", instruction: "默认续聊", resumeFromAssignmentId: "previous", expectedTaskVersion: "a".repeat(64) };
  assert.equal((await local.request(recentPath, recent, "recent-command", { ...headers, origin: local.host, "X-Windrose-Target-Binding": "old" })).status, 409);
  assert.equal((await local.request(recentPath, recent, "recent-command", { ...headers, origin: local.host })).status, 201);
  assert.deepEqual(received, [
    ...readPaths.map(path => ({ path, method: "GET", key: undefined, body: "" })),
    { path, method: "POST", key: "material-command", body: JSON.stringify(input) },
    { path: forkPath, method: "POST", key: "fork-command", body: JSON.stringify(fork) },
    { path: recentPath, method: "POST", key: "recent-command", body: JSON.stringify(recent) },
  ]);
});

test("本机中继只按白名单透传产物内容", async t => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const responses: Record<string, (response: ServerResponse) => void> = {
    image: response => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": png.length, "X-Custom": "dropped" });
      response.write(png.subarray(0, 2));
      setTimeout(() => response.end(png.subarray(2)), 50).unref();
    },
    html: response => { response.writeHead(200, { "Content-Type": "text/html", "Content-Length": 1 }); response.end("x"); },
    gzip: response => {
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": 1, "Content-Encoding": "gzip" });
      response.end("x");
    },
    chunked: response => { response.writeHead(200, { "Content-Type": "image/png" }); response.end("x"); },
    missing: response => gatewayJson(response, 404, { error: "文件已不存在" }),
  };
  const gateway = await gatewayFixture(t, (request, response) => {
    if (request.url!.endsWith("/artifacts")) return gatewayJson(response, 200, { artifacts: [], truncated: false });
    responses[new URL(request.url!, "http://gateway").searchParams.get("source")!](response);
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const base = "/w/pc/api/tasks/task/results/result/artifacts";
  assert.equal((await local.request(base, undefined, undefined, headers)).status, 200);
  assert.equal((await local.request(base + "/content?source=image", undefined, undefined,
    { "X-Windrose-Target-Binding": "old" })).status, 409);
  const image = await local.request(base + "/content?source=image", undefined, undefined, headers);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("content-security-policy"), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.get("x-custom"), null);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  for (const source of ["html", "gzip", "chunked"]) {
    assert.equal((await local.request(`${base}/content?source=${source}`, undefined, undefined, headers)).status, 502);
  }
  const missing = await local.request(base + "/content?source=missing", undefined, undefined, headers);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "文件已不存在");
});

test("本机中继保留结构化指令和输入框派发的媒体类型及旧工作机拒绝", async t => {
  const received: { type: string | undefined; body: unknown }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ type: request.headers["content-type"], body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    gatewayJson(response, 415, { error: "需要 application/json 请求" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const input = { toolId: "one", projectId: "test", instruction: "读 README.md",
    instructionParts: [{ type: "text", text: "读 " }, { type: "project_file", path: "README.md" }] };
  const commands = [
    { type: instructionPartsMediaType, body: input },
    { type: composerSettingsMediaType, body: { ...input, composerSettings: true } },
  ];
  for (const command of commands) {
    const response = await local.request("/w/pc/api/tasks", command.body, command.type, {
      ...headers, origin: local.host, "Content-Type": command.type,
    });
    assert.equal(response.status, 415);
    assert.equal(response.headers.get("x-windrose-response-source"), "workstation");
  }
  assert.deepEqual(received, commands);
});

test("状态接口只展示当前派发的有界预览，同版本省略文字，终态清除预览", async t => {
  const config = await fixture(t);
  const firstRun = Promise.withResolvers<ToolOptions>();
  const secondRun = Promise.withResolvers<ToolOptions>();
  const finishFirst = Promise.withResolvers<void>();
  const finishSecond = Promise.withResolvers<void>();
  let calls = 0;
  const fullResult = "完整结果".repeat(10_000);
  const service = await launch(config, { execute: async (_tool, options) => {
    if (++calls === 1) {
      firstRun.resolve(options);
      await finishFirst.promise;
      return { text: fullResult };
    }
    secondRun.resolve(options);
    await finishSecond.promise;
    throw Object.assign(new Error("结果未知"), { requiresCheck: true });
  } });
  const post = (key: string) => service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: key, sessionId: "shared",
  }, key).then(reply => reply.json());
  const status = (id: string) => eventSnapshot(service, id);
  try {
    const first = await post("first");
    const options = await firstRun.promise;
    const starting = (await status(first.taskId)).liveAssignments[0];
    assert.equal(starting.stage, "starting");
    assert.equal(starting.assignmentId, first.assignmentId);
    assert.ok(Date.parse(starting.serverTime) >= Date.parse(starting.startedAt));
    options.onStage?.("resuming_session");
    assert.equal((await status(first.taskId)).liveAssignments[0].stage, "resuming_session");
    options.onReady?.();
    options.onStage?.("running");
    const beforeSend = await status(first.taskId);
    options.onPromptSent?.();
    const revision = await status(first.taskId);
    assert.notEqual(revision.version, beforeSend.version);
    const runningDetail = await (await service.request(`/api/tasks/${first.taskId}?view=compact&bodies=none`)).json();
    assert.equal(runningDetail.version, revision.version);
    assert.ok(Number.isFinite(Date.parse(runningDetail.assignments[0].promptSentAt)));
    const prefix = "x".repeat(24 * 1024 - 5);
    options.onVisibleText?.(prefix + "\ud83d");
    assert.equal(liveText((await status(first.taskId)).liveAssignments[0]), prefix);
    options.onVisibleText?.("\ude00");
    options.onVisibleText?.("你".repeat(30_000));
    const shown = await status(first.taskId);
    assert.equal(shown.version, revision.version);
    const shownLive = shown.liveAssignments[0];
    assert.equal(liveText(shownLive), prefix + "😀");
    assert.equal(shownLive.truncated, true);
    const stream = await openTaskEventStream(service, first.taskId);
    try {
      const initialFrame = await stream.nextSnapshot();
      assert.equal(liveText(initialFrame.liveAssignments[0]), prefix + "😀");
      options.onVisibleText?.("继续输出");
      options.onStage?.("finishing");
      const unchangedFrame = await stream.nextSnapshot();
      const unchangedLive = unchangedFrame.liveAssignments[0];
      assert.equal(unchangedLive.stage, "finishing");
      assert.ok(unchangedLive.revision > shownLive.revision);
      assert.equal(Object.hasOwn(unchangedLive, "preview"), false);
      assert.equal(Object.hasOwn(unchangedLive, "parts"), false);
      assert.equal(Object.hasOwn(unchangedLive, "partsPatch"), false);
    } finally {
      await stream.close();
    }
    const next = await post("next");
    assert.deepEqual((await status(next.taskId)).liveAssignments, []);
    assert.deepEqual(await post("first"), first);
    assert.equal(calls, 1);
    finishFirst.resolve();
    await secondRun.promise;
    options.onVisibleText?.("迟到输出");
    assert.equal(liveText((await status(next.taskId)).liveAssignments[0]), "");
    assert.deepEqual((await status(first.taskId)).liveAssignments, []);
    assert.equal((await readState(service, first.taskId, 0, "succeeded")).result.text, fullResult);
    finishSecond.resolve();
    await readState(service, next.taskId, 0, "needs_check");
    assert.deepEqual((await status(next.taskId)).liveAssignments, []);
    assert.equal(calls, 2);
  } finally {
    finishFirst.resolve();
    finishSecond.resolve();
    await service.close();
  }
});

test("启动恢复失败时关闭监听，锁释放后新实例才能受理", async t => {
  const config = await fixture(t);
  let fatalCalls = 0;
  const app = createApp(config, { onFatal: () => { fatalCalls++; } });
  const lock = new DatabaseSync(config.databasePath);
  lock.exec("BEGIN IMMEDIATE");
  const closed = once(app.server, "close", { signal: AbortSignal.timeout(5000) });
  try {
    const host = await app.listen({ host: "127.0.0.1", port: 0 });
    assert.equal((await requests(host)("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "不能提前受理",
    }, "before-recover")).status, 503);
    await closed;
    assert.equal(fatalCalls, 1);
    assert.equal(app.server.listening, false);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
    await app.close();
  }
  const healthy = await launch(config, { execute: async () => ({ text: "已恢复" }) });
  try {
    const { tasks } = await (await healthy.request("/api/bootstrap")).json();
    assert.deepEqual(tasks, []);
    assert.equal((await healthy.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "现在受理",
    }, "after-recover")).status, 201);
  } finally {
    await healthy.close();
  }
});

test("不同数据库的第二个实例也不能占用同一本机端口", async t => {
  const config = await fixture(t);
  let finish!: () => void;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await new Promise<void>(resolve => { finish = resolve; });
    return { text: "首个服务正常交付" };
  } });
  const second = createApp({ ...config, databasePath: join(dirname(config.databasePath), "other.sqlite") });
  try {
    const receipt = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "保持运行",
    }, "running")).json();
    await readState(service, receipt.taskId, 0, "running");
    await assert.rejects(second.listen({ host: "127.0.0.1", port: Number(new URL(service.host).port) }), {
      code: "EADDRINUSE",
    });
    await readState(service, receipt.taskId, 0, "running");
    finish();
    await readState(service, receipt.taskId, 0, "succeeded");
  } finally {
    finish?.();
    await second.close();
    await service.close();
  }
});

test("项目文件补全限于当前目录，支持精确路径并排除链接与不可浏览目录", async t => {
  const config = await fixture(t);
  const base = config.projects[0]!.cwd;
  const cwd = join(base, "project");
  config.projects[0]!.cwd = cwd;
  await Promise.all([
    mkdir(join(cwd, "docs"), { recursive: true }),
    mkdir(join(cwd, ".git"), { recursive: true }),
    mkdir(join(base, "outside")),
  ]);
  await Promise.all([
    writeFile(join(cwd, "docs", "操作 指南.md"), "项目资料"),
    writeFile(join(base, "outside", "外部资料.md"), "目录之外"),
    symlink(join(base, "outside"), join(cwd, "shortcut")),
  ]);
  for (let offset = 0; offset < 2_010; offset += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 2_010 - offset) }, (_, i) =>
      writeFile(join(cwd, "docs", `entry-${offset + i}.txt`), "")));
  }
  const service = await launch(config);
  try {
    const list = (q: string) => service.request(`/api/projects/test/files?q=${encodeURIComponent(q)}`);
    const root = await (await list("")).json();
    const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(root, { entries: [{ path: "docs", kind: "directory" }], truncated: false,
      fileReferenceBinding: { workstationUuid, projectId: "test", directoryToken: root.fileReferenceBinding.directoryToken } });
    assert.match(root.fileReferenceBinding.directoryToken, /^[a-f0-9]{64}$/u);
    const partial = await (await list("docs/")).json();
    assert.equal(partial.truncated, true);
    assert.equal(partial.entries.length, 30);
    assert.ok(partial.entries.every((entry: { path: string }) => entry.path.startsWith("docs/")));
    assert.deepEqual(await (await list("docs/操作 指南.md")).json(), {
      entries: [{ path: "docs/操作 指南.md", kind: "file" }], truncated: false,
      fileReferenceBinding: root.fileReferenceBinding,
    });
    for (const invalid of ["../outside/", "./../outside/", "shortcut/", "/etc/", ".git/", "docs\\"]) {
      assert.equal((await list(invalid)).status, 400, invalid);
    }
    assert.equal((await service.request("/api/projects/test/files", undefined, undefined,
      { "sec-fetch-site": "cross-site" })).status, 403);
  } finally {
    await service.close();
  }
});

const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGMUUHBgYGBgYgADKAUACHQAdh0rrDoAAAAASUVORK5CYII=", "base64");
const jpeg = Buffer.from(
  "/9j/wAALCAADAAIBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIh" +
  "MUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4" +
  "eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9sA" +
  "QwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/90ABAAB/9oACAEBAAA/AI6//9k=",
  "base64",
);
const progressiveJpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/" +
  "wgALCAADAAIBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAf/aAAgBAQAAAAE//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBABAAAAAAAA" +
  "AAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oACAEBAAAAEP8A/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/a" +
  "AAgBAQABPxB//9k=",
  "base64",
);
const screenshotPath = "/api/projects/test/input-images?name=screen.png";

function uploadScreenshot(host: string, data = screenshot, headers: Record<string, string> = {}) {
  return fetch(host + screenshotPath, { method: "POST", body: data, headers: { "Content-Type": "image/png", ...headers } });
}

test("拒绝缺失图像内容或结束标记的截图，保留渐进 JPEG 支持", async t => {
  const service = await launch(await fixture(t));
  try {
    const overrun = Buffer.from(screenshot);
    overrun.writeUInt32BE(screenshot.length, 33);
    for (const data of [screenshot.subarray(0, 33), screenshot.subarray(0, -12), overrun,
      Buffer.concat([screenshot.subarray(0, 33), screenshot.subarray(-12)])]) {
      assert.equal((await uploadScreenshot(service.host, data)).status, 422);
    }
    const sos = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    const scanStart = sos + 2 + jpeg.readUInt16BE(sos + 2);
    for (const data of [jpeg.subarray(0, 15), jpeg.subarray(0, -2),
      Buffer.concat([jpeg.subarray(0, scanStart), jpeg.subarray(-2)])]) {
      assert.equal((await uploadScreenshot(service.host, data, { "Content-Type": "image/jpeg" })).status, 422);
    }
    const progressive = await uploadScreenshot(service.host, progressiveJpeg, { "Content-Type": "image/jpeg" });
    assert.equal(progressive.status, 201);
    assert.equal((await progressive.json()).byteLength, progressiveJpeg.length);
  } finally {
    await service.close();
  }
});

test("截图上传按来源、类型、体积和尺寸校验，失败后释放上传名额", async t => {
  const service = await launch(await fixture(t));
  let streaming: ReturnType<typeof httpRequest> | undefined;
  try {
    assert.equal((await uploadScreenshot(service.host, undefined, { Origin: "https://other.test" })).status, 403);
    assert.equal((await uploadScreenshot(service.host, screenshot, { "Content-Type": "image/jpeg" })).status, 422);
    assert.equal((await uploadScreenshot(service.host, screenshot, { "Content-Type": "image/gif" })).status, 415);
    const tooLarge = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(service.host + screenshotPath, {
        method: "POST", headers: { "Content-Type": "image/png", "Content-Length": inputImageByteLimit + 1 },
      }, response => {
        response.resume();
        resolve(response.statusCode);
      });
      request.on("error", reject);
      request.flushHeaders();
    });
    assert.equal(tooLarge, 413);
    const pixelOverflow = Buffer.from(screenshot);
    pixelOverflow.writeUInt32BE(12_000_001, 16);
    assert.equal((await uploadScreenshot(service.host, pixelOverflow)).status, 422);
    assert.equal((await fetch(service.host + "/api/tasks", {
      method: "POST", headers: { "Content-Type": "image/png" }, body: screenshot,
    })).status, 415);

    streaming = httpRequest(service.host + screenshotPath, {
      method: "POST", headers: { "Content-Type": "image/png", "Content-Length": screenshot.length },
    });
    streaming.on("error", () => {});
    await new Promise<void>(resolve => streaming!.write(screenshot.subarray(0, 8), () => resolve()));
    let rejected: Response | undefined;
    for (let attempt = 0; attempt < 10 && rejected?.status !== 409; attempt++) {
      rejected = await uploadScreenshot(service.host);
      await rejected.text();
    }
    assert.equal(rejected?.status, 409);
    const closed = new Promise<void>(resolve => streaming!.once("close", resolve));
    streaming.destroy();
    await closed;
    let available: Response | undefined;
    for (let attempt = 0; attempt < 10; attempt++) {
      available = await uploadScreenshot(service.host, jpeg, { "Content-Type": "image/jpeg" });
      if (available.status !== 409) break;
      await available.text();
      await delay(5);
    }
    assert.equal(available?.status, 201);
    assert.equal((await available!.json()).mimeType, "image/jpeg");
  } finally {
    streaming?.destroy();
    await service.close();
  }
});

test("暂存截图限额包含未关联字节，过期后可再次上传", async t => {
  const config = await fixture(t);
  const service = await launch(config);
  try {
    const metadata = Buffer.alloc(inputImageByteLimit - screenshot.length, 0x61);
    metadata.writeUInt32BE(metadata.length - 12, 0);
    metadata.write("tEXtComment\0", 4, "ascii");
    metadata.writeUInt32BE(crc32(metadata.subarray(4, -4)), metadata.length - 4);
    const fullSize = Buffer.concat([screenshot.subarray(0, -12), metadata, screenshot.subarray(-12)]);
    let firstId: string | undefined;
    const capacity = Math.floor(32 * 1024 * 1024 / inputImageByteLimit);
    for (let index = 0; index < capacity; index++) {
      const uploaded = await uploadScreenshot(service.host, fullSize);
      assert.equal(uploaded.status, 201);
      const { imageId } = await uploaded.json();
      firstId ??= imageId;
    }
    const excessive = await uploadScreenshot(service.host, fullSize);
    assert.equal(excessive.status, 409);
    const db = new DatabaseSync(config.databasePath);
    try {
      db.prepare("UPDATE input_images SET expires_at = 0 WHERE id = ?").run(firstId!);
      const replacement = await uploadScreenshot(service.host, fullSize);
      assert.equal(replacement.status, 201);
      assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(firstId!), undefined);
    } finally {
      db.close();
    }
  } finally {
    await service.close();
  }
});

test("截图只可绑定到所属项目一次，终态释放字节且仍可查回原回执", async t => {
  const config = await fixture(t);
  config.projects.push({ id: "other", name: "Other", cwd: config.projects[0]!.cwd });
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.equal(options.image?.mimeType, "image/png");
    assert.deepEqual(Buffer.from(options.image.data), screenshot);
    return { text: "已读截图" };
  } });
  try {
    const response = await uploadScreenshot(service.host);
    assert.equal(response.status, 201);
    const { imageId, ...summary } = await response.json();
    assert.deepEqual(summary, { name: "screen.png", mimeType: "image/png", byteLength: screenshot.length });
    const command = { projectId: "test", toolId: "one", instruction: "读截图", imageId };
    const wrongProject = await service.request("/api/tasks", { ...command, projectId: "other" }, "wrong-project");
    assert.equal(wrongProject.status, 422);
    assert.equal((await wrongProject.json()).errorCode, "INPUT_IMAGE_UNAVAILABLE");
    const submitted = await service.request("/api/tasks", command, "real-image");
    assert.equal(submitted.status, 201);
    const receipt = await submitted.json();
    const assignment = await readState(service, receipt.taskId, 0, "succeeded");
    assert.deepEqual(assignment.image, summary);
    const db = new DatabaseSync(config.databasePath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId), undefined);
    } finally {
      db.close();
    }
    assert.deepEqual(await (await service.request("/api/tasks", command, "real-image")).json(), receipt);
    const reused = await service.request("/api/tasks", command, "reuse-image");
    assert.equal(reused.status, 422);
    assert.equal((await reused.json()).errorCode, "INPUT_IMAGE_UNAVAILABLE");
    assert.equal((await service.request("/api/tasks", { ...command, imageId: "different" }, "real-image")).status, 409);
    assert.equal((await (await service.request("/api/bootstrap")).json()).tasks.length, 1);
  } finally {
    await service.close();
  }
});

test("重启保留排队与待核对截图，回收过期草稿，确认停止后释放字节", async t => {
  const config = await fixture(t);
  const launchBlocked = await launch(config, { execute: async () => {
    throw Object.assign(new Error("投递状态未知"), { requiresCheck: true });
  } });
  let uncertain: { taskId: string; assignmentId: string } | undefined;
  let queued: { taskId: string; assignmentId: string } | undefined;
  let heldImageId: string | undefined;
  let queuedImageId: string | undefined;
  let expiredImageId: string | undefined;
  try {
    heldImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    const command = { projectId: "test", toolId: "one", instruction: "带图", sessionId: "shared" };
    uncertain = await (await launchBlocked.request("/api/tasks", { ...command, imageId: heldImageId }, "unknown")).json();
    await readState(launchBlocked, uncertain!.taskId, 0, "needs_check");
    queuedImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    expiredImageId = (await (await uploadScreenshot(launchBlocked.host)).json()).imageId;
    const followup = await launchBlocked.request(`/api/tasks/${uncertain!.taskId}/assignments`, {
      toolId: "one", instruction: "排队中的图", sessionId: "shared", imageId: queuedImageId,
    }, "queued");
    assert.equal(followup.status, 201);
    queued = await followup.json();
    await readState(launchBlocked, queued!.taskId, 1, "queued");
  } finally {
    await launchBlocked.close();
  }
  const db = new DatabaseSync(config.databasePath);
  db.prepare("UPDATE input_images SET expires_at = 0").run();
  const bytes = (id: string) => db.prepare(`SELECT length(b.data) AS bytes FROM input_images i
    LEFT JOIN input_image_blobs b ON b.image_id = i.id WHERE i.id = ?`).get(id)?.bytes;
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.deepEqual(Buffer.from(options.image!.data), screenshot);
    return { text: "重启后交付" };
  } });
  try {
    await readState(service, uncertain!.taskId, 0, "needs_check");
    assert.equal(bytes(heldImageId!), screenshot.length);
    assert.equal(bytes(queuedImageId!), screenshot.length);
    assert.equal(bytes(expiredImageId!), undefined);
    const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
    const resolution = await service.request(`/api/assignments/${uncertain!.assignmentId}/confirm-stopped`,
      { confirmedStopped: true, note: "模拟执行器没有实际进程" }, "confirm-image", binding);
    assert.equal(resolution.status, 200);
    const delivered = await readState(service, queued!.taskId, 1, "succeeded");
    assert.equal(delivered.image.byteLength, screenshot.length);
    assert.equal(bytes(heldImageId!), null);
    assert.equal(bytes(queuedImageId!), null);
  } finally {
    db.close();
    await service.close();
  }
});

test("工作机队列展示真实占用与 FIFO 队首，排队取消和回执、截图释放原子提交", async t => {
  const config = await fixture(t);
  config.projects.push({ ...config.projects[0], id: "other" });
  const executions: string[] = [];
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    const instruction = options.prompt.split("\n").at(-1)!;
    executions.push(instruction);
    options.onReady?.();
    if (instruction === "占用名额") await held;
    return { text: "完成" };
  } });
  let nextKey = 0;
  const send = async (instruction: string, imageId?: string, projectId = "test") => {
    const response = await service.request("/api/tasks", { projectId, toolId: "one", instruction, imageId, sessionId: "shared" }, "queue-" + nextKey++);
    assert.equal(response.status, 201);
    return response.json();
  };
  const cancelPath = (id: string) => `/api/assignments/${id}/cancel`;
  let receipt;
  try {
    const first = await send("占用名额");
    await readState(service, first.taskId, 0, "running");
    const { imageId } = await (await uploadScreenshot(service.host)).json();
    const cancelled = await send("待取消", imageId);
    const others = [];
    for (let index = 0; index < 13; index++) {
      others.push(await send(`等待 ${index}`, undefined, index % 2 === 0 ? "other" : "test"));
    }
    const queue = async () => (await (await service.request("/api/bootstrap")).json()).queue;
    const before = await queue();
    assert.equal(before.occupants[0].assignmentId, first.assignmentId);
    assert.equal(before.occupants[0].state, "running");
    assert.equal(before.queuedCount, 14);
    assert.deepEqual(before.head.map(row => row.assignmentId),
      [cancelled, ...others.slice(0, 11)].map(row => row.assignmentId));
    assert.equal(before.head[1].projectId, "other");
    assert.ok(Number.isFinite(Date.parse(before.snapshotAt)));

    const path = cancelPath(cancelled.assignmentId);
    assert.equal((await service.request(cancelPath(first.assignmentId), {}, "cancel-key")).status, 409);
    assert.equal((await service.request("/api/commands/cancel-key")).status, 404);
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TRIGGER fail_cancel_receipt BEFORE INSERT ON command_receipts
      WHEN NEW.request_id = 'cancel-key' BEGIN SELECT RAISE(ABORT, 'cancel rollback test'); END`);
    assert.equal((await service.request(path, {}, "cancel-key")).status, 500);
    assert.equal((await service.request("/api/commands/cancel-key")).status, 404);
    assert.equal(db.prepare("SELECT state FROM assignments WHERE id = ?").get(cancelled.assignmentId)?.state, "queued");
    assert.ok(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId));
    db.exec("DROP TRIGGER fail_cancel_receipt");

    const response = await service.request(path, {}, "cancel-key");
    assert.equal(response.status, 200);
    receipt = await response.json();
    assert.equal(receipt.taskId, cancelled.taskId);
    assert.equal(receipt.assignmentId, cancelled.assignmentId);
    assert.ok(Number.isFinite(Date.parse(receipt.cancelledAt)));
    assert.deepEqual(await (await service.request(path, {}, "cancel-key")).json(), receipt);
    assert.deepEqual(await (await service.request(path, {}, "different-key")).json(), receipt);
    assert.equal((await service.request(cancelPath(others[0].assignmentId), {}, "cancel-key")).status, 409);
    assert.equal((await service.request(cancelPath("missing"), {}, "missing")).status, 404);
    assert.equal((await service.request(path, { note: "unexpected" }, "invalid")).status, 400);
    assert.deepEqual(await (await service.request("/api/commands/cancel-key")).json(), receipt);

    const after = await queue();
    assert.equal(after.queuedCount, 13);
    assert.deepEqual(after.head.map(row => row.assignmentId), others.slice(0, 12).map(row => row.assignmentId));
    const assignment = await readState(service, cancelled.taskId, 0, "interrupted");
    assert.equal(assignment.cancelledAt, receipt.cancelledAt);
    assert.equal(assignment.pid, null);
    assert.equal(assignment.startedAt, null);
    assert.equal(assignment.result, null);
    assert.equal(assignment.image.name, "screen.png");
    assert.equal(db.prepare("SELECT 1 FROM input_image_blobs WHERE image_id = ?").get(imageId), undefined);
    const recent = (await (await service.request("/api/bootstrap")).json()).tasks;
    assert.equal(recent.find(task => task.taskId === cancelled.taskId).latestCancelledAt, receipt.cancelledAt);

    release();
    await readState(service, others.at(-1).taskId, 0, "succeeded");
    assert.deepEqual(executions, ["占用名额", ...others.map((_, index) => `等待 ${index}`)]);
    const empty = await queue();
    assert.deepEqual(empty.occupants, []);
    assert.equal(empty.queuedCount, 0);
    assert.deepEqual(empty.head, []);
  } finally {
    release();
    await service.close();
  }
  const reopened = await launch(config);
  try {
    assert.deepEqual(await (await reopened.request("/api/commands/cancel-key")).json(), receipt);
    const persisted = await readState(reopened, receipt.taskId, 0, "interrupted");
    assert.equal(persisted.cancelledAt, receipt.cancelledAt);
  } finally {
    await reopened.close();
  }
  const history = new Store(config.databasePath);
  try {
    const { activity, recent } = history.toolActivity("one");
    assert.equal(activity?.total, 15);
    assert.equal(activity?.cancelled, 1);
    assert.equal(activity?.interrupted, 0);
    assert.equal(recent.find(row => row.assignmentId === receipt.assignmentId)?.cancelledAt, receipt.cancelledAt);
  } finally {
    history.close();
  }
});

test("交付证据随答复持久化，旧库可升级且状态轮询不带摘要", async t => {
  const config = await fixture(t);
  const initial = new Store(config.databasePath);
  const prior = initial.createTask("test", "one", "旧答复");
  initial.succeed(prior.assignmentId, "原记录");
  initial.close();
  const oldDb = new DatabaseSync(config.databasePath);
  try {
    oldDb.exec(`ALTER TABLE assignment_metrics DROP COLUMN delivery_evidence;
      ALTER TABLE assignment_metrics DROP COLUMN process_feedback`);
  } finally {
    oldDb.close();
  }
  config.tools = [{
    id: "one", name: "证据夹具", command: process.execPath, args: ["--input-type=module", "-e", String.raw`
      import { createInterface } from "node:readline";
      const send = message => console.log(JSON.stringify({jsonrpc:"2.0",...message}));
      for await (const line of createInterface({input:process.stdin})) {
        const { id, method } = JSON.parse(line);
        const reply = result => send({id,result});
        const update = update => send({method:"session/update",params:{sessionId:"fixture-session",update}});
        if (method === "initialize") reply({protocolVersion:1,agentCapabilities:{loadSession:true}});
        if (method === "session/new") reply({sessionId:"fixture-session"});
        if (method === "session/load") {
          update({sessionUpdate:"tool_call",toolCallId:"prior",title:"历史记录",kind:"edit",status:"completed",
            content:[{type:"diff",path:"historical.txt",newText:"旧内容"}]});
          reply({});
        }
        if (method === "session/prompt") {
          update({sessionUpdate:"tool_call",toolCallId:"edit",title:"写入",kind:"edit",status:"in_progress",
            content:[{type:"diff",path:"summary.txt",newText:"PRIVATE_DIFF"}]});
          update({sessionUpdate:"tool_call_update",toolCallId:"edit",status:"completed"});
          update({sessionUpdate:"tool_call",toolCallId:"tests",title:"测试",kind:"execute",
            rawInput:{command:"node --test",extra:"PRIVATE_COMMAND"}});
          update({sessionUpdate:"tool_call_update",toolCallId:"tests",status:"completed",rawOutput:{exit_code:0,text:"PRIVATE_OUTPUT"}});
          update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"本轮交付"}});
          reply({stopReason:"end_turn"});
        }
      }
    `],
  }];
  const service = await launch(config);
  const expected = { files: ["summary.txt"], tests: [{ label: "node --test", status: "completed", exitCode: 0 }], truncated: false };
  let created;
  try {
    const oldAssignment = await readState(service, prior.taskId, 0, "succeeded");
    assert.equal(oldAssignment.deliveryEvidence, null);
    assert.equal(oldAssignment.processFeedback, undefined);
    const request = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "写入并测试" }, "evidence");
    assert.equal(request.status, 201);
    created = await request.json();
    const first = await readState(service, created.taskId, 0, "succeeded");
    assert.deepEqual(first.deliveryEvidence, expected);
    const resumed = await service.request(`/api/tasks/${created.taskId}/assignments`, {
      toolId: "one", instruction: "重跑测试", resumeFromAssignmentId: created.assignmentId,
    }, "evidence-resume");
    assert.equal(resumed.status, 201);
    assert.deepEqual((await readState(service, created.taskId, 1, "succeeded")).deliveryEvidence, expected);
    assert.doesNotMatch(await (await service.request(`/api/tasks/${created.taskId}`)).text(), /PRIVATE_|historical\.txt/);
    assert.doesNotMatch(await (await service.request("/api/bootstrap")).text(), /deliveryEvidence|processFeedback|summary\.txt/);
    assert.doesNotMatch(JSON.stringify(await eventSnapshot(service, created.taskId)), /deliveryEvidence|processFeedback|summary\.txt/);
  } finally {
    await service.close();
  }
  const restarted = await launch(config);
  try {
    assert.deepEqual((await readState(restarted, created.taskId, 1, "succeeded")).deliveryEvidence, expected);
  } finally {
    await restarted.close();
  }
});

test("未知归属的记忆索引不会阻止本机启动或管理普通任务", async t => {
  const config = await fixture(t);
  const filename = config.databasePath + ".memory-index.sqlite";
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  using foreign = new DatabaseSync(filename);
  foreign.exec("CREATE TABLE other_data (value TEXT); INSERT INTO other_data VALUES ('preserve me');");
  const service = await launch(config, { execute: async () => ({ text: "本机任务完成" }) });
  try {
    assert.equal((await service.request("/api/health")).status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.ok(bootstrap.memory);
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    const response = await service.request("/api/memory/overview");
    assert.equal(response.status, 200);
    const overview = await response.json();
    assert.equal(overview.indexProblem.canRecover, false);
    assert.equal(overview.canReindex, false);
    assert.doesNotMatch(JSON.stringify(overview), /memory-index\.sqlite|other_data|no such table/);
    const task = { projectId: "test", toolId: "one", instruction: "正常派发任务" };
    const context = await service.request("/api/tasks/context", { ...task, context: {} }, "index-unavailable-context");
    assert.equal(context.status, 503);
    assert.equal((await context.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await service.request("/api/tasks", task, "index-unavailable-normal")).status, 201);
    const rebuild = await service.request("/api/memory/reindex", {}, "unknown-index", {
      origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid,
    });
    assert.equal(rebuild.status, 409);
    assert.deepEqual(foreign.prepare("SELECT value FROM other_data").get()?.value, "preserve me");
  } finally { await service.close(); }
});

test("派生索引写锁使记忆暂停，本机普通任务继续，释放后可在线恢复", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, root, readOnly: true };
  await mkdir(join(root, "system"), { recursive: true });
  const rules = join(root, "system", "USER.md");
  await writeFile(rules, "索引锁释放后的新规则\n");
  const initial = await launch(config);
  await initial.close();
  await writeFile(rules, "修改后重新建立索引的规则\n");
  using external = new DatabaseSync(config.databasePath + ".memory-index.sqlite");
  external.exec("BEGIN IMMEDIATE");
  const service = await launch(config, { execute: async () => ({ text: "索引占用期间的正常任务" }) });
  try {
    let health = await service.request("/api/health");
    for (let i = 0; health.status === 503 && i < 50; i++) {
      await delay(20);
      health = await service.request("/api/health");
    }
    assert.equal(health.status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const problem = bootstrap.memory.indexProblem;
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    assert.equal(problem.action, "reopen");
    assert.equal(problem.canRecover, true);
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "普通任务" },
      "ordinary-task-during-index-lock");
    assert.equal(created.status, 201);
    await readState(service, (await created.json()).taskId, 0, "succeeded");
    const binding = { origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const recoverIndex = () => service.request("/api/memory/index-recovery", { recoveryId: problem.recoveryId },
      "reopen-index-after-lock", binding);
    assert.equal((await recoverIndex()).status, 503);
    external.exec("ROLLBACK");
    const restored = await recoverIndex();
    assert.equal(restored.status, 200, await restored.clone().text());
    assert.deepEqual(await restored.json(), { recovered: true });
    assert.equal((await (await service.request("/api/bootstrap")).json()).capabilities.contextCompiler, true);
    const context = await service.request("/api/context/preview", { target: "/api/tasks/context",
      input: { projectId: "test", toolId: "one", instruction: "查看已恢复的上下文", context: {} } });
    assert.equal(context.status, 200);
    assert.match((await context.json()).compiledPrompt, /修改后重新建立索引的规则/);
  } finally { await service.close(); }
});

test("损坏索引可在本机备份重建，失败后同一请求可重试并在线恢复", async t => {
  const config = await fixture(t);
  const base = dirname(config.databasePath);
  const root = join(base, "memory");
  config.memory = { enabled: true, root, readOnly: true };
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "记忆索引恢复后可见的个人规则\n");
  const initial = await launch(config, { execute: async () => ({ text: "恢复之前的任务" }) });
  let source: { taskId: string; assignmentId: string };
  try {
    const created = await initial.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "索引故障前的任务" },
      "before-index-failure");
    assert.equal(created.status, 201);
    source = await created.json();
    await readState(initial, source.taskId, 0, "succeeded");
    const maintenance = await initial.request("/api/memory/reindex", {}, "reindex-before-index-failure");
    assert.equal(maintenance.status, 200);
    assert.deepEqual(await maintenance.json(), { rebuilt: true });
  } finally { await initial.close(); }

  const indexPath = config.databasePath + ".memory-index.sqlite";
  corruptMemoryIndexBaseWithWal(indexPath);
  const backupRoot = join(base, "memory-backups");
  await writeFile(backupRoot, "模拟暂不可用的备份目录");
  const damagedBase = await readFile(indexPath);
  const damagedWal = await readFile(indexPath + "-wal");
  const port = await reservePort();
  await port.close();
  const tls = await tlsFixture(base);
  const publicOrigin = "https://memory-recovery.example.test";
  const remoteSecret = "a".repeat(64);
  const remote = remoteRequests(port.port, tls.cert);
  const auth = { "x-windrose-proxy-secret": remoteSecret, origin: publicOrigin, "sec-fetch-site": "same-origin" };
  const service = await launch({ ...config, publicOrigin, remotePort: port.port }, {
    proxySecret: remoteSecret, remoteTls: { certPath: tls.certPath, keyPath: tls.keyPath },
  });
  try {
    assert.equal((await service.request(`/api/tasks/${source!.taskId}`)).status, 200);
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.contextCompiler, undefined);
    assert.equal(bootstrap.memory.indexProblem.canRecover, true);
    assert.equal(bootstrap.memory.indexProblem.action, "rebuild");
    const overview = async () => (await service.request("/api/memory/overview")).json();
    assert.equal((await overview()).canReindex, true);
    const remoteOverview = await remote("/api/memory/overview", undefined, undefined, auth);
    assert.equal(remoteOverview.status, 200);
    assert.equal((await remoteOverview.json()).canReindex, false);
    const key = "index-recovery";
    const target = "/api/memory/index-recovery";
    const input = { recoveryId: bootstrap.memory.indexProblem.recoveryId };
    const binding = { origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const legacy = await service.request("/api/memory/reindex", {}, "reindex-before-index-failure", binding);
    assert.equal(legacy.status, 409);
    assert.equal((await legacy.json()).errorCode, "MEMORY_INDEX_RECOVERY_REQUIRED");
    const sameKey = await service.request(target, input, "reindex-before-index-failure", binding);
    assert.equal(sameKey.status, 503);
    assert.equal((await sameKey.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    const stale = await service.request(target, { recoveryId: randomUUID() }, "stale-recovery-id", binding);
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "MEMORY_INDEX_RECOVERY_STALE");
    const review = await service.request(`/api/tasks/${source!.taskId}/assignments/${source!.assignmentId}/review`,
      { toolId: "two", context: { pinIds: ["requested-memory"] } }, "unavailable-index-review", binding);
    assert.equal(review.status, 503);
    assert.equal((await review.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await remote(target, input, key, auth)).status, 403);
    assert.equal((await service.request(target, input, key)).status, 403);
    assert.equal((await service.request(target, input, key, { ...binding, origin: publicOrigin })).status, 403);
    assert.equal((await service.request(target, input, key, { origin: service.host })).status, 400);
    assert.equal((await service.request(target, input, key, {
      ...binding, "x-windrose-expected-workstation": "11111111-1111-4111-8111-111111111111",
    })).status, 409);
    const failed = await service.request(target, input, key, binding);
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).errorCode, "MEMORY_INDEX_UNAVAILABLE");
    assert.equal((await overview()).canReindex, true);
    assert.deepEqual(await readFile(indexPath), damagedBase);
    assert.deepEqual(await readFile(indexPath + "-wal"), damagedWal);

    await rm(backupRoot);
    {
      using main = new DatabaseSync(config.databasePath);
      main.exec("BEGIN IMMEDIATE");
      try {
        const rebuilt = await service.request(target, input, key, binding);
        assert.equal(rebuilt.status, 200, await rebuilt.clone().text());
        assert.deepEqual(await rebuilt.json(), { recovered: true });
        const retry = await service.request(target, input, key, binding);
        assert.equal(retry.status, 200);
        assert.deepEqual(await retry.json(), { recovered: true });
        assert.equal(main.prepare("SELECT 1 FROM command_receipts WHERE request_id = ?").get(key), undefined);
      } finally { main.exec("ROLLBACK"); }
    }
    assert.equal((await remote(target, input, key, auth)).status, 403);
    assert.equal((await readdir(backupRoot)).length, 1);
    assert.equal((await overview()).indexProblem, undefined);
    const recovered = await (await service.request("/api/bootstrap")).json();
    assert.equal(recovered.workstationUuid, bootstrap.workstationUuid);
    assert.equal(recovered.capabilities.contextCompiler, true);
    const context = await service.request("/api/context/preview", { target: "/api/tasks/context",
      input: { projectId: "test", toolId: "one", instruction: "查看恢复后的上下文", context: {} } });
    assert.equal(context.status, 200);
    assert.match((await context.json()).compiledPrompt, /记忆索引恢复后可见的个人规则/);
    assert.equal((await remote("/api/memory/reindex", {}, "healthy-remote-reindex", auth)).status, 200);
  } finally { await service.close(); }
});

test("WAL 恢复确认索引归属不匹配后停用恢复入口并保留原数据", async t => {
  const config = await fixture(t);
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  const initial = await launch(config);
  await initial.close();
  const indexPath = config.databasePath + ".memory-index.sqlite";
  {
    using index = new DatabaseSync(indexPath);
    index.prepare("UPDATE windrose_memory_index_meta SET owner_db_uuid = ?").run(randomUUID());
  }
  corruptMemoryIndexBaseWithWal(indexPath);
  const source = await readFile(indexPath);
  const wal = await readFile(indexPath + "-wal");
  const service = await launch(config);
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const problem = bootstrap.memory.indexProblem;
    assert.equal(problem.action, "rebuild");
    const repaired = await service.request("/api/memory/index-recovery", { recoveryId: problem.recoveryId }, "foreign-index", {
      origin: service.host, "x-windrose-expected-workstation": bootstrap.workstationUuid,
    });
    assert.equal(repaired.status, 409);
    const failure = await repaired.json();
    assert.equal(failure.errorCode, "MEMORY_INDEX_RECOVERY_BLOCKED");
    assert.match(failure.error, /空索引路径/);
    const overview = await (await service.request("/api/memory/overview")).json();
    assert.equal(overview.canReindex, false);
    assert.equal(overview.indexProblem.canRecover, false);
    assert.equal(overview.indexProblem.recoveryId, problem.recoveryId);
    assert.deepEqual(await readFile(indexPath), source);
    assert.deepEqual(await readFile(indexPath + "-wal"), wal);
    assert.equal((await service.request("/api/health")).status, 200);
  } finally { await service.close(); }
});

test("六个版本化入口冻结预览原文，续聊及分叉发送固定增量", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const root = join(directory, "memory");
  const projectKey = "shared~context-test";
  config.memory = { enabled: true, root, readOnly: true };
  config.projects[0].memoryKey = "context-test";
  config.tools = [{ ...tools[0], id: "codex" }];
  const project = join(root, "projects", projectKey);
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(join(project, "decisions"), { recursive: true });
  const rule = join(root, "system", "USER.md");
  const preservedTime = new Date("2026-01-01T00:00:00Z");
  await writeFile(rule, "工作公约甲\n");
  await utimes(rule, preservedTime, preservedTime);
  await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "context-test" }));
  await writeFile(join(project, "decisions", "pinned.md"), `---
id: pinned
kind: decision
scope: project:${projectKey}
status: active
trust: user_explicit
---
增量核对事务回执
`);
  const seen: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "模拟会话恢复失败") throw Object.assign(new Error("恢复失败"), { stage: "resuming_session" });
    if (options.fork) {
      options.fork.onRequest();
      options.fork.onCreated("branch");
    }
    const sessionId = options.fork ? "branch" : options.resume?.sessionId ?? `native-${seen.length}`;
    options.onSession?.(sessionId);
    options.onReady?.();
    options.onPromptAttempt?.();
    seen.push(options.prompt);
    return { text: "原结果甲😀乙", sessionId };
  } });
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.contextCompiler, true);
    assert.match(bootstrap.workstationUuid, /^[a-f0-9-]+$/);
    const preview = async (target: string, input: object) => {
      const response = await service.request("/api/context/preview", { target, input });
      const value = await response.json();
      assert.equal(response.status, 200, JSON.stringify(value));
      return value;
    };
    const submit = async (target: string, input: { context: object } & Record<string, unknown>, key: string, index: number) => {
      const snapshot = await preview(target, input);
      const clientSubmittedAt = "2026-10-21T07:30:00.123Z";
      const payload = { ...input, clientSubmittedAt, context: { ...input.context, previewDigest: snapshot.previewDigest } };
      const response = await service.request(target, payload, key);
      const value = await response.json();
      assert.equal(response.status, 201, JSON.stringify(value));
      const assignment = await readState(service, value.taskId, index, "succeeded");
      assert.equal(assignment.clientSubmittedAt, clientSubmittedAt);
      const audit = await (await service.request(`/api/tasks/${value.taskId}/assignments/${value.assignmentId}/context`)).json();
      assert.equal(audit.compiledPrompt, snapshot.compiledPrompt);
      assert.equal(seen.at(-1), snapshot.compiledPrompt);
      assert.equal(audit.sendStatus, "delivered");
      assert.ok(audit.promptAttemptedAt && audit.deliveredAt);
      assert.equal(assignment.hasContext, true);
      return { ...value, snapshot, assignment, payload };
    };
    const startInput = { projectId: "test", toolId: "codex", instruction: "初始目标", context: {} };
    const initial = await preview("/api/tasks/context", startInput);
    const initialStat = await stat(rule);
    await writeFile(rule, "工作公约乙\n");
    await utimes(rule, initialStat.atime, initialStat.mtime);
    assert.equal((await stat(rule)).mtimeMs, initialStat.mtimeMs);
    const stale = await service.request("/api/tasks/context", { ...startInput, context: { previewDigest: initial.previewDigest } }, "stale");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "CONTEXT_PREVIEW_STALE");
    const first = await submit("/api/tasks/context", startInput, "first", 0);
    assert.match(first.snapshot.compiledPrompt, /工作公约乙/);
    await writeFile(rule, "工作公约丙\n");
    assert.equal((await service.request("/api/tasks/context", first.payload, "first")).status, 201);
    assert.equal(seen.length, 1);
    const path = `/api/tasks/${first.taskId}/assignments`;
    const detail = await (await service.request(`/api/tasks/${first.taskId}`)).json();
    const recent = await submit(path + "/recent/context", { toolId: "codex", instruction: "续聊这轮",
      resumeFromAssignmentId: first.assignmentId, expectedTaskVersion: detail.version,
      context: { pinIds: ["pinned"] } }, "recent", 1);
    assert.match(recent.snapshot.compiledPrompt, /增量核对事务回执/);
    assert.doesNotMatch(recent.snapshot.compiledPrompt, /工作公约/);
    const source = { toolId: "codex", instruction: "交接指令", sourceResultId: first.assignment.result.resultId, context: {} };
    const normal = await submit(path + "/context", source, "normal", 2);
    assert.match(normal.snapshot.compiledPrompt, /初始目标[\s\S]*原结果甲😀乙[\s\S]*交接指令/);
    const excerpt = await submit(path + "/excerpt/context", { ...source, sourceRange: { start: 0, end: 3 } }, "excerpt", 3);
    assert.doesNotMatch(excerpt.snapshot.compiledPrompt, /甲😀乙/);
    const material = await submit(path + "/material/context", { ...source, material: { text: "固定材料甲" } }, "material", 4);
    assert.match(material.snapshot.compiledPrompt, /固定材料甲/);
    const failure = await service.request(path, { toolId: "codex", instruction: "模拟会话恢复失败",
      resumeFromAssignmentId: first.assignmentId }, "fork-source");
    assert.equal(failure.status, 201);
    const failed = await readState(service, first.taskId, 5, "failed");
    await writeFile(join(project, "decisions", "fork-note.md"), `---
id: fork-note
kind: fact
scope: project:${projectKey}
status: active
trust: user_explicit
---
分叉增量证据
`);
    const fork = await submit(path + "/fork/context", { toolId: "codex", instruction: "复制后继续",
      forkFromAssignmentId: failed.assignmentId, context: { pinIds: ["fork-note"] } }, "fork", 6);
    assert.match(fork.snapshot.compiledPrompt, /分叉增量证据/);
    assert.doesNotMatch(fork.snapshot.compiledPrompt, /工作公约/);
    assert.equal(seen.length, 6);
    using db = new DatabaseSync(config.databasePath, { readOnly: true });
    const active = db.prepare(`SELECT a.id FROM assignments a JOIN assignment_contexts c ON c.assignment_id = a.id
      WHERE a.state IN ('queued', 'starting', 'running', 'needs_check')`).all();
    assert.deepEqual(active, []);
  } finally { await service.close(); }
});

test("ACP 关闭 stdin 后仍响应初始化，正文写失败保持发送时间为空且工作机可继续派发", async t => {
  const config = await fixture(t);
  const fakeTool = `
    import { closeSync, readSync } from "node:fs";
    const reply = (id, result) => send({ id, result });
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const broken = process.argv[1] === "one";
    // Read the real fd directly. Node's process.stdin can keep a duplicate open.
    const byte = Buffer.alloc(1);
    let line = "";
    while (readSync(0, byte)) {
      if (byte[0] !== 10) {
        line += String.fromCharCode(byte[0]);
        continue;
      }
      const { id, method } = JSON.parse(line);
      line = "";
      if (method === "initialize") reply(id, { protocolVersion: 1, agentCapabilities: {} });
      if (method === "session/new") {
        if (broken) closeSync(0);
        reply(id, { sessionId: "test-session" });
        if (broken) {
          setInterval(() => {}, 1_000);
          break;
        }
      }
      if (method === "session/prompt") {
        send({ method: "session/update", params: { sessionId: "test-session", update: {
          sessionUpdate: "agent_message_chunk", content: { type: "text", text: "交付" },
        } } });
        reply(id, { stopReason: "end_turn" });
      }
    }
  `;
  config.tools = config.tools.map(tool => ({ ...tool, args: ["--input-type=module", "-e", fakeTool, tool.id] }));
  const service = await launch(config);
  try {
    const post = (toolId: string) => service.request("/api/tasks", { projectId: "test", toolId, instruction: "派发" }, toolId);
    const rejected = await post("one");
    assert.equal(rejected.status, 201);
    const { taskId } = await rejected.json();
    const broken = await readState(service, taskId, 0, "failed");
    assert.match(broken.error, /ACP 通信失败/);
    assert.equal(broken.promptSentAt, null);
    const accepted = await post("two");
    assert.equal(accepted.status, 201);
    const good = await readState(service, (await accepted.json()).taskId, 0, "succeeded");
    assert.ok(Number.isFinite(Date.parse(good.promptSentAt)));
  } finally { await service.close(); }
});

test("冻结快照以持久发送证据区分待核对、发送后失败与未知", async t => {
  const config = await fixture(t);
  config.memory = { enabled: true, readOnly: true, root: join(dirname(config.databasePath), "memory") };
  const service = await launch(config, { execute: async (_tool, options) => {
    if (options.prompt === "发送前待核对") throw Object.assign(new Error("未确认停止"), { requiresCheck: true, stage: "starting" });
    options.onReady?.();
    if (options.prompt === "发送后失败") options.onPromptAttempt?.();
    throw new Error("未完成");
  } });
  try {
    for (const [instruction, state, sendStatus] of [
      ["发送前待核对", "needs_check", "frozen"], ["发送后失败", "failed", "attempted"], ["状态未知", "failed", "unknown"],
    ]) {
      const accepted = await service.request("/api/tasks/context", {
        projectId: "test", toolId: "one", instruction, context: { enabled: false },
      }, instruction === "发送前待核对" ? "before" : instruction === "发送后失败" ? "after" : "unknown");
      assert.equal(accepted.status, 201);
      const { taskId, assignmentId } = await accepted.json();
      await readState(service, taskId, 0, state);
      const audit = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/context`)).json();
      assert.equal(audit.sendStatus, sendStatus);
      assert.equal(audit.deliveredAt, null);
      assert.equal(Boolean(audit.promptAttemptedAt), sendStatus === "attempted");
    }
  } finally { await service.close(); }
});

test("静态路由遮蔽记忆、派生库和备份的文件别名", async t => {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const webRoot = join(directory, "web");
  const root = join(webRoot, "memory");
  const index = join(webRoot, "index.sqlite");
  config.webRoot = webRoot;
  config.memory = { enabled: true, readOnly: true, root, indexDatabasePath: index };
  const backups = join(directory, "memory-backups");
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(backups);
  await writeFile(join(root, "system", "USER.md"), "个人规则正文");
  await writeFile(join(backups, "example.md"), "历史版本");
  await writeFile(join(webRoot, "public.txt"), "公开资源");
  await symlink(join(root, "system", "USER.md"), join(webRoot, "memory-alias.txt"));
  await link(join(backups, "example.md"), join(webRoot, "backup-alias.txt"));
  const service = await launch(config);
  try {
    await link(index, join(webRoot, "derived-alias.sqlite"));
    for (const path of ["memory/system/USER.md", "memory-alias.txt", "backup-alias.txt", "index.sqlite", "index.sqlite.lock", "derived-alias.sqlite"]) {
      assert.equal((await service.request(`/${path}`)).status, 404, path);
    }
    assert.equal(await (await service.request("/public.txt")).text(), "公开资源");
  } finally { await service.close(); }
});

test("远程禁止记忆变更时仍可读预览、派发及查回执", async t => {
  const config = await fixture(t);
  config.memory = { root: join(dirname(config.databasePath), "memory"), remoteWrites: false };
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  config.remotePort = remote.port;
  config.publicOrigin = "https://windrose.example.test";
  await remote.close();
  const headers = { "x-windrose-proxy-secret": "private-memory-test", origin: config.publicOrigin };
  const service = await launch(config, { remoteTls: tls, proxySecret: headers["x-windrose-proxy-secret"],
    execute: async () => ({ text: "任务交付" }) });
  const connect = remoteRequests(remote.port, tls.cert);
  const authenticated = (path: string, data?: object, key?: string) => connect(path, data, key, headers);
  try {
    assert.equal((await connect("/api/memory/overview")).status, 401);
    const remoteOverview = await (await authenticated("/api/memory/overview")).json();
    assert.equal(remoteOverview.writable, false);
    assert.equal(remoteOverview.canReindex, false);
    assert.equal((await (await service.request("/api/memory/overview")).json()).writable, true);
    for (const path of ["items", "items/item/supersede", "evidence/clip", "inbox/proposal/decide", "write-intents/id/resolve", "dream", "reindex"]) {
      const denied = await authenticated(`/api/memory/${path}`, {}, `blocked-${path}`);
      assert.equal(denied.status, 403, path);
      assert.equal((await denied.json()).errorCode, "MEMORY_REMOTE_WRITES_DISABLED");
    }
    const input = { projectId: "test", toolId: "one", instruction: "远端单次覆盖", context: { enabled: false } };
    const preview = await authenticated("/api/context/preview", { target: "/api/tasks/context", input }, "preview");
    assert.equal(preview.status, 200);
    const { previewDigest } = await preview.json();
    const accepted = await authenticated("/api/tasks/context", { ...input, context: { ...input.context, previewDigest } }, "dispatch");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    assert.deepEqual(await (await authenticated("/api/commands/dispatch")).json(), receipt);
    await readState(service, receipt.taskId, 0, "succeeded");
    const localWrite = await service.request("/api/memory/evidence/clip", { content: "本地确认的摘录" }, "clip");
    assert.equal(localWrite.status, 201);
    const clip = await localWrite.json();
    const replay = await service.request("/api/memory/evidence/clip", { content: "本地确认的摘录" }, "clip");
    assert.deepEqual(await replay.json(), clip);
    assert.equal((await service.request("/api/tasks/context", input, "clip")).status, 409);
    const evidence = await authenticated(`/api/memory/evidence?ref=${encodeURIComponent(`wr://note/${clip.clipId}`)}`);
    assert.equal(evidence.status, 200);
    assert.equal((await evidence.json()).text, "本地确认的摘录");
  } finally { await service.close(); }
});

test("排队续聊从冻结快照读取正文，等待期间的编辑不进入执行器", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, readOnly: true, root };
  await mkdir(join(root, "system"), { recursive: true });
  const rule = join(root, "system", "USER.md");
  await writeFile(rule, "冻结前规则\n");
  const hold = Promise.withResolvers<void>();
  const sent: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const sessionId = options.resume!.sessionId;
    options.onSession?.(sessionId);
    options.onReady?.();
    options.onPromptAttempt?.();
    sent.push(options.prompt);
    if (options.prompt === "占用原生会话") await hold.promise;
    return { text: "已交付", sessionId };
  } });
  try {
    const base = { projectId: "test", toolId: "one", sessionId: "shared-session" };
    const occupying = await (await service.request("/api/tasks", { ...base, instruction: "占用原生会话" }, "hold")).json();
    await readState(service, occupying.taskId, 0, "running");
    const target = "/api/tasks/context";
    const items = await (await service.request("/api/memory/items")).json();
    const ruleId = items.items.find((item: { path: string }) => item.path === "system/USER.md")?.id;
    assert.ok(ruleId);
    const input = { ...base, instruction: "后续派发", context: { pinIds: [ruleId] } };
    const preview = await service.request("/api/context/preview", { target, input });
    assert.equal(preview.status, 200);
    const { previewDigest, compiledPrompt } = await preview.json();
    assert.match(compiledPrompt, /冻结前规则/);
    const accepted = await service.request(target, { ...input, context: { ...input.context, previewDigest } }, "queue-frozen");
    assert.equal(accepted.status, 201);
    const { taskId, assignmentId } = await accepted.json();
    await readState(service, taskId, 0, "queued");
    const snapshotPath = `/api/tasks/${taskId}/assignments/${assignmentId}/context`;
    assert.equal((await (await service.request(snapshotPath)).json()).sendStatus, "frozen");
    await writeFile(rule, "冻结后规则\n");
    hold.resolve();
    await readState(service, taskId, 0, "succeeded");
    assert.equal(sent.at(-1), compiledPrompt);
    assert.equal((await (await service.request(snapshotPath)).json()).sendStatus, "delivered");
  } finally {
    hold.resolve();
    await service.close();
  }
});

test("完整意图文件按全部作用域核验，列表只暴露匹配条目", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root };
  config.projects[0].memoryKey = "regular";
  const otherCwd = join(config.projects[0].cwd, "other");
  await mkdir(otherCwd);
  config.projects.push({ id: "other", name: "Other", cwd: otherCwd, memoryKey: "other" });
  const intentions = "intentions/active.yaml";
  const file = join(root, intentions);
  await mkdir(dirname(file), { recursive: true });
  const global = "- id: global-reminder\n  intent: 核对收件箱\n  scope: global\n  status: active\n  trigger: {type: project_open}\n";
  const other = "- id: other-reminder\n  intent: 其他项目正文\n  scope: project:shared~other\n  status: active\n  trigger: {type: project_open}\n";
  await writeFile(file, global + other);
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", root, ...args]);
  await git("init", "-q");
  await git("add", intentions);
  const service = await launch(config);
  try {
    const list = await service.request("/api/memory/items");
    assert.equal(list.status, 200);
    const data = await list.json();
    assert.deepEqual(data.items.map((item: { id: string }) => item.id), ["global-reminder"]);
    assert.equal(data.items[0].content, undefined);
    assert.equal(data.items[0].body, undefined);
    assert.doesNotMatch(JSON.stringify(data), /其他项目正文/);
    const path = "/api/memory/file?path=" + encodeURIComponent(intentions);
    const unverified = await service.request(path);
    assert.ok(unverified.status >= 400 && unverified.status < 500);
    assert.doesNotMatch(await unverified.text(), /其他项目正文/);
    const overview = await (await service.request("/api/memory/overview")).json();
    assert.doesNotMatch(overview.git.diff, /其他项目正文/);
    assert.ok(overview.git.warnings.length);
    const removed = await service.request("/api/memory/items", {
      path: intentions, content: global, expectedEtag: data.items[0].etag,
    }, "remove-unverified");
    assert.ok(removed.status >= 400 && removed.status < 500);
    assert.equal(await readFile(file, "utf8"), global + other);
    const project = join(root, "projects/shared~other");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "other" }));
    const scoped = await service.request(path + "&projectId=test");
    assert.ok(scoped.status >= 400 && scoped.status < 500);
    assert.doesNotMatch(await scoped.text(), /其他项目正文/);
    const authorized = await service.request(path);
    assert.equal(authorized.status, 200);
    assert.deepEqual(await authorized.json(), { path: intentions, etag: data.items[0].etag, content: global + other });
    assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
  } finally { await service.close(); }
});

test("摘录只按需读取正文，工具差异保留工具报告来源", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root };
  config.tools = [{ ...tools[0], id: "codex" }];
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    return { text: "完整结果", diffCandidates: {
      candidates: [{ id: "clip", path: "src/report.txt", text: "工具报告的差异" }], truncated: false,
    } };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "生成可选择的结果", collectDiffs: true,
    }, "clip-source");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const delivered = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const compact = await (await service.request(path + "?view=compact&bodies=none")).json();
    assert.equal(compact.assignments[0].result.resultId, delivered.result.resultId);
    assert.equal(compact.assignments[0].result.text, undefined);
    assert.equal(compact.assignments[0].instruction, undefined);
    const selected = await (await service.request(path + "?view=bodies&ids=" + assignmentId)).json();
    assert.equal(selected.bodies[0].result.text, "完整结果");
    const response = await service.request("/api/memory/evidence/clip", {
      taskId, resultId: delivered.result.resultId, candidateId: "clip",
    }, "clip-diff");
    assert.equal(response.status, 201);
    const record = JSON.parse(await readFile(join(root, "l0/external.jsonl"), "utf8"));
    assert.equal(record.trust, "tool_output");
    assert.equal(record.content, "src/report.txt\n\n工具报告的差异");
  } finally { await service.close(); }
});

test("配置项目和旧项目 ID 不得占用全项目通配符", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "config.json");
  for (const field of ["id", "previousId"]) {
    await writeFile(filename, JSON.stringify({ ...config, port: 4317,
      projects: [{ ...config.projects[0], [field]: "*" }] }));
    assert.throws(() => loadConfig(filename), /保留值/);
  }
});

test("配置项目和旧项目 ID 不得占用个人助理的保留 ID", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "config.json");
  for (const field of ["id", "previousId"]) {
    const invalid = { ...config, port: 4317,
      projects: [{ ...config.projects[0], [field]: "@windrose-assistant" }] };
    await writeFile(filename, JSON.stringify(invalid));
    assert.throws(() => loadConfig(filename), /个人助理.*保留/);
    assert.throws(() => createApp(invalid), /个人助理.*保留/);
    assert.throws(() => createApp(invalid, { assistantCwd: false }), /个人助理.*保留/);
  }
});

for (const provider of ["openai", "openai-compatible"] as const) {
test(`Dreaming ${provider} 隔离专用凭据并保留 ACP 工具的 OPENAI_API_KEY`, async t => {
  const config = await fixture(t);
  const key = provider === "openai" ? "WINDROSE_DREAM_API_KEY" : "WINDROSE_TEST_DREAMING_PROVIDER_KEY";
  const old = process.env[key];
  process.env[key] = "fixture-provider-key";
  t.after(() => {
    if (old === undefined) delete process.env[key];
    else process.env[key] = old;
  });
  config.memory = { root: join(config.projects[0].cwd, "memory"), readOnly: true, dreaming: {
    enabled: false, idleMinutes: 5, provider, model: "fixture",
    ...(provider === "openai" ? {} : { apiKeyEnv: key }),
  } };
  config.tools = [{ ...tools[0], env: { [key]: "fixture-tool-override", OPENAI_API_KEY: "fixture-tool-only" },
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      if (Object.hasOwn(process.env, ${JSON.stringify(key)}) || process.env.OPENAI_API_KEY !== "fixture-tool-only") process.exit(9);
      const send = value => process.stdout.write(JSON.stringify(value) + "\\n");
      for await (const line of createInterface({input:process.stdin})) {
        const request = JSON.parse(line);
        if (request.id === undefined) continue;
        const sessionId = "env-probe-session";
        const response = {jsonrpc:"2.0", id:request.id};
        if (request.method === "initialize") send({...response,result:{protocolVersion:1,agentCapabilities:{}}});
        if (request.method === "session/new") send({...response,result:{sessionId}});
        if (request.method === "session/prompt") {
          send({jsonrpc:"2.0",method:"session/update",params:{sessionId,
            update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"工具正常交付"}}}});
          send({...response,result:{stopReason:"end_turn"}});
        }
      }
    `] }];
  const service = await launch(config);
  try {
    const status = await service.request("/api/tools/one/status?projectId=test");
    assert.equal(status.status, 200);
    const statusBody = await status.json();
    assert.equal(statusBody.sections.find((section: { title: string }) => section.title === "工具握手")?.state, "available");
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "校验工具运行",
    }, "env-dispatch");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    assert.equal((await readState(service, taskId, 0, "succeeded")).result.text, "工具正常交付");
  } finally { await service.close(); }
});

}

test("冷索引在主库写事务外刷新，重试重新读取最新文件", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root, readOnly: true };
  const service = await launch(config, { execute: async (_tool, options) => ({ text: options.prompt }) });
  try {
    const path = join(root, "system", "USER.md");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "索引刷新前规则");
    const firstStat = await stat(path);
    let refreshes = 0;
    using verifier = new DatabaseSync(config.databasePath);
    verifier.exec("PRAGMA busy_timeout = 0");
    const prepare = DatabaseSync.prototype.prepare;
    t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
      if (sql.startsWith("INSERT INTO memory_fts_code (rowid,")) {
        verifier.exec("BEGIN IMMEDIATE");
        try {
          assert.equal(prepare.call(verifier, "SELECT count(*) AS count FROM tasks").get()?.count, 0);
        } finally { verifier.exec("ROLLBACK"); }
        if (++refreshes === 1) {
          writeFileSync(path, "索引刷新后规则");
          utimesSync(path, firstStat.atime, firstStat.mtime);
        }
      }
      return prepare.call(this, sql);
    });
    const reply = await service.request("/api/tasks/context", {
      projectId: "test", toolId: "one", instruction: "检查索引", context: {},
    }, "cold-index");
    assert.equal(reply.status, 201);
    const { taskId, assignmentId } = await reply.json();
    assert.equal(refreshes, 2);
    const snapshot = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/context`)).json();
    assert.match(snapshot.compiledPrompt, /索引刷新后规则/);
    assert.doesNotMatch(snapshot.compiledPrompt, /索引刷新前规则/);
    assert.equal(prepare.call(verifier, "SELECT count(*) AS count FROM tasks").get()?.count, 1);
  } finally { await service.close(); }
});

test("旧工作机身份在新主库被拒绝，早于派发、记忆写入及回执", async t => {
  const config = await fixture(t);
  const source = await launch(config);
  const original = await (await source.request("/api/bootstrap")).json();
  await source.close();
  const target = { ...config, databasePath: join(dirname(config.databasePath), "target.sqlite"),
    memory: { root: join(dirname(config.databasePath), "target-memory") } };
  const service = await launch(target, { execute: async () => ({ text: "交付" }) });
  try {
    const current = await (await service.request("/api/bootstrap")).json();
    assert.notEqual(original.workstationUuid, current.workstationUuid);
    const stale = { "X-Windrose-Expected-Workstation": original.workstationUuid };
    const matching = { "X-Windrose-Expected-Workstation": current.workstationUuid };
    const input = { projectId: "test", toolId: "one", instruction: "只在已确认工作机执行", context: {} };
    for (const path of ["/api/tasks/context", "/api/tasks/example/assignments/context",
      "/api/tasks/example/assignments/recent/context", "/api/tasks/example/assignments/excerpt/context",
      "/api/tasks/example/assignments/material/context", "/api/tasks/example/assignments/fork/context",
      "/api/context/preview", "/api/memory/evidence/clip", "/api/memory/reindex"]) {
      const response = await service.request(path, path === "/api/memory/evidence/clip" ? { content: "旧工作机摘录" } : input, "stale", stale);
      assert.equal(response.status, 409, path);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    using check = new DatabaseSync(target.databasePath, { readOnly: true });
    assert.equal(check.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 0);
    assert.equal(check.prepare("SELECT count(*) AS count FROM memory_write_intents").get()?.count, 0);
    assert.equal(check.prepare("SELECT count(*) AS count FROM command_receipts").get()?.count, 0);

    const sent = await service.request("/api/tasks/context", input, "matching", matching);
    assert.equal(sent.status, 201);
    const receipt = await sent.json();
    const badRead = await service.request("/api/commands/matching", undefined, undefined, stale);
    assert.equal(badRead.status, 409);
    assert.equal((await badRead.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    assert.deepEqual(await (await service.request("/api/commands/matching", undefined, undefined, matching)).json(), receipt);
    const malformed = await service.request("/api/tasks/context", input, "malformed", { "X-Windrose-Expected-Workstation": "bad" });
    assert.equal(malformed.status, 400);
  } finally { await service.close(); }
});

test("本机远端中继向目标转发 UUID 核验头及错误码", async t => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const digest = "a".repeat(64);
  const received: [string, string | undefined][] = [];
  let abandonInput: unknown;
  const gateway = await gatewayFixture(t, async (request, response) => {
    received.push([request.url!, request.headers["x-windrose-expected-workstation"] as string | undefined]);
    if (request.url?.endsWith("/abandon")) {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      abandonInput = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    gatewayJson(response, 409, { errorCode: "WORKSTATION_IDENTITY_CHANGED", error: "工作机身份已变化" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  try {
    const { headers } = await readWorkspaceBinding(local.host);
    const targetHeaders = { ...headers, "X-Windrose-Expected-Workstation": uuid };
    const path = "/w/pc/api/tasks/context";
    const get = await local.request("/w/pc/api/commands/existing", undefined, undefined, targetHeaders);
    const post = await local.request(path, { context: {} }, "matching", { ...targetHeaders, origin: local.host });
    const taskIds = [randomUUID(), randomUUID()];
    const sidebarPath = "/w/pc/api/tasks/sidebar?" + new URLSearchParams({ ids: taskIds.join(",") });
    const sidebar = await local.request(sidebarPath, undefined, undefined, targetHeaders);
    const writeReceiptPath = `/w/pc/api/memory/write-receipts?requestId=existing&digest=${digest}`;
    const abandonPath = "/w/pc/api/memory/write-receipts/abandon";
    const writeReceipt = await local.request(writeReceiptPath, undefined, undefined, targetHeaders);
    const abandon = await local.request(abandonPath, { requestId: "existing", digest }, "abandon", { ...targetHeaders, origin: local.host });
    for (const response of [get, post, sidebar, writeReceipt, abandon]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    assert.deepEqual(received, [["/w/pc/api/commands/existing", uuid], [path, uuid], [sidebarPath, uuid],
      [writeReceiptPath, uuid], [abandonPath, uuid]]);
    assert.deepEqual(abandonInput, { requestId: "existing", digest });
  } finally { await local.close(); }
});

test("工作机限定入口在副作用前硬核验路径 UUID，复用普通入口的幂等回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => ({ text: "已交付" }) });
  try {
    const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
    const differentUuid = "550e8400-e29b-41d4-a716-446655440000";
    const bound = `/api/workstations/${workstationUuid}`;
    const stale = `/api/workstations/${differentUuid}`;
    const input = { projectId: "test", toolId: "one", instruction: "绑定后才允许受理" };
    const upload = (prefix: string) => fetch(service.host + prefix + screenshotPath, {
      method: "POST", headers: { "Content-Type": "image/png" }, body: screenshot,
    });
    for (const response of [await service.request(stale + "/api/tasks", input, "binding-denied"),
      await service.request(stale + "/api/commands/binding-denied"), await upload(stale)]) {
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    }
    assert.equal((await service.request("/api/workstations/invalid/api/tasks", input, "binding-denied")).status, 400);
    using db = new DatabaseSync(config.databasePath, { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 0);
    assert.equal(db.prepare("SELECT count(*) AS count FROM input_images").get()?.count, 0);
    const accepted = await service.request(bound + "/api/tasks", input, "bound-command");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    assert.deepEqual(await (await service.request(bound + "/api/commands/bound-command")).json(), receipt);
    const replay = await service.request("/api/tasks", input, "bound-command");
    assert.deepEqual(await replay.json(), receipt);
    assert.equal(db.prepare("SELECT count(*) AS count FROM tasks").get()?.count, 1);
    assert.equal((await upload(bound)).status, 201);
  } finally { await service.close(); }
});

test("本机中继向不识别绑定入口的旧服务原样转发路径，不触达旧副作用入口", async t => {
  const uuid = "550e8400-e29b-41d4-a716-446655440000";
  const prefix = `/w/pc/api/workstations/${uuid}`;
  const received: string[] = [];
  const gateway = await gatewayFixture(t, (request, response) => {
    const path = request.url!;
    received.push(path);
    // These legacy endpoints would accept a request and ignore the new header.
    if (["/w/pc/api/tasks", "/w/pc" + screenshotPath].includes(path)) return gatewayJson(response, 201, { accepted: true });
    gatewayJson(response, 404, { error: "Route not found" });
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  try {
    const { headers } = await readWorkspaceBinding(local.host);
    const targetHeaders = { ...headers, origin: local.host };
    const get = await local.request(prefix + "/api/commands/existing", undefined, undefined, targetHeaders);
    const dispatch = await local.request(prefix + "/api/tasks", { instruction: "拒绝转入普通路径" }, "bound", targetHeaders);
    const upload = await fetch(local.host + prefix + screenshotPath, {
      method: "POST", headers: { ...targetHeaders, "Content-Type": "image/png" }, body: screenshot,
    });
    assert.deepEqual([get.status, dispatch.status, upload.status], [404, 404, 404]);
    assert.deepEqual(received, [prefix + "/api/commands/existing", prefix + "/api/tasks", prefix + screenshotPath]);
  } finally { await local.close(); }
});

test("Dreaming 核对交付身份，收件箱保留生成时的项目名，旧原文仍可读", { timeout: 8_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const git = (...args: string[]) => promisify(execFile)("git", ["-C", cwd, ...args]);
  await git("init", "-q");
  await git("remote", "add", "origin", "https://code.example.test/team/old.git");
  const observed = Promise.withResolvers<{ projectKey: string; text: string; ref: string }[]>();
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    observed.resolve(evidence);
    const proposals = evidence.map(({ projectKey, ref }) => ({ projectKey, evidenceRefs: [ref], kind: "fact",
      title: "项目名称快照", body: "实际交付范围。" }));
    gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({ proposals }) } }] });
  });
  config.memory = { root: join(cwd, "memory"), dreaming: {
    enabled: true, idleMinutes: 60, provider: "openai-compatible", baseUrl: provider + "/v1",
    model: "fixture", apiKeyEnv: "WINDROSE_TEST_DREAMING_UNUSED_KEY",
  } };
  const seed = new Store(config.databasePath);
  const legacy = seed.createTask("test", "one", "身份字段上线前的任务");
  seed.succeed(legacy.assignmentId, "保留旧版交付原文");
  seed.close();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: options.prompt + "已交付" };
  } });
  let proposalId: string;
  try {
    const perform = async (instruction: string, key: string) => {
      const accepted = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction }, key);
      assert.equal(accepted.status, 201);
      const { taskId } = await accepted.json();
      return { taskId, item: await readState(service, taskId, 0, "succeeded") };
    };
    const old = await perform("旧仓库任务", "old-project");
    const previewInput = { projectId: "test", toolId: "one", instruction: "相同正文", context: {} };
    const previewBody = { target: "/api/tasks/context", input: previewInput };
    const before = await service.request("/api/context/preview", previewBody);
    assert.equal(before.status, 200);
    const oldPreview = await before.json();
    assert.equal(oldPreview.projectProof, undefined);
    await git("remote", "set-url", "origin", "https://code.example.test/team/new.git");
    const after = await service.request("/api/context/preview", previewBody);
    const newPreview = await after.json();
    assert.equal(after.status, 200);
    assert.equal(newPreview.compiledPrompt, oldPreview.compiledPrompt);
    assert.notEqual(newPreview.previewDigest, oldPreview.previewDigest);
    const stale = await service.request("/api/tasks/context", {
      ...previewInput, context: { previewDigest: oldPreview.previewDigest },
    }, "wrong-repository-preview");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "CONTEXT_PREVIEW_STALE");
    const current = await perform("新仓库任务", "new-project");
    const scope = await (await service.request("/api/memory/items?projectId=test")).json();
    assert.ok(scope.projectKey);
    const accepted = await service.request("/api/memory/dream", {}, "frozen-identity-dream");
    assert.equal(accepted.status, 202);
    const evidence = await observed.promise;
    assert.ok(evidence.every(row => !Object.hasOwn(row, "projectName")));
    assert.deepEqual(evidence.map(({ projectKey, text }) => ({ projectKey, text })), [
      { projectKey: scope.projectKey, text: current.item.result.text },
    ]);
    const legacyContent = await (await service.request(`/api/tasks/${legacy.taskId}`)).json();
    const oldContent = await (await service.request(`/api/tasks/${old.taskId}`)).json();
    assert.equal(legacyContent.assignments[0].result.text, "保留旧版交付原文");
    assert.equal(oldContent.assignments[0].result.text, old.item.result.text);
    let proposal;
    const deadline = Date.now() + 2_000;
    while (!proposal && Date.now() < deadline) {
      [proposal] = (await (await service.request("/api/memory/inbox")).json()).items;
      if (!proposal) await delay(15);
    }
    assert.equal(proposal?.projectName, "Test");
    proposalId = proposal.proposalId;
  } finally { await service.close(); }

  await git("remote", "set-url", "origin", "https://code.example.test/team/replaced.git");
  config.projects[0].name = "同 ID 的替代仓库";
  const restarted = await launch(config);
  try {
    const { items } = await (await restarted.request(`/api/memory/inbox?proposalId=${proposalId}`)).json();
    assert.equal(items[0]?.projectName, "Test");
  } finally { await restarted.close(); }
});

for (const [scenario, label] of [
  ["success", "来源工作机空闲时为已入箱的 Dreaming 提案生成建议，仍由人工批准"],
  ["all-projects", "全项目 Dreaming 审核自动覆盖工作机启动后登记的新项目且保留人工审批"],
  ["auto", "来源工作机重启后自动准入有证据的提案，HTTP 编辑保留来源直至显式背书"],
  ["revised", "Dreaming 修订稿复审后跨重启入库，近期记录归属实际复审模型"],
  ["forged", "Dreaming 审核拒绝伪造引用，提案仍可人工批准"],
  ["late", "人工先批准后丢弃迟到的 Dreaming 审核建议"],
]) test(label, { timeout: 10_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const revised = scenario === "revised";
  const autoAdmission = scenario === "auto" || revised;
  const revisedTitle = "健康检查端点";
  const revisedBody = "健康检查端点 /healthz 返回 JSON 状态。";
  const revisedReason = "复审确认端点行为有直接证据";
  const requests: string[] = [];
  const reviewStarted = Promise.withResolvers<void>();
  const reviewRelease = Promise.withResolvers<void>();
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, model } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    if (Array.isArray(evidence)) {
      if (!evidence.length) return gatewayJson(response, 200, { choices: [{ message: { content: '{"proposals":[]}' } }] });
      requests.push("extract");
      const [{ ref, projectKey }] = evidence;
      return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
        proposals: [{ projectKey, evidenceRefs: [ref], kind: "fact", title: "端点测试",
          body: scenario === "auto" ? revisedBody : "该任务完成了端点验证。" }],
      }) } }] });
    }
    if (revised && model === "other-model") {
      requests.push("second review");
      assert.equal(evidence.proposal.title, revisedTitle);
      assert.match(evidence.proposal.body, /健康检查端点 \/healthz 返回 JSON 状态/u);
      assert.deepEqual(evidence.evidence, [{ number: 1, text: revisedBody }]);
      return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
        recommendation: "approve", reason: revisedReason, riskTier: "low",
        citations: [{ claim: revisedBody, evidence: 1 }], related: [],
      }) } }] });
    }
    requests.push("review");
    if (scenario === "late") {
      reviewStarted.resolve();
      await reviewRelease.promise;
    }
    gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
      recommendation: scenario === "auto" ? "approve" : "revise", reason: "明确限定本轮测试范围", riskTier: "low",
      citations: [{ claim: scenario === "auto" ? "健康检查端点返回 JSON 状态" : "端点验证成功",
        evidence: scenario === "forged" ? 2 : 1 }], related: [],
      ...(scenario === "auto" ? {} : { revision: revised ? { title: revisedTitle, body: revisedBody }
        : { title: "本轮端点验收", body: "本轮测试验证了端点。" } }),
    }) } }] });
  });
  const memoryRoot = join(cwd, "memory");
  const dreaming = { enabled: true, provider: "openai-compatible" as const, idleMinutes: 0.001, baseUrl: provider + "/v1", model: "fixture",
    reviewProjectIds: scenario === "all-projects" ? ["*"] : ["test"] };
  config.memory = { root: memoryRoot, dreaming };
  if (autoAdmission) {
    config.projects[0].memoryKey = "auto-http";
    const projectRoot = join(memoryRoot, "projects", "shared~auto-http");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "project.meta.json"), JSON.stringify({ kind: "shared", memoryKey: "auto-http" }));
  }
  let service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: autoAdmission ? revisedBody : "端点验证成功，范围为本轮测试。" };
  } });
  try {
    let projectId = "test";
    if (scenario === "all-projects") {
      const newCwd = join(cwd, "new-project");
      await mkdir(newCwd);
      const created = await service.request(projectRegistrations, { cwd: newCwd }, "register-dream", { origin: service.host });
      assert.equal(created.status, 201);
      ({ projectId } = await created.json());
    }
    const dispatched = await service.request("/api/tasks", { projectId, toolId: "one", instruction: "验证端点" }, "review-dream-delivery");
    assert.equal(dispatched.status, 201);
    const { taskId } = await dispatched.json();
    await readState(service, taskId, 0, "succeeded");
    const getInbox = async () => (await (await service.request("/api/memory/inbox")).json()).items;
    const approve = proposal => service.request(`/api/memory/inbox/${proposal.proposalId}/decide`, {
      decision: "approve", expectedProposalEtag: proposal.etag, expectedTargetEtag: proposal.expectedTargetEtag,
      ...(proposal.review?.suggestedContent ? { content: proposal.review.suggestedContent } : {}),
    }, "review-dream-approve");
    if (scenario === "late") {
      await reviewStarted.promise;
      const [proposal] = await getInbox();
      assert.equal(proposal.review.status, "pending");
      assert.equal((await approve(proposal)).status, 200);
      reviewRelease.resolve();
      const running = async () => (await (await service.request("/api/memory/overview")).json()).dreaming.running;
      const deadline = Date.now() + 2_000;
      while (await running() && Date.now() < deadline) await delay(15);
      assert.equal(await running(), false);
      assert.deepEqual(await getInbox(), []);
      const db = new DatabaseSync(config.databasePath, { readOnly: true });
      try { assert.equal(db.prepare("SELECT count(*) AS n FROM memory_dream_reviews").get()?.n, 0); }
      finally { db.close(); }
      return;
    }
    const deadline = Date.now() + 4_000;
    let proposal = (await getInbox())[0];
    while ((!proposal?.review || proposal.review.status === "pending") && Date.now() < deadline) {
      await delay(15);
      proposal = (await getInbox())[0];
    }
    assert.equal(proposal?.review?.status, scenario === "forged" ? "unavailable" : "ready");
    if (scenario === "success") {
      assert.equal(proposal.review.recommendation, "revise");
      assert.deepEqual(proposal.review.citations, [{ claim: "端点验证成功", ref: proposal.evidenceRefs[0] }]);
      assert.match(proposal.review.suggestedContent, /# 本轮端点验收/);
    }
    if (revised) assert.equal(proposal.review.recommendation, "revise");
    assert.equal(proposal.decision, undefined);
    const before = await (await service.request(`/api/memory/items?projectId=${projectId}`)).json();
    assert.deepEqual(before.items, []);
    await service.close();
    if (autoAdmission) {
      config.memory.dreaming = { ...dreaming, model: "other-model", autoApproveProjectIds: ["test"], autoApproveRevised: revised };
      service = await launch(config);
      if (revised) {
        const auditDeadline = Date.now() + 4_000;
        while (Date.now() < auditDeadline) {
          const overview = await (await service.request("/api/memory/overview")).json();
          if (requests.includes("second review") && !overview.dreaming.running) break;
          await delay(25);
        }
        assert.deepEqual(requests, ["extract", "review", "second review"]);
        await service.close();
        config.memory.dreaming.model = "third-model";
        service = await launch(config);
      }
      const recent = async () => (await (await service.request("/api/memory/inbox")).json()).recentAutoAdmissions?.[0];
      const admissionDeadline = Date.now() + 4_000;
      let item = await recent();
      while (!item && Date.now() < admissionDeadline) {
        await delay(25);
        item = await recent();
      }
      assert.equal(item?.id, proposal.proposalId);
      assert.equal(item.trust, "tool_output");
      assert.equal(item.admittedModel, revised ? "other-model" : "fixture");
      assert.deepEqual(await getInbox(), []);
      const readFile = async () => (await (await service.request(`/api/memory/file?projectId=test&path=${encodeURIComponent(item.path)}`)).json());
      const file = await readFile();
      assert.deepEqual(requests, revised ? ["extract", "review", "second review"] : ["extract", "review"]);
      if (revised) {
        assert.equal(item.title, revisedTitle);
        assert.equal(item.reviewReason, revisedReason);
        assert.match(file.content, /admitted_model: other-model/u);
        assert.ok(file.content.includes(revisedBody));
        assert.ok(!file.content.includes("该任务完成了端点验证。"));
        return;
      }
      const edited = file.content.replace("kind: fact", "kind: decision").replace("端点测试", "端点测试纪要");
      const write = (expectedEtag, content, key, endorsement = false) => service.request("/api/memory/items", {
        path: item.path, expectedEtag, content, ...(endorsement ? { endorseAutoAdmission: true } : {}),
      }, key);
      assert.equal((await write(file.etag, edited, "edit-auto")).status, 200);
      const corrected = await readFile();
      assert.match(corrected.content, /trust: tool_output/u);
      assert.match(corrected.content, /admitted_by: auto_review/u);
      assert.match(corrected.content, /端点测试纪要/u);
      assert.equal((await recent()).kind, "decision");
      const attemptedElevation = corrected.content.replace("trust: tool_output", "trust: user_explicit")
        .replace(/^admitted_by:[^\n]*\n/mu, "");
      assert.equal((await write(corrected.etag, attemptedElevation, "ordinary-auto")).status, 200);
      const stillAutomatic = await readFile();
      assert.match(stillAutomatic.content, /trust: tool_output/u);
      assert.match(stillAutomatic.content, /admitted_by: auto_review/u);
      assert.equal((await write(stillAutomatic.etag, stillAutomatic.content, "endorse-auto", true)).status, 200);
      const endorsed = await readFile();
      assert.match(endorsed.content, /trust: user_explicit/u);
      assert.match(endorsed.content, /admitted_model: fixture/u);
      assert.doesNotMatch(endorsed.content, /admitted_by:/u);
      return;
    }
    service = await launch(config);
    assert.deepEqual((await getInbox())[0]?.review, proposal.review);
    const approved = await approve(proposal);
    assert.equal(approved.status, 200);
    assert.deepEqual(await getInbox(), []);
    assert.deepEqual(requests, ["extract", "review"]);
  } finally { reviewRelease.resolve(); await service.close(); }
});

test("共享记忆键的其他项目交付不会进入已启用项目的 Dreaming 审核请求", { timeout: 8_000 }, async t => {
  const config = await fixture(t);
  const cwd = config.projects[0].cwd;
  const otherCwd = join(cwd, "different-project");
  await mkdir(otherCwd);
  config.projects[0].memoryKey = "review-sharing";
  config.projects.push({ id: "other", name: "Other", cwd: otherCwd, memoryKey: "review-sharing" });
  let reviewed = false;
  const provider = await gatewayFixture(t, async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const evidence = JSON.parse(messages[1].content);
    if (!Array.isArray(evidence)) {
      reviewed = true;
      return gatewayJson(response, 500, {});
    }
    const row = evidence.find((item: { text: string }) => item.text.includes("未启用项目"));
    return gatewayJson(response, 200, { choices: [{ message: { content: JSON.stringify({
      proposals: row ? [{ projectKey: row.projectKey, evidenceRefs: [row.ref], kind: "fact",
        title: "只由未启用项目支持", body: "本项引用未启用项目的交付。" }] : [],
    }) } }] });
  });
  config.memory = { root: join(cwd, "memory"), dreaming: {
    enabled: true, provider: "openai-compatible" as const, idleMinutes: 0.001, baseUrl: provider + "/v1", model: "fixture", reviewProjectIds: ["test"],
  } };
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onPromptAttempt?.(options.cwd);
    return { text: "这是未启用项目的交付。" };
  } });
  try {
    const response = await service.request("/api/tasks", { projectId: "other", toolId: "one", instruction: "等待入箱" }, "unlisted-project-delivery");
    assert.equal(response.status, 201);
    await readState(service, (await response.json()).taskId, 0, "succeeded");
    const read = async () => (await (await service.request("/api/memory/inbox")).json()).items[0];
    const deadline = Date.now() + 4_000;
    let proposal = await read();
    while ((!proposal?.review || proposal.review.status === "pending") && Date.now() < deadline) {
      await delay(15);
      proposal = await read();
    }
    assert.equal(proposal?.review?.recommendation, "check");
    assert.equal(reviewed, false);
  } finally { await service.close(); }
});

test("记忆正文搜索返回轻量清单，既有大文件按需可读", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { root, readOnly: true };
  const file = "system/USER.md";
  const content = "# 写作公约\n\n" + "样本内容 ".repeat(25_000) + "\n最后一句独立标记。";
  assert.ok(Buffer.byteLength(content) > 256 * 1024);
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, file), content);
  const service = await launch(config);
  try {
    const result = await (await service.request("/api/memory/items?q=" + encodeURIComponent("最后一句独立标记"))).json();
    assert.deepEqual(result.items.map((item: { path: string }) => item.path), [file]);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 5_000);
    const response = await service.request("/api/memory/file?path=" + encodeURIComponent(file));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: file, content, etag: result.items[0].etag });
  } finally { await service.close(); }
});

test("ACP 审稿与交接均覆盖本轮授权的额外 Git 仓", async t => {
  const config = await fixture(t);
  const root = config.projects[0]!.cwd;
  const [cwd, shared] = [join(root, "main"), join(root, "shared")];
  const git = promisify(execFile);
  async function initRepo(directory: string, text: string) {
    await mkdir(directory);
    await writeFile(join(directory, "example.txt"), text);
    await git("git", ["init", "-q"], { cwd: directory });
    await git("git", ["add", "example.txt"], { cwd: directory });
    await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd: directory });
  }
  for (const directory of [cwd, shared]) await initRepo(directory, "基线\n");
  config.projects = [];
  const handshakeGate = join(root, "review-handshake-gate");
  const handshakeReady = join(root, "review-handshake-ready");
  const agent = String.raw`
    import { existsSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { createInterface } from "node:readline";
    import { setTimeout as wait } from "node:timers/promises";
    const [mode, gate, ready] = process.argv.slice(1);
    let directories;
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") {
        if (mode === "review" && existsSync(gate)) {
          writeFileSync(ready, "waiting");
          while (existsSync(gate)) await wait(10);
        }
        reply({ protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "fixture" },
          agentCapabilities: { sessionCapabilities: mode === "legacy-review" ? {} : { additionalDirectories: {} } } });
      }
      if (method === "session/new") {
        directories = params.additionalDirectories;
        reply({ sessionId: "fixture" });
      }
      if (method === "session/prompt") {
        const update = update => send({ method: "session/update", params: { sessionId: params.sessionId, update } });
        if (mode === "deliver") {
          const path = join(directories[0], "example.txt");
          writeFileSync(path, "额外仓的交付修改\n");
          update({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", status: "completed",
            content: [{ type: "diff", path, oldText: "基线\n", newText: "额外仓的交付修改\n" }] });
        } else if (mode === "review") {
          writeFileSync(join(directories[0], "example.txt"), "额外仓的审稿写入\n");
        } else if (directories?.length) {
          throw new Error("旧 Agent 收到了额外目录");
        }
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: mode === "deliver" ? "已交付" : "## 结论\n**PASS**" } });
        reply({ stopReason: "end_turn" });
      }
    }
  `;
  config.tools = [["codex", "deliver"], ["reviewer", "review"], ["legacy", "legacy-review"]].map(([id, mode]) => ({
    id, name: id, command: process.execPath, args: ["--input-type=module", "-e", agent, mode, handshakeGate, handshakeReady],
  }));
  const service = await launch(config);
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const origin = { origin: service.host };
    const registered = await service.request(projectRegistrations, { cwd, additionalDirectories: [shared] }, "register-review", origin);
    assert.equal(registered.status, 201);
    const { projectId } = await registered.json();
    const created = await service.request("/api/tasks", {
      projectId, toolId: "codex", instruction: "修改额外仓", collectDiffs: true,
    }, "multi-review", binding);
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const detailPath = `/api/tasks/${taskId}`;
    const delivered = await readState(service, taskId, 0, "succeeded");
    const file = delivered.deliveryEvidence.files[0];
    assert.match(file, /^@workspace\/shared-[a-f0-9]{12}\/example\.txt$/u);
    const handoff = await (await service.request(`${detailPath}/results/${delivered.result.resultId}/material-candidates`)).json();
    assert.deepEqual(handoff.candidates.map(candidate => candidate.path), [file]);
    const requestedReview = await service.request(`${detailPath}/assignments/${assignmentId}/review`,
      { toolId: "reviewer" }, "manual-review", binding);
    assert.equal(requestedReview.status, 201);
    const reviewed = await readState(service, taskId, 1, "succeeded");
    assert.equal(reviewed.review.worktreeMutated, true);
    assert.deepEqual(reviewed.review.mutatedFiles, [file]);
    const reviewContext = (id: string) => service.request(`${detailPath}/assignments/${id}/context`).then(response => response.json());
    const snapshot = await reviewContext(reviewed.assignmentId);
    assert.match(snapshot.compiledPrompt, /额外仓的交付修改/u);
    assert.equal(snapshot.compiledPrompt.includes(shared), false);
    const legacy = await service.request(`${detailPath}/assignments/${assignmentId}/review`, { toolId: "legacy" }, "old-review", binding);
    assert.equal(legacy.status, 201);
    const legacyReview = await readState(service, taskId, 2, "succeeded");
    const legacySnapshot = await reviewContext(legacyReview.assignmentId);
    assert.equal(legacySnapshot.compiledPrompt.includes(file), false);
    assert.doesNotMatch(legacySnapshot.compiledPrompt, /额外仓的交付修改|额外仓的审稿写入/u);
    await writeFile(handshakeGate, "hold");
    const queued = await service.request(`${detailPath}/assignments/${assignmentId}/review`, { toolId: "reviewer" }, "rebound-review", binding);
    assert.equal(queued.status, 201);
    for (let attempt = 0; attempt < 80; attempt++) {
      if (await stat(handshakeReady).catch(() => undefined)) break;
      await delay(20);
    }
    assert.ok(await stat(handshakeReady));
    const updatePath = `${projectRegistrations}/${projectId}`;
    assert.equal((await service.request(updatePath, { additionalDirectories: [] }, "remove-old-shared", origin)).status, 200);
    await rename(shared, join(root, "old-shared"));
    await initRepo(shared, "新目录\n");
    await writeFile(join(shared, "new-workspace-only.txt"), "新仓文件\n");
    assert.equal((await service.request(updatePath, { additionalDirectories: [shared] }, "bind-new-shared", origin)).status, 200);
    await rm(handshakeGate);
    const refused = await readState(service, taskId, 3, "failed");
    assert.match(refused.error, /审稿的工作目录已变化/u);
    assert.equal(refused.review.worktreeMutated, false);
    assert.deepEqual(refused.review.mutatedFiles ?? [], []);
    assert.equal(await readFile(join(shared, "example.txt"), "utf8"), "新目录\n");
  } finally {
    await rm(handshakeGate, { force: true });
    await service.close();
  }
});

test("手动独立审稿受理，审稿执行时原会话仍可续聊，冻结证据和裁决可回读", async t => {
  const config = await fixture(t);
  config.review = { defaultToolId: "one", fallbackToolId: "two", modelId: "first-model" };
  const cwd = config.projects[0].cwd;
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "example.txt"), "基线\n");
  await git("git", ["add", "example.txt"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd });
  // Exclude the changing test database from the worktree evidence.
  await mkdir(join(cwd, "db"));
  await writeFile(join(cwd, ".git/info/exclude"), "db/\n");
  config.databasePath = join(cwd, "db", "service.sqlite");
  const reviewStarted = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    if (options.prompt.includes("你是独立审稿官")) {
      assert.equal(tool.id, "two");
      assert.equal(options.settings?.modelId, "critic-model");
      assert.equal(options.resume, undefined);
      assert.equal(options.onApproval, undefined);
      reviewStarted.resolve();
      await releaseReview.promise;
      await writeFile(join(cwd, "example.txt"), "审稿期间改动\n");
      return { text: "## 结论\n**CONCERNS**（需补测试）", sessionId: "review-session" };
    }
    if (options.resume) {
      assert.equal(options.resume.sessionId, "original-session");
      return { text: "修订完毕", sessionId: "original-session" };
    }
    await writeFile(join(cwd, "example.txt"), "实际交付\n");
    return { text: "工具报告已交付", sessionId: "original-session" };
  } });
  t.after(async () => { releaseReview.resolve(); await service.close(); });
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.independentReview, true);
  assert.equal(bootstrap.reviewDefaults.fallbackToolId, "two");
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const input = { projectId: "test", toolId: "one", instruction: "改写示例" };
  const post = (path: string, value: object, key: string) => service.request(path, value, key, binding);
  assert.equal((await post("/api/tasks/reviewable", input, "removed-reviewable")).status, 404);
  const created = await post("/api/tasks", input, "deliver");
  assert.equal(created.status, 201);
  const { taskId, assignmentId } = await created.json();
  const detailPath = `/api/tasks/${taskId}`;
  const reviewPath = `${detailPath}/assignments/${assignmentId}/review`;
  const reviewOptions = { toolId: "two", modelId: "critic-model" };
  await readState(service, taskId, 0, "succeeded");
  const reviewRequest = await post(reviewPath, reviewOptions, "manual-review");
  assert.equal(reviewRequest.status, 201);
  const { assignmentId: reviewId } = await reviewRequest.json();
  await Promise.race([reviewStarted.promise, delay(4_000, undefined, { ref: false }).then(() => assert.fail("手动审稿未开始"))]);
  const snapshot = await (await service.request(`${detailPath}/assignments/${reviewId}/context`)).json();
  assert.equal(snapshot.manifest.mode, "review");
  assert.match(snapshot.compiledPrompt, /实际交付/);
  assert.match(snapshot.compiledPrompt, /工具报告已交付/);
  const continuation = await post(`${detailPath}/assignments`,
    { toolId: "one", instruction: "继续修订", resumeFromAssignmentId: assignmentId }, "continue-during-review");
  assert.equal(continuation.status, 201);
  assert.equal((await readState(service, taskId, 2, "succeeded")).result.text, "修订完毕");
  releaseReview.resolve();
  const reviewed = await readState(service, taskId, 1, "succeeded");
  assert.equal(reviewed.review.parsedVerdict, "CONCERNS");
  assert.equal(reviewed.review.worktreeMutated, true);
  assert.deepEqual(reviewed.review.mutatedFiles, ["example.txt"]);
  const reviewedPath = `${detailPath}/assignments/${reviewId}/verdict`;
  const verdict = { verdict: "review_dismissed", reasonTags: ["误判"], note: "已有覆盖" };
  const stored = await post(reviewedPath, verdict, "review-verdict");
  assert.equal(stored.status, 200);
  const receipt = await stored.json();
  assert.deepEqual(await (await post(reviewedPath, verdict, "review-verdict")).json(), receipt);
  assert.equal((await post(reviewedPath, { ...verdict, note: "冲突" }, "review-verdict")).status, 409);
  assert.deepEqual((await readState(service, taskId, 1, "succeeded")).verdict,
    { verdict: verdict.verdict, reasonTags: verdict.reasonTags, note: verdict.note, updatedAt: receipt.updatedAt });
  const originalVerdictPath = `${detailPath}/assignments/${assignmentId}/verdict`;
  const revised = { verdict: "revised", reasonTags: ["旧标签"], note: "旧理由" };
  assert.equal((await post(reviewedPath, revised, "request-revision")).status, 200);
  const savedReason = { verdict: "revised", reasonTags: ["新标签"], note: "新理由", reasonOnly: true };
  const savedResponse = await post(originalVerdictPath, savedReason, "save-revision-reason");
  assert.equal(savedResponse.status, 200);
  const savedReceipt = await savedResponse.json();
  const repeated = await post(reviewedPath, revised, "request-revision-again");
  assert.equal(repeated.status, 200);
  assert.deepEqual(await repeated.json(), { ...savedReceipt, reviewAssignmentId: reviewId });
  assert.deepEqual((await readState(service, taskId, 0, "succeeded")).verdict,
    { verdict: savedReason.verdict, reasonTags: savedReason.reasonTags, note: savedReason.note, updatedAt: savedReceipt.updatedAt });
  const accepted = { verdict: "accepted", reasonTags: ["已核对"], note: "接受理由" };
  const acceptedResponse = await post(originalVerdictPath, accepted, "accept-after-revision");
  assert.equal(acceptedResponse.status, 200);
  assert.deepEqual(await (await post(reviewedPath, revised, "request-revision-again")).json(),
    { ...savedReceipt, reviewAssignmentId: reviewId });
  assert.deepEqual((await readState(service, taskId, 0, "succeeded")).verdict,
    { ...accepted, updatedAt: (await acceptedResponse.json()).updatedAt });
  for (const [path, kind, index] of [
    [originalVerdictPath, "accepted", 0],
    [reviewedPath, "review_dismissed", 1],
  ] as const) {
    const reason = { verdict: kind, reasonTags: ["最新标签"], note: "最新理由", reasonOnly: true };
    const reasonResponse = await post(path, reason, `save-reason-${kind}`);
    assert.equal(reasonResponse.status, 200);
    const reasonReceipt = await reasonResponse.json();
    const stale = await post(path, { verdict: kind, reasonTags: ["旧标签"], note: "旧理由" }, `repeat-${kind}`);
    assert.equal(stale.status, 200);
    assert.deepEqual(await stale.json(), reasonReceipt);
    assert.deepEqual((await readState(service, taskId, index, "succeeded")).verdict,
      { verdict: kind, reasonTags: reason.reasonTags, note: reason.note, updatedAt: reasonReceipt.updatedAt });

    const clear = await post(path, { verdict: kind, reasonOnly: true }, `clear-reason-${kind}`);
    assert.equal(clear.status, 200);
    assert.deepEqual((await readState(service, taskId, index, "succeeded")).verdict,
      { verdict: kind, reasonTags: [], note: null, updatedAt: (await clear.json()).updatedAt });
  }
  assert.deepEqual(await (await post(reviewPath, reviewOptions, "manual-review")).json(), { taskId, assignmentId: reviewId });
  const unmounted = await post(`${detailPath}/assignments/${assignmentId}/review`,
    { context: { pinIds: ["explicit-rubric"] } }, "review-disabled-pin");
  assert.equal(unmounted.status, 422);
  assert.equal((await unmounted.json()).errorCode, "CONTEXT_PIN_INVALID");
});

test("审稿修订归因核对原派发、冻结引用范围、重放及紧凑读取", async t => {
  const config = await fixture(t);
  config.review = { fallbackToolId: "two" };
  config.memory = { enabled: true, root: join(dirname(config.databasePath), "memory"), readOnly: true };
  const reviewText = "## 结论\n**CONCERNS**\n修订甲😀乙";
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    const isReview = tool.id === "two";
    return { text: isReview ? reviewText : "原交付", sessionId: options.resume?.sessionId ?? (isReview ? "review-session" : "original") };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.reviewRevision, true);
  const post = (path: string, input: object, key: string) => service.request(path, input, key, {
    "x-windrose-expected-workstation": bootstrap.workstationUuid,
  });
  const create = async (key: string) => {
    const response = await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "执行" }, key);
    assert.equal(response.status, 201);
    return response.json();
  };
  const original = await create("original");
  const other = await create("other");
  const taskPath = `/api/tasks/${original.taskId}`;
  const target = taskPath + "/assignments/context";
  const origin = await readState(service, original.taskId, 0, "succeeded");
  await readState(service, other.taskId, 0, "succeeded");
  const reviewResponse = await post(taskPath + `/assignments/${original.assignmentId}/review`, { toolId: "two" }, "review");
  assert.equal(reviewResponse.status, 201);
  const review = await reviewResponse.json();
  const result = await readState(service, original.taskId, 1, "succeeded");
  const prefix = "请修订😀\n";
  const input = {
    toolId: "one", instruction: prefix + reviewText,
    resumeFromAssignmentId: original.assignmentId, revisionOfReviewId: review.assignmentId,
    revisionQuoteRange: { start: prefix.length, end: prefix.length + reviewText.length },
    context: { enabled: false },
  };
  const previewResponse = await post("/api/context/preview", { target, input }, "preview");
  assert.equal(previewResponse.status, 200);
  const preview = await previewResponse.json();
  const frozen = { ...input, context: { ...input.context, previewDigest: preview.previewDigest } };
  const accepted = await post(target, frozen, "first-revision");
  assert.equal(accepted.status, 201);
  const receipt = await accepted.json();
  assert.deepEqual(await (await post(target, frozen, "first-revision")).json(), receipt);
  const changedRange = { start: prefix.length + 1, end: prefix.length + reviewText.length };
  assert.equal((await post(target, { ...frozen, revisionQuoteRange: changedRange }, "first-revision")).status, 409);
  assert.equal((await post(target, { ...frozen, revisionQuoteRange: changedRange }, "changed-preview")).status, 409);
  assert.equal((await post("/api/context/preview", {
    target, input: { ...input, revisionOfReviewId: original.assignmentId },
  }, "not-review")).status, 400);
  const crossTask = await post(`/api/tasks/${other.taskId}/assignments/context`, {
    ...input, resumeFromAssignmentId: other.assignmentId,
  }, "other-task");
  assert.equal(crossTask.status, 400);
  assert.equal((await crossTask.json()).errorCode, "REVISION_SOURCE_INVALID");
  const edited = await post(target, { ...input, instruction: input.instruction.replace("甲", "丙") }, "edited");
  assert.equal(edited.status, 201);
  const handoff = await post(taskPath + "/assignments", {
    toolId: "one", instruction: "新会话修订", revisionOfReviewId: review.assignmentId, sourceResultId: result.result.resultId,
  }, "handoff");
  assert.equal(handoff.status, 201);
  assert.equal((await post(taskPath + "/assignments", {
    toolId: "one", instruction: "新会话修订", revisionOfReviewId: review.assignmentId, sourceResultId: origin.result.resultId,
  }, "wrong-handoff")).status, 400);
  for (const view of ["", "?view=compact"]) {
    const detail = await (await service.request(taskPath + view)).json();
    const revisions = detail.assignments.filter((item: any) => item.revisionOfReviewId === review.assignmentId);
    assert.equal(revisions.length, 3);
    assert.equal(revisions[0].assignmentId, receipt.assignmentId);
    assert.deepEqual(revisions.map((item: any) => item.revisionQuoteKind), ["full", "source", "full"]);
    assert.deepEqual(revisions[0].revisionQuoteRange, input.revisionQuoteRange);
    assert.equal(revisions[2].sourceResultId, result.result.resultId);
  }
});

test("工具配置的默认权限模式只补入未选模式的非审稿派发", async t => {
  const config = await fixture(t);
  config.review = { defaultToolId: "two" };
  config.tools = config.tools.map(tool => ({ ...tool, defaultMode: "auto" }));
  const cwd = config.projects[0].cwd;
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "example.txt"), "基线\n");
  await git("git", ["add", "example.txt"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "initial"], { cwd });
  await mkdir(join(cwd, "db"));
  await writeFile(join(cwd, ".git/info/exclude"), "db/\n");
  config.databasePath = join(cwd, "db", "service.sqlite");
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    return { text: JSON.stringify(options.settings?.sessionOptions ?? {}), sessionId: "mode-session" };
  } });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const post = (path: string, value: object, key: string) => service.request(path, value, key, binding);
  const created = await post("/api/tasks", { projectId: "test", toolId: "one", instruction: "默认模式" }, "default-mode");
  const { taskId, assignmentId } = await created.json();
  const first = await readState(service, taskId, 0, "succeeded");
  assert.equal(first.result.text, JSON.stringify({ mode: "auto" }));
  assert.equal(first.sessionOptions?.mode, undefined, "默认模式只用于执行，不写入派发记录");
  await post(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "显式模式",
    resumeFromAssignmentId: assignmentId, sessionOptions: { "fast-mode": "off", mode: "default" } }, "explicit-mode");
  const explicit = await readState(service, taskId, 1, "succeeded");
  assert.equal(explicit.result.text, JSON.stringify({ "fast-mode": "off", mode: "default" }));
  assert.equal(explicit.sessionOptions?.mode, "default");
  await post(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "续聊",
    resumeFromAssignmentId: assignmentId }, "resume-mode");
  assert.equal((await readState(service, taskId, 2, "succeeded")).result.text, JSON.stringify({ mode: "auto" }));
  const review = await post(`/api/tasks/${taskId}/assignments/${assignmentId}/review`, { toolId: "two" }, "review-mode");
  assert.equal(review.status, 201);
  assert.equal((await readState(service, taskId, 3, "succeeded")).result.text, JSON.stringify({}));
});

test("tools[].defaultMode 只接受已知工具的安全模式", async t => {
  const config = await fixture(t);
  const filename = join(config.projects[0].cwd, "windrose.local.json");
  const tool = { id: "antigravity", name: "Antigravity", command: process.execPath, args: [] };
  const write = (value: object) => writeFile(filename, JSON.stringify({ ...config, port: 4317, tools: [{ ...tool, ...value }] }));
  await write({ defaultMode: "auto" });
  assert.equal(loadConfig(filename).tools[0]!.defaultMode, "auto");
  await write({});
  assert.equal("defaultMode" in loadConfig(filename).tools[0]!, false);
  for (const [value, pattern] of [["plan", /不允许的模式/], ["bypassPermissions", /不允许的模式/], [1, /defaultMode/]] as const) {
    await write({ defaultMode: value });
    assert.throws(() => loadConfig(filename), pattern);
  }
  await write({ id: "custom", defaultMode: "auto" });
  assert.throws(() => loadConfig(filename), /只能用于/);
});

test("只配置兜底审稿工具时，界面默认选择与手动审稿省略工具一致", async t => {
  const config = await fixture(t);
  config.tools = [...config.tools, { id: "three", name: "Three", command: process.execPath, args: [] }];
  config.review = { fallbackToolId: "three", toolOverrides: { three: { modelId: "custom", reasoningEffort: "high" } } };
  const service = await launch(config, { execute: async (tool, options) => ({
    text: JSON.stringify([tool.id, options.settings?.modelId, options.settings?.reasoningEffort]),
  }) });
  t.after(() => service.close());
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  const { defaultReviewTool } = await import("../../web/src/review-client.js");
  assert.equal(defaultReviewTool(bootstrap.reviewDefaults, bootstrap.tools, "one"), "three");
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  const submitted = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "原派发" }, "original");
  assert.equal(submitted.status, 201);
  const { taskId, assignmentId } = await submitted.json();
  await readState(service, taskId, 0, "succeeded");
  const review = await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/review`, {}, "default-review", binding);
  assert.equal(review.status, 201);
  const completed = await readState(service, taskId, 1, "succeeded");
  assert.deepEqual(JSON.parse(completed.result.text), ["three", "custom", "high"]);
});

test("远端代理转发绑定的审稿和裁决并保留幂等键", async t => {
  const target = await launch(await fixture(t), { execute: async tool =>
    ({ text: tool.id === "two" ? "**PASS**（可采纳）" : "原始交付", sessionId: tool.id }) });
  t.after(() => target.close());
  const { workstationUuid } = await (await target.request("/api/bootstrap")).json();
  const forwarded: { path: string; key?: string }[] = [];
  const gateway = await gatewayFixture(t, async (request, response) => {
    const path = request.url!.slice("/w/pc".length);
    const key = request.headers["idempotency-key"] as string | undefined;
    forwarded.push({ path, key });
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const result = await fetch(target.host + path, { method: request.method, headers: {
      ...(request.method === "POST" ? { Origin: target.host, "Content-Type": "application/json" } : {}),
      ...(key ? { "Idempotency-Key": key } : {}),
      ...(request.headers["x-windrose-expected-workstation"] ?
        { "x-windrose-expected-workstation": String(request.headers["x-windrose-expected-workstation"]) } : {}),
    }, body: request.method === "POST" ? Buffer.concat(chunks) : undefined });
    gatewayJson(response, result.status, await result.json());
  });
  const { config } = await relayWorkspace(t, gateway);
  const local = await launch(config);
  t.after(() => local.close());
  const { headers } = await readWorkspaceBinding(local.host);
  const root = `/w/pc/api/workstations/${workstationUuid}/api`;
  const post = (path: string, value: object, key: string) =>
    local.request(root + path, value, key, { ...headers, Origin: local.host });
  const delivered = await post("/tasks",
    { projectId: "test", toolId: "one", instruction: "发布待审文本" }, "relay-review-source");
  assert.equal(delivered.status, 201);
  const { taskId, assignmentId } = await delivered.json();
  await readState(target, taskId, 0, "succeeded");
  const source = `/tasks/${taskId}/assignments/${assignmentId}`;
  const quickVerdict = await post(source + "/verdict", { verdict: "accepted" }, "relay-quick-verdict");
  assert.equal(quickVerdict.status, 409);
  assert.equal((await quickVerdict.json()).errorCode, "REVIEW_VERDICT_REQUIRED");
  const first = await post(source + "/review", { instruction: "核对准确性" }, "relay-review");
  assert.equal(first.status, 201);
  const review = await first.json();
  assert.deepEqual(await (await post(source + "/review", { instruction: "核对准确性" }, "relay-review")).json(), review);
  assert.equal((await readState(target, taskId, 1, "succeeded")).review.evidenceKind, "text_only");
  assert.equal((await post(source + "/verdict", { verdict: "accepted" }, "relay-verdict")).status, 200);
  assert.deepEqual(forwarded.slice(-3).map(item => item.key), ["relay-review", "relay-review", "relay-verdict"]);
  assert.deepEqual(forwarded.slice(-3).map(item => item.path.split("/").at(-1)), ["review", "review", "verdict"]);
});

test("手动审稿校验固定记忆，取证排除工作机凭据及其文件别名", async t => {
  const config = await fixture(t);
  const cwd = join(config.projects[0].cwd, "project");
  await mkdir(cwd);
  config.projects[0].cwd = cwd;
  const root = join(dirname(config.databasePath), "memory");
  await mkdir(join(root, "system"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "记忆红线：审稿结论应有证据。\n");
  config.memory = { root, readOnly: true };
  const credentialsFile = join(cwd, "credentials.json");
  config.remoteWorkstations = { origin: "https://workstation.example.test", credentialsFile };
  const git = promisify(execFile);
  await git("git", ["init", "-q"], { cwd });
  await git("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "initial"], { cwd });
  await writeFile(credentialsFile, "合成凭据测试标记\n", { mode: 0o600 });
  await link(credentialsFile, join(cwd, "alias.json"));
  await writeFile(join(cwd, "actual.txt"), "正常证据\n");

  const service = await launch(config, { execute: async () => ({ text: "已交付" }) });
  t.after(() => service.close());
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const binding = { "x-windrose-expected-workstation": workstationUuid };
  const result = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "测试审稿证据" },
    "private-review-source", binding);
  assert.equal(result.status, 201);
  const { taskId, assignmentId } = await result.json();
  await readState(service, taskId, 0, "succeeded");
  const path = `/api/tasks/${taskId}/assignments/${assignmentId}/review`;
  const invalid = await service.request(path, { context: { pinIds: ["missing-memory"] } }, "private-review", binding);
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json()).errorCode, "CONTEXT_PIN_INVALID");
  const valid = await service.request(path, {}, "private-review", binding);
  assert.equal(valid.status, 201);
  const reviewId = (await valid.json()).assignmentId;
  const frozen = await (await service.request(`/api/tasks/${taskId}/assignments/${reviewId}/context`)).json();
  assert.match(frozen.compiledPrompt, /正常证据/);
  assert.match(frozen.compiledPrompt, /记忆红线/);
  assert.doesNotMatch(frozen.compiledPrompt, /credentials\.json|alias\.json|合成凭据测试标记/);
});

test("交付后仍有后台进程时保存答复并占用会话，本机可保留后台进程释放会话", async t => {
  const config = await fixture(t);
  let calls = 0;
  const service = await launch(config, { execute: async () => {
    calls++;
    if (calls > 1) return { text: "后续结果", sessionId: "same" };
    const error = new UnconfirmedExitError("工具的后台进程仍在运行");
    error.delivered = { text: "交付结果", sessionId: "same" };
    throw error;
  } });
  t.after(() => service.close());
  const payload = { projectId: "test", toolId: "one", instruction: "启动开发服务", sessionId: "same" };
  const first = await (await service.request("/api/tasks", payload, "first")).json();
  const pending = await readState(service, first.taskId, 0, "needs_check");
  assert.equal(pending.result.text, "交付结果");
  assert.match(pending.error, /后台进程仍在运行/);
  const next = await (await service.request("/api/tasks", { ...payload, instruction: "继续" }, "next")).json();
  await readState(service, next.taskId, 0, "queued");
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const headers = { "x-windrose-expected-workstation": workstationUuid };
  const path = `/api/assignments/${first.assignmentId}/confirm-stopped`;
  const released = await service.request(path, { keepRunning: true, note: "保留开发服务" }, "keep", headers);
  assert.equal(released.status, 200);
  const settled = await readState(service, first.taskId, 0, "succeeded");
  assert.equal(settled.result.text, "交付结果");
  assert.equal(settled.error, null);
  await readState(service, next.taskId, 0, "succeeded");
});

test("未交付的待核对派发不能以保留后台进程的方式释放", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => { throw new UnconfirmedExitError("旧执行未知"); } });
  t.after(() => service.close());
  const task = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "旧执行" }, "old")).json();
  await readState(service, task.taskId, 0, "needs_check");
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const response = await service.request(`/api/assignments/${task.assignmentId}/confirm-stopped`,
    { keepRunning: true, note: "保留" }, "keep", { "x-windrose-expected-workstation": workstationUuid });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /只有已交付的派发/);
  await readState(service, task.taskId, 0, "needs_check");
});

test("多工具会话分叉：Claude 声明 sessionFork 后开放分叉且按工具分别校验能力", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "hermes", name: "Hermes", command: process.execPath, args: [] },
  ];
  let forkEnabled = true;
  const service = await launch(config, {
    readHandshake: async tool => ({
      agent: tool.id, version: "0.118.1", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true,
      sessionFork: tool.id === "claude" ? forkEnabled : false, imagePrompt: false,
    }),
    execute: async (tool, opts) => {
      if (opts.fork) {
        opts.fork.onRequest();
        opts.fork.onCreated(`${tool.id}-branch`);
        return { text: "分叉继续完成", sessionId: `${tool.id}-branch` };
      }
      if (opts.resume) throw new ToolFailure("恢复会话失败", false, "resuming_session");
      return { text: "首轮完成", sessionId: `${tool.id}-parent` };
    },
  });
  t.after(() => service.close());

  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "首轮",
  }, "c1")).json();
  await readState(service, first.taskId, 0, "succeeded");
  await service.request(`/api/tasks/${first.taskId}/assignments`, {
    toolId: "claude", instruction: "续聊失败", resumeFromAssignmentId: first.assignmentId,
  }, "c2");
  const failed = await readState(service, first.taskId, 1, "failed");
  assert.equal(failed.canFork, true);

  // Fork succeeds for Claude (no longer restricted to codex only).
  const forked = await service.request(`/api/tasks/${first.taskId}/assignments/fork`, {
    toolId: "claude", instruction: "分叉继续", forkFromAssignmentId: failed.assignmentId,
  }, "c3");
  assert.equal(forked.status, 201);
  const done = await readState(service, first.taskId, 2, "succeeded");
  assert.equal(done.result.text, "分叉继续完成");
  assert.equal(done.sessionId, "claude-branch");

  // When handshake lacks sessionFork, canFork is masked per tool.
  forkEnabled = false;
  const second = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "hermes", instruction: "hermes 首轮",
  }, "h1")).json();
  await readState(service, second.taskId, 0, "succeeded");
  const hermesResume = await service.request(`/api/tasks/${second.taskId}/assignments`, {
    toolId: "hermes", instruction: "hermes 失败", resumeFromAssignmentId: second.assignmentId,
  }, "h2");
  assert.equal(hermesResume.status, 201);
  const hermesFailed = await readState(service, second.taskId, 1, "failed");
  assert.equal(hermesFailed.canFork, undefined);
});

test("工具状态暴露 ACP 认证与额度摘要，且模式切换在 HTTP 边界拦截高危与 plan 模式", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "codex", name: "Codex", command: process.execPath, args: [] },
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "hermes", name: "Hermes", command: process.execPath, args: [] },
  ];
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => ({
      agent: "@agentclientprotocol/claude-agent-acp", version: "0.118.1", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
      sessionOptions: true, authStatus: true, quotaStatus: true, imagePrompt: true,
      ...(opts.includeAccountStatus ? {
        accountSections: [
          { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "未登录" }] },
          { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "Plan · 状态", value: "已用尽" }] },
        ],
        accountSummary: { authState: "unauthenticated" as const, quotaExhausted: true, quotaResetsAt: "2099-01-01T00:00:00.000Z" },
      } : {}),
    }),
    execute: async (_tool, opts) => ({ text: JSON.stringify(opts.settings?.sessionOptions ?? {}), sessionId: "m1" }),
  });
  t.after(() => service.close());

  const status = await (await service.request("/api/tools/claude/status?projectId=test")).json();
  assert.deepEqual(status.accountSummary, {
    authState: "unauthenticated", quotaExhausted: true, quotaResetsAt: "2099-01-01T00:00:00.000Z",
  });
  assert.ok(status.sections.some((s: { title: string }) => s.title === "ACP 认证状态"));
  assert.ok(status.sections.some((s: { title: string }) => s.title === "ACP 账户额度"));

  // Safe mode passes HTTP boundary; dangerous/plan modes are rejected with 400.
  const allowed = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "安全模式", sessionOptions: { mode: "workspace-write" },
  }, "mode-ok");
  assert.equal(allowed.status, 201);
  const settled = await readState(service, (await allowed.json()).taskId, 0, "succeeded");
  assert.equal(settled.result.text, JSON.stringify({ mode: "workspace-write" }));

  const allowedHermes = await service.request("/api/tasks", {
    projectId: "test", toolId: "hermes", instruction: "Hermes 安全模式", sessionOptions: { mode: "workspace_session" },
  }, "mode-hermes-ok");
  assert.equal(allowedHermes.status, 201);
  const settledHermes = await readState(service, (await allowedHermes.json()).taskId, 0, "succeeded");
  assert.equal(settledHermes.result.text, JSON.stringify({ mode: "workspace_session" }));

  for (const [toolId, badMode] of [
    ["codex", "agent-full-access"],
    ["codex", "plan"],
    ["claude", "bypassPermissions"],
    ["claude", "plan"],
    ["hermes", "bypassPermissions"],
    ["hermes", "plan"],
  ]) {
    const blocked = await service.request("/api/tasks", {
      projectId: "test", toolId, instruction: "拒绝", sessionOptions: { mode: badMode },
    }, `bad-${toolId}-${badMode}`);
    assert.equal(blocked.status, 400, `${toolId} should reject ${badMode} when approvals are disabled`);
  }
  const blockedCollabPlan = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "拒绝协作计划", sessionOptions: { collaboration_mode: "plan" },
  }, "bad-codex-collab-plan");
  assert.equal(blockedCollabPlan.status, 400);
});

test("自动会话标题不覆盖人工标题，思考/提示/压缩进入过程反馈而不混入正式正文", async t => {
  const config = await fixture(t);
  let emitTitle = "自动标题一";
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      opts.onThought?.("第一段思考");
      opts.onThought?.("第二段思考");
      opts.onNotice?.({ severity: "warning", title: "策略提示", description: "已降级" });
      opts.onCompaction?.({ compactionId: "cmp-1", status: "completed" });
      opts.onSessionInfo?.({ title: emitTitle });
      opts.onAvailableCommands?.([{ name: "compact", description: "压缩上下文" }]);
      opts.onVisibleText?.("正式正文");
      return { text: "正式正文", sessionId: "obs-session" };
    },
  });
  t.after(() => service.close());

  const created = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "开始",
  }, "obs-1")).json();
  const done = await readState(service, created.taskId, 0, "succeeded");
  assert.equal(done.result.text, "正式正文");
  assert.equal(done.processFeedback?.hasProcess, true);
  assert.equal(done.processFeedback?.parts, undefined);
  const doneParts = (await (await service.request(`/api/tasks/${created.taskId}/assignments/${created.assignmentId}/process-parts`)).json()).parts;
  assert.ok(doneParts.some((p: { type: string; data?: { text?: string } }) =>
    p.type === "data-thought" && p.data?.text === "第一段思考第二段思考"));
  assert.ok(doneParts.some((p: { type: string; data?: { title?: string } }) =>
    p.type === "data-notice" && p.data?.title === "策略提示"));
  assert.ok(doneParts.some((p: { type: string; data?: { status?: string } }) =>
    p.type === "data-compaction" && p.data?.status === "completed"));

  const detail = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(detail.title, "自动标题一");

  // Manual rename must not be overwritten by a subsequent auto title.
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  const renamed = await service.request(`/api/tasks/${created.taskId}/title`, {
    title: "人工标题", expectedTitle: "自动标题一",
  }, "obs-rename", { "x-windrose-expected-workstation": workstationUuid });
  assert.equal(renamed.status, 200);
  emitTitle = "自动标题二";
  await service.request(`/api/tasks/${created.taskId}/assignments`, {
    toolId: "one", instruction: "继续", resumeFromAssignmentId: created.assignmentId,
  }, "obs-2");
  await readState(service, created.taskId, 1, "succeeded");
  const after = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(after.title, "人工标题");

  // Cached availableCommands are exposed via /api/tool-options (not duplicated on live snapshots).
  const liveStatus = await eventSnapshot(service, created.taskId);
  assert.equal(liveStatus.live?.[0]?.availableCommands, undefined);
});

test("Claude 运行期观测的 quota/status_update 补充工具中心与任务阻塞卡片，且 HTTP 边界拦截 collaboration_mode=plan", async t => {
  const config = await fixture(t);
  config.tools = [
    { id: "claude", name: "Claude", command: process.execPath, args: [] },
    { id: "codex", name: "Codex", command: process.execPath, args: [] },
  ];
  let handshakes = 0;
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => {
      handshakes++;
      return {
        agent: "@agentclientprotocol/claude-agent-acp", version: "0.118.1", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
        sessionOptions: true, authStatus: true, quotaStatus: true, imagePrompt: true,
        ...(opts.includeAccountStatus ? {
          auth: { state: "authenticated" as const, accounts: [{ label: "Claude Max", active: true }] },
          quota: { pools: [] },
          accountSections: [
            { title: "ACP 账户额度", source: "ACP quota/status", state: "unavailable" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [] },
            { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "已认证" }] },
          ],
          accountSummary: { authState: "authenticated" as const },
        } : {}),
      };
    },
    execute: async (_tool, opts) => {
      opts.onQuotaStatusUpdate?.({
        pools: [{
          poolId: "claude", label: "Plan usage", state: "exhausted",
          meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-04-01T00:00:00.000Z" }],
        }],
      });
      throw new ToolFailure("工具执行失败（账户额度已用尽）");
    },
  });
  t.after(() => service.close());

  // HTTP boundary rejects unknown collaboration_mode while allowing plan in Phase 2.
  const badCollab = await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "非法协作", sessionOptions: { collaboration_mode: "bypass" },
  }, "collab-bad");
  assert.equal(badCollab.status, 400);

  // Before any live turn, Claude stateless quota/status has no pools -> unavailable, no false alarm.
  const initialStatus = await (await service.request("/api/tools/claude/status?projectId=test")).json();
  assert.equal(initialStatus.accountSummary?.quotaExhausted, undefined);

  // A live turn observes quota/status_update; both tool center and task blocker card reflect it without extra probes.
  const failed = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "触发限额",
  }, "claude-quota")).json();
  await readState(service, failed.taskId, 0, "failed");

  const handshakesBeforeTask = handshakes;
  const detail = await (await service.request(`/api/tasks/${failed.taskId}`)).json();
  assert.equal(handshakes, handshakesBeforeTask);
  assert.equal(detail.accountAlerts?.claude?.authState, "authenticated");
  assert.equal(detail.accountAlerts?.claude?.quotaExhausted, true);
  assert.equal(detail.accountAlerts?.claude?.quotaResetsAt, "2099-04-01T00:00:00.000Z");
  assert.equal(detail.accountAlerts?.claude?.quotaRemainingSummary, "5小时窗口剩余 0%");
  assert.ok(typeof detail.accountAlerts?.claude?.checkedAt === "string");

  await new Promise(resolve => setTimeout(resolve, 10));
  const updatedStatus = await (await service.request("/api/tools/claude/status?projectId=test&refresh=1")).json();
  assert.equal(updatedStatus.accountSummary?.quotaExhausted, true);
  assert.equal(updatedStatus.accountSummary?.quotaResetsAt, "2099-04-01T00:00:00.000Z");
  assert.equal(updatedStatus.accountSummary?.quotaCheckedAt, detail.accountAlerts?.claude?.quotaCheckedAt);
  assert.ok(typeof updatedStatus.accountSummary?.authCheckedAt === "string");
  assert.notEqual(updatedStatus.accountSummary?.authCheckedAt, updatedStatus.accountSummary?.quotaCheckedAt);
  const quotaSection = updatedStatus.sections.find((s: { title: string }) => s.title === "ACP 账户额度");
  assert.equal(quotaSection.state, "available");
  assert.match(quotaSection.source, /quota\/status_update/);
});

test("新观测的掉登录/耗尽与空池重置不被旧缓存握手覆盖", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  let phase = "exhaust";
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => ({
      agent: "@agentclientprotocol/codex-acp", version: "2.16.1", protocolVersion: 1, authMethods: 1,
      sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
      authStatus: true, quotaStatus: true, imagePrompt: true,
      ...(opts.includeAccountStatus ? {
        auth: { state: "authenticated" as const, accounts: [{ label: "ChatGPT Pro", active: true }] },
        quota: {
          pools: [{ poolId: "codex", state: "available" as const,
            meters: [{ meterId: "primary", label: "周窗口", usedPercent: 20, resetsAt: "2099-05-01T00:00:00.000Z" }] }],
        },
        accountSections: [
          { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "codex · 状态", value: "可用" }] },
          { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const,
            checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "登录状态", value: "已认证" }] },
        ],
        accountSummary: { authState: "authenticated" as const, quotaExhausted: false },
      } : {}),
    }),
    execute: async (_tool, opts) => {
      if (phase === "exhaust") {
        opts.onAuthStatusUpdate?.({ state: "unauthenticated", accounts: [] });
        opts.onQuotaStatusUpdate?.({
          pools: [{ poolId: "codex", state: "exhausted",
            meters: [{ meterId: "primary", label: "周窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-05-01T00:00:00.000Z" }] }],
        });
        throw new ToolFailure("需要身份认证");
      }
      opts.onAuthStatusUpdate?.({ state: "authenticated", accounts: [{ label: "ChatGPT Pro", active: true }] });
      opts.onQuotaStatusUpdate?.({ pools: [] });
      return { text: "recovered", sessionId: "s-ok" };
    },
  });
  t.after(() => service.close());

  // 1. Prime cached handshake with authenticated + available (valid for 60s).
  const initial = await (await service.request("/api/tools/codex/status?projectId=test")).json();
  assert.equal(initial.accountSummary?.authState, "authenticated");
  assert.equal(initial.accountSummary?.quotaExhausted, false);

  // 2. Newer runtime observation reports unauthenticated + exhausted -> MUST beat the older cached handshake!
  const first = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "失败",
  }, "stale-1")).json();
  await readState(service, first.taskId, 0, "failed");
  const detail = await (await service.request(`/api/tasks/${first.taskId}`)).json();
  assert.equal(detail.accountAlerts?.codex?.authState, "unauthenticated");
  assert.equal(detail.accountAlerts?.codex?.quotaExhausted, true);
  const statusBeforeClear = await eventSnapshot(service, first.taskId);
  assert.equal(statusBeforeClear.accountAlerts?.codex?.authState, "unauthenticated");
  assert.equal(statusBeforeClear.accountAlerts?.codex?.quotaExhausted, true);

  // 3. Newer runtime empty-pool quota/status_update clears the exhausted alert, and events reflect it without version change.
  phase = "clear";
  const second = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "恢复",
  }, "stale-2")).json();
  await readState(service, second.taskId, 0, "succeeded");
  const statusAfterClear = await eventSnapshot(service, first.taskId);
  assert.equal(statusAfterClear.version, statusBeforeClear.version);
  assert.equal(statusAfterClear.accountAlerts, undefined);
  const afterClear = await (await service.request(`/api/tasks/${first.taskId}`)).json();
  assert.equal(afterClear.accountAlerts?.codex, undefined);
});

test("握手进行期间到达的运行期 quota/status_update 不被后返回的旧握手覆盖", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  let releaseHandshake!: () => void;
  const handshakeGate = new Promise<void>(resolve => { releaseHandshake = resolve; });
  let handshakeStarted!: () => void;
  const startedGate = new Promise<void>(resolve => { handshakeStarted = resolve; });
  const service = await launch(config, {
    readHandshake: async (_tool, opts) => {
      if (opts.includeAccountStatus) {
        handshakeStarted();
        await handshakeGate;
      }
      return {
        agent: "@agentclientprotocol/codex-acp", version: "2.16.1", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true,
        authStatus: true, quotaStatus: true, imagePrompt: true,
        ...(opts.includeAccountStatus ? {
          auth: { state: "authenticated" as const, accounts: [{ label: "ChatGPT Pro", active: true }] },
          quota: {
            pools: [{ poolId: "codex", state: "available" as const,
              meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 10, resetsAt: "2099-05-01T00:00:00.000Z" }] }],
          },
          accountSections: [
            { title: "ACP 账户额度", source: "ACP quota/status", state: "available" as const,
              checkedAt: "2026-12-19T00:00:00.000Z", metrics: [{ label: "codex · 状态", value: "可用" }] },
          ],
          accountSummary: { authState: "authenticated" as const, quotaExhausted: false },
        } : {}),
      };
    },
    execute: async (_tool, opts) => {
      opts.onQuotaStatusUpdate?.({
        pools: [{ poolId: "codex", state: "exhausted",
          meters: [{ meterId: "5h", label: "5小时窗口", usedPercent: 100, status: "exceeded", resetsAt: "2099-05-01T00:00:00.000Z" }] }],
      });
      throw new ToolFailure("额度用尽");
    },
  });
  t.after(() => service.close());

  // Start status handshake (captures earlier probeStartedSeq) and hold it in flight.
  const slowHandshake = service.request("/api/tools/codex/status?projectId=test&refresh=1");
  await startedGate;
  // While the handshake is in flight, a live turn observes quota exhausted.
  const failed = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "触发耗尽",
  }, "race-1")).json();
  await readState(service, failed.taskId, 0, "failed");
  // Now let the earlier handshake complete; its older "available" quota must NOT overwrite the newer exhausted observation.
  releaseHandshake();
  const status = await (await slowHandshake).json();
  assert.equal(status.accountSummary?.quotaExhausted, true);
  const taskStatus = await eventSnapshot(service, failed.taskId);
  assert.equal(taskStatus.accountAlerts?.codex?.quotaExhausted, true);
});

test("Phase 2：运行中 Steer 严格按 outcome 分流，处理 injected、promptRequired 串行补发、停止竞态与结果未知", async t => {
  const config = await fixture(t);
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, args: [] }];
  const firstRelease = Promise.withResolvers<void>();
  const steerStarted = Promise.withResolvers<void>();
  let mode: "injected" | "promptRequired" | "promptRequiredDuringStop" | "unknown" = "injected";
  const prompts: string[] = [];
  let injectedSteerCalls = 0;
  let unknownSteerCalls = 0;
  const steerGate = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      prompts.push(opts.prompt);
      opts.workspace.bindSession(opts.workspace.cwd, []);
      if (prompts.length === 1) {
        opts.onSession?.("steer-s1");
        opts.onReady?.();
        opts.onTurnHandle?.({
          sessionId: "steer-s1",
          steeringSupported: true,
          async steer(text) {
            if (mode === "injected") {
              injectedSteerCalls++;
              return { outcome: "injected" };
            }
            if (mode === "promptRequired") return { outcome: "promptRequired", reason: "noRunningTurn" };
            if (mode === "promptRequiredDuringStop") {
              steerStarted.resolve();
              await steerGate.promise;
              return { outcome: "promptRequired", reason: "noRunningTurn" };
            }
            unknownSteerCalls++;
            await delay(30);
            return { outcome: "unknown", message: "timeout" };
          },
        });
        await Promise.race([firstRelease.promise, delay(5000, undefined, { signal: opts.signal, ref: false })]);
        opts.onTurnHandle?.(undefined);
        if (opts.signal?.aborted) throw new ToolAbortError("工具执行已中止");
        return { text: "turn-1", sessionId: "steer-s1" };
      }
      return { text: `follow:${opts.prompt}`, sessionId: "steer-s1" };
    },
  });
  t.after(() => service.close());

  const created = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "codex", instruction: "初始任务",
  }, "steer-task-1")).json();
  await readState(service, created.taskId, 0, "running");

  // 1. injected (including Claude deferred injected during pending approval): 200, recorded in live parts, NO new assignment.
  const injected = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "改成用 vitest" }, "steer-inj-1");
  assert.equal(injected.status, 200);
  assert.equal((await injected.json()).outcome, "injected");
  // Idempotent replay does not re-send.
  const replay = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "改成用 vitest" }, "steer-inj-1");
  assert.equal(replay.status, 200);
  assert.equal((await (await service.request(`/api/tasks/${created.taskId}`)).json()).assignments.length, 1);

  // 1b. Long injected steer records truncation flag on data-steer.
  const longText = "x".repeat(2500);
  const injectedLong = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: longText }, "steer-inj-long");
  assert.equal(injectedLong.status, 200);

  // 1c. SQLite write lock causes receipt save failure (503) AFTER handle.steer succeeded -> retry with same key MUST NOT call handle.steer twice!
  const beforeLockCalls = injectedSteerCalls;
  const locker = new DatabaseSync(config.databasePath);
  locker.exec("BEGIN IMMEDIATE");
  let lockAttemptStatus = 0;
  try {
    const lockedRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "锁冲突重试一次" }, "steer-lock-1");
    lockAttemptStatus = lockedRes.status;
  } finally {
    locker.exec("ROLLBACK");
    locker.close();
  }
  assert.equal(lockAttemptStatus, 503);
  assert.equal(injectedSteerCalls, beforeLockCalls + 1);
  // 65 subsequent persisted steers MUST NOT evict the unpersisted steer-lock-1 outcome!
  for (let i = 0; i < 65; i++) {
    const ok = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: `正常纠偏-${i}` }, `steer-ok-${i}`);
    assert.equal(ok.status, 200);
  }
  assert.equal(injectedSteerCalls, beforeLockCalls + 1 + 65);
  const afterLockRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "锁冲突重试一次" }, "steer-lock-1");
  assert.equal(afterLockRes.status, 200);
  assert.equal((await afterLockRes.json()).outcome, "injected");
  assert.equal(injectedSteerCalls, beforeLockCalls + 1 + 65);

  // 2. unknown outcome: 503 STEER_OUTCOME_UNKNOWN, NO fallback queued, AND concurrent/retried same key MUST NOT execute steer twice!
  mode = "unknown";
  const [unknownA, unknownB] = await Promise.all([
    service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1"),
    service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1"),
  ]);
  assert.equal(unknownA.status, 503);
  assert.equal(unknownB.status, 503);
  assert.equal((await unknownA.json()).errorCode, "STEER_OUTCOME_UNKNOWN");
  assert.equal((await unknownB.json()).errorCode, "STEER_OUTCOME_UNKNOWN");
  assert.equal(unknownSteerCalls, 1);
  const unknownRetry = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "未知结果" }, "steer-unk-1");
  assert.equal(unknownRetry.status, 503);
  assert.equal(unknownSteerCalls, 1);
  assert.equal((await (await service.request(`/api/tasks/${created.taskId}`)).json()).assignments.length, 1);

  // 3. promptRequired: queues follow-up that waits for turn 1 to finish before running on steer-s1.
  mode = "promptRequired";
  const queuedRes = await service.request(`/api/assignments/${created.assignmentId}/steer`, { instruction: "下一轮再做" }, "steer-q-1");
  assert.equal(queuedRes.status, 202);
  const queuedBody = await queuedRes.json();
  assert.equal(queuedBody.outcome, "queued");
  // Still queued while turn 1 is running!
  await delay(50);
  const whileRunning = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(whileRunning.assignments[1].state, "queued");
  // Release turn 1 -> turn 2 runs serially on the same session.
  firstRelease.resolve();
  const secondSettled = await readState(service, created.taskId, 1, "succeeded");
  assert.equal(secondSettled.result.text, "follow:下一轮再做");
  const detailAfter = await (await service.request(`/api/tasks/${created.taskId}`)).json();
  assert.equal(detailAfter.assignments[0].processFeedback?.hasProcess, true);
  const steerParts = (await (await service.request(`/api/tasks/${created.taskId}/assignments/${created.assignmentId}/process-parts`)).json()).parts;
  assert.ok(steerParts.some((p: { type: string; data?: { text?: string } }) =>
    p.type === "data-steer" && p.data?.text === "改成用 vitest"));
  assert.ok(steerParts.some((p: { type: string; data?: { text?: string; truncated?: boolean } }) =>
    p.type === "data-steer" && p.data?.text?.length === 2000 && p.data?.truncated === true));

  // 4. Stop race: stop requested while _session/steering is in flight returning promptRequired MUST NOT enqueue a fallback!
  const stopRelease = Promise.withResolvers<void>();
  const service2 = await launch(await fixture(t), {
    execute: async (_tool, opts) => {
      opts.onSession?.("steer-s2");
      opts.onReady?.();
      opts.onTurnHandle?.({
        sessionId: "steer-s2",
        steeringSupported: true,
        async steer() {
          steerStarted.resolve();
          await steerGate.promise;
          return { outcome: "promptRequired", reason: "noRunningTurn" };
        },
      });
      await Promise.race([stopRelease.promise, delay(5000, undefined, { signal: opts.signal, ref: false })]);
      opts.onTurnHandle?.(undefined);
      throw new ToolAbortError("工具执行已中止");
    },
  });
  t.after(() => service2.close());
  const task2 = await (await service2.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "将被停止",
  }, "steer-stop-task")).json();
  await readState(service2, task2.taskId, 0, "running");
  mode = "promptRequiredDuringStop";
  const steerPromise = service2.request(`/api/assignments/${task2.assignmentId}/steer`, { instruction: "不要复活" }, "steer-stop-1");
  await steerStarted.promise;
  const stopRes = await service2.request(`/api/assignments/${task2.assignmentId}/stop`, {}, "stop-it");
  assert.equal(stopRes.status, 202);
  steerGate.resolve();
  const racedSteer = await steerPromise;
  assert.equal(racedSteer.status, 409);
  assert.equal((await racedSteer.json()).errorCode, "ASSIGNMENT_STOPPING");
  await readState(service2, task2.taskId, 0, "interrupted");
  assert.equal((await (await service2.request(`/api/tasks/${task2.taskId}`)).json()).assignments.length, 1);
});

test("Phase 2：审批绑定具体 optionId 拦截越权选项，且表单 elicitation 校验并回传内容", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "s".repeat(64);
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.tools = [{ id: "claude", name: "Claude", command: process.execPath, args: [] }];
  await remote.close();
  const decisions: unknown[] = [];
  const elicitations: unknown[] = [];
  const service = await launch(config, {
    remoteTls: tls,
    proxySecret,
    execute: async (_tool, opts) => {
      opts.onSession?.("cl-s1");
      opts.onReady?.();
      const decision = await opts.onApproval!({
        kind: "plan",
        title: "Exit plan mode?",
        plan: "1. Update module",
        options: [
          { optionId: "exit-plan-accept-edits", name: "Auto-accept edits", kind: "allow_always", scope: "plan_accept_edits", elevated: true },
          { optionId: "exit-plan-default", name: "Manual", kind: "allow_once", scope: "plan_default" },
          { optionId: "reject", name: "Keep planning", kind: "reject_once", scope: "reject" },
        ],
      }, opts.signal!);
      decisions.push(decision);
      const formReply = await opts.onElicitation!({
        message: "选择发布环境",
        fields: [
          { name: "env", type: "string", required: true, options: [{ value: "staging", label: "预发" }] },
          { name: "retries", type: "integer", required: false, minimum: 1, maximum: 5 },
        ],
      }, opts.signal!);
      elicitations.push(formReply);
      return { text: "plan-and-form-done", sessionId: "cl-s1" };
    },
  });
  t.after(() => service.close());
  const secured = remoteRequests(remote.port, tls.cert);
  const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const remoteReq = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);

  const createdRes = await remoteReq("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "先规划后提问", sessionOptions: { mode: "plan" },
  }, "phase2-perm-form");
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  // Wait for pending approval on remote events.
  let approvalReqId = "";
  for (let i = 0; i < 40; i++) {
    const st = await remoteEventSnapshot(remote.port, tls.cert, created.taskId, authenticated);
    if (st.liveAssignments?.[0]?.approval?.requestId) {
      approvalReqId = st.liveAssignments[0].approval.requestId;
      break;
    }
    await delay(25);
  }
  assert.ok(approvalReqId);
  // Forbidden bypass optionId is rejected with 400 and does NOT settle the approval.
  const forbidden = await remoteReq(`/api/assignments/${created.assignmentId}/approvals/${approvalReqId}`, {
    decision: "select", optionId: "exit-plan-bypass",
  }, "perm-bad");
  assert.equal(forbidden.status, 400);
  assert.equal((await forbidden.json()).errorCode, "TOOL_APPROVAL_OPTION_FORBIDDEN");
  // Allowed optionId succeeds and passes exact optionId.
  const accepted = await remoteReq(`/api/assignments/${created.assignmentId}/approvals/${approvalReqId}`, {
    decision: "select", optionId: "exit-plan-accept-edits",
  }, "perm-ok");
  assert.equal(accepted.status, 202);

  // Wait for pending elicitation on local events.
  let elicitReqId = "";
  for (let i = 0; i < 40; i++) {
    const st = await eventSnapshot(service, created.taskId);
    if (st.liveAssignments?.[0]?.elicitation?.requestId) {
      elicitReqId = st.liveAssignments[0].elicitation.requestId;
      break;
    }
    await delay(25);
  }
  assert.ok(elicitReqId);
  // Invalid content (unknown field / missing required) rejected with 400.
  const badForm = await service.request(`/api/assignments/${created.assignmentId}/elicitations/${elicitReqId}`, {
    action: "accept", content: { extra: "nope" },
  }, "form-bad");
  assert.equal(badForm.status, 400);
  const goodForm = await service.request(`/api/assignments/${created.assignmentId}/elicitations/${elicitReqId}`, {
    action: "accept", content: { env: "staging", retries: 2 },
  }, "form-ok");
  assert.equal(goodForm.status, 202);

  const final = await readState(service, created.taskId, 0, "succeeded");
  assert.equal(final.result.text, "plan-and-form-done");
  assert.deepEqual(decisions, [{ outcome: "selected", optionId: "exit-plan-accept-edits" }]);
  assert.deepEqual(elicitations, [{ action: "accept", content: { env: "staging", retries: 2 } }]);
});

test("Phase 2：基于 cursor_update 的定点分叉按游标对应历史轮次建立记忆继承截止点，不漏注游标之后的 delta 记忆", async t => {
  const config = await fixture(t);
  const root = join(dirname(config.databasePath), "memory");
  config.memory = { enabled: true, readOnly: true, root };
  await mkdir(join(root, "system"), { recursive: true });
  await mkdir(join(root, "intentions"), { recursive: true });
  await writeFile(join(root, "system", "USER.md"), "关于 alpha 协议的关键约束 ALPHA_TOKEN_111\n");
  await writeFile(join(root, "intentions", "active.yaml"),
    "- id: beta-rule\n  intent: 关于 beta 模块的关键约束 BETA_TOKEN_222\n  scope: global\n  status: active\n  trigger: {type: project_open}\n");
  config.tools = [{ id: "claude", name: "Claude", command: process.execPath, args: [] }];
  const prompts: string[] = [];
  const forkCursors: (string | undefined)[] = [];
  let branchCount = 0;
  let handshakeCalls = 0;
  let failNextCursorFork = false;
  const parallelRelease = Promise.withResolvers<void>();
  const service = await launch(config, {
    readHandshake: async () => {
      handshakeCalls++;
      return {
        agent: "@agentclientprotocol/claude-agent-acp", version: "0.118.1", protocolVersion: 1, authMethods: 1,
        sessionList: true, sessionResume: true, sessionClose: true, sessionFork: true, imagePrompt: true,
      };
    },
    execute: async (_tool, opts) => {
      if (opts.prompt.includes("并行干扰任务")) {
        opts.onReady?.();
        await parallelRelease.promise;
        return { text: "parallel-done", sessionId: "parallel-s" };
      }
      if (opts.fork && failNextCursorFork) {
        failNextCursorFork = false;
        throw new ToolFailure("首次定点分叉前连接失败", false, "starting");
      }
      opts.onPromptAttempt?.();
      prompts.push(opts.prompt);
      if (opts.fork) {
        forkCursors.push(opts.resume?.cursorId);
        const branchId = `branch-from-turn1-${++branchCount}`;
        opts.fork.onRequest();
        opts.fork.onCreated(branchId);
        return { text: `branch-${branchCount}-ok`, sessionId: branchId, cursor: { cursorId: `after:b${branchCount}`, position: "after" } };
      }
      if (!opts.resume) {
        return { text: "turn1-ok", sessionId: "parent-s", cursor: { cursorId: "after:t1", position: "after" } };
      }
      if (opts.resume.sessionId === "parent-s") {
        return { text: "turn2-ok", sessionId: "parent-s", cursor: { cursorId: "after:t2", position: "after" } };
      }
      return { text: "branch-follow-ok", sessionId: opts.resume.sessionId };
    },
  });
  t.after(() => service.close());

  const items = (await (await service.request("/api/memory/items")).json()).items as { id: string; path: string }[];
  const alphaId = items.find(item => item.path === "system/USER.md")?.id;
  const betaId = items.find(item => item.id === "beta-rule")?.id;
  assert.ok(alphaId && betaId);

  // Start an independent parallel task BEFORE Turn 1 (lower assignments.rowid), then let it finish AFTER Turn 2 (higher results.rowid)!
  const parallel = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "claude", instruction: "并行干扰任务",
  }, "cf-parallel")).json();
  await readState(service, parallel.taskId, 0, "running");

  // Turn 1: injects ONLY alphaId (exclude betaId), records cursor after:t1.
  const t1 = await (await service.request("/api/tasks/context", {
    projectId: "test", toolId: "claude", instruction: "第一轮只看 alpha",
    context: { pinIds: [alphaId], excludeIds: [betaId] },
  }, "cf-t1")).json();
  await readState(service, t1.taskId, 0, "succeeded");
  assert.ok(prompts[0].includes("ALPHA_TOKEN_111"));
  assert.ok(!prompts[0].includes("BETA_TOKEN_222"));

  // Turn 2 on parent-s: injects betaId AFTER after:t1.
  const t2 = await (await service.request(`/api/tasks/${t1.taskId}/assignments/context`, {
    toolId: "claude", instruction: "第二轮引入 beta", resumeFromAssignmentId: t1.assignmentId,
    context: { pinIds: [betaId] },
  }, "cf-t2")).json();
  await readState(service, t1.taskId, 1, "succeeded");
  assert.ok(prompts[1].includes("BETA_TOKEN_222"));

  // Now finish the earlier-started parallel task AFTER Turn 2 so its results.rowid > Turn 2's results.rowid!
  parallelRelease.resolve();
  await readState(service, parallel.taskId, 0, "succeeded");

  // Verify task detail exposes cursorId and canCursorFork on Turn 1 WITHOUT triggering any cold handshake!
  const detail = await (await service.request(`/api/tasks/${t1.taskId}`)).json();
  assert.equal(detail.assignments[0].cursorId, "after:t1");
  assert.equal(detail.assignments[0].canCursorFork, true);
  assert.equal(handshakeCalls, 0);

  // Fork 1 from Turn 1's earlier cursor (after:t1) asking for betaId -> MUST inject BETA_TOKEN_222 (NOT treat Turn 2's beta as seen),
  // while alphaId from Turn 1 IS inherited and deduplicated!
  const forked = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "从第一轮分叉后处理 beta",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { pinIds: [alphaId, betaId] },
  }, "cf-fork")).json();
  assert.ok(forked.assignmentId);
  await readState(service, t1.taskId, 2, "succeeded");
  assert.deepEqual(forkCursors, ["after:t1"]);
  assert.ok(prompts[2].includes("BETA_TOKEN_222"), "首次定点分叉不得将游标后轮次的记忆B误判为已见过");
  assert.ok(!prompts[2].includes("ALPHA_TOKEN_111"), "首次定点分叉应正确继承游标前轮次的记忆A");

  // Fork 2 from Turn 1 WITHOUT betaId, then resume branch asking for betaId -> STILL injects BETA_TOKEN_222!
  const forked2 = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "先整理一下目录结构",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { excludeIds: [betaId] },
  }, "cf-fork-2")).json();
  await readState(service, t1.taskId, 3, "succeeded");
  const branchFollowUp = await (await service.request(`/api/tasks/${t1.taskId}/assignments/context`, {
    toolId: "claude", instruction: "现在检查 beta 模块约束",
    resumeFromAssignmentId: forked2.assignmentId, context: { pinIds: [betaId] },
  }, "cf-fork-2-next")).json();
  await readState(service, t1.taskId, 4, "succeeded");
  assert.ok(prompts[4].includes("BETA_TOKEN_222"), "新分支后续轮次也不得把父会话游标后的记忆B误判为已继承");
  assert.ok(branchFollowUp.assignmentId);

  // Fork 3 fails before session/fork, then retries via forkRecovery WITHOUT passing cursorId -> MUST preserve cursorId & memory cutoff!
  failNextCursorFork = true;
  const failedFork = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "失败后重试定点分叉",
    forkFromAssignmentId: t1.assignmentId, cursorId: "after:t1", context: { pinIds: [alphaId, betaId] },
  }, "cf-fork-fail")).json();
  await readState(service, t1.taskId, 5, "failed");
  const retriedFork = await (await service.request(`/api/tasks/${t1.taskId}/assignments/fork/context`, {
    toolId: "claude", instruction: "重试定点分叉处理 beta",
    forkFromAssignmentId: failedFork.assignmentId, context: { pinIds: [alphaId, betaId] },
  }, "cf-fork-retry")).json();
  assert.ok(retriedFork.assignmentId);
  await readState(service, t1.taskId, 6, "succeeded");
  assert.deepEqual(forkCursors, ["after:t1", "after:t1", "after:t1"]);
  assert.ok(prompts[5].includes("BETA_TOKEN_222"), "定点分叉失败重试后仍不得把游标后的记忆B误判为已见过");
  assert.ok(!prompts[5].includes("ALPHA_TOKEN_111"), "定点分叉失败重试后仍应继承游标前轮次的记忆A");
});

test("ACP v2 优雅停止等待请求级取消期间，总览和审批接口均不再受理原审批", { timeout: 15_000 }, async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "approval-stop-fixture-secret";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.remoteToolApprovals = true;
  config.codexGracefulStop = true;
  const gate = join(config.projects[0].cwd, "cancel-gate");
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, acpVersion: 2,
    args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    import { existsSync } from "node:fs";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const notify = (method, params) => send({ method, params });
    const update = update => notify("session/update", { sessionId: "s", update });
    const state = (state, stopReason) => update({ sessionUpdate: "state_update", state, stopReason });
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 2,
        info: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" }, capabilities: { session: {} } });
      else if (method === "session/new") { reply({ sessionId: "s" }); state("idle"); }
      else if (method === "session/prompt") {
        state("running");
        update({ sessionUpdate: "user_message", messageId: "u", content: params.prompt });
        reply({ messageId: "u" });
        state("requires_action");
        send({ id: "approval", method: "session/request_permission", params: {
          sessionId: "s", title: "运行 pwd", subject: { type: "tool_call", toolCall: {
            toolCallId: "call", kind: "execute", status: "pending", rawInput: { command: "pwd", cwd: process.cwd() }
          } }, options: [{ optionId: "allow_once", name: "允许本次", kind: "allow_once" }]
        } });
      } else if (method === "session/cancel") {
        const timer = setInterval(() => {
          if (!existsSync(process.argv[1])) return;
          clearInterval(timer);
          notify("$/cancel_request", { requestId: "approval" });
          state("idle", "cancelled");
        }, 10);
      } else if (id !== undefined && method) reply({});
    }
  `, gate] }];
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret });
  try {
    const secured = remoteRequests(remote.port, tls.cert);
    const authenticated = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
    const remoteCall = (path: string, body?: object, key?: string) => secured(path, body, key, authenticated);
    const created = await remoteCall("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "启动受控任务",
    }, "approval-stop-start");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    let approval;
    for (let i = 0; i < 150; i++) {
      approval = (await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated)).liveAssignments[0]?.approval;
      if (approval) break;
      await delay(20);
    }
    assert.ok(approval);
    assert.equal((await (await remoteCall("/api/overview")).json()).pendingApprovals[0].requestId, approval.requestId);
    assert.equal((await remoteCall(`/api/assignments/${assignmentId}/stop`, {}, "approval-stop-intent")).status, 202);
    const stopping = (await remoteEventSnapshot(remote.port, tls.cert, taskId, authenticated)).liveAssignments[0];
    assert.equal(stopping.stopRequested, true);
    assert.equal(stopping.approval, undefined);
    assert.equal(stopping.approvalPending, undefined);
    assert.deepEqual((await (await remoteCall("/api/overview")).json()).pendingApprovals, []);
    assert.equal((await remoteCall(`/api/assignments/${assignmentId}/approvals/${approval.requestId}`, {
      decision: "allow",
    }, "approval-stop-rejected")).status, 409);
    await writeFile(gate, "");
    await readState(service, taskId, 0, "interrupted");
  } finally {
    await writeFile(gate, "");
    await service.close();
  }
});

test("ACP v2 插入前优雅停止不保存拒绝回执，执行错误保留插入证据和失败阶段", async t => {
  const config = await fixture(t);
  config.timeoutMs = 5000;
  config.codexGracefulStop = true;
  config.tools = [{ id: "codex", name: "Codex", command: process.execPath, acpVersion: "auto",
    args: ["--input-type=module", "-e", `
    import { createInterface } from "node:readline";
    const send = value => console.log(JSON.stringify({ jsonrpc: "2.0", ...value }));
    const sessionId = crypto.randomUUID();
    const update = update => send({ method: "session/update", params: { sessionId, update } });
    let promptId;
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      if (method === "initialize") reply({ protocolVersion: 2,
        info: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" }, capabilities: { session: {} } });
      else if (method === "session/new") { reply({ sessionId }); update({ sessionUpdate: "state_update", state: "idle" }); }
      else if (method === "session/prompt") {
        promptId = id;
        if (params.prompt.some(block => block.text?.includes("ERROR_MARKER"))) {
          reply({ messageId: "inserted" });
          update({ sessionUpdate: "user_message", messageId: "inserted", content: params.prompt });
          update({ sessionUpdate: "state_update", state: "running" });
          update({ sessionUpdate: "state_update", state: "idle", stopReason: "error",
            error: { code: -32603, message: "fixture failure" } });
        }
      } else if (method === "session/cancel") {
        send({ id: promptId, error: { code: -32800, message: "cancelled before insertion" } });
      } else if (id !== undefined && method) reply({});
    }
  `] }];
  const service = await launch(config);
  t.after(() => service.close());
  const create = async (instruction: string) => {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "codex", instruction }, instruction);
    assert.equal(response.status, 201);
    return response.json();
  };
  const { taskId, assignmentId } = await create("STOP_MARKER");
  for (let i = 0; i < 150; i++) {
    if ((await (await service.request(`/api/tasks/${taskId}`)).json()).assignments[0].promptSentAt) break;
    await delay(20);
  }
  assert.equal((await service.request(`/api/assignments/${assignmentId}/stop`, {}, "stop-before-insert")).status, 202);
  const stopped = await readState(service, taskId, 0, "interrupted");
  assert.ok(stopped.promptSentAt);
  assert.equal(stopped.promptAcceptedAt, undefined);
  assert.equal(stopped.promptRejectedCode, undefined);
  assert.equal(stopped.error, "已手动停止执行");

  const failed = await readState(service, (await create("ERROR_MARKER")).taskId, 0, "failed");
  assert.equal(failed.promptMessageId, "inserted");
  assert.equal(failed.failureStage, "running");
  assert.match(failed.error, /-32603.*fixture failure/);
});

test("父答复先交付，子级审批、表单、幂等取消和同会话排队互不干扰", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const port = await reservePort();
  config.remotePort = port.port;
  config.publicOrigin = "https://windrose.example.test";
  config.remoteToolApprovals = true;
  const proxySecret = "subagent-approval-test-secret";
  const ready = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const children = ["A", "B"].map(title => ({
    childKey: randomUUID(), parentId: "parent", sessionId: title, title, text: "",
    state: "requires_action" as const, generation: 1, cancelSupported: true,
  }));
  let runs = 0;
  let cancellations = 0;
  const decisions: unknown[] = [];
  await port.close();
  const service = await launch(config, { proxySecret, remoteTls: tls, execute: async (_, opts) => {
    runs++;
    opts.onSession?.("parent");
    opts.onReady?.();
    if (runs > 1) return { text: "next", sessionId: "parent" };
    opts.onProtocol?.(2);
    opts.onSubagentHandle?.({ async cancel(key, generation) {
      assert.equal(key, children[0].childKey);
      assert.equal(generation, 1);
      cancellations++;
      return true;
    } });
    opts.onSubagents?.(children);
    const result = { text: "parent answer", sessionId: "parent" };
    opts.onPromptTerminal?.("end_turn");
    await opts.onParentDelivered!(result);
    const approval = children.map(c => opts.onApproval!({ command: "pwd", cwd: opts.cwd }, opts.signal!, c.childKey));
    const form = opts.onElicitation!({ message: "answer", fields: [{ type: "string", name: "answer", required: true }] },
      opts.signal!, children[1].childKey);
    ready.resolve();
    decisions.push(...await Promise.all([...approval, form]));
    await done.promise;
    opts.onSubagents?.(children.map((c, i) => ({ ...c, state: "idle", cancelSupported: false,
      stopReason: i ? "end_turn" : "cancelled", text: i ? "only B" : "" })));
    return result;
  } });
  t.after(async () => { done.resolve(); await service.close(); });
  const secured = remoteRequests(config.remotePort, tls.cert);
  const headers = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const call = (path: string, input?: object, key?: string) => secured(path, input, key, headers);
  const bootstrap = await (await call("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.sessionRead, false);
  assert.equal((await call("/api/sessions/read", {}, "not-enabled")).status, 403);
  const { taskId, assignmentId } = await (await service.request("/api/tasks",
    { projectId: "test", toolId: "one", instruction: "delegate" }, "child-start")).json();
  await ready.promise;
  const path = "/api/tasks/" + taskId;
  const parent = await readState(service, taskId, 0, "running");
  assert.equal(parent.result.text, "parent answer");
  const status = (await remoteEventSnapshot(config.remotePort, tls.cert, taskId, headers)).liveAssignments[0];
  assert.equal(status.parentDelivered, true);
  assert.equal(status.approvals.length, 2);
  assert.equal(status.approval, undefined);
  assert.equal(status.elicitations[0].childKey, children[1].childKey);
  const localSnapshot = async () => (await eventSnapshot(service, taskId)).liveAssignments[0];
  const local = await localSnapshot();
  assert.equal(local.approvals, undefined);
  const pending = (await (await call("/api/overview")).json()).pendingApprovals;
  assert.equal(pending.length, 2);
  assert.notEqual(pending[0].locator, pending[1].locator);
  assert.deepEqual(local.approvalPending, { count: 2, expiresAt: status.approvals[0].expiresAt, locator: pending[0].locator });
  assert.equal((await service.request(path + "/assignments", { toolId: "one", instruction: "continue", sessionId: "parent" },
    "after-parent")).status, 201);
  await readState(service, taskId, 1, "queued");
  const prefix = "/api/assignments/" + assignmentId;
  for (const [i, item] of status.approvals.entries()) {
    const url = prefix + "/approvals/" + item.requestId;
    assert.equal((await call(url, { decision: i ? "allow" : "cancel" }, "decision-" + i)).status, 202);
    assert.deepEqual((await localSnapshot()).approvalPending, i ? undefined :
      { count: 1, expiresAt: status.approvals[1].expiresAt, locator: pending[1].locator });
    assert.equal((await call(url, { decision: "cancel" }, "stale-" + i)).status, 409);
  }
  assert.equal((await call(prefix + "/elicitations/" + status.elicitations[0].requestId,
    { action: "accept", content: { answer: "B" } }, "answer-B")).status, 202);
  const cancel = prefix + "/subagents/" + children[0].childKey + "/cancel";
  const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
  assert.equal((await service.request(cancel, { generation: 2 }, "wrong", binding)).status, 409);
  for (const key of ["cancel", "cancel", "also-cancel"]) {
    assert.equal((await service.request(cancel, { generation: 1 }, key, binding)).status, 202);
  }
  assert.equal(cancellations, 1);
  assert.equal(runs, 1);
  assert.deepEqual(decisions, ["cancel", "allow", { action: "accept", content: { answer: "B" } }]);
  done.resolve();
  const final = await readState(service, taskId, 0, "succeeded");
  assert.equal(final.result.resultId, parent.result.resultId);
  assert.equal(final.processFeedback.subagents[1].text, "only B");
  assert.equal(final.processFeedback.subagents[0].stopReason, "cancelled");
  assert.equal((await readState(service, taskId, 1, "succeeded")).result.text, "next");
  assert.equal((await service.request(cancel, { generation: 1 }, "stale", binding)).status, 409);
  assert.equal((await service.request(cancel, { generation: 1 }, "cancel", binding)).status, 202);
  assert.equal(runs, 2);
});

test("只读跟看仅向当前项目展示已保存的正文，合并并发重读、游标过期重建和丢失响应", async t => {
  const config = await fixture(t);
  const cursors: (string | undefined)[] = [];
  let opened = 0;
  let closed = 0;
  const gate = Promise.withResolvers<void>();
  const first = { sessionId: "native", update: { sessionUpdate: "agent_message_chunk", messageId: "a",
    content: { type: "text", text: "one" } } };
  const service = await launch(config, { openReader: async (_tool, opts) => {
    assert.equal(opts.sessionId, "native");
    opened++;
    return {
      protocolVersion: 2,
      async close() { closed++; },
      async read(cursor) {
        cursors.push(cursor);
        if (cursors.length === 1) return { events: [] };
        if (cursors.length === 2) return { events: [first,
          { ...first, sessionId: "unrelated" }, { ...first, update: { ...first.update, sessionUpdate: "agent_thought_chunk" } }],
          cursorId: "one" };
        if (cursor === "one") {
          await gate.promise;
          return { events: [first], cursorId: "two" };
        }
        if (cursor === "two") throw Object.assign(new Error("expired"), { data: { reason: "invalid_cursor" } });
        const noId = { ...first, update: { ...first.update, messageId: undefined } };
        return { events: [noId, noId], cursorId: "rebuilt" };
      },
    };
  } });
  t.after(() => service.close());
  const url = "/api/sessions/read";
  const source = { projectId: "test", toolId: "one", sessionId: "native" };
  assert.equal((await service.request(url, { ...source, projectId: "wrong" }, "bad")).status, 400);
  const firstResponse = await service.request(url, source, "open");
  assert.equal(firstResponse.headers.get("cache-control"), "no-store");
  const { readerId, revision, hasCursor } = await firstResponse.json();
  assert.equal(hasCursor, false);
  const read = async (revision: number) => (await service.request(url, { readerId, revision }, "read")).json();
  const next = await read(revision);
  assert.deepEqual(next.events.map((e: { text: string }) => e.text), ["one"]);
  const parallel = [read(next.revision), read(next.revision)];
  gate.resolve();
  const [a, b] = await Promise.all(parallel);
  assert.deepEqual(a, b);
  assert.equal(a.events[0].text, "oneone");
  assert.deepEqual(await read(next.revision), a);
  const reset = await read(a.revision);
  assert.equal(reset.mode, "replace");
  assert.equal(reset.events.length, 2);
  assert.notEqual(reset.events[0].id, reset.events[1].id);
  assert.deepEqual(cursors, [undefined, undefined, "one", "two", undefined]);
  assert.equal((await read(revision)).mode, "replace");
  assert.equal(opened, 1);
  for (let i = 0; i < 2; i++) assert.equal((await service.request(url + "/close", { readerId }, "close")).status, 204);
  assert.equal(closed, 1);
  assert.equal((await service.request(url, { readerId, revision }, "expired")).status, 410);
});

const sessionFeatureFixture = String.raw`
import { createInterface } from "node:readline";
const v = Number(process.argv[1]);
const send = msg => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));
const update = update => send({method: "session/update", params:{sessionId:"root", update}});
const state = (state, stopReason, background) => update({sessionUpdate:"state_update", state, stopReason, background});
for await (const line of createInterface({input: process.stdin})) {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({id, result});
  if (method === "initialize") reply(v === 1 ?
    {protocolVersion:1,agentInfo:{name:"@agentclientprotocol/codex-acp",version:"2.16.1"},agentCapabilities:{sessionCapabilities:{resume:{}}}} :
    {protocolVersion:2,info:{name:"@agentclientprotocol/codex-acp",version:"2.16.1"},capabilities:{session:{}}});
  else if (method === "session/new") {if(v === 2) state("idle"); reply({sessionId:"root"});}
  else if (method === "session/prompt") {
    if(v === 2){
      state("running");
      update({sessionUpdate:"user_message",messageId:"prompt",content:params.prompt});
      reply({messageId:"prompt"});
    }
    const value = params.prompt.map(part=>part.text).join("");
    const waiting = value.includes("wait-for-child");
    if(waiting) update({sessionUpdate:"subagent_update",sessionId:"worker",title:"worker",capabilities:{cancel:{}},state:{state:"running"}});
    update({sessionUpdate:"agent_message_chunk",messageId:"result",content:{type:"text",text:waiting?"parent-saved":value}});
    if (v === 1) reply({stopReason:"end_turn"});
    else state("idle", "end_turn", waiting ? [{type:"subagent",sessionId:"worker"}] : []);
  } else if(method === "session/cancel") {
    if(params.sessionId !== "worker") throw new Error("unexpected root cancellation");
    update({sessionUpdate:"subagent_update",sessionId:"worker",state:{state:"idle",stopReason:"cancelled"}});
    if(v === 2) state("idle", "end_turn", []);
  } else if(id !== undefined) reply({});
}`;

async function featureService(t: TestContext, version: number, graceful = false) {
  const config = await fixture(t);
  config.timeoutMs = 10_000;
  config.codexGracefulStop = graceful;
  config.tools = [{id: "codex", name: "fixture", command: process.execPath,
    args: ["--input-type=module", "-e", sessionFeatureFixture, String(version)], acpVersion: "auto" }];
  const service = await launch(config);
  t.after(service.close);
  const { workstationUuid } = await (await service.request("/api/bootstrap")).json();
  return { ...service, workstationUuid, binding: { "x-windrose-expected-workstation": workstationUuid } };
}

for (const version of [1, 2]) for (const stop of ["child", "whole", "graceful"]) {
  test(`ACP v${version} 真实子进程父答复后停止 ${stop}，原结果可读且释放会话`, async t => {
    const service = await featureService(t, version, stop === "graceful");
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "wait-for-child",
    }, "begin");
    const { taskId, assignmentId } = await created.json();
    const taskPath = "/api/tasks/" + taskId;
    const route = "/api/assignments/" + assignmentId;
    let child;
    for (let n = 0; n < 250; n++) {
      const live = (await eventSnapshot(service, taskId)).liveAssignments[0];
      if (live?.parentDelivered) { child = live.subagents[0]; break; }
      await delay(20);
    }
    assert.ok(child?.cancelSupported);
    const parent = await readState(service, taskId, 0, "running");
    assert.equal(parent.acpVersion, version);
    assert.equal(parent.result.text, "parent-saved");
    const response = stop === "child" ?
      await service.request(route + "/subagents/" + child.childKey + "/cancel", { generation: child.generation }, "stop", service.binding) :
      await service.request(route + "/stop", {}, "stop");
    assert.equal(response.status, 202);
    const after = await readState(service, taskId, 0, "succeeded", 400);
    assert.equal(after.result.resultId, parent.result.resultId);
    const saved = after.processFeedback.subagents[0];
    assert.equal(saved.cancelSupported, false);
    if (stop === "child") assert.equal(saved.stopReason, "cancelled");
    else assert.equal(saved.state, "disconnected");
  });
}

test("独立工作机 A 和 B 在 v1/v2 四种组合下双向传递选段和证据，原键只派一次", async t => {
  const input = { projectId: "test", toolId: "codex" };
  for (const [left, right] of [[2, 1], [1, 2], [1, 1], [2, 2]]) {
    const a = await featureService(t, left);
    const b = await featureService(t, right);
    const { taskId } = await (await a.request("/api/tasks", { ...input, instruction: "outside SELECTED" }, "create")).json();
    const origin = await readState(a, taskId, 0, "succeeded", 300);
    assert.equal(origin.acpVersion, left);
    const source = { workstationUuid: a.workstationUuid, projectId: "test", taskId, assignmentId: origin.assignmentId,
      resultId: origin.result.resultId, label: "A" };
    const material = {kind: "external", source, quote: {text: "SELECTED", range: {start: 8, end: 16}},
      evidence: { text: "TEST_EVIDENCE" }};
    const target = { ...input, instruction: "review", material };
    assert.equal((await b.request("/api/tasks", target, "key", a.binding)).status, 409);
    const beforeReceipt = await b.request("/api/commands/key", undefined, undefined, b.binding);
    assert.equal(beforeReceipt.status, 404);
    assert.equal((await beforeReceipt.json()).errorCode, "COMMAND_RECEIPT_MISSING");
    const [one, two] = await Promise.all([b.request("/api/tasks", target, "key", b.binding),
      b.request("/api/tasks", { ...target, material: { evidence: material.evidence, quote: material.quote, source, kind: "external" } }, "key", b.binding)]);
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    const receipt = await one.json();
    assert.deepEqual(await two.json(), receipt);
    assert.deepEqual(await (await b.request("/api/commands/key", undefined, undefined, b.binding)).json(), receipt);
    assert.equal((await b.request("/api/tasks", { ...target, material: { ...material, evidence: { text: "changed" } } }, "key", b.binding)).status, 409);
    const reviewed = await readState(b, receipt.taskId, 0, "succeeded", 300);
    assert.equal(reviewed.acpVersion, right);
    assert.match(reviewed.result.text, /SELECTED/);
    assert.match(reviewed.result.text, /TEST_EVIDENCE/);
    assert.doesNotMatch(reviewed.result.text, /outside/);
    const detail = await (await b.request("/api/tasks/" + receipt.taskId)).json();
    assert.equal(detail.objective, "review");
    assert.equal(detail.assignments.length, 1);
    assert.deepEqual(reviewed.externalHandoff, material);
    const back = await a.request("/api/tasks", { ...input, instruction: "apply", material: {
      kind: "external", source: { workstationUuid: b.workstationUuid, projectId: "test", ...receipt, label: "B",
        resultId: reviewed.result.resultId }, quote: { text: "reviewed" },
    } }, "back", a.binding);
    const returned = await readState(a, (await back.json()).taskId, 0, "succeeded", 300);
    assert.match(returned.result.text, /reviewed/);
    assert.doesNotMatch(returned.result.text, /TEST_EVIDENCE/);
    assert.equal(returned.acpVersion, left);
  }
});

test("读取超时和游标重建中断释放配额，下一次能重新打开", async t => {
  let opened = 0;
  let closed = 0;
  const service = await launch(await fixture(t), { openReader: async () => {
    const index = ++opened;
    let reads = 0;
    return {
      protocolVersion: 1, async close() { closed++; },
      async read(cursor) {
        if (index <= 4) throw new ToolFailure("只读会话读取超时");
        if (cursor) throw Object.assign(new Error("invalid"), {data:{reason:"invalid_cursor"}});
        if (reads++ > 0) throw new Error("history changed");
        return { events: [], cursorId: "next" };
      },
    };
  } });
  t.after(service.close);
  const source = {projectId:"test", toolId:"one", sessionId:"test"};
  const open = () => service.request("/api/sessions/read", source, randomUUID());
  for (let index = 0; index < 4; index++) assert.equal((await open()).status, 410);
  const { readerId, revision } = await (await open()).json();
  assert.equal((await service.request("/api/sessions/read", {readerId,revision}, "rebuild")).status, 410);
  assert.equal(closed, 5);
  assert.equal((await open()).status, 200);
});

test("分叉工具明确拒绝游标后撤销位置、保留原指令，重开仍可改选其他点", async t => {
  const config = await fixture(t);
  let forks = 0;
  const execute: typeof import("../tools/adapter.ts").runTool = async (_, opts) => {
    if (opts.fork) {
      forks++;
      opts.fork.onRequest();
      if (opts.resume?.cursorId === "rejected-position") {
        opts.onInvalidForkCursor!();
        throw new ToolFailure("cursor rejected", false, "resuming_session");
      }
      opts.fork.onCreated("good-branch");
      return { text: "branch answer", sessionId: "good-branch" };
    }
    return { text: "original", sessionId: "parent", forkPoints: ["rejected-position", "good"].map(cursorId => ({
      cursorId, anchor: { type: "agent_message", position: "after", messageId: "msg" },
      boundary: "after", position: "after", canFork: true,
    })) };
  };
  const first = await launch(config, { execute });
  const { taskId, assignmentId } = await (await first.request("/api/tasks",
    { projectId: "test", toolId: "one", instruction: "original" }, "original")).json();
  const path = "/api/tasks/" + taskId + "/assignments/fork";
  const input = { toolId: "one", instruction: "reusable draft", forkFromAssignmentId: assignmentId, cursorId: "rejected-position" };
  try {
    await readState(first, taskId, 0, "succeeded");
    assert.equal((await first.request(path, input, "reject")).status, 201);
    const failed = await readState(first, taskId, 1, "failed");
    assert.equal(failed.forkStatus, "rejected");
    assert.equal(failed.canFork, undefined);
    assert.match(failed.error, /未创建分支/);
  } finally { await first.close(); }
  const next = await launch(config, { execute });
  t.after(next.close);
  const failed = await readState(next, taskId, 1, "failed");
  assert.equal(failed.forkStatus, "rejected");
  assert.equal(failed.instruction, input.instruction);
  const parent = await readState(next, taskId, 0, "succeeded");
  assert.deepEqual(parent.forkPoints.filter((p: {canFork:boolean}) => p.canFork).map((p: {cursorId:string}) => p.cursorId), ["good"]);
  assert.equal((await next.request(path, input, "invalid-again")).status, 400);
  assert.equal((await next.request(path, { toolId: "one", instruction: "no", forkFromAssignmentId: failed.assignmentId },
    "invalid-retry")).status, 409);
  assert.equal((await next.request(path, { ...input, cursorId: "good" }, "second")).status, 201);
  assert.equal((await readState(next, taskId, 2, "succeeded")).result.text, "branch answer");
  assert.equal(forks, 2);
});

for (const version of [1, 2] as const) {
  test(`v${version} 子树未变时只发修订号，控制变化不漏报，提前交付的统计重启后不变`, async t => {
    const config = await fixture(t);
    const ready = Promise.withResolvers<ToolOptions>();
    const delivered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const child = { childKey: randomUUID(), sessionId: "child", parentId: "root", state: "running" as const,
      generation: 1, text: "child", cancelSupported: true };
    const telemetry = { firstOutputMs: 21, tokens: { totalTokens: 7 } };
    const service = await launch(config, { execute: async (_, opts) => {
      opts.onProtocol?.(version);
      opts.onSession?.("root");
      opts.onReady?.();
      opts.onSubagentHandle?.({ async cancel() { return true; } });
      opts.onSubagents?.([child]);
      ready.resolve(opts);
      await delivered.promise;
      const result = { text: "answer", sessionId: "root" };
      opts.onPromptTerminal?.("end_turn");
      await opts.onParentDelivered!(result, telemetry);
      await finish.promise;
      opts.onSubagents?.([{ ...child, state: "idle", stopReason: "cancelled" }]);
      opts.onTelemetry?.({firstOutputMs: 7777, tokens: {totalTokens: 9999}});
      return result;
    } });
    let taskId = "";
    try {
      const receipt = await (await service.request("/api/tasks", {projectId:"test",toolId:"one",instruction:"do work"},"init")).json();
      taskId = receipt.taskId;
      const opts = await ready.promise;
      const stream = await openTaskEventStream(service, taskId);
      const nextLive = async (after = -1) => {
        for (;;) {
          const frame = await stream.nextSnapshot();
          const current = frame.liveAssignments[0];
          if (current && current.revision > after) return current;
        }
      };
      try {
        const initial = await nextLive();
        assert.equal(initial.subagents[0].cancelSupported, true);
        opts.onVisibleText?.("answer");
        const afterText = await nextLive(initial.revision);
        assert.equal(afterText.subagentsRevision, initial.subagentsRevision);
        assert.equal(afterText.subagents, undefined);
        const binding = { "x-windrose-expected-workstation": (await (await service.request("/api/bootstrap")).json()).workstationUuid };
        const cancel = "/api/assignments/" + receipt.assignmentId + "/subagents/" + child.childKey + "/cancel";
        assert.equal((await service.request(cancel, { generation: 1 }, "stop-child", binding)).status, 202);
        const changed = await nextLive(afterText.revision);
        assert.notEqual(changed.subagentsRevision, initial.subagentsRevision);
        assert.equal(changed.subagents[0].cancelSupported, false);
        assert.equal(changed.subagents[0].cancelling, true);
        assert.equal((await eventSnapshot(service, taskId)).liveAssignments[0].subagents[0].text, "child");
        delivered.resolve();
        let deliveredLive = changed;
        while (!deliveredLive.parentDelivered) deliveredLive = await nextLive(deliveredLive.revision);
      } finally {
        await stream.close();
      }
      const early = await readState(service, taskId, 0, "running");
      assert.equal(early.result.text, "answer");
      assert.deepEqual(early.telemetry, telemetry);
      finish.resolve();
      assert.deepEqual((await readState(service, taskId, 0, "succeeded")).telemetry, telemetry);
    } finally { delivered.resolve(); finish.resolve(); await service.close(); }
    const reopened = await launch(config);
    t.after(reopened.close);
    assert.deepEqual((await readState(reopened, taskId, 0, "succeeded")).telemetry, telemetry);
  });
}

test("SSE 按订阅者已收到的版本省略未变子树并按位置发送增量补丁，重连拿到完整状态", async t => {
  const config = await fixture(t);
  const ready = Promise.withResolvers<ToolOptions>();
  const finish = Promise.withResolvers<void>();
  const child = { childKey: randomUUID(), parentId: "p", sessionId: "c", generation: 1,
    state: "running" as const, cancelSupported: true, text: "first" };
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onReady?.();
    opts.onSubagents?.([child]);
    ready.resolve(opts);
    await finish.promise;
    return { text: "answer" };
  } });
  const streams: Awaited<ReturnType<typeof openTaskEventStream>>[] = [];
  t.after(async () => { finish.resolve(); for (const stream of streams) await stream.close(); await service.close(); });
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "SSE" }, "demo")).json();
  const opts = await ready.promise;
  async function connect() {
    const stream = await openTaskEventStream(service, taskId);
    streams.push(stream);
    return async (after = -1) => {
      for (;;) {
        const data = await stream.nextSnapshot();
        const current = data.liveAssignments?.[0] ?? data.terminalAssignments?.[0];
        if (current && current.revision > after) return { data, current };
      }
    };
  }
  const read = await connect();
  const { current: initial } = await read();
  assert.equal(initial.subagents[0].text, "first");
  assert.deepEqual(initial.parts, []);
  opts.onVisibleText?.("p");
  const { current: delta } = await read(initial.revision);
  assert.equal(delta.subagentsRevision, initial.subagentsRevision);
  assert.equal(delta.subagents, undefined);
  assert.equal(delta.parts, undefined);
  assert.equal(delta.partsPatch.base, initial.partsRevision);
  assert.equal(delta.partsPatch.length, 1);
  assert.equal(delta.partsPatch.upserts[0].part.text, "p");

  // Second subscriber connects later: gets full parts & full subagents independently.
  const other = await connect();
  const { current: otherInitial } = await other();
  assert.equal(otherInitial.subagents[0].text, "first");
  assert.equal(otherInitial.parts.length, 1);
  assert.equal(otherInitial.parts[0].text, "p");

  opts.onSubagents?.([{ ...child, text: "changed" }]);
  opts.onActivity?.({ id: "a1", kind: "execute", status: "in_progress", title: "git status", at: "2026-12-25T00:00:00Z" });
  const { current: changed } = await read(delta.revision);
  assert.equal(changed.subagents[0].text, "changed");
  assert.equal(changed.partsPatch.base, delta.partsRevision);
  assert.equal(changed.partsPatch.length, 2);
  assert.equal(changed.partsPatch.upserts.length, 1);
  assert.equal(changed.partsPatch.upserts[0].index, 1);
  assert.equal(changed.partsPatch.upserts[0].part.data.title, "git status");
  const { current: otherChanged } = await other(otherInitial.revision);
  assert.equal(otherChanged.subagents[0].text, "changed");
  assert.equal(otherChanged.partsPatch.base, otherInitial.partsRevision);

  // Terminal frame also uses incremental partsPatch instead of resending all parts.
  opts.onActivity?.({ id: "a1", kind: "execute", status: "completed", title: "git status", at: "2026-12-25T00:00:01Z" });
  finish.resolve();
  let terminalFrame;
  for (;;) {
    const next = await read(changed.revision);
    if (next.data.terminalAssignments?.length) {
      terminalFrame = next.data.terminalAssignments[0];
      break;
    }
  }
  assert.equal(terminalFrame.parts, undefined);
  assert.equal(terminalFrame.partsPatch.base, changed.partsRevision);
  assert.equal(terminalFrame.partsPatch.upserts.length, 1);
  assert.equal(terminalFrame.partsPatch.upserts[0].index, 1);
  assert.equal(terminalFrame.partsPatch.upserts[0].part.data.status, "completed");
});

test("后台工作正常结束不写后台结果，排队派发显示上一条的后台工作运行中", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let runs = 0;
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    if (++runs > 1) return { text: "next", sessionId: "parent" };
    opts.onProtocol?.(2);
    opts.onBackgroundWork?.(1);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await finish.promise;
    opts.onBackgroundWork?.(0);
    return result;
  } });
  t.after(async () => { finish.resolve(); await service.close(); });
  const { taskId } = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "run tests" }, "bg-start")).json();
  await delivered.promise;
  const live = (await eventSnapshot(service, taskId)).liveAssignments[0];
  assert.equal(live.parentDelivered, true);
  assert.equal(live.backgroundCount, 1);
  assert.equal((await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction: "done?", sessionId: "parent" },
    "bg-next")).status, 201);
  const queued = await readState(service, taskId, 1, "queued");
  assert.equal(queued.activeSessionOccupant.backgroundWaiting, true);
  assert.equal(queued.activeSessionOccupant.assignmentId, live.assignmentId);
  finish.resolve();
  const first = await readState(service, taskId, 0, "succeeded");
  assert.equal(first.result.text, "parent answer");
  assert.equal(first.processFeedback, undefined);
  await readState(service, taskId, 1, "succeeded");
});

test("后台等待超时：先落库结果和超时意图再发信号，手动停止优先", async t => {
  for (const mode of ["timeout", "manual", "timeout-then-manual"] as const) {
    const config = await fixture(t);
    config.backgroundWorkTimeoutMs = mode === "manual" ? 60_000 : 150;
    const delivered = Promise.withResolvers<void>();
    const signalled = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let atSignal: { stopRequested: number; feedback: unknown } | undefined;
    let assignmentId = "";
    const service = await launch(config, { execute: async (_, opts) => {
      opts.onSession?.("parent");
      opts.onReady?.();
      opts.onProtocol?.(2);
      opts.onBackgroundWork?.(1);
      opts.onPromptTerminal?.("end_turn");
      // Without process parts the feedback exists only because of the background outcome.
      if (mode !== "timeout") opts.onVisibleText?.("parent answer");
      const result = { text: "parent answer", sessionId: "parent" };
      await opts.onParentDelivered!(result);
      delivered.resolve();
      await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => {
        using db = new DatabaseSync(config.databasePath);
        const row = db.prepare(`SELECT c.stop_requested AS stopRequested, m.process_feedback AS feedback
          FROM assignment_execution_checkpoints c LEFT JOIN assignment_metrics m ON m.assignment_id = c.assignment_id
          WHERE c.assignment_id = ?`).get(assignmentId) as { stopRequested: number; feedback: string };
        atSignal = { stopRequested: row.stopRequested, feedback: JSON.parse(row.feedback).background };
        resolve();
      }, { once: true }));
      signalled.resolve();
      if (mode === "timeout-then-manual") await release.promise;
      throw new ToolAbortError("工具执行已中止");
    } });
    t.after(service.close);
    const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "serve" }, "bg-timeout")).json();
    assignmentId = receipt.assignmentId;
    await delivered.promise;
    const stop = () => service.request(`/api/assignments/${assignmentId}/stop`, {}, "bg-stop");
    if (mode === "manual") assert.equal((await stop()).status, 202);
    await signalled.promise;
    if (mode === "timeout-then-manual") {
      assert.equal((await eventSnapshot(service, receipt.taskId)).liveAssignments[0].backgroundTimedOut, true);
      assert.equal((await stop()).status, 202);
      using db = new DatabaseSync(config.databasePath);
      const intent = db.prepare("SELECT stop_requested AS value FROM assignment_execution_checkpoints WHERE assignment_id = ?").get(assignmentId);
      release.resolve();
      assert.equal(intent?.value, 1, "超时后的手动停止把停止意图改为手动");
    }
    const settled = await readState(service, receipt.taskId, 0, "succeeded");
    const timeout = { outcome: "timeout", limitMs: 150 };
    assert.equal(settled.result.text, "parent answer");
    assert.deepEqual(settled.processFeedback.background, mode === "timeout" ? timeout : { outcome: "stopped" });
    assert.deepEqual(atSignal, mode === "manual" ? { stopRequested: 1, feedback: { outcome: "stopped" } } : { stopRequested: 2, feedback: timeout });
  }
});

test("本机审批：确认码只显示在确认框，页面填写后用请求头令牌处理审批，撤销后实时流不再推送详情", async t => {
  const config = await fixture(t);
  config.localToolApprovals = true;
  config.tools = [{ ...tools[0], id: "codex" }];
  const decisions: unknown[] = [];
  const dialogs: { code: string; origin: string }[] = [];
  const running = Promise.withResolvers<Parameters<NonNullable<Parameters<typeof createApp>[1]>["execute"] & {}>[1]>();
  const service = await launch(config, {
    localApproval: {
      dialog: async prompt => {
        dialogs.push({ code: prompt.code, origin: prompt.origin });
        return "shown";
      },
      announce: () => assert.fail("不应打印终端确认码"),
    },
    execute: async (_tool, options) => {
      options.onReady?.();
      running.resolve(options);
      decisions.push(await options.onApproval!({ command: "pwd", cwd: options.cwd }, options.signal!));
      return { text: "本机审批后继续" };
    },
  });
  const streams: Awaited<ReturnType<typeof openTaskEventStream>>[] = [];
  t.after(async () => { for (const stream of streams) await stream.close(); await service.close(); });
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.toolApprovals, undefined);
  assert.equal(bootstrap.localApprovalUnlock, true);

  const start = await service.request("/api/tasks", { projectId: "test", toolId: "codex", instruction: "本机审批" }, "local-approval-start");
  assert.equal(start.status, 201);
  const { taskId, assignmentId } = await start.json();
  const options = await running.promise;
  let pending: { locator: string } | undefined;
  for (let attempt = 0; attempt < 50 && !pending; attempt++) {
    pending = (await eventSnapshot(service, taskId)).liveAssignments[0]?.approvalPending;
    if (!pending) await delay(20);
  }
  assert.ok(pending, "未授权时请求保持等待，页面能看到待审批摘要");
  assert.equal((await eventSnapshot(service, taskId)).liveAssignments[0].approval, undefined);
  const guessed = `/api/assignments/${assignmentId}/approvals/${pending.locator}`;
  assert.equal((await service.request(guessed, { decision: "allow" }, "local-approval-guess")).status, 403);

  // Whoever starts the challenge, a tool included, gets no code back.
  const challengeRes = await service.request("/api/local-approval/challenge", {}, "local-approval-challenge");
  assert.equal(challengeRes.status, 201);
  const challenge = await challengeRes.json();
  assert.deepEqual(Object.keys(challenge).sort(), ["challengeId", "expiresAt"]);
  assert.equal(dialogs[0].origin, service.host);
  assert.ok(!JSON.stringify(challenge).includes(dialogs[0].code));
  const busy = await service.request("/api/local-approval/challenge", {}, "local-approval-busy");
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).errorCode, "LOCAL_APPROVAL_BUSY");

  const cancelled = await fetch(service.host + `/api/local-approval/challenge/${challenge.challengeId}`, { method: "DELETE" });
  assert.deepEqual(await cancelled.json(), { status: "cancelled" }, "发起方可取消自己的挑战");
  const restarted = await (await service.request("/api/local-approval/challenge", {}, "local-approval-restart")).json();
  assert.equal(dialogs.length, 2);
  dialogs.shift();
  const confirmPath = `/api/local-approval/challenge/${restarted.challengeId}`;
  assert.deepEqual(await (await service.request(confirmPath, { code: "AAAA-AAAA" }, "local-approval-wrong")).json(),
    { status: "mismatch", remainingAttempts: 4 });
  const settled = await service.request(confirmPath, { code: dialogs[0].code }, "local-approval-settle");
  assert.equal(settled.status, 200);
  assert.equal(settled.headers.get("set-cookie"), null, "令牌不放在 Cookie 中");
  const { token } = await settled.json();
  const granted = { "x-windrose-local-approval": token };

  assert.equal((await (await service.request("/api/bootstrap", undefined, undefined, granted)).json()).toolApprovals, true);
  const approval = (await eventSnapshot(service, taskId, granted)).liveAssignments[0].approval;
  assert.equal(approval.command, "pwd");

  const stream = await openTaskEventStream(service, taskId, granted);
  streams.push(stream);
  async function frame(after = -1) {
    for (;;) {
      const current = (await stream.nextSnapshot()).liveAssignments?.[0];
      if (current && current.revision > after) return current;
    }
  }
  const streamed = await frame();
  assert.equal(streamed.approval.requestId, approval.requestId);
  const revoked = await fetch(service.host + "/api/local-approval", { method: "DELETE", headers: granted });
  assert.equal(revoked.status, 200);
  options.onVisibleText?.("撤销后");
  const afterRevoke = await frame(streamed.revision);
  assert.equal(afterRevoke.approval, undefined, "撤销后已打开的实时流不再推送审批详情");
  assert.ok(afterRevoke.approvalPending);
  const approvalPath = `/api/assignments/${assignmentId}/approvals/${approval.requestId}`;
  assert.equal((await service.request(approvalPath, { decision: "allow" }, "local-approval-revoked", granted)).status, 403);

  const again = await (await service.request("/api/local-approval/challenge", {}, "local-approval-again")).json();
  const { token: renewed } = await (await service.request(`/api/local-approval/challenge/${again.challengeId}`,
    { code: dialogs[1].code }, "local-approval-again-settle")).json();
  assert.equal((await service.request(approvalPath, { decision: "allow" }, "local-approval-allow",
    { "x-windrose-local-approval": renewed })).status, 202);
  const final = await readState(service, taskId, 0, "succeeded");
  assert.equal(final.result.text, "本机审批后继续");
  assert.deepEqual(decisions, ["allow"]);
});

test("本机审批：确认框不可用时打印终端确认码，关闭开关时行为不变", async t => {
  const config = await fixture(t);
  config.localToolApprovals = true;
  const announced: string[] = [];
  const service = await launch(config, { localApproval: { dialog: null, announce: code => announced.push(code) } });
  t.after(() => service.close());
  const challenge = await (await service.request("/api/local-approval/challenge", {}, "terminal-start")).json();
  assert.equal(announced.length, 1);
  assert.ok(!JSON.stringify(challenge).includes(announced[0]));
  const right = await service.request(`/api/local-approval/challenge/${challenge.challengeId}`, { code: announced[0] }, "terminal-right");
  assert.equal(right.status, 200);
  assert.equal((await right.json()).status, "allowed");

  const disabled = await launch(await fixture(t));
  t.after(() => disabled.close());
  assert.equal((await (await disabled.request("/api/bootstrap")).json()).localApprovalUnlock, undefined);
  assert.equal((await disabled.request("/api/local-approval/challenge", {}, "disabled-start")).status, 404);
});

test("停止后子 Agent 进入 idle 触发重写，后台结果仍在", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  let afterRewrite: unknown;
  let assignmentId = "";
  const child = { childKey: randomUUID(), parentId: "parent", sessionId: "child", title: "后台核对", text: "",
    state: "running" as const, generation: 1, cancelSupported: false };
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    opts.onProtocol?.(2);
    opts.onSubagents?.([child]);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => resolve(), { once: true }));
    opts.onSubagents?.([{ ...child, state: "idle", stopReason: "cancelled", text: "已停止" }]);
    await delay(100);
    using db = new DatabaseSync(config.databasePath);
    const row = db.prepare("SELECT process_feedback AS feedback FROM assignment_metrics WHERE assignment_id = ?").get(assignmentId) as { feedback: string };
    const feedback = JSON.parse(row.feedback);
    afterRewrite = { background: feedback.background, child: feedback.subagents[0].text };
    throw new ToolAbortError("工具执行已中止");
  } });
  t.after(service.close);
  const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "delegate" }, "bg-child")).json();
  assignmentId = receipt.assignmentId;
  await delivered.promise;
  assert.equal((await service.request(`/api/assignments/${assignmentId}/stop`, {}, "bg-child-stop")).status, 202);
  const settled = await readState(service, receipt.taskId, 0, "succeeded");
  assert.deepEqual(afterRewrite, { background: { outcome: "stopped" }, child: "已停止" });
  assert.deepEqual(settled.processFeedback.background, { outcome: "stopped" });
});

test("后台子 Agent 超过上限同样停止；超时已落库后重启，恢复结算为成功并保留超时结果", async t => {
  const config = await fixture(t);
  config.backgroundWorkTimeoutMs = 150;
  const snapshot = config.databasePath + ".at-signal";
  const delivered = Promise.withResolvers<void>();
  let assignmentId = "";
  const service = await launch(config, { execute: async (_, opts) => {
    opts.onSession?.("parent");
    opts.onReady?.();
    opts.onProtocol?.(2);
    // Only a background sub-agent remains after delivery.
    opts.onSubagents?.([{ childKey: randomUUID(), parentId: "parent", sessionId: "child", text: "", state: "running",
      generation: 1, cancelSupported: false }]);
    opts.onPromptTerminal?.("end_turn");
    const result = { text: "parent answer", sessionId: "parent" };
    await opts.onParentDelivered!(result);
    delivered.resolve();
    await new Promise<void>(resolve => opts.signal!.addEventListener("abort", () => {
      // The state a crash right after the stop signal would leave behind.
      using db = new DatabaseSync(config.databasePath);
      db.exec(`VACUUM INTO '${snapshot}'`);
      resolve();
    }, { once: true }));
    throw new ToolAbortError("工具执行已中止");
  } });
  const receipt = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "delegate" }, "bg-restart")).json();
  assignmentId = receipt.assignmentId;
  await delivered.promise;
  const settled = await readState(service, receipt.taskId, 0, "succeeded");
  assert.deepEqual(settled.processFeedback.background, { outcome: "timeout", limitMs: 150 });
  await service.close();
  {
    using db = new DatabaseSync(snapshot);
    assert.equal((db.prepare("SELECT state FROM assignments WHERE id = ?").get(assignmentId) as { state: string }).state, "running");
    setRecoveredExecutionFixture(db, assignmentId);
  }
  const reopened = await launch({ ...config, databasePath: snapshot });
  t.after(reopened.close);
  const recovered = await readState(reopened, receipt.taskId, 0, "succeeded", 200);
  assert.equal(recovered.result.text, "parent answer");
  assert.deepEqual(recovered.processFeedback.background, { outcome: "timeout", limitMs: 150 });
});

test("B07 PA 设备提醒只允许本机当前订阅显式开启，远程不可见，换密钥后重置", async t => {
  const config = await fixture(t);
  const tls = await tlsFixture(config.projects[0].cwd);
  const remote = await reservePort();
  const proxySecret = "pa-push-fixture";
  config.publicOrigin = "https://windrose.example.test";
  config.remotePort = remote.port;
  config.personalAgent = { enabled: true, followUp: true };
  await remote.close();
  const service = await launch(config, { remoteTls: tls, proxySecret, sendPush: async () => assert.fail("未发生停滞") });
  t.after(() => service.close());
  const path = "/api/pa/attention/device";
  const remoteCall = remoteRequests(remote.port, tls.cert);
  const headers = { "x-windrose-proxy-secret": proxySecret, origin: config.publicOrigin };
  const post = (url: string, data: object) => service.request(url, data, randomUUID(), { origin: service.host });
  const read = async () => (await service.request("/api/push")).json();
  const key = createECDH("prime256v1");
  const subscription = { label: "本机", endpoint: "https://fcm.googleapis.com/fcm/send/test-pa",
    keys: { p256dh: key.generateKeys().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
  const { id } = await (await post("/api/push/subscriptions", { ...subscription, paNotifications: true })).json();
  assert.ok(id);
  const choice = { id, subscription, enabled: true };
  assert.equal((await read()).paNotifications, true);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await remoteCall(path, choice, "remote", headers)).status, 404);
  assert.equal((await service.request(path, choice, "cross", { origin: "https://elsewhere.invalid" })).status, 403);
  const rotated = { ...subscription, keys: { ...subscription.keys, auth: randomBytes(16).toString("base64url") } };
  assert.equal((await post(path, { ...choice, subscription: rotated })).status, 409);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.deepEqual(await (await post(path, choice)).json(), { enabled: true });
  assert.equal((await read()).subscriptions[0].paNotifications, true);
  const remoteState = await (await remoteCall("/api/push", undefined, undefined, headers)).json();
  assert.equal(remoteState.paNotifications, undefined);
  assert.equal(remoteState.subscriptions[0].paNotifications, undefined);
  assert.deepEqual(await (await post(path, { ...choice, enabled: false })).json(), { enabled: false });
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await post(path, choice)).status, 200);
  const next = await (await post("/api/push/subscriptions", rotated)).json();
  assert.ok(next.id && next.id !== id);
  assert.equal((await read()).subscriptions[0].paNotifications, undefined);
  assert.equal((await post(path, choice)).status, 409);
});

test("process_parts 拆分迁移跳过坏 JSON、正确计算 hasProcess，且大量活动不挤占正文额度", async t => {
  const config = await fixture(t);
  // 1. Seed a legacy database without process_parts column containing:
  //    - a1: legacy row with activity + result-text (hasProcess = true)
  //    - a2: legacy row with only subagents and empty parts (hasProcess = false)
  //    - a3: legacy row with only result-text and truncated=true (hasProcess = false)
  //    - a4: corrupted JSON in process_feedback (must be skipped without failing startup)
  const a1 = randomUUID(), a2 = randomUUID(), a3 = randomUUID(), a4 = randomUUID();
  const storeInit = new Store(config.databasePath);
  storeInit.close();
  {
    using db = new DatabaseSync(config.databasePath);
    // Drop process_parts to simulate upgrading from a pre-split database.
    db.exec("ALTER TABLE assignment_metrics DROP COLUMN process_parts");
    const now = "2026-12-25T00:00:00.000Z";
    db.prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, ?, ?, ?)").run("legacy-task", "test", "迁移测试", now);
    for (const id of [a1, a2, a3, a4]) {
      db.prepare("INSERT INTO assignments (id, task_id, tool_id, instruction, state) VALUES (?, ?, ?, ?, 'succeeded')")
        .run(id, "legacy-task", "one", "指令 " + id);
      db.prepare("INSERT INTO results (id, assignment_id, text) VALUES (?, ?, ?)").run("r-" + id, id, "正式回复 " + id);
    }
    const insertMetric = db.prepare("INSERT INTO assignment_metrics (assignment_id, finished_at, process_feedback) VALUES (?, ?, ?)");
    insertMetric.run(a1, now, JSON.stringify({
      parts: [
        { type: "data-activity", id: "tool:acp:1", data: { kind: "execute", status: "completed", title: "ls", at: now } },
        { type: "result-text", id: "text:1", start: 0, end: 7 },
      ],
    }));
    insertMetric.run(a2, now, JSON.stringify({
      parts: [],
      subagents: [{ childKey: "c1", sessionId: "s1", parentId: "root", state: "idle", cancelSupported: false, generation: 1, text: "done" }],
    }));
    insertMetric.run(a3, now, JSON.stringify({
      parts: [{ type: "result-text", id: "text:0", start: 0, end: 7 }],
      truncated: true,
    }));
    insertMetric.run(a4, now, "{broken-json");
  }

  // 2. Reopen service: migration must succeed and split valid rows while skipping a4.
  const service = await launch(config, {
    execute: async (_tool, options) => {
      options.onReady?.();
      for (let i = 0; i < 400; i++) {
        options.onActivity?.({ id: `act-${i}`, kind: "execute", status: "completed", title: `cmd-${i}-${"x".repeat(160)}`, at: "2026-12-25T00:00:00.000Z" });
      }
      return { text: "正常交付正文" };
    },
  });
  t.after(() => service.close());

  const migrated = await (await service.request("/api/tasks/legacy-task?view=compact&bodies=none")).json();
  assert.equal(migrated.assignments.length, 4);
  const { bodies } = await (await service.request(`/api/tasks/legacy-task?view=bodies&ids=${a1},${a2},${a3}`)).json();
  assert.equal(bodies[0].processFeedback.hasProcess, true);
  assert.equal(bodies[0].processFeedback.parts, undefined);
  assert.equal(typeof bodies[0].processFeedback.partsVersion, "string");
  assert.equal(bodies[1].processFeedback.hasProcess, false);
  assert.equal(bodies[1].processFeedback.subagents.length, 1);
  assert.equal(bodies[2].processFeedback.hasProcess, false);

  // Cross-site request to process-parts must be rejected with 403 (same as bodies).
  assert.equal((await service.request(`/api/tasks/legacy-task/assignments/${a1}/process-parts`, undefined, undefined,
    { "Sec-Fetch-Site": "cross-site" })).status, 403);
  const loadedA1 = await (await service.request(`/api/tasks/legacy-task/assignments/${a1}/process-parts`)).json();
  assert.equal(loadedA1.parts.length, 2);
  assert.equal(loadedA1.parts[0].data.title, "ls");
  assert.equal(loadedA1.partsVersion, bodies[0].processFeedback.partsVersion);

  // 3. Large activity turns must not crowd out sibling turns in the 256KB compact body budget.
  const first = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "大活动轮 1" }, "big-1")).json();
  await readState(service, first.taskId, 0, "succeeded");
  for (let i = 2; i <= 4; i++) {
    await service.request(`/api/tasks/${first.taskId}/assignments`, { toolId: "one", instruction: `大活动轮 ${i}` }, `big-${i}`);
    await readState(service, first.taskId, i - 1, "succeeded");
  }
  const compact = await (await service.request(`/api/tasks/${first.taskId}?view=compact`)).json();
  assert.equal(compact.assignments.length, 4);
  assert.ok(compact.assignments.every((item: { bodiesLoaded?: boolean }) => item.bodiesLoaded === true),
    "400 条大标题活动拆分后不应挤占同屏正文加载额度");
  const loadedBig = await (await service.request(`/api/tasks/${first.taskId}/assignments/${first.assignmentId}/process-parts`)).json();
  assert.equal(loadedBig.parts.length, 400);
});

test("事件流兜底检查在无主动通知的库写入后 2 秒左右推送新版本，后台重写更新 partsVersion", async t => {
  const config = await fixture(t);
  const delivered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  let liveOpts: ToolOptions | undefined;
  const service = await launch(config, {
    execute: async (_tool, opts) => {
      liveOpts = opts;
      opts.onSession?.("bg-ver");
      opts.onReady?.();
      opts.onProtocol?.(2);
      opts.onActivity?.({ id: "a1", kind: "execute", status: "completed", title: "step 1", at: "2026-12-25T00:00:00Z" });
      opts.onSubagents?.([{ childKey: "c1", sessionId: "child", parentId: "bg-ver", state: "running", generation: 1, cancelSupported: false, text: "" }]);
      opts.onPromptTerminal?.("end_turn");
      const result = { text: "先交付", sessionId: "bg-ver" };
      await opts.onParentDelivered!(result);
      delivered.resolve();
      await finish.promise;
      return result;
    },
  });
  t.after(async () => { finish.resolve(); await service.close(); });

  const { taskId, assignmentId } = await (await service.request("/api/tasks", {
    projectId: "test", toolId: "one", instruction: "后台重写与兜底检查",
  }, "fallback-and-version")).json();
  await delivered.promise;
  const beforeRewrite = await (await service.request(`/api/tasks/${taskId}`)).json();
  const version1 = beforeRewrite.assignments[0].processFeedback.partsVersion;
  assert.ok(typeof version1 === "string");

  // Background subagent finishes -> triggers saveProcessFeedback rewrite -> partsVersion must change.
  liveOpts!.onActivity?.({ id: "a2", kind: "read", status: "completed", title: "step 2", at: "2026-12-25T00:00:02Z" });
  liveOpts!.onSubagents?.([{ childKey: "c1", sessionId: "child", parentId: "bg-ver", state: "idle", stopReason: "end_turn", generation: 1, cancelSupported: false, text: "subagent done" }]);
  finish.resolve();
  const settled = await readState(service, taskId, 0, "succeeded");
  const version2 = settled.processFeedback.partsVersion;
  assert.ok(typeof version2 === "string" && version2 !== version1);
  const partsAfter = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/process-parts`)).json();
  assert.equal(partsAfter.partsVersion, version2);
  assert.equal(partsAfter.parts.filter((p: { type: string }) => p.type === "data-activity").length, 2);

  // Direct DB write (simulating verdict/metrics change without notifyTaskEvent) must be pushed by 2s fallback watcher.
  const stream = await openTaskEventStream(service, taskId);
  try {
    const initial = await stream.nextSnapshot();
    {
      using db = new DatabaseSync(config.databasePath);
      db.prepare("INSERT INTO assignment_verdicts (assignment_id, verdict, reason_tags, note, updated_at) VALUES (?, 'accepted', '[]', 'ok', ?)")
        .run(assignmentId, new Date().toISOString());
    }
    const updated = await stream.nextSnapshot();
    assert.notEqual(updated.version, initial.version);
  } finally {
    await stream.close();
  }
});
