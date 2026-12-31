import test from "node:test";
import assert from "node:assert/strict";
import { validatePaToolArgs } from "./tools.ts";

test("任务工具只省略首屏占位值，保留翻页游标和其他工具的原始参数", () => {
  for (const [name, args] of Object.entries({
    listTasks: {}, taskStats: {}, searchTasks: { query: "检查" },
    readTask: { taskId: "task" }, readTurn: { taskId: "task", assignmentId: "turn" },
  })) {
    for (const cursor of [0, "0", null, "null", "", " "]) {
      assert.deepEqual(validatePaToolArgs(name, { ...args, cursor }), args);
    }
    const next = { ...args, cursor: "WyJ0YXNrIiwiMiJd" };
    assert.deepEqual(validatePaToolArgs(name, next), next);
    assert.throws(() => validatePaToolArgs(name, { ...args, cursor: 2 }), /参数无效/);
  }
  assert.equal(validatePaToolArgs("listTargets", { cursor: "0" }).cursor, "0");
  assert.equal(validatePaToolArgs("memoryRead", { path: "USER.md", cursor: "0" }, "read").cursor, "0");
});
