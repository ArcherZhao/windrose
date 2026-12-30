import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { PersonalAgent } from "./pa-service.ts";
import { Store } from "./store.ts";
import { ProjectCatalog } from "./project-management.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { sessionScopes } from "./dispatch-session.ts";
function fixture(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pa-flow-")));
  const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
  const config = {
    port: 0,
    databasePath: ":memory:",
    timeoutMs: 4000,
    projects: [{ id: "p", name: "项目", cwd }],
    tools: [tool],
  };
  const store = new Store(":memory:", false);
  const projects = new ProjectCatalog(config.projects, store);
  const pa = new PersonalAgent(
    { store, config, projects, requireTool: () => tool, approvalEnabled: () => false, schedule() {} },
    readPaConfig({ enabled: true, apiKeyEnv: "NO_PA_FIXTURE_KEY" }),
  );
  t.after(async () => {
    await pa.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const draft = (targets: any[] = [], watch = false) =>
    writeTransaction(pa.db, () => {
      const input = pa.event("chat", null, "input", "派发");
      return pa.proposeMandate(
        input,
        { goal: "检查", criteria: ["测试"], projectId: "p", tool: "codex", rounds: 1, targets },
        watch,
      ).mandateId;
    });
  const control = (id: string, operation: string, extra = {}) =>
    pa.command("control", id, {
      recipient: pa.recipient,
      requestId: randomUUID(),
      revision: pa.mandateView(id).revision,
      operation,
      ...extra,
    });
  const claim = () => store.claim(false, (assignment, action) => pa.validateAssignment(assignment, action));
  return { store, pa, draft, control, claim, scope: sessionScopes(projects.requireActive("p"), tool).scope };
}

test("只跟进手动任务不发指令，自动派发需确认，任务不可重复关联", (t) => {
  const { store, pa, draft } = fixture(t);
  const target = store.createTask("p", "codex", "验收本轮");
  const id = draft([target], true);
  pa.wake();
  const m = pa.mandateView(id);
  assert.equal(m.card.rounds, 0);
  assert.deepEqual(m.card.criteria, ["验收本轮"]);
  assert.equal(m.status, "active");
  assert.throws(() => draft([target], true), /其他委托/);
  assert.equal(pa.all("SELECT * FROM assignments").length, 1);
});

test("等待目录时暂停再恢复，首派仅入队一次，恢复已入队首派复用任务并净扣一轮", (t) => {
  const { pa, draft, control, claim } = fixture(t);
  const a = draft(),
    b = draft();
  control(a, "confirm");
  control(b, "confirm");
  assert.equal(pa.mandateView(b).used, 0);
  assert.ok(pa.mandateView(b).waitingFor);
  control(b, "pause");
  control(a, "stop");
  control(b, "resume");
  const original = pa.mandateView(b);
  assert.equal(original.used, 1);
  control(b, "pause");
  assert.equal(pa.mandateView(b).used, 0);
  control(b, "resume");
  const restored = pa.mandateView(b);
  assert.equal(restored.used, 1);
  assert.equal(restored.links[0].taskId, original.links[0].taskId);
  assert.notEqual(restored.links[0].assignmentId, original.links[0].assignmentId);
  assert.equal(claim()?.assignmentId, restored.links[0].assignmentId);
  assert.equal(claim(), undefined);
});
test("首派在队列中修改委托，重新确认后复用任务并仅发送新目标", (t) => {
  const { pa, draft, control, claim } = fixture(t);
  const id = draft();
  control(id, "confirm");
  const original = pa.mandateView(id).links[0];
  control(id, "edit");
  const card = { ...pa.mandateView(id).card, goal: "只检查部署" };
  control(id, "confirm", { card });
  const updated = pa.mandateView(id);
  assert.equal(updated.used, 1);
  assert.equal(updated.links.length, 1);
  assert.equal(updated.links[0].taskId, original.taskId);
  assert.notEqual(updated.links[0].assignmentId, original.assignmentId);
  assert.match(updated.links[0].instruction, /^只检查部署/);
  assert.equal(claim()?.assignmentId, updated.links[0].assignmentId);
  assert.equal(claim(), undefined);
});

test("领取后手动新轮撤销旧指令，不能写出，退轮只发生一次", (t) => {
  const { pa, draft, control, store, claim } = fixture(t);
  const id = draft();
  control(id, "confirm");
  const a = claim()!;
  const action = store.paAssignment(a.assignmentId)!.actionId;
  store.enqueue(a.taskId, "codex", "手动", null);
  assert.equal(pa.mandateView(id).used, 0);
  assert.throws(() =>
    store.recordPromptAttempt(a.assignmentId, null, "s", () => pa.validateAssignment(a.assignmentId, action)),
  );
  assert.equal(
    pa.get("SELECT prompt_attempted FROM assignment_execution_checkpoints WHERE assignment_id=?", a.assignmentId)
      ?.prompt_attempted ?? 0,
    0,
  );
  control(id, "stop");
  assert.equal(pa.mandateView(id).used, 0);
});
test("已持久化尝试后停止，保留在途派发和额度", (t) => {
  const { pa, draft, control, store, claim } = fixture(t);
  const id = draft();
  control(id, "confirm");
  const a = claim()!;
  store.recordPromptAttempt(a.assignmentId, null, "s", () =>
    pa.validateAssignment(a.assignmentId, store.paAssignment(a.assignmentId)!.actionId),
  );
  control(id, "stop");
  assert.equal(pa.mandateView(id).used, 1);
  assert.equal(pa.mandateView(id).status, "stopped");
});

test("同任务较新成功轮不能掩盖其他会话待核对的后台", (t) => {
  const { pa, store, draft } = fixture(t);
  const older = store.createTask("p", "codex", "旧会话");
  store.succeed(older.assignmentId, "答复");
  pa.run("UPDATE assignments SET settlement_kind='background_retained' WHERE id=?", older.assignmentId);
  const newer = store.enqueue(older.taskId, "codex", "另一会话", null);
  store.succeed(newer.assignmentId, "成功");
  const id = draft([newer], true);
  pa.wake();
  const m = pa.mandateView(id);
  assert.equal(m.status, "needs_user");
  assert.equal(m.reason, "执行结果待核对");
});

test("第一期库升级可重复启动，不阻断普通手动派发", (t) => {
  const { pa, store } = fixture(t);
  pa.run("ALTER TABLE pa_mandates DROP COLUMN data");
  pa.run("INSERT INTO pa_mandates(id,title,status) VALUES('old','保留标题','stopped')");
  for (let i = 0; i < 2; i++) {
    const reopened = new PersonalAgent(pa.host, pa.config);
    assert.equal(reopened.mandateView("old").title, "保留标题");
    assert.ok(store.createTask("p", "codex", "普通派发").assignmentId);
  }
});
test("引用早期轮次跟进，验收按原指令，工具设置按同会话最近轮次", (t) => {
  const { pa, store, draft, scope } = fixture(t);
  const first = store.createTask("p", "codex", "原目标", undefined, { modelId: "old" });
  store.succeed(first.assignmentId, "原结果", { id: "same", scope });
  const later = store.enqueue(first.taskId, "codex", "更新", null, undefined, {
    modelId: "new",
    reasoningEffort: "high",
  });
  store.succeed(later.assignmentId, "新结果", { id: "same", scope });
  const { card } = pa.mandateView(draft([first], true));
  assert.deepEqual(card.criteria, ["原目标"]);
  assert.equal(card.modelId, "new");
  assert.equal(card.reasoningEffort, "high");
});

test("未交付的定点分叉不绑定父会话，也不覆盖父会话的执行设置", (t) => {
  const { pa, store, draft, scope, control } = fixture(t);
  const root = store.createTask("p", "codex", "父会话", undefined, { modelId: "parent-model" });
  store.succeed(root.assignmentId, "原结果", { id: "parent", scope });
  store.recordForkPoints(root.assignmentId, "parent", [
    {
      cursorId: "end",
      position: "after",
      boundary: "after",
      canFork: true,
      anchor: { type: "agent_message", position: "after", messageId: "end" },
    },
  ]);
  const branch = store.enqueue(
    root.taskId,
    "codex",
    "新分叉",
    null,
    {
      scope,
      previousScopes: [],
      sessionId: null,
      resumeFromAssignmentId: null,
      forkFromAssignmentId: root.assignmentId,
      forkCursorId: "end",
    },
    { modelId: "branch-model" },
  );
  const id = draft([branch]);
  const card = pa.mandateView(id).card;
  assert.equal(card.targets[0].sessionId, undefined);
  assert.equal(card.modelId, "branch-model");
  control(id, "stop");
  assert.equal(pa.mandateView(draft([root])).card.modelId, "parent-model");
});
