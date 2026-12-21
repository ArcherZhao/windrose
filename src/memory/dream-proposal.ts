import { randomUUID } from "node:crypto";
import { stringify } from "yaml";
import type { DreamEvidence } from "./dreamer-runner.ts";
import { bytesHash } from "./write-intent.ts";

export type DreamProposal = {
  proposalId: string;
  projectName?: string;
  sourceWorkstationUuid: string;
  path: string;
  content: string;
  evidenceRefs: string[];
  expectedTargetEtag: string | null;
  createdAt: string;
};
export type DreamSourceEvidence = DreamEvidence & { projectName?: string };
export type DraftProposal = Omit<DreamProposal, "expectedTargetEtag"> & { requestId: string };

const kinds = new Set(["decision", "pitfall", "fact", "preference"]);
export const evidenceRef = /^wr:\/\/[a-f0-9-]+\/(?:result\/[a-z0-9-]+#chars=\d+-\d+|task\/[a-z0-9-]+\/assignment\/[a-z0-9-]+)$/i;
const projectKey = /^(?:shared~[a-z0-9._-]{1,64}|git~[a-z0-9._-]+~[a-f0-9]{12}|local~[a-f0-9-]+~[a-f0-9]{16})$/;
const controlChars = /[\u0000-\u001f\u007f]/u;
const uriScheme = /^[a-z][a-z\d+.-]*:/iu;
export const dreamRetryInterval = 60_000;
const maxHintPaths = 8;
const maxHintEntities = 8;
const maxHintTags = 10;

export function sanitizePaths(value: unknown, evidencePaths?: ReadonlySet<string>): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: string[] = [];
  for (const entry of value) {
    if (output.length >= maxHintPaths) break;
    if (typeof entry !== "string") continue;
    const cleaned = entry.trim().replace(/^\.\//u, "");
    if (!cleaned || cleaned.length > 240 || controlChars.test(cleaned) || cleaned.includes("\\") ||
      cleaned.startsWith("/") || uriScheme.test(cleaned)) continue;
    const segments = cleaned.split("/");
    if (segments.some(segment => !segment || segment === "." || segment === "..")) continue;
    if (seen.has(cleaned) || (evidencePaths && !evidencePaths.has(cleaned))) continue;
    seen.add(cleaned);
    output.push(cleaned);
  }
  return output;
}

function sanitizeKeywords(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: string[] = [];
  for (const entry of value) {
    if (output.length >= limit) break;
    if (typeof entry !== "string" || controlChars.test(entry)) continue;
    const cleaned = entry.trim().replace(/\s+/gu, " ");
    if ([...cleaned].length < 2 || cleaned.length > 64) continue;
    const folded = cleaned.toLowerCase();
    if (seen.has(folded)) continue;
    seen.add(folded);
    output.push(cleaned);
  }
  return output;
}

export function proposals(value: unknown, evidence: DreamSourceEvidence[], workstationUuid: string,
  prefix: "dream" | "dream-taste" = "dream"): DraftProposal[] {
  if (!value || typeof value !== "object" || !("proposals" in value) || !Array.isArray(value.proposals)) {
    throw new Error("Dreaming 模型响应缺少 proposals");
  }
  const allowed = new Map(evidence.filter(item => evidenceRef.test(item.ref)).map(item => [item.ref, item]));
  const seen = new Set<string>();
  const createdAt = new Date().toISOString();
  const output: DraftProposal[] = [];
  for (const item of value.proposals.slice(0, 4)) {
    if (!item || typeof item !== "object" || !kinds.has(item.kind) ||
      typeof item.projectKey !== "string" || !projectKey.test(item.projectKey) ||
      typeof item.title !== "string" || !item.title.trim() || item.title.length > 160 ||
      /[\r\n]/.test(item.title) || typeof item.body !== "string" || !item.body.trim() ||
      Buffer.byteLength(item.body) > 8 * 1024 || !Array.isArray(item.evidenceRefs) ||
      !item.evidenceRefs.length || item.evidenceRefs.length > 8 ||
      !item.evidenceRefs.every((ref: unknown) => typeof ref === "string" && allowed.get(ref)?.projectKey === item.projectKey)) continue;
    const id = bytesHash(JSON.stringify([workstationUuid, item.projectKey, item.kind, item.title, item.body, item.evidenceRefs]));
    if (seen.has(id)) continue;
    seen.add(id);
    const proposalId = `${prefix}-${id.slice(0, 32)}`;
    const scope = `project:${item.projectKey}`;
    const refs = [...new Set<string>(item.evidenceRefs)];
    const names = new Set(refs.map(ref => allowed.get(ref)?.projectName));
    const [projectName] = names;
    const evidencePaths = new Set(refs.flatMap(ref => allowed.get(ref)?.files ?? []));
    const paths = sanitizePaths((item as Record<string, unknown>).paths, evidencePaths);
    const entities = sanitizeKeywords((item as Record<string, unknown>).entities, maxHintEntities);
    const tags = sanitizeKeywords((item as Record<string, unknown>).tags, maxHintTags);
    const frontmatter = stringify({
      id: proposalId, kind: item.kind, scope, status: "active",
      superseded_by: null, valid_from: createdAt, valid_until: null,
      confidence: 0.7, trust: "tool_output", evidence_refs: refs,
      ...(paths.length ? { paths } : {}),
      ...(entities.length ? { entities } : {}),
      ...(tags.length ? { tags } : {}),
    });
    output.push({
      requestId: randomUUID(), proposalId, sourceWorkstationUuid: workstationUuid, createdAt, evidenceRefs: refs,
      ...(names.size === 1 && projectName ? { projectName } : {}),
      path: `projects/${item.projectKey}/${item.kind === "decision" ? "decisions" : "facts"}/${proposalId}.md`,
      content: `---\n${frontmatter}---\n# ${item.title.trim()}\n\n${item.body.trim()}\n`,
    });
  }
  return output;
}
