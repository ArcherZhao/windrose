import { setTimeout as delay } from "node:timers/promises";

export function isBusy(error: unknown) {
  const sqlite = error as { code?: string; errcode?: number } | null;
  return sqlite?.code === "ERR_SQLITE_ERROR" && sqlite.errcode !== undefined &&
    (sqlite.errcode & 0xff) === 5;
}

export async function retryBusy<T>(action: () => T): Promise<T> {
  const backoffs = [50, 150, 300];
  for (const backoff of backoffs) {
    try { return action(); } catch (error) { if (!isBusy(error)) throw error; }
    await delay(backoff);
  }
  return action();
}
