import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { TaskCard } from "../../web/src/workspace-overview.jsx";
import "./style.css";

function taskHref(workstationKey, taskId, anchor) {
  return `/?workstation=${encodeURIComponent(workstationKey)}&task=${encodeURIComponent(taskId)}${anchor}`;
}

function Overview({ snapshot, actions }) {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(null);
  const query = filter.toLocaleLowerCase();
  const rows = snapshot.rows.filter(({ item }) =>
    (item.title ?? item.objective).toLocaleLowerCase().includes(query));
  function archiveRow(_surface, workstation, item) {
    const key = JSON.stringify([workstation.key, item.taskId]);
    return {
      canArchive: item.canArchive,
      busy: snapshot.busy || item.pinnedSummaryStale,
      open: expanded === key,
      onOpenChange: open => setExpanded(open ? key : null),
      onArchive: () => actions.archive(key),
      pinned: item.pinned,
      onTogglePin: () => actions.pin(key),
    };
  }
  function open(_element, workstationKey, taskId) {
    actions.open(JSON.stringify([workstationKey, taskId]));
  }
  return <main className="workspace-overview bench-overview">
    <h1>任务总览</h1>
    <label className="bench-filter" htmlFor="filter">
      筛选任务
      <input id="filter" value={filter} onChange={event => setFilter(event.target.value)} />
    </label>
    <ul className="overview-list">
      {rows.map(row =>
        <TaskCard key={row.key} rowKey={row.key} day={snapshot.day} {...row}
          open={open} taskHref={taskHref} archiveRow={archiveRow} />)}
    </ul>
  </main>;
}

export function mount(root, initial, actions) {
  const app = createRoot(root);
  function update(next, sync = false) {
    const render = () => app.render(<Overview snapshot={next} actions={actions} />);
    if (sync) flushSync(render);
    else render();
  }
  update(initial, true);
  return update;
}
