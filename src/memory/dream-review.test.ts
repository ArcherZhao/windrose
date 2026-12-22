import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { reviewDreamProposal, sameReviewContent } from "./dream-review.ts";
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
