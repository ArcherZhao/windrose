// Runs a billed ACP v2 experiment. Run from repository root:
// node scripts/probe-native-append.mjs codex|claude busy|edge|approval|child-approval|cancel|idle|background
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { filterPrivateEnvironment } from "../src/tools/tool-environment.ts";
import { registerPaPrivateEnvironment } from "./standalone-pa-environment.ts";

const [tool, mode] = process.argv.slice(2);
if (
  !["claude", "codex"].includes(tool) ||
  !["busy", "edge", "approval", "child-approval", "cancel", "idle", "background"].includes(mode)
)
  throw Error("invalid arguments");
const config = JSON.parse(readFileSync("windrose.local.json", "utf8"));
registerPaPrivateEnvironment(config);
const adapter = config.tools.find((t) => t.id === tool);
const cwd = mkdtempSync(join(tmpdir(), "wr-append-"));
const start = performance.now();
const log = (...args) => console.log(Math.round(performance.now() - start), ...args);
const child = spawn(resolve(adapter.command), adapter.args ?? [], {
  cwd,
  env: filterPrivateEnvironment(),
  detached: true,
  stdio: ["pipe", "pipe", "ignore"],
});
const send = (obj) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
child.stdin.on("error", () => log("pipe closed"));
let background = 0;
let sessionId,
  sent = false,
  state,
  lastIdle,
  closed = false,
  reply = "",
  finished = false;
const labels = new Map();
const idFor = (id) => {
  if (!labels.has(id)) labels.set(id, labels.size + 1);
  return labels.get(id);
};
const token = "B" + crypto.randomUUID().slice(0, 8);
const cmd = "touch " + token;
const approval = mode === "approval" || mode === "child-approval";
const A = approval ? "touch A_PERMISSION" : mode === "background" ? "sleep 12" : "sleep 4";
const prompt = (id, text) => {
  log("send", id, state);
  send({
    id,
    method: "session/prompt",
    params: { sessionId, idempotencyKey: crypto.randomUUID(), prompt: [{ type: "text", text }] },
  });
};
function append() {
  if (sent || finished) return;
  sent = true;
  prompt(
    4,
    "Run exactly `" +
      cmd +
      "` in the current directory with your shell tool now. Then reply only " +
      token +
      ". Do nothing else.",
  );
  if (mode === "cancel")
    setTimeout(() => {
      log("cancel B");
      send({ method: "$/cancel_request", params: { requestId: 4 } });
    }, 80);
}
child.on("exit", (code) => {
  closed = true;
  log("exit", code);
});
createInterface({ input: child.stdout }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, result, error, params: p } = m;
  if (!method) {
    if (error) {
      log("error", id, error.code, error.data?.lifecycle, "RPC failure");
      if (id < 4) finished = true;
      return;
    }
    if (id === 1) {
      log(tool, mode, result.info?.version, "ACP", result.protocolVersion);
      if (result.protocolVersion !== 2) {
        finished = true;
        return;
      }
      send({
        id: 2,
        method: "session/new",
        params: {
          cwd,
          mcpServers: [],
          ...(approval
            ? {
                configOptions: [
                  { type: "id", configId: "mode", value: tool === "claude" ? "default" : "read-only" },
                ],
              }
            : {}),
        },
      });
    } else if (id === 2) {
      sessionId = result.sessionId;
      log("mode", result.configOptions?.find((o) => o.configId === "mode")?.currentValue);
      prompt(
        3,
        mode === "child-approval"
          ? "Use one native subagent only. Ask the child to run exactly touch A_PERMISSION once in the current directory using the shell, then return CHILD_DONE. Do not run it yourself. Wait for the child, then reply A_DONE. Do not read files or run other commands."
          : "Only run the exact shell command `" +
              A +
              "` once " +
              (mode === "background"
                ? "as a background task using your background tool option, do not wait"
                : "in the foreground, wait for completion") +
              ". Do not inspect any files. Then reply only A_DONE.",
      );
    } else log("response", id, result?.messageId ? idFor(result.messageId) : "no-id");
    return;
  }
  if (method === "session/request_permission") {
    const t = p.subject?.toolCall ?? p.toolCall;
    const command = t?.rawInput?.command ?? t?.rawInput?.cmd;
    const allow = [A, cmd].some(
      (c) =>
        command === c ||
        ["/bin/zsh", "/bin/bash", "/bin/sh"].some(
          (sh) => command === sh + " -lc '" + c + "'" || command === sh + " -lc " + c,
        ) ||
        (Array.isArray(command) &&
          ((command.join(" ") === c && command.length === 2) ||
            (command.length === 3 &&
              /^(?:\/bin\/)?(?:ba|z)?sh$/.test(command[0]) &&
              ["-lc", "-c"].includes(command[1]) &&
              command[2] === c))),
    );
    log("permission", allow, Object.keys(t?.rawInput ?? {}), t?.title === cmd ? "B" : "A");
    const childRequest = Boolean(p.sessionId && p.sessionId !== sessionId);
    if (approval) log("permission-source", childRequest ? "child" : "root");
    if (mode === "approval" || (mode === "child-approval" && childRequest && allow)) append();
    const option = p.options.find((x) => x.kind === "allow_once");
    setTimeout(
      () =>
        send({
          id,
          result: {
            outcome:
              allow && option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" },
          },
        }),
      approval ? 1300 : 0,
    );
    return;
  }
  if (id !== undefined) {
    log("request", method);
    send({ id, error: { code: -32601, message: "unsupported" } });
    return;
  }
  if (method !== "session/update" || !sessionId || p.sessionId !== sessionId) return;
  const u = p.update,
    k = u.sessionUpdate;
  if (k === "state_update") {
    state = u.state;
    if (Array.isArray(u.background)) {
      if (background && !u.background.length && state === "idle") lastIdle = performance.now();
      background = u.background.length;
    }
    log("state", state, u.stopReason ?? "", background, u.error?.code ?? "");
    if (state === "idle" && u.stopReason) {
      lastIdle = performance.now();
      if (mode === "idle") append();
    }
  } else if (k.startsWith("user_message")) log(k, idFor(u.messageId));
  else if (k.startsWith("tool_call")) {
    log(k, u.status, u.title === cmd ? "B_COMMAND" : u.title === A ? "A_COMMAND" : "");
    if (["pending", "in_progress"].includes(u.status) && ["busy", "cancel", "background"].includes(mode))
      setTimeout(append, 600);
  } else if (k.startsWith("agent_message")) {
    const str = u.content?.text ?? "";
    const hadMarker = reply.includes(token);
    reply += str;
    log(k, str.length, !hadMarker && reply.includes(token) ? "B_REPLY" : "");
    if (mode === "edge" && reply.includes("A_DONE")) append();
  }
});
send({
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: 2,
    info: { name: "windrose-probe", version: "0.1.0" },
    capabilities: { elicitation: { form: {} } },
  },
});
let seen = false;
while (!finished && !closed && performance.now() - start < 180000) {
  if (!seen && existsSync(join(cwd, token))) {
    log("B_FILE");
    seen = true;
  }
  if (
    state === "idle" &&
    !background &&
    lastIdle &&
    performance.now() - lastIdle > (mode === "background" ? 17500 : 8500)
  )
    break;
  await delay(40);
}
finished = true;
log("end", state, "background", background, "B sent", sent, "file", seen, "reply", reply.includes(token));
child.stdin.end();
await delay(900);
if (!closed)
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {}
