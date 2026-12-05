type ReviewToolDefaults = { defaultToolId?: string; fallbackToolId?: string };

export function selectReviewTool(available: readonly string[], defaults?: ReviewToolDefaults, executor?: string) {
  for (const id of [defaults?.defaultToolId ?? available[0], defaults?.fallbackToolId]) {
    if (id && id !== executor && available.includes(id)) return id;
  }
  return available.find(id => id !== executor) ?? available[0];
}
