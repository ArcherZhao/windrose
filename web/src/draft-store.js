// The mutable map is the command-side source of truth. Published values must
// be replaced on write so a subscriber can compare snapshots by identity.
export function createDraftStore() {
  const keyListeners = new Map();
  const listeners = new Set();

  function publish(key) {
    for (const listener of [...(keyListeners.get(key) ?? [])]) listener();
    for (const listener of [...listeners]) listener();
  }

  class DraftMap extends Map {
    set(key, value) {
      const changed = !this.has(key) || this.get(key) !== value;
      super.set(key, value);
      if (changed) publish(key);
      return this;
    }

    delete(key) {
      const deleted = super.delete(key);
      if (deleted) publish(key);
      return deleted;
    }

    clear() {
      for (const key of this.keys()) this.delete(key);
    }
  }

  const current = new DraftMap();
  return {
    current,
    get: key => current.get(key),
    hasProjectDraft() {
      for (const key of current.keys()) if (key.startsWith('["project",')) return true;
      return false;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    subscribeKey(key, listener) {
      let keyed = keyListeners.get(key);
      if (!keyed) keyListeners.set(key, keyed = new Set());
      keyed.add(listener);
      return () => {
        keyed.delete(listener);
        if (!keyed.size) keyListeners.delete(key);
      };
    },
  };
}
