import {
  imageByteLimit, instructionLimit, isLoopback, isWorkbenchPath, notificationData,
  notificationPrefix, sharePath, stashImport, targetBindingMatches, uuidPattern,
} from "/pwa/common.mjs";

const scope = new URL(self.registration.scope);
const isRoot = scope.pathname === "/";
const noticeLabels = { succeeded: "派发已完成", failed: "派发失败", needs_check: "派发待核对",
  approval: "派发等待审批", pa_attention: "有任务长时间未见进展，请核对",
  pa_mandate_needs_user: "委托需要你处理", pa_mandate_completed: "委托已完成" };
const imagePixelLimit = 12_000_000;
const shareBodyLimit = imageByteLimit + instructionLimit * 4 + 16 * 1024;

const retryPage = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Windrose · 本机未响应</title>
<style>html{color-scheme:light dark}body{margin:12vh auto;padding:0 1.5rem;max-width:30rem;font:1rem system-ui;background:light-dark(#fff,#111113);color:light-dark(#18181b,#ededef)}button{font:inherit;padding:.5rem 1rem}</style></head>
<body><main><h1>本机工作台未响应</h1><p>工作台恢复运行后，重试打开当前页面。</p>
<button onclick="location.reload()">重试</button></main></body></html>`;

self.addEventListener("message", event => {
  if (event.data?.type === "windrose-activate" && event.source?.url &&
      new URL(event.source.url).origin === scope.origin) {
    event.waitUntil(self.skipWaiting());
  }
});

if (isRoot) {
  self.addEventListener("fetch", event => {
    const { request } = event;
    const url = new URL(request.url);
    if (url.origin !== scope.origin || request.mode !== "navigate") return;
    if (request.method === "POST" && url.pathname === sharePath && !url.search) {
      event.respondWith(receiveShare(request));
    } else if (request.method === "GET" && isLoopback(url) && isWorkbenchPath(url.pathname)) {
      event.respondWith(fetch(request).catch(() => new Response(retryPage, {
        status: 503,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      })));
    }
  });
}

if (scope.pathname.startsWith(notificationPrefix)) {
  self.addEventListener("message", event => {
    if (event.data?.type === "windrose-notification-capabilities" && event.source?.url &&
        new URL(event.source.url).origin === scope.origin) {
      event.ports[0]?.postMessage({ approvalNotifications: true, paNotifications: true });
    }
  });
  self.addEventListener("push", event => event.waitUntil(showDispatch(event)));
  self.addEventListener("notificationclick", event => {
    event.notification.close();
    event.waitUntil(openDispatch(event.notification.data));
  });
}

async function boundedMultipart(request) {
  const type = request.headers.get("Content-Type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(type) || !request.body ||
      Number(request.headers.get("Content-Length")) > shareBodyLimit) throw new Error("invalid share");
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > shareBodyLimit) {
        await reader.cancel();
        throw new Error("oversized share");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Response(new Blob(chunks), { headers: { "Content-Type": type } }).formData();
}

function jpegDimensions(data) {
  if (data.byteLength < 4 || data.getUint16(0) !== 0xffd8 || data.getUint16(data.byteLength - 2) !== 0xffd9) return;
  for (let offset = 2; offset + 3 < data.byteLength;) {
    if (data.getUint8(offset++) !== 0xff) return;
    while (offset < data.byteLength && data.getUint8(offset) === 0xff) offset++;
    if (offset + 2 >= data.byteLength) return;
    const marker = data.getUint8(offset++);
    const length = data.getUint16(offset);
    if (length < 2 || offset + length > data.byteLength || marker === 0xda) return;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
      return [data.getUint16(offset + 5), data.getUint16(offset + 3)];
    }
    offset += length;
  }
}

async function validImage(file) {
  if (!(file instanceof File) || file.size < 4 || file.size > imageByteLimit) return false;
  const data = new DataView(await file.arrayBuffer());
  let dimensions;
  if (file.type === "image/png" && data.byteLength >= 33 && data.getUint32(0) === 0x89504e47 &&
      data.getUint32(4) === 0x0d0a1a0a && data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452) {
    dimensions = [data.getUint32(16), data.getUint32(20)];
  } else if (file.type === "image/jpeg") {
    dimensions = jpegDimensions(data);
  }
  return Boolean(dimensions && dimensions.every(size => size > 0) && dimensions[0] * dimensions[1] <= imagePixelLimit);
}

function redirect(key, value) {
  const url = new URL(scope.origin);
  url.searchParams.set(key, value);
  return Response.redirect(url, 303);
}

async function receiveShare(request) {
  try {
    if (request.headers.get("Sec-Fetch-Site") === "cross-site") return redirect("pwa-notice", "share-invalid");
    if (!isLoopback(scope)) {
      const authorization = await fetch(new URL("/api/instances", scope), {
        credentials: "same-origin", cache: "no-store", redirect: "error",
      });
      if (!authorization.ok) return redirect("pwa-notice", authorization.status === 401 ? "share-login" : "share-invalid");
    }
    const form = await boundedMultipart(request);
    const text = [form.get("title"), form.get("text"), form.get("url")]
      .filter(value => typeof value === "string" && value.trim()).join("\n\n");
    const files = form.getAll("files").filter(file => file.size !== 0 || file.name);
    if ((!text && !files.length) || text.length > instructionLimit || files.length > 1 ||
        (files.length && !await validImage(files[0]))) return redirect("pwa-notice", "share-invalid");
    if (text) files.unshift(new File([text], "共享内容.txt", { type: "text/plain" }));
    return redirect("pwa-import", await stashImport(files));
  } catch {
    return redirect("pwa-notice", "share-invalid");
  }
}

async function showDispatch(event) {
  let data;
  try { data = event.data?.json(); } catch { return; }
  if (!data || !Object.hasOwn(noticeLabels, data.type) || typeof data.eventId !== "string") return;
  const mandate = data.type === "pa_mandate_completed" || data.type === "pa_mandate_needs_user";
  if (mandate ? !uuidPattern.test(data.mandateId) : !uuidPattern.test(data.taskId) || !uuidPattern.test(data.assignmentId)) return;
  const approval = data.type === "approval";
  if ((mandate || data.type === "pa_attention") && !/^[a-f0-9]{32}$/.test(data.eventId)) return;
  if (approval && (!uuidPattern.test(data.requestId) || !Number.isSafeInteger(data.expiresAt))) return;
  const target = await notificationData(scope.href);
  if (!target || !isWorkbenchPath(target.homePath)) return;
  const expired = approval && data.expiresAt <= Date.now();
  const title = expired ? "派发审批通知已过期" : noticeLabels[data.type];
  await self.registration.showNotification(title, {
    icon: "/pwa/icon-192.png",
    ...(approval && !expired ? { body: `请在 ${new Date(data.expiresAt).toLocaleTimeString()} 前处理，审批请求到期自动取消。` } : {}),
    tag: `windrose:${scope.pathname}:${data.eventId}`,
    data: mandate ? { mandateId: data.mandateId }
      : { taskId: data.taskId, assignmentId: data.assignmentId, ...(approval ? { requestId: data.requestId } : {}) },
  });
}

async function openDispatch(data) {
  if (!data) return;
  const mandate = data.mandateId !== undefined;
  if (mandate ? !uuidPattern.test(data.mandateId) : !uuidPattern.test(data.taskId) || !uuidPattern.test(data.assignmentId) ||
      (data.requestId !== undefined && !uuidPattern.test(data.requestId))) return;
  const target = await notificationData(scope.href);
  if (!target || !isWorkbenchPath(target.homePath)) return;
  const url = new URL(target.homePath, scope);
  if (target.targetBinding && !await targetBindingMatches(target.homePath, target.targetBinding, scope.origin)) {
    await self.clients.openWindow(new URL("/?pwa-notice=target-changed", scope).href);
    return;
  }
  if (mandate) {
    url.searchParams.set("pa", "");
    url.searchParams.set("mandate", data.mandateId);
  } else {
    url.searchParams.set("task", data.taskId);
    if (data.requestId) {
      url.searchParams.set("approval", data.requestId);
      url.searchParams.set("assignment", data.assignmentId);
    }
    url.hash = `assignment-${data.assignmentId}`;
  }
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const matching = windows.find(client => client.url === url.href);
  if (matching) await matching.focus();
  else await self.clients.openWindow(url.href);
}
