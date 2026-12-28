import { dispatchTargets } from "./dispatch-targets.js";
import Plus from "lucide-react/icons/plus";
import React from "react";
import { TaskListRow } from "./task-list-row.jsx";
import { PinnedSidebarTasks } from "./sidebar-task-pins.jsx";
import { ProjectGroupHeading } from "./project-group-heading.jsx";
import { SidebarProjectGroups } from "./sidebar-project-groups.jsx";
import { ProjectTaskRows } from "./project-task-rows.jsx";
import { mergeSidebarRows } from "./sidebar-task-order.js";
import { followLink, matchesSidebarTask, taskDisplayTitle, TaskStatusIndicator, useSidebarTaskSearch } from "./workspace-navigation.jsx";

// The task list decides which tasks show and their order. A task that is also in a section
// keeps that richer row, which knows its result and queue position.
export function sidebarRecentTasks(snapshot) {
  const sectionItems = new Map();
  for (const section of ["attention", "active", "delivered"]) {
    for (const item of snapshot.sections[section]?.items ?? []) {
      if (!sectionItems.has(item.taskId)) sectionItems.set(item.taskId, item);
    }
  }
  return snapshot.tasks.map(task => sectionItems.get(task.taskId) ?? task);
}

function OverviewSidebarRow({
  workstation, item, statusPending, title, taskTitle, anchor, href, pinId, pinned, archiveUuid, archiveBusy, archiveOpen,
  onOpenTask, onArchive, onArchiveOpenChange, onTogglePin, taskMenu, newTask,
}) {
  return <TaskListRow title={title} pinId={pinId} pinned={pinned}
    canArchive={statusPending ? undefined : item.canArchive} busy={archiveBusy} open={archiveOpen}
    onArchive={archiveUuid ? () => onArchive(workstation, item, archiveUuid) : undefined}
    onOpenChange={expanded => onArchiveOpenChange("sidebar", workstation.key, archiveUuid, item.taskId, expanded)}
    onTogglePin={event => onTogglePin(workstation.key, item.taskId, event)}
    menu={overviewRowMenu({ workstation, item, statusPending, taskTitle, archiveUuid, archiveBusy, taskMenu, newTask })}
    href={href}
    onNavigate={event => followLink(event, () => onOpenTask(workstation.key, item.taskId, anchor, null, statusPending ? undefined : item))}>
    <span className="task-link-title">{taskTitle}</span>
    {!statusPending && item.toolName && <small className="task-link-tool">{item.toolName}</small>}
    {!statusPending && <TaskStatusIndicator store={workstation.taskStatuses} status={item} />}
  </TaskListRow>;
}

// Rename, merge and delete for an overview row or card; they need the workstation's identity.
// Merging opens the task on its workstation, where the merge dialog does the rest.
export function overviewRowMenu({ workstation, item, statusPending, taskTitle, archiveUuid, archiveBusy, taskMenu, newTask }) {
  if (!taskMenu) return newTask ? { newTask } : undefined;
  const blocked = !statusPending && item.canArchive === false;
  return {
    newTask,
    rename: archiveUuid && !item.pinnedSummaryStale && taskMenu.canRename(workstation.key) ? {
      title: taskTitle, savedTitle: item.title ?? null, disabled: archiveBusy,
      save: (title, expectedTitle) => taskMenu.rename(workstation, item, archiveUuid, title, expectedTitle),
    } : undefined,
    merge: archiveUuid && !statusPending && !item.pinnedSummaryStale && (item.lifecycle ?? "active") === "active" && taskMenu.canMerge?.(workstation.key)
      ? { disabled: archiveBusy, run: () => taskMenu.merge(workstation, item) } : undefined,
    remove: archiveUuid ? { blocked, disabled: archiveBusy || blocked, run: () => taskMenu.remove(workstation, item, archiveUuid) } : undefined,
  };
}

export function OverviewTaskNavigation({ workstations, snapshots, displaySnapshots, pinnedSummaries, getLifecycleFacts, taskHref, onOpenTask, onNewTask,
  archiveState, onArchive, onArchiveOpenChange, taskPins, onTogglePin, taskMenu }) {
  const taskSearch = useSidebarTaskSearch();
  const pinnedRows = new Map();
  const groups = workstations.map(workstation => {
    const snapshot = snapshots.get(workstation.key);
    if (!snapshot) return null;
    const { tools } = snapshot;
    const projectList = dispatchTargets(snapshot);
    const assistant = projectList.find(project => project.kind === "assistant");
    const summaries = pinnedSummaries.get(workstation.key);
    const pinned = summaries?.uuid === snapshot.workstationUuid ? summaries : undefined;
    const cached = [...(pinned?.tasks ?? [])].filter(([id]) => taskPins.isPinned(workstation.key, id));
    const rows = mergeSidebarRows(sidebarRecentTasks(snapshot), cached, getLifecycleFacts(snapshot.workstationUuid));
    const displayByEntry = displaySnapshots.get(workstation.key)?.displayByEntry;
    const projects = new Map();
    if (assistant) projects.set(assistant.id, { name: assistant.name, rows: [] });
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
      const project = projectList.find(target => target.id === item.projectId)?.name ?? item.projectName ?? item.projectId;
      const tool = statusPending ? "" : item.toolName ?? item.toolId;
      if (!matchesSidebarTask(taskSearch, item, project, tool)) continue;
      const pin = taskPins.rowState(workstation.key, item.taskId);
      const anchor = statusPending ? "" : item.resultId ? `result-${item.resultId}`
        : item.assignmentId ? `assignment-${item.assignmentId}` : "";
      const taskTitle = taskDisplayTitle(item);
      const label = pin.pinned ? `${taskTitle} · ${project} · ${workstation.name}` : taskTitle;
      const title = stale ? `${label} · 状态待刷新` : label;
      const row = <OverviewSidebarRow key={pin.pinId} pinId={pin.pinId} pinned={pin.pinned}
        {...{ workstation, item, statusPending, title, taskTitle, anchor, onOpenTask, onArchive, onArchiveOpenChange, onTogglePin, taskMenu }}
        newTask={onNewTask && { label: `在「${project}」新建任务`,
          run: () => onNewTask(workstation.key, item.projectId, item.projectId === assistant?.id ? "assistant" : undefined) }}
        {...archiveState("sidebar", workstation, item, snapshot.workstationUuid)}
        href={taskHref(workstation.key, item.taskId, anchor)} />;
      if (pin.pinned) pinnedRows.set(pin.pinId, row);
      else {
        if (!projects.has(item.projectId)) projects.set(item.projectId, { name: project, rows: [] });
        projects.get(item.projectId).rows.push(row);
      }
    }
    if (!projects.size) return null;
    return { hasTasks: [...projects.values()].some(project => project.rows.length > 0), content: <section key={workstation.key} className="sidebar-machine-group">
      <h2 className="sidebar-machine-heading">{workstation.name}</h2>
      <SidebarProjectGroups scope={workstation.key} projectIds={projectList.map(project => project.id)}
        groups={projects}>{(id, project, reorder) => <>
        <ProjectGroupHeading as="h3" reorder={reorder}
          newTask={onNewTask && (() => onNewTask(workstation.key, id, id === assistant?.id ? "assistant" : undefined))}><span className="group-heading-name" title={project.name}>{project.name}</span>
          {assistant && <button type="button" className="quiet group-new-task" aria-label={`在${workstation.name}的${project.name}新建任务`}
            onClick={() => onNewTask?.(workstation.key, id, id === assistant.id ? "assistant" : undefined)}><Plus size={14} aria-hidden="true" /></button>}
        </ProjectGroupHeading>
        <ProjectTaskRows id={`${workstation.key}${id}`} rows={project.rows} />
      </>}</SidebarProjectGroups>
    </section> };
  });
  return <nav className="overview-side-tasks" aria-label="按工作机和项目查看任务">
    {taskSearch && snapshots.size > 0 && !groups.some(group => group?.hasTasks) && !pinnedRows.size && <p className="muted">没有匹配的任务</p>}
    <PinnedSidebarTasks ids={taskPins.ids} rows={pinnedRows} />
    {groups.map(group => group?.content)}
  </nav>;
}
