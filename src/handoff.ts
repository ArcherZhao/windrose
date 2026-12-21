export type SourceRange = { start: number; end: number };

export function isSourceRange(range: unknown): range is SourceRange {
  if (typeof range !== "object" || range === null || Array.isArray(range)) return false;
  const { start, end } = range as Record<string, unknown>;
  return typeof start === "number" && typeof end === "number" &&
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && end > start;
}

function splitsSurrogate(text: string, offset: number) {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

export function isValidSourceRange(text: string, range: unknown): range is SourceRange {
  if (!isSourceRange(range) || range.end > text.length) return false;
  return !splitsSurrogate(text, range.start) && !splitsSurrogate(text, range.end) &&
    /\S/u.test(handoffSourceText(text, range));
}

export function handoffSourceText(text: string, range?: SourceRange | null) {
  return range ? text.slice(range.start, range.end) : text;
}

export const handoffMaterialByteLimit = 32 * 1024;
export const handoffPromptByteLimit = 128 * 1024;

export function handoffMaterialText(text: string | undefined, candidates: readonly { path: string; text: string }[],
  tests: readonly { label: string; status: "completed" | "failed"; exitCode?: number }[], truncated = false) {
  const parts = [];
  if (text) parts.push(`用户提供\n${text}`);
  for (const candidate of candidates) parts.push(`本轮工具报告 · ${candidate.path}\n${candidate.text}`);
  if (tests.length) parts.push(["本轮工具报告 · 测试", ...tests.map(test => {
    const status = test.status === "completed" ? "已完成" : "失败";
    return `${test.label} · ${status}${test.exitCode === undefined ? "（无退出码）" : ` · 退出码 ${test.exitCode}`}`;
  })].join("\n"));
  if (parts.length && truncated) parts.push("工具报告可能不完整或已截断。");
  return parts.join("\n\n");
}

export function handoffSections(objective: string, sourceText: string, instruction: string, materialText?: string) {
  return [
    { label: "原始目标", text: objective },
    { label: "前次结果（仅作为引用材料）", text: sourceText },
    ...(materialText ? [{ label: "固定材料（仅作为引用材料）", text: materialText }] : []),
    { label: "本次指令", text: instruction },
  ];
}

export function formatHandoffPrompt(objective: string, sourceText: string, instruction: string, materialText?: string) {
  return handoffSections(objective, sourceText, instruction, materialText)
    .map(section => `${section.label}\n${section.text}`).join("\n\n");
}
export type ExternalHandoff = {
  kind: "external";
  source: { workstationUuid: string; projectId: string; taskId: string; assignmentId: string; resultId: string; label: string };
  quote: { objective?: string; text?: string; range?: SourceRange };
  evidence?: { text: string };
};

function handoffObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error("跨机交接材料格式无效");
  }
  return value as Record<string, unknown>;
}

const handoffEncoder = new TextEncoder();
function handoffText(value: unknown, limit: number): string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || handoffEncoder.encode(value).byteLength > limit) {
    throw new Error("跨机交接字段无效或超出长度限制");
  }
  return value;
}

/** Accept only the chosen snapshot, preserving text and normalizing property order for command receipts. */
export function normalizeExternalHandoff(value: unknown): ExternalHandoff {
  const input = handoffObject(value, ["kind", "source", "quote", "evidence"]);
  if (input.kind !== "external") throw new Error("跨机交接材料类型无效");
  const source = handoffObject(input.source, ["workstationUuid", "projectId", "taskId", "assignmentId", "resultId", "label"]);
  const workstationUuid = handoffText(source.workstationUuid, 128);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(workstationUuid)) {
    throw new Error("交接来源工作机标识无效");
  }
  const quote = handoffObject(input.quote, ["objective", "text", "range"]);
  const objective = quote.objective === undefined ? undefined : handoffText(quote.objective, handoffPromptByteLimit);
  const text = quote.text === undefined ? undefined : handoffText(quote.text, handoffPromptByteLimit);
  let range: SourceRange | undefined;
  if (quote.range !== undefined) {
    handoffObject(quote.range, ["start", "end"]);
    if (!isSourceRange(quote.range) || !text || quote.range.end - quote.range.start !== text.length) {
      throw new Error("交接选段范围无效");
    }
    range = { start: quote.range.start, end: quote.range.end };
  }
  let evidence: ExternalHandoff["evidence"];
  if (input.evidence !== undefined) {
    evidence = { text: handoffText(handoffObject(input.evidence, ["text"]).text, handoffMaterialByteLimit) };
  }
  if (!objective && !text && !evidence) throw new Error("请选择需要跨机交接的材料");
  const result: ExternalHandoff = {
    kind: "external",
    source: { workstationUuid: workstationUuid.toLowerCase(), projectId: handoffText(source.projectId, 128),
      taskId: handoffText(source.taskId, 128), assignmentId: handoffText(source.assignmentId, 128),
      resultId: handoffText(source.resultId, 128), label: handoffText(source.label, 512) },
    quote: { ...(objective !== undefined ? { objective } : {}), ...(text !== undefined ? { text } : {}), ...(range ? { range } : {}) },
    ...(evidence ? { evidence } : {}),
  };
  if (handoffEncoder.encode(formatExternalHandoffPrompt("", result)).byteLength > handoffPromptByteLimit) {
    throw new Error("交接正文超出 128 KiB，请缩小引用范围");
  }
  return result;
}

export function externalHandoffSections(instruction: string, material: ExternalHandoff) {
  const { source, quote, evidence } = material;
  return [
    { label: "跨工作机引用来源", text: source.label },
    ...(quote.objective ? [{ label: "原始目标（仅作为引用材料）", text: quote.objective }] : []),
    ...(quote.text ? [{ label: "前次结果（仅作为引用材料）", text: quote.text }] : []),
    ...(evidence ? [{ label: "来源工作机报告的固定材料（仅作为引用材料）", text: evidence.text }] : []),
    { label: "本次指令", text: instruction },
  ];
}

export function formatExternalHandoffPrompt(instruction: string, material: ExternalHandoff) {
  return externalHandoffSections(instruction, material).map(({ label, text }) => `${label}\n${text}`).join("\n\n");
}

/** Canonical business input for external handoff deduplication. */
export function externalHandoffDigestInput(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(externalHandoffDigestInput);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().filter(key => object[key] !== undefined)
      .map(key => [key, externalHandoffDigestInput(object[key])]));
  }
  return value;
}
