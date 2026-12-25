import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { HistoryItem, searchFailure } from "./task-history.jsx";
import { taskDisplayTitle } from "./workspace-navigation.jsx";

const searchDelay = 300;

// Active tasks of one project, from the history search. The workstation serves one search
// at a time, so typing waits for a pause, shares the history queue and drops stale pages.
function useTaskSearch({ request, historyQueue, queueKey, projectId, excludeTaskId, query, retry, localRelay }) {
  const [view, setView] = useState({ status: "loading" });
  const serial = useRef(0);
  useEffect(() => {
    const id = ++serial.current;
    const timer = setTimeout(() => {
      setView(current => ({ ...current, status: "loading" }));
      const body = JSON.stringify({ query: query.trim(), lifecycle: "active", projectId });
      historyQueue(queueKey, "task-picker", () => serial.current === id ? request("/api/task-history/search", {
        method: "POST", headers: { "Content-Type": "application/json" }, body,
      }) : undefined).then(page => {
        if (page === undefined || serial.current !== id) return;
        if (!Array.isArray(page.items)) throw new Error("工作机未返回任务列表。");
        setView({ status: "ready", items: page.items.filter(item => item.taskId !== excludeTaskId), more: Boolean(page.nextCursor) });
      }).catch(error => {
        if (serial.current === id) setView({ status: "error", message: searchFailure(error, localRelay) });
      });
    }, query.trim() ? searchDelay : 0);
    return () => clearTimeout(timer);
  }, [request, historyQueue, queueKey, projectId, excludeTaskId, query, retry, localRelay]);
  useEffect(() => () => { serial.current++; }, []);
  return view;
}

// Picks a target task (an existing one of the same project, or a new one) and, when moving,
// the sessions to move. Segments the workstation will surely reject are shown disabled.
export function SessionMoveDialog({ mode, heading, request, historyQueue, queueKey, localRelay, projectId, excludeTaskId,
  projectNames, toolNames, statusNames, segments, initialKeys = [], onSubmit, onClose }) {
  const dialog = useRef(null);
  const searchInput = useRef(null);
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const [target, setTarget] = useState(null);
  const [keys, setKeys] = useState(() => new Set(initialKeys.filter(key =>
    segments?.some(segment => segment.key === key && !segment.blocked.length))));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const view = useTaskSearch({ request, historyQueue, queueKey, projectId, excludeTaskId, query, retry, localRelay });
  const picking = mode === "pick";

  useLayoutEffect(() => {
    const element = dialog.current;
    element.showModal();
    searchInput.current?.focus({ preventScroll: true });
    return () => element.close();
  }, []);

  function close() {
    if (!busy) onClose();
  }

  async function submit(event) {
    event.preventDefault();
    if (!target || busy || (segments && !keys.size)) return;
    setBusy(true);
    setError("");
    const failure = await Promise.resolve(onSubmit({ target, sessionKeys: segments ? [...keys] : undefined }))
      .catch(error => ({ message: error.message || "操作未完成，请重试。" }));
    setBusy(false);
    if (failure?.message) setError(failure.message);
    else onClose();
  }

  const choose = item => setTarget({ taskId: item.taskId, title: taskDisplayTitle(item) });
  const items = view.items ?? [];
  const submitLabel = picking ? "选择" : mode === "merge" ? "并入" : "移动";
  return <dialog ref={dialog} className="task-history task-move" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="task-history-header">
      <h2 id={titleId}>{heading}</h2>
      <button type="button" className="quiet" disabled={busy} onClick={close}>取消</button>
    </header>
    <div className="task-history-form">
      {!picking && <div className="task-move-new">
        <button type="button" className="quiet" aria-pressed={Boolean(target?.new)} disabled={busy}
          onClick={() => setTarget({ new: true, title: target?.new ? target.title : "" })}>新建任务</button>
        {target?.new && <input type="text" aria-label="新任务标题" placeholder="新任务标题（可选）" maxLength={160}
          value={target.title} disabled={busy} onChange={event => setTarget({ new: true, title: event.target.value })} />}
      </div>}
      <div className="task-history-query">
        <input ref={searchInput} aria-label="搜索同项目任务" type="search" maxLength={128} value={query}
          placeholder="搜索同项目的进行中任务" onChange={event => setQuery(event.target.value)} />
      </div>
    </div>
    <div className="task-history-results" aria-busy={view.status === "loading" || undefined}>
      {view.status === "loading" && !items.length && <p role="status">正在读取任务…</p>}
      {view.status === "error" && <div className="notice" role="alert">
        <p>{view.message}</p>
        <button type="button" className="quiet" onClick={() => setRetry(value => value + 1)}>重试</button>
      </div>}
      {view.status !== "error" && (items.length ? <ul aria-label="可选任务">
        {items.map(item => {
          const selected = target?.taskId === item.taskId;
          return <HistoryItem key={item.taskId} item={item} projectNames={projectNames} toolNames={toolNames}
            statusNames={statusNames} selected={selected} action={<button type="button" className="quiet" aria-pressed={selected}
              aria-label={`选择「${taskDisplayTitle(item)}」`} disabled={busy} onClick={() => choose(item)}>{selected ? "已选择" : "选择"}</button>} />;
        })}
      </ul> : view.status === "ready" && <p role="status">{query.trim() ? "没有符合条件的任务。" : "同项目暂无其他进行中的任务。"}</p>)}
      {view.status === "ready" && view.more && <p className="muted">仅显示最近的任务，可输入关键词查找。</p>}
    </div>
    <form className="task-move-footer" onSubmit={submit}>
      {segments && <fieldset className="task-move-segments" disabled={busy}>
        <legend>要移动的会话</legend>
        {segments.map(segment => <label key={segment.key} data-blocked={segment.blocked.length ? "" : undefined}>
          <input type="checkbox" disabled={segment.blocked.length > 0} checked={keys.has(segment.key)}
            onChange={event => setKeys(current => {
              const next = new Set(current);
              if (event.target.checked) next.add(segment.key);
              else next.delete(segment.key);
              return next;
            })} />
          <span>{segment.label}</span>
          {(segment.blocked.length > 0 || segment.note) && <small className="muted">{segment.blocked.join("；") || segment.note}</small>}
        </label>)}
      </fieldset>}
      {mode === "merge" && <p className="muted">此任务的全部会话都会移过去，随后此任务归档。</p>}
      {error && <p className="notice" role="alert">{error}</p>}
      <div className="task-move-actions">
        <button type="submit" className="tool-primary" disabled={busy || !target || (segments && !keys.size)}>{busy ? "正在处理…" : submitLabel}</button>
      </div>
    </form>
  </dialog>;
}
