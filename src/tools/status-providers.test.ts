import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readProviderStatus, type StatusSection } from "./status-providers.ts";
import { standaloneWorkspace } from "./tool-workspace.ts";

function value(result: StatusSection | undefined, label: string) {
  return result?.metrics.find(metric => metric.label === label)?.value;
}

test("Codex 额度和活动按来源采集，账户标识及原生配置秘密不会返回", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-codex-status-")));
  try {
    const command = join(cwd, "codex.mjs");
    writeFileSync(command, `#!${process.execPath}
import { createInterface } from "node:readline";
if (["TESSERA_PROXY_SECRET", "WINDROSE_PROXY_SECRET", "WINDROSE_DREAM_API_KEY", "WINDROSE_TEST_PROVIDER_KEY"]
    .some(key => Object.hasOwn(process.env, key))) process.exit(8);
const replies = {
 "initialize": { userAgent: "test" },
 "account/read": {
   account: { type: "chatgpt", planType: "plus", email: "person@example.com", id: "private-account" },
 },
 "account/rateLimits/read": {
   rateLimits: { limitId: "codex", primary: {usedPercent: 60, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 600} },
   rateLimitResetCredits: {availableCount: 1, credits: ["private-credit"]},
 },
 "account/usage/read": {
   summary: {lifetimeTokens: 500, currentStreakDays: 0},
   dailyUsageBuckets: [{startDate:"2026-11-24", tokens:10}],
 },
 "config/read": {
   config: {model: "sample-model", mcp_servers: {personal: { token: "private-server-token" }}},
 },
};
for await (const line of createInterface({input: process.stdin})) {
 const request = JSON.parse(line);
 if (request.id === undefined) continue;
 if (request.method === "account/read" && request.params?.refreshToken !== false) process.exit(2);
 if (request.method === "config/read" && request.params?.cwd !== ${JSON.stringify(cwd)}) process.exit(4);
 if (request.method === "account/rateLimits/read" && process.env.WINDROSE_TEST_ACCOUNT_SWITCHED) {
   console.log(JSON.stringify({id:request.id, error:{code:-32603,message:"private-rate-limit-error"}}));
   continue;
 }
 const result = replies[request.method];
 if (!result) process.exit(3);
 console.log(JSON.stringify({id:request.id, result}));
}
`, { mode: 0o700 });
    const fixtureRoot = join(cwd, "adapter-fixture");
    const adapterPkg = join(fixtureRoot, "node_modules/@agentclientprotocol/codex-acp");
    const adapterEntry = join(adapterPkg, "dist/index.js");
    const adapterBinDir = join(fixtureRoot, "node_modules/.bin");
    const adapter = join(adapterBinDir, "codex-acp");
    mkdirSync(join(adapterPkg, "dist"), { recursive: true });
    mkdirSync(adapterBinDir, { recursive: true });
    writeFileSync(join(adapterPkg, "package.json"), JSON.stringify({
      name: "@agentclientprotocol/codex-acp",
      version: "2.18.0",
    }));
    writeFileSync(adapterEntry, `#!/bin/sh\nexit 1\n`, { mode: 0o700 });
    symlinkSync("../@agentclientprotocol/codex-acp/dist/index.js", adapter);

    const cliPkg = join(fixtureRoot, "node_modules/@openai/codex");
    const cliEntry = join(cliPkg, "bin/codex.js");
    mkdirSync(join(cliPkg, "bin"), { recursive: true });
    writeFileSync(join(cliPkg, "package.json"), JSON.stringify({
      name: "@openai/codex",
      version: "0.178.0",
    }));
    writeFileSync(cliEntry, `import { pathToFileURL } from "node:url";
await import(pathToFileURL(${JSON.stringify(command)}).href);
`, { mode: 0o700 });

    const baseEnv = {
      CODEX_PATH: "", CODEX_CONFIG: "", MODEL_PROVIDER: "", DEFAULT_AUTH_REQUEST: "",
      TESSERA_PROXY_SECRET: "old-private-proxy", WINDROSE_PROXY_SECRET: "new-private-proxy",
      WINDROSE_DREAM_API_KEY: "fixture-only", WINDROSE_TEST_PROVIDER_KEY: "fixture-only",
    };
    const tool = { id: "codex", command: adapter, args: [], privateEnvKeys: ["WINDROSE_TEST_PROVIDER_KEY"], env: {
      ...baseEnv, CODEX_PATH: command,
    } };
    const result = await readProviderStatus(tool, standaloneWorkspace(cwd));
    assert.equal(result.length, 4);
    assert.equal(value(result[0], "认证方式"), "chatgpt");
    assert.equal(value(result[1], "codex · 主窗口剩余 %"), 40);
    assert.equal(value(result[2], "当前连续使用天数"), 0);
    assert.equal(value(result[2], "2026-11-24 · token"), 10);
    assert.equal(value(result[3], "MCP 配置数"), 1);
    assert.doesNotMatch(JSON.stringify(result), /private-|person@|personal/);
    assert.ok(result.every(section => Number.isFinite(Date.parse(section.checkedAt ?? ""))));

    const viaNestedCli = await readProviderStatus({ ...tool, env: baseEnv }, standaloneWorkspace(cwd));
    assert.equal(value(viaNestedCli[0], "认证方式"), "chatgpt");
    assert.equal(value(viaNestedCli[1], "codex · 主窗口剩余 %"), 40);

    const switched = await readProviderStatus({ ...tool, env: { ...tool.env, WINDROSE_TEST_ACCOUNT_SWITCHED: "1" } }, standaloneWorkspace(cwd));
    assert.equal(value(switched[0], "套餐"), "plus");
    assert.equal(switched[1].state, "failed");
    assert.deepEqual(switched[1].metrics, []);
    assert.ok(Number.isFinite(Date.parse(switched[1].checkedAt ?? "")));
    assert.equal(switched[3].state, "available");
    assert.doesNotMatch(JSON.stringify(switched), /private-|person@/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Hermes 仅聚合同一项目的 ACP 记录并分别显示预估和实际费用", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "windrose-hermes-status-"));
  try {
    const adapter = join(cwd, "hermes-acp");
    const command = join(cwd, "hermes");
    writeFileSync(adapter, "#!/bin/sh\nexit 1\n");
    chmodSync(adapter, 0o700);
    writeFileSync(join(cwd, "active_profile"), "other-account\n");
    writeFileSync(command, `#!/bin/sh
[ "$HERMES_HOME" = ${JSON.stringify(cwd)} ] || exit 3
if [ "$*" = '--profile default usage --json' ]; then
  printf '%s\\n' '{"provider":"test","windows":[{"label":"Current","used_percent":25,"token":"secret"}]}'
elif [ "$*" = '--profile default gateway status' ]; then
  printf '%s\\n' '✓ Gateway is supervised by launchd (PID 321)'
else
  exit 2
fi
`, { mode: 0o700 });
    const db = new DatabaseSync(join(cwd, "state.db"));
    try {
      db.exec(`CREATE TABLE sessions (
        cwd TEXT, source TEXT, created_source TEXT, hidden INTEGER, message_count INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,
        reasoning_tokens INTEGER, api_call_count INTEGER, estimated_cost_usd REAL, actual_cost_usd REAL
      );`);
      const insert = db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, 1, ?, 10, 10, 8, 3, 2, 0.1, ?)");
      insert.run(cwd, "local", "acp", 0, 100, null);
      insert.run(cwd, "acp", null, 0, 200, 0.25);
      insert.run(cwd, "local", "web", 0, 300, 0.5);
      insert.run(cwd, "acp", null, 1, 400, 1);
      insert.run(join(cwd, "other"), "acp", null, 0, 500, 2);
    } finally {
      db.close();
    }
    const result = await readProviderStatus({ id: "hermes", command: adapter, args: [], env: { HERMES_HOME: cwd } }, standaloneWorkspace(cwd));
    assert.equal(value(result[0], "Current · 剩余 %"), 75);
    assert.equal(value(result[1], "运行状态"), "由系统监督运行");
    assert.equal(value(result[2], "输入 token"), 300);
    assert.equal(value(result[2], "缓存写入 token"), 16);
    assert.equal(value(result[2], "预估费用（USD）"), 0.2);
    assert.equal(value(result[2], "已记录实际费用（USD）"), 0.25);
    assert.doesNotMatch(JSON.stringify(result), /secret|321|windrose-hermes-status/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("无法确定原生工具及账户时保持未接入，不回退到其他账户", async () => {
  const cwd = process.cwd();
  const codex = { id: "codex", command: process.execPath, args: [] };
  assert.equal((await readProviderStatus(codex, standaloneWorkspace(cwd)))[0].state, "unsupported");
  const deepseek = { id: "deepseek", command: "missing", args: ["--profile", "acp"] };
  const statuses = await readProviderStatus(deepseek, standaloneWorkspace(cwd));
  assert.equal(statuses[0].state, "unavailable");
  assert.equal(statuses.find(status => status.title === "DeepSeek Harness 账户钱包")?.state, "unsupported");
});

test("原生探测拒绝缺失目录上下文或裸路径", async () => {
  const tool = { id: "codex", command: process.execPath, args: [] };
  for (const invalid of [undefined, process.cwd()]) {
    await assert.rejects(readProviderStatus(tool, invalid as never), /目录上下文无效/);
  }
});
