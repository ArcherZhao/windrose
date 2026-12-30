import { setTimeout as sleep } from "node:timers/promises";
import { assessExecution, checkKnownExecution, managedProcesses, stopGraceMs, stopCleanupBudgetMs,
  type ManagedProcess, type ManagedSnapshot } from "../tools/managed-execution.ts";
import { createStopAttempt } from "../tools/stop-attempt.ts";
import { RequestError } from "./request-error.ts";
import { retryBusy } from "./sqlite-retry.ts";
import type { CheckedExecution, Store } from "./store.ts";

const pollMs = 2000;
const cannotConfirm = "工作机暂无法确认旧执行已停止，可以取回派发草稿";
const cannotLocate = "工作机无法验证旧进程归属，可以取回派发草稿";

export function createExecutionRecovery(store: Store, onChange: (taskId: string) => void, isClosing: () => boolean,
  scanProcesses = managedProcesses) {
  let running: Promise<void> | undefined;
  let wakeRequested = false;
  let immediate = false;
  let nextScan = 0;
  let retryDelay = pollMs;
  const previousAbsent = new Set<string>();
  const unsaved = new Map<string, { token: string | null; processes: readonly ManagedProcess[] }>();
  let confirmationQueue = Promise.resolve();
  let confirming = 0;

  async function persistObservation(execution: CheckedExecution, processes: readonly ManagedProcess[]) {
    const { assignmentId, executionToken } = execution;
    unsaved.set(assignmentId, { token: executionToken, processes });
    try {
      await retryBusy(() => store.replaceExecutionProcesses(assignmentId, executionToken, "needs_check", processes));
      execution.observedProcesses = processes;
      unsaved.delete(assignmentId);
    } catch (error) {
      previousAbsent.delete(assignmentId);
      throw error;
    }
  }

  async function flushObservation(execution: CheckedExecution) {
    const pending = unsaved.get(execution.assignmentId);
    if (pending && pending.token === execution.executionToken) await persistObservation(execution, pending.processes);
  }

  async function inspectExecution(execution: CheckedExecution, snapshot: ManagedSnapshot) {
    const inspection = assessExecution(execution, snapshot);
    if (inspection.observationsChanged) {
      await persistObservation(execution, inspection.observedProcesses);
    }
    return inspection;
  }

  function scan(executions: CheckedExecution[], deadline?: number) {
    const until = deadline ?? performance.now() + 1500;
    const remaining = until - performance.now();
    if (remaining <= 0) return Promise.resolve(undefined);
    return scanProcesses(executions.flatMap(execution => execution.executionToken ? [execution.executionToken] : []), executions,
      AbortSignal.timeout(Math.max(1, Math.floor(remaining))), until)
      .catch(() => undefined);
  }

  function savedStopTargets(execution: CheckedExecution): ManagedProcess[] {
    return [...(execution.observedProcesses ?? []), ...(execution.rootIdentity ? [execution.rootIdentity] : [])]
      .filter(process => !process.blockingOnly && process.started && process.boot);
  }

  async function sweep() {
    let remaining = store.checkedExecutions();
    const count = remaining.length;
    const pendingIds = new Set(remaining.map(execution => execution.assignmentId));
    for (const id of previousAbsent) if (!pendingIds.has(id)) previousAbsent.delete(id);
    for (const id of unsaved.keys()) {
      if (!pendingIds.has(id) && !store.checkedExecutions(id).length) unsaved.delete(id);
    }
    if (!count) {
      retryDelay = pollMs;
      nextScan = 0;
      return;
    }
    const deadline = performance.now() + stopCleanupBudgetMs;
    const inspections = new Map<string, ReturnType<typeof assessExecution>>();
    const attempted = new Set<string>();
    const attempt = createStopAttempt();
    const ready: CheckedExecution[] = [];
    for (const execution of remaining) {
      try { await flushObservation(execution); ready.push(execution); }
      catch { /* Retry unsaved evidence before the next inspection. */ }
    }
    remaining = ready;

    async function inspect(until = deadline) {
      if (!remaining.length || performance.now() >= until) return;
      const snapshot = await scan(remaining, until);
      inspections.clear();
      const unfinished: CheckedExecution[] = [];
      for (const execution of remaining) {
        const { assignmentId } = execution;
        let inspection: ReturnType<typeof assessExecution> | undefined;
        try { inspection = snapshot && await inspectExecution(execution, snapshot); }
        catch { continue; }
        if (isClosing()) continue;
        if (inspection) inspections.set(assignmentId, inspection);
        if (inspection?.presence !== "absent") {
          previousAbsent.delete(assignmentId);
          unfinished.push(execution);
          continue;
        }
        if (previousAbsent.has(assignmentId)) {
          previousAbsent.delete(assignmentId);
          // One failed settlement must not drop the rest of this batch's evidence; confirm again.
          try {
            if (store.finishRecoveredExecution(execution)) onChange(execution.taskId);
            continue;
          } catch {
            unfinished.push(execution);
            continue;
          }
        }
        previousAbsent.add(assignmentId);
        unfinished.push(execution);
      }
      remaining = unfinished;
    }

    async function advanceStops() {
      let nextAt: number | undefined;
      let signalled = false;
      for (const execution of remaining) {
        if (isClosing() || performance.now() >= deadline) break;
        if (!execution.stopRequested || previousAbsent.has(execution.assignmentId)) continue;
        // The stored identities remain safe to recheck even if the global inventory fails.
        const targets = inspections.get(execution.assignmentId)?.stopTargets ?? savedStopTargets(execution);
        for (const target of targets) {
          if (isClosing() || performance.now() >= deadline) break;
          const result = await attempt.advance(target);
          if (result.attempted) {
            attempted.add(execution.assignmentId);
            signalled = true;
          }
          if (result.nextAt !== undefined) nextAt = Math.min(nextAt ?? Infinity, result.nextAt);
        }
      }
      return { nextAt, signalled };
    }

    const stopRequested = remaining.some(execution => execution.stopRequested && savedStopTargets(execution).length);
    // Discover live descendants before terminating their parent. A stalled listing
    // has a short budget, after which previously verified targets can be signalled.
    await inspect(Math.min(deadline, stopRequested ? performance.now() + stopGraceMs : deadline));
    while (remaining.length && !isClosing() && performance.now() < deadline) {
      const { nextAt, signalled } = await advanceStops();
      if (nextAt !== undefined) {
        if (nextAt > deadline) break;
        await inspect(nextAt);
        await sleep(Math.max(0, nextAt - performance.now()));
      } else if (signalled || remaining.some(execution => previousAbsent.has(execution.assignmentId))) {
        const pause = signalled ? 100 : stopGraceMs;
        if (performance.now() + pause >= deadline) break;
        await sleep(pause);
        await inspect();
      } else break;
    }
    if (isClosing()) return;
    for (const execution of remaining) {
      if (!execution.stopRequested || previousAbsent.has(execution.assignmentId)) continue;
      const reason = attempted.has(execution.assignmentId) ? cannotConfirm : cannotLocate;
      if (store.reportCheckedExecutionError(execution.assignmentId, reason)) onChange(execution.taskId);
    }
    const awaitingNaturalExit = remaining.every(execution =>
      !execution.stopRequested && inspections.get(execution.assignmentId)?.presence === "running");
    if (!remaining.length || remaining.length < count || previousAbsent.size || awaitingNaturalExit) retryDelay = pollMs;
    nextScan = Date.now() + retryDelay;
    retryDelay = Math.min(retryDelay * 2, 10_000);
  }

  function wake(force = false) {
    if (isClosing()) return;
    wakeRequested = true;
    immediate ||= force;
    if (running || confirming) return;
    running = Promise.resolve().then(async () => {
      while (wakeRequested && !confirming && !isClosing()) {
        wakeRequested = false;
        const forced = immediate;
        immediate = false;
        if (forced) retryDelay = pollMs;
        if (forced || Date.now() >= nextScan) await sweep();
      }
    }).finally(() => { running = undefined; });
    void running.catch(() => { previousAbsent.clear(); });
  }

  /** `keepRunning`: the operator releases the session and lets a delivered turn's background processes run on. */
  function confirmStopped<T>(execution: CheckedExecution, settle: () => T, keepRunning = false): Promise<T> {
    confirming++;
    const result = confirmationQueue.then(async () => {
      await running?.catch(() => undefined);
      if (isClosing()) throw new RequestError(409, "工作机正在关闭");
      const current = store.checkedExecutions(execution.assignmentId)[0];
      if (!current || current.executionToken !== execution.executionToken) throw new RequestError(409, "旧执行状态已变化，请刷新后重试");
      if (keepRunning && store.isPaOriginated(execution.assignmentId)) {
        throw new RequestError(409, "PA 派发须确认后台实际停止后才能释放会话");
      }
      previousAbsent.delete(execution.assignmentId);
      await flushObservation(current);
      if (keepRunning) return settle();
      const snapshot = await scan([current]);
      const inspection = snapshot && await inspectExecution(current, snapshot);
      if (isClosing()) throw new RequestError(409, "工作机正在关闭");
      if (inspection?.confirmedAlive || inspection?.presence === "running" || await checkKnownExecution(current) === "running") {
        throw new RequestError(409, "旧执行仍有可确认的存活进程，请先停止执行");
      }
      // A legacy record has only the tool's PID, which was also its group: a live member of
      // that group is the old execution itself as far as this record can tell.
      if (!current.executionToken && !current.rootIdentity && current.pid !== null && snapshot &&
        legacyGroupAlive(snapshot, current.pid)) {
        throw new RequestError(409, "派发的进程组仍存在，请先停止执行");
      }
      if (isClosing()) throw new RequestError(409, "工作机正在关闭");
      return settle();
    });
    confirmationQueue = result.then(() => undefined, () => undefined);
    return result.finally(() => {
      confirming--;
      wake();
    });
  }

  function legacyGroupAlive(snapshot: ManagedSnapshot, group: number) {
    for (const row of snapshot.processes?.values() ?? []) {
      if (row.group === group && !row.zombie && !snapshot.exited?.has(row.pid)) return true;
    }
    for (const item of snapshot.identities.values()) if (item.group === group) return true;
    return false;
  }

  const waitForIdle = () => Promise.all([running?.catch(() => undefined), confirmationQueue]);

  async function close() {
    await waitForIdle();
    // A normal shutdown must not discard evidence from a failed write or a scan
    // that completed while closing. Keep the database open until it is saved.
    const failures: unknown[] = [];
    for (const id of unsaved.keys()) {
      const execution = store.checkedExecutions(id)[0];
      if (!execution) continue;
      try { await flushObservation(execution); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, "关闭工作机前无法保存旧执行核对证据");
  }

  return { wake, confirmStopped, waitForIdle, close };
}
