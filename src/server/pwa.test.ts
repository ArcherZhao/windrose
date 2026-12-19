import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { registerPwa } from "./pwa.ts";

test("本机清单和脚本处理正确，隧道不读取本机 PWA 路径及别名", async t => {
  const root = mkdtempSync(join(tmpdir(), "windrose-pwa-static-"));
  mkdirSync(join(root, "pwa"));
  writeFileSync(join(root, "index.html"), "<title>fixture</title>");
  writeFileSync(join(root, ".env"), "SECRET=1\n");
  writeFileSync(join(root, "pwa/sw.mjs"), "/* worker */");
  writeFileSync(join(root, "pwa/entry.mjs"), "/* entry */");
  const app = Fastify();
  t.after(async () => {
    await app.close();
    rmSync(root, { recursive: true, force: true });
  });
  registerPwa(app, root, request => request.headers["x-fixture-tunnel"] === "yes");
  await app.register(import("@fastify/static"), { root });
  for (const url of ["/", "/index.html?history"]) {
    const page = await app.inject(url);
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers["cache-control"], "no-store");
  }
  const manifest = await app.inject("/manifest.webmanifest");
  assert.equal(manifest.statusCode, 200);
  assert.match(manifest.headers["content-type"] ?? "", /^application\/manifest\+json(?:;|$)/);
  assert.equal(manifest.headers["cache-control"], "no-store");
  assert.equal(manifest.json().name, "Windrose 本机");
  assert.deepEqual(manifest.json().shortcuts.map(({ url }: { url: string }) => url), ["/?new", "/?history", "/?tools"]);
  const script = await app.inject("/sw.js");
  assert.equal(script.statusCode, 200);
  assert.equal(script.headers["cache-control"], "no-store");
  assert.match(script.headers["content-type"] ?? "", /javascript/i);
  assert.equal(script.body, "/* worker */");
  assert.equal((await app.inject({ method: "POST", url: "/pwa/share-target" })).statusCode, 405);
  assert.equal((await app.inject("/.env")).statusCode, 404);
  for (const url of ["/manifest.webmanifest", "/sw.js", "/pwa/sw.mjs", "/pwa/entry.mjs", "/pwa/%65ntry.mjs", "/PWA/entry.mjs"]) {
    assert.equal((await app.inject({ url, headers: { "x-fixture-tunnel": "yes" } })).statusCode, 404, url);
  }
});
