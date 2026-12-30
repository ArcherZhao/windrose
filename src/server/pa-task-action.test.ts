import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { sessionScopes } from "./dispatch-session.ts";
import type { PaHost } from "./pa-dispatch.ts";
import { PersonalAgent } from "./pa-service.ts";
import { ProjectCatalog } from "./project-management.ts";
import { RequestError } from "./request-error.ts";
import { Store } from "./store.ts";

const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
type Operation = "continue" | "append" | "cancel" | "stop";

function setup(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-actions-")));
  const store = new Store(":memory:", false);
  const db = store.memoryWriteDatabase();
  const project = { id: "one", cwd, name: "项目" };
  const config = { port: 0, databasePath: ":memory:", timeoutMs: 1000, projects: [project], tools: [tool] };
  const host: PaHost = {
    store,
    config,
    projects: new ProjectCatalog(config.projects, store),
    schedule() {},
    requireTool: () => tool,
    approvalEnabled: () => false,
  };
  const pa = new PersonalAgent(host, readPaConfig({ enabled: true, apiKeyEnv: "TEST_PA_NO_KEY" }));
  t.after(async () => {
    await pa.close();
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const source = (running = false) => {
    const target = store.createTask(project.id, tool.id, "已有指令");
    const session = { id: randomUUID(), scope: sessionScopes(project, tool).scope };
    assert.equal(store.claim()?.assignmentId, target.assignmentId);
    if (running) {
      store.setExecutionSession(target.assignmentId, session.id, session.scope);
      store.setRunning(target.assignmentId);
    } else {
      store.succeed(target.assignmentId, "已完成的答复", session);
    }
    return { ...target, session };
  };
  function draft(operation: Operation, target: { taskId: string; assignmentId: string }, instruction?: string) {
    const input = pa.event("chat", null, "input", "操作现有任务");
    return pa.draftTaskAction(input, {
      operation,
      taskId: target.taskId,
      assignmentId: target.assignmentId,
      ...(instruction ? { instruction } : {}),
    });
  }
  async function decide(draft: { actionId: string; digest: string }, decision = "confirm", requestId = randomUUID()) {
    return pa.command("decision", draft.actionId, {
      recipient: pa.recipient,
      requestId,
      digest: draft.digest,
      decision,
    });
  }
  const state = (id: string) =>
    db.prepare("SELECT state,cancelled_at AS cancelledAt FROM assignments WHERE id=?").get(id);
  const count = () => db.prepare("SELECT count(*) AS count FROM assignments").get()?.count;
  return { pa, host, store, db, source, draft, decide, state, count };
}

test("PA 操作经确认续聊指定会话，重复确认只入队一次且保留手动身份", async (t) => {
  const f = setup(t);
  const source = f.source(true);
  const draft = f.draft("continue", source, "继续处理");
  assert.equal(f.count(), 1);
  const first = await f.decide(draft);
  const repeated = await f.decide(draft);
  assert.deepEqual(repeated.body, first.body);
  assert.equal(f.count(), 2);
  const { assignmentId, taskId } = first.body;
  assert.equal(taskId, source.taskId);
  assert.equal(f.store.isPaOriginated(String(assignmentId)), false);
  const row = f.db
    .prepare(
      `SELECT a.state,a.instruction,s.resume_from_assignment_id AS sourceId,s.requested_session_id AS sessionId
    FROM assignments a JOIN assignment_sessions s ON s.assignment_id=a.id WHERE a.id=?`,
    )
    .get(String(assignmentId));
  assert.deepEqual(
    { ...row },
    {
      state: "queued",
      instruction: "继续处理",
      sourceId: source.assignmentId,
      sessionId: source.session.id,
    },
  );
  assert.equal(f.store.claim(), undefined, "正在运行的同会话先执行");
});

test("PA 取消排队需确认，拒绝后同一草稿不能再操作", async (t) => {
  const f = setup(t);
  const queued = f.store.createTask("one", "codex", "等待执行");
  const rejected = f.draft("cancel", queued);
  await f.decide(rejected, "reject");
  assert.equal(f.state(queued.assignmentId)?.state, "queued");
  await assert.rejects(f.decide(rejected), RequestError);
  const accepted = f.draft("cancel", queued);
  const requestId = randomUUID();
  const first = await f.decide(accepted, "confirm", requestId);
  assert.ok(f.state(queued.assignmentId)?.cancelledAt);
  assert.deepEqual((await f.decide(accepted, "confirm", requestId)).body, first.body);
  assert.equal(f.count(), 1);
});

test("PA 操作拒绝任务与派发串用、客户端指定会话及被篡改的确认摘要", async (t) => {
  const f = setup(t);
  const source = f.source();
  const unrelated = f.store.createTask("one", "codex", "另一个任务");
  assert.throws(
    () =>
      f.draft("cancel", {
        taskId: source.taskId,
        assignmentId: unrelated.assignmentId,
      }),
    RequestError,
  );
  const input = f.pa.event("chat", null, "input", "请续聊");
  assert.throws(
    () =>
      f.pa.draftTaskAction(input, {
        operation: "continue",
        taskId: source.taskId,
        assignmentId: source.assignmentId,
        instruction: "使用非法会话",
        sessionId: unrelated.assignmentId,
      }),
    RequestError,
  );
  const draft = f.draft("continue", source, "这条合法");
  await assert.rejects(f.decide({ ...draft, digest: "tampered" }), RequestError);
  assert.equal(f.count(), 2);
});

test("PA 操作确认时复核状态，过期的取消和停止草稿不修改已完成派发", async (t) => {
  const f = setup(t);
  const queued = f.store.createTask("one", "codex", "即将启动");
  const cancel = f.draft("cancel", queued);
  assert.equal(f.store.claim()?.assignmentId, queued.assignmentId);
  f.store.setRunning(queued.assignmentId);
  await assert.rejects(f.decide(cancel), RequestError);
  assert.equal(f.state(queued.assignmentId)?.state, "running");

  let calls = 0;
  f.host.stopAssignment = () => {
    calls++;
    throw new Error("已结束的派发不得触发停止");
  };
  const stop = f.draft("stop", queued);
  f.store.succeed(queued.assignmentId, "先完成");
  await assert.rejects(f.decide(stop), RequestError);
  assert.equal(calls, 0);
  assert.equal(f.state(queued.assignmentId)?.state, "succeeded");
});

test("PA 追加失败保留原续聊队列和错误说明，重复确认不会再次追加", async (t) => {
  const f = setup(t);
  const running = f.source(true);
  let calls = 0;
  f.host.appendAssignment = (queuedId, runningId) => {
    calls++;
    assert.equal(runningId, running.assignmentId);
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.state(queuedId)?.state, "queued");
    throw new RequestError(409, "工具暂不可追加");
  };
  const draft = f.draft("append", running, "追加说明");
  const first = await f.decide(draft);
  assert.equal(f.state(String(first.body.assignmentId))?.state, "queued");
  assert.match(String(first.body.warning), /工具暂不可追加/);
  const repeated = await f.decide(draft);
  assert.equal(repeated.body.assignmentId, first.body.assignmentId);
  assert.match(String(repeated.body.warning), /指令已排队/);
  assert.equal(calls, 1);
  assert.equal(f.count(), 2);
});

test("PA 停止在确认事务内保存，提交之后仅触发一次停止", async (t) => {
  const f = setup(t);
  const running = f.source(true);
  let signals = 0;
  f.host.stopAssignment = (id) => {
    assert.equal(id, running.assignmentId);
    assert.equal(f.db.isTransaction, true);
    f.store.recordLiveStop(id);
    return {
      status: 202,
      body: { taskId: running.taskId, assignmentId: id },
      afterCommit: () => {
        assert.equal(f.db.isTransaction, false);
        assert.equal(
          f.db
            .prepare("SELECT stop_requested AS requested FROM assignment_execution_checkpoints WHERE assignment_id=?")
            .get(id)?.requested,
          1,
        );
        signals++;
      },
    };
  };
  const draft = f.draft("stop", running);
  assert.equal(signals, 0);
  const first = await f.decide(draft);
  assert.equal(first.status, 200);
  assert.deepEqual((await f.decide(draft)).body, first.body);
  assert.equal(signals, 1);
  assert.equal(f.count(), 1);
});

for (const outcome of ["accepted", "rejected"] as const) {
  test(`PA 追加沿用普通队列和回执，工具确认结果为 ${outcome}`, async (t) => {
    const f = setup(t);
    const running = f.source(true);
    let calls = 0;
    f.host.appendAssignment = (queuedId, runningId, requestId) => {
      calls++;
      assert.equal(runningId, running.assignmentId);
      assert.equal(f.store.isPaOriginated(queuedId), false);
      const { receipt, instruction } = f.store.beginQueuedAppend(
        "owner",
        requestId,
        `/api/assignments/${queuedId}/append`,
        queuedId,
        running.taskId,
        runningId,
      );
      assert.equal(instruction, "应用到当前轮");
      assert.equal(receipt.body.outcome, "pending");
      assert.equal(f.state(queuedId)?.state, "interrupted");
      return receipt;
    };
    const draft = f.draft("append", running, "应用到当前轮");
    const pending = await f.decide(draft);
    const queuedId = String(pending.body.assignmentId);
    assert.equal(pending.body.outcome, "pending");
    assert.equal(f.state(queuedId)?.state, "interrupted");
    assert.equal(f.store.finishAppend("owner", `pa-append-${draft.actionId}`, outcome).body.outcome, outcome);

    const replay = await f.decide(draft);
    assert.equal(replay.body.assignmentId, queuedId);
    assert.equal(replay.body.outcome, outcome);
    assert.equal(calls, 1);
    if (outcome === "accepted") {
      assert.equal(f.state(queuedId)?.state, "interrupted");
      assert.equal(replay.body.warning, undefined);
    } else {
      assert.equal(f.state(queuedId)?.state, "queued");
      assert.match(String(replay.body.warning), /追加被拒.*保留在队列/);
    }
  });
}
