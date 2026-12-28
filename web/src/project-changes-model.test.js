import assert from "node:assert/strict";
import { test } from "node:test";
import { changeRows, changeTotals, rootLabel } from "./project-changes-model.js";

test("补丁按行转换，多个区块各自计行号，标出末尾无换行", () => {
  const text = "diff --git a/a b/a\nindex 1..2 100644\n--- a/a\n+++ b/a\n@@ -1,2 +1,2 @@\n one\n-two\n+2\n@@ -9 +9,2 @@ fn()\n-nine\n+9\n+<b>\n\\ No newline at end of file\n";
  assert.deepEqual(changeRows({ kind: "patch", text }), [
    { type: "hunk", text: "@@ -1,2 +1,2 @@" },
    { type: "same", text: "one", before: 1, after: 1 }, { type: "remove", text: "two", before: 2 }, { type: "add", text: "2", after: 2 },
    { type: "hunk", text: "@@ -9,1 +9,2 @@" },
    { type: "remove", text: "nine", before: 9 }, { type: "add", text: "9", after: 9 }, { type: "add", text: "<b>", after: 10 },
    { type: "note", text: "文件末尾没有换行" },
  ]);
});

test("只改权限的补丁没有行，新文件全部为新增", () => {
  assert.deepEqual(changeRows({ kind: "patch", text: "diff --git a/a b/a\nold mode 100644\nnew mode 100755\n" }), []);
  assert.deepEqual(changeRows({ kind: "added", text: "a\n\nb\n" }).map(row => [row.after, row.text]), [[1, "a"], [2, ""], [3, "b"]]);
  assert.deepEqual(changeRows({ kind: "added", text: "" }), []);
});

test("合计不含未跟踪文件，目录名带分支或短提交号", () => {
  assert.deepEqual(changeTotals([{ added: 3, removed: 1 }, { added: null, removed: null, untracked: true }]),
    { added: 3, removed: 1, untracked: true });
  assert.equal(rootLabel({ path: "/x/tree", kind: "worktree", branch: "feat/a", available: true }), "tree · feat/a");
  assert.equal(rootLabel({ path: "/x/tree", kind: "worktree", branch: null, head: "0123456789", available: false }), "tree · 0123456 · 已不存在");
});
