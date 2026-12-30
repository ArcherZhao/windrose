import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { matchesShortcut, shortcuts } from "./keyboard-shortcuts.js";
import { taskDisplayTitle } from "./workspace-navigation.jsx";

const hitLabels = { title: "任务标题", objective: "原始目标", instruction: "派发指令", error: "派发错误", result: "已交付结果" };
const initialSearch = { query: "" };

export function dateRange(days) {
  if (!days) return { createdFrom: undefined, createdBefore: undefined };
  const today = new Date();
  const year = today.getFullYear();
  const month = today.getMonth();
  const day = today.getDate();
  return {
    createdFrom: new Date(year, month, day - Number(days) + 1).toISOString(),
    createdBefore: new Date(year, month, day + 1).toISOString(),
  };
}

export function searchFailure(error, localRelay) {
  if (localRelay && (error.status === 401 || (!error.fromApi && [404, 429].includes(error.status)))) return error.message;
  if (error.status === 429) return "工作机仍在处理上一条检索，请稍后重试。";
  if (error.status === 401) return "登录已失效，请重新登录。";
  if (error.status === 404) return "当前工作机不支持任务历史检索。";
  if (error.name === "TimeoutError") return "等待工作机响应超时，可缩小检索范围后重试。";
  if (error.status === 503 && error.fromApi) return error.message;
  if (error instanceof TypeError || [502, 503, 504].includes(error.status)) return "工作机暂不可达，请重试。";
  return error.message;
}

function Filter({ label, value, onChange, children }) {
  return <label>
    <span>{label}</span>
    <select value={value ?? ""} onChange={event => onChange(event.target.value)}>{children}</select>
  </label>;
}

// `action` replaces the link, for lists that pick a task instead of opening it.
export function HistoryItem({ item, projectNames, toolNames, statusNames, taskHref, onNavigate, action, selected }) {
  const { hit, taskId } = item;
  const anchor = hit?.kind === "result" ? `result-${hit.resultId}` : hit?.assignmentId && hit.kind !== "title" ? `assignment-${hit.assignmentId}` : "";
  const label = hit?.kind === "result" ? "查看所在结果" : anchor ? "查看所在派发" : "打开任务";
  const state = item.latestCancelledAt ? "cancelled" : item.latestState;
  return <li className="task-history-item" data-selected={selected ? "" : undefined}>
    <strong>{taskDisplayTitle(item)}</strong>
    <p className="muted">
      {projectNames.get(item.projectId) ?? item.projectId} · <time dateTime={item.createdAt}>
        {new Date(item.createdAt).toLocaleString()}
      </time>
      {state && ` · 最新状态 ${statusNames[state]}`}
    </p>
    {hit && <>
      <p className="muted">{toolNames.get(hit.toolId) ?? hit.toolId} · 第 {hit.turn} 次派发 · {hitLabels[hit.kind]}</p>
      <p className="task-history-excerpt">{hit.leading && "…"}{hit.before}<mark>{hit.match}</mark>{hit.after}{hit.trailing && "…"}</p>
    </>}
    {action ?? <a href={taskHref(taskId, anchor)} onClick={event => onNavigate(event, taskId, anchor)}>{label}</a>}
  </li>;
}

async function pumpHistorySearch({ active, desired, dialog, historyQueue, workstationUuid, workstationKey, request, setView, localRelay }) {
  if (active.current || !desired.current || !dialog.current?.open) return;
  const job = desired.current;
  active.current = job;
  try {
    const page = await historyQueue(workstationUuid ?? workstationKey, `history:${workstationKey}`,
      () => dialog.current?.open && desired.current === job ? request("/api/task-history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: job.body,
      }) : undefined);
    if (page === undefined) return;
    if (!Array.isArray(page.items)) throw new Error("工作机未返回任务历史。");
    if (desired.current === job && dialog.current?.open) setView({ status: "ready", page });
  } catch (error) {
    if (desired.current === job && dialog.current?.open) {
      setView({ status: "error", message: searchFailure(error, localRelay), login: !localRelay && error.status === 401 });
    }
  } finally {
    active.current = null;
    if (desired.current !== job) void pumpHistorySearch({ active, desired, dialog, historyQueue, workstationUuid, workstationKey, request, setView, localRelay });
  }
}

export function TaskHistory({ open, onClose, request, localRelay, title, projects, projectNames, toolNames, statusNames, taskHref, onNavigate, historyQueue, workstationKey, workstationUuid, onPickTask, initialQuery = "", initialProjectId }) {
  const dialog = useRef(null);
  const input = useRef(null);
  const list = useRef(null);
  const titleId = useId();
  const active = useRef(null);
  const desired = useRef(null);
  const [keyword, setKeyword] = useState(initialQuery);
  const [criteria, setCriteria] = useState(() => ({ ...initialSearch, query: initialQuery, projectId: initialProjectId }));
  const [days, setDays] = useState("");
  const [cursors, setCursors] = useState([undefined]);
  const [view, setView] = useState({ status: "initial" });
  const [slow, setSlow] = useState(false);

  function pump() {
    return pumpHistorySearch({ active, desired, dialog, historyQueue, workstationUuid, workstationKey, request, setView, localRelay });
  }

  function load(filters, cursor) {
    const body = JSON.stringify({ ...filters, cursor });
    const running = active.current;
    desired.current = running?.body === body ? running : { body };
    setView({ status: "loading" });
    void pump();
  }

  function firstPage(filters, range = dateRange(days)) {
    const next = { ...filters, ...range };
    setCriteria(next);
    setCursors([undefined]);
    load(next);
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open) {
      // A submitted request keeps its slot until it settles, including across a close and reopen.
      desired.current = null;
      if (element.open) element.close();
      return;
    }
    element.showModal();
    input.current.focus({ preventScroll: true });
    const range = dateRange(days);
    if (range.createdFrom !== criteria.createdFrom || range.createdBefore !== criteria.createdBefore) {
      firstPage(criteria, range);
    } else {
      load(criteria, cursors.at(-1));
    }
  }, [open]);

  useEffect(() => {
    setSlow(false);
    if (!open || view.status !== "loading") return;
    const timer = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(timer);
  }, [open, view.status]);

  useLayoutEffect(() => {
    if (view.status === "ready") list.current.scrollTop = 0;
  }, [view]);

  function changeFilter(name, value) {
    firstPage({ ...criteria, [name]: value || undefined });
  }

  function submit(event) {
    event.preventDefault();
    const query = keyword.trim();
    if ([...query].length > 128) {
      input.current.setCustomValidity("关键词最多 128 个字符。");
      input.current.reportValidity();
      return;
    }
    firstPage({ ...criteria, query });
  }

  function turnPage(next) {
    setCursors(next);
    load(criteria, next.at(-1));
  }

  function close() {
    desired.current = null;
    dialog.current.close();
    onClose();
  }

  function follow(event, taskId, anchor) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    close();
    onNavigate(event, taskId, anchor);
  }

  const page = view.status === "ready" ? view.page : null;
  const nextCursor = page?.nextCursor;
  return <dialog ref={dialog} className="task-history" aria-labelledby={titleId}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || !matchesShortcut(event, shortcuts.close, { allowExtraModifiers: true })) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="task-history-header">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="quiet" onClick={close}>关闭历史</button>
    </header>
    <form className="task-history-form" onSubmit={submit}>
      <div className="task-history-query">
        <input ref={input} aria-label="历史关键词" type="search" maxLength={256} value={keyword}
          placeholder="搜索原始目标、派发指令、结果和错误"
          onChange={event => { event.currentTarget.setCustomValidity(""); setKeyword(event.target.value); }} />
        <button type="submit">搜索</button>
      </div>
      <div className="task-history-filters">
        {onPickTask && <Filter label="任务范围" value={criteria.lifecycle ?? "active"} onChange={value => changeFilter("lifecycle", value)}>
          <option value="active">当前任务</option>
          <option value="archived">已归档任务</option>
        </Filter>}
        <Filter label="项目" value={criteria.projectId} onChange={value => changeFilter("projectId", value)}>
          <option value="">全部项目</option>
          {projects.filter(project => project.hasHistory !== false || project.id === criteria.projectId).map(({ id, name, deleted }) =>
            <option key={id} value={id}>{name}{deleted ? "（已删除）" : ""}</option>)}
        </Filter>
        <Filter label="参与工具" value={criteria.toolId} onChange={value => changeFilter("toolId", value)}>
          <option value="">全部工具</option>
          {[...toolNames].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </Filter>
        <Filter label="最新状态" value={criteria.status} onChange={value => changeFilter("status", value)}>
          <option value="">全部状态</option>
          {Object.entries(statusNames).map(([state, name]) => <option key={state} value={state}>{name}</option>)}
        </Filter>
        <Filter label="创建时间" value={days} onChange={value => {
          setDays(value);
          firstPage(criteria, dateRange(value));
        }}>
          <option value="">不限时间</option>
          <option value="7">最近 7 天</option>
          <option value="30">最近 30 天</option>
        </Filter>
      </div>
    </form>
    <div className="task-history-results" ref={list}>
      {view.status === "loading" && <p role="status">{slow ? "仍在检索，可缩小检索范围。" : "正在检索任务历史…"}</p>}
      {view.status === "error" && <div className="notice" role="alert">
        <p>{view.message}</p>
        {view.login ? <a href={location.pathname + location.search}>重新登录</a>
          : <button type="button" className="quiet" onClick={() => load(criteria, cursors.at(-1))}>重试</button>}
      </div>}
      {page && (page.items.length ? <ul aria-label="任务历史结果">
        {page.items.map(item => <HistoryItem key={item.taskId} item={item} projectNames={projectNames}
          toolNames={toolNames} statusNames={statusNames} taskHref={taskHref} onNavigate={follow}
          action={onPickTask && <button type="button" onClick={() => { close(); onPickTask(item); }}>选择轮次</button>} />)}
      </ul> : <p role="status">{criteria.query ? "没有符合条件的任务。" : "当前条件下暂无任务。"}</p>)}
    </div>
    <footer className="task-history-pagination">
      <button type="button" className="quiet" disabled={cursors.length === 1 || view.status === "loading"}
        onClick={() => turnPage(cursors.slice(0, -1))}>上一页</button>
      <span className="muted">第 {cursors.length} 页</span>
      <button type="button" className="quiet" disabled={!nextCursor}
        onClick={() => { if (nextCursor) turnPage([...cursors, nextCursor]); }}>下一页</button>
    </footer>
  </dialog>;
}
