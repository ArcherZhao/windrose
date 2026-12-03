export const dispatchSessionJoins = `LEFT JOIN assignment_sessions s ON s.assignment_id = a.id
  LEFT JOIN session_forks f ON f.source_assignment_id = s.fork_from_assignment_id`;
// Use the native session ID across projects and launch scope migrations. A fork targets its parent until a branch exists.
export const dispatchSessionId = "coalesce(a.execution_session_id, f.branch_session_id, s.requested_session_id)";
export const occupiedAssignmentStates = "'starting', 'running', 'needs_check'";
export const dispatchOccupants = `SELECT a.rowid AS ordinal, a.id, a.task_id, a.state, a.tool_id,
  ${dispatchSessionId} AS session_id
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
  WHERE ${legacyOccupantCondition} AND a.tool_id = ${tool} AND ${dispatchSessionId} = ${session}`;
