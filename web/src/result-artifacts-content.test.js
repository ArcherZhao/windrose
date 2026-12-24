import assert from "node:assert/strict";
import { test } from "node:test";
import { fileSize, imageUrl, sandboxDocument } from "./result-artifacts-content.js";

const policy = "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline'\">";

test("sandbox policy follows the doctype so the page keeps standards mode", () => {
  assert.equal(sandboxDocument("<!DOCTYPE html><html><head></head></html>"), `<!DOCTYPE html>${policy}<html><head></head></html>`);
  assert.equal(sandboxDocument("  <!doctype html>\n<p>x"), `  <!doctype html>${policy}\n<p>x`);
  assert.equal(sandboxDocument("<p>片段</p>"), `${policy}<p>片段</p>`);
});

test("SVG becomes a data URL and bitmaps use the whitelisted type", async () => {
  const svg = imageUrl(new TextEncoder().encode("<svg>中</svg>").buffer, "a.SVG");
  assert.ok(svg.url.startsWith("data:image/svg+xml;base64,"));
  assert.equal(new TextDecoder().decode(Uint8Array.from(atob(svg.url.split(",")[1]), c => c.charCodeAt(0))), "<svg>中</svg>");
  const png = imageUrl(new Uint8Array([1, 2]).buffer, "shot.png");
  assert.ok(png.url.startsWith("blob:"));
  png.revoke();
  assert.throws(() => imageUrl(new ArrayBuffer(1), "page.html"), /不支持/u);
});

test("file sizes", () => {
  assert.deepEqual([fileSize(12), fileSize(2048), fileSize(3 * 1024 * 1024)], ["12 B", "2 KiB", "3.0 MiB"]);
});
