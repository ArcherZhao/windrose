import assert from "node:assert/strict";
import { link, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "vite";
import { fixture, gatewayFixture, gatewayJson, launch, relayWorkspace } from "./main.test-fixture.ts";

const immutable = "private, max-age=31536000, immutable";
const configFile = fileURLToPath(new URL("../../web/vite.config.js", import.meta.url));

/** Builds a tiny page with the production configuration, the way `pnpm build` and the browser tests do. */
async function buildPage(source: string, outDir: string, text: string) {
  await mkdir(join(source, "public/pwa"), { recursive: true });
  await writeFile(join(source, "index.html"), '<!doctype html><html><head><script type="module" src="./main.js"></script></head></html>');
  await writeFile(join(source, "main.js"), `import "./main.css";\ndocument.title = ${JSON.stringify(text.repeat(50))};\n`);
  await writeFile(join(source, "main.css"), "body { color: red }\n");
  await writeFile(join(source, "public/pwa/sw.mjs"), "/* worker */");
  await build({ root: source, configFile, base: "./", logLevel: "error", build: { outDir, emptyOutDir: true } });
  const assets = await readdir(join(outDir, "assets"));
  return { assets, script: assets.find(name => name.endsWith(".js"))!, style: assets.find(name => name.endsWith(".css"))! };
}

/** fetch() decodes bodies, so read the bytes that were actually sent. */
function raw(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | undefined>; body: Buffer }>((resolve, reject) => {
    get(url, { headers, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk)).once("error", reject);
      response.once("end", () => resolve({ status: response.statusCode!, body: Buffer.concat(chunks),
        headers: response.headers as Record<string, string | undefined> }));
    }).once("error", reject);
  });
}

async function workspace(t: TestContext) {
  const gateway = await gatewayFixture(t, (_request, response) => gatewayJson(response, 200, {}));
  const config = await fixture(t);
  const { webRoot, credentialsFile } = await relayWorkspace(t, gateway, config);
  const page = await buildPage(join(dirname(webRoot), "source"), join(dirname(webRoot), "built"), "第一版");
  // Keep the credentials file inside the static root, where only the privacy checks hide it.
  await rm(join(webRoot, "assets"), { recursive: true });
  config.webRoot = join(dirname(webRoot), "built");
  return { config, webRoot: config.webRoot, credentialsFile, page };
}

test("生产构建的脚本和样式按编码协商并长期缓存，页面、PWA 和错误响应不缓存", async t => {
  const { config, webRoot, page } = await workspace(t);
  assert.deepEqual(page.assets.toSorted(), [page.script, page.style].flatMap(name => [name, name + ".br", name + ".gz"]).toSorted());
  const service = await launch(config);
  t.after(() => service.close());
  for (const prefix of ["/assets/", "/w/pc/assets/"]) {
    for (const [name, type] of [[page.script, /^application\/javascript/], [page.style, /^text\/css/]] as const) {
      const original = await readFile(join(webRoot, "assets", name));
      const url = service.host + prefix + name;
      for (const [accept, encoding, decode] of [
        ["gzip, deflate, br", "br", brotliDecompressSync], ["gzip", "gzip", gunzipSync], ["br;q=0, gzip", "gzip", gunzipSync],
        ["identity", undefined, (body: Buffer) => body], ["br;q=0, gzip;q=0", undefined, (body: Buffer) => body],
        [undefined, undefined, (body: Buffer) => body],
      ] as const) {
        const response = await raw(url, accept ? { "Accept-Encoding": accept } : {});
        const label = `${prefix}${name} ${accept}`;
        assert.equal(response.status, 200, label);
        assert.equal(response.headers["content-encoding"], encoding, label);
        assert.deepEqual(decode(response.body), original, label);
        assert.match(response.headers["content-type"]!, type, label);
        assert.match(response.headers.vary!, /accept-encoding/i, label);
        assert.equal(response.headers["cache-control"], immutable, label);
        const conditional = { ...(accept ? { "Accept-Encoding": accept } : {}), "If-None-Match": response.headers.etag! };
        const repeated = await raw(url, conditional);
        assert.equal(repeated.status, 304, label);
        assert.equal(repeated.headers["cache-control"], immutable, label);
        assert.equal(repeated.body.length, 0, label);
      }
    }
  }
  for (const path of ["/", "/index.html", "/w/pc/", "/sw.js", "/w/pc/assets/missing-abcdefgh.js"]) {
    const response = await raw(service.host + path, { "Accept-Encoding": "br" });
    assert.equal(response.headers["cache-control"], "no-store", path);
    assert.equal(response.headers["content-encoding"], undefined, path);
  }
  assert.doesNotMatch((await raw(service.host + "/assets/missing-abcdefgh.js")).headers["cache-control"] ?? "", /immutable/);

  // A new build is picked up through the page without restarting the service.
  const next = await buildPage(join(dirname(webRoot), "source"), webRoot, "第二版");
  assert.notEqual(next.script, page.script);
  assert.ok((await raw(service.host + "/")).body.includes(next.script));
  assert.equal((await raw(service.host + "/assets/" + page.script)).status, 404);
});

test("压缩副本通过链接指向私有文件时，协商和直接请求都被拒绝", async t => {
  const { config, webRoot, credentialsFile, page } = await workspace(t);
  const assets = join(webRoot, "assets");
  await rm(join(assets, page.script + ".br"));
  await symlink(config.databasePath, join(assets, page.script + ".br"));
  await rm(join(assets, page.style + ".gz"));
  await link(credentialsFile, join(assets, page.style + ".gz"));
  const service = await launch(config);
  t.after(() => service.close());
  assert.ok((await stat(config.databasePath)).size > 0);
  for (const prefix of ["/assets/", "/w/pc/assets/"]) {
    for (const [name, accept] of [[page.script, "br"], [page.script + ".br", "identity"],
      [page.style, "gzip"], [page.style + ".gz", "identity"]]) {
      const response = await raw(service.host + prefix + name, { "Accept-Encoding": accept });
      assert.equal(response.status, 404, `${prefix}${name}`);
      assert.doesNotMatch(response.headers["cache-control"] ?? "", /immutable/);
      assert.doesNotMatch(response.body.toString("latin1"), /SQLite format|relay-private-password/);
    }
    assert.equal((await raw(service.host + prefix + page.script, { "Accept-Encoding": "gzip" })).status, 200);
  }
});
