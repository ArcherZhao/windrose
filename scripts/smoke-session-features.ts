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
type Assignment = { assignmentId: string; acpVersion?: 1 | 2;
  sessionId: string | null; state: string; error?: string; result?: { text: string };
  forkPoints?: SessionForkPoint[]; forkDeliveredFromAssignmentId?: string };
type Task = { assignments: Assignment[] };
type ReadPage = { readerId: string; revision: number; mode: "append" | "replace"; hasCursor: boolean;
  events: { id: string; role: string; text: string }[]; forkPoints?: SessionForkPoint[] };
const { positionals, values } = parseArgs({
  allowPositionals: true, options: { protocol: { type: "string" }, config: { type: "string" } },
});
const protocol = values.protocol ?? "both";
if (!["both", "auto", "1"].includes(protocol) || positionals.some(id => !["codex", "claude"].includes(id))) {
  console.error("用法：node scripts/smoke-session-features.ts [codex|claude ...] [--protocol both|auto|1] [--config <路径>]");
  process.exit(2);
}

const configured = loadConfig(values.config ?? process.env.WINDROSE_CONFIG ?? "windrose.local.json");
const cases = (positionals.length ? [...new Set(positionals)] : ["codex", "claude"]);
const protocols = protocol === "both" ? ["auto", 1] as const : [protocol === "1" ? 1 : "auto"] as const;

async function smoke(entry: ServiceConfig["tools"][number], mode: "auto" | 1) {
  const directory = await mkdtemp(join(tmpdir(), "windrose-session-smoke-"));
  const { start, close, http, markUncertainExit, cleanup } = createSmokeWorkstation(directory, entry, mode, {
    projectName: "临时会话验收", httpTimeoutMs: 110_000, paApiKeyEnv: configured.personalAgent?.apiKeyEnv,
  });
  const readers = new Set<string>();
  const observations: Record<string, unknown> = { tool: entry.id, requested: mode, dispatched: false, initialRead: false,
    resumed: false, incremental: false, forked: false };
  async function readTask(taskId: string) { return http<Task>(`/api/tasks/${taskId}`); }
  async function settled(receipt: Receipt, tick?: () => Promise<void>) {
    const deadline = Date.now() + 150_000;
    while (Date.now() < deadline) {
      const assignment = (await readTask(receipt.taskId)).assignments.find(item => item.assignmentId === receipt.assignmentId);
      assert.ok(assignment);
      if (assignment.state === "succeeded") {
        assert.ok(assignment.result && assignment.sessionId, "缺少真实会话 ID 或已交付结果");
        return assignment;
      }
      if (assignment.state === "needs_check") markUncertainExit();
      if (["failed", "interrupted", "needs_check"].includes(assignment.state)) throw new Error(`${assignment.state}: ${assignment.error ?? "未交付"}`);
      if (tick) await tick();
      await delay(tick ? 1_000 : 350);
    }
    throw new Error("等待真实派发交付超时");
  }
  async function startRead(sessionId: string, taskId?: string, assignmentId?: string) {
    const page = await http<ReadPage>("/api/sessions/read", { projectId: "smoke", toolId: entry.id, sessionId,
      ...(taskId && assignmentId ? { taskId, assignmentId } : {}) }, 200);
    if (!taskId) readers.add(page.readerId);
    return page;
  }
  async function closeRead(page: ReadPage) {
    if (!readers.delete(page.readerId)) return;
    await http("/api/sessions/read/close", { readerId: page.readerId }, 204);
  }
  try {
    await start();
    const tag = randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase();
    const firstMarker = `WINDROSE_A_${tag}`;
    const secondMarker = `WINDROSE_B_${tag}`;
    const firstReceipt = await http<Receipt>("/api/tasks", { projectId: "smoke", toolId: entry.id,
      instruction: `The first marker for this conversation is ${firstMarker}. Remember it. Reply exactly with this first marker. Do not invoke any tools, execute commands, access files or use the network.` });
    const first = await settled(firstReceipt);
    assert.equal(first.result!.text.trim(), firstMarker);
    observations.dispatched = true;
    observations.actualProtocol = first.acpVersion;
    assert.equal(first.acpVersion, mode === "auto" ? 2 : 1);

    let page = await startRead(first.sessionId!);
    assert.equal(page.mode, "replace");
    assert.ok(page.events.some(event => event.role === "assistant" && event.text.includes(firstMarker)), "首次跟看缺少标记 A");
    observations.initialRead = true;
    observations.readCursor = page.hasCursor;
    const history = new Map(page.events.map(event => [event.id, event]));
    let sawIncremental = false;
    async function refresh() {
      const next = await http<ReadPage>("/api/sessions/read", { readerId: page.readerId, revision: page.revision }, 200);
      assert.equal(next.readerId, page.readerId);
      assert.equal(next.revision, page.revision + 1);
      if (next.mode === "replace") history.clear();
      if (next.mode === "append" && next.events.some(event => event.text.includes(secondMarker))) sawIncremental = true;
      next.events.forEach(event => history.set(event.id, event));
      page = next;
    }
    const secondReceipt = await http<Receipt>(`/api/tasks/${firstReceipt.taskId}/assignments`, { toolId: entry.id,
      resumeFromAssignmentId: first.assignmentId,
      instruction: `The second marker for this conversation is ${secondMarker}. Remember it. Reply exactly with this second marker. Do not invoke any tools, execute commands, access files or use the network.` });
    const second = await settled(secondReceipt, refresh);
    assert.equal(second.sessionId, first.sessionId, "续聊创建了错误的会话");
    assert.equal(second.result?.text.trim(), secondMarker);
    observations.resumed = true;
    for (let count = 0; count < 8; count++) {
      if ([...history.values()].some(event => event.role === "assistant" && event.text.includes(secondMarker))) break;
      await refresh();
      await delay(500);
    }
    assert.ok([...history.values()].some(event => event.role === "assistant" && event.text.includes(firstMarker)));
    assert.ok([...history.values()].some(event => event.role === "assistant" && event.text.includes(secondMarker)), "跟看缺少标记 B");
    observations.incremental = sawIncremental;
    observations.synchronized = true;
    assert.ok(!observations.readCursor || sawIncremental, "已提供续读游标但未增量返回标记 B");
    await closeRead(page);

    const detail = await readTask(firstReceipt.taskId);
    const source = detail.assignments.find(item => item.assignmentId === first.assignmentId)!;
    const later = detail.assignments.find(item => item.assignmentId === second.assignmentId)!;
    let selected = source.forkPoints?.find(point => point.canFork && point.boundary === "after");
    let fromAssignmentId = source.assignmentId;
    if (!selected) {
      const checked = await startRead(first.sessionId!, firstReceipt.taskId, source.assignmentId);
      selected = checked.forkPoints?.find(point => point.canFork && point.boundary === "after");
    }
    if (!selected) {
      fromAssignmentId = later.assignmentId;
      selected = later.forkPoints?.find(point => point.canFork && point.boundary === "before");
      if (!selected) {
        const checked = await startRead(first.sessionId!, firstReceipt.taskId, later.assignmentId);
        selected = checked.forkPoints?.find(point => point.canFork && point.boundary === "before");
      }
    }
    assert.ok(selected, "工具没有提供本系统能核实的首轮结束或第二轮开始分叉点");
    observations.forkBoundary = selected.boundary;
    const forkReceipt = await http<Receipt>(`/api/tasks/${firstReceipt.taskId}/assignments/fork`, { toolId: entry.id,
      forkFromAssignmentId: fromAssignmentId, cursorId: selected.cursorId,
      instruction: "Using only earlier messages in this conversation, reply with the first marker, a vertical bar, then the second marker if you have seen it or NONE if not. Return just those values without quotes or spaces. Do not invoke any tools, execute commands, access files or use the network." });
    const fork = await settled(forkReceipt);
    assert.notEqual(fork.sessionId, first.sessionId, "分叉复用了原会话");
    assert.equal(fork.forkDeliveredFromAssignmentId, fromAssignmentId);
    assert.equal(fork.result?.text.trim(), `${firstMarker}|NONE`, "分叉未保留第一轮或意外包含第二轮");
    const forkPage = await startRead(fork.sessionId!);
    assert.ok(forkPage.events.some(event => event.text.includes(firstMarker)));
    assert.ok(!forkPage.events.some(event => event.text.includes(secondMarker)), "只读分支历史含父会话未来标记");
    await closeRead(forkPage);
    observations.forked = true;
    observations.outcome = "passed";
  } catch (error) {
    observations.reason = error instanceof Error ? error.message : String(error);
    observations.outcome = !observations.dispatched &&
      /需要人工处理|认证|登录|login|unauthori[sz]ed|authentication|not logged|not authenticated|ENOENT|找不到|启动.*失败/i.test(String(observations.reason))
      ? "unavailable" : "failed";
  } finally {
    for (const readerId of readers) {
      try { await http("/api/sessions/read/close", { readerId }, 204); }
      catch { /* workbench shutdown also releases readers */ }
    }
    try { await close(); } catch { /* Keep the directory for inspection. */ }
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
    continue;
  }
  for (const mode of protocols) {
    if (await smoke(entry, mode) === "failed") failed = true;
  }
}
if (failed) process.exitCode = 1;
