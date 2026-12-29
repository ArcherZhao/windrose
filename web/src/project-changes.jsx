import React, { useEffect, useMemo, useState } from "react";
import { changeRows, changeTotals, rootLabel } from "./project-changes-model.js";
import { isMarkdownPath } from "./document-links.js";
import "./project-changes.css";

const rowStep = 1000;
const statusNames = { A: "新增", M: "修改", D: "删除", T: "类型变化", U: "有冲突" };
const signs = { add: "+", remove: "−" };
// Remembers the last directory, comparison and open files per project until the page reloads.
const choices = new Map();
const openFiles = new Map();

function requestPath(projectId, suffix, query) {
  const parameters = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined));
  return `/api/projects/${encodeURIComponent(projectId)}/changes${suffix}?${parameters}`;
}

function Rows({ content }) {
  const [limit, setLimit] = useState(rowStep);
  const rows = useMemo(() => changeRows(content), [content]);
  if (!rows.length) return <p className="muted">{content.kind === "added" ? "空文件。" : "没有内容差异，可能只改了文件权限。"}</p>;
  return <>
    <div className="change-lines" tabIndex={0} role="group" aria-label="差异内容">
      <div>{rows.slice(0, limit).map((row, index) => <div key={index} className="change-line" data-type={row.type}>
        <span className="change-number" aria-hidden="true">{row.before}</span>
        <span className="change-number" aria-hidden="true">{row.after}</span>
        <span className="change-sign">{signs[row.type]}</span>
        <code>{row.text}</code>
      </div>)}</div>
    </div>
    {rows.length > limit && <button type="button" className="quiet" onClick={() => setLimit(limit + rowStep)}>
      显示更多（还有 {rows.length - limit} 行）</button>}
  </>;
}

function FileContent({ read, path, onStale }) {
  const [state, setState] = useState({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    read(path, controller.signal).then(content => setState({ content }), error => {
      if (controller.signal.aborted) return;
      if (error.errorCode === "PROJECT_CHANGES_STALE") onStale();
      else setState({ error: error.message });
    });
    return () => controller.abort();
  }, [read, path, attempt]);
  if (state.error) return <p role="status">{state.error} <button type="button" className="quiet" onClick={() => {
    setState({});
    setAttempt(attempt + 1);
  }}>重试</button></p>;
  if (!state.content) return <p className="muted" role="status">正在读取…</p>;
  return state.content.kind === "notice" ? <p className="muted">{state.content.text}</p> : <Rows content={state.content} />;
}

function FileChange({ file, open, onToggle, onRead, children }) {
  const directory = file.path.endsWith("/");
  return <li>
    <div className="change-row"><button type="button" className="change-file" aria-expanded={directory ? undefined : open} disabled={directory}
      title={directory ? `${file.path}（嵌套的 Git 仓库）` : file.path} onClick={onToggle}>
      <span className="change-status" data-status={file.status} title={file.untracked ? "未跟踪的新文件" : statusNames[file.status]}>
        {file.untracked ? "新" : file.status}</span>
      <span className="change-path">{file.path}</span>
      {file.added !== null && <span className="change-counts"><span>+{file.added}</span> <span>−{file.removed}</span></span>}
      {file.binary && <span className="muted">二进制</span>}
      {file.unverified && <span className="muted">无法核验</span>}
    </button>
    {onRead && <button type="button" className="quiet" aria-label={`阅读 ${file.path}`} onClick={event => onRead(event.currentTarget)}>阅读</button>}
    </div>
    {open && !directory && children}
  </li>;
}

// The part of a listed directory's path below the project, or null when it lies outside.
function projectRelative(project, root) {
  if (root === project) return "";
  return root.startsWith(project + "/") ? root.slice(project.length + 1) + "/" : null;
}

function Changes({ data, serial, projectId, read, expanded, onToggle, onBase, onStale, onOpenDocument }) {
  const { root, selected } = data;
  const inProject = projectRelative(data.roots[0].path, root);
  const totals = useMemo(() => changeTotals(selected.files), [selected]);
  const { base, baseCommit, files, mainLabel } = selected;
  return <>
    {mainLabel !== null && <div className="change-bases" role="group" aria-label="对比基准">
      <button type="button" className="quiet" aria-pressed={base === "head"} onClick={() => onBase("head")}>未提交</button>
      <button type="button" className="quiet" aria-pressed={base === "main"} onClick={() => onBase("main")}>相对 {mainLabel}</button>
    </div>}
    {files.length > 0 ? <p className="change-total">{files.length} 个文件 <span className="change-counts">
      <span>+{totals.added}</span> <span>−{totals.removed}</span></span>{totals.untracked && "（不含未跟踪文件）"}</p>
      : <p className="muted">{base === "main" ? `与 ${mainLabel} 的分叉点相比没有改动。` : "没有未提交的改动。"}</p>}
    {!files.length && base === "head" && selected.ahead && <p>此工作树有已提交的改动。{" "}
      <button type="button" className="quiet" onClick={() => onBase("main")}>查看相对 {mainLabel} 的改动</button></p>}
    <ul className="change-files">{files.map(file => <FileChange key={file.path} file={file} open={expanded.has(file.path)}
      onToggle={() => onToggle(file.path)}
      onRead={inProject !== null && file.status !== "D" && isMarkdownPath(file.path)
        ? trigger => onOpenDocument(inProject + file.path, trigger) : undefined}>
      <FileContent key={serial} read={read} onStale={onStale}
        path={requestPath(projectId, "/file", { root, baseCommit, path: file.path })} />
    </FileChange>)}</ul>
    {selected.truncated && <p className="muted">改动较多，仅列出前 {files.length} 个文件。</p>}
    {selected.omitted > 0 && <p className="muted">已省略 {selected.omitted} 个私有或无法核验的文件。</p>}
  </>;
}

export default function ProjectChanges({ read, projectId, scope, onOpenDocument }) {
  const key = JSON.stringify([scope, projectId]);
  const [choice, setChoice] = useState(() => choices.get(key) ?? {});
  const [serial, setSerial] = useState(0);
  const [state, setState] = useState({});
  const [message, setMessage] = useState("");
  const [expanded, setExpanded] = useState(() => openFiles.get(key) ?? new Set());
  useEffect(() => { openFiles.set(key, expanded); }, [key, expanded]);

  function choose(next) {
    choices.set(key, next);
    setChoice(next);
    setExpanded(new Set());
    setState(current => ({ roots: current.roots }));
  }
  function refresh() {
    setState(current => ({ ...current, error: undefined }));
    setSerial(value => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    read(requestPath(projectId, "", choice), controller.signal).then(data => {
      setState({ data, roots: data, serial });
    }, error => {
      if (controller.signal.aborted) return;
      if (error.errorCode === "PROJECT_CHANGES_ROOT_MISSING" && choice.root) {
        setMessage("所选目录已不存在，已回到项目目录。");
        choose({});
      } else setState(current => ({ roots: current.roots, error: error.message }));
    });
    return () => controller.abort();
  }, [read, projectId, choice, serial]);

  const { data, roots: listing, error } = state;
  return <div className="project-changes-body">
    <p className="muted">目录当前状态，可能包含其他会话或手动修改。</p>
    <div className="change-toolbar">
      {listing && <select aria-label="目录" value={choice.root ?? listing.roots[0].path}
        title={choice.root ?? listing.roots[0].path} onChange={event => {
          setMessage("");
          choose({ root: event.target.value });
        }}>{listing.roots.map(root => <option key={root.path} value={root.path} disabled={!root.available} title={root.path}>
          {rootLabel(root)}</option>)}</select>}
      <button type="button" className="quiet" onClick={() => { setMessage(""); refresh(); }}>{error ? "重试" : "刷新"}</button>
    </div>
    {listing?.hiddenWorktrees > 0 && <p className="muted">另有 {listing.hiddenWorktrees} 个项目目录外的工作树，远程入口未开放。</p>}
    {message && <p role="status">{message}</p>}
    {error ? <>
      <p role="alert">{error}</p>
      {choice.root && <div><button type="button" className="quiet" onClick={() => choose({})}>回到项目目录</button></div>}
    </>
      : !data ? <p className="muted" role="status">正在读取改动…</p>
      : !data.selected ? <p className="muted">所选目录不是 Git 仓库。</p>
      : <Changes data={data} serial={state.serial} projectId={projectId} read={read} expanded={expanded} onStale={refresh} onOpenDocument={onOpenDocument}
        onBase={base => choose({ ...choice, base })}
        onToggle={path => setExpanded(current => {
          const next = new Set(current);
          if (!next.delete(path)) next.add(path);
          return next;
        })} />}
  </div>;
}
