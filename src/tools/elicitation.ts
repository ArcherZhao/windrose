export type ElicitationFieldOption = {
  value: string;
  label: string;
  description?: string;
};

export type ElicitationField = {
  name: string;
  type: "string" | "number" | "integer" | "boolean" | "array";
  title?: string;
  description?: string;
  required: boolean;
  defaultValue?: string | number | boolean | string[];
  format?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  options?: ElicitationFieldOption[];
};

export type ToolElicitation = {
  message: string;
  title?: string;
  description?: string;
  toolCallId?: string;
  fields: ElicitationField[];
};

export type ElicitationValue = string | number | boolean | string[];
export type ElicitationContent = Record<string, ElicitationValue>;

export type ElicitationDecision =
  | { action: "accept"; content: ElicitationContent }
  | { action: "decline" }
  | { action: "cancel" };

const maxFields = 16;
const maxOptions = 32;
const maxTextBytes = 8192;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function printable(value: unknown, limit: number, multiline = false): value is string {
  if (typeof value !== "string" || !value.trim() || !value.isWellFormed() || Buffer.byteLength(value) > limit) return false;
  // Allow Unicode Zero-Width Joiner (U+200D) for composite emoji while still blocking all control
  // characters and remaining format controls (including BiDi spoofing overrides/isolates).
  const displayed = (multiline ? value.replace(/[\r\n\t]/g, "") : value).replace(/\u200d/g, "");
  return !/[\p{Cc}\p{Cf}]/u.test(displayed);
}

function optionalText(value: unknown, limit: number, multiline = false): { value?: string; invalid?: boolean } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "string") return { invalid: true };
  if (!value.trim()) return {};
  if (!printable(value, limit, multiline)) return { invalid: true };
  return { value: value.trim() };
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseOptions(schema: Record<string, unknown>): ElicitationFieldOption[] | undefined {
  const oneOf = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (oneOf) {
    if (!oneOf.length || oneOf.length > maxOptions) return;
    const options: ElicitationFieldOption[] = [];
    const seen = new Set<string>();
    for (const item of oneOf) {
      if (!isRecord(item) || !printable(item.const, 256)) return;
      if (seen.has(item.const)) continue;
      seen.add(item.const);
      const titleInfo = optionalText(item.title, 1024, true);
      if (titleInfo.invalid) return;
      const descInfo = optionalText(item.description, 1024, true);
      if (descInfo.invalid) return;
      options.push({
        value: item.const,
        label: titleInfo.value ?? item.const,
        ...(descInfo.value ? { description: descInfo.value } : {}),
      });
    }
    return options.length ? options : undefined;
  }
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.length || schema.enum.length > maxOptions) return;
    const enumNames = Array.isArray(schema.enumNames) ? schema.enumNames : undefined;
    const options: ElicitationFieldOption[] = [];
    const seen = new Set<string>();
    for (const [index, item] of schema.enum.entries()) {
      if (!printable(item, 256)) return;
      if (seen.has(item)) continue;
      seen.add(item);
      const nameInfo = enumNames ? optionalText(enumNames[index], 1024, true) : {};
      if (nameInfo.invalid) return;
      options.push({ value: item, label: nameInfo.value ?? item });
    }
    return options.length ? options : undefined;
  }
  return;
}

function parseField(name: string, raw: unknown, required: boolean): ElicitationField | undefined {
  if (!printable(name, 128) || !isRecord(raw)) return;
  const type = raw.type;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean" && type !== "array") return;
  const titleInfo = optionalText(raw.title, 4096, true);
  if (titleInfo.invalid) return;
  const descInfo = optionalText(raw.description, 4096, true);
  if (descInfo.invalid) return;
  const title = titleInfo.value;
  const description = descInfo.value;

  if (type === "string") {
    const options = parseOptions(raw);
    if ((raw.enum !== undefined || raw.oneOf !== undefined) && !options) return;
    const format = printable(raw.format, 64) ? raw.format : undefined;
    const minLength = finite(raw.minLength) && raw.minLength >= 0 ? Math.floor(raw.minLength) : undefined;
    const maxLength = finite(raw.maxLength) && raw.maxLength > 0 ? Math.min(Math.floor(raw.maxLength), maxTextBytes) : undefined;
    const defaultValue = typeof raw.default === "string" && raw.default.isWellFormed() && Buffer.byteLength(raw.default) <= maxTextBytes
      ? raw.default : undefined;
    return {
      name, type, required,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(format ? { format } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(options ? { options } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }
  if (type === "number" || type === "integer") {
    const minimum = finite(raw.minimum) ? raw.minimum : undefined;
    const maximum = finite(raw.maximum) ? raw.maximum : undefined;
    const defaultValue = finite(raw.default) && (type === "number" || Number.isInteger(raw.default)) ? raw.default : undefined;
    return {
      name, type, required,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(minimum !== undefined ? { minimum } : {}),
      ...(maximum !== undefined ? { maximum } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }
  if (type === "boolean") {
    const defaultValue = typeof raw.default === "boolean" ? raw.default : undefined;
    return {
      name, type, required,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }
  // array of string enum/oneOf/anyOf
  if (!isRecord(raw.items)) return;
  const options = parseOptions(raw.items);
  if (!options) return;
  const allowed = new Set(options.map(item => item.value));
  const minItems = finite(raw.minItems) && raw.minItems >= 0 ? Math.floor(raw.minItems) : undefined;
  const maxItems = finite(raw.maxItems) && raw.maxItems >= 0 ? Math.min(Math.floor(raw.maxItems), maxOptions) : undefined;
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return;
  const defaultValue = Array.isArray(raw.default) && raw.default.every(item => typeof item === "string" && allowed.has(item))
    ? [...new Set(raw.default as string[])] : undefined;
  return {
    name, type, required,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    options,
    ...(defaultValue !== undefined ? { defaultValue } : {}),
  };
}

export function readFormElicitation(value: unknown, sessionId: string): ToolElicitation | undefined {
  if (!isRecord(value) || value.mode !== "form" || value.sessionId !== sessionId) return;
  if (!printable(value.message, 4096, true)) return;
  const schema = value.requestedSchema;
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) return;
  const entries = Object.entries(schema.properties);
  if (entries.length > maxFields) return;
  const requiredSet = new Set(Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === "string") : []);
  const fields: ElicitationField[] = [];
  for (const [name, raw] of entries) {
    const field = parseField(name, raw, requiredSet.has(name));
    if (!field) return;
    fields.push(field);
  }
  const titleInfo = optionalText(schema.title, 1024, true);
  if (titleInfo.invalid) return;
  const descInfo = optionalText(schema.description, 4096, true);
  if (descInfo.invalid) return;
  const title = titleInfo.value;
  const description = descInfo.value;
  const toolCallId = printable(value.toolCallId, 256) ? value.toolCallId : undefined;
  return {
    message: value.message,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    fields,
  };
}

export function validateElicitationContent(
  elicitation: ToolElicitation,
  rawContent: unknown,
): { ok: true; content: ElicitationContent } | { ok: false; error: string } {
  if (!isRecord(rawContent)) return { ok: false, error: "表单内容必须是对象" };
  const fieldByName = new Map(elicitation.fields.map(field => [field.name, field]));
  for (const key of Object.keys(rawContent)) {
    if (!fieldByName.has(key)) return { ok: false, error: `包含未知表单字段：${key}` };
  }
  const content: ElicitationContent = {};
  for (const field of elicitation.fields) {
    const value = rawContent[field.name];
    if (value === undefined) {
      if (field.required) return { ok: false, error: `缺少必填字段：${field.title ?? field.name}` };
      continue;
    }
    if (field.type === "string") {
      if (typeof value !== "string" || !value.isWellFormed() || Buffer.byteLength(value) > maxTextBytes) {
        return { ok: false, error: `字段格式无效：${field.title ?? field.name}` };
      }
      if (field.required && !value.trim()) return { ok: false, error: `缺少必填字段：${field.title ?? field.name}` };
      if (field.minLength !== undefined && value.length < field.minLength) {
        return { ok: false, error: `字段长度不足：${field.title ?? field.name}` };
      }
      if (field.maxLength !== undefined && value.length > field.maxLength) {
        return { ok: false, error: `字段超出长度限制：${field.title ?? field.name}` };
      }
      if (field.options && !field.options.some(option => option.value === value)) {
        return { ok: false, error: `选项不在允许范围内：${field.title ?? field.name}` };
      }
      content[field.name] = value;
      continue;
    }
    if (field.type === "number" || field.type === "integer") {
      if (!finite(value) || (field.type === "integer" && !Number.isInteger(value))) {
        return { ok: false, error: `数值格式无效：${field.title ?? field.name}` };
      }
      if (field.minimum !== undefined && value < field.minimum) {
        return { ok: false, error: `数值低于下限：${field.title ?? field.name}` };
      }
      if (field.maximum !== undefined && value > field.maximum) {
        return { ok: false, error: `数值超出上限：${field.title ?? field.name}` };
      }
      content[field.name] = value;
      continue;
    }
    if (field.type === "boolean") {
      if (typeof value !== "boolean") return { ok: false, error: `布尔值格式无效：${field.title ?? field.name}` };
      content[field.name] = value;
      continue;
    }
    // array
    if (!Array.isArray(value) || !value.every(item => typeof item === "string")) {
      return { ok: false, error: `多选格式无效：${field.title ?? field.name}` };
    }
    const allowed = new Set(field.options?.map(option => option.value) ?? []);
    const unique = [...new Set(value)];
    if (unique.some(item => !allowed.has(item))) {
      return { ok: false, error: `多选包含无效选项：${field.title ?? field.name}` };
    }
    if (field.required && unique.length === 0) {
      return { ok: false, error: `缺少必填字段：${field.title ?? field.name}` };
    }
    if (field.minItems !== undefined && unique.length < field.minItems) {
      return { ok: false, error: `至少选择 ${field.minItems} 项：${field.title ?? field.name}` };
    }
    if (field.maxItems !== undefined && unique.length > field.maxItems) {
      return { ok: false, error: `最多选择 ${field.maxItems} 项：${field.title ?? field.name}` };
    }
    content[field.name] = unique;
  }
  return { ok: true, content };
}
