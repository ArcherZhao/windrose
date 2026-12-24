// Real-tool acceptance for background work after delivery (docs/background-work-plan.md).
// Side effects: starts a temporary workstation per case with the tool commands from
// windrose.local.json, sends one short prompt that starts `sleep N` in the background,
// and uses the tool account's quota. Claude runs in "auto" mode and Codex in
// "workspace-write" so the command needs no approval. Temporary projects are removed.
//
// Only ACP v2 is covered; the workstation negotiates it as usual.
//
//   node scripts/smoke-background-work.ts [claude|codex ...] [--seconds 15] [--foreground]
// --foreground runs the command in the foreground instead. The dispatch must settle without a background wait.
// Each case prints one JSON line with an outcome; any outcome other than "passed" exits with status 1.
import { existsSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/server/main.ts";
import { createSmokeWorkstation } from "./smoke-session-helpers.ts";

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  seconds: { type: "string", default: "15" }, config: { type: "string" },
  foreground: { type: "boolean", default: false },
} });
const tools = positionals.length ? positionals : ["claude", "codex"];
const seconds = Number(values.seconds);
if (tools.some(id => !["claude", "codex"].includes(id)) || !Number.isInteger(seconds) || seconds < 3) {
  console.error("用法：node scripts/smoke-background-work.ts [claude|codex ...] [--seconds 15] [--foreground]");
  process.exit(2);
}
const configured = loadConfig(values.config ?? process.env.WINDROSE_CONFIG ?? "windrose.local.json");
const modes: Record<string, string> = { claude: "auto", codex: "workspace-write" };

type Child = { sessionId?: string; parentId?: string; text?: string; state?: string };
type Assignment = { state: string; error?: string; acpVersion?: number; result?: { text: string };
  processFeedback?: { subagents?: Child[]; background?: { outcome: string } } };
type Live = { parentDelivered?: boolean; backgroundCount?: number };

let failed = false;
for (const toolId of tools) {
  const entry = configured.tools.find(tool => tool.id === toolId);
  if (!entry) throw new Error(`配置中没有 ${toolId}`);
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-bg-smoke-")));
  const marker = join(directory, "bg-done.txt");
  const command = `sleep ${seconds} && echo done > bg-done.txt`;
  const prompt = values.foreground
    ? `Run the shell command \`${command}\` and wait for it to finish. Then reply with the single word OK.`
    : toolId === "claude"
    ? `Use the Bash tool exactly once with run_in_background set to true to run: ${command}. Do not wait for it. Reply with the single word OK and end your turn. If you are later notified that it finished, reply with the single word FINISHED.`
    : `Start the shell command \`${command}\` so that it keeps running in the background after your turn ends (start it with a short yield so the command session stays alive; do not use nohup, setsid, & or disown). Do not wait for it. Reply with the single word OK and end your turn.`;
  const workstation = createSmokeWorkstation(directory, { ...entry, defaultMode: modes[toolId] }, "auto",
    { projectName: "后台工作临时验收", httpTimeoutMs: 30_000, paApiKeyEnv: configured.personalAgent?.apiKeyEnv });
  const observation: Record<string, unknown> = { tool: toolId, foreground: values.foreground };
  const started = performance.now();
  try {
    await workstation.start();
    const { taskId } = await workstation.http<{ taskId: string }>("/api/tasks", { projectId: "smoke", toolId, instruction: prompt });
    let assignment: Assignment | undefined;
    let maxCount = 0;
    while (performance.now() - started < 5 * 60_000) {
      const live = (await workstation.http<{ liveAssignments?: Live[] }>(`/api/tasks/${taskId}/status`)).liveAssignments?.[0];
      if (live?.parentDelivered) {
        observation.deliveredAfterMs ??= Math.round(performance.now() - started);
        observation.markerAtDelivery ??= existsSync(marker);
        maxCount = Math.max(maxCount, live.backgroundCount ?? 0);
      }
      assignment = (await workstation.http<{ assignments: Assignment[] }>(`/api/tasks/${taskId}`)).assignments[0];
      if (!["queued", "starting", "running"].includes(assignment.state)) break;
      await delay(250);
    }
    const followup = assignment?.processFeedback?.subagents?.find(child => child.sessionId && child.sessionId === child.parentId);
    Object.assign(observation, {
      acpVersion: assignment?.acpVersion, state: assignment?.state, error: assignment?.error,
      answer: assignment?.result?.text.trim().slice(0, 40), maxBackgroundCount: maxCount,
      backgroundOutcome: assignment?.processFeedback?.background?.outcome,
      // The command writes the file only if it survived the delivered turn.
      backgroundCompleted: existsSync(marker), followup: followup?.text?.trim().slice(0, 40),
      settledAfterMs: Math.round(performance.now() - started),
    });
    observation.outcome = outcome(toolId, observation);
  } catch (error) {
    observation.error = error instanceof Error ? error.message : String(error);
    observation.outcome = "error";
  } finally {
    await workstation.close().catch(() => workstation.markUncertainExit());
    await workstation.cleanup(observation);
  }
  failed ||= observation.outcome !== "passed";
  console.log(JSON.stringify(observation));
}
process.exitCode = failed ? 1 : 0;

function outcome(toolId: string, o: Record<string, unknown>) {
  if (o.state !== "succeeded") return "not-succeeded";
  if (o.acpVersion !== 2) return "not-v2";
  if (!o.backgroundCompleted) return "command-not-finished";
  if (values.foreground) return o.deliveredAfterMs === undefined && o.backgroundOutcome === undefined ? "passed" : "unexpected-background-wait";
  if (o.deliveredAfterMs === undefined || !o.maxBackgroundCount) return "background-not-reported";
  if (o.markerAtDelivery) return "finished-before-delivery";
  // Only a Windrose stop is recorded; a normal finish leaves no background outcome.
  if (o.backgroundOutcome !== undefined) return "unexpected-background-outcome";
  // Claude reports after its background command ends; Codex does not start a follow-up turn.
  if (toolId === "claude" && o.followup !== "FINISHED") return "no-followup";
  return "passed";
}
