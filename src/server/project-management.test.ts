import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import { projectManagementPath, registerProjectManagementRoutes } from "./routes/project-management.ts";
import { Store } from "./store.ts";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "windrose-project-directories-")));
  const store = new Store(join(root, "workstation.sqlite"));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const projects = new ProjectCatalog([], store);
  const [cwd, shared, other] = ["main", "shared", "other"].map(path => join(root, path));
  await Promise.all([cwd, shared, other].map(path => mkdir(path)));
  const id = (await projects.prepareAdd(cwd, "fixture", []))();
  return { store, projects, id, shared, other };
}

test("会话额外目录校验拒绝在异步准备后被撤销或新增的授权", async t => {
  const { projects, id, shared } = await fixture(t);
  const empty = await projects.additionalDirectoriesForSession(id);
  assert.deepEqual(empty.directories, []);
  empty.assertCurrent();
  (await projects.prepareAdditionalDirectoriesUpdate(id, [shared]))();
  assert.throws(empty.assertCurrent, /额外目录配置已变化/);

  const active = await projects.additionalDirectoriesForSession(id);
  assert.deepEqual(active.directories, [shared]);
  active.assertCurrent();
  const commitClear = await projects.prepareAdditionalDirectoriesUpdate(id, []);
  const validating = projects.additionalDirectoriesForSession(id);
  commitClear();
  await assert.rejects(validating, /额外目录配置已变化/);
  assert.throws(active.assertCurrent, /额外目录配置已变化/);
  assert.deepEqual((await projects.additionalDirectoriesForSession(id)).directories, []);
});

test("两个在事务外校验的编辑不会覆盖先提交的目录设置", async t => {
  const { projects, id, shared, other } = await fixture(t);
  const [first, second] = await Promise.all([
    projects.prepareAdditionalDirectoriesUpdate(id, [shared]),
    projects.prepareAdditionalDirectoriesUpdate(id, [other]),
  ]);
  assert.equal(first(), id);
  assert.throws(second, /额外目录配置已变化/);
  assert.deepEqual((await projects.additionalDirectoriesForSession(id)).directories, [shared]);
});

test("额外目录不可用后仍可重放登记回执", async t => {
  const { store, projects, id, shared, other } = await fixture(t);
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => reply.code(error instanceof RequestError ? error.status : 500).send());
  registerProjectManagementRoutes(app, {
    projects, requireTool: () => { throw new Error("未启用工具"); }, config: { timeoutMs: 1000 }, discoveryCwd: other,
    replay: (request, target, input) => store.commandReplay("owner", String(request.headers["idempotency-key"]), target, input),
    write: (request, target, input, action) => store.command("owner", String(request.headers["idempotency-key"]), target, input, action),
  });
  const post = (url: string, requestId: string) => app.inject({ method: "POST", url,
    headers: { "idempotency-key": requestId }, payload: { additionalDirectories: [shared] } });
  const editPath = `${projectManagementPath}/projects/${id}`;
  try {
    const initial = await post(editPath, "edit");
    assert.equal(initial.statusCode, 200);
    await rename(shared, join(other, "moved"));
    const replay = await post(editPath, "edit");
    assert.equal(replay.statusCode, 200);
    assert.deepEqual(replay.json(), initial.json());
    assert.equal((await post(editPath, "new-request")).statusCode, 400);
  } finally { await app.close(); }
});
