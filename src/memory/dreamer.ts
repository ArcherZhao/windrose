import type { TasteHooks } from "./trajectory-types.ts";
import { runTasteWindow, type TasteConfig } from "./trajectory-progress.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { stringify } from "yaml";
import { DreamingInputRejected, isDreamingConfigurationError, requestDream } from "./dreamer-runner.ts";
import { splitMemoryMarkdown } from "./markdown-store.ts";
import { dreamRetryInterval, evidenceRef, proposals, sanitizePaths, type DreamSourceEvidence, type DraftProposal } from "./dream-proposal.ts";
export { dreamRetryInterval, type DreamProposal, type DreamSourceEvidence } from "./dream-proposal.ts";

const evidenceLimit = 24;
const deliveryRejectionLimit = 3;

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

export class Dreamer {
  private readonly abort = new AbortController();
  private readonly db: DatabaseSync;
  private readonly config: TasteConfig;
  private readonly taste?: TasteHooks;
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
  private pausedReason?: string;
  private deliveryRejections = 0;

  constructor(options: {
    db: DatabaseSync; config: TasteConfig; taste?: TasteHooks; workstationUuid: string;
    isIdle: () => boolean; evidence: (after: number) => DreamSourceEvidence[];
    publish: (proposal: DraftProposal) => void; onError: (error: unknown) => void; request?: typeof requestDream;
    review?: (signal: AbortSignal) => Promise<void>;
  }) {
    this.db = options.db;
    this.config = options.config;
    this.taste = options.taste;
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
      ...(this.pausedReason ? { pausedReason: this.pausedReason } : {}),
      deliveryPaused: this.deliveryRejections >= deliveryRejectionLimit,
      lastRunAt: this.state().lastRunAt };
  }

  start() {
    if (!this.config.enabled || this.timer) return;
    this.timer = setInterval(() => this.wake(), 1_000).unref();
    this.wake();
  }

  requestRun(): string | undefined {
    if (this.pausedReason) return this.pausedReason;
    this.deliveryRejections = 0;
    this.db.prepare("UPDATE memory_dream_state SET requested = requested + 1 WHERE singleton = 1").run();
  }

  noteDispatchActivity() {
    this.idleSince = undefined;
  }

  private hasBeenIdle(now: number) {
    return this.idleSince !== undefined && now - this.idleSince >= this.config.idleMinutes * 60_000;
  }

  wake() {
    if (this.abort.signal.aborted || !this.config.enabled || this.pausedReason) return;
    try {
      const now = Date.now();
      this.idleSince = this.isIdle() ? this.idleSince ?? now : undefined;
      if (this.running || now < this.nextAttempt) return;
      const persisted = this.state();
      if (!persisted.batch && !persisted.requested && !this.hasBeenIdle(now)) return;
      const reportError = (error: unknown) => {
        if (this.abort.signal.aborted) return;
        if (isDreamingConfigurationError(error)) {
          this.pausedReason = "Dreaming 模型配置错误，请检查配置并重启工作机。";
        }
        this.onError(error);
      };
      // A failed extraction stays queued while already published proposals can still be reviewed.
      const delivery = this.deliveryRejections >= deliveryRejectionLimit ? Promise.resolve() : this.run(persisted);
      this.running = delivery.catch(error => {
        // A rejected input does not invalidate the provider for other tasks.
        if (error instanceof DreamingInputRejected) this.deliveryRejections++;
        reportError(error);
      }).finally(() => {
        this.nextAttempt = Date.now() + dreamRetryInterval;
      }).then(async () => {
        if (!this.pausedReason && this.review && this.hasBeenIdle(Date.now()) && this.isIdle()) {
          this.abort.signal.throwIfAborted();
          await this.review(this.abort.signal);
        }
      }).catch(reportError).then(async () => {
        if (!this.pausedReason && this.taste && this.config.trajectoryTasteEnabled && this.hasBeenIdle(Date.now()) && this.isIdle()) {
          this.abort.signal.throwIfAborted();
          const taste = this.taste;
          await runTasteWindow(this.db, this.config, this.workstationUuid, {
            ...taste, writable: () => this.hasBeenIdle(Date.now()) && this.isIdle() && taste.writable(),
          }, this.abort.signal);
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
      this.deliveryRejections = 0;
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
