import { expectedWorkstationHeader } from "./memory-client.js";
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ProjectManager } from "./project-manager.jsx";
import { taskDisplayTitle } from "./workspace-navigation.jsx";
import { openContextMenu, useLongPressMenu } from "./context-menu.jsx";
import { deleteTaskPrompt } from "./context-menu-model.js";

async function loadArchivedPage({ historyQueue, workstationUuid, titleId, request, cursor, isCurrent, setCursors, list, setView }) {
  try {
    const page = await historyQueue(workstationUuid, titleId, () => isCurrent()
      ? request("/api/task-history/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", [expectedWorkstationHeader]: workstationUuid },
        body: JSON.stringify({ query: "", lifecycle: "archived", cursor }),
      }) : undefined);
    if (!isCurrent() || page === undefined) return;
    if (!Array.isArray(page.items)) throw new Error("工作机未返回归档任务。");
    if (!page.items.length && cursor !== undefined) {
      setCursors(values => values.slice(0, -1));
      return;
    }
    list.current.scrollTop = 0;
    setView({ status: "ready", page });
  } catch (error) {
    if (isCurrent()) setView({ status: "error", message: error.message });
  }
}

function ArchivedTaskRow({ item, projectName, href, onNavigate, onChange, confirmDelete, busy }) {
  const link = useRef(null);
  const groups = () => [
    [{ key: "open", label: "打开", onSelect: () => link.current?.click() }],
    [{ key: "unarchive", label: "恢复", disabled: busy, onSelect: () => onChange(item, "unarchive") },
      { key: "delete", label: "删除…", danger: true, disabled: busy, onSelect: () => confirmDelete(item) }],
  ];
  const label = "归档任务操作";
  const longPress = useLongPressMenu(groups, { label });
  return <li className="task-history-item archived-task"
    onContextMenu={event => openContextMenu(event, groups, { label })}
    onPointerDown={longPress.onPointerDown} onPointerMove={longPress.onPointerMove}
    onPointerUp={longPress.onPointerUp} onPointerCancel={longPress.onPointerCancel}
    onTouchEnd={longPress.onTouchEnd} onClickCapture={longPress.consumeClick}>
    <div className="archived-task-title">
      <a ref={link} href={href} onClick={event => onNavigate(event, item.taskId)}>{taskDisplayTitle(item) || "未命名任务"}</a>
      <p className="muted">{projectName}</p>
    </div>
    <div className="archived-task-actions">
      <button type="button" className="quiet" disabled={busy} onClick={() => onChange(item, "unarchive")}>恢复</button>
      <button type="button" className="quiet archived-task-delete" disabled={busy} onClick={() => confirmDelete(item)}>删除</button>
    </div>
  </li>;
}

export function ArchivedTasks({ open, onClose, request, revision, projectNames, taskHref, onNavigate, onChange, busy, feedback, workstationPicker, workstationUuid, historyQueue, projectMutations, onProjectSaved }) {
  const dialog = useRef(null);
  const closeButton = useRef(null);
  const list = useRef(null);
  const taskResults = useRef(null);
  const titleId = useId();
  const [cursors, setCursors] = useState([undefined]);
  const [view, setView] = useState({ status: "loading" });
  const [retry, setRetry] = useState(0);
  const [section, setSection] = useState(null);
  const [projectBusy, setProjectBusy] = useState(false);
  const showProjects = Boolean(projectMutations) && section === "projects";
  const showTasks = open && !showProjects;
  const cursor = cursors.at(-1);
  const projectRequest = useCallback((path, options) => request(path, {
    ...options, headers: { ...options?.headers, [expectedWorkstationHeader]: workstationUuid },
  }), [request, workstationUuid]);

  function confirmDelete(item) {
    if (window.confirm(deleteTaskPrompt(taskDisplayTitle(item), true))) onChange(item, "delete");
  }

  function close() {
    if (projectBusy) return;
    setSection(null);
    onClose();
  }

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!open) {
      if (element.open) element.close();
      setSection(null);
      return;
    }
    element.showModal();
    closeButton.current.focus();
    return () => element.close();
  }, [open]);

  useEffect(() => {
    if (!showTasks) return;
    let current = true;
    if (taskResults.current.contains(document.activeElement)) closeButton.current.focus();
    setView({ status: "loading" });
    void loadArchivedPage({ historyQueue, workstationUuid, titleId, request, cursor,
      isCurrent: () => current, setCursors, list, setView });
    return () => { current = false; };
  }, [showTasks, request, cursor, revision, retry, workstationUuid, historyQueue]);

  const page = view.status === "ready" ? view.page : null;
  const nextCursor = page?.nextCursor;
  return <dialog ref={dialog} className="task-history archived-tasks" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="task-history-header">
      <h2 id={titleId}>{showProjects ? "已归档项目" : "已归档任务"}</h2>
      <button ref={closeButton} type="button" className="quiet" disabled={projectBusy} onClick={close}>关闭归档列表</button>
    </header>
    <div className="task-history-results" ref={list}>
      {workstationPicker?.(projectBusy)}
      {projectMutations && <div className="project-manager-actions" role="group" aria-label="归档类型">
        <button type="button" className="quiet" aria-pressed={!showProjects} disabled={projectBusy}
          onClick={() => { if (showProjects) setSection("tasks"); }}>任务</button>
        <button type="button" className="quiet" aria-pressed={showProjects} disabled={busy || projectBusy}
          onClick={() => setSection("projects")}>项目</button>
      </div>}
      {open && projectMutations && section && <div hidden={!showProjects} className="archived-projects">
        <ProjectManager archivedOnly request={projectRequest} mutations={projectMutations}
          onSaved={onProjectSaved} onBusyChange={setProjectBusy} />
      </div>}
      <div hidden={showProjects} ref={taskResults}>
      {view.status === "loading" && <p role="status">正在读取已归档任务…</p>}
      {view.status === "error" && <div className="notice" role="alert">
        <p>{view.message}</p>
        <button type="button" className="quiet" onClick={() => setRetry(value => value + 1)}>重试</button>
      </div>}
      {page && (page.items.length ? <ul aria-label="已归档任务列表">
        {page.items.map(item => <ArchivedTaskRow key={item.taskId} item={item}
          projectName={projectNames.get(item.projectId) ?? item.projectId} href={taskHref(item.taskId)}
          onNavigate={onNavigate} onChange={onChange} confirmDelete={confirmDelete} busy={busy} />)}
      </ul> : <p role="status">暂无已归档任务。</p>)}
      </div>
    </div>
    {!showProjects && feedback && <div className="archived-task-feedback">{feedback}</div>}
    {!showProjects && <footer className="task-history-pagination">
      <button type="button" className="quiet" disabled={cursors.length === 1 || view.status === "loading"}
        onClick={() => setCursors(values => values.slice(0, -1))}>上一页</button>
      <span className="muted">第 {cursors.length} 页</span>
      <button type="button" className="quiet" disabled={!nextCursor}
        onClick={() => { if (nextCursor) setCursors(values => [...values, nextCursor]); }}>下一页</button>
    </footer>}
  </dialog>;
}
