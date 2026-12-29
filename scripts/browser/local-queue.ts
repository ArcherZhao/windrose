import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export default function localQueue() {
  // Agent sandboxes can use different temporary directories for the same user.
  const cache = join(homedir(), ".cache", "windrose");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  return acquireBrowserRun(join(cache, "playwright.sqlite"));
}

// A SQLite writer lock spans build, tests and cleanup. The OS releases it even
// on SIGKILL. Keep the file in place so every checkout locks the same inode.
async function acquireBrowserRun(path: string) {
  const db = new DatabaseSync(path, { timeout: 0 });
  let waiting = false;
  try {
    while (true) {
      try {
        db.exec("BEGIN IMMEDIATE");
        return () => db.close();
      } catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
        if (!waiting) console.error("Windrose: waiting for another local Playwright run to finish…");
        waiting = true;
        await delay(500);
      }
    }
  } catch (error) {
    db.close();
    throw error;
  }
}
