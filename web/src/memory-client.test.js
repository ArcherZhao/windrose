import assert from "node:assert/strict";
import test from "node:test";
import { abandonPendingMemoryWrite, checkMemoryWrite, contextReplay, dispatchPath, isContextCommand, pendingMemoryWrites,
  retryPendingMemoryWrite, writeMemory } from "./memory-client.js";
import { workstationScope } from "./workstation-scope.js";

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

function browserStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: index => [...values.keys()][index],
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
}

test("记忆写入只保留摘要和命令键，缺回执重放原键，确认后清除", async () => {
  const storage = browserStorage();
  const posts = [];
  let readKey;
  const workstation = workstationScope("/w/test/");
  const access = { workstation, workstationUuid: "same", async api(path, options) {
    if (path === "/api/bootstrap") return { workstationUuid: "same" };
    if (path.startsWith("/api/memory/write-receipts?")) {
      readKey = new URLSearchParams(path.split("?")[1]).get("requestId");
      return { state: "unconfirmed" };
    }
    posts.push(options.headers["Idempotency-Key"]);
    assert.equal(options.headers["X-Windrose-Expected-Workstation"], "same");
    if (posts.length === 1) throw new Error("连接中断");
    return { clipId: "delivered" };
  } };
  const path = "/api/memory/evidence/clip";
  const input = { content: "不应进入存储的私有正文" };
  await assert.rejects(writeMemory(access, path, input, storage), /连接中断/);
  const [record] = pendingMemoryWrites(access, storage);
  assert.equal(record.key, posts[0]);
  assert.equal(storage.getItem(record.id).includes(input.content), false);
  assert.match(record.id, /[a-f0-9]{64}$/u);
  assert.deepEqual(pendingMemoryWrites({ ...access, workstationUuid: "other" }, storage), []);
  await assert.rejects(checkMemoryWrite({ ...access, api: async () => ({ workstationUuid: "other" }) }, record, storage),
    /工作机身份已变化/);
  assert.deepEqual(await writeMemory(access, path, input, storage), { clipId: "delivered" });
  assert.equal(readKey, posts[0]);
  assert.deepEqual(posts, [record.key, record.key]);
  assert.deepEqual(pendingMemoryWrites(access, storage), []);
});

test("HTTP 拒绝与回执缺失仍保留，主库终态拒绝后结清", async () => {
  const path = "/api/memory/evidence/clip";
  const input = { content: " " };
  for (const state of ["settled", "unconfirmed", "needs_review"]) {
    const storage = browserStorage();
    const workstation = workstationScope("/w/test/");
    let posts = 0;
    let reads = 0;
    const access = { workstation, workstationUuid: "same", async api(target, options) {
      if (target === "/api/bootstrap") return { workstationUuid: "same" };
      if (target.startsWith("/api/memory/write-receipts?")) {
        assert.equal(options.headers["X-Windrose-Expected-Workstation"], "same");
        if (++reads === 1) return { state: "unconfirmed" };
        return state === "settled" ? { state, receipt: { status: 422, body: { error: "摘录无效" } } } : { state };
      }
      if (++posts === 1) throw new Error("连接中断");
      throw Object.assign(new Error("摘录无效"), { status: 422, fromApi: true });
    } };
    await assert.rejects(writeMemory(access, path, input, storage), /连接中断/);
    await assert.rejects(writeMemory(access, path, input, storage), /摘录无效/);
    assert.equal(reads, 2);
    assert.equal(pendingMemoryWrites(access, storage).length, state === "settled" ? 0 : 1);
  }
});

test("刷新后重放同键差异摘录仅凭引用，候选到期仍获权威拒绝", async () => {
  const path = "/api/memory/evidence/clip";
  const input = { taskId: "task", resultId: "result", candidateId: "candidate" };
  const storage = browserStorage();
  const workstation = workstationScope("/w/test/");
  const posts = [];
  let rejected = false;
  const body = { error: "工具差异片段已失效", errorCode: "MEMORY_EVIDENCE_MISSING" };
  const access = { workstation, workstationUuid: "same", async api(target, options) {
    if (target === "/api/bootstrap") return { workstationUuid: "same" };
    if (target.startsWith("/api/memory/write-receipts?")) {
      return rejected ? { state: "settled", receipt: { status: 404, body } } : { state: "unconfirmed" };
    }
    assert.equal(target, path);
    assert.deepEqual(JSON.parse(options.body), input);
    posts.push(options.headers["Idempotency-Key"]);
    if (posts.length === 1) throw new Error("连接中断");
    rejected = true;
    throw Object.assign(new Error(body.error), { status: 404, errorCode: body.errorCode, fromApi: true });
  } };
  await assert.rejects(writeMemory(access, path, input, storage), /连接中断/);
  const [loaded] = pendingMemoryWrites(access, storage);
  assert.deepEqual(loaded.retry, input);
  await assert.rejects(retryPendingMemoryWrite(access, loaded, storage), { message: body.error, errorCode: body.errorCode });
  assert.deepEqual(posts, [loaded.key, loaded.key]);
  assert.deepEqual(pendingMemoryWrites(access, storage), []);
});

test("旧待办可以请求原机终止，已受理或身份变更时保留", async () => {
  const path = "/api/memory/evidence/clip";
  const storage = browserStorage();
  const workstation = workstationScope("/w/test/");
  let state = "applying";
  let reportedWorkstation = "same";
  const access = { workstation, workstationUuid: "same", async api(target, options) {
    if (target === "/api/bootstrap") return { workstationUuid: reportedWorkstation };
    if (target === path) throw new Error("连接中断");
    assert.equal(target, "/api/memory/write-receipts/abandon");
    assert.equal(options.headers["X-Windrose-Expected-Workstation"], "same");
    const input = JSON.parse(options.body);
    assert.equal(input.requestId, pendingMemoryWrites(access, storage)[0].key);
    assert.match(input.digest, /^[a-f0-9]{64}$/u);
    return state === "applying" ? { state } : { state, receipt: { status: 409, body: { errorCode: "MEMORY_WRITE_ABANDONED" } } };
  } };
  await assert.rejects(writeMemory(access, path, { content: "私有正文" }, storage), /连接中断/);
  const [record] = pendingMemoryWrites(access, storage);
  assert.equal(record.retry, undefined);
  assert.deepEqual(await abandonPendingMemoryWrite(access, record, storage), { state: "applying" });
  state = "settled";
  reportedWorkstation = "other";
  await assert.rejects(abandonPendingMemoryWrite(access, record, storage), /工作机身份已变化/);
  assert.equal(pendingMemoryWrites(access, storage).length, 1);
  reportedWorkstation = "same";
  assert.equal((await abandonPendingMemoryWrite(access, record, storage)).state, "settled");
  assert.deepEqual(pendingMemoryWrites(access, storage), []);
});
