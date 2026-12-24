import { sessionKey } from "./conversation-layout.js";

export const sessionToneCount = 6;

// Numbers a task's tool sessions in order of first appearance, so the timeline and
// the composer can refer to the same session by the same short name.
export function taskSessions(entries, canResume = () => false, aliases = new Map()) {
  const byKey = new Map();
  const byAssignment = new Map();
  for (const entry of entries) {
    const { item } = entry;
    if (item.review) continue;
    const key = sessionKey(item);
    if (!key) continue;
    let session = byKey.get(key);
    if (!session) {
      if (!aliases.has(key)) aliases.set(key, aliases.size + 1);
      const index = aliases.get(key);
      session = {
        key, index, name: `会话 ${index}`, tone: (index - 1) % sessionToneCount,
        toolId: item.toolId, toolName: entry.toolName ?? item.toolId, entries: [], resumable: null,
      };
      byKey.set(key, session);
    }
    session.entries.push(entry);
    session.sessionId = item.sessionId ?? item.targetSessionId ?? session.sessionId;
    if (canResume(item)) session.resumable = entry;
    byAssignment.set(item.assignmentId, session);
  }
  const sessions = [...byKey.values()];
  return { sessions, byKey, byAssignment, multiple: sessions.length > 1 };
}

export function taskSessionTarget(sessions, assignmentId, existingKey) {
  if (assignmentId) return sessions.byAssignment.get(assignmentId);
  if (existingKey) return sessions.byKey.get(existingKey);
  return undefined;
}
