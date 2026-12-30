import type { FastifyRequest } from "fastify";
import { RequestError } from "./request-error.ts";

export const expectedWorkstationHeader = "x-windrose-expected-workstation";
export const boundWorkstationPrefix = "/api/workstations/:workstationUuid";
export const boundWorkstationPath = (path: string) => boundWorkstationPrefix + path;
export const imageUploadPath = "/api/projects/:id/input-images";
export const commandReceiptPath = "/api/commands/:requestId";
export const taskLifecyclePath = "/api/tasks/:id/lifecycle";
export const taskTitlePath = "/api/tasks/:id/title";
export const sessionMovePath = "/api/tasks/:id/sessions/move";
export const taskMergePath = "/api/tasks/:id/merge";
export const assignmentLocatePath = "/api/assignments/:id/locate";
export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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
