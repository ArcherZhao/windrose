import assert from "node:assert/strict";
import { test } from "node:test";
import { Store } from "./store.ts";

test("最近任务按最后一条消息排序，执行中按发送时间，已取消的排队不计入", () => {
  const store = new Store(":memory:");
  try {
    const time = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
    const task = (id: string, minute: number) => store.db
      .prepare("INSERT INTO tasks (id, project_id, objective, created_at) VALUES (?, 'p', ?, ?)").run(id, id, time(minute));
    const round = (id: string, taskId: string, state: string,
      { submitted, started, finished, cancelled }: Record<string, number | undefined>) => {
      const at = (minute?: number) => minute === undefined ? null : time(minute);
      store.db.prepare(`INSERT INTO assignments (id, task_id, tool_id, instruction, state, client_submitted_at, started_at, cancelled_at)
        VALUES (?, ?, 'tool', 'x', ?, ?, ?, ?)`).run(id, taskId, state, at(submitted), at(started), at(cancelled));
      if (finished !== undefined) {
        store.db.prepare("INSERT INTO assignment_metrics (assignment_id, finished_at) VALUES (?, ?)").run(id, time(finished));
      }
    };
    task("replied", 1);
    round("replied-1", "replied", "succeeded", { submitted: 1, started: 1, finished: 40 });
    task("running", 2);
    round("running-1", "running", "running", { submitted: 30, started: 45 });
    task("no-send-time", 2);
    round("no-send-time-1", "no-send-time", "running", { started: 35 });
    task("queued", 3);
    round("queued-1", "queued", "succeeded", { submitted: 3, started: 3, finished: 4 });
    round("queued-2", "queued", "queued", { submitted: 50 });
    task("cancelled", 5);
    round("cancelled-1", "cancelled", "succeeded", { submitted: 5, started: 5, finished: 6 });
    round("cancelled-2", "cancelled", "interrupted", { submitted: 60, cancelled: 61 });
    task("empty", 20);
    assert.deepEqual(store.recentTasks().map(entry => entry.taskId), ["queued", "replied", "no-send-time", "running", "empty", "cancelled"]);
  } finally {
    store.close();
  }
});
