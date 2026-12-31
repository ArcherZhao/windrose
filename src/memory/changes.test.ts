import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../server/store.ts";
import { effectiveMemoryConfig, readMemoryConfig } from "./config.ts";
import { MemoryService } from "./service.ts";

/** Puts a `git` first on PATH that logs each repository it is asked about and waits until that one is released. */
function fixture(t: TestContext, names: string[]) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "windrose-memory-changes-")));
  const store = new Store(":memory:", false);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
for argument; do [ "$previous" = "-C" ] && name=$(basename "$argument"); previous=$argument; done
echo "$name" >> "${dir}/calls"
while [ ! -e "${dir}/release-$name" ]; do sleep 0.01; done
cat "${dir}/release-$name"
`);
  chmodSync(join(bin, "git"), 0o755);
  // macOS checks a new executable on its first run, which can outlast the Git timeout on a busy machine.
  writeFileSync(join(dir, "release-warm"), "");
  execFileSync(join(bin, "git"), ["-C", "warm"]);
  rmSync(join(dir, "calls"));
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  t.after(() => { process.env.PATH = path; store.close(); rmSync(dir, { recursive: true, force: true }); });
  const projects = names.map(name => {
    mkdirSync(join(dir, name, ".git"), { recursive: true });
    return { id: name, cwd: join(dir, name) };
  });
  const calls = () => existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trim().split("\n") : [];
  return {
    memory: new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root: join(dir, "memory") }, dir), ":memory:"), store),
    projects, calls,
    /** An empty origin makes the lookup fail. */
    release: (name: string, origin = "") => writeFileSync(join(dir, `release-${name}`), origin && `https://github.com/owner/${origin}.git\n`),
    async called(count: number) {
      for (const deadline = Date.now() + 2_500; calls().length < count;) {
        assert.ok(Date.now() < deadline, `只启动了 ${calls().length} 次 git`);
        await delay(5);
      }
      return calls().toSorted();
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

function save({ memory, projects }: Fixture, name: string, content: string) {
  const project = projects.find(item => item.id === name)!;
  const path = memory.pathFor("gotchas.md", project);
  const expectedEtag = memory.readFile(path, project).etag;
  memory.saveFile({ path, content, expectedEtag, actor: "user", summary: content }, project);
}

test("没有变更或只有全局变更时不识别任何项目", async t => {
  const f = fixture(t, ["a"]);
  assert.deepEqual(await f.memory.changes(f.projects), []);
  f.memory.saveFile({ path: "system/USER.md", content: "规则", expectedEtag: null, actor: "user" });
  assert.deepEqual((await f.memory.changes(f.projects)).map(change => change.projectId), [null]);
  assert.deepEqual(f.calls(), []);
});

test("每批最多识别两个项目，同一仓库取列表中靠前的，全部命中后不再启动 git", async t => {
  const f = fixture(t, ["broken", "other", "first", "second", "unused"]);
  f.release("second", "shared");
  save(f, "second", "第一次");
  rmSync(join(f.projects[3].cwd, "../release-second"));
  const before = f.calls().length;
  const pending = f.memory.changes(f.projects);
  assert.deepEqual((await f.called(before + 2)).filter(name => name !== "second"), ["broken", "other"]);
  await delay(50);
  assert.equal(f.calls().length, before + 2);
  f.release("broken");
  f.release("other", "other");
  await f.called(before + 4);
  // The later project answers first.
  f.release("second", "shared");
  await delay(50);
  f.release("first", "shared");
  assert.deepEqual((await pending).map(change => change.projectId), ["first"]);
  assert.equal(f.calls().includes("unused"), false);
});

test("识别期间再次修改同一文件，返回新记录并更新旧记录的覆盖次数", async t => {
  const f = fixture(t, ["a", "b"]);
  f.release("a", "a");
  f.release("b", "b");
  save(f, "a", "旧");
  rmSync(join(f.projects[0].cwd, "../release-a"));
  const before = f.calls().length;
  const pending = f.memory.changes(f.projects);
  await f.called(before + 2);
  f.memory.saveFile({ path: "system/USER.md", content: "规则", expectedEtag: null, actor: "user", summary: "全局" });
  f.release("a", "a");
  save(f, "a", "新");
  save(f, "b", "期间新增的项目");
  assert.deepEqual((await pending).map(change => [change.summary, change.projectId, change.laterChanges]),
    [["期间新增的项目", null, 0], ["新", "a", 0], ["全局", null, 0], ["旧", "a", 1]]);
  // A project first seen while waiting is resolved by the next request.
  assert.equal((await f.memory.changes(f.projects))[0].projectId, "b");
});
