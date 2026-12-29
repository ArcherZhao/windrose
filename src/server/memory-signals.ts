import type { ConsolidationBatch, MemorySignal } from "../memory/consolidator.ts";
import { userCorrections } from "../memory/trajectory-taste.ts";
import type { ProjectIdentity } from "../memory/types.ts";
import { sameMemoryProjectIdentity, type Store } from "./store.ts";

export const signalBatchSize = 6;
const scanLimit = 200;
const userTextLimit = 2_000;

type SignalProject = { id: string; name: string; identity: ProjectIdentity };

function clip(text: string, limit: number) {
  return text.slice(0, limit).toWellFormed();
}

/**
 * The next project batch for the consolidator. `findProject` returns an active ordinary project, or undefined for the
 * assistant, archived and unknown projects. Their results still advance the cursor.
 */
export function nextMemoryBatch(store: Store, skip: ReadonlySet<string>,
  findProject: (projectId: string) => SignalProject | undefined): ConsolidationBatch | undefined {
  let failure: { error: unknown } | undefined;
  for (const key of store.memoryPendingProjects()) {
    if (skip.has(key)) continue;
    // A project that cannot be checked right now must not hold up the others.
    try { return readBatch(store, key, findProject); } catch (error) { failure ??= { error }; }
  }
  if (failure) throw failure.error;
}

function readBatch(store: Store, projectKey: string, findProject: (projectId: string) => SignalProject | undefined): ConsolidationBatch {
  const cursor = store.memoryCursor(projectKey);
  const { results, verdicts } = store.memorySignals(projectKey, cursor.lastResult, cursor.lastVerdictAt, scanLimit);
  const projects = new Map<string, SignalProject | undefined>();
  const tasks = new Map<string, ReturnType<typeof readTask>>();
  function readTask(taskId: string, project: ProjectIdentity) {
    const turns = store.memoryTaskTurns(taskId, project);
    return { turns: turns.filter(turn => !turn.review), corrections: userCorrections(turns) };
  }
  let project: SignalProject | undefined;
  function eligible(row: typeof results[number]) {
    if (!projects.has(row.projectId)) projects.set(row.projectId, findProject(row.projectId));
    const candidate = projects.get(row.projectId);
    if (!candidate || row.lifecycle === "deleted" || row.state !== "succeeded" ||
        !sameMemoryProjectIdentity({ key: projectKey, metadata: JSON.parse(row.metadata) }, candidate.identity)) return false;
    project ??= candidate;
    return true;
  }
  const signals: MemorySignal[] = [];
  let lastResult = cursor.lastResult;
  let lastVerdictAt = cursor.lastVerdictAt;
  for (const row of results) {
    const usable = eligible(row) && (row.isReview ? row.reviewVerdict === "CONCERNS" || row.reviewVerdict === "BLOCK" : Boolean(row.text));
    if (usable && signals.length === signalBatchSize) break;
    lastResult = row.revision;
    if (!usable) continue;
    const task = row.title ?? clip(row.objective, 80);
    const userTexts: string[] = [];
    if (row.isReview) {
      signals.push({ kind: "review", task, conclusion: row.reviewVerdict!, text: row.text, userTexts });
      continue;
    }
    if (!tasks.has(row.taskId)) tasks.set(row.taskId, readTask(row.taskId, project!.identity));
    const { turns, corrections } = tasks.get(row.taskId)!;
    const position = turns.findIndex(turn => turn.id === row.assignmentId);
    // Turns that ended without a result never appear on their own, so the next delivery carries what the user said in them.
    let start = position;
    while (start > 0 && !turns[start - 1].answered) start--;
    for (const turn of position < 0 ? [] : turns.slice(start, position + 1)) {
      const text = turn.followUp && corrections.get(turn.id);
      if (text) userTexts.push(clip(text, userTextLimit));
    }
    signals.push({ kind: "delivery", task, goal: clip(row.objective, 1_000), text: row.text, userTexts });
  }
  // Verdicts have their own time cursor, so they wait until every result is consumed. Reading them alongside newer
  // results could move that cursor past an earlier verdict on one of those results.
  if (!results.length) {
    for (const row of verdicts) {
      if (signals.length === signalBatchSize) break;
      lastVerdictAt = row.verdictAt!;
      if (!eligible(row)) continue;
      signals.push({ kind: "verdict", task: row.title ?? clip(row.objective, 80), text: clip(row.text, 600),
        userTexts: row.note ? [clip(row.note, userTextLimit)] : [],
        verdict: { value: row.verdict!, tags: JSON.parse(row.reasonTags ?? "[]") as string[] } });
    }
  }
  return { projectKey, project: project?.identity, projectName: project?.name, signals,
    advance: () => store.advanceMemoryCursor(projectKey, lastResult, lastVerdictAt) };
}
