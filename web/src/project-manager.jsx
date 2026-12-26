import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { InlineNotice } from "./components/ui/inline-notice.jsx";
import { checkProjectMutation, projectDirectoryCandidates, saveProject } from "./project-manager.js";

function directoryPaths(value) {
  return value.split(/\r?\n/).filter(line => line.trim());
}

function AdditionalDirectoriesInput({ value, onChange, disabled }) {
  return <label>额外目录
    <textarea value={value} onChange={event => onChange(event.target.value)} rows={3}
      placeholder="每行填写一个工作机上的绝对路径" disabled={disabled} />
  </label>;
}

async function scanDirectories({ operation, setScanning, request, setScans }, toolId) {
  const { signal } = operation.current;
  setScanning(toolId);
  try {
    const data = await request("/api/project-management/discover", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ toolId }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!signal.aborted) setScans(previous => new Map(previous).set(toolId, data));
  } catch (error) {
    if (!signal.aborted) setScans(previous => new Map(previous).set(toolId, { error: error.message }));
  } finally {
    if (!signal.aborted) setScanning(null);
  }
}

async function reconcileProject({ operation, setChecking, setFeedback, setProjectError, request, mutations, setPending, refreshProjects }, key) {
  const { signal } = operation.current;
  setChecking(key);
  setFeedback("");
  setProjectError(null);
  try {
    await checkProjectMutation(request, mutations, key);
    if (signal.aborted) return;
    setFeedback("已确认先前请求已受理。项目列表显示当前状态。");
  } catch (error) {
    if (signal.aborted) return;
    setProjectError({ message: error.status === 404 && error.errorCode === "COMMAND_RECEIPT_MISSING"
      ? "暂未找到先前请求的回执。可查看当前项目，或稍后再核对。" : error.message });
  } finally {
    if (!signal.aborted) {
      setChecking(null);
      setPending(mutations.list());
      refreshProjects();
    }
  }
}

async function submitProject({ operation, setSaving, setFeedback, setProjectError, request, mutations, setPending, refreshProjects }, projectId, input, label, success, { form, afterSave } = {}) {
  const { signal } = operation.current;
  setSaving(true);
  setFeedback("");
  setProjectError(null);
  try {
    await saveProject(request, mutations, projectId, input, label);
    if (signal.aborted) return;
    refreshProjects();
    setFeedback(success);
    afterSave?.();
  } catch (error) {
    if (!signal.aborted) setProjectError({ message: error.message, form });
  } finally {
    if (!signal.aborted) {
      setSaving(false);
      setPending(mutations.list());
    }
  }
}

export function ProjectManager({ request, mutations, tools = [], workstationName, onClose, onSaved, archivedOnly = false, onBusyChange, focusProjectId }) {
  const dialog = useRef(null);
  const directory = useRef(null);
  const archiveError = useRef(null);
  const operation = useRef(null);
  const titleId = useId();
  const [view, setView] = useState(null);
  const [reload, setReload] = useState(0);
  const [readError, setReadError] = useState("");
  const [projectError, setProjectError] = useState(null);
  const [feedback, setFeedback] = useState("");
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(null);
  const [pending, setPending] = useState(mutations.list);
  const [adding, setAdding] = useState(false);
  const [cwd, setCwd] = useState("");
  const [name, setName] = useState("");
  const [additionalDirectoriesText, setAdditionalDirectoriesText] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");
  const [directoriesEditor, setDirectoriesEditor] = useState(null);
  const [scans, setScans] = useState(() => new Map());
  const [scanning, setScanning] = useState(null);
  const busy = saving || checking !== null;
  const availableTools = tools.filter(tool => tool.available);
  const projects = view?.projects ?? [];
  const visibleProjects = archivedOnly ? projects.filter(project => project.archived)
    : view?.assistantDirectory ? [view.assistantDirectory, ...projects] : projects;
  const additionalDirectoriesSupported = view?.additionalDirectoriesSupported === true;
  const refreshing = !readError && view?.revision !== reload;
  const candidates = projectDirectoryCandidates(scans, projects);
  const toolNames = new Map(tools.map(tool => [tool.id, tool.name]));

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const controller = new AbortController();
    operation.current = controller;
    return () => {
      controller.abort();
      element?.close();
    };
  }, []);

  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  useEffect(() => {
    const controller = new AbortController();
    setReadError("");
    request("/api/project-management", {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
    }).then(data => {
      if (!controller.signal.aborted) setView({ projects: data.projects, revision: reload,
        assistantDirectory: data.assistantDirectory,
        additionalDirectoriesSupported: data.additionalDirectoriesSupported,
        projectDeletionSupported: data.projectDeletionSupported });
    }).catch(error => {
      if (!controller.signal.aborted) setReadError(error.message);
    });
    return () => controller.abort();
  }, [request, reload]);

  useEffect(() => {
    if (adding) directory.current?.focus();
  }, [adding]);

  // Opened for one project (the sidebar's context menu): bring its row into view once.
  const focusedProject = useRef(false);
  useLayoutEffect(() => {
    if (!focusProjectId || focusedProject.current || !view) return;
    focusedProject.current = true;
    const row = dialog.current?.querySelector(`[data-project-id="${CSS.escape(focusProjectId)}"]`);
    row?.scrollIntoView({ block: "center" });
    row?.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [focusProjectId, view]);

  useLayoutEffect(() => {
    if (!projectError || !archiveError.current) return;
    archiveError.current.scrollIntoView({ block: "start" });
    archiveError.current.focus({ preventScroll: true });
  }, [projectError]);

  useEffect(() => {
    function syncPending(event) {
      if (mutations.affects(event)) setPending(mutations.list());
    }
    window.addEventListener("storage", syncPending);
    setPending(mutations.list());
    return () => window.removeEventListener("storage", syncPending);
  }, [mutations]);

  function scan(toolId) {
    return scanDirectories({ operation, setScanning, request, setScans }, toolId);
  }

  function refreshProjects() {
    onSaved();
    setReload(value => value + 1);
  }

  function check(key) {
    return reconcileProject({ operation, setChecking, setFeedback, setProjectError, request, mutations, setPending, refreshProjects }, key);
  }

  function save(projectId, input, label, success, { form, afterSave } = {}) {
    return submitProject({ operation, setSaving, setFeedback, setProjectError, request, mutations, setPending, refreshProjects }, projectId, input, label, success, { form, afterSave });
  }

  function close() {
    if (!busy) onClose();
  }

  function openAdd() {
    setEditingId(null);
    setDirectoriesEditor(null);
    setProjectError(null);
    setAdding(true);
  }

  const content = <div className="project-manager-content">
      <div className="project-manager-actions">
        {!archivedOnly && <button type="button" onClick={openAdd} disabled={adding || busy}>添加项目</button>}
        <button type="button" className="quiet" onClick={() => setReload(value => value + 1)} disabled={busy || refreshing}>刷新项目</button>
      </div>
      {feedback && <p className="muted" role="status">{feedback}</p>}
      {projectError && !projectError.form && (archivedOnly
        ? <div ref={archiveError} tabIndex={-1}><InlineNotice>{projectError.message}</InlineNotice></div>
        : <InlineNotice>{projectError.message}</InlineNotice>)}
      {pending.size > 0 && <section className="project-pending" aria-label="待核对的项目操作">
        <h3>待核对的项目操作</h3>
        {[...pending].map(([key, label]) => <div className="project-manager-actions" key={key}>
          <span className="muted">{label}</span>
          <button type="button" className="quiet" disabled={busy}
            onClick={() => void check(key)}>{checking === key ? "正在核对…" : "核对回执"}</button>
          <button type="button" className="quiet" disabled={busy} onClick={() => {
            if (!window.confirm("结束核对只会移除本地记录，原请求仍可能生效。继续吗？")) return;
            mutations.remove(key);
            setPending(mutations.list());
          }}>结束核对</button>
        </div>)}
      </section>}
      {adding && <section className="project-editor" aria-label="添加项目">
        <form onSubmit={event => {
          event.preventDefault();
          const paths = directoryPaths(additionalDirectoriesText);
          void save(null, { cwd, ...(name.trim() ? { name: name.trim() } : {}),
            ...(additionalDirectoriesSupported && paths.length ? { additionalDirectories: paths } : {}),
          }, "添加项目", "已添加项目。", {
            form: "add",
            afterSave: () => {
              setAdding(false);
              setCwd("");
              setName("");
              setAdditionalDirectoriesText("");
            },
          });
        }}>
          <label>工作目录
            <input ref={directory} value={cwd} onChange={event => setCwd(event.target.value)}
              placeholder="工作机上的绝对路径" required disabled={busy} />
          </label>
          <label>项目名称
            <input value={name} onChange={event => setName(event.target.value)}
              placeholder="留空时使用目录名" maxLength={256} disabled={busy} />
          </label>
          {additionalDirectoriesSupported && <AdditionalDirectoriesInput value={additionalDirectoriesText}
            onChange={setAdditionalDirectoriesText} disabled={busy} />}
          {projectError?.form === "add" && <InlineNotice>{projectError.message}</InlineNotice>}
          <div className="project-manager-actions">
            <button type="submit" disabled={busy || !cwd.trim()}>保存项目</button>
            <button type="button" className="quiet" disabled={busy} onClick={() => {
              setAdding(false);
              setProjectError(null);
            }}>取消</button>
          </div>
        </form>
        <div className="project-discovery">
          <h3>工具最近使用的目录</h3>
          {availableTools.length ? <div className="project-manager-actions">
            {availableTools.map(tool => <button type="button" className="quiet" key={tool.id}
              disabled={busy || Boolean(scanning)} onClick={() => void scan(tool.id)}>
              {scanning === tool.id ? `正在扫描 ${tool.name}…` : `扫描 ${tool.name}`}
            </button>)}
          </div> : <p className="muted">此工作机暂无可扫描的工具入口。</p>}
          <div aria-live="polite">
            {[...scans].map(([id, result]) => <p className="muted" key={id}>
              {toolNames.get(id) ?? id} · {result.error ?? (result.truncated
                ? `已显示部分结果，共找到 ${result.directories.length} 个目录`
                : result.directories.length ? `找到 ${result.directories.length} 个目录` : "未找到可用目录")}
            </p>)}
            {scans.size > 0 && candidates.length === 0 && [...scans.values()].some(scan => scan.directories?.length) &&
              <p className="muted">找到的目录都已登记。</p>}
          </div>
          {candidates.length > 0 && <ul className="project-directories">
            {candidates.map(([path, sources]) => <li key={path}>
              <div><code>{path}</code><p className="muted">{sources.map(id => toolNames.get(id) ?? id).join("、")}</p></div>
              <button type="button" className="quiet" disabled={busy} onClick={() => {
                setCwd(path);
                directory.current?.focus();
              }}>使用目录</button>
            </li>)}
          </ul>}
        </div>
      </section>}
      {readError ? <p className="notice" role="alert">{readError}</p>
        : refreshing ? <p className="muted" role="status">正在读取项目…</p>
          : visibleProjects.length === 0 ? <p className="muted">{archivedOnly ? "暂无已归档项目。" : "尚未登记项目。"}</p> : <ul className="project-list" aria-label={archivedOnly ? "已归档项目列表" : undefined}>
            {visibleProjects.map(project => <li key={project.id} data-project-id={project.id}
              data-focused={project.id === focusProjectId || undefined}>
              <div className="project-list-item">
                <div>
                  <p><strong>{project.name}</strong>{!archivedOnly && project.archived && <span className="muted"> · 已归档</span>}</p>
                  <code>{project.cwd}</code>
                  {project.additionalDirectories?.length > 0 && <ul className="project-additional-directories" aria-label="额外目录">
                    {project.additionalDirectories.map(path => <li key={path}><code>{path}</code></li>)}
                  </ul>}
                  {project.directoryConfirmationToken && <p className="muted">{project.directoryVolumeChanged
                    ? "个人助理目录所在卷已变化。请在工作机核对原目录，再确认绑定。"
                    : project.directoryDeviceChanged
                    ? project.source === "assistant"
                      ? "文件系统设备号已变化。请在工作机核对这里仍是个人助理的原目录，再确认绑定。"
                      : "文件系统设备号已变化。请核对这里仍是原项目目录，再确认绑定。"
                    : "再次派发前，请确认这里仍是原项目目录。"}</p>}
                  {project.directoryUnavailable && !project.directoryConfirmationToken &&
                    <p className="muted">原目录已移动、不可访问或被替换。</p>}
                  {archivedOnly && project.source === "config" && <p className="muted">由工作机配置管理。</p>}
                </div>
                <div className="project-manager-actions">
                  {project.directoryConfirmationToken && <button type="button" className="quiet" disabled={busy}
                    onClick={() => {
                      const directory = project.source === "assistant" ? "目录" : "项目目录";
                      if (!window.confirm(`确认 ${project.cwd} 仍是「${project.name}」原来的${directory}？`)) return;
                      const feedback = project.source === "assistant" ? "已确认个人助理目录。"
                        : project.directoryDeviceChanged && project.additionalDirectories?.length
                        ? "已确认项目主目录。若派发提示额外目录不可用，请在完整项目管理中点击「编辑额外目录」，移除失配路径并保存，核对后重新添加。"
                        : "已确认项目目录。";
                      void save(project.id, { confirmDirectory: project.directoryConfirmationToken }, `确认${directory}`, feedback);
                    }}>确认原目录</button>}
                  {!archivedOnly && project.source !== "assistant" && <button type="button" className="quiet" disabled={busy || editingId === project.id} onClick={() => {
                    setAdding(false);
                    setDirectoriesEditor(null);
                    setProjectError(null);
                    setEditingId(project.id);
                    setEditName(project.name);
                  }}>改名</button>}
                  {!archivedOnly && additionalDirectoriesSupported && project.source === "managed" && <button type="button" className="quiet"
                    disabled={busy || directoriesEditor?.projectId === project.id} onClick={() => {
                      setAdding(false);
                      setEditingId(null);
                      setProjectError(null);
                      setDirectoriesEditor({ projectId: project.id, text: (project.additionalDirectories ?? []).join("\n") });
                    }}>编辑额外目录</button>}
                  {project.source !== "assistant" && <button type="button" className="quiet" disabled={busy || (project.archived &&
                    Boolean(project.directoryUnavailable || project.directoryConfirmationToken))}
                    onClick={() => void save(project.id, { archived: !project.archived },
                      project.archived ? "恢复项目" : "归档项目", project.archived ? "已恢复项目。" : "已归档项目。")}>{project.archived ? "恢复" : "归档"}</button>}
                  {archivedOnly && view.projectDeletionSupported === true && project.source === "managed" &&
                    <button type="button" className="quiet archived-task-delete" disabled={busy} onClick={() => {
                      if (window.confirm(`删除「${project.name}」的项目登记？历史任务和磁盘文件会保留。`)) {
                        void save(project.id, { delete: true }, "删除项目", "");
                      }
                    }}>删除</button>}
                </div>
              </div>
              {editingId === project.id && <form className="project-rename" onSubmit={event => {
                event.preventDefault();
                void save(project.id, { name: editName.trim() }, "修改项目名称", "已更新项目名称。", {
                  form: "rename", afterSave: () => setEditingId(null),
                });
              }}>
                <label>新名称 <input value={editName} onChange={event => setEditName(event.target.value)}
                  disabled={busy} maxLength={256} required /></label>
                <button type="submit" disabled={busy || !editName.trim() || editName.trim() === project.name}>保存名称</button>
                <button type="button" className="quiet" disabled={busy} onClick={() => {
                  setEditingId(null);
                  setProjectError(null);
                }}>取消</button>
                {projectError?.form === "rename" && <InlineNotice>{projectError.message}</InlineNotice>}
              </form>}
              {directoriesEditor?.projectId === project.id && <form className="project-directory-editor" onSubmit={event => {
                event.preventDefault();
                void save(project.id, { additionalDirectories: directoryPaths(directoriesEditor.text) },
                  "修改额外目录", "已更新额外目录。", { form: "directories", afterSave: () => setDirectoriesEditor(null) });
              }}>
                <AdditionalDirectoriesInput value={directoriesEditor.text} disabled={busy}
                  onChange={text => setDirectoriesEditor({ projectId: project.id, text })} />
                {projectError?.form === "directories" && <InlineNotice>{projectError.message}</InlineNotice>}
                <div className="project-manager-actions">
                  <button type="submit" disabled={busy}>保存额外目录</button>
                  <button type="button" className="quiet" disabled={busy} onClick={() => {
                    setDirectoriesEditor(null);
                    setProjectError(null);
                  }}>取消</button>
                </div>
              </form>}
            </li>)}
          </ul>}
    </div>;

  if (archivedOnly) return content;
  return <dialog ref={dialog} className="project-manager" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); close(); }}>
    <header className="task-history-header">
      <div>
        <h2 id={titleId}>项目管理</h2>
        <p className="muted">{workstationName}</p>
      </div>
      <button type="button" className="quiet" onClick={close} disabled={busy} autoFocus>关闭</button>
    </header>
    {content}
  </dialog>;
}
