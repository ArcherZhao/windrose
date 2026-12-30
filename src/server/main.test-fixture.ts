import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp, type ServiceConfig } from "./main.ts";

export const tools = ["one", "two"].map(id => ({ id, name: id, command: process.execPath, args: [], acpVersion: 1 as const }));

export const tlsTestName = "windrose-workstation.internal";

const openssl = (args: string[], options?: { cwd: string }) => promisify(execFile)("openssl", args, options);

export async function tlsFixture(directory: string, name = tlsTestName, expired = false, edit?: (template: string) => string) {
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

export async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-workstation-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config: ServiceConfig = {
    port: 0, timeoutMs: 2000, databasePath: join(directory, "service.sqlite"),
    projects: [{ id: "test", name: "Test", cwd: directory }], tools, memory: { enabled: false },
  };
  return config;
}

export function requests(host: string) {
  return (path: string, input?: object, key?: string, headers: Record<string, string> = {}) =>
    fetch(host + path, input ? {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": key!, ...headers },
      body: JSON.stringify(input),
    } : { headers });
}

/** Queue a message against a live turn through the same endpoint used by the workbench. */
export async function enqueueAppend(request: (path: string, input: object, key: string) => Promise<Response>,
  { taskId, assignmentId }: { taskId: string; assignmentId: string }, instruction: string, toolId = "one") {
  const queued = await request(`/api/tasks/${taskId}/assignments`,
    { toolId, instruction, resumeFromAssignmentId: assignmentId }, randomUUID());
  assert.equal(queued.status, 201, await queued.clone().text());
  const queuedAssignmentId = (await queued.json()).assignmentId as string;
  return { url: `/api/assignments/${queuedAssignmentId}/append`, input: { runningAssignmentId: assignmentId }, queuedAssignmentId };
}

export function remoteRequests(port: number, cert: Buffer, servername = tlsTestName, timeoutMs = 4000) {
  return (path: string, input?: object, key?: string, headers: Record<string, string> = {}) => {
    const body = input && JSON.stringify(input);
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest({
        hostname: "127.0.0.1", port, path, ca: cert, servername, agent: false,
        method: body ? "POST" : "GET",
        headers: body ? {
          "Content-Type": "application/json", "Idempotency-Key": key!, "Content-Length": Buffer.byteLength(body), ...headers,
        } : headers,
        signal: AbortSignal.timeout(timeoutMs),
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

export function liveText(entry: { parts?: { type: string; text?: string }[] } | undefined) {
  return (entry?.parts ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join("");
}

export async function eventSnapshot(service: { host: string } | string, taskId: string, headers: Record<string, string> = {}) {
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

export async function openTaskEventStream(service: { host: string } | string, taskId: string, headers: Record<string, string> = {}) {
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

export function remoteEventSnapshot(port: number, cert: Buffer, taskId: string, headers: Record<string, string> = {}, servername = tlsTestName) {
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

export async function launch(config: ServiceConfig, options?: Parameters<typeof createApp>[1]) {
  // Existing fixtures speak ACP v1. Tests exercising negotiation opt in explicitly.
  const app = createApp({ ...config, tools: config.tools.map(tool => ({ acpVersion: 1, ...tool })) }, options);
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  return {
    host,
    close: () => app.close(),
    request: requests(host),
  };
}

export async function reservePort() {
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

export async function readState(service: Pick<Awaited<ReturnType<typeof launch>>, "request">, task: string, index: number, state: string, attempts = 400) {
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

export function setRecoveredExecutionFixture(db: DatabaseSync, assignmentId: string) {
  // The mock adapter did not spawn a process. Supply a managed PID which cannot exist on macOS or Linux.
  db.prepare("UPDATE assignments SET pid = 2147483647 WHERE id = ?").run(assignmentId);
  db.prepare(`INSERT INTO assignment_execution_checkpoints (assignment_id, updated_at, execution_token)
    VALUES (?, ?, ?) ON CONFLICT(assignment_id) DO UPDATE SET execution_token = excluded.execution_token`)
    .run(assignmentId, new Date().toISOString(), randomUUID());
}

export const projectManagement = "/api/project-management";

export const projectRegistrations = projectManagement + "/projects";

export async function gatewayFixture(t: TestContext, receive: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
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

export function gatewayJson(response: ServerResponse, status: number, body: object,
  headers: Record<string, string> = {}) {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
}

export async function relayWorkspace(t: TestContext, origin: string, config?: ServiceConfig) {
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

export async function readWorkspaceBinding(host: string, instanceId = "pc") {
  const response = await fetch(`${host}/w/${instanceId}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  const value = /<meta name="windrose-target-binding" content="([a-f0-9]{64})">/.exec(html)?.[1];
  assert.ok(value);
  return { html, headers: { "X-Windrose-Target-Binding": value } };
}

export const screenshot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGMUUHBgYGBgYgADKAUACHQAdh0rrDoAAAAASUVORK5CYII=", "base64");

export const screenshotPath = "/api/projects/test/input-images?name=screen.png";

export function uploadScreenshot(host: string, data = screenshot, headers: Record<string, string> = {}) {
  return fetch(host + screenshotPath, { method: "POST", body: data, headers: { "Content-Type": "image/png", ...headers } });
}
