/** Sequence numbers advance on updates. Keep the original position when a
 * message is edited, and replace the entire object when its access changes. */
export function mergeEvents(current, response) {
  if (response.unchanged) {
    if (!current?.snapshot || response.snapshot !== current.snapshot) throw new Error("PA 事件快照已失效");
    return current;
  }
  if (response.reset || !response.snapshot) return response;
  if (!current?.snapshot || current.recipient !== response.recipient) {
    throw new Error("PA 事件快照已失效");
  }
  const rows = new Map(current.events.map(event => [event.id, event]));
  for (const id of response.removed) rows.delete(id);
  for (const event of response.events) rows.set(event.id, event);
  return { ...response, events: [...rows.values()].sort((a, b) => a.position - b.position) };
}
