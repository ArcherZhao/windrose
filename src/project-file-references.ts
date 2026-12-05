import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { instructionPartLimit, projectFilePaths, projectFileReferenceLimit, projectInstruction, sameFileReferenceBinding, type FileReferenceBinding,
  type InstructionPart } from "./instruction-parts.ts";
import { identifyProjectDirectory } from "./tools/working-directory.ts";

export type FileReferenceInput = { instructionParts: InstructionPart[]; fileReferenceBinding: FileReferenceBinding };

const ignoredNames = new Set([".git", ".hg", ".svn", "node_modules", "dist", "build", "coverage", ".next", ".venv"]);
const invalidNameCharacters = /[\\\u0000-\u001f\u007f]/u;

export class ProjectFileReferenceError extends Error {}
export class FileReferenceBindingChanged extends ProjectFileReferenceError {
  constructor() {
    super("文件引用所属的工作机或项目目录已变更，请重新选择文件");
  }
}

export function browsableProjectFileName(name: string) {
  return Boolean(name) && name !== "." && name !== ".." && !ignoredNames.has(name.toLowerCase()) &&
    !invalidNameCharacters.test(name) && name.isWellFormed();
}

export function isProjectFileReferencePath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 && !/^[a-z]:/iu.test(value) &&
    (process.platform !== "win32" || !value.includes(":")) && value.split("/").every(browsableProjectFileName);
}

export function readInstructionParts(instruction: string, value: unknown) {
  if (value === undefined) return { instruction, instructionParts: undefined };
  if (!Array.isArray(value) || value.length > instructionPartLimit) throw new ProjectFileReferenceError("指令片段无效或数量过多");
  const parts: InstructionPart[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 2) {
      throw new ProjectFileReferenceError("无效的指令片段");
    }
    if (item.type === "text" && typeof item.text === "string") {
      if (!item.text) continue;
      const previous = parts.at(-1);
      if (previous?.type === "text") previous.text += item.text;
      else parts.push({ type: "text", text: item.text });
    } else if (item.type === "project_file" && isProjectFileReferencePath(item.path)) {
      parts.push({ type: "project_file", path: item.path });
    } else {
      throw new ProjectFileReferenceError("无效的指令片段或项目文件路径");
    }
  }
  const paths = projectFilePaths(parts);
  if (paths.length > projectFileReferenceLimit) {
    throw new ProjectFileReferenceError(`每条指令最多引用 ${projectFileReferenceLimit} 个项目文件`);
  }
  for (const part of parts) if (part.type === "text") part.text = part.text.replace(/\r\n?/gu, "\n");
  const projection = projectInstruction(parts);
  if (projection !== instruction.replace(/\r\n?/gu, "\n")) {
    throw new ProjectFileReferenceError("指令内容与指令片段不一致");
  }
  return paths.length ? { instruction: projection, instructionParts: parts } : { instruction, instructionParts: undefined };
}

export function identifyFileReferenceDirectory(cwd: string, workstationUuid: string, projectId: string) {
  const directory = identifyProjectDirectory(cwd, { allowFilesystemRoot: true });
  if (!directory) throw new FileReferenceBindingChanged();
  const directoryToken = createHash("sha256").update(JSON.stringify([
    "windrose-file-reference-directory-v1", workstationUuid, projectId, directory.cwd, directory.identity,
    directory.directoryGeneration ?? null,
  ])).digest("hex");
  return { root: directory.cwd, fileReferenceBinding: { workstationUuid, projectId, directoryToken } };
}

export function resolveProjectFileReferences(cwd: string, { instructionParts, fileReferenceBinding }: FileReferenceInput,
  sessionRoot?: string) {
  const { workstationUuid, projectId } = fileReferenceBinding;
  const verify = () => {
    const directory = identifyFileReferenceDirectory(cwd, workstationUuid, projectId);
    if (!sameFileReferenceBinding(directory.fileReferenceBinding, fileReferenceBinding) ||
        (sessionRoot !== undefined && directory.root !== sessionRoot)) throw new FileReferenceBindingChanged();
    return directory.root;
  };
  const root = verify();
  const files = projectFilePaths(instructionParts).map(path => {
    if (!isProjectFileReferencePath(path)) throw new ProjectFileReferenceError("无效的项目文件路径");
    const absolutePath = join(root, ...path.split("/"));
    try {
      if (lstatSync(absolutePath).isFile() && realpathSync.native(absolutePath) === absolutePath) return { path, absolutePath };
    } catch { /* Report the project-relative path without exposing filesystem diagnostics. */ }
    throw new ProjectFileReferenceError(`项目文件 ${JSON.stringify(path)} 不可用，请重新选择`);
  });
  verify();
  return files;
}
