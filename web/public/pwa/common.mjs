export const workerPath = "/sw.js";
export const notificationPrefix = "/pwa/notify/";
export const sharePath = "/pwa/share-target";
export const instructionLimit = 64000;
export const imageByteLimit = 768 * 1024;
export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const workbenchPathPattern = /^(?:\/|\/w\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/)$/;
const launchFlags = ["tools", "history", "import", "new"];
const noticeValues = new Set(["share-login", "share-invalid", "share-expired", "target-changed"]);
let database;

export function isLoopback(url) {
  return ["127.0.0.1", "localhost"].includes(url.hostname);
}

export function isWorkbenchPath(path) {
  return workbenchPathPattern.test(path);
}

// Login round trips retain query parameters, while the browser fragment may be lost.
export function parseApprovalLink(url) {
  const query = url.searchParams;
  if (!["approval", "assignment", "workstation"].some(key => query.has(key))) return null;
  if (["task", "approval", "assignment", "workstation"].some(key => query.getAll(key).length > 1) ||
      ["tools", "memory", "history", "new", "import", "pwa-import"].some(key => query.has(key))) return { invalid: true };
  const taskId = query.get("task");
  const requestId = query.get("approval");
  const workstationUuid = query.get("workstation");
  const anchor = /^#assignment-(.+)$/.exec(url.hash);
  const assignmentId = query.get("assignment") ?? anchor?.[1];
  if (!uuidPattern.test(taskId ?? "") || !uuidPattern.test(requestId ?? "") ||
      !uuidPattern.test(assignmentId ?? "") ||
      (workstationUuid !== null && !uuidPattern.test(workstationUuid)) ||
      (url.hash && (!anchor || anchor[1] !== assignmentId))) return { invalid: true };
  return { taskId, assignmentId, requestId, ...(workstationUuid ? { workstationUuid } : {}) };
}

export async function targetBindingMatches(path, binding, origin) {
  if (!isWorkbenchPath(path) || !/^[a-f0-9]{64}$/.test(binding)) return false;
  try {
    const response = await fetch(new URL(path, origin), { cache: "no-store", redirect: "error" });
    return response.ok && (await response.text()).includes(
      `<meta name="windrose-target-binding" content="${binding}">`);
  } catch {
    return false;
  }
}

export function launchUrl(value, origin = location.origin) {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password || !isWorkbenchPath(url.pathname)) return null;
    const raw = url.searchParams;
    const params = new URLSearchParams();
    const task = raw.get("task");
    const token = raw.get("pwa-import");
    const notice = raw.get("pwa-notice");
    const approval = parseApprovalLink(url);
    const anchor = /^#(result|assignment)-(.+)$/.exec(url.hash);
    if (task && !uuidPattern.test(task) || token && !uuidPattern.test(token)) return null;
    if (approval?.invalid) return null;
    if (task) params.set("task", task);
    if (approval) {
      params.set("approval", approval.requestId);
      params.set("assignment", approval.assignmentId);
      if (approval.workstationUuid) params.set("workstation", approval.workstationUuid);
    }
    if (token) params.set("pwa-import", token);
    if (noticeValues.has(notice)) params.set("pwa-notice", notice);
    for (const flag of launchFlags) if (raw.has(flag)) params.set(flag, "");
    if (raw.get("new") === "choose") params.set("new", "choose");
    url.search = params.toString();
    if (approval) url.hash = `assignment-${approval.assignmentId}`;
    else if (!task || !anchor || !uuidPattern.test(anchor[2])) url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function sourceLink(value) {
  if (typeof value !== "string" || !value || value.length > 2048) return "";
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : "";
  } catch {
    return "";
  }
}

export function handoffFile({ text, sourceUrl }) {
  if (typeof text !== "string" || text.length > instructionLimit) throw new Error("交接内容超出指令上限。");
  return new File([JSON.stringify({ version: 1, text, sourceUrl: sourceLink(sourceUrl) })],
    "windrose-handoff.windrose", { type: "application/json" });
}

export async function parseHandoff(file) {
  if (!(file instanceof File) || !/\.windrose$/i.test(file.name) || file.size > 6 * instructionLimit + 4096) {
    throw new Error("交接文件类型或大小不支持。");
  }
  let content;
  try { content = JSON.parse(await file.text()); } catch { throw new Error("交接文件格式无效。"); }
  if (content?.version !== 1 || typeof content.text !== "string" || content.text.length > instructionLimit) {
    throw new Error("交接文件格式无效或内容超出指令上限。");
  }
  return { text: content.text, sourceUrl: sourceLink(content.sourceUrl) };
}

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open("windrose-pwa", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("imports");
      request.result.createObjectStore("notifications");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
    request.onerror = () => { database = undefined; reject(request.error); };
  });
  return database;
}

async function transaction(name, mode, callback) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error("本地存储事务已中断。"));
    callback(tx.objectStore(name), value => { result = value; });
  });
}

export async function stashImport(files) {
  const token = crypto.randomUUID();
  const expires = Date.now() + 10 * 60 * 1000;
  await transaction("imports", "readwrite", store => {
    const request = store.openCursor();
    const pending = [];
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        if (!(cursor.value.expires > Date.now())) cursor.delete();
        else pending.push({ key: cursor.key, expires: cursor.value.expires });
        cursor.continue();
        return;
      }
      pending.sort((first, second) => first.expires - second.expires);
      for (const item of pending.slice(0, Math.max(0, pending.length - 7))) store.delete(item.key);
      store.put({ files, expires }, token);
    };
  });
  return token;
}

export function purgeExpiredImports() {
  return transaction("imports", "readwrite", store => {
    const now = Date.now();
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (!(cursor.value.expires > now)) cursor.delete();
      cursor.continue();
    };
  });
}

export function takeImport(token) {
  if (typeof token !== "string" || !uuidPattern.test(token)) return Promise.resolve([]);
  return transaction("imports", "readwrite", (store, set) => {
    const request = store.get(token);
    request.onsuccess = () => {
      const entry = request.result;
      store.delete(token);
      set(entry?.expires > Date.now() ? entry.files : []);
    };
  });
}

export function notificationData(scope, value) {
  if (value === undefined) return transaction("notifications", "readonly", (store, set) => {
    const request = store.get(scope);
    request.onsuccess = () => set(request.result);
  });
  return transaction("notifications", "readwrite", store => {
    if (value === null) store.delete(scope);
    else store.put(value, scope);
  });
}
