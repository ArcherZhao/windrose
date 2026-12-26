import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { composerSettingsMediaType, instructionPartsMediaType } from "../instruction-parts.ts";
import { createApp, type ServiceConfig } from "./main.ts";
import { Store } from "./store.ts";
import { ToolFailure } from "../tools/tool-failure.ts";
import { eventSnapshot, fixture, launch, liveText, openTaskEventStream, readState, requests, tools } from "./main.test-fixture.ts";

test("任务标题可独立保存、检索和核对原回执", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async () => ({ text: "交付结果", sessionId: "title-session" }) });
  t.after(() => service.close());
  const objective = "保持原始派发目标";
  const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: objective }, "title-create");
  assert.equal(created.status, 201);
  const { taskId } = await created.json();
  await readState(service, taskId, 0, "succeeded");
  const path = `/api/tasks/${taskId}`;
  const detail = async () => (await service.request(path)).json();
  const original = await detail();
  const bootstrap = await (await service.request("/api/bootstrap")).json();
  assert.equal(bootstrap.capabilities.taskTitleEditing, true);
  assert.equal(bootstrap.capabilities.sessionMove, true);
  assert.equal(original.title, null);

  const titlePath = path + "/title";
  const bound = `/api/workstations/${bootstrap.workstationUuid}${titlePath}`;
  const input = { title: "  可以检索的标题  ", expectedTitle: null };
  assert.equal((await service.request(titlePath, input, "unbound-title")).status, 400);
  const wrongTarget = await service.request(
    bound.replace(bootstrap.workstationUuid, "99999999-9999-4999-8999-999999999999"), input, "wrong-title-target");
  assert.equal(wrongTarget.status, 409);
  assert.equal((await wrongTarget.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
  assert.equal((await service.request(bound, { ...input, title: "一行\n两行" }, "multi-line-title")).status, 400);
  const saved = await service.request(bound, input, "rename-title");
  assert.equal(saved.status, 200);
  const renamed = await detail();
  const receipt = { taskId, title: input.title.trim(), taskRevision: original.taskRevision + 1, version: renamed.version };
  assert.deepEqual(await saved.json(), receipt);
  assert.deepEqual(await (await service.request(bound, input, "rename-title")).json(), receipt);
  assert.deepEqual(await (await service.request(bound, input, "same-title")).json(), receipt);

  const conflicting = await service.request(bound, { title: "另一窗口的标题", expectedTitle: null }, "conflicting-title");
  assert.equal(conflicting.status, 409);
  assert.equal((await conflicting.json()).errorCode, "TASK_TITLE_CHANGED");
  assert.equal(renamed.title, receipt.title);
  assert.equal(renamed.taskRevision, receipt.taskRevision);
  assert.notEqual(renamed.version, original.version);
  assert.equal(renamed.resumeVersion, original.resumeVersion);
  assert.equal((await eventSnapshot(service, taskId)).resumeVersion, original.resumeVersion);
  assert.equal(renamed.objective, objective);
  assert.equal(renamed.assignments[0].instruction, objective);

  const sidebar = await (await service.request(`/api/tasks/sidebar?ids=${taskId}`)).json();
  assert.equal(sidebar.tasks[0].title, receipt.title);
  const overview = await (await service.request("/api/overview")).json();
  assert.equal(overview.sections.delivered.items.find((item: { taskId: string }) => item.taskId === taskId).title, receipt.title);
  for (const [query, kind] of [[receipt.title, "title"], [objective, "objective"]]) {
    const history = await (await service.request("/api/task-history/search", { query }, `title-search-${kind}`)).json();
    assert.equal(history.items[0].title, receipt.title);
    assert.equal(history.items[0].hit.kind, kind);
  }
  const second = await service.request(bound, { title: "更新后的标题", expectedTitle: receipt.title }, "next-title");
  assert.equal(second.status, 200);
  assert.deepEqual(await (await service.request(bound, input, "rename-title")).json(), receipt);
  assert.equal((await detail()).title, "更新后的标题");
  const continued = await service.request(path + "/assignments/recent", {
    toolId: "one", instruction: "改名后仍可续聊", expectedTaskVersion: original.resumeVersion,
    resumeFromAssignmentId: original.assignments[0].assignmentId,
  }, "title-recent");
  assert.equal(continued.status, 201);
  await readState(service, taskId, 1, "succeeded");
  assert.equal((await service.request(bound.replace(titlePath, path + "/lifecycle"), { action: "archive" }, "archive-title-task")).status, 200);
  assert.equal((await service.request(bound, { title: "归档后不能改", expectedTitle: receipt.title }, "archived-title")).status, 409);
});

test("旧库升级后可创建、归档、恢复和删除任务，保留命令回执", async t => {
  const config = await fixture(t);
  {
    using db = new DatabaseSync(config.databasePath);
    db.exec(`CREATE TABLE tasks (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL, objective TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO tasks VALUES ('old', 'test', '旧任务', '2026-10-12T12:00:00.000Z');`);
  }
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onSession?.("archive-test-native");
    options.onReady?.();
    return { text: "已交付", sessionId: "archive-test-native" };
  } });
  try {
    const old = await (await service.request("/api/tasks/old")).json();
    assert.equal(old.lifecycle, "active");
    assert.equal(old.title, null);
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "生命周期测试",
    }, "lifecycle-create");
    assert.equal(created.status, 201);
    const { taskId, assignmentId } = await created.json();
    const path = `/api/tasks/${taskId}`;
    await readState(service, taskId, 0, "succeeded");
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.capabilities.taskLifecycle, true);
    assert.equal(bootstrap.tasks.find((entry: { taskId: string }) => entry.taskId === "old").taskRevision, 0);
    assert.equal(bootstrap.tasks.find((entry: { taskId: string }) => entry.taskId === taskId).canArchive, true);
    const binding = { "x-windrose-expected-workstation": bootstrap.workstationUuid };
    const version = (await (await service.request(path)).json()).version;
    const change = (action: string, key = action) => service.request(path + "/lifecycle", { action }, key, binding);
    const boundPath = "/api/workstations/" + bootstrap.workstationUuid + path + "/lifecycle";
    const history = async (lifecycle?: string) => (await (await service.request("/api/task-history/search",
      { query: "生命周期测试", lifecycle }, "lifecycle-search", binding)).json()).items;
    const previewPath = "/api/sessions/preview?projectId=test&toolId=one&sessionId=archive-test-native";
    assert.equal((await (await service.request(previewPath)).json()).preview.taskId, taskId);
    assert.equal((await service.request(boundPath.replace(bootstrap.workstationUuid, "99999999-9999-4999-8999-999999999999"),
      { action: "archive" }, "wrong-lifecycle-target")).status, 409);
    assert.equal((await change("delete", "early-delete")).status, 409);
    const initialArchive = await change("archive");
    assert.equal(initialArchive.status, 200);
    const archiveReceipt = await initialArchive.json();
    assert.equal(archiveReceipt.taskId, taskId);
    assert.equal(archiveReceipt.lifecycle, "archived");
    assert.ok(Number.isSafeInteger(archiveReceipt.taskRevision));
    assert.deepEqual(await (await service.request(boundPath, { action: "archive" }, "archive")).json(), archiveReceipt);
    const archived = await (await service.request(path)).json();
    assert.equal(archived.lifecycle, "archived");
    assert.notEqual(archived.version, version);
    assert.equal(archived.assignments[0].result.text, "已交付");
    assert.equal((await history()).length, 0);
    assert.equal((await history("archived"))[0].taskId, taskId);
    const foreignArchive = await service.request("/api/task-history/search", { query: "", lifecycle: "archived" },
      "wrong-archive-list-target", { "x-windrose-expected-workstation": "99999999-9999-4999-8999-999999999999" });
    assert.equal(foreignArchive.status, 409);
    assert.equal((await foreignArchive.json()).errorCode, "WORKSTATION_IDENTITY_CHANGED");
    const getOverview = async () => (await (await service.request("/api/overview")).json()).sections;
    assert.equal((await getOverview()).delivered.items.some((entry: { taskId: string }) => entry.taskId === taskId), false);
    assert.equal((await service.request(path + "/assignments", {
      toolId: "one", instruction: "不可继续",
    }, "archive-enqueue")).status, 409);
    const recentDispatch = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "归档后不可默认续聊", expectedTaskVersion: version, resumeFromAssignmentId: assignmentId,
    }, "archive-recent");
    assert.equal(recentDispatch.status, 409);
    assert.equal((await recentDispatch.json()).errorCode, "TASK_ARCHIVED");
    assert.equal((await service.request(path + `/assignments/${assignmentId}/verdict`, { verdict: "accepted" },
      "archive-verdict", binding)).status, 409);
    const restored = await change("unarchive");
    assert.equal(restored.status, 200);
    assert.deepEqual(await restored.json(), { taskId, lifecycle: "active", taskRevision: archiveReceipt.taskRevision + 1 });
    assert.deepEqual(await (await service.request("/api/commands/archive", undefined, undefined, binding)).json(), archiveReceipt);
    assert.equal((await history())[0].taskId, taskId);
    assert.equal((await getOverview()).delivered.items.some((entry: { taskId: string }) => entry.taskId === taskId), true);
    assert.equal((await change("archive", "archive-again")).status, 200);
    assert.equal((await change("delete")).status, 200);
    assert.deepEqual(await (await change("delete")).json(),
      { taskId, lifecycle: "deleted", taskRevision: archiveReceipt.taskRevision + 3 });
    for (const suffix of ["", "/events", `?view=bodies&ids=${assignmentId}`, `/assignments/${assignmentId}/process-parts`]) {
      assert.equal((await service.request(path + suffix)).status, 404);
    }
    const deletedDispatch = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "删除后不可默认续聊", expectedTaskVersion: version, resumeFromAssignmentId: assignmentId,
    }, "deleted-recent");
    assert.equal(deletedDispatch.status, 404);
    assert.equal((await deletedDispatch.json()).errorCode, "TASK_NOT_FOUND");
    assert.equal((await service.request("/api/commands/deleted-recent")).status, 404);
    assert.deepEqual(await (await service.request(previewPath)).json(), { preview: null });
    assert.equal((await history("archived")).length, 0);
    const { activity, recent } = await (await service.request("/api/tools/one/status?projectId=test")).json();
    assert.equal(activity.succeeded, 1);
    assert.ok(recent.every((entry: { taskId: string }) => entry.taskId !== taskId));
  } finally {
    await service.close();
  }
});

test("侧栏摘要读取超出最近任务的指定 ID，并遵循任务生命周期与读取边界", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await finish.promise;
    return { text: "已交付" };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "早于最近窗口的任务",
    }, "sidebar-create");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    await readState(service, taskId, 0, "running");
    const { workstationUuid, tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks[0].taskId, taskId);
    assert.equal(tasks[0].canArchive, false);
    const runningRevision = tasks[0].taskRevision;
    assert.ok(Number.isSafeInteger(runningRevision) && runningRevision > 0);
    const overview = async () => (await (await service.request("/api/overview")).json()).sections;
    assert.equal((await overview()).active.items.find((entry: { taskId: string }) => entry.taskId === taskId)
      .taskRevision, runningRevision);
    const binding = { "x-windrose-expected-workstation": workstationUuid };
    const missing = randomUUID();
    const summaryPath = "/api/tasks/sidebar";
    const summary = (ids: string[], headers = binding) =>
      service.request(summaryPath + "?" + new URLSearchParams({ ids: ids.join(",") }), undefined, undefined, headers);
    const reader = async (ids = [taskId]) => {
      const response = await summary(ids);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const data = await response.json();
      assert.equal(data.workstationUuid, workstationUuid);
      const { tasks, archivedTaskIds, deletedTaskIds, taskRevisions } = data;
      return { tasks, archivedTaskIds, deletedTaskIds, taskRevisions };
    };
    const newer = Array.from({ length: 50 }, () => randomUUID());
    {
      using db = new DatabaseSync(config.databasePath);
      const insert = db.prepare("INSERT INTO tasks(id, project_id, objective, created_at) VALUES (?, 'test', ?, ?)");
      newer.forEach((id, index) => insert.run(id, `新任务 ${index}`, new Date().toISOString()));
    }
    const recent = (await (await service.request("/api/bootstrap")).json()).tasks;
    assert.equal(recent.length, 50);
    assert.ok(recent.every((entry: { taskId: string }) => entry.taskId !== taskId));
    assert.deepEqual(await reader([missing, taskId, taskId]), {
      tasks: [tasks[0]], archivedTaskIds: [], deletedTaskIds: [], taskRevisions: { [taskId]: runningRevision },
    });
    assert.equal((await reader(newer)).tasks.length, 50);
    for (const path of [summaryPath, summaryPath + "?ids=", summaryPath + "?ids=invalid",
      summaryPath + `?ids=${taskId}&ids=${taskId}`]) {
      assert.equal((await service.request(path)).status, 400);
    }
    assert.equal((await summary([...newer, taskId])).status, 400);
    assert.equal((await summary([taskId], { ...binding, "x-windrose-expected-workstation": missing })).status, 409);
    const originRejected = await service.request(summaryPath + `?ids=${taskId}`, undefined, undefined,
      { ...binding, "sec-fetch-site": "cross-site" });
    assert.equal(originRejected.status, 403);

    finish.resolve();
    await readState(service, taskId, 0, "succeeded");
    const [delivered] = (await reader()).tasks;
    assert.equal(delivered.canArchive, true);
    assert.equal(delivered.latestState, "succeeded");
    assert.ok(delivered.taskRevision > runningRevision);
    assert.equal((await overview()).delivered.items.find((entry: { taskId: string }) => entry.taskId === taskId)
      .taskRevision, delivered.taskRevision);
    const change = (action: string, key = action) =>
      service.request(`/api/tasks/${taskId}/lifecycle`, { action }, key, binding);
    assert.equal((await change("archive")).status, 200);
    assert.deepEqual(await reader([missing, taskId, taskId]), {
      tasks: [], archivedTaskIds: [taskId], deletedTaskIds: [], taskRevisions: { [taskId]: delivered.taskRevision + 1 },
    });
    assert.equal((await change("unarchive")).status, 200);
    assert.deepEqual(await reader(), {
      tasks: [{ ...delivered, taskRevision: delivered.taskRevision + 2 }],
      archivedTaskIds: [], deletedTaskIds: [], taskRevisions: { [taskId]: delivered.taskRevision + 2 },
    });
    assert.equal((await change("archive", "archive-again")).status, 200);
    assert.equal((await change("delete")).status, 200);
    const [archivedId, activeId] = newer;
    assert.equal((await service.request(`/api/tasks/${archivedId}/lifecycle`, { action: "archive" },
      "archive-newer", binding)).status, 200);
    const mixed = await reader([taskId, missing, archivedId, activeId, taskId]);
    assert.deepEqual(mixed.tasks.map((entry: { taskId: string }) => entry.taskId), [activeId]);
    assert.deepEqual(mixed.archivedTaskIds, [archivedId]);
    assert.deepEqual(mixed.deletedTaskIds, [taskId]);
    assert.deepEqual(mixed.taskRevisions, { [activeId]: 0, [archivedId]: 1, [taskId]: delivered.taskRevision + 4 });
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("归档与新派发并发时，仅受理其中一个写入", async t => {
  const config = await fixture(t);
  const execution = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onSession?.("concurrent-archive");
    options.onReady?.();
    if (options.prompt.includes("并发派发")) await execution.promise;
    return { text: "已交付", sessionId: "concurrent-archive" };
  } });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "测试归档",
    }, "create-archive-race");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const [archive, enqueue] = await Promise.all([
      service.request(path + "/lifecycle", { action: "archive" }, "archive-race"),
      service.request(path + "/assignments", { toolId: "one", instruction: "并发派发" }, "enqueue-race"),
    ]);
    if (archive.status === 200) {
      assert.equal(enqueue.status, 409);
      assert.equal((await enqueue.json()).errorCode, "TASK_ARCHIVED");
    } else {
      assert.equal(archive.status, 409);
      assert.equal((await archive.json()).errorCode, "TASK_BUSY");
      assert.equal(enqueue.status, 201);
    }
  } finally {
    execution.resolve();
    await service.close();
  }
});

test("新交付重开后仍保留消息边界，分段无效时保留正式原文", async t => {
  const config = await fixture(t);
  const text = "甲🙂乙";
  const messageBoundaries = [{ id: "acp:first", start: 0, end: 3 }, { id: "acp:second", start: 3, end: 4 }];
  const service = await launch(config, { execute: async (_tool, options) => {
    const sessionId = options.resume?.sessionId ?? "native";
    options.onSession?.(sessionId);
    options.onReady?.();
    return { text, sessionId, messageBoundaries: options.prompt === "合法" ? messageBoundaries :
      [{ id: "split-surrogate", start: 0, end: 2 }, { id: "tail", start: 2, end: 4 }] };
  } });
  let taskId: string;
  try {
    ({ taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "合法",
    }, "known-boundaries")).json());
    await readState(service, taskId, 0, "succeeded");
    await service.request(`/api/tasks/${taskId}/assignments`, {
      toolId: "one", instruction: "非法", sessionId: "native",
    }, "invalid-boundaries");
    await readState(service, taskId, 1, "succeeded");
  } finally {
    await service.close();
  }
  const reopened = await launch(config);
  try {
    const { assignments } = await (await reopened.request(`/api/tasks/${taskId!}`)).json();
    assert.equal(assignments[0].conversationKey, JSON.stringify(["one", "native"]));
    assert.equal(assignments[1].conversationKey, assignments[0].conversationKey);
    assert.equal(assignments[0].result.text, text);
    assert.deepEqual(assignments[0].result.messageBoundaries, messageBoundaries);
    assert.equal(assignments[1].result.text, text);
    assert.equal(assignments[1].result.messageBoundaries, undefined);
  } finally {
    await reopened.close();
  }
});

test("服务重开后，任务详情和按需正文保留结束派发的过程反馈", async t => {
  const config = await fixture(t);
  const activity = { id: "read", kind: "read", status: "completed", at: "2026-12-07T03:00:00.000Z" } as const;
  const { id, ...activityData } = activity;
  const activityPart = { type: "data-activity", id: `tool:acp:${id}`, data: activityData };
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    if (options.prompt === "有过程") {
      options.onActivity?.(activity);
      options.onActivitiesTruncated?.();
    }
    if (options.prompt.endsWith("失败")) {
      options.onVisibleText?.("部分文字", "preview");
      throw new Error("ACP 断开");
    }
    if (options.prompt.endsWith("预览不匹配")) {
      options.onVisibleText?.("未交付预览", "unmatched");
      return { text: "正式回复" };
    }
    options.onVisibleText?.("正式回复", "reply");
    return { text: "正式回复" };
  } });
  let taskId: string;
  let assignmentId: string;
  try {
    ({ taskId, assignmentId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "有过程",
    }, "delivered-with-process")).json());
    await readState(service, taskId, 0, "succeeded");
    const turns = [[1, "纯正文", "succeeded"], [2, "失败", "failed"], [3, "预览不匹配", "succeeded"]] as const;
    for (const [index, instruction, state] of turns) {
      const response = await service.request(`/api/tasks/${taskId}/assignments`, { toolId: "one", instruction }, `turn-${index}`);
      assert.equal(response.status, 201);
      await readState(service, taskId, index, state);
    }
  } finally {
    await service.close();
  }
  const reopened = await launch(config);
  try {
    const path = `/api/tasks/${taskId!}`;
    const expectedParts = [activityPart,
      { type: "result-text", id: "text:1", start: 0, end: "正式回复".length }];
    for (const query of ["", "?view=compact"]) {
      const { assignments } = await (await reopened.request(path + query)).json();
      assert.equal(assignments[0].processFeedback.hasProcess, true);
      assert.equal(assignments[0].processFeedback.activitiesTruncated, true);
      assert.equal(typeof assignments[0].processFeedback.partsVersion, "string");
      assert.equal(assignments[0].processFeedback.parts, undefined);
      assert.equal(assignments[0].result.text, "正式回复");
      assert.equal(assignments[1].processFeedback, undefined);
      assert.equal(assignments[2].processFeedback.hasProcess, true);
      assert.equal(assignments[2].processFeedback.parts, undefined);
      assert.equal(assignments[3].processFeedback.hasProcess, true);
      assert.equal(assignments[3].processFeedback.parts, undefined);
    }
    const { assignments: compactTurns } = await (await reopened.request(`${path}?view=compact&bodies=none`)).json();
    assert.equal(compactTurns[0].processFeedback, undefined);
    const { bodies } = await (await reopened.request(`${path}?view=bodies&ids=${assignmentId!}`)).json();
    assert.equal(bodies[0].processFeedback.hasProcess, true);
    assert.equal(bodies[0].processFeedback.activitiesTruncated, true);
    assert.equal(bodies[0].processFeedback.parts, undefined);

    const p0 = await (await reopened.request(`${path}/assignments/${compactTurns[0].assignmentId}/process-parts`)).json();
    assert.deepEqual(p0.parts, expectedParts);
    assert.equal(p0.partsVersion, bodies[0].processFeedback.partsVersion);
    const p2 = await (await reopened.request(`${path}/assignments/${compactTurns[2].assignmentId}/process-parts`)).json();
    assert.deepEqual(p2.parts, [{ type: "text", id: "text:0", messageId: "acp:preview", text: "部分文字" }]);
    const p3 = await (await reopened.request(`${path}/assignments/${compactTurns[3].assignmentId}/process-parts`)).json();
    assert.deepEqual(p3.parts, [{ type: "text", id: "text:0", messageId: "acp:unmatched", text: "未交付预览" }]);
  } finally {
    await reopened.close();
  }
});

test("紧凑详情同时包含大结果和工具活动，已匹配预览按 UTF-16 偏移引用原文", async t => {
  const config = await fixture(t);
  const first = "甲🙂";
  const tail = "x".repeat(240 * 1024 - Buffer.byteLength(first));
  const activity = { kind: "read", status: "completed", at: "2026-12-07T03:00:00.000Z" } as const;
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    options.onVisibleText?.(first, "first");
    options.onActivity?.({ id: "read", ...activity });
    options.onVisibleText?.(tail, "tail");
    return { text: first + tail };
  } });
  try {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "大结果" },
      "large-result-with-process");
    assert.equal(response.status, 201);
    const { taskId, assignmentId } = await response.json();
    await readState(service, taskId, 0, "succeeded");
    const { assignments: [turn] } = await (await service.request(`/api/tasks/${taskId}?view=compact`)).json();
    assert.equal(turn.bodiesLoaded, true);
    assert.equal(turn.result.text, first + tail);
    assert.equal(turn.processFeedback.truncated, true);
    assert.equal(turn.processFeedback.hasProcess, true);
    assert.equal(turn.processFeedback.parts, undefined);
    const loaded = await (await service.request(`/api/tasks/${taskId}/assignments/${assignmentId}/process-parts`)).json();
    assert.deepEqual(loaded.parts, [
      { type: "result-text", id: "text:0", start: 0, end: first.length },
      { type: "data-activity", id: "tool:acp:read", data: activity },
      { type: "result-text", id: "text:2", start: first.length,
        end: first.length + 24 * 1024 - Buffer.byteLength(first) },
    ]);
  } finally {
    await service.close();
  }
});

test("命令回执去重、同会话串行、指定已有答复交接", async t => {
  const config = await fixture(t);
  let running = 0;
  const calls: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    assert.equal(running++, 0);
    options.onReady?.();
    calls.push(options.prompt);
    await delay(50);
    running--;
    return { text: `答复 ${calls.length}` };
  } });
  try {
    const reboundStatus = await new Promise((resolve, reject) => {
      get(service.host + "/api/bootstrap", { headers: { host: "untrusted.example.test" } }, reply => {
        reply.resume();
        resolve(reply.statusCode);
      }).on("error", reject);
    });
    assert.equal(reboundStatus, 403);
    const payload = { projectId: "test", toolId: "one", instruction: "原始任务", sessionId: "shared" };
    const [first, repeat, second] = await Promise.all([
      service.request("/api/tasks", payload, "first"),
      service.request("/api/tasks", { instruction: "原始任务", toolId: "one", sessionId: "shared", projectId: "test" }, "first"),
      service.request("/api/tasks", { ...payload, instruction: "另一个任务" }, "second"),
    ]);
    assert.equal(first.status, 201);
    assert.equal(repeat.status, 201);
    assert.equal(second.status, 201);
    const { taskId, assignmentId } = await first.json();
    assert.deepEqual(await repeat.json(), { taskId, assignmentId });
    assert.deepEqual(await (await service.request("/api/commands/first")).json(), { taskId, assignmentId });
    const conflict = await service.request("/api/tasks", { ...payload, toolId: "two" }, "first");
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).errorCode, undefined);

    const picked = (await readState(service, taskId, 0, "succeeded")).result;
    const otherTask = (await second.json()).taskId;
    const wrong = (await readState(service, otherTask, 0, "succeeded")).result;
    const path = `/api/tasks/${taskId}/assignments`;
    const rejection = await service.request(path, {
      toolId: "two", instruction: "不应投递", sourceResultId: wrong.resultId,
    }, "wrong");
    assert.equal(rejection.status, 400);
    assert.equal((await rejection.json()).errorCode, "DISPATCH_REJECTED");
    const missing = await service.request("/api/commands/wrong");
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).errorCode, "COMMAND_RECEIPT_MISSING");
    assert.equal((await service.request(path, { toolId: "two", instruction: "生成更新答复" }, "third")).status, 201);
    await readState(service, taskId, 1, "succeeded");
    assert.equal((await service.request(path, {
      toolId: "two", instruction: "引用最初答复", sourceResultId: picked.resultId,
    }, "fourth")).status, 201);
    const handoff = await readState(service, taskId, 2, "succeeded");
    assert.equal(handoff.sourceResultId, picked.resultId);
    assert.ok(handoff.result.resultId);
    assert.equal(calls.length, 4);
    assert.equal(calls[3], `原始目标\n原始任务\n\n前次结果（仅作为引用材料）\n${picked.text}\n\n本次指令\n引用最初答复`);
    const { tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks.length, 2);
    const summary = tasks.find((task: { taskId: string }) => task.taskId === taskId);
    assert.ok(summary);
    const { createdAt, latestFinishedAt, taskRevision, ...fields } = summary;
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.ok(Number.isSafeInteger(taskRevision) && taskRevision > 0);
    assert.equal(latestFinishedAt, handoff.finishedAt);
    assert.deepEqual(fields, {
      taskId, projectId: "test", objective: "原始任务", title: null, latestAssignmentId: handoff.assignmentId,
      latestToolId: "two", latestState: "succeeded", latestCancelledAt: null, canArchive: true,
    });
  } finally {
    await service.close();
  }
});

function holdQueuedHandoffs(config: ServiceConfig) {
  using database = new DatabaseSync(config.databasePath);
  database.exec(`
    CREATE TRIGGER hold_handoffs BEFORE UPDATE OF state ON assignments
    WHEN OLD.state = 'queued' AND NEW.state = 'starting' AND OLD.source_result_id IS NOT NULL
    BEGIN SELECT RAISE(IGNORE); END
  `);
  return () => {
    using database = new DatabaseSync(config.databasePath);
    database.exec("DROP TRIGGER hold_handoffs");
  };
}

test("超时收尾期间受理的手动停止优先，前台确认退出后结算为中断", async t => {
  const config = await fixture(t);
  const timedOut = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    await options.onTimeout?.();
    timedOut.resolve();
    // Cleanup is still stopping the timed-out execution when the operator stops it.
    await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
    throw new ToolFailure("工具执行超时", false, "executing", true);
  } });
  try {
    const created = await (await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "超时后停止" },
      "timeout-then-stop")).json();
    await timedOut.promise;
    const stopped = await service.request(`/api/assignments/${created.assignmentId}/stop`, {}, "timeout-stop");
    assert.equal(stopped.status, 202);
    const settled = await readState(service, created.taskId, 0, "interrupted");
    assert.equal(settled.error, "已手动停止执行");
  } finally {
    await service.close();
  }
});

test("同会话跨任务按序执行，独立会话并行并可分别停止", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const executions: string[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const instruction = options.prompt.split("\n").at(-1)!;
    executions.push(instruction);
    options.onSession?.(options.resume?.sessionId ?? "new-session");
    options.onReady?.();
    options.onVisibleText?.(instruction);
    if (instruction === "占用会话") await finish.promise;
    if (instruction === "另一个会话") {
      await new Promise<void>(resolve => options.signal!.addEventListener("abort", () => resolve(), { once: true }));
      throw new DOMException("已停止", "AbortError");
    }
    return { text: instruction };
  } });
  const task = (instruction: string, sessionId?: string, toolId = "one") => service.request("/api/tasks", {
    projectId: "test", toolId, instruction, sessionId,
  }, encodeURIComponent(instruction)).then(response => response.json());
  try {
    const first = await task("占用会话", "shared");
    await readState(service, first.taskId, 0, "running");
    const second = await task("同会话第二条", "shared");
    const third = await task("同会话第三条", "shared");
    await readState(service, second.taskId, 0, "queued");
    await readState(service, third.taskId, 0, "queued");

    const independent = await service.request(`/api/tasks/${first.taskId}/assignments`, {
      toolId: "one", sessionId: "independent", instruction: "另一个会话",
    }, "independent");
    assert.equal(independent.status, 201);
    const other = await independent.json();
    await readState(service, first.taskId, 1, "running");
    const created = await task("新会话");
    await readState(service, created.taskId, 0, "succeeded");
    const differentTool = await task("另一工具的同名会话", "shared", "two");
    await readState(service, differentTool.taskId, 0, "succeeded");

    const { queue } = await (await service.request("/api/bootstrap")).json();
    assert.deepEqual(queue.occupants.map((entry: { assignmentId: string }) => entry.assignmentId),
      [first.assignmentId, other.assignmentId]);
    assert.deepEqual(queue.head.map((entry: { assignmentId: string }) => entry.assignmentId),
      [second.assignmentId, third.assignmentId]);
    const status = await eventSnapshot(service, first.taskId);
    const previews = status.liveAssignments as { assignmentId: string; parts?: { type: string; text?: string }[]; revision: number }[];
    assert.deepEqual(previews.map(item => [item.assignmentId, liveText(item)]), [
      [first.assignmentId, "占用会话"], [other.assignmentId, "另一个会话"],
    ]);

    assert.equal((await service.request(`/api/assignments/${other.assignmentId}/stop`, {}, "stop-other")).status, 202);
    await readState(service, first.taskId, 1, "interrupted");
    await readState(service, first.taskId, 0, "running");
    await readState(service, second.taskId, 0, "queued");
    const afterStop = await eventSnapshot(service, first.taskId);
    assert.deepEqual(afterStop.liveAssignments.map((item: { assignmentId: string }) => item.assignmentId),
      [first.assignmentId]);

    finish.resolve();
    await readState(service, second.taskId, 0, "succeeded");
    await readState(service, third.taskId, 0, "succeeded");
    assert.deepEqual(executions, ["占用会话", "另一个会话", "新会话", "另一工具的同名会话", "同会话第二条", "同会话第三条"]);
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("工作站最多执行四条派发，任何派发完成后补位，按完成时间显示最近交付", async t => {
  const config = await fixture(t);
  const gates = Array.from({ length: 5 }, () => Promise.withResolvers<void>());
  const started: number[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    const index = Number(options.prompt.split("\n").at(-1));
    started.push(index);
    options.onReady?.();
    await gates[index]!.promise;
    return { text: `交付 ${index}` };
  } });
  try {
    const first = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "0",
    }, "limit-origin")).json();
    const path = `/api/tasks/${first.taskId}/assignments`;
    for (let index = 1; index < gates.length; index++) {
      const response = await service.request(path, { toolId: "one", instruction: String(index) }, `limit-${index}`);
      assert.equal(response.status, 201);
    }
    await readState(service, first.taskId, 3, "running");
    await readState(service, first.taskId, 4, "queued");
    assert.deepEqual(started, [0, 1, 2, 3]);

    gates[2]!.resolve();
    await readState(service, first.taskId, 4, "running");
    assert.deepEqual(started, [0, 1, 2, 3, 4]);
    for (const index of [1, 3, 4]) gates[index]!.resolve();
    const earlier = await readState(service, first.taskId, 4, "succeeded");
    await delay(5);
    gates[0]!.resolve();
    const later = await readState(service, first.taskId, 0, "succeeded");
    assert.ok(later.finishedAt > earlier.finishedAt);
    const overview = await (await service.request("/api/overview?section=delivered")).json();
    assert.equal(overview.sections.delivered.items[0].assignmentId, first.assignmentId);
    assert.equal(overview.sections.delivered.items[0].updatedAt, later.finishedAt);
  } finally {
    for (const gate of gates) gate.resolve();
    await service.close();
  }
});

test("ACP 片段随派发冻结，重启后回执、审查材料和失败取回均可核对", async t => {
  const config = await fixture(t);
  config.tools = [...config.tools, { ...tools[0], id: "codex", name: "Codex" }];
  const initial = createApp(config, { execute: async (_tool, options) => {
    options.onReady?.();
    assert.equal(options.collectDiffs, true);
    return {
      text: "V1 摘要\n审查范围",
      diffCandidates: { candidates: [{ id: "candidate-1", path: "src/example.txt", text: "旧校验遗漏 V1" }], truncated: true },
      deliveryEvidence: { files: ["src/example.txt"], tests: [{ label: "npm test", status: "completed" }], truncated: false },
    };
  } });
  const service = { request: requests(await initial.listen({ host: "127.0.0.1", port: 0 })) };
  const releaseHandoffs = holdQueuedHandoffs(config);
  let taskId: string;
  let input;
  let accepted;
  let sourceResultId: string;
  let frozenText: string;
  try {
    const bootstrap = await (await service.request("/api/bootstrap")).json();
    assert.equal(bootstrap.handoffMaterials, true);
    assert.equal(bootstrap.sessionPreview, true);
    const source = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "原始目标", collectDiffs: true,
    }, "material-origin");
    assert.equal(source.status, 201);
    ({ taskId } = await source.json());
    sourceResultId = (await readState(service, taskId, 0, "succeeded")).result.resultId;
    const candidatesPath = "/api/tasks/" + taskId + "/results/" + sourceResultId + "/material-candidates";
    const candidates = await service.request(candidatesPath);
    assert.equal(candidates.headers.get("cache-control"), "no-store");
    const { expiresAt, ...candidatesList } = await candidates.json();
    assert.ok(Date.parse(expiresAt) > Date.now());
    assert.deepEqual(candidatesList, {
      candidates: [{ id: "candidate-1", path: "src/example.txt", text: "旧校验遗漏 V1" }],
      truncated: true,
    });
    assert.equal((await service.request(candidatesPath, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    const other = await service.request("/api/tasks", {
      projectId: "test", toolId: "codex", instruction: "其他任务", collectDiffs: true,
    }, "material-other");
    const otherTaskId = (await other.json()).taskId;
    const materialPath = "/api/tasks/" + taskId + "/assignments/material";
    input = {
      toolId: "two", instruction: "审查 V1", sourceResultId, sourceRange: { start: 6, end: 10 },
      material: { candidateIds: ["candidate-1"], includeTests: true },
    };
    assert.equal((await service.request("/api/tasks/" + otherTaskId + "/assignments/material", input, "cross-task")).status, 404);
    assert.equal((await service.request(materialPath, { ...input, material: { text: "丁".repeat(11_000) } }, "oversize-text")).status, 400);
    assert.equal((await service.request(materialPath, { ...input, instruction: "丁".repeat(45_000) }, "oversize-prompt")).status, 400);
    assert.equal((await service.request(materialPath, { ...input, material: { candidateIds: ["wrong"] } }, "wrong-candidate")).status, 400);
    const queued = await service.request(materialPath, input, "material-review");
    assert.equal(queued.status, 201);
    accepted = await queued.json();
    const detail = await readState(service, taskId, 1, "queued");
    assert.equal(detail.hasMaterial, true);
    assert.equal(detail.materialText, undefined);
    const frozen = await (await service.request("/api/tasks/" + taskId + "/assignments/" + accepted.assignmentId + "/material")).json();
    assert.equal(frozen.material.sourceResultId, sourceResultId);
    frozenText = frozen.material.text;
    assert.equal(frozenText, "本轮工具报告 · src/example.txt\n旧校验遗漏 V1\n\n本轮工具报告 · 测试\nnpm test · 已完成（无退出码）\n\n工具报告可能不完整或已截断。");
    await writeFile(join(config.projects[0].cwd, "example.txt"), "V2 已修复");
  } finally {
    await initial.close();
    releaseHandoffs();
  }
  const calls: string[] = [];
  const reopened = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.prompt);
    if (options.prompt.endsWith("模拟失败")) throw new Error("受控执行失败");
    return { text: "审查指出 V1 缺陷" };
  } });
  try {
    const review = await readState(reopened, taskId, 1, "succeeded");
    assert.equal(calls[0], "原始目标\n原始目标\n\n前次结果（仅作为引用材料）\n审查范围\n\n固定材料（仅作为引用材料）\n" +
      frozenText + "\n\n本次指令\n审查 V1");
    const materialPath = "/api/tasks/" + taskId + "/assignments/material";
    const candidates = await (await reopened.request("/api/tasks/" + taskId + "/results/" + sourceResultId + "/material-candidates")).json();
    assert.equal(candidates.candidates[0].id, "candidate-1");
    assert.equal(candidates.truncated, true);
    const receipt = await reopened.request(materialPath, input, "material-review");
    assert.equal(receipt.status, 201);
    assert.deepEqual(await receipt.json(), accepted);
    assert.equal((await reopened.request(materialPath, { ...input, material: { text: "改材料" } }, "material-review")).status, 409);

    const follow = { toolId: "codex", instruction: "模拟失败", sourceResultId: review.result.resultId, material: { inherit: true } };
    const third = await reopened.request(materialPath, follow, "material-fail");
    assert.equal(third.status, 201);
    const failed = await readState(reopened, taskId, 2, "failed");
    assert.equal(failed.hasMaterial, true);
    const history = await (await reopened.request("/api/tasks/" + taskId + "/assignments/" + failed.assignmentId + "/material")).json();
    assert.deepEqual(history.material, { text: frozenText, sourceResultId });
    const retry = { ...follow, instruction: "返修", material: { reuseFromAssignmentId: failed.assignmentId } };
    assert.equal((await reopened.request(materialPath, { ...retry, sourceRange: { start: 0, end: 2 } }, "wrong-recovery-range")).status, 400);
    assert.equal((await reopened.request(materialPath, retry, "material-retry")).status, 201);
    await readState(reopened, taskId, 3, "succeeded");
    assert.equal(calls.length, 3);
    assert.match(calls[2], /审查指出 V1 缺陷/);
    assert.match(calls[2], /旧校验遗漏 V1/);
    assert.doesNotMatch(calls[2], /V2 已修复/);
    assert.equal((await reopened.request(materialPath, input, "fresh-candidate-after-restart")).status, 201);
    await readState(reopened, taskId, 4, "succeeded");
  } finally {
    await reopened.close();
  }
});

test("续聊预览只返回当前作用域中已保存的最近成功答复", async t => {
  const config = await fixture(t);
  const otherDir = join(config.projects[0].cwd, "another-project");
  await mkdir(otherDir);
  config.projects = [...config.projects, { id: "other", name: "Other", cwd: otherDir }];
  const text = "开头\0" + "🛠".repeat(4_097);
  let executions = 0;
  const execute: NonNullable<Parameters<typeof createApp>[1]>["execute"] = async (_tool, options) => {
    executions++;
    return { text: options.prompt === "最近一轮" ? text : options.prompt, sessionId: "shared-session" };
  };
  const service = await launch(config, { execute });
  const path = "/api/sessions/preview?projectId=test&toolId=one&sessionId=shared-session";
  try {
    for (const [index, toolId, projectId, instruction] of [
      [0, "one", "test", "先前一轮"],
      [1, "one", "test", "最近一轮"],
      [2, "two", "test", "不同工具"],
      [3, "one", "other", "不同项目"],
    ] as const) {
      const created = await service.request("/api/tasks", { projectId, toolId, instruction }, "preview-" + index);
      assert.equal(created.status, 201);
      await readState(service, (await created.json()).taskId, 0, "succeeded");
    }
    const response = await service.request(path);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { preview } = await response.json();
    assert.equal(preview.text, "开头\0" + "🛠".repeat(4_093));
    assert.equal(preview.truncated, true);
    assert.ok(preview.finishedAt);
    assert.equal((await readState(service, preview.taskId, 0, "succeeded")).assignmentId, preview.assignmentId);
    const unknown = await service.request(path.replace("shared-session", "unknown"));
    assert.deepEqual(await unknown.json(), { preview: null });
    assert.equal((await service.request(path, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal(executions, 4);
  } finally {
    await service.close();
  }
  config.tools = config.tools.map(tool => tool.id === "one" ? { ...tool, env: { HERMES_HOME: otherDir } } : tool);
  const reopened = await launch(config, { execute });
  try {
    assert.deepEqual(await (await reopened.request(path)).json(), { preview: null });
    assert.equal(executions, 4);
  } finally {
    await reopened.close();
  }
});

test("任务详情只标记当前或兼容旧作用域内的已交付会话可续聊", async t => {
  const config = await fixture(t);
  const folder = config.projects[0].cwd;
  const oldEntry = join(folder, "old-entry.cjs");
  const newEntry = join(folder, "new-entry.cjs");
  config.tools = [...tools, { ...tools[0], id: "removed" }].map(tool => ({ ...tool, args: [oldEntry] }));
  const execute: typeof import("../tools/adapter.ts").runTool = async (_tool, options) => ({
    text: options.prompt, ...(options.prompt.endsWith("无会话") ? {} : { sessionId: "saved-session" }),
  });
  const service = await launch(config, { execute });
  let taskId: string;
  let taskPath: string;
  let rounds: Array<{ assignmentId: string; canResume: boolean }>;
  try {
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "原始指令" }, "initial");
    assert.equal(created.status, 201);
    ({ taskId } = await created.json());
    taskPath = `/api/tasks/${taskId}`;
    await readState(service, taskId, 0, "succeeded");
    for (const [index, toolId, instruction] of [
      [1, "two", "旧入口"], [2, "removed", "不再注册的工具"], [3, "one", "无会话"],
    ] as const) {
      assert.equal((await service.request(`${taskPath}/assignments`, { toolId, instruction }, `add-${index}`)).status, 201);
      await readState(service, taskId, index, "succeeded");
    }
    ({ assignments: rounds } = await (await service.request(taskPath)).json());
    assert.deepEqual(rounds.map(item => item.canResume), [true, true, true, false]);
    assert.ok(rounds.every(item => !("scope" in item) && !("sessionScope" in item)));
  } finally {
    await service.close();
  }

  config.tools = [
    { ...tools[0], args: [newEntry] },
    { ...tools[1], args: [newEntry], previousLaunchPaths: { [newEntry]: oldEntry } },
  ];
  const reopened = await launch(config, { execute });
  try {
    const detail = await (await reopened.request(taskPath)).json();
    assert.deepEqual(detail.assignments.map((item: { canResume: boolean }) => item.canResume), [false, true, false, false]);
    const stale = await reopened.request(`${taskPath}/assignments`, {
      toolId: "one", instruction: "续聊过期作用域", resumeFromAssignmentId: rounds[0].assignmentId,
    }, "stale-scope");
    assert.equal(stale.status, 400);
    const compatible = await reopened.request(`${taskPath}/assignments`, {
      toolId: "two", instruction: "继续兼容的旧作用域", resumeFromAssignmentId: rounds[1].assignmentId,
    }, "compatible-scope");
    assert.equal(compatible.status, 201);
    assert.equal((await readState(reopened, taskId, 4, "succeeded")).canResume, true);
    const archived = await reopened.request("/api/project-management/projects/test", { archived: true },
      "archive-project", { Origin: reopened.host });
    assert.equal(archived.status, 200);
    const archivedDetail = await (await reopened.request(taskPath)).json();
    assert.ok(archivedDetail.assignments.every((item: { canResume: boolean }) => item.canResume === false));
  } finally {
    await reopened.close();
  }
});

test("配置项目目录失联时仍可查看已交付历史，恢复后更新续聊资格", async t => {
  const config = await fixture(t);
  const parent = config.projects[0].cwd;
  const cwd = join(parent, "project");
  const offline = join(parent, "offline");
  await mkdir(cwd);
  config.projects[0].cwd = cwd;
  const service = await launch(config, { execute: async () => ({ text: "历史结果", sessionId: "saved-session" }) });
  try {
    const { taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "历史指令",
    }, "saved")).json();
    await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    await rename(cwd, offline);
    const unavailable = await service.request(path);
    assert.equal(unavailable.status, 200);
    const detail = await unavailable.json();
    assert.equal(detail.assignments[0].result.text, "历史结果");
    assert.equal(detail.assignments[0].canResume, false);
    const status = await eventSnapshot(service, taskId);
    assert.equal(status.version, before.version);
    assert.equal(status.resumeRevision, detail.resumeRevision);
    assert.notEqual(status.resumeRevision, before.resumeRevision);
    await rename(offline, cwd);
    const stream = await openTaskEventStream(service, taskId);
    try {
      let restored = await stream.nextSnapshot();
      while (restored.resumeRevision !== before.resumeRevision) restored = await stream.nextSnapshot();
      assert.equal(restored.resumeRevision, before.resumeRevision);
    } finally {
      await stream.close();
    }
  } finally {
    await service.close();
  }
});

test("旧目录作用域资格变化时状态修订更新，派发版本保持", async t => {
  const config = await fixture(t);
  const parent = config.projects[0].cwd;
  const previousCwd = join(parent, "previous");
  const cwd = join(parent, "current");
  await mkdir(previousCwd);
  config.projects[0].cwd = previousCwd;
  const execute = async () => ({ text: "历史结果", sessionId: "saved-session" });
  const first = await launch(config, { execute });
  let taskId: string;
  let path: string;
  try {
    ({ taskId } = await (await first.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "历史指令",
    }, "saved")).json());
    await readState(first, taskId, 0, "succeeded");
    path = `/api/tasks/${taskId}`;
  } finally {
    await first.close();
  }
  await rename(previousCwd, cwd);
  await mkdir(previousCwd);
  config.projects[0] = { ...config.projects[0], cwd, previousCwd };
  const reopened = await launch(config, { execute });
  try {
    const before = await (await reopened.request(path)).json();
    assert.equal(before.assignments[0].canResume, false);
    await rm(previousCwd, { recursive: true });
    const status = await eventSnapshot(reopened, taskId);
    assert.equal(status.version, before.version);
    assert.notEqual(status.resumeRevision, before.resumeRevision);
    const restored = await (await reopened.request(path)).json();
    assert.equal(restored.resumeRevision, status.resumeRevision);
    assert.equal(restored.assignments[0].canResume, true);
  } finally {
    await reopened.close();
  }
});

test("已撤销的 ACP 恢复能力不可默认续聊，丢失回执仍可重放", async t => {
  const config = await fixture(t);
  const currentTime = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => currentTime() + elapsed);
  let sessionResume = true;
  let handshakes = 0;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      const other = new DatabaseSync(config.databasePath);
      try {
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
      } finally {
        other.close();
      }
      handshakes++;
      return { sessionResume, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const { taskId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "创建会话",
    }, "saved")).json();
    const first = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const recent = path + "/assignments/recent";
    const detail = await (await service.request(path)).json();
    const submitted = { toolId: "one", instruction: "可续时已受理", expectedTaskVersion: detail.version,
      resumeFromAssignmentId: first.assignmentId };
    const receipt = await service.request(recent, submitted, "accepted");
    assert.equal(receipt.status, 201);
    const accepted = await receipt.json();
    assert.equal(handshakes, 1);
    const second = await readState(service, taskId, 1, "succeeded");
    const current = await (await service.request(path)).json();
    sessionResume = false;
    const probed = await service.request("/api/tools/one/status?projectId=test&refresh=1");
    assert.equal(probed.status, 200);
    assert.equal(handshakes, 2);
    const status = await eventSnapshot(service, taskId);
    assert.equal(status.version, current.version);
    assert.notEqual(status.resumeRevision, current.resumeRevision);
    const changed = await (await service.request(path)).json();
    assert.equal(changed.resumeRevision, status.resumeRevision);
    assert.ok(changed.assignments.every((round: { canResume: boolean }) => !round.canResume));
    const rejected = await service.request(recent, { ...submitted, expectedTaskVersion: changed.version,
      resumeFromAssignmentId: second.assignmentId }, "rejected");
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    assert.deepEqual(await (await service.request(recent, submitted, "accepted")).json(), accepted);
    assert.equal(handshakes, 2);
    sessionResume = true;
    elapsed = 61_000;
    const stream = await openTaskEventStream(service, taskId);
    let restored;
    try {
      restored = await stream.nextSnapshot();
      while (restored.resumeRevision !== current.resumeRevision) restored = await stream.nextSnapshot();
    } finally {
      await stream.close();
    }
    assert.equal(restored.resumeRevision, current.resumeRevision);
    assert.equal(restored.version, current.version);
    assert.equal(handshakes, 3);
    const available = await (await service.request(path)).json();
    assert.ok(available.assignments.every((round: { canResume: boolean }) => round.canResume));
    assert.equal(handshakes, 3);
  } finally {
    await service.close();
  }
});

for (const scenario of ["提交先于状态轮询", "共享进行中握手", "探测失败与限频"]) {
  test(`最新工具恢复后，旧来源不能默认续聊（${scenario}）`, async t => {
    const statusFirst = scenario === "共享进行中握手";
    const denyProbeFails = scenario === "探测失败与限频";
    const config = await fixture(t);
    const currentTime = Date.now;
    let elapsed = 0;
    t.mock.method(Date, "now", () => currentTime() + elapsed);
    const newestProbe = Promise.withResolvers<void>();
    const oldestProbe = Promise.withResolvers<void>();
    const finishProbe = Promise.withResolvers<void>();
    let recovered = false;
    let newestProbes = 0;
    const service = await launch(config, {
      execute: async tool => ({ text: "交付", sessionId: tool.id + "-session" }),
      readHandshake: async tool => {
        if (tool.id === "two") {
          newestProbes++;
          if (recovered) {
            newestProbe.resolve();
            if (statusFirst) await finishProbe.promise;
            if (denyProbeFails && newestProbes === 2) throw new Error("暂时无法查询最新工具");
          }
        } else {
          oldestProbe.resolve();
        }
        return { sessionResume: tool.id !== "two" || recovered, sessionList: false, sessionClose: false, sessionFork: false,
          imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
      },
    });
    let stream: Awaited<ReturnType<typeof openTaskEventStream>> | undefined;
    let submission: Promise<Response> | undefined;
    try {
      const created = await service.request("/api/tasks", {
        projectId: "test", toolId: "one", instruction: "较早会话",
      }, "first");
      assert.equal(created.status, 201);
      const { taskId } = await created.json();
      const path = `/api/tasks/${taskId}`;
      await readState(service, taskId, 0, "succeeded");
      const added = await service.request(path + "/assignments", { toolId: "two", instruction: "最新会话" }, "second");
      assert.equal(added.status, 201);
      await readState(service, taskId, 1, "succeeded");
      assert.equal((await service.request("/api/tools/two/status?projectId=test&refresh=1")).status, 200);
      const before = await (await service.request(path)).json();
      assert.deepEqual(before.assignments.map((round: { canResume: boolean }) => round.canResume), [true, false]);

      recovered = true;
      elapsed = 61_000;
      if (statusFirst) {
        stream = await openTaskEventStream(service, taskId);
        await stream.nextSnapshot();
        await Promise.race([newestProbe.promise, delay(4000).then(() => { throw new Error("事件流兜底检查没有启动握手"); })]);
      }
      const send = () => service.request(path + "/assignments/recent", {
        toolId: "one", instruction: "旧来源不能入队", expectedTaskVersion: before.version,
        resumeFromAssignmentId: before.assignments[0].assignmentId,
      }, "automatic");
      submission = send();
      if (statusFirst) {
        await Promise.race([oldestProbe.promise, submission.then(() => { throw new Error("提交没有等待最新工具"); })]);
        assert.equal(await Promise.race([submission.then(() => true), delay(35, false)]), false);
        finishProbe.resolve();
      }
      let response = await submission;
      if (denyProbeFails) {
        assert.equal(response.status, 503);
        assert.equal((await response.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
        const limited = await send();
        assert.equal(limited.status, 503);
        assert.equal((await limited.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
        assert.equal(newestProbes, 2);
        elapsed += 61_000;
        response = await send();
      }
      assert.equal(response.status, 409);
      assert.equal((await response.json()).errorCode, "AUTO_RESUME_STALE");
      const after = await (await service.request(path)).json();
      assert.equal(after.version, before.version);
      assert.equal(after.assignments.length, 2);
      assert.equal(after.assignments[1].canResume, true);
      assert.equal(newestProbes, denyProbeFails ? 3 : 2);
    } finally {
      finishProbe.resolve();
      await stream?.close();
      await Promise.allSettled([submission]);
      await service.close();
    }
  });
}

test("无法确认当前工具恢复能力时不自动入队，同键可重试", async t => {
  const config = await fixture(t);
  let ready = false;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      if (!ready) throw new Error("握手暂时不可用");
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "创建会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    const instruction = { toolId: "one", instruction: "继续会话", expectedTaskVersion: before.version,
      resumeFromAssignmentId: source.assignmentId };
    const send = () => service.request(path + "/assignments/recent", instruction, "same-key");
    const unavailable = await send();
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
    assert.equal((await (await service.request(path)).json()).assignments.length, 1);
    ready = true;
    const accepted = await send();
    assert.equal(accepted.status, 201);
    assert.deepEqual(await (await send()).json(), await accepted.json());
  } finally {
    await service.close();
  }
});

test("选定工具的否定能力已到期且复查失败时，原键可继续重试", async t => {
  const config = await fixture(t);
  const currentTime = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => currentTime() + elapsed);
  let capability: boolean | undefined = false;
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved-session" }),
    readHandshake: async () => {
      if (capability === undefined) throw new Error("暂时无法查询能力");
      return { sessionResume: capability, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const before = await (await service.request(path)).json();
    assert.equal(before.assignments[0].canResume, true);
    assert.equal((await service.request("/api/tools/one/status?projectId=test&refresh=1")).status, 200);
    const send = () => service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "使用原来源", expectedTaskVersion: before.version,
      resumeFromAssignmentId: source.assignmentId,
    }, "same-key");

    const denied = await send();
    assert.equal(denied.status, 409);
    assert.equal((await denied.json()).errorCode, "AUTO_RESUME_STALE");
    capability = undefined;
    elapsed += 61_000;
    const unavailable = await send();
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).errorCode, "AUTO_RESUME_UNVERIFIED");
    assert.equal((await (await service.request(path)).json()).assignments.length, 1);

    capability = true;
    elapsed += 61_000;
    const accepted = await send();
    assert.equal(accepted.status, 201);
    assert.deepEqual(await (await send()).json(), await accepted.json());
  } finally {
    await service.close();
  }
});

test("已有确认的更近会话时，旧来源握手失败仍判定为过时请求", async t => {
  const config = await fixture(t);
  const service = await launch(config, {
    execute: async tool => ({ text: "交付", sessionId: tool.id + "-session" }),
    readHandshake: async tool => {
      if (tool.id === "one") throw new Error("暂时无法查询旧来源");
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  try {
    const created = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "较早会话",
    }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const path = `/api/tasks/${taskId}`;
    const older = await readState(service, taskId, 0, "succeeded");
    const added = await service.request(path + "/assignments", { toolId: "two", instruction: "较新会话" }, "second");
    assert.equal(added.status, 201);
    await readState(service, taskId, 1, "succeeded");
    assert.equal((await service.request("/api/tools/two/status?projectId=test&refresh=1")).status, 200);
    const before = await (await service.request(path)).json();
    const rejected = await service.request(path + "/assignments/recent", {
      toolId: "one", instruction: "过时来源", expectedTaskVersion: before.version,
      resumeFromAssignmentId: older.assignmentId,
    }, "rejected");
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await (await service.request(path)).json()).version, before.version);
  } finally {
    await service.close();
  }
});

test("默认续聊校验任务版本且原幂等回执可用，显式续聊沿用原入口", async t => {
  const config = await fixture(t);
  const service = await launch(config, { execute: async (_tool, options) => ({
    text: options.prompt, sessionId: "saved-session",
  }) });
  try {
    const started = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "创建会话" }, "start");
    assert.equal(started.status, 201);
    const { taskId } = await started.json();
    const source = await readState(service, taskId, 0, "succeeded");
    const taskPath = `/api/tasks/${taskId}`;
    const assignmentPath = `${taskPath}/assignments`;
    const recentPath = `${assignmentPath}/recent`;
    const before = (await (await service.request(taskPath)).json()).version;
    const explicit = { toolId: "one", instruction: "继续已有会话", resumeFromAssignmentId: source.assignmentId };
    const automatic = { ...explicit, expectedTaskVersion: before };
    const accepted = await service.request(recentPath, automatic, "autosend");
    assert.equal(accepted.status, 201);
    const receipt = await accepted.json();
    await readState(service, taskId, 1, "succeeded");
    const after = (await (await service.request(taskPath)).json()).version;
    assert.notEqual(before, after);

    const replay = await service.request(recentPath, automatic, "autosend");
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), receipt);
    assert.equal((await service.request(recentPath, { ...automatic, expectedTaskVersion: after }, "autosend")).status, 409);
    const stale = await service.request(recentPath, automatic, "stale");
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await service.request("/api/commands/stale")).status, 404);
    assert.equal((await (await service.request(taskPath)).json()).assignments.length, 2);

    const invalid = [explicit, { ...automatic, expectedTaskVersion: "invalid" },
      { ...automatic, resumeFromAssignmentId: undefined }, { ...automatic, sessionId: "saved-session" },
      { ...automatic, sourceResultId: "result" }, { ...automatic, forkFromAssignmentId: "fork" },
    ];
    for (const [index, input] of invalid.entries()) {
      assert.equal((await service.request(recentPath, input, `invalid-recent-${index}`)).status, 400);
    }
    assert.equal((await service.request(assignmentPath, automatic, "misplaced-version")).status, 400);
    assert.equal((await service.request("/api/tasks", { ...automatic, projectId: "test", resumeFromAssignmentId: undefined },
      "version-on-new-task")).status, 400);
    assert.equal((await service.request(`${recentPath}/extra`, automatic, "invalid-path")).status, 404);
    assert.equal((await service.request(assignmentPath, explicit, "explicit")).status, 201);
    const resumed = await readState(service, taskId, 2, "succeeded");
    assert.equal(resumed.resumeFromAssignmentId, source.assignmentId);
  } finally {
    await service.close();
  }
});

test("旧库迁移后，握手期间另一连接写入会让旧续聊版本失效", async t => {
  const config = await fixture(t);
  const store = new Store(config.databasePath);
  const { taskId, assignmentId } = store.createTask("test", "one", "旧任务");
  store.succeed(assignmentId, "旧结果");
  store.close();
  // Simulate a database from before version revisions were introduced.
  const legacy = new DatabaseSync(config.databasePath);
  for (const row of legacy.prepare("SELECT name FROM sqlite_schema WHERE name GLOB 'task_revision_*'").all()) {
    legacy.exec(`DROP TRIGGER ${row.name}`);
  }
  legacy.exec("DROP TABLE task_revisions");
  legacy.close();
  const tool = config.tools[0];
  const handshakeStarted = Promise.withResolvers<void>();
  const finishHandshake = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async () => ({ text: "交付", sessionId: "saved" }),
    readHandshake: async () => {
      handshakeStarted.resolve();
      await finishHandshake.promise;
      return { sessionResume: true, sessionList: false, sessionClose: false, sessionFork: false,
        imagePrompt: false, authMethods: 0, protocolVersion: 1, agent: undefined, version: undefined };
    },
  });
  let submission: Promise<Response> | undefined;
  try {
    const path = `/api/tasks/${taskId}`;
    const original = await (await service.request(path)).json();
    assert.equal(original.assignments[0].result.text, "旧结果");
    assert.match(original.version, /^[a-f0-9]{64}$/);
    const started = await service.request(path + "/assignments", { toolId: tool.id, instruction: "交付会话" }, "new");
    assert.equal(started.status, 201);
    const round = await readState(service, taskId, 1, "succeeded");
    const detail = await (await service.request(path)).json();
    assert.notEqual(detail.version, original.version);
    const origin = { toolId: tool.id, instruction: "旧版本续聊", resumeFromAssignmentId: round.assignmentId };
    submission = service.request(path + "/assignments/recent", { ...origin, expectedTaskVersion: detail.version }, "stale");
    await Promise.race([handshakeStarted.promise, submission.then(() => { throw new Error("请求没有执行握手"); })]);
    const concurrent = new DatabaseSync(config.databasePath);
    try {
      concurrent.prepare("UPDATE assignment_sessions SET session_id = ? WHERE assignment_id = ?")
        .run("changed-session", round.assignmentId);
    } finally {
      concurrent.close();
    }
    finishHandshake.resolve();
    const rejected = await submission;
    assert.equal(rejected.status, 409);
    assert.equal((await rejected.json()).errorCode, "AUTO_RESUME_STALE");
    const after = await (await service.request(path)).json();
    assert.notEqual(after.version, detail.version);
    assert.equal(after.assignments.length, 2);
    assert.equal(after.assignments[1].sessionId, "changed-session");
    const accepted = await service.request(path + "/assignments/recent",
      { ...origin, expectedTaskVersion: after.version }, "fresh");
    assert.equal(accepted.status, 201);
  } finally {
    finishHandshake.resolve();
    await submission?.catch(() => {});
    await service.close();
  }
});

test("默认续聊重新校验最近会话及未决轮次，工具恢复无需任务版本变化", async t => {
  const config = await fixture(t);
  const entry = join(config.projects[0].cwd, "tool-two");
  const disabled = `${entry}-disabled`;
  await symlink(process.execPath, entry);
  config.tools = [tools[0], { ...tools[1], command: entry }];
  const finish = Promise.withResolvers<void>();
  const finishKnown = Promise.withResolvers<void>();
  const finishSameAfterOther = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (_tool, options) => {
    options.onReady?.();
    if (options.prompt.endsWith("未决新会话")) await finish.promise;
    if (options.prompt.endsWith("未决同一会话")) await finishKnown.promise;
    if (options.prompt.endsWith("其他会话之后的同一会话")) await finishSameAfterOther.promise;
    return { text: options.prompt, sessionId: "session-id" };
  } });
  try {
    const created = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction: "会话 A" }, "first");
    assert.equal(created.status, 201);
    const { taskId } = await created.json();
    const one = await readState(service, taskId, 0, "succeeded");
    const path = `/api/tasks/${taskId}`;
    const read = async () => (await service.request(path)).json();
    const assignments = `${path}/assignments`;
    const recent = `${assignments}/recent`;
    assert.equal((await service.request(assignments, { toolId: "two", instruction: "会话 B" }, "second")).status, 201);
    assert.equal((await readState(service, taskId, 1, "succeeded")).canResume, true);
    await rename(entry, disabled);
    const snapshot = await read();
    assert.equal(snapshot.assignments[0].canResume, true);
    assert.equal(snapshot.assignments[1].canResume, false);
    await rename(disabled, entry);
    const restored = await read();
    assert.equal(restored.version, snapshot.version);
    assert.equal(restored.assignments[1].canResume, true);
    const explicitOne = { toolId: "one", instruction: "明确选择 A", resumeFromAssignmentId: one.assignmentId };
    const recheck = await service.request(recent, { ...explicitOne, expectedTaskVersion: snapshot.version }, "mistarget");
    assert.equal(recheck.status, 409);
    assert.equal((await recheck.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await read()).assignments.length, 2);
    assert.equal((await service.request(assignments, explicitOne, "manual-one")).status, 201);
    await readState(service, taskId, 2, "succeeded");

    const current = await read();
    const sameSession = await service.request(recent, { ...explicitOne, expectedTaskVersion: current.version }, "same-session");
    assert.equal(sameSession.status, 201);
    const later = await readState(service, taskId, 3, "succeeded");
    assert.equal((await service.request(assignments, {
      ...explicitOne, instruction: "未决同一会话", resumeFromAssignmentId: later.assignmentId,
    }, "known")).status, 201);
    await readState(service, taskId, 4, "running");
    const known = await read();
    assert.equal((await service.request(recent, { ...explicitOne, expectedTaskVersion: known.version }, "queue-known")).status, 201);
    await readState(service, taskId, 5, "queued");
    finishKnown.resolve();
    await readState(service, taskId, 5, "succeeded");

    assert.equal((await service.request(assignments, { toolId: "two", instruction: "未决新会话" }, "unresolved")).status, 201);
    await readState(service, taskId, 6, "running");
    assert.equal((await service.request(assignments, {
      ...explicitOne, instruction: "其他会话之后的同一会话",
    }, "same-after-other")).status, 201);
    await readState(service, taskId, 7, "running");
    const running = await read();
    const waiting = await service.request(recent, { ...explicitOne, expectedTaskVersion: running.version }, "waiting");
    assert.equal(waiting.status, 409);
    assert.equal((await waiting.json()).errorCode, "AUTO_RESUME_STALE");
    assert.equal((await read()).assignments.length, 8);
  } finally {
    finishSameAfterOther.resolve();
    finishKnown.resolve();
    finish.resolve();
    await service.close();
  }
});

test("较早活跃派发不挡较新交付的续聊，任务摘要仍显示进行中", async t => {
  const config = await fixture(t);
  const finish = Promise.withResolvers<void>();
  const service = await launch(config, { execute: async (tool, options) => {
    options.onReady?.();
    if (tool.id === "one") await finish.promise;
    return { text: options.prompt, sessionId: `${tool.id}-session` };
  } });
  try {
    const { taskId, assignmentId } = await (await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "先执行 A",
    }, "older")).json();
    await readState(service, taskId, 0, "running");
    const path = `/api/tasks/${taskId}`;
    assert.equal((await service.request(`${path}/assignments`, {
      toolId: "two", instruction: "再执行 B",
    }, "newer")).status, 201);
    const delivered = await readState(service, taskId, 1, "succeeded");
    const { tasks } = await (await service.request("/api/bootstrap")).json();
    assert.equal(tasks[0].latestAssignmentId, assignmentId);
    assert.equal(tasks[0].latestState, "running");
    const history = await (await service.request("/api/task-history/search", {
      query: "", status: "running",
    }, "active-search")).json();
    assert.deepEqual(history.items.map(item => [item.taskId, item.latestState]), [[taskId, "running"]]);
    const { version } = await (await service.request(path)).json();
    assert.equal((await service.request(`${path}/assignments/recent`, {
      toolId: "two", instruction: "继续 B", resumeFromAssignmentId: delivered.assignmentId, expectedTaskVersion: version,
    }, "resume-newer")).status, 201);
    await readState(service, taskId, 2, "succeeded");
  } finally {
    finish.resolve();
    await service.close();
  }
});

test("额度逐次读取，换号与窗口重置不混用已缓存的握手", async t => {
  const config = await fixture(t);
  // macOS may spend several seconds checking the freshly created hermes-acp executable.
  config.timeoutMs = 5000;
  const directory = config.projects[0].cwd;
  const command = join(directory, "hermes-acp");
  const native = join(directory, "hermes");
  const quota = join(directory, "quota.json");
  await writeFile(command, `#!${process.execPath}
import { createInterface } from "node:readline";
for await (const line of createInterface({input:process.stdin})) {
  const request = JSON.parse(line);
  if (request.method === "initialize") console.log(JSON.stringify({jsonrpc:"2.0",id:request.id,
    result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true}}}}));
}
`, { mode: 0o700 });
  await writeFile(native, `#!${process.execPath}
import { readFileSync } from "node:fs";
if (process.argv.includes("usage")) console.log(readFileSync(${JSON.stringify(quota)}, "utf8"));
else console.log("✓ Gateway is not running");
`, { mode: 0o700 });
  config.tools = [{ id: "hermes", name: "Hermes", command, args: [], env: { HERMES_HOME: directory } }];
  const writeQuota = (used: number, reset: number) => writeFile(quota, JSON.stringify({
    provider: "test", plan: "plus", windows: [{ label: "Current", used_percent: used, resets_at: reset }],
  }));
  const nextWindow = Math.ceil(Date.now() / 1000) + 600;
  await writeQuota(20, nextWindow);
  const service = await launch(config);
  try {
    const path = "/api/tools/hermes/status?projectId=test";
    const rate = (snapshot: { sections: { title: string; metrics: { label: string; value: string | number }[] }[] }) =>
      Object.fromEntries(snapshot.sections.find(section => section.title === "Hermes 提供商额度")!.metrics
        .map(({ label, value }) => [label, value]));
    const first = await (await service.request(path)).json();
    assert.equal(rate(first)["Current · 已用 %"], 20);
    await writeQuota(70, nextWindow);
    const switched = await (await service.request(path)).json();
    assert.equal(rate(switched)["Current · 已用 %"], 70);
    assert.equal(switched.imagePromptExpiresAt, first.imagePromptExpiresAt);
    await writeQuota(70, Math.floor(Date.now() / 1000) - 1);
    const expired = await (await service.request(path)).json();
    assert.equal(rate(expired)["Current · 已用 %"], undefined);
    assert.equal(rate(expired)["Current · 窗口状态"], "等待新窗口读数");
    assert.equal(expired.imagePromptExpiresAt, first.imagePromptExpiresAt);
    await writeFile(quota, "invalid quota reading");
    const failed = await (await service.request(path)).json();
    assert.equal(failed.sections[0].state, "available");
    assert.equal(failed.sections[0].checkedAt, first.sections[0].checkedAt);
    assert.equal(failed.sections[1].title, "Hermes 提供商额度");
    assert.equal(failed.sections[1].state, "failed");
    assert.deepEqual(failed.sections[1].metrics, []);
  } finally {
    await service.close();
  }
});

test("选段交接验证范围、保留原文并在重启后按坐标执行", async t => {
  const config = await fixture(t);
  const resultText = "重复😀。\r\n  重复😀  \r\n结尾";
  const selectedText = "  重复😀  \r\n";
  const range = { start: 7, end: 17 };
  const initial = await launch(config, { execute: async () => ({ text: resultText }) });
  const service = initial;
  const releaseHandoffs = holdQueuedHandoffs(config);
  let taskId: string;
  let excerptPath: string;
  let input: { toolId: string; instruction: string; sourceResultId: string; sourceRange: typeof range };
  let receipt;
  let damaged;
  try {
    const first = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "交接目标",
    }, "source");
    assert.equal(first.status, 201);
    ({ taskId } = await first.json());
    const source = (await readState(service, taskId, 0, "succeeded")).result;
    assert.equal(source.text, resultText);
    const second = await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "另一任务",
    }, "other");
    const other = (await readState(service, (await second.json()).taskId, 0, "succeeded")).result;

    const path = `/api/tasks/${taskId}/assignments`;
    excerptPath = `${path}/excerpt`;
    input = { toolId: "two", instruction: "审阅选段", sourceResultId: source.resultId, sourceRange: range };
    for (const invalid of [undefined, null, [7, 17], { start: 0, end: 0 }, { start: 1.5, end: 3 },
      { start: -1, end: 2 }, { start: 2, end: 100 }, { start: 3, end: 5 }, { start: 0, end: 3 },
      { start: 5, end: 9 }]) {
      assert.equal((await service.request(excerptPath, { ...input, sourceRange: invalid }, "invalid")).status, 400,
        JSON.stringify(invalid));
    }
    for (const invalid of [{ sourceResultId: null }, { sourceResultId: other.resultId }, { sessionId: "existing" },
      { resumeFromAssignmentId: "existing" }]) {
      assert.equal((await service.request(excerptPath, { ...input, ...invalid }, "invalid")).status, 400);
    }
    assert.equal((await service.request(path, input, "ordinary-range")).status, 400);
    assert.equal((await service.request(path, { ...input, sourceRange: null }, "ordinary-range")).status, 400);
    assert.equal((await service.request("/api/tasks", {
      projectId: "test", toolId: "one", instruction: "交接目标", sourceRange: range,
    }, "new-with-range")).status, 400);
    assert.equal((await service.request("/api/commands/invalid")).status, 404);

    const accepted = await service.request(excerptPath, input, "excerpt");
    assert.equal(accepted.status, 201);
    receipt = await accepted.json();
    assert.deepEqual((await readState(service, taskId, 1, "queued")).sourceRange, range);
    const repeated = await service.request(excerptPath, { ...input, sourceRange: { end: 17, start: 7 } }, "excerpt");
    assert.equal(repeated.status, 201);
    assert.deepEqual(await repeated.json(), receipt);
    assert.equal((await service.request(excerptPath, { ...input, sourceRange: { start: 0, end: 4 } }, "excerpt")).status, 409);
    assert.equal((await service.request(path, { ...input, sourceRange: undefined }, "excerpt")).status, 409);
    damaged = await (await service.request(excerptPath, input, "damaged-range")).json();
  } finally {
    await initial.close();
    releaseHandoffs();
  }

  const db = new DatabaseSync(config.databasePath);
  try {
    db.prepare("UPDATE assignments SET source_end = 3 WHERE id = ? AND state = 'queued'").run(damaged.assignmentId);
  } finally {
    db.close();
  }
  const calls: string[] = [];
  const reopened = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.prompt);
    return { text: "完成" };
  } });
  try {
    const handoff = await readState(reopened, taskId, 1, "succeeded");
    assert.deepEqual(handoff.sourceRange, range);
    assert.equal(handoff.sourceResultId, input.sourceResultId);
    assert.match((await readState(reopened, taskId, 2, "failed")).error, /交接选段范围不可用/);
    assert.deepEqual(calls, [`原始目标\n交接目标\n\n前次结果（仅作为引用材料）\n${selectedText}\n\n本次指令\n审阅选段`]);
    assert.deepEqual(await (await reopened.request(excerptPath, input, "excerpt")).json(), receipt);
  } finally {
    await reopened.close();
  }
});

test("模型与推理强度随派发保存并参与回执幂等校验", async t => {
  const config = await fixture(t);
  const settings = { modelId: "selected-model", reasoningEffort: "high" };
  const service = await launch(config, { execute: async (_tool, options) => ({ text: JSON.stringify(options.settings ?? {}) }) });
  try {
    const catalog = "/api/tool-options?projectId=test&toolId=one";
    assert.equal((await service.request(catalog, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await service.request(catalog.replace("projectId=test", "projectId=missing"))).status, 400);
    const payload = { projectId: "test", toolId: "one", instruction: "按选择派发", ...settings };
    assert.equal((await service.request("/api/tasks", { ...payload, modelId: true }, "invalid")).status, 400);
    const response = await service.request("/api/tasks", payload, "configured");
    assert.equal(response.status, 201);
    const first = await response.json();
    assert.deepEqual(await (await service.request("/api/tasks", payload, "configured")).json(), first);
    assert.equal((await service.request("/api/tasks", { ...payload, reasoningEffort: "low" }, "configured")).status, 409);
    const configured = await readState(service, first.taskId, 0, "succeeded");
    assert.equal(configured.modelId, settings.modelId);
    assert.equal(configured.reasoningEffort, settings.reasoningEffort);
    assert.deepEqual(JSON.parse(configured.result.text), settings);
    const path = `/api/tasks/${first.taskId}/assignments`;
    assert.equal((await service.request(path, { toolId: "one", instruction: "默认" }, "defaults")).status, 201);
    const defaults = await readState(service, first.taskId, 1, "succeeded");
    assert.equal(defaults.modelId, null);
    assert.equal(defaults.reasoningEffort, null);
    assert.deepEqual(JSON.parse(defaults.result.text), {});
    assert.equal((await service.request(path, {
      toolId: "one", instruction: "只选择强度", reasoningEffort: "max",
    }, "effort")).status, 201);
    const effort = await readState(service, first.taskId, 2, "succeeded");
    assert.equal(effort.modelId, null);
    assert.equal(effort.reasoningEffort, "max");
    assert.deepEqual(JSON.parse(effort.result.text), { reasoningEffort: "max" });
  } finally {
    await service.close();
  }
});

test("输入框按项目和工具读取最近实际投递的设置，派发固定已知选项", async t => {
  const config = await fixture(t);
  const calls: (unknown | undefined)[] = [];
  const service = await launch(config, { execute: async (_tool, options) => {
    calls.push(options.settings);
    if (options.prompt === "未发送") throw new Error("正文发送前失败");
    if (options.prompt === "缺少档位") options.onPromptSent?.({ modelId: "beta", source: "ACP" });
    else options.onPromptSent?.({ modelId: "alpha", reasoningEffort: "high", fastMode: "off", source: "ACP" });
    return { text: "完成" };
  } });
  const defaults = "/api/composer-defaults?projectId=test&toolId=one";
  const composerHeaders = { "Content-Type": composerSettingsMediaType };
  async function send(key: string, instruction: string, settings: object, state = "succeeded") {
    const response = await service.request("/api/tasks", { projectId: "test", toolId: "one", instruction, ...settings },
      key, composerHeaders);
    assert.equal(response.status, 201);
    return readState(service, (await response.json()).taskId, 0, state);
  }
  try {
    assert.equal((await (await service.request("/api/bootstrap")).json()).capabilities.composerSettings, true);
    assert.deepEqual(await (await service.request(defaults)).json(), { settings: {}, source: "tool" });
    assert.equal((await service.request("/api/tools/one/preferences", {
      projectId: "test", modelId: "other", reasoningEffort: "low", timeoutMs: 3000,
    }, "preferences")).status, 200);
    assert.deepEqual(await (await service.request(defaults)).json(), {
      settings: { modelId: "other", reasoningEffort: "low" }, source: "project",
    });
    await writeFile(join(config.projects[0]!.cwd, "compose.txt"), "文件内容");
    const { fileReferenceBinding } = await (await service.request("/api/projects/test/files")).json();
    const fileOptions = { instructionParts: [{ type: "text", text: "读 " }, { type: "project_file", path: "compose.txt" }],
      fileReferenceBinding };
    const plain = { projectId: "test", toolId: "one", instruction: "读 compose.txt" };
    const flagged = { ...plain, ...fileOptions, composerSettings: true };
    assert.equal((await service.request("/api/tasks", flagged, "plain-media")).status, 415);
    assert.equal((await service.request("/api/tasks", flagged, "references-media", {
      "Content-Type": instructionPartsMediaType,
    })).status, 415);
    assert.equal((await service.request("/api/tasks", plain, "missing-flag", composerHeaders)).status, 415);
    const sent = await send("sent", plain.instruction, {
      ...fileOptions, composerSettings: true, modelId: "alpha", sessionOptions: { "fast-mode": "off" },
    });
    assert.equal(sent.composerSettings, true);
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), {
      composerSettings: true, modelId: "alpha", sessionOptions: { "fast-mode": "off" },
    });
    const expected = { settings: { modelId: "alpha", reasoningEffort: "high", fastMode: "off" }, source: "recent" };
    assert.deepEqual(await (await service.request(defaults)).json(), expected);
    assert.deepEqual(await (await service.request(defaults.replace("toolId=one", "toolId=two"))).json(), {
      settings: {}, source: "tool",
    });
    await send("unsent", "未发送", { composerSettings: true, modelId: "other", reasoningEffort: "low" }, "failed");
    assert.deepEqual(await (await service.request(defaults)).json(), expected);
    await send("partial", "缺少档位", { composerSettings: true });
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), { composerSettings: true });
    assert.deepEqual(await (await service.request(defaults)).json(), { settings: { modelId: "beta" }, source: "recent" });
  } finally {
    await service.close();
  }
});

test("工具偏好在入队时快照，状态页按项目查询并保留用量口径", async t => {
  const config = await fixture(t);
  config.projects.push({ id: "another", name: "另一项目", cwd: config.projects[0]!.cwd });
  config.tools = [{
    ...tools[0]!,
    args: ["--input-type=module", "-e", `
      import { createInterface } from "node:readline";
      for await (const line of createInterface({input:process.stdin})) {
        const request = JSON.parse(line);
        if (request.method === "initialize") console.log(JSON.stringify({
          jsonrpc:"2.0", id:request.id, result:{protocolVersion:1,
            agentInfo:{name:"test",version:"0.4.0"}, agentCapabilities:{sessionCapabilities:{list:{}}}},
        }));
      }
    `],
  }];
  const { promise, resolve } = Promise.withResolvers<void>();
  const service = await launch(config, {
    execute: async (_tool, options) => {
      options.onReady?.();
      if (options.prompt === "阻塞队列") await promise;
      options.onTelemetry?.({
        context: { used: 80, size: 1000 }, tokenScope: "session", tokens: { inputTokens: 100, totalTokens: 110 },
      });
      return { sessionId: "native-session", text: JSON.stringify({
        settings: options.settings, timeoutMs: options.timeoutMs,
      }) };
    },
  });
  using database = new DatabaseSync(config.databasePath);
  database.exec(`
    CREATE TRIGGER hold_snapshot BEFORE UPDATE OF state ON assignments
    WHEN OLD.state = 'queued' AND NEW.state = 'starting' AND OLD.instruction = '排队'
    BEGIN SELECT RAISE(IGNORE); END
  `);
  try {
    const base = "/api/tools/one";
    const payload = { projectId: "test", toolId: "one", instruction: "阻塞队列" };
    const blocker = await (await service.request("/api/tasks", payload, "blocking")).json();
    await readState(service, blocker.taskId, 0, "running");
    const selected = { modelId: "alpha", reasoningEffort: "high", timeoutMs: 7_000 };
    const setPreferences = { projectId: "test", ...selected };
    const saved = await service.request(base + "/preferences", setPreferences, "defaults-v1");
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { preferences: selected });
    assert.equal((await service.request(base + "/preferences", { ...setPreferences, timeoutMs: 0 }, "bad")).status, 400);
    const draft = { ...payload, instruction: "排队", sessionOptions: { "fast-mode": "fast" } };
    const created = await (await service.request("/api/tasks", draft, "snapshot")).json();
    await readState(service, created.taskId, 0, "queued");
    const next = { ...setPreferences, modelId: "changed", timeoutMs: 8_000 };
    assert.equal((await service.request(base + "/preferences", next, "defaults-v2")).status, 200);
    assert.deepEqual(await (await service.request("/api/tasks", draft, "snapshot")).json(), created);
    assert.equal((await service.request("/api/tasks", {
      ...draft, sessionOptions: { mode: "unrestricted" },
    }, "unsupported-setting")).status, 400);
    const statusUrl = base + "/status?projectId=test";
    assert.equal((await service.request(statusUrl, undefined, undefined, { "sec-fetch-site": "cross-site" })).status, 403);
    const runningStatus = await (await service.request(statusUrl)).json();
    assert.deepEqual(runningStatus.activity, {
      total: 2, running: 1, queued: 1, failed: 0, interrupted: 0, cancelled: 0, succeeded: 0, needsCheck: 0,
    });
    assert.ok(runningStatus.sections.some((section: { metrics: { label: string; value: string }[] }) =>
      section.metrics.some(metric => metric.label === "适配器版本" && metric.value === "0.4.0")));
    const { tools: registered } = await (await service.request("/api/bootstrap")).json();
    assert.equal(registered[0].imagePromptByProject.test, false);
    assert.deepEqual(runningStatus.preferences, { modelId: "changed", reasoningEffort: "high", timeoutMs: 8_000 });
    const empty = await (await service.request(base + "/status?projectId=another")).json();
    assert.equal(empty.activity.total, 0);
    assert.deepEqual(empty.recent, []);
    assert.deepEqual(empty.preferences, {});

    database.exec("DROP TRIGGER hold_snapshot");
    resolve();
    const item = await readState(service, created.taskId, 0, "succeeded");
    assert.deepEqual(JSON.parse(item.result.text), {
      settings: { modelId: "alpha", reasoningEffort: "high", sessionOptions: { "fast-mode": "fast" } },
      timeoutMs: 7_000,
    });
    assert.ok(Date.parse(item.finishedAt) >= Date.parse(item.startedAt));
    assert.equal(item.telemetry.tokenScope, "session");
    assert.equal(item.telemetry.tokens.totalTokens, 110);
    const settled = await (await service.request(statusUrl)).json();
    assert.equal(settled.sections[0].checkedAt, runningStatus.sections[0].checkedAt);
    assert.equal(settled.activity.succeeded, 2);
    assert.deepEqual(settled.recent.find((row: { assignmentId: string }) =>
      row.assignmentId === created.assignmentId)?.telemetry, item.telemetry);
    const refreshed = await (await service.request(statusUrl + "&refresh=1")).json();
    assert.notEqual(refreshed.sections[0].checkedAt, settled.sections[0].checkedAt);
    const path = `/api/tasks/${created.taskId}/assignments`;
    await service.request(path, { toolId: "one", instruction: "重选模型", modelId: "explicit" }, "different-model");
    const explicit = await readState(service, created.taskId, 1, "succeeded");
    assert.deepEqual(JSON.parse(explicit.result.text), { settings: { modelId: "explicit" }, timeoutMs: 8_000 });
    await service.request(path, {
      toolId: "one", instruction: "原样续聊", resumeFromAssignmentId: created.assignmentId,
    }, "resume-settings");
    const resumed = await readState(service, created.taskId, 2, "succeeded");
    assert.deepEqual(JSON.parse(resumed.result.text), { settings: {}, timeoutMs: 8_000 });
  } finally {
    resolve();
    await service.close();
  }
});

test("派发目录使用项目默认模型的档位，显式模型和原生命令各自独立", async t => {
  const config = await fixture(t);
  const probes = join(config.projects[0]!.cwd, "settings-probes");
  config.tools = [{ ...tools[0]!, args: ["--input-type=module", "-e", `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const choices = model => [
      { id: "model", name: "模型", type: "select", category: "model", currentValue: model,
        options: [{ value: "native", name: "Native" }, { value: "project", name: "Project" }] },
      { id: "reasoning_effort", name: "强度", type: "select", category: "thought_level",
        currentValue: model === "native" ? "low" : "high", options: model === "native"
          ? [{ value: "low", name: "Low" }] : [{ value: "high", name: "High" }] },
    ];
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      if (method === "session/new") {
        appendFileSync(process.argv[1], "probe\\n");
        reply({ sessionId: "native-session", configOptions: choices("native") });
      }
      if (method === "session/set_config_option") reply({ configOptions: choices(params.value) });
    }
  `, probes], defaultMode: "auto" }];
  const service = await launch(config);
  try {
    const base = "/api/tool-options?projectId=test&toolId=one";
    const preferencePath = "/api/tools/one/preferences";
    assert.equal((await service.request(preferencePath, { projectId: "test", modelId: "project" }, "project-model")).status, 200);
    for (const [suffix, expectedModel, expectedEffort] of [
      ["&useProjectDefaults=1", "project", "high"],
      ["&modelId=project", "project", "high"],
      ["&useProjectDefaults=1&modelId=native", "native", "low"],
      ["", "native", "low"],
    ]) {
      const response = await service.request(base + suffix);
      assert.equal(response.status, 200);
      const catalog = await response.json();
      assert.equal(catalog.model.currentValue, expectedModel);
      assert.deepEqual(catalog.reasoning.choices.map((option: { value: string }) => option.value), [expectedEffort]);
      assert.equal(catalog.defaultMode, "auto");
    }
    const probeCount = async () => (await readFile(probes, "utf8")).trim().split("\n").length;
    assert.equal(await probeCount(), 3);
    const cached = await service.request(base);
    assert.equal(cached.status, 200);
    const { catalogCheckedAt: previousCheckedAt } = await cached.json();
    assert.ok(Number.isFinite(previousCheckedAt));
    assert.equal(await probeCount(), 3);
    const refreshed = await Promise.all([service.request(base + "&refresh=1"), service.request(base + "&refresh=1")]);
    const refreshedTimes = [];
    for (const response of refreshed) {
      assert.equal(response.status, 200);
      const catalog = await response.json();
      assert.equal(catalog.model.currentValue, "native");
      assert.ok(catalog.catalogCheckedAt > previousCheckedAt);
      refreshedTimes.push(catalog.catalogCheckedAt);
    }
    assert.equal(refreshedTimes[0], refreshedTimes[1]);
    assert.equal(await probeCount(), 4);
    assert.equal((await service.request(preferencePath, { projectId: "test", modelId: "retired" }, "retired-model")).status, 200);
    for (let attempt = 0; attempt < 2; attempt++) {
      const retired = await service.request(base + "&useProjectDefaults=1");
      assert.equal(retired.status, 422);
      assert.match((await retired.json()).error, /工具.*页/);
    }
    assert.equal(await probeCount(), 6);
  } finally {
    await service.close();
  }
});

test("会话列表合并相同探测，切换工具时可并行读取", async t => {
  const config = await fixture(t);
  const probes = join(config.projects[0]!.cwd, "session-probes");
  const fakeTool = String.raw`
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { setTimeout as delay } from "node:timers/promises";
    const [probeFile, toolId] = process.argv.slice(1);
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      const reply = result => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") reply({ protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } });
      if (method === "session/list") {
        appendFileSync(probeFile, toolId + "\n");
        await delay(300);
        reply({ sessions: [{ sessionId: toolId, cwd: process.cwd() }] });
      }
    }
  `;
  config.tools = tools.map(tool => ({ ...tool, args: ["--input-type=module", "-e", fakeTool, probes, tool.id] }));
  const service = await launch(config);
  try {
    const base = "/api/sessions?projectId=test&toolId=";
    const responses = await Promise.all(["one", "one", "two"].map(tool => service.request(base + tool)));
    assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
    const snapshots = await Promise.all(responses.map(response => response.json()));
    assert.deepEqual(snapshots.map(snapshot => snapshot.sessions[0].sessionId), ["one", "one", "two"]);
    assert.deepEqual((await readFile(probes, "utf8")).trim().split("\n").sort(), ["one", "two"]);
  } finally {
    await service.close();
  }
});
