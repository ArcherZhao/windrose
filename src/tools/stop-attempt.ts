import { stopAttributedProcess, stopGraceMs, type ManagedProcess } from "./managed-execution.ts";

// One bounded cleanup round. Every identity receives its own graceful-exit window.
export function createStopAttempt() {
  const deadlines = new Map<string, number | null>();

  return {
    async advance(target: ManagedProcess, expectedGroup?: number): Promise<{ attempted: boolean; nextAt?: number }> {
      if (target.blockingOnly || !target.started || !target.boot) return { attempted: false };
      const key = JSON.stringify([target.pid, target.started, target.boot]);
      const nextAt = deadlines.get(key);
      if (nextAt === null) return { attempted: false };
      if (nextAt === undefined) {
        if (!await stopAttributedProcess(target, "SIGTERM", expectedGroup)) {
          deadlines.set(key, null);
          return { attempted: true };
        }
        const upgradeAt = performance.now() + stopGraceMs;
        deadlines.set(key, upgradeAt);
        return { attempted: true, nextAt: upgradeAt };
      }
      if (performance.now() < nextAt) return { attempted: false, nextAt };
      deadlines.set(key, null);
      await stopAttributedProcess(target, "SIGKILL", expectedGroup);
      return { attempted: true };
    },
  };
}
