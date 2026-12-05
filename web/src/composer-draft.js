export const instructionLimit = 64000;

export function setDraft(drafts, key, changes) {
  const draft = { ...drafts.get(key), ...changes, revision: crypto.randomUUID() };
  delete draft.uploadError;
  if (draft.instruction || draft.image || draft.dispatch || draft.autoReview) drafts.set(key, draft);
  else drafts.delete(key);
  return draft;
}
