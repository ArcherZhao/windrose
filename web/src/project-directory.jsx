import React, { useEffect, useState } from "react";
import ChevronRight from "lucide-react/icons/chevron-right";
import Copy from "lucide-react/icons/copy";
import FileIcon from "lucide-react/icons/file";
import FileText from "lucide-react/icons/file-text";
import Folder from "lucide-react/icons/folder";
import { isMarkdownPath } from "./document-links.js";
import "./project-directory.css";

// Remembers the open directories per project until the page reloads.
const openDirectories = new Map();

function Level({ path, tree }) {
  const [state, setState] = useState({});
  const { projectId, read, serial, expanded, onToggle, onOpen, onCopy } = tree;
  useEffect(() => {
    const controller = new AbortController();
    read(`/api/projects/${encodeURIComponent(projectId)}/directory?${new URLSearchParams({ path })}`, controller.signal)
      .then(data => setState({ data }), error => !controller.signal.aborted && setState({ error: error.message }));
    return () => controller.abort();
  }, [read, projectId, path, serial]);
  const { data, error } = state;
  if (error) return <p role="alert">{error}</p>;
  if (!data) return <p className="muted" role="status">正在读取…</p>;
  if (!data.entries.length) return <p className="muted">{data.truncated ? "读取超时，请刷新重试。" : "没有可显示的文件。"}</p>;
  return <>
    <ul className="directory-level">{data.entries.map(({ name, kind }) => {
      const full = path ? `${path}/${name}` : name;
      if (kind === "directory") {
        const open = expanded.has(full);
        return <li key={name}>
          <button type="button" className="directory-row" aria-expanded={open} onClick={() => onToggle(full)}>
            <ChevronRight size={13} aria-hidden="true" className="directory-chevron" /><Folder size={14} aria-hidden="true" /><span>{name}</span>
          </button>
          {open && <Level path={full} tree={tree} />}
        </li>;
      }
      if (isMarkdownPath(name)) return <li key={name}>
        <button type="button" className="directory-row directory-file" onClick={event => onOpen(full, event.currentTarget)}>
          <FileText size={14} aria-hidden="true" /><span>{name}</span></button>
      </li>;
      return <li key={name}><div className="directory-row directory-file directory-other">
        <FileIcon size={14} aria-hidden="true" /><span>{name}</span>
        <button type="button" className="quiet" aria-label={`复制路径 ${full}`} title="复制路径" onClick={() => onCopy(full)}>
          <Copy size={13} aria-hidden="true" /></button>
      </div></li>;
    })}</ul>
    {data.truncated && <p className="muted">文件较多，仅列出前 {data.entries.length} 项。</p>}
  </>;
}

export default function ProjectDirectory({ read, projectId, scope, onOpen, onCopy }) {
  const key = JSON.stringify([scope, projectId]);
  const [expanded, setExpanded] = useState(() => openDirectories.get(key) ?? new Set());
  const [serial, setSerial] = useState(0);
  useEffect(() => { openDirectories.set(key, expanded); }, [key, expanded]);
  function toggle(path) {
    setExpanded(current => {
      const next = new Set(current);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  }
  return <div className="project-directory">
    <div className="project-directory-bar"><p className="muted">可打开 Markdown，其他文件可复制路径。</p>
      <button type="button" className="quiet" onClick={() => setSerial(serial + 1)}>刷新</button></div>
    <Level path="" tree={{ projectId, read, serial, expanded, onToggle: toggle, onOpen, onCopy }} />
  </div>;
}
