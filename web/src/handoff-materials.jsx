import React, { useEffect, useMemo, useRef, useState } from "react";
import { handoffMaterialByteLimit as materialByteLimit, handoffMaterialText } from "../../src/handoff.ts";

const utf8 = new TextEncoder();

export function useWorkstationResource(api, path) {
  const [attempt, setAttempt] = useState(0);
  const [answer, setAnswer] = useState(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    void api(path, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setAnswer({ api, path, attempt, data }); },
      failure => { if (!controller.signal.aborted) setAnswer({ api, path, attempt, error: failure.message }); },
    );
    return () => controller.abort();
  }, [api, path, attempt]);
  const current = answer?.api === api && answer.path === path && answer.attempt === attempt ? answer : null;
  return {
    data: current?.data,
    error: current?.error,
    loading: Boolean(path && !current),
    retry: () => setAttempt(value => value + 1),
  };
}

function materialPath(taskId, assignmentId) {
  return `/api/tasks/${encodeURIComponent(taskId)}/assignments/${encodeURIComponent(assignmentId)}/material`;
}

function materialCandidatesPath(taskId, resultId) {
  return `/api/tasks/${encodeURIComponent(taskId)}/results/${encodeURIComponent(resultId)}/material-candidates`;
}

// The digest and context request subscribe to payload identity. Stabilize it
// by the actual selected fields, even while candidate data is being refreshed.
function useMaterialPayload(valid, reuse, inherited, text, selectedIds, includeTests) {
  return useMemo(() => {
    if (!valid) return undefined;
    if (reuse) return { reuseFromAssignmentId: reuse };
    if (inherited) return { inherit: true };
    return {
      ...(text ? { text } : {}),
      ...(selectedIds ? { candidateIds: JSON.parse(selectedIds) } : {}),
      ...(includeTests ? { includeTests: true } : {}),
    };
  }, [valid, reuse, inherited, text, selectedIds, includeTests]);
}

export function useHandoffMaterial(api, taskId, result, recovery, suspended = false) {
  const [edited, setEdited] = useState(null);
  const scope = JSON.stringify([taskId, result?.resultId, recovery?.key]);
  useEffect(() => {
    if (!suspended) setEdited(previous => previous?.scope === scope ? previous : null);
  }, [scope, suspended]);
  const initial = recovery?.input.material;
  const choice = edited?.scope === scope ? edited.choice : initial ?? {};
  const opensCandidates = edited?.scope === scope && edited.opensCandidates;
  const candidatesRequest = useWorkstationResource(api, result && (opensCandidates || choice.candidateIds?.length)
    ? materialCandidatesPath(taskId, result.resultId) : null);
  const candidates = Array.isArray(candidatesRequest.data?.candidates) ? candidatesRequest.data.candidates : [];
  const reuse = choice.reuseFromAssignmentId;
  const inheritedId = reuse ?? (choice.inherit && result?.assignmentId);
  const inherited = useWorkstationResource(api, inheritedId && taskId ? materialPath(taskId, inheritedId) : null);
  const selected = (choice.candidateIds ?? []).map(id => candidates.find(candidate => candidate.id === id)).filter(Boolean);
  const tests = result?.deliveryEvidence?.tests ?? [];
  const text = choice.text?.trim() ? choice.text : undefined;
  const hasInput = Boolean(text || choice.candidateIds?.length || choice.includeTests || inheritedId);
  const formatted = inheritedId ? inherited.data?.material?.text
    : hasInput ? handoffMaterialText(text, selected, choice.includeTests ? tests : [],
      (selected.length > 0 && candidatesRequest.data?.truncated) || (choice.includeTests && result?.deliveryEvidence?.truncated)) : undefined;
  let error = "";
  if (choice.importing) error = "正在读取材料文件…";
  else if (choice.requiresText) error = "原材料正文未保留。请重新输入材料，或明确移除材料。";
  else if (choice.requiresReselection) error = "交接来源已更换。请重新选择材料，或明确移除材料。";
  else if (inheritedId && !formatted) error = inherited.loading ? "正在读取固定材料…" : inherited.error || "原固定材料不可用。";
  else if (choice.candidateIds?.length && selected.length !== choice.candidateIds.length) {
    error = candidatesRequest.loading ? "正在读取所选差异…" : "部分差异片段已不可用，请重新选择。";
  } else if (formatted && utf8.encode(formatted).length > materialByteLimit) error = "所选材料超过 32 KiB，请缩小选择。";

  function change(next) {
    setEdited({ scope, choice: next, opensCandidates: Boolean(opensCandidates || next.candidateIds?.length) });
  }
  const selectedIds = selected.length ? JSON.stringify(selected.map(candidate => candidate.id)) : null;
  const payload = useMaterialPayload(hasInput && !error, reuse, Boolean(inheritedId), text, selectedIds, Boolean(choice.includeTests));
  return {
    choice, change, formatted, error, reuse, tests, candidates, candidatesRequest, inherited,
    opensCandidates: Boolean(opensCandidates || choice.candidateIds?.length),
    loadCandidates: () => setEdited({ scope, choice, opensCandidates: true }),
    payload,
  };
}

async function readMaterialFile(file) {
  if (file.size > materialByteLimit) throw new Error("材料文件超过 32 KiB，请选择更小的文件。");
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}

export function HandoffMaterials({ material, result, busy }) {
  const { choice, change, tests, candidates, candidatesRequest, inherited, opensCandidates, loadCandidates } = material;
  const [fileError, setFileError] = useState("");
  const editVersion = useRef(0);
  const exclusive = Boolean(choice.inherit || choice.reuseFromAssignmentId);
  const hasSelection = exclusive || choice.includeTests || choice.candidateIds?.length || choice.text ||
    choice.requiresText || choice.requiresReselection;
  function apply(next) {
    editVersion.current += 1;
    setFileError("");
    change(next);
  }

  async function importText(event) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const version = ++editVersion.current;
    setFileError("");
    change({ ...choice, importing: true });
    try {
      const text = await readMaterialFile(file);
      if (editVersion.current === version) apply({ text, includeTests: choice.includeTests });
    } catch (error) {
      if (editVersion.current === version) {
        change({ ...choice, importing: false });
        setFileError(error instanceof TypeError ? "请选择 UTF-8 文本或差异文件。" : error.message);
      }
    }
  }

  useEffect(() => () => { editVersion.current += 1; }, []);

  return <details className="handoff-materials" open={hasSelection ? true : undefined}>
    <summary>{hasSelection ? "交接材料 · 已选择" : "添加交接材料"}</summary>
    <div className="handoff-material-controls">
      {exclusive ? <>
        <p className="muted">{choice.inherit ? "沿用本次复审引用的材料。" : "保留原派发的固定材料。"}</p>
        {inherited.error && <button type="button" className="quiet" onClick={inherited.retry}>重试读取材料</button>}
      </> : <>
        {result.hasMaterial && <button type="button" className="quiet" disabled={busy}
          onClick={() => apply({ inherit: true })}>沿用本次复审引用的材料</button>}
        <label>材料文字或 diff
          <textarea value={choice.text ?? ""} rows={3} disabled={busy} maxLength={materialByteLimit}
            onChange={event => apply({ text: event.currentTarget.value, includeTests: choice.includeTests })} />
        </label>
        <label>导入材料文件
          <input type="file" accept=".diff,.patch,.txt,.log,.md,.csv,text/plain" disabled={busy} onChange={importText} />
        </label>
        {fileError && <p role="alert">{fileError}</p>}
        {!opensCandidates && <button type="button" className="quiet" disabled={busy} onClick={loadCandidates}>读取工具报告的差异</button>}
        {candidatesRequest.loading && <p className="muted" role="status">正在读取差异片段…</p>}
        {candidatesRequest.error && <p role="status">{candidatesRequest.error} <button type="button" className="quiet"
          onClick={candidatesRequest.retry}>重试读取</button></p>}
        {candidatesRequest.data && <>
          <p className="muted">{candidates.length ? "本轮工具报告的差异片段。" : "本轮暂无可选差异，可以手动补充。"}
            {candidatesRequest.data.truncated && " 部分片段未保留。"}
          </p>
          {candidates.map((candidate, index) => <div key={candidate.id} className="handoff-material-candidate">
            <label className="check">
              <input type="checkbox" checked={choice.candidateIds?.includes(candidate.id) ?? false} disabled={busy}
                onChange={event => {
                  const next = new Set(choice.candidateIds);
                  if (event.currentTarget.checked) next.add(candidate.id);
                  else next.delete(candidate.id);
                  apply({ candidateIds: candidates.filter(item => next.has(item.id)).map(item => item.id), includeTests: choice.includeTests });
                }} />
              选入片段 {index + 1} · {candidate.path}
            </label>
            <details>
              <summary>查看片段 {index + 1}</summary>
              <pre className="handoff-material-text">{candidate.text}</pre>
            </details>
          </div>)}
        </>}
        {tests.length > 0 && <label className="check">
          <input type="checkbox" checked={choice.includeTests ?? false} disabled={busy}
            onChange={event => apply({ ...choice, includeTests: event.currentTarget.checked, requiresReselection: false })} />
          选入本轮测试证据
        </label>}
      </>}
      {hasSelection && <button type="button" className="quiet" disabled={busy} onClick={() => apply({})}>移除交接材料</button>}
    </div>
  </details>;
}

export function FrozenMaterialHistory({ api, taskId, assignmentId, sourceLabel }) {
  const [open, setOpen] = useState(false);
  const { data, error, loading, retry } = useWorkstationResource(api, open ? materialPath(taskId, assignmentId) : null);
  return <details className="handoff-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看固定材料</summary>
    {open && <>
      {loading && <p className="muted" role="status">正在读取固定材料…</p>}
      {error && <p role="alert">{error} <button type="button" className="quiet" onClick={retry}>重试读取材料</button></p>}
      {data?.material && <>
        <p className="muted">材料来源 <a href={`#result-${encodeURIComponent(data.material.sourceResultId)}`}>
          {sourceLabel?.(data.material.sourceResultId) ?? data.material.sourceResultId}
        </a></p>
        <pre className="handoff-material-text">{data.material.text}</pre>
      </>}
    </>}
  </details>;
}

function SessionAnswerBody({ api, projectId, toolId, sessionId, taskLink }) {
  const path = `/api/sessions/preview?${new URLSearchParams({ projectId, toolId, sessionId })}`;
  const { data, error, loading, retry } = useWorkstationResource(api, path);
  const preview = data?.preview;
  return <div className="session-answer-preview">
      {loading && <p className="muted" role="status">正在读取最近答复…</p>}
      {error && <p role="status">{error} <button type="button" className="quiet" onClick={retry}>重试读取</button></p>}
      {data && !preview && <p className="muted">Windrose 暂无此会话的已保存答复。</p>}
      {preview && <>
        <p className="muted"><a href={taskLink(preview.taskId, `assignment-${preview.assignmentId}`)}>来源派发</a>
          {preview.finishedAt && <> · <time dateTime={preview.finishedAt}>{new Date(preview.finishedAt).toLocaleString("zh-CN")}</time></>}
          {preview.truncated && " · 仅展示答复开头"}
        </p>
        <pre className="handoff-material-text">{preview.text}</pre>
      </>}
    </div>;
}

export function SessionAnswerPreview({ disabled, ...props }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="quiet session-preview-trigger" disabled={disabled} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      {open ? "关闭最近答复预览" : "预览最近答复"}
    </button>
    {open && <SessionAnswerBody {...props} />}
  </>;
}
