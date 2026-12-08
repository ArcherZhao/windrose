import React, { useId, useState } from "react";
import ChevronDown from "lucide-react/icons/chevron-down";

export function WorkspaceNotice({ title, tone = "status", action, children }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return <div className="workspace-notice" data-tone={tone}>
    <div className="workspace-notice-line">
      {children
        ? <button type="button" className="quiet workspace-notice-title" aria-label={title}
            aria-expanded={expanded} aria-controls={detailsId}
            onClick={() => setExpanded(value => !value)}>
            <ChevronDown size={14} aria-hidden="true" />
            <span role={tone === "error" ? "alert" : "status"}>{title}</span>
          </button>
        : <span className="workspace-notice-title" role={tone === "error" ? "alert" : "status"}>{title}</span>}
      {action}
    </div>
    {children && <div id={detailsId} className="workspace-notice-details" hidden={!expanded}>{children}</div>}
  </div>;
}
