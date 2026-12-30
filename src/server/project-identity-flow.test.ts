import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fixture, launch, readState } from "./main.test-fixture.ts";

async function repositoryFixture(t: TestContext) {
  const config = await fixture(t);
  const directory = dirname(config.databasePath);
  const cwd = join(directory, "repository");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args]);
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/owner/first.git");
  config.projects = [{ id: "test", name: "Test", cwd }];
  config.memory = { enabled: true, root: join(directory, "memory") };
  return { config, directory, git };
}

/** Holds every Git command until released. Must stay well under the product's 3-second Git timeout. */
function holdGit(t: TestContext, directory: string) {
  const [bin, waiting, released] = ["bin", "waiting", "release"].map(name => join(directory, name));
  mkdirSync(bin);
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ntouch '${waiting}'\nwhile [ ! -e '${released}' ]; do sleep 0.02; done\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = bin + delimiter + path;
  const release = () => writeFileSync(released, "");
  t.after(() => { process.env.PATH = path; });
  return {
    release,
    async started() {
      for (let attempt = 0; attempt < 1000 && !existsSync(waiting); attempt++) await delay(10);
      if (!existsSync(waiting)) { release(); assert.fail("Git 未启动"); }
    },
  };
}

const input = (instruction: string, extra = {}) => ({ projectId: "test", toolId: "one", instruction, context: {}, ...extra });

test("识别项目身份期间服务照常响应，也不占用写事务；项目不可用时重放仍返回原回执", async t => {
  const { config, directory } = await repositoryFixture(t);
  const service = await launch(config, { execute: async () => ({ text: "完成" }) });
  t.after(() => service.close());
  const git = holdGit(t, directory);
  const submitting = service.request("/api/tasks/context", input("任务"), "first");
  await git.started();
  assert.equal((await service.request("/api/health")).status, 200);
  using database = new DatabaseSync(config.databasePath);
  database.exec("BEGIN IMMEDIATE; ROLLBACK");
  git.release();
  const response = await submitting;
  const receipt = await response.json();
  assert.equal(response.status, 201, JSON.stringify(receipt));
  // Blocking the event loop here would keep Git waiting until its timeout and lose the identity.
  assert.match(String(database.prepare("SELECT project_identity AS value FROM assignment_contexts WHERE assignment_id = ?")
    .get(receipt.assignmentId)?.value), /github\.com\/owner\/first/);
  await readState(service, receipt.taskId, 0, "succeeded");

  const archived = await service.request("/api/project-management/projects/test", { archived: true }, "archive", { Origin: service.host });
  assert.equal(archived.status, 200, await archived.clone().text());
  const replay = await service.request("/api/tasks/context", input("任务"), "first");
  assert.equal(replay.status, 201);
  assert.deepEqual(await replay.json(), receipt);
  assert.equal((await service.request("/api/tasks/context", input("新任务"), "second")).status, 400);
});

test("识别期间项目的记忆归属变化时拒绝提交，不创建任务", async t => {
  const { config, directory } = await repositoryFixture(t);
  const service = await launch(config, { execute: async () => ({ text: "完成" }) });
  t.after(() => service.close());
  const git = holdGit(t, directory);
  const submitting = service.request("/api/tasks/context", input("任务"), "first");
  await git.started();
  config.projects[0].memoryKey = "changed";
  git.release();
  const response = await submitting;
  const body = await response.json();
  assert.equal(response.status, 409, JSON.stringify(body));
  assert.equal(body.errorCode, "CONTEXT_PREVIEW_STALE");
  using database = new DatabaseSync(config.databasePath);
  assert.equal(database.prepare("SELECT count(*) AS value FROM tasks").get()?.value, 0);
});

test("更换 origin 后，运行中的结果不进入项目记忆，排队的派发拒绝执行", async t => {
  const { config, git } = await repositoryFixture(t);
  const executed: string[] = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const service = await launch(config, { execute: async (_tool, options) => {
    executed.push(options.prompt);
    options.onReady?.();
    options.onPromptAttempt?.();
    if (executed.length === 2) await held;
    return { text: "完成" };
  } });
  t.after(async () => { release(); await service.close(); });
  const submit = async (instruction: string) => {
    const response = await service.request("/api/tasks/context", input(instruction, { sessionId: "shared" }), randomUUID());
    const receipt = await response.json();
    assert.equal(response.status, 201, JSON.stringify(receipt));
    return receipt;
  };
  using database = new DatabaseSync(config.databasePath);
  const identity = (assignmentId: string) => database.prepare(
    "SELECT project_identity AS value FROM assignment_memory_projects WHERE assignment_id = ?").get(assignmentId)?.value;
  const before = await submit("更换前");
  await readState(service, before.taskId, 0, "succeeded");
  assert.match(String(identity(before.assignmentId)), /github\.com\/owner\/first/);

  const running = await submit("运行中");
  for (let attempt = 0; attempt < 200 && executed.length < 2; attempt++) await delay(10);
  assert.equal(executed.length, 2);
  const queued = await submit("排队中");
  git("remote", "set-url", "origin", "https://github.com/owner/second.git");
  release();
  await readState(service, running.taskId, 0, "succeeded");
  assert.equal(identity(running.assignmentId), null);
  const failed = await readState(service, queued.taskId, 0, "failed");
  assert.match(failed.error, /项目上下文归属已变更/);
  assert.equal(executed.length, 2);
});
