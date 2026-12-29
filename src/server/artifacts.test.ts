import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { assistantProjectId } from "../assistant-id.ts";
import { createApp, type ServiceConfig } from "./main.ts";

const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ff" +
  "ff3f0005fe02fea7d6a4b30000000049454e44ae426082", "hex");

async function fixture(t: TestContext, answer: (paths: { tmp: string; project: string; outside: string; assistant: string }) => string,
  { assistantTask = false } = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "windrose-artifacts-")));
  // Answers usually spell /tmp, whose realpath on macOS is /private/tmp.
  const tmp = await mkdtemp("/tmp/windrose-artifacts-");
  t.after(() => Promise.all([rm(directory, { recursive: true, force: true }), rm(tmp, { recursive: true, force: true })]));
  const project = join(directory, "project");
  const outside = join(directory, "outside");
  const assistant = join(directory, "assistant");
  await mkdir(join(project, "docs"), { recursive: true });
  await mkdir(assistant);
  await writeFile(join(assistant, "plan.md"), "# 行程\n");
  await mkdir(join(project, "var", "copy"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(tmp, "shot.png"), png);
  await writeFile(join(tmp, "icon.svg"), "<!DOCTYPE svg><svg xmlns='http://www.w3.org/2000/svg'/>");
  await writeFile(join(project, "docs", "x.md"), "# 标题\n");
  await writeFile(join(project, "big.txt"), Buffer.alloc((1 << 20) + 1));
  await writeFile(join(project, "data.bin"), "bin");
  await writeFile(join(project, "windrose.local.json.bak-1"), "{\"secret\":1}");
  await writeFile(join(project, "var", "copy", "old.sqlite"), "copy");
  await writeFile(join(project, "var", "notes.md"), "private");
  await writeFile(join(project, "my-config.json"), "{\"secret\":1}");
  await writeFile(join(project, "a b.md"), "space");
  // A custom config name is private too, like its backups.
  const previousConfig = process.env.WINDROSE_CONFIG;
  process.env.WINDROSE_CONFIG = join(project, "my-config.json");
  t.after(() => {
    if (previousConfig === undefined) delete process.env.WINDROSE_CONFIG;
    else process.env.WINDROSE_CONFIG = previousConfig;
  });
  await writeFile(join(outside, "secret.txt"), "secret");
  // The system temp directory is itself readable, so point the link at a file outside every root.
  await symlink("/etc/hosts", join(project, "link.txt"));
  // A configured root that resolves to the filesystem root grants nothing.
  await symlink("/", join(directory, "all"));
  execFileSync("mkfifo", [join(project, "pipe.txt")]);
  const config: ServiceConfig = {
    port: 0, timeoutMs: 2000, databasePath: join(project, "var", "service.sqlite"),
    projects: [{ id: "test", name: "Test", cwd: project }], artifactRoots: [join(directory, "all")], memory: { enabled: false },
    tools: [{ id: "one", name: "one", command: process.execPath, args: [], acpVersion: 1 }],
  };
  const text = answer({ tmp, project, outside, assistant });
  const app = createApp(config, { assistantCwd: assistant, execute: async () => ({ text, sessionId: "artifact-session" }) });
  const host = await app.listen({ host: "127.0.0.1", port: 0 });
  t.after(() => app.close());
  const created = await fetch(host + "/api/tasks", {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": "artifact-task" },
    body: JSON.stringify(assistantTask ? { kind: "assistant", projectId: assistantProjectId, toolId: "one", instruction: "生成产物" }
      : { projectId: "test", toolId: "one", instruction: "生成产物" }),
  });
  assert.equal(created.status, 201);
  const { taskId } = await created.json();
  let resultId: string | undefined;
  for (let attempt = 0; attempt < 80 && !resultId; attempt++) {
    resultId = (await (await fetch(`${host}/api/tasks/${taskId}`)).json()).assignments[0]?.result?.resultId;
    if (!resultId) await delay(25);
  }
  assert.ok(resultId);
  const base = `${host}/api/tasks/${taskId}/results/${resultId}/artifacts`;
  return { base, tmp, project, database: config.databasePath, resultId, list: async () => (await fetch(base)).json(),
    content: (source: string) => fetch(`${base}/content?source=${encodeURIComponent(source)}`) };
}

test("lists answer artifacts with statuses and serves previewable content", async t => {
  const service = await fixture(t, ({ tmp }) => [
    `![截图](${tmp}/shot.png) [图标](file://${tmp}/icon.svg) 说明见 \`docs/x.md\`，改动在 \`src/x.ts:12\`。`,
    "[大文件](./big.txt) [二进制](./data.bin) [链接](./link.txt) [管道](./pipe.txt) [没了](./gone.md)",
    "[密钥](~/.ssh/windrose-artifact-test-key) [备份](./windrose.local.json.bak-1) [库](./var/copy/old.sqlite) [笔记](var/notes.md)",
    "[配置](./my-config.json) [空格](./a%20b.md) [根](../all/etc/hosts)",
    "```\n/tmp/fenced.png\n```",
  ].join("\n\n"));
  const { artifacts, truncated } = await service.list();
  assert.equal(truncated, false);
  const statuses = Object.fromEntries(artifacts.map((item: { source: string; status: string }) => [item.source, item.status]));
  assert.deepEqual(statuses, {
    [`${service.tmp}/shot.png`]: "ok", [`file://${service.tmp}/icon.svg`]: "ok", "docs/x.md": "ok",
    "./big.txt": "unsupported", "./data.bin": "ok", "./link.txt": "outside", "./pipe.txt": "unsupported",
    "./gone.md": "missing", "~/.ssh/windrose-artifact-test-key": "outside", "./windrose.local.json.bak-1": "outside",
    "./var/copy/old.sqlite": "outside", "var/notes.md": "outside",
    "./my-config.json": "outside", "./a%20b.md": "ok", "../all/etc/hosts": "outside",
  });
  for (const item of artifacts.filter((entry: { status: string }) => entry.status === "outside")) {
    assert.equal(item.size, undefined);
    assert.equal(item.modifiedAt, undefined);
  }
  const shot = artifacts[0];
  assert.deepEqual([shot.name, shot.kind, shot.size, shot.changedAfterResult], ["shot.png", "image", png.length, false]);

  const image = await service.content(`${service.tmp}/shot.png`);
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.equal(image.headers.get("x-content-type-options"), "nosniff");
  assert.equal(image.headers.get("content-security-policy"), "default-src 'none'; sandbox; frame-ancestors 'none'");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  assert.equal((await service.content(`file://${service.tmp}/icon.svg`)).headers.get("content-type"), "image/svg+xml");
  const markdown = await service.content("docs/x.md");
  assert.equal(markdown.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(await markdown.text(), "# 标题\n");

  assert.equal((await service.content("./data.bin")).status, 415);
  assert.equal((await service.content("./big.txt")).status, 413);
  assert.equal((await service.content("./link.txt")).status, 403);
  assert.equal((await service.content("./pipe.txt")).status, 415);
  assert.equal((await service.content("./gone.md")).status, 404);
  assert.equal((await service.content("./windrose.local.json.bak-1")).status, 415);
  assert.equal((await service.content("var/notes.md")).status, 403);
  assert.equal((await service.content("src/x.ts:12")).status, 404);
  assert.equal((await service.content("/etc/hosts")).status, 404);
  assert.equal((await fetch(`${service.base}/content`)).status, 400);

  const later = new Date(Date.now() + 60_000);
  await utimes(join(service.project, "docs", "x.md"), later, later);
  const refreshed = await service.list();
  assert.equal(refreshed.artifacts.find((item: { source: string }) => item.source === "docs/x.md").changedAfterResult, true);
});

test("an archived project's Markdown artifacts stay readable without a project path", async t => {
  const service = await fixture(t, () => "说明见 `docs/x.md`。");
  assert.equal((await service.list()).artifacts[0].projectPath, "docs/x.md");
  const { origin } = new URL(service.base);
  const archived = await fetch(`${origin}/api/project-management/projects/test`, {
    method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "Idempotency-Key": crypto.randomUUID() },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(archived.status, 200);
  assert.equal((await fetch(`${origin}/api/projects/test/document?path=docs%2Fx.md`)).status, 400);
  const [artifact] = (await service.list()).artifacts;
  assert.deepEqual([artifact.status, artifact.projectPath], ["ok", undefined]);
  assert.equal(await (await service.content("docs/x.md")).text(), "# 标题\n");
});

test("unknown results and cross-site reads are rejected", async t => {
  const service = await fixture(t, ({ tmp }) => `![a](${tmp}/shot.png)`);
  assert.equal((await fetch(service.base.replace(/results\/[^/]+/u, "results/missing"))).status, 404);
  assert.equal((await fetch(service.base, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("running dispatches and parent follow-up text contribute artifacts", async t => {
  const service = await fixture(t, ({ tmp }) => `![a](${tmp}/shot.png)`);
  const later = new Date(Date.now() + 60_000);
  await writeFile(join(service.project, "docs", "after.md"), "后续");
  await utimes(join(service.project, "docs", "after.md"), later, later);
  const db = new DatabaseSync(service.database);
  try {
    const { assignmentId } = db.prepare("SELECT assignment_id AS assignmentId FROM results WHERE id = ?")
      .get(service.resultId) as { assignmentId: string };
    db.prepare("UPDATE assignments SET state = 'running' WHERE id = ?").run(assignmentId);
    db.prepare("UPDATE assignment_metrics SET process_feedback = ? WHERE assignment_id = ?").run(JSON.stringify({
      parts: [], subagents: [
        { sessionId: "root", parentId: "root", text: "补充：`docs/after.md` 和 ![](" + service.tmp + "/shot.png)" },
        { sessionId: "child", parentId: "root", text: "子任务：`docs/x.md`" },
      ],
    }), assignmentId);
  } finally {
    db.close();
  }
  const { artifacts } = await service.list();
  assert.deepEqual(artifacts.map((item: { source: string }) => item.source), [`${service.tmp}/shot.png`, "docs/after.md"]);
  assert.equal(artifacts[0].changedAfterResult, false);
  assert.equal(artifacts[1].status, "ok");
  assert.equal(artifacts[1].changedAfterResult, undefined);
});

test("personal assistant tasks resolve relative paths in the assistant workspace", async t => {
  const service = await fixture(t, () => "[行程](./plan.md) [项目文档](docs/x.md)", { assistantTask: true });
  const statuses = Object.fromEntries((await service.list()).artifacts
    .map((item: { source: string; status: string }) => [item.source, item.status]));
  assert.deepEqual(statuses, { "./plan.md": "ok", "docs/x.md": "missing" });
  const content = await service.content("./plan.md");
  assert.equal(content.status, 200);
  assert.equal(await content.text(), "# 行程\n");
});
