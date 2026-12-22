import { uuidPattern } from "./approval-link.js";

const lookupTimeout = 15_000;
const peerConfirmationTimeout = 1_000;

async function readApprovalOverviews(relays, matchesApproval, deadline, signal) {
  const controller = new AbortController();
  const probeSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const snapshots = new Map();
  const lookupDeadline = Math.min(deadline, performance.now() + lookupTimeout);
  let timer;
  let confirming = false;
  let finishWaiting;
  const finished = new Promise(resolve => { finishWaiting = resolve; });
  function waitUntil(at) {
    clearTimeout(timer);
    const remaining = at - performance.now();
    if (remaining <= 0) finishWaiting();
    else timer = setTimeout(() => waitUntil(at), Math.ceil(remaining));
  }
  waitUntil(lookupDeadline);
  signal?.addEventListener("abort", finishWaiting, { once: true });
  try {
    const requests = relays.map(async entry => {
      try {
        const overview = await entry.request("/api/overview", { signal: probeSignal });
        if (probeSignal.aborted) return;
        snapshots.set(entry, overview);
        if (!confirming && matchesApproval(overview)) {
          confirming = true;
          // Keep a short window for detecting duplicate UUIDs. Other unreachable
          // machines should not consume the remaining approval time.
          const now = performance.now();
          waitUntil(Math.min(now + peerConfirmationTimeout, now + (deadline - now) / 4, lookupDeadline));
        }
      } catch {
        // Unreachable machines may still have a UUID recorded in the overview.
      }
    });
    await Promise.race([Promise.all(requests), finished]);
    signal?.throwIfAborted();
    return snapshots;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", finishWaiting);
    controller.abort();
  }
}

// Only the authenticated portal submits a decision. A local reminder has a locator,
// never a decision ID. Resolve it from the same live request on the bound workstation.
export async function resolveApprovalTarget({
  workstation, workstationUuid, taskId, assignmentId, requestId, locator, expiresAt, deadline = Infinity,
  selectableWorkstations = [], observedWorkstationUuids = new Map(), signal,
}) {
  signal?.throwIfAborted();
  if (performance.now() >= deadline) throw new Error("审批请求已到期。");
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
  const matchingRequests = overview => (Array.isArray(overview?.pendingApprovals) ? overview.pendingApprovals : [])
    .filter(item => item.taskId === taskId && item.assignmentId === assignmentId &&
      item.locator === locator && item.expiresAt === expiresAt);
  const matchesApproval = overview => {
    if (overview?.workstationUuid !== workstationUuid) return false;
    const requests = matchingRequests(overview);
    return requests.length === 1 && uuidPattern.test(requests[0].requestId);
  };
  const snapshots = await readApprovalOverviews(relays, matchesApproval, deadline, signal);
  const bindingKey = entry => JSON.stringify([
    entry.workstation.homePath, entry.workstation.targetBinding, entry.workstation.shareOrigin,
  ]);
  for (const [entry, overview] of snapshots) {
    if (uuidPattern.test(overview?.workstationUuid)) {
      observedWorkstationUuids.set(bindingKey(entry), overview.workstationUuid);
    }
  }
  if (performance.now() >= deadline) throw new Error("审批请求已到期。");
  const matches = relays.filter(entry => {
    const observedUuid = observedWorkstationUuids.get(bindingKey(entry));
    return (observedUuid ?? entry.overviewWorkstationUuid) === workstationUuid;
  });
  if (matches.length !== 1) throw new Error("无法确认唯一的远端工作机，请检查连接。");
  const match = matches[0];
  const overview = snapshots.get(match);
  const requests = overview?.workstationUuid === workstationUuid ? matchingRequests(overview) : [];
  if (requests.length !== 1 || !uuidPattern.test(requests[0].requestId)) {
    throw new Error("未找到匹配的待审批请求，请刷新后重试。");
  }
  return href(match.workstation, requests[0].requestId);
}
