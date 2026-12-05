import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createApp } from "../server/main.ts";
import { Store } from "../server/store.ts";
import { getProjectIdentity } from "./project-key.ts";

test("认领后仅目标项目召回选中的旧记忆，原目录和待核对条目保持原样", async t => {
  const directory = mkdtempSync(join(tmpdir(), "windrose-legacy-retrieval-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const root = join(directory, "memory");
  const databasePath = join(directory, "main.sqlite");
  const configPath = join(directory, "windrose.json");
  const projects = ["first", "second"].map(id => ({ id, name: id, cwd: join(directory, id) }));
  const symbolicOrigin = "https://github.com/legacy-owner/project.git";
  for (const project of projects) {
    mkdirSync(project.cwd);
    const git = (...args: string[]) => execFileSync("git", ["-C", project.cwd, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("remote", "add", "origin", symbolicOrigin);
    git("config", `url.https://github.com/${project.id}/.insteadOf`, "https://github.com/legacy-owner/");
  }
  const seed = new Store(databasePath, false);
  const firstIdentity = getProjectIdentity(projects[0], seed.memoryIdentity().workstationUuid);
  const secondIdentity = getProjectIdentity(projects[1], seed.memoryIdentity().workstationUuid);
  seed.close();
  const sourceKey = firstIdentity.legacyKeys?.find(key => secondIdentity.legacyKeys?.includes(key));
  assert.ok(sourceKey);
  assert.notEqual(firstIdentity.key, secondIdentity.key);
  assert.notEqual(firstIdentity.key, sourceKey);

  const selected = "decisions/retry.md";
  const untouched = "decisions/unconfirmed.md";
  const entry = (id: string, body: string) => `---\nid: ${id}\nkind: decision\nscope: project:${sourceKey}\n---\n${body}\n`;
  const selectedText = entry("retry-known", "重复请求复用原回执并保持幂等。");
  const untouchedText = entry("retry-unconfirmed", "这条旧规则尚待核对归属。");
  const sourceDirectory = join(root, "projects", sourceKey);
  mkdirSync(join(sourceDirectory, "decisions"), { recursive: true });
  const oldMetadata = '{"kind":"git","canonicalOriginUrl":"github.com/legacy-owner/project"}\n';
  writeFileSync(join(sourceDirectory, "project.meta.json"), oldMetadata);
  writeFileSync(join(sourceDirectory, selected), selectedText);
  writeFileSync(join(sourceDirectory, untouched), untouchedText);
  const config = { port: 4317, timeoutMs: 1_000, databasePath, projects, memory: { root },
    tools: [{ id: "codex", name: "Fixture", command: process.execPath, args: [] }] };
  writeFileSync(configPath, JSON.stringify(config));

  const cliPath = fileURLToPath(new URL("../../scripts/memory-migrate-legacy.ts", import.meta.url));
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [cliPath, ...args], {
    cwd: directory, env: { ...process.env, WINDROSE_CONFIG: configPath }, encoding: "utf8",
  }));
  const argumentsForSelection = ["--source", sourceKey, "--project", "first", "--entry", selected];
  const orphanSkill = join(root, "skills", "previously-hidden");
  mkdirSync(orphanSkill, { recursive: true });
  writeFileSync(join(orphanSkill, "SKILL.md"),
    `---\nname: 待核对技能\nscope: project:${firstIdentity.key}\n---\n此技能尚未审核。\n`);
  const refusedRegistration = cli("preview", ...argumentsForSelection);
  assert.ok(refusedRegistration.conflicts.length > 0);
  assert.deepEqual(refusedRegistration.writes, []);
  rmSync(orphanSkill, { recursive: true });
  const preview = cli("preview", ...argumentsForSelection);
  assert.deepEqual(preview.conflicts, []);
  assert.match(preview.digest, /^[a-f0-9]{64}$/u);
  cli("apply", ...argumentsForSelection, "--confirm", preview.digest);
  assert.equal(readFileSync(join(sourceDirectory, "project.meta.json"), "utf8"), oldMetadata);
  assert.equal(readFileSync(join(sourceDirectory, selected), "utf8"), selectedText);
  assert.equal(readFileSync(join(sourceDirectory, untouched), "utf8"), untouchedText);
  const renamed = "decisions/retry-renamed.md";
  renameSync(join(sourceDirectory, selected), join(sourceDirectory, renamed));
  const rejectedReclaim = cli("preview", "--source", sourceKey, "--project", "second", "--entry", renamed);
  assert.match(rejectedReclaim.conflicts.join("\n"), /认领/u);
  assert.deepEqual(rejectedReclaim.writes, []);
  const originalReclaim = cli("preview", "--source", sourceKey, "--project", "first", "--entry", renamed);
  assert.deepEqual(originalReclaim.conflicts, []);
  assert.deepEqual(originalReclaim.writes, []);

  const app = createApp(config);
  const base = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const context = (projectId: string, pin?: string) => fetch(base + "/api/context/preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target: "/api/tasks/context", input: {
        projectId, toolId: "codex", instruction: "重复请求 原回执 幂等", context: pin ? { pinIds: [pin] } : {},
      } }),
    });
    const accepted = await context("first", "retry-known");
    assert.equal(accepted.status, 200);
    const { compiledPrompt, manifest } = await accepted.json();
    assert.match(compiledPrompt, /重复请求复用原回执/u);
    assert.doesNotMatch(compiledPrompt, /这条旧规则尚待核对/u);
    assert.equal(manifest.included.find((item: { id: string }) => item.id === "retry-known")?.scope,
      `project:${firstIdentity.key}`);
    const automatic = await context("first");
    assert.equal(automatic.status, 200);
    assert.match((await automatic.json()).compiledPrompt, /重复请求复用原回执/u);
    const otherProject = await context("second");
    assert.equal(otherProject.status, 200);
    assert.doesNotMatch((await otherProject.json()).compiledPrompt, /重复请求复用原回执/u);
    for (const [projectId, pin] of [["first", "retry-unconfirmed"], ["second", "retry-known"]]) {
      const rejected = await context(projectId, pin);
      assert.equal(rejected.status, 422);
      assert.equal((await rejected.json()).errorCode, "CONTEXT_PIN_INVALID");
    }
  } finally {
    await app.close();
  }
});
