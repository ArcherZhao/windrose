export function readTaskToolIndex(tools = [], previous) {
  const availableIds = tools.filter(tool => tool.available).map(tool => tool.id);
  const priorNames = previous?.names;
  const priorAvailable = previous?.availableToolIds;
  const names = priorNames?.size === tools.length &&
    tools.every(({ id, name }) => priorNames.get(id) === name)
    ? priorNames : new Map(tools.map(({ id, name }) => [id, name]));
  const availableToolIds = priorAvailable?.size === availableIds.length &&
    availableIds.every(id => priorAvailable.has(id))
    ? priorAvailable : new Set(availableIds);
  return names === priorNames && availableToolIds === priorAvailable ? previous : { names, availableToolIds };
}
