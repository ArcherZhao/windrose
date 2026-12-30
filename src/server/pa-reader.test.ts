import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { closePaTaskReader, readPaTask } from "./pa-reader.ts";
import { Store } from "./store.ts";

function fixture(t: TestContext, file = false) {
  const root = file ? mkdtempSync(join(tmpdir(), "windrose-pa-reader-")) : undefined;
  const store = new Store(root ? join(root, "test.sqlite") : ":memory:", false);
  t.after(async () => {
    await closePaTaskReader(store);
    store.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });
  const db = store.memoryWriteDatabase();
  function task(id: string, lifecycle = "active", title = "任务", created = "2026-12-28T00:00:00.000Z") {
    db.prepare(`INSERT INTO tasks (id,project_id,objective,title,created_at,lifecycle)
      VALUES (?,'p',?,?,?,?)`).run(id, title, title, created, lifecycle);
  }
  function turn(taskId: string, id: string, tool = "codex", submitted = "2026-12-30T01:02:03.000Z", move = false) {
    db.prepare(`INSERT INTO assignments (id,task_id,tool_id,instruction,state,error,client_submitted_at,settlement_kind)
      VALUES (?,?,?,'给任务增加测试','failed','本轮失败',?,?)`).run(id, taskId, tool, submitted, move ? "moved_to_append" : null);
  }
  return { read: (name: string, args: Record<string, unknown> = {}, maxBytes?: number) => readPaTask(store, name, args, maxBytes) as Promise<any>, db, task, turn };
}

test("PA 读取未删除任务，按最近活动排序，裁剪后仍可继续翻页", async t => {
  const f = fixture(t);
  f.task("deleted", "deleted");
  f.turn("deleted", "deleted-turn");
  f.task("archived", "archived", "归档");
  f.turn("archived", "archived-turn", "claude", "2026-12-31T00:00:00.000Z");
  for (let i = 0; i < 30; i++) {
    f.task(`task-${i}`, "active", "📝".repeat(160));
    f.turn(`task-${i}`, `turn-${i}`);
  }
  const page = await f.read("listTasks", { limit: 30 });
  assert.equal(page.total, 31);
  assert.equal(page.items[0].taskId, "archived");
  assert.ok(page.items.length < 30);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16 * 1024);
  assert.equal(page.nextCursor, page.items.at(-1).cursor);
  const ids = new Set(page.items.map((row: any) => row.taskId));
  let cursor = page.nextCursor;
  while (cursor) {
    const next = await f.read("listTasks", { cursor });
    assert.equal(next.total, 31);
    for (const row of next.items) {
      assert.ok(!ids.has(row.taskId));
      ids.add(row.taskId);
    }
    cursor = next.nextCursor;
  }
  assert.equal(ids.size, 31);
  assert.deepEqual((await f.read("listTasks", { tool: "claude" })).items.map((row: any) => row.taskId), ["archived"]);
  await assert.rejects(f.read("readTask", { taskId: "deleted" }), /删除/);
});

test("PA 统计分别按任务创建和派发提交分日，排除已删除任务及转追加轮次", async t => {
  const f = fixture(t);
  f.task("existing", "archived");
  f.turn("existing", "old", "claude");
  f.turn("existing", "move", "codex", undefined, true);
  f.task("deleted", "deleted");
  f.turn("deleted", "deleted-turn");
  assert.deepEqual({ ...await f.read("taskStats") }, { taskCount: 1, dispatchCount: 1 });
  const day = (value: string) => f.db.prepare("SELECT date(?,'localtime') AS day").get(value)?.day;
  const byDate = await f.read("taskStats", { groupBy: "date", limit: 1 });
  assert.deepEqual(byDate.items.map(({ key, taskCount, dispatchCount }: any) => [key, taskCount, dispatchCount]), [
    [day("2026-12-28T00:00:00.000Z"), 1, 0],
  ]);
  const next = await f.read("taskStats", { groupBy: "date", cursor: byDate.nextCursor });
  assert.deepEqual(next.items.map(({ key, taskCount, dispatchCount }: any) => [key, taskCount, dispatchCount]), [
    [day("2026-12-30T01:02:03.000Z"), 0, 1],
  ]);
  assert.deepEqual({ ...await f.read("taskStats", { tool: "codex" }) }, { taskCount: 0, dispatchCount: 0 });
});

test("PA 搜索线程可搜索不同生命周期和正文，分页能跨生命周期", async t => {
  const f = fixture(t, true);
  f.task("active", "active", "一个任务", "2026-12-29T00:00:00.000Z");
  f.turn("active", "active-turn");
  f.db.prepare("INSERT INTO results VALUES ('active-result','active-turn','测试构建完成')").run();
  f.task("archived", "archived", "归档测试");
  f.turn("archived", "archived-turn");
  f.task("deleted", "deleted", "删除测试");
  f.turn("deleted", "deleted-turn");
  const first = await f.read("searchTasks", { query: "测试", limit: 1 });
  assert.deepEqual(first.items.map((row: any) => row.taskId), ["active"]);
  assert.equal(first.items[0].hit.resultId, "active-result");
  const next = await f.read("searchTasks", { query: "测试", cursor: first.nextCursor });
  assert.deepEqual(next.items.map((row: any) => row.taskId), ["archived"]);
});

test("PA 读取指定轮次以及主会话后台补充，JSON 字节上限不切断字符", async t => {
  const f = fixture(t);
  f.task("t");
  f.turn("t", "older");
  f.turn("t", "selected");
  f.turn("t", "moved", "codex", undefined, true);
  const result = '🌳"\r'.repeat(3000);
  f.db.prepare("INSERT INTO results VALUES ('r','selected',?)").run(result);
  f.db.prepare("INSERT INTO assignment_sessions (assignment_id,scope,session_id) VALUES ('selected','local','root')").run();
  f.db.prepare("INSERT INTO assignment_metrics (assignment_id,process_feedback) VALUES ('selected',?)").run(
    JSON.stringify({ subagents: [
      { sessionId: "child", parentId: "root", text: "不属于主会话" },
      { sessionId: "root", parentId: "root", text: "后台补充答复" },
    ] }),
  );
  const task = await f.read("readTask", { taskId: "t", limit: 1 });
  assert.equal(task.items[0].assignmentId, "selected");
  assert.equal(task.total, 2);
  assert.equal((await f.read("readTask", { taskId: "t", cursor: task.nextCursor })).items[0].assignmentId, "older");

  const args = { taskId: "t", assignmentId: "selected" };
  const page = await f.read("readTurn", args);
  assert.equal(page.section, "result");
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16 * 1024);
  assert.ok(page.content.isWellFormed());
  assert.equal(page.content + (await f.read("readTurn", { ...args, cursor: page.nextCursor })).content, result);
  const narrow = await f.read("readTurn", args, 512);
  assert.ok(Buffer.byteLength(JSON.stringify(narrow)) <= 512);
  assert.ok(narrow.content.isWellFormed());
  assert.ok(narrow.nextCursor);
  assert.equal((await f.read("readTurn", { ...args, section: "supplement" })).content, "后台补充答复");
  assert.equal((await f.read("readTurn", { ...args, section: "error" })).content, "本轮失败");
  await assert.rejects(f.read("readTurn", { ...args, assignmentId: "moved" }), /不存在/);
});
