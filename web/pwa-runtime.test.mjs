import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { handoffFile, launchUrl, parseHandoff } from "./public/pwa/common.mjs";

const origin = "https://windrose.example";
const task = "12345678-abcd-4abc-babc-123456789012";

test("system launches retain only same-origin workbench destinations and valid task anchors", () => {
  assert.equal(launchUrl(`/w/mac/?unknown=value&task=${task}#result-${task}`, origin).href,
    `${origin}/w/mac/?task=${task}#result-${task}`);
  assert.equal(launchUrl("/?history", origin).searchParams.has("history"), true);
  assert.equal(launchUrl("/?new=choose", origin).searchParams.get("new"), "choose");
  assert.equal(launchUrl("/w/mac/?new", origin).searchParams.has("new"), true);
  assert.equal(launchUrl("/w/mac/api/tasks", origin), null);
  assert.equal(launchUrl("https://other.example/w/mac/", origin), null);
  assert.equal(launchUrl(`/w/mac/?task=bad`, origin), null);
});

test("handoff files contain only source material and ordinary web links", async () => {
  const file = handoffFile({ text: "交接", sourceUrl: `${origin}/w/mac/?task=${task}` });
  assert.equal(file.name, "windrose-handoff.windrose");
  assert.deepEqual(await parseHandoff(file), { text: "交接", sourceUrl: `${origin}/w/mac/?task=${task}` });
  const unknown = new File([JSON.stringify({ version: 1, text: "交接", sourceUrl: "javascript:alert(1)",
    instanceId: "outside", autoSubmit: true })], "import.windrose");
  assert.deepEqual(await parseHandoff(unknown), { text: "交接", sourceUrl: "" });
  await assert.rejects(parseHandoff(new File(["{}"], "import.json")), /类型/);
});

test("install icons are PNG assets of the advertised dimensions", async () => {
  for (const [name, size] of [["192", 192], ["512", 512], ["maskable", 512], ["touch", 180]]) {
    const bytes = await readFile(new URL(`./public/pwa/icon-${name}.png`, import.meta.url));
    assert.equal(bytes.readBigUInt64BE(), 0x89504e470d0a1a0an);
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});

test("an older browser can retire the Worker without notifications support", async () => {
  const script = await readFile(new URL("./public/pwa/retire-worker.mjs", import.meta.url), "utf8");
  let handler;
  let retired = false;
  runInNewContext(script, { self: {
    addEventListener(type, callback) { if (type === "activate") handler = callback; },
    registration: { async unregister() { retired = true; } },
  } });
  let result;
  handler({ waitUntil(promise) { result = promise; } });
  await result;
  assert.equal(retired, true);
});
