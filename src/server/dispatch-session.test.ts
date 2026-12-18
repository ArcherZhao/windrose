import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sessionScopes } from "./dispatch-session.ts";
import type { Project } from "./project-management.ts";
import type { Tool } from "./service-config.ts";

function scopeOf(project: Project, tool: Tool) {
  return sessionScopes(project, tool).scope;
}

test("项目目录迁移后再拆分工具路径，同时保留新旧目录与旧工具的历史作用域", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-scopes-"));
  try {
    const cwd1 = join(root, "proj-old");
    const cwd2 = join(root, "proj-new");
    mkdirSync(cwd2);
    const cmd1 = join(root, "node_modules/.bin/codex-acp");
    const cmd2 = join(root, "adapters/codex/node_modules/.bin/codex-acp");
    const baseTool: Tool = { id: "codex", name: "Codex", command: cmd1, args: [] };

    const scopeBeforeMove = scopeOf({ id: "p", name: "P", cwd: cwd2 }, { ...baseTool, command: cmd1 });
    const scopeInOldDir = sessionScopes(
      { id: "p", name: "P", cwd: cwd2, previousCwd: cwd1 },
      { ...baseTool, command: cmd1 },
    );
    assert.equal(scopeInOldDir.previousScopes.length, 1);
    const oldestScope = scopeInOldDir.previousScopes[0]!;

    const migrated = sessionScopes(
      { id: "p", name: "P", cwd: cwd2, previousCwd: cwd1 },
      { ...baseTool, command: cmd2, previousLaunchPaths: { [cmd2]: cmd1 } },
    );
    assert.notEqual(migrated.scope, scopeBeforeMove);
    assert.ok(migrated.previousScopes.includes(scopeBeforeMove), "应保留升级前刚在新目录运行的旧工具作用域");
    assert.ok(migrated.previousScopes.includes(oldestScope), "应保留旧目录与旧工具的历史作用域");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("project.previousCwd 未激活时不阻断 tool.previousLaunchPaths 生效", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-scopes-inactive-"));
  try {
    const cwd1 = join(root, "proj-old");
    const cwd2 = join(root, "proj-new");
    // Both directories exist independently -> activePreviousCwd() returns undefined.
    mkdirSync(cwd1);
    mkdirSync(cwd2);
    const cmd1 = join(root, "node_modules/.bin/codex-acp");
    const cmd2 = join(root, "adapters/codex/node_modules/.bin/codex-acp");
    const baseTool: Tool = { id: "codex", name: "Codex", command: cmd1, args: [] };

    const scopeAtCwd2OldCmd = scopeOf({ id: "p", name: "P", cwd: cwd2 }, { ...baseTool, command: cmd1 });
    const scopeAtCwd1OldCmd = scopeOf({ id: "p", name: "P", cwd: cwd1 }, { ...baseTool, command: cmd1 });

    const migrated = sessionScopes(
      { id: "p", name: "P", cwd: cwd2, previousCwd: cwd1 },
      { ...baseTool, command: cmd2, previousLaunchPaths: { [cmd2]: cmd1 } },
    );
    assert.deepEqual(migrated.previousScopes, [scopeAtCwd2OldCmd]);
    assert.ok(!migrated.previousScopes.includes(scopeAtCwd1OldCmd));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("工具命令和参数在不同时间迁移时，按完整历史映射保留所有真实版本且不产生错误组合", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-scopes-chain-"));
  try {
    const cwd = join(root, "proj");
    mkdirSync(cwd);
    const cmd0 = join(root, "tessera/node_modules/.bin/codex-acp");
    const cmd1 = join(root, "windrose/node_modules/.bin/codex-acp");
    const cmd2 = join(root, "windrose/adapters/codex/node_modules/.bin/codex-acp");
    const overlay0 = join(root, "tessera/account.overlay.yml");
    const overlay1 = join(root, "windrose/account.overlay.yml");

    const project: Project = { id: "p", name: "P", cwd };
    // Stage 0: (cmd0, overlay0) -> Stage 1: (cmd0, overlay1) -> Stage 2: (cmd1, overlay1) -> Now: (cmd2, overlay1)
    const scopeV0 = scopeOf(project, { id: "codex", name: "Codex", command: cmd0, args: ["--patch", overlay0] });
    const scopeV1 = scopeOf(project, { id: "codex", name: "Codex", command: cmd0, args: ["--patch", overlay1] });
    const scopeV2 = scopeOf(project, { id: "codex", name: "Codex", command: cmd1, args: ["--patch", overlay1] });
    const bogusCross = scopeOf(project, { id: "codex", name: "Codex", command: cmd2, args: ["--patch", overlay0] });

    const migrated = sessionScopes(project, {
      id: "codex",
      name: "Codex",
      command: cmd2,
      args: ["--patch", overlay1],
      previousLaunchPaths: [
        { [cmd2]: cmd1 },
        { [cmd2]: cmd0 },
        { [cmd2]: cmd0, [overlay1]: overlay0 },
      ],
    });
    assert.deepEqual(migrated.previousScopes, [scopeV2, scopeV1, scopeV0]);
    assert.ok(!migrated.previousScopes.includes(bogusCross));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
