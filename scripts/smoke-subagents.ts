import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadConfig, type ServiceConfig } from "../src/server/main.ts";
import type { SubagentSnapshot } from "../src/tools/adapter.ts";
import { createSmokeWorkstation } from "./smoke-session-helpers.ts";

type Child = SubagentSnapshot & { cancelling?: boolean; cancelUnconfirmed?: boolean; canNotifyParent?: boolean };
type Receipt = { taskId: string; assignmentId: string };
type Assignment = { assignmentId: string; state: string; error?: string; acpVersion?: number; result?: { text: string };
  telemetry?: { firstOutputMs?: number; tokens?: { totalTokens?: number } };
  processFeedback?: { subagents?: Child[] } };
type Task = { assignments: Assignment[] };
type Status = { liveAssignments?: { assignmentId: string; subagents?: Child[]; parentDelivered?: boolean }[] };
const { positionals, values } = parseArgs({
  allowPositionals: true, options: { protocol: { type: "string" }, config: { type: "string" }, trace: { type: "boolean" },
    "notify-parent": { type: "boolean" } },
});
const protocol = values.protocol ?? "both";
const notifyParent = values["notify-parent"] === true;
const trace = values.trace || notifyParent;
if (!["both", "auto", "1"].includes(protocol) || positionals.some(id => !["codex", "claude"].includes(id)) ||
  (notifyParent && positionals.some(id => id !== "codex"))) {
  console.error("用法：node scripts/smoke-subagents.ts [codex|claude ...] [--protocol both|auto|1] [--config <路径>] [--trace] [--notify-parent]");
  process.exit(2);
}
const configured = loadConfig(values.config ?? process.env.WINDROSE_CONFIG ?? "windrose.local.json");
const cases = positionals.length ? [...new Set(positionals)] : notifyParent ? ["codex"] : ["codex", "claude"];
const protocols = protocol === "both" ? ["auto", 1] as const : [protocol === "1" ? 1 : "auto"] as const;

// Optional transparent adapter proxy. It writes only update kinds, field names, local
// session aliases, and marker-presence booleans, with no transcript or raw RPC payload.
const traceWrapper = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [target, markersJson, command, ...args] = process.argv.slice(2);
const markers = JSON.parse(markersJson);
const proc = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
proc.on("error", () => { process.exitCode = 127; });
proc.on("exit", (code) => { process.exitCode = code ?? 1; });
process.stdin.pipe(proc.stdin);
proc.stdout.pipe(process.stdout);
const aliases = new Map();
function label(id) {
  if (typeof id !== "string") return undefined;
  if (!aliases.has(id)) aliases.set(id, "session-" + (aliases.size + 1));
  return aliases.get(id);
}
let count = 0;
const incoming = createInterface({ input: process.stdin, crlfDelay: Infinity });
incoming.on("line", line => {
  try {
    const message = JSON.parse(line);
    if (!["session/prompt", "_session/steering"].includes(message.method)) return;
    appendFileSync(target, JSON.stringify({ n: ++count, at: Date.now(),
      session: label(message.params?.sessionId), type: message.method, direction: "request" }) + "\n");
  } catch { /* Preserve the original forwarded bytes. */ }
});
for await (const line of createInterface({ input: proc.stdout, crlfDelay: Infinity })) {
  if (count >= 4000) continue;
  try {
    const message = JSON.parse(line);
    if (message.method !== "session/update") continue;
    const update = message.params?.update;
    if (!update || typeof update !== "object") continue;
    const content = JSON.stringify(update);
    appendFileSync(target, JSON.stringify({
      n: ++count,
      at: Date.now(),
      session: label(message.params.sessionId),
      type: update.sessionUpdate,
      fields: Object.keys(update).sort(),
      sender: label(update.senderSessionId),
      recipient: label(update.recipientSessionId),
      child: label(update.sessionId),
      toolCall: label(update.toolCallId),
      wait: typeof update.title === "string" && /wait/i.test(update.title),
      status: update.status,
      markers: markers.map(marker => content.includes(marker)),
    }) + "\n");
  } catch { /* The proxy never changes forwarded RPC bytes. */ }
}
`;

type TraceRow = {
  n: number; at: number; session: string; type: string; toolCall?: string; wait?: boolean; status?: string;
};

async function parentWaiting(path: string) {
  let text = "";
  try { text = await readFile(path, "utf8"); } catch { return; }
  const rows: TraceRow[] = [];
  for (const line of text.trim().split("\n").filter(Boolean)) {
    try { rows.push(JSON.parse(line)); } catch { /* The final trace line may still be in flight. */ }
  }
  const root = rows.find(row => row.type === "subagent_update")?.session;
  if (!root) return;
  const waits = new Map<string, { id: string; start?: number; status?: string; waiting: boolean }>();
  for (const row of rows) {
    if (row.session !== root || !row.toolCall || !["tool_call", "tool_call_update"].includes(row.type)) continue;
    const item = waits.get(row.toolCall) ?? { id: row.toolCall, waiting: false };
    item.waiting ||= row.wait === true;
    item.status = row.status ?? item.status;
    if (item.status === "in_progress") item.start ??= row.at;
    waits.set(row.toolCall, item);
  }
  const started = [...waits.values()].filter(item => item.waiting && item.start !== undefined);
  const latest = started.at(-1);
  if (started.length < 2 || latest?.status !== "in_progress" ||
    !started.slice(0, -1).some(item => item.status === "completed")) return;
  return { count: started.length, firstWaitStatus: started[0].status, waitCall: latest.id, startedAt: latest.start! };
}

// Match only the newly created smoke session's rollout filename, then validate
// its session metadata against the temporary project before consulting wait results.
async function nativeWaits(home: string, sessionId: string, directory: string) {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error("测试父会话标识无效");
  for (const time of [Date.now(), Date.now() - 86_400_000]) {
    const date = new Date(time);
    const day = join(home, "sessions", String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"));
    let files: string[];
    try { files = await readdir(day); } catch { continue; }
    const filename = files.find(name => name.endsWith(`-${sessionId}.jsonl`));
    if (!filename) continue;
    const rows = (await readFile(join(day, filename), "utf8")).trim().split("\n");
    const meta = JSON.parse(rows[0]).payload;
    assert.equal(meta.id, sessionId);
    assert.equal(await realpath(meta.cwd), await realpath(directory), "测试记录项目不匹配");
    const waits = new Map<string, { id: string; at: number; timeoutMs?: number; result?: { message?: string; timed_out?: boolean } }>();
    for (const line of rows.slice(1)) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const payload = row.payload;
      if (payload?.type === "function_call" && payload.name === "wait_agent") {
        try {
          const timeoutMs = JSON.parse(payload.arguments).timeout_ms;
          waits.set(payload.call_id, { id: payload.call_id, at: Date.parse(row.timestamp), timeoutMs });
        } catch { /* Ignore malformed calls. */ }
      } else if (payload?.type === "function_call_output" && waits.has(payload.call_id)) {
        try { waits.get(payload.call_id)!.result = JSON.parse(payload.output); } catch { /* Ignore non-JSON output. */ }
      }
    }
    return [...waits.values()];
  }
}
async function smoke(entry: ServiceConfig["tools"][number], mode: "auto" | 1) {
  const directory = await mkdtemp(join(tmpdir(), "windrose-subagent-smoke-"));
  const tag = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
  const markers = [`SMOKE_CHILD_A_${tag}`, `SMOKE_CHILD_B_${tag}`];
  const parentMarker = `SMOKE_PARENT_${tag}`;
  let traced = entry;
  const tracePath = join(directory, "rpc-summary.jsonl");
  if (trace) {
    const wrapperPath = join(directory, "trace-adapter.mjs");
    await writeFile(wrapperPath, traceWrapper, { mode: 0o600 });
    traced = { ...entry, command: process.execPath, args: [wrapperPath, tracePath,
      JSON.stringify([...markers, parentMarker]), entry.command, ...entry.args] };
  }
  const { start, close, http, snapshot, markUncertainExit, cleanup } = createSmokeWorkstation(directory, traced, mode, {
    projectName: "子 Agent 临时验收", httpTimeoutMs: 30_000, bindWorkstation: true,
    paApiKeyEnv: configured.personalAgent?.apiKeyEnv,
  });
  const seen = new Map<string, Child>();
  const transitions = new Map<string, string[]>();
  const observations: Record<string, unknown> = {
    tool: entry.id, requested: mode, dispatched: false, sawLive: false, cancelSupported: false, cancelAccepted: false,
    observedCancellation: false, siblingDelivered: false, parentDelivered: false, persisted: false,
  };
  function record(children: Child[]) {
    for (const child of children) {
      seen.set(child.childKey, child);
      const state = [child.state, child.stopReason, child.cancelSupported ? "can-cancel" : "",
        child.cancelling ? "cancelling" : "", child.cancelUnconfirmed ? "cancel-unconfirmed" : ""].filter(Boolean).join(":");
      const states = transitions.get(child.childKey) ?? [];
      if (state !== states.at(-1)) states.push(state);
      transitions.set(child.childKey, states);
    }
  }

  let receipt: Receipt | undefined;
  let cancelledKey: string | undefined;
  let namedTarget: string | undefined;
  let notifiedAt: number | undefined;
  let nativeWaitId: string | undefined;
  const codexHome = resolve(entry.env?.CODEX_HOME ?? process.env.CODEX_HOME ?? join(homedir(), ".codex"));
  try {
    await start();
    // Both child tasks are pure reasoning. A is somewhat longer so the UI can observe the cancellation capability.
    receipt = await http<Receipt>("/api/tasks", { projectId: "smoke", toolId: entry.id, instruction:
      `Please test your native subagent delegation feature. Start exactly TWO independent child agents using only native subagent creation, preferably in parallel. Do not create additional agents, read or write any files, execute commands, use external tools, or access the network. This is a pure text-only test.
Child A title smoke-slow-a: "Without any tools or subagents, think through a moderately difficult counting problem. By mental reasoning only, find how many length-14 strings over A,B,C have exactly five As, four Bs and five Cs, with no equal consecutive letters and starting with A. Verify your reasoning with a second mental approach. Do not reveal the calculation. Return exactly ${markers[0]} when finished. Do not call tools, read files, write files or execute commands."
Child B title smoke-short-b: "Return exactly ${markers[1]} immediately. Do not call tools, create agents, read or write files, execute commands, use external tools, or access the network."
${notifyParent ? `After launching both children, use your native wait_agent tool with timeout_ms=120000 and wait for the child results. The operator will cancel child smoke-slow-a using the client UI. When child B returns, if you have not yet received an explicit user notification that A was cancelled, invoke wait_agent again with timeout_ms=120000 to wait for that notification. Do not keep calling tools after seeing the cancellation notification. After you receive it, return exactly ${parentMarker}, without waiting further or restarting any child.` :
  `After launching both independent children, immediately return exactly ${parentMarker} without a wait or join call. Let the children finish their own text-only work independently. The operator may cancel one child using the client UI. Do not restart or replace it. No further work is needed.`}` });
    observations.dispatched = true;
    const deadline = Date.now() + 170_000;
    let final: Assignment | undefined;
    let attemptedGeneration: string | undefined;
    while (Date.now() < deadline) {
      const status: Status = await snapshot<Status>(receipt.taskId);
      const active = status.liveAssignments?.find(item => item.assignmentId === receipt!.assignmentId);
      const children = (active?.subagents ?? []).filter(child => child.parentId !== child.sessionId);
      if (children.length) observations.sawLive = true;
      if (active?.parentDelivered) observations.parentDeliveredWhileChildActive = true;
      record(children);
      const available = children.filter(child => child.cancelSupported &&
        (child.state === "running" || child.state === "requires_action"));
      if (available.length) observations.cancelSupported = true;
      const identified = available.find(child => /smoke[ -]slow[ -]a|length-14 strings|counting problem/i.test([child.title, child.description].join(" ")));
      // Only cancel after two siblings have been identified or observed, and only the slow child unless the tool omits descriptions.
      if (!cancelledKey && seen.size >= 2 && available.length) {
        const chosen = identified ?? (!notifyParent ? available.find(child =>
          !/smoke[ -]short[ -]b|immediately/i.test([child.title, child.description].join(" "))) : undefined);
        if (chosen && attemptedGeneration !== `${chosen.childKey}:${chosen.generation}`) {
          attemptedGeneration = `${chosen.childKey}:${chosen.generation}`;
          try {
            const key = randomUUID();
            const path: string = `/api/assignments/${receipt.assignmentId}/subagents/${chosen.childKey}/cancel`;
            const request = { generation: chosen.generation };
            const cancelled: { childKey: string; assignmentId: string } = await http<{ childKey: string; assignmentId: string }>(path, request, 202, key);
            assert.equal(cancelled.childKey, chosen.childKey);
            assert.equal(cancelled.assignmentId, receipt.assignmentId);
            cancelledKey = chosen.childKey;
            namedTarget = identified ? "slow-a" : "unknown";
            observations.cancelAccepted = true;
            assert.deepEqual(await http(path, request, 202, key), cancelled, "相同幂等键重复回执变化");
          } catch (error) {
            if ((error as { status?: number }).status !== 409) throw error;
            observations.cancelRace = true;
          }
        }
      }
      const task: Task = await http<Task>(`/api/tasks/${receipt.taskId}`);
      const assignment = task.assignments.find(item => item.assignmentId === receipt!.assignmentId);
      assert.ok(assignment);
      if (notifyParent && cancelledKey && !notifiedAt && assignment.state === "running") {
        const cancelled = children.find(child => child.childKey === cancelledKey);
        const siblingDone = children.some(child => child.childKey !== cancelledKey && child.state === "idle" &&
          child.stopReason === "end_turn" && child.text.includes(markers[1]));
        if (cancelled?.state === "idle" && cancelled.stopReason === "cancelled" && siblingDone && cancelled.canNotifyParent) {
          const waiting = await parentWaiting(tracePath);
          // The native wait must actually have begun a second blocking call, not just
          // have a running root dispatch. Require a short stable waiting interval.
          if (waiting && Date.now() - waiting.startedAt >= 1000 && Date.now() - waiting.startedAt < 30_000) {
            const waits = await nativeWaits(codexHome, cancelled.parentId, directory);
            const native = waits?.at(-1);
            if (!native || waits!.length < 2 || native.result || (native.timeoutMs ?? 0) < 100_000) {
              await delay(150);
              continue;
            }
            nativeWaitId = native.id;
            observations.waitBeforeNotify = { ...waiting, elapsedMs: Date.now() - waiting.startedAt };
            observations.nativeWaitTimeoutMs = native.timeoutMs;
            const path: string = `/api/assignments/${receipt.assignmentId}/subagents/${cancelledKey}/notify-parent`;
            const generation = { generation: cancelled.generation };
            const key = randomUUID();
            notifiedAt = Date.now();
            const notification: { outcome: string } = await http<{ outcome: string }>(path, generation, 200, key);
            assert.equal(notification.outcome, "injected", "通知未注入原轮次");
            assert.deepEqual(await http(path, generation, 200, key), notification, "通知重复请求回执变化");
            observations.parentNotification = notification.outcome;
            observations.notificationReceiptReplay = true;
          }
        }
      }
      if (notifiedAt && Date.now() - notifiedAt > 60_000) throw new Error("通知后父任务未在 60 秒内交付");
      if (assignment.state === "succeeded") { final = assignment; break; }
      if (assignment.state === "needs_check") markUncertainExit();
      if (["failed", "needs_check", "interrupted"].includes(assignment.state)) throw new Error(`${assignment.state}: ${assignment.error ?? "未交付"}`);
      await delay(150);
    }
    assert.ok(final, "子会话等待超时");
    observations.actualProtocol = final.acpVersion;
    assert.equal(final.acpVersion, mode === "auto" ? 2 : 1);
    observations.parentDelivered = Boolean(final.result?.text.trim());
    observations.parentMarker = Boolean(final.result?.text.includes(parentMarker));
    assert.ok(observations.parentDelivered, "父会话没有交付答复");
    assert.ok(Number.isFinite(final.telemetry?.firstOutputMs), "父答复缺少首字耗时");
    observations.parentFirstOutputMs = final.telemetry?.firstOutputMs;
    observations.parentTotalTokens = final.telemetry?.tokens?.totalTokens;
    if (notifyParent) {
      assert.ok(notifiedAt, "未在父级第二次真实等待时发送取消通知");
      assert.equal(namedTarget, "slow-a", "未确认取消慢 A");
      assert.ok(observations.parentMarker, "父会话未返回验收标记");
      observations.notificationToDeliveryMs = Date.now() - notifiedAt;
      assert.ok(Number(observations.notificationToDeliveryMs) < 60_000, "父模型未提前退出等待");
      assert.equal((await http<Task>(`/api/tasks/${receipt.taskId}`)).assignments.length, 1, "通知产生额外派发");
      observations.singleAssignment = true;
      const wireRequests = (await readFile(tracePath, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
        .filter(row => row.direction === "request");
      assert.equal(wireRequests.filter(row => row.type === "session/prompt").length, 1, "产生额外原生 prompt");
      assert.equal(wireRequests.filter(row => row.type === "_session/steering").length, 1, "通知重复注入");
      observations.singleSteer = true;
      const parentSession = seen.get(cancelledKey!)!.parentId;
      const native = (await nativeWaits(codexHome, parentSession, directory))?.find(wait => wait.id === nativeWaitId);
      assert.equal(native?.result?.message, "Wait interrupted by new input.", "原生等待没有被新消息唤醒");
      assert.equal(native?.result?.timed_out, false);
      observations.nativeWaitOutcome = native.result.message;
    }

    const allFeedback = final.processFeedback?.subagents ?? [];
    const persisted = allFeedback.filter(child => child.parentId !== child.sessionId);
    observations.followupParentMarker = allFeedback.some(child => child.parentId === child.sessionId && child.text.includes(parentMarker));
    record(persisted);
    const cancelled = cancelledKey && persisted.find(child => child.childKey === cancelledKey);
    observations.observedCancellation = Boolean(cancelled && cancelled.stopReason === "cancelled");
    const siblings = persisted.filter(child => child.childKey !== cancelledKey);
    const siblingMarkers = markers.filter(marker => siblings.some(child => child.text.includes(marker)));
    observations.siblingDelivered = siblingMarkers.length > 0;
    observations.observedSiblingMarker = markers.some(marker => [...seen.values()]
      .some(child => child.childKey !== cancelledKey && child.text.includes(marker)));
    observations.persisted = persisted.length >= 2 && persisted.every(child => seen.has(child.childKey));
    observations.childCount = persisted.length;
    observations.cancelledTarget = namedTarget;
    observations.children = persisted.map(child => ({
      title: child.title, state: child.state, stopReason: child.stopReason,
      marker: markers.find(marker => child.text.includes(marker))?.split("_")[2],
      target: child.childKey === cancelledKey, transitions: transitions.get(child.childKey),
    }));

    await close();
    await start();
    const restored = (await http<Task>(`/api/tasks/${receipt.taskId}`)).assignments[0];
    assert.equal(restored.result?.text, final.result?.text);
    assert.deepEqual(restored.telemetry, final.telemetry);
    assert.deepEqual(restored.processFeedback?.subagents, final.processFeedback?.subagents);
    observations.restored = true;
    if (!observations.sawLive || seen.size < 2) {
      observations.outcome = "unavailable";
      observations.reason = "工具或模型未公开两个独立子会话";
    } else {
      assert.ok(observations.persisted, "子会话记录未完整持久化");
      assert.ok(observations.siblingDelivered, "未取消的子会话未观察到标记");
      if (observations.cancelAccepted) {
        if (!observations.observedCancellation) {
          observations.outcome = "unconfirmed";
          observations.reason = "取消回执已受理，但工具没有报告可确认的取消终态";
        } else observations.outcome = "passed";
      } else {
        observations.outcome = "partial";
        observations.reason = observations.cancelSupported ? "活动取消窗口已结束" : "没有观察到活动子会话声明取消能力";
      }
    }
  } catch (error) {
    observations.reason = error instanceof Error ? error.message : String(error);
    observations.outcome = !observations.sawLive &&
      /需要人工处理|认证|登录|login|unauthori[sz]ed|authentication|not logged|not authenticated|ENOENT|启动.*失败/i.test(String(observations.reason))
      ? "unavailable" : "failed";
    if (!observations.childCount) {
      observations.childCount = seen.size;
      observations.observedCancellation = Boolean(cancelledKey && seen.get(cancelledKey)?.stopReason === "cancelled");
      observations.observedSiblingText = [...seen.values()].some(child => child.childKey !== cancelledKey && child.text.trim());
      if (receipt) {
        try {
          const stored = (await http<Task>(`/api/tasks/${receipt.taskId}`)).assignments.find(item => item.assignmentId === receipt!.assignmentId);
          observations.parentDelivered = Boolean(stored?.result?.text.trim());
          observations.persisted = Boolean(stored?.processFeedback?.subagents?.length);
          observations.persistedSiblingText = Boolean(stored?.processFeedback?.subagents?.some(child => child.childKey !== cancelledKey && child.text.trim()));
          observations.actualProtocol = stored?.acpVersion;
        } catch { /* Preserve the observed live states on a disconnected service. */ }
      }
      observations.children = [...seen.values()].map(child => ({
        title: child.title, state: child.state, stopReason: child.stopReason,
        target: child.childKey === cancelledKey, transitions: transitions.get(child.childKey),
      }));
    }
  } finally {
    try { await close(); } catch { /* Keep the directory for inspection. */ }
    if (trace) {
      try {
        const rows = (await readFile(tracePath, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
        const kinds = new Map<string, number>();
        for (const { type } of rows) kinds.set(type, (kinds.get(type) ?? 0) + 1);
        observations.rpcSummary = { counts: Object.fromEntries(kinds),
          markerFrames: rows.filter(row => row.markers?.some(Boolean)).slice(0, 40) };
      } catch { observations.rpcSummary = "no trace"; }
    }
    await cleanup(observations);
    console.log(JSON.stringify(observations));
  }
  return observations.outcome;
}

let failed = false;
for (const id of cases) {
  const entry = configured.tools.find(tool => tool.id === id);
  if (!entry) {
    console.log(JSON.stringify({ tool: id, outcome: "unavailable", reason: "本机配置中未登记工具" }));
    if (notifyParent) failed = true;
    continue;
  }
  for (const mode of protocols) {
    const outcome = await smoke(entry, mode);
    if (notifyParent ? outcome !== "passed" : outcome === "failed") failed = true;
  }
}
if (failed) process.exitCode = 1;
