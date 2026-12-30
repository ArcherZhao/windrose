import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getProjectIdentity, readProjectIdentity } from "./project-key.ts";

const workstationUuid = "00000000-0000-4000-8000-000000000000";
const origin = "https://github.com/owner/repository.git";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { stdio: "pipe" });

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-project-key-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const repository = (name: string, url: string | undefined = origin) => {
    const path = directory(name);
    git(path, "init", "-q");
    if (url) git(path, "remote", "add", "origin", url);
    return path;
  };
  return { root, directory, repository };
}

const identify = (cwd: string, extra = {}) => getProjectIdentity({ id: "project", cwd, ...extra }, workstationUuid);
const originOf = (cwd: string) => {
  const { metadata } = identify(cwd);
  return metadata.kind === "git" ? metadata.canonicalOriginUrl : metadata.kind;
};

test("仓库根按生效的 origin 识别，链接工作树、软链接和地址改写结果一致", t => {
  const { root, repository } = fixture(t);
  const main = repository("main");
  assert.equal(originOf(main), "github.com/owner/repository");
  git(main, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x");
  git(main, "worktree", "add", "-q", join(root, "linked"));
  symlinkSync(main, join(root, "link"));
  assert.deepEqual(identify(join(root, "linked")), identify(main));
  assert.deepEqual(identify(join(root, "link")), identify(main));
  const rewritten = repository("rewritten", "https://short.example/owner/repository.git");
  git(rewritten, "config", "url.https://github.com/.insteadOf", "https://short.example/");
  assert.deepEqual(identify(rewritten), identify(main));
});

test("仓库子目录、普通目录和没有 origin 的仓库使用本机身份", t => {
  const { directory, repository } = fixture(t);
  repository("main");
  for (const cwd of [directory("main/packages/app"), directory("plain"), repository("no-origin", "")]) {
    assert.equal(originOf(cwd), "local");
  }
  assert.equal(identify(directory("plain"), { memoryKey: "shared-key" }).key, "shared~shared-key");
});

test("损坏的仓库、多个 origin 不猜测身份，也不会继承父仓库", t => {
  const { directory, repository } = fixture(t);
  repository("main");
  directory("main/broken/.git");
  writeFileSync(join(directory("main/invalid"), ".git"), "garbage");
  const several = repository("several");
  git(several, "remote", "set-url", "--add", "origin", "https://github.com/owner/other.git");
  for (const cwd of [directory("main/broken"), directory("main/invalid"), several]) {
    assert.throws(() => identify(cwd), /project\.memoryKey/);
  }
  // Git would split this ceiling and continue to the parent repository.
  const parent = repository("a:b");
  directory("a:b/broken/.git");
  assert.throws(() => identify(join(parent, "broken")), /project\.memoryKey/);
});

test("异步识别与同步识别的结果和拒绝条件一致", async t => {
  const { directory, repository } = fixture(t);
  const cases = [repository("main"), directory("main/app"), repository("no-origin", ""), repository("local-path", "../elsewhere")];
  directory("main/broken/.git");
  cases.push(directory("main/broken"));
  for (const cwd of cases) {
    const project = { id: "project", cwd };
    let expected;
    try { expected = getProjectIdentity(project, workstationUuid); }
    catch (error) {
      await assert.rejects(readProjectIdentity(project, workstationUuid), { message: (error as Error).message });
      continue;
    }
    assert.deepEqual(await readProjectIdentity(project, workstationUuid), expected);
  }
});
