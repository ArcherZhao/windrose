import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { loadConfig } from "../src/server/service-config.ts";
import { installConfiguredTools, managedAdapters, planToolInstalls } from "./install-tools.ts";

function writeConfig(dir: string, tools: unknown[], filename = "windrose.local.json") {
  const path = join(dir, filename);
  writeFileSync(path, JSON.stringify({
    port: 4317,
    databasePath: "./var/windrose.sqlite",
    timeoutMs: 30_000,
    projects: [{ id: "p", name: "P", cwd: "." }],
    tools,
  }));
  return path;
}

test("tools:install 按解析后的绝对路径匹配并去重项目管理的适配器，不凭工具 ID 猜测", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-install-tools-"));
  try {
    mkdirSync(join(root, "adapters/codex"), { recursive: true });
    mkdirSync(join(root, "adapters/claude"), { recursive: true });
    const configPath = writeConfig(root, [
      { id: "codex-a", name: "Codex A", command: "./adapters/codex/node_modules/.bin/codex-acp", args: [] },
      { id: "codex-b", name: "Codex B", command: resolve(root, "adapters/codex/node_modules/.bin/codex-acp"), args: [] },
      { id: "claude", name: "External Claude", command: "/usr/local/bin/claude-agent-acp", args: [] },
      { id: "hermes", name: "Hermes", command: "hermes-acp", args: [] },
    ]);
    const installed: string[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const code = installConfiguredTools({
      configPath,
      repoRoot: root,
      runner: adapter => {
        installed.push(adapter.id);
        return { status: 0 };
      },
      log: line => logs.push(line),
      error: line => errors.push(line),
    });
    assert.equal(code, 0);
    assert.deepEqual(installed, ["codex"]);
    assert.deepEqual(errors, []);
    assert.ok(logs.some(line => line.includes("Codex ACP")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tools:install 仅登记外部工具时正常结束且不触发适配器安装", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-install-external-"));
  try {
    const configPath = writeConfig(root, [
      { id: "hermes", name: "Hermes", command: "hermes-acp", args: [] },
      { id: "codex", name: "Custom Codex", command: "/opt/bin/codex-acp", args: [] },
    ], "custom.json");
    let calls = 0;
    const logs: string[] = [];
    const code = installConfiguredTools({
      configPath,
      repoRoot: root,
      runner: () => { calls++; return { status: 0 }; },
      log: line => logs.push(line),
      error: () => { throw new Error("unexpected error output"); },
    });
    assert.equal(code, 0);
    assert.equal(calls, 0);
    assert.ok(logs.some(line => line.includes("无需额外安装")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tools:install 遇到配置缺失、旧项目根路径或安装失败时返回非零退出码并给出明确指引", () => {
  const root = mkdtempSync(join(tmpdir(), "windrose-install-errors-"));
  try {
    // 1. Missing config
    const missingErrors: string[] = [];
    assert.equal(installConfiguredTools({
      configPath: join(root, "missing.json"),
      repoRoot: root,
      log: () => {},
      error: line => missingErrors.push(line),
    }), 1);
    assert.ok(missingErrors.some(line => line.includes("windrose.local.json")));

    // 2. Legacy root adapter path -> migration guidance
    const legacyConfig = writeConfig(root, [
      { id: "codex", name: "Codex", command: "./node_modules/.bin/codex-acp", args: [] },
    ], "legacy.json");
    const legacyErrors: string[] = [];
    let runnerCalled = false;
    assert.equal(installConfiguredTools({
      configPath: legacyConfig,
      repoRoot: root,
      runner: () => { runnerCalled = true; return { status: 0 }; },
      log: () => {},
      error: line => legacyErrors.push(line),
    }), 1);
    assert.equal(runnerCalled, false);
    assert.ok(legacyErrors.some(line => line.includes("./adapters/codex/node_modules/.bin/codex-acp")));
    assert.ok(legacyErrors.some(line => line.includes("previousLaunchPaths")));

    // 3. Adapter install failure -> non-zero exit naming the failing tool, retryable
    const bothConfig = writeConfig(root, [
      { id: "codex", name: "Codex", command: "./adapters/codex/node_modules/.bin/codex-acp", args: [] },
      { id: "claude", name: "Claude", command: "./adapters/claude/node_modules/.bin/claude-agent-acp", args: [] },
    ], "both.json");
    const failErrors: string[] = [];
    assert.equal(installConfiguredTools({
      configPath: bothConfig,
      repoRoot: root,
      runner: adapter => adapter.id === "claude" ? { status: 2 } : { status: 0 },
      log: () => {},
      error: line => failErrors.push(line),
    }), 2);
    assert.ok(failErrors.some(line => line.includes("Claude Agent ACP") && line.includes("重试")));

    // Sanity check planToolInstalls ordering and managedAdapters
    const adapters = managedAdapters(root);
    assert.deepEqual(adapters.map(a => a.id), ["codex", "claude"]);
    const plan = planToolInstalls({
      tools: [
        { id: "claude", name: "Claude", command: adapters[1]!.commandPath, args: [] },
        { id: "codex", name: "Codex", command: adapters[0]!.commandPath, args: [] },
      ],
    }, root);
    assert.deepEqual(plan.adapters.map(a => a.id), ["claude", "codex"]);
    assert.deepEqual(plan.legacyTools, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tools:install 忽略 PATH 裸命令，并在仓库外配置和软链路径下给出可直接通过 loadConfig 的迁移提示", () => {
  const work = mkdtempSync(join(tmpdir(), "windrose-install-symlink-"));
  try {
    const realRepo = join(work, "real-repo");
    const linkRepo = join(work, "link-repo");
    const externalDir = join(work, "external-config");
    mkdirSync(realRepo);
    mkdirSync(externalDir);
    symlinkSync(realRepo, linkRepo);

    // Bare command names must never match managed adapter paths.
    const barePlan = planToolInstalls({
      tools: [
        { id: "codex", name: "Bare Codex", command: "codex-acp", args: [] },
        { id: "claude", name: "Bare Claude", command: "claude-agent-acp", args: [] },
      ],
    }, realRepo);
    assert.deepEqual(barePlan.adapters, []);
    assert.deepEqual(barePlan.legacyTools, []);

    // External config pointing at legacy root adapter through symlinked repo root.
    const oldLinkCmd = join(linkRepo, "node_modules/.bin/codex-acp");
    const expectedNewLinkCmd = join(linkRepo, "adapters/codex/node_modules/.bin/codex-acp");
    const externalConfig = writeConfig(externalDir, [
      { id: "codex", name: "Codex", command: oldLinkCmd, args: [] },
    ], "workstation.json");
    const errors: string[] = [];
    assert.equal(installConfiguredTools({
      configPath: externalConfig,
      repoRoot: realRepo,
      log: () => {},
      error: line => errors.push(line),
    }), 1);
    assert.ok(errors.some(line => line.includes(`将 command 更新为 "${expectedNewLinkCmd}"`)));
    assert.ok(!errors.some(line => line.includes(`"./adapters/codex/node_modules/.bin/codex-acp"`)));
    assert.ok(errors.some(line => line.includes(JSON.stringify({ [expectedNewLinkCmd]: oldLinkCmd }))));

    // Applying the suggested command + previousLaunchPaths must pass loadConfig().
    const migratedConfig = writeConfig(externalDir, [
      {
        id: "codex",
        name: "Codex",
        command: expectedNewLinkCmd,
        args: [],
        previousLaunchPaths: { [expectedNewLinkCmd]: oldLinkCmd },
      },
    ], "workstation-migrated.json");
    const loaded = loadConfig(migratedConfig);
    assert.equal(loaded.tools[0]!.command, expectedNewLinkCmd);
    const afterPlan = planToolInstalls(loaded, realRepo);
    assert.deepEqual(afterPlan.adapters.map(a => a.id), ["codex"]);
    assert.deepEqual(afterPlan.legacyTools, []);

    // Case A: config inside realRepo while command used symlinked legacy path -> relative command & realRepo key match.
    const olderCmd = join(work, "oldest/node_modules/.bin/codex-acp");
    const inRepoConfig = writeConfig(realRepo, [
      {
        id: "codex",
        name: "Codex",
        command: oldLinkCmd,
        args: [],
        previousLaunchPaths: { [oldLinkCmd]: olderCmd },
      },
    ], "windrose.local.json");
    const inRepoErrors: string[] = [];
    assert.equal(installConfiguredTools({
      configPath: inRepoConfig,
      repoRoot: realRepo,
      log: () => {},
      error: line => inRepoErrors.push(line),
    }), 1);
    const expectedRealNewCmd = join(realRepo, "adapters/codex/node_modules/.bin/codex-acp");
    const expectedMerged = [
      { [expectedRealNewCmd]: oldLinkCmd },
      { [expectedRealNewCmd]: olderCmd },
    ];
    assert.ok(inRepoErrors.some(line => line.includes(`将 command 更新为 "./adapters/codex/node_modules/.bin/codex-acp"`)));
    assert.ok(inRepoErrors.some(line => line.includes("替换失效旧键") && line.includes(JSON.stringify(expectedMerged))));

    const appliedInRepo = writeConfig(realRepo, [
      {
        id: "codex",
        name: "Codex",
        command: "./adapters/codex/node_modules/.bin/codex-acp",
        args: [],
        previousLaunchPaths: expectedMerged,
      },
    ], "windrose.migrated.json");
    const loadedInRepo = loadConfig(appliedInRepo);
    assert.equal(loadedInRepo.tools[0]!.command, expectedRealNewCmd);
    assert.deepEqual(loadedInRepo.tools[0]!.previousLaunchPaths, expectedMerged);

    // Unnormalized absolute legacy path (e.g. containing "/./") must be preserved verbatim as the historical scope value.
    const unnormalizedOldCmd = `${realRepo}/./node_modules/.bin/codex-acp`;
    const unnormalizedPlan = planToolInstalls({
      tools: [{ id: "codex", name: "Codex", command: unnormalizedOldCmd, args: [] }],
    }, realRepo);
    assert.equal(unnormalizedPlan.legacyTools.length, 1);
    assert.equal(unnormalizedPlan.legacyTools[0]!.oldPath, unnormalizedOldCmd);
    assert.equal(unnormalizedPlan.legacyTools[0]!.newPath, expectedRealNewCmd);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
