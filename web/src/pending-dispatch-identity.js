import { projectDraftKey } from "./dispatch-targets.js";
import { externalHandoffDigestInput } from "../../src/handoff.ts";
import { forkTargetKey, sameDraftInstruction } from "./composer-draft.js";
import { dispatchPath } from "./memory-client.js";
import { canRestoreCommand } from "./pending-commands.js";

const dispatchRoute = /^\/api\/tasks(?:\/([^/]+)\/assignments(?:\/(excerpt|material|fork|recent))?)?$/;

async function sha256(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function dispatchMaterialDigest(value) {
  if (value.kind === "external") return sha256(new TextEncoder().encode(JSON.stringify(externalHandoffDigestInput(value))));
  const { text, candidateIds, includeTests, inherit, reuseFromAssignmentId } = value;
  const material = [text, candidateIds, includeTests === true, inherit === true, reuseFromAssignmentId];
  return sha256(new TextEncoder().encode(JSON.stringify(material)));
}

export function externalRequestDigest(path, workstationUuid, input) {
  const { clientSubmittedAt, ...business } = input;
  return sha256(new TextEncoder().encode(JSON.stringify(externalHandoffDigestInput([path, workstationUuid, business]))));
}

export async function dispatchImageDigest(file) {
  return sha256(await file.arrayBuffer());
}

function sameMaterial(command, input, materialDigest) {
  const original = command.input.material;
  const current = input.material;
  if (!original || !current) return !original && !current;
  const originalDigest = command.dispatchIdentity?.materialDigest;
  if (originalDigest && materialDigest) return originalDigest === materialDigest;

  // Older records can omit private material text entirely. Still compare the known selection.
  return (command.materialTextMissing ? Boolean(current.text) : original.text === current.text) &&
    (original.includeTests === true) === (current.includeTests === true) &&
    (original.inherit === true) === (current.inherit === true) &&
    original.reuseFromAssignmentId === current.reuseFromAssignmentId &&
    original.candidateIds?.length === current.candidateIds?.length &&
    (!original.candidateIds || original.candidateIds.every((id, index) => id === current.candidateIds[index]));
}

function sessionFor(input, dispatchIdentity, assignments) {
  const knownSession = dispatchIdentity?.sessionId || input.sessionId;
  if (knownSession) return knownSession;
  const sourceId = input.forkFromAssignmentId ?? input.resumeFromAssignmentId;
  if (!sourceId) return undefined;
  const source = assignments.find(item => item.assignmentId === sourceId && item.toolId === input.toolId);
  if (!input.forkFromAssignmentId) return source?.sessionId;
  return source?.forkStatus === "created" ? source.forkTargetSessionId : undefined;
}

export function matchesDispatchContent(command, candidate, assignments = []) {
  const { input, draftKey, path, hasImage, imageDraftId, dispatchIdentity } = candidate;
  if (!input?.instruction || !command.input) return false;
  const route = dispatchRoute.exec(dispatchPath(command));
  if (!route) return false;
  const [, taskId, mode] = route;
  const original = command.input;
  const originalKey = command.draft?.key ?? (taskId ? JSON.stringify(["task", taskId]) : projectDraftKey(original.projectId, command.workstationUuid, original.kind === "assistant"));
  if (originalKey !== draftKey || (!taskId && (original.kind === "assistant") !== (input.kind === "assistant")) || original.toolId !== input.toolId || !sameDraftInstruction(original, input) ||
      Boolean(original.imageId) !== Boolean(hasImage)) return false;
  if (hasImage && (!imageDraftId || command.draft?.imageDraftId !== imageDraftId) &&
      command.dispatchIdentity?.imageDigest && dispatchIdentity?.imageDigest &&
      command.dispatchIdentity.imageDigest !== dispatchIdentity.imageDigest) return false;
  if (original.sourceResultId !== input.sourceResultId ||
      original.sourceRange?.start !== input.sourceRange?.start || original.sourceRange?.end !== input.sourceRange?.end ||
      !sameMaterial(command, input, dispatchIdentity?.materialDigest)) return false;
  if (original.sourceResultId) return true;

  // A different target task is a different fork, even from the same point.
  if (forkTargetKey(original.target) !== forkTargetKey(input.target)) return false;
  const originalSession = sessionFor(original, command.dispatchIdentity, assignments);
  const currentSession = sessionFor(input, dispatchIdentity, assignments);
  if (originalSession && currentSession) return originalSession === currentSession;
  if (original.forkFromAssignmentId || input.forkFromAssignmentId) {
    return original.forkFromAssignmentId === input.forkFromAssignmentId && original.cursorId === input.cursorId;
  }
  const originalResumes = Boolean(originalSession || original.resumeFromAssignmentId || mode === "recent");
  const currentResumes = Boolean(currentSession || input.resumeFromAssignmentId || dispatchPath({ path, input }).endsWith("/recent"));
  // Source assignments may be outside the loaded window. A continuation with unresolved identity can still target the same session.
  return originalResumes === currentResumes;
}

export function matchesPendingDispatch(command, candidate, assignments) {
  const { workstationUuid } = candidate;
  if (command.receiptMissing !== true || canRestoreCommand(command) ||
      (command.workstationUuid && workstationUuid && command.workstationUuid !== workstationUuid)) return false;
  // Removing or changing attribution must not bypass protection for the same unresolved execution.
  return matchesDispatchContent(command, candidate, assignments);
}
