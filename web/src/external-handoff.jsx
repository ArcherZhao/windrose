import { dispatchTargets, sameTargetKind } from "./dispatch-targets.js";
import React, { useEffect, useRef, useState } from "react";
import { handoffSourceText, isValidSourceRange, normalizeExternalHandoff, formatExternalHandoffPrompt } from "../../src/handoff.ts";
import { workstationUnavailable } from "./workspace-navigation.jsx";
import { HandoffMaterials, useHandoffMaterial } from "./handoff-materials.jsx";

function validateMaterial(raw, result, range) {
  try {
    if (range && !isValidSourceRange(result.text, range)) throw new Error("原选段已失效，请重新选择。");
    const validated = normalizeExternalHandoff(raw);
    return { validated, preview: formatExternalHandoffPrompt("", validated) };
  } catch (error) { return { preview: error.message }; }
}

export function ExternalHandoffDialog({ api, source, result, range, objective, entries, onClose, onTransfer }) {
  const dialog = useRef(null);
  const transferAbort = useRef(null);
  const [targetKey, setTargetKey] = useState("");
  const [target, setTarget] = useState(null);
  const [projectChoice, setProject] = useState({ id: "" });
  const { id: projectId, kind } = projectChoice;
  const [toolId, setTool] = useState("");
  const [includeObjective, setIncludeObjective] = useState(true);
  const [includeResult, setIncludeResult] = useState(true);
  const [error, setError] = useState("");
  const [transferring, setTransferring] = useState(false);
  const material = useHandoffMaterial(api, source.taskId, result);
  const entry = entries.find(item => item.key === targetKey);
  useEffect(() => { dialog.current.showModal(); return () => transferAbort.current?.abort(); }, []);
  const targetRequest = entry?.request;
  const reachable = Boolean(entry && !workstationUnavailable(entry.status));
  useEffect(() => {
    setTarget(null);
    if (!targetRequest || !reachable) return;
    const abort = new AbortController();
    setError("");
    void targetRequest("/api/bootstrap", { signal: abort.signal }).then(data => {
      if (!abort.signal.aborted) setTarget({ key: targetKey, data });
    }).catch(error => { if (!abort.signal.aborted) { setTarget(null); setError(error.message); } });
    return () => abort.abort();
  }, [targetKey, targetRequest, reachable]);
  const current = target?.key === targetKey ? target.data : null;
  const quote = { ...(includeObjective ? { objective } : {}),
    ...(includeResult ? { text: handoffSourceText(result.text, range), ...(range ? { range } : {}) } : {}) };
  const raw = { kind: "external", source, quote, ...(material.formatted ? { evidence: { text: material.formatted } } : {}) };
  const { preview, validated } = validateMaterial(raw, result, range);
  const projects = dispatchTargets(current).filter(p => !p.archived && !p.directoryUnavailable);
  const selectedProject = projects.find(project => project.id === projectId && sameTargetKind(project, kind));
  const tools = current?.tools?.filter(t => t.available) ?? [];
  const capable = current?.capabilities?.externalHandoff === true && current?.workstationUuid !== source.workstationUuid;
  async function transfer() {
    if (!validated || !capable || !entry || !selectedProject || transferring) return;
    setTransferring(true);
    setError("");
    const abort = new AbortController();
    transferAbort.current = abort;
    await onTransfer(targetKey, { projectId, ...(kind === "assistant" ? { kind } : {}), toolId, workstationUuid: current?.workstationUuid, material: validated }, abort.signal)
      .catch(error => { if (!abort.signal.aborted) setError(error.message || "目标工作机已不可用，请重试。"); })
      .finally(() => { if (!abort.signal.aborted) setTransferring(false); });
  }
  function close() {
    transferAbort.current?.abort();
    onClose();
  }
  return <dialog ref={dialog} className="handoff-preview" aria-label="交给其他工作机" onClose={close} onCancel={close}>
    <header><h2>交给其他工作机</h2><button type="button" className="quiet" onClick={close}>关闭</button></header>
    <fieldset className="handoff-preview-body" style={{ border: 0, margin: 0, minWidth: 0 }} disabled={transferring}>
      <label>工作机<select value={targetKey} onChange={event => { setTargetKey(event.target.value); setProject({ id: "" }); setTool(""); }}>
        <option value="">选择工作机</option>{entries.map(item => <option value={item.key} key={item.key}>{item.name}</option>)}
      </select></label>
      {current && !capable && <p role="alert">目标机未提供跨机交接能力，请选择其他工作机或升级。</p>}
      <label>目标项目<select value={selectedProject ? projectId : ""} onChange={e => {
        const id = e.target.value;
        setProject({ id, kind: projects.find(project => project.id === id)?.kind });
      }}><option value="">选择项目</option>{projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label>目标工具<select value={toolId} onChange={e => setTool(e.target.value)}><option value="">选择工具</option>{tools.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
      <label className="check"><input type="checkbox" checked={includeObjective} onChange={e => setIncludeObjective(e.target.checked)} />原始目标</label>
      <label className="check"><input type="checkbox" checked={includeResult} onChange={e => setIncludeResult(e.target.checked)} />{range ? "所选片段" : "完整结果"}</label>
      <HandoffMaterials material={material} result={result} busy={transferring} />
      <p className="muted">确认日志、差异及目标机项目。补丁不会自动应用。</p>
      <pre className="handoff-text">{preview}</pre>
      {error && <p role="alert">{error}</p>}
      <button type="button" disabled={transferring || !reachable || !validated || material.error || !capable || !selectedProject || !tools.some(t => t.id === toolId)}
        onClick={transfer}>带到 {entry?.name ?? "目标机"} 的项目</button>
    </fieldset>
  </dialog>;
}
