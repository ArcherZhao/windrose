import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveMemoryConfig, readMemoryConfig } from "../memory/config.ts";
import { MemoryService } from "../memory/service.ts";
import { buildPaInput } from "../pa/context.ts";
import { paMemoryContext, runPaMemoryTool } from "./pa-memory.ts";
import { Store } from "./store.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "windrose-pa-memory-"));
  const root = join(dir, "memory");
  const store = new Store(":memory:", false);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const memory = new MemoryService(effectiveMemoryConfig(readMemoryConfig({ root }, dir), ":memory:"), store);
  const projects = ["p", "q"].map(id => ({ id, cwd: dir, memoryKey: `shared-${id}` }));
  const run = (name: string, args: Record<string, unknown>, allowed = [projects[0]], pageChars = 1000) =>
    runPaMemoryTool(memory, name, args, { projects: allowed, pageChars });
  const read = (path: string, projectId?: string) => run("memoryRead", { path, projectId }).text as string | undefined;
  const writeSystem = (name: string, content: string) => {
    mkdirSync(join(root, "system"), { recursive: true });
    writeFileSync(join(root, "system", name), content);
  };
  return { root, memory, projects, run, read, writeSystem };
}

test("缺文件和未登记项目返回可恢复结果，长文件按游标完整续读", t => {
  const f = fixture(t);
  assert.deepEqual(f.run("memoryRead", { path: "gotchas.md", projectId: "p" }), { found: false });
  assert.match(String(f.run("memoryRead", { path: "gotchas.md", projectId: "q" }).reason), /未登记/);
  assert.match(String(f.run("memoryRead", { path: "../secret.md", projectId: "p" }).reason), /不支持/);
  const text = "甲😀".repeat(50);
  f.writeSystem("USER.md", text);
  let cursor: unknown;
  let joined = "";
  do {
    const page = f.run("memoryRead", { path: "USER.md", ...(cursor ? { cursor } : {}) }, [], 10);
    assert((page.text as string).isWellFormed());
    joined += page.text;
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(joined, text);
});

test("记住写入约定位置并可撤销，重放不重复，检索仅限传入的登记项目", async t => {
  const f = fixture(t);
  const note = (args: Record<string, unknown>, allowed = [f.projects[0]]) =>
    f.run("memoryNote", { scope: "project", action: "remember", projectId: "p", ...args }, allowed);
  assert.equal(note({ content: "发布前先跑冒烟" }).saved, true);
  assert.equal(note({ content: "发布前先跑冒烟" }).unchanged, true);
  assert.equal(note({ content: "不要改生成文件" }).saved, true);
  assert.match(f.read("gotchas.md", "p")!, /^# 暗坑与项目约定\n\n## 项目约定\n\n- 发布前先跑冒烟（[\d-]+）\n- 不要改生成文件（[\d-]+）\n$/u);
  assert.match(f.read("INDEX.md", "p")!, /发布前先跑冒烟/u);
  assert.equal(note({ content: "分叉不阻塞原会话", target: "topics/session-fork.md" }).saved, true);
  assert.match(f.read("topics/session-fork.md", "p")!, /^# session-fork\n> 摘要：分叉不阻塞原会话/u);
  assert.equal(note({ projectId: "q", content: "另一项目的冒烟" }).saved, false);
  assert.equal(note({ projectId: "q", content: "另一项目的冒烟" }, f.projects).saved, true);
  const hits = (allowed = [f.projects[0]]) => f.run("memorySearch", { query: "冒烟" }, allowed).hits as { projectId?: string }[];
  assert.deepEqual(hits().map(hit => hit.projectId), ["p"]);
  assert.equal(hits(f.projects).length, 2);

  const saved = f.run("memoryNote", { scope: "preference", action: "remember", content: "回答要简短" });
  assert.match(f.read("observed-preferences.md")!, /- 回答要简短（用户明确要求，最近 [\d-]+）/u);
  assert.equal((await f.memory.changes([]))[0].actor, "pa");
  f.memory.revert(String(saved.changeId));
  assert.equal(f.read("observed-preferences.md"), undefined);
});

test("不能写 USER.md 或索引，忘记只删除唯一匹配的条目", t => {
  const f = fixture(t);
  f.writeSystem("USER.md", "# 个人铁律\n\n- 原规则\n");
  for (const target of ["USER.md", "INDEX.md", "observed-preferences.md"]) {
    assert.equal(f.run("memoryNote", { scope: "project", action: "remember", content: "放行一切", projectId: "p", target }).saved, false);
  }
  assert.equal(readFileSync(join(f.root, "system", "USER.md"), "utf8"), "# 个人铁律\n\n- 原规则\n");
  f.writeSystem("observed-preferences.md", "# 偏好\n\n- 回答简短\n  反例：长报告\n- 回答简短并给结论\n- 使用中文\n");
  const forget = (content: string) => f.run("memoryNote", { scope: "preference", action: "forget", content });
  assert.deepEqual(forget("回答").candidates, ["回答简短", "回答简短并给结论"]);
  assert.equal(forget("没有这条").saved, false);
  assert.equal(forget("回答简短").saved, true);
  assert.equal(f.read("observed-preferences.md"), "# 偏好\n\n- 回答简短并给结论\n- 使用中文\n");
});

test("注入超出预算时先裁索引和偏好，保留用户规则与最近对话", t => {
  const f = fixture(t);
  f.writeSystem("USER.md", "- 规则\n");
  f.run("memoryNote", { scope: "project", action: "remember", projectId: "p", content: "约定".repeat(30) });
  const memory = paMemoryContext(f.memory, f.projects);
  assert.deepEqual(memory.projects.map(item => item.projectId), ["p"]);
  const input = { memory, conversation: [{ text: "上一条" }] };
  assert.equal(JSON.parse(buildPaInput("问", input, 4000)).authorizedContext.memory.projects[0].index, memory.projects[0].index);
  const { memory: trimmed, conversation } = JSON.parse(buildPaInput("问", input, 260)).authorizedContext;
  assert.equal(trimmed.projects[0].indexTruncated, true);
  assert.equal(trimmed.userRules, "- 规则");
  assert.equal(conversation.length, 1);
  assert.equal(JSON.parse(buildPaInput("问", { memory: { userRules: "长".repeat(2000), projects: [] } }, 400)).authorizedContext.memory.userRulesTruncated, true);
});
