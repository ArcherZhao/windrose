import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runTool } from "./adapter.ts";
import { projectWorkspace, systemWorkspace } from "./tool-workspace.ts";

test("缺失上下文或误用系统探测上下文时项目工具不会启动", async t => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-workspace-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const tool = { command: process.execPath, args: ["-e", "require('fs').writeFileSync('started', '')"] };
  for (const workspace of [undefined, { ...projectWorkspace(cwd, "test", () => {}) }, systemWorkspace(cwd, () => {})]) {
    const options = { cwd, workspace, timeoutMs: 2000, prompt: "测试" };
    await assert.rejects(async () => runTool(tool, options as Parameters<typeof runTool>[1]), /上下文/);
    assert.equal(existsSync(join(cwd, "started")), false);
  }
});

test("主目录同路径重建后旧上下文失效，项目缓存身份改变", t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-identity-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const create = () => projectWorkspace(cwd, "project", () => {});
  const first = create();
  first.check();
  renameSync(cwd, join(root, "saved"));
  mkdirSync(cwd);
  assert.throws(first.check, /目录/);
  assert.notEqual(create().key, first.key);
});
