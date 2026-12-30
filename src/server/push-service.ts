import { ECDH, randomBytes } from "node:crypto";
import { lookup, Resolver } from "node:dns/promises";
import { request, type RequestOptions } from "node:https";
import { BlockList } from "node:net";
import { generateRequestDetails, generateVAPIDKeys } from "web-push";
import { RequestError } from "./request-error.ts";
import type { ApprovalPushEvent, ApprovalPushRequest, PushDelivery, PushEvent, PushKeys, PushStore,
  PushSubscription } from "./push-store.ts";

const endpointLength = 4096;
const labelLength = 80;
const retryIntervals = [30_000, 120_000];
const approvalPushLimit = 4;
const approvalTransitMs = 10_000;
const approvalCutoff = (expiresAt: number) => expiresAt - approvalTransitMs;
const blockedV4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) blockedV4.addSubnet(network, prefix);
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [network, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  blockedV6.addSubnet(network, prefix, "ipv6");
}

function allowedEndpoint(value: unknown) {
  if (typeof value !== "string" || value.length > endpointLength || /[\s\x00-\x1f\x7f\\]/u.test(value)) return null;
  const endpoint = URL.parse(value);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.port || endpoint.username || endpoint.password || endpoint.hash) return null;
  const { hostname, pathname } = endpoint;
  const supported =
    (hostname === "fcm.googleapis.com" && /^\/(?:fcm\/send|wp)\/.+/.test(pathname)) ||
    (hostname === "updates.push.services.mozilla.com" && /^\/wpush\/v[12]\/.+/.test(pathname)) ||
    (hostname.endsWith(".push.apple.com") && pathname.length > 1) ||
    (hostname.endsWith(".notify.windows.com") && pathname === "/w/" && !!endpoint.searchParams.get("token"));
  return supported ? endpoint : null;
}

function keyBytes(value: unknown, length: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(length * 4 / 3) || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === length && bytes.toString("base64url") === value ? bytes : null;
}

export function readPushSubscription(value: Record<string, unknown>): PushSubscription {
  const endpoint = allowedEndpoint(value.endpoint);
  const label = typeof value.label === "string" ? value.label.trim() : "";
  const approvalNotifications = value.approvalNotifications;
  const keys = value.keys as { p256dh?: unknown; auth?: unknown } | null | undefined;
  const clientKey = keyBytes(keys?.p256dh, 65);
  const auth = keyBytes(keys?.auth, 16);
  if (!endpoint || !label || label.length > labelLength || /[\x00-\x1f\x7f]/u.test(label) || clientKey?.[0] !== 4 || !auth ||
      (approvalNotifications !== undefined && typeof approvalNotifications !== "boolean")) {
    throw new RequestError(400, "无效的推送订阅或设备名称");
  }
  try { ECDH.convertKey(clientKey, "prime256v1"); } catch {
    throw new RequestError(400, "无效的推送订阅公钥");
  }
  return { endpoint: endpoint.href, keys: { p256dh: clientKey.toString("base64url"), auth: auth.toString("base64url") }, label,
    ...(approvalNotifications === true ? { approvalNotifications: true } : {}) };
}

export type PushTransport = (
  delivery: PushDelivery, event: PushEvent, identity: PushKeys, subject: string, signal: AbortSignal,
) => Promise<number>;

type PushAddressLookup = (hostname: string) => Promise<{ address: string; family: number } | undefined>;

function isPublicIPv6(address: string) {
  return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}

export function createBrowserPushTransport(dnsServer?: string): PushTransport {
  let resolveAddress: PushAddressLookup = async hostname =>
    (await lookup(hostname, { all: true, order: "ipv4first" })).find(({ address, family }) =>
      family === 4 ? !blockedV4.check(address) : isPublicIPv6(address));
  if (dnsServer) {
    const resolver = new Resolver({ timeout: 2000, tries: 1 });
    resolver.setServers([dnsServer]);
    resolveAddress = async hostname => {
      // Start both queries, but only wait for AAAA when A has no usable address.
      const ipv6 = resolver.resolve6(hostname).catch(() => []);
      const ipv4 = await resolver.resolve4(hostname).catch(() => []);
      const address4 = ipv4.find(address => !blockedV4.check(address));
      if (address4) return { address: address4, family: 4 };
      const address6 = (await ipv6).find(isPublicIPv6);
      return address6 ? { address: address6, family: 6 } : undefined;
    };
  }
  return (delivery, event, identity, subject, signal) => sendBrowserPush(delivery, event, identity, subject, signal, resolveAddress);
}

async function sendBrowserPush(delivery: PushDelivery, event: PushEvent, identity: PushKeys, subject: string,
  signal: AbortSignal, resolveAddress: PushAddressLookup) {
  const endpoint = allowedEndpoint(delivery.endpoint);
  if (!endpoint) return 410;
  const deadline = event.type === "approval" ? approvalCutoff(delivery.expiresAt) : delivery.expiresAt;
  const ttl = Math.max(0, Math.floor((deadline - Date.now()) / 1000));
  if (!ttl && (event.type === "approval" || event.type === "pa_attention" || "mandateId" in event)) return 204;
  const wns = endpoint.hostname.endsWith(".notify.windows.com");
  const { headers, body } = generateRequestDetails({ endpoint: endpoint.href, keys: {
    p256dh: delivery.p256dh, auth: delivery.auth,
  } }, JSON.stringify(event), {
    vapidDetails: { ...identity, subject },
    TTL: ttl,
    topic: event.eventId,
  });
  if (wns) {
    delete headers.Urgency;
    headers["X-WNS-Type"] = "wns/raw";
  }
  return new Promise<number>((resolve, reject) => {
    const options: RequestOptions & { autoSelectFamily: boolean } = {
      method: "POST", headers, agent: false, rejectUnauthorized: true, autoSelectFamily: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      lookup(hostname, _options, callback) {
        void resolveAddress(hostname).then(address => {
          // Pass the checked address back to the socket lookup. No second resolution or redirect.
          if (!address) return callback(new Error("推送服务未解析到公网地址"), "", 0);
          callback(null, address.address, address.family);
        }, error => callback(error, "", 0));
      },
    };
    const outgoing = request(endpoint, options, response => {
      resolve(response.statusCode ?? 502);
      response.destroy();
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

type ApprovalNotice = {
  event: ApprovalPushEvent;
  isLive: () => boolean;
  controller: AbortController;
  devices: Map<string, { nextAttemptAt: number; attempts: number }>;
};

export function createPushService(store: PushStore, subject: string | undefined, transport: PushTransport,
  approvalNotifications = false) {
  const shutdown = new AbortController();
  let deliverySettings = new AbortController();
  const approvals = new Map<string, ApprovalNotice>();
  const attention = new Map<string, {
    grants: string[];
    expiresAt: number;
    resolve: () => { taskId: string; assignmentId: string } | undefined;
  }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let wakeRequested = false;

  function identity() {
    return store.identity(generateVAPIDKeys);
  }

  function removeApproval(requestId: string) {
    const notice = approvals.get(requestId);
    if (!notice) return false;
    approvals.delete(requestId);
    notice.controller.abort();
    return true;
  }

  function pruneApprovals(now: number) {
    for (const [requestId, notice] of approvals) {
      if (approvalCutoff(notice.event.expiresAt) <= now || !notice.isLive()) removeApproval(requestId);
    }
  }

  function discardDeviceApprovals(subscriptionId: string) {
    for (const notice of approvals.values()) notice.devices.delete(subscriptionId);
  }

  function revokeDevice(subscriptionId: string) {
    store.revoke(subscriptionId);
    discardDeviceApprovals(subscriptionId);
  }

  function nextApprovalDelivery(now: number) {
    pruneApprovals(now);
    for (const notice of approvals.values()) {
      for (const [id, attempt] of notice.devices) {
        if (attempt.nextAttemptAt > now) continue;
        const device = store.approvalSubscription(id);
        if (device) return { notice, delivery: { ...notice.event, ...device, attempts: attempt.attempts } };
        notice.devices.delete(id);
      }
    }
  }

  function nextApprovalWake(now: number) {
    pruneApprovals(now);
    let next = Infinity;
    for (const notice of approvals.values()) {
      next = Math.min(next, approvalCutoff(notice.event.expiresAt));
      for (const attempt of notice.devices.values()) next = Math.min(next, attempt.nextAttemptAt);
    }
    return next;
  }

  async function send(delivery: PushDelivery, event: PushEvent, subject: string, signal: AbortSignal) {
    try { return await transport(delivery, event, identity(), subject, signal); }
    catch { return 503; }
  }

  function nextAttention(now: number): PushDelivery | undefined {
    for (const [eventId, notice] of attention) {
      if (notice.expiresAt > now) {
        while (notice.grants.length) {
          const device = store.paDevice(notice.grants.shift()!);
          if (!device) continue;
          const target = notice.resolve();
          if (!target) break;
          return { ...device, eventId, type: "pa_attention", taskId: target.taskId,
            assignmentId: target.assignmentId, attempts: 0, expiresAt: notice.expiresAt };
        }
      }
      attention.delete(eventId);
    }
  }

  async function drain(subject: string, settings: AbortSignal) {
    const deliverySignal = AbortSignal.any([shutdown.signal, settings]);
    let hasTerminal = false;
    for (let count = 0; count < 32 && !deliverySignal.aborted; count++) {
      // Give time-sensitive events a turn while continuing to drain terminal notifications.
      const now = Date.now();
      // A terminal event may have arrived while the previous request was in flight.
      if (count === 0 || (!hasTerminal && wakeRequested)) {
        wakeRequested = false;
        hasTerminal = store.hasEvents();
        if (hasTerminal) store.prune(now);
      }
      const terminal = hasTerminal ? store.nextDelivery(now) : undefined;
      const approval = count % 2 === 0 || !terminal ? nextApprovalDelivery(now) : undefined;
      if (approval) {
        const { notice, delivery } = approval;
        const signal = AbortSignal.any([deliverySignal, notice.controller.signal]);
        const status = await send(delivery, notice.event, subject, signal);
        if (signal.aborted || !notice.devices.has(delivery.subscriptionId)) continue;
        const retryAfter = (status === 429 || status >= 500) && retryIntervals[delivery.attempts];
        if (status === 404 || status === 410) revokeDevice(delivery.subscriptionId);
        if (retryAfter && Date.now() + retryAfter < approvalCutoff(notice.event.expiresAt)) {
          notice.devices.set(delivery.subscriptionId, { attempts: delivery.attempts + 1, nextAttemptAt: Date.now() + retryAfter });
        } else notice.devices.delete(delivery.subscriptionId);
        continue;
      }
      const persistent = hasTerminal && (!terminal || count % 2 === 0)
        ? store.nextPaMandateDelivery(now) ?? terminal
        : terminal;
      const delivery = !persistent || count % 2 === 0 ? nextAttention(now) ?? persistent : persistent;
      if (!delivery) break;
      const { eventId, type, subscriptionId } = delivery;
      if ("assignmentId" in delivery && type !== "pa_attention" && store.isPaMandateDispatch(delivery.assignmentId)) {
        store.finish(eventId, subscriptionId);
        continue;
      }
      const mandate = "mandateId" in delivery;
      const payload = mandate ? { eventId, type: delivery.type, mandateId: delivery.mandateId }
        : { eventId, type: delivery.type, taskId: delivery.taskId, assignmentId: delivery.assignmentId };
      const status = await send(delivery, payload as PushEvent, subject, deliverySignal);
      if (deliverySignal.aborted) return null;
      const retryAfter = (status === 429 || status >= 500) && retryIntervals[delivery.attempts];
      if (status === 404 || status === 410) revokeDevice(subscriptionId);
      else if (type === "pa_attention") continue;
      else if (retryAfter) store.retry(eventId, subscriptionId, Date.now() + retryAfter, mandate);
      else store.finish(eventId, subscriptionId, mandate);
    }
    if (hasTerminal) store.prune(Date.now());
    const next = Math.min(hasTerminal ? store.nextWakeTime() ?? Infinity : Infinity, nextApprovalWake(Date.now()),
      attention.size ? Date.now() : Infinity);
    return Number.isFinite(next) ? next : null;
  }

  function wake() {
    if (!subject || shutdown.signal.aborted) return;
    clearTimeout(timer);
    if (running) {
      wakeRequested = true;
      return;
    }
    wakeRequested = false;
    const currentSubject = subject;
    const settings = deliverySettings.signal;
    running = Promise.resolve().then(() => drain(currentSubject, settings)).catch(() => Date.now() + 5000).then(next => {
      running = undefined;
      if (shutdown.signal.aborted) return;
      if (wakeRequested) return wake();
      if (next === null) return;
      timer = setTimeout(wake, Math.max(0, next - Date.now()));
      timer.unref();
    });
  }

  return {
    wake,
    setOptions(nextSubject: string | undefined, nextApprovalNotifications: boolean) {
      if (subject === nextSubject && approvalNotifications === nextApprovalNotifications) return;
      if (subject !== nextSubject) {
        store.setEnabled(nextSubject !== undefined);
        deliverySettings.abort();
        if (!nextSubject) attention.clear();
        deliverySettings = new AbortController();
      }
      if (!nextApprovalNotifications) {
        for (const requestId of approvals.keys()) removeApproval(requestId);
      }
      subject = nextSubject;
      approvalNotifications = nextApprovalNotifications;
      clearTimeout(timer);
      wake();
    },
    status() {
      return { publicKey: subject ? identity().publicKey : null, subscriptions: store.subscriptions(),
        ...(subject && approvalNotifications ? { approvalNotifications: true } : {}) };
    },
    subscribe(subscription: PushSubscription) {
      if (!subject) throw new RequestError(503, "工作机已暂停推送通知");
      if (subscription.approvalNotifications && !approvalNotifications) throw new RequestError(409, "审批通知尚未启用");
      const row = store.subscribe(subscription);
      if (!row) throw new RequestError(409, "此工作机的设备订阅数量已达上限");
      if (!subscription.approvalNotifications) discardDeviceApprovals(row.id);
      return row;
    },
    revoke(id: string) {
      revokeDevice(id);
      wake();
      return { revoked: true };
    },
    queueAttention(eventId: string, resolve: () => { taskId: string; assignmentId: string } | undefined) {
      if (!subject || shutdown.signal.aborted || attention.has(eventId)) return;
      const grants = store.paGrants();
      if (!grants.length) return;
      attention.set(eventId, { grants, expiresAt: Date.now() + 60_000, resolve });
      wake();
    },
    queueApproval(request: ApprovalPushRequest, isLive: () => boolean) {
      if (!subject || !approvalNotifications || shutdown.signal.aborted) return;
      const now = Date.now();
      pruneApprovals(now);
      if (approvals.has(request.requestId) || approvals.size >= approvalPushLimit ||
          !Number.isSafeInteger(request.expiresAt) || approvalCutoff(request.expiresAt) <= now || !isLive()) return;
      let ids: string[];
      try { ids = store.approvalSubscriptionIds(); } catch { return; }
      if (!ids.length) return;
      const { requestId, taskId, assignmentId, expiresAt } = request;
      approvals.set(requestId, {
        event: { requestId, taskId, assignmentId, expiresAt, eventId: randomBytes(16).toString("hex"), type: "approval" },
        isLive,
        controller: new AbortController(),
        devices: new Map(ids.map(id => [id, { attempts: 0, nextAttemptAt: now }])),
      });
      wake();
    },
    cancelApproval(requestId: string) {
      if (removeApproval(requestId)) wake();
    },
    async close() {
      shutdown.abort();
      clearTimeout(timer);
      approvals.clear();
      attention.clear();
      await running;
    },
  };
}
