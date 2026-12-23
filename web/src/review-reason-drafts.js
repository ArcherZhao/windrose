import { createDraftStore } from "./draft-store.js";

export const verdictDraftKey = ({ assignmentId, verdict }) => JSON.stringify([assignmentId, verdict]);

export function newerVerdict(current, candidate) {
  return !current || Date.parse(candidate?.updatedAt) > Date.parse(current.updatedAt) ? candidate : current;
}

// An open editor identifies the decision. Only actual input sets its note.
// Labels are not editable here, so take them from the latest matching verdict.
export function reviewReasonInput(edit, saved) {
  const current = saved?.verdict === edit.verdict ? saved : undefined;
  return { verdict: edit.verdict, reasonTags: current?.reasonTags ?? [], note: edit.note ?? current?.note ?? "" };
}

// The command may outlive its card. Keep draft identity in this task's memory only.
// Every edit replaces the draft object, even if the user types the same text again.
export function createReviewReasonDrafts(taskId) {
  const store = createDraftStore();
  const pending = new Map();
  const confirmed = createDraftStore();
  let assignments;

  const observedVerdict = assignmentId => assignments?.get(assignmentId)?.item.verdict;

  function close(reviewId, edit) {
    const current = store.get(reviewId);
    const key = verdictDraftKey(edit);
    if (current?.drafts.get(key) !== edit) return;
    const drafts = new Map(current.drafts);
    drafts.delete(key);
    if (drafts.size) store.current.set(reviewId, { active: current.active === key ? null : current.active, drafts });
    else store.current.delete(reviewId);
  }

  return {
    ...store,
    close,
    observeAssignments(index) {
      assignments = index;
      // Only retain verdicts for which this task has received a mutation receipt.
      for (const [id, saved] of confirmed.current) confirmed.current.set(id, newerVerdict(saved, observedVerdict(id)));
    },
    subscribeVerdict: confirmed.subscribeKey,
    getVerdict: confirmed.get,
    verdictFor(target) {
      const observed = newerVerdict(target.verdict, observedVerdict(target.assignmentId));
      return newerVerdict(confirmed.get(target.assignmentId), observed);
    },
    track(command, reviewId, edit) {
      const { reasonOnly, verdict } = command.input;
      if (!edit || (!reasonOnly && verdict === edit.verdict)) return;
      pending.set(command.key, { reviewId, edit, reasonOnly, verdict });
    },
    retainPending(commands) {
      if (!pending.size) return;
      const keys = new Set(commands.map(command => command.key));
      for (const key of pending.keys()) if (!keys.has(key)) pending.delete(key);
    },
    settle(key, receipt) {
      if (receipt.taskId === taskId && typeof receipt.assignmentId === "string" &&
          Number.isFinite(Date.parse(receipt.updatedAt))) {
        const saved = newerVerdict(confirmed.get(receipt.assignmentId), receipt);
        confirmed.current.set(receipt.assignmentId, newerVerdict(saved, observedVerdict(receipt.assignmentId)));
      }
      const attempt = pending.get(key);
      if (!attempt) return;
      pending.delete(key);
      const { reviewId, edit, reasonOnly, verdict } = attempt;
      if (receipt.taskId !== taskId || receipt.assignmentId !== edit.assignmentId || receipt.verdict !== verdict ||
          (receipt.reviewAssignmentId && receipt.reviewAssignmentId !== reviewId)) return;
      if (reasonOnly) {
        close(reviewId, edit);
        return;
      }
      // A verdict change hides the old editor but keeps its draft for a switch back.
      const current = store.get(reviewId);
      if (current?.drafts.get(current.active) === edit) store.current.set(reviewId, { ...current, active: null });
    },
  };
}
