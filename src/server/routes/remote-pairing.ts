import type { FastifyInstance } from "fastify";
import { createRemotePairing, type RemotePairingOptions } from "../../../scripts/remote-pairing.ts";
import { RequestError } from "../request-error.ts";

export function registerRemotePairing(app: FastifyInstance, options: RemotePairingOptions) {
  const pairing = createRemotePairing(options);
  app.addHook("onListen", () => pairing.open());
  app.addHook("preClose", () => pairing.close());
  app.get("/api/remote-pairing", async () => {
    try { return await pairing.get(); }
    catch { throw new RequestError(503, "无法读取本机绑定状态"); }
  });
  app.post("/api/remote-pairing", async request => {
    const action = (request.body as { action?: unknown } | null)?.action;
    if (action === "abandon") {
      try { return await pairing.abandon(); }
      catch { throw new RequestError(409, "当前申请无法放弃，请刷新后核对本机绑定状态"); }
    }
    if (action === "restart") {
      try { return await pairing.restart(); }
      catch { throw new RequestError(409, "当前绑定申请无法重新发起，请刷新后再试"); }
    }
    try { return await pairing.start(request.body); }
    catch { throw new RequestError(409, "无法加入工作台，请核对邀请码、名称和本机远程配置"); }
  });
  return pairing.deviceConnection;
}
