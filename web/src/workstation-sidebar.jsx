import React, { useContext, useEffect, useRef, useState } from "react";
import Archive from "lucide-react/icons/archive";
import Brain from "lucide-react/icons/brain";
import FolderOpen from "lucide-react/icons/folder-open";
import History from "lucide-react/icons/history";
import LayoutDashboard from "lucide-react/icons/layout-dashboard";
import Plus from "lucide-react/icons/plus";
import Wrench from "lucide-react/icons/wrench";
import { shortcutLabel, shortcuts } from "./keyboard-shortcuts.js";
import { BrandMark, SidebarCollapseButton, SidebarManageNav, ThemeToggle, useSidebarVisible } from "./sidebar-chrome.jsx";
import { RemotePairing } from "./remote-pairing.jsx";
import "./remote-pairing.css";
import { CancelQueued, StatusBadge } from "./task-controls.jsx";
import { PinnedSidebarTasks } from "./sidebar-task-pins.jsx";
import { mergeSidebarRows } from "./sidebar-task-order.js";
import { TaskListRow } from "./task-list-row.jsx";
import { queuedSessionBlocker } from "./workspace-overview.js";
import { WorkspaceContext } from "./workspace-context.js";
import { followLink, GatewayLogout, matchesSidebarTask, newTaskKeyshortcuts, overviewLink, PendingShortcutLinks, TaskStatusIndicator } from "./workspace-navigation.jsx";

function WorkstationQueue({ queue, projectNames, toolNames, connection, onNavigate, onCancel, cancellingPath, cancelDisabled,
  open, visible, onToggle, overviewQueuedCount, overviewNeedsCheckCount }) {
  const { pollWhileVisible, workstation: { taskLink } } = useContext(WorkspaceContext);
  const [cursor, setCursor] = useState(null);
  const [page, setPage] = useState(null);
  const wakeQueuePage = useRef(null);
  const snapshotAt = queue.snapshotAt;
  const hasMoreChecks = queue.needsCheck.nextCursor != null;
  // A hidden sidebar or workstation panel pauses paging; showing it again reads at once.
  useEffect(() => {
    if (!open || !visible || cursor === null || !hasMoreChecks) return;
    return pollWhileVisible(async (read, signal) => {
      try {
        const result = await read(`/api/queue/needs-check?cursor=${cursor}`);
        if (signal.aborted) return;
        if (result.items.length) setPage({ ...result, cursor });
        else setCursor(null);
      } catch {
        if (!signal.aborted) setPage({ cursor, error: true });
      }
    }, wakeQueuePage);
  }, [pollWhileVisible, open, visible, cursor, hasMoreChecks]);
  useEffect(() => { wakeQueuePage.current?.(); }, [snapshotAt]);
  const { occupants, needsCheck, needsCheckCount, queuedCount, head } = queue;
  // A folded queue on the overview is not refreshed; the overview's own snapshot is.
  const shownChecks = open ? needsCheckCount : (overviewNeedsCheckCount ?? needsCheckCount);
  const paging = hasMoreChecks && cursor !== null;
  const currentPage = paging && page?.cursor === cursor ? page : null;
  const loading = paging && !currentPage;
  const visibleChecks = paging ? currentPage : needsCheck;
  const checks = visibleChecks?.items ?? [];
  const stale = ["offline", "busy"].includes(connection.state);
  function row(item, position) {
    const anchor = `assignment-${item.assignmentId}`;
    const project = projectNames.get(item.projectId) ?? item.projectId;
    const tool = toolNames.get(item.toolId) ?? item.toolId;
    const blocker = stale ? null : queuedSessionBlocker(item);
    return <li className="queue-row" key={item.assignmentId}>
      <a className="task-link queue-link" href={taskLink(item.taskId, anchor)}
        onClick={event => onNavigate(event, item.taskId, false, anchor)} title={item.instruction}>
        <span className="task-link-title">{item.instruction}</span>
        <small className="queue-row-meta">{project} · {tool}</small>
      </a>
      {position ? <div className="queue-row-controls">
        <span className="muted">{stale ? "上次排队" : blocker?.reason ?? "等待调度"} · 第 {position} 位</span>
        <CancelQueued assignmentId={item.assignmentId} taskId={item.taskId}
          onCancel={onCancel} cancellingPath={cancellingPath} disabled={cancelDisabled} />
      </div> : <div className="queue-row-controls">
        <StatusBadge state={item.state} />
        {!stale && item.state === "needs_check" && <span className="muted">请在工作机核对旧执行。</span>}
      </div>}
      {blocker && <div className="queue-row-controls">
        <a href={taskLink(blocker.taskId, blocker.anchor)}
          onClick={event => onNavigate(event, blocker.taskId, false, blocker.anchor)}>{blocker.action}</a>
      </div>}
    </li>;
  }
  return <details className="workstation-queue" open={open} onToggle={event => {
    const expanded = event.currentTarget.open;
    if (!expanded) setCursor(null);
    onToggle(expanded);
  }}>
    <summary className="sidebar-disclosure">工作机队列 · {open ? queuedCount : (overviewQueuedCount ?? queuedCount)} 条等待
      {shownChecks > 0 && ` · ${shownChecks} 条待核对`}</summary>
    {stale && <p className="muted">
      {connection.label} · 上次同步 <time dateTime={snapshotAt}>
      {new Date(snapshotAt).toLocaleTimeString()}</time>。当前任务状态未知。</p>}
    {open && (checks.length || occupants.length || head.length ? <ul aria-label="工作机队列">
      {checks.map(item => row(item))}
      {occupants.map(item => row(item))}
      {head.map((item, index) => row(item, index + 1))}
    </ul> : !paging && <p className="muted">工作机空闲</p>)}
    {open && paging && <button type="button" className="quiet"
      onClick={() => { setCursor(null); setPage(null); }}>返回首批待核对派发</button>}
    {open && visibleChecks?.nextCursor != null &&
      <button type="button" className="quiet" onClick={() => setCursor(visibleChecks.nextCursor)}>下一批待核对派发</button>}
    {open && loading && <p role="status">正在加载待核对派发…</p>}
    {open && currentPage?.error && <p role="alert">加载待核对派发失败，刷新时会重试。</p>}
    {open && queuedCount > head.length && <p className="muted">显示前 {head.length} 条，共 {queuedCount} 条。</p>}
  </details>;
}

function RemoteWorkstations({ directory, load, onSwitch, active }) {
  const { workstation: current } = useContext(WorkspaceContext);
  const [expanded, setExpanded] = useState(false);
  return <details className="remote-workstations" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="sidebar-disclosure">远端工作机</summary>
    <div className="remote-workstations-content">
      {directory?.message && <p className="muted" role="status">{directory.message}</p>}
      {directory?.retry && <button type="button" className="quiet" onClick={load}>重试</button>}
      {expanded && <RemotePairing loadDirectory={load} active={active} />}
      {directory?.instances && <ul aria-label="远端工作机">
        {directory.instances.map(entry => <li key={entry.workstation.instanceId}>
          <a className="task-link" href={entry.workstation.homePath}
            aria-current={entry.workstation.targetBinding === current.targetBinding ? "page" : undefined}
            onClick={event => onSwitch(event, entry)}>{entry.name}</a>
        </li>)}
      </ul>}
    </div>
  </details>;
}

export function WorkstationSidebar({ open, toolsPage, memoryPage, onOpenMemory, inboxCount, taskId, projectNames, toolNames, bootstrap, connection,
  onNavigate, onOpenHistory, onManageProjects, onCancel, cancellingPath, cancelDisabled, cancellationFeedback,
  directory, loadDirectory, onSwitch, localEntry, onOpenOverview, onNewTask, newTaskHref, overviewActive, targetLabel,
  commandMenuTrigger, newTaskLinkRef, historyButtonRef, historyTitle, pending, overviewTasks, taskFilter, taskSearch, queueOpen,
  onQueueToggle, overviewQueuedCount, overviewNeedsCheckCount, onOpenArchive, onArchiveTask, archiveBusy, onOpenOverviewArchive, taskPins, pinnedSummaries, sidebarFacts }) {
  const { workstation, taskStatuses } = useContext(WorkspaceContext);
  const { newTaskLink, taskLink, toolsLink, memoryLink } = workstation;
  const [openArchiveTask, setOpenArchiveTask] = useState(null);
  const [workstationOpen, setWorkstationOpen] = useState(Boolean(queueOpen));
  const panelVisible = useSidebarVisible(open) && workstationOpen;
  const switchQueued = queueOpen ? bootstrap?.queue?.queuedCount : overviewQueuedCount ?? bootstrap?.queue?.queuedCount;
  // On the overview a folded queue's bootstrap is read once, so the overview's own snapshot,
  // which keeps refreshing, supplies both counts. Older workstations omit needsCheckCount.
  const switchChecks = (queueOpen ? undefined : overviewNeedsCheckCount) ?? bootstrap?.queue?.needsCheckCount ?? 0;
  useEffect(() => {
    if (!open) setOpenArchiveTask(null);
  }, [open]);
  const groups = new Map();
  const pinnedRows = new Map();
  const workstationKey = workstation.storageKey("");
  const summaries = pinnedSummaries?.uuid === bootstrap?.workstationUuid ? pinnedSummaries : undefined;
  const cached = [...(summaries?.tasks ?? [])].filter(([id]) => taskPins.isPinned(workstationKey, id));
  const recent = mergeSidebarRows(bootstrap?.tasks ?? [], cached, sidebarFacts);
  for (const { entry, stale, statusPending } of overviewTasks ? [] : recent.values()) {
    const project = projectNames.get(entry.projectId) ?? entry.projectId;
    const tool = statusPending ? "" : toolNames.get(entry.latestToolId) ?? entry.latestToolId ?? "";
    if (!matchesSidebarTask(taskSearch, entry.objective, project, tool)) continue;
    const pin = taskPins.row(workstationKey, entry.taskId);
    const label = pin.pinned ? `${entry.objective} · ${project}` : entry.objective;
    const title = stale ? `${label} · 状态待刷新` : label;
    const status = statusPending ? undefined : { taskId: entry.taskId, assignmentId: entry.latestAssignmentId,
      state: entry.latestCancelledAt ? "cancelled" : entry.latestState, updatedAt: entry.latestFinishedAt };
    const row = <TaskListRow key={pin.pinId} href={taskLink(entry.taskId)} title={title} {...pin}
      onNavigate={event => onNavigate(event, entry.taskId, false, "", status)}
      onArchive={onArchiveTask && (() => onArchiveTask(entry, () => setOpenArchiveTask(null)))}
      canArchive={statusPending ? undefined : entry.canArchive} busy={archiveBusy || stale}
      open={openArchiveTask === entry.taskId}
      onOpenChange={expanded => setOpenArchiveTask(expanded ? entry.taskId : null)}
      current={entry.taskId === taskId}>
      <span className="task-link-title">{entry.objective}</span>
      {tool && <small className="task-link-tool">{tool}</small>}
      {status && <TaskStatusIndicator store={taskStatuses} status={status} />}
    </TaskListRow>;
    if (pin.pinned) pinnedRows.set(pin.pinId, row);
    else {
      if (!groups.has(entry.projectId)) groups.set(entry.projectId, []);
      groups.get(entry.projectId).push(row);
    }
  }

  return (
    <aside className={`sidebar${open ? " is-open" : ""}`} id="task-sidebar" aria-label="任务侧栏"
      onClickCapture={event => {
        if (openArchiveTask && !event.target.closest("[data-archive-open]")) setOpenArchiveTask(null);
      }}>
      <div className="sidebar-header">
        <a href={overviewLink} className="brand" onClick={event => followLink(event, onOpenOverview)}>
          <BrandMark />Windrose
        </a>
        <SidebarCollapseButton />
      </div>
      <div className="sidebar-actions">
        <a ref={newTaskLinkRef} href={newTaskHref} className="new-task-button" aria-keyshortcuts={newTaskKeyshortcuts}
          onClick={event => followLink(event, onNewTask)}
          aria-current={!overviewActive && !taskId && !toolsPage && !memoryPage ? "page" : undefined}>
          <Plus size={16} aria-hidden="true" />新任务<kbd aria-hidden="true">{shortcutLabel(shortcuts.newTask)}</kbd>
        </a>
        {commandMenuTrigger}
        <a href={overviewLink} className="tools-nav" aria-current={overviewActive ? "page" : undefined}
          onClick={event => followLink(event, onOpenOverview)}>
          <LayoutDashboard size={16} aria-hidden="true" />总览
        </a>
      </div>
      <div className="sidebar-scroll">
        {(localEntry || bootstrap?.queue) && <details className="sidebar-workstation" open={workstationOpen}
          onToggle={event => {
            const open = event.currentTarget.open;
            setWorkstationOpen(open);
            // A hidden queue must not keep the overview polling it.
            if (!open && queueOpen) onQueueToggle(false);
          }}>
        <summary className="sidebar-workstation-switch" aria-label={`工作机：${targetLabel} · ${connection.label}${
          bootstrap?.queue ? ` · ${switchQueued} 条等待` : ""}${switchChecks ? ` · ${switchChecks} 条待核对` : ""}`}>
          <span className={`connection-dot connection-${connection.state}`} aria-hidden="true" />
          <span className="sidebar-workstation-name">{targetLabel}</span>
          {bootstrap?.queue && <span className="sidebar-workstation-queue" aria-hidden="true">
            {switchChecks > 0 && <span className="sidebar-workstation-checks">{switchChecks} 待核对</span>}
            队列 {switchQueued}
          </span>}
        </summary>
        <div className="sidebar-workstation-panel">
        {localEntry && <RemoteWorkstations directory={directory} load={loadDirectory} onSwitch={onSwitch} active={panelVisible} />}
        {bootstrap?.queue && <WorkstationQueue queue={bootstrap.queue} projectNames={projectNames} toolNames={toolNames}
          open={queueOpen} visible={panelVisible} onToggle={onQueueToggle} overviewQueuedCount={overviewQueuedCount}
          overviewNeedsCheckCount={overviewNeedsCheckCount} connection={connection} onNavigate={onNavigate} onCancel={onCancel}
          cancellingPath={cancellingPath} cancelDisabled={cancelDisabled} />}
        </div>
        </details>}
        <div className="sidebar-filter">{taskFilter}</div>
        {overviewActive && <PendingShortcutLinks commands={pending} newTaskLink={newTaskLink} className="tools-nav"
          onFollow={(event, anchor) => onNavigate(event, null, false, anchor)} />}
        {overviewTasks ?? <nav aria-label="最近任务">
          {bootstrap && !groups.size && !pinnedRows.size && <p className="muted sidebar-empty">
            {taskSearch ? "没有匹配的任务" : "暂无任务"}
          </p>}
          <PinnedSidebarTasks ids={taskPins.ids} rows={pinnedRows} />
          {[...groups].map(([id, rows]) => <section className="task-group" key={id}>
            <h2 className="group-heading">{projectNames.get(id) ?? id} <small>· {targetLabel}</small></h2>
            {rows}
          </section>)}
        </nav>}
      </div>
      {cancellationFeedback}
      <SidebarManageNav items={[
        { key: "tools", label: "工具", name: "工具", icon: Wrench, href: toolsLink, current: toolsPage,
          onClick: event => onNavigate(event, null, true) },
        onOpenMemory && { key: "memory", label: "记忆", name: inboxCount > 0 ? `记忆，${inboxCount} 条待审` : "记忆", icon: Brain,
          href: memoryLink, current: memoryPage, onClick: event => followLink(event, onOpenMemory),
          badge: inboxCount > 0 && <span className="memory-badge" aria-hidden="true">{inboxCount}</span> },
        onManageProjects && { key: "projects", label: "项目", name: "项目管理", icon: FolderOpen, dialog: true, onClick: onManageProjects },
        { key: "history", label: "历史", name: historyTitle, icon: History, dialog: true, buttonRef: historyButtonRef,
          disabled: !onOpenHistory, onClick: onOpenHistory },
        (onOpenArchive ?? onOpenOverviewArchive) && { key: "archive", label: "归档", name: "已归档任务", icon: Archive, dialog: true,
          onClick: onOpenArchive ?? onOpenOverviewArchive },
      ]} />
      <footer className="sidebar-footer">
        <span className={`connection ${connection.state}`} role="status">
          <span className="connection-dot" aria-hidden="true" />{connection.label}
        </span>
        {!localEntry && directory?.session && <GatewayLogout />}
        <ThemeToggle />
      </footer>
    </aside>
  );
}
