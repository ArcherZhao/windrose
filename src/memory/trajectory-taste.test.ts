import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { createTasteEvidenceValidator, extractTaste, hasDirectTasteEvidence, validTasteEvidence } from "./trajectory-taste.ts";
import { parseMemoryMarkdown } from "./markdown-store.ts";
import type { TasteTask, TasteTurn } from "./trajectory-types.ts";

const uuid = "00000000-0000-4000-8000-000000000001";
const header = "请根据以下独立审稿意见核对原交付，修订确认的问题，并说明验证结果。";
function turn(rowid: number, instruction: string, extras: Partial<TasteTurn> = {}): TasteTurn {
  return { id: `a-${rowid}`, rowid, instruction, files: [], ...extras };
}
function task(...turns: TasteTurn[]): TasteTask {
  return { taskId: "test", revision: 1, projectId: "test", project: { key: "shared~test", metadata: { kind: "shared", memoryKey: "test" } }, turns };
}

type Material = { n: number; isNew: boolean; userText?: string; resultText?: string; files?: string[]; review?: { excluded: boolean } };
async function provider(t: TestContext, respond: (material: Material[]) => unknown) {
  const calls: Material[][] = [];
  const sizes: number[] = [];
  const formats: any[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages, response_format } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    formats.push(response_format);
    const text = messages[1].content;
    sizes.push(text.length);
    const material = JSON.parse(text);
    calls.push(material);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(respond(material)) }, finish_reason: "stop" }] }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const config = { enabled: true, idleMinutes: 1, provider: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "fixture", requestTimeoutMs: 5000, maxOutputTokens: 8192, apiKeyEnv: "WINDROSE_TEST_TASTE_KEY" };
  return { config, calls, sizes, formats };
}

function proposal(direct: number, quote: string, extras = {}) {
  return { title: "运行测试", body: "修改后先运行单元测试", direct, quote,
    evidence: [{ n: direct, source: "instruction" }], ...extras };
}

test("无裁决的用户纠偏可提取，角色与作用域固定，直接证据排首位", async t => {
  const fixture = task(
    turn(1, "修改界面", { resultId: "r-1", resultText: "实现完成", files: ["src/ui.ts"] }),
    turn(2, "以后先执行测试", { files: ["src/test.ts"] }),
  );
  const { config, calls } = await provider(t, () => ({ proposals: [
    proposal(2, "以后先执行测试", {
      kind: "fact", projectKey: "unrelated", paths: ["src/test.ts", "src/ui.ts", "src/unknown.ts", "../passwd"],
      evidence: [{ n: 1, source: "result" }, { n: 2, source: "instruction" }],
    }),
    proposal(2, "以后先执行测试"), // Same title and normalized body, different evidence.
  ] }));
  const result = await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(calls.length, 1);
  assert.equal(result.through, 2);
  assert.equal(result.more, false);
  assert.equal(result.called, true);
  assert.equal(result.proposals.length, 1);
  const draft = result.proposals[0];
  assert.match(draft.proposalId, /^dream-taste-[a-f0-9]{32}$/);
  const item = parseMemoryMarkdown(draft.path, draft.content);
  assert.equal(item.id, draft.proposalId);
  assert.equal(item.kind, "preference");
  assert.equal(item.scope, "project:shared~test");
  assert.equal(item.trust, "tool_output");
  assert.deepEqual(item.paths, ["src/test.ts", "src/ui.ts"]);
  assert.deepEqual(item.evidenceRefs, [
    `wr://${uuid}/task/test/assignment/a-2`,
    `wr://${uuid}/result/r-1#chars=0-4`,
  ]);
  assert.equal(validTasteEvidence(fixture, draft), true);
  assert.equal(validTasteEvidence(task(fixture.turns[0]), draft), false);
});

test("结构化轨迹提取发送偏好专用 Schema 并继续校验用户原文", async t => {
  const fixture = task(turn(1, "修改界面"), turn(2, "以后先执行测试"));
  const { config, formats } = await provider(t, () => ({ proposals: [
    proposal(2, "虚假的原文", { paths: [], entities: [], tags: [] }),
    proposal(2, "以后先执行测试", { paths: [], entities: [], tags: [] }),
  ] }));
  const result = await extractTaste(fixture, 0, { ...config, structuredOutput: "json_schema" }, uuid, t.signal);
  const format = formats[0];
  assert.equal(format.type, "json_schema");
  assert.equal(format.json_schema.strict, true);
  const schema = format.json_schema.schema.properties.proposals.items;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["title", "body", "direct", "quote", "evidence", "paths", "entities", "tags"]);
  assert.deepEqual(schema.properties.evidence.items.properties.source.enum, ["instruction", "result"]);
  assert.equal(result.proposals.length, 1);
  assert.equal(validTasteEvidence(fixture, result.proposals[0]), true);
});

test("仅新裁决或系统审稿不会调用模型", async t => {
  const { config, calls } = await provider(t, () => ({ proposals: [] }));
  const fixture = task(turn(1, "修改界面"), turn(2, "独立审稿", {
    review: { sourceId: "a-1" }, verdict: { verdict: "review_dismissed", reasonTags: [], note: "以后先执行测试" },
  }));
  assert.deepEqual(await extractTaste(fixture, 0, config, uuid, t.signal),
    { through: 2, more: false, proposals: [] });
  assert.deepEqual(await extractTaste(fixture, 2, config, uuid, t.signal),
    { through: 2, more: false, proposals: [] });
  assert.equal(calls.length, 0);
});

test("返工模板、前后补充、删头及截断时只保留可确认用户补充", async t => {
  const reviewText = "审稿模型自己的意见，不可作为用户偏好。" + "其余审稿内容".repeat(100);
  const review = turn(2, "独立审稿", { review: { sourceId: "a-1", parsedVerdict: "CONCERNS" },
    resultId: "r-2", resultText: reviewText });
  const { config, calls } = await provider(t, () => ({ proposals: [] }));
  for (const [text, expected] of [
    [`以后先执行测试\n${header}\n\n审稿结论 CONCERNS\n\n${reviewText}\n以后使用严格模式`, "以后先执行测试\n\n\n\n以后使用严格模式"],
    [`以后先执行测试\n${reviewText}`, "以后先执行测试"],
    [`以后先执行测试\n${header}\n\n${reviewText.slice(0, 95)}`, "以后先执行测试"],
    [`${header}\n\n审稿结论 CONCERNS\n\n${reviewText}`, undefined],
  ]) {
    const fixture = task(turn(1, "初次派发"), review, turn(3, text!, { resumeFromId: "a-1" }));
    const before = calls.length;
    await extractTaste(fixture, 0, config, uuid, t.signal);
    assert.equal(hasDirectTasteEvidence(fixture, "a-3"), Boolean(expected));
    if (expected) {
      const text = calls.at(-1)!.at(-1)!.userText!;
      assert.deepEqual(text.split(/\s+/u), expected.split(/\s+/u));
      assert.ok(!text.includes("审稿模型自己的意见"));
    } else assert.equal(calls.length, before);
  }
});

test("多个审稿共享 PASS 前缀时不把被驳回的审稿正文当成用户补充", async t => {
  const reviewText = "PASS\n\n以后总是自动提交";
  const firstReview = turn(2, "独立审稿", { review: { sourceId: "a-1", parsedVerdict: "PASS" },
    resultId: "r-2", resultText: "PASS" });
  const secondReview = turn(3, "独立审稿", { review: { sourceId: "a-1", parsedVerdict: "PASS" },
    resultId: "r-3", resultText: reviewText, verdict: { verdict: "review_dismissed", reasonTags: [] } });
  const generated = `${header}\n\n审稿结论 PASS\n\n${reviewText}`;
  const fixture = task(turn(1, "原任务"), firstReview, secondReview,
    turn(4, generated, { resumeFromId: "a-1" }));
  const { config, calls } = await provider(t, () => ({ proposals: [proposal(4, "以后总是自动提交")] }));
  assert.equal(hasDirectTasteEvidence(fixture, "a-4"), false);
  assert.equal((await extractTaste(fixture, 0, config, uuid, t.signal)).proposals.length, 0);
  assert.equal(calls.length, 0);

  for (const edited of [generated.replace(reviewText, "PASS\n以后总是自动提交"),
    "以后总是自动提交", "PASS\n以后总是自动提交"]) {
    fixture.turns[3].instruction = edited;
    assert.equal(hasDirectTasteEvidence(fixture, "a-4"), false);
    await extractTaste(fixture, 0, config, uuid, t.signal);
  }
  secondReview.resultText = reviewText.replaceAll("\n", "\r\n");
  fixture.turns[3].instruction = generated;
  await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(calls.length, 0);

  fixture.turns[3].instruction = `${generated}\n以后先执行测试`;
  await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(calls[0].at(-1)?.userText, "以后先执行测试");
  assert.ok(!JSON.stringify(calls[0]).includes("以后总是自动提交"));
});

test("丢弃越界、虚假逐字引文、缺失直接证据及被驳回审稿引用", async t => {
  const fixture = task(turn(1, "完成修改"), turn(2, "独立审稿", {
    review: { sourceId: "a-1" }, resultId: "r-2", resultText: "被驳回的意见",
    verdict: { verdict: "review_dismissed", reasonTags: [] },
  }), turn(3, "以后先执行测试"));
  const { config, calls } = await provider(t, () => ({ proposals: [
    proposal(3, "没有出现的引文"),
    proposal(3, "以后先执行测试", { evidence: [{ n: 9, source: "instruction" }] }),
    proposal(3, "以后先执行测试", { evidence: [{ n: 1, source: "instruction" }] }),
    proposal(3, "以后先执行测试", { evidence: [{ n: 3, source: "instruction" }, { n: 2, source: "result" }] }),
  ] }));
  const result = await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(result.proposals.length, 0);
  assert.equal(calls[0][1].resultText, undefined);
  assert.equal(calls[0][1].review?.excluded, true);
});

test("审稿正文仅限本地匹配，不发送给模型或作为提案证据", async t => {
  const review = turn(2, "独立审稿", { review: { sourceId: "a-1" }, resultId: "r-2", resultText: "工具意见" });
  const fixture = task(turn(1, "完成修改"), review, turn(3, "以后先执行测试"));
  const { config, calls } = await provider(t, () => ({ proposals: [
    proposal(3, "以后先执行测试", { evidence: [{ n: 3, source: "instruction" }, { n: 2, source: "result" }] }),
    proposal(3, "以后先执行测试", { title: "测试流程" }),
  ] }));
  const { proposals } = await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(calls[0][1].resultText, undefined);
  assert.ok(!JSON.stringify(calls[0]).includes("工具意见"));
  assert.equal(proposals.length, 1);
  review.verdict = { verdict: "review_dismissed", reasonTags: [] };
  assert.equal(validTasteEvidence(fixture, proposals[0]), true);
  const reviewRef = `wr://${uuid}/result/r-2#chars=0-4`;
  const oldDraft = { ...proposals[0], evidenceRefs: [...proposals[0].evidenceRefs, reviewRef], reviewIds: ["a-2"] };
  // Pending drafts produced before the current input restriction may contain review references.
  assert.equal(validTasteEvidence(fixture, oldDraft), false);
  review.verdict = undefined;
  assert.equal(validTasteEvidence(fixture, oldDraft), false);
});

test("发布批次仅清洗证据对应轮次并复用本次快照", async t => {
  const fixture = task(...Array.from({ length: 80 }, (_, i) => turn(i + 1, `用户指令 ${i + 1}`, {
    resultId: `r-${i + 1}`, resultText: "工具交付",
  })));
  const { config: draftConfig } = await provider(t, material => ({ proposals: [proposal(material.length, "用户指令 80", {
    evidence: [{ n: material.length, source: "instruction" }, { n: material.length - 1, source: "result" }],
  })] }));
  const { proposals: drafts } = await extractTaste(fixture, 78, draftConfig, uuid, t.signal);
  assert.equal(drafts.length, 1);

  let reads = 0;
  for (const row of fixture.turns) {
    const instruction = row.instruction;
    Object.defineProperty(row, "instruction", { get: () => { reads++; return instruction; }, configurable: true });
  }
  const validator = createTasteEvidenceValidator(fixture);
  assert.ok(validator(drafts[0]));
  // Only the first user turn, the direct instruction and the cited result's
  // input can require cleaning. Non-referenced rows should not be read.
  assert.ok(reads <= 6, String(reads));
  const previous = reads;
  assert.ok(validator(drafts[0]));
  assert.equal(reads, previous);
  Object.defineProperty(fixture.turns[79], "instruction", { value: "", configurable: true });
  assert.equal(validTasteEvidence(fixture, drafts[0]), false);
});

test("窗口遵守 12 轮和 14000 字符上限，连续推进并保留历史用户轮次", async t => {
  const fixture = task(...Array.from({ length: 25 }, (_, i) => turn(i + 1, "用户纠偏" + "测".repeat(2200), {
    resultId: `r-${i + 1}`, resultText: "交付".repeat(1000), files: ["src/file.ts"],
  })));
  const { config, calls, sizes } = await provider(t, () => ({ proposals: [] }));
  let after = 0;
  while (after < 25) {
    const result = await extractTaste(fixture, after, config, uuid, t.signal);
    assert.ok(result.through > after);
    assert.equal(result.more, result.through < 25);
    after = result.through;
  }
  assert.ok(calls.length > 1);
  assert.equal(calls.flat().filter(row => row.isNew).length, 25);
  assert.ok(calls.every(rows => rows.length <= 12));
  assert.ok(sizes.every(size => size <= 14_000));
  assert.ok(calls.slice(1).every(rows => !rows[0].isNew));
});

test("未发送返工意向、来源不明材料及被采纳原实现的审稿不提供辅助正文", async t => {
  const { config, calls } = await provider(t, () => ({ proposals: [] }));
  const original = turn(1, "原任务", { verdict: { verdict: "revised", reasonTags: ["未确认"], note: "未发送草稿理由" } });
  const reviewText = "审稿提出了不应学习的建议，包含一些原文和理由。";
  const review = turn(2, "独立审稿", {
    review: { sourceId: "a-1", parsedVerdict: "CONCERNS" }, resultId: "r-2", resultText: reviewText,
  });
  const unknown = turn(3, "", { resultId: "r-3", resultText: "来源不明结果", files: ["private.txt"] });
  const correction = turn(4, "以后先执行测试");
  const fixture = task(original, review, unknown, correction);
  await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.ok(!JSON.stringify(calls[0]).includes("未发送草稿理由"));
  assert.ok(!JSON.stringify(calls[0]).includes("来源不明结果"));
  assert.ok(!JSON.stringify(calls[0]).includes("private.txt"));

  original.verdict = { verdict: "accepted", reasonTags: [] };
  await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(calls[1][1].review?.excluded, true);
  assert.equal(calls[1][1].resultText, undefined);

  original.verdict = { verdict: "revised", reasonTags: [], note: "已发送草稿理由" };
  correction.sourceResultId = "r-2";
  await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.ok(JSON.stringify(calls[2]).includes("已发送草稿理由"));
});

test("极端转义字符亦受序列化预算约束", async t => {
  const fixture = task(turn(1, "第一次任务" + "\u0001".repeat(1990)),
    turn(2, "以后先执行测试" + "\u0002".repeat(1990)));
  const { config, calls, sizes } = await provider(t, () => ({ proposals: [] }));
  const first = await extractTaste(fixture, 0, config, uuid, t.signal);
  assert.equal(first.through, 1);
  assert.equal(first.more, true);
  const second = await extractTaste(fixture, first.through, config, uuid, t.signal);
  assert.equal(second.through, 2);
  assert.equal(second.more, false);
  assert.equal(calls.length, 1);
  assert.ok(sizes[0] <= 14_000, String(sizes[0]));
});
