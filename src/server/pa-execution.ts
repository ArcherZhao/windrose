import { createHash } from "node:crypto";
import { toolLaunchIdentity } from "../tools/adapter.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { inspectDirectoryBinding, readDirectoryVolume } from "../tools/directory-binding.ts";
import { isAllowedDispatchMode, type DispatchSettings } from "../tools/session-settings.ts";
import type { SessionWorkspaceBinding } from "../tools/tool-workspace.ts";
import { projectDirectoryBinding, type RegisteredProject } from "./project-management.ts";
import type { Tool } from "./service-config.ts";

export const paExecutionChanged = "PA 执行授权已变化或无法核验，请重新预览。";
export const paContinuationUnverified = "原会话的本机历史或身份已变化，请核对最新一轮后重新预览。";
export const paContinuationRewound = "工具已报告会话回退，请从原任务核对最新一轮后再续聊。";

export type PaContinuation = {
  taskId: string;
  assignmentId: string;
  resultId: string;
  sessionId: string;
  sessionScope: string;
  historyVersion: string;
};

type SnapshotInput = {
  workstationUuid: string;
  project: RegisteredProject;
  tool: Tool;
  settings?: DispatchSettings;
  strictReadOnly?: boolean;
  approvalEnabled: boolean;
  allowPersistentToolApprovals?: boolean;
  continuation?: PaContinuation;
};

export type PaExecutionSnapshot = {
  workstationUuid: string;
  targetKind: "project" | "assistant";
  targetId: string;
  toolId: string;
  toolFingerprint: string;
  protocol: 1 | 2 | "auto";
  mode: string;
  modeSource: "explicit" | "default";
  modelId: string | null;
  reasoningEffort: string | null;
  approvalEnabled: boolean;
  allowPersistentToolApprovals: boolean;
  strictReadOnly: boolean;
  readOnly: boolean;
  workspace: SessionWorkspaceBinding;
  continuation?: PaContinuation;
};

export function createPaExecutionSnapshot(input: SnapshotInput): PaExecutionSnapshot {
  const { workstationUuid, project, tool, settings, strictReadOnly, approvalEnabled, allowPersistentToolApprovals } = input;
  const mode = settings?.sessionOptions?.mode ?? tool.defaultMode;
  if (!mode || !isAllowedDispatchMode(mode, tool.id, approvalEnabled)) {
    throw new ToolFailure("PA 无法核实有效权限模式，请明确选择受支持的权限模式。");
  }
  // ACP exposes permission mode labels but no verifiable whole-tool sandbox
  // guarantee (including external connectors). Treat even read-only mode as
  // potentially writing until a tool and version have verified enforcement.
  if (strictReadOnly) throw new ToolFailure("尚无已验证的严格只读执行能力。请手动选择合适的执行工具。");
  const primary = projectDirectoryBinding(project.cwd);
  if (!primary || (project.directoryIdentity && primary.identity !== project.directoryIdentity) ||
      (project.source === "managed" && project.volumeUuid && inspectDirectoryBinding(
        { cwd: project.cwd, identity: project.directoryIdentity!, volumeUuid: project.volumeUuid },
        { ...primary, volumeUuid: readDirectoryVolume(primary.cwd, process.platform) }, process.platform) !== "match")) {
    throw new ToolFailure(paExecutionChanged);
  }
  const additional = (project.additionalDirectories ?? []).map(path => {
    const binding = projectDirectoryBinding(path);
    if (!binding) throw new ToolFailure(paExecutionChanged);
    return binding;
  });
  if (project.additionalDirectoryBindings && (project.additionalDirectoryBindings.length !== additional.length ||
      project.additionalDirectoryBindings.some((previous, index) => {
        const current = additional[index]!;
        const state = inspectDirectoryBinding(previous, {
          ...current, volumeUuid: readDirectoryVolume(current.cwd, process.platform),
        }, process.platform);
        return previous.cwd !== current.cwd || (state !== "match" && state !== "recover");
      }))) {
    throw new ToolFailure(paExecutionChanged);
  }
  const toolFingerprint = createHash("sha256").update(JSON.stringify([
    toolLaunchIdentity(tool), tool.defaultMode ?? null, tool.acpVersion ?? "auto",
    [...(tool.privateEnvKeys ?? [])].sort(),
    settings?.modelId ?? null, settings?.reasoningEffort ?? null, settings?.expectedSessionModelId ?? null,
    Object.entries(settings?.sessionOptions ?? {}).sort(), Boolean(settings?.composerSettings),
  ])).digest("hex");
  return {
    workstationUuid, targetKind: project.kind ?? "project", targetId: project.id, toolId: tool.id,
    toolFingerprint, protocol: tool.acpVersion ?? "auto", mode,
    modeSource: settings?.sessionOptions?.mode ? "explicit" : "default",
    modelId: settings?.modelId ?? null, reasoningEffort: settings?.reasoningEffort ?? null,
    approvalEnabled, allowPersistentToolApprovals: Boolean(allowPersistentToolApprovals),
    strictReadOnly: Boolean(strictReadOnly), readOnly: false, workspace: { primary, additional },
    ...(input.continuation ? { continuation: input.continuation } : {}),
  };
}

export function assertPaExecutionSnapshot(snapshot: PaExecutionSnapshot, input: SnapshotInput) {
  if (JSON.stringify(snapshot) !== JSON.stringify(createPaExecutionSnapshot(input))) {
    throw new ToolFailure(paExecutionChanged);
  }
}

export function assertPaSessionWorkspace(snapshot: PaExecutionSnapshot, additional: readonly string[], cwd: string) {
  if (snapshot.workspace.primary.cwd !== cwd ||
    JSON.stringify(snapshot.workspace.additional.map(binding => binding.cwd)) !== JSON.stringify(additional)) {
    throw new ToolFailure(paExecutionChanged);
  }
}

export function assertPaSessionMode(snapshot: PaExecutionSnapshot, mode: string | undefined) {
  if (mode !== snapshot.mode) throw new ToolFailure(paExecutionChanged);
}
