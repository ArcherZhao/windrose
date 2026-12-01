const draftPreference = "windrose.pwa.keep-text-drafts";
let database;

export function keepTextDrafts() {
  try { return localStorage.getItem(draftPreference) === "1"; } catch { return false; }
}

export function setKeepTextDrafts(keep) {
  if (keep) localStorage.setItem(draftPreference, "1");
  else localStorage.removeItem(draftPreference);
}

function openDrafts() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open("windrose-text-drafts", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("drafts");
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("文本草稿数据库正在另一窗口更新。"));
    }).catch(error => {
      database = undefined;
      throw error;
    });
  }
  return database;
}

// Scope and draft key are part of the primary key. Every comparison and write
// happens in one transaction, including when two browser windows save together.
async function draftRecord(key, change) {
  const db = await openDrafts();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction("drafts", change ? "readwrite" : "readonly");
    const store = transaction.objectStore("drafts");
    const read = store.get(key);
    let result;
    read.onsuccess = () => {
      const previous = read.result ?? [];
      result = change ? change(previous) : previous;
      if (result !== previous) {
        if (result.length) store.put(result, key);
        else store.delete(key);
      }
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function replaceDraftRevision(versions, base, revision, text) {
  if (text && versions.some(item => item.revision === revision)) return versions;
  const remaining = versions.filter(item => item.revision !== base);
  if (text) return [...remaining, { revision, text, savedAt: Date.now() }];
  return remaining.length !== versions.length ? remaining : versions;
}

export function createDraftJournal(workstation) {
  const bases = new Map();
  const pending = new Map();
  const recordKey = key => workstation.storageKey("draft." + key);

  function ordered(key, operation) {
    const next = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
    pending.set(key, next);
    const clear = () => { if (pending.get(key) === next) pending.delete(key); };
    next.then(clear, clear);
    return next;
  }

  return {
    read: key => ordered(key, () => draftRecord(recordKey(key))),
    select(key, revision) {
      return ordered(key, () => bases.set(key, revision));
    },
    record(key, revision, text) {
      return ordered(key, async () => {
        const versions = await draftRecord(recordKey(key),
          current => replaceDraftRevision(current, bases.get(key), revision, text));
        if (text) bases.set(key, revision);
        else bases.delete(key);
        return versions;
      });
    },
    remove(key, revision) {
      return ordered(key, async () => {
        const versions = await draftRecord(recordKey(key), current => replaceDraftRevision(current, revision, null, ""));
        if (bases.get(key) === revision) bases.delete(key);
        return versions;
      });
    },
  };
}
