export const dispatchSessionJoins = `LEFT JOIN assignment_sessions s ON s.assignment_id = a.id
  LEFT JOIN session_forks f ON f.source_assignment_id = s.fork_from_assignment_id`;
// Use the native session ID across projects and launch scope migrations. A fork targets its parent until a branch exists.
// Queueing and occupancy use dispatchOccupancySessionId instead.
export const dispatchSessionId = "coalesce(a.execution_session_id, f.branch_session_id, s.requested_session_id)";
// Tools whose cursor fork copies only settled history up to the cursor, without writing the parent's files, and
// tolerates the parent being appended by another process. A cursor fork's cutoff is always a succeeded turn.
const parallelCursorForkToolIds = ["claude", "codex"] as const;
// A cursor fork on such a tool that has no branch yet holds no session: it neither waits for its parent nor
// blocks the parent's next turn. Recovery forks copy the whole session and still queue behind the parent.
const pendingParallelCursorFork = `(a.execution_session_id IS NULL AND s.fork_cursor_id IS NOT NULL
  AND f.branch_session_id IS NULL AND a.tool_id IN (${parallelCursorForkToolIds.map(id => `'${id}'`).join(", ")}))`;
// The session an assignment queues behind or occupies. Requires dispatchSessionJoins.
export const dispatchOccupancySessionId = `CASE WHEN ${pendingParallelCursorFork} THEN NULL ELSE ${dispatchSessionId} END`;
export const occupiedAssignmentStates = "'starting', 'running', 'needs_check'";
export const dispatchOccupants = `SELECT a.rowid AS ordinal, a.id, a.task_id, a.state, a.tool_id,
  ${dispatchOccupancySessionId} AS session_id
  FROM assignments a ${dispatchSessionJoins}
  WHERE a.state IN (${occupiedAssignmentStates})`;
export const indexedExecutionOccupants = (tool: string, session: string) => `SELECT a.rowid AS ordinal, a.state
  FROM assignments a WHERE a.state IN (${occupiedAssignmentStates})
    AND a.tool_id = ${tool} AND a.execution_session_id = ${session}`;
export const legacyOccupantCondition = `a.state IN (${occupiedAssignmentStates}) AND a.execution_session_id IS NULL`;
export const indexedSessionOccupants = (tool: string, session: string) => `${indexedExecutionOccupants(tool, session)}
  UNION ALL
  SELECT a.rowid, a.state
  FROM assignments a ${dispatchSessionJoins}
  WHERE ${legacyOccupantCondition} AND a.tool_id = ${tool} AND ${dispatchOccupancySessionId} = ${session}`;
