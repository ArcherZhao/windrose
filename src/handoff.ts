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
