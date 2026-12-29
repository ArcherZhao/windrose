import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { basename, delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createApp, type ServiceConfig } from "./main.ts";
import { fixture, remoteRequests, requests, tlsFixture } from "./main.test-fixture.ts";
import { projectChangesBudget } from "./project-changes.ts";
import { deviceWorkstationRoutes } from "./remote-workstations.ts";
import { gitReadBudget } from "./worktree-snapshot.ts";

// These tests check what is collected, not the time budget. The limit for a single command must not apply here.
gitReadBudget.timeMs = 0;
projectChangesBudget.timeMs = 30_000;

const gitIn = (cwd: string) => (...args: string[]) => execFileSync("git",
  ["-C", cwd, "-c", "user.name=Windrose", "-c", "user.email=windrose@example.invalid", ...args], { stdio: "pipe" }).toString().trim();

async function setup(t: TestContext, { init = true, edit }: { init?: boolean; edit?: (config: ServiceConfig, base: string) => void } = {}) {
  const config = await fixture(t);
  const base = dirname(config.databasePath);
  const cwd = join(base, "repo");
  await mkdir(cwd);
  config.projects = [{ id: "test", name: "Test", cwd }];
  edit?.(config, base);
  const git = gitIn(cwd);
  if (init) git("init", "-q", "-b", "trunk");
  const app = await createApp(config);
  t.after(() => app.close());
  const request = requests(await app.listen({ host: "127.0.0.1", port: 0 }));
  const read = async (path: string) => {
    const response = await request(path);
    return { status: response.status, data: await response.json() };
  };
  const list = (query: Record<string, string> = {}) => read("/api/projects/test/changes?" + new URLSearchParams(query));
  const file = (query: Record<string, string>) => read("/api/projects/test/changes/file?" + new URLSearchParams(query));
  const put = (name: string, value: string | Buffer) => writeFile(join(cwd, name), value);
  return { base, cwd, git, put, list, file, request };
}

const brief = (files: { path: string; status: string; untracked: boolean; added: number | null; removed: number | null }[]) =>
  files.map(file => [file.untracked ? "?" : file.status, file.path, file.added, file.removed]);

test("列出未提交改动，按文件读取差异，且不刷新索引", async t => {
  const { cwd, git, put, list, file, request } = await setup(t);
  for (const name of ["staged.txt", "edited.txt", "gone.txt", "[a]*.txt"]) await put(name, "seed\n");
  await put("asset.bin", Buffer.from([0, 1]));
  await put("run.sh", "echo\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  assert.deepEqual((await list()).data.selected.files, []);

  await put("staged.txt", "seed\nmore\n");
  git("add", "staged.txt");
  await put("edited.txt", "changed\n");
  await put("[a]*.txt", "glob\n");
  await rm(join(cwd, "gone.txt"));
  await put("asset.bin", Buffer.from([0, 2, 3]));
  await put("new.txt", "one\ntwo\n");
  await put("new.bin", Buffer.from([0, 1]));
  await symlink("/etc/hosts", join(cwd, "link"));
  const index = join(cwd, ".git", "index");
  const before = [await readFile(index), (await stat(index, { bigint: true })).mtimeNs];

  const { status, data } = await list();
  assert.equal(status, 200);
  assert.equal(data.selected.base, "head");
  assert.deepEqual(brief(data.selected.files), [
    ["M", "[a]*.txt", 1, 1], ["M", "asset.bin", null, null], ["M", "edited.txt", 1, 1], ["D", "gone.txt", 0, 1],
    ["?", "link", null, null], ["?", "new.bin", null, null], ["?", "new.txt", null, null], ["M", "staged.txt", 1, 0]]);
  assert.equal(data.selected.files[1].binary, true);
  assert.deepEqual(data.roots.map((root: { kind: string; branch: string }) => [root.kind, root.branch]), [["project", "trunk"]]);

  const { root, selected: { baseCommit } } = data;
  const read = async (path: string) => (await file({ root, baseCommit, path })).data;
  assert.match((await read("staged.txt")).text, /^diff --git [\s\S]*\+more\n$/u);
  assert.match((await read("gone.txt")).text, /^-seed$/mu);
  // The name is a path, never a pattern.
  assert.equal((await read("[a]*.txt")).text.match(/^diff --git/gmu).length, 1);
  assert.deepEqual(await read("new.txt"), { kind: "added", text: "one\ntwo\n" });
  for (const path of ["asset.bin", "new.bin", "link"]) {
    const entry = await read(path);
    assert.equal(entry.kind, "notice");
    assert.doesNotMatch(JSON.stringify(entry), /localhost/u);
  }
  assert.equal((await file({ root, baseCommit, path: "run.sh" })).status, 404);
  assert.equal((await file({ root, baseCommit, path: "*.txt" })).status, 404);
  for (const path of ["../service.sqlite", "/etc/hosts", "./new.txt"]) {
    assert.equal((await file({ root, baseCommit, path })).status, 400);
  }
  assert.deepEqual([await readFile(index), (await stat(index, { bigint: true })).mtimeNs], before);
  assert.equal((await request("/api/projects/test/changes", undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);

  git("commit", "-qam", "next");
  const stale = await file({ root, baseCommit, path: "new.txt" });
  assert.deepEqual([stale.status, stale.data.errorCode], [409, "PROJECT_CHANGES_STALE"]);
});

test("没有提交的仓库以空树为基准，超大文件和超限列表只给出说明", async t => {
  const { git, put, list, file, cwd } = await setup(t);
  await put("a.txt", "staged\n");
  git("add", "a.txt");
  await put("huge.txt", "x\n".repeat(300_000));
  const { data: { root, selected } } = await list();
  assert.deepEqual(brief(selected.files), [["A", "a.txt", 1, 0], ["?", "huge.txt", null, null]]);
  assert.match((await file({ root, baseCommit: selected.baseCommit, path: "a.txt" })).data.text, /^\+staged$/mu);
  assert.match((await file({ root, baseCommit: selected.baseCommit, path: "huge.txt" })).data.text, /512 KB/u);
  git("add", ".");
  assert.match((await file({ root, baseCommit: selected.baseCommit, path: "huge.txt" })).data.text, /512 KB/u);
  await mkdir(join(cwd, "many"));
  await Promise.all(Array.from({ length: 1000 }, (_, index) => put(`many/${index}`, "")));
  const many = (await list()).data.selected;
  assert.equal(many.files.length, 1000);
  assert.equal(many.truncated, true);
});

test("工作树默认相对主工作树对比，包含已提交和未提交的改动", async t => {
  const { base, cwd, git, put, list, file } = await setup(t);
  await put("shared.txt", "seed\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  const inner = join(cwd, ".worktrees", "feature");
  const outer = join(base, "outer");
  git("worktree", "add", "-q", "-b", "feature", inner);
  git("worktree", "add", "-q", "--detach", outer);
  const work = gitIn(inner);
  await writeFile(join(inner, "committed.txt"), "done\n");
  work("add", ".");
  work("commit", "-qm", "work");
  await writeFile(join(inner, "shared.txt"), "draft\n");
  // The fork point stays the base after the main worktree moves on.
  await put("later.txt", "later\n");
  git("add", "later.txt");
  git("commit", "-qm", "later");

  const own = (await list()).data;
  // Git sorts linked worktrees by path.
  assert.deepEqual(own.roots.map((root: { path: string; kind: string; branch: string | null; main: boolean }) =>
    [root.path, root.kind, root.branch, root.main]),
  [[cwd, "project", "trunk", true], [outer, "worktree", null, false], [inner, "worktree", "feature", false]]);
  // The worktree inside the project has its own entry and is not an untracked file.
  assert.deepEqual(own.selected.files, []);
  assert.equal(own.selected.mainLabel, null);

  const { data } = await list({ root: inner });
  assert.deepEqual([data.selected.base, data.selected.mainLabel, data.selected.ahead], ["main", "trunk", true]);
  assert.deepEqual(brief(data.selected.files), [["A", "committed.txt", 1, 0], ["M", "shared.txt", 1, 1]]);
  assert.match((await file({ root: inner, baseCommit: data.selected.baseCommit, path: "committed.txt" })).data.text, /^\+done$/mu);
  assert.deepEqual(brief((await list({ root: inner, base: "head" })).data.selected.files), [["M", "shared.txt", 1, 1]]);
  assert.equal((await list({ root: outer })).data.selected.ahead, false);

  work("checkout", "-q", "--orphan", "island");
  work("commit", "-qm", "island");
  const island = (await list({ root: inner })).data.selected;
  assert.deepEqual([island.base, island.mainLabel], ["head", null]);

  for (const root of [base, join(cwd, ".git"), inner + "/."]) {
    assert.equal((await list({ root })).status, 404);
  }
  await rm(outer, { recursive: true });
  assert.equal((await list()).data.roots[1].available, false);
  const missing = await list({ root: outer });
  assert.deepEqual([missing.status, missing.data.errorCode], [404, "PROJECT_CHANGES_ROOT_MISSING"]);
});

test("项目是仓库子目录时只看对应子目录，额外目录与工作树去重", async t => {
  const additional: string[] = [];
  const { base, cwd, git, put, list } = await setup(t, { init: false, edit(config, directory) {
    config.projects[0].cwd = join(directory, "repo", "app");
    additional.push(join(directory, "side", "app"), join(directory, "plain"));
    config.projects[0].additionalDirectories = additional;
    for (const path of [config.projects[0].cwd, ...additional]) execFileSync("mkdir", ["-p", path]);
  } });
  git("init", "-q", "-b", "trunk");
  await put("root.txt", "seed\n");
  await put("app/in.txt", "seed\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  await rm(join(base, "side"), { recursive: true });
  git("worktree", "add", "-q", "-b", "side", join(base, "side"));
  for (const root of [cwd, join(base, "side")]) {
    await writeFile(join(root, "root.txt"), "outside\n");
    await writeFile(join(root, "app/in.txt"), "inside\n");
  }
  const { data } = await list();
  assert.deepEqual(brief(data.selected.files), [["M", "in.txt", 1, 1]]);
  assert.deepEqual(data.roots.map((root: { path: string; kind: string }) => [root.path, root.kind]),
    [[join(cwd, "app"), "project"], [additional[0], "worktree"], [additional[1], "additional"]]);
  assert.deepEqual(brief((await list({ root: additional[0] })).data.selected.files), [["M", "in.txt", 1, 1]]);
  assert.equal((await list({ root: additional[1] })).data.selected, null);
});

test("主条目是裸仓库时不提供主工作树对比", async t => {
  const { base, cwd, list } = await setup(t, { init: false });
  const seed = join(base, "seed");
  await mkdir(seed);
  const git = gitIn(seed);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "seed");
  git("clone", "-q", "--bare", seed, join(base, "bare.git"));
  await rm(cwd, { recursive: true });
  gitIn(join(base, "bare.git"))("worktree", "add", "-q", "-b", "work", cwd);
  const { data } = await list();
  assert.deepEqual(data.roots.map((root: { path: string }) => root.path), [cwd]);
  assert.deepEqual([data.selected.base, data.selected.mainLabel], ["head", null]);
});

test("git 目录在别处的仓库和子模块不会多出一个工作树", async t => {
  const { base, cwd, git, put, list } = await setup(t, { init: false });
  git("init", "-q", "-b", "trunk", "--separate-git-dir", join(base, "store.git"));
  await put("a.txt", "seed\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  const linked = join(cwd, "linked");
  git("worktree", "add", "-q", "-b", "work", linked);
  const { data } = await list();
  assert.deepEqual(data.roots.map((root: { path: string; branch: string }) => [root.path, root.branch]), [[cwd, "trunk"], [linked, "work"]]);
  assert.deepEqual([data.selected.base, data.selected.mainLabel], ["head", null]);
  // The main entry still supplies the comparison.
  assert.equal((await list({ root: linked })).data.selected.mainLabel, "trunk");
  git("worktree", "remove", linked);

  const parent = join(base, "parent");
  await mkdir(parent);
  gitIn(parent)("init", "-q");
  gitIn(parent)("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", cwd, "sub");
  await rm(cwd, { recursive: true });
  await rename(parent, cwd);
  const module = await setup(t, { init: false, edit(config) { config.projects[0].cwd = join(cwd, "sub"); } });
  const inside = (await module.list()).data;
  assert.deepEqual(inside.roots.map((root: { path: string }) => root.path), [join(cwd, "sub")]);
  assert.deepEqual([inside.hiddenWorktrees, inside.selected.base, inside.selected.files], [0, "head", []]);
});

test("外部过滤器文件标为无法核验，属性查询超时或失败时如实报错", async t => {
  const { base, git, put, list, file } = await setup(t);
  await put(".gitattributes", "*.big filter=custom\n");
  await put("a.big", "seed\n");
  await put("b.txt", "seed\n");
  git("add", ".");
  git("commit", "-qm", "seed");
  git("config", "filter.custom.clean", "cat");
  await put("a.big", "changed\n");
  await put("b.txt", "changed\n");
  const { data: { root, selected } } = await list();
  assert.deepEqual(selected.files.map((entry: { path: string; unverified: boolean; added: number | null }) =>
    [entry.path, entry.unverified, entry.added]), [["a.big", true, null], ["b.txt", false, 1]]);
  const read = (path: string) => file({ root, baseCommit: selected.baseCommit, path });
  assert.match((await read("a.big")).data.text, /外部 Git 过滤器/u);

  // Only the attribute lookup fails, so no file may be blamed on a filter.
  const real = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const bin = join(base, "bin");
  await mkdir(bin);
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  try {
    for (const [action, code, budget] of [["exec sleep 20", "PROJECT_CHANGES_TIMEOUT", 3000], ["exit 3", "PROJECT_CHANGES_UNAVAILABLE", 30_000]] as const) {
      await writeFile(join(bin, "git"), `#!/bin/sh\ncase "$*" in *check-attr*) ${action};; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
      projectChangesBudget.timeMs = budget;
      for (const response of [await list(), await read("b.txt")]) {
        assert.deepEqual([response.status, response.data.errorCode], [503, code]);
      }
    }
  } finally {
    process.env.PATH = path;
    projectChangesBudget.timeMs = 30_000;
  }
});

test("超时、仓库损坏和非仓库分别返回，不混淆", async t => {
  const { base, cwd, git, list } = await setup(t, { init: false });
  assert.deepEqual([(await list()).status, (await list()).data.selected], [200, null]);
  git("init", "-q");
  projectChangesBudget.timeMs = 0;
  try {
    const slow = await list();
    assert.deepEqual([slow.status, slow.data.errorCode, slow.data.error], [503, "PROJECT_CHANGES_TIMEOUT", "读取 Git 改动超时，请稍后重试"]);
  } finally {
    projectChangesBudget.timeMs = 30_000;
  }
  await rename(join(cwd, ".git"), join(base, "moved"));
  await writeFile(join(cwd, ".git"), "gitdir: /nonexistent\n");
  const broken = await list();
  assert.deepEqual([broken.status, broken.data.errorCode, broken.data.error],
    [503, "PROJECT_CHANGES_UNAVAILABLE", "无法读取 Git 仓库，请在工作机上检查该目录"]);
});

test("伪造的工作树元数据不能指向其他仓库", async t => {
  const { base, cwd, git, list } = await setup(t);
  git("commit", "-q", "--allow-empty", "-m", "seed");
  const linked = join(base, "linked");
  const other = join(base, "other");
  git("worktree", "add", "-q", "--detach", linked);
  await mkdir(other);
  gitIn(other)("init", "-q");
  await writeFile(join(other, "secret.txt"), "secret\n");
  await writeFile(join(cwd, ".git", "worktrees", "linked", "gitdir"), join(other, ".git") + "\n");
  assert.ok((await list()).data.roots.some((root: { path: string }) => root.path === other));
  const forged = await list({ root: other });
  assert.deepEqual([forged.status, forged.data.errorCode], [503, "PROJECT_CHANGES_UNAVAILABLE"]);
});

test("私密文件及已删除的私密文件不出现在列表和正文中", async t => {
  const { cwd, git, put, list, file } = await setup(t, { edit(config, base) {
    config.databasePath = join(base, "repo", "data", "service.sqlite");
    execFileSync("mkdir", ["-p", dirname(config.databasePath)]);
  } });
  await put("data/old.txt", "old\n");
  await put("ok.txt", "ok\n");
  git("add", "data/old.txt", "ok.txt");
  git("commit", "-qm", "seed");
  await rm(join(cwd, "data/old.txt"));
  await copyFile(join(cwd, "data/service.sqlite"), join(cwd, "data/service.sqlite.bak"));
  await put("ok.txt", "edited\n");
  await symlink(join(cwd, "data/service.sqlite"), join(cwd, "alias"));
  const { data: { root, selected } } = await list();
  assert.deepEqual(selected.files.map((entry: { path: string }) => entry.path), ["ok.txt"]);
  assert.ok(selected.omitted >= 4);
  for (const path of ["data/old.txt", "data/service.sqlite", "data/service.sqlite.bak", "alias"]) {
    assert.equal((await file({ root, baseCommit: selected.baseCommit, path })).status, 403, path);
  }
});

test("远程入口默认不能查看项目目录外的工作树", async t => {
  const config = await fixture(t);
  const base = dirname(config.databasePath);
  const cwd = join(base, "repo");
  const outer = join(base, "outer");
  await mkdir(cwd);
  config.projects = [{ id: "test", name: "Test", cwd }];
  const git = gitIn(cwd);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "seed");
  git("worktree", "add", "-q", "--detach", outer);
  git("worktree", "add", "-q", "--detach", join(cwd, "inner"));
  const head = git("rev-parse", "HEAD");
  await writeFile(join(outer, "new.txt"), "outside\n");
  const tls = await tlsFixture(base);
  const proxySecret = "project-changes-test-secret";
  const headers = { "x-windrose-proxy-secret": proxySecret };
  for (const enabled of [false, true]) {
    const reserved = createServer().listen(0, "127.0.0.1");
    await once(reserved, "listening");
    const { port } = reserved.address() as { port: number };
    await new Promise(resolve => reserved.close(resolve));
    const app = await createApp({ ...config, publicOrigin: "https://windrose.example.test", remotePort: port,
      ...(enabled ? { remoteProjectManagement: true } : {}) }, { remoteTls: tls, proxySecret });
    try {
      const local = requests(await app.listen({ host: "127.0.0.1", port: 0 }));
      const remote = remoteRequests(port, tls.cert, undefined, 30_000);
      const get = (path: string) => remote("/api/projects/test/" + path, undefined, undefined, headers);
      const data = await (await get("changes")).json();
      assert.deepEqual(data.roots.map((root: { path: string }) => basename(root.path)), enabled ? ["repo", "outer", "inner"] : ["repo", "inner"]);
      assert.equal(data.hiddenWorktrees, enabled ? 0 : 1);
      const query = new URLSearchParams({ root: outer });
      assert.equal((await get("changes?" + query)).status, enabled ? 200 : 403);
      const target = new URLSearchParams({ root: outer, baseCommit: head, path: "new.txt" });
      assert.equal((await get("changes/file?" + target)).status, enabled ? 200 : 403);
      assert.equal((await local("/api/projects/test/changes?" + query)).status, 200);
    } finally {
      await app.close();
    }
  }
  for (const path of ["/api/projects/:id/changes", "/api/projects/:id/changes/file"]) {
    assert.ok(deviceWorkstationRoutes.some(route => route.method === "GET" && route.path === path));
  }
});
