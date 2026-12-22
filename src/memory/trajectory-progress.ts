import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { sameMemoryProjectIdentity } from "../server/store.ts";
import { allowsReviewProject, type DreamingConfig } from "./config.ts";
import { isDreamingConfigurationError, type DreamConfig } from "./dreamer-runner.ts";
import { dreamRetryInterval } from "./dream-proposal.ts";
import { createTasteEvidenceValidator, extractTaste } from "./trajectory-taste.ts";
import { tasteScanLimit, type TasteHooks, type TasteTask } from "./trajectory-types.ts";

export type TasteConfig = DreamConfig & Partial<Pick<DreamingConfig,
  "reviewProjectIds" | "trajectoryTasteEnabled" | "trajectorySettleMinutes">>;
type Batch = Pick<Awaited<ReturnType<typeof extractTaste>>, "through" | "more" | "proposals"> &
  Pick<TasteTask, "project" | "projectId"> & {
  workstationUuid: string; waitingFor?: string;
};
type Progress = {
  task_id: string; processed_revision: number; last_processed_assignment_rowid: number;
  status: string; batch: string | null; batch_revision: number | null; attempts: number;
  next_retry_at: number | null; attempt_revision: number | null;
};

function ready(row: Progress, revision: number) {
  if (row.status === "failed") return revision > (row.attempt_revision ?? -1);
  return (row.next_retry_at ?? 0) <= Date.now();
}

function selectPendingBatch(db: DatabaseSync, ids: string[]) {
  // Frozen batches can be finished even if a newer conversation is not settled yet.
  const pending = db.prepare(`SELECT p.*, coalesce(v.revision,0) AS revision
    FROM memory_dream_trajectories p LEFT JOIN task_revisions v ON v.task_id=p.task_id
    WHERE p.batch IS NOT NULL AND (? = 1 OR json_extract(p.batch, '$.projectId') IN (SELECT value FROM json_each(?)))
      AND CASE WHEN p.status = 'failed' THEN
        CASE WHEN json_extract(p.batch, '$.waitingFor') IS NOT NULL THEN
          EXISTS (SELECT 1 FROM command_receipts
            WHERE actor='owner' AND request_id=json_extract(p.batch, '$.waitingFor'))
        ELSE coalesce(v.revision,0) > coalesce(p.attempt_revision,-1) END
      ELSE coalesce(p.next_retry_at,0) <= ? END
    ORDER BY p.updated_at LIMIT 1`).get(Number(ids.includes("*")), JSON.stringify(ids), Date.now()) as unknown as
      (Progress & {revision: number}) | undefined;
  if (!pending) return;
  const batch = JSON.parse(pending.batch!) as Batch;
  return { taskId: pending.task_id, projectId: batch.projectId, revision: pending.revision, row: pending, batch };
}

type SelectedWindow = { taskId: string; projectId: string; revision: number; row?: Progress; batch?: Batch };

export async function runTasteWindow(db: DatabaseSync, config: TasteConfig, workstationUuid: string,
  source: TasteHooks, signal: AbortSignal) {
  const ids = config.reviewProjectIds ?? [];
  if (!config.enabled || !config.trajectoryTasteEnabled || !ids.length || signal.aborted || !source.writable()) return;
  const cutoff = new Date(Date.now() - (config.trajectorySettleMinutes ?? 30) * 60_000).toISOString();
  const pending = selectPendingBatch(db, ids);
  if (pending) {
    await processWindow(db, config, workstationUuid, source, signal, pending);
    return;
  }
  const find = db.prepare("SELECT * FROM memory_dream_trajectories WHERE task_id=?");
  let scanned = 0;
  for (const candidate of source.candidates(cutoff, ids)) {
    if (signal.aborted || !config.enabled || !config.trajectoryTasteEnabled || !source.writable()) return;
    if (!allowsReviewProject(config.reviewProjectIds, candidate.projectId)) continue;
    const row = find.get(candidate.taskId) as unknown as Progress | undefined;
    if (row && (row.batch || row.processed_revision >= candidate.revision || !ready(row, candidate.revision))) continue;
    if (scanned++ >= tasteScanLimit) return;
    // Local skips are cheap. Stop for this wake as soon as one model request was made.
    if (await processWindow(db, config, workstationUuid, source, signal, { ...candidate, row })) return;
    await setImmediate();
  }
}

async function processWindow(db: DatabaseSync, config: TasteConfig, workstationUuid: string,
  source: TasteHooks, signal: AbortSignal, selected: SelectedWindow) {
  const { taskId, projectId, revision, row } = selected;
  let batch = selected.batch;
  let called = false;
  const frozen = row?.batch_revision ?? revision;
  const after = row?.last_processed_assignment_rowid ?? 0;
  const attempts = row && row.status !== "failed" && row.attempt_revision === revision ? row.attempts : 0;
  const now = () => new Date().toISOString();
  db.prepare(`INSERT INTO memory_dream_trajectories(task_id,status,attempt_revision,attempts,updated_at)
    VALUES (?,'pending',?,?,?) ON CONFLICT(task_id) DO UPDATE SET
    attempt_revision=excluded.attempt_revision,attempts=excluded.attempts,status='pending',
    next_retry_at=NULL,updated_at=excluded.updated_at`).run(taskId, revision, attempts, now());

  function finish(through: number, more: boolean, status: "extracted" | "skipped") {
    db.prepare(`UPDATE memory_dream_trajectories SET processed_revision=?, last_processed_assignment_rowid=?,
      status=?, batch=NULL, batch_revision=NULL, attempts=0, next_retry_at=NULL, updated_at=? WHERE task_id=?`)
      .run(more ? row?.processed_revision ?? -1 : frozen, through, more ? "pending" : status, now(), taskId);
    return called;
  }
  function saveBatch(value: Batch) {
    db.prepare(`UPDATE memory_dream_trajectories SET batch=?,batch_revision=?,updated_at=? WHERE task_id=?`)
      .run(JSON.stringify(value), frozen, now(), taskId);
  }
  function fail(waiting = false) {
    const failed = waiting || attempts + 1 >= 3;
    db.prepare(`UPDATE memory_dream_trajectories SET status=?, attempts=?, next_retry_at=?,updated_at=? WHERE task_id=?`)
      .run(failed ? "failed" : "pending", attempts + 1, failed ? null : Date.now() + dreamRetryInterval, now(), taskId);
  }
  try {
    if (!batch) {
      const task = source.read(taskId);
      if (!task || task.projectId !== projectId || task.taskId !== taskId) return finish(after, false, "skipped");
      if (task.revision !== revision) return;
      if (!task.turns.some(turn => turn.rowid > after)) return finish(after, false, "skipped");
      const result = await extractTaste(task, after, config, workstationUuid, signal);
      called = result.called === true;
      signal.throwIfAborted();
      if (!result.proposals.length) return finish(result.through, result.more, "skipped");
      batch = { through: result.through, more: result.more, proposals: result.proposals,
        project: task.project, projectId, workstationUuid };
      saveBatch(batch);
    }
    if (!config.enabled || !config.trajectoryTasteEnabled ||
        !allowsReviewProject(config.reviewProjectIds, projectId) || !source.writable()) return called;
    const current = source.read(taskId);
    if (!current || current.taskId !== taskId || current.projectId !== projectId ||
        batch.workstationUuid !== workstationUuid || !sameMemoryProjectIdentity(batch.project, current.project)) {
      return finish(batch.through, false, "skipped");
    }
    delete batch.waitingFor;
    const validate = createTasteEvidenceValidator(current);
    const cleanup = source.beginBatch?.();
    let published = false;
    try {
      for (const draft of batch.proposals) {
        if (!validate(draft)) continue;
        const outcome = source.publish(draft, current.project);
        if (outcome === "review") {
          batch.waitingFor = draft.requestId;
          saveBatch(batch);
          fail(true);
          return called;
        }
        if (outcome === "done") published = true;
      }
    } finally {
      if (cleanup) cleanup();
    }
    return finish(batch.through, batch.more, published ? "extracted" : "skipped");
  } catch (error) {
    if (!signal.aborted && !isDreamingConfigurationError(error)) fail();
    throw error;
  }
}
