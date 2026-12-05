import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ContextOptions } from "../../memory/types.ts";
import type { DispatchSettings } from "../../tools/session-settings.ts";
import { RequestError } from "../request-error.ts";
import { body, boundWorkstationPath, boundWorkstationPrefix, expectedWorkstationHeader, text } from "../request-input.ts";
import type { Store } from "../store.ts";
import { readContextOptions } from "./memory.ts";

export const newReviewablePath = "/api/tasks/reviewable";
export const manualReviewPath = "/api/tasks/:id/assignments/:assignmentId/review";
export const assignmentVerdictPath = "/api/tasks/:id/assignments/:assignmentId/verdict";

export function requireReviewBinding(request: FastifyRequest) {
  if (!request.routeOptions.url.startsWith(boundWorkstationPrefix + "/") &&
    request.headers[expectedWorkstationHeader] === undefined) {
    throw new RequestError(400, "独立审稿与裁决需要绑定工作机 UUID");
  }
}

const settingFields = ["toolId", "modelId", "reasoningEffort", "sessionOptions"];
type ReviewOptions = Pick<DispatchSettings, "modelId" | "reasoningEffort" | "sessionOptions"> & { toolId?: string };
type Write = (request: FastifyRequest, target: string, input: object, action: () => {
  status: number; body: Record<string, unknown>;
}) => { status: number; body: Record<string, unknown> };

function assertFields(input: Record<string, unknown>, fields: string[]) {
  if (Object.keys(input).some(key => !fields.includes(key))) throw new RequestError(400, "无效的审稿或裁决选项");
}

export function readAutoReview(input: Record<string, unknown>, variant: "legacy" | "context" | "reviewable",
  readSettings: (input: Record<string, unknown>) => DispatchSettings) {
  if (!Object.hasOwn(input, "autoReview")) return undefined;
  if (variant !== "reviewable") throw new RequestError(400, "自动审稿需要 /reviewable 派发入口");
  const value = input.autoReview;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new RequestError(400, "需要 autoReview 对象");
  const selected = value as Record<string, unknown>;
  assertFields(selected, settingFields);
  return { toolId: text(selected.toolId, "autoReview.toolId", 128), ...readSettings(selected) };
}

export function registerReviewRoutes(app: FastifyInstance, dependencies: {
  store: Store;
  write: Write;
  replay: (request: FastifyRequest, target: string, input: object) => ReturnType<Store["commandReplay"]>;
  readSettings: (input: Record<string, unknown>) => DispatchSettings;
  prepare: (source: ReturnType<Store["reviewSource"]>, options: ReviewOptions, instruction?: string,
    context?: ContextOptions) => Promise<{ commit: () => Record<string, unknown> }>;
}) {
  const { store, write, replay, readSettings, prepare } = dependencies;
  function target(request: FastifyRequest<{ Params: { id: string; assignmentId: string } }>, operation: string) {
    requireReviewBinding(request);
    const { id, assignmentId } = request.params;
    return { id, assignmentId, path: `/api/tasks/${id}/assignments/${assignmentId}/${operation}` };
  }
  for (const bind of [false, true]) {
    const route = (path: string) => bind ? boundWorkstationPath(path) : path;
    app.post<{ Params: { id: string; assignmentId: string } }>(route(manualReviewPath), async (request, reply) => {
      const { id, assignmentId, path } = target(request, "review");
      const input = body(request);
      assertFields(input, [...settingFields, "instruction", "context"]);
      const options = { ...readSettings(input), ...(input.toolId === undefined ? {} : { toolId: text(input.toolId, "toolId", 128) }) };
      const instruction = input.instruction === undefined ? undefined : text(input.instruction, "instruction", 4_096);
      const context = readContextOptions(input, Object.hasOwn(input, "context"));
      const normalized = { ...options, instruction, context };
      const prior = replay(request, path, normalized);
      if (prior) return reply.code(prior.status).send(prior.body);
      const prepared = await prepare(store.reviewSource(id, assignmentId), options, instruction, context);
      const receipt = write(request, path, normalized, () => ({ status: 201, body: prepared.commit() }));
      return reply.code(receipt.status).send(receipt.body);
    });
    app.post<{ Params: { id: string; assignmentId: string } }>(route(assignmentVerdictPath), (request, reply) => {
      const { id, assignmentId, path } = target(request, "verdict");
      const input = body(request);
      assertFields(input, ["verdict", "reasonTags", "note", "reasonOnly"]);
      const { verdict, reasonTags = [], note, reasonOnly } = input;
      if (verdict !== "accepted" && verdict !== "revised" && verdict !== "rejected" && verdict !== "review_dismissed") {
        throw new RequestError(400, "无效的裁决");
      }
      if (!Array.isArray(reasonTags) || reasonTags.length > 8) throw new RequestError(400, "最多保存八个理由标签");
      const tags = [...new Set(reasonTags.map(tag => text(tag, "reasonTags", 48).trim()))];
      if (note !== undefined && (typeof note !== "string" || note.length > 1000)) throw new RequestError(400, "裁决备注最多 1000 字符");
      if (reasonOnly !== undefined && typeof reasonOnly !== "boolean") throw new RequestError(400, "无效的 reasonOnly");
      const normalized = { verdict, reasonTags: tags, note: typeof note === "string" ? note.trim() || undefined : undefined,
        ...(reasonOnly ? { reasonOnly: true } : {}) };
      const receipt = write(request, path, normalized, () => ({
        status: 200, body: store.saveVerdict(id, assignmentId, verdict, tags, normalized.note, reasonOnly),
      }));
      return reply.code(receipt.status).send(receipt.body);
    });
  }
}
