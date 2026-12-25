// Real-tool check: a cursor fork starts while its parent session runs a later turn, copies only settled history,
// and leaves the parent intact. Usage: node scripts/smoke-fork-concurrency.ts [codex|claude ...] [--config <path>] [--rounds N]
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadConfig, type ServiceConfig } from "../src/server/main.ts";
import type { SessionForkPoint } from "../src/tools/adapter.ts";
import { createSmokeWorkstation } from "./smoke-session-helpers.ts";

type Receipt = { assignmentId: string; taskId: string };
type Assignment = { assignmentId: string; sessionId: string | null; state: string; error?: string;
  result?: { text: string }; forkPoints?: SessionForkPoint[] };
const { positionals, values } = parseArgs({ allowPositionals: true,
  options: { config: { type: "string" }, rounds: { type: "string" } } });
const configured = loadConfig(values.config ?? process.env.WINDROSE_CONFIG ?? "windrose.local.json");
const rounds = Number(values.rounds ?? 1);
const noTools = "Do not invoke any tools, execute commands, access files or use the network.";

async function smoke(entry: ServiceConfig["tools"][number], round: number) {
  const directory = await mkdtemp(join(tmpdir(), "windrose-fork-concurrency-"));
  const { start, close, http, markUncertainExit, cleanup } = createSmokeWorkstation(directory, entry, "auto",
    { projectName: "分叉并行验收", httpTimeoutMs: 110_000 });
  const observations: Record<string, unknown> = { tool: entry.id, round };
  const find = async (receipt: Receipt) => (await http<{ assignments: Assignment[] }>(`/api/tasks/${receipt.taskId}`))
    .assignments.find(item => item.assignmentId === receipt.assignmentId)!;
  async function settled(receipt: Receipt) {
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline) {
      const item = await find(receipt);
      if (item.state === "succeeded") return item;
      if (item.state === "needs_check") markUncertainExit();
      if (["failed", "interrupted", "needs_check"].includes(item.state)) throw new Error(`${item.state}: ${item.error ?? "未交付"}`);
      await delay(400);
    }
    throw new Error("等待交付超时");
  }
  try {
    await start();
    const tag = randomUUID().replaceAll("-", "").slice(0, 10).toUpperCase();
    const a = `WINDROSE_A_${tag}`, b = `WINDROSE_B_${tag}`;
    const firstReceipt = await http<Receipt>("/api/tasks", { projectId: "smoke", toolId: entry.id,
      instruction: `The first marker is ${a}. Remember it. Reply exactly with this first marker. ${noTools}` });
    const first = await settled(firstReceipt);
    assert.equal(first.result?.text.trim(), a);
    const point = first.forkPoints?.find(item => item.canFork && item.boundary === "after");
    assert.ok(point, "首轮没有可用的结束分叉点");

    const secondReceipt = await http<Receipt>(`/api/tasks/${firstReceipt.taskId}/assignments`, { toolId: entry.id,
      resumeFromAssignmentId: first.assignmentId,
      instruction: `The second marker is ${b}. Remember it. First write every integer from 1 to 600, one per line, ` +
        `then on the last line write exactly this second marker. ${noTools}` });
    for (let i = 0; (await find(secondReceipt)).state !== "running"; i++) {
      assert.ok(i < 300, "原会话第二轮未进入运行");
      await delay(200);
    }
    const forkReceipt = await http<Receipt>(`/api/tasks/${firstReceipt.taskId}/assignments/fork`, { toolId: entry.id,
      forkFromAssignmentId: first.assignmentId, cursorId: point.cursorId,
      instruction: "Using only earlier messages in this conversation, reply with the first marker, a vertical bar, then the " +
        `second marker if you have seen it or NONE if not. Return just those values without quotes or spaces. ${noTools}` });
    // The fork must leave the queue while the parent's later turn is still running.
    for (let i = 0; ; i++) {
      const [fork, parent] = await Promise.all([find(forkReceipt), find(secondReceipt)]);
      if (fork.state !== "queued") {
        observations.forkStartedWhileParent = parent.state;
        break;
      }
      assert.ok(i < 100, `分叉一直排队，原会话状态 ${parent.state}`);
      await delay(100);
    }
    assert.equal(observations.forkStartedWhileParent, "running", "分叉没有在原会话运行期间启动");
    const [fork, second] = await Promise.all([settled(forkReceipt), settled(secondReceipt)]);
    assert.notEqual(fork.sessionId, first.sessionId, "分叉复用了原会话");
    assert.equal(fork.result?.text.trim(), `${a}|NONE`, "分叉未保留第一轮或包含了进行中的第二轮");
    assert.ok(second.result?.text.trim().endsWith(b), "原会话第二轮结果异常");
    const third = await settled(await http<Receipt>(`/api/tasks/${firstReceipt.taskId}/assignments`, { toolId: entry.id,
      resumeFromAssignmentId: second.assignmentId,
      instruction: `Reply with the first marker, a vertical bar, then the second marker. Return just those values. ${noTools}` }));
    assert.equal(third.sessionId, first.sessionId);
    assert.equal(third.result?.text.trim(), `${a}|${b}`, "分叉后原会话历史异常");
    observations.outcome = "passed";
  } catch (error) {
    observations.outcome = "failed";
    observations.reason = error instanceof Error ? error.message : String(error);
  } finally {
    try { await close(); } catch { /* Keep the directory for inspection. */ }
    await cleanup(observations);
    console.log(JSON.stringify(observations));
  }
  return observations.outcome;
}

let failed = false;
for (const id of positionals.length ? [...new Set(positionals)] : ["claude", "codex"]) {
  const entry = configured.tools.find(tool => tool.id === id);
  if (!entry) {
    console.log(JSON.stringify({ tool: id, outcome: "unavailable", reason: "本机配置中未登记工具" }));
    continue;
  }
  for (let round = 1; round <= rounds; round++) if (await smoke(entry, round) === "failed") failed = true;
}
if (failed) process.exitCode = 1;
