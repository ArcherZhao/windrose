import assert from "node:assert/strict";
import test from "node:test";
import { createDraftStore } from "./draft-store.js";
import { setDraft } from "./composer-draft.js";

test("draft store publishes only the changed key and supports project presence", () => {
  const store = createDraftStore();
  const project = '["project","a"]';
  const task = '["task","b"]';
  const updates = [];
  const stopProject = store.subscribeKey(project, () => updates.push(store.get(project)));
  let taskUpdates = 0;
  const stopTask = store.subscribeKey(task, () => taskUpdates++);
  const presence = [];
  const stopAll = store.subscribe(() => presence.push(store.hasProjectDraft()));
  const initial = setDraft(store.current, project, { instruction: "初稿" });
  store.current.set(project, initial);
  const updated = setDraft(store.current, project, { instruction: "新稿" });
  assert.equal(initial.instruction, "初稿");
  assert.deepEqual(updates, [initial, updated]);
  assert.equal(taskUpdates, 0);
  store.current.set(task, { instruction: "另一个草稿" });
  assert.equal(taskUpdates, 1);
  store.current.delete(project);
  assert.deepEqual(updates, [initial, updated, undefined]);
  assert.deepEqual(presence, [true, true, true, false]);
  stopProject();
  stopTask();
  stopAll();
  store.current.clear();
  assert.equal(taskUpdates, 1);
  assert.equal(presence.length, 4);
});

test("recovery generation changes are observable and serializable", () => {
  const generations = createDraftStore();
  const notifications = [];
  generations.subscribeKey("a", () => notifications.push(generations.get("a")));
  const first = crypto.randomUUID();
  const second = crypto.randomUUID();
  generations.current.set("a", first);
  generations.current.set("a", second);
  generations.current.delete("a");
  assert.notEqual(JSON.stringify([first]), JSON.stringify([second]));
  assert.deepEqual(notifications, [first, second, undefined]);
});
