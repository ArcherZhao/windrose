import type { FastifyRequest } from "fastify";
import { RequestError } from "./request-error.ts";

export function text(value: unknown, name: string, limit = 64_000) {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new RequestError(400, `无效的 ${name}`);
  }
  return value;
}

export function body(request: FastifyRequest) {
  const value = request.body;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RequestError(400, "需要 JSON 对象");
  }
  return value as Record<string, unknown>;
}
