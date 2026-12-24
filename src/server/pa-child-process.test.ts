import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

test("PA 凭据不会进入两条进程盘点、工作区和记忆 Git、审批框及 SSH 子进程", {
  skip: process.platform !== "darwin" && process.platform !== "linux",
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pa-child-env-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originalExecFile = childProcess.execFile;
  const originalSpawn = childProcess.spawn;
  const originalSpawnSync = childProcess.spawnSync;
  const calls: { command: string; args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
  const observe = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
    calls.push({ command, args, env: options.env });
  };
  // Keep real Git and ps invocations. Route only the dialog and SSH UI/system
  // effects to a harmless process running with the supplied options.
  function trackedExecFile(command: string, args: string[], options: any, callback: any) {
    observe(command, args, options);
    if (command === "/usr/bin/ssh" || command === "osascript" || command === "zenity") {
      return originalExecFile(process.execPath, ["-e", command === "/usr/bin/ssh" ? "" : "process.stdin.resume(); process.stdin.on('end',()=>process.exit(0));"], options, callback);
    }
    return originalExecFile(command, args, options, callback);
  }
  trackedExecFile[promisify.custom] = (command: string, args: string[], options: any) => {
    observe(command, args, options);
    return promisify(originalExecFile)(command, args, options);
  };
  childProcess.execFile = trackedExecFile as typeof childProcess.execFile;
  childProcess.spawn = ((command: string, args: string[], options: any) => {
    observe(command, args, options);
    return originalSpawn(command, args, options);
  }) as typeof childProcess.spawn;
  childProcess.spawnSync = ((command: string, args: string[], options: any) => {
    observe(command, args, options);
    return originalSpawnSync(command, args, options);
  }) as typeof childProcess.spawnSync;
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.execFile = originalExecFile;
    childProcess.spawn = originalSpawn;
    childProcess.spawnSync = originalSpawnSync;
    syncBuiltinESMExports();
  });

  for (const [key, value] of Object.entries({ WINDROSE_PA_API_KEY: "fake-default",
    PA_TEST_CUSTOM_API_KEY: "fake-custom", PA_TEST_TOOL_ENV: "preserved" })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const { managedProcesses } = await import("../tools/managed-execution.ts");
  // Before config is read, custom private key name is not yet known.
  await managedProcesses([]);
  const { configurePrivateEnvironmentKeys } = await import("../tools/tool-environment.ts");
  configurePrivateEnvironmentKeys(["PA_TEST_CUSTOM_API_KEY"]);

  const { readToolHandshake } = await import("../tools/adapter.ts");
  const { standaloneWorkspace } = await import("../tools/tool-workspace.ts");
  const descriptor = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  Object.defineProperty(process.versions, "node", { ...descriptor, value: "25.0.0" });
  try {
    // Probe without the managed-process reader exercises adapter's second ps
    // path. This is a scoped simulation of the existing fallback branch.
    await readToolHandshake({ command: process.execPath, args: ["--input-type=module", "-e", `
      import {createInterface} from "node:readline";
      for await (const line of createInterface({input:process.stdin})) {
        const {id,method}=JSON.parse(line);
        if(method==="initialize") console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,agentCapabilities:{}}}));
      }
    `], acpVersion: 1 }, { cwd: root, workspace: standaloneWorkspace(root), timeoutMs: 4000 });
  } finally {
    Object.defineProperty(process.versions, "node", descriptor);
  }
  const { captureWorktreeFingerprint } = await import("./worktree-snapshot.ts");
  const { readGit } = await import("../memory/fs-store.ts");
  assert.equal(originalSpawnSync("git", ["init", "-q", root]).status, 0);
  const beforeWorktree = calls.length;
  await captureWorktreeFingerprint(root);
  assert.ok(calls.slice(beforeWorktree).some(call => call.command === "git"));
  const beforeMemory = calls.length;
  assert.equal(readGit(root, ["status", "--porcelain"]).status, 0);
  assert.ok(calls.slice(beforeMemory).some(call => call.command === "git"));
  const { systemLocalApprovalDialog } = await import("./local-approval.ts");
  const dialog = systemLocalApprovalDialog(process.platform, { DISPLAY: "fixture" });
  assert.ok(dialog);
  await dialog({ code: "TEST-TEST", origin: "http://127.0.0.1:5000", timeoutMs: 1000,
    signal: AbortSignal.timeout(4000) });

  const config = join(root, "windrose.local.json");
  const remote = join(root, "var", "remote");
  mkdirSync(remote, { recursive: true, mode: 0o700 });
  writeFileSync(config, JSON.stringify({ port: 5000, timeoutMs: 4000, databasePath: ":memory:", projects: [], tools: [] }));
  const socket = createServer();
  await new Promise<void>((resolve, reject) => { socket.once("error", reject); socket.listen(join(remote, "control"), resolve); });
  t.after(() => new Promise<void>(resolve => socket.close(() => resolve())));
  const previousConfig = process.env.WINDROSE_CONFIG;
  process.env.WINDROSE_CONFIG = config;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.WINDROSE_CONFIG; else process.env.WINDROSE_CONFIG = previousConfig;
  });
  const { startWorkstation } = await import("./startup.ts");
  // Runtime ready callback invokes the tunnel cleanup for the local-only
  // fixture. Stub the app itself and use the real startup logic.
  await startWorkstation(((_config: unknown, options: { onAvailable(listening: boolean): void }) => ({
    listen: async () => { options.onAvailable(false); },
    close: async () => {},
  })) as any);
  assert.ok(calls.some(call => call.command === "/usr/bin/ssh"));
  assert.ok(calls.some(call => call.command === "/bin/ps" && call.args.includes("pid=,ppid=,pgid=")));
  assert.ok(calls.some(call => call.command === "/bin/ps" && !call.args.includes("pid=,ppid=,pgid=")));
  assert.ok(calls.some(call => call.command === "osascript" || call.command === "zenity"));
  for (const call of calls) {
    assert.ok(call.env, call.command);
    assert.equal(call.env.WINDROSE_PA_API_KEY, undefined, call.command);
    assert.equal(call.env.PA_TEST_CUSTOM_API_KEY, undefined, call.command);
    if (call.command === "git" || call.command === "osascript" || call.command === "zenity") {
      assert.equal(call.env.PA_TEST_TOOL_ENV, "preserved", call.command);
    }
  }
});

test("A14 配对命令仅保留必要工具变量，启用与关闭 PA 一致", async t => {
  const { command } = await import("../../scripts/remote-runtime.ts");
  const { configurePrivateEnvironmentKeys } = await import("../tools/tool-environment.ts");
  const { readPaConfig } = await import("../pa/config.ts");
  for (const key of ["WINDROSE_PA_API_KEY", "PA_PAIRING_CUSTOM", "PA_PAIRING_PUBLIC"]) {
    const before = process.env[key];
    process.env[key] = "fixture";
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  for (const enabled of [true, false]) {
    const config = readPaConfig({ enabled, apiKeyEnv: "PA_PAIRING_CUSTOM" });
    configurePrivateEnvironmentKeys([config.apiKeyEnv]);
    const out = await command(process.execPath, ["-e",
      "console.log(JSON.stringify([!!process.env.WINDROSE_PA_API_KEY, !!process.env.PA_PAIRING_CUSTOM, process.env.PA_PAIRING_PUBLIC]))"]);
    assert.ok(out.ok);
    assert.deepEqual(JSON.parse(out.stdout), [false, false, "fixture"]);
  }
});
