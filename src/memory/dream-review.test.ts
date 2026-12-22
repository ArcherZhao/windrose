import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { presentReview, reviewDreamProposal, reviewReasons, sameReviewContent } from "./dream-review.ts";
import { parseMemoryMarkdown } from "./markdown-store.ts";

const ref = "wr://00000000-0000-4000-8000-000000000001/result/test#chars=0-6";

function fact(id: string, title: string) {
  return parseMemoryMarkdown(`projects/git~example~a1a1a1a1a1a1/facts/${id}.md`,
    `---\nid: ${id}\nkind: fact\nevidence_refs: ["${ref}"]\n---\n# ${title}\n\n详见本轮验收回执。\n`);
}

test("Dreaming 硬去重同时比对标题和正文", () => {
  const previous = fact("previous", "验收通过");
  assert.equal(sameReviewContent(previous, fact("duplicate", "验收通过")), true);
  assert.equal(sameReviewContent(previous, fact("different", "验收失败")), false);
});

test("Dreaming 硬去重将 YAML 标题和内容相同的首行一级标题视为相同写法", () => {
  const proposal = fact("proposal", "验收通过");
  const existing = parseMemoryMarkdown("projects/git~example~a1a1a1a1a1a1/facts/existing.md",
    "---\nid: existing\nkind: fact\ntitle: 验收通过\n---\n详见本轮验收回执。\n");
  const conflicting = parseMemoryMarkdown(existing.path,
    existing.content.replace("详见本轮验收回执。", "# 验收失败\n\n详见本轮验收回执。"));

  assert.equal(sameReviewContent(existing, proposal), true);
  assert.equal(sameReviewContent(conflicting, proposal), false);
});

test("Dreaming 审核保留发给模型的全部对照条目和版本", async t => {
  const proposal = fact("proposal", "生产验收通过");
  const comparison = fact("comparison", "隔离验收通过");
  let supplied: unknown;
  const provider = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { messages } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    supplied = JSON.parse(messages[1].content).related;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      recommendation: "approve", reason: "生产结论有原件支持。",
      citations: [{ claim: "生产验收通过", evidence: 1 }], related: [],
    }) } }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) =>
    provider.close(error => error ? reject(error) : resolve())));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const review = await reviewDreamProposal({
    enabled: true, idleMinutes: 1, provider: "openai-compatible",
    baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "fixture", requestTimeoutMs: 5000, maxOutputTokens: 8192, apiKeyEnv: "WINDROSE_TEST_REVIEW_KEY",
  }, proposal, [{ ref, text: "生产验收通过" }], [comparison], t.signal);

  assert.deepEqual(supplied, [{ number: 1, title: comparison.title, body: comparison.body }]);
  assert.deepEqual(review.related, []);
  assert.deepEqual(review.compared, [{
    id: comparison.id, title: comparison.title, path: comparison.path, etag: comparison.etag,
  }]);
});

test("旧审核建议的暂缓按下一步操作换算，拿不准的不突出任何操作，并只去掉对照集为空的套话", () => {
  const stored = (recommendation: "approve" | "revise" | "defer", reason: string) =>
    ({ status: "ready" as const, recommendation, reason, createdAt: "2026-12-22T00:00:00.000Z" });
  assert.deepEqual(
    [
      presentReview(stored("defer", "现有证据为工具交付结果，请核对原始决策或偏好确认。"), "decision"),
      presentReview(stored("defer", "部分证据不可读取或无法确认与提案属于同一项目。"), "fact"),
      presentReview(stored("defer", "同项目已有类型、标题和正文都相同的记忆。"), "fact"),
      presentReview(stored("defer", "证据不足以形成持久规则。所给对照集为空。"), "pitfall"),
      presentReview(stored("defer", "与已有条目存在冲突，需核实。"), "fact"),
    ].map(({ recommendation, reason }) => [recommendation, reason]),
    [
      ["confirm", reviewReasons.ownerConfirmation("decision")],
      ["check", reviewReasons.unverifiedEvidence],
      ["reject", reviewReasons.duplicate],
      ["check", "证据不足以形成持久规则。"],
      ["check", "与已有条目存在冲突，需核实。"],
    ]);
  assert.equal(presentReview(stored("revise", "应明确范围。其余结论有证据支持；所给比较集中没有相关记忆。"), "fact").reason,
    "应明确范围。其余结论有证据支持。");
  assert.equal(presentReview(stored("revise", "范围不明确。所供对照集为空，无法判断其他记忆的重叠。"), "fact").reason, "范围不明确。");
  assert.equal(presentReview(stored("approve", "证据充分。对照集为空，可以直接批准。"), "fact").reason, "证据充分。可以直接批准。");
  assert.equal(presentReview(stored("approve", "所给对照集为空。"), "fact").reason, "所给对照集为空。");
});

test("Dreaming 结构化审核要求完整字段并允许空修订稿，保留证据校验", async t => {
  const proposal = fact("proposal", "时间戳使用 UTC");
  const evidence = [{ ref, text: "项目内所有时间戳使用 UTC。" }];
  const requests: any[] = [];
  let content: Record<string, unknown> = {
    recommendation: "approve", reason: "证据充分，可直接批准。", riskTier: "low", riskFlags: [],
    citations: [{ claim: "时间戳使用 UTC", evidence: 1 }], related: [], revision: null,
  };
  const provider = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: "stop" }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve())));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const config = {
    enabled: true, idleMinutes: 1, provider: "openai-compatible" as const, structuredOutput: "json_schema" as const,
    baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "fixture", requestTimeoutMs: 5000,
    maxOutputTokens: 8192, apiKeyEnv: "WINDROSE_TEST_REVIEW_KEY",
  };
  const review = () => reviewDreamProposal(config, proposal, evidence, [], t.signal);
  const approved = await review();
  assert.equal(approved.recommendation, "approve");
  assert.equal(approved.suggestedContent, undefined);
  const format = requests[0].response_format;
  assert.equal(format.type, "json_schema");
  assert.equal(format.json_schema.strict, true);
  const schema = format.json_schema.schema;
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["recommendation", "reason", "riskTier", "riskFlags", "citations", "related", "revision"]);
  assert.ok(schema.properties.revision.anyOf.some((branch: any) => branch.type === "null"));
  assert.match(JSON.stringify(requests[0].messages), /Set revision to null/);
  content = { ...content, recommendation: "revise", revision: { title: "项目采用 UTC", body: "时间戳统一使用 UTC。" } };
  assert.match((await review()).suggestedContent!, /时间戳统一使用 UTC。/);
  content = { ...content, citations: [{ claim: "时间戳使用 UTC", evidence: 2 }] };
  await assert.rejects(review(), /审核建议引用超出本轮材料/);
});

test("Dreaming 审核把决策和偏好交给本人确认，证据读不全时不给建议，模型旧式暂缓不突出任何操作", async t => {
  const decision = parseMemoryMarkdown("projects/git~example~a1a1a1a1a1a1/decisions/choice.md",
    `---\nid: choice\nkind: decision\nevidence_refs: ["${ref}"]\n---\n# 采用方案甲\n\n本项目采用方案甲。\n`);
  const config = (port: number) => ({
    enabled: true, idleMinutes: 1, provider: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${port}/v1`, model: "fixture", requestTimeoutMs: 5000, maxOutputTokens: 8192,
    apiKeyEnv: "WINDROSE_TEST_REVIEW_KEY",
  });
  const owner = await reviewDreamProposal(config(1), decision, [{ ref, text: "采用方案甲" }], [], t.signal);
  assert.deepEqual([owner.recommendation, owner.reason], ["confirm", reviewReasons.ownerConfirmation("decision")]);
  const unreadable = await reviewDreamProposal(config(1), decision, [], [], t.signal);
  assert.deepEqual([unreadable.recommendation, unreadable.reason], ["check", reviewReasons.unverifiedEvidence]);

  const provider = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      recommendation: "defer", reason: "只是某次验收的状态，驳回即可。",
    }) } }] }));
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve())));
  const address = provider.address();
  assert.ok(address && typeof address === "object");
  const review = await reviewDreamProposal(config(address.port), fact("snapshot", "本轮验收通过"),
    [{ ref, text: "本轮验收通过" }], [], t.signal);
  assert.equal(review.recommendation, "check");
});
