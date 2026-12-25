import { jsonSchema, parseJsonEventStream } from "ai";

const headersTimeoutMs = 15_000;
const idleTimeoutMs = 35_000;
const eventSizeLimit = 8 * 1024 * 1024;

const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isActivity = value => isRecord(value) && typeof value.kind === "string" &&
  typeof value.status === "string" && typeof value.at === "string" &&
  (value.title === undefined || typeof value.title === "string");
const isPart = part => isRecord(part) && typeof part.id === "string" &&
  (part.type === "text" && typeof part.messageId === "string" && typeof part.text === "string" ||
    part.type === "data-activity" && isActivity(part.data) ||
    part.type === "data-thought" && isRecord(part.data) && typeof part.data.text === "string" ||
    part.type === "data-notice" && isRecord(part.data) && typeof part.data.title === "string" ||
    part.type === "data-compaction" && isRecord(part.data) && typeof part.data.compactionId === "string" ||
    part.type === "data-steer" && isRecord(part.data) && typeof part.data.text === "string");
const isPartsPatch = patch => isRecord(patch) &&
  Number.isSafeInteger(patch.base) && patch.base >= 0 &&
  Number.isSafeInteger(patch.length) && patch.length >= 0 &&
  Array.isArray(patch.upserts) && patch.upserts.every(entry =>
    isRecord(entry) && Number.isSafeInteger(entry.index) && entry.index >= 0 &&
    entry.index < patch.length && isPart(entry.part));
const isAssignment = entry => isRecord(entry) && typeof entry.assignmentId === "string" &&
  typeof entry.stage === "string" && typeof entry.serverTime === "string" && typeof entry.startedAt === "string" &&
  Number.isSafeInteger(entry.revision) && entry.revision >= 0 && typeof entry.truncated === "boolean" &&
  (entry.partsRevision === undefined || Number.isSafeInteger(entry.partsRevision) && entry.partsRevision >= 0) &&
  (entry.stopRequested === undefined || typeof entry.stopRequested === "boolean") &&
  (entry.acpVersion === undefined || [1, 2].includes(entry.acpVersion)) &&
  (entry.promptStatus === undefined || ["pending", "inserted", "rejected"].includes(entry.promptStatus)) &&
  (entry.promptState === undefined || typeof entry.promptState === "string") &&
  (entry.promptAcceptedAt === undefined || typeof entry.promptAcceptedAt === "string") &&
  (entry.activity === undefined || isActivity(entry.activity)) &&
  (entry.telemetry === undefined || isRecord(entry.telemetry)) &&
  (entry.parts === undefined || Array.isArray(entry.parts) && entry.parts.every(isPart)) &&
  (entry.partsPatch === undefined || isPartsPatch(entry.partsPatch));
const isAssignments = value => Array.isArray(value) && value.every(isAssignment);

const eventSchema = jsonSchema({ type: "object" }, {
  validate(value) {
    if (isRecord(value) && (value.type === "heartbeat" || value.type === "snapshot" &&
      typeof value.version === "string" && typeof value.resumeRevision === "string" && typeof value.active === "boolean" &&
      (value.accountAlerts === undefined || isRecord(value.accountAlerts)) &&
      isAssignments(value.liveAssignments) &&
      (value.terminalAssignments === undefined || isAssignments(value.terminalAssignments)))) {
      return { success: true, value };
    }
    return { success: false, error: new Error("工作机返回了无效的任务实时事件") };
  },
});

async function responseError(response, workstation) {
  const data = await response.json().catch(() => null);
  const error = new Error(data?.errorCode === "ECS_AUTH_REQUIRED" ? "ECS 拒绝了本机连接凭据。请检查本机连接配置。"
    : data?.error || `工作机实时连接失败（HTTP ${response.status}）`);
  error.status = response.status;
  error.errorCode = data?.errorCode;
  error.fromApi = typeof data?.error === "string" && (!workstation.targetBinding ||
    response.headers.get("X-Windrose-Response-Source") === "workstation");
  const retryAfter = response.headers.get("Retry-After");
  if (retryAfter !== null) {
    const retry = /^\d+$/.test(retryAfter) ? Date.now() + 1000 * Number(retryAfter) : Date.parse(retryAfter);
    if (Number.isFinite(retry)) error.retryAfter = retry;
  }
  return error;
}

export async function readTaskEventStream(workstation, taskId, { signal, onSnapshot }) {
  const connection = new AbortController();
  const combinedSignal = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
  const request = workstation.apiRequest(`/api/tasks/${encodeURIComponent(taskId)}/events`, {
    cache: "no-store",
    headers: { Accept: "text/event-stream" },
    signal: combinedSignal,
  });
  const timeout = () => connection.abort(new Error("任务实时连接超时"));
  let timer = setTimeout(timeout, headersTimeoutMs);
  let reader;

  try {
    const response = await fetch(request.path, request.options);
    if (!response.ok) throw await responseError(response, workstation);
    if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      throw new Error("工作机未返回任务实时流");
    }
    clearTimeout(timer);
    reader = parseJsonEventStream({ stream: response.body, schema: eventSchema, maxEventSize: eventSizeLimit }).getReader();
    for (;;) {
      timer = setTimeout(timeout, idleTimeoutMs);
      const { done, value } = await reader.read();
      clearTimeout(timer);
      combinedSignal.throwIfAborted();
      if (done) return;
      if (!value.success) throw value.error;
      if (value.value.type === "snapshot") await onSnapshot(value.value);
    }
  } catch (error) {
    combinedSignal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
    connection.abort();
    if (reader) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
