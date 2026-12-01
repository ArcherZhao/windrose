import { ECDH } from "node:crypto";
import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";
import { generateRequestDetails, generateVAPIDKeys } from "web-push";
import { RequestError } from "./store.ts";
import type { PushDelivery, PushEvent, PushKeys, PushStore, PushSubscription } from "./push-store.ts";

const endpointLength = 4096;
const labelLength = 80;
const retryIntervals = [30_000, 120_000];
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
  const keys = value.keys as { p256dh?: unknown; auth?: unknown } | null | undefined;
  const clientKey = keyBytes(keys?.p256dh, 65);
  const auth = keyBytes(keys?.auth, 16);
  if (!endpoint || !label || label.length > labelLength || /[\x00-\x1f\x7f]/u.test(label) || clientKey?.[0] !== 4 || !auth) {
    throw new RequestError(400, "无效的推送订阅或设备名称");
  }
  try { ECDH.convertKey(clientKey, "prime256v1"); } catch {
    throw new RequestError(400, "无效的推送订阅公钥");
  }
  return { endpoint: endpoint.href, keys: { p256dh: clientKey.toString("base64url"), auth: auth.toString("base64url") }, label };
}

export type PushTransport = (
  delivery: PushDelivery, event: PushEvent, identity: PushKeys, subject: string, signal: AbortSignal,
) => Promise<number>;

export const sendBrowserPush: PushTransport = async (delivery, event, identity, subject, signal) => {
  const endpoint = allowedEndpoint(delivery.endpoint);
  if (!endpoint) return 410;
  const wns = endpoint.hostname.endsWith(".notify.windows.com");
  const { headers, body } = generateRequestDetails({ endpoint: endpoint.href, keys: {
    p256dh: delivery.p256dh, auth: delivery.auth,
  } }, JSON.stringify(event), {
    vapidDetails: { ...identity, subject },
    TTL: Math.max(0, Math.floor((delivery.expiresAt - Date.now()) / 1000)),
    topic: event.eventId,
  });
  if (wns) {
    delete headers.Urgency;
    headers["X-WNS-Type"] = "wns/raw";
  }
  return new Promise<number>((resolve, reject) => {
    const outgoing = request(endpoint, {
      method: "POST", headers, agent: false, rejectUnauthorized: true, autoSelectFamily: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      lookup(hostname, _options, callback) {
        lookup(hostname, { all: true, order: "ipv4first" }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          // Pass the checked address back to the socket lookup. No second resolution or redirect.
          const address = addresses.find(({ address, family }) => family === 4 ? !blockedV4.check(address) :
            globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6"));
          if (!address) return callback(new Error("推送服务未解析到公网地址"), "", 0);
          callback(null, address.address, address.family);
        });
      },
    }, response => {
      resolve(response.statusCode ?? 502);
      response.destroy();
    });
    outgoing.once("error", reject);
    outgoing.end(body);
  });
};

export function createPushService(store: PushStore, subject: string | undefined, transport: PushTransport) {
  const shutdown = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let wakeRequested = false;

  function identity() {
    return store.identity(generateVAPIDKeys);
  }

  async function drain(subject: string) {
    if (!store.hasEvents()) return null;
    store.prune(Date.now());
    for (let count = 0; count < 32 && !shutdown.signal.aborted; count++) {
      const delivery = store.nextDelivery(Date.now());
      if (!delivery) break;
      const { eventId, type, taskId, assignmentId, subscriptionId } = delivery;
      let status: number;
      try {
        status = await transport(delivery, { eventId, type, taskId, assignmentId }, identity(), subject, shutdown.signal);
      } catch {
        status = 503;
      }
      if (shutdown.signal.aborted) return null;
      const retryAfter = (status === 429 || status >= 500) && retryIntervals[delivery.attempts];
      if (status === 404 || status === 410) store.revoke(subscriptionId);
      else if (retryAfter) store.retry(eventId, subscriptionId, Date.now() + retryAfter);
      else store.finish(eventId, subscriptionId);
    }
    store.prune(Date.now());
    return store.nextWakeTime();
  }

  function wake() {
    if (!subject || shutdown.signal.aborted) return;
    clearTimeout(timer);
    if (running) {
      wakeRequested = true;
      return;
    }
    wakeRequested = false;
    running = drain(subject).catch(() => Date.now() + 5000).then(next => {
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
    status() {
      return { publicKey: subject ? identity().publicKey : null, subscriptions: store.subscriptions() };
    },
    subscribe(subscription: PushSubscription) {
      if (!subject) throw new RequestError(503, "工作机已暂停推送通知");
      const row = store.subscribe(subscription);
      if (!row) throw new RequestError(409, "此工作机的设备订阅数量已达上限");
      return row;
    },
    revoke(id: string) {
      store.revoke(id);
      wake();
      return { revoked: true };
    },
    async close() {
      shutdown.abort();
      clearTimeout(timer);
      await running;
    },
  };
}
