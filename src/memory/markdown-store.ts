import { isMap, isSeq, parseDocument, stringify } from "yaml";
import { contentHash } from "./fs-store.ts";
import { isProjectKey, isUuid4 } from "./project-key.ts";
import type { IntentionTrigger, MemoryItem, MemoryKind, MemoryScope, MemoryStatus, MemoryTrust } from "./types.ts";

type MarkdownLocation = {
  kind: "static" | "record" | "skill"; staticName?: string; projectKey?: string; slug?: string;
};
const fileSlug = /^[a-z0-9][a-z0-9._-]{0,127}$/iu;
const recordId = /^[a-z\d][a-z\d_.:-]{0,127}$/iu;
const utf8Path = /^[^\u0000-\u001f\u007f]+$/u;
const dynamicKinds: MemoryKind[] = ["iron_rule", "decision", "pitfall", "fact", "preference"];

export function memoryMarkdownPath(path: string): MarkdownLocation | undefined {
  const parts = path.split("/");
  if (parts.length === 2 && parts[0] === "system" &&
      ["USER.md", "PREFERENCES.md", "GLOSSARY.md"].includes(parts[1])) {
    return { kind: "static", staticName: parts[1].slice(0, -3) };
  }
  if (parts[0] === "projects" && parts[1] && isProjectKey(parts[1])) {
    if (parts.length === 3 && parts[2] === "CONVENTIONS.md") {
      return { kind: "static", staticName: "CONVENTIONS", projectKey: parts[1] };
    }
    if (parts.length === 4 && ["decisions", "facts"].includes(parts[2]) && parts[3].endsWith(".md") &&
        fileSlug.test(parts[3].slice(0, -3))) return { kind: "record", projectKey: parts[1], slug: parts[3].slice(0, -3) };
  }
  if (parts.length === 3 && parts[0] === "skills" && fileSlug.test(parts[1]) && parts[2] === "SKILL.md") {
    return { kind: "skill", slug: parts[1] };
  }
}

export const intentionsPath = "intentions/active.yaml";

export function memoryFileCanChangeScope(path: string) {
  return path === intentionsPath || memoryMarkdownPath(path)?.kind === "skill";
}

export function parseMemoryYaml(content: string): unknown {
  const parsed = parseDocument(content, { version: "1.2", uniqueKeys: true, merge: false });
  if (parsed.errors.length || parsed.warnings.length) throw new Error("无效的记忆 YAML");
  return parsed.toJS({ maxAliasCount: 0, mapAsMap: false });
}

export function parseMemoryRelations(content: string | undefined) {
  const graph = new Map<string, Set<string>>();
  if (content === undefined) return graph;
  const data = parseMemoryYaml(content);
  const edges = Array.isArray(data) ? data : data && typeof data === "object" && "relations" in data ? data.relations : undefined;
  if (!Array.isArray(edges) || edges.length > 4096) throw new Error("relations.yaml 需要实体关系数组");
  for (const edge of edges) {
    if (!edge || typeof edge !== "object" || typeof edge.from !== "string" || typeof edge.to !== "string") {
      throw new Error("关系边需要 from 与 to");
    }
    const from = edge.from.trim().toLowerCase();
    const to = edge.to.trim().toLowerCase();
    if (!from || !to) throw new Error("无效的实体关系");
    for (const [left, right] of [[from, to], [to, from]]) {
      const adjacent = graph.get(left) ?? new Set<string>();
      adjacent.add(right);
      graph.set(left, adjacent);
    }
  }
  return graph;
}

export function splitMemoryMarkdown(content: string) {
  const open = /^\uFEFF?---[ \t]*\r?\n/u.exec(content);
  if (!open) return { metadata: {}, body: content };
  const rest = content.slice(open[0].length);
  const close = /^---[ \t]*\r?$/mu.exec(rest);
  if (!close) throw new Error("Markdown Frontmatter 缺少闭合分隔符");
  const metadata = object(parseMemoryYaml(rest.slice(0, close.index)), "Frontmatter");
  return { metadata, body: rest.slice(close.index + close[0].length).replace(/^\n/u, "") };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} 必须是对象`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string) {
  if (typeof value !== "string" || !value.trim() || !utf8Path.test(value)) throw new Error(`${label} 无效`);
  return value;
}

function strings(value: unknown, label: string) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 512) throw new Error(`${label} 必须是字符串数组`);
  return [...new Set(value.map(item => text(item, label)))];
}

function timestamp(value: unknown, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/u.test(value)) {
    throw new Error(`${label} 必须是 UTC 时间戳或 null`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new Error(`${label} 时间戳不存在`);
  }
  return date.toISOString();
}

export function parseMemoryScope(value: unknown): MemoryScope {
  if (value === "global") return value;
  if (typeof value === "string" && value.startsWith("project:") && isProjectKey(value.slice(8))) {
    return value as MemoryScope;
  }
  throw new Error("无效的记忆 scope");
}

function statusValue(value: unknown): MemoryStatus {
  if (value === "active" || value === "superseded" || value === "archived") return value;
  throw new Error("无效的记忆 status");
}

function trustValue(value: unknown): MemoryTrust {
  if (value === "user_explicit" || value === "local_code" || value === "tool_output" || value === "external_web") return value;
  throw new Error("无效的记忆 trust");
}

export function evidenceAssignmentRef(workstationUuid: string, taskId: string, assignmentId: string) {
  return `wr://${workstationUuid}/task/${encodeURIComponent(taskId)}/assignment/${encodeURIComponent(assignmentId)}`;
}

export function validEvidenceRef(value: string) {
  let url: URL;
  if (!value.startsWith("wr://")) return false;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password || url.port || url.search) return false;
  if (url.hostname === "note") return /^\/[A-Za-z0-9_.-]+$/u.test(url.pathname) && !url.hash;
  if (!isUuid4(url.hostname)) return false;
  const id = "[A-Za-z0-9_.%~!$&'()*+,;=:@-]+";
  if (new RegExp(`^/task/${id}/assignment/${id}$`, "u").test(url.pathname)) return !url.hash;
  const range = /^#chars=(\d+)-(\d+)$/u.exec(url.hash);
  return new RegExp(`^/result/${id}$`, "u").test(url.pathname) && Boolean(range &&
    Number.isSafeInteger(Number(range[1])) && Number.isSafeInteger(Number(range[2])) &&
    Number(range[1]) < Number(range[2]));
}

function fields(meta: Record<string, unknown>, defaults: {
  id?: string; scope: MemoryScope; kind: MemoryKind; trust?: MemoryTrust;
}) {
  const id = text(meta.id === undefined ? defaults.id : meta.id, "id");
  if (!recordId.test(id)) throw new Error("无效的记忆 id");
  const scope = parseMemoryScope(meta.scope === undefined ? defaults.scope : meta.scope);
  const trust = trustValue(meta.trust === undefined ? defaults.trust ?? "user_explicit" : meta.trust);
  const validFrom = timestamp(meta.valid_from, "valid_from");
  const validUntil = timestamp(meta.valid_until, "valid_until");
  if (validFrom && validUntil && validFrom > validUntil) throw new Error("记忆有效期起止顺序错误");
  const confidence = meta.confidence === undefined ? (trust === "user_explicit" ? 1 : 0.7) : meta.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1 ||
      (defaults.kind === "preference" && trust !== "user_explicit" && confidence > 0.7)) {
    throw new Error("无效的记忆 confidence");
  }
  const evidenceRefs = strings(meta.evidence_refs, "evidence_refs");
  if (!evidenceRefs.every(validEvidenceRef)) throw new Error("无效的证据 URI");
  const supersededBy = meta.superseded_by ?? null;
  if (supersededBy !== null && (typeof supersededBy !== "string" || !recordId.test(supersededBy))) {
    throw new Error("无效的 superseded_by");
  }
  return { id, scope, kind: defaults.kind, status: statusValue(meta.status === undefined ? "active" : meta.status), validFrom, validUntil,
    supersededBy, trust, confidence, evidenceRefs, paths: strings(meta.paths, "paths"),
    entities: strings(meta.entities, "entities"), tags: strings(meta.tags, "tags") };
}

const staticNames: Record<string, { kind: MemoryKind; title: string }> = {
  USER: { kind: "iron_rule", title: "个人铁律" },
  PREFERENCES: { kind: "preference", title: "协作偏好" },
  GLOSSARY: { kind: "glossary", title: "个人术语" },
  CONVENTIONS: { kind: "conventions", title: "项目公约" },
};

export function parseMemoryMarkdown(path: string, content: string, etag = contentHash(content)): MemoryItem {
  const location = memoryMarkdownPath(path);
  if (!location) throw new Error("不支持此记忆文件路径");
  const { metadata, body } = splitMemoryMarkdown(content);
  let expectedScope: MemoryScope = location.projectKey ? `project:${location.projectKey}` : "global";
  const staticName = location.staticName;
  if (location.kind === "static" && staticName) {
    const { kind, title } = staticNames[staticName];
    const item = fields(metadata, { id: location.projectKey ? `conventions:${contentHash(location.projectKey).slice(0, 16)}`
      : `system:${staticName}`, scope: expectedScope, kind });
    if (item.scope !== expectedScope || (metadata.kind !== undefined && metadata.kind !== kind)) {
      throw new Error("静态记忆作用域或类型与路径不符");
    }
    return { ...item, title, path, content, body, etag, staticName };
  }
  const title = (metadata.title === undefined ? undefined : text(metadata.title, "title")) ??
    /^#\s+(.+?)\s*$/mu.exec(body)?.[1] ?? location.slug!;
  if (location.kind === "skill") {
    expectedScope = parseMemoryScope(metadata.scope === undefined ? "global" : metadata.scope);
    const name = text(metadata.name ?? title, "name");
    const description = metadata.description === undefined ? undefined : text(metadata.description, "description");
    const maxTokens = metadata.max_tokens;
    if (maxTokens !== undefined && (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1)) {
      throw new Error("无效的技能 max_tokens");
    }
    const triggers = metadata.triggers === undefined ? {} : object(metadata.triggers, "triggers");
    return { ...fields(metadata, { id: `skill:${location.slug}`, kind: "skill", scope: expectedScope }),
      title: name, path, etag, content, body: description ? `${description}\n\n${body}` : body,
      maxTokens: typeof maxTokens === "number" ? maxTokens : undefined,
      triggers: { keywords: strings(triggers.keywords, "triggers.keywords"),
        paths: strings(triggers.paths, "triggers.paths"), tools: strings(triggers.tools, "triggers.tools") } };
  }
  const kind = metadata.kind as MemoryKind;
  if (!dynamicKinds.includes(kind)) throw new Error("无效的记忆 kind");
  const item = fields(metadata, { scope: expectedScope, kind });
  if (item.scope !== expectedScope) throw new Error("记忆作用域与目录不符");
  const admission: Pick<MemoryItem, "admittedBy" | "admittedModel"> = {};
  if (item.trust === "tool_output" && metadata.admitted_by === "auto_review") admission.admittedBy = "auto_review";
  if (typeof metadata.admitted_model === "string" && metadata.admitted_model.trim()) {
    admission.admittedModel = metadata.admitted_model;
  }
  return { ...item, ...admission, title, path, etag, content, body };
}

export function parseIntentions(path: string, content: string, etag = contentHash(content)): MemoryItem[] {
  const parsed = parseMemoryYaml(content);
  const entries = Array.isArray(parsed) ? parsed : object(parsed, "意图文件").intentions;
  if (!Array.isArray(entries) || entries.length > 512) throw new Error("意图文件需要条目数组");
  return entries.map(value => parseIntention(value, path, etag));
}

export function parseIntention(value: unknown, path = intentionsPath, etag = ""): MemoryItem {
  const metadata = object(value, "意图");
  const trigger = object(metadata.trigger, "trigger");
  const type = trigger.type as IntentionTrigger["type"];
  if (!["project_open", "file_touch", "keyword", "after_date"].includes(type)) throw new Error("无效的意图触发类型");
  let triggerValue = trigger.value === undefined || trigger.value === null ? undefined : text(trigger.value, "trigger.value");
  if (type === "after_date" && triggerValue && /^\d{4}-\d{2}-\d{2}$/u.test(triggerValue)) {
    triggerValue += "T00:00:00Z";
  }
  if (type === "after_date" && !timestamp(triggerValue, "trigger.value") ||
      (type === "file_touch" || type === "keyword") && !triggerValue) throw new Error("无效的意图触发条件");
  const title = text(metadata.intent, "intent");
  const fieldsForItem = fields(metadata, { kind: "intention", scope: "global" });
  const intentionTrigger = { type, value: triggerValue };
  const fingerprint = contentHash(JSON.stringify({ ...fieldsForItem, title, intentionTrigger }));
  return { ...fieldsForItem, title, path, etag, fingerprint, content: stringify(metadata), body: title, intentionTrigger };
}

export function replaceIntention(content: string, index: number, metadata: unknown) {
  const document = parseDocument(content);
  const root = document.contents;
  const entries = isMap(root) ? root.get("intentions", true) : root;
  const entry = isSeq(entries) ? entries.items[index] : undefined;
  if (!isMap(entry) || !entry.range) throw new Error("无法定位要编辑的意图条目");
  const [start, end] = entry.range;
  if (entry.flow) return content.slice(0, start) + JSON.stringify(metadata) + content.slice(end);
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const indent = " ".repeat(start - content.lastIndexOf("\n", start - 1) - 1);
  const replacement = stringify(metadata, { lineWidth: 0 }).trimEnd().replaceAll("\n", eol + indent);
  return content.slice(0, start) + replacement + (/\n$/u.test(content.slice(start, end)) ? eol : "") + content.slice(end);
}

export function ineffectiveness(item: MemoryItem, now: string) {
  if (item.status !== "active") return item.status;
  if (item.validFrom !== null && item.validFrom > now) return "notYetEffective";
  if (item.validUntil !== null && item.validUntil <= now) return "expired";
  return undefined;
}
