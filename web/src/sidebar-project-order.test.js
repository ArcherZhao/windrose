import assert from "node:assert/strict";
import test from "node:test";
import { moveProject, orderProjects } from "./sidebar-project-order.js";

test("未调整时按登记顺序，调整后固定，新项目排在后面，已移除的项目忽略", () => {
  assert.deepEqual(orderProjects(["a", "b", "c"]), ["a", "b", "c"]);
  assert.deepEqual(orderProjects(["a", "b", "c", "new"], ["c", "gone", "a", "b"]), ["c", "a", "b", "new"]);
});

test("移动到目标位置，向下放在目标之后，向上放在目标之前", () => {
  assert.deepEqual(moveProject(["a", "b", "c", "d"], "a", "c"), ["b", "c", "a", "d"]);
  assert.deepEqual(moveProject(["a", "b", "c", "d"], "d", "b"), ["a", "d", "b", "c"]);
  assert.deepEqual(moveProject(["a", "b"], "a", "a"), ["a", "b"]);
  assert.deepEqual(moveProject(["a", "b"], "a", "missing"), ["a", "b"]);
});
