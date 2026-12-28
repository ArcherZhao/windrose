import React, { createContext, useContext, useState, useSyncExternalStore } from "react";
import Search from "lucide-react/icons/search";
import { shortcutAria, shortcuts } from "./keyboard-shortcuts.js";
import { statusNames } from "./task-status.js";
import { canRestoreCommand } from "./pending-commands.js";

export const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function historyLabel(workstation) {
  return workstation.instanceId ? "当前工作机历史" : "本机历史";
}

export function historyFromLocation() {
  return new URLSearchParams(location.search).has("history");
}

export const overviewLink = "/";
export const chooseWorkstationLink = "/?new=choose";
export const newTaskKeyshortcuts = shortcutAria(shortcuts.newTask);

const SidebarFilterContext = createContext(null);

export function SidebarFilterProvider({ children }) {
  const [filter, setFilter] = useState("");
  // Kept above both sidebars, so opening a task from the overview does not fold its project again.
  const [expandedProjects, setExpandedProjects] = useState(() => new Set());
  const value = React.useMemo(() => ({ filter, setFilter, expandedProjects, setExpandedProjects }), [filter, expandedProjects]);
  return <SidebarFilterContext.Provider value={value}>{children}</SidebarFilterContext.Provider>;
}

export function useSidebarTaskSearch() {
  return useContext(SidebarFilterContext).filter.trim().toLocaleLowerCase();
}

export function useExpandedProject(id) {
  const { expandedProjects, setExpandedProjects } = useContext(SidebarFilterContext);
  return [expandedProjects.has(id), expanded => setExpandedProjects(previous => {
    const next = new Set(previous);
    if (expanded) next.add(id);
    else next.delete(id);
    return next;
  })];
}

export function SidebarTaskFilter() {
  const { filter, setFilter } = useContext(SidebarFilterContext);
  return <label className="task-search">
    <span className="sr-only">筛选最近任务</span>
    <Search className="search-mark" size={14} aria-hidden="true" />
    <input type="search" value={filter} onChange={event => setFilter(event.target.value)}
      placeholder="筛选最近任务" />
  </label>;
}

export function workspaceView(gateway = false) {
  const query = new URLSearchParams(location.search);
  if (query.get("new") === "choose" || (gateway && location.pathname === "/" &&
    ["new", "tools", "memory", "import"].some(key => query.has(key)))) return "choose";
  if (gateway && location.pathname === "/") return "overview";
  return ["task", "tools", "memory", "pa", "history", "new", "import"].some(key => query.has(key)) ? "workstation" : "overview";
}

export function followLink(event, action) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  action();
}

export function workstationUnavailable(status) {
  return status === "offline" || status === "access-lost" || status === "busy-unverified";
}

const workstationStatusNames = {
  online: "在线",
  offline: "暂不可达",
  "access-lost": "访问受限",
  busy: "请求繁忙",
  "busy-unverified": "请求繁忙",
  loading: "正在读取",
  unknown: "状态未知",
};

export function WorkstationPicker({ entries, value, onChange, disabled }) {
  return <div className="workstation-picker">
    <span aria-hidden="true">工作机</span>
    <div className="workstation-button-strip" role="group" aria-label="工作机">
      {entries.map(({ key, name, status = "unknown" }) => <button type="button" key={key}
        aria-label={`${name} ${workstationStatusNames[status]}`} aria-pressed={key === value}
        disabled={disabled || workstationUnavailable(status)}
        onClick={() => { if (key !== value) onChange(key); }}>
        <span className="workstation-status-dot" data-state={status === "busy-unverified" ? "busy" : status} aria-hidden="true" />
        <span className="workstation-option-name">{name}</span>
      </button>)}
    </div>
  </div>;
}

export function taskDisplayTitle(task) {
  return task?.title ?? task?.objective;
}

export function matchesSidebarTask(search, task, project, tool) {
  return !search || [task.title, task.objective, project, tool].some(value => value?.toLocaleLowerCase().includes(search));
}

export function TaskStatusIndicator({ store, status }) {
  const snapshot = () => store.indicator(status);
  const indicator = useSyncExternalStore(store.subscribe, snapshot);
  const label = statusNames[status.state];
  return <>
    {indicator && <span className={`task-status-dot ${indicator}`} title={label} aria-hidden="true" />}
    {label && <span className="sr-only">{label}</span>}
  </>;
}

export const pendingGroups = [
  { anchor: "pending-receipts", heading: "待核对提交", shortcut: "核对提交结果", recoverable: false },
  { anchor: "pending-recovery", heading: "待恢复派发", shortcut: "恢复派发草稿", recoverable: true },
];

export function PendingShortcutLinks({ commands, newTaskLink, targetName, onFollow, className }) {
  return pendingGroups.map(group => {
    const count = commands.filter(command => canRestoreCommand(command) === group.recoverable).length;
    return count > 0 && <a className={className} key={group.anchor} href={`${newTaskLink}#${group.anchor}`}
      onClick={event => onFollow(event, group.anchor)}>
      {targetName && `${targetName} · `}{group.shortcut}（{count}）
    </a>;
  });
}

export function documentUrl() {
  return location.pathname + location.search + location.hash;
}

export function GatewayLogout() {
  return <form method="POST" action="/logout">
    <button type="submit" className="tools-nav">退出登录</button>
  </form>;
}
