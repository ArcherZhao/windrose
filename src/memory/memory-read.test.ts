import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { handoffPromptByteLimit } from "../handoff.ts";
import { Store, type FreezeContext } from "../server/store.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./config.ts";
import { createContextSnapshotCompiler } from "./context-compiler.ts";
import { gitDiffBudget, indexTempPrefix, isMemoryPrivateFile, readGit } from "./fs-store.ts";
import { openMemoryIndex } from "./index-db.ts";
import { corruptMemoryIndexBaseWithWal } from "./index-db.test-fixture.ts";
import { MemoryIndexer } from "./indexer.ts";
import { canonicalOrigin, checkProjectIdentity, checkTrajectoryProject, getProjectIdentity } from "./project-key.ts";
import { retrieveMemory } from "./retriever.ts";
import { MemoryService } from "./service.ts";
import type { CompileContextInput, MemorySource, MemoryTask, ProjectIdentity } from "./types.ts";

// These tests check diff content, not the time budget; a busy machine must not truncate them.
gitDiffBudget.timeMs = 30_000;

function setup(t: TestContext, fileDatabase = false, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const config = effectiveMemoryConfig(readMemoryConfig({ root: "memory", ...overrides }, dir),
    fileDatabase ? join(dir, "main.sqlite") : ":memory:");
  if (fileDatabase) new DatabaseSync(config.databasePath).close();
  const identity = { dbUuid: randomUUID(), workstationUuid: randomUUID() };
  const tasks = new Map<string, MemoryTask>();
  const source: MemorySource = {
    memoryIdentity: () => identity,
    memoryTaskRevisions: () => [...tasks].map(([taskId, { revision }]) => ({ taskId, revision })),
    memoryTaskRevision: taskId => tasks.get(taskId)?.revision ?? null,
    memoryTask: taskId => tasks.get(taskId),
  };
  const project = { id: "p", cwd, memoryKey: "mine" };
  const other = { id: "other", cwd, memoryKey: "theirs" };
  const put = (path: string, content: string) => {
    const filename = join(config.root, path);
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename, content);
    return filename;
  };
  const register = (key = project.memoryKey) => put(`projects/shared~${key}/project.meta.json`,
    JSON.stringify({ kind: "shared", memoryKey: key }));
  const open = () => {
    const memory = new MemoryService(config, source);
    t.after(() => memory.close());
    return memory;
  };
  const input = (input: Partial<CompileContextInput> = {}): CompileContextInput => ({
    project, toolId: "codex", mode: "new", prompt: "原始目标：主库\n本次指令：查主库", query: "主库 src/server/store.ts",
    ...input,
  });
  return { dir, config, source, identity, tasks, project, other, put, register, open, input };
}

function record(key: string, id: string, body: string, extra = "") {
  return `---\nid: ${id}\nkind: decision\nscope: project:shared~${key}\nstatus: active\n${extra}---\n${body}\n`;
}

test("派生索引拒绝空文件、其他主库和孤立边车，并保留原文件", t => {
  const { config, identity } = setup(t, true);
  const target = config.indexDatabasePath;
  writeFileSync(target, "");
  assert.throws(() => openMemoryIndex(config, identity), /所有权标记/);
  assert.equal(statSync(target).size, 0);
  rmSync(target);
  writeFileSync(target + "-wal", "existing sidecar");
  assert.throws(() => openMemoryIndex(config, identity), /边车/);
  assert.equal(readFileSync(target + "-wal", "utf8"), "existing sidecar");
  assert.equal(existsSync(target), false);
  rmSync(target + "-wal");
  const opened = openMemoryIndex(config, identity);
  opened.close();
  const bytes = readFileSync(target);
  assert.throws(() => openMemoryIndex(config, { ...identity, dbUuid: randomUUID() }), /归属/);
  assert.deepEqual(readFileSync(target), bytes);
});

test("派生索引拒绝主库硬链接，并能恢复独占发布后留下的暂存链接", t => {
  const { config, identity } = setup(t, true);
  const target = config.indexDatabasePath;
  linkSync(config.databasePath, target);
  assert.throws(() => openMemoryIndex(config, identity), /路径冲突/);
  assert.equal(lstatSync(target).nlink, 2);
  rmSync(target);
  openMemoryIndex(config, identity).close();
  const stage = mkdtempSync(join(dirname(target), indexTempPrefix(target)));
  writeFileSync(join(stage, "owner.json"), JSON.stringify({ target: target.split("/").at(-1), dbUuid: identity.dbUuid }));
  linkSync(target, join(stage, "index.sqlite"));
  assert.equal(lstatSync(target).nlink, 2);
  openMemoryIndex(config, identity).close();
  assert.equal(existsSync(stage), false);
  assert.equal(lstatSync(target).nlink, 1);
});

test("派生索引重建检查文件身份，互斥锁持续到关闭", t => {
  const { config, identity, open } = setup(t, true);
  const memory = open();
  assert.throws(() => openMemoryIndex(config, identity), /已有 Windrose/);
  const target = config.indexDatabasePath;
  const prior = target + ".external";
  renameSync(target, prior);
  writeFileSync(target, "外部文件");
  assert.throws(() => memory.reindex(), /文件身份已变化/);
  assert.equal(readFileSync(target, "utf8"), "外部文件");
  rmSync(target);
  renameSync(prior, target);
});

test("派生索引基文件损坏时按 WAL 核对归属，显式恢复备份原文件并验证新基文件", t => {
  const { config, identity } = setup(t, true);
  const target = config.indexDatabasePath;
  openMemoryIndex(config, identity).close();
  corruptMemoryIndexBaseWithWal(target);
  const base = readFileSync(target);
  const wal = readFileSync(target + "-wal");
  assert.throws(() => openMemoryIndex(config, identity), error => {
    const failure = error as Error & { canRecover?: boolean; cause?: { errcode?: number } };
    return failure.canRecover === true && failure.cause?.errcode === 11;
  });
  assert.deepEqual(readFileSync(target), base);
  assert.deepEqual(readFileSync(target + "-wal"), wal);
  const recovered = openMemoryIndex(config, identity, [], { recover: true });
  try {
    assert.ok(recovered.backupName);
    const backup = join(config.backupsPath, recovered.backupName, "index.sqlite");
    assert.deepEqual(readFileSync(backup), base);
    assert.deepEqual(readFileSync(backup + "-wal"), wal);
    assert.equal(isMemoryPrivateFile([config], backup), true);
    recovered.validate();
  } finally { recovered.close(); }
  openMemoryIndex(config, identity).close();
});

test("恢复请求拒绝移动或写入外部主库的派生索引，即使 WAL 副本完整", t => {
  const { config, identity } = setup(t, true);
  const target = config.indexDatabasePath;
  openMemoryIndex(config, { ...identity, dbUuid: randomUUID() }).close();
  corruptMemoryIndexBaseWithWal(target);
  const base = readFileSync(target);
  const wal = readFileSync(target + "-wal");
  assert.throws(() => openMemoryIndex(config, identity, [], { recover: true }), /归属/);
  assert.deepEqual(readFileSync(target), base);
  assert.deepEqual(readFileSync(target + "-wal"), wal);
});

test("派生索引备份目录不可用时保留原索引和 WAL，修正后可重试", t => {
  const { config, identity } = setup(t, true);
  const target = config.indexDatabasePath;
  openMemoryIndex(config, identity).close();
  corruptMemoryIndexBaseWithWal(target);
  const base = readFileSync(target);
  const wal = readFileSync(target + "-wal");
  writeFileSync(config.backupsPath, "现有文件");
  assert.throws(() => openMemoryIndex(config, identity, [], { recover: true }));
  assert.equal(readFileSync(config.backupsPath, "utf8"), "现有文件");
  assert.deepEqual(readFileSync(target), base);
  assert.deepEqual(readFileSync(target + "-wal"), wal);
  rmSync(config.backupsPath);
  const recovered = openMemoryIndex(config, identity, [], { recover: true });
  try { assert.ok(recovered.backupName); } finally { recovered.close(); }
});

test("开发态隔离、静态路径守卫保护记忆根、边车、临时目录和文件别名", t => {
  const { config, dir, put } = setup(t, true);
  const dev = effectiveMemoryConfig(readMemoryConfig({ root: config.root }, dir), config.databasePath + ".dev", true);
  assert.equal(dev.root, config.root + ".dev");
  assert.equal(dev.indexDatabasePath, config.databasePath + ".dev.memory-index.sqlite");
  const named = effectiveMemoryConfig(readMemoryConfig({ root: config.root, indexDatabasePath: "named.sqlite" }, dir),
    config.databasePath + ".dev", true);
  assert.equal(named.indexDatabasePath, join(dir, "named.sqlite.dev"));
  const file = put("system/USER.md", "private");
  const link = join(dir, "public.md");
  const hard = join(dir, "hard.md");
  symlinkSync(file, link);
  linkSync(file, hard);
  for (const path of [
    file, link, hard, config.indexDatabasePath, config.indexDatabasePath + "-shm", config.indexDatabasePath + ".lock",
    join(dir, indexTempPrefix(config.indexDatabasePath) + "ab", "index.sqlite"),
  ]) assert.equal(isMemoryPrivateFile([config], path), true, path);
  assert.equal(isMemoryPrivateFile([config], join(dir, "unrelated")), false);
});

test("Git origin 去凭据且 SSH/HTTPS 身份一致，只读 Git 视图不刷新索引", t => {
  const { config, project, identity, put, open } = setup(t);
  assert.equal(canonicalOrigin("https://token:secret@GITHUB.com/owner/repo.git?token=private#rest"),
    canonicalOrigin("git@github.com:owner/repo.git"));
  assert.throws(() => canonicalOrigin("https://example.org/owner/repo%2fmore"), /memoryKey/);
  assert.equal(readGit(project.cwd, ["init"]).status, 0);
  assert.equal(readGit(project.cwd, ["remote", "add", "origin", "https://token:secret@github.com/owner/repo.git"]).status, 0);
  const gitProject = getProjectIdentity({ id: project.id, cwd: project.cwd }, identity.workstationUuid);
  assert.equal(gitProject.metadata.kind, "git");
  assert.doesNotMatch(JSON.stringify(gitProject), /token|secret/);
  const file = put("system/USER.md", "原文");
  assert.equal(readGit(config.root, ["init"]).status, 0);
  assert.equal(readGit(config.root, ["add", "system/USER.md"]).status, 0);
  writeFileSync(file, "新文");
  const index = join(config.root, ".git", "index");
  const before = { stat: statSync(index, { bigint: true }), bytes: readFileSync(index) };
  const git = open().git();
  assert.match(git.status, /system\/USER\.md/);
  assert.match(git.diff, /原文[\s\S]+新文/);
  const after = statSync(index, { bigint: true });
  assert.equal(after.ctimeNs, before.stat.ctimeNs);
  assert.equal(after.mtimeNs, before.stat.mtimeNs);
  assert.deepEqual(readFileSync(index), before.bytes);
});

test("个人助理记忆身份独立于目录是否存在和 Git origin，保持工作机本地作用域", t => {
  const { dir, identity } = setup(t);
  const assistant = { id: "@windrose-assistant", cwd: join(dir, "assistant"), kind: "assistant" as const };
  const digest = createHash("sha256").update(Buffer.from([0xff])).update(assistant.id).digest("hex").slice(0, 16);
  const expected = { key: `local~${identity.workstationUuid}~${digest}`,
    metadata: { kind: "local", workstationUuid: identity.workstationUuid, projectId: assistant.id } };
  assert.deepEqual(getProjectIdentity(assistant, identity.workstationUuid), expected);
  mkdirSync(assistant.cwd);
  const sameId = { id: assistant.id, cwd: assistant.cwd };
  const ordinaryDigest = createHash("sha256").update(sameId.id).digest("hex").slice(0, 16);
  const ordinaryKey = `local~${identity.workstationUuid}~${ordinaryDigest}`;
  assert.equal(getProjectIdentity(sameId, identity.workstationUuid).key, ordinaryKey);
  assert.notEqual(expected.key, ordinaryKey);
  assert.equal(readGit(assistant.cwd, ["init"]).status, 0);
  assert.equal(readGit(assistant.cwd, ["remote", "add", "origin", "https://github.com/owner/repository.git"]).status, 0);
  assert.deepEqual(getProjectIdentity(assistant, identity.workstationUuid), expected);
  const project = { id: "ordinary", cwd: assistant.cwd };
  assert.equal(getProjectIdentity(project, identity.workstationUuid).metadata.kind, "git");
  assert.notEqual(getProjectIdentity(assistant, randomUUID()).key, expected.key);
});

test("含歧义的 SSH origin 不共享记忆，历史碰撞目录原样保留", t => {
  const { project, identity, open, input, put } = setup(t);
  for (const origin of ["alice@internal:repo.git", "bob@internal:repo.git", "alice@internal:/repo.git",
    "ssh://git@internal/repo.git", "ssh://alice@github.com/owner/repo.git",
    "https://alice:secret@internal/repo.git", "https://internal/repo.git?owner=alice"]) {
    assert.throws(() => canonicalOrigin(origin), /memoryKey/, origin);
  }
  assert.notEqual(canonicalOrigin("https://internal/repo.git"), canonicalOrigin("http://internal/repo.git"));
  assert.notEqual(canonicalOrigin("https://internal/repo.git"), canonicalOrigin("https://internal/repo"));
  const legacy = "git~internal-repo~" + createHash("sha256").update("internal/repo").digest("hex").slice(0, 12);
  const metadata = put(`projects/${legacy}/project.meta.json`, JSON.stringify({ kind: "git", canonicalOriginUrl: "internal/repo" }));
  const privateRecord = put(`projects/${legacy}/CONVENTIONS.md`, "旧记忆归属不明");
  assert.equal(readGit(project.cwd, ["init"]).status, 0);
  assert.equal(readGit(project.cwd, ["remote", "add", "origin", "https://internal/repo.git"]).status, 0);
  const current = { id: project.id, cwd: project.cwd };
  assert.notEqual(getProjectIdentity(current, identity.workstationUuid).key, legacy);
  const preview = open().compile(input({ project: current }));
  assert.doesNotMatch(preview.compiledPrompt, /旧记忆归属不明/);
  assert.ok(preview.manifest.warnings.some(warning => warning.includes(legacy)));
  assert.equal(readFileSync(privateRecord, "utf8"), "旧记忆归属不明");
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).canonicalOriginUrl, "internal/repo");
});

test("项目记忆使用唯一的有效 Git 地址，保留 raw origin 对应的旧目录", t => {
  const { dir, project, identity, put, open, input } = setup(t);
  const alternate = join(dir, "alternate");
  mkdirSync(alternate);
  const raw = "https://internal.example/repo.git";
  for (const cwd of [project.cwd, alternate]) {
    assert.equal(readGit(cwd, ["init"]).status, 0);
    assert.equal(readGit(cwd, ["remote", "add", "origin", raw]).status, 0);
  }
  assert.equal(readGit(project.cwd, ["config", "url.https://internal.example/team/.insteadOf", "https://internal.example/"]).status, 0);
  const rewritten = { id: "rewritten", cwd: project.cwd };
  const plain = { id: "plain", cwd: alternate };
  const rewrittenIdentity = getProjectIdentity(rewritten, identity.workstationUuid);
  const plainIdentity = getProjectIdentity(plain, identity.workstationUuid);
  assert.deepEqual(rewrittenIdentity.metadata, { kind: "git", canonicalOriginUrl: "https://internal.example/team/repo.git" });
  assert.deepEqual(plainIdentity.metadata, { kind: "git", canonicalOriginUrl: raw });
  assert.notEqual(rewrittenIdentity.key, plainIdentity.key);
  const oldKey = "git~https-internal-example-repo-git~" + createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const oldFile = put(`projects/${oldKey}/CONVENTIONS.md`, "原始 URL 的历史归属不明");
  put(`projects/${oldKey}/project.meta.json`, JSON.stringify({ kind: "git", canonicalOriginUrl: raw }));
  const memory = open();
  const preview = memory.compile(input({ project: plain }));
  assert.doesNotMatch(preview.compiledPrompt, /原始 URL 的历史归属不明/);
  assert.ok(preview.manifest.warnings.some(warning => warning.includes(oldKey)));
  assert.equal(readFileSync(oldFile, "utf8"), "原始 URL 的历史归属不明");
  assert.equal(readGit(alternate, ["config", "--add", "remote.origin.url", "https://internal.example/mirror.git"]).status, 0);
  assert.throws(() => getProjectIdentity(plain, identity.workstationUuid), /origin 不唯一/);
});

test("Git 无法运行或仓库元数据损坏时保留未确认状态", t => {
  const { dir, project, identity } = setup(t);
  const target = { id: "discover", cwd: project.cwd };
  assert.equal(getProjectIdentity(target, identity.workstationUuid).metadata.kind, "local");
  assert.equal(readGit(project.cwd, ["init"]).status, 0);
  assert.equal(getProjectIdentity(target, identity.workstationUuid).metadata.kind, "local");
  assert.equal(readGit(project.cwd, ["remote", "add", "origin", "https://git.example/repository"]).status, 0);
  const subproject = join(project.cwd, "subproject");
  mkdirSync(subproject);
  assert.equal(getProjectIdentity({ id: "sub", cwd: subproject }, identity.workstationUuid).metadata.kind, "local");
  const bin = join(dir, "empty-bin");
  mkdirSync(bin);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { getProjectIdentity } from ${JSON.stringify(new URL("./project-key.ts", import.meta.url).href)};
    assert.throws(() => getProjectIdentity(${JSON.stringify(target)}, ${JSON.stringify(identity.workstationUuid)}), /无法确认 Git/);
  `], { env: { ...process.env, PATH: bin }, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  writeFileSync(join(project.cwd, ".git", "HEAD"), "无效的 HEAD");
  assert.throws(() => getProjectIdentity(target, identity.workstationUuid), /无法确认项目身份|无法确认 Git/);
});

test("旧式 Git origin 与只有 fetch 规则的 origin 使用 Git 解析出的有效地址", t => {
  const { dir, identity, project } = setup(t);
  const alternate = join(dir, "fetch-only");
  mkdirSync(alternate);
  for (const cwd of [project.cwd, alternate]) assert.equal(readGit(cwd, ["init"]).status, 0);
  mkdirSync(join(project.cwd, ".git", "remotes"));
  const origin = "https://internal.example/team/repo.git";
  writeFileSync(join(project.cwd, ".git", "remotes", "origin"), `URL: ${origin}\nPull: +refs/heads/*:refs/remotes/origin/*\n`);
  assert.equal(readGit(alternate, ["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]).status, 0);
  assert.equal(readGit(alternate, ["config", `url.${origin}.insteadOf`, "origin"]).status, 0);
  for (const cwd of [project.cwd, alternate]) {
    assert.deepEqual(getProjectIdentity({ id: project.id, cwd }, identity.workstationUuid).metadata,
      { kind: "git", canonicalOriginUrl: origin });
  }
});

test("归属不明的旧目录不阻断新规范目录的离线初始化", t => {
  const { dir, config, project, put } = setup(t);
  const raw = "https://internal.example/repo.git";
  assert.equal(readGit(project.cwd, ["init"]).status, 0);
  assert.equal(readGit(project.cwd, ["remote", "add", "origin", raw]).status, 0);
  const oldKey = "git~https-internal-example-repo-git~" + createHash("sha256").update(raw).digest("hex").slice(0, 12);
  const oldFile = put(`projects/${oldKey}/CONVENTIONS.md`, "待用户核对");
  put(`projects/${oldKey}/project.meta.json`, JSON.stringify({ kind: "git", canonicalOriginUrl: raw }));
  const configuration = join(dir, "config.json");
  writeFileSync(configuration, JSON.stringify({ port: 4317, timeoutMs: 1_000, databasePath: join(dir, "main.sqlite"),
    projects: [{ id: "p", name: "p", cwd: project.cwd }], tools: [], memory: { root: config.root } }));
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("../../scripts/memory-init.ts", import.meta.url)),
    "--project", "p"], { env: { ...process.env, WINDROSE_CONFIG: configuration }, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stderr, /已保留归属未确认/);
  assert.equal(readFileSync(oldFile, "utf8"), "待用户核对");
  const newKey = /项目记忆：(git~.+)/u.exec(child.stdout)?.[1];
  assert.ok(newKey && newKey !== oldKey);
  assert.ok(existsSync(join(config.root, "projects", newKey, "CONVENTIONS.md")));
});

test("Git diff 分别核验 HEAD、暂存和工作区中的作用域，删除侧无身份时隐藏", t => {
  const { config, project, put, register, open } = setup(t);
  const root = config.root;
  const intention = (id: string, scope: string, content: string) =>
    `- id: ${id}\n  intent: ${content}\n  scope: ${scope}\n  status: active\n  trigger: {type: project_open}\n`;
  const accepted = register();
  const authorized = put("projects/shared~mine/decisions/allowed.md", record("mine", "allowed", "可见删除"));
  const rejected = put("projects/shared~theirs/decisions/rejected.md", record("theirs", "rejected", "不可见删除"));
  const stageMove = put("skills/move/SKILL.md", "---\nname: Move\nscope: project:shared~theirs\n---\n来源项目不可见\n");
  const worktreeMove = put("skills/worktree/SKILL.md", "---\nname: Worktree\nscope: global\n---\n未暂存一侧原文\n");
  const intentions = put("intentions/active.yaml", intention("unknown", "project:shared~theirs", "已暂存侧不可见"));
  assert.equal(readGit(root, ["init"]).status, 0);
  assert.equal(readGit(root, ["add", "."]).status, 0);
  assert.equal(readGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "标题含私有正文"]).status, 0);
  rmSync(authorized);
  rmSync(accepted);
  rmSync(rejected);
  writeFileSync(stageMove, "---\nname: Move\nscope: global\n---\n来源项目已变更\n");
  assert.equal(readGit(root, ["add", "-A"]).status, 0);
  writeFileSync(worktreeMove, "---\nname: Worktree\nscope: project:shared~theirs\n---\n未暂存一侧不可见\n");
  writeFileSync(intentions, intention("known", "global", "全局替代不可展示"));
  const memory = open();
  memory.items(project);
  const { diff, log, warnings } = memory.git();
  assert.match(diff, /可见删除/u);
  assert.doesNotMatch(diff, /不可见删除|来源项目|未暂存一侧|已暂存侧不可见|全局替代/u);
  assert.doesNotMatch(log, /私有正文/u);
  assert.ok(warnings.some(warning => warning.includes("已隐藏")));
});

test("Git 快照与当前清单一致拒绝超限项目元数据", t => {
  const { config, project, put, open } = setup(t);
  const path = "projects/shared~mine/project.meta.json";
  put(path, JSON.stringify({ kind: "shared", memoryKey: "mine" }) + " ".repeat(17 * 1024));
  put("projects/shared~mine/decisions/hidden.md", record("mine", "hidden", "元数据超限时隐藏正文"));
  assert.equal(readGit(config.root, ["init"]).status, 0);
  assert.equal(readGit(config.root, ["add", "."]).status, 0);
  const memory = open();
  assert.equal(memory.items(project).items.some(item => item.id === "hidden"), false);
  const { diff, warnings } = memory.git();
  assert.doesNotMatch(diff, /元数据超限时隐藏正文/u);
  assert.ok(warnings.some(warning => warning.includes("已隐藏")));
});

test("Git 工作区元数据替换后，仍按已捕获的元数据核验同侧差异", t => {
  const { config, dir, project, put, register, source } = setup(t);
  const { root } = config;
  const metadata = register();
  const replacement = join(dir, "matching-project.json");
  writeFileSync(replacement, readFileSync(metadata));
  assert.equal(readGit(root, ["init"]).status, 0);
  assert.equal(readGit(root, ["add", "."]).status, 0);
  assert.equal(readGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial"]).status, 0);
  writeFileSync(metadata, JSON.stringify({ kind: "shared", memoryKey: "theirs", notes: "错配的项目元数据" }));
  let replacements = 0;
  const memory = new MemoryService(config, source, { projects: () => {
    renameSync(replacement, metadata);
    replacements++;
    return [project];
  } });
  t.after(() => memory.close());
  const { diff, warnings } = memory.git();
  assert.equal(replacements, 1);
  assert.equal(JSON.parse(readFileSync(metadata, "utf8")).memoryKey, "mine");
  assert.equal(diff, "");
  assert.ok(warnings.some(warning => warning.includes("已隐藏")));
});

test("Git 差异保留纯模式变更、末行空格和缺失的最终换行", t => {
  const { config, put, open } = setup(t);
  const { root } = config;
  const stagedMode = put("system/GLOSSARY.md", "已暂存模式变化\n");
  const workMode = put("system/PREFERENCES.md", "未暂存模式变化\n");
  const body = put("system/USER.md", "首行\n末行\n");
  assert.equal(readGit(root, ["init"]).status, 0);
  assert.equal(readGit(root, ["config", "core.filemode", "true"]).status, 0);
  assert.equal(readGit(root, ["add", "."]).status, 0);
  assert.equal(readGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial"]).status, 0);
  chmodSync(stagedMode, 0o755);
  assert.equal(readGit(root, ["add", "system/GLOSSARY.md"]).status, 0);
  chmodSync(workMode, 0o755);
  writeFileSync(body, "首行\n末行  \n");
  const memory = open();
  const { diff, warnings } = memory.git();
  assert.deepEqual(warnings, []);
  assert.match(diff, /已暂存\ndiff --git a\/system\/GLOSSARY\.md b\/system\/GLOSSARY\.md\nold mode 100644\nnew mode 100755\n/u);
  assert.match(diff, /未暂存\ndiff --git a\/system\/PREFERENCES\.md b\/system\/PREFERENCES\.md\nold mode 100644\nnew mode 100755\n/u);
  assert.ok(diff.endsWith("-末行\n+末行  \n"), diff);
  writeFileSync(body, "首行\n末行  ");
  assert.ok(memory.git().diff.endsWith("+末行  \n\\ No newline at end of file\n"));
  assert.equal(readGit(root, ["config", "core.filemode", "false"]).status, 0);
  writeFileSync(workMode, "修改后\n");
  assert.doesNotMatch(memory.git().diff.split("未暂存\n")[1], /new mode/u);
});

test("Git 工作区差异按 Git 文本规则处理 CRLF，保留 -text 的换行改动", t => {
  const { config, put, open } = setup(t);
  const old = Array.from({ length: 20 }, (_, index) => `行 ${index + 1}\n`).join("");
  const crlf = (text: string) => text.replaceAll("\n", "\r\n");
  const text = put("system/USER.md", crlf(old));
  const opaque = put("system/PREFERENCES.md", old);
  put(".gitattributes", "system/PREFERENCES.md -text\n");
  assert.equal(readGit(config.root, ["init"]).status, 0);
  assert.equal(readGit(config.root, ["config", "core.autocrlf", "true"]).status, 0);
  assert.equal(readGit(config.root, ["add", "."]).status, 0);
  assert.equal(readGit(config.root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial"]).status, 0);
  writeFileSync(text, crlf(old.replace("行 11\n", "已改 11\n")));
  writeFileSync(opaque, crlf(old));
  const { diff } = open().git();
  assert.match(diff, /^--- a\/system\/USER\.md$/mu);
  const userPatch = diff.slice(diff.indexOf("--- a/system/USER.md"));
  assert.match(userPatch, /^-行 11\n\+已改 11$/mu);
  assert.doesNotMatch(userPatch, /^[-+]行 (?:1|20)$/mu);
  assert.match(diff, /\+行 20\r\n/u);
});

test("已入库 CRLF 在显式文本规则下转换，自动和禁用规则保持原始换行", t => {
  const { config, put, open } = setup(t);
  const { root } = config;
  const rules = new Map([
    ["system/USER.md", "text eol=crlf"],
    ["system/GLOSSARY.md", "text=auto eol=crlf"],
    ["system/PREFERENCES.md", "-text eol=crlf"],
    ["skills/explicit-eol/SKILL.md", "eol=lf"],
    ["skills/unspecified/SKILL.md", ""],
  ]);
  const original = "初始一\r\n初始二\r\n初始三\r\n";
  for (const path of rules.keys()) put(path, original);
  assert.equal(readGit(root, ["init"]).status, 0);
  assert.equal(readGit(root, ["config", "core.autocrlf", "false"]).status, 0);
  assert.equal(readGit(root, ["add", "."]).status, 0);
  assert.equal(readGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial"]).status, 0);
  put(".gitattributes", [...rules].filter(([, rule]) => rule).map(([path, rule]) => `${path} ${rule}\n`).join(""));
  assert.equal(readGit(root, ["config", "core.autocrlf", "true"]).status, 0);
  for (const path of rules.keys()) put(path, original.replace("初始二", "更新二"));

  const { diff, warnings } = open().git();
  assert.deepEqual(warnings, []);
  const patches = diff.split(/(?=^diff --git )/mu);
  for (const path of rules.keys()) {
    const native = readGit(root, ["diff", "--no-ext-diff", "--no-textconv", "--", path]);
    assert.equal(native.status, 0);
    const hunk = native.stdout.indexOf("\n@@ ");
    assert.ok(hunk > 0, path);
    const expected = native.stdout.slice(hunk);
    const patch = patches.find(text => text.startsWith(`diff --git a/${path} b/${path}\n`));
    assert.ok(patch, path);
    assert.equal(patch.slice(patch.indexOf("\n@@ ")), expected, path);
  }
});

test("大 Git 差异返回有界前缀并说明截断，清单只返回摘要元数据", t => {
  const { config, project, put, register, open } = setup(t);
  const root = config.root;
  register();
  const file = put("system/USER.md", "原文\n");
  put("projects/shared~mine/decisions/search.md", record("mine", "search", "仅藏正文的搜索词"));
  assert.equal(readGit(root, ["init"]).status, 0);
  assert.equal(readGit(root, ["add", "."]).status, 0);
  assert.equal(readGit(root, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial"]).status, 0);
  writeFileSync(file, "前缀保留\n" + "样本内容".repeat(93_000));
  const memory = open();
  const { diff, warnings } = memory.git();
  assert.match(diff, /前缀保留/u);
  assert.ok(Buffer.byteLength(diff) < 1_050_000);
  assert.ok(warnings.some(warning => warning.includes("输出上限")));
  const selected = memory.items(project, "仅藏正文的搜索词");
  assert.deepEqual(selected.items.map(item => item.id), ["search"]);
  assert.equal(selected.items[0].path, "projects/shared~mine/decisions/search.md");
  assert.match(selected.items[0].etag, /^[0-9a-f]{64}$/u);
  assert.ok(!Object.hasOwn(selected.items[0], "content") && !Object.hasOwn(selected.items[0], "body"));
});

test("直读等长同 mtime 编辑触发 409，跨项目、无有效项目元数据和非有效项禁止 Pin", t => {
  const { open, put, register, project, other, input } = setup(t);
  register();
  register("theirs");
  const user = put("system/USER.md", "规则甲");
  put("projects/shared~mine/CONVENTIONS.md", "本项目公约");
  put("projects/shared~mine/decisions/current.md", record("mine", "current", "检查主库是否工作",
    "paths: [src/server/store.ts]\n"));
  put("projects/shared~theirs/decisions/private.md", record("theirs", "private", "隔离的主库记录"));
  put("projects/shared~mine/decisions/future.md", record("mine", "future", "主库未来结论", "valid_from: 2090-01-01T00:00:00Z\n"));
  put("projects/shared~mine/decisions/expired.md", record("mine", "expired", "主库已经过时", "valid_until: 2010-01-01T00:00:00Z\n"));
  const memory = open();
  const preview = memory.compile(input());
  assert.match(preview.compiledPrompt, /规则甲[\s\S]+本项目公约[\s\S]+检查主库是否工作/);
  assert.doesNotMatch(preview.compiledPrompt, /隔离|未来|已经过时/);
  assert.deepEqual(preview.manifest.filtered.ineffective.map(item => item.id).sort(), ["expired", "future"]);
  for (const id of ["private", "future", "expired"]) {
    assert.throws(() => memory.compile(input({ context: { pinIds: [id] } })), { status: 422 });
  }
  const stat = statSync(user);
  writeFileSync(user, "规则乙");
  utimesSync(user, stat.atime, stat.mtime);
  assert.throws(() => memory.compile(input({ context: { previewDigest: preview.previewDigest } })),
    { status: 409, errorCode: "CONTEXT_PREVIEW_STALE" });
  put("projects/shared~mine/project.meta.json", JSON.stringify({ kind: "shared", memoryKey: "theirs" }));
  const mismatch = memory.compile(input());
  assert.match(mismatch.manifest.warnings[0], /身份冲突/);
  assert.doesNotMatch(mismatch.compiledPrompt, /公约|是否工作/);
  assert.throws(() => memory.compile(input({ context: { pinIds: ["current"] } })), { status: 422 });
  assert.equal(memory.items(project).projectKey, "shared~mine");
  assert.match(memory.compile(input({ project: other })).compiledPrompt, /隔离的主库记录/);
  assert.equal(memory.compile(input({ project: { ...project, memoryKey: "missing" } })).manifest.warnings.length, 0);
});

test("中文二字词、代码完整路径、有效前瞻意图及 1-hop 实体关系各自能命中", t => {
  const { open, put, register, input } = setup(t);
  register();
  put("projects/shared~mine/decisions/cjk.md", record("mine", "cjk", "将旧主库写入路径迁移到本地"));
  put("projects/shared~mine/facts/path.md", record("mine", "path", "数据写入要求",
    "paths: [src/server/storage/sqlite.ts]\n"));
  put("projects/shared~mine/facts/relation.md", record("mine", "relation", "需核对现有数据库连接",
    "entities: [storage-engine]\n"));
  put("projects/shared~mine/relations.yaml", "- from: dispatch-queue\n  to: storage-engine\n");
  put("intentions/active.yaml", `- id: reminder
  intent: 复核数据库迁移
  scope: global
  trigger: {type: keyword, value: 检查清单}
- id: future
  intent: 未到期提示
  scope: global
  valid_from: 2090-01-01T00:00:00Z
  trigger: {type: keyword, value: 检查清单}
- id: expired
  intent: 已到期提示
  scope: global
  valid_until: 2010-01-01T00:00:00Z
  trigger: {type: keyword, value: 检查清单}
`);
  const memory = open();
  const includes = (query: string, id: string) =>
    memory.compile(input({ query })).manifest.included.some(item => item.id === id);
  assert.equal(includes("主库", "cjk"), true);
  assert.equal(includes("src/server/storage/sqlite.ts", "path"), true);
  assert.equal(includes("dispatch-queue", "relation"), true);
  assert.equal(includes("检查清单", "reminder"), true);
  assert.equal(includes("检查清单", "future"), false);
  assert.equal(includes("检查清单", "expired"), false);
  assert.equal(memory.compile(input({ query: "完全没有关系" })).manifest.included.length, 0);
});

test("强向量匹配可单独通过召回门限，无关查询保持静默", t => {
  const { config, project, identity, source, put, register } = setup(t);
  register();
  const matches = Array.from({ length: 1000 }, (_, index) => `match${index}`).join(" ");
  const prefix = Array.from({ length: 220 }, (_, index) => `prefix${index}`).join(" ");
  put("projects/shared~mine/facts/vector.md", record("mine", "vector", matches));
  using db = new DatabaseSync(":memory:");
  const indexer = new MemoryIndexer(db, config.root, source);
  const { items, relations } = indexer.read(getProjectIdentity(project, identity.workstationUuid));
  const scope = "project:shared~mine";
  const query = `${prefix} ${matches}`;
  const ranked = indexer.ranks(items, query, scope);
  assert.equal(ranked.lexical.size, 0);
  assert.ok((ranked.vector.get("vector") ?? 0) >= 0.75);
  const options = { project, scope, toolId: "codex", relations, activityPaths: [], now: new Date().toISOString(),
    threshold: config.silenceThreshold };
  assert.equal(retrieveMemory(indexer, items, { ...options, query })[0].reason, undefined);
  assert.equal(retrieveMemory(indexer, items, { ...options, query: "unrelated phonetic timing" })[0].reason, "lowRelevance");
});

test("技术标签按词边界加分，中文标签可在连续文本中匹配", t => {
  const { config, project, identity, source, put, register } = setup(t);
  register();
  put("projects/shared~mine/facts/tagged.md", record("mine", "tagged", "技术备忘。",
    'tags: [".NET", "C++", "id", "登录超时"]\n'));
  using db = new DatabaseSync(":memory:");
  const indexer = new MemoryIndexer(db, config.root, source);
  const { items, relations } = indexer.read(getProjectIdentity(project, identity.workstationUuid));
  t.mock.method(indexer, "ranks", () => ({ lexical: new Map(), vector: new Map(), exact: new Map() }));
  const options = { project, scope: "project:shared~mine", toolId: "codex", relations, activityPaths: [],
    now: new Date().toISOString(), threshold: 0.1 };
  for (const query of ["use (.NET)", "用C++写", "inspect id", "排查登录超时", "socket.networkError 和 .NET"]) {
    const [match] = retrieveMemory(indexer, items, { ...options, query });
    assert.equal(match.score, 0.15, query);
    assert.equal(match.reason, undefined, query);
  }
  for (const query of ["socket.networkError", "use .NETCore", "abc++", "C++17", "adjust window width"]) {
    const [miss] = retrieveMemory(indexer, items, { ...options, query });
    assert.equal(miss.score, 0.03, query);
    assert.equal(miss.reason, "lowRelevance", query);
  }
});

test("长指令对共享标签只扫描一次，后续查询重新匹配", t => {
  const { config, project, identity, source, put, register } = setup(t);
  register();
  put("projects/shared~mine/facts/tagged.md", record("mine", "tagged", "技术备忘。", 'tags: [id]\n'));
  using db = new DatabaseSync(":memory:");
  const indexer = new MemoryIndexer(db, config.root, source);
  const { items: [item], relations } = indexer.read(getProjectIdentity(project, identity.workstationUuid));
  const items = Array.from({ length: 64 }, (_, index) => ({ ...item, id: `tagged-${index}` }));
  t.mock.method(indexer, "ranks", () => ({ lexical: new Map(), vector: new Map(), exact: new Map() }));
  const options = { project, scope: "project:shared~mine", toolId: "codex", relations, activityPaths: [],
    now: new Date().toISOString(), threshold: 0.1 };
  const query = "width log output ".repeat(3_200);
  const indexOf = String.prototype.indexOf;
  let scans = 0;
  const scan = t.mock.method(String.prototype, "indexOf", function (this: string, search: string, position?: number) {
    if (this === query && search === "id" && (position ?? 0) === 0) scans++;
    return indexOf.call(this, search, position);
  });
  const misses = retrieveMemory(indexer, items, { ...options, query });
  scan.mock.restore();
  assert.equal(misses.length, items.length);
  assert.ok(misses.every(candidate => candidate.score === 0.03 && candidate.reason === "lowRelevance"));
  assert.equal(scans, 1);
  const matches = retrieveMemory(indexer, items, { ...options, query: query + "id" });
  assert.equal(matches.length, items.length);
  assert.ok(matches.every(candidate => candidate.score === 0.15 && candidate.reason === undefined));
});

test("另一项目和同项目失效语料不改变可见范围的 BM25 与冻结上下文", t => {
  const { config, project, other, identity, source, open, input, put, register } = setup(t, false, { tokenBudget: 70 });
  register();
  register(other.memoryKey);
  put("projects/shared~mine/facts/x.md", record("mine", "x", "cedar"));
  put("projects/shared~mine/facts/y.md", record("mine", "y", "fern"));
  using db = new DatabaseSync(":memory:");
  const indexer = new MemoryIndexer(db, config.root, source);
  const memory = open();
  const a = getProjectIdentity(project, identity.workstationUuid);
  const b = getProjectIdentity(other, identity.workstationUuid);
  const query = "cedar fern";
  const rank = () => {
    const { items } = indexer.read(a);
    return [...indexer.ranks(items.filter(item => item.status === "active"), query, `project:${a.key}`).lexical];
  };
  const initialRank = rank();
  const initial = memory.compile(input({ query }));
  assert.equal(initialRank.length, 2);
  assert.equal(initial.manifest.included.length, 1);
  for (let number = 0; number < 16; number++) {
    put(`projects/shared~theirs/facts/record-${number}.md`, record("theirs", `record-${number}`, "cedar"));
    put(`projects/shared~mine/facts/expired-${number}.md`,
      record("mine", `expired-${number}`, "cedar").replace("status: active", "status: archived"));
  }
  indexer.read(b);
  memory.compile(input({ project: other, query }));
  assert.deepEqual(rank(), initialRank);
  const after = memory.compile(input({ query }));
  assert.deepEqual(after.manifest.included.map(item => item.id), initial.manifest.included.map(item => item.id));
  assert.equal(after.previewDigest, initial.previewDigest);
  for (let number = 0; number < 16; number++) {
    put(`projects/shared~mine/facts/local-${number}.md`, record("mine", `local-${number}`, "cedar"));
  }
  assert.equal(rank()[0][0], "y");
});

test("后台巡检跳过未改动正文，前台编译仍直接读取等长等 mtime 的编辑", t => {
  const { config, project, source, put, register, input } = setup(t);
  register();
  const file = put("projects/shared~mine/facts/note.md", record("mine", "note", "cedar " + "x".repeat(128 * 1024)));
  const before = statSync(file);
  const memory = new MemoryService(config, source, { projects: () => [project] });
  t.after(() => memory.close());
  memory.reconcile();
  const original = fs.readSync;
  let largeReads = 0;
  fs.readSync = ((...args: Parameters<typeof original>) => {
    const read = Reflect.apply(original, fs, args);
    if (read >= 128 * 1024) largeReads += read;
    return read;
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(() => { fs.readSync = original; syncBuiltinESMExports(); });
  memory.reconcile();
  assert.equal(largeReads, 0);
  memory.compile(input({ query: "cedar" }));
  assert.ok(largeReads >= 128 * 1024);
  largeReads = 0;
  writeFileSync(file, record("mine", "note", "birch " + "x".repeat(128 * 1024)));
  utimesSync(file, before.atime, before.mtime);
  memory.compile(input({ query: "birch" }));
  assert.ok(largeReads >= 128 * 1024);
  memory.reconcile();
  largeReads = 0;
  memory.reconcile();
  assert.equal(largeReads, 0);
  rmSync(file);
  memory.reconcile();
  assert.deepEqual(memory.items(project).items, []);
});

test("后台 Git 项目巡检允许其他回调先运行，重入和关闭不会继续扫描", async t => {
  const { config, dir, source, identity } = setup(t);
  const projects = ["one", "two"].map(id => {
    const cwd = join(dir, id);
    mkdirSync(cwd);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
    assert.equal(spawnSync("git", ["remote", "add", "origin", `https://git.example.org/team/${id}.git`], { cwd }).status, 0);
    return { id, cwd };
  });
  const memory = new MemoryService(config, source, { projects: () => projects });
  t.after(() => memory.close());
  memory.reconcile();
  let inspected = 0;
  const betweenProjects = Promise.withResolvers<number>();
  source.memoryIdentity = () => {
    if (++inspected === 1) void nextTurn().then(() => betweenProjects.resolve(inspected));
    return identity;
  };

  const sweep = memory.reconcileInBackground();
  const overlap = memory.reconcileInBackground();
  assert.equal(await betweenProjects.promise, 1);
  await Promise.all([sweep, overlap]);
  assert.equal(inspected, projects.length);

  const interrupted = memory.reconcileInBackground();
  await nextTurn();
  const inspectedBeforeClose = inspected;
  memory.close();
  await interrupted;
  assert.equal(inspected, inspectedBeforeClose);
});

test("旧派生 FTS 布局可重建，文件更新维持 rowid 且删除不留下命中", t => {
  const { config, open, put, register, input } = setup(t, true);
  register();
  const file = put("projects/shared~mine/decisions/note.md", record("mine", "note", "旧约束 cedarword"));
  const first = open();
  assert.match(first.compile(input({ query: "cedarword" })).compiledPrompt, /旧约束/);
  first.close();
  {
    using db = new DatabaseSync(config.indexDatabasePath);
    db.exec(`UPDATE memory_fts_code SET rowid = rowid + 100;
      UPDATE memory_fts_cjk SET rowid = rowid + 200;
      PRAGMA user_version = 0`);
  }
  const reopened = open();
  assert.match(reopened.compile(input({ query: "cedarword" })).compiledPrompt, /旧约束/);
  using db = new DatabaseSync(config.indexDatabasePath, { readOnly: true });
  const indexRow = () => db.prepare("SELECT id FROM memory_index_rows WHERE source_path LIKE '%/note.md'").get()?.id;
  const firstRow = indexRow();
  assert.equal(db.prepare("SELECT rowid FROM memory_fts_code WHERE title = 'note'").get()?.rowid, firstRow);
  writeFileSync(file, record("mine", "note", "新约束 mapleword"));
  assert.match(reopened.compile(input({ query: "mapleword" })).compiledPrompt, /新约束/);
  assert.equal(indexRow(), firstRow);
  assert.doesNotMatch(reopened.compile(input({ query: "cedarword" })).compiledPrompt, /旧约束/);
  rmSync(file);
  assert.equal(reopened.compile(input({ query: "mapleword" })).manifest.included.length, 0);
  for (const table of ["memory_fts_code", "memory_fts_cjk"]) {
    assert.equal(db.prepare(`SELECT count(*) AS present FROM ${table} WHERE rowid = ?`).get(firstRow!)?.present, 0);
  }
});

test("固定材料字节上限只限制自动记忆，续聊只注入固定的新有效记忆", t => {
  const { open, put, register, input } = setup(t);
  register();
  put("system/USER.md", "全局约束");
  put("projects/shared~mine/facts/old.md", record("mine", "old", "以前的主库方案"));
  put("projects/shared~mine/facts/new.md", record("mine", "new", "本次的主库决定"));
  const memory = open();
  const atLimit = "a".repeat(handoffPromptByteLimit);
  assert.equal(memory.compile(input({ prompt: atLimit, hasMaterial: true })).compiledPrompt, atLimit);
  assert.ok(Buffer.byteLength(memory.compile(input({ prompt: atLimit, hasMaterial: false })).compiledPrompt) > handoffPromptByteLimit);
  const mounted = memory.compile(input({ query: "主库", context: { excludeIds: ["new"] } }));
  const delta = memory.compile(input({ mode: "resume", history: [mounted.manifest],
    context: { pinIds: ["old", "new"] }, prompt: "继续" }));
  assert.match(delta.compiledPrompt, /增量上下文更新[\s\S]+本次的主库决定[\s\S]+继续/);
  const compact = memory.compile(input({ mode: "resume", history: [mounted.manifest],
    context: { pinIds: ["old", "new"] }, prompt: "/compact" }));
  assert.equal(compact.compiledPrompt, "/compact");
  assert.equal(compact.manifest.included.length, 0);
  assert.doesNotMatch(delta.compiledPrompt, /全局约束|以前的主库方案/);
  put("projects/shared~mine/facts/old.md", record("mine", "old", "以前的主库方案", "valid_until: 2010-01-01T00:00:00Z\n"));
  const expired = memory.compile(input({ mode: "fork", history: [mounted.manifest], prompt: "继续" }));
  assert.equal(expired.compiledPrompt, "继续");
  assert.match(expired.manifest.warnings[0], /仍可能残留/);
});

test("自动入库来源可读，编译和人工剔除都保留来源标记", t => {
  const { open, put, register, input, project } = setup(t);
  register();
  put("projects/shared~mine/facts/dream-provenance.md", record("mine", "dream-provenance", "主库项目报告",
    "trust: tool_output\nadmitted_by: auto_review\nadmitted_model: reviewer-v1\n").replace("kind: decision", "kind: fact"));
  const memory = open();
  const item = memory.items(project).items.find(item => item.id === "dream-provenance");
  assert.equal(item?.admittedBy, "auto_review");
  assert.equal(item?.admittedModel, "reviewer-v1");
  const pinned = memory.compile(input({ context: { pinIds: ["dream-provenance"] } }));
  assert.equal(pinned.manifest.included.find(item => item.id === "dream-provenance")?.admittedBy, "auto_review");
  assert.match(pinned.compiledPrompt, /工具报告（仅供参考）/u);
  const excluded = memory.compile(input({ context: { excludeIds: ["dream-provenance"] } }));
  assert.equal(excluded.manifest.filtered.excluded.find(item => item.id === "dream-provenance")?.admittedBy, "auto_review");
});

test("L1 补扫按逐任务 revision 刷新，单列待核对及中断，排除排队取消", t => {
  const { open, tasks, identity, source } = setup(t, true);
  let historyReads = 0;
  const history = source.memoryTask;
  source.memoryTask = taskId => { historyReads++; return history(taskId); };
  const time = new Date().toISOString();
  const assignment = (assignmentId: string, state: string,
    rest: Partial<MemoryTask["assignments"][number]> = {}): MemoryTask["assignments"][number] => ({
    assignmentId, state, toolId: "codex", instruction: "task", error: null, cancelledAt: null,
    resolution: null, failureStage: null, startedAt: time, finishedAt: time, ...rest,
  });
  const make = (taskId: string, revision: number, assignments: MemoryTask["assignments"]): MemoryTask => ({
    task: { taskId, projectId: "p", objective: "goal", createdAt: time }, revision, assignments,
  });
  tasks.set("a", make("a", 100, [assignment("cancelled", "interrupted", { cancelledAt: time }),
    assignment("interrupted", "interrupted"), assignment("failed", "failed"),
    assignment("verification", "needs_check"), assignment("success", "succeeded", {
      deliveryEvidence: { files: ["src/db.ts"], tests: [{ label: "pnpm test", status: "completed" }], truncated: true },
    })]));
  tasks.set("b", make("b", 5, []));
  const memory = open();
  memory.reconcile();
  const readsAfterReconcile = historyReads;
  const state = memory.taskState("a")!;
  assert.equal(historyReads, readsAfterReconcile, "revision 未变化时不加载派发历史");
  assert.deepEqual(state.failedAttempts.map(item => item.assignmentId), ["failed"]);
  assert.deepEqual(state.interruptedAttempts.map(item => item.assignmentId), ["interrupted"]);
  assert.deepEqual(state.pendingVerification.map(item => item.assignmentId), ["verification"]);
  assert.equal(state.reportedDelivery[0].truncated, true);
  assert.equal(state.reportedDelivery[0].tests[0].exitCode, undefined);
  assert.equal(state.pendingVerification[0].evidenceRef, `wr://${identity.workstationUuid}/task/a/assignment/verification`);
  tasks.set("b", make("b", 7, [assignment("new-failure", "failed")]));
  tasks.delete("a");
  memory.reconcile();
  assert.equal(memory.taskState("a"), null);
  assert.equal(memory.taskState("b")!.failedAttempts[0].assignmentId, "new-failure");
});

test("升级旧派生缓存后，L1 的四类观察按完整项目身份筛选，历史仍可查阅", t => {
  const { config, open, tasks, identity, project, other, input, register } = setup(t, true);
  register();
  const current = getProjectIdentity(project, identity.workstationUuid);
  const former = getProjectIdentity(other, identity.workstationUuid);
  const mismatched = { key: current.key, metadata: former.metadata };
  const recordedAt = new Date().toISOString();
  const taskId = "mixed";
  const buckets = ["succeeded", "failed", "interrupted", "needs_check"];
  function observations(label: string, projectIdentity?: ProjectIdentity): MemoryTask["assignments"] {
    return buckets.map(state => ({
      assignmentId: `${label}-${state}`, state, toolId: "codex", instruction: `${label} ${state}`,
      error: null, cancelledAt: null, resolution: null, failureStage: null, startedAt: recordedAt, finishedAt: recordedAt,
      projectIdentity, ...(state === "succeeded" ? { deliveryEvidence: { files: [`${label}.ts`], tests: [], truncated: false } } : {}),
    }));
  }
  tasks.set(taskId, {
    task: { taskId, projectId: project.id, objective: "工作", createdAt: recordedAt },
    revision: 4,
    assignments: [...observations("unknown"), ...observations("former", former), ...observations("mismatched", mismatched),
      ...observations("current", current)],
  });
  const before = open();
  const oldState = before.taskState(taskId);
  assert.equal(oldState?.reportedDelivery.length, 4);
  before.close();
  using obsolete = new DatabaseSync(config.indexDatabasePath);
  obsolete.prepare("UPDATE task_working_state SET state_json = ? WHERE task_id = ?").run(JSON.stringify(oldState), taskId);
  obsolete.exec("PRAGMA user_version = 2");

  const after = open();
  const compiled = after.compile(input({ taskId }));
  for (const expected of ["current.ts", "current failed", "current interrupted", "current needs_check"]) {
    assert.ok(compiled.compiledPrompt.includes(expected), expected);
  }
  assert.doesNotMatch(compiled.compiledPrompt, /(?:unknown|former|mismatched)[-. ]/u);
  const item = compiled.manifest.included.find(entry => entry.layer === "L1");
  assert.deepEqual(item?.evidenceRefs.map(ref => ref.split("/").at(-1)),
    buckets.map(state => `current-${state}`));
  assert.deepEqual(after.taskState(taskId), oldState);
});

test("另一主库连接在历史和 revision 之间提交时，L1 重查不会沿用旧状态", t => {
  const { dir, config } = setup(t);
  const store = new Store(join(dir, "writer.sqlite"), false);
  t.after(() => store.close());
  using concurrent = new DatabaseSync(join(dir, "writer.sqlite"));
  const memory = new MemoryService(config, store);
  t.after(() => memory.close());
  const { taskId, assignmentId } = store.createTask("p", "codex", "goal");
  const connection = store.memoryWriteDatabase();
  let readAssignments = false;
  let committed = false;
  connection.setAuthorizer((action, table, column) => {
    if (action === constants.SQLITE_READ && table === "assignments") readAssignments = true;
    if (readAssignments && !committed && action === constants.SQLITE_READ && table === "task_revisions" && column === "revision") {
      concurrent.prepare("UPDATE assignments SET state = 'failed', error = 'other connection' WHERE id = ?").run(assignmentId);
      committed = true;
    }
    return constants.SQLITE_OK;
  });
  try { assert.equal(memory.taskState(taskId)?.failedAttempts.length, 0); }
  finally { connection.setAuthorizer(null); }
  assert.equal(committed, true);
  memory.reconcile();
  assert.equal(memory.taskState(taskId)?.failedAttempts[0]?.assignmentId, assignmentId);
});

test("分叉仅继承分叉时已送达的父上下文，未送达的固定内容可重试", t => {
  const { open, input, put, register } = setup(t);
  register();
  put("projects/shared~mine/decisions/first.md", record("mine", "first", "已送达原会话"));
  put("projects/shared~mine/decisions/later.md", record("mine", "later", "随后才加入父会话"));
  put("projects/shared~mine/decisions/retry.md", record("mine", "retry", "发送前失败后重试"));
  const memory = open();
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const scope = "scope";
  const freeze = (pinIds: string[]): FreezeContext => draft => memory.compile(input({
    ...draft, query: "无关话题", context: { pinIds },
  }));
  const { taskId, assignmentId } = store.createTask("p", "codex", "原会话", {
    scope, sessionId: "parent", resumeFromAssignmentId: null,
  }, undefined, undefined, undefined, undefined, freeze(["first"]));
  assert.equal(store.claim()?.assignmentId, assignmentId);
  store.succeed(assignmentId, "done", { id: "parent", scope });
  const parent = { scope, sessionId: "parent", resumeFromAssignmentId: null };
  const attempt = store.enqueue(taskId, "codex", "恢复失败", null, parent, undefined, undefined, undefined, undefined,
    { freezeContext: freeze(["retry"]) }).assignmentId;
  assert.equal(store.claim()?.assignmentId, attempt);
  store.fail(attempt, "失败", false, undefined, "resuming_session");
  assert.equal(store.assignmentContext(taskId, attempt)?.sendStatus, "frozen");
  const fork = { scope, sessionId: null, resumeFromAssignmentId: null, forkFromAssignmentId: attempt };
  const branchPreview = store.previewDispatch(taskId, "codex", "分叉", null, fork, undefined, undefined,
    { freezeContext: freeze(["first", "retry"]) });
  assert.deepEqual(branchPreview.manifest.included.map(item => item.id), ["retry"]);
  const branch = store.enqueue(taskId, "codex", "分叉", null, fork, undefined, undefined, undefined, undefined,
    { freezeContext: freeze([]) }).assignmentId;
  assert.equal(store.claim()?.assignmentId, branch);
  store.beginFork(attempt, branch);
  store.recordFork(attempt, branch, "branch");
  store.succeed(branch, "branched", { id: "branch", scope });
  const later = store.enqueue(taskId, "codex", "继续父会话", null, parent, undefined, undefined, undefined, undefined,
    { freezeContext: freeze(["later"]) }).assignmentId;
  assert.equal(store.claim()?.assignmentId, later);
  store.succeed(later, "later", { id: "parent", scope });
  put("projects/shared~mine/decisions/first.md", record("mine", "first", "已送达原会话", "valid_until: 2010-01-01T00:00:00Z\n"));
  const continued = store.previewDispatch(taskId, "codex", "继续分支", null, { ...parent, sessionId: "branch" },
    undefined, undefined, { freezeContext: freeze(["later"]) });
  assert.match(continued.manifest.warnings.join("\n"), /仍可能残留/);
  assert.deepEqual(continued.manifest.included.map(item => item.id), ["later"]);
});

test("默认由工具处理 AGENTS.md，按工具显式注入仍受项目身份隔离", t => {
  const { project, open, put, register, input } = setup(t, false, { injectRepoAgentsMdTools: ["codex"] });
  register();
  writeFileSync(join(project.cwd, "AGENTS.md"), "原生公约");
  const memory = open();
  assert.match(memory.compile(input()).compiledPrompt, /原生公约/);
  assert.doesNotMatch(memory.compile(input({ toolId: "hermes" })).compiledPrompt, /原生公约/);
  put("projects/shared~mine/project.meta.json", JSON.stringify({ kind: "shared", memoryKey: "another" }));
  assert.doesNotMatch(memory.compile(input()).compiledPrompt, /原生公约/);
});

test("离线评测复用语料快照，隔离项目作用域和各目录的 AGENTS.md", t => {
  const { config, dir, source, identity, project, other, register, put, open, input } =
    setup(t, false, { injectRepoAgentsMdTools: ["codex"] });
  const shared = { ...project, id: "shared", cwd: join(dir, "shared") };
  mkdirSync(shared.cwd);
  register();
  register(other.memoryKey);
  put("system/USER.md", "快照全局规则");
  const mine = put("projects/shared~mine/facts/memory.md", record("mine", "sample", "快照项目记忆 橙色灯塔"));
  put("projects/shared~theirs/facts/memory.md", record("theirs", "sample", "另一项目记忆 橙色灯塔"));
  writeFileSync(join(project.cwd, "AGENTS.md"), "第一个目录公约");
  writeFileSync(join(shared.cwd, "AGENTS.md"), "第二个目录公约");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const compile = createContextSnapshotCompiler(config, new MemoryIndexer(db, config.root, source));
  const assess = (target: typeof project, toolId = "codex") => compile(
    getProjectIdentity(target, identity.workstationUuid), input({ project: target, toolId, query: "橙色灯塔" }),
  );

  const first = assess(project);
  assert.match(first.compiledPrompt, /第一个目录公约/);
  assert.match(first.compiledPrompt, /快照项目记忆/);
  writeFileSync(mine, record("mine", "sample", "在线更新记忆 橙色灯塔"));
  writeFileSync(join(project.cwd, "AGENTS.md"), "在线更新公约");
  put("system/USER.md", "在线更新全局规则");

  const second = assess(shared);
  assert.match(second.compiledPrompt, /第二个目录公约/);
  assert.match(second.compiledPrompt, /快照项目记忆/);
  assert.doesNotMatch(second.compiledPrompt, /第一个目录公约|在线更新/);
  const isolated = assess(other, "hermes");
  assert.match(isolated.compiledPrompt, /另一项目记忆/);
  assert.match(isolated.compiledPrompt, /快照全局规则/);
  assert.doesNotMatch(isolated.compiledPrompt, /快照项目记忆|目录公约/);
  assert.doesNotMatch(assess(project, "hermes").compiledPrompt, /目录公约/);
  assert.equal(assess(project).compiledPrompt, first.compiledPrompt);

  const online = open().compile(input({ query: "橙色灯塔" }));
  assert.match(online.compiledPrompt, /在线更新公约/);
  assert.match(online.compiledPrompt, /在线更新记忆/);
  assert.match(online.compiledPrompt, /在线更新全局规则/);
});

test("独立审稿固定用户规则、偏好和项目公约，按改动路径召回记忆", t => {
  const { put, register, open, input } = setup(t, false, { injectRepoAgentsMdTools: ["codex"] });
  register();
  put("system/USER.md", "用户规则内容");
  put("system/PREFERENCES.md", "偏好正文不匹配查询");
  put("projects/shared~mine/CONVENTIONS.md", "项目公约内容");
  put("projects/shared~mine/facts/review-decision.md",
    record("mine", "review-decision", "改动路径命中的项目决策", "paths: [src/changed.ts]\n"));
  put("projects/shared~mine/facts/automatic.md",
    record("mine", "automatic", "这条事实不参与审稿", "paths: [src/changed.ts]\n").replace("kind: decision", "kind: fact"));
  const memory = open();
  const review = input({ mode: "review", query: "unrelated", reviewChangedPaths: ["src/CHANGED.ts"], prompt: "待审内容" });
  const codex = memory.compile(review);
  assert.match(codex.compiledPrompt,
    /<review_rubric>[\s\S]*用户规则内容[\s\S]*偏好正文不匹配查询[\s\S]*项目公约内容[\s\S]*<\/review_rubric>[\s\S]*<relevant_project_memory>[\s\S]*改动路径命中的项目决策/u);
  assert.equal(codex.manifest.included.find(item => item.path === "system/PREFERENCES.md")?.static, true);
  assert.equal(codex.manifest.filtered.excluded.find(item => item.id === "automatic")?.reason, "审稿模式不召回此类记忆");
  const explicit = memory.compile({ ...review, context: { excludeIds: ["automatic"] } });
  assert.equal(explicit.manifest.filtered.excluded.find(item => item.id === "automatic")?.reason, undefined);
  const markdown = memory.compile({ ...review, toolId: "hermes" });
  assert.match(markdown.compiledPrompt, /## 审稿红线（Review Rubric）[\s\S]*## 相关项目决策与踩坑/u);
  assert.doesNotMatch(memory.compile({ ...review, reviewChangedPaths: [] }).compiledPrompt, /改动路径命中的项目决策/u);
  assert.doesNotMatch(memory.compile(input({ query: "unrelated" })).compiledPrompt, /偏好正文不匹配查询/u);
  assert.equal(memory.compile({ ...review, context: { enabled: false } }).compiledPrompt, "待审内容");
});

test("轨迹区分暂缺或同步中的元数据和确认的项目身份漂移", t => {
  const { config, identity, project, register, put } = setup(t);
  const current = getProjectIdentity(project, identity.workstationUuid);
  const check = () => checkTrajectoryProject(config.root, current);
  const path = register();
  assert.equal(check(), true);
  rmSync(path);
  assert.throws(check, { status: 503, errorCode: "MEMORY_PROJECT_UNAVAILABLE" });
  assert.equal(checkProjectIdentity(config.root, current).valid, false);
  put("projects/shared~mine/project.meta.json", "{");
  assert.throws(check, { status: 503, errorCode: "MEMORY_PROJECT_UNAVAILABLE" });
  put("projects/shared~mine/project.meta.json", JSON.stringify({ kind: "shared", memoryKey: "other" }));
  assert.equal(check(), false);
  register();
  assert.equal(check(), true);
});
