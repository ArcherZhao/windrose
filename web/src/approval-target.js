import { uuidPattern } from "./approval-link.js";

// Only the authenticated portal submits a decision. A local reminder has a locator,
// never a decision ID. Resolve it from the same live request on the bound workstation.
export async function resolveApprovalTarget({
  workstation, workstationUuid, taskId, assignmentId, requestId, locator, expiresAt, selectableWorkstations = [], signal,
}) {
  signal?.throwIfAborted();
  if (![workstationUuid, taskId, assignmentId].every(id => uuidPattern.test(id))) {
    throw new Error("无法确认审批所属工作机或派发。");
  }
  const relays = selectableWorkstations.filter(entry => entry.workstation.targetBinding && entry.workstation.shareOrigin);
  if (!relays.length) throw new Error("请先连接这台工作机的远程工作台。");
  const href = (target, id) => target.shareTaskLink(taskId, `assignment-${assignmentId}`, target.shareOrigin, id, workstationUuid);
  if (workstation.targetBinding) {
    const bound = relays.some(({ workstation: target }) => target.instanceId === workstation.instanceId &&
      target.targetBinding === workstation.targetBinding && target.shareOrigin === workstation.shareOrigin);
    if (!bound) throw new Error("工作机绑定已变化，请重新打开工作台。");
    if (!uuidPattern.test(requestId)) throw new Error("未找到原审批请求。");
    return href(workstation, requestId);
  }

  if (workstation.instanceId || !uuidPattern.test(locator)) throw new Error("无法定位原审批，请刷新任务页。");
  const snapshots = await Promise.all(relays.map(async entry => {
    try {
      const overview = await entry.request("/api/overview", { signal });
      if (overview.workstationUuid === workstationUuid) return { target: entry.workstation, overview };
    } catch {
      // An offline workstation should not block another workstation's approval.
    }
  }));
  signal?.throwIfAborted();
  const matches = snapshots.filter(Boolean);
  if (matches.length !== 1) throw new Error("无法确认唯一的远端工作机，请检查连接。");
  const { target, overview } = matches[0];
  const pending = Array.isArray(overview.pendingApprovals) ? overview.pendingApprovals : [];
  const requests = pending.filter(item => item.taskId === taskId && item.assignmentId === assignmentId &&
    item.locator === locator && item.expiresAt === expiresAt);
  if (requests.length !== 1 || !uuidPattern.test(requests[0].requestId)) {
    throw new Error("未找到匹配的待审批请求，请刷新后重试。");
  }
  return href(target, requests[0].requestId);
}
