import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Store } from "../server/store.ts";
import { listChanges } from "./changelog.ts";
import { readMemoryConfig } from "./config.ts";
import { consolidate, Consolidator, type ConsolidationBatch, type MemorySignal } from "./consolidator.ts";
import { topicLimit } from "./markdown-store.ts";
import type { ProjectIdentity } from "./types.ts";

const project: ProjectIdentity = { key: "shared~consolidate", metadata: { kind: "shared", memoryKey: "consolidate" } };
const base = `projects/${project.key}`;
const signal: MemorySignal = { kind: "delivery", task: "任务", goal: "目标", text: "TOOL_OUTPUT_TEXT", userTexts: ["别加状态机"] };
const upsert = (target: string, content: string) => ({ op: "upsert", target, content, summary: `更新 ${target}` });

function setup(t: TestContext, answers: (unknown | ((input: any) => unknown))[]) {
  const directory = mkdtempSync(join(tmpdir(), "windrose-consolidator-"));
  const store = new Store(":memory:");
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const root = join(directory, "memory");
  const target = { db: store.memoryWriteDatabase(), root, identity: store.memoryIdentity() };
  const config = readMemoryConfig({ dreaming: { enabled: true, provider: "openai-compatible", idleMinutes: 0.001 } }, directory).dreaming;
  const requests: any[] = [];
  const instructions: string[] = [];
  const request = async (_config: unknown, instruction: string, content: string) => {
    instructions.push(instruction);
    requests.push(JSON.parse(content));
    const answer = answers.shift();
    assert.notEqual(answer, undefined, "多余的模型请求");
    return typeof answer === "function" ? answer(requests.at(-1)) : answer;
  };
  let advanced = 0;
  const batch = (signals = [signal]): ConsolidationBatch =>
    ({ projectKey: project.key, project, projectName: "项目", signals, advance: () => { advanced++; } });
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  put(`${base}/project.meta.json`, JSON.stringify(project.metadata));
  const read = (path: string) => existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
  const run = (value = batch()) => consolidate(value, target, config, t.signal, request);
  return { target, config, request, requests, instructions, batch, put, read, run, advanced: () => advanced };
}

test("没有信号或没有长期信息时不改文件，仍推进游标", async t => {
  const f = setup(t, [{ affected: [], newTopic: null, reason: "例行交付" }]);
  await f.run(f.batch([]));
  assert.equal(f.requests.length, 0);
  await f.run();
  assert.equal(f.requests.length, 1);
  assert.equal(f.advanced(), 2);
  assert.equal(listChanges(f.target.db).length, 0);
});

test("只读取受影响文件，合并改写、新建和删除主题并刷新索引", async t => {
  const f = setup(t, [
    { affected: ["gotchas.md", "topics/old.md", "topics/missing.md", "../x"], newTopic: { slug: "Fork", title: "会话分叉" }, reason: "有新约束" },
    { operations: [upsert("gotchas.md", "## 环境\n- 新暗坑"), { op: "delete", target: "topics/old.md", content: "", summary: "已过时" },
      upsert("topics/fork.md", "> 摘要：分叉不阻塞原会话\n\n正文")] },
  ]);
  f.put(`${base}/gotchas.md`, "- 旧暗坑\n");
  f.put(`${base}/topics/old.md`, "# 旧主题\n> 摘要：旧\n");
  f.put(`${base}/topics/keep.md`, "# 保留\n> 摘要：KEEP_SUMMARY\n\nKEEP_BODY\n");
  await f.run();
  assert.match(f.requests[0].index, /KEEP_SUMMARY/);
  assert.deepEqual(f.requests[1].files.map((file: any) => file.target), ["gotchas.md", "topics/old.md"]);
  assert.doesNotMatch(JSON.stringify(f.requests), /KEEP_BODY/);
  assert.equal(f.read(`${base}/gotchas.md`), "## 环境\n- 新暗坑\n");
  assert.equal(f.read(`${base}/topics/old.md`), undefined);
  assert.match(f.read(`${base}/topics/fork.md`)!, /^# 会话分叉\n> 摘要：分叉不阻塞原会话（更新：\d{4}-\d{2}-\d{2}）\n\n正文\n$/);
  assert.match(f.read(`${base}/INDEX.md`)!, /topics\/fork\.md：分叉不阻塞原会话/);
  assert.equal(f.advanced(), 1);
  const [change] = listChanges(f.target.db);
  assert.deepEqual([change.actor, change.projectKey, change.files.length], ["consolidator", project.key, 3]);
});

test("全局偏好请求只包含用户原话，没有原话时不可选择该文件", async t => {
  const f = setup(t, [
    { affected: ["observed-preferences.md", "gotchas.md"], newTopic: null, reason: "" },
    { operations: [upsert("gotchas.md", "- 暗坑")] },
    { operations: [upsert("observed-preferences.md", "- 不加状态机（已触发 1 次，最近 2026-12-01；反例：无）")] },
    { affected: ["observed-preferences.md"], newTopic: null, reason: "" },
  ]);
  await f.run();
  assert.deepEqual(Object.keys(f.requests[2]).sort(), ["date", "files", "userTexts"]);
  assert.doesNotMatch(JSON.stringify(f.requests[2]), /TOOL_OUTPUT_TEXT/);
  assert.match(f.read("system/observed-preferences.md")!, /不加状态机/);
  await f.run(f.batch([{ ...signal, userTexts: [] }]));
  assert.equal(f.requests.length, 4);
  assert.equal(f.advanced(), 2);
});

test("改写未读取的文件、USER.md 或返回无效操作时整批拒绝且不推进", async t => {
  for (const operation of [upsert("active-threads.md", "内容"), upsert("USER.md", "铁律"), upsert("gotchas.md", " "),
    { op: "delete", target: "gotchas.md", content: "", summary: "" }]) {
    const f = setup(t, [{ affected: ["gotchas.md", "USER.md"], newTopic: null, reason: "" }, { operations: [operation] }]);
    f.put(`${base}/gotchas.md`, "- 原文\n");
    await assert.rejects(f.run(), /整编模型/);
    assert.equal(f.read(`${base}/gotchas.md`), "- 原文\n");
    assert.equal(f.advanced(), 0);
  }
});

test("模型请求期间文件被修改时不覆盖、不推进", async t => {
  const f = setup(t, [{ affected: ["gotchas.md"], newTopic: null, reason: "" }, () => {
    f.put(`${base}/gotchas.md`, "- 用户刚改的\n");
    return { operations: [upsert("gotchas.md", "- 模型版本")] };
  }]);
  f.put(`${base}/gotchas.md`, "- 原文\n");
  await assert.rejects(f.run(), { errorCode: "MEMORY_FILE_CHANGED" });
  assert.equal(f.read(`${base}/gotchas.md`), "- 用户刚改的\n");
  assert.equal(f.advanced(), 0);
});

test("空闲后自动处理全部批次，手动请求无需等待空闲", async t => {
  const f = setup(t, Array.from({ length: 3 }, () => ({ affected: [], newTopic: null, reason: "" })));
  let idle = false;
  const pending = [f.batch(), f.batch()];
  const consolidator = new Consolidator({ config: f.config, target: f.target, isIdle: () => idle, request: f.request,
    onError: error => { throw error; }, nextBatch: () => pending.shift() });
  t.after(() => consolidator.close());
  consolidator.start();
  await delay(1_300);
  assert.equal(f.requests.length, 0, "忙碌时不整编");
  idle = true;
  for (let i = 0; i < 60 && f.advanced() < 2; i++) await delay(100);
  assert.equal(f.advanced(), 2);
  for (let i = 0; i < 30 && pending.length; i++) await delay(100);
  await delay(1_200);
  idle = false;
  pending.push(f.batch());
  assert.equal(consolidator.requestRun(), undefined);
  for (let i = 0; i < 30 && f.advanced() < 3; i++) await delay(50);
  assert.equal(f.advanced(), 3);
});

test("主题已满时要求归入现有主题，不再新建", async t => {
  const f = setup(t, [{ affected: ["topics/t0.md"], newTopic: { slug: "extra", title: "多余主题" }, reason: "有新约束" },
    { operations: [upsert("topics/t0.md", "> 摘要：并入新约束\n\n正文")] }]);
  for (let i = 0; i < topicLimit; i++) f.put(`${base}/topics/t${i}.md`, `# 主题 ${i}\n> 摘要：旧\n`);
  await f.run();
  assert.match(f.instructions[0], /已满 30 篇/);
  assert.equal(f.requests[1].newTopic, undefined);
  assert.equal(f.read(`${base}/topics/extra.md`), undefined);
  assert.match(f.read(`${base}/topics/t0.md`)!, /并入新约束/);
});
