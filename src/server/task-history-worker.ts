import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";
import { searchHistory, type HistoryQuery } from "./task-history.ts";

const db = new DatabaseSync(workerData, { readOnly: true, timeout: 50 });
const port = parentPort!;
port.on("message", (query: HistoryQuery) => {
  try {
    port.postMessage(searchHistory(db, query));
  } catch {
    port.postMessage(null);
  }
});
