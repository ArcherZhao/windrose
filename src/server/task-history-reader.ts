import { Worker } from "node:worker_threads";
import type { HistoryPage, HistoryQuery } from "./task-history.ts";

export class HistoryReader {
  private thread?: Worker;
  private closed = false;
  private pending?: { resolve: (page: HistoryPage) => void; reject: (error: Error) => void };
  private readonly path: string;

  constructor(path: string) { this.path = path; }

  search(query: HistoryQuery) {
    if (this.closed) throw new Error("历史检索线程已关闭");
    if (this.pending) return;
    const thread = this.thread ?? this.open();
    return new Promise<HistoryPage>((resolve, reject) => {
      this.pending = { resolve, reject };
      try {
        thread.postMessage(query);
      } catch (error) {
        this.pending = undefined;
        reject(error);
      }
    });
  }

  private open() {
    const thread = new Worker(new URL("./task-history-worker.ts", import.meta.url), { workerData: this.path });
    this.thread = thread;
    const failed = () => {
      if (this.thread !== thread) return;
      this.thread = undefined;
      this.pending?.reject(new Error("历史检索线程已退出"));
      this.pending = undefined;
    };
    thread.on("message", (page: HistoryPage | null) => {
      if (this.thread !== thread) return;
      const current = this.pending;
      this.pending = undefined;
      if (page) current?.resolve(page);
      else current?.reject(new Error("历史检索读取失败"));
    });
    thread.once("error", failed);
    thread.once("exit", failed);
    return thread;
  }

  async close() {
    this.closed = true;
    await this.thread?.terminate();
  }
}
