import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown, defaultRehypePlugins } from "streamdown";
import { cardAtReadingTop, markReadingBlocks, readingTextVersion } from "./reading-position.js";

test("阅读内容版本区分相同长度的内容变化", () => {
  assert.equal(readingTextVersion("早上好"), readingTextVersion("早上好"));
  assert.notEqual(readingTextVersion("早上好"), readingTextVersion("晚上好"));
});

test("长会话快照按顺序查找，几何读取量随行数对数增长", () => {
  let reads = 0;
  const cards = Array.from({ length: 900 }, (_, index) => ({
    getBoundingClientRect() {
      reads++;
      return { top: index * 120, bottom: (index + 1) * 120 };
    },
  }));
  assert.equal(cardAtReadingTop(cards, 120 * 687 + 1), cards[687]);
  assert.ok(reads <= 14, `read ${reads} card rectangles`);
});

test("Markdown 块标记源位置，在 sanitize 与 harden 之间保留重复段落身份", () => {
  const markdown = "# 标题\n\n重复\n\n- 项目\n\n重复";
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static",
    skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize, defaultRehypePlugins.undoubleClobberPrefix,
      markReadingBlocks, defaultRehypePlugins.harden],
  }, markdown));
  for (const index of [markdown.indexOf("重复"), markdown.lastIndexOf("重复")]) {
    assert.match(html, new RegExp(`data-reading-start="${index}" data-reading-end="${index + 2}" data-reading-text-start="${index}">重复`));
  }
  assert.match(html, /<h1[^>]+data-reading-start="0"/);
  assert.match(html, /<li[^>]+data-reading-start=/);
});

test("流式块归一化 CRLF 后的局部坐标映射回原始片段", () => {
  const raw = "上段\r\n\r\n正文";
  const normalizedOffset = "上段\n\n".length;
  const removed = [...raw.matchAll(/\r\n/g)].map(match => match.index);
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static",
    skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize,
      [markReadingBlocks, normalizedOffset, 2, removed], defaultRehypePlugins.harden],
  }, "正文"));
  assert.match(html, new RegExp(`data-reading-start="${raw.indexOf("正文")}" data-reading-end="${raw.length}"`));
});

test("代码包装层保留每行源位置，支持原文中部对应到内部滚动行", () => {
  const text = "前文\n\n```js\nconst x = 1;\nconst y = 2;\n```";
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static",
    skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize, markReadingBlocks, defaultRehypePlugins.harden],
  }, text));
  const starts = [text.indexOf("const x"), text.indexOf("const y")];
  assert.match(html, new RegExp(`data-reading-code-lines="${starts.join(",")}"`));
  assert.match(html, /data-streamdown="code-block-body"/);
});

test("混排行内标记的文本叶区间与实际渲染顺序一致，沿用原有 DOM", () => {
  const markdown = "**粗体** [链接](https://example.com) `代码`\n长段落后半部分";
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static", skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize, markReadingBlocks, defaultRehypePlugins.harden],
  }, markdown));
  const map = JSON.parse(/data-reading-text-map="([^"]+)"/.exec(html)[1].replaceAll("&quot;", '"'));
  const entries = map.entries;
  const code = entries[4][1].entries[0][1];
  assert.deepEqual(code.runs, [markdown.indexOf("代码"), markdown.indexOf("代码") + 2, 0]);
  const link = entries[2][1].entries[0][1];
  assert.deepEqual(link.runs, [markdown.indexOf("链接"), markdown.indexOf("链接") + 2, 0]);
  const tail = entries[5][1];
  assert.deepEqual(tail.runs, [markdown.indexOf("长段落"), markdown.length, 1]);
  assert.match(html, /<button[^>]+data-streamdown="link"/);
  assert.equal((html.match(/<span/g) ?? []).length, 1);
});


test("转义、实体和 CRLF 不影响同叶后续文本行的源位置", () => {
  const text = "说明\\_x &amp; 之后\r\n重复行\r\n重复行\r\n最终一行";
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static", skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize, markReadingBlocks, defaultRehypePlugins.harden],
  }, text));
  const map = JSON.parse(/data-reading-text-map="([^"]+)"/.exec(html)[1].replaceAll("&quot;", '"'));
  const runs = map.entries[0][1].runs;
  const starts = runs.filter((_, index) => index % 3 === 0);
  assert.ok(starts.includes(text.indexOf("重复行")));
  assert.ok(starts.includes(text.lastIndexOf("重复行")));
  assert.ok(starts.includes(text.indexOf("最终一行")));
});

test("实体产生额外换行时，仍能精确映射后续相同的源行", () => {
  const text = "前文 &#10; 额外换行\n重复\n重复\n最终";
  const html = renderToStaticMarkup(React.createElement(Streamdown, {
    mode: "static", skipHtml: true,
    rehypePlugins: [defaultRehypePlugins.sanitize, markReadingBlocks, defaultRehypePlugins.harden],
  }, text));
  const map = JSON.parse(/data-reading-text-map="([^"]+)"/.exec(html)[1].replaceAll("&quot;", '"'));
  const starts = map.entries[0][1].runs.filter((_, index) => index % 3 === 0);
  assert.ok(starts.includes(text.indexOf("重复")));
  assert.ok(starts.includes(text.lastIndexOf("重复")));
  assert.ok(starts.includes(text.indexOf("最终")));
});
