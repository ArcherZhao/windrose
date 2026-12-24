// Probe: does a tool's background command survive the end of its ACP turn?
// Drives a configured ACP adapter directly (no Windrose involved), asks the model to start
// `sleep <seconds>` in the background, then either closes stdin the way Windrose's cleanup
// does or keeps the transport open. v2 also prints each root `state_update.background`.
//
// Side effects: reads the tool command from windrose.local.json, sends one short prompt
// to the real model on the local account (usage is billed), auto-approves every
// permission request in a fresh empty temp directory, and kills the sleep it started.
//
//   node scripts/probe-background-work.ts --tool claude --protocol 2 --mode close
//   node scripts/probe-background-work.ts --tool claude --protocol 1 --mode open --async-tasks --seconds 9
//   node scripts/probe-background-work.ts --tool codex --protocol 2 --mode close
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { serviceConfigPath } from "../src/config-path.ts";
import { filterPrivateEnvironment } from "../src/tools/tool-environment.ts";
import { registerPaPrivateEnvironment } from "./standalone-pa-environment.ts";

const { values } = parseArgs({ options: {
  tool: { type: "string", default: "claude" },
  mode: { type: "string", default: "close" },
  protocol: { type: "string", default: "2" },
  seconds: { type: "string", default: "611" },
  "async-tasks": { type: "boolean", default: false },
  config: { type: "string", default: serviceConfigPath() },
} });
const seconds = Number(values.seconds);
if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error("--seconds must be a positive integer");
if (values.mode !== "close" && values.mode !== "open") throw new Error("--mode must be close or open");
const protocol = Number(values.protocol);
if (protocol !== 1 && protocol !== 2) throw new Error("--protocol must be 1 or 2");
if (protocol === 2 && values["async-tasks"]) throw new Error("--async-tasks applies to ACP v1 only");
const config = JSON.parse(readFileSync(values.config, "utf8")) as {
  personalAgent?: { apiKeyEnv?: unknown };
  tools: { id: string; command: string; args?: string[] }[];
};
registerPaPrivateEnvironment(config);
const tool = config.tools.find(item => item.id === values.tool);
if (!tool) throw new Error(`tool ${values.tool} not found in ${values.config}`);

const cwd = mkdtempSync(join(tmpdir(), "windrose-bg-probe-"));
const command = `sleep ${seconds}`;
const t0 = performance.now();
const log = (...parts: unknown[]) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s]`, ...parts);
// Exact command match, so shells that merely mention the command do not count.
const sleepers = () => execFileSync("ps", ["-axo", "pid=,command="], {
  env: filterPrivateEnvironment(),
}).toString().split("\n")
  .map(line => line.trim().match(/^(\d+)\s+(.*)$/)).filter(match => match?.[2] === command).map(match => Number(match![1]));

const child = spawn(resolve(tool.command), tool.args ?? [], {
  cwd, env: filterPrivateEnvironment(), stdio: ["pipe", "pipe", "ignore"], detached: true,
});
let nextId = 0;
let rootSessionId: string | undefined;
let turnEnded: ((stopReason: string) => void) | undefined;
const pending = new Map<number, { resolve(value: any): void; reject(error: unknown): void }>();
const send = (message: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const call = (method: string, params: object) => new Promise<any>((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  send({ id, method, params });
});
createInterface({ input: child.stdout }).on("line", line => {
  let message: any;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && !message.method && pending.has(message.id)) {
    const request = pending.get(message.id)!;
    pending.delete(message.id);
    if (message.error) request.reject(message.error); else request.resolve(message.result);
    return;
  }
  if (message.method === "session/request_permission") {
    const option = message.params.options.find((item: any) => String(item.kind).startsWith("allow")) ?? message.params.options[0];
    send({ id: message.id, result: { outcome: { outcome: "selected", optionId: option.optionId } } });
    return;
  }
  if (message.id !== undefined && message.method) {
    send({ id: message.id, error: { code: -32601, message: "unsupported by probe" } });
    return;
  }
  const update = message.method === "session/update" ? message.params.update : undefined;
  if (update?.sessionUpdate === "state_update" && message.params.sessionId === rootSessionId) {
    log("[state]", update.state, update.stopReason ?? "", "background =", JSON.stringify(update.background));
    if (update.state === "idle" && update.stopReason) turnEnded?.(update.stopReason);
  }
  if (update && String(update.sessionUpdate).startsWith("async_task")) {
    log("[update]", update.sessionUpdate, update.taskType ?? "", update.state ?? "", update.asyncTaskId ?? "");
  } else if (update?.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
    log("[message]", JSON.stringify(update.content.text));
  }
});

const asyncTasks = values["async-tasks"] ? { _meta: { jetbrains: { air: { version: 1, capabilities: ["asyncTasks"] } } } } : {};
const prompt = values.tool === "claude"
  ? `Use the Bash tool exactly once with run_in_background set to true to run: ${command}. Do not wait for it. Reply with the single word OK and end your turn. If you are later notified that it finished, reply with the single word FINISHED.`
  : `Start the shell command \`${command}\` so that it keeps running in the background after your turn ends (start it with a short yield so the command session stays alive; do not use nohup, setsid, & or disown). Do not wait for it. Reply with the single word OK and end your turn.`;

try {
  // v2 mirrors Windrose's handshake (acp-v2.ts): no extra client capabilities.
  await call("initialize", protocol === 1
    ? { protocolVersion: 1, clientCapabilities: asyncTasks }
    : { protocolVersion: 2, info: { name: "windrose-probe", version: "0.1.0" }, capabilities: {} });
  const { sessionId } = await call("session/new", { cwd, mcpServers: [] });
  rootSessionId = sessionId;
  let stopReason: string;
  if (protocol === 1) {
    stopReason = (await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] })).stopReason;
  } else {
    // v2 answers the prompt on acceptance; the turn ends with an idle root state.
    const ended = new Promise<string>(resolve => { turnEnded = resolve; });
    await call("session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
    stopReason = await ended;
  }
  log("turn ended:", stopReason, "| background sleep pids:", sleepers());
  await delay(2_000);
  log("2s later, transport open:", sleepers());
  if (values.mode === "open") {
    await delay(Math.max(5_000, (seconds + 10) * 1000));
    log("still open:", sleepers());
  }
  child.stdin.end();
  log("stdin closed");
  await delay(4_000);
  log("4s after stdin close: adapter running =", child.exitCode === null && child.signalCode === null, "| background sleep pids:", sleepers());
} finally {
  try { process.kill(-child.pid!, "SIGKILL"); } catch { /* already gone */ }
  for (const pid of sleepers()) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}
process.exit(0);
