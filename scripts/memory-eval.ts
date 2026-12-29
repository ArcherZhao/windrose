import { lstatSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serviceConfigPath } from "../src/config-path.ts";
import type { ContextManifest } from "../src/memory/types.ts";
import { loadConfig } from "../src/server/service-config.ts";

export type GroupStats = {
  tasks: number;
  assignments: number;
  avgDispatchTurns: number | null;
  succeeded: number;
  successRate: number | null;
  medianInstructionChars: number | null;
  avgInstructionChars: number | null;
};

export type EvalStatsReport = {
  days: number | null;
  tasks: { total: number; withContext: GroupStats; withoutContext: GroupStats; unknownContext: GroupStats };
  context: {
    totalAssignments: number;
    enabledAssignments: number;
    sendStatus: Record<SendStatus, number>;
    avgMemoryTokens: number | null;
    avgIncluded: number | null;
    silentRate: number | null;
    memoryToolAssignments: number;
  };
  changes: Record<"consolidator" | "pa" | "user" | "revert", number> & { revertRate: number | null };
  verdicts?: {
    eligibleTasks: number; annotatedTasks: number; taskCoverage: number | null;
    eligibleAssignments: number; annotatedAssignments: number; assignmentCoverage: number | null;
    distribution: { accepted: number; revised: number; rejected: number; review_dismissed: number };
    acceptanceRate: number | null;
    reviews: {
      total: number; completed: number; conclusions: { PASS: number; CONCERNS: number; BLOCK: number };
      reworked: number; reworkRate: number | null; dismissed: number; dismissalRate: number | null;
      worktreeWarnings: number;
    };
  };
};

function hasTable(db: DatabaseSync, name: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function tableColumns(db: DatabaseSync, name: string) {
  return new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(name).map(row => row.name));
}

function notCancelled(db: DatabaseSync) {
  return tableColumns(db, "assignments").has("cancelled_at") ? "a.cancelled_at IS NULL" : "1";
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function round(value: number | null, digits = 2) {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percent(value: number | null) {
  return value === null ? "N/A" : `${(value * 100).toFixed(1)}%`;
}

function parseManifest(raw: string): ContextManifest | undefined {
  try {
    const parsed = JSON.parse(raw) as ContextManifest;
    if (typeof parsed?.enabled === "boolean" && Number.isFinite(parsed.memoryTokens) && Array.isArray(parsed.included)) return parsed;
  } catch { return undefined; }
}

type SendStatus = "delivered" | "attempted" | "frozen" | "unknown";
type AssignmentCounts = { assignments: number; succeeded: number; chars: number; lengths: Map<number, number> };
type Cohort = AssignmentCounts & { tasks: number };

const preSendStages = new Set(["starting", "creating_session", "resuming_session", "configuring_session"]);

function contextEvidence(db: DatabaseSync) {
  const columns = tableColumns(db, "assignment_contexts");
  return {
    available: columns.has("manifest"),
    attempted: columns.has("prompt_attempted_at") ? "c.prompt_attempted_at" : "NULL",
    delivered: columns.has("delivered_at") ? "c.delivered_at" : "NULL",
  };
}

function statsCohort(): Cohort {
  return { tasks: 0, assignments: 0, succeeded: 0, chars: 0, lengths: new Map() };
}

function summarizeGroup(group: Cohort): GroupStats {
  const { tasks, assignments, succeeded, chars, lengths } = group;
  let median = null;
  if (assignments) {
    const lower = Math.ceil(assignments / 2);
    const upper = Math.floor(assignments / 2) + 1;
    let seen = 0;
    let lowerValue: number | undefined;
    for (const [length, count] of [...lengths].sort(([left], [right]) => left - right)) {
      seen += count;
      if (seen >= lower) lowerValue ??= length;
      if (seen >= upper) {
        median = (lowerValue! + length) / 2;
        break;
      }
    }
  }
  return {
    tasks,
    assignments,
    avgDispatchTurns: tasks ? round(assignments / tasks) : null,
    succeeded,
    successRate: assignments ? round(succeeded / assignments, 4) : null,
    medianInstructionChars: round(median, 1),
    avgInstructionChars: assignments ? round(chars / assignments, 1) : null,
  };
}

function collectVerdictStats(db: DatabaseSync, cutoff: string | null): EvalStatsReport["verdicts"] {
  if (!hasTable(db, "assignment_verdicts") || !hasTable(db, "assignment_reviews")) return;
  const params = cutoff ? [cutoff] : [];
  const cohort = cutoff ? "AND t.created_at >= ?" : "";
  const { eligibleTasks, annotatedTasks, eligibleAssignments, annotatedAssignments, accepted, revised, rejected,
    review_dismissed } = db.prepare(`
    SELECT count(DISTINCT t.id) AS eligibleTasks,
      count(DISTINCT t.id) FILTER (WHERE v.assignment_id IS NOT NULL) AS annotatedTasks,
      count(*) AS eligibleAssignments, count(v.assignment_id) AS annotatedAssignments,
      count(*) FILTER (WHERE v.verdict = 'accepted') AS accepted,
      count(*) FILTER (WHERE v.verdict = 'revised') AS revised,
      count(*) FILTER (WHERE v.verdict = 'rejected') AS rejected,
      count(*) FILTER (WHERE v.verdict = 'review_dismissed') AS review_dismissed
    FROM assignments a JOIN tasks t ON t.id = a.task_id
    LEFT JOIN assignment_verdicts v ON v.assignment_id = a.id
    WHERE a.state = 'succeeded' ${cohort}`).get(...params)! as Record<string, number>;
  const reworkReceipts = ["command_receipts", "archived_command_receipts"].filter(table => hasTable(db, table))
    .map(table => `
      SELECT body ->> '$.reviewAssignmentId' AS assignment_id FROM ${table}
      WHERE status = 200 AND CASE WHEN json_valid(body) THEN body ->> '$.verdict' = 'revised' ELSE 0 END
    `).join(" UNION ALL ");
  const reworkedReviews = reworkReceipts || "SELECT NULL AS assignment_id WHERE 0";
  const { total, completed, PASS, CONCERNS, BLOCK, reworked, dismissed, worktreeWarnings } = db.prepare(`
    WITH reworked_reviews AS (SELECT DISTINCT assignment_id FROM (${reworkedReviews}))
    SELECT count(*) AS total, count(*) FILTER (WHERE a.state = 'succeeded') AS completed,
      count(*) FILTER (WHERE r.parsed_verdict = 'PASS') AS PASS,
      count(*) FILTER (WHERE r.parsed_verdict = 'CONCERNS') AS CONCERNS,
      count(*) FILTER (WHERE r.parsed_verdict = 'BLOCK') AS BLOCK,
      count(reworked.assignment_id) AS reworked,
      count(*) FILTER (WHERE a.state = 'succeeded' AND review_verdict.verdict = 'review_dismissed') AS dismissed,
      count(*) FILTER (WHERE r.worktree_mutated = 1) AS worktreeWarnings
    FROM assignment_reviews r JOIN assignments a ON a.id = r.assignment_id JOIN tasks t ON t.id = a.task_id
    LEFT JOIN reworked_reviews reworked ON reworked.assignment_id = r.assignment_id
    LEFT JOIN assignment_verdicts review_verdict ON review_verdict.assignment_id = r.assignment_id
    WHERE 1 = 1 ${cohort}`).get(...params)! as Record<string, number>;
  const rate = (count: number, population: number) => population ? round(count / population, 4) : null;
  return {
    eligibleTasks, annotatedTasks, taskCoverage: rate(annotatedTasks, eligibleTasks),
    eligibleAssignments, annotatedAssignments, assignmentCoverage: rate(annotatedAssignments, eligibleAssignments),
    distribution: { accepted, revised, rejected, review_dismissed },
    acceptanceRate: rate(accepted, accepted + revised + rejected),
    reviews: {
      total, completed, conclusions: { PASS, CONCERNS, BLOCK }, reworked, reworkRate: rate(reworked, completed),
      dismissed, dismissalRate: rate(dismissed, completed), worktreeWarnings,
    },
  };
}

export function exportVerdictSamples(db: DatabaseSync, limit = 50, days?: number, now = Date.now()) {
  if (!hasTable(db, "assignment_verdicts") || !hasTable(db, "assignment_reviews") || limit <= 0) return [];
  const cutoff = days === undefined ? null : new Date(now - days * 86_400_000).toISOString();
  return db.prepare(`
    SELECT a.id AS assignmentId, t.id AS taskId, t.project_id AS projectId, a.tool_id AS toolId,
      r.source_assignment_id AS sourceAssignmentId, r.parsed_verdict AS parsedVerdict,
      v.verdict, v.reason_tags AS reasonTags, v.note, v.updated_at AS updatedAt
    FROM assignment_verdicts v JOIN assignments a ON a.id = v.assignment_id JOIN tasks t ON t.id = a.task_id
    LEFT JOIN assignment_reviews r ON r.assignment_id = a.id
    WHERE (json_array_length(v.reason_tags) > 0 OR length(trim(v.note)) > 0) ${cutoff ? "AND t.created_at >= ?" : ""}
    ORDER BY v.updated_at DESC, v.assignment_id LIMIT ?`).all(...(cutoff ? [cutoff, limit] : [limit]))
    .map(({ reasonTags, ...row }) => ({ ...row, reasonTags: JSON.parse(String(reasonTags)) as string[] }));
}

function changeStats(db: DatabaseSync, cutoff: string | null): EvalStatsReport["changes"] {
  const stats = { consolidator: 0, pa: 0, user: 0, revert: 0 };
  if (hasTable(db, "memory_changelog")) {
    for (const { actor, n } of db.prepare(`SELECT actor, count(*) AS n FROM memory_changelog
      ${cutoff ? "WHERE created_at >= ?" : ""} GROUP BY actor`).all(...(cutoff ? [cutoff] : []))) {
      if (Object.hasOwn(stats, String(actor))) stats[actor as keyof typeof stats] = Number(n);
    }
  }
  const written = stats.consolidator + stats.pa + stats.user;
  return { ...stats, revertRate: written ? round(stats.revert / written, 4) : null };
}

export function collectStats(db: DatabaseSync, options: { days?: number; now?: number } = {}): EvalStatsReport {
  const cutoff = options.days !== undefined
    ? new Date((options.now ?? Date.now()) - options.days * 86_400_000).toISOString() : null;
  const evidence = contextEvidence(db);
  const verdicts = collectVerdictStats(db, cutoff);
  const metrics = tableColumns(db, "assignment_metrics");
  const metricsAvailable = evidence.available && metrics.has("failure_stage");
  const rows = db.prepare(`
    SELECT a.task_id AS taskId, a.state, length(a.instruction) AS instructionChars,
      ${evidence.available ? "c.manifest" : "NULL"} AS manifest,
      ${evidence.attempted} AS attemptedAt, ${evidence.delivered} AS deliveredAt,
      ${metricsAvailable ? "m.failure_stage" : "NULL"} AS failureStage
    FROM tasks t
    CROSS JOIN assignments a ON a.task_id = t.id
    ${evidence.available ? "LEFT JOIN assignment_contexts c ON c.assignment_id = a.id" : ""}
    ${metricsAvailable ? "LEFT JOIN assignment_metrics m ON m.assignment_id = a.id" : ""}
    WHERE ${notCancelled(db)} ${cutoff ? "AND t.created_at >= ?" : ""}
    ORDER BY t.created_at, t.id
  `).iterate(...(cutoff ? [cutoff] : [])) as Iterable<{
    taskId: string; state: string; instructionChars: number; manifest: string | null;
    attemptedAt: string | null; deliveredAt: string | null; failureStage: string | null;
  }>;

  const withContext = statsCohort();
  const withoutContext = statsCohort();
  const unknownContext = statsCohort();
  const sendStatus: Record<SendStatus, number> = { delivered: 0, attempted: 0, frozen: 0, unknown: 0 };
  let currentId: string | undefined;
  let task = statsCohort();
  let hasExposure = false;
  let uncertainExposure = false;
  const finishTask = () => {
    if (!task.assignments) return;
    const group = hasExposure ? withContext : uncertainExposure ? unknownContext : withoutContext;
    group.tasks++;
    group.assignments += task.assignments;
    group.succeeded += task.succeeded;
    group.chars += task.chars;
    for (const [length, count] of task.lengths) group.lengths.set(length, (group.lengths.get(length) ?? 0) + count);
  };

  let totalContextAssignments = 0;
  let enabledAssignments = 0;
  let memoryTokens = 0;
  let includedCount = 0;
  let newOrHandoffEnabled = 0;
  let silentCount = 0;
  for (const row of rows) {
    if (row.taskId !== currentId) {
      finishTask();
      currentId = row.taskId;
      task = statsCohort();
      hasExposure = false;
      uncertainExposure = false;
    }
    task.assignments++;
    task.succeeded += Number(row.state === "succeeded");
    task.chars += row.instructionChars;
    task.lengths.set(row.instructionChars, (task.lengths.get(row.instructionChars) ?? 0) + 1);
    if (row.manifest === null) continue;
    totalContextAssignments++;
    const status = row.deliveredAt ? "delivered" : row.attemptedAt ? "attempted"
      : row.state === "queued" || row.state === "starting" || row.failureStage && preSendStages.has(row.failureStage)
        ? "frozen" : "unknown";
    sendStatus[status]++;
    const manifest = parseManifest(row.manifest);
    if (manifest?.enabled === false || status === "frozen") continue;
    if (!manifest || status === "unknown") {
      uncertainExposure = true;
      continue;
    }
    hasExposure = true;
    enabledAssignments++;
    memoryTokens += manifest.memoryTokens;
    includedCount += manifest.included.length;
    if (manifest.mode === "new" || manifest.mode === "handoff") {
      newOrHandoffEnabled++;
      if (!manifest.included.length) silentCount++;
    }
  }
  finishTask();

  const memoryToolAssignments = metrics.has("process_parts") ? Number(db.prepare(`SELECT count(*) AS n
    FROM assignment_metrics m JOIN assignments a ON a.id = m.assignment_id JOIN tasks t ON t.id = a.task_id
    WHERE m.process_parts LIKE '%windrose-memory%' ${cutoff ? "AND t.created_at >= ?" : ""}`).get(...(cutoff ? [cutoff] : []))!.n) : 0;
  return {
    days: options.days ?? null,
    tasks: {
      total: withContext.tasks + withoutContext.tasks + unknownContext.tasks,
      withContext: summarizeGroup(withContext),
      withoutContext: summarizeGroup(withoutContext),
      unknownContext: summarizeGroup(unknownContext),
    },
    context: {
      totalAssignments: totalContextAssignments,
      enabledAssignments,
      sendStatus,
      avgMemoryTokens: enabledAssignments ? round(memoryTokens / enabledAssignments, 1) : null,
      avgIncluded: enabledAssignments ? round(includedCount / enabledAssignments, 2) : null,
      silentRate: newOrHandoffEnabled ? round(silentCount / newOrHandoffEnabled, 4) : null,
      memoryToolAssignments,
    },
    changes: changeStats(db, cutoff),
    ...(verdicts ? { verdicts } : {}),
  };
}

export function formatStatsMarkdown(report: EvalStatsReport) {
  const scope = report.days === null ? "全量历史" : `近 ${report.days} 天创建的任务`;
  const { context } = report;
  const { delivered, attempted, frozen, unknown } = context.sendStatus;
  const groups: [string, GroupStats][] = [
    ["有启用上下文的发送证据", report.tasks.withContext],
    ["无上下文暴露", report.tasks.withoutContext],
    ["上下文暴露不确定", report.tasks.unknownContext],
  ];
  const lines = [
    `# Windrose 记忆在线统计（${scope}）`,
    "",
    "## 任务派发与指令长度",
    "同一任务有任一启用上下文的发送尝试或交付，即归入有暴露证据的组。派发轮次含首轮及其余未取消派发。",
    "",
    "| 分组 | 任务数 | 派发数 | 平均派发轮次 | 派发成功率 | 中位指令字数 | 平均指令字数 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...groups.map(([label, group]) => `| ${label} | ${group.tasks} | ${group.assignments} | ${group.avgDispatchTurns ?? "N/A"} | ${percent(group.successRate)} | ${group.medianInstructionChars ?? "N/A"} | ${group.avgInstructionChars ?? "N/A"} |`),
    "",
    "## 开场记忆与按需读取",
    `- 上下文记录 ${context.totalAssignments} 条。已交付 ${delivered}，已尝试发送 ${attempted}，已冻结未发送 ${frozen}，未知 ${unknown}。`,
    `- 以下指标覆盖启用上下文且有发送证据的 ${context.enabledAssignments} 次派发。`,
    `- 平均记忆 Token ${context.avgMemoryTokens ?? "N/A"}，平均挂载 ${context.avgIncluded ?? "N/A"} 项。新会话与交接未挂载任何内容的比例 ${percent(context.silentRate)}。`,
    `- 会话中调用过记忆工具的派发 ${context.memoryToolAssignments} 次。`,
    "",
    "## 记忆变更",
    `- 后台整编 ${report.changes.consolidator} · 个人助理 ${report.changes.pa} · 人工编辑 ${report.changes.user} · 撤回 ${report.changes.revert}（${percent(report.changes.revertRate)}）。仅统计保留的最近 100 条。`,
  ];
  if (report.verdicts) {
    const { verdicts } = report;
    const { distribution, reviews } = verdicts;
    lines.push(
      "",
      "## 裁决与审稿统计",
      `- 有裁决的任务 ${verdicts.annotatedTasks}/${verdicts.eligibleTasks}（${percent(verdicts.taskCoverage)}），派发 ${verdicts.annotatedAssignments}/${verdicts.eligibleAssignments}（${percent(verdicts.assignmentCoverage)}）。分母为有成功交付的任务及成功派发。`,
      `- 采纳 ${distribution.accepted}，需返工 ${distribution.revised}，弃用 ${distribution.rejected}。采纳率 ${percent(verdicts.acceptanceRate)}。`,
      `- 独立审稿 ${reviews.total} 次，成功交付 ${reviews.completed} 次。PASS ${reviews.conclusions.PASS}，CONCERNS ${reviews.conclusions.CONCERNS}，BLOCK ${reviews.conclusions.BLOCK}。`,
      `- 通过审稿卡片触发返工 ${reviews.reworked} 次（${percent(reviews.reworkRate)}，按审稿轮次去重），驳回审稿意见 ${reviews.dismissed} 次（${percent(reviews.dismissalRate)}），工作区变动告警 ${reviews.worktreeWarnings} 次。`,
    );
  }
  return lines.join("\n");
}

function openReadOnlyDb(path: string) {
  if (path === ":memory:") throw new Error("只读评估命令需要持久化主库文件，不能使用 :memory:");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) throw new Error(`找不到任务数据库：${path}`);
  const real = realpathSync(path);
  return new DatabaseSync(real, { readOnly: true, timeout: 500 });
}

function parseOptionalNumber(raw: string | undefined, label: string, min: number, max: number, integer = false) {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value)) || value < min || value > max) {
    throw new Error(`参数 --${label} 无效：${raw}`);
  }
  return value;
}

function printHelp() {
  console.log([
    "用法：pnpm --silent run memory:eval -- <stats> [选项]",
    "",
    "主库只读打开，可与运行中的 Windrose 并发读取已提交数据，SQLite 可管理 -wal / -shm 边车。",
    "  stats   [--days <N>] [--json]                         线上指标，按任务创建时间取样",
    "  stats   --export-verdicts [--days <N>] [--limit <N>] 导出带理由的裁决样本（JSON）",
  ].join("\n"));
}

function run() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      days: { type: "string" },
      limit: { type: "string" },
      "export-verdicts": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    printHelp();
    return;
  }
  const config = loadConfig(serviceConfigPath());

  if (command === "stats") {
    const days = parseOptionalNumber(values.days, "days", 1, 3650, true);
    const limit = parseOptionalNumber(values.limit, "limit", 1, 500, true);
    const db = openReadOnlyDb(config.databasePath);
    try {
      if (values["export-verdicts"]) {
        console.log(JSON.stringify({ verdicts: exportVerdictSamples(db, limit ?? 50, days) }, null, 2));
        return;
      }
      const report = collectStats(db, { days });
      console.log(values.json ? JSON.stringify(report, null, 2) : formatStatsMarkdown(report));
    } finally { db.close(); }
    return;
  }

  throw new Error(`未知评估子命令：${command}（支持 stats）`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { run(); } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
