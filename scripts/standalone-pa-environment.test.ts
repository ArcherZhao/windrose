import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const fakeTool = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

appendFileSync(process.env.PA_FIXTURE_TRACE, JSON.stringify([
  process.env.WINDROSE_PA_API_KEY ?? null,
  process.env.PA_FIXTURE_PRIVATE_KEY ?? null,
  process.env.PA_FIXTURE_PUBLIC,
]) + "\\n");
const send = body => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize" && process.env.PA_FIXTURE_PROBE) {
    send({ id, error: { code: -32000, message: "fixture stopped after environment observation" } });
  } else if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentInfo: { name: "codex-acp" }, agentCapabilities: {} } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "fixture" } });
  } else if (method === "session/prompt") {
    const prompt = params.prompt[0].text;
    const text = prompt.includes("append _HERMES")
      ? "WINDROSE_CODEX_TEXT_HERMES"
      : prompt.match(/WINDROSE_(?:CODEX_TEXT|DEEPSEEK_TEXT|HTTP_[A-F0-9]+)/)?.[0] ?? "OK";
    send({ method: "session/update", params: { sessionId: params.sessionId, update: {
      sessionUpdate: "agent_message_chunk", content: { type: "text", text },
    } } });
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, result: {} });
  }
}
`;

for (const enabled of [true, false]) {
  for (const [script, args] of [
    ["smoke-workstation.ts", ["codex"]],
    ["smoke-tools.ts", []],
    ["smoke-extra-tools.ts", ["deepseek"]],
    ["probe-background-work.ts", ["--tool", "codex", "--protocol", "1"]],
  ] as const) {
    test(`${script} 过滤默认与自定义 PA 密钥，PA enabled=${enabled}`, {
      skip: process.platform === "win32",
    }, async t => {
      const dir = await mkdtemp(join(tmpdir(), "windrose-pa-script-env-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const tool = join(dir, "fake-tool.mjs");
      const trace = join(dir, "tool.jsonl");
      const psTrace = join(dir, "ps.txt");
      const config = join(dir, "windrose.local.json");
      await writeFile(tool, fakeTool, { mode: 0o700 });
      await writeFile(join(dir, "ps"), `#!/bin/sh
printf '%s|%s|%s\\n' "$WINDROSE_PA_API_KEY" "$PA_FIXTURE_PRIVATE_KEY" "$PA_FIXTURE_PUBLIC" >> "$PA_FIXTURE_PS_TRACE"
`, { mode: 0o700 });
      await writeFile(config, JSON.stringify({
        port: 5000, timeoutMs: 5000, databasePath: ":memory:", projects: [],
        personalAgent: { enabled, apiKeyEnv: "PA_FIXTURE_PRIVATE_KEY" },
        tools: [{ id: "codex", name: "Fixture", command: tool, args: [], acpVersion: 1 }],
      }));
      const probe = script === "probe-background-work.ts";
      const options = {
        cwd: dir,
        timeout: 15_000,
        env: {
          TMPDIR: dir,
          PATH: [dir, dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
          WINDROSE_CONFIG: config,
          WINDROSE_SMOKE_CODEX: tool,
          WINDROSE_SMOKE_HERMES: tool,
          WINDROSE_SMOKE_DEEPSEEK: tool,
          WINDROSE_PA_API_KEY: "fixture-default",
          PA_FIXTURE_PRIVATE_KEY: "fixture-custom",
          PA_FIXTURE_PUBLIC: "preserved",
          PA_FIXTURE_TRACE: trace,
          PA_FIXTURE_PS_TRACE: psTrace,
          ...(probe ? { PA_FIXTURE_PROBE: "1" } : {}),
        },
      };
      const invocation = run(process.execPath, [fileURLToPath(new URL(`./${script}`, import.meta.url)), ...args], options);
      if (probe) await assert.rejects(invocation, /fixture stopped after environment observation/);
      else await invocation;
      const observed = (await readFile(trace, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      assert.ok(observed.length > 0);
      for (const env of observed) assert.deepEqual(env, [null, null, "preserved"]);
      if (probe) assert.equal((await readFile(psTrace, "utf8")).trim(), "||preserved");
    });
  }
}
