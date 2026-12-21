import assert from "node:assert/strict";
import test from "node:test";
import { taskStatusStore } from "./task-status.js";

function browser(t, { unavailable = false } = {}) {
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    clear: () => values.clear(),
  };
  const window = new EventTarget();
  const attach = t.mock.method(window, "addEventListener");
  const detach = t.mock.method(window, "removeEventListener");
  for (const [name, descriptor] of Object.entries({
    window: { value: window },
    localStorage: unavailable
      ? { get() { throw new Error("storage unavailable"); } }
      : { value: storage },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  const notify = (key, storageArea = storage) =>
    window.dispatchEvent(Object.assign(new Event("storage"), { key, storageArea }));
  return { storage, attach, detach, notify };
}

const workstation = name => ({ storageKey: key => `windrose.${name}.${key}` });
const failed = { taskId: "task", assignmentId: "first", state: "failed" };
const succeeded = {
  taskId: "task", assignmentId: "second", state: "succeeded", updatedAt: "2026-01-02T00:00:00Z",
};

test("外部已读只通知对应工作机，存储监听随首个和最后一个订阅者挂载及清理", t => {
  const { storage, attach, detach, notify } = browser(t);
  const a = taskStatusStore(workstation("alpha"));
  const b = taskStatusStore(workstation("beta"));
  const first = t.mock.fn(() => a.indicator(failed));
  const second = t.mock.fn(() => a.indicator(failed));
  const third = t.mock.fn(() => b.indicator(failed));
  const key = "windrose.alpha.task-status.dismissed.first";

  assert.equal(attach.mock.callCount(), 0);
  const stopFirst = a.subscribe(first);
  const stopSecond = a.subscribe(second);
  const stopThird = b.subscribe(third);
  assert.equal(attach.mock.callCount(), 2);
  assert.equal(a.indicator(failed), "failed");
  assert.equal(b.indicator(failed), "failed");
  notify("other");
  notify(key, {});
  assert.equal(first.mock.callCount(), 0);
  assert.equal(second.mock.callCount(), 0);
  assert.equal(third.mock.callCount(), 0);

  storage.setItem(key, "1");
  notify(key);
  assert.equal(first.mock.callCount(), 1);
  assert.equal(first.mock.calls[0].result, null);
  assert.equal(second.mock.callCount(), 1);
  assert.equal(third.mock.callCount(), 0);
  assert.equal(b.indicator(failed), "failed");

  stopFirst();
  assert.equal(detach.mock.callCount(), 0);
  storage.clear();
  notify(null);
  assert.equal(first.mock.callCount(), 1);
  assert.equal(second.mock.callCount(), 2);
  assert.equal(second.mock.calls[1].result, "failed");
  assert.equal(third.mock.callCount(), 1);

  stopSecond();
  stopSecond();
  assert.equal(detach.mock.callCount(), 1);
  stopThird();
  assert.equal(detach.mock.callCount(), 2);
  notify(key);
  assert.equal(second.mock.callCount(), 2);
  assert.equal(third.mock.callCount(), 1);

  const stopAgain = a.subscribe(first);
  assert.equal(attach.mock.callCount(), 3);
  notify(key);
  assert.equal(first.mock.callCount(), 2);
  stopAgain();
  assert.equal(detach.mock.callCount(), 3);
});

test("当前页已读无需存储事件，新派发仍提示", t => {
  const { storage } = browser(t);
  const store = taskStatusStore(workstation("alpha"));
  store.observe("2026-01-01T00:00:00Z");
  const listener = t.mock.fn(() => store.indicator(failed));
  const stop = store.subscribe(listener);
  store.dismiss(failed);
  assert.equal(listener.mock.callCount(), 1);
  assert.equal(listener.mock.calls[0].result, null);
  assert.equal(storage.getItem("windrose.alpha.task-status.dismissed.first"), "1");
  assert.equal(store.indicator(succeeded), "succeeded");
  stop();
});

test("存储不可访问时已读仍在本页生效", t => {
  const { notify } = browser(t, { unavailable: true });
  const store = taskStatusStore(workstation("alpha"));
  const listener = t.mock.fn(() => store.indicator(failed));
  const stop = store.subscribe(listener);
  notify("windrose.alpha.task-status.dismissed.first");
  assert.equal(listener.mock.callCount(), 0);
  store.dismiss(failed);
  assert.equal(listener.mock.callCount(), 1);
  assert.equal(listener.mock.calls[0].result, null);
  stop();
});
