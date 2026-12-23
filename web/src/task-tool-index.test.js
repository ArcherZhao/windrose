import assert from "node:assert/strict";
import { test } from "node:test";
import { readTaskToolIndex } from "./task-tool-index.js";

test("轮询相同工具与图像能力更新时复用任务索引，名称和可用性独立变化", () => {
  const tools = [
    { id: "a", name: "工具 A", available: true },
    { id: "b", name: "工具 B", available: false },
  ];
  const initial = readTaskToolIndex(tools);
  for (let i = 0; i < 50; i++) {
    assert.equal(readTaskToolIndex(structuredClone(tools), initial), initial);
  }
  const withImageCapability = [{ ...tools[0], imagePromptByProject: { project: true },
    imagePromptExpiresByProject: { project: 123 } }, tools[1]];
  assert.equal(readTaskToolIndex(withImageCapability, initial), initial);
  assert.equal(readTaskToolIndex([...tools].reverse(), initial), initial);

  const renamed = readTaskToolIndex([{ ...tools[0], name: "新名称" }, tools[1]], initial);
  assert.equal(renamed.names.get("a"), "新名称");
  assert.equal(renamed.availableToolIds, initial.availableToolIds);

  const available = readTaskToolIndex([tools[0], { ...tools[1], available: true }], initial);
  assert.equal(available.names, initial.names);
  assert.deepEqual([...available.availableToolIds], ["a", "b"]);

  const removed = readTaskToolIndex([tools[1]], initial);
  assert.deepEqual([...removed.names], [["b", "工具 B"]]);
  assert.equal(removed.availableToolIds.size, 0);
});
