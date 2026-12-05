const legacyPendingPrefix = "tessera.pending.";

export function canRestoreCommand(command) {
  return ["review-downgraded", "review-context-downgraded", "review-action-downgraded", "downgraded", "references-downgraded", "identity-changed", "preview-stale"]
    .includes(command.contextRecovery) ||
    command.imageRecovery === "unavailable" || command.imageRecovery === "rejected";
}

export function pendingCommandStore(scope, storage) {
  const pendingPrefix = scope.storageKey("pending.");
  const manualMaterials = new Map();
  function prefixForKey(key) {
    if (typeof key !== "string") return null;
    if (key.length > pendingPrefix.length && key.startsWith(pendingPrefix)) return pendingPrefix;
    if (!scope.instanceId && key.length > legacyPendingPrefix.length && key.startsWith(legacyPendingPrefix)) {
      return legacyPendingPrefix;
    }
    return null;
  }

  return {
    affectsStorageEvent(event) {
      if (event.key !== null && !prefixForKey(event.key)) return false;
      try {
        const area = storage ?? globalThis.localStorage;
        return area != null && event.storageArea === area;
      } catch {
        return false;
      }
    },
    list() {
      const commands = new Map();
      try {
        const area = storage ?? globalThis.localStorage;
        const keys = Array.from({ length: area.length }, (_, index) => area.key(index));
        for (const key of keys) {
          const prefix = prefixForKey(key);
          if (!prefix) continue;
          try {
            const command = JSON.parse(area.getItem(key));
            if (scope.matchesTarget(command) &&
                typeof command?.key === "string" && command.key && key === prefix + command.key &&
                typeof command.path === "string" && command.path.startsWith("/api/") &&
                (prefix === pendingPrefix || !commands.has(command.key))) {
              const materialText = command.materialTextMissing && manualMaterials.get(command.key);
              if (materialText) {
                delete command.materialTextMissing;
                command.input.material.text = materialText;
              }
              commands.set(command.key, command);
            }
          } catch {
            // An invalid record has no recoverable command.
          }
        }
        for (const key of manualMaterials.keys()) if (!commands.has(key)) manualMaterials.delete(key);
      } catch {
        // A blocked storage area is handled when attempting to submit.
      }
      return [...commands.values()];
    },
    save(command, { keepMaterialText = false } = {}) {
      if (!scope.matchesTarget(command)) throw new Error("请求不属于当前 Windrose 实例");
      const text = command.input?.material?.text;
      const hideMaterialText = !keepMaterialText && typeof text === "string" && text;
      if (hideMaterialText) {
        const { text: omitted, ...material } = command.input.material;
        command = { ...command, input: { ...command.input, material }, materialTextMissing: true };
      }
      (storage ?? globalThis.localStorage).setItem(pendingPrefix + command.key, JSON.stringify(command));
      if (hideMaterialText) manualMaterials.set(command.key, text);
      else if (!command.materialTextMissing) manualMaterials.delete(command.key);
    },
    remove(key) {
      manualMaterials.delete(key);
      const area = storage ?? globalThis.localStorage;
      if (!scope.instanceId) area.removeItem(legacyPendingPrefix + key);
      area.removeItem(pendingPrefix + key);
    },
  };
}
