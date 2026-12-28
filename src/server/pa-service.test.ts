import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPaConfig } from "../pa/config.ts";
import { PersonalAgent } from "./pa-service.ts";
import { delivery, resultPage, scanSettled } from "./pa-results.ts";
import { ProjectCatalog } from "./project-management.ts";
import { Store } from "./store.ts";
import { writeTransaction } from "./storage/sqlite.ts";
import { digest as sourceDigest } from "./storage/pa.ts";

const tool = { id: "codex", name: "Codex", command: process.execPath, args: [], defaultMode: "workspace-write" };
const proposal = { kind: "project", projectId: "one", tool: "codex", instruction: "检查报告", resultGrant: "full" };
function setup(t: TestContext, persistent = false) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-")));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const database = persistent ? join(cwd, "main.sqlite") : ":memory:";
  const store = new Store(database, false);
  t.after(() => store.close());
  const config = {
    port: 0,
    databasePath: ":memory:",
    timeoutMs: 1000,
    projects: [{ id: "one", cwd, name: "项目" }],
    tools: [tool],
  };
  const pa = new PersonalAgent(
    {
      store,
      config,
      projects: new ProjectCatalog(config.projects, store),
      schedule: () => {},
      requireTool: () => tool,
      approvalEnabled: () => false,
    },
    readPaConfig({ enabled: true, apiKeyEnv: "TEST_PA_NO_KEY" }),
  );
  function draft(projectId = "one") {
    const scope = randomUUID();
    const id = randomUUID();
    pa.run("INSERT INTO pa_mandates(id,title,scope) VALUES(?,?,?)", id, "测试", scope);
    const grantId = pa.grant(scope, "input");
    const event = pa.event(scope, id, "input", "检查", {}, grantId);
    pa.source(scope, grantId, event, event, sourceDigest("检查"));
    const { actionId, digest } = pa.draft(pa.mandate(id), event, { ...proposal, projectId });
    const request = { recipient: pa.recipient, requestId: randomUUID(), revision: 1, digest, decision: "confirm" };
    return { scope, id, actionId, grantId, request, confirm: () => pa.command("decision", actionId, request) };
  }
  return { pa, store, draft, cwd, database };
}

test("目录互斥在确认事务中生效，释放后旧确认及冲突回执不能重新入队", (t) => {
  const { pa, draft, store } = setup(t);
  const a = draft(),
    b = draft();
  const first = a.confirm();
  assert.equal(first.status, 200);
  const assignment = String(first.body.assignmentId);
  assert.equal(a.confirm().body.assignmentId, assignment);
  pa.validateAssignment(assignment, a.actionId);
  assert.equal(b.confirm().status, 409);
  pa.run("UPDATE assignments SET state='needs_check' WHERE id=?", assignment);
  assert.equal(pa.conflict(store.paAssignment(assignment)!.snapshot), true);
  pa.run("UPDATE assignments SET state='failed' WHERE id=?", assignment);
  assert.equal(b.confirm().status, 409);
  assert.throws(() =>
    pa.command("decision", b.actionId, { ...b.request, recipient: pa.recipient, requestId: randomUUID() }),
  );
  const next = pa.command("preview", b.actionId, {
    recipient: pa.recipient,
    requestId: randomUUID(),
    revision: 1,
  }).body;
  const response = pa.command("decision", String(next.actionId), {
    decision: "confirm",
    digest: next.digest,
    revision: 2,
    recipient: pa.recipient,
    requestId: randomUUID(),
  });
  assert.equal(response.status, 200);
  assert.equal(pa.all("SELECT * FROM assignments").length, 2);
});

test("撤回原始来源使转述、预览和未执行派发失效，回执不恢复正文", (t) => {
  const { pa, draft } = setup(t);
  const a = draft(),
    b = draft(),
    c = draft();
  pa.inherit(b.scope, a.scope, "transfer");
  pa.inherit(c.scope, b.scope, "next");
  const result = c.confirm().body;
  const receipt = pa.command("revoke", a.grantId, { version: 1, recipient: pa.recipient, requestId: randomUUID() });
  assert.deepEqual(new Set(receipt.body.affectedMandateIds), new Set([a.id, b.id, c.id]));
  assert.equal(receipt.body.acceptedAssignments[0].assignmentId, result.assignmentId);
  assert.equal(receipt.body.acceptedAssignments[0].state, "queued");
  assert.doesNotMatch(JSON.stringify(receipt.body), /检查报告/);
  assert.throws(() => pa.validateAssignment(String(result.assignmentId), c.actionId));
  assert.throws(() => b.confirm());
  assert.equal(JSON.stringify(pa.view()).includes("检查报告"), false);
  assert.equal(c.confirm().body.assignmentId, result.assignmentId);
  assert.equal(pa.all("SELECT * FROM assignments").length, 1);
});

test("结算后仅提取同派发可核验父会话，反馈重复不重发，删除原任务后对话保留、读取说明已删除", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const { assignmentId, taskId, grantId } = a.confirm().body as Record<string, string>;
  pa.run("UPDATE assignments SET state='running' WHERE id=?", assignmentId);
  pa.run("INSERT INTO results(id,assignment_id,text) VALUES(?,?,?)", "r", assignmentId, "已启动");
  pa.run(
    "INSERT OR REPLACE INTO assignment_sessions(assignment_id,scope,session_id) VALUES(?,?,?)",
    assignmentId,
    "x",
    "root",
  );
  const children = [
    { sessionId: "child", parentId: "root", text: "secret" },
    { sessionId: "root", parentId: "root", text: "测试失败" },
  ];
  pa.run(
    "INSERT OR REPLACE INTO assignment_metrics(assignment_id,process_feedback) VALUES(?,?)",
    assignmentId,
    JSON.stringify({ subagents: children }),
  );
  scanSettled(pa);
  assert.equal(pa.all("SELECT * FROM pa_events WHERE sourceKey IS NOT NULL").length, 0);
  pa.run("UPDATE assignments SET state='succeeded' WHERE id=?", assignmentId);
  scanSettled(pa);
  scanSettled(pa);
  assert.equal(pa.all("SELECT * FROM pa_events WHERE sourceKey IS NOT NULL").length, 1);
  assert.equal(resultPage(delivery(pa, grantId, a.scope), 650, "followup").text, "测试失败");
  pa.run("UPDATE assignment_sessions SET session_id=NULL");
  assert.equal(delivery(pa, grantId, a.scope).content.followup, undefined);
  // Deleting the task keeps the conversation; later reads explain it is gone.
  pa.run("UPDATE tasks SET lifecycle='deleted' WHERE id=?", taskId);
  assert.equal(pa.valid(a.scope), true);
  assert.throws(() => delivery(pa, grantId, a.scope));
  const link = pa.view().mandates.find((m: any) => m.id === a.id)!.links.find((l: any) => l.taskId === taskId);
  assert.deepEqual([link.taskDeleted, link.phase, link.taskTitle], [true, "stopped", undefined]);
});

test("输入恢复沿用截止时间和已扣预算，修订先作废旧提案", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const { inputId } = writeTransaction(pa.db, () =>
    pa.input({ mode: "bound", mandateId: a.id, revision: 1, text: "补充" }),
  );
  assert.throws(() => a.confirm());
  const old = pa.claim(true)!;
  pa.run("UPDATE pa_events SET requests=1 WHERE id=?", inputId);
  pa.start();
  t.after(() => pa.close());
  const current = pa.claim(true)!;
  assert.equal(current.id, old.id);
  assert.notEqual(current.lease, old.lease);
  assert.equal(current.deadline, old.deadline);
  assert.equal(current.requests, 1);
});

test("降级检查拦截已撤权的排队任务，放行普通队列，识别损坏的关联", async (t) => {
  const { pa, draft, store } = setup(t);
  const { paDowngradeBlockers } = await import("../../scripts/check-pa-downgrade.ts");
  const a = draft();
  const id = String(a.confirm().body.assignmentId);
  store.createTask("one", "codex", "普通任务");
  pa.command("revoke", a.grantId, { version: 1, recipient: pa.recipient, requestId: randomUUID() });
  assert.deepEqual(
    paDowngradeBlockers(pa.db).map((x) => x.assignmentId),
    [id],
  );
  assert.equal(
    store.claim(false, (assignment, action) => pa.validateAssignment(assignment, action))?.instruction,
    "普通任务",
  );
  assert.equal(paDowngradeBlockers(pa.db).length, 0);
  pa.run("DELETE FROM pa_task_links");
  assert.equal(paDowngradeBlockers(pa.db).length, 1);
});

test("连续插话只允许最新输入做决定，未处理的补充仍保留", (t) => {
  const { pa, draft } = setup(t);
  const { id } = draft();
  for (const [index, value] of ["检查报告", "加上断网", "取消断网，只看重启"].entries()) {
    writeTransaction(pa.db, () => pa.input({ mode: "bound", mandateId: id, revision: index + 1, text: value }));
    const current = pa.claim(true)!;
    assert.ok(current.text.includes(value));
    assert.ok(current.text.includes("检查报告"));
    if (index === 2) assert.ok(current.text.includes("加上断网"));
  }
  assert.equal(pa.all("SELECT * FROM pa_events WHERE status='running'").length, 1);
});

test("手动补测只纳入指定派发，不自动跟随同任务的新轮次", (t) => {
  const { pa, store, draft } = setup(t);
  const a = draft();
  const task = String(a.confirm().body.taskId);
  const second = store.enqueue(task, "codex", "补测", null);
  const third = store.enqueue(task, "codex", "其他", null);
  const link = {
    recipient: pa.recipient,
    requestId: randomUUID(),
    revision: 1,
    ...second,
    resultGrant: "first",
    reuseAcceptance: true,
  };
  assert.throws(() => pa.command("links", a.id, { ...link, reuseAcceptance: false }), /明确沿用/);
  const response = pa.command("links", a.id, link);
  assert.equal(
    pa.command("links", a.id, { ...link, recipient: pa.recipient, requestId: randomUUID() }).body.grantId,
    response.body.grantId,
  );
  assert.equal(pa.all("SELECT * FROM pa_task_links").length, 2);
  assert.equal(pa.get("SELECT 1 FROM pa_task_links WHERE assignmentId=?", third.assignmentId), undefined);
  const another = store.createTask("one", "codex", "其他任务");
  assert.throws(() =>
    pa.command("links", a.id, { ...link, ...another, recipient: pa.recipient, requestId: randomUUID() }),
  );
  assert.equal(pa.all("SELECT id FROM assignments").length, 4);
});

test("仅首次答复授权保留后台异常和报告存在标记，不读取后续正文", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const { assignmentId, grantId } = a.confirm().body as Record<string, string>;
  pa.run("UPDATE pa_task_links SET resultGrant='first' WHERE grantId=?", grantId);
  pa.run("UPDATE assignments SET state='succeeded' WHERE id=?", assignmentId);
  pa.run("INSERT INTO results(id,assignment_id,text) VALUES('r',?,'已启动测试')", assignmentId);
  pa.run(
    "INSERT OR REPLACE INTO assignment_sessions(assignment_id,scope,session_id) VALUES(?,'x','root')",
    assignmentId,
  );
  for (const outcome of ["timeout", "stopped"]) {
    const feedback = {
      background: { outcome },
      subagents: [{ sessionId: "root", parentId: "root", text: "HIDDEN_REPORT" }],
    };
    pa.run(
      "INSERT OR REPLACE INTO assignment_metrics(assignment_id,process_feedback) VALUES(?,?)",
      assignmentId,
      JSON.stringify(feedback),
    );
    const result = delivery(pa, grantId, a.scope);
    assert.equal(result.background, outcome);
    assert.equal(result.stopped, outcome === "stopped");
    assert.equal(result.followupRestricted, true);
    assert.deepEqual(result.sections, ["first"]);
    assert.doesNotMatch(JSON.stringify(resultPage(result, 650)), /HIDDEN_REPORT/);
    assert.throws(() => resultPage(result, 650, "followup"));
  }
});

test("事件增量游标包含旧事件的撤权更新，客户端能清空原有正文", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const { cursor, events } = pa.view();
  assert.ok(cursor > 0);
  assert.deepEqual(pa.view(cursor).events, []);
  pa.command("revoke", a.grantId, { version: 1, recipient: pa.recipient, requestId: randomUUID() });
  const delta = pa.view(cursor);
  assert.ok(delta.cursor > cursor);
  assert.equal(delta.events[0].id, events[0].id);
  assert.equal(delta.events[0].status, "revoked");
  assert.equal(delta.events[0].text, "");
  assert.deepEqual(delta.actions, []);
});

test("分段历史保留委托授权、跨页澄清和待处理输入，撤权后清除旧上下文", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const input = pa.get("SELECT id FROM pa_events WHERE mandateId=?", a.id)!.id;
  const pending = pa.event(a.scope, a.id, "input", "待处理要求", {}, a.grantId, "pending");
  for (let i = 0; i < 40; i++) pa.event("other", null, "answer", "其他消息");
  const answer = pa.event(a.scope, a.id, "answer", "请选择委托", {
    clarification: "mandate", candidates: [a.id],
  }, a.grantId);
  pa.run("UPDATE pa_events SET decision=? WHERE id=?", answer, input);
  const first = pa.eventWindow();
  assert.equal(first.mandates![0].inputGrant.grantId, a.grantId);
  assert.equal(first.events!.find(event => event.id === input)?.contextOnly, true);
  assert.equal(first.events!.find(event => event.id === pending)?.status, "pending");
  assert.equal(first.events!.find(event => event.id === answer)?.clarification, "mandate");
  pa.command("revoke", a.grantId, { version: 1, recipient: pa.recipient, requestId: randomUUID() });
  const revoked = pa.eventWindow(first.snapshot);
  assert.equal(revoked.mandates![0].inputGrant, undefined);
  assert.deepEqual(revoked.actions, []);
  assert.ok(revoked.removed!.includes(pending));
  assert.equal(revoked.events!.find(event => event.id === answer)?.text, "");
  assert.doesNotMatch(JSON.stringify(revoked), /检查报告|待处理要求|请选择委托/);
});

test("控制命令冻结剩余推理时间，恢复不重置次数，也不改变要求版本", (t) => {
  const { pa, draft } = setup(t);
  const { id } = draft();
  const { inputId } = writeTransaction(pa.db, () =>
    pa.input({ mode: "bound", mandateId: id, revision: 1, text: "只看重启" }),
  );
  const first = pa.claim(true)!;
  assert.equal(first.id, inputId);
  pa.run("UPDATE pa_events SET deadline=?,requests=2 WHERE id=?", Date.now() + 12000, inputId);
  const control = (action: string, revision: number) =>
    pa.command("control", id, { recipient: pa.recipient, requestId: randomUUID(), action, revision });
  control("pause", 2);
  assert.equal(pa.claim(true), undefined);
  const paused = pa.get("SELECT * FROM pa_events WHERE id=?", inputId)!;
  assert.equal(paused.deadline, null);
  assert.ok(paused.pausedBudgetMs > 0 && paused.pausedBudgetMs <= 12000);
  control("resume", 3);
  const next = pa.claim(true)!;
  assert.equal(next.requests, 2);
  assert.notEqual(next.lease, first.lease);
  assert.equal(next.id, inputId);
  assert.equal(pa.mandate(id).revision, 4);
  assert.equal(pa.mandate(id).goalRevision, 2);
  assert.ok(next.deadline <= Date.now() + 12000);
});

test("A14 配置合并拒绝会被过滤的工具变量，错误只列名称，Windows 忽略大小写", () => {
  for (const enabled of [false, true]) {
    for (const key of ["CUSTOM_KEY", "WINDROSE_PA_API_KEY", "custom_key"]) {
      assert.throws(
        () => readPaConfig({ enabled, apiKeyEnv: "CUSTOM_KEY" }, [{ env: { [key]: "private-marker" } }], "win32"),
        (e: Error) => e.message.includes(key) && !e.message.includes("private-marker"),
      );
    }
    assert.doesNotThrow(() =>
      readPaConfig({ enabled, apiKeyEnv: "CUSTOM_KEY" }, [{ env: { custom_key: "normal" } }], "linux"),
    );
  }
});

test("A13 修改与确认交换顺序，回执重放不增版，已派发有停止入口", (t) => {
  const { pa, draft } = setup(t);
  pa.config.baseUrl = "http://127.0.0.1";
  pa.config.model = "test";
  process.env.TEST_PA_NO_KEY = "fixture";
  t.after(() => {
    delete process.env.TEST_PA_NO_KEY;
  });
  pa.closed = true; // leave the inputs pending, before classification
  for (const confirmFirst of [false, true]) {
    const a = draft();
    const accepted = confirmFirst ? a.confirm().body : undefined;
    const raw = {
      recipient: pa.recipient,
      requestId: randomUUID(),
      mode: "bound",
      mandateId: a.id,
      revision: 1,
      text: "修改",
    };
    const result = pa.command("inputs", "", raw);
    assert.deepEqual(pa.command("inputs", "", raw).body, result.body);
    assert.equal(pa.mandate(a.id).revision, 2);
    if (accepted) {
      assert.deepEqual(result.body.acceptedAssignments, [
        {
          taskId: accepted.taskId,
          assignmentId: accepted.assignmentId,
          state: "queued",
          stopUrl: `/api/assignments/${accepted.assignmentId}/cancel`,
        },
      ]);
    } else {
      assert.throws(() => a.confirm());
      assert.equal(pa.all("SELECT id FROM assignments").length, 0);
    }
  }
  assert.equal(pa.all("SELECT id FROM assignments").length, 1);
});

test("A18 A 的回答经独立问答引用到 B，撤权后重开数据库阻止 B 的排队派发", (t) => {
  const { pa, draft, database } = setup(t, true);
  const a = draft(),
    b = draft();
  const answer = pa.event(a.scope, a.id, "answer", "A_PRIVATE", {}, a.grantId);
  const question = pa.input({ mode: "question", text: "解释材料", referenceInputId: answer });
  const q = pa.claim(true)!;
  assert.equal(q.id, question.inputId);
  const transfer = pa.event(q.scope, null, "answer", "A_RETOLD", {}, q.grantId);
  pa.run("UPDATE pa_events SET status='done',decision=? WHERE id=?", transfer, q.id);
  const next = pa.input({ mode: "bound", mandateId: b.id, revision: 1, text: "用于 B", referenceInputId: transfer });
  const action = pa.draft(pa.mandate(b.id), next.inputId, { ...proposal, instruction: "B_WITH_A" });
  const sent = pa.command("decision", action.actionId, { ...b.request, digest: action.digest, revision: 2 });
  pa.command("revoke", a.grantId, { recipient: pa.recipient, requestId: randomUUID(), version: 1 });
  const reopened = new Store(database, false);
  t.after(() => reopened.close());
  const recovered = new PersonalAgent({ ...pa.host, store: reopened }, pa.config);
  assert.throws(() => recovered.validateAssignment(String(sent.body.assignmentId), action.actionId));
  assert.doesNotMatch(JSON.stringify(recovered.view()), /A_PRIVATE|A_RETOLD|B_WITH_A/);
  assert.throws(() =>
    writeTransaction(pa.db, () => pa.input({ mode: "question", text: "再次引用", referenceInputId: transfer })),
  );
});

test("A27 主目录与附加目录的别名、祖先目录及不相交项目", (t) => {
  const { pa, draft, cwd, store } = setup(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "windrose-pa-dir-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = join(cwd, "child"),
    alias = join(root, "alias");
  mkdirSync(child);
  symlinkSync(child, alias, "junction");
  const projects = [
    { id: "one", name: "主", cwd },
    ...["two", "three", "four"].map((id) => {
      const dir = join(root, id);
      mkdirSync(dir);
      return { id, name: id, cwd: dir, additionalDirectories: id === "two" ? [alias] : id === "three" ? [child] : [] };
    }),
  ];
  pa.host.projects = new ProjectCatalog(projects, store);
  const first = draft("two"),
    second = draft("one"),
    third = draft("three"),
    fourth = draft("four");
  assert.equal(first.confirm().status, 200);
  assert.equal(second.confirm().status, 409);
  assert.equal(third.confirm().status, 409);
  assert.equal(fourth.confirm().status, 200);
  assert.equal(pa.all("SELECT id FROM assignments").length, 2);
});

test("A11 只读状态不缓存历史授权，撤权后同一查询不能重放旧结果", (t) => {
  const { pa, draft } = setup(t);
  const a = draft();
  const result = a.confirm().body;
  const query = { mode: "status", recipient: pa.recipient, requestId: randomUUID(), mandateId: a.id, revision: 1 };
  assert.equal(pa.command("inputs", "", query).body.statusItems[0].assignmentId, result.assignmentId);
  pa.command("revoke", a.grantId, { recipient: pa.recipient, requestId: randomUUID(), version: 1 });
  assert.throws(() => pa.command("inputs", "", query), /委托已变化/);
  assert.deepEqual(pa.command("inputs", "", { ...query, revision: 2 }).body.statusItems, []);
});

test("A26 多轮插话和恢复沿用同一截止时间与累计预算", async (t) => {
  const { pa, draft } = setup(t);
  const { id } = draft();
  const submit = (revision: number) =>
    writeTransaction(pa.db, () => pa.input({ mode: "bound", mandateId: id, revision, text: "补充" + revision }));
  submit(1);
  const first = pa.claim(true)!;
  pa.run("UPDATE pa_events SET requests=3,calls=6 WHERE id=?", first.id);
  submit(2);
  submit(3);
  const current = pa.claim(true)!;
  assert.equal(current.requests, 3);
  assert.equal(current.calls, 6);
  assert.equal(current.deadline, first.deadline);
  pa.start();
  t.after(() => pa.close());
  const recovered = pa.claim(true)!;
  assert.equal(recovered.requests, 3);
  assert.equal(recovered.calls, 6);
  assert.equal(recovered.deadline, first.deadline);
  assert.equal(recovered.text, current.text);
});

test("A26 显式替代仅针对所选未处理输入，保留预算，排除旧要求", (t) => {
  const { pa, draft } = setup(t);
  const { id } = draft();
  const submit = (revision: number, value: string, replaceEarlier?: string) =>
    writeTransaction(pa.db, () => pa.input({ mode: "bound", mandateId: id, revision, text: value, replaceEarlier }));
  const prior = submit(1, "取消的要求");
  const current = submit(2, "第二个旧要求");
  assert.throws(() => submit(3, "迟到替换", prior.inputId), /已变化/);
  pa.run("UPDATE pa_events SET requests=2 WHERE id=?", current.inputId);
  submit(3, "仅检查重启", current.inputId);
  const event = pa.claim(true)!;
  assert.equal(event.text, "仅检查重启");
  assert.equal(event.requests, 2);
  assert.equal(pa.all("SELECT id FROM pa_events WHERE status='replaced'").length, 2);
});

test("A28 暂停和撤权不释放已排队的目录，确认取消排队后才允许新行动", t => {
  const { pa, draft, store } = setup(t);
  const a = draft();
  const assignment = String(a.confirm().body.assignmentId);
  const snapshot = store.paAssignment(assignment)!.snapshot;
  pa.command("control", a.id, { recipient: pa.recipient, requestId: randomUUID(), revision: 1, action: "pause" });
  assert.ok(pa.conflict(snapshot));
  pa.command("revoke", a.grantId, { recipient: pa.recipient, requestId: randomUUID(), version: 1 });
  assert.ok(pa.conflict(snapshot));
  const blocked = draft();
  assert.equal(blocked.confirm().status, 409);
  store.cancelQueued(assignment);
  assert.equal(pa.conflict(snapshot), false);
  assert.equal(blocked.confirm().status, 409);
  assert.equal(draft().confirm().status, 200);
});

for (const operation of ["pause", "cancel", "revoke"]) {
  test(`A29 已有派发归属 ${operation} 后，显式引用不新建、不调用模型`, t => {
    const { pa, draft } = setup(t);
    const a = draft();
    const { taskId, assignmentId } = a.confirm().body;
    const raw = { recipient: pa.recipient, requestId: randomUUID(), revision: 1, action: operation, version: 1 };
    if (operation === "revoke") pa.command("revoke", a.grantId, raw);
    else pa.command("control", a.id, raw);
    const reply = writeTransaction(pa.db, () => pa.input({
      mode: "auto", text: "进展怎样", taskId, assignmentId, projectIds: ["one"], allowTasks: true,
    }));
    assert.equal(reply.binding, undefined);
    assert.equal(pa.claim(true), undefined);
    assert.equal(pa.view().mandates.length, 1);
    assert.match(pa.view().events.at(-1)!.text, operation === "pause" ? /暂停/ : /取消或关联授权已失效/);
  });
}

test("V2.5 A29 直达答复只定位归属，派发进度由委托卡实时展示", (t) => {
  const { pa, draft, store } = setup(t);
  const a = draft();
  const { taskId, assignmentId } = a.confirm().body;
  const reply = writeTransaction(pa.db, () => pa.input({
    mode: "auto", text: "进展怎样", taskId, assignmentId, projectIds: ["one"], allowTasks: true,
  }));
  assert.equal(reply.binding?.mandateId, a.id);
  const before = pa.view();
  assert.equal(before.mandates[0].links[0].state, "queued");
  assert.match(before.events.at(-1)!.text, /已定位委托/);
  assert.doesNotMatch(before.events.at(-1)!.text, /queued|排队|派发状态为/);
  assert.equal(store.claim(false, (id, action) => pa.validateAssignment(id, action))?.assignmentId, assignmentId);
  store.succeed(String(assignmentId), "已完成");
  const after = pa.view();
  assert.equal(after.mandates[0].links[0].state, "succeeded");
  assert.equal(after.events.at(-1)!.text, before.events.at(-1)!.text);
  assert.equal(pa.claim(true), undefined);
});

test("provider 在 openai 与 openai-compatible 间切换时模型接收方不变，已有授权保留", (t) => {
  const store = new Store(":memory:", false);
  t.after(() => store.close());
  const config = { port: 0, databasePath: ":memory:", timeoutMs: 1000, projects: [], tools: [tool] };
  const make = (personalAgent: Parameters<typeof readPaConfig>[0]) =>
    new PersonalAgent(
      { store, config, projects: new ProjectCatalog([], store), schedule: () => {}, requireTool: () => tool, approvalEnabled: () => false },
      readPaConfig(personalAgent),
    );
  const shared = { enabled: true, baseUrl: "https://api.openai.com/v1", model: "gpt-x", apiKeyEnv: "TEST_PA_NO_KEY" };
  const compatible = make({ ...shared, provider: "openai-compatible" });
  const openai = make({ ...shared, provider: "openai" });
  assert.equal(openai.recipient, compatible.recipient);
  assert.equal(make({ provider: "openai", model: "gpt-x", apiKeyEnv: "TEST_PA_NO_KEY" }).recipient, compatible.recipient);
  assert.notEqual(make({ ...shared, model: "gpt-y" }).recipient, compatible.recipient);
});
