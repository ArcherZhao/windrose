import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createApp, type ServiceConfig } from "./main.ts";
import { deviceWorkstationRoutes } from "./remote-workstations.ts";
import { localApprovalHeader } from "./local-approval.ts";
import { expectedWorkstationHeader } from "./request-input.ts";
import { ToolAbortError } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import type { AcpAuthMethod, ToolAuthCapability } from "../tools/acp-auth.ts";

const openssl = promisify(execFile).bind(undefined, "openssl");

async function tlsFixture(directory: string) {
  const location = await mkdtemp(join(directory, "tls-"));
  const certPath = join(location, "workstation.crt");
  const keyPath = join(location, "workstation.key");
  const template = fileURLToPath(new URL("../../deploy/workstation-tls.cnf", import.meta.url));
  await openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", keyPath, "-days", "1", "-config", template, "-out", certPath]);
  await chmod(keyPath, 0o600);
  return { certPath, keyPath, cert: await readFile(certPath) };
}

function makeCodexMethods(envConfigured = false): AcpAuthMethod[] {
  return [
    { id: "chat-gpt", name: "ChatGPT", kind: "agent", executionMode: "local_agent" },
    { id: "api-key", name: "API Key", kind: "agent", executionMode: "local_agent", envConfigured },
  ];
}

function makeAuthCapability(methods: AcpAuthMethod[], canLogout = true): ToolAuthCapability {
  return {
    supported: methods.length > 0 || canLogout,
    canLogout,
    methods: methods.map(({ args: _args, ...rest }) => rest),
  };
}

function makeHandshake(methods: AcpAuthMethod[], overrides: Record<string, unknown> = {}) {
  return {
    agent: "@agentclientprotocol/codex-acp",
    version: "2.18.0",
    protocolVersion: 2,
    authMethods: methods.length,
    authMethodList: methods,
    canLogout: true,
    authCapability: makeAuthCapability(methods, true),
    sessionList: true,
    sessionResume: true,
    sessionClose: true,
    sessionFork: true,
    imagePrompt: false,
    authStatus: true as const,
    quotaStatus: true as const,
    auth: { state: "authenticated" as const, accounts: [{ label: "acct-a@example.test", active: true }] },
    accountSections: [
      { title: "ACP 认证状态", source: "ACP auth/status", state: "available" as const, checkedAt: new Date().toISOString(),
        metrics: [{ label: "登录状态", value: "已认证" }] },
    ],
    accountSummary: { authState: "authenticated" as const, quotaExhausted: false },
    ...overrides,
  };
}

async function baseConfig(t: TestContext, extra: Partial<ServiceConfig> = {}): Promise<ServiceConfig> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "windrose-tool-auth-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    port: 0,
    timeoutMs: 5000,
    databasePath: join(dir, "service.sqlite"),
    projects: [{ id: "p1", name: "P1", cwd: dir }],
    tools: [
      { id: "codex", name: "Codex", command: process.execPath, args: [], acpVersion: 2 },
      { id: "other", name: "Other", command: process.execPath, args: [], acpVersion: 1 },
    ],
    memory: { enabled: false },
    ...extra,
  };
}

async function launch(
  t: TestContext,
  config: ServiceConfig,
  options: Parameters<typeof createApp>[1] = {},
) {
  const announced: string[] = [];
  const service = createApp(config, {
    localApproval: { dialog: null, announce: code => announced.push(code) },
    ...options,
  });
  t.after(() => service.close());
  const address = await service.listen({ host: "127.0.0.1", port: 0 });
  const origin = address;
  const req = (path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) =>
    fetch(origin + path, {
      method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
      headers: {
        Origin: origin,
        Connection: "close",
        ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });

  async function unlockLocal() {
    const start = await req("/api/local-approval/challenge", { method: "POST", body: {} });
    assert.equal(start.status, 201);
    const { challengeId } = await start.json() as { challengeId: string };
    const code = announced.at(-1);
    assert.ok(code);
    const settle = await req(`/api/local-approval/challenge/${challengeId}`, { method: "POST", body: { code } });
    assert.equal(settle.status, 200);
    const { token } = await settle.json() as { token: string };
    return token;
  }

  const bootstrap = await (await req("/api/bootstrap")).json() as { workstationUuid: string };
  return { service, origin, req, unlockLocal, workstationUuid: bootstrap.workstationUuid, announced };
}

async function waitForAuthState(
  req: (path: string, init?: { headers?: Record<string, string> }) => Promise<Response>,
  toolId: string,
  headers: Record<string, string>,
  expectedStates: readonly string[],
) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const res = await req(`/api/tools/${toolId}/auth`, { headers });
    assert.equal(res.status, 200);
    const data = await res.json() as { operation?: { state: string; [key: string]: unknown } };
    if (data.operation && expectedStates.includes(data.operation.state)) return data;
    await delay(20);
  }
  throw new Error(`Timed out waiting for auth state ${expectedStates.join("/")}`);
}

test("localToolAuth decouples from localToolApprovals without breaking remoteToolApprovals, and routes stay out of relay/device manifests", async t => {
  // Verify deviceWorkstationRoutes excludes all /api/tools/:id/auth* paths
  assert.equal(deviceWorkstationRoutes.some(route => route.path.includes("/auth")), false);

  const dir = await realpath(await mkdtemp(join(tmpdir(), "windrose-tool-auth-remote-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tls = await tlsFixture(dir);
  const proxySecret = randomBytes(32).toString("hex");
  const publicOrigin = "https://windrose.example.test";
  const remotePort = 18_000 + Math.floor(Math.random() * 20_000);

  const methods = makeCodexMethods(false);
  const config = await baseConfig(t, {
    localToolApprovals: false,
    localToolAuth: true,
    remoteToolApprovals: true,
    publicOrigin,
    remotePort,
    remoteWorkstations: { origin: publicOrigin, credentialsFile: join(dir, "creds.json") },
  });
  await writeFile(join(dir, "creds.json"), JSON.stringify({ token: "dev-token" }));

  const { req, unlockLocal, workstationUuid } = await launch(t, config, {
    proxySecret,
    remoteTls: { certPath: tls.certPath, keyPath: tls.keyPath },
    readHandshake: async () => makeHandshake(methods),
    runAgentAuth: async () => ({
      protocolVersion: 2,
      auth: { state: "authenticated", accounts: [{ label: "acct-b@example.test", active: true }] },
      accountSummary: { authState: "authenticated" },
    }),
  });

  // 1. Local bootstrap BEFORE unlock: no localApprovalUnlock, no toolApprovals, toolAuth needs unlock
  const localBefore = await (await req("/api/bootstrap")).json() as {
    toolApprovals?: boolean; localApprovalUnlock?: boolean;
    capabilities: { toolAuth: { enabled: boolean; reason?: string } };
  };
  assert.equal(localBefore.toolApprovals, undefined);
  assert.equal(localBefore.localApprovalUnlock, undefined);
  assert.deepEqual(localBefore.capabilities.toolAuth, { enabled: false, reason: "local_unlock_required" });

  // Local locked requests fail with 403 LOCAL_APPROVAL_REQUIRED
  const lockedAuth = await req("/api/tools/codex/auth");
  assert.equal(lockedAuth.status, 403);
  assert.equal((await lockedAuth.json() as { errorCode: string }).errorCode, "LOCAL_APPROVAL_REQUIRED");

  // 2. Unlock local gate -> toolAuth enabled, STILL no local toolApprovals
  const token = await unlockLocal();
  const authHeaders = { [localApprovalHeader]: token, [expectedWorkstationHeader]: workstationUuid };
  const localAfter = await (await req("/api/bootstrap", { headers: { [localApprovalHeader]: token } })).json() as {
    toolApprovals?: boolean; localApprovalUnlock?: boolean;
    capabilities: { toolAuth: { enabled: boolean; reason?: string } };
  };
  assert.equal(localAfter.toolApprovals, undefined);
  assert.equal(localAfter.localApprovalUnlock, undefined);
  assert.deepEqual(localAfter.capabilities.toolAuth, { enabled: true });

  // Missing expectedWorkstationHeader rejected with 400; wrong UUID rejected with 409
  const noUuid = await req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" }, headers: { [localApprovalHeader]: token },
  });
  assert.equal(noUuid.status, 400);
  const wrongUuid = await req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" },
    headers: { [localApprovalHeader]: token, [expectedWorkstationHeader]: randomUUID() },
  });
  assert.equal(wrongUuid.status, 409);

  // Local relay /w/:instanceId/api/tools/:id/auth* is NOT registered (404)
  const relayRes = await req("/w/mac-1/api/tools/codex/auth");
  assert.equal(relayRes.status, 404);

  // 3. Direct remote request via HTTPS listener:
  //    - remoteToolApprovals still works (bootstrap.toolApprovals === true)
  //    - toolAuth reports local_only
  //    - /api/tools/codex/auth* returns 403 TOOL_AUTH_LOCAL_ONLY
  //    - /api/tools/codex/status returns auth capabilities ONLY, never operation
  const remoteCall = (path: string, method = "GET", payload?: unknown) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
    const bodyText = payload !== undefined ? JSON.stringify(payload) : undefined;
    const r = httpsRequest({
      host: "127.0.0.1", port: remotePort, path, method, ca: tls.cert, servername: "windrose-workstation.internal",
      headers: {
        "x-windrose-proxy-secret": proxySecret,
        Origin: publicOrigin,
        "Sec-Fetch-Site": "same-origin",
        ...(bodyText ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(bodyText) } : {}),
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      }));
    });
    r.on("error", reject);
    if (bodyText) r.write(bodyText);
    r.end();
  });

  const remoteBootstrap = await remoteCall("/api/bootstrap");
  assert.equal(remoteBootstrap.status, 200);
  assert.equal(remoteBootstrap.body.toolApprovals, true);
  assert.deepEqual((remoteBootstrap.body.capabilities as { toolAuth: unknown }).toolAuth, { enabled: false, reason: "local_only" });

  // The local approval gate is enabled here, but its routes must stay unreachable from the remote entry.
  const challengePath = "/api/local-approval/challenge/" + randomUUID();
  for (const [path, method, payload] of [
    ["/api/local-approval/challenge", "POST", {}],
    [challengePath, "POST", { code: "AAAA-AAAA" }],
    [challengePath, "DELETE"],
    ["/api/local-approval", "DELETE"],
  ] as const) {
    assert.deepEqual(await remoteCall(path, method, payload), { status: 404, body: { error: "未找到入口" } }, `${method} ${path}`);
  }

  const remoteAuthGet = await remoteCall("/api/tools/codex/auth");
  assert.equal(remoteAuthGet.status, 403);
  assert.equal(remoteAuthGet.body.errorCode, "TOOL_AUTH_LOCAL_ONLY");

  for (const [action, payload] of [
    ["login", { methodId: "chat-gpt" }], ["logout", {}], ["cancel", { operationId: randomUUID() }],
  ] as const) {
    const denied = await remoteCall(`/api/tools/codex/auth/${action}`, "POST", payload);
    assert.equal(denied.status, 403, action);
    assert.equal(denied.body.errorCode, "TOOL_AUTH_LOCAL_ONLY", action);
  }

  // Start a local login so there is an operation in memory, then verify /status NEVER returns operation
  const started = await req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" }, headers: authHeaders,
  });
  assert.equal(started.status, 202);
  await waitForAuthState(req, "codex", { [localApprovalHeader]: token }, ["succeeded"]);

  const remoteStatus = await remoteCall("/api/tools/codex/status?projectId=p1");
  assert.equal(remoteStatus.status, 200);
  const authInfo = remoteStatus.body.auth as Record<string, unknown>;
  assert.equal(authInfo.supported, true);
  assert.equal("operation" in authInfo, false);
});

test("localToolAuth disabled returns LOCAL_TOOL_AUTH_DISABLED; switchAccount checks envConfigured, handles half-failure, and async logout works", async t => {
  // 1. Disabled by default when both localToolApprovals and localToolAuth are false
  const disabled = await launch(t, await baseConfig(t, { localToolApprovals: false, localToolAuth: false }));
  const disabledBoot = await (await disabled.req("/api/bootstrap")).json() as {
    capabilities: { toolAuth: { enabled: boolean; reason?: string } };
  };
  assert.deepEqual(disabledBoot.capabilities.toolAuth, { enabled: false, reason: "local_disabled" });
  const disabledRes = await disabled.req("/api/tools/codex/auth");
  assert.equal(disabledRes.status, 403);
  assert.equal((await disabledRes.json() as { errorCode: string }).errorCode, "LOCAL_TOOL_AUTH_DISABLED");

  // 2. Enabled: test env precheck before logout, switch half-failure, async logout
  const methods = makeCodexMethods(false);
  let logoutCalls = 0;
  let loginShouldFail = false;

  const env = await launch(t, await baseConfig(t, { localToolAuth: true }), {
    readHandshake: async () => makeHandshake(methods),
    runAgentAuth: async (_tool, opts) => {
      if (opts.action === "logout") {
        logoutCalls++;
        return {
          protocolVersion: 2,
          auth: { state: "unauthenticated", accounts: [] },
          accountSummary: { authState: "unauthenticated" },
        };
      }
      if (opts.switchAccount) {
        logoutCalls++;
        opts.onLoggedOutPrevious?.();
      }
      if (loginShouldFail) throw new ToolFailure("浏览器回调失败");
      return {
        protocolVersion: 2,
        auth: { state: "authenticated", accounts: [{ label: "new@example.test", active: true }] },
        accountSummary: { authState: "authenticated" },
        ...(opts.switchAccount ? { loggedOutPrevious: true } : {}),
      };
    },
  });

  const token = await env.unlockLocal();
  const headers = { [localApprovalHeader]: token, [expectedWorkstationHeader]: env.workstationUuid };

  // Switch to api-key without env -> 409 TOOL_AUTH_ENV_MISSING BEFORE calling logout
  const envMissing = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "api-key", switchAccount: true }, headers,
  });
  assert.equal(envMissing.status, 409);
  assert.equal((await envMissing.json() as { errorCode: string }).errorCode, "TOOL_AUTH_ENV_MISSING");
  assert.equal(logoutCalls, 0);

  // Switch to chat-gpt where logout succeeds then login fails -> loggedOutPrevious + unauthenticated alert
  loginShouldFail = true;
  const halfFail = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt", switchAccount: true }, headers,
  });
  assert.equal(halfFail.status, 202);
  const settledFail = await waitForAuthState(env.req, "codex", { [localApprovalHeader]: token }, ["failed"]);
  assert.equal(settledFail.operation?.loggedOutPrevious, true);
  assert.match(String(settledFail.operation?.error), /原账号已退出/);
  assert.equal((settledFail.accountSummary as { authState?: string })?.authState, "unauthenticated");

  // Async logout returns 202 and settles to succeeded
  const logoutRes = await env.req("/api/tools/codex/auth/logout", {
    method: "POST", body: { projectId: "p1" }, headers,
  });
  assert.equal(logoutRes.status, 202);
  const settledLogout = await waitForAuthState(env.req, "codex", { [localApprovalHeader]: token }, ["succeeded"]);
  assert.equal(settledLogout.operation?.action, "logout");
});

test("a failed capability probe asks to retry instead of reporting the method unsupported", async t => {
  let fail = true;
  const env = await launch(t, await baseConfig(t, { localToolAuth: true }), {
    readHandshake: async () => {
      if (fail) throw new ToolFailure("握手超时");
      return makeHandshake(makeCodexMethods(false));
    },
    runAgentAuth: async () => ({ protocolVersion: 2, auth: { state: "authenticated", accounts: [] } }),
  });
  const token = await env.unlockLocal();
  const headers = { [localApprovalHeader]: token, [expectedWorkstationHeader]: env.workstationUuid };
  const unavailable = await env.req("/api/tools/codex/auth/login", { method: "POST", body: { methodId: "chat-gpt" }, headers });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json() as { errorCode: string }).errorCode, "TOOL_AUTH_CAPABILITIES_UNAVAILABLE");
  const logout = await env.req("/api/tools/codex/auth/logout", { method: "POST", body: {}, headers });
  assert.equal(logout.status, 503);
  fail = false;
  const accepted = await env.req("/api/tools/codex/auth/login", { method: "POST", body: { methodId: "chat-gpt" }, headers });
  assert.equal(accepted.status, 202);
});

test("auth blocks concurrent dispatches via store.claim without blocking other tools, and resumes scheduling after auth settles", async t => {
  const methods = makeCodexMethods(false);
  const authGate = Promise.withResolvers<void>();
  const executedTools: string[] = [];

  const env = await launch(t, await baseConfig(t, { localToolAuth: true }), {
    readHandshake: async () => makeHandshake(methods),
    runAgentAuth: async (_tool, opts) => {
      await authGate.promise;
      if (opts.signal?.aborted) throw new ToolAbortError("认证已取消");
      return {
        protocolVersion: 2,
        auth: { state: "authenticated", accounts: [{ label: "acct@example.test", active: true }] },
        accountSummary: { authState: "authenticated" },
      };
    },
    execute: async (_tool, opts) => {
      executedTools.push(opts.toolId ?? "unknown");
      return { text: `ok-${opts.toolId}`, sessionId: `s-${opts.toolId}` };
    },
  });

  const token = await env.unlockLocal();
  const headers = { [localApprovalHeader]: token, [expectedWorkstationHeader]: env.workstationUuid };

  // Start long-running auth for codex
  const started = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" }, headers,
  });
  assert.equal(started.status, 202);

  // Concurrent auth for same tool -> 409 TOOL_AUTH_BUSY
  const dup = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" }, headers,
  });
  assert.equal(dup.status, 409);
  assert.equal((await dup.json() as { errorCode: string }).errorCode, "TOOL_AUTH_BUSY");

  // Queue a dispatch for codex (should stay queued) AND a dispatch for other (should run immediately!)
  const codexTask = await (await env.req("/api/tasks", {
    method: "POST", body: { projectId: "p1", toolId: "codex", instruction: "wait for auth" },
    headers: { "Idempotency-Key": "k-codex-1" },
  })).json() as { taskId: string };
  const otherTask = await (await env.req("/api/tasks", {
    method: "POST", body: { projectId: "p1", toolId: "other", instruction: "run immediately" },
    headers: { "Idempotency-Key": "k-other-1" },
  })).json() as { taskId: string };

  // Wait for `other` to succeed while `codex` auth is still running
  const deadline = Date.now() + 3000;
  let otherDone = false;
  while (Date.now() < deadline) {
    const detail = await (await env.req(`/api/tasks/${otherTask.taskId}`)).json() as { assignments: { state: string }[] };
    if (detail.assignments[0]?.state === "succeeded") {
      otherDone = true;
      break;
    }
    await delay(20);
  }
  assert.equal(otherDone, true);
  assert.deepEqual(executedTools, ["other"]);

  const codexStillQueued = await (await env.req(`/api/tasks/${codexTask.taskId}`)).json() as { assignments: { state: string }[] };
  assert.equal(codexStillQueued.assignments[0]?.state, "queued");

  // Complete codex auth -> queued codex dispatch automatically wakes up and succeeds
  authGate.resolve();
  await waitForAuthState(env.req, "codex", { [localApprovalHeader]: token }, ["succeeded"]);
  const deadline2 = Date.now() + 3000;
  let codexDone = false;
  while (Date.now() < deadline2) {
    const detail = await (await env.req(`/api/tasks/${codexTask.taskId}`)).json() as { assignments: { state: string }[] };
    if (detail.assignments[0]?.state === "succeeded") {
      codexDone = true;
      break;
    }
    await delay(20);
  }
  assert.equal(codexDone, true);
  assert.deepEqual(executedTools, ["other", "codex"]);
});

test("authEpoch isolates in-flight status/handshake/settings probes and keeps old settingsProbes awaited on close", async t => {
  const methods = makeCodexMethods(false);
  let accountLabel = "old@example.test";
  let modelLabel = "old-model";
  const oldSettingsGate = Promise.withResolvers<void>();
  let settingsCalls = 0;
  let oldSettingsResolved = false;

  const env = await launch(t, await baseConfig(t, { localToolAuth: true }), {
    readHandshake: async () => makeHandshake(methods, {
      auth: { state: "authenticated", accounts: [{ label: accountLabel, active: true }] },
    }),
    readSettings: async () => {
      const callIndex = ++settingsCalls;
      if (callIndex === 1) {
        await oldSettingsGate.promise;
        oldSettingsResolved = true;
        return {
          model: { id: "model", name: "Model", current: "old-model", choices: [{ value: "old-model", label: "Old Model" }] },
          sessionOptions: [],
        };
      }
      return {
        model: { id: "model", name: "Model", current: modelLabel, choices: [{ value: modelLabel, label: "New Model" }] },
        sessionOptions: [],
      };
    },
    runAgentAuth: async () => {
      accountLabel = "new@example.test";
      modelLabel = "new-model";
      return {
        protocolVersion: 2,
        auth: { state: "authenticated", accounts: [{ label: accountLabel, active: true }] },
        accountSummary: { authState: "authenticated" },
      };
    },
  });

  const token = await env.unlockLocal();
  const headers = { [localApprovalHeader]: token, [expectedWorkstationHeader]: env.workstationUuid };

  // 1. Start slow pre-switch /api/tool-options probe (call #1)
  const slowOldOptions = env.req("/api/tool-options?projectId=p1&toolId=codex");
  await delay(30);
  assert.equal(settingsCalls, 1);

  // 2. Switch account -> authEpoch bumps
  const switched = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt", switchAccount: true }, headers,
  });
  assert.equal(switched.status, 202);
  await waitForAuthState(env.req, "codex", { [localApprovalHeader]: token }, ["succeeded"]);

  // 3. Post-switch /api/tool-options starts a NEW probe (call #2) instead of reusing call #1!
  const newOptionsRes = await env.req("/api/tool-options?projectId=p1&toolId=codex");
  assert.equal(newOptionsRes.status, 200);
  const newOptions = await newOptionsRes.json() as { model: { current: string } };
  assert.equal(newOptions.model.current, "new-model");
  assert.equal(settingsCalls, 2);

  // 4. Start closing service while call #1 is STILL pending -> onClose waits for call #1!
  let closed = false;
  const closingPromise = env.service.close().then(() => { closed = true; });
  await delay(50);
  assert.equal(closed, false);

  // Release call #1 -> service close finishes cleanly
  oldSettingsGate.resolve();
  const oldRes = await slowOldOptions;
  await oldRes.text();
  await closingPromise;
  assert.equal(oldSettingsResolved, true);
  assert.equal(closed, true);
});

test("dispatch auth failure marks unauthenticated and preserves same-run quota update", async t => {
  const methods = makeCodexMethods(false);
  let runKind: "bare-auth-fail" | "quota-then-auth-fail" = "bare-auth-fail";

  const env = await launch(t, await baseConfig(t, { localToolAuth: true }), {
    readHandshake: async () => makeHandshake(methods, {
      quota: {
        pools: [{
          poolId: "weekly", label: "Weekly", state: "available" as const,
          meters: [{ meterId: "w", label: "Weekly limit", usedPercent: 50 }],
        }],
      },
      accountSummary: { authState: "authenticated" as const, quotaExhausted: false, quotaRemainingSummary: "Weekly limit剩余 50%" },
    }),
    execute: async (_tool, opts) => {
      if (runKind === "quota-then-auth-fail") {
        opts.onQuotaStatusUpdate?.({
          pools: [{
            poolId: "weekly", label: "Weekly", state: "exhausted",
            meters: [{ meterId: "w", label: "Weekly limit", usedPercent: 100, status: "exceeded", resetsAt: "2099-05-01T00:00:00.000Z" }],
          }],
        });
      }
      throw new ToolFailure("工具执行失败（需要身份认证）", false, "running", true);
    },
  });

  // Prime cache with stale authenticated + quotaRemainingSummary
  const initStatus = await (await env.req("/api/tools/codex/status?projectId=p1")).json() as {
    accountSummary?: { authState?: string; quotaRemainingSummary?: string };
  };
  assert.equal(initStatus.accountSummary?.authState, "authenticated");
  assert.ok(initStatus.accountSummary?.quotaRemainingSummary);

  // Run 1: bare auth failure clears stale quota and sets unauthenticated
  const t1 = await (await env.req("/api/tasks", {
    method: "POST", body: { projectId: "p1", toolId: "codex", instruction: "fail 1" },
    headers: { "Idempotency-Key": "k-auth-fail-1" },
  })).json() as { taskId: string };
  for (let i = 0; i < 100; i++) {
    const detail = await (await env.req(`/api/tasks/${t1.taskId}`)).json() as {
      assignments: { state: string }[]; accountAlerts?: Record<string, { authState?: string; quotaRemainingSummary?: string }>;
    };
    if (detail.assignments[0]?.state === "failed") {
      assert.equal(detail.accountAlerts?.codex?.authState, "unauthenticated");
      assert.equal(detail.accountAlerts?.codex?.quotaRemainingSummary, undefined);
      break;
    }
    await delay(20);
  }

  // Run 2: same-run quota exhausted + auth failure preserves quotaExhausted AND sets unauthenticated
  runKind = "quota-then-auth-fail";
  const t2 = await (await env.req("/api/tasks", {
    method: "POST", body: { projectId: "p1", toolId: "codex", instruction: "fail 2" },
    headers: { "Idempotency-Key": "k-auth-fail-2" },
  })).json() as { taskId: string };
  for (let i = 0; i < 100; i++) {
    const detail = await (await env.req(`/api/tasks/${t2.taskId}`)).json() as {
      assignments: { state: string }[]; accountAlerts?: Record<string, { authState?: string; quotaExhausted?: boolean }>;
    };
    if (detail.assignments[0]?.state === "failed") {
      assert.equal(detail.accountAlerts?.codex?.authState, "unauthenticated");
      assert.equal(detail.accountAlerts?.codex?.quotaExhausted, true);
      break;
    }
    await delay(20);
  }
});

test("cancel awaits cleanup, queued dispatch blocks auth, and account change clears stale observedAccountCache", async t => {
  const methods = makeCodexMethods(false);
  let cancelObserved = false;
  let mode: "hang" | "login-no-quota" | "login-no-auth" = "hang";
  const dispatchGate = Promise.withResolvers<void>();

  const env = await launch(t, await baseConfig(t, { localToolAuth: true, localToolApprovals: false }), {
    readHandshake: async () => makeHandshake(methods, {
      authStatus: mode === "login-no-auth" ? undefined : true,
      auth: mode === "login-no-auth" ? undefined : { state: "authenticated", accounts: [{ label: "a@test", active: true }] },
      quota: {
        pools: [{ poolId: "weekly", state: "exhausted" as const, meters: [{ meterId: "w", usedPercent: 100, status: "exceeded" }] }],
      },
      accountSummary: { authState: "authenticated" as const, quotaExhausted: true },
    }),
    runAgentAuth: async (_tool, opts) => {
      if (mode === "hang") {
        await new Promise<void>((_, reject) => {
          opts.signal?.addEventListener("abort", () => {
            cancelObserved = true;
            reject(new ToolAbortError("认证已取消"));
          }, { once: true });
        });
      }
      if (mode === "login-no-auth") {
        return { protocolVersion: 2 };
      }
      return {
        protocolVersion: 2,
        auth: { state: "authenticated", accounts: [{ label: "b@test", active: true }] },
        accountSummary: { authState: "authenticated" },
      };
    },
    execute: async () => {
      await dispatchGate.promise;
      return { text: "ok", sessionId: "s1" };
    },
  });

  const token = await env.unlockLocal();
  const headers = { [localApprovalHeader]: token, [expectedWorkstationHeader]: env.workstationUuid };

  // 1. Unlocked localToolAuth token does NOT grant local approval when localToolApprovals is false
  const forbiddenApproval = await env.req(`/api/assignments/${randomUUID()}/approvals/${randomUUID()}`, {
    method: "POST", body: { decision: "deny" }, headers: { [localApprovalHeader]: token },
  });
  assert.equal(forbiddenApproval.status, 403);

  // 2. Cancel awaits cleanup and returns settled state: "cancelled"; repeating returns 409 TOOL_AUTH_INACTIVE
  const started = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt" }, headers,
  });
  assert.equal(started.status, 202);
  const { operation } = await started.json() as { operation: { operationId: string } };
  const cancelledRes = await env.req("/api/tools/codex/auth/cancel", {
    method: "POST", body: { operationId: operation.operationId }, headers,
  });
  assert.equal(cancelledRes.status, 200);
  const cancelledBody = await cancelledRes.json() as { operation: { state: string } };
  assert.equal(cancelledBody.operation.state, "cancelled");
  assert.equal(cancelObserved, true);

  const inactiveCancel = await env.req("/api/tools/codex/auth/cancel", {
    method: "POST", body: { operationId: operation.operationId }, headers,
  });
  assert.equal(inactiveCancel.status, 409);
  assert.equal((await inactiveCancel.json() as { errorCode: string }).errorCode, "TOOL_AUTH_INACTIVE");

  // 3. Switching from account with quotaExhausted clears old quota from observedAccountCache
  const primed = await (await env.req("/api/tools/codex/status?projectId=p1")).json() as {
    accountSummary?: { quotaExhausted?: boolean };
  };
  assert.equal(primed.accountSummary?.quotaExhausted, true);

  mode = "login-no-quota";
  const switched = await env.req("/api/tools/codex/auth/login", {
    method: "POST", body: { methodId: "chat-gpt", switchAccount: true }, headers,
  });
  assert.equal(switched.status, 202);
  const afterSwitch = await waitForAuthState(env.req, "codex", { [localApprovalHeader]: token }, ["succeeded"]);
  assert.equal((afterSwitch.accountSummary as { quotaExhausted?: boolean })?.quotaExhausted, undefined);

  // 4. Active/queued dispatch blocks auth with 409 TOOL_AUTH_DISPATCH_ACTIVE
  const taskRes = await env.req("/api/tasks", {
    method: "POST", body: { projectId: "p1", toolId: "codex", instruction: "busy" },
    headers: { "Idempotency-Key": "k-busy-1" },
  });
  assert.equal(taskRes.status, 201);
  const blocked = await env.req("/api/tools/codex/auth/logout", {
    method: "POST", body: { projectId: "p1" }, headers,
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as { errorCode: string }).errorCode, "TOOL_AUTH_DISPATCH_ACTIVE");

  dispatchGate.resolve();
});
