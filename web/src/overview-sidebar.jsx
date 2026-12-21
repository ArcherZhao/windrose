import React from "react";
import { TaskListRow } from "./task-list-row.jsx";
import { PinnedSidebarTasks } from "./sidebar-task-pins.jsx";
import { mergeSidebarRows } from "./sidebar-task-order.js";
import { followLink, matchesSidebarTask, taskDisplayTitle, TaskStatusIndicator, useSidebarTaskSearch } from "./workspace-navigation.jsx";

export const sidebarRecentTasks = snapshot => ["attention", "active", "delivered"].flatMap(section => snapshot.sections[section]?.items ?? []);

function OverviewSidebarRow({
  workstation, item, statusPending, title, taskTitle, anchor, href, pinId, pinned, archiveUuid, archiveBusy, archiveOpen,
  onOpenTask, onArchive, onArchiveOpenChange, onTogglePin,
}) {
  return <TaskListRow title={title} pinId={pinId} pinned={pinned}
    canArchive={statusPending ? undefined : item.canArchive} busy={archiveBusy} open={archiveOpen}
    onArchive={archiveUuid ? () => onArchive(workstation, item, archiveUuid) : undefined}
    onOpenChange={expanded => onArchiveOpenChange("sidebar", workstation.key, archiveUuid, item.taskId, expanded)}
    onTogglePin={event => onTogglePin(workstation.key, item.taskId, event)}
    href={href}
    onNavigate={event => followLink(event, () => onOpenTask(workstation.key, item.taskId, anchor, null, statusPending ? undefined : item))}>
    <span className="task-link-title">{taskTitle}</span>
    {!statusPending && item.toolName && <small className="task-link-tool">{item.toolName}</small>}
    {!statusPending && <TaskStatusIndicator store={workstation.taskStatuses} status={item} />}
  </TaskListRow>;
}

export function OverviewTaskNavigation({ workstations, snapshots, displaySnapshots, pinnedSummaries, getLifecycleFacts, taskHref, onOpenTask,
  archiveState, onArchive, onArchiveOpenChange, taskPins, onTogglePin }) {
  const taskSearch = useSidebarTaskSearch();
  const pinnedRows = new Map();
  const groups = workstations.map(workstation => {
    const snapshot = snapshots.get(workstation.key);
    if (!snapshot) return null;
    const { projects: projectList, tools } = snapshot;
    const summaries = pinnedSummaries.get(workstation.key);
    const pinned = summaries?.uuid === snapshot.workstationUuid ? summaries : undefined;
    const cached = [...(pinned?.tasks ?? [])].filter(([id]) => taskPins.isPinned(workstation.key, id));
    const rows = mergeSidebarRows(sidebarRecentTasks(snapshot), cached, getLifecycleFacts(snapshot.workstationUuid));
    const displayByEntry = displaySnapshots.get(workstation.key)?.displayByEntry;
    const projects = new Map();
    for (const { entry, stale, statusPending } of rows.values()) {
      const display = displayByEntry?.get(entry) ?? entry;
      const item = entry.assignmentId !== undefined ? (display.pinnedSummaryStale === stale ? display : { ...display, pinnedSummaryStale: stale }) : {
        ...entry,
        projectName: projectList?.find(project => project.id === entry.projectId)?.name,
        toolId: entry.latestToolId,
        toolName: tools?.find(tool => tool.id === entry.latestToolId)?.name ?? entry.latestToolId,
        assignmentId: entry.latestAssignmentId,
        state: entry.latestCancelledAt ? "cancelled" : entry.latestState,
        updatedAt: entry.latestFinishedAt,
        pinnedSummaryStale: stale,
      };
      const project = item.projectName ?? item.projectId;
      const tool = statusPending ? "" : item.toolName ?? item.toolId;
      if (!matchesSidebarTask(taskSearch, item, project, tool)) continue;
      const pin = taskPins.rowState(workstation.key, item.taskId);
      const anchor = statusPending ? "" : item.resultId ? `result-${item.resultId}`
        : item.assignmentId ? `assignment-${item.assignmentId}` : "";
      const taskTitle = taskDisplayTitle(item);
      const label = pin.pinned ? `${taskTitle} · ${project} · ${workstation.name}` : taskTitle;
      const title = stale ? `${label} · 状态待刷新` : label;
      const row = <OverviewSidebarRow key={pin.pinId} pinId={pin.pinId} pinned={pin.pinned}
        {...{ workstation, item, statusPending, title, taskTitle, anchor, onOpenTask, onArchive, onArchiveOpenChange, onTogglePin }}
        {...archiveState("sidebar", workstation, item, snapshot.workstationUuid)}
        href={taskHref(workstation.key, item.taskId, anchor)} />;
      if (pin.pinned) pinnedRows.set(pin.pinId, row);
      else {
        if (!projects.has(item.projectId)) projects.set(item.projectId, { name: project, rows: [] });
        projects.get(item.projectId).rows.push(row);
      }
    }
    if (!projects.size) return null;
    return <section key={workstation.key} className="sidebar-machine-group">
      <h2 className="sidebar-machine-heading">{workstation.name}</h2>
      {[...projects].map(([id, project]) => <section key={id} className="task-group">
        <h3 className="group-heading">{project.name}</h3>
        {project.rows}
      </section>)}
    </section>;
  });
  return <nav className="overview-side-tasks" aria-label="按工作机和项目查看任务">
    {taskSearch && snapshots.size > 0 && !groups.some(Boolean) && !pinnedRows.size && <p className="muted">没有匹配的任务</p>}
    <PinnedSidebarTasks ids={taskPins.ids} rows={pinnedRows} />
    {groups}
  </nav>;
}
