export const instructionPartsMediaType = "application/vnd.windrose.instruction-parts+json";
export const composerSettingsMediaType = "application/vnd.windrose.composer-settings+json";
export const instructionPartLimit = 129;
export const projectFileReferenceLimit = 32;

export type InstructionPart = { type: "text"; text: string } | { type: "project_file"; path: string };
export type FileReferenceBinding = { workstationUuid: string; projectId: string; directoryToken: string };

export function sameFileReferenceBinding(left?: FileReferenceBinding, right?: FileReferenceBinding) {
  return left === right || Boolean(left && right && left.workstationUuid === right.workstationUuid &&
    left.projectId === right.projectId && left.directoryToken === right.directoryToken);
}

export function projectInstruction(parts: readonly InstructionPart[]) {
  return parts.map(part => part.type === "text" ? part.text : part.path).join("");
}

export function projectFilePaths(parts: readonly InstructionPart[] = []) {
  return [...new Set(parts.flatMap(part => part.type === "project_file" ? [part.path] : []))];
}
