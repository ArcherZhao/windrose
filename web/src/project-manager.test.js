import assert from "node:assert/strict";
import test from "node:test";
import { checkProjectMutation, projectDirectoryCandidates, projectMutationStore, saveProject } from "./project-manager.js";

test("目录候选合并工具来源并隐藏已登记目录，包括归档项目", () => {
  const scans = new Map([
    ["codex", { directories: [{ cwd: "/repo/b" }, { cwd: "/repo/a" }, { cwd: "/repo/old" }] }],
    ["hermes", { directories: [{ cwd: "/repo/b" }, { cwd: "/repo/b/worktree" }], truncated: true }],
    ["deepseek", { error: "读取失败" }],
  ]);
  assert.deepEqual(projectDirectoryCandidates(scans, [{ cwd: "/repo/old", archived: true }]), [
    ["/repo/a", ["codex"]], ["/repo/b", ["codex", "hermes"]], ["/repo/b/worktree", ["hermes"]],
  ]);
  assert.deepEqual(projectDirectoryCandidates(scans, [
    { cwd: "/repo/old", archived: true, directoryUnavailable: true },
    { cwd: "/repo/a", directoryUnavailable: true },
  ]), [["/repo/b", ["codex", "hermes"]], ["/repo/b/worktree", ["hermes"]], ["/repo/old", ["codex"]]]);
});

function browserStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key(index) { return [...values.keys()][index]; },
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
    removeItem(key) { values.delete(key); },
  };
}

function projectService() {
  const project = { name: "原名称", archived: false };
  const receipts = new Map();
  const writes = [];
  let dropResponse = true;
  async function request(path, options) {
    if (path.startsWith("/api/commands/")) return receipts.get(path.split("/").at(-1));
    const key = options.headers["Idempotency-Key"];
    const input = JSON.parse(options.body);
    writes.push({ key, input });
    if (receipts.has(key)) return receipts.get(key);
    const receipt = { projectId: "project-1" };
    Object.assign(project, input);
    receipts.set(key, receipt);
    if (dropResponse) {
      dropResponse = false;
      throw new Error("响应丢失");
    }
    return receipt;
  }
  return { request, project, writes };
}

test("归档响应丢失后，另一窗口恢复，再次归档会实际更新项目", async () => {
  const storage = browserStorage();
  const first = projectMutationStore("workstation-a.", () => storage);
  const { request, project, writes } = projectService();
  await assert.rejects(saveProject(request, first, "project-1", { archived: true }, "归档项目"), /响应丢失/);
  assert.equal(project.archived, true);
  const reopened = projectMutationStore("workstation-a.", () => storage);
  const differentTarget = projectMutationStore("workstation-b.", () => storage);
  const [older] = reopened.list().keys();
  assert.equal(older, writes[0].key);
  assert.equal(differentTarget.list().size, 0);
  await saveProject(request, reopened, "project-1", { archived: false }, "恢复项目");
  assert.equal(project.archived, false);
  await saveProject(request, reopened, "project-1", { archived: true }, "归档项目");
  assert.equal(project.archived, true);
  assert.equal(new Set(writes.map(write => write.key)).size, 3);
  assert.equal(reopened.list().has(older), true);
  await saveProject(request, reopened, "project-1", { archived: false }, "恢复项目");
  await checkProjectMutation(request, first, older);
  assert.equal(project.archived, false);
  assert.equal(reopened.list().size, 0);
});

test("修改名称 A-B-A 时，旧回执未核对也不影响新操作", async () => {
  const storage = browserStorage();
  const pending = projectMutationStore("workstation.", () => storage);
  const { request, project, writes } = projectService();
  await assert.rejects(saveProject(request, pending, "project-1", { name: "A" }, "修改项目名称"), /响应丢失/);
  assert.equal(project.name, "A");
  await saveProject(request, pending, "project-1", { name: "B" }, "修改项目名称");
  assert.equal(project.name, "B");
  await saveProject(request, pending, "project-1", { name: "A" }, "修改项目名称");
  assert.equal(project.name, "A");
  assert.equal(new Set(writes.map(write => write.key)).size, 3);
  assert.deepEqual([...pending.list().keys()], [writes[0].key]);
});

test("明确拒绝无需核对，响应不明且暂无回执时保留记录", async () => {
  const pending = projectMutationStore("workstation.", () => { throw new Error("存储不可用"); });
  const cwd = "/repo/trailing-space ";
  const forbidden = Object.assign(new Error("禁止访问"), { status: 403 });
  await assert.rejects(saveProject(async (_path, options) => {
    assert.equal(JSON.parse(options.body).cwd, cwd);
    throw forbidden;
  }, pending, null, { cwd }, "添加项目"), forbidden);
  assert.equal(pending.list().size, 0);
  const offline = new Error("网络超时");
  await assert.rejects(saveProject(async () => { throw offline; }, pending, null, { cwd }, "添加项目"), offline);
  const [key] = pending.list().keys();
  const missing = Object.assign(new Error("无回执"), { status: 404, errorCode: "COMMAND_RECEIPT_MISSING" });
  await assert.rejects(checkProjectMutation(async path => {
    assert.equal(path, "/api/commands/" + key);
    throw missing;
  }, pending, key), missing);
  assert.deepEqual([...pending.list().keys()], [key]);
});
