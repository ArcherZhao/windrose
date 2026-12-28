import React from "react";
import { useExpandedProject, useSidebarTaskSearch } from "./workspace-navigation.jsx";

const foldedCount = 10;

// A sidebar project's tasks, newest message first. Long projects fold to the first few
// plus the open task, which keeps its highlight and actions. A search always shows every match.
export function ProjectTaskRows({ id, rows }) {
  const searching = Boolean(useSidebarTaskSearch());
  const [expanded, setExpanded] = useExpandedProject(id);
  const folded = rows.filter((row, index) => index < foldedCount || row.props.current);
  if (searching || folded.length === rows.length) return rows;
  return <>
    {expanded ? rows : folded}
    <button type="button" className="quiet group-show-all" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? "收起" : `展开全部 ${rows.length} 条`}
    </button>
  </>;
}
