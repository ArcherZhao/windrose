function readStorage(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function writeStorage(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}

export function taskStatusStore(workstation) {
  const sinceKey = workstation.storageKey("task-status.since");
  const dismissedPrefix = workstation.storageKey("task-status.dismissed.");
  const dismissed = new Set();
  const events = new EventTarget();
  let subscribers = 0;
  let since = Date.parse(readStorage(sinceKey));

  function onStorage(event) {
    if (event.key !== null && !event.key.startsWith(dismissedPrefix)) return;
    try {
      const storage = localStorage;
      if (!storage || event.storageArea !== storage) return;
    } catch { return; }
    events.dispatchEvent(new Event("change"));
  }

  function observe(snapshotAt) {
    // Use the workstation clock to separate existing deliveries from new ones.
    if (Number.isFinite(since)) return;
    const saved = readStorage(sinceKey);
    since = Date.parse(saved ?? snapshotAt);
    if (!Number.isFinite(since)) return;
    if (!saved) writeStorage(sinceKey, snapshotAt);
    events.dispatchEvent(new Event("change"));
  }

  function dismissalKey(status) {
    return dismissedPrefix + (status.assignmentId || status.taskId);
  }

  function indicator(status) {
    const { state, updatedAt } = status;
    if (state !== "succeeded" && state !== "failed") return state;
    if (state === "succeeded" && !(Date.parse(updatedAt) > since)) return null;
    const key = dismissalKey(status);
    return dismissed.has(key) || readStorage(key) === "1" ? null : state;
  }

  return {
    observe,
    indicator,
    dismiss(status) {
      if (!status || (status.state !== "succeeded" && status.state !== "failed") || !indicator(status)) return;
      const key = dismissalKey(status);
      dismissed.add(key);
      writeStorage(key, "1");
      events.dispatchEvent(new Event("change"));
    },
    subscribe(listener) {
      // Memoized rows must receive dismissal changes even if their task data is unchanged.
      if (subscribers++ === 0) window.addEventListener("storage", onStorage);
      const onChange = event => listener(event);
      events.addEventListener("change", onChange);
      let subscribed = true;
      return () => {
        if (!subscribed) return;
        subscribed = false;
        events.removeEventListener("change", onChange);
        if (--subscribers === 0) window.removeEventListener("storage", onStorage);
      };
    },
  };
}

export const liveStates = new Set(["starting", "running"]);
export const statusNames = {
  queued: "排队中",
  starting: "正在启动",
  running: "执行中",
  succeeded: "已交付",
  failed: "失败",
  needs_check: "待核对",
  interrupted: "已中断",
  cancelled: "已取消",
};

export function canRecoverAssignment(item) {
  return item.state === "failed" || (item.state === "interrupted" && item.forkFromAssignmentId && !item.cancelledAt);
}
