import React, { useRef, useState } from "react";
import { diffLines } from "diff";
import { TextPages } from "./handoff-preview.jsx";
import { useMemoryResource, writeMemory } from "./memory-client.js";
import "./memory.css";

const sections = { changes: "近期动态", files: "记忆文件", maintenance: "状态与维护" };
const actorLabels = { consolidator: "后台整编", pa: "个人助理", user: "人工编辑", revert: "撤回" };
const topicName = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const fileName = path => path.replace(/^(?:system|projects\/[^/]+)\//u, "");

function LoadState({ result, onRetry }) {
  if (!result) return <p role="status">正在读取…</p>;
  if (!result.error) return null;
  return <div><p role="alert">{result.error.message}</p>
    <button type="button" className="quiet" onClick={onRetry}>重新读取</button></div>;
}

function useMemoryWrite(access, changed) {
  const [notice, setNotice] = useState(null);
  const inFlight = useRef(false);
  async function write(path, body, success) {
    if (inFlight.current) return null;
    inFlight.current = true;
    setNotice({ pending: true });
    try {
      const result = await writeMemory(access, path, body).finally(() => { inFlight.current = false; });
      setNotice({ text: success });
      changed();
      return result;
    } catch (error) {
      setNotice({ error: error.message });
      return null;
    }
  }
  return { write, notice, pending: notice?.pending === true };
}

function WriteNotice({ notice }) {
  if (notice?.error) return <p role="alert" className="notice">{notice.error}</p>;
  if (notice?.pending) return <p role="status">正在等待工作机确认…</p>;
  return notice?.text ? <p role="status">{notice.text}</p> : null;
}

function FileDiff({ before, after }) {
  return <pre className="memory-diff">{diffLines(before ?? "", after ?? "").map((part, index) => part.added ? <ins key={index}>{part.value}</ins>
    : part.removed ? <del key={index}>{part.value}</del> : <span key={index}>{part.value}</span>)}</pre>;
}

function MemoryChange({ change, projectName, writable, pending, onOpen, onRevert }) {
  const [open, setOpen] = useState(false);
  const { files, laterChanges } = change;
  // Files of a project that is no longer registered cannot be opened from here.
  const editable = path => !path.startsWith("projects/") || Boolean(change.projectId);
  return <li>
    <details className="memory-change" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <strong>{change.summary}</strong>
        <span className="muted">{[actorLabels[change.actor] ?? change.actor, projectName,
          new Date(change.createdAt).toLocaleString(), files.map(file => fileName(file.path)).join("、")].filter(Boolean).join(" · ")}</span>
      </summary>
      {open && files.map(file => <section key={file.path} aria-label={`${fileName(file.path)} 的变更`}>
        <div className="memory-row"><h3>{fileName(file.path)}</h3>
          {editable(file.path) && file.afterContent !== null && <button type="button" className="quiet"
            onClick={() => onOpen(file.path, file.path.startsWith("projects/") ? change.projectId : "")}>编辑文件</button>}
        </div>
        <FileDiff before={file.beforeContent} after={file.afterContent} />
      </section>)}
    </details>
    {writable && <button type="button" className="quiet" disabled={pending} onClick={onRevert}>
      {laterChanges ? `恢复到此次变更前（将覆盖之后 ${laterChanges} 次更新）` : "撤销"}</button>}
  </li>;
}

function MemoryChanges({ access, writable, projects, revision, changed, onOpen }) {
  const result = useMemoryResource(access.api, "/api/memory/changelog", revision, { keepPrevious: true });
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const changes = result?.data?.changes;
  return <section aria-label={sections.changes}>
    <LoadState result={result} onRetry={changed} />
    <WriteNotice notice={notice} />
    {changes?.length === 0 && <p className="muted">还没有记忆变更。后台整编、个人助理和人工编辑的每次改动都会列在这里。</p>}
    {changes?.length > 0 && <ul className="memory-items">{changes.map(change => <MemoryChange key={change.id} change={change}
      projectName={projects.find(project => project.id === change.projectId)?.name} writable={writable} pending={pending} onOpen={onOpen}
      onRevert={() => void write(`/api/memory/changelog/${encodeURIComponent(change.id)}/revert`, {}, "已恢复，可在最新一条中再次撤销。")} />)}</ul>}
  </section>;
}

function MemoryEditor({ access, writable, file, projectId, draft, onDraft, revision, changed }) {
  const params = new URLSearchParams({ path: file.path, ...(projectId ? { projectId } : {}) });
  const result = useMemoryResource(access.api, `/api/memory/file?${params}`, revision, { keepPrevious: true });
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const saved = result?.data;
  const content = draft?.content ?? saved?.content ?? "";
  const editable = writable && file.editable;
  async function save(next, success) {
    // A draft keeps the version it started from, so a newer version on disk is reported rather than overwritten.
    const body = { path: file.path, content: next, expectedEtag: draft ? draft.etag : saved.etag, ...(projectId ? { projectId } : {}) };
    if (await write("/api/memory/file", body, success)) onDraft(undefined);
  }
  return <form className="memory-editor" onSubmit={event => {
    event.preventDefault();
    void save(content, "已保存。");
  }}>
    <LoadState result={result} onRetry={changed} />
    {saved && <>
      <label>{file.name}
        <textarea rows={18} value={content} readOnly={!editable} disabled={pending}
          onChange={event => onDraft({ content: event.currentTarget.value, etag: draft ? draft.etag : saved.etag })} />
      </label>
      {!file.editable && writable && <p className="muted">索引由工作机根据其他文件自动生成。</p>}
      {editable && <div className="actions">
        <button disabled={pending || !draft}>保存</button>
        {draft && <button type="button" className="quiet" disabled={pending} onClick={() => {
          onDraft(undefined);
          changed();
        }}>放弃修改</button>}
        {file.name.startsWith("topics/") && saved.etag && <button type="button" className="quiet" disabled={pending}
          onClick={() => void save(null, "已删除，可在近期动态中撤销。")}>删除主题</button>}
      </div>}
    </>}
    <WriteNotice notice={notice} />
  </form>;
}

function MemoryFiles({ access, writable, projects, revision, changed, selection, onSelect, drafts, onDraft }) {
  const { projectId, path } = selection;
  const result = useMemoryResource(access.api, `/api/memory/files${projectId ? `?${new URLSearchParams({ projectId })}` : ""}`,
    revision, { keepPrevious: true });
  const [topic, setTopic] = useState("");
  const data = result?.data;
  const files = data?.files ?? [];
  // A new topic, or one just deleted, is not listed but stays selected.
  const selected = files.find(file => file.path === path) ??
    (path && data ? { path, name: fileName(path), exists: false, editable: writable } : undefined);
  return <section aria-label={sections.files}>
    <div className="memory-row memory-toolbar">
      <label>记忆范围 <select value={projectId} onChange={event => onSelect({ projectId: event.currentTarget.value })}>
        <option value="">全局</option>
        {projectId && !projects.some(project => project.id === projectId) && <option value={projectId} disabled>原项目不可用</option>}
        {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
      </select></label>
      {writable && data?.projectKey && <form className="memory-new-topic" onSubmit={event => {
        event.preventDefault();
        if (!topicName.test(topic)) return;
        onSelect({ projectId, path: `projects/${data.projectKey}/topics/${topic}.md` });
        setTopic("");
      }}>
        <label>新主题 <input value={topic} placeholder="英文短名，如 session-fork" maxLength={64}
          onChange={event => setTopic(event.currentTarget.value.trim().toLowerCase())} /></label>
        <button className="quiet" disabled={!topicName.test(topic)}>新建</button>
      </form>}
    </div>
    <LoadState result={result} onRetry={changed} />
    {data && <ul className="memory-files">{files.map(file => <li key={file.path}>
      <button type="button" className="quiet" aria-pressed={selected?.path === file.path} onClick={() => onSelect({ projectId, path: file.path })}>
        <span>{file.name}{drafts[file.path] ? "（未保存）" : ""}</span>
        <span className="muted">{file.exists ? file.name.startsWith("topics/") ? file.title : "" : "尚无内容"}</span>
      </button>
    </li>)}</ul>}
    {selected && <MemoryEditor key={selected.path} access={access} writable={writable} file={selected} projectId={projectId}
      draft={drafts[selected.path]} onDraft={draft => onDraft(selected.path, draft)} revision={revision} changed={changed} />}
  </section>;
}

function MemoryGit({ access, revision, changed }) {
  const result = useMemoryResource(access.api, "/api/memory/git", revision, { keepPrevious: true });
  // Most memory roots are not Git repositories, so nothing is shown until that is known.
  if (!result || result.data?.available === false) return null;
  return <div role="group" aria-label="Git 状态">
    <h3>Git 状态</h3>
    <LoadState result={result} onRetry={changed} />
    {result.data && Object.entries({ status: "状态", log: "日志" }).map(([key, label]) =>
      <details key={key}><summary>{label}</summary><TextPages text={result.data[key] || "无输出"} /></details>)}
  </div>;
}

function MemoryMaintenance({ result, access, writable, revision, changed }) {
  const { write, pending, notice } = useMemoryWrite(access, changed);
  const data = result?.data;
  const { consolidator } = data ?? {};
  return <section aria-label={sections.maintenance}>
    <LoadState result={result} onRetry={changed} />
    {data && <>
      <p className="muted">记忆根 <code>{data.root}</code> · {writable ? "可读写" : "只读"}</p>
      <p>后台整编：{!consolidator.enabled ? "未启用" : consolidator.running ? "正在运行" : "已启用，空闲时自动运行"}
        {consolidator.lastRunAt && ` · 上次处理 ${new Date(consolidator.lastRunAt).toLocaleString()}`}</p>
      {consolidator.pausedReason && <p role="status" className="notice">{consolidator.pausedReason}</p>}
      {consolidator.stalledProjects > 0 && <p role="status" className="notice">
        {consolidator.stalledProjects} 个项目连续失败，已暂停自动整编，可手动重试。</p>}
      {consolidator.lastError && <p className="muted">最近错误：{consolidator.lastError}</p>}
      <div className="actions">
        {writable && consolidator.enabled && <button type="button" className="quiet"
          disabled={pending || consolidator.running || Boolean(consolidator.pausedReason)}
          onClick={() => void write("/api/memory/dream", {}, "已开始整编，结果会出现在近期动态。")}>立即整编一次</button>}
        <button type="button" className="quiet" disabled={pending} onClick={changed}>刷新状态</button>
      </div>
    </>}
    <MemoryGit access={access} revision={revision} changed={changed} />
    <WriteNotice notice={notice} />
  </section>;
}

export function MemoryCenter({ memoryAccess, projects }) {
  const [tab, setTab] = useState("changes");
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState({ projectId: "" });
  const [drafts, setDrafts] = useState({});
  const overview = useMemoryResource(memoryAccess.api, "/api/memory/overview", revision, { keepPrevious: true });
  const writable = overview?.data?.writable ?? memoryAccess.writable;
  const changed = () => setRevision(value => value + 1);
  const shared = { access: memoryAccess, writable, projects, revision, changed };
  return <div className="memory-center">
    <nav aria-label="记忆中心栏目" className="memory-tabs">
      {Object.entries(sections).map(([key, label]) => <button type="button" className="quiet" aria-pressed={tab === key}
        key={key} onClick={() => { setTab(key); changed(); }}>{label}</button>)}
    </nav>
    {tab === "changes" && <MemoryChanges {...shared} onOpen={(path, projectId) => {
      setSelection({ projectId, path });
      setTab("files");
    }} />}
    {tab === "files" && <MemoryFiles {...shared} selection={selection} onSelect={setSelection} drafts={drafts}
      onDraft={(path, draft) => setDrafts(previous => ({ ...previous, [path]: draft }))} />}
    {tab === "maintenance" && <MemoryMaintenance {...shared} result={overview} />}
  </div>;
}
