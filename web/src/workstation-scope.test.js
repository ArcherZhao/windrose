import assert from "node:assert/strict";
import test from "node:test";
import { publicWorkstationEntries, remoteWorkstationEntries, workstationHistoryState, workstationScope, workspaceFromHistory } from "./workstation-scope.js";

test("实例链接和请求留在各自路径下，写请求携带对应实例", () => {
  const mac = workstationScope("/w/mac-1/");
  const pc = workstationScope("/w/pc/");
  assert.equal(mac.homePath, "/w/mac-1/");
  assert.equal(mac.taskLink("task/id", "r#1"), "/w/mac-1/?task=task%2Fid#r%231");
  assert.equal(mac.toolsLink, "/w/mac-1/?tools");
  assert.equal(mac.toolsLinkFor("claude", "proj-1", "tool-auth"), "/w/mac-1/?tools&tool=claude&project=proj-1#tool-auth");
  assert.equal(mac.toolsLinkFor("claude"), "/w/mac-1/?tools&tool=claude");
  assert.equal(mac.newTaskLink, "/w/mac-1/?new");
  assert.equal(mac.apiRequest("/api/commands/key", {}).path, "/w/mac-1/api/commands/key");

  const image = pc.apiRequest("/api/projects/id/input-images?name=x", {
    method: "post", headers: { "Content-Type": "image/png" }, body: "image",
  });
  assert.equal(image.path, "/w/pc/api/projects/id/input-images?name=x");
  assert.equal(image.options.headers.get("X-Windrose-Instance"), "pc");
  assert.equal(image.options.headers.get("Content-Type"), "image/png");
  assert.equal(image.options.body, "image");
  assert.notEqual(mac.storageKey("lastDispatch"), pc.storageKey("lastDispatch"));
});

test("另一个实例的待核对命令与逃离实例路径的请求均被拒绝", () => {
  const pc = workstationScope("/w/pc/");
  assert.throws(() => pc.apiRequest("/api/commands/key", {}, "mac-1"), /实例/);
  assert.throws(() => pc.apiRequest("/api/tasks", { method: "POST" }, null), /实例/);
  assert.throws(() => pc.apiRequest("/api/%2e%2e/%2e%2e/other/api/tasks", {}), /路径/);
  assert.throws(() => workstationScope("/w/pc"), /实例路径/);
  assert.throws(() => workstationScope("/w/-pc/"), /实例路径/);
});

test("本机入口继续使用根链接、原存储键和无实例头的请求", () => {
  const scope = workstationScope("/");
  const options = { method: "POST", headers: { "Idempotency-Key": "id" } };
  assert.equal(scope.instanceId, null);
  assert.equal(scope.taskLink("abc"), "/?task=abc");
  assert.equal(scope.toolsLink, "/?tools");
  assert.equal(scope.storageKey("lastDispatch"), "windrose.lastDispatch");
  assert.deepEqual(scope.apiRequest("/api/tasks", options, null), { path: "/api/tasks", options });
});

test("本机代理固定绑定，读回执和原样发送二进制都携带绑定", () => {
  const binding = "1".repeat(64);
  const scope = workstationScope("/w/pc/", { targetBinding: binding, shareOrigin: "https://ecs.example" });
  const direct = workstationScope("/w/pc/");
  assert.notEqual(scope.storageKey("pending.key"), direct.storageKey("pending.key"));
  assert.equal(scope.taskLink("task", "result"), "/w/pc/?task=task#result");
  assert.equal(scope.shareTaskLink("task", "result", "http://127.0.0.1:4317"),
    "https://ecs.example/w/pc/?task=task#result");
  assert.equal(direct.shareTaskLink("task", "result", "https://remote.example"),
    "https://remote.example/w/pc/?task=task#result");
  const receipt = scope.apiRequest("/api/commands/key", undefined);
  assert.equal(receipt.path, "/w/pc/api/commands/key");
  assert.equal(receipt.options.headers.get("X-Windrose-Target-Binding"), binding);
  const body = new Uint8Array([0xff, 0, 1]);
  const upload = scope.apiRequest("/api/projects/project/input-images?name=example.jpg", {
    method: "POST", headers: { "Content-Type": "image/jpeg", "X-Windrose-Target-Binding": "fake" }, body,
  });
  assert.strictEqual(upload.options.body, body);
  assert.equal(upload.options.headers.get("Content-Type"), "image/jpeg");
  assert.equal(upload.options.headers.get("X-Windrose-Instance"), "pc");
  assert.equal(upload.options.headers.get("X-Windrose-Target-Binding"), binding);
});

test("代理页面元数据缺失或无效时安全失败", () => {
  const targetBinding = "1".repeat(64);
  assert.throws(() => workstationScope("/w/pc/", { targetBinding }), /目标绑定/);
  assert.throws(() => workstationScope("/w/pc/", { targetBinding: "bad", shareOrigin: "https://ecs.example" }), /目标绑定/);
  assert.throws(() => workstationScope("/w/pc/", { targetBinding, shareOrigin: "https://ecs.example/path" }), /目标绑定/);
  assert.throws(() => workstationScope("/w/pc/", { targetBinding, shareOrigin: "http://insecure.example" }), /目标绑定/);
  assert.throws(() => workstationScope("/", { targetBinding, shareOrigin: "https://ecs.example" }), /目标绑定/);
});

test("目录和浏览器历史保留同名工作机在不同入口各自的绑定", () => {
  const entry = (shareOrigin, targetBinding) => remoteWorkstationEntries({ configured: true, shareOrigin,
    instances: [{ id: "pc", name: "测试工作机", targetBinding }],
  })[0];
  const original = entry("https://old.example", "a".repeat(64));
  const current = entry("https://new.example", "b".repeat(64));
  const history = structuredClone(workstationHistoryState(original.workstation, original.name));
  const back = workspaceFromHistory("/w/pc/", history);
  assert.equal(back.name, "测试工作机");
  assert.equal(back.workstation.shareTaskLink("id", "result", "http://localhost"), "https://old.example/w/pc/?task=id#result");
  assert.equal(back.workstation.apiRequest("/api/commands/key").options.headers.get("X-Windrose-Target-Binding"), "a".repeat(64));
  assert.notEqual(back.workstation.storageKey("pending.key"), current.workstation.storageKey("pending.key"));
  assert.equal(workspaceFromHistory("/w/mac/", history), null);
  assert.equal(workspaceFromHistory("/", history).workstation.instanceId, null);
  assert.equal(workspaceFromHistory("/w/pc/", null), null);
});

test("目录需要有效连接来源和绑定才允许在同一页面切换", () => {
  assert.deepEqual(remoteWorkstationEntries({ configured: false, instances: [] }), []);
  assert.throws(() => remoteWorkstationEntries({ configured: true, instances: [] }), /响应无效/);
  const directory = { configured: true, shareOrigin: "https://ecs.example", instances: [{ id: "pc", name: "PC" }] };
  assert.throws(() => remoteWorkstationEntries(directory), /无效目标/);
  assert.throws(() => remoteWorkstationEntries({ ...directory, instances: [null] }), /无效目标/);
});

test("公网目录将每个实例绑定到独立工作台路径", () => {
  const data = { instances: [{ id: "mac", name: "工作机" }, { id: "pc", name: "工作机" }] };
  const [mac, pc] = publicWorkstationEntries(data);
  assert.equal(mac.name, pc.name);
  assert.notEqual(mac.workstation.storageKey("pending"), pc.workstation.storageKey("pending"));
  assert.equal(pc.workstation.apiRequest("/api/overview", {}).path, "/w/pc/api/overview");
  assert.equal(pc.workstation.apiRequest("/api/task-history/search", { method: "POST" })
    .options.headers.get("X-Windrose-Instance"), "pc");
  assert.throws(() => publicWorkstationEntries({ instances: [data.instances[0], data.instances[0]] }), /无效目标/);
  assert.throws(() => publicWorkstationEntries({ instances: [{ id: "../pc", name: "错误目标" }] }), /无效目标/);
  assert.throws(() => publicWorkstationEntries({ configured: false }), /响应无效/);
});


test("审批链接在查询中保留派发 ID 和可选工作机 UUID", () => {
  const task = "12345678-abcd-4abc-babc-123456789012";
  const request = "12345678-abcd-4abc-babc-123456789013";
  const assignment = "12345678-abcd-4abc-babc-123456789014";
  const workstation = "12345678-abcd-4abc-babc-123456789015";
  const scope = workstationScope("/w/pc/", { targetBinding: "a".repeat(64), shareOrigin: "https://ecs.example" });
  const target = `/w/pc/?task=${task}&approval=${request}&assignment=${assignment}`;
  assert.equal(scope.taskLink(task, `assignment-${assignment}`, request),
    target + `#assignment-${assignment}`);
  assert.equal(scope.shareTaskLink(task, `assignment-${assignment}`, "http://localhost", request, workstation),
    `https://ecs.example${target}&workstation=${workstation}#assignment-${assignment}`);
});

test("本机授权挑战按页面存储前缀保存在 sessionStorage，过期或无效时丢弃", t => {
  // Node provides an in-memory sessionStorage.
  sessionStorage.clear();
  t.after(() => sessionStorage.clear());
  const local = workstationScope("/");
  const instance = workstationScope("/w/pc/");
  const challengeId = "6f1c2c1e-8d4b-4c2a-9a55-1b2f3c4d5e6f";
  const expiresAt = "2026-12-23T08:03:00.000Z";
  const before = Date.parse(expiresAt) - 1000;

  local.saveLocalApprovalChallenge({ challengeId, expiresAt, ok: true });
  assert.deepEqual(Object.keys(sessionStorage), ["windrose.localApprovalChallenge"]);
  assert.deepEqual(local.loadLocalApprovalChallenge(before), { challengeId, expiresAt });
  assert.equal(instance.loadLocalApprovalChallenge(before), null, "其他实例读不到");
  assert.equal(local.loadLocalApprovalChallenge(Date.parse(expiresAt)), null, "过期后不再恢复");
  assert.equal(sessionStorage.length, 0, "过期记录被清除");

  sessionStorage.setItem("windrose.localApprovalChallenge", "{");
  assert.equal(local.loadLocalApprovalChallenge(before), null);

  local.saveLocalApprovalChallenge({ challengeId, expiresAt });
  local.clearLocalApprovalChallenge();
  assert.equal(local.loadLocalApprovalChallenge(before), null);
});
