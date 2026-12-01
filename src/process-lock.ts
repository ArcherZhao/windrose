import { DatabaseSync } from "node:sqlite";

export function acquireProcessLock(filename: string, busyMessage: string): () => void {
  // Keep the lock transaction on a separate file so it never blocks normal database writes.
  // The OS releases the SQLite lock if the process exits. Leave the file in place.
  const lock = new DatabaseSync(filename);
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    const sqlite = error as { code?: string; errcode?: number } | null;
    if (sqlite?.code === "ERR_SQLITE_ERROR" && sqlite.errcode !== undefined && (sqlite.errcode & 0xff) === 5) {
      throw new Error(busyMessage, { cause: error });
    }
    throw error;
  }
  return () => lock.close();
}
