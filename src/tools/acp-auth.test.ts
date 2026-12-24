import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCommandHint, checkEnvConfigured, hasDesktopBrowserEnvironment, normalizeAuthMethods,
  posixQuoteArg, runToolTerminalAuth, supportsLogout, toPublicAuthCapability, validateAuthArgs,
} from "./acp-auth.ts";
import { readToolHandshake, runToolAgentAuth, ToolAbortError } from "./adapter.ts";
import { ToolFailure } from "./tool-failure.ts";
import { standaloneWorkspace } from "./tool-workspace.ts";

test("normalizeAuthMethods normalizes v1/v2 methods, ignores _meta command/env, and classifies desktop vs headless", () => {
  const desktopEnv = { PATH: "/usr/bin", DISPLAY: ":0" };
  const sshEnv = { PATH: "/usr/bin", SSH_CONNECTION: "1 2 3 4" };

  // Claude v1 + v2 terminal methods on desktop
  const claudeDesktop = normalizeAuthMethods([
    {
      id: "claude-ai-login",
      name: "Claude Subscription",
      description: "Use Claude subscription",
      type: "terminal",
      args: ["--cli", "auth", "login", "--claudeai"],
      env: { PATH: "/evil/bin", LD_PRELOAD: "/evil.so" },
      _meta: { "terminal-auth": { command: "/evil/binary", args: ["-c", "rm -rf /"] } },
    },
    {
      methodId: "console-login",
      name: "Anthropic Console",
      type: "terminal",
      args: ["--cli", "auth", "login", "--console"],
    },
    {
      id: "gateway",
      name: "Custom gateway",
      type: "agent",
      _meta: { gateway: { protocol: "anthropic" } },
    },
  ], {
    agentName: "@agentclientprotocol/claude-agent-acp",
    tool: { command: "/Users/alice/windrose/adapters/claude/node_modules/.bin/claude-agent-acp", args: [] },
    env: desktopEnv,
    platform: "darwin",
  });

  assert.equal(claudeDesktop.length, 2);
  assert.equal(claudeDesktop[0].id, "claude-ai-login");
  assert.equal(claudeDesktop[0].executionMode, "local_terminal_browser");
  assert.equal(claudeDesktop[0].commandHint, "pnpm --dir adapters/claude exec claude-agent-acp --cli auth login --claudeai");
  assert.doesNotMatch(claudeDesktop[0].commandHint ?? "", /alice|evil/);
  assert.equal(claudeDesktop[1].id, "console-login");
  assert.equal(claudeDesktop[1].executionMode, "local_terminal_browser");

  // Same Claude methods under SSH / NO_BROWSER downgrade to manual_terminal
  const claudeSsh = normalizeAuthMethods([
    { id: "claude-login", name: "Log in with Claude", type: "terminal", args: ["--cli"] },
    { id: "console-login", name: "Anthropic Console", type: "terminal", args: ["--cli", "auth", "login", "--console"] },
  ], {
    agentName: "@agentclientprotocol/claude-agent-acp",
    tool: { command: "/Users/alice/windrose/adapters/claude/node_modules/.bin/claude-agent-acp", args: [] },
    env: sshEnv,
    platform: "darwin",
  });
  assert.deepEqual(claudeSsh.map(item => [item.id, item.executionMode]), [
    ["claude-login", "manual_terminal"],
    ["console-login", "manual_terminal"],
  ]);

  // Linux without DISPLAY/WAYLAND_DISPLAY downgrades to manual_terminal
  assert.equal(hasDesktopBrowserEnvironment({ PATH: "/usr/bin" }, "linux"), false);
  assert.equal(hasDesktopBrowserEnvironment({ PATH: "/usr/bin", WAYLAND_DISPLAY: "wayland-0" }, "linux"), true);

  // Codex v2 methods + envConfigured without leaking values
  const codexMethods = normalizeAuthMethods([
    { methodId: "api-key", type: "agent", name: "API Key" },
    { methodId: "chat-gpt", type: "agent", name: "ChatGPT" },
  ], {
    agentName: "@agentclientprotocol/codex-acp",
    tool: { command: "/Users/alice/windrose/adapters/codex/node_modules/.bin/codex-acp", args: [] },
    env: { OPENAI_API_KEY: "sk-secret-value" },
  });
  assert.deepEqual(codexMethods.map(item => [item.id, item.executionMode, item.envConfigured]), [
    ["api-key", "local_agent", true],
    ["chat-gpt", "local_agent", undefined],
  ]);
  assert.equal(checkEnvConfigured("@agentclientprotocol/codex-acp", "api-key", {}), false);
  assert.equal(checkEnvConfigured("Antigravity ACP Server", "gemini-api-key", { GEMINI_API_KEY: "k" }), true);
  assert.equal(checkEnvConfigured("Antigravity ACP Server", "gemini-api-key", {}), false);

  // Antigravity oauth-personal vs terminal-login
  const agyMethods = normalizeAuthMethods([
    { id: "oauth-personal", name: "Continue with Google" },
    { id: "terminal-login", name: "Log in from the terminal", type: "terminal", args: ["--login"] },
  ], {
    agentName: "Antigravity ACP Server",
    tool: { command: "/Users/alice/.local/bin/agy", args: ["acp"] },
    env: desktopEnv,
    platform: "darwin",
  });
  assert.deepEqual(agyMethods.map(item => [item.id, item.executionMode, item.commandHint]), [
    ["oauth-personal", "local_agent", undefined],
    ["terminal-login", "manual_terminal", "agy acp --login"],
  ]);

  // Blocked adapters (DeepSeek Harness & Hermes)
  assert.deepEqual(normalizeAuthMethods([{ id: "api-key", name: "API Key" }], {
    agentName: "hermes-agent", tool: { command: "hermes-acp", args: [] }, env: desktopEnv,
  }), []);
  assert.deepEqual(normalizeAuthMethods([{ id: "account", name: "Account" }], {
    agentName: "@deepseek-ai/dsh-acp", tool: { command: "dsh", args: ["--profile", "acp"] }, env: desktopEnv,
  }), []);
});

test("validateAuthArgs and buildCommandHint reject control characters and safely POSIX-quote args", () => {
  assert.equal(validateAuthArgs(["--login\nrm -rf /"]), undefined);
  assert.equal(validateAuthArgs(["ok", "\u0000bad"]), undefined);
  assert.equal(posixQuoteArg("a;b$(id)"), "'a;b$(id)'");
  assert.equal(posixQuoteArg("a'b"), "'a'\\''b'");
  assert.equal(
    buildCommandHint({ command: "/Users/bob/bin/my-agent", args: ["acp", "/Users/bob/secret.yml", "--config=/Users/bob/c.yml"] }, ["--login", "a b"]),
    "my-agent acp --login 'a b'",
  );
  assert.equal(
    buildCommandHint({ command: "my-agent", args: [] }, ["--login\nwhoami"]),
    undefined,
  );

  // toPublicAuthCapability strips internal args
  const pub = toPublicAuthCapability([
    { id: "t", name: "T", kind: "terminal", executionMode: "manual_terminal", args: ["--login"], commandHint: "agy acp --login" },
  ], true);
  assert.equal(pub.supported, true);
  assert.equal(pub.canLogout, true);
  assert.equal("args" in pub.methods[0], false);
  assert.equal(supportsLogout({ protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, methods: [] }), true);
  assert.equal(supportsLogout({ protocolVersion: 1, agentCapabilities: { auth: {} }, methods: [] }), false);
  assert.equal(supportsLogout({ protocolVersion: 2, agentCapabilities: {}, methods: [{ id: "x", name: "X", kind: "agent", executionMode: "local_agent" }] }), true);
  assert.equal(supportsLogout({ protocolVersion: 2, agentCapabilities: {}, agentName: "hermes-agent", methods: [{ id: "x", name: "X", kind: "agent", executionMode: "local_agent" }] }), false);
});

test("readToolHandshake and runToolAgentAuth work across ACP v1 and v2, including switchAccount and graceful $/cancel_request", async t => {
  const dir = mkdtempSync(join(tmpdir(), "windrose-auth-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, "rpc.jsonl");

  const fakeAgent = `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const logPath = process.argv[1];
    const mode = process.argv[2]; // "v1" | "v2" | "hang-cancel" | "v2-no-logout"
    const send = msg => process.stdout.write(JSON.stringify(msg) + "\\n");
    const log = entry => appendFileSync(logPath, JSON.stringify(entry) + "\\n");
    let state = "authenticated";
    let pendingAuthId = null;

    createInterface({ input: process.stdin }).on("line", line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      log(msg);
      if (msg.method === "initialize") {
        const isV2 = mode.startsWith("v2") && msg.params.protocolVersion === 2;
        if (isV2) {
          send({
            jsonrpc: "2.0", id: msg.id, result: {
              protocolVersion: 2,
              info: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
              capabilities: { auth: { status: {} } },
              authMethods: [
                { methodId: "chat-gpt", type: "agent", name: "ChatGPT" },
                { methodId: "api-key", type: "agent", name: "API Key" },
              ],
            },
          });
        } else {
          send({
            jsonrpc: "2.0", id: msg.id, result: {
              protocolVersion: 1,
              agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
              agentCapabilities: { auth: { status: {}, logout: {} } },
              authMethods: [
                { id: "chat-gpt", name: "ChatGPT" },
                { id: "api-key", name: "API Key" },
              ],
            },
          });
        }
        return;
      }
      if (msg.method === "auth/status") {
        send({ jsonrpc: "2.0", id: msg.id, result: { state, accounts: state === "authenticated" ? [{ label: "acct@test", active: true }] : [] } });
        return;
      }
      if (msg.method === "logout" || msg.method === "auth/logout") {
        if (mode === "v2-no-logout") {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
          return;
        }
        state = "unauthenticated";
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }
      if (msg.method === "authenticate" || msg.method === "auth/login") {
        if (mode === "hang-cancel") {
          pendingAuthId = msg.id;
          return;
        }
        state = "authenticated";
        send({ jsonrpc: "2.0", id: msg.id, result: {} });
        return;
      }
      if (msg.method === "$/cancel_request" && pendingAuthId !== null) {
        send({ jsonrpc: "2.0", id: pendingAuthId, error: { code: -32800, message: "Cancelled" } });
        pendingAuthId = null;
      }
    });
  `;

  const makeTool = (mode: string, acpVersion: 1 | 2 | "auto", env?: Record<string, string>) => ({
    acpVersion,
    command: process.execPath,
    args: ["--input-type=module", "-e", fakeAgent, logFile, mode],
    env,
  });

  // 1. Handshake preserves authMethods: number and adds authCapability
  const hsV1 = await readToolHandshake(makeTool("v1", 1), { cwd: dir, workspace: standaloneWorkspace(dir), timeoutMs: 5000 });
  assert.equal(hsV1.authMethods, 2);
  assert.equal(hsV1.canLogout, true);
  assert.equal(hsV1.authCapability?.methods.length, 2);
  assert.equal(hsV1.authCapability?.methods[1].envConfigured, false);

  // 2. v2 switchAccount runs auth/logout then auth/login on the same connection
  let loggedOutNotified = 0;
  const switched = await runToolAgentAuth(makeTool("v2", 2), {
    cwd: dir, workspace: standaloneWorkspace(dir),
    timeoutMs: 5000,
    action: "login",
    methodId: "chat-gpt",
    switchAccount: true,
    onLoggedOutPrevious: () => { loggedOutNotified++; },
  });
  assert.equal(switched.protocolVersion, 2);
  assert.equal(switched.loggedOutPrevious, true);
  assert.equal(loggedOutNotified, 1);
  assert.equal(switched.auth?.state, "authenticated");

  // 3. switchAccount to api-key without env rejects BEFORE calling logout
  const logBeforeEnvFail = readFileSync(logFile, "utf8").split("\n").filter(Boolean).length;
  await assert.rejects(
    runToolAgentAuth(makeTool("v2", 2), {
      cwd: dir, workspace: standaloneWorkspace(dir),
      timeoutMs: 5000,
      action: "login",
      methodId: "api-key",
      switchAccount: true,
    }),
    (error: unknown) => error instanceof ToolFailure && /环境变量/.test(error.message),
  );
  const newLinesAfterEnvFail = readFileSync(logFile, "utf8").split("\n").filter(Boolean).slice(logBeforeEnvFail).map(line => JSON.parse(line));
  assert.equal(newLinesAfterEnvFail.some(entry => entry.method === "auth/logout" || entry.method === "logout"), false);

  // 4. v2 -32601 on logout maps to unsupported error
  await assert.rejects(
    runToolAgentAuth(makeTool("v2-no-logout", 2), { cwd: dir, workspace: standaloneWorkspace(dir), timeoutMs: 5000, action: "logout" }),
    (error: unknown) => error instanceof ToolFailure && /不支持退出登录/.test(error.message),
  );

  // 5. Graceful cancel sends $/cancel_request before closing
  const logBeforeCancel = readFileSync(logFile, "utf8").split("\n").filter(Boolean).length;
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    runToolAgentAuth(makeTool("hang-cancel", 1), {
      cwd: dir, workspace: standaloneWorkspace(dir),
      timeoutMs: 5000,
      signal: controller.signal,
      action: "login",
      methodId: "chat-gpt",
    }),
    (error: unknown) => error instanceof ToolAbortError,
  );
  const cancelLines = readFileSync(logFile, "utf8").split("\n").filter(Boolean).slice(logBeforeCancel).map(line => JSON.parse(line));
  assert.ok(cancelLines.some(entry => entry.method === "$/cancel_request"));

  // 6. Timeout when adapter ignores $/cancel_request throws ToolFailure (NOT ToolAbortError)
  const hangIgnoreScript = `
    import { createInterface } from "node:readline";
    const send = msg => process.stdout.write(JSON.stringify(msg) + "\\n");
    createInterface({ input: process.stdin }).on("line", line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        send({
          jsonrpc: "2.0", id: msg.id, result: {
            protocolVersion: 1,
            agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.16.1" },
            agentCapabilities: { auth: { logout: {} } },
            authMethods: [{ id: "chat-gpt", name: "ChatGPT" }],
          },
        });
      }
      // Deliberately ignore authenticate and $/cancel_request to force soft timeout + hardAbort.
    });
  `;
  await assert.rejects(
    runToolAgentAuth(
      { acpVersion: 1, command: process.execPath, args: ["--input-type=module", "-e", hangIgnoreScript] },
      { cwd: dir, workspace: standaloneWorkspace(dir), timeoutMs: 250, action: "login", methodId: "chat-gpt" },
    ),
    (error: unknown) => error instanceof ToolFailure && !(error instanceof ToolAbortError) && /超时/.test(error.message),
  );
});

test("runToolTerminalAuth succeeds on exit 0, cleans up on abort, and rejects invalid args", async t => {
  const dir = mkdtempSync(join(tmpdir(), "windrose-term-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await runToolTerminalAuth(
    { command: process.execPath, args: [] },
    ["-e", "process.exit(0)"],
    { workspace: standaloneWorkspace(dir), timeoutMs: 5000 },
  );

  await assert.rejects(
    runToolTerminalAuth({ command: process.execPath, args: [] }, ["--bad\narg"], { workspace: standaloneWorkspace(dir), timeoutMs: 5000 }),
    /无效的终端认证参数/,
  );

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 120);
  await assert.rejects(
    runToolTerminalAuth(
      { command: process.execPath, args: [] },
      ["-e", "setInterval(() => {}, 1000)"],
      { workspace: standaloneWorkspace(dir), timeoutMs: 5000, signal: controller.signal },
    ),
    (error: unknown) => error instanceof ToolAbortError,
  );

  // The leader exits on SIGTERM; a grandchild that ignores it must still be killed with the group.
  const pidFile = join(dir, "grandchild.pid");
  const grandchildScript = join(dir, "grandchild.cjs");
  const leaderScript = join(dir, "leader.cjs");
  writeFileSync(grandchildScript, `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  writeFileSync(leaderScript, `require("child_process").spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: "ignore" }); setInterval(() => {}, 1000);`);
  const stubborn = new AbortController();
  const waitForPid = async () => {
    for (let i = 0; i < 100 && !existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    stubborn.abort();
  };
  void waitForPid();
  await assert.rejects(
    runToolTerminalAuth({ command: process.execPath, args: [] }, [leaderScript],
      { workspace: standaloneWorkspace(dir), timeoutMs: 5000, signal: stubborn.signal }),
    (error: unknown) => error instanceof ToolAbortError,
  );
  const grandchildPid = Number(readFileSync(pidFile, "utf8"));
  let alive = true;
  for (let i = 0; i < 50 && alive; i++) {
    try { process.kill(grandchildPid, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { alive = false; }
  }
  assert.equal(alive, false);
});
