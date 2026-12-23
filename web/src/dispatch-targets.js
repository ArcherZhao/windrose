// Bootstrap lists user-managed projects separately from the built-in assistant.
// Overview snapshots already include all targets in their projects list.
export function dispatchTargets(snapshot) {
  const targets = snapshot?.projects ?? [];
  const assistant = snapshot?.assistant ?? targets.find(target => target.kind === "assistant");
  if (!assistant) return targets;
  return [assistant, ...targets.filter(target => target.id !== assistant.id).map(target =>
    target.name === assistant.name ? { ...target, name: target.name + "（项目）" } : target)];
}

// The assistant has a fixed target ID across workstations. Include the actual
// workstation UUID so an endpoint re-enrolled with a new database cannot
// silently load the previous database's assistant draft.
export function projectDraftKey(projectId, workstationUuid, assistant) {
  return JSON.stringify(assistant ? ["project", projectId, workstationUuid] : ["project", projectId]);
}

// Missing kind belongs to the ordinary-project request contract.
export function sameTargetKind(target, kind) {
  return Boolean(target) && (target.kind === "assistant") === (kind === "assistant");
}
