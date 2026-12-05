import { evidenceAssignmentRef } from "./markdown-store.ts";
import { matchingProjectMetadata } from "./project-key.ts";
import type { MemoryTask, ProjectIdentity, TaskWorkingState } from "./types.ts";

export type ProjectedTaskWorkingState = TaskWorkingState & { projectIdentities: Record<string, ProjectIdentity> };

export function projectTaskWorkingState(source: MemoryTask, workstationUuid: string): ProjectedTaskWorkingState {
  const state: ProjectedTaskWorkingState = {
    ...source.task, reportedDelivery: [], failedAttempts: [], interruptedAttempts: [], pendingVerification: [],
    lastAssignmentId: source.assignments.at(-1)?.assignmentId ?? null,
    updatedAt: source.task.createdAt,
    projectIdentities: Object.create(null),
  };
  for (const assignment of source.assignments) {
    const { assignmentId, toolId, deliveryEvidence, failureStage, resolution, error, instruction } = assignment;
    const evidenceRef = evidenceAssignmentRef(assignment.sourceWorkstationUuid ?? workstationUuid,
      source.task.taskId, assignmentId);
    const observation = { assignmentId, toolId, evidenceRef };
    const recordedAt = assignment.finishedAt ?? assignment.startedAt ?? source.task.createdAt;
    state.updatedAt = [state.updatedAt, recordedAt].sort().at(-1)!;
    if (assignment.cancelledAt !== null) continue;
    if (assignment.projectIdentity && (deliveryEvidence || ["failed", "interrupted", "needs_check"].includes(assignment.state))) {
      state.projectIdentities[assignmentId] = assignment.projectIdentity;
    }
    if (deliveryEvidence) state.reportedDelivery.push({ ...observation, ...deliveryEvidence, recordedAt });
    if (assignment.state === "failed") state.failedAttempts.push({ ...observation, summary: instruction, error, failureStage });
    if (assignment.state === "interrupted") state.interruptedAttempts.push({ ...observation, summary: instruction, error, resolution });
    if (assignment.state === "needs_check") state.pendingVerification.push({ ...observation, summary: instruction, error });
  }
  return state;
}

export function visibleTaskWorkingState({ projectIdentities, ...state }: ProjectedTaskWorkingState, identity?: ProjectIdentity) {
  if (!identity) return state;
  const belongs = ({ assignmentId }: { assignmentId: string }) => {
    const proof = projectIdentities[assignmentId];
    return proof?.key === identity.key && matchingProjectMetadata(JSON.stringify(proof.metadata), identity.metadata);
  };
  return { ...state, reportedDelivery: state.reportedDelivery.filter(belongs), failedAttempts: state.failedAttempts.filter(belongs),
    interruptedAttempts: state.interruptedAttempts.filter(belongs), pendingVerification: state.pendingVerification.filter(belongs) };
}

export function renderTaskWorkingState(state: TaskWorkingState) {
  const blocks: string[] = [];
  if (state.reportedDelivery.length) blocks.push("工具报告的近期变更与测试（可能截断）",
    ...state.reportedDelivery.slice(-4).map(report => [
      `${report.toolId} · ${report.evidenceRef}${report.truncated ? " · 报告已截断" : ""}`,
      report.files.join(", "),
      ...report.tests.map(test => `${test.label} · ${test.status === "completed" ? "已完成" : "失败"}` +
        (test.exitCode === undefined ? "（无退出码）" : ` · 退出码 ${test.exitCode}`)),
    ].filter(Boolean).join("\n")));
  for (const [title, attempts] of [
    ["已确认失败", state.failedAttempts],
    ["已启动后中断", state.interruptedAttempts],
    ["状态待核对，切勿假定已停止或失败", state.pendingVerification],
  ] as const) {
    if (attempts.length) blocks.push(title, ...attempts.slice(-4).map(attempt => [
      `${attempt.toolId} · ${attempt.evidenceRef}`, attempt.summary.slice(0, 500), attempt.error?.slice(0, 500),
    ].filter(Boolean).join("\n")));
  }
  return blocks.join("\n\n");
}
