import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { Store } from "../server/store.ts";
import { commitMemory, listChanges, revertChange, type ChangeActor } from "./changelog.ts";
import { contentHash } from "./fs-store.ts";
import { buildProjectIndex, indexTokenLimit } from "./index-builder.ts";
import { normalizeTopic, parseTopic } from "./markdown-store.ts";
import { rootOwner } from "./root-owner.ts";
import { readMemoryDocuments, searchMemory } from "./search.ts";
import { estimateTokens } from "./tokenizer.ts";
import type { ProjectIdentity } from "./types.ts";

const project: ProjectIdentity = { key: "shared~files", metadata: { kind: "shared", memoryKey: "files" } };
const base = `projects/${project.key}`;
const gotchas = `${base}/gotchas.md`;

function setup(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "windrose-memory-files-"));
  const store = new Store(":memory:");
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const root = join(directory, "memory");
  const target = { db: store.memoryWriteDatabase(), root, identity: store.memoryIdentity() };
  const save = (path: string, content: string | null, actor: ChangeActor = "user", expectedEtag?: string | null) =>
    commitMemory(target, { actor, project, summary: `写入 ${path}`, changes: [{ path, content, expectedEtag }] });
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  return { root, target, save, read, put };
}

test("30 篇主题全部进入索引且不超过上限，条目过多时主线和暗坑按行截断", t => {
  const { root, put } = setup(t);
  for (let i = 0; i < 30; i++) {
    put(`${base}/topics/topic-with-a-long-name-${String(i).padStart(2, "0")}.md`, normalizeTopic(`# 主题 ${i}\n> 摘要：${"跨模块取舍与被否决的路线".repeat(5)}\n\n正文`, "", "2026-12-01"));
  }
  const line = `- ${"环境和工具的暗坑说明".repeat(12)}\n`;
  put(gotchas, `## 环境\n${line.repeat(60)}`);
  put(`${base}/active-threads.md`, line.repeat(60));
  const index = buildProjectIndex(root, project.key);
  assert.equal(index.match(/^- topics\//gmu)?.length, 30);
  assert.ok(estimateTokens(index) <= indexTokenLimit, String(estimateTokens(index)));
  assert.match(index, /另有 \d+ 条，见 gotchas\.md/);
  assert.match(index, /另有 \d+ 条，见 active-threads\.md/);
});

test("没有记忆时不生成索引，主题头部可往返解析", t => {
  const { root } = setup(t);
  assert.equal(buildProjectIndex(root, project.key), "");
  const text = normalizeTopic("没有标题的正文\n\n第二段", "备用标题", "2026-12-02");
  assert.deepEqual(parseTopic(text), { title: "备用标题", summary: "没有标题的正文", updated: "2026-12-02" });
  assert.equal(normalizeTopic(text, "其他", "2026-12-02"), text);
});

test("写入更新索引并记录变更，撤回恢复原内容且可再次撤回", t => {
  const { target, save, read } = setup(t);
  save(gotchas, "- 第一版\n");
  assert.match(read(`${base}/INDEX.md`)!, /第一版/);
  const second = save(gotchas, "- 第二版\n", "consolidator")!;
  save(gotchas, "- 第三版\n", "pa");
  save("system/USER.md", "- 无关\n");
  assert.deepEqual(listChanges(target.db).map(change => change.laterChanges), [0, 0, 1, 2]);
  const reverted = revertChange(target, second.id)!;
  assert.equal(read(gotchas), "- 第一版\n");
  assert.match(read(`${base}/INDEX.md`)!, /第一版/);
  revertChange(target, reverted.id);
  assert.equal(read(gotchas), "- 第三版\n");
  revertChange(target, listChanges(target.db).at(-1)!.id);
  assert.equal(read(gotchas), undefined);
  assert.equal(read(`${base}/INDEX.md`), undefined);
  assert.throws(() => revertChange(target, "missing"), { errorCode: "MEMORY_CHANGE_MISSING" });
});

test("版本不符、受保护文件和越界路径都拒绝，且不留下改动", t => {
  const { target, save, read } = setup(t);
  save(gotchas, "- 原文\n");
  assert.throws(() => save(gotchas, "- 覆盖\n", "user", contentHash("旧版本")), { errorCode: "MEMORY_FILE_CHANGED" });
  assert.throws(() => save(gotchas, "- 覆盖\n", "user", null), { errorCode: "MEMORY_FILE_CHANGED" });
  for (const actor of ["consolidator", "pa"] as const) {
    assert.throws(() => save("system/USER.md", "改写", actor), { errorCode: "MEMORY_USER_RULES_PROTECTED" });
  }
  for (const path of [`${base}/INDEX.md`, `${base}/../x.md`, "system/other.md", `${base}/topics/Bad Name.md`]) {
    assert.throws(() => save(path, "内容"), { errorCode: "MEMORY_PATH_INVALID" });
  }
  assert.equal(read(gotchas), "- 原文\n");
  assert.equal(listChanges(target.db).length, 1);
});

test("记录失败时恢复磁盘内容", t => {
  const { target, save, read } = setup(t);
  save(gotchas, "- 原文\n");
  assert.throws(() => commitMemory(target, { actor: "consolidator", project, summary: "失败",
    changes: [{ path: gotchas, content: "- 新内容\n" }, { path: `${base}/topics/new.md`, content: "# 新主题\n" }] },
  () => { throw new Error("游标写入失败"); }), /游标写入失败/);
  assert.equal(read(gotchas), "- 原文\n");
  assert.equal(read(`${base}/topics/new.md`), undefined);
  assert.match(read(`${base}/INDEX.md`)!, /原文/);
  assert.equal(listChanges(target.db).length, 1);
});

test("变更记录只保留最近 100 条", t => {
  const { target, save } = setup(t);
  for (let i = 0; i < 103; i++) save(gotchas, `- ${i}\n`);
  assert.equal(listChanges(target.db, 200).length, 100);
  assert.match(listChanges(target.db, 200).at(-1)!.files[0].afterContent!, /- 3\n/);
});

test("记忆根归属其他主库时不能写入", t => {
  const { target, save, read, root } = setup(t);
  save(gotchas, "- 原文\n");
  assert.equal(rootOwner(root)?.dbUuid, target.identity.dbUuid);
  const other = { ...target, identity: { ...target.identity, dbUuid: randomUUID() } };
  assert.throws(() => commitMemory(other, { actor: "user", project, summary: "", changes: [{ path: gotchas, content: "- 覆盖\n" }] }),
    { errorCode: "MEMORY_OWNER_MISMATCH" });
  assert.equal(read(gotchas), "- 原文\n");
});

test("中英文关键词都能检索到正文，标题命中优先，无关查询返回空", t => {
  const { root, put } = setup(t);
  put("system/USER.md", "- 拒绝过度设计\n");
  put(`${base}/topics/session-fork.md`, "# 会话分叉\n> 摘要：分叉不阻塞原会话\n\n使用 forkFromAssignmentId 定位来源。\n");
  put(gotchas, "- Playwright 并发过高会超时\n- 会话分叉需要适配器支持\n");
  const find = (query: string) => searchMemory(readMemoryDocuments(root, project.key), query).map(hit => hit.path);
  assert.deepEqual(find("会话分叉"), ["topics/session-fork.md", "gotchas.md"]);
  assert.deepEqual(find("playwright"), ["gotchas.md"]);
  assert.deepEqual(find("forkFromAssignmentId"), ["topics/session-fork.md"]);
  assert.deepEqual(find("过度设计"), ["USER.md"]);
  assert.deepEqual(find("支付网关"), []);
  assert.match(searchMemory(readMemoryDocuments(root, project.key), "playwright")[0].snippet, /并发过高/);
});
