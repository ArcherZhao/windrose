import assert from "node:assert/strict";
import test from "node:test";
import { contextReplay, dispatchPath, isContextCommand, writeMemory } from "./memory-client.js";

test("全部上下文入口保留原派发模式，重放绑定能力和身份", () => {
  const paths = ["/api/tasks", ...["", "/recent", "/fork", "/excerpt", "/material"].map(suffix =>
    "/api/tasks/example/assignments" + suffix)];
  const supported = { capabilities: { contextCompiler: true }, workstationUuid: "same" };
  for (const path of paths) {
    const command = { path: path + "/context", workstationUuid: "same" };
    assert.equal(isContextCommand(command), true);
    assert.equal(dispatchPath(command), path);
    assert.equal(contextReplay(command, supported), "original");
    assert.equal(contextReplay(command, {}), "receipt-only");
    assert.equal(contextReplay(command, { ...supported, workstationUuid: undefined }), "receipt-only");
    assert.equal(contextReplay(command, { ...supported, workstationUuid: "different" }), "identity-changed");
    assert.equal(contextReplay({ path: command.path }, supported), "receipt-only");
    assert.equal(contextReplay({ path }, {}), "original");
  }
});

test("记忆写入绑定工作机身份并使用一次性命令键", async () => {
  const posts = [];
  const access = { workstationUuid: "same", api: async (path, options) => { posts.push({ path, options }); return { etag: "new" }; } };
  assert.deepEqual(await writeMemory(access, "/api/memory/file", { content: "正文" }), { etag: "new" });
  await writeMemory(access, "/api/memory/file", { content: "正文" });
  assert.deepEqual(JSON.parse(posts[0].options.body), { content: "正文" });
  assert.equal(posts[0].options.headers["X-Windrose-Expected-Workstation"], "same");
  assert.notEqual(posts[0].options.headers["Idempotency-Key"], posts[1].options.headers["Idempotency-Key"]);
  await assert.rejects(writeMemory({ ...access, workstationUuid: undefined }, "/api/memory/file", {}), /工作机身份/);
  assert.equal(posts.length, 2);
});
