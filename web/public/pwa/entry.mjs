import {
  isLoopback, isWorkbenchPath, launchUrl, notificationData, notificationPrefix, parseHandoff,
  purgeExpiredImports, stashImport, takeImport, targetBindingMatches, workerPath,
} from "./common.mjs";

export { handoffFile, parseHandoff } from "./common.mjs";

const legacyPortal = document.querySelector('[data-windrose-portal]:not([data-windrose-portal="workspace"])');
const workerOptions = { type: "module", updateViaCache: "none" };
const updateListeners = new Set();
const launchQueue = [];
const handledImports = new Set();
const notices = {
  "share-login": "登录后，请从系统分享菜单重新发送内容。",
  "share-invalid": "无法接收分享。可在工作台粘贴文字或选择文件。",
  "share-expired": "待导入内容已过期。请重新选择文件或分享。",
  "target-changed": "通知的工作机绑定已变化或当前无法核对。请重新选择目标。",
};
let receiver;
const pendingNotices = new Set();
let draining = false;
let waiting;
let activateUpdate;

function showNotice(key) {
  if (!Object.hasOwn(notices, key)) return;
  if (receiver?.notice) {
    receiver.notice(key, notices[key]);
    return;
  }
  pendingNotices.add(key);
  let status = document.getElementById("windrose-pwa-notice");
  if (!status) {
    status = document.createElement("div");
    status.id = "windrose-pwa-notice";
    status.setAttribute("role", "status");
    status.style.cssText = "position:fixed;z-index:100;right:1rem;bottom:1rem;max-width:min(28rem,calc(100vw - 2rem));padding:.75rem;background:#262932;color:white;border-radius:.5rem;font:inherit";
    document.body.append(status);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "关闭";
  close.onclick = () => {
    pendingNotices.delete(key);
    status.remove();
  };
  status.replaceChildren(document.createTextNode(notices[key] + " "), close);
}

async function drainLaunches() {
  if (draining || !receiver) return;
  draining = true;
  try {
    while (launchQueue.length && receiver) {
      try { await receiver.launch(launchQueue.shift()); } catch { showNotice("share-invalid"); }
    }
  } finally {
    draining = false;
  }
}

function queueLaunch(message) {
  launchQueue.push(message);
  void drainLaunches();
}

export function consumeLaunch(launch, notice) {
  const subscription = { launch, notice };
  receiver = subscription;
  if (notice && pendingNotices.size) {
    document.getElementById("windrose-pwa-notice")?.remove();
    for (const key of pendingNotices) notice(key, notices[key]);
    pendingNotices.clear();
  }
  void drainLaunches();
  return () => { if (receiver === subscription) receiver = undefined; };
}

async function receiveLaunch(raw, files = []) {
  const url = launchUrl(raw);
  const validUrl = url && url.pathname + url.search + url.hash;
  if (!validUrl && !files.length) return;
  const token = url?.searchParams.get("pwa-import");
  if (token) {
    if (handledImports.has(token)) return;
    handledImports.add(token);
    const imports = await takeImport(token);
    url.searchParams.delete("pwa-import");
    if (!imports.length && !files.length) {
      showNotice("share-expired");
      return;
    }
    files = [...files, ...imports];
  }
  const notice = url?.searchParams.get("pwa-notice");
  if (notice) {
    showNotice(notice);
    url.searchParams.delete("pwa-notice");
  }
  queueLaunch({ url: url ? url.pathname + url.search + url.hash : null, files });
}

function awaitActivation(registration) {
  if (registration.active?.state === "activated") return Promise.resolve(registration);
  const worker = registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) return Promise.reject(new Error("通知服务暂未就绪。"));
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => finish(new Error("通知服务启动超时。")), 10000);
    function finish(error) {
      clearTimeout(timeout);
      worker.removeEventListener("statechange", check);
      if (error) reject(error);
      else resolve(registration);
    }
    function check() {
      if (registration.active?.state === "activated") finish();
      else if (worker.state === "redundant") finish(new Error("通知服务启动失败。"));
    }
    worker.addEventListener("statechange", check);
    check();
  });
}

function prepareUpdate(registration) {
  const worker = registration.waiting;
  if (!worker || !registration.active || worker === waiting) return;
  waiting = worker;
  announceUpdate(async () => {
    if (registration.active !== worker) {
      worker.postMessage({ type: "windrose-activate" });
      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => finish(new Error("更新未就绪，请稍后重试。")), 10000);
        function finish(error) {
          worker.removeEventListener("statechange", check);
          clearTimeout(timeout);
          if (error) reject(error);
          else resolve();
        }
        function check() {
          if (worker.state === "activated") finish();
          else if (worker.state === "redundant") finish(new Error("更新已更换，请重开工作台。"));
        }
        worker.addEventListener("statechange", check);
        check();
      });
    }
  });
}

function announceUpdate(activate) {
  activateUpdate = activate;
  for (const callback of updateListeners) callback(activate);
}

export function subscribeWorkerUpdates(callback) {
  updateListeners.add(callback);
  if (activateUpdate) callback(activateUpdate);
  return () => updateListeners.delete(callback);
}

export function notificationScope(targetKey) {
  if (typeof targetKey !== "string" || !/^(?:local|[a-f0-9]{64}|remote-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)$/.test(targetKey)) {
    throw new Error("通知目标无效。");
  }
  return new URL(`${notificationPrefix}${targetKey}/`, location.origin).href;
}

export async function notificationRegistration(targetKey) {
  const scope = notificationScope(targetKey);
  return awaitActivation(await navigator.serviceWorker.register(workerPath, { ...workerOptions, scope }));
}

function notificationSupport(registration, capability) {
  const worker = registration.active;
  if (worker?.state !== "activated") return Promise.resolve(false);
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(false), 2000);
    function finish(supported) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(supported && registration.active === worker && worker.state === "activated");
    }
    channel.port1.onmessage = ({ data }) => finish(data?.[capability] === true);
    try { worker.postMessage({ type: "windrose-notification-capabilities" }, [channel.port2]); }
    catch { channel.port2.close(); finish(false); }
  });
}

export function notificationApprovalSupport(registration) {
  return notificationSupport(registration, "approvalNotifications");
}

export function notificationPaSupport(registration) {
  return notificationSupport(registration, "paNotifications");
}

export async function rememberNotification(registration, value) {
  const scope = new URL(registration.scope);
  if (scope.origin !== location.origin || !scope.pathname.startsWith(notificationPrefix)) throw new Error("通知作用域无效。");
  if (value !== null && (!isWorkbenchPath(value?.homePath) ||
      (value.targetBinding != null && !/^[a-f0-9]{64}$/.test(value.targetBinding)) ||
      (isLoopback(location) && value.homePath !== "/" && !value.targetBinding))) {
    throw new Error("通知目标未绑定。");
  }
  await notificationData(registration.scope, value);
}

export async function revokeStaleNotifications(homePath, targetKey) {
  if (!navigator.serviceWorker || !isWorkbenchPath(homePath) ||
      !await targetBindingMatches(homePath, targetKey, location.origin)) {
    throw new Error("无法核对当前通知目标，请确认工作机连接后重试。");
  }
  const currentScope = notificationScope(targetKey);
  const scriptUrl = new URL(workerPath, location.origin).href;
  const registrations = await navigator.serviceWorker.getRegistrations();
  await Promise.all(registrations.map(async registration => {
    const scope = new URL(registration.scope);
    if (scope.href === currentScope || scope.origin !== location.origin || !scope.pathname.startsWith(notificationPrefix) ||
        ![registration.active, registration.waiting, registration.installing].some(worker => worker?.scriptURL === scriptUrl)) return;
    const target = await notificationData(scope.href);
    if (target?.homePath !== homePath) return;
    const notices = await registration.getNotifications?.().catch(() => []) ?? [];
    for (const notice of notices) notice.close();
    try {
      const subscription = await registration.pushManager?.getSubscription();
      await subscription?.unsubscribe();
    } catch {
      // Unregistration also deactivates this Worker subscription.
    }
    await registration.unregister();
    await notificationData(scope.href, null);
  }));
}

function startWorker() {
  if (!isSecureContext || !navigator.serviceWorker) return;
  void navigator.serviceWorker.register(workerPath, { ...workerOptions, scope: "/" }).then(registration => {
    prepareUpdate(registration);
    registration.addEventListener("updatefound", () => {
      const worker = registration.installing;
      worker?.addEventListener("statechange", () => prepareUpdate(registration));
    });
    onReturn(() => registration.update());
  }).catch(() => {});
}

function onReturn(check) {
  let lastCheck = Date.now();
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && Date.now() - lastCheck >= 5 * 60 * 1000) {
      lastCheck = Date.now();
      void check().catch(() => {});
    }
  });
}

function watchApplicationBuild() {
  const scriptSelector = 'script[type="module"][src^="./assets/index-"]';
  const rendered = document.querySelector(scriptSelector)?.getAttribute("src");
  if (!rendered) return;
  const buildPath = location.pathname;
  onReturn(async () => {
    if (activateUpdate) return;
    const response = await fetch(buildPath, { cache: "no-store", redirect: "error" });
    if (!response.ok || !response.headers.get("Content-Type")?.includes("text/html")) return;
    const page = new DOMParser().parseFromString(await response.text(), "text/html");
    const fresh = page.querySelector(scriptSelector)?.getAttribute("src");
    if (fresh && fresh !== rendered && !activateUpdate) announceUpdate(async () => {});
  });
}

function startLaunchQueue() {
  window.launchQueue?.setConsumer(async params => {
    try {
      const files = [];
      for (const handle of (params.files ?? []).slice(0, 2)) files.push(await handle.getFile());
      await receiveLaunch(params.targetURL, files);
    } catch {
      showNotice("share-invalid");
    }
  });
  const initial = new URL(location.href);
  if (initial.searchParams.has("pwa-import") || initial.searchParams.has("pwa-notice")) {
    const incoming = initial.href;
    initial.searchParams.delete("pwa-import");
    initial.searchParams.delete("pwa-notice");
    history.replaceState(history.state, "", initial);
    void receiveLaunch(incoming).catch(() => showNotice("share-invalid"));
  }
}

function startPortal() {
  const choices = new Map();
  for (const link of document.querySelectorAll("a[href^='/w/']")) {
    const url = launchUrl(link.href);
    if (url && !url.search && !url.hash) choices.set(url.pathname, link.textContent.trim());
  }
  const importer = document.createElement("details");
  const label = document.createElement("summary");
  label.textContent = "导入交接文件";
  const picker = document.createElement("input");
  picker.setAttribute("aria-label", "选择 Windrose 交接文件");
  picker.type = "file";
  picker.accept = ".windrose";
  const preview = document.createElement("section");
  preview.setAttribute("aria-label", "导入预览");
  importer.append(label, picker, preview);
  document.body.append(importer);

  let previewVersion = 0;
  async function previewFiles(files) {
    const current = ++previewVersion;
    preview.replaceChildren();
    const content = [];
    for (const file of files) {
      if (/\.windrose$/i.test(file.name)) content.push((await parseHandoff(file)).text);
      else if (file.type === "text/plain") content.push(await file.text());
      else if (["image/png", "image/jpeg"].includes(file.type)) content.push(file.name);
      else throw new Error("无法导入此文件。");
    }
    if (current !== previewVersion) return;
    const summary = document.createElement("pre");
    summary.style.cssText = "white-space:pre-wrap;overflow-wrap:anywhere;max-height:12rem;overflow:auto";
    summary.textContent = content.join("\n\n").slice(0, 4000);
    const select = document.createElement("select");
    select.setAttribute("aria-label", "导入目标工作机");
    for (const [value, name] of choices) select.append(new Option(name, value));
    const continueButton = document.createElement("button");
    continueButton.type = "button";
    continueButton.textContent = "打开目标工作台";
    continueButton.disabled = !choices.size;
    continueButton.onclick = async () => {
      continueButton.disabled = true;
      try {
        const token = await stashImport(files);
        if (current !== previewVersion) {
          await takeImport(token);
          return;
        }
        const url = new URL(select.value, location.origin);
        url.searchParams.set("pwa-import", token);
        location.assign(url.href);
      } catch {
        continueButton.disabled = false;
        showNotice("share-invalid");
      }
    };
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "取消";
    cancel.onclick = () => { previewVersion++; preview.replaceChildren(); picker.value = ""; };
    preview.append(summary, select, continueButton, cancel);
    importer.open = true;
  }
  picker.onchange = () => {
    if (picker.files.length) void previewFiles([...picker.files]).catch(() => showNotice("share-invalid"));
    picker.value = "";
  };
  consumeLaunch(async ({ url, files }) => {
    if (files.length) await previewFiles(files);
    else if (url) {
      const target = new URL(url, location.origin);
      if (choices.has(target.pathname)) location.assign(target.href);
      else if (target.pathname === "/" && target.searchParams.has("import")) importer.open = true;
    }
  });
  subscribeWorkerUpdates(activate => {
    let button = document.getElementById("windrose-pwa-update");
    if (!button) {
      button = document.createElement("button");
      button.id = "windrose-pwa-update";
      button.type = "button";
      button.textContent = "更新可用";
      document.body.append(button);
    }
    button.onclick = async () => {
      const version = previewVersion;
      if (preview.childElementCount && !window.confirm("刷新会关闭导入预览，继续更新吗？")) return;
      button.disabled = true;
      try {
        await activate();
        if (previewVersion !== version && !window.confirm("导入内容已变化，仍要刷新吗？")) return;
        location.reload();
      } catch {
        button.textContent = "更新未就绪，请重试";
      } finally {
        button.disabled = false;
      }
    };
  });
}

if (legacyPortal) startPortal();
startLaunchQueue();
startWorker();
watchApplicationBuild();
if ("indexedDB" in window) void purgeExpiredImports().catch(() => {});
