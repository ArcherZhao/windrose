import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { handoffFile, launchUrl, notificationPrefix, parseHandoff, uuidPattern } from "./public/pwa/common.mjs";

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

test("B07 PA 通知只显示固定文字，点击定位本机派发", async () => {
  const workerSource = (await readFile(new URL("./public/pwa/sw.mjs", import.meta.url), "utf8"))
    .replace(/^import\s*\{[^}]*\}\s*from\s*[^;]+;\s*/u, "");
  const handlers = new Map();
  const notifications = [];
  const opened = [];
  const local = "http://127.0.0.1:3000";
  const assignmentId = "12345678-abcd-4abc-babc-123456789014";
  runInNewContext(workerSource, {
    URL, uuidPattern, notificationPrefix, imageByteLimit: 10, instructionLimit: 10, isWorkbenchPath: path => path === "/",
    notificationData: async () => ({ homePath: "/" }),
    self: {
      registration: { scope: local + notificationPrefix + "local/",
        async showNotification(title, options) { notifications.push({ title, options }); } },
      clients: { async matchAll() { return []; }, async openWindow(url) { opened.push(url); } },
      addEventListener(type, listener) { handlers.set(type, [...handlers.get(type) ?? [], listener]); },
    },
  });
  let capabilities;
  for (const listener of handlers.get("message")) listener({
    source: { url: local + "/" }, data: { type: "windrose-notification-capabilities" },
    ports: [{ postMessage(data) { capabilities = data; } }],
  });
  assert.equal(capabilities.paNotifications, true);
  let done;
  const waitUntil = promise => { done = promise; };
  const data = { type: "pa_attention", taskId: task, assignmentId, eventId: "a".repeat(32) };
  for (const value of [{ ...data, eventId: "bad" }, { ...data, type: "other" }, data]) {
    handlers.get("push")[0]({ waitUntil, data: { json: () => value } });
    await done;
  }
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].title, "有任务长时间未见进展，请核对");
  assert.equal(notifications[0].options.body, undefined);
  assert.deepEqual({ ...notifications[0].options.data }, { taskId: task, assignmentId });
  handlers.get("notificationclick")[0]({ waitUntil, notification: { data: notifications[0].options.data, close() {} } });
  await done;
  assert.deepEqual(opened, [local + "/?task=" + task + "#assignment-" + assignmentId]);
  for (const value of [
    { type: "pa_mandate_needs_user", eventId: "b".repeat(32), mandateId: "bad" },
    { type: "pa_mandate_needs_user", eventId: "b".repeat(32), mandateId: task, title: "私密标题" },
    { type: "pa_mandate_completed", eventId: "c".repeat(32), mandateId: task, body: "私密正文" },
  ]) {
    handlers.get("push")[0]({ waitUntil, data: { json: () => value } });
    await done;
  }
  assert.deepEqual(notifications.slice(1).map(({ title }) => title), ["委托需要你处理", "委托已完成"]);
  for (const { options } of notifications.slice(1)) {
    assert.equal(options.body, undefined);
    assert.deepEqual({ ...options.data }, { mandateId: task });
  }
  handlers.get("notificationclick")[0]({ waitUntil, notification: { data: notifications[1].options.data, close() {} } });
  await done;
  assert.equal(opened[1], local + "/?pa=&mandate=" + task);
});

test("approval notification retains the original request throughout launch", async () => {
  const request = "12345678-abcd-4abc-babc-123456789013";
  const assignment = "12345678-abcd-4abc-babc-123456789014";
  const target = `/w/mac/?task=${task}&approval=${request}#assignment-${assignment}`;
  const durableTarget = `/w/mac/?task=${task}&approval=${request}&assignment=${assignment}`;
  const durableLink = durableTarget + `#assignment-${assignment}`;
  const workstation = "12345678-abcd-4abc-babc-123456789015";
  assert.equal(launchUrl(target, origin).href, origin + durableLink);
  assert.equal(launchUrl(durableTarget, origin).href, origin + durableLink);
  assert.equal(launchUrl(durableTarget + `&workstation=${workstation}`, origin).href,
    origin + durableTarget + `&workstation=${workstation}#assignment-${assignment}`);
  assert.equal(launchUrl(durableTarget + `#assignment-${request}`, origin), null);
  assert.equal(launchUrl(durableTarget + `&approval=${request}`, origin), null);
  assert.equal(launchUrl(target.split("#")[0], origin), null);
  assert.equal(launchUrl(`/w/mac/?task=${task}&assignment=${assignment}`, origin), null);
  assert.equal(launchUrl(target.replace("#assignment-", "#result-"), origin), null);
  assert.equal(launchUrl(target.replace(`approval=${request}`, "approval=bad"), origin), null);

  const workerSource = (await readFile(new URL("./public/pwa/sw.mjs", import.meta.url), "utf8"))
    .replace(/^import\s*\{[^}]*\}\s*from\s*[^;]+;\s*/u, "");
  const handlers = new Map();
  const notifications = [];
  const opened = [];
  runInNewContext(workerSource, {
    URL, uuidPattern, notificationPrefix, imageByteLimit: 10, instructionLimit: 10,
    isWorkbenchPath: path => path === "/w/mac/",
    notificationData: async () => ({ homePath: "/w/mac/" }),
    self: {
      registration: { scope: `${origin}${notificationPrefix}remote-mac/`,
        async showNotification(title, options) { notifications.push({ title, options }); } },
      clients: { async matchAll() { return []; }, async openWindow(url) { opened.push(url); } },
      addEventListener(type, listener) { handlers.set(type, [...handlers.get(type) ?? [], listener]); },
    },
  });
  let done;
  const waitUntil = promise => { done = promise; };
  handlers.get("push")[0]({ waitUntil, data: { json: () => ({ type: "approval", eventId: "event",
    taskId: task, assignmentId: assignment, requestId: request, expiresAt: 1 }) } });
  await done;
  assert.equal(notifications[0].title, "派发审批通知已过期");
  assert.equal(notifications[0].options.body, undefined);
  assert.equal(notifications[0].options.data.requestId, request);
  handlers.get("notificationclick")[0]({ waitUntil,
    notification: { data: notifications[0].options.data, close() {} } });
  await done;
  assert.deepEqual(opened, [origin + durableLink]);
  const expiresAt = Date.now() + 300_000;
  handlers.get("push")[0]({ waitUntil, data: { json: () => ({ type: "approval", eventId: "active",
    taskId: task, assignmentId: assignment, requestId: request, expiresAt }) } });
  await done;
  assert.equal(notifications[1].title, "派发等待审批");
  assert.ok(notifications[1].options.body.includes(new Date(expiresAt).toLocaleTimeString()));
  assert.match(notifications[1].options.body, /到期自动取消/);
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
