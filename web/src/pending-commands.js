const legacyPendingPrefix = "tessera.pending.";
const retiredCommandPath = /^\/api\/assignments\/[^/]+\/resolve$/;
export const taskTitlePath = /^\/api\/tasks\/([^/]+)\/title$/;

export function canRestoreCommand(command) {
  return !command.externalDigest && (["review-action-downgraded", "downgraded", "references-downgraded", "identity-changed", "preview-stale"]
    .includes(command.contextRecovery) ||
    command.imageRecovery === "unavailable" || command.imageRecovery === "rejected");
}

export function blocksDispatch(command) {
  return !command.externalDigest && !taskTitlePath.test(command.path) && command.receiptMissing !== true && !canRestoreCommand(command);
}

export function pendingCommandStore(scope, storage) {
  const pendingPrefix = scope.storageKey("pending.");
  const receiptMissingPrefix = scope.storageKey("pending-receipt-missing.");
  const recoveryPrefixes = {
    contextRecovery: scope.storageKey("pending-context-recovery."),
    imageRecovery: scope.storageKey("pending-image-recovery."),
  };
  const manualMaterials = new Map();
  function hasCommand(area, key) {
    return area.getItem(pendingPrefix + key) !== null ||
      (!scope.instanceId && area.getItem(legacyPendingPrefix + key) !== null);
  }
  function prefixForKey(key) {
    if (typeof key !== "string") return null;
    if (key.length > pendingPrefix.length && key.startsWith(pendingPrefix)) return pendingPrefix;
    if (!scope.instanceId && key.length > legacyPendingPrefix.length && key.startsWith(legacyPendingPrefix)) {
      return legacyPendingPrefix;
    }
    return null;
  }

  function read(area, key, prefix) {
    try {
      const command = JSON.parse(area.getItem(key));
      if (!scope.matchesTarget(command) || typeof command?.key !== "string" || !command.key || key !== prefix + command.key ||
          typeof command.path !== "string" || !command.path.startsWith("/api/") || retiredCommandPath.test(command.path)) return;
      if (area.getItem(receiptMissingPrefix + command.key) !== null) command.receiptMissing = true;
      for (const [field, recoveryPrefix] of Object.entries(recoveryPrefixes)) {
        const value = area.getItem(recoveryPrefix + command.key);
        if (value === "") delete command[field];
        else if (value !== null) command[field] = value;
      }
      const materialText = command.materialTextMissing && manualMaterials.get(command.key);
      if (materialText) {
        delete command.materialTextMissing;
        command.input.material.text = materialText;
      }
      return command;
    } catch {
      // An invalid record has no recoverable command.
    }
  }

  return {
    hasStored(key) {
      try { return hasCommand(storage ?? globalThis.localStorage, key); }
      catch { return false; }
    },
    affectsStorageEvent(event) {
      if (event.key !== null && !prefixForKey(event.key) && !event.key?.startsWith(receiptMissingPrefix) &&
          !Object.values(recoveryPrefixes).some(prefix => event.key?.startsWith(prefix))) return false;
      try {
        const area = storage ?? globalThis.localStorage;
        return area != null && event.storageArea === area;
      } catch {
        return false;
      }
    },
    receiptCheckKey(event) {
      if (event.key?.startsWith(receiptMissingPrefix) && event.newValue && event.newValue !== "1") {
        return event.key.slice(receiptMissingPrefix.length);
      }
      const prefix = event.newValue === null && prefixForKey(event.key);
      return prefix ? event.key.slice(prefix.length) : null;
    },
    get(key) {
      try {
        const area = storage ?? globalThis.localStorage;
        return read(area, pendingPrefix + key, pendingPrefix) ??
          (!scope.instanceId ? read(area, legacyPendingPrefix + key, legacyPendingPrefix) : undefined);
      } catch {
        // A blocked storage area is handled when attempting to submit.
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
          const command = read(area, key, prefix);
          if (command && (prefix === pendingPrefix || !commands.has(command.key))) {
            commands.set(command.key, command);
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
      if (command.externalDigest) {
        const { key, path, label, workstationUuid, instanceId, targetBinding, externalDigest } = command;
        (storage ?? globalThis.localStorage).setItem(pendingPrefix + key, JSON.stringify({ key, path, label, workstationUuid, instanceId, targetBinding, externalDigest }));
        return;
      }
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
    markReceiptMissing(key) {
      const area = storage ?? globalThis.localStorage;
      // Write only a marker. Another tab may remove the command while this check is in flight.
      const marker = receiptMissingPrefix + key;
      if (area.getItem(marker) === null && hasCommand(area, key)) {
        area.setItem(marker, "1");
      }
    },
    setRecovery(key, field, value) {
      const area = storage ?? globalThis.localStorage;
      // The marker only overlays a surviving command, including when another tab removes it between these operations.
      if (hasCommand(area, key)) area.setItem(recoveryPrefixes[field] + key, value ?? "");
    },
    signalRetryResult(key) {
      const area = storage ?? globalThis.localStorage;
      const marker = receiptMissingPrefix + key;
      if (area.getItem(marker) !== null) area.setItem(marker, crypto.randomUUID());
    },
    remove(key) {
      manualMaterials.delete(key);
      const area = storage ?? globalThis.localStorage;
      if (!scope.instanceId) area.removeItem(legacyPendingPrefix + key);
      area.removeItem(pendingPrefix + key);
      area.removeItem(receiptMissingPrefix + key);
      for (const prefix of Object.values(recoveryPrefixes)) area.removeItem(prefix + key);
    },
  };
}
