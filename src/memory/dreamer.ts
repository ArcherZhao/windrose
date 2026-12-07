import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import type { DreamConfig, DreamEvidence } from "./dreamer-runner.ts";
import { requestDream } from "./dreamer-runner.ts";
import { splitMemoryMarkdown } from "./markdown-store.ts";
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
type DraftProposal = Omit<DreamProposal, "expectedTargetEtag"> & { requestId: string };
type Batch = { schemaVersion: 2 | 3; through: number; proposals: DraftProposal[]; manual: boolean };

function upgradeBatch(batch: Batch): Batch {
  return {
    ...batch,
    schemaVersion: 3,
    proposals: batch.proposals.map(proposal => {
      const { metadata, body } = splitMemoryMarkdown(proposal.content);
      if (!("paths" in metadata)) return proposal;
      // Version 2 saved model hints without retaining proof of their source.
      delete metadata.paths;
      return { ...proposal, requestId: randomUUID(), content: `---\n${stringify(metadata)}---\n${body}` };
    }),
  };
}

const kinds = new Set(["decision", "pitfall", "fact", "preference"]);
const evidenceRef = /^wr:\/\/[a-f0-9-]+\/(?:result\/[a-z0-9-]+#chars=\d+-\d+|task\/[a-z0-9-]+\/assignment\/[a-z0-9-]+)$/i;
const projectKey = /^(?:shared~[a-z0-9._-]{1,64}|git~[a-z0-9._-]+~[a-f0-9]{12}|local~[a-f0-9-]+~[a-f0-9]{16})$/;
const controlChars = /[\u0000-\u001f\u007f]/u;
const uriScheme = /^[a-z][a-z\d+.-]*:/iu;
const evidenceLimit = 24;
export const dreamRetryInterval = 60_000;
const maxHintPaths = 8;
const maxHintEntities = 8;
const maxHintTags = 10;

function sanitizePaths(value: unknown, evidencePaths?: ReadonlySet<string>): string[] {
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

function proposals(value: unknown, evidence: DreamSourceEvidence[], workstationUuid: string): DraftProposal[] {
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
    const proposalId = `dream-${id.slice(0, 32)}`;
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

export class Dreamer {
  private readonly abort = new AbortController();
  private readonly db: DatabaseSync;
  private readonly config: DreamConfig;
  private readonly workstationUuid: string;
  private readonly isIdle: () => boolean;
  private readonly evidence: (after: number) => DreamSourceEvidence[];
  private readonly publish: (proposal: DraftProposal) => void;
  private readonly onError: (error: unknown) => void;
  private readonly request: typeof requestDream;
  private readonly review?: (signal: AbortSignal) => Promise<void>;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private idleSince?: number;
  private nextAttempt = 0;

  constructor(options: {
    db: DatabaseSync; config: DreamConfig; workstationUuid: string;
    isIdle: () => boolean; evidence: (after: number) => DreamSourceEvidence[];
    publish: (proposal: DraftProposal) => void; onError: (error: unknown) => void; request?: typeof requestDream;
    review?: (signal: AbortSignal) => Promise<void>;
  }) {
    this.db = options.db;
    this.config = options.config;
    this.workstationUuid = options.workstationUuid;
    this.isIdle = options.isIdle;
    this.evidence = options.evidence;
    this.publish = options.publish;
    this.onError = options.onError;
    this.request = options.request ?? requestDream;
    this.review = options.review;
  }

  private state() {
    return this.db.prepare(`SELECT through_revision AS through, requested,
      last_run_at AS lastRunAt, batch FROM memory_dream_state WHERE singleton = 1`).get() as {
      through: number; requested: number; lastRunAt: string | null; batch: string | null;
    };
  }

  overview() {
    return { enabled: this.config.enabled, running: Boolean(this.running),
      lastRunAt: this.state().lastRunAt };
  }

  start() {
    if (!this.config.enabled || this.timer) return;
    this.timer = setInterval(() => this.wake(), 1_000).unref();
    this.wake();
  }

  requestRun() {
    this.db.prepare("UPDATE memory_dream_state SET requested = requested + 1 WHERE singleton = 1").run();
  }

  noteDispatchActivity() {
    this.idleSince = undefined;
  }

  private hasBeenIdle(now: number) {
    return this.idleSince !== undefined && now - this.idleSince >= this.config.idleMinutes * 60_000;
  }

  wake() {
    if (this.abort.signal.aborted || !this.config.enabled) return;
    try {
      const now = Date.now();
      this.idleSince = this.isIdle() ? this.idleSince ?? now : undefined;
      if (this.running || now < this.nextAttempt) return;
      const persisted = this.state();
      if (!persisted.batch && !persisted.requested && !this.hasBeenIdle(now)) return;
      const reportError = (error: unknown) => {
        if (!this.abort.signal.aborted) this.onError(error);
      };
      // A failed extraction stays queued while already published proposals can still be reviewed.
      this.running = this.run(persisted).catch(reportError).finally(() => {
        this.nextAttempt = Date.now() + dreamRetryInterval;
      }).then(async () => {
        if (this.review && this.hasBeenIdle(Date.now()) && this.isIdle()) {
          this.abort.signal.throwIfAborted();
          await this.review(this.abort.signal);
        }
      }).catch(reportError).finally(() => {
        this.running = undefined;
      });
    } catch (error) {
      this.nextAttempt = Date.now() + dreamRetryInterval;
      this.onError(error);
    }
  }

  private async run(state: ReturnType<Dreamer["state"]>) {
    // Old proposal batches used the project's current origin rather than a frozen delivery identity.
    let batch: Batch | undefined = state.batch ? JSON.parse(state.batch) : undefined;
    if (batch?.schemaVersion === 2) {
      batch = upgradeBatch(batch);
      this.db.prepare("UPDATE memory_dream_state SET batch = ? WHERE singleton = 1").run(JSON.stringify(batch));
    } else if (batch?.schemaVersion !== 3) {
      const evidence = this.evidence(state.through).filter(row => Number.isSafeInteger(row.revision) &&
        row.revision > state.through).sort((left, right) => left.revision - right.revision).slice(0, evidenceLimit);
      const eligible = evidence.filter(row => row.projectKey && evidenceRef.test(row.ref))
        .map(({ files, ...row }) => {
          const safeFiles = sanitizePaths(files);
          return { ...row, text: row.text.slice(0, 4_000), ...(safeFiles.length ? { files: safeFiles } : {}) };
        });
      const response = eligible.length ? await this.request(this.config,
        eligible.map(({ projectName: _projectName, ...row }) => row), this.abort.signal) : { proposals: [] };
      this.abort.signal.throwIfAborted();
      batch = {
        schemaVersion: 3,
        through: evidence.at(-1)?.revision ?? state.through,
        proposals: proposals(response, eligible, this.workstationUuid),
        manual: state.requested > 0,
      };
      this.db.prepare("UPDATE memory_dream_state SET batch = ? WHERE singleton = 1").run(JSON.stringify(batch));
    }
    for (const proposal of batch.proposals) this.publish(proposal);
    this.db.prepare(`UPDATE memory_dream_state SET through_revision = ?, requested = MAX(requested - ?, 0), batch = NULL,
      last_run_at = ? WHERE singleton = 1`).run(batch.through, Number(batch.manual), new Date().toISOString());
  }

  async close() {
    clearInterval(this.timer);
    this.abort.abort();
    await this.running;
  }
}
