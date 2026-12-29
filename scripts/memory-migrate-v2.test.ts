import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { effectiveMemoryConfig, readMemoryConfig } from "../src/memory/config.ts";
import { Store } from "../src/server/store.ts";
import { migrateMemory } from "./memory-migrate-v2.ts";

const known = "shared~known";
const inboxOnly = "shared~inbox-only";
const orphan = "shared~orphan";
const entry = (id: string, kind: string, title: string, extra = "status: active") => `---\nid: ${id}\nkind: ${kind}\n${extra}\n---\n# ${title}\n\n${title}的正文\n`;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "windrose-migrate-v2-"));
  const store = new Store(join(directory, "service.sqlite"), false);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const root = join(directory, "memory");
  const memory = effectiveMemoryConfig(readMemoryConfig({ root }, directory), join(directory, "service.sqlite"));
  const db = store.memoryWriteDatabase();
  db.exec(`CREATE TABLE memory_dream_state (singleton INTEGER PRIMARY KEY, through_revision INTEGER, batch TEXT);
    INSERT INTO memory_dream_state VALUES (1, 1, NULL);
    CREATE TABLE memory_inbox_decisions (proposal_id TEXT PRIMARY KEY, decision TEXT);
    INSERT INTO memory_inbox_decisions VALUES ('decided', 'reject');`);
  for (let i = 0; i < 2; i++) {
    const { assignmentId } = store.createTask("p", "codex", `任务 ${i}`);
    store.claim();
    store.succeed(assignmentId, "交付", undefined, undefined, undefined, undefined, undefined,
      { key: known, metadata: { kind: "shared", memoryKey: "known" } });
  }
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const propose = (id: string, key: string, kind: string, title: string) =>
    put(`inbox/${id}.json`, JSON.stringify({ proposalId: id, path: `projects/${key}/facts/${id}.md`, content: entry(id, kind, title) }));
  put(`projects/${known}/project.meta.json`, JSON.stringify({ kind: "shared", memoryKey: "known" }));
  put(`projects/${known}/facts/fork.md`, entry("fork", "fact", "分叉事实"));
  put(`projects/${known}/facts/old.md`, entry("old", "fact", "过时事实", "status: superseded"));
  put(`projects/${known}/decisions/route.md`, entry("route", "decision", "分叉决策"));
  put("system/PREFERENCES.md", "- 旧的手写偏好\n");
  propose("pit", known, "pitfall", "环境暗坑");
  propose("taste", known, "preference", "不要过度设计");
  propose("decided", known, "fact", "已驳回的提案");
  propose("other", inboxOnly, "fact", "仅在收件箱的项目");
  propose("lost", orphan, "fact", "找不到项目");
  const requests: any[] = [];
  const answer = (input: any) => {
    if (input.entries[0]?.n) {
      const n = (title: string) => input.entries.filter((item: any) => item.title === title).map((item: any) => item.n);
      return { topics: input.entries.length > 1 ? [{ slug: "fork", title: "会话分叉", items: [...n("分叉事实"), ...n("分叉决策"), 99] }] : [], gotchas: [], dropped: [] };
    }
    if (input.entries[0]?.project) return { observed: "- 不要过度设计（已触发 1 次，最近 2026-12-01）", projects: [{ project: known, conventions: ["改动保持最小"] }] };
    return { content: `${input.title ? "> 摘要：合并后的主题\n\n" : ""}${JSON.stringify(input)}` };
  };
  let failAt = 0;
  const run = () => migrateMemory({ memory, store, signal: t.signal,
    projects: [{ id: "inbox-only", name: "收件箱项目", cwd: directory, memoryKey: "inbox-only" }],
    request: async (_config, _instructions, content) => {
      requests.push(JSON.parse(content));
      if (requests.length === failAt) throw new Error("模型失败");
      return answer(requests.at(-1));
    } });
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
  return { db, root, memory, run, read, put, requests, failAt: (n: number) => { failAt = n; } };
}

test("旧条目与未决提案归入新结构，已决和过时条目不进入，成功后清理并接续游标", async t => {
  const f = setup(t);
  const { backup, skipped } = await f.run();
  assert.match(f.read(`projects/${known}/topics/fork.md`)!, /^# 会话分叉\n> 摘要：合并后的主题（更新：/);
  assert.match(f.read(`projects/${known}/topics/fork.md`)!, /分叉事实的正文.*分叉决策的正文/s);
  const gotchas = f.read(`projects/${known}/gotchas.md`)!;
  assert.match(gotchas, /环境暗坑的正文/, "模型漏分类的条目归入暗坑");
  assert.match(gotchas, /改动保持最小/);
  assert.match(f.read(`projects/${known}/INDEX.md`)!, /topics\/fork\.md：合并后的主题/);
  assert.match(f.read(`projects/${inboxOnly}/gotchas.md`)!, /仅在收件箱的项目/);
  assert.match(f.read("system/observed-preferences.md")!, /不要过度设计/);
  assert.equal(f.read("system/USER.md"), "- 旧的手写偏好\n");
  assert.doesNotMatch(JSON.stringify(f.requests), /已驳回的提案|过时事实|找不到项目/);

  assert.deepEqual(skipped, [orphan]);
  assert.ok(f.read("inbox/lost.json"), "找不到项目的提案保留原处");
  for (const path of ["inbox/pit.json", "inbox/decided.json", "system/PREFERENCES.md", `projects/${known}/facts/fork.md`, `projects/${known}/facts`]) {
    assert.equal(existsSync(join(f.root, path)), false, path);
  }
  assert.ok(existsSync(join(backup, "inbox/pit.json")));
  assert.equal(backup.startsWith(f.root), false);
  assert.equal(f.db.prepare("SELECT last_result_rowid AS value FROM memory_consolidate_cursor WHERE project_key = ?").get(known)!.value, 1);
  await assert.rejects(f.run(), /已完成迁移/);
});

test("迁移游标不越过待处理结果上的裁决，也不回退已有进度", async t => {
  const f = setup(t);
  const rows = f.db.prepare("SELECT assignment_id AS id FROM results ORDER BY rowid").all() as { id: string }[];
  // The second result is still to be consumed, but its verdict is older than the latest one on the first.
  for (const [row, at] of [[rows[0], "2026-01-02"], [rows[1], "2026-01-01"]] as const) {
    f.db.prepare("INSERT INTO assignment_verdicts(assignment_id, verdict, reason_tags, note, updated_at) VALUES (?, 'revised', '[]', ?, ?)").run(row.id, "备注", at);
  }
  await f.run();
  assert.deepEqual({ ...f.db.prepare("SELECT last_result_rowid AS result, last_verdict_at AS verdict FROM memory_consolidate_cursor WHERE project_key = ?").get(known) },
    { result: 1, verdict: "" });

  const g = setup(t);
  g.db.prepare("INSERT INTO memory_consolidate_cursor VALUES (?, 2, '2026-02-01', '2026-02-01')").run(known);
  await g.run();
  assert.deepEqual({ ...g.db.prepare("SELECT last_result_rowid AS result, last_verdict_at AS verdict FROM memory_consolidate_cursor WHERE project_key = ?").get(known) },
    { result: 2, verdict: "2026-02-01" });
});

test("中途失败时旧文件原样保留，重新运行只补未完成的部分", async t => {
  const f = setup(t);
  // Preferences, plan, topic, then the gotchas request fails.
  f.failAt(4);
  await assert.rejects(f.run(), /模型失败/);
  assert.ok(f.read(`projects/${known}/topics/fork.md`));
  assert.ok(f.read("inbox/pit.json"));
  assert.ok(f.read(`projects/${known}/facts/fork.md`));
  f.put("inbox/pit.json", "迁移期间被改动");
  await f.run();
  assert.equal(f.requests.filter(input => input.title === "会话分叉").length, 1);
  assert.match(f.read(`projects/${known}/gotchas.md`)!, /环境暗坑的正文/, "续跑仍以备份为准");
  assert.equal(f.read("inbox/pit.json"), "迁移期间被改动", "与备份不同的文件不删除");
});
