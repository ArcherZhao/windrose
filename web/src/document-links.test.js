import assert from "node:assert/strict";
import test from "node:test";
import { documentAnchors, headingSlug, readableMarkdown, resolveDocumentLink } from "./document-links.js";

test("相对链接按当前文档解析，不能离开项目", () => {
  const from = "docs/plans/a.md";
  assert.deepEqual(resolveDocumentLink(from, "b.md#第-1-节"), { path: "docs/plans/b.md", hash: "第-1-节" });
  assert.deepEqual(resolveDocumentLink(from, "../%E8%AF%B4%E6%98%8E.md"), { path: "docs/说明.md", hash: "" });
  assert.deepEqual(resolveDocumentLink(from, "/README.md?plain=1"), { path: "README.md", hash: "" });
  assert.deepEqual(resolveDocumentLink(from, "#目标"), { path: from, hash: "目标" });
  assert.deepEqual(resolveDocumentLink(from, "../../src/main.ts#L3"), { unavailable: "src/main.ts" });
  assert.deepEqual(resolveDocumentLink(from, "../../../x.md"), { unavailable: "../../../x.md" });
  assert.deepEqual(resolveDocumentLink(null, "b.md"), { unavailable: "b.md" });
  for (const href of ["https://example.com/a.md", "//example.com/a.md", "mailto:a@example.com"]) {
    assert.equal(resolveDocumentLink(from, href), null);
  }
});

test("标题 id 与 GitHub 一致，重复标题加序号", () => {
  assert.equal(headingSlug("4.1 入口与位置"), "41-入口与位置");
  assert.equal(headingSlug("Use `foo_bar`, now!"), "use-foo_bar-now");
  const heading = () => ({ type: "element", tagName: "h2", properties: {}, children: [{ type: "text", value: "范围" }] });
  const tree = { type: "root", children: [heading(), heading()] };
  documentAnchors({ prefix: "doc-", from: "a.md" })(tree);
  assert.deepEqual(tree.children.map(node => node.properties.id), ["doc-范围", "doc-范围-1"]);
});

test("frontmatter 显示为代码块，正文中的分隔线不受影响", () => {
  assert.equal(readableMarkdown("---\r\nname: a\r\n---\r\n# 标题\n"), "~~~~yaml\nname: a\n~~~~\n\n# 标题\n");
  assert.equal(readableMarkdown("正文\n\n---\n"), "正文\n\n---\n");
});
