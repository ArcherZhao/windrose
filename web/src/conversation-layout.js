// One key per tool session; null while the target session is still unconfirmed.
export function sessionKey(item) {
  if (Object.hasOwn(item, "conversationKey")) return item.conversationKey;
  const sessionId = item.sessionId ?? item.targetSessionId;
  return sessionId && !item.sessionTargetUnconfirmed ? JSON.stringify([item.toolId, sessionId]) : null;
}
