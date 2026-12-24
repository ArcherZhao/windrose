import { DatabaseSync } from "node:sqlite";

// Run against the stopped workstation. Do not open Store: startup recovery
// and schema migrations would change the evidence being checked.
export function paDowngradeBlockers(db: DatabaseSync) {
  return db
    .prepare(
      `
    SELECT a.id AS assignmentId, a.state FROM assignments a
    LEFT JOIN pa_actions p ON p.assignmentId=a.id
    LEFT JOIN pa_task_links l ON l.assignmentId=a.id AND l.actionId=p.id
    WHERE (a.pa_action_id IS NOT NULL OR a.pa_execution_snapshot IS NOT NULL OR p.id IS NOT NULL)
      AND (a.state NOT IN ('failed','interrupted','succeeded') OR p.id IS NULL
        OR a.pa_action_id IS NOT p.id OR a.pa_execution_snapshot IS NOT p.snapshot
        OR p.taskId IS NOT a.task_id OR l.taskId IS NOT a.task_id OR l.mandateId IS NOT p.mandateId)
    UNION SELECT p.assignmentId, 'missing' FROM pa_actions p LEFT JOIN assignments a ON a.id=p.assignmentId
      WHERE p.assignmentId IS NOT NULL AND a.id IS NULL
    UNION SELECT l.assignmentId, 'mismatch' FROM pa_task_links l LEFT JOIN pa_actions p ON p.id=l.actionId
      WHERE l.actionId IS NOT NULL AND p.assignmentId IS NOT l.assignmentId
  `,
    )
    .all();
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("用法：node scripts/check-pa-downgrade.ts <主库文件>");
  const db = new DatabaseSync(process.argv[2], { readOnly: true });
  try {
    const rows = paDowngradeBlockers(db);
    if (rows.length) {
      console.error("暂不可降级，请在当前版本核对以下 PA 派发", rows);
      process.exitCode = 1;
    } else console.log("未发现未结算或关联异常的 PA 派发。请保留备份并在隔离副本验证旧版。");
  } finally {
    db.close();
  }
}
