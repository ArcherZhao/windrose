import type { FastifyInstance, FastifyRequest } from "fastify";
import { readPushSubscription, type createPushService } from "../push-service.ts";
import type { PushStore } from "../push-store.ts";
import { RequestError } from "../request-error.ts";
import { body, text } from "../request-input.ts";

export function registerPushRoutes(app: FastifyInstance, { push, store, paConfig, isLocalRequest, canApproveRemotely, requirePaAccess }: {
  push: ReturnType<typeof createPushService>;
  store: PushStore;
  paConfig: { enabled: boolean; followUp?: boolean };
  isLocalRequest: (request: FastifyRequest) => boolean;
  canApproveRemotely: (request: FastifyRequest) => boolean;
  requirePaAccess: (request: FastifyRequest) => boolean;
}) {
  app.get("/api/push", { exposeHeadRoute: false }, async request => {
    const { approvalNotifications, ...status } = push.status();
    if (isLocalRequest(request) && status.publicKey && paConfig.enabled && paConfig.followUp) {
      const selected = new Set(store.paSubscriptionIds());
      return { ...status, paNotifications: true, subscriptions: status.subscriptions.map(device =>
        selected.has(String(device.id)) ? { ...device, paNotifications: true } : device) };
    }
    return { ...status, ...(approvalNotifications && canApproveRemotely(request) ? { approvalNotifications } : {}) };
  });
  app.post("/api/push/subscriptions", async request => {
    const subscription = readPushSubscription(body(request));
    if (subscription.approvalNotifications && !canApproveRemotely(request)) throw new RequestError(403, "此入口未启用审批通知");
    return push.subscribe(subscription);
  });
  app.post("/api/push/subscriptions/revoke", async request => {
    const id = text(body(request).id, "设备订阅 ID", 36);
    return push.revoke(id);
  });
  app.post("/api/pa/attention/device", async request => {
    if (!isLocalRequest(request)) throw new RequestError(404, "未找到入口");
    requirePaAccess(request);
    const { id, enabled, subscription } = body(request);
    if (typeof enabled !== "boolean" || !subscription || typeof subscription !== "object" || Array.isArray(subscription))
      throw new RequestError(400, "请提供当前浏览器的推送订阅和提醒选择");
    if (enabled && (!paConfig.enabled || !paConfig.followUp || !push.status().publicKey))
      throw new RequestError(409, "请先启用 PA 主动跟进和工作机推送");
    const proof = readPushSubscription(subscription as Record<string, unknown>);
    if (!store.setPaSubscription(text(id, "设备订阅 ID", 36), proof, enabled))
      throw new RequestError(409, "当前设备的订阅已变化，请刷新并重新确认");
    return { enabled };
  });
}
