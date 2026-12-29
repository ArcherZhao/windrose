import assert from "node:assert/strict";
import { copyFile, link, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { createApp } from "./main.ts";
import { fixture, requests } from "./main.test-fixture.ts";
import { deviceWorkstationRoutes } from "./remote-workstations.ts";

async function setup(t: TestContext) {
  const config = await fixture(t);
  const base = dirname(config.databasePath);
  const cwd = join(base, "repo");
  await mkdir(join(cwd, "docs"), { recursive: true });
  await mkdir(join(cwd, "data"));
  config.projects = [{ id: "test", name: "Test", cwd }];
  config.databasePath = join(cwd, "data", "service.sqlite");
  const app = await createApp(config);
  t.after(() => app.close());
  const request = requests(await app.listen({ host: "127.0.0.1", port: 0 }));
  const read = async (route: string, path?: string) => {
    const response = await request(`/api/projects/test/${route}${path === undefined ? "" : "?" + new URLSearchParams({ path })}`);
    return { status: response.status, data: await response.json() };
  };
  return { base, cwd, directory: (path?: string) => read("directory", path), document: (path: string) => read("document", path) };
}

test("逐层列出目录，隐藏忽略目录、符号链接和私密文件", async t => {
  const { base, cwd, directory } = await setup(t);
  await mkdir(join(cwd, "node_modules"));
  await writeFile(join(cwd, "b.md"), "b");
  await writeFile(join(cwd, "a.txt"), "a");
  await writeFile(join(cwd, "docs", "guide.md"), "guide");
  await symlink(base, join(cwd, "outside"));
  assert.deepEqual(await directory(), { status: 200, data: { truncated: false, entries: [
    // The database directory itself is private.
    { name: "docs", kind: "directory" },
    { name: "a.txt", kind: "file" }, { name: "b.md", kind: "file" }] } });
  assert.deepEqual((await directory("docs")).data.entries, [{ name: "guide.md", kind: "file" }]);
  assert.deepEqual((await directory("data")).data.entries, []);
  for (const [path, status] of [["..", 400], ["/etc", 400], ["node_modules", 400], ["outside", 403], ["missing", 404], ["a.txt", 400]] as const) {
    assert.equal((await directory(path)).status, status, path);
  }
});

test("目录过大时截断并说明", async t => {
  const { cwd, directory } = await setup(t);
  await Promise.all(Array.from({ length: 1001 }, (_, index) => writeFile(join(cwd, "docs", `${index}.md`), "")));
  const { data } = await directory("docs");
  assert.ok(data.entries.length <= 1000);
  assert.equal(data.truncated, true);
});

test("只读取项目内的 UTF-8 Markdown", async t => {
  const { base, cwd, document } = await setup(t);
  await writeFile(join(cwd, "docs", "说明.MD"), "\ufeff# 标题\n");
  await writeFile(join(cwd, ".env"), "TOKEN=1");
  await writeFile(join(base, "outside.md"), "outside");
  await writeFile(join(cwd, "binary.md"), Buffer.from([0xff, 0xfe, 0x00]));
  await writeFile(join(cwd, "large.md"), Buffer.alloc((1 << 20) + 1, 97));
  await mkdir(join(cwd, "folder.md"));
  await symlink(join(base, "outside.md"), join(cwd, "alias.md"));
  await symlink(base, join(cwd, "linked"));
  assert.deepEqual(await document("docs/说明.MD"), { status: 200, data: { text: "# 标题\n" } });
  for (const [path, status] of [[".env", 415], ["", 415], ["../outside.md", 400], ["alias.md", 403], ["linked/outside.md", 403],
    ["missing.md", 404], ["binary.md", 415], ["large.md", 413], ["folder.md", 415]] as const) {
    assert.equal((await document(path)).status, status, path);
  }
});

test("私密文件改名或硬链接成 Markdown 也不能读取", async t => {
  const { cwd, document, directory } = await setup(t);
  await copyFile(join(cwd, "data/service.sqlite"), join(cwd, "data/copy.md"));
  await link(join(cwd, "data/service.sqlite"), join(cwd, "docs/hard.md"));
  assert.equal((await document("data/copy.md")).status, 403);
  assert.equal((await document("docs/hard.md")).status, 403);
  assert.deepEqual((await directory("docs")).data.entries, []);
});

test("两个接口都加入中转白名单", () => {
  for (const path of ["/api/projects/:id/directory", "/api/projects/:id/document"]) {
    assert.ok(deviceWorkstationRoutes.some(route => route.method === "GET" && route.path === path));
  }
});
