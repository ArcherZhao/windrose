import type { FastifyInstance, FastifyRequest } from "fastify";
import type { createLocalApprovalGate } from "../local-approval.ts";
import { RequestError } from "../request-error.ts";
import { body, uuidPattern } from "../request-input.ts";

export function registerLocalApprovalRoutes(app: FastifyInstance, { gate: localGate, isLocalRequest, requireTrustedRead, localApprovalToken }: {
  gate?: ReturnType<typeof createLocalApprovalGate>;
  isLocalRequest: (request: FastifyRequest) => boolean;
  requireTrustedRead: (request: FastifyRequest) => void;
  localApprovalToken: (request: FastifyRequest) => unknown;
}) {
  function requireLocalApproval(request: FastifyRequest) {
    if (!localGate || !isLocalRequest(request)) throw new RequestError(404, "未找到入口");
    requireTrustedRead(request);
    return localGate;
  }

  app.post("/api/local-approval/challenge", async (request, reply) => {
    const gate = requireLocalApproval(request);
    const started = gate.start(`http://${request.headers.host}`);
    if (!started.ok) {
      throw started.reason === "busy"
        ? new RequestError(409, "已有授权请求等待填写确认码。如果系统确认框不是你发起的，请点「拒绝」后重试。", "LOCAL_APPROVAL_BUSY")
        : new RequestError(429, "授权请求过于频繁，请稍后再试", "LOCAL_APPROVAL_LIMITED");
    }
    const { ok: _ok, ...challenge } = started;
    return reply.code(201).send(challenge);
  });

  app.post<{ Params: { id: string } }>("/api/local-approval/challenge/:id", async (request, reply) => {
    const gate = requireLocalApproval(request);
    const { id } = request.params;
    const input = body(request);
    if (!uuidPattern.test(id) || Object.keys(input).length !== 1 || typeof input.code !== "string" || input.code.length > 32) {
      throw new RequestError(400, "无效的授权确认");
    }
    // The grant lasts until the service restarts; tokens live only in memory.
    const result = gate.settle(id, input.code);
    if (result.status === "allowed") return reply.send(result);
    if (result.status === "denied") throw new RequestError(403, "授权已被拒绝", "LOCAL_APPROVAL_DENIED");
    if (result.status === "expired") throw new RequestError(409, "授权请求已结束，请重新发起", "LOCAL_APPROVAL_EXPIRED");
    return reply.send(result);
  });

  app.delete<{ Params: { id: string } }>("/api/local-approval/challenge/:id", async (request, reply) => {
    const gate = requireLocalApproval(request);
    if (!uuidPattern.test(request.params.id)) throw new RequestError(400, "无效的授权请求");
    return reply.send({ status: gate.cancel(request.params.id) ? "cancelled" : "expired" });
  });

  app.delete("/api/local-approval", async (request, reply) => {
    const gate = requireLocalApproval(request);
    gate.revoke(localApprovalToken(request));
    return reply.send({ status: "revoked" });
  });
}
