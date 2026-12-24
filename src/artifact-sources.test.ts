import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactKind, artifactSources } from "./artifact-sources.ts";

const paths = (markdown: string) => artifactSources(markdown).map(item => item.path);

test("links and images accept any file type in path form", () => {
  assert.deepEqual(artifactSources("![图](/tmp/a.png) 见 [源码](src/x.ts:12) 和 [日志](./out/run#L3)"), [
    { source: "/tmp/a.png", path: "/tmp/a.png", kind: "image" },
    { source: "src/x.ts:12", path: "src/x.ts", kind: "text" },
    { source: "./out/run#L3", path: "./out/run", kind: "other" },
  ]);
  assert.deepEqual(paths("[a](~/notes/a.md) [b](../b.html) [c](<docs/带 空格.md>)"), ["~/notes/a.md", "../b.html", "docs/带 空格.md"]);
  assert.deepEqual(paths("[ref][r]\n\n[r]: /tmp/ref.png"), ["/tmp/ref.png"]);
});

test("inline code counts only previewable files without spaces", () => {
  assert.deepEqual(paths("`/tmp/shot.png` `docs/x.md` `src/x.ts:12` `pnpm test a/b.md` `/tmp/mock.html:3:2`"),
    ["/tmp/shot.png", "docs/x.md", "/tmp/mock.html"]);
});

test("ignores URLs, fenced code, bare text and non-path forms", () => {
  assert.deepEqual(paths([
    "[web](https://example.com/a.png) [anchor](#x) [proto](//host/a.png) [mail](mailto:a@b.c)",
    "plain /tmp/bare.png and name.png [file](a.png) [dir](/tmp/dir/) [win](C:\\a.png) [nul](/tmp/a%00.png)",
    "```\n/tmp/fenced.png\n```",
  ].join("\n\n")), []);
});

test("file URLs decode only for local hosts", () => {
  assert.deepEqual(paths("[a](file:///tmp/a%20b.svg) [b](file://localhost/tmp/b.png) [c](file://host/tmp/c.png) [d](file:///tmp/a%2Fb.png) [e](file:///tmp/%00.png)"),
    ["/tmp/a b.svg", "/tmp/b.png"]);
  assert.deepEqual(paths("[a](file:///tmp/a.md#L12) [b](file:///tmp/b.md:3:4) [c](file:///tmp/c.md#top)"),
    ["/tmp/a.md", "/tmp/b.md"]);
});

test("link destinations decode percent escapes; inline code stays literal", () => {
  assert.deepEqual(paths("[a](./a%20b.png) [b](./%E4%B8%AD.md) [c](./a%2Fb.png) [d](./%E4.md) `./x%20y.png`"),
    ["./a b.png", "./中.md", "./x%20y.png"]);
});

test("deduplicates by source and keeps document order", () => {
  assert.deepEqual(paths("[a](/tmp/a.png) `/tmp/a.png` [b](/tmp/b.md) [a again](/tmp/a.png)"), ["/tmp/a.png", "/tmp/b.md"]);
});

test("artifact kinds come from the extension", () => {
  assert.equal(artifactKind("/a/B.JPEG"), "image");
  assert.equal(artifactKind("/a/x.htm"), "html");
  assert.equal(artifactKind("/a/.png"), "other");
  assert.equal(artifactKind("/a/README"), "other");
  assert.equal(artifactKind("/a.dir/file"), "other");
});
