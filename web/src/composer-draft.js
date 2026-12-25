import { sameFileReferenceBinding } from "../../src/instruction-parts.ts";

export const instructionLimit = 64000;

export function appendDraftInstruction(draft, incoming) {
  const previous = draft?.instruction ?? "";
  const text = incoming?.instruction ?? "";
  const left = draft?.instructionParts;
  const right = incoming?.instructionParts;
  const fileReferenceBinding = left ? draft.fileReferenceBinding : incoming?.fileReferenceBinding;
  if (!previous || !text) return { instruction: previous || text, instructionParts: left ?? right, fileReferenceBinding };
  const instruction = `${previous}\n\n${text}`;
  if (!left && !right) return { instruction };
  const instructionParts = [];
  for (const part of [...(left ?? [{ type: "text", text: previous }]), { type: "text", text: "\n\n" },
    ...(right ?? [{ type: "text", text }])]) {
    const last = instructionParts.at(-1);
    if (last?.type === "text" && part.type === "text") {
      instructionParts[instructionParts.length - 1] = { type: "text", text: last.text + part.text };
    } else instructionParts.push(part);
  }
  return { instruction, instructionParts, fileReferenceBinding };
}

export function sameDraftInstruction(left, right) {
  return (left?.instruction ?? "") === (right?.instruction ?? "") &&
    JSON.stringify(left?.instructionParts) === JSON.stringify(right?.instructionParts) &&
    sameFileReferenceBinding(left?.fileReferenceBinding, right?.fileReferenceBinding);
}

export function setDraft(drafts, key, changes) {
  const draft = { ...drafts.get(key), ...changes, revision: crypto.randomUUID() };
  delete draft.uploadError;
  if (draft.instruction || draft.image || draft.dispatch) drafts.set(key, draft);
  else drafts.delete(key);
  return draft;
}

// A cursor fork may land in another task: `{ taskId, title? }` or `{ new: true, title? }` in the
// composer, `{ taskId }` or `{ new: { title? } }` on the wire. The title never changes the identity.
export function forkTargetKey(target) {
  return target?.taskId ? `task:${target.taskId}` : target?.new ? "new" : "";
}

export function forkTargetInput(target) {
  if (target?.taskId) return { taskId: target.taskId };
  if (!target?.new) return undefined;
  const title = typeof target.title === "string" ? target.title.trim() : "";
  return { new: title ? { title } : {} };
}

export function forkTargetSource(input) {
  if (typeof input?.taskId === "string" && input.taskId) return { taskId: input.taskId };
  if (input?.new && typeof input.new === "object") return { new: true, title: input.new.title ?? "" };
  return undefined;
}

export function forkPointDraftKey(taskId, source) {
  const target = forkTargetKey(source.target);
  return JSON.stringify(["fork", taskId, source.forkFromAssignmentId, source.cursorId, ...(target ? [target] : [])]);
}
